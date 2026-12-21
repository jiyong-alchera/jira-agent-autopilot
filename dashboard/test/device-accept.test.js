const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { execFileSync } = require("node:child_process");
const A = require("../device-accept");
const M = require("../device-match");

test("수락 정책 정규화: 기본값 · 범위 · 시간대 형식", () => {
  assert.deepStrictEqual(A.normalizePolicy({}), { ...A.DEFAULT_POLICY });
  const p = A.normalizePolicy({ cpu: 150, mem: "70", idleMin: -3, rejectOnBattery: false, hours: "19-8" });
  assert.strictEqual(p.cpu, 100); assert.strictEqual(p.mem, 70); assert.strictEqual(p.idleMin, 0);
  assert.strictEqual(p.rejectOnBattery, false); assert.strictEqual(p.hours, "19-8");
  assert.throws(() => A.normalizePolicy({ hours: "밤" }), /HH-HH/);
});

test("시간대: 자정을 넘는 구간", () => {
  assert.ok(A.inHours("19-8", 23)); assert.ok(A.inHours("19-8", 3)); assert.ok(!A.inHours("19-8", 12));
  assert.ok(A.inHours("9-18", 9)); assert.ok(!A.inHours("9-18", 18)); assert.ok(A.inHours("", 5));
});

test("판단 결과 해석", () => {
  const d = A.parseDecision("x\n@@state cpu=90 mem=10 disk=20 idle= batt=0\nREJECT CPU 90% ≥ 85%\n");
  assert.deepStrictEqual(d, { accept: false, reason: "CPU 90% ≥ 85%", state: { cpu: "90", mem: "10", disk: "20", idle: null, batt: "0" } });
  assert.strictEqual(A.parseDecision("ACCEPT").accept, true);
  assert.strictEqual(A.parseDecision("garbage"), null);
});

test("기기 판단 스크립트(sh): 정책 상한을 넘으면 거절 · 사용자 스크립트 거절", { skip: process.platform === "win32" }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acc-"));
  const wd = path.join(home, "w"); fs.mkdirSync(path.join(wd, "accept.d"), { recursive: true });
  fs.writeFileSync(path.join(wd, "accept.json"), JSON.stringify({ cpu: 1000, mem: 1000, disk: 1000, idleMin: 0, rejectOnBattery: false, hours: "" }));
  const run = () => A.parseDecision(execFileSync("sh", ["-s"], { input: A.posixScript("w"), env: { ...process.env, HOME: home } }).toString());
  assert.strictEqual(run().accept, true);
  fs.writeFileSync(path.join(wd, "accept.d", "meeting.sh"), "echo 회의 중; exit 1\n");
  const r = run();
  assert.strictEqual(r.accept, false); assert.match(r.reason, /회의 중/);
  fs.writeFileSync(path.join(wd, "accept.json"), JSON.stringify({ cpu: 1000, mem: 1000, disk: 1, idleMin: 0, rejectOnBattery: false, hours: "" }));
  assert.match(run().reason, /디스크/);
});

test("배정: 거절한 기기는 건너뛰고 다음 후보", () => {
  const dev = (id) => ({ id, name: id, enabled: true, hostKeys: true, status: "online", capabilities: ["os=mac"], maxJobs: 1 });
  const ds = [dev("a"), dev("b")];
  assert.strictEqual(M.pickDevice(ds, { policy: "prefer" }).device.id, "a");
  assert.strictEqual(M.pickDevice(ds, { policy: "prefer", declined: { a: "사람이 사용 중" } }).device.id, "b");
  const none = M.pickDevice(ds, { policy: "prefer", declined: { a: "x", b: "CPU 90%" } });
  assert.strictEqual(none.device, null); assert.match(none.reason, /거절\(CPU 90%\)/);
});
