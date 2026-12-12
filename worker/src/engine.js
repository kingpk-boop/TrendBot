// Bot runtime: a port of app/engine.py for the Cloudflare Durable Object.
// Each minute a running bot checks its price, stop and target; rule bots act on EMA crosses when a candle
// closes, and AI Autopilot bots ask Claude across a watchlist. Stops and risk limits stay enforced in code.

import * as ai from "./ai.js";
import { Bybit, EXCHANGES, MarketError, NothingToSell, PaperBroker, TIMEFRAMES } from "./bybit.js";
import { adx, compute, ema, entrySignal, exitSignal, makeParams, paramsFromConfig, rsi, warmupBars } from "./strategy.js";

const MAX_LOG = 300;
const MAX_TRADES = 2000;
const DUST_USD = 1.0;          // a leftover worth less than this after a sell counts as fully closed
const BREAKEVEN_AFTER = 0.015; // once this far in profit, the stop never goes below buy price + fees
const XSTOP_STEP = 0.002;      // move the exchange stop only when the bot's stop rose this much

export const STYLES = {
  careful: { min_confidence: 70, brief: "Careful: only the clearest, strongest setups; smaller size when anything is mixed; cut losers quickly. Holding cash for days is fine." },
  balanced: { min_confidence: 60, brief: "Balanced: trade good setups, wait for pullbacks rather than chasing, size by conviction." },
  aggressive: { min_confidence: 52, brief: "Aggressive: the owner wants more trades and accepts more risk. Take reasonable setups instead of waiting for perfect ones; strong momentum leaders may be bought even when stretched, but then use a tighter stop (1.5-2.5 ATR) and a smaller size; rotate faster into the strongest market. Still never buy markets in clear downtrends." },
  active: { min_confidence: 50, brief: "Active: the owner wants the bot trading, not sitting in cash. When in cash, buy the best setup on the watchlist (the strongest coin that is not in a clear downtrend), sized by conviction (small when unsure) with a tight stop just below recent support; take quick profits (often 1-4%) and re-enter on the next setup. Stay in cash only when every market is falling hard or the daily loss cap is hit." },
};
// Hours in cash after which Claude is reminded that the owner wants trades, not idle cash (null = never).
const IDLE_NUDGE_H = { careful: null, balanced: 8, aggressive: 3, active: 0 };

export const styleOf = cfg => (STYLES[cfg.style] ? cfg.style : "balanced");
export const isAI = cfg => cfg.brain === "ai";
export const botSymbols = cfg => (isAI(cfg) ? [...(cfg.watchlist?.length ? cfg.watchlist : [cfg.symbol])] : [cfg.symbol]);
export const utcNowIso = () => new Date().toISOString().slice(0, 19) + "+00:00";
const tsOf = iso => Date.parse(iso);
const r = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

export function fmt(x) {
  x = Number(x);
  if (Math.abs(x) >= 1) return x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return String(Number(x.toPrecision(6)));
}
const g8 = x => String(Number(Number(x).toPrecision(8)));
const errMsg = e => (e instanceof MarketError || e instanceof ai.AIError ? e.message : `${e?.name || "Error"}: ${e?.message || e}`);

export const newState = () => ({ running: false, position: null, last_candle: null, indicators: null, trades: [], log: [] });

// Daily candles barely change within the hour: share them between rounds to save exchange calls.
const dailyCache = new Map();

export class Bot {
  /** deps: { keysFor(mode) -> {api_key, api_secret} | null, aiKey() -> string | null, nextTurn() -> int } */
  constructor(doc, deps) {
    this.id = doc.id;
    this.created = doc.created || utcNowIso();
    this.config = doc.config;
    this.state = { ...newState(), ...(doc.state || {}) };
    this.runtime = { price: null, price_time: null, error: null, market_open: null, last_tick: null, ...(doc.runtime || {}) };
    this.deps = deps;
    this.market = this.broker = null;
    this.chartCache = { t: 0, data: null };
  }

  doc() {
    return { id: this.id, created: this.created, config: this.config, state: this.state, runtime: this.runtime };
  }

  log(msg, level = "info") {
    this.state.log.push({ time: utcNowIso(), level, msg });
    if (this.state.log.length > MAX_LOG) this.state.log.splice(0, this.state.log.length - MAX_LOG);
  }

  _error(e) {
    const msg = errMsg(e);
    if (msg !== this.runtime.error) this.log(msg, "error");  // don't flood the log with the same failure
    this.runtime.error = msg;
  }

  _clearError() {
    if (this.runtime.error) {
      this.runtime.error = null;
      this.log("Connection OK again.");
    }
  }

  get running() { return !!this.state.running; }

  /** Fresh exchange access for one request (budget = this request's exchange-call allowance). */
  async connect(budget, validate = true) {
    const cfg = this.config, mode = cfg.mode;
    const market = new Bybit(mode === "paper" ? "paper" : mode, mode === "paper" ? null : this.deps.keysFor(mode), budget);
    if (validate) for (const s of botSymbols(cfg)) await market.validate(s, Number(cfg.trade_size));
    this.market = market;
    this.broker = mode === "paper" ? new PaperBroker(market, EXCHANGES[cfg.exchange].fee) : market;
  }

  async start(budget) {
    if (isAI(this.config) && !this.deps.aiKey())
      throw new MarketError("AI Autopilot needs Claude AI connected. Add your Anthropic API key on the Setup page.");
    await this.connect(budget);
    this.state.running = true;
    this._logStarted();
  }

