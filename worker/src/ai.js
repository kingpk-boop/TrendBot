// Claude-powered features: the AI Autopilot trader, a pre-trade check for rule bots, and reviews.
// Port of app/ai.py over the raw Messages API (streamed, so long decisions don't hit idle timeouts).
// Hard limits stay in code and the AI can't change them: spot only, at most the bot's trade size per buy,
// a stop on every position (never more than 10% below the buy price) and the daily loss cap.

export class AIError extends Error {}

const API = "https://api.anthropic.com/v1";
const VERSION = "2026-10-21";
export const PRIMARY_MODELS = ["claude-opus-5-5", "claude-opus-5"];
const EFFORT = "high";
export const MODEL_NAMES = { "claude-opus-5-5": "Claude Opus 5.5", "claude-opus-5": "Claude Opus 5", "claude-sonnet-5": "Claude Sonnet 5" };
// AI Autopilot model choice per bot. "opus": best, ~12 US cents a decision. "sonnet": ~4x cheaper, still strong.
export const TIERS = {
  opus: { models: PRIMARY_MODELS, effort: "high" },
  sonnet: { models: ["claude-sonnet-5"], effort: "medium" },
};
export const MAX_LOSS_PCT = 10.0;
export const AI_MODEL_TEXT = "Claude Opus 5.5 / Opus 5 (high) or Sonnet 5 (medium), chosen per bot";

/** An API failure: `retry` = another model could help (busy, unavailable, network...). */
class CallError extends Error {
  constructor(message, retry) { super(message); this.retry = retry; }
}

function friendly(status, type, message) {
  const msg = String(message || "");
  if (status === 401) return new CallError("Anthropic rejected the API key. Check it on console.anthropic.com and connect it again.", false);
  if (status === 402 || /credit|billing/i.test(msg))
    return new CallError("Your Anthropic account is out of credit. Add credit on console.anthropic.com.", false);
  if (status === 403) return new CallError("This Anthropic API key isn't allowed to use the model. Check your Anthropic account.", true);
  if (status === 404) return new CallError("The model isn't available on this account.", true);
  if (status === 429) return new CallError("Anthropic's rate limit was reached. Try again in a minute.", true);
  if (status === 400) return new CallError(`The AI request was rejected: ${msg.slice(0, 200)}`, /model|limit|quota/i.test(msg));
  if (status === 529 || type === "overloaded_error") return new CallError("Claude is overloaded right now.", true);
  if (status >= 500) return new CallError(`Anthropic error ${status}. Try again later.`, true);
  return new CallError(`Anthropic error ${status || ""}: ${msg.slice(0, 200)}`, true);
}

const headers = key => ({ "x-api-key": key, "anthropic-version": VERSION, "content-type": "application/json" });

/** One streamed Messages request. Returns {text, stop_reason, model}. */
async function stream(key, body, timeoutMs) {
  let r;
  try {
    r = await fetch(`${API}/messages`, { method: "POST", headers: headers(key), body: JSON.stringify({ ...body, stream: true }),
      signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new CallError(e.name === "TimeoutError" ? "Claude took too long to answer." : "Couldn't reach Anthropic.", true);
  }
  if (!r.ok) {
    let err = {};
    try { err = (await r.json()).error || {}; } catch { /* not json */ }
    throw friendly(r.status, err.type, err.message);
  }
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = "", text = "", stop = null, model = body.model;
  const handle = block => {
    let event = "", data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!data) return;
    const d = JSON.parse(data);
    if (event === "error" || d.type === "error") throw friendly(d.error?.type === "overloaded_error" ? 529 : 500, d.error?.type, d.error?.message);
    if (d.type === "message_start") model = d.message?.model || model;
    else if (d.type === "content_block_delta" && d.delta?.type === "text_delta") text += d.delta.text;
    else if (d.type === "message_delta" && d.delta?.stop_reason) stop = d.delta.stop_reason;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 2);
      }
    }
    if (buf.trim()) handle(buf);
  } catch (e) {
    if (e instanceof CallError) throw e;
    throw new CallError(e.name === "TimeoutError" ? "Claude took too long to answer." : "The connection to Anthropic dropped.", true);
  }
  return { text, stop_reason: stop, model };
}

