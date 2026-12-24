// OAuth 2.1 authorization server for the 득근이 MCP server, stored in MongoDB (port of mcp_server/oauth.py plus the
// endpoints the Python MCP SDK provided: metadata, /register, /authorize, /token, /revoke, and the login page).
// Collections and fields are the same as the Python server's, so clients and tokens issued by either keep working.
import { b64url, createWeb, issueLinkCode, nowSec, randomBytes, redeemLinkCode, sha256B64url, sha256Hex, SignupLimited, tokenUrlsafe } from "./accounts.js";
import type { Db, Doc } from "./db.js";

export const ACCESS_TTL = 60 * 60;
export const REFRESH_TTL = 60 * 60 * 24 * 60;
const CODE_TTL = 5 * 60;
const PENDING_TTL = 15 * 60;
export const SCOPE = "deukgeuni";

export interface AuthInfo { token: string; clientId: string; scopes: string[]; subject: string; expiresAt?: number }

class OAuthError extends Error {
  constructor(public error: string, public description: string, public status = 400) { super(description); }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

export const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id" };

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");

function uuid4(): string {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function withQuery(uri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) u.searchParams.append(k, v);
  return u.toString();
}

export class OAuthProvider {
  issuer: string;

  constructor(public db: Db, issuerUrl: string, public resourceUrl: string, public allowSignup = true) {
    this.issuer = issuerUrl.replace(/\/+$/, "");
  }

  private get clients() { return this.db.collection("oauth_clients"); }
  private get pending() { return this.db.collection("oauth_pending"); }
  private get codes() { return this.db.collection("oauth_codes"); }
  private get tokens() { return this.db.collection("oauth_tokens"); }

  // ---------------------------------------------------------------- metadata
  authServerMetadata() {
    const i = this.issuer;
    return {
      issuer: i, authorization_endpoint: `${i}/authorize`, token_endpoint: `${i}/token`, registration_endpoint: `${i}/register`,
      revocation_endpoint: `${i}/revoke`, scopes_supported: [SCOPE], response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
      revocation_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
      code_challenge_methods_supported: ["S256"],
    };
  }

  resourceMetadata() {
    return { resource: this.resourceUrl, authorization_servers: [this.issuer], scopes_supported: [SCOPE], bearer_methods_supported: ["header"] };
  }

  resourceMetadataUrl(): string {
    return `${this.issuer}/.well-known/oauth-protected-resource${new URL(this.resourceUrl).pathname}`;
  }

  // ---------------------------------------------------------------- bearer check for /mcp
  async loadAccessToken(token: string): Promise<AuthInfo | null> {
    const d = await this.tokens.findOne({ hash: await sha256Hex(token), kind: { $in: ["access", "personal"] } });
    if (!d || (d.expires_at && d.expires_at < nowSec())) return null;
    return { token, clientId: d.client_id, scopes: d.scopes, subject: d.subject, expiresAt: d.expires_at ?? undefined };
  }

  async authenticate(req: Request): Promise<AuthInfo | Response> {
    const h = req.headers.get("authorization") || "";
    const m = /^Bearer\s+(.+)$/i.exec(h);
    const tok = m ? await this.loadAccessToken(m[1].trim()) : null;
    const meta = this.resourceMetadataUrl();
    if (!tok) {
      return json({ error: "invalid_token", error_description: "Authentication required" }, 401, { ...CORS,
        "WWW-Authenticate": `Bearer error="invalid_token", error_description="Authentication required", resource_metadata="${meta}"` });
    }
    if (!tok.scopes.includes(SCOPE)) {
      return json({ error: "insufficient_scope", error_description: `Required scope: ${SCOPE}` }, 403, { ...CORS,
        "WWW-Authenticate": `Bearer error="insufficient_scope", error_description="Required scope: ${SCOPE}", resource_metadata="${meta}"` });
    }
    return tok;
  }

