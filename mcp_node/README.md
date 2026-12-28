# 득근이 MCP 서버 — TypeScript 판

`mcp_server/`(Python)와 같은 MCP 서버를 TypeScript로 옮긴 것. Cloudflare Workers와 Node 어디서든 돈다.

- **같은 것**: 도구 26개, 프롬프트 5개, 리소스(지식 문서 + 내 상태), 서버 안내문, OAuth(자동 등록 + PKCE + 연결 화면), 개인 토큰
- **같은 데이터베이스**: 컬렉션·필드가 Python 서버와 같다. 텔레그램 봇(Python)과 한 MongoDB를 같이 쓰고, Python 쪽에서 발급한 토큰·연결 코드도 그대로 통한다
- **같은 답**: 계산·기록·계획 코드의 출력이 Python과 글자까지 같다 (`tests/parity`)
- **다른 것**: 세션을 기억하지 않는다(요청마다 새로 처리, JSON 응답). 서버리스(Workers, Cloud Run)에 맞춘 것. 내보내기 zip은 압축 없이 묶는다
- **더 있는 것**: `get_import_link` 도구와 `/import` 업로드 페이지. 예전 데이터 폴더(wl.py 형식, csv 또는 jsonl)를 zip으로 올리면 그 계정으로 옮긴다. Python의 `python -m bot import-user`와 같은 결과이고, 서버 밖에서 DB 연결 문자열을 쓸 필요가 없다

```
src/
  model.ts estimate.ts coach.ts service.ts   기록·계산·코칭 규칙 (scripts/wlcore 그대로)
  store.ts                                   사용자별 저장소 (MongoDB, 사용자 잠금)
  oauth.ts accounts.ts                       로그인, 연결 코드, 내보내기·가져오기 링크, 삭제
  importer.ts unzip.ts                       예전 데이터 폴더 가져오기 (zip 읽기, csv 읽기)
  server.ts                                  MCP 도구·프롬프트·리소스
  app.ts                                     HTTP 경로 (Web 표준 Request/Response)
  worker.ts  node.ts                         Cloudflare Workers / Node 진입점
scripts/gen-knowledge.mjs                    AGENTS.md, docs/, skills/, templates/를 코드에 묶음 (Workers에는 파일이 없다)
```

## 테스트

```bash
cd mcp_node && npm install && npm test
```
- `tests/mcp.test.ts`: `tests/test_mcp.py`와 같은 흐름. 인증 없는 요청 거부, 메타데이터, 클라이언트 등록, PKCE 로그인(틀린 코드 포함), 토큰 교환, 도구·프롬프트·리소스, 갱신 토큰 교체, 해제, 사용자 분리, 개인 토큰, 무차별 대입 차단, 온보딩부터 첫 기록·내보내기·삭제, 동시 기록, 프로세스 사이 잠금
- `tests/parity.test.ts`: `tests/parity/scenarios.json`의 기록·계획·통증·온보딩·문서 작업을 TypeScript로 돌려 Python 결과(`expected.json`)와 비교. Python 코드나 시나리오를 바꾸면 `python3 mcp_node/tests/parity/run_py.py`로 다시 만든다
- 실제 기록으로 비교할 때(로컬에서만, 결과 파일을 레포에 두지 않는다): `run_py.py <시나리오> <출력> --data <데이터 폴더>`와 `tests/parity/run_ts.ts`의 `loadDataFolder`
- `tests/import.test.ts`: 가져오기 링크 → 업로드 페이지 → 기록·문서 확인, 한 번만 쓰기, 기존 기록 덮어쓰기 확인, 잘못된 파일. 실제 데이터 폴더로는 `WL_TEST_DATA=<데이터 폴더> npm test` (wl.py와 개수·문서 비교)
- DB는 메모리 가짜(`tests/fakedb.ts`)를 쓴다. 실제 MongoDB(Atlas) 연결은 배포할 때 확인한다

## Cloudflare Workers

처음 한 번 (계정 만들기, 결제, Atlas 설정은 사람이 한다):

1. **Cloudflare 계정**을 만든다. 처음에는 무료 플랜으로 충분하다
2. **MongoDB Atlas**: 클러스터의 Network Access에 `0.0.0.0/0`을 추가한다 (Workers는 고정 IP가 없다). 대신 Database Access에서 이 서버 전용 사용자를 만들고, 긴 비밀번호와 `deukgeuni` DB 하나에만 읽기·쓰기 권한을 준다. Connect → Drivers에서 연결 문자열을 복사한다
3. 이 폴더에서:
   ```bash
   npm install
   npx wrangler login                     # 브라우저에서 Cloudflare 로그인
   npx wrangler secret put WL_MONGO_URI   # 2의 연결 문자열 붙여 넣기 (파일에 적지 않는다)
   npx wrangler deploy                    # 끝에 https://deukgeuni-mcp.<계정>.workers.dev 주소가 나온다
   ```
4. 확인: `https://<주소>/healthz`가 `ok`, `https://<주소>/.well-known/oauth-authorization-server`가 JSON
5. **Claude 앱**: 커넥터 설정에서 커스텀 커넥터 추가 → `https://<주소>/mcp` → 연결 화면에서 기존 기록이면 연결 코드(텔레그램 봇 `/link` 또는 `python -m mcp_server issue-code --telegram-id <ID>`), 처음이면 새로 시작하기

알아 둘 것:
- `PUBLIC_URL`은 따로 정하지 않으면 workers.dev 주소를 쓴다. 내 도메인을 붙이면 `wrangler.toml`의 `PUBLIC_URL`을 그 주소로 바꾸고 다시 배포한다. 주소를 바꾸면 앱에서 커넥터를 다시 연결해야 한다
- 요청마다 MongoDB에 새로 연결한다 (Workers는 요청 사이에 연결을 다시 쓸 수 없다). `placement = smart`로 Worker를 DB 가까이에서 돌린다
- 무료 플랜은 요청당 CPU 10ms 제한이 있어 DB 연결·인증까지 넣으면 넘을 수 있다. 대시보드의 Workers 로그에 CPU 한도 초과가 보이면 유료 플랜(Workers Paid)으로 올린다
- 로그: `npx wrangler tail`
- 사용자 잠금은 MongoDB 임대(`locks`)로만 건다 (봇과 같은 방식)
- 같은 DB를 쓰는 Python MCP 서버(EC2)를 함께 띄워도 되지만, 앱에는 한 주소만 연결한다

## Node (EC2, Cloud Run, Fly.io, 로컬)

```bash
npm run build
PUBLIC_URL=https://bot.example.com WL_MONGO_URI=... npm start     # 127.0.0.1:8081, 앞단에 Caddy
```
- 환경변수는 Python 서버와 같다 (`PUBLIC_URL`, `WL_MONGO_URI`, `WL_MONGO_DB`, `MCP_PATH`, `TIMEZONE`, `SIGNUP_MODE`, `MCP_LISTEN_HOST`, `MCP_LISTEN_PORT`). `PORT`가 있으면 `0.0.0.0:$PORT`로 듣는다 (Cloud Run, Fly.io)
- Caddy 설정과 경로는 `deploy/Caddyfile` 그대로

## 관리 명령

연결 코드·개인 토큰 발급과 해제는 같은 DB를 쓰는 Python 명령을 그대로 쓴다: `python -m mcp_server issue-code | issue-token | list-tokens | revoke` (`docs/mcp.md`).
