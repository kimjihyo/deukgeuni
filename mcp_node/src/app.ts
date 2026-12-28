// HTTP routes on Web-standard Request/Response, so the same code runs on Cloudflare Workers and on Node
// (src/worker.ts and src/node.ts are thin entry points around this).
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { consumeImport, ensureIndexes, exportOwner, exportZip, importOwner } from "./accounts.js";
import type { Db, MongoClient } from "./db.js";
import { importInto, readDataFolder } from "./importer.js";
import { CORS, OAuthProvider } from "./oauth.js";
import { buildServer, type Config } from "./server.js";
import { unzip } from "./unzip.js";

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

  const page = (body: string, status = 200) => new Response(IMPORT_PAGE.replace("{body}", body), { status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" } });
  const expired = () => page("<h1>링크가 만료됐어요</h1><p>득근이에게 \"예전 기록 가져오기 링크 줘\"라고 다시 요청해 주세요.</p>", 404);
  const form = (token: string, error = "") => `<h1>예전 기록 가져오기</h1>
<p>데이터 폴더(sets.csv, sessions.csv, exercises.csv, profile.md 등이 든 폴더)를 zip으로 올려 주세요.
GitHub 저장소라면 Code → Download ZIP으로 받은 파일을 그대로 올리면 돼요.</p>
<form method="post" action="/import" enctype="multipart/form-data"><input type="hidden" name="t" value="${esc(token)}">
<input type="file" name="file" accept=".zip,application/zip" required>
<label><input type="checkbox" name="overwrite" value="1"> 기존 기록 덮어쓰기</label>
<button type="submit">가져오기</button></form>${error ? `<p class="err">${esc(error)}</p>` : ""}
<p class="fine">이 계정의 운동 기록을 올린 파일 내용으로 바꾸고, 같은 이름의 문서(profile.md, status.md 등)를 덮어써요. 링크는 한 번만 쓸 수 있어요.</p>`;

  async function importRoute(req: Request, url: URL): Promise<Response> {
    if (req.method === "GET") {
      const token = url.searchParams.get("t") || "";
      return (await importOwner(db, token)) ? page(form(token)) : expired();
    }
    if (Number(req.headers.get("content-length") || 0) > MAX_UPLOAD) return page("<h1>파일이 너무 커요</h1><p>20MB 이하로 올려 주세요.</p>", 413);
    let fd: FormData;
    try {
      fd = await req.formData();
    } catch {
      return page("<h1>업로드를 읽을 수 없어요</h1><p>다시 시도해 주세요.</p>", 400);
    }
    const token = String(fd.get("t") || "");
    const uid = await importOwner(db, token);
    if (!uid) return expired();
    const file = fd.get("file");
    if (!file || typeof file === "string") return page(form(token, "zip 파일을 골라 주세요."), 400);
    if (file.size > MAX_UPLOAD) return page(form(token, "20MB 이하로 올려 주세요."), 413);
    try {
      const data = readDataFolder(await unzip(new Uint8Array(await file.arrayBuffer())));
      const r = await importInto(db, uid, data, fd.get("overwrite") === "1", client);
      await consumeImport(db, token);
      const c = r.counts;
      return page(`<h1>가져왔어요</h1><p>세션 ${c.sessions}개, 세트 ${c.sets}개, 운동 ${c.exercises}종, 계획 ${c.plan_items}개, 통증 기록 ${c.pains}개, `
        + `문서 ${r.docs.length}개(${esc(r.docs.join(", "))}).</p><p>이제 이 창을 닫고 득근이와 대화를 이어가면 돼요.</p>`);
    } catch (e) {
      if (e instanceof Error && !(e instanceof TypeError)) return page(form(token, e.message), 400);
      throw e;
    }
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
    if (p === "/import" && (m === "GET" || m === "POST")) return importRoute(req, url);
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

const MAX_UPLOAD = 20 * 1024 * 1024;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const IMPORT_PAGE = `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>득근이 기록 가져오기</title>
<style>
:root{--bg:#f6f5f2;--fg:#1d1d1b;--muted:#6b6a65;--card:#fff;--line:#dedbd3;--accent:#1f6f50}
@media (prefers-color-scheme:dark){:root{--bg:#151514;--fg:#ecebe6;--muted:#a19f97;--card:#1f1f1d;--line:#34332f;--accent:#5fbf95}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}
main{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px;margin:16px;max-width:420px;width:100%;box-sizing:border-box}
h1{font-size:1.25rem;margin:0 0 8px} p{color:var(--muted);margin:0 0 16px;font-size:.95rem}
input[type=file]{width:100%;margin:4px 0 12px} label{display:block;font-size:.95rem;margin-bottom:4px}
button{margin-top:14px;width:100%;padding:12px;border:0;border-radius:10px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
.err{color:#c0392b;margin:12px 0 0;font-size:.9rem;white-space:pre-wrap} .fine{font-size:.8rem;margin:18px 0 0}
</style></head><body><main>{body}</main></body></html>`;
