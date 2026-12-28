// Import of an old data folder through the one-time upload page (get_import_link → /import).
// Zips are made with Python's zipfile (deflate), like a GitHub "Download ZIP" (everything under one top folder).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { before, describe, test } from "node:test";
import { createApp, type App } from "../src/app.js";
import { parseCsv } from "../src/importer.js";
import { MongoBackend, Store } from "../src/store.js";
import { unzip } from "../src/unzip.js";
import { FakeDb } from "./fakedb.js";

const BASE = "http://127.0.0.1:8081";
const REPO = resolve(import.meta.dirname, "../..");
let db: FakeDb, app: App;

const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(BASE + path, { redirect: "manual", ...init }), { ip: "10.0.0.1" });

function zipDir(dir: string, top: string): Uint8Array {
  const out = join(mkdtempSync(join(tmpdir(), "dgz-")), "data.zip");
  execFileSync("python3", ["-I", "-c", `
import os, sys, zipfile
src, top, out = sys.argv[1:]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d != ".git"]
        for f in files:
            p = os.path.join(root, f)
            z.write(p, os.path.join(top, os.path.relpath(p, src)))
`, dir, top, out]);
  return new Uint8Array(readFileSync(out));
}

async function importLink(user: string): Promise<string> {
  const token = await app.provider.issuePersonalToken(user, "app");
  const r = await call("/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json",
    Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "get_import_link", arguments: {} } }) });
  const body = await r.json();
  const link = body.result.content[0].text.split(/\s/)[0] as string;
  assert.ok(link.startsWith(BASE + "/import?t="), link);
  return new URL(link).searchParams.get("t")!;
}

function upload(token: string, zip: Uint8Array, overwrite = false) {
  const fd = new FormData();
  fd.set("t", token);
  fd.set("file", new File([zip as unknown as BlobPart], "workout-log-main.zip", { type: "application/zip" }));
  if (overwrite) fd.set("overwrite", "1");
  return call("/import", { method: "POST", body: fd });
}

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "dgdata-"));
  cpSync(join(REPO, "templates"), dir, { recursive: true });
  appendFileSync(join(dir, "sessions.csv"), '2026-11-20,2026-11-20,A,W1D1,스쿼트,done,"메모, 쉼표\n두 줄"\n');
  appendFileSync(join(dir, "sets.csv"), "2026-11-20,2026-11-20,barbell_back_squat,1,top,150,3,8,,,,\n");
  return dir;
}

describe("import an old data folder", () => {
  before(() => {
    db = new FakeDb("deukgeuni");
    app = createApp({ publicUrl: BASE, clock: () => new Date("2026-12-24T00:00:00Z") }, db);
  });

  test("csv parser matches csv.DictReader", () => {
    assert.deepEqual(parseCsv('\ufeffa,b,c\r\n1,"x, ""y""\nz",\n\n2,,3\n'), [{ a: "1", b: 'x, "y"\nz', c: "" }, { a: "2", b: "", c: "3" }]);
    assert.deepEqual(parseCsv("a,b\n"), []);
  });

  test("unzip reads deflated entries under a top folder", async () => {
    const dir = fixture();
    const entries = await unzip(zipDir(dir, "workout-log-main"));
    rmSync(dir, { recursive: true });
    const sets = entries.find((e) => e.name === "workout-log-main/sets.csv")!;
    assert.match(new TextDecoder().decode(sets.data), /barbell_back_squat,1,top,150/);
  });

  test("upload page imports once, refuses existing records unless overwrite", async () => {
    const dir = fixture();
    const zip = zipDir(dir, "workout-log-main");
    rmSync(dir, { recursive: true });
    const t = await importLink("u:imp");
    const page = await call(`/import?t=${t}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.match(await page.text(), /예전 기록 가져오기/);
    assert.equal((await call("/import?t=nope")).status, 404);

    const ok = await upload(t, zip);
    const html = await ok.text();
    assert.equal(ok.status, 200, html);
    assert.match(html, /세션 1개, 세트 1개/);
    assert.match(html, /profile\.md/);
    const st = await Store.open(new MongoBackend(db, "u:imp"));
    assert.equal(st.rows("sets")[0].weight_kg, 150);
    assert.equal(st.rows("sessions")[0].notes, "메모, 쉼표\n두 줄");
    assert.ok(st.rows("exercises").length > 10);
    assert.ok(st.doc("profile.md"));
    assert.equal((await upload(t, zip)).status, 404);           // one use

    const t2 = await importLink("u:imp");
    const refused = await upload(t2, zip);
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /이미 세트 1개/);
    assert.equal((await upload(t2, zip, true)).status, 200);    // the refused try didn't use up the link
    assert.equal((await Store.open(new MongoBackend(db, "u:other"))).rows("sets").length, 0);  // other users untouched
  });

  test("bad uploads explain what's wrong and change nothing", async () => {
    const t = await importLink("u:bad");
    const notZip = await upload(t, new TextEncoder().encode("hello"));
    assert.equal(notZip.status, 400);
    assert.match(await notZip.text(), /zip 파일이 아니에요/);
    const dir = fixture();
    appendFileSync(join(dir, "sets.csv"), "2026-11-20,2026-11-20,no_such_exercise,1,work,10,5,8,,,,\n");
    const invalid = await upload(t, zipDir(dir, "x"));
    rmSync(dir, { recursive: true });
    assert.equal(invalid.status, 400);
    assert.match(await invalid.text(), /검사 실패/);
    assert.equal((await Store.open(new MongoBackend(db, "u:bad"))).rows("sets").length, 0);
  });

  // Real data (never committed): WL_TEST_DATA=/path/to/workout-log npm test
  test("real data folder imports with the same counts as wl.py", { skip: !process.env.WL_TEST_DATA }, async () => {
    const src = process.env.WL_TEST_DATA!;
    const py = JSON.parse(execFileSync("python3", ["-I", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1] + "/scripts")
from pathlib import Path
from wlcore.store import Store
s = Store(data_dir=Path(sys.argv[2]))
print(json.dumps({"counts": {k: len(v) for k, v in s.all().items()}, "docs": s.docs()}))
`, REPO, src]).toString());
    const t = await importLink("u:real");
    const r = await upload(t, zipDir(src, "workout-log-main"));
    assert.equal(r.status, 200, await r.clone().text());
    const st = await Store.open(new MongoBackend(db, "u:real"));
    for (const [name, n] of Object.entries(py.counts as Record<string, number>)) assert.equal(st.rows(name).length, n, name);
    assert.deepEqual(st.docs(), py.docs);
    for (const d of py.docs) assert.equal(st.doc(d), readFileSync(join(src, d), "utf8"), d);
  });
});
