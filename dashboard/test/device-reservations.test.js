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