  // ---------------------------------------------------------------- /register (Dynamic Client Registration)
  async register(req: Request): Promise<Response> {
    let body: Doc;
    try {
      body = await req.json() as Doc;
      if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error();
    } catch {
      return json({ error: "invalid_client_metadata", error_description: "request body must be a JSON object" }, 400, CORS);
    }
    const bad = (d: string) => json({ error: "invalid_client_metadata", error_description: d }, 400, CORS);
    const redirects = body.redirect_uris;
    if (!Array.isArray(redirects) || !redirects.length || redirects.some((u) => typeof u !== "string" || !URL.canParse(u)))
      return bad("redirect_uris must be a non-empty list of URLs");
    const method = body.token_endpoint_auth_method ?? "client_secret_post";
    if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) return bad(`unsupported token_endpoint_auth_method: ${method}`);
    const grants: string[] = body.grant_types ?? ["authorization_code", "refresh_token"];
    if (!Array.isArray(grants) || !grants.includes("authorization_code") || grants.some((x) => !["authorization_code", "refresh_token"].includes(x)))
      return bad("grant_types must include authorization_code (and may include refresh_token)");
    const responses: string[] = body.response_types ?? ["code"];
    if (!Array.isArray(responses) || !responses.includes("code")) return bad("response_types must include code");
    const scope: string = body.scope ?? SCOPE;
    if (scope.split(" ").some((s) => s && s !== SCOPE)) return bad(`Requested scopes are not valid: ${scope}`);
    const issued = Math.floor(nowSec());
    const info: Doc = {
      redirect_uris: redirects, token_endpoint_auth_method: method, grant_types: grants, response_types: responses, scope,
      client_id: uuid4(), client_id_issued_at: issued,
    };
    for (const k of ["client_name", "client_uri", "logo_uri", "contacts", "tos_uri", "policy_uri", "software_id", "software_version"])
      if (body[k] !== undefined && body[k] !== null) info[k] = body[k];
    if (method !== "none") {
      info.client_secret = [...randomBytes(32)].map((b) => b.toString(16).padStart(2, "0")).join("");
      info.client_secret_expires_at = 0;
    }
    await this.clients.updateOne({ client_id: info.client_id }, { $set: { info, created: nowSec() } }, { upsert: true });
    return json(info, 201, CORS);
  }

  private async getClient(clientId: string): Promise<Doc | null> {
    const d = await this.clients.findOne({ client_id: clientId }, { projection: { _id: 0 } });
    return d ? d.info : null;
  }

  // ---------------------------------------------------------------- /authorize → our login page
  async authorize(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p: Record<string, string> = {};
    if (req.method === "POST") for (const [k, v] of new URLSearchParams(await req.text())) p[k] = v;
    else for (const [k, v] of url.searchParams) p[k] = v;
    const fail = (d: string) => json({ error: "invalid_request", error_description: d }, 400);
    if (!p.client_id) return fail("client_id is required");
    const client = await this.getClient(p.client_id);
    if (!client) return fail(`Client ID '${p.client_id}' not found`);
    let redirect = p.redirect_uri;
    const explicit = !!redirect;
    if (redirect) {
      if (!client.redirect_uris.includes(redirect)) return fail(`Redirect URI '${redirect}' not registered for client`);
    } else if (client.redirect_uris.length === 1) redirect = client.redirect_uris[0];
    else return fail("redirect_uri must be specified when client has multiple registered URIs");
    const back = (error: string, d: string) => new Response(null, { status: 302,
      headers: { Location: withQuery(redirect, { error, error_description: d, state: p.state }), "Cache-Control": "no-store" } });
    if (p.response_type !== "code") return back("unsupported_response_type", "response_type must be 'code'");
    if (!p.code_challenge) return back("invalid_request", "code_challenge is required");
    if ((p.code_challenge_method ?? "S256") !== "S256") return back("invalid_request", "code_challenge_method must be S256");
    const allowed = String(client.scope ?? SCOPE).split(" ").filter(Boolean);
    const scopes = p.scope ? p.scope.split(" ").filter(Boolean) : allowed;
    if (scopes.some((s) => !allowed.includes(s))) return back("invalid_scope", `Client was not registered with scope ${scopes.find((s) => !allowed.includes(s))}`);
    const reqId = tokenUrlsafe(24);
    await this.pending.insertOne({ req: reqId, client_id: client.client_id, client_name: client.client_name || client.client_id,
      params: { state: p.state ?? null, scopes, code_challenge: p.code_challenge, redirect_uri: redirect,
        redirect_uri_provided_explicitly: explicit, resource: p.resource ?? null },
      expires_at: nowSec() + PENDING_TTL });
    return new Response(null, { status: 302, headers: { Location: `${this.issuer}/login?req=${reqId}`, "Cache-Control": "no-store" } });
  }

