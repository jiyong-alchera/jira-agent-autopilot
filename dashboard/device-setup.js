// 실행 장비에 프로젝트별 도구를 설치한다. 기본은 LLM 셋업 — 메인 디바이스의 claude 가 `device-shell` 로만 그 기기에 명령을 보내
// OS(mac · linux · windows)에 맞게 설치한다. LLM 이 안 되거나 실패하면 macOS 는 고정 brew 레시피(toolchain.js)로 대신한다.
// 설치 기록은 기기 · 프로젝트별로 남기고, 끝나면 사양을 다시 수집해 매칭 능력(tool:*)을 갱신한다.
const fs = require("fs");
const path = require("path");
const { spawn: nodeSpawn } = require("child_process");
const T = require("./toolchain");
const RS = require("./remote-shell");

const POSIX_PATH = 'export PATH="$HOME/.local/bin:$HOME/autopilot-worker/tools/bin:/opt/homebrew/bin:/usr/local/bin:/usr/local/go/bin:$PATH"; [ -f "$HOME/autopilot-worker/tools/env.sh" ] && . "$HOME/autopilot-worker/tools/env.sh"';
const SETUP_TIMEOUT_MS = 90 * 60 * 1000;

const fmtTools = (tc) => Object.entries(tc || {}).map(([k, v]) => `- ${k}${v.versions && v.versions.length ? " " + v.versions.join(" / ") : ""}`).join("\n") || "- (없음)";

