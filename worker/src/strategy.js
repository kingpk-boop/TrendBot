// Trend-following strategy: EMA cross entries, EMA cross-down or ATR trailing-stop exits.
// A line-by-line port of app/strategy.py, so backtests and the live bot trade the same rules.
// Candles are [open_time_ms, open, high, low, close, volume].

export const TREND_EMA = 200;
export const BREAKOUT_BARS = 20;

export function makeParams(o = {}) {
  return {
    fast: o.fast ?? 20, slow: o.slow ?? 50, atr_period: o.atr_period ?? 14, atr_mult: o.atr_mult ?? 3.0,
    trend_filter: o.trend_filter ?? true, reentry: o.reentry ?? false, adx_min: o.adx_min ?? 0,
  };
}

export function paramsFromConfig(cfg) {
  return makeParams({
    fast: Math.trunc(Number(cfg.fast)), slow: Math.trunc(Number(cfg.slow)), atr_period: Math.trunc(Number(cfg.atr_period)),
    atr_mult: Number(cfg.atr_mult), trend_filter: cfg.trend_filter ?? true, reentry: !!cfg.reentry,
    adx_min: Number(cfg.adx_min || 0),
  });
}

export function ema(values, period) {
  const k = 2 / (period + 1);
  const out = new Array(values.length);
  let prev = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    prev = prev === null ? v : prev + k * (v - prev);
    out[i] = prev;
  }
  return out;
}

/** Wilder's average true range. */
export function atr(highs, lows, closes, period) {
  const out = new Array(closes.length);
  let prev = null;
  for (let i = 0; i < closes.length; i++) {
    const tr = i === 0 ? highs[0] - lows[0]
      : Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
    prev = prev === null ? tr : prev + (tr - prev) / period;
    out[i] = prev;
  }
  return out;
}

/** Wilder's average directional index: how strong the trend is (0-100), whatever its direction. */
export function adx(highs, lows, closes, period = 14) {
  const wilder = xs => {
    const out = new Array(xs.length);
    let prev = null;
    for (let i = 0; i < xs.length; i++) {
      prev = prev === null ? xs[i] : prev + (xs[i] - prev) / period;
      out[i] = prev;
    }
    return out;
  };
  if (!highs.length) return [];
  const plus = [0], minus = [0], tr = [highs[0] - lows[0]];
  for (let i = 1; i < closes.length; i++) {
    const up = highs[i] - highs[i - 1], down = lows[i - 1] - lows[i];
    plus.push(up > down && up > 0 ? up : 0);
    minus.push(down > up && down > 0 ? down : 0);
    tr.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
  }
  const a = wilder(tr), pl = wilder(plus), mi = wilder(minus);
  const dx = a.map((av, i) => {
    const pdi = av ? 100 * pl[i] / av : 0, mdi = av ? 100 * mi[i] / av : 0;
    return pdi + mdi ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0;
  });
  return wilder(dx);
}

/** Bars needed before the EMAs/ATR are trustworthy. */
export function warmupBars(p) {
  return Math.max(p.slow, p.atr_period, p.trend_filter ? TREND_EMA : 0) * 2;
}

export function compute(candles, p) {
  const closes = candles.map(c => c[4]), highs = candles.map(c => c[2]), lows = candles.map(c => c[3]);
  return {
    fast: ema(closes, p.fast), slow: ema(closes, p.slow), atr: atr(highs, lows, closes, p.atr_period),
    trend: p.trend_filter ? ema(closes, TREND_EMA) : null,
    adx: p.adx_min ? adx(highs, lows, closes) : null,
    close: closes, p,
  };
}

/** Buy on candle i: a fresh fast-over-slow EMA cross (or, with re-entry, a 20-candle closing high while the
 * fast EMA is above the slow one) - and, with the trend filter, only above the 200 EMA. */
export function entrySignal(ind, i) {
  const { fast: f, slow: s, close: c, p } = ind;
  if (i < 1) return false;
  let signal = f[i - 1] <= s[i - 1] && f[i] > s[i];
  if (!signal && p.reentry && i >= BREAKOUT_BARS) {
    let mx = -Infinity;
    for (let j = i - BREAKOUT_BARS; j < i; j++) mx = Math.max(mx, c[j]);
    signal = f[i] > s[i] && c[i] > mx;
  }
  return signal && (!p.trend_filter || c[i] > ind.trend[i]) && (!p.adx_min || ind.adx[i] >= p.adx_min);
}

/** Fast EMA is below slow EMA (state-based, so a missed candle can't skip the exit). */
export function exitSignal(ind, i) {
  return ind.fast[i] < ind.slow[i];
}

const day = ts => new Date(ts).toISOString().slice(0, 10);

function maxDrawdown(values) {
  let peak = values.length ? values[0] : 0, worst = 0;
  for (const v of values) {
    peak = Math.max(peak, v);
    if (peak > 0) worst = Math.min(worst, v / peak - 1);
  }
  return worst;
}

export class StrategyError extends Error {}

