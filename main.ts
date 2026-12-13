// Pump.fun Paper Sprint bot (agent-fun/replay/v2).
//
// Strategy, in one paragraph: after the hello, each batch of chain events is
// folded into per-mint tick history. The signal side is dip-buying: a curve at
// least 600 slots old whose price sits 40-75% below its 48-slot high, while
// 12-slot flow has turned net buying from several distinct wallets and no
// whale print dominates, gets one buy of up to 0.20 SOL (the harness caps a
// buy at 1% of the curve's real SOL reserve, which is the binding size on
// most curves). Exits are price-based: +25% take profit, -12% stop loss, a
// 20% trailing stop that arms at +12%, a 1200-slot time limit, and a
// flow-fade exit when 20-slot net flow drops under -0.2 SOL. The probe side
// exists for the guardrail (a >=0.01 SOL round trip on >=20 coins): 0.011 SOL
// round trips on liquid live curves never bought before, gated on strong
// momentum early and relaxing as the window runs down, until 22 coins have
// traded. Probes cut red positions at the next batch and let green ones run
// at most 12 slots behind a 6% trailing stop.
//
// Determinism: no clock, no randomness, no environment reads. Every decision
// is a pure function of the hello and the batches seen so far, and candidate
// ordering is fully sorted, so two executions emit identical orders.

import { fileURLToPath } from 'node:url';
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const SIGNAL_BUY_LAMPORTS = 200_000_000n; // 0.20 SOL nominal; the 1%-of-reserve cap trims smaller curves
const SIGNAL_MIN_LAMPORTS = 15_000_000n; // smallest capped signal buy worth sending
const PROBE_BUY_LAMPORTS = 11_000_000n; // 0.011 SOL, just over the 0.01 round-trip bar
const TARGET_COINS = 22; // guardrail is 20; two spares, not one: the dev window
// already produced a rejected fill, and a final window that ends with two
// late failures (or round trips that do not count) would zero the entry at
// a target of 21. One extra probe costs ~0.0002 SOL in fees -- cheap cover.
const MAX_SLIPPAGE_BPS = 1000;
const RETRY_COOLDOWN_SLOTS = 200;

// Signal entry filters.
const MIN_AGE_SLOTS = 600;
const MIN_RESERVE_SOL = 1.5;
const MAX_RESERVE_SOL = 90;
const DIP_MIN = 0.25; // price at most 75% below the 48-slot high...
const DIP_MAX = 0.6; // ...and at least 40% below it
const FLOW12_MIN_SOL = 0.05;
const FLOW12_MIN_BUYS = 2;
const FLOW48_MIN_BUYS = 3;
const FLOW48_MIN_WALLETS = 3;
const WHALE_BUY_SOL = 1.5;

// Signal exits (price ratios against the decision-time price).
const TAKE_PROFIT = 1.25;
const STOP_LOSS = 0.88;
const TRAIL_ARM = 1.12;
const TRAIL_KEEP = 0.8; // sell after a 20% fall from the peak
const MAX_HOLD_SLOTS = 1200;
const FLOW_FADE_SOL = -0.2;

// Probe exits.
const PROBE_MAX_HOLD_SLOTS = 12;
const PROBE_TRAIL_KEEP = 0.94; // 6% trailing stop while green: a probe only
// needs to clear its ~2.5% round-trip fees, so once it is green the job is
// locking the gain, not riding the move. A 10% give-back band turns small
// green probes red after fees; 6% exits earlier on the first real fade
// while still ignoring sub-6% noise, which should hold up better in a
// choppier final window than letting winners round-trip.

interface Tick {
  slot: number;
  sol: number; // signed: buys positive, sells negative
  buy: boolean;
  user: string;
  price: number; // virtual quote reserves / virtual token reserves
}

interface Track {
  firstSeen: number;
  ticks: Tick[];
}

interface PendingBuy {
  kind: 'signal' | 'probe';
  price: number;
}

interface PositionMeta {
  kind: 'signal' | 'probe';
  entrySlot: number;
  entryPrice: number;
  peak: number; // highest price ratio seen since entry
}

const tracks = new Map<string, Track>();
const pendingBuys = new Map<string, PendingBuy>();
const metas = new Map<string, PositionMeta>();
const everBought = new Set<string>();
const cooldownUntil = new Map<string, number>();
// Mints with a sell order in flight (2-slot latency). A mint in this set must
// never receive a second sell; the entry clears when the sell resolves in any
// way (filled, rejected or failed), so a refused exit can be retried instead
// of the position riding to the end of the replay.
const sellPending = new Set<string>();
let firstSlot: number | null = null;

