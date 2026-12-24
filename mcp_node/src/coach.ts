// Structured coaching state: planned sessions, pain records, onboarding, and "what now?"
// (port of scripts/wlcore/coach.py — the rules are documented there).
import * as est from "./estimate.js";
import { PLAN_ITEMS, REPS_SPEC, WlError, type Row } from "./model.js";
import { addDays, daysBetween, fixed, g, isoDate, monthDay, num, pyRepr, squash, unique, weekday } from "./py.js";
import type { Store } from "./store.js";

const REPORT_DAYS = 7;
const NUDGE_DAYS = 3;
const LAYOFF_DAYS = 7;
const SEVERE = 7;
const DELOAD_MARK = "디로드";
export const BASELINE_TITLE = "온보딩 기준 기록";
export const WEEK = "월화수목금토일";

export class CoachError extends WlError {}

export function day(s: unknown): string {
  const d = isoDate(s);
  if (d === null) throw new CoachError(`날짜 '${s === null || s === undefined ? "None" : s}'는 YYYY-MM-DD 형식이어야 함`);
  return d;
}

export function dlabel(s: string): string {
  const d = day(s);
  const [m, dd] = monthDay(d);
  return `${m}/${dd}(${WEEK[weekday(d)]})`;
}

export const lowReps = (reps: unknown) => {
  const s = String(reps).replace(/\++$/, "").split("-")[0];
  if (!/^\s*[+-]?\d+\s*$/.test(s)) throw new WlError(`invalid literal for int() with base 10: ${pyRepr(s)}`);
  return Number(s);
};

const names = (store: Store) => Object.fromEntries(store.rows("exercises").map((e) => [e.exercise_id, e.name_ko])) as Record<string, string>;

export function stepOf(store: Store, exerciseId: string): number {
  const e = store.find("exercises", { exercise_id: exerciseId });
  return ((e[0]?.increment_kg as number | null) || 5);
}

// ---------------------------------------------------------------- pain
export function activePains(store: Store, exerciseId?: string | null): Row[] {
  let out = store.rows("pains").filter((p) => p.status === "active");
  if (exerciseId) out = out.filter((p) => ((p.exercises as string) || "").split(";").includes(exerciseId));
  return out;
}

export async function reportPain(store: Store, today: string, area: string, severity: number | null = null,
                                 exercises: string[] | null = null, resolved = false, note: string | null = null): Promise<string> {
  area = area.trim();
  if (!area) throw new CoachError("부위가 비었음");
  const known = new Set(store.rows("exercises").map((e) => e.exercise_id));
  const unknown = (exercises ?? []).filter((x) => !known.has(x));
  if (unknown.length) throw new CoachError(`운동 ${pyRepr(unknown)} 없음 — find_exercise로 id를 찾을 것`);
  const cur = activePains(store).find((p) => p.area === area);
  if (resolved) {
    if (!cur) throw new CoachError(`진행 중인 '${area}' 통증 기록이 없음 (있는 것: ${pyRepr(activePains(store).map((p) => p.area))})`);
    await store.update("pains", { pain_id: cur.pain_id }, { status: "resolved", resolved_date: today });
    return `'${area}' 통증 해제. 증량 제한도 풀림. 첫 세션은 평소보다 가볍게 시작하고 반응을 물을 것`;
  }
  if (severity === null && !cur) throw new CoachError("심한 정도(1–10)를 물어본 뒤 severity로 넣을 것");
  let ids: string[], since: string, sev: number | null;
  if (cur) {
    ids = unique([...((cur.exercises as string) || "").split(";"), ...(exercises ?? [])]).filter((x) => x !== "").sort();
    await store.update("pains", { pain_id: cur.pain_id }, {
      severity: severity !== null ? severity : cur.severity, exercises: ids.join(";"), note: note || cur.note });
    since = cur.date as string;
    sev = severity !== null ? severity : (cur.severity as number | null);
  } else {
    ids = unique(exercises ?? []).sort();
    since = today;
    sev = severity;
    const n = 1 + store.rows("pains").filter((p) => (p.pain_id as string).startsWith(today)).length;
    await store.add("pains", [{ pain_id: `${today}-${n}`, date: today, area, severity, status: "active", exercises: ids.join(";"), note }]);
  }
  const out = [`통증 기록: ${area} ${sev === null ? "None" : sev}/10 (${dlabel(since)}부터)`];
  out.push(ids.length ? `  증량 멈춤: ${ids.join(", ")}` : "  관련 운동이 비어 있어 증량 제한이 걸리지 않음 — 어떤 동작에서 아픈지 물을 것");
  if ((sev || 0) >= SEVERE || daysBetween(day(since), day(today)) >= 7) out.push("  전문가(의사·물리치료사) 확인을 권할 것. 진단하지 않는다");
  const planned: string[] = [];
  for (const s of upcoming(store, today)) for (const i of itemsOf(store, s.session_id as string))
    if (ids.includes(i.exercise_id as string)) planned.push(`${s.date} ${i.exercise_id}`);
  if (planned.length) out.push(`  앞으로의 계획에 있음: ${planned.slice(0, 6).join(", ")} — skills/exercise-swap/SKILL.md로 대체를 검토`);
  return out.join("\n");
}

