// =============================================================================
// Jira -> Claude 루프 자동화 대시보드 백엔드 (Express) — 멀티 프로젝트
// - 프로젝트(설정) / 프로젝트별 자격증명 로컬 저장
// - loop-plan / loop-build 스크립트 start/stop/status (한 루프가 전 프로젝트 순회 — Phase 2)
// - 로그 tail / 처리 이력 / Jira REST (카드 조회·등록·답변·첨부)
// =============================================================================
const express = require("express");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn, execFile, execFileSync } = require("child_process");
const monitorLib = require("./lib-monitor");
const dockerLib = require("./lib-docker");

const app = express();
// 콘솔 토큰. 프록시(tailscale serve)를 거친 요청은 경로와 관계없이 토큰이 있어야 하고, 토큰이 없으면 막는다.
const consoleAuth = require("./console");
const CONSOLE_TOKEN = consoleAuth.loadConsoleToken();
app.use((req, res, next) => {
  if (!consoleAuth.isProxied(req) || (CONSOLE_TOKEN && consoleAuth.checkToken(CONSOLE_TOKEN, req))) return next();
  res.status(401).json({ ok: false, message: "토큰이 필요합니다(Authorization: Bearer <token>)" });
});
app.use(express.json({ limit: "25mb" })); // 이미지(base64) 첨부 페이로드 허용

const PORT = process.env.PORT || 4317;
const ROOT = __dirname;                       // dashboard 폴더
const SCRIPTS_DIR = path.resolve(ROOT, ".."); // loop-work 폴더 (스크립트/로그 위치)
const PROJECTS_PATH = path.join(ROOT, "projects.json");            // 프로젝트 목록(설정)
const PROJECT_CREDS_PATH = path.join(ROOT, "project-credentials.json"); // 프로젝트별 자격증명
const CONFIG_PATH = path.join(ROOT, "config.json");               // (레거시) 단일 설정 — 마이그레이션용
const CRED_PATH = path.join(ROOT, "credentials.json");            // (레거시) 단일 자격증명 — 마이그레이션용
const HISTORY_PATH = path.join(SCRIPTS_DIR, "history.jsonl");      // run-jira-agent.sh 가 기록하는 처리 이력
// run-jira-agent.sh 의 record_history 와 동일 포맷으로 한 줄 추가(merge 등 대시보드 동작 기록)
function appendHistory(projectId, key, phase, result, pr, branch) {
  const e = { ts: new Date().toISOString(), project: projectId || "", key, phase, result, pr: pr || "", branch: branch || "" };
  try { fs.appendFileSync(HISTORY_PATH, JSON.stringify(e) + "\n"); } catch {}
}

// ----- 프로젝트 설정 기본값(템플릿) -----
const DEFAULT_CONFIG = {
  workDir: SCRIPTS_DIR,
  repoUrl: "",                                  // (레거시) 단일 repo — repos[] 로 대체됨
  repos: [],                                    // [{name,url,baseBranch}] 여러 repo
  baseBranch: "main",
  jiraSite: "",
  projectKey: "",
  assigneeEmail: "",
  assigneeName: "",
  triggerMode: "label",
  triggerLabel: "claude-work",
  triggerText: "claude-work",
  doneStatus: "DEV COMPLETED",
  statusStageMap: {},   // { "<Jira 상태명>": "<단계>" } — 특정 상태를 특정 단계로 강제 매핑(설정 UI)
  plannedLabel: "claude-planned",
  answeredLabel: "claude-answered",
  failedLabel: "claude-failed",
  skipLabel: "claude-skip",
  agentRules: "",                // 프로젝트 공통 작업 규칙(줄마다 하나) — plan/build/리뷰 반영/CI 수정/리뷰 프롬프트에 붙는다      // 작업 제외 표시(기록용 카드 등) — 탐지·에픽 연속 개발 모두 건너뜀
  prOpenLabel: "claude-pr",
  devicePolicy: "required",      // 실행 장비 사용: off · required(카드 조건이 있을 때만) · prefer(맞는 기기가 있으면 늘)
  deviceRequires: "",            // 이 프로젝트 카드의 기본 기기 조건(예: "tool:docker") — 쉼표 구분
  maxRetries: 3,
  maxParallel: 5,
  testCmd: "",
  buildCmd: "",
  intervalSeconds: 3600,
  reviewIntervalSeconds: 3600,   // review 루프 자체 주기(초)
  envMode: "content",
  envPath: "",                                  // 비우면 <workDir>/work-<id>.env 사용
  envDest: "",                                  // repo 내 복사 대상 상대경로(비우면 루트). 예: src/main/resources/application-private.properties
  cloneBase: path.join(SCRIPTS_DIR, "repos"),
  cardEnvDir: "",                               // 카드 전용 env 보관 디렉토리(비우면 <workDir>/card-envs)
  engine: "",                                   // LLM 엔진(claude|codex|gemini). 비우면 전역 기본값(claude)
  model: "",                                    // 엔진에 넘길 모델명. 비우면 엔진 기본 모델
  retentionDays: 30,                            // 마지막 활동 후 이 일수가 지난 카드는 .state 산출물을 지우고 summary 만 남김(0=끔)
  cloneRetentionDays: 7,                        // 완료 후 이 일수가 지난 카드의 clone 사본 삭제(0=끔)
  dockerNameAliases: "",                        // 카드 Docker 자원 이름의 별칭 접두사(쉼표 구분, 예: pai-pg → pai-pg-636 을 PHYS-636 것으로 본다)
  tmpCleanPrefixes: "",                         // 임시 폴더($TMPDIR)에서 지울 항목 접두사(쉼표 구분, 예: aml-). 비우면 끔
  tmpRetentionHours: 24,                        // 위 항목이 이 시간보다 오래되면 삭제
};

// ----- 순수 로직 + 프로젝트 스토어 (단위 테스트 대상은 lib.js 로 분리) -----
const lib = require("./lib");
const { slugify, triggerClause, detectJql, adfToText, adfSegments, toADF, mdToADF, buildReplyADF, maskCreds, applyCreds, normalizeRepos, cardRepos, REPO_LABEL_PREFIX, doneStatusList, effectiveDoneStatuses, clampReviewLoopMax, REVIEW_APPROVED_MARKER } = lib;
// repo 별 env 파일 경로(repo 전용 env 만 사용; 없으면 미복사 — run-jira 가 -f 로 확인)
function repoEnvFile(cfg, repoName) { return path.join(cfg.workDir || SCRIPTS_DIR, `work-${cfg.id}-${repoName}.env`); }
function repoEnvSrc(cfg, repoName) { return repoEnvFile(cfg, repoName); }
// 카드 전용 env 보관 위치(로컬 전용, gitignore). Jira 첨부 없이 이 디렉토리에서만 읽고 쓴다.
function cardEnvDir(cfg) { return cfg.cardEnvDir || path.join(cfg.workDir || SCRIPTS_DIR, "card-envs"); }
function cardEnvLocal(cfg, key) { return path.join(cardEnvDir(cfg), `${key}.env`); }
// run-jira-agent.sh 에 넘길 줄 형식: name<US>url<US>baseBranch<US>envSrc<US>envDest (US=\x1f, 빈 필드 보존)
// envSrcOverride 가 있으면(=카드 전용 env) 모든 repo 의 envSrc 로 사용
const reposToLines = (cfg, repos, envSrcOverride) => (repos || []).map((r) =>
  [r.name, r.url, r.baseBranch || "main", envSrcOverride || repoEnvSrc(cfg, r.name), r.envDest || cfg.envDest || ""].join("\x1f")
).join("\n");
const store = lib.createStore({
  projectsPath: PROJECTS_PATH, credsPath: PROJECT_CREDS_PATH,
  configPath: CONFIG_PATH, credPath: CRED_PATH, defaultConfig: DEFAULT_CONFIG,
});
const { listProjects, getProject, defaultProjectId, saveProject, removeProject, getProjectCreds, setProjectCreds } = store;

function projectEnvPath(cfg) {
  return cfg.envPath || path.join(cfg.workDir || SCRIPTS_DIR, `work-${cfg.id}.env`);
}
// 레거시 호환: 인자 없는 호출은 "첫 프로젝트"를 사용(기존 단일 프로젝트 UI 유지)
function getConfig(id) {
  const pid = id || defaultProjectId();
  return (pid && getProject(pid)) || { ...DEFAULT_CONFIG, id: "default" };
}
function getCreds(id) {
  const pid = id || defaultProjectId();
  return pid ? getProjectCreds(pid) : { ...lib.DEFAULT_CREDS };
}
// 요청에서 프로젝트 해석(?project=id 또는 body.project, 없으면 첫 프로젝트)
function resolveProject(req) {
  const id = (req.query && req.query.project) || (req.body && req.body.project) || defaultProjectId();
  const cfg = id && getProject(id);
  if (!cfg) { const e = new Error("프로젝트가 없습니다. 먼저 프로젝트를 등록하세요."); e.code = 404; throw e; }
  return { id: cfg.id, cfg, cred: getProjectCreds(cfg.id) };
}

const migratedId = store.migrateIfNeeded();
if (migratedId) console.log(`  마이그레이션: 기존 설정을 프로젝트 '${migratedId}' 로 가져왔습니다.`);

// ----- 실행 중인 루프 프로세스 추적 (pidfile 기반) -----
// 루프 동작이 바뀌면 이 버전을 올린다. 시작 시 버전이 다른(=구버전) 루프는 자동 재시작.
const LOOP_VERSION = "2";  // 2: 멀티 프로젝트(run-cycle.js) 순회
const loops = { plan: null, build: null, review: null };
const pidFile = (type) => path.join(SCRIPTS_DIR, `loop-${type}.pid`);
const verFile = (type) => path.join(SCRIPTS_DIR, `loop-${type}.ver`);
function readPid(type) {
  try { const pid = parseInt(fs.readFileSync(pidFile(type), "utf8").trim(), 10); return Number.isInteger(pid) ? pid : null; }
  catch { return null; }
}
function readVer(type) { try { return fs.readFileSync(verFile(type), "utf8").trim(); } catch { return null; } }
function isAlive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } }
// 카드 단위 중지용: pgrep -P 로 자식 PID 를 재귀 수집(macOS 에 /proc 없음). pid 자신은 미포함.
function descendantPids(pid) {
  const acc = [];
  const visit = (p) => {
    let kids = [];
    try { kids = execFileSync("pgrep", ["-P", String(p)], { encoding: "utf8" }).split(/\s+/).filter(Boolean).map(Number); } catch { kids = []; }
    for (const k of kids) { if (!acc.includes(k)) { acc.push(k); visit(k); } }
  };
  visit(pid);
  return acc;
}
function clearPid(type) { try { fs.unlinkSync(pidFile(type)); } catch {} try { fs.unlinkSync(verFile(type)); } catch {} }

// 프로젝트별 env (run-jira-agent.sh 에 주입). id 미지정 시 첫 프로젝트.
function scriptEnv(id) {
  const cfg = getConfig(id);
  const cred = getCreds(cfg.id);
  const env = { ...process.env };
  const repos = normalizeRepos(cfg);
  env.PROJECT_ID = cfg.id || "";
  env.WORK_DIR = cfg.workDir;
  const eng = lib.resolveEngine(cfg);   // 프로젝트 override → 없으면 전역 기본값
  env.ENGINE = eng.engine;
  env.MODEL = eng.model;
  env.REPO_URL = (repos[0] && repos[0].url) || cfg.repoUrl || "";   // 폴백용 첫 repo
  env.BASE_BRANCH = (repos[0] && repos[0].baseBranch) || cfg.baseBranch || "main";
  env.CARD_REPOS = reposToLines(cfg, repos);                         // 기본=전체 repo(카드 라벨로 좁혀짐)
  env.ASSIGNEE_EMAIL = cfg.assigneeEmail;
  env.ASSIGNEE_NAME = cfg.assigneeName;
  env.TRIGGER_MODE = cfg.triggerMode || "label";
  env.TRIGGER_LABEL = cfg.triggerLabel || "claude-work";
  env.TRIGGER_TEXT = cfg.triggerText;
  env.DONE_STATUS = effectiveDoneStatuses(cfg).join(",");   // doneStatus ∪ 매핑 완료(탐지 제외·게이트에 사용)
  env.PLANNED_LABEL = cfg.plannedLabel;
  env.ANSWERED_LABEL = cfg.answeredLabel || "claude-answered";
  env.FAILED_LABEL = cfg.failedLabel || "claude-failed";
  env.SKIP_LABEL = cfg.skipLabel || "claude-skip";
  env.PR_OPEN_LABEL = cfg.prOpenLabel || "claude-pr";
  env.MAX_RETRIES = String(cfg.maxRetries || 3);
  env.TEST_CMD = cfg.testCmd || "";
  env.BUILD_CMD = cfg.buildCmd || "";
  env.PROJECT_RULES_INSTR = lib.projectRulesInstr(cfg.agentRules);
  env.HISTORY_FILE = HISTORY_PATH;
  const ciWait = lib.reviewCiWaitMin(cfg);
  if (ciWait) env.REVIEW_LOOP_CI_WAIT_MIN = ciWait;
  env.PROJECT_KEY = cfg.projectKey || "";
  env.ENV_SRC = projectEnvPath(cfg);
  env.ENV_DEST_REL = cfg.envDest || "";
  env.CLONE_BASE = cfg.cloneBase || path.join(cfg.workDir, "repos");
  env.LOOP_INTERVAL = String(cfg.intervalSeconds || 3600);
  env.MAX_PARALLEL = String(cfg.maxParallel || 5);
  env.DASHBOARD_URL = `http://localhost:${PORT}`;
  if (cred.anthropicApiKey) env.ANTHROPIC_API_KEY = cred.anthropicApiKey;
  if (cred.openaiApiKey) env.OPENAI_API_KEY = cred.openaiApiKey;   // codex 엔진
  if (cred.geminiApiKey) env.GEMINI_API_KEY = cred.geminiApiKey;   // gemini 엔진
  if (cred.githubToken) { env.GH_TOKEN = cred.githubToken; env.GITHUB_TOKEN = cred.githubToken; }
  if (cred.slackWebhookUrl) env.SLACK_WEBHOOK_URL = cred.slackWebhookUrl;
  // 완료 내역을 설명 ADF 에 직접 append(이미지 보존)하기 위한 Jira REST 자격증명 — 단건 즉시 실행 경로에도 주입
  env.JIRA_SITE = cfg.jiraSite || "";
  // Atlassian MCP 의 cloudId — 프롬프트에 미리 박아 getAccessibleAtlassianResources 왕복을 없앤다.
  // UUID 를 설정했으면 그것을, 없으면 사이트 호스트명(그대로 cloudId 자리에 동작)을 쓴다.
  env.JIRA_CLOUD_ID = cfg.jiraCloudId || cfg.jiraSite || "";
  if (cred.atlassianEmail) env.ATLASSIAN_EMAIL = cred.atlassianEmail;
  if (cred.atlassianToken) env.ATLASSIAN_TOKEN = cred.atlassianToken;
  return env;
}

function startLoop(type) {
  const existing = readPid(type);
  if (isAlive(existing)) return { ok: false, message: `${type} 루프가 이미 실행 중입니다 (pid ${existing}).` };
  clearPid(type);
  const script = path.join(SCRIPTS_DIR, `loop-${type}.sh`);
  if (!fs.existsSync(script)) return { ok: false, message: `스크립트를 찾을 수 없습니다: ${script}` };
  const loopEnv = { ...process.env, DASHBOARD_URL: `http://localhost:${PORT}` };
  if (type === "review") loopEnv.REVIEW_LOOP_INTERVAL = String(getConfig().reviewIntervalSeconds || getConfig().intervalSeconds || 3600);
  const proc = spawn("bash", [script], { cwd: SCRIPTS_DIR, env: loopEnv, detached: true, stdio: "ignore" });
  fs.writeFileSync(pidFile(type), String(proc.pid));
  fs.writeFileSync(verFile(type), LOOP_VERSION);   // 버전 마커(구버전 자동 교체 판단용)
  loops[type] = { proc };
  proc.on("exit", () => {
    if (loops[type] && loops[type].proc === proc) loops[type] = null;
    if (readPid(type) === proc.pid) clearPid(type);
  });
  proc.unref();
  return { ok: true, pid: proc.pid };
}
function runOnce(type) {
  const script = path.join(SCRIPTS_DIR, `loop-${type}.sh`);
  if (!fs.existsSync(script)) return { ok: false, message: `스크립트를 찾을 수 없습니다: ${script}` };
  const proc = spawn("bash", [script], { cwd: SCRIPTS_DIR, env: { ...process.env, RUN_ONCE: "1", DASHBOARD_URL: `http://localhost:${PORT}` }, detached: true, stdio: "ignore" });
  proc.unref();
  return { ok: true, pid: proc.pid };
}
// 특정 카드 1건 즉시 실행(프로젝트 env 주입)
// opts: { reposLines, rework, reviewAfter, reviewLoopAfter, reviewLoopMax, reviewOnly, reworkOnly, resolveConflict }
function runCard(key, phase, stamp, projectId, opts) {
  const { reposLines, rework, reviewAfter, reviewLoopAfter, reviewLoopMax, reviewOnly, reworkOnly, resolveConflict, onExit } = opts || {};
  const isReview = phase === "review";   // review 는 run-review.sh(PR 자동 리뷰), 그 외는 run-jira-agent.sh
  const script = path.join(SCRIPTS_DIR, isReview ? "run-review.sh" : "run-jira-agent.sh");
  if (!fs.existsSync(script)) return { ok: false, message: `스크립트를 찾을 수 없습니다: ${script}` };
  const logPath = path.join(SCRIPTS_DIR, `loop-${phase}.log`);
  let fd;
  try {
    fd = fs.openSync(logPath, "a");
    const mode = resolveConflict ? "RESOLVE-CONFLICT" : rework ? "REWORK" : phase.toUpperCase();
    fs.writeSync(fd, `[${stamp}] (단건 즉시 실행) ${mode}${reviewLoopAfter ? ` +REVIEW-LOOP(최대 ${reviewLoopMax}회)` : ""}: ${key} [${projectId}]\n`);
  } catch (e) { return { ok: false, message: String(e.message || e) }; }
  const env = scriptEnv(projectId);
  if (reposLines != null) env.CARD_REPOS = reposLines;   // 카드 라벨로 좁힌 대상 repo
  if (rework) env.REWORK = "1";                          // 기존 PR 리뷰 반영 모드
  if (resolveConflict) env.RESOLVE_CONFLICT = "1";       // base 충돌 rebase 해소 + force-push 모드
  if (reworkOnly && reworkOnly.owner && reworkOnly.number != null) { env.REWORK_ONLY_OWNER = String(reworkOnly.owner); env.REWORK_ONLY_NUM = String(reworkOnly.number); }  // 개별 PR 반영
  if (reviewAfter) env.REVIEW_AFTER = "1";               // 리뷰 반영 후 이어서 재리뷰(run-review.sh)
  if (reviewLoopAfter) {                                 // PR 생성 후 승인까지 리뷰 루프 연속 진행(run-review-loop.sh)
    env.REVIEW_LOOP_AFTER = "1";
    env.REVIEW_LOOP_MAX = String(reviewLoopMax);
  }
  if (isReview) env.FORCE_REVIEW = "1";                  // 수동 review: 승인 마커 있어도 강제 재리뷰
  if (isReview && reviewOnly && reviewOnly.owner && reviewOnly.number != null) {  // 개별 PR 리뷰(사람 PR 포함)
    env.REVIEW_ONLY_OWNER = String(reviewOnly.owner); env.REVIEW_ONLY_NUM = String(reviewOnly.number);
  }
  const args = isReview ? [script, key] : [script, key, phase];
  const proc = spawn("bash", args, { cwd: SCRIPTS_DIR, env, detached: true, stdio: ["ignore", fd, fd] });
  try { fs.closeSync(fd); } catch {}
  // detached 라 대시보드를 껐다 켜면 후속 동작은 사라진다(살아 있는 동안만 이어붙인다).
  if (typeof onExit === "function") proc.on("exit", (code) => { try { onExit(code == null ? 1 : code); } catch {} });
  proc.unref();
  return { ok: true, pid: proc.pid };
}
// 리뷰 승인까지 반복(rework→재리뷰) 루프 — run-review-loop.sh 를 detached 로 실행.
// 진행 상태·중지는 <cloneBase>/.state/<KEY>.reviewloop.{lock,json,stop} 로 주고받는다.
function runReviewLoop(key, stamp, projectId, reposLines, owner, number, max) {
  const script = path.join(SCRIPTS_DIR, "run-review-loop.sh");
  if (!fs.existsSync(script)) return { ok: false, message: `스크립트를 찾을 수 없습니다: ${script}` };
  const logPath = path.join(SCRIPTS_DIR, "loop-review.log");
  let fd;
  try {
    fd = fs.openSync(logPath, "a");
    fs.writeSync(fd, `[${stamp}] (승인까지 루프) REVIEW-LOOP: ${key} ${owner}#${number} [${projectId}]\n`);
  } catch (e) { return { ok: false, message: String(e.message || e) }; }
  const env = scriptEnv(projectId);
  if (reposLines != null) env.CARD_REPOS = reposLines;
  if (max) env.REVIEW_LOOP_MAX = String(max);
  const proc = spawn("bash", [script, key, String(owner), String(number)], { cwd: SCRIPTS_DIR, env, detached: true, stdio: ["ignore", fd, fd] });
  try { fs.closeSync(fd); } catch {}
  proc.unref();
  return { ok: true, pid: proc.pid };
}
const stateDirOf = (cfg) => path.join(cfg.cloneBase || path.join(cfg.workDir || SCRIPTS_DIR, "repos"), ".state");
// 리뷰 승인 루프의 현재 상태(없으면 running:false). 죽은 PID 의 스테일 락은 정리한다.
function reviewLoopStatus(cfg, key) {
  const stateDir = stateDirOf(cfg);
  const lockDir = path.join(stateDir, `${key}.reviewloop.lock`);
  if (!fs.existsSync(lockDir)) return { running: false };
  let pid = null; try { pid = parseInt(fs.readFileSync(`${lockDir}.pid`, "utf8").trim(), 10); } catch {}
  if (!pid || !isAlive(pid)) {   // 스테일 락 정리
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
    for (const f of [`${lockDir}.pid`, `${lockDir}.phase`, path.join(stateDir, `${key}.reviewloop.json`), path.join(stateDir, `${key}.reviewloop.stop`)]) { try { fs.unlinkSync(f); } catch {} }
    return { running: false };
  }
  let st = {}; try { st = JSON.parse(fs.readFileSync(path.join(stateDir, `${key}.reviewloop.json`), "utf8")); } catch {}
  return { running: true, pid, stopping: fs.existsSync(path.join(stateDir, `${key}.reviewloop.stop`)), ...st };
}
function stopLoop(type) {
  const pid = readPid(type);
  if (!isAlive(pid)) { clearPid(type); loops[type] = null; return { ok: false, message: `${type} 루프가 실행 중이 아닙니다.` }; }
  try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
  clearPid(type); loops[type] = null;
  return { ok: true };
}
function loopStatus() {
  const out = {};
  for (const t of ["plan", "build", "review"]) {
    const pid = readPid(t);
    if (isAlive(pid)) {
      let startedAt = null;
      try { startedAt = fs.statSync(pidFile(t)).mtime.toISOString(); } catch {}
      out[t] = { running: true, pid, startedAt };
    } else { if (pid) clearPid(t); out[t] = { running: false }; }
  }
  return out;
}

// ----- Jira REST (프로젝트의 cfg/cred 사용) -----
function jiraAuth(cred) {
  if (!cred.atlassianEmail || !cred.atlassianToken) throw new Error("Atlassian 이메일/토큰이 설정되지 않았습니다.");
  return Buffer.from(`${cred.atlassianEmail}:${cred.atlassianToken}`).toString("base64");
}
async function jiraSearch(jql, cfg, cred, extraFields) {
  const auth = jiraAuth(cred);
  if (!cfg.jiraSite) throw new Error("Jira 사이트가 설정되지 않았습니다.");
  const res = await fetch(`https://${cfg.jiraSite}/rest/api/3/search/jql`, {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jql, fields: ["summary", "status", "labels", "assignee", "updated", ...(extraFields || [])], maxResults: 50 }),
  });
  if (!res.ok) throw new Error(`Jira ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}
async function jiraReq(method, urlPath, body, cfg, cred) {
  const auth = jiraAuth(cred);
  if (!cfg.jiraSite) throw new Error("Jira 사이트가 설정되지 않았습니다.");
  const res = await fetch(`https://${cfg.jiraSite}${urlPath}`, {
    method,
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json", Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const txt = await res.text();
  if (!res.ok) throw new Error(`Jira ${res.status}: ${txt.slice(0, 400)}`);
  return txt ? JSON.parse(txt) : {};
}
// 프로젝트 이슈 타입 메타 — 에픽 계층 타입(에픽·워크스트림 …)을 알아내려고 자주 부르므로 캐시한다.
// "메타 새로고침"(/api/jira/meta)은 force 로 캐시를 갱신한다.
const ISSUE_TYPE_TTL_MS = 5 * 60 * 1000;
const issueTypeCache = new Map();   // projectId -> { at, types }
async function projectIssueTypes(cfg, cred, force) {
  const hit = issueTypeCache.get(cfg.id);
  if (!force && hit && Date.now() - hit.at < ISSUE_TYPE_TTL_MS) return hit.types;
  if (!cfg.projectKey) throw new Error("프로젝트 키가 설정되지 않았습니다.");
  const proj = await jiraReq("GET", `/rest/api/3/project/${encodeURIComponent(cfg.projectKey)}`, null, cfg, cred);
  const types = (proj.issueTypes || []).map((t) => ({ id: t.id, name: t.name, subtask: !!t.subtask, hierarchyLevel: t.hierarchyLevel }));
  issueTypeCache.set(cfg.id, { at: Date.now(), types });
  return types;
}
// 이 프로젝트의 에픽 계층 타입과 표시 이름. 메타 조회에 실패해도 기본값으로 진행한다.
async function epicTypeInfo(cfg, cred, force) {
  let types = [];
  try { types = await projectIssueTypes(cfg, cred, force); } catch {}
  return { types, label: lib.epicTypeLabel(types) };
}

