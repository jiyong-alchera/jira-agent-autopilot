// 원격 실행(remote-run) — 이 맥의 작업 폴더를 실행 장비로 동기화하고, 그 기기에서 명령을 돌려 출력과 종료 코드를 돌려준다.
// claude · Jira · GitHub 로그인은 이 맥에만 있다. 기기는 빌드 · 테스트만 한다.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn: nodeSpawn, spawnSync } = require("child_process");
const monitorLib = require("./lib-monitor");
const RS = require("./remote-shell");

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const JOB_TAG_RE = /aw-job:([A-Za-z0-9._-]+)\/([A-Z][A-Z0-9]*-\d+)\/(j-[a-f0-9]+)/;
const DEFAULT_TIMEOUT_SEC = 30 * 60;
const MAX_TIMEOUT_SEC = 3 * 60 * 60;
const KEEP_JOBS = 200;
// 동기화에서 빼는 것 — 기기 쪽에서 설치 · 빌드한 결과는 --delete 에도 남는다.
// 폴더 이름(build/ 등)으로 빼면 어디에 있든 걸려 추적 중인 소스까지 빠진다(aml-lite 의 frontend/design/build ·
// electron/build, 2026-12-21 AML-835). 그래서 git 이 무시하는 경로만 위치를 고정(/경로)해 뺀다.
const FIXED_EXCLUDES = [".git/", "node_modules/", ".aw-run.pid"];
// git 저장소가 아니거나 git 을 못 부를 때 — 맨 위 폴더의 흔한 산출물만.
const FALLBACK_EXCLUDES = [".next/", ".turbo/", ".gradle/", "/build/", "/dist/", "/target/"];
const SYNC_EXCLUDES = [...FIXED_EXCLUDES, ...FALLBACK_EXCLUDES];
const MAX_IGNORED = 5000;

// `git ls-files --others --ignored --exclude-standard --directory -z` 출력 → rsync 용 고정 경로(/a/b/)
function anchorIgnored(z) {
  return String(z || "").split("\0").filter(Boolean)
    .filter((p) => !/(^|\/)(node_modules|\.git)\/?$/.test(p))
    .slice(0, MAX_IGNORED).map((p) => `/${p}`);
}

