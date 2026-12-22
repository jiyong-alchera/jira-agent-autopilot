const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const LIB = path.join(__dirname, "..", "..", "lib-pr.sh");

// gh 를 흉내 낸다: 호출마다 replies 의 다음 줄을 돌려준다(마지막 줄은 반복).
function fakeGh(replies) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-tools-"));
  fs.writeFileSync(path.join(dir, "replies"), replies.join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "n"), "0");
  fs.writeFileSync(path.join(dir, "gh"), `#!/usr/bin/env bash
n=$(cat "${dir}/n"); echo $((n+1)) > "${dir}/n"
total=$(wc -l < "${dir}/replies"); i=$((n+1)); (( i > total )) && i=$total
sed -n "\${i}p" "${dir}/replies"
`, { mode: 0o755 });
  return dir;
}
const run = (dir, script) => spawnSync("bash", ["-uc", `source "${LIB}"; ${script}`],
  { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, PR_MERGEABLE_WAIT: "0", PR_MERGEABLE_TRIES: "3" } });

test("pr_conflict_resolved: head 가 바뀌고 MERGEABLE 이면 성공", () => {
  const dir = fakeGh(["new MERGEABLE"]);
  assert.equal(run(dir, `pr_conflict_resolved o/r 1 old`).status, 0);
});

test("pr_conflict_resolved: 푸시 직후 UNKNOWN 이면 다시 보고 MERGEABLE 이 되면 성공", () => {
  const dir = fakeGh(["new UNKNOWN", "new MERGEABLE"]);
  assert.equal(run(dir, `pr_conflict_resolved o/r 1 old`).status, 0);
});

test("pr_conflict_resolved: head 가 그대로 · 여전히 충돌 · 계속 UNKNOWN · 조회 실패 · 실행 전 head 모름은 실패", () => {
  for (const [replies, before] of [[["old MERGEABLE"], "old"], [["new CONFLICTING"], "old"], [["new UNKNOWN"], "old"], [[""], "old"], [["new MERGEABLE"], ""]]) {
    const dir = fakeGh(replies);
    assert.notEqual(run(dir, `pr_conflict_resolved o/r 1 "${before}"`).status, 0, JSON.stringify([replies, before]));
  }
});

test("pr_head_sha: gh 가 준 sha 를 그대로, 실패하면 빈 문자열", () => {
  assert.equal(run(fakeGh(["abc123"]), `pr_head_sha o/r 1`).stdout.trim(), "abc123");
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "pr-tools-"));
  fs.writeFileSync(path.join(empty, "gh"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
  const r = run(empty, `pr_head_sha o/r 1`);
  assert.equal(r.status, 0); assert.equal(r.stdout.trim(), "");
});

// 답에 언급된 다른 카드의 PR 을 자기 PR 로 잡지 않는다(AML-828 이 #761(AML-838) 에 리뷰 루프를 돌림).
test("card_own_prs: 브랜치 · 제목에 카드 키가 있는 PR 만, 조회 실패는 남긴다", () => {
  const dir = fakeGh(["feat/AML-838-epic-close release: 1.2.0 (AML-838)", "feat/aml-828-ip 접속 허용 IP", "", "x"]);
  const r = run(dir, `printf '%s\\n' https://github.com/o/r/pull/761 https://github.com/o/r/pull/770 https://github.com/o/r/pull/771 | card_own_prs AML-828`);
  assert.equal(r.status, 0);
  assert.deepEqual(r.stdout.trim().split("\n"), ["https://github.com/o/r/pull/770", "https://github.com/o/r/pull/771"]);
  assert.match(r.stderr, /다른 카드의 PR 이라 결과에서 뺌: https:\/\/github.com\/o\/r\/pull\/761/);
});

test("run-jira-agent.sh: 새 PR 을 만드는 build 만 card_own_prs 로 거른다", () => {
  const sh = fs.readFileSync(path.join(__dirname, "..", "..", "run-jira-agent.sh"), "utf8");
  assert.match(sh, /"\$\{PHASE\}" == "build" && -z "\$\{REWORK:-\}" && -z "\$\{RESOLVE_CONFLICT:-\}" && -z "\$\{CI_FIX:-\}" \]\]; then\n\s+ALL_PRS="\$\(card_own_prs "\$\{ISSUE_KEY\}"/);
});
