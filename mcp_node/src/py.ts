// Small helpers that reproduce Python's formatting and rounding, so every tool returns the same text as the
// Python server (the Telegram bot still runs on Python and both write the same database).

/** Exact decimal expansion of a double (enough digits for any value this code formats). */
function exact(x: number): string {
  return Math.abs(x).toFixed(60);
}

/** Python f"{x:.{d}f}": round half to even on the exact binary value (Python keeps the sign of -0.0). */
export function fixed(x: number, d: number): string {
  if (!Number.isFinite(x)) return x > 0 ? "inf" : x < 0 ? "-inf" : "nan";
  const s = exact(x);
  const dot = s.indexOf(".");
  const frac = s.slice(dot + 1);
  let digits = s.slice(0, dot) + frac.slice(0, d);
  const rest = frac.slice(d);
  const first = rest[0] ?? "0";
  const up = first > "5" || (first === "5" && (/[1-9]/.test(rest.slice(1)) || Number(digits[digits.length - 1]) % 2 === 1));
  if (up) digits = incr(digits);
  digits = digits.padStart(d + 1, "0");
  const ip = digits.slice(0, digits.length - d).replace(/^0+(?=\d)/, "");
  const out = d > 0 ? `${ip}.${digits.slice(digits.length - d)}` : ip;
  return x < 0 || Object.is(x, -0) ? "-" + out : out;
}

function incr(digits: string): string {
  const a = digits.split("");
  let i = a.length - 1;
  while (i >= 0) {
    if (a[i] === "9") { a[i] = "0"; i--; } else { a[i] = String(Number(a[i]) + 1); return a.join(""); }
  }
  return "1" + a.join("");
}

/** Python round(x) with no digits: half to even, returns an integer. */
export function pyRound(x: number): number {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** Python round(x, n). */
export function pyRoundTo(x: number, n: number): number {
  return Number(fixed(x, n));
}

/** Python f"{x:+.{d}f}" */
export function signed(x: number, d: number): string {
  const s = fixed(x, d);
  return s.startsWith("-") ? s : "+" + s;
}

/** Python f"{x:g}" (6 significant digits, trailing zeros removed). */
export function g(x: number): string {
  if (!Number.isFinite(x)) return x > 0 ? "inf" : x < 0 ? "-inf" : "nan";
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  const p = 6;
  const exp = Math.floor(Math.log10(Math.abs(Number(x.toPrecision(p)))));
  if (exp < -4 || exp >= p) {
    let [m, e] = x.toExponential(p - 1).split("e");
    m = m.includes(".") ? m.replace(/0+$/, "").replace(/\.$/, "") : m;
    const n = Number(e);
    return `${m}e${n < 0 ? "-" : "+"}${String(Math.abs(n)).padStart(2, "0")}`;
  }
  const s = fixed(x, Math.max(0, p - 1 - exp));
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

/** wl.py fmt(): None → "", float → :g, int → str. Numbers from the store are already int-or-float like Python's. */
export function fmt(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : g(v);
  return String(v);
}

/** coach.num(): None → "", else :g */
export function num(v: number | null | undefined): string {
  return v === null || v === undefined ? "" : g(v);
}

/** Python str()/f"{v}" of a plain value. */
export function pyStr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : pyFloat(v);
  if (typeof v === "string") return v;
  return pyRepr(v);
}

function pyFloat(v: number): string {
  // Python repr of a float: shortest round-trip, like JS, but exponent form differs and integers keep ".0"
  const s = String(v);
  if (/e/.test(s)) {
    const [m, e] = s.split("e");
    const n = Number(e);
    return `${m}e${n < 0 ? "-" : "+"}${String(Math.abs(n)).padStart(2, "0")}`;
  }
  return s;
}

/** Python repr() for str, numbers, None, bools, lists, tuples (as {tuple: [...]}) and plain objects. */
export function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "string") return reprStr(v);
  if (typeof v === "number" || typeof v === "boolean") return pyStr(v);
  if (v instanceof Tuple) return v.items.length === 1 ? `(${pyRepr(v.items[0])},)` : `(${v.items.map(pyRepr).join(", ")})`;
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
  if (typeof v === "object") return `{${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${reprStr(k)}: ${pyRepr(x)}`).join(", ")}}`;
  return String(v);
}

export class Tuple {
  constructor(public items: unknown[]) {}
}

function reprStr(s: string): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = "";
  for (const ch of s) {
    if (ch === "\\") out += "\\\\";
    else if (ch === q) out += "\\" + q;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f) out += "\\x" + ch.charCodeAt(0).toString(16).padStart(2, "0");
    else out += ch;
  }
  return q + out + q;
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** list(dict.fromkeys(xs)) */
export function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

/** Python str.split() with no arguments, then " ".join */
export function squash(s: string): string {
  return s.split(/\s+/).filter(Boolean).join(" ");
}

/** Path-like sort (component by component), as Python's sorted(Path.rglob()). */
export function pathCompare(a: string, b: string): number {
  const pa = a.split("/"), pb = b.split("/");
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return pa.length - pb.length;
}

export function strCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Python max(xs, key=...) — first maximal element. */
export function maxBy<T>(xs: T[], key: (x: T) => string | number): T | undefined {
  let best: T | undefined, bk: string | number | undefined;
  for (const x of xs) {
    const k = key(x);
    if (bk === undefined || k > bk) { best = x; bk = k; }
  }
  return best;
}

// ---------------------------------------------------------------- dates (YYYY-MM-DD, no time zone)
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const BASIC = /^(\d{4})(\d{2})(\d{2})$/;

/** date.fromisoformat(s).isoformat(), or null when s is not a date. */
export function isoDate(s: unknown): string | null {
  if (typeof s !== "string") return null;
  const m = ISO.exec(s) ?? BASIC.exec(s);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (y < 1 || t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function parts(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(2000, m - 1, d));
  t.setUTCFullYear(y);
  return t;
}

function iso(t: Date): string {
  return `${String(t.getUTCFullYear()).padStart(4, "0")}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

export function addDays(s: string, n: number): string {
  const t = parts(s);
  t.setUTCDate(t.getUTCDate() + n);
  return iso(t);
}

export function daysBetween(a: string, b: string): number {
  return Math.round((parts(b).getTime() - parts(a).getTime()) / 86400000);
}

/** Monday = 0, as date.weekday() */
export function weekday(s: string): number {
  return (parts(s).getUTCDay() + 6) % 7;
}

export function monthDay(s: string): [number, number] {
  const t = parts(s);
  return [t.getUTCMonth() + 1, t.getUTCDate()];
}

/** Local wall-clock time in a time zone: { date: YYYY-MM-DD, time: HH:MM }. */
export function localNow(tz: string, now: Date = new Date()): { date: string; time: string } {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