// ----- PR 병합(rebase) — gh CLI 결정적 실행 + Jira 완료 전환 -----
function ghEnv(cred) { const e = { ...process.env }; if (cred && cred.githubToken) { e.GH_TOKEN = cred.githubToken; e.GITHUB_TOKEN = cred.githubToken; } return e; }
function ownerRepo(url) { const m = String(url || "").replace(/\.git$/, "").match(/[:/]([^/:]+\/[^/]+?)$/); return m ? m[1] : null; }
function gh(args, cred) {
  return new Promise((resolve) => {
    execFile("gh", args, { env: ghEnv(cred), maxBuffer: 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: stdout || "", stderr: stderr || (err && err.message) || "" }));
  });
}
// 카드의 열린 PR 들에 코멘트 작성(gh pr comment) — 리뷰 반영 요청 전달용
async function commentCardPRs(key, repos, body, cred) {
  const posted = [], errors = [];
  for (const repo of repos) {
    const or = ownerRepo(repo.url);
    if (!or) { errors.push(`${repo.name}: url 파싱 실패`); continue; }
    const list = await gh(["pr", "list", "--repo", or, "--search", key, "--state", "open", "--json", "number,url"], cred);
    let prs = []; try { prs = JSON.parse(list.stdout || "[]"); } catch {}
    if (!list.ok) { errors.push(`${repo.name}: ${(list.stderr || "").slice(0, 120)}`); continue; }
    for (const pr of prs) {
      const r = await gh(["pr", "comment", String(pr.number), "--repo", or, "--body", body], cred);
      if (r.ok) posted.push(pr.url); else errors.push(`${repo.name} #${pr.number}: ${(r.stderr || "").trim().slice(0, 120)}`);
    }
  }
  return { posted, errors };
}
// 한 repo 의 이 이슈 관련 PR 들의 리뷰 내용(리뷰·PR 코멘트·인라인 코멘트) 조회 — 대시보드 표시용
async function repoPRReviews(repo, key, cred) {
  const or = ownerRepo(repo.url);
  if (!or) return [];
  const list = await gh(["pr", "list", "--repo", or, "--search", key, "--state", "all", "--json", "number,url,title,state,headRefName"], cred);
  let prs = []; try { prs = JSON.parse(list.stdout || "[]"); } catch {}
  const out = [];
  for (const pr of prs) {
    const v = await gh(["pr", "view", String(pr.number), "--repo", or, "--json", "reviews,comments"], cred);
    let d = {}; try { d = JSON.parse(v.stdout || "{}"); } catch {}
    const ic = await gh(["api", `repos/${or}/pulls/${pr.number}/comments?per_page=100`], cred);
    let inline = []; try { inline = JSON.parse(ic.stdout || "[]"); } catch {}
    out.push({
      repo: repo.name, owner: or, number: pr.number, url: pr.url, title: pr.title, state: pr.state, branch: pr.headRefName,
      reviews: (d.reviews || [])
        .filter((r) => (r.body && r.body.trim()) || (r.state && r.state !== "COMMENTED" && r.state !== "PENDING"))
        .map((r) => ({ author: (r.author && r.author.login) || "?", state: r.state || "", body: r.body || "", submittedAt: r.submittedAt || "" })),
      comments: (d.comments || []).map((c) => ({ author: (c.author && c.author.login) || "?", body: c.body || "", createdAt: c.createdAt || "" })),
      inline: (Array.isArray(inline) ? inline : []).map((c) => ({ author: (c.user && c.user.login) || "?", body: c.body || "", path: c.path || "", line: c.line || c.original_line || null, createdAt: c.created_at || "" })),
    });
  }
  return out;
}

// 카드 작업 폴더에서 러너 없이 남은 프로세스를 정리(SIGTERM, 5초 뒤 남은 것만 SIGKILL).
// 같은 카드의 러너가 살아 있으면 건너뛴다(lib-monitor.orphanTargets).
function cleanupOrphans(key) {
  let psOut = "";
  try { psOut = execFileSync("ps", ["-axo", "pid=,ppid=,pcpu=,rss=,etime=,command="], { encoding: "utf8", maxBuffer: 16 << 20 }); }
  catch (e) { return { ok: false, message: `ps 실패: ${e.message}`, killed: [] }; }
  const { runnerAlive, targets } = monitorLib.orphanTargets(monitorLib.parsePs(psOut), key, { excludePids: [process.pid] });
  if (runnerAlive) return { ok: false, runnerAlive: true, message: `${key} 러너가 실행 중이라 정리하지 않습니다`, killed: [] };
  const sent = monitorLib.killTargets(targets, "SIGTERM");
  if (sent.length) {
    console.log(`[orphans] ${key} 정리: ${targets.map((t) => `${t.label}(${t.pid})`).join(", ")}`);
    setTimeout(() => monitorLib.killTargets(targets.filter((t) => monitorLib.pidAlive(t.pid)), "SIGKILL"), 5000).unref();
  }
  return { ok: true, killed: targets.filter((t) => sent.includes(t.pid)) };
}

// 병합 완료된 카드의 clone 디렉토리(<repo이름>-<KEY>) 제거 — 작업 종료 후 디스크 정리. base 바로 아래 dir 만 안전 삭제.
// 지우기 전에 그 폴더에서 돌던 고아 프로세스(테스트 서버 등)부터 정리한다 — 폴더가 사라지면 경로로 찾을 근거만 남는다.
function removeCardClones(cfg, key) {
  const base = cfg.cloneBase || path.join(cfg.workDir || SCRIPTS_DIR, "repos");
  const removed = [], errors = [];
  if (fs.existsSync(path.join(base, ".state", `${key}.lock`))) return { removed, errors: ["처리 중(lock) — clone 제거 생략"] };
  try { cleanupOrphans(key); } catch (e) { console.warn(`[orphans] ${key} 정리 실패:`, e.message); }
  let entries = [];
  try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return { removed, errors }; }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === ".state" || !ent.name.endsWith(`-${key}`)) continue;
    const dir = path.join(base, ent.name);
    if (path.dirname(path.resolve(dir)) !== path.resolve(base)) continue;   // 경로 안전성: base 직속만
    try { fs.rmSync(dir, { recursive: true, force: true }); removed.push(ent.name); }
    catch (e) { errors.push(`${ent.name}: ${(e && e.message) || e}`); }
  }
  cleanCardDocker(cfg, key);
  return { removed, errors };
}

// 끝난 카드가 띄운 Docker 자원(컨테이너 · 볼륨 · 카드 태그 이미지)을 내린다. docker 가 느리거나 꺼져 있어도
// 완료 처리를 붙잡지 않도록 기다리지 않는다.
function cleanCardDocker(cfg, key) {
  dockerLib.cleanCard(key, dockerLib.parseAliases(cfg && cfg.dockerNameAliases)).then((r) => {
    if (!r.ok) return console.warn(`[docker] ${key} 정리 건너뜀: ${r.error}`);
    if (r.containers || r.volumes || r.images || r.errors.length) {
      console.log(`[docker] ${key} 정리: 컨테이너 ${r.containers} · 볼륨 ${r.volumes} · 이미지 ${r.images}${r.errors.length ? ` (실패 ${r.errors.length}: ${r.errors[0]})` : ""}`);
    }
  }).catch((e) => console.warn(`[docker] ${key} 정리 오류:`, e.message));
}

// 하루 정리의 Docker 몫: 완료됐거나 clone 보관 일수 넘게 움직임이 없는 카드의 자원 + 익명 볼륨 · 빌드 캐시.
async function runDockerSweep({ dryRun } = {}) {
  const active = new Set();
  let staleDays = 0;
  for (const t of retentionTargets()) {
    const stateDir = path.join(t.base, ".state");
    let names = [];
    try { names = fs.readdirSync(stateDir); } catch {}
    for (const k of retentionActiveKeys(stateDir, names).active) active.add(k);
    staleDays = Math.max(staleDays, t.cloneDays || 0);
  }
  const aliases = new Map(listProjects().map((p) => [p.id, dockerLib.parseAliases((getProject(p.id) || {}).dockerNameAliases)]));
  return dockerLib.sweep({ history: readHistoryLines(), active, staleDays, aliasesOf: (id) => aliases.get(id) || [], dryRun });
}

// ----- 오래된 작업 정리(보관 기간) -----
// cloneBase 를 공유하는 프로젝트는 한 번만 정리하고, 보관 일수는 그중 가장 긴 값(하나라도 0 이면 끔)을 쓴다.
const RETENTION_SCAN_MS = 24 * 3600 * 1000;
let lastRetention = null;

function retentionTargets() {
  const byBase = new Map();
  for (const p of listProjects()) {
    const cfg = getProject(p.id);
    if (!cfg) continue;
    const base = path.resolve(cfg.cloneBase || path.join(cfg.workDir || SCRIPTS_DIR, "repos"));
    const cur = byBase.get(base) || { base, projects: [], retentionDays: null, cloneDays: null };
    const rd = lib.clampRetentionDays(cfg.retentionDays, lib.RETENTION_DAYS_DEFAULT);
    const cd = lib.clampRetentionDays(cfg.cloneRetentionDays, lib.CLONE_RETENTION_DAYS_DEFAULT);
    cur.retentionDays = cur.retentionDays == null ? rd : (rd === 0 || cur.retentionDays === 0 ? 0 : Math.max(cur.retentionDays, rd));
    cur.cloneDays = cur.cloneDays == null ? cd : (cd === 0 || cur.cloneDays === 0 ? 0 : Math.max(cur.cloneDays, cd));
    cur.projects.push(p.id);
    byBase.set(base, cur);
  }
  return [...byBase.values()];
}

// 지금 손대면 안 되는 카드: 락·결정 대기가 있거나, 끝나지 않은 에픽의 태스크·워커인 카드.
function retentionActiveKeys(stateDir, names) {
  const active = new Set(), epicStatus = {};
  for (const n of names) {
    const k = lib.stateFileKey(n);
    if (!k) continue;
    if (/\.(lock|review\.lock|reviewloop\.lock|epic\.lock|lock\.pid|lock\.phase)$/.test(n) || n.endsWith(".decision.json")) active.add(k);
    if (n === `${k}.epic.json`) {
      const d = lib.readJson(path.join(stateDir, n), null);
      if (!d) { active.add(k); continue; }
      epicStatus[k] = d.status || "";
      if (!["done", "stopped"].includes(d.status)) for (const t of [...(d.tasks || []), ...(d.workers || [])]) if (t && t.key) active.add(t.key);
    }
  }
  return { active, epicStatus };
}

function readHistoryLines() {
  try {
    return fs.readFileSync(HISTORY_PATH, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

function diskKb(p) {
  try { return parseInt(execFileSync("du", ["-sk", p], { encoding: "utf8", timeout: 120000 }).split(/\s/)[0], 10) || 0; } catch { return 0; }
}

// 로그 앞부분(cutoff 이전)을 제자리에서 잘라낸다. 루프가 >> 로 붙여 쓰는 중이라 파일을 바꿔치기하지 않고
// 같은 inode 에 다시 쓴 뒤 truncate 한다(읽은 뒤 새로 붙은 내용까지 함께 옮긴다).
function trimLogInPlace(file, cutoffMs, dryRun) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return 0; }
  const off = lib.logTrimOffset(text, cutoffMs);
  if (off <= 0) return 0;
  const cutBytes = Buffer.byteLength(text.slice(0, off));
  if (dryRun) return cutBytes;
  const fd = fs.openSync(file, "r+");
  try {
    const size = fs.fstatSync(fd).size;
    const rest = Buffer.alloc(size - cutBytes);
    fs.readSync(fd, rest, 0, rest.length, cutBytes);
    fs.writeSync(fd, rest, 0, rest.length, 0);
    fs.ftruncateSync(fd, rest.length);
  } finally { fs.closeSync(fd); }
  return cutBytes;
}

function runRetention({ dryRun } = {}) {
  const now = Date.now();
  const history = readHistoryLines();
  const result = { at: new Date(now).toISOString(), dryRun: !!dryRun, bases: [], logs: [], logFiles: [], console: null, totalKb: 0 };
  let logDays = 0;
  for (const t of retentionTargets()) {
    const stateDir = path.join(t.base, ".state");
    const out = { base: t.base, projects: t.projects, retentionDays: t.retentionDays, cloneDays: t.cloneDays, clones: [], stateFiles: 0, stateKb: 0, errors: [] };
    result.bases.push(out);
    if (t.retentionDays > 0) logDays = Math.max(logDays, t.retentionDays);
    if (!t.retentionDays && !t.cloneDays) continue;
    let names = [], dirs = [];
    try { names = fs.readdirSync(stateDir); } catch {}
    try { dirs = fs.readdirSync(t.base, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== ".state").map((e) => e.name); } catch {}
    const mt = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return NaN; } };
    const { active, epicStatus } = retentionActiveKeys(stateDir, names);
    const plan = lib.retentionPlan({
      now, retentionDays: t.retentionDays, cloneDays: t.cloneDays, history, active, epicStatus,
      stateEntries: names.map((n) => ({ name: n, mtimeMs: mt(path.join(stateDir, n)) })),
      clones: dirs.filter((n) => lib.cloneDirKey(n)).map((n) => ({ name: n, mtimeMs: mt(path.join(t.base, n)) })),
    });
    for (const c of plan.clonesRemove) {
      const dir = path.join(t.base, c.name);
      const kb = diskKb(dir);
      if (!dryRun) {
        if (fs.existsSync(path.join(stateDir, `${c.key}.lock`))) { out.errors.push(`${c.name}: 처리 중(lock)`); continue; }
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { out.errors.push(`${c.name}: ${e.message}`); continue; }
      }
      out.clones.push({ ...c, kb });
      result.totalKb += kb;
    }
    for (const n of plan.stateRemove) {
      const p = path.join(stateDir, n);
      if (path.dirname(path.resolve(p)) !== path.resolve(stateDir)) continue;   // .state 직속만
      const kb = diskKb(p);
      if (!dryRun) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { out.errors.push(`${n}: ${e.message}`); continue; } }
      out.stateFiles += 1; out.stateKb += kb; result.totalKb += kb;
    }
  }
  if (logDays > 0) {
    const cutoff = now - logDays * 86400000;
    let files = [];
    try { files = fs.readdirSync(SCRIPTS_DIR).filter((f) => /^loop-.*\.log$/.test(f)); } catch {}
    for (const f of files) {
      try {
        const bytes = trimLogInPlace(path.join(SCRIPTS_DIR, f), cutoff, dryRun);
        if (bytes > 0) { result.logs.push({ file: f, kb: Math.round(bytes / 1024) }); result.totalKb += Math.round(bytes / 1024); }
      } catch (e) { result.logs.push({ file: f, error: e.message }); }
    }
  }
  if (logDays > 0) {
    // 카드별 claude 실행 로그(agent-logs)와 대시보드 서버 로그(server-*.log) — 기록 보관 일수가 지난 파일을 지운다.
    const active = new Set();
    for (const t of retentionTargets()) {
      let names = [];
      try { names = fs.readdirSync(path.join(t.base, ".state")); } catch {}
      for (const k of retentionActiveKeys(path.join(t.base, ".state"), names).active) active.add(k);
    }
    const dirs = new Set([path.join(SCRIPTS_DIR, "agent-logs")]);
    for (const p of listProjects()) { const cfg = getProject(p.id); if (cfg && cfg.workDir) dirs.add(path.join(cfg.workDir, "agent-logs")); }
    const sweep = (dir, opts, label) => {
      let entries = [];
      try { entries = fs.readdirSync(dir).map((n) => { try { return { name: n, mtimeMs: fs.statSync(path.join(dir, n)).mtimeMs, size: fs.statSync(path.join(dir, n)).size }; } catch { return null; } }).filter(Boolean); } catch { return; }
      const pick = new Set(lib.oldLogFiles({ now, days: logDays, entries, ...opts }));
      let n = 0, bytes = 0;
      for (const e of entries) {
        if (!pick.has(e.name)) continue;
        if (!dryRun) { try { fs.unlinkSync(path.join(dir, e.name)); } catch { continue; } }
        n += 1; bytes += e.size;
      }
      if (n) { result.logFiles.push({ dir: label, files: n, kb: Math.round(bytes / 1024) }); result.totalKb += Math.round(bytes / 1024); }
    };
    for (const d of dirs) sweep(d, { match: /\.log$/, keyOf: lib.agentLogKey, active }, path.relative(SCRIPTS_DIR, d) || d);
    sweep(ROOT, { match: /^server-[\d-]+\.log$/ }, "dashboard/server-*.log");
  }
  // 보관된 콘솔 대화 — 마지막 활동 후 CONSOLE_RETENTION_DAYS 일(기본 7, 0=끔)이 지나면 지운다.
  try {
    const cd = lib.clampRetentionDays(process.env.CONSOLE_RETENTION_DAYS, lib.CONSOLE_RETENTION_DAYS_DEFAULT);
    const r = consoleApp.hub.purgeArchived({ olderThanMs: cd * 86400000, dryRun });
    result.console = { days: cd, removed: r.removed.length, kb: Math.round(r.bytes / 1024) };
    result.totalKb += result.console.kb;
  } catch (e) { result.console = { removed: 0, error: e.message }; }
  try { result.tmp = runTmpClean({ dryRun }); result.totalKb += result.tmp.freedKb; } catch (e) { result.tmp = { removed: 0, errors: [e.message] }; }
  if (!dryRun) lastRetention = result;
  return result;
}

// 임시 폴더 정리 — 프로젝트들이 준 접두사를 합쳐, 지금 어떤 프로세스도 쓰지 않는 오래된 항목만 지운다.
function tmpCleanTargets() {
  const prefixes = new Set();
  let hours = 0;
  for (const p of listProjects()) {
    const cfg = getProject(p.id);
    if (!cfg) continue;
    const ps = lib.parseTmpPrefixes(cfg.tmpCleanPrefixes);
    if (!ps.length) continue;
    ps.forEach((x) => prefixes.add(x));
    const h = Number(cfg.tmpRetentionHours);
    hours = Math.max(hours, Number.isFinite(h) && h > 0 ? h : lib.TMP_RETENTION_HOURS_DEFAULT);
  }
  return { prefixes: [...prefixes], hours };
}

function diskFreeKb(dir) {
  try { const st = fs.statfsSync(dir); return Math.round((st.bavail * st.bsize) / 1024); } catch { return null; }
}

