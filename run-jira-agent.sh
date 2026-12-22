#!/usr/bin/env bash
#
# run-jira-agent.sh
# --------------------------------------------------------------------------
# Jira 카드 기반으로 임의의 GitHub repo 개발을 반자동으로 진행하는 범용 스크립트.
# 카드별로 독립 디렉토리(<repo이름>-<카드키>)에서 동작하므로 병렬 실행이 가능합니다.
# 모든 설정은 환경변수로 주입합니다(대시보드가 주입하거나, 수동 실행 시 export).
#
# 흐름:
#   1) CLONE_BASE 아래에 <repo이름>-<카드키> 로 clone (없으면)
#   2) BASE_BRANCH 로 이동 + 최신화
#   3) env 파일(ENV_SRC, 기본 work.env)을 clone 된 디렉토리로 복사
#   4) clone 디렉토리로 cd
#   5) claude 실행
#        - plan  단계: 카드 검토 → 질문 코멘트 작성 → PLANNED_LABEL 라벨 추가
#        - build 단계: 답변 반영 개발 → 브랜치/커밋/푸시 → BASE_BRANCH 로 PR
#                      → 카드 설명의 트리거 텍스트 위에 완료 요약 기입 → DONE_STATUS 전환
#   6) REVIEW_LOOP_AFTER=1 이면 build 로 만든 PR 마다 run-review-loop.sh 를 이어서 실행
#      (승인될 때까지 '리뷰 → 반영 → 재리뷰' 반복). 락을 놓은 뒤 순차 실행한다.
#
# 사용법:
#   REPO_URL=https://github.com/Org/repo.git ./run-jira-agent.sh <ISSUE-KEY> plan
#   REPO_URL=https://github.com/Org/repo.git ./run-jira-agent.sh <ISSUE-KEY> build
# --------------------------------------------------------------------------

set -euo pipefail

# 스크립트가 위치한 폴더 (기본 작업 폴더로 사용)
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# LLM 엔진 추상화(ENGINE/MODEL). run-cycle.js·server.js 가 env 로 주입한다.
source "${SELF_DIR}/lib-engine.sh"
source "${SELF_DIR}/lib-pr.sh"

# ===== 설정 (환경변수로 주입 가능, 없으면 기본값) =====
WORK_DIR="${WORK_DIR:-${SELF_DIR}}"
REPO_URL="${REPO_URL:-}"                       # 필수: 대상 GitHub repo URL
ENV_SRC="${ENV_SRC:-${WORK_DIR}/work.env}"     # 대상 repo로 복사할 env 파일
ENV_DEST_REL="${ENV_DEST_REL:-}"               # repo 내 복사 대상 상대경로(비우면 루트에 원본 파일명)
CLONE_BASE="${CLONE_BASE:-${WORK_DIR}/repos}"  # clone 들이 모이는 베이스 폴더
BASE_BRANCH="${BASE_BRANCH:-main}"
ASSIGNEE_EMAIL="${ASSIGNEE_EMAIL:-}"
ASSIGNEE_NAME="${ASSIGNEE_NAME:-담당자}"
TRIGGER_MODE="${TRIGGER_MODE:-label}"          # label | text — 트리거 판정 방식(label 권장)
TRIGGER_LABEL="${TRIGGER_LABEL:-claude-work}"  # label 모드에서 트리거로 쓰는 라벨
TRIGGER_TEXT="${TRIGGER_TEXT:-claude-work}"    # text 모드(레거시)에서 트리거로 쓰는 텍스트
DONE_STATUS="${DONE_STATUS:-DEV COMPLETED}"
PLANNED_LABEL="${PLANNED_LABEL:-claude-planned}"
ANSWERED_LABEL="${ANSWERED_LABEL:-claude-answered}"   # 담당자가 답변 완료를 알리는 명시 라벨(build 진입 게이트)
FAILED_LABEL="${FAILED_LABEL:-claude-failed}"   # 반복 실패 카드 표시(탐지 제외)
PR_OPEN_LABEL="${PR_OPEN_LABEL:-claude-pr}"     # PR 올림(병합 대기) 표시 — build 가 추가, 병합 시 완료 전환
TARGET_BRANCH_LABEL="${TARGET_BRANCH_LABEL:-claude-branched}"   # plan 이 타겟(작업) 브랜치를 만들었음을 표시하는 라벨
TARGET_BRANCH_MARK="🌿 타겟 브랜치:"           # Jira 코멘트에 타겟 브랜치명을 남기는 마커(build 가 이걸로 브랜치 인식)
NO_REWORK_MARK="NO_REWORK_NEEDED"               # rework 무변경(반영할 새 피드백 없음) 마커 — run-review-loop.sh 와 동일해야 함
REWORK_FAILED_MARK="REWORK_FAILED"              # rework 실패(권한 거부 등) 마커 — run-review-loop.sh 와 동일해야 함
# 대기 후 자동 재처리 표시(lib.parseParkMarker 와 같은 형식). 시각·사람 작업 때문에 멈출 때 에픽 러너가 그 카드만 대기로 돌린다.
PARK_INSTR="[멈출 때 — 자동 재처리 표시] 이번 실행에서 끝내지 못하고 멈추는데 그 이유가 아래 둘 중 하나면, 마지막 실패 줄 '바로 앞'에 해당 표시를 한 줄 출력하세요. 자동화가 이 카드만 대기로 돌리고 다른 카드를 계속 진행한 뒤, 때가 되면 이 카드를 같은 단계부터 자동으로 다시 돌립니다.
 - 정해진 시각이 지나야 할 수 있음(예: '한국 시각 9시 뒤', 도는 중인 CI·배포가 끝나야 결과를 적을 수 있음): 'WAIT_UNTIL: <ISO 8601 시각, 예 2026-11-27T09:05:00+09:00> — <이유 한 줄>'. CI 처럼 끝나는 시각을 모르면 예상 시각을 넉넉히 적으세요(5분~24시간 안).
 - 같은 에픽의 다른 카드(선행 카드)가 먼저 병합돼야 진행할 수 있음: 'WAIT_FOR: <그 카드 키, 예 PHYS-618> — <이유 한 줄>'. 시각을 짐작해 WAIT_UNTIL 로 적지 마세요 — 선행 카드가 끝나는 즉시 자동으로 다시 돕니다.
 - 사람의 판단·설정 변경을 기다리며 멈추지 마세요. 작업 레포·범위·방법·환경처럼 판단이 필요한 것은 카드 목적과 서비스 안정성에 맞는 쪽을 직접 정해 진행하고, 그 판단과 근거를 카드 코멘트에 남기세요. 지금 대상 레포·작업 폴더·환경으로 할 수 있는 범위를 끝까지 하고(PR, 또는 바꿀 것이 없으면 그 근거), 할 수 없는 나머지는 FOLLOWUP_CARD 로 넘기세요.
 - 사람만 할 수 있는 일(실제 키로 하는 실측, 서버·인프라 접근, 자료·계정 제공)이 없으면 이 카드에서 어떤 결과도 낼 수 없을 때만: 'NEEDS_HUMAN: <누가 무엇을 해야 하는지 한 줄>'. 판단·선택·레포 지정·실행 대상 변경은 이 경우가 아닙니다. 같은 내용을 Jira 카드 코멘트로도 남기세요.
 - 담당자의 '선택'이 필요해 보여도 DECISION 으로 묻지 말고 권장안으로 정해 진행하세요(기존 동작·데이터를 깨뜨릴 수 있는 되돌리기 어려운 선택만 DECISION)."
# 매 턴 지금까지의 대화 전체를 다시 읽으므로 한 번 들어온 출력은 실행이 끝날 때까지 비용이 된다.
# build 측정(2026-11-30, 7일 223회): heredoc·스크립트로 파일 통째 쓰기 17%, 같은 파일 다시 읽기가 읽기 호출의 57%.
CONTEXT_INSTR="
[맥락 아끼기] 매 턴 지금까지의 대화 전체를 다시 읽습니다. 한 번 받은 출력은 실행이 끝날 때까지 매 턴 비용이 됩니다.
 - 기존 파일 수정은 Edit 도구로 바뀌는 부분만 보내세요. heredoc·python·node·sed 스크립트로 파일을 통째로 다시 쓰지 마세요. Write 는 새 파일을 만들 때만 씁니다.
 - 파일은 'grep -n' 으로 위치를 먼저 찾고 필요한 범위만 읽으세요. 이미 읽은 범위는 다시 읽지 마세요. 고친 결과를 확인할 때는 'git diff -- <파일>' 로 바뀐 부분만 보세요.
 - 출력이 긴 명령(테스트·빌드·로그·git log·검색)은 '| tail -n 40' 이나 'grep -E \"FAIL|Error|failed\"' 로 필요한 줄만 받으세요. 실패를 고칠 때는 실패한 테스트만 다시 돌리고, 전체 스위트는 마지막 확인에 한 번 돌리세요.
 - Jira 카드와 코멘트는 처음 한 번만 조회하고 그 내용을 쓰세요."
# 권한 판정에서 자주 거절되는 작업은 직접 하지 말고 러너에 맡긴다(run-epic-loop.js handleAgentRequests · lib.parseAgentRequests).
REQUEST_INSTR="[자동화에 맡길 작업] 아래 작업은 직접 하지 말고(권한 판정에서 거절되면 반영 전체가 실패합니다) 출력에 해당 표시를 한 줄씩 남기세요. 에픽 연속 개발 러너가 실행이 끝난 뒤 대신 처리합니다.
 - 후속 Jira 카드 만들기(리뷰·결정이 '나머지는 별도 카드로' 를 요구할 때 등): 'FOLLOWUP_CARD: <카드 제목> — <무엇을 할지 한 줄>'. 같은 에픽 아래에 만들어지고 이 카드에 링크 코멘트가 남습니다. 한 번에 3장까지.
 - 이 작업 대상 repo 의 GitHub Actions 실행 취소(멈춰 있는 옛 실행 정리 등): 'CANCEL_RUN: <owner/repo>#<실행 id>'.
 - 이 표시를 남겼다면 그 작업은 '요청함' 으로 보고 반영 실패 사유로 삼지 마세요."
# 결정이 필요해 멈출 때의 선택지 형식 — build 에서도 같은 형식(lib.parseDecision). 선택지 없이 '결정 필요'로만 끝내면 자동 결정이 작동하지 못한다.
DECISION_INSTR="[결정이 필요해 멈출 때 — 반드시 선택지와 권장안] 담당자의 결정(범위를 줄일지·나눌지, 두 방식 중 무엇으로 할지 등)이 있어야 진행할 수 있어 멈춘다면, '결정이 필요하다'고만 쓰고 끝내지 말고 마지막 실패 줄 '바로 앞'에 아래 형식을 반드시 출력하세요. 담당자가 Slack 버튼으로 고르거나, 정해진 시간 안에 고르지 않으면 권장안으로 자동 결정되고 이 카드가 다시 돕니다.
   DECISION: <담당자에게 묻는 질문 한 줄>
   DECISION_OPTION a: <선택지 한 줄 — 고르면 무엇을 하게 되는지>
   DECISION_OPTION b: <선택지 한 줄>
   DECISION_DEFAULT: <권장 선택지 id> — <이유 한 줄>
 - 권장안은 서비스 안정성을 최우선으로 고르세요(운영 중단·데이터 손상·회귀 위험이 가장 작고, 되돌리기 쉽고, 한 번에 검증할 수 있는 쪽).
 - 한 번의 실행으로 끝낼 수 없을 만큼 범위가 크면 선택지에 '지금까지 된 것만 이 카드의 PR 로 올리고, 남은 일은 후속 카드로 나눈다(후속 카드에 넣을 범위를 선택지에 적음)'를 넣고, 다른 위험이 없으면 그것을 권장안으로 두세요."
ALREADY_DONE_MARK="ALREADY_IMPLEMENTED"         # build 무변경(요구 변경이 이미 base 에 있음) 마커 — lib.ALREADY_DONE_MARK 와 동일해야 함
PARK_MARK_RE="^[[:space:]*\`>-]*(WAIT_UNTIL|WAIT_FOR|NEEDS_HUMAN)[[:space:]]*:"  # 대기 표시 줄 — lib.PARK_LINE_RE 와 같은 줄 머리 규칙
# CI_FIX 모드가 '무엇을 했는지' 알리는 마커 — run-ci-loop.sh 가 이걸로 재리뷰 필요 여부를 정한다.
CI_RERUN_MARK="CI_RERUN_ONLY"                   # 코드 변경 없이 재실행만(인프라 장애·플레이크) → 재리뷰 불필요
CI_PUSHED_MARK="CI_FIX_PUSHED"                  # 코드를 고쳐 푸시함 → 재리뷰 필요
MAX_RETRIES="${MAX_RETRIES:-3}"                 # 연속 실패 N회 초과 시 실패 처리
TEST_CMD="${TEST_CMD:-}"                        # 테스트 명령(비우면 claude 가 자동 감지)
BUILD_CMD="${BUILD_CMD:-}"                      # 빌드 명령(비우면 claude 가 자동 감지)
HISTORY_FILE="${HISTORY_FILE:-${WORK_DIR}/history.jsonl}"  # 처리 이력(JSONL) 기록 파일
REVIEW_LOOP_AFTER="${REVIEW_LOOP_AFTER:-}"      # 1이면 build 성공(PR 생성) 후 리뷰 승인 루프까지 이어서 진행

