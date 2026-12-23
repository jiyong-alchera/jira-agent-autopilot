# jira-agent-autopilot — 프로젝트 문서

Jira 카드를 자동으로 탐지해 **Claude가 개발 → PR 생성 → 카드 완료처리**까지 반자동으로 수행하는
루프 자동화 도구와, 이를 설정·제어·모니터링하는 로컬 웹 대시보드에 대한 상세 문서입니다.

> 이 문서는 "어떻게 동작하는가(구현)"와 "어떻게 쓰는가(사용)"를 함께 다룹니다.
> 빠르게 쓰기만 할 거면 [빠른 시작](#6-빠른-시작)부터, 원리를 알고 싶으면 [동작 흐름](#3-동작-흐름과-상태-머신)부터 보세요.

---

## 목차

1. [개요](#1-개요)
2. [전체 아키텍처](#2-전체-아키텍처)
3. [동작 흐름과 상태 머신](#3-동작-흐름과-상태-머신)
4. [구성 요소 상세](#4-구성-요소-상세)
5. [설정 레퍼런스](#5-설정-레퍼런스)
6. [빠른 시작](#6-빠른-시작)
7. [사용법](#7-사용법)
8. [인증 구조](#8-인증-구조)
9. [파일 구조](#9-파일-구조)
10. [보안](#10-보안)
11. [트러블슈팅](#11-트러블슈팅)
12. [알려진 한계와 향후 개선](#12-알려진-한계와-향후-개선)

---

## 1. 개요

### 무엇을 하는가

전용 트리거 라벨(`claude-work`, 기본 label 모드)이 붙고 본인에게 할당된 Jira 카드를 주기적으로 찾아서,
두 단계로 자동 처리합니다.

- **plan 단계**: Claude가 카드(설명 + 모든 코멘트)와 코드베이스를 검토하고, 구현 전에 필요한 질문을 카드에 코멘트로 남깁니다.
  코멘트는 카드 조회에 일부만 딸려 오므로 `listJiraIssueComments` 로 전부 읽게 하고, 담당자가 코멘트로 남긴 결정·보정(`[결정 …]` · `[보정 …]`)을 설명보다 우선합니다.
- **build 단계**: 담당자의 답변을 반영해 실제로 코드를 작성하고, 브랜치 생성 → 커밋 → 푸시 → PR 생성 →
  카드에 완료 요약을 남기고 카드 상태를 완료로 바꿉니다.

사람은 "카드를 만들고(`claude-work` 라벨을 붙이고)", "질문에 답하는" 두 가지만 하면 됩니다.

### 특징

- **멀티 프로젝트**: 여러 프로젝트(각자 repo·Jira·자격증명)를 동시에 등록·운용하며, 한 루프가 매 주기 모든 프로젝트를 순회합니다.
- **범용**: 특정 repo·Jira 프로젝트에 묶이지 않습니다. 설정만 바꾸면 어떤 GitHub repo / Jira 프로젝트에도 재사용됩니다.
- **병렬**: 카드마다 독립된 clone 디렉토리에서 동시에 처리됩니다.
- **사람 개입 지점이 명확**: plan(질문) ↔ build(개발) 사이에 사람의 답변이 들어갑니다.
- **로컬 전용 대시보드**: 설정·토큰·실행·로그·카드 상태·env 편집을 웹 UI에서 관리합니다.

---

## 2. 전체 아키텍처

```
┌──────────────────────────────────────────────────────────────┐
│  대시보드 (로컬 웹, http://localhost:4317)                     │
│  ┌───────────────┐        ┌──────────────────────────────┐    │
│  │ React 프론트   │ <───>  │ Express 백엔드 (server.js)    │    │
│  │ (index.html)  │  REST  │  - config/credentials 저장    │    │
│  └───────────────┘        │  - 루프 start/stop/status     │    │
│                           │  - 로그 tail                  │    │
│                           │  - Jira REST 카드 조회        │    │
│                           │  - work.env 읽기/쓰기         │    │
│                           └───────────────┬──────────────┘    │
└───────────────────────────────────────────│──────────────────┘
                                  환경변수 주입 + 프로세스 spawn
                                             ▼
        ┌──────────────────────────────────────────────────┐
        │  셸 루프 (백그라운드 프로세스)                      │
        │  loop-plan.sh ──┐                                  │
        │  loop-build.sh ─┤── 주기마다 detect-cards.sh 호출  │
        │                 └── 카드별 run-jira-agent.sh 실행 │
        └───────────────────────────┬──────────────────────┘
                                     ▼
        ┌──────────────────────────────────────────────────┐
        │  run-jira-agent.sh (카드 1개 처리)                │
        │   git clone/checkout → env 복사 → claude -p 실행   │
        └───────────┬───────────────────────┬──────────────┘
                    ▼                        ▼
            ┌──────────────┐         ┌───────────────┐
            │ Claude Code   │         │ git / gh      │
            │ (+Atlassian   │         │ (clone/push/  │
            │  MCP, Jira)   │         │  PR)          │
            └──────────────┘         └───────────────┘
```

핵심 분업:
- **셸 스크립트**는 git 준비(clone/checkout/env 복사)와 오케스트레이션만 담당.
- **실제 개발과 Jira 상호작용**은 `claude -p`(Claude Code 헤드리스)가 수행.
- **대시보드**는 셸을 직접 구동하지 않고, 환경변수로 설정을 주입해 루프 프로세스를 띄우고 모니터링.

---

## 3. 동작 흐름과 상태 머신

카드는 라벨과 상태를 통해 단계가 구분됩니다.

```
[신규 카드]  담당자=나 + claude-work 라벨 + 상태≠DEV COMPLETED + claude-planned 라벨 없음
      │
      │  loop-plan 이 탐지 → run-jira-agent.sh <KEY> plan
      │     · Claude가 카드/코드 검토
      │     · 구현 전 질문을 카드 코멘트로 작성 (담당자 멘션)
      │     · 카드에 'claude-planned' 라벨 추가
      ▼
[plan 완료]  claude-planned 라벨 있음
      │
      │  (사람) 담당자가 카드에서 질문에 답변 + 'claude-answered' 라벨 추가
      │
      │  loop-build 가 탐지(claude-planned AND claude-answered) → run-jira-agent.sh <KEY> build
      │     · build 진입 게이트(둘 다 필요): (a) 'claude-answered' 라벨, (b) 담당자 실제 답변 코멘트
      │       → 하나라도 없으면 'SKIP: awaiting answers' 출력 후 종료 (다음 주기 재시도)
      │     · 둘 다 있으면:
      │         - 코드 구현
      │         - feature/<KEY>-... 브랜치 생성 → 커밋(메시지에 KEY) → push
      │         - base 브랜치 대상 PR 생성
      │         - 완료 요약 기입(label 모드: 설명 맨 아래 '## 완료 내역' / text 모드: 트리거 텍스트 바로 위)
      │         - 카드 상태를 DEV COMPLETED 로 전환
      ▼
[완료]  상태 카테고리 Done 또는 DONE_STATUS → JQL `statusCategory != Done AND status != "<DONE_STATUS>"` 로 두 루프에서 자동 제외
```

상태 구분에 쓰이는 신호:

| 신호 | 의미 | 누가 설정 |
|------|------|-----------|
| `claude-work` 라벨(기본) 또는 트리거 텍스트(레거시) | 자동화 대상 카드 | 사람(또는 Claude가 카드 작성 시) |
| `claude-planned` 라벨 | plan 완료(질문 작성됨) | plan 단계의 Claude |
| `claude-answered` 라벨 | 담당자 답변 완료 명시 신호(build 진입 게이트 ①) | 사람(담당자) |
| 담당자 답변 코멘트 | 실제 답변 존재(build 진입 게이트 ②) | 사람(담당자) |
| 완료(상태 카테고리 Done 또는 `DONE_STATUS` 이름) | 처리 완료, 탐지 제외 | build 단계의 Claude/사람 |
| `claude-failed` 라벨 | 연속 실패 N회 초과 → 탐지 제외(수동 확인 필요) | 실패 처리 로직(Claude) |
| `claude-skip` 라벨 | 작업 대상 아님(이미 끝난 산출물을 기록하는 카드 등) → plan/build/review 탐지와 에픽 연속 개발 모두에서 제외 | 사람 |
| 처리 락(`repos/.state/<KEY>.lock`(plan/build) · `<KEY>.review.lock`(review) · `<KEY>.reviewloop.lock`(승인까지 루프) + `.phase`/`.pid`) | 해당 카드 **처리 중**(phase·스크립트 PID 기록 → 대시보드 '중지'에 사용). 대시보드는 세 락을 모두 인식해 plan/build·review·승인 루프 작업 모두 '처리 중' 표시·중지 가능. **`REVIEW_LOOP_AFTER` 로 build → 승인 루프가 이어질 때는 build 가 `<KEY>.lock` 을 먼저 놓고 루프를 띄운다**(루프가 회차마다 그 락을 다시 잡아야 하므로) | run-jira-agent.sh / run-review.sh / run-review-loop.sh(시작 시 생성, 종료 시 trap 으로 제거) |
| `repo_<name>` 라벨 | 카드의 대상 repo(여러 개 가능) | 사람/대시보드(카드 등록 시) |

이 설계의 핵심 효과:
- **plan 중복 방지**: 라벨이 붙으면 plan 탐지 JQL에서 제외됨.
- **답변 대기(이중 게이트)**: `claude-answered` 라벨이 없으면 detect JQL에서 build 후보로 잡히지 않고(탐지 게이트), 라벨이 있어도 실제 답변 코멘트가 없으면 build가 스스로 SKIP(실행 게이트) → 다음 주기 재시도.
- **완료 제외**: 상태가 완료로 바뀌면 두 루프 모두에서 빠짐.

---

### 에픽 연속 개발 (선택)

위 흐름을 **한 상위 카드의 하위 태스크에 대해 Jira 순위(Rank)순으로** 자동 반복하는 모드입니다
(선행 카드가 남은 카드는 건너뜀). 기본은 한 건씩이고, **추가 동시 실행 수**를 주면 선행이 없는 카드를
**최대 1+N 건 함께** 진행합니다
([4.3d](#43d-run-epic-loopjs-에픽-연속-개발--하위-태스크-순차-자동화)).

대상은 **에픽 계층(`hierarchyLevel` 1) 카드면 무엇이든** 됩니다. 이 계층의 이름은 프로젝트마다
다릅니다 — EKYB·FSIF 는 **에픽**, PHYS 는 **워크스트림**. 대시보드는 프로젝트 이슈 타입 메타에서
그 계층을 찾아 목록을 채우고, 패널 제목·드롭다운·Slack/Jira 문구도 그 이름을 그대로 씁니다
(`워크스트림 연속 개발`). 러너는 하위를 `parent` 로만 찾으므로 타입 이름과 무관하게 동작합니다.

```
[에픽 선택 + 대상 repo 선택]
   │  에픽 본문(설계안)을 저장 → 하위 태스크 plan/build 프롬프트에 주입
   ▼
[하위 태스크 N]  라벨 부여 → plan(질문) → 제안 답변 자동 채택 → build(PR) → 승인까지 리뷰 루프 → 승인 확인
   │
   │  (사람) 그 카드의 PR 을 모두 병합  ← 유일한 필수 개입
   ▼
[다음 하위 태스크] … 미완료 하위가 없으면 [에픽 완료]

(추가 동시 실행 N>0 이면 위 한 줄이 '슬롯' 하나 — 선행이 없는 카드로 슬롯 1+N 개를 채우고,
 한 슬롯이 병합까지 끝나면 순위상 다음 카드가 그 슬롯을 받는다. 병합 대기 중인 카드도 슬롯을 차지한다)
```

사람이 하는 일은 **PR 병합 하나**입니다(질문 답변은 plan 의 제안 답변으로 자동 채택).
어느 단계든 실패하면 멈추고 알림을 보내며, 대시보드에서 **[이어서 진행]** 으로 그 지점부터 재개합니다.
중단 알림에는 에이전트 출력에서 뽑은 **원인 요약**과, 에이전트가 사람의 결정을 요구했으면 **선택지 버튼**이 붙습니다.
다른 카드가 아직 도는 중이어도 Slack **[🔁 이 카드 다시 시도]·[⏭ 이 카드 다음 단계로]** 로 멈춘 카드만 다시 띄울 수 있습니다([7.5](#75-slack-알림-버튼으로-원격-조작)).
동시 실행 중 한 카드가 실패하면 **새 카드는 시작하지 않고, 돌던 카드가 끝까지 간 뒤** 전체가 멈춥니다
([이어서 진행]은 카드마다 멈춘 단계부터).

### Sentry 에러 자동 처리 (선택)

Sentry 가 잡은 에러를 **「Sentry 작동 업무 처리」 에픽의 하위 카드**로 만들어 위 에픽 연속 개발로 처리합니다
([4.3e](#43e-run-sentry-loopjs-sentry-에러-자동-처리)).

```
[대시보드 1분 판정 → 프로젝트별 intervalMinutes 마다 run-sentry-loop.js]
   │  에픽 찾기(같은 제목의 미완료 에픽) — 없으면 생성
   ▼
[Sentry 미해결 이슈 × 환경(dev·qa·prod)]  fatal 은 즉시 · 그 외는 최근 24시간 5회 이상
   │  새 이슈 → 에픽 하위 카드(라벨 sentry · sentry-<id> · sentry-env-<env> · repo_<repo>)
   │  🛠 처리 시작 알림 → 기존 웹훅 + Sentry 채널 웹훅 동시
   ▼
[에픽 연속 개발(자동 병합)]  plan → build(접근 정보 있으면 그 환경 조사·재현) → 리뷰 루프 → CI → 리뷰 승인 + CI 통과 → 병합
   │  병합 대상은 환경과 무관하게 repo 의 baseBranch
   ▼
[🔀 병합 완료 / ⚠️ 중단 알림 → 두 웹훅]   배포는 사람이 병합 결과를 확인한 뒤 따로 한다
   │
   ▼
[병합 뒤 추적(trackDays, 기본 14일)]  배포 태그 포함 → 카드 환경 Sentry release 에 수정 포함(배포 확인)
   │                                → windowHours 동안 재발 없음 ✅ 해결 확인 / 수정 release 에서 다시 남 🔁 재발 → 두 웹훅
```

---

## 4. 구성 요소 상세

### 4.1 run-jira-agent.sh (카드 1개 처리)

카드 하나를 plan 또는 build로 처리하는 핵심 스크립트. **카드는 여러 repo 를 대상으로 할 수 있다**(`CARD_REPOS`): 스크립트가 각 repo 를 `<name>-<KEY>` 디렉토리에 clone 하고, plan 은 모든 repo 를 검토해 질문, build 는 **변경이 필요한 repo 마다 각각 별도의 브랜치·PR 을 만든다**(여러 repo 변경을 하나의 PR 로 합치지 않음, 완료 요약에 repo별 PR 나열). 생성된 **모든 PR 은 처리 이력에 repo별로 개별 기록**된다(각 행에 그 PR URL·head 브랜치).

사용: `REPO_URL=... ./run-jira-agent.sh <ISSUE-KEY> <plan|build>`

처리 순서:
1. 설정을 환경변수에서 읽음(없으면 기본값). `REPO_URL`은 필수 — 없으면 에러 종료.
2. `REPO_NAME`을 `REPO_URL`에서 자동 도출. 작업 디렉토리는 `CLONE_BASE/<REPO_NAME>-<ISSUE_KEY>`.
3. 디렉토리가 없으면 `git clone`, 있으면 재사용. clone 은 **부분 클론(`--filter=blob:none`, blob 지연 가져오기)** — 히스토리의 모든 파일 내용을 받지 않고 필요한 blob 만 checkout/diff/rebase 시점에 가져온다. 실측(kyb-api): **전체 61MB·4초 → 부분 14MB·2초**(`.git` 50MB→3.9MB). `rebase`·`diff`·`log` 정상 동작을 확인했으며, `--depth`(얕은 클론)는 rebase 가 깨져 쓰지 않는다. 서버 미지원·구버전 git 이면 **전체 클론으로 자동 폴백**.
4. `fetch --prune` 후 **클린업**(`git reset --hard` + `git clean -fd`) → `BASE_BRANCH` checkout → `git reset --hard origin/<BASE_BRANCH>` 로 정렬. dir 재사용 시 이전 잔여 변경/브랜치로 checkout 이 막히는 문제를 방지(`git pull` 대신 결정적 정렬).
5. `ENV_SRC`(기본 `work.env`)를 clone 디렉토리로 복사하고, **clone 의 `.git/info/exclude` 에 env 파일명과 `.env` 를 자동 등록**해 추적/커밋을 구조적으로 차단(프롬프트 의존 제거, repo 에 커밋되지 않는 로컬 전용 ignore).
6. clone 디렉토리로 `cd` 후 **선택된 엔진**으로 실행(`lib-engine.sh` 의 `engine_exec`). `ENGINE`/`MODEL` env 에 따라 `claude -p`(기본, stream-json 렌더 로그)·`codex exec`·`gemini -p` 로 분기하며, 비-Claude 는 평문 로그로 폴백한다. **claude 는 프롬프트를 표준입력으로 받는다** — 인자로 넘기면 `ps` 에 프롬프트가 그대로 보여, 다른 세션의 `pkill -f "playwright test e2e/regression.spec.ts"` 가 프로젝트 규칙 속 같은 명령 예시와 맞아 에이전트가 함께 종료됐다(AML-523, exit 137).
   - **카드 첨부 인식(이미지 + 문서)**: 카드 실행 전 이슈 첨부를 Basic auth 로 내려받아 **plan/build/rework/review 모든 단계**에서 Claude 가 `Read` 도구로 인식하도록 프롬프트에 경로를 주입한다. 다운로드 로직은 **`lib-attachments.js` 한 곳**에 있고 두 갈래로 쓰인다:
     - **스케줄 루프**: `run-cycle` 가 모듈로 `require` 해 카드마다 미리 받고 `CARD_IMAGES`/`CARD_DOCS` env 로 넘긴다.
     - **그 외 모든 경로**(대시보드 **단건 즉시 실행**·승인 루프의 rework/재리뷰·수동 실행): `run-cycle` 를 거치지 않아 env 가 비어 있으므로, `run-jira-agent.sh`·`run-review.sh` 가 **`node lib-attachments.js <KEY>` 를 직접 호출**해 받는다(`IMG:`/`DOC:` 접두사 줄을 파싱). **이 폴백이 없을 때는 대시보드에서 plan/build 를 단건 실행하면 카드 본문 이미지를 못 보고 작업했다**(11 트러블슈팅).
     - **이미지**(`image/*`): `<CLONE_BASE>/.state/<KEY>.images/`, 최대 `MAX_CARD_IMAGES`=10장 → `CARD_IMAGES`. "이미지를 `Read` 로 열어 **시각 인식**하라"(스크린샷·다이어그램·UI 시안·오류 화면 등).
     - **문서**(Claude 가 읽을 수 있는 비이미지 — PDF·텍스트·마크다운·JSON·CSV·소스코드 등): `<CLONE_BASE>/.state/<KEY>.docs/`, 최대 `MAX_CARD_DOCS`=10개, 파일당 `MAX_DOC_BYTES`=25MB 초과 제외 → `CARD_DOCS`. "문서를 `Read` 로 열어 내용을 파악하라". 판정은 `mimeType` 우선(+확장자 폴백, `isReadableDoc`).
     - **오피스 변환**(`lib-office.js`): **docx·xlsx·pptx** 는 `Read` 로 열어도 압축 바이너리라 의미가 없으므로 **텍스트로 변환해 `<원본이름>.txt` 로 저장한 뒤 그 경로를 넘긴다**(원본 바이너리는 저장하지 않음). 외부 의존성 없이 최소 zip 리더(중앙 디렉터리 + `zlib.inflateRawSync`) + XML 태그 스트리핑으로 처리한다.
       - **docx**: 문단(`<w:p>`)·줄바꿈·탭·표 셀 경계를 살려 본문 추출
       - **xlsx**: 시트별 TSV — `workbook.xml`+rels 로 **시트 표시 이름**을 해석하고 공유 문자열(`sharedStrings`)·`inlineStr`·숫자 셀을 모두 처리
       - **pptx**: 슬라이드별로 텍스트 런(`<a:t>`)을 문단 단위로 병합
       - 변환 결과는 **1MB 상한**(초과 시 잘림 표시). 깨진/암호화 파일은 변환 실패로 **조용히 목록에서 빠진다**(본 작업을 막지 않음). 구형 바이너리(.doc/.xls/.ppt)는 OOXML 이 아니라 대상이 아니다.
     - **제외**: 압축(.zip)·영상·디자인 파일(.fig) 등 위 어디에도 해당하지 않는 첨부는 다운로드하지 않고 로그로만 남긴다(어떤 파일이 제외됐는지 표시).
     - 즉 plan·review 모두 카드 텍스트뿐 아니라 첨부(이미지·문서)를 추론에 활용한다. review 는 PR diff·Jira 텍스트에 더해 **연동 이슈 첨부**까지 대조한다.
     - **다운로드 캐시**: 첨부는 불변(같은 `id`=같은 파일)이라 **이미 받아둔 파일이 크기까지 같으면 재다운로드하지 않는다**(`fetchAttachmentTo`). 주기마다 같은 이미지·문서를 다시 받던 낭비 제거.
     - **재리뷰에서는 다시 열지 않는다**: [증분 재리뷰](#43b-run-reviewsh-pr-자동-리뷰) 모드면 "첨부는 직전 리뷰에서 이미 검토했고 바뀌지 않았으니 다시 열지 말라"고 지시하고 **경로만 한 줄로** 알려준다(새 코멘트가 특정 첨부를 지목할 때만 그 파일 하나만 `Read`). 이미지 1장이 수천 토큰이라 회차마다 최대 10장을 다시 읽던 비용이 사라진다.
   - **plan 프롬프트**: 담당자·트리거(`claude-work` 라벨 또는 텍스트)·상태 조건을 먼저 확인하고, 충족 시 질문 코멘트 작성 + `claude-planned` 라벨 추가. **질문마다 바로 아래 줄에 `💡 제안: <제안 답변> (근거: <한 줄>)` 을 함께 적도록 지시**한다 — 담당자가 판단만 하면 되도록 코드베이스 근거에 기반한 결론을 제시하고, 대시보드는 이 줄을 파싱해 답변란을 채운다(4.5 · `lib.parseSuggestedAnswers`). 이어 **카드+plan 내용에 맞는 '타겟(작업) 브랜치' 이름**(`feat/<KEY>-<슬러그>`)을 정해 Jira 코멘트(`🌿 타겟 브랜치: <이름>`)+`claude-branched` 라벨로 남기고 `TARGET_BRANCH: <이름>` 을 출력한다. **plan 성공 후 스크립트가 그 브랜치를 각 repo 원격에 base 에서 분기·push** 한다(build 가 이 브랜치로 작업). 못 파싱하면 `feat/<KEY>-work` 폴백. 마지막 줄 바로 앞에는 `REQUIRES: <조건>` 또는 `REQUIRES: none` 을 출력해, 이 맥이 아닌 실행 환경(Windows · GPU · docker 등)이 꼭 필요한지 남긴다(build 의 실행 장비 배정에 쓰임, [7.7](#77-실행-장비--사내-기기에서-빌드--테스트)).
   - **build 프롬프트**: 진입 게이트(둘 다 필요) — (a) `claude-answered` 라벨, (b) 담당자 실제 답변 코멘트 — 하나라도 없으면 `SKIP: awaiting answers`. 통과 시 구현 → **PR 전 검증** → 브랜치/커밋/푸시 → PR → 완료 요약 작성 → 상태 전환. env 파일은 절대 커밋 금지 지시 포함. **작업 브랜치는 plan 이 만든 타겟 브랜치**(코멘트 `🌿 타겟 브랜치:` 또는 `claude-branched` 라벨로 인식)를 checkout 해 사용하고(없으면 `feature/<KEY>-…` 폴백), PR 은 base 로 올리되 **본문 맨 위에 `🌿 타겟 브랜치: <이름>` 표시 + PR 에 `claude-branched` 라벨**을 달아 타겟 브랜치 PR 임을 인식 가능하게 한다.
     - **PR 본문(개발 설명)**: PR 생성 시 구조화된 한국어 개발 설명을 `--body-file` 로 작성한다 — `## 개요`(+ Jira 카드 링크/이슈 키) · `## 변경 사항`(무엇을·왜) · `## 구현 상세` · `## 테스트/검증`(실행 명령·결과) · `## 리뷰 포인트/주의사항`. 본문 템플릿(`PR_BODY_INSTR`)은 build·rework 가 공유한다.
     - **완료 요약(label 모드)**: claude 는 **Jira 설명을 직접 수정하지 않고** 요약(변경 내용·PR·브랜치·완료 일시)을 markdown 으로 `SUMMARY_FILE`(`<CLONE_BASE>/.state/<KEY>.summary.md`)에 저장만 한다. build 성공 후 **`append-summary.js` 가 설명 ADF 를 직접 GET → 기존 노드(특히 붙여넣은 이미지 media)를 그대로 둔 채 맨 아래에 `---`+`## 완료 내역`+요약을 append → PUT** 한다(`mdToADF` 로 제목/불릿/표/링크 서식 보존). 재실행 시 기존 '완료 내역' 섹션은 제거 후 재추가(idempotent). **markdown↔ADF 왕복으로 설명을 통째로 다시 쓰면 본문 이미지가 깨지던 문제를 근본 차단.** (text 모드(레거시)는 종전대로 claude 가 트리거 텍스트 위에 작성)
     - **머지 시점 최종 갱신**: build 완료 내역은 리뷰/rework 로 PR 이 바뀌면 실제 병합 내용과 어긋날 수 있으므로, **PR 병합(수동·개별·외부 병합 자동 감지) 으로 카드가 완료될 때** 백엔드가 **병합된 PR 들의 최종 본문(rework 시 갱신됨)으로 '완료 내역'을 다시 작성**한다(`finalizeCardDone` → `appendCompletionSummary`, 기존 섹션 교체·이미지 보존·병합 일시 포함). 즉 카드의 완료 내역은 항상 최종 머지 기준으로 유지된다.
   - **rework(리뷰 반영) 프롬프트 — 미반영 피드백만 읽는다**: 반영은 "직전 반영 이후 새로 달린 것"만 대상이다. 기준점은 **그 PR 의 마지막 커밋 시각**(= 직전 반영이 push 한 시점) — 그 이후 `issues/N/comments`·`pulls/N/comments`·`pulls/N/reviews` 만 `created_at`/`submitted_at` 으로 걸러 읽는다. 개별 PR 지정(`REWORK_ONLY_*`)이면 스크립트가 시각을 구해 프롬프트에 박고, 멀티 repo 면 엔진이 repo 마다 직접 구한다. 걸러낸 게 하나도 없을 때만 전체를 읽는다(폴백). 이미 반영한 지적을 매 회차 다시 읽던 비용 제거.
   - **PR 전 검증(#10)**: 테스트 수단(`TEST_CMD` 또는 자동 감지)이 있으면 실행하고 **통과할 때까지 수정 반복**(불가 시 PR 없이 비정상 종료). 테스트가 없으면 빌드/컴파일(`BUILD_CMD` 또는 자동 감지)만 시도(빌드 수단도 없으면 건너뜀). 검증 통과 시에만 PR 단계로 진행. **긴 테스트/빌드는 Bash `timeout` 을 넉넉히(최대 10분) 지정해 포그라운드로 실행**해야 한다(120초 초과 시 자동 백그라운드 → 헤드리스 유실 방지, 11 트러블슈팅 참고).
   - **멱등성 가드(build 전용)**: claude 실행 전에 `git ls-remote` 로 `feature/<KEY>-*` 원격 브랜치를, `gh pr list` 로 해당 이슈 키의 열린 PR 을 점검한다. 하나라도 있으면 `SKIP: 이미 처리됨` 을 출력하고 종료해 중복 브랜치/PR 생성을 막는다(중간 실패 후 재시도 안전).
7. **실패 재시도/백오프(plan·build 공통)**: claude 가 0이 아닌 코드로 종료하면 실패로 보고 카드별 실패 카운터(`<CLONE_BASE>/.state/<KEY>.fail`)를 증가시킨다. `MAX_RETRIES`(기본 3) 초과 시 claude 로 `claude-failed` 라벨 추가 + 담당자 멘션 실패 코멘트(마지막 오류 로그 요약 포함)를 남긴다. 성공하면 카운터를 리셋한다. build 의 `SKIP: awaiting answers` 는 정상 종료(0)라 실패로 집계되지 않는다.

**개발 → PR → 리뷰 승인 루프 연속 진행(`REVIEW_LOOP_AFTER=1`)**: build 가 성공하면 이 실행에서 만든 **PR 마다** `run-review-loop.sh <KEY> <owner/repo> <번호>` 를 `REVIEW_FIRST=1` 로 이어서 돌린다([4.3c](#43c-run-review-loopsh-승인까지-반복-루프--대시보드-승인까지-루프)). 멀티 repo 로 PR 이 여러 개면 **순차** 실행한다(승인 루프 락이 카드당 하나라 동시 실행 불가). PR URL 파싱에 실패한 줄은 건너뛰고 로그에 남긴다.

- **끝날 때 고아 프로세스 정리**: EXIT 트랩(`on_exit` = `release_lock` + `cleanup_orphans`)이 `node cleanup-orphans.js <KEY> --exclude-pid $$` 를 부른다. 명령줄에 그 카드 작업 폴더(`repos/<repo>-<KEY>/`)가 들어간 프로세스와 그 자손 중 러너 조상이 없는 것(테스트로 띄운 서버가 claude 종료 뒤 launchd 밑으로 남은 경우)을 SIGTERM, 5초 뒤 남은 것만 SIGKILL 한다. **같은 카드의 다른 러너(승인 루프·rework 등)가 살아 있으면 아무것도 하지 않는다** — 진행 중인 테스트가 띄운 데몬일 수 있어서다. 종료 중인 자기 자신(`$$`)과 호출한 셸은 러너로 치지 않는다(`lib-monitor.orphanTargets`).
- **락을 먼저 놓는다**: 승인 루프는 회차마다 내부에서 `REWORK=1 run-jira-agent.sh … build` 로 이 카드의 `<KEY>.lock` 을 다시 잡으므로, 루프를 띄우기 전에 `release_lock` 으로 락·`.pid`/`.phase` 를 해제한다(EXIT 트랩과 중복 호출돼도 안전). 이 시점부터 대시보드의 '처리 중' 표시는 build 락이 아니라 **승인 루프 상태**(`.reviewloop.json`)로 넘어간다.
- **자기 중첩 방지 가드**: `REWORK=1` 이거나 `IN_REVIEW_LOOP=1` 이면 `REVIEW_LOOP_AFTER=1` 이어도 루프를 띄우지 않는다. 이 플래그는 대시보드가 **최상위 build 프로세스 env** 에 넣는 값이라 자손이 그대로 상속하는데, 루프가 회차마다 부르는 rework 실행이 이를 물려받아 루프를 또 띄우면 중첩 실행이 루프 락에 막혀 `SKIP` 을 남기고 부모 루프가 그 줄을 반영 실패로 오인해 멈춘다(4.3c 의 '연쇄 플래그 차단'과 한 쌍).
- `REVIEW_AFTER`(rework 후 1회 재리뷰)와는 **배타적**이다 — 대시보드는 rework·충돌 해소가 아닌 순수 build 단건 실행에만 이 옵션을 붙인다.

**결과 분류**: `success`(PR 생성) · `rework`(기존 PR 갱신) · **`noop`(rework 인데 반영할 새 피드백이 없어 무변경 — 정상, exit 0·실패 카운터 초기화)** · `skip`(답변 대기 등) · **`already-done`(build 인데 요구 변경이 이미 base 에 있어 바꿀 코드가 없음 — 엔진이 마지막 줄에 `ALREADY_IMPLEMENTED: <repo>@<커밋> · <확인한 테스트>` 를 출력. 정상 종료, `.fail` 초기화 후 대시보드 `POST /api/cards/:key/already-done` 으로 근거 코멘트 + 완료 상태 전환 + `claude-failed` 제거. 전환이 실패하면 카드는 그대로 두고 Slack 으로 사람 확인을 요청)** · **`parked`(build 가 PR 없이 끝났지만 출력에 대기 표시 `WAIT_UNTIL`·`WAIT_FOR`·`NEEDS_HUMAN` 줄이 있음 — exit 1 이지만 `.fail` 을 올리지 않고 `claude-failed`·실패 코멘트·Slack ❌ 도 내지 않는다. 에픽 러너가 같은 출력으로 대기를 건다. 줄 머리 규칙은 `PARK_MARK_RE` 로 `lib.PARK_LINE_RE` 와 같다)** · `incomplete`(build/rework 인데 PR 도 무변경 마커도 대기 표시도 없음 → 재시도 대상) · `failed`. `noop` 은 엔진이 마지막 줄에 `NO_REWORK_NEEDED` 를 출력해 알린다(rework 프롬프트의 '종료 규칙'). **줄 전체가 마커일 때만** 인식한다(강조 `**`·백틱 허용). rework 가 권한 거부 등으로 **반영에 실패**하면 엔진은 종료코드를 바꿀 수 없으므로 마지막 줄에 `REWORK_FAILED: <사유>` 를 출력하고, 스크립트는 이를 `failed`(exit 1, `.fail` 증가)로 분류하며 `리뷰 반영 실패: <사유>` 를 찍는다 — 승인 루프는 이 사유를 중단 메시지·Slack 알림에 싣는다. 반영에 담당자의 결정이 먼저 필요하면 엔진은 실패 마커 앞에 `DECISION: <질문>` 과 `DECISION_OPTION a: <선택지>`(2~4개)를 낸다 — 에픽 러너가 이를 Slack 선택지 버튼으로 바꾼다([7.5](#75-slack-알림-버튼으로-원격-조작)). 이 구분이 없을 때는 무변경 rework 가 `incomplete`+exit 1 로 처리돼 승인 루프가 **반영 실패로 오인 중단**했다(11 트러블슈팅).

매 실행 종료 시 결과(성공/스킵/실패 + PR URL·브랜치)를 `HISTORY_FILE`(기본 `history.jsonl`)에 JSONL 로 기록한다. **성공/rework 시 생성된 PR 이 여러 개면(멀티 repo) PR 마다 한 줄씩** 기록해 처리 이력에 개별 행으로 보이게 한다(PR 없는 skip 은 1줄). **브랜치명은 각 PR URL 로 `gh pr view --json headRefName` 을 조회해 PR 의 실제 head 브랜치를 사용**하므로 `feat/`·`fix/` 등 접두사에 무관하게 정확히 기록된다(조회 실패 시 claude 출력에서 접두사 포괄 추출로 폴백). 대시보드 병합(`/api/cards/:key/merge`)도 동일하게 병합된 PR 의 head 브랜치를 이력에 남긴다.

**claude 상세 실행 로그(#관찰성)**: claude 를 `--output-format stream-json --verbose` 로 실행하고 `render-claude-stream.js` 로 사람이 읽는 전사(🔧 도구 호출·💬 메시지·↳ 도구 결과·✅ 결과)를 카드별 `agent-logs/<KEY>-<phase>.log` 에 라이브 기록한다. 최종 결과 텍스트는 별도로 추출해 기존 SKIP/PR 파싱·성공/실패 판정에 사용한다(자동화 동작에는 영향 없음). node/렌더러가 없으면 기존 텍스트 모드로 폴백. 대시보드 카드 상세에서 "엔진 실행 로그"로 조회(3초 갱신).

**토큰 사용량 기록**: 렌더러는 실행이 끝날 때(stream-json `result` 이벤트) 그 실행의 턴 수 · 캐시 읽기 · 캐시 쓰기 · 출력 토큰 · 비용을 로그 끝에 `📊 토큰: …` 한 줄로 남기고, 같은 폴더의 `agent-logs/usage.jsonl` 에 `{ts, key, phase, turns, costUsd, durationMs, input, cacheWrite, cacheRead, output}` 한 줄을 덧붙인다(카드 · 단계는 로그 파일 이름 `<KEY>-<phase>.log` 에서 읽음). 어느 단계 · 카드가 토큰을 많이 쓰는지 집계할 때 쓴다.

**맥락 아끼기 규칙(`CONTEXT_INSTR`)**: 엔진은 매 턴 지금까지의 대화 전체를 다시 읽으므로, 한 번 받은 출력은 실행이 끝날 때까지 매 턴 비용이 된다. 2026-11-30 측정(최근 7일 build 223회)에서 build 가 전체 토큰의 73%였고, 그 맥락은 heredoc · 스크립트로 파일을 통째로 다시 쓰는 입력(약 17%)과 `sed -n` · `cat` · `head` 로 파일 읽기(약 36%, 그중 57%가 같은 파일 다시 읽기)가 채웠다. 테스트 출력은 4%뿐이었다. 그래서 모든 단계 프롬프트 공통 꼬리말(프로젝트 규칙 바로 앞)에 다음을 넣는다: 기존 파일 수정은 Edit 로 바뀌는 부분만, 파일은 `grep -n` 으로 찾은 범위만 한 번 읽고 확인은 `git diff`, 긴 출력은 `tail` · `grep` 으로 필요한 줄만, 실패 수정 중엔 실패한 테스트만 다시 돌리고 전체 스위트는 마지막에 한 번, Jira 카드는 한 번만 조회.

**Slack 알림(#6)**: `SLACK_WEBHOOK_URL` 이 설정돼 있으면 카드가 처리 완료(success)될 때 `✅ [KEY] phase 처리 완료 · PR · branch` 메시지를, 최대 재시도 초과 실패 시 `❌ … 수동 확인 필요` 메시지를 Slack 으로 보낸다. 미설정이면 알림은 스킵된다(스킵/답변대기 케이스는 알리지 않음).

도구 의존성: `git`, `claude` (build 단계는 추가로 `gh`).

### 4.2 detect-cards.sh (대상 카드 탐지)

처리 대상 카드 키만 한 줄에 하나씩 출력. **`DASHBOARD_URL` 이 주입되어 있으면 백엔드 `/api/detect/<mode>`(Jira REST)를 우선 호출**해 결정적·저비용으로 탐지하고, 실패 시 `claude`(+Atlassian MCP) JQL 실행으로 폴백한다.

- 트리거 절은 모드에 따라: label 모드(기본) `labels = "claude-work"`, text 모드(레거시) `text ~ "claude-work"`.
- 완료 제외는 `statusCategory != Done AND status != "<DONE_STATUS>"`(단일) 또는 `status NOT IN ("A","B")`(복수) — 상태 카테고리(Done)와 설정 완료 상태명 둘 다로 제외(워크플로마다 완료 상태의 카테고리가 다른 경우 대비). **완료 상태명은 쉼표로 여러 개 지정 가능**하며, **첫 번째가 병합 시 전환 대상(주 완료 상태)**, 전체가 탐지 제외·'완료' 단계 판정에 쓰인다. 추가로 **설정의 '상태 → 단계 매핑'(`statusStageMap`)** 으로 특정 Jira 상태를 특정 단계로 강제 지정할 수 있다(예: `QA READY → 완료`). 카드 단계 판정 우선순위: **처리 중(실행 락) > statusStageMap > 완료(Done 카테고리·doneStatus) > 라벨 기반**.
- **plan 대상 JQL**(label 모드): `assignee = currentUser() AND statusCategory != Done AND status != "DEV COMPLETED" AND labels = "claude-work" AND (labels != "claude-planned" OR labels IS EMPTY) AND (labels != "claude-failed" OR labels IS EMPTY)`
- **build 대상 JQL**(label 모드): `assignee = currentUser() AND statusCategory != Done AND status != "DEV COMPLETED" AND labels = "claude-work" AND labels = "claude-planned" AND labels = "claude-answered" AND (labels != "claude-failed" OR labels IS EMPTY)`
- build 후보는 `claude-planned` **그리고** `claude-answered` 라벨이 둘 다 있어야 한다(담당자 답변 완료 신호).
- 두 JQL 모두 `claude-failed` 라벨이 붙은(반복 실패) 카드를 제외해 무한 재시도를 막는다. 작업 제외 라벨(`claude-skip`, 설정 `skipLabel`) 이 붙은 카드도 모든 모드에서 `(labels != "claude-skip" OR labels IS EMPTY)` 로 제외한다(위 예시에는 생략).
- `PROJECT_KEY`가 설정되면 `AND project = "<KEY>"` 필터 추가.
- claude 출력에서 `이슈키(PROJ-숫자)` 패턴만 추출해 잡텍스트를 제거.

### 4.3 loop-plan.sh / loop-build.sh / loop-review.sh (주기 루프)

- 시작 즉시 1회 사이클 후, 이후 **인터벌 경계(정시)에 정렬**해 반복.
- 한 사이클은 `run-cycle.js <plan|build|review>`가 **등록된 모든 프로젝트를 순회**하며 프로젝트별로 detect→처리(`run-jira-agent.sh` / review 는 `run-review.sh`)를 실행한다. 동시 실행은 **프로젝트별 `MAX_PARALLEL`(기본 5)**로 제한.
- 탐지는 `DASHBOARD_URL` 있으면 `/api/detect/<mode>?project=<id>`(REST) 우선, 실패 시 `detect-cards.sh` 폴백. 각 프로젝트 env(트리거·라벨·repo·자격증명)는 `projects.json`/`project-credentials.json`에서 구성된다.
- 진행 상황을 각각 `loop-plan.log` / `loop-build.log` / `loop-review.log`에 기록.
- 주기는 `LOOP_INTERVAL`(초, 기본 3600)로 조정. **review 루프는 `REVIEW_LOOP_INTERVAL`(설정의 `reviewIntervalSeconds`)로 별도 주기**.
- **즉시 1회 실행(`RUN_ONCE=1`)**: 스케줄을 기다리지 않고 detect→처리를 한 번만 수행하고 종료(대기 없음). 대시보드 "전체 실행" 버튼이 이 모드로 루프 스크립트를 띄우며, 출력은 동일한 `loop-<type>.log`에 쌓여 로그 화면에 바로 보입니다. 스케줄 루프와 동시에 같은 카드를 처리하지 않도록 `run-jira-agent.sh`가 카드별 락(`repos/.state/<KEY>.lock`), `run-review.sh`가 review 전용 락(`.state/<KEY>.review.lock`)을 사용합니다.

#### 4.3b run-review.sh (PR 자동 리뷰)

**review 루프**는 자동화가 올린 build PR(= `claude-pr` 라벨 카드의 열린 PR)을 Claude 리뷰어로 점검한다.

- **탐지**: `detectJql("review")` = `... AND labels = "claude-pr"` (병합 대기 PR 을 가진 카드). build 게이트와 상보적(build 는 claude-pr 제외, review 는 claude-pr 만).
- **PR 해석**: 카드 KEY 로 **프로젝트의 모든 repo**(카드의 build 대상 라벨에 국한하지 않음 — 연동 PR 이 어느 repo 에 있든 인식)에서 열린 PR(draft 제외)을 `gh pr list --search <KEY>` 로 찾는다. **기본은 자동화(봇 계정 author)가 만든 PR 만** 리뷰한다(사람이 같은 카드로 만든 PR 은 자동 리뷰 대상에서 제외). 대시보드 'PR 목록'의 '이 PR 리뷰'는 `REVIEW_ONLY_OWNER`/`REVIEW_ONLY_NUM` 으로 **지정한 PR 하나만**(사람 PR 포함, 설정에 없는 repo 도) 리뷰한다.
- **PR 탐색 범위**: 대시보드의 PR 목록(`/api/cards/:key/prs`)·리뷰 조회·병합·완료 판정은 모두 **프로젝트 전 repo**(`normalizeRepos`)를 검색한다. `cardRepos`(라벨/첫 repo 기반)는 **build 개발 대상 선정**에만 쓰고, PR 인식에는 쓰지 않는다.
- **승인 스킵**: PR 코멘트에 **승인 마커(`CLAUDE-REVIEW-APPROVED`)** 가 이미 있으면 스킵(승인 완료 → 영구 스킵). (대시보드 **수동 review 버튼**은 `FORCE_REVIEW=1` 로 마커가 있어도 강제 재리뷰)
- **미승인 리뷰 자동 반영(rework) — 리뷰 스택 누적 방지**: 미승인 PR 에 대해 매 주기 새 리뷰 코멘트만 쌓지 않는다. 자동 주기에서 **봇이 남긴(승인 마커 아닌) 리뷰 코멘트가 1건 이상**이면(=사용자가 반영 안 하고 방치), 리뷰를 또 달지 않고 먼저 **리뷰 반영(rework)**을 수행한 뒤 갱신된 PR 을 이어서 리뷰한다.
  - 반영은 `run-review.sh` 가 직접 코드를 못 고치므로(repo clone 안 함) **`REWORK=1 REWORK_ONLY_OWNER/NUM=… run-jira-agent.sh <KEY> build`** 로 위임 → 그 PR 브랜치 checkout·리뷰/Jira 코멘트 반영·push. 이때 `REVIEW_AFTER` 는 주지 않고, **같은 `run-review.sh` 프로세스가 리뷰 락을 쥔 채 아래 리뷰 블록으로 갱신된 PR 을 이어서 리뷰**한다(중첩 spawn·락 재획득·무한 재귀 방지). 판별은 지적 코멘트에 고유 마커가 없으므로 **author=봇 계정 + 승인 마커 아님** 기준.
  - **무한 반영 방지 상한**: 미승인 리뷰가 **`MAX_AUTO_REWORK`(기본 3)회** 이상 쌓여도 승인되지 않으면 자동 반영·리뷰를 멈추고 **사람 확인을 요청**한다(로그 + Slack `⏸`). 이로써 리뷰/반영 스택이 최대 상한 안에서만 쌓인다.
  - **적용 제외**: **수동 단건 리뷰(`REVIEW_ONLY_*`)** 와 **rework 후 재리뷰 연쇄(`FORCE_REVIEW=1`)** 에는 자동 rework 를 적용하지 않는다(사용자 의도 존중 + 재귀 방지).
- **증분 재리뷰(토큰 절감)**: 재리뷰인데 매번 *전체 diff + 전체 코멘트*를 다시 읽으면 회차가 쌓일수록 입력이 누적된다(코멘트 본문은 프롬프트에 없지만 엔진이 도구로 전량 조회해 결국 컨텍스트에 올라감). 그래서 **직전 리뷰 이후만** 읽도록 프롬프트를 바꾼다.
  - **기준점은 별도 마커 없이 기존 데이터로 계산**한다(엔진이 마커를 빠뜨려도 깨지지 않음): `직전 리뷰 시각` = **봇이 남긴 마지막 코멘트의 `created_at`**, `직전 리뷰 커밋` = **그 시각 이전의 마지막 PR 커밋**(`pulls/N/commits`).
  - 증분 모드의 지시: 코드는 **`repos/O/R/compare/<직전SHA>...<HEAD>` 의 files[]** 만, 코멘트는 **`created_at > 직전 리뷰 시각`** 인 것만(일반·인라인 둘 다). 범위 밖 코드가 필요하면 `contents/<경로>?ref=<HEAD>` 로 그 파일만.
  - **직전 리뷰 본문 1건은 프롬프트에 직접 주입**한다(최대 4000자) — '이전 지적이 반영됐는지' 판단의 핵심 근거라 시간 필터로 잘리면 안 되기 때문.
  - **전체 리뷰로 폴백**하는 경우: ① 첫 리뷰(봇 코멘트 없음) ② 직전 리뷰 커밋이 사라짐(force-push/rebase 로 SHA 미존재 — `repos/O/R/commits/<SHA>` 로 확인) ③ 직전 리뷰 이후 새 커밋 없음 ④ **`REVIEW_FULL=1`**(강제 전체).
  - 부수 효과로 PR 코멘트 조회가 **1회로 통합**됐다(승인 마커 판정·자동 rework 판정·증분 기준점이 같은 응답을 공유).
- **리뷰 수행**: Claude 에게 **PR diff(코드) · PR 본문(정리 사항) · 기존 리뷰/코멘트(사람이 새로 남긴 것 포함) · 연동 Jira 티켓**(요구사항/수용조건)을 읽혀 코드 리뷰. 결과에 따라 **한 가지만**:
  - 문제 있음 → 구체적 지적을 PR 코멘트로 남김(승인 마커 없음 → 다음 주기 재리뷰).
  - 문제 없음 → **고유 승인 마커 코멘트**를 남김. 자기 자신의 PR 은 GitHub formal approve 가 불가하므로 `gh pr review --approve` 대신 마커 코멘트로 "리뷰 완료(승인)"를 표시한다.
- 코드/커밋/머지/상태·라벨은 **건드리지 않음**(리뷰 코멘트만). 결과는 이력에 `review/approved` 또는 `review/reviewed` 로 기록하고, **Slack 알림**(`SLACK_WEBHOOK_URL` 설정 시)도 보낸다 — 승인 `✅ PR 리뷰 승인`, 미승인 `📝 PR 리뷰 코멘트(수정 필요)`(각 repo#번호·PR URL 포함). 승인 알림은 **CI 가 확정된 뒤에만** 나간다([4.3f](#43f-리뷰-승인-알림의-ci-게이트-lib-notifysh)).

#### 4.3c run-review-loop.sh (승인까지 반복 루프 — 대시보드 '승인까지 루프')

대시보드 'PR 목록'의 **`🔁 승인까지 루프`** 버튼이 실행하는 스크립트. `[반영+재리뷰]` 는 1회만 돌기 때문에
리뷰가 '수정 필요'로 끝나면 사람이 다시 버튼을 눌러야 했는데, 이 루프는 **승인 마커가 남을 때까지 반복**한다.
카드 단계별 실행의 **`🔁 승인까지`** 체크박스를 켠 build 도 PR 생성 후 이 스크립트로 이어진다(4.1 의 `REVIEW_LOOP_AFTER`).

`run-review-loop.sh <KEY> <owner/repo> <PR번호>` — 한 회차(iteration)는:

1. **승인 확인** — `gh api repos/<owner>/issues/<N>/comments` 에 `CLAUDE-REVIEW-APPROVED` 가 있으면 즉시 성공 종료(시작 시점에도 1회 확인).
2. **리뷰 반영** — `REWORK=1 REWORK_ONLY_OWNER/NUM=… run-jira-agent.sh <KEY> build` (그 PR 하나만 반영·push).
3. **재리뷰** — 먼저 **현재 HEAD 의 CI 가 확정될 때까지 기다린 뒤**(`ci-state.js --wait-min`, 최대 `REVIEW_LOOP_CI_WAIT_MIN` 분), `FORCE_REVIEW=1 REVIEW_ONLY_OWNER/NUM=… run-review.sh <KEY>` (그 PR 하나만, 마커가 있어도 강제). 확정한 판정은 `REVIEW_CI_STATE/FAILED/SHA/WAITED_MIN` 으로 넘겨 리뷰 프롬프트에 들어간다.
4. **판정** — GitHub 에서 마커를 다시 확인. 있으면 종료, 없으면 **회차를 명시한 Slack 알림** 후 다음 회차.

- **재리뷰 전 CI 대기**: CI 가 도는 중에 리뷰하면 리뷰어가 'CI 대기' 를 이유로 승인을 미루고 → 그 미승인이 반영(push)을 부르고 → push 가 도는 CI 를 `cancel-in-progress` 로 취소시켜, **CI 가 한 번도 끝나지 않은 채 회차만 소진**됐다(AML-21: 3회 연속 CI·Release 실행 전부 취소). 그래서 재리뷰 직전에 CI 확정을 기다리고, 판정을 대시보드·에픽 러너와 같은 기준(`ci-state.js` → `lib.ciStateOf`, 밀려 취소된 옛 실행 제외)으로 한 번 내려 프롬프트에 넣는다(`lib-notify.sh` 의 `review_ci_instr`). 리뷰어는 체크 목록을 다시 해석하지 않으며, **실패**면 그 원인이 PR 변경인지 판단해 지적하고, **대기 초과(미확정)** 면 CI 미확정만을 이유로 승인을 미루지 않는다(CI 는 에픽 `ci` 단계·병합 게이트가 따로 판정). 판정한 커밋이 리뷰 시점 HEAD 와 다르면 넣지 않는다. 대기 중 단계는 `ci-wait`(대시보드 배지 `재리뷰 전 CI 대기 중`)이고, 중지 파일·SIGTERM 에 1초 안에 반응한다. `REVIEW_LOOP_CI_WAIT_MIN=0` 이면 종전처럼 기다리지 않는다.
- **`REVIEW_FIRST=1`**: 1회차의 (2) 반영을 건너뛰고 **리뷰부터** 시작한다. 방금 개발해 올린 새 PR 은 반영할 리뷰 의견이 아직 없기 때문으로, build 에서 이어지는 경우(`REVIEW_LOOP_AFTER`)에 대시보드가 자동으로 준다. 2회차부터는 평소대로 반영 → 재리뷰. 시작 로그·Slack 에 `· 리뷰부터 시작` 이 붙는다.
- **상한**: `REVIEW_LOOP_MAX`(기본 5, 대시보드가 주입 · 설정 `reviewLoopMax`). 상한을 넘겨도 미승인이면 **사람 확인 요청**(`⏸`) 후 종료. `run-review.sh` 의 `MAX_AUTO_REWORK`(자동 주기용 상한)와는 별개다.
- **중지**: `.state/<KEY>.reviewloop.stop` 파일(대시보드 '루프 중지' 버튼이 생성) 또는 프로세스 트리 SIGTERM. 둘 다 **진행 중인 반영/리뷰까지 즉시 종료**하고 이력에 `stopped` 를 남긴다. 중지 처리는 마커 디렉토리(`.reviewloop.term`)로 **1회만** 수행된다.
- **동시 실행 방지**: 카드당 하나 — `.state/<KEY>.reviewloop.lock`(+`.pid`/`.phase`). 대시보드는 이 락도 '처리 중'으로 인식한다. 하위 `run-jira-agent.sh`/`run-review.sh` 는 각자 `<KEY>.lock`/`<KEY>.review.lock` 을 회차마다 잡았다 놓는다.
- **중단 조건**: PR 이 OPEN 이 아님(병합·닫힘), 반영 실패(exit≠0), 다른 작업이 **카드 락**을 쥐고 있어 반영이 스킵됨(`SKIP: [KEY] 이미 처리 중(lock)`), 카드가 **질문 답변 대기**(`SKIP: awaiting answers`), **무변경 반영 2회 연속** — 모두 Slack 알림 후 루프를 멈춘다. 스킵 판정은 위 문구를 **정확히 매칭**한다(하위가 찍는 다른 `SKIP:` 줄에 오인 중단되지 않도록).
- **무변경 반영(`NO_REWORK_NEEDED`)**: 반영할 새 피드백이 없어 rework 가 아무것도 고치지 않은 회차는 **실패가 아니다**. 직전 회차의 반영이 아직 재리뷰되지 않은 상태일 수 있으므로 그대로 **재리뷰로 넘겨 판정**한다. 단 **2회 연속** 무변경이면 더 진전될 게 없으므로 `⏸ 사람 확인 필요` 로 종료한다.
- **연쇄 플래그 차단**: 회차마다 띄우는 하위 실행에는 `REVIEW_LOOP_AFTER`/`REVIEW_AFTER`/`REVIEW_FIRST` 를 **빈 값으로 덮고 `IN_REVIEW_LOOP=1`** 을 준다. 대시보드가 최상위 build 프로세스 env 에 넣은 `REVIEW_LOOP_AFTER=1` 은 자손 프로세스에 그대로 상속되므로, 끊지 않으면 rework 가 끝난 뒤 이 루프를 **또** 띄운다(→ 중첩 실행이 루프 락에 막혀 `SKIP` 을 찍고, 성공한 반영이 '카드 처리 중'으로 오인돼 2회차에서 루프가 죽는다). `run-jira-agent.sh` 쪽에도 대칭 가드가 있다(4.1).
- **Slack 알림**(모두 회차 표기): 시작 `🔁 … 루프 시작 (최대 N회)`, **미승인 `📝 … 리뷰 루프 i/N회차 — 수정 필요(미승인)`**, 승인 `✅ … 리뷰 승인 완료 (루프 i/N회차) · CI 통과`, 상한 `⏸`, 중지 `⏹`, 반영 실패 `❌`. 하위 스크립트의 Slack 알림은 **끄고**(`SLACK_WEBHOOK_URL=""` 주입) 루프가 대표해서 보내 중복을 막는다. **승인 알림만은 CI 가 확정된 뒤에 나간다**([4.3f](#43f-리뷰-승인-알림의-ci-게이트-lib-notifysh)).
- **진행 상태**: 회차·단계를 `.state/<KEY>.reviewloop.json`(`{iter,max,step,owner,number,…}`)에 기록 → 대시보드가 5초마다 폴링해 버튼 옆에 `🔁 승인 루프 2/5회차 · 리뷰 중` 으로 표시한다. 이력은 회차마다 `review-loop/reviewed`, 종료 시 `approved`/`stopped`/`failed`.
- 루프 진행 로그는 `loop-review.log`, 엔진 상세 로그는 기존대로 `agent-logs/<KEY>-build.log`·`<KEY>-review.log`(대시보드 '엔진 실행 로그'에서 실시간 확인).
- **토큰**: 2회차부터 리뷰는 [증분 재리뷰](#43b-run-reviewsh-pr-자동-리뷰), 반영(rework)은 [미반영 피드백만 읽기](#41-run-jira-agentsh-카드-1개-처리)가 적용돼 회차가 쌓여도 입력이 누적되지 않는다.

#### 4.3d run-epic-loop.js (에픽 연속 개발 — 하위 태스크 순차 자동화)

대시보드 **'에픽(워크스트림) 연속 개발'** 패널이 실행하는 러너. 한 상위 카드의 **내게 할당된 미완료 하위 태스크를 Jira 순위(Rank)순으로**
(기본 한 건씩, 추가 동시 실행 수만큼 함께) 개발 → PR → 리뷰 승인 → (사람의) 병합까지 이어가고, 병합되면 **자동으로 다음 태스크**로 넘어간다.
하위 태스크를 다 채우면 종료한다. 기존 자산(단건 plan/build 실행 · 승인까지 리뷰 루프 ·
외부 병합 자동 감지 · `repo_<name>` 라벨)을 그대로 오케스트레이션하며, 새로 만드는 것은 순서 제어뿐이다.
하위 태스크 조회 JQL(`lib.epicChildrenJql`)에 `assignee = currentUser()` 가 붙어 있어, **담당자가 남이거나 비어 있는 카드는
패널 목록에도 안 보이고 처리도 하지 않는다**(Jira 자격증명 계정 = '나'). 단 그런 카드가 내 카드의 선행(`is blocked by`)이면
선행 판정은 issuelinks 로 계속 하므로, 그 카드가 완료될 때까지 내 카드는 기다린다.

상위 카드가 **에픽인지 워크스트림인지는 러너에 영향이 없다** — 하위는 `parent = <KEY>` 로 찾기 때문.
표시 이름만 대시보드가 `EPIC_LABEL` 로 넘겨 로그·Slack·자동 채택 코멘트 문구에 쓴다(기본 `에픽`).

**라벨 동기화는 단계가 아니라 태스크 진입 시점**에 한다(`syncTaskLabels` → `lib.epicPrepareLabelDiff`):
부족한 라벨은 붙이고 **이번 실행에 없는 `repo_*` 는 지운다**(다른 라벨은 건드리지 않는다). `prepare` 단계에서만
하면 안 되는 이유는, 이미 `claude-work` 가 붙은 카드는 시작 단계가 `plan`/`build` 라 `prepare` 를 건너뛰는데
**스테일 `repo_*` 라벨이 남아 있는 건 바로 그런 카드들**이기 때문이다.

`PROJECT_ID=<프로젝트> run-epic-loop.js <EPIC-KEY>` — 태스크 한 건의 단계(`lib.EPIC_STEPS`):

| 단계 | 하는 일 | 실패 시 |
|------|---------|---------|
| `prepare` | 트리거 라벨(`claude-work`)과 **선택한 repo 의 `repo_<name>` 라벨**을 카드에 맞춘다 | 중단(paused) |
| `plan` | `run-jira-agent.sh <KEY> plan` — 질문 코멘트 + `claude-planned` | 중단. plan 이 카드를 스스로 건너뛰었으면(`SKIP: <사유>` 출력) 그 사유를 중단 사유로 보여 준다(`lib.skipLine`) |
| `adopt` | plan 이 질문마다 남긴 **`💡 제안:` 답변을 자동 채택**해 답변 코멘트(원 질문 인용) + `claude-answered` | plan 이 「질문 없음 — 구현 준비 완료」 로 끝났으면(그 뒤 제안 질문 코멘트가 없을 때) 채택할 것 없이 `claude-answered` 만 붙이고 통과. 그 밖에 제안이 없으면 중단(사람이 직접 답변 후 재개) |
| `build` | `REVIEW_LOOP_AFTER=1 run-jira-agent.sh <KEY> build` — 개발·PR 생성 후 **[승인까지 리뷰 루프](#43c-run-review-loopsh-승인까지-반복-루프--대시보드-승인까지-루프)** 가 이어서 실행 | 중단 |
| `ci` | 열린 PR 의 **CI(체크)가 초록이 될 때까지** '원인 파악 → 수정/재실행 → 재검증' 을 반복(기본 5회, `EPIC_CI_LOOP_MAX`) — [4.3e](#43e-ci-단계-ci-실패-자동-수정) | 상한을 다 써도 빨간색이면 중단 |
| `approve` | 카드의 **열린 봇 PR 전부**에 승인 마커(`CLAUDE-REVIEW-APPROVED`)가 있는지 확인. **[이어서 진행]으로 이 단계나 `ci` 에서 재개하면**(`lib.reviewOnResume`) 미승인 PR 마다 `run-review-loop.sh`(반영 → 재리뷰, 최대 `REVIEW_LOOP_MAX`회)를 **한 번** 다시 태운 뒤 확인한다(`lib.approveReviewTargets`) | 미승인 PR 이 남으면 중단 |
| `await-merge` | **사용자가 그 카드의 PR 을 모두 병합할 때까지 대기.** `EPIC_MERGE_POLL`(기본 60초)마다 `/api/cards/sync-merged` 를 호출해 외부 병합 감지를 앞당긴 뒤 카드가 완료됐는지 확인. **자동 병합**이 켜져 있으면 조건 충족 시 대신 병합. **base 충돌**이 나면 알림 후(버튼 포함) **자동 충돌 해소**가 켜져 있으면 대기 시간 뒤 `rebase 해소 → 재푸시 → 승인 무효화 → 재리뷰`. 대기 중 **CI 가 깨지면**(`lib.ciFixTargets` — 충돌 PR 제외) `ci` 단계와 같은 CI 수정 루프(수정 → 승인 무효화 → 재리뷰)를 즉시 다시 태운다. CI 를 기다리는 동안 PR 이 **충돌**(`CONFLICTING`)나면 CI 수정 루프(`waitCi`)는 기다림을 멈추고 병합 대기의 충돌 해소로 넘긴다(충돌 PR 은 CI 를 고쳐도 다시 써지므로). **선행 카드 우선 병합**: 다른 카드가 `WAIT_FOR` 로 기다리는 선행 카드가 병합 대기 중이면, 나머지 카드는 자동 병합을 최대 `MERGE_HOLD_MAX_MIN`(90)분 미루고 ⏸ 알림을 1회 보낸다(`lib.mergeHoldFor` — 먼저 병합하면 base 가 움직여 선행 카드가 또 충돌한다). **승인 뒤 새 커밋**이 보이면(`staleApproval`) 승인 무효화 → 재리뷰. **승인이 아예 없는 PR**(`lib.unreviewedPRs` — 충돌 · CI 실패 · 낡은 승인 제외)이 있는데 그 카드의 리뷰 루프가 살아 있지 않으면(재부팅 · 중지로 재리뷰가 끊김) 리뷰부터 다시 태운다(병합 대기 1회당 최대 `UNREVIEWED_REVIEW_MAX`(2)번, 넘기면 ⚠️ 알림 후 사람 확인 대기). 죽은 프로세스가 남긴 리뷰 루프 락은 이때 치운다. 병합 직전 **base 보다 뒤처진 PR** 은 base 위로 rebase 한 뒤 재리뷰 · CI 를 거쳐 병합 | 자동 병합 실패 · 충돌 해소 실패 · CI 수정 상한 소진 · 새 커밋 재리뷰 실패 · 승인 없는 PR 재리뷰 실패 시 중단 |

- **이미 진행된 카드는 건너뛴다**: 시작 단계는 카드의 라벨/상태로 판정한다(`lib.epicTaskStep`) —
  `claude-pr` 있으면 `ci`, `claude-answered` 있으면 `build`, `claude-planned` 만 있으면 `adopt` …
  중단 후 재개하거나 사람이 중간까지 해둔 카드에서 **중복 실행되지 않는다**.
  (`claude-pr` 를 `await-merge` 가 아니라 `ci` 로 보내는 이유: `ci` 는 초록이면 즉시 통과하고,
  중단된 사이 base 가 움직여 CI 가 깨져 있는 경우가 실제로 있다)
- **에픽 설계안 주입**: 시작 시 에픽 본문을 `.state/<EPIC>.epic-design.md` 로 저장하고,
  `EPIC_KEY`·`EPIC_SUMMARY`·`EPIC_DESIGN_FILE` 을 `run-jira-agent.sh` 에 넘긴다. 스크립트는 이를
  `EPIC_CTX` 로 만들어 **plan·build 프롬프트 공통**에 붙여, 모든 하위 태스크가 같은 설계 방향으로 구현되게 한다.
- **처리 순서 = Jira 순위(Rank)**: 하위는 `ORDER BY Rank ASC` 로 조회한다 — Jira 백로그·에픽 화면에서 카드를 끌어다
  놓은 순서가 곧 처리 순서다(대시보드에 별도 순서를 저장하지 않는다). 태스크 경계마다 다시 조회하므로 **실행 중에 순서를 바꿔도
  다음 태스크부터 반영**된다. Rank 로 정렬할 수 없는 프로젝트(JQL 오류)는 생성순으로, `parent` 절이 안 먹는 구형 프로젝트는
  `"Epic Link"` 로 폴백한다(**JQL 오류=HTTP 400 일 때만** — 네트워크 오류로 폴백하면 순서가 굳는다) — 시도 순서 `parent·Rank → parent·생성순 → Epic Link·Rank → Epic Link·생성순`(`lib.searchEpicChildren`,
  러너·`/api/epics/:key/children` 공용). 성공한 조합은 그 실행 동안 기억한다.
- **선행 관계(blocks 링크)**: 카드에 Jira 기본 링크 **`is blocked by`**(`Blocks` 타입의 inward 쪽)가 걸려 있으면, 그 선행 카드가
  **모두 완료**(Done 카테고리 또는 설정의 완료 상태)될 때까지 그 카드를 건너뛰고 **순위상 다음 카드**를 먼저 처리한다
  (`lib.epicBlockers` · `lib.nextEpicTask`). 에픽 밖 카드도 선행으로 인정한다. 선행 판정 기준이 '병합 완료'인 이유: 아직 병합 안 된
  PR 위에 다음 작업을 쌓으면 리뷰 반영 때 충돌한다.
  - 에픽 안의 선행은 순서상 먼저 처리·병합되므로 자연히 풀린다. **남은 카드가 전부 선행 대기**(에픽 밖 선행 미완료·순환 링크)면
    에픽을 '완료'로 끝내지 않고 **`paused`**(사유 `선행 대기: K-2 ← X-1(진행 중) · …`) + Slack 알림으로 멈춘다(`lib.epicBlockedReason`).
  - 상태 파일 `tasks[]` 의 `state` 는 `current` / `pending` / **`blocked`**(+`waitingOn: [선행 키]`), 대시보드 태스크 목록에는
    `⛔ 선행 대기: X-1` 배지가 붙는다.
- **동시 실행(선택, 기본 0 = 순차)**: 옵션 `parallelExtra`(추가 동시 실행 수, 0~4)를 주면 선행이 없는 카드를
  **최대 1+N 건 함께** 진행한다. 스케줄은 `lib.runEpicSlots`(부수효과는 훅으로 받는 순수 스케줄러 — 가짜 카드로 테스트):
  - **슬롯 채우기**: 빈 슬롯마다 하위 목록을 다시 조회해 `lib.pickEpicTasks` 로 순위순·선행 없음·진행 중 아님인 카드를 고른다.
    재개 지점이 남은 카드는 순위와 무관하게 먼저 고른다(동시 수를 줄인 뒤 재개해도 멈춘 카드가 밀려나지 않게).
    카드가 끝날 때 즉시, 그 외에도 60초마다 다시 본다 — 선행 해제·카드 추가·**실행 중 동시 수 변경**이 반영된다
    (줄이면 돌던 카드는 끝까지 가고 새 카드만 덜 띄운다).
  - **병합 대기도 슬롯을 차지한다**: 카드 한 장의 처리는 병합까지 끝나야 슬롯을 비운다. 열린 PR 수가 동시 실행 수로 묶여
    리뷰 부담·같은 repo 충돌이 예측 가능한 범위에 머문다.
  - **선행 카드가 진행 중이면** 그 카드는 선행이 완료(병합)될 때까지 슬롯을 받지 못한다(순차일 때와 같은 기준).
  - **한 카드가 실패하면** 새 카드는 더 시작하지 않고, 함께 돌던 카드가 모두 끝나면 `paused`. 사유는 `K-1 · ci: … / K-3 · build: …`
    처럼 카드별로 이어 붙이고, 돌던 카드가 남아 있는 동안에는 `⏸ … 진행 중인 N건이 끝나면 멈춥니다` Slack 알림을 따로 보낸다.
  - **작업 공간은 안 부딪친다**: clone 은 카드마다 `<repo>-<KEY>`, 카드 락(`.state/<KEY>.lock`)도 카드별이다. 승인 무효화 임시 파일도 PR 별로 둔다.
    다만 **같은 repo 를 고치는 카드끼리는 병합 시 base 충돌**이 날 수 있다(병합 대기의 충돌 해소가 처리). 사용량(토큰)은 동시 수만큼 빨리 소진된다.
  - **충돌 해소 요청 파일**은 하나지만, 러너는 **자기 카드 앞으로 온 요청만** 가져가고 다른 진행 중 카드의 요청은 남겨 둔다.
  - 러너 로그(`loop-epic.log`)는 카드들의 하위 스크립트 출력이 섞여 찍힌다 — 카드별 엔진 로그는 대시보드의 카드 로그로 본다.
- **트리거 라벨은 그 태스크 차례에만 붙인다**: 아직 차례가 아닌 하위 카드는 `claude-work` 가 없으므로
  plan/build 스케줄 루프의 탐지 JQL 에 잡히지 않는다 → 루프가 순서를 앞질러 가져가는 일이 없다.
  (이미 `claude-work` 가 붙어 있던 카드는 루프도 볼 수 있으니, 에픽 실행 중에는 두 루프를 멈춰두는 것을 권장 — UI 에도 안내)
- **중단 시 자동 재시도(선택, 기본 꺼짐)**: 중단 사유가 **시간이 지나면 풀리는 종류**면 대시보드가 대신 재개한다.
  - **감시 주체는 백엔드**(60초 주기). 러너는 중단 시 종료되므로 자기 자신을 되살릴 수 없고, 백엔드가 감시하면
    **러너가 크래시로 죽어 상태 파일만 남은 경우**도 같은 경로로 복구된다. 대시보드가 켜져 있어야 동작한다.
  - **재시도 대상**(`lib.classifyPause`): 사용량 한도(토큰) 소진 · rate limit · 429 · overloaded(`usage-limit`),
    **남은 카드가 모두 선행 대기(`blocked`)** — 에픽 밖 선행 카드가 끝나면 풀린다,
    그 외 실행 실패·타임아웃·네트워크 오류(`transient`).
    **재시도하지 않음**: 제안 답변 없음 · 리뷰 미승인 · 자동 병합 실패(`needs-human`), 카드 답변 대기(`awaiting-answer`)
    — 시간이 지나도 결과가 같아 사람이 봐야 한다.
  - **언제 재시도하나**: 사용량 한도면 엔진이 알려주는 **해제 시각을 파싱해 그 직후**(+2분)에 재시도한다
    (`lib.parseUsageLimitReset` — `You've hit your session limit · resets 1:40pm (Asia/Seoul)` 형식).
    **실측상 해제까지 9시간 34분이 걸린 사례가 있어 고정 백오프로는 닿지 않는다.**
    시각을 못 읽으면 **10분 → 30분 → 1시간 → 2시간 → 4시간** 백오프(마지막 값 유지).
  - **횟수**: 기본 5회(1~20). 카운터는 **진행 지점(멈춘 카드들의 `카드:단계` 목록)이 바뀌면 리셋**되므로, 한 지점에서 반복 실패할 때만 상한이 걸린다.
    러너가 다시 뜬 것만으로는 리셋하지 않는다 — 그러면 상한이 영원히 걸리지 않는다.
  - 기록은 `.state/<EPIC>.epic.retry.json`(`{signature, attempt, nextRetryAt, kind, label}`), 재시도마다 Slack `🔄` 알림.
    대시보드는 중단 상태에서 `🔄 자동 재시도 1/5회 — 사용량 한도(토큰) 소진 · 13:42 예정` 또는 재시도하지 않는 사유를 표시한다.
- **중단·재개**: 어떤 단계든 실패하면 상태를 `paused` 로 남기고 **Slack + 대시보드 알림** 후 종료한다(동시 실행이면 돌던 카드가 끝난 뒤).
  대시보드의 **[이어서 진행]** 은 그 태스크의 **그 단계부터**, **[이 단계 건너뛰기]** 는 **다음 단계부터** 재개한다.
  단, `approve` 에서 재개하면 승인 확인 전에 미승인 PR 의 **리뷰 루프를 한 번 다시 돌린다** — 승인 확인만 하면 반영 없이 즉시 다시 멈추기 때문이다.
  재개 단계는 **멈췄던 그 카드에만** 적용된다(그 사이 사람이 카드를 끝냈으면 다음 카드는 처음부터 판정).
  동시 실행이면 재개 지점이 카드마다 다르다 — 상태 파일 `workers[]` 에서 `lib.epicResumePoints` 로 `[{key, step}]` 를 만들어
  `EPIC_RESUME_POINTS` 로 넘기고, [건너뛰기]는 **멈춘 카드 전부**를 각자 다음 단계로 보낸다(마지막 단계라 건너뛸 곳이 없는 카드는 빠져 다시 판정).
  예전 상태 파일(`current`/`step` 하나)도 같은 함수로 읽는다.
- **크래시 복구**: 상태 파일 기반이라 대시보드·PC 를 재시작해도 멈춘 지점이 보존된다. 락 없이
  `status:"running"` 으로 남은 상태 파일은 러너가 비정상 종료된 것으로 보고 `paused` 로 정규화해 재개 대상이 된다.
- **중복 실행 방지**: 러너는 에픽당 하나 — `.state/<EPIC>.epic.lock`(+`.pid`/`.phase`). 동시 실행은 이 러너 '안에서' 카드를 여러 장 돌리는 것이다.
- **중지**: `.state/<EPIC>.epic.stop` 플래그(대시보드 '중지' 버튼) 또는 프로세스 트리 SIGTERM. 진행 중 하위 작업까지 함께 종료된다.
- **상태 파일**: `.state/<EPIC>.epic.json` — `{status, reason, lastError, pausedAt, step, stepStartedAt, index, total, parallel, current:{key,summary,step,waitingSince}, workers[], tasks[], repos[], autoMerge, autoMergeAfterMin, autoMergeAt, autoMergeState, autoResolveConflict, conflictAfterMin, conflictSince, conflictAt, conflictState, conflictPRs[]}`.
  `workers[]` 는 진행 중(또는 멈춘) 카드별 `{key, summary, step, stepStartedAt, status: running|failed|stopped, reason, waitStartedAt, autoMergeAt, autoMergeState, conflictPRs[], …}` —
  끝난 카드는 빠지므로 중단·중지 시 남은 항목이 곧 카드별 재개 지점이다. `current`·`step`·병합 대기 필드는 **대표 카드 하나**(멈춘 카드가 있으면 그 카드)를 그대로 비춘 예전 호환 필드다.
  `lastError` 는 실패한 엔진 출력의 끝 2000자 — 자동 재시도가 사유를 분류하고 한도 해제 시각을 읽는 근거다.
  옵션 파일은 별도(`.state/<EPIC>.epic.opts.json`) — 러너가 쓰는 상태 파일과 분리해 대시보드가 실행 중에도 안전하게 고칠 수 있게 했다.
  대시보드가 5초마다 폴링해 진행률·현재 단계·**단계 경과 시간**·중단 사유를 표시한다.
- **하트비트(15초)**: `build` 처럼 수십 분 걸리는 단계에서도 상태 파일의 `updatedAt` 을 주기적으로 갱신한다.
  이게 없으면 대시보드가 "마지막 갱신 20분 전"으로 보여 **멈춘 것처럼 읽힌다**(실제로는 엔진이 작업 중).
- **에이전트 요청을 러너가 대신 처리**(`lib.parseAgentRequests` · `handleAgentRequests`): 헤드리스 에이전트에서 권한 판정에 자주 거절되는 작업은 표시로 요청하고, 러너가 에이전트 실행(`runScript`)이 끝날 때마다 처리한다. 허용 동작은 둘뿐이다.
  - `FOLLOWUP_CARD: <제목> — <할 일>`: 같은 에픽 아래 후속 카드(원래 카드의 프로젝트·이슈 유형·`repo_*` 라벨·담당자를 따름)를 만들고 원래 카드에 코멘트·Slack `🧩` 알림. 한 실행당 3장, 카드당 5장, 같은 제목은 한 번(`.state/<KEY>.followups.json`). 이력 `followup`.
  - `CANCEL_RUN: <owner/repo>#<실행 id>`: 이 에픽 대상 repo 의 Actions 실행만 `gh run cancel`. 다른 repo 요청은 무시.
  - 프롬프트 `REQUEST_INSTR`(build·rework): 이 작업은 직접 하지 말고 표시를 남기며, 남겼으면 실패 사유로 삼지 않게 한다.
  - 배경: 2026-11-25~26 후속 카드 생성·옛 CI 실행 취소가 권한 거부로 실패해 `REWORK_FAILED` 로 멈춘 5건.
- **원래부터 깨진 CI · 한 번 재실행**: PR 의 CI 실패를 바로 'CI 수정' 으로 보내지 않는다.
  - **한 번 재실행**: 같은 head 커밋에서 처음 실패하면 실패한 작업만 `gh run rerun <실행> --failed` 로 한 번 다시 돌린다(수정 회차로 세지 않음). 취소·시간 초과·러너 부하로 난 실패를 걸러낸다(2026-11-25 physical-ai operator-console 취소, aml-lite 호스트 부하 시간 초과).
  - **baseline 판정**(`lib.preexistingFailures`·`lib.ciWithBaseline`, 취소된 결과는 빼고 그 브랜치의 다음 실행을 봄): 실패한 검사가 **base 브랜치의 최신 실행에서도 실패**했거나, base 결과가 없을 때 **서로 다른 브랜치 최신 2곳에서 모두 실패**했으면 '원래부터 깨진 검사' 로 보고, 실패한 검사가 전부 그런 것이면 CI 를 통과로 본다. repo 의 최근 완료 실행 15개와 그 작업 결과를 10분 캐시한다. 조회에 실패하면 판정을 바꾸지 않는다.
  - `ci` 단계·병합 대기·자동 병합 게이트가 모두 같은 판정을 쓴다(`cardOpenPRs`·`prCiState` 의 `ci`·`ciPreexisting`). 이 판정으로 통과한 PR 의 자동 병합은 대시보드 병합 라우트에 `force` 로 보낸다. Slack 에 `ℹ️ … base·다른 PR 에서도 실패 중인 검사라 막지 않고 진행` 을 PR·검사 묶음당 한 번 알린다.
  - 배경: 2026-11-26 ekyb-web-test-automation 의 옛 `Full E2E`(10월부터 실패) 때문에 'CI 수정 5회 반복 → 중단' 을 되풀이하던 일.
- **대기 후 자동 재처리(park)**: '실패'가 아니라 때가 되면 풀리는 멈춤은 **그 카드만 대기로 돌리고 에픽은 다른 카드를 계속 진행**한다(`lib.runEpicSlots` 의 `park`).
  - 대기로 가는 경우: ① 에이전트 출력의 마지막 대기 표시(`lib.parseParkMarker`) — `WAIT_UNTIL: <ISO 8601 시각> — <이유>`(9시 뒤·도는 중인 CI 등, 5분~24시간으로 자름, 시각을 못 읽으면 30분 뒤) · `WAIT_FOR: <선행 카드 키> — <이유>`(같은 에픽의 다른 카드가 먼저 병합돼야 할 때 — 그 카드가 **완료되는 즉시** 깨우고(`lib.runEpicSlots` 의 `wakeWaiters`, 깨는 사유 「선행 카드 완료」), 이 에픽에서 본 적 있는 선행 카드가 목록에서 빠져도(밖에서 병합) 깨운다. 30분 뒤 시각은 못 알아챌 때(다른 에픽 카드)를 위한 안전장치. 카드에 코멘트가 달려도 바로 깬다 — 2026-12-13 전에는 6시간·코멘트로 안 깸이라 EKYB-1433 이 담당자 결정 코멘트 뒤에도 몇 시간 대기했다) · `NEEDS_HUMAN: <누가 무엇을>`(실측·인프라 접근 등 사람만 할 수 있고 그것 없이는 카드 결과를 낼 수 없는 일). 에이전트 지시문(`PARK_INSTR`)은 판단·선택·레포 지정·실행 대상 변경을 사람에게 넘기며 멈추지 말고 직접 정해 진행하고(근거는 카드 코멘트), 할 수 없는 나머지는 `FOLLOWUP_CARD` 로 넘기게 한다. `DECISION` 도 되돌리기 어려운 선택에만 쓴다(2026-12-13, EKYB-1426 이 E2E 레포 지정을 사람에게 넘기고 멈춘 일). 단 **같은 실행에서 후속 카드(`FOLLOWUP_CARD`)를 만들고 `NEEDS_HUMAN` 으로 멈추면** 사람이 하라는 일이 대개 그 후속 카드이므로, 러너가 「후속 카드 X 완료 대기」(`WAIT_FOR` 와 같은 대기, 첫 장 기준)로 바꾼다(`lib.parkOnFollowups`). 후속 카드가 병합되는 즉시 깨고, 카드에 코멘트가 달려도 깬다. build 실패·리뷰 루프 실패·approve 의 '리뷰 승인이 남았습니다' 때 그 카드의 마지막 에이전트 출력에서 읽는다. ② `ci` 단계의 CI 완료 대기 한도(`EPIC_CI_WAIT_MAX_MIN`) 초과 — 15분 뒤 같은 단계부터 다시 본다.
  - **선행 관계 기록**: `WAIT_FOR: <선행 카드>` 로 대기하면 러너가 그 관계를 Jira `Blocks` 연결(이 카드 is blocked by 선행 카드)로 남긴다(`linkBlocker` · `lib.blockerLinkBody` — 막힌 카드가 `outwardIssue`, 선행 카드가 `inwardIssue`). 이미 걸려 있으면 건너뛴다. 다음에 에픽을 돌리면 러너가 선행이 남은 카드를 처음부터 시작하지 않아, 시작했다가 대기로 빠지는 헛실행(plan·build 2~3분씩)이 줄어든다(2026-12-21 EKYB-1395: 선행 연결이 없어 7장이 차례로 시작했다가 6장이 대기).
  - 다시 띄우는 때: 대기 시각이 지나면 · `NEEDS_HUMAN`·`WAIT_FOR` 카드는 Jira 카드 `updated` 가 대기 뒤로 바뀌면(담당자 코멘트 등) 바로, `NEEDS_HUMAN` 은 아니어도 `EPIC_PARK_HUMAN_RECHECK_MIN`(기본 60분)마다 · 대시보드·Slack 의 [이 카드 다시 시도] 요청. 대기 중 사람이 카드를 완료해 목록에서 빠지면 대기를 풀고 완료로 센다.
  - 같은 카드를 `EPIC_PARK_MAX`(기본 8)번 넘게 대기에서 다시 띄우면 그때는 종전대로 실패로 멈춘다(무한 재시도 방지).
  - **선택지 없는 '결정 필요' 실패**(`lib.parkFromOutput`): 대기 표시도 DECISION 선택지도 없이 마지막 실패 줄(`REWORK_FAILED`·`FAILED`·`PR_NOT_CREATED`)이 '담당자 결정·확인 필요' 로만 끝나면 `NEEDS_HUMAN` 처럼 대기로 돌린다(그대로 두면 자동 결정이 작동하지 못한 채 에픽이 멈춘다). 선택지가 있으면 종전대로 결정 알림·자동 결정으로 간다.
  - 프롬프트 `DECISION_INSTR`(build): 결정이 필요해 멈추면 반드시 `DECISION`·`DECISION_OPTION`·`DECISION_DEFAULT` 를 내게 하고, 한 번에 끝낼 수 없는 범위면 '지금 된 것만 PR + 남은 일은 후속 카드' 선택지를 권장안으로 두게 한다.
  - 워커 상태 `waiting`(+ `wakeAt`), 처리 이력 `parked`, Slack `⏳ … 이 카드만 대기로 돌리고 다른 카드는 계속 진행` / `🔁 … 다시 시도`. 대기 카드만 남으면 러너는 끝나지 않고 가장 이른 대기 시각(또는 60초 폴링)까지 잔다.
  - **동시 실행 수와의 관계**: 대기 카드는 자리를 차지하지 않는다 — 기다리는 동안 빈 자리에 다른 카드가 들어가므로, 대시보드 워커 목록에는 `동시 실행 수 + 대기 카드 수` 만큼 보일 수 있다(대기 카드는 엔진을 돌리지 않음). 대신 **깨어날 때는 동시 실행 수 안에서만** 띄운다: 시각이 된 대기 카드는 빈 자리가 생길 때 새 카드보다 먼저, 일찍 대기 시각이 된 순서로 다시 띄운다(이전에는 시각이 되면 자리와 관계없이 바로 띄워 상한을 넘겼다). Slack · 대시보드의 다시 시도 요청은 사람이 직접 고른 것이라 상한과 관계없이 바로 띄운다.
  - 프롬프트: `run-jira-agent.sh` 의 `PARK_INSTR` 가 build·rework 종료 규칙에 위 표시를 쓰라고 지시한다(선택만 있으면 되는 경우는 DECISION).
  - 배경: 2026-11-25~26 AML-298(9시 대기·CI 진행 중)·EKYB-1199(실측) 처럼 같은 실패를 반복하다 에픽 전체가 멈추던 일.
- **하루 요약**: 대기·자동 재시도·baseline 으로 스스로 풀리지 않는 것만 매일 9시(KST) Slack 한 번으로 모아 알린다 — 멈춘 에픽, 실행 중 에픽의 멈춘 카드, 사람 작업 대기 카드(`GET /api/epics/digest` 와 같은 내용, 서버가 10분마다 시각 확인).
- **자동 병합(선택, 기본 꺼짐)**: 리뷰 승인까지 끝난 PR 을 사람이 오래 병합하지 않으면 러너가 대신 병합한다.
  - 조건(모두 충족해야 병합): ① 옵션 켜짐 ② `await-merge` 진입 후 **대기 시간**(기본 60분, 1~1440) 경과
    ③ 이 카드의 **열린 PR 이 전부 리뷰 승인**(`CLAUDE-REVIEW-APPROVED`). 미승인 PR 이 하나라도 있으면
    시간이 지나도 병합하지 않는다(승인 게이트를 시간으로 우회하지 않기 위해).
    승인은 **지금 PR head 에 대한 것만** 유효하다(`lib.approvalOf`): 마커 코멘트의 `<!-- CLAUDE-REVIEW-APPROVED:<sha> -->`
    가 head SHA 와 같아야 하고, SHA 가 없는 옛 마커는 코멘트 시각이 head 커밋 시각 이후여야 한다.
    승인 뒤 커밋이 올라왔는데 무효화가 빠진 PR(중단·재개로 '재리뷰 필요' 표시가 사라진 경우, 사람의 직접 푸시 등)은
    `approve`·`await-merge` 에서 기존 승인을 `CLAUDE-REVIEW-SUPERSEDED-BY-NEW-COMMIT` 로 무효화하고 리뷰부터 다시 태운다
    (2026-11-25 PHYS-602 — CI 수정 커밋이 리뷰 없이 '승인됨' 으로 병합된 일 대응). 대시보드 PR 목록(`?approved=1`)도 같은 판정이다.
    ④ **열린 PR 의 CI 가 전부 초록**. `ci` 단계에서 초록을 확인하고 왔더라도 병합 대기 중 base 가 움직여
    다시 깨질 수 있어, 그 회귀를 여기서 한 번 더 막는다(`ci-failed`/`ci-pending`). **판정 불능도 막는다**
    (`ci-unknown` — gh 조회 실패). 모르면 병합하지 않는 쪽이 안전하고, 다음 폴링에서 다시 판정하므로 스스로 풀린다.
    체크가 아예 없는 repo(`none`)는 종전대로 통과.
  - 병합은 **대시보드 `/api/cards/:key/merge`** 로 수행한다 — 병합뿐 아니라 **카드 완료 전환·완료 내역 최종 갱신·clone 정리**까지
    함께 처리해야 `await-merge` 가 통과하기 때문. 따라서 **대시보드가 떠 있어야 동작**하며, 꺼져 있으면 병합하지 않고 계속 대기한다.
  - **한 번만 시도**한다. 실패하면(충돌·권한 등) 사유와 함께 `paused` 로 중단하고 알린다(무한 재시도로 PR 을 계속 두드리지 않음).
  - 옵션은 `.state/<EPIC>.epic.opts.json` 에 저장되고 러너가 **폴링마다 다시 읽으므로 실행 중에 켜고 꺼도 즉시 반영**된다.
    재개(`/run/resume`)도 저장된 설정을 그대로 이어간다.
- **base 따라잡기(충돌 없이 뒤처진 PR)**: 'base 최신 필수' 보호 규칙이 켜진 저장소는 충돌이 없어도 base 보다 뒤처진
  PR(`mergeStateStatus=BEHIND`, `lib.isBehind`)의 병합을 거부한다. 같은 에픽의 형제 PR 이 먼저 병합되면 흔히 생긴다.
  러너는 **자동 병합 직전**에 뒤처진 PR 이 있으면, 또는 병합이 `head branch is not up to date` 로 거부되면(`lib.isBehindMergeError`)
  GitHub `update-branch`(rebase)로 그 PR 을 base 위로 올리고 `🔄` 알림을 보낸다. 새 커밋이 생기므로 다음 폴링에서
  **승인 무효화 → 재리뷰 → CI** 를 다시 거친 뒤 병합한다. 한 카드의 병합 대기에서 최대 `BEHIND_UPDATE_MAX`(3)회까지 하고,
  넘기거나 update-branch 가 실패하면 예전처럼 '자동 병합 실패' 로 멈춘다.
- **base 충돌 자동 해소(선택, 기본 꺼짐)**: 병합 대기 중 base 가 움직여 **충돌**(`mergeable=CONFLICTING`)난 PR 은
  병합도 리뷰도 더 나아가지 못한다. 러너가 이를 감지해 **버튼이 달린 알림을 1회** 보내고,
  옵션이 켜져 있으면 **대기 시간**(기본 15분, 1~1440) 뒤 대신 해소한다.
  - 순서: `RESOLVE_CONFLICT=1 run-jira-agent.sh <KEY> build`(그 PR 한정) → `git rebase origin/<base>` 로 충돌 해소 →
    **PR 전 검증**(테스트/빌드) → `git push --force-with-lease` → **기존 승인 무효화**
    (`CLAUDE-REVIEW-APPROVED` → `CLAUDE-REVIEW-SUPERSEDED-BY-CONFLICT-FIX`) → `run-review-loop.sh`(REVIEW_FIRST=1)로 **재리뷰**.
    해소 커밋은 아무도 보지 않은 코드이므로 CI 수정([4.3e](#43e-ci-단계-ci-실패-자동-수정))과 **같은 규칙**으로 다시 리뷰를 받는다.
  - **대기 시간의 기준은 '충돌을 처음 감지한 시점'** 이다. 사람이 먼저 해소하면 기준 시각은 사라지고, 다시 충돌나면 처음부터 센다.
  - 안전하게 해소할 수 없으면 하위 스크립트가 **푸시하지 않고 비정상 종료**하고, 러너는 사유와 함께 `paused` 로 중단한다.
  - **성공 판정은 PR 상태로도 한다**(`lib-pr.sh` 의 `pr_conflict_resolved`): 에이전트의 마지막 답에 PR 주소가 없어도, 실행 전에 적어 둔 대상 PR head 가 바뀌었고 GitHub 가 `MERGEABLE` 로 보면(푸시 직후 `UNKNOWN` 이면 10초 간격 최대 6번 다시 본다) 해소 성공으로 본다. 예전엔 해소 · 푸시를 끝내고도 답이 엉뚱한 알림 설명으로 끝나 '미완료'로 몰리고 에픽이 새 카드를 꺼내지 않았다(EKYB-1311).
  - **자동 병합 게이트에도 반영**된다(`mergeReadyState → "conflicting"`): 충돌 PR 은 승인·시간과 무관하게 자동 병합하지 않는다.
    예전엔 병합을 시도했다가 실패해 그대로 멈췄다.
  - 꺼져 있어도 **PR 목록의 `⚠️ 충돌 해소·재푸시` 버튼**과 **Slack 알림 버튼**으로 즉시 실행할 수 있다.
    러너가 **병합 대기 중**이면 요청 파일(`.state/<EPIC>.epic.conflict.json`)로 러너에게 넘겨 **러너가 직접** 처리하고
    (밖에서 따로 돌리면 카드 락이 부딪히고 승인 무효화·재리뷰를 러너가 모른 채 지나간다),
    러너가 **멈춰 있으면** 대시보드가 단건 실행한 뒤 **끝나면 그 지점부터 자동으로 이어서 진행**한다.
- **병합 대기 PR 조작**: 패널의 **PR 목록**(`EpicPrs`)에서 현재 태스크의 PR 을 repo 별로 보고 바로 병합한다 —
  PR 마다 리뷰 승인 여부(`✓ 리뷰 승인`/`미승인`)·병합 가능 여부(`✓ 병합 가능`/`⚠️ 충돌`/`⟳ base 갱신됨`)·
  사람/자동화 구분을 배지로 표시하고, **개별 병합 · 체크박스 선택 병합 · 전체 병합(자동화 PR)** 을 지원한다(15초 갱신).
  **`⚠️ 충돌` PR 에는 `충돌 해소·재푸시` 버튼**이 함께 뜬다(개별 · 상단 일괄).
  멀티 repo 로 PR 이 여러 개인 경우가 기본이라, 병합 전 대상 목록을 확인 창에 나열하고 순차로 병합한 뒤 성공/실패 건수를 알린다.
  목록은 `?strict=1` 로 **브랜치·제목에 그 카드 키가 있는 PR 만** 가져온다(형제 카드 PR 혼입 방지).
- **진행 상황 확인**: 대시보드 '에픽 연속 개발' 패널의 로그 창에서 두 가지를 3초 간격으로 볼 수 있다 —
  **진행 로그**(`loop-epic.log`: 단계 전환·라벨·PR·중단 사유)와 **엔진 상세 로그**
  (`agent-logs/<현재카드>-<plan|build|review>.log`: 도구 호출·메시지·결과). `●` 는 **지금 활동 중인** 로그를 가리키고,
  '맨 아래 따라가기'로 새 줄을 자동 추적한다(위로 스크롤하면 자동 해제).
- **`build` 안의 승인까지 리뷰 루프 표시**: `build` 단계는 PR 생성 후 `run-review-loop.sh` 가 이어서 도는데,
  이 루프는 **별도 프로세스라 에픽 상태 파일에 나오지 않는다**. 그대로 두면 build 가 30분 넘게 멈춘 것처럼 보이므로,
  패널이 `/api/cards/:key/review-loop` 를 함께 폴링해 **`🔁 승인 루프 2/5회차 · 리뷰 중`** 을 표시하고,
  엔진 로그의 `●` 도 루프의 현재 `step` 을 따라 실제로 갱신되는 로그를 가리킨다 — **리뷰 중(`review`)이면 `review` 로그,
  반영 중(`rework`)이면 `build` 로그**(반영은 `run-jira-agent.sh` 의 build 단계로 돌아 `<KEY>-build.log` 에 쌓인다).
  예전엔 루프가 돌기만 하면 `review` 에 고정돼, 반영 중에는 직전 회차의 멈춘 리뷰 로그를 보게 했다.
- **Slack 알림**: 시작 `🧭`, 태스크 시작 `▶️`, 병합 대기 `⏳`, **병합만 남음 `✅ … 리뷰 승인 + CI 통과`**, **base 충돌 `⚠️`**, 태스크 완료 `✅`, 중단 `⏸`, 중지 `⏹`, 에픽 완료 `🎉`.
- **'병합만 남음' 알림**: `await-merge` 폴링에서 열린 PR 이 **전부 승인 + CI 통과**(`lib.isMergeReady`)가 되는 순간 **병합 버튼과 함께 1회** 보낸다. 리뷰 루프의 승인 알림은 승인 시점에 한 번만 나가는데 그때는 CI 가 아직 도는 경우가 많아, 그 버튼이 CI 게이트에 막힌 뒤 CI 가 초록이 돼도 아무도 알려주지 않던 빈틈을 메운다. `await-merge` 폴링은 **매 회 PR 을 조회**한다 — 자동 병합·자동 충돌 해소가 꺼져 있어도 '병합만 남음'·'base 충돌' 은 알려야 하기 때문.
- **병합 대기 진입 알림은 첫 PR 조회 뒤 한 번만, `[병합]` 버튼 없이**: 이미 승인 + CI 통과면 `⏳` 안내를 따로 보내지 않고 '병합만 남음' 알림(`[병합]`·`[중지]`·PR 링크)에 자동 병합·자동 충돌 해소 안내를 합쳐 1건만 보낸다. 첫 조회에서 base 충돌이면 충돌 알림이 안내를 겸한다. 그 밖(CI 진행 중·미승인·조회 실패)에는 버튼 없는 `⏳ … 리뷰 승인·CI 통과가 확인되면 병합 버튼을 보냅니다` 만 보낸다(`lib.awaitMergeEntryNotice`). 예전에는 진입하자마자 `[병합]` 버튼 달린 `⏳` 를 보내고 몇 초 뒤 첫 폴링에서 '병합만 남음' 을 또 보내, 버튼 달린 병합 요청이 2건씩 왔다.
- 진행 로그는 `loop-epic.log`(대시보드 '실시간 로그'), 엔진 상세 로그는 기존대로 `agent-logs/<KEY>-<phase>.log`.
- **요구사항**: 하위 태스크 조회는 `parent = <EPIC>` JQL 을 쓰고, 안 먹는 구형(company-managed) 프로젝트는
  `"Epic Link" = <EPIC>` 로 자동 폴백한다. `await-merge` 의 병합 감지 가속은 대시보드가 떠 있을 때만 동작하고,
  꺼져 있어도 카드 상태 확인으로 정상 판정한다.

#### 4.3e ci 단계 (CI 실패 자동 수정)

에픽 러너의 `ci` 단계(`stepCi` → `ciFixLoop`)는 **PR 의 CI 가 초록이 될 때까지** 스스로 고친다.
`build`(개발·PR·리뷰 승인) 와 `approve`(승인 확인) **사이**에 있다 — CI 를 고치면 코드가 바뀌므로,
그 자리에서 재리뷰까지 끝내고 `approve` 가 최종 승인 마커를 확인하는 순서가 되게 하기 위해서다.

**왜 필요했나**: 예전에는 CI 를 **아무 데서도 보지 않았다**. `shouldAutoMerge` 는 '옵션·시간·리뷰 승인'
세 가지만 봤고, `mergeable`/`mergeStateStatus` 는 조회해서 담아두기만 하고 쓰지 않았다.
`develop` 에 브랜치 보호가 없는 repo 에서는 GitHub 도 막지 않아, **CI 가 빨간 PR 이 그대로 병합됐다**
(실측: PHYS-126 `#45`, PHYS-127 `#46` 둘 다 실패 체크를 단 채 병합됨).

**한 회차는 한 가지 일만 한다.** 판정 → 조치 → 다시 판정을 `EPIC_CI_LOOP_MAX`(기본 5) 회 반복한다:

| 상태 | 하는 일 |
|------|---------|
| CI 실패 | `CI_FIX=1 run-jira-agent.sh <KEY> build` 로 수정 회차 실행 |
| CI 초록 + 수정 커밋 없음 | 통과 → 다음 단계 |
| CI 초록 + 수정 커밋 있음 | 기존 승인 마커 **무효화** 후 `run-review-loop.sh` 재실행 → 다음 회차에서 CI 재판정 |

- **CI 판정은 한 곳에서**: `lib.ciStateOf(statusCheckRollup)` 이 `pass`/`fail`/`pending`/`none` 을 낸다.
  하나라도 실패면 `fail`(도는 게 남아 있어도 기다리지 않는다), `SKIPPED`·`NEUTRAL` 은 통과,
  `CANCELLED`·`TIMED_OUT`·`ACTION_REQUIRED` 는 실패로 본다. 자동 병합 게이트도 같은 함수를 쓴다.
  rollup 에는 같은 커밋의 **모든 실행**이 섞여 오므로 같은 체크(워크플로+잡 이름, StatusContext 는 context)는
  **가장 최근 실행만** 본다(`lib.latestChecks`) — `concurrency: cancel-in-progress` 로 밀려 취소된 옛 실행의
  `CANCELLED` 가 뒤 실행의 통과와 함께 남아, 이미 초록인 PR 을 실패로 읽고 CI 수정 루프를 헛돌리던 문제를 막는다.
  다시 돌지 않은 취소는 여전히 실패다.
  이름만으로는 부족해 **실행 단위로도 거른다**: `needs` 로 묶인 잡(e2e·runtime 등)은 앞 잡이 끝나야 새 실행에 항목이
  생기므로, 그 사이엔 옛 실행의 `CANCELLED` 만 남아 '가장 최근'으로 뽑혔다(aml-lite PR #35 에서 CI 수정 회차 낭비).
  그래서 **같은 워크플로에 더 새 실행(체크 URL 의 run id 가 큰 것)이 있으면 옛 실행의 `CANCELLED` 는 버린다**.
  옛 실행의 `FAILURE` 는 남긴다(새 실행에 그 잡이 없을 수 있어 진짜 실패를 숨기지 않기 위해).
- **원인 분류는 엔진이 로그를 읽고 한다**: `CI_FIX` 프롬프트는 실패 잡 로그(`gh run view --log-failed`)를
  **반드시 읽고** 두 갈래로 나누게 한다 —
  (a) **코드와 무관한 일시적 실패**(패키지 미러 다운·네트워크 타임아웃·러너 자원·명백한 플레이크)
  → 코드를 고치지 않고 `gh run rerun --failed` 로 실패 잡만 재실행하고 `CI_RERUN_ONLY` 를 출력.
  (b) **이 PR 때문에 깨진 것**(테스트·타입·린트·컴파일·마이그레이션) → 고치고 로컬 검증 후 푸시하고 `CI_FIX_PUSHED` 를 출력.
  애매하면 (b). 단 **같은 잡이 재실행으로 또 깨졌으면 플레이크가 아니다**.
- **검사 무력화 금지**: 실패 테스트 삭제·skip/xfail, 린트/타입 무시 주석, 워크플로에서 잡 제거나
  `continue-on-error` 추가는 프롬프트에서 명시적으로 금지한다. 초록으로 만드는 게 목적이지 검사를 없애는 게 아니다.
  안전하게 고칠 수 없으면 비정상 종료해 사람에게 넘긴다.
- **CI 수정 커밋은 재리뷰 대상**: 고친 코드는 아무도 안 본 코드다. 기존 승인 마커
  `CLAUDE-REVIEW-APPROVED` 를 `CLAUDE-REVIEW-SUPERSEDED-BY-CI-FIX` 로 **치환**하고 무효 사유를 덧붙인 뒤
  (봇이 쓴 자기 코멘트만 편집 — 남의 코멘트나 리뷰 기록은 지우지 않는다) `REVIEW_FIRST=1` 로 리뷰 루프를 다시 태운다.
  재리뷰가 반영 커밋을 더할 수 있으므로, 그 다음 회차에서 CI 를 다시 본다.
- **CI 완료 대기**: 푸시·재실행 직후 20초 여유를 둔 뒤 `EPIC_CI_POLL`(기본 30초)로 폴링해
  도는 체크가 없어질 때까지 기다린다. 한도는 `EPIC_CI_WAIT_MAX_MIN`(기본 40분) — 넘기면 중단한다.
  체크가 하나도 안 잡히는 상태(`none`)는 **3분간은 '아직 안 올라옴'으로 보고 기다린다**(푸시 직후 경합).
- **같은 실패가 그대로면 바로 멈춤**: 수정 회차가 끝난 뒤 다시 본 CI 가 같은 커밋 · 같은 실패 작업(job id, `lib.ciFailSig`)이면 새 커밋도 재실행도 없었던 것이라 회차를 더 쓰지 않고 `수정 회차 뒤에도 같은 CI 실패(…)가 그대로입니다 — … 러너 · 인프라 문제일 수 있습니다` 사유로 멈춘다. 재실행이 '이미 실행 중'으로 거절되거나 에이전트가 고칠 것을 못 찾으면 1분 간격으로 한도만 소진했다(AML-838 #761, 2026-12-22 — 러너 PC 에 남은 QA 설치본 때문에 windows-native 사전 점검이 실패했는데 5회를 두 번 4분 만에 소진).
- **소진 시**: `CI 수정 반복 N회 후에도 정리되지 않았습니다` 사유로 `paused`. 이건 `needs-human` 으로
  분류돼 **자동 재시도하지 않는다**(같은 수정을 다시 돌려도 결과가 같다). 다만 그 실패가 **사용량 한도** 때문이면
  그쪽 분류가 우선이라 한도 해제 시각에 자동 재개된다.
- **조회 실패를 '결과 없음'으로 삼키지 않는다**: 승인·CI 판정에 쓰는 gh 호출은 `ghJsonStrict` 로 실패를
  던진다. 조용히 빈 배열을 주면 **미승인 PR 이 승인된 것처럼, CI 실패가 없는 것처럼** 보인다.
  `await-merge` 폴링도 조회가 실패한 회차는 아예 판정하지 않고(`pr-lookup-failed`) 다음 폴링에서 다시 본다.

#### 4.3f 리뷰 승인 알림의 CI 게이트 (lib-notify.sh)

**문제**: 승인 알림은 승인 마커만 보고 `[병합]` 버튼을 붙여 보냈는데, **승인 시점엔 CI 가 대개 아직 돌고 있다.**
그 버튼을 누르면 병합 라우트의 CI 게이트(`ci-pending`)에 막혀 아무 일도 일어나지 않고,
CI 가 끝난 뒤 에픽 러너의 '병합만 남음' 알림이 또 와서 그때야 눌렸다 — **헛클릭 + 중복 알림**.

**해결**: 승인 알림은 `lib-notify.sh` 의 `notify_review_approved` 를 거친다(`run-review.sh` · `run-review-loop.sh` 공용).

| CI 상태 | 알림 |
|---------|------|
| `pass` · `none`(체크 없는 repo) | `✅ … 리뷰 승인 완료 · CI 통과` + **`[병합]`·`[PR 열기]`** (종전과 동일) |
| `fail` | `🧪 … 리뷰는 승인됐지만 CI 실패로 병합할 수 없습니다 (실패: <체크명>)` + `[PR 열기]` — **병합 버튼 없음** |
| `pending`(도는 중) · `none`(방금 푸시) | **보내지 않는다.** 백그라운드에서 CI 확정까지 기다린 뒤 위 규칙으로 1회 발송 |
| 대기 시간 초과 · `unknown` | `⏳ … CI 가 아직 확정되지 않았습니다` + `[PR 열기]` — 병합 버튼 없음 |
| PR 이 닫힘 | 보내지 않는다 |

- **판정은 대시보드 병합 게이트와 같은 함수**를 쓴다: `ci-state.js`(CLI) → `dashboard/lib.js` 의 `ciStateOf`/`failedChecks`.
  기준이 어긋나면 '초록이라 보낸 버튼이 막히는' 같은 부류의 버그가 되살아난다.
- **'체크 0건'은 기다린다**: `none` 은 'CI 없는 repo' 와 '방금 푸시해 아직 등록 전' 이 구분되지 않는다.
  후자에서 버튼을 보내면 몇 초 뒤 체크가 `pending` 으로 올라와 같은 문제가 재현되므로 **유예 구간(3분)** 을 기다린 뒤 판정한다
  (`run-epic-loop.js` 의 `CI_NONE_GRACE_MS` 와 같은 근거).
- **체크 0건이어도 Actions 실행이 대기·진행 중이면 `pending`** 이다(`lib.ciStateWithRuns`, `GET actions/runs?head_sha=`).
  러너 대기열이 밀리면 체크 등록이 3분 유예를 넘겨 늦어지므로, 유예 시간만으로는 'CI 없는 repo' 와 구분되지 않는다.
  `ci-state.js` · 에픽 러너의 `prCiState`/`cardOpenPRs` 가 같은 판정을 쓴다(실행 목록 조회 실패 시엔 기존 판정 유지).
- **본류를 붙잡지 않는다**: 즉시 판정이 `pending`/`none` 이면 대기는 **백그라운드 서브셸**로 넘기고 스크립트는 바로 끝난다.
  그 서브셸의 stdio 는 `/dev/null` 로 끊는다 — 부모의 stdout 파이프를 물고 있으면 호출자(`run-cycle.js`·에픽 러너)가
  '스크립트가 안 끝난다'로 읽는다(파이프가 닫히지 않아 `close` 이벤트가 늦는다).
- **연속 개발 중(`EPIC_KEY` 설정)에는 보내지 않는다.** 에픽 러너가 병합 대기에서 '승인 + CI 통과'를 **한 번만** 알리므로
  (4.3d의 '병합만 남음' 알림) 여기서 또 보내면 중복이고, CI 대기로 러너를 붙잡을 이유도 없다.
- 상한을 넘긴 루프의 `⏸ 사람 확인 필요` 알림은 종전대로 병합 버튼을 유지한다 — 사람이 PR 을 직접 보고 판단하는 자리다.

#### 4.3e run-sentry-loop.js (Sentry 에러 자동 처리)

한 번 실행하면 아래를 순서대로 하고 끝난다. 대시보드 백엔드가 1분마다 판정해 **프로젝트별 `sentry.intervalMinutes`(기본 10분)** 마다 띄운다
(`loop-sentry.log`, 락 `.state/sentry-<프로젝트>.lock` 으로 겹침 방지). 즉시 실행은 `POST /api/sentry/run`.

1. **에픽 확보** — 기록된 에픽(`.state/sentry-<프로젝트>.json` 의 `epicKey`)이 미완료면 그대로 쓴다. 아니면 에픽 계층 타입 id 로
   제목이 정확히 `sentry.epicSummary`(기본 「Sentry 작동 업무 처리」)인 미완료 에픽을 찾고, 없으면 만든다(담당자 = 아래 카드와 같음).
2. **이슈 수집** — `sentry.projects` 의 `{slug, repo}` × `sentry.environments` 마다 `GET /api/0/projects/<org>/<slug>/issues/?query=is:unresolved&environment=<env>&statsPeriod=<windowHours>h`.
   **카드 기준**: 레벨 `fatal` 이면 즉시(`fatalImmediate`), 그 외는 기간 내 발생 수(stats 버킷 합, 없으면 `count`) ≥ `minEvents`(기본 5, 24시간).
   1회 최대 `maxCardsPerRun`(기본 5)건.
   `sentry.securityPatterns` 에 맞는 이슈는 카드 대신 보안 의심 알림만 1회 보낸다. `sentry.ignorePatterns` 에 맞는 이슈(시험 이벤트 등)는 카드·알림 없이 건너뛴다.
3. **중복 방지** — 상태 파일의 이슈 id + Jira 라벨 `sentry-<이슈ID>` 검색 이중 확인. 같은 Sentry 이슈로는 카드를 한 번만 만든다.
4. **카드 생성** — 에픽 하위(버그 타입 우선, 없으면 작업), 담당자 = 프로젝트 설정 담당자(`assigneeEmail`, 없거나 못 찾으면 토큰 계정). 연속 개발은 `assignee = currentUser()`(토큰 계정) 카드만 처리하므로 둘이 다르면 로그에 경고한다.
   제목 `[Sentry][<env>] <에러 제목>`, 본문은 링크·환경·레벨·발생 수·처음/마지막 발생·culprit·요청·**앱 프레임 우선 스택트레이스**·breadcrumb·태그.
   라벨 `claude-work · sentry · sentry-<id> · sentry-env-<env> · repo_<repo>`.
5. **알림** — 처리 시작 · 병합 완료 · 중단(에픽 워커 `failed`, 사유가 바뀔 때마다 1회) · 해결 확인 · 재발만 **`slackWebhookUrl` 과 `sentrySlackWebhookUrl` 에 동시에**
   보낸다(같은 URL 이면 1회, 한쪽 실패는 무시). Sentry 이슈에도 처리 시작·병합·해결·재발 코멘트를 남긴다(**resolve 하지 않는다** — 읽기 전용 토큰이면 코멘트도 403 으로 로그만 남는다).
   나머지 진행 알림(리뷰 회차·CI 등)은 종전대로 기존 웹훅에만 간다.
5-1. **병합 뒤 추적** (`trackDeploys`, 병합 후 `trackDays` 동안 매 실행) — 배포 경로(워크플로·스크립트·수동)와 무관하게 판정하려고
   **Sentry release**(배포된 커밋 SHA 나 태그)를 근거로 삼는다.
   - 병합 커밋: history 의 PR 을 `gh pr view` 로 조회해 `mergeCommit` 을 얻는다. 포함 판정은 GitHub compare(`base...head` 가 `ahead|identical`)이고 확정 결과는 상태 파일 `cmp` 에 캐시.
   - **배포 태그 포함**: 최신 태그부터 내려가며 수정 커밋을 처음 포함한 태그(최대 15개 비교).
   - **배포 확인**: 카드 환경의 release 목록(`/organizations/<org>/releases/?project=&environment=`)에 수정을 포함한 release 가 있으면.
   - **해결 확인** ✅: 배포 확인 뒤 `windowHours` 동안 재발이 없으면 두 웹훅에 알린다. 해결 뒤에도 기한까지 재발은 계속 본다.
   - **재발** 🔁: 병합 뒤 이 이슈 이벤트의 release 가 수정을 포함하면(어느 환경이든) 알리고 추적을 끝낸다.
   - **재발 없음(배포 미확인)**: 새 버전에서 에러가 하나도 없으면 그 release 가 Sentry 에 안 생겨 배포를 확인할 수 없다. 이때 태그 뒤
     `windowHours` 동안 이 이슈가 어느 환경에서도 안 났으면 보조로 표시하고(알림 없음), 다시 나면 지운다.
6. **에픽 실행 유지** — 남은 하위 카드가 있고 연속 개발이 `idle`/`done` 이면 `POST /api/epics/<KEY>/run` 으로
   **자동 병합(`autoMergeAfterMin`, 기본 5분) · 자동 재시도**를 켜서 시작한다(대상 repo = 매핑된 repo 전부).
   이번 실행에서 카드를 만들었으면 **러너와 같은 조회(parent·Rank)에 새 카드가 다 잡힐 때까지(최대 90초)** 기다린 뒤 시작한다 —
   Jira 검색 색인이 늦어 러너가 '하위 0건 → 완료' 로 끝나는 것을 막는다(안 잡히면 다음 주기에 시작).
   **`paused`(실패로 멈춤)·`stopped`(사용자 중지)는 건드리지 않는다** — 사람이 [이어서 진행]할 때까지 새 카드는 쌓이기만 한다.

에픽 러너 쪽 동작(Sentry 카드 = `sentry` 라벨):
- **대상 repo 좁히기**: 에픽 대상 repo 중 카드의 `repo_<name>` 과 겹치는 것만 다룬다(`prepare` 라벨 동기화·clone 모두). 일반 카드는 종전대로 전부.
- **환경 접근 지시**(`SENTRY_INSTR` → `run-jira-agent.sh` 프롬프트): `<workDir>/env-access/<프로젝트>-<env>.md`(또는 `sentry.accessDir`)가 있으면
  "그 파일을 Read 해 조사·재현에 써라 — **조회·재현만**, 쓰기·삭제·배포·재시작·설정 변경 금지, 접근 정보를 코드·PR·Jira·로그에 남기지 말 것",
  없으면 "실제 환경에 접속하지 말고 Sentry 정보와 코드만으로" 를 붙인다.
- **병합 대상**: 환경(dev·qa·prod)과 무관하게 repo 의 `baseBranch`. 배포는 이 자동화의 범위가 아니다.

`SENTRY_DRY_RUN=1`(또는 `POST /api/sentry/run` body `{dryRun:true}`)이면 Jira·Sentry 를 조회만 하고 카드·알림·에픽 시작은 하지 않는다(로그에 `(dry)`). 에픽이 아직 없어도 카드 후보·보안 의심 건까지 보여 주며, 상태 파일에 처리 기록을 남기지 않는다.

### 4.4 대시보드 백엔드 (dashboard/server.js, Express)

기본 포트 `4317`. 주요 API:

| 메서드 | 경로 | 역할 |
|--------|------|------|
| GET | `/api/health` | 헬스체크 |
| GET / POST | `/api/projects` | 프로젝트 목록 조회 / 추가·수정 (멀티 프로젝트) |
| DELETE | `/api/projects/:id` | 프로젝트 삭제 |
| GET / POST | `/api/projects/:id/credentials` | 프로젝트별 자격증명 (GET 마스킹) |
| GET / POST | `/api/config` | (레거시 호환) 첫 프로젝트 설정 조회/저장 — 단일 프로젝트 UI 용 |
| GET / POST | `/api/credentials` | 토큰 저장/조회 (GET은 마스킹) |
| GET | `/api/loops/status` | plan/build 루프 실행 상태(pid) |
| POST | `/api/loops/:type/start` · `/stop` | 루프 시작/중지 (프로세스 spawn/kill). `type` = `plan` \| `build` \| `review` |
| POST | `/api/loops/:type/run-once` | 준비된 전체 카드 즉시 1회 실행(스케줄 무시, 같은 로그에 기록) |
| POST | `/api/cards/:key/run` | 특정 카드 1건만 즉시 실행(`phase`=plan\|build; `rework:true`+선택 `memo` 시 기존 PR 리뷰 반영; **`resolveConflict:true`+`reworkOwner`/`reworkNumber` 시 그 PR 의 base 충돌을 `rebase`로 해소 후 `--force-with-lease` push**). **`reviewLoopAfter:true`** 면 PR 생성 후 **승인까지 리뷰 루프**로 이어감(`REVIEW_LOOP_AFTER=1`) — `phase=build` 이고 `rework`·`resolveConflict` 가 아닐 때만 수용, 상한은 `reviewLoopMax`(요청 → 설정 → 기본 5, 1~20 clamp). 응답에 `reviewLoopAfter`(+수용 시 `reviewLoopMax`) 를 되돌려 준다 |
| POST | `/api/cards/:key/review-loop` | **승인까지 반복 루프 시작** — body `{owner,number,memo?,max?}`. `run-review-loop.sh` 를 detached 로 띄워 그 PR 의 '반영 → 재리뷰'를 승인 마커가 남을 때까지 반복(기본 상한 5, `REVIEW_LOOP_MAX` 주입). 카드당 1개만 실행(이미 실행 중이면 `ok:false`). `memo` 는 **시작 시 1회만** PR 코멘트로 남김 |
| GET | `/api/cards/:key/review-loop` | 루프 상태 조회(대시보드 5초 폴링) — `{running, pid, owner, number, iter, max, step, stopping, startedAt}`. `.state/<KEY>.reviewloop.json` + 락 PID 생존 확인, 죽은 PID 의 스테일 락·상태파일은 정리 |
| POST | `/api/cards/:key/review-loop/stop` | **루프 즉시 중지** — `.reviewloop.stop` 플래그를 먼저 쓴 뒤(다음 회차 차단 + 하위 종료를 '실패'로 오인 방지) 루프 프로세스 트리를 SIGTERM→6초 후 SIGKILL·락 정리. 이력에 `review-loop/stopped` 기록 |
| GET | `/api/epics` | 프로젝트의 **에픽 계층(`hierarchyLevel` 1) 카드 목록**(`{key,summary,status}`) + 그 계층의 표시 이름 `label`(에픽·워크스트림 …) — 연속 개발 시작 폼용. **JQL 은 타입 id 로 조회한다**(아래 주의) |
| GET | `/api/epics/runs` | **전 프로젝트 에픽 실행 개요**(대시보드 '진행 중인 에픽' 5초 폴링) — 모든 프로젝트의 `.state/*.epic.json` 을 `epicRunStatus` 로 판정해 **실행 중·중단·중지만**(완료·idle 제외) **프로젝트 이름 → 에픽 키 고정 순서**로 반환(갱신 시각·상태로 정렬하면 러너 heartbeat 마다 행이 자리를 바꾼다). 항목은 `{project,projectName,epic,label,status,running,stopping,reason,index,total,repos,updatedAt,retry,workers[{key,summary,step,stepStartedAt,status,reason,wakeAt,parkKind}]}`(`lib.summarizeEpicRuns`, `status: waiting` 은 대기 카드 — `parkKind` `wait`·`needs-human`). 프로젝트들이 `cloneBase` 를 공유하면 같은 상태 파일이 프로젝트마다 잡히므로 **에픽 키로 한 번만, 상태 파일의 `project` 쪽으로** 남긴다. Jira 조회 없음 |
| GET | `/api/epics/digest` | **하루 요약 미리보기** — `{count,text}`. 멈춘 에픽·실행 중 에픽의 멈춘 카드·사람 작업 대기(`parkKind: needs-human`) 카드만 모은다(`lib.epicDigest`). 시각 대기·진행 중·자동 재시도로 풀릴 것은 뺀다. 같은 내용을 매일 9시(KST) 프로젝트 Slack Webhook 으로 보낸다(같은 주소는 한 번, 항목이 없으면 안 보냄) |
| GET | `/api/epics/:key/children` | 상위 카드의 **내게 할당된 미완료 하위 태스크(Jira 순위순, `assignee = currentUser()` — 남의·미할당 카드 제외)** + 각 카드의 시작 단계(`step`) · **선행 카드 `blockedBy[]`(`{key,status,done}`)와 미완료 선행 키 `waitingOn[]`**. Rank 정렬 실패 시 생성순, `parent` 절 실패 시 `"Epic Link"` 로 폴백(`lib.searchEpicChildren`). 각 태스크에 **`assignedToMe`**(내 accountId 와 assignee 비교, `/myself` 판별) · `assignee`(표시명) · `url`(Jira 링크)를 함께 반환 — 연속 개발 패널에서 태스크를 펼쳐 카드 상세를 볼 때 '답변 등록' 노출 여부를 가른다 |
| GET | `/api/epics/:key/run` | **에픽 연속 개발 상태**(대시보드 5초 폴링) — `{running,pid,status,reason,step,index,total,current,tasks,repos}`. 락 PID 생존 확인 + 스테일 락 정리, 락 없이 `running` 인 상태 파일은 `paused` 로 정규화(크래시 복구). 중단 상태면 `retry`(`{attempt,max,willRetry,at,kind,label,why,source}`)로 **자동 재시도 예정/미실행 사유**를 함께 준다 |
| POST | `/api/epics/:key/run` | **에픽 연속 개발 시작** — body `{repos:[name], reviewLoopMax?, autoMerge?, autoMergeAfterMin?, autoRetry?, autoRetryMax?, autoResolveConflict?, conflictAfterMin?, parallelExtra?, autoDecide?, autoDecideAfterMin?}`. `run-epic-loop.js` 를 detached 로 띄워 하위 태스크를 Jira 순위순으로 처리(`parallelExtra` 0~4 — 선행 없는 카드를 1+N 건까지 함께)([4.3d](#43d-run-epic-loopjs-에픽-연속-개발--하위-태스크-순차-자동화)). 에픽당 1개만 실행. repo 미선택이면 거부 |
| POST | `/api/epics/:key/run/card` | **멈춘 카드 한 장만 다시 시도** — body `{card, skip?}`. 러너가 돌고 있으면(다른 카드 진행 중) 그 카드가 `workers[]` 에서 `failed` 이거나 대기(`waiting`, 건너뛰기 없이 — 대기를 풀고 바로 띄움)일 때만 요청 파일(`.state/<EPIC>.epic.card.json`)로 넘기고 `queued:true`·`step` 을 준다(러너가 최대 1분 안에 처리). 진행 중인 카드·마지막 단계 건너뛰기는 거부. 에픽이 `paused`/`stopped` 면 그 카드의 재개 지점만 바꿔(`skip` 이면 다음 단계) 재개한다 — 나머지 카드는 각자 멈춘 단계 그대로 |
| POST | `/api/cards/:key/decide` | **에이전트 선택지 고르기**(Slack `[a) …]` 버튼) — body `{epic, option}`. `.state/<KEY>.decision.json` 의 선택지로 `[결정 (id)] …` 코멘트를 PR(`gh pr comment`)·Jira 에 남기고 파일을 지운 뒤, `epic` 이 있으면 `/run/card` 와 같은 경로로 그 카드를 다시 시도한다. 응답 `posted`·`retry` |
| POST | `/api/epics/:key/run/resume` | **멈춘 지점부터 이어서 진행** — body `{skip?}`. `skip:true` 면 멈춘 단계를 건너뛰고 다음 단계부터(동시 실행이면 멈춘 카드 전부 각자). `paused`/`stopped` 상태에서만 수용하며, 재개 단계는 멈췄던 그 카드에만 적용(카드별 `EPIC_RESUME_POINTS`). 응답 `resumedAt` 은 `K-1 · ci, K-3 · build` 형식. **대상 repo 는 상태 파일에 기록된 시작 시점 값**을 그대로 쓴다(요청 body 로 못 바꾼다). 기록이 비어 있으면 **전체로 넓히지 않고 거부**한다 |
| POST | `/api/epics/:key/run/options` | **자동 병합·자동 재시도·자동 충돌 해소·동시 실행·결정 대기 자동 결정 옵션 변경**(실행 중에도 즉시 반영) — body `{autoMerge?, autoMergeAfterMin?, autoRetry?, autoRetryMax?, autoResolveConflict?, conflictAfterMin?, parallelExtra?, autoDecide?, autoDecideAfterMin?}`. 생략한 필드는 기존 값 유지, 분은 1~1440(`autoDecideAfterMin` 은 5~1440)·`parallelExtra` 는 0~4 로 clamp. `.state/<EPIC>.epic.opts.json` 에 저장하고 러너가 병합 대기 폴링·빈 슬롯 채우기마다 다시 읽는다 |
| POST | `/api/epics/:key/run/stop` | **에픽 연속 개발 중지** — `.epic.stop` 플래그를 먼저 쓴 뒤 프로세스 트리를 SIGTERM→6초 후 SIGKILL·락 정리(상태 파일은 남겨 재개 가능). 6초 안에 [이어서 진행]으로 새 러너가 락을 잡았으면(락 pid 가 중지한 pid 와 다르고 살아 있음) 락을 지우지 않는다(`lib.stopLockClearable`) |
| GET | `/api/cleanup/preview` | **오래된 작업 정리 미리보기** — 지우지 않고, 보관 기간이 지난 clone 사본·`.state` 기록·로그 앞부분을 계산해 `{bases[{base,projects,retentionDays,cloneDays,clones[{name,key,reason,kb}],stateFiles,stateKb,errors}], logs[{file,kb}], tmp{dir,prefixes,hours,removed,held,freedKb,errors}, totalKb, summary, last}` 로 돌려준다. `last` 는 서버가 뜬 뒤 마지막으로 실제 정리한 시각·합계 |
| POST | `/api/cleanup/run` | **오래된 작업 정리 실행** — 미리보기와 같은 계산으로 실제로 지운다(7.4 「오래된 작업 정리」). 응답 형식은 preview 와 같다 |
| POST | `/api/monitor/orphans/:key/cleanup` | **고아 프로세스 정리**(부하 화면의 [정리] 버튼) — 그 카드 작업 폴더에서 러너 없이 남은 프로세스와 자손을 SIGTERM, 5초 뒤 남은 것만 SIGKILL. 같은 카드 러너가 살아 있으면 `{ok:false, runnerAlive:true}` 로 거부. 응답 `{ok, killed[{pid,label,rss}]}` |
| GET | `/api/monitor/load` | **오토파일럿 부하**(대시보드 5초 폴링) — 서버가 10초마다 `ps -axo pid,ppid,pcpu,rss,etime,command`·`sysctl vm.swapusage`·`memory_pressure` 를 떠서 **러너(카드) 단위로 합산**한 최신 값과 최근 30분 추이(메모리에만 보관, 재시작하면 비워짐). 응답 `{system{cores,load1,load5,load15,memFreePct,memTotal,swap{total,used},level,ratio,reasons[]}, autopilot{cpu,rss,count}, other{cpu,rss,count}, groups[{id,kind,key,project,phases[],cpu,rss,count,elapsedSec,runnerAlive,orphanCount,orphanRss,orphanOnly,top[{label,cpu,rss,count,orphan}]}], history[{t,load1,apCpu,otherCpu,apRss,otherRss,memFreePct}], thresholds}`. 소속은 **가장 가까운 러너 조상**(`run-jira-agent.sh <KEY> <단계>`·`run-review-loop.sh`·`run-review.sh`·`run-epic-loop.js`·`run-sentry-loop.js`·`run-cycle.js`·`loop-*.sh`)으로 정하고, 러너 조상이 없는데 명령줄에 `repos/<repo>-<KEY>/` 가 있으면 그 카드의 **고아 프로세스**로 센다. 그 밖(대화형 claude 세션·브라우저·Docker VM·대시보드 서버)은 `other`. `cpu` 는 ps `%cpu`(100 = 코어 하나). `level` 은 load/코어가 1.0 초과면 `warn`, 1.5 초과면 `crit`, 메모리 여유율 30% 미만 `warn`·20% 미만 `crit`(`lib-monitor.js`) |
| GET | `/api/sentry/status` | **Sentry 자동 처리 상태** — `{ready:{ok,why}, running, config, epicKey, lastRunAt, lastError, lastCreated, lastRun, tracked, access:{<env>:bool}, dualSlack}`. 접근 정보 내용은 돌려주지 않는다(있는지만) |
| GET | `/api/sentry/overview` | **Sentry 자동 처리 현황(전 프로젝트)** — sentry 설정이 있는 프로젝트마다 status 필드 + `projectName`·`projectEnabled`·`nextRunAt`·`epicRun{running,status,reason,step}`·`rows[]`(추적 이슈별 `{shortId,title,env,permalink,key,stage,step,reason,createdAt,mergedAt}`, stage = `failed`·`running`·`stopped`·`blocked`·`queued`·`merged`)·`security[]`. 상태 파일만 읽는다(대시보드 10초 폴링) |
| POST | `/api/sentry/enabled` | Sentry 자동 처리 켜기/끄기 — body `{enabled}`. `sentry.enabled` 만 바꾸고 나머지 설정은 보존 |
| POST | `/api/sentry/run` | `run-sentry-loop.js` **즉시 1회 실행**(body `{dryRun?}`). 설정 미완료·프로젝트 비활성·실행 중이면 거부. `dryRun` 은 `sentry.enabled` 가 꺼져 있어도 돈다(미리보기) |
| POST | `/api/sentry/access/:env` | 환경 접근 정보 저장 — body `{text}` 를 `env-access/<프로젝트>-<env>.md`(권한 600)로. 빈 본문이면 삭제 |
| POST | `/api/cards/:key/repos` | 기존 카드의 대상 repo 라벨(`repo_<name>`) 설정(프로젝트 repo 목록과 교집합만 반영) |
| GET | `/api/cards/:key/prs` | **카드의 모든 PR(1:N) 조회** — 대상 repo 들에서 카드 키로 검색. PR별 `{repo,owner,number,url,title,state,branch,isDraft,author,isBot,mergeable,mergeState,ci,ciFailed[]}` 반환. `ci` 는 `pass`/`fail`/`pending`/`none`(`lib.ciStateOf`), `ciFailed[]` 는 실패한 체크의 `{name,conclusion,url}` — 대시보드가 CI 배지로 표시하고 병합 확인창에서 경고한다. **repo 하나라도 PR 목록 조회에 실패하면 빈 목록 대신 에러를 반환한다**(조회 실패를 'PR 없음'으로 삼키면 승인·CI 게이트가 통째로 건너뛰어진다). `isBot`=봇 계정(GH_TOKEN 사용자)이 만든 자동화 PR 여부, `botLogin` 도 함께 반환 **`?approved=1`** 이면 열린 PR 마다 리뷰 승인 마커(`CLAUDE-REVIEW-APPROVED`) 유무를 `approved` 로 붙인다(PR 당 API 1회라 opt-in). **`?strict=1`** 이면 **브랜치·제목에 그 카드 키가 있는 PR 만** 남긴다 — `gh pr list --search` 가 PR 본문까지 전문 검색해 본문이 이 키를 언급한 **형제 카드의 PR 까지 끌어오기** 때문(에픽 패널의 병합 목록이 사용) |
| POST | `/api/cards/:key/merge` | PR 병합(`gh pr merge --rebase --delete-branch`). **rebase 병합이 '방식' 때문에 거절되면**(브랜치에 merge 커밋이 있어 "This branch can't be rebased", 또는 repo 가 rebase 병합을 꺼 둔 경우 — `lib.rebaseMergeUnsupported`) **merge commit(`--merge`)으로 한 번 더 시도**한다. 충돌·권한·CI 거절은 재시도하지 않는다. body `{owner,number}` 지정 시 **그 PR 하나만**(사람 PR 포함), 없으면 **자동화(봇) PR 전체**를 병합. **자동화 PR 이 모두 병합되면**(열린 봇 PR 0) 카드 완료 전환 + `claude-pr` 라벨 제거 + **'완료 내역'을 최종 병합 PR 본문으로 갱신** + 처리 이력 `merge/merged` + **clone 디렉토리 삭제**(지우기 전에 그 폴더의 고아 프로세스부터 정리 — `cleanupOrphans`). 응답 `merged`·`doneStatus`·`removed[]`·`prs[]`. **CI 게이트**: CI 가 실패(`fail`)거나 진행 중(`pending`)인 PR 은 병합하지 않고 `errors[]` 에 사유를 넣는다 — 브랜치 보호가 없는 repo 에서는 여기가 유일한 방어선이다. body `force:true` 로만 넘길 수 있고(대시보드가 확인창에서 CI 상태를 알리고 사람이 진행을 고를 때만 붙인다), **자동 병합 경로에는 이 우회로가 없다**. **병합 대상이 하나도 없으면 `message` 에 이유를 담아 응답한다** — 예전엔 `ok:false` 만 돌려보내 호출부가 사유 자리에 상태코드(`HTTP 200`)를 찍었다 |
| POST | `/api/cards/sync-merged` | **외부(대시보드 밖) 병합 자동 반영**: await-merge(`claude-pr`) 카드 중 **자동화(봇) PR 이 모두 MERGED(열린 봇 PR 0)** 면 재병합 없이 완료 처리(사람 PR 은 무시). `project` 지정/전체. 응답 `completed[]`. 백엔드가 **3분 주기 자동 실행** + "병합 동기화" 버튼으로 즉시 트리거 |
| GET | `/api/cards/:key/reviews` | 카드의 대상 repo PR(들)의 **리뷰 내용** 조회 — `gh pr view --json reviews,comments` + `gh api .../pulls/N/comments`(인라인). PR별 `{number,url,title,state,branch,reviews[],comments[],inline[]}` 반환. 카드 상세 'PR 리뷰' 영역에서 사용 |
| GET | `/api/claude-log/:key/:phase` | 카드별 claude 상세 실행 로그(도구 호출/메시지/결과) 조회. review 로그가 아직 없으면 `loop-epic.log`·`loop-review.log` 끝부분에서 그 카드의 마지막 리뷰 루프 진행 줄(`>> [KEY] …`, 예: 재리뷰 전 CI 확정 대기)을 찾아 '지금 단계'로 보여 준다 |
| GET | `/api/logs/:type` | 로그 tail (마지막 N줄). `type` = `plan` \| `build` \| `review` \| `epic` |
| POST | `/api/logs/:type/clear` | 로그 파일 비우기(truncate) |
| GET | `/api/cards` | Jira REST로 트리거(claude-work) 카드 목록+단계 (`?project=<id>`). **할당자 무관** 조회하고 카드별 `assignedToMe`(내 accountId=`/myself` 와 비교)·`assignee` 를 함께 반환 → 비할당 카드는 UI 에서 리뷰만 허용. 단계 판정·처리 중 락 감지 로직은 `buildProjectCards()` 공용 함수 |
| GET | `/api/active` | **전 프로젝트**의 '활성(완료 전) 작업'을 한 번에 취합(프로젝트 인자 없음). 프로젝트 키가 있는 모든 프로젝트에 `buildProjectCards()` 를 돌려 `stage !== "done"` 카드만 모으고 각 항목에 `project`·`projectName`·`updated`(Jira 최종 수정 시각) 부여, **단계 설정 시각(`updated`) 최신순 정렬**. 프로젝트별 조회 실패는 `errors[]` 로 분리 반환(다른 프로젝트는 그대로 표시) |
| GET | `/api/detect/:mode` | Jira REST로 후보 키 조회(루프의 REST 탐지 대상). `mode` = `plan` \| `build` \| `review`(claude-pr 카드) |
| GET | `/api/history` | 처리 이력(`history.jsonl`) 최신순 조회. **기본은 전체 반환(개수 제한 없음)**, `?limit=N` 지정 시 최신 N개만. `?project=` 로 프로젝트 필터. 각 항목에 **`summary`(티켓 제목)를 키→제목 캐시로 보강**(프로젝트별 `key IN (...)` 을 **50개씩 배치**로 전량 조회, 캐시 히트 시 재조회 없음) |
| GET | `/api/history/stamp` | 이력 파일의 **변경 감지용 초경량 스탬프**(`{size, mtime}`, 51바이트). 프론트가 4초 폴링에서 이걸 먼저 보고 **바뀐 경우에만** `/api/history`(전량 파싱 + Jira 제목 보강, 약 125KB)를 받는다 |
| GET | `/api/livereload` | 라이브 리로드용 SSE 스트림(프론트 파일 변경 시 reload 이벤트 푸시) |
| GET | `/api/jira/meta` | 카드 등록용 메타(프로젝트 이슈 타입 + 에픽 계층 카드 목록 + 그 계층 표시 이름 `epicLabel`). 호출 시 이슈 타입 캐시(5분)를 강제 갱신하므로 '메타 새로고침' 버튼이 곧 캐시 무효화다 |
| GET | `/api/jira/statuses` | 프로젝트 상태 파이프라인(이슈타입별 상태를 이름 기준 dedup) — 설정 '상태 → 단계 매핑' UI 용. `[{name,category}]` |
| POST | `/api/cards/:key/resolve-conflict` | **base 충돌 해소 → 재푸시 → 재리뷰**(카드 상세·연속 개발 패널·Slack 버튼 공용). body `{owner, number, epic?}`. `epic` 이 그 카드를 **병합 대기 중**이면(동시 실행이면 `workers[]` 에서 그 카드의 단계로 판정, 러너가 잡고 있지 않은 카드면 아래 단건 실행) 요청 파일(`.state/<EPIC>.epic.conflict.json`)로 러너에 넘기고 `queued:true` 로 응답(러너가 다음 폴링에서 처리), **다른 단계 실행 중**이면 거부한다. 단 **충돌 처리를 모르는 구버전 러너**(상태 파일에 `conflictState` 가 없음)에게는 넘기지 않고 여기서 직접 실행한다 — 넘겨봐야 그 러너는 요청 파일을 읽지 않아 조용히 묻힌다. 그 외에는 여기서 단건 실행 — 충돌 상태일 때만 기존 승인을 무효화(`CLAUDE-REVIEW-SUPERSEDED-BY-CONFLICT-FIX`)하고 `RESOLVE_CONFLICT=1`+`REVIEW_LOOP_AFTER=1` 로 실행하며, 에픽이 멈춰 있으면 **끝난 뒤 그 지점부터 자동 재개**한다. 응답 `pid`·`queued`·`superseded`·`mergeable`·`resumeEpic` |
| GET | `/api/cards/:key/status` | **단일 작업 화면용 카드 한 장의 지금 상태** — `{ key, project, url, phases[], epic, device, issue, issueError, repos[], projectMismatch }`. `phases` 는 살아 있는 락의 단계(`lib.cardProcPhases` — 카드 목록의 `procPhases` 와 같은 함수), `epic` 은 이 카드를 worker 로 잡고 있는 **실행 중** 에픽 러너 `{epic, step}`(`lib.epicHoldingCard`), `device` 는 기기 예약 `{id, name, agent}`, `issue` 는 Jira 요약(제목·상태·라벨·담당자·유형·상위). 트리거 라벨과 무관하게 조회한다. Jira 조회가 실패해도 `issueError` 로 돌려주고 나머지는 채운다 |
| POST | `/api/cards/:key/stop` | 처리 중인 카드의 claude 작업 중지. **`body.phase`** 지정 시 그 단계만(`review`→`<KEY>.review.lock`, `plan`/`build`→`<KEY>.lock`), 없으면 살아있는 락 전부(**승인까지 루프 `<KEY>.reviewloop.lock` 포함** — 이때 `.reviewloop.stop` 플래그도 함께 써 다음 회차를 막는다). 해당 PID 프로세스 트리를 SIGTERM→4초후 SIGKILL. 루프/다른 카드는 무영향. 이력에 `stopped` 기록 |
| POST | `/api/jira/issue` | Jira 카드 생성(요약·설명·이슈타입·상위키·라벨·할당·파일 첨부 — 이미지·HTML·문서 등 모든 타입) |
| POST | `/api/ai/refine-description` | 러프 설명을 Claude 로 체계적 설명(배경/요구사항/AC)으로 변환 |
| POST | `/api/jira/issue/:key/enhance` | **기존 카드(툴 생성 여부 무관) 본문 고도화 미리보기 생성.** 현재 Jira 본문을 읽어 Claude 로 "배경/목적·요구사항·완료조건" 구조로 보강한 마크다운을 반환(Jira 미반영, 이전 고도화 섹션은 입력에서 제외해 중복 방지). `claude -p` 실행 |
| POST | `/api/jira/issue/:key/enhance/apply` | 고도화 결과(body `description`)를 카드 설명 **하단에 '🤖 Claude 고도화 설명' 섹션으로 반영**. 기존 ADF GET→수정→PUT 로 **원문·붙여넣은 이미지 보존**, 재실행 시 그 섹션만 제자리 교체(뒤따르는 '완료 내역' 등 다른 관리 섹션 보존) |
| GET | `/api/jira/issue/:key` | 카드 상세(설명·코멘트). ADF→텍스트 + **이미지 인라인 세그먼트**(`descriptionSegments`·코멘트 `bodySegments`) 반환. 세그먼트 타입: `text` / `image`(첨부 프록시 `id` 또는 외부 `url`) / `unavailable`(blob 등 서버가 못 가져오는 인라인 이미지). 첨부 매칭은 ① `alt`=파일명 → ② **노드 순서 기반 첨부 폴백**(alt 없는 붙여넣기 이미지) → ③ 외부 http(s) URL 직접 표시 순. 또한 인라인 임베드 여부와 무관하게 이슈의 **모든 첨부 목록** `attachments[]`(`{id, filename, mimeType, size}`)를 반환(카드 상세 '첨부파일' 섹션에서 이미지=썸네일·그 외=다운로드 링크로 표시). 현재 `status` 와 **워크플로상 전환 가능한 상태 목록**(`transitions[]`: `{id, to}`)도 함께 반환(수동 상태 전환 드롭다운용). 또한 plan 질문 코멘트의 제안 답변을 파싱한 **`suggested`**(`{commentId, count, items[{n,question,suggestion,rationale}], draft}`, 없으면 `null`)를 반환 |
| POST | `/api/cards/:key/already-done` | build 결과 `already-done`(요구 변경이 이미 base 에 있음) 카드의 **자동 완료 처리** — 완료 상태 전환(`transitionToDone`) + 근거 코멘트(`lib.alreadyDoneComment`, 본문 `evidence`) + `claude-failed` 라벨 제거(best-effort). `run-jira-agent.sh` 가 `DASHBOARD_URL` 로 호출한다. PR 이 없어 병합 경로(`/merge`)의 완료 처리를 탈 수 없기 때문. 응답 `doneStatus` |
| POST | `/api/jira/issue/:key/transition` | 카드 Jira 상태 **수동 전환**. 본문 `transitionId`(상세 응답 `transitions[].id`)로 전환 후 새 `status` 반환. 대시보드 카드 상세의 📋 Jira 카드 헤더 우측 드롭다운에서 사용 |
| GET | `/api/jira/issue/:key/attachment/:id` | 카드 첨부 **프록시**(이미지·문서 등 모든 첨부, 백엔드가 Basic auth 로 Jira 에서 받아 원본 `Content-Type` 그대로 스트리밍). 브라우저가 직접 Jira 인증을 못 하므로 `<img>`/다운로드 링크가 이 경로를 사용 |
| POST | `/api/jira/issue/:key/comment` | 카드에 답변 코멘트 작성(옵션: `replyTo` 인용 답글, `claude-answered` 라벨 추가) |
| GET / POST | `/api/env` | env 읽기/쓰기 (`?repo=<name>` 시 repo 전용 env, 없으면 프로젝트 공통; 저장 시 `.bak` 백업) |
| GET | `/console` | **오토파일럿 콘솔 화면** — 대화로 오토파일럿을 제어하는 단독 페이지(사람·화면 조작형 에이전트 앱 공용). `?name=<이름>` · `?token=`. 요소 ID 규격은 [7.6](#76-오토파일럿-콘솔--대화로-제어-에이전트-앱-연동) |
| GET | `/console/answer/:id` | 끝난 답 하나를 읽기 전용 HTML 로(문단 `<p>`, `#answer-body`) — 일반 텍스트 응답을 못 읽는 화면 조작형 에이전트용 |
| GET | `/api/console/manifest` | 콘솔 **연동 규격**(JSON) — 화면 요소 ID(`ui`)·HTTP 규격(`http`)·엔진 목록·인증 방식. 새 에이전트 앱은 이것만 읽고 붙는다. 규격을 바꾸면 `version` 을 올린다 |
| POST | `/api/console/send` | 콘솔에 명령 보내기. body `{text, name?, password?, backend?, wait?}` — **이름 갈래**: 같은 `name`(+ 잠긴 이름이면 같은 `password`, 헤더 `X-Console-Password` 도 됨, 틀리면 403) 이면 그 이름의 세션을 이어 쓰고(앞 대화를 기억), 처음 쓰는 이름이면 새로 만든다. `name` 이 없으면 기본 이름 `muse`(`CONSOLE_DEFAULT_NAME`). 예전 방식 `conversation`(대화 ID)도 받는다. `wait`(초, 최대 600) 동안 끝나기를 기다린다. 응답 `{name, conversation, turn}`, `?format=text` 면 「상태 · 요청 ID」 한 줄 + 답 본문(일반 텍스트). 실행 중인 대화에 보내면 **병행 실행**: 그 세션을 `--fork-session` 으로 갈라 새 대화(`conversation.forkOf`=본 대화, `turn.parallelTo`=실행 중인 요청)에서 바로 돌린다. `CONSOLE_PARALLEL=0` 이면 예전처럼 409(`turnId`) |
| GET | `/api/console/turns/:id` | 요청 하나의 상태·답. `?wait=초` · `?format=text` · `?events=1`(실행 과정 포함) |
| GET | `/api/console/turns/:id/stream` | 요청 하나의 실시간 진행(SSE) — `event`(도구 실행 등) · `answer` · `status` · `end`. 이미 끝난 요청이면 기록을 한 번에 보내고 닫는다 |
| POST | `/api/console/turns/:id/cancel` | 실행 중인 요청 중단(그 요청의 엔진 프로세스 그룹에 SIGTERM, 5초 뒤 SIGKILL) |
| GET | `/api/console/names` | 이름 갈래 목록(최근 순) — `{name, conversations, turns, updatedAt, status, statusLabel, running}`, 기본 이름 `defaultName` |
| GET | `/api/console/names/:name` | 이름 하나의 기록 — 그 이름의 모든 요청·답(시간순)과 열람 토큰 `view`. `X-Console-Password`(또는 `X-Console-View`) 필수, 틀리면 403 `locked:true`. 요청 조회 · 스트림 · 답 페이지 · 대화 상세도 같은 확인 | `?limit=`(기본 50, 최대 500) · `?events=1` |
| GET / POST | `/api/console/refs` · `/api/console/refs/sync` | 콘솔이 읽는 레포 참조 클론 목록(레포 · 기준 커밋 · 오류) / 지금 최신으로 맞추기 |
| GET / POST | `/api/console/conversations` | 콘솔 대화 목록(기본은 보관 안 된 대화만, `?archived=1` 보관함만, `?archived=all` 전부. 항목에 `archived`·`archivedAt`) / 대화 만들기(body `{backend?, session?}` — 같은 Claude 세션이면 기존 대화를 돌려준다) |
| POST | `/api/console/conversations/:id/archive` | (예전 방식) 대화 보관. 이름 기록은 보관하지 않으므로 400 |
| POST | `/api/console/archive-done` | 끝난 대화 한꺼번에 보관(body `{keep?: 남길 대화 ID(들), olderThanHours?}`) → `{archived, ids}` |
| GET | `/devices` | 실행 장비 관리 화면(`public/devices.html`) |
| GET | `/api/devices` | 등록된 실행 장비 목록(사양 · 상태 · 매칭 능력 `capabilities`) |
| POST | `/api/devices` | 기기 추가(body `{name?, host, user, port?, keyPath?, labels?, workDir?}`). host 는 사내망 주소만. `ssh-keyscan` 으로 호스트 키를 받아 `pendingHostKeys`(지문 · 이 맥 known_hosts 일치 여부)를 돌려주고 상태는 `host-key-pending` |
| POST | `/api/devices/:id/trust` | body `{fingerprint}` — 받은 호스트 키 중 하나와 같아야 전용 known_hosts 에 저장하고 곧바로 사양 수집 |
| POST | `/api/devices/:id/probe` | 사양 다시 수집 |
| GET | `/api/devices/:id/load` | 기기 부하를 이 맥의 `/api/monitor/load` 와 같은 모양으로(`system` · `autopilot` · `other` · `groups` · 최근 1시간 `history`) |
| GET | `/api/devices/:id/metrics?hours=1` | 실시간 지표 이력(최대 24시간). 목록 API 의 각 기기에는 마지막 표본 `live` 와 바쁨 사유 `busy` 가 붙는다 |
| PATCH | `/api/devices/:id` | `name · labels · enabled · workDir · maxJobs` 만 변경(host · user 는 바꿀 수 없음 — 삭제 후 다시 추가) |
| DELETE | `/api/devices/:id` | 기기 삭제와 전용 known_hosts 의 그 호스트 키 제거 |
| POST | `/api/devices/:id/run` | 원격 실행(이 맥 루프백 요청만, 아니면 403). body `{project, key, cmd, src, phase?, timeoutSec?, sync?}` — `src`(이 맥의 `repos/` 아래 작업 폴더)를 기기 `~/<workDir>/<project>/<key>/` 로 동기화한 뒤 `cmd` 를 돌린다. 응답은 평문 스트림이고 끝 줄이 `@@exit <코드>`. 호출 쪽 연결이 끊기면 기기 작업도 멈춘다. 기기 꺼짐 · 연결 안 됨 · 동시 실행 상한(`maxJobs`) · 같은 카드 실행 중이면 409 |
| GET | `/api/projects/:id/toolchains` | 레포별 도구 분석 상태 · 결과(`repos[]`: state analyzing/queued/done/none, method llm/rules, toolchain, notes, error, extra)와 프로젝트 합계 `merged` |
| POST | `/api/projects/:id/toolchains/analyze` | body `{repo?}` — 그 레포(없으면 전체)를 분석 대기열에 넣는다 |
| PATCH | `/api/projects/:id/toolchains/:repo` | body `{extra}` — 수동 도구(`docker, python@3.12, -playwright`) |
| GET | `/api/devices/:id/setup` | 기기의 활성 프로젝트별 설치 상태 · 도구 · 단계 결과, 지금 사양 기준 `ready`(운용 가능) · `missing`(부족 도구) · `analyzed` |
| POST | `/api/devices/:id/setup` | body `{project?}` — 그 프로젝트(없으면 모든 활성 프로젝트) 설치를 차례로 시작 |
| GET | `/api/devices/:id/setup/:project/log` | 설치 로그(text) — LLM 전사 · device-shell 명령과 출력 포함 |
| POST | `/api/devices/:id/exec` | body `{cmd, timeoutSec?}` — 기기 플랫폼 셸에서 명령 실행, 평문 스트림 `@@exit <코드>` 로 끝. **루프백 전용**(`bin/device-shell` 이 부름) |
| GET · PUT · DELETE | `/api/devices/agent-token` | 기기용 Claude 토큰 등록 여부 · 저장(body `{token}`, `sk-ant-…`) · 삭제. 저장 · 삭제는 메인 디바이스(루프백)에서만, 값은 돌려주지 않음 |
| GET | `/api/devices/accept-defaults` | 기기 수락 정책 기본값 |
| POST | `/api/devices/:id/accept-check` | 기기에 수락 정책을 쓰고 지금 받을지 판단 `{accept, reason, state, at}`(기기 `lastAccept` 에도 저장). 정책은 `PATCH /api/devices/:id` 의 `acceptPolicy`(`cpu · mem · disk · idleMin · rejectOnBattery · hours`) |
| GET | `/api/devices/:id/agent` | 기기 에이전트 실행 준비 상태 `{agentMode, ready, missing[]}` |
| POST | `/api/devices/:id/agent/prepare` | 기기에 claude · gh 설치, Claude 권한 설정 · 전역 CLAUDE.md 복사, 토큰이 있으면 실행 확인(루프백에서만) |
| POST | `/api/devices/reassign` | body `{key, reason, repo?, projectId?, device?}` — 배정 기기 OS 를 빼고 다시 골라 예약 이동, `repo` 에 그 OS 비호환 기록. 카드 조건이 그 OS 를 요구하면 409(`keep`) |
| GET | `/api/devices/assigned/:key` | 그 카드의 지금 배정(기기 · 메인 디바이스 여부 · 제외 OS · 변경 이력). `remote-run` 이 먼저 확인 |
| DELETE | `/api/projects/:id/toolchains/:repo/incompatible/:os` | 레포 OS 비호환 기록 삭제 |
| POST | `/api/devices/release` | body `{key}` — 그 카드의 기기 예약 해제(`run-jira-agent.sh` 종료 시) |
| GET | `/api/devices/reservations` | 지금 잡혀 있는 기기 예약 `[{key, deviceId, at}]` |
| POST | `/api/devices/pick` | body `{project, key}` — 카드 라벨(`worker-*`) · plan 출력의 `REQUIRES:` · 프로젝트 `deviceRequires` 로 조건을 모으고, 정책(`devicePolicy`)과 기기 상태(연결 · 바쁨 · 동시 실행)로 기기를 고른다. 응답 `{device, requires, sources, local, unmet, reason}` |
| GET | `/api/devices/jobs?device=&limit=50` | 원격 실행 기록(최근순, 최대 200건 보관) |
| POST | `/api/devices/:id/jobs/:jobId/stop` | 실행 중인 원격 작업의 프로세스 그룹을 멈춘다(TERM → 3초 뒤 KILL) |
| GET | `/api/console/conversations/:id` | 대화와 요청 전체(`?events=1` 이면 실행 과정 포함) |
| GET | `/api/console/sessions` | 이어받을 수 있는 **Claude 로컬 세션**(`~/.claude/projects` 중 loop-work 아래에서 시작된 것) — 기본은 사람이 터미널에서 연 대화형 세션(`entrypoint=cli`)만, `?all=1` 이면 헤드리스 실행까지. 제목(ai-title)·마지막 활동·`busy`(2분 안에 쓰임)·이미 이어받은 `conversation` |
| GET | `/api/console/backends` | 콘솔 엔진 목록과 사용 가능 여부(`claude` · `command`) |

루프를 띄울 때 백엔드가 설정·토큰을 **환경변수로 주입**합니다(아래 [설정 레퍼런스](#5-설정-레퍼런스)).

### 4.5 대시보드 프론트 (dashboard/public/index.html, React)

빌드 도구 없이 CDN(React + Tailwind)으로 동작하는 단일 페이지(본문 폭 `max-w-7xl`). 카드 상태·처리 이력 표는 `table-fixed` 로 열 폭을 고정하고 티켓 이름·브랜치·프로젝트는 **한 줄 표시 + 넘치면 `…`(truncate, 전체 텍스트는 hover title)** 로 정돈한다. **멀티 프로젝트** 구조이며, 제목 아래 **상단 버튼으로 화면을 나눠** 봅니다(주소 해시로 기억 — 새로고침 · 링크 공유 가능): **홈**(`/`, 오토파일럿 부하 · 진행 중인 에픽 · 에픽 연속 개발) · **루프 제어**(`#loops`) · **Sentry 자동 처리**(`#sentry`, 펼친 상태로 시작) · **프로젝트**(`#projects`, 프로젝트 카드 목록 · 추가) · **활성화된 작업**(`#active`) · **단일 작업**(`#single`) · **처리 이력**(`#history`) · **실시간 로그**(`#logs`), 그리고 **콘솔 ↗**(새 창) · **실행 장비**(`/devices`, 같은 상단 버튼). **상단 머리는 모든 화면이 같은 구조 · 간격**이다 — 제목(그 탭 이름, 브라우저 탭 제목은 `<탭 이름> · 오토파일럿`) → 탭 줄 → 한 줄 설명(탭마다 다름) 순서로, 콘솔 · 실행 장비 화면도 같은 크기(`.pagehead`)를 쓴다. 숨긴 화면도 마운트를 유지해 자동 갱신 · 펼침 상태가 그대로이고, 활성화된 작업 행을 누르면 **프로젝트** 화면으로, 에픽 [열기]·Sentry 카드를 누르면 **홈**의 연속 개발 패널로 바뀌어 이동합니다.
**진행 중인 에픽**(`EpicRunsOverview`, 기본 펼침)은 에픽을 하나씩 고르지 않아도 **전 프로젝트에서 돌고 있거나 멈춘 연속 개발을 한눈에** 보여준다(`GET /api/epics/runs` 5초 폴링). 에픽마다 프로젝트·키·`▶ 진행 중 · 완료 n/total` 또는 `⏸ 중단됨 — 사유`(+ `🔄 자동 재시도` 예정)·마지막 갱신을, 그 아래 **지금 작업 중인 하위 카드별 행**(키·제목·**PR**·실행 장비·단계·경과)을 그린다(동시 실행이면 여러 줄). **PR 칸**은 그 카드의 PR(`/api/cards/:key/prs?approved=1&strict=1` — 브랜치 · 제목에 카드 키가 있는 것만, 1분마다)을 열린 것 먼저 최대 2개 `#번호 CI✓/✗/…/- 승인/미승인 (충돌)` 또는 `병합됨` 으로 보여 주고, 누르면 GitHub PR 을 새 탭으로 연다(행 클릭과 별개). PR 이 없으면 `PR 없음`. **에픽 키**는 프로젝트 `jiraSite` 기준 Jira 이슈 링크(새 탭, 사이트 미설정이면 일반 텍스트)이고, **[열기]** 는 아래 연속 개발 패널을 그 프로젝트·에픽으로 전환·펼침·스크롤하고, 카드 행을 클릭하면 그 카드로 PR·로그 포커스까지 맞춘다 — 조작(중지·재개·병합)은 기존 패널을 그대로 쓴다. 멈춘(중단·중지) 에픽에는 **[숨기기]** 가 있어 이 목록에서만 뺀다 — 브라우저 `localStorage`(`epicRunsHidden`)에 숨길 때의 `updatedAt` 을 기억하고, 재개·자동 재시도 등으로 상태 파일이 갱신되면 다시 보인다(실행 기록·재개 기능은 그대로). 숨긴 건수는 제목 오른쪽 「숨김 N건 다시 보기」로 되돌린다. 긴 중단 사유는 140자에서 자르고 전체는 hover 로 본다.
**📈 오토파일럿 부하**(`LoadMonitor`, 홈 화면 최상단, 기본 펼침)는 **오토파일럿이 띄운 작업만 따로** CPU·메모리를 보여 준다(`GET /api/monitor/load` 5초 폴링). 위쪽 타일 4개 — 시스템 load(1분, 코어 수 대비 배수·5/15분), 메모리 여유율(전체·스왑), 오토파일럿 CPU 비중(전체 용량 대비 %, 코어 수, 기타 비중), 오토파일럿 메모리(RSS 합·프로세스 수·기타). 그 아래 **30분 CPU 추이**(오토파일럿/기타 누적 영역, 마우스를 올리면 그 시각의 CPU·메모리·load). 표는 러너(카드·에픽 러너·Sentry·사이클)별로 단계, CPU(코어 단위 + 전체 대비 막대), 메모리, 프로세스 수, 실행 시간, **무거운 프로세스 상위 3개**(claude·Electron·Java·PostgreSQL·Go 빌드·vite 등 이름으로 묶음)를 CPU 높은 순으로 보여 주고, 마지막 줄에 「기타」 합계를 둔다. load/메모리가 기준을 넘으면 노랑(주의)·빨강(과부하) 띠로 사유를 띄우고, **러너 없이 남은 작업 폴더 프로세스**(테스트 서버 정리 누락 등)는 「러너 없이 남은 프로세스」 띠와 `(러너 종료)`·`(고아 N)` 표시로 알린다. 고아는 러너가 끝날 때(4.1)와 병합 뒤 작업 폴더를 지울 때(4.4 병합) 자동 정리되고, 그래도 남은 카드는 띠의 **[정리]** 버튼(대상 프로세스를 확인창에 보여 준 뒤 `POST /api/monitor/orphans/:key/cleanup`)으로 정리한다. 같은 카드 러너가 돌고 있으면 버튼 대신 「러너 실행 중 — 끝나면 자동 정리」가 뜬다. 그 밖에는 보기 전용이다.

**🛡 Sentry 자동 처리**(`SentryOverview`, 진행 중인 에픽 바로 아래, 기본 접힘)는 sentry 설정이 있는 프로젝트마다 켜짐/꺼짐(이유)·org·감시 프로젝트, 「Sentry 작동 업무 처리」 에픽 링크와 그 연속 개발 상태, 마지막·다음 확인 시각과 결과·오류, 카드 기준, 환경별 접근 정보 유무(`dev ✅ qa ✅ prod —`)·Sentry 채널 웹훅 설정 여부를 보여 주고 **[지금 확인]·[미리보기](dry-run, 꺼져 있어도 동작)·[켜기/끄기]** 버튼을 둔다(`GET /api/sentry/overview` 10초 폴링). 그 아래 **추적 중인 Sentry 이슈 표**(Sentry shortId 링크·환경·에러 제목·Jira 카드 링크·단계 배지·시작 경과)는 중단 → 진행 중 → 중지 → 선행 대기 → 대기 → 병합 뒤 단계 순으로 정렬하고(재발은 중단과 함께 맨 위, 해결 확인은 맨 아래), 병합 뒤에는 단계가 병합됨 → 배포 태그 포함 → (재발 없음·배포 미확인) → 배포 확인·재발 감시 → 해결 확인 / 재발로 바뀌며 배지 옆에 태그·release 를, 툴팁에 각 시각을 보여 준다. 표는 프로젝트마다 10건씩 페이지로 나눠 보여 주고(10건을 넘으면 「처음·이전·다음·마지막」 버튼, 10초 갱신에도 보던 페이지 유지), 행을 누르면 연속 개발 패널이 그 에픽·카드로 열린다. 카드 없이 알림만 보낸 **🚨 보안 의심** 이슈는 따로 나열한다.
연속 개발 패널의 **용어는 선택한 프로젝트를 따른다** — 에픽 계층 타입 이름이 '워크스트림'인 프로젝트(PHYS)에서는
패널 제목이 `워크스트림 연속 개발`, 드롭다운이 `— 워크스트림 선택 —` 이 된다(`/api/epics` 의 `label`; 실행 중에는
상태 파일의 `label` 을 따라 그 실행이 시작될 때의 용어를 유지). **에픽 연속 개발** 패널은 프로젝트·상위 카드·대상 repo 를 고르면 하위 태스크 목록과 각 카드의 다음 단계를 보여주고, 실행 중에는 `3/7 · EKYB-812 · PR 병합 대기 · 12분째` 형태의 진행 상황과 중지 버튼을, 중단되면 사유와 **[이어서 진행]·[이 단계 건너뛰기]** 버튼을 띄운다(5초 폴링). **리뷰 승인 후 자동 병합**(+대기 분)·**중단 시 자동 재시도**(+최대 횟수)·**base 충돌 시 자동 해소·재푸시**(+대기 분) 체크박스가 있어 실행 중에도 켜고 끌 수 있고, 병합 대기 중에는 `자동 병합 예정: 14:30 (약 42분 후)`·`⚠️ 충돌 Org/repo#12 · 자동 해소 예정: 14:05 (약 12분 후)`, 중단 상태에서는 `🔄 자동 재시도 1/5회 — 사용량 한도(토큰) 소진 · 13:42 예정` 또는 재시도하지 않는 사유를 표시한다. **하위 태스크 목록의 행을 클릭하면 그 자리에서 카드 상세가 펼쳐진다**(`▸/▾`) — 프로젝트 카드와 **같은 `JiraCardPanel` 컴포넌트**를 써서 설명(인라인 이미지 포함)·첨부·코멘트·**✨ 본문 고도화**(미리보기 수정 후 Jira 반영)·상태 전환 드롭다운·답변 등록을 그대로 쓸 수 있다. 키 셀의 Jira 링크는 행 토글과 분리돼 있다(`stopPropagation`). 에픽 하위 카드는 **차례가 오기 전엔 트리거 라벨이 없어 프로젝트 '카드 상태' 목록에 잡히지 않으므로**, 활성화된 작업 패널처럼 프로젝트 카드로 점프시키는 방식은 쓸 수 없다 — 이 패널이 `GET /api/jira/issue/:key` 로 직접 조회해 보여준다. 그 아래 **PR 목록**(`EpicPrs`: 현재 태스크 PR 의 승인·병합 가능 여부 배지 + 개별/선택/전체 병합 + **충돌 PR 의 `⚠️ 충돌 해소·재푸시`**)과 **로그 창**(`EpicLogs`)에서 러너 진행 로그(`loop-epic.log`)와 **현재 태스크의 엔진 상세 로그**(`agent-logs/<KEY>-<phase>.log`)를 탭으로 전환해 3초마다 확인할 수 있다(현재 단계 탭에 `●`, '맨 아래 따라가기' 자동 스크롤). **대상 repo 체크박스는 실행 기록이 있으면 그 실행이 실제로 쓰는 repo(`run.repos`)를 표시**한다 — 기본값(전체 선택)을 그리면 3개만 골라 돌려도 5개가 체크된 것처럼 보이기 때문. **실행 중이든 중단 상태든 잠긴다**: [이어서 진행]은 시작 시점 repo 로 재개하므로, 중단 상태에서 체크박스를 열어두면 바꾼 값이 반영되는 것처럼 보이지만 무시된다(조작 가능한 컨트롤이 거짓 신호를 주면 안 된다). 바꾸려면 **'다른 repo 로 새로 시작'** 링크로 잠금을 풀어야 하고, 이 모드에서는 **[이어서 진행]·[이 단계 건너뛰기] 가 숨겨져** 고른 값이 **[연속 개발 시작]**(새 실행, 이전 재개 지점은 폐기)에만 적용됨이 분명해진다. '취소' 로 되돌리면 폴링이 실행 기록의 repo 를 다시 표시한다. 각 프로젝트 카드는 접이식이며, 그 안의 **설정·자격증명·카드 등록·카드 상태** 각 영역도 개별 접기/펼치기(`SubSection`, **기본 접힘**) — 헤더 클릭으로 토글, 액션 버튼(저장·조회 등)은 펼쳤을 때만 노출. 설정·자격증명·카드 등록의 **각 입력 항목 라벨 옆 'i' 버튼**을 누르면 그 항목에 무엇을 입력해야 하는지 설명 모달이 뜬다(`InfoTip` 컴포넌트, 포털로 렌더).

**`JiraCardPanel`(공용 컴포넌트)**: 카드 상세의 '📋 Jira 카드' 영역(설명·본문 고도화·첨부·코멘트·답변·상태 전환)은 **프로젝트 카드와 에픽 연속 개발 태스크 목록이 같은 컴포넌트를 쓴다**. `detail` 은 부모가 들고 있고(프로젝트 카드는 아래 🌿브랜치 영역에서도 `detail.comments` 를 쓰므로), 패널이 Jira 를 바꾼 뒤에는 `onDetail` 로 재조회 결과를 돌려주고 `onChanged` 로 부모 목록 갱신을 알린다. 고도화 미리보기·답변 입력 state 는 패널 안에 있고 `detail.key` 가 바뀌면 초기화된다(다른 카드로 입력이 새지 않도록). `assignedToMe` 가 false 면 답변 작성 영역을 숨긴다.

모든 백엔드 호출은 `api.get/post/del` → `request()` 를 거친다. `request()` 는 **어떤 경우에도 reject 하지 않고** 네트워크 실패·비 JSON 응답을 서버 에러와 같은 `{ ok:false, message }` 로 정규화한다. 호출부는 `setLoading(true)` 이후 구간을 `try/finally` 로 감싸 로딩 플래그를 반드시 되돌린다 — 이 두 규칙이 깨지면 버튼이 "…중" 상태로 영구 고착된다(회귀 테스트: `dashboard/test/frontend-api.test.js`).

**제안 답변 채택**: plan 은 질문마다 `💡 제안: <답변> (근거: <한 줄>)` 을 함께 코멘트로 남긴다. 백엔드가 카드 상세(`GET /api/jira/issue/:key`)에서 이 줄들을 파싱해 `suggested: { count, items[{n,question,suggestion,rationale}], draft }` 로 내려주고, 프론트는 "답변 작성" 위에 제안 목록과 **[답변란에 불러오기]** 버튼을 띄운다. 버튼을 누르면 번호 매긴 답변 초안이 답변란에 채워지므로, 담당자는 그대로 등록하거나 고쳐서 등록하면 된다(작성 중인 답변이 있으면 덮어쓰기 확인). 파서는 번호(`1.`/`1)`)와 불릿(`•`/`-`), `💡` 및 `(근거: …)` 생략 형태를 모두 받는다.

- **루프 제어**(전역, 접이식 — 기본 펼침): plan/build 시작·중지, **전체 실행**(전 프로젝트 즉시 1회), 실행 상태(pid). 한 사이클이 모든 프로젝트를 순회.
- **프로젝트 목록**: "+ 프로젝트 추가"(이름 입력)로 새 프로젝트 생성, 각 카드 우측 "삭제"로 제거. 동시에 여러 프로젝트가 활성으로 운용된다.
- **프로젝트 카드**(접이식, `ProjectCard`): 제목=이름·프로젝트키. 내부에:
  - **설정**: Jira·프로젝트키·담당자·트리거·완료상태·라벨·주기·동시상한·clone베이스·test/build 명령 → "설정 저장"(`POST /api/projects`).
  - **Git Repositories(여러 개)**: 한 프로젝트에 repo 를 여러 개 등록(`repos: [{name,url,baseBranch,envDest}]`). `name` 은 카드 라벨(`repo_<name>`)에 쓰이는 슬러그. 레거시 단일 `repoUrl` 은 자동으로 repos[0] 으로 변환됨.
    - **repo별 env 분리**: repo 마다 `env 대상경로(envDest)` 와 전용 `.env` 내용(`work-<projectId>-<repoName>.env`)을 따로 지정 가능. 각 repo clone 에 자기 env 가 복사됨(`.git/info/exclude` 로 커밋 차단). repo 전용 env 가 없으면 복사 생략(프로젝트 공통 env 항목은 제거됨 — 카드 전용/ repo 전용 env 만 사용).
  - **자격증명(이 프로젝트 전용)**: Anthropic/GitHub/Atlassian/Slack 토큰을 **프로젝트별로** 저장(마스킹). `ⓘ` 툴팁으로 용도 설명.
  - **환경 변수(.env)**: env 는 **repo 전용**(`work-<projectId>-<repoName>.env`) 또는 **카드 전용**(로컬 `card-envs/<KEY>.env`) 으로만 운용한다(프로젝트 공통 env 항목은 제거됨). repo 마다 **복사 대상 경로(`envDest`)** 로 clone 내 임의 경로에 떨굴 수 있음(비우면 루트). 예: Spring Boot 는 `src/main/resources/application-private.properties`, Node 는 `.env`. 상위 폴더 자동 생성 + `.git/info/exclude` 로 커밋 차단. 우선순위: **카드 전용 > repo 전용**.
  - **Jira 카드 등록 / 카드 상태**: 아래 설명과 동일, 모두 `?project=<id>` 스코프. 카드 단계는 라벨/상태 기반(질문대기/답변대기/개발대기/**병합대기**/실패/완료)에 더해, **실행 중(살아있는 락)이면 최우선으로 "처리 중(plan|build|review)"** 으로 표시(완료 상태 카드를 재실행해도 처리 중이 우선 → 중지 가능). 죽은 프로세스의 스테일 락은 '처리 중'으로 보지 않는다. build 가 PR 을 올리면 상태를 바꾸지 않고 `claude-pr` 라벨을 달아 **"병합 대기"**, 대시보드 "PR 병합" 으로 rebase merge 하면 카드가 완료 상태로 전환되어 **"완료"** 가 되고, **그 카드의 clone 디렉토리(`<CLONE_BASE>/<repo>-<KEY>`)도 함께 삭제**되어 디스크를 회수한다(처리 중 lock 이면 생략). **PR 을 대시보드 밖(GitHub 등)에서 직접 병합해도**, 백엔드가 **3분 주기로 자동 감지**(await-merge 카드의 PR 이 모두 MERGED 이고 열린 PR 이 없으면)해 동일하게 완료 처리한다 — 루프 제어의 **"병합 동기화"** 버튼으로 즉시 반영할 수도 있다. 카드 상태는 **마운트 시 1회 + 60초마다 자동 갱신**(프로젝트 키 있을 때), 수동 "조회" 버튼도 그대로 사용. **할당자와 무관하게 트리거(claude-work) 카드를 모두 표시**하며(`/api/cards` 가 assignee 필터 없이 조회 + 카드별 `assignedToMe` 플래그 부여, 내 accountId 는 `/myself` 로 판별), **내게 할당되지 않은 카드는 UI 에서 '코드 리뷰'만 가능**하다(review 실행·PR별 '이 PR 리뷰'·PR 리뷰 조회·읽기 전용 티켓 내용만 노출, plan·build·리뷰 반영·PR 병합·답변은 담당자 전용으로 숨김 + 안내 배너). plan/build 루프는 종전대로 `assignee = currentUser()` 로 내 카드만 개발한다. 목록은 **최신 작성 카드가 먼저**(`ORDER BY created DESC`) 오도록 정렬되고, **페이지당 10건 페이지네이션**(처음/이전/다음/마지막 + 총 건수·표시 범위)이 적용된다. 상단 **검색창**으로 티켓 이름·번호(키)·상태로 필터할 수 있다(클라이언트 필터). 열은 **키(번호) · 티켓 이름 · 상태 · 단계**. 행을 펼치면 **🕘 작업 이력(이 카드의 plan·build·review·merge 처리 내역, `history.jsonl`에서 키로 필터)** + 📋 Jira 카드(설명·코멘트·답변) + 🔀 Git·PR 이 모두 표시된다.
- **Jira 카드 등록**: 이슈 타입(프로젝트 메타에서 조회)·요약·설명을 입력해 카드를 생성. 상위는 **에픽 드롭다운**(프로젝트 에픽 목록) 또는 **상위 키 직접 입력**(우선 적용)으로 지정(`fields.parent`). 생성 전 **계층을 검증**해 상위가 자식보다 한 단계 위(에픽>작업>하위작업)가 아니면 실행 가능한 안내를 줍니다(예: 작업 하위에 두려면 '하위 작업' 타입 선택). 체크박스로 트리거 라벨(`claude-work`) 추가와 본인 할당을 선택 — 둘 다 켜면 생성 즉시 자동화(plan) 대상이 됩니다. 설명은 ADF 로 변환되어 전송됩니다.
  - **대상 repo 선택(멀티)**: 프로젝트의 repo 목록 중 여러 개를 체크하면 카드에 `repo_<name>` 라벨이 붙고, build 가 선택된 **각 repo 마다** clone·구현·PR 을 만듭니다(변경 없는 repo 는 건너뜀). 미선택 시 첫 repo.
  - **카드 전용 env(선택)**: 카드 생성 시 env 텍스트를 입력하면 **호스트 로컬 디렉토리** `card-envs/<KEY>.env` 에 **평문(권한 600)** 으로 저장한다(Jira 로 업로드하지 않음). build/단건 실행 때 그 로컬 파일을 읽어 **각 repo 의 envDest 로 복사**한다(카드별 격리). 파일이 없으면 repo 전용 env 를 사용한다(**Jira 폴백 없음**).
    - **보관 위치**: 기본 `<workDir>/card-envs/`(gitignore). 설정 `cardEnvDir` 로 경로 변경 가능. 시크릿이 외부(Jira)로 나가지 않고 호스트 안에만 머문다. 카드 생성 머신과 build 실행 머신이 같아야 한다(로컬 파일 기반).
  - **✨ Claude로 정리**: 러프하게 적은 설명을 `claude` 가 "배경/목적 · 요구사항 · 완료조건(AC)" 구조의 마크다운으로 변환해 설명 필드에 채웁니다(`/api/ai/refine-description`). 입력에 없는 내용은 "(확인 필요)" 로 표시합니다.
  - **파일 첨부**: 파일 선택(**모든 타입** — 이미지·HTML·문서 등, 복수 가능) 후 카드 생성 시 Jira 첨부(`/rest/api/3/issue/{key}/attachments`, `X-Atlassian-Token: no-check`)로 업로드됩니다. 프론트가 base64 로 전송(칩은 이미지 🖼 / 그 외 📎 아이콘)하고 백엔드가 원본 `Content-Type` 그대로 multipart 로 변환(없으면 `application/octet-stream`, 요청 본문 한도 25MB).
- **카드 상태**: 트리거 카드의 단계(plan대기/답변대기/build대기/실패/완료) 표. **행을 클릭하면 아래로 펼쳐져** 원문 설명과 코멘트(특히 plan 단계의 질문)를 보고, 그 자리에서 **답변을 코멘트로 등록**할 수 있습니다. 펼친 패널은 **상단 설정·관찰(대상 repo 선택·엔진 실행 로그) → 📋 Jira 카드 그룹(설명·코멘트·답변) → 🔀 Git · PR 작업 그룹(PR 리뷰·리뷰 반영·PR 병합)** 순으로, 각 그룹은 색상 헤더가 있는 테두리 컨테이너로 **시각적으로 구분**된다(Jira 항목이 위, Git 항목이 아래). 설명·코멘트에 포함된 **이미지는 원래 위치에 인라인으로 표시**됩니다(첨부는 백엔드 프록시 경유, 외부 공개 URL은 원본 직접, 클릭 시 새 탭). `alt`(파일명)로 매칭되지 않는 붙여넣기 이미지는 **본문 내 노드 순서대로 첨부와 연결**해 표시합니다. 단, 첨부로 업로드되지 않은 **인라인 붙여넣기(`blob:`) 이미지**는 서버가 가져올 수 없어 **"🖼 인라인 이미지(첨부 아님) — 표시 불가, Jira에서 확인"** 안내로 표시되며 Jira 원문에서 확인해야 합니다. 본문 인라인 임베드와 별개로, 설명 아래 **'첨부파일' 섹션**에 이슈의 **모든 첨부**(`attachments[]`)를 나열한다 — **이미지는 썸네일**(클릭 시 원본 새 탭), **그 외 파일(PDF·스크립트·문서 등)은 파일명·크기와 함께 📎 다운로드/열기 링크**로 표시되며 모두 백엔드 프록시로 열람한다. 따라서 본문에 `blob:`로만 걸려 인라인 표시가 안 되는 첨부도 이 목록에서 확인·다운로드할 수 있다. "답변 완료로 표시" 체크 시 `claude-answered` 라벨이 추가돼 개발 대기(build-ready)가 되고 다음 주기에 build 가 진행됩니다. 이때 **'상태 → 단계 매핑'에서 `개발 대기(build-ready)`로 매핑한 Jira 상태가 있으면 카드 상태도 그 상태로 전환**한다(`transitionToStageStatus`, 매핑·전환 가능할 때만 best-effort). 전환된 상태명은 토스트에 표시. 또한 📋 **Jira 카드 그룹 헤더 우측에 현재 상태 배지 + 전환 드롭다운**이 있어, 워크플로상 전환 가능한 상태로 **직접 수동 전환**할 수 있다(`/api/jira/issue/:key` 의 `transitions[]` → 선택 시 `POST /api/jira/issue/:key/transition`, 성공 시 상세·카드 목록 갱신 + 토스트). 📋 Jira 카드 그룹의 '원문 설명' 옆 **"✨ 본문 고도화"** 버튼을 누르면 **툴로 생성하지 않은 기존 카드도 포함해** Claude 가 현재 본문을 "배경/목적·요구사항·완료조건" 구조로 보강한다(`/api/jira/issue/:key/enhance`). 결과는 **편집 가능한 미리보기**로 먼저 보여주고, 검토 후 **"Jira에 반영"** 을 눌러야 반영되며(`.../enhance/apply`), 반영 시 **원문·붙여넣은 이미지는 그대로 두고 본문 하단에 '🤖 Claude 고도화 설명' 섹션으로 추가**된다(재실행 시 그 섹션만 교체). **처리 중("처리 중(plan|build)")인 카드**는 펼친 패널에 **"■ 중지"** 버튼이 나타나, 그 카드의 claude 실행만 즉시 종료할 수 있습니다(루프·다른 카드는 계속).
  - **대상 repo 선택(기존 카드)**: 펼친 패널에서 프로젝트 repo 들을 체크하면 카드의 `repo_<name>` 라벨을 즉시 추가/제거(`/api/cards/:key/repos`)한다. 카드 생성 때뿐 아니라 **이미 있는 카드도** 대상 repo 를 지정/변경할 수 있다. 미지정 시 build 는 첫 repo 를 대상으로 한다.
  - **단계별 실행·로그·중지**: 펼친 패널 상단에 **`plan`·`build`·`review` 단계마다 [실행]·[로그]·[중지] 를 한 그룹으로** 묶어 표시한다. [실행]은 detect 없이 그 카드 1건만 해당 단계로 즉시 실행(`/api/cards/:key/run`), [로그]는 그 단계의 엔진 실행 로그, **[중지]는 그 단계가 실행 중일 때만 나타나 그 단계만 중지**(`/api/cards/:key/stop {phase}`). `/api/cards` 가 카드별 `procPhases`(현재 실행 중 단계 목록, 예: `["build","review"]`)를 내려주며, 그룹은 실행 중이면 강조된다. 비할당 카드는 review 그룹만 노출.
    - **`🔁 승인까지` 체크박스(build 그룹 전용)**: 켜고 build [실행]을 누르면 **개발 → PR 생성 → 그 PR 이 리뷰 승인될 때까지 '리뷰 → 반영 → 재리뷰' 반복**까지 한 번에 진행한다(`reviewLoopAfter:true` → `REVIEW_LOOP_AFTER=1`). 확인 다이얼로그로 한 번 더 묻고, 새 PR 이라 **첫 회차는 반영 없이 리뷰부터** 시작한다(`REVIEW_FIRST`). 선택 상태는 카드별로 기억하며 저장되지 않는다(누를 때마다 결정). 루프가 돌기 시작하면 진행 상황·중지는 아래 **'PR 목록'의 승인 루프 배지/`⏹ 루프 중지`** 로 확인·제어한다. 멀티 repo 로 PR 이 여러 개면 PR 마다 순차로 돈다.
    - **review 버튼(수동 PR 리뷰)**: 그 카드의 열린 PR 을 즉시 리뷰합니다. Jira 본문·댓글 + PR 완료 내용(본문) + 코드(diff)를 분석해 PR 에 리뷰 코멘트를 남깁니다(`run-review.sh`). 수동 실행은 `FORCE_REVIEW=1` 로 **이미 승인 마커가 있어도 강제 재리뷰**하며(루프 자동 실행은 승인 시 스킵), claude-pr 라벨이 없어도 PR 만 있으면 리뷰합니다. 엔진 실행 로그 `review` 버튼으로 진행을 봅니다.
  - **리뷰 반영·병합·메모 — 모두 PR 별**: PR 이 여러 개일 수 있으므로 **'PR 목록'의 각 PR 항목 안에** `[리뷰 반영]`·`[반영+재리뷰]`·`[이 PR 병합]` 버튼과 **그 PR 전용 '리뷰 반영 메모' 입력**을 둔다(외부 공용 '리뷰 반영 메모'·일괄 'PR 병합' 영역은 제거). rework 버튼은 자동화(봇) PR·열림·담당자 카드일 때만. 누르면 그 PR 하나만(`reworkOwner`/`reworkNumber` → `REWORK_ONLY_OWNER`/`REWORK_ONLY_NUM`) `REWORK` 모드로 build 를 돌린다 — 백엔드가 그 PR repo 만 clone 대상으로 좁히고, 메모(그 PR 전용)는 **그 PR 에만** `gh pr comment` 로 남긴다. claude 는 **새 PR 을 만들지 않고** 그 PR 브랜치를 checkout → GitHub 리뷰 + Jira 코멘트 반영 → 같은 브랜치 push → `gh pr edit --body-file` 로 본문 갱신. `[이 PR 병합]` 은 그 PR 하나만 `POST /api/cards/:key/merge {owner,number}` 로 병합. 상태는 안 바꿈, 스케줄 루프는 rework 안 함. 이력 `rework`.
    - **반영+재리뷰**: 각 PR 의 두 번째 버튼. 그 PR 리뷰 반영이 성공하면 이어서 리뷰어(`FORCE_REVIEW=1 run-review.sh`, `REVIEW_AFTER=1`)가 갱신된 PR 을 다시 리뷰(같은 프로세스 체인 → 반영 완료 후에만 재리뷰). **1회만** 돌기 때문에 결과가 '수정 필요'면 사람이 다시 눌러야 한다.
    - **🔁 승인까지 루프**: '반영+재리뷰' 옆 버튼. **리뷰가 승인될 때까지 '반영 → 재리뷰'를 반복**한다(`run-review-loop.sh`, [4.3c](#43c-run-review-loopsh-승인까지-반복-루프--대시보드-승인까지-루프)). 확인 다이얼로그 후 시작하며, 실행 중에는 버튼 자리에 **`🔁 승인 루프 i/N회차 · 반영 중|리뷰 중` 배지와 `⏹ 루프 중지` 버튼**이 나타난다(5초 폴링, `GET /api/cards/:key/review-loop`). 회차마다 **Slack 으로 결과를 알리며, 미승인이면 `📝 리뷰 루프 i/N회차 — 수정 필요(미승인)`** 처럼 회차를 명시한다. 상한(기본 5회) 도달 시 사람 확인 요청 후 종료. **`⏹ 루프 중지`** 는 진행 중인 반영/리뷰까지 즉시 종료한다(`POST /api/cards/:key/review-loop/stop`). 루프는 카드당 1개만 돌며, 다른 PR 에서 실행 중이면 버튼이 비활성화된다. 메모를 적어두면 **루프 시작 시 1회만** PR 코멘트로 남는다.
  - **엔진 실행 로그**: 같은 줄의 "엔진 실행 로그 plan/build" 버튼으로 그 카드의 claude 상세 전사(도구 호출·메시지·결과)를 펼쳐 봅니다(3초마다 갱신). build 중 claude 가 무엇을 했는지 단계별로 확인할 수 있습니다.
  - **🌿 브랜치 영역**: 펼친 패널 Git·PR 영역 상단에 **이 카드 관련 브랜치를 따로 표시** — plan 이 만든 **타겟(작업) 브랜치**(카드 코멘트 `🌿 타겟 브랜치:` 마커에서 추출)와, ('PR 불러오기' 시) **각 PR 의 head 브랜치 목록**(repo·번호·상태, 타겟과 일치하면 '타겟 일치' 표시).
  - **PR 목록 (카드 1:PR N)**: 펼친 패널 Git·PR 영역의 "PR 불러오기"로 카드의 **모든 PR을 개별 행**으로 본다(`/api/cards/:key/prs`) — repo·번호·상태(OPEN/MERGED/DRAFT)·`head → base` 브랜치·작성자와 **자동화/사람 배지**(봇 계정 author 기준). **병합 가능 상태 배지**도 표시(`gh pr list --json mergeable,mergeStateStatus`): **`⚠️ base 충돌`**(mergeable=CONFLICTING — base/타겟 브랜치가 갱신돼 충돌), `⟳ base 갱신됨`(mergeStateStatus=BEHIND), `✓ 병합 가능`(MERGEABLE·CLEAN), `병합상태 확인중`(UNKNOWN — GitHub 계산 중). 각 PR에 **"이 PR 병합"(그 PR만)·"이 PR 리뷰"(그 PR만)·"열기"** 버튼. **`⚠️ base 충돌`(CONFLICTING) 인 PR에는 "⚠️ 충돌 해소 후 재푸시" 버튼**이 추가로 노출돼(담당자·열림 PR), 누르면 `POST /api/cards/:key/resolve-conflict` 로 그 PR 브랜치를 `git rebase origin/<base>` 로 충돌 해소 → PR 전 검증 → `--force-with-lease` push → **기존 승인 무효화 + 재리뷰**까지 이어서 진행한다(force-push·승인 무효화 경고 확인 다이얼로그 후 실행). 일괄 "PR 병합"·자동 완료·review 루프는 **자동화 PR만** 대상이라, 다른 사람이 같은 카드로 올린 PR이 섞여도 자동으로 병합/리뷰되지 않는다(원하면 개별 버튼으로 처리).
  - **PR 리뷰/코멘트(PR 목록 인라인)**: 'PR 목록'의 각 PR 항목에서 **`▸ 리뷰/코멘트`** 를 누르면 그 PR 아래로 펼쳐져 **GitHub 리뷰(승인/변경요청 + 본문)·PR 코멘트·인라인 리뷰 코멘트(파일:라인)**를 본다(`/api/cards/:key/reviews` 를 최초 1회 로드해 owner+번호로 매칭). 각 항목은 **작성자 헤더 + 마크다운 렌더 본문**의 코멘트 카드(`PrReviewBody`) — `marked`(GFM)+`DOMPurify` 로 **제목·표·굵게·코드블록·목록을 GitHub PR 페이지처럼** 렌더(HTML 주석 마커 비표시). 열린 PR뿐 아니라 병합된 PR 의 리뷰도 표시. (별도 'PR 리뷰' 영역은 제거되고 PR 목록에 통합됨. '이 PR 리뷰 실행'은 claude 로 새 리뷰를 수행하는 별개 버튼)
  - **코멘트 답글(인용)**: 각 코멘트의 "↳ 답글" 을 누르면 그 코멘트를 대상으로 답변을 작성합니다. Jira 이슈 코멘트는 구조적으로 평면(스레드 미지원)이라, 답글은 **원문 인용(blockquote) + 작성자 @멘션**을 포함한 새 코멘트로 등록됩니다(Jira UI 의 "인용 답글"과 동일 방식). 표시할 때 인용 줄은 `> ` 로 보여 스레드처럼 구분됩니다.
- **활성화된 작업**(전역, **프로젝트 카드 목록과 처리 이력 사이**에 위치): 프로젝트를 일일이 펼치지 않고 **완료 전 진행 카드를 전 프로젝트에서 한 곳에 모아** 보여주는 표(`/api/active`, **30초 자동 갱신** + 수동 새로고침). 열은 **프로젝트 · 키(번호) · 티켓 이름 · 단계**, `stage !== done` 카드만 표시하고 **단계 설정 시각(Jira `updated`) 최신순으로 정렬**(방금 단계가 바뀐 카드가 위, 행 툴팁에 수정 시각 표기). 처리 중(살아있는 락) 카드는 `처리 중(plan|build|review)` 배지로 강조된다. **행을 클릭하면 해당 프로젝트 카드로 스크롤 이동 + 그 카드가 자동으로 펼쳐진다** — App 이 `jumpTo{projectId,key,nonce}` 를 각 `ProjectCard` 에 내려주고, 대상 카드가 `Section`·'카드 상태' `SubSection` 을 강제로 열고(`openSignal`), **그 카드가 있는 페이지로 이동**한 뒤(`cardJumpPage`) 상세를 로드한다. **검색어는 건드리지 않는다** — 예전엔 검색창에 카드 키를 써넣어 노출시켰는데, 점프 이후 목록이 그 카드 1건만 남은 채로 유지됐다(11 트러블슈팅). 사용자가 친 검색어에 대상 카드가 안 걸릴 때만 검색을 해제한다. 페이지 이동은 `nonce` 로 점프당 1회만 수행해 60초 폴링이 사용자의 페이지 이동을 되돌리지 않는다. 일부 프로젝트 조회 실패 시(`errors[]`) 나머지는 그대로 두고 상단에 안내만 표시.
- **처리 이력**(전역): `history.jsonl` 기반 **전체** 처리 내역(시각·**프로젝트**·키(번호)·**티켓 이름**·단계·결과·PR·브랜치) 표(개수 제한 없이 전량 로드 — 검색·페이지네이션이 전 구간을 대상으로 동작해야 하므로). **4초 폴링은 `/api/history/stamp`(51바이트) 로 파일 변경만 확인하고, 바뀐 경우에만 전체(약 125KB)를 다시 받는다** — 제목이 아직 안 채워진 항목이 남아 있으면 스탬프가 같아도 최대 3회까지 재요청해 채운다. **키(번호)를 클릭하면 그 Jira 티켓 페이지 링크(`https://<jiraSite>/browse/<KEY>`)가 클립보드에 복사**된다(행 펼침과 무관, 프로젝트 `jiraSite` 설정 사용, 미설정 시 안내 토스트). **페이지당 10건 페이지네이션** + **검색창**(티켓 이름·번호(키)·프로젝트로 필터). **티켓 이름**은 백엔드가 `/api/history` 응답에 키→제목을 보강해 채운다(제목 캐시 → 폴링 시 재조회 없음). 행을 누르면 **🕘 그 카드의 전체 작업 이력 + 📋 티켓 내용(설명·코멘트)**이 펼쳐진다(설명/코멘트는 `/api/jira/issue/:key` 로 조회, 이미지 인라인). 갱신/검색으로 건수가 변해도 현재 페이지를 안전하게 클램프.
- **단일 작업**(`#single`): 프로젝트를 고르고 Jira 티켓 키(숫자만 넣으면 프로젝트 키를 붙임)를 불러와 그 티켓 한 장을 바로 처리한다. 트리거 라벨이 없는 티켓도 된다.
  - 보여 주는 것: 제목·상태·유형·담당자·상위 티켓·라벨·대상 레포(라벨 기준), 처리 중 단계, 실행 장비(기기 예약이 있으면 그 기기, 에이전트도 기기에서 돌면 표시), 연동 PR(`?strict=1` — CI·병합 가능), claude 실행 로그(계획·개발·리뷰 탭). 상태·로그는 5초, PR 은 30초마다 갱신.
  - 버튼: [계획]·[개발](옵션 「PR 뒤 승인까지 리뷰 루프」 = `reviewLoopAfter`)·[리뷰]·[중지] — 기존 `/api/cards/:key/run`·`/stop` 을 그대로 쓴다.
  - **에픽 러너가 이 카드를 잡고 있으면 실행·중지를 막는다**(러너와 겹쳐 돌면 카드 락·승인 판정이 엇갈림). 이미 처리 중인 단계가 있어도 실행 버튼을 막는다.
  - 최근 연 티켓 10개를 프로젝트별 칩으로 보여 준다(브라우저 localStorage `single.recent`).
- **실시간 로그**(전역): 4초마다 로그 자동 갱신.
- **실시간 로그 비우기**: 각 로그(`loop-plan.log`/`loop-build.log`) 우측의 "비우기" 버튼으로 파일을 truncate 합니다(확인창 후 실행). 루프가 돌고 있어도 다음 출력부터 다시 쌓입니다.
- **라이브 리로드**: 서버가 `public/` 변경을 감시해 SSE(`/api/livereload`)로 reload 신호를 보내면 브라우저가 자동 새로고침합니다. 백엔드가 재시작되면 SSE 재연결 시 한 번 더 새로고침합니다. `DASHBOARD_NO_LIVERELOAD=1` 로 끌 수 있습니다.

---

## 5. 설정 레퍼런스

모든 설정은 환경변수(셸) 또는 `config.json`(대시보드)으로 지정합니다. 대시보드는 이 값들을 루프에 환경변수로 주입합니다.

| 키 | 환경변수 | 기본값 | 설명 |
|----|----------|--------|------|
| 작업 폴더 | `WORK_DIR` | 스크립트 폴더 | 기준 작업 폴더 |
| 대상 repo(다중) | `CARD_REPOS` | (프로젝트 repos) | 카드 대상 repo 목록(줄당 `name·url·baseBranch·envSrc·envDest`, 필드구분 `\x1f`). `envSrc` 는 카드 전용 env(로컬 `card-envs/<KEY>.env`) 있으면 그 경로, 없으면 repo/프로젝트 env. 비우면 `REPO_URL` 단일 |
| 대상 repo(단일·레거시) | `REPO_URL` | (없음) | `CARD_REPOS` 없을 때 clone 할 단일 repo URL |
| 카드 첨부 이미지 | `CARD_IMAGES` | (run-cycle 주입) | 카드 이미지 첨부의 로컬 경로(줄단위). plan/build/rework/review 프롬프트에 주입돼 Claude 가 `Read` 로 시각 인식. `run-cycle` 가 다운로드(최대 10장) |
| 카드 첨부 문서 | `CARD_DOCS` | (run-cycle 주입) | 카드 문서 첨부(PDF·텍스트·코드 등)의 로컬 경로(줄단위). plan/build/rework/review 프롬프트에 주입돼 Claude 가 `Read` 로 인식. `run-cycle` 가 다운로드(최대 10개, 파일당 25MB 이하, 읽기 불가 바이너리는 제외) |
| 완료 요약 파일 | `SUMMARY_FILE` | `<CLONE_BASE>/.state/<KEY>.summary.md` | build 시 claude 가 완료 요약(md)을 저장하는 경로. 성공 후 `append-summary.js` 가 설명 ADF 에 안전 append(이미지 보존) |
| Jira REST 자격증명 | `JIRA_SITE`·`ATLASSIAN_EMAIL`·`ATLASSIAN_TOKEN` | (run-cycle 주입) | `append-summary.js` 가 설명 ADF 를 직접 GET/PUT 하는 데 사용(Basic auth). 미설정 시 완료 내역 append 생략(요약 파일은 보존) |
| base 브랜치 | `BASE_BRANCH` | `main` | PR 대상/체크아웃 브랜치 |
| env 파일 | `ENV_SRC` | `<WORK_DIR>/work.env` | clone 디렉토리로 복사할 env |
| env 복사 대상 | `ENV_DEST_REL` | (없음=루프 루트) | repo 내 복사 대상 상대경로(예: `src/main/resources/application-private.properties`) |
| clone 베이스 | `CLONE_BASE` | `<WORK_DIR>/repos` | clone 들이 모이는 폴더 |
| 기록 보관 기간 | (설정 `retentionDays`) | `30` | 마지막 활동 후 이 일수가 지난 카드는 `.state` 산출물을 지우고 `<KEY>.summary.md` 만 남긴다. `loop-*.log` 도 이보다 오래된 줄을 잘라낸다. `0`=끔. clone 베이스를 공유하는 프로젝트는 가장 긴 값(하나라도 0 이면 끔) |
| Docker 자원 별칭 접두사 | (설정 `dockerNameAliases`) | (없음) | 카드 키 대신 다른 접두사로 이름 붙는 카드 Docker 자원(쉼표 구분, 예: `pai-pg` → `pai-pg-636` 을 PHYS-636 것으로 본다). 그 프로젝트 카드에만 적용 |
| 임시 폴더 정리 접두사 | (설정 `tmpCleanPrefixes`) | (없음=끔) | `$TMPDIR` 에서 지울 항목 이름 접두사(쉼표 구분, 예: `aml-`). 3글자 미만이거나 `/`·`.` 가 든 값은 무시. 모든 프로젝트 값을 합쳐 쓴다 |
| 임시 항목 보관 | (설정 `tmpRetentionHours`) | `24` | 위 항목을 마지막 수정 후 이 시간이 지나면 삭제. 프로젝트 중 가장 긴 값 |
| clone 사본 보관 | (설정 `cloneRetentionDays`) | `7` | 완료(병합·에픽 태스크 완료) 후 이 일수가 지난 카드의 clone 사본(`<repo>-<KEY>`)을 지운다. 완료 기록이 없는 사본은 `retentionDays` 뒤에 지운다. `0`=끔 |
| 카드 전용 env 디렉토리 | (대시보드 `cardEnvDir`) | `<WORK_DIR>/card-envs` | 카드 전용 env(`<KEY>.env`)를 로컬에 보관·로드하는 폴더(gitignore, Jira 미업로드) |
| Jira 사이트 | (대시보드 `jiraSite`) | (없음) | 예: `team.atlassian.net` (카드 조회용) |
| 프로젝트 키 | `PROJECT_KEY` | (없음) | 예: `PROJ` (JQL 프로젝트 필터) |
| 담당자 이메일 | `ASSIGNEE_EMAIL` | (없음) | 카드 할당자 확인용 |
| 담당자 이름 | `ASSIGNEE_NAME` | `담당자` | 코멘트 멘션용 |
| LLM 엔진 | `ENGINE` (설정 `engine`) | `claude` | plan/build/review/탐지에 쓰는 CLI 엔진: `claude`·`codex`·`gemini`. 프로젝트 `engine` 이 비면 전역 기본값(claude) 상속. **비-Claude 는 stream-json 미지원 → 상세 로그가 평문 폴백** |
| 모델 | `MODEL` (설정 `model`) | (없음=엔진 기본) | 엔진에 넘길 모델명(엔진의 `--model`/`-m`). 예: Claude `opus`/`sonnet`, Codex `gpt-5-codex`, Gemini `gemini-2.5-pro`. 비우면 각 CLI 기본 모델 |
| Claude Artifact 도구 | `CLAUDE_ARTIFACT` | 자동 | claude 헤드리스(`-p`)는 Artifact 도구가 기본으로 꺼진다(CLI 2.1.322 실측). 도구 설명만으로 매 턴 약 1.4만 토큰을 차지해(2026-11-30 실측: 첫 턴 4.8만 → 3.5만) **필요한 실행에만 켠다**: `run-jira-agent.sh` 가 `engine_artifact_auto` 로 build 계열(rework · 충돌 해소 포함, CI 수정 제외)이면서 대상 repo `CLAUDE.md` 에 `claude.ai/artifact/` 게시 주소가 있을 때만 `1`(지금은 aml-lite · physical-ai-agentsystem). plan · review · CI 수정은 끔. env 로 `1`/`0` 을 직접 주면 그 값을 따른다. 실행 로그에 `Artifact 도구: 켬/끔` 이 남는다 |
| Claude Chrome 도구 | `CLAUDE_CHROME` | `0` | `1` 이면 `lib-engine.sh` 가 `--chrome` 을 붙인다(헤드리스는 `claudeInChromeDefaultEnabled` 와 관계없이 이 플래그가 있어야 붙는다). 최근 7일 엔진 실행 927회 중 Chrome 도구를 쓴 실행이 0회라 기본 끔(도구 정의 약 2천 토큰/턴). 사용자의 실제 Chrome 을 쓰므로 카드를 동시에 돌리면 탭이 섞일 수 있음 |
| 단계별 모델 | `MODEL_PLAN` · `MODEL_CI` · `MODEL_CONFLICT` | `claude-sonnet-5-5` | claude 엔진일 때 plan · CI 수정 · 충돌 해소 실행에 쓸 모델(`lib-engine.sh` `engine_phase_model`). 대화가 짧고 판단이 단순한 단계라 Sonnet 으로 돌리고, build · rework · review 는 프로젝트 모델(`MODEL`, 기본 Opus)을 쓴다 — review 는 사람 승인 없이 자동 병합을 여는 관문이라 낮추지 않는다. 빈 값이면 `MODEL` 을 따른다. 실행 로그에 `모델: … (plan/ci/conflict/build)` 이 남는다 |
| 트리거 방식 | `TRIGGER_MODE` | `label` | `label`(권장) 또는 `text`(레거시) |
| 트리거 라벨 | `TRIGGER_LABEL` | `claude-work` | label 모드에서 자동화 대상 표시 라벨 |
| 트리거 텍스트 | `TRIGGER_TEXT` | `claude-work` | text 모드(레거시)에서 대상 표시 키워드 |
| 완료 전환 대상 | `DONE_STATUS`/`doneStatus` (내부) | `DEV COMPLETED` | **병합 시 카드를 전환할 대상 상태**(기본값). UI 필드는 제거됨 — '완료로 인식'은 아래 매핑으로 관리하고, 이 값은 병합 전환의 기본 후보로만 유지. env(`DONE_STATUS`)에는 **완료로 인식하는 전체 상태 집합**(doneStatus ∪ 매핑 완료)이 주입돼 탐지 제외·게이트에 쓰인다 |
| 상태→단계 매핑 | `statusStageMap` (설정 UI) | `{}` | 특정 Jira 상태를 특정 단계(`plan-ready`/`awaiting-answer`/`build-ready`/`await-merge`/`done`)로 강제 매핑. 설정의 **'상태 → 단계 매핑'** 에서 상태를 불러와 드롭다운으로 지정(예: `QA READY → 완료`). **`완료(done)`로 매핑한 상태들은 '완료로 인식'**(탐지 제외·완료 표시·병합 전환 후보)에 자동 포함(`effectiveDoneStatuses` = doneStatus ∪ 매핑 완료). 카드 단계 판정 우선순위: 처리 중 > 매핑 > 완료 > 라벨 |
| plan 라벨 | `PLANNED_LABEL` | `claude-planned` | plan 완료 표시 라벨 |
| 답변 라벨 | `ANSWERED_LABEL` | `claude-answered` | 담당자 답변 완료 신호(build 진입 게이트) |
| 실패 라벨 | `FAILED_LABEL` | `claude-failed` | 반복 실패 표시 라벨(탐지 제외) |
| 작업 제외 라벨 | `SKIP_LABEL`(대시보드 `skipLabel`) | `claude-skip` | 작업 대상이 아닌 카드 표시. 탐지 JQL 과 에픽 연속 개발(`lib.epicTaskStep`)에서 제외 |
| 최대 재시도 | `MAX_RETRIES` | `3` | 연속 실패 N회 초과 시 실패 처리 |
| 테스트 명령 | `TEST_CMD` | (없음=자동 감지) | PR 전 실행할 테스트 명령 |
| 빌드 명령 | `BUILD_CMD` | (없음=자동 감지) | 테스트 없을 때 시도할 빌드 명령 |
| 프로젝트 규칙 | `PROJECT_RULES_INSTR`(대시보드 `agentRules`, 한 줄에 하나) | (없음) | 레포 문서로 알 수 없는 조직 환경 제약을 모든 에이전트 프롬프트에 붙인다. `lib.projectRulesInstr` 가 `[프로젝트 규칙]` 블록으로 만들어 `server.js scriptEnv`·`lib-project-env.js projectEnv` 가 주입하고, `run-jira-agent.sh` 공통 꼬리말(plan/build/rework/ci/conflict)과 `run-review.sh` 리뷰 프롬프트(위반 시 지적)에 붙는다. 예: GitHub Actions 는 사내 러너 `[self-hosted, Linux, X64, alchera, al2023, default]` 를 쓴다 |
| 실행 장비 사용 | 대시보드 `devicePolicy` | `required` | build 계열(build · 리뷰 반영 · CI 수정 · 충돌 해소)의 빌드 · 테스트를 [실행 장비]에서 돌릴지. `off` 쓰지 않음 · `required` 카드 조건이 있을 때만 · `prefer` 맞는 기기가 있으면 늘. `run-jira-agent.sh` 가 실행 직전 `POST /api/devices/pick` 으로 기기를 받는다([7.7](#77-실행-장비--사내-기기에서-빌드--테스트)) |
| 기본 기기 조건 | 대시보드 `deviceRequires`(쉼표 구분) | (없음) | 이 프로젝트 모든 카드에 붙는 기기 조건. 값: `os=mac·linux·windows` · `arch=arm64·x64` · `gpu` · `tool:<도구>` · 기기 라벨 |
| 이력 파일 | `HISTORY_FILE` | `<WORK_DIR>/history.jsonl` | 처리 이력 기록 파일(대시보드 `/api/history` 가 읽음) |
| Slack 웹훅 | `SLACK_WEBHOOK_URL` | (없음) | 설정 시 처리 완료/실패 알림 발송, 비면 스킵 |
| Slack App-Level Token | (자격증명 `slackAppToken`) | (없음) | 알림 버튼 클릭을 받는 Socket Mode 토큰(`xapp-`, scope `connections:write`). 비면 버튼 수신 비활성. **저장 후 대시보드 재시작 시 연결** |
| Slack 실행 허용 사용자 | (자격증명 `slackAllowUsers`) | (없음=전원 거부) | 버튼으로 병합·재개를 실행할 수 있는 Slack 사용자 ID 목록(쉼표 구분). **비우면 아무도 실행할 수 없다** — 채널의 누구나 병합하는 것을 막는 기본값 |
| 주기(초) | `LOOP_INTERVAL` | `3600` | plan/build 루프 주기 |
| review 주기(초) | `REVIEW_LOOP_INTERVAL` (설정 `reviewIntervalSeconds`) | `3600` | review 루프 주기(별도) |
| PR 승인 마커 | (고정) `CLAUDE-REVIEW-APPROVED` | — | review 루프가 PR 승인 표시로 남기는 고유 코멘트 텍스트. 존재하면 이후 리뷰 스킵(lib `REVIEW_APPROVED_MARKER`) |
| 자동 리뷰 반영 상한 | `MAX_AUTO_REWORK` | `3` | 미승인 PR 의 자동 리뷰 반영(rework) 최대 반복 횟수(run-review.sh). 미승인 리뷰가 이 수 이상 쌓이면 자동 반영·리뷰를 멈추고 사람 확인 요청(리뷰 스택 상한) |
| Atlassian cloudId | `JIRA_CLOUD_ID` (설정 `jiraCloudId`, 없으면 `jiraSite`) | (사이트 호스트명) | plan/build/rework/review 프롬프트에 "cloudId 는 이것이니 `getAccessibleAtlassianResources` 로 다시 찾지 말라"로 주입. 세션마다 반복되던 cloudId 탐색 왕복 제거(사이트 호스트명이 cloudId 자리에 그대로 동작, UUID 를 설정하면 그것이 우선) |
| 전체 리뷰 강제 | `REVIEW_FULL` | (없음) | `1` 이면 증분 재리뷰를 끄고 **항상 전체 diff·전체 코멘트**를 읽는다(run-review.sh). 기본은 직전 리뷰 이후만 읽는 증분 모드 |
| 승인까지 루프 상한 | `REVIEW_LOOP_MAX` (설정 `reviewLoopMax`) | `5` | 대시보드 '🔁 승인까지 루프'(run-review-loop.sh)의 최대 반복 회차. 초과 시 사람 확인 요청 후 종료(요청 body `max` 로 1~20 범위 재정의 가능). build 후 자동 연결(`REVIEW_LOOP_AFTER`)에도 같은 값이 쓰인다 |
| build 후 승인 루프 연속 | `REVIEW_LOOP_AFTER` | (없음) | `1` 이면 build 성공 후 생성된 PR 마다 승인까지 리뷰 루프를 이어서 실행(run-jira-agent.sh). 대시보드 build 그룹의 **`🔁 승인까지`** 체크박스가 주입하며, 락을 놓은 뒤 순차 실행한다 |
| 승인 알림 CI 대기(분) | `REVIEW_APPROVE_CI_WAIT_MIN` | `40` | 리뷰 승인 알림을 보내기 전에 CI 가 확정될 때까지 기다릴 최대 시간([4.3f](#43f-리뷰-승인-알림의-ci-게이트-lib-notifysh)). `0` 이면 기다리지 않고 그 순간 상태로 판정한다(미확정이면 병합 버튼 없이 알림) |
| 승인 알림 CI 폴링(초) | `REVIEW_APPROVE_CI_POLL_SEC` | `30` | 위 대기의 폴링 간격 |
| 재리뷰 전 CI 대기(분) | `REVIEW_LOOP_CI_WAIT_MIN` (설정 `reviewLoopCiWaitMin`) | `40` | 승인 루프가 재리뷰 직전에 현재 HEAD 의 CI 확정을 기다릴 최대 시간([4.3c](#43c-run-review-loopsh-승인까지-반복-루프--대시보드-승인까지-루프)). 판정은 리뷰 프롬프트에 들어간다. `0` 이면 기다리지 않음. 프로젝트 설정은 0~180 으로 clamp 되어 대시보드·에픽·스케줄 경로 env 에 들어가고, 미설정이면 기본값. CI 가 오래 걸리는 repo(예: physicalai 의 `dataset-service` pytest 33~43분)는 늘려 둔다 |
| 재리뷰 전 CI 폴링(초) | `REVIEW_LOOP_CI_POLL_SEC` | `30` | 위 대기의 폴링 간격 |
| 루프 1회차 리뷰부터 | `REVIEW_FIRST` | (없음) | `1` 이면 승인 루프 1회차의 반영을 건너뛰고 리뷰부터 시작(run-review-loop.sh). 반영할 의견이 없는 **새 PR** 용으로, `REVIEW_LOOP_AFTER` 경로에서 자동 주입된다 |
| 에픽 대상 repo | `EPIC_REPOS` | **(필수)** | 에픽 연속 개발에서 작업할 repo 이름(쉼표 구분). 대시보드 '에픽 연속 개발' 패널의 repo 체크박스가 주입하며, 각 하위 카드에 `repo_<name>` 라벨로 부여된다. **비어 있으면 전체로 넓히지 않고 종료**한다(예전엔 '전체'로 해석했으나, 상태 파일이 낡아 비었을 때 재개가 조용히 전 repo 로 번지는 사고가 있었다) |
| 에픽 키 | `EPIC_KEY` | (없음) | 상위 에픽 키. `run-jira-agent.sh` 가 `EPIC_CTX` 로 plan/build 프롬프트에 붙여 하위 태스크가 에픽 설계 방향을 따르게 한다(러너가 주입) |
| 에픽 제목 | `EPIC_SUMMARY` | (없음) | 위 컨텍스트에 함께 표시할 에픽 제목(러너가 주입) |
| 에픽 설계안 파일 | `EPIC_DESIGN_FILE` | `<CLONE_BASE>/.state/<EPIC>.epic-design.md` | 에픽 본문(설계안). 프롬프트가 "작업 전 `Read` 로 먼저 읽어라"고 지시한다(러너가 저장·주입) |
| 자동 병합 | `EPIC_AUTO_MERGE` (옵션 파일 `autoMerge`) | (꺼짐) | `1` 이면 `await-merge` 에서 조건 충족 시 자동 병합. 대시보드 '에픽 연속 개발' 패널의 체크박스가 설정하며 실행 중에도 변경 가능 |
| 자동 병합 대기(분) | `EPIC_AUTO_MERGE_AFTER_MIN` (옵션 파일 `autoMergeAfterMin`) | `60` | 병합 대기 진입 후 이 시간이 지나고 열린 PR 이 전부 **리뷰 승인 + CI 초록**이면 자동 병합(1~1440) |
| 자동 충돌 해소 | `EPIC_AUTO_RESOLVE_CONFLICT` (옵션 파일 `autoResolveConflict`) | (꺼짐) | `1` 이면 `await-merge` 에서 base 충돌 PR 을 대기 시간 뒤 `rebase 해소 → 재푸시 → 승인 무효화 → 재리뷰` 로 되살린다. 패널 체크박스가 설정하며 실행 중에도 변경 가능 |
| 자동 충돌 해소 대기(분) | `EPIC_CONFLICT_AFTER_MIN` (옵션 파일 `conflictAfterMin`) | `15` | **충돌을 처음 감지한 시점**부터 이 시간이 지나면 자동 해소(1~1440). 사람이 먼저 해소하면 카운트는 사라진다 |
| CI 수정 반복 상한 | `EPIC_CI_LOOP_MAX` (설정 `ciLoopMax`) | `5` | `ci` 단계에서 'CI 수정 → 재리뷰 → 재판정' 을 반복하는 최대 회차(1~20). 소진하면 `needs-human` 으로 중단(자동 재시도 안 함) |
| CI 폴링(초) | `EPIC_CI_POLL` | `30` | `ci` 단계에서 CI 완료 여부를 확인하는 주기 |
| CI 완료 대기 한도(분) | `EPIC_CI_WAIT_MAX_MIN` | `40` | 이 시간 안에 CI 가 끝나지 않으면 그 카드만 15분 대기 후 같은 단계부터 다시 확인(에픽은 계속) |
| 사람 작업 대기 재확인(분) | `EPIC_PARK_HUMAN_RECHECK_MIN` | `60` | `NEEDS_HUMAN` 으로 대기한 카드를 카드 활동이 없어도 다시 시도하는 주기(30~1440) |
| 대기 재시도 상한 | `EPIC_PARK_MAX` | `8` | 같은 카드를 대기에서 다시 띄우는 최대 횟수. 넘으면 실패로 멈춤 |
| GitHub 일시 오류 재시도 간격(초) | `EPIC_GH_RETRY_DELAYS` | `20,60` | 러너의 PR·CI·승인 조회와 승인 무효화(PATCH)가 GitHub 일시 장애(빈 응답 `unexpected end of JSON input`·5xx·GraphQL `Something went wrong`·연결 끊김)로 실패하면 이 간격으로 다시 보낸다(`lib.isTransientGhError`). 권한·404·검증 실패는 바로 실패. 다 써도 실패하면 종전대로 중단 |
| 자동 재시도 | (옵션 파일 `autoRetry`) | (꺼짐) | 중단 사유가 사용량 한도·일시적 오류면 백엔드가 자동으로 재개(60초 주기 감시). 대시보드 패널 체크박스로 설정 |
| 자동 재시도 상한 | (옵션 파일 `autoRetryMax`) | `5` | 같은 지점에서 반복 실패할 때의 최대 재시도 횟수(1~20). 진행 지점이 바뀌면 리셋 |
| 결정 대기 자동 결정 | (옵션 파일 `autoDecide`) | (꺼짐) | 에이전트가 선택지를 내고 멈춘 카드를, 아무도 고르지 않은 채 대기 시간이 지나면 권장안(`DECISION_DEFAULT`)으로 정한다. 대시보드 백엔드가 60초마다 `.state/*.decision.json` 을 보고 처리한다(`autoDecidePending`). 권장안이 없으면 하지 않으며, 한 선택지는 한 번만 시도한다(`autoTriedAt`) |
| 결정 대기 시간 | (옵션 파일 `autoDecideAfterMin`) | `60` | 중단 알림(선택지 파일 기록) 시각부터 센 분(5~1440) |
| 병합 대기 폴링(초) | `EPIC_MERGE_POLL` | `60` | 에픽 연속 개발의 `await-merge` 단계에서 병합 여부를 확인하는 주기 |
| 상위 카드 표시 이름 | `EPIC_LABEL` | `에픽` | 프로젝트가 에픽 계층을 부르는 이름(에픽 · 워크스트림 …). 대시보드가 이슈 타입 메타에서 뽑아 주입하며, 러너의 로그·Slack·자동 채택 코멘트 문구에만 쓰인다(동작에는 영향 없음) |
| 에픽 추가 동시 실행 | `EPIC_PARALLEL_EXTRA` (옵션 파일 `parallelExtra`) | `0` | 선행(`is blocked by`)이 없는 하위 카드를 **1 + 이 값** 건까지 함께 진행(0~4, 0 이면 순차). 병합 대기 카드도 슬롯을 차지한다. 패널의 '추가 동시 실행' 입력이 설정하며 실행 중 변경은 다음 슬롯 채우기부터 반영 |
| 에픽 재개 지점 | `EPIC_RESUME_POINTS` (예전: `EPIC_RESUME_STEP`·`EPIC_RESUME_KEY`) | (없음) | 대시보드 [이어서 진행]/[건너뛰기] 가 주입하는 카드별 재개 단계 JSON `[{key, step}]`. 예전 두 변수도 러너가 계속 읽는다 |
| 프로젝트 활성 | (설정 `enabled`) | `true`(미설정) | `false` 면 그 프로젝트는 **비활성** — 주기 루프(`run-cycle.js`)·외부 병합 동기화·에픽 자동 재시도·Sentry 감시·'활성 작업' 취합에서 빠지고, 카드 실행·충돌 해소·승인 루프·에픽 시작/재개·Sentry 즉시 실행 API 는 이유와 함께 거부한다. 설정·자격증명·기록은 그대로 남아 다시 켜면 이어서 쓴다. 대시보드 프로젝트 설정의 '프로젝트 활성' 체크박스 |
| Sentry 자동 처리 | (설정 `sentry.enabled`) | (꺼짐) | 켜면 대시보드가 `run-sentry-loop.js` 를 주기 실행([4.3e](#43e-run-sentry-loopjs-sentry-에러-자동-처리)). `sentryToken`·`org`·`projects` 가 모두 있어야 동작 |
| Sentry 주소 | (설정 `sentry.baseUrl`) | `https://sentry.io` | self-hosted 면 그 서버 주소 |
| Sentry org | (설정 `sentry.org`) | **(필수)** | Sentry 조직 slug |
| Sentry 프로젝트 → repo | (설정 `sentry.projects`) | **(필수)** | `[{slug, repo}]` — Sentry 프로젝트 slug 와 처리할 repo 이름(프로젝트 `repos` 의 name) |
| 감시 환경 | (설정 `sentry.environments`) | `["dev","qa","prod"]` | Sentry environment 이름. 전부 자동 처리·자동 병합 |
| 카드 기준 | (설정 `sentry.minEvents` · `windowHours` · `fatalImmediate`) | `5` · `24` · `true` | 기간 내 발생 수 기준, fatal 은 즉시 |
| 확인 주기(분) | (설정 `sentry.intervalMinutes`) | `10` | 1~1440 |
| 1회 최대 카드 | (설정 `sentry.maxCardsPerRun`) | `5` | 1~50 |
| 보안 의심 패턴 | (설정 `sentry.securityPatterns`) | `[]` | 제목·culprit·메시지 각각에 거는 정규식(대소문자 무시). 맞는 이슈는 **카드를 만들지 않고** `🚨 보안 사건 의심` 을 두 웹훅에 1회 알린다(침입 흔적 같은 에러를 자동 '수정' 하지 않도록) |
| 무시 패턴 | (설정 `sentry.ignorePatterns`) | `[]` | 보안 의심 패턴과 같은 방식의 정규식. 맞는 이슈는 카드도 알림도 없이 건너뛴다(중계기 시험 이벤트 등). ekyb 는 기준을 1회(`minEvents: 1`)로 낮춰 쓰므로 시험 이벤트를 여기서 거른다 |
| 자동 병합 대기(분) | (설정 `sentry.autoMergeAfterMin`) | `5` | Sentry 에픽 연속 개발을 시작할 때 넘기는 `autoMergeAfterMin` |
| 병합 뒤 추적 기간(일) | (설정 `sentry.trackDays`) | `14` | 1~90. 병합 뒤 배포·해결·재발을 지켜보는 기간. 해결 확인 기준 기간은 `windowHours` |
| 에픽 제목 | (설정 `sentry.epicSummary`) | `Sentry 작동 업무 처리` | 이 제목의 미완료 에픽을 쓰고, 없으면 만든다 |
| 접근 정보 폴더 | (설정 `sentry.accessDir`) | `<workDir>/env-access` | `<프로젝트>-<env>.md` (gitignore, 600). 없거나 빈 파일이면 그 환경은 Sentry 정보만으로 처리 |
| Sentry 토큰 | (자격증명 `sentryToken`) | (없음) | `project:read` · `event:read` · `event:write`(코멘트) |
| Sentry 채널 웹훅 | (자격증명 `sentrySlackWebhookUrl`) | (없음) | 처리 시작·병합 완료·중단 알림을 `slackWebhookUrl` 과 함께 보낼 곳. Sentry 의 Slack 앱 연동은 웹훅 URL 이 없으므로 그 채널에 Incoming Webhook 을 따로 만든다 |
| Sentry 조회만 | `SENTRY_DRY_RUN` | (없음) | `1` 이면 카드·알림·에픽 시작 없이 조회만 |
| 동시 처리 상한 | `MAX_PARALLEL` | `5` | 한 주기에 동시에 처리하는 카드 수 |
| 대시보드 주소 | `DASHBOARD_URL` | (대시보드가 주입) | 루프가 REST 탐지(`/api/detect`)를 호출할 백엔드 주소. 비면 claude 탐지 사용 |
| 라이브 리로드 끄기 | `DASHBOARD_NO_LIVERELOAD` | (없음) | `1` 이면 대시보드 라이브 리로드 비활성화 |
| 대시보드 수신 주소 | `HOST` | (없음=모든 주소) | `127.0.0.1` 이면 이 PC 에서만 접속. 비우면 사내망에서도 접속된다 |
| 콘솔 파일 브리지 | `CONSOLE_BRIDGE` · `CONSOLE_BRIDGE_DIR` | 켬 · `~/autopilot-bridge` | `0` 이면 끈다. 폴더 아래 `inbox` · `outbox` · `done` 을 서버 시작 때 만든다. 규격은 [7.6](#76-오토파일럿-콘솔--대화로-제어-에이전트-앱-연동) |
| 콘솔 토큰 | `CONSOLE_TOKEN` · `CONSOLE_TOKEN_FILE` | 토큰 파일 `~/.autopilot-console-token` | `CONSOLE_TOKEN` 이 우선, 없으면 토큰 파일(권한 600)을 서버 시작 때 읽는다. 토큰이 있으면 `/console`·`/api/console/*` 에 토큰 필요(`Authorization: Bearer` 또는 `?token=`, 없거나 틀리면 401). 단 **이 PC 에서 프록시 없이 바로 연 요청**(루프백 주소 · Host 가 localhost/127.0.0.1 · `X-Forwarded-*`/`Tailscale-*` 헤더 없음)은 토큰 없이 통과해 로컬 콘솔 화면이 그대로 열린다. **프록시를 거친 요청**(tailscale serve 등)은 경로와 관계없이 모든 API·화면에 토큰이 있어야 하고, 토큰이 설정되지 않았으면 전부 401. 토큰 파일을 바꾸면 대시보드를 다시 시작해야 반영 |
| 콘솔 범용 엔진 명령 | `CONSOLE_COMMAND` | (없음) | `command` 엔진으로 쓸 CLI. `{prompt}` 가 있으면 그 자리에, 없으면 표준입력으로 넘긴다(예: `codex exec {prompt}`) |
| 콘솔 모델 | `CONSOLE_MODEL` | (없음=claude 기본) | 콘솔 `claude` 엔진에 넘길 `--model` |
| 콘솔 기본 이름 | `CONSOLE_DEFAULT_NAME` | `muse` | 이름 없이 온 콘솔 요청이 모이는 이름 갈래 |
| 콘솔 병행 실행 | `CONSOLE_PARALLEL` | 켬 | `0` 이면 실행 중인 대화에 온 명령을 409 로 거절한다(예전 동작). 켜 두면 세션을 갈라 바로 병행 실행 |
| 콘솔 자동 보관 | `CONSOLE_AUTO_ARCHIVE_HOURS` | `6` | (예전 방식) 이름 없는 대화만 해당. 이름 기록은 보관하지 않는다 |
| 콘솔 대화 보관 기간 | `CONSOLE_RETENTION_DAYS` | `7` | 보관된 콘솔 대화를 마지막 활동 후 이 일수가 지나면 하루 정리에서 지운다. `0`=끔 |
| 콘솔 claude 실행 파일 | `CONSOLE_CLAUDE_BIN` | `claude` | 콘솔 `claude` 엔진의 실행 파일 경로 |
| Anthropic 키 | `ANTHROPIC_API_KEY` | (없음) | 엔진=claude 인증(자격증명 `anthropicApiKey`) |
| OpenAI 키 | `OPENAI_API_KEY` | (없음) | 엔진=codex 인증(자격증명 `openaiApiKey`) |
| Gemini 키 | `GEMINI_API_KEY` | (없음) | 엔진=gemini 인증(자격증명 `geminiApiKey`) |
| GitHub 토큰 | `GH_TOKEN`/`GITHUB_TOKEN` | (없음) | clone/push/PR 인증 |

값 우선순위: **환경변수/`config.json` → 코드 기본값**. 비워두면 기본값 또는 로컬 CLI 인증으로 폴백됩니다.

---

## 6. 빠른 시작

### 사전 준비

- **Claude Code CLI** 설치 + 로그인, Atlassian MCP 연결:
  claude.ai 커넥터 목록의 Atlassian(v2) 추가, 또는 `claude mcp add --transport http atlassian https://mcp.atlassian.com/v2/mcp` 후 `/mcp` 인증.
  v1(`…/v1/mcp`·`…/v1/sse`)은 폐기 예정이다. v2 커넥터는 도구 이름이 `mcp__claude_ai_Atlassian_MCP__*` 이고 일부 도구도 바뀌었다(코멘트 `addOrEditJiraIssueComment`)
- **GitHub CLI**: `brew install gh && gh auth login` (clone/push/PR)
- **Node.js ≥ 18** (대시보드)

### 대시보드 실행

```bash
cd dashboard
npm install
npm start          # http://localhost:4317
# 개발 모드(핫리로드): 한 명령으로 백엔드 자동 재시작 + 프론트 라이브 리로드
npm run dev        # nodemon 이 server.js(백엔드)만 감시·재시작, 프론트는 내장 SSE 로 처리
```

> 이 대시보드는 **단일 프로세스**입니다(Express 가 `public/` 정적 서빙). 별도 프론트 서버가 없으므로
> `npm run dev` **한 명령**이면 충분합니다 — 백엔드(server.js) 변경 시 nodemon 이 서버를 재시작하고,
> 프론트(`public/`) 변경 시 내장 SSE 라이브 리로드가 브라우저를 새로고침합니다.
> `npm start` 는 프론트 라이브 리로드만 되고 백엔드 자동 재시작은 없습니다.

브라우저에서: ① 자격증명 입력 → ② 프로젝트 설정(대상 repo·Jira·담당자 등) 저장 →
③ 프로젝트 설정의 환경 변수(.env) 지정/입력 → ④ 루프 시작 → ⑤ 카드 상태·로그 모니터링.

---

## 7. 사용법

### 7.1 대시보드로 운용 (권장)

1. **자격증명** 섹션에서 Anthropic/GitHub/Atlassian 입력 후 저장.
2. **프로젝트 설정**에서 대상 repo·Jira 사이트·프로젝트 키·담당자·주기 등 확인/저장.
3. **work.env**를 불러와 필요한 시크릿 입력 후 저장.
4. **루프 제어**에서 plan·build 시작.
5. **카드 상태/로그**로 진행 모니터링.
6. 카드에 plan 질문이 달리면 Jira에서 답변 → 다음 build 주기에 자동 진행.

### 7.2 CLI로 운용

```bash
# 환경변수로 대상 지정
export REPO_URL="https://github.com/Org/repo.git"
export BASE_BRANCH="main"
export PROJECT_KEY="PROJ"
export ASSIGNEE_EMAIL="you@company.com"
export ASSIGNEE_NAME="Your Name"

# 단발 처리
./run-jira-agent.sh PROJ-123 plan
#   ...카드에서 질문에 답변...
./run-jira-agent.sh PROJ-123 build

# 루프로 상시 운용
nohup ./loop-plan.sh  > /dev/null 2>&1 &
nohup ./loop-build.sh > /dev/null 2>&1 &
tail -f loop-plan.log loop-build.log
```

### 7.3 새 카드를 자동화 대상으로 만들기

카드가 다음을 만족하면 plan 루프가 잡습니다.
- 담당자 = 설정한 담당자(본인)
- 트리거 충족: label 모드(기본)면 `claude-work` 라벨, text 모드(레거시)면 설명에 트리거 텍스트 포함
- 상태가 `DEV COMPLETED`가 아님
- `claude-planned` 라벨 없음

권장 방식: 카드 본문에 작업 spec을 명확히 적고 **`claude-work` 라벨을 붙이면** 됩니다.
(텍스트 검색은 토큰화로 오탐이 생길 수 있어 라벨 트리거가 기본입니다. 레거시 동작이 필요하면 `TRIGGER_MODE=text`.)

대시보드의 **"Jira 카드 등록"** 섹션을 쓰면 카드 생성과 동시에 트리거 라벨 추가·본인 할당을 한 번에 할 수 있습니다(상위 에픽/부모 카드도 지정 가능). 둘 다 켜면 생성 즉시 plan 루프 탐지 대상이 됩니다.

### 7.4 운영(영속성·상태 일관성·자동 재시작)

- **pidfile**: 루프를 시작하면 백엔드가 pid 를 `loop-<type>.pid` 에 기록합니다. 상태 조회(`/api/loops/status`)와 중지는 이 pidfile 을 단일 진실로 사용하므로, **백엔드를 재시작해도** 이미 떠 있는 루프를 정확히 인식하고(시작 로그에 "복구: …" 표시), 중지 버튼으로 프로세스 그룹째 종료할 수 있습니다. 크래시 등으로 죽은 경우 stale pidfile 은 자동 정리되어 "중지됨"으로 표시됩니다.
- **루프는 detached**: `npm start`(백엔드)를 종료해도 루프는 독립 프로세스 그룹이라 계속 돕니다. 깔끔히 멈추려면 대시보드 중지를 쓰거나 `pkill -f loop-plan.sh; pkill -f loop-build.sh`.
- **재부팅 후 자동 재시작**: 백엔드를 프로세스 매니저에 등록하면 됩니다.
  - **pm2**: `cd dashboard && pm2 start server.js --name jira-agent-dashboard && pm2 save && pm2 startup`
  - **launchd(macOS)**: `~/Library/LaunchAgents/com.jira-claude.dashboard.plist` 에 `ProgramArguments`로 `node <repo>/dashboard/server.js`, `RunAtLoad=true`, `KeepAlive=true` 를 지정하고 `launchctl load` 합니다.
  - 백엔드가 다시 뜨면 pidfile 로 루프 상태를 복구하므로, 대시보드 상태가 실제 프로세스와 항상 일치합니다.
- **오래된 작업 정리(보관 기간)**: 서버가 뜬 2분 뒤 한 번, 이후 하루 한 번 `runRetention` 이 돈다(대시보드 설정의 「오래된 작업 정리」 [미리보기]·[지금 정리] 로도 실행). 판단은 `lib.retentionPlan` 이 한다.
  - **카드의 마지막 활동** = 그 카드의 `.state` 파일·clone 폴더 수정 시각과 `history.jsonl` 기록 중 가장 최근.
  - **clone 사본**: 완료 기록(`merge:merged`·`epic:task-done`·`build:already-done`)이 있고 `cloneRetentionDays`(기본 7) 지나면 삭제, 완료 기록이 없으면 `retentionDays`(기본 30) 지나면 삭제. 지우기 직전에 `<KEY>.lock` 을 다시 확인한다.
  - **`.state` 기록**: `retentionDays` 지난 카드의 plan·build·review 출력, `.images`·`.docs`, rebase 로그, pr-body 등을 지우고 **`<KEY>.summary.md`·`<KEY>.epic.json` 만 남긴다.** `history.jsonl` 은 건드리지 않는다(카드당 한 줄씩 남는 최소 기록).
  - **로그**: `loop-*.log` 에서 `retentionDays` 보다 오래된 `[YYYY-MM-DD HH:MM:SS]` 줄과 거기 딸린 줄을 잘라낸다. 루프가 `>>` 로 붙여 쓰는 중이라 파일을 바꿔치기하지 않고 같은 파일에 다시 쓴 뒤 truncate 한다.
  - **로그 파일**: `agent-logs/*.log`(카드별 plan·build·review 실행 로그)와 `dashboard/server-*.log`(서버 재시작마다 생기는 로그) 가운데 마지막 수정이 `retentionDays` 보다 오래된 파일을 지운다. 지금 처리 중인 카드(락·결정 대기·끝나지 않은 에픽의 태스크)의 `agent-logs` 는 남긴다.
  - **콘솔 대화**: 보관된 대화 가운데 마지막 활동 후 `CONSOLE_RETENTION_DAYS`(기본 7) 지난 것을 `repos/.state/console/` 에서 지운다. 보관되지 않은 대화는 지우지 않는다.
  - **임시 폴더(`$TMPDIR`)**: 설정 `tmpCleanPrefixes` 로 시작하고 `tmpRetentionHours`(기본 24)보다 오래된 항목을 지운다(`lib.tmpCleanPlan`). 지우기 전에 `ps` 명령줄을 읽어 **지금 돌고 있는 프로세스가 경로를 쓰는 항목은 남긴다**(`lib.tmpHeldNames` — 검사용 PostgreSQL `-D <tmp>/aml-pgtest-…` 등). `ps` 를 못 읽으면 아무것도 지우지 않는다. 하루 정리에 포함되고, 테스트 잔여물은 하루 수십 GB 씩 쌓일 수 있어 **6시간마다 따로** 한 번 더 돈다(로그만, Slack 없음). 확보량은 지우기 전후 디스크 여유 공간 차이로 잰다.
  - **건너뛰는 카드**: 락(`.lock`·`.review.lock`·`.reviewloop.lock`·`.epic.lock`)이나 `.decision.json` 이 있는 카드, 끝나지 않은(done·stopped 가 아닌) 에픽과 그 태스크·워커. 끝나지 않은 에픽 자체의 `epic-design.md`·`epic.opts.json` 도 남긴다.
  - **Docker 자원**(`lib-docker.js`): 이름 · compose 프로젝트 라벨 · 이미지 태그에 **카드 키**(`ekyb-1305` · `ekyb_1305` · `ekyb1305`, 프로젝트 설정 `dockerNameAliases` 의 별칭 접두사 — 예 `pai-pg` → `pai-pg-636`)가 든 컨테이너 · 볼륨 · 이미지만 대상이다. 카드 키가 없는 로컬 개발 스택(`aml-control-local` · `kyb-postgres` · `kyb-api_postgres_data`)과 기본 이미지(`postgres` · `wiremock` …)는 걸리지 않는다.
    - **카드 완료 즉시**: clone 을 지우는 `removeCardClones` 끝에서 그 카드의 컨테이너(`docker rm -f -v`, 익명 볼륨 포함) → 이름 있는 볼륨 → 카드 태그 이미지를 지운다. 기다리지 않고 뒤에서 돌아 docker 가 느려도 완료 처리를 붙잡지 않는다(서버 로그 `[docker] <KEY> 정리: …`).
    - **하루 정리**(`lib-docker.sweepPlan`): 완료 기록이 있는 카드, 또는 마지막 기록 뒤 `cloneRetentionDays` 넘게 움직임이 없는 카드의 남은 자원. 뒤의 경우 **돌고 있는 컨테이너가 있으면 그 카드 것은 통째로 남긴다.** 위의 「건너뛰는 카드」도 그대로 적용된다. 이어서 `docker volume prune -f`(Docker 23+ 기본 = 익명 볼륨만), `docker image prune -f`(태그 없는 이미지), `docker builder prune -f --filter until=168h` 로 비운다. docker 가 없거나 응답하지 않으면 건너뛴다.
  - 정리한 것이 있으면 그 clone 베이스를 쓰는 프로젝트의 Slack 웹훅으로 한 줄(`🧹 오래된 작업 정리 — clone N개 · 기록 N개 · 로그 N개 잘라냄, 합계 …`)을 보낸다.
- **구버전 루프 자동 교체**: 루프 시작 시 `loop-<type>.ver` 에 `LOOP_VERSION` 을 기록한다. 백엔드가 시작될 때 실행 중인 루프의 버전 마커가 현재와 다르거나 없으면(=구버전 프로세스), 그 루프를 종료하고 신버전으로 자동 재시작한다. (코드 업데이트 후 옛 루프가 계속 도는 문제 방지)

---

### 7.5 Slack 알림 버튼으로 원격 조작

알림 메시지에 실행 버튼을 붙여, Slack 에서 바로 **병합·재개·재실행·충돌 해소**를 수행한다.

**왜 Socket Mode 인가** — 버튼 클릭을 받으려면 Slack 이 우리 서버로 POST 를 보내야 하는데,
이 대시보드는 로컬 전용이라 공개 URL 이 없다. Socket Mode 는 대시보드가 Slack 으로
**아웃바운드 WebSocket** 을 열어 이벤트를 받으므로 **포트 개방·터널링이 전혀 필요 없다**.
메시지 갱신은 클릭 payload 의 `response_url` 로 하므로 봇 토큰도 필요 없다.

**준비**(Slack 앱 설정 1회)
1. Socket Mode 켜기 → App-Level Token 발급(scope `connections:write`, `xapp-` 로 시작)
2. Interactivity 켜기 (Socket Mode 면 Request URL 불필요)
3. 대시보드 → 자격증명에 **App-Level Token** 과 **실행 허용 사용자**(Slack 멤버 ID) 저장 후 **대시보드 재시작**

**버튼이 붙는 알림과 동작**

| 알림 | 버튼 | 호출되는 API |
|------|------|--------------|
| `✅ 리뷰 승인 완료 · CI 통과` / `✅ PR 리뷰 승인 · CI 통과` (**CI 확정 후 발송** — [4.3f](#43f-리뷰-승인-알림의-ci-게이트-lib-notifysh)) | `🔀 병합` · `🔗 PR 열기` | `POST /api/cards/:key/merge` |
| `⏸ 상한 도달·진전 없음 — 사람 확인 필요` | `🔁 재리뷰 루프` · `🔀 병합` · `🔗 PR` | `POST /api/cards/:key/review-loop` |
| `⏸ 에픽 중단(paused)` — 멈춘 카드가 여럿일 때 | `▶️ 이어서 진행` · `⏭ 건너뛰기` · `⏹ 중지` | `POST /api/epics/:key/run/resume{,skip}` · `/run/stop` |
| `⏸ [에픽] 카드 · 단계 에서 중단` — 카드마다 1건(다른 카드가 도는 중이든, 에픽이 멈췄든) | (선택지가 있으면) `a) …` · `b) …` + `🔁 이 카드 다시 시도` · `⏭ 이 카드 다음 단계로` · `🔗 PR 열기` · `🔗 Jira 열기` · `⏹ 중지` | `POST /api/cards/:key/decide` · `POST /api/epics/:epic/run/card{,skip}` |
| `⏳ PR 병합 대기 중` | `🔀 병합` · `⏹ 중지` | `POST /api/cards/:key/merge` |
| `❌ 카드 처리 실패` | `🔁 다시 실행` | `POST /api/cards/:key/run` |
| `⚠️ base 충돌로 병합할 수 없습니다` | `⚠️ 충돌 해소·재푸시` · `🔗 PR 열기` · `⏹ 중지` | `POST /api/cards/:key/resolve-conflict` |

**카드 중단 알림(원인 요약 · 선택지)** — 단계 사유(`리뷰 승인이 남았습니다` 등)는 증상일 뿐이라, 러너(`failureNotice`)가
이번 실행의 에이전트 출력에서 원인을 뽑아 `*원인 요약*` 으로 붙인다(`lib.failureDigest`, 최대 5줄).
- 읽는 곳: 실패한 단계의 출력 끝부분(`lastError`)과 `.state/<KEY>.reviewloop.rework.out`·`.state/<KEY>.build.out`(이번 실행에서 그 카드를 띄운 뒤에 쓰인 것만). 리뷰 루프는 끝날 때 rework 출력을 지우므로, 실제로는 마지막 엔진 출력인 `build.out` 에서 읽힌다.
  리뷰 승인 루프는 반영에 실패해도 0 으로 끝나 build 가 '성공'하므로, 진짜 원인은 rework 출력에만 남는다(AML-210).
- 뽑는 것: `REWORK_FAILED:` 사유, `**다음에 할 일:**`, `**반영하지 못한 이유**`·`**남은 문제**` 아래 항목.
- **선택지**: rework 에이전트가 담당자의 결정이 필요해 멈출 때는 실패 마커 앞에 `DECISION: <질문>` 과
  `DECISION_OPTION a: <선택지>`(2~4개)를 낸다(`run-jira-agent.sh` 종료 규칙, `lib.parseDecision`). 알림에 선택지마다 버튼이 붙고,
  선택지는 `.state/<KEY>.decision.json` 에 남는다(버튼 value 에는 선택지 id 만). 누르면 `[결정 (b)] …` 코멘트(`lib.decisionComment`)를
  PR·Jira 에 남기고 그 카드를 다시 시도한다 — ci·approve 에서 다시 시도하면 미승인 PR 에 리뷰 루프가 한 번 다시 돈다.
  선택지에 사람이 할 일(후속 카드 만들기·범위 줄이기)이 들어 있으면 그 일은 담당자가 따로 한다.
- **권장안과 자동 결정**: 에이전트는 선택지와 함께 `DECISION_DEFAULT: <id> — <이유>` 로 **서비스 안정성 최우선**(운영 중단·데이터 손상·회귀 위험이 가장 작고
  되돌리기 쉬운 쪽) 권장안을 낸다. 알림에 `★`·`(권장)` 과 이유가 붙는다. 에픽 옵션 **결정 대기 시 자동 결정**이 켜져 있으면 알림에
  `⏱ N분 안에 고르지 않으면 권장안 b) 로 자동 결정` 이 적히고, 그 시간이 지나면 백엔드가 `[결정 (b) · 자동]` 코멘트를 남기고 그 카드를 다시 시도한 뒤
  Slack 으로 결과를 알린다(`lib.autoDecisionDue`·`applyDecision`). 그 전에 사람이 고르면 선택지 파일이 지워져 자동 결정은 일어나지 않는다.
- **카드 한 장 다시 시도**: 다른 카드가 도는 중이면 요청을 `.state/<EPIC>.epic.card.json` 으로 러너에 넘기고, 러너가 다음 폴링(최대 1분)에서
  그 카드를 멈춘 단계(건너뛰기면 다음 단계)부터 다시 띄운다(`lib.runEpicSlots` 의 `takeRetries`). 실패 목록에서 빠지므로 남은 실패가 없으면
  새 카드도 다시 시작한다. 에픽이 이미 멈춰 있으면 그 카드만 지정 단계로 바꿔 재개한다.
- 진행 중에 보낸 카드 알림은 에픽이 멈출 때 다시 보내지 않는다. 멈춘 카드가 여럿이면 에픽 전체 버튼(`이어서 진행` 등) 알림을 한 건 더 보낸다.
- 버튼은 한 줄 5개씩, 한 알림에 최대 10개까지 붙는다. 버튼 글자는 75자에서 자른다.

**안전장치**
- **허용 사용자 화이트리스트**: `slackAllowUsers` 에 없는 사람이 누르면 실행되지 않고 거부 안내만 뜬다.
  **비워두면 전원 거부**가 기본값이다 — 채널의 누구나 병합하는 상황을 막는다.
- **CI 게이트 유지**: 버튼은 대시보드 라우트를 그대로 호출하므로, CI 실패·진행 중 PR 은
  화면에서 누를 때와 똑같이 병합되지 않는다([4.4](#44-대시보드-백엔드) 병합 참고).
- **중복 클릭 방지**: 성공하면 원본 메시지를 결과로 교체해 버튼이 사라진다. 선택지 버튼은 성공하면 원본 자리에 **결정 요약**만 남긴다 — `🗳 [KEY] 결정 (b) — <선택지> · <누른 사람>` 과 질문·결정 코멘트를 남긴 곳·다음 진행(다시 시도 결과)(`decisionSummary`). 원인 요약·선택지 목록은 PR·Jira 결정 코멘트에 남아 있다.
- **실패는 버튼을 남긴다**: 실패는 되돌릴 게 없으므로 버튼을 그대로 두고 사유만 한 줄(`context` 블록) 덧붙여 Slack 에서 바로 재시도할 수 있다. 재시도해도 그 줄은 갈아끼워져 쌓이지 않는다(`block_id: jaa-note`).
- **실패 사유 표시**: 병합 라우트는 CI 게이트 사유를 `message` 가 아니라 `errors` 배열로 주므로 양쪽을 모두 읽어 보여준다.
- **payload 검증**: 버튼 `value` 는 화이트리스트에 있는 동작 id 와 이슈 키 형식(`ABC-123`)만 통과한다.

**끄려면** App-Level Token 을 비우면 된다 — 알림은 그대로 오고 버튼만 동작하지 않는다.

### 7.6 오토파일럿 콘솔 — 대화로 제어, 에이전트 앱 연동

대시보드 상단 **[콘솔]** 또는 `http://<이 PC>:4317/console` 에서 오토파일럿에게 말로 지시한다(예: "EKYB 에픽 진행 상황 알려줘", "PHYS-692 다시 시도해"). 서버가 loop-work 폴더에서 엔진(기본 `claude -p`)을 띄우고, 엔진은 대시보드 API·Atlassian MCP·`gh` 로 일한 뒤 답을 돌려준다. 엔진이 따르는 규칙은 `dashboard/console-guide.md`(매 실행에 시스템 프롬프트로 붙음) — 실행 중인 서버·러너를 함부로 끄지 않기, 되돌리기 어려운 일은 분명히 요청됐을 때만 등.

**구조 — 위아래로 열려 있다** (`dashboard/console.js` · `console-routes.js`)

```
[클라이언트] 사람 · 화면 조작형 에이전트(Muse 등) · HTTP 를 부르는 에이전트
      │  화면 규격(/console 요소 ID)  또는  HTTP 규격(/api/console/*)   ← GET /api/console/manifest 가 둘 다 알려 줌
[콘솔 허브] 이름 갈래·요청 관리, 기록 저장(repos/.state/console/<대화ID>.json, name 필드), 대화가 실행 중이면 세션을 갈라 병행 실행
      │  레포 참조 클론(repos/.ref/<레포>) → claude --add-dir
      │  어댑터 규격: available() · command({text,sessionId,guide}) · parse(line)
[엔진] claude(--resume 으로 대화 이어 감) · command(범용 CLI, CONSOLE_COMMAND)
```

- **대화 이어 가기**: claude 는 첫 실행의 세션 ID 를 기억해 다음 요청에 `--resume` 한다. 이어 갈 수단이 없는 엔진(`command`)에는 최근 5개 문답을 프롬프트 앞에 붙인다.
- **긴 작업 뒤에 줄 서지 않음(병행 실행, 2026-12-23)**: 같은 이름(또는 대화 ID)의 요청이 아직 실행 중일 때 새 명령이 오면 409 로 거절하거나 줄 세우지 않는다. 본 대화의 세션을 `claude --resume <본 세션> --fork-session` 으로 갈라 일회용 병행 대화(`forkOf`)에서 바로 돌린다. 갈래는 앞 대화를 기억하지만, 그 갈래의 문답은 본 세션에 합쳐지지 않는다. 이름 기록(`names/:name`)에는 둘 다 시간순으로 보인다. 다음 명령은 본 대화가 비어 있으면 본 대화로 가고(이름의 최근 대화를 고를 때 갈래는 뺀다), 아직 바쁘면 새 갈래로 간다. 파일 브리지도 같은 경로라 inbox 에서 기다리지 않는다. 끄려면 `CONSOLE_PARALLEL=0`. 예전에는 콘솔 엔진이 `run_in_background` 감시로 Release·러너 완료를 기다리는 동안 턴이 끝나지 않았고, 그사이 온 조회가 1~6시간 막혔다(AML-893 → Release 대기).
- **긴 작업 규칙**(`console-guide.md`「긴 작업은 세션을 붙잡지 않는다」): 콘솔 엔진은 시작·등록까지만 하고 바로 답한다. 기다려야 하는 이어지는 일은 러너(카드 · `WAIT_UNTIL`/`WAIT_FOR` · Blocks 링크)로 넘기거나, `nohup` 으로 분리한 감시 작업(`repos/.state/console/jobs/<이름>.log`)으로 넘긴다. 엔진 안의 `run_in_background` · Monitor · `sleep` 반복 대기는 쓰지 않는다.
- **이름 갈래**: 콘솔 기록은 **이름** 단위로 묶는다. 화면 위쪽 「이름」 드롭다운에서 고르거나 「+ 새 이름」으로 만든다. 같은 이름으로 보내면 그 이름의 claude 세션을 `--resume` 으로 이어 써서 앞 대화를 기억한다. 이름 기록은 보관·자동 보관·삭제 대상이 아니며 계속 남는다. **비밀번호**: 이름 옆 「비밀번호」 칸 — 새 이름은 첫 요청 때 넣은 비밀번호로 잠긴다(**비밀번호 필수**). 그 뒤로는 이름과 비밀번호가 맞아야 그 이름의 기록·요청·답을 보고 이어 보낼 수 있다 — 이름 기록(`names/:name`) · 대화 상세 · 요청 조회 · 실시간 스트림 · 답 페이지 · 중단 · 대화 ID 로 보내기 모두 확인한다. 비밀번호를 확인하면 12시간짜리 열람 토큰(`view`, 메모리)을 돌려주고, 헤더 `X-Console-View` 나 `?v=`(스트림 · 답 페이지 링크용)로 쓸 수 있다. 다른 이름 목록에는 이름 · 요청 수만 보인다. 비밀번호는 scrypt 해시만 `repos/.state/console/names.json`(권한 600)에 둔다. 잠기지 않은 기존 이름은 비밀번호를 넣어 보내야 잠기고, 그전에는 기록을 볼 수 없다. `muse` 도 비밀번호가 필요하다(파일 브리지는 `password` 필드). 비밀번호를 잊으면 `names.json` 에서 그 이름 항목을 지우면 풀린다. 이름 없이 API·파일 브리지로 오는 요청은 기본 이름 `muse`(`CONSOLE_DEFAULT_NAME`)로 모인다 — Muse 는 이름 `muse` 갈래. 이름 없는 예전 대화는 서버가 불러올 때 `muse` 로 묶는다(2026-12-21, 99개).
- **레포 코드 참조**: 활성 프로젝트에 등록된 레포마다 기본 브랜치 최신 커밋만 받은 얕은 클론을 `repos/.ref/<레포>` 에 두고(서버 시작 30초 뒤, 이후 10분마다 `fetch --depth 1` + `reset`), 콘솔 claude 에 `--add-dir` 로 붙인다. 지시문에 레포·경로·기준 커밋과 「읽기 전용, 고칠 일은 카드로」를 붙인다(`dashboard/console-refs.js`). GitHub 토큰은 프로젝트 자격 증명을 git 자격 증명 도우미 환경 변수로만 넘긴다(원격 주소·인자에 남기지 않음). 카드 작업 폴더와 따로라 러너에 영향이 없다.
- Claude 로컬 세션 이어받기(드롭다운의 「Claude 로컬 세션」)는 화면에서 뺐다. API(`/api/console/sessions`, `session`)는 예전 방식으로 남아 있다.
- **새 엔진 붙이기**: `console.js` 에 `make<이름>Adapter()` 를 만들어 `console-routes.js` 의 `adapters` 에 넣는다. 단순 CLI 는 코드 없이 `CONSOLE_COMMAND="codex exec {prompt}"` 처럼 설정만으로 `command` 엔진이 된다.

**에이전트 앱 연동 규격**

- *화면 조작형*(Muse 처럼 브라우저를 보고 누르는 앱): `/console` 의 고정 요소만 쓰면 된다 — `#console-input`(명령 입력) → `#console-send`(보내기, 실행 중엔 눌리지 않음) → `#console-status` 의 `data-status` 가 `running` 이 아니게 되면 `#console-answer`(최종 답, 일반 텍스트)를 읽는다. 답은 빈 줄 기준 문단으로 나뉘어 있고, 길면 `#console-answer-text`(답 전체를 텍스트로 열기 → 읽기 전용 페이지 `/console/answer/<요청ID>`, 본문 `#answer-body` 에 문단 `<p>`)로 잘림 없이 읽는다. 40자 이하 짧은 답은 `#console-answer-summary` 에 「짧은 답 — 최종 답은 「…」 입니다」 문장으로도 보인다(한두 글자 노드는 화면 읽기 목록에서 빠지는 경우가 있음). 지금 열린 대화는 `#console-current`(제목 · 상태 · 대화 ID). 답 끝 `#console-done-mark` 에 「— 완료 · 요청 ID …」, 실패면 `#console-error` 와 `#console-retry`(다시 보내기). 상태는 색이 아니라 글자(대기/실행 중/완료/실패/중단됨)로, 시작 시각·경과 시간과 함께 보인다. 새로고침해도 주소의 `?c=` 로 같은 대화가 열린다.
- *HTTP 호출형*: `POST /api/console/send?format=text` 에 `{"text":"…","name":"muse","wait":180}` 을 보내면 끝난 답이 일반 텍스트로 온다. 같은 `name` 으로 보내면 앞 대화를 이어 간다. 긴 일은 `wait` 없이 보내고 `GET /api/console/turns/<id>?wait=60&format=text` 로 받는다.
- *파일 브리지형*(Mac 이 잠겨 화면·HTTP 를 못 쓰는 앱): `~/autopilot-bridge/inbox/` 에 `.json` 파일 `{"id":"…","message":"명령","conversationId":"선택"}` 을 넣으면 서버가 3초마다 확인해 콘솔과 같은 방식(`hub.send`)으로 실행한다. 받은 파일은 곧바로 `done/<id>-<시각>.json` 으로 옮기고(재시작 뒤 같은 명령을 두 번 실행하지 않도록), `outbox/<id>.json` 에 `{"id","status":"실행 중|완료|실패","answer","conversationId","requestId"}` 를 먼저 「실행 중」으로 쓴 뒤 끝나면 덮어쓴다(임시 파일에 쓰고 이름 바꾸기라 반쯤 쓴 파일은 보이지 않는다). 이어 묻기는 결과의 `conversationId` 를 넣는다. 그 대화가 아직 실행 중이면 병행 대화로 바로 실행한다(`CONSOLE_PARALLEL=0` 일 때만 inbox 에 두었다가 끝난 뒤 실행). 빈 명령·깨진 JSON 은 「실패」로 쓴다. 수정된 지 0.5초가 안 된 파일은 쓰는 중으로 보고 다음 확인 때 읽는다. 서버가 다시 시작되면 「실행 중」으로 남은 결과를 실제 상태(끊긴 요청은 실패)로 맞춘다. 폴더에 쓸 수 있는 것은 이 PC 의 사용자뿐이라 토큰 없이 받는다(`dashboard/console-bridge.js`).
- 화면 요소 ID 와 HTTP 경로는 manifest 의 `version` 으로 묶인 약속이다. 바꾸면 버전을 올리고 이 절과 테스트(`test/console.test.js` — 화면 파일에 규격 ID 가 다 있는지 검사)를 함께 고친다.

**바깥에서 쓰기**: 서버는 기본으로 모든 주소에서 받으므로 같은 사내망에서는 `http://<이 PC IP>:4317/console` 로 열린다. 회사 밖 인터넷에서는 공유기 포트 개방이나 터널(Cloudflare Tunnel · Tailscale 등)이 따로 필요하다. Tailscale 로 열 때는 `tailscale serve --bg --https=443 http://127.0.0.1:4317` 로 **tailnet 안(MagicDNS 이름의 HTTPS)에만** 노출하고 Funnel(공개 인터넷)은 쓰지 않는다. serve 를 거친 요청은 프록시 헤더로 구분돼 모든 경로에 `Authorization: Bearer <토큰>`(토큰 파일 값)이 필요하다. 휴대폰 → 에이전트 앱(Muse 모바일) → 이 PC 의 에이전트 앱이 브라우저로 콘솔 조작 → 답을 휴대폰으로 전달하는 흐름도 같은 규격을 쓴다.

**보안 스위치(기본 꺼짐)**: `HOST=127.0.0.1` 이면 이 PC 에서만 열린다. `CONSOLE_TOKEN=<값>` 이면 콘솔 화면·API 에 `Authorization: Bearer <값>` 또는 `?token=<값>` 이 필요하다(화면은 처음 한 번 `?token=` 으로 열면 브라우저에 기억). 둘 다 비우면 **같은 네트워크의 누구나 이 PC 사용자 권한으로 엔진을 실행시킬 수 있다** — [10. 보안](#10-보안).

---

### 7.7 실행 장비 — 사내 기기에서 빌드 · 테스트

> 화면 · 로그 · 에이전트 지시문에서 대시보드와 claude 가 도는 이 맥은 **메인 디바이스**로 표시합니다(부하 패널 탭, 배정 사유 「카드 조건 없음 — 메인 디바이스에서 실행」, 실행 로그 `실행 장비: 메인 디바이스 — …`).

claude 에이전트는 이 맥에서 지금처럼 돌고, 카드에 맞는 사내 기기(Windows 버그 → Windows PC, GPU 실측 → GPU PC)에서 빌드 · 테스트만 SSH 로 돌리는 구조의 1단계입니다. 대시보드 제목 옆 **[실행 장비]**(`/devices`)에서 관리합니다. 기기 등록 · 사양 수집 · 리소스 관제 · 원격 실행(`remote-run`) · 카드별 기기 배정과 build 에이전트 연동까지 들어 있습니다. Windows 기기도 사양 수집 · 리소스 관제 · 원격 실행 · LLM 셋업을 지원합니다.

- **준비(기기마다 한 번, 사람이):** SSH 켜기(macOS 「원격 로그인」, Linux `sshd`), 이 맥의 공개키를 그 기기 계정의 `~/.ssh/authorized_keys` 에 넣기. 비밀번호 인증은 쓰지 않습니다(`BatchMode=yes`). 전용 계정(예: `autopilot`)을 권합니다.
- **추가:** 호스트 · 계정(· 포트 · 키 · 라벨)을 넣으면 `ssh-keyscan` 으로 호스트 키를 받아 지문을 보여 줍니다. 이 맥의 `~/.ssh/known_hosts` 에 같은 키가 있으면 「메인 디바이스 known_hosts 와 일치」가 붙습니다. **[이 지문 신뢰]** 를 눌러야 전용 known_hosts(`repos/.state/devices/known_hosts`)에 저장하고 접속합니다. 이후 접속은 `StrictHostKeyChecking=yes` 라 키가 바뀌면 「호스트 키 바뀜」으로 멈춥니다.
- **사양 수집:** 고정 스크립트(`devices.js` 의 `PROBE_SCRIPT`)만 `ssh … sh -s` 로 보내 OS · 버전 · CPU 구조 · 코어 · 메모리 · 남은 디스크 · GPU · 도구 버전(node · npm · corepack · git · gh · go · java · mvn · python3 · uv · docker · colima · xcodebuild · pod · sdkmanager · dotnet · cargo · claude · Isaac Sim)을 모읍니다. 등록 때, [사양 다시 수집], 그리고 30분마다(켜진 기기만) 돕니다. 실행에 실패한 도구(macOS 의 java · python3 껍데기 등)는 없는 것으로 칩니다.
- **매칭 능력(`capabilities`):** 사양에서 자동으로 `os=mac|linux`, `arch=arm64|x64`, `gpu`(Apple · Intel 내장 GPU 제외), `tool:<이름>` 을 만들고, 사람이 붙인 라벨(예: `a6000`, `qa-device`)을 더합니다. 다음 단계의 기기 배정이 이것과 카드의 조건을 맞춥니다.
- **리소스 관제:** 켜진 기기마다 1분 간격으로 고정 스크립트(`METRICS_SCRIPT`)를 돌려 CPU 사용률, 부하 평균(1 · 5 · 15분), 메모리 사용률(macOS 는 `memory_pressure` 기준), 홈 디스크 사용률, NVIDIA GPU 사용률 · 메모리, 그 기기에서 도는 원격 실행 수(`aw-job:` 태그가 붙은 프로세스)를 모읍니다. 표본 하나에 1~2초 걸리고, SSH 연결은 `ControlMaster`(`~/.ssh/aw-%C`, 3분 유지)로 재사용합니다. 이력은 최근 24시간만 `repos/.state/devices/metrics/<id>.json` 에 5분마다 저장합니다. 지표와 함께 그 기기의 프로세스 목록(`ps`)도 받아 원격 실행 작업(태그가 붙은 프로세스와 그 자손)을 카드별로 묶고, 나머지는 이 맥 부하 패널과 같은 규칙(`lib-monitor.js`)으로 나눕니다(수집에 쓴 셸과 그 자식은 제외). 작업별 표의 단계(`phase`) · 명령은 원격 실행 기록에서 가져옵니다. 오토파일럿 작업이 돌고 있는 기기는 15초, 쉬는 기기는 1분 간격으로 수집합니다. [실행 장비] 화면에는 기기마다 사용률 막대와 최근 1시간 CPU · 메모리 추이(마우스를 올리면 그 시각 값)가 나오고, 대시보드 「오토파일럿 부하」 패널 위에는 **메인 디바이스 | 기기 …** 탭이 생겨 기기를 고르면 같은 패널(요약 4칸 · CPU 추이 · 작업별 표)이 그 기기 데이터로 그려집니다(기기 탭은 15초 갱신, 추이는 최근 1시간). 기기의 작업은 [실행 장비] 화면 「최근 원격 실행」의 **[중지]** 로 멈춥니다(이 맥의 남은 프로세스 [정리] 와는 별개). CPU · 메모리 90% 이상이거나 디스크 95% 이상이면 「바쁨」으로 표시하고, 다음 단계의 기기 배정이 잠시 건너뜁니다. 수집 결과가 비거나 실패하면 곧바로 한 번 더 받아 보고, 그렇게 **두 번 연속** 실패해야 「연결 안 됨」으로 바꿉니다(SSH 다중화 연결이 바뀌는 순간 등에 빈 출력이 한 번씩 와서 상태가 깜빡이던 문제). 다시 닿으면 「연결됨」으로 돌아옵니다.
- **원격 실행(`bin/remote-run`):** 작업 폴더에서 `remote-run --device <id|이름> -- <명령>` 을 부르면 그 폴더를 기기로 동기화하고 명령을 돌려, 출력은 그대로 흘리고 기기 쪽 종료 코드로 끝납니다. `remote-run --list` 는 등록된 기기 · 능력 · 바쁨 여부를 보여 줍니다.
  - **기본값:** 기기는 `$AW_DEVICE`(기기가 하나면 생략 가능), 카드 키 · 프로젝트는 `$AW_KEY` · `$AW_PROJECT` 또는 폴더 이름(`<repo>-<KEY>`), 단계는 `$AW_PHASE`(기본 `build`), 제한 시간 `--timeout`(기본 1800초, 최대 3시간), 대시보드 주소는 `$AW_DASHBOARD_URL`(기본 `http://localhost:4317`). `--no-sync` 는 동기화를 건너뜁니다.
  - **동기화:** `rsync -az --delete` 로 보내되 `.git/` · `node_modules/` 와 **git 이 무시하는 경로**(`git ls-files --others --ignored --exclude-standard --directory`, 맨 앞 `/` 로 위치 고정)만 빼고(`device-jobs.syncExcludes`), 기기 쪽에서 설치 · 빌드한 그 경로는 지우지 않습니다. 폴더 이름(`build/` 등)으로 빼지 않습니다 — 예전엔 이름으로 빼서 추적 중인 소스(aml-lite `frontend/design/build` · `electron/build`)까지 빠져 기기 빌드가 실패했습니다(2026-12-21 AML-835). git 저장소가 아니면 맨 위 `build/` · `dist/` · `target/` 와 `.next/` · `.turbo/` · `.gradle/` 만 뺍니다. 기기 에이전트(`bin/remote-agent`)는 `.git` 까지 보내고, 결과를 되가져올 때는 기기 쪽 git 무시 목록도 더해 기기에서 새로 생긴 산출물을 가져오지 않습니다. 의존성 설치(`npm ci` 등)는 기기에서 명령으로 돌립니다.
  - **기기 쪽 실행:** 작업 폴더로 이동해 `/bin/bash -lc '<명령>'` 으로 바꿔 끼우고(PATH 에 `~/.local/bin` · Homebrew · Go 추가), 그 pid 를 `.aw-run.pid` 에 적습니다. 제한 시간을 넘기거나 호출이 끊기거나 [중지]를 누르면 그 프로세스 그룹을 멈춥니다. 종료 코드: 동기화 실패 98, 작업 폴더 이동 실패 97, 시간 초과 124, 중지 130.
  - **제약:** `src` 는 이 맥 `repos/` 아래 폴더만, 카드 키는 `ABC-123` 형식만 받습니다. 기기마다 동시 실행은 `maxJobs`(기본 1), 같은 카드는 한 번에 하나.
  - **기록:** `repos/.state/devices/jobs.json`(최근 200건). 서버가 재시작되면 실행 중이던 기록은 「결과 모름(lost)」으로 바뀝니다.
- **카드별 기기 배정:** build 계열 실행 직전에 `run-jira-agent.sh` 가 `POST /api/devices/pick` 을 부릅니다.
  - **조건(합쳐짐):** Jira 라벨 `worker-os:windows|linux|mac` · `worker-arch:x64|arm64` · `worker-gpu` · `worker-tool:<도구>` · `worker:<기기 라벨>`, plan 이 출력한 `REQUIRES: os=windows, gpu`(plan 은 이 맥이 아닌 환경이 꼭 필요할 때만 쓰고, 아니면 `REQUIRES: none` — 뒤에 붙은 괄호 설명은 무시), 프로젝트 설정 「기본 기기 조건」. 카드에 `worker-local` 을 붙이면 그 카드는 이 맥에서만 돕니다.
  - **정책(프로젝트 설정 「실행 장비 사용」):** 카드 조건이 있을 때만(기본) · 맞는 기기가 있으면 늘 · 쓰지 않음.
  - **고르는 순서:** 조건을 모두 갖춘 켜진 기기 중 연결됨 · 바쁘지 않음 · 동시 실행 여유가 있는 것 → 조건에 없는 특수 능력(GPU · Windows · 사람이 붙인 라벨)이 적은 일반 기기 → 지금 원격 작업이 적은 기기.
  - **기기가 정해지면:** 에이전트 환경에 `AW_DEVICE` · `AW_KEY` · `AW_PHASE` 와 `bin/` 이 PATH 로 들어가고, 지시문에 「빌드 · 테스트는 `remote-run -- '<명령>'` 으로 그 기기에서, git · gh · Jira 는 이 맥에서, 기기 연결 실패면 이 맥에서 같은 검증 후 PR 본문에 기재, PR 검증 절에 `실행 장비: <이름>` 과 명령 · 결과」가 붙습니다. 실행 로그에 `>> [KEY] 실행 장비: <이름> — <사유>` 가 남습니다.
  - **에이전트를 기기에서(macOS · Linux · Windows):** 기기의 「에이전트 실행」을 켜 두고 준비가 끝나면, 그 기기에 배정된 카드는 build 계열(build · 리뷰 반영 · CI 수정 · 충돌 해소) claude 까지 기기에서 돕니다 — 코드 수정 · 빌드 · 테스트 · 커밋 · push · PR. 상태 관리 · 대시보드 · Jira 탐지 · 작업 폴더 준비는 메인 디바이스에 남습니다. 기기의 claude 는 `exec -a` 로 ps 표시에 `aw-job:agent/<KEY>/<job>` 태그를 달아, 실행 장비 화면이 그 프로세스와 자손(빌드 · 테스트)을 「에이전트」 작업으로 묶고 배정 카드를 「에이전트가 이 기기에서 코드 작업 중」으로 보입니다.
  - **Windows 에이전트:** 준비(「에이전트 실행」 켜기 → 준비)는 PowerShell 로 claude(공식 설치 스크립트) · gh(winget) 를 설치하고 Git Bash(`C:\Program Files\Git\bin\bash.exe`)를 확인한 뒤 메인 Claude 설정(권한 · 자동 모드)과 전역 CLAUDE.md 를 복사합니다. 실행은 `bin/remote-agent` 의 Windows 경로(`dashboard/remote-agent-win.js`)가 맡습니다 — rsync 가 없어 ① 기기 폴더에서 git 이 무시하지 않는 파일과 `.git` 을 지우고(설치 · 빌드 결과는 남김) ② tar 로 추적 파일 + 무시되지 않은 새 파일 + `.git` 을 보내고 ③ 토큰은 표준입력 스크립트의 환경 변수로만 넘겨 실행기 `.aw-agent.ps1`(비밀 없음, 명령줄 끝에 `aw-job:agent/<KEY>/<job>` 태그)이 claude 를 돌립니다. 기기 git 은 환경 변수(`GIT_CONFIG_*`)로 `core.fileMode=false` · `core.autocrlf=false` 를 써 실행 비트 · 줄바꿈 변경이 섞이지 않게 하고, `CLAUDE_CODE_GIT_BASH_PATH` 를 Git Bash 로 둡니다. 끝나면 기기에서 목록을 만들어 tar 로 받아 **임시 폴더에 다 받은 뒤에만** rsync(`--delete`, 메인의 git 무시 경로 제외)로 반영하고, git 이 실행 파일(100755)로 아는 파일의 실행 비트를 되살립니다. 중지는 태그로 찾아 `taskkill /T` 입니다. 시험 실행은 `'' | claude -p …` 처럼 빈 입력을 넘깁니다(안 넘기면 SSH 표준 입력을 기다리며 멈춤). 기기 셸은 레지스트리의 Machine · User Path 를 다시 읽어 합칩니다 — sshd 는 서비스가 뜰 때의 Path 를 물려주므로, 그 뒤 winget 으로 설치한 gh 같은 도구가 안 보여 「gh 미설치」로 판정되던 문제를 막습니다.
  - **실행 장비 화면 형식:** 기기 탭도 메인 디바이스와 같은 작업 표(작업 · 프로젝트 · 단계 · CPU · 메모리 · 프로세스 · 실행 시간 · 무거운 프로세스 + 기타)로 보입니다. 배정만 되고 아직 프로세스가 없는 카드는 단계 「배정됨 (에이전트 / 빌드·테스트)」 줄로 같은 표에 들어가고, 프로젝트 이름은 예약 기록에서 채웁니다. 운용 가능 · 설치 필요 프로젝트는 표 아래에 둡니다.
    - **흐름:** `run-jira-agent.sh` 가 배정 응답의 `agent:true` 를 보고 `engine_exec_remote`(`lib-engine.sh`) → `bin/remote-agent` 를 부릅니다. remote-agent 는 카드 repo 폴더(`.git` 포함, `node_modules` · 빌드 결과 제외)와 카드 상태 파일(`repos/.state/<KEY>.*` — 요약 · 첨부)을 기기 `~/autopilot-worker/agent/<KEY>/repos/` 로 rsync 하고, 프롬프트 속 메인 작업 경로를 기기 경로로 바꿔 `claude -p … --output-format stream-json` 을 기기에서 돌립니다. 출력은 SSH 로 그대로 흘러와 메인의 렌더러 · 에이전트 로그에 쌓이고, 끝나면 폴더 · 상태 파일을 메인으로 되가져와 리뷰 · CI 루프가 그대로 이어집니다. 기기 프로세스에는 `aw-job:agent/<KEY>/…` 태그가 붙어 부하 패널에 카드별로 묶이고, 러너가 멈추면 기기 쪽 claude 도 멈춥니다.
    - **자격 증명:** 메인 디바이스에만 둡니다. Claude 는 메인 로그인(OAuth 갱신 토큰)과 충돌하지 않도록 `claude setup-token` 으로 만든 무인 실행용 토큰을 실행 장비 화면 「에이전트를 기기에서」에 넣어 `repos/.state/devices/agent-secrets.json`(0600)에 저장합니다. GitHub · Jira 인증과 함께 실행할 때마다 표준입력 스크립트의 환경 변수로만 넘겨, 기기 디스크 · 프로세스 인자에 남지 않습니다.
    - **기기로 넘기는 인증(`dashboard/device-auth.js` `collectDeviceAuth`, `bin/remote-agent` 가 부름):** 실행할 때마다 메인에서 모아 표준입력 스크립트의 환경 변수로만 넘깁니다. 기기 디스크 · 프로세스 인자 · 로그에 값이 남지 않고, 로그에는 **항목 이름만** 남깁니다(`인증 전달: …` · `만료로 넘기지 않음: …`). 새 인증을 넘기려면 `ITEMS` 에 항목(이름 · 환경 변수 · 출처 · 확인 요청 · 갱신 방법)을 더합니다.

      | 항목 | 환경 변수 | 메인 출처(앞에서부터) | 확인 | 필수 |
      |---|---|---|---|---|
      | GitHub | `GH_TOKEN` · `GITHUB_TOKEN`(+ https push 용 `GIT_CONFIG_*` 자격 증명 도우미) | 러너 환경(대시보드 GitHub 토큰) → 메인 `gh auth token`(활성 계정) | `GET api.github.com/user` | 예 |
      | Jira | `ATLASSIAN_EMAIL` · `ATLASSIAN_TOKEN` · `JIRA_SITE` · `JIRA_CLOUD_ID` | 대시보드 설정(러너 환경) | `GET /rest/api/3/myself` | 아니요 |
      | Figma | `FIGMA_API_KEY`(+ 기기 claude 에 `--mcp-config` 로 `figma-developer-mcp`, 설정에 값 없음) | 러너 환경 `FIGMA_API_KEY` · `FIGMA_ACCESS_TOKEN` · `FIGMA_TOKEN` → 메인 `~/.mcp.json` · `~/.claude.json` 의 `figma-developer-mcp` 키 | `GET api.figma.com/v1/me` | 아니요 |

      - **빈 값 · 만료된 값은 넘기지 않습니다.** 빈 값을 export 하면 먼저 읽은 기기 `env.sh` 값까지 덮어 써 인증이 사라졌습니다. 확인 요청이 401 · 403 이면 그 값을 버리고 다음 출처를 보며, 모두 거절되면 「만료」로 넘기지 않고 로그에 갱신 방법을 남깁니다. 네트워크 오류로 확인을 못 하면 그대로 넘깁니다.
      - **넘기지 않는 것:** `ANTHROPIC_API_KEY`(기기 claude 가 API 키 과금으로 돈다 — 기기용 Claude 토큰을 쓴다), 메인 claude.ai 로그인 OAuth(메인 세션 전용, 갱신 토큰이 바뀌면 메인 로그인이 끊김), claude.ai 커넥터(Figma · Atlassian · Slack — 토큰이 claude.ai 서버에 있어 꺼낼 수 없고 무인 실행 토큰에는 커넥터가 붙지 않음 → 같은 서비스의 API 토큰을 넘김), Claude Code MCP OAuth(키체인 `mcpOAuth`, 갱신 토큰 회전), `OPENAI_API_KEY` · `GEMINI_API_KEY`(기기 에이전트는 claude 만), Slack 웹훅 · 앱 토큰 · Sentry 토큰(메인 루프 전용). 목록은 `device-auth.js` `NEVER`.
      - **점검:** `node bin/remote-agent --check-auth --device <기기 id>`(러너 환경 그대로, `AW_CHECK_FIGMA=<파일키>:<노드>` 를 주면 Figma 노드도) — 실제 실행과 같은 SSH · 전달로 기기에서 항목 이름 도착 여부, `gh api user` · Jira `/myself` · Figma 노드 HTTP 코드, 기기 `env.sh` 에 인증이 저장돼 있지 않은지만 출력합니다.
    - **인증이 메인에도 없거나 만료됐을 때 — 사람 대기로 멈추지 않음:**
      - 필수 항목(`GH_TOKEN`)을 메인에서도 못 얻으면 기기에서 돌리지 않고 종료 코드 98 로 끝내, 러너가 메인 디바이스에서 다시 돌립니다. 예전에는 기기 에이전트가 빈 토큰으로 구현을 끝낸 뒤 push 에서 막혀 '사람 작업 대기'로 멈췄습니다(AML-830 · 832 · 833, 2026-12-21).
      - 선택 항목(Jira · Figma)이 없으면 기기 지시문 끝에 「이 기기에서 못 씀: Figma(만료 · 거절됨)」 안내가 붙습니다. 에이전트가 그 인증이 꼭 필요하면 사람 대기 대신 마지막 줄에 `NEEDS_MAIN_DEVICE: <항목>` 을 쓰고 끝내고, remote-agent 가 결과 이벤트(`type:result`)에서 이 줄을 보면 98 로 끝내 메인에서 다시 돕니다(메인에는 claude.ai 커넥터가 있음). AML-843 은 기기에서 Figma 를 못 읽어 사람 대기로 두 번 멈췄다가 메인에서 돌 때 풀렸습니다(2026-12-22).
      - 갱신 방법은 실행 로그(`인증 <항목>: … 갱신: …`)에 남습니다. GitHub: 메인 `gh auth login` 또는 대시보드 GitHub 토큰. Jira: id.atlassian.com API 토큰 → 대시보드 「Atlassian 토큰」. Figma: Settings → Security → Personal access tokens(File content: Read) → 메인 `FIGMA_API_KEY` 또는 `~/.mcp.json` figma 의 `--figma-api-key`.
    - **준비:** 기기 카드 「에이전트 실행 → 준비」가 claude(`npm i -g @anthropic-ai/claude-code`) · gh 를 설치하고, 메인 디바이스 `~/.claude/settings.json` 의 권한 · 자동 모드 설정과 전역 `~/.claude/CLAUDE.md` 를 기기에 복사합니다(훅 · 플러그인 · 상태 줄은 로컬 경로라 뺌). 토큰이 있으면 짧은 claude 실행으로 확인합니다. 준비 조건: 에이전트 실행 켜짐 · macOS/Linux · `tool:claude` · `tool:gh` · `tool:git` · 토큰 등록.
    - **대체:** 기기 연결 · 동기화 · 토큰 문제로 시작하지 못하면(`remote-agent` 종료 코드 98) 같은 카드를 메인 디바이스에서 돌리고 빌드 · 테스트만 `remote-run` 으로 기기에 보냅니다. Atlassian MCP 가 기기에 없으면 에이전트는 Jira REST(환경 변수 토큰)로 같은 일을 합니다.
  - **기기의 새 작업 수락(기기 스스로 판단):** 배정 직전, 고른 기기에 SSH 로 수락 정책을 `~/<workDir>/accept.json` 으로 쓰고 기기에서 판단 스크립트를 돌려 `ACCEPT` / `REJECT <이유>` 를 받습니다(`dashboard/device-accept.js`, mac·Linux sh · Windows PowerShell). 거절하면 그 기기를 빼고 다음 후보에 묻고, 모두 거절하면 메인 디바이스에서 실행합니다. 이미 돌고 있는 작업은 끊지 않습니다.
    - **기본 정책:** CPU 85% · 메모리 85% · 디스크 95% 이상이면 거절, 최근 5분 안에 키보드 · 마우스 입력이 있으면(사람이 사용 중) 거절, 배터리로 돌면 거절, 시간대 제한 없음, 동시 작업 1개. 기기마다 실행 장비 화면 「새 작업 수락 정책」에서 바꾸고 「지금 판단해 보기」로 확인합니다.
    - **배정 제외 프로젝트:** 기기마다 「배정 제외 프로젝트」(`PATCH /api/devices/:id` 의 `excludeProjects`, 프로젝트 id 목록)에 넣은 프로젝트의 카드는 그 기기에 배정하지 않고 다음 후보로 넘깁니다(사유: `<기기>: <프로젝트> 배정 제외`). 기기가 그 프로젝트의 테스트를 돌리기에 너무 느릴 때 씁니다 — 예: 윈도우노트북은 kyb-client vitest(4천여 건)가 5초 제한에 걸려 ekyb 를 제외.
    - **사용자 정의 판단:** 기기의 `~/<workDir>/accept.d/*.sh`(Windows `*.ps1`)가 0 이 아닌 코드로 끝나면 거절, 마지막 출력 줄이 사유입니다(예: 회의 앱이 켜져 있으면 거절).
    - **기록:** 마지막 판단(받음/거절 · 사유 · 그때 CPU · 메모리 · 디스크 · 입력 경과 · 배터리)은 기기 카드에, 거절은 배정 사유(`… · 거절: 서브-맥북(사람이 사용 중(2분 전 입력))`)와 서버 로그에 남습니다.
    - **한계:** Windows 의 최근 입력 시간은 SSH 세션(세션 0)에서 재므로 화면 세션 입력을 정확히 반영하지 못할 수 있습니다. Linux 는 `xprintidle` 이 있을 때만 입력 시간을 봅니다.
  - **카드별 실행 장비 표시:** 대시보드 「진행 중인 에픽」의 실행 중 카드 행마다 배지가 붙습니다 — `🤖 <기기>`(에이전트까지 그 기기), `🔧 <기기>`(에이전트는 메인, 빌드 · 테스트만 기기), `🖥 메인 디바이스`(예약 없음). 배정 예약(`/api/devices/reservations`, `agent` 기록)과 기기 이름을 10초마다 읽습니다.
  - **배정 예약:** 배정이 기기를 고르면 그 카드 키로 기기를 예약합니다(`repos/.state/devices/reservations.json` 에 저장해 서버를 재시작해도 이어짐, TTL 3시간). 다음 카드를 배정할 때는 그 기기의 원격 실행 수 + 다른 카드 예약 수로 동시 실행 여유(`maxJobs`)를 봐서, 동시에 시작한 카드들이 같은 기기를 받지 않습니다. `run-jira-agent.sh` 가 끝날 때(EXIT trap) `POST /api/devices/release` 로 풉니다. 기기가 모두 차 있으면 그 카드는 메인 디바이스에서 빌드 · 테스트합니다.
  - **플랫폼이 맞지 않을 때 재배정:** 빌드 · 테스트 실패가 코드가 아니라 기기 플랫폼과 레포가 맞지 않아서라고 에이전트가 판단하면(예: Windows 인데 레포가 bash · make · Linux 경로 전용) `remote-run --reassign "<사유>"` 를 부릅니다. 대시보드(`POST /api/devices/reassign`)가 그 OS 를 이 카드 후보에서 빼고 다시 골라 예약을 옮기고, 작업 폴더 레포에 「그 OS 비호환」(`toolchains.<레포>.incompatible.<os>` — 사유 · 카드 · 기기 · 시각)을 기록합니다. 이후 `remote-run` 은 서버가 기억하는 그 카드의 배정 기기(`GET /api/devices/assigned/:key`)로 돌고, 조건 없는 카드 배정은 그 레포의 비호환 OS 기기를 처음부터 뺍니다. 종료 코드: 0 새 기기로 바뀜 · 3 맞는 다른 기기 없음(메인 디바이스에서 직접 검증) · 4 카드 조건(`worker-os:` 라벨 · `REQUIRES: os=`)이 그 OS 를 요구해 바꾸지 않음(그 OS 전용 버그 카드). 실행 로그 · PR 본문에 변경 이력을 남깁니다. 비호환 기록은 설정 화면 「레포별 도구」에서 보고 ✕ 로 지웁니다(다시 분석해도 유지).
  - **기기 OS 별 지시:** 지시문의 명령 문법 안내는 배정된 기기 OS 를 따릅니다. Windows 는 「PowerShell 5.1 — `&&` 없음, 단계마다 `if ($LASTEXITCODE) { exit $LASTEXITCODE }` 로 끊기, `.sh` · make 대신 그 레포의 Windows 방식, tar 동기화라 지운 파일은 기기에 남음」, macOS · Linux 는 「bash -lc, `&&` 사용 가능, 도구 경로는 기기 `env.sh` 가 잡음」이 붙습니다. LLM 기기 셋업 프롬프트도 플랫폼에 맞는 셸(PowerShell / sh)과 설치 도구(scoop · winget / brew / apt · 사용자 폴더)를 안내합니다.
  - **조건은 있는데 맞는 기기가 없으면:** 멈추지 않습니다. 이 맥에서 할 수 있는 검증을 끝까지 하고, 그 환경에서만 확인할 수 있는 항목을 PR 본문에 「실행 환경 미검증(<조건>)」 목록으로 남기게 합니다.
- **레포별 도구 분석(LLM):** 프로젝트 설정에서 레포를 추가하거나 주소 · 브랜치를 바꿔 저장하면, 서버가 그 레포를 GitHub API 로 읽어(파일 트리 + `go.mod` · `.nvmrc` · `package.json` · `pom.xml` · `build.gradle` · `pyproject.toml` · `.python-version` · CI 워크플로 · Dockerfile · README 등) 프로젝트 엔진(LLM)에 넘기고, 빌드 · 단위 테스트 · E2E 에 필요한 도구와 버전을 JSON 으로 받아 프로젝트의 `toolchains.<레포>` 에 저장합니다(`project-toolchains.js` · `toolchain.js`). 도구 이름은 고정 목록(node · pnpm · yarn · playwright · go · java · maven · gradle · android-sdk · python · uv · docker · docker-compose · xcode · cocoapods · rust · dotnet)만 받습니다. LLM 이 실패하면 규칙 기반 감지 결과를 쓰고 사유를 남깁니다. 한 번에 한 레포씩 돌고, 클론은 하지 않습니다. 설정 화면 Git Repositories 아래 「레포별 도구」에서 결과 · 근거(마우스 올림) · 방식(LLM/규칙)을 보고, **[다시 분석]** · **[전체 다시 분석]** 과 수동 칸(`docker, python@3.12` 더하기 · `-playwright` 빼기)으로 고칩니다. 화면이 저장할 때 보낸 `toolchains` 는 무시합니다(서버가 관리).
- **플랫폼(mac · linux · windows):** 처음 붙을 때 `uname -s` 로 확인하고(Git for Windows · MSYS 의 `MINGW64_NT…` 도 Windows 로 봄), 안 되면 PowerShell(`[Environment]::OSVersion.Platform`)로 Windows 인지 봅니다(`remote-shell.js` `detectPlatform`, 결과는 기기 `platform`). Windows 는 명령 본문을 표준입력(UTF-8)으로 보내고, 짧은 PowerShell 부트스트랩(`-EncodedCommand`, 진행 표시 끔)이 읽어 실행합니다(cmd.exe 명령줄 8191자 제한 회피). 사양 수집 · 1분 지표 · 원격 실행 · 중지 모두 Windows 판(PowerShell)이 따로 있습니다.
  - **Windows 지표:** CPU 사용률(`Win32_Processor.LoadPercentage`), 메모리, 페이지 파일(스왑), 홈 드라이브 사용률, NVIDIA GPU, 프로세스 목록(`Win32_Process`). Windows 에는 load 평균이 없어 CPU 사용률 × 코어로 대신하고, 프로세스별 CPU 는 성능 카운터(`Win32_PerfFormattedData_PerfProc_Process`)로 잽니다. 기기 탭의 「기타」 CPU 는 모든 기기에서 기기 전체 사용률 − 오토파일럿 몫으로 계산합니다(프로세스 합은 짧게 뜬 프로세스 · 커널 시간을 놓침).
  - **Windows 원격 실행:** rsync 대신 `tar` 로 묶어 SSH 로 보내(git 이면 `git ls-files --cached --others --exclude-standard` 파일 목록을 `tar --null -T -` 로 그대로 넘김 — 이름 패턴으로 빼지 않음) `tar.exe`(Windows 10 이상 기본)로 풉니다 — `--delete` 가 없어 메인에서 지운 파일은 기기에 남습니다. 명령은 PowerShell 문법으로, 작업 폴더의 `.aw-cmd.ps1` 에 적어 `powershell -File … aw-job:<프로젝트>/<KEY>/<id>` 로 돌리고, 중지는 그 태그가 붙은 프로세스를 `taskkill /T /F` 합니다. 기기 OpenSSH 기본 셸이 cmd.exe(기본값)여야 동기화가 됩니다.
  - **Windows 준비(사람이 한 번):** 「설정 → 선택적 기능」에서 OpenSSH 서버 설치 · 시작, 메인 디바이스 공개키를 `C:\Users\<계정>\.ssh\authorized_keys`(관리자 계정은 `C:\ProgramData\ssh\administrators_authorized_keys`)에 넣기.
- **프로젝트별 설치(LLM 셋업):** [실행 장비] 화면 기기 카드의 「프로젝트 설치」 표에서 활성 프로젝트마다 **[설치]**(다시 설치) 버튼을 누르거나 **[모든 프로젝트 설치]** 를 누릅니다. 지문을 신뢰해 처음 연결될 때도 모든 활성 프로젝트 설치가 저절로 돕니다.
  - **방식:** 메인 디바이스에서 `claude -p`(모델 `DEVICE_SETUP_MODEL`, 기본 `claude-sonnet-5-5`)를 띄우고 도구를 `Bash(device-shell:*)` 하나로 묶습니다. 에이전트는 `bin/device-shell -- '<명령>'`(여러 줄은 `device-shell - <<'EOF'`)으로만 그 기기에서 명령을 돌려, 프로젝트 레포 도구(합계)와 레포 메모를 보고 OS 에 맞게 설치합니다 — Windows 는 scoop · winget(필요하면 `--scope machine`, 무인 동의 플래그), macOS 는 Homebrew, Linux 는 `sudo -n` 이 되면 apt/dnf 아니면 `~/.local` 아래. 경로 · 환경 변수는 `~/autopilot-worker/tools/env.sh`(Windows `env.ps1`)에 적습니다. **관리자 권한이 필요한 설치도 직접 합니다** — 먼저 세션 권한을 확인해, Windows 관리자 계정의 SSH 세션(이미 상승된 토큰이라 UAC 창이 없음)이면 시스템 범위 설치 · Windows 기능(WSL2) 켜기 · Docker Desktop(`--accept-license`) 설치를, macOS · Linux 는 `sudo -n true` 가 되면 sudo 설치를 합니다. 비밀번호는 어디에도 입력하지 않으므로, 권한이 정말 없을 때만 「사람이 할 일」로 남깁니다. 재부팅이 필요하면 에이전트는 직접 재부팅하지 않고 `"reboot":true` 를 내고, 대시보드가 그 기기의 원격 실행이 끝나기를 기다렸다가(최대 60분) 재부팅(Windows `shutdown /r`, 그 밖 `sudo -n shutdown -r`) → 다시 연결될 때까지 기다린 뒤(최대 20분) 같은 프로젝트 셋업을 다시 돌립니다(프로젝트당 최대 2회, 상태 「재부팅 중」). 마지막 줄 `@@result {tools, manual, reboot, notes}` 로 도구별 결과를 냅니다. 사람이 읽는 전사와 `device-shell` 명령 · 출력이 설치 로그에 함께 쌓입니다(제한 90분).
  - **대체 경로(brew 레시피):** LLM 셋업이 결과를 내지 못하면(claude 실패 · 시간 초과 · `@@result` 없음) macOS 기기는 아래 고정 레시피로 다시 설치합니다. Windows · Linux 는 실패로 남습니다. `DEVICE_SETUP_LLM=0` 으로 서버를 띄우면 LLM 셋업을 끄고 macOS 레시피만 씁니다.
  - **`device-shell` · `/api/devices/:id/exec`:** 기기 플랫폼 셸(mac · linux sh, windows PowerShell)에 명령을 넣어 출력을 흘리고 `@@exit <코드>` 로 끝납니다. 메인 디바이스 안(루프백)에서 온 요청만 받습니다. 제한 기본 20분(최대 60분).
  - **macOS 고정 레시피(대체 경로, Homebrew, sudo 없음):** 그 프로젝트 레포들의 도구를 합쳐 `toolchain.js` `macInstallScript` 로 스크립트를 만들어 `ssh … bash -s` 로 돌립니다 — node@<주 버전>(+ corepack 으로 pnpm · yarn) · go(정확한 버전은 `go.mod` toolchain 으로 go 가 받음) · openjdk@<버전>(버전마다) + maven · uv + `uv python install <버전>` · docker CLI + compose + buildx + **colima**(`colima start`, `brew services` 로 재부팅 후에도) · android-commandlinetools + sdkmanager(platform · build-tools) · cocoapods · Xcode 는 있는지만 확인. Playwright 브라우저는 레포마다 실행 때 `npx playwright install` 로 받고, dotnet 은 관리자 비밀번호가 필요해 건너뜁니다. 이미 깔린 것은 그대로 둡니다. Homebrew 가 없으면 사람이 한 번 설치해야 한다고 멈춥니다.
  - **운용 가능 / 설치 필요:** 기기 카드(실행 장비 화면)와 대시보드 「오토파일럿 부하」의 기기 탭 위에, 지금 사양(능력 `tool:*`) 기준으로 그 프로젝트 레포 도구를 모두 갖춘 프로젝트는 「운용 가능」, 아니면 「설치 필요 · 부족 도구」와 **[설치]** 버튼을 보여 줍니다. 레포 분석 결과가 없는 프로젝트는 「분석 전」이라 설치 버튼이 꺼집니다. 설치 기록이 아니라 사양 기준이라, 사람이 직접 깔아도 다음 사양 수집 뒤 「운용 가능」으로 바뀝니다.
  - **경로:** 링크는 `~/autopilot-worker/tools/bin`, `JAVA_HOME` · `ANDROID_HOME` 등은 `~/autopilot-worker/tools/env.sh` 에 적고, 원격 실행과 사양 수집이 이 파일을 읽습니다.
  - **기록:** 기기 · 프로젝트별 상태(대기 · 설치 중 · 완료 · 일부 실패 · 실패), 도구별 결과(✓ · ✗ · –)와 로그(`repos/.state/devices/setup/<기기>--<프로젝트>.log`, 최근 400KB). 같은 기기는 한 번에 한 프로젝트씩. 끝나면 사양을 다시 모아 `tool:go` · `tool:docker` · `tool:mvn` 같은 능력이 갱신됩니다. macOS 기기만 지원합니다.
- **카드 레포 도구 → 배정 조건:** `/api/devices/pick` 은 카드의 `repo_<이름>` 라벨 레포(없으면 프로젝트 전체)의 도구를 `tool:*` 능력(`needs`)으로 바꿔, 기기를 쓰기로 했을 때 그 도구를 갖춘 기기만 고릅니다. pnpm · yarn 은 레포 `packageManager` 버전을 corepack 이 받으므로 `tool:corepack` 으로 봅니다. `needs` 는 기기를 쓸 이유는 아니라서 「카드 조건이 있을 때만」 정책에서는 조건이 없는 카드를 이 맥에 둡니다.
- **상태:** `host-key-pending`(지문 확인 필요) · `online` · `offline` · `auth-failed`(키 인증 실패) · `host-key-changed`.
- **기록:** `repos/.state/devices/devices.json`(커밋되지 않음). 비밀번호 · 토큰은 저장하지 않습니다.

## 8. 인증 구조

| 인증 | 사용처 | 주입/사용 방식 | 비우면 |
|------|--------|----------------|--------|
| Anthropic API Key | 루프 내 `claude`(엔진=claude) | `ANTHROPIC_API_KEY` 환경변수(자격증명 `anthropicApiKey`) | 로컬 `claude` 로그인으로 폴백 |
| OpenAI API Key | 엔진=codex | `OPENAI_API_KEY` 환경변수(자격증명 `openaiApiKey`) | 로컬 `codex login` 으로 폴백 |
| Gemini API Key | 엔진=gemini | `GEMINI_API_KEY` 환경변수(자격증명 `geminiApiKey`) | 로컬 `gemini` 로그인으로 폴백 |
| GitHub Token | clone / push / PR | `GH_TOKEN` 환경변수(gh·git) | 로컬 `gh auth`로 폴백 |
| Atlassian 이메일+토큰 | 대시보드 카드 조회(REST) | 백엔드 Basic auth | 카드 조회 화면만 동작 안 함 |
| Slack Incoming Webhook | 처리 완료/실패 알림 | `SLACK_WEBHOOK_URL` 환경변수(루프→curl) | 알림 스킵 |
| Slack App-Level Token | 알림 메시지의 **버튼 클릭 수신**(Socket Mode) | 대시보드가 `xapp-` 토큰으로 아웃바운드 WebSocket 접속(자격증명 `slackAppToken`) | 알림은 오고 버튼만 동작 안 함 |

> 중요: 루프 안에서 `claude`가 Jira에 코멘트/상태 전환을 하는 부분은 **Claude Code의 Atlassian MCP(OAuth)**를 사용합니다.
> 대시보드에 넣는 Atlassian 토큰은 대시보드 자체의 카드 조회용입니다.

Atlassian API 토큰 발급: <https://id.atlassian.com/manage-profile/security/api-tokens>

---

## 9. 파일 구조

```
loop-work/                     # (= 저장소 루트)
├─ README.md                   # 프로젝트 소개
├─ DOCUMENTATION.md            # (이 문서)
├─ LOOP-GUIDE.md               # 루프 사용 가이드
├─ run-jira-agent.sh          # 카드 1개 처리 (plan/build)
├─ bin/remote-run              # 작업 폴더를 실행 장비로 동기화하고 그 기기에서 명령 실행(대시보드 API 사용)
├─ bin/remote-agent            # 카드 에이전트(claude -p)를 실행 장비에서 — 폴더 동기화 · 경로 변환 · 자격 증명 환경 변수 전달 · 결과 되돌리기
├─ bin/device-shell            # 실행 장비 플랫폼 셸에서 명령 하나 실행(LLM 기기 셋업이 씀)
├─ run-review.sh               # 카드의 build PR 자동 리뷰 (review)
├─ run-review-loop.sh          # 한 PR 을 승인될 때까지 '반영→재리뷰' 반복 (대시보드 '승인까지 루프')
├─ detect-cards.sh             # 대상 카드 탐지 (plan/build/review)
├─ lib-engine.sh               # LLM 엔진 추상화(claude/codex/gemini) — 위 3개 스크립트가 source
├─ lib-pr.sh                   # PR 상태 확인(head sha · 충돌 해소 판정) — run-jira-agent.sh 가 source
├─ lib-notify.sh               # 리뷰 승인 알림의 CI 게이트 — run-review.sh · run-review-loop.sh 가 source
├─ ci-state.js                 # PR 의 CI 상태 조회/대기 CLI(판정은 dashboard/lib.js 와 공유)
├─ loop-plan.sh                # plan 루프
├─ loop-build.sh               # build 루프
├─ loop-review.sh              # review 루프 (PR 자동 리뷰)
├─ work.env                    # 대상 repo로 복사할 시크릿 (gitignore)
├─ card-envs/                  # 카드 전용 env(<KEY>.env, 평문 600) (gitignore, 런타임 생성)
├─ repos/                      # 카드별 clone (gitignore)
├─ loop-*.log                  # 루프 로그 (plan/build/review/epic) (gitignore)
├─ run-cycle.js                # 한 사이클: 모든 프로젝트 순회 detect→실행 (루프가 호출)
├─ run-sentry-loop.js          # Sentry 에러 → 에픽 하위 카드 → 연속 개발(1회 실행, 대시보드가 주기 실행)
├─ lib-sentry.js               # Sentry 자동 처리 순수 로직(필터·카드 본문·라벨·지시문)
├─ env-access/                 # 환경별 접근 정보 <프로젝트>-<env>.md (gitignore, 600)
├─ run-epic-loop.js            # 에픽 연속 개발: 하위 태스크를 Jira 순위순으로(동시 실행 수만큼 함께) (대시보드 패널)
├─ lib-project-env.js          # 프로젝트 설정 → 실행 env 구성 (run-cycle·run-epic-loop 공유)
├─ lib-attachments.js          # 카드 첨부(이미지·문서) 다운로드 — run-cycle 는 모듈로, 셸은 CLI 로 사용
├─ lib-office.js               # docx·xlsx·pptx → 텍스트 변환(최소 zip 리더 + XML 파싱, 무의존성)
├─ append-summary.js           # 완료 요약을 설명 ADF 에 안전 append(기존 이미지/노드 보존)
├─ render-claude-stream.js     # claude stream-json → 사람이 읽는 전사 + 결과 추출
├─ slack-notify.js             # 셸 스크립트용 Slack 알림 전송기(버튼 포함 Block Kit)
├─ history.jsonl               # 처리 이력 JSONL (gitignore, 런타임 생성)
├─ loop-*.pid                  # 루프 pidfile (gitignore, 런타임 생성)
├─ agent-logs/                # 카드별 claude 상세 실행 로그 (gitignore, 런타임 생성)
└─ dashboard/
   ├─ server.js                # Express 백엔드 (라우팅·루프·Jira REST)
   ├─ lib.js                   # 순수 로직 + 프로젝트 스토어 (단위 테스트 대상)
   ├─ console.js               # 오토파일럿 콘솔 허브 · 엔진 어댑터 · Claude 로컬 세션 목록 · 연동 규격(manifest)
   ├─ console-routes.js        # 콘솔 HTTP 라우트(/console · /api/console/*)
   ├─ console-refs.js          # 콘솔이 읽는 레포 참조 클론(repos/.ref, 얕은 클론 · 10분마다 최신)
   ├─ devices.js               # 실행 장비: SSH 기기 등록 · 호스트 키 확인 · 사양 수집 · /api/devices
   ├─ remote-shell.js          # 플랫폼 판별 · PowerShell 부트스트랩 · Windows 사양/지표/실행/중지/tar 동기화
   ├─ toolchain.js             # 레포 도구 감지(규칙) · LLM 분석 프롬프트/해석 · macOS 설치 스크립트 생성
   ├─ project-toolchains.js    # 프로젝트 레포별 도구 분석 대기열 · toolchains 저장 · 합계
   ├─ device-setup.js          # 실행 장비 프로젝트별 설치(ssh) · 기록 · /api/devices/:id/setup
   ├─ device-accept.js    # 기기 스스로 새 작업 수락 판단 — 정책 정규화 · 기기 판단 스크립트(sh · PowerShell) · 결과 해석
   ├─ device-auth.js      # 기기 에이전트에 넘길 인증 — 항목 목록 · 유효성 확인 · 넘기지 않는 항목 · 메인 이관 표시
   ├─ device-agent.js     # 에이전트를 기기에서 — 기기용 Claude 토큰 저장(0600) · 준비 판정 · 옮길 설정
   ├─ device-reservations.js   # 카드 → 실행 장비 예약(TTL) — 배정 때 잡고 실행이 끝나면 풂
   ├─ device-match.js          # 카드 조건(라벨 · REQUIRES: · 프로젝트 기본값) ↔ 기기 능력 맞추기 · /api/devices/pick 판단
   ├─ device-pick-lines.js     # /api/devices/pick 응답을 run-jira-agent.sh 가 읽는 줄 형식으로
   ├─ device-jobs.js           # 원격 실행: 작업 폴더 동기화(rsync) · SSH 실행 · 작업 기록 · 중지 · /api/devices/:id/run
   ├─ console-guide.md         # 콘솔 엔진에 붙는 시스템 프롬프트(규칙·API 안내)
   ├─ lib-docker.js            # 끝난 카드의 Docker 자원(컨테이너 · 볼륨 · 이미지) 고르기 · 지우기
   ├─ slack-socket.js          # Slack 버튼 클릭 수신(Socket Mode) → 대시보드 API 실행
   ├─ test/lib.test.js         # 단위 테스트 (node:test) — `npm test`
   ├─ test/retention.test.js   # 오래된 작업 정리(보관 기간) 판단 회귀 테스트 — 무엇을 지우고 남기는지
   ├─ test/docker-clean.test.js # 카드 Docker 자원(컨테이너 · 볼륨 · 이미지) 고르기 — 카드 키 표기 · 별칭 · 진행 중 카드 제외
   ├─ test/pr-tools.test.js       # lib-pr.sh 충돌 해소 판정(head 변경 · MERGEABLE · UNKNOWN 재확인)
   ├─ test/engine-tools.test.js    # 엔진 도구 켜기(Artifact 는 게시 규칙 있는 build 만 · Chrome 기본 끔)
   ├─ test/render-usage.test.js    # 렌더러가 실행별 토큰 사용량을 로그 · usage.jsonl 에 남기는지
   ├─ test/approval-head.test.js   # 승인 마커가 지금 PR head 에 대한 것인지(lib.approvalOf)·GitHub 일시 오류 판정 회귀 테스트
   ├─ test/review-loop.test.js # run-review-loop.sh 회귀 테스트 (하위 스크립트·gh 스텁, 네트워크 불필요)
   ├─ test/review-approve-ci-gate.test.js # 승인 알림 CI 게이트 회귀 테스트 (ci-state.js 스텁)
   ├─ test/attachments.test.js # 카드 첨부(이미지·문서) 인식 회귀 테스트 (fetch 스텁, 네트워크 불필요)
   ├─ test/agent-prompt.test.js # run-jira-agent.sh 프롬프트 지시 회귀 테스트 (plan 이 코멘트를 전부 읽는지)
   ├─ test/office.test.js      # docx·xlsx·pptx 변환 테스트 (실제 zip 컨테이너를 만들어 검증)
   ├─ test/epic-loop.test.js   # 에픽 연속 개발 순수 로직(단계 판정·다음 태스크·제안 답변 채택) 테스트
   ├─ test/sentry.test.js      # Sentry 자동 처리 순수 로직 테스트
   ├─ test/slack-actions.test.js # Slack 버튼 블록 생성(한 줄 5개·최대 10개)·payload 디코드·권한 판정·카드 다시 시도/선택 버튼 테스트
   ├─ package.json
   ├─ public/index.html        # React 대시보드 (CDN)
   ├─ public/console.html      # 오토파일럿 콘솔 화면(요소 ID 는 연동 규격)
   ├─ public/devices.html      # 실행 장비 관리 화면(/devices)
   ├─ projects.json            # 프로젝트 목록(설정) (gitignore)
   ├─ project-credentials.json # 프로젝트별 토큰, 권한 600 (gitignore)
   ├─ config.json/credentials.json  # (레거시) 최초 1회 projects.json 으로 마이그레이션
   └─ README.md
```

---

## 10. 보안

- `work.env`, `dashboard/config.json`, `dashboard/credentials.json`, `*.log`, `repos/`, `node_modules/`는
  `.gitignore`로 커밋에서 제외됩니다.
- `credentials.json`은 로컬 평문 저장(권한 600). 공용 PC에서는 사용을 피하세요.
- 대시보드는 기본으로 **모든 주소에서 접속을 받고 인증이 없습니다**(사내망의 누구나 열 수 있음). 특히 [오토파일럿 콘솔](#76-오토파일럿-콘솔--대화로-제어-에이전트-앱-연동)은 이 PC 사용자 권한으로 엔진(claude, 권한 모드는 사용자 설정)을 실행시키므로, 믿을 수 없는 네트워크에서는 `HOST=127.0.0.1` 또는 `CONSOLE_TOKEN` 을 켜세요. 인터넷에 포트를 직접 열지 마세요(필요하면 인증이 있는 터널).
- [실행 장비](#77-실행-장비--사내-기기에서-빌드--테스트)는 이 맥의 SSH 키로 사내 기기에 접속합니다. 받는 주소는 사설 IP · `*.local` 뿐이고, 호스트 키는 화면에서 지문을 확인한 뒤에만 신뢰하며, 사양 수집 · 지표 수집은 고정 스크립트만 보냅니다. 원격 실행(`POST /api/devices/:id/run`)은 기기에서 임의 명령을 돌리므로 **이 맥 안(루프백)에서 온 요청만** 받고, 프록시 헤더(`X-Forwarded-For`)가 붙은 요청은 거절합니다. 동기화 원본은 `repos/` 아래 작업 폴더로 제한합니다. 대시보드에 인증이 없으므로 사내망의 누구나 기기 추가 · 수집 · 작업 중지는 할 수 있다는 점에 유의하세요.
- Sentry 자동 처리의 환경 접근 정보(`env-access/`)는 로컬 평문(권한 600, gitignore)이며 Jira·PR 로 나가지 않습니다. 에이전트에게는
  '조회·재현만' 을 지시하지만 **프롬프트 지시일 뿐 기술적 차단이 아니므로**, 특히 prod 는 반드시 **읽기 전용 계정**으로 등록하세요.
- `work.env`는 대상 repo로 복사되므로, 대상 repo의 `.gitignore`가 해당 파일명을 막는지 확인하세요(이중 안전).
- 추가로 매 실행 시 clone 의 `.git/info/exclude` 에 env 파일명과 `.env` 가 자동 등록되어, 대상 repo `.gitignore` 설정과 무관하게 로컬에서 추적/커밋이 차단됩니다(claude 프롬프트 지시에 의존하지 않는 구조적 방어).

---

## 11. 트러블슈팅

- **콘솔 세션 드롭다운이 한참 비어 있음:** 로컬 세션 목록은 `~/.claude/projects` 의 세션 파일(수천 개, 대부분 헤드리스 실행)을 열어 대화형 세션만 고르느라 첫 조회가 20초 안팎 걸립니다. 파일별 정보를 수정 시각 기준으로 캐시해 두 번째부터는 0.1초 안에 오고, 화면은 콘솔 대화 목록을 먼저 그린 뒤 세션 목록이 오면 다시 그립니다. 서버를 재시작하면 첫 조회만 다시 느립니다.

- **build · 리뷰 반영이 시작 직후 `exit 1` 로 중단(2026-12-21 17:28~17:56):** 배정 응답에 8번째 칸(에이전트 실행 여부)을 더하면서, 그 칸이 비면 `$(...)` 가 끝 빈 줄을 지워 `read` 가 EOF 로 실패하고 `set -e` 로 러너가 끝났습니다(에이전트 기기에 배정된 카드만 정상). 읽기 묶음 뒤에 `|| true` 를 붙여 고쳤고 회귀 테스트(`test/device-agent.test.js`)를 두었습니다. 그 시간에 멈춘 카드는 「이 카드 다시 시도」로 이어 가면 됩니다.

| 증상 | 원인 | 해결 |
|------|------|------|
| 서브 기기가 비어 있는데 카드가 「실행 장비: 없음 — 맞는 기기 없음 — none, tool:… 필요」로 메인 디바이스에서만 돈다 | plan 이 `REQUIRES: none (설명…)` 처럼 none 뒤에 설명을 붙이면 예전 해석기가 `none` 을 조건 이름으로 읽어, 그 능력을 가진 기기가 없다고 판정했다 | `parseRequires` 가 굵게 표시 · 괄호 설명을 걷어 내고, 맨 앞이 `none` · `없음` · `-` 이면 조건 없음으로 본다(2026-12-22). 대시보드 재시작 뒤 다음 build 부터 적용 |
| 대시보드에서 work.env "불러오기" 안 됨 | 서버가 옛 코드로 실행 중 | 서버 재시작(`npm start`) + 브라우저 하드 리프레시 |
| `claude: command not found` (루프 로그) | nohup 환경 PATH 문제/미설치 | `which claude` 확인, PATH 보정 또는 절대경로 |
| 카드 조회 에러 | Atlassian 이메일/토큰 미설정 | 자격증명 입력 |
| build가 매번 SKIP | 담당자 답변 코멘트 없음 | 카드에서 질문에 답변 |
| 상태가 DEV COMPLETED로 안 바뀜 | 워크플로우에 해당 transition 없음 | Jira 워크플로우 확인, 로그의 사유 확인 |
| 루프가 같은 카드 반복 처리 | plan 라벨/완료 상태 미반영 | 라벨/상태 전환이 됐는지 카드 확인 |
| 카드에 `claude-failed` 라벨이 붙음 | 연속 `MAX_RETRIES`회 실패 | 카드 코멘트의 오류 요약 확인 후 수동 처리, 재시도하려면 라벨 제거 + `repos/.state/<KEY>.fail` 삭제 |
| 카드 등록 시 "유효한 상위 업무를 선택하세요" | 상위-자식 계층 불일치(상위는 한 단계 위여야: 에픽>작업>하위작업) | 작업/스토리(레벨0) 하위로 두려면 이슈 타입을 '하위 작업'으로, 에픽(레벨1) 하위로 두려면 이슈 타입을 '작업' 등으로 두고 상위에 에픽 키 지정. 대시보드가 계층을 사전 검증해 안내합니다 |
| 대시보드 "중지됨"인데 실제 도는 중 | (해결됨) pidfile 기반 추적 | 백엔드 재시작 시 pidfile 로 자동 복구됨. 그래도 안 맞으면 `loop-*.pid` 의 pid 생존 여부 확인 |
| 작업은 됐는데 처리 이력에 안 남음 | (해결됨) stream-json 경로에서 `PIPESTATUS[1]` 을 세미콜론으로 나눠 읽어 `set -u` 로 record_history 전에 스크립트가 죽던 버그 | 수정됨(PIPESTATUS 를 배열로 1회 캡처). 과거 누락분은 `history.jsonl` 에 수동 보강 가능 |
| build 가 3회 연속 `PR 없이 종료됨 → 미완료` 로 실패하고 `claude-failed` 가 붙음. 로그에는 "요구 변경이 이미 develop 에 반영돼 있어 PR 로 올릴 내용이 없다" (EKYB-1046) | build 프롬프트가 "PR 이 0건이면 비정상 종료"만 알아서, 이미 끝난 카드는 PR 을 만들 수 없어 매번 실패했다. 상태 변경도 금지라 카드가 그대로 남아 재시도됐다 | (해결됨) 프롬프트에 **'이미 반영됨' 예외**를 둔다 — 반영 커밋과 확인 기준을 테스트로 확인했을 때만 `ALREADY_IMPLEMENTED:` 마커를 출력하고, 스크립트는 `already-done` 으로 분류해 대시보드가 근거 코멘트와 함께 **완료로 자동 전환**한다. 일부라도 남은 작업이 있으면 마커를 쓰지 않고 구현한다. 판단이 틀렸으면 상태를 되돌리면 된다 |
| 에이전트가 테스트 도중 `Exit code 137` 로 죽고 '리뷰 반영 실패'로 에픽이 멈춤. 같은 시각 다른 세션이 `pkill -f "playwright test e2e/regression.spec.ts"` 를 실행 (AML-523) | 엔진에 프롬프트를 명령줄 인자로 넘겨, 프로젝트 규칙(agentRules)에 적힌 명령 예시가 프로세스 명령줄에 그대로 있었다. `pkill -f` 는 명령줄 전체를 보므로 에이전트 엔진까지 맞혔다 | (해결됨) claude 엔진은 프롬프트를 표준입력으로 받는다(`lib-engine.sh`). codex · gemini 는 여전히 인자로 받으니 다른 세션에서 `pkill -f` 대신 pid 로 끈다 |
| PR 을 만들지 않는 확인 카드(Release 결과 대기 등)가 대기 중인데도 `claude-failed` 라벨 · 담당자 멘션 실패 코멘트 · Slack ❌ 가 나감 (AML-514, 7/3) | 대기 표시로 끝난 build 도 'PR 없이 종료됨 → 미완료'로 세어, 대기했다 깨어날 때마다 `.fail` 이 쌓였다. 에픽 러너는 같은 출력을 대기로 처리해 화면에는 대기와 실패가 함께 보였다 | (해결됨) 대기 표시 줄이 있으면 `parked` 로 분류해 실패 횟수에 넣지 않는다. 이미 붙은 `claude-failed` 는 라벨을 떼고 `.state/<KEY>.fail` 을 지운다 |
| build 가 PR 없이 "성공"으로 기록됨 | claude 가 작업을 백그라운드로 미루고 PR 없이 턴 종료 | (해결됨) build 는 **PR URL 이 없으면 success 로 인정하지 않고 `incomplete`(재시도 대상)** 로 처리. build 프롬프트에 "동기 완료, 미루기 금지, PR 없으면 비정상 종료" 명시 |
| build 를 여러 번 돌려도 계속 실패(PR·완료 안 됨). 로그 마지막이 "set up a fallback wakeup … Waiting" 또는 "Waiting synchronously … before proceeding to commit/PR" | **긴 테스트/빌드**(예: `./gradlew test` 전체 스위트)가 **Bash 도구 기본 120초 제한을 넘겨 하네스가 자동으로 백그라운드로 전환** → 모델이 `Monitor`/대기 waiter(`run_in_background`)로 "기다렸다가 커밋·PR 하겠다"며 턴 종료. 하지만 `claude -p`(헤드리스 1회)는 턴이 끝나면 프로세스가 즉시 종료되고 백그라운드 작업·waiter 는 재개되지 않아, 변경이 커밋·푸시·PR 되지 못한 채 유실됨(스크립트는 PR 없음 → `incomplete`/`.fail`) | (해결됨) build·rework 프롬프트에 **`run_in_background`·`ScheduleWakeup`·`Monitor`·waiter·백그라운드 프로세스 금지**에 더해, **오래 걸리는 테스트/빌드는 Bash `timeout` 을 넉넉히(최대 600000ms=10분) 지정해 포그라운드로 한 번에 끝내라**(120초 자동 백그라운드 회피)고 명시. 이미 백그라운드로 넘어갔으면 취소 후 더 큰 timeout 으로 재실행, 10분으로도 부족하면 변경 영향 모듈/클래스 단위로 좁혀 포그라운드 검증. 클론은 매 실행 `reset --hard`+`clean -fd` 로 청소되므로 남은 dirty 변경은 재실행 시 자동 정리됨 |
| PR 에서 "This branch cannot be rebased due to conflicts" · merge/Rebase 버튼 비활성화 | 자동화가 base(main)와 충돌하거나 뒤처졌을 때 **base 를 브랜치로 `git merge` 해서 해소** → 브랜치에 **merge 커밋**이 생김. GitHub 는 merge 커밋이 있는 브랜치를 'Rebase and merge' 할 수 없어 버튼을 막고, 실제 base 충돌 시엔 모든 merge 버튼이 비활성화됨 | (해결됨) **예방**: build·rework 프롬프트에 **"브랜치 위생 — base 를 브랜치로 merge 금지, `git rebase origin/<base>` 만 사용, merge 커밋 만들지 말 것"** 명시(rebase 후 `--force-with-lease` push). **복구**: PR 목록(카드 상세·연속 개발 패널)의 `⚠️ base 충돌` PR에 **"충돌 해소·재푸시"** 버튼 · Slack 알림의 같은 버튼 → 그 PR 브랜치를 base 위로 rebase·충돌 해소·검증 후 force-push 해 선형·병합가능 상태로 되돌리고 **승인 무효화 후 재리뷰**까지 이어간다. 
| 처리 이력 "PR 브랜치" 열이 비어 있음(`–`) | (해결됨) 브랜치 추출이 `feature/` 접두사로 고정돼 `feat/`·`fix/` 등 다른 접두사 브랜치를 못 잡음 | 수정됨: PR URL 로 `gh pr view --json headRefName` 을 조회해 실제 head 브랜치 기록(접두사 무관), merge 경로도 동일. 과거 누락분은 PR URL 로 역산해 `history.jsonl` 백필 가능 |
| build 후 카드 본문 이미지가 깨짐(Jira·대시보드 모두 안 보임) | (해결됨) 완료 내역을 추가할 때 claude 가 설명을 markdown 으로 읽고 통째로 다시 써넣어, 붙여넣은 이미지 media 노드가 죽은 `external blob:` 참조로 재인코딩됨 | 수정됨: 완료 요약은 `SUMMARY_FILE` 에 저장하고 `append-summary.js` 가 설명 ADF 에 직접 append(기존 이미지/노드 보존). **단, 이미 깨진 blob 이미지는 복구 불가 — 작성자가 카드에 이미지를 다시 첨부해야 함** |
| 에픽 연속 개발에서 리뷰 루프가 회차를 다 쓰는데 **PR 의 CI 가 한 번도 끝까지 돌지 않음** — 리뷰 코멘트마다 `CI 가 아직 대기 중이라 승인 보류`, Actions 에는 같은 브랜치 CI·Release 실행이 연달아 `cancelled` (AML-21) | (해결됨) 리뷰가 CI 진행 중에 돌아 'CI 대기' 로 미승인 → 반영이 사소한 지적까지 고쳐 push → `concurrency.cancel-in-progress` 가 도는 CI 를 취소하는 순환 | 수정됨: 승인 루프가 재리뷰 직전에 CI 확정을 기다리고 그 판정을 프롬프트에 넣는다(`REVIEW_LOOP_CI_WAIT_MIN`, [4.3c](#43c-run-review-loopsh-승인까지-반복-루프--대시보드-승인까지-루프)). 미확정이 길면 CI 를 이유로 승인을 미루지 않는다 |
| 리뷰 승인 루프가 **2회차에서 항상 멈춤** — Slack `⏸ … 2/5회차 — 카드가 이미 처리 중이라 중단`, 직전 로그에 `PR 생성 완료 → 리뷰 승인 루프 시작` + `SKIP: … 리뷰 승인 루프가 이미 실행 중입니다(lock)` | (해결됨) 대시보드가 최상위 build 의 env 에 넣은 `REVIEW_LOOP_AFTER=1` 이 자손 프로세스에 상속돼, 루프가 2회차에 부른 rework(`run-jira-agent.sh build`)가 **반영에 성공한 뒤 승인 루프를 또 띄움** → 중첩 실행이 루프 락에 막혀 `SKIP:` 을 찍고, 부모 루프의 `grep "^SKIP: "` 가 이를 **자기 카드 락 스킵으로 오인**해 중단. 반영은 이미 성공했으므로 재리뷰만 유실됨 | 수정됨: ① 루프가 하위를 부를 때 `REVIEW_LOOP_AFTER`/`REVIEW_AFTER`/`REVIEW_FIRST` 를 비우고 `IN_REVIEW_LOOP=1` 주입 ② `run-jira-agent.sh` 는 `REWORK`/`IN_REVIEW_LOOP` 이면 루프를 띄우지 않음 ③ 스킵 판정을 `SKIP: [KEY] 이미 처리 중(lock)` / `SKIP: awaiting answers` 정확 매칭으로 좁힘. 중단된 카드는 PR 목록의 `🔁 승인까지 루프` 로 이어서 진행 |
| 카드에 붙인 **docx·xlsx·pptx 요구사항이 추론에 반영되지 않음**. 로그에 `읽을 수 없어 제외: 요구사항.docx` | (해결됨) 오피스 파일은 압축된 XML 바이너리라 `Read` 로 열어도 의미 있는 텍스트가 나오지 않아 다운로드 대상에서 빼고 있었다 | 수정됨: `lib-office.js` 가 **텍스트로 변환**해 `<이름>.docx.txt` 로 넘긴다(docx=문단, xlsx=시트별 TSV, pptx=슬라이드별). 서식·이미지·차트는 빠지고 본문 텍스트만 들어간다. 구형 `.doc/.xls/.ppt` 와 암호화 파일은 여전히 제외 |
| **plan/build 가 카드 본문 이미지를 인식하지 못함**(스크린샷·UI 시안을 못 본 채 작업). 로그에 `카드 첨부 인식` 줄이 없음 | (해결됨) 첨부 다운로드가 `run-cycle.js`(스케줄 루프 전용) 안에만 있어서, **대시보드 '단건 즉시 실행'·승인 루프의 rework/재리뷰**처럼 `run-cycle` 를 거치지 않는 경로는 `CARD_IMAGES`/`CARD_DOCS` 가 비어 프롬프트에 첨부가 아예 주입되지 않았다 | 수정됨: 다운로드 로직을 `lib-attachments.js` 로 분리(모듈+CLI 겸용)하고, `run-jira-agent.sh`·`run-review.sh` 가 첨부 env 가 비어 있으면 **직접 CLI 로 받아 채운다**. 스케줄 루프는 종전대로 `run-cycle` 가 미리 넣어주므로 중복 다운로드 없음 |
| 에픽이 ci 단계에서 `CI 수정 반복 5회 후에도 정리되지 않았습니다` 로 멈춤. 모든 작업이 `actions/checkout` 에서 `403` (AML-12) | 조직(AlcheraInc)에 IP 허용 목록이 켜져 있어 GitHub 호스티드 러너(`ubuntu-latest`)가 레포를 받지 못한다. 코드 문제가 아니라 CI 수정 에이전트가 고칠 수 없다 | 워크플로 `runs-on` 을 사내 러너 `[self-hosted, Linux, X64, alchera, al2023, default]` 로 바꾼 뒤 [이어서 진행]. 새 워크플로를 만드는 프로젝트는 설정 **프로젝트 규칙**에 이 라벨을 적어 두면 에이전트가 처음부터 사내 러너로 만든다 |
| 에픽이 ci 단계에서 windows-native 실패로 멈춤. 로그에 `기본 위치 밖에 이 사용자용 AML Lite 설치본이 있어 무인 설치가 그 자리에 덮어 깔립니다: C:\amlqa\AML-Lite` (AML-838 #761, 12/22) | 사내 Windows 러너 PC(DESKTOP-TKC9RS2 = 실행 장비 「윈도우노트북」)에 사람이 쓰던 QA 설치본이 '이 사용자용'으로 남아 Release 사전 점검이 멈춘다. 코드 문제가 아니다 | aml-lite `docs/runbooks/release.md` '사내 Windows 러너' 대로 그 PC 에서 `AML-Lite.exe` 를 끄고 `C:\amlqa\AML-Lite\Uninstall AML-Lite.exe /S`(자료 폴더는 남음) → `gh run rerun <Release 실행> --failed`. QA 는 다른 계정 · PC 에서 |
| 에픽이 `plan 이 끝났지만 claude-planned 라벨이 없습니다` 로 멈춤. plan 로그에는 `SKIP: … 기록 카드라 건너뜁니다` (PO-148) | 에픽 prepare 가 기록용 카드에도 `claude-work` 를 붙였고, plan 에이전트는 카드 본문의 '작업 대상 아님'을 보고 스스로 건너뛰었다. 러너는 SKIP 을 구분하지 못해 일반 메시지로 멈췄다 | (해결됨) 중단 사유에 SKIP 사유가 그대로 나온다. 작업 대상이 아닌 카드에는 `claude-skip` 라벨을 붙이면 에픽·탐지 모두 건너뛰고, 그 카드만 남았으면 에픽은 완료로 끝난다. 이미 멈췄다면 라벨을 붙이거나 완료 처리한 뒤 [이어서 진행] |
| 에픽이 `adopt: plan 질문에 '💡 제안:' 답변이 없어 자동 채택할 수 없습니다` 로 멈추고 [이어서 진행]을 눌러도 곧바로 다시 멈춤. 카드에는 plan 의 「질문 없음 — 구현 준비 완료」 코멘트만 있음 (PO-145) | plan 이 질문 없이 끝나면 `claude-answered` 를 사람이 붙이도록 안내만 하는데, 에픽의 adopt 는 제안 답변만 찾아 '답변 없음'으로 판정했다 | (해결됨) adopt 가 「질문 없음」 코멘트(그 뒤 제안 질문 코멘트가 없을 때)를 인식해 `claude-answered` 를 붙이고 build 로 넘어간다(`lib.planHasNoQuestions`) |
| 실행 중인 에픽이 **'중단됨'으로 보이고, [이어서 진행]을 누를 때마다 1~2초 만에 다시 중단**. 로그에는 카드마다 `SKIP: [KEY] 이미 처리 중(lock)` 과 `build 가 끝났지만 PR 표시(claude-pr 라벨)가 없습니다` 가 반복 (EKYB-951) | 에픽을 **중지한 뒤 6초 안에 [이어서 진행]** 을 누르면, 중지 API 의 6초 강제 정리가 **새 러너의 락까지 지웠다**. 락이 없으니 대시보드는 살아 있는 러너를 중단으로 보고, 재개할 때마다 복제 러너가 떠 카드 락에 막혀 곧장 '중단'을 기록하며 락을 또 지웠다 | (해결됨) 강제 정리는 락 pid 가 중지한 러너이거나 죽은 프로세스일 때만 락을 지운다. 이미 이 상태라면 살아 있는 러너 pid 로 `repos/.state/<EPIC>.epic.lock/` 디렉터리와 `<EPIC>.epic.lock.pid`·`.phase`(`epic`) 를 다시 만들면 '진행 중'으로 돌아온다 |
| 대기 표시(`WAIT_UNTIL`)로 끝난 build 가 **다른 카드의 PR 에 리뷰 루프를 돌리고** 반영 실패로 에픽이 `build 가 끝났지만 PR 표시(claude-pr 라벨)가 없습니다` 로 멈춤 (AML-828 → AML-838 의 #761, 12/22) | build 결과에서 PR 을 답 속 GitHub PR 주소로 모았다. 에이전트가 "겹치는 다른 에픽 마무리 PR #761 이 있어 기다린다"고 그 주소를 적자 #761 을 자기 PR 로 잡아 `success` 로 분류하고 `REVIEW_LOOP_AFTER` 리뷰 루프를 #761 에 돌렸다 | (해결됨) 새 PR 을 만드는 build 는 모은 주소를 `card_own_prs`(`lib-pr.sh`)로 걸러 **head 브랜치나 제목에 카드 키가 있는 PR 만** 결과로 본다(조회 실패한 주소는 남김). 남는 PR 이 없으면 대기 표시대로 `parked` 가 된다. rework · 충돌 해소 · CI 수정은 대상 PR 이 정해져 있어 거르지 않는다 정기 리뷰 루프(`run-review.sh`)도 대상 PR 을 지정받지 않았으면 `gh pr list --search <KEY>` 결과 중 head 브랜치나 제목에 키가 있는 PR 만 고른다(본문 언급만으로는 리뷰 · 반영 대상이 되지 않음). 대상 PR 을 지정받은 실행(`REVIEW_ONLY_NUM`)은 그 PR 그대로 |
| 리뷰 승인 루프가 `⏸ 반영할 새 피드백이 없어 진전 없음, 사람 확인 필요` 로 끝났는데, rework 로그에는 **권한 거부로 반영 실패**(예: `addCommentToJiraIssue` 가 auto mode 분류기에 막힘)가 적혀 있음 (PHYS-411) | 실패를 알리는 문장 속 `NO_REWORK_NEEDED` 언급을 마커로 잡아 무변경(`noop`)으로 분류했다. 엔진은 '비정상 종료'를 종료코드로 표현할 수 없어 실패 신호도 없었다 | (해결됨) 무변경 마커는 줄 전체일 때만 인식하고, 실패는 `REWORK_FAILED: <사유>` 마커로 받아 `failed` 로 분류해 알림에 사유를 싣는다. 권한 거부가 원인이면 `~/.claude/settings.json` 의 `permissions.allow` 에 해당 도구(예: v2 커넥터 `mcp__claude_ai_Atlassian_MCP__addOrEditJiraIssueComment`, v1 은 `…Atlassian_Rovo__addCommentToJiraIssue`)를 추가한 뒤 리뷰 루프를 다시 돌린다 |
| 에픽이 `중단: <KEY> · build: build 가 답변 대기로 스킵됐습니다` 로 멈췄는데 카드에는 답변(또는 에픽의 제안 채택 코멘트)과 `claude-answered` 라벨이 있음. 빌드 로그에 'Atlassian 연결 인증 필요' (AML-129) | Atlassian 커넥터가 끊긴(재연결·v1→v2 교체 중) 사이에 돈 단계라 에이전트가 Jira 를 못 읽었다. build 는 진입 게이트를 확인할 수 없어 `SKIP: awaiting answers` 로 끝내고, 이 사유는 자동 재시도 대상이 아니다. 같은 시점 plan 은 마지막 `claude-branched` 라벨을 못 달 수 있다 | 커넥터를 다시 인증한 뒤 빠진 라벨을 달고 에픽을 [이어서 진행]한다. 진행 중이던 다른 카드의 Jira 코멘트·전환 누락도 확인한다. 커넥터를 v2 로 바꿨으면 `permissions.allow` 의 도구 이름도 새 이름으로 추가한다 |
| 에픽이 `중단: <KEY> · approve: 리뷰 승인이 남았습니다` 로 멈췄고, rework 로그에 `REWORK_FAILED: … Artifact 다시 게시가 권한 검사에 거절됨`(사유 Unsanctioned Communication) (AML-166) | 리뷰가 '문서 Artifact 재게시 누락'을 규칙 위반으로 미승인했는데, rework 의 Artifact 게시가 auto mode 분류기에 막혔다. 같은 게시도 실행마다 통과·거절이 갈린다. 이 중단 사유는 '사람 확인 필요'라 자동 재시도하지 않는다 | `~/.claude/settings.json` 의 `permissions.allow` 에 `Artifact` 를 추가한다(게시·삭제·공유 변경 전체가 허용됨에 유의). 이미 멈춘 에픽은 [이어서 진행] 하면 rework 부터 다시 돈다 |
| 연속 개발 패널의 '추가 동시 실행'(또는 대기 분·재시도 횟수)을 바꿔도 잠시 뒤 이전 값(0)으로 돌아감 | 패널이 5초마다 실행 상태를 다시 읽으며 숫자 칸을 서버 값으로 덮었다. 입력 후 칸을 벗어나기(blur) 전에 폴링이 돌면 칸이 옛 값으로 바뀌고, 이어지는 blur 가 그 옛 값을 다시 저장했다 | (해결됨) 포커스가 있는 숫자 칸은 폴링이 덮지 않고, 칸을 벗어나거나 Enter 를 누를 때 저장한다 |
| 에픽 자동 재시도가 바로 실패하고 `loop-epic.log` 에 `RESUME(...): <EPIC> [다른 프로젝트]` 다음 `대상 repo 가 프로젝트에 없습니다` 가 찍힘 (PHYS-491 이 `[ekyb]` 로, AML-164 도 `[ekyb]` 로 재시작) | 여러 프로젝트가 같은 `cloneBase`(상태 폴더)를 쓰면 `retryPausedEpics` 가 프로젝트를 돌 때 남의 에픽 상태 파일도 보고, 먼저 만난 프로젝트로 재시도를 띄웠다 | (해결됨) 실행 기록의 `project` 와 같은 프로젝트에서만 재시도한다(`lib.epicOwnedBy`). 기록에 프로젝트가 없는 옛 기록은 예전처럼 처리 |
| 리뷰 승인 루프가 **1회차에서 `❌ 리뷰 반영 실패로 중단`**(exit 1). 로그에는 반영할 게 없다는 정상 판단(`PR 없이 종료됨 → 미완료(재시도 대상)`)만 있음 | (해결됨) 직전 회차가 **이미 반영·push 를 끝낸 뒤 재리뷰 전에 루프가 죽은** 상태에서 다시 돌리면, rework 가 고칠 게 없어 PR 을 갱신하지 않는다. 그런데 rework 프롬프트가 "PR 을 하나도 갱신하지 못했으면 비정상 종료"라고만 지시했고 스크립트도 `PR URL 없음 → incomplete` + `exit 1` + `.fail` 증가로 처리해, **정상 무변경이 실패로 둔갑**했다 | 수정됨: rework 프롬프트에 종료 규칙을 둘로 분리(반영할 새 피드백 없음 → `NO_REWORK_NEEDED` 출력 후 **정상 종료** / 반영할 PR 없음·반영 실패 → 비정상 종료), 스크립트는 이를 `noop` 으로 분류(exit 0, `.fail` 초기화), 승인 루프는 무변경 회차를 **재리뷰로 넘겨 판정**하고 **2회 연속**일 때만 사람 확인으로 종료. 오탐으로 쌓인 `repos/.state/<KEY>.fail` 은 삭제하면 됨 |
| build 완료인데 카드 설명에 '완료 내역' 이 안 기재됨 | (해결됨) ① `set -u` 환경에서 append 단계가 `${JIRA_SITE}` 를 기본값 없이 참조해 변수 미설정 시 그 줄에서 스크립트가 죽음 ② 대시보드 단건 실행(`scriptEnv`)이 `JIRA_SITE`·`ATLASSIAN_EMAIL`·`ATLASSIAN_TOKEN` 을 주입하지 않아 자격증명이 비어 append 가 생략됨 | 수정됨: append 블록의 모든 변수 참조를 `${VAR:-}` 로 안전화 + `scriptEnv`(단건 실행)에도 Jira REST 자격증명 주입. 누락된 과거 카드는 '리뷰 반영(rework)' 재실행으로 요약 재생성·기재 가능 |
| 대시보드 버튼이 **"정리 중…"·"등록 중…" 상태로 영구 고착**(에러 토스트도 안 뜨고 버튼은 계속 disabled) | (해결됨) 프론트 `api` 헬퍼가 `fetch(...).json()` 을 그대로 반환해, **백엔드가 죽었거나 응답이 JSON 이 아니면 Promise 가 reject** → 호출부의 `await` 가 throw 되어 뒤따르는 `setRefining(false)`·`setCreating(false)` 등이 실행되지 않음 | 수정됨: `request()` 헬퍼가 네트워크 실패·비 JSON 응답을 서버 에러와 같은 `{ ok:false, message }` 로 정규화(**절대 reject 하지 않음**) + 로딩 플래그를 쓰는 핸들러(정리·카드등록·답변등록·상세조회·고도화·반영)를 `try/finally` 로 감쌈. 회귀 테스트 `dashboard/test/frontend-api.test.js` |
| **카드 상태 목록에 카드가 1건만 보임**(원래 수십 건) | (해결됨) `활성화된 작업` 패널에서 카드로 점프할 때 **검색창에 그 카드 키를 써넣어** 목록이 1건으로 필터된 채 유지됐다. 사용자는 검색창을 봐야만 이유를 알 수 있었다 | 수정됨: 점프는 검색어를 건드리지 않고 **대상 카드가 있는 페이지로만 이동**한다(`cardJumpPage`). 옛 동작으로 필터가 남아 있으면 검색창을 비우면 된다 |
| 카드 상세에 **💡 제안 답변 패널이 안 보임** | plan 코멘트에 `제안:` 줄이 없음(옛 카드이거나 엔진이 형식을 안 지킴) | plan 을 다시 실행하면 제안이 포함된 코멘트가 새로 달린다. 파서는 `제안:` 으로 시작하는 줄만 인식한다(번호·불릿·`💡` 유무는 무관) |

---

**대화 정리.** 세션 목록에는 보관 안 된 대화만 보인다. 끝난 대화는 `CONSOLE_AUTO_ARCHIVE_HOURS`(기본 6시간) 뒤 자동으로 보관되고(정기 조회처럼 한 번 묻고 끝나는 대화가 쌓이지 않게), 화면의 「이 대화 보관」(`#console-archive`)·「끝난 대화 모두 보관」(`#console-archive-done`, 지금 대화는 남김)·「보관함 보기」(`#console-show-archived`)로 손으로도 정리한다. 보관된 대화에 다시 보내면 목록으로 돌아온다. 보관된 지 `CONSOLE_RETENTION_DAYS`(기본 7일) 지난 대화는 하루 정리에서 지운다. manifest 1.3.

### PR 검색이 다른 카드의 PR 까지 끌어옴 (해결)

`gh pr list --search <KEY>` 는 제목·브랜치뿐 아니라 **PR 본문까지 전문 검색**한다. 자동화가 PR 본문에
후속/관련 이슈 키를 적으면(예: EKYB-819 의 PR 본문이 EKYB-820 을 언급) 그 PR 이 **EKYB-820 의 PR 로도 잡힌다**.

증상: 아직 PR 이 없는 카드의 PR 목록에 형제 카드의 PR 이 보이고, 더 나쁘게는
① **일괄 병합**이 형제 카드의 열린 PR 까지 병합하고, ② **카드 완료 판정**(`maybeFinalizeCard`)이
'병합된 봇 PR ≥1 · 열린 봇 PR 0' 을 만족해 **자기 PR 도 없는 카드를 완료 처리**할 수 있다.

해결: `lib.prBelongsToCard(pr, key)` — 자동화는 브랜치를 `feat/<KEY>-…`, 제목을 `… (<KEY>)` 로 만들므로
**브랜치 또는 제목에 키가 있는지**로 그 카드의 PR 인지 판정한다. 적용 지점:
`maybeFinalizeCard`(완료 판정) · `/api/cards/:key/merge` 의 **일괄 병합 기본 대상**(개별 지정 병합은 사용자가 명시한
PR 이므로 그대로) · 에픽 러너의 `approve` 단계 · `/api/cards/:key/prs?strict=1`(에픽 패널 병합 목록).
카드 상세의 PR **표시** 목록은 사람이 만든(키가 제목/브랜치에 없을 수 있는) PR 도 보이도록 기존대로 둔다.

### 고른 적 없는 repo 가 연속 개발에 딸려온다

세 가지 원인이 겹쳐 있었다(전부 수정됨).

1. **[이어서 진행]은 체크박스를 무시한다** — 재개는 상태 파일의 `repos`(시작 시점 값)를 쓴다. 그런데
   중단 상태에서 체크박스가 조작 가능해서, 해제한 값이 화면에 남아 반영된 것처럼 보였다(폴링은 사용자가
   건드린 뒤로는 덮어쓰지 않는다). → 중단 상태에서도 **잠그고**, 바꾸려면 '다른 repo 로 새로 시작' 으로
   명시적으로 새 실행을 만들게 했다(4.4).
2. **스테일 `repo_*` 라벨** — `prepare` 가 라벨을 추가만 해서, 이전 실행이 붙인 `repo_<name>` 이 카드에
   남았다. 러너 자신은 `CARD_REPOS` 를 쓰므로 영향이 없지만, **카드 단위 경로**(`run-cycle.js` 의 예약
   plan/build 루프 · 대시보드 개별 카드 실행)는 `lib.cardRepos` 로 **라벨에서** 대상 repo 를 정하기 때문에
   뺀 repo 가 계속 딸려왔다. → **태스크 진입마다** 이번 실행에 없는 `repo_*` 를 **제거**한다(`syncTaskLabels`). `prepare` 단계에만
   두면 이미 `claude-work` 가 붙어 `prepare` 를 건너뛰는 카드 — 정확히 문제가 생기는 그 카드 — 가 빠진다.
   이미 완료된 카드의 라벨은 그대로 남으니, 과거 실행의 잔재는 필요하면 사람이 정리한다.
3. **빈 `EPIC_REPOS` 가 '전체' 로 해석됐다** — 상태 파일이 낡거나 깨져 `repos` 가 비면 재개가 조용히 전
   repo 로 번졌다. → 러너와 대시보드 양쪽에서 **빈 목록을 거부**한다(5장 `EPIC_REPOS`).

### JQL 의 `issuetype` 은 지역화된 표시 이름으로 매칭되지 않는다

Jira JQL 에서 `issuetype = "워크스트림"` / `issuetype = "에픽"` 은 **에러 없이 0건**을 돌려준다.
`issuetype = Epic`(영문 canonical 이름) 은 에픽을 쓰는 프로젝트에서만 맞고, 그 계층을
다른 이름으로 부르는 프로젝트(PHYS 의 '워크스트림')에서는 역시 0건이다.

증상: 워크스트림 프로젝트에서 **연속 개발 패널의 상위 카드 드롭다운이 비어 있어** 실행 자체를 시작할 수 없다.
(러너는 `parent = <KEY>` 로만 하위를 찾으므로 조회만 뚫리면 정상 동작한다.)

해결: 프로젝트 메타(`/rest/api/3/project/<KEY>` 의 `issueTypes`)에서 `hierarchyLevel === 1` 인 타입을
골라 **타입 id 로** 조회한다 — `lib.topLevelIssueTypes` / `lib.epicSearchJql`. 메타를 못 읽었을 때만
`issuetype = Epic` 으로 떨어진다. 표시 이름(`lib.epicTypeLabel`)은 화면·Slack 문구에 쓴다.

### 11.x 자동 병합이 `HTTP 200` 이라는 사유로 실패한다 / CI 가 빨간 PR 이 병합됐다

증상 ①: 에픽 러너가 `자동 병합 실패 — HTTP 200` 으로 중단된다. 200 은 성공 코드인데 실패로 뜬다.

원인: `HTTP 200` 은 **실패 사유가 아니라 사유가 비었을 때의 폴백 문구**다. 병합 API 가
`ok:false` 를 주면서 `message` 도 `errors[]` 도 비우면, 러너(`mergeViaDashboard`)가 상태코드를 대신 찍는다.
그 상황은 **병합 대상이 0건**일 때 생기는데, 실제 원인은 `listCardPRs` 가 `gh pr list --search` 의
**실패를 확인하지 않고 빈 배열로 삼킨 것**이었다(GitHub 검색 API 는 분당 30회 제한이라 호출이 몰리면
빈손으로 돌아온다). 실측: 13:39:56 에 러너가 "PR 1건"을 찾았고 7초 뒤 대시보드는 0건을 봤다.

해결: `listCardPRs` 가 `list.ok` 를 검사해 **조회 실패를 에러로 올린다**. 병합 API 는 대상이 없으면
왜 없는지를 `message` 에 담는다. 러너의 승인·CI 조회도 `ghJsonStrict` 로 실패를 던지고,
`await-merge` 폴링은 조회에 실패한 회차를 **아예 판정하지 않는다**(`pr-lookup-failed`).

증상 ②: CI 가 실패한 PR 이 자동 병합됐다.

원인: `shouldAutoMerge` 가 옵션·대기시간·리뷰 승인만 봤고 **CI 는 보지 않았다**.
`mergeable`/`mergeStateStatus` 를 조회해 담아두기만 하고 쓰지 않았으며,
`develop` 에 브랜치 보호가 없는 repo 에서는 GitHub 도 막지 않는다.

해결: `ci` 단계 신설([4.3e](#43e-ci-단계-ci-실패-자동-수정))로 병합 전에 CI 를 초록으로 만들고,
`shouldAutoMerge` 와 `/api/cards/:key/merge` 양쪽에 CI 게이트를 넣었다.
사람이 대시보드 확인창에서 CI 상태를 보고 진행을 고를 때만 `force` 로 넘어간다.

### 11.x 리뷰 승인 Slack 알림의 `[병합]` 버튼을 눌러도 병합되지 않는다 / 같은 알림이 두 번 온다

증상: `✅ 리뷰 승인 완료` 알림의 `[병합]` 을 눌렀는데 반영되지 않는다. 잠시 뒤 비슷한 알림이 또 오고,
그때 누르면 병합된다.

원인: 승인 알림을 **승인 마커만 보고** 보냈다(`run-review-loop.sh` · `run-review.sh`). 리뷰 승인은
PR 을 올린 직후에 끝나는데 **그 시점엔 CI 가 아직 돌고 있어**, 버튼이 병합 라우트의 CI 게이트
(`ci-pending`)에 막힌다. 두 번째 알림은 에픽 러너가 병합 대기에서 보내는 '병합만 남음'
(승인 + CI 통과) 알림이었고, 그건 조건을 다 채운 뒤라 눌렸다.

해결: 승인 알림을 **CI 확정 뒤로 옮겼다**([4.3f](#43f-리뷰-승인-알림의-ci-게이트-lib-notifysh)).
CI 가 도는 중이면 알림을 보내지 않고 백그라운드에서 확정을 기다린 뒤 1회만 보내며,
CI 실패·미확정이면 **병합 버튼을 붙이지 않는다**(막히는 버튼은 없는 게 낫다).
연속 개발 중에는 러너의 '병합만 남음' 알림 하나로 갈음해 중복도 없앴다.

### 11.x 연속 개발에서 병합 요청 알림이 카드마다 2건씩 온다

증상: `⏳ [에픽] 카드 PR 병합 대기 중 …` 과 `✅ … 리뷰 승인 + CI 통과. 병합만 남았습니다` 가 몇 초 간격으로
둘 다 `[병합]` 버튼을 달고 온다. 하나를 눌러 병합해도 다른 하나의 버튼은 그대로 남는다.

원인: `stepAwaitMerge` 가 진입하자마자 버튼 달린 `⏳` 를 보내고, 첫 폴링에서 이미 승인 + CI 통과면
'병합만 남음' 을 또 보냈다. 연속 개발은 approve 단계에서 승인을 받고 들어오므로 거의 매번 겹쳤다.

해결: 진입 안내를 첫 PR 조회 뒤로 미루고 `[병합]` 버튼은 '병합만 남음' 알림에만 붙인다(4.3d, `lib.awaitMergeEntryNotice`).

### 11.x 에픽이 'CI 체크 없음' 으로 통과한 뒤 CI 가 실패했는데 병합 대기에서 멈춰 있다

증상: `loop-epic.log` 에 `· ci ✓ … CI 체크 없음` → `승인 + CI 통과 → 병합 대기 알림` 이 찍혔는데, 몇 분 뒤 PR 의 CI 는
실패(나머지 잡은 `cancelled`)했고 러너는 `await-merge` 에서 `autoMergeState: "ci-failed"` 로 계속 대기한다(PHYS-279 · PR #188).

원인: ① GitHub 러너 대기열이 밀려 **워크플로 실행은 생겼지만 체크(잡)가 3분 넘게 등록되지 않았다**. `statusCheckRollup` 이
비어 있어 `none` 으로 보였고, 유예(3분)가 지나 'CI 없는 repo' 로 판정했다. ② `await-merge` 에는 **CI 실패를 처리하는 경로가 없어**
자동 병합만 막힌 채 무한 대기했다.

해결: ① 체크가 0건이면 head SHA 의 Actions 실행을 조회해 **대기·진행 중인 실행이 있으면 `pending`** 으로 본다(`lib.ciStateWithRuns`).
② `await-merge` 폴링에서 CI 실패 PR 을 보면 **CI 수정 루프(`ciFixLoop`)로 되돌려** 고치고 재리뷰한다. 이미 이 상태로 멈춘 러너는
구버전 코드라 반영되지 않는다 — **중지 후 [이어서 진행]** 하면 `await-merge` 에서 CI 실패를 감지해 수정을 시작한다.

---
### 11.x 에픽 카드가 멈췄는데 Slack 에는 '리뷰 승인이 남았습니다' 한 줄뿐이고, 다른 카드가 끝날 때까지 손쓸 수 없다 (해결)

증상: AML-210 이 `approve · 리뷰 승인이 남았습니다` 로 멈췄다. Slack 알림은 그 한 줄뿐이었고, 진짜 원인(리뷰가 카드 범위를 (a)/(b) 중 고르라고 요구했고
에이전트는 담당자 결정 없이 반영할 수 없다고 판단)은 rework 출력에만 있었다. AML-208 build 가 도는 중이라 에픽이 아직 실행 중이어서 [이어서 진행]도 누를 수 없었다.

원인: ① 리뷰 승인 루프는 반영 실패에도 0 으로 끝나 build·ci 가 통과하고, approve 는 승인 마커만 보므로 사유가 증상만 남는다.
② 진행 중 카드가 있을 때의 중단 알림에는 버튼이 없었고, 재개는 에픽 전체가 멈춘 뒤에만 됐다. ③ 에이전트가 고르라고 한 선택지를 받을 길이 없었다.

해결: 중단 알림에 원인 요약과 선택지 버튼을 붙이고(`failureNotice`·`lib.failureDigest`·`lib.parseDecision`), 카드 한 장만 다시 시도하는 경로
(`/api/epics/:key/run/card`, 러너 요청 파일 `.epic.card.json`)와 선택지 결정 경로(`/api/cards/:key/decide`)를 더했다([7.5](#75-slack-알림-버튼으로-원격-조작)).
선택지는 에이전트가 `DECISION:` 형식으로 냈을 때만 붙는다 — 이전 출력처럼 산문으로만 쓴 경우에는 원인 요약과 다시 시도 버튼만 온다.

### 11.x 리뷰 미승인으로 멈춘 에픽을 [이어서 진행]해도 2초 만에 다시 멈춘다

증상: `approve` 에서 `리뷰 승인이 남았습니다` 로 멈춘 에픽을 [이어서 진행]하면 `· approve …` 직후 같은 사유로 다시 중단된다
(PHYS-389 · PHYS-438 · PR #333 — 리뷰가 요구한 후속 Jira 카드를 자동 모드 권한 판정이 막아 리뷰 루프 5회를 소진한 뒤).

원인: `approve` 는 승인 마커만 확인하는 단계라, 재개해도 리뷰 반영·재리뷰가 다시 돌지 않았다. 권한을 풀어 줘도 작업 자체가 재실행되지 않았다.

해결: `approve` 에서 재개한 카드는 미승인 PR 에 리뷰 루프를 한 번 다시 태운 뒤 확인한다(`lib.approveReviewTargets`).
`ci` 에서 재개한 카드도 같다(`lib.reviewOnResume`). 사람이 CI 를 고치는 커밋을 올리고 ci 에서 재개하면 CI 는 통과해도
approve 가 리뷰 없이 바로 멈췄다(AML-12). 이미 승인된 PR 은 다시 리뷰하지 않는다.
평소 흐름(build·ci 직후의 approve)은 이미 리뷰 루프를 거쳤으므로 다시 돌리지 않는다. 카드 생성처럼 자동 모드가 막는 외부 쓰기가
원인이면 `~/.claude/settings.json` 의 `permissions.allow` 에 해당 MCP 도구(예: `mcp__claude_ai_Atlassian_MCP__createJiraIssue`)를 먼저 추가한다.

### 11.x 윈도우 기기에서 에이전트가 출력 없이 멈춘다(remote-agent 시작 감시)

증상: 윈도우노트북에서 도는 카드가 `기기에서 claude 실행` · `인증 전달` 두 줄 뒤로 아무 출력이 없다. 기기에는 그 시각에 뜬
부트스트랩 powershell(`-EncodedCommand JABFAHIAcgBvAHIAQQBjAHQA…`)과 cmd 만 있고, 그 아래 실행기(`aw-job:` 태그)나 claude 가 없으며
CPU 도 쓰지 않는다. `.prompt` 도 쓰이지 않는다(AML-872 · 2026-12-22 17:09, AML-838 · 18:36 — 각 1시간 · 20분).

원인(추정): 부트스트랩이 `[Console]::In.ReadToEnd()` 로 표준입력 스크립트의 끝(EOF)을 기다리는데, Windows OpenSSH 를 거치며 끝이
전달되지 않아 영영 기다린다. 같은 모양의 고아 셸이 짧은 조회(`ps()`)에서도 남는다.

해결: `bin/remote-agent` 의 Windows 실행은 시작 후 `AW_REMOTE_START_SEC`(기본 240초) 안에 출력이 한 줄도 없으면 시작 실패로 본다.
그 무렵 뜬 부트스트랩 powershell 중 자식이 없는 것과 부모 cmd 를 끝내고(`remote-agent-win.stalledBootKillScript`) 종료 코드 98 로
끝내, `run-jira-agent.sh` 가 같은 카드를 메인 디바이스에서 이어 돌린다. 실행기까지 간 작업은 자식이 있어 건드리지 않는다.

---

## 12. 알려진 한계와 향후 개선

현재 구현은 정상 경로(happy path)에 최적화되어 있고, 다음은 보강 여지가 있습니다.
실행 가능한 형태의 작업 목록과 완료 기준은 [`TODO.md`](./TODO.md)에 있습니다.

> 📌 **문서 동기화 규칙**: TODO 항목을 구현 완료하거나 동작/설정/API가 바뀌면, 같은 변경 안에서
> 이 문서(`DOCUMENTATION.md`)와 관련 문서를 반드시 갱신해야 합니다. 상세 규칙은 [`CLAUDE.md`](./CLAUDE.md) 참고.


- **오토파일럿 부하 모니터의 한계**: 메모리는 프로세스 RSS 합이라 공유 메모리가 중복으로 셀 수 있고, Docker 컨테이너 안의 부하(PostgreSQL 컨테이너 등)는 카드가 아니라 「기타」의 Docker VM 으로 잡힌다. 러너가 띄운 프로세스가 부모를 떠나(`setsid`·데몬화) 명령줄에 작업 폴더 경로도 없으면 「기타」로 빠진다. 추이는 서버 메모리에만 30분 보관하므로 재시작하면 비워진다.
- **오토파일럿 콘솔의 한계**: 인증은 선택적 토큰 하나뿐(사용자 구분·권한 단계 없음). 같은 Claude 세션을 터미널과 콘솔에서 동시에 쓰면 대화 기록이 섞인다(경고만 한다). 실행 중인 요청은 서버를 재시작하면 끊기고 「실패 — 서버가 다시 시작되어 실행이 끊겼습니다」로 남는다. 화면 조작형 에이전트 앱(Muse 등)은 화면을 읽어 동작하므로 요소 ID 규격이 바뀌면 깨진다 — manifest `version` 으로 알린다.
- ~~**멱등성**: PR/완료처리 중간 실패 시 중복 브랜치·PR 가능~~ → ✅ 구현됨: build 전 `git ls-remote`/`gh pr list` 가드로 기존 브랜치·PR 있으면 SKIP (4.1 참고).
- ~~**실패 처리**: 실패 카드가 무한 재시도~~ → ✅ 구현됨: 카드별 실패 카운터 + `MAX_RETRIES` 초과 시 `claude-failed` 라벨/실패 코멘트, detect JQL 에서 제외 (4.1/4.2 참고).
- ~~**clone 클린업**: build 시작 시 `git reset --hard`/`clean`으로 이전 잔여 상태 정리~~ → ✅ 구현됨: 매 실행 fetch 후 `reset --hard` + `clean -fd` + `reset --hard origin/<base>` 로 정렬 (4.1 step 4 참고).
- ~~**env 유출 방지**: 복사 직후 clone의 `.git/info/exclude`에 env 파일명 자동 추가~~ → ✅ 구현됨: env 복사 직후 `.git/info/exclude` 에 env 파일명·`.env` 자동 등록 (4.1 step 5 / 10 보안 참고).
- ~~**탐지 효율**: detect를 claude 대신 백엔드 Jira REST로 전환(빠르고 결정적)~~ → ✅ 구현됨: `/api/detect/:mode` REST 엔드포인트 + detect-cards.sh 가 `DASHBOARD_URL` 있으면 REST 우선, claude 폴백 (4.2/4.4 참고).
- ~~**답변 감지 명시 신호**: claude 판단 의존~~ → ✅ 구현됨: `claude-answered` 라벨(탐지 게이트) + 실제 답변 코멘트(실행 게이트) 이중 게이트, 카드 상태에 답변대기 단계 추가 (3/4.1/4.2 참고).
- ~~**알림**: PR/완료/실패 시 Slack·이메일 알림~~ → ✅ 구현됨(Slack): `SLACK_WEBHOOK_URL` 설정 시 처리 완료/실패 알림, 미설정 시 스킵 (4.1/8 참고). (이메일은 추후)
- ~~**영속성**: launchd/pm2로 재부팅 후 자동 재시작, pid를 디스크에 기록~~ → ✅ 구현됨: pidfile(`loop-*.pid`) 기반 상태 추적·복구·stale 정리, launchd/pm2 가이드 (7.4 참고).
- ~~**병렬 상한**: 동시에 처리하는 카드 수 제한~~ → ✅ 구현됨: `MAX_PARALLEL`(기본 5)로 루프 동시 실행 상한, 대시보드에서 설정 (4.3/5 참고).
- **PR 품질**: ✅ 핵심(테스트 있으면 통과까지 수정 후 PR, 없으면 빌드만) 구현됨 (4.1 PR 전 검증 참고). 남은 보강: 리뷰어·라벨 지정, Jira↔PR 양방향 링크.
- ~~**처리 이력**: 처리 카드/시각/결과/PR URL 기록~~ → ✅ 구현됨: `run-jira-agent.sh` 가 매 실행 결과를 `history.jsonl` 에 기록, `/api/history` + 대시보드 이력 표로 확인 (4.5/4.4 참고).
- ~~**트리거 정밀도**: `text ~ "claude-work"` 토큰화 오탐~~ → ✅ 구현됨: `TRIGGER_MODE=label`(기본)로 전용 `claude-work` 라벨 트리거, `text` 모드는 레거시 옵션 (1/3/4.2/5/7.3 참고).
- ~~**LLM 엔진 선택**: Claude 외 다른 CLI 사용~~ → ✅ 구현됨: `lib-engine.sh` 로 `claude`/`codex`/`gemini` 추상화, 프로젝트별 `engine`/`model`(전역 기본값 상속) + 대시보드 드롭다운 (4.1/5/8 참고). **남은 한계**: 상세 실행 로그의 stream-json 렌더링은 Claude 전용이라 codex/gemini 는 평문 로그로만 남고, 프롬프트는 Claude Code 도구 기준으로 최적화돼 있어 다른 엔진에서는 품질이 다를 수 있음.
- **연속 개발 동시 실행은 파일 충돌을 미리 보지 않는다**: 선행 링크가 없으면 같은 파일을 고치는 카드도 함께 돈다. 병합 시 base 충돌은
  병합 대기의 충돌 해소(재푸시·재리뷰)로 수습하지만 비용이 든다 — 겹치는 카드는 `is blocked by` 로 묶어 두는 것이 싸다.
  대시보드 PR·로그 영역은 한 번에 한 카드만 보여준다(진행 카드 칩을 눌러 전환).
- **Sentry 자동 처리**: 환경 접근의 '조회만' 은 프롬프트 지시라 읽기 전용 자격증명으로만 안전하다. 에픽이 실패로 멈추면(`paused`)
  자동 재시도가 다루는 사유 외에는 사람이 [이어서 진행]할 때까지 새 Sentry 카드가 쌓이기만 한다. prod 까지 사람 확인 없이 `baseBranch` 에
  병합되므로 배포 전 확인이 마지막 관문이다. 배포 확인은 그 환경에서 새 release 의 이벤트가 Sentry 에 와야 되므로, 새 버전에서 에러가 전혀 없으면 '재발 없음(배포 미확인)' 에 머문다(배포 때 `sentry-cli releases deploys <ver> new -e <env>` 로 release 를 등록하면 바로 확인된다). 발생 수 기준은 Sentry API 의 `statsPeriod` 집계를 따른다(지원하지 않는 기간이면 24h 로 재시도).
- **연속 개발 선행 관계는 Jira 기본 `Blocks` 링크 타입만 인식**: 이름을 바꾼 커스텀 링크 타입(예: `Depends`)은 선행으로 보지 않는다. 선행 판정은 '완료 상태'만 보므로, 선행 카드의 PR 이 병합 전이면 뒤 카드는 계속 대기한다.

---

*문서 기준: 현재 저장소 구현 상태.*
