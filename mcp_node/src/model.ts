// Canonical data model (port of scripts/wlcore/model.py). Every backend stores exactly these tables and fields.
import { Tuple, pyRepr } from "./py.js";

export type Value = string | number | null;
export type Row = Record<string, Value>;

export const STR = "str", INT = "int", NUM = "num";

export interface Field { name: string; type: string; required?: boolean; choices?: string[] }
export interface Table { name: string; fields: Field[]; key: string[]; order: string[] }

export const columns = (t: Table) => t.fields.map((f) => f.name);

export const SET_TYPES = ["warmup", "work", "top", "backoff", "drop", "amrap"];
export const STATUSES = ["done", "skipped", "planned"];

export const EXERCISES: Table = {
  name: "exercises",
  fields: [
    { name: "exercise_id", type: STR, required: true },
    { name: "name_ko", type: STR, required: true },
    { name: "category", type: STR, choices: ["대회종목", "변형", "보조"] },
    { name: "pattern", type: STR, choices: ["스쿼트", "힌지", "수평밀기", "수직밀기", "수평당기기", "수직당기기", "런지", "고립"] },
    { name: "equipment", type: STR },
    { name: "load_type", type: STR, choices: ["중량", "맨몸", "맨몸+추가", "어시스트"] },
    { name: "primary_muscles", type: STR },
    { name: "secondary_muscles", type: STR },
    { name: "increment_kg", type: NUM },
    { name: "aliases", type: STR },
  ],
  key: ["exercise_id"],
  order: ["exercise_id"],
};

export const SESSIONS: Table = {
  name: "sessions",
  fields: [
    { name: "session_id", type: STR, required: true },
    { name: "date", type: STR, required: true },
    { name: "block", type: STR },
    { name: "program_day", type: STR },
    { name: "title", type: STR },
    { name: "status", type: STR, required: true, choices: STATUSES },
    { name: "notes", type: STR },
  ],
  key: ["session_id"],
  order: ["date", "session_id"],
};

export const SETS: Table = {
  name: "sets",
  fields: [
    { name: "date", type: STR, required: true },
    { name: "session_id", type: STR, required: true },
    { name: "exercise_id", type: STR, required: true },
    { name: "set_no", type: INT, required: true },
    { name: "set_type", type: STR, required: true, choices: SET_TYPES },
    { name: "weight_kg", type: NUM },
    { name: "reps", type: INT },
    { name: "rpe", type: NUM },
    { name: "target_weight_kg", type: NUM },
    { name: "target_reps", type: STR },
    { name: "target_rpe", type: NUM },
    { name: "note", type: STR },
  ],
  key: ["session_id", "exercise_id", "set_no"],
  order: ["session_id", "exercise_id", "set_no"],
};

export const PLAN_ITEMS: Table = {
  name: "plan_items",
  fields: [
    { name: "session_id", type: STR, required: true },
    { name: "item_no", type: INT, required: true },
    { name: "exercise_id", type: STR, required: true },
    { name: "set_type", type: STR, required: true, choices: SET_TYPES },
    { name: "sets", type: INT, required: true },
    { name: "reps", type: STR, required: true },
    { name: "rpe", type: NUM },
    { name: "weight_kg", type: NUM },
    { name: "note", type: STR },
  ],
  key: ["session_id", "item_no"],
  order: ["session_id", "item_no"],
};

export const PAINS: Table = {
  name: "pains",
  fields: [
    { name: "pain_id", type: STR, required: true },
    { name: "date", type: STR, required: true },
    { name: "area", type: STR, required: true },
    { name: "severity", type: INT },
    { name: "status", type: STR, required: true, choices: ["active", "resolved"] },
    { name: "exercises", type: STR },
    { name: "resolved_date", type: STR },
    { name: "note", type: STR },
  ],
  key: ["pain_id"],
  order: ["date", "pain_id"],
};

export const REPS_SPEC = /^\d+(?:\+|-\d+)?$/;

export const TABLES: Record<string, Table> = Object.fromEntries(
  [EXERCISES, SESSIONS, SETS, PLAN_ITEMS, PAINS].map((t) => [t.name, t]));
export const TABLE_NAMES = Object.keys(TABLES);

/** Python float(v) for str/number input. Returns NaN when not a number. */
function pyFloat(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v !== "string") return NaN;
  const s = v.trim().replace(/_/g, "");
  if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return Number(s);
  if (/^[+-]?(inf|infinity)$/i.test(s)) return s.startsWith("-") ? -Infinity : Infinity;
  if (/^[+-]?nan$/i.test(s)) return NaN;
  return NaN;
}

export class WlError extends Error {}  // Python ValueError raised by validation and coaching rules