// ---------------------------------------------------------------- plan: read
const byDate = (a: Row, b: Row) => ((a.date as string) < (b.date as string) ? -1 : (a.date as string) > (b.date as string) ? 1 : 0);

export function upcoming(store: Store, today: string): Row[] {
  return store.rows("sessions").filter((s) => s.status === "planned" && (s.date as string) >= today).sort(byDate);
}

export const itemsOf = (store: Store, sessionId: string) => store.find("plan_items", { session_id: sessionId });

export function lastLoad(store: Store, exerciseId: string, before: string | null = null): number | null {
  const xs = store.find("sets", { exercise_id: exerciseId }).filter((s) => s.weight_kg !== null && s.reps
    && s.set_type !== "warmup" && (!before || (s.date as string) < before));
  if (!xs.length) return null;
  const latest = xs.map((s) => s.date as string).reduce((a, b) => (b > a ? b : a));
  return Math.max(...xs.filter((s) => s.date === latest).map((s) => s.weight_kg as number));
}

export function plannedWeight(store: Store, item: Row, before: string | null = null): [number | null, string] {
  let w = item.weight_kg as number | null, why = "";
  if (w === null && est.MAIN.includes(item.exercise_id as string) && item.rpe !== null) {
    const asOf = before ? addDays(day(before), -1) : null;
    w = est.prescribedWeight(store.rows("sets"), item.exercise_id as string, lowReps(item.reps), item.rpe as number,
      stepOf(store, item.exercise_id as string), asOf);
    why = w !== null ? "최근 탑세트로 계산" : "기준 기록 없음: RPE로 무게 찾기";
  }
  if (activePains(store, item.exercise_id as string).length) {
    const cap = lastLoad(store, item.exercise_id as string, before);
    if (w !== null && cap !== null && w > cap) {
      w = cap;
      why = "통증 기록 때문에 지난번 무게로 제한";
    }
  }
  return [w, why];
}

const KIND: Record<string, string> = { top: " 탑", backoff: " 백오프", amrap: " AMRAP" };

export function planLines(store: Store, sessionId: string): string[] {
  const nm = names(store);
  return itemsOf(store, sessionId).map((i, n) => {
    const [w, why] = plannedWeight(store, i);
    const kind = KIND[i.set_type as string] ?? "";
    const load = w !== null ? `${num(w)}kg × ` : "";
    const tail = [why, i.note as string | null].filter((x) => x).join("; ");
    return `  ${n + 1}. ${nm[i.exercise_id as string] ?? i.exercise_id}${kind} ${load}${i.reps}회 × ${i.sets}세트`
      + (i.rpe !== null ? ` @${num(i.rpe as number)}` : "") + (tail ? `  (${tail})` : "") + `  [${i.exercise_id}]`;
  });
}

