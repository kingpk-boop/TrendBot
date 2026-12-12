// The TrendBot "brain": one Durable Object (pinned to Europe, so Bybit accepts its requests) that holds every bot,
// the login and the encrypted keys, serves the /api routes and runs the minute-by-minute check.
import { DurableObject } from "cloudflare:workers";
import * as ai from "./ai.js";
import { Bybit, EXCHANGES, MarketError, MODES, TIMEFRAMES, sleep, subrequestBudget, verifyAccount } from "./bybit.js";
import { Bot, botSymbols, utcNowIso } from "./engine.js";
import { StrategyError, backtest, compute, entrySignal, makeParams, warmupBars } from "./strategy.js";
import { BadRequest, SCAN_SYMBOLS, backtestIn, botConfig, defaultBotConfig, scanIn } from "./validate.js";

const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const OPEN_PATHS = ["/api/login", "/api/login/google", "/api/meta", "/api/setup"];

class HttpError extends Error {
  constructor(status, detail) { super(detail); this.status = status; }
}
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

function safeEqual(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export class TrendBotDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.bots = null;          // Map id -> Bot, loaded on first use
    this.locks = new Map();    // id -> Promise: one trading action per bot at a time
    this.accounts = null;      // decrypted {exchange: {mode: {api_key, api_secret}}}
    this.turn = 0;
    this.history = new Map();  // backtest candle cache
  }

  // ------------------------------------------------------------------ storage

  async loadBots() {
    if (this.bots) return this.bots;
    const rows = await this.ctx.storage.list({ prefix: "bot:" });
    const bots = new Map();
    for (const doc of rows.values()) bots.set(doc.id, new Bot(doc, this.deps()));
    this.bots ||= bots;
    return this.bots;
  }

  async saveBot(bot) {
    // Stored values are capped (2 MB); a very long trade history drops its oldest entries first.
    while (JSON.stringify(bot.doc()).length > 1_500_000 && bot.state.trades.length > 50)
      bot.state.trades.splice(0, Math.ceil(bot.state.trades.length / 4));
    await this.ctx.storage.put("bot:" + bot.id, bot.doc());
  }

  deps() {
    return {
      keysFor: mode => (this.accounts?.bybit || {})[mode] || null,
      aiKey: () => ((this.accounts?.anthropic || {}).live || {}).api_key || null,
      nextTurn: () => this.turn++,
    };
  }

  async getBot(id) {
    const bot = (await this.loadBots()).get(id);
    if (!bot) throw new HttpError(404, "Bot not found.");
    return bot;
  }

  /** Run fn while holding the bot's lock. wait=false: return null at once if the bot is busy. */
  async withLock(id, fn, { wait = true } = {}) {
    const start = Date.now();
    while (this.locks.has(id)) {
      if (!wait) return null;
      if (Date.now() - start > 25_000) throw new HttpError(409, "This bot is busy with its scheduled check (Claude may be thinking). Try again in a minute.");
      await Promise.race([this.locks.get(id).catch(() => {}), sleep(1000)]);
    }
    const p = (async () => fn())();
    this.locks.set(id, p);
    try { return await p; } finally { if (this.locks.get(id) === p) this.locks.delete(id); }
  }

  // ------------------------------------------------------------------ secrets

  async cryptoKey() {
    if (!this._aes) {
      const raw = await crypto.subtle.digest("SHA-256", enc.encode(this.secret() + ":accounts"));
      this._aes = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
    }
    return this._aes;
  }

  secret() {
    const s = this.env.TRENDBOT_SECRET;
    if (!s || s.length < 16) throw new HttpError(500, "The server isn't fully set up (TRENDBOT_SECRET is missing).");
    return s;
  }

  async loadAccounts() {
    if (this.accounts) return this.accounts;
    const raw = (await this.ctx.storage.get("accounts")) || {}, out = {}, key = await this.cryptoKey();
    for (const [ex, modes] of Object.entries(raw)) for (const [mode, v] of Object.entries(modes)) {
      try {
        const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(v.iv) }, key, unb64(v.ct));
        (out[ex] ||= {})[mode] = JSON.parse(new TextDecoder().decode(pt));
      } catch { /* undecryptable (secret changed): treat as not connected */ }
    }
    this.accounts ||= out;
    return this.accounts;
  }

  async saveAccount(ex, mode, value) {
    const raw = (await this.ctx.storage.get("accounts")) || {};
    if (value) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.cryptoKey(), enc.encode(JSON.stringify(value)));
      (raw[ex] ||= {})[mode] = { iv: b64(iv), ct: b64(ct) };
      ((this.accounts ||= {})[ex] ||= {})[mode] = value;
    } else {
      if (raw[ex]) delete raw[ex][mode];
      if (this.accounts?.[ex]) delete this.accounts[ex][mode];
    }
    await this.ctx.storage.put("accounts", raw);
  }

  keysStatus() {
    const out = {};
    for (const ex of Object.keys(EXCHANGES))
      out[ex] = Object.fromEntries(["testnet", "live"].map(m => [m, this.accounts?.[ex]?.[m] ? "app" : null]));
    return out;
  }

  // ------------------------------------------------------------------ login

  async sign(value) {
    const key = await crypto.subtle.importKey("raw", enc.encode(this.secret()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return hex(await crypto.subtle.sign("HMAC", key, enc.encode(value)));
  }

  async hashPassword(password, saltHex) {
    const base = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
    const salt = Uint8Array.from(saltHex.match(/../g).map(h => parseInt(h, 16)));
    return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100_000 }, base, 256));
  }

  async authRecord() {
    if (this._auth === undefined) this._auth = (await this.ctx.storage.get("auth")) || null;
    return this._auth;
  }

  async token() {
    const rec = await this.authRecord();
    return rec ? this.sign(`login::hash:${rec.hash}`) : "";
  }

  async loggedIn(request) {
    const tok = await this.token();
    if (!tok) return false;
    const cookie = (request.headers.get("cookie") || "").split(/;\s*/).find(c => c.startsWith("tb_auth="));
    return !!cookie && safeEqual(cookie.slice(8), tok);
  }

  authResponse(token) {
    return json({ ok: true }, 200, { "set-cookie": `tb_auth=${token}; Max-Age=${30 * 86400}; Path=/; HttpOnly; SameSite=Strict; Secure` });
  }

  // ------------------------------------------------------------------ HTTP entry

  async fetch(request) {
    const url = new URL(request.url), path = url.pathname;
    try {
      await this.loadAccounts();
      if (path === "/internal/running") {
        await this.ctx.storage.put("cron_last", utcNowIso());
        return json([...(await this.loadBots()).values()].filter(b => b.running).map(b => b.id));
      }
      if (path === "/internal/tick") return json(await this.tickBot(url.searchParams.get("id")));
      if (!path.startsWith("/api/")) return json({ detail: "Not found." }, 404);

      const needsSetup = !(await this.authRecord());
      if (request.method !== "GET" && request.headers.get("x-trendbot") !== "1") throw new HttpError(403, "Missing app header.");
      if (!OPEN_PATHS.includes(path)) {
        if (needsSetup) throw new HttpError(401, "Create your password first.");
        if (!(await this.loggedIn(request))) throw new HttpError(401, "Login required.");
      }
      let body = {};
      if (request.method === "POST" || request.method === "PUT") {
        try { body = (await request.json()) || {}; } catch { body = {}; }
      }
      return await this.route(request, request.method, path, body, needsSetup);
    } catch (e) {
      if (e instanceof HttpError) return json({ detail: e.message }, e.status);
      if (e instanceof BadRequest || e instanceof MarketError || e instanceof ai.AIError || e instanceof StrategyError)
        return json({ detail: e.message }, 400);
      console.error("TrendBot error", e?.stack || e);
      return json({ detail: `Server error: ${e?.message || e}` }, 500);
    }
  }

  async route(request, method, path, body, needsSetup) {
    const seg = path.split("/").filter(Boolean).slice(1);  // drop "api"
    const is = (m, ...parts) => method === m && seg.length === parts.length && parts.every((p, i) => p === "*" || p === seg[i]);

    if (is("GET", "meta")) return json(await this.meta(request, needsSetup));
    if (is("POST", "login")) return this.login(body);
    if (is("POST", "login", "google")) throw new HttpError(404, "Google sign-in isn't set up on this server.");
    if (is("POST", "setup")) return this.setup(body, needsSetup);

    if (is("POST", "cron", "check")) return json({ ok: true, skipped: true, time: await this.ctx.storage.get("cron_last") });
    if (is("GET", "cron", "info")) return json({ url: null, builtin: true, last_run: (await this.ctx.storage.get("cron_last")) || null });

    if (is("GET", "bots")) return json([...(await this.loadBots()).values()].sort((a, b) => (a.created < b.created ? -1 : 1)).map(b => b.summary()));
    if (is("POST", "bots")) return json(await this.createBot(body));
    if (seg[0] === "bots" && seg.length >= 2) {
      const id = seg[1];
      if (is("GET", "bots", "*")) return json((await this.getBot(id)).detail());
      if (is("PUT", "bots", "*")) return json(await this.updateBot(id, body));
      if (is("DELETE", "bots", "*")) return json(await this.deleteBot(id));
      if (is("GET", "bots", "*", "chart")) return json(await (await this.getBot(id)).chart(subrequestBudget()));
      const actions = {
        start: bot => this.startBot(bot),
        stop: async bot => bot.stop(),
        buy: async bot => {
          const amount = Number(body.amount);
          if (!body.symbol || !(amount > 0) || amount > 1_000_000) throw new BadRequest("Pick a market and an amount.");
          await bot.buyNow(subrequestBudget(), body.symbol, amount);
        },
        hold: async bot => {
          const tp = Number(body.take_profit_pct ?? 0), atrs = Number(body.stop_atr ?? 6);
          if (!(tp >= 0 && tp <= 1000)) throw new BadRequest("take_profit_pct: 0 to 1000.");
          if (!(atrs >= 2 && atrs <= 12)) throw new BadRequest("stop_atr: 2 to 12.");
          await bot.setHold(subrequestBudget(), body.hold ?? true, tp, atrs);
        },
        close: async bot => bot.closeNow(subrequestBudget()),
      };
      if (method === "POST" && seg.length === 3 && actions[seg[2]]) {
        const bot = await this.getBot(id);
        return json(await this.withLock(id, async () => {
          try { await actions[seg[2]](bot); } finally { await this.saveBot(bot); }
          return bot.summary();
        }));
      }
    }

    if (seg[0] === "accounts" && seg.length === 3) {
      const [, ex, mode] = seg;
      if (!EXCHANGES[ex] || !["testnet", "live"].includes(mode)) throw new HttpError(404, "Unknown account.");
      if (method === "POST") return json(await this.connectAccount(ex, mode, body));
      if (method === "GET") {
        const keys = this.accounts?.[ex]?.[mode];
        if (!keys) throw new HttpError(404, "Not connected.");
        return json(await verifyAccount(mode, keys.api_key, keys.api_secret));
      }
      if (method === "DELETE") {
        await this.blockIfRunning(ex, mode);
        await this.saveAccount(ex, mode, null);
        return json({ ok: true });
      }
    }

    if (is("POST", "backtest")) return json(await this.runBacktest(body));
    if (is("POST", "scan")) return json(await this.scan(body));

    if (is("POST", "ai", "key")) {
      const key = String(body.api_key || "").trim();
      if (key.length < 20 || key.length > 300) throw new BadRequest("That doesn't look like an Anthropic API key.");
      await ai.checkKey(key);
      await this.saveAccount("anthropic", "live", { api_key: key, api_secret: "" });
      return json(this.aiStatus());
    }
    if (is("DELETE", "ai", "key")) {
      await this.saveAccount("anthropic", "live", null);
      return json(this.aiStatus());
    }
    if (is("POST", "ai", "analyze")) return json(await this.analyze(body));
    throw new HttpError(404, "Not found.");
  }

  aiStatus() { return { source: this.deps().aiKey() ? "app" : null, model: ai.AI_MODEL_TEXT }; }

  async meta(request, needsSetup) {
    return {
      exchanges: EXCHANGES, timeframes: Object.keys(TIMEFRAMES), modes: MODES, keys: this.keysStatus(), poll_seconds: 60,
      auth_required: true, backtest_only: false, cloud: true, google_client_id: null,
      password_login: !needsSetup, email_login: false, code_login: false, needs_setup: needsSetup,
      ai: this.aiStatus(), scan_symbols: SCAN_SYMBOLS, storage_setup_url: null,
      logged_in: !needsSetup && (await this.loggedIn(request)), defaults: defaultBotConfig(), host: "cloudflare",
    };
  }

  async login(body) {
    const rec = await this.authRecord(), password = String(body.password || "");
    if (!rec || password.length > 200 || !safeEqual(await this.hashPassword(password, rec.salt), rec.hash)) {
      await sleep(1500);  // slow down guessing
      throw new HttpError(401, "Wrong email or password.");
    }
    return this.authResponse(await this.token());
  }

  async setup(body, needsSetup) {
    if (!needsSetup) throw new HttpError(400, "A password already exists. Log in instead.");
    const code = this.env.TRENDBOT_SETUP_CODE || "";
    if (!code || !safeEqual(String(body.code || "").trim(), code)) {
      await sleep(1500);
      throw new HttpError(401, "That setup code isn't right.");
    }
    const password = String(body.password || "");
    if (password.length < 10 || password.length > 200) throw new BadRequest("Use a password of at least 10 characters.");
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    const rec = { salt, hash: await this.hashPassword(password, salt), created: Date.now() / 1000 };
    await this.ctx.storage.put("auth", rec);
    this._auth = rec;
    return this.authResponse(await this.token());
  }

  // ------------------------------------------------------------------ bots

  requireLiveConfirmation(body, previousMode) {
    if (body.mode === "live" && previousMode !== "live" && !body.confirm_live)
      throw new HttpError(400, "Switching to live trading must be confirmed.");
  }

  async createBot(body) {
    const cfg = botConfig(body);
    this.requireLiveConfirmation(body, null);
    const bots = await this.loadBots();
    const bot = new Bot({ id: hex(crypto.getRandomValues(new Uint8Array(4))), config: cfg }, this.deps());
    bot.log("Bot created.");
    bots.set(bot.id, bot);
    await this.saveBot(bot);
    return bot.summary();
  }

  async updateBot(id, body) {
    const bot = await this.getBot(id);
    const cfg = botConfig(body);
    this.requireLiveConfirmation(body, bot.config.mode);
    return this.withLock(id, async () => {
      if (bot.running) throw new MarketError("Stop the bot before changing its settings.");
      const held = bot.state.position ? bot.activeSymbol() : null;
      if (held && (cfg.exchange !== bot.config.exchange || cfg.mode !== bot.config.mode || !botSymbols(cfg).includes(held)))
        throw new MarketError("This bot holds a position. Close it before changing the exchange, mode or the market it holds.");
      bot.config = cfg;
      bot.chartCache = { t: 0, data: null };
      bot.log("Settings updated.");
      await this.saveBot(bot);
      return bot.summary();
    });
  }

  async startBot(bot) {
    if (bot.running) return;
    const cfg = bot.config;
    if (cfg.mode !== "paper") {
      for (const other of (await this.loadBots()).values()) {
        const oc = other.config, shared = botSymbols(oc).filter(s => botSymbols(cfg).includes(s));
        if (other !== bot && other.running && shared.length && oc.exchange === cfg.exchange && oc.mode === cfg.mode)
          throw new MarketError(`Bot '${oc.name}' already trades ${shared.sort().join(", ")} on this account. Two bots selling the same coins would interfere.`);
      }
    }
    await bot.start(subrequestBudget());
  }

  async deleteBot(id) {
    const bot = await this.getBot(id);
    return this.withLock(id, async () => {
      if (bot.running) throw new MarketError("Stop the bot before deleting it.");
      if (bot.state.position) throw new MarketError("This bot still holds a position. Close it first.");
      this.bots.delete(id);
      await this.ctx.storage.delete("bot:" + id);
      return { ok: true };
    });
  }

  /** One minute-by-minute check of one running bot (called by the cron trigger). */
  async tickBot(id) {
    const bot = (await this.loadBots()).get(id);
    if (!bot || !bot.running) return { ok: true, skipped: "not running" };
    const res = await this.withLock(id, async () => {
      await bot.checkOnce(subrequestBudget(44));
      await this.saveBot(bot);
      return { ok: true, id, error: bot.runtime.error };
    }, { wait: false });
    return res || { ok: true, skipped: "busy" };
  }

  async blockIfRunning(ex, mode) {
    const blocking = [...(await this.loadBots()).values()].filter(b => b.running && b.config.exchange === ex && b.config.mode === mode)
      .map(b => b.config.name);
    if (blocking.length) throw new HttpError(400, `Stop these bots first: ${blocking.join(", ")}.`);
  }

  async connectAccount(ex, mode, body) {
    await this.blockIfRunning(ex, mode);
    const key = String(body.api_key || "").trim(), secret = String(body.api_secret || "").trim();
    if (key.length < 8 || key.length > 200 || secret.length < 8 || secret.length > 300)
      throw new BadRequest("Paste both the API key and the secret.");
    const result = await verifyAccount(mode, key, secret);
    await this.saveAccount(ex, mode, { api_key: key, api_secret: secret });
    return result;
  }

  // ------------------------------------------------------------------ backtests and scans

  async historyFor(market, symbol, tf, sinceMs) {
    const key = `${symbol}|${tf}|${Math.floor(sinceMs / 3_600_000)}`, hit = this.history.get(key);
    if (hit && Date.now() - hit.t < 600_000) return hit.c;
    await market.validate(symbol, 1e9);
    const c = await market.fetchHistory(symbol, tf, sinceMs);
    this.history.set(key, { t: Date.now(), c });
    while (this.history.size > 40) this.history.delete(this.history.keys().next().value);
    return c;
  }

  async simulate(f, symbol, days, market) {
    const p = makeParams(f), tfS = TIMEFRAMES[f.timeframe];
    const warmDays = warmupBars(p) * tfS / 86400 + 2, now = Date.now(), startMs = now - days * 86_400_000;
    const candles = await this.historyFor(market, symbol, f.timeframe, Math.trunc(startMs - warmDays * 86_400_000));
    const closed = candles.filter(c => c[0] + tfS * 1000 <= now);
    const result = backtest(closed, p, f.trade_size, EXCHANGES[f.exchange].fee, f.daily_loss_cap, startMs);
    return { result, closed, p };
  }

  async runBacktest(body) {
    const f = backtestIn(body);
    const { result } = await this.simulate(f, f.symbol, f.days, new Bybit("paper", null, subrequestBudget()));
    return { ...result, fee_rate: EXCHANGES[f.exchange].fee, request: f };
  }

  async scan(body) {
    const f = scanIn(body), market = new Bybit("paper", null, subrequestBudget());
    const rows = [];
    for (const symbol of f.symbols) {
      try {
        const { result: rr, closed, p } = await this.simulate(f, symbol, f.days, market);
        const ind = compute(closed, p), last = closed.length - 1;
        let fresh = false;
        for (let i = Math.max(1, last - 2); i <= last; i++) fresh ||= entrySignal(ind, i);
        const dd = rr.strategy_max_dd_pct;
        rows.push({ symbol, ok: true, strategy_return_pct: rr.strategy_return_pct, hold_return_pct: rr.hold_return_pct,
          strategy_max_dd_pct: dd, hold_max_dd_pct: rr.hold_max_dd_pct, trades_count: rr.trades_count, win_rate_pct: rr.win_rate_pct,
          time_in_market_pct: rr.time_in_market_pct, total_pnl: rr.total_pnl, open_position: rr.open_position !== null,
          trend: ind.fast[last] > ind.slow[last] ? "up" : "down", fresh_signal: fresh, last_price: closed[last][4],
          score: rr.strategy_return_pct / Math.max(5, Math.abs(dd)) });
      } catch (e) {
        rows.push({ symbol, ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    rows.sort((a, b) => (a.ok === b.ok ? (b.score || 0) - (a.score || 0) : a.ok ? -1 : 1));
    return { request: f, rows, fee_rate: EXCHANGES[f.exchange].fee };
  }

  async analyze(body) {
    const kind = String(body.kind || "");
    let data;
    if (kind === "bot") {
      if (!body.bot_id) throw new BadRequest("Missing bot.");
      const d = (await this.getBot(String(body.bot_id))).detail();
      d.trades = d.trades.slice(0, 30);
      d.log = d.log.slice(0, 30);
      data = d;
    } else {
      data = { ...(body.data || {}) };
      if (kind === "backtest") { delete data.curve; data.trades = (data.trades || []).slice(-80); }
      if (kind === "scan") data.rows = (data.rows || []).slice(0, 25);
      if (JSON.stringify(data).length > 60_000) throw new BadRequest("That's too much data to send to the AI.");
    }
    return { text: await ai.analyze(this.deps().aiKey(), kind, data, this.turn++) };
  }
}
