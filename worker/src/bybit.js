// Bybit spot market data and orders over Bybit's v5 REST API (signed with WebCrypto), plus paper trading.
// Same methods and behaviour as app/exchanges.py (which used ccxt), so the engine port stays 1:1.

export class MarketError extends Error {}
export class NothingToSell extends MarketError {}

export const EXCHANGES = {
  bybit: { label: "Bybit", kind: "crypto", fee: 0.001, example: "BTC/USDT" },
};
export const TIMEFRAMES = { "1h": 3600, "4h": 14400, "1d": 86400 };
export const MODES = ["paper", "testnet", "live"];
const INTERVAL = { "1h": "60", "4h": "240", "1d": "D" };
const HOSTS = { live: "https://api.bybit.com", testnet: "https://api-testnet.bybit.com" };
const RECV_WINDOW = "10000";

export const sleep = ms => new Promise(r => setTimeout(r, ms));
const enc = new TextEncoder();

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}

const decimals = step => {
  const s = String(step);
  if (s.includes("e-")) return Number(s.split("e-")[1]);
  return s.includes(".") ? s.split(".")[1].replace(/0+$/, "").length : 0;
};
/** Round down to a step like "0.000001" and format without float noise. */
function floorTo(x, step) {
  const d = Math.min(12, decimals(step));
  const f = 10 ** d;
  return (Math.floor(x * f + 1e-9) / f).toFixed(d);
}
function roundTo(x, step) {
  const st = Number(step), d = Math.min(12, decimals(step));
  return (Math.round(x / st) * st).toFixed(d);
}

const marketId = symbol => symbol.replace("/", "");

// Exchange info changes rarely: cache the spot instrument list per host for an hour.
const instrumentCache = new Map();

// Per-request subrequest budget (Cloudflare's free plan allows 50 per request).
export function subrequestBudget(n = 45) { return { left: n }; }

export class Bybit {
  /** mode: paper (public data only), testnet or live (orders; keys required unless publicOnly). */
  constructor(mode, keys = null, budget = null, { publicOnly = false } = {}) {
    this.mode = mode;
    this.base = mode === "testnet" ? HOSTS.testnet : HOSTS.live;
    this.keys = keys;
    this.budget = budget;
    this.accountType = null;
    if (mode !== "paper" && !publicOnly && !(keys && keys.api_key && keys.api_secret))
      throw new MarketError(`Bybit ${mode} isn't connected yet. Connect it on the Setup page.`);
  }

  async _fetch(url, init) {
    if (this.budget) {
      if (this.budget.left <= 0) throw new MarketError("Too many exchange requests in one go. Try a shorter period or fewer markets.");
      this.budget.left--;
    }
    let r;
    try {
      r = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
    } catch (e) {
      throw new MarketError(`Couldn't reach Bybit (${e.name === "TimeoutError" ? "timed out" : "network error"}). Will retry.`);
    }
    const text = await r.text();
    if (r.status === 403 || r.status === 451)
      throw new MarketError("Bybit refused the connection from this server location (HTTP " + r.status + ").");
    if (r.status === 401)
      throw new MarketError(`Bybit rejected the API key. Check you copied the key and secret correctly, and that it's a ${this.mode === "testnet" ? "testnet" : "real-account (not testnet)"} key.`);
    if (r.status >= 500) throw new MarketError(`Bybit is having trouble right now (HTTP ${r.status}). Will retry.`);
    let d;
    try { d = JSON.parse(text); } catch { throw new MarketError(`Bybit sent an unexpected reply (HTTP ${r.status}).`); }
    return d;
  }

  async pub(path, params) {
    const qs = new URLSearchParams(params).toString();
    const d = await this._fetch(`${this.base}${path}?${qs}`);
    if (d.retCode !== 0) throw new MarketError(`Bybit: ${d.retMsg || "error"} (${d.retCode}).`);
    return d.result;
  }

  /** Signed private call. Returns the raw reply ({retCode, retMsg, result}). */
  async privRaw(method, path, params = {}) {
    const ts = String(Date.now());
    let url = this.base + path, body, payload;
    if (method === "GET") {
      payload = new URLSearchParams(params).toString();
      if (payload) url += "?" + payload;
    } else {
      body = JSON.stringify(params);
      payload = body;
    }
    const sign = await hmacHex(this.keys.api_secret, ts + this.keys.api_key + RECV_WINDOW + payload);
    const headers = { "X-BAPI-API-KEY": this.keys.api_key, "X-BAPI-TIMESTAMP": ts, "X-BAPI-RECV-WINDOW": RECV_WINDOW,
      "X-BAPI-SIGN": sign, "X-BAPI-SIGN-TYPE": "2" };
    if (body) headers["Content-Type"] = "application/json";
    return this._fetch(url, { method, headers, body });
  }