/** Return a row with exactly the table's columns, values converted to canonical types. */
export function coerce(table: Table, row: Record<string, unknown>): Row {
  const cols = new Set(columns(table));
  const unknown = Object.keys(row).filter((k) => !cols.has(k)).sort();
  if (unknown.length) throw new WlError(`${table.name}: unknown field(s) ${pyRepr(unknown)}`);
  const out: Row = {};
  for (const f of table.fields) {
    const v = row[f.name];
    if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) {
      out[f.name] = null;
      continue;
    }
    const bad = () => new WlError(`${table.name}.${f.name}: '${typeof v === "string" ? v : String(v)}' is not ${f.type}`);
    if (f.type === INT) {
      const fv = pyFloat(v);
      if (!Number.isFinite(fv) || !Number.isInteger(fv)) throw bad();
      out[f.name] = fv;
    } else if (f.type === NUM) {
      const fv = pyFloat(v);
      if (Number.isNaN(fv) && !(typeof v === "string" && /nan/i.test(v))) throw bad();
      out[f.name] = fv;
    } else {
      out[f.name] = typeof v === "string" ? v : String(v);
    }
  }
  return out;
}

export const keyOf = (t: Table, r: Row) => t.key.map((k) => r[k]);

function cmp(a: Value, b: Value): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  const x = String(a), y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function sortRows(t: Table, rows: Row[]): Row[] {
  return [...rows].sort((a, b) => {
    for (const c of t.order) {
      const d = cmp(a[c], b[c]);
      if (d) return d;
    }
    return 0;
  });
}

const tag = (name: string, k: Value[]) => `${name}${pyRepr(k)}`;
const halfStep = (x: number) => (x * 2) % 1 !== 0;

/** Backend-independent integrity check. data = {table_name: rows}. */
export function validate(data: Record<string, Row[]>): string[] {
  const errs: string[] = [];
  for (const t of Object.values(TABLES)) {
    const seen = new Set<string>();
    for (const r of data[t.name] ?? []) {
      const k = keyOf(t, r);
      const tg = tag(t.name, k);
      const ks = JSON.stringify(k);
      if (seen.has(ks)) errs.push(`${tg}: 중복 키`);
      seen.add(ks);
      for (const f of t.fields) {
        const v = r[f.name];
        if (f.required && v === null) errs.push(`${tg}: ${f.name} 필수`);
        if (f.choices && v !== null && v !== undefined && !f.choices.includes(v as string))
          errs.push(`${tg}: ${f.name}='${v}' 허용값 아님 ${pyRepr(new Tuple(f.choices))}`);
      }
    }
  }
  const ex = new Set((data.exercises ?? []).map((r) => r.exercise_id));
  const sess = new Map((data.sessions ?? []).map((r) => [r.session_id, r]));
  for (const r of data.sets ?? []) {
    const tg = tag("sets", keyOf(SETS, r));
    const s = sess.get(r.session_id);
    if (!s) errs.push(`${tg}: 없는 session_id`);
    else if (s.date !== r.date) errs.push(`${tg}: date가 세션 날짜와 다름`);
    if (!ex.has(r.exercise_id)) errs.push(`${tg}: 없는 exercise_id`);
    const rpe = r.rpe as number | null;
    if (rpe !== null && (!(5 <= rpe && rpe <= 10) || halfStep(rpe))) errs.push(`${tg}: RPE ${pyStrNum(rpe)} 범위(5–10)/0.5 단위 아님`);
    if (r.reps === 0 && rpe !== null) errs.push(`${tg}: 실패 세트(reps 0)는 RPE를 비워야 함`);
  }
  for (const r of data.plan_items ?? []) {
    const tg = tag("plan_items", keyOf(PLAN_ITEMS, r));
    if (!sess.has(r.session_id)) errs.push(`${tg}: 없는 session_id`);
    if (!ex.has(r.exercise_id)) errs.push(`${tg}: 없는 exercise_id`);
    const sets = r.sets as number | null;
    if (sets !== null && !(1 <= sets && sets <= 20)) errs.push(`${tg}: 세트 수 ${sets} 범위(1–20) 아님`);
    if (r.reps !== null && !REPS_SPEC.test(r.reps as string)) errs.push(`${tg}: 횟수 '${r.reps}' 형식 아님 (5, 3+, 8-12)`);
    const rpe = r.rpe as number | null;
    if (rpe !== null && (!(5 <= rpe && rpe <= 10) || halfStep(rpe))) errs.push(`${tg}: RPE ${pyStrNum(rpe)} 범위(5–10)/0.5 단위 아님`);
  }
  for (const r of data.pains ?? []) {
    const sev = r.severity as number | null;
    if (sev !== null && !(1 <= sev && sev <= 10)) errs.push(`pains${pyRepr(keyOf(PAINS, r))}: 심한 정도 ${sev} 범위(1–10) 아님`);
  }
  return errs;
}

function pyStrNum(v: number): string {
  return String(v);
}
