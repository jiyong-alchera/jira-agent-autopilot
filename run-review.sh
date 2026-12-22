#!/usr/bin/env bash
#
# run-review.sh <JIRA-ISSUE-KEY>
# --------------------------------------------------------------------------
# 자동화가 만든 build PR(claude-pr 카드의 열린 PR)을 Claude(리뷰어)로 자동 리뷰한다.
#   1) 카드 KEY 로 대상 repo 들의 '열린 PR' 을 찾는다(gh pr list --search KEY).
#   2) 각 PR 에 이미 승인 마커(CLAUDE-REVIEW-APPROVED)가 있으면 스킵(승인 완료 → 영구 스킵).
#   3) 없으면 Claude 에게 PR diff·본문(정리 사항)·기존 코멘트/리뷰·연동 Jira 티켓을 읽혀
#      코드 리뷰를 수행시킨다.
#        - 문제가 있으면: 구체적 지적을 PR 리뷰 코멘트로 남긴다(승인 마커 없음 → 다음 주기 재리뷰).
#        - 문제가 없으면: 고유 승인 마커 코멘트를 남긴다(자기 PR 은 formal approve 불가하므로 마커로 대체).
#
# 매 주기 미승인 PR 은 최신 코멘트를 다시 읽어 재리뷰하고, 한 번 승인 마커가 남으면 이후 스킵한다.
#
# 자동 주기에서 미승인 리뷰가 이미 쌓여 있으면(사용자가 반영 안 함) 리뷰를 또 달지 않고,
# 먼저 '리뷰 반영(rework)'으로 PR 을 전진시킨 뒤 이어서 리뷰한다(리뷰 스택 무한 누적 방지).
# MAX_AUTO_REWORK 회를 넘겨도 미승인이면 자동 반영/리뷰를 멈추고 사람 확인을 요청한다.
#
# env: PROJECT_ID, CARD_REPOS(name\x1furl\x1f...), GH_TOKEN, JIRA_SITE, ASSIGNEE_NAME,
#      CLONE_BASE, HISTORY_FILE, PROJECT_KEY, MAX_AUTO_REWORK(기본 3),
#      REVIEW_APPROVE_CI_WAIT_MIN(승인 알림 전 CI 확정 대기 분, 기본 40 · lib-notify.sh)
#      REVIEW_CI_STATE / REVIEW_CI_FAILED / REVIEW_CI_SHA / REVIEW_CI_WAITED_MIN
#        (리뷰 루프가 재리뷰 직전에 확정한 CI 판정 — HEAD 가 REVIEW_CI_SHA 일 때만 프롬프트에 넣는다)
#      (+ Atlassian MCP 인증은 claude 쪽)
# --------------------------------------------------------------------------
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK_DIR="${WORK_DIR:-${SELF_DIR}}"
# LLM 엔진 추상화(ENGINE/MODEL)
source "${SELF_DIR}/lib-engine.sh"
CLONE_BASE="${CLONE_BASE:-${WORK_DIR}/repos}"
ASSIGNEE_NAME="${ASSIGNEE_NAME:-담당자}"
HISTORY_FILE="${HISTORY_FILE:-${WORK_DIR}/history.jsonl}"
CARD_REPOS="${CARD_REPOS:-}"
APPROVED_MARKER="CLAUDE-REVIEW-APPROVED"   # lib.js REVIEW_APPROVED_MARKER 와 동일해야 함
MAX_AUTO_REWORK="${MAX_AUTO_REWORK:-3}"     # 자동 리뷰 반영(rework) 최대 반복 — 초과 시 자동 반영/리뷰 중단(사람 확인)

# Atlassian MCP 는 다른 호출 전에 cloudId 를 얻으려 'getAccessibleAtlassianResources' 를 매번 부른다.
# 사이트 호스트명이 cloudId 자리에 그대로 동작하므로(설정에 UUID 가 있으면 그것을 우선) 미리 알려 왕복을 없앤다.
JIRA_CTX=""
if [[ -n "${JIRA_CLOUD_ID:-}" ]]; then
  JIRA_CTX="
[Atlassian MCP] cloudId 는 '${JIRA_CLOUD_ID}' 입니다. 이 값을 그대로 쓰고 'getAccessibleAtlassianResources' 로 다시 찾지 마세요."
fi

