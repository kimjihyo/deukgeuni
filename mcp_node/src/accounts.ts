// Accounts, link codes, export links, usage and per-user data removal
// (port of deukgeuni_server/*.py; same collections and fields, so the Python bot reads what this writes).
import type { Db } from "./db.js";
import { csvRow } from "./service.js";
import { MongoBackend, Store } from "./store.js";
import { TABLES, TABLE_NAMES, columns } from "./model.js";
import { localNow, pathCompare } from "./py.js";
import { zip } from "./zip.js";

export const nowSec = () => Date.now() / 1000;

export function randomBytes(n: number): Uint8Array {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return a;
}

export const hex = (a: Uint8Array) => [...a].map((b) => b.toString(16).padStart(2, "0")).join("");

export function b64url(a: Uint8Array): string {
  let s = "";
  for (const b of a) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** secrets.token_urlsafe(n) */
export const tokenUrlsafe = (n: number) => b64url(randomBytes(n));

export async function sha256Hex(s: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

export async function sha256B64url(s: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

// ---------------------------------------------------------------- accounts
const SIGNUP_WINDOW = 3600;
const SIGNUPS_PER_IP_PER_WINDOW = 5;
const once = new Set<string>();  // per database name

export async function ensureIndexes(db: Db): Promise<void> {
  if (once.has(db.databaseName)) return;
  await Promise.all([
    db.collection("accounts").createIndex("user_id", { unique: true }),
    db.collection("accounts").createIndex("telegram_id", { unique: true, sparse: true }),
    db.collection("oauth_clients").createIndex("client_id", { unique: true }),
    db.collection("oauth_tokens").createIndex("hash", { unique: true }),
    db.collection("oauth_codes").createIndex("hash", { unique: true }),
    db.collection("link_codes").createIndex("hash", { unique: true }),
  ]);
  once.add(db.databaseName);
}

export class SignupLimited extends Error {}

/** New account from another app's login page. Rate-limited per IP. */
export async function createWeb(db: Db, ip: string | null): Promise<string> {
  const c = db.collection("accounts");
  if (ip) {
    const recent = await c.countDocuments({ via: "web", ip, created: { $gt: nowSec() - SIGNUP_WINDOW } });
    if (recent >= SIGNUPS_PER_IP_PER_WINDOW) throw new SignupLimited("잠시 뒤 다시 시도해 주세요 (새 계정을 너무 많이 만들었어요)");
  }
  const uid = "u:" + hex(randomBytes(6));
  await c.insertOne({ user_id: uid, created: nowSec(), via: "web", ip });
  return uid;
}

// ---------------------------------------------------------------- link codes (shared with the Telegram bot's /link and /connect)
const LINK_CODE_TTL = 15 * 60;

export async function issueLinkCode(db: Db, userId: string): Promise<string> {
  const code = [0, 1, 2].map(() => hex(randomBytes(2)).toUpperCase()).join("-");  // e.g. 3F9A-0C21-B7E4
  await db.collection("link_codes").insertOne({ hash: await sha256Hex(code), user_id: userId, expires_at: nowSec() + LINK_CODE_TTL });
  return code;
}

export async function redeemLinkCode(db: Db, code: string): Promise<string | null> {
  const d = await db.collection("link_codes").findOneAndDelete({ hash: await sha256Hex(code.trim().toUpperCase()) });
  if (!d || d.expires_at < nowSec()) return null;
  return d.user_id;
}

// ---------------------------------------------------------------- export links
const EXPORT_LINK_TTL = 10 * 60;

export async function issueExport(db: Db, userId: string): Promise<string> {
  await db.collection("export_links").deleteMany({ user_id: userId });
  const token = tokenUrlsafe(32);
  await db.collection("export_links").insertOne({ hash: await sha256Hex(token), user_id: userId, expires_at: nowSec() + EXPORT_LINK_TTL });
  return token;
}

export async function exportOwner(db: Db, token: string): Promise<string | null> {
  const d = await db.collection("export_links").findOne({ hash: await sha256Hex(token) });
  return d && d.expires_at > nowSec() ? d.user_id : null;
}

// ---------------------------------------------------------------- import links
// A one-time upload page for moving an old data folder into this account (the connecting app can't send files).
const IMPORT_LINK_TTL = 30 * 60;

export async function issueImport(db: Db, userId: string): Promise<string> {
  await db.collection("import_links").deleteMany({ user_id: userId });
  const token = tokenUrlsafe(32);
  await db.collection("import_links").insertOne({ hash: await sha256Hex(token), user_id: userId, expires_at: nowSec() + IMPORT_LINK_TTL });
  return token;
}

export async function importOwner(db: Db, token: string): Promise<string | null> {
  if (!token) return null;
  const d = await db.collection("import_links").findOne({ hash: await sha256Hex(token) });
  return d && d.expires_at > nowSec() ? d.user_id : null;
}

/** The link works once: removed after a successful import. */
export async function consumeImport(db: Db, token: string): Promise<void> {
  await db.collection("import_links").deleteMany({ hash: await sha256Hex(token) });
}

// ---------------------------------------------------------------- usage
export async function recordUsage(db: Db, userId: string, kind: string, tz: string): Promise<void> {
  await db.collection("usage").updateOne({ user_id: userId, day: localNow(tz).date }, { $inc: { [`${kind}_calls`]: 1 } }, { upsert: true });
}

// ---------------------------------------------------------------- user data
const USER_COLLECTIONS = ["exercises", "sessions", "sets", "plan_items", "pains", "docs", "conversations", "usage", "export_links", "import_links"];

/** CSV records + Markdown docs, the same layout as a file data folder (usable with wl.py). */
export async function exportZip(db: Db, userId: string): Promise<Uint8Array> {
  const st = await Store.open(new MongoBackend(db, userId));
  const files: Record<string, string> = { "config.toml": '[backend]\ntype = "csv"\n' };
  for (const name of TABLE_NAMES) {
    const cols = columns(TABLES[name]);
    const lines = [csvRow(cols, ","), ...st.rows(name).map((r) => csvRow(cols.map((c) => (r[c] === null ? "" : String(r[c]))), ","))];
    files[`${name}.csv`] = lines.join("\n") + "\n";
  }
  for (const p of st.docs()) files[p] = st.doc(p)!;
  const names = Object.keys(files).sort(pathCompare);
  return zip(names.map((n) => ({ name: `deukgeuni-data/${n}`, data: new TextEncoder().encode(files[n]) })));
}

/** Remove everything about this user: records, docs, conversations, usage, tokens, codes, account. */
export async function deleteAll(db: Db, userId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const name of USER_COLLECTIONS) out[name] = (await db.collection(name).deleteMany({ user_id: userId })).deletedCount;
  out.oauth_tokens = (await db.collection("oauth_tokens").deleteMany({ subject: userId })).deletedCount;
  out.oauth_codes = (await db.collection("oauth_codes").deleteMany({ subject: userId })).deletedCount;
  out.link_codes = (await db.collection("link_codes").deleteMany({ user_id: userId })).deletedCount;
  out.users = (await db.collection("users").deleteMany({ user_id: userId })).deletedCount;
  out.accounts = (await db.collection("accounts").deleteMany({ user_id: userId })).deletedCount;
  return out;
}
