// TrendBot on Cloudflare Workers (free plan).
// - The website (built React app in ../web, bundled by build-static.mjs) is served from memory.
// - /api/* goes to one Durable Object pinned to Western Europe, which holds all bots, keys and the login.
// - A cron trigger fires every minute; each running bot gets its own check (and its own request budget).
export { TrendBotDO } from "./do.js";
import STATIC from "./static.gen.js";

const bodies = new Map();
function staticFile(path) {
  const f = STATIC[path];
  if (!f) return null;
  if (!bodies.has(path)) bodies.set(path, f.text ?? Uint8Array.from(atob(f.b64), c => c.charCodeAt(0)));
  // Hashed build files never change; everything else is re-checked so updates show up at once.
  const cache = path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
  return new Response(bodies.get(path), { headers: { "content-type": f.type, "cache-control": cache,
    "x-content-type-options": "nosniff", "referrer-policy": "same-origin" } });
}

const brain = env => env.TRENDBOT.get(env.TRENDBOT.idFromName("main"), { locationHint: "weur" });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      const res = await brain(env).fetch(request);
      const out = new Response(res.body, res);
      out.headers.set("x-content-type-options", "nosniff");
      out.headers.set("referrer-policy", "same-origin");
      return out;
    }
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    const path = url.pathname === "/" ? "/index.html" : url.pathname;
    return staticFile(path) || (/\.[a-z0-9]+$/i.test(path) ? new Response("Not found", { status: 404 }) : staticFile("/index.html"));
  },

  async scheduled(event, env, ctx) {
    const stub = brain(env);
    const ids = await (await stub.fetch("https://do/internal/running")).json();
    await Promise.allSettled(ids.map(id =>
      brain(env).fetch(`https://do/internal/tick?id=${encodeURIComponent(id)}`).then(r => r.text())));
  },
};
