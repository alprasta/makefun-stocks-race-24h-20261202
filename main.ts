// Four Tranche — a two-layer scalper for the 24h tokenized-stocks race.
//
// The dev window is a slow grind, not a BTC-style sprint: the four xStocks
// move only 1-9 bps a minute, NVDAX and TSLAX do the moving, QQQX and SPYX
// mostly sit flat, and a full-size round trip costs about 42 bps (10 bps fee
// + 5 bps slippage each way, plus impact). So the bot runs the same
// tranche-grid family as a single-asset scalper, retuned for these costs and
// these speeds, per symbol:
//
// The micro layer buys small dips under the 10-bar mean — 20 bps under, in
// 50-USDC tranches — and lets go on a +160 bps target, a -120 bps stop, or
// 60 bars of age. At 42 bps a round trip the target has to be wide; the
// layer is nearly break-even on its own and exists to keep the bot trading
// while the core waits.
//
// The core layer is the edge. It fires only on a real breakout: the close
// 18 bps over the 120-bar mean while that mean is not falling over the last
// 60 bars. It commits up to half the equity (the weight cap) in 150-USDC
// slices, takes half off at +450 bps, stops the rest at -150 bps, and the
// surviving half leaves when price mean-reverts back across the 120-bar
// mean. Dip entries against the long mean are tuned off on this window —
// they caught falling knives in the afternoon fade and lost money.
//
// A drawdown brake dumps everything if equity slips 2% off its peak, and
// from bar 1260 the bot flattens and stops entering for good, so the window
// never ends holding a stale bag.
//
// Two details matter more than they look. A fill's decided_bar is a
// millisecond timestamp, not a bar index, so a tranche's age is counted from
// the sequence number of the batch its buy fill arrived in — counting from
// decided_bar would age every tranche by millions of bars at once. And the
// flatten zone is a hard gate: once the flatten bar is reached the callback
// returns on the spot — sell everything if anything is held, otherwise
// nothing — and no later code path can enter again. All money is big integers
// in USDC raw units (6 decimals); every comparison is exact integer
// arithmetic, so two runs on the same bars produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';

const BPS = 10000n;
const USDC = 1000000n;

// --- tuned sizes (USDC raw units) -------------------------------------------
const MICRO_NOTIONAL = 50n * USDC; // one micro tranche
const MICRO_CAP = 250n * USDC; // micro layer never grows a symbol past this value
const CORE_SLICE = 150n * USDC; // core entries are split into pieces this big
const SLICE_FLOOR = 105n * USDC; // a leftover below this folds into the last piece
const MAX_SLIP_BPS = 150; // bps of room around the latest close, buys and sells
const FLATTEN_BAR = 1260; // from this bar index on: sell all, never enter

// --- tuned thresholds (bps, unless noted) ------------------------------------
const MICRO_MEAN_LEN = 10;
const MICRO_DIP_BPS = 20n; // close this far under the 10-bar mean to buy the dip
const MICRO_TAKE_BPS = 160n; // micro profit target
const MICRO_STOP_BPS = -120n; // micro stop
const MICRO_MAX_AGE = 60; // micro bars held at most
const MICRO_UPTREND_ONLY = false; // trend filter tuned off on this window
const TREND_MEAN_LEN = 30; // the trend mean the (off) micro filter reads
const TREND_SLOPE_LOOKBACK = 0; // 0: the slope arm of the filter is off too
const CORE_MEAN_LEN = 120;
const CORE_DIP_BPS = 0n; // dip entries tuned off (0: the arm never fires)
const CORE_RALLY_BPS = 18n; // close this far over the mean to buy the breakout
const CORE_TAKE_BPS = 450n; // core half-take
const CORE_STOP_BPS = -150n; // core stop
const CORE_SLOPE_LOOKBACK = 60; // rally needs the 120-bar mean not falling
const BRAKE_BPS = 200n; // equity at or below 98% of peak trips the brake

// --- ledger -------------------------------------------------------------------
// One book per symbol, keyed by the ticker in hello's order (NVDAX, QQQX,
// SPYX, TSLAX). Every symbol carries its own closes, rolling means, mean
// history and open tranches; cash and the equity peak are shared.
let nextUid = 1;
let peakEquity = 0n;
const tranches = new Map(); // symbol -> open tranches, oldest first by uid
const pending = new Map(); // client id -> { side, symbol, uid, kind, dir }
const closes = new Map(); // symbol -> latest closes, oldest first
const sums = new Map(); // symbol -> Map(window length -> rolling sum of closes)
const meanHist = new Map(); // symbol -> Map(window length -> one mean per bar)

