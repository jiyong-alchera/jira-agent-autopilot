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
  assert.match(A.agentReadiness({ ...d, specs: { os: "windows" } }, { tokenSet: true }).missing[0], /windows/);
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
