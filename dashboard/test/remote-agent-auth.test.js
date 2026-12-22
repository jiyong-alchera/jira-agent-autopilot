const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { collectDeviceAuth, figmaFromMcpConfig, deviceNote, needsMain, NEEDS_MAIN } = require(path.join(__dirname, "..", "device-auth.js"));

// 기본: 네트워크 확인은 모두 통과, gh · Figma 설정은 없음.
const deps = (o = {}) => ({ ghToken: () => "", figmaConfig: () => [], probe: async () => 200, ...o });

test("러너 환경 GH_TOKEN 을 그대로 넘기고 git 자격 증명 도우미를 붙인다", async () => {
  const a = await collectDeviceAuth({ GH_TOKEN: "t1" }, deps({ ghToken: () => { throw new Error("gh 를 부르면 안 됨"); } }));
  assert.strictEqual(a.env.GH_TOKEN, "t1");
  assert.strictEqual(a.env.GITHUB_TOKEN, "t1");
  assert.match(a.env.GIT_CONFIG_VALUE_1, /password=\$GH_TOKEN/);
  assert.deepStrictEqual(a.missing, []);
});

test("러너 환경에 없으면 메인 gh 로그인 토큰을 쓴다", async () => {
  const a = await collectDeviceAuth({}, deps({ ghToken: () => "from-gh" }));
  assert.strictEqual(a.env.GH_TOKEN, "from-gh");
  assert.ok(a.sent.includes("GH_TOKEN"));
});

test("러너 환경 GitHub 토큰이 거절되면 버리고 gh 로그인 토큰으로 넘어간다", async () => {
  const a = await collectDeviceAuth({ GH_TOKEN: "old" }, deps({ ghToken: () => "fresh", probe: async (id, v) => (v.GH_TOKEN === "old" ? 401 : 200) }));
  assert.strictEqual(a.env.GH_TOKEN, "fresh");
  assert.deepStrictEqual(a.expired, []);
});

test("GitHub 토큰을 어디서도 못 얻으면 missing 으로 알려 기기 실행을 막는다", async () => {
  const a = await collectDeviceAuth({}, deps());
  assert.deepStrictEqual(a.missing, ["GH_TOKEN"]);
  assert.strictEqual(a.env.GH_TOKEN, undefined);
  assert.strictEqual(a.env.GIT_CONFIG_COUNT, undefined);
});

test("빈 값은 넘기지 않아 기기 env.sh 값을 덮지 않는다", async () => {
  const a = await collectDeviceAuth({ GH_TOKEN: "t", ATLASSIAN_EMAIL: "", ATLASSIAN_TOKEN: "x", JIRA_SITE: "s", JIRA_CLOUD_ID: "" }, deps());
  for (const [k, v] of Object.entries(a.env)) if (k !== "GIT_CONFIG_VALUE_0") assert.notStrictEqual(v, "", `${k} 가 빈 값`);
  assert.ok(!("ATLASSIAN_EMAIL" in a.env));
  assert.ok(!("ATLASSIAN_TOKEN" in a.env));
  assert.ok(!("JIRA_CLOUD_ID" in a.env));
  assert.strictEqual(a.env.JIRA_SITE, "s");
  assert.ok(a.skipped.includes("Jira"));
});

test("넘기지 않는 항목(API 키 · 알림 토큰)은 env 에 없다", async () => {
  const a = await collectDeviceAuth({ GH_TOKEN: "t", ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "o", SLACK_WEBHOOK_URL: "w" }, deps());
  for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "SLACK_WEBHOOK_URL"]) assert.ok(!(k in a.env), k);
});

test("Figma: 유효한 키면 FIGMA_API_KEY 와 값 없는 MCP 설정을 넘긴다", async () => {
  const a = await collectDeviceAuth({ GH_TOKEN: "t" }, deps({ figmaConfig: () => ["figd_ok"] }));
  assert.strictEqual(a.env.FIGMA_API_KEY, "figd_ok");
  assert.ok(a.sent.includes("FIGMA_API_KEY"));
  assert.ok(!JSON.stringify(a.mcpConfig).includes("figd_ok"), "MCP 설정에 값이 들어가면 안 됨");
});

test("Figma: 만료된 키는 넘기지 않고 expired 와 갱신 방법을 알린다", async () => {
  const a = await collectDeviceAuth({ GH_TOKEN: "t" }, deps({ figmaConfig: () => ["figd_old"], probe: async (id) => (id === "figma" ? 403 : 200) }));
  assert.ok(!("FIGMA_API_KEY" in a.env));
  assert.strictEqual(a.mcpConfig, null);
  assert.deepStrictEqual(a.expired, ["Figma"]);
  assert.match(a.unavailable.find((u) => u.label === "Figma").renew, /Personal access tokens/);
  assert.deepStrictEqual(a.missing, [], "Figma 는 필수가 아니라 기기 실행을 막지 않음");
});

test("확인 요청이 네트워크 오류(0)면 만료로 보지 않고 넘긴다", async () => {
  const a = await collectDeviceAuth({ GH_TOKEN: "t", FIGMA_API_KEY: "f" }, deps({ probe: async () => 0 }));
  assert.strictEqual(a.env.FIGMA_API_KEY, "f");
});

test("메인 Claude 설정에서 figma-developer-mcp 키를 읽는다", () => {
  const files = {
    "/h/.mcp.json": JSON.stringify({ mcpServers: { figma: { command: "npx", args: ["-y", "figma-developer-mcp", "--figma-api-key", "K1", "--stdio"] } } }),
    "/h/.claude.json": JSON.stringify({ mcpServers: { figma: { type: "http", url: "https://mcp.figma.com/mcp" } }, projects: { "/p": { mcpServers: { f: { command: "npx", args: ["figma-developer-mcp", "--figma-api-key=K2"] } } } } }),
  };
  assert.deepStrictEqual(figmaFromMcpConfig("/h", (p) => files[p]), ["K1", "K2"]);
});

test("기기 안내문에는 이름만 있고 값은 없다", async () => {
  const a = await collectDeviceAuth({ GH_TOKEN: "secret-gh" }, deps({ figmaConfig: () => ["figd_old"], probe: async (id) => (id === "figma" ? 401 : 200) }));
  const note = deviceNote(a);
  assert.ok(!note.includes("secret-gh"));
  assert.match(note, /GH_TOKEN/);
  assert.match(note, /Figma\(만료/);
  assert.ok(note.includes(NEEDS_MAIN));
});

test("결과 이벤트의 메인 이관 표시만 알아본다", () => {
  assert.strictEqual(needsMain(JSON.stringify({ type: "result", result: `끝\n${NEEDS_MAIN} Figma` })), "Figma");
  assert.strictEqual(needsMain(JSON.stringify({ type: "user", message: `${NEEDS_MAIN} Figma` })), "", "도구 결과 속 글자는 무시");
  assert.strictEqual(needsMain(JSON.stringify({ type: "result", result: `안내문에 '${NEEDS_MAIN} <항목>' 이라고 적혀 있음` })), "", "줄 처음이 아니면 무시");
  assert.strictEqual(needsMain("not json"), "");
});
