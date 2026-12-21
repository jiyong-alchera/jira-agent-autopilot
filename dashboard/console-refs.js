// 콘솔 에이전트가 읽을 레포 참조 클론 — 활성 프로젝트 레포마다 기본 브랜치 최신 커밋만(얕은 클론) repos/.ref/<repo> 에 둔다.
// 카드 작업 폴더와 따로라 러너에 영향이 없고, 주기적으로 origin 최신으로 맞춘다. 고치는 일은 카드로 — 여기는 읽기 전용.
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const REFRESH_MS = 10 * 60 * 1000;
const safeName = (n) => String(n || "").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "") || "repo";

function git(args, { cwd, env, timeout = 300000 } = {}) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, env, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || "") }));
  });
}

// 토큰은 인자 · 원격 주소에 남기지 않고 자격 증명 도우미 환경 변수로만 넘긴다.
function gitEnv(token) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (!token) return env;
  return { ...env, AW_GH_TOKEN: token, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.helper", GIT_CONFIG_VALUE_1: '!f(){ echo username=x-access-token; echo "password=$AW_GH_TOKEN"; }; f' };
}

// repos: [{ project, name, url, branch, token }]
function createRefs({ baseDir, listRepos, now = () => Date.now(), log = () => {} }) {
  const state = new Map();   // name → { dir, url, branch, project, at, ok, error, busy }
  let timer = null;

  async function syncOne(r) {
    const name = safeName(r.name);
    const dir = path.join(baseDir, name);
    const st = state.get(name) || { dir };
    if (st.busy) return st;
    Object.assign(st, { dir, url: r.url, branch: r.branch || "", project: r.project, busy: true });
    state.set(name, st);
    const env = gitEnv(r.token);
    try {
      fs.mkdirSync(baseDir, { recursive: true });
      let res;
      if (!fs.existsSync(path.join(dir, ".git"))) {
        const args = ["clone", "--depth", "1", "--single-branch", "--no-tags"];
        if (r.branch) args.push("--branch", r.branch);
        res = await git([...args, r.url, dir], { env });
      } else {
        const ref = r.branch || "HEAD";
        res = await git(["fetch", "--depth", "1", "--no-tags", "origin", ref], { cwd: dir, env });
        if (res.code === 0) res = await git(["reset", "--hard", "-q", "FETCH_HEAD"], { cwd: dir, env });
        if (res.code === 0) await git(["clean", "-fdq"], { cwd: dir, env });
      }
      st.ok = res.code === 0;
      st.error = st.ok ? "" : (res.stderr || res.stdout).trim().split("\n").slice(-1)[0].slice(0, 300);
      if (st.ok) {
        const h = await git(["log", "-1", "--format=%h %cI"], { cwd: dir, env });
        st.head = h.stdout.trim();
      } else log(`[console-refs] ${name}: ${st.error}`);
    } catch (e) { st.ok = false; st.error = e.message; }
    st.at = now(); st.busy = false;
    return st;
  }

  async function syncAll() {
    let repos = [];
    try { repos = listRepos() || []; } catch (e) { log(`[console-refs] 레포 목록 실패: ${e.message}`); }
    const seen = new Set();
    for (const r of repos) {
      if (!r || !r.url || seen.has(safeName(r.name))) continue;
      seen.add(safeName(r.name));
      await syncOne(r);   // 한 번에 하나씩 — 네트워크 · 디스크 부담을 줄인다
    }
    for (const k of [...state.keys()]) if (!seen.has(k)) state.delete(k);
    return list();
  }

  function list() { return [...state.entries()].map(([name, s]) => ({ name, dir: s.dir, project: s.project, branch: s.branch, ok: !!s.ok, error: s.error || "", head: s.head || "", at: s.at || 0, busy: !!s.busy })); }

  // 콘솔 실행에 넘길 것 — 준비된 클론만 --add-dir 로, 지시문에는 레포 · 경로 · 기준 커밋.
  function forConsole() {
    const ready = list().filter((r) => fs.existsSync(path.join(r.dir, ".git")));
    if (!ready.length) return { dirs: [], guide: "" };
    const lines = ready.map((r) => `- ${r.name}(${r.project}, ${r.branch || "기본 브랜치"}${r.head ? ` · ${r.head}` : ""}): ${r.dir}`);
    return {
      dirs: ready.map((r) => r.dir),
      guide: `[레포 코드 참조 — 읽기 전용]\n명령에 답할 때 아래 레포의 코드를 직접 읽어 근거로 삼으세요(파일 경로 · 함수 이름을 들어 설명). 기본 브랜치 최신 커밋을 10분마다 맞춘 얕은 클론입니다.\n${lines.join("\n")}\n이 폴더들은 수정 · 커밋 · push 하지 마세요. 코드를 고쳐야 하면 해당 프로젝트에 Jira 카드를 만들거나 기존 카드로 진행하도록 안내하세요.`,
    };
  }

  function start() {
    if (timer) return;
    setTimeout(() => { syncAll().catch(() => {}); }, 30 * 1000).unref?.();
    timer = setInterval(() => { syncAll().catch(() => {}); }, REFRESH_MS);
    timer.unref?.();
  }

  return { syncAll, syncOne, list, forConsole, start };
}

module.exports = { createRefs, safeName, gitEnv, REFRESH_MS };
