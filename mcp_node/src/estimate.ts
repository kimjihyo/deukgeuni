// RTS chart, strength estimates, calibrated prescriptions and fatigue signals
// (port of scripts/wlcore/rts.py and estimate.py — see the rules there; tests compare outputs with Python).
import type { Row } from "./model.js";
import { addDays, fixed, fmt, g, median, pyRound, pyRoundTo, signed } from "./py.js";

// ---------------------------------------------------------------- rts.py
export const R10 = [100, 95.5, 92.2, 89.2, 86.3, 83.7, 81.1, 78.6, 76.2, 73.9, 70.7, 68.0, 65.3, 62.6, 59.9, 57.4];
export const R95 = [97.8, 93.9, 90.7, 87.8, 85.0, 82.4, 79.9, 77.4, 75.1, 72.3, 69.4, 66.7, 64.0, 61.3, 58.6];

/** % of 1RM for reps @ RPE. */
export function pct(reps: number, rpe: number): number {
  const k = pyRound((reps + (10 - rpe)) * 2) / 2;
  const i = Math.trunc(k);
  const arr = k === i ? R10 : R95;
  const idx = i - 1 < 0 ? i - 1 + arr.length : i - 1;  // Python negative indexing
  const v = arr[idx];
  if (v === undefined) throw new RangeError("list index out of range");
  return v;
}

export function e1rm(weight: number, reps: number, rpe: number): number {
  return weight / (pct(reps, rpe) / 100);
}

/** e1RM 대상: 워밍업 제외, 1–10회, RPE ≥ 6.5, 무게 > 0. */
export function usable(s: Row): boolean {
  const w = s.weight_kg as number | null, r = s.reps as number | null, rpe = s.rpe as number | null;
  return s.set_type !== "warmup" && w !== null && r !== null && rpe !== null && 1 <= r && r <= 10 && rpe >= 6.5 && w > 0;
}

// ---------------------------------------------------------------- estimate.py
export const MAIN = ["barbell_back_squat", "barbell_bench_press", "barbell_deadlift"];
export const MAX_REPS = 5;
const WINDOW_DAYS = 42;

export class Estimate {
  constructor(public lift: string, public value: number | null,
              public basis: [string, string, number][] = [], public excluded: [string, string, string][] = []) {}

  text(): string {
    if (this.value === null) return `${this.lift}: 기준이 될 탑세트 없음 (1–${MAX_REPS}회, RPE 6.5 이상)`;
    const lines = [`${this.lift}: e1RM 추정 ${fixed(this.value, 1)}`];
    for (const [d, s, v] of this.basis) lines.push(`  근거 ${d} ${s} → ${fixed(v, 1)}`);
    for (const [d, s, why] of this.excluded.slice(0, 4)) lines.push(`  제외 ${d} ${s} (${why})`);
    return lines.join("\n");
  }
}

export const setText = (s: Row) => `${fmt(s.weight_kg)}x${s.reps}@${fmt(s.rpe)}`;

function pctCont(eff: number): number {
  const pts: [number, number][] = [];
  R10.forEach((v, i) => {
    pts.push([i + 1, v]);
    if (i < R95.length) pts.push([i + 1.5, R95[i]]);
  });
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (eff <= pts[0][0]) return pts[0][1];
  for (let n = 0; n + 1 < pts.length; n++) {
    const [x0, y0] = pts[n], [x1, y1] = pts[n + 1];
    if (x0 <= eff && eff <= x1) return y0 + (y1 - y0) * (eff - x0) / (x1 - x0);
  }
  return pts[pts.length - 1][1];
}
export { pctCont };

export function predictedRpe(weight: number, reps: number, e1rmValue: number): number {
  const target = weight / e1rmValue * 100;
  let lo = reps, hi = reps + 10;
  for (let n = 0; n < 40; n++) {
    const mid = (lo + hi) / 2;
    if (pctCont(mid) > target) lo = mid; else hi = mid;
  }
  let rir = (lo + hi) / 2 - reps;
  if (target > pct(reps, 10)) rir = -(target - pct(reps, 10)) / 3;
  return pyRoundTo(10 - rir, 2);
}

function sessionsWithTop(sets: Row[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const s of sets) {
    if (s.set_type === "top" && MAIN.includes(s.exercise_id as string)) {
      if (!out.has(s.session_id as string)) out.set(s.session_id as string, new Set());
      out.get(s.session_id as string)!.add(s.exercise_id as string);
    }
  }
  return out;
}

