const test = require("node:test");
const assert = require("node:assert");
const W = require("../remote-agent-win");
const RS = require("../remote-shell");

test("agentRel: $HOME 아래 역슬래시 상대 경로", () => {
  assert.strictEqual(W.agentRel({ workDir: "autopilot-worker" }, "AML-1"), "autopilot-worker\\agent\\AML-1\\repos");
  assert.strictEqual(W.agentRel({}, "AML-1"), "autopilot-worker\\agent\\AML-1\\repos");
});

test("nativeArg: PowerShell 5.1 이 빠뜨리는 \" 이스케이프를 미리 붙인다", () => {
  assert.strictEqual(W.nativeArg('{"a":"b"}'), '{\\"a\\":\\"b\\"}');
  assert.strictEqual(W.nativeArg("--verbose"), "--verbose");
  assert.strictEqual(W.nativeArg('x\\"y'), 'x\\\\\\"y');
});

test("runScript: 비밀은 환경 변수로만, 실행기에는 없고 aw-job 태그가 붙는다", () => {
  const s = W.runScript({ rel: "autopilot-worker\\agent\\AML-1\\repos", env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-x'y" }, prompt: "안녕\n", args: ["-p", "--mcp-config", '{"m":1}'], key: "AML-1", jobId: "j-ab12" });
  assert.match(s, /\$env:CLAUDE_CODE_OAUTH_TOKEN='sk-x''y'/);
  assert.match(s, /'aw-job:agent\/AML-1\/j-ab12'/);
  assert.match(s, /GIT_CONFIG_KEY_0='core\.fileMode'/);
  const m = s.match(/\.aw-agent\.ps1'\),\[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)/);
  const runner = Buffer.from(m[1], "base64").toString("utf8");
  assert.ok(!runner.includes("sk-x"));
  assert.match(runner, /\$a=@\('-p','--mcp-config','\{\\"m\\":1\}'\)/);
  assert.match(runner, /& claude @a/);
  const pm = s.match(/'\.prompt'\),\[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)/);
  assert.strictEqual(Buffer.from(pm[1], "base64").toString("utf8"), "안녕\n");
});

test("stopScript: 에이전트 태그로 프로세스 묶음을 끝낸다", () => {
  assert.match(W.stopScript("AML-1"), /\*aw-job:agent\/AML-1\/\*/);
  assert.match(W.stopScript("AML-1"), /taskkill \/PID \$_\.ProcessId \/T \/F/);
});

test("cleanScript · listScript · tarOutCommand: git 이 무시하는 파일은 건드리지 않고 .git 은 다시 보낸다", () => {
  const c = W.cleanScript("a\\b\\repo");
  assert.match(c, /ls-files -z --cached --others --exclude-standard/);
  assert.match(c, /Remove-Item -LiteralPath \(Join-Path \$d '\.git'\) -Recurse/);
  const l = W.listScript("a\\b\\repo");
  assert.match(l, /core\.quotePath=false ls-files --cached --others --exclude-standard/);
  assert.match(l, /\+ '\.git'/);
  assert.match(l, /'a\\b\\repo\.aw-list\.txt'/);
  assert.strictEqual(W.tarOutCommand("a\\b\\repo"), 'cmd /d /c "cd /d "%USERPROFILE%\\a\\b\\repo" && tar -cf - -T "%USERPROFILE%\\a\\b\\repo.aw-list.txt""');
});

test("prepareScript: claude · gh 설치, 설정 복사, 토큰이 있을 때만 시험 실행", () => {
  const a = W.prepareScript({ settingsJson: '{"x":1}', globalMd: "", token: "" });
  assert.match(a, /install\.ps1/);
  assert.match(a, /GitHub\.cli/);
  assert.ok(!/step smoke/.test(a));
  const b = W.prepareScript({ settingsJson: "{}", globalMd: "# g", token: "tok" });
  assert.match(b, /step smoke/);
  assert.match(b, /'' \| claude -p/);
  assert.match(b, /CLAUDE\.md/);
});

test("groupRemoteJobs 는 Windows 실행기 명령줄의 태그로도 에이전트를 묶는다(RS 태그 규칙 공유)", () => {
  assert.ok(RS.winStopScript({ project: "agent", key: "K-1" }).includes("aw-job:agent/K-1/"));
});