function runTmpClean({ dryRun } = {}) {
  const dir = os.tmpdir();
  const { prefixes, hours } = tmpCleanTargets();
  const out = { dir, prefixes, hours, removed: 0, held: 0, freedKb: 0, errors: [] };
  if (!prefixes.length || !hours) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir).map((n) => { try { return { name: n, mtimeMs: fs.lstatSync(path.join(dir, n)).mtimeMs }; } catch { return null; } }).filter(Boolean); } catch (e) { out.errors.push(e.message); return out; }
  let psText = "";
  try { psText = execFileSync("ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 64 << 20 }); } catch (e) { out.errors.push(`ps 실패: ${e.message}`); return out; }   // 누가 쓰는지 모르면 지우지 않는다
  const held = lib.tmpHeldNames(psText, dir);
  out.held = held.filter((n) => prefixes.some((p) => n.startsWith(p))).length;
  const names = lib.tmpCleanPlan({ now: Date.now(), hours, prefixes, entries, held });
  if (dryRun) { out.removed = names.length; return out; }
  const before = diskFreeKb(dir);
  for (const n of names) {
    const p = path.join(dir, n);
    if (path.dirname(path.resolve(p)) !== path.resolve(dir)) continue;
    try { fs.rmSync(p, { recursive: true, force: true }); out.removed += 1; } catch (e) { if (out.errors.length < 5) out.errors.push(`${n}: ${e.message}`); }
  }
  const after = diskFreeKb(dir);
  if (before != null && after != null) out.freedKb = Math.max(0, after - before);
  return out;
}

function fmtKb(kb) { return kb >= 1048576 ? `${(kb / 1048576).toFixed(1)}GB` : kb >= 1024 ? `${Math.round(kb / 1024)}MB` : `${kb}KB`; }

function retentionSummary(r) {
  const clones = r.bases.reduce((a, b) => a + b.clones.length, 0);
  const files = r.bases.reduce((a, b) => a + b.stateFiles, 0);
  const errs = r.bases.reduce((a, b) => a + b.errors.length, 0);
  const days = r.bases.map((b) => `기록 ${b.retentionDays || "끔"}${b.retentionDays ? "일" : ""} · clone 완료 후 ${b.cloneDays || "끔"}${b.cloneDays ? "일" : ""}`)[0] || "";
  const tmp = (r.tmp && r.tmp.removed) || 0;
  const d = r.docker && r.docker.ok ? r.docker : null;
  const docker = d ? d.containers + d.volumes + d.images : 0;
  const dockerLine = d && (docker || (d.pruned || []).length)
    ? `\n• Docker: 카드 ${d.cards.length}장 · 컨테이너 ${d.containers} · 볼륨 ${d.volumes} · 이미지 ${d.images}${(d.pruned || []).length ? ` · 비움 ${d.pruned.join(", ")}` : ""}${d.errors.length ? ` (실패 ${d.errors.length}건)` : ""}` : "";
  const logFiles = (r.logFiles || []).reduce((a, x) => a + x.files, 0);
  const consoleN = (r.console && r.console.removed) || 0;
  return { clones, files, tmp, docker, logs: r.logs.filter((l) => l.kb).length, logFiles, console: consoleN, errors: errs, total: fmtKb(r.totalKb),
    text: `🧹 오래된 작업 정리 — clone ${clones}개 · 기록 ${files}개 · 임시 ${tmp}개 · 로그 ${r.logs.filter((l) => l.kb).length}개 잘라냄 · 로그 파일 ${logFiles}개 · 콘솔 대화 ${consoleN}개, 합계 ${fmtKb(r.totalKb)}${errs ? ` (실패 ${errs}건)` : ""}${days ? `\n• 보관: ${days}` : ""}${dockerLine}` };
}

async function scheduledRetention() {
  const r = runRetention({});
  try { r.docker = await runDockerSweep({}); } catch (e) { r.docker = { ok: false, error: e.message }; }
  const s = retentionSummary(r);
  console.log(`[retention] ${s.text.split("\n")[0]}`);
  if (!s.clones && !s.files && !s.logs && !s.tmp && !s.docker) return;
  const sent = new Set();
  for (const b of r.bases) {
    if (!b.clones.length && !b.stateFiles && !s.tmp && !s.docker) continue;
    const pid = b.projects.find((id) => (getProjectCreds(id) || {}).slackWebhookUrl);
    const url = pid && getProjectCreds(pid).slackWebhookUrl;
    if (!url || sent.has(url)) continue;
    sent.add(url);
    try { await fetch(url, { method: "POST", headers: { "Content-type": "application/json" }, body: JSON.stringify({ text: s.text }), signal: AbortSignal.timeout(10000) }); } catch {}
  }
}

// 이슈를 완료 상태로 전환(설정한 완료 상태명 우선순위대로 시도, 없으면 Done 카테고리 transition)
async function transitionToDone(key, cfg, cred) {
  const t = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, null, cfg, cred);
  const trs = t.transitions || [];
  let tr = null;
  for (const name of effectiveDoneStatuses(cfg)) { tr = trs.find((x) => x.to && x.to.name === name); if (tr) break; }  // doneStatus(주 완료) → 매핑 완료 순으로 전환 시도
  if (!tr) tr = trs.find((x) => x.to && x.to.statusCategory && x.to.statusCategory.key === "done");
  if (!tr) throw new Error(`완료로 가는 transition 없음(가능: ${trs.map((x) => x.name).join(", ")})`);
  await jiraReq("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: tr.id } }, cfg, cred);
  return tr.to.name;
}
// statusStageMap 에서 특정 단계(stage)로 매핑된 Jira 상태로 전환(best-effort). 매핑/전환 없으면 null.
async function transitionToStageStatus(key, cfg, cred, stage) {
  const names = Object.entries((cfg && cfg.statusStageMap) || {}).filter(([, v]) => v === stage).map(([k]) => k);
  if (!names.length) return null;
  const t = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, null, cfg, cred);
  const trs = t.transitions || [];
  let tr = null;
  for (const name of names) { tr = trs.find((x) => x.to && x.to.name === name); if (tr) break; }
  if (!tr) return null;
  await jiraReq("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: tr.id } }, cfg, cred);
  return tr.to.name;
}
// 카드 전용 env: 로컬 card-envs/<KEY>.env 만 읽는다(Jira 폴백 없음). 없으면 null → repo 전용 env 사용.
function resolveCardEnv(key, cfg) {
  const p = cardEnvLocal(cfg, key);
  return fs.existsSync(p) ? p : null;
}
async function jiraAttach(issueKey, filename, dataBase64, contentType, cfg, cred) {
  const auth = jiraAuth(cred);
  const buf = Buffer.from(String(dataBase64).replace(/^data:[^;]+;base64,/, ""), "base64");
  const form = new FormData();
  form.append("file", new Blob([buf], { type: contentType || "application/octet-stream" }), filename || "attachment");
  const res = await fetch(`https://${cfg.jiraSite}/rest/api/3/issue/${encodeURIComponent(issueKey)}/attachments`, {
    method: "POST", headers: { Authorization: `Basic ${auth}`, "X-Atlassian-Token": "no-check" }, body: form,
  });
  const txt = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${txt.slice(0, 200)}`);
}
// 선택 엔진(claude|codex|gemini)으로 헤드리스 1회 실행. eng={engine,model} 는 lib.resolveEngine 결과.
function llmArgv(prompt, eng) {
  const model = (eng && eng.model) || "";
  switch ((eng && eng.engine) || "claude") {
    case "codex":  return ["codex", ["exec", ...(model ? ["-m", model] : []), prompt]];
    case "gemini": return ["gemini", [...(model ? ["-m", model] : []), "-p", prompt]];
    default:       return ["claude", ["-p", ...(model ? ["--model", model] : []), prompt]];
  }
}
function runClaude(prompt, cred, eng = null, timeoutMs = 120000) {
  const [bin, args] = llmArgv(prompt, eng || {});
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    if (cred && cred.anthropicApiKey) env.ANTHROPIC_API_KEY = cred.anthropicApiKey;
    if (cred && cred.openaiApiKey) env.OPENAI_API_KEY = cred.openaiApiKey;
    if (cred && cred.geminiApiKey) env.GEMINI_API_KEY = cred.geminiApiKey;
    let child;
    try { child = spawn(bin, args, { env }); }
    catch (e) { return reject(new Error(`${bin} 실행 실패: ` + e.message)); }
    let out = "", err = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} reject(new Error(`${bin} 응답 시간 초과`)); }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => { clearTimeout(timer); reject(new Error(`${bin} 실행 실패(설치/PATH/로그인 확인): ` + e.message)); });
    child.on("close", (code) => { clearTimeout(timer); code === 0 ? resolve(out.trim()) : reject(new Error(`${bin} 종료 코드 ${code}: ${err.slice(0, 300)}`)); });
  });
}

// ADF/트리거/detectJql 등 순수 로직은 lib.js 에서 가져옴(상단 destructure).
const fail = (res, e) => res.status(e && e.code === 404 ? 404 : 500).json({ ok: false, message: String((e && e.message) || e) });

// =============================== API ROUTES ==================================
app.get("/api/health", (req, res) => res.json({ ok: true }));

// ----- 프로젝트 관리 -----
app.get("/api/projects", (req, res) => res.json({ ok: true, projects: listProjects(), defaultId: defaultProjectId() }));
// toolchains(레포별 도구 분석 결과)는 서버가 관리한다 — 화면이 들고 있던 옛 값으로 덮지 않게 저장 본문에서 뺀다.
const withoutServerFields = (b) => { const { toolchains, ...rest } = b || {}; return rest; };
app.post("/api/projects", (req, res) => {
  const saved = saveProject(withoutServerFields(req.body));
  const analyzing = projectToolchains.onProjectSaved(saved.id);
  res.json({ ok: true, project: getProject(saved.id) || saved, analyzing });
});
app.delete("/api/projects/:id", (req, res) => { removeProject(req.params.id); res.json({ ok: true }); });
app.get("/api/projects/:id/credentials", (req, res) => {
  if (!getProject(req.params.id)) return res.status(404).json({ ok: false, message: "프로젝트 없음" });
  res.json(maskCreds(getProjectCreds(req.params.id)));
});
app.post("/api/projects/:id/credentials", (req, res) => {
  if (!getProject(req.params.id)) return res.status(404).json({ ok: false, message: "프로젝트 없음" });
  setProjectCreds(req.params.id, applyCreds(getProjectCreds(req.params.id), req.body || {}));
  res.json({ ok: true });
});

// ----- 레거시 호환: 첫 프로젝트 대상 (기존 단일 프로젝트 UI 유지) -----
app.get("/api/config", (req, res) => res.json(getConfig()));
app.post("/api/config", (req, res) => {
  const id = defaultProjectId();
  const body = req.body || {};
  const saved = id ? saveProject({ ...withoutServerFields(body), id }) : saveProject({ name: body.projectKey || "기본 프로젝트", ...withoutServerFields(body) });
  const analyzing = projectToolchains.onProjectSaved(saved.id);
  res.json({ ok: true, config: getProject(saved.id) || saved, analyzing });
});
app.get("/api/credentials", (req, res) => res.json(maskCreds(getCreds())));
app.post("/api/credentials", (req, res) => {
  const id = defaultProjectId();
  if (!id) return res.status(400).json({ ok: false, message: "프로젝트를 먼저 등록하세요." });
  setProjectCreds(id, applyCreds(getProjectCreds(id), req.body || {}));
  res.json({ ok: true });
});

// ----- 루프 제어 -----
app.get("/api/loops/status", (req, res) => res.json(loopStatus()));
app.post("/api/loops/:type/start", (req, res) => {
  if (!["plan", "build", "review"].includes(req.params.type)) return res.status(400).json({ ok: false, message: "type 오류" });
  res.json(startLoop(req.params.type));
});
app.post("/api/loops/:type/stop", (req, res) => {
  if (!["plan", "build", "review"].includes(req.params.type)) return res.status(400).json({ ok: false, message: "type 오류" });
  res.json(stopLoop(req.params.type));
});
app.post("/api/loops/:type/run-once", (req, res) => {
  if (!["plan", "build", "review"].includes(req.params.type)) return res.status(400).json({ ok: false, message: "type 오류" });
  res.json(runOnce(req.params.type));
});

// 특정 카드 1건 즉시 실행
app.post("/api/cards/:key/run", async (req, res) => {
  const key = req.params.key;
  {
    const off = lib.disabledMessage(getProject(String((req.query && req.query.project) || (req.body && req.body.project) || defaultProjectId() || "")));
    if (off) return res.json({ ok: false, message: off });
  }
  const b = req.body || {};
  const phase = b.phase;
  const rework = !!b.rework;
  const resolveConflict = !!b.resolveConflict;   // base 충돌 rebase 해소 모드(build 스크립트, force-push)
  // 개발→PR 후 승인까지 리뷰 루프 연속 진행 — 새 PR 을 만드는 build 단건 실행에서만 의미가 있다.
  const reviewLoopAfter = !!b.reviewLoopAfter && phase === "build" && !rework && !resolveConflict;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  if (!["plan", "build", "review"].includes(phase)) return res.status(400).json({ ok: false, message: "phase 는 plan|build|review" });
  try {
    const { id, cfg, cred } = resolveProject(req);
    // rework·충돌해소는 개별 PR(owner/number) 대상 → 그 PR 의 repo 로 한정
    const reworkOnly = ((rework || resolveConflict) && b.reworkOwner && b.reworkNumber != null) ? { owner: b.reworkOwner, number: String(b.reworkNumber) } : null;
    let reposLines = null, repos = [];
    try {
      // review·개별 PR rework 는 연동 PR 이 어느 repo 에 있든 찾도록 전 repo, 그 외 build 는 카드 대상(라벨) repo
      if (phase === "review" || reworkOnly) { repos = normalizeRepos(cfg); }
      else { const issue = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=labels`, null, cfg, cred); repos = cardRepos(cfg, (issue.fields && issue.fields.labels) || []); }
      // 개별 PR rework: 그 PR 의 repo 로 한정(그 repo 만 clone)
      if (reworkOnly) { const m = repos.filter((r) => ownerRepo(r.url) === reworkOnly.owner); if (m.length) repos = m; }
      const cardEnv = resolveCardEnv(key, cfg);   // 카드 전용 env(로컬) → 있으면 우선
      reposLines = reposToLines(cfg, repos, cardEnv);
    } catch { reposLines = null; } // 조회 실패 시 scriptEnv 기본(전체 repo) 사용
    // rework: 메모가 있으면 PR 코멘트로 남김(반영 요청) — claude 가 PR 코멘트를 읽어 반영
    if (rework && String(b.memo || "").trim()) {
      const body = `[리뷰 반영 요청]\n${b.memo}`;
      if (reworkOnly) {
        const r = await gh(["pr", "comment", reworkOnly.number, "--repo", reworkOnly.owner, "--body", body], cred);
        if (!r.ok) return res.json({ ok: false, message: `PR 코멘트 실패: ${(r.stderr || "").slice(0, 160)}` });
      } else {
        const target = repos.length ? repos : cardRepos(cfg, []);
        const { posted, errors } = await commentCardPRs(key, target, body, cred);
        if (!posted.length) return res.json({ ok: false, message: "PR 코멘트 실패(열린 PR 없음/권한): " + (errors[0] || "") });
      }
    }
    const reviewOnly = (b.reviewOwner && b.reviewNumber != null) ? { owner: b.reviewOwner, number: b.reviewNumber } : null;
    const reviewLoopMax = clampReviewLoopMax(b.reviewLoopMax, cfg);
    res.json({
      ...runCard(key, phase, new Date().toISOString(), id, {
        reposLines, rework, reviewAfter: !!b.reviewAfter, reviewLoopAfter, reviewLoopMax, reviewOnly, reworkOnly, resolveConflict,
      }),
      reviewLoopAfter, ...(reviewLoopAfter ? { reviewLoopMax } : {}),
    });
  } catch (e) { fail(res, e); }
});

// base 충돌 해소 → 재푸시 → 재리뷰. 카드 상세·연속 개발 패널·Slack 버튼이 함께 쓰는 경로.
// body { owner, number, epic? }
//  · epic 이 '병합 대기' 중이면 러너에게 요청 파일로 넘긴다 — 밖에서 따로 돌리면 카드 락이 부딪히고,
//    해소 뒤의 승인 무효화·재리뷰·재병합을 러너가 모른 채 지나간다.
//  · 그 외에는 여기서 단건 실행하고(REVIEW_LOOP_AFTER=1 로 재리뷰까지 이어짐), 에픽이 멈춰 있으면
//    실행이 끝난 뒤 그 에픽을 이어서 진행시킨다.
app.post("/api/cards/:key/resolve-conflict", async (req, res) => {
  const key = req.params.key;
  {
    const off = lib.disabledMessage(getProject(String((req.query && req.query.project) || (req.body && req.body.project) || defaultProjectId() || "")));
    if (off) return res.json({ ok: false, message: off });
  }
  const b = req.body || {};
  const owner = String(b.owner || "").trim();
  const number = String(b.number == null ? "" : b.number).trim();
  const epic = /^[A-Z][A-Z0-9]+-[0-9]+$/.test(String(b.epic || "")) ? String(b.epic) : "";
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  if (!/^[\w.-]+\/[\w.-]+$/.test(owner) || !/^[0-9]+$/.test(number)) return res.status(400).json({ ok: false, message: "owner(OWNER/REPO)·number 를 지정하세요." });
  try {
    const { id, cfg, cred } = resolveProject(req);
    if (epic) {
      const st = epicRunStatus(cfg, epic);
      // 요청 파일을 읽을 줄 아는 러너인지: 충돌 처리를 아는 러너만 병합 대기 폴링에서 conflictState 를 쓴다.
      // 이 구분이 없으면 코드 업데이트 전에 뜬 러너에게 요청을 넘겨놓고 '요청했습니다' 라고 답한 뒤
      // 아무 일도 일어나지 않는다(러너는 그 파일을 영영 읽지 않는다).
      const runnerKnowsConflict = st.conflictState !== undefined;
      // 동시 실행이면 단계는 카드마다 다르다 — 요청한 카드의 단계로 판정한다(예전 상태 파일은 대표 카드 하나).
      // 러너가 지금 잡고 있지 않은 카드면 아래에서 직접 실행한다(카드 락이 중복 실행을 막는다).
      const w = (Array.isArray(st.workers) && st.workers.find((x) => x && x.key === key)) || null;
      const cardStep = w ? w.step : st.step;
      const runnerOwns = !Array.isArray(st.workers) || !!w;
      if (st.running && runnerOwns && cardStep === "await-merge" && runnerKnowsConflict) {
        writeConflictRequest(cfg, epic, { key, owner, number, requestedAt: new Date().toISOString() });
        return res.json({ ok: true, queued: true, message: `${owner}#${number} 충돌 해소를 연속 개발 러너에 요청했습니다(병합 대기 폴링에서 바로 처리).` });
      }
      // 구버전 러너가 병합 대기 중이면 여기서 직접 실행한다 — 폴링만 하는 단계라 카드 락이 비어 있다.
      if (st.running && runnerOwns && cardStep !== "await-merge") {
        return res.json({ ok: false, message: `연속 개발이 ${w ? `${key} 를 ` : ""}'${cardStep || "실행"}' 단계 실행 중입니다. 그 단계가 끝난 뒤(또는 중지 후) 다시 눌러주세요.` });
      }
    }
    // 충돌 상태일 때만 기존 승인을 무효화한다 — rebase 로 코드가 바뀌므로 그 승인은 더 이상 유효하지 않다.
    // (충돌이 아니면 아무것도 안 바뀔 수 있으니 승인을 건드리지 않는다)
    let superseded = 0;
    const view = await gh(["pr", "view", number, "--repo", owner, "--json", "mergeable"], cred);
    let mergeable = "UNKNOWN";
    if (view.ok) { try { mergeable = (JSON.parse(view.stdout || "{}") || {}).mergeable || "UNKNOWN"; } catch {} }
    if (mergeable === "CONFLICTING") superseded = await supersedeApprovalPR(cfg, cred, owner, number, lib.REVIEW_SUPERSEDED_CONFLICT, "base 충돌을 rebase 로 해소해 코드가 바뀌므로");
    // 대상 PR 의 repo 로만 좁힌다(다른 repo 를 clone·수정하지 않도록)
    let reposLines = null;
    try {
      const repos = normalizeRepos(cfg).filter((r) => ownerRepo(r.url) === owner);
      if (repos.length) reposLines = reposToLines(cfg, repos, resolveCardEnv(key, cfg));
    } catch { reposLines = null; }
    const resumeEpic = !!(epic && ["paused", "stopped"].includes(epicRunStatus(cfg, epic).status));
    const r = runCard(key, "build", new Date().toISOString(), id, {
      reposLines, resolveConflict: true, reworkOnly: { owner, number },
      reviewLoopAfter: true, reviewLoopMax: clampReviewLoopMax(null, cfg),
      onExit: resumeEpic ? (code) => {
        const rr = resumeEpicRun(cfg, id, epic);
        console.log(`[conflict] ${key} ${owner}#${number} 해소 실행 종료(exit ${code}) → ${epic} ${rr.ok ? `이어서 진행 (pid ${rr.pid})` : `재개 못 함: ${rr.message}`}`);
      } : undefined,
    });
    res.json({ ...r, superseded, mergeable, resumeEpic, queued: false });
  } catch (e) { fail(res, e); }
});

// 단일 작업 화면 — 카드 한 장의 지금 상태: 처리 중 단계, 잡고 있는 에픽 러너, 실행 장비 예약, 티켓 요약, 대상 레포.
// 트리거 라벨이 없는 카드도 조회한다(카드 목록 JQL 과 무관).
app.get("/api/cards/:key/status", async (req, res) => {
  const key = String(req.params.key || "").toUpperCase();
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { id, cfg, cred } = resolveProject(req);
    const stateDir = stateDirOf(cfg);
    const phases = lib.cardProcPhases(stateDir, key, isAlive);
    const epic = lib.epicHoldingCard(stateDir, key, (ek) => epicRunStatus(cfg, ek));
    const resv = deviceReservations.list().find((r) => r.key === key) || null;
    const device = resv ? { id: resv.deviceId || null, name: resv.deviceId ? ((devices.get(resv.deviceId) || {}).name || resv.deviceId) : "메인 디바이스", agent: !!resv.agent } : null;
    let issue = null, issueError = "";
    try {
      const i = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,status,labels,assignee,parent,issuetype,updated`, null, cfg, cred);
      const f = i.fields || {};
      issue = {
        summary: f.summary || "", status: (f.status && f.status.name) || "", statusCategory: (f.status && f.status.statusCategory && f.status.statusCategory.key) || "",
        labels: f.labels || [], assignee: (f.assignee && f.assignee.displayName) || null, type: (f.issuetype && f.issuetype.name) || "",
        parent: f.parent ? { key: f.parent.key, summary: (f.parent.fields && f.parent.fields.summary) || "" } : null, updated: f.updated || null,
      };
    } catch (e) { issueError = String(e.message || e).slice(0, 200); }
    const repos = cardRepos(cfg, (issue && issue.labels) || []).map((r) => r.name);
    const projectMismatch = !!(cfg.projectKey && !key.startsWith(`${cfg.projectKey}-`));
    res.json({ ok: true, key, project: id, url: `https://${cfg.jiraSite}/browse/${key}`, phases, epic, device, issue, issueError, repos, projectMismatch });
  } catch (e) { fail(res, e); }
});

// 처리 중인 카드의 claude 작업 중지 — 락 PID 의 프로세스 트리(run-jira-agent.sh→claude→도구)를 종료.
// body.phase 지정 시 그 단계만: 'review' → <KEY>.review.lock, 'plan'/'build' → <KEY>.lock. 없으면 전부.
// (루프/run-cycle/다른 카드는 건드리지 않음)
app.post("/api/cards/:key/stop", (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { cfg } = resolveProject(req);
    const stateDir = path.join(cfg.cloneBase || path.join(cfg.workDir || SCRIPTS_DIR, "repos"), ".state");
    const reqPhase = (req.body && req.body.phase) || req.query.phase || "";
    const suffixes = reqPhase === "review" ? [".review.lock"] : (reqPhase === "plan" || reqPhase === "build") ? [".lock"] : [".lock", ".review.lock", ".reviewloop.lock"];
    // 리뷰 승인 루프도 함께 멈출 때는 중지 플래그를 먼저 써 다음 회차를 차단(하위 종료를 실패로 오인하지 않도록)
    if (suffixes.includes(".reviewloop.lock")) { try { fs.writeFileSync(path.join(stateDir, `${key}.reviewloop.stop`), new Date().toISOString()); } catch {} }
    const alive = [];
    for (const suffix of suffixes) {
      const lockDir = path.join(stateDir, `${key}${suffix}`);
      let pid = null; try { pid = parseInt(fs.readFileSync(`${lockDir}.pid`, "utf8").trim(), 10); } catch {}
      if (pid && isAlive(pid)) { let phase = ""; try { phase = fs.readFileSync(`${lockDir}.phase`, "utf8").trim(); } catch {} alive.push({ lockDir, pid, phase }); }
    }
    if (!alive.length) return res.json({ ok: false, message: "처리 중인 작업이 없습니다(이미 종료됨)." });
    let killed = 0;
    for (const { lockDir, pid, phase } of alive) {
      const tree = [...descendantPids(pid), pid]; // 자식 먼저, 루트(bash) 마지막
      for (const p of tree) { try { process.kill(p, "SIGTERM"); } catch {} }
      killed += tree.length;
      // 4초 후: 잔존 프로세스는 SIGKILL, 락은 무조건 정리(SIGKILL 은 trap 미실행 → 스테일 락 방지)
      setTimeout(() => {
        for (const p of [pid, ...descendantPids(pid)].filter(isAlive)) { try { process.kill(p, "SIGKILL"); } catch {} }
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
        try { fs.unlinkSync(`${lockDir}.phase`); } catch {}
        try { fs.unlinkSync(`${lockDir}.pid`); } catch {}
      }, 4000);
      try { fs.appendFileSync(HISTORY_PATH, JSON.stringify({ ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), project: cfg.id || "", key, phase: phase || "run", result: "stopped", pr: "", branch: "" }) + "\n"); } catch {}
    }
    res.json({ ok: true, killed, message: `중지 요청됨 (${alive.map((a) => a.phase || "run").join(", ")} · pid ${alive.map((a) => a.pid).join(", ")})` });
  } catch (e) { fail(res, e); }
});

// 리뷰 승인까지 반복 루프 시작 — body.{owner,number,memo,max}. 한 카드당 1개만 실행된다.
app.post("/api/cards/:key/review-loop", async (req, res) => {
  const key = req.params.key;
  {
    const off = lib.disabledMessage(getProject(String((req.query && req.query.project) || (req.body && req.body.project) || defaultProjectId() || "")));
    if (off) return res.json({ ok: false, message: off });
  }
  const b = req.body || {};
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  if (!b.owner || b.number == null) return res.status(400).json({ ok: false, message: "owner·number 가 필요합니다" });
  try {
    const { id, cfg, cred } = resolveProject(req);
    const cur = reviewLoopStatus(cfg, key);
    if (cur.running) return res.json({ ok: false, message: `이미 리뷰 승인 루프가 실행 중입니다 (${cur.owner || ""}#${cur.number || ""} · ${cur.iter || 0}회차)` });
    const owner = String(b.owner), number = String(b.number);
    let reposLines = null;
    try {
      let repos = normalizeRepos(cfg).filter((r) => ownerRepo(r.url) === owner);
      if (!repos.length) repos = normalizeRepos(cfg);
      reposLines = reposToLines(cfg, repos, resolveCardEnv(key, cfg));
    } catch { reposLines = null; }
    // 메모는 루프 시작 전 1회만 PR 코멘트로 남긴다(엔진이 코멘트를 읽어 반영).
    if (String(b.memo || "").trim()) {
      const r = await gh(["pr", "comment", number, "--repo", owner, "--body", `[리뷰 반영 요청]\n${b.memo}`], cred);
      if (!r.ok) return res.json({ ok: false, message: `PR 코멘트 실패: ${(r.stderr || "").slice(0, 160)}` });
    }
    const max = clampReviewLoopMax(b.max, cfg);
    res.json({ ...runReviewLoop(key, new Date().toISOString(), id, reposLines, owner, number, max), max });
  } catch (e) { fail(res, e); }
});

// 리뷰 승인 루프 상태(대시보드 폴링)
app.get("/api/cards/:key/review-loop", (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try { const { cfg } = resolveProject(req); res.json({ ok: true, loop: reviewLoopStatus(cfg, key) }); }
  catch (e) { fail(res, e); }
});

// 리뷰 승인 루프 즉시 중지 — 중지 플래그(다음 회차 차단) + 프로세스 트리 종료(진행 중 작업도 중단).
app.post("/api/cards/:key/review-loop/stop", (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { cfg } = resolveProject(req);
    const st = reviewLoopStatus(cfg, key);
    if (!st.running) return res.json({ ok: false, message: "실행 중인 리뷰 승인 루프가 없습니다." });
    const stateDir = stateDirOf(cfg);
    // 플래그를 먼저 써야 하위가 죽어도 루프 스크립트가 '실패'가 아닌 '중지'로 처리한다.
    try { fs.writeFileSync(path.join(stateDir, `${key}.reviewloop.stop`), new Date().toISOString()); } catch {}
    const tree = [...descendantPids(st.pid), st.pid];   // 자식(engine·하위 스크립트) 먼저, 루프 bash 마지막
    for (const p of tree) { try { process.kill(p, "SIGTERM"); } catch {} }
    setTimeout(() => {   // SIGKILL 은 trap 미실행 → 락·상태 파일을 직접 정리
      for (const p of [st.pid, ...descendantPids(st.pid)].filter(isAlive)) { try { process.kill(p, "SIGKILL"); } catch {} }
      const lockDir = path.join(stateDir, `${key}.reviewloop.lock`);
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
      for (const f of [`${lockDir}.pid`, `${lockDir}.phase`, path.join(stateDir, `${key}.reviewloop.json`), path.join(stateDir, `${key}.reviewloop.stop`)]) { try { fs.unlinkSync(f); } catch {} }
    }, 6000);
    try { fs.appendFileSync(HISTORY_PATH, JSON.stringify({ ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), project: cfg.id || "", key, phase: "review-loop", result: "stopped", pr: st.url || "", branch: "" }) + "\n"); } catch {}
    res.json({ ok: true, killed: tree.length, message: `리뷰 승인 루프 중지 요청됨 (${st.iter || 0}회차 · pid ${st.pid})` });
  } catch (e) { fail(res, e); }
});

