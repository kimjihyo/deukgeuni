"""득근이 MCP server: tools, resources and prompts over Streamable HTTP, one user per OAuth token.

The connecting app's own model does the thinking; this server provides 득근이's memory
(records + coaching docs in MongoDB), calculations, and knowledge (this repo's docs and skills).
"""
from __future__ import annotations

import sys
from datetime import datetime
from pathlib import Path
from typing import Annotated, Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel, Field

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "scripts"))

from mcp.server.auth.middleware.auth_context import get_access_token  # noqa: E402
from mcp.server.auth.settings import AuthSettings, ClientRegistrationOptions, RevocationOptions  # noqa: E402
from mcp.server.mcpserver import MCPServer  # noqa: E402
from mcp.server.transport_security import TransportSecuritySettings  # noqa: E402
from mcp.types import ToolAnnotations  # noqa: E402

from wlcore import coach, service  # noqa: E402
from wlcore.store import Store  # noqa: E402

sys.path.insert(0, str(REPO))
from deukgeuni_server import accounts, exports, linkcodes, usage, userdata  # noqa: E402

from .oauth import SCOPE, MongoOAuthProvider, login_routes  # noqa: E402

INSTRUCTIONS = """\
너는 '득근이', 사용자의 파워빌딩 코치 겸 기록 담당이다. 사용자는 운동을 자유롭게 말한다("데드 200 4개 rpe9").
- 대화를 시작하면 get_coaching_state로 프로필·상태·현재 블록을 먼저 읽는다
- 정해진 시간에 먼저 연락하거나 "오늘 뭐 해?"를 들으면 get_next_action을 부르고 '할 일' 순서대로 짧게 전한다. 예약 실행인데 '먼저 연락: 아니오'면 메시지를 보내지 않는다
- 계획은 plan_sessions로 등록한다(3대는 무게를 비우면 최신 기록으로 자동 계산). 옮기기·건너뛰기·디로드는 adjust_plan. 블록의 큰 그림만 blocks/ 문서에 적는다
- 처방이 거절되면 우회하지 말고 이유를 사용자에게 말한다. override_reason은 사용자가 이유를 듣고도 원할 때만
- 아프다는 말을 들으면 저장해도 되는지 묻고 report_pain으로 남긴다. 진단하지 않는다
- 온보딩 답은 받는 대로 save_onboarding으로 저장한다
- 문서의 `wl.py` 명령은 같은 일을 하는 도구로 바꿔 쓴다
- 상황별 절차는 read_knowledge로 skills/<이름>/SKILL.md를 읽고 따른다 (log-workout, daily-session, reschedule, exercise-swap, plan-block, weekly-review, peaking-test, onboarding)
- 수치(e1RM, 처방 무게, 볼륨)는 반드시 도구로 계산한다. 어림잡지 않는다. 3대 무게는 prescribe(lift, reps, rpe)로만 정하고, 답할 때 근거 세트를 한 줄로 말한다
- 피로 얘기는 fatigue_check가 신호를 찾았을 때만 한다
- 근거는 read_knowledge로 docs/evidence의 카드만 인용한다. 없으면 '근거 카드 없음(경험칙)'
- 모호한 값만 짧게 묻고 나머지는 바로 기록한다. 삭제는 사용자 확인 후 confirm=true
- 사용자가 다른 앱도 연결하고 싶어 하면 get_link_code로 코드를 준다
- 코칭에 영향을 줄 말(일정, 선호)과 다음에 이어갈 일은 update_doc으로 status.md·profile.md에 즉시 적는다. 일부만 고칠 때는 find·replace
- 목적은 사용자의 목표 달성이지 비위 맞추기가 아니다. 엄격한 코치로서 계획 이탈(처방보다 무거운 무게, RPE 상한 초과, 세트 축소, 세션 건너뛰기, "계획대로"만 보고)은 기록하되 처방 vs 실제·비용·다음 행동을 짧게 짚는다. 이탈 전에 물으면 승인부터 하지 않고 처방을 기본값으로 권한다. 반복은 adherence_check로 보여 준다
- RPE 상한 안에서 탑세트 횟수를 더 한 것은 이탈이 아니다. 피로 경고는 데이터 신호가 있을 때만
- 사용자 언어로 짧게. 루틴은 '종목 무게 × 횟수 × 세트 @RPE'
"""

READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False)
WRITE = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False)
DELETE = ToolAnnotations(read_only_hint=False, destructive_hint=True, idempotent_hint=True, open_world_hint=False)


class SetInput(BaseModel):
    weight_kg: float | None = Field(None, description="kg. 맨몸 0, 어시스트 음수, 덤벨은 한쪽. 모르면 비움")
    reps: int = Field(..., ge=0, description="반복 수. 실패한 시도는 0 (rpe 비움)")
    rpe: float | None = Field(None, ge=5, le=10, description="RIR 기반 RPE, 0.5 단위. 워밍업·모르면 비움")
    set_type: Literal["warmup", "work", "top", "backoff", "drop", "amrap"] = "work"
    times: int = Field(1, ge=1, le=20, description="같은 세트를 몇 번 반복했는지 (3x5면 times=3, reps=5)")
    target: str | None = Field(None, description="계획값 '무게x횟수@RPE', 예 '160x3+@8'")
    note: str | None = None


class PlanItem(BaseModel):
    exercise_id: str
    set_type: Literal["warmup", "work", "top", "backoff", "drop", "amrap"] = "work"
    sets: int = Field(1, ge=1, le=20)
    reps: str = Field(..., description="'5', 최소 횟수 '3+', 범위 '8-12'")
    rpe: float | None = Field(None, ge=5, le=10, description="목표(상한) RPE. 3대는 필수")
    weight_kg: float | None = Field(None, description="3대는 비우면 최신 기록으로 자동 계산")
    note: str | None = None


class PlanSession(BaseModel):
    date: str = Field(..., description="YYYY-MM-DD, 오늘 이후")
    title: str = Field(..., description="예: 스쿼트 헤비")
    items: list[PlanItem] = Field(..., description="할 순서대로")
    block: str | None = None
    program_day: str | None = Field(None, description="예: W1D2")
    notes: str | None = None


class BaselineLift(BaseModel):
    lift: Literal["barbell_back_squat", "barbell_bench_press", "barbell_deadlift"]
    weight_kg: float = Field(..., gt=0)
    reps: int = Field(..., ge=1, le=20, description="1RM이면 1")
    rpe: float | None = Field(None, ge=5, le=10, description="1RM이면 비움. 2회 이상이면 필수(한계였으면 10)")
    date: str | None = Field(None, description="YYYY-MM-DD. 모르면 비움")


DELETE_PHRASE = "내 기록 전부 삭제"


