const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const LIB = path.join(__dirname, "..", "..", "lib-engine.sh");
const sh = (script, env = {}) => {
  const r = spawnSync("bash", ["-uc", `source "${LIB}"; ${script}`], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

test("engine_artifact_auto: 대상 repo 규칙이 Artifact 게시를 요구하는 build 계열에만 켠다", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-tools-"));
  const withArt = path.join(dir, "aml"); const plain = path.join(dir, "kyb");
  fs.mkdirSync(withArt); fs.mkdirSync(plain);
  fs.writeFileSync(path.join(withArt, "CLAUDE.md"), "게시: https://claude.ai/artifact/3UWLZ8uDLgZ5r8NF5faT8D\n");
  fs.writeFileSync(path.join(plain, "CLAUDE.md"), "규칙만 있음\n");
  assert.equal(sh(`engine_artifact_auto build "" "${plain}" "${withArt}"`), "1");
  assert.equal(sh(`engine_artifact_auto build "" "${plain}"`), "0");
  assert.equal(sh(`engine_artifact_auto plan "" "${withArt}"`), "0", "plan 은 게시하지 않는다");
  assert.equal(sh(`engine_artifact_auto build 1 "${withArt}"`), "0", "CI 수정은 게시하지 않는다");
  assert.equal(sh(`engine_artifact_auto build ""`), "0", "대상 repo 가 없으면 끔");
  assert.equal(sh(`engine_artifact_auto build "" "${path.join(dir, "none")}"`), "0", "CLAUDE.md 가 없어도 오류 없이 끔");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("_engine_build_cmd: Artifact · Chrome 도구는 기본으로 끄고 1 일 때만 켠다", () => {
  assert.equal(sh(`_engine_build_cmd; echo "\${_ENGINE_CMD[*]}"`), "env CLAUDE_CODE_ARTIFACT=0 claude -p");
  assert.equal(sh(`_engine_build_cmd; echo "\${_ENGINE_CMD[*]}"`, { CLAUDE_ARTIFACT: "1", CLAUDE_CHROME: "1" }), "env CLAUDE_CODE_ARTIFACT=1 claude -p --chrome");
  assert.equal(sh(`_engine_build_cmd; echo "\${_ENGINE_CMD[*]}"`, { CLAUDE_CHROME: "0", MODEL: "claude-sonnet-5-5" }), "env CLAUDE_CODE_ARTIFACT=0 claude -p --model claude-sonnet-5-5");
});

test("engine_phase_model: plan · CI 수정 · 충돌 해소는 Sonnet, build · rework 는 MODEL 그대로", () => {
  const env = { MODEL: "claude-opus-5-5" };
  assert.equal(sh(`engine_phase_model plan`, env), "claude-sonnet-5-5");
  assert.equal(sh(`engine_phase_model ci`, env), "claude-sonnet-5-5");
  assert.equal(sh(`engine_phase_model conflict`, env), "claude-sonnet-5-5");
  assert.equal(sh(`engine_phase_model build`, env), "claude-opus-5-5");
  assert.equal(sh(`engine_phase_model build`), "", "MODEL 이 없으면 엔진 기본값");
  assert.equal(sh(`engine_phase_model plan`, { ...env, MODEL_PLAN: "claude-haiku-5-5" }), "claude-haiku-5-5");
  assert.equal(sh(`engine_phase_model ci`, { ...env, MODEL_CI: "" }), "claude-opus-5-5", "빈 값이면 MODEL 로 되돌린다");
});

test("claude 프롬프트는 표준입력으로 넘겨 명령줄(ps · pkill -f)에 보이지 않는다", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-stdin-"));
  fs.writeFileSync(path.join(dir, "claude"), `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${dir}/args"; cat > "${dir}/stdin"
echo '{"type":"result","subtype":"success","result":"끝"}'
`, { mode: 0o755 });
  const PROMPT = "규칙: npx playwright test e2e/regression.spec.ts --max-failures=0 를 돌린다";
  const env = { PATH: `${dir}:${process.env.PATH}`, P: PROMPT, D: dir };
  for (const script of [`engine_run_text "$P" >/dev/null`, `engine_exec "$P" "$D/log" "$D/out" >/dev/null`]) {
    fs.rmSync(path.join(dir, "args"), { force: true });
    sh(script, env);
    const args = fs.readFileSync(path.join(dir, "args"), "utf8");
    assert.ok(!args.includes("playwright"), `${script}: 인자에 프롬프트가 보입니다 — ${args}`);
    assert.match(args, /^-p$/m);
    assert.equal(fs.readFileSync(path.join(dir, "stdin"), "utf8").trim(), PROMPT, script);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
