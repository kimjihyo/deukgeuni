// HTTP routes on Web-standard Request/Response, so the same code runs on Cloudflare Workers and on Node
// (src/worker.ts and src/node.ts are thin entry points around this).
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ensureIndexes, exportOwner, exportZip } from "./accounts.js";
import type { Db, MongoClient } from "./db.js";
import { CORS, OAuthProvider } from "./oauth.js";
import { buildServer, type Config } from "./server.js";

export interface App {
  fetch(req: Request, info?: { ip?: string | null }): Promise<Response>;
  provider: OAuthProvider;
}

const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function createApp(cfg: Config, db: Db, client?: MongoClient): App {
  const publicUrl = cfg.publicUrl.replace(/\/+$/, "");
  const mcpPath = cfg.mcpPath ?? "/mcp";
  const provider = new OAuthProvider(db, publicUrl, publicUrl + mcpPath, cfg.allowSignup ?? true);
  const publicHost = new URL(publicUrl).hostname;
  const json = (body: unknown, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", ...CORS, ...extra } });

  // DNS rebinding protection (the Python server used the SDK's TransportSecuritySettings the same way)
  const hostOk = (req: Request) => {
    const host = (req.headers.get("host") || new URL(req.url).host).replace(/:\d+$/, "");
    if (host !== publicHost && !LOCAL.has(host)) return false;
    const origin = req.headers.get("origin");
    if (!origin) return true;
    try {
      const o = new URL(origin);
      return o.origin === new URL(publicUrl).origin || LOCAL.has(o.hostname);
    } catch {
      return false;
    }
  };

  async function mcp(req: Request): Promise<Response> {
    if (!hostOk(req)) return new Response("Invalid Host or Origin header", { status: 421 });
    const auth = await provider.authenticate(req);
    if (auth instanceof Response) return auth;
    const server = buildServer(cfg, db, client, auth.subject);
    // Stateless: a new server and transport per request, JSON responses. Nothing has to survive between requests,
    // which is what serverless hosts (Workers, Cloud Run) need.
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      const res = await transport.handleRequest(req, {
        authInfo: { token: auth.token, clientId: auth.clientId, scopes: auth.scopes, expiresAt: auth.expiresAt, extra: { subject: auth.subject } },
      });
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
      const body = await res.arrayBuffer();  // read it all before closing the transport
      return new Response(body.byteLength ? body : null, { status: res.status, headers });
    } finally {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  }

  async function exportRoute(url: URL): Promise<Response> {
    const uid = await exportOwner(db, url.searchParams.get("t") || "");
    if (!uid) return new Response("링크가 만료됐어요. 득근이에게 다시 요청해 주세요.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    const data = await exportZip(db, uid);
    return new Response(data as unknown as BodyInit, { headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="deukgeuni-data.zip"',
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }

  async function route(req: Request, ip: string | null): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname.replace(/\/+$/, "") || "/";
    const m = req.method;
    if (m === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (p === mcpPath) return mcp(req);
    if (p === "/healthz" && m === "GET") return new Response("ok", { headers: { "Content-Type": "text/plain" } });
    if (p === "/.well-known/oauth-authorization-server" && m === "GET") return json(provider.authServerMetadata());
    if ((p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource" + mcpPath) && m === "GET")
      return json(provider.resourceMetadata());
    await ensureIndexes(db);
    if (p === "/register" && m === "POST") return provider.register(req);
    if (p === "/authorize" && (m === "GET" || m === "POST")) return provider.authorize(req);
    if (p === "/token" && m === "POST") return provider.token(req);
    if (p === "/revoke" && m === "POST") return provider.revoke(req);
    if (p === "/login" && (m === "GET" || m === "POST")) return provider.login(req, ip);
    if (p === "/export" && m === "GET") return exportRoute(url);
    return new Response("Not Found", { status: 404 });
  }

  return {
    provider,
    async fetch(req, info) {
      try {
        return await route(req, info?.ip ?? null);
      } catch (e) {
        console.error("deukgeuni:", e);
        return new Response("Internal Server Error", { status: 500 });
      }
    },
  };
}
