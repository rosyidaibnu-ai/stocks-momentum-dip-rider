// stocks-momentum-dip-rider — "Momentum rotation + dip ladder" for make.fun
// stocks-race-24h-20261202-0400 (race a tokenized-stock trading bot, 24h).
//
// Idea, found by backtesting the kit's frozen 24h dev window with a simulator
// that reproduces the harness fill model (10 bps fee, 5 bps slippage,
// constant-product impact against the bar's open depth):
//   * The four xStocks move at very different speeds on 1-minute bars:
//     NVDAX ~9.4 bps/min, TSLAX ~5.0, QQQX ~2.1, SPYX ~1.4. A full round
//     trip costs ~42 bps, so active trading on QQQX/SPYX is hopeless —
//     their whole 60-bar range (mean 27/14 bps) is smaller than the cost.
//     The house baselines prove it: momentum -$36.40, rsi-bollinger -$31.87,
//     adx-momentum -$54.51, ema-cross -$64.77 on this dev window, all with
//     75-175 trades. Only buy-and-hold made money (+$1.96, 4 trades).
//   * What works is (a) holding only the assets whose trailing 60-bar
//     return is clearly positive (top 3, return > +30 bps), rebalanced
//     every 24 bars — it rides the uptrends and sits in cash in the
//     downtrends (+$6.18 alone, 22 trades); and (b) a dip-buy ladder on
//     the two volatile assets (NVDAX, TSLAX): buy 12.5%-of-equity slices
//     on dips of >= 1.6% below the trailing 60-bar high, exit at +1.5% or
//     -1.0% or after 720 bars (+$4.12 alone, 16 trades). Together, with a
//     +2.0% take-profit on momentum positions, the combination made
//     +$14.75 on the dev window (34 trades, max drawdown 1.5%), beating
//     every baseline and buy-and-hold.
//   * The two sleeves share one account but keep separate books: a
//     momentum exit sells the whole aggregate position of its symbol
//     (dip slices included); a dip exit sells only its own slice.
//   * Guardrails: 34 trades on the dev window clears the 20-trade bar
//     with margin, and the 1.5% max drawdown is far under the 25% cap.
//
// Rules (all comparisons exact bigint arithmetic on raw price units):
//   - Momentum: every 24 bars (counted from the end of any warm-up),
//     rank the four assets by trailing 60-bar return; hold the top 3
//     whose return is above +30 bps. Sell a held asset that drops out;
//     buy a new one at min(50% of equity less what is already held,
//     cash split evenly over the newcomers).
//   - Momentum exits, checked every bar: sell everything on +2.0%
//     take-profit over the entry fill, a 1.0% trailing stop off the peak
//     close, or a 1.5% hard stop under the entry fill.
//   - Dip ladder (NVDAX, TSLAX only): buy a 12.5% slice when the close
//     is >= 1.6% below the high of the last 60 closes, at most 3 slices
//     per asset; each slice exits at +1.5%, -1.0%, or after 720 bars.
//   - Deterministic: no randomness, no wall clock, no environment reads.
//   - Speaks agent-fun/bars-replay/v1 through the vendored kit shim.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const DIP_SYMBOLS = ['NVDAX', 'TSLAX'];

// --- tuned constants (backtested on the kit's dev window; see header) ---
const LOOKBACK_BARS = 60; // trailing return window for the momentum rank
const REBALANCE_EVERY = 24; // bars between momentum rebalances
const MOM_TOP_N = 3; // hold at most the top 3 assets by trailing return
const MOM_THRESHOLD_BPS = 30; // ... only while the return beats +0.30%
const MOM_TP_BPS = 200; // momentum take-profit: +2.0% over the entry fill
const MOM_TRAIL_BPS = 100; // momentum trailing stop: 1.0% below the peak close
const MOM_STOP_BPS = 150; // momentum hard stop: 1.5% below the entry fill
const DIP_WINDOW = 60; // bars whose high the close must dip below
const DIP_BPS = 160; // ... by at least 1.6%
const DIP_SLICE_BPS = 1250; // each dip slice is 12.5% of equity
const DIP_MAX_SLICES = 3; // ... at most 3 slices per asset
const DIP_TP_BPS = 150; // dip slice take-profit: +1.5% over its fill
const DIP_STOP_BPS = 100; // dip slice stop: 1.0% under its fill
const DIP_HOLD_BARS = 720; // dip slice time exit: 720 bars
const MAX_SLIPPAGE_BPS = 300; // 3% from the latest close, all orders
const MAX_ORDERS = 16; // caps.max_orders_per_bar

