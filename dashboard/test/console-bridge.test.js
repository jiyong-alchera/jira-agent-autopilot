const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createBridge } = require("../console-bridge");

function fakeHub() {
  const turns = new Map();
  const waiters = new Map();
  let n = 0;
  return {
    turns,
    busy: false,
    send({ conversationId, text }) {
      if (!String(text || "").trim()) throw Object.assign(new Error("보낼 내용이 비어 있습니다"), { code: 400 });
      if (this.busy) throw Object.assign(new Error("실행 중"), { code: 409 });
      const turn = { id: `t-${++n}`, status: "running", answer: "", error: "" };
      turns.set(turn.id, turn);
      return { conversation: { id: conversationId || `c-${n}` }, turn };
    },
    getTurn(id) { const t = turns.get(id); return t ? { conversation: { id: "c" }, turn: t } : null; },
    waitTurn(id) { const t = turns.get(id); if (t.status !== "running") return Promise.resolve(t); return new Promise((r) => waiters.set(id, () => r(t))); },
    finish(id, status, answer) { const t = turns.get(id); t.status = status; t.answer = answer; (waiters.get(id) || (() => {}))(); },
  };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const flush = () => new Promise((r) => setImmediate(r));

test("inbox 명령을 실행하고 outbox 에 실행 중 → 완료를 쓰며, inbox 파일은 done 으로 옮긴다", async () => {
  const dir = tmp(), hub = fakeHub();
  const b = createBridge({ hub, dir, now: () => Date.now() + 5000, log: { warn() {} } });
  fs.writeFileSync(path.join(b.inbox, "a.json"), JSON.stringify({ id: "bridge-test-1", message: "2+3?" }));
  b.tick();
  const out = path.join(b.outbox, "bridge-test-1.json");
  assert.deepStrictEqual(read(out), { id: "bridge-test-1", status: "실행 중", answer: "", conversationId: "c-1", requestId: "t-1" });
  assert.deepStrictEqual(fs.readdirSync(b.inbox), []);
  assert.strictEqual(fs.readdirSync(b.done).length, 1);
  b.tick(); // 같은 명령을 두 번 실행하지 않는다
  assert.strictEqual(hub.turns.size, 1);
  hub.finish("t-1", "done", "5");
  await flush(); await flush();
  assert.deepStrictEqual(read(out), { id: "bridge-test-1", status: "완료", answer: "5", conversationId: "c-1", requestId: "t-1" });
  assert.strictEqual(b.pending(), 0);
});

test("이어 묻기는 conversationId 를 넘기고, 실패한 요청은 실패와 오류를 쓴다", async () => {
  const dir = tmp(), hub = fakeHub();
  const b = createBridge({ hub, dir, now: () => Date.now() + 5000 });
  fs.writeFileSync(path.join(b.inbox, "x.json"), JSON.stringify({ id: "q2", message: "다시", conversationId: "c-77" }));
  b.tick();
  hub.finish("t-1", "failed", "엔진 오류");
  await flush(); await flush();
  const r = read(path.join(b.outbox, "q2.json"));
  assert.strictEqual(r.status, "실패"); assert.strictEqual(r.answer, "엔진 오류"); assert.strictEqual(r.conversationId, "c-77");
});

test("대화가 실행 중(409)이면 inbox 에 두고 다음 확인 때 다시, 빈 명령·깨진 JSON 은 실패로 쓴다", () => {
  const dir = tmp(), hub = fakeHub();
  const b = createBridge({ hub, dir, now: () => Date.now() + 60000 });
  hub.busy = true;
  fs.writeFileSync(path.join(b.inbox, "busy.json"), JSON.stringify({ id: "busy", message: "hi", conversationId: "c-1" }));
  b.tick();
  assert.deepStrictEqual(fs.readdirSync(b.inbox), ["busy.json"]);
  assert.ok(!fs.existsSync(path.join(b.outbox, "busy.json")));
  hub.busy = false;
  fs.writeFileSync(path.join(b.inbox, "empty.json"), JSON.stringify({ id: "empty", message: "" }));
  fs.writeFileSync(path.join(b.inbox, "broken.json"), "{oops");
  b.tick();
  assert.strictEqual(read(path.join(b.outbox, "empty.json")).status, "실패");
  assert.strictEqual(read(path.join(b.outbox, "broken.json")).status, "실패");
  assert.strictEqual(read(path.join(b.outbox, "busy.json")).status, "실행 중");
  assert.deepStrictEqual(fs.readdirSync(b.inbox), []);
});

test("쓰는 중일 수 있는 갓 만든 파일과 id 의 경로 문자는 안전하게 다룬다", () => {
  const dir = tmp(), hub = fakeHub();
  const b = createBridge({ hub, dir, now: () => Date.now() });
  fs.writeFileSync(path.join(b.inbox, "fresh.json"), JSON.stringify({ id: "f", message: "hi" }));
  b.tick();
  assert.strictEqual(hub.turns.size, 0);
  const b2 = createBridge({ hub, dir, now: () => Date.now() + 5000 });
  fs.writeFileSync(path.join(b.inbox, "fresh.json"), JSON.stringify({ id: "../../evil", message: "hi" }));
  b2.tick();
  assert.deepStrictEqual(fs.readdirSync(b.outbox), ["_.._evil.json"]);
});

test("재시작 뒤 실행 중으로 남은 결과는 hub 의 실제 상태로 맞춘다", () => {
  const dir = tmp(), hub = fakeHub();
  const b = createBridge({ hub, dir });
  fs.writeFileSync(path.join(b.outbox, "old.json"), JSON.stringify({ id: "old", status: "실행 중", answer: "", conversationId: "c", requestId: "t-gone" }));
  b.recover();
  const r = read(path.join(b.outbox, "old.json"));
  assert.strictEqual(r.status, "실패"); assert.match(r.answer, /다시 시작/);
});
