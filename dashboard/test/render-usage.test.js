const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const RENDERER = path.join(__dirname, "..", "..", "render-claude-stream.js");

test("render-claude-stream: 결과 이벤트의 토큰 사용량을 로그 한 줄과 usage.jsonl 에 남긴다", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "render-usage-"));
  const log = path.join(dir, "PHYS-613-build.log");
  const input = [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "작업 중" }] } }),
    JSON.stringify({ type: "result", is_error: false, result: "PR https://github.com/o/r/pull/1", num_turns: 42, total_cost_usd: 3.5, duration_ms: 1000,
      usage: { input_tokens: 10, cache_creation_input_tokens: 20000, cache_read_input_tokens: 1500000, output_tokens: 8000 } }),
  ].join("\n") + "\n";
  const r = spawnSync("node", [RENDERER, log], { input, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /pull\/1/);
  assert.match(fs.readFileSync(log, "utf8"), /📊 토큰: 42턴 · 캐시 읽기 1500k · 캐시 쓰기 20k · 출력 8k · \$3\.50/);
  const rows = fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, "PHYS-613");
  assert.equal(rows[0].phase, "build");
  assert.equal(rows[0].turns, 42);
  assert.equal(rows[0].cacheRead, 1500000);
  assert.equal(rows[0].output, 8000);
  assert.equal(rows[0].costUsd, 3.5);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("render-claude-stream: 결과 이벤트가 없으면 usage.jsonl 을 만들지 않는다", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "render-usage-"));
  const log = path.join(dir, "AML-1-plan.log");
  const r = spawnSync("node", [RENDERER, log], { input: JSON.stringify({ type: "assistant", message: { content: [] } }) + "\n", encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(path.join(dir, "usage.jsonl")), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
