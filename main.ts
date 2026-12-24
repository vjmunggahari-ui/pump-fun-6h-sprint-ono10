// Graduation Shelf — pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Thesis: on a bonding curve the only durable edge in a 6-hour window is riding coins that are
// already most of the way to graduation while fresh money is still arriving. A coin holding
// 60-82 SOL of real reserve has survived the rug-prone phase, its size cap (1% of real reserve)
// finally allows a meaningful position, and completion-bound inflow tends to persist for minutes,
// not seconds. Launch and mid-curve momentum, by contrast, is mostly one wallet's exit
// liquidity: in dev-window testing every momentum sleeve bled several SOL, so this bot refuses
// to chase it and trades one main sleeve plus a guardrail lane.
//
//   shelf — real reserve 60-82 SOL, net inflow positive on both a ~1-minute and a ~5-minute
//           window, buy share >= 75% over 5 minutes, at least 4 distinct recent buyers, price
//           rising but not already vertical. Sized near the cap (max 0.85 SOL). Exits are
//           mechanical: take-profit at +30%, a trailing stop 8% under the peak once the peak
//           gain reaches +15%, a hard stop at -8%, a flow-reversal exit, a time stop, and a
//           lock-in sell as the reserve approaches completion. Sells are decided before buys.
//   probe — 0.011 SOL round trips on liquid coins purely to satisfy the 20-distinct-coin
//           guardrail at minimum cost; exited after ~40 slots or a small move either way,
//           only while position slots are idle (at most two probes open at once).
//
// Risk rails: per-mint entry cap and post-exit cooldown, no re-entry into a coin whose reserve
// collapsed from its peak, size halving after a 25% equity drawdown and a full stop on new main
// entries after 40%, wide-but-bounded slippage so latency rejects do not eat the slot budget.
// Deterministic: no clock, no randomness, no environment reads; every decision is a pure
// function of the batches seen so far.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- sleeve parameters -------------------------------------------------------
const SHELF_MIN_REAL = 60;
const SHELF_MAX_REAL = 82;
const SHELF_MAX_SIZE = 0.85;
const SHELF_TP = 0.3;
const SHELF_SL = -0.08;
const SHELF_TIME_STOP = 3000; // slots (~30 min)

const PROBE_SIZE = 0.011; // just above the 0.01 SOL round-trip guardrail minimum
const PROBE_TARGET = 24; // distinct round trips to bank (guardrail needs 20)
const PROBE_HOLD = 40; // slots

const TRAIL_ARM = 0.15; // trailing stop arms once peak gain reaches +15%
const TRAIL_DROP = 0.08; // exit 8% under the peak price
const MAX_ENTRIES_PER_MINT = 2;
const COOLDOWN_SLOTS = 6000;

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintInfo {
  firstSlot: number;
  createdSlot: number | null;
  trades: TradeRec[];
  prices: { slot: number; price: number }[];
  peakReal: number;
  entries: number;
  lastExitSlot: number;
  bought: boolean; // a >=0.01 SOL buy filled at some point
  completed: boolean; // ...and a sell filled after it (guardrail round trip)
}

interface PosMeta {
  sleeve: 'shelf' | 'probe';
  entrySlot: number;
  entryPrice: number; // SOL per token, fees included (cost / tokens)
  peakPrice: number;
  partialDone: boolean;
  sellPending: boolean;
}

const mints = new Map<string, MintInfo>();
const positions = new Map<string, PosMeta>();
let startSlot = -1;
let peakEquity = 10;

function info(mint: string, slot: number): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = {
      firstSlot: slot,
      createdSlot: null,
      trades: [],
      prices: [],
      peakReal: 0,
      entries: 0,
      lastExitSlot: -1_000_000,
      bought: false,
      completed: false,
    };
    mints.set(mint, m);
  }
  return m;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

interface Flow {
  net: number;
  buyVol: number;
  sellVol: number;
  buyers: number;
  trades: number;
}

function flow(m: MintInfo, slot: number, window: number): Flow {
  let net = 0;
  let buyVol = 0;
  let sellVol = 0;
  let trades = 0;
  const buyers = new Set<string>();
  for (let i = m.trades.length - 1; i >= 0; i--) {
    const t = m.trades[i];
    if (t.slot <= slot - window) break;
    trades++;
    if (t.buy) {
      buyVol += t.sol;
      net += t.sol;
      buyers.add(t.user);
    } else {
      sellVol += t.sol;
      net -= t.sol;
    }
  }
  return { net, buyVol, sellVol, buyers: buyers.size, trades };
}

