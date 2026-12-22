// 실행 장비(사내 기기) 목록 — SSH 키로 접속해 사양을 모으고, 이후 remote-run 이 그 기기에서 빌드·테스트를 돌린다.
// 기기에는 로그인·토큰을 두지 않는다. 비밀번호 인증은 쓰지 않는다(BatchMode).
const fs = require("fs");
const monitorLib = require("./lib-monitor");
const { groupRemoteJobs } = require("./device-jobs");
const RS = require("./remote-shell");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const PROBE_INTERVAL_MS = 30 * 60 * 1000;
const METRICS_INTERVAL_MS = 60 * 1000;
const METRICS_BUSY_INTERVAL_MS = 15 * 1000;
const METRICS_KEEP_MS = 24 * 3600 * 1000;
const DEFAULT_WORKDIR = "autopilot-worker";
const TOOLS = ["node", "npm", "corepack", "git", "gh", "go", "java", "mvn", "python3", "uv", "docker", "colima", "xcodebuild", "pod", "sdkmanager", "dotnet", "cargo", "claude"];

// 사무실 사내망 주소만 받는다(사설 IPv4 · .local · .lan 이름).
function isPrivateHost(h) {
  const s = String(h || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9.-]{0,252}$/.test(s)) return false;
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (m.slice(1).some((x) => Number(x) > 255)) return false;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return /\.(local|lan)$/.test(s);
}

const validUser = (u) => /^[a-z_][a-z0-9_.-]{0,31}$/i.test(String(u || ""));
const validPort = (p) => Number.isInteger(p) && p > 0 && p < 65536;
const validLabel = (l) => /^[a-z0-9][a-z0-9:=._-]{0,39}$/i.test(String(l || ""));
// 작업 폴더는 홈 아래 상대 경로만. 명령 줄에 그대로 들어가므로 글자를 좁힌다.
const validWorkDir = (d) => /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,119}$/.test(String(d || "")) && !String(d).split("/").includes("..");

function validKeyPath(p) {
  if (!p) return true;
  const abs = path.resolve(String(p).replace(/^~(?=\/)/, os.homedir()));
  return abs.startsWith(path.join(os.homedir(), ".ssh") + path.sep) && fs.existsSync(abs);
}

const ACCEPT = require("./device-accept");

function normalizeInput(body, prev = {}) {
  const d = { ...prev };
  if (body.name !== undefined) d.name = String(body.name || "").trim().slice(0, 60);
  if (body.host !== undefined) d.host = String(body.host || "").trim().toLowerCase();
  if (body.user !== undefined) d.user = String(body.user || "").trim();
  if (body.port !== undefined) d.port = body.port === "" || body.port == null ? 22 : Number(body.port);
  if (body.keyPath !== undefined) d.keyPath = String(body.keyPath || "").trim();
  if (body.workDir !== undefined) d.workDir = String(body.workDir || "").trim() || DEFAULT_WORKDIR;
  if (body.labels !== undefined) {
    const arr = Array.isArray(body.labels) ? body.labels : String(body.labels || "").split(/[\s,]+/);
    d.labels = [...new Set(arr.map((x) => String(x).trim()).filter(Boolean))];
  }
  if (body.enabled !== undefined) d.enabled = !!body.enabled;
  if (body.agentMode !== undefined) d.agentMode = !!body.agentMode;
  if (body.acceptPolicy !== undefined) d.acceptPolicy = ACCEPT.normalizePolicy(body.acceptPolicy || {}, prev.acceptPolicy || ACCEPT.DEFAULT_POLICY);
  if (body.maxJobs !== undefined) d.maxJobs = Math.max(1, Math.min(8, parseInt(body.maxJobs, 10) || 1));
  if (body.excludeProjects !== undefined) {
    const arr = Array.isArray(body.excludeProjects) ? body.excludeProjects : String(body.excludeProjects || "").split(/[\s,]+/);
    d.excludeProjects = [...new Set(arr.map((x) => String(x).trim()).filter(Boolean))];
  }
  d.port = d.port || 22;
  d.workDir = d.workDir || DEFAULT_WORKDIR;
  d.labels = d.labels || [];
  d.maxJobs = d.maxJobs || 1;
  if (d.enabled === undefined) d.enabled = true;
  const errs = [];
  if (!isPrivateHost(d.host)) errs.push("host 는 사내망 주소(10.x · 172.16–31.x · 192.168.x · *.local)만 됩니다");
  if (!validUser(d.user)) errs.push("user 형식이 올바르지 않습니다");
  if (!validPort(d.port)) errs.push("port 가 올바르지 않습니다");
  if (!validKeyPath(d.keyPath)) errs.push("keyPath 는 ~/.ssh 아래에 있는 파일이어야 합니다");
  if (!validWorkDir(d.workDir)) errs.push("workDir 는 홈 아래 상대 경로여야 합니다(예: autopilot-worker)");
  const bad = d.labels.filter((l) => !validLabel(l));
  if (bad.length) errs.push(`라벨 형식 오류: ${bad.join(", ")}`);
  if (!d.name) d.name = d.host;
  return { device: d, errors: errs };
}