export function qualifying(sets: Row[], lift: string, asOf: string | null = null):
    [Map<string, [string, number]>, [string, string, string][]] {
  const tops = sessionsWithTop(sets);
  const best = new Map<string, [string, number]>();
  const excluded: [string, string, string][] = [];
  for (const s of sets) {
    if (s.exercise_id !== lift || (asOf && (s.date as string) > asOf)) continue;
    const w = s.weight_kg as number | null, r = s.reps as number | null, rpe = s.rpe as number | null;
    if (!["top", "work", "amrap"].includes(s.set_type as string) || w === null || r === null || rpe === null
        || w <= 0 || rpe < 6.5 || r < 1) continue;
    if (r > MAX_REPS) {
      excluded.push([s.date as string, setText(s), `${r}회: 고반복은 e1RM을 높게 추정`]);
      continue;
    }
    const others = [...(tops.get(s.session_id as string) ?? [])].filter((x) => x !== lift);
    if (s.set_type !== "top" && others.length) {
      excluded.push([s.date as string, setText(s), `같은 날 ${others.sort().join(", ")} 탑세트 뒤`]);
      continue;
    }
    const v = e1rm(w, r, rpe);
    const d = s.date as string;
    if (!best.has(d) || v > best.get(d)![1]) best.set(d, [setText(s), v]);
  }
  return [best, excluded];
}

function tupleCmp(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length - b.length;
}

export function estimate(sets: Row[], lift: string, asOf: string | null = null): Estimate {
  const [best, excluded0] = qualifying(sets, lift, asOf);
  let excluded = excluded0;
  if (!best.size) return new Estimate(lift, null, [], excluded);
  let dates = [...best.keys()].sort().reverse();
  const cutoff = addDays(dates[0], -WINDOW_DAYS);
  dates = dates.filter((d) => d >= cutoff);
  const heavy = new Set(sets.filter((s) => s.exercise_id === lift && s.set_type === "top").map((s) => s.date as string));
  if (dates.filter((d) => heavy.has(d)).length >= 2) {
    excluded = [...excluded, ...dates.filter((d) => !heavy.has(d)).map((d) => [d, best.get(d)![0], "볼륨 날 세트(헤비 날 탑세트 우선)"] as [string, string, string])];
    dates = dates.filter((d) => heavy.has(d));
  }
  dates = dates.slice(0, 3);
  const vals = dates.map((d) => best.get(d)![1]);
  const value = vals.length === 1 ? vals[0] : 0.6 * vals[0] + 0.4 * median(vals.slice(1));
  const uniq = new Map<string, [string, string, string]>();
  for (const e of excluded) if (e[0] >= cutoff) uniq.set(JSON.stringify(e), e);
  const ex = [...uniq.values()].sort(tupleCmp).reverse();
  return new Estimate(lift, value, dates.map((d) => [d, best.get(d)![0], best.get(d)![1]]), ex);
}

export function calibration(sets: Row[], lift: string, asOf: string | null = null): [number, string[]] {
  const tops = sets.filter((s) => s.exercise_id === lift && s.set_type === "top" && s.target_rpe !== null && s.rpe !== null
    && s.reps && 1 <= (s.reps as number) && (s.reps as number) <= MAX_REPS && s.weight_kg && (!asOf || (s.date as string) <= asOf));
  const sorted = tops.map((s, i) => [s, i] as [Row, number])
    .sort((a, b) => ((a[0].date as string) < (b[0].date as string) ? -1 : (a[0].date as string) > (b[0].date as string) ? 1 : a[1] - b[1]))
    .map(([s]) => s).slice(-4);
  let diffs: number[] = [];
  const notes: string[] = [];
  for (const s of sorted) {
    const prev = addDays(s.date as string, -1);
    const est = estimate(sets, lift, prev).value;
    if (est === null) continue;
    const d = (s.rpe as number) - predictedRpe(s.weight_kg as number, s.reps as number, est);
    diffs.push(d);
    notes.push(`${s.date} ${setText(s)}: 예상 RPE ${fixed((s.rpe as number) - d, 1)} → 실제 ${g(s.rpe as number)} (${signed(d, 1)})`);
  }
  if (!diffs.length) return [0.0, notes];
  diffs = diffs.map((d) => (d > 0 ? d : d / 2));
  const bias = diffs.reduce((a, b) => a + b, 0) / diffs.length * Math.min(diffs.length, 4) / 4;
  return [Math.max(-0.75, Math.min(1.5, bias)), notes];
}

