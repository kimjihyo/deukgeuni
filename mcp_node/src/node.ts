// Node entry (EC2, Cloud Run, Fly.io, local):  node dist/node.js serve
// Same environment variables as the Python server, plus PORT (Cloud Run/Fly) or MCP_LISTEN_HOST/MCP_LISTEN_PORT.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { MongoClient } from "mongodb";
import { createApp, type App } from "./app.js";
import type { Db, MongoClient as Client } from "./db.js";
import { configFrom } from "./env.js";

export async function toRequest(req: IncomingMessage): Promise<Request> {
  const url = `http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v !== undefined) headers.set(k, v);
  }
  let body: Buffer | undefined;
  if (req.method !== "GET" && req.method !== "HEAD") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    body = Buffer.concat(chunks);
  }
  return new Request(url, { method: req.method, headers, body: body as unknown as BodyInit | undefined });
}

export async function send(res: ServerResponse, r: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  r.headers.forEach((v, k) => {
    if (k === "set-cookie") headers[k] = [...((headers[k] as string[]) ?? []), v];
    else headers[k] = v;
  });
  res.writeHead(r.status, headers);
  res.end(Buffer.from(await r.arrayBuffer()));
}

/** Client IP: the socket's, or X-Forwarded-For when a proxy on this machine (Caddy) or a platform proxy sent it. */
export function clientIp(req: IncomingMessage, trustProxy: boolean): string | null {
  const sock = req.socket.remoteAddress ?? null;
  const fwd = (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim();
  const local = sock === "127.0.0.1" || sock === "::1" || sock === "::ffff:127.0.0.1";
  return fwd && (local || trustProxy) ? fwd : sock;
}

export function listen(app: App, host: string, port: number, trustProxy = false) {
  const server = createServer(async (req, res) => {
    try {
      await send(res, await app.fetch(await toRequest(req), { ip: clientIp(req, trustProxy) }));
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  return new Promise<typeof server>((resolve) => server.listen(port, host, () => resolve(server)));
}

async function main() {
  const cfg = configFrom(process.env);
  const client = new MongoClient(cfg.mongoUri, { appName: "deukgeuni-mcp" });
  await client.connect();
  const app = createApp(cfg, client.db(cfg.mongoDb) as unknown as Db, client as unknown as Client);
  const port = Number(process.env.PORT || process.env.MCP_LISTEN_PORT || 8081);
  const host = process.env.PORT ? "0.0.0.0" : process.env.MCP_LISTEN_HOST || "127.0.0.1";
  await listen(app, host, port, !!process.env.PORT);
  console.log(`득근이 MCP: http://${host}:${port}${cfg.mcpPath}`);
}

if (process.argv[2] === "serve") main().catch((e) => { console.error(e); process.exit(1); });