export function sessionText(store: Store, s: Row): string {
  const head = `[${s.session_id}] ${s.title || "세션"}`
    + (s.block || s.program_day ? ` · ${s.block || ""} ${s.program_day || ""}`.trimEnd() : "");
  let lines = planLines(store, s.session_id as string);
  if (!lines.length) lines = ["  (종목이 등록되지 않은 세션. status.md와 현재 블록 문서의 처방을 따르고, 가능하면 plan_sessions로 등록)"];
  return [head, ...(s.notes ? [`  메모: ${s.notes}`] : []), ...lines].join("\n");
}

// ---------------------------------------------------------------- plan: write
export interface PlanItemIn { exercise_id: string; set_type: string; sets: number; reps: string; rpe: number | null; weight_kg: number | null; note: string | null }
export interface PlanSessionIn { date: string; title: string; items: PlanItemIn[]; block?: string | null; program_day?: string | null; notes?: string | null }

function checkItem(store: Store, i: PlanItemIn, reason: string | null): void {
  const eid = i.exercise_id;
  if (!store.find("exercises", { exercise_id: eid }).length) throw new CoachError(`운동 '${eid}' 없음 — find_exercise로 찾거나 add_exercise로 추가`);
  if (!REPS_SPEC.test(String(i.reps))) throw new CoachError(`${eid}: 횟수 '${i.reps}' 형식 아님 (5, 3+, 8-12)`);
  const main = est.MAIN.includes(eid);
  if (main && i.set_type !== "warmup" && (i.rpe === null || i.rpe === undefined)) throw new CoachError(`${eid}: 3대 운동은 목표 RPE가 필요`);
  const pains = activePains(store, eid);
  if (pains.some((p) => ((p.severity as number) || 0) >= SEVERE))
    throw new CoachError(`${eid}: '${pains[0].area}' 통증이 심해(${pains[0].severity === null ? "None" : pains[0].severity}/10) 계획에 넣지 않음. `
      + "대체 종목(skills/exercise-swap)과 전문가 확인을 안내할 것");
  const w = i.weight_kg ?? null;
  if (w === null || i.set_type === "warmup") return;
  if (pains.length) {
    const cap = lastLoad(store, eid);
    if (cap !== null && w > cap) throw new CoachError(`${eid}: 통증 기록('${pains[0].area}')이 있어 지난번 ${num(cap)}kg보다 올릴 수 없음. `
      + "나았으면 report_pain(resolved=true) 먼저");
  }
  if (reason) return;
  if (main) {
    const step = stepOf(store, eid);
    const calc = est.prescribedWeight(store.rows("sets"), eid, lowReps(i.reps), i.rpe as number, step);
    if (calc !== null && w > calc + step)
      throw new CoachError(`${eid}: ${num(w)}kg × ${i.reps} @${num(i.rpe)}는 계산 무게 ${num(calc)}kg보다 한 단계 넘게 무거움. `
        + "무게를 비워 자동 계산에 맡기거나, 사용자가 이유를 알고 원하면 override_reason에 적을 것");
    return;
  }
  const xs = store.find("sets", { exercise_id: eid }).filter((s) => s.weight_kg && (s.weight_kg as number) > 0 && s.reps && s.set_type !== "warmup");
  const recent = new Set([...new Set(xs.map((s) => s.date as string))].sort().slice(-5));
  const cands = xs.filter((s) => recent.has(s.date as string)).map((s) => (s.weight_kg as number) * (1 + (s.reps as number) / 30));
  const best = cands.length ? Math.max(...cands) : null;
  if (best && w * (1 + lowReps(i.reps) / 30) > best * 1.10 && w > (lastLoad(store, eid) || 0) + stepOf(store, eid))
    throw new CoachError(`${eid}: ${num(w)}kg × ${i.reps}는 최근 기록보다 10% 넘게 무거움 (지난번 ${num(lastLoad(store, eid))}kg). `
      + "낮추거나 override_reason에 이유를 적을 것");
}