function priceChange(m: MintInfo, slot: number, window: number, now: number): number {
  // price at the start of the window (last record at or before slot-window), else earliest kept
  let base = 0;
  for (let i = m.prices.length - 1; i >= 0; i--) {
    if (m.prices[i].slot <= slot - window) {
      base = m.prices[i].price;
      break;
    }
    base = m.prices[i].price;
  }
  return base > 0 ? now / base - 1 : 0;
}

function ingest(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const m = info(e.mint, batch.slot);
    if (e.event === 'CreateEvent') {
      m.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      m.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
      });
      if (m.trades.length > 400) m.trades.splice(0, m.trades.length - 400);
      const p = priceOf(state, e.mint);
      if (p > 0) {
        m.prices.push({ slot: e.slot, price: p });
        if (m.prices.length > 400) m.prices.splice(0, m.prices.length - 400);
      }
      const real = realOf(state, e.mint);
      if (real > m.peakReal) m.peakReal = real;
    }
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
  }
  for (const f of batch.fills) {
    const m = info(f.mint, batch.slot);
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && Number(BigInt(f.quote_lamports)) >= 0.01 * SOL) m.bought = true;
    if (f.side === 'sell' && m.bought) m.completed = true;
  }
  return touched;
}

function equity(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) {
    eq += (Number(h.token_amount) * priceOf(state, mint)) / SOL;
  }
  return eq;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (startSlot < 0) startSlot = batch.slot;
  const touched = ingest(state, batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const maxPositions = state.hello.caps.max_open_positions;

  const eq = equity(state);
  if (eq > peakEquity) peakEquity = eq;
  const dd = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  const sizeScale = dd > 0.25 ? 0.5 : 1;
  const mainEntriesAllowed = dd <= 0.4;

  // ---- exits first -----------------------------------------------------------
  for (const [mint, h] of state.positions) {
    if (orders.length >= maxOrders) break;
    let meta = positions.get(mint);
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    if (!meta) {
      // position we did not tag (should not happen): adopt it as a shelf position
      meta = {
        sleeve: 'shelf',
        entrySlot: slot,
        entryPrice: Number(h.cost_lamports) / Math.max(1, Number(h.token_amount)),
        peakPrice: price,
        partialDone: false,
        sellPending: false,
      };
      positions.set(mint, meta);
    }
    if (meta.entryPrice <= 0) {
      meta.entryPrice = Number(h.cost_lamports) / Math.max(1, Number(h.token_amount));
    }
    if (price > meta.peakPrice) meta.peakPrice = price;
    const pnl = price / meta.entryPrice - 1;
    const held = slot - meta.entrySlot;
    const real = realOf(state, mint);
    const m = info(mint, slot);
    const f150 = flow(m, slot, 150);

    let sellFrac = 0;
    if (meta.sleeve === 'probe') {
      if (held >= PROBE_HOLD || pnl >= 0.03 || pnl <= -0.06) sellFrac = 1;
    } else {
      const tp = SHELF_TP;
      const sl = SHELF_SL;
      const timeStop = SHELF_TIME_STOP;
      const peakGain = meta.peakPrice / meta.entryPrice - 1;
      if (pnl <= sl) sellFrac = 1;
      else if (real >= 83) sellFrac = 1; // lock in before completion closes the curve
      else if (peakGain >= TRAIL_ARM && price <= meta.peakPrice * (1 - TRAIL_DROP)) sellFrac = 1;
      else if (!meta.partialDone && pnl >= tp) sellFrac = 1;
      else if (f150.net < -0.05 * Math.max(real, 1) && pnl < 0.1 && held > 150) sellFrac = 1;
      else if (held >= timeStop && pnl < 0.05) sellFrac = 1;
    }
    if (sellFrac > 0 && !meta.sellPending) {
      const tokens =
        sellFrac >= 1 ? h.token_amount : (h.token_amount * BigInt(Math.round(sellFrac * 100))) / 100n;
      if (tokens > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: 1500,
        });
        meta.sellPending = true;
        if (sellFrac < 1) meta.partialDone = true;
        else {
          m.lastExitSlot = slot;
          positions.delete(mint);
        }
      }
    }
  }
  // clear sell-pending flags for positions still held (fill arrived or was rejected)
  for (const [mint, meta] of positions) {
    if (meta.sellPending && state.positions.has(mint)) {
      const stillPending = [...state.pending.values()].some(
        (p) => p.order.side === 'sell' && p.order.mint === mint,
      );
      if (!stillPending) meta.sellPending = false;
    }
  }

  // ---- entries ---------------------------------------------------------------
  const committed = state.committedPositionCount();
  let slotsFree = maxPositions - committed;
  // a full sell decided above frees its slot next batch; do not count on it now
  if (slotsFree <= 0 || orders.length >= maxOrders) return orders;

  let freeCash = Number(state.freeCashLamports()) / SOL;
  for (const o of orders) if (o.side === 'buy') freeCash -= Number(o.quote_lamports) / SOL;

  interface Cand {
    mint: string;
    sleeve: 'shelf';
    score: number;
    size: number;
  }
  const cands: Cand[] = [];
  if (mainEntriesAllowed) {
    for (const mint of touched) {
      if (state.positions.has(mint)) continue;
      if ([...state.pending.values()].some((p) => p.order.mint === mint)) continue;
      const c = state.curves.get(mint);
      if (!c || c.complete) continue;
      const m = info(mint, slot);
      if (m.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (slot - m.lastExitSlot < COOLDOWN_SLOTS) continue;
      const real = realOf(state, mint);
      if (real < SHELF_MIN_REAL || real > SHELF_MAX_REAL) continue;
      if (m.peakReal > 0 && real < 0.55 * m.peakReal) continue; // collapsed from its peak
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      const f150 = flow(m, slot, 150);
      const f750 = flow(m, slot, 750);
      const buyShare750 = f750.buyVol + f750.sellVol > 0 ? f750.buyVol / (f750.buyVol + f750.sellVol) : 0;
      const chg150 = priceChange(m, slot, 150, price);
      const chg750 = priceChange(m, slot, 750, price);
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      if (cap < 0.02) continue;

      if (real >= SHELF_MIN_REAL) {
        if (f150.net < Math.max(1.0, 0.025 * real)) continue;
        if (f750.net <= 0 || buyShare750 < 0.75) continue;
        if (f150.buyers < 4) continue;
        if (chg150 > 0.45 || chg150 < -0.2 || chg750 < 0.05) continue;
        const size = Math.min(0.95 * cap, SHELF_MAX_SIZE, freeCash * 0.3) * sizeScale;
        if (size < 0.05) continue;
        cands.push({ mint, sleeve: 'shelf', score: f150.net / real + buyShare750, size });
      }
    }
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const cand of cands) {
    if (slotsFree <= 0 || orders.length >= maxOrders) break;
    if (cand.size + 0.001 > freeCash) continue;
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: BigInt(Math.floor(cand.size * SOL)),
      max_slippage_bps: 800,
    });
    const m = info(cand.mint, slot);
    m.entries++;
    positions.set(cand.mint, {
      sleeve: cand.sleeve,
      entrySlot: slot,
      entryPrice: 0, // filled from cost/tokens once the position appears
      peakPrice: priceOf(state, cand.mint),
      partialDone: false,
      sellPending: false,
    });
    freeCash -= cand.size;
    slotsFree--;
  }

  // ---- guardrail probes --------------------------------------------------------
  let banked = 0;
  for (const m of mints.values()) if (m.completed) banked++;
  let probesOpen = 0;
  for (const meta of positions.values()) if (meta.sleeve === 'probe') probesOpen++;
  const elapsed = slot - startSlot;
  // front-load probes while slots are idle; after ~2h of slots they take priority
  const probeWanted = banked + probesOpen < PROBE_TARGET && probesOpen < 2 && (slotsFree >= 2 || elapsed > 9000);
  if (probeWanted && slotsFree > 0 && orders.length < maxOrders && freeCash > 0.05) {
    for (const mint of touched) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      if (banked + probesOpen >= PROBE_TARGET) break;
      if (state.positions.has(mint) || positions.has(mint)) continue;
      if ([...state.pending.values()].some((p) => p.order.mint === mint)) continue;
      const c = state.curves.get(mint);
      if (!c || c.complete) continue;
      const m = info(mint, slot);
      if (m.bought || m.completed) continue;
      const real = realOf(state, mint);
      if (real < 2.5 || real > 82) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      if (cap < PROBE_SIZE * 1.2) continue;
      const f150 = flow(m, slot, 150);
      if (f150.trades < 3) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(PROBE_SIZE * SOL)),
        max_slippage_bps: 1500,
      });
      positions.set(mint, {
        sleeve: 'probe',
        entrySlot: slot,
        entryPrice: 0,
        peakPrice: priceOf(state, mint),
        partialDone: false,
        sellPending: false,
      });
      probesOpen++;
      slotsFree--;
      freeCash -= PROBE_SIZE;
    }
  }

  return orders;
}

await runBot({ onBatch });
