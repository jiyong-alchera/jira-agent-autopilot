const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { deviceAuth } = require(path.join(__dirname, "..", "..", "bin", "remote-agent"));

const noGh = () => "";

test("러너 환경 GH_TOKEN 을 그대로 넘기고 git 자격 증명 도우미를 붙인다", () => {
  const a = deviceAuth({ GH_TOKEN: "t1" }, () => { throw new Error("gh 를 부르면 안 됨"); });
  assert.strictEqual(a.env.GH_TOKEN, "t1");
  assert.strictEqual(a.env.GITHUB_TOKEN, "t1");
  assert.match(a.env.GIT_CONFIG_VALUE_1, /password=\$GH_TOKEN/);
  assert.deepStrictEqual(a.missing, []);
});

test("러너 환경에 없으면 메인 gh 로그인 토큰을 쓴다", () => {
  const a = deviceAuth({}, () => "from-gh");
  assert.strictEqual(a.env.GH_TOKEN, "from-gh");
  assert.ok(a.sent.includes("GH_TOKEN"));
});

test("GitHub 토큰을 어디서도 못 얻으면 missing 으로 알려 기기 실행을 막는다", () => {
  const a = deviceAuth({}, noGh);
  assert.deepStrictEqual(a.missing, ["GH_TOKEN"]);
  assert.strictEqual(a.env.GH_TOKEN, undefined);
  assert.strictEqual(a.env.GIT_CONFIG_COUNT, undefined);
});

test("빈 값은 넘기지 않아 기기 env.sh 값을 덮지 않는다", () => {
  const a = deviceAuth({ GH_TOKEN: "t", ATLASSIAN_EMAIL: "", ATLASSIAN_TOKEN: "x", JIRA_SITE: "s", JIRA_CLOUD_ID: "" }, noGh);
  for (const [k, v] of Object.entries(a.env)) if (k !== "GIT_CONFIG_VALUE_0") assert.notStrictEqual(v, "", `${k} 가 빈 값`);
  assert.ok(!("ATLASSIAN_EMAIL" in a.env));
  assert.ok(!("JIRA_CLOUD_ID" in a.env));
  assert.deepStrictEqual(a.skipped, ["ATLASSIAN_EMAIL", "JIRA_CLOUD_ID"]);
});

test("ANTHROPIC_API_KEY 는 기기로 넘기지 않는다", () => {
  const a = deviceAuth({ GH_TOKEN: "t", ANTHROPIC_API_KEY: "k" }, noGh);
  assert.ok(!("ANTHROPIC_API_KEY" in a.env));
});
