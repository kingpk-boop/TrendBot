// Request validation: the same rules as the pydantic models in app/server.py.
import { EXCHANGES, MODES, TIMEFRAMES } from "./bybit.js";

export class BadRequest extends Error {}

export const SCAN_SYMBOLS = {
  crypto: ["BTC/USDT", "ETH/USDT", "SOL/USDT", "BNB/USDT", "XRP/USDT", "ADA/USDT",
    "DOGE/USDT", "AVAX/USDT", "LINK/USDT", "DOT/USDT", "LTC/USDT", "TRX/USDT"],
};
const SYMBOL_RE = /^[A-Z0-9]{2,12}\/[A-Z0-9]{2,12}$/;

function num(body, key, def, { min = -Infinity, max = Infinity, gt = null, int = false } = {}) {
  let v = body[key];
  if (v === undefined || v === null || v === "") v = def;
  v = Number(v);
  if (!Number.isFinite(v)) throw new BadRequest(`${key}: must be a number.`);
  if (int) {
    if (!Number.isInteger(v)) throw new BadRequest(`${key}: must be a whole number.`);
  }
  if (v < min) throw new BadRequest(`${key}: must be at least ${min}.`);
  if (v > max) throw new BadRequest(`${key}: must be at most ${max}.`);
  if (gt !== null && !(v > gt)) throw new BadRequest(`${key}: must be greater than ${gt}.`);
  return v;
}

const bool = (v, def) => (v === undefined || v === null ? def : !!v);
const str = (v, def = "") => (v === undefined || v === null ? def : String(v));

export function strategyFields(body) {
  // Bots and backtests made for other exchanges run on Bybit now (Binance blocks this server's location).
  const exchange = str(body.exchange, "bybit") in EXCHANGES ? str(body.exchange, "bybit") : "bybit";
  const f = {
    exchange,
    symbol: str(body.symbol, "BTC/USDT").trim().toUpperCase(),
    timeframe: str(body.timeframe, "4h"),
    fast: num(body, "fast", 20, { min: 2, max: 200, int: true }),
    slow: num(body, "slow", 50, { min: 3, max: 400, int: true }),
    atr_period: num(body, "atr_period", 14, { min: 2, max: 100, int: true }),
    atr_mult: num(body, "atr_mult", 3.0, { min: 0.5, max: 10 }),
    trend_filter: bool(body.trend_filter, true),
    reentry: bool(body.reentry, false),
    adx_min: num(body, "adx_min", 20.0, { min: 0, max: 60 }),
    trade_size: num(body, "trade_size", 5.0, { gt: 0, max: 1_000_000 }),
    daily_loss_cap: num(body, "daily_loss_cap", 3.0, { min: 0, max: 1_000_000 }),
  };
  if (!f.symbol || f.symbol.length > 24) throw new BadRequest("symbol: 1 to 24 characters.");
  if (!(f.timeframe in TIMEFRAMES)) throw new BadRequest(`timeframe must be one of ${Object.keys(TIMEFRAMES).join(", ")}`);
  if (f.slow <= f.fast) throw new BadRequest("The slow EMA must be longer than the fast EMA.");
  if (!SYMBOL_RE.test(f.symbol)) throw new BadRequest("Crypto symbols look like BTC/USDT.");
  return f;
}

function cleanSymbols(list, fallback, max) {
  if (list !== undefined && list !== null && !Array.isArray(list)) throw new BadRequest("Symbols must be a list.");
  if (list && list.length > max) throw new BadRequest(`At most ${max} markets.`);
  const out = [];
  for (const raw of (list && list.length ? list : fallback)) {
    const sym = String(raw).trim().toUpperCase();
    if (sym && !out.includes(sym)) {
      if (!SYMBOL_RE.test(sym)) throw new BadRequest(`'${raw}' isn't a valid symbol here (like BTC/USDT).`);
      out.push(sym);
    }
  }
  return out;
}

/** BotConfigIn.to_config() */
export function botConfig(body) {
  const f = strategyFields(body);
  const cfg = {
    ...f,
    name: str(body.name).slice(0, 1000),
    mode: str(body.mode, "paper"),
    brain: str(body.brain, "ai"),
    style: str(body.style, "balanced"),
    ai_model: str(body.ai_model, "sonnet"),
    decide_every_min: num(body, "decide_every_min", 3, { int: true }),
    watchlist: body.watchlist,
    ai_filter: bool(body.ai_filter, false),
  };
  if (cfg.name.length > 40) throw new BadRequest("name: at most 40 characters.");
  if (!MODES.includes(cfg.mode)) throw new BadRequest(`mode must be one of ${MODES.join(", ")}`);
  if (!["ai", "rules"].includes(cfg.brain)) throw new BadRequest("brain must be 'ai' or 'rules'");
  if (!["careful", "balanced", "aggressive", "active"].includes(cfg.style)) throw new BadRequest("style must be careful, balanced, aggressive or active");
  if (!["opus", "sonnet"].includes(cfg.ai_model)) throw new BadRequest("ai_model must be opus or sonnet");
  if (![0, 3, 5, 15, 30, 60].includes(cfg.decide_every_min)) throw new BadRequest("decide_every_min must be 0, 3, 5, 15, 30 or 60");
  if (cfg.brain === "ai") {
    const clean = cleanSymbols(cfg.watchlist, SCAN_SYMBOLS.crypto.slice(0, 6), 8);
    if (!clean.length) throw new BadRequest("Add at least one market to the watchlist.");
    cfg.watchlist = clean.slice(0, 8);
    cfg.symbol = clean[0];
    cfg.ai_filter = false;
    cfg.name = cfg.name.trim() || "AI Autopilot";
  } else {
    cfg.watchlist = [];
    cfg.name = cfg.name.trim() || `${cfg.symbol} ${cfg.timeframe}`;
  }
  return cfg;
}

export const defaultBotConfig = () => botConfig({});

export function backtestIn(body) {
  return { ...strategyFields(body), days: num(body, "days", 730, { min: 30, max: 2000, int: true }) };
}

export function scanIn(body) {
  const f = strategyFields(body);
  return { ...f, days: num(body, "days", 365, { min: 30, max: 1100, int: true }),
    symbols: cleanSymbols(body.symbols, SCAN_SYMBOLS.crypto, 20) };
}
