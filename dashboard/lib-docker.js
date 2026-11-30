"use strict";
// 카드가 띄운 Docker 자원(컨테이너 · 볼륨 · 이미지) 정리.
// 이름(또는 compose 프로젝트 라벨 · 이미지 태그)에 카드 키가 들어간 것만 지운다 —
// 로컬 개발용 스택(aml-control-local, kyb-postgres …)과 기본 이미지(postgres, wiremock …)는 카드 키가 없어 걸리지 않는다.
const { execFile } = require("child_process");

const DAY_MS = 86400000;
const DONE_EVENTS = new Set(["merge:merged", "epic:task-done", "build:already-done"]);
const BUILDER_PRUNE_UNTIL = "168h";

function parseAliases(v) {
  const arr = Array.isArray(v) ? v : String(v || "").split(/[\s,]+/);
  return [...new Set(arr.map((s) => String(s).trim().toLowerCase()).filter((s) => /^[a-z0-9][a-z0-9_-]{1,}$/.test(s)))];
}

// "EKYB-1305" → ekyb-1305 · ekyb_1305 · ekyb1305, 별칭 "pai-pg" → pai-pg-1305. 숫자 뒤가 숫자면(13050) 아니다.
function keyPattern(key, aliases) {
  const m = /^([A-Z][A-Z0-9]*)-(\d+)$/.exec(String(key || ""));
  if (!m) return null;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const heads = [`${esc(m[1].toLowerCase())}[-_]?`, ...parseAliases(aliases).map((a) => `${esc(a)}[-_]`)];
  return new RegExp(`(?:^|[^a-z0-9])(?:${heads.join("|")})${m[2]}(?![0-9])`, "i");
}

function labelValue(labels, name) {
  for (const kv of String(labels || "").split(",")) {
    const i = kv.indexOf("=");
    if (i > 0 && kv.slice(0, i) === name) return kv.slice(i + 1);
  }
  return "";
}

// docker ps/volume ls/images 의 `{{json .}}` 줄 → 필요한 필드만.
function parseInventory({ ps, volumes, images }) {
  const lines = (t) => String(t || "").split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  return {
    containers: lines(ps).map((c) => ({ id: c.ID, name: c.Names || "", state: c.State || "", project: labelValue(c.Labels, "com.docker.compose.project") })),
    volumes: lines(volumes).map((v) => ({ name: v.Name || "", project: labelValue(v.Labels, "com.docker.compose.project") })),
    images: lines(images).filter((i) => i.Repository && i.Repository !== "<none>" && i.Tag && i.Tag !== "<none>")
      .map((i) => ({ ref: `${i.Repository}:${i.Tag}`, id: i.ID })),
  };
}

// 한 카드의 자원. includeRunning=false 면 돌고 있는 컨테이너와 거기 붙은 볼륨 이름은 남긴다.
function cardResources(key, aliases, inv, { includeRunning = true } = {}) {
  const re = keyPattern(key, aliases);
  const out = { containers: [], volumes: [], images: [] };
  if (!re || !inv) return out;
  const hit = (...names) => names.some((n) => n && re.test(n));
  let running = false;
  for (const c of inv.containers || []) {
    if (!hit(c.name, c.project)) continue;
    if (c.state === "running" && !includeRunning) { running = true; continue; }
    out.containers.push(c.id);
  }
  if (running) return out;   // 아직 쓰는 스택 — 볼륨 · 이미지는 그대로
  for (const v of inv.volumes || []) if (hit(v.name, v.project)) out.volumes.push(v.name);
  for (const i of inv.images || []) if (hit(i.ref)) out.images.push(i.ref);
  return out;
}

// 하루 한 번 정리: 완료된 카드, 또는 staleDays 넘게 움직임이 없는 카드의 자원. active 카드는 건드리지 않는다.
// history [{key,ts,phase,result,project}] · aliasesOf(projectId) → 별칭 목록
function sweepPlan({ now, history, active, staleDays, aliasesOf, inv }) {
  const nowMs = Number(now) || Date.now();
  const cards = new Map();
  for (const h of history || []) {
    if (!h || !/^[A-Z][A-Z0-9]*-\d+$/.test(h.key || "")) continue;
    const c = cards.get(h.key) || { last: 0, done: false, project: "" };
    const t = Date.parse(h.ts);
    if (Number.isFinite(t) && t > c.last) c.last = t;
    if (DONE_EVENTS.has(`${h.phase}:${h.result}`)) c.done = true;
    if (h.project) c.project = h.project;
    cards.set(h.key, c);
  }
  const skip = new Set(active || []);
  const plan = [];
  for (const [key, c] of cards) {
    if (skip.has(key)) continue;
    const stale = staleDays > 0 && c.last > 0 && nowMs - c.last > staleDays * DAY_MS;
    if (!c.done && !stale) continue;
    const r = cardResources(key, aliasesOf ? aliasesOf(c.project) : [], inv, { includeRunning: c.done });
    if (r.containers.length || r.volumes.length || r.images.length) plan.push({ key, done: c.done, ...r });
  }
  return plan;
}

