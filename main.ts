// Cinder Reef — a patient, defensive hourly bot for the bars-replay/v1 harness.
//
// The scored window is 72 hourly bars, cold start, long-only, seven
// Solana-ecosystem assets, and the bar to clear is an equal-weight buy-and-hold
// basket that sits ~99% invested whatever happens. Hourly momentum in this
// universe mostly buys local tops, so this bot trades rarely and only on
// evidence that has had time to form:
//
//   1. Slow trend sleeve: an asset earns a place only when its close is above
//      its 24-bar EMA, the 12-bar EMA is above the 24-bar, and its 12h return
//      is positive. Gross exposure scales with how many assets qualify, so a
//      broad advance is ridden near fully invested and a narrow one is not.
//   2. Mean-reversion sleeve: when few assets trend, deeply oversold assets
//      (12h drop beyond 3%) that have stopped falling get a small allocation,
//      harvested at +4% — dip-buying with a short leash, mostly in cash.
//   3. Exits are catastrophic-only (wide volatility-scaled trailing stop, deep
//      underwater cut) plus a portfolio drawdown brake at each rebalance, so
//      ordinary hourly noise never shakes the bot out of a position.
//
// Rebalances happen every 12 bars after an initial 6-bar observation period;
// between them only exits fire. Everything is decided from the bars the
// harness sends (hello, then one batch per bar, orders filled at the next
// bar's open). No clock, no randomness, no network: the same bars always
// produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const QUOTE = 1_000_000; // micro-USDC per USDC
const MAX_WEIGHT = 0.24; // stay a shade under the 25% per-asset cap
const FIRST_REBALANCE = 6; // bars of observation before the first real decision
const REBALANCE_EVERY = 12;
const TRADE_BAND = 0.035; // only trade when a weight is off target by >3.5% of equity
const BUY_SLIPPAGE_BPS = 120;
const SELL_SLIPPAGE_BPS = 220; // exits must fill even when the tape gaps
const TAKE_PROFIT = 0.04;
const COOLDOWN_BARS = 6;

interface AssetView {
  symbol: string;
  closes: number[];
  r3: number;
  r6: number;
  r12: number;
  ema12: number;
  ema24: number;
  vol: number; // hourly log-return stdev, floored
  trending: boolean;
  oversold: boolean;
}

const history = new Map<string, number[]>();
const peakClose = new Map<string, number>(); // highest close seen while held
const cooldownUntil = new Map<string, number>(); // symbol -> seq it may re-enter
let targets = new Map<string, number>(); // symbol -> target weight of equity
let lastRebalance = -99;
let peakEquity = 0;
let filledTrades = 0;
let started = false;

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function ret(closes: number[], bars: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  return closes[n - 1] / closes[n - 1 - back] - 1;
}

function ema(closes: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = closes[0];
  for (let i = 1; i < closes.length; i++) e += k * (closes[i] - e);
  return e;
}

function hourlyVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 12); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 2) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return clamp(Math.sqrt(variance), 0.0025, 0.04);
}