function book(map, symbol, init) {
  let b = map.get(symbol);
  if (b === undefined) {
    b = init();
    map.set(symbol, b);
  }
  return b;
}

function gainBps(price, entry) {
  return ((price - entry) * BPS) / entry; // truncating integer division
}

// True when close sits at least `dip` bps under `mean` (integer cross-multiplied).
function underBy(close, mean, dip) {
  return (mean - close) * BPS >= dip * mean;
}

// True when close sits at least `dip` bps over `mean`.
function overBy(close, mean, dip) {
  return (close - mean) * BPS >= dip * mean;
}

// Split a value into CORE_SLICE-sized pieces: full slices while one fits, then
// a leftover of at least SLICE_FLOOR stands alone, a smaller leftover joins the
// last piece, and a lone leftover under SLICE_FLOOR goes out as a single piece.
function chopValue(total) {
  const pieces = [];
  let rest = total;
  while (rest >= CORE_SLICE) {
    pieces.push(CORE_SLICE);
    rest -= CORE_SLICE;
  }
  if (rest >= SLICE_FLOOR) pieces.push(rest);
  else if (rest > 0n) {
    if (pieces.length > 0) pieces[pieces.length - 1] += rest;
    else pieces.push(rest);
  }
  return pieces;
}

// Record this bar's close in every rolling window, and log each window's mean
// once it exists. Means are integer-divided, matching the tuning simulator.
function recordClose(symbol, close) {
  const cs = book(closes, symbol, () => []);
  cs.push(close);
  const ss = book(sums, symbol, () => new Map());
  const hs = book(meanHist, symbol, () => new Map());
  for (const len of [MICRO_MEAN_LEN, CORE_MEAN_LEN, TREND_MEAN_LEN]) {
    const sum = (ss.get(len) ?? 0n) + close;
    const over = cs.length > len ? cs[cs.length - 1 - len] : 0n;
    ss.set(len, sum - over);
    if (cs.length >= len) {
      const hist = book(hs, len, () => []);
      hist.push(ss.get(len) / BigInt(len));
    }
  }
}

function meanOf(symbol, len) {
  const cs = closes.get(symbol);
  if (cs === undefined || cs.length < len) return null;
  return sums.get(symbol).get(len) / BigInt(len);
}

// True when the mean of `len` is not falling: the latest reading is at least
// the one logged `back` bars ago; with too few readings logged, call it fine.
function meanNotFalling(symbol, len, back) {
  const hist = (meanHist.get(symbol) ?? new Map()).get(len) ?? [];
  if (hist.length <= back) return true;
  return hist[hist.length - 1] >= hist[hist.length - 1 - back];
}

// True when the mean of `len` is rising over the lookback (used for micro entries).
function trendRising(symbol, len, back) {
  const hist = (meanHist.get(symbol) ?? new Map()).get(len) ?? [];
  if (hist.length <= back) return false;
  return hist[hist.length - 1] > hist[hist.length - 1 - back];
}

// --- order builders -----------------------------------------------------------
// Client ids are built from the bar seq, the symbol, the tranche uid and the
// piece index, with a leading letter for buys (b + kind) vs sells (s).
// Nothing starts with an underscore, and the same id is never reused in a run.
function buyId(kind, symbol, seq, uid, piece) {
  return `b${kind}${symbol}${seq}u${uid}p${piece}`;
}
function sellId(symbol, seq, uid, piece) {
  return `s${symbol}${seq}u${uid}p${piece}`;
}

function buyOrder(kind, dir, symbol, seq, uid, piece, notional) {
  const id = buyId(kind, symbol, seq, uid, piece);
  pending.set(id, { side: 'buy', symbol, uid, kind, dir });
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS, client_id: id };
}

function sellOrder(symbol, seq, uid, piece, qty) {
  const id = sellId(symbol, seq, uid, piece);
  pending.set(id, { side: 'sell', symbol, uid, kind: '', dir: '' });
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIP_BPS, client_id: id };
}

// Orders selling `qty` of a tranche: the whole position goes out as one order,
// a part is split the same way as a buy, each piece but the last taking qty in
// proportion to its value, and the last piece taking whatever quantity is left.
function sellQty(state, symbol, tranche, qty, close) {
  if (qty <= 0n) return [];
  const held = state.positions.get(symbol);
  const totalQty = held === undefined ? 0n : held.qty;
  if (qty >= totalQty) return [sellOrder(symbol, state.seq, tranche.uid, 0, qty)];
  const val = state.value(symbol, qty, close);
  const pieces = chopValue(val);
  const orders = [];
  let used = 0n;
  for (let i = 0; i < pieces.length; i++) {
    let q;
    if (i === pieces.length - 1) q = qty - used;
    else {
      q = (qty * pieces[i]) / val;
      used += q;
    }
    if (q > 0n) orders.push(sellOrder(symbol, state.seq, tranche.uid, i, q));
  }
  return orders;
}

