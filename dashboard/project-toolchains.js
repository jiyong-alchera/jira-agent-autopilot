// 프로젝트에 할당된 레포마다 필요한 도구(toolchain)를 분석해 프로젝트 정보(toolchains)에 저장한다.
// 레포가 새로 등록되거나 주소 · 브랜치가 바뀌면 저절로 분석하고, 화면의 [다시 분석] 으로도 돈다. 한 번에 하나씩.
const T = require("./toolchain");

function createProjectToolchains({ getProject, saveProject, listProjects, normalizeRepos, credsOf, llmFor, analyze = T.analyzeRepo, log = () => {} }) {
  const queue = [];
  const running = new Map();   // `${projectId}/${repo}` → 시작 시각
  let busy = false;

  const key = (pid, name) => `${pid}/${name}`;
  const stored = (cfg) => (cfg && cfg.toolchains) || {};

  function enqueue(projectId, repoName) {
    const k = key(projectId, repoName);
    if (running.has(k) || queue.some((q) => key(q.projectId, q.repoName) === k)) return false;
    queue.push({ projectId, repoName });
    setImmediate(pump);
    return true;
  }

  async function pump() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) {
        const { projectId, repoName } = queue.shift();
        const cfg = getProject(projectId);
        const repo = cfg && normalizeRepos(cfg).find((r) => r.name === repoName);
        if (!repo) continue;
        const k = key(projectId, repoName);
        running.set(k, Date.now());
        let result;
        try {
          const cred = credsOf(projectId) || {};
          result = await analyze(repo, { token: cred.githubToken || undefined, llm: llmFor(projectId) });
        } catch (e) {
          result = { analyzedAt: new Date().toISOString(), method: "none", toolchain: (stored(cfg)[repoName] || {}).toolchain || {}, error: `분석 실패: ${e.message}`, url: repo.url, ref: repo.baseBranch };
        }
        running.delete(k);
        const latest = getProject(projectId);
        if (!latest) continue;
        const prev = stored(latest)[repoName] || {};
        saveProject({ id: projectId, toolchains: { ...stored(latest), [repoName]: { ...result, extra: prev.extra || "", ...(prev.incompatible ? { incompatible: prev.incompatible } : {}) } } });
        log(`[toolchain] ${projectId}/${repoName} ${result.method}${result.error ? " · " + result.error : ""}`);
      }
    } finally { busy = false; }
  }

  // 저장 직후 부른다 — 새 레포 · 주소나 브랜치가 바뀐 레포 · 아직 분석 기록이 없는 레포를 분석 대기열에 넣는다. 빠진 레포 기록은 지운다.
  function onProjectSaved(projectId) {
    const cfg = getProject(projectId);
    if (!cfg) return [];
    const repos = normalizeRepos(cfg);
    const tcs = stored(cfg);
    const names = new Set(repos.map((r) => r.name));
    const orphan = Object.keys(tcs).filter((n) => !names.has(n));
    if (orphan.length) { const next = { ...tcs }; for (const n of orphan) delete next[n]; saveProject({ id: projectId, toolchains: next }); }
    const todo = repos.filter((r) => { const t = tcs[r.name]; return !t || t.url !== r.url || (t.ref || "main") !== (r.baseBranch || "main"); });
    for (const r of todo) enqueue(projectId, r.name);
    return todo.map((r) => r.name);
  }

  function setExtra(projectId, repoName, extra) {
    const cfg = getProject(projectId);
    if (!cfg || !normalizeRepos(cfg).some((r) => r.name === repoName)) throw Object.assign(new Error("레포를 찾을 수 없습니다"), { code: 404 });
    const tcs = stored(cfg);
    saveProject({ id: projectId, toolchains: { ...tcs, [repoName]: { ...(tcs[repoName] || {}), extra: String(extra || "").slice(0, 300) } } });
  }

  // 레포가 맞지 않는 OS(원격 실행에서 확인됨) — 조건 없는 카드 배정에서 그 OS 기기를 뺀다.
  function addIncompat(projectId, repoName, osName, info) {
    const cfg = getProject(projectId);
    if (!cfg || !normalizeRepos(cfg).some((r) => r.name === repoName)) return false;
    const tcs = stored(cfg);
    const t = tcs[repoName] || {};
    saveProject({ id: projectId, toolchains: { ...tcs, [repoName]: { ...t, incompatible: { ...(t.incompatible || {}), [osName]: { ...info, at: new Date().toISOString() } } } } });
    return true;
  }
  function clearIncompat(projectId, repoName, osName) {
    const cfg = getProject(projectId);
    const tcs = stored(cfg);
    const t = tcs[repoName];
    if (!t || !t.incompatible || !t.incompatible[osName]) return false;
    const inc = { ...t.incompatible }; delete inc[osName];
    saveProject({ id: projectId, toolchains: { ...tcs, [repoName]: { ...t, incompatible: inc } } });
    return true;
  }
  function incompatOs(projectId, repoNames) {
    const cfg = getProject(projectId);
    if (!cfg) return [];
    const tcs = stored(cfg);
    const names = repoNames && repoNames.length ? repoNames : normalizeRepos(cfg).map((r) => r.name);
    return [...new Set(names.flatMap((n) => Object.keys((tcs[n] && tcs[n].incompatible) || {})))];
  }

  // 레포별 최종 도구(분석 결과 + 수동 추가/빼기)
  function repoToolchain(cfg, repoName) {
    const t = stored(cfg)[repoName];
    return T.applyExtra((t && t.toolchain) || {}, t && t.extra);
  }

  function status(projectId) {
    const cfg = getProject(projectId);
    if (!cfg) return null;
    const tcs = stored(cfg);
    return normalizeRepos(cfg).map((r) => {
      const t = tcs[r.name] || null;
      const k = key(projectId, r.name);
      return { repo: r.name, url: r.url, state: running.has(k) ? "analyzing" : queue.some((q) => key(q.projectId, q.repoName) === k) ? "queued" : t ? "done" : "none",
        analyzedAt: t && t.analyzedAt, method: t && t.method, notes: t && t.notes, error: t && t.error, extra: (t && t.extra) || "",
        toolchain: repoToolchain(cfg, r.name), raw: (t && t.toolchain) || {}, incompatible: (t && t.incompatible) || {} };
    });
  }

  // 프로젝트 전체(또는 일부 레포) 도구를 합친다 — 기기 설치 · 카드 배정에 쓴다.
  function merged(projectId, repoNames) {
    const cfg = getProject(projectId);
    if (!cfg) return {};
    const repos = normalizeRepos(cfg).filter((r) => !repoNames || !repoNames.length || repoNames.includes(r.name));
    return T.merge(repos.map((r) => repoToolchain(cfg, r.name)));
  }

  function notes(projectId) {
    const cfg = getProject(projectId);
    if (!cfg) return "";
    return normalizeRepos(cfg).map((r) => { const t = stored(cfg)[r.name]; return t && t.notes ? `- ${r.name}: ${t.notes}` : null; }).filter(Boolean).join("\n");
  }

  const projects = () => listProjects().filter((p) => p.enabled !== false);
  return { enqueue, onProjectSaved, setExtra, status, merged, notes, addIncompat, clearIncompat, incompatOs, projects, pending: () => queue.length + running.size };
}

module.exports = { createProjectToolchains };