/** Simulate the live rules candle by candle (see app/strategy.py for the reasoning). */
export function backtest(candles, p, tradeSize, fee, dailyLossCap, startTs = null, maxPoints = 600) {
  const ind = compute(candles, p);
  const { fast, slow, atr: atrs } = ind;
  let start = warmupBars(p);
  if (startTs !== null) {
    let idx = candles.findIndex(c => c[0] >= startTs);
    if (idx < 0) idx = candles.length;
    start = Math.max(start, idx);
  }
  if (start >= candles.length - 1)
    throw new StrategyError("Not enough price history for this period - try more days or a shorter EMA.");

  const trades = [], dayPnl = {}, curve = [];
  let pos = null, skipped = 0, feesPaid = 0, compCash = 100, compQty = 0, barsInMarket = 0;
  const firstClose = candles[start][4];
  const holdQty = 100 * (1 - fee) / firstClose;

  const closePosition = (i, price, reason) => {
    const gross = pos.qty * price, exitFee = gross * fee, proceeds = gross - exitFee, pnl = proceeds - tradeSize;
    feesPaid += exitFee;
    const d = day(candles[i][0]);
    dayPnl[d] = (dayPnl[d] || 0) + pnl;
    compCash = compQty * price * (1 - fee);
    compQty = 0;
    trades.push({ entry_time: pos.entry_time, entry_price: pos.entry_price, exit_time: candles[i][0], exit_price: price,
      reason, pnl, pnl_pct: pnl / tradeSize * 100 });
    pos = null;
  };

  for (let i = start; i < candles.length; i++) {
    const [ts, o, h, low, c] = candles[i];
    if (pos) {
      barsInMarket++;
      if (o <= pos.stop) closePosition(i, o, "Trailing stop (gap)");
      else if (low <= pos.stop) closePosition(i, pos.stop, "Trailing stop");
      else {
        pos.high = Math.max(pos.high, h);
        pos.stop = Math.max(pos.stop, pos.high - p.atr_mult * atrs[i]);
        if (exitSignal(ind, i)) closePosition(i, c, "EMA cross down");
      }
    } else if (entrySignal(ind, i)) {
      if (dailyLossCap > 0 && (dayPnl[day(ts)] || 0) <= -dailyLossCap) skipped++;
      else {
        const entryFee = tradeSize * fee;
        feesPaid += entryFee;
        pos = { entry_time: ts, entry_price: c, qty: (tradeSize - entryFee) / c, high: c, stop: c - p.atr_mult * atrs[i] };
        compQty = compCash * (1 - fee) / c;
        compCash = 0;
      }
    }
    curve.push([ts, compCash + compQty * c, holdQty * c, c, fast[i], slow[i]]);
  }

  let openPosition = null;
  if (pos) {
    const last = candles[candles.length - 1][4];
    openPosition = { entry_time: pos.entry_time, entry_price: pos.entry_price, stop: pos.stop,
      unrealized: pos.qty * last * (1 - fee) - tradeSize };
  }
  const strat = curve.map(pt => pt[1]), hold = curve.map(pt => pt[2]);
  const wins = trades.filter(t => t.pnl > 0), losses = trades.filter(t => t.pnl <= 0);
  const step = Math.max(1, Math.floor(curve.length / maxPoints));
  const sampled = [];
  for (let i = 0; i < curve.length; i += step) sampled.push(curve[i]);
  if (sampled[sampled.length - 1] !== curve[curve.length - 1]) sampled.push(curve[curve.length - 1]);
  const sum = xs => xs.reduce((a, b) => a + b, 0);
  const r4 = x => Math.round(x * 1e4) / 1e4;

  return {
    start: candles[start][0], end: candles[candles.length - 1][0], bars: curve.length,
    strategy_return_pct: strat[strat.length - 1] - 100,
    hold_return_pct: hold[hold.length - 1] - 100,
    strategy_max_dd_pct: maxDrawdown(strat) * 100,
    hold_max_dd_pct: maxDrawdown(hold) * 100,
    trades_count: trades.length,
    win_rate_pct: trades.length ? wins.length / trades.length * 100 : null,
    avg_win_pct: wins.length ? sum(wins.map(t => t.pnl_pct)) / wins.length : null,
    avg_loss_pct: losses.length ? sum(losses.map(t => t.pnl_pct)) / losses.length : null,
    total_pnl: sum(trades.map(t => t.pnl)),
    fees_paid: feesPaid,
    skipped_by_daily_cap: skipped,
    time_in_market_pct: curve.length ? barsInMarket / curve.length * 100 : 0,
    open_position: openPosition,
    trades,
    curve: sampled.map(([t, s, hd, pr, f, sl]) => ({ t, strategy: r4(s), hold: r4(hd), price: pr, fast: f, slow: sl })),
  };
}

/** Wilder's RSI of the last close. */
export function rsi(closes, period = 14) {
  if (closes.length <= period) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    gains += Math.max(d, 0);
    losses += Math.max(-d, 0);
  }
  let g = gains / period, l = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (period - 1) + Math.max(d, 0)) / period;
    l = (l * (period - 1) + Math.max(-d, 0)) / period;
  }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
