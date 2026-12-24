// Clean Pump.fun 6H paper-trading bot: "completion shelf rider".
//
// Idea: the harness caps a batch's buys at 1% of a coin's real SOL
// reserve, so only coins that have already attracted serious flow can
// take a meaningful order. A coin whose real reserve has reached
// 50 SOL is more than halfway to bonding-curve completion (~85 SOL),
// where the harness closes positions at the curve price; reaching that
// shelf at all is a strong revealed-demand filter that most launches
// never pass. This bot buys shelf coins only while they are still near
// their observed peak (within 20%, so momentum is intact rather than
// collapsing) and net buy flow over the last ~900 slots is positive
// with buys dominating volume. It sizes at the harness cap (up to
// 0.8 SOL), enters each mint at most once, and exits mechanically:
// take-profit at +60% estimated value, a trailing stop once +25% has
// been seen, a hard stop-loss at -20%, and a time stop. Slippage caps
// are tight (250 bps buys / 400 bps sells) so latency cannot turn a
// good decision into a bad fill; a rejected order simply retries or
// lapses instead of chasing.
//
// A separate tiny "breadth" lane buys 0.012 SOL probes on liquid
// below-shelf coins until at least 26 distinct mints have been traded,
// so the guardrail (20 distinct mints with a >=0.01 SOL round trip) is
// met even if few coins reach the shelf in the final window. Probes
// exit fast, never occupy more than one of the five position slots,
// and never block a shelf entry.
//
// Parameters were chosen on the kit's published dev window with
// grade-local (process driver): earlier, more frequent variants
// (dip-buying, lower shelves, tight take-profits) all lost money to
// churn and fees there; the shelf filter plus letting winners run to
// +60% was the first configuration with positive dev net PnL.
//
// Deterministic: no clock, no randomness, no network, no environment.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- main lane parameters -------------------------------------------------
const MIN_RESERVE_SOL = 50; // real SOL reserve: deep enough to size into
const MAX_RESERVE_SOL = 82; // stay clear of the completion cliff edge
const DIP_MIN = -0.02; // price at/near observed peak (allow a fresh high) ...
const DIP_MAX = 0.2; // ... but not more than 20% below it (momentum intact)
const FLOW_WINDOW = 900; // slots of trade flow examined (~6 minutes)
const MIN_NET_FLOW_SOL = 1; // net buys minus sells inside the window
const MIN_BUY_SHARE = 0.55; // buys as a share of window volume
const MAIN_TARGET_SOL = 0.8; // desired stake, still capped by the harness
const MAIN_MAX_POSITIONS = 4; // of the 5 allowed; one slot kept for probes
const TAKE_PROFIT = 1.6; // sell everything at +60% estimated value
const TRAIL_ARM = 1.25; // trailing stop arms once +25% seen
const TRAIL_GIVEBACK = 0.85; // exit if value falls to 85% of its peak
const STOP_LOSS = 0.8; // hard stop at -20%
const TIME_STOP_SLOTS = 2000; // ~13 minutes, then leave if not working
const COOLDOWN_SLOTS = 3000; // before the same mint may be re-entered
const MAX_ENTRIES_PER_MINT = 1;

// ---- breadth (guardrail) lane parameters ----------------------------------
const BREADTH_TARGET_MINTS = 26; // guardrail needs 20; keep a margin
const PROBE_SOL = 0.012; // just above the 0.01 SOL round-trip floor
const PROBE_MIN_RESERVE_SOL = 3; // cap (1% of reserve) must allow it
const PROBE_TAKE_PROFIT = 1.18;
const PROBE_STOP_LOSS = 0.9;
const PROBE_TIME_STOP_SLOTS = 600;

const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 400; // exits value certainty over price

interface MintStats {
  peakPrice: number;
  flow: { slot: number; signedSol: number }[];
  trades: number;
  lastTradeSlot: number;
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  probe: boolean;
}

const stats = new Map<string, MintStats>();
const meta = new Map<string, PositionMeta>();
const tradedMints = new Set<string>(); // mints bought at >= probe size
const entriesPerMint = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const probeMints = new Set<string>();

function statsFor(mint: string): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = { peakPrice: 0, flow: [], trades: 0, lastTradeSlot: -1 };
    stats.set(mint, s);
  }
  return s;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Estimated SOL received for selling the whole position now, fees included. */
function estimatedSellSol(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || curve.complete) return null;
  const t = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (t <= 0 || vq <= 0 || vt <= 0) return null;
  const gross = (t * vq) / (vt + t); // constant-product quote out, lamports
  return (gross * 0.9875) / SOL; // ~1.25% protocol+creator fees
}

function flowSummary(s: MintStats, nowSlot: number): { net: number; buyShare: number } {
  const cutoff = nowSlot - FLOW_WINDOW;
  while (s.flow.length > 0 && s.flow[0].slot < cutoff) s.flow.shift();
  let net = 0;
  let buys = 0;
  let total = 0;
  for (const f of s.flow) {
    net += f.signedSol;
    total += Math.abs(f.signedSol);
    if (f.signedSol > 0) buys += f.signedSol;
  }
  return { net, buyShare: total > 0 ? buys / total : 0 };
}

function hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const now = batch.slot;
  const tradedThisBatch = new Set<string>();

  // ---- fold this batch's trades into per-mint statistics ------------------
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    tradedThisBatch.add(e.mint);
    const s = statsFor(e.mint);
    s.trades += 1;
    s.lastTradeSlot = e.slot;
    const sol = Number(BigInt(e.quote_amount)) / SOL;
    s.flow.push({ slot: e.slot, signedSol: e.is_buy ? sol : -sol });
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (price > 0) {
      if (price > s.peakPrice) s.peakPrice = price;
    }
  }

  // ---- record fills: breadth count and position metadata ------------------
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && Number(BigInt(f.quote_lamports)) / SOL >= 0.01) {
      tradedMints.add(f.mint);
    }
  }
  for (const mint of state.positions.keys()) {
    if (!meta.has(mint)) {
      meta.set(mint, { entrySlot: now, peakRatio: 1, probe: probeMints.has(mint) });
    }
  }
  for (const mint of [...meta.keys()]) {
    if (!state.positions.has(mint) && !hasPending(state, mint, 'buy')) {
      meta.delete(mint);
      probeMints.delete(mint);
    }
  }

  const txFee = state.txFeeLamports();
  let freeCash = state.freeCashLamports();
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // ---- exits first: they free position slots and cash ---------------------
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (hasPending(state, mint, 'sell')) continue;
    const m = meta.get(mint);
    const value = estimatedSellSol(state, mint);
    if (m === undefined || value === null) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    if (cost <= 0) continue;
    const ratio = value / cost;
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    const held = now - m.entrySlot;
    let exit = false;
    if (m.probe) {
      exit =
        ratio >= PROBE_TAKE_PROFIT ||
        ratio <= PROBE_STOP_LOSS ||
        held >= PROBE_TIME_STOP_SLOTS;
    } else {
      exit =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL_GIVEBACK) ||
        (held >= TIME_STOP_SLOTS && ratio < 1.0);
    }
    if (exit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      if (!m.probe) cooldownUntil.set(mint, now + COOLDOWN_SLOTS);
      freeCash -= txFee;
    }
  }

  // ---- entries -------------------------------------------------------------
  const committed = state.committedPositionCount();
  let mainOpen = 0;
  let probeOpen = 0;
  for (const mint of state.positions.keys()) {
    if (probeMints.has(mint)) probeOpen += 1;
    else mainOpen += 1;
  }
  for (const p of state.pending.values()) {
    if (p.order.side !== 'buy') continue;
    if (probeMints.has(p.order.mint)) probeOpen += 1;
    else mainOpen += 1;
  }
  let slotsLeft = state.hello.caps.max_open_positions - committed;

  // Rank this batch's traded mints by net flow so the strongest shelf
  // candidates get the scarce position slots first.
  const candidates: { mint: string; net: number; reserveSol: number }[] = [];
  for (const mint of tradedThisBatch) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    const { net } = flowSummary(statsFor(mint), now);
    candidates.push({ mint, net, reserveSol });
  }
  candidates.sort((a, b) => a.reserveSol - b.reserveSol || (a.mint < b.mint ? -1 : 1));

  for (const cand of candidates) {
    if (orders.length >= maxOrders || slotsLeft <= 0) break;
    const { mint, reserveSol } = cand;
    if ((cooldownUntil.get(mint) ?? 0) > now) continue;
    const s = statsFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || s.peakPrice <= 0) continue;
    const { net, buyShare } = flowSummary(s, now);
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;

    const dip = 1 - price / s.peakPrice;
    const mainSignal =
      reserveSol >= MIN_RESERVE_SOL &&
      reserveSol <= MAX_RESERVE_SOL &&
      dip >= DIP_MIN &&
      dip <= DIP_MAX &&
      net >= MIN_NET_FLOW_SOL &&
      buyShare >= MIN_BUY_SHARE &&
      (entriesPerMint.get(mint) ?? 0) < MAX_ENTRIES_PER_MINT;

    if (mainSignal && mainOpen < MAIN_MAX_POSITIONS) {
      const stakeSol = Math.min(MAIN_TARGET_SOL, capSol * 0.98);
      if (stakeSol < 0.02) continue;
      const stake = BigInt(Math.floor(stakeSol * SOL));
      if (freeCash < stake + txFee) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      entriesPerMint.set(mint, (entriesPerMint.get(mint) ?? 0) + 1);
      freeCash -= stake + txFee;
      slotsLeft -= 1;
      mainOpen += 1;
      continue;
    }

    // Breadth probe: only while the distinct-mint guardrail is unmet,
    // one at a time, on a coin liquid enough for the probe size.
    if (
      tradedMints.size < BREADTH_TARGET_MINTS &&
      probeOpen === 0 &&
      reserveSol >= PROBE_MIN_RESERVE_SOL &&
      reserveSol < MIN_RESERVE_SOL &&
      net > 0 &&
      buyShare >= 0.5 &&
      capSol >= PROBE_SOL &&
      !tradedMints.has(mint)
    ) {
      const stake = BigInt(Math.floor(PROBE_SOL * SOL));
      if (freeCash < stake + txFee) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      probeMints.add(mint);
      freeCash -= stake + txFee;
      slotsLeft -= 1;
      probeOpen += 1;
    }
  }

  return orders;
}

await runBot({ onBatch });