// --- fills --------------------------------------------------------------------
// Fold the batch's fills into the tranche book. A fill we never ordered, or
// one that did not fill, is ignored. A buy fill opens a tranche whose age is
// counted from this batch's seq (the fill arrived here, one bar after it was
// decided). A sell fill shrinks its tranche by the filled qty and notional,
// floors both at zero, and drops the tranche when either hits zero.
function foldFills(state, batch) {
  for (const fill of batch.fills) {
    const rec = pending.get(fill.client_id);
    pending.delete(fill.client_id);
    if (rec === undefined || fill.status !== 'filled') continue;
    if (rec.side === 'buy') {
      book(tranches, rec.symbol, () => []).push({
        uid: rec.uid,
        qty: BigInt(fill.qty),
        notional: BigInt(fill.notional_quote_units),
        entry: BigInt(fill.price),
        kind: rec.kind,
        dir: rec.dir,
        fillSeq: state.seq,
      });
      continue;
    }
    const ts = tranches.get(rec.symbol) ?? [];
    const idx = ts.findIndex((t) => t.uid === rec.uid);
    if (idx < 0) continue;
    const t = ts[idx];
    t.qty -= BigInt(fill.qty);
    if (t.qty < 0n) t.qty = 0n;
    t.notional -= BigInt(fill.notional_quote_units);
    if (t.notional < 0n) t.notional = 0n;
    if (t.qty === 0n || t.notional === 0n) ts.splice(idx, 1);
  }
}

// --- exits --------------------------------------------------------------------
// Per-tranche exit for this bar, or null when the tranche stays open. Micro
// tranches leave on the stop, the profit target, or old age. Core tranches
// leave on the stop; a core tranche at its target sells half and becomes a
// remainder at once, and a remainder leaves on the stop or when the close
// mean-reverts back across the 120-bar mean — from above for a dip entry,
// from below for a rally entry.
function trancheExit(state, symbol, tranche, close, meanCore) {
  const gain = gainBps(close, tranche.entry);
  if (tranche.kind === 'micro') {
    if (gain <= MICRO_STOP_BPS) return sellQty(state, symbol, tranche, tranche.qty, close);
    if (gain >= MICRO_TAKE_BPS) return sellQty(state, symbol, tranche, tranche.qty, close);
    if (state.seq - tranche.fillSeq >= MICRO_MAX_AGE) return sellQty(state, symbol, tranche, tranche.qty, close);
    return null;
  }
  if (gain <= CORE_STOP_BPS) return sellQty(state, symbol, tranche, tranche.qty, close);
  if (tranche.kind === 'core' && gain >= CORE_TAKE_BPS) {
    tranche.kind = 'core2';
    return sellQty(state, symbol, tranche, tranche.qty / 2n, close);
  }
  if (tranche.kind === 'core2' && meanCore !== null) {
    if (tranche.dir === 'dip' && close >= meanCore) return sellQty(state, symbol, tranche, tranche.qty, close);
    if (tranche.dir === 'rally' && close < meanCore) return sellQty(state, symbol, tranche, tranche.qty, close);
  }
  return null;
}

// --- entries ------------------------------------------------------------------
// Core first: a breakout against the 120-bar mean — the close 18 bps over it
// while the mean is not falling — commits cash up to the weight cap in
// 150-USDC slices, but only with no core tranche open and cash of at least
// one slice floor. (The dip arm is tuned off: CORE_DIP_BPS is 0.)
function coreEntry(state, symbol, close, meanCore, cashLeft, bought) {
  if (meanCore === null) return null;
  const ts = tranches.get(symbol) ?? [];
  if (ts.some((t) => t.kind === 'core' || t.kind === 'core2')) return null;
  if (cashLeft < SLICE_FLOOR) return null;
  let dir = null;
  if (CORE_DIP_BPS > 0n && underBy(close, meanCore, CORE_DIP_BPS)) dir = 'dip';
  else if (overBy(close, meanCore, CORE_RALLY_BPS) && meanNotFalling(symbol, CORE_MEAN_LEN, CORE_SLOPE_LOOKBACK)) dir = 'rally';
  if (dir === null) return null;
  const held = state.positions.get(symbol);
  const posVal = state.value(symbol, held === undefined ? 0n : held.qty, close);
  const room = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS - posVal - bought;
  const budget = cashLeft < room ? cashLeft : room;
  if (budget < SLICE_FLOOR) return null;
  const orders = [];
  const pieces = chopValue(budget);
  for (let i = 0; i < pieces.length; i++) {
    const uid = nextUid++;
    orders.push(buyOrder('core', dir, symbol, state.seq, uid, i, pieces[i]));
  }
  return orders.length > 0 ? { orders, spent: budget } : null;
}