function gitIgnored(dir, run = spawnSync) {
  const r = run("git", ["-C", dir, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
  if (!r || r.status !== 0) return null;
  return anchorIgnored(r.stdout);
}

// keepGit: 기기에서 커밋 · 푸시할 에이전트 작업은 .git 까지 옮긴다. ignored 를 주면 git 을 다시 부르지 않는다.
function syncExcludes(dir, { keepGit = false, ignored, run } = {}) {
  const ig = ignored !== undefined ? ignored : gitIgnored(dir, run);
  const base = keepGit ? FIXED_EXCLUDES.filter((x) => x !== ".git/") : FIXED_EXCLUDES;
  return [...new Set([...base, ...(ig || FALLBACK_EXCLUDES)])];
}

// Windows(tar) 로 보낼 파일 — 추적 중 + 무시되지 않은 새 파일. 지워진 추적 파일은 뺀다. git 이 아니면 null.
function gitSyncFiles(dir, run = spawnSync, exists = fs.existsSync) {
  const r = run("git", ["-C", dir, "ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 60000 });
  if (!r || r.status !== 0) return null;
  return [...new Set(String(r.stdout || "").split("\0").filter(Boolean))].filter((f) => exists(path.join(dir, f)));
}
const REMOTE_PATH = 'export PATH="$HOME/.local/bin:$HOME/autopilot-worker/tools/bin:/opt/homebrew/bin:/usr/local/bin:/usr/local/go/bin:$PATH"; [ -f "$HOME/autopilot-worker/tools/env.sh" ] && . "$HOME/autopilot-worker/tools/env.sh"';

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function jobDir(device, project, key) {
  return `${device.workDir || "autopilot-worker"}/${project}/${key}`;
}

// 기기에서 도는 스크립트. exec 로 바꿔 끼워 $$ 가 그대로 작업 프로세스 그룹의 대표가 된다.
// argv 끝의 aw-job 태그로 부하 수집이 이 작업의 프로세스를 묶는다.
function runScript({ dir, cmd, project, key, jobId }) {
  return [
    `mkdir -p "$HOME/${dir}" && cd "$HOME/${dir}" || exit 97`,
    REMOTE_PATH,
    `echo $$ > .aw-run.pid`,
    `echo "@@awpid $$"`,
    `exec /bin/bash -lc ${shq(cmd)} aw-job:${project}/${key}/${jobId}`,
    "",
  ].join("\n");
}

function stopScript(dir) {
  return [
    `f="$HOME/${dir}/.aw-run.pid"`,
    `[ -f "$f" ] || exit 0`,
    `p=$(cat "$f")`,
    `kill -TERM -- "-$p" 2>/dev/null; kill -TERM "$p" 2>/dev/null`,
    `sleep 3`,
    `kill -KILL -- "-$p" 2>/dev/null; kill -KILL "$p" 2>/dev/null`,
    `rm -f "$f"`,
    "exit 0",
    "",
  ].join("\n");
}

function rsyncArgs({ src, device, dir, sshCmd, excludes }) {
  const a = ["-az", "--delete"];
  for (const x of excludes || syncExcludes(src)) a.push("--exclude", x);
  a.push("--rsync-path", `mkdir -p ${dir} && rsync`, "-e", sshCmd, src.replace(/\/?$/, "/"), `${device.user}@${device.host}:${dir}/`);
  return a;
}

// 기기 ps 중 aw-job 태그가 붙은 프로세스와 그 자손을 작업별로 묶는다. 나머지는 그대로 돌려준다.
function groupRemoteJobs(procs) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const roots = new Map();
  for (const p of procs) { const m = p.cmd.match(JOB_TAG_RE); if (m) roots.set(p.pid, { project: m[1], key: m[2], jobId: m[3], etime: p.etime }); }
  const memo = new Map();
  const rootOf = (pid) => {
    const chain = [];
    let cur = byPid.get(pid), found = null;
    const seen = new Set();
    while (cur && !seen.has(cur.pid)) {
      seen.add(cur.pid);
      if (memo.has(cur.pid)) { found = memo.get(cur.pid); break; }
      chain.push(cur.pid);
      if (roots.has(cur.pid)) { found = cur.pid; break; }
      if (cur.ppid <= 1) break;
      cur = byPid.get(cur.ppid);
    }
    for (const id of chain) memo.set(id, found);
    return found;
  };
  const groups = new Map();
  const rest = [];
  for (const p of procs) {
    const r = roots.size ? rootOf(p.pid) : null;
    if (r == null) { rest.push(p); continue; }
    const meta = roots.get(r);
    const agent = meta.project === "agent";
    if (!groups.has(r)) groups.set(r, { id: `card:${meta.key}`, kind: "card", key: meta.key, project: agent ? "" : meta.project, agent, jobId: meta.jobId, phases: agent ? ["agent"] : [], cpu: 0, rss: 0, count: 0,
      elapsedSec: monitorLib.etimeSec(meta.etime), orphanCount: 0, orphanRss: 0, runnerAlive: true, orphanOnly: false, orphans: [], procs: [] });
    const g = groups.get(r);
    g.cpu += p.cpu; g.rss += p.rss; g.count++;
    g.procs.push({ label: monitorLib.procLabel(p.cmd.replace(JOB_TAG_RE, "").trim()), cpu: p.cpu, rss: p.rss });
  }
  const list = [...groups.values()].map(({ procs: ps, ...g }) => {
    const agg = new Map();
    for (const q of ps) { const a = agg.get(q.label) || { label: q.label, cpu: 0, rss: 0, count: 0, orphan: false }; a.cpu += q.cpu; a.rss += q.rss; a.count++; agg.set(q.label, a); }
    const top = [...agg.values()].sort((a, b) => (b.cpu - a.cpu) || (b.rss - a.rss)).slice(0, 3).map((a) => ({ ...a, cpu: Math.round(a.cpu * 10) / 10 }));
    return { ...g, cpu: Math.round(g.cpu * 10) / 10, top };
  });
  return { jobs: list, rest };
}

function normalizeRunInput(body, { srcRoot }) {
  const b = body || {};
  const errors = [];
  const project = String(b.project || "").trim();
  const key = String(b.key || "").trim().toUpperCase();
  const cmd = String(b.cmd || "").trim();
  const phase = String(b.phase || "build").trim().slice(0, 20);
  if (!NAME_RE.test(project)) errors.push("project 는 영문 · 숫자 · . _ - 만 씁니다");
  if (!KEY_RE.test(key)) errors.push("key 는 카드 키(예: EKYB-123) 형식이어야 합니다");
  if (!cmd) errors.push("cmd 가 비어 있습니다");
  if (cmd.length > 4000) errors.push("cmd 가 너무 깁니다(4000자 이하)");
  let src = "";
  try { src = fs.realpathSync(String(b.src || "")); } catch { errors.push("src 폴더가 없습니다"); }
  const root = (() => { try { return fs.realpathSync(srcRoot); } catch { return path.resolve(srcRoot); } })();
  if (src && !(src + path.sep).startsWith(root + path.sep)) errors.push(`src 는 ${root} 아래 작업 폴더여야 합니다`);
  else if (src && !fs.statSync(src).isDirectory()) errors.push("src 가 폴더가 아닙니다");
  const t = parseInt(b.timeoutSec, 10);
  const timeoutSec = Math.max(10, Math.min(MAX_TIMEOUT_SEC, Number.isFinite(t) ? t : DEFAULT_TIMEOUT_SEC));
  return { input: { project, key, cmd, phase, src, timeoutSec, sync: b.sync !== false }, errors };
}

function createDeviceJobs({ devices, stateDir, srcRoot, spawn = nodeSpawn, now = () => Date.now() }) {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, "jobs.json");
  let jobs = [];
  try { jobs = JSON.parse(fs.readFileSync(file, "utf8")).jobs || []; } catch { jobs = []; }
  // 서버가 죽은 사이 끝난 작업은 결과를 알 수 없다.
  for (const j of jobs) if (j.status === "running" || j.status === "syncing") { j.status = "lost"; j.endedAt = j.endedAt || now(); }
  const procs = new Map();
  const save = () => { jobs = jobs.slice(-KEEP_JOBS); const tmp = file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify({ jobs }, null, 1)); fs.renameSync(tmp, file); };
  const err = (code, message) => Object.assign(new Error(message), { code });
  const active = (deviceId) => jobs.filter((j) => j.device === deviceId && (j.status === "running" || j.status === "syncing"));

  // rsync 는 -e 문자열을 공백으로만 나눈다(따옴표 해석 없음) — 인자에 공백이 있으면 쓰지 않는다.
  const sshCmdOf = (d) => {
    const parts = ["ssh", ...devices.sshArgs(d, ["-T"]).slice(0, -1)];
    if (parts.some((x) => /\s/.test(x))) throw err(400, "SSH 설정 경로에 공백이 있어 동기화할 수 없습니다");
    return parts.join(" ");
  };

  function step(bin, args, { input, onData, timeoutMs, onTimeout }) {
    return new Promise((resolve) => {
      const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
      let timer = null, timedOut = false, tail = "";
      if (timeoutMs) timer = setTimeout(() => { timedOut = true; if (onTimeout) onTimeout(child); else child.kill("SIGTERM"); }, timeoutMs);
      const take = (b) => { const s = String(b); tail = (tail + s).slice(-2000); if (onData) onData(s); };
      child.stdout.on("data", take);
      child.stderr.on("data", take);
      child.on("error", (e) => { take(`${e.message}\n`); });
      child.on("close", (code, signal) => { if (timer) clearTimeout(timer); resolve({ code: code == null ? (signal ? 143 : 1) : code, timedOut, tail, child }); });
      if (input != null) child.stdin.end(input); else child.stdin.end();
      procs.set(child, true);
    });
  }

  async function stopRemote(job) {
    const d = devices.raw(job.device);
    if (!d) return;
    const win = RS.isWindows(d);
    await step("ssh", devices.sshArgs(d, ["-T"]).concat(RS.shellArgs(d)), { input: win ? RS.winStopScript(job) : stopScript(job.dir), timeoutMs: 30000 });
  }

  // Windows 는 rsync 가 없어 tar 로 묶어 보낸다(--delete 없음: 지운 파일은 기기에 남는다).
  function tarSync(d, src, dir) {
    return new Promise((resolve) => {
      // git 이면 보낼 파일 목록을 그대로 넘긴다(이름 패턴으로 빼지 않음). 아니면 맨 위 산출물만 뺀다.
      const files = gitSyncFiles(src);
      const ex = SYNC_EXCLUDES.flatMap((x) => ["--exclude", x.startsWith("/") ? `.${x.replace(/\/$/, "")}` : x.replace(/\/$/, "")]);
      const args = files ? ["-cf", "-", "-C", src, "--null", "-T", "-"] : ["-cf", "-", ...ex, "-C", src, "."];
      const tar = spawn("tar", args, { stdio: [files ? "pipe" : "ignore", "pipe", "pipe"], env: { ...process.env, COPYFILE_DISABLE: "1" } });
      if (files) tar.stdin.end(files.join("\0") + (files.length ? "\0" : ""));
      const ssh = spawn("ssh", devices.sshArgs(d, ["-T"]).concat([RS.winUntarCommand(dir)]), { stdio: ["pipe", "pipe", "pipe"] });
      let tail = "";
      const take = (b) => { tail = (tail + String(b)).slice(-2000); };
      tar.stderr.on("data", take); ssh.stdout.on("data", take); ssh.stderr.on("data", take);
      tar.stdout.pipe(ssh.stdin);
      let tarCode = null;
      tar.on("close", (c) => { tarCode = c; });
      tar.on("error", (e) => take(e.message + "\n"));
      ssh.on("error", (e) => take(e.message + "\n"));
      const timer = setTimeout(() => { tar.kill("SIGTERM"); ssh.kill("SIGTERM"); }, 10 * 60 * 1000);
      ssh.on("close", (c) => { clearTimeout(timer); resolve({ code: c === 0 && (tarCode == null || tarCode === 0) ? 0 : (c || tarCode || 1), tail }); });
      procs.set(ssh, true);
    });
  }

  // write(text) 로 출력을 흘려보내고, 끝나면 job 을 돌려준다. signal.aborted 가 되면(호출 쪽 연결 끊김) 기기 작업도 멈춘다.
  async function run(deviceId, body, { write = () => {}, signal } = {}) {
    const d = devices.raw(deviceId);
    if (!d) throw err(404, "기기를 찾을 수 없습니다");
    if (!d.enabled) throw err(409, `${d.name} 은 꺼져 있습니다`);
    if (!d.hostKeys || d.status === "host-key-changed") throw err(409, `${d.name} 의 호스트 키가 확인되지 않았습니다`);
    if (d.status !== "online") throw err(409, `${d.name} 에 연결되지 않습니다(${d.status})`);
    const { input, errors } = normalizeRunInput(body, { srcRoot });
    if (errors.length) throw err(400, errors.join(" · "));
    const limit = d.maxJobs || 1;
    if (active(d.id).length >= limit) throw err(409, `${d.name} 은 동시 실행 ${limit}개가 이미 돌고 있습니다`);
    if (jobs.some((j) => (j.status === "running" || j.status === "syncing") && j.device === d.id && j.key === input.key && j.project === input.project))
      throw err(409, `${input.key} 작업이 ${d.name} 에서 이미 돌고 있습니다`);

    const job = { id: `j-${crypto.randomBytes(5).toString("hex")}`, device: d.id, deviceName: d.name, project: input.project, key: input.key, phase: input.phase,
      cmd: input.cmd.slice(0, 500), src: input.src, dir: jobDir(d, input.project, input.key), status: "syncing", startedAt: now(), endedAt: null, exitCode: null, remotePid: null, syncMs: null, tail: "" };
    jobs.push(job); save();
    let stopped = false;
    const onAbort = () => { if (job.status === "running" || job.status === "syncing") { stopped = true; stopRemote(job).catch(() => {}); } };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (input.sync) {
        write(`[remote-run] ${d.name}(${d.host}) ~/${job.dir} 로 동기화 …\n`);
        const t0 = now();
        const r = RS.isWindows(d) ? await tarSync(d, input.src, job.dir)
          : await step("rsync", rsyncArgs({ src: input.src, device: d, dir: job.dir, sshCmd: sshCmdOf(d) }), { timeoutMs: 10 * 60 * 1000 });
        job.syncMs = now() - t0;
        if (r.code !== 0) { write(r.tail); throw Object.assign(new Error(`동기화 실패(종료 코드 ${r.code})`), { exit: 98 }); }
      }
      if (stopped) throw Object.assign(new Error("호출 쪽 연결이 끊겨 멈췄습니다"), { exit: 130 });
      job.status = "running"; save();
      write(`[remote-run] 실행: ${input.cmd}\n`);
      let buf = "";
      const rs = { dir: job.dir, cmd: input.cmd, project: input.project, key: input.key, jobId: job.id };
      const r = await step("ssh", devices.sshArgs(d, ["-T"]).concat(RS.shellArgs(d)), {
        input: RS.isWindows(d) ? RS.winRunScript(rs) : runScript(rs),
        timeoutMs: input.timeoutSec * 1000,
        onTimeout: (child) => { stopRemote(job).finally(() => child.kill("SIGTERM")); },
        onData: (s) => {
          if (job.remotePid == null) {
            buf += s;
            const m = buf.match(/^@@awpid (\d+)\r?\n/m);
            if (!m && buf.length < 200) return;
            if (m) { job.remotePid = +m[1]; save(); s = buf.replace(m[0], ""); } else s = buf;
            if (job.remotePid == null) job.remotePid = 0;
            buf = "";
          }
          write(s);
        },
      });
      job.tail = r.tail.replace(/^@@awpid \d+\n/m, "").slice(-1500);
      job.exitCode = r.timedOut ? 124 : stopped ? 130 : r.code;
      job.status = r.timedOut ? "timeout" : stopped ? "stopped" : r.code === 0 ? "done" : "failed";
      if (r.timedOut) write(`\n[remote-run] 제한 시간 ${input.timeoutSec}초를 넘겨 멈췄습니다\n`);
    } catch (e) {
      job.exitCode = e.exit || 1;
      job.status = stopped ? "stopped" : "failed";
      job.tail = (job.tail || "") + e.message;
      write(`\n[remote-run] ${e.message}\n`);
    } finally {
      job.endedAt = now(); save();
      if (signal) signal.removeEventListener("abort", onAbort);
    }
    return job;
  }

  async function stop(deviceId, jobId) {
    const job = jobs.find((j) => j.id === jobId && j.device === deviceId);
    if (!job) throw err(404, "작업을 찾을 수 없습니다");
    if (job.status !== "running" && job.status !== "syncing") return job;
    job.stopRequested = true; save();
    await stopRemote(job);
    return job;
  }

  const list = ({ device, limit = 50 } = {}) => jobs.filter((j) => !device || j.device === device).slice(-Math.max(1, Math.min(KEEP_JOBS, limit))).reverse();
  const find = (jobId) => jobs.find((j) => j.id === jobId) || null;
  return { run, stop, list, find, active };
}

