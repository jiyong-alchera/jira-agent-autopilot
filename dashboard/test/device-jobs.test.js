const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const J = require("../device-jobs");
const monitorLib = require("../lib-monitor");

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// spawn 대역: 호출을 기록하고, handler(bin, args, input) 가 돌려준 { code, out, delayMs } 대로 끝난다.
function fakeSpawn(handler) {
  const calls = [];
  const spawn = (bin, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    let input = "";
    let finished = false;
    const finish = (code, signal) => { if (finished) return; finished = true; child.emit("close", code, signal || null); };
    child.kill = (sig) => finish(null, sig || "SIGTERM");
    child.stdin = { end: (s) => {
      input = s || "";
      const call = { bin, args, input };
      calls.push(call);
      const r = handler(bin, args, input) || { code: 0 };
      setTimeout(() => {
        if (r.out) child.stdout.emit("data", Buffer.from(r.out));
        if (r.delayMs == null) finish(r.code || 0);
        else setTimeout(() => finish(r.code || 0), r.delayMs);
      }, 1);
    } };
    return child;
  };
  return { spawn, calls };
}

function setup({ device = {}, handler } = {}) {
  const dir = tmp("dj-");
  const repos = path.join(dir, "repos");
  const src = path.join(repos, "kyb-client-EKYB-1");
  fs.mkdirSync(src, { recursive: true });
  const dev = { id: "d-1", name: "서브", host: "192.168.2.10", user: "u", port: 22, enabled: true, hostKeys: [{}], status: "online", maxJobs: 1, workDir: "autopilot-worker", ...device };
  const devices = { raw: (id) => (id === dev.id ? dev : null), sshArgs: (d, extra = []) => ["-o", "BatchMode=yes", ...extra, `${d.user}@${d.host}`] };
  const fk = fakeSpawn(handler || (() => ({ code: 0 })));
  const jobs = J.createDeviceJobs({ devices, stateDir: path.join(dir, "state"), srcRoot: repos, spawn: fk.spawn });
  return { dir, repos, src, dev, jobs, calls: fk.calls };
}

test("normalizeRunInput: 카드 키 · 이름 · 작업 폴더 범위", () => {
  const { repos, src } = setup();
  const ok = J.normalizeRunInput({ project: "kyb-client", key: "ekyb-1", cmd: "npm test", src, timeoutSec: 5 }, { srcRoot: repos });
  assert.deepStrictEqual(ok.errors, []);
  assert.strictEqual(ok.input.key, "EKYB-1");
  assert.strictEqual(ok.input.timeoutSec, 10);
  const bad = J.normalizeRunInput({ project: "../x", key: "nope", cmd: "", src: os.homedir() }, { srcRoot: repos });
  assert.strictEqual(bad.errors.length, 4);
  assert.ok(bad.errors.some((e) => e.includes("작업 폴더")));
});

test("runScript: 작업 폴더로 이동 · pid 기록 · aw-job 태그로 exec", () => {
  const s = J.runScript({ dir: "autopilot-worker/kyb/EKYB-1", cmd: "echo 'hi'", project: "kyb", key: "EKYB-1", jobId: "j-abc" });
  assert.match(s, /cd "\$HOME\/autopilot-worker\/kyb\/EKYB-1" \|\| exit 97/);
  assert.match(s, /echo \$\$ > \.aw-run\.pid/);
  assert.match(s, /exec \/bin\/bash -lc 'echo '\\''hi'\\''' aw-job:kyb\/EKYB-1\/j-abc/);
  assert.match(J.stopScript("autopilot-worker/kyb/EKYB-1"), /kill -TERM -- "-\$p"/);
});

