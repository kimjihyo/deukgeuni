// The TypeScript side of tests/parity: the same ops as run_py.py, on the port.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import * as coach from "../../src/coach.js";
import { WlError } from "../../src/model.js";
import * as service from "../../src/service.js";
import { MemoryBackend, Store, type Snapshot } from "../../src/store.js";

type A = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const setIn = (t: unknown[]): service.SetIn => {
  const [weight_kg = null, reps = null, rpe = null, set_type = "work", times = 1, target = null, note = null] = t as never[];
  return { weight_kg, reps: reps as unknown as number, rpe, set_type, times, target, note };
};
const itemIn = (t: unknown[]): coach.PlanItemIn => {
  const [exercise_id, sets = 1, reps = null, rpe = null, set_type = "work", weight_kg = null] = t as never[];
  return { exercise_id, sets, reps: reps as unknown as string, rpe, set_type, weight_kg, note: null };
};
const sessionIn = (s: A): coach.PlanSessionIn => ({ date: s.date, title: s.title, items: s.items.map(itemIn),
  block: s.block ?? null, program_day: s.program_day ?? null, notes: s.notes ?? null });

async function op(st: Store, name: string, a: A): Promise<unknown> {
  switch (name) {
    case "log": return service.logSets(st, a.date, a.eid, a.sets.map(setIn), a.session_title ?? null, a.block ?? null,
      a.program_day ?? null, a.allow_duplicate ?? false, a.today ?? null);
    case "rows": return st.rows(a.table);
    case "show": return service.getSession(st, a.date ?? null);
    case "history": return service.exerciseHistory(st, a.eid, a.limit ?? 30);
    case "edit": return service.editSet(st, a.sid, a.eid, a.no, a.changes);
    case "delete": return service.deleteSet(st, a.sid, a.eid, a.no, a.confirm);
    case "fatigue": return service.fatigueCheck(st);
    case "adherence": return service.adherenceCheck(st, a.days ?? 28, a.as_of);
    case "volume": return service.weeklyVolume(st, a.weeks ?? 1, a.end ?? null, a.min_rpe ?? 0);
    case "e1rm": return service.e1rmTrend(st, a.lift ?? null, a.all ?? false);
    case "prescribe": return service.prescribe(st, a.lift, a.reps, a.rpe, a.step ?? null);
    case "load": return service.loadFromE1rm(a.e1rm, a.reps, a.rpe, a.step ?? 5);
    case "find": return service.findExercise(st, a.text);
    case "set_session": return service.setSession(st, a.id, a.status ?? null, a.notes ?? null, a.title ?? null, a.block ?? null, a.program_day ?? null);
    case "add_exercise": return service.addExercise(st, a.fields);
    case "plan": return coach.planSessions(st, a.today, a.sessions.map(sessionIn), a.override_reason ?? null);
    case "planned_weight": return coach.plannedWeight(st, st.rows("plan_items")[a.index]);
    case "move": return coach.moveSession(st, a.today, a.id, a.to, a.reason ?? null);
    case "skip": return coach.skipSession(st, a.id, a.reason ?? null);
    case "deload": return coach.deload(st, a.today, a.start, a.end ?? null);
    case "pain": return coach.reportPain(st, a.today, a.area, a.severity ?? null, a.exercises ?? null, a.resolved ?? false, a.note ?? null);
    case "onboard": {
      const answers = Object.fromEntries(["goal", "experience", "training_days", "session_time", "equipment", "injuries", "avoid"].map((k) => [k, a.answers[k] ?? null]));
      return coach.saveOnboarding(st, a.today, answers, a.goal_type ?? null, a.increment_kg ?? null,
        (a.lifts ?? []).map((x: A) => ({ lift: x.lift, weight_kg: x.weight_kg, reps: x.reps, rpe: x.rpe ?? null, date: x.date ?? null })), a.lifts_unknown ?? false);
    }
    case "next": return coach.nextAction(st, a.today);
    case "coaching_state": return service.coachingState(st);
    case "doc": return st.doc(a.path);
    case "get_doc": return service.getDoc(st, a.path ?? "");
    case "update_doc": return service.updateDoc(st, a.path, a.content ?? null, a.find ?? null, a.replace ?? null, a.allow_shrink ?? false);
    case "add": await st.add(a.table, a.rows); return null;
    case "missing": return coach.onboardingMissing(st);
  }
  throw new Error(`unknown op ${name}`);
}

export async function runScenarios(scenarios: Record<string, [string, A][]>, data?: Snapshot): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const [name, ops] of Object.entries(scenarios)) {
    const st = await Store.open(new MemoryBackend(data));
    if (!data) await service.seedFromTemplates(st);
    const res: unknown[] = [];
    for (const [o, args] of ops) {
      try {
        res.push(await op(st, o, args));
      } catch (e) {
        if (!(e instanceof WlError)) throw e;
        res.push(`ERR: ${e.message}`);
      }
    }
    out[name] = res;
  }
  return out;
}

// ---------------------------------------------------------------- a file data folder (csv backend) as a snapshot
function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter((r) => !(r.length === 1 && r[0] === ""));
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

export function loadDataFolder(dir: string): Snapshot {
  const tables: Snapshot["tables"] = {};
  for (const t of ["exercises", "sessions", "sets", "plan_items", "pains"]) {
    try { tables[t] = parseCsv(readFileSync(join(dir, `${t}.csv`), "utf8")); } catch { tables[t] = []; }
  }
  const docs: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      if (n.startsWith(".")) continue;
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.endsWith(".md")) docs[relative(dir, p).split("\\").join("/")] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return { tables, docs };
}