const isLoopback = (addr) => /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(String(addr || ""));

function mountDeviceJobs(app, { jobs }) {
  const send = (res, e) => res.status((e && e.code >= 400 && e.code < 600 && e.code) || 500).json({ ok: false, message: String((e && e.message) || e) });
  app.get("/api/devices/jobs", (req, res) => res.json({ ok: true, jobs: jobs.list({ device: req.query.device, limit: parseInt(req.query.limit, 10) || 50 }) }));
  // 출력은 평문 스트림. 마지막 줄 "@@exit <코드>" 로 끝난다(remote-run CLI 가 이 코드로 종료).
  app.post("/api/devices/:id/run", async (req, res) => {
    // 기기에서 아무 명령이나 돌릴 수 있는 API 라 이 맥 안(루프백)에서 온 요청만 받는다. 프록시를 거친 요청도 거절.
    if (!isLoopback(req.socket.remoteAddress) || req.headers["x-forwarded-for"]) return send(res, Object.assign(new Error("원격 실행은 메인 디바이스에서만 부를 수 있습니다"), { code: 403 }));
    const ac = new AbortController();
    res.on("close", () => { if (!res.writableEnded) ac.abort(); });
    let started = false;
    const write = (s) => {
      if (!started) { started = true; res.status(200).set({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" }); res.flushHeaders(); }
      res.write(s);
    };
    try {
      const job = await jobs.run(req.params.id, req.body || {}, { write, signal: ac.signal });
      write(`\n@@job ${job.id} ${job.status}\n@@exit ${job.exitCode}\n`);
      res.end();
    } catch (e) {
      if (started) { res.write(`\n[remote-run] ${e.message}\n@@exit 1\n`); res.end(); } else send(res, e);
    }
  });
  app.post("/api/devices/:id/jobs/:jobId/stop", async (req, res) => { try { res.json({ ok: true, job: await jobs.stop(req.params.id, req.params.jobId) }); } catch (e) { send(res, e); } });
}

module.exports = { createDeviceJobs, mountDeviceJobs, isLoopback, groupRemoteJobs, runScript, stopScript, rsyncArgs, normalizeRunInput, jobDir, JOB_TAG_RE, SYNC_EXCLUDES, FIXED_EXCLUDES, FALLBACK_EXCLUDES, anchorIgnored, gitIgnored, syncExcludes, gitSyncFiles, DEFAULT_TIMEOUT_SEC };