  stop() {
    this.state.running = false;
    this.log("Bot stopped." + (this.state.position ? " The open position is kept but its stop is no longer watched by the bot " +
      "(a stop order on the exchange, if placed, stays active)." : ""));
  }

  _logStarted() {
    const cfg = this.config, label = EXCHANGES[cfg.exchange].label;
    if (isAI(cfg)) {
      this.log(`AI Autopilot started in ${cfg.mode.toUpperCase()} mode on ${label}: watching ${botSymbols(cfg).join(", ")} on ` +
        `${cfg.timeframe} candles, up to ${fmt(cfg.trade_size)} per trade. Claude decides at each new candle.`);
      return;
    }
    this.log(`Started in ${cfg.mode.toUpperCase()} mode: ${cfg.symbol} on ${label}, ${cfg.timeframe} candles, ${fmt(cfg.trade_size)} per trade.`);
  }

  /** One monitoring pass; network blips and the like are logged, not raised. */
  async checkOnce(budget) {
    try {
      await this.connect(budget, false);
      await this.tick();
      this._clearError();
    } catch (e) {
      this._error(e);
    }
  }

  // ------------------------------------------------------------------ rule bots

  async tick() {
    if (isAI(this.config)) return this.tickAI();
    const cfg = this.config, symbol = cfg.symbol, tf = cfg.timeframe, p = paramsFromConfig(cfg), m = this.market;
    this.runtime.market_open = true;
    this.runtime.last_tick = utcNowIso();

    // 0) Did the exchange's stop order already sell it while we weren't looking?
    await this._checkExchangeStop();

    // 1) Trailing stop - checked every tick, not just at candle close.
    const price = await m.lastPrice(symbol);
    Object.assign(this.runtime, { price, price_time: utcNowIso() });
    const pos = this.state.position, ind = this.state.indicators;
    let stopHit = false, stop = null;
    if (pos) {
      pos.high = Math.max(pos.high, price);
      if (ind) pos.stop = Math.max(pos.stop, pos.high - (pos.stop_mult ?? p.atr_mult) * ind.atr);
      this._lockBreakeven(pos);
      stopHit = price <= pos.stop;
      stop = pos.stop;
    }
    if (stopHit) await this._sell(`Trailing stop hit (price ${fmt(price)} at or below stop ${fmt(stop)})`);
    else await this._checkProfitTarget(price);
    await this._protect();

    // 2) Signals - only once a new candle has closed.
    const tfMs = TIMEFRAMES[tf] * 1000, now = Date.now(), last = this.state.last_candle;
    if (last !== null && now < last + 2 * tfMs) return;
    const need = warmupBars(p);
    const candles = await m.fetchCandles(symbol, tf, Math.max(300, need + 10));
    const closed = candles.filter(c => c[0] + tfMs <= now);
    if (closed.length < need) throw new MarketError(`Only ${closed.length} candles of history for ${symbol}; the strategy needs ${need}.`);
    const ts = closed[closed.length - 1][0];
    if (ts === last) return;
    const all = compute(closed, p), i = closed.length - 1;
    this.state.indicators = { fast: all.fast[i], slow: all.slow[i], atr: all.atr[i], candle: ts, close: closed[i][4] };
    const cur = this.state.position;
    if (cur && exitSignal(all, i) && !cur.hold) await this._sell("EMA cross down");
    else if (!cur && entrySignal(all, i)) {
      const cap = Number(cfg.daily_loss_cap), today = this.todayPnl();
      if (cap > 0 && today <= -cap) this.log(`Buy signal skipped: today's loss (${fmt(today)}) hit the daily cap of ${fmt(cap)}.`, "warn");
      else {
        const crossed = all.fast[i - 1] <= all.slow[i - 1];
        let reason = crossed ? "EMA cross up" : "Uptrend breakout (20-candle high)";
        if (cfg.ai_filter) {
          const review = await this._aiReview(closed, all, i, p);
          if (review && review.decision === "skip") {
            this.log(`AI skipped this buy signal (${review.confidence}% sure): ${review.reason}`, "warn");
            this.state.last_candle = ts;
            return;
          }
          if (review) {
            reason = `${reason} · AI approved (${review.confidence}%)`;
            this.log(`AI approved the buy (${review.confidence}% sure): ${review.reason}`);
          }
        }
        await this._buy(all.atr[i], p, reason);
      }
    }
    this.state.last_candle = ts;
  }

  _addTrade(side, fill, reason, { pnl = null, cost = null, symbol = null } = {}) {
    const t = { id: crypto.randomUUID().replace(/-/g, "").slice(0, 10), time: utcNowIso(), side, symbol: symbol || this.config.symbol,
      price: fill.price, qty: fill.qty, quote: fill.quote, fee: fill.fee, reason, mode: this.config.mode };
    if (pnl !== null) Object.assign(t, { pnl, pnl_pct: cost ? pnl / cost * 100 : null });
    this.state.trades.push(t);
    if (this.state.trades.length > MAX_TRADES) this.state.trades.splice(0, this.state.trades.length - MAX_TRADES);
  }