test("rsyncArgs: 빠지는 폴더 · 원격 폴더 생성 · 끝 슬래시", () => {
  const a = J.rsyncArgs({ src: "/r/kyb-EKYB-1", device: { user: "u", host: "h" }, dir: "autopilot-worker/kyb/EKYB-1", sshCmd: "ssh -T" });
  assert.ok(a.includes("--delete"));
  assert.ok(a.includes("node_modules/") && a.includes(".git/"));
  assert.strictEqual(a[a.indexOf("--rsync-path") + 1], "mkdir -p autopilot-worker/kyb/EKYB-1 && rsync");
  assert.deepStrictEqual(a.slice(-2), ["/r/kyb-EKYB-1/", "u@h:autopilot-worker/kyb/EKYB-1/"]);
});

test("groupRemoteJobs: aw-job 태그 아래 프로세스를 작업으로 묶고 나머지는 남긴다", () => {
  const ps = [
    "  100     1   0.0  2000  01:00 sshd: u@notty",
    "  200   100   1.0  3000  00:42 /bin/bash -lc npm test aw-job:kyb-client/EKYB-1/j-0a1b",
    "  201   200  80.0 90000  00:40 node /x/jest.js",
    "  202   201  20.0 50000  00:30 node worker",
    "  300     1   5.0  4000  10:00 /usr/bin/other",
  ].join("\n");
  const { jobs, rest } = J.groupRemoteJobs(monitorLib.parsePs(ps));
  assert.strictEqual(jobs.length, 1);
  const g = jobs[0];
  assert.deepStrictEqual([g.key, g.project, g.jobId, g.count, g.cpu, g.elapsedSec], ["EKYB-1", "kyb-client", "j-0a1b", 3, 101, 42]);
  assert.strictEqual(g.top[0].label.includes("aw-job"), false);
  assert.deepStrictEqual(rest.map((p) => p.pid).sort(), [100, 300]);
});

test("run: 동기화 → 실행, @@awpid 는 빼고 출력, 종료 코드 · 기록 저장", async () => {
  const s = setup({ handler: (bin) => (bin === "rsync" ? { code: 0 } : { code: 3, out: "@@awpid 4242\nbuild ok\n" }) });
  let out = "";
  const job = await s.jobs.run("d-1", { project: "kyb-client", key: "EKYB-1", cmd: "npm test", src: s.src }, { write: (x) => { out += x; } });
  assert.deepStrictEqual([job.status, job.exitCode, job.remotePid, job.dir], ["failed", 3, 4242, "autopilot-worker/kyb-client/EKYB-1"]);
  assert.match(out, /build ok/);
  assert.doesNotMatch(out, /@@awpid/);
  assert.deepStrictEqual(s.calls.map((c) => c.bin), ["rsync", "ssh"]);
  assert.match(s.calls[1].input, /aw-job:kyb-client\/EKYB-1\/j-/);
  const saved = JSON.parse(fs.readFileSync(path.join(s.dir, "state", "jobs.json"), "utf8")).jobs;
  assert.strictEqual(saved[0].status, "failed");
});

test("run: 동기화 실패는 실행하지 않고 98", async () => {
  const s = setup({ handler: (bin) => (bin === "rsync" ? { code: 12, out: "connection refused\n" } : { code: 0 }) });
  const job = await s.jobs.run("d-1", { project: "kyb-client", key: "EKYB-1", cmd: "npm test", src: s.src });
  assert.deepStrictEqual([job.status, job.exitCode], ["failed", 98]);
  assert.deepStrictEqual(s.calls.map((c) => c.bin), ["rsync"]);
});

test("run: 꺼진 기기 · 연결 안 됨 · 동시 실행 상한은 거절", async () => {
  await assert.rejects(setup({ device: { enabled: false } }).jobs.run("d-1", {}), (e) => e.code === 409);
  await assert.rejects(setup({ device: { status: "offline" } }).jobs.run("d-1", {}), (e) => e.code === 409);
  const s = setup({ handler: (bin) => (bin === "ssh" ? { code: 0, out: "@@awpid 1\n", delayMs: 200 } : { code: 0 }) });
  const first = s.jobs.run("d-1", { project: "kyb-client", key: "EKYB-1", cmd: "sleep", src: s.src, sync: false });
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(s.jobs.run("d-1", { project: "kyb-client", key: "EKYB-1", cmd: "x", src: s.src }), (e) => e.code === 409);
  assert.strictEqual((await first).status, "done");
});

