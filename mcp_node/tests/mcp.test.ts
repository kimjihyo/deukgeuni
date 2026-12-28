// End to end (port of tests/test_mcp.py): OAuth (DCR, PKCE, login page, refresh, revoke) + a real MCP client,
// on the Web-standard app with an in-memory database. Requests go straight to app.fetch, no network.
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp, type App } from "../src/app.js";
import { b64url, randomBytes, sha256B64url } from "../src/accounts.js";
import { lockSettings, MongoBackend, Store } from "../src/store.js";
import { FakeDb } from "./fakedb.js";

const BASE = "http://127.0.0.1:8081";
const PY_TOOLS = ["add_exercise", "adherence_check", "adjust_plan", "delete_my_data", "delete_set", "e1rm", "edit_set", "exercise_history",
  "fatigue_check", "find_exercise", "get_coaching_state", "get_doc", "get_export_link", "get_import_link", "get_link_code", "get_next_action", "get_session",
  "load_from_e1rm", "log_sets", "plan_sessions", "prescribe", "read_knowledge", "report_pain", "save_onboarding", "set_session",
  "update_doc", "weekly_volume"];
let db: FakeDb, app: App;

function call(path: string, init: RequestInit = {}): Promise<Response> {
  return app.fetch(new Request(BASE + path, { redirect: "manual", ...init }), { ip: "10.0.0.1" });
}
const form = (o: Record<string, string>) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
const q = (loc: string) => new URL(loc).searchParams;

async function register(name = "테스트 앱", grants = ["authorization_code", "refresh_token"]): Promise<string> {
  const r = await call("/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
    redirect_uris: ["http://localhost:9999/cb"], client_name: name, token_endpoint_auth_method: "none", grant_types: grants, response_types: ["code"] }) });
  assert.equal(r.status, 201, await r.clone().text());
  return (await r.json()).client_id;
}

async function startLogin(clientId: string, challenge: string, resource = true): Promise<string> {
  const p: Record<string, string> = { response_type: "code", client_id: clientId, redirect_uri: "http://localhost:9999/cb",
    code_challenge: challenge, code_challenge_method: "S256", state: "st8", scope: "deukgeuni" };
  if (resource) p.resource = BASE + "/mcp";
  const r = await call("/authorize?" + new URLSearchParams(p));
  assert.equal(r.status, 302);
  const loc = r.headers.get("location")!;
  assert.match(loc, /\/login\?req=/);
  return q(loc).get("req")!;
}

async function oauthLogin(telegramId: number) {
  const clientId = await register();
  const verifier = b64url(randomBytes(48));
  const req = await startLogin(clientId, await sha256B64url(verifier));
  const page = await call(`/login?req=${req}`);
  assert.match(await page.text(), /테스트 앱/);
  const bad = await call("/login", form({ req, code: "WRONG-CODE-XXXX" }));
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /1\/5/);
  const code = await app.provider.issueLinkCode(`tg:${telegramId}`);
  const ok = await call("/login", form({ req, code: code.toLowerCase() }));
  assert.equal(ok.status, 302);
  const cb = q(ok.headers.get("location")!);
  assert.equal(cb.get("state"), "st8");
  const body = { grant_type: "authorization_code", code: cb.get("code")!, redirect_uri: "http://localhost:9999/cb", client_id: clientId, code_verifier: verifier };
  const tok = await call("/token", form(body));
  assert.equal(tok.status, 200, await tok.clone().text());
  assert.equal(tok.headers.get("cache-control"), "no-store");
  assert.notEqual((await call("/token", form(body))).status, 200);          // codes are single use
  assert.equal(await app.provider.redeemLinkCode(code), null);              // link codes are single use
  return { ...(await tok.json()), client_id: clientId };
}

async function session<T>(token: string, fn: (c: Client, instructions: string | undefined) => Promise<T>): Promise<T> {
  const transport = new StreamableHTTPClientTransport(new URL(BASE + "/mcp"), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: (url, init) => app.fetch(new Request(url, init as RequestInit)),
  });
  const c = new Client({ name: "test", version: "1" });
  await c.connect(transport);
  try {
    return await fn(c, c.getInstructions());
  } finally {
    await c.close();
  }
}

