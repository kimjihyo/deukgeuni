// 득근이 MCP server: tools, resources and prompts, one user per OAuth token (port of mcp_server/server.py).
// The connecting app's model does the thinking; this server provides 득근이's memory, calculations and knowledge.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { deleteAll, issueExport, issueImport, issueLinkCode, recordUsage } from "./accounts.js";
import * as coach from "./coach.js";
import type { Db, MongoClient } from "./db.js";
import { INSTRUCTIONS } from "./instructions.js";
import { WlError } from "./model.js";
import { localNow, weekday } from "./py.js";
import * as service from "./service.js";
import { MongoBackend, Store } from "./store.js";

export interface Config {
  publicUrl: string;           // https://bot.example.com (no trailing slash)
  mcpPath?: string;            // /mcp
  timezone?: string;           // Asia/Seoul
  allowSignup?: boolean;       // SIGNUP_MODE=open
  clock?: () => Date;          // tests
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

export const DELETE_PHRASE = "내 기록 전부 삭제";
const SET_TYPE = z.enum(["warmup", "work", "top", "backoff", "drop", "amrap"]);
const LIFT = z.enum(["barbell_back_squat", "barbell_bench_press", "barbell_deadlift"]);
const opt = <T extends z.ZodTypeAny>(t: T) => t.nullable().optional();

const SetInput = z.object({
  weight_kg: opt(z.number()).describe("kg. 맨몸 0, 어시스트 음수, 덤벨은 한쪽. 모르면 비움"),
  reps: z.number().int().min(0).describe("반복 수. 실패한 시도는 0 (rpe 비움)"),
  rpe: opt(z.number().min(5).max(10)).describe("RIR 기반 RPE, 0.5 단위. 워밍업·모르면 비움"),
  set_type: SET_TYPE.default("work"),
  times: z.number().int().min(1).max(20).default(1).describe("같은 세트를 몇 번 반복했는지 (3x5면 times=3, reps=5)"),
  target: opt(z.string()).describe("계획값 '무게x횟수@RPE', 예 '160x3+@8'"),
  note: opt(z.string()),
});

const PlanItem = z.object({
  exercise_id: z.string(),
  set_type: SET_TYPE.default("work"),
  sets: z.number().int().min(1).max(20).default(1),
  reps: z.string().describe("'5', 최소 횟수 '3+', 범위 '8-12'"),
  rpe: opt(z.number().min(5).max(10)).describe("목표(상한) RPE. 3대는 필수"),
  weight_kg: opt(z.number()).describe("3대는 비우면 최신 기록으로 자동 계산"),
  note: opt(z.string()),
});

const PlanSession = z.object({
  date: z.string().describe("YYYY-MM-DD, 오늘 이후"),
  title: z.string().describe("예: 스쿼트 헤비"),
  items: z.array(PlanItem).describe("할 순서대로"),
  block: opt(z.string()),
  program_day: opt(z.string()).describe("예: W1D2"),
  notes: opt(z.string()),
});

const BaselineLift = z.object({
  lift: LIFT,
  weight_kg: z.number().gt(0),
  reps: z.number().int().min(1).max(20).describe("1RM이면 1"),
  rpe: opt(z.number().min(5).max(10)).describe("1RM이면 비움. 2회 이상이면 필수(한계였으면 10)"),
  date: opt(z.string()).describe("YYYY-MM-DD. 모르면 비움"),
});

const n = <T>(v: T | undefined) => (v === undefined ? null : v);
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/** Build the MCP server for one authenticated user (a new one per request: the server keeps no session state). */
export function buildServer(cfg: Config, db: Db, client: MongoClient | undefined, subject: string): McpServer {
  const tz = cfg.timezone ?? "Asia/Seoul";
  const publicUrl = cfg.publicUrl.replace(/\/+$/, "");
  const now = () => (cfg.clock ? cfg.clock() : new Date());
  const localDate = () => localNow(tz, now()).date;
  const mcp = new McpServer({ name: "deukgeuni", title: "득근이", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  const run = async (fn: (st: Store) => Promise<string> | string): Promise<string> => {
    if (!subject) throw new service.ServiceError("인증된 사용자가 없음");
    const st = new Store(new MongoBackend(db, subject, client));
    await recordUsage(db, subject, "mcp", tz);
    try {
      return await st.exclusive(async (s) => {  // assistants call tools in parallel; one user's calls run one at a time
        await service.seedFromTemplates(s);       // first contact from any app
        return fn(s);
      });
    } catch (e) {
      if (e instanceof WlError) return e.message.startsWith("[실패") ? e.message : `[실패] ${e.message}`;
      throw e;
    }
  };
  const tool = (name: string, description: string, annotations: object, shape: z.ZodRawShape,
                fn: (a: Record<string, any>) => Promise<string> | string) => // eslint-disable-line @typescript-eslint/no-explicit-any
    mcp.registerTool(name, { description, inputSchema: shape, annotations }, async (a: Record<string, unknown>) => text(await fn(a)));

  // ---------------------------------------------------------------- tools: state & knowledge
  tool("get_coaching_state", "프로필·상태(다음 세션, 미해결 질문)·현재 블록 문서를 한 번에 읽는다. 대화 시작 때 먼저 호출.", READ, {}, () => {
    const t = localNow(tz, now());
    const head = `오늘: ${t.date} (${coach.WEEK[weekday(t.date)]}) ${t.time}\n\n`;
    return run((st) => {
      const fresh = coach.isNew(st) ? "※ 새 사용자다. 먼저 반갑게 인사하고(득근이 소개 한두 줄), read_knowledge('skills/onboarding/SKILL.md')를 읽고 "
        + "3단계(프로필 인터뷰)부터 진행한다. 데이터 폴더·저장 방식 단계는 이미 준비됐으니 생략. "
        + "질문은 2–3개씩, 답을 받는 대로 save_onboarding으로 저장한다.\n\n" : "";
      return head + fresh + service.coachingState(st);
    });
  });

  tool("get_next_action", "지금 할 일: 결과 미보고 세션, 오늘 처방(무게 계산됨), 계획 필요, 쉬는 날을 우선순위대로 알려 주고 사용자에게 먼저 연락할 만한지 판단한다. 매일 예약해 부르거나 '오늘 뭐 해?'에 쓴다.",
    READ, {}, () => run((st) => coach.nextAction(st, localDate())));

  tool("save_onboarding", "온보딩 답을 프로필에 저장. 받은 답만 넣으면 되고, 아직 물을 것을 돌려준다. 3대 기록은 e1RM 기준으로 쓴다.", WRITE, {
    goal: opt(z.string()).describe("목표와 기한. 예: '6월까지 3대 500'"),
    goal_type: opt(z.enum(["powerbuilding", "powerlifting", "bodybuilding"])),
    experience: opt(z.string()), training_days: opt(z.string()), session_time: opt(z.string()), equipment: opt(z.string()),
    injuries: opt(z.string()).describe("없으면 '없음'. 저장해도 되는지 먼저 물을 것"),
    avoid: opt(z.string()), increment_kg: opt(z.number()).describe("바벨 최소 증량"),
    lifts: opt(z.array(BaselineLift)),
    lifts_unknown: z.boolean().default(false).describe("3대 기록을 전혀 모를 때 true"),
  }, (a) => {
    const answers = { goal: a.goal, experience: a.experience, training_days: a.training_days, session_time: a.session_time,
      equipment: a.equipment, injuries: a.injuries, avoid: a.avoid };
    return run((st) => coach.saveOnboarding(st, localDate(), answers, n(a.goal_type), n(a.increment_kg), a.lifts ?? [], a.lifts_unknown));
  });

  tool("get_link_code", "다른 앱(텔레그램 봇, 다른 채팅 앱)을 같은 계정에 연결할 일회용 코드를 만든다 (15분). 사용자가 '연결 코드 줘'라고 할 때.", WRITE, {},
    async () => {
      const code = await issueLinkCode(db, subject);
      return `연결 코드: ${code} (15분, 한 번만)\n- 텔레그램 득근이 봇: /connect ${code}\n`
        + "- 다른 채팅 앱: 득근이 커넥터를 추가하면 뜨는 연결 화면의 '내 기록 불러오기'에 입력";
    });

  tool("read_knowledge", "득근이 지식 문서 읽기: skills/<이름>/SKILL.md, docs/principles/…, docs/evidence/…, AGENTS.md. path를 비우면 목록.", READ,
    { path: z.string().default("") }, (a) => {
      try {
        return service.readKnowledge(a.path);
      } catch (e) {
        if (e instanceof service.ServiceError) return `[실패] ${e.message}`;
        throw e;
      }
    });

  tool("get_doc", "사용자 문서 읽기: profile.md, status.md, history.md, blocks/<이름>.md. path를 비우면 목록.", READ,
    { path: z.string().default("") }, (a) => run((st) => service.getDoc(st, a.path)));

  tool("update_doc", "사용자 문서 고치기. 일부만: find(문서에 한 번만 나오는 문구)와 replace. 전체를 새로 쓸 때만 content.", WRITE, {
    path: z.string(), content: opt(z.string()), find: opt(z.string()), replace: opt(z.string()), allow_shrink: z.boolean().default(false),
  }, (a) => run((st) => service.updateDoc(st, a.path, n(a.content), n(a.find), n(a.replace), a.allow_shrink)));

  // ---------------------------------------------------------------- tools: plan
  tool("plan_sessions", "앞으로 할 세션을 종목까지 등록(같은 날짜의 계획은 교체). 한 주나 블록을 한 번에 넣을 수 있고, 하나라도 문제가 있으면 전부 저장하지 않는다. 지나친 증량과 통증 있는 종목의 증량은 거절된다.", WRITE, {
    sessions: z.array(PlanSession),
    override_reason: opt(z.string()).describe("무거워서 거절된 처방을 사용자가 이유를 듣고도 원할 때만"),
  }, (a) => run((st) => coach.planSessions(st, localDate(), a.sessions.map(fillSession), n(a.override_reason))));

  tool("adjust_plan", "계획 조정. move: date의 세션을 to_date로(지난 세션이면 '못 함'도 기록). skip: 건너뜀. deload: date부터 to_date까지(기본 7일) 세트 절반·RPE 7 이하.", WRITE, {
    action: z.enum(["move", "skip", "deload"]), date: z.string().describe("YYYY-MM-DD 또는 session_id"),
    to_date: opt(z.string()), reason: opt(z.string()),
  }, (a) => {
    if (a.action === "move") {
      if (!a.to_date) return "[실패] move에는 to_date가 필요";
      return run((st) => coach.moveSession(st, localDate(), a.date, a.to_date, n(a.reason)));
    }
    if (a.action === "skip") return run((st) => coach.skipSession(st, a.date, n(a.reason)));
    return run((st) => coach.deload(st, localDate(), a.date, n(a.to_date)));
  });

  tool("report_pain", "통증·부상을 기록하거나(그 종목의 증량이 멈춤) resolved=true로 해제한다. 건강 정보라 사용자가 저장에 동의했을 때만 부른다.", WRITE, {
    area: z.string().describe("부위. 예: '왼쪽 어깨'. 해제할 때는 기록된 이름 그대로"),
    user_agreed: z.boolean().describe("저장해도 된다고 사용자가 답했으면 true"),
    severity: opt(z.number().int().min(1).max(10)),
    exercise_ids: opt(z.array(z.string())).describe("아픈 동작이 들어가는 운동"),
    resolved: z.boolean().default(false), note: opt(z.string()),
  }, (a) => {
    if (!a.user_agreed) return "[실패] 저장하지 않음. 사용자에게 통증 기록을 남겨도 되는지 먼저 물을 것";
    return run((st) => coach.reportPain(st, localDate(), a.area, n(a.severity), n(a.exercise_ids), a.resolved, n(a.note)));
  });

  // ---------------------------------------------------------------- tools: records
  tool("find_exercise", "운동 이름·별칭으로 exercise_id 찾기 (예: '티바', '벤치'). 비우면 전체 목록.", READ,
    { text: z.string().default("") }, (a) => run((st) => service.findExercise(st, a.text)));

  tool("add_exercise", "운동 사전에 새 운동 추가. exercise_id는 영문 snake_case.", WRITE, {
    exercise_id: z.string(), name_ko: z.string(),
    pattern: z.enum(["스쿼트", "힌지", "수평밀기", "수직밀기", "수평당기기", "수직당기기", "런지", "고립"]),
    primary_muscles: z.string(), increment_kg: z.number(), category: z.enum(["대회종목", "변형", "보조"]).default("보조"),
    equipment: opt(z.string()), load_type: z.enum(["중량", "맨몸", "맨몸+추가", "어시스트"]).default("중량"),
    secondary_muscles: opt(z.string()), aliases: opt(z.string()),
  }, (a) => {
    const order = ["exercise_id", "name_ko", "pattern", "primary_muscles", "increment_kg", "category", "equipment", "load_type", "secondary_muscles", "aliases"];
    const fields = Object.fromEntries(order.filter((k) => a[k] !== null && a[k] !== undefined).map((k) => [k, a[k]]));
    return run((st) => service.addExercise(st, fields));
  });

  tool("log_sets", "한 종목의 세트들을 기록. 그 날짜 세션이 없으면 만들고, 계획(planned) 세션이면 완료로 바꾼다. 결과로 그날 요약(e1RM), 처방과 다른 점, 남은 종목을 돌려준다. 계획이 있으면 target은 비워도 채워진다.", WRITE, {
    date: z.string().describe("YYYY-MM-DD"), exercise_id: z.string(), sets: z.array(SetInput),
    session_title: opt(z.string()), block: opt(z.string()), program_day: opt(z.string()),
    allow_duplicate: z.boolean().default(false).describe("똑같은 세트를 실제로 더 했을 때만 true"),
  }, (a) => run((st) => service.logSets(st, a.date, a.exercise_id, a.sets, n(a.session_title), n(a.block), n(a.program_day),
    a.allow_duplicate, localDate())));

  tool("edit_set", "기록된 세트 수정 (예: reps 4→6 정정). changes 예: {\"reps\": 6, \"note\": \"정정\"}. 변경 전후를 돌려준다.", WRITE, {
    session_id: z.string(), exercise_id: z.string(), set_no: z.number().int(),
    changes: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
  }, (a) => run((st) => service.editSet(st, a.session_id, a.exercise_id, a.set_no, a.changes)));

  tool("delete_set", "세트 삭제. 사용자에게 확인을 받은 뒤 confirm=true로만 실행된다.", DELETE, {
    session_id: z.string(), exercise_id: z.string(), set_no: z.number().int(), confirm: z.boolean().default(false),
  }, (a) => run((st) => service.deleteSet(st, a.session_id, a.exercise_id, a.set_no, a.confirm)));

  tool("set_session", "세션 만들기·수정: 계획(planned)/완료(done)/건너뜀(skipped), 메모, 제목, 블록·주차. 없는 날짜면 새로 만든다.", WRITE, {
    date_or_session_id: z.string(), status: opt(z.enum(["planned", "done", "skipped"])), notes: opt(z.string()),
    title: opt(z.string()), block: opt(z.string()), program_day: opt(z.string()),
  }, (a) => run((st) => service.setSession(st, a.date_or_session_id, n(a.status), n(a.notes), n(a.title), n(a.block), n(a.program_day))));

  // ---------------------------------------------------------------- tools: read & compute
  tool("get_session", "그 날짜(또는 session_id) 세션의 세트 요약과 세트별 e1RM. 비우면 가장 최근 완료 세션.", READ,
    { date: z.string().default("") }, (a) => run((st) => service.getSession(st, a.date || null)));

  tool("exercise_history", "종목별 최근 세트 기록 (보조운동 무게 정할 때).", READ,
    { exercise_id: z.string(), limit: z.number().int().default(30) }, (a) => run((st) => service.exerciseHistory(st, a.exercise_id, a.limit)));

  tool("e1rm", "e1RM 추이와 현재 추정치(최근 21일 중앙값, 최고). lift를 비우면 3대 전체와 합계.", READ,
    { lift: z.string().default(""), all_history: z.boolean().default(false) }, (a) => run((st) => service.e1rmTrend(st, a.lift || null, a.all_history)));

  tool("prescribe", "3대 처방 무게: 탑세트 기준 e1RM + 개인 RPE 보정으로 '무게 × 횟수 @RPE'를 계산하고 근거 세트를 보여 준다. 3대 무게는 반드시 이 도구로 정한다.", READ, {
    lift: LIFT, reps: z.number().int(), rpe: z.number(), step: opt(z.number().gt(0)).describe("비우면 운동 사전의 증량 단위"),
  }, (a) => run((st) => service.prescribe(st, a.lift, a.reps, a.rpe, n(a.step))));

  tool("load_from_e1rm", "e1RM 숫자를 직접 넣어 처방 무게 계산 (보조운동 등 3대 외).", READ, {
    e1rm_kg: z.number(), reps: z.number(), rpe: z.number(), step: z.number().default(5),
  }, (a) => run(() => service.loadFromE1rm(a.e1rm_kg, a.reps, a.rpe, a.step)));

  tool("fatigue_check", "피로 신호 판정(같은 무게 RPE 연속 상승, 탑세트 e1RM 연속 하락, 백오프 미달)과 통증 메모. 피로를 말하기 전에 반드시 호출. '없음'이면 피로 얘기를 하지 않는다.", READ, {},
    () => run((st) => service.fatigueCheck(st, localDate())));

  tool("adherence_check", "계획 이행 점검: 처방보다 무거운 세트, RPE 상한 초과, 목표 횟수 미달, 건너뛴·미보고 세션, RPE 없는 세트. 이탈 피드백의 근거로 쓴다.", READ,
    { days: z.number().int().default(28) }, (a) => run((st) => service.adherenceCheck(st, a.days, localDate())));

  tool("weekly_volume", "근육별 주간 세트(주동근 1.0 + 보조근 0.5). weeks로 추이, end로 기준일(YYYY-MM-DD).", READ, {
    weeks: z.number().int().default(1), end: z.string().default(""), min_rpe: z.number().default(0),
  }, (a) => run((st) => service.weeklyVolume(st, a.weeks, a.end || null, a.min_rpe, localDate())));

  // ---------------------------------------------------------------- tools: my data
  tool("get_export_link", "내 기록 전체를 파일(zip: CSV와 문서)로 받는 링크를 만든다 (10분). 링크를 가진 사람은 누구나 받을 수 있으니 본인에게만 전한다.", WRITE, {},
    async () => `${publicUrl}/export?t=${await issueExport(db, subject)}\n10분 동안 받을 수 있어요. 다른 사람에게 보내지 마세요.`);

  tool("get_import_link", "예전 기록(wl.py 데이터 폴더, 예: GitHub 데이터 레포를 Download ZIP한 파일)을 이 계정으로 가져오는 업로드 링크를 만든다 (30분, 한 번만). 사용자가 예전 기록을 옮기고 싶다고 할 때. 이미 세트 기록이 있으면 페이지에서 덮어쓰기를 체크해야 한다.", WRITE, {},
    async () => `${publicUrl}/import?t=${await issueImport(db, subject)}\n30분 동안 한 번 쓸 수 있어요. 데이터 폴더를 zip으로 올리면 이 계정의 기록이 그 내용으로 바뀌어요. 다른 사람에게 보내지 마세요.`);

  tool("delete_my_data", `내 계정과 기록을 전부 지운다. 되돌릴 수 없다. 먼저 get_export_link를 권하고, 사용자가 직접 '${DELETE_PHRASE}'라고 말했을 때만 그 말을 confirm_phrase에 넣는다.`, DELETE,
    { confirm_phrase: z.string().default("") }, async (a) => {
      if (a.confirm_phrase.trim() !== DELETE_PHRASE)
        return `[확인 필요] 운동 기록, 계획, 통증 기록, 프로필, 연결된 앱 로그인까지 모두 지워지고 되돌릴 수 없음. `
          + `먼저 내려받기(get_export_link)를 권하고, 그래도 원하면 사용자에게 '${DELETE_PHRASE}'라고 답해 달라고 할 것`;
      const st = new Store(new MongoBackend(db, subject, client));
      const removed = await st.backend.lock(() => deleteAll(db, subject));
      return `모두 지웠어요 (세트 ${removed.sets}개, 문서 ${removed.docs}개). 이 앱의 연결도 끊겼어요.`;
    });

  // ---------------------------------------------------------------- resources
  for (const rel of service.knowledgeFiles()) {
    mcp.registerResource(rel, `deukgeuni://knowledge/${rel}`, { description: "득근이 지식 문서", mimeType: "text/markdown" },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: service.readKnowledge(rel) }] }));
  }
  mcp.registerResource("내 코칭 상태", "deukgeuni://me/state", { description: "프로필 + 상태 + 현재 블록", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: await run((st) => service.coachingState(st)) }] }));

  // ---------------------------------------------------------------- prompts
  const skillPrompt = (skill: string, ask: string) =>
    `득근이로 행동해. 먼저 get_coaching_state로 내 상태를 읽고, read_knowledge('skills/${skill}/SKILL.md') 절차를 따라. `
    + `수치는 도구로 계산해.\n\n${ask}`;
  const prompt = (t: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text: t } }] });
  mcp.registerPrompt("start", { title: "득근이 시작", description: "득근이 지침 전체와 내 상태로 대화를 시작" },
    () => prompt("아래 지침대로 득근이가 되어 줘. 그다음 get_coaching_state로 내 상태를 읽고, 다음 세션을 짧게 알려 줘.\n\n" + service.readKnowledge("AGENTS.md")));
  mcp.registerPrompt("today", { title: "오늘 루틴", description: "오늘 처방과 워밍업" },
    () => prompt(skillPrompt("daily-session", "get_next_action으로 오늘 할 일을 확인하고 루틴을 알려 줘.")));
  mcp.registerPrompt("log", { title: "기록하기", description: "방금 한 운동 기록", argsSchema: { workout: z.string() } },
    (a) => prompt(skillPrompt("log-workout", `이거 기록해 줘: ${a.workout}`)));
  mcp.registerPrompt("weekly_review", { title: "주간 점검", description: "이번 주 진행·피로 신호·다음 주 조정" },
    () => prompt(skillPrompt("weekly-review", "이번 주 점검해 줘.")));
  mcp.registerPrompt("reschedule", { title: "일정 조정", description: "빠진 날 재배치", argsSchema: { situation: z.string() } },
    (a) => prompt(skillPrompt("reschedule", `일정 조정해 줘: ${a.situation}`)));

  return mcp;
}

type PlanSessionArg = z.infer<typeof PlanSession>;

function fillSession(s: PlanSessionArg): coach.PlanSessionIn {
  return {
    date: s.date, title: s.title, block: n(s.block), program_day: n(s.program_day), notes: n(s.notes),
    items: s.items.map((i) => ({ exercise_id: i.exercise_id, set_type: i.set_type, sets: i.sets, reps: i.reps,
      rpe: n(i.rpe), weight_kg: n(i.weight_kg), note: n(i.note) })),
  };
}