test("run: 호출 쪽 연결이 끊기면 기기 작업을 멈추고 stopped 로 끝난다", async () => {
  const s = setup({ handler: (bin, args, input) => (input.includes("kill -TERM") ? { code: 0 } : { code: 0, out: "@@awpid 7\n", delayMs: 300 }) });
  const ac = new AbortController();
  const p = s.jobs.run("d-1", { project: "kyb-client", key: "EKYB-1", cmd: "sleep 999", src: s.src, sync: false }, { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 30));
  ac.abort();
  const job = await p;
  assert.ok(s.calls.some((c) => c.input.includes("kill -TERM")));
  assert.deepStrictEqual([job.status, job.exitCode], ["stopped", 130]);
});

test("stop: 실행 중 작업에 정지 스크립트를 보낸다 · 없는 작업은 404", async () => {
  const s = setup({ handler: (bin, args, input) => (input.includes("kill -TERM") ? { code: 0 } : { code: 0, out: "@@awpid 9\n", delayMs: 300 }) });
  const p = s.jobs.run("d-1", { project: "kyb-client", key: "EKYB-1", cmd: "sleep", src: s.src, sync: false });
  await new Promise((r) => setTimeout(r, 20));
  const [running] = s.jobs.active("d-1");
  await s.jobs.stop("d-1", running.id);
  assert.ok(s.calls.some((c) => c.input.includes(".aw-run.pid") && c.input.includes("kill -KILL")));
  await assert.rejects(s.jobs.stop("d-1", "j-none"), (e) => e.code === 404);
  await p;
});

test("재시작 때 실행 중이던 기록은 lost 로 바뀐다", () => {
  const dir = tmp("dj-");
  fs.mkdirSync(path.join(dir, "state"));
  fs.writeFileSync(path.join(dir, "state", "jobs.json"), JSON.stringify({ jobs: [{ id: "j-1", device: "d-1", status: "running" }] }));
  const jobs = J.createDeviceJobs({ devices: { raw: () => null, sshArgs: () => [] }, stateDir: path.join(dir, "state"), srcRoot: dir });
  assert.strictEqual(jobs.find("j-1").status, "lost");
});

test("isLoopback: 이 맥 안에서 온 요청만", () => {
  for (const a of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) assert.strictEqual(J.isLoopback(a), true, a);
  for (const a of ["192.168.2.10", "::ffff:192.168.2.10", "", undefined]) assert.strictEqual(J.isLoopback(a), false, String(a));
});

// 동기화 제외 — 폴더 이름으로 빼면 추적 중인 소스(frontend/design/build · electron/build)까지 빠졌다(AML-835).
test("anchorIgnored: git 무시 목록을 맨 앞 / 로 고정하고 node_modules · .git 은 고정 규칙에 맡긴다", () => {
  assert.deepStrictEqual(J.anchorIgnored("target/\0frontend/node_modules/\0dist/app.exe\0.git/\0"), ["/target/", "/dist/app.exe"]);
  assert.deepStrictEqual(J.anchorIgnored(""), []);
});

test("syncExcludes: git 이면 무시 목록만, 아니면 맨 위 산출물만 · keepGit 은 .git 을 옮긴다", () => {
  const ok = () => ({ status: 0, stdout: "target/\0electron/out/\0" });
  const ex = J.syncExcludes("/r", { run: ok });
  assert.deepStrictEqual(ex, [".git/", "node_modules/", ".aw-run.pid", "/target/", "/electron/out/"]);
  assert.ok(!ex.includes("build/"), "이름만으로 build/ 를 빼지 않는다");
  const noGit = J.syncExcludes("/r", { run: () => ({ status: 128, stdout: "" }) });
  assert.ok(noGit.includes("/build/") && !noGit.includes("build/"));
  assert.ok(!J.syncExcludes("/r", { keepGit: true, run: ok }).includes(".git/"));
  assert.deepStrictEqual(J.syncExcludes("/r", { ignored: ["/x/"] }), [".git/", "node_modules/", ".aw-run.pid", "/x/"]);
});