ISSUE_KEY="${1:-}"
if [[ -z "${ISSUE_KEY}" ]]; then echo "Usage: $0 <JIRA-ISSUE-KEY>" >&2; exit 1; fi

if ! command -v gh >/dev/null 2>&1; then echo "ERROR: 'gh' (GitHub CLI) 가 필요합니다." >&2; exit 1; fi
if ! engine_available; then echo "ERROR: 엔진 '$(engine_name)' 의 CLI 를 찾을 수 없습니다. 설치/PATH/로그인을 확인하세요." >&2; exit 1; fi

record_history() {  # result pr
  local result="$1" pr="${2:-}" ts
  ts="$(date -u +%FT%TZ)"
  mkdir -p "$(dirname "${HISTORY_FILE}")"
  printf '{"ts":"%s","project":"%s","key":"%s","phase":"review","result":"%s","pr":"%s","branch":""}\n' \
    "${ts}" "${PROJECT_ID:-}" "${ISSUE_KEY}" "${result}" "${pr}" >> "${HISTORY_FILE}"
}
# Slack 알림 (SLACK_WEBHOOK_URL 미설정 시 스킵)
notify_slack() {
  [[ -z "${SLACK_WEBHOOK_URL:-}" ]] && return 0
  command -v curl >/dev/null 2>&1 || return 0
  curl -fsS -X POST -H 'Content-type: application/json' \
    --data "{\"text\":\"$1\"}" "${SLACK_WEBHOOK_URL}" >/dev/null 2>&1 || true
}

# 버튼(Block Kit) 포함 알림 — Slack 에서 바로 병합·재개 등을 실행하게 한다.
# 인자: <텍스트> [액션 ...]  (액션 형식은 slack-notify.js 참고). node 가 없으면 텍스트만 보낸다.
notify_slack_btn() {
  [[ -z "${SLACK_WEBHOOK_URL:-}" ]] && return 0
  if ! command -v node >/dev/null 2>&1; then notify_slack "$1"; return 0; fi
  ISSUE_KEY="${ISSUE_KEY:-}" PROJECT_ID="${PROJECT_ID:-}" \
    node "${SELF_DIR}/slack-notify.js" "$@" >/dev/null 2>&1 || true
}
# 리뷰 승인 알림의 CI 게이트(notify_review_approved) — notify_slack_btn 정의 뒤에 source 한다.
source "${SELF_DIR}/lib-notify.sh"

# 동시 실행 방지 락(빌드 락과 별개 — review 전용)
STATE_DIR="${CLONE_BASE}/.state"; mkdir -p "${STATE_DIR}"
LOCK_DIR="${STATE_DIR}/${ISSUE_KEY}.review.lock"
if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
  echo "SKIP: [${ISSUE_KEY}] 리뷰 이미 처리 중(lock)"; exit 0
fi
printf 'review' > "${LOCK_DIR}.phase" 2>/dev/null || true
printf '%s' "$$" > "${LOCK_DIR}.pid" 2>/dev/null || true
trap 'rmdir "${LOCK_DIR}" 2>/dev/null || true; rm -f "${LOCK_DIR}.phase" "${LOCK_DIR}.pid" 2>/dev/null || true' EXIT

# 대상 repo(owner/name) 목록 파싱
declare -a R_OWNER
if [[ -n "${CARD_REPOS}" ]]; then
  while IFS=$'\x1f' read -r _n _u _rest; do
    [[ -z "${_u:-}" ]] && continue
    _or="$(printf '%s' "${_u}" | sed -E 's#\.git$##; s#^.*[:/]([^/:]+/[^/]+)$#\1#')"
    [[ -n "${_or}" ]] && R_OWNER+=("${_or}")
  done <<< "${CARD_REPOS}"