  _aiContext(closed, ind, i, p) {
    const closes = closed.map(c => c[4]), close = closes[i], atrNow = ind.atr[i];
    const bars30 = Math.max(1, Math.trunc(30 * 86400 / TIMEFRAMES[this.config.timeframe]));
    const longEma = ema(closes, Math.min(200, closes.length));
    const recent = this._modeSells().slice(-6).map(t => ({ pnl_pct: r(t.pnl_pct || 0, 2), reason: t.reason, time: t.time }));
    return {
      symbol: this.config.symbol, timeframe: this.config.timeframe, close,
      fast_ema: r(ind.fast[i], 6), slow_ema: r(ind.slow[i], 6), long_ema_200: r(longEma[i], 6), price_above_long_ema: close > longEma[i],
      atr_pct_of_price: r(atrNow / close * 100, 3),
      distance_above_slow_ema_in_atr: atrNow ? r((close - ind.slow[i]) / atrNow, 2) : null,
      change_pct_30d: r((close / closes[Math.max(0, i - bars30)] - 1) * 100, 2),
      strategy: { fast: p.fast, slow: p.slow, stop_atr_multiple: p.atr_mult },
      recent_closes_oldest_first: closes.slice(Math.max(0, i - 59), i + 1).map(c => r(c, 6)),
      this_bot_recent_closed_trades: recent,
    };
  }

  async _aiReview(closed, ind, i, p) {
    try {
      return await ai.reviewEntry(this.deps.aiKey(), this._aiContext(closed, ind, i, p), { turn: this.deps.nextTurn() });
    } catch (e) {
      this.log(`AI check unavailable (${errMsg(e)}) - following the normal strategy.`, "warn");
      return null;
    }
  }

  /** Rule bots get an ATR trailing stop. With stopPct the stop is a fixed % below the fill price and the AI
   * manages it from then on (no automatic trailing). */
  async _buy(atrValue, p, reason = "EMA cross up", { symbol = null, quote = null, stopMult = null, stopPct = null, takeProfitPct = 0 } = {}) {
    const cfg = this.config;
    symbol = symbol || cfg.symbol;
    const mult = stopMult || p.atr_mult;
    const fill = await this.broker.buy(symbol, Number(quote || cfg.trade_size));
    const aiManaged = stopPct !== null;
    const stop = aiManaged ? fill.price * (1 - stopPct / 100) : fill.price - mult * atrValue;
    this.state.position = {
      symbol, qty: fill.qty, entry_price: fill.price, cost: fill.quote, entry_time: utcNowIso(), high: fill.price, stop,
      atr: aiManaged ? null : atrValue, stop_mult: aiManaged ? null : mult, ai_managed: aiManaged,
      take_profit: takeProfitPct > 0 ? fill.price * (1 + takeProfitPct / 100) : null,
    };
    this._addTrade("buy", fill, reason, { symbol });
    const pos = this.state.position;
    this.log(`BUY ${g8(fill.qty)} ${symbol} at ${fmt(fill.price)} for ${fmt(fill.quote)}. Stop at ${fmt(pos.stop)}` +
      (pos.take_profit ? `, target ${fmt(pos.take_profit)}.` : "."));
    await this._protect();
  }

  async _sell(reason) {
    const pos = this.state.position ? structuredClone(this.state.position) : null;
    if (!pos) return;
    const symbol = pos.symbol || this.config.symbol;
    if (pos.xstop_id && this._exchangeStops()) {
      if (!(await this.broker.cancelStop(symbol, pos.xstop_id)) && (await this._checkExchangeStop())) return;  // the stop order sold it
      if (this.state.position) Object.assign(this.state.position, { xstop_id: null, xstop_price: null });
    }
    let fill;
    try {
      fill = await this.broker.sell(symbol, pos.qty);
    } catch (e) {
      if (!(e instanceof NothingToSell)) throw e;
      this.state.position = null;
      this.log(`${e.message} It was probably sold outside the bot, so the position is marked closed without a P&L record.`, "warn");
      return;
    }
    const fraction = pos.qty ? Math.min(1, fill.qty / pos.qty) : 1;
    const leftover = (pos.qty - fill.qty) * fill.price;
    const closed = fraction >= 0.99 || leftover < DUST_USD;
    const costPart = closed ? pos.cost : pos.cost * fraction;
    const pnl = fill.quote - costPart;
    this._addTrade("sell", fill, reason, { pnl, cost: costPart, symbol });
    if (closed) this.state.position = null;
    else Object.assign(this.state.position, { qty: pos.qty - fill.qty, cost: pos.cost - costPart });
    this.log(`SELL ${g8(fill.qty)} ${symbol} at ${fmt(fill.price)} (${reason}). P&L ${pnl >= 0 ? "+" : ""}${fmt(pnl)}.` +
      (closed ? "" : " Partial fill - rest still held."), "trade");
  }

  // ------------------------------------------------------------------ AI Autopilot

  async _daily(symbol) {
    const key = `${this.market.base}|${symbol}`, hit = dailyCache.get(key);
    if (hit && Date.now() - hit.t < 1800_000) return hit.c;
    const c = await this.market.fetchCandles(symbol, "1d", 260);
    dailyCache.set(key, { t: Date.now(), c });
    return c;
  }