// 기기에서 sh 로 돌리는 사양 수집 스크립트. KEY=VALUE 줄만 낸다.
const PROBE_SCRIPT = `
export PATH="$HOME/.local/bin:$HOME/autopilot-worker/tools/bin:/opt/homebrew/bin:/usr/local/bin:/usr/local/go/bin:$PATH"
[ -f "$HOME/autopilot-worker/tools/env.sh" ] && . "$HOME/autopilot-worker/tools/env.sh"
k=$(uname -s); echo "os=$k"; echo "arch=$(uname -m)"; echo "hostname=$(hostname)"
if [ "$k" = Darwin ]; then
  echo "osVersion=$(sw_vers -productVersion)"; echo "cpus=$(sysctl -n hw.ncpu)"; echo "memBytes=$(sysctl -n hw.memsize)"
  system_profiler SPDisplaysDataType 2>/dev/null | awk -F': ' '/Chipset Model/{print "gpu="$2}'
else
  [ -r /etc/os-release ] && . /etc/os-release && echo "osVersion=$PRETTY_NAME"
  echo "cpus=$(nproc 2>/dev/null)"; awk '/MemTotal/{print "memBytes="$2*1024}' /proc/meminfo 2>/dev/null
  command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>/dev/null | sed 's/^/gpu=/'
fi
df -Pk "$HOME" 2>/dev/null | awk 'NR==2{print "diskFreeBytes="$4*1024}'
for t in ${TOOLS.join(" ")}; do
  command -v "$t" >/dev/null 2>&1 || continue
  case "$t" in go) v=$(go version 2>&1) ;; java) v=$(java -version 2>&1) ;; docker) v=$(docker version --format 'docker {{.Server.Version}}' 2>&1) ;;
    xcodebuild) v=$(xcodebuild -version 2>&1) ;; colima) v=$(colima version 2>&1) ;; sdkmanager) v=$(sdkmanager --version 2>&1) ;; *) v=$("$t" --version 2>&1) ;; esac || continue
  echo "tool.$t=$(printf '%s' "$v" | head -1)"
done
if [ -d "$HOME/isaacsim" ]; then echo "tool.isaac-sim=$HOME/isaacsim"; elif [ -d /isaac-sim ]; then echo "tool.isaac-sim=/isaac-sim"; elif ls -d "$HOME"/.local/share/ov/pkg/isaac* >/dev/null 2>&1; then echo "tool.isaac-sim=ov"; fi
echo "probe=ok"
`;

