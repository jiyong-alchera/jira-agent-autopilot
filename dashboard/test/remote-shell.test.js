const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const RS = require("../remote-shell");
const D = require("../devices");
const { createDeviceSetup, parseResult, setupPrompt } = require("../device-setup");

test("shellArgs: windows 는 PowerShell 부트스트랩, 나머지는 sh -s", () => {
  assert.deepStrictEqual(RS.shellArgs({ platform: "mac" }), ["sh", "-s"]);
  const a = RS.shellArgs({ specs: { os: "windows" } });
  assert.strictEqual(a[0], "powershell"); assert.ok(a.includes("-EncodedCommand"));
  const boot = Buffer.from(a[a.length - 1], "base64").toString("utf16le");
  assert.match(boot, /ReadToEnd/); assert.match(boot, /UTF8Encoding/);
});

test("detectPlatform: uname → posix, 실패하면 PowerShell 로 windows", async () => {
  const mac = await RS.detectPlatform(async () => ({ code: 0, stdout: "Darwin\n" }), ["h"]);
  assert.strictEqual(mac.platform, "mac");
  const calls = [];
  const win = await RS.detectPlatform(async (bin, args, o) => { calls.push(args); return args.includes("uname") ? { code: 1, stderr: "'uname' is not recognized" } : { code: 0, stdout: "Win32NT\r\n" }; }, ["h"]);
  assert.strictEqual(win.platform, "windows"); assert.ok(calls[1].includes("-EncodedCommand"));
  const none = await RS.detectPlatform(async () => ({ code: 255, stderr: "Permission denied" }), ["h"]);
  assert.strictEqual(none.platform, null); assert.match(none.error, /Permission denied/);
});

test("Windows 사양 · 지표 출력이 기존 파서로 읽힌다", () => {
  const p = D.parseProbe("os=windows\r\narch=x64\r\nhostname=WIN1\r\nosVersion=Microsoft Windows 11 Pro 10.0.22631\r\ncpus=16\r\nmemBytes=34359738368\r\ngpu=NVIDIA GeForce RTX 4070\r\ndiskFreeBytes=107374182400\r\ntool.node=v22.11.0\r\ntool.python3=Python 3.12.7\r\nprobe=ok\r\n");
  assert.strictEqual(p.os, "windows"); assert.strictEqual(p.arch, "x64"); assert.strictEqual(p.memGB, 32);
  const caps = D.capabilities({ specs: p, labels: ["win-laptop"] });
  for (const c of ["os=windows", "arch=x64", "gpu", "tool:node", "tool:python3", "win-laptop"]) assert.ok(caps.includes(c), c);
  const text = "cpu=12.5\r\nload1=2\r\nload5=2\r\nload15=2\r\nmem=40.2\r\nmemFree=60\r\nmemTotalBytes=34359738368\r\ncores=16\r\ndisk=55\r\njobs=1\r\nmetrics=ok\n@@ps\n" +
    `10 4 0 50000 0-00:01:00 powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${RS.PS_ARGS[RS.PS_ARGS.length - 1]}\n` +
    "20 1 0 80000 0-00:02:00 powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\\Users\\a\\autopilot-worker\\p\\EKYB-1\\.aw-cmd.ps1 aw-job:p/EKYB-1/j-abc123\n" +
    "21 20 0 120000 0-00:01:30 node build.js\n30 1 0 9000 3-02:00:00 explorer.exe\n";
  const m = D.parseMetrics(text, 1);
  assert.strictEqual(m.cpu, 12.5); assert.strictEqual(m.cores, 16);
  const ld = D.buildLoad(text, m);
  assert.strictEqual(ld.groups.length, 1); assert.strictEqual(ld.groups[0].key, "EKYB-1"); assert.strictEqual(ld.groups[0].count, 2);
  assert.strictEqual(ld.other.count, 1);
});

test("winRunScript · winStopScript · winUntarCommand", () => {
  const s = RS.winRunScript({ dir: "autopilot-worker/p/EKYB-1", cmd: "npm ci; npm test", project: "p", key: "EKYB-1", jobId: "j-abc" });
  assert.match(s, /'autopilot-worker\\p\\EKYB-1'/); assert.match(s, /aw-job:p\/EKYB-1\/j-abc/); assert.match(s, /@@awpid \$PID/);
  const b64 = s.match(/FromBase64String\('([^']+)'\)/)[1];
  assert.strictEqual(Buffer.from(b64, "base64").toString("utf8"), "npm ci; npm test\nexit $LASTEXITCODE\n");
  assert.match(RS.winStopScript({ project: "p", key: "EKYB-1" }), /taskkill \/PID \$_.ProcessId \/T \/F/);
  assert.match(RS.winUntarCommand("autopilot-worker/p/EKYB-1"), /tar -xf - -C "autopilot-worker\\p\\EKYB-1"/);
});