export async function planSessions(store: Store, today: string, sessions: PlanSessionIn[], overrideReason: string | null = null): Promise<string> {
  if (!sessions.length) throw new CoachError("sessions가 비었음");
  const dates = sessions.map((s) => s.date);
  if (new Set(dates).size !== dates.length) throw new CoachError("같은 날짜가 두 번 있음");
  const rowsS: Record<string, unknown>[] = store.rows("sessions").map((r) => ({ ...r }));
  let rowsI: Record<string, unknown>[] = [...store.rows("plan_items")];
  const touched: string[] = [];
  for (const p of sessions) {
    const d = p.date;
    if (day(d) < day(today)) throw new CoachError(`${d}: 지난 날짜는 계획할 수 없음 (오늘 ${today})`);
    if (!p.items?.length) throw new CoachError(`${d}: items가 비었음`);
    for (const i of p.items) checkItem(store, i, overrideReason);
    const same = rowsS.filter((r) => r.date === d);
    if (same.some((r) => r.status === "done")) throw new CoachError(`${d}: 이미 운동 기록이 있는 날. 다른 날짜로 계획할 것`);
    const fields: Record<string, unknown> = { title: p.title ?? null, block: p.block ?? null, program_day: p.program_day ?? null, notes: p.notes ?? null };
    let r: Record<string, unknown>;
    if (same.length) {
      r = same[0];
      for (const [k, v] of Object.entries(fields)) if (v !== null) r[k] = v;
      r.status = "planned";
    } else {
      r = { session_id: d, date: d, status: "planned", ...fields };
      rowsS.push(r);
    }
    if (overrideReason) r.notes = [r.notes as string | null, `무거운 처방 이유: ${overrideReason}`].filter((x) => x).join("; ");
    rowsI = rowsI.filter((x) => x.session_id !== r.session_id);
    p.items.forEach((i, n) => {
      const row: Record<string, unknown> = { session_id: r.session_id, item_no: n + 1 };
      for (const f of PLAN_ITEMS.fields) if (f.name !== "session_id" && f.name !== "item_no") row[f.name] = (i as unknown as Record<string, unknown>)[f.name] ?? null;
      rowsI.push(row);
    });
    touched.push(r.session_id as string);
  }
  await store.write({ sessions: rowsS, plan_items: rowsI });
  return "계획 저장\n" + touched.map((t) => sessionText(store, store.find("sessions", { session_id: t })[0])).join("\n");
}

function planned(store: Store, dateOrId: string): Row {
  const xs = store.rows("sessions").filter((s) => s.session_id === dateOrId || s.date === dateOrId);
  if (!xs.length) throw new CoachError(`${dateOrId}: 세션 없음`);
  const s = xs.find((x) => x.status === "planned");
  if (!s) throw new CoachError(`${dateOrId}: 계획 상태가 아님 (${xs[0].status})`);
  return s;
}

export async function moveSession(store: Store, today: string, dateOrId: string, toDate: string, reason: string | null = null): Promise<string> {
  const s = planned(store, dateOrId);
  if (day(toDate) < day(today)) throw new CoachError(`${toDate}: 지난 날짜로는 옮길 수 없음`);
  const busy = store.rows("sessions").filter((x) => x.date === toDate && x.status !== "skipped");
  if (busy.length) throw new CoachError(`${toDate}에 이미 '${busy[0].title || busy[0].session_id}'(${busy[0].status})가 있음. `
    + "우선순위가 낮은 쪽을 먼저 옮기거나 건너뛸 것 (docs/principles/scheduling.md)");
  const ids = new Set(store.rows("sessions").map((x) => x.session_id));
  let newId = toDate, n = 2;
  while (ids.has(newId)) { newId = `${toDate}-${n}`; n++; }
  const rows: Record<string, unknown>[] = store.rows("sessions").filter((x) => x.session_id !== s.session_id).map((x) => ({ ...x }));
  rows.push({ ...s, session_id: newId, date: toDate });
  if ((s.date as string) < today) {
    const why = [s.notes as string | null, `못 함${reason ? ` (${reason})` : ""} → ${toDate}로 옮김`].filter((x) => x).join("; ");
    rows.push({ ...s, status: "skipped", notes: why });
  }
  const items = store.rows("plan_items").map((i) => (i.session_id === s.session_id ? { ...i, session_id: newId } : i));
  await store.write({ sessions: rows, plan_items: items });
  return `${dlabel(s.date as string)} → ${dlabel(toDate)}\n` + sessionText(store, store.find("sessions", { session_id: newId })[0]);
}