  /** Indicators for one watchlist market, on the bot's candle size. */
  async _snapshot(symbol) {
    const tf = this.config.timeframe, tfMs = TIMEFRAMES[tf] * 1000, now = Date.now();
    const candles = (await this.market.fetchCandles(symbol, tf, 500)).filter(c => c[0] + tfMs <= now);
    if (candles.length < 60) throw new MarketError(`Not enough history for ${symbol}.`);
    const closes = candles.map(c => c[4]), highs = candles.map(c => c[2]), lows = candles.map(c => c[3]), vols = candles.map(c => c[5]);
    const n = closes.length, last = a => a[a.length - 1];
    const e20 = ema(closes, 20), e50 = ema(closes, 50), e200 = ema(closes, Math.min(200, n));
    // The tested rule strategy's view (the defaults that did best in 5-year backtests for this candle size).
    const rules = makeParams({ reentry: tf === "1d", adx_min: tf === "1d" ? 0 : 20 });
    const ind = compute(candles, rules);
    const adxNow = last(adx(highs, lows, closes)), c = last(closes), atrNow = last(ind.atr);
    const perDay = Math.max(1, Math.floor(86400 / TIMEFRAMES[tf]));
    const e12 = ema(closes, 12), e26 = ema(closes, 26);
    const macd = e12.map((x, i) => x - e26[i]), sig = ema(macd, 9), hist = macd.map((x, i) => x - sig[i]);
    const last20 = closes.slice(-20), mean20 = last20.reduce((a, b) => a + b, 0) / 20;
    const sd20 = Math.sqrt(last20.reduce((a, x) => a + (x - mean20) ** 2, 0) / 20);
    let daily = null;
    if (tf !== "1d") {
      try {
        const dc = (await this._daily(symbol)).filter(x => x[0] + 86_400_000 <= now), dcl = dc.map(x => x[4]);
        if (dcl.length >= 60) {
          const d50 = ema(dcl, 50), d200 = ema(dcl, Math.min(200, dcl.length)), k = dcl.length - 1;
          daily = { above_ema50: dcl[k] > d50[k], above_ema200: dcl[k] > d200[k], ema50_rising: d50[k] > d50[k - 5],
            rsi14: r(rsi(dcl.slice(-120)) || 0, 1), change_90d_pct: r((dcl[k] / dcl[Math.max(0, dcl.length - 91)] - 1) * 100, 1) };
        }
      } catch { daily = null; }
    }
    const chg = bars => r((c / closes[Math.max(0, n - 1 - bars)] - 1) * 100, 2);
    const volAvg = vols.length > 21 ? vols.slice(-21, -1).reduce((a, b) => a + b, 0) / 20 : null;
    return {
      symbol, close: c, atr: atrNow, atr_pct: r(atrNow / c * 100, 3),
      ema20: r(last(e20), 8), ema50: r(last(e50), 8), ema200: r(last(e200), 8),
      ema50_rising: last(e50) > e50[n - 11], ema200_rising: last(e200) > e200[n - 21],
      dist_above_ema20_atr: atrNow ? r((c - last(e20)) / atrNow, 2) : null,
      rsi14: r(rsi(closes.slice(-120)) || 0, 1),
      change_pct: { "1_candle": chg(1), "1_day": chg(perDay), "7_days": chg(7 * perDay), "30_days": chg(30 * perDay) },
      high_30_candles: Math.max(...highs.slice(-30)), low_30_candles: Math.min(...lows.slice(-30)),
      volume_vs_20_avg: volAvg ? r(last(vols) / volAvg, 2) : null,
      adx14_trend_strength: r(adxNow, 1),
      macd_histogram_pct: r(last(hist) / c * 100, 4),
      macd_momentum: last(hist) > hist[n - 2] ? "rising" : "falling",
      bollinger_width_pct: r(4 * sd20 / c * 100, 2),
      drawdown_from_90_candle_high_pct: r((c / Math.max(...highs.slice(-90)) - 1) * 100, 2),
      daily_view: daily,
      tested_rules: { would_buy_now: entrySignal(ind, n - 1), in_uptrend: last(ind.fast) > last(ind.slow) && c > last(ind.trend),
        exit_signal: exitSignal(ind, n - 1) },
      last_24_closes: closes.slice(-24).map(x => r(x, 8)),
    };
  }

  _roundContext(snaps) {
    const cfg = this.config, pos = this.state.position, lastDecision = this.state.ai || null;
    const recent = this.state.trades.filter(t => t.mode === cfg.mode).slice(-12).map(t => ({ time: t.time, symbol: t.symbol || cfg.symbol,
      side: t.side, price: t.price, pnl_pct: t.pnl_pct != null ? r(t.pnl_pct, 2) : null, reason: String(t.reason).slice(0, 120) }));
    let held = null;
    if (pos) {
      const sym = pos.symbol || cfg.symbol;
      const price = snaps[sym]?.close || this.runtime.price || pos.entry_price;
      held = { symbol: sym, entry_price: pos.entry_price, price_now: price, pnl_pct: r((price / pos.entry_price - 1) * 100, 2),
        entry_time: pos.entry_time, highest_since_buy: pos.high, your_stop: pos.stop,
        stop_pct_below_price: r((1 - pos.stop / price) * 100, 2), stop_vs_buy_price_pct: r((pos.stop / pos.entry_price - 1) * 100, 2),
        your_target: pos.take_profit ?? null, atr_pct: snaps[sym]?.atr_pct ?? null };
    }
    const cap = Number(cfg.daily_loss_cap), today = this.todayPnl(), ex = EXCHANGES[cfg.exchange];
    const record = {};
    for (const t of this._modeSells()) {
      const rec = record[t.symbol || cfg.symbol] ||= { trades: 0, wins: 0, total_pnl_pct: 0 };
      rec.trades++;
      rec.wins += t.pnl > 0 ? 1 : 0;
      rec.total_pnl_pct = r(rec.total_pnl_pct + (t.pnl_pct || 0), 2);
    }
    const all = Object.values(snaps), ref = snaps["BTC/USDT"] || all[0], refName = ref.symbol.split("/")[0];
    for (const sn of all) sn[`vs_${refName}_7d_pct`] = r(sn.change_pct["7_days"] - ref.change_pct["7_days"], 2);
    const breadth = { markets_above_ema200: all.filter(sn => sn.close > sn.ema200).length, markets_total: all.length,
      rules_buy_signals_now: all.filter(sn => sn.tested_rules.would_buy_now).map(sn => sn.symbol) };
    return {
      time_utc: utcNowIso(), exchange: ex.label, mode: cfg.mode, candle: cfg.timeframe, fee_per_side_pct: ex.fee * 100,
      max_trade_size: cfg.trade_size, position: held,
      risk: { today_pnl: r(today, 2), daily_loss_cap: cap, new_buys_allowed: !(cap > 0 && today <= -cap) },
      your_previous_decision: lastDecision, recent_trades: recent, your_track_record_by_market: record, market_breadth: breadth,
      owner_trading_style: STYLES[styleOf(cfg)].brief,
      ...this._idleNote(),
      min_confidence_to_buy: STYLES[styleOf(cfg)].min_confidence,
      watchlist: all.map(({ atr, ...rest }) => rest),
    };
  }

