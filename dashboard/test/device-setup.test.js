const test = require("node:test");
const assert = require("node:assert");

test("LLM 결과가 reboot:true 면 작업이 없을 때 재부팅하고 같은 프로젝트 셋업을 다시 돌림(최대 2회)", async () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { createDeviceSetup } = require("../device-setup");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-"));
  const dev = { id: "w", name: "win", platform: "windows", hostKeys: [{}], status: "online", specs: { os: "windows" } };
  const cmds = []; let calls = 0; let idleChecks = 0;
  const { EventEmitter } = require("node:events");
  const spawn = (cmd, args) => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.stdin = { end: (x) => { cmds.push(String(x)); setImmediate(() => c.emit("close", 0)); }, write: (x) => cmds.push(String(x)), on() {} }; c.kill = () => {}; return c; };
  const setup = createDeviceSetup({ devices: { raw: () => dev, probe: async () => ({ status: "online" }), sshArgs: (d, a) => a, capsOf: () => [] },
    toolchains: { projects: () => [{ id: "p" }], merged: () => ({ docker: {} }), notes: () => "" }, stateDir: dir, spawn,
    agent: async () => ({ code: 0, text: `@@result {"tools":[{"tool":"docker","state":"ok","msg":"x"}],"manual":[],"reboot":${++calls < 9},"notes":""}` }),
    isIdle: () => ++idleChecks > 1, sleep: async () => {}, rebootWait: { idleMs: 1e9, downMs: 0, upMs: 10, pollMs: 1 } });
  setup.start("w", "p");
  for (let i = 0; i < 50 && setup.status("w")[0].status !== "done"; i++) await new Promise((r) => setTimeout(r, 5));
  const st = setup.status("w")[0];
  assert.strictEqual(st.status, "done");
  assert.strictEqual(calls, 3, "재부팅 2회 뒤 세 번째 실행 결과로 끝");
  assert.ok(cmds.filter((c) => c.includes("shutdown /r")).length === 2);
});
