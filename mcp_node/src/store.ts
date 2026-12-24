// Store: the only way coaching code touches data (port of scripts/wlcore/store.py and backends/mongodb.py).
// One Store is scoped to one user. Everything is read once when the Store opens (records are small), reads are
// then synchronous, and writes validate first and replace whole tables, exactly like the Python Store.
import { TABLES, TABLE_NAMES, WlError, coerce, keyOf, sortRows, validate, type Row, type Table } from "./model.js";
import type { Collection, Db, MongoClient } from "./db.js";

export const DOC_RE = /^(?:[a-z0-9_-]+\/)?[a-z0-9_.-]+\.md$/;

export function checkDocPath(path: string): string {
  let p = path.trim();
  if (p.startsWith("./")) p = p.slice(2);
  if (p.includes("..") || p.startsWith("/") || !DOC_RE.test(p))
    throw new WlError(`문서 경로가 올바르지 않음: '${path}' (예: profile.md, status.md, blocks/block-c.md)`);
  return p;
}

export interface Snapshot { tables: Record<string, Record<string, unknown>[]>; docs: Record<string, string> }

export interface Backend {
  name: string;
  user: string;
  loadAll(): Promise<Snapshot>;
  save(table: Table, rows: Row[]): Promise<void>;
  saveDoc(path: string, text: string): Promise<void>;
  lock<T>(fn: () => Promise<T>): Promise<T>;
}

export class Store {
  private cache: Record<string, Row[]> = {};
  private docMap = new Map<string, string>();

  constructor(public backend: Backend) {}

  /** A Store that has read its data. (A bare `new Store(b)` reads nothing until exclusive() or reload().) */
  static async open(backend: Backend): Promise<Store> {
    const st = new Store(backend);
    await st.reload();
    return st;
  }

  async reload(): Promise<void> {
    const snap = await this.backend.loadAll();
    this.cache = {};
    for (const name of TABLE_NAMES) {
      const t = TABLES[name];
      this.cache[name] = sortRows(t, (snap.tables[name] ?? []).map((r) => coerce(t, r)));
    }
    this.docMap = new Map(Object.entries(snap.docs));
  }

  // ---- records: read ----
  rows(table: string): Row[] {
    const r = this.cache[table];
    if (!r) throw new Error("Store not loaded: call reload() or exclusive() first");
    return r;
  }

  all(): Record<string, Row[]> {
    return Object.fromEntries(TABLE_NAMES.map((n) => [n, this.rows(n)]));
  }

  find(table: string, where: Record<string, unknown>): Row[] {
    const t = TABLES[table];
    const w = coerce(t, where);
    const keys = Object.keys(where);
    return this.rows(table).filter((r) => keys.every((k) => r[k] === w[k]));
  }

  // ---- records: write (validated, then saved through the backend) ----
  private async commit(table: string, rows: Row[]): Promise<void> {
    const t = TABLES[table];
    rows = sortRows(t, rows);
    const errs = validate({ ...this.all(), [table]: rows });
    if (errs.length) throw new WlError("저장 안 함 — 검사 실패:\n  " + errs.join("\n  "));
    await this.backend.save(t, rows);
    this.cache[table] = rows;
  }

  async add(table: string, rows: Record<string, unknown>[]): Promise<void> {
    const t = TABLES[table];
    await this.commit(table, [...this.rows(table), ...rows.map((r) => coerce(t, r))]);
  }

  async update(table: string, where: Record<string, unknown>, changes: Record<string, unknown>): Promise<number> {
    const t = TABLES[table];
    const w = coerce(t, where);
    const keys = Object.keys(where);
    let n = 0;
    const out = this.rows(table).map((r) => {
      if (keys.every((k) => r[k] === w[k])) {
        n++;
        return coerce(t, { ...r, ...changes });
      }
      return r;
    });
    if (n) await this.commit(table, out);
    return n;
  }