/** Run a request on the model chain; models take turns going first. Returns {res, model}. */
async function run(key, makeBody, { models = PRIMARY_MODELS, turn = 0, budgetMs = 280_000, timeoutMs = 170_000 } = {}) {
  if (!key) throw new AIError("AI isn't connected. Add an Anthropic API key on the Setup page.");
  const first = ((turn % models.length) + models.length) % models.length;
  const chain = [...models.slice(first), ...models.slice(0, first)];
  const start = Date.now(), reasons = [];
  for (const model of chain) {
    const left = budgetMs - (Date.now() - start);
    if (reasons.length && left < 60_000) break;  // not enough time left for another attempt
    try {
      const res = await stream(key, makeBody(model), Math.min(timeoutMs, Math.max(30_000, left - 10_000)));
      if (res.stop_reason === "refusal") { reasons.push(`${MODEL_NAMES[model]} declined.`); continue; }
      return { res, model };
    } catch (e) {
      if (!(e instanceof CallError)) throw e;
      if (!e.retry) throw new AIError(e.message);
      reasons.push(`${MODEL_NAMES[model]}: ${e.message}`);
    }
  }
  throw new AIError("Claude wasn't available right now. " + reasons.join(" "));
}

function parseJSON(text) {
  try { return JSON.parse(text); } catch { throw new AIError("The AI's answer couldn't be read. It will try again next time."); }
}

/** Check a key with a free call (model lookup). */
export async function checkKey(key) {
  let r;
  try {
    r = await fetch(`${API}/models/${PRIMARY_MODELS[1]}`, { headers: headers(key), signal: AbortSignal.timeout(20000) });
  } catch {
    throw new AIError("Couldn't reach Anthropic. Try again.");
  }
  if (r.ok) return;
  let err = {};
  try { err = (await r.json()).error || {}; } catch { /* not json */ }
  throw new AIError(friendly(r.status, err.type, err.message).message);
}

// ---------------------------------------------------------------------------- pre-trade check

const REVIEW_SCHEMA = {
  type: "object", additionalProperties: false, required: ["decision", "confidence", "reason"],
  properties: { decision: { type: "string", enum: ["buy", "skip"] }, confidence: { type: "integer" }, reason: { type: "string" } },
};

const REVIEW_SYSTEM = `You are the risk filter inside TrendBot, a small spot trading bot that follows trends using an EMA crossover (buy when the fast EMA crosses above the slow EMA; exit on the cross back down or an ATR trailing stop). The strategy has just produced a BUY signal. Your only power is to let it through ("buy") or veto it ("skip"). You cannot change the trade size or the stop, and a skipped signal is simply missed - the bot waits for the next one.

Judge whether this signal looks like the start of a real trend or a likely false breakout. Useful evidence:
- how extended price already is (distance above the slow EMA measured in ATRs; very stretched entries often fail),
- whether the longer trend agrees (the long EMA and 30-day change),
- volatility (ATR as % of price; spikes after crashes produce whipsaws),
- this bot's recent trades on this market (repeated recent losses suggest a choppy market),
- the shape of recent closes (clean higher highs vs. a spike).

Trend following makes its money from a few large winners, and skipping those is costly, so only skip when the evidence against the trade is clear. When unsure, choose "buy" - the trailing stop limits the loss. Give confidence 0-100 in your decision and one or two plain sentences of reasoning a beginner can follow. Never claim certainty about future prices.`;

export async function reviewEntry(key, context, opts = {}) {
  const { res } = await run(key, model => ({
    model, max_tokens: 16000, system: REVIEW_SYSTEM,
    messages: [{ role: "user", content: "Market data at the moment of the buy signal:\n" + JSON.stringify(context) }],
    output_config: { effort: EFFORT, format: { type: "json_schema", schema: REVIEW_SCHEMA } },
  }), { ...opts, timeoutMs: 120_000 });
  const r = parseJSON(res.text);
  r.confidence = Math.max(0, Math.min(100, Math.trunc(Number(r.confidence) || 0)));
  return r;
}

// ---------------------------------------------------------------------------- AI Autopilot