function view(symbol: string): AssetView {
  const closes = history.get(symbol) ?? [];
  const last = closes[closes.length - 1] ?? 0;
  const ema12 = closes.length ? ema(closes, 12) : 0;
  const ema24 = closes.length ? ema(closes, 24) : 0;
  const r12 = ret(closes, 12);
  return {
    symbol,
    closes,
    r3: ret(closes, 3),
    r6: ret(closes, 6),
    r12,
    ema12,
    ema24,
    vol: hourlyVol(closes),
    trending: last > ema24 && ema12 > ema24 && r12 > 0,
    oversold: r12 < -0.03 && ret(closes, 3) > 0,
  };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Inverse-volatility weights for a set of names, capped per asset with the
// excess redistributed to names that still have room.
function cappedWeights(names: AssetView[], gross: number): Map<string, number> {
  const out = new Map<string, number>();
  if (names.length === 0 || gross <= 0) return out;
  const raw = names.map((v) => 1 / (0.65 + v.vol / 0.008));
  const total = raw.reduce((a, b) => a + b, 0);
  const weights = raw.map((r) => (r / total) * gross);
  for (let pass = 0; pass < 4; pass++) {
    let excess = 0;
    for (let i = 0; i < weights.length; i++) {
      if (weights[i] > MAX_WEIGHT) {
        excess += weights[i] - MAX_WEIGHT;
        weights[i] = MAX_WEIGHT;
      }
    }
    if (excess <= 0) break;
    const room = weights.map((w) => Math.max(0, MAX_WEIGHT - w));
    const roomTotal = room.reduce((a, b) => a + b, 0);
    if (roomTotal <= 0) break;
    for (let i = 0; i < weights.length; i++) weights[i] += (excess * room[i]) / roomTotal;
  }
  names.forEach((v, i) => {
    if (weights[i] >= 0.03) out.set(v.symbol, weights[i]);
  });
  return out;
}

function recomputeTargets(state: BarsState, views: AssetView[], equity: number): void {
  const live = views.filter((v) => (cooldownUntil.get(v.symbol) ?? -1) <= state.seq);
  const trending = live.filter((v) => v.trending);
  const trendGross = trending.length >= 4 ? 0.95 : trending.length >= 2 ? 0.7 : trending.length === 1 ? 0.4 : 0;
  targets = cappedWeights(trending, trendGross);
  // Dip-buying sleeve only while the trend sleeve is mostly empty: in a broad
  // advance the trend names already carry the book.
  if (trendGross < 0.55) {
    const dips = live
      .filter((v) => v.oversold && !targets.has(v.symbol))
      .sort((a, b) => a.r12 / a.vol - b.r12 / b.vol || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, 4);
    for (const [symbol, weight] of cappedWeights(dips, 0.5)) {
      targets.set(symbol, Math.min(MAX_WEIGHT, weight * 0.75));
    }
  }
  // Portfolio drawdown brake: the deeper the hole, the smaller the book.
  if (peakEquity > 0) {
    const dd = 1 - equity / peakEquity;
    const brake = dd > 0.08 ? 0.4 : dd > 0.05 ? 0.7 : 1;
    if (brake < 1) for (const [symbol, weight] of targets) targets.set(symbol, weight * brake);
  }
  lastRebalance = state.seq;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const closes = history.get(bar.symbol) ?? [];
      closes.push(Number(BigInt(bar.c)));
      history.set(bar.symbol, closes);
    }
    if (state.warmingUp) return [];
    const equity = Number(state.equity) / QUOTE;
    if (equity > peakEquity) peakEquity = equity;
    const symbols = [...state.symbols.keys()].sort();
    const views = symbols.map(view);
    const orders: OrderInput[] = [];

    // First bar: no history to judge on, so open a small plain basket sized by
    // the first bar's breadth, then observe. A window that opens falling is
    // not bought at size; one that opens rising gets a head start.
    if (!started) {
      started = true;
      const firstRets = batch.bars.map((b) => Number(BigInt(b.c)) / Number(BigInt(b.o)) - 1);
      const med = median(firstRets);
      const each = med < -0.008 ? 0.02 : med > 0.008 ? 0.06 : 0.035;
      for (const symbol of symbols) targets.set(symbol, each);
      lastRebalance = state.seq;
    } else if (
      state.seq >= FIRST_REBALANCE &&
      (state.seq - FIRST_REBALANCE) % REBALANCE_EVERY === 0
    ) {
      recomputeTargets(state, views, equity);
    }

    // Guardrail keeper: the minimum-trades bar must never waste a good window.
    // If trading has been too quiet late on, trim the largest holding once (or
    // open a token position from cash); normal rebalancing does the rest.
    if ((state.seq === 48 || state.seq === 60) && filledTrades < 10) {
      let largest = '';
      let largestValue = 0;
      for (const symbol of symbols) {
        const pos = state.positions.get(symbol);
        if (!pos) continue;
        const value = Number(state.value(symbol, pos.qty)) / QUOTE;
        if (value > largestValue) {
          largestValue = value;
          largest = symbol;
        }
      }
      if (largest) targets.set(largest, (targets.get(largest) ?? 0) * 0.5);
      else if (symbols.length) targets.set(symbols[0], 0.04);
      lastRebalance = state.seq;
    }

    // Exits, checked every bar but deliberately hard to trigger: a wide
    // trailing stop, a deep underwater cut, or harvesting a dip-buy at +4%
    // while the book is not in full trend mode.
    const grossTarget = [...targets.values()].reduce((a, b) => a + b, 0);
    for (const v of views) {
      const pos = state.positions.get(v.symbol);
      const last = v.closes[v.closes.length - 1];
      if (!pos || pos.qty === 0n) {
        peakClose.delete(v.symbol);
        continue;
      }
      const peak = Math.max(peakClose.get(v.symbol) ?? last, last);
      peakClose.set(v.symbol, peak);
      const cost = Number(pos.cost) / QUOTE;
      const value = Number(state.value(v.symbol, pos.qty)) / QUOTE;
      const stopDistance = clamp(7 * v.vol, 0.05, 0.09);
      const trailingStop = last < peak * (1 - stopDistance) && v.r3 < 0;
      const underwater = cost > 0 && value / cost - 1 < -0.08 && v.r6 < 0;
      const takeProfit = grossTarget < 0.7 && cost > 0 && value / cost - 1 > TAKE_PROFIT;
      if (trailingStop || underwater || takeProfit) {
        orders.push({ side: 'sell', symbol: v.symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        targets.delete(v.symbol);
        cooldownUntil.set(v.symbol, state.seq + COOLDOWN_BARS);
        peakClose.delete(v.symbol);
      }
    }
    const stopped = new Set(orders.map((o) => o.symbol));

    // Trade toward targets only on the rebalance bar and the one after it (a
    // sell's proceeds fund buys from the next bar). Late in the window, new
    // buys need a strong trend behind them to be worth their fees.
    if (state.seq - lastRebalance <= 1) {
      let cash = Number(state.cash) / QUOTE;
      for (const symbol of symbols) {
        if (stopped.has(symbol)) continue;
        const pos = state.positions.get(symbol);
        if (!pos || pos.qty === 0n) continue;
        const value = Number(state.value(symbol, pos.qty)) / QUOTE;
        const targetValue = (targets.get(symbol) ?? 0) * equity;
        if (value - targetValue > TRADE_BAND * equity && value > 0) {
          const sellValue = value - targetValue;
          const qty =
            sellValue >= value * 0.999
              ? pos.qty
              : (pos.qty * BigInt(Math.floor((sellValue / value) * 1e9))) / 1_000_000_000n;
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
      const lateWindow = state.seq >= 63 && grossTarget < 0.7;
      if (!lateWindow) {
        const buyOrder = [...targets.entries()]
          .filter(([symbol]) => !stopped.has(symbol))
          .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
        for (const [symbol, weight] of buyOrder) {
          const pos = state.positions.get(symbol);
          const value = pos ? Number(state.value(symbol, pos.qty)) / QUOTE : 0;
          const shortfall = weight * equity - value;
          if (shortfall <= TRADE_BAND * equity) continue;
          const room = Number(state.weightRoom(symbol)) / QUOTE;
          const spend = Math.min(shortfall, cash * 0.995, room);
          if (spend < 10) continue;
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(spend * QUOTE)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          cash -= spend;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
