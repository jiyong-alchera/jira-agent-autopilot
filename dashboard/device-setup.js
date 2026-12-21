// 실행 장비에 프로젝트별 도구를 설치한다. 프로젝트에 할당된 레포들의 toolchain 을 합쳐 고정 레시피(toolchain.js)로 스크립트를 만들고
// ssh 로 돌린다. 설치 기록은 기기 · 프로젝트별로 남기고, 끝나면 사양을 다시 수집해 매칭 능력(tool:*)을 갱신한다.
const fs = require("fs");
const path = require("path");
const { spawn: nodeSpawn } = require("child_process");
const T = require("./toolchain");

const LOG_KEEP = 400 * 1024;

function parseSteps(text) {
  const steps = {};
  let done = null;
  for (const line of String(text || "").split("\n")) {
    const m = line.match(/^@@(step|ok|fail|skip) (\S+) ?(.*)$/);
    if (m) {
      const [, kind, name, msg] = m;
      const s = steps[name] || (steps[name] = { tool: name, state: "running", msg: "" });
      if (kind !== "step") { s.state = kind; s.msg = msg.trim(); }
      continue;
    }
    const d = line.match(/^@@done (\d+)/);
    if (d) done = +d[1];
  }
  return { steps: Object.values(steps), done };
}

function createDeviceSetup({ devices, toolchains, stateDir, spawn = nodeSpawn, now = () => Date.now(), log = () => {} }) {
  const dir = path.join(stateDir, "setup");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "setup.json");
  let rec = {};
  try { rec = JSON.parse(fs.readFileSync(file, "utf8")); } catch { rec = {}; }
  for (const d of Object.values(rec)) for (const r of Object.values(d)) if (r.status === "running" || r.status === "queued") { r.status = "lost"; r.endedAt = r.endedAt || now(); }
  const save = () => { const tmp = file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(rec, null, 1)); fs.renameSync(tmp, file); };
  const logFile = (deviceId, projectId) => path.join(dir, `${deviceId}--${projectId}.log`);
  const err = (code, message) => Object.assign(new Error(message), { code });
  const chains = new Map();   // 기기별로 한 번에 하나씩

  function get(deviceId, projectId) { return (rec[deviceId] || {})[projectId] || null; }
  function put(deviceId, projectId, v) { (rec[deviceId] || (rec[deviceId] = {}))[projectId] = v; save(); }

  async function runOne(deviceId, projectId) {
    const d = devices.raw(deviceId);
    const r = get(deviceId, projectId);
    const tc = toolchains.merged(projectId);
    const tools = Object.keys(tc);
    if (!d || d.status !== "online") { put(deviceId, projectId, { ...r, status: "failed", endedAt: now(), error: `${d ? d.name : deviceId} 에 연결되지 않습니다` }); return; }
    if (!tools.length) { put(deviceId, projectId, { ...r, status: "done", endedAt: now(), tools: [], steps: [], error: "설치할 도구가 없습니다(레포 분석 결과가 비어 있음)" }); return; }
    const script = T.macInstallScript(tc, { workDir: d.workDir || "autopilot-worker" });
    put(deviceId, projectId, { ...r, status: "running", startedAt: now(), tools, steps: [] });
    const lf = logFile(deviceId, projectId);
    fs.writeFileSync(lf, `# ${new Date(now()).toISOString()} ${d.name} · ${projectId} · ${tools.join(", ")}\n`);
    let out = "";
    const code = await new Promise((resolve) => {
      const child = spawn("ssh", devices.sshArgs(d, ["-T", "-o", "ServerAliveInterval=30"]).concat(["bash", "-s"]), { stdio: ["pipe", "pipe", "pipe"] });
      const timer = setTimeout(() => child.kill("SIGTERM"), 60 * 60 * 1000);
      const take = (b) => {
        const s = String(b); out += s;
        try { fs.appendFileSync(lf, s); } catch {}
        const cur = get(deviceId, projectId);
        if (cur && /@@/.test(s)) put(deviceId, projectId, { ...cur, steps: parseSteps(out).steps });
      };
      child.stdout.on("data", take); child.stderr.on("data", take);
      child.on("error", (e) => take(`${e.message}\n`));
      child.on("close", (c) => { clearTimeout(timer); resolve(c == null ? 1 : c); });
      child.stdin.end(script);
    });
    try { const st = fs.statSync(lf); if (st.size > LOG_KEEP) { const buf = fs.readFileSync(lf); fs.writeFileSync(lf, buf.subarray(buf.length - LOG_KEEP)); } } catch {}
    const { steps, done } = parseSteps(out);
    const failed = steps.filter((s) => s.state === "fail");
    put(deviceId, projectId, { ...get(deviceId, projectId), status: code === 0 && done === 0 ? "done" : failed.length ? "partial" : "failed", endedAt: now(), exitCode: code, steps,
      error: failed.length ? failed.map((s) => `${s.tool}: ${s.msg}`).join(" · ") : code === 0 ? "" : out.trim().split("\n").slice(-2).join(" / ").slice(0, 300) });
    log(`[setup] ${d.name} ${projectId} → ${get(deviceId, projectId).status}`);
    try { await devices.probe(deviceId); } catch {}
  }

  // 같은 기기는 줄을 세워 하나씩. 바로 돌려주고 뒤에서 진행한다.
  function start(deviceId, projectId) {
    const d = devices.raw(deviceId);
    if (!d) throw err(404, "기기를 찾을 수 없습니다");
    if (!toolchains.projects().some((p) => p.id === projectId)) throw err(404, "활성 프로젝트가 아닙니다");
    if (d.specs && d.specs.os && d.specs.os !== "mac") throw err(409, `${d.specs.os} 기기 설치는 아직 지원하지 않습니다(macOS 만)`);
    const cur = get(deviceId, projectId);
    if (cur && (cur.status === "running" || cur.status === "queued")) return cur;
    put(deviceId, projectId, { status: "queued", queuedAt: now(), tools: Object.keys(toolchains.merged(projectId)) });
    const prev = chains.get(deviceId) || Promise.resolve();
    const next = prev.then(() => runOne(deviceId, projectId)).catch((e) => put(deviceId, projectId, { ...get(deviceId, projectId), status: "failed", endedAt: now(), error: e.message }));
    chains.set(deviceId, next);
    return get(deviceId, projectId);
  }

  function startAll(deviceId) { return toolchains.projects().map((p) => ({ project: p.id, ...start(deviceId, p.id) })); }

  // ready: 기기 능력이 그 프로젝트 레포 도구(tool:*)를 모두 갖춤 — 설치 기록이 아니라 지금 사양 기준
  function status(deviceId) {
    const d = devices.raw(deviceId);
    const caps = new Set((d && devices.capsOf ? devices.capsOf(deviceId) : []) || []);
    return toolchains.projects().map((p) => {
      const tc = toolchains.merged(p.id);
      const needs = T.needsOf(tc);
      const missing = needs.filter((n) => !caps.has(n)).map((n) => n.replace(/^tool:/, ""));
      const analyzed = Object.keys(tc).length > 0;
      return { project: p.id, name: p.name || p.id, tools: Object.keys(tc), needs, missing, ready: analyzed && !missing.length, analyzed, ...(get(deviceId, p.id) || { status: "none" }) };
    });
  }

  function readLog(deviceId, projectId) { try { return fs.readFileSync(logFile(deviceId, projectId), "utf8"); } catch { return ""; } }
  function forget(deviceId) { delete rec[deviceId]; save(); }
  return { start, startAll, status, readLog, forget, get };
}

function mountDeviceSetup(app, { setup }) {
  const send = (res, e) => res.status((e && e.code >= 400 && e.code < 600 && e.code) || 500).json({ ok: false, message: String((e && e.message) || e) });
  app.get("/api/devices/:id/setup", (req, res) => res.json({ ok: true, projects: setup.status(req.params.id) }));
  app.post("/api/devices/:id/setup", (req, res) => {
    try {
      const p = String((req.body || {}).project || "");
      res.json({ ok: true, started: p ? [{ project: p, ...setup.start(req.params.id, p) }] : setup.startAll(req.params.id) });
    } catch (e) { send(res, e); }
  });
  app.get("/api/devices/:id/setup/:project/log", (req, res) => res.type("text/plain; charset=utf-8").send(setup.readLog(req.params.id, req.params.project)));
}

module.exports = { createDeviceSetup, mountDeviceSetup, parseSteps };
