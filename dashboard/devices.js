// 실행 장비(사내 기기) 목록 — SSH 키로 접속해 사양을 모으고, 이후 remote-run 이 그 기기에서 빌드·테스트를 돌린다.
// 기기에는 로그인·토큰을 두지 않는다. 비밀번호 인증은 쓰지 않는다(BatchMode).
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const PROBE_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_WORKDIR = "autopilot-worker";
const TOOLS = ["node", "npm", "git", "gh", "go", "java", "python3", "docker", "dotnet", "cargo", "claude"];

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
  if (body.maxJobs !== undefined) d.maxJobs = Math.max(1, Math.min(8, parseInt(body.maxJobs, 10) || 1));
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
  case "$t" in go) v=$(go version 2>&1) ;; java) v=$(java -version 2>&1) ;; *) v=$("$t" --version 2>&1) ;; esac || continue
  echo "tool.$t=$(printf '%s' "$v" | head -1)"
done
if [ -d "$HOME/isaacsim" ]; then echo "tool.isaac-sim=$HOME/isaacsim"; elif [ -d /isaac-sim ]; then echo "tool.isaac-sim=/isaac-sim"; elif ls -d "$HOME"/.local/share/ov/pkg/isaac* >/dev/null 2>&1; then echo "tool.isaac-sim=ov"; fi
echo "probe=ok"
`;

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
  const save = () => { const tmp = file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify({ devices: list }, null, 2)); fs.renameSync(tmp, file); };
  const find = (id) => list.find((d) => d.id === id);
  const pub = (d) => d && ({ ...d, capabilities: capabilities(d) });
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
    return probe(id);
  }

  async function probe(id) {
    const d = find(id);
    if (!d) throw err(404, "기기를 찾을 수 없습니다");
    if (!d.hostKeys) throw err(409, "호스트 키를 먼저 확인해야 합니다");
    const r = await exec("ssh", sshArgs(d, knownHosts, ["-T"]).concat(["sh", "-s"]), { input: PROBE_SCRIPT, timeout: 60000 });
    d.lastProbeAt = now();
    const specs = r.code === 0 ? parseProbe(r.stdout) : null;
    if (specs) { d.specs = specs; d.status = "online"; d.lastError = ""; d.lastOkAt = d.lastProbeAt; }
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
    for (const k of ["name", "labels", "enabled", "workDir", "maxJobs"]) if (body[k] !== undefined) allowed[k] = body[k];
    const { device, errors } = normalizeInput(allowed, d);
    if (errors.length) throw err(400, errors.join(" · "));
    Object.assign(d, device); save();
    return pub(d);
  }

  async function remove(id) {
    const i = list.findIndex((d) => d.id === id);
    if (i < 0) throw err(404, "기기를 찾을 수 없습니다");
    const [d] = list.splice(i, 1); save();
    if (!list.some((x) => hostPattern(x) === hostPattern(d))) await exec("ssh-keygen", ["-R", hostPattern(d), "-f", knownHosts], { timeout: 10000 });
    return { ok: true, id };
  }

  async function probeAll() {
    const out = [];
    for (const d of list) if (d.enabled && d.hostKeys) { try { out.push(await probe(d.id)); } catch (e) { out.push({ id: d.id, error: e.message }); } }
    return out;
  }

  return { list: () => list.map(pub), get: (id) => pub(find(id)), add, trust, probe, update, remove, probeAll, knownHostsFile: knownHosts, sshArgs: (d, extra) => sshArgs(d, knownHosts, extra) };
}

function mountDevices(app, { devices, publicDir }) {
  const send = (res, e) => res.status((e && e.code >= 400 && e.code < 600 && e.code) || 500).json({ ok: false, message: String((e && e.message) || e) });
  app.get("/devices", (req, res) => res.sendFile(path.join(publicDir, "devices.html")));
  app.get("/api/devices", (req, res) => res.json({ ok: true, devices: devices.list() }));
  app.post("/api/devices", async (req, res) => { try { res.json({ ok: true, device: await devices.add(req.body || {}) }); } catch (e) { send(res, e); } });
  app.post("/api/devices/:id/trust", async (req, res) => { try { res.json({ ok: true, device: await devices.trust(req.params.id, String((req.body || {}).fingerprint || "")) }); } catch (e) { send(res, e); } });
  app.post("/api/devices/:id/probe", async (req, res) => { try { res.json({ ok: true, device: await devices.probe(req.params.id) }); } catch (e) { send(res, e); } });
  app.patch("/api/devices/:id", (req, res) => { try { res.json({ ok: true, device: devices.update(req.params.id, req.body || {}) }); } catch (e) { send(res, e); } });
  app.delete("/api/devices/:id", async (req, res) => { try { res.json(await devices.remove(req.params.id)); } catch (e) { send(res, e); } });
}

module.exports = { createDevices, mountDevices, parseProbe, capabilities, sshArgs, isPrivateHost, normalizeInput, fingerprintOf, PROBE_SCRIPT, PROBE_INTERVAL_MS, DEFAULT_WORKDIR };
