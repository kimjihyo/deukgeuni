// In-memory stand-in for the parts of MongoDB this server uses (like mongomock in the Python tests):
// equality, $lt/$gt/$lte/$gte/$in/$ne queries, $set/$setOnInsert/$inc/$unset updates, upserts, unique indexes.
import type { Collection, Cursor, Db, Doc } from "../src/db.js";

let seq = 0;
const clone = <T>(x: T): T => structuredClone(x);

function matchValue(v: unknown, cond: unknown): boolean {
  if (cond !== null && typeof cond === "object" && !Array.isArray(cond) && Object.keys(cond).some((k) => k.startsWith("$"))) {
    for (const [op, x] of Object.entries(cond as Doc)) {
      if (op === "$lt" && !(v !== undefined && v !== null && (v as number) < x)) return false;
      if (op === "$gt" && !(v !== undefined && v !== null && (v as number) > x)) return false;
      if (op === "$lte" && !(v !== undefined && v !== null && (v as number) <= x)) return false;
      if (op === "$gte" && !(v !== undefined && v !== null && (v as number) >= x)) return false;
      if (op === "$in" && !(x as unknown[]).some((y) => matchValue(v, y))) return false;
      if (op === "$ne" && matchValue(v, x)) return false;
    }
    return true;
  }
  if (cond === null) return v === null || v === undefined;
  return JSON.stringify(v) === JSON.stringify(cond);
}

const matches = (d: Doc, filter: Doc) => Object.entries(filter).every(([k, c]) => matchValue(d[k], c));

function project(d: Doc, proj?: Doc): Doc {
  if (!proj) return clone(d);
  const incl = Object.entries(proj).filter(([k, v]) => v && k !== "_id").map(([k]) => k);
  if (incl.length) {
    const out: Doc = {};
    if (proj._id !== 0) out._id = d._id;
    for (const k of incl) if (k in d) out[k] = clone(d[k]);
    return out;
  }
  const out = clone(d);
  for (const [k, v] of Object.entries(proj)) if (!v) delete out[k];
  return out;
}

class DupKey extends Error {
  code = 11000;
}

export class FakeCollection implements Collection {
  docs: Doc[] = [];
  unique: { keys: string[]; sparse: boolean }[] = [{ keys: ["_id"], sparse: false }];

  private check(d: Doc, except?: Doc) {
    for (const u of this.unique) {
      if (u.sparse && u.keys.some((k) => d[k] === undefined)) continue;
      const key = JSON.stringify(u.keys.map((k) => d[k] ?? null));
      if (this.docs.some((o) => o !== except && JSON.stringify(u.keys.map((k) => o[k] ?? null)) === key))
        throw new DupKey(`E11000 duplicate key ${key}`);
    }
  }

  find(filter: Doc, options?: { projection?: Doc }): Cursor {
    const rows = this.docs.filter((d) => matches(d, filter)).map((d) => project(d, options?.projection));
    return { toArray: async () => rows };
  }

  async findOne(filter: Doc, options?: { projection?: Doc }) {
    const d = this.docs.find((x) => matches(x, filter));
    return d ? project(d, options?.projection) : null;
  }

  async insertOne(doc: Doc) {
    const d = { _id: doc._id ?? `oid${++seq}`, ...clone(doc) };
    this.check(d);
    this.docs.push(d);
    return { insertedId: d._id };
  }

  async insertMany(docs: Doc[]) {
    for (const d of docs) await this.insertOne(d);
    return { insertedCount: docs.length };
  }

  private apply(d: Doc, update: Doc, inserting: boolean) {
    for (const [k, v] of Object.entries(update.$set ?? {})) d[k] = clone(v);
    if (inserting) for (const [k, v] of Object.entries(update.$setOnInsert ?? {})) d[k] = clone(v);
    for (const [k, v] of Object.entries(update.$inc ?? {})) d[k] = (d[k] ?? 0) + (v as number);
    for (const k of Object.keys(update.$unset ?? {})) delete d[k];
  }

  async updateOne(filter: Doc, update: Doc, options?: Doc) {
    const d = this.docs.find((x) => matches(x, filter));
    if (d) {
      const next = clone(d);
      this.apply(next, update, false);
      this.check(next, d);
      Object.assign(d, next);
      for (const k of Object.keys(d)) if (!(k in next)) delete d[k];
      return { matchedCount: 1, upsertedId: undefined };
    }
    if (!options?.upsert) return { matchedCount: 0, upsertedId: undefined };
    const fresh: Doc = {};
    for (const [k, v] of Object.entries(filter)) if (v === null || typeof v !== "object" || !Object.keys(v).some((x) => x.startsWith("$"))) fresh[k] = clone(v);
    this.apply(fresh, update, true);
    const res = await this.insertOne(fresh);
    return { matchedCount: 0, upsertedId: res.insertedId };
  }

  async deleteOne(filter: Doc) {
    const i = this.docs.findIndex((x) => matches(x, filter));
    if (i < 0) return { deletedCount: 0 };
    this.docs.splice(i, 1);
    return { deletedCount: 1 };
  }

  async deleteMany(filter: Doc) {
    const before = this.docs.length;
    this.docs = this.docs.filter((x) => !matches(x, filter));
    return { deletedCount: before - this.docs.length };
  }

  async findOneAndDelete(filter: Doc) {
    const i = this.docs.findIndex((x) => matches(x, filter));
    if (i < 0) return null;
    return this.docs.splice(i, 1)[0];
  }

  async countDocuments(filter: Doc, options?: { limit?: number }) {
    const n = this.docs.filter((x) => matches(x, filter)).length;
    return options?.limit ? Math.min(n, options.limit) : n;
  }

  async createIndex(spec: Doc | string, options?: Doc) {
    const keys = typeof spec === "string" ? [spec] : Object.keys(spec);
    if (options?.unique && !this.unique.some((u) => JSON.stringify(u.keys) === JSON.stringify(keys)))
      this.unique.push({ keys, sparse: !!options.sparse });
    return keys.join("_");
  }
}

export class FakeDb implements Db {
  colls = new Map<string, FakeCollection>();
  constructor(public databaseName = `test${++seq}`) {}

  collection(name: string): FakeCollection {
    if (!this.colls.has(name)) this.colls.set(name, new FakeCollection());
    return this.colls.get(name)!;
  }

  names(): string[] {
    return [...this.colls.keys()];
  }
}