// 1분마다 도는 실시간 지표. 1~2초 안에 끝나는 명령만 쓴다.
const METRICS_SCRIPT = `
k=$(uname -s)
if [ "$k" = Darwin ]; then
  top -l 2 -n 0 -s 1 2>/dev/null | awk -F'[:,%]' '/CPU usage/{u=$2+$4} END{if(u!="")print "cpu="u}'
  sysctl -n vm.loadavg | awk '{print "load1="$2; print "load5="$3; print "load15="$4}'
  memory_pressure -Q 2>/dev/null | awk -F': ' '/free percentage/{gsub("%","",$2); print "mem="100-$2; print "memFree="$2}'
  echo "cores=$(sysctl -n hw.ncpu)"; echo "memTotalBytes=$(sysctl -n hw.memsize)"
  echo "swap=$(sysctl -n vm.swapusage 2>/dev/null)"
else
  a=$(awk '/^cpu /{print $2+$3+$4+$6+$7+$8, $2+$3+$4+$5+$6+$7+$8}' /proc/stat); sleep 1
  b=$(awk '/^cpu /{print $2+$3+$4+$6+$7+$8, $2+$3+$4+$5+$6+$7+$8}' /proc/stat)
  echo "$a $b" | awk '{d=$4-$2; if(d>0) printf "cpu=%.1f\\n", ($3-$1)*100/d}'
  awk '{print "load1="$1; print "load5="$2; print "load15="$3}' /proc/loadavg
  awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} END{if(t>0) printf "mem=%.1f\\nmemFree=%d\\nmemTotalBytes=%d\\n", (t-a)*100/t, a*100/t, t*1024}' /proc/meminfo
  echo "cores=$(nproc 2>/dev/null)"
  awk '/SwapTotal/{t=$2} /SwapFree/{f=$2} END{printf "swap=total = %.2fM  used = %.2fM  free = %.2fM\\n", t/1024, (t-f)/1024, f/1024}' /proc/meminfo
  command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>/dev/null | sed 's/ //g; s/^/gpu=/'
fi
df -Pk "$HOME" 2>/dev/null | awk 'NR==2{gsub("%","",$5); print "disk="$5}'
echo "jobs=$(ps -axo command 2>/dev/null | grep -c '[a]w-job:')"
echo "metrics=ok"
echo "@@ps"
ps -axo pid=,ppid=,pcpu=,rss=,etime=,command= 2>/dev/null
`;

function splitPs(text) {
  const s = String(text || "").replace(/\r\n/g, "\n");
  const i = s.indexOf("\n@@ps\n");
  return i < 0 ? [s, ""] : [s.slice(0, i), s.slice(i + 6)];
}

function parseMetrics(text, at) {
  const kv = {};
  const gpus = [];
  for (const line of splitPs(text)[0].split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k === "gpu") {
      const [util, used, total] = v.split(",").map(Number);
      if ([util, used, total].every(Number.isFinite)) gpus.push({ util, memUsedMB: used, memTotalMB: total });
    } else kv[k] = v;
  }
  if (kv.metrics !== "ok") return null;
  const num = (x) => { const n = Number(x); return Number.isFinite(n) ? Math.round(n * 10) / 10 : null; };
  const pct = (x) => { const n = num(x); return n == null ? null : Math.max(0, Math.min(100, n)); };
  return { at, cpu: pct(kv.cpu), load1: num(kv.load1), load5: num(kv.load5), load15: num(kv.load15), mem: pct(kv.mem), disk: pct(kv.disk), jobs: num(kv.jobs) || 0, gpus,
    cores: num(kv.cores) || 0, memFreePct: kv.memFree === undefined ? null : num(kv.memFree), memTotal: num(kv.memTotalBytes), swap: monitorLib.parseSwap(kv.swap) };
}

// 이 맥 부하 패널(/api/monitor/load)과 같은 모양으로 기기 부하를 만든다.
// 수집에 쓴 셸(sh -s)과 그 자식은 기타에서도 뺀다.
function buildLoad(text, m) {
  const procs = monitorLib.parsePs(splitPs(text)[1]);
  const shells = new Set(procs.filter((p) => /^sh -s$/.test(p.cmd.trim()) || p.cmd.includes(RS.PS_MARK)).map((p) => p.pid));
  const mine = procs.filter((p) => !shells.has(p.pid) && !shells.has(p.ppid));
  const { jobs, rest } = groupRemoteJobs(mine);
  const local = monitorLib.groupProcesses(rest);
  const groups = [...jobs, ...local.groups].sort((a, b) => (b.cpu - a.cpu) || (b.rss - a.rss));
  const ap = groups.reduce((a, g) => ({ cpu: a.cpu + g.cpu, rss: a.rss + g.rss, count: a.count + g.count }), { cpu: 0, rss: 0, count: 0 });
  const cores = m.cores || 1;
  // 「기타」 CPU 는 기기 전체 사용률에서 오토파일럿 몫을 뺀 값 — 프로세스별 합은 짧게 뜬 프로세스 · 커널 시간을 놓친다.
  const other = m.cpu != null ? { ...local.other, cpu: Math.max(0, Math.round((m.cpu * cores - ap.cpu) * 10) / 10) } : local.other;
  const system = { cores, load1: m.load1 || 0, load5: m.load5 || 0, load15: m.load15 || 0, memFreePct: m.memFreePct, memTotal: m.memTotal, swap: m.swap || { total: null, used: null },
    ...monitorLib.loadLevel({ load1: m.load1 || 0, cores, memFreePct: m.memFreePct }) };
  return { t: m.at, system, autopilot: { ...ap, cpu: Math.round(ap.cpu * 10) / 10 }, other, groups };
}