  // ---------------------------------------------------------------- the login page (the one human step)
  private async finish(p: Doc, user: string): Promise<string> {
    await this.pending.deleteOne({ req: p.req });
    const params = p.params;
    const code = tokenUrlsafe(32);
    await this.codes.insertOne({ hash: await sha256Hex(code), client_id: p.client_id, subject: user,
      scopes: params.scopes?.length ? params.scopes : [SCOPE], expires_at: nowSec() + CODE_TTL,
      code_challenge: params.code_challenge, redirect_uri: String(params.redirect_uri),
      redirect_uri_provided_explicitly: params.redirect_uri_provided_explicitly, resource: params.resource || this.resourceUrl });
    return withQuery(String(params.redirect_uri), { code, state: params.state });
  }

  async completeSignup(reqId: string, ip: string | null): Promise<string> {
    const p = await this.pending.findOne({ req: reqId });
    if (!p || p.expires_at < nowSec()) throw new OAuthError("access_denied", "로그인 요청이 만료됨. 앱에서 다시 연결해 주세요.");
    if (!this.allowSignup) throw new OAuthError("access_denied", "지금은 새 계정을 만들 수 없어요. 연결 코드로 로그인해 주세요.");
    let user: string;
    try {
      user = await createWeb(this.db, ip);
    } catch (e) {
      if (e instanceof SignupLimited) throw new OAuthError("access_denied", e.message);
      throw e;
    }
    return this.finish(p, user);
  }

  async completeLogin(reqId: string, linkCode: string): Promise<string> {
    const p = await this.pending.findOne({ req: reqId });
    if (!p || p.expires_at < nowSec()) throw new OAuthError("access_denied", "로그인 요청이 만료됨. 앱에서 다시 연결해 주세요.");
    const user = await redeemLinkCode(this.db, linkCode);
    if (!user) {
      const fails = (p.fails ?? 0) + 1;
      if (fails >= 5) {  // brute-force guard: the login request dies after 5 wrong codes
        await this.pending.deleteOne({ req: reqId });
        throw new OAuthError("access_denied", "코드를 5번 틀려서 이 연결 요청은 닫혔어요. 앱에서 다시 연결해 주세요.");
      }
      await this.pending.updateOne({ req: reqId }, { $set: { fails } });
      throw new OAuthError("access_denied", `연결 코드가 맞지 않거나 만료됨 (${fails}/5)`);
    }
    return this.finish(p, user);
  }

  private page(p: Doc, reqId: string, error = "", status = 200): Response {
    const signup = this.allowSignup ? SIGNUP.replace(/\{req\}/g, () => esc(reqId)) : "";
    const vals: Record<string, string> = { client: esc(String(p.client_name)), signup, req: esc(reqId),
      error: error ? `<p class="err">${esc(error)}</p>` : "" };
    const html = PAGE.replace(/\{(client|signup|req|error)\}/g, (_, k: string) => vals[k]);
    return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  async login(req: Request, ip: string | null): Promise<Response> {
    const html = (body: string, status: number) => new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
    if (req.method === "GET") {
      const reqId = new URL(req.url).searchParams.get("req") || "";
      const p = await this.pending.findOne({ req: reqId });
      if (!p) return html("<p>로그인 요청이 없거나 만료됐어요. 앱에서 다시 연결해 주세요.</p>", 400);
      return this.page(p, reqId);
    }
    const form = new URLSearchParams(await req.text());
    const reqId = form.get("req") || "";
    try {
      const to = form.get("action") === "signup" ? await this.completeSignup(reqId, ip) : await this.completeLogin(reqId, form.get("code") || "");
      return new Response(null, { status: 302, headers: { Location: to } });
    } catch (e) {
      if (!(e instanceof OAuthError)) throw e;
      const p = await this.pending.findOne({ req: reqId });
      if (!p) return html(`<p>${esc(e.description)}</p>`, 400);
      return this.page(p, reqId, e.description, 400);
    }
  }

  // ---------------------------------------------------------------- /token and /revoke
  private async clientFrom(req: Request, form: URLSearchParams): Promise<Doc> {
    let id = form.get("client_id"), secret = form.get("client_secret");
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.get("authorization") || "");
    if (basic) {
      try {
        const [u, s] = atob(basic[1]).split(":");
        id = decodeURIComponent(u);
        secret = decodeURIComponent(s ?? "");
      } catch {
        throw new OAuthError("invalid_client", "Invalid Basic authentication header", 401);
      }
    }
    if (!id) throw new OAuthError("invalid_client", "Missing client_id", 401);
    const client = await this.getClient(id);
    if (!client) throw new OAuthError("invalid_client", "Invalid client_id", 401);
    if (client.client_secret) {
      if (!secret || secret !== client.client_secret) throw new OAuthError("invalid_client", "Invalid client_secret", 401);
      if (client.client_secret_expires_at && client.client_secret_expires_at < nowSec()) throw new OAuthError("invalid_client", "Client secret has expired", 401);
    }
    return client;
  }