export async function skipSession(store: Store, dateOrId: string, reason: string | null = null): Promise<string> {
  const s = planned(store, dateOrId);
  const note = [s.notes as string | null, `건너뜀${reason ? `: ${reason}` : ""}`].filter((x) => x).join("; ");
  await store.update("sessions", { session_id: s.session_id }, { status: "skipped", notes: note });
  return `${dlabel(s.date as string)} ${s.title || ""} 건너뜀으로 기록`;
}

export async function deload(store: Store, today: string, start: string, end: string | null = null): Promise<string> {
  end = end || addDays(day(start), 6);
  if (day(start) < day(today) || day(end) < day(start)) throw new CoachError("디로드 기간은 오늘 이후여야 하고 끝이 시작보다 빠를 수 없음");
  const target = upcoming(store, today).filter((s) => start <= (s.date as string) && (s.date as string) <= end!
    && itemsOf(store, s.session_id as string).length && !((s.notes as string) || "").includes(DELOAD_MARK));
  if (!target.length) throw new CoachError(`${start}~${end}에 디로드로 바꿀 계획이 없음 (종목이 등록된 세션만, 이미 디로드면 제외)`);
  const ids = new Set(target.map((s) => s.session_id));
  const items = store.rows("plan_items").map((i) => (ids.has(i.session_id) && i.set_type !== "warmup" ? {
    ...i, sets: Math.ceil((i.sets as number) / 2), reps: (i.reps as string).replace(/\++$/, ""),
    rpe: i.rpe !== null ? Math.min(i.rpe as number, 7) : 7,
    weight_kg: est.MAIN.includes(i.exercise_id as string) ? null : i.weight_kg } : i));
  const rows = store.rows("sessions").map((s) => (ids.has(s.session_id) ? { ...s, notes: [s.notes as string | null, DELOAD_MARK].filter((x) => x).join("; ") } : s));
  await store.write({ sessions: rows, plan_items: items });
  return `디로드 적용 (${start}~${end}, 세트 절반·RPE 7 이하)\n`
    + target.map((s) => sessionText(store, store.find("sessions", { session_id: s.session_id })[0])).join("\n");
}

// ---------------------------------------------------------------- plan ↔ record
export function targetFor(store: Store, sessionId: string, exerciseId: string, setType: string): Record<string, unknown> {
  const xs = itemsOf(store, sessionId).filter((i) => i.exercise_id === exerciseId);
  const item = xs.find((i) => i.set_type === setType) ?? (xs.length === 1 && setType !== "warmup" ? xs[0] : undefined);
  if (!item) return {};
  const [w] = plannedWeight(store, item, store.find("sessions", { session_id: sessionId })[0].date as string);
  return { target_weight_kg: w, target_reps: item.reps, target_rpe: item.rpe };
}

export function deviations(rows: Row[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (r.set_type === "warmup") continue;
    const tag = `${num(r.weight_kg as number | null)}×${num(r.reps as number | null)}` + (r.rpe !== null ? `@${num(r.rpe as number)}` : "");
    if (r.target_weight_kg && r.weight_kg && (r.weight_kg as number) > (r.target_weight_kg as number))
      out.push(`${tag}: 처방 ${num(r.target_weight_kg as number)}kg보다 무거움`);
    if (r.target_rpe !== null && r.rpe !== null && (r.rpe as number) > (r.target_rpe as number))
      out.push(`${tag}: RPE 상한 @${num(r.target_rpe as number)} 초과`);
    if (r.target_reps && r.reps !== null && (r.reps as number) < lowReps(r.target_reps)) out.push(`${tag}: 목표 ${r.target_reps}회 미달`);
  }
  return unique(out);
}