// PR 의 승인 마커를 무효화한다 — 봇이 쓴 자기 코멘트의 마커 문자열만 바꾸고 사유를 덧붙인다
// (남의 코멘트는 건드리지 않는다). 실패해도 흐름을 막지 않는다: 무효화 못 한 승인은 사람이 볼 수 있다.
async function supersedeApprovalPR(cfg, cred, owner, number, marker, why) {
  const list = await gh(["api", `repos/${owner}/issues/${number}/comments?per_page=100`, "--jq", "[.[] | {id, body}]"], cred);
  if (!list.ok) return 0;
  let comments = []; try { comments = JSON.parse(list.stdout || "[]") || []; } catch { return 0; }
  const file = path.join(stateDirOf(cfg), `supersede-${owner.replace(/\//g, "_")}-${number}.md`);
  let n = 0;
  for (const c of comments) {
    if (!String(c.body || "").includes(REVIEW_APPROVED_MARKER)) continue;
    try {
      fs.mkdirSync(stateDirOf(cfg), { recursive: true });
      fs.writeFileSync(file, lib.supersededBody(c.body, marker, why, new Date().toISOString().replace(/\.\d{3}Z$/, "Z")));
      const r = await gh(["api", "-X", "PATCH", `repos/${owner}/issues/comments/${c.id}`, "-F", `body=@${file}`], cred);
      if (r.ok) n += 1;
    } catch {}
  }
  try { fs.unlinkSync(file); } catch {}
  return n;
}

// ================= 에픽 연속 개발 (run-epic-loop.js) =================
// 에픽 하위 태스크를 Jira 순위순으로 하나씩 plan→답변자동채택→build(+승인까지 리뷰 루프)→병합 대기로 처리한다.
// 진행 상태·중지는 <cloneBase>/.state/<EPIC>.epic.{lock,json,stop} 로 주고받는다(리뷰 승인 루프와 같은 규약).
// 실행 중에도 바꿀 수 있는 에픽 옵션(자동 병합) — 러너가 await-merge 폴링마다 다시 읽는다.
const epicOptsPath = (cfg, key) => path.join(stateDirOf(cfg), `${key}.epic.opts.json`);
function readEpicOpts(cfg, key) {
  try {
    const o = JSON.parse(fs.readFileSync(epicOptsPath(cfg, key), "utf8"));
    return {
      autoMerge: !!o.autoMerge, autoMergeAfterMin: lib.clampAutoMergeMin(o.autoMergeAfterMin),
      autoRetry: !!o.autoRetry, autoRetryMax: lib.clampRetryMax(o.autoRetryMax),
      autoResolveConflict: !!o.autoResolveConflict, conflictAfterMin: lib.clampConflictMin(o.conflictAfterMin),
      parallelExtra: lib.clampParallelExtra(o.parallelExtra),
      autoDecide: !!o.autoDecide, autoDecideAfterMin: lib.clampDecideMin(o.autoDecideAfterMin),
    };
  } catch {
    return {
      autoMerge: false, autoMergeAfterMin: lib.EPIC_AUTO_MERGE_MIN_DEFAULT,
      autoRetry: false, autoRetryMax: lib.EPIC_RETRY_MAX_DEFAULT,
      autoResolveConflict: false, conflictAfterMin: lib.EPIC_CONFLICT_MIN_DEFAULT,
      parallelExtra: 0,
      autoDecide: false, autoDecideAfterMin: lib.EPIC_DECIDE_MIN_DEFAULT,
    };
  }
}
function writeEpicOpts(cfg, key, next) {
  const o = {
    autoMerge: !!next.autoMerge, autoMergeAfterMin: lib.clampAutoMergeMin(next.autoMergeAfterMin),
    autoRetry: !!next.autoRetry, autoRetryMax: lib.clampRetryMax(next.autoRetryMax),
    autoResolveConflict: !!next.autoResolveConflict, conflictAfterMin: lib.clampConflictMin(next.conflictAfterMin),
    parallelExtra: lib.clampParallelExtra(next.parallelExtra),
    autoDecide: !!next.autoDecide, autoDecideAfterMin: lib.clampDecideMin(next.autoDecideAfterMin),
  };
  try { fs.mkdirSync(stateDirOf(cfg), { recursive: true }); fs.writeFileSync(epicOptsPath(cfg, key), JSON.stringify(o, null, 2)); } catch {}
  return o;
}
function runEpicLoop(epicKey, projectId, opts) {
  const { repos, reviewLoopMax, resumePoints, autoMerge, autoMergeAfterMin, autoResolveConflict, conflictAfterMin, parallelExtra, epicLabel } = opts || {};
  const points = resumePoints || [];
  const label = epicLabel || lib.EPIC_LABEL_FALLBACK;
  const script = path.join(SCRIPTS_DIR, "run-epic-loop.js");
  if (!fs.existsSync(script)) return { ok: false, message: `스크립트를 찾을 수 없습니다: ${script}` };
  // 빈 목록은 '전체'가 아니다 — 러너도 거부하지만 여기서 먼저 막아 사용자에게 이유를 준다.
  if (!(repos || []).length) return { ok: false, message: "대상 repo 가 없습니다. repo 를 골라 새로 시작하세요." };
  const logPath = path.join(SCRIPTS_DIR, "loop-epic.log");
  let fd;
  try {
    fd = fs.openSync(logPath, "a");
    fs.writeSync(fd, `[${new Date().toISOString()}] (${label} 연속 개발)${points.length ? ` RESUME(${points.map((p) => `${p.key}:${p.step}`).join(",")})` : " START"}: ${epicKey} [${projectId}] repos=${(repos || []).join(",") || "(전체)"}\n`);
  } catch (e) { return { ok: false, message: String(e.message || e) }; }
  const env = scriptEnv(projectId);
  env.EPIC_REPOS = (repos || []).join(",");
  env.REVIEW_LOOP_MAX = String(reviewLoopMax || clampReviewLoopMax(null, getConfig(projectId)));
  env.EPIC_CI_LOOP_MAX = String(lib.clampCiLoopMax(null, getConfig(projectId)));
  if (points.length) env.EPIC_RESUME_POINTS = JSON.stringify(points);
  env.EPIC_PARALLEL_EXTRA = String(lib.clampParallelExtra(parallelExtra));
  env.EPIC_AUTO_MERGE = autoMerge ? "1" : "";
  env.EPIC_AUTO_MERGE_AFTER_MIN = String(lib.clampAutoMergeMin(autoMergeAfterMin));
  env.EPIC_AUTO_RESOLVE_CONFLICT = autoResolveConflict ? "1" : "";
  env.EPIC_CONFLICT_AFTER_MIN = String(lib.clampConflictMin(conflictAfterMin));
  env.EPIC_LABEL = label;
  const proc = spawn("node", [script, epicKey], { cwd: SCRIPTS_DIR, env, detached: true, stdio: ["ignore", fd, fd] });
  try { fs.closeSync(fd); } catch {}
  proc.unref();
  return { ok: true, pid: proc.pid };
}
// ----- Sentry 에러 자동 처리 — 프로젝트별 주기로 run-sentry-loop.js(1회 실행)를 띄운다 -----
const sentryLib = require(path.join(SCRIPTS_DIR, "lib-sentry"));
const SENTRY_PROCS = new Map();   // projectId → pid (겹쳐 띄우지 않게; 러너도 락을 잡는다)
const sentryStatePath = (cfg) => path.join(stateDirOf(cfg), `sentry-${cfg.id}.json`);
function sentryStatus(id) {
  const cfg = getConfig(id);
  const conf = sentryLib.sentryConfig(cfg);
  const st = lib.readJson(sentryStatePath(cfg), {});
  const pid = SENTRY_PROCS.get(cfg.id);
  const workDir = cfg.workDir || SCRIPTS_DIR;
  return {
    project: cfg.id, ready: sentryLib.sentryReady(conf, getProjectCreds(cfg.id)), running: !!(pid && isAlive(pid)),
    config: { ...conf }, epicKey: st.epicKey || "", lastRunAt: st.lastRunAt || "", lastError: st.lastError || "",
    lastCreated: st.lastCreated || 0, lastRun: st.lastRun || "", tracked: Object.keys(st.issues || {}).length,
    access: Object.fromEntries(conf.environments.map((e) => [e, !!sentryLib.accessFileOf(conf, workDir, cfg.id, e)])),
    dualSlack: !!getProjectCreds(cfg.id).sentrySlackWebhookUrl,
  };
}
function runSentryLoop(id, extraEnv) {
  const cfg = getConfig(id);
  const pid = SENTRY_PROCS.get(cfg.id);
  if (pid && isAlive(pid)) return { ok: false, message: "이미 실행 중입니다." };
  const script = path.join(SCRIPTS_DIR, "run-sentry-loop.js");
  let fd;
  try { fd = fs.openSync(path.join(SCRIPTS_DIR, "loop-sentry.log"), "a"); } catch (e) { return { ok: false, message: String(e.message || e) }; }
  const env = { ...scriptEnv(cfg.id), ...(extraEnv || {}) };
  const proc = spawn("node", [script], { cwd: SCRIPTS_DIR, env, detached: true, stdio: ["ignore", fd, fd] });
  try { fs.closeSync(fd); } catch {}
  proc.unref();
  SENTRY_PROCS.set(cfg.id, proc.pid);
  return { ok: true, pid: proc.pid };
}
// 대시보드 'Sentry 자동 처리' 화면 — sentry 설정이 있는 전 프로젝트. 상태 파일만 읽는다(Sentry·Jira 조회 없음).
function sentryOverview() {
  const out = [];
  for (const p of listProjects()) {
    if (!p.sentry) continue;
    const cfg = getProject(p.id);
    const st = sentryStatus(p.id);
    const raw = lib.readJson(sentryStatePath(cfg), {});
    const epicRun = st.epicKey ? epicRunStatus(cfg, st.epicKey) : null;
    const epicState = st.epicKey ? lib.readJson(path.join(stateDirOf(cfg), `${st.epicKey}.epic.json`), {}) : {};
    const { rows, security } = sentryLib.overviewRows(raw, epicState);
    const active = st.ready.ok && lib.projectEnabled(cfg);
    const last = Date.parse(st.lastRunAt || "") || 0;
    out.push({
      ...st, projectName: cfg.name || cfg.id, projectEnabled: lib.projectEnabled(cfg), jiraSite: cfg.jiraSite || "",
      nextRunAt: active ? new Date(Math.max(Date.now(), last + st.config.intervalMinutes * 60000)).toISOString() : "",
      epicRun: epicRun ? { running: !!epicRun.running, status: epicRun.status || "", reason: epicRun.reason || "", step: epicRun.step || "" } : null,
      rows, security,
    });
  }
  return out;
}
// 1분마다: 켜진 프로젝트 중 마지막 실행이 intervalMinutes 보다 오래된 것만 띄운다.
function scanSentry() {
  for (const p of listProjects()) {
    if (!lib.projectEnabled(p)) continue;
    const conf = sentryLib.sentryConfig(p);
    if (!sentryLib.sentryReady(conf, getProjectCreds(p.id)).ok) continue;
    const st = lib.readJson(sentryStatePath(p), {});
    const last = Date.parse(st.lastRunAt || "") || 0;
    if (Date.now() - last < conf.intervalMinutes * 60000) continue;
    const r = runSentryLoop(p.id);
    if (r.ok) console.log(`[sentry] ${p.id}: 확인 시작 (pid ${r.pid})`);
  }
}
// 실행 중인 러너에게 '이 PR 충돌을 지금 해소하라'고 넘기는 요청 파일. 러너가 병합 대기 폴링에서 읽고 지운다.
// 파일 한 장으로 주고받는 이유는 상태/중지 플래그와 같다 — 러너는 detached 라 직접 부를 방법이 없다.
function epicConflictPath(cfg, key) { return path.join(stateDirOf(cfg), `${key}.epic.conflict.json`); }
function writeConflictRequest(cfg, key, req) {
  try { fs.mkdirSync(stateDirOf(cfg), { recursive: true }); fs.writeFileSync(epicConflictPath(cfg, key), JSON.stringify(req, null, 2)); } catch {}
  return req;
}
// 멈춘 에픽을 '멈춘 그 지점부터' 이어서 진행(라우트 /run/resume 의 자동 실행판 — 충돌 해소 후 후속으로 쓴다)
function resumeEpicRun(cfg, projectId, key) {
  const cur = epicRunStatus(cfg, key);
  if (cur.running) return { ok: false, message: "이미 실행 중입니다." };
  if (!cur.epic || !["paused", "stopped"].includes(cur.status)) return { ok: false, message: `이어서 진행할 수 있는 상태가 아닙니다(${cur.status}).` };
  if (!(cur.repos || []).length) return { ok: false, message: "이전 실행의 대상 repo 기록이 없습니다." };
  const opts = readEpicOpts(cfg, key);
  return runEpicLoop(key, projectId, {
    repos: cur.repos, reviewLoopMax: clampReviewLoopMax(null, cfg),
    resumePoints: lib.epicResumePoints(cur), epicLabel: cur.label, ...opts,
  });
}

// 에픽 러너 상태. 락 PID 가 살아 있으면 running, 없으면 상태 파일의 마지막 결과(paused/done/stopped)를 돌려준다.
function epicRunStatus(cfg, epicKey) {
  const stateDir = stateDirOf(cfg);
  const lockDir = path.join(stateDir, `${epicKey}.epic.lock`);
  let st = {}; try { st = JSON.parse(fs.readFileSync(path.join(stateDir, `${epicKey}.epic.json`), "utf8")); } catch {}
  if (fs.existsSync(lockDir)) {
    let pid = null; try { pid = parseInt(fs.readFileSync(`${lockDir}.pid`, "utf8").trim(), 10); } catch {}
    // 락의 PID 가 진실 — 상태 파일의 pid(종료 시 null 로 기록됨)가 덮어쓰지 않도록 spread 뒤에 둔다.
    if (pid && isAlive(pid)) return { running: true, ...st, pid, stopping: fs.existsSync(path.join(stateDir, `${epicKey}.epic.stop`)), status: "running", opts: readEpicOpts(cfg, epicKey) };
    // 스테일 락(프로세스가 죽음) 정리 — 상태 파일은 남겨 '중단됨'으로 보이게 한다.
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
    for (const f of [`${lockDir}.pid`, `${lockDir}.phase`, path.join(stateDir, `${epicKey}.epic.stop`)]) { try { fs.unlinkSync(f); } catch {} }
  }
  if (!st.epic) return { running: false, status: "idle", opts: readEpicOpts(cfg, epicKey) };
  // 락 없이 'running' 으로 남은 상태 파일 = 러너가 크래시/강제 종료된 것 → 재개 대상(paused)으로 정규화.
  // (락 정리는 위에서 한 번만 일어나므로 이 판정은 스테일 락 분기 밖에 둔다)
  if (st.status === "running") st = { ...st, status: "paused", reason: st.reason || "러너 프로세스가 예기치 않게 종료됐습니다." };
  const base = { running: false, ...st, opts: readEpicOpts(cfg, epicKey) };
  if (st.status !== "paused") return base;
  // 중단 상태면 '자동 재시도가 걸릴지·언제·왜 안 걸리는지' 를 함께 준다(대시보드 표시용).
  try {
    const { attempt, plan } = epicRetryPlan(cfg, epicKey, st);
    const rec = readEpicRetry(cfg, epicKey);
    return { ...base, retry: { attempt, max: plan.max || base.opts.autoRetryMax, willRetry: !!plan.retry, at: (rec.nextRetryAt || (plan.at && plan.at.toISOString())) || null, kind: plan.kind, label: plan.label, why: plan.why, source: plan.source } };
  } catch { return base; }
}

// ===== 에픽 자동 재시도 =====
// 중단(paused)된 에픽을, 사유가 '시간이 지나면 풀리는' 종류일 때 대시보드가 대신 재개한다.
// 러너는 중단 시 종료되므로 자기 자신을 되살릴 수 없다 → 상시 프로세스인 백엔드가 감시한다
// (러너가 크래시로 죽어 상태 파일만 남은 경우도 같은 경로로 복구된다).
const epicRetryPath = (cfg, key) => path.join(stateDirOf(cfg), `${key}.epic.retry.json`);
function readEpicRetry(cfg, key) {
  try { return JSON.parse(fs.readFileSync(epicRetryPath(cfg, key), "utf8")) || {}; } catch { return {}; }
}
function writeEpicRetry(cfg, key, next) {
  try { fs.mkdirSync(stateDirOf(cfg), { recursive: true }); fs.writeFileSync(epicRetryPath(cfg, key), JSON.stringify(next, null, 2)); } catch {}
  return next;
}
function clearEpicRetry(cfg, key) { try { fs.unlinkSync(epicRetryPath(cfg, key)); } catch {} }
// 진행 지점이 바뀌면(다른 카드·다른 단계) 재시도 카운터를 리셋한다 — 한 지점에서 반복 실패할 때만 상한이 걸린다.
const retrySignature = (st) => lib.epicResumePoints(st).map((p) => `${p.key}:${p.step}`).join(",");

// 한 에픽의 재시도 판정·실행. 대시보드 감시 루프와 상태 조회에서 공용.
function epicRetryPlan(cfg, key, st, now) {
  const opts = readEpicOpts(cfg, key);
  const rec = readEpicRetry(cfg, key);
  const sig = retrySignature(st);
  const attempt = rec.signature === sig ? (rec.attempt || 0) : 0;
  const plan = lib.planRetry(st, attempt, opts, now || new Date());
  return { opts, rec, sig, attempt, plan };
}
async function retryPausedEpics() {
  const out = [];
  for (const p of listProjects()) {
    if (!lib.projectEnabled(p)) continue;
    const cfg = getProject(p.id);
    let files = [];
    try { files = fs.readdirSync(stateDirOf(cfg)).filter((f) => f.endsWith(".epic.json")); } catch { continue; }
    for (const f of files) {
      const key = f.replace(/\.epic\.json$/, "");
      let st;
      try { st = epicRunStatus(cfg, key); } catch { continue; }
      // 프로젝트끼리 상태 폴더를 공유하면 남의 에픽도 보인다 — 실행 기록의 프로젝트로만 다시 띄운다.
      if (!lib.epicOwnedBy(st, cfg.id)) continue;
      if (st.running) continue;                    // 돌고 있으면 둔다(카운터는 signature 로만 리셋)
      if (st.status !== "paused") {
        if (st.status === "done" || st.status === "stopped") clearEpicRetry(cfg, key);
        continue;
      }
      const { rec, sig, attempt, plan } = epicRetryPlan(cfg, key, st);
      if (!plan.retry) continue;
      const now = Date.now();
      // 첫 판정에서는 예정 시각만 기록해 둔다(대시보드가 '다음 시도 …' 를 보여줄 수 있게)
      if (rec.signature !== sig || !rec.nextRetryAt) {
        writeEpicRetry(cfg, key, { signature: sig, attempt, nextRetryAt: plan.at.toISOString(), kind: plan.kind, label: plan.label });
        console.log(`[epic-retry] ${key}: ${plan.label} → ${plan.at.toISOString()} 재시도 예정 (${attempt + 1}/${plan.max}, ${plan.source})`);
        continue;
      }
      if (now < Date.parse(rec.nextRetryAt)) continue;   // 아직 시각 전
      // 재시도 실행 — 멈췄던 그 단계부터
      const resumePoints = lib.epicResumePoints(st);
      const where = resumePoints.map((p) => `${p.key} · ${p.step}`).join(", ") || "현재 단계 재판정";
      const opts2 = readEpicOpts(cfg, key);
      const r = runEpicLoop(key, cfg.id, {
        epicLabel: st.label,
        repos: st.repos || [], reviewLoopMax: clampReviewLoopMax(null, cfg),
        resumePoints, ...opts2,
      });
      const next = attempt + 1;
      writeEpicRetry(cfg, key, { signature: sig, attempt: next, nextRetryAt: null, kind: plan.kind, label: plan.label, lastRetryAt: new Date().toISOString() });
      console.log(`[epic-retry] ${key}: 자동 재시도 ${next}/${plan.max} 실행 (${where}) ${r.ok ? `pid ${r.pid}` : `실패: ${r.message}`}`);
      out.push({ project: cfg.id, key, attempt: next, ok: !!r.ok });
      try {
        const cred = getProjectCreds(cfg.id);
        if (cred.slackWebhookUrl) {
          await fetch(cred.slackWebhookUrl, {
            method: "POST", headers: { "Content-type": "application/json" },
            body: JSON.stringify({ text: `🔄 [${key}] 자동 재시도 ${next}/${plan.max} — ${plan.label} 이후 ${where} 부터 재개` }),
            signal: AbortSignal.timeout(10000),
          });
        }
      } catch {}
    }
  }
  return out;
}