// 배정에서 잠시 건너뛸 만큼 바쁜지. 최근 표본 하나로 판단한다.
function busyReason(live, { cpu = 90, mem = 90, disk = 95 } = {}) {
  if (!live || !live.ok) return null;
  const r = [];
  if (live.cpu != null && live.cpu >= cpu) r.push(`CPU ${live.cpu}%`);
  if (live.mem != null && live.mem >= mem) r.push(`메모리 ${live.mem}%`);
  if (live.disk != null && live.disk >= disk) r.push(`디스크 ${live.disk}%`);
  return r.length ? r.join(" · ") : null;
}

const OS_LABEL = { darwin: "mac", linux: "linux", windows: "windows" };

function parseProbe(text) {
  const kv = {};
  const gpus = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k === "gpu") { if (v) gpus.push(v); continue; }
    kv[k] = v;
  }
  if (kv.probe !== "ok") return null;
  const tools = {};
  for (const [k, v] of Object.entries(kv)) if (k.startsWith("tool.")) tools[k.slice(5)] = v;
  const osKey = String(kv.os || "").toLowerCase();
  const mem = Number(kv.memBytes);
  const disk = Number(kv.diskFreeBytes);
  return {
    os: OS_LABEL[osKey] || osKey || "unknown",
    osVersion: kv.osVersion || "",
    arch: kv.arch === "aarch64" ? "arm64" : kv.arch === "x86_64" ? "x64" : kv.arch || "",
    hostname: kv.hostname || "",
    cpus: Number(kv.cpus) || 0,
    memGB: Number.isFinite(mem) && mem > 0 ? Math.round(mem / 2 ** 30) : 0,
    diskFreeGB: Number.isFinite(disk) && disk > 0 ? Math.round(disk / 2 ** 30) : 0,
    gpus,
    tools,
  };
}

// 매칭에 쓰는 능력 목록: 자동(os · arch · gpu · tool:*) + 사람이 붙인 라벨.
function capabilities(device) {
  const s = device.specs || {};
  const caps = new Set();
  if (s.os) caps.add(`os=${s.os}`);
  if (s.arch) caps.add(`arch=${s.arch}`);
  if ((s.gpus || []).some((g) => !/apple|intel/i.test(g))) caps.add("gpu");
  for (const t of Object.keys(s.tools || {})) caps.add(`tool:${t}`);
  for (const l of device.labels || []) caps.add(l);
  return [...caps];
}

function sshArgs(device, knownHostsFile, extra = []) {
  const a = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=yes",
    "-o", "ControlMaster=auto", "-o", `ControlPath=${path.join(os.homedir(), ".ssh", "aw-%C")}`, "-o", "ControlPersist=180",
    "-o", `UserKnownHostsFile=${knownHostsFile}`, "-o", "ServerAliveInterval=15", "-p", String(device.port || 22)];
  if (device.keyPath) a.push("-i", path.resolve(device.keyPath.replace(/^~(?=\/)/, os.homedir())), "-o", "IdentitiesOnly=yes");
  return [...a, ...extra, `${device.user}@${device.host}`];
}

function hostPattern(device) {
  return (device.port || 22) === 22 ? device.host : `[${device.host}]:${device.port}`;
}

// ssh-keyscan 한 줄("host type base64") → SHA256 지문
function fingerprintOf(line) {
  const parts = String(line).trim().split(/\s+/);
  if (parts.length < 3) return null;
  const b64 = crypto.createHash("sha256").update(Buffer.from(parts[2], "base64")).digest("base64").replace(/=+$/, "");
  return { type: parts[1], fingerprint: `SHA256:${b64}` };
}