  /** How long the bot has sat in cash, plus a reminder once that's longer than the owner wants. */
  _idleNote() {
    if (this.state.position) return {};
    const trades = this.state.trades, log = this.state.log;
    const since = trades.length ? trades[trades.length - 1].time : (log.length ? log[0].time : null);
    if (!since) return {};
    const hours = r((Date.now() - tsOf(since)) / 3600_000, 1);
    const limit = IDLE_NUDGE_H[styleOf(this.config)];
    const out = { hours_in_cash: hours };
    if (limit !== null && hours >= limit)
      out.owner_note = `The bot has been idle in cash for ${hours} hours and the owner wants it trading. Unless every market is in a ` +
        "clear downtrend, pick the best available setup now and buy it - smaller size and a tight stop if conviction is modest - " +
        "instead of waiting for a perfect one. Then manage it actively for profit.";
    return out;
  }

  async tickAI() {
    const cfg = this.config, m = this.market;
    this.runtime.market_open = true;
    this.runtime.last_tick = utcNowIso();

    // 1) Protect the open position every minute: exchange stop order, trailing stop, profit target.
    await this._checkExchangeStop();
    let pos = this.state.position;
    if (pos) {
      const held = pos.symbol || cfg.symbol;
      const price = await m.lastPrice(held);
      Object.assign(this.runtime, { price, price_time: utcNowIso() });
      pos = this.state.position;
      pos.high = Math.max(pos.high, price);
      if (!pos.ai_managed) {  // rule-style trailing; Claude moves its own stops itself
        if (pos.atr) pos.stop = Math.max(pos.stop, pos.high - (pos.stop_mult || 3.0) * pos.atr);
        this._lockBreakeven(pos);
      }
      const stop = pos.stop;
      if (price <= stop) await this._sell(`Stop hit (price ${fmt(price)} at or below stop ${fmt(stop)})`);
      else await this._checkProfitTarget(price);
      await this._protect();
    }
    if (this.state.position?.hold) return;  // "Hold for profit": the owner keeps this position

    // 2) Once per new candle - or every N minutes when set - look at the market and ask Claude.
    let everyMin = Number(cfg.decide_every_min || 0);
    if (this.state.position && !everyMin) everyMin = 5;
    const tfMs = everyMin ? everyMin * 60_000 : TIMEFRAMES[cfg.timeframe] * 1000;
    const candle = Math.floor(Date.now() / tfMs) * tfMs, last = this.state.last_candle;
    if (last !== null && candle <= last) return;
    const snaps = {}, failed = [];
    const results = await Promise.allSettled(botSymbols(cfg).map(s => this._snapshot(s)));
    botSymbols(cfg).forEach((s, i) => (results[i].status === "fulfilled" ? (snaps[s] = results[i].value) : failed.push(s)));
    if (!Object.keys(snaps).length) throw new MarketError("Couldn't load prices for any market on the watchlist. " +
      (results[0]?.reason ? errMsg(results[0].reason) : ""));
    if (!this.state.position) {
      const first = Object.values(snaps)[0];
      Object.assign(this.runtime, { price: first.close, price_time: utcNowIso() });
    }
    if (everyMin && !this._worthAsking(snaps)) {
      this.state.last_candle = candle;
      this.runtime.last_scan = utcNowIso();
      return;
    }
    let decision, model;
    try {
      ({ decision, model } = await ai.decide(this.deps.aiKey(), this._roundContext(snaps),
        { tier: cfg.ai_model || "opus", turn: Math.floor(candle / tfMs) }));
    } catch (e) {
      if (!(e instanceof ai.AIError)) throw e;
      this.log(`AI unavailable this round (${e.message}). Holding; the stop still protects any position.`, "warn");
      this.state.last_candle = candle;
      return;
    }
    const d = decision;
    this.state.ai = { time: utcNowIso(), model: ai.MODEL_NAMES[model] || model, action: d.action, symbol: d.symbol,
      confidence: d.confidence, size_pct: d.size_pct, stop_pct: d.stop_pct, take_profit_pct: d.take_profit_pct,
      reason: d.reason, outlook: d.outlook };
    this.state.last_candle = candle;
    this.state.ai_basis = { closes: Object.fromEntries(Object.entries(snaps).map(([s, sn]) => [s, sn.close])),
      signals: Object.values(snaps).filter(sn => sn.tested_rules.would_buy_now).map(sn => sn.symbol).sort() };
    this.runtime.last_scan = utcNowIso();
    await this._applyDecision(d, snaps);
    if (failed.length) this.log(`Couldn't load ${failed.join(", ")} this round; decided without them.`, "warn");
  }