// 연속 개발 대상(에픽 계층) 카드 목록 — 프로젝트가 그 계층을 뭐라 부르든(에픽·워크스트림 …) 동일하게 뜬다.
app.get("/api/epics", async (req, res) => {
  try {
    const { cfg, cred } = resolveProject(req);
    if (!cfg.projectKey) throw new Error("프로젝트 키가 설정되지 않았습니다.");
    const { types, label } = await epicTypeInfo(cfg, cred);
    const data = await jiraSearch(lib.epicSearchJql(cfg.projectKey, types), cfg, cred);
    const epics = (data.issues || []).map((i) => ({ key: i.key, summary: i.fields.summary, status: i.fields.status?.name || "" }));
    res.json({ ok: true, epics, label });
  } catch (e) { fail(res, e); }
});
// 전 프로젝트의 에픽 실행 개요 — 상태 파일만 읽는다(Jira 조회 없음, 5초 폴링용).
// ----- 하루 한 번 요약(lib.epicDigest): 멈춘 에픽·멈춘 카드·사람 작업 대기 카드만 -----
function allEpicRuns() {
  const entries = [];
  for (const p of listProjects()) {
    const cfg = getProject(p.id);
    let files = [];
    try { files = fs.readdirSync(stateDirOf(cfg)).filter((f) => f.endsWith(".epic.json")); } catch { continue; }
    for (const f of files) {
      const key = f.replace(/\.epic\.json$/, "");
      try { entries.push({ project: cfg.id, projectName: cfg.name || cfg.id, key, run: epicRunStatus(cfg, key) }); } catch {}
    }
  }
  return lib.summarizeEpicRuns(entries);
}
function buildDigest() {
  const runs = allEpicRuns();
  const sites = {};
  for (const r of runs) { try { sites[r.project] = getProject(r.project).jiraSite || ""; } catch {} }
  const perUrl = new Map();
  let count = 0;
  for (const r of runs) {
    const d = lib.epicDigest([r], { jiraSite: sites[r.project] });
    if (!d.count) continue;
    count += d.count;
    const url = (getProjectCreds(r.project) || {}).slackWebhookUrl || "";
    perUrl.set(url, [...(perUrl.get(url) || []), d.byProject[r.project]]);
  }
  return { count, perUrl, text: count ? `📋 오늘 사람이 봐야 할 자동화 항목 ${count}건\n\n${[...perUrl.values()].flat().join("\n\n")}` : "" };
}
const DIGEST_HOUR_KST = 9;
let lastDigestDay = "";
async function scheduledDigest() {
  const kst = new Date(Date.now() + 9 * 3600000);
  const day = kst.toISOString().slice(0, 10);
  if (kst.getUTCHours() !== DIGEST_HOUR_KST || lastDigestDay === day) return;
  lastDigestDay = day;
  const d = buildDigest();
  console.log(`[digest] ${day} 사람이 볼 항목 ${d.count}건`);
  for (const [url, parts] of d.perUrl) {
    if (!url) continue;
    const text = `📋 오늘 사람이 봐야 할 자동화 항목\n\n${parts.join("\n\n")}`;
    try { await fetch(url, { method: "POST", headers: { "Content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10000) }); } catch {}
  }
}
app.get("/api/epics/digest", (req, res) => {
  const d = buildDigest();
  res.json({ ok: true, count: d.count, text: d.text });
});

app.get("/api/epics/runs", (req, res) => {
  const entries = [];
  for (const p of listProjects()) {
    const cfg = getProject(p.id);
    let files = [];
    try { files = fs.readdirSync(stateDirOf(cfg)).filter((f) => f.endsWith(".epic.json")); } catch { continue; }
    for (const f of files) {
      const key = f.replace(/\.epic\.json$/, "");
      try { entries.push({ project: cfg.id, projectName: cfg.name || cfg.id, key, run: epicRunStatus(cfg, key) }); } catch {}
    }
  }
  res.json({ ok: true, runs: lib.summarizeEpicRuns(entries) });
});
// 에픽의 미완료 하위 태스크(Jira 순위순) + 각 카드의 시작 단계·선행 대기
app.get("/api/epics/:key/children", async (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { cfg, cred } = resolveProject(req);
    // Rank 없음 → 생성순, parent 절 미지원(구형 company-managed) → 'Epic Link' 폴백은 러너와 같은 규칙
    const { data } = await lib.searchEpicChildren((jql) => jiraSearch(jql, cfg, cred, ["issuelinks"]), key, cfg);
    // assignedToMe: 태스크 상세에서 '답변 등록'(코멘트+라벨)을 열어줄지 가르는 플래그.
    // url 은 상세 화면의 'Jira에서 열기' 링크용.
    const myId = await myAccountId(cfg, cred);
    const children = (data.issues || []).map((i) => {
      const assignee = i.fields.assignee;
      const t = {
        key: i.key, summary: i.fields.summary, status: i.fields.status?.name || "", labels: i.fields.labels || [], done: false,
        blockedBy: lib.epicBlockers(i.fields.issuelinks, cfg),
      };
      return {
        ...t, step: lib.epicTaskStep(t, cfg),
        waitingOn: t.blockedBy.filter((b) => !b.done).map((b) => b.key),
        assignedToMe: !!myId && !!assignee && assignee.accountId === myId,
        assignee: (assignee && assignee.displayName) || null,
        url: `https://${cfg.jiraSite}/browse/${i.key}`,
      };
    });
    res.json({ ok: true, children });
  } catch (e) { fail(res, e); }
});
// 에픽 러너 상태(대시보드 폴링)
app.get("/api/epics/:key/run", (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try { const { cfg } = resolveProject(req); res.json({ ok: true, run: epicRunStatus(cfg, key) }); }
  catch (e) { fail(res, e); }
});
// ----- 오토파일럿 부하 모니터: 10초마다 ps 를 떠서 러너(카드) 단위로 합산, 최근 30분만 메모리에 보관 -----
const MONITOR_INTERVAL_MS = 10000;
const MONITOR_WINDOW_MS = 30 * 60 * 1000;
const monitor = { last: null, history: [], busy: false };
const runText = (bin, args) => new Promise((resolve) => {
  execFile(bin, args, { maxBuffer: 16 * 1024 * 1024, timeout: 8000 }, (err, out) => resolve(err ? "" : String(out)));
});
async function sampleLoad() {
  if (monitor.busy) return;
  monitor.busy = true;
  try {
    const [psOut, swapOut, memOut] = await Promise.all([
      runText("ps", ["-axo", "pid=,ppid=,pcpu=,rss=,etime=,command="]),
      runText("sysctl", ["-n", "vm.swapusage"]),
      runText("memory_pressure", []),
    ]);
    if (!psOut) return;
    const procs = monitorLib.parsePs(psOut);
    // 수집에 쓴 ps 자신과 대시보드 서버는 기타로 둔다.
    const selfPids = [process.pid, ...procs.filter((p) => p.ppid === process.pid && /^ps\s/.test(p.cmd)).map((p) => p.pid)];
    const { groups, other } = monitorLib.groupProcesses(procs, { selfPids });
    const cores = os.cpus().length;
    const [load1, load5, load15] = os.loadavg();
    const memFreePct = monitorLib.parseMemFree(memOut);
    const keyToProject = new Map(listProjects().filter((p) => p.projectKey).map((p) => [p.projectKey, p.name || p.id]));
    for (const g of groups) {
      const pk = String(g.key).split("-")[0];
      g.project = keyToProject.get(pk) || (g.kind === "loop" ? "공통" : pk);
    }
    const ap = groups.reduce((a, g) => ({ cpu: a.cpu + g.cpu, rss: a.rss + g.rss, count: a.count + g.count }), { cpu: 0, rss: 0, count: 0 });
    const system = {
      cores, load1, load5, load15, memFreePct,
      memTotal: os.totalmem(), swap: monitorLib.parseSwap(swapOut),
      ...monitorLib.loadLevel({ load1, cores, memFreePct }),
    };
    const t = Date.now();
    monitor.last = { t, system, autopilot: { ...ap, cpu: Math.round(ap.cpu * 10) / 10 }, other, groups };
    monitorLib.pushHistory(monitor.history, { t, load1: Math.round(load1 * 100) / 100, apCpu: monitor.last.autopilot.cpu, otherCpu: other.cpu, apRss: ap.rss, otherRss: other.rss, memFreePct }, MONITOR_WINDOW_MS);
  } catch (e) {
    console.error("[monitor]", e.message);
  } finally {
    monitor.busy = false;
  }
}
setInterval(sampleLoad, MONITOR_INTERVAL_MS).unref();
sampleLoad();
app.post("/api/monitor/orphans/:key/cleanup", (req, res) => {
  const key = String(req.params.key || "");
  if (!/^[A-Z][A-Z0-9]*-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  const r = cleanupOrphans(key);
  setTimeout(sampleLoad, 6000).unref();   // SIGKILL 이후 상태가 화면에 바로 반영되게
  res.json(r);
});
app.get("/api/monitor/load", async (req, res) => {
  if (!monitor.last) await sampleLoad();
  res.json({ ok: true, intervalMs: MONITOR_INTERVAL_MS, windowMs: MONITOR_WINDOW_MS, thresholds: monitorLib.DEFAULT_THRESHOLDS, ...(monitor.last || {}), history: monitor.history });
});

// Sentry 자동 처리 상태 / 즉시 1회 실행(body.dryRun=true 면 카드·알림 없이 조회만) / 환경 접근 정보 저장
app.get("/api/sentry/status", (req, res) => {
  try { const { id } = resolveProject(req); res.json({ ok: true, status: sentryStatus(id) }); } catch (e) { fail(res, e); }
});
app.post("/api/sentry/run", (req, res) => {
  try {
    const { id, cfg } = resolveProject(req);
    if (!lib.projectEnabled(cfg)) return res.json({ ok: false, message: lib.disabledMessage(cfg) });
    const dry = !!(req.body && req.body.dryRun);
    const ready = sentryLib.sentryReady(sentryLib.sentryConfig(cfg), getProjectCreds(id), { ignoreEnabled: dry });
    if (!ready.ok) return res.json({ ok: false, message: `Sentry 설정 미완료: ${ready.why}` });
    res.json(runSentryLoop(id, req.body && req.body.dryRun ? { SENTRY_DRY_RUN: "1" } : null));
  } catch (e) { fail(res, e); }
});
app.get("/api/sentry/overview", (req, res) => {
  try { res.json({ ok: true, projects: sentryOverview() }); } catch (e) { fail(res, e); }
});
// Sentry 자동 처리 켜기/끄기 — sentry.enabled 만 바꾼다(나머지 설정 보존).
app.post("/api/sentry/enabled", (req, res) => {
  try {
    const { id, cfg } = resolveProject(req);
    if (!cfg.sentry) return res.json({ ok: false, message: "이 프로젝트에는 sentry 설정이 없습니다." });
    const enabled = !!(req.body && req.body.enabled);
    saveProject({ id, sentry: { ...cfg.sentry, enabled } });
    res.json({ ok: true, enabled });
  } catch (e) { fail(res, e); }
});
// 내용은 돌려주지 않는다(시크릿) — 있는지만 status.access 로 보인다. 빈 본문이면 삭제.
app.post("/api/sentry/access/:env", (req, res) => {
  try {
    const { id, cfg } = resolveProject(req);
    const env = String(req.params.env || "");
    if (!/^[A-Za-z0-9_-]+$/.test(env)) return res.status(400).json({ ok: false, message: "환경 이름 형식 오류" });
    const conf = sentryLib.sentryConfig(cfg);
    const dir = sentryLib.accessDirOf(conf, cfg.workDir || SCRIPTS_DIR);
    const file = path.join(dir, `${id}-${env}.md`);
    const text = String((req.body && req.body.text) || "");
    if (!text.trim()) { try { fs.unlinkSync(file); } catch {} return res.json({ ok: true, removed: true }); }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

// 에픽 연속 개발 시작 — body { repos:[name], reviewLoopMax? }. 에픽당 1개만 실행된다.
app.post("/api/epics/:key/run", async (req, res) => {
  const key = req.params.key;
  {
    const off = lib.disabledMessage(getProject(String((req.query && req.query.project) || (req.body && req.body.project) || defaultProjectId() || "")));
    if (off) return res.json({ ok: false, message: off });
  }
  const b = req.body || {};
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { id, cfg, cred } = resolveProject(req);
    const { label: epicLabel } = await epicTypeInfo(cfg, cred);
    const cur = epicRunStatus(cfg, key);
    if (cur.running) return res.json({ ok: false, message: `이미 ${epicLabel} 연속 개발이 실행 중입니다 (${cur.current ? cur.current.key : ""} · ${cur.step || ""})` });
    const names = normalizeRepos(cfg).map((r) => r.name);
    const repos = (Array.isArray(b.repos) ? b.repos : []).map(String).filter((n) => names.includes(n));
    if (!repos.length) return res.json({ ok: false, message: "대상 repo 를 1개 이상 선택하세요." });
    // 새 시작이므로 이전 실행의 상태 파일은 지운다(재개는 /run/resume).
    try { fs.unlinkSync(path.join(stateDirOf(cfg), `${key}.epic.json`)); } catch {}
    const reviewLoopMax = clampReviewLoopMax(b.reviewLoopMax, cfg);
    const opts = writeEpicOpts(cfg, key, {
      autoMerge: b.autoMerge, autoMergeAfterMin: b.autoMergeAfterMin, autoRetry: b.autoRetry, autoRetryMax: b.autoRetryMax,
      autoResolveConflict: b.autoResolveConflict, conflictAfterMin: b.conflictAfterMin, parallelExtra: b.parallelExtra,
      autoDecide: b.autoDecide, autoDecideAfterMin: b.autoDecideAfterMin,
    });
    try { fs.unlinkSync(epicConflictPath(cfg, key)); } catch {}   // 이전 실행에 남은 충돌 해소 요청은 버린다
    clearEpicRetry(cfg, key);   // 새 실행이므로 재시도 카운터 초기화
    res.json({ ...runEpicLoop(key, id, { repos, reviewLoopMax, epicLabel, ...opts }), repos, reviewLoopMax, opts, label: epicLabel });
  } catch (e) { fail(res, e); }
});
// 멈춘(paused/stopped) 에픽을 이어서 진행 — body.skip=true 면 멈춘 단계를 건너뛰고 다음 단계부터.
app.post("/api/epics/:key/run/resume", (req, res) => {
  const key = req.params.key;
  {
    const off = lib.disabledMessage(getProject(String((req.query && req.query.project) || (req.body && req.body.project) || defaultProjectId() || "")));
    if (off) return res.json({ ok: false, message: off });
  }
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { id, cfg } = resolveProject(req);
    const cur = epicRunStatus(cfg, key);
    if (cur.running) return res.json({ ok: false, message: "이미 실행 중입니다." });
    if (!cur.epic) return res.json({ ok: false, message: "이어서 진행할 이전 실행 기록이 없습니다. 새로 시작하세요." });
    if (!["paused", "stopped"].includes(cur.status)) return res.json({ ok: false, message: `이어서 진행할 수 있는 상태가 아닙니다(${cur.status}). 새로 시작하세요.` });
    if (!(cur.repos || []).length) {
      return res.json({ ok: false, message: "이전 실행의 대상 repo 기록이 없어 이어서 진행할 수 없습니다(전체로 넓히지 않습니다). repo 를 골라 새로 시작하세요." });
    }
    const skip = !!(req.body && req.body.skip);
    // 재개 단계는 '멈췄던 그 카드' 에만 적용한다(그 사이 사람이 카드를 끝냈으면 다른 카드에 잘못 붙지 않도록).
    // 동시 실행이면 카드마다 멈춘 단계가 다르다 — [건너뛰기]는 각자 다음 단계로.
    const resumePoints = lib.epicResumePoints(cur, skip);
    if (skip && !resumePoints.length) return res.json({ ok: false, message: "마지막 단계라 건너뛸 수 없습니다." });
    const reviewLoopMax = clampReviewLoopMax((req.body || {}).reviewLoopMax, cfg);
    const opts = readEpicOpts(cfg, key);   // 재개는 저장된 자동 병합·동시 실행 설정을 그대로 이어간다
    const resumedAt = resumePoints.map((p) => `${p.key} · ${p.step}`).join(", ") || "(현재 단계 재판정)";
    res.json({ ...runEpicLoop(key, id, { repos: cur.repos || [], reviewLoopMax, resumePoints, epicLabel: cur.label, ...opts }), resumedAt, opts });
  } catch (e) { fail(res, e); }
});
// ----- 에픽 안에서 멈춘 카드 한 장만 다시 시도 -----
// 러너가 돌고 있으면(다른 카드 진행 중) 요청 파일로 넘기고, 에픽이 멈춰 있으면 그 카드만 지정 단계로 재개한다.
const epicCardReqPath = (cfg, key) => path.join(stateDirOf(cfg), `${key}.epic.card.json`);
function epicCardRetry(cfg, projectId, epicKey, card, skip) {
  const cur = epicRunStatus(cfg, epicKey);
  const w = (cur.workers || []).find((x) => x && x.key === card)
    || (cur.current && cur.current.key === card ? { key: card, step: cur.step, status: "failed" } : null);
  if (!w || !w.step) return { ok: false, message: `${card} 는 ${epicKey} 실행에서 멈춘 카드가 아닙니다.` };
  if (cur.running) {
    if (w.status === "waiting" && skip) return { ok: false, message: `${card} 는 대기 중입니다 — 건너뛰기 없이 다시 시도만 할 수 있습니다.` };
    if (!["failed", "waiting"].includes(w.status)) return { ok: false, message: `${card} 는 지금 ${w.step} 단계를 진행 중입니다.` };
    if (skip && !lib.nextEpicStep(w.step)) return { ok: false, message: `${card} 는 마지막 단계(${w.step})라 건너뛸 수 없습니다.` };
    let list = [];
    try { list = JSON.parse(fs.readFileSync(epicCardReqPath(cfg, epicKey), "utf8")); } catch {}
    list = (Array.isArray(list) ? list : []).filter((r) => r && r.key !== card);
    list.push({ key: card, skip: !!skip, at: new Date().toISOString() });
    try { fs.mkdirSync(stateDirOf(cfg), { recursive: true }); fs.writeFileSync(epicCardReqPath(cfg, epicKey), JSON.stringify(list, null, 2)); }
    catch (e) { return { ok: false, message: `요청 파일 기록 실패: ${e.message}` }; }
    const step = lib.epicRetryStep(w.step, skip);
    return { ok: true, queued: true, step, message: `러너에 넘겼습니다 — 1분 안에 ${card} 를 ${step} 단계부터 다시 시작합니다.` };
  }
  if (!["paused", "stopped"].includes(cur.status)) return { ok: false, message: `이어서 진행할 수 있는 상태가 아닙니다(${cur.status}).` };
  if (!(cur.repos || []).length) return { ok: false, message: "이전 실행의 대상 repo 기록이 없습니다." };
  const resumePoints = lib.epicResumePoints(cur)
    .map((p) => (p.key === card ? { key: p.key, step: lib.epicRetryStep(p.step, skip) } : p))
    .filter((p) => p.step);
  const opts = readEpicOpts(cfg, epicKey);
  const r = runEpicLoop(epicKey, projectId, { repos: cur.repos, reviewLoopMax: clampReviewLoopMax(null, cfg), resumePoints, epicLabel: cur.label, ...opts });
  const pt = resumePoints.find((p) => p.key === card);
  return { ...r, resumed: true, step: pt ? pt.step : "", message: r.ok ? `${epicKey} 를 이어서 진행합니다 — ${card} 는 ${pt ? `${pt.step} 단계부터` : "단계를 다시 판정해"} 시작합니다.` : r.message };
}
app.post("/api/epics/:key/run/card", (req, res) => {
  const key = req.params.key;
  const card = String((req.body || {}).card || "");
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key) || !/^[A-Z][A-Z0-9]+-[0-9]+$/.test(card)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  {
    const off = lib.disabledMessage(getProject(String((req.query && req.query.project) || (req.body && req.body.project) || defaultProjectId() || "")));
    if (off) return res.json({ ok: false, message: off });
  }
  try {
    const { id, cfg } = resolveProject(req);
    res.json(epicCardRetry(cfg, id, key, card, !!(req.body || {}).skip));
  } catch (e) { fail(res, e); }
});
// 에이전트가 낸 선택지 중 하나를 고른다(Slack [선택] 버튼 · 결정 대기 자동 결정 공용). 결정 코멘트를 PR·Jira 에 남긴 뒤
// 그 카드를 다시 시도한다. 선택지는 러너가 중단 알림을 보낼 때 남긴 <KEY>.decision.json 에서 읽는다 — 버튼 value 에는 선택지 id 만 싣는다.
const decisionPath = (cfg, key) => path.join(stateDirOf(cfg), `${key}.decision.json`);
async function applyDecision(cfg, cred, projectId, key, optionId, o) {
  const opt0 = o || {};
  const file = decisionPath(cfg, key);
  const d = lib.readJson(file, null);
  if (!d || !Array.isArray(d.options)) return { ok: false, message: "고를 선택지가 없습니다(이미 골랐거나 카드가 다시 시작됨)." };
  const opt = d.options.find((x) => x.id === String(optionId || ""));
  if (!opt) return { ok: false, message: "알 수 없는 선택지입니다." };
  const body = lib.decisionComment(d, opt, opt0.auto || null);
  const posted = [];
  if (d.owner && d.number) {
    const tmp = path.join(stateDirOf(cfg), `${key}.decision-comment.md`);
    fs.writeFileSync(tmp, body);
    const r = await gh(["pr", "comment", String(d.number), "--repo", d.owner, "--body-file", tmp], cred);
    try { fs.unlinkSync(tmp); } catch {}
    if (!r.ok) return { ok: false, message: `PR 코멘트 실패: ${(r.stderr || "").slice(0, 160)}` };
    posted.push(`${d.owner}#${d.number}`);
  }
  try { await jiraReq("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: mdToADF(body) }, cfg, cred); posted.push(key); }
  catch (e) { return { ok: false, message: `Jira 코멘트 실패: ${String(e.message || e).slice(0, 160)}`, posted }; }
  try { fs.unlinkSync(file); } catch {}
  const epic = String(opt0.epic || d.epic || "");
  const retry = /^[A-Z][A-Z0-9]+-[0-9]+$/.test(epic) ? epicCardRetry(cfg, projectId, epic, key, false) : { ok: false, message: "에픽 정보가 없어 다시 시도는 하지 않았습니다." };
  return { ok: true, option: opt.id, label: opt.label, question: d.question || "", posted, retry, message: `결정 (${opt.id})${opt0.auto ? " · 자동" : ""} 코멘트를 남겼습니다(${posted.join(", ")}). ${retry.message || ""}`.trim() };
}
app.post("/api/cards/:key/decide", async (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { id, cfg, cred } = resolveProject(req);
    res.json(await applyDecision(cfg, cred, id, key, (req.body || {}).option, { epic: (req.body || {}).epic }));
  } catch (e) { fail(res, e); }
});
// 결정 대기 자동 결정 — 에픽 옵션 autoDecide 가 켜져 있고, 선택지가 나온 뒤 autoDecideAfterMin 분이 지나도
// 아무도 고르지 않았으면 에이전트 권장안(DECISION_DEFAULT, 서비스 안정성 우선)으로 정한다. 러너는 멈추면 끝나므로 여기서 본다.
// 한 선택지는 한 번만 시도한다(autoTriedAt) — 코멘트가 실패하면 사람이 보도록 Slack 으로 알리고 손을 뗀다.
async function autoDecidePending(now) {
  const seen = new Set();
  for (const p of listProjects()) {
    if (!lib.projectEnabled(p)) continue;
    const cfg = getProject(p.id);
    const dir = stateDirOf(cfg);
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".decision.json")); } catch { continue; }
    for (const f of files) {
      const file = path.join(dir, f);
      if (seen.has(file)) continue;
      const d = lib.readJson(file, null);
      if (!d || !d.card || !d.epic || (d.project && d.project !== p.id)) continue;   // 상태 폴더를 공유하는 남의 선택지는 건너뜀
      seen.add(file);
      const opts = readEpicOpts(cfg, d.epic);
      const due = lib.autoDecisionDue(d, opts, now);
      if (!due.due) continue;
      try { fs.writeFileSync(file, JSON.stringify({ ...d, autoTriedAt: new Date().toISOString() }, null, 2)); } catch { continue; }
      const cred = getProjectCreds(p.id);
      const r = await applyDecision(cfg, cred, p.id, d.card, d.recommended.id, { auto: { afterMin: opts.autoDecideAfterMin }, epic: d.epic });
      const opt = (d.options || []).find((x) => x.id === d.recommended.id) || {};
      console.log(`[auto-decide] ${p.id} ${d.card}: ${r.ok ? `(${d.recommended.id}) 자동 결정` : `실패 — ${r.message}`}`);
      if (cred.slackWebhookUrl) {
        const text = r.ok
          ? `🤖 [${d.epic}] ${d.card} — ${opts.autoDecideAfterMin}분 동안 결정이 없어 서비스 안정성 우선 권장안 ${d.recommended.id}) 로 자동 결정했습니다.\n• ${opt.label || ""}${d.recommended.why ? `\n• 이유: ${d.recommended.why}` : ""}\n${(r.retry && r.retry.message) || ""}`
          : `⚠️ [${d.epic}] ${d.card} — 결정 대기 자동 결정 실패: ${r.message}. 직접 골라 주세요.`;
        try { await fetch(cred.slackWebhookUrl, { method: "POST", headers: { "Content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10000) }); } catch {}
      }
    }
  }
}
// 자동 병합 옵션 변경 — 실행 중에도 즉시 반영된다(러너가 await-merge 폴링마다 옵션 파일을 다시 읽음).
// body { autoMerge, autoMergeAfterMin, autoRetry, autoRetryMax, autoResolveConflict, conflictAfterMin, parallelExtra } — 준 것만 바꾼다.
// parallelExtra 는 러너가 빈 슬롯을 채울 때마다 다시 읽는다(줄이면 돌던 카드는 끝까지, 새 카드만 덜 띄운다).
app.post("/api/epics/:key/run/options", (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { cfg } = resolveProject(req);
    const b = req.body || {};
    const cur = readEpicOpts(cfg, key);
    const opts = writeEpicOpts(cfg, key, {
      autoMerge: b.autoMerge === undefined ? cur.autoMerge : !!b.autoMerge,
      autoMergeAfterMin: b.autoMergeAfterMin === undefined ? cur.autoMergeAfterMin : b.autoMergeAfterMin,
      autoRetry: b.autoRetry === undefined ? cur.autoRetry : !!b.autoRetry,
      autoRetryMax: b.autoRetryMax === undefined ? cur.autoRetryMax : b.autoRetryMax,
      autoResolveConflict: b.autoResolveConflict === undefined ? cur.autoResolveConflict : !!b.autoResolveConflict,
      conflictAfterMin: b.conflictAfterMin === undefined ? cur.conflictAfterMin : b.conflictAfterMin,
      parallelExtra: b.parallelExtra === undefined ? cur.parallelExtra : b.parallelExtra,
      autoDecide: b.autoDecide === undefined ? cur.autoDecide : !!b.autoDecide,
      autoDecideAfterMin: b.autoDecideAfterMin === undefined ? cur.autoDecideAfterMin : b.autoDecideAfterMin,
    });
    // 재시도 설정을 바꾸면 예정 시각을 다시 계산하도록 기록을 비운다
    if (b.autoRetry !== undefined || b.autoRetryMax !== undefined) clearEpicRetry(cfg, key);
    const msg = [
      opts.autoMerge ? `자동 병합 켜짐(승인 후 ${opts.autoMergeAfterMin}분)` : "자동 병합 꺼짐",
      opts.autoRetry ? `자동 재시도 켜짐(최대 ${opts.autoRetryMax}회)` : "자동 재시도 꺼짐",
      opts.autoResolveConflict ? `자동 충돌 해소 켜짐(${opts.conflictAfterMin}분)` : "자동 충돌 해소 꺼짐",
      opts.autoDecide ? `결정 대기 자동 결정 켜짐(${opts.autoDecideAfterMin}분)` : "결정 대기 자동 결정 꺼짐",
      opts.parallelExtra ? `동시 실행 ${1 + opts.parallelExtra}개` : "순차 실행",
    ].join(" · ");
    res.json({ ok: true, opts, message: msg });
  } catch (e) { fail(res, e); }
});

// 에픽 연속 개발 중지 — 중지 플래그를 먼저 쓰고 프로세스 트리를 종료(진행 중 하위 작업도 함께 종료)
app.post("/api/epics/:key/run/stop", (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { cfg } = resolveProject(req);
    const st = epicRunStatus(cfg, key);
    if (!st.running) return res.json({ ok: false, message: "실행 중인 에픽 연속 개발이 없습니다." });
    const stateDir = stateDirOf(cfg);
    try { fs.writeFileSync(path.join(stateDir, `${key}.epic.stop`), new Date().toISOString()); } catch {}
    const tree = [...descendantPids(st.pid), st.pid];   // 하위(엔진·스크립트) 먼저, 러너 마지막
    for (const p of tree) { try { process.kill(p, "SIGTERM"); } catch {} }
    setTimeout(() => {   // SIGKILL 은 정리 훅 미실행 → 락을 직접 치운다(상태 파일은 남김)
      for (const p of [st.pid, ...descendantPids(st.pid)].filter(isAlive)) { try { process.kill(p, "SIGKILL"); } catch {} }
      const lockDir = path.join(stateDir, `${key}.epic.lock`);
      let lockPid = null; try { lockPid = parseInt(fs.readFileSync(`${lockDir}.pid`, "utf8").trim(), 10) || null; } catch {}
      if (!lib.stopLockClearable(lockPid, st.pid, isAlive)) return;   // 6초 안에 재개된 새 러너의 락
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
      for (const f of [`${lockDir}.pid`, `${lockDir}.phase`, path.join(stateDir, `${key}.epic.stop`)]) { try { fs.unlinkSync(f); } catch {} }
    }, 6000);
    res.json({ ok: true, killed: tree.length, message: `에픽 연속 개발 중지 요청됨 (pid ${st.pid})` });
  } catch (e) { fail(res, e); }
});

// 기존 카드의 대상 repo 라벨(repo_<name>) 설정 — 프로젝트 repo 목록과 교집합만 반영
app.post("/api/cards/:key/repos", async (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { cfg, cred } = resolveProject(req);
    const projNames = normalizeRepos(cfg).map((r) => r.name);
    const want = (Array.isArray(req.body && req.body.repos) ? req.body.repos : []).filter((n) => projNames.includes(n));
    const issue = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=labels`, null, cfg, cred);
    const cur = (issue.fields && issue.fields.labels) || [];
    const curRepo = cur.filter((l) => l.indexOf(REPO_LABEL_PREFIX) === 0);
    const desired = want.map((n) => REPO_LABEL_PREFIX + n);
    const ops = [];
    desired.filter((l) => !curRepo.includes(l)).forEach((l) => ops.push({ add: l }));
    curRepo.filter((l) => !desired.includes(l)).forEach((l) => ops.push({ remove: l }));
    if (ops.length) await jiraReq("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, { update: { labels: ops } }, cfg, cred);
    res.json({ ok: true, repos: want });
  } catch (e) { fail(res, e); }
});

// 봇(자동화) GitHub 로그인 — PR author 로 자동화/사람 PR 구분(비면 판별 불가 → 전체를 자동화로 간주하는 폴백)
async function ghUserLogin(cred) {
  try { const r = await gh(["api", "user", "--jq", ".login"], cred); return r.ok ? (r.stdout || "").trim() : ""; } catch { return ""; }
}
// 카드의 '모든' PR(대상 repo들) — author/state 포함. 1:N 표현·병합·완료 판정에 공통 사용.
async function listCardPRs(repos, key, cred) {
  const out = [];
  for (const repo of repos) {
    const or = ownerRepo(repo.url); if (!or) continue;
    const list = await gh(["pr", "list", "--repo", or, "--search", key, "--state", "all", "--json", "number,url,title,state,headRefName,headRefOid,baseRefName,isDraft,author,createdAt,mergeable,mergeStateStatus,statusCheckRollup"], cred);
    // 조회 실패를 'PR 없음'으로 삼키면 안 된다. gh 검색은 분당 30회 제한에 걸리면 빈손으로 돌아오는데,
    // 그걸 '이 카드엔 PR 이 없다'로 읽어 자동 병합이 아무것도 못 찾고 실패한 적이 있다(원인도 안 남았다).
    if (!list.ok) throw new Error(`${repo.name}: PR 목록 조회 실패 — ${(list.stderr || "").trim().slice(0, 160)}`);
    let prs = []; try { prs = JSON.parse(list.stdout || "[]"); } catch (e) { throw new Error(`${repo.name}: PR 목록 파싱 실패 — ${e.message}`); }
    for (const pr of prs) out.push({ repo: repo.name, owner: or, number: pr.number, url: pr.url, title: pr.title, state: pr.state, branch: pr.headRefName || "", sha: pr.headRefOid || "", base: pr.baseRefName || "", isDraft: !!pr.isDraft, author: (pr.author && pr.author.login) || "", createdAt: pr.createdAt || "", mergeable: pr.mergeable || "UNKNOWN", mergeState: pr.mergeStateStatus || "UNKNOWN", ci: lib.ciStateOf(pr.statusCheckRollup), ciFailed: lib.failedChecks(pr.statusCheckRollup) });
  }
  return out;
}
// 시스템이 관리하는 설명 섹션 heading — 재실행 시 해당 섹션만 제자리 교체하기 위한 경계 인식용.
const MANAGED_SECTIONS = new Set(["완료 내역", "🤖 Claude 고도화 설명"]);
const isManagedHeading = (n) => n && n.type === "heading" && MANAGED_SECTIONS.has(adfToText(n).trim());
// markdown 섹션을 카드 설명 ADF 에 안전하게 반영(기존 노드·이미지 보존).
// append-summary.js 와 동일하게 markdown↔ADF 왕복 없이 붙여넣은 이미지 media 노드를 보존한다.
// 같은 heading 의 기존 섹션이 있으면 다음 관리 섹션(또는 끝)까지만 제자리 교체 → 뒤따르는 다른 관리 섹션(예: 완료 내역)은 보존.
async function appendMarkdownSection(cfg, cred, key, heading, markdown) {
  const issue = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=description`, null, cfg, cred);
  const adf = (issue.fields && issue.fields.description) || { type: "doc", version: 1, content: [] };
  if (!Array.isArray(adf.content)) adf.content = [];
  const section = [
    { type: "rule" },
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: heading }] },
    ...mdToADF(markdown).content,
  ];
  const idx = adf.content.findIndex((n) => n && n.type === "heading" && adfToText(n).trim() === heading);
  if (idx === -1) { adf.content.push(...section); }
  else {
    let start = idx; if (start > 0 && adf.content[start - 1] && adf.content[start - 1].type === "rule") start -= 1;
    let end = adf.content.length;   // 다음 관리 섹션 heading 직전까지가 이 섹션의 범위(본문 내 ## 소제목은 관리 heading 이 아님)
    for (let j = idx + 1; j < adf.content.length; j++) {
      if (isManagedHeading(adf.content[j])) { end = (adf.content[j - 1] && adf.content[j - 1].type === "rule") ? j - 1 : j; break; }
    }
    adf.content.splice(start, end - start, ...section);
  }
  await jiraReq("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, { fields: { description: adf } }, cfg, cred);
}
// 완료 내역 append(머지 시점 최종 내용으로 갱신) — 서버에서 직접 수행.
async function appendCompletionSummary(cfg, cred, key, markdown) {
  return appendMarkdownSection(cfg, cred, key, "완료 내역", markdown);
}
// 머지된 PR 들의 최종 본문으로 완료 내역 markdown 구성(PR 본문은 rework 시 갱신되므로 최종 반영 내용).
async function buildMergeSummaryMd(mergedPRs, cred) {
  const parts = [];
  for (const pr of mergedPRs) {
    let body = "", title = "";
    try { const v = await gh(["pr", "view", String(pr.number), "--repo", pr.owner, "--json", "title,body"], cred); const d = JSON.parse(v.stdout || "{}"); body = (d.body || "").trim(); title = d.title || ""; } catch {}
    parts.push(`### ${pr.owner}#${pr.number}${title ? ` — ${title}` : ""}\n\n${body || "(PR 본문 없음)"}\n\n- PR: ${pr.url}\n- 브랜치: ${pr.branch || "-"}`);
  }
  const stamp = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
  return `PR 병합으로 최종 반영된 내용입니다(머지 시점 기준).\n\n${parts.join("\n\n---\n\n")}\n\n- 병합 완료 일시: ${stamp}`;
}
// 카드 완료 확정(공통): 상태 전환 + prOpen 라벨 제거 + clone 정리 + 이력 기록 + '완료 내역'을 최종 머지 내용으로 갱신
async function finalizeCardDone(id, cfg, cred, key, mergedPRs, errors) {
  let doneStatus = null;
  try { doneStatus = await transitionToDone(key, cfg, cred); } catch (e) { if (errors) errors.push(`상태전환: ${e.message}`); }
  try { await jiraReq("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, { update: { labels: [{ remove: cfg.prOpenLabel || "claude-pr" }] } }, cfg, cred); } catch {}
  // 머지 시점에 최종 PR 본문으로 완료 내역 갱신(리뷰/rework 로 바뀐 최종 내용 반영, 이미지 보존)
  try { await appendCompletionSummary(cfg, cred, key, await buildMergeSummaryMd(mergedPRs, cred)); } catch (e) { if (errors) errors.push(`완료 내역 갱신: ${e.message}`); }
  const rc = removeCardClones(cfg, key);
  appendHistory(id, key, "merge", "merged", (mergedPRs[0] && mergedPRs[0].url) || "", (mergedPRs[0] && mergedPRs[0].branch) || "");
  return { doneStatus, removed: rc.removed };
}
// 자동화(봇) PR 이 모두 병합됐으면(열린 봇 PR 0 · 병합 봇 PR ≥1) 카드 완료. 사람 PR 은 완료 판정에서 제외.
async function maybeFinalizeCard(id, cfg, cred, key, repos, botLogin) {
  // prBelongsToCard: gh --search 가 PR 본문까지 훑어 형제 카드의 PR 까지 끌어오므로 브랜치/제목으로 재확인.
  // 이게 없으면 '다른 카드의 PR 이 병합됨' 만으로 이 카드가 완료 처리될 수 있다(자동화 PR 은 항상 브랜치에 키가 있다).
  const bot = (await listCardPRs(repos, key, cred))
    .filter((p) => (!botLogin || p.author === botLogin) && lib.prBelongsToCard(p, key));
  const openBot = bot.filter((p) => p.state === "OPEN");
  const mergedBot = bot.filter((p) => p.state === "MERGED");
  if (mergedBot.length && openBot.length === 0) {
    const fin = await finalizeCardDone(id, cfg, cred, key, mergedBot, []);
    return { finalized: true, ...fin };
  }
  return { finalized: false };
}

// 카드의 PR 목록(1:N) — 자동화/사람 PR 구분(isBot) 포함
app.get("/api/cards/:key/prs", async (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { cfg, cred } = resolveProject(req);
    const repos = normalizeRepos(cfg);   // PR 탐색: build 대상 라벨과 무관하게 프로젝트 전 repo 검색(연동 PR 이 어느 repo 에 있든 인식)
    const botLogin = await ghUserLogin(cred);
    let prs = (await listCardPRs(repos, key, cred)).map((p) => ({ ...p, isBot: !botLogin || p.author === botLogin }));
    // ?strict=1 — 브랜치/제목에 키가 있는 PR 만. gh 의 --search 는 PR 본문까지 전문 검색해
    // 본문이 다른 카드 키를 언급한 PR 까지 끌어오므로, 정확한 목록이 필요한 곳에서 쓴다.
    if (req.query.strict === "1") prs = prs.filter((p) => lib.prBelongsToCard(p, key));
    // ?approved=1 — 열린 PR 마다 리뷰 승인 마커를 확인해 approved 를 붙인다(PR 당 API 1회라 opt-in).
    // 에픽 연속 개발의 '병합 대기 PR' 목록이 "리뷰 승인됐는지" 를 함께 보여주기 위해 사용.
    if (req.query.approved === "1") {
      prs = await Promise.all(prs.map(async (p) => {
        if (p.state !== "OPEN") return p;
        // 러너와 같은 판정 — 승인 마커가 지금 head 에 대한 것일 때만 승인(lib.approvalOf)
        const r = await gh(["api", `repos/${p.owner}/issues/${p.number}/comments?per_page=100`, "--jq", "[.[] | {id, body, createdAt: .created_at}]"], cred);
        let comments = [];
        try { comments = JSON.parse(r.stdout || "[]") || []; } catch {}
        const head = { sha: p.sha || "", committedAt: "" };
        if (head.sha && lib.approvalNeedsCommitTime(comments)) {
          const c = await gh(["api", `repos/${p.owner}/commits/${head.sha}`, "--jq", ".commit.committer.date"], cred);
          if (c.ok) head.committedAt = String(c.stdout || "").trim();
        }
        const { approved, staleIds } = lib.approvalOf(comments, head);
        return { ...p, approved, staleApproval: staleIds.length > 0 };
      }));
    }
    res.json({ ok: true, prs, botLogin });
  } catch (e) { fail(res, e); }
});

// 카드의 PR 병합 — body.{owner,number} 지정 시 '그 PR 하나만'(사람 PR 포함), 아니면 자동화(봇) PR 전체.
// 병합 후 자동화 PR 이 모두 병합됐으면 카드를 완료 처리한다.
app.post("/api/cards/:key/merge", async (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { id, cfg, cred } = resolveProject(req);
    const body = req.body || {};
    const repos = normalizeRepos(cfg);   // PR 탐색: build 대상 라벨과 무관하게 프로젝트 전 repo 검색(연동 PR 이 어느 repo 에 있든 인식)
    if (!repos.length) return res.json({ ok: false, message: "대상 repo 가 없습니다." });
    const botLogin = await ghUserLogin(cred);
    const allPRs = await listCardPRs(repos, key, cred);
    let targets;
    if (body.owner && body.number != null) {   // 개별 PR 지정(사용자가 명시 선택 — 사람 PR 도 가능)
      targets = allPRs.filter((p) => p.owner === body.owner && String(p.number) === String(body.number));
      if (!targets.length) return res.json({ ok: false, message: "지정한 PR 을 찾을 수 없습니다." });
    } else {                                    // 기본: 이 카드의 자동화(봇) PR 전체
      // 개별 지정이 아닐 때는 '이 카드의 PR' 로 한정한다 — 본문에 이 키를 언급한 형제 카드의 PR 이
      // --search 로 섞여 들어와 함께 병합되는 것을 막는다.
      targets = allPRs.filter((p) => (!botLogin || p.author === botLogin) && lib.prBelongsToCard(p, key));
      // 대상이 없으면 '왜 없는지'를 실어 보낸다. 예전엔 ok:false 만 돌려보내 호출부(에픽 러너)가
      // 사유 자리에 상태코드를 찍었다 — 로그에 'HTTP 200' 만 남아 원인을 못 찾았다.
      if (!targets.length) {
        const mine = allPRs.filter((p) => lib.prBelongsToCard(p, key));
        return res.json({
          ok: false, merged: 0, errors: [],
          message: mine.length
            ? `이 카드의 PR ${mine.length}건이 모두 자동화(${botLogin || "봇"}) PR 이 아닙니다. 사람 PR 은 개별 선택으로 병합하세요.`
            : `이 카드(${key})의 PR 을 찾지 못했습니다. repo ${repos.length}개를 검색했습니다 — PR 이 아직 없거나 GitHub 검색이 일시적으로 실패했을 수 있습니다.`,
        });
      }
    }
    const mergedUrls = [], branches = [], errors = [];
    for (const pr of targets) {
      if (pr.state === "MERGED") { mergedUrls.push(pr.url); branches.push(pr.branch); continue; }
      if (pr.state !== "OPEN") continue;
      // CI 게이트 — 빨간 채로 병합하지 않는다. develop 에 브랜치 보호가 없는 repo 에서는
      // GitHub 가 막아주지 않으므로 여기가 유일한 방어선이다. force 는 사람이 확인하고 넘길 때만.
      if (!body.force && (pr.ci === "fail" || pr.ci === "pending")) {
        const names = (pr.ciFailed || []).map((f) => f.name).join(", ");
        errors.push(pr.ci === "fail"
          ? `${pr.repo} #${pr.number}: CI 실패로 병합하지 않았습니다${names ? ` (${names})` : ""}`
          : `${pr.repo} #${pr.number}: CI 가 아직 진행 중이라 병합하지 않았습니다`);
        continue;
      }
      let r = await gh(["pr", "merge", String(pr.number), "--repo", pr.owner, "--rebase", "--delete-branch"], cred);
      // merge 커밋이 섞인 브랜치는 rebase 병합이 안 된다 — 충돌이 아니므로 merge commit 으로 다시 시도.
      if (!r.ok && lib.rebaseMergeUnsupported(r.stderr)) {
        r = await gh(["pr", "merge", String(pr.number), "--repo", pr.owner, "--merge", "--delete-branch"], cred);
      }
      if (r.ok) { mergedUrls.push(pr.url); branches.push(pr.branch); } else errors.push(`${pr.repo} #${pr.number}: ${(r.stderr || "").trim().slice(0, 160)}`);
    }
    let doneStatus = null, removed = [];
    if (mergedUrls.length) {
      const fin = await maybeFinalizeCard(id, cfg, cred, key, repos, botLogin);
      if (fin.finalized) { doneStatus = fin.doneStatus; removed = fin.removed; }
    }
    res.json({ ok: mergedUrls.length > 0, merged: mergedUrls.length, doneStatus, errors, prs: mergedUrls, removed });
  } catch (e) { fail(res, e); }
});

// 외부(대시보드 밖)에서 병합된 카드 자동 완료: 자동화(봇) PR 이 모두 병합됐으면 완료 처리(사람 PR 은 무시).
async function completeMergedCards(id) {
  const cfg = getConfig(id), cred = getCreds(id);
  if (!cfg.jiraSite || !cred || !cred.atlassianToken) return { completed: [] };
  let data; try { data = await jiraSearch(detectJql("review", cfg), cfg, cred); } catch { return { completed: [] }; }
  const botLogin = await ghUserLogin(cred);
  const completed = [];
  for (const i of (data.issues || [])) {
    const key = i.key;
    const repos = normalizeRepos(cfg);   // 완료 판정도 프로젝트 전 repo 의 PR 로
    if (!repos.length) continue;
    try { const fin = await maybeFinalizeCard(id, cfg, cred, key, repos, botLogin); if (fin.finalized) completed.push(key); } catch {}
  }
  return { completed };
}
// 외부 병합 동기화(수동 트리거) — project 지정 시 해당 프로젝트, 없으면 전 프로젝트
app.post("/api/cards/sync-merged", async (req, res) => {
  try {
    const pid = req.query.project || (req.body && req.body.project);
    const ids = pid ? [pid] : listProjects().filter(lib.projectEnabled).map((p) => p.id);
    const completed = [];
    for (const id of ids) { try { const r = await completeMergedCards(id); r.completed.forEach((k) => completed.push({ project: id, key: k })); } catch {} }
    res.json({ ok: true, completed });
  } catch (e) { fail(res, e); }
});

// 카드의 PR 리뷰 내용(리뷰·PR 코멘트·인라인 코멘트) 조회 — 카드 상세의 '리뷰' 영역에서 표시
app.get("/api/cards/:key/reviews", async (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { cfg, cred } = resolveProject(req);
    const repos = normalizeRepos(cfg);   // PR 탐색: build 대상 라벨과 무관하게 프로젝트 전 repo 검색(연동 PR 이 어느 repo 에 있든 인식)
    const results = [];
    for (const r of repos) { try { results.push(...await repoPRReviews(r, key, cred)); } catch { /* repo 단위 실패는 건너뜀 */ } }
    res.json({ ok: true, prs: results });
  } catch (e) { fail(res, e); }
});

// REST 탐지
app.get("/api/detect/:mode", async (req, res) => {
  if (!["plan", "build", "review"].includes(req.params.mode)) return res.status(400).json({ ok: false, message: "mode 오류" });
  try {
    const { cfg, cred } = resolveProject(req);
    const data = await jiraSearch(detectJql(req.params.mode, cfg), cfg, cred);
    res.json({ ok: true, mode: req.params.mode, keys: (data.issues || []).map((i) => i.key) });
  } catch (e) { fail(res, e); }
});

// 로그
app.get("/api/logs/:type", (req, res) => {
  if (!["plan", "build", "review", "epic"].includes(req.params.type)) return res.status(400).json({ ok: false, message: "type 오류" });
  const lines = Math.min(parseInt(req.query.lines || "200", 10), 2000);
  const logPath = path.join(SCRIPTS_DIR, `loop-${req.params.type}.log`);
  if (!fs.existsSync(logPath)) return res.json({ log: "(로그 파일 없음 — 아직 실행 전)" });
  res.json({ log: fs.readFileSync(logPath, "utf8").split("\n").slice(-lines).join("\n") });
});
app.post("/api/logs/:type/clear", (req, res) => {
  if (!["plan", "build", "review", "epic"].includes(req.params.type)) return res.status(400).json({ ok: false, message: "type 오류" });
  try { fs.writeFileSync(path.join(SCRIPTS_DIR, `loop-${req.params.type}.log`), ""); res.json({ ok: true }); }
  catch (e) { fail(res, e); }
});

// 카드 상태
const myselfCache = new Map();   // cred 토큰 → 내 accountId(할당자=나 판별용)
async function myAccountId(cfg, cred) {
  const k = (cred && cred.atlassianToken) || "";
  if (myselfCache.has(k)) return myselfCache.get(k);
  let id = "";
  try { const me = await jiraReq("GET", "/rest/api/3/myself", null, cfg, cred); id = (me && me.accountId) || ""; } catch {}
  myselfCache.set(k, id);
  return id;
}
// 프로젝트 상태 파이프라인 조회 — 설정의 '상태 → 단계 매핑' UI 에서 사용
app.get("/api/jira/statuses", async (req, res) => {
  try {
    const { cfg, cred } = resolveProject(req);
    if (!cfg.projectKey) throw new Error("프로젝트 키가 설정되지 않았습니다.");
    const data = await jiraReq("GET", `/rest/api/3/project/${encodeURIComponent(cfg.projectKey)}/statuses`, null, cfg, cred);
    const seen = new Set(), statuses = [];
    for (const t of (data || [])) for (const s of (t.statuses || [])) {
      if (seen.has(s.name)) continue; seen.add(s.name);
      statuses.push({ name: s.name, category: (s.statusCategory && s.statusCategory.key) || "" });
    }
    res.json({ ok: true, statuses });
  } catch (e) { fail(res, e); }
});
// 한 프로젝트의 트리거 카드 목록 + 단계 판정(처리 중 락 > 상태매핑 > 완료 > 라벨). /api/cards·/api/active 공용.
async function buildProjectCards(cfg, cred) {
  const proj = cfg.projectKey ? ` AND project = "${cfg.projectKey}"` : "";
  // 할당자 무관하게 트리거(claude-work) 카드를 모두 인식. 각 카드에 assignedToMe 플래그로 구분.
  const data = await jiraSearch(`${triggerClause(cfg)}${proj} ORDER BY created DESC`, cfg, cred);
  const myId = await myAccountId(cfg, cred);
  const stateDir = path.join(cfg.cloneBase || path.join(cfg.workDir || SCRIPTS_DIR, "repos"), ".state");
  // 처리 중 여부: 카드별 락 + '살아있는' PID 확인. build/plan(<KEY>.lock)·review(<KEY>.review.lock)·
  // 리뷰 승인 루프(<KEY>.reviewloop.lock) 모두 인식.
  // 여러 단계가 동시에 돌 수 있으므로(예: build+review) 활성 단계 목록을 반환. 스테일 락(죽은 PID)은 제외.
  const procPhases = (key) => lib.cardProcPhases(stateDir, key, isAlive);
  const labelStage = (it) => {
    if (it.labels.includes(cfg.failedLabel)) return "failed";
    if (it.labels.includes(cfg.prOpenLabel)) return "await-merge";   // PR 올림 → 병합 대기
    const planned = it.labels.includes(cfg.plannedLabel), answered = it.labels.includes(cfg.answeredLabel);
    if (planned && answered) return "build-ready";
    if (planned) return "awaiting-answer";
    return "plan-ready";
  };
  return (data.issues || []).map((i) => {
    const catKey = i.fields.status?.statusCategory?.key; // "new" | "indeterminate" | "done"
    const assignee = i.fields.assignee;
    const assignedToMe = !!myId && !!assignee && assignee.accountId === myId;
    const it = { key: i.key, summary: i.fields.summary, status: i.fields.status?.name, labels: i.fields.labels || [], url: `https://${cfg.jiraSite}/browse/${i.key}`, assignedToMe, assignee: (assignee && assignee.displayName) || null, updated: i.fields.updated || null };
    const phases = procPhases(i.key);
    const proc = phases.join("+") || null;   // 배지 표기용(예: "build+review")
    const mapped = (cfg.statusStageMap || {})[it.status];   // 설정에서 이 상태를 특정 단계로 강제 매핑
    let stage;
    if (phases.length) stage = "processing";                               // 실행 중(살아있는 락)이면 최우선 → 완료 상태여도 중지 가능
    else if (mapped) stage = mapped;                                       // 상태→단계 매핑(예: QA READY → done)
    else if (catKey === "done" || effectiveDoneStatuses(cfg).includes(it.status)) stage = "done"; // 상태 카테고리 Done 이거나 '완료로 인식' 상태(doneStatus ∪ 매핑 완료)
    else stage = labelStage(it);
    return { ...it, stage, proc, procPhases: phases };
  });
}

app.get("/api/cards", async (req, res) => {
  try { const { cfg, cred } = resolveProject(req); res.json({ ok: true, issues: await buildProjectCards(cfg, cred) }); }
  catch (e) { fail(res, e); }
});

// 전 프로젝트의 '활성(완료 전)' 작업을 한 곳에 취합 — 프로젝트 헤더를 매번 열지 않고 확인.
// 처리 중(살아있는 락) 카드는 procPhases 로 표시되어 실시간 강조된다. 프로젝트별 조회 실패는 errors 로 분리.
app.get("/api/active", async (req, res) => {
  try {
    const issues = [], errors = [];
    for (const p of listProjects()) {
      if (!p.projectKey || !lib.projectEnabled(p)) continue;   // 프로젝트 키 없음·비활성이면 대상 아님
      const cfg = getProject(p.id), cred = getProjectCreds(p.id);
      try {
        for (const it of await buildProjectCards(cfg, cred)) {
          if (it.stage === "done") continue;   // 완료 카드는 제외(진행 중만)
          issues.push({ ...it, project: p.id, projectName: p.name || p.id });
        }
      } catch (e) { errors.push({ project: p.id, message: e.message }); }
    }
    // 단계 설정 시각(Jira updated) 최신순 — 방금 단계가 바뀐 카드가 위로.
    issues.sort((a, b) => new Date(b.updated || 0) - new Date(a.updated || 0));
    res.json({ ok: true, issues, errors });
  } catch (e) { fail(res, e); }
});

// 카드 등록 메타
app.get("/api/jira/meta", async (req, res) => {
  try {
    const { cfg, cred } = resolveProject(req);
    if (!cfg.projectKey) throw new Error("프로젝트 키가 설정되지 않았습니다.");
    const issueTypes = await projectIssueTypes(cfg, cred, true);   // 명시적 새로고침이므로 캐시를 갱신
    let epics = [];
    try {
      const data = await jiraSearch(lib.epicSearchJql(cfg.projectKey, issueTypes), cfg, cred);
      epics = (data.issues || []).map((i) => ({ key: i.key, summary: i.fields.summary }));
    } catch {}
    res.json({ ok: true, projectKey: cfg.projectKey, issueTypes, epics, epicLabel: lib.epicTypeLabel(issueTypes) });
  } catch (e) { fail(res, e); }
});

// 러프 설명 → Claude 정리
app.post("/api/ai/refine-description", async (req, res) => {
  try {
    const { cfg, cred } = resolveProject(req);
    const b = req.body || {};
    const text = String(b.text || "").trim();
    if (!text) throw new Error("변환할 설명을 입력하세요.");
    const prompt = `다음은 작성자가 러프하게 적은 Jira 작업 설명입니다. 개발 담당자가 보기 좋은 체계적인 한국어 설명으로 정리하세요.

규칙:
- 입력에 없는 사실/요구사항을 지어내지 마세요. 모호한 부분은 "(확인 필요)" 로 표시하세요.
- 다음 구조를 사용하세요: "## 배경/목적", "## 요구사항"(번호 목록), "## 완료 조건"(- [ ] 체크리스트).
- 결과 본문(마크다운)만 출력하세요. 머리말·맺음말·설명 등 본문 외 텍스트는 절대 출력하지 마세요.

[제목] ${String(b.summary || "").trim() || "(없음)"}
[러프 설명]
${text}`;
    const refined = await runClaude(prompt, cred, lib.resolveEngine(cfg));
    if (!refined) throw new Error("변환 결과가 비어 있습니다.");
    res.json({ ok: true, description: refined });
  } catch (e) { fail(res, e); }
});

// 기존 카드(툴 생성 여부 무관) 본문 → Claude 고도화. 미리보기만 생성하고 Jira 에는 반영하지 않음.
const ENHANCE_HEADING = "🤖 Claude 고도화 설명";
app.post("/api/jira/issue/:key/enhance", async (req, res) => {
  try {
    const { cfg, cred } = resolveProject(req);
    const key = req.params.key;
    const issue = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description`, null, cfg, cred);
    const summary = (issue.fields && issue.fields.summary) || "";
    let current = adfToText(issue.fields && issue.fields.description).trim();
    const hi = current.indexOf(ENHANCE_HEADING);   // 이전 고도화 섹션은 입력에서 제외(중복 고도화 방지)
    if (hi !== -1) current = current.slice(0, hi).trim();
    const prompt = `다음은 기존 Jira 카드의 본문입니다. 개발 담당자가 착수하기 좋도록 체계적인 한국어 설명으로 고도화(보강)하세요.

규칙:
- 입력에 없는 사실/요구사항을 지어내지 마세요. 모호한 부분은 "(확인 필요)" 로 표시하세요.
- 다음 구조를 사용하세요: "## 배경/목적", "## 요구사항"(번호 목록), "## 완료 조건"(- [ ] 체크리스트).
- 결과 본문(마크다운)만 출력하세요. 머리말·맺음말·설명 등 본문 외 텍스트는 절대 출력하지 마세요.

[제목] ${summary || "(없음)"}
[기존 본문]
${current || "(본문 없음)"}`;
    const enhanced = await runClaude(prompt, cred, lib.resolveEngine(cfg));
    if (!enhanced) throw new Error("고도화 결과가 비어 있습니다.");
    res.json({ ok: true, description: enhanced, heading: ENHANCE_HEADING });
  } catch (e) { fail(res, e); }
});

// 고도화 결과를 카드 설명 하단에 '🤖 Claude 고도화 설명' 섹션으로 반영(원문·이미지 보존, 재실행 시 같은 섹션 교체).
app.post("/api/jira/issue/:key/enhance/apply", async (req, res) => {
  try {
    const { cfg, cred } = resolveProject(req);
    const key = req.params.key;
    const markdown = String((req.body && req.body.description) || "").trim();
    if (!markdown) throw new Error("반영할 고도화 본문이 없습니다.");
    await appendMarkdownSection(cfg, cred, key, ENHANCE_HEADING, markdown);
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

// 카드 생성
app.post("/api/jira/issue", async (req, res) => {
  try {
    const { cfg, cred } = resolveProject(req);
    if (!cfg.projectKey) throw new Error("프로젝트 키가 설정되지 않았습니다.");
    const b = req.body || {};
    const summary = String(b.summary || "").trim();
    if (!summary) throw new Error("요약(summary)은 필수입니다.");
    const fields = { project: { key: cfg.projectKey }, issuetype: { name: b.issueType || "Task" }, summary };
    if (b.description) fields.description = toADF(b.description);
    const parentKey = String(b.parentKey || "").trim();
    let autoNote = "";
    if (parentKey) {
      try {
        const parent = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(parentKey)}?fields=issuetype`, null, cfg, cred);
        const proj2 = await jiraReq("GET", `/rest/api/3/project/${encodeURIComponent(cfg.projectKey)}`, null, cfg, cred);
        const pType = parent.fields && parent.fields.issuetype;
        const sub = (proj2.issueTypes || []).find((t) => t.subtask);
        const cType = (proj2.issueTypes || []).find((t) => t.name === fields.issuetype.name);
        const pLv = pType && pType.hierarchyLevel, cLv = cType && cType.hierarchyLevel;
        if (pLv != null && cLv != null && pLv !== cLv + 1) {
          const subName = sub ? sub.name : "Subtask";
          // 상위가 하위작업보다 한 단계 위(레벨0: 버그/작업/스토리)면, 그 아래로 가능한 건 Subtask 뿐 → 자동 전환
          if (sub && sub.hierarchyLevel != null && pLv === sub.hierarchyLevel + 1) {
            fields.issuetype = { name: sub.name };
            autoNote = `상위 ${parentKey}(${pType.name}) 하위라서 이슈 타입을 '${sub.name}'(으)로 자동 전환했습니다.`;
          } else {
            const e = new Error(cLv === 0 && pLv === 1
              ? `상위 ${parentKey} 가 에픽이 아니라 '${pType.name}'(레벨 ${pLv}) 입니다. 작업/스토리(레벨0)는 에픽 하위에만 둘 수 있습니다.`
              : `이슈 타입 '${fields.issuetype.name}'(레벨 ${cLv})과 상위 ${parentKey}(${pType.name}, 레벨 ${pLv})의 계층이 맞지 않습니다. 상위는 자식보다 한 단계 위여야 합니다(에픽 > 작업/스토리/버그 > 하위작업).`);
            e.hierarchy = true; throw e;
          }
        }
      } catch (e) { if (e.hierarchy) throw e; /* 검증 호출 실패(네트워크 등)는 무시하고 그대로 시도 */ }
      fields.parent = { key: parentKey };
    }
    const labels = [];
    if (b.addTriggerLabel) labels.push(cfg.triggerLabel || "claude-work");
    (Array.isArray(b.repos) ? b.repos : []).forEach((n) => { if (n) labels.push(REPO_LABEL_PREFIX + n); }); // 대상 repo 라벨
    if (labels.length) fields.labels = labels;
    if (b.assignSelf) { const me = await jiraReq("GET", "/rest/api/3/myself", null, cfg, cred); if (me.accountId) fields.assignee = { accountId: me.accountId }; }
    const created = await jiraReq("POST", "/rest/api/3/issue", { fields }, cfg, cred);
    const atts = Array.isArray(b.attachments) ? b.attachments : [];
    const attached = [], attachErrors = [];
    for (const a of atts) {
      try { await jiraAttach(created.key, a.filename, a.dataBase64, a.contentType, cfg, cred); attached.push(a.filename || "file"); }
      catch (e) { attachErrors.push(`${a.filename || "file"}: ${e.message}`); }
    }
    // 카드 전용 env: Jira 첨부 없이 로컬 card-envs/<KEY>.env 에 저장(빌드 시 그대로 읽어 각 repo 의 envDest 로 복사)
    if (String(b.env || "").trim()) {
      try {
        const p = cardEnvLocal(cfg, created.key);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, b.env, { mode: 0o600 });
        attached.push(`card-envs/${created.key}.env`);
      } catch (e) { attachErrors.push(`card env: ${e.message}`); }
    }
    res.json({ ok: true, key: created.key, url: `https://${cfg.jiraSite}/browse/${created.key}`, attached, attachErrors, note: autoNote });
  } catch (e) { fail(res, e); }
});