const DECISION_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["action", "symbol", "size_pct", "stop_pct", "take_profit_pct", "confidence", "reason", "outlook"],
  properties: {
    action: { type: "string", enum: ["buy", "sell", "hold"] },
    symbol: { type: "string", description: "for buy: which watchlist market; otherwise the held one or empty" },
    size_pct: { type: "integer", description: "for buy: % of the bot's maximum trade size to use (10-100)" },
    stop_pct: { type: "number", description: "buy: stop distance below the price in % (0.5-10). hold: move the stop to this % below the current price (0 = leave it)" },
    take_profit_pct: { type: "number", description: "profit target in % above the BUY price (0 = none / leave as is)" },
    confidence: { type: "integer", description: "0-100" },
    reason: { type: "string" },
    outlook: { type: "string", description: "one sentence on the market overall" },
  },
};

export const AUTOPILOT_SYSTEM = `You are the trader inside TrendBot's AI Autopilot: a spot trading bot that manages one position at a time for its owner, choosing among a small watchlist of markets. You receive fresh data for every market on the watchlist, the current position (if any), the risk budget and the bot's recent trades, and you decide the single next action. You are asked again whenever something meaningful changes - while holding, whenever the held coin moves noticeably - so you manage open trades actively.

You are in charge of both entries and exits:
- "buy": open a position in one watchlist market. Set symbol, size_pct (10-100 = share of the maximum trade size), stop_pct (where your stop goes, in % below the current price, 0.5-10) and take_profit_pct (your profit target in % above the buy price, or 0 for none - e.g. when riding a strong trend you prefer to exit with the stop). If a position is already open in a different market, buying means selling it first and switching - only do that when the new market is clearly better, because every switch pays fees twice.
- "sell": close the current position now and wait in cash. Use it to take profit when you judge the move is done, or to cut a trade that isn't working.
- "hold": keep the current position (or keep waiting in cash). While holding you can move your stop by setting stop_pct (the new stop goes that % below the current price - higher or lower than before) and/or set a new take_profit_pct (% above the buy price). Use 0 to leave either as it is.

How your exits work: your stop is kept as a real stop order on the exchange, so it executes at your price even between your decisions; your profit target is checked at every price check. Nothing moves them except you. Manage them like a professional:
- Place the initial stop beyond normal noise (look at atr_pct: a stop tighter than ~1-1.5x the ATR % usually gets hit by noise) and below a logical level (recent low, the 20/50 EMA).
- Once a trade is clearly in profit (e.g. more than ~1.5-2x the round-trip fees plus noise), raise the stop to at least break-even so a winner can't turn into a loser; as it keeps rising, trail the stop up under higher lows to lock in more profit.
- Take profit (sell, or a target) when the move looks exhausted: very stretched above the 20 EMA, RSI above ~75-80 with momentum rolling over, a spike into a prior high, or volume fading. Let strong, healthy trends run instead of selling too early.
- Cut losers early when the reason you bought is gone; don't hope.
- Fees are about the fee_per_side_pct on each buy and sell, so tiny targets don't pay.

Hard limits enforced by code, which you cannot change: spot only (no leverage, no shorting), the maximum trade size, the daily loss cap, a stop on every position that is never more than 10% below the buy price, and buys below the owner's minimum confidence (given in the data) are not executed.

What you get for each market: trend (EMA 20/50/200 and their slopes), trend strength (ADX14; above ~20-25 means a real trend), momentum (RSI14, MACD histogram and whether it's rising), volatility (ATR %, Bollinger width), how stretched price is (distance above the 20 EMA in ATRs, drawdown from the 90-candle high), volume vs its average, performance vs BTC, a daily-candle view (the longer trend) and "tested_rules": what the bot's backtested trend rules say right now. Across markets you get the breadth (how many are above their 200 EMA - a weak market lifts few boats) and your own track record per market. For an open position you get the buy price, current price, P&L %, the highest price since buying, your current stop (and how far below the price it is) and your target.

Evidence from 5-year backtests on these coins: buying only above the 200 EMA, and when ADX shows a real trend, clearly improved results and roughly halved drawdowns; buying in downtrends was the main source of losses. Treat tested_rules as a strong, well-tested prior for entries and go against it only with clear reasons.

The owner picks a trading style (in the data as owner_trading_style). Follow it: it sets how selective and how bold to be, inside the hard limits above. If the data has an owner_note, the owner is asking you directly: weigh it seriously.

How to decide - aim for the best risk-adjusted growth of the owner's money, not for activity:
- Cash is a position. When flat, most of the time the right answer is "hold". Trade when the evidence lines up.
- Prefer markets in established uptrends (price above a rising 50 and 200 EMA, higher highs) with reasonable volatility, and enter on pullbacks or fresh breakouts rather than after a big vertical move (distance above the 20 EMA of more than ~2-3 ATRs or RSI above ~75 is stretched).
- Avoid falling markets (price below a falling 200 EMA).
- Size down (size_pct 25-50) when signals are mixed or volatility is high.
- Learn from the recent trades: repeated losses in one market mean it's choppy - stand aside there.
- Be honest about uncertainty. Never claim certainty about future prices.

Write "reason" in one to three plain sentences a beginner can follow, citing the numbers that drove the decision (and, while holding, what you did with the stop and target and why). Write "outlook" as one sentence on the watchlist overall. For "sell"/"hold" set symbol to the held market (or "" when in cash) and size_pct to 0.`;

