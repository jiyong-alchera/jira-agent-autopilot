# jira-agent-autopilot

Jira 카드를 자동 탐지해 **Claude로 개발 → PR 생성 → 카드 완료처리**까지 반자동으로 수행하는
루프 자동화 도구와, 이를 설정·제어·모니터링하는 로컬 웹 대시보드입니다.

특정 repo나 Jira 프로젝트에 묶이지 않고, **설정만 바꾸면 어떤 GitHub repo / Jira 프로젝트에도** 재사용할 수 있습니다.
**여러 프로젝트를 동시에 등록·운용**할 수 있으며(각 프로젝트가 자체 repo·Jira·자격증명 보유), 한 루프가 매 주기 모든 프로젝트를 순회합니다.

> 상세 동작·설정·API·트러블슈팅은 [`DOCUMENTATION.md`](./DOCUMENTATION.md), CLI 운용은 [`LOOP-GUIDE.md`](./LOOP-GUIDE.md) 참고.

## 동작 개요

```
[Jira 카드: claude-work 라벨 + 담당자=나 + 상태≠완료]
   │  plan 루프  →  Claude가 카드 검토 → 질문 코멘트 + claude-planned 라벨
   ▼
[담당자 답변 + claude-answered 라벨]   ← 대시보드에서 카드 펼쳐 답변/라벨 한 번에
   │  build 루프 →  진입 게이트(라벨+답변) 통과 시 개발 → (테스트 있으면 통과까지 수정)
   │             →  브랜치/커밋/푸시 → base 브랜치로 PR
   │             →  완료 요약 기입(라벨모드: 카드 설명 하단) → 완료 상태로 전환(탐지 제외)
```

- 중간 실패는 카드별 재시도/백오프 후 `claude-failed` 라벨로 격리, 완료/실패는 Slack 알림(설정 시).
- Slack 알림 메시지의 버튼으로 **병합·이어서 진행·재실행을 원격 수행**(설정 시). Socket Mode 라 포트를 열지 않는다 — DOCUMENTATION.md 7.5 참고.
- 탐지는 대시보드 백엔드의 Jira REST 를 우선 사용하고(결정적·저비용), 실패 시 claude(+MCP)로 폴백합니다.

## 구성

| 경로 | 역할 |
|------|------|
| `run-jira-agent.sh` | 카드 1개를 plan/build 로 처리 (카드별 `repos/<repo>-<키>` 디렉토리, 병렬·멱등성 락) |
| `detect-cards.sh` | 대상 카드 탐지 (REST 우선, claude+MCP 폴백) |
| `lib-engine.sh` | LLM 엔진 추상화 — `claude`/`codex`/`gemini` 중 선택(프로젝트별·전역 기본값), 위 스크립트가 공유 |
| `loop-plan.sh` / `loop-build.sh` | 주기적으로 탐지 후 카드별 병렬 실행(동시 상한), `RUN_ONCE` 즉시 1회 지원 |
| `run-sentry-loop.js` | **Sentry 에러 자동 처리** — 기준에 맞는 Sentry 이슈를 「Sentry 작동 업무 처리」 에픽 하위 카드로 만들고 연속 개발(자동 병합)로 수정·병합. 처리 시작·병합 완료·중단, 병합 뒤 배포(Sentry release) 확인 후 해결·재발은 기존 웹훅과 Sentry 채널 웹훅에 동시 알림(DOCUMENTATION 4.3e) |
| `run-epic-loop.js` | **연속 개발** — 한 상위 카드(에픽·워크스트림)의 **내게 할당된** 미완료 하위 태스크를 Jira 순위(Rank)순으로(기본 한 건씩, '추가 동시 실행' 수만큼 함께) 개발→PR→리뷰 승인→병합 대기(선행 `is blocked by` 카드가 남은 카드는 건너뜀) |
| `render-claude-stream.js` | claude stream-json → 사람이 읽는 실행 전사 + 결과 추출 |
| `dashboard/` | React + Express 로컬 대시보드 (설정·토큰·제어·모니터링·카드 등록/답변 등) |
| `LOOP-GUIDE.md` | 루프 사용 가이드 |

## 대시보드 주요 기능

