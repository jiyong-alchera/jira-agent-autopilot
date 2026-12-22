const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const D = require("../devices");

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const KEY_LINE = "192.168.2.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHk6b1x9c0Zl0c9cJ7m8vQe0bX1pYp3kq2u2m6v1q0aZ";

const MAC_PROBE = `os=Darwin
arch=arm64
hostname=mb.local
osVersion=26.6.1
cpus=8
memBytes=17179869184
gpu=Apple M1 Pro
diskFreeBytes=322204233728
tool.node=v20.11.1
tool.git=git version 2.32.1
probe=ok`;

function fakeExec(handlers) {
  const calls = [];
  const fn = async (bin, args, opts = {}) => {
    calls.push({ bin, args, input: opts.input });
    const h = handlers[bin];
    return typeof h === "function" ? h(args, opts) : h || { code: 0, stdout: "", stderr: "" };
  };
  fn.calls = calls;
  return fn;
}

test("isPrivateHost: 사내망 주소만", () => {
  for (const h of ["192.168.2.10", "10.0.0.5", "172.16.1.1", "172.31.255.1", "mb.local"]) assert.ok(D.isPrivateHost(h), h);
  for (const h of ["8.8.8.8", "172.32.0.1", "example.com", "-oProxyCommand=x", "192.168.1.300", ""]) assert.ok(!D.isPrivateHost(h), h);
});

test("normalizeInput: 계정·작업 폴더·라벨 검증", () => {
  assert.deepStrictEqual(D.normalizeInput({ host: "192.168.2.10", user: "dev" }).errors, []);
  const { device } = D.normalizeInput({ host: "192.168.2.10", user: "dev", labels: "a6000, qa-device a6000" });
  assert.deepStrictEqual(device.labels, ["a6000", "qa-device"]);
  assert.strictEqual(device.port, 22);
  assert.strictEqual(device.workDir, D.DEFAULT_WORKDIR);
  assert.ok(D.normalizeInput({ host: "192.168.2.10", user: "-oX" }).errors.length);
  assert.ok(D.normalizeInput({ host: "192.168.2.10", user: "dev", workDir: "../etc" }).errors.length);
  assert.ok(D.normalizeInput({ host: "192.168.2.10", user: "dev", workDir: "/tmp/x" }).errors.length);
  assert.ok(D.normalizeInput({ host: "192.168.2.10", user: "dev", keyPath: "/etc/passwd" }).errors.length);
});

test("parseProbe: macOS 출력 → 사양", () => {
  const s = D.parseProbe(MAC_PROBE);
  assert.strictEqual(s.os, "mac");
  assert.strictEqual(s.arch, "arm64");
  assert.strictEqual(s.memGB, 16);
  assert.strictEqual(s.diskFreeGB, 300);
  assert.deepStrictEqual(s.gpus, ["Apple M1 Pro"]);
  assert.strictEqual(s.tools.node, "v20.11.1");
  assert.strictEqual(D.parseProbe("os=Darwin\n"), null, "probe=ok 가 없으면 실패로 본다");
});

test("parseProbe + capabilities: Linux GPU 기기", () => {
  const s = D.parseProbe("os=Linux\narch=x86_64\ncpus=32\nmemBytes=68719476736\ngpu=NVIDIA RTX A6000, 49140 MiB\ntool.docker=Docker version 27\ntool.isaac-sim=/isaac-sim\nprobe=ok");
  assert.strictEqual(s.os, "linux");
  assert.strictEqual(s.arch, "x64");
  const caps = D.capabilities({ specs: s, labels: ["a6000"] });
  for (const c of ["os=linux", "arch=x64", "gpu", "tool:docker", "tool:isaac-sim", "a6000"]) assert.ok(caps.includes(c), c);
  assert.ok(!D.capabilities({ specs: D.parseProbe(MAC_PROBE) }).includes("gpu"), "Apple 내장 GPU 는 gpu 능력으로 치지 않는다");
});

test("sshArgs: 비밀번호 없이, 전용 known_hosts 로만", () => {
  const a = D.sshArgs({ host: "192.168.2.10", user: "dev", port: 2222 }, "/x/known_hosts", ["-T"]);
  assert.ok(a.includes("BatchMode=yes"));
  assert.ok(a.includes("StrictHostKeyChecking=yes"));
  assert.ok(a.includes("UserKnownHostsFile=/x/known_hosts"));
  assert.strictEqual(a[a.length - 1], "dev@192.168.2.10");
  assert.strictEqual(a[a.indexOf("-p") + 1], "2222");
});

