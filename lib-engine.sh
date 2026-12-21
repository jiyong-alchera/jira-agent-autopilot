#!/usr/bin/env bash
#
# lib-engine.sh — LLM 엔진 추상화(공통 헬퍼)
# --------------------------------------------------------------------------
# 헤드리스 개발/리뷰/탐지에 쓰는 CLI 를 엔진별로 추상화한다. run-jira-agent.sh /
# run-review.sh / detect-cards.sh 가 source 해서 사용한다.
#
# 사용 env:
#   ENGINE   claude | codex | gemini   (기본: claude)
#   MODEL    엔진에 넘길 모델명(비우면 엔진 기본값)
#   CODEX_CMD / GEMINI_CMD   설치 버전별 플래그가 다를 때 명령 자체를 덮어쓰기 위한 훅
#            (예: CODEX_CMD="codex exec". 프롬프트는 마지막 인자로 append 된다.)
#   CLAUDE_ARTIFACT / CLAUDE_CHROME   claude 헤드리스에 Artifact 도구·Chrome 도구를 켬(1). 기본은 끔(0).
#            도구 정의는 매 턴 맥락에 실린다 — Artifact 설명만 약 1.4만 토큰(2026-11-30 실측).
#            run-jira-agent.sh 는 engine_artifact_auto 로 필요한 실행에만 CLAUDE_ARTIFACT=1 을 준다.
#
# 제공 함수:
#   engine_name              현재 엔진명(소문자) 출력
#   engine_phase_model <kind>  plan | ci | conflict | build → 그 단계에 쓸 claude 모델(비면 MODEL 그대로)
#            MODEL_PLAN · MODEL_CI · MODEL_CONFLICT 로 바꾼다(빈 값이면 MODEL). 기본은 Sonnet 5.5 —
#            짧고 판단이 단순한 단계라 build · rework · review(자동 병합 관문)만 MODEL(기본 Opus)로 둔다.
#   engine_artifact_auto <phase> <ci_fix> <repo_dir>...
#            Artifact 도구가 필요한 실행이면 1, 아니면 0 출력(build 계열 · CI 수정 아님 · 대상 repo
#            CLAUDE.md 가 claude.ai Artifact 게시를 요구할 때만)
#   engine_available [eng]   해당(또는 현재) 엔진 CLI 가 PATH 에 있으면 0
#   engine_run_text <prompt> 최종 텍스트만 stdout 으로(탐지 등 경량 용도)
#   claude 는 프롬프트를 표준입력으로 받는다(명령줄에 안 보이게 — ps · pkill -f 에 걸리지 않음).
#   engine_exec <prompt> <log> <out>
#            실행 과정을 <log> 에, 최종 텍스트를 <out> 에 기록. 종료코드는 ENGINE_STATUS.
#            claude 는 stream-json + render-claude-stream.js 로 사람이 읽는 로그를 남기고,
#            codex/gemini 는 평문 로그로 폴백한다.
# --------------------------------------------------------------------------

# 렌더러 위치(각 스크립트가 SELF_DIR 을 정의해 두면 그걸 쓴다)
: "${SELF_DIR:=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"

engine_name() { printf '%s' "${ENGINE:-claude}"; }

ENGINE_LIGHT_MODEL_DEFAULT="claude-sonnet-5-5"
engine_phase_model() {
  local m=""
  case "$1" in
    plan)     m="${MODEL_PLAN-${ENGINE_LIGHT_MODEL_DEFAULT}}" ;;
    ci)       m="${MODEL_CI-${ENGINE_LIGHT_MODEL_DEFAULT}}" ;;
    conflict) m="${MODEL_CONFLICT-${ENGINE_LIGHT_MODEL_DEFAULT}}" ;;
  esac
  printf '%s' "${m:-${MODEL:-}}"
}

engine_artifact_auto() {
  local phase="$1" ci_fix="$2"; shift 2
  [[ "${phase}" == "build" && -z "${ci_fix}" ]] || { printf 0; return; }
  local d
  for d in "$@"; do
    grep -qs 'claude\.ai/artifact/' "${d}/CLAUDE.md" && { printf 1; return; }
  done
  printf 0
}

# 엔진별 실행 명령을 배열로 구성해 전역 _ENGINE_CMD 에 담는다(프롬프트는 호출부에서 append).
# 모델 플래그까지 포함. 알 수 없는 엔진이면 1 반환.
_engine_build_cmd() {
  local engine="${ENGINE:-claude}" model="${MODEL:-}"
  _ENGINE_CMD=()
  case "${engine}" in
    claude)
      # 헤드리스는 Artifact(sdk_default_off)·Chrome 도구가 기본으로 빠진다. 켜려면 각각 1.
      _ENGINE_CMD=(env "CLAUDE_CODE_ARTIFACT=${CLAUDE_ARTIFACT:-0}" claude -p)
      [[ "${CLAUDE_CHROME:-0}" == "1" ]] && _ENGINE_CMD+=(--chrome)
      [[ -n "${model}" ]] && _ENGINE_CMD+=(--model "${model}")
      ;;
    codex)
      if [[ -n "${CODEX_CMD:-}" ]]; then read -r -a _ENGINE_CMD <<< "${CODEX_CMD}"; else _ENGINE_CMD=(codex exec); fi
      [[ -n "${model}" ]] && _ENGINE_CMD+=(-m "${model}")
      ;;
    gemini)
      if [[ -n "${GEMINI_CMD:-}" ]]; then read -r -a _ENGINE_CMD <<< "${GEMINI_CMD}"; else _ENGINE_CMD=(gemini); fi
      [[ -n "${model}" ]] && _ENGINE_CMD+=(-m "${model}")
      _ENGINE_CMD+=(-p)
      ;;
    *)
      return 1
      ;;
  esac
  return 0
}