// --- state, all rebuilt from the bars and fills the harness sends ---
const closes = new Map<string, bigint[]>();
interface MomPos { qty: bigint; entryPx: bigint; peakPx: bigint; pendBuy: boolean; pendExit: boolean }
const mom = new Map<string, MomPos>();
interface DipSlice { qty: bigint; entryPx: bigint; bar: number; exiting: boolean; exitId: string | null }
const dips = new Map<string, DipSlice[]>();
const dipPendBuy = new Map<string, number>(); // symbol -> bar index the buy was decided on
const dipExitById = new Map<string, { symbol: string; slice: DipSlice }>();
let idSeq = 0;
function nextId(prefix: string): string {
  idSeq += 1;
  return `${prefix}-${idSeq}`;
}

function closesOf(symbol: string): bigint[] {
  let a = closes.get(symbol);
  if (a === undefined) closes.set(symbol, (a = []));
  return a;
}

function windowHigh(symbol: string, n: number): bigint {
  const a = closesOf(symbol);
  let hi = a[a.length - 1] as bigint;
  for (let j = a.length - 2; j >= a.length - n && j >= 0; j--) {
    const c = a[j] as bigint;
    if (c > hi) hi = c;
  }
  return hi;
}

function trailingReturnBps(symbol: string): bigint | null {
  const a = closesOf(symbol);
  if (a.length <= LOOKBACK_BARS) return null;
  const now = a[a.length - 1] as bigint;
  const then = a[a.length - 1 - LOOKBACK_BARS] as bigint;
  return ((now - then) * 10000n) / then;
}

function heldQty(state: BarsState, symbol: string): bigint {
  return state.positions.get(symbol)?.qty ?? 0n;
}

function learnFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const tag = fill.client_id.split('-')[0];
    if (fill.side === 'buy' && tag === 'mom') {
      const p = mom.get(fill.symbol);
      if (fill.status === 'filled') {
        if (p === undefined) {
          mom.set(fill.symbol, { qty: BigInt(fill.qty), entryPx: BigInt(fill.price), peakPx: BigInt(fill.price), pendBuy: false, pendExit: false });
        } else {
          p.qty += BigInt(fill.qty);
          p.entryPx = BigInt(fill.price);
          p.peakPx = BigInt(fill.price);
          p.pendBuy = false;
        }
      } else if (p !== undefined) {
        p.pendBuy = false;
      }
    } else if (fill.side === 'buy' && tag === 'dip') {
      if (fill.status === 'filled') {
        const bar = dipPendBuy.get(fill.symbol) ?? 0;
        const list = dips.get(fill.symbol) ?? [];
        list.push({ qty: BigInt(fill.qty), entryPx: BigInt(fill.price), bar, exiting: false, exitId: null });
        dips.set(fill.symbol, list);
      }
      dipPendBuy.delete(fill.symbol);
    } else if (fill.side === 'sell' && tag === 'mom') {
      const p = mom.get(fill.symbol);
      if (p !== undefined) p.pendExit = false;
      if (fill.status === 'filled') {
        // A momentum exit sells the whole aggregate position, dip slices included.
        mom.delete(fill.symbol);
        dips.set(fill.symbol, []);
      }
    } else if (fill.side === 'sell' && tag === 'dip') {
      const rec = dipExitById.get(fill.client_id);
      if (rec !== undefined) {
        dipExitById.delete(fill.client_id);
        if (fill.status === 'filled') {
          let left = BigInt(fill.qty);
          const list = dips.get(rec.symbol) ?? [];
          for (const sl of list) {
            if (left <= 0n) break;
            const take = sl.qty < left ? sl.qty : left;
            sl.qty -= take;
            left -= take;
          }
          dips.set(rec.symbol, list.filter((sl) => sl.qty > 0n));
        } else {
          rec.slice.exiting = false;
          rec.slice.exitId = null;
        }
      }
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  learnFills(batch);
  for (const bar of batch.bars) closesOf(bar.symbol).push(BigInt(bar.c));
  if (state.warmingUp) return [];

  const orders: OrderInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;

  // ---- momentum exits, checked every bar ----
  for (const symbol of SYMBOLS) {
    const p = mom.get(symbol);
    if (p === undefined || p.qty <= 0n || p.pendExit) continue;
    const close = state.close(symbol);
    if (close === null) continue;
    if (close > p.peakPx) p.peakPx = close;
    const takeProfit = close * 10000n >= p.entryPx * BigInt(10000 + MOM_TP_BPS);
    const trailingStop = close * 10000n <= p.peakPx * BigInt(10000 - MOM_TRAIL_BPS);
    const hardStop = close * 10000n <= p.entryPx * BigInt(10000 - MOM_STOP_BPS);
    if (takeProfit || trailingStop || hardStop) {
      const qty = heldQty(state, symbol);
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('mom-s') });
        p.pendExit = true;
      }
    }
  }
  if (orders.length > 0) return orders.slice(0, MAX_ORDERS);

  // ---- momentum rebalance ----
  const scored = batch.seq - state.warmupBars;
  if (scored >= LOOKBACK_BARS && scored % REBALANCE_EVERY === 0) {
    const ranked: { symbol: string; ret: bigint }[] = [];
    for (const symbol of SYMBOLS) {
      const r = trailingReturnBps(symbol);
      if (r !== null) ranked.push({ symbol, ret: r });
    }
    ranked.sort((a, b) => {
      if (a.ret !== b.ret) return a.ret > b.ret ? -1 : 1;
      return a.symbol > b.symbol ? -1 : a.symbol < b.symbol ? 1 : 0;
    });
    const want = ranked.filter((x) => x.ret > BigInt(MOM_THRESHOLD_BPS)).slice(0, MOM_TOP_N).map((x) => x.symbol);
    for (const symbol of [...mom.keys()]) {
      const p = mom.get(symbol);
      if (p !== undefined && p.qty > 0n && !want.includes(symbol)) {
        const qty = heldQty(state, symbol);
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('mom-s') });
          p.pendExit = true;
        }
      }
    }
    if (orders.length > 0) return orders.slice(0, MAX_ORDERS);
    const fresh = want.filter((s) => {
      const p = mom.get(s);
      return (p === undefined || p.qty <= 0n) && !(p?.pendBuy ?? false);
    });
    if (fresh.length > 0) {
      const share = cashLeft / BigInt(fresh.length);
      for (const symbol of fresh) {
        const room = state.weightRoom(symbol);
        const per = room < share ? room : share;
        if (per < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: per, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('mom-b') });
        const p = mom.get(symbol);
        if (p === undefined) mom.set(symbol, { qty: 0n, entryPx: 0n, peakPx: 0n, pendBuy: true, pendExit: false });
        else p.pendBuy = true;
        cashLeft -= per;
      }
      if (orders.length > 0) return orders.slice(0, MAX_ORDERS);
    }
  }

  // ---- dip ladder (NVDAX, TSLAX only) ----
  for (const symbol of DIP_SYMBOLS) {
    const a = closesOf(symbol);
    if (a.length <= DIP_WINDOW) continue;
    const close = a[a.length - 1] as bigint;
    const k = a.length - 1;
    const list = dips.get(symbol) ?? [];
    for (const sl of list) {
      if (sl.qty <= 0n || sl.exiting) continue;
      const takeProfit = close * 10000n >= sl.entryPx * BigInt(10000 + DIP_TP_BPS);
      const stop = close * 10000n <= sl.entryPx * BigInt(10000 - DIP_STOP_BPS);
      const aged = k - sl.bar >= DIP_HOLD_BARS;
      if (takeProfit || stop || aged) {
        const id = nextId('dip-s');
        orders.push({ side: 'sell', symbol, qty: sl.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        sl.exiting = true;
        sl.exitId = id;
        dipExitById.set(id, { symbol, slice: sl });
      }
    }
    const live = list.filter((sl) => sl.qty > 0n).length + (dipPendBuy.has(symbol) ? 1 : 0);
    if (live >= DIP_MAX_SLICES) continue;
    const hi = windowHigh(symbol, DIP_WINDOW + 1);
    if (close * 10000n > hi * BigInt(10000 - DIP_BPS)) continue;
    const room = state.weightRoom(symbol);
    let amt = (BigInt(DIP_SLICE_BPS) * state.equity) / 10000n;
    if (amt > room) amt = room;
    if (amt > cashLeft) amt = cashLeft;
    if (amt < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('dip-b') });
    dipPendBuy.set(symbol, k);
    cashLeft -= amt;
  }
  return orders.slice(0, MAX_ORDERS);
}

await runBars({ onBatch });
