const test = require("node:test");
const assert = require("node:assert");
const { createReservations } = require("../device-reservations");
const { pickDevice } = require("../device-match");

const dev = (id, caps) => ({ id, name: id, enabled: true, hostKeys: [{}], status: "online", maxJobs: 1, capabilities: caps });

test("예약: 다른 카드가 잡은 기기는 차 있는 것으로 · 자기 예약은 빼고 · TTL 지나면 풀림", () => {
  let t = 0;
  const r = createReservations({ now: () => t, ttlMs: 1000 });
  const devs = [dev("mac", ["os=mac", "tool:node"]), dev("win", ["os=windows", "tool:node"])];
  const pick = (key) => {
    const p = pickDevice(devs, { policy: "prefer", needs: ["tool:node"], active: (id) => r.countOn(id, key) });
    if (p.device) r.reserve(key, p.device.id);
    return p.device && p.device.id;
  };
  assert.strictEqual(pick("A-1"), "mac");
  assert.strictEqual(pick("A-1"), "mac", "같은 카드 재배정은 자기 예약을 세지 않음");
  assert.strictEqual(pick("A-2"), "win", "일반 기기가 차면 다음 기기");
  assert.strictEqual(pick("A-3"), null, "모두 차면 메인 디바이스");
  r.release("A-1");
  assert.strictEqual(pick("A-3"), "mac");
  t = 2000;
  assert.strictEqual(r.list().length, 0);
});

test("pickDevice excludeOs: 맞지 않는 OS 는 빼되, 카드 조건이 그 OS 를 요구하면 무시", () => {
  const devs = [dev("win", ["os=windows", "tool:node"]), dev("mac", ["os=mac", "tool:node"])];
  assert.strictEqual(pickDevice(devs, { policy: "prefer", needs: ["tool:node"], excludeOs: ["mac"] }).device.id, "win");
  const none = pickDevice([devs[0]], { policy: "prefer", excludeOs: ["windows"] });
  assert.strictEqual(none.device, null); assert.match(none.reason, /제외 OS: windows/);
  assert.strictEqual(pickDevice(devs, { requires: ["os=windows"], excludeOs: ["windows"] }).device.id, "win");
});

test("예약 이력 · 제외 OS 는 재예약에도 남고, 메인 디바이스(null) 예약은 기기 수에 안 셈", () => {
  const r = createReservations();
  r.reserve("A-1", "win", { projectId: "p", excludeOs: [], history: [] });
  r.reserve("A-1", null, { projectId: "p", excludeOs: ["windows"], history: [{ from: "win" }] });
  assert.deepStrictEqual(r.get("A-1").excludeOs, ["windows"]); assert.strictEqual(r.get("A-1").projectId, "p");
  assert.strictEqual(r.countOn("win"), 0);
});

test("예약은 파일에 남아 서버를 다시 만들어도 이어짐", () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rv-")), "r.json");
  const a = createReservations({ file: f });
  a.reserve("A-1", "mac", { projectId: "p" });
  const b = createReservations({ file: f });
  assert.strictEqual(b.get("A-1").deviceId, "mac");
  b.release("A-1");
  assert.strictEqual(createReservations({ file: f }).get("A-1"), null);
});
