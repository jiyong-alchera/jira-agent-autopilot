const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const T = require("../toolchain");
const { createProjectToolchains } = require("../project-toolchains");
const { createDeviceSetup, parseSteps } = require("../device-setup");

test("detect: 버전 파일 · lock · Dockerfile · 깊은 vendor 무시", () => {
  const paths = ["go.mod", "web/package.json", "web/pnpm-lock.yaml", "web/playwright.config.ts", "pom.xml", "Dockerfile", "docker-compose.yml", "node_modules/x/package.json", "svc/pyproject.toml", "svc/uv.lock"];
  const tc = T.detect(paths, {
    "go.mod": "module x\n\ngo 1.26.1\n",
    "web/package.json": JSON.stringify({ engines: { node: ">=22.12.0 <23" }, packageManager: "pnpm@10.33.0", devDependencies: { "@playwright/test": "1" } }),
    "pom.xml": "<properties><maven.compiler.release>25</maven.compiler.release></properties>",
    "svc/pyproject.toml": 'requires-python = ">=3.12,<3.13"',
  });
  assert.deepStrictEqual(tc.go.versions, ["1.26"]);
  assert.deepStrictEqual(tc.node.versions, ["22"]);
  assert.deepStrictEqual(tc.pnpm.versions, ["10"]);
  assert.deepStrictEqual(tc.java.versions, ["25"]);
  assert.ok(tc.maven && tc.playwright && tc.docker && tc["docker-compose"] && tc.uv);
  assert.deepStrictEqual(tc.python.versions, ["3.12"]);
  assert.ok(!tc.node.from.some((f) => f.includes("node_modules")));
});

test("parseAnalysis: 허용 도구만 · 잘못된 버전 버림 · 코드펜스 섞여도", () => {
  const r = T.parseAnalysis('설명\n```json\n{"tools":{"node":{"versions":["22","latest"],"why":".nvmrc"},"kubectl":{"versions":["1"]},"Docker":{"versions":[]}},"notes":"브라우저는 실행 때"}\n```');
  assert.deepStrictEqual(Object.keys(r.toolchain).sort(), ["docker", "node"]);
  assert.deepStrictEqual(r.toolchain.node.versions, ["22"]);
  assert.strictEqual(r.notes, "브라우저는 실행 때");
  assert.throws(() => T.parseAnalysis("JSON 없음"));
});

test("analyzeRepo: LLM 실패면 규칙 기반으로 남기고 사유 기록", async () => {
  const gh = async ([u]) => u.includes("/git/trees/") ? { tree: [{ type: "blob", path: "go.mod" }] } : { content: Buffer.from("go 1.25\n").toString("base64") };
  const ok = await T.analyzeRepo({ name: "a", url: "https://github.com/o/a.git", baseBranch: "develop" }, { gh, llm: async (p) => { assert.ok(p.includes("go.mod")); return '{"tools":{"go":{"versions":["1.25"],"why":"go.mod"},"docker":{"versions":[],"why":"CI"}}}'; } });
  assert.strictEqual(ok.method, "llm"); assert.ok(ok.toolchain.docker); assert.strictEqual(ok.ref, "develop");
  const bad = await T.analyzeRepo({ name: "a", url: "https://github.com/o/a.git" }, { gh, llm: async () => "모르겠음" });
  assert.strictEqual(bad.method, "rules"); assert.deepStrictEqual(bad.toolchain.go.versions, ["1.25"]); assert.match(bad.error, /LLM 분석 실패/);
});

test("applyExtra · merge · needsOf", () => {
  const tc = T.applyExtra({ playwright: { versions: [], from: [] }, node: { versions: ["22"], from: [] } }, "docker, python@3.12, -playwright");
  assert.ok(!tc.playwright && tc.docker); assert.deepStrictEqual(tc.python.versions, ["3.12"]);
  const m = T.merge([{ java: { versions: ["25"] } }, { java: { versions: ["17"] }, go: { versions: [] } }]);
  assert.deepStrictEqual(m.java.versions, ["25", "17"]);
  assert.deepStrictEqual(T.needsOf({ ...m, docker: {}, playwright: {} }).sort(), ["tool:docker", "tool:go", "tool:java"]);
});

test("macInstallScript: sudo 없음 · colima · 이미 있으면 건너뜀 · 버전별 JDK", () => {
  const s = T.macInstallScript({ node: { versions: ["22"] }, pnpm: { versions: [] }, java: { versions: ["25", "17"] }, maven: { versions: [] }, docker: { versions: [] }, python: { versions: ["3.12"] } });
  assert.ok(!/\bsudo\b/.test(s));
  assert.match(s, /binst node@22/); assert.match(s, /openjdk@25/); assert.match(s, /openjdk@17/);
  assert.match(s, /binst colima/); assert.match(s, /colima start/); assert.match(s, /uv python install 3\.12/);
  assert.match(s, /brew list --versions "\$1" >\/dev\/null 2>&1 \|\| brew install/);
  assert.match(s, /@@done \$FAIL/);
});

function store(projects) {
  let list = projects;
  return {
    listProjects: () => list, getProject: (id) => list.find((p) => p.id === id) || null,
    saveProject: (p) => { list = list.map((x) => x.id === p.id ? { ...x, ...p } : x); return list.find((x) => x.id === p.id); },
  };
}
const norm = (p) => (p.repos || []).map((r) => ({ name: r.name, url: r.url, baseBranch: r.baseBranch || "main" }));
const tick = () => new Promise((r) => setTimeout(r, 20));