const text = (r: unknown) => ((r as { content: { type: string; text: string }[] }).content).filter((x) => x.type === "text").map((x) => x.text).join("\n");
const rawInit = (token?: string) => call("/mcp", { method: "POST", headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
  "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) });

describe("MCP end to end", () => {
  before(() => {
    db = new FakeDb("deukgeuni");
    app = createApp({ publicUrl: BASE, clock: () => new Date("2026-12-24T00:00:00Z") }, db);  // 09:00 in Seoul, Thursday
  });

  test("1 unauthenticated is rejected with metadata", async () => {
    const r = await rawInit();
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate") || "", /resource_metadata/);
    const prm = await (await call("/.well-known/oauth-protected-resource/mcp")).json();
    assert.equal(prm.resource, BASE + "/mcp");
    const asm = await (await call("/.well-known/oauth-authorization-server")).json();
    assert.ok(asm.registration_endpoint.endsWith("/register"));
    assert.ok(asm.code_challenge_methods_supported.includes("S256"));
    assert.equal((await call("/healthz")).status, 200);
  });

  test("2 full flow: tools, prompts, resources, refresh and revoke", async () => {
    const tok = await oauthLogin(111);
    const out = await session(tok.access_token, async (s, instructions) => {
      const o: Record<string, any> = { instructions }; // eslint-disable-line @typescript-eslint/no-explicit-any
      const t = async (name: string, args: Record<string, unknown> = {}) => text(await s.callTool({ name, arguments: args }));
      o.tools = Object.fromEntries((await s.listTools()).tools.map((x) => [x.name, x]));
      o.state = await t("get_coaching_state");
      o.find = await t("find_exercise", { text: "스쿼트" });
      o.log = await t("log_sets", { date: "2026-11-21", exercise_id: "barbell_back_squat", sets: [
        { weight_kg: 170, reps: 4, rpe: 9, set_type: "top", target: "165x3+@8" }, { weight_kg: 150, reps: 3, rpe: 7.5, set_type: "backoff", times: 3 }] });
      o.e1rm = await t("e1rm", { lift: "barbell_back_squat" });
      o.presc = await t("prescribe", { lift: "barbell_back_squat", reps: 3, rpe: 8 });
      o.fatigue = await t("fatigue_check");
      o.edit = await t("edit_set", { session_id: "2026-11-21", exercise_id: "barbell_back_squat", set_no: 1, changes: { note: "정정 테스트" } });
      o.delNo = await t("delete_set", { session_id: "2026-11-21", exercise_id: "barbell_back_squat", set_no: 4 });
      o.delYes = await t("delete_set", { session_id: "2026-11-21", exercise_id: "barbell_back_squat", set_no: 4, confirm: true });
      o.bad = await t("log_sets", { date: "2026-11-21", exercise_id: "nope", sets: [{ weight_kg: 100, reps: 5 }] });
      o.docPut = await t("update_doc", { path: "status.md", content: "# 상태\n- 다음: 일요일 데드\n" });
      o.docBad = await t("update_doc", { path: "../x.md", content: "x" });
      o.vol = await t("weekly_volume", { end: "2026-11-21" });
      o.skill = await t("read_knowledge", { path: "skills/log-workout/SKILL.md" });
      o.escape = await t("read_knowledge", { path: "mcp_server/oauth.py" });
      o.escape2 = await t("read_knowledge", { path: "docs/../../workout-log/profile.md" });
      o.prompts = (await s.listPrompts()).prompts.map((p) => p.name);
      const p = await s.getPrompt({ name: "log", arguments: { workout: "벤치 135 6개 rpe9" } });
      o.promptLog = (p.messages[0].content as { text: string }).text;
      o.resources = (await s.listResources()).resources.map((r) => r.uri);
      o.me = ((await s.readResource({ uri: "deukgeuni://me/state" })).contents[0] as { text: string }).text;
      return o;
    });
    assert.match(out.instructions, /득근이/);
    assert.deepEqual(Object.keys(out.tools).sort(), PY_TOOLS);  // mcp_server/server.py's 26 tools + get_import_link (TypeScript only)
    assert.equal(out.tools.e1rm.annotations.readOnlyHint, true);
    assert.equal(out.tools.delete_set.annotations.destructiveHint, true);
    assert.equal(out.tools.log_sets.annotations.readOnlyHint, false);
    assert.match(out.state, /오늘: 2026-12-24 \(목\) 09:00/);
    assert.match(out.state, /profile\.md/);         // new user was seeded from templates
    assert.match(out.find, /barbell_back_squat/);
    assert.match(out.log, /170x4@9/);
    assert.match(out.log, /e1RM 197/);
    assert.match(out.e1rm, /197\.0/);
    assert.match(out.presc, /170 kg/);
    assert.match(out.presc, /근거 2026-11-21 170x4@9/);
    assert.match(out.fatigue, /피로 신호: 없음/);
    assert.match(out.edit, /note/);
    assert.match(out.delNo, /confirm/);
    assert.match(out.delYes, /1행 삭제/);
    assert.match(out.bad, /\[실패\]/);
    assert.match(out.docPut, /저장됨/);
    assert.match(out.docBad, /\[실패\]/);
    assert.match(out.vol, /대퇴사두/);
    assert.match(out.skill, /운동 기록/);
    assert.match(out.escape, /\[실패\]/);
    assert.match(out.escape2, /\[실패\]/);
    assert.deepEqual(new Set(out.prompts), new Set(["start", "today", "log", "weekly_review", "reschedule"]));
    assert.match(out.promptLog, /벤치 135 6개/);
    assert.ok(out.resources.includes("deukgeuni://knowledge/skills/log-workout/SKILL.md"));
    assert.match(out.me, /일요일 데드/);

    // refresh rotates; the old refresh token cannot be reused; revoke kills the access token
    const r1 = await call("/token", form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: tok.client_id }));
    assert.equal(r1.status, 200);
    const r2 = await call("/token", form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: tok.client_id }));
    assert.notEqual(r2.status, 200);
    const fresh = (await r1.json()).access_token;
    assert.equal((await rawInit(fresh)).status, 200);
    const rv = await call("/revoke", form({ token: fresh, client_id: tok.client_id, client_secret: "" }));
    assert.equal(rv.status, 200);
    assert.equal((await rawInit(fresh)).status, 401);
  });

  test("3 users are isolated; personal tokens", async () => {
    const a = await oauthLogin(201);
    const personalB = await app.provider.issuePersonalToken("tg:202", "laptop");
    const wrote = await session(a.access_token, async (s) => text(await s.callTool({ name: "log_sets", arguments: {
      date: "2026-11-22", exercise_id: "barbell_deadlift", sets: [{ weight_kg: 200, reps: 5, rpe: 9, set_type: "top" }] } })));
    assert.match(wrote, /200x5@9/);
    const readB = await session(personalB, async (s) => text(await s.callTool({ name: "get_session", arguments: { date: "2026-11-22" } })));
    assert.doesNotMatch(readB, /200x5/);
    assert.equal((await app.provider.listTokens("tg:202")).length, 1);
    assert.equal(await app.provider.revokeUser("tg:202", "laptop"), 1);
    assert.equal((await rawInit(personalB)).status, 401);
  });

  test("4 login brute-force guard", async () => {
    const clientId = await register("x", ["authorization_code"]);
    const req = await startLogin(clientId, "x".repeat(43), false);
    let last: Response | undefined;
    for (let i = 0; i < 5; i++) last = await call("/login", form({ req, code: `NOPE-${i}` }));
    assert.match(await last!.text(), /5번/);
    const good = await app.provider.issueLinkCode("tg:1");
    assert.equal((await call("/login", form({ req, code: good }))).status, 400);  // the request is dead even with a valid code
  });

  test("5 a stranger signs up from an app and gets a link code", async () => {
    const clientId = await register("ChatGPT");
    const verifier = b64url(randomBytes(48));
    const req = await startLogin(clientId, await sha256B64url(verifier), false);
    const page = await (await call(`/login?req=${req}`)).text();
    assert.match(page, /새로 시작하기/);
    assert.match(page, /내 기록 불러오기/);
    const ok = await call("/login", form({ req, action: "signup" }));
    assert.equal(ok.status, 302);
    const code = q(ok.headers.get("location")!).get("code")!;
    const tok = await (await call("/token", form({ grant_type: "authorization_code", code, redirect_uri: "http://localhost:9999/cb",
      client_id: clientId, code_verifier: verifier }))).json();
    const [state, link] = await session(tok.access_token, async (s) => [
      text(await s.callTool({ name: "get_coaching_state", arguments: {} })), text(await s.callTool({ name: "get_link_code", arguments: {} }))]);
    assert.match(state, /새 사용자/);
    assert.match(state, /skills\/onboarding/);
    const linkCode = link.split("연결 코드: ")[1].split(/\s/)[0];
    const subject = (await db.collection("oauth_tokens").findOne({ kind: "access", client_id: clientId }))!.subject;
    assert.match(subject, /^u:/);
    assert.equal(await app.provider.redeemLinkCode(linkCode), subject);  // what the Telegram bot's /connect does
  });

  test("5b onboarding to first session, export, delete", async () => {
    const token = await app.provider.issuePersonalToken("u:newbie", "app");
    const sq = "barbell_back_squat";
    const out = await session(token, async (s) => {
      const t = async (name: string, args: Record<string, unknown> = {}) => text(await s.callTool({ name, arguments: args }));
      const o: Record<string, string> = {};
      o.hello = await t("get_next_action");
      o.saved = await t("save_onboarding", { goal: "6월까지 3대 500", experience: "3년", training_days: "월수금", session_time: "70분",
        injuries: "없음", lifts: [{ lift: sq, weight_kg: 140, reps: 1 }] });
      o.planned = await t("plan_sessions", { sessions: [
        { date: "2026-12-24", title: "스쿼트 헤비", items: [{ exercise_id: sq, set_type: "top", reps: "3+", rpe: 7.5 },
          { exercise_id: "leg_curl", sets: 3, reps: "10-12", rpe: 8 }] },
        { date: "2026-12-26", title: "벤치", items: [{ exercise_id: "barbell_bench_press", sets: 3, reps: "5", rpe: 8 }] }] });
      o.heavy = await t("plan_sessions", { sessions: [{ date: "2026-12-28", title: "x", items: [{ exercise_id: sq, reps: "3", rpe: 8, weight_kg: 160 }] }] });
      o.today = await t("get_next_action");
      o.log = await t("log_sets", { date: "2026-12-24", exercise_id: sq, sets: [{ weight_kg: 125, reps: 3, rpe: 8, set_type: "top" }] });
      o.again = await t("log_sets", { date: "2026-12-24", exercise_id: sq, sets: [{ weight_kg: 125, reps: 3, rpe: 8, set_type: "top" }] });
      o.future = await t("log_sets", { date: "2027-12-24", exercise_id: sq, sets: [{ weight_kg: 125, reps: 3 }] });
      o.noConsent = await t("report_pain", { area: "무릎", severity: 3, exercise_ids: [sq], user_agreed: false });
      o.pain = await t("report_pain", { area: "무릎", severity: 3, exercise_ids: [sq], user_agreed: true });
      o.moved = await t("adjust_plan", { action: "move", date: "2026-12-26", to_date: "2026-12-27" });
      o.link = (await t("get_export_link")).split(/\s/)[0];
      o.notYet = await t("delete_my_data", { confirm_phrase: "응" });
      return o;
    });
    assert.match(out.hello, /onboarding/);
    assert.match(out.saved, /온보딩 완료/);
    assert.match(out.planned, /계획 저장/);
    assert.match(out.heavy, /\[실패\]/);
    assert.match(out.today, /train_today/);
    assert.match(out.today, /스쿼트 탑/);
    assert.match(out.log, /남은 종목: 레그/);
    assert.match(out.log, /RPE 상한 @7\.5 초과/);
    assert.match(out.again, /중복/);
    assert.match(out.future, /미래/);
    assert.match(out.noConsent, /\[실패\]/);
    assert.match(out.pain, /증량 멈춤/);
    assert.match(out.moved, /12\/27/);
    assert.match(out.notYet, /확인 필요/);
    const zip = await call(out.link.replace(BASE, ""));
    assert.equal(zip.status, 200);
    assert.equal(zip.headers.get("cache-control"), "no-store");
    const names = zipNames(new Uint8Array(await zip.arrayBuffer()));
    for (const f of ["sets.csv", "plan_items.csv", "pains.csv", "profile.md", "config.toml"]) assert.ok(names.includes(`deukgeuni-data/${f}`), f);
    assert.equal(await db.collection("sets").countDocuments({ user_id: "u:newbie" }), 2);
    const deleted = await session(token, async (s) => text(await s.callTool({ name: "delete_my_data", arguments: { confirm_phrase: "내 기록 전부 삭제" } })));
    assert.match(deleted, /모두 지웠어요/);
    const left = db.names().flatMap((n) => db.collection(n).docs.filter((d) => JSON.stringify(d).includes("u:newbie")).map(() => n));
    assert.deepEqual(left, []);
    assert.equal((await call(out.link.replace(BASE, ""))).status, 404);
    assert.equal((await rawInit(token)).status, 401);
  });

  test("6 parallel calls lose nothing", async () => {
    const token = await app.provider.issuePersonalToken("tg:900", "app");
    const lifts = ["barbell_back_squat", "barbell_bench_press", "barbell_deadlift", "leg_press", "leg_curl"];
    await session(token, async (s) => {
      for (let d = 1; d <= 6; d++) {
        await Promise.all(lifts.map((e) => s.callTool({ name: "log_sets", arguments: {
          date: `2026-12-0${d}`, exercise_id: e, sets: [{ weight_kg: 100, reps: 5, rpe: 8, times: 3 }] } })));
      }
    });
    assert.equal(await db.collection("sets").countDocuments({ user_id: "tg:900" }), 6 * 5 * 3);
    assert.equal(await db.collection("sessions").countDocuments({ user_id: "tg:900" }), 6);
    assert.equal(await db.collection("locks").countDocuments({}), 0);
  });

  test("6b parallel calls lose nothing without the in-process lock (Workers)", async () => {
    const token = await app.provider.issuePersonalToken("tg:902", "app");
    MongoBackend.localLock = false;
    try {
      await session(token, async (s) => {
        await Promise.all(["barbell_back_squat", "barbell_bench_press", "leg_curl"].map((e) => s.callTool({ name: "log_sets", arguments: {
          date: "2026-12-01", exercise_id: e, sets: [{ weight_kg: 100, reps: 5, rpe: 8 }] } })));
      });
    } finally {
      MongoBackend.localLock = true;
    }
    assert.equal(await db.collection("sets").countDocuments({ user_id: "tg:902" }), 3);
    assert.equal(await db.collection("locks").countDocuments({}), 0);
  });

  test("7 the lease works across processes and recovers from a crash", async () => {
    await db.collection("locks").insertOne({ _id: "tg:901", token: "other-process", expires: Date.now() / 1000 + 0.4 });
    const st = new Store(new MongoBackend(db, "tg:901"));
    const t = Date.now();
    await st.exclusive(async () => {
      assert.ok(Date.now() - t > 300);  // waited until the other lease ended
    });
    await db.collection("locks").insertOne({ _id: "tg:901", token: "other-process", expires: Date.now() / 1000 + 60 });
    const wait = lockSettings.waitSeconds;
    lockSettings.waitSeconds = 0.2;
    try {
      await assert.rejects(st.exclusive(async () => undefined), /저장 중/);
    } finally {
      lockSettings.waitSeconds = wait;
      await db.collection("locks").deleteMany({});
    }
  });

  test("8 host check and CORS preflight", async () => {
    const r = await app.fetch(new Request("http://evil.example/mcp", { method: "POST", headers: { Host: "evil.example" } }));
    assert.equal(r.status, 421);
    const pre = await call("/token", { method: "OPTIONS" });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  });
});

function zipNames(z: Uint8Array): string[] {
  const v = new DataView(z.buffer, z.byteOffset, z.byteLength);
  const names: string[] = [];
  let p = 0;
  while (v.getUint32(p, true) === 0x04034b50) {
    const size = v.getUint32(p + 18, true), n = v.getUint16(p + 26, true), extra = v.getUint16(p + 28, true);
    names.push(new TextDecoder().decode(z.subarray(p + 30, p + 30 + n)));
    p += 30 + n + extra + size;
  }
  return names;
}
