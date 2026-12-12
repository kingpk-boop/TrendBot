# TrendBot on Cloudflare (free plan)

The website and the bots run as one Cloudflare Worker: https://trendbot.oopoku166.workers.dev

- `src/index.js`: serves the website and passes `/api/*` to the Durable Object. A cron trigger fires every minute.
- `src/do.js`: one Durable Object, pinned to Western Europe (Bybit blocks some US locations). It holds the login,
  the encrypted exchange and Anthropic keys, and every bot. It runs each bot's minute-by-minute check.
- `src/engine.js`, `strategy.js`, `bybit.js`, `ai.js`, `validate.js`: JavaScript ports of the matching `app/*.py` files.
  `strategy.js` gives the same backtest results as `app/strategy.py`.

Only Bybit is supported here, because Binance refuses Cloudflare's servers. Paper mode needs no account.

## Deploy

```sh
cd frontend && npm ci && npm run build     # builds ../web
cd ../worker && node build-static.mjs        # bundles ../web into src/static.gen.js
npx wrangler deploy
```

Secrets are set once and are never stored in the repository:

```sh
npx wrangler secret put TRENDBOT_SECRET       # long random string; encrypts keys and signs logins
npx wrangler secret put TRENDBOT_SETUP_CODE   # one-time code to create the first password
```

Changing `TRENDBOT_SECRET` logs everyone out, and connected keys must be connected again.