  /** Anything new for Claude since its last decision? A coin moved 1.5%+, the held coin 1%+, a rule buy signal
   * appeared or went away, or 4 hours passed (aggressive/active: 0.75%, 0.5%, 1 hour). */
  _worthAsking(snaps) {
    const basis = this.state.ai_basis, last = this.state.ai || {};
    if (!basis || !last.time) return true;
    const bold = ["aggressive", "active"].includes(styleOf(this.config));
    let [moveTrigger, heldTrigger, heartbeat] = bold ? [0.0075, 0.005, 3600] : [0.015, 0.01, 4 * 3600];
    if (this.state.position) heartbeat = Math.min(heartbeat, 3600);
    else if ("owner_note" in this._idleNote()) heartbeat = Math.min(heartbeat, 1800);
    if ((Date.now() - tsOf(last.time)) / 1000 >= heartbeat) return true;
    const closes = basis.closes || {}, pos = this.state.position, held = pos ? pos.symbol || this.config.symbol : null;
    for (const [sym, sn] of Object.entries(snaps)) {
      const before = closes[sym];
      if (!before) return true;
      const move = Math.abs(sn.close / before - 1);
      if (move >= moveTrigger || (sym === held && move >= heldTrigger)) return true;
    }
    const signals = Object.values(snaps).filter(sn => sn.tested_rules.would_buy_now).map(sn => sn.symbol).sort();
    return JSON.stringify(signals) !== JSON.stringify(basis.signals || []);
  }

  async _applyDecision(d, snaps) {
    const cfg = this.config, pos = this.state.position, held = pos ? pos.symbol || cfg.symbol : null;
    const model = this.state.ai?.model || "AI";
    const label = `${model}: ${d.action.toUpperCase()}${d.symbol ? " " + d.symbol : ""} (${d.confidence}% sure). ${d.reason}`;
    if (d.action === "hold" || (d.action === "buy" && d.symbol === held)) {
      this.log(label);
      if (held && snaps[held]) await this._setAILevels(d.stop_pct, d.take_profit_pct, snaps[held].close);
      return;
    }
    if (d.action === "sell") {
      if (held) await this._sell(`AI sell (${d.confidence}%): ${d.reason}`.slice(0, 300));
      else this.log(label);
      return;
    }
    if (!snaps[d.symbol]) { this.log(`${label} - ignored: ${d.symbol || "that market"} isn't on the watchlist.`, "warn"); return; }
    const need = STYLES[styleOf(cfg)].min_confidence;
    if (d.confidence < need) { this.log(`${label} - not executed: below the ${need}% confidence needed to buy.`, "warn"); return; }
    const cap = Number(cfg.daily_loss_cap), today = this.todayPnl();
    if (cap > 0 && today <= -cap) {
      this.log(`${label} - not executed: today's loss (${fmt(today)}) hit the daily cap of ${fmt(cap)}.`, "warn");
      return;
    }
    if (held) {
      await this._sell(`AI switching to ${d.symbol}`);
      if (this.state.position) { this.log("Couldn't fully sell the old position, so the switch is postponed.", "warn"); return; }
    }
    const snap = snaps[d.symbol], maxQuote = Number(cfg.trade_size);
    // Exchanges reject tiny orders: round a small AI-sized buy up to the minimum, never above the max.
    const floor = (await this.market.minOrder(d.symbol)) * 1.05;
    const quote = r(Math.min(maxQuote, Math.max(maxQuote * d.size_pct / 100, floor)), 2);
    this.log(label);
    await this._buy(snap.atr, makeParams(), `AI buy (${d.confidence}%, ${d.size_pct}% size)`,
      { symbol: d.symbol, quote, stopPct: d.stop_pct, takeProfitPct: d.take_profit_pct });
  }

  /** Claude moves its stop (up or down) and/or its target. The stop stays below the price and never more than
   * the hard limit below the buy price. */
  async _setAILevels(stopPct, takeProfitPct, price) {
    const pos = this.state.position, changes = [];
    if (!pos) return;
    if (stopPct > 0) {
      const floor = pos.entry_price * (1 - ai.MAX_LOSS_PCT / 100);
      const next = Math.max(Math.min(price * (1 - stopPct / 100), price * 0.998), floor);
      if (Math.abs(next / pos.stop - 1) >= 0.0005) {
        changes.push(`stop ${fmt(pos.stop)} → ${fmt(next)}`);
        Object.assign(pos, { stop: next, ai_managed: true, atr: null, stop_mult: null });
      }
    }
    if (takeProfitPct > 0) {
      const target = pos.entry_price * (1 + takeProfitPct / 100);
      if (target > price * 1.001 && (!pos.take_profit || Math.abs(target / pos.take_profit - 1) >= 0.0005)) {
        changes.push(`target → ${fmt(target)}`);
        pos.take_profit = target;
      }
    }
    if (changes.length) {
      this.log("Claude moved its levels: " + changes.join(", ") + ".");
      try { await this._syncExchangeStop(true); }
      catch (e) { this.log(`Stop order update failed (${errMsg(e)}); will retry at the next check.`, "warn"); }
    }
  }

  activeSymbol() { return this.state.position?.symbol || this.config.symbol; }

  // ------------------------------------------------------------------ protection: break-even + exchange stop

  _lockBreakeven(pos) {
    if (pos.high >= pos.entry_price * (1 + BREAKEVEN_AFTER)) {
      const fee = EXCHANGES[this.config.exchange].fee;
      pos.stop = Math.max(pos.stop, pos.entry_price * (1 + 2 * fee + 0.002));
    }
  }

  _exchangeStops() { return this.config.mode !== "paper" && typeof this.broker?.placeStop === "function"; }
  _label() { return EXCHANGES[this.config.exchange].label; }

