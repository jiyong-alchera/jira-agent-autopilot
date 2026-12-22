// 카드 조건과 실행 장비 사양을 맞춰 빌드 · 테스트를 돌릴 기기를 고른다.
// 조건 출처(위가 우선해 합쳐짐): Jira 라벨(worker-*) → plan 출력의 REQUIRES: 줄 → 프로젝트 기본값(deviceRequires).
// 정책(프로젝트 devicePolicy): off = 쓰지 않음 · required(기본) = 조건이 있을 때만 · prefer = 맞는 기기가 있으면 늘.

const POLICIES = ["off", "required", "prefer"];
const OS_ALIAS = { win: "windows", windows: "windows", mac: "mac", macos: "mac", darwin: "mac", osx: "mac", linux: "linux", ubuntu: "linux" };
// 조건이 없는 일에 쓰지 않을 '특수 능력' — 비어 있게 두어 전용 작업을 바로 받게 한다.
const SPECIAL = (c) => c === "gpu" || c === "os=windows" || !/^(os|arch|tool)[=:]/.test(c);

function normToken(raw) {
  const t = String(raw || "").trim().toLowerCase().replace(/^["'`]|["'`.]$/g, "");
  if (!t) return null;
  let m = t.match(/^os\s*[=:]\s*([a-z]+)$/);
  if (m) return OS_ALIAS[m[1]] ? `os=${OS_ALIAS[m[1]]}` : null;
  if (OS_ALIAS[t]) return `os=${OS_ALIAS[t]}`;
  m = t.match(/^arch\s*[=:]\s*(arm64|aarch64|x64|x86_64|amd64)$/);
  if (m) return `arch=${m[1] === "aarch64" ? "arm64" : /x86_64|amd64/.test(m[1]) ? "x64" : m[1]}`;
  if (t === "gpu" || t === "cuda" || t === "nvidia") return "gpu";
  m = t.match(/^tool\s*[=:]\s*([a-z0-9._+-]+)$/);
  if (m) return `tool:${m[1]}`;
  if (/^[a-z0-9][a-z0-9._-]{0,39}$/.test(t)) return t;
  return null;
}

function uniq(a) { return [...new Set(a.filter(Boolean))]; }

// "REQUIRES: os=windows, gpu" — 'none'·'없음' 이면 조건 없음. 여러 줄이면 마지막 줄.
function parseRequires(text) {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.replace(/^[\s>*`-]+/, "")).filter((l) => /^REQUIRES\s*:/i.test(l));
  if (!lines.length) return null;
  const v = lines[lines.length - 1].replace(/^REQUIRES\s*:/i, "").replace(/[*`]+/g, "").replace(/[(（][^)）]*[)）]?/g, " ").trim();
  if (!v || /^(none|없음|-)(?=$|[\s,.;:—–])/i.test(v)) return [];
  return uniq(v.split(/[,\s]+/).map(normToken));
}

// 라벨: worker-os:windows · worker-gpu · worker-tool:docker · worker-arch:x64 · worker:<라벨> · worker-local(이 맥에서만)
function requiresFromLabels(labels) {
  const out = [];
  let local = false;
  for (const l of labels || []) {
    const s = String(l).toLowerCase();
    if (s === "worker-local") { local = true; continue; }
    let m = s.match(/^worker-(os|arch|tool)[:=](.+)$/);
    if (m) { out.push(normToken(`${m[1]}=${m[2]}`)); continue; }
    if (s === "worker-gpu") { out.push("gpu"); continue; }
    m = s.match(/^worker[:=](.+)$/);
    if (m) out.push(normToken(m[1]));
  }
  return { requires: uniq(out), local };
}

function cardRequires({ labels, planText, projectRequires }) {
  const fromLabels = requiresFromLabels(labels);
  const fromPlan = parseRequires(planText);
  const fromProject = uniq((Array.isArray(projectRequires) ? projectRequires : String(projectRequires || "").split(/[,\s]+/)).map(normToken));
  return {
    local: fromLabels.local,
    requires: uniq([...fromLabels.requires, ...(fromPlan || []), ...fromProject]),
    sources: { labels: fromLabels.requires, plan: fromPlan, project: fromProject },
  };
}

// devices: 목록 API 모양(capabilities · busy · status · enabled · maxJobs). active(id) = 지금 도는 원격 작업 수.
// needs: 카드 레포가 빌드에 쓰는 도구(tool:go 등) — 기기를 쓰기로 했을 때 갖춰야 하는 것. 기기를 쓸 이유(requires)는 아니다.
// excludeOs: 이 카드(또는 레포)에 맞지 않는다고 확인된 OS — 카드 조건이 그 OS 를 요구하면 무시한다.
function pickDevice(devices, { requires = [], needs = [], policy = "required", local = false, active = () => 0, excludeOs = [], declined = {}, projectId = "" } = {}) {
  const pol = POLICIES.includes(policy) ? policy : "required";
  if (local) return { device: null, reason: "worker-local 라벨 — 메인 디바이스에서만 실행" };
  if (pol === "off") return { device: null, reason: "프로젝트 정책 off — 실행 장비를 쓰지 않음" };
  if (!requires.length && pol === "required") return { device: null, reason: "카드 조건 없음 — 메인 디바이스에서 실행" };
  const must = [...new Set([...requires, ...needs])];
  const skipOs = excludeOs.filter((o) => !requires.includes(`os=${o}`));
  const osOf = (d) => ((d.capabilities || []).find((c) => c.startsWith("os=")) || "").slice(3);
  const capable = (devices || []).filter((d) => d.enabled && d.hostKeys && must.every((r) => (d.capabilities || []).includes(r)) && !skipOs.includes(osOf(d)));
  const why = [];
  const usable = capable.filter((d) => {
    if (d.status !== "online") { why.push(`${d.name}: 연결 안 됨`); return false; }
    if (projectId && (d.excludeProjects || []).includes(projectId)) { why.push(`${d.name}: ${projectId} 배정 제외`); return false; }
    if (declined[d.id]) { why.push(`${d.name}: 거절(${declined[d.id]})`); return false; }
    if (d.busy) { why.push(`${d.name}: 바쁨(${d.busy})`); return false; }
    if (active(d.id) >= (d.maxJobs || 1)) { why.push(`${d.name}: 동시 실행 ${d.maxJobs || 1}개 사용 중`); return false; }
    return true;
  });
  if (!usable.length) {
    const need = must.length ? must.join(", ") : "조건 없음";
    const ex = skipOs.length ? ` (제외 OS: ${skipOs.join(", ")})` : "";
    return { device: null, unmet: requires.length > 0, reason: capable.length ? `맞는 기기가 모두 쓸 수 없음 — ${why.join(" · ")}${ex}` : `맞는 기기 없음 — ${need} 필요${ex}` };
  }
  // 조건에 없는 특수 능력이 적은 기기(일반 기기) → 지금 덜 바쁜 기기 순.
  const extra = (d) => (d.capabilities || []).filter((c) => SPECIAL(c) && !must.includes(c)).length;
  usable.sort((a, b) => (extra(a) - extra(b)) || (active(a.id) - active(b.id)) || ((a.live && a.live.cpu) || 0) - ((b.live && b.live.cpu) || 0));
  const d = usable[0];
  return { device: { id: d.id, name: d.name, host: d.host, os: d.specs && d.specs.os, capabilities: d.capabilities || [] }, reason: (requires.length ? `조건 ${requires.join(", ")} 충족` : "정책 prefer — 맞는 기기 사용") + (skipOs.length ? ` · 제외 OS ${skipOs.join(", ")}` : "") };
}

module.exports = { parseRequires, requiresFromLabels, cardRequires, pickDevice, normToken, POLICIES };