- **화면 구성**: 상단 버튼으로 홈(부하 · 진행 중인 에픽 · 연속 개발) · 루프 제어 · Sentry 자동 처리 · 프로젝트 · 활성화된 작업 · 단일 작업(티켓 한 장 계획·개발·리뷰 바로 실행) · 처리 이력 · 실시간 로그 · 콘솔 · 실행 장비 화면을 오갑니다(주소 `/#loops` 처럼 바로 열 수 있음).
- **루프 제어**: plan/build 시작·중지, **전체 즉시 실행**(준비된 모든 카드 1회), 실행 상태(pidfile 기반 — 백엔드 재시작 후에도 복구).
- **Jira 카드 등록**: 이슈 타입·상위(에픽 드롭다운/직접 키, 계층 사전검증)·이미지 첨부로 카드 생성, `claude-work` 라벨+본인 할당 옵션. **러프 설명을 Claude가 배경/요구사항/완료조건으로 정리**.
- **카드 상태**: 단계(plan대기/답변대기/build대기/실패/완료) 표. 행을 펼치면 원문·코멘트 열람, **답변(인용 답글) 작성 + claude-answered 라벨**, **이 카드만 즉시 실행**, **엔진 실행 로그**(도구 호출/메시지/결과, 3초 갱신) 확인.
  - build 실행 시 **`🔁 승인까지`** 를 켜면 개발 → PR 생성 후 **그 PR 이 리뷰 승인될 때까지 '리뷰 → 반영 → 재리뷰'** 를 자동 반복한다(최대 5회, 회차마다 Slack 알림, 'PR 목록'에서 중지 가능).
- **진행 중인 에픽(전 프로젝트)**: 돌고 있거나 멈춘 연속 개발을 에픽별로 모아 **지금 어떤 하위 카드가 어느 단계인지** 5초마다 보여준다. 에픽 키를 누르면 Jira 의 그 에픽이 새 탭으로 열리고, **[열기]** / 카드 행 클릭으로 아래 연속 개발 패널이 그 에픽(·카드)으로 바로 전환된다.
- **📈 오토파일럿 부하**: 오토파일럿이 띄운 작업만 카드별로 CPU·메모리·프로세스 수·무거운 프로세스를 보여 주고, 시스템 load·메모리 여유·스왑과 30분 추이, 과부하 경고, 러너 없이 남은 테스트 프로세스(고아)를 알린다. 고아는 러너 종료·병합 뒤 자동 정리되고 남은 것은 [정리] 버튼으로 종료한다.
- **에픽 연속 개발**: 상위 카드 + 대상 repo 를 고르면 그 **내게 할당된 미완료 하위 태스크를 Jira 순위(Rank)순으로**(담당자가 남이거나 비어 있는 카드는 안 보이고 처리도 안 함)(기본 한 건씩, 추가 동시 실행 0~4 설정 시 선행 없는 카드를 함께) 자동 처리한다(선행 카드가 남은 카드는 건너뜀) —
  라벨 부여 → plan(질문) → **plan 의 제안 답변 자동 채택** → 개발·PR → **승인까지 리뷰 루프** → **사용자가 PR 을 모두 병합하면 다음 태스크**.
  상위 카드 본문(설계안)이 모든 하위 태스크의 프롬프트에 주입돼 설계 방향이 일관되게 유지된다.
  대상은 **에픽 계층 카드면 무엇이든** 되며, 그 계층 이름은 프로젝트를 따른다 — EKYB·FSIF 는 '에픽', PHYS 는 '워크스트림'.
  사람의 필수 개입은 **PR 병합 하나**이며, 어느 단계든 실패하면 멈추고 알림을 보낸 뒤 **[이어서 진행]** 으로 그 지점부터 재개한다.
  패널 안에서 **진행 로그(`loop-epic.log`)와 현재 태스크의 엔진 실행 로그**를 3초 간격으로 볼 수 있고, **PR 목록에서 개별·선택·전체 병합**을 바로 할 수 있다.
  **'리뷰 승인 후 자동 병합'**(기본 꺼짐)을 켜면 승인된 PR 을 지정 시간(기본 60분) 뒤 자동 병합해 완전 무인으로 돌릴 수도 있다.
  **'중단 시 자동 재시도'**(기본 꺼짐)를 켜면 토큰(사용량 한도) 소진처럼 시간이 지나면 풀리는 중단을 해제 시각에 맞춰 자동 재개한다.
  **'base 충돌 시 자동 해소·재푸시'**(기본 꺼짐)를 켜면 병합 대기 중 충돌난 PR 을 지정 시간(기본 15분) 뒤 rebase 로 해소·검증·force-push 하고 승인 무효화 후 재리뷰까지 이어간다 — 대시보드·Slack 버튼으로 즉시 시킬 수도 있다.