test("등록 → 지문 확인 → 사양 수집 흐름", async () => {
  const dir = tmp("dev-");
  const userKH = path.join(dir, "user_known_hosts");
  fs.writeFileSync(userKH, KEY_LINE + "\n");
  const exec = fakeExec({
    "ssh-keyscan": { code: 0, stdout: KEY_LINE + "\n", stderr: "" },
    "ssh-keygen": { code: 0, stdout: "", stderr: "" },
    ssh: { code: 0, stdout: MAC_PROBE, stderr: "" },
  });
  const devs = D.createDevices({ stateDir: dir, exec, userKnownHosts: userKH });
  const d = await devs.add({ host: "192.168.2.10", user: "dev", labels: "qa" });
  assert.strictEqual(d.status, "host-key-pending");
  assert.strictEqual(d.pendingHostKeys.length, 1);
  assert.ok(d.pendingHostKeys[0].inUserKnownHosts, "이 맥 known_hosts 와 일치 표시");
  await assert.rejects(() => devs.probe(d.id), /호스트 키를 먼저/);
  await assert.rejects(() => devs.trust(d.id, "SHA256:wrong"), /지문이 받은 호스트 키와 다릅니다/);
  const t = await devs.trust(d.id, d.pendingHostKeys[0].fingerprint);
  assert.strictEqual(t.status, "online");
  assert.strictEqual(t.specs.memGB, 16);
  assert.ok(fs.readFileSync(devs.knownHostsFile, "utf8").includes(KEY_LINE));
  const sshCall = exec.calls.find((c) => c.bin === "ssh" && c.args.slice(-2).join(" ") === "sh -s");
  assert.strictEqual(sshCall.input, D.PROBE_SCRIPT, "사양 수집은 고정 스크립트만 보낸다");
  await assert.rejects(() => devs.add({ host: "192.168.2.10", user: "dev" }), /이미 있습니다/);
  const again = D.createDevices({ stateDir: dir, exec, userKnownHosts: userKH });
  assert.strictEqual(again.list()[0].specs.os, "mac", "재시작 후에도 남는다");
});

test("수집 실패 사유 분류와 삭제", async () => {
  const dir = tmp("dev-");
  let sshOut = { code: 255, stdout: "", stderr: "dev@192.168.2.10: Permission denied (publickey,password)." };
  const exec = fakeExec({ "ssh-keyscan": { code: 0, stdout: KEY_LINE + "\n" }, "ssh-keygen": { code: 0 }, ssh: () => sshOut });
  const devs = D.createDevices({ stateDir: dir, exec, userKnownHosts: path.join(dir, "none") });
  const d = await devs.add({ host: "192.168.2.10", user: "dev" });
  const t = await devs.trust(d.id, d.pendingHostKeys[0].fingerprint);
  assert.strictEqual(t.status, "auth-failed");
  sshOut = { code: 255, stdout: "", stderr: "Host key verification failed." };
  assert.strictEqual((await devs.probe(d.id)).status, "host-key-changed");
  sshOut = { code: 255, stdout: "", stderr: "ssh: connect to host 192.168.2.10 port 22: Operation timed out" };
  assert.strictEqual((await devs.probe(d.id)).status, "offline");
  devs.update(d.id, { host: "8.8.8.8", name: "맥북" });
  assert.strictEqual(devs.get(d.id).host, "192.168.2.10", "host 는 update 로 못 바꾼다");
  assert.strictEqual(devs.get(d.id).name, "맥북");
  await devs.remove(d.id);
  assert.strictEqual(devs.list().length, 0);
});

test("호스트 키를 못 받으면 등록하지 않는다", async () => {
  const dir = tmp("dev-");
  const devs = D.createDevices({ stateDir: dir, exec: fakeExec({ "ssh-keyscan": { code: 1, stdout: "" } }), userKnownHosts: path.join(dir, "none") });
  await assert.rejects(() => devs.add({ host: "192.168.2.99", user: "dev" }), /호스트 키를 받지 못했습니다/);
  assert.strictEqual(devs.list().length, 0);
  await assert.rejects(() => devs.add({ host: "8.8.8.8", user: "dev" }), /사내망/);
});

test("parseMetrics: macOS · Linux GPU 출력", () => {
  const m = D.parseMetrics("cpu=2.65\nload1=1.47\nload5=1.43\nload15=1.36\nmem=16\ndisk=30\njobs=0\nmetrics=ok", 1000);
  assert.deepStrictEqual([m.at, m.cpu, m.load1, m.mem, m.disk, m.jobs], [1000, 2.7, 1.5, 16, 30, 0]);
  const g = D.parseMetrics("cpu=120\nmem=50\ngpu=87,30000,49140\ngpu=bad\nmetrics=ok", 1);
  assert.strictEqual(g.cpu, 100, "0–100 으로 자른다");
  assert.deepStrictEqual(g.gpus, [{ util: 87, memUsedMB: 30000, memTotalMB: 49140 }]);
  assert.strictEqual(D.parseMetrics("cpu=1", 1), null);
});

test("busyReason: 임계값을 넘으면 사유", () => {
  assert.strictEqual(D.busyReason({ ok: true, cpu: 50, mem: 60, disk: 40 }), null);
  assert.strictEqual(D.busyReason({ ok: true, cpu: 95, mem: 91, disk: 40 }), "CPU 95% · 메모리 91%");
  assert.strictEqual(D.busyReason({ ok: false, error: "x" }), null);
});