function setupPrompt({ device, project, toolchain, repoNotes }) {
  const sp = device.specs || {};
  const plat = device.platform || sp.os || "unknown";
  const have = Object.entries(sp.tools || {}).map(([k, v]) => `- ${k}: ${String(v).slice(0, 80)}`).join("\n") || "- (아직 모름)";
  return `너는 사내 실행 장비 셋업 담당이다. 기기 「${device.name}」(${device.user}@${device.host}, 플랫폼 ${plat}, ${sp.osVersion || ""} ${sp.arch || ""})에
프로젝트 「${project.name || project.id}」의 레포들을 빌드 · 단위 테스트 · E2E 할 수 있도록 필요한 도구를 설치하라.

[기기 명령 실행 방법 — 이것만 쓴다]
- \`device-shell -- '<명령>'\` 또는 여러 줄은 \`device-shell - <<'EOF' … EOF\` 로 그 기기에서 실행한다. 출력과 종료 코드가 돌아온다(기본 제한 20분, --timeout 초).
- 셸: ${plat === "windows" ? "Windows PowerShell 5.1 스크립트로 쓴다(cmd 가 필요하면 cmd /c)." : "sh(POSIX) 로 쓴다. bash 문법이 필요하면 bash -lc."}
- 매 호출 앞에 ~/autopilot-worker/tools/bin 과 env.${plat === "windows" ? "ps1" : "sh"} 가 PATH · 환경에 들어간다.
- 메인 디바이스(이 맥)에서는 device-shell 외의 명령을 실행하지 않는다.

[필요한 도구 — 레포 분석 결과(프로젝트 합계)]
${fmtTools(toolchain)}

[레포별 메모]
${repoNotes || "(없음)"}

[지금 기기에 있는 도구(마지막 사양 수집)]
${have}

[규칙]
1. 관리자 권한이 필요한 설치도 직접 한다. 먼저 이 세션의 권한을 확인한다 — Windows: ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) 가 True 면 이미 상승된 세션이라 UAC 창 없이 시스템 범위 설치(winget --scope machine · msi · Enable-WindowsOptionalFeature · wsl --install)를 할 수 있다. macOS · Linux: \`sudo -n true\` 가 성공하면 sudo 로 설치한다. 비밀번호는 어디에도 입력하지 않는다(그런 프롬프트를 띄우는 명령도 쓰지 않는다). 권한이 정말 없을 때만 manual 에 적는다.
2. 사용자 범위로 충분하면 사용자 범위를 쓰고, 관리자 권한이 필요한 것은 1 에 따라 시스템 범위로 설치한다. Windows: scoop · winget(필요하면 --scope machine). macOS: Homebrew. Linux: sudo 가 되면 apt/dnf, 아니면 ~/.local 아래(fnm/nvm, uv, go tarball, Temurin tarball 등). winget 은 --accept-package-agreements --accept-source-agreements --silent 로 무인 설치한다.
3. 이미 요구 버전이 있으면 건드리지 않는다. 다른 버전을 지우거나 바꾸지 않는다(여러 버전 공존). 버전이 여러 개면 모두 설치하고, 첫 번째를 기본으로 한다.
4. 새로 깐 실행 파일은 ~/autopilot-worker/tools/bin 에 링크(Windows 는 PATH 추가로 대신)하고, JAVA_HOME · ANDROID_HOME 같은 환경 변수와 PATH 추가는 ~/autopilot-worker/tools/env.${plat === "windows" ? "ps1($env:X='…' 형식)" : "sh(export X=… 형식)"} 에 중복 없이 적는다.
5. 기기의 다른 사용자 데이터를 건드리지 않는다. 사용자 셸 프로필(.zshrc, $PROFILE)도 고치지 않는다. 설치에 필요한 Windows 기능(WSL2 · VirtualMachinePlatform) 켜기 · 서비스 등록은 해도 된다. 재부팅이 필요하면 직접 재부팅하지 말고 그때까지 끝낸 것을 정리한 뒤 결과에 "reboot":true 를 넣는다(대시보드가 기기에 도는 작업이 없을 때 재부팅하고 다시 셋업한다).
6. Playwright 브라우저 · npm/pnpm/maven/go 의존성은 설치하지 않는다(레포 실행 때 받는다). gradle 은 레포의 gradlew 를 쓰므로 설치하지 않는다. pnpm · yarn 은 corepack 으로 켠다.
7. docker: macOS 는 colima + docker CLI + compose, Linux 는 docker 엔진(sudo 로 설치 · 사용자를 docker 그룹에), Windows 는 WSL2(wsl --install --no-distribution) → Docker Desktop(winget install Docker.DockerDesktop, 설치 인자 --accept-license) 를 관리자 세션으로 설치하고, 로그인 없이도 엔진이 뜨도록 설정한 뒤 docker info · docker compose version 으로 검증한다.
8. 각 도구를 설치한 뒤 버전 확인 명령으로 검증한다. 검증이 안 되면 fail 로 적는다.
9. 명령을 백그라운드로 돌리지 않는다(run_in_background 금지). 오래 걸리는 설치는 device-shell --timeout 3000 과 Bash timeout 을 넉넉히 주고 끝날 때까지 기다린다 — 이 실행은 마지막 @@result 줄을 내고 끝나야 결과가 남는다.
10. Windows 에서 WSL 은 기능 켜기만으로는 동작하지 않는다. wsl --install 이 SSH 세션에서 실패하면 winget install --id Microsoft.WSL --scope machine 으로 WSL 본체를 설치하고 wsl --version 으로 확인한다.
11. 사람에게 묻지 않는다. 판단이 필요하면 안전한 쪽으로 정하고 notes 에 남긴다.

[마지막 출력 — 반드시]
맨 마지막 줄에 정확히 다음 형식 한 줄만 쓴다(앞뒤 코드펜스 금지):
@@result {"tools":[{"tool":"<도구>","state":"ok|fail|skip","msg":"<버전 또는 이유>"}],"manual":["<사람이 할 일>"],"reboot":false,"notes":"<한두 문장>"}`;
}

function parseResult(text) {
  const lines = String(text || "").split(/\r?\n/).filter((l) => l.includes("@@result"));
  if (!lines.length) return null;
  const l = lines[lines.length - 1];
  const i = l.indexOf("{"), j = l.lastIndexOf("}");
  if (i < 0 || j <= i) return null;
  try {
    const o = JSON.parse(l.slice(i, j + 1));
    const steps = (Array.isArray(o.tools) ? o.tools : []).filter((x) => x && x.tool).slice(0, 40)
      .map((x) => ({ tool: String(x.tool).slice(0, 40), state: ["ok", "fail", "skip"].includes(x.state) ? x.state : "fail", msg: String(x.msg || "").slice(0, 200) }));
    return { steps, manual: (Array.isArray(o.manual) ? o.manual : []).map((x) => String(x).slice(0, 300)).slice(0, 12), notes: String(o.notes || "").slice(0, 600), reboot: o.reboot === true };
  } catch { return null; }
}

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