- **💬 오토파일럿 콘솔**(`/console`): 오토파일럿에게 말로 지시하고 답을 받는다(엔진 기본 `claude`. **이름 갈래** — 같은 이름이면 같은 세션을 이어 쓰고 기록이 계속 남음, Muse 는 `muse`. 활성 프로젝트 레포 코드를 읽기 전용으로 참조). 화면 요소 ID·HTTP 규격을 `GET /api/console/manifest` 로 고정해 **Muse 같은 에이전트 앱이 화면이나 API 로 붙을 수 있다** — 휴대폰 → 에이전트 앱 → 콘솔 → 오토파일럿. 상세는 `DOCUMENTATION.md` 7.6.
- **처리 이력**: 처리한 카드/시각/결과/PR·브랜치 기록 표.
- **실시간 로그**: `loop-plan/build/review/epic.log` tail + 비우기. 모든 섹션은 접기/펼치기, 핫리로드(`npm run dev`) 지원.

## 빠른 시작

대시보드로 운용하는 것을 권장합니다:

```bash
cd dashboard
npm install
npm start          # http://localhost:4317  (프론트 수정 시 브라우저 자동 새로고침)
npm run dev        # 개발 모드: 백엔드 자동 재시작(nodemon) + 라이브 리로드
npm test           # 단위 테스트 (node:test, 무설치) — lib.js 순수 로직·프로젝트 스토어
```

대시보드에서 1) 자격증명 입력 → 2) 프로젝트 설정(대상 repo·Jira 프로젝트 등) → 3) work.env 편집 →
4) 루프 시작 → 5) 카드 상태·로그 모니터링.

수동(CLI) 실행은 `LOOP-GUIDE.md` 참고.

## 사전 준비

- `claude` (Claude Code CLI) 설치 + 로그인, `claude mcp add atlassian` 인증 (루프 내 Jira 작업용)
  - (선택) 다른 엔진을 쓰려면 해당 CLI 설치·로그인: `codex`(OpenAI) 또는 `gemini`(Google). 프로젝트 설정의 **LLM 엔진**에서 선택
- `gh auth login` (PR 생성용)
- Node.js ≥ 18 (대시보드 + claude 실행 전사 렌더러)
- Atlassian 이메일 + API 토큰 (대시보드의 카드 조회·REST 탐지·카드 등록/답변용 — 자격증명 섹션에 입력)
- (선택) Slack Incoming Webhook (처리 완료/실패 알림)
- (선택) Slack App-Level Token (`xapp-`, Socket Mode) — 알림 버튼으로 원격 병합·재개까지 하려면 필요

## 설정 항목 (환경변수 / 대시보드 공통)

`REPO_URL`, `BASE_BRANCH`, `PROJECT_KEY`, `ASSIGNEE_EMAIL`, `ASSIGNEE_NAME`,
`ENGINE`(기본 claude · codex/gemini 선택 가능), `MODEL`(비우면 엔진 기본 모델),
`TRIGGER_MODE`(기본 label), `TRIGGER_LABEL`(기본 claude-work), `TRIGGER_TEXT`(text 모드 레거시),
`DONE_STATUS`(기본 DEV COMPLETED), `PLANNED_LABEL`(기본 claude-planned),
`ANSWERED_LABEL`(기본 claude-answered), `FAILED_LABEL`(기본 claude-failed), `SKIP_LABEL`(기본 claude-skip — 붙은 카드는 자동화가 건너뜀), `MAX_RETRIES`(기본 3),
`ENV_SRC`(기본 work.env), `CLONE_BASE`(기본 repos/), `LOOP_INTERVAL`(기본 3600),
`MAX_PARALLEL`(기본 3), `TEST_CMD`/`BUILD_CMD`(미설정 시 자동 감지),
`PROJECT_RULES_INSTR`(대시보드 설정 '프로젝트 규칙' — 모든 에이전트·리뷰 프롬프트에 붙는 프로젝트 공통 규칙),
`ANTHROPIC_API_KEY`, `GH_TOKEN`, `SLACK_WEBHOOK_URL`(설정 시 처리 완료/실패 알림)

## 보안

- `work.env`, `dashboard/config.json`, `dashboard/credentials.json`, `*.log`, `repos/`, `node_modules/`,
  `history.jsonl`, `loop-*.pid`, `agent-logs/` 는 `.gitignore` 로 커밋에서 제외됩니다.
- 토큰(Anthropic/GitHub/Atlassian/Slack)은 `dashboard/credentials.json`(권한 600)에 로컬 저장되며 UI 에선 마스킹됩니다.
- `work.env` 는 대상 repo 로 복사되며, clone 의 `.git/info/exclude` 에 자동 등록되어 실수로 커밋되지 않습니다.
- 대시보드는 기본으로 모든 주소에서 접속을 받고 인증이 없습니다. 콘솔은 이 PC 사용자 권한으로 claude 를 실행하므로, 믿을 수 없는 네트워크에서는 `HOST=127.0.0.1` 또는 `CONSOLE_TOKEN` 을 켜세요.