  async delete(table: string, where: Record<string, unknown>): Promise<number> {
    const t = TABLES[table];
    const w = coerce(t, where);
    const keys = Object.keys(where);
    const keep = this.rows(table).filter((r) => !keys.every((k) => r[k] === w[k]));
    const n = this.rows(table).length - keep.length;
    if (n) await this.commit(table, keep);
    return n;
  }

  /** Replace several tables at once, validated together first. */
  async write(tables: Record<string, Record<string, unknown>[]>): Promise<void> {
    const clean: Record<string, Row[]> = {};
    for (const [name, rows] of Object.entries(tables)) clean[name] = sortRows(TABLES[name], rows.map((r) => coerce(TABLES[name], r)));
    const errs = validate({ ...this.all(), ...clean });
    if (errs.length) throw new WlError("저장 안 함 — 검사 실패:\n  " + errs.join("\n  "));
    for (const [name, rows] of Object.entries(clean)) {
      await this.backend.save(TABLES[name], rows);
      this.cache[name] = rows;
    }
  }

  async replaceAll(data: Record<string, Record<string, unknown>[]>): Promise<void> {
    const clean: Record<string, Row[]> = {};
    for (const name of TABLE_NAMES) clean[name] = sortRows(TABLES[name], (data[name] ?? []).map((r) => coerce(TABLES[name], r)));
    const errs = validate(clean);
    if (errs.length) throw new WlError("가져오기 안 함 — 검사 실패:\n  " + errs.join("\n  "));
    for (const name of TABLE_NAMES) await this.backend.save(TABLES[name], clean[name]);
    this.cache = clean;
  }

  /** Read-modify-write as one step: holds the per-user lock and re-reads what others may have written. */
  async exclusive<T>(fn: (st: Store) => Promise<T>): Promise<T> {
    return this.backend.lock(async () => {
      await this.reload();
      return fn(this);
    });
  }

  // ---- documents ----
  doc(path: string): string | null {
    return this.docMap.get(checkDocPath(path)) ?? null;
  }

  async putDoc(path: string, text: string): Promise<void> {
    const p = checkDocPath(path);
    await this.backend.saveDoc(p, text);
    this.docMap.set(p, text);
  }

  docs(): string[] {
    return [...this.docMap.keys()].filter((d) => DOC_RE.test(d)).sort();
  }
}

export const keyStr = (t: Table, r: Row) => keyOf(t, r).map(String).join("/");

// ---------------------------------------------------------------- in-memory backend (tests, templates)
export class MemoryBackend implements Backend {
  name = "memory";
  user = "local";
  tables: Record<string, Record<string, unknown>[]> = {};
  docs: Record<string, string> = {};
  private chain: Promise<unknown> = Promise.resolve();

  constructor(snap?: Snapshot) {
    if (snap) {
      this.tables = structuredClone(snap.tables);
      this.docs = { ...snap.docs };
    }
  }

  async loadAll(): Promise<Snapshot> {
    return { tables: structuredClone(this.tables), docs: { ...this.docs } };
  }

  async save(table: Table, rows: Row[]): Promise<void> {
    this.tables[table.name] = structuredClone(rows);
  }

  async saveDoc(path: string, text: string): Promise<void> {
    this.docs[path] = text;
  }

  lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }
}

// ---------------------------------------------------------------- MongoDB backend (multi-user)
export const LEASE_SECONDS = 30;  // a crashed process frees the user after this long
export const lockSettings = { waitSeconds: 20 };

const indexed = new Set<string>();  // per database name: indexes are created once per process
const localLocks = new Map<string, Promise<unknown>>();

export async function ensureRecordIndexes(db: Db): Promise<void> {
  if (indexed.has(db.databaseName)) return;
  await Promise.all([
    ...Object.values(TABLES).map((t) => db.collection(t.name).createIndex(
      Object.fromEntries([["user_id", 1], ...t.key.map((k) => [k, 1])]), { unique: true })),
    db.collection("docs").createIndex({ user_id: 1, path: 1 }, { unique: true }),
  ]);
  indexed.add(db.databaseName);
}