export function remaining(store: Store, sessionId: string): string[] {
  const done = store.find("sets", { session_id: sessionId }).map((s) => [s.exercise_id, s.set_type] as [string, string]);
  const doneKeys = new Set(done.map(([e, t]) => `${e}\u0000${t}`));
  const nm = names(store), out: string[] = [];
  for (const i of itemsOf(store, sessionId)) {
    const kind = ({ top: "탑세트", backoff: "백오프" } as Record<string, string>)[i.set_type as string];
    if (doneKeys.has(`${i.exercise_id}\u0000${i.set_type}`) || (!kind && done.some(([e]) => e === i.exercise_id))) continue;
    out.push((nm[i.exercise_id as string] ?? i.exercise_id) + (kind ? ` ${kind}` : ""));
  }
  return unique(out);
}

// ---------------------------------------------------------------- onboarding
const PROFILE_LABELS: Record<string, string> = {
  experience: "운동 경력", injuries: "부상·통증 이력",
  goal: "목표 (근력/근비대/둘 다, 목표 기록, 기한)",
  training_days: "주당 운동 가능 요일", session_time: "세션당 가능 시간 / 평일·주말 차이",
  increment: "바벨 최소 증량 (예: 2.5kg, 5kg)", equipment: "사용 가능한 머신·덤벨",
  avoid: "하지 말아 줬으면 하는 것",
};
const REQUIRED: [string, string][] = [["goal", "목표와 기한"], ["training_days", "운동 가능한 요일"], ["session_time", "세션당 시간"],
  ["experience", "운동 경력"], ["injuries", "부상·통증 이력(없으면 '없음')"]];
const LIFTS_LABEL = "현재 1RM 또는 최근 무거운 세트 (스쿼트 / 벤치 / 데드)";

export function isNew(store: Store): boolean {
  return !store.rows("sets").length && (store.doc("profile.md") || "").includes("- 운동 경력:\n");
}

export function onboardingMissing(store: Store): string[] {
  const text = (store.doc("profile.md") || "") + "\n";
  const miss = REQUIRED.filter(([k]) => text.includes(`- ${PROFILE_LABELS[k]}:\n`)).map(([, label]) => label);
  const have = new Set(store.rows("sets").map((s) => s.exercise_id));
  if (!est.MAIN.some((m) => have.has(m)) && text.includes(`- ${LIFTS_LABEL}:\n`)) miss.push("3대 최근 무거운 세트 (모르면 '모름')");
  return miss;
}

export interface BaselineLift { lift: string; weight_kg: number; reps: number; rpe?: number | null; date?: string | null }