// ----- 실행 -----
function docker(args, timeout = 120000) {
  return new Promise((resolve) => {
    execFile("docker", args, { timeout, maxBuffer: 64 << 20 }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout || ""), stderr: String(stderr || (err && err.message) || "") }));
  });
}

async function inventory() {
  const [ps, volumes, images] = await Promise.all([
    docker(["ps", "-a", "--format", "{{json .}}"]),
    docker(["volume", "ls", "--format", "{{json .}}"]),
    docker(["images", "--format", "{{json .}}"]),
  ]);
  if (!ps.ok) return { ok: false, error: ps.stderr.slice(0, 200) };
  return { ok: true, inv: parseInventory({ ps: ps.stdout, volumes: volumes.stdout, images: images.stdout }) };
}

// 컨테이너(-v: 익명 볼륨 포함) → 이름 있는 볼륨 → 이미지 순서. 다른 컨테이너가 쓰는 볼륨 · 이미지는 docker 가 거부한다.
async function removeResources(r) {
  const out = { containers: 0, volumes: 0, images: 0, errors: [] };
  const each = async (kind, list, args) => {
    for (let i = 0; i < list.length; i += 50) {
      const part = list.slice(i, i + 50);
      const res = await docker([...args, ...part]);
      if (res.ok) { out[kind] += part.length; continue; }
      for (const one of part) {   // 묶음이 실패하면 하나씩 — 남은 것만 오류로 남긴다
        const r1 = await docker([...args, one]);
        if (r1.ok) out[kind] += 1;
        else if (out.errors.length < 10) out.errors.push(`${one}: ${r1.stderr.trim().split("\n")[0].slice(0, 160)}`);
      }
    }
  };
  await each("containers", r.containers || [], ["rm", "-f", "-v"]);
  await each("volumes", r.volumes || [], ["volume", "rm"]);
  await each("images", r.images || [], ["rmi"]);
  return out;
}

async function cleanCard(key, aliases) {
  const i = await inventory();
  if (!i.ok) return { ok: false, error: i.error };
  const r = cardResources(key, aliases, i.inv);
  return { ok: true, ...(await removeResources(r)) };
}

const sumInto = (acc, r) => { for (const k of ["containers", "volumes", "images"]) acc[k] += r[k] || 0; acc.errors.push(...(r.errors || [])); return acc; };

// 익명 볼륨(Docker 23+ 의 volume prune 기본값) · 태그 없는 이미지 · 오래된 빌드 캐시도 같이 비운다.
async function sweep({ history, active, staleDays, aliasesOf, dryRun }) {
  const i = await inventory();
  if (!i.ok) return { ok: false, error: i.error };
  const plan = sweepPlan({ now: Date.now(), history, active, staleDays, aliasesOf, inv: i.inv });
  const total = { ok: true, cards: plan.map((p) => p.key), containers: 0, volumes: 0, images: 0, errors: [], pruned: [] };
  if (dryRun) {
    for (const p of plan) { total.containers += p.containers.length; total.volumes += p.volumes.length; total.images += p.images.length; }
    return total;
  }
  for (const p of plan) sumInto(total, await removeResources(p));
  for (const args of [["volume", "prune", "-f"], ["image", "prune", "-f"], ["builder", "prune", "-f", "--filter", `until=${BUILDER_PRUNE_UNTIL}`]]) {
    const r = await docker(args, 600000);
    const m = /Total reclaimed space:\s*([^\n]+)/i.exec(r.stdout);
    total.pruned.push(`${args[0]} ${r.ok ? (m ? m[1].trim() : "0B") : "실패"}`);
  }
  return total;
}

module.exports = { parseAliases, keyPattern, labelValue, parseInventory, cardResources, sweepPlan, inventory, removeResources, cleanCard, sweep, BUILDER_PRUNE_UNTIL };