test("projectToolchains: 새 레포만 분석 · 주소 바뀌면 다시 · 빠진 레포 기록 지움 · 수동 도구 유지", async () => {
  const s = store([{ id: "p", repos: [{ name: "a", url: "u/a" }, { name: "b", url: "u/b" }] }]);
  const calls = [];
  const pt = createProjectToolchains({ ...s, normalizeRepos: norm, credsOf: () => ({}), llmFor: () => null,
    analyze: async (repo) => { calls.push(repo.name); return { method: "llm", url: repo.url, ref: repo.baseBranch, toolchain: { go: { versions: ["1.26"], from: [] } } }; } });
  assert.deepStrictEqual(pt.onProjectSaved("p"), ["a", "b"]);
  await tick();
  assert.deepStrictEqual(calls, ["a", "b"]);
  pt.setExtra("p", "a", "docker");
  assert.deepStrictEqual(pt.onProjectSaved("p"), []);
  s.saveProject({ id: "p", repos: [{ name: "a", url: "u/a2" }] });
  assert.deepStrictEqual(pt.onProjectSaved("p"), ["a"]);
  await tick();
  const st = pt.status("p");
  assert.strictEqual(st.length, 1); assert.ok(st[0].toolchain.docker && st[0].toolchain.go);
  assert.ok(!s.getProject("p").toolchains.b);
  assert.deepStrictEqual(Object.keys(pt.merged("p")).sort(), ["docker", "go"]);
});

test("parseSteps", () => {
  const r = parseSteps("x\n@@step node\n@@ok node v22\n@@step docker\n@@fail docker 데몬\n@@skip playwright 실행 때\n@@done 1\n");
  assert.deepStrictEqual(r.steps.map((x) => [x.tool, x.state]), [["node", "ok"], ["docker", "fail"], ["playwright", "skip"]]);
  assert.strictEqual(r.done, 1);
});

test("deviceSetup: 프로젝트별 설치 · 기기당 하나씩 · 끝나면 사양 다시 수집", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aw-setup-"));
  const probes = [];
  const devices = { raw: () => ({ id: "d1", name: "맥", status: "online", specs: { os: "mac" } }), sshArgs: () => ["h"], probe: async (id) => probes.push(id) };
  const toolchains = { projects: () => [{ id: "p1" }, { id: "p2" }], merged: (p) => p === "p1" ? { node: { versions: ["22"] } } : { docker: { versions: [] } } };
  let running = 0, maxRunning = 0;
  const spawn = () => {
    const { EventEmitter } = require("events"); const { PassThrough } = require("stream");
    const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough();
    c.stdin = { end: (script) => { running++; maxRunning = Math.max(maxRunning, running);
      const ok = script.includes("node@22");
      setTimeout(() => { c.stdout.write(ok ? "@@step node\n@@ok node v22\n@@done 0\n" : "@@step docker\n@@fail docker 데몬\n@@done 1\n"); running--; c.emit("close", ok ? 0 : 1); }, 10); } };
    c.kill = () => {}; return c;
  };
  const setup = createDeviceSetup({ devices, toolchains, stateDir: dir, spawn });
  setup.startAll("d1");
  await new Promise((r) => setTimeout(r, 120));
  const st = Object.fromEntries(setup.status("d1").map((x) => [x.project, x]));
  assert.strictEqual(st.p1.status, "done"); assert.strictEqual(st.p2.status, "partial"); assert.match(st.p2.error, /docker: 데몬/);
  assert.strictEqual(maxRunning, 1); assert.deepStrictEqual(probes, ["d1", "d1"]);
  assert.match(setup.readLog("d1", "p1"), /@@ok node/);
  assert.throws(() => setup.start("d1", "nope"), /활성 프로젝트/);
});

test("deviceSetup.status: 기기 능력으로 운용 가능 · 부족 도구 계산", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aw-setup-"));
  const devices = { raw: () => ({ id: "d1" }), capsOf: () => ["tool:node", "tool:go"] };
  const toolchains = { projects: () => [{ id: "a" }, { id: "b" }, { id: "c" }], merged: (p) => p === "a" ? { node: {}, playwright: {} } : p === "b" ? { go: {}, docker: {} } : {} };
  const st = Object.fromEntries(createDeviceSetup({ devices, toolchains, stateDir: dir }).status("d1").map((x) => [x.project, x]));
  assert.strictEqual(st.a.ready, true);
  assert.strictEqual(st.b.ready, false); assert.deepStrictEqual(st.b.missing, ["docker"]);
  assert.strictEqual(st.c.ready, false); assert.strictEqual(st.c.analyzed, false);
});

test("projectToolchains: OS 비호환 기록 · 다시 분석해도 유지 · 지우기", async () => {
  const s = store([{ id: "p", repos: [{ name: "a", url: "u/a" }] }]);
  const pt = createProjectToolchains({ ...s, normalizeRepos: norm, credsOf: () => ({}), llmFor: () => null,
    analyze: async (repo) => ({ method: "rules", url: repo.url, ref: repo.baseBranch, toolchain: {} }) });
  pt.onProjectSaved("p"); await tick();
  assert.ok(pt.addIncompat("p", "a", "windows", { reason: "make 전용", key: "A-1" }));
  assert.ok(!pt.addIncompat("p", "zz", "windows", {}));
  assert.deepStrictEqual(pt.incompatOs("p", ["a"]), ["windows"]);
  pt.enqueue("p", "a"); await tick();
  assert.deepStrictEqual(pt.incompatOs("p"), ["windows"], "다시 분석해도 유지");
  assert.strictEqual(pt.status("p")[0].incompatible.windows.reason, "make 전용");
  assert.ok(pt.clearIncompat("p", "a", "windows")); assert.deepStrictEqual(pt.incompatOs("p"), []);
});