export async function saveOnboarding(store: Store, today: string, answers: Record<string, string | null | undefined>, goalType: string | null = null,
                                     incrementKg: number | null = null, lifts: BaselineLift[] | null = null, liftsUnknown = false): Promise<string> {
  let text = store.doc("profile.md") || "";
  const saved: string[] = [];
  const put = (label: string, value: string) => {
    value = squash(value);
    const lines = text.split("\n");
    let hit = false;
    for (let n = 0; n < lines.length; n++) {
      if (lines[n].startsWith(`- ${label}:`)) {
        lines[n] = `- ${label}: ${value} (${today})`;
        hit = true;
        break;
      }
    }
    text = hit ? lines.join("\n") : text.trimEnd() + `\n- ${label}: ${value} (${today})\n`;
    saved.push(label.split(" (")[0]);
  };
  for (const [k, v] of Object.entries(answers)) if (v && v.trim()) put(PROFILE_LABELS[k], v);
  if (goalType) {
    text = text.split("\n").map((l) => (l.startsWith("- goal:") ? `- goal: ${goalType}` : l)).join("\n");
    saved.push("목표 유형");
  }
  if (incrementKg !== null && incrementKg !== undefined) {
    if (!(0.5 <= incrementKg && incrementKg <= 20)) throw new CoachError("increment_kg는 0.5–20");
    put(PROFILE_LABELS.increment, `${g(incrementKg)}kg`);
    await store.write({ exercises: store.rows("exercises").map((e) => (e.equipment === "바벨" ? { ...e, increment_kg: incrementKg } : e)) });
  }
  const newSets: Record<string, unknown>[] = [];
  const sessions: Record<string, unknown>[] = store.rows("sessions").map((s) => ({ ...s }));
  for (const x of lifts ?? []) {
    if (!est.MAIN.includes(x.lift)) throw new CoachError(`lifts는 3대만: ${x.lift}`);
    if (x.reps > 1 && (x.rpe === null || x.rpe === undefined))
      throw new CoachError(`${x.lift} ${num(x.weight_kg)}×${x.reps}: 몇 개 더 할 수 있었는지 물어 rpe를 넣을 것 (한계였으면 10)`);
    const d = x.date || addDays(day(today), -7);
    if (day(d) > day(today)) throw new CoachError(`${d}: 미래 날짜`);
    const row = { date: d, session_id: d, exercise_id: x.lift, set_type: "top", weight_kg: x.weight_kg, reps: x.reps,
      rpe: x.rpe || 10, note: "온보딩: 본인 보고" + (x.date ? "" : " (날짜 추정)") };
    const same = [...store.rows("sets"), ...newSets].filter((s) => s.session_id === d && s.exercise_id === x.lift);
    if (same.some((s) => s.weight_kg === row.weight_kg && s.reps === row.reps && s.rpe === row.rpe)) continue;
    if (!sessions.some((s) => s.session_id === d)) sessions.push({ session_id: d, date: d, status: "done", title: BASELINE_TITLE });
    newSets.push({ ...row, set_no: Math.max(0, ...same.map((s) => s.set_no as number)) + 1 });
  }
  if (newSets.length) {
    await store.write({ sessions, sets: [...store.rows("sets"), ...newSets] });
    put(LIFTS_LABEL, (lifts ?? []).map((x) => `${x.lift} ${num(x.weight_kg)}×${x.reps}@${num(x.rpe || 10)}`).join(", "));
  } else if (liftsUnknown) {
    put(LIFTS_LABEL, "모름 — 첫 주에 RPE로 찾기");
  }
  if (!saved.length) throw new CoachError("저장할 답이 없음");
  await store.putDoc("profile.md", text);
  const out = [`저장: ${unique(saved).join(", ")}`];
  for (const lift of est.MAIN) {
    if (newSets.some((s) => s.exercise_id === lift)) {
      const e = est.estimate(store.rows("sets"), lift);
      out.push(e.value ? `  ${lift} e1RM 추정 ${fixed(e.value, 0)}kg` : `  ${lift}: 고반복 기록이라 기준으로 쓰지 않음. 첫 주에 1–5회 탑세트로 잡기`);
    }
  }
  const miss = onboardingMissing(store);
  out.push(miss.length ? `아직 물을 것: ${miss.join(", ")} (한 번에 2–3개씩)`
    : "온보딩 완료. skills/plan-block/SKILL.md로 첫 블록을 짜고 plan_sessions로 첫 주를 등록할 것 (첫 블록은 탑세트 RPE 상한 −0.5)");
  return out.join("\n");
}

// ---------------------------------------------------------------- what now?
type Act = [string, boolean, string];