// Micro: a close 20 bps under the 10-bar mean buys one 50-USDC tranche,
// while cash covers it, the tranche fits the weight room, and the symbol's
// position is worth under 250 USDC. (The uptrend filter is tuned off.)
function microEntry(state, symbol, close, meanMicro, meanTrend, cashLeft, bought) {
  if (meanMicro === null || meanTrend === null) return null;
  if (!underBy(close, meanMicro, MICRO_DIP_BPS)) return null;
  if (cashLeft < MICRO_NOTIONAL) return null;
  const held = state.positions.get(symbol);
  const posVal = state.value(symbol, held === undefined ? 0n : held.qty, close);
  const room = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS - posVal - bought;
  if (MICRO_NOTIONAL > room) return null;
  if (posVal + bought >= MICRO_CAP) return null;
  const uptrend = close >= meanTrend || (TREND_SLOPE_LOOKBACK > 0 && trendRising(symbol, TREND_MEAN_LEN, TREND_SLOPE_LOOKBACK));
  if (MICRO_UPTREND_ONLY && !uptrend) return null;
  const uid = nextUid++;
  return { orders: [buyOrder('micro', 'dip', symbol, state.seq, uid, 0, MICRO_NOTIONAL)], spent: MICRO_NOTIONAL };
}

// --- the batch callback -------------------------------------------------------
async function onBatch(state, batch) {
  foldFills(state, batch);
  for (const bar of batch.bars) recordClose(bar.symbol, BigInt(bar.c));
  if (state.warmingUp) return [];
  const cap = state.hello.caps.max_orders_per_bar;
  const trim = (orders) => orders.slice(0, cap);
  if (state.equity > peakEquity) peakEquity = state.equity;
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const heldAny = symbols.some((s) => (tranches.get(s) ?? []).length > 0);

  // (1) Flatten zone — HARD GATE: from bar 1260 on, sell everything and never
  // enter again. This returns on every path; nothing below can run past it.
  if (state.seq >= FLATTEN_BAR) {
    if (!heldAny) return [];
    const orders = [];
    for (const s of symbols) {
      const close = state.close(s);
      if (close === null) continue;
      for (const t of tranches.get(s) ?? []) orders.push(...sellQty(state, s, t, t.qty, close));
    }
    return trim(orders);
  }
  // (2) Drawdown brake: a held position 2% or more under the equity peak.
  if (heldAny && peakEquity > 0n && state.equity * BPS <= peakEquity * (BPS - BRAKE_BPS)) {
    const orders = [];
    for (const s of symbols) {
      const close = state.close(s);
      if (close === null) continue;
      for (const t of tranches.get(s) ?? []) orders.push(...sellQty(state, s, t, t.qty, close));
    }
    return trim(orders);
  }
  // (3) Per-tranche exits, oldest first; if any fires, exits only this bar.
  const exits = [];
  for (const s of symbols) {
    const close = state.close(s);
    if (close === null) continue;
    const meanCore = meanOf(s, CORE_MEAN_LEN);
    const ordered = [...(tranches.get(s) ?? [])].sort((a, b) => a.uid - b.uid);
    for (const t of ordered) {
      const out = trancheExit(state, s, t, close, meanCore);
      if (out !== null) exits.push(...out);
    }
  }
  if (exits.length > 0) return trim(exits);
  // (4) Entries: per symbol in hello order, core first, then micro.
  const out = [];
  let cashLeft = state.cash;
  const bought = new Map();
  for (const s of symbols) {
    const close = state.close(s);
    if (close === null) continue;
    const meanMicro = meanOf(s, MICRO_MEAN_LEN);
    const meanCore = meanOf(s, CORE_MEAN_LEN);
    const meanTrend = meanOf(s, TREND_MEAN_LEN);
    const boughtSoFar = bought.get(s) ?? 0n;
    const core = coreEntry(state, s, close, meanCore, cashLeft, boughtSoFar);
    if (core !== null) {
      out.push(...core.orders);
      cashLeft -= core.spent;
      bought.set(s, boughtSoFar + core.spent);
      continue;
    }
    const micro = microEntry(state, s, close, meanMicro, meanTrend, cashLeft, boughtSoFar);
    if (micro !== null) {
      out.push(...micro.orders);
      cashLeft -= micro.spent;
      bought.set(s, boughtSoFar + micro.spent);
    }
  }
  return trim(out);
}

await runBars({ onBatch });