  async priv(method, path, params) {
    const d = await this.privRaw(method, path, params);
    if (d.retCode !== 0) throw bybitError(d);
    return d.result;
  }

  // ------------------------------------------------------------------ market info

  async _instruments() {
    const hit = instrumentCache.get(this.base);
    if (hit && Date.now() - hit.t < 3600_000) return hit.map;
    const map = new Map();
    let cursor = "";
    for (let page = 0; page < 5; page++) {
      const params = { category: "spot", limit: "1000" };
      if (cursor) params.cursor = cursor;
      const r = await this.pub("/v5/market/instruments-info", params);
      for (const it of r.list || []) map.set(it.symbol, it);
      cursor = r.nextPageCursor;
      if (!cursor) break;
    }
    instrumentCache.set(this.base, { t: Date.now(), map });
    return map;
  }

  async market(symbol) {
    const it = (await this._instruments()).get(marketId(symbol));
    if (!it) throw new MarketError(`${symbol} isn't listed on Bybit spot. Use the form BASE/QUOTE, e.g. BTC/USDT.`);
    const lot = it.lotSizeFilter || {};
    return { symbol, base: it.baseCoin, quote: it.quoteCoin, status: it.status,
      basePrecision: lot.basePrecision || "0.000001", quotePrecision: lot.quotePrecision || "0.00000001",
      minOrderQty: Number(lot.minOrderQty || 0), minOrderAmt: Number(lot.minOrderAmt || 0),
      tickSize: (it.priceFilter || {}).tickSize || "0.01" };
  }

  marketOpen() { return true; }

  async validate(symbol, tradeSize) {
    const m = await this.market(symbol);
    if (m.status && m.status !== "Trading") throw new MarketError(`${symbol} is not currently trading.`);
    if (m.minOrderAmt && tradeSize < m.minOrderAmt)
      throw new MarketError(`Trade size must be at least ${m.minOrderAmt} ${m.quote} on this market.`);
  }

  /** The smallest order value (in the quote currency) the exchange accepts, or 0 if unknown. */
  async minOrder(symbol) {
    try { return (await this.market(symbol)).minOrderAmt || 0; } catch { return 0; }
  }

  async lastPrice(symbol) {
    const r = await this.pub("/v5/market/tickers", { category: "spot", symbol: marketId(symbol) });
    const price = Number(((r.list || [])[0] || {}).lastPrice);
    if (!(price > 0)) throw new MarketError(`No price available for ${symbol}.`);
    return price;
  }