fi
if [[ ${#R_OWNER[@]} -eq 0 ]]; then echo "SKIP: [${ISSUE_KEY}] 대상 repo 없음"; exit 0; fi

CLAUDE_LOG_DIR="${WORK_DIR}/agent-logs"; mkdir -p "${CLAUDE_LOG_DIR}"

# 카드 첨부(이미지+문서) — Claude 가 Read 로 인식하도록 리뷰 프롬프트에 경로 주입.
# 스케줄 루프는 run-cycle 가 CARD_IMAGES/CARD_DOCS 를 넣어주지만, 대시보드 단건 리뷰·승인 루프의
# 재리뷰는 run-cycle 를 거치지 않아 비어 있다 → 여기서 직접 받는다(run-jira-agent.sh 와 동일).
if [[ -z "${CARD_IMAGES:-}${CARD_DOCS:-}" && -f "${SELF_DIR}/lib-attachments.js" ]] \
   && command -v node >/dev/null 2>&1 && [[ -n "${JIRA_SITE:-}" && -n "${ATLASSIAN_EMAIL:-}" && -n "${ATLASSIAN_TOKEN:-}" ]]; then
  _att="$(node "${SELF_DIR}/lib-attachments.js" "${ISSUE_KEY}" 2>/dev/null || true)"
  CARD_IMAGES="$(printf '%s\n' "${_att}" | sed -n 's/^IMG://p')"
  CARD_DOCS="$(printf '%s\n' "${_att}" | sed -n 's/^DOC://p')"
fi
ATTACH_INSTR=""
if [[ -n "${CARD_IMAGES:-}" ]]; then
  _imgs=""
  while IFS= read -r _p; do [[ -n "${_p}" ]] && _imgs+="       - ${_p}"$'\n'; done <<< "${CARD_IMAGES}"
  ATTACH_INSTR="${ATTACH_INSTR}
   - 연동 Jira 이슈 첨부 '이미지'(스크린샷·다이어그램·UI 시안·오류 화면 등) — 'Read' 도구로 열어 시각적으로 확인하고 요구사항 대비 구현 검토에 활용하세요:
${_imgs}"
fi
if [[ -n "${CARD_DOCS:-}" ]]; then
  _docs=""
  while IFS= read -r _p; do [[ -n "${_p}" ]] && _docs+="       - ${_p}"$'\n'; done <<< "${CARD_DOCS}"
  ATTACH_INSTR="${ATTACH_INSTR}
   - 연동 Jira 이슈 첨부 '문서'(PDF·텍스트·스펙·코드 등. '.docx.txt' 류는 오피스 첨부에서 추출한 텍스트) — 'Read' 도구로 열어 내용을 파악하고 요구사항 대비 구현 검토에 활용하세요:
${_docs}"
fi

# 증분 재리뷰에서는 첨부를 다시 열지 않는다(직전 리뷰에서 이미 검토, 내용도 그대로).
# 다만 새 코멘트가 특정 첨부를 지목할 수 있으므로 '어디에 있는지'만 한 줄로 알려준다.
ATTACH_HINT=""
if [[ -n "${CARD_IMAGES:-}${CARD_DOCS:-}" ]]; then
  _n_img="$(printf '%s' "${CARD_IMAGES:-}" | grep -c . || true)"
  _n_doc="$(printf '%s' "${CARD_DOCS:-}" | grep -c . || true)"
  ATTACH_HINT="
     (첨부 이미지 ${_n_img}장·문서 ${_n_doc}개는 '${STATE_DIR}/${ISSUE_KEY}.images'·'${STATE_DIR}/${ISSUE_KEY}.docs' 에 그대로 있습니다. 새 코멘트가 특정 첨부를 지목할 때만 그 파일 하나만 Read 하세요.)"
fi

# 자동화(봇) 계정 로그인 — 기본은 봇이 만든 PR 만 리뷰(사람 PR 은 자동 리뷰하지 않음).
BOT_LOGIN="$(gh api user --jq .login 2>/dev/null || true)"
# 개별 PR 리뷰 모드(대시보드 'PR 목록'의 '이 PR 리뷰'): 지정 repo/번호의 PR 만 리뷰(사람 PR 포함).
REVIEW_ONLY_OWNER="${REVIEW_ONLY_OWNER:-}"
REVIEW_ONLY_NUM="${REVIEW_ONLY_NUM:-}"
# 개별 PR 지정 시엔 CARD_REPOS 와 무관하게 그 repo 를 직접 대상으로(설정에 없는 repo 의 연동 PR 도 리뷰 가능)
if [[ -n "${REVIEW_ONLY_OWNER}" ]]; then R_OWNER=("${REVIEW_ONLY_OWNER}"); fi

reviewed_any=0
for OR in "${R_OWNER[@]}"; do
  # 개별 PR 모드면 그 repo 만 처리
  [[ -n "${REVIEW_ONLY_OWNER}" && "${OR}" != "${REVIEW_ONLY_OWNER}" ]] && continue
  # 이 이슈의 '열린' PR 목록(draft 제외). 개별 모드가 아니면 봇 author 만.
  # --search 는 PR 본문까지 훑어, 본문에 이 키를 언급한 다른 카드의 PR 도 섞인다(AML-828 → #761) —
  # 대상 PR 을 지정받지 않았으면 head 브랜치나 제목에 키가 있는 PR 만 이 카드의 것으로 본다.
  PRS_JSON="$(gh pr list --repo "${OR}" --search "${ISSUE_KEY}" --state open --json number,url,isDraft,headRefName,title,author 2>/dev/null || echo '[]')"
  NUMS="$(printf '%s' "${PRS_JSON}" | BOT_LOGIN="${BOT_LOGIN}" ONLY_NUM="${REVIEW_ONLY_NUM}" CARD_KEY="${ISSUE_KEY}" node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const bot=process.env.BOT_LOGIN||"",only=process.env.ONLY_NUM||"";const k=String(process.env.CARD_KEY||"").toUpperCase(),own=p=>!k||String(p.headRefName||"").toUpperCase().includes(k)||String(p.title||"").toUpperCase().includes(k);JSON.parse(d).filter(p=>!p.isDraft).filter(p=>only?String(p.number)===only:(own(p)&&(!bot||(p.author&&p.author.login)===bot))).forEach(p=>console.log(p.number))}catch{}})')"
  [[ -z "${NUMS}" ]] && continue

  while IFS= read -r N; do
    [[ -z "${N}" ]] && continue
    PR_URL="https://github.com/${OR}/pull/${N}"
    # 코멘트는 한 번만 조회해 ① 승인 마커 판정 ② 자동 rework 판정 ③ 증분 리뷰 기준점에 공용으로 쓴다.
    CMTS_JSON="$(gh api "repos/${OR}/issues/${N}/comments?per_page=100" 2>/dev/null || echo '[]')"
    # 승인 마커가 이미 있으면 스킵(승인 완료 → 영구 스킵). 단, 수동 실행(FORCE_REVIEW=1)은 강제 재리뷰.
    BODIES="$(printf '%s' "${CMTS_JSON}" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{JSON.parse(d).forEach(c=>console.log(String(c.body||"")))}catch{}})' 2>/dev/null || true)"
    if [[ "${FORCE_REVIEW:-}" != "1" ]] && printf '%s' "${BODIES}" | grep -q "${APPROVED_MARKER}"; then
      echo ">> [${ISSUE_KEY}] ${OR}#${N} 이미 승인됨(마커 존재) → 스킵"
      continue
    fi

    # 자동 주기에서 이미 미승인 리뷰(봇이 남긴 지적 코멘트)가 쌓여 있으면, 리뷰를 또 달지 말고
    # 먼저 '리뷰 반영(rework)'으로 PR 을 전진시킨 뒤 아래에서 이어서 리뷰한다(승인되면 다음 주기부터 스킵).
    # 지적 코멘트에는 고유 마커가 없으므로 '봇(author=BOT_LOGIN)이 남긴 승인 마커 아닌 코멘트 수'로 판별.
    # 수동 단건 리뷰(REVIEW_ONLY_*)와 rework 후 재리뷰 연쇄(FORCE_REVIEW=1)에는 적용하지 않는다(재귀 방지).
    if [[ "${FORCE_REVIEW:-}" != "1" && -z "${REVIEW_ONLY_OWNER}" ]]; then
      BOT_REVIEW_CNT="$(printf '%s' "${CMTS_JSON}" | BOT="${BOT_LOGIN}" MARK="${APPROVED_MARKER}" node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const a=JSON.parse(d),bot=process.env.BOT||"",m=process.env.MARK||"";console.log(a.filter(c=>c.user&&c.user.login===bot).filter(c=>!String(c.body||"").includes(m)).length)}catch{console.log(0)}})' 2>/dev/null || echo 0)"
      if [[ "${BOT_REVIEW_CNT:-0}" -ge 1 ]]; then
        if [[ "${BOT_REVIEW_CNT}" -ge "${MAX_AUTO_REWORK}" ]]; then
          echo ">> [${ISSUE_KEY}] ${OR}#${N} 자동 리뷰 반영 ${BOT_REVIEW_CNT}회에도 미승인 → 자동 반영/리뷰 중단(사람 확인 필요)"
          notify_slack_btn "⏸ [${ISSUE_KEY}] 자동 리뷰 반영 ${BOT_REVIEW_CNT}회 후에도 미승인 · ${OR}#${N} — 사람 확인 필요" "review-loop:${OR}:${N}" "url:🔗 PR 열기:${PR_URL}"
          reviewed_any=1
          continue
        fi
        echo ">> [${ISSUE_KEY}] ${OR}#${N} 미승인 리뷰 ${BOT_REVIEW_CNT}건 존재 → 리뷰 반영(rework) 먼저 실행 후 재리뷰"
        reviewed_any=1
        # run-review.sh 는 repo 를 clone 하지 않으므로 실제 코드 반영은 run-jira-agent.sh(build+REWORK)에 위임한다.
        # REVIEW_AFTER 는 주지 않는다 — 이 스크립트가 아래 리뷰 블록으로 갱신된 PR 을 이어서 리뷰하므로(review 락 재획득·재귀 방지).
        REVIEW_LOOP_AFTER="" REVIEW_AFTER="" IN_REVIEW_LOOP=1 \
          REWORK=1 REWORK_ONLY_OWNER="${OR}" REWORK_ONLY_NUM="${N}" \
          bash "${SELF_DIR}/run-jira-agent.sh" "${ISSUE_KEY}" build \
          || echo ">> [${ISSUE_KEY}] ${OR}#${N} 리뷰 반영(rework) 실패/스킵 — 이어서 리뷰만 진행" >&2
      fi
    fi

    echo ">> [${ISSUE_KEY}] ${OR}#${N} 리뷰 시작"
    reviewed_any=1
    HEAD_SHA="$(gh pr view "${N}" --repo "${OR}" --json headRefOid --jq '.headRefOid' 2>/dev/null || echo "")"

    # ===== 증분 재리뷰 컨텍스트 (토큰 절감) =====
    # 재리뷰인데도 매번 '전체 diff + 전체 코멘트'를 읽으면 회차가 쌓일수록 입력이 누적된다.
    # 별도 마커를 남기지 않고 기존 데이터로 기준점을 구한다:
    #   직전 리뷰 시각 = 봇이 남긴 마지막 코멘트의 created_at
    #   직전 리뷰 커밋 = 그 시각 이전의 마지막 PR 커밋
    # 기준을 못 구하거나(첫 리뷰) 그 커밋이 사라졌으면(force-push/rebase) 전체 리뷰로 폴백한다.
    # REVIEW_FULL=1 이면 항상 전체.
    LAST_TS=""; LAST_SHA=""; LAST_BODY=""
    if [[ "${REVIEW_FULL:-}" != "1" ]]; then
      LAST_TS="$(printf '%s' "${CMTS_JSON}" | BOT="${BOT_LOGIN}" node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const b=process.env.BOT||"",a=JSON.parse(d).filter(c=>c.user&&c.user.login===b);if(a.length)process.stdout.write(String(a[a.length-1].created_at||""))}catch{}})' 2>/dev/null || true)"
    fi
    if [[ -n "${LAST_TS}" ]]; then
      # 직전 리뷰 본문(1건)은 프롬프트에 직접 넣는다 — '이전 지적이 반영됐는지' 판단의 핵심 근거라 필터로 잘리면 안 된다.
      LAST_BODY="$(printf '%s' "${CMTS_JSON}" | BOT="${BOT_LOGIN}" node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const b=process.env.BOT||"",a=JSON.parse(d).filter(c=>c.user&&c.user.login===b);if(a.length)process.stdout.write(String(a[a.length-1].body||"").slice(0,4000))}catch{}})' 2>/dev/null || true)"
      LAST_SHA="$(gh api "repos/${OR}/pulls/${N}/commits?per_page=100" 2>/dev/null | TS="${LAST_TS}" node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const t=process.env.TS||"",a=JSON.parse(d).filter(c=>((c.commit&&c.commit.committer&&c.commit.committer.date)||"")<t);if(a.length)process.stdout.write(String(a[a.length-1].sha||""))}catch{}})' 2>/dev/null || true)"
      if [[ -n "${LAST_SHA}" ]] && ! gh api "repos/${OR}/commits/${LAST_SHA}" --jq '.sha' >/dev/null 2>&1; then
        echo ">> [${ISSUE_KEY}] ${OR}#${N} 직전 리뷰 커밋(${LAST_SHA:0:7})이 없음(force-push/rebase) → 전체 리뷰로 폴백"
        LAST_SHA=""
      fi
    fi

    if [[ -n "${LAST_SHA}" && "${LAST_SHA}" != "${HEAD_SHA}" ]]; then
      echo ">> [${ISSUE_KEY}] ${OR}#${N} 증분 재리뷰: ${LAST_SHA:0:7}...${HEAD_SHA:0:7} (직전 리뷰 ${LAST_TS} 이후)"
      CTX_INSTR="[증분 재리뷰] 이 PR 은 직전에 이미 리뷰했습니다(리뷰 시점 커밋 \`${LAST_SHA}\`, 시각 ${LAST_TS}).
   **전체 diff·전체 코멘트를 다시 읽지 마세요.** 아래 '그 이후'만 읽고 판단하세요:
   - 직전 리뷰 이후 코드 변경(증분 diff): 'gh api repos/${OR}/compare/${LAST_SHA}...${HEAD_SHA}' 응답의 files[] (filename·status·patch).
     patch 가 필요한 파일만 보면 됩니다. 이 요청이 실패할 때만 'gh pr diff ${N} --repo ${OR}' 로 전체를 보세요.
   - PR 제목·본문(정리 사항): 'gh pr view ${N} --repo ${OR} --json title,body,headRefName'
   - 직전 리뷰 이후 새로 달린 코멘트만(사람이 남긴 요청·반론 포함) — created_at 이 '${LAST_TS}' 보다 큰 것만 --jq 로 걸러 읽으세요:
     'gh api repos/${OR}/issues/${N}/comments?per_page=100' (일반 코멘트)
     'gh api repos/${OR}/pulls/${N}/comments?per_page=100' (인라인 코멘트, path·line 포함)
   - 증분 범위 밖의 코드가 꼭 필요하면 그 파일만 'gh api repos/${OR}/contents/<경로>?ref=${HEAD_SHA}' 로 개별 확인하세요(전체 diff 재조회 금지).
   - 연동 Jira 티켓 ${ISSUE_KEY} 의 요구사항·수용조건(Atlassian MCP). 요구사항 대비 구현이 맞는지 대조하세요.
   - 카드 첨부(이미지·문서)는 직전 리뷰에서 이미 검토했고 바뀌지 않았습니다. **다시 열지 마세요.**${ATTACH_HINT}

[직전 리뷰에서 당신이 남긴 지적 — 이번에 반영됐는지 위 증분 diff 로 확인하세요]
${LAST_BODY}
"
    else
      CTX_INSTR="다음을 모두 읽어 맥락을 파악하세요:
   - PR 코드 변경(diff): 'gh pr diff ${N} --repo ${OR}'
   - PR 제목·본문(정리 사항): 'gh pr view ${N} --repo ${OR} --json title,body,headRefName'
   - 기존 리뷰·코멘트(지금까지 오간 피드백, 사람이 새로 남긴 코멘트 포함):
     'gh pr view ${N} --repo ${OR} --comments' 및
     'gh api repos/${OR}/pulls/${N}/comments' · 'gh api repos/${OR}/pulls/${N}/reviews'
   - 연동 Jira 티켓 ${ISSUE_KEY} 의 설명·수용조건·코멘트(Atlassian MCP 의 getJiraIssue 등으로 조회). 요구사항 대비 구현이 맞는지 대조하세요.${ATTACH_INSTR}"
    fi

    PROMPT="당신은 이 GitHub Pull Request 의 '코드 리뷰어'입니다(리뷰 대상 PR 은 자동화가 올린 것이라 직접 approve 는 불가하니 아래 규칙을 따르세요).

대상: repo=${OR}, PR 번호=${N}, PR URL=${PR_URL}, 연동 Jira 이슈=${ISSUE_KEY}${JIRA_CTX}

[매우 중요] 헤드리스 1회 실행입니다. 백그라운드로 미루지 말고 이 턴 안에서 리뷰와 코멘트 작성까지 동기적으로 끝내세요.

1. ${CTX_INSTR}
2. 코드 리뷰를 수행하세요: 요구사항 충족 여부, 버그·엣지케이스, 보안, 에러 처리, 테스트 유무/타당성, 가독성, 회귀 위험 등. 이미 지적된 항목이 반영됐는지도 확인하세요.
3. 판단에 따라 '정확히 한 가지'만 수행하세요:
   (A) 문제가 있으면 → 구체적 지적(파일/라인/이유/제안)을 PR 코멘트로 남기세요:
       'gh pr comment ${N} --repo ${OR} --body-file <파일>' (여러 지적은 하나의 코멘트에 정리). 승인 마커는 절대 남기지 마세요.
   (B) 문제가 없고 요구사항을 올바르게 충족했다고 확신하면 → 아래 '승인 마커 코멘트'를 남기세요(자기 PR 이라 'gh pr review --approve' 는 실패하므로 사용 금지):
       'gh pr comment ${N} --repo ${OR} --body \"✅ ${APPROVED_MARKER}

이 PR 은 자동 리뷰 결과 요구사항을 충족하고 문제가 없어 승인합니다.
- 리뷰어: Claude(자동)
- 근거 요약: <핵심 근거 2~4줄>
<!-- ${APPROVED_MARKER}:${HEAD_SHA} -->\"'
   승인 마커 코멘트에는 반드시 '${APPROVED_MARKER}' 문자열이 포함돼야 합니다(이후 재리뷰 스킵 판정에 사용).
4. 절대 코드를 수정하거나 커밋/푸시/머지하지 마세요. 리뷰(코멘트)만 남깁니다. Jira 상태·라벨도 바꾸지 마세요.
마지막에 결과를 'REVIEW_RESULT: approved' 또는 'REVIEW_RESULT: commented' 한 줄로 출력하세요."
    # 프로젝트 규칙 위반도 리뷰 지적 대상이다
    [[ -n "${PROJECT_RULES_INSTR:-}" ]] && PROMPT="${PROMPT}${PROJECT_RULES_INSTR}
변경이 위 프로젝트 규칙을 어기면 (A)로 지적하세요."
    # 리뷰 루프가 넘긴 CI 판정 — 판정한 커밋이 지금 HEAD 일 때만 쓴다(그 사이 push 됐으면 낡은 값).
    if [[ -n "${REVIEW_CI_STATE:-}" && "${REVIEW_CI_SHA:-}" == "${HEAD_SHA}" ]]; then
      PROMPT="${PROMPT}$(review_ci_instr "${REVIEW_CI_STATE}" "${REVIEW_CI_FAILED:-}" "${REVIEW_CI_WAITED_MIN:-?}")"
    fi

    CLAUDE_LOG="${CLAUDE_LOG_DIR}/${ISSUE_KEY}-review.log"
    { echo ""; echo "===== $(date -u +%FT%TZ) ${ISSUE_KEY} ${OR}#${N} review ====="; } >> "${CLAUDE_LOG}"
    CLAUDE_OUT="${STATE_DIR}/${ISSUE_KEY}.review.out"
    set +e
    engine_exec "${PROMPT}" "${CLAUDE_LOG}" "${CLAUDE_OUT}"
    set -e

    # 승인 여부 재확인(마커가 실제로 남았는지 GitHub 에서 확인 — 신뢰 가능한 판정)
    BODIES2="$(gh api "repos/${OR}/issues/${N}/comments?per_page=100" --jq '.[].body' 2>/dev/null || true)"
    if printf '%s' "${BODIES2}" | grep -q "${APPROVED_MARKER}"; then
      echo ">> [${ISSUE_KEY}] ${OR}#${N} 리뷰 승인(마커 작성)"
      record_history "approved" "${PR_URL}"
      # 승인 알림은 'CI 확정 후' 에만(lib-notify.sh) — pending 상태에서 보낸 [병합] 버튼은 막힌다.
      notify_review_approved "${OR}" "${N}" "${PR_URL}" "[${ISSUE_KEY}] PR 리뷰 승인 · ${OR}#${N}"
    else
      echo ">> [${ISSUE_KEY}] ${OR}#${N} 리뷰 코멘트(미승인 — 다음 주기 재리뷰)"
      record_history "reviewed" "${PR_URL}"
      notify_slack "📝 [${ISSUE_KEY}] PR 리뷰 코멘트(수정 필요) · ${OR}#${N} · ${PR_URL}"
    fi
  done <<< "${NUMS}"
done

[[ "${reviewed_any}" -eq 0 ]] && echo ">> [${ISSUE_KEY}] 리뷰할 미승인 PR 없음"
exit 0