// 리뷰 루프는 에픽 러너(loop-epic.log)나 review 루프(loop-review.log)의 출력에 진행 줄을 남긴다. 끝부분만 읽는다.
function reviewStageFromLoopLogs(key) {
  for (const name of ["loop-epic.log", "loop-review.log"]) {
    try {
      const p = path.join(SCRIPTS_DIR, name);
      const size = fs.statSync(p).size;
      const len = Math.min(size, 2 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(p, "r");
      try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
      const stage = lib.reviewLoopStage(buf.toString("utf8"), key);
      if (stage) return stage;
    } catch {}
  }
  return null;
}

// 카드별 claude 실행 로그
app.get("/api/claude-log/:key/:phase", (req, res) => {
  const { key, phase } = req.params;
  if (!["plan", "build", "review"].includes(phase)) return res.status(400).json({ ok: false, message: "phase 오류" });
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "키 형식 오류" });
  try {
    const { cfg } = resolveProject(req);
    const p = path.join(cfg.workDir || SCRIPTS_DIR, "agent-logs", `${key}-${phase}.log`);
    if (!fs.existsSync(p)) {
      if (phase === "review") {
        const stage = reviewStageFromLoopLogs(key);
        if (stage) return res.json({ ok: true, log: `(리뷰 에이전트가 아직 실행되지 않았습니다)\n\n지금 단계: ${stage}\n\n리뷰 루프는 PR 의 CI 가 끝난 뒤 리뷰를 시작합니다. 리뷰가 시작되면 이 탭에 실행 로그가 나옵니다.` });
      }
      return res.json({ ok: true, log: "(아직 claude 실행 로그가 없습니다)" });
    }
    const lines = Math.min(parseInt(req.query.lines || "500", 10), 5000);
    res.json({ ok: true, log: fs.readFileSync(p, "utf8").split("\n").slice(-lines).join("\n") });
  } catch (e) { fail(res, e); }
});