  static _rows(list) {
    return (list || []).map(r => [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4]), Number(r[5])]).reverse();
  }

  /** The latest candles, oldest first (the last one may still be open). */
  async fetchCandles(symbol, timeframe, limit = 300) {
    const r = await this.pub("/v5/market/kline", { category: "spot", symbol: marketId(symbol),
      interval: INTERVAL[timeframe], limit: String(Math.min(limit, 1000)) });
    const out = Bybit._rows(r.list);
    if (!out.length) throw new MarketError(`No price history for ${symbol}.`);
    return out;
  }

  /** All candles since sinceMs, oldest first (pages backwards 1000 at a time). */
  async fetchHistory(symbol, timeframe, sinceMs) {
    const tfMs = TIMEFRAMES[timeframe] * 1000;
    const pages = Math.ceil((Date.now() - sinceMs) / tfMs / 1000) + 1;
    if (this.budget && pages > this.budget.left - 2)
      throw new MarketError("That's too much price history for one request. Pick fewer days or a bigger candle size.");
    const byTs = new Map();
    let end = Date.now();
    for (let i = 0; i < pages + 1; i++) {
      const r = await this.pub("/v5/market/kline", { category: "spot", symbol: marketId(symbol), interval: INTERVAL[timeframe],
        end: String(end), limit: "1000" });
      const rows = Bybit._rows(r.list);
      for (const row of rows) byTs.set(row[0], row);
      if (rows.length < 1000 || rows[0][0] <= sinceMs) break;
      end = rows[0][0] - 1;
    }
    return [...byTs.values()].filter(c => c[0] >= sinceMs).sort((a, b) => a[0] - b[0]);
  }

  // ------------------------------------------------------------------ account

  async balances() {
    for (const type of this.accountType ? [this.accountType] : ["UNIFIED", "SPOT"]) {
      const d = await this.privRaw("GET", "/v5/account/wallet-balance", { accountType: type });
      if (d.retCode === 0) {
        this.accountType = type;
        const out = {};
        for (const c of ((d.result.list || [])[0] || {}).coin || []) {
          const total = Number(c.walletBalance || 0), locked = Number(c.locked || 0);
          out[c.coin] = { total, free: Math.max(0, total - locked) };
        }
        return out;
      }
      if (type === "SPOT" || ![10001, 30086, 3400001].includes(d.retCode)) throw bybitError(d);
    }
    return {};
  }

  async _free(asset) { return ((await this.balances())[asset] || {}).free || 0; }

  async _order(symbol, orderId, filter) {
    const params = { category: "spot", symbol: marketId(symbol), orderId };
    if (filter) params.orderFilter = filter;
    let r = await this.priv("GET", "/v5/order/realtime", params);
    let o = (r.list || [])[0];
    if (!o) {
      r = await this.priv("GET", "/v5/order/history", params);
      o = (r.list || [])[0];
    }
    return o || null;
  }

  async _waitFill(symbol, orderId) {
    let o = null;
    for (let i = 0; i < 6; i++) {
      await sleep(i ? 1000 : 400);
      try { o = await this._order(symbol, orderId); } catch { /* try again */ }
      if (o && ["Filled", "PartiallyFilledCanceled", "Cancelled", "Rejected", "Deactivated"].includes(o.orderStatus)) break;
    }
    return o || {};
  }

  static _feeIn(o, coin, fallbackIsThisCoin) {
    const detail = o.cumFeeDetail;
    if (detail && typeof detail === "object" && Object.keys(detail).length) return Number(detail[coin] || 0);
    return fallbackIsThisCoin ? Number(o.cumExecFee || 0) : 0;
  }

  async buy(symbol, quoteAmount) {
    const m = await this.market(symbol);
    const bal = await this.balances();
    const freeQuote = (bal[m.quote] || {}).free || 0;
    if (freeQuote < quoteAmount) throw new MarketError(`Not enough ${m.quote}: need ${quoteAmount}, have ${freeQuote.toFixed(2)}.`);
    const before = (bal[m.base] || {}).free || 0;
    const res = await this.priv("POST", "/v5/order/create", { category: "spot", symbol: marketId(symbol), side: "Buy",
      orderType: "Market", qty: floorTo(quoteAmount, "0.01"), marketUnit: "quoteCoin" });
    const o = await this._waitFill(symbol, res.orderId);
    const filled = Number(o.cumExecQty || 0);
    let qty = filled - Bybit._feeIn(o, m.base, true);
    const received = (await this._free(m.base)) - before;
    if (qty <= 0 && received > 0) qty = received;           // order details missing: trust the balance change
    else if (received > 0) qty = Math.min(qty, received);  // never claim more than actually arrived
    if (!(qty > 0)) throw new MarketError("Buy order sent but no fill was reported - check Bybit.");
    const cost = Number(o.cumExecValue || 0) || quoteAmount;
    const price = Number(o.avgPrice || 0) || (filled ? cost / filled : await this.lastPrice(symbol));
    return { qty, price, quote: cost, fee: Bybit._feeIn(o, m.quote, false) + (filled - qty) * price };
  }

  async sell(symbol, qty) {
    const m = await this.market(symbol);
    qty = Math.min(qty, await this._free(m.base));  // only ever sell what the bot bought
    const amount = qty > 0 ? floorTo(qty, m.basePrecision) : "0";
    if (!(Number(amount) > 0) || Number(amount) < m.minOrderQty)
      throw new NothingToSell(`No ${m.base} left to sell (account has ${+qty.toPrecision(6)}).`);
    const res = await this.priv("POST", "/v5/order/create", { category: "spot", symbol: marketId(symbol), side: "Sell",
      orderType: "Market", qty: amount, marketUnit: "baseCoin" });
    const o = await this._waitFill(symbol, res.orderId);
    const filled = Number(o.cumExecQty || 0) || Number(amount);
    const price = Number(o.avgPrice || 0) || await this.lastPrice(symbol);
    const cost = Number(o.cumExecValue || 0) || filled * price;
    const fee = Bybit._feeIn(o, m.quote, true);
    return { qty: filled, price, quote: cost - fee, fee };
  }

  // ---------------------------------------------------------- stop orders held by the exchange

  /** A market sell that triggers when the price falls to stopPrice. Returns the order id. */
  async placeStop(symbol, qty, stopPrice) {
    const m = await this.market(symbol);
    const amount = floorTo(qty, m.basePrecision);
    if (!(Number(amount) > 0)) throw new MarketError("Position too small for a stop order.");
    const res = await this.priv("POST", "/v5/order/create", { category: "spot", symbol: marketId(symbol), side: "Sell",
      orderType: "Market", qty: amount, marketUnit: "baseCoin", triggerPrice: roundTo(stopPrice, m.tickSize),
      orderFilter: "StopOrder" });
    return String(res.orderId);
  }

  /** Cancel the stop order. False if it's no longer open (it may have triggered). */
  async cancelStop(symbol, orderId) {
    const d = await this.privRaw("POST", "/v5/order/cancel", { category: "spot", symbol: marketId(symbol), orderId,
      orderFilter: "StopOrder" });
    if (d.retCode === 0) return true;
    if ([110001, 170213, 170142, 110008, 170210].includes(d.retCode) || /not exist|too late|filled|cancel/i.test(d.retMsg || ""))
      return false;
    throw bybitError(d);
  }

  async stopIsOpen(symbol, orderId) {
    const r = await this.priv("GET", "/v5/order/realtime", { category: "spot", symbol: marketId(symbol), orderId,
      orderFilter: "StopOrder" });
    const o = (r.list || []).find(x => String(x.orderId) === String(orderId));
    return !!o && ["Untriggered", "New", "PartiallyFilled", "Active"].includes(o.orderStatus);
  }

  /** Sells on this market since sinceMs (to read the fill of a triggered stop order). */
  async sellsSince(symbol, sinceMs) {
    const m = await this.market(symbol);
    const r = await this.priv("GET", "/v5/execution/list", { category: "spot", symbol: marketId(symbol),
      startTime: String(Math.max(0, sinceMs - 60_000)), limit: "100" });
    const trades = (r.list || []).filter(t => t.side === "Sell" && Number(t.execTime || 0) >= sinceMs - 60_000);
    if (!trades.length) return null;
    const qty = trades.reduce((a, t) => a + Number(t.execQty || 0), 0);
    const gross = trades.reduce((a, t) => a + Number(t.execValue || Number(t.execQty) * Number(t.execPrice) || 0), 0);
    const fee = trades.reduce((a, t) => a + ((!t.feeCurrency || t.feeCurrency === m.quote) ? Number(t.execFee || 0) : 0), 0);
    return qty ? { qty, price: gross / qty, quote: gross - fee, fee } : null;
  }
}

