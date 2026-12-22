const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { execFileSync } = require("node:child_process");
const A = require("../device-agent");

test("기기 에이전트 준비 판정: 모드 · OS · claude · gh · git · 토큰", () => {
  const d = { agentMode: true, specs: { os: "mac" }, capabilities: ["os=mac", "tool:claude", "tool:gh", "tool:git"] };
  assert.deepStrictEqual(A.agentReadiness(d, { tokenSet: true }), { ready: true, missing: [] });
  const r = A.agentReadiness({ ...d, agentMode: false, capabilities: ["tool:git"] }, { tokenSet: false });
  assert.strictEqual(r.ready, false);
  assert.deepStrictEqual(r.missing, ["에이전트 실행 꺼짐", "claude 미설치", "gh 미설치", "기기용 Claude 토큰 미등록"]);
  assert.strictEqual(A.agentReadiness({ ...d, specs: { os: "windows" } }, { tokenSet: true }).ready, true);
  assert.match(A.agentReadiness({ ...d, specs: { os: "freebsd" } }, { tokenSet: true }).missing[0], /freebsd/);
});

test("토큰 파일은 0600 으로 저장 · 빈 값이면 지움", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-"));
  A.writeSecrets(dir, { claudeToken: "sk-ant-x" });
  assert.strictEqual(A.readSecrets(dir).claudeToken, "sk-ant-x");
  assert.strictEqual(fs.statSync(A.secretsFile(dir)).mode & 0o777, 0o600);
  A.writeSecrets(dir, { claudeToken: "" });
  assert.strictEqual(A.readSecrets(dir).claudeToken, undefined);
});

test("기기로 옮길 Claude 설정은 권한 · 자동 모드만(훅 · 플러그인 · 상태 줄 제외)", () => {
  const out = A.deviceSettings({ permissions: { defaultMode: "auto" }, hooks: { x: 1 }, enabledPlugins: {}, statusLine: {}, skipAutoPermissionPrompt: true });
  assert.deepStrictEqual(out, { permissions: { defaultMode: "auto" }, skipAutoPermissionPrompt: true });
});

test("배정 줄 변환: 8번째 줄이 에이전트 실행 여부", () => {
  const out = execFileSync("node", [path.join(__dirname, "..", "device-pick-lines.js")], { input: JSON.stringify({ device: { id: "d", name: "n", os: "mac", capabilities: [] }, reason: "r", agent: true }) }).toString();
  assert.deepStrictEqual(out.split("\n").slice(0, 8), ["d", "n", "mac", "", "", "", "r", "1"]);
});

test("run-jira-agent: 배정 줄을 읽을 때 마지막 칸이 비어도 set -e 로 끝나지 않는다", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "..", "run-jira-agent.sh"), "utf8");
  const line = src.split("\n").find((l) => l.includes("IFS= read -r _dev_agent;"));
  assert.ok(line, "배정 줄 읽기를 찾지 못했습니다");
  assert.match(line, /\} <<< "\$\{_pick_lines\}" \|\| true$/, "here-string 은 묶음 바로 뒤, || true 는 그 뒤에");
  const lines = execFileSync("node", [path.join(__dirname, "..", "device-pick-lines.js")], { input: JSON.stringify({ device: null, reason: "메인" }) }).toString();
  const out = execFileSync("bash", ["-c", `set -euo pipefail; _pick_lines="$(cat)"\n${line.trim()}\necho "ok:\${_dev_reason}:\${_dev_agent}"`], { input: lines, timeout: 5000 }).toString();
  assert.strictEqual(out.trim(), "ok:메인:");
});
