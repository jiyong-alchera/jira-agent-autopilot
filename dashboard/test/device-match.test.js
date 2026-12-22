const test = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("child_process");
const path = require("path");
const M = require("../device-match");

const mac = { id: "d-mac", name: "서브-맥북", enabled: true, hostKeys: [{}], status: "online", maxJobs: 1, specs: { os: "mac" }, capabilities: ["os=mac", "arch=arm64", "tool:node", "tool:git"] };
const gpu = { id: "d-gpu", name: "GPU-PC", enabled: true, hostKeys: [{}], status: "online", maxJobs: 1, specs: { os: "linux" }, capabilities: ["os=linux", "arch=x64", "gpu", "tool:node", "tool:docker", "a6000"] };
const lin = { id: "d-lin", name: "빌드-서버", enabled: true, hostKeys: [{}], status: "online", maxJobs: 2, specs: { os: "linux" }, capabilities: ["os=linux", "arch=x64", "tool:node", "tool:docker"] };

test("parseRequires: 마지막 REQUIRES 줄 · none · 별칭", () => {
  assert.strictEqual(M.parseRequires("계획\nTARGET_BRANCH: x"), null);
  assert.deepStrictEqual(M.parseRequires("REQUIRES: none\nTARGET_BRANCH: x"), []);
  assert.deepStrictEqual(M.parseRequires("REQUIRES: windows\n- REQUIRES: os=Win, CUDA tool:Docker\nTARGET_BRANCH: x"), ["os=windows", "gpu", "tool:docker"]);
  assert.deepStrictEqual(M.parseRequires("REQUIRES: arch=x86_64, a6000"), ["arch=x64", "a6000"]);
});

test("requiresFromLabels: worker-* 라벨과 worker-local", () => {
  assert.deepStrictEqual(M.requiresFromLabels(["claude-work", "worker-os:windows", "worker-gpu", "worker-tool:docker", "worker:qa-device"]),
    { requires: ["os=windows", "gpu", "tool:docker", "qa-device"], local: false });
  assert.strictEqual(M.requiresFromLabels(["worker-local"]).local, true);
});

test("cardRequires: 라벨 · plan · 프로젝트 기본값을 합친다", () => {
  const r = M.cardRequires({ labels: ["worker-gpu"], planText: "REQUIRES: os=linux", projectRequires: "tool:docker" });
  assert.deepStrictEqual(r.requires, ["gpu", "os=linux", "tool:docker"]);
});

test("pickDevice: 정책 required 는 조건이 없으면 이 맥", () => {
  const r = M.pickDevice([mac], { requires: [], policy: "required" });
  assert.strictEqual(r.device, null);
  assert.match(r.reason, /조건 없음/);
  assert.strictEqual(M.pickDevice([mac], { requires: [], policy: "off" }).device, null);
  assert.strictEqual(M.pickDevice([mac], { requires: ["os=mac"], local: true }).device, null);
});

test("pickDevice: 조건에 맞는 기기 · 일반 기기 우선", () => {
  assert.strictEqual(M.pickDevice([mac, gpu, lin], { requires: ["gpu"] }).device.id, "d-gpu");
  // tool:docker 는 GPU-PC 와 빌드-서버 둘 다 되지만 특수 능력이 적은 빌드-서버로
  assert.strictEqual(M.pickDevice([gpu, lin], { requires: ["tool:docker"] }).device.id, "d-lin");
  // prefer 는 조건이 없어도 일반 기기로
  assert.strictEqual(M.pickDevice([gpu, mac], { requires: [], policy: "prefer" }).device.id, "d-mac");
});

test("pickDevice: 맞는 기기 없음 · 바쁨 · 연결 안 됨 · 동시 실행 상한", () => {
  const none = M.pickDevice([mac], { requires: ["os=windows"] });
  assert.deepStrictEqual([none.device, none.unmet], [null, true]);
  assert.match(none.reason, /맞는 기기 없음 — os=windows/);
  const busy = M.pickDevice([{ ...gpu, busy: "CPU 95%" }], { requires: ["gpu"] });
  assert.match(busy.reason, /바쁨/);
  assert.match(M.pickDevice([{ ...gpu, status: "offline" }], { requires: ["gpu"] }).reason, /연결 안 됨/);
  assert.match(M.pickDevice([gpu], { requires: ["gpu"], active: () => 1 }).reason, /동시 실행 1개/);
  assert.strictEqual(M.pickDevice([lin], { requires: ["tool:docker"], active: () => 1 }).device.id, "d-lin");
});

test("device-pick-lines: 응답 JSON → 셸이 읽는 7줄", () => {
  const run = (obj) => execFileSync(process.execPath, [path.join(__dirname, "..", "device-pick-lines.js")], { input: JSON.stringify(obj) }).toString().split("\n");
  const a = run({ ok: true, device: { id: "d-1", name: "서브", os: "mac", capabilities: ["os=mac", "tool:node"] }, requires: ["os=mac"], reason: "조건 os=mac 충족" });
  assert.deepStrictEqual(a.slice(0, 7), ["d-1", "서브", "mac", "os=mac, tool:node", "", "os=mac", "조건 os=mac 충족"]);
  const b = run({ ok: true, device: null, unmet: true, requires: ["gpu"], reason: "맞는 기기 없음\n— gpu 필요" });
  assert.deepStrictEqual(b.slice(0, 7), ["", "", "", "", "1", "gpu", "맞는 기기 없음 — gpu 필요"]);
});

test("pickDevice: needs(레포 도구) 를 못 갖춘 기기는 고르지 않음", () => {
  const D = require("../device-match");
  const devs = [{ id: "a", name: "a", enabled: true, hostKeys: [{}], status: "online", capabilities: ["os=mac", "tool:node"] }];
  assert.strictEqual(D.pickDevice(devs, { requires: ["os=mac"], needs: ["tool:docker"] }).device, null);
  assert.strictEqual(D.pickDevice(devs, { requires: ["os=mac"], needs: ["tool:node"] }).device.id, "a");
});

test("parseRequires: none 뒤 설명 · 굵게 표시 · 괄호 설명은 조건이 아니다", () => {
  assert.deepStrictEqual(M.parseRequires("- **REQUIRES:** none (macOS 메인 기기에서 `mvn`과 Vitest로 확인할 수 있습니다.)"), []);
  assert.deepStrictEqual(M.parseRequires("REQUIRES: 없음 — 어디서든 됨"), []);
  assert.deepStrictEqual(M.parseRequires("REQUIRES: os=windows (Electron 설치본 확인)"), ["os=windows"]);
  assert.deepStrictEqual(M.parseRequires("REQUIRES: nonexistent-tool"), ["nonexistent-tool"]);
});

test("pickDevice: 기기의 배정 제외 프로젝트면 건너뛰고 다음 기기를 고른다", () => {
  const base = { enabled: true, hostKeys: [{}], status: "online", capabilities: ["os=mac"], maxJobs: 1 };
  const devs = [{ ...base, id: "w", name: "win", excludeProjects: ["ekyb"] }, { ...base, id: "m", name: "mac" }];
  assert.strictEqual(M.pickDevice(devs, { policy: "prefer", projectId: "ekyb" }).device.id, "m");
  assert.strictEqual(M.pickDevice(devs, { policy: "prefer", projectId: "aml-lite" }).device.id, "w");
  const only = M.pickDevice([devs[0]], { policy: "prefer", projectId: "ekyb" });
  assert.strictEqual(only.device, null);
  assert.match(only.reason, /ekyb 배정 제외/);
});
