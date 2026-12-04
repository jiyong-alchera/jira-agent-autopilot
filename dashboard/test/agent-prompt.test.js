const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const sh = fs.readFileSync(path.join(__dirname, "..", "..", "run-jira-agent.sh"), "utf8");

// PROMPT="..." 블록 하나를 [PLAN] 표시부터 다음 elif 까지 잘라 낸다.
function planPrompt() {
  const start = sh.indexOf("[PLAN] 카드 검토");
  const end = sh.indexOf('elif [[ -n "${REWORK:-}" ]]', start);
  assert.ok(start > 0 && end > start, "plan 프롬프트 블록을 찾지 못했습니다");
  return sh.slice(start, end);
}

test("plan 프롬프트: 코멘트를 전부 읽게 한다(카드 조회에는 일부만 딸려 온다)", () => {
  const p = planPrompt();
  assert.match(p, /'모든 코멘트'/);
  assert.match(p, /listJiraIssueComments/);
  assert.match(p, /설명보다 우선/);
  // 코멘트 읽기가 코드 검토 · 질문 작성보다 먼저 온다
  assert.ok(p.indexOf("listJiraIssueComments") < p.indexOf("코드베이스를 살펴보고"));
});