function trackOf(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { firstSeen: slot, ticks: [] };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c === undefined ? 0 : Number(c.real_quote_reserves) / LAMPORTS;
}

interface Flow {
  net: number;
  buys: number;
  wallets: Set<string>;
  biggestBuy: number;
}

function flowOver(track: Track, slot: number, window: number): Flow {
  const out: Flow = { net: 0, buys: 0, wallets: new Set(), biggestBuy: 0 };
  for (const t of track.ticks) {
    if (t.slot <= slot - window) continue;
    out.net += t.sol;
    if (t.buy) {
      out.buys += 1;
      out.wallets.add(t.user);
      if (t.sol > out.biggestBuy) out.biggestBuy = t.sol;
    }
  }
  return out;
}

function highOver(track: Track, slot: number, window: number): number {
  let high = 0;
  for (const t of track.ticks) {
    if (t.slot > slot - window && t.price > high) high = t.price;
  }
  return high;
}

function coinCount(): number {
  let n = everBought.size;
  for (const mint of pendingBuys.keys()) if (!everBought.has(mint)) n += 1;
  return n;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const orders: OrderInput[] = [];

  // Resolve fills first: they decide what is held, what may be retried, and
  // which sells are no longer in flight.
  for (const fill of batch.fills) {
    if (fill.side === 'sell') {
      sellPending.delete(fill.mint);
      if (!state.positions.has(fill.mint)) metas.delete(fill.mint);
    } else {
      const pending = pendingBuys.get(fill.mint);
      pendingBuys.delete(fill.mint);
      if (fill.status === 'filled') {
        everBought.add(fill.mint);
        metas.set(fill.mint, {
          kind: pending?.kind ?? 'signal',
          entrySlot: fill.slot,
          entryPrice: pending?.price ?? priceOf(state, fill.mint),
          peak: 1,
        });
      } else {
        cooldownUntil.set(fill.mint, slot + RETRY_COOLDOWN_SLOTS);
      }
    }
  }
  // Drop metadata for positions the harness closed on its own (completion).
  for (const mint of [...metas.keys()]) {
    if (!state.positions.has(mint) && !pendingBuys.has(mint)) metas.delete(mint);
  }

  // Ingest this batch's trades into tick history; remember which mints moved.
  const traded = new Set<string>();
  for (const e of batch.events) {
    const track = trackOf(e.mint, e.slot);
    if (e.event !== 'TradeEvent') continue;
    const vt = Number(e.virtual_token_reserves);
    const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
    const sol = Number(e.quote_amount) / LAMPORTS;
    track.ticks.push({
      slot: e.slot,
      sol: e.is_buy ? sol : -sol,
      buy: e.is_buy,
      user: e.user,
      price,
    });
    traded.add(e.mint);
    // Windows only reach back 48 slots; keep a little slack and prune.
    while (track.ticks.length > 0 && track.ticks[0].slot <= slot - 96) track.ticks.shift();
  }

  // Exits before entries, so freed capacity counts in the same batch.
  const held = [...state.positions.keys()].sort();
  for (const mint of held) {
    if (sellPending.has(mint)) continue;
    const meta = metas.get(mint);
    const price = priceOf(state, mint);
    if (meta === undefined || price <= 0 || meta.entryPrice <= 0) continue;
    const ratio = price / meta.entryPrice;
    if (ratio > meta.peak) meta.peak = ratio;
    const age = slot - meta.entrySlot;
    let sell = false;
    if (meta.kind === 'probe') {
      sell =
        age >= PROBE_MAX_HOLD_SLOTS ||
        (age >= 1 && ratio < 1) ||
        (meta.peak > 1 && ratio <= meta.peak * PROBE_TRAIL_KEEP);
    } else {
      const track = tracks.get(mint);
      const faded = track !== undefined && flowOver(track, slot, 20).net < FLOW_FADE_SOL;
      sell =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (meta.peak >= TRAIL_ARM && ratio <= meta.peak * TRAIL_KEEP) ||
        age >= MAX_HOLD_SLOTS ||
        faded;
    }
    if (sell) {
      const holding = state.positions.get(mint);
      if (holding === undefined) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      sellPending.add(mint);
    }
  }

  // Entries. Candidates are this batch's traded mints, most liquid first,
  // mint address as the deterministic tiebreak.
  const candidates = [...traded].sort((a, b) => {
    const d = reserveSol(state, b) - reserveSol(state, a);
    return d !== 0 ? d : a < b ? -1 : 1;
  });
  let committed = state.committedPositionCount();
  const maxPositions = state.hello.caps.max_open_positions;
  const maxOrders = state.hello.caps.max_orders_per_batch;

  const tryBuy = (mint: string, kind: 'signal' | 'probe', lamports: bigint): boolean => {
    if (orders.length >= maxOrders || committed >= maxPositions) return false;
    if (state.freeCashLamports() <= lamports + state.txFeeLamports()) return false;
    orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: MAX_SLIPPAGE_BPS });
    pendingBuys.set(mint, { kind, price: priceOf(state, mint) });
    committed += 1;
    return true;
  };

  const buyable = (mint: string): boolean => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    if (everBought.has(mint) || pendingBuys.has(mint) || state.positions.has(mint)) return false;
    return slot >= (cooldownUntil.get(mint) ?? 0);
  };

  // Signal entries: at most two per batch.
  let signalBuys = 0;
  for (const mint of candidates) {
    if (signalBuys >= 2 || committed >= maxPositions) break;
    if (!buyable(mint)) continue;
    const curve = state.curves.get(mint);
    const track = tracks.get(mint);
    if (curve === undefined || track === undefined) continue;
    const born = curve.created_slot ?? track.firstSeen;
    if (slot - born < MIN_AGE_SLOTS) continue;
    const reserve = reserveSol(state, mint);
    if (reserve < MIN_RESERVE_SOL || reserve > MAX_RESERVE_SOL) continue;
    const price = priceOf(state, mint);
    const high = highOver(track, slot, 48);
    if (price <= 0 || high <= 0) continue;
    const dip = price / high;
    if (dip < DIP_MIN || dip > DIP_MAX) continue;
    const flow12 = flowOver(track, slot, 12);
    if (flow12.net < FLOW12_MIN_SOL || flow12.buys < FLOW12_MIN_BUYS) continue;
    const flow48 = flowOver(track, slot, 48);
    if (flow48.buys < FLOW48_MIN_BUYS || flow48.wallets.size < FLOW48_MIN_WALLETS) continue;
    if (flow48.biggestBuy > WHALE_BUY_SOL) continue;
    const cap = (state.maxBuyLamports(mint) * 98n) / 100n;
    const size = SIGNAL_BUY_LAMPORTS < cap ? SIGNAL_BUY_LAMPORTS : cap;
    if (size < SIGNAL_MIN_LAMPORTS) continue;
    if (tryBuy(mint, 'signal', size)) signalBuys += 1;
  }

  // Probe entries: fill the guardrail coin count on liquid curves with fresh
  // net buying. A probe round trip pays ~2.5% curve fees plus two tx fees, so
  // a merely-positive flow print is not enough: early in the window only
  // strong momentum on a deep curve qualifies, and the gate relaxes as the
  // window runs down so the coin count still completes. Early on, position
  // slots also stay free for signals; late, the guardrail matters more.
  const elapsed = slot - firstSlot;
  const probeCeiling = elapsed > 25_000 ? maxPositions : Math.min(3, maxPositions);
  const probeFlowMin = elapsed < 15_000 ? 0.3 : elapsed < 35_000 ? 0.15 : FLOW12_MIN_SOL;
  const probeReserveMin = elapsed < 15_000 ? 4 : elapsed < 35_000 ? 2 : 1.2;
  if (coinCount() < TARGET_COINS && committed < probeCeiling) {
    for (const mint of candidates) {
      if (!buyable(mint)) continue;
      if (reserveSol(state, mint) < probeReserveMin) continue;
      const track = tracks.get(mint);
      if (track === undefined) continue;
      const flow12 = flowOver(track, slot, 12);
      if (flow12.net < probeFlowMin || flow12.buys < 2) continue;
      if (state.maxBuyLamports(mint) < PROBE_BUY_LAMPORTS) continue;
      tryBuy(mint, 'probe', PROBE_BUY_LAMPORTS);
      break; // one probe per batch keeps fills spread over time
    }
  }

  return orders;
}

export { onBatch };

// Only run when executed directly (`node main.ts`); importing this module for
// a wire smoke test must not block on stdin.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  await runBot({ onBatch });
}