  private async issue(clientId: string, subject: string, scopes: string[], resource: string | null): Promise<Doc> {
    const access = tokenUrlsafe(32), refresh = tokenUrlsafe(32);
    const now = nowSec();
    const base = { client_id: clientId, subject, scopes, resource: resource || this.resourceUrl };
    await this.tokens.insertMany([
      { ...base, hash: await sha256Hex(access), kind: "access", expires_at: Math.trunc(now + ACCESS_TTL), created: now },
      { ...base, hash: await sha256Hex(refresh), kind: "refresh", expires_at: Math.trunc(now + REFRESH_TTL), created: now },
    ]);
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, scope: scopes.join(" "), refresh_token: refresh };
  }

  async token(req: Request): Promise<Response> {
    const noStore = { ...CORS, "Cache-Control": "no-store", Pragma: "no-cache" };
    try {
      const form = new URLSearchParams(await req.text());
      const client = await this.clientFrom(req, form);
      const grant = form.get("grant_type") || "";
      if (!(client.grant_types ?? ["authorization_code", "refresh_token"]).includes(grant))
        throw new OAuthError("unsupported_grant_type", `Unsupported grant type (supported grant types are ${(client.grant_types ?? []).join(", ")})`);
      if (grant === "authorization_code") {
        const code = form.get("code") || "";
        const d = await this.codes.findOne({ hash: await sha256Hex(code), client_id: client.client_id });
        if (!d || d.expires_at < nowSec()) throw new OAuthError("invalid_grant", "authorization code does not exist");
        if (d.redirect_uri_provided_explicitly && form.get("redirect_uri") !== d.redirect_uri)
          throw new OAuthError("invalid_request", "redirect_uri did not match the one used when creating auth code");
        if ((await sha256B64url(form.get("code_verifier") || "")) !== d.code_challenge) throw new OAuthError("invalid_grant", "incorrect code_verifier");
        if ((await this.codes.deleteOne({ hash: d.hash })).deletedCount !== 1) throw new OAuthError("invalid_grant", "authorization code already used");
        return json(await this.issue(client.client_id, d.subject, d.scopes, d.resource ?? null), 200, noStore);
      }
      const refresh = form.get("refresh_token") || "";
      const hash = await sha256Hex(refresh);
      const d = await this.tokens.findOne({ hash, kind: "refresh", client_id: client.client_id });
      if (!d || d.expires_at < nowSec()) throw new OAuthError("invalid_grant", "refresh token does not exist");
      const asked = form.get("scope") ? form.get("scope")!.split(" ").filter(Boolean) : null;
      if (asked && asked.some((s) => !d.scopes.includes(s))) throw new OAuthError("invalid_scope", "cannot request scope not provided by refresh token");
      if ((await this.tokens.deleteOne({ hash, kind: "refresh" })).deletedCount !== 1) throw new OAuthError("invalid_grant", "refresh token already used");
      return json(await this.issue(client.client_id, d.subject, asked || d.scopes, d.resource ?? null), 200, noStore);
    } catch (e) {
      if (!(e instanceof OAuthError)) throw e;
      return json({ error: e.error, error_description: e.description }, e.status, noStore);
    }
  }

  async revoke(req: Request): Promise<Response> {
    try {
      const form = new URLSearchParams(await req.text());
      const client = await this.clientFrom(req, form);
      const token = form.get("token") || "";
      const hash = await sha256Hex(token);
      const d = await this.tokens.findOne({ hash });
      if (d && d.client_id === client.client_id) await this.tokens.deleteOne({ hash });
      return json({}, 200, CORS);
    } catch (e) {
      if (!(e instanceof OAuthError)) throw e;
      return json({ error: e.error, error_description: e.description }, e.status, CORS);
    }
  }

  // ---------------------------------------------------------------- admin: link codes and personal tokens
  issueLinkCode(userId: string) { return issueLinkCode(this.db, userId); }
  redeemLinkCode(code: string) { return redeemLinkCode(this.db, code); }

  /** Long-lived token for clients that send a fixed header (Claude Code, Cursor, connector "Request headers"). */
  async issuePersonalToken(userId: string, name: string, days: number | null = 365): Promise<string> {
    const token = "dgk_" + tokenUrlsafe(32);
    await this.tokens.insertOne({ hash: await sha256Hex(token), kind: "personal", client_id: `personal:${name}`, subject: userId,
      scopes: [SCOPE], resource: this.resourceUrl, name, created: nowSec(), expires_at: days ? Math.trunc(nowSec() + days * 86400) : null });
    return token;
  }

  async listTokens(userId: string): Promise<Doc[]> {
    return this.tokens.find({ subject: userId, kind: "personal" }, { projection: { _id: 0, hash: 0 } }).toArray();
  }

  async revokeUser(userId: string, name: string | null = null): Promise<number> {
    const q: Doc = { subject: userId };
    if (name) Object.assign(q, { kind: "personal", name });
    return (await this.tokens.deleteMany(q)).deletedCount;
  }
}

