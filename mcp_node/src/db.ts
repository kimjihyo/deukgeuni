// The small part of the MongoDB driver this server uses. The real driver (mongodb npm package) fits it,
// and so does the in-memory fake the tests use. Collections and fields are the same as the Python server's,
// so the Telegram bot (Python) and this server share one database.
/* eslint-disable @typescript-eslint/no-explicit-any */
export type Doc = Record<string, any>;

export interface Cursor {
  toArray(): Promise<Doc[]>;
}

export interface Collection {
  find(filter: Doc, options?: { projection?: Doc }): Cursor;
  findOne(filter: Doc, options?: { projection?: Doc }): Promise<Doc | null>;
  insertOne(doc: Doc, options?: Doc): Promise<unknown>;
  insertMany(docs: Doc[], options?: Doc): Promise<unknown>;
  updateOne(filter: Doc, update: Doc, options?: Doc): Promise<{ upsertedId?: unknown; matchedCount?: number }>;
  deleteOne(filter: Doc, options?: Doc): Promise<{ deletedCount: number }>;
  deleteMany(filter: Doc, options?: Doc): Promise<{ deletedCount: number }>;
  findOneAndDelete(filter: Doc): Promise<Doc | null>;
  countDocuments(filter: Doc, options?: { limit?: number }): Promise<number>;
  createIndex(spec: Doc | string, options?: Doc): Promise<string>;
}

export interface Db {
  databaseName: string;
  collection(name: string): Collection;
}

export interface ClientSession {
  withTransaction(fn: () => Promise<unknown>): Promise<unknown>;
  endSession(): Promise<void>;
}

export interface MongoClient {
  startSession(): ClientSession;
}