function randomHex(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now() / 1000;

export function isDuplicateKey(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: number }).code === 11000;
}

function noTransactions(e: unknown): boolean {
  const err = e as { code?: number; name?: string; message?: string };
  return err?.code === 20 || err?.name === "NotImplementedError" || /Transaction numbers are only allowed|transactions are not supported/i.test(err?.message ?? "");
}

export class MongoBackend implements Backend {
  name = "mongodb";

  /** localLock: also serialize this user's calls inside this process (off on Workers, where requests may not share
   *  promises; the lease in MongoDB still keeps one writer per user). */
  static localLock = true;

  constructor(public db: Db, public user: string, public client?: MongoClient) {
    if (!user) throw new WlError("mongodb: user 옵션이 필요함");
  }

  async loadAll(): Promise<Snapshot> {
    await ensureRecordIndexes(this.db);
    const proj = { projection: { _id: 0, user_id: 0 } };
    const [docs, ...rows] = await Promise.all([
      this.db.collection("docs").find({ user_id: this.user }, { projection: { _id: 0, path: 1, content: 1 } }).toArray(),
      ...TABLE_NAMES.map((n) => this.db.collection(n).find({ user_id: this.user }, proj).toArray()),
    ]);
    return {
      tables: Object.fromEntries(TABLE_NAMES.map((n, i) => [n, rows[i] as Record<string, unknown>[]])),
      docs: Object.fromEntries((docs as { path: string; content: string }[]).map((d) => [d.path, d.content])),
    };
  }

  async save(table: Table, rows: Row[]): Promise<void> {
    const coll: Collection = this.db.collection(table.name);
    const docs = rows.map((r) => ({ user_id: this.user, ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)) }));
    const write = async (session?: unknown) => {
      const opts = session ? { session } : undefined;
      await coll.deleteMany({ user_id: this.user }, opts);
      if (docs.length) await coll.insertMany(docs, opts);
    };
    if (!this.client) return write();
    try {
      const s = this.client.startSession();
      try {
        await s.withTransaction(() => write(s));
      } finally {
        await s.endSession();
      }
    } catch (e) {
      if (!noTransactions(e)) throw e;
      await write();  // standalone server: best effort
    }
  }

  async saveDoc(path: string, text: string): Promise<void> {
    await this.db.collection("docs").updateOne({ user_id: this.user, path }, { $set: { content: text } }, { upsert: true });
  }

  /** One writer per user, across requests in this process and across processes (the bot shares the data). */
  async lock<T>(fn: () => Promise<T>): Promise<T> {
    if (!MongoBackend.localLock) return this.withLease(fn);
    const key = `${this.db.databaseName}\u0000${this.user}`;
    const prev = localLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    localLocks.set(key, tail);
    await prev;
    try {
      return await this.withLease(fn);
    } finally {
      release();
      if (localLocks.get(key) === tail) localLocks.delete(key);
    }
  }

  private async withLease<T>(fn: () => Promise<T>): Promise<T> {
    const token = await this.acquireLease();
    try {
      return await fn();
    } finally {
      await this.db.collection("locks").deleteOne({ _id: this.user, token });
    }
  }

  private async acquireLease(): Promise<string> {
    const token = randomHex(8);
    const deadline = now() + lockSettings.waitSeconds;
    for (;;) {
      const t = now();
      try {  // matches only an expired lease; a live one makes the upsert collide on _id
        await this.db.collection("locks").updateOne({ _id: this.user, expires: { $lt: t } },
          { $set: { token, expires: t + LEASE_SECONDS } }, { upsert: true });
        return token;
      } catch (e) {
        if (!isDuplicateKey(e)) throw e;
        if (t > deadline) throw new WlError("다른 요청이 저장 중이에요. 잠시 뒤 다시 시도하세요");
        await sleep(50);
      }
    }
  }
}