ENV_NAME="$(basename "${ENV_SRC}")"
CARD_REPOS="${CARD_REPOS:-}"   # 대상 repo 목록: 'name<TAB>url<TAB>baseBranch' 줄 단위. 비우면 REPO_URL 단일.

# ===== 인자 파싱 =====
ISSUE_KEY="${1:-}"
PHASE="${2:-plan}"   # plan | build

if [[ -z "${ISSUE_KEY}" ]]; then
  echo "Usage: $0 <JIRA-ISSUE-KEY> [plan|build]" >&2
  exit 1
fi
if [[ "${PHASE}" != "plan" && "${PHASE}" != "build" ]]; then
  echo "ERROR: phase 는 'plan' 또는 'build' 여야 합니다 (입력: ${PHASE})" >&2
  exit 1
fi

# claude 가 완료 요약(md)을 쓰는 파일 → 스크립트가 설명 ADF 에 안전 append(이미지 보존)
SUMMARY_FILE="${SUMMARY_FILE:-${CLONE_BASE}/.state/${ISSUE_KEY}.summary.md}"

# ===== 트리거 방식별 프롬프트 조각 =====
if [[ "${TRIGGER_MODE}" == "text" ]]; then
  TRIGGER_DESC="설명/내부 컨텐츠에 '${TRIGGER_TEXT}' 라는 텍스트가 포함되어 있는지"
  SUMMARY_INSTR="이슈 ${ISSUE_KEY} 설명에서 '${TRIGGER_TEXT}' 텍스트 '바로 위'에 완료 요약을 추가하세요.
      요약에는 변경 내용 요약, PR URL, 브랜치명, 완료 일시를 포함하세요. ('${TRIGGER_TEXT}' 텍스트 자체는 유지)"
else
  TRIGGER_DESC="'${TRIGGER_LABEL}' 라벨이 붙어 있는지"
  SUMMARY_INSTR="완료 요약을 markdown 으로 작성해 파일 '${SUMMARY_FILE}' 에 저장만 하세요(Write 도구 사용).
      ⚠️ Jira 설명(description)은 절대 직접 수정하지 마세요 — 시스템이 요약을 설명 맨 아래에 안전하게 추가하며, 설명을 직접 편집하면 본문의 붙여넣은 이미지가 깨집니다.
      코멘트로도 남기지 마세요(중복 방지). '## 완료 내역' 제목은 시스템이 붙이므로 본문만 작성하세요.
      요약에는 변경 내용 요약, PR URL, 브랜치명, 완료 일시를 포함하세요."
fi

# ===== PR 전 검증(테스트/빌드) 지시 — TEST_CMD/BUILD_CMD 미설정 시 claude 가 자동 감지 =====
TEST_DESC="${TEST_CMD:-자동 감지(package.json scripts.test, pytest/pytest.ini, go test, Makefile 의 test 타깃 등)}"
BUILD_DESC="${BUILD_CMD:-자동 감지(npm run build, tsc, go build, make 등 빌드/컴파일 수단)}"

# ===== PR 본문 작성 지시(생성·갱신 공통) =====
# Atlassian MCP 는 다른 호출 전에 cloudId 를 얻으려 'getAccessibleAtlassianResources' 를 매번 부른다.
# 사이트 호스트명이 cloudId 자리에 그대로 동작하므로(설정에 UUID 가 있으면 그것을 우선) 미리 알려 왕복을 없앤다.
JIRA_CTX=""
if [[ -n "${JIRA_CLOUD_ID:-}" ]]; then
  JIRA_CTX="

[Atlassian MCP] cloudId 는 '${JIRA_CLOUD_ID}' 입니다. 이 값을 그대로 쓰고 'getAccessibleAtlassianResources' 로 다시 찾지 마세요."
fi
# 에픽 연속 개발(run-epic-loop.js)에서 호출된 경우: 에픽 설계안을 컨텍스트로 함께 준다.
# 하위 태스크는 에픽의 설계 방향 안에서 구현돼야 하므로 plan/build 프롬프트 공통으로 붙인다.
EPIC_CTX=""
if [[ -n "${EPIC_KEY:-}" ]]; then
  EPIC_CTX="

[상위 에픽] ${EPIC_KEY}${EPIC_SUMMARY:+ — ${EPIC_SUMMARY}}
이 이슈는 위 에픽의 하위 작업입니다. 에픽의 설계 방향에 맞춰 일관되게 작업하고, 에픽 범위를 벗어나는 변경은 하지 마세요."
  if [[ -n "${EPIC_DESIGN_FILE:-}" && -f "${EPIC_DESIGN_FILE}" ]]; then
    EPIC_CTX="${EPIC_CTX}
에픽의 설계안(본문)은 '${EPIC_DESIGN_FILE}' 에 있습니다. 작업 전에 'Read' 로 반드시 먼저 읽고, 그 설계를 기준으로 판단하세요."
  fi
fi
if [[ -n "${JIRA_SITE:-}" ]]; then
  JIRA_REF_LINE="- Jira: https://${JIRA_SITE}/browse/${ISSUE_KEY} (이슈 키 ${ISSUE_KEY})"
else
  JIRA_REF_LINE="- 이슈 키: ${ISSUE_KEY}"
