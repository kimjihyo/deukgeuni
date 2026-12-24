// Coaching operations on one user's Store (port of scripts/wlcore/service.py, plus the wl.py commands it calls).
// Each function returns plain text the model reads; the text matches the Python server's.
import * as coach from "./coach.js";
import * as est from "./estimate.js";
import { KNOWLEDGE, TEMPLATES } from "./generated/knowledge.js";
import { SETS, TABLES, WlError, coerce, columns, type Row } from "./model.js";
import { addDays, fixed, fmt, g, isoDate, maxBy, pathCompare, pyRepr, pyRound, pyStr } from "./py.js";
import type { Store } from "./store.js";

export class ServiceError extends WlError {}

const KNOWLEDGE_ROOTS = ["AGENTS.md", "docs/", "skills/"];
const TARGET = /^(?<w>-?\d+(?:\.\d+)?)?x(?<r>\d+(?:\+|-\d+)?)(?:@(?<rpe>\d+(?:\.\d+)?))?$/;

// ---------------------------------------------------------------- knowledge (repo docs, read-only, bundled at build time)
export function knowledgeFiles(): string[] {
  const all = Object.keys(KNOWLEDGE);
  const out: string[] = [];
  for (const root of KNOWLEDGE_ROOTS) {
    if (root.endsWith(".md")) out.push(root);
    else out.push(...all.filter((p) => p.startsWith(root)).sort(pathCompare));
  }
  return out;
}

export function readKnowledge(path = ""): string {
  path = (path || "").trim();
  if (!path) return knowledgeFiles().join("\n");
  const rel = normalize(path);
  if (rel === null || !KNOWLEDGE_ROOTS.some((r) => rel === r || rel.startsWith(r)) || !rel.endsWith(".md") || !(rel in KNOWLEDGE))
    throw new ServiceError(`읽을 수 없는 경로: ${path} (목록은 path를 비워서 요청)`);
  return KNOWLEDGE[rel];
}