engine_available() {
  local engine="${1:-${ENGINE:-claude}}"
  case "${engine}" in
    claude) command -v claude >/dev/null 2>&1 ;;
    codex)  command -v "${CODEX_CMD%% *}"  >/dev/null 2>&1 || command -v codex  >/dev/null 2>&1 ;;
    gemini) command -v "${GEMINI_CMD%% *}" >/dev/null 2>&1 || command -v gemini >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}

# 최종 텍스트만 stdout 으로 흘린다(탐지 폴백처럼 파이프 뒷단에서 grep 하는 용도).
engine_run_text() {
  local prompt="$1"
  _engine_build_cmd || { echo "ERROR: 알 수 없는 엔진 '${ENGINE:-}'" >&2; return 3; }
  if [[ "${ENGINE:-claude}" == "claude" ]]; then "${_ENGINE_CMD[@]}" <<< "${prompt}"; else "${_ENGINE_CMD[@]}" "${prompt}"; fi
}

# 에이전트를 실행 장비에서 — engine_exec 와 같은 로그 · 출력, claude 만 기기에서 돈다(bin/remote-agent).
# 기기 연결 · 동기화 · 토큰 문제로 시작도 못 하면 ENGINE_STATUS=98 — 호출한 쪽이 메인 디바이스에서 다시 돌린다.
# 인자: 프롬프트 · 로그 · 출력 · 기기 id · 카드 키 · 작업 베이스 · repo 폴더(줄바꿈 구분)
engine_exec_remote() {
  local prompt="$1" logf="$2" outf="$3" dev="$4" key="$5" base="$6" dirs="$7"
  local renderer="${SELF_DIR}/render-claude-stream.js"
  ENGINE_STATUS=1
  local args=(-p)
  [[ -n "${MODEL:-}" ]] && args+=(--model "${MODEL}")
  args+=(--output-format stream-json --verbose)
  CLAUDE_CODE_ARTIFACT="${CLAUDE_ARTIFACT:-0}" node "${SELF_DIR}/bin/remote-agent" --device "${dev}" --key "${key}" --base "${base}" --dirs "${dirs}" -- "${args[@]}" \
      <<< "${prompt}" 2>>"${logf}" \
    | node "${renderer}" "${logf}" \
    | tee "${outf}"
  local ps=("${PIPESTATUS[@]}")
  local cs="${ps[0]:-1}" rs="${ps[1]:-0}"
  if [[ "${cs}" -eq 98 ]]; then ENGINE_STATUS=98; return 98; fi
  [[ "${cs}" -eq 0 && "${rs}" -eq 0 ]]; ENGINE_STATUS=$?
  return "${ENGINE_STATUS}"
}

# 실행 과정을 log 에, 최종 텍스트를 out 에 기록. 종료코드는 전역 ENGINE_STATUS.
engine_exec() {
  local prompt="$1" logf="$2" outf="$3"
  local engine="${ENGINE:-claude}"
  local renderer="${SELF_DIR}/render-claude-stream.js"
  ENGINE_STATUS=1
  _engine_build_cmd || { echo "ERROR: 알 수 없는 엔진 '${engine}'" >&2; ENGINE_STATUS=3; return 3; }

  if [[ "${engine}" == "claude" ]] && command -v node >/dev/null 2>&1 && [[ -f "${renderer}" ]]; then
    # Claude: stream-json → 사람이 읽는 렌더 로그 + 최종 텍스트.
    # 프롬프트는 표준입력으로 넘긴다 — 인자로 주면 ps 에 그대로 보여, 다른 세션의 'pkill -f <문구>' 가
    # 프롬프트(프로젝트 규칙 속 명령 예시)와 맞아 에이전트가 같이 죽었다(AML-523, 2026-12-07).
    "${_ENGINE_CMD[@]}" --output-format stream-json --verbose <<< "${prompt}" 2>>"${logf}" \
      | node "${renderer}" "${logf}" \
      | tee "${outf}"
    local ps=("${PIPESTATUS[@]}")
    local cs="${ps[0]:-1}" rs="${ps[1]:-0}"
    [[ "${cs}" -eq 0 && "${rs}" -eq 0 ]]; ENGINE_STATUS=$?
  else
    # 비-Claude(또는 렌더러 부재): 평문 로그로 폴백
    "${_ENGINE_CMD[@]}" "${prompt}" 2>&1 | tee "${outf}"
    ENGINE_STATUS=${PIPESTATUS[0]}
    cat "${outf}" >> "${logf}" 2>/dev/null || true
  fi
  return "${ENGINE_STATUS}"
}
