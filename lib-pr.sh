#!/usr/bin/env bash
# PR 상태로 에이전트 결과를 확인하는 헬퍼. run-jira-agent.sh 가 source 한다.

# PR head 커밋 sha. 조회에 실패하면 빈 문자열.
pr_head_sha() {
  gh pr view "$2" --repo "$1" --json headRefOid --jq '.headRefOid' 2>/dev/null || true
}

# 충돌 해소가 실제로 됐는지: head 가 실행 전(before)과 다르고 GitHub 가 MERGEABLE 로 본다.
# 푸시 직후에는 mergeable 이 UNKNOWN 이라 잠시 다시 본다. 에이전트의 마지막 답에 PR 주소가 빠져도
# (엉뚱한 알림에 답하고 끝나는 경우) 해소 · 푸시가 끝났으면 성공으로 잡으려는 것.
pr_conflict_resolved() {
  local owner="$1" num="$2" before="$3"
  local tries="${PR_MERGEABLE_TRIES:-6}" wait="${PR_MERGEABLE_WAIT:-10}" i out head m
  [[ -n "${owner}" && -n "${num}" && -n "${before}" ]] || return 1
  for ((i = 0; i < tries; i++)); do
    out="$(gh pr view "${num}" --repo "${owner}" --json headRefOid,mergeable --jq '.headRefOid + " " + .mergeable' 2>/dev/null || true)"
    head="${out%% *}"; m="${out#* }"
    [[ -z "${head}" || "${head}" == "${before}" ]] && return 1
    [[ "${m}" == "MERGEABLE" ]] && return 0
    [[ "${m}" == "CONFLICTING" ]] && return 1
    (( i + 1 < tries )) && sleep "${wait}"
  done
  return 1
}

# 에이전트 답에서 모은 PR 주소(표준입력, 한 줄에 하나) 중 이 카드의 PR 만 — head 브랜치나 제목에 카드 키가 있는 것.
# 답이 다른 카드의 PR 을 언급하기만 해도 그 PR 을 자기 PR 로 잡아 남의 PR 에 리뷰 루프를 돌렸다(AML-828 → #761).
# 조회에 실패한 주소는 남긴다(일시 오류로 진짜 PR 을 잃지 않게).
card_own_prs() {
  local key="$1" url info
  while IFS= read -r url; do
    [[ -z "${url}" ]] && continue
    info="$(gh pr view "${url}" --json headRefName,title --jq '.headRefName + " " + .title' 2>/dev/null)" || { echo "${url}"; continue; }
    [[ -z "${info}" ]] && { echo "${url}"; continue; }
    if grep -qiF -- "${key}" <<< "${info}"; then echo "${url}"; else echo ">> [${key}] 다른 카드의 PR 이라 결과에서 뺌: ${url} (${info})" >&2; fi
  done
}