  /** Has the exchange's stop order sold the position? If so, record the sale. True when closed. */
  async _checkExchangeStop() {
    const pos = this.state.position ? structuredClone(this.state.position) : null;
    if (!pos || !pos.xstop_id || !this._exchangeStops()) return false;
    const symbol = pos.symbol || this.config.symbol;
    if (await this.broker.stopIsOpen(symbol, pos.xstop_id)) return false;
    const fill = await this.broker.sellsSince(symbol, pos.xstop_time || 0);
    if (!fill || fill.qty < pos.qty * 0.5) {  // cancelled outside the bot: place a new one at the next check
      if (this.state.position) Object.assign(this.state.position, { xstop_id: null, xstop_price: null });
      return false;
    }
    const pnl = fill.quote - pos.cost;
    const reason = `Stop order on ${this._label()} (stop ${fmt(pos.xstop_price || pos.stop)})`;
    this._addTrade("sell", fill, reason, { pnl, cost: pos.cost, symbol });
    this.state.position = null;
    this.log(`SELL ${g8(fill.qty)} ${symbol} at ${fmt(fill.price)} (${reason}). P&L ${pnl >= 0 ? "+" : ""}${fmt(pnl)}.`, "trade");
    return true;
  }

  /** Keep a real stop-loss order on the exchange at the bot's stop price (moved as it changes). */
  async _syncExchangeStop(force = false) {
    if (!this._exchangeStops()) return;
    const pos = this.state.position ? structuredClone(this.state.position) : null;
    if (!pos) return;
    const symbol = pos.symbol || this.config.symbol, target = pos.stop, current = pos.xstop_price, oid = pos.xstop_id;
    if (oid && current && !force && target <= current * (1 + XSTOP_STEP)) return;
    if (target >= (await this.market.lastPrice(symbol)) * 0.999) return;  // at the price already: the bot's own check sells
    if (oid && !(await this.broker.cancelStop(symbol, oid)) && (await this._checkExchangeStop())) return;
    let newId;
    try {
      newId = await this.broker.placeStop(symbol, pos.qty, target);
    } catch (e) {
      if (this.state.position) Object.assign(this.state.position, { xstop_id: null, xstop_price: null });
      if (!pos.xstop_failed) {
        this.log(`Couldn't place the stop order on ${this._label()} (${errMsg(e).slice(0, 200)}). The bot keeps watching the ` +
          "stop itself at every check.", "warn");
        if (this.state.position) this.state.position.xstop_failed = true;
      }
      return;
    }
    if (this.state.position)
      Object.assign(this.state.position, { xstop_id: newId, xstop_price: target, xstop_failed: false, xstop_time: Date.now() });
    this.log(`Stop order ${oid ? "moved" : "placed"} on ${this._label()} at ${fmt(target)}: it sells there even between the bot's checks.`);
  }

  async _protect() {
    try { await this._syncExchangeStop(); }
    catch (e) { this.log(`Stop order update failed (${errMsg(e)}); will retry at the next check.`, "warn"); }
  }

  async _checkProfitTarget(price) {
    const target = this.state.position?.take_profit;
    if (target && price >= target) await this._sell(`Profit target reached (price ${fmt(price)} at or above ${fmt(target)})`);
  }

  /** "Hold for profit": keep the position through dips with an optional target and a wide safety stop. */
  async setHold(budget, hold, takeProfitPct = 0, stopAtr = 6) {
    let pos = this.state.position;
    if (!pos) throw new MarketError("This bot doesn't hold anything right now.");
    await this.connect(budget, false);
    const symbol = pos.symbol || this.config.symbol;
    let atrNow = pos.atr;
    if (hold && !atrNow) {
      const tfMs = TIMEFRAMES[this.config.timeframe] * 1000, now = Date.now();
      const candles = (await this.market.fetchCandles(symbol, this.config.timeframe, 100)).filter(c => c[0] + tfMs <= now);
      const a = compute(candles, makeParams({ trend_filter: false })).atr;
      atrNow = a[a.length - 1];
    }
    pos = this.state.position;
    if (!pos) throw new MarketError("This bot doesn't hold anything right now.");
    let msg;
    if (hold) {
      stopAtr = Math.max(2, Math.min(12, Number(stopAtr)));
      Object.assign(pos, { hold: true, ai_managed: false, atr: atrNow, stop_mult: stopAtr, stop: pos.high - stopAtr * atrNow,
        take_profit: takeProfitPct > 0 ? pos.entry_price * (1 + takeProfitPct / 100) : null });
      msg = `Hold for profit ON for ${symbol}: Claude and the rules won't sell it. Safety stop ${fmt(pos.stop)} (${stopAtr}x ATR below the high)` +
        (pos.take_profit ? `, profit target ${fmt(pos.take_profit)} (+${takeProfitPct}%).` : ", no profit target.");
    } else {
      Object.assign(pos, { hold: false, take_profit: null, ai_managed: isAI(this.config) });
      delete this.state.ai_basis;  // let Claude review the position at the next check
      msg = `Hold for profit OFF: the bot manages ${symbol} normally again.`;
    }
    this.log(msg);
    try { await this._syncExchangeStop(true); }
    catch (e) { this.log(`Stop order update failed (${errMsg(e)}); will retry at the next check.`, "warn"); }
  }