function knownHostKeys(file, pattern) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter((l) => l && !l.startsWith("#"))
      .filter((l) => l.split(/\s+/)[0].split(",").includes(pattern))
      .map((l) => fingerprintOf(l)).filter(Boolean);
  } catch { return []; }
}

const run = (bin, args, { input, timeout = 60000 } = {}) => new Promise((resolve) => {
  const child = execFile(bin, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || ""), killed: !!(err && err.killed) });
  });
  if (input != null) { child.stdin.end(input); }
});

function createDevices({ stateDir, exec = run, now = () => Date.now(), userKnownHosts = path.join(os.homedir(), ".ssh", "known_hosts") }) {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, "devices.json");
  const knownHosts = path.join(stateDir, "known_hosts");
  let list = [];
  try { list = JSON.parse(fs.readFileSync(file, "utf8")).devices || []; } catch { list = []; }
  const metricsDir = path.join(stateDir, "metrics");
  fs.mkdirSync(metricsDir, { recursive: true });
  const history = new Map();
  const live = new Map();
  const loads = new Map();
  let jobInfo = null;
  let afterTrust = null;
  const mfile = (id) => path.join(metricsDir, `${id}.json`);
  for (const d of list) { try { history.set(d.id, JSON.parse(fs.readFileSync(mfile(d.id), "utf8")).filter((p) => now() - p.at < METRICS_KEEP_MS)); } catch { history.set(d.id, []); } }
  let lastFlush = now();
  const flushMetrics = (force) => {
    if (!force && now() - lastFlush < 5 * 60 * 1000) return;
    lastFlush = now();
    for (const [id, pts] of history) { try { fs.writeFileSync(mfile(id), JSON.stringify(pts)); } catch {} }
  };
  const save = () => { const tmp = file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify({ devices: list }, null, 2)); fs.renameSync(tmp, file); };
  const find = (id) => list.find((d) => d.id === id);
  const pub = (d) => d && ({ ...d, capabilities: capabilities(d), live: live.get(d.id) || null, busy: busyReason(live.get(d.id)) });
  const err = (code, message) => Object.assign(new Error(message), { code });

  async function scanHostKeys(d) {
    const r = await exec("ssh-keyscan", ["-T", "5", "-p", String(d.port || 22), d.host], { timeout: 15000 });
    const lines = r.stdout.split("\n").filter((l) => l && !l.startsWith("#"));
    const keys = lines.map((l) => ({ line: l, ...fingerprintOf(l) })).filter((k) => k.fingerprint);
    if (!keys.length) throw err(502, `호스트 키를 받지 못했습니다(${d.host}:${d.port}) — SSH(원격 로그인)가 켜져 있는지 확인하세요`);
    const known = knownHostKeys(userKnownHosts, hostPattern(d)).map((k) => k.fingerprint);
    return keys.map((k) => ({ ...k, inUserKnownHosts: known.includes(k.fingerprint) }));
  }

  async function add(body) {
    const { device, errors } = normalizeInput(body);
    if (errors.length) throw err(400, errors.join(" · "));
    if (list.some((d) => d.host === device.host && d.port === device.port && d.user === device.user)) throw err(409, "같은 host · user · port 기기가 이미 있습니다");
    const keys = await scanHostKeys(device);
    const d = { id: `d-${crypto.randomBytes(4).toString("hex")}`, ...device, status: "host-key-pending", createdAt: now(),
      pendingHostKeys: keys.map(({ line, type, fingerprint, inUserKnownHosts }) => ({ line, type, fingerprint, inUserKnownHosts })) };
    list.push(d); save();
    return pub(d);
  }

  // 화면에서 사람이 지문을 보고 확인한 뒤에만 known_hosts 에 넣는다.
  async function trust(id, fingerprint) {
    const d = find(id);
    if (!d) throw err(404, "기기를 찾을 수 없습니다");
    const keys = d.pendingHostKeys || [];
    if (!keys.length) throw err(409, "확인할 호스트 키가 없습니다");
    if (!keys.some((k) => k.fingerprint === fingerprint)) throw err(400, "지문이 받은 호스트 키와 다릅니다");
    await exec("ssh-keygen", ["-R", hostPattern(d), "-f", knownHosts], { timeout: 10000 });
    fs.appendFileSync(knownHosts, keys.map((k) => k.line).join("\n") + "\n", { mode: 0o600 });
    d.hostKeys = keys.map(({ type, fingerprint: f }) => ({ type, fingerprint: f }));
    delete d.pendingHostKeys;
    d.status = "trusted"; d.trustedAt = now(); save();
    const out = await probe(id);
    if (out && out.status === "online" && afterTrust) { try { afterTrust(id); } catch {} }
    return out;
  }

  async function probe(id) {
    const d = find(id);
    if (!d) throw err(404, "기기를 찾을 수 없습니다");
    if (!d.hostKeys) throw err(409, "호스트 키를 먼저 확인해야 합니다");
    if (!d.platform) {
      const det = await RS.detectPlatform(exec, sshArgs(d, knownHosts, ["-T"]));
      if (det.platform) { d.platform = det.platform; save(); }
    }
    const win = RS.isWindows(d);
    const r = await exec("ssh", sshArgs(d, knownHosts, ["-T"]).concat(RS.shellArgs(d)), { input: win ? RS.PROBE_PS1 : PROBE_SCRIPT, timeout: 90000 });
    d.lastProbeAt = now();
    const specs = r.code === 0 ? parseProbe(r.stdout) : null;
    if (specs) { d.specs = specs; d.status = "online"; d.lastError = ""; d.lastOkAt = d.lastProbeAt; if (!d.platform) d.platform = specs.os; }
    else {
      const msg = (r.stderr || r.stdout || "").trim().split("\n").slice(-3).join(" / ");
      d.status = /Host key verification failed|REMOTE HOST IDENTIFICATION/i.test(msg) ? "host-key-changed"
        : /Permission denied/i.test(msg) ? "auth-failed" : "offline";
      d.lastError = msg.slice(0, 400) || `종료 코드 ${r.code}`;
    }
    save();
    return pub(d);
  }

  function update(id, body) {
    const d = find(id);
    if (!d) throw err(404, "기기를 찾을 수 없습니다");
    const allowed = {};
    for (const k of ["name", "labels", "enabled", "workDir", "maxJobs", "agentMode", "acceptPolicy", "excludeProjects"]) if (body[k] !== undefined) allowed[k] = body[k];
    const { device, errors } = normalizeInput(allowed, d);
    if (errors.length) throw err(400, errors.join(" · "));
    Object.assign(d, device); save();
    return pub(d);
  }

  async function remove(id) {
    const i = list.findIndex((d) => d.id === id);
    if (i < 0) throw err(404, "기기를 찾을 수 없습니다");
    const [d] = list.splice(i, 1); save();
    history.delete(id); live.delete(id); loads.delete(id);
    try { fs.unlinkSync(mfile(id)); } catch {}
    if (!list.some((x) => hostPattern(x) === hostPattern(d))) await exec("ssh-keygen", ["-R", hostPattern(d), "-f", knownHosts], { timeout: 10000 });
    return { ok: true, id };
  }

  async function sample(id) {
    const d = find(id);
    if (!d || !d.hostKeys) return null;
    const at = now();
    const once = () => exec("ssh", sshArgs(d, knownHosts, ["-T"]).concat(RS.shellArgs(d)), { input: RS.isWindows(d) ? RS.METRICS_PS1 : METRICS_SCRIPT, timeout: RS.isWindows(d) ? 40000 : 20000 });
    let r = await once();
    let m = r.code === 0 ? parseMetrics(r.stdout, at) : null;
    // SSH 다중화 연결이 바뀌는 순간 등에 빈 출력이 한 번씩 온다 — 곧바로 한 번 더 받아 본다.
    if (!m) { r = await once(); m = r.code === 0 ? parseMetrics(r.stdout, at) : null; }
    if (m) {
      const ld = buildLoad(r.stdout, m);
      loads.set(id, ld);
      const { swap, memTotal, ...rest } = m;
      live.set(id, { ...rest, ok: true, level: ld.system.level, apJobs: ld.groups.length });
      const pts = (history.get(id) || []).filter((p) => at - p.at < METRICS_KEEP_MS);
      pts.push({ ...rest, t: at, apCpu: ld.autopilot.cpu, otherCpu: ld.other.cpu, apRss: ld.autopilot.rss, otherRss: ld.other.rss }); history.set(id, pts);
      if (d.status !== "online" && d.specs) { d.status = "online"; d.lastError = ""; save(); }
    } else {
      const msg = (r.stderr || r.stdout || "").trim().split("\n").slice(-2).join(" / ").slice(0, 300);
      const fails = ((live.get(id) || {}).fails || 0) + 1;
      live.set(id, { ...(live.get(id) || {}), at, ok: false, fails, error: msg || (r.code === 0 ? "지표 출력이 비어 있음" : `종료 코드 ${r.code}`) });
      // 두 번 연속(재시도 포함 네 번) 실패해야 「연결 안 됨」 — 순간적인 실패로 상태가 깜빡이지 않게.
      if (d.status === "online" && fails >= 2) { d.status = "offline"; d.lastError = msg; save(); }
    }
    flushMetrics(false);
    return live.get(id);
  }

  // 오토파일럿 작업이 돌고 있는 기기는 15초, 쉬는 기기는 1분 간격.
  const inflight = new Set();
  async function sampleAll({ dueOnly = false } = {}) {
    const t = now();
    const targets = list.filter((d) => d.enabled && d.hostKeys && d.status !== "host-key-changed" && !inflight.has(d.id))
      .filter((d) => {
        if (!dueOnly) return true;
        const l = live.get(d.id);
        const gap = l && l.ok && l.apJobs ? METRICS_BUSY_INTERVAL_MS : METRICS_INTERVAL_MS;
        return !l || t - l.at >= gap - 2000;
      });
    return Promise.all(targets.map(async (d) => {
      inflight.add(d.id);
      try { return await sample(d.id); } catch (e) { return { id: d.id, error: e.message }; } finally { inflight.delete(d.id); }
    }));
  }

  function load(id, { windowMs = 60 * 60 * 1000 } = {}) {
    if (!find(id)) return null;
    const last = loads.get(id);
    const since = now() - windowMs;
    const hist = (history.get(id) || []).filter((p) => p.t && p.at >= since)
      .map(({ t, load1, apCpu, otherCpu, apRss, otherRss, memFreePct }) => ({ t, load1, apCpu, otherCpu, apRss, otherRss, memFreePct }));
    const groups = last && last.groups ? last.groups.map((g) => {
      const j = g.jobId && jobInfo ? jobInfo(g.jobId) : null;
      return j ? { ...g, phases: j.phase ? [j.phase] : g.phases, cmd: j.cmd, startedAt: j.startedAt } : g;
    }) : undefined;
    return { ...(last || {}), ...(groups ? { groups } : {}), history: hist, live: live.get(id) || null };
  }

  function metrics(id, { hours = 1 } = {}) {
    if (!find(id)) return null;
    const since = now() - Math.max(0.1, Math.min(24, Number(hours) || 1)) * 3600 * 1000;
    return (history.get(id) || []).filter((p) => p.at >= since);
  }

  async function probeAll() {
    const out = [];
    for (const d of list) if (d.enabled && d.hostKeys) { try { out.push(await probe(d.id)); } catch (e) { out.push({ id: d.id, error: e.message }); } }
    return out;
  }

  // 수락 정책을 기기 ~/<workDir>/accept.json 에 두고, 지금 상태로 새 작업을 받을지 기기에게 묻는다.
  async function acceptCheck(id) {
    const d = find(id);
    if (!d || !d.hostKeys) return { accept: false, reason: "연결 정보 없음" };
    const pol = ACCEPT.normalizePolicy(d.acceptPolicy || {}, ACCEPT.DEFAULT_POLICY);
    const json = JSON.stringify(pol);
    const win = RS.isWindows(d);
    const wd = d.workDir || DEFAULT_WORKDIR;
    const script = win
      ? `New-Item -ItemType Directory -Force -Path (Join-Path $env:USERPROFILE '${wd.replace(/\//g, "\\")}') | Out-Null\nSet-Content -Encoding UTF8 -Path (Join-Path $env:USERPROFILE '${wd.replace(/\//g, "\\")}\\accept.json') -Value '${json.replace(/'/g, "''")}'\n${ACCEPT.windowsScript(wd)}`
      : `mkdir -p "$HOME/${wd}" && printf '%s\\n' '${json.replace(/'/g, "'\\''")}' > "$HOME/${wd}/accept.json"\n${ACCEPT.posixScript(wd)}`;
    const at = now();
    let r;
    try { r = await exec("ssh", sshArgs(d, knownHosts, ["-T"]).concat(RS.shellArgs(d)), { input: script, timeout: win ? 40000 : 20000 }); } catch (e) { r = { code: 1, stdout: "", stderr: e.message }; }
    const dec = (r && ACCEPT.parseDecision(r.stdout)) || { accept: false, reason: `판단 실패 — ${((r && (r.stderr || r.stdout)) || "").trim().split("\n").slice(-1)[0].slice(0, 200) || "응답 없음"}`, state: {} };
    d.lastAccept = { at, accept: dec.accept, reason: dec.reason, state: dec.state };
    save();
    return d.lastAccept;
  }

  return { acceptCheck, list: () => list.map(pub), get: (id) => pub(find(id)), raw: (id) => find(id) || null, setJobInfo: (fn) => { jobInfo = fn; }, setAfterTrust: (fn) => { afterTrust = fn; }, capsOf: (id) => { const d = find(id); return d ? capabilities(d) : []; }, add, trust, probe, update, remove, probeAll, sample, sampleAll, metrics, load, flushMetrics: () => flushMetrics(true), knownHostsFile: knownHosts, sshArgs: (d, extra) => sshArgs(d, knownHosts, extra) };
}