test("rsyncArgs: 넘긴 제외 목록을 그대로 쓴다", () => {
  const a = J.rsyncArgs({ src: "/r/a", device: { user: "u", host: "h" }, dir: "w/a", sshCmd: "ssh", excludes: [".git/", "/target/"] });
  assert.deepStrictEqual(a.filter((x, i) => a[i - 1] === "--exclude"), [".git/", "/target/"]);
});

test("gitSyncFiles: 추적 + 새 파일, 지워진 추적 파일은 뺀다 · git 이 아니면 null", () => {
  const run = () => ({ status: 0, stdout: "frontend/design/build/build.mjs\0gone.txt\0new.txt\0new.txt\0" });
  const files = J.gitSyncFiles("/r", run, (p) => !p.endsWith("gone.txt"));
  assert.deepStrictEqual(files, ["frontend/design/build/build.mjs", "new.txt"]);
  assert.strictEqual(J.gitSyncFiles("/r", () => ({ status: 128 })), null);
});

test("syncExcludes: 실제 git 저장소에서 추적 중인 build 폴더는 빠지지 않는다", () => {
  const { execFileSync } = require("child_process");
  const os = require("os"); const fs = require("fs"); const path = require("path");
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sync-"));
  const w = (p, t) => { fs.mkdirSync(path.dirname(path.join(d, p)), { recursive: true }); fs.writeFileSync(path.join(d, p), t); };
  w(".gitignore", "build/\ntarget/\n!frontend/design/build/\n");
  w("frontend/design/build/build.mjs", "x"); w("electron/build/installer.nsh", "x");
  execFileSync("git", ["init", "-q", d]); execFileSync("git", ["-C", d, "add", "-f", "."]);
  w("build/out.bin", "x"); w("target/app.jar", "x"); w("electron/build/tmp.log", "x");
  const ex = J.syncExcludes(d);
  assert.ok(ex.includes("/build/") && ex.includes("/target/") && ex.includes("/electron/build/tmp.log"), ex.join(" "));
  assert.ok(!ex.some((x) => /design\/build|^\/electron\/build\/?$/.test(x)), ex.join(" "));
  const files = J.gitSyncFiles(d);
  assert.ok(files.includes("frontend/design/build/build.mjs") && files.includes("electron/build/installer.nsh"));
  assert.ok(!files.includes("target/app.jar"));
});

test("groupRemoteJobs: 기기에서 도는 에이전트(aw-job:agent/…)는 에이전트 묶음으로 표시한다", () => {
  const ps = [
    "  PID  PPID  %CPU   RSS     ELAPSED COMMAND",
    "  100     1   5.0  2048       02:00 claude aw-job:agent/AML-859/j-abc123 -p --output-format stream-json",
    "  101   100  80.0  4096       00:30 /opt/homebrew/bin/java -Xmx3g -jar x.jar",
    "  200     1   1.0  1024       10:00 /usr/sbin/other",
  ].join("\n");
  const { jobs, rest } = J.groupRemoteJobs(monitorLib.parsePs(ps));
  assert.strictEqual(jobs.length, 1);
  assert.strictEqual(jobs[0].key, "AML-859");
  assert.strictEqual(jobs[0].agent, true);
  assert.deepStrictEqual(jobs[0].phases, ["agent"]);
  assert.strictEqual(jobs[0].count, 2);
  assert.strictEqual(rest.length, 1);
});