test("parseResult: 마지막 @@result 줄 · 잘못된 state 는 fail", () => {
  const r = parseResult('작업…\n@@result {"tools":[{"tool":"x","state":"ok"}]}\n정리\n@@result {"tools":[{"tool":"node","state":"ok","msg":"v22"},{"tool":"docker","state":"??","msg":"UAC"}],"manual":["Docker Desktop 설치"],"notes":"scoop 사용"}');
  assert.deepStrictEqual(r.steps.map((x) => [x.tool, x.state]), [["node", "ok"], ["docker", "fail"]]);
  assert.deepStrictEqual(r.manual, ["Docker Desktop 설치"]);
  assert.strictEqual(parseResult("결과 없음"), null);
});

test("setupPrompt: 플랫폼별 셸 · 도구 · 금지 규칙", () => {
  const p = setupPrompt({ device: { name: "윈도우노트북", user: "alchera", host: "192.168.2.15", platform: "windows", specs: { tools: { git: "git 2.4" } } }, project: { id: "aml-lite", name: "AML" }, toolchain: { node: { versions: ["22"] }, java: { versions: ["25"] } }, repoNotes: "- aml-lite: 메모" });
  assert.match(p, /PowerShell/); assert.match(p, /- node 22/); assert.match(p, /- java 25/); assert.match(p, /UAC/); assert.match(p, /@@result/); assert.match(p, /- aml-lite: 메모/);
});

function fakeDevices(platform, probes) {
  return { raw: () => ({ id: "d1", name: "기기", user: "u", host: "h", status: "online", platform, specs: { os: platform } }), sshArgs: () => ["h"], probe: async (id) => probes.push(id), capsOf: () => [] };
}
const toolchains = { projects: () => [{ id: "p1" }], merged: () => ({ node: { versions: ["22"] } }), notes: () => "" };

test("deviceSetup: LLM 결과로 기록 · windows 도 설치 가능", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aw-setup-"));
  const probes = [];
  const prompts = [];
  const agent = async ({ prompt }) => { prompts.push(prompt); return { code: 0, text: '@@result {"tools":[{"tool":"node","state":"ok","msg":"v22"},{"tool":"docker","state":"fail","msg":"관리자 필요"}],"manual":["Docker Desktop 설치"],"notes":""}' }; };
  const setup = createDeviceSetup({ devices: fakeDevices("windows", probes), toolchains, stateDir: dir, agent });
  setup.start("d1", "p1");
  await new Promise((r) => setTimeout(r, 50));
  const st = setup.status("d1")[0];
  assert.strictEqual(st.status, "partial"); assert.strictEqual(st.method, "llm"); assert.deepStrictEqual(st.manual, ["Docker Desktop 설치"]);
  assert.match(prompts[0], /PowerShell/); assert.deepStrictEqual(probes, ["d1"]);
});

test("deviceSetup: LLM 이 결과를 못 내면 mac 은 brew 레시피로, windows 는 실패", async () => {
  const { EventEmitter } = require("events"); const { PassThrough } = require("stream");
  const spawn = () => { const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.kill = () => {};
    c.stdin = { end: () => setTimeout(() => { c.stdout.write("@@step node\n@@ok node v22\n@@done 0\n"); c.emit("close", 0); }, 5) }; return c; };
  const agent = async () => ({ code: 1, text: "중간에 끊김" });
  const mac = createDeviceSetup({ devices: fakeDevices("mac", []), toolchains, stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "aw-setup-")), agent, spawn });
  mac.start("d1", "p1");
  await new Promise((r) => setTimeout(r, 60));
  const m = mac.status("d1")[0];
  assert.strictEqual(m.status, "done"); assert.strictEqual(m.method, "brew"); assert.match(m.notes, /LLM 셋업이 결과를 내지 못했습니다/);
  const win = createDeviceSetup({ devices: fakeDevices("windows", []), toolchains, stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "aw-setup-")), agent, spawn });
  win.start("d1", "p1");
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(win.status("d1")[0].status, "failed");
  const noAgent = createDeviceSetup({ devices: fakeDevices("windows", []), toolchains, stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "aw-setup-")), spawn });
  assert.throws(() => noAgent.start("d1", "p1"), /macOS/);
});

test("Git for Windows 의 uname(MINGW64) 도 windows · CRLF 지표의 프로세스 목록", async () => {
  const r = await RS.detectPlatform(async () => ({ code: 0, stdout: "MINGW64_NT-10.0-26300\r\n" }), ["h"]);
  assert.strictEqual(r.platform, "windows");
  const text = "cpu=5\r\ncores=8\r\nmetrics=ok\r\n@@ps\r\n10 1 0 5000 0-00:01:00 explorer.exe\r\n";
  const ld = D.buildLoad(text, D.parseMetrics(text, 1));
  assert.strictEqual(ld.other.count, 1);
  assert.match(RS.BOOT, /ProgressPreference='SilentlyContinue'/);
});