export function nextAction(store: Store, today: string): string {
  const acts: Act[] = [];
  const sessions = store.rows("sessions");
  if (isNew(store)) {
    acts.push(["onboarding", true, "처음 온 사용자. 짧게 인사하고 skills/onboarding/SKILL.md 3단계부터. "
      + `물을 것: ${onboardingMissing(store).join(", ")}. 답은 save_onboarding으로 저장`]);
    return render(today, acts, []);
  }
  const since = addDays(day(today), -REPORT_DAYS);
  const overdue = sessions.filter((s) => s.status === "planned" && (s.date as string) < today);
  const unreported = overdue.filter((s) => (s.date as string) >= since);
  const stale = overdue.filter((s) => (s.date as string) < since);
  if (unreported.length) {
    const last = unreported[unreported.length - 1];
    const nudge = daysBetween(day(last.date), day(today)) <= NUDGE_DAYS;
    acts.push(["ask_result", nudge, "결과를 모르는 세션: " + unreported.map((s) => `${dlabel(s.date as string)} ${s.title || ""}`.trim()).join(", ")
      + ". 했으면 핵심 세트의 무게·횟수·RPE를 물어 log_sets, 못 했으면 adjust_plan(move 또는 skip)"]);
  }
  const todays = sessions.filter((s) => s.date === today);
  const plan = todays.find((s) => s.status === "planned");
  const done = todays.find((s) => s.status === "done");
  const later = upcoming(store, today).filter((s) => (s.date as string) > today);
  if (plan) acts.push(["train_today", true, "오늘 운동하는 날\n" + sessionText(store, plan)]);
  else if (done) {
    const left = remaining(store, done.session_id as string);
    const noRpe = store.find("sets", { session_id: done.session_id }).filter((s) => ["top", "backoff"].includes(s.set_type as string) && s.reps && s.rpe === null);
    if (noRpe.length) acts.push(["ask_rpe", false, `오늘 핵심 세트 ${noRpe.length}개에 RPE가 없음. 물어서 edit_set으로 채울 것`]);
    if (left.length) acts.push(["continue", false, `오늘 세션 진행 중. 아직 기록 없는 종목: ${left.join(", ")}`]);
  }
  if (!plan && !later.length) {
    const miss = onboardingMissing(store);
    const first = miss.length ? `먼저 물을 것: ${miss.join(", ")} (save_onboarding으로 저장). ` : "";
    acts.push(["plan_next", !done, first + "앞으로 잡힌 세션이 없음. 블록이 끝났으면 skills/plan-block, 진행 중이면 "
      + "블록 문서대로 다음 주를 plan_sessions로 등록"]);
  }
  if (stale.length) acts.push(["tidy_up", false, `일주일 넘게 결과를 모르는 세션 ${stale.length}개 (${stale[0].date}~). 한꺼번에 건너뜀 처리할지 물을 것`]);
  if (!plan && later.length) {
    const s = later[0];
    acts.push(["rest", false, `${done ? "오늘 운동 끝" : "쉬는 날"}. 다음은 ${dlabel(s.date as string)} ${s.title || ""}`.trimEnd()]);
  }
  const cautions = activePains(store).map((p) => `통증: ${p.area} ${p.severity || "?"}/10, ${dlabel(p.date as string)}부터. 먼저 상태를 물을 것`);
  const doneBefore = sessions.filter((s) => s.status === "done" && (s.date as string) < today && s.title !== BASELINE_TITLE).map((s) => s.date as string);
  const lastDone = doneBefore.length ? doneBefore.reduce((a, b) => (b > a ? b : a)) : null;
  if (lastDone && !done && daysBetween(day(lastDone), day(today)) >= LAYOFF_DAYS)
    cautions.push(`마지막 운동이 ${daysBetween(day(lastDone), day(today))}일 전. 첫 세션은 탑세트 RPE를 0.5–1 낮출 것`);
  if (est.fatigue(store.rows("sets"), sessions, null, 21, today).startsWith("피로 신호: 있음"))
    cautions.push("피로 신호 있음. fatigue_check로 확인하고 필요하면 adjust_plan(deload)");
  return render(today, acts, cautions);
}

function render(today: string, acts: Act[], cautions: string[]): string {
  const out = [`오늘: ${today} (${WEEK[weekday(day(today))]})`, `먼저 연락: ${acts.some((a) => a[1]) ? "예" : "아니오"}`];
  acts.forEach(([code, , detail], n) => out.push(`\n할 일 ${n + 1}: ${code}\n${detail}`));
  if (cautions.length) {
    out.push("\n주의");
    out.push(...cautions.map((c) => `- ${c}`));
  }
  return out.join("\n");
}