// 카드 상세
app.get("/api/jira/issue/:key", async (req, res) => {
  try {
    const { cfg, cred } = resolveProject(req);
    const key = req.params.key;
    const issue = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,status,labels,attachment`, null, cfg, cred);
    const cs = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/comment?maxResults=50`, null, cfg, cred);
    const imgByName = {};
    const images = []; // 순서 보존 이미지 첨부 목록(alt 없는 미디어 노드 순서 매칭용)
    ((issue.fields && issue.fields.attachment) || []).forEach((a) => {
      if (String(a.mimeType || "").startsWith("image/")) {
        const att = { id: a.id, filename: a.filename, mimeType: a.mimeType };
        imgByName[a.filename] = att;
        images.push(att);
      }
    });
    const comments = (cs.comments || []).map((c) => ({ id: c.id, author: (c.author && c.author.displayName) || "?", accountId: c.author && c.author.accountId, created: c.created, body: adfToText(c.body), bodySegments: adfSegments(c.body, imgByName, images) }));
    let transitions = [];   // 현재 상태에서 워크플로상 갈 수 있는 상태(수동 전환 드롭다운용)
    try { const t = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, null, cfg, cred); transitions = (t.transitions || []).map((x) => ({ id: x.id, to: (x.to && x.to.name) || x.name })); } catch {}
    res.json({
      ok: true, key,
      summary: issue.fields && issue.fields.summary,
      status: issue.fields && issue.fields.status && issue.fields.status.name,
      labels: (issue.fields && issue.fields.labels) || [],
      description: adfToText(issue.fields && issue.fields.description),
      descriptionSegments: adfSegments(issue.fields && issue.fields.description, imgByName, images),
      // 인라인 임베드 여부와 무관하게 이슈의 '모든' 첨부(이미지·문서)를 목록으로 제공(프록시로 열람/다운로드)
      attachments: ((issue.fields && issue.fields.attachment) || []).map((a) => ({ id: a.id, filename: a.filename, mimeType: a.mimeType, size: a.size })),
      comments, transitions, url: `https://${cfg.jiraSite}/browse/${key}`,
      // plan 질문 코멘트에 담긴 "💡 제안:" 답변 → 대시보드가 답변란에 바로 채워 넣는다.
      suggested: lib.parseSuggestedAnswers(comments),
    });
  } catch (e) { fail(res, e); }
});

// 카드 첨부 이미지 프록시: 브라우저는 Jira 인증을 못 하므로 백엔드가 Basic auth 로 받아 스트리밍한다.
app.get("/api/jira/issue/:key/attachment/:id", async (req, res) => {
  try {
    const { cfg, cred } = resolveProject(req);
    if (!/^\d+$/.test(req.params.id)) return res.status(400).end();
    const url = `https://${cfg.jiraSite}/rest/api/3/attachment/content/${req.params.id}`;
    let up = await fetch(url, { headers: { Authorization: `Basic ${jiraAuth(cred)}` }, redirect: "manual" });
    const loc = up.headers.get("location");
    if (up.status >= 300 && up.status < 400 && loc) up = await fetch(loc); // 서명 URL(인증 헤더 미전달)
    if (!up.ok) return res.status(up.status).end();
    res.setHeader("Content-Type", up.headers.get("content-type") || "application/octet-stream");
    res.setHeader("Cache-Control", "private, max-age=300");
    res.end(Buffer.from(await up.arrayBuffer()));
  } catch (e) { res.status(502).end(); }
});