/** Returns {decision, model}. `turn` picks which model goes first; `tier` is the bot's model choice. */
export async function decide(key, context, { tier = "opus", turn = 0, budgetMs = 280_000 } = {}) {
  const t = TIERS[tier] || TIERS.opus;
  const { res, model } = await run(key, m => ({
    model: m, max_tokens: 32000, system: AUTOPILOT_SYSTEM,
    messages: [{ role: "user", content: "Current data (JSON):\n" + JSON.stringify(context) }],
    output_config: { effort: t.effort, format: { type: "json_schema", schema: DECISION_SCHEMA } },
  }), { models: t.models, turn, budgetMs, timeoutMs: 170_000 });
  const d = parseJSON(res.text);
  if (!["buy", "sell", "hold"].includes(d.action)) throw new AIError("The AI gave an unknown action.");
  d.confidence = Math.max(0, Math.min(100, Math.trunc(Number(d.confidence) || 0)));
  d.size_pct = Math.max(10, Math.min(100, Math.trunc(Number(d.size_pct) || 100)));
  const stop = Number(d.stop_pct) || 0, target = Number(d.take_profit_pct) || 0;
  d.stop_pct = d.action === "buy" ? Math.max(0.5, Math.min(MAX_LOSS_PCT, stop || 3.0))
    : (stop <= 0 ? 0 : Math.max(0.3, Math.min(MAX_LOSS_PCT, stop)));
  d.take_profit_pct = target <= 0 ? 0 : Math.max(0.3, Math.min(200, target));
  d.symbol = String(d.symbol || "").trim().toUpperCase();
  d.reason = String(d.reason || "");
  d.outlook = String(d.outlook || "");
  return { decision: d, model };
}

// ---------------------------------------------------------------------------- reviews for the web app

const ANALYSIS_SYSTEM = `You are the analyst inside TrendBot, a beginner-friendly trend-following trading app (EMA crossover entries, EMA cross-down or ATR trailing-stop exits, spot only, fixed trade size). Explain results to a beginner in plain, friendly language.

Be honest and specific: cite the numbers you're given, say what looks good and what looks risky, and suggest concrete things to try in the app (another market, candle size, period, EMA lengths, stop distance, trade size, paper trading first). Point out overfitting risk when settings look tuned to the past. Never promise profit or predict prices; past results don't guarantee future ones.

Format: plain text only (no markdown headings, tables or bold). Use short paragraphs and lines starting with "- " for lists. Keep it under 250 words.`;

const PROMPTS = {
  backtest: "Review this backtest result and tell me what it means and what to try next.",
  scan: "These are backtests of the same strategy across several markets. Which look most promising for this strategy and why, which to avoid, and what should I do next?",
  bot: "Review how this bot is doing: its current position, trend, trades and log. Anything I should change or watch?",
};

export async function analyze(key, kind, data, turn = 0) {
  if (!PROMPTS[kind]) throw new AIError("Unknown analysis type.");
  const { res } = await run(key, model => ({
    model, max_tokens: 16000, system: ANALYSIS_SYSTEM,
    messages: [{ role: "user", content: `${PROMPTS[kind]}\n\nData (JSON):\n` + JSON.stringify(data) }],
    output_config: { effort: EFFORT },
  }), { turn, timeoutMs: 170_000 });
  const text = res.text.trim();
  if (!text) throw new AIError("The AI returned an empty answer. Try again.");
  return text;
}
