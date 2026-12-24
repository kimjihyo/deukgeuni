// Cloudflare Workers entry. Secrets/vars: WL_MONGO_URI (secret), WL_MONGO_DB, TIMEZONE, SIGNUP_MODE, MCP_PATH, and
// PUBLIC_URL (optional: without it the Worker uses the https address the request came to, e.g. its workers.dev address).
// A Worker may not reuse a socket across requests, so each request opens its own MongoDB connection
// (Smart Placement in wrangler.toml runs the Worker near the database to keep that cheap).
import { MongoClient } from "mongodb";
import { createApp } from "./app.js";
import type { Db, MongoClient as Client } from "./db.js";
import { configFrom, type Env } from "./env.js";
import { MongoBackend } from "./store.js";

MongoBackend.localLock = false;

interface Ctx { waitUntil(p: Promise<unknown>): void }

export default {
  async fetch(req: Request, env: Env, ctx: Ctx): Promise<Response> {
    const origin = new URL(req.url).origin;
    let cfg;
    try {
      cfg = configFrom(env, origin.startsWith("https://") || origin.startsWith("http://127.0.0.1") || origin.startsWith("http://localhost") ? origin : undefined);
    } catch (e) {
      return new Response(`설정이 필요해요: ${(e as Error).message}`, { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    const client = new MongoClient(cfg.mongoUri, { appName: "deukgeuni-mcp-worker", maxPoolSize: 1, minPoolSize: 0, serverSelectionTimeoutMS: 5000 });
    try {
      const db = client.db(cfg.mongoDb) as unknown as Db;
      const app = createApp(cfg, db, client as unknown as Client);
      return await app.fetch(req, { ip: req.headers.get("cf-connecting-ip") });
    } finally {
      ctx.waitUntil(client.close());
    }
  },
};