function mountDevices(app, { devices, publicDir }) {
  const send = (res, e) => res.status((e && e.code >= 400 && e.code < 600 && e.code) || 500).json({ ok: false, message: String((e && e.message) || e) });
  app.get("/devices", (req, res) => res.sendFile(path.join(publicDir, "devices.html")));
  app.get("/api/devices", (req, res) => res.json({ ok: true, devices: devices.list() }));
  app.post("/api/devices", async (req, res) => { try { res.json({ ok: true, device: await devices.add(req.body || {}) }); } catch (e) { send(res, e); } });
  app.post("/api/devices/:id/trust", async (req, res) => { try { res.json({ ok: true, device: await devices.trust(req.params.id, String((req.body || {}).fingerprint || "")) }); } catch (e) { send(res, e); } });
  app.get("/api/devices/:id/metrics", (req, res) => {
    const pts = devices.metrics(req.params.id, { hours: req.query.hours });
    if (!pts) return res.status(404).json({ ok: false, message: "기기를 찾을 수 없습니다" });
    res.json({ ok: true, points: pts });
  });
  app.get("/api/devices/:id/load", (req, res) => {
    const ld = devices.load(req.params.id);
    if (!ld) return res.status(404).json({ ok: false, message: "기기를 찾을 수 없습니다" });
    res.json({ ok: true, intervalMs: METRICS_INTERVAL_MS, busyIntervalMs: METRICS_BUSY_INTERVAL_MS, windowMs: 60 * 60 * 1000, thresholds: monitorLib.DEFAULT_THRESHOLDS, ...ld });
  });
  app.post("/api/devices/:id/probe", async (req, res) => { try { res.json({ ok: true, device: await devices.probe(req.params.id) }); } catch (e) { send(res, e); } });
  app.patch("/api/devices/:id", (req, res) => { try { res.json({ ok: true, device: devices.update(req.params.id, req.body || {}) }); } catch (e) { send(res, e); } });
  app.delete("/api/devices/:id", async (req, res) => { try { res.json(await devices.remove(req.params.id)); } catch (e) { send(res, e); } });
}

module.exports = { createDevices, mountDevices, parseProbe, parseMetrics, buildLoad, METRICS_BUSY_INTERVAL_MS, busyReason, capabilities, sshArgs, isPrivateHost, normalizeInput, fingerprintOf, PROBE_SCRIPT, METRICS_SCRIPT, PROBE_INTERVAL_MS, METRICS_INTERVAL_MS, METRICS_KEEP_MS, DEFAULT_WORKDIR };