fi
PR_BODY_INSTR="PR 본문에는 아래 구조의 한국어 개발 설명을 작성하세요(실제 변경에 맞게 채우고, 해당 없는 섹션만 생략):
   ## 개요
   - 이 PR 이 무엇을 하는지 1~3줄 요약
   ${JIRA_REF_LINE}
   ## 변경 사항
   - 무엇을·왜 바꿨는지 핵심 변경을 불릿으로 (필요하면 파일/모듈 단위로)
   ## 구현 상세
   - 설계 결정·접근 방식·주요 구현 포인트
   ## 테스트 / 검증
   - 실행한 테스트·빌드 명령과 결과(예: \`go test ./...\` 통과, 빌드 통과)
   ## 리뷰 포인트 / 주의사항
   - 리뷰어가 집중해서 볼 부분, 마이그레이션·롤백·후속 작업·알려진 한계 등
   본문은 길고 특수문자를 포함하므로 임시 파일에 작성한 뒤 '--body-file <파일>' 로 전달하세요(셸 이스케이프 문제 방지)."

# ===== Slack 알림 (SLACK_WEBHOOK_URL 미설정 시 스킵) =====
# 메시지는 토큰류(키/단계/URL/브랜치)와 고정 문구만 사용하므로 JSON 직접 구성이 안전.
notify_slack() {
  [[ -z "${SLACK_WEBHOOK_URL:-}" ]] && return 0
  command -v curl >/dev/null 2>&1 || return 0
  local text="$1"
  curl -fsS -X POST -H 'Content-type: application/json' \
    --data "{\"text\":\"${text}\"}" "${SLACK_WEBHOOK_URL}" >/dev/null 2>&1 || true
}

# 버튼(Block Kit) 포함 알림 — Slack 에서 바로 병합·재개 등을 실행하게 한다.
# 인자: <텍스트> [액션 ...]  (액션 형식은 slack-notify.js 참고). node 가 없으면 텍스트만 보낸다.
notify_slack_btn() {
  [[ -z "${SLACK_WEBHOOK_URL:-}" ]] && return 0
  if ! command -v node >/dev/null 2>&1; then notify_slack "$1"; return 0; fi
  ISSUE_KEY="${ISSUE_KEY:-}" PROJECT_ID="${PROJECT_ID:-}" \
    node "${SELF_DIR}/slack-notify.js" "$@" >/dev/null 2>&1 || true
}

# ===== 처리 이력 기록 (JSONL 한 줄 추가) =====
# 값은 이슈키/단계/결과/URL/브랜치 등 토큰류라 별도 JSON escape 없이 안전.
record_history() {
  local result="$1" pr="${2:-}" branch="${3:-}" ts
  ts="$(date -u +%FT%TZ)"
  mkdir -p "$(dirname "${HISTORY_FILE}")"
  printf '{"ts":"%s","project":"%s","key":"%s","phase":"%s","result":"%s","pr":"%s","branch":"%s"}\n' \
    "${ts}" "${PROJECT_ID:-}" "${ISSUE_KEY}" "${PHASE}" "${result}" "${pr}" "${branch}" >> "${HISTORY_FILE}"
}
# 멀티 repo: 생성된 PR 을 '각각' 개별 이력으로 기록(PR 마다 head 브랜치 조회). PR 이 없으면 1건만.
record_history_prs() {
  local result="$1" _pr _br
  if [[ -z "${ALL_PRS:-}" ]]; then record_history "${result}" "" ""; return; fi
  while IFS= read -r _pr; do
    [[ -z "${_pr}" ]] && continue
    _br="$(gh pr view "${_pr}" --json headRefName --jq '.headRefName' 2>/dev/null || true)"
    record_history "${result}" "${_pr}" "${_br}"
  done <<< "${ALL_PRS}"
}

# ===== 필수 도구 확인 =====
if ! command -v git >/dev/null 2>&1; then
  echo "ERROR: 'git' 명령을 찾을 수 없습니다. 설치/PATH 를 확인하세요." >&2
  exit 1
fi
if ! engine_available; then
  echo "ERROR: 엔진 '$(engine_name)' 의 CLI 를 찾을 수 없습니다. 설치/PATH/로그인을 확인하세요." >&2
  exit 1
fi
if [[ "${PHASE}" == "build" ]] && ! command -v gh >/dev/null 2>&1; then
  echo "ERROR: PR 생성을 위해 'gh' (GitHub CLI) 가 필요합니다. 'brew install gh && gh auth login'" >&2
  exit 1
fi

# ===== 동시 실행 방지 락 (스케줄 루프 + 즉시 실행이 같은 카드를 중복 처리하지 않도록) =====
mkdir -p "${CLONE_BASE}/.state"
LOCK_DIR="${CLONE_BASE}/.state/${ISSUE_KEY}.lock"
if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
  echo "SKIP: [${ISSUE_KEY}] 이미 처리 중(lock) — 동시 실행 방지로 종료"
  exit 0
fi
# 처리 중 단계 표시용: 현재 phase 와 이 스크립트 PID 를 락 옆 파일에 기록
# (대시보드가 '처리 중' 표시 + 카드 단위 '중지'(프로세스 트리 종료)에 사용)
printf '%s' "${PHASE}" > "${LOCK_DIR}.phase" 2>/dev/null || true
printf '%s' "$$" > "${LOCK_DIR}.pid" 2>/dev/null || true
# 리뷰 승인 루프로 이어질 때 락을 먼저 놓아야 하므로 함수로 분리(EXIT 트랩과 중복 호출되어도 안전)
release_lock() {
  rmdir "${LOCK_DIR}" 2>/dev/null || true
  rm -f "${LOCK_DIR}.phase" "${LOCK_DIR}.pid" 2>/dev/null || true
}
# 끝날 때 이 카드 작업 폴더에서 러너 없이 남은 프로세스(테스트로 띄운 서버 등)를 정리한다.
# 같은 카드의 다른 러너(리뷰 루프 등)가 살아 있으면 cleanup-orphans.js 가 건너뛴다.
cleanup_orphans() {
  [[ -f "${SELF_DIR}/cleanup-orphans.js" ]] || return 0
  command -v node >/dev/null 2>&1 || return 0
  node "${SELF_DIR}/cleanup-orphans.js" "${ISSUE_KEY}" --exclude-pid "$$" 2>/dev/null || true
}
# 이 실행이 잡은 실행 장비 예약을 푼다(배정 때 AW_DEVICE 가 정해진 경우만).
release_device() {
  [[ -n "${AW_DEVICE:-}" && -n "${DASHBOARD_URL:-}" ]] || return 0
  curl -s -m 5 -X POST -H 'Content-Type: application/json' -d "{\"key\":\"${ISSUE_KEY}\"}" "${DASHBOARD_URL}/api/devices/release" >/dev/null 2>&1 || true
}
on_exit() { release_lock; release_device; cleanup_orphans; }
trap on_exit EXIT

# ===== 대상 repo 목록 파싱 (CARD_REPOS: name\turl\tbaseBranch\tenvSrc\tenvDest; 없으면 REPO_URL 단일) =====
declare -a R_NAME R_URL R_BRANCH R_ENVSRC R_ENVDEST
REPO_DIRS=()
if [[ -n "${CARD_REPOS}" ]]; then
  while IFS=$'\x1f' read -r _n _u _b _es _ed; do
    [[ -z "${_u:-}" ]] && continue
    R_NAME+=("${_n:-$(basename "${_u%.git}")}"); R_URL+=("${_u}"); R_BRANCH+=("${_b:-main}")
    R_ENVSRC+=("${_es:-${ENV_SRC}}"); R_ENVDEST+=("${_ed:-${ENV_DEST_REL}}")
  done <<< "${CARD_REPOS}"
fi
if [[ ${#R_URL[@]} -eq 0 ]]; then
  if [[ -z "${REPO_URL}" ]]; then echo "ERROR: 대상 repo 가 없습니다(CARD_REPOS/REPO_URL 미설정)." >&2; exit 1; fi
  R_NAME+=("$(basename "${REPO_URL%.git}")"); R_URL+=("${REPO_URL}"); R_BRANCH+=("${BASE_BRANCH}")
  R_ENVSRC+=("${ENV_SRC}"); R_ENVDEST+=("${ENV_DEST_REL}")
fi
echo ">> [${ISSUE_KEY}] 대상 repo ${#R_URL[@]}개: ${R_NAME[*]}"

# ===== clone + 클린업 + env 복사 (repo 별, env 도 repo별) =====
mkdir -p "${CLONE_BASE}"
REPO_LIST_TEXT=""
for idx in "${!R_URL[@]}"; do
  rn="${R_NAME[$idx]}"; ru="${R_URL[$idx]}"; rb="${R_BRANCH[$idx]}"
  res="${R_ENVSRC[$idx]}"; redr="${R_ENVDEST[$idx]}"
  rd="${CLONE_BASE}/${rn}-${ISSUE_KEY}"
  if [[ ! -d "${rd}/.git" ]]; then
    echo ">> [${ISSUE_KEY}] clone ${ru} -> ${rd}"
    # 부분 클론(blob 지연 가져오기): 히스토리의 모든 파일 내용을 받지 않아 디스크·시간을 크게 줄인다.
    # 필요한 blob 은 checkout/diff/rebase 시점에 그때 가져오므로 동작에는 영향이 없다.
    # (--depth 는 rebase 가 깨지므로 쓰지 않는다.) 미지원 서버·구버전 git 이면 전체 클론으로 폴백.
    if ! git clone --filter=blob:none "${ru}" "${rd}"; then
      echo ">> [${ISSUE_KEY}] 부분 클론 실패 → 전체 클론으로 재시도" >&2
      rm -rf "${rd}"
      git clone "${ru}" "${rd}"
    fi
  fi
  echo ">> [${ISSUE_KEY}] (${rn}) fetch & 클린업 & checkout ${rb}"
  git -C "${rd}" fetch origin --prune
  git -C "${rd}" reset --hard
  git -C "${rd}" clean -fd
  git -C "${rd}" checkout "${rb}"
  git -C "${rd}" reset --hard "origin/${rb}"
  # env 복사(repo별 envSrc → repo별 envDest, + .git/info/exclude 로 커밋 차단)
  if [[ -n "${res}" && -f "${res}" ]]; then
    if [[ -n "${redr}" ]]; then ed="${rd}/${redr}"; ee="${redr}"; else ed="${rd}/$(basename "${res}")"; ee="$(basename "${res}")"; fi
    mkdir -p "$(dirname "${ed}")"; cp "${res}" "${ed}"
    exf="${rd}/.git/info/exclude"
    for pat in "${ee}" ".env"; do
      if [[ ! -f "${exf}" ]] || ! grep -qxF "${pat}" "${exf}"; then echo "${pat}" >> "${exf}"; fi
    done
    echo ">> [${ISSUE_KEY}] (${rn}) env 복사: ${res} -> ${ed}"
  fi
  REPO_LIST_TEXT="${REPO_LIST_TEXT}- ${rn} (base 브랜치 ${rb}): ${rd}"$'\n'
  REPO_DIRS+=("${rd}")
done
cd "${CLONE_BASE}"
echo ">> [${ISSUE_KEY}] 작업 베이스: $(pwd)"

# ===== 5) claude 실행 (+ 실패 재시도/백오프) =====
# 카드 첨부(이미지·문서)를 프롬프트에 주입 → Read 도구로 인식.
# 스케줄 루프는 run-cycle 가 CARD_IMAGES/CARD_DOCS 를 미리 넣어주지만, 대시보드 '단건 즉시 실행'·
# 리뷰 승인 루프의 rework·수동 실행은 run-cycle 를 거치지 않아 비어 있다. 그때는 여기서 직접 받는다
# (안 그러면 plan/build 가 카드 본문 이미지를 못 보고 작업한다).
if [[ -z "${CARD_IMAGES:-}${CARD_DOCS:-}" && -f "${SELF_DIR}/lib-attachments.js" ]] \
   && command -v node >/dev/null 2>&1 && [[ -n "${JIRA_SITE:-}" && -n "${ATLASSIAN_EMAIL:-}" && -n "${ATLASSIAN_TOKEN:-}" ]]; then
  _att="$(node "${SELF_DIR}/lib-attachments.js" "${ISSUE_KEY}" 2>/dev/null || true)"
  CARD_IMAGES="$(printf '%s\n' "${_att}" | sed -n 's/^IMG://p')"
  CARD_DOCS="$(printf '%s\n' "${_att}" | sed -n 's/^DOC://p')"
  _n_i="$(printf '%s' "${CARD_IMAGES}" | grep -c . || true)"
  _n_d="$(printf '%s' "${CARD_DOCS}" | grep -c . || true)"
  if (( _n_i + _n_d > 0 )); then echo ">> [${ISSUE_KEY}] 카드 첨부 인식: 이미지 ${_n_i}장 · 문서 ${_n_d}개"; fi
fi
IMAGE_INSTR=""
if [[ -n "${CARD_IMAGES:-}" ]]; then
  _imgs=""
  while IFS= read -r _p; do [[ -n "${_p}" ]] && _imgs+="  - ${_p}"$'\n'; done <<< "${CARD_IMAGES}"
  IMAGE_INSTR="

[이슈 첨부 이미지] 아래 파일들은 이 Jira 이슈(${ISSUE_KEY})의 설명/코멘트에 포함된 이미지입니다. 작업을 시작하기 전에 반드시 'Read' 도구로 각 파일을 열어 시각적으로 내용을 파악하고(스크린샷·다이어그램·UI 시안·오류 화면 등), 요구사항 이해와 구현에 반영하세요:
${_imgs}"
fi
DOC_INSTR=""
if [[ -n "${CARD_DOCS:-}" ]]; then
  _docs=""
  while IFS= read -r _p; do [[ -n "${_p}" ]] && _docs+="  - ${_p}"$'\n'; done <<< "${CARD_DOCS}"
  DOC_INSTR="

[이슈 첨부 문서] 아래 파일들은 이 Jira 이슈(${ISSUE_KEY})에 첨부된 문서(PDF·텍스트·스펙·코드 등)입니다. '.docx.txt'·'.xlsx.txt'·'.pptx.txt' 는 오피스 첨부에서 시스템이 추출한 텍스트입니다(원본 서식·이미지는 빠져 있습니다). 작업을 시작하기 전에 반드시 'Read' 도구로 각 파일을 열어 내용을 파악하고, 요구사항 이해와 구현에 반영하세요:
${_docs}"
fi

if [[ "${PHASE}" == "plan" ]]; then
  echo ">> [${ISSUE_KEY}] [PLAN] 카드 검토 + 질문 코멘트 작성"
  PROMPT="당신은 Jira 이슈 ${ISSUE_KEY} 작업을 준비 중입니다.

먼저 확인:
1. 이 이슈가 ${ASSIGNEE_NAME} (${ASSIGNEE_EMAIL}) 에게 할당되어 있는지 확인하세요.
2. 이슈가 트리거 조건(${TRIGGER_DESC})을 충족하는지 확인하세요.
3. 이슈의 현재 상태가 완료 상태(${DONE_STATUS} — 쉼표로 구분된 값 중 어느 것도) 가 아닌지 확인하세요.
   위 조건 중 하나라도 충족하지 않으면, 아무 작업도 하지 말고 이유를 출력하고 종료하세요.

조건 충족 시:
- Jira 이슈 ${ISSUE_KEY} 의 설명과 '모든 코멘트'를 읽으세요. 코멘트는 카드 조회(getJiraIssue)에 일부만 딸려 오므로 'listJiraIssueComments' 로 전부 가져오세요.
  담당자가 코멘트로 남긴 결정·범위 변경·보정(예: '[결정 …]', '[보정 …]')은 설명보다 우선합니다. 이미 코멘트로 답이 나온 내용은 다시 묻지 마세요.
- 다음 대상 repo 들의 코드베이스를 살펴보고, 이슈가 요구하는 구현 내용을 검토하세요(여러 repo 일 수 있음):
${REPO_LIST_TEXT}
- 아직 코드를 작성하지 마세요.
- 구현 전에 명확히 해야 할 질문들을 정리해, Jira 이슈 ${ISSUE_KEY} 에 코멘트로 작성하세요.
  코멘트는 담당자(${ASSIGNEE_NAME})를 멘션하고, 답변하기 쉽게 번호를 매겨 질문하세요.
  각 질문 바로 아래 줄에, 코드베이스를 살펴본 결과에 근거한 '제안 답변'을 반드시 한 줄 덧붙이세요.
  형식은 다음을 정확히 지키세요(대시보드가 이 줄을 파싱해 답변란을 채웁니다):
     💡 제안: <제안하는 답변> (근거: <한 줄 근거>)
  제안은 담당자가 '그대로 가자'만 판단하면 되도록 구체적이고 실행 가능한 결론이어야 합니다.
  근거는 코드베이스에서 확인한 사실을 우선 쓰고, 확인하지 못해 추측이면 '추측'이라고 밝히세요.
  코멘트 끝에 '답변을 마치신 뒤 이 이슈에 \"${ANSWERED_LABEL}\" 라벨을 추가해 주세요. (라벨이 있어야 자동 build 가 진행됩니다)' 안내를 포함하세요.
- 질문이 없다면, '질문 없음 — 구현 준비 완료' 라는 코멘트를 남기고, 마찬가지로 담당자에게 '${ANSWERED_LABEL}' 라벨 추가를 요청하세요.
- 코멘트 작성에 성공한 뒤, 이 이슈에 '${PLANNED_LABEL}' 라벨을 추가하세요.
  (이 라벨은 build 루프가 이 카드를 인식하고, plan 루프가 중복 처리하지 않도록 하는 표시입니다.)
- 마지막으로, 이 카드와 위 plan 내용에 맞는 '작업(타겟) 브랜치 이름'을 정하세요. 형식: 'feat/${ISSUE_KEY}-<영문 소문자·하이픈 슬러그>' (예: feat/${ISSUE_KEY}-add-webhook). 그리고:
  (a) Jira 이슈에 '${TARGET_BRANCH_MARK} <브랜치이름>' 형식의 코멘트를 남기세요(build 가 이 브랜치로 작업합니다).
  (b) 이슈에 '${TARGET_BRANCH_LABEL}' 라벨을 추가하세요.
  (c) 이 카드를 검증하려면 메인 디바이스(macOS arm64)이 아닌 특정 실행 환경이 '꼭' 필요한지 판단하세요(예: Windows 전용 버그 → os=windows, CUDA · Isaac Sim 실측 → gpu, 도커 스택 → tool:docker). 필요하면 마지막 줄 '바로 앞'에 'REQUIRES: <조건>, <조건>' 한 줄(쓸 수 있는 값: os=windows · os=linux · os=mac · arch=x64 · arch=arm64 · gpu · tool:<도구>), 필요 없으면 'REQUIRES: none' 한 줄을 출력하세요. build 가 이 조건에 맞는 사내 기기에서 빌드 · 테스트를 돌립니다.
  (d) 출력의 '맨 마지막 줄'에 정확히 'TARGET_BRANCH: <브랜치이름>' 한 줄을 출력하세요(시스템이 이 이름으로 원격 브랜치를 생성합니다). 코드는 작성하지 마세요."
elif [[ -n "${REWORK:-}" ]]; then
  echo ">> [${ISSUE_KEY}] [REWORK] 기존 PR 리뷰 반영 (대상 repo ${#R_URL[@]}개)${REWORK_ONLY_OWNER:+ · 대상 PR ${REWORK_ONLY_OWNER}#${REWORK_ONLY_NUM:-}}"
  REWORK_FOCUS=""
  if [[ -n "${REWORK_ONLY_OWNER:-}" && -n "${REWORK_ONLY_NUM:-}" ]]; then
    REWORK_FOCUS="[대상 PR 한정] 이번 리뷰 반영은 오직 '${REWORK_ONLY_OWNER}' 저장소의 PR #${REWORK_ONLY_NUM} 하나에만 수행하세요. 그 외 repo/PR 은 절대 건드리지 마세요.
"
  fi
  # 이미 반영한 피드백까지 매번 다시 읽지 않도록 '직전 반영(= PR 의 마지막 커밋) 이후' 코멘트만 보게 한다.
  # 개별 PR 지정이면 시각을 여기서 구해 박고, 멀티 repo 면 엔진이 repo 마다 직접 구하도록 지시한다.
  REWORK_SINCE=""
  if [[ -n "${REWORK_ONLY_OWNER:-}" && -n "${REWORK_ONLY_NUM:-}" ]] && command -v gh >/dev/null 2>&1; then
    REWORK_SINCE="$(gh api "repos/${REWORK_ONLY_OWNER}/pulls/${REWORK_ONLY_NUM}/commits?per_page=100" --jq '.[-1].commit.committer.date' 2>/dev/null || true)"
  fi
  if [[ -n "${REWORK_SINCE}" ]]; then
    FEEDBACK_INSTR="3. 반영할 피드백을 모으세요 — **직전 반영 이후에 새로 달린 것만** 읽습니다(그 이전 지적은 이미 반영됨).
   이 PR 의 마지막 커밋 시각은 '${REWORK_SINCE}' 입니다. created_at(리뷰는 submitted_at)이 이 시각보다 **큰 것만** --jq 로 걸러 읽으세요:
   - 'gh api repos/{owner}/{repo}/issues/{번호}/comments?per_page=100'
   - 'gh api repos/{owner}/{repo}/pulls/{번호}/comments?per_page=100' (인라인, path·line 포함)
   - 'gh api repos/{owner}/{repo}/pulls/{번호}/reviews?per_page=100'
   - Jira: 이슈 ${ISSUE_KEY} 의 '최신 코멘트'(특히 담당자 ${ASSIGNEE_NAME} 가 남긴 리뷰 반영 요청).
   걸러낸 결과가 하나도 없을 때만 전체 코멘트를 읽어 미반영 항목을 확인하세요."
  else
    FEEDBACK_INSTR="3. 반영할 피드백을 모으세요 — **직전 반영 이후에 새로 달린 것만** 읽습니다(그 이전 지적은 이미 반영됨).
   각 PR 마다 먼저 마지막 커밋 시각을 구하세요: 'gh api repos/{owner}/{repo}/pulls/{번호}/commits?per_page=100' 의 마지막 항목 commit.committer.date.
   그 시각 이후(created_at·submitted_at 이 더 큰) 코멘트·리뷰만 읽으세요: 'issues/{번호}/comments' · 'pulls/{번호}/comments' · 'pulls/{번호}/reviews'.
   - Jira: 이슈 ${ISSUE_KEY} 의 '최신 코멘트'(특히 담당자 ${ASSIGNEE_NAME} 가 남긴 리뷰 반영 요청).
   걸러낸 결과가 하나도 없을 때만 전체 코멘트를 읽어 미반영 항목을 확인하세요."
  fi
  PROMPT="${REWORK_FOCUS}당신은 Jira 이슈 ${ISSUE_KEY} 의 '기존 PR'에 리뷰 피드백을 반영합니다. 새 PR/새 브랜치는 만들지 마세요.
대상 repo 들은 아래 경로에 clone 되어 있습니다(여러 repo 일 수 있음):
${REPO_LIST_TEXT}

[매우 중요] 헤드리스 1회 실행입니다. 백그라운드로 미루지 말고 이 턴 안에서 끝까지 동기 수행하세요. 오래 걸리는 테스트/빌드는 Bash 'timeout' 파라미터를 넉넉히(최대 600000ms=10분) 줘서 '포그라운드'로 실행하세요(기본 120초를 넘기면 자동 백그라운드로 넘어가 헤드리스에서 유실됨). 'Monitor'·대기 루프·waiter 로 기다리며 턴을 끝내지 마세요.

각 repo 에 대해:
1. 'gh pr list --state open --search \"${ISSUE_KEY}\"' 로 이 이슈의 열린 PR 을 찾으세요. 없으면 그 repo 는 건너뜁니다(반영 대상 아님).
2. 그 PR 의 head 브랜치를 checkout 하세요 (git fetch origin 후 해당 브랜치로).
${FEEDBACK_INSTR}
4. 요청된 변경을 구현하세요.
5. PR 전 검증: 테스트 수단(${TEST_DESC})이 있으면 통과할 때까지 수정, 없으면 빌드(${BUILD_DESC})만 시도(수단 없으면 생략).
6. '같은 브랜치'에 커밋(메시지 하단에 '${ISSUE_KEY}' 명시) 후 'origin' 으로 push 하면 기존 PR 이 자동 갱신됩니다. (새 PR 생성 금지)
   - [브랜치 위생] base(${BASE_BRANCH}) 반영/충돌 해소가 필요하면 '절대 base 를 브랜치로 merge 하지 말고'(merge 커밋은 'Rebase and merge' 를 막습니다) 'git rebase origin/${BASE_BRANCH}' 로 rebase 한 뒤 'git push --force-with-lease' 로 갱신하세요. 브랜치에 merge 커밋을 만들지 마세요.
   - env 파일(.env 또는 복사된 env)은 절대 커밋/푸시하지 마세요.
   - push 후 'gh pr edit <번호> --body-file <파일>' 로 그 PR 의 본문을 이번 리뷰 반영까지 포함한 최신 내용으로 갱신하세요.
     ${PR_BODY_INSTR}
7. 반영 후 Jira 이슈 ${ISSUE_KEY} 에 '리뷰 반영 완료' 코멘트(반영 항목 요약 + 갱신된 PR URL)를 남기세요. 이슈 '상태는 변경하지 마세요'.
[종료 규칙] 아래 둘을 구분하세요.
 - '반영할 새 피드백이 없음'(지적이 이미 모두 반영돼 고칠 것이 없음): 정상입니다. 확인 근거를 쓴 뒤 마지막 줄에 정확히 '${NO_REWORK_MARK}' 한 줄만 출력하고 '정상 종료'하세요. 커밋·푸시·Jira 코멘트는 하지 마세요(반영 사실이 없는데 '반영 완료'를 남기지 않습니다).
 - '반영할 PR 자체가 없음 / 반영을 시도했으나 실패'(도구 권한 거부 등으로 필요한 작업을 못 함): 비정상입니다. 마지막 줄에 '${REWORK_FAILED_MARK}: <사유 한 줄>' 을 출력하고 종료하세요. 이때 '${NO_REWORK_MARK}' 는 출력하지 마세요.
 - 반영하려면 담당자의 결정(범위를 줄일지·나눌지, 두 방식 중 무엇으로 할지 등)이 먼저 필요해서 멈추는 경우: 위 실패 마커 줄 '바로 앞'에 아래 형식으로 질문 한 줄과 선택지 2~4개를 출력하세요. 담당자가 Slack 버튼으로 고르면 그 결정이 PR·Jira 코멘트로 남고 이 반영이 다시 돕니다. 각 줄은 한 줄로, 선택지는 무엇을 하게 되는지 알 수 있게 쓰세요.
   DECISION: <담당자에게 묻는 질문 한 줄>
   DECISION_OPTION a: <선택지 한 줄>
   DECISION_OPTION b: <선택지 한 줄>
   DECISION_DEFAULT: <권장 선택지 id> — <이유 한 줄>
   DECISION_DEFAULT 는 담당자가 정해진 시간 안에 고르지 않으면 자동으로 적용되는 권장안입니다. 서비스 안정성을 최우선 기준으로 고르세요 — 운영 중단·데이터 손상·회귀 위험이 가장 작고, 되돌리기 쉽고, 한 번에 검증할 수 있는 범위인 쪽입니다. 사람만 할 수 있는 일(카드 만들기·범위 결정 등)이 필요한 선택지라도 그 일을 선택지 설명에 적어 두면 됩니다.
${PARK_INSTR}
${REQUEST_INSTR}
완료 후 갱신한 PR URL 들을 출력하세요."
elif [[ -n "${CI_FIX:-}" ]]; then
  echo ">> [${ISSUE_KEY}] [CI-FIX] CI 실패 원인 파악 + 수정${REWORK_ONLY_OWNER:+ · 대상 PR ${REWORK_ONLY_OWNER}#${REWORK_ONLY_NUM:-}}"
  CI_FOCUS=""
  if [[ -n "${REWORK_ONLY_OWNER:-}" && -n "${REWORK_ONLY_NUM:-}" ]]; then
    CI_FOCUS="[대상 PR 한정] 이번 작업은 오직 '${REWORK_ONLY_OWNER}' 저장소의 PR #${REWORK_ONLY_NUM} 하나에만 수행하세요. 그 외 repo/PR 은 절대 건드리지 마세요.
"
  fi
  # 호출부(run-ci-loop.sh)가 실패한 체크 목록을 넘겨준다. 없으면 에이전트가 직접 조회한다.
  CI_FAILED_TEXT=""
  [[ -n "${CI_FAILED_CHECKS:-}" ]] && CI_FAILED_TEXT="
현재 실패한 체크(호출부가 확인한 목록):
${CI_FAILED_CHECKS}
"
  PROMPT="${CI_FOCUS}당신은 Jira 이슈 ${ISSUE_KEY} 의 '기존 PR'에서 실패한 CI 를 초록으로 만듭니다. 새 PR/새 브랜치는 만들지 마세요.
대상 repo 들은 아래 경로에 clone 되어 있습니다(여러 repo 일 수 있음):
${REPO_LIST_TEXT}
${CI_FAILED_TEXT}
[매우 중요] 헤드리스 1회 실행입니다. 백그라운드로 미루지 말고 이 턴 안에서 끝까지 동기 수행하세요. 오래 걸리는 테스트/빌드는 Bash 'timeout' 파라미터를 넉넉히(최대 600000ms=10분) 줘서 '포그라운드'로 실행하세요(기본 120초를 넘기면 자동 백그라운드로 넘어가 헤드리스에서 유실됨). 'Monitor'·대기 루프·waiter 로 기다리며 턴을 끝내지 마세요.

절차:
1. 'gh pr list --state open --search \"${ISSUE_KEY}\"' 로 이 이슈의 열린 PR 을 찾으세요(위 '대상 PR 한정' 이 있으면 그 PR 만). 없으면 사유를 출력하고 비정상 종료하세요.
2. 실패한 체크를 확인하세요: 'gh pr checks <번호> --repo <owner/repo>'.
3. '실패한 잡의 로그를 반드시 읽으세요' — 로그를 안 보고 원인을 추측해 고치지 마세요.
   'gh run view <실행id> --repo <owner/repo> --log-failed' (실행id 는 체크 URL 의 '/actions/runs/<id>' 부분).
   로그가 너무 길면 실패 잡별로 'gh run view --job <잡id> --log-failed' 로 좁혀 읽으세요.
4. 로그를 근거로 원인을 '두 갈래'로 분류하세요. 근거 없는 분류는 금지이며, 어느 쪽인지 판단 근거를 출력에 남기세요.
   (a) '코드와 무관한 일시적 실패' — 패키지 미러/레지스트리 다운, 네트워크 타임아웃, 러너 자원 부족, 외부 서비스 5xx, 도커 이미지 pull 실패, 명백한 플레이크(재실행하면 통과하는 경합) 등.
       → 코드를 고치지 말고 'gh run rerun <실행id> --repo <owner/repo> --failed' 로 실패 잡만 재실행하세요.
         재실행을 걸었으면 결과를 기다리지 말고(다음 회차가 확인합니다), 마지막 줄에 정확히 '${CI_RERUN_MARK}' 한 줄만 출력하고 정상 종료하세요.
   (b) '이 PR 의 코드/설정 때문에 깨진 것' — 테스트 실패, 타입·린트 오류, 컴파일 실패, 마이그레이션 충돌, 이 PR 이 바꾼 설정 탓의 실패 등.
       → 아래 5~8 로 진행하세요.
   판단이 애매하면 (b) 로 보고 고치세요. 단, 같은 잡이 이미 재실행으로 한 번 더 깨졌다면 그건 플레이크가 아닙니다.
5. 그 PR 의 head 브랜치를 checkout 하세요('gh pr view <번호> --json headRefName' → 'git fetch origin' → 'git checkout <head>' → 'git pull --ff-only'). base 브랜치에는 절대 커밋/푸시하지 마세요.
6. 실패 원인을 '근본적으로' 고치세요. 다음은 '절대 금지'입니다 — CI 를 초록으로 만드는 것이 목적이지, 검사를 없애는 것이 목적이 아닙니다:
   - 실패하는 테스트를 삭제·주석처리·skip/xfail 처리해서 통과시키기
   - 린트/타입 검사 규칙을 끄거나 무시 주석(noqa·eslint-disable·type: ignore 등)을 덧붙여 덮기
   - CI 워크플로 파일에서 실패하는 잡·스텝을 빼거나 'continue-on-error' 를 붙이기
   테스트가 잘못돼서 고쳐야 하는 경우라면, 왜 테스트가 틀렸는지 근거를 출력에 남기고 테스트를 '올바르게' 고치세요.
7. 고친 뒤 '로컬에서' 같은 검사를 포그라운드로 돌려 통과를 확인하세요(테스트 수단: ${TEST_DESC} · 빌드 수단: ${BUILD_DESC}). CI 에서 깨진 그 잡에 해당하는 검사를 반드시 포함하세요. 로컬 확인 없이 푸시하지 마세요.
   - env 파일(.env 또는 복사된 env)은 절대 커밋/푸시하지 마세요.
8. 통과하면 그 PR 의 head 브랜치에 커밋·푸시하세요. 커밋 메시지는 'fix(ci): ' 로 시작하고 무엇이 왜 깨졌는지 한 줄로 쓰되, 이슈 키 '${ISSUE_KEY}' 를 포함하세요. 강제 푸시는 하지 마세요(rebase 금지 — 이 모드는 충돌 해소가 아닙니다).
   푸시 후 Jira 이슈 ${ISSUE_KEY} 에 'CI 수정' 코멘트(깨진 잡·원인·수정 요약 + PR URL)를 남기세요. 이슈 '상태·라벨은 바꾸지 마세요'.
   마지막 줄에 정확히 '${CI_PUSHED_MARK}' 한 줄만 출력하고 정상 종료하세요.

고칠 수 없으면(원인 불명, 로컬 재현 불가로 안전한 수정이 불가능, 검사 무력화 외에 방법이 없음) 사유와 읽은 로그의 핵심을 출력하고 '비정상 종료'하세요. 억지로 통과시키지 마세요."
elif [[ -n "${RESOLVE_CONFLICT:-}" ]]; then
  echo ">> [${ISSUE_KEY}] [RESOLVE-CONFLICT] base 충돌 rebase 해소 + 재푸시${REWORK_ONLY_OWNER:+ · 대상 PR ${REWORK_ONLY_OWNER}#${REWORK_ONLY_NUM:-}}"
  CONFLICT_HEAD_BEFORE=""
  [[ -n "${REWORK_ONLY_OWNER:-}" && -n "${REWORK_ONLY_NUM:-}" ]] && CONFLICT_HEAD_BEFORE="$(pr_head_sha "${REWORK_ONLY_OWNER}" "${REWORK_ONLY_NUM}")"
  CONFLICT_FOCUS=""
  if [[ -n "${REWORK_ONLY_OWNER:-}" && -n "${REWORK_ONLY_NUM:-}" ]]; then
    CONFLICT_FOCUS="[대상 PR 한정] 이번 작업은 오직 '${REWORK_ONLY_OWNER}' 저장소의 PR #${REWORK_ONLY_NUM} 하나에만 수행하세요. 그 외 repo/PR 은 절대 건드리지 마세요.
"
  fi
  PROMPT="${CONFLICT_FOCUS}당신은 Jira 이슈 ${ISSUE_KEY} 의 '기존 PR'의 base 브랜치 충돌을 'rebase'로 해소하고 같은 PR 을 갱신합니다. 새 PR/새 브랜치는 만들지 마세요.
대상 repo 들은 아래 경로에 clone 되어 있습니다(여러 repo 일 수 있음):
${REPO_LIST_TEXT}

[매우 중요] 헤드리스 1회 실행입니다. 백그라운드로 미루지 말고 이 턴 안에서 끝까지 동기 수행하세요. 오래 걸리는 테스트/빌드는 Bash 'timeout' 파라미터를 넉넉히(최대 600000ms=10분) 줘서 '포그라운드'로 실행하세요(기본 120초를 넘기면 자동 백그라운드로 넘어가 헤드리스에서 유실됨). 'Monitor'·대기 루프·waiter 로 기다리며 턴을 끝내지 마세요.

각 repo 에 대해(위 '대상 PR 한정' 이 있으면 그 PR 만):
1. 'gh pr list --state open --search \"${ISSUE_KEY}\"' 로 이 이슈의 열린 PR 을 찾으세요. 없으면 그 repo 는 건너뜁니다.
2. 그 PR 의 base·head 브랜치를 확인하세요: 'gh pr view <번호> --json baseRefName,headRefName,mergeable'.
3. 'git fetch origin' 후 그 PR 의 head 브랜치를 checkout 하세요.
4. base 최신을 반영해 충돌을 해소합니다: 'git rebase origin/<base>' 를 실행하세요.
   - 이미 base 최신이라 rebase 가 불필요하면(충돌·뒤처짐 없음) 그 사유를 출력하고 이 repo 는 '건너뜁니다'. 절대 강제 푸시하지 마세요.
   - 충돌이 나면, 각 충돌 파일을 열어 '양쪽 변경의 의도를 모두 보존'하도록 신중히 해소하세요(이 PR 의 작업 의도 + base 의 최신 변경 둘 다). 한쪽을 무성의하게 통째로 버리지 마세요. 해소한 파일마다 'git add <파일>' → 모두 처리되면 'git rebase --continue'. 남은 충돌이 없어질 때까지 반복하세요. 도저히 안전하게 해소할 수 없으면 'git rebase --abort' 후 사유를 출력하고 비정상 종료하세요(강제 푸시 금지).
5. PR 전 검증(중요): rebase 로 깨진 게 없는지 확인하세요. 테스트 수단(${TEST_DESC})이 있으면 '포그라운드'로 통과할 때까지 수정, 없으면 빌드(${BUILD_DESC})만 시도(수단 없으면 생략). 검증 실패면 사유를 출력하고 비정상 종료하세요(푸시 금지).
   - env 파일(.env 또는 복사된 env)은 절대 커밋/푸시하지 마세요.
6. 검증 통과 후에만 'git push --force-with-lease origin <head 브랜치>' 로 그 PR 의 head 브랜치를 갱신하세요(rebase 라 force 필요). '--force-with-lease' 를 쓰고, 절대 base 브랜치(예: ${BASE_BRANCH})에는 push 하지 마세요. 새 PR 은 만들지 마세요.
7. 갱신 후 Jira 이슈 ${ISSUE_KEY} 에 'base 충돌 rebase 해소 완료' 코멘트(해소한 repo/PR·검증 결과 요약 + PR URL)를 남기세요. 이슈 '상태·라벨은 바꾸지 마세요'.
충돌을 하나도 해소하지 못했으면(해소 대상 없음 등) 사유를 출력하고 비정상 종료하세요. 완료 후 갱신한 PR URL 을 출력하세요."
else
  echo ">> [${ISSUE_KEY}] [BUILD] 답변 반영 + 개발 + PR (대상 repo ${#R_URL[@]}개)"
  PROMPT="당신은 Jira 이슈 ${ISSUE_KEY} 를 아래 대상 repo 들에서 구현합니다(여러 repo 일 수 있음). 각 repo 는 표시된 경로에 clone 되어 있습니다:
${REPO_LIST_TEXT}

[매우 중요 — 실행 방식 제약] 이 작업은 대화형이 아닌 '헤드리스 1회 실행'입니다. 이 턴이 끝나면 프로세스는 즉시 종료되며, 어떤 예약된 재개도 일어나지 않습니다. 따라서:
  - 'run_in_background', 'ScheduleWakeup', 'Monitor', 'send_later', 백그라운드 프로세스('&', nohup 등), wakeup/알림 예약을 '절대' 사용하지 마세요. 이런 걸 걸고 턴을 끝내면 예약은 실행되지 않고 작업은 미완으로 유실됩니다.
  - 테스트·빌드는 반드시 '포그라운드'로 실행하고, 그 명령이 완전히 끝나 종료 코드를 받을 때까지 '그 자리에서' 기다리세요(수 분 이상 걸려도 그대로 대기). '테스트가 도는 동안 다른 일을 준비'하려 하지 말고, 결과를 받은 '뒤에야' 커밋/푸시/PR 로 진행하세요.
  - [매우 중요 — 긴 테스트/빌드 처리] Bash 도구는 기본 120초를 넘긴 명령을 '자동으로 백그라운드로' 넘깁니다. 헤드리스에서는 그 순간 작업이 유실됩니다. 그러니 오래 걸리는 테스트/빌드는 반드시 Bash 'timeout' 파라미터를 넉넉히(최대 600000ms=10분) 지정해 '포그라운드'로 한 번에 끝내세요. 명령이 이미 백그라운드로 넘어갔다면 'Monitor'·대기 루프·waiter 로 기다리지 말고, 그 백그라운드 작업을 취소한 뒤 더 큰 timeout 으로 '포그라운드에서 다시' 실행하세요.
  - 전체 스위트가 10분으로도 부족하면, 백그라운드 대기로 턴을 끝내지 말고 '변경 영향 범위의 모듈/클래스 단위'로 테스트를 좁혀 포그라운드에서 통과를 확인하세요(전체를 못 돌린 경우 그 사유를 출력).
  - 아직 끝나지 않은 백그라운드 작업이나 '나중에 확인하겠다'를 근거로 턴을 종료하지 마세요.
테스트/빌드/커밋/푸시/PR/상태전환을 모두 '이 턴 안에서 동기적으로' 끝까지 수행한 뒤 종료하세요(오래 걸려도 끝까지 대기).

[브랜치 위생 — 매우 중요] 작업 브랜치에 '절대 merge 커밋을 만들지 마세요'. base(${BASE_BRANCH})의 최신 변경을 반영하거나 base 와의 충돌을 해소할 때 'git merge origin/${BASE_BRANCH}'(= base 를 브랜치로 merge) 를 '절대 쓰지 마세요' — merge 커밋이 생기면 GitHub 의 'Rebase and merge' 가 막혀('This branch cannot be rebased due to conflicts') PR 병합이 어려워집니다. 대신 반드시 'git fetch origin && git rebase origin/${BASE_BRANCH}' 로 rebase 해서 브랜치를 base 위에 선형으로 유지하세요. rebase 중 충돌은 양쪽 의도를 보존해 해소('git add' → 'git rebase --continue')하고, '이미 원격에 push 된 브랜치를 rebase 했다면' 'git push --force-with-lease' 로 갱신하세요(아직 push 전이면 일반 push). base 브랜치 자체에는 절대 push 하지 마세요.
PR 을 하나도 생성하지 못했다면 절대 완료로 간주하지 말고, 사유를 출력하고 비정상 종료하세요(다음 주기에 재시도됩니다).
${PARK_INSTR}
${DECISION_INSTR}
${REQUEST_INSTR}
[예외 — 이미 반영됨] 카드가 요구한 변경이 '이미' base(${BASE_BRANCH}) 에 들어가 있어 어느 repo 에도 바꿀 코드가 전혀 없을 때만: 반영한 커밋 SHA 를 찾고, 카드의 확인 기준을 그 코드와 관련 테스트로 직접 확인하세요. 확인되면 커밋·PR 을 만들지 말고 마지막 줄에 정확히 '${ALREADY_DONE_MARK}: <repo>@<커밋 SHA> · <확인한 테스트·결과>' 한 줄을 출력한 뒤 정상 종료하세요(카드 완료 전환은 자동화가 합니다). 일부라도 남은 작업이 있거나 확인이 불확실하면 이 마커를 쓰지 말고 구현하세요.

1. Jira 이슈 ${ISSUE_KEY} 의 설명과 '모든 코멘트'(특히 담당자 ${ASSIGNEE_NAME} 의 답변), 그리고 라벨을 읽으세요.
2. build 진입 조건은 다음 '둘 다' 충족입니다. 둘 중 하나라도 없으면 어떤 코드 변경/커밋/PR도 하지 말고
   정확히 'SKIP: awaiting answers' 한 줄만 출력하고 종료하세요. (다음 주기에 다시 시도됩니다.)
   (a) 이슈에 '${ANSWERED_LABEL}' 라벨이 붙어 있을 것 (담당자가 답변 완료를 명시한 신호).
   (b) plan 단계의 bot 질문 코멘트 이후에 담당자 ${ASSIGNEE_NAME} 의 실제 답변 코멘트가 존재할 것.
3. 답변이 있으면 그 내용을 반영해 요구된 작업을 구현하세요.
4. PR 전 검증 (중요):
   - 테스트 수단(${TEST_DESC})이 이 프로젝트에 존재하는지 확인하세요.
   - 테스트가 '존재하면' 실행하세요. 실패하면 원인을 고치고 다시 실행하기를 '통과할 때까지' 반복하세요.
     (도저히 통과시킬 수 없으면 사유를 출력하고 비정상 종료하세요. PR 을 만들지 마세요.)
   - 테스트가 '존재하지 않으면' 테스트는 건너뛰고, 빌드/컴파일(${BUILD_DESC})만 시도하세요.
     빌드 수단이 있으면 실행해 통과시키고(실패 시 고쳐서 통과), 빌드 수단 자체가 없으면 이 단계를 건너뜁니다.
   - 검증을 통과(또는 정당하게 건너뜀)한 경우에만 다음 단계로 진행하세요.
5. 구현·검증 후 — 위 '각 repo' 에 대해(변경이 필요 없는 repo 는 건너뜀). **여러 repo 를 수정했다면 repo 마다 각각 별도의 브랜치·PR 을 생성하세요(여러 repo 변경을 하나의 PR 로 합치지 말 것). PR 은 각 repo 의 origin 에 그 repo 변경만 담아 올립니다.**:
   - 해당 repo 디렉토리로 이동(cd)해서 작업하세요.
   - PR 생성 전 'gh pr list' 로 이 이슈의 PR/브랜치가 이미 있는지 확인하고, 있으면 그 repo 는 중복 생성하지 말고 건너뛰세요.
   - 작업 브랜치: plan 이 정한 '타겟 브랜치'를 사용하세요. Jira 이슈 코멘트에서 '${TARGET_BRANCH_MARK} <이름>' 을 찾아(또는 '${TARGET_BRANCH_LABEL}' 라벨 존재 여부로 판단) 그 브랜치명을 확인하고, 원격에 이미 있으니 'git fetch origin && git checkout <타겟브랜치>' 로 그 브랜치에서 작업하세요. (타겟 브랜치를 못 찾은 경우에만 feature/${ISSUE_KEY}-<짧은-설명> 를 새로 생성)
   - 명확한 메시지로 커밋(메시지 하단에 '${ISSUE_KEY}' 명시) → 'origin' 의 그 브랜치로 push.
   - gh CLI('gh pr create')로 그 repo 의 base 브랜치를 target 으로 PR 을 생성하고 PR URL 을 출력하세요. **PR 본문 맨 위에 '${TARGET_BRANCH_MARK} <타겟브랜치>' 한 줄을 반드시 포함**해 이 PR 이 그 타겟 브랜치의 PR 임을 표시하고, 생성 후 'gh pr edit <번호> --add-label ${TARGET_BRANCH_LABEL}' 로 PR 라벨을 답니다(라벨이 repo 에 없으면 'gh label create ${TARGET_BRANCH_LABEL} -c \"#22c55e\" -d \"claude 타겟 브랜치 PR\"' 로 만든 뒤 재시도, 실패해도 무방).
     ${PR_BODY_INSTR}
   - (보안) env 파일(.env 또는 복사된 env 파일)은 절대 커밋/푸시하지 마세요. 커밋 전 git status 로 확인하세요.
6. 최소 한 개 repo 에서 PR 을 생성한 뒤 마무리로:
   a) ${SUMMARY_INSTR}
      (변경한 모든 repo 의 PR URL·브랜치를 repo 별로 나열하세요.)
   b) 이슈에 '${PR_OPEN_LABEL}' 라벨을 추가하세요(= PR 올림/병합 대기 표시). 이슈 '상태는 변경하지 마세요'.
      (병합은 사람이 리뷰 후 대시보드에서 수행하며, 그때 완료 상태로 전환됩니다.)
완료 후 결과(repo별 테스트/빌드 결과 · 브랜치 · PR URL) 요약을 출력하세요."
fi

# ===== 실행 장비 — build 계열(build · 리뷰 반영 · CI 수정 · 충돌 해소)의 빌드 · 테스트를 돌릴 사내 기기 =====
# 대시보드가 카드 라벨(worker-*) · plan 의 REQUIRES: · 프로젝트 기본값과 기기 사양을 맞춰 고른다. claude · git · PR 은 메인 디바이스에서.
DEVICE_INSTR=""
AGENT_DEVICE=""; AGENT_INSTR=""
if [[ "${PHASE}" != "plan" && -n "${DASHBOARD_URL:-}" ]] && command -v curl >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then
  if [[ -n "${CI_FIX:-}" ]]; then AW_PHASE=ci; elif [[ -n "${RESOLVE_CONFLICT:-}" ]]; then AW_PHASE=conflict; elif [[ -n "${REWORK:-}" ]]; then AW_PHASE=rework; else AW_PHASE=build; fi
  _pick="$(curl -s -m 20 -X POST -H 'Content-Type: application/json' \
    -d "{\"project\":\"${PROJECT_ID:-}\",\"key\":\"${ISSUE_KEY}\"}" "${DASHBOARD_URL}/api/devices/pick" 2>/dev/null || true)"
  _pick_lines="$(printf '%s' "${_pick}" | node "${SELF_DIR}/dashboard/device-pick-lines.js" 2>/dev/null || true)"
  # $(...) 가 끝의 빈 줄을 지우므로 마지막 칸이 비면 read 가 EOF 로 실패한다 — set -e 에 걸리지 않게.
  { IFS= read -r _dev_id; IFS= read -r _dev_name; IFS= read -r _dev_os; IFS= read -r _dev_caps; IFS= read -r _dev_unmet; IFS= read -r _dev_req; IFS= read -r _dev_reason; IFS= read -r _dev_agent; } <<< "${_pick_lines}" || true
  if [[ -n "${_dev_id:-}" ]]; then
    export AW_DEVICE="${_dev_id}" AW_KEY="${ISSUE_KEY}" AW_PHASE AW_DASHBOARD_URL="${DASHBOARD_URL}" AW_PROJECT_ID="${PROJECT_ID:-}"
    export PATH="${SELF_DIR}/bin:${PATH}"
    echo ">> [${ISSUE_KEY}] 실행 장비: ${_dev_name} (${_dev_os}) — ${_dev_reason}"
    # 기기 OS 에 맞는 명령 문법 — Windows 는 PowerShell 5.1(&& 없음, 마지막 명령의 종료 코드만 돌아옴)
    case "${_dev_os}" in
      windows) _dev_shell="
  - 이 기기는 Windows 입니다. remote-run 명령은 Windows PowerShell 5.1 로 돕니다: '&&' · '||' 가 없고, ';' 로 이으면 마지막 명령의 종료 코드만 돌아옵니다. 단계마다 실패를 끊으세요 — 예: remote-run -- 'npm ci; if (\$LASTEXITCODE) { exit \$LASTEXITCODE }; npm test'. 경로는 '\\' 또는 '/', 환경 변수는 \$env:NAME='값'. .sh 스크립트 · make 는 기기에 bash/make 가 없으면 돌지 않으니 그 레포의 Windows 방식(npm 스크립트 · .ps1 · .cmd · gradlew.bat · mvn)을 쓰세요.
  - Windows 동기화는 tar 라 메인 디바이스에서 지운 파일이 기기에 남습니다. 파일을 지우거나 옮겼다면 명령 앞에서 지우세요(예: Remove-Item -Recurse -Force <경로> -ErrorAction SilentlyContinue).
  - 줄바꿈(CRLF) · 경로 구분자 · 대소문자 무시 파일 시스템 차이로 생기는 실패는 이 기기에서만 재현될 수 있습니다 — Windows 관련 카드면 바로 그 확인이 목적입니다." ;;
      linux) _dev_shell="
  - 이 기기는 Linux 입니다. 명령은 bash -lc 로 돌고(&& 사용 가능), 도구 경로 · JAVA_HOME 등은 기기의 ~/autopilot-worker/tools/env.sh 가 미리 잡아 둡니다." ;;
      *) _dev_shell="
  - 이 기기는 macOS 입니다. 명령은 bash -lc 로 돌고(&& 사용 가능), 도구 경로 · JAVA_HOME 등은 기기의 ~/autopilot-worker/tools/env.sh 가 미리 잡아 둡니다." ;;
    esac
    DEVICE_INSTR="

[실행 장비 — 빌드 · 테스트는 '${_dev_name}' 에서] 이 카드의 빌드 · 테스트 · 실행 검증은 사내 기기 '${_dev_name}'(${_dev_os} · ${_dev_caps})에서 돌립니다(${_dev_reason}).
  - 각 repo 폴더에서 remote-run -- '<명령>' 형태로 실행하세요. remote-run 은 그 폴더를 기기 ~/autopilot-worker/<repo>/${ISSUE_KEY}/ 로 동기화(.git · node_modules · 빌드 결과 제외)한 뒤 기기에서 명령을 돌리고, 출력과 기기 쪽 종료 코드를 그대로 돌려줍니다. 기기 · 카드 키는 이미 환경 변수로 지정되어 있습니다.
  - 의존성 설치도 같은 명령 안에서 기기에서 하세요(예: remote-run -- '<설치>; <테스트>' — 아래 OS 문법을 따르세요). 코드를 고친 뒤 다시 검증할 때도 remote-run 을 다시 부르면 바뀐 파일만 동기화됩니다.${_dev_shell}
  - remote-run 도 포그라운드로, Bash timeout 을 넉넉히(최대 600000ms) 주고 끝날 때까지 기다리세요. 기기 쪽 제한 시간은 기본 30분(--timeout <초> 로 조정)입니다.
  - 실패가 코드 문제가 아니라 이 기기 플랫폼과 레포가 맞지 않아서라면(예: Windows 인데 레포 빌드가 bash · make · Linux 경로 전용, 그 OS 용 도구 체인 자체가 없음) 같은 OS 에서 계속 우회하지 말고 remote-run --reassign \"<사유 한 줄>\" 을 부르세요. 그 OS 를 빼고 다른 OS 기기로 바꿔 예약하고(이후 remote-run 은 자동으로 새 기기에서 돎), 레포에 「그 OS 비호환」을 기록해 다음 카드부터 그 OS 로 보내지 않습니다. 종료 코드 0 = 새 기기로 바뀜(그 OS 문법으로 다시 검증), 3 = 맞는 다른 기기 없음(메인 디바이스에서 직접 검증), 4 = 카드 조건이 이 OS 를 요구해 바꾸지 않음(이 기기에서 고쳐서 검증 — 그 OS 전용 버그 카드). PR 본문 검증 절에 기기 변경 이력과 사유를 적으세요.
  - 기기에 연결할 수 없거나 동기화가 실패하면(종료 코드 2 · 98) 메인 디바이스에서 같은 검증을 돌리고, 그 사실을 PR 본문 검증 절에 적으세요.
  - git(커밋 · push · rebase) · gh · Jira 작업은 메인 디바이스(로컬)에서 합니다. 기기에서 git 명령을 돌리지 마세요.
  - PR 본문 검증 절에 '실행 장비: ${_dev_name} (${_dev_os})' 와 돌린 명령 · 결과를 남기세요."
    # 기기가 에이전트 실행을 받으면(에이전트 모드 · claude · gh · 토큰) 코드 개발까지 그 기기에서 — 실패하면 위 지시로 메인 디바이스에서.
    if [[ "${_dev_agent:-}" == "1" && "$(engine_name)" == "claude" ]]; then
      AGENT_DEVICE="${_dev_id}"
      echo ">> [${ISSUE_KEY}] 에이전트도 실행 장비에서: ${_dev_name}"
      AGENT_INSTR="

[실행 장비 — 이 에이전트는 '${_dev_name}'(${_dev_os} · ${_dev_caps})에서 돌고 있습니다] 코드 수정 · 빌드 · 테스트 · git(커밋 · push) · gh(PR)를 모두 이 기기에서 직접 하세요. remote-run 은 쓰지 않습니다.${_dev_shell}
  - 작업 폴더는 위에 적힌 경로 그대로입니다(메인 디바이스가 이 기기로 동기화해 두었고, 끝나면 결과를 되가져갑니다). 그 밖의 경로에 결과를 두지 마세요.
  - GitHub 은 환경 변수 GH_TOKEN 으로 인증됩니다(https push · gh 모두). 기기의 git 설정 · 자격 증명을 바꾸지 마세요.
  - GitHub · Jira 인증은 메인 디바이스가 실행할 때마다 환경 변수로 넘깁니다. 그래도 GH_TOKEN 이 비어 push · PR 이 안 되면 '사람 작업 대기'로 두지 말고 커밋을 남긴 채 실패로 끝내세요 — 러너가 다시 돌리며 메인에서 새로 받습니다.
  - Atlassian MCP 도구가 없으면 Jira 는 REST 로 하세요: JIRA_SITE · ATLASSIAN_EMAIL · ATLASSIAN_TOKEN 환경 변수로 curl(Basic 인증).
  - PR 본문 검증 절에 '실행 장비: ${_dev_name} (${_dev_os}) — 에이전트 실행' 과 돌린 명령 · 결과를 남기세요."
    fi
  elif [[ -n "${_dev_unmet:-}" ]]; then
    echo ">> [${ISSUE_KEY}] 실행 장비: 없음 — ${_dev_reason}"
    DEVICE_INSTR="

[실행 장비 없음 — 조건 ${_dev_req}] 이 카드는 ${_dev_req} 환경에서의 검증이 필요하지만 지금 맞는 사내 기기가 없습니다(${_dev_reason}). 멈추지 말고 메인 디바이스에서 할 수 있는 검증(빌드 · 단위 테스트 · 정적 검사)을 끝까지 하고, 그 환경에서만 확인할 수 있는 항목은 PR 본문 검증 절에 '실행 환경 미검증(${_dev_req}): <항목>' 으로 목록을 남기세요."
  elif [[ -n "${_dev_reason:-}" ]]; then
    echo ">> [${ISSUE_KEY}] 실행 장비: 메인 디바이스 — ${_dev_reason}"
  fi
fi

# 첨부(이미지·문서) 인식 지시와 프로젝트 규칙(설정 agentRules)을 모든 단계(plan/build/rework/ci/conflict) 프롬프트에 공통 추가
_PROMPT_TAIL="${IMAGE_INSTR}${DOC_INSTR}${EPIC_CTX}${SENTRY_INSTR:-}${JIRA_CTX}${CONTEXT_INSTR}${PROJECT_RULES_INSTR:-}"
PROMPT_AGENT="${PROMPT}${AGENT_INSTR}${_PROMPT_TAIL}"
PROMPT="${PROMPT}${DEVICE_INSTR}${_PROMPT_TAIL}"

# ===== 실행 + 실패 재시도/백오프 처리 =====
# claude 가 0이 아닌 코드로 종료하면 실패로 보고 카드별 실패 카운터를 증가시킨다.
# (build 의 'SKIP: awaiting answers' 는 정상 종료(0)이므로 실패로 집계되지 않는다.)
STATE_DIR="${CLONE_BASE}/.state"
FAIL_FILE="${STATE_DIR}/${ISSUE_KEY}.fail"
CLAUDE_OUT="${STATE_DIR}/${ISSUE_KEY}.${PHASE}.out"
mkdir -p "${STATE_DIR}"
# 직전 실행의 완료 요약이 남아 잘못 append 되지 않도록 build 시작 전 정리
[[ "${PHASE}" == "build" ]] && rm -f "${SUMMARY_FILE}"

# claude 상세 실행 로그(도구 호출/메시지/결과)를 카드별로 영속 기록 → 대시보드에서 조회
CLAUDE_LOG_DIR="${WORK_DIR}/agent-logs"
mkdir -p "${CLAUDE_LOG_DIR}"
CLAUDE_LOG="${CLAUDE_LOG_DIR}/${ISSUE_KEY}-${PHASE}.log"
{ echo ""; echo "===== $(date -u +%FT%TZ) ${ISSUE_KEY} ${PHASE} 실행 ====="; } >> "${CLAUDE_LOG}"

# 엔진 실행: claude 는 stream-json 렌더 로그, codex/gemini 는 평문 로그로 폴백.
# 최종 결과 텍스트는 CLAUDE_OUT 으로 추출, 종료코드는 ENGINE_STATUS.
set +e
# Artifact 도구는 정의만으로 매 턴 약 1.4만 토큰 — 대상 repo 규칙이 게시를 요구하는 build 계열에만 켠다(env 로 직접 주면 그 값).
[[ -z "${CLAUDE_ARTIFACT:-}" ]] && CLAUDE_ARTIFACT="$(engine_artifact_auto "${PHASE}" "${CI_FIX:-}" ${REPO_DIRS[@]+"${REPO_DIRS[@]}"})"
export CLAUDE_ARTIFACT
if [[ "$(engine_name)" == "claude" ]]; then
  if [[ -n "${CI_FIX:-}" ]]; then RUN_KIND=ci; elif [[ -n "${RESOLVE_CONFLICT:-}" ]]; then RUN_KIND=conflict; else RUN_KIND="${PHASE}"; fi
  MODEL="$(engine_phase_model "${RUN_KIND}")"
  echo ">> [${ISSUE_KEY}] 모델: ${MODEL:-엔진 기본값} (${RUN_KIND})"
fi
echo ">> [${ISSUE_KEY}] Artifact 도구: $([[ "${CLAUDE_ARTIFACT}" == "1" ]] && echo 켬 || echo 끔)"
if [[ -n "${AGENT_DEVICE}" ]]; then
  engine_exec_remote "${PROMPT_AGENT}" "${CLAUDE_LOG}" "${CLAUDE_OUT}" "${AGENT_DEVICE}" "${ISSUE_KEY}" "${CLONE_BASE}" "$(printf '%s\n' ${REPO_DIRS[@]+"${REPO_DIRS[@]}"})"
  if [[ "${ENGINE_STATUS}" -eq 98 ]]; then
    echo ">> [${ISSUE_KEY}] 실행 장비에서 에이전트를 시작하지 못해 메인 디바이스에서 실행합니다(빌드 · 테스트는 remote-run)"
    engine_exec "${PROMPT}" "${CLAUDE_LOG}" "${CLAUDE_OUT}"
  fi
else
  engine_exec "${PROMPT}" "${CLAUDE_LOG}" "${CLAUDE_OUT}"
fi
[[ "${ENGINE_STATUS}" -eq 0 ]]; CLAUDE_OK=$?
set -e

# 결과 분류: PR/브랜치 추출 + 미완료 감지
PR_URL=""; BRANCH_OUT=""; ALL_PRS=""; RESULT="failed"
if [[ "${CLAUDE_OK}" -eq 0 ]]; then
  # 멀티 repo: 생성된 '모든' PR URL 수집(중복 제거, 순서 보존). 첫 번째를 대표로 사용(결과 판정·Slack).
  ALL_PRS="$(grep -oE 'https://github\.com/[^ )]+/pull/[0-9]+' "${CLAUDE_OUT}" | awk '!seen[$0]++' || true)"
  # 새 PR 을 만드는 build 는 이 카드의 PR 만 결과로 본다(답에 언급된 다른 카드 PR 제외).
  # rework · 충돌 해소 · CI 수정은 대상 PR 이 정해져 있어 그대로 둔다.
  if [[ -n "${ALL_PRS}" && "${PHASE}" == "build" && -z "${REWORK:-}" && -z "${RESOLVE_CONFLICT:-}" && -z "${CI_FIX:-}" ]]; then
    ALL_PRS="$(card_own_prs "${ISSUE_KEY}" <<< "${ALL_PRS}" || true)"
  fi
  PR_URL="${ALL_PRS%%$'\n'*}"   # 첫 줄(대표 PR) — 순수 bash(파이프 SIGPIPE 회피)
  # 충돌 해소는 답이 아니라 PR 상태로 판정한다 — 해소 · 푸시를 끝내고도 마지막 답이 엉뚱한 알림 설명으로
  # 끝나 PR 주소가 빠지면 '미완료'로 몰려 에픽이 멈췄다(EKYB-1311).
  if [[ -z "${PR_URL}" && -n "${RESOLVE_CONFLICT:-}" ]] \
     && pr_conflict_resolved "${REWORK_ONLY_OWNER:-}" "${REWORK_ONLY_NUM:-}" "${CONFLICT_HEAD_BEFORE:-}"; then
    PR_URL="https://github.com/${REWORK_ONLY_OWNER}/pull/${REWORK_ONLY_NUM}"; ALL_PRS="${PR_URL}"
    echo ">> [${ISSUE_KEY}] 답에 PR 주소는 없지만 ${REWORK_ONLY_OWNER}#${REWORK_ONLY_NUM} 의 head 가 바뀌고 충돌이 풀림 → 해소 성공으로 판정"
  fi
  # 브랜치명: PR 의 실제 head 브랜치를 우선 사용(feat/·fix/ 등 접두사 무관). 실패 시 출력에서 접두사 포괄 추출.
  if [[ -n "${PR_URL}" ]]; then
    BRANCH_OUT="$(gh pr view "${PR_URL}" --json headRefName --jq '.headRefName' 2>/dev/null || true)"
  fi
  if [[ -z "${BRANCH_OUT}" ]]; then
    BRANCH_OUT="$(grep -oE "(feat|feature|fix|hotfix|bugfix|refactor|chore)/[A-Za-z0-9._/-]*${ISSUE_KEY}[A-Za-z0-9._/-]*" "${CLAUDE_OUT}" | head -n1 || true)"
  fi
  if grep -q 'SKIP:' "${CLAUDE_OUT}"; then
    RESULT="skip"
  elif [[ -n "${REWORK:-}" ]] && grep -qE "^[[:space:]*\`]*${REWORK_FAILED_MARK}:" "${CLAUDE_OUT}"; then
    # 에이전트는 종료코드를 못 바꾸므로 실패를 마커로 받는다. 이게 없으면 '반영 실패'가 무변경(noop)이나
    # PR URL 언급 때문에 성공(rework)으로 잡혀, 승인 루프가 '새 피드백 없음'으로 오해한다(PHYS-411).
    RESULT="failed"
    REWORK_FAIL_REASON="$(grep -E "^[[:space:]*\`]*${REWORK_FAILED_MARK}:" "${CLAUDE_OUT}" | tail -n1 | sed -E "s/^[[:space:]*\`]*${REWORK_FAILED_MARK}:[[:space:]]*//; s/[*\`[:space:]]+\$//")"
    echo ">> [${ISSUE_KEY}] 리뷰 반영 실패: ${REWORK_FAIL_REASON}" >&2
  elif [[ -n "${REWORK:-}" ]] && grep -qE "^[[:space:]*\`]*${NO_REWORK_MARK}[[:space:]*\`]*\$" "${CLAUDE_OUT}"; then
    # 줄 전체가 마커일 때만 — 실패 보고 중에 마커 이름을 언급한 문장은 잡지 않는다.
    # 반영할 새 피드백이 없어 아무것도 고치지 않은 정상 종료. PR 이 갱신되지 않는 게 맞으므로
    # '미완료(재시도 대상)' 로 몰면 안 된다 — 승인 루프가 이걸 반영 실패로 보고 중단했었다.
    RESULT="noop"
    [[ -z "${PR_URL}" && -n "${REWORK_ONLY_OWNER:-}" && -n "${REWORK_ONLY_NUM:-}" ]] \
      && PR_URL="https://github.com/${REWORK_ONLY_OWNER}/pull/${REWORK_ONLY_NUM}"
    echo ">> [${ISSUE_KEY}] 반영할 새 리뷰 피드백 없음 → 변경 없이 종료(정상)"
  elif [[ -n "${CI_FIX:-}" ]]; then
    # CI 수정 모드는 '재실행만' 하고 끝나는 회차가 정상적으로 있다(인프라 플레이크). 그때는 PR 이
    # 갱신되지 않으므로 아래 'PR 없이 종료 → 미완료' 규칙에 걸리면 안 된다.
    RESULT="ci-fix"
    [[ -z "${PR_URL}" && -n "${REWORK_ONLY_OWNER:-}" && -n "${REWORK_ONLY_NUM:-}" ]] \
      && PR_URL="https://github.com/${REWORK_ONLY_OWNER}/pull/${REWORK_ONLY_NUM}"
    if grep -qF "${CI_RERUN_MARK}" "${CLAUDE_OUT}"; then
      echo ">> [${ISSUE_KEY}] CI 실패가 코드와 무관(일시적) → 실패 잡만 재실행"
    elif grep -qF "${CI_PUSHED_MARK}" "${CLAUDE_OUT}"; then
      echo ">> [${ISSUE_KEY}] CI 실패 원인 수정 후 푸시"
    fi
  elif [[ "${PHASE}" == "build" && -z "${REWORK:-}" && -z "${PR_URL}" ]] && grep -qE "^[[:space:]*\`]*${ALREADY_DONE_MARK}:" "${CLAUDE_OUT}"; then
    # 요구 변경이 이미 base 에 있어 PR 이 나올 수 없는 정상 종료 — '미완료'로 몰면 3회 재시도 후 claude-failed 로 끝난다(EKYB-1046).
    # 줄 머리 고정: 마커를 설명하며 문장 중간에 언급한 경우는 잡지 않는다.
    RESULT="already-done"
    ALREADY_DONE_EVIDENCE="$(grep -E "^[[:space:]*\`]*${ALREADY_DONE_MARK}:" "${CLAUDE_OUT}" | tail -n1 | sed -E "s/^[[:space:]*\`]*${ALREADY_DONE_MARK}:[[:space:]]*//; s/[*\`[:space:]]+\$//")"
    echo ">> [${ISSUE_KEY}] 요구 변경이 이미 base 에 반영됨 → PR 없이 완료 처리: ${ALREADY_DONE_EVIDENCE}"
  elif [[ "${PHASE}" == "build" && -z "${PR_URL}" ]] && grep -qE "${PARK_MARK_RE}" "${CLAUDE_OUT}"; then
    # 대기 표시(WAIT_UNTIL·WAIT_FOR·NEEDS_HUMAN)로 끝난 실행은 실패가 아니다. 에픽 러너가 같은 출력으로 대기를 건다.
    # 미완료로 세면 대기했다 깨어날 때마다 횟수가 쌓여 claude-failed · 실패 코멘트 · Slack ❌ 가 나갔다(AML-514).
    RESULT="parked"
    echo ">> [${ISSUE_KEY}] PR 없이 대기 표시로 끝남 → 대기(실패 횟수에 넣지 않음)"
  elif [[ "${PHASE}" == "build" && -z "${PR_URL}" ]]; then
    # build/rework 인데 PR URL 이 없으면 미완료(예: 작업을 백그라운드로 미루고 종료) → 재시도 대상
    RESULT="incomplete"
    echo ">> [${ISSUE_KEY}] PR 없이 종료됨 → 미완료(재시도 대상)" >&2
  elif [[ -n "${REWORK:-}" ]]; then
    RESULT="rework"
  else
    RESULT="success"
  fi
fi

if [[ "${RESULT}" == "success" || "${RESULT}" == "skip" || "${RESULT}" == "rework" || "${RESULT}" == "noop" || "${RESULT}" == "ci-fix" || "${RESULT}" == "already-done" ]]; then
  rm -f "${FAIL_FILE}"
  echo ">> [${ISSUE_KEY}] 완료 (phase=${PHASE}, result=${RESULT})"
  record_history_prs "${RESULT}"   # 생성된 PR 을 repo 별로 각각 이력에 기록(멀티 repo)
  # plan 성공: claude 가 정한 타겟(작업) 브랜치를 각 repo 원격에 생성(base 에서 분기). build 가 이 브랜치로 작업.
  if [[ "${PHASE}" == "plan" && "${RESULT}" == "success" ]]; then
    TARGET_BRANCH="$(grep -oE 'TARGET_BRANCH:[[:space:]]*[A-Za-z0-9._/-]+' "${CLAUDE_OUT}" | tail -n1 | sed -E 's/^TARGET_BRANCH:[[:space:]]*//' || true)"
    [[ -z "${TARGET_BRANCH}" ]] && TARGET_BRANCH="feat/${ISSUE_KEY}-work"
    for idx in "${!R_URL[@]}"; do
      rd="${CLONE_BASE}/${R_NAME[$idx]}-${ISSUE_KEY}"; rb="${R_BRANCH[$idx]}"
      [[ -d "${rd}/.git" ]] || continue
      git -C "${rd}" fetch origin --quiet 2>/dev/null || true
      if git -C "${rd}" ls-remote --exit-code --heads origin "${TARGET_BRANCH}" >/dev/null 2>&1; then
        echo ">> [${ISSUE_KEY}] (${R_NAME[$idx]}) 타겟 브랜치 이미 존재: ${TARGET_BRANCH}"
      elif git -C "${rd}" checkout -B "${TARGET_BRANCH}" "origin/${rb}" >/dev/null 2>&1 && git -C "${rd}" push -u origin "${TARGET_BRANCH}" >/dev/null 2>&1; then
        echo ">> [${ISSUE_KEY}] (${R_NAME[$idx]}) 타겟 브랜치 생성·푸시: ${TARGET_BRANCH} (base ${rb})"
      else
        echo ">> [${ISSUE_KEY}] (${R_NAME[$idx]}) 타겟 브랜치 생성 실패: ${TARGET_BRANCH}" >&2
      fi
    done
  fi
  # 완료 요약을 설명 ADF '맨 아래'에 안전 append(기존 이미지/노드 보존). label 모드 + 요약 파일 존재 시.
  if [[ "${PHASE}" == "build" && "${TRIGGER_MODE}" == "label" && -s "${SUMMARY_FILE}" ]]; then
    if command -v node >/dev/null 2>&1 && [[ -n "${JIRA_SITE:-}" && -n "${ATLASSIAN_EMAIL:-}" && -n "${ATLASSIAN_TOKEN:-}" ]]; then
      ISSUE_KEY="${ISSUE_KEY}" JIRA_SITE="${JIRA_SITE:-}" ATLASSIAN_EMAIL="${ATLASSIAN_EMAIL:-}" ATLASSIAN_TOKEN="${ATLASSIAN_TOKEN:-}" \
        node "${SELF_DIR}/append-summary.js" "${SUMMARY_FILE}" || echo ">> [${ISSUE_KEY}] 완료 내역 설명 append 실패(요약 파일 보존)" >&2
    else
      echo ">> [${ISSUE_KEY}] Jira REST 자격증명 미설정 → 완료 내역 설명 append 생략(요약: ${SUMMARY_FILE})" >&2
    fi
  fi
  # 이미 반영됨: PR 이 없어 병합 경로의 완료 처리를 탈 수 없으니 대시보드가 근거 코멘트 + 완료 전환을 한다.
  # 실패하면 카드는 그대로 남고, 에픽 러너는 'PR 표시 없음' 으로 멈춰 사람에게 넘긴다.
  if [[ "${RESULT}" == "already-done" ]]; then
    DONE_RESP=""
    if [[ -n "${DASHBOARD_URL:-}" ]] && command -v curl >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then
      DONE_BODY="$(node -e 'process.stdout.write(JSON.stringify({ evidence: process.argv[1] }))' "${ALREADY_DONE_EVIDENCE}")"
      DONE_RESP="$(curl -fsS --max-time 60 -X POST -H 'Content-Type: application/json' --data "${DONE_BODY}" \
        "${DASHBOARD_URL}/api/cards/${ISSUE_KEY}/already-done?project=${PROJECT_ID:-}" 2>&1 || true)"
    fi
    if grep -q '"ok":true' <<< "${DONE_RESP}"; then
      echo ">> [${ISSUE_KEY}] 이미 반영됨 → 근거 코멘트 + 완료 전환"
      notify_slack "☑️ [${ISSUE_KEY}] 요구 변경이 이미 base 에 반영돼 PR 없이 완료 처리했습니다(근거는 Jira 코멘트)"
    else
      echo ">> [${ISSUE_KEY}] 이미 반영됨 — 완료 전환 실패(사람 확인 필요): ${DONE_RESP:-DASHBOARD_URL 미설정}" >&2
      notify_slack "⚠️ [${ISSUE_KEY}] 요구 변경이 이미 base 에 있다고 판단했지만 완료 전환에 실패했습니다 — 확인 후 직접 완료 처리해 주세요"
    fi
  fi
  if [[ "${RESULT}" == "success" || "${RESULT}" == "rework" ]]; then
    [[ "${RESULT}" == "rework" ]] && MSG="🔧 [${ISSUE_KEY}] 리뷰 반영 완료(PR 갱신)" || MSG="✅ [${ISSUE_KEY}] ${PHASE} 처리 완료"
    PR_COUNT="$(printf '%s\n' "${ALL_PRS}" | grep -c . || true)"
    if [[ "${PR_COUNT}" -gt 1 ]]; then MSG="${MSG} · PR ${PR_COUNT}건:"$'\n'"$(printf '%s\n' "${ALL_PRS}")"; else
      [[ -n "${PR_URL}" ]] && MSG="${MSG} · PR: ${PR_URL}"
      [[ -n "${BRANCH_OUT}" ]] && MSG="${MSG} · branch: ${BRANCH_OUT}"
    fi
    notify_slack "${MSG}"
    # 개발→PR 후 리뷰 승인 루프까지 연속 진행: 생성된 PR 마다 승인될 때까지 '리뷰 → 반영 → 재리뷰' 반복.
    # 루프가 내부에서 이 카드의 락(<KEY>.lock)을 다시 잡으므로 먼저 놓고 실행한다.
    # 새 PR 이라 반영할 의견이 없으므로 REVIEW_FIRST 로 1회차는 리뷰부터.
    # 이미 루프 안(IN_REVIEW_LOOP)이거나 rework 실행이면 띄우지 않는다 — 루프가 자기 자신을 중첩 실행하게 된다.
    if [[ "${REVIEW_LOOP_AFTER}" == "1" && "${PHASE}" == "build" && -z "${REWORK:-}" && -z "${IN_REVIEW_LOOP:-}" \
          && -f "${SELF_DIR}/run-review-loop.sh" ]]; then
      release_lock
      while IFS= read -r pr_line; do
        [[ -z "${pr_line}" ]] && continue
        pr_or="$(sed -E 's#^https://github\.com/([^/]+/[^/]+)/pull/[0-9]+$#\1#' <<< "${pr_line}")"
        pr_no="$(sed -E 's#^.*/pull/([0-9]+)$#\1#' <<< "${pr_line}")"
        if [[ "${pr_or}" == "${pr_line}" || -z "${pr_no}" ]]; then
          echo ">> [${ISSUE_KEY}] PR URL 파싱 실패 → 리뷰 승인 루프 생략: ${pr_line}" >&2; continue
        fi
        echo ">> [${ISSUE_KEY}] PR 생성 완료 → 리뷰 승인 루프 시작: ${pr_or}#${pr_no}"
        REVIEW_FIRST=1 bash "${SELF_DIR}/run-review-loop.sh" "${ISSUE_KEY}" "${pr_or}" "${pr_no}" \
          || echo ">> [${ISSUE_KEY}] 리뷰 승인 루프 실행 실패: ${pr_or}#${pr_no}" >&2
      done <<< "${ALL_PRS}"
    # 리뷰 반영 후 재리뷰: REVIEW_AFTER=1 이면 이어서 리뷰어(run-review.sh)를 실행해 갱신된 PR 을 다시 리뷰.
    elif [[ "${REVIEW_AFTER:-}" == "1" && -f "${SELF_DIR}/run-review.sh" ]]; then
      echo ">> [${ISSUE_KEY}] 리뷰 반영 완료 → 재리뷰 시작"
      FORCE_REVIEW=1 bash "${SELF_DIR}/run-review.sh" "${ISSUE_KEY}" || echo ">> [${ISSUE_KEY}] 재리뷰 실행 실패" >&2
    fi
  fi
elif [[ "${RESULT}" == "parked" ]]; then
  record_history "${RESULT}" "" "${BRANCH_OUT}"
  exit 1
else
  count=$(( $(cat "${FAIL_FILE}" 2>/dev/null || echo 0) + 1 ))
  echo "${count}" > "${FAIL_FILE}"
  echo ">> [${ISSUE_KEY}] ${RESULT} (phase=${PHASE}, ${count}/${MAX_RETRIES})" >&2
  record_history "${RESULT}" "${PR_URL}" "${BRANCH_OUT}"
  if (( count >= MAX_RETRIES )); then
    echo ">> [${ISSUE_KEY}] 최대 재시도(${MAX_RETRIES}) 초과 → '${FAILED_LABEL}' 라벨 + 실패 코멘트" >&2
    ERR_TAIL="$(tail -n 25 "${CLAUDE_OUT}" 2>/dev/null || true)"
    engine_run_text "Jira 이슈 ${ISSUE_KEY} 의 자동화 처리가 ${MAX_RETRIES}회 연속 실패했습니다.
다음만 수행하고, 코드 변경/커밋/PR 은 절대 하지 마세요:
1) 이슈 ${ISSUE_KEY} 에 '${FAILED_LABEL}' 라벨을 추가하세요.
2) 담당자(${ASSIGNEE_NAME})를 멘션해, 자동화가 반복 실패하여 수동 확인이 필요하다는 코멘트를 남기세요.
   아래 마지막 오류 로그 요약을 코멘트에 포함하세요:
---
${ERR_TAIL}
---" || true
    notify_slack_btn "❌ [${ISSUE_KEY}] ${PHASE} 처리 실패 (${MAX_RETRIES}회 연속) — 수동 확인 필요" "card-run:${PHASE}"
  fi
  exit 1
fi