/** Path relative to the repo root, or null when it leaves the repo. */
function normalize(p: string): string | null {
  if (p.startsWith("/")) return null;
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

// ---------------------------------------------------------------- user documents
export function getDoc(store: Store, path = ""): string {
  if (!(path || "").trim()) return store.docs().join("\n") || "(문서 없음)";
  const text = store.doc(path);
  if (text === null) throw new ServiceError(`문서 없음: ${path}`);
  return text;
}

export async function putDoc(store: Store, path: string, content: string): Promise<string> {
  await store.putDoc(path, content);
  return `${path} 저장됨 (${[...content].length}자)`;
}

function count(hay: string, needle: string): number {
  if (!needle) return hay.length + 1;
  let n = 0, i = 0;
  while ((i = hay.indexOf(needle, i)) !== -1) { n++; i += needle.length; }
  return n;
}

export async function updateDoc(store: Store, path: string, content: string | null = null, find: string | null = null,
                                replace: string | null = null, allowShrink = false): Promise<string> {
  const old = store.doc(path);
  if (find !== null) {
    if (content !== null || replace === null) throw new ServiceError("부분 수정은 find와 replace만, 전체 저장은 content만 넣을 것");
    const n = find ? count(old || "", find) : 0;
    if (n !== 1) throw new ServiceError(`${path}에서 find 문구가 ${n}번 나옴. 정확히 한 번 나오는 문구로 다시 (get_doc으로 확인)`);
    await store.putDoc(path, old!.split(find).join(replace));
    return `${path} 수정됨`;
  }
  if (content === null) throw new ServiceError("content 또는 find·replace가 필요");
  const len = (s: string) => [...s].length;
  if (old && len(old) > 400 && len(content) < len(old) / 2 && !allowShrink)
    throw new ServiceError(`${path}가 ${len(old)}자에서 ${len(content)}자로 줄어 내용이 사라질 수 있음. 일부만 고치려면 find·replace, `
      + "의도한 정리면 allow_shrink=true");
  return putDoc(store, path, content);
}

export function currentBlockPath(store: Store): string | null {
  const status = store.doc("status.md") || "";
  const m = /blocks\/[A-Za-z0-9_.-]+\.md/.exec(status);
  if (m && store.doc(m[0]) !== null) return m[0];
  const blocks = store.docs().filter((d) => d.startsWith("blocks/") && !d.includes("template"));
  return blocks.length ? blocks[blocks.length - 1] : null;
}

export function coachingState(store: Store): string {
  const parts = ["profile.md", "status.md"].map((p) => `===== ${p} =====\n${store.doc(p) || "(없음)"}`);
  const b = currentBlockPath(store);
  parts.push(`===== ${b || "현재 블록"} =====\n${b ? store.doc(b) : "(블록 없음)"}`);
  return parts.join("\n\n");
}

// ---------------------------------------------------------------- records: write
export interface SetIn { weight_kg?: number | null; reps: number; rpe?: number | null; set_type?: string; times?: number; target?: string | null; note?: string | null }

function parseTarget(text: string): Record<string, unknown> {
  const m = TARGET.exec(String(text).replace(/×/g, "x").replace(/X/g, "x").replace(/ /g, ""));
  if (!m) throw new ServiceError(`target '${text}': '무게x횟수@RPE' 형식이어야 함 (예: 160x3+@8)`);
  return { target_weight_kg: m.groups!.w ?? null, target_reps: m.groups!.r, target_rpe: m.groups!.rpe ?? null };
}

export async function logSets(store: Store, date: string, exerciseId: string, sets: SetIn[], sessionTitle: string | null = null,
                              block: string | null = null, programDay: string | null = null, allowDuplicate = false,
                              today: string | null = null): Promise<string> {
  const d = coach.day(date);
  if (today && d > today) throw new ServiceError(`${d}는 미래 날짜 (오늘 ${today}). 계획이면 plan_sessions를 쓸 것`);
  if (!store.find("exercises", { exercise_id: exerciseId }).length) throw new ServiceError(`운동 '${exerciseId}' 없음 — find_exercise로 찾거나 add_exercise로 추가`);
  if (!sets.length) throw new ServiceError("sets가 비었음");
  const sessions: Record<string, unknown>[] = store.rows("sessions").map((s) => ({ ...s }));
  const sameDay = sessions.filter((s) => s.date === d);
  let cur: Record<string, unknown>, note: string;
  if (sameDay.length) {
    cur = sameDay.find((x) => x.status === "planned") ?? sameDay[sameDay.length - 1];
    note = cur.status === "done" ? `세션 ${cur.session_id}에 추가` : `세션 ${cur.session_id} → done`;
    cur.status = "done";
  } else {
    cur = { session_id: d, date: d, title: sessionTitle, status: "done", block, program_day: programDay };
    sessions.push(cur);
    note = `세션 ${d} 새로 만듦`;
  }
  const sid = cur.session_id as string;
  const existing = store.find("sets", { session_id: sid, exercise_id: exerciseId });
  let no = Math.max(0, ...existing.map((r) => r.set_no as number));
  const added: Row[] = [];
  for (const s of sets) {
    const kind = s.set_type || "work";
    if (s.reps === 0 && s.rpe !== null && s.rpe !== undefined) throw new ServiceError("실패 세트(0회)는 rpe를 비우고 note에 이유를 적을 것");
    const target = s.target ? parseTarget(s.target) : sameDay.length ? coach.targetFor(store, sid, exerciseId, kind) : {};
    for (let n = 0; n < Math.trunc(s.times || 1); n++) {
      no++;
      added.push(coerce(SETS, { date: d, session_id: sid, exercise_id: exerciseId, set_no: no, set_type: kind,
        weight_kg: s.weight_kg ?? null, reps: s.reps, rpe: s.rpe ?? null, note: n === 0 ? s.note ?? null : null, ...target }));
    }
  }
  const sig = (r: Row) => JSON.stringify([r.set_type, r.weight_kg, r.reps, r.rpe]);
  const oldSig = existing.map(sig), newSig = added.map(sig);
  if (!allowDuplicate) {
    for (let i = 0; i < oldSig.length - added.length + 1; i++) {
      if (oldSig.slice(i, i + added.length).join("\n") === newSig.join("\n"))
        throw new ServiceError(`[중복?] ${d} ${exerciseId}에 똑같은 세트가 이미 있음. 같은 보고를 다시 보낸 거면 그대로 두고, `
          + "실제로 더 한 세트면 allow_duplicate=true로 다시 호출");
    }
  }
  await store.write({ sessions, sets: [...store.rows("sets"), ...added] });
  const lines = [note, `${exerciseId}: 세트 ${added[0].set_no}–${no} 추가 (${added.length}개)`, show(store, sid)];
  const dev = coach.deviations(added);
  if (dev.length) lines.push("처방과 다름: " + dev.join(" / "));
  const left = coach.remaining(store, sid);
  if (left.length) lines.push("남은 종목: " + left.join(", "));
  return lines.join("\n");
}

export async function editSet(store: Store, sessionId: string, exerciseId: string, setNo: number, changes: Record<string, unknown>): Promise<string> {
  const allowed = new Set(columns(SETS).filter((c) => !["date", "session_id", "exercise_id", "set_no"].includes(c)));
  const bad = Object.keys(changes).filter((k) => !allowed.has(k)).sort();
  if (bad.length) throw new ServiceError(`바꿀 수 없는 필드: ${pyRepr(bad)}`);
  const where = { session_id: sessionId, exercise_id: exerciseId, set_no: setNo };
  const before = store.find("sets", where);
  if (!before.length) throw new ServiceError("해당 세트 없음");
  await store.update("sets", where, changes);
  const after = store.find("sets", where)[0];
  const diff = Object.keys(changes).map((k) => `${k}: ${pyStr(before[0][k])} → ${pyStr(after[k])}`).join(", ");
  return `수정: ${sessionId} ${exerciseId} #${setNo} (${diff})`;
}

export async function deleteSet(store: Store, sessionId: string, exerciseId: string, setNo: number, confirm: boolean): Promise<string> {
  if (!confirm) throw new ServiceError("삭제는 사용자 확인을 받은 뒤 confirm=true로 다시 호출");
  const n = await store.delete("sets", { session_id: sessionId, exercise_id: exerciseId, set_no: setNo });
  return n ? `${n}행 삭제` : "해당 세트 없음";
}

export async function setSession(store: Store, dateOrId: string, status: string | null = null, notes: string | null = null,
                                 title: string | null = null, block: string | null = null, programDay: string | null = null): Promise<string> {
  const changes = Object.fromEntries(Object.entries({ status, notes, title, block, program_day: programDay }).filter(([, v]) => v !== null && v !== undefined));
  if (store.find("sessions", { session_id: dateOrId }).length) {
    await store.update("sessions", { session_id: dateOrId }, changes);
    return `세션 ${dateOrId} 수정: ${pyRepr(changes)}`;
  }
  // wl.py session add
  let sid = dateOrId;
  if (store.find("sessions", { session_id: sid }).length) {
    let n = 2;
    while (store.find("sessions", { session_id: `${dateOrId}-${n}` }).length) n++;
    sid = `${dateOrId}-${n}`;
  }
  const st = status || "planned";
  try {
    await store.add("sessions", [{ session_id: sid, date: dateOrId, block: block || null, program_day: programDay || null,
      title: title || null, status: st, notes: notes || null }]);
  } catch (e) {
    if (e instanceof WlError) throw new ServiceError(`[실패 1] ${e.message}`);
    throw e;
  }
  return `session ${sid} 추가 (${st})`;
}

export async function addExercise(store: Store, fields: Record<string, unknown>): Promise<string> {
  await store.add("exercises", [fields]);
  return `운동 추가: ${fields.exercise_id === undefined ? "None" : fields.exercise_id}`;
}

// ---------------------------------------------------------------- wl.py commands (read / compute)
/** wl.py show [date] */
export function show(store: Store, date: string | null = null): string {
  const sessions = store.rows("sessions");
  if (!sessions.length) return "세션 없음";
  const pick = date ? sessions.filter((s) => s.session_id === date || s.date === date)
    : [maxBy(sessions.filter((s) => s.status === "done"), (s) => s.date as string) ?? sessions[sessions.length - 1]];
  const nm = Object.fromEntries(store.rows("exercises").map((e) => [e.exercise_id, e.name_ko])) as Record<string, string>;
  const out: string[] = [];
  for (const s of pick) {
    out.push(`[${s.session_id}] ${s.title || ""} — ${s.status} ${s.block || ""}${s.program_day || ""}`);
    if (s.notes) out.push(`  (${s.notes})`);
    let cur: unknown = null;
    for (const r of store.find("sets", { session_id: s.session_id })) {
      if (r.exercise_id !== cur) {
        cur = r.exercise_id;
        out.push(`  ${nm[cur as string] ?? cur}`);
      }
      const e = est.usable(r) ? `  e1RM ${fixed(est.e1rm(r.weight_kg as number, r.reps as number, r.rpe as number), 0)}` : "";
      const rpe = r.rpe !== null ? `@${fmt(r.rpe)}` : "";
      const note = r.note ? `  — ${r.note}` : "";
      out.push(`    ${String(r.set_no).padStart(2)}. ${String(r.set_type).padEnd(7)} ${fmt(r.weight_kg) || "?"}x${fmt(r.reps)}${rpe}${e}${note}`);
    }
  }
  return out.join("\n") || "(출력 없음)";
}

/** csv.writer row (QUOTE_MINIMAL) */
export function csvRow(cells: string[], delim: string): string {
  return cells.map((c) => (c.includes(delim) || c.includes('"') || c.includes("\n") || c.includes("\r") ? `"${c.replace(/"/g, '""')}"` : c)).join(delim);
}

export function findExercise(store: Store, text: string): string {
  if (!text.trim()) {  // wl.py query exercises
    const cols = columns(TABLES.exercises);
    return [csvRow(cols, "\t"), ...store.rows("exercises").map((r) => csvRow(cols.map((c) => fmt(r[c])), "\t"))].join("\n");
  }
  const q = text.replace(/ /g, "").toLowerCase();
  const out: string[] = [];
  for (const e of store.rows("exercises")) {
    const hay = [e.exercise_id as string, e.name_ko as string, ...((e.aliases as string) || "").split(",")];
    if (hay.some((h) => h.replace(/ /g, "").toLowerCase().includes(q)))
      out.push(`${String(e.exercise_id).padEnd(30)} ${e.name_ko}  (${e.aliases || ""})`);
  }
  return out.join("\n") || "(출력 없음)";
}

export const getSession = (store: Store, date: string | null = null) => show(store, date);

export function exerciseHistory(store: Store, exerciseId: string, limit = 30): string {
  const all = store.find("sets", { exercise_id: exerciseId });
  const rows = limit > 0 ? all.slice(-limit) : limit === 0 ? all : all.slice(-limit);
  if (!rows.length) return `${exerciseId}: 기록 없음`;
  return rows.map((r) => `${r.date} #${r.set_no} ${r.set_type} ${fmt(r.weight_kg) || "?"}x${fmt(r.reps)}`
    + (r.rpe !== null ? `@${fmt(r.rpe)}` : "") + (r.note ? ` — ${r.note}` : "")).join("\n");
}

/** wl.py e1rm [--lift] [--all] */
export function e1rmTrend(store: Store, lift: string | null = null, allHistory = false): string {
  const sets = store.rows("sets");
  let total = 0;
  const out: string[] = [];
  for (const l of lift ? [lift] : est.MAIN) {
    const best = new Map<string, [number, string]>();
    for (const s of sets) {
      if (s.exercise_id === l && est.usable(s)) {
        const v = est.e1rm(s.weight_kg as number, s.reps as number, s.rpe as number);
        const d = s.date as string;
        if (!best.has(d) || v > best.get(d)![0]) best.set(d, [v, `${fmt(s.weight_kg)}x${s.reps}@${fmt(s.rpe)}`]);
      }
    }
    out.push(`\n== ${l} ==`);
    const dates = [...best.keys()].sort();
    for (const d of allHistory ? dates : dates.slice(-6)) out.push(`  ${d}  ${best.get(d)![1].padEnd(14)} e1RM ${fixed(best.get(d)![0], 1).padStart(6)}`);
    if (dates.length) {
      const e = est.estimate(sets, l);
      if (e.value !== null) {
        total += e.value;
        out.push(`  현재 추정(탑세트 기준, 처방에 쓰는 값): ${fixed(e.value, 1)}  | 위 표의 최고 ${fixed(Math.max(...[...best.values()].map(([v]) => v)), 1)}`);
        out.push("  (위 표는 모든 세트를 섞은 참고값. 처방은 `wl.py prescribe --lift`)");
      }
    }
  }
  if (!lift) out.push(`\n합계 ≈ ${fixed(total, 0)} kg (탑세트 기준 추정의 합)`);
  return out.join("\n").trim() || "(출력 없음)";
}

export function prescribe(store: Store, lift: string, reps: number, rpe: number, step: number | null = null): string {
  return est.prescribe(store.rows("sets"), lift, Math.trunc(reps), rpe, step || coach.stepOf(store, lift));
}

export function loadFromE1rm(e1rmKg: number, reps: number, rpe: number, step = 5): string {
  try {
    const raw = e1rmKg * est.pct(reps, rpe) / 100;
    return `${fixed(raw, 1)} kg → 처방 ${g(pyRound(raw / step) * step)} kg`;
  } catch (e) {
    if (e instanceof RangeError) return `[실패 1] list index out of range`;
    throw e;
  }
}

export const adherenceCheck = (store: Store, days = 28, asOf: string) => est.adherence(store.rows("sets"), store.rows("sessions"), asOf, days);
export const fatigueCheck = (store: Store, today?: string) => est.fatigue(store.rows("sets"), store.rows("sessions"), null, 21, today);

/** wl.py volume */
export function weeklyVolume(store: Store, weeks = 1, end: string | null = null, minRpe = 0, today?: string): string {
  let endDate: string;
  if (end) {
    const d = isoDate(end);
    if (d === null) return `[실패 1] Invalid isoformat string: ${pyRepr(end)}`;
    endDate = d;
  } else {
    const ds = store.rows("sets").map((s) => s.date as string);
    endDate = ds.length ? ds.reduce((a, b) => (b > a ? b : a)) : today ?? new Date().toISOString().slice(0, 10);
  }
  const ex = Object.fromEntries(store.rows("exercises").map((e) => [e.exercise_id, e])) as Record<string, Row>;
  const out: string[] = [];
  for (let w = weeks - 1; w >= 0; w--) {
    const hi = addDays(endDate, -7 * w);
    const lo = addDays(hi, -(7 - 1));
    const tot = new Map<string, number>();
    let n = 0;
    for (const s of store.rows("sets")) {
      const d = s.date as string;
      if (!(lo <= d && d <= hi) || s.set_type === "warmup" || !s.reps) continue;
      if (minRpe && (s.rpe === null || (s.rpe as number) < minRpe)) continue;
      n++;
      const e = ex[s.exercise_id as string] ?? {};
      for (const m of ((e.primary_muscles as string) || "").split(";").filter(Boolean)) tot.set(m, (tot.get(m) ?? 0) + 1.0);
      for (const m of ((e.secondary_muscles as string) || "").split(";").filter(Boolean)) tot.set(m, (tot.get(m) ?? 0) + 0.5);
    }
    out.push(`\n== ${lo} ~ ${hi}  (작업 세트 ${n}개${minRpe ? `, RPE ≥ ${g(minRpe)}` : ""}) ==`);
    for (const [m, v] of [...tot.entries()].sort((a, b) => b[1] - a[1])) out.push(`  ${m.padEnd(8)} ${fixed(v, 1).padStart(5)}  ${"#".repeat(pyRound(v))}`);
  }
  return out.join("\n").trim() || "(출력 없음)";
}

// ---------------------------------------------------------------- new users
/** Give an empty user the default exercise dictionary and profile/status forms. */
export async function seedFromTemplates(store: Store): Promise<boolean> {
  if (store.rows("exercises").length || store.docs().length) return false;
  await store.replaceAll(TEMPLATES.tables);
  for (const [p, text] of Object.entries(TEMPLATES.docs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) await store.putDoc(p, text);
  return true;
}