export function prescribedWeight(sets: Row[], lift: string, reps: number, rpe: number, step = 5, asOf: string | null = null): number | null {
  const est = estimate(sets, lift, asOf);
  if (est.value === null) return null;
  const eff = Math.max(6.0, Math.min(10.0, rpe - calibration(sets, lift, asOf)[0]));
  return pyRound(est.value * pctCont(reps + (10 - eff)) / 100 / step) * step;
}

export function prescribe(sets: Row[], lift: string, reps: number, rpe: number, step = 5, asOf: string | null = null): string {
  const est = estimate(sets, lift, asOf);
  if (est.value === null) return est.text() + "\n→ 처방 불가: 먼저 RPE를 적은 탑세트 기록이 필요";
  const [bias, notes] = calibration(sets, lift, asOf);
  const eff = Math.max(6.0, Math.min(10.0, rpe - bias));
  const raw = est.value * pctCont(reps + (10 - eff)) / 100;
  const w = prescribedWeight(sets, lift, reps, rpe, step, asOf)!;
  const chart = predictedRpe(w, reps, est.value);
  const lines = [`처방 ${lift}: ${g(w)} kg × ${reps} @${g(rpe)}   (계산 ${fixed(raw, 1)} kg)`,
    `  이 무게의 예상 RPE ${fixed(chart + bias, 1)} (차트 ${fixed(chart, 1)} + 개인 보정 ${signed(bias, 1)})`,
    est.text()];
  if (notes.length) lines.push("  보정 근거: " + notes.join("; "));
  return lines.join("\n");
}

const PAIN_WORDS = ["통증", "아프", "불편", "뻐근", "부상"];

