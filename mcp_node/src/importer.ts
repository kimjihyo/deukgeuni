// Import a file data folder (the layout wl.py and the export zip use: config.toml, <table>.csv or .jsonl, *.md docs)
// into one user's MongoDB records. Same result as `python -m bot import-user` (bot/__main__.py copy_all).
import type { Db, MongoClient } from "./db.js";
import { TABLE_NAMES, WlError } from "./model.js";
import { DOC_RE, MongoBackend, Store } from "./store.js";
import type { ZipEntry } from "./unzip.js";

export interface DataFolder {
  tables: Record<string, Record<string, string | unknown>[]>;
  docs: Record<string, string>;
  format: string;
}

/** csv.DictReader (excel dialect): quoted fields, doubled quotes, newlines inside quotes; blank lines skipped. */
export function parseCsv(text: string): Record<string, string>[] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const records: string[][] = [];
  let row: string[] = [], field = "", quoted = false, i = 0, any = false;
  const endRow = () => {
    row.push(field);
    if (row.length > 1 || row[0] !== "" || any) records.push(row);
    row = []; field = ""; any = false;
  };
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === "") { quoted = true; any = true; i++; continue; }
    if (c === ",") { row.push(field); field = ""; any = true; i++; continue; }
    if (c === "\r" || c === "\n") {
      endRow();
      i += c === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    field += c; i++;
  }
  if (field !== "" || row.length || any) endRow();
  if (!records.length) return [];
  const [head, ...rest] = records;
  return rest.map((r) => {
    const o: Record<string, string> = {};
    head.forEach((h, k) => { o[h] = r[k] ?? ""; });
    if (r.length > head.length) throw new WlError(`CSV 줄에 열이 너무 많음: ${r.join(",")}`);
    return o;
  });
}

const decoder = new TextDecoder("utf-8", { fatal: true });
const hidden = (path: string) => path.split("/").some((part) => part.startsWith(".") || part === "__MACOSX");

/** Find the data folder inside the uploaded files (a GitHub "Download ZIP" puts everything under one top folder). */
export function readDataFolder(files: ZipEntry[]): DataFolder {
  const byPath = new Map<string, Uint8Array>();
  for (const f of files) {
    const p = f.name.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!hidden(p)) byPath.set(p, f.data);
  }
  const marks = [...byPath.keys()].filter((p) => /(^|\/)(sets|sessions|exercises)\.(csv|jsonl)$/.test(p));
  if (!marks.length) throw new WlError("기록 파일(sets.csv, sessions.csv, exercises.csv)을 찾지 못했어요. 데이터 폴더를 통째로 zip으로 올려 주세요.");
  const roots = [...new Set(marks.map((p) => p.slice(0, p.lastIndexOf("/") + 1)))].sort((a, b) => a.length - b.length);
  const root = roots[0];
  const text = (p: string) => {
    const d = byPath.get(root + p);
    if (!d) return null;
    try {
      return decoder.decode(d);
    } catch {
      throw new WlError(`${p}: UTF-8 텍스트가 아니에요`);
    }
  };
  const cfg = text("config.toml") ?? "";
  const m = /^\s*type\s*=\s*["']([a-z0-9_-]+)["']/m.exec(cfg.split(/^\s*\[backend\]\s*$/m)[1] ?? cfg);
  const format = m ? m[1] : [...byPath.keys()].some((p) => p.startsWith(root) && p.endsWith(".jsonl")) ? "jsonl" : "csv";
  if (format !== "csv" && format !== "jsonl")
    throw new WlError(`저장 방식 '${format}'은 가져올 수 없어요. 먼저 내보내기로 csv로 바꿔 주세요.`);
  const tables: DataFolder["tables"] = {};
  for (const name of TABLE_NAMES) {
    const t = text(`${name}.${format}`);
    if (t === null) continue;
    tables[name] = format === "csv" ? parseCsv(t)
      : t.split("\n").filter((l) => l.trim()).map((l, n) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          throw new WlError(`${name}.jsonl ${n + 1}번째 줄을 읽을 수 없어요`);
        }
      });
  }
  const docs: Record<string, string> = {};
  for (const p of byPath.keys()) {
    if (!p.startsWith(root) || !p.endsWith(".md")) continue;
    const rel = p.slice(root.length);
    if (DOC_RE.test(rel)) docs[rel] = text(rel)!;
  }
  return { tables, docs, format };
}

export interface ImportResult { counts: Record<string, number>; docs: string[] }

/** Replace this user's records with the folder's (validated together first), then write its documents.
 *  Refuses when the user already has logged sets, unless overwrite is set. */
export async function importInto(db: Db, userId: string, data: DataFolder, overwrite: boolean, client?: MongoClient): Promise<ImportResult> {
  const st = new Store(new MongoBackend(db, userId, client));
  return st.exclusive(async (s) => {
    if (s.rows("sets").length && !overwrite)
      throw new WlError(`이 계정에 이미 세트 ${s.rows("sets").length}개가 있어요. 덮어쓰려면 "기존 기록 덮어쓰기"를 체크해 주세요.`);
    await s.replaceAll(data.tables);
    for (const [p, text] of Object.entries(data.docs)) await s.putDoc(p, text);
    const counts: Record<string, number> = {};
    for (const name of TABLE_NAMES) counts[name] = s.rows(name).length;
    return { counts, docs: Object.keys(data.docs).sort() };
  });
}