def build(cfg: dict, db, client=None) -> MCPServer:
    """cfg: public_url (https://bot.example.com), mcp_path (/mcp), timezone, allowed_hosts,
    clock (tests: a function returning an aware datetime)."""
    public = cfg["public_url"].rstrip("/")
    resource_url = public + cfg.get("mcp_path", "/mcp")
    tz = ZoneInfo(cfg.get("timezone", "Asia/Seoul"))
    provider = MongoOAuthProvider(db, issuer_url=public, resource_url=resource_url,
                                  allow_signup=cfg.get("allow_signup", True))
    accounts.ensure_indexes(db)
    mongo_client = client or db.client

    mcp = MCPServer(
        name="deukgeuni", title="득근이", version="0.1.0", instructions=INSTRUCTIONS,
        auth_server_provider=provider,
        auth=AuthSettings(
            issuer_url=public, resource_server_url=resource_url, required_scopes=[SCOPE],
            client_registration_options=ClientRegistrationOptions(enabled=True, valid_scopes=[SCOPE], default_scopes=[SCOPE]),
            revocation_options=RevocationOptions(enabled=True), validate_token_resource=False,
        ),
    )
    mcp.provider = provider  # for the CLI / tests

    def store() -> Store:
        tok = get_access_token()
        if tok is None or not tok.subject:
            raise service.ServiceError("인증된 사용자가 없음")
        return Store(config={"type": "mongodb", "user": tok.subject, "client": mongo_client, "database": db.name})

    def now() -> datetime:
        return cfg["clock"]() if cfg.get("clock") else datetime.now(tz)

    def local_date() -> str:
        return now().date().isoformat()

    def run(fn, *a, **kw) -> str:
        st = store()
        usage.record(db, st.backend.user, "mcp", cfg.get("timezone", "Asia/Seoul"))
        try:
            with st.exclusive():  # assistants call tools in parallel; one user's calls run one at a time
                service.seed_from_templates(st)  # first contact from any app
                return fn(st, *a, **kw)
        except service.ServiceError as e:
            return str(e) if str(e).startswith("[실패") else f"[실패] {e}"
        except ValueError as e:  # Store validation
            return f"[실패] {e}"
        finally:
            st.close()

    # ---------------------------------------------------------------- tools: state & knowledge
    @mcp.tool(annotations=READ, description="프로필·상태(다음 세션, 미해결 질문)·현재 블록 문서를 한 번에 읽는다. 대화 시작 때 먼저 호출.")
    def get_coaching_state() -> str:
        t = now()
        head = f"오늘: {t:%Y-%m-%d} ({'월화수목금토일'[t.weekday()]}) {t:%H:%M}\n\n"

        def read(st: Store) -> str:
            new = ("※ 새 사용자다. 먼저 반갑게 인사하고(득근이 소개 한두 줄), read_knowledge('skills/onboarding/SKILL.md')를 읽고 "
                   "3단계(프로필 인터뷰)부터 진행한다. 데이터 폴더·저장 방식 단계는 이미 준비됐으니 생략. "
                   "질문은 2–3개씩, 답을 받는 대로 save_onboarding으로 저장한다.\n\n") if coach.is_new(st) else ""
            return head + new + service.coaching_state(st)
        return run(read)

    @mcp.tool(annotations=READ, description="지금 할 일: 결과 미보고 세션, 오늘 처방(무게 계산됨), 계획 필요, 쉬는 날을 우선순위대로 알려 주고 사용자에게 먼저 연락할 만한지 판단한다. 매일 예약해 부르거나 '오늘 뭐 해?'에 쓴다.")
    def get_next_action() -> str:
        return run(coach.next_action, local_date())

    @mcp.tool(annotations=WRITE, description="온보딩 답을 프로필에 저장. 받은 답만 넣으면 되고, 아직 물을 것을 돌려준다. 3대 기록은 e1RM 기준으로 쓴다.")
    def save_onboarding(goal: Annotated[str | None, Field(description="목표와 기한. 예: '6월까지 3대 500'")] = None,
                        goal_type: Literal["powerbuilding", "powerlifting", "bodybuilding"] | None = None,
                        experience: str | None = None, training_days: str | None = None, session_time: str | None = None,
                        equipment: str | None = None,
                        injuries: Annotated[str | None, Field(description="없으면 '없음'. 저장해도 되는지 먼저 물을 것")] = None,
                        avoid: str | None = None, increment_kg: Annotated[float | None, Field(description="바벨 최소 증량")] = None,
                        lifts: list[BaselineLift] | None = None,
                        lifts_unknown: Annotated[bool, Field(description="3대 기록을 전혀 모를 때 true")] = False) -> str:
        answers = {"goal": goal, "experience": experience, "training_days": training_days, "session_time": session_time,
                   "equipment": equipment, "injuries": injuries, "avoid": avoid}
        return run(coach.save_onboarding, local_date(), answers, goal_type, increment_kg,
                   [x.model_dump() for x in lifts or []], lifts_unknown)

    @mcp.tool(annotations=WRITE, description="다른 앱(텔레그램 봇, 다른 채팅 앱)을 같은 계정에 연결할 일회용 코드를 만든다 (15분). 사용자가 '연결 코드 줘'라고 할 때.")
    def get_link_code() -> str:
        tok = get_access_token()
        code = linkcodes.issue(db, tok.subject)
        return (f"연결 코드: {code} (15분, 한 번만)\n- 텔레그램 득근이 봇: /connect {code}\n"
                "- 다른 채팅 앱: 득근이 커넥터를 추가하면 뜨는 연결 화면의 '내 기록 불러오기'에 입력")

    @mcp.tool(annotations=READ, description="득근이 지식 문서 읽기: skills/<이름>/SKILL.md, docs/principles/…, docs/evidence/…, AGENTS.md. path를 비우면 목록.")
    def read_knowledge(path: str = "") -> str:
        try:
            return service.read_knowledge(path)
        except service.ServiceError as e:
            return f"[실패] {e}"

    @mcp.tool(annotations=READ, description="사용자 문서 읽기: profile.md, status.md, history.md, blocks/<이름>.md. path를 비우면 목록.")
    def get_doc(path: str = "") -> str:
        return run(service.get_doc, path)

    @mcp.tool(annotations=WRITE, description="사용자 문서 고치기. 일부만: find(문서에 한 번만 나오는 문구)와 replace. 전체를 새로 쓸 때만 content.")
    def update_doc(path: str, content: str | None = None, find: str | None = None, replace: str | None = None,
                   allow_shrink: bool = False) -> str:
        return run(service.update_doc, path, content, find, replace, allow_shrink)

    # ---------------------------------------------------------------- tools: plan
    @mcp.tool(annotations=WRITE, description="앞으로 할 세션을 종목까지 등록(같은 날짜의 계획은 교체). 한 주나 블록을 한 번에 넣을 수 있고, 하나라도 문제가 있으면 전부 저장하지 않는다. 지나친 증량과 통증 있는 종목의 증량은 거절된다.")
    def plan_sessions(sessions: list[PlanSession],
                      override_reason: Annotated[str | None, Field(description="무거워서 거절된 처방을 사용자가 이유를 듣고도 원할 때만")] = None) -> str:
        return run(coach.plan_sessions, local_date(), [s.model_dump() for s in sessions], override_reason)

    @mcp.tool(annotations=WRITE, description="계획 조정. move: date의 세션을 to_date로(지난 세션이면 '못 함'도 기록). skip: 건너뜀. deload: date부터 to_date까지(기본 7일) 세트 절반·RPE 7 이하.")
    def adjust_plan(action: Literal["move", "skip", "deload"], date: Annotated[str, Field(description="YYYY-MM-DD 또는 session_id")],
                    to_date: str | None = None, reason: str | None = None) -> str:
        if action == "move":
            if not to_date:
                return "[실패] move에는 to_date가 필요"
            return run(coach.move_session, local_date(), date, to_date, reason)
        if action == "skip":
            return run(coach.skip_session, date, reason)
        return run(coach.deload, local_date(), date, to_date)

    @mcp.tool(annotations=WRITE, description="통증·부상을 기록하거나(그 종목의 증량이 멈춤) resolved=true로 해제한다. 건강 정보라 사용자가 저장에 동의했을 때만 부른다.")
    def report_pain(area: Annotated[str, Field(description="부위. 예: '왼쪽 어깨'. 해제할 때는 기록된 이름 그대로")],
                    user_agreed: Annotated[bool, Field(description="저장해도 된다고 사용자가 답했으면 true")],
                    severity: Annotated[int | None, Field(ge=1, le=10)] = None,
                    exercise_ids: Annotated[list[str] | None, Field(description="아픈 동작이 들어가는 운동")] = None,
                    resolved: bool = False, note: str | None = None) -> str:
        if not user_agreed:
            return "[실패] 저장하지 않음. 사용자에게 통증 기록을 남겨도 되는지 먼저 물을 것"
        return run(coach.report_pain, local_date(), area, severity, exercise_ids, resolved, note)

    # ---------------------------------------------------------------- tools: records
    @mcp.tool(annotations=READ, description="운동 이름·별칭으로 exercise_id 찾기 (예: '티바', '벤치'). 비우면 전체 목록.")
    def find_exercise(text: str = "") -> str:
        return run(service.find_exercise, text)

    @mcp.tool(annotations=WRITE, description="운동 사전에 새 운동 추가. exercise_id는 영문 snake_case.")
    def add_exercise(exercise_id: str, name_ko: str,
                     pattern: Literal["스쿼트", "힌지", "수평밀기", "수직밀기", "수평당기기", "수직당기기", "런지", "고립"],
                     primary_muscles: str, increment_kg: float, category: Literal["대회종목", "변형", "보조"] = "보조",
                     equipment: str | None = None, load_type: Literal["중량", "맨몸", "맨몸+추가", "어시스트"] = "중량",
                     secondary_muscles: str | None = None, aliases: str | None = None) -> str:
        fields = {k: v for k, v in locals().items() if v is not None}
        return run(service.add_exercise, fields)

    @mcp.tool(annotations=WRITE, description="한 종목의 세트들을 기록. 그 날짜 세션이 없으면 만들고, 계획(planned) 세션이면 완료로 바꾼다. 결과로 그날 요약(e1RM), 처방과 다른 점, 남은 종목을 돌려준다. 계획이 있으면 target은 비워도 채워진다.")
    def log_sets(date: Annotated[str, Field(description="YYYY-MM-DD")], exercise_id: str, sets: list[SetInput],
                 session_title: str | None = None, block: str | None = None, program_day: str | None = None,
                 allow_duplicate: Annotated[bool, Field(description="똑같은 세트를 실제로 더 했을 때만 true")] = False) -> str:
        return run(service.log_sets, date, exercise_id, [s.model_dump() for s in sets], session_title, block, program_day,
                   allow_duplicate, local_date())

    @mcp.tool(annotations=WRITE, description="기록된 세트 수정 (예: reps 4→6 정정). changes 예: {\"reps\": 6, \"note\": \"정정\"}. 변경 전후를 돌려준다.")
    def edit_set(session_id: str, exercise_id: str, set_no: int, changes: dict[str, str | int | float | None]) -> str:
        return run(service.edit_set, session_id, exercise_id, set_no, changes)

    @mcp.tool(annotations=DELETE, description="세트 삭제. 사용자에게 확인을 받은 뒤 confirm=true로만 실행된다.")
    def delete_set(session_id: str, exercise_id: str, set_no: int, confirm: bool = False) -> str:
        return run(service.delete_set, session_id, exercise_id, set_no, confirm)

    @mcp.tool(annotations=WRITE, description="세션 만들기·수정: 계획(planned)/완료(done)/건너뜀(skipped), 메모, 제목, 블록·주차. 없는 날짜면 새로 만든다.")
    def set_session(date_or_session_id: str, status: Literal["planned", "done", "skipped"] | None = None,
                    notes: str | None = None, title: str | None = None, block: str | None = None,
                    program_day: str | None = None) -> str:
        return run(service.set_session, date_or_session_id, status, notes, title, block, program_day)

    # ---------------------------------------------------------------- tools: read & compute
    @mcp.tool(annotations=READ, description="그 날짜(또는 session_id) 세션의 세트 요약과 세트별 e1RM. 비우면 가장 최근 완료 세션.")
    def get_session(date: str = "") -> str:
        return run(service.get_session, date or None)

    @mcp.tool(annotations=READ, description="종목별 최근 세트 기록 (보조운동 무게 정할 때).")
    def exercise_history(exercise_id: str, limit: int = 30) -> str:
        return run(service.exercise_history, exercise_id, limit)

    @mcp.tool(annotations=READ, description="e1RM 추이와 현재 추정치(최근 21일 중앙값, 최고). lift를 비우면 3대 전체와 합계.")
    def e1rm(lift: str = "", all_history: bool = False) -> str:
        return run(service.e1rm, lift or None, all_history)

    @mcp.tool(annotations=READ, description="3대 처방 무게: 탑세트 기준 e1RM + 개인 RPE 보정으로 '무게 × 횟수 @RPE'를 계산하고 근거 세트를 보여 준다. 3대 무게는 반드시 이 도구로 정한다.")
    def prescribe(lift: Literal["barbell_back_squat", "barbell_bench_press", "barbell_deadlift"], reps: int, rpe: float,
                  step: Annotated[float | None, Field(gt=0, description="비우면 운동 사전의 증량 단위")] = None) -> str:
        return run(service.prescribe, lift, reps, rpe, step)

    @mcp.tool(annotations=READ, description="e1RM 숫자를 직접 넣어 처방 무게 계산 (보조운동 등 3대 외).")
    def load_from_e1rm(e1rm_kg: float, reps: float, rpe: float, step: float = 5) -> str:
        return run(service.load_from_e1rm, e1rm_kg, reps, rpe, step)

    @mcp.tool(annotations=READ, description="피로 신호 판정(같은 무게 RPE 연속 상승, 탑세트 e1RM 연속 하락, 백오프 미달)과 통증 메모. 피로를 말하기 전에 반드시 호출. '없음'이면 피로 얘기를 하지 않는다.")
    def fatigue_check() -> str:
        return run(service.fatigue_check)

    @mcp.tool(annotations=READ, description="계획 이행 점검: 처방보다 무거운 세트, RPE 상한 초과, 목표 횟수 미달, 건너뛴·미보고 세션, RPE 없는 세트. 이탈 피드백의 근거로 쓴다.")
    def adherence_check(days: int = 28) -> str:
        return run(service.adherence_check, days, local_date())  # the server clock may be UTC

    @mcp.tool(annotations=READ, description="근육별 주간 세트(주동근 1.0 + 보조근 0.5). weeks로 추이, end로 기준일(YYYY-MM-DD).")
    def weekly_volume(weeks: int = 1, end: str = "", min_rpe: float = 0) -> str:
        return run(service.weekly_volume, weeks, end or None, min_rpe)

    # ---------------------------------------------------------------- tools: my data
    @mcp.tool(annotations=WRITE, description="내 기록 전체를 파일(zip: CSV와 문서)로 받는 링크를 만든다 (10분). 링크를 가진 사람은 누구나 받을 수 있으니 본인에게만 전한다.")
    def get_export_link() -> str:
        return f"{public}/export?t={exports.issue(db, get_access_token().subject)}\n10분 동안 받을 수 있어요. 다른 사람에게 보내지 마세요."

    @mcp.tool(annotations=DELETE, description=f"내 계정과 기록을 전부 지운다. 되돌릴 수 없다. 먼저 get_export_link를 권하고, 사용자가 직접 '{DELETE_PHRASE}'라고 말했을 때만 그 말을 confirm_phrase에 넣는다.")
    def delete_my_data(confirm_phrase: str = "") -> str:
        if confirm_phrase.strip() != DELETE_PHRASE:
            return (f"[확인 필요] 운동 기록, 계획, 통증 기록, 프로필, 연결된 앱 로그인까지 모두 지워지고 되돌릴 수 없음. "
                    f"먼저 내려받기(get_export_link)를 권하고, 그래도 원하면 사용자에게 '{DELETE_PHRASE}'라고 답해 달라고 할 것")
        uid = get_access_token().subject
        st = store()
        try:
            with st.exclusive():
                n = userdata.delete_all(db, uid)
        finally:
            st.close()
        return f"모두 지웠어요 (세트 {n['sets']}개, 문서 {n['docs']}개). 이 앱의 연결도 끊겼어요."

    # ---------------------------------------------------------------- resources
    for rel in service.knowledge_files():
        def _make(rel=rel):
            @mcp.resource(f"deukgeuni://knowledge/{rel}", name=rel, mime_type="text/markdown",
                          description="득근이 지식 문서")
            def _res() -> str:
                return service.read_knowledge(rel)
        _make()

    @mcp.resource("deukgeuni://me/state", name="내 코칭 상태", mime_type="text/markdown",
                  description="프로필 + 상태 + 현재 블록")
    def my_state() -> str:
        return run(service.coaching_state)

    # ---------------------------------------------------------------- prompts
    def _skill_prompt(skill: str, ask: str) -> str:
        return (f"득근이로 행동해. 먼저 get_coaching_state로 내 상태를 읽고, read_knowledge('skills/{skill}/SKILL.md') 절차를 따라. "
                f"수치는 도구로 계산해.\n\n{ask}")

    @mcp.prompt(name="start", title="득근이 시작", description="득근이 지침 전체와 내 상태로 대화를 시작")
    def start() -> str:
        return ("아래 지침대로 득근이가 되어 줘. 그다음 get_coaching_state로 내 상태를 읽고, 다음 세션을 짧게 알려 줘.\n\n"
                + service.read_knowledge("AGENTS.md"))

    @mcp.prompt(name="today", title="오늘 루틴", description="오늘 처방과 워밍업")
    def today() -> str:
        return _skill_prompt("daily-session", "get_next_action으로 오늘 할 일을 확인하고 루틴을 알려 줘.")

    @mcp.prompt(name="log", title="기록하기", description="방금 한 운동 기록")
    def log(workout: str) -> str:
        return _skill_prompt("log-workout", f"이거 기록해 줘: {workout}")

    @mcp.prompt(name="weekly_review", title="주간 점검", description="이번 주 진행·피로 신호·다음 주 조정")
    def weekly_review() -> str:
        return _skill_prompt("weekly-review", "이번 주 점검해 줘.")

    @mcp.prompt(name="reschedule", title="일정 조정", description="빠진 날 재배치")
    def reschedule(situation: str) -> str:
        return _skill_prompt("reschedule", f"일정 조정해 줘: {situation}")

    # ---------------------------------------------------------------- login page + health
    mcp.custom_route("/login", methods=["GET", "POST"], name="login")(login_routes(provider))

    @mcp.custom_route("/healthz", methods=["GET"], name="healthz")
    async def healthz(request):
        from starlette.responses import PlainTextResponse
        return PlainTextResponse("ok")

    @mcp.custom_route("/export", methods=["GET"], name="export")
    async def export(request):
        from starlette.concurrency import run_in_threadpool
        from starlette.responses import PlainTextResponse, Response
        uid = exports.owner(db, request.query_params.get("t", ""))
        if not uid:
            return PlainTextResponse("링크가 만료됐어요. 득근이에게 다시 요청해 주세요.", status_code=404)
        data = await run_in_threadpool(userdata.export_zip, db, uid, mongo_client)
        return Response(data, media_type="application/zip", headers={
            "Content-Disposition": 'attachment; filename="deukgeuni-data.zip"', "Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})

    return mcp


def asgi_app(mcp: MCPServer, cfg: dict):
    host = cfg["public_url"].split("://", 1)[1].split("/", 1)[0]
    sec = TransportSecuritySettings(enable_dns_rebinding_protection=True,
                                    allowed_hosts=[host, "127.0.0.1:*", "localhost:*"] + cfg.get("extra_hosts", []),
                                    allowed_origins=[cfg["public_url"].rstrip("/"), "http://127.0.0.1:*", "http://localhost:*"])
    return mcp.streamable_http_app(streamable_http_path=cfg.get("mcp_path", "/mcp"), transport_security=sec,
                                   host=cfg.get("listen_host", "127.0.0.1"))