export function fatigue(sets: Row[], sessions: Row[], asOf: string | null = null, days = 21, today?: string): string {
  const last = asOf ?? (sets.length ? sets.map((s) => s.date as string).reduce((a, b) => (b > a ? b : a)) : today ?? new Date().toISOString().slice(0, 10));
  const since = addDays(last, -days);
  const recent = sets.filter((s) => since <= (s.date as string) && (s.date as string) <= last);
  const found: string[] = [];
  for (const lift of MAIN) {
    const byWr = new Map<string, { w: number | null; r: number; xs: [string, number][] }>();
    for (const s of recent) {
      if (s.exercise_id === lift && s.set_type !== "warmup" && s.rpe !== null && s.reps) {
        const k = JSON.stringify([s.weight_kg, s.reps]);
        if (!byWr.has(k)) byWr.set(k, { w: s.weight_kg as number | null, r: s.reps as number, xs: [] });
        byWr.get(k)!.xs.push([s.date as string, s.rpe as number]);
      }
    }
    for (const { w, r, xs } of byWr.values()) {
      const perDayMap = new Map<string, number>();
      for (const [d] of xs) perDayMap.set(d, Math.max(...xs.filter(([dd]) => dd === d).map(([, v]) => v)));
      const perDay = [...perDayMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
      const n = perDay.length;
      if (n >= 3 && perDay[n - 3][1] < perDay[n - 2][1] && perDay[n - 2][1] < perDay[n - 1][1]) {
        found.push(`${lift}: 같은 ${w === null ? "None" : g(w)}×${r}의 RPE가 2번 연속 상승 ` + perDay.slice(-3).map(([d, v]) => `${d} @${g(v)}`).join(" → "));
      }
    }
    const [best] = qualifying(sets, lift, last);
    const heavy = new Set(sets.filter((s) => s.exercise_id === lift && s.set_type === "top").map((s) => s.date as string));
    const ds = [...best.keys()].filter((d) => d >= since && heavy.has(d)).sort();
    if (ds.length >= 3) {
      const [a, b, c] = ds.slice(-3).map((d) => best.get(d)![1]);
      if (b < a * 0.99 && c < b * 0.99) found.push(`${lift}: 탑세트 e1RM 2번 연속 하락 ${fixed(a, 0)} → ${fixed(b, 0)} → ${fixed(c, 0)}`);
    }
    const bo = new Map<string, boolean>();
    for (const s of recent) {
      if (s.exercise_id === lift && s.set_type === "backoff" && s.reps !== null && /^\d+$/.test((s.target_reps as string) || "")) {
        bo.set(s.date as string, (bo.get(s.date as string) ?? false) || (s.reps as number) < Number(s.target_reps));
      }
    }
    const bds = [...bo.keys()].sort();
    if (bds.length >= 2 && bo.get(bds[bds.length - 1]) && bo.get(bds[bds.length - 2]))
      found.push(`${lift}: 최근 두 번 백오프 횟수 미달 (${bds[bds.length - 2]}, ${bds[bds.length - 1]})`);
  }
  const pain = sessions.filter((x) => x.notes && since <= (x.date as string) && (x.date as string) <= last
      && PAIN_WORDS.some((k) => (x.notes as string).includes(k))).map((x) => `${x.date}: ${x.notes}`)
    .concat(recent.filter((s) => s.note && PAIN_WORDS.some((k) => (s.note as string).includes(k))).map((s) => `${s.date} ${s.exercise_id}: ${s.note}`));
  const out = ["피로 신호: " + (found.length ? "있음" : "없음 — 피로 경고·볼륨 감소를 하지 않는다")];
  out.push(...found.map((f) => `  - ${f}`));
  if (pain.length) {
    out.push("통증·불편 메모 (사용자에게 확인):");
    out.push(...pain.map((p) => `  - ${p}`));
  }
  return out.join("\n");
}

// ---------------------------------------------------------------- adherence.py
const ASSUMED = "계획대로";

function minReps(t: string | null): number | null {
  if (!t) return null;
  const head = String(t).replace(/\+/g, "").split("-")[0].trim();
  return /^\d+$/.test(head) ? Number(head) : null;
}

export function adherence(sets: Row[], sessions: Row[], asOf: string, days = 28): string {
  const last = asOf;
  const since = addDays(last, -days);
  const xs = sets.filter((s) => since <= (s.date as string) && (s.date as string) <= last && s.set_type !== "warmup");
  const heavier: string[] = [], overRpe: string[] = [], short: string[] = [], noRpe: string[] = [], assumed: string[] = [];
  for (const s of xs) {
    const tg = `${s.date} ${s.exercise_id} ${s.weight_kg ? String(s.weight_kg) : ""}x${s.reps === null ? "None" : s.reps}` + (s.rpe !== null ? `@${g(s.rpe as number)}` : "");
    const tw = s.target_weight_kg as number | null, tr = s.target_rpe as number | null;
    if (tw && s.weight_kg && (s.weight_kg as number) > tw) heavier.push(`${tg} (처방 ${g(tw)}kg)`);
    if (tr !== null && s.rpe !== null && (s.rpe as number) > tr) overRpe.push(`${tg} (상한 @${g(tr)})`);
    const mr = minReps(s.target_reps as string | null);
    if (mr && s.reps !== null && (s.reps as number) < mr) short.push(`${tg} (목표 ${s.target_reps}회)`);
    if (s.rpe === null && s.reps !== 0) noRpe.push(tg);
    else if (s.note && (s.note as string).includes(ASSUMED)) assumed.push(tg);
  }
  const ss = sessions.filter((x) => since <= (x.date as string) && (x.date as string) <= last);
  const title = (x: Row) => (x.title === null ? "None" : x.title);
  const skipped = ss.filter((x) => x.status === "skipped").map((x) => `${x.date} ${title(x)}`);
  const unreported = ss.filter((x) => x.status === "planned" && (x.date as string) < last).map((x) => `${x.date} ${title(x)}`);
  const done = ss.filter((x) => x.status === "done").length;
  const tops = xs.filter((s) => s.set_type === "top" && MAIN.includes(s.exercise_id as string));
  const topDev = tops.filter((s) => (s.target_weight_kg && s.weight_kg && (s.weight_kg as number) > (s.target_weight_kg as number))
    || (s.target_rpe !== null && s.rpe !== null && (s.rpe as number) > (s.target_rpe as number))).length;
  const out = [`계획 이행 (${since} ~ ${last})`,
    `  세션: 완료 ${done} / 건너뜀 ${skipped.length} / 미보고 ${unreported.length}`,
    `  3대 탑세트: ${tops.length}개 중 처방 이탈 ${topDev}개 (무게 초과 또는 RPE 상한 초과)`,
    `  RPE 없는 세트 ${noRpe.length}개, '계획대로'로만 보고된 세트 ${assumed.length}개 (RPE·횟수가 추정값)`];
  const block = (t: string, items: string[], n = 6) => {
    if (items.length) {
      out.push(`- ${t} ${items.length}`);
      out.push(...items.slice(-n).map((i) => `    ${i}`));
    }
  };
  block("처방보다 무겁게:", heavier);
  block("RPE 상한 초과:", overRpe);
  block("목표 횟수 미달:", short);
  block("건너뛴 세션:", skipped);
  block("미보고 세션:", unreported);
  if (!(heavier.length || overRpe.length || short.length || skipped.length || unreported.length)) out.push("이탈 없음");
  return out.join("\n");
}