export { b64url };

// ---------------------------------------------------------------- login page (same page as the Python server)
const PAGE = `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>득근이 연결</title>
<style>
:root{--bg:#f6f5f2;--fg:#1d1d1b;--muted:#6b6a65;--card:#fff;--line:#dedbd3;--accent:#1f6f50}
@media (prefers-color-scheme:dark){:root{--bg:#151514;--fg:#ecebe6;--muted:#a19f97;--card:#1f1f1d;--line:#34332f;--accent:#5fbf95}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}
main{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px;margin:16px;max-width:380px;width:100%;box-sizing:border-box}
h1{font-size:1.25rem;margin:0 0 4px} p{color:var(--muted);margin:0 0 18px;font-size:.95rem}
input{width:100%;box-sizing:border-box;font:inherit;font-size:1.2rem;letter-spacing:.08em;padding:12px;border:1px solid var(--line);border-radius:10px;background:transparent;color:inherit;text-transform:uppercase}
button{margin-top:14px;width:100%;padding:12px;border:0;border-radius:10px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
.err{color:#c0392b;margin:10px 0 0;font-size:.9rem}
h2{font-size:1rem;margin:22px 0 4px} .fine{font-size:.8rem;margin:18px 0 0}
.secondary{background:transparent;color:var(--accent);border:1px solid var(--accent)}
</style></head><body><main>
<h1>득근이 연결</h1>
<p><b>{client}</b>에서 득근이를 쓰려고 해요.</p>
{signup}
<h2>이미 득근이를 쓰고 있어요</h2>
<p>텔레그램 득근이에게 <b>/link</b>, 또는 연결된 다른 앱의 득근이에게 "연결 코드 줘"라고 하면 코드를 받을 수 있어요.</p>
<form method="post" action="/login"><input type="hidden" name="req" value="{req}">
<input name="code" placeholder="XXXX-XXXX-XXXX" autocomplete="one-time-code" required>
<button type="submit">내 기록 불러오기</button></form>{error}
<p class="fine">기록과 대화는 득근이 서버에 저장돼요. 언제든 내려받거나 지울 수 있어요.</p>
</main></body></html>`;

const SIGNUP = `<h2>처음이에요</h2>
<form method="post" action="/login"><input type="hidden" name="req" value="{req}"><input type="hidden" name="action" value="signup">
<button type="submit">새로 시작하기</button></form>`;