  /** Manual 'buy now' from the UI. The bot then manages the position. */
  async buyNow(budget, symbol, amount) {
    const cfg = this.config;
    symbol = String(symbol).trim().toUpperCase();
    if (!botSymbols(cfg).includes(symbol)) throw new MarketError(`${symbol} isn't one of this bot's markets.`);
    if (!(amount > 0) || amount > Number(cfg.trade_size) + 1e-9)
      throw new MarketError(`Pick an amount up to this bot's max trade size (${fmt(Number(cfg.trade_size))}).`);
    if (this.state.position) throw new MarketError(`This bot already holds ${this.activeSymbol()}. Sell it first.`);
    await this.connect(budget, false);
    const minimum = await this.market.minOrder(symbol);
    if (minimum && amount < minimum) throw new MarketError(`The exchange's minimum order for ${symbol} is ${fmt(minimum)}.`);
    const tfMs = TIMEFRAMES[cfg.timeframe] * 1000, now = Date.now();
    const candles = (await this.market.fetchCandles(symbol, cfg.timeframe, 100)).filter(c => c[0] + tfMs <= now);
    if (candles.length < 20) throw new MarketError(`Not enough price history for ${symbol}.`);
    const p = paramsFromConfig(cfg);
    const a = compute(candles, makeParams({ atr_period: p.atr_period, trend_filter: false })).atr, atrNow = a[a.length - 1];
    if (isAI(cfg)) await this._buy(atrNow, p, "Manual buy", { symbol, quote: amount, stopPct: 3.0 });
    else await this._buy(atrNow, p, "Manual buy", { symbol, quote: amount, stopMult: p.atr_mult });
    delete this.state.ai_basis;
    this._clearError();
  }

  async closeNow(budget) {
    await this.connect(budget, false);
    await this._sell("Manual close");
  }

  // ------------------------------------------------------------------ reporting

  _modeSells() { return this.state.trades.filter(t => t.side === "sell" && t.mode === this.config.mode); }

  todayPnl() {
    const today = new Date().toISOString().slice(0, 10);
    return this._modeSells().filter(t => t.time.startsWith(today)).reduce((a, t) => a + t.pnl, 0);
  }

  summary() {
    const cfg = structuredClone(this.config), st = this.state, rt = { ...this.runtime };
    const sells = this._modeSells(), pos = st.position ? structuredClone(st.position) : null;
    const ind = st.indicators ? { ...st.indicators } : null, price = rt.price, fee = EXCHANGES[cfg.exchange].fee;
    const unrealized = pos && price ? pos.qty * price * (1 - fee) - pos.cost : null;
    let status;
    if (isAI(cfg)) {
      status = pos ? `Holding ${pos.symbol || cfg.symbol}. Claude manages the trade - it sets and moves its own stop and target, and decides when to take profit.`
        : `In cash, watching ${botSymbols(cfg).join(", ")}. ` + (cfg.decide_every_min
          ? `Scans every ${cfg.decide_every_min} min and asks Claude when something changes.` : `Claude decides at every new ${cfg.timeframe} candle.`);
    } else if (pos) status = "Holding. Sells on an EMA cross down or if price hits the trailing stop.";
    else if (ind && ind.fast > ind.slow) status = cfg.reentry
      ? "Uptrend under way - waiting for a new 20-candle closing high above the 200 EMA (or the next fresh cross) to buy."
      : "Uptrend already under way - waiting for the next fresh cross up (the bot doesn't chase an old signal).";
    else if (ind) status = "Waiting for the fast EMA to cross above the slow EMA.";
    else status = "No signal data yet - start the bot to begin watching.";
    if (pos?.hold) status = `Holding ${pos.symbol || cfg.symbol} for profit (Hold is on): nothing sells it except ` +
      (pos.take_profit ? `the profit target ${fmt(pos.take_profit)} or ` : "") + `the safety stop ${fmt(pos.stop)}.`;
    return {
      id: this.id, created: this.created, config: cfg, ai_decision: st.ai ? structuredClone(st.ai) : null,
      active_symbol: pos?.symbol || cfg.symbol, running: this.running, position: pos, unrealized, indicators: ind, status, ...rt,
      today_pnl: this.todayPnl(), total_pnl: sells.reduce((a, t) => a + t.pnl, 0), trades_count: sells.length,
      wins: sells.filter(t => t.pnl > 0).length,
    };
  }

  detail() {
    const data = this.summary();
    data.trades = this.state.trades.slice(-300).reverse();
    data.log = this.state.log.slice(-150).reverse();
    return data;
  }

  async chart(budget) {
    if (this.chartCache.data && Date.now() - this.chartCache.t < 30_000) return this.chartCache.data;
    const cfg = this.config, p = paramsFromConfig(cfg), symbol = this.activeSymbol();
    const market = new Bybit(cfg.mode === "testnet" ? "testnet" : "paper", null, budget, { publicOnly: true });
    const candles = await market.fetchCandles(symbol, cfg.timeframe, Math.max(300, warmupBars(p) + 150));
    const ind = compute(candles, p), n = Math.min(150, candles.length), startMs = candles[candles.length - n][0];
    const pos = this.state.position;
    const markers = this.state.trades.filter(t => t.mode === cfg.mode && (t.symbol || cfg.symbol) === symbol)
      .map(t => ({ t: tsOf(t.time), side: t.side, price: t.price })).filter(mk => mk.t >= startMs);
    const data = { candles: candles.slice(-n).map(c => c.slice(0, 5)), fast: ind.fast.slice(-n), slow: ind.slow.slice(-n), markers,
      stop: pos ? pos.stop : null, entry: pos ? pos.entry_price : null, timeframe: cfg.timeframe, symbol };
    this.chartCache = { t: Date.now(), data };
    return data;
  }
}