// agent({deviceId, prompt, logFile, timeoutMs}) → {code, text}: LLM 셋업 실행기(server.js 가 claude 로 만든다). 없으면 brew 레시피만.
const MAX_REBOOTS = 2;
const REBOOT_CMD = { windows: 'shutdown /r /t 10 /c "autopilot setup"', posix: "(sudo -n shutdown -r now || sudo -n reboot) >/dev/null 2>&1 &" };

// isIdle(id): 그 기기에서 도는 원격 작업이 없는지 — 재부팅 전에 기다린다.
function createDeviceSetup({ devices, toolchains, stateDir, spawn = nodeSpawn, now = () => Date.now(), log = () => {}, agent = null,
  isIdle = () => true, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), rebootWait = { idleMs: 60 * 60 * 1000, downMs: 60 * 1000, upMs: 20 * 60 * 1000, pollMs: 30 * 1000 } }) {
  const dir = path.join(stateDir, "setup");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "setup.json");
  let rec = {};
  try { rec = JSON.parse(fs.readFileSync(file, "utf8")); } catch { rec = {}; }
  for (const d of Object.values(rec)) for (const r of Object.values(d)) if (r.status === "running" || r.status === "queued" || r.status === "rebooting") { r.status = "lost"; r.endedAt = r.endedAt || now(); }
  const save = () => { const tmp = file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(rec, null, 1)); fs.renameSync(tmp, file); };
  const logFile = (deviceId, projectId) => path.join(dir, `${deviceId}--${projectId}.log`);
  const err = (code, message) => Object.assign(new Error(message), { code });
  const chains = new Map();   // 기기별로 한 번에 하나씩

  function get(deviceId, projectId) { return (rec[deviceId] || {})[projectId] || null; }
  function put(deviceId, projectId, v) { (rec[deviceId] || (rec[deviceId] = {}))[projectId] = v; save(); }

  const isMac = (d) => (d.platform || (d.specs && d.specs.os)) === "mac";

  async function runOne(deviceId, projectId) {
    const d = devices.raw(deviceId);
    const r = get(deviceId, projectId);
    const tc = toolchains.merged(projectId);
    const tools = Object.keys(tc);
    if (!d || d.status !== "online") { put(deviceId, projectId, { ...r, status: "failed", endedAt: now(), error: `${d ? d.name : deviceId} 에 연결되지 않습니다` }); return; }
    if (!tools.length) { put(deviceId, projectId, { ...r, status: "done", endedAt: now(), tools: [], steps: [], error: "설치할 도구가 없습니다(레포 분석 결과가 비어 있음)" }); return; }
    put(deviceId, projectId, { ...r, status: "running", startedAt: now(), tools, steps: [], manual: [], notes: "", method: agent ? "llm" : "brew" });
    const lf = logFile(deviceId, projectId);
    fs.writeFileSync(lf, `# ${new Date(now()).toISOString()} ${d.name} · ${projectId} · ${tools.join(", ")}\n`);
    let fallbackWhy = "";
    if (agent) {
      const prompt = setupPrompt({ device: d, project: toolchains.projects().find((p) => p.id === projectId) || { id: projectId }, toolchain: tc, repoNotes: toolchains.notes ? toolchains.notes(projectId) : "" });
      let out = { code: 1, text: "" };
      try { out = await agent({ deviceId, prompt, logFile: lf, timeoutMs: SETUP_TIMEOUT_MS }); } catch (e) { out = { code: 1, text: "", error: e.message }; }
      const res = parseResult(out.text);
      if (res && res.reboot && (get(deviceId, projectId).reboots || 0) < MAX_REBOOTS) {
        put(deviceId, projectId, { ...get(deviceId, projectId), status: "rebooting", method: "llm", steps: res.steps, manual: res.manual, notes: res.notes, reboots: (get(deviceId, projectId).reboots || 0) + 1 });
        fs.appendFileSync(lf, "\n# 재부팅이 필요합니다 — 기기에 도는 작업이 없을 때 재부팅하고 이 프로젝트 셋업을 다시 돌립니다\n");
        const ok = await rebootAndWait(deviceId, lf);
        if (!ok) { put(deviceId, projectId, { ...get(deviceId, projectId), status: "failed", endedAt: now(), error: "재부팅 뒤 기기가 다시 연결되지 않았습니다" }); return; }
        return runOne(deviceId, projectId);
      }
      if (res) {
        const failed = res.steps.filter((x) => x.state === "fail");
        put(deviceId, projectId, { ...get(deviceId, projectId), status: failed.length ? "partial" : "done", endedAt: now(), exitCode: out.code, method: "llm", steps: res.steps, manual: res.manual, notes: res.notes,
          error: failed.map((x) => `${x.tool}: ${x.msg}`).join(" · ") });
        log(`[setup] ${d.name} ${projectId} → ${get(deviceId, projectId).status} (llm)`);
        try { await devices.probe(deviceId); } catch {}
        return;
      }
      fallbackWhy = `LLM 셋업이 결과를 내지 못했습니다(${out.error || `종료 코드 ${out.code}`})`;
      fs.appendFileSync(lf, `\n# ${fallbackWhy}\n`);
      if (!isMac(d)) {
        put(deviceId, projectId, { ...get(deviceId, projectId), status: "failed", endedAt: now(), exitCode: out.code, error: fallbackWhy });
        try { await devices.probe(deviceId); } catch {}
        return;
      }
      fs.appendFileSync(lf, "# macOS 고정 brew 레시피로 대신 설치합니다\n");
    } else if (!isMac(d)) {
      put(deviceId, projectId, { ...get(deviceId, projectId), status: "failed", endedAt: now(), error: "LLM 셋업을 쓸 수 없고, 고정 레시피는 macOS 만 지원합니다" });
      return;
    }
    const script = T.macInstallScript(tc, { workDir: d.workDir || "autopilot-worker" });
    put(deviceId, projectId, { ...get(deviceId, projectId), method: "brew", notes: fallbackWhy });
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
    put(deviceId, projectId, { ...get(deviceId, projectId), status: code === 0 && done === 0 ? "done" : failed.length ? "partial" : "failed", endedAt: now(), exitCode: code, steps, method: "brew",
      error: failed.length ? failed.map((s) => `${s.tool}: ${s.msg}`).join(" · ") : code === 0 ? "" : out.trim().split("\n").slice(-2).join(" / ").slice(0, 300) });
    log(`[setup] ${d.name} ${projectId} → ${get(deviceId, projectId).status}`);
    try { await devices.probe(deviceId); } catch {}
  }

  async function rebootAndWait(deviceId, lf) {
    const note = (m) => { try { fs.appendFileSync(lf, `# ${m}\n`); } catch {} log(`[setup] ${deviceId} ${m}`); };
    for (let t = 0; !isIdle(deviceId); t += rebootWait.pollMs) {
      if (t >= rebootWait.idleMs) { note("원격 작업이 끝나지 않아 재부팅하지 못했습니다"); return false; }
      await sleep(rebootWait.pollMs);
    }
    const d = devices.raw(deviceId);
    note("재부팅합니다");
    await exec(deviceId, { cmd: RS.isWindows(d) ? REBOOT_CMD.windows : REBOOT_CMD.posix, timeoutSec: 30 }, { write: (x) => { try { fs.appendFileSync(lf, x); } catch {} } }).catch(() => {});
    await sleep(rebootWait.downMs);
    for (let t = 0; t < rebootWait.upMs; t += rebootWait.pollMs) {
      try { const r = await devices.probe(deviceId); if ((r && r.status) === "online" || (devices.raw(deviceId) || {}).status === "online") { note("재부팅 뒤 다시 연결됨"); return true; } } catch {}
      await sleep(rebootWait.pollMs);
    }
    return false;
  }

  // 같은 기기는 줄을 세워 하나씩. 바로 돌려주고 뒤에서 진행한다.
  function start(deviceId, projectId) {
    const d = devices.raw(deviceId);
    if (!d) throw err(404, "기기를 찾을 수 없습니다");
    if (!toolchains.projects().some((p) => p.id === projectId)) throw err(404, "활성 프로젝트가 아닙니다");
    if (!agent && !isMac(d)) throw err(409, "LLM 셋업을 쓸 수 없어 macOS 기기만 설치할 수 있습니다");
    const cur = get(deviceId, projectId);
    if (cur && (cur.status === "running" || cur.status === "queued" || cur.status === "rebooting")) return cur;
    put(deviceId, projectId, { status: "queued", queuedAt: now(), tools: Object.keys(toolchains.merged(projectId)), reboots: 0 });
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

  // device-shell 이 부른다 — 기기 플랫폼 셸에 명령을 표준입력으로 넣어 돌리고 출력을 흘린다.
  function exec(deviceId, { cmd, timeoutSec }, { write, signal }) {
    const d = devices.raw(deviceId);
    if (!d) return Promise.reject(err(404, "기기를 찾을 수 없습니다"));
    if (!d.hostKeys) return Promise.reject(err(409, "호스트 키가 확인되지 않았습니다"));
    const c = String(cmd || "");
    if (!c.trim()) return Promise.reject(err(400, "cmd 가 비어 있습니다"));
    if (c.length > 60000) return Promise.reject(err(400, "cmd 가 너무 깁니다"));
    const t = Math.max(5, Math.min(3600, parseInt(timeoutSec, 10) || 1200));
    const input = RS.isWindows(d) ? `${RS.WIN_PATH}\n${c}\n` : `${POSIX_PATH}\n${c}\n`;
    return new Promise((resolve) => {
      const child = spawn("ssh", devices.sshArgs(d, ["-T", "-o", "ServerAliveInterval=30"]).concat(RS.shellArgs(d)), { stdio: ["pipe", "pipe", "pipe"] });
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, t * 1000);
      const onAbort = () => child.kill("SIGTERM");
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (b) => write(String(b)));
      child.stderr.on("data", (b) => write(String(b)));
      child.on("error", (e) => write(`${e.message}\n`));
      child.on("close", (code) => { clearTimeout(timer); if (signal) signal.removeEventListener("abort", onAbort); resolve(timedOut ? 124 : code == null ? 1 : code); });
      child.stdin.end(input);
    });
  }

  function readLog(deviceId, projectId) { try { return fs.readFileSync(logFile(deviceId, projectId), "utf8"); } catch { return ""; } }
  function forget(deviceId) { delete rec[deviceId]; save(); }
  return { start, startAll, status, readLog, forget, get, exec, hasAgent: () => !!agent };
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
  app.post("/api/devices/:id/exec", async (req, res) => {
    // 기기에서 아무 명령이나 돌리는 API — 메인 디바이스 안(루프백)에서 온 요청만.
    if (!isLoopback(req.socket.remoteAddress) || req.headers["x-forwarded-for"]) return send(res, Object.assign(new Error("기기 셸은 메인 디바이스에서만 부를 수 있습니다"), { code: 403 }));
    const ac = new AbortController();
    res.on("close", () => { if (!res.writableEnded) ac.abort(); });
    let started = false;
    const write = (s) => { if (!started) { started = true; res.status(200).set({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" }); res.flushHeaders(); } res.write(s); };
    try { const code = await setup.exec(req.params.id, req.body || {}, { write, signal: ac.signal }); write(`\n@@exit ${code}\n`); res.end(); }
    catch (e) { if (started) { res.write(`\n${e.message}\n@@exit 1\n`); res.end(); } else send(res, e); }
  });
  app.get("/api/devices/:id/setup/:project/log", (req, res) => res.type("text/plain; charset=utf-8").send(setup.readLog(req.params.id, req.params.project)));
}

const isLoopback = (addr) => /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(String(addr || ""));

module.exports = { createDeviceSetup, mountDeviceSetup, parseSteps, parseResult, setupPrompt };