function bybitError(d) {
  const code = d.retCode, msg = d.retMsg || "error";
  if ([10003, 10004, 33004].includes(code))
    return new MarketError("Bybit rejected this key. Check it was copied fully, hasn't expired, and was made on the right site " +
      "(testnet keys come from testnet.bybit.com).");
  if (code === 10005) return new MarketError("This Bybit key doesn't have permission for that. Edit it on Bybit and tick Spot trading.");
  if (code === 10010) return new MarketError("This Bybit key is restricted to other IP addresses. Remove the IP restriction on Bybit (the bot runs on Cloudflare's servers).");
  return new MarketError(`Bybit: ${msg} (${code}).`);
}

// --------------------------------------------------------------------------- paper trading

/** Simulated fills at the current live price, with the exchange's normal fee. */
export class PaperBroker {
  constructor(market, fee) { this.market = market; this.fee = fee; }
  async buy(symbol, quoteAmount) {
    const price = await this.market.lastPrice(symbol);
    const fee = quoteAmount * this.fee;
    return { qty: (quoteAmount - fee) / price, price, quote: quoteAmount, fee };
  }
  async sell(symbol, qty) {
    const price = await this.market.lastPrice(symbol);
    const gross = qty * price, fee = gross * this.fee;
    return { qty, price, quote: gross - fee, fee };
  }
}

// --------------------------------------------------------------------------- connecting accounts

export async function verifyAccount(mode, key, secret) {
  const bb = new Bybit(mode, { api_key: key, api_secret: secret });
  const warnings = [];
  const bal = await bb.balances();
  try {
    const r = await bb.priv("GET", "/v5/user/query-api", {});
    const perms = r.permissions || {};
    if (Object.values(perms).some(p => /withdraw/i.test(JSON.stringify(p))))
      throw new MarketError("This key allows withdrawals. For your safety TrendBot won't use it: create a key without the " +
        "Withdraw permission, then connect again.");
    if (String(r.readOnly) === "1" || !(perms.Spot || []).includes("SpotTrade"))
      throw new MarketError("This key can't trade spot. Edit it on Bybit: choose 'Read-Write' and tick Spot trading.");
    if (!(r.ips || []).some(ip => ip && ip !== "*"))
      warnings.push("This key has no IP restriction, which is right for this website (Cloudflare's server address changes). " +
        "Bybit makes such keys expire after about 3 months, so you'll need to create a new one then. Keep Withdraw switched off on it.");
  } catch (e) {
    if (e instanceof MarketError && /withdraw|can't trade/.test(e.message)) throw e;
    if (mode === "live") warnings.push("Couldn't read this key's permissions. Please check on Bybit that withdrawals are switched OFF for it.");
  }
  const order = { USDT: 0, USDC: 1, BTC: 2, ETH: 3 };
  const assets = Object.keys(bal).filter(a => bal[a].total)
    .sort((a, b) => ((order[a] ?? 9) - (order[b] ?? 9)) || (bal[b].total - bal[a].total)).slice(0, 6);
  return { balances: assets.map(a => ({ asset: a, free: bal[a].free, total: bal[a].total })), warnings };
}
