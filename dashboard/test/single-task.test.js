// 단일 작업 화면이 쓰는 카드 상태 판정: 처리 중 단계(락 + 살아 있는 PID)와 카드를 잡고 있는 에픽 러너.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const lib = require("../lib");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "single-"));
const lock = (dir, name, pid, phase) => {
  fs.mkdirSync(path.join(dir, name));
  if (pid != null) fs.writeFileSync(path.join(dir, `${name}.pid`), String(pid));
  if (phase) fs.writeFileSync(path.join(dir, `${name}.phase`), phase);
};

test("cardProcPhases: 살아 있는 락의 단계만, 여러 단계를 함께", () => {
  const d = tmp();
  lock(d, "AML-1.lock", 101, "build");
  lock(d, "AML-1.review.lock", 102, "review");
  lock(d, "AML-1.reviewloop.lock", 103, "reviewloop");
  const alive = (pid) => pid !== 102;
  assert.deepStrictEqual(lib.cardProcPhases(d, "AML-1", alive), ["build", "reviewloop"]);
  assert.deepStrictEqual(lib.cardProcPhases(d, "AML-2", alive), []);
});

test("cardProcPhases: PID 파일이 없으면 처리 중으로, 단계 파일이 없으면 run", () => {
  const d = tmp();
  lock(d, "AML-3.lock", null, null);
  assert.deepStrictEqual(lib.cardProcPhases(d, "AML-3", () => false), ["run"]);
});

test("epicHoldingCard: 실행 중인 에픽의 worker 로 잡힌 카드만", () => {
  const d = tmp();
  for (const k of ["AML-10", "AML-20", "AML-30"]) fs.writeFileSync(path.join(d, `${k}.epic.json`), "{}");
  const status = {
    "AML-10": { running: false, workers: [{ key: "AML-11", step: "build" }] },
    "AML-20": { running: true, step: "build", workers: [{ key: "AML-21", step: "review" }] },
    "AML-30": { running: true, step: "plan", current: { key: "AML-31", step: "plan" } },
  };
  const of = (k) => status[k];
  assert.strictEqual(lib.epicHoldingCard(d, "AML-11", of), null);
  assert.deepStrictEqual(lib.epicHoldingCard(d, "AML-21", of), { epic: "AML-20", step: "review" });
  assert.deepStrictEqual(lib.epicHoldingCard(d, "AML-31", of), { epic: "AML-30", step: "plan" });
  assert.strictEqual(lib.epicHoldingCard(d, "AML-99", of), null);
  assert.strictEqual(lib.epicHoldingCard(path.join(d, "없음"), "AML-21", of), null);
});

test("index.html: 단일 작업 탭이 화면 목록과 상단 탭에 있다", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /const VIEWS = \[[^\]]*"single"/);
  assert.match(html, /\["single", "단일 작업"\]/);
  assert.match(html, /function SingleTask\(/);
  assert.match(html, /<SingleTask projects=\{projects\}/);
});