// 답변 코멘트
app.post("/api/jira/issue/:key/comment", async (req, res) => {
  try {
    const { cfg, cred } = resolveProject(req);
    const key = req.params.key;
    const body = String((req.body || {}).body || "").trim();
    if (!body) throw new Error("답변 내용을 입력하세요.");
    const replyTo = (req.body || {}).replyTo;
    await jiraReq("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: replyTo ? buildReplyADF(body, replyTo) : toADF(body) }, cfg, cred);
    let movedTo = null;
    if ((req.body || {}).markAnswered) {
      await jiraReq("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, { update: { labels: [{ add: cfg.answeredLabel || "claude-answered" }] } }, cfg, cred);
      // 답변 완료 → '개발 대기(build-ready)' 로 매핑된 Jira 상태로 전환(매핑돼 있고 전환 가능할 때)
      try { movedTo = await transitionToStageStatus(key, cfg, cred, "build-ready"); } catch {}
    }
    res.json({ ok: true, movedTo });
  } catch (e) { fail(res, e); }
});

// build 가 '이미 base 에 반영됨'(ALREADY_IMPLEMENTED)으로 끝난 카드 — 근거 코멘트 + 완료 전환 + 실패 라벨 제거.
// run-jira-agent.sh 가 호출한다. PR 이 없으니 병합 경로(/merge)의 완료 처리를 탈 수 없다.
app.post("/api/cards/:key/already-done", async (req, res) => {
  const key = req.params.key;
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { cfg, cred } = resolveProject(req);
    const doneStatus = await transitionToDone(key, cfg, cred);
    await jiraReq("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: toADF(lib.alreadyDoneComment((req.body || {}).evidence, doneStatus)) }, cfg, cred);
    try {
      await jiraReq("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, { update: { labels: [{ remove: cfg.failedLabel || "claude-failed" }] } }, cfg, cred);
    } catch {}
    res.json({ ok: true, doneStatus });
  } catch (e) { fail(res, e); }
});

// 카드의 Jira 상태 수동 전환(대시보드에서 직접) — transitionId 는 상세 응답의 transitions[].id
app.post("/api/jira/issue/:key/transition", async (req, res) => {
  try {
    const { cfg, cred } = resolveProject(req);
    const key = req.params.key;
    const transitionId = (req.body || {}).transitionId;
    if (!transitionId) throw new Error("전환 ID가 필요합니다.");
    await jiraReq("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: String(transitionId) } }, cfg, cred);
    const issue = await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=status`, null, cfg, cred);
    res.json({ ok: true, status: issue.fields && issue.fields.status && issue.fields.status.name });
  } catch (e) { fail(res, e); }
});

// 처리 이력 (?project 로 필터 가능)
// 키→티켓 제목 캐시(이력에 제목 열 표시용). 제목은 거의 안 변하므로 영속 캐시 → 4초 폴링 시 재조회 없음.
const summaryCache = new Map();
async function enrichSummaries(entries) {
  const byProject = new Map();   // project → 조회 필요한 키 Set
  for (const e of entries) {
    if (!e.key || !e.project || summaryCache.has(e.key)) continue;
    if (!byProject.has(e.project)) byProject.set(e.project, new Set());
    byProject.get(e.project).add(e.key);
  }
  for (const [pid, keySet] of byProject) {
    const cfg = getConfig(pid), cred = getCreds(pid);
    if (!cfg.jiraSite || !cred || !cred.atlassianToken) continue;
    const allKeys = [...keySet].filter((k) => /^[A-Z][A-Z0-9]+-[0-9]+$/.test(k));
    for (let i = 0; i < allKeys.length; i += 50) {   // JQL key IN(...) 길이 제한 회피 위해 50개씩 배치
      const keys = allKeys.slice(i, i + 50);
      try {
        const data = await jiraSearch(`key IN (${keys.join(",")})`, cfg, cred);
        for (const iss of (data.issues || [])) summaryCache.set(iss.key, (iss.fields && iss.fields.summary) || "");
      } catch {}
      for (const k of keys) if (!summaryCache.has(k)) summaryCache.set(k, "");   // 실패/누락 키 빈값 캐시(반복 조회 방지)
    }
  }
  return entries.map((e) => ({ ...e, summary: summaryCache.get(e.key) || "" }));
}
// 이력 변경 감지용 초경량 스탬프 — 프론트가 4초마다 이걸 보고 '바뀐 경우에만' 전체 이력을 받는다.
// (전체 이력은 파일 파싱 + Jira 제목 보강까지 하므로 매 폴링마다 부르면 낭비)
app.get("/api/history/stamp", (req, res) => {
  try {
    const st = fs.statSync(HISTORY_PATH);
    res.json({ ok: true, size: st.size, mtime: st.mtimeMs });
  } catch { res.json({ ok: true, size: 0, mtime: 0 }); }
});
app.get("/api/history", async (req, res) => {
  const limit = req.query.limit ? parseInt(req.query.limit, 10) : 0;   // limit 없으면 전체 반환(제한 없음)
  const filter = req.query.project;
  if (!fs.existsSync(HISTORY_PATH)) return res.json({ ok: true, entries: [] });
  const entries = [];
  for (const ln of fs.readFileSync(HISTORY_PATH, "utf8").split("\n").filter(Boolean)) {
    try { const e = JSON.parse(ln); if (!filter || e.project === filter) entries.push(e); } catch {}
  }
  entries.reverse();   // 최신 먼저
  const sliced = limit > 0 ? entries.slice(0, limit) : entries;
  let out = sliced;
  try { out = await enrichSummaries(sliced); } catch { /* 제목 보강 실패해도 이력은 반환 */ }
  res.json({ ok: true, entries: out });
});

// env (프로젝트별 경로)
app.get("/api/env", (req, res) => {
  try {
    const { cfg } = resolveProject(req);
    const p = req.query.repo ? repoEnvFile(cfg, req.query.repo) : projectEnvPath(cfg);
    if (!fs.existsSync(p)) return res.json({ ok: true, path: p, exists: false, content: "", mtime: null, lines: 0 });
    const content = fs.readFileSync(p, "utf8");
    res.json({ ok: true, path: p, exists: true, content, mtime: fs.statSync(p).mtime.toISOString(), lines: content.split("\n").length });
  } catch (e) { fail(res, e); }
});
app.post("/api/env", (req, res) => {
  try {
    const { cfg } = resolveProject(req);
    const p = req.query.repo ? repoEnvFile(cfg, req.query.repo) : projectEnvPath(cfg);
    const content = (req.body && req.body.content != null) ? String(req.body.content) : "";
    if (fs.existsSync(p)) { try { fs.copyFileSync(p, `${p}.bak`); } catch {} }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, { mode: 0o600 });
    res.json({ ok: true, path: p, mtime: fs.statSync(p).mtime.toISOString() });
  } catch (e) { fail(res, e); }
});

// ----- 라이브 리로드 (SSE + 파일 감시) -----
const LIVERELOAD = process.env.DASHBOARD_NO_LIVERELOAD !== "1";
const liveClients = new Set();
if (LIVERELOAD) {
  app.get("/api/livereload", (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.flushHeaders?.();
    res.write("retry: 1000\n\n");
    liveClients.add(res);
    req.on("close", () => liveClients.delete(res));
  });
  let reloadTimer = null;
  const broadcastReload = () => { for (const c of liveClients) { try { c.write("data: reload\n\n"); } catch {} } };
  try { fs.watch(path.join(ROOT, "public"), { recursive: true }, () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(broadcastReload, 100); }); }
  catch (e) { console.warn("  (livereload) 파일 감시 실패:", e.message); }
}

// 오래된 작업 정리 — preview 는 지울 대상과 크기만, run 은 실제로 지운다.
app.get("/api/cleanup/preview", async (req, res) => {
  try { const r = runRetention({ dryRun: true }); try { r.docker = await runDockerSweep({ dryRun: true }); } catch (e) { r.docker = { ok: false, error: e.message }; } res.json({ ok: true, ...r, summary: retentionSummary(r), last: lastRetention && { at: lastRetention.at, summary: retentionSummary(lastRetention) } }); }
  catch (e) { res.status(500).json({ ok: false, message: e.message }); }
});
app.post("/api/cleanup/run", async (req, res) => {
  try { const r = runRetention({}); try { r.docker = await runDockerSweep({}); } catch (e) { r.docker = { ok: false, error: e.message }; } console.log(`[retention] (수동) ${retentionSummary(r).text.split("\n")[0]}`); res.json({ ok: true, ...r, summary: retentionSummary(r) }); }
  catch (e) { res.status(500).json({ ok: false, message: e.message }); }
});

// 오토파일럿 콘솔 — 대화로 오토파일럿을 제어(사람·에이전트 앱 공용). 규격: GET /api/console/manifest
const consoleRoutes = require("./console-routes");
// 콘솔이 읽을 레포 참조 클론(활성 프로젝트 레포, 읽기 전용) — repos/.ref/<repo>, 10분마다 최신으로
const consoleRefs = require("./console-refs").createRefs({
  baseDir: path.join(SCRIPTS_DIR, "repos", ".ref"),
  listRepos: () => listProjects().filter(lib.projectEnabled).flatMap((p) => {
    const cred = getProjectCreds(p.id) || {};
    return (p.repos || []).filter((r) => r && r.url).map((r) => ({ project: p.id, name: r.name, url: r.url, branch: r.baseBranch || "", token: cred.githubToken || "" }));
  }),
  log: (m) => console.log(m),
});
consoleRefs.start();
const consoleApp = consoleRoutes.createConsole({ scriptsDir: SCRIPTS_DIR, stateDir: path.join(SCRIPTS_DIR, "repos", ".state", "console"), refs: () => consoleRefs.forConsole() });
app.get("/api/console/refs", (req, res) => res.json({ ok: true, refs: consoleRefs.list() }));
app.post("/api/console/refs/sync", (req, res) => { consoleRefs.syncAll().catch(() => {}); res.json({ ok: true, message: "참조 클론을 최신으로 맞추는 중입니다" }); });
consoleRoutes.mountConsole(app, { hub: consoleApp.hub, publicDir: path.join(ROOT, "public"), token: CONSOLE_TOKEN, sessionsOpts: consoleApp.sessionsOpts });
// 끝난 콘솔 대화 자동 보관 — 마지막 활동 후 CONSOLE_AUTO_ARCHIVE_HOURS 시간(기본 6, 0=끔). 최근 30분 안에 열어 본 대화는 건너뛴다.
{
  const h = Number(process.env.CONSOLE_AUTO_ARCHIVE_HOURS);
  const hours = process.env.CONSOLE_AUTO_ARCHIVE_HOURS === undefined || process.env.CONSOLE_AUTO_ARCHIVE_HOURS === "" || !Number.isFinite(h) ? lib.CONSOLE_AUTO_ARCHIVE_HOURS_DEFAULT : h;
  if (hours > 0) {
    const tick = () => { try { const ids = consoleApp.hub.archiveDone({ olderThanMs: hours * 3600000, auto: true }); if (ids.length) console.log(`[console] 끝난 대화 ${ids.length}개 자동 보관`); } catch (e) { console.warn("[console] 자동 보관 실패:", e.message); } };
    setTimeout(tick, 60 * 1000).unref?.();
    setInterval(tick, 10 * 60 * 1000).unref?.();
  }
}

// 실행 장비 — SSH 키로 접속하는 사내 기기 목록과 사양. 화면: /devices
const devicesMod = require("./devices");
const devices = devicesMod.createDevices({ stateDir: path.join(SCRIPTS_DIR, "repos", ".state", "devices") });
const deviceJobsMod = require("./device-jobs");
const deviceMatch = require("./device-match");
const deviceAgent = require("./device-agent");
const DEVICES_STATE = path.join(SCRIPTS_DIR, "repos", ".state", "devices");
const deviceReservations = require("./device-reservations").createReservations({ file: path.join(SCRIPTS_DIR, "repos", ".state", "devices", "reservations.json") });
// 레포별 도구 분석(LLM) — 레포를 등록하면 저절로, 화면 [다시 분석] 으로도
const projectToolchains = require("./project-toolchains").createProjectToolchains({
  getProject, saveProject, listProjects, normalizeRepos: lib.normalizeRepos, credsOf: getProjectCreds,
  llmFor: (pid) => { const cfg = getProject(pid); const cred = getProjectCreds(pid); return (prompt) => runClaude(prompt, cred, lib.resolveEngine(cfg), 300000); },
  log: (m) => console.log(m),
});
app.get("/api/projects/:id/toolchains", (req, res) => {
  const st = projectToolchains.status(req.params.id);
  if (!st) return res.status(404).json({ ok: false, message: "프로젝트 없음" });
  res.json({ ok: true, repos: st, merged: projectToolchains.merged(req.params.id) });
});
app.post("/api/projects/:id/toolchains/analyze", (req, res) => {
  const cfg = getProject(req.params.id);
  if (!cfg) return res.status(404).json({ ok: false, message: "프로젝트 없음" });
  const want = (req.body || {}).repo;
  const names = lib.normalizeRepos(cfg).map((r) => r.name).filter((n) => !want || n === want);
  if (!names.length) return res.status(404).json({ ok: false, message: "레포를 찾을 수 없습니다" });
  res.json({ ok: true, queued: names.filter((n) => projectToolchains.enqueue(cfg.id, n)) });
});
app.patch("/api/projects/:id/toolchains/:repo", (req, res) => {
  try { projectToolchains.setExtra(req.params.id, req.params.repo, (req.body || {}).extra); res.json({ ok: true, repos: projectToolchains.status(req.params.id) }); }
  catch (e) { res.status(e.code || 500).json({ ok: false, message: e.message }); }
});
// 실행 장비 프로젝트별 설치
const deviceSetupMod = require("./device-setup");
// LLM 기기 셋업 — claude 가 device-shell(그 기기 셸)만 쓰도록 도구를 묶어 돌린다. 사람이 읽는 전사는 설치 로그에 붙는다.
const DEVICE_SETUP_MODEL = process.env.DEVICE_SETUP_MODEL || "claude-sonnet-5-5";
function deviceSetupAgent({ deviceId, prompt, logFile, timeoutMs }) {
  return new Promise((resolve) => {
    const work = path.join(SCRIPTS_DIR, "repos", ".state", "devices", "setup", "work");
    fs.mkdirSync(work, { recursive: true });
    const env = { ...process.env, PATH: `${path.join(SCRIPTS_DIR, "bin")}:${process.env.PATH}`, AW_DEVICE: deviceId, AW_SETUP_LOG: logFile, AW_DASHBOARD_URL: `http://127.0.0.1:${PORT}`, CLAUDE_CODE_ARTIFACT: "0",
      // 설치 한 번이 10분을 넘을 수 있어 Bash 도구 제한을 늘린다 — 짧으면 에이전트가 백그라운드로 돌리고 결과 없이 끝난다.
      BASH_DEFAULT_TIMEOUT_MS: "1800000", BASH_MAX_TIMEOUT_MS: "3600000" };
    const cl = spawn("claude", ["-p", "--model", DEVICE_SETUP_MODEL, "--output-format", "stream-json", "--verbose",
      "--allowedTools", "Bash(device-shell:*)", "--disallowedTools", "Edit,Write,NotebookEdit,WebFetch,WebSearch,Agent"], { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] });
    const rd = spawn("node", [path.join(SCRIPTS_DIR, "render-claude-stream.js"), logFile], { cwd: work, stdio: ["pipe", "pipe", "pipe"] });
    cl.stdout.pipe(rd.stdin);
    cl.stderr.on("data", (b) => { try { fs.appendFileSync(logFile, String(b)); } catch {} });
    let text = "", clCode = null;
    rd.stdout.on("data", (b) => { text += b; });
    const timer = setTimeout(() => { cl.kill("SIGTERM"); }, timeoutMs);
    cl.on("error", (e) => { try { fs.appendFileSync(logFile, `claude 실행 실패: ${e.message}\n`); } catch {} });
    cl.on("close", (c) => { clCode = c; });
    rd.on("close", (c) => { clearTimeout(timer); resolve({ code: clCode == null ? c : (clCode || c), text }); });
    cl.stdin.end(prompt);
  });
}
const deviceSetup = deviceSetupMod.createDeviceSetup({ devices, toolchains: projectToolchains, stateDir: path.join(SCRIPTS_DIR, "repos", ".state", "devices"), log: (m) => console.log(m),
  agent: process.env.DEVICE_SETUP_LLM === "0" ? null : deviceSetupAgent, isIdle: (id) => deviceJobs.active(id).length === 0 });
devices.setAfterTrust((id) => deviceSetup.startAll(id));
deviceSetupMod.mountDeviceSetup(app, { setup: deviceSetup });
// 에이전트를 기기에서 — 기기용 Claude 토큰(메인 디바이스에만 저장) · 기기 준비(claude · gh · 설정)
{
  const { isLoopback } = require("./device-jobs");
  const localOnly = (req, res) => {
    if (isLoopback(req.socket.remoteAddress) && !req.headers["x-forwarded-for"]) return true;
    res.status(403).json({ ok: false, message: "메인 디바이스에서만 할 수 있습니다" }); return false;
  };
  app.get("/api/devices/agent-token", (req, res) => res.json({ ok: true, set: !!deviceAgent.readSecrets(DEVICES_STATE).claudeToken }));
  app.put("/api/devices/agent-token", (req, res) => {
    if (!localOnly(req, res)) return;
    const token = String((req.body || {}).token || "").trim();
    if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(token)) return res.status(400).json({ ok: false, message: "claude setup-token 이 출력한 토큰(sk-ant-…)이 아닙니다" });
    deviceAgent.writeSecrets(DEVICES_STATE, { claudeToken: token });
    res.json({ ok: true, set: true });
  });
  app.delete("/api/devices/agent-token", (req, res) => { if (!localOnly(req, res)) return; deviceAgent.writeSecrets(DEVICES_STATE, { claudeToken: "" }); res.json({ ok: true, set: false }); });
  app.get("/api/devices/accept-defaults", (req, res) => res.json({ ok: true, policy: require("./device-accept").DEFAULT_POLICY }));
  // 기기에게 지금 새 작업을 받을지 묻기(정책을 기기에 쓰고 판단 결과를 돌려줌)
  app.post("/api/devices/:id/accept-check", async (req, res) => {
    if (!devices.get(req.params.id)) return res.status(404).json({ ok: false, message: "기기를 찾을 수 없습니다" });
    try { res.json({ ok: true, ...(await devices.acceptCheck(req.params.id)) }); } catch (e) { res.status(500).json({ ok: false, message: e.message }); }
  });
  app.get("/api/devices/:id/agent", (req, res) => {
    const d = devices.list().find((x) => x.id === req.params.id);
    if (!d) return res.status(404).json({ ok: false, message: "기기를 찾을 수 없습니다" });
    res.json({ ok: true, agentMode: !!d.agentMode, ...deviceAgent.agentReadiness(d, { tokenSet: !!deviceAgent.readSecrets(DEVICES_STATE).claudeToken }) });
  });
  // claude · gh 설치, 메인 디바이스 Claude 설정(권한 · 자동 모드)과 전역 CLAUDE.md 복사, 토큰이 있으면 짧은 실행 확인
  app.post("/api/devices/:id/agent/prepare", async (req, res) => {
    if (!localOnly(req, res)) return;
    const d = devices.list().find((x) => x.id === req.params.id);
    if (!d) return res.status(404).json({ ok: false, message: "기기를 찾을 수 없습니다" });
    if (!deviceAgent.AGENT_OS.includes(((d.specs && d.specs.os) || "").toLowerCase())) return res.status(409).json({ ok: false, message: "에이전트 실행은 macOS · Linux · Windows 기기만 지원합니다" });
    const home = require("os").homedir();
    let settings = {}; try { settings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")); } catch {}
    let globalMd = ""; try { globalMd = fs.readFileSync(path.join(home, ".claude", "CLAUDE.md"), "utf8"); } catch {}
    const eof = `AW_EOF_${Date.now()}`;
    const token = deviceAgent.readSecrets(DEVICES_STATE).claudeToken || "";
    const cmd = require("./remote-shell").isWindows(d)
      ? require("./remote-agent-win").prepareScript({ settingsJson: JSON.stringify(deviceAgent.deviceSettings(settings), null, 2), globalMd, token })
      : [
      'step() { echo "@@step $1"; }',
      'step claude; command -v claude >/dev/null 2>&1 || npm install -g @anthropic-ai/claude-code >/dev/null 2>&1 || brew install --cask claude-code >/dev/null 2>&1; claude --version 2>&1 | head -1',
      'step gh; command -v gh >/dev/null 2>&1 || brew install gh >/dev/null 2>&1; gh --version 2>&1 | head -1',
      'step settings; mkdir -p "$HOME/.claude"',
      `cat > "$HOME/.claude/settings.json" <<'${eof}'`, JSON.stringify(deviceAgent.deviceSettings(settings), null, 2), eof,
      ...(globalMd ? [`cat > "$HOME/.claude/CLAUDE.md" <<'${eof}'`, globalMd.replace(/\n?$/, "\n") + eof] : []),
      'echo "settings ok"',
      ...(token ? ["step smoke", `CLAUDE_CODE_OAUTH_TOKEN='${token.replace(/'/g, "")}' claude -p '한 단어로만 답하세요: OK' 2>&1 | tail -3`] : []),
    ].join("\n");
    let out = "";
    try {
      const code = await deviceSetup.exec(d.id, { cmd, timeoutSec: 900 }, { write: (x) => { out += x; } });
      try { await devices.probe(d.id); } catch {}
      const fresh = devices.list().find((x) => x.id === d.id) || d;
      res.json({ ok: code === 0, code, log: out.replace(token || "\u0000", "***").slice(-6000), smoke: token ? /\bOK\b/.test(out.split("@@step smoke")[1] || "") : null,
        ...deviceAgent.agentReadiness(fresh, { tokenSet: !!token }) });
    } catch (e) { res.status(500).json({ ok: false, message: e.message, log: out.slice(-4000) }); }
  });
}
const deviceJobs = deviceJobsMod.createDeviceJobs({ devices, stateDir: path.join(SCRIPTS_DIR, "repos", ".state", "devices"), srcRoot: path.join(SCRIPTS_DIR, "repos") });
devices.setJobInfo((id) => deviceJobs.find(id));
deviceJobsMod.mountDeviceJobs(app, { jobs: deviceJobs });
// build 계열 실행 직전에 run-jira-agent.sh 가 부른다 — 카드 라벨 · plan 의 REQUIRES: · 프로젝트 기본값으로 기기를 고른다.
// 카드 조건 · 레포 도구 · 레포 OS 호환 기록 · 예약을 모아 기기를 고른다. excludeOs 는 이 카드에서 이미 맞지 않다고 확인된 OS.
async function pickForCard({ cfg, cred, key, excludeOs = [] }) {
  let labels = [];
  try { labels = ((await jiraReq("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=labels`, null, cfg, cred)).fields || {}).labels || []; } catch {}
  let planText = "";
  try { planText = fs.readFileSync(path.join(stateDirOf(cfg), `${key}.plan.out`), "utf8"); } catch {}
  const need = deviceMatch.cardRequires({ labels, planText, projectRequires: cfg.deviceRequires });
  const cardRepos = labels.filter((l) => l.startsWith(lib.REPO_LABEL_PREFIX || "repo_")).map((l) => l.slice((lib.REPO_LABEL_PREFIX || "repo_").length));
  const needs = require("./toolchain").needsOf(projectToolchains.merged(cfg.id, cardRepos));
  const repoIncompat = projectToolchains.incompatOs(cfg.id, cardRepos);
  const ex = [...new Set([...excludeOs, ...repoIncompat])];
  // 원격 실행 중인 작업 + 다른 카드의 예약을 함께 세어 동시 실행 여유를 본다.
  // 고른 기기에게 지금 받을지 묻고(기기의 수락 정책), 거절하면 그 기기를 빼고 다음 후보로.
  const declined = {};
  let pick;
  for (let i = 0; i < 6; i++) {
    pick = deviceMatch.pickDevice(devices.list(), { requires: need.requires, needs, local: need.local, policy: cfg.devicePolicy || "required", excludeOs: ex, declined, projectId: cfg.id,
      active: (id) => deviceJobs.active(id).filter((j) => j.key !== key).length + deviceReservations.countOn(id, key) });
    if (!pick.device) break;
    const dec = await devices.acceptCheck(pick.device.id);
    if (dec.accept) break;
    declined[pick.device.id] = dec.reason || "거절";
    console.log(`[devices] ${key}: ${pick.device.name} 거절 — ${dec.reason}`);
  }
  const rejects = Object.entries(declined).map(([id, reason]) => ({ id, name: (devices.get(id) || {}).name || id, reason }));
  if (pick.device && rejects.length) pick = { ...pick, reason: `${pick.reason} · 거절: ${rejects.map((x) => `${x.name}(${x.reason})`).join(" · ")}` };
  return { need, needs, cardRepos, repoIncompat, excludeOs: ex, pick, rejects };
}
app.post("/api/devices/pick", async (req, res) => {
  const key = String((req.body || {}).key || "");
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  try {
    const { cfg, cred } = resolveProject(req);
    const r = await pickForCard({ cfg, cred, key });
    // 기기가 에이전트 실행을 받을 수 있으면(에이전트 모드 · claude · gh · 토큰) 코드 개발까지 그 기기에서
    const full = r.pick.device ? devices.list().find((x) => x.id === r.pick.device.id) : null;
    const agent = full ? deviceAgent.agentReadiness(full, { tokenSet: !!deviceAgent.readSecrets(DEVICES_STATE).claudeToken }) : null;
    if (r.pick.device) deviceReservations.reserve(key, r.pick.device.id, { projectId: cfg.id, excludeOs: [], history: [], agent: !!(agent && agent.ready) }); else deviceReservations.release(key);
    res.json({ ok: true, key, policy: cfg.devicePolicy || "required", ...r.need, needs: r.needs, cardRepos: r.cardRepos, repoIncompat: r.repoIncompat, ...r.pick, reserved: !!r.pick.device, rejects: r.rejects,
      agent: !!(agent && agent.ready), agentMissing: agent ? agent.missing : [] });
  } catch (e) { fail(res, e); }
});
// 배정된 기기가 이 카드(레포)와 플랫폼이 맞지 않을 때 — 그 OS 를 빼고 다시 고른다. 카드 조건이 그 OS 를 요구하면 바꾸지 않는다.
// repo(작업 폴더의 레포 이름)를 주면 「이 레포는 그 OS 에서 안 맞음」을 기록해 이후 조건 없는 카드 배정에서도 뺀다.
app.post("/api/devices/reassign", async (req, res) => {
  const b = req.body || {};
  const key = String(b.key || "");
  const reason = String(b.reason || "").trim().slice(0, 300);
  if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key)) return res.status(400).json({ ok: false, message: "이슈 키 형식 오류" });
  if (!reason) return res.status(400).json({ ok: false, message: "사유(reason)가 필요합니다" });
  try {
    const cur = deviceReservations.get(key);
    // remote-run 의 project 는 레포 이름이라, 프로젝트는 예약(배정 때 기록) → projectId 순으로 찾는다.
    const pid = (cur && cur.projectId) || b.projectId;
    const cfg = pid ? getProject(pid) : null;
    if (!cfg) return res.status(404).json({ ok: false, message: "이 카드의 프로젝트를 알 수 없습니다(AW_PROJECT_ID)" });
    const cred = getProjectCreds(cfg.id);
    const curDev = cur && cur.deviceId ? devices.get(cur.deviceId) : (b.device ? devices.list().find((d) => d.id === b.device || d.name === b.device) : null);
    if (!curDev) return res.status(409).json({ ok: false, message: "이 카드에 배정된 실행 장비가 없습니다(메인 디바이스에서 검증하세요)" });
    const curOs = (curDev.specs && curDev.specs.os) || curDev.platform || "";
    const first = await pickForCard({ cfg, cred, key });
    if (first.need.requires.includes(`os=${curOs}`)) return res.status(409).json({ ok: false, keep: true, message: `카드 조건이 os=${curOs} 를 요구합니다 — 기기를 바꾸지 않습니다. 이 기기에서 고쳐서 다시 검증하세요` });
    const repo = String(b.repo || "");
    const recorded = repo && curOs ? projectToolchains.addIncompat(cfg.id, repo, curOs, { reason, key, device: curDev.name }) : false;
    const excludeOs = [...new Set([...((cur && cur.excludeOs) || []), curOs].filter(Boolean))];
    const r = await pickForCard({ cfg, cred, key, excludeOs });
    const history = [...((cur && cur.history) || []), { from: curDev.name, os: curOs, reason, at: new Date().toISOString() }];
    deviceReservations.reserve(key, r.pick.device ? r.pick.device.id : null, { projectId: cfg.id, excludeOs, history });
    console.log(`[devices] ${key} 실행 장비 변경: ${curDev.name} → ${r.pick.device ? r.pick.device.name : "메인 디바이스"} — ${reason}`);
    res.json({ ok: true, key, from: { id: curDev.id, name: curDev.name, os: curOs }, device: r.pick.device, reason: r.pick.reason, excludeOs, recorded, history });
  } catch (e) { fail(res, e); }
});
app.get("/api/devices/assigned/:key", (req, res) => {
  const r = deviceReservations.get(req.params.key);
  res.json({ ok: true, key: req.params.key, assigned: !!r, device: r && r.deviceId ? devices.get(r.deviceId) : null, local: !!(r && !r.deviceId), excludeOs: (r && r.excludeOs) || [], history: (r && r.history) || [] });
});
app.delete("/api/projects/:id/toolchains/:repo/incompatible/:os", (req, res) => res.json({ ok: true, cleared: projectToolchains.clearIncompat(req.params.id, req.params.repo, req.params.os) }));
app.post("/api/devices/release", (req, res) => res.json({ ok: true, released: deviceReservations.release(String((req.body || {}).key || "")) }));
app.get("/api/devices/reservations", (req, res) => res.json({ ok: true, reservations: deviceReservations.list() }));
devicesMod.mountDevices(app, { devices, publicDir: path.join(ROOT, "public") });
setInterval(() => { devices.probeAll().catch((e) => console.warn("[devices] 사양 수집 실패:", e.message)); }, devicesMod.PROBE_INTERVAL_MS).unref?.();
// 실시간 지표(CPU · 메모리 · 디스크 · GPU · 프로세스)는 1분(작업 중이면 15초)마다, 최근 24시간 보관
{
  const tick = () => devices.sampleAll({ dueOnly: true }).catch((e) => console.warn("[devices] 지표 수집 실패:", e.message));
  setTimeout(tick, 5000).unref?.();
  setInterval(tick, devicesMod.METRICS_BUSY_INTERVAL_MS).unref?.();
}

// 파일 브리지 — ~/autopilot-bridge/inbox 의 .json 명령을 콘솔로 실행하고 outbox 에 결과를 쓴다. CONSOLE_BRIDGE=0 이면 끔.
let consoleBridge = null;
if (process.env.CONSOLE_BRIDGE !== "0") {
  try { consoleBridge = require("./console-bridge").createBridge({ hub: consoleApp.hub, dir: process.env.CONSOLE_BRIDGE_DIR || undefined }).start(); }
  catch (e) { console.warn("[bridge] 시작 실패:", e.message); }
}

// 정적 프론트
app.use(express.static(path.join(ROOT, "public")));

// 수신 주소: 비우면 모든 주소(사내망 접속 가능). 이 PC 에서만 열려면 HOST=127.0.0.1
const HOST = process.env.HOST || "";
app.listen(PORT, ...(HOST ? [HOST] : []), () => {
  console.log(`\n  Jira→Claude 대시보드: http://localhost:${PORT}${HOST ? ` (수신 주소 ${HOST})` : " (모든 주소에서 수신)"}`);
  console.log(`  오토파일럿 콘솔: http://localhost:${PORT}/console${CONSOLE_TOKEN ? " (원격은 토큰 필요, 이 PC 는 토큰 없이)" : ""}`);
  if (consoleBridge) console.log(`  콘솔 파일 브리지: ${consoleBridge.dir} (inbox → outbox, 3s 주기)`);
  console.log(`  스크립트 위치: ${SCRIPTS_DIR}`);
  console.log(`  프로젝트: ${listProjects().length}개`);
  // 구버전 루프 자동 교체: 실행 중이지만 버전 마커가 현재와 다르면(=구버전/마커 없음) 신버전으로 재시작
  for (const t of ["plan", "build", "review"]) {
    const pid = readPid(t);
    if (isAlive(pid) && readVer(t) !== LOOP_VERSION) {
      console.log(`  구버전 ${t} 루프(pid ${pid}, ver ${readVer(t) || "없음"}) 감지 → 신버전(v${LOOP_VERSION})으로 재시작`);
      stopLoop(t);
      const r = startLoop(t);
      if (r.ok) console.log(`  → ${t} 루프 재시작 (pid ${r.pid})`);
    }
  }
  const st = loopStatus();
  for (const t of ["plan", "build", "review"]) if (st[t].running) console.log(`  복구: ${t} 루프 실행 중 (pid ${st[t].pid})`);
  // 외부(대시보드 밖) 병합 자동 반영: 주기적으로 await-merge 카드의 PR 병합 여부를 확인해 완료 처리
  const MERGE_SYNC_MS = 180000; // 3분
  const syncAll = async () => { for (const p of listProjects().filter(lib.projectEnabled)) { try { const r = await completeMergedCards(p.id); if (r.completed.length) console.log(`[merge-sync] ${p.id}: 외부 병합 완료 처리 ${r.completed.join(", ")}`); } catch {} } };
  setInterval(syncAll, MERGE_SYNC_MS).unref?.();
  setTimeout(syncAll, 8000).unref?.(); // 부팅 직후 1회
  console.log(`  외부 병합 자동 동기화: ${MERGE_SYNC_MS / 1000}s 주기`);
  // 중단된 에픽 자동 재시도(사용량 한도 등 시간이 지나면 풀리는 사유만). 러너는 중단 시 종료되므로 여기서 감시한다.
  const EPIC_RETRY_SCAN_MS = 60000;
  const scanRetries = async () => { try { await retryPausedEpics(); } catch (e) { console.warn("[epic-retry] 스캔 오류:", e.message); } };
  setInterval(scanRetries, EPIC_RETRY_SCAN_MS).unref?.();
  setInterval(() => { scheduledDigest().catch((e) => console.warn("[digest] 오류:", e.message)); }, 10 * 60000).unref?.();
  console.log(`  하루 요약(사람이 볼 항목): 매일 ${DIGEST_HOUR_KST}시(KST) Slack`);
  setTimeout(scanRetries, 12000).unref?.();
  console.log(`  에픽 자동 재시도 감시: ${EPIC_RETRY_SCAN_MS / 1000}s 주기`);
  const scanDecisions = async () => { try { await autoDecidePending(); } catch (e) { console.warn("[auto-decide] 스캔 오류:", e.message); } };
  setInterval(scanDecisions, 60000).unref?.();
  console.log("  결정 대기 자동 결정 감시: 60s 주기");
  // 오래된 작업 정리 — 부팅 2분 뒤 1회, 이후 하루 한 번
  const scanRetention = async () => { try { await scheduledRetention(); } catch (e) { console.warn("[retention] 정리 오류:", e.message); } };
  setTimeout(scanRetention, 120000).unref?.();
  setInterval(scanRetention, RETENTION_SCAN_MS).unref?.();
  // 테스트 임시 항목은 하루 수십 GB 씩 쌓일 수 있어 6시간마다 따로 지운다(Slack 알림 없이 로그만)
  setInterval(() => {
    try { const t = runTmpClean({}); if (t.removed) console.log(`[retention] 임시 폴더 ${t.removed}개 삭제 · ${fmtKb(t.freedKb)} 확보 (사용 중 ${t.held}개 유지)`); }
    catch (e) { console.warn("[retention] 임시 폴더 정리 오류:", e.message); }
  }, 6 * 3600 * 1000).unref?.();
  console.log("  오래된 작업 정리: 24h 주기 (임시 폴더는 6h)");
  // Sentry 에러 자동 처리 — 프로젝트별 intervalMinutes 주기(판정은 1분마다)
  setInterval(() => { try { scanSentry(); } catch (e) { console.warn("[sentry] 스캔 오류:", e.message); } }, 60000).unref?.();
  setTimeout(() => { try { scanSentry(); } catch {} }, 20000).unref?.();
  console.log("  Sentry 에러 자동 처리 감시: 60s 판정 주기");
  // Slack 알림 버튼 수신(Socket Mode) — 아웃바운드 WebSocket 이라 포트를 열지 않는다.
  try {
    require("./slack-socket").startSlackSocket({
      listProjects, getProjectCreds, baseUrl: `http://127.0.0.1:${PORT}`,
    });
  } catch (e) { console.warn("  Slack 버튼 수신 시작 실패:", e.message); }
  console.log("");
});