test("지표 수집: 이력 보관 · 24시간 지난 값 버림 · 실패 시 연결 안 됨", async () => {
  const dir = tmp("dev-");
  let t = 10 * 24 * 3600 * 1000;
  let sshOut = { code: 0, stdout: MAC_PROBE };
  const exec = fakeExec({ "ssh-keyscan": { code: 0, stdout: KEY_LINE + "\n" }, "ssh-keygen": { code: 0 }, ssh: (args, o) => (o.input === D.METRICS_SCRIPT ? sshOut : { code: 0, stdout: MAC_PROBE }) });
  const devs = D.createDevices({ stateDir: dir, exec, now: () => t, userKnownHosts: path.join(dir, "none") });
  const d = await devs.add({ host: "192.168.2.10", user: "dev" });
  await devs.trust(d.id, d.pendingHostKeys[0].fingerprint);
  sshOut = { code: 0, stdout: "cpu=10\nmem=20\ndisk=30\nmetrics=ok" };
  await devs.sampleAll();
  t += 60000; sshOut = { code: 0, stdout: "cpu=95\nmem=20\ndisk=30\nmetrics=ok" };
  await devs.sampleAll();
  assert.strictEqual(devs.metrics(d.id).length, 2);
  assert.strictEqual(devs.get(d.id).live.cpu, 95);
  assert.strictEqual(devs.get(d.id).busy, "CPU 95%");
  t += 25 * 3600 * 1000; sshOut = { code: 0, stdout: "cpu=5\nmetrics=ok" };
  await devs.sampleAll();
  assert.strictEqual(devs.metrics(d.id, { hours: 24 }).length, 1, "24시간 지난 값은 버린다");
  devs.flushMetrics();
  const again = D.createDevices({ stateDir: dir, exec, now: () => t, userKnownHosts: path.join(dir, "none") });
  assert.strictEqual(again.metrics(d.id, { hours: 24 }).length, 1, "재시작 뒤에도 이력이 남는다");
  sshOut = { code: 255, stdout: "", stderr: "ssh: connect to host 192.168.2.10 port 22: Host is down" };
  t += 60000; await devs.sampleAll();
  assert.strictEqual(devs.get(d.id).status, "online", "한 번 실패로는 연결 안 됨으로 바꾸지 않는다");
  t += 60000; await devs.sampleAll();
  assert.strictEqual(devs.get(d.id).status, "offline");
  assert.match(devs.get(d.id).live.error, /Host is down/);
  sshOut = { code: 0, stdout: "cpu=5\nmetrics=ok" };
  t += 60000; await devs.sampleAll();
  assert.strictEqual(devs.get(d.id).status, "online", "다시 닿으면 연결됨으로 돌아온다");
  await devs.remove(d.id);
  assert.ok(!fs.existsSync(path.join(dir, "metrics", `${d.id}.json`)));
});

test("buildLoad: 기기 ps 를 이 맥 부하 패널 모양으로", () => {
  const text = [
    "cpu=20", "load1=2.4", "load5=2", "load15=1.5", "mem=40", "memFree=60", "cores=8", "memTotalBytes=17179869184",
    "swap=total = 2048.00M  used = 512.00M  free = 1536.00M", "disk=30", "jobs=0", "metrics=ok", "@@ps",
    "  100     1  50.0  204800 01:00 node /Users/u/autopilot-worker/x/run-jira-agent.sh AML-1 build",
    "  101   100  25.0  102400 00:30 go test ./...",
    "  200     1   3.0   10240 10:00 /usr/sbin/mdworker",
    "  300   299   0.0    1024 00:00 sh -s",
    "  301   300  90.0    2048 00:00 ps -axo pid=,ppid=,pcpu=,rss=,etime=,command=",
  ].join("\n");
  const m = D.parseMetrics(text, 5);
  assert.strictEqual(m.cores, 8);
  assert.strictEqual(m.memFreePct, 60);
  assert.deepStrictEqual(m.swap, { total: 2048 * 1048576, used: 512 * 1048576 });
  const ld = D.buildLoad(text, m);
  assert.strictEqual(ld.system.cores, 8);
  assert.strictEqual(ld.system.ratio, 0.3);
  assert.strictEqual(ld.groups.length, 1);
  assert.strictEqual(ld.groups[0].key, "AML-1");
  assert.strictEqual(ld.autopilot.cpu, 75);
  assert.strictEqual(ld.other.cpu, 85, "기타 CPU = 전체 20% × 8코어 - 오토파일럿 75");
  assert.strictEqual(D.buildLoad(text, { ...m, cpu: null }).other.cpu, 3, "전체 사용률이 없으면 프로세스 합(수집 셸과 그 자식은 뺌)");
});

test("normalizeInput: 배정 제외 프로젝트는 쉼표·공백으로 받아 중복 없이", () => {
  const { device } = D.normalizeInput({ host: "192.168.2.10", user: "dev", excludeProjects: "ekyb, aml-lite ekyb" });
  assert.deepStrictEqual(device.excludeProjects, ["ekyb", "aml-lite"]);
});
