#!/usr/bin/env node
// run-epic-loop.js <EPIC-KEY>
// --------------------------------------------------------------------------
// 한 상위 카드(에픽 계층 — 프로젝트에 따라 '에픽' · '워크스트림' 등으로 불린다)의 하위 태스크를
// 'Jira 순위순으로'(선행 카드가 남은 카드는 건너뜀) 끝까지 개발한다. 하위는 parent 로만 찾으므로 타입 이름과 무관하게 동작한다.
// 동시 실행: 선행이 없는 카드는 '1 + 추가 동시 실행 수(parallelExtra)' 개까지 함께 돈다(0 이면 순차).
// 병합 대기 중인 카드도 슬롯을 차지한다 — 열린 PR 수가 동시 실행 수로 묶인다.
//
// 태스크 한 건의 단계(lib.EPIC_STEPS):
//   prepare      claude-work + repo_<name> 라벨 부여(대상 repo 확정)
//   plan         run-jira-agent.sh <KEY> plan        (질문 코멘트 + claude-planned)
//   adopt        plan 이 남긴 '💡 제안:' 답변을 자동 채택 → 답변 코멘트 + claude-answered
//   build        REVIEW_LOOP_AFTER=1 run-jira-agent.sh <KEY> build
//                → PR 생성 후 run-review-loop.sh 가 '승인까지' 이어서 실행(기존 자산)
//   ci           PR 의 CI 를 확인해 깨졌으면 '원인 파악 → 수정/재실행 → 재검증' 을 초록까지 반복
//                (CI 수정 커밋이 생기면 기존 승인을 무효화하고 리뷰 루프를 다시 태운다)
//   approve      열린 봇 PR 전부에 승인 마커(CLAUDE-REVIEW-APPROVED)가 있는지 확인
//                ([이어서 진행]으로 여기서 재개하면 미승인 PR 에 리뷰 루프를 한 번 다시 태운 뒤 확인)
//   await-merge  사용자가 그 카드의 PR 을 모두 병합할 때까지 대기(카드가 완료되면 통과)
//                자동 병합은 승인 + CI 초록일 때만 — 대기 중 base 가 움직여 깨진 회귀를 여기서 다시 막는다
//                base 충돌이 나면 대기 시간 뒤 'rebase 해소 → 재푸시 → 승인 무효화 → 재리뷰' 를 대신 태운다
//                (대시보드·Slack 버튼으로 즉시 요청할 수도 있다 — <EPIC>.epic.conflict.json)
// 모든 태스크가 끝나면 에픽 완료.
//
// 어느 단계든 실패하면 새 카드는 더 시작하지 않고, 함께 돌던 카드가 모두 끝나면 상태를 'paused' 로
// 남기고 종료한다. 대시보드의 [이어서 진행]은 멈춘 카드마다 그 단계부터, [건너뛰기]는 다음 단계부터
// 재개한다(카드별 재개 지점은 상태 파일의 workers).
// 상태 파일 기반이라 대시보드/PC 를 재시작해도 멈춘 지점이 보존된다.
//
// 상태/제어 파일(<CLONE_BASE>/.state/):
//   <EPIC>.epic.lock(+.pid/.phase)  실행 중 락(에픽당 1개)
//   <EPIC>.epic.json                진행 상태(대시보드 폴링)
//   <EPIC>.epic.stop                중지 요청 플래그
//   <EPIC>.epic.conflict.json       충돌 즉시 해소 요청(대시보드·Slack 버튼 → 러너)
//   <EPIC>.epic.card.json           멈춘 카드 한 장 다시 시도 요청 [{key, skip}](대시보드·Slack 버튼 → 러너)
//   <KEY>.decision.json             에이전트가 낸 선택지(중단 알림의 [선택] 버튼이 읽는다)
//   <EPIC>.epic-design.md           에픽 설명(설계안) — 하위 태스크 프롬프트에 주입
//
// env: PROJECT_ID(필수), EPIC_REPOS(쉼표 구분 repo name), REVIEW_LOOP_MAX,
//      EPIC_CI_LOOP_MAX(CI 수정 반복 한도, 기본 5), EPIC_CI_POLL(CI 폴링 초, 기본 30),
//      EPIC_CI_WAIT_MAX_MIN(CI 완료 대기 한도 분, 기본 40),
//      EPIC_MERGE_POLL(병합 대기 폴링 초, 기본 60), EPIC_RESUME_POINTS(재개 지점 JSON [{key,step}]),
//      EPIC_RESUME_STEP·EPIC_RESUME_KEY(예전 단일 재개 지점), EPIC_PARALLEL_EXTRA(추가 동시 실행 수, 0~4),
//      EPIC_AUTO_MERGE(1=승인 후 자동 병합)·EPIC_AUTO_MERGE_AFTER_MIN(대기 분, 기본 60),
//      EPIC_AUTO_RESOLVE_CONFLICT(1=충돌 자동 해소)·EPIC_CONFLICT_AFTER_MIN(대기 분, 기본 15),
//      EPIC_LABEL(상위 카드 표시 이름, 기본 "에픽" — 로그·Slack·Jira 코멘트 문구에만 쓰임),
//      DASHBOARD_URL(병합 동기화 가속 + 자동 병합 경로) — 그 외는 하위 스크립트가 쓰는 값 그대로
// --------------------------------------------------------------------------
const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");

const { SELF, lib, reposToLines, resolveCardEnv, projectEnv, loadProjects, loadCreds } = require("./lib-project-env");
const { downloadCardAttachments } = require(path.join(SELF, "lib-attachments"));
const sentryLib = require(path.join(SELF, "lib-sentry"));

const EPIC_KEY = process.argv[2];
if (!EPIC_KEY || !/^[A-Z][A-Z0-9]+-[0-9]+$/.test(EPIC_KEY)) {
  console.error("usage: run-epic-loop.js <EPIC-KEY>   (env: PROJECT_ID)");
  process.exit(2);
}
const PROJECT_ID = process.env.PROJECT_ID || "";
const MERGE_POLL_MS = Math.max(10, parseInt(process.env.EPIC_MERGE_POLL || "60", 10) || 60) * 1000;
const APPROVED_MARKER = lib.REVIEW_APPROVED_MARKER;

const ts = () => new Date().toISOString().slice(0, 19).replace("T", " ");
// 상위 카드를 프로젝트가 부르는 이름(에픽 · 워크스트림 …). 대시보드가 이슈 타입 메타에서 뽑아 넘긴다.
const EPIC_LABEL = process.env.EPIC_LABEL || lib.EPIC_LABEL_FALLBACK;
const log = (m) => console.log(`[${ts()}] [epic ${EPIC_KEY}] ${m}`);
const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ----- 프로젝트 해석 -----
const project = loadProjects().find((p) => p.id === PROJECT_ID) || loadProjects()[0];
if (!project) { console.error("프로젝트가 없습니다. 대시보드에서 먼저 등록하세요."); process.exit(2); }
const cred = loadCreds()[project.id] || {};
const { cfg, env: BASE_ENV } = projectEnv(project, cred);
if (!cfg.jiraSite || !cred.atlassianEmail || !cred.atlassianToken) {
  console.error("Jira 사이트/Atlassian 자격증명이 없습니다."); process.exit(2);
}
const HISTORY_FILE = BASE_ENV.HISTORY_FILE;
const STATE_DIR = path.join(cfg.cloneBase || path.join(cfg.workDir || SELF, "repos"), ".state");
fs.mkdirSync(STATE_DIR, { recursive: true });
const LOCK_DIR = path.join(STATE_DIR, `${EPIC_KEY}.epic.lock`);
const STOP_FILE = path.join(STATE_DIR, `${EPIC_KEY}.epic.stop`);
const STATUS_FILE = path.join(STATE_DIR, `${EPIC_KEY}.epic.json`);
const DESIGN_FILE = path.join(STATE_DIR, `${EPIC_KEY}.epic-design.md`);
// 실행 중에도 대시보드가 바꿀 수 있는 옵션(자동 병합 on/off·대기 시간). 러너는 폴링할 때마다 다시 읽는다.
const OPTS_FILE = path.join(STATE_DIR, `${EPIC_KEY}.epic.opts.json`);
// 대시보드·Slack 버튼이 '지금 이 PR 충돌을 해소하라'고 남기는 요청 — 러너가 병합 대기 폴링에서 읽고 지운다.
const CONFLICT_REQ_FILE = path.join(STATE_DIR, `${EPIC_KEY}.epic.conflict.json`);
// 다른 카드가 도는 동안 멈춘 카드 한 장만 다시 띄우라는 요청 [{key, skip}] — Slack·대시보드 버튼 → 러너.
const CARD_REQ_FILE = path.join(STATE_DIR, `${EPIC_KEY}.epic.card.json`);
function takeCardRequests() {
  let list;
  try { list = JSON.parse(fs.readFileSync(CARD_REQ_FILE, "utf8")); } catch { return []; }
  try { fs.unlinkSync(CARD_REQ_FILE); } catch {}
  return (Array.isArray(list) ? list : [list])
    .filter((r) => r && /^[A-Z][A-Z0-9]+-[0-9]+$/.test(String(r.key || "")))
    .map((r) => ({ key: String(r.key), skip: !!r.skip }));
}
// 에이전트가 낸 선택지 — Slack [선택] 버튼이 이 파일을 보고 결정 코멘트를 쓴다(버튼 value 에는 선택지 id 만).
const decisionFile = (key) => path.join(STATE_DIR, `${key}.decision.json`);
const DEFAULT_OPTS = {
  autoMerge: process.env.EPIC_AUTO_MERGE === "1",
  autoMergeAfterMin: lib.clampAutoMergeMin(process.env.EPIC_AUTO_MERGE_AFTER_MIN),
  autoResolveConflict: process.env.EPIC_AUTO_RESOLVE_CONFLICT === "1",
  conflictAfterMin: lib.clampConflictMin(process.env.EPIC_CONFLICT_AFTER_MIN),
  parallelExtra: lib.clampParallelExtra(process.env.EPIC_PARALLEL_EXTRA),
  autoDecide: false, autoDecideAfterMin: lib.EPIC_DECIDE_MIN_DEFAULT,
};
function readOpts() {
  try {
    const o = JSON.parse(fs.readFileSync(OPTS_FILE, "utf8"));
    return {
      autoMerge: !!o.autoMerge, autoMergeAfterMin: lib.clampAutoMergeMin(o.autoMergeAfterMin),
      autoResolveConflict: !!o.autoResolveConflict, conflictAfterMin: lib.clampConflictMin(o.conflictAfterMin),
      parallelExtra: o.parallelExtra === undefined ? DEFAULT_OPTS.parallelExtra : lib.clampParallelExtra(o.parallelExtra),
      autoDecide: !!o.autoDecide, autoDecideAfterMin: lib.clampDecideMin(o.autoDecideAfterMin),
    };
  } catch { return DEFAULT_OPTS; }
}
// 요청은 한 번만 쓴다 — 읽는 즉시 지워 재기동/다음 폴링에서 같은 요청이 두 번 실행되지 않게 한다.
// 동시 실행이면 병합 대기 카드가 여럿이라, 다른 카드 앞으로 온 요청은 건드리지 않고 그 카드가 가져가게 둔다.
function takeConflictRequest(key) {
  let r = null;
  try { r = JSON.parse(fs.readFileSync(CONFLICT_REQ_FILE, "utf8")); } catch { return null; }
  if (r && r.key && key && String(r.key) !== key && WORKERS.has(String(r.key))) return null;
  try { fs.unlinkSync(CONFLICT_REQ_FILE); } catch {}
  return r && r.owner && r.number != null ? { key: String(r.key || ""), owner: String(r.owner), number: String(r.number) } : null;
}

// 대상 repo — 시작 시 사용자가 고른 것. **비어 있으면 전체로 넓히지 않고 실패한다**:
// 예전엔 빈 값을 '프로젝트 전체'로 해석했는데, 상태 파일이 낡거나 깨져 repos 가 비면 재개가
// 조용히 전 repo 로 번졌다(고른 적 없는 repo 에 PR 이 열린다). 넓히는 실수는 되돌리기 비싸므로 멈춘다.
const allRepos = lib.normalizeRepos(cfg);
const pickedNames = String(process.env.EPIC_REPOS || "").split(",").map((s) => s.trim()).filter(Boolean);
if (!pickedNames.length) {
  console.error("대상 repo 가 지정되지 않았습니다(EPIC_REPOS). 전체로 넓히지 않고 종료합니다 — 대시보드에서 repo 를 골라 새로 시작하세요.");
  process.exit(2);
}
const unknown = pickedNames.filter((n) => !allRepos.some((r) => r.name === n));
const epicRepos = allRepos.filter((r) => pickedNames.includes(r.name));
if (!epicRepos.length) { console.error(`대상 repo 가 프로젝트에 없습니다: ${pickedNames.join(", ")}`); process.exit(2); }
if (unknown.length) console.log(`[warn] 프로젝트에 없는 repo 는 무시합니다: ${unknown.join(", ")}`);

// ----- Jira REST -----
const jiraAuth = Buffer.from(`${cred.atlassianEmail}:${cred.atlassianToken}`).toString("base64");
async function jira(method, urlPath, body) {
  const r = await fetch(`https://${cfg.jiraSite}${urlPath}`, {
    method,
    headers: { Authorization: `Basic ${jiraAuth}`, Accept: "application/json", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(`Jira ${method} ${urlPath} → ${r.status}: ${txt.slice(0, 200)}`);
  return txt ? JSON.parse(txt) : {};
}
// 에이전트가 'WAIT_FOR: <선행 카드>' 로 밝힌 선행 관계를 Jira 'is blocked by' 연결로 남긴다.
// 다음에 에픽을 돌릴 때 러너가 그 카드를 처음부터 건너뛰어, 시작했다가 대기로 빠지는 헛실행을 막는다.
const LINKED_BLOCKERS = new Set();
async function linkBlocker(blocked, blocker) {
  const id = `${blocked}<${blocker}`;
  if (LINKED_BLOCKERS.has(id)) return;
  LINKED_BLOCKERS.add(id);
  try {
    const cur = await jira("GET", `/rest/api/3/issue/${encodeURIComponent(blocked)}?fields=issuelinks`);
    if (!lib.shouldLinkBlocker(blocked, blocker, lib.epicBlockers(cur.fields && cur.fields.issuelinks, cfg))) return;
    await jira("POST", "/rest/api/3/issueLink", lib.blockerLinkBody(blocked, blocker));
    log(`선행 관계 연결: ${blocked} is blocked by ${blocker} (대기 사유에서)`);
  } catch (e) {
    LINKED_BLOCKERS.delete(id);
    log(`[warn] 선행 관계 연결 실패 ${blocked} ← ${blocker}: ${e.message}`);
  }
}
const jiraSearch = (jql) => jira("POST", "/rest/api/3/search/jql", { jql, maxResults: 100, fields: ["summary", "labels", "status", "created", "updated", "issuelinks"] });
const addLabels = (key, labels) => jira("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, { update: { labels: labels.map((l) => ({ add: l })) } });
// 한 번의 PUT 으로 추가·제거를 함께 적용(중간 상태가 남지 않게).
const editLabels = (key, add, remove) => jira("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, {
  update: { labels: [...add.map((l) => ({ add: l })), ...remove.map((l) => ({ remove: l }))] },
});

// 하위 태스크 목록(미완료, Jira 순위순). 태스크 경계마다 다시 조회해 중간에 추가된 카드·순서 변경·선행 링크도 반영한다.
// Rank 가 없거나 parent 절이 안 먹는 프로젝트는 lib.searchEpicChildren 이 생성순·'Epic Link' 로 폴백한다.
let CHILD_QUERY = 0;
async function fetchChildren() {
  const { data, queryIndex } = await lib.searchEpicChildren(jiraSearch, EPIC_KEY, cfg, CHILD_QUERY);
  CHILD_QUERY = queryIndex;
  return (data.issues || []).map((i) => ({
    key: i.key,
    summary: (i.fields && i.fields.summary) || "",
    labels: (i.fields && i.fields.labels) || [],
    status: (i.fields && i.fields.status && i.fields.status.name) || "",
    blockedBy: lib.epicBlockers(i.fields && i.fields.issuelinks, cfg),
    updated: (i.fields && i.fields.updated) || "",   // 사람 작업 대기(park) 카드를 깨우는 신호
    done: false,
  }));
}
// 카드 1건의 현재 라벨·상태(단계 재판정용)
async function fetchTask(key) {
  const i = await jira("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,labels,status`);
  const status = (i.fields && i.fields.status) || {};
  const done = (status.statusCategory && status.statusCategory.key === "done")
    || lib.effectiveDoneStatuses(cfg).includes(status.name);
  return { key, summary: (i.fields && i.fields.summary) || "", labels: (i.fields && i.fields.labels) || [], status: status.name || "", done };
}

// ----- 알림 / 이력 -----
async function slack(text, actions) {
  const url = cred.slackWebhookUrl;
  if (!url) return;
  // actions 가 있으면 Block Kit 버튼을 붙인다 — Slack 에서 바로 병합·재개할 수 있다.
  const payload = actions && actions.length ? lib.slackMessage(text, actions) : { text };
  try { await fetch(url, { method: "POST", headers: { "Content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10000) }); } catch {}
}
// 이 에픽 실행에 대한 버튼 묶음(프로젝트·에픽 키는 항상 같다)
const epicBtn = (...ids) => ids.map((id) => ({ id, project: project.id, key: EPIC_KEY }));
function history(key, result, extra) {
  try {
    fs.appendFileSync(HISTORY_FILE, JSON.stringify({
      ts: nowIso(), project: project.id, key: key || EPIC_KEY, phase: "epic", result, pr: (extra && extra.pr) || "", branch: "",
    }) + "\n");
  } catch {}
}

// ----- 상태 파일 -----
let STATE = {
  epic: EPIC_KEY, label: EPIC_LABEL, project: project.id, repos: epicRepos.map((r) => r.name),
  startedAt: nowIso(), updatedAt: nowIso(), pid: process.pid,
  status: "running", reason: "", step: "", index: 0, total: 0,
  current: null, tasks: [], workers: [],
};
function writeStatus(patch) {
  STATE = { ...STATE, ...(patch || {}), updatedAt: nowIso() };
  try { fs.writeFileSync(STATUS_FILE, JSON.stringify(STATE, null, 2)); } catch {}
}
// 돌고 있는(또는 멈춘) 카드별 상태 — key → { key, summary, step, stepStartedAt, status, reason, 병합 대기 필드… }
// 끝난 카드는 빠진다. 중단·중지 시 남은 항목이 곧 카드별 재개 지점이다.
const WORKERS = new Map();
const WAITERS = new Map();   // 대기 카드 → 기다리는 선행 카드(WAIT_FOR). 병합 대기의 자동 병합 미루기에 쓴다.
const AWAIT_FIELDS = ["waitStartedAt", "autoMerge", "autoMergeAfterMin", "autoMergeAt", "autoMergeState",
  "autoResolveConflict", "conflictAfterMin", "conflictSince", "conflictState", "conflictAt", "conflictPRs"];
const AWAIT_RESET = Object.fromEntries(AWAIT_FIELDS.map((k) => [k, null]));
function publishWorkers() {
  const ws = [...WORKERS.values()];
  // 예전 단일 실행 필드(current/step/병합 대기 필드)는 대표 카드 하나로 채운다 — 멈춘 카드가 있으면 그 카드.
  const focus = ws.find((w) => w.status === "failed") || ws[0] || null;
  const mirror = {};
  for (const k of AWAIT_FIELDS) mirror[k] = focus && focus[k] !== undefined ? focus[k] : null;
  writeStatus({
    ...mirror, workers: ws,
    current: focus ? { key: focus.key, summary: focus.summary, step: focus.step, waitingSince: focus.waitStartedAt || null } : null,
    step: focus ? focus.step : "", stepStartedAt: focus ? focus.stepStartedAt : null,
  });
}
function setWorker(key, patch) {
  WORKERS.set(key, { ...(WORKERS.get(key) || { key }), ...patch });
  publishWorkers();
}
const workerSummary = () => [...WORKERS.values()].map((w) => `${w.key} · ${w.step}`).join(", ");
// build 처럼 수십 분 걸리는 단계에서도 상태 파일이 갱신되도록 주기적으로 updatedAt 을 찍는다.
// (이게 없으면 대시보드가 '마지막 갱신 11분 전' 로 보여 멈춘 것처럼 읽힌다)
const HEARTBEAT_MS = 15000;
const heartbeat = setInterval(() => writeStatus({}), HEARTBEAT_MS);
heartbeat.unref?.();
const stopRequested = () => fs.existsSync(STOP_FILE);

// ----- 락 -----
try { fs.mkdirSync(LOCK_DIR); }
catch { console.log(`SKIP: [${EPIC_KEY}] ${EPIC_LABEL} 연속 개발이 이미 실행 중입니다(lock)`); process.exit(0); }
try { fs.unlinkSync(STOP_FILE); } catch {}
try { fs.unlinkSync(CARD_REQ_FILE); } catch {}   // 지난 실행에 남은 요청은 새 실행의 재개 지점과 섞이지 않게 버린다
try { fs.writeFileSync(`${LOCK_DIR}.phase`, "epic"); fs.writeFileSync(`${LOCK_DIR}.pid`, String(process.pid)); } catch {}

let cleaned = false;
function cleanup(keepStatus) {
  if (cleaned) return; cleaned = true;
  try { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); } catch {}
  for (const f of [`${LOCK_DIR}.phase`, `${LOCK_DIR}.pid`, STOP_FILE, CONFLICT_REQ_FILE, CARD_REQ_FILE]) { try { fs.unlinkSync(f); } catch {} }
  if (!keepStatus) { try { fs.unlinkSync(STATUS_FILE); } catch {} }
}
// paused/done/stopped 는 상태 파일을 남긴다 — 대시보드가 사유를 보여주고 재개 버튼을 띄운다.
function finish(status, reason, code, extra) {
  clearInterval(heartbeat);
  writeStatus({ status, reason: reason || "", pid: null, ...(extra || {}) });
  cleanup(true);
  process.exit(code || 0);
}
process.on("exit", () => cleanup(true));
let terminating = false;
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    if (terminating) return; terminating = true;
    log(`중지 신호 — ${WORKERS.size ? workerSummary() : "대기"} 에서 종료`);
    await slack(`⏹ [${EPIC_KEY}] ${EPIC_LABEL} 연속 개발 중지됨${WORKERS.size ? ` (${workerSummary()})` : ""}`);
    if (WORKERS.size) for (const k of WORKERS.keys()) history(k, "stopped"); else history(EPIC_KEY, "stopped");
    finish("stopped", "사용자 중지", 130);
  });
}

// ----- 하위 스크립트 실행 -----
// Sentry 카드는 자기 repo_ 라벨 repo 만(에픽 대상과의 교집합), 그 외 카드는 에픽 대상 repo 전부.
const taskRepos = (labels) => {
  const names = sentryLib.taskRepoNames(labels, epicRepos.map((r) => r.name));
  return epicRepos.filter((r) => names.includes(r.name));
};
async function taskEnv(key) {
  const e = { ...BASE_ENV };
  const t = await fetchTask(key).catch(() => null);
  const labels = (t && t.labels) || [];
  e.CARD_REPOS = reposToLines(cfg, taskRepos(labels), resolveCardEnv(cfg, key));   // 에픽에서 고른 repo 로 고정
  if (sentryLib.isSentryCard(labels)) {
    const env = sentryLib.envOfLabels(labels);
    const sconf = sentryLib.sentryConfig(cfg);
    e.SENTRY_INSTR = sentryLib.agentInstr(env, sentryLib.accessFileOf(sconf, cfg.workDir || SELF, project.id, env));
  }
  e.EPIC_KEY = EPIC_KEY;
  e.EPIC_SUMMARY = STATE.epicSummary || "";
  if (fs.existsSync(DESIGN_FILE)) e.EPIC_DESIGN_FILE = DESIGN_FILE;
  e.SUMMARY_FILE = path.join(STATE_DIR, `${key}.summary.md`);
  try {
    const att = await downloadCardAttachments(cfg, cred, key, log);
    if (att.images.length) e.CARD_IMAGES = att.images.join("\n");
    if (att.docs.length) e.CARD_DOCS = att.docs.join("\n");
  } catch { /* 첨부 없이 진행 */ }
  return e;
}
// 실패 사유 분류용으로 엔진 출력의 끝부분만 남긴다(사용량 한도 메시지·해제 시각이 여기 찍힌다).
const tailOf = (out, n = 2000) => String(out || "").slice(-n);
// ----- 에이전트 요청(FOLLOWUP_CARD·CANCEL_RUN)을 러너가 대신 처리 — lib.parseAgentRequests -----
const followupFile = (key) => path.join(STATE_DIR, `${key}.followups.json`);
function readFollowups(key) { try { return JSON.parse(fs.readFileSync(followupFile(key), "utf8")) || []; } catch { return []; } }
async function createFollowups(key, reqs) {
  const done = readFollowups(key);
  const fresh = reqs.filter((f) => !done.some((d) => d.title === f.title)).slice(0, Math.max(0, lib.FOLLOWUP_MAX_PER_CARD - done.length));
  if (!fresh.length) return [];
  const src = await jira("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=project,issuetype,labels,assignee`);
  const f = src.fields || {};
  const labels = (f.labels || []).filter((l) => l.startsWith(lib.REPO_LABEL_PREFIX));
  const made = [];
  for (const r of fresh) {
    const desc = `${r.body || r.title}\n\n원래 카드: ${key} — 자동화가 그 카드를 처리하다 나눈 후속 일입니다(에이전트 요청).`;
    const res = await jira("POST", "/rest/api/3/issue", { fields: {
      project: { key: f.project && f.project.key }, issuetype: { id: f.issuetype && f.issuetype.id }, parent: { key: EPIC_KEY },
      summary: r.title, description: lib.mdToADF(desc), labels,
      ...(f.assignee && f.assignee.accountId ? { assignee: { accountId: f.assignee.accountId } } : {}),
    } });
    made.push(res.key);
    done.push({ title: r.title, key: res.key, at: nowIso() });
    fs.writeFileSync(followupFile(key), JSON.stringify(done, null, 2));
  }
  await jira("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: lib.mdToADF(`[자동화] 후속 카드를 만들었습니다: ${made.join(", ")}\n\n${fresh.map((r, i) => `* ${made[i]} — ${r.title}`).join("\n")}`) }).catch(() => {});
  log(`${key} 후속 카드 생성: ${made.join(", ")}`);
  history(key, "followup", { created: made });
  await slack(`🧩 [${EPIC_KEY}] ${key} — 후속 카드 ${made.length}장을 만들었습니다: ${fresh.map((r, i) => `${made[i]} ${r.title}`).join(" · ")}`);
  return made;
}
async function cancelRuns(key, reqs) {
  const allowed = new Set(epicRepos.map((r) => ownerRepo(r.url)));
  for (const c of reqs) {
    if (!allowed.has(c.repo)) { log(`${key} 실행 취소 요청 무시(이 에픽 대상 repo 아님): ${c.repo}#${c.runId}`); continue; }
    const err = await new Promise((resolve) => execFile("gh", ["run", "cancel", c.runId, "--repo", c.repo], { env: BASE_ENV }, (e, _o, se) => resolve(e ? String(se || e.message).trim().slice(0, 200) : "")));
    log(`${key} 실행 취소 요청 ${c.repo}#${c.runId}: ${err ? `실패 — ${err}` : "취소함"}`);
  }
}
// 카드별 '마지막 실행에서 새로 만든' 후속 카드 — 같은 실행의 사람 작업 대기를 그 카드 완료 대기로 바꾸는 데 쓴다(lib.parkOnFollowups).
const LAST_FOLLOWUPS = new Map();
async function handleAgentRequests(key, out) {
  const req = lib.parseAgentRequests(out);
  LAST_FOLLOWUPS.delete(key);
  if (req.followups.length) {
    const made = await createFollowups(key, req.followups).catch((e) => { log(`${key} 후속 카드 생성 실패: ${e.message}`); return []; });
    if (made && made.length) LAST_FOLLOWUPS.set(key, made);
  }
  if (req.cancels.length) await cancelRuns(key, req.cancels).catch((e) => log(`${key} 실행 취소 실패: ${e.message}`));
}
function runScript(script, args, env) {
  return new Promise((resolve) => {
    const c = spawn("bash", [path.join(SELF, script), ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const pipe = (s) => s.on("data", (d) => { out += d; process.stdout.write(d); });
    pipe(c.stdout); pipe(c.stderr);
    c.on("close", (code) => {
      const r = { code: code == null ? 1 : code, out };
      const key = String(args[0] || "");
      if (!/^[A-Z][A-Z0-9]+-\d+$/.test(key)) return resolve(r);
      handleAgentRequests(key, out).catch(() => {}).finally(() => resolve(r));
    });
    c.on("error", (e) => resolve({ code: 1, out: `${out}\n${e.message}` }));
  });
}
function ghJson(args) {
  return new Promise((resolve) => {
    execFile("gh", args, { env: BASE_ENV, maxBuffer: 20 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(stdout || "null")); } catch { resolve(null); }
    });
  });
}
// 실패를 '결과 없음'으로 삼키지 않는 판. 승인·CI 판정처럼 '못 물어본 것'과 '없는 것'을 구분해야
// 하는 자리에 쓴다 — 조용히 빈 배열을 주면 미승인 PR 이 승인된 것처럼, CI 실패가 없는 것처럼 보인다.
function ghJsonOnce(args) {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { env: BASE_ENV, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`gh ${args.slice(0, 2).join(" ")} 실패: ${String(stderr || err.message).trim().slice(0, 200)}`));
      try { resolve(JSON.parse(stdout || "null")); } catch (e) { reject(new Error(`gh 출력 파싱 실패: ${e.message}`)); }
    });
  });
}
// GitHub 일시 장애(빈 응답·5xx·GraphQL "Something went wrong")는 잠깐 뒤 다시 보낸다 — 한 번의 장애로 에픽이
// 멈추던 일(2026-11-25 PHYS-601 승인 무효화) 대응. 여기로 오는 호출은 조회와 코멘트 수정(PATCH)뿐이라 다시 보내도 안전하다.
const GH_RETRY_DELAYS_MS = (process.env.EPIC_GH_RETRY_DELAYS || "20,60").split(",").map((x) => Math.max(0, parseInt(x, 10) || 0) * 1000);
async function ghJsonStrict(args) {
  for (let i = 0; ; i++) {
    try { return await ghJsonOnce(args); } catch (e) {
      if (i >= GH_RETRY_DELAYS_MS.length || !lib.isTransientGhError(e.message)) throw e;
      log(`GitHub 일시 오류 — ${GH_RETRY_DELAYS_MS[i] / 1000}초 뒤 다시 시도 (${i + 1}/${GH_RETRY_DELAYS_MS.length}): ${e.message}`);
      await sleep(GH_RETRY_DELAYS_MS[i]);
    }
  }
}
const ownerRepo = (url) => String(url || "").replace(/\.git$/, "").replace(/^https?:\/\/github\.com\//, "").split("/").slice(0, 2).join("/");

// ----- 원래부터 깨진 CI(baseline) -----
// repo 의 최근 완료 실행(최신 먼저)과 그 작업별 결과. 10분 캐시 — PR 마다 매번 수십 번 조회하지 않는다.
const BASELINE_TTL_MS = 10 * 60000;
const BASELINE_RUNS = 15;
const BASELINE = new Map();   // or → { at, history }
async function baselineHistory(or) {
  const hit = BASELINE.get(or);
  if (hit && Date.now() - hit.at < BASELINE_TTL_MS) return hit.history;
  const runs = await ghJsonStrict(["api", `repos/${or}/actions/runs?status=completed&per_page=${BASELINE_RUNS}`, "--jq", "[.workflow_runs[] | {id, branch: .head_branch}]"]);
  const history = [];
  for (const r of (runs || [])) {
    const jobs = await ghJsonStrict(["api", `repos/${or}/actions/runs/${r.id}/jobs?per_page=100`, "--jq", "[.jobs[] | {name, conclusion}]"]).catch(() => null);
    if (!jobs) continue;
    const map = {};
    for (const j of jobs) if (j && j.name && j.conclusion && j.conclusion !== "skipped") map[j.name] = j.conclusion;
    history.push({ branch: r.branch || "", jobs: map });
  }
  BASELINE.set(or, { at: Date.now(), history });
  return history;
}
// 실패 판정에 baseline 반영 — 실패한 검사가 전부 base·다른 PR 에서도 실패 중이면 pass 로 본다. 조회 실패면 판정 그대로.
async function applyBaseline(or, baseRef, branch, state, failed) {
  if (state !== "fail" || !failed || !failed.length) return { state, preexisting: [] };
  try {
    const history = (await baselineHistory(or)).filter((h) => h.branch !== branch);
    return lib.ciWithBaseline(state, failed, lib.preexistingFailures(failed.map((f) => f.name), history, baseRef));
  } catch (e) {
    log(`CI baseline 조회 실패(판정 그대로): ${or} — ${e.message}`);
    return { state, preexisting: [] };
  }
}
const PREEXISTING_NOTIFIED = new Set();
async function notePreexisting(task, tag, names) {
  const k = `${tag}:${names.join(",")}`;
  if (!names.length || PREEXISTING_NOTIFIED.has(k)) return;
  PREEXISTING_NOTIFIED.add(k);
  log(`${task.key} ${tag} 원래부터 깨진 검사(${names.join(", ")}) — base·다른 PR 에서도 실패 중이라 막지 않음`);
  await slack(`ℹ️ [${EPIC_KEY}] ${task.key} — ${tag} 의 ${names.join(", ")} 는 base·다른 PR 에서도 실패 중인 검사라 이 PR 을 막지 않고 진행합니다. 그 검사 자체는 따로 고쳐야 합니다.`);
}
// 같은 head 커밋에서는 실패한 작업을 한 번만 다시 돌린다(취소·시간 초과·러너 부하로 난 실패를 걸러냄).
const RERUN_DONE = new Set();
function ghRerunFailed(or, runId) {
  return new Promise((resolve) => {
    execFile("gh", ["run", "rerun", String(runId), "--failed", "--repo", or], { env: BASE_ENV }, (err, _o, stderr) => resolve(err ? String(stderr || err.message).trim().slice(0, 200) : ""));
  });
}
// 카드의 열린 봇 PR 들 — 승인 마커와 CI 상태를 함께 판정한다.
// [{owner,number,url,sha,approved,ci,ciFailed}] 반환. gh 조회가 실패하면 throw 한다(빈 배열로 삼키지 않음).
async function cardOpenPRs(key) {
  const prs = [];
  for (const r of epicRepos) {
    const or = ownerRepo(r.url);
    const list = await ghJsonStrict(["pr", "list", "--repo", or, "--search", key, "--state", "open",
      "--json", "number,url,title,headRefName,headRefOid,baseRefName,isDraft,statusCheckRollup,mergeable,mergeStateStatus"]);
    for (const p of (list || [])) {
      if (p.isDraft) continue;
      // --search 는 PR 본문까지 훑어 형제 카드의 PR 까지 잡는다 → 브랜치/제목으로 이 카드 것만 남긴다.
      if (!lib.prBelongsToCard({ branch: p.headRefName, title: p.title }, key)) continue;
      const comments = await ghJsonStrict(["api", `repos/${or}/issues/${p.number}/comments?per_page=100`, "--jq", "[.[] | {id, body, createdAt: .created_at}]"]);
      const head = { sha: p.headRefOid || "", committedAt: "" };
      if (head.sha && lib.approvalNeedsCommitTime(comments)) {
        head.committedAt = await ghJsonStrict(["api", `repos/${or}/commits/${head.sha}`, "--jq", "{d: .commit.committer.date}"]).then((x) => (x && x.d) || "");
      }
      const { approved, staleIds } = lib.approvalOf(comments, head);
      let ci = lib.ciStateOf(p.statusCheckRollup);
      if (ci === "none") ci = lib.ciStateWithRuns(ci, await actionRunsOf(or, p.headRefOid));
      const ciFailed = lib.failedChecks(p.statusCheckRollup);
      const base = await applyBaseline(or, p.baseRefName || "", p.headRefName || "", ci, ciFailed);
      prs.push({
        owner: or, number: p.number, url: p.url, sha: p.headRefOid || "", approved, staleApproval: staleIds.length > 0,
        mergeable: p.mergeable || "UNKNOWN", mergeState: p.mergeStateStatus || "",
        ci: base.state, ciFailed: base.state === "pass" ? [] : ciFailed, ciPreexisting: base.preexisting,
      });
    }
  }
  return prs;
}

// 대시보드를 통해 이 카드의 자동화 PR 을 병합한다.
// gh 로 직접 머지하지 않는 이유: 대시보드 병합 경로가 '병합 + 카드 완료 전환 + 완료 내역 최종 갱신 +
// clone 정리' 를 함께 처리하기 때문. 카드가 완료돼야 await-merge 가 통과하므로 이 경로를 써야 한다.
// force: 러너가 '원래부터 깨진 검사' 로 판정한 실패만 남은 PR — 대시보드 병합 라우트의 CI 게이트를 넘긴다.
async function mergeViaDashboard(key, force) {
  const dash = process.env.DASHBOARD_URL;
  if (!dash) return { ok: false, message: "DASHBOARD_URL 이 없어 자동 병합을 할 수 없습니다(대시보드 필요)." };
  try {
    const r = await fetch(`${dash}/api/cards/${encodeURIComponent(key)}/merge?project=${encodeURIComponent(project.id)}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(force ? { force: true } : {}), signal: AbortSignal.timeout(300000),
    });
    const j = await r.json().catch(() => ({}));
    if (!j || !j.ok) return { ok: false, message: (j && (j.message || (j.errors || [])[0])) || `HTTP ${r.status}` };
    return { ok: true, merged: j.merged || 0, doneStatus: j.doneStatus || "", errors: j.errors || [] };
  } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
}

// base 가 앞선 PR 을 base 위로 rebase 한다(GitHub update-branch). 충돌이 없을 때만 GitHub 가 받아 준다.
// 새 커밋이 생기므로 기존 승인은 무효가 되고, 다음 폴링에서 재리뷰 · CI 를 다시 거친다.
function ghUpdateBranch(or, number) {
  return new Promise((resolve) => {
    execFile("gh", ["api", "-X", "PUT", `repos/${or}/pulls/${number}/update-branch`, "-f", "update_method=rebase"], { env: BASE_ENV },
      (err, _o, stderr) => resolve(err ? String(stderr || err.message).trim().slice(0, 200) : ""));
  });
}

// ----- 단계 구현 -----
// 카드의 라벨을 이번 실행의 repo 선택에 맞춘다 — 부족한 건 붙이고, 이번 실행에 없는 repo_ 는 지운다.
// 안 지우면 카드 단위 경로(run-cycle.js 예약 루프 · 대시보드 개별 실행)가 그 라벨을 보고 뺀 repo 까지
// 개발한다(러너 자신은 CARD_REPOS 를 쓰므로 영향 없음).
// **prepare 단계가 아니라 태스크 진입마다** 부른다 — 이미 claude-work 가 붙은 카드는 시작 단계가
// plan/build 라 prepare 를 건너뛰는데, 스테일 라벨이 남는 건 바로 그 카드들이기 때문.
async function syncTaskLabels(task) {
  const { add, remove } = lib.epicPrepareLabelDiff(task.labels, taskRepos(task.labels).map((r) => r.name), cfg);
  if (!add.length && !remove.length) return { changed: false, note: "라벨 이미 설정됨" };
  await editLabels(task.key, add, remove);
  const note = [add.length ? `부여: ${add.join(", ")}` : "", remove.length ? `제거: ${remove.join(", ")}` : ""].filter(Boolean).join(" · ");
  return { changed: true, note: `라벨 ${note}` };
}
async function stepPrepare(task) {
  const r = await syncTaskLabels(task);
  return { ok: true, note: r.note };
}
async function stepPlan(task) {
  const { code, out } = await runScript("run-jira-agent.sh", [task.key, "plan"], await taskEnv(task.key));
  if (code !== 0) return { ok: false, reason: `plan 실행 실패 (exit ${code})`, lastError: tailOf(out) };
  const skipped = lib.skipLine(out);
  if (skipped) {
    return { ok: false, reason: `plan 이 카드를 건너뜀: ${skipped} — 작업 대상이 아니면 '${cfg.skipLabel || "claude-skip"}' 라벨을 붙이거나 완료 처리한 뒤 이어서 진행하세요` };
  }
  const after = await fetchTask(task.key);
  if (!after.labels.includes(cfg.plannedLabel || "claude-planned")) {
    return { ok: false, reason: "plan 이 끝났지만 claude-planned 라벨이 없습니다(질문 코멘트 확인 필요)" };
  }
  return { ok: true };
}
async function stepAdopt(task) {
  const cs = await jira("GET", `/rest/api/3/issue/${encodeURIComponent(task.key)}/comment?maxResults=50`);
  const comments = (cs.comments || []).map((c) => ({ id: c.id, body: lib.adfToText(c.body) }));
  if (lib.planHasNoQuestions(comments)) {
    await addLabels(task.key, [cfg.answeredLabel || "claude-answered"]);
    return { ok: true, note: "plan 질문 없음 — 채택할 답변 없이 진행" };
  }
  const suggested = lib.parseSuggestedAnswers(comments);
  if (!suggested) {
    return { ok: false, reason: "plan 질문에 '💡 제안:' 답변이 없어 자동 채택할 수 없습니다. 카드에 직접 답변한 뒤 이어서 진행하세요." };
  }
  const body = lib.buildAdoptedAnswerBody(suggested, EPIC_KEY, EPIC_LABEL);
  await jira("POST", `/rest/api/3/issue/${encodeURIComponent(task.key)}/comment`, { body: lib.buildReplyADF(body, suggested.commentId) });
  await addLabels(task.key, [cfg.answeredLabel || "claude-answered"]);
  return { ok: true, note: `제안 답변 ${suggested.count}건 자동 채택` };
}
// 카드별 마지막 에이전트 출력 — approve 처럼 직접 에이전트를 돌리지 않은 단계에서도 대기 표시(WAIT_UNTIL·NEEDS_HUMAN)를 읽는다.
const LAST_OUT = new Map();
const PARK_HUMAN_MIN = lib.clampParkHumanMin(process.env.EPIC_PARK_HUMAN_RECHECK_MIN);
const parkOf = (key, out) => {
  const now = Date.now();
  return lib.parkOnFollowups(lib.parkFromOutput(out != null ? out : LAST_OUT.get(key), now, { humanRecheckMin: PARK_HUMAN_MIN }), LAST_FOLLOWUPS.get(key), now);
};
async function stepBuild(task) {
  const e = await taskEnv(task.key);
  e.REVIEW_LOOP_AFTER = "1";                                        // PR 생성 후 '승인까지 리뷰 루프'로 이어짐
  e.REVIEW_LOOP_MAX = String(lib.clampReviewLoopMax(process.env.REVIEW_LOOP_MAX, cfg));
  const { code, out } = await runScript("run-jira-agent.sh", [task.key, "build"], e);
  LAST_OUT.set(task.key, out);
  if (code !== 0) return { ok: false, reason: `build 실행 실패 (exit ${code})`, lastError: tailOf(out), park: parkOf(task.key, out) };
  if (/SKIP: awaiting answers/.test(out)) return { ok: false, reason: "build 가 답변 대기로 스킵됐습니다(카드 질문 확인 필요)" };
  const after = await fetchTask(task.key);
  if (!after.labels.includes(cfg.prOpenLabel || "claude-pr") && !after.done) {
    return { ok: false, reason: `build 가 끝났지만 PR 표시(${cfg.prOpenLabel || "claude-pr"} 라벨)가 없습니다` };
  }
  return { ok: true };
}
// 승인 마커가 있지만 지금 head 에 대한 것이 아닌 PR(승인 뒤 커밋이 올라왔는데 무효화가 빠진 경우) —
// 그 승인을 무효화하고 리뷰부터 다시 태운다. 리뷰 안 된 커밋이 '승인됨'으로 병합되지 않게 한다.
async function reReviewStale(task, pr) {
  const tag = `${pr.owner}#${pr.number}`;
  log(`${task.key} ${tag} 승인 뒤 새 커밋 감지 → 기존 승인 무효화·재리뷰`);
  await slack(`🔁 [${EPIC_KEY}] ${task.key} — 승인 뒤 새 커밋이 올라와 다시 리뷰합니다 · ${tag}`);
  try {
    const n = await supersedeApproval(pr.owner, pr.number, lib.REVIEW_SUPERSEDED_STALE, "승인 뒤 새 커밋이 올라와");
    if (n) log(`${task.key} ${tag} 기존 리뷰 승인 ${n}건 무효화`);
  } catch (e) { return { ok: false, reason: `${tag} 기존 승인 무효화 실패: ${e.message}` }; }
  const re = await taskEnv(task.key);
  re.REVIEW_FIRST = "1";   // 새 커밋을 아직 아무도 안 봤다 → 반영할 의견 없이 리뷰부터
  re.REVIEW_LOOP_MAX = String(lib.clampReviewLoopMax(process.env.REVIEW_LOOP_MAX, cfg));
  const { code } = await runScript("run-review-loop.sh", [task.key, pr.owner, String(pr.number)], re);
  if (stopRequested()) return { ok: false, stop: true };
  if (code !== 0) return { ok: false, reason: `${tag} 새 커밋 재리뷰 실패 (exit ${code})` };
  return { ok: true };
}
// 이 카드의 리뷰 승인 루프(run-review-loop.sh)가 살아 있는지. 락만 남고 pid 가 죽었으면(재부팅 등) 락을 치운다 —
// 남겨 두면 다음 리뷰 루프가 'lock' 으로 곧장 건너뛴다.
function reviewLoopAlive(key) {
  const lockDir = path.join(STATE_DIR, `${key}.reviewloop.lock`);
  let st; try { st = fs.statSync(lockDir); } catch { return false; }
  let pid = 0; try { pid = parseInt(fs.readFileSync(`${lockDir}.pid`, "utf8").trim(), 10) || 0; } catch {}
  if (!pid) return Date.now() - st.mtimeMs < 60000;   // 락을 막 잡고 pid 를 쓰기 전일 수 있다
  try { process.kill(pid, 0); return true; } catch (e) { if (e.code === "EPERM") return true; }
  try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
  for (const f of [`${lockDir}.pid`, `${lockDir}.phase`, path.join(STATE_DIR, `${key}.reviewloop.json`), path.join(STATE_DIR, `${key}.reviewloop.stop`)]) {
    try { fs.unlinkSync(f); } catch {}
  }
  log(`${key} 죽은 리뷰 루프 락 정리 (pid ${pid})`);
  return false;
}
// 승인이 아예 없는 PR 을 리뷰부터 다시 태운다. 반영할 의견이 남아 있으면 리뷰 루프 2회차부터 반영한다.
async function reviewUnapproved(task, pr, n) {
  const tag = `${pr.owner}#${pr.number}`;
  log(`${task.key} ${tag} 병합 대기 중 승인 없음 · 리뷰 루프 없음 → 리뷰부터 다시 (${n}/${lib.UNREVIEWED_REVIEW_MAX})`);
  await slack(`🔁 [${EPIC_KEY}] ${task.key} — 승인이 없는 채로 병합 대기 중이라 다시 리뷰합니다 · ${tag}`);
  const re = await taskEnv(task.key);
  re.REVIEW_FIRST = "1";
  re.REVIEW_LOOP_MAX = String(lib.clampReviewLoopMax(process.env.REVIEW_LOOP_MAX, cfg));
  const { code } = await runScript("run-review-loop.sh", [task.key, pr.owner, String(pr.number)], re);
  if (stopRequested()) return { ok: false, stop: true };
  if (code !== 0) return { ok: false, reason: `${tag} 승인 없는 PR 재리뷰 실패 (exit ${code})` };
  return { ok: true };
}
// [이어서 진행]으로 ci·approve 에서 재개한 카드 — approve 에서 한 번만 리뷰 루프를 다시 태운다(runTask 시작 시 채움).
const REVIEW_ON_RESUME = new Set();
async function stepApprove(task) {
  let prs = await cardOpenPRs(task.key);
  if (!prs.length) return { ok: true, note: "열린 PR 없음(이미 병합됨)" };
  const stale = prs.filter((p) => p.staleApproval);
  for (const pr of stale) {
    const r = await reReviewStale(task, pr);
    if (!r.ok) return r;
  }
  if (stale.length) prs = await cardOpenPRs(task.key);
  if (!prs.length) return { ok: true, note: "열린 PR 없음(이미 병합됨)" };
  const targets = lib.approveReviewTargets(prs, REVIEW_ON_RESUME.delete(task.key));
  for (const pr of targets) {
    const tag = `${pr.owner}#${pr.number}`;
    log(`${task.key} ${tag} 재개 — 미승인 PR 리뷰 루프(반영 → 재리뷰) 다시 실행`);
    await slack(`🔁 [${EPIC_KEY}] ${task.key} — 이어서 진행: 미승인 PR 의 리뷰 반영·재리뷰를 다시 돌립니다 · ${tag}`);
    const re = await taskEnv(task.key);
    re.REVIEW_LOOP_MAX = String(lib.clampReviewLoopMax(process.env.REVIEW_LOOP_MAX, cfg));
    const { code, out } = await runScript("run-review-loop.sh", [task.key, pr.owner, String(pr.number)], re);
    LAST_OUT.set(task.key, out);
    if (stopRequested()) return { ok: false, stop: true };
    if (code !== 0) return { ok: false, reason: `${tag} 리뷰 루프 실패 (exit ${code})`, park: parkOf(task.key, out) };
  }
  if (targets.length) prs = await cardOpenPRs(task.key);
  if (!prs.length) return { ok: true, note: "열린 PR 없음(이미 병합됨)" };
  const pending = prs.filter((p) => !p.approved);
  if (pending.length) {
    return { ok: false, reason: `리뷰 승인이 남았습니다: ${pending.map((p) => `${p.owner}#${p.number}`).join(", ")}`, park: parkOf(task.key) };
  }
  return { ok: true, note: `PR ${prs.length}건 리뷰 승인 완료` };
}
// ----- ci 단계: CI 가 깨졌으면 원인을 파악해 고치고 초록으로 만든다 -----
// 회차마다 '한 가지 일'만 한다 — CI 실패면 수정, 수정 커밋이 쌓였으면 재리뷰. 그리고 다시 판정한다.
// 재리뷰가 필요한 이유: CI 를 고치면 코드가 바뀌는데, 그 커밋은 아무도 리뷰하지 않은 채로 병합된다.
const CI_POLL_MS = Math.max(10, parseInt(process.env.EPIC_CI_POLL || "30", 10) || 30) * 1000;
const CI_WAIT_MAX_MS = Math.max(1, parseInt(process.env.EPIC_CI_WAIT_MAX_MIN || "40", 10) || 40) * 60000;
const CI_SETTLE_MS = 20000;        // 푸시·재실행 직후 새 체크가 등록될 때까지의 여유
const CI_NONE_GRACE_MS = 180000;   // '체크 없음'을 '아직 안 올라옴'으로 보는 구간(3분)
const CI_PUSHED_MARK = "CI_FIX_PUSHED";   // run-jira-agent.sh 의 CI_PUSHED_MARK 와 같아야 함
const SUPERSEDED_MARKER = lib.REVIEW_SUPERSEDED_CI;

// head 의 Actions 실행 목록 — 체크가 아직 안 붙은 'none' 을 판정하는 데만 쓴다. 조회 실패는 null(판정 유지).
async function actionRunsOf(or, sha) {
  if (!sha) return null;
  try {
    return await ghJsonStrict(["api", `repos/${or}/actions/runs?head_sha=${sha}&per_page=50`, "--jq", "[.workflow_runs[] | {status}]"]);
  } catch { return null; }
}
async function prCiState(or, number) {
  const p = await ghJsonStrict(["pr", "view", String(number), "--repo", or, "--json", "state,headRefOid,headRefName,baseRefName,statusCheckRollup,mergeable"]);
  const sha = (p && p.headRefOid) || "";
  let state = lib.ciStateOf(p && p.statusCheckRollup);
  if (state === "none") state = lib.ciStateWithRuns(state, await actionRunsOf(or, sha));
  const failed = lib.failedChecks(p && p.statusCheckRollup);
  const base = await applyBaseline(or, (p && p.baseRefName) || "", (p && p.headRefName) || "", state, failed);
  return { prState: (p && p.state) || "", mergeable: (p && p.mergeable) || "", sha, state: base.state, failed: base.state === "pass" ? [] : failed, preexisting: base.preexisting };
}
// CI 가 확정될 때까지(도는 체크가 없어질 때까지) 기다린다.
async function waitCi(or, number) {
  const until = Date.now() + CI_WAIT_MAX_MS;
  const graceUntil = Date.now() + CI_NONE_GRACE_MS;
  for (;;) {
    if (stopRequested()) return { stop: true };
    const c = await prCiState(or, number);
    if (c.prState && c.prState !== "OPEN") return { ...c, closed: true };
    // 충돌난 PR 은 CI 를 기다리거나 고쳐 봐야 다시 써진다 — 병합 대기의 충돌 해소로 넘긴다.
    if (c.mergeable === "CONFLICTING") return { ...c, conflict: true };
    // 체크가 아직 하나도 없으면 '없는 repo'인지 '방금 푸시해 아직 안 올라온 것'인지 알 수 없다 → 잠깐 기다려 본다.
    if (c.state !== "pending" && !(c.state === "none" && Date.now() < graceUntil)) return c;
    if (Date.now() >= until) return { ...c, timeout: true };
    await sleep(CI_POLL_MS);
  }
}
// CI 수정 커밋이 올라오면 기존 리뷰 승인은 무효다. 승인 마커를 남의 코멘트를 지우지 않고 무력화한다
// (봇이 쓴 자기 코멘트만 편집 — 마커 문자열을 바꾸고 무효 사유를 덧붙인다).
async function supersedeApproval(or, number, marker, why) {
  const comments = await ghJsonStrict(["api", `repos/${or}/issues/${number}/comments?per_page=100`, "--jq", "[.[] | {id, body}]"]);
  // 동시 실행 중 다른 카드의 무효화와 임시 파일이 겹치지 않게 PR 별로 둔다
  const file = path.join(STATE_DIR, `${EPIC_KEY}.${or.replace(/[^\w.-]/g, "_")}-${number}.ci-supersede.md`);
  let n = 0;
  for (const c of (comments || [])) {
    const body = String((c && c.body) || "");
    if (!body.includes(APPROVED_MARKER)) continue;
    fs.writeFileSync(file, lib.supersededBody(body, marker || SUPERSEDED_MARKER, why || "CI 수정 커밋이 올라와", nowIso()));
    await ghJsonStrict(["api", "-X", "PATCH", `repos/${or}/issues/comments/${c.id}`, "-F", `body=@${file}`]);
    n += 1;
  }
  try { fs.unlinkSync(file); } catch {}
  return n;
}

async function ciFixLoop(task, pr, max) {
  const tag = `${pr.owner}#${pr.number}`;
  let pendingReview = false;   // CI 수정 커밋이 쌓여 재리뷰가 필요한 상태
  let last = null;
  let fixedSig = "";           // 직전 수정 회차가 본 실패 지문
  for (let i = 1; i <= max; i++) {
    if (stopRequested()) return { ok: false, stop: true };
    const c = await waitCi(pr.owner, pr.number);
    if (c.stop) return { ok: false, stop: true };
    if (c.closed) return { ok: true, note: `${tag} PR 이 ${c.prState} → 건너뜀` };
    if (c.conflict) {
      log(`${task.key} ${tag} CI 대기 중 base 충돌 감지 → CI 는 두고 충돌부터 해소`);
      return { ok: true, conflict: true, note: `${tag} base 충돌 → 병합 대기에서 해소` };
    }
    // CI 가 아직 도는 중이면 실패가 아니다 — 이 카드만 대기로 돌리고 15분 뒤 같은 단계부터 다시 본다.
    if (c.timeout) return { ok: false, reason: `${tag} CI 가 ${CI_WAIT_MAX_MS / 60000}분 안에 끝나지 않았습니다(아직 진행 중).`,
      park: { kind: "wait", until: Date.now() + 15 * 60000, reason: "CI 진행 중", wakeOnUpdate: false } };
    last = c;
    if (c.preexisting && c.preexisting.length) await notePreexisting(task, tag, c.preexisting);

    // 고치기 전에 같은 커밋에서 한 번만 실패한 작업을 다시 돌린다 — 취소·시간 초과·러너 부하로 난 실패면 이걸로 풀린다.
    const rerunKey = `${tag}@${c.sha}`;
    if (c.state === "fail" && c.sha && !RERUN_DONE.has(rerunKey)) {
      RERUN_DONE.add(rerunKey);
      const ids = [...new Set(c.failed.map((f) => lib.runIdOfCheckUrl(f.url)).filter(Boolean))];
      const errs = [];
      for (const id of ids) { const e = await ghRerunFailed(pr.owner, id); if (e) errs.push(`${id}: ${e}`); }
      if (ids.length && errs.length < ids.length) {
        log(`${task.key} ${tag} CI 실패(${c.failed.map((f) => f.name).join(", ")}) → 고치기 전에 실패한 작업만 한 번 다시 돌림 (실행 ${ids.join(", ")})`);
        await slack(`🔁 [${EPIC_KEY}] ${task.key} — ${tag} CI 실패(${c.failed.map((f) => f.name).join(", ")}). 고치기 전에 실패한 작업만 한 번 다시 돌려 봅니다.`);
        await sleep(CI_SETTLE_MS);
        i -= 1;   // 재실행은 수정 회차로 세지 않는다
        continue;
      }
      if (errs.length) log(`${task.key} ${tag} 실패 작업 재실행 못 함 → 바로 수정으로: ${errs.join(" · ")}`);
    }

    if (c.state === "fail") {
      const names = c.failed.map((f) => f.name).join(", ");
      // 수정 회차가 끝났는데 같은 커밋의 같은 실패 작업이 그대로면 커밋도 재실행도 없었던 것이다(재실행이 '이미 실행 중'으로
      // 거절된 경우 등). 회차를 더 쓰면 1분 간격으로 한도만 소진한다(AML-838 #761: 러너 PC 의 QA 설치본 탓 windows-native 실패로
      // 5회를 두 번 4분 만에 소진) → 코드 밖 문제로 보고 사람 확인으로 멈춘다.
      const sig = lib.ciFailSig(c);
      if (fixedSig && sig === fixedSig) {
        return { ok: false, reason: `${tag} 수정 회차 뒤에도 같은 CI 실패(${names})가 그대로입니다 — 새 커밋도 재실행도 없어 러너 · 인프라 문제일 수 있습니다. 실패 작업 로그(러너 상태 · 사전 점검 오류)를 확인한 뒤 [이어서 진행] 하세요.` };
      }
      fixedSig = sig;
      log(`${task.key} ${tag} CI 실패(${names}) → 수정 ${i}/${max} 회차`);
      await slack(`🧪 [${EPIC_KEY}] ${task.key} — CI 실패 수정 ${i}/${max} 회차 · ${tag} · 실패: ${names}`);
      const e = await taskEnv(task.key);
      e.CI_FIX = "1";
      e.REWORK_ONLY_OWNER = pr.owner;
      e.REWORK_ONLY_NUM = String(pr.number);
      e.CI_FAILED_CHECKS = c.failed.map((f) => `- ${f.name} (${f.conclusion}) ${f.url}`).join("\n");
      // 연쇄 실행 플래그는 끊는다 — CI 수정이 리뷰 루프를 또 띄우면 중첩 실행이 락에 막힌다.
      e.REVIEW_LOOP_AFTER = ""; e.REVIEW_AFTER = ""; e.REVIEW_FIRST = ""; e.IN_REVIEW_LOOP = "1";
      const { code, out } = await runScript("run-jira-agent.sh", [task.key, "build"], e);
      if (stopRequested()) return { ok: false, stop: true };
      if (code !== 0) return { ok: false, reason: `${tag} CI 수정 실행 실패 (exit ${code})`, lastError: tailOf(out) };
      if (out.includes(CI_PUSHED_MARK)) pendingReview = true;
      await sleep(CI_SETTLE_MS);
      continue;
    }

    // 여기부터는 CI 초록(또는 체크 없음).
    if (!pendingReview) return { ok: true, note: `${tag} CI ${c.state === "none" ? "체크 없음" : "통과"}${i > 1 ? ` (${i - 1}회 수정)` : ""}` };

    // CI 수정 커밋은 아무도 안 본 코드다 → 기존 승인을 무효화하고 리뷰 루프를 다시 태운다.
    log(`${task.key} ${tag} CI 초록 · CI 수정 커밋 재리뷰 (${i}/${max} 회차)`);
    await slack(`🔁 [${EPIC_KEY}] ${task.key} — CI 수정 커밋에 대해 재리뷰합니다 · ${tag}`);
    try {
      const n = await supersedeApproval(pr.owner, pr.number, lib.REVIEW_SUPERSEDED_CI, "CI 수정 커밋이 올라와");
      if (n) log(`${task.key} ${tag} 기존 리뷰 승인 ${n}건 무효화`);
    } catch (e) { return { ok: false, reason: `${tag} 기존 승인 무효화 실패: ${e.message}` }; }
    const re = await taskEnv(task.key);
    re.REVIEW_FIRST = "1";   // 방금 고친 코드라 반영할 리뷰 의견이 아직 없다 → 리뷰부터
    re.REVIEW_LOOP_MAX = String(lib.clampReviewLoopMax(process.env.REVIEW_LOOP_MAX, cfg));
    const { code } = await runScript("run-review-loop.sh", [task.key, pr.owner, String(pr.number)], re);
    if (stopRequested()) return { ok: false, stop: true };
    if (code !== 0) return { ok: false, reason: `${tag} CI 수정분 재리뷰 실패 (exit ${code})` };
    pendingReview = false;
    await sleep(CI_SETTLE_MS);   // 재리뷰가 반영 커밋을 더했을 수 있으니 CI 를 다시 본다
  }
  const names = last && last.failed ? last.failed.map((f) => f.name).join(", ") : "";
  return { ok: false, reason: `${tag} CI 수정 반복 ${max}회 후에도 정리되지 않았습니다${names ? ` (실패: ${names})` : ""}. 로그를 확인한 뒤 [이어서 진행] 하세요.` };
}

async function stepCi(task) {
  const prs = await cardOpenPRs(task.key);
  if (!prs.length) return { ok: true, note: "열린 PR 없음(이미 병합됨)" };
  const max = lib.clampCiLoopMax(process.env.EPIC_CI_LOOP_MAX, cfg);
  const notes = [];
  for (const pr of prs) {
    const r = await ciFixLoop(task, pr, max);
    if (!r.ok) return r;
    notes.push(r.note);
  }
  return { ok: true, note: notes.join(" · ") };
}

// ----- base 충돌 해소 -----
// base 가 움직여 충돌난 PR 은 병합도 리뷰도 더 나아가지 못한다. 'rebase 해소 → 검증 → force-push' 로
// 되살린 뒤, 그 해소 커밋을 다시 리뷰까지 태운다 — CI 수정과 같은 이유다: 아무도 안 본 코드가 병합되면 안 된다.
async function resolveConflictAndReview(task, pr, why) {
  const tag = `${pr.owner}#${pr.number}`;
  log(`${task.key} ${tag} base 충돌 해소·재푸시 시작 (${why})`);
  await slack(`⚠️ [${EPIC_KEY}] ${task.key} — base 충돌 해소·재푸시 시작 · ${tag} (${why})`);
  const e = await taskEnv(task.key);
  e.RESOLVE_CONFLICT = "1";
  e.REWORK_ONLY_OWNER = pr.owner;
  e.REWORK_ONLY_NUM = String(pr.number);
  // 재리뷰는 아래에서 직접 태운다 — 하위 스크립트가 또 띄우면 카드 락에 막혀 중첩 실행이 된다.
  e.REVIEW_LOOP_AFTER = ""; e.REVIEW_AFTER = ""; e.REVIEW_FIRST = ""; e.IN_REVIEW_LOOP = "1";
  const { code, out } = await runScript("run-jira-agent.sh", [task.key, "build"], e);
  if (stopRequested()) return { ok: false, stop: true };
  if (code !== 0) {
    return { ok: false, reason: `${tag} base 충돌 해소 실패 (exit ${code}). PR 을 직접 해소한 뒤 [이어서 진행] 하세요.`, lastError: tailOf(out) };
  }
  // 해소 커밋은 리뷰를 안 거친 코드다 → 기존 승인을 무효화하고 리뷰 루프를 다시 태운다.
  try {
    const n = await supersedeApproval(pr.owner, pr.number, lib.REVIEW_SUPERSEDED_CONFLICT, "base 충돌을 rebase 로 해소해 코드가 바뀌어");
    if (n) log(`${task.key} ${tag} 기존 리뷰 승인 ${n}건 무효화`);
  } catch (err) { return { ok: false, reason: `${tag} 기존 승인 무효화 실패: ${err.message}` }; }
  const re = await taskEnv(task.key);
  re.REVIEW_FIRST = "1";   // 방금 해소한 코드라 반영할 리뷰 의견이 아직 없다 → 리뷰부터
  re.REVIEW_LOOP_MAX = String(lib.clampReviewLoopMax(process.env.REVIEW_LOOP_MAX, cfg));
  const rl = await runScript("run-review-loop.sh", [task.key, pr.owner, String(pr.number)], re);
  if (stopRequested()) return { ok: false, stop: true };
  if (rl.code !== 0) return { ok: false, reason: `${tag} 충돌 해소분 재리뷰 실패 (exit ${rl.code})` };
  await slack(`✅ [${EPIC_KEY}] ${task.key} — 충돌 해소·재푸시·재리뷰 완료 · ${tag}`);
  return { ok: true, note: `${tag} 충돌 해소·재리뷰 완료` };
}

// 사용자가 PR 을 모두 병합할 때까지 대기. 대시보드가 있으면 병합 동기화를 앞당겨 호출한다.
// 자동 병합이 켜져 있으면, 대기 시간이 지나고 열린 PR 이 '모두 리뷰 승인' 된 경우 대신 병합한다.
async function stepAwaitMerge(task) {
  const waitStartedAt = (WORKERS.get(task.key) || {}).stepStartedAt || nowIso();
  const optNote = (o) => (o.autoMerge ? ` (승인 상태로 ${o.autoMergeAfterMin}분 경과 시 자동 병합)` : "")
    + (o.autoResolveConflict ? ` (base 충돌 시 ${o.conflictAfterMin}분 뒤 자동 해소·재푸시)` : "");
  // 진입 안내는 첫 PR 조회 뒤 한 번만 — [병합] 버튼은 '병합만 남음' 알림에만 붙인다(lib.awaitMergeEntryNotice).
  let entryNotified = false, entryNote = "";
  let autoMergeTried = false, readyNotified = false;
  let conflictSince = null, conflictNotified = false;   // 충돌을 처음 본 시각(대기 시간의 기준) · 알림 1회 제한
  let behindUpdates = 0;
  let unreviewedRuns = 0, unreviewedNotified = false;
  let holdSince = null, holdNotified = "";
  // 뒤처진 PR 을 base 위로 올린다. 올린 게 하나라도 있으면 true — 호출한 쪽은 다음 폴링에서 재리뷰 · CI 를 기다린다.
  const catchUpBase = async (prs, why) => {
    if (behindUpdates >= lib.BEHIND_UPDATE_MAX) return false;
    behindUpdates += 1;
    let updated = 0;
    for (const pr of prs) {
      const err = await ghUpdateBranch(pr.owner, pr.number);
      if (err) log(`${task.key} ${pr.owner}#${pr.number} base 따라잡기 실패: ${err}`);
      else { updated += 1; log(`${task.key} ${pr.owner}#${pr.number} ${why} → base 위로 rebase (${behindUpdates}/${lib.BEHIND_UPDATE_MAX})`); }
    }
    if (updated) await slack(`🔄 [${EPIC_KEY}] ${task.key} — ${why}라 PR 을 최신 base 위로 올렸습니다. 재리뷰 · CI 통과 뒤 다시 병합합니다.`);
    return updated > 0;
  };
  for (;;) {
    if (stopRequested()) return { ok: false, stop: true };
    const dash = process.env.DASHBOARD_URL;
    if (dash) {   // 외부 병합 감지를 3분 주기보다 앞당김(실패해도 무방 — 아래 상태 확인으로 판정)
      try { await fetch(`${dash}/api/cards/sync-merged?project=${encodeURIComponent(project.id)}`, { method: "POST", signal: AbortSignal.timeout(60000) }); } catch {}
    }
    let cur;
    try { cur = await fetchTask(task.key); } catch (e) { log(`상태 조회 실패(재시도): ${e.message}`); await sleep(MERGE_POLL_MS); continue; }
    if (cur.done) return { ok: true, note: `병합 완료 → ${cur.status}` };

    // 자동 병합 판정 — 옵션은 매 회 다시 읽어 실행 중 on/off 가 바로 반영되게 한다.
    const opts = readOpts();
    let openPRs = [], prsErr = "";
    // 매 회 PR 을 본다 — 자동 병합이 꺼져 있어도 '병합만 남음'·'base 충돌' 은 알려야 한다.
    try { openPRs = await cardOpenPRs(task.key); } catch (e) { prsErr = e.message; }
    if (!entryNotified) {
      entryNotified = true;
      const kind = lib.awaitMergeEntryNotice(openPRs, prsErr);
      if (kind === "waiting") {
        await slack(`⏳ [${EPIC_KEY}] ${task.key} PR 병합 대기 중 — 리뷰 승인·CI 통과가 확인되면 병합 버튼을 보냅니다.${optNote(opts)}`, epicBtn("epic-stop"));
      } else {
        entryNote = optNote(opts);              // 진입 안내를 다음 알림(병합만 남음·충돌)에 합친다
      }
    }

    // ----- base 충돌 -----
    // 충돌이 사라지면(사람이 직접 해소·병합) 기준 시각을 버려, 다시 충돌났을 때 대기 시간을 처음부터 센다.
    const conflicts = prsErr ? [] : lib.conflictingPRs(openPRs);
    if (!prsErr) {
      if (!conflicts.length) { conflictSince = null; conflictNotified = false; }
      else if (!conflictSince) { conflictSince = nowIso(); conflictNotified = false; }
    }
    if (conflicts.length && !conflictNotified) {
      conflictNotified = true;
      const c0 = conflicts[0];
      const tags = conflicts.map((p) => `${p.owner}#${p.number}`).join(", ");
      log(`${task.key} base 충돌 감지 (${tags})`);
      await slack(`⚠️ [${EPIC_KEY}] ${task.key} — base 충돌로 병합할 수 없습니다 (${tags}).`
        + (opts.autoResolveConflict ? ` ${opts.conflictAfterMin}분 뒤 자동으로 해소·재푸시합니다.` : " 아래 버튼으로 해소·재푸시할 수 있습니다.")
        + (entryNote && opts.autoMerge ? ` (해소 뒤 승인 상태로 ${opts.autoMergeAfterMin}분 경과 시 자동 병합)` : ""),
        [{ id: "resolve-conflict", project: project.id, key: task.key, owner: c0.owner, number: String(c0.number), epic: EPIC_KEY },
         { url: c0.url, label: "🔗 PR 열기" }, ...epicBtn("epic-stop")]);
      entryNote = "";
    }
    // 대시보드·Slack 버튼이 남긴 즉시 해소 요청(대기 시간을 건너뛴다)
    const reqd = takeConflictRequest(task.key);
    if (reqd && reqd.key && reqd.key !== task.key) log(`충돌 해소 요청이 현재 태스크(${task.key})의 것이 아니라 무시합니다: ${reqd.key} ${reqd.owner}#${reqd.number}`);
    let manual = reqd && (!reqd.key || reqd.key === task.key) ? [{ owner: reqd.owner, number: reqd.number, url: "" }] : [];
    // 요청이 왔지만 이미 충돌이 없으면 돌리지 않는다 — 해소할 게 없으면 하위 스크립트가 비정상 종료해
    // 멀쩡한 실행이 '중단' 으로 떨어진다(버튼을 한 번 더 눌렀을 때 벌어지던 일).
    if (manual.length && !prsErr) {
      const t = manual[0];
      const known = openPRs.find((p) => p.owner === t.owner && String(p.number) === String(t.number));
      if (known && !lib.isConflicting(known)) {
        log(`${task.key} ${t.owner}#${t.number} 충돌 해소 요청 — 이미 충돌 없음(${known.mergeable}) → 건너뜀`);
        await slack(`ℹ️ [${EPIC_KEY}] ${task.key} — ${t.owner}#${t.number} 는 이미 충돌이 없어 해소를 건너뜁니다.`);
        manual = [];
      }
    }
    const cd = prsErr ? { resolve: false, reason: "pr-lookup-failed" } : lib.shouldAutoResolveConflict(opts, conflictSince, Date.now());
    const targets = manual.length ? manual : (cd.resolve ? conflicts : []);
    if (targets.length) {
      for (const pr of targets) {
        const r = await resolveConflictAndReview(task, pr, manual.length ? "요청" : `충돌 ${opts.conflictAfterMin}분 경과`);
        if (!r.ok) return r;                    // 해소 실패는 사람이 봐야 한다 → 중단(사유와 함께)
      }
      conflictSince = null; conflictNotified = false;
      readyNotified = false;                    // 재리뷰를 거쳤으니 '병합만 남음' 알림을 다시 보낼 수 있게
      continue;                                 // 곧바로 다시 판정(해소 결과 반영)
    }

    // 대기 중에 CI 가 깨지면(승인 뒤 늦게 붙은 체크가 실패 등) 기다려도 병합될 수 없다 → CI 수정 루프로 되돌린다.
    // 수정 커밋이 오르면 ciFixLoop 가 기존 승인을 무효화하고 재리뷰까지 태운다.
    const ciBroken = prsErr ? [] : lib.ciFixTargets(openPRs);
    if (ciBroken.length) {
      const max = lib.clampCiLoopMax(process.env.EPIC_CI_LOOP_MAX, cfg);
      for (const pr of ciBroken) {
        log(`${task.key} ${pr.owner}#${pr.number} 병합 대기 중 CI 실패 감지 → CI 수정`);
        const r = await ciFixLoop(task, pr, max);
        if (!r.ok) return r;
      }
      readyNotified = false;                    // CI 가 다시 초록이 되면 '병합만 남음' 을 새로 알린다
      continue;
    }

    // 승인 뒤 새 커밋(사람의 직접 푸시, 무효화가 빠진 CI 수정 등) → 그 승인은 지금 코드에 대한 것이 아니다.
    const stale = prsErr ? [] : openPRs.filter((p) => p.staleApproval && !lib.isConflicting(p));
    if (stale.length) {
      for (const pr of stale) {
        const r = await reReviewStale(task, pr);
        if (!r.ok) return r;
      }
      readyNotified = false;
      continue;
    }

    // 승인이 아예 없는데 리뷰 루프도 없다 → 끊긴 재리뷰를 다시 태운다. 루프가 돌고 있으면 그 결과를 기다린다.
    const unreviewed = prsErr ? [] : lib.unreviewedPRs(openPRs);
    if (unreviewed.length && !reviewLoopAlive(task.key)) {
      if (unreviewedRuns < lib.UNREVIEWED_REVIEW_MAX) {
        unreviewedRuns += 1;
        for (const pr of unreviewed) {
          const r = await reviewUnapproved(task, pr, unreviewedRuns);
          if (!r.ok) return r;
        }
        readyNotified = false;
        continue;
      }
      if (!unreviewedNotified) {
        unreviewedNotified = true;
        const tags = unreviewed.map((p) => `${p.owner}#${p.number}`).join(", ");
        log(`${task.key} 재리뷰 ${lib.UNREVIEWED_REVIEW_MAX}번 뒤에도 승인 없음 (${tags}) → 사람 확인 대기`);
        await slack(`⚠️ [${EPIC_KEY}] ${task.key} — 다시 리뷰했지만 승인이 나지 않았습니다 (${tags}). PR 을 확인해 주세요.`, [{ url: unreviewed[0].url, label: "🔗 PR 열기" }, ...epicBtn("epic-stop")]);
      }
    }

    // 승인 + CI 통과가 되는 순간 병합 버튼을 1회 보낸다. 리뷰 루프의 승인 알림은 승인 시점에
    // 딱 한 번 나가는데 그때는 CI 가 아직 도는 경우가 많아, 그 버튼이 CI 게이트에 막히고
    // 이후 CI 가 초록이 돼도 아무도 알려주지 않던 빈틈을 메운다.
    if (!prsErr && !readyNotified && lib.isMergeReady(openPRs)) {
      readyNotified = true;
      const btns = [{ id: "merge", project: project.id, key: task.key }];
      if (openPRs.length === 1) btns.push({ url: openPRs[0].url, label: "🔗 PR 열기" });
      log(`${task.key} 승인 + CI 통과 → 병합 대기 알림 (PR ${openPRs.length}건)`);
      await slack(`✅ [${EPIC_KEY}] ${task.key} — 리뷰 승인 + CI 통과. 병합만 남았습니다 (PR ${openPRs.length}건).${entryNote}`, [...btns, ...epicBtn("epic-stop")]);
      entryNote = "";
    }
    // 조회 자체가 실패한 회차는 판정하지 않는다 — '못 물어봤다'를 '열린 PR 이 없다'로 읽으면
    // 승인·CI 게이트를 통째로 건너뛰게 된다. 다음 폴링에서 다시 본다.
    const d = prsErr ? { merge: false, reason: "pr-lookup-failed" }
      : lib.shouldAutoMerge(opts, waitStartedAt, openPRs, Date.now());
    if (prsErr) log(`PR 상태 조회 실패(다음 폴링에서 재시도): ${prsErr}`);
    setWorker(task.key, {
      waitStartedAt, autoMerge: opts.autoMerge, autoMergeAfterMin: opts.autoMergeAfterMin,
      autoMergeAt: d.dueMs ? new Date(d.dueMs).toISOString().replace(/\.\d{3}Z$/, "Z") : null,
      autoMergeState: d.reason,
      autoResolveConflict: opts.autoResolveConflict, conflictAfterMin: opts.conflictAfterMin,
      conflictSince, conflictState: cd.reason,
      conflictAt: cd.dueMs ? new Date(cd.dueMs).toISOString().replace(/\.\d{3}Z$/, "Z") : null,
      conflictPRs: conflicts.map((p) => `${p.owner}#${p.number}`),
    });
    // 다른 카드가 기다리는 선행 카드가 병합 대기 중이면 그 카드가 먼저 들어가게 자동 병합을 미룬다(최대 MERGE_HOLD_MAX_MIN 분).
    if (d.merge && !autoMergeTried) {
      const awaiting = [...WORKERS].filter(([, w]) => w && w.step === "await-merge").map(([k]) => k);
      const holdFor = lib.mergeHoldFor(task.key, WAITERS, awaiting);
      if (!holdFor) holdSince = null;
      else {
        holdSince = holdSince || Date.now();
        if (Date.now() - holdSince < lib.MERGE_HOLD_MAX_MIN * 60000) {
          if (holdNotified !== holdFor) {
            holdNotified = holdFor;
            log(`${task.key} 자동 병합 미룸 — 다른 카드가 기다리는 ${holdFor} 가 먼저 병합되게 (최대 ${lib.MERGE_HOLD_MAX_MIN}분)`);
            await slack(`⏸ [${EPIC_KEY}] ${task.key} — 다른 카드가 기다리는 ${holdFor} 가 먼저 병합되도록 자동 병합을 잠시 미룹니다(최대 ${lib.MERGE_HOLD_MAX_MIN}분).`);
          }
          setWorker(task.key, { autoMergeState: `hold:${holdFor}` });
          await sleep(MERGE_POLL_MS);
          continue;
        }
      }
    }
    // 병합 직전에 base 가 앞서 있으면 먼저 따라잡는다 — 'base 최신 필수' 저장소는 그대로 두면 병합이 거부된다.
    if (d.merge && !autoMergeTried) {
      const behind = lib.behindPRs(openPRs);
      if (behind.length && await catchUpBase(behind, "base 가 앞서 있어")) {
        readyNotified = false;
        await sleep(MERGE_POLL_MS);
        continue;
      }
    }
    if (d.merge && !autoMergeTried) {
      autoMergeTried = true;   // 한 번만 시도 — 실패하면 사람이 봐야 한다(무한 재시도로 PR 을 계속 두드리지 않는다)
      log(`${task.key} 승인 상태로 ${opts.autoMergeAfterMin}분 경과 → 자동 병합 시도 (PR ${openPRs.length}건)`);
      await slack(`🤖 [${EPIC_KEY}] ${task.key} — 리뷰 승인 후 ${opts.autoMergeAfterMin}분간 병합되지 않아 자동 병합합니다 (PR ${openPRs.length}건).`);
      const r = await mergeViaDashboard(task.key, openPRs.some((p) => (p.ciPreexisting || []).length));
      if (r.ok) {
        log(`${task.key} 자동 병합 완료 (${r.merged}건${r.doneStatus ? ` · 카드 ${r.doneStatus}` : ""})`);
        await slack(`✅ [${EPIC_KEY}] ${task.key} 자동 병합 완료 — PR ${r.merged}건${r.doneStatus ? ` · 카드 ${r.doneStatus}` : ""}`);
        continue;   // 다음 폴링에서 카드 완료를 확인하고 다음 태스크로
      }
      log(`${task.key} 자동 병합 실패: ${r.message}`);
      // 조회 시점엔 BEHIND 가 아니었어도(그 사이 형제 PR 병합) GitHub 가 '최신 아님' 으로 거부하면 따라잡고 다시 시도한다.
      if (lib.isBehindMergeError(r.message) && await catchUpBase(openPRs, "병합 시점에 base 가 앞서 있어")) {
        autoMergeTried = false; readyNotified = false;
        await sleep(MERGE_POLL_MS);
        continue;
      }
      return { ok: false, reason: `자동 병합 실패 — ${r.message}. PR 상태(충돌·권한)를 확인한 뒤 직접 병합하거나 [이어서 진행] 하세요.` };
    }
    await sleep(MERGE_POLL_MS);
  }
}
const STEP_FN = { prepare: stepPrepare, plan: stepPlan, adopt: stepAdopt, build: stepBuild, ci: stepCi, approve: stepApprove, "await-merge": stepAwaitMerge };

// ----- 카드 중단 알림 -----
// 단계 사유는 증상('리뷰 승인이 남았습니다')이라, 이번 실행의 에이전트 출력에서 원인과 선택지를 뽑아 붙인다.
// 리뷰 루프는 반영에 실패해도 0 으로 끝나 build 가 '성공'하므로, 원인은 rework 출력 파일에만 남는다.
const TASK_START = new Map();   // key → 이번 실행에서 그 카드를 띄운 시각(ms). 지난 실행의 출력 파일을 섞지 않으려고
const NOTIFIED_FAIL = new Set();   // 진행 중에 이미 중단 알림(원인·버튼)을 보낸 카드 — 에픽이 멈출 때 또 보내지 않는다
async function failureNotice(r, tail) {
  const texts = [r.lastError || ""];
  // 리뷰 루프는 끝날 때 rework 출력을 지운다 — 남는 건 run-jira-agent.sh 의 마지막 엔진 출력(<KEY>.build.out)이다.
  for (const f of [`${r.key}.reviewloop.rework.out`, `${r.key}.build.out`]) {
    const file = path.join(STATE_DIR, f);
    try {
      if (fs.statSync(file).mtimeMs >= (TASK_START.get(r.key) || 0)) texts.push(fs.readFileSync(file, "utf8"));
    } catch {}
  }
  const dg = lib.failureDigest(texts);
  let pr = null;
  try { const prs = await cardOpenPRs(r.key); pr = prs.find((p) => !p.approved) || prs[0] || null; } catch {}
  const lines = [`⏸ [${EPIC_KEY}] ${r.key} · ${r.step} 에서 중단 — ${r.reason}`];
  if (dg.lines.length) lines.push("*원인 요약*", ...dg.lines.map((l) => `• ${l}`));
  const btns = [];
  try { fs.unlinkSync(decisionFile(r.key)); } catch {}
  if (dg.decision) {
    const rec = dg.decision.recommended;
    const opts = readOpts();
    const mark = (o) => (rec && rec.id === o.id ? " (권장)" : "");
    lines.push(`*결정 필요* ${dg.decision.question}`, ...dg.decision.options.map((o) => `• ${o.id}) ${o.label}${mark(o)}`));
    if (rec && rec.why) lines.push(`권장 이유(서비스 안정성 우선): ${rec.why}`);
    lines.push("선택지를 누르면 PR·Jira 에 결정 코멘트를 남기고 이 카드를 다시 시도합니다.");
    if (opts.autoDecide && rec) lines.push(`⏱ ${opts.autoDecideAfterMin}분 안에 고르지 않으면 권장안 ${rec.id}) 로 자동 결정합니다.`);
    else if (opts.autoDecide) lines.push("⏱ 권장안이 없어 자동 결정은 하지 않습니다 — 직접 골라 주세요.");
    try {
      fs.writeFileSync(decisionFile(r.key), JSON.stringify({
        card: r.key, epic: EPIC_KEY, project: project.id, question: dg.decision.question, options: dg.decision.options,
        recommended: dg.decision.recommended || null,
        owner: pr ? pr.owner : "", number: pr ? String(pr.number) : "", at: nowIso(),
      }, null, 2));
      for (const o of dg.decision.options) btns.push({ id: "decide", project: project.id, key: r.key, epic: EPIC_KEY, step: o.id, label: `${o.id}) ${mark(o) ? "★ " : ""}${o.label}` });
    } catch {}
  }
  if (tail) lines.push(tail);
  btns.push({ id: "card-retry", project: project.id, key: r.key, epic: EPIC_KEY });
  if (lib.nextEpicStep(r.step)) btns.push({ id: "card-skip", project: project.id, key: r.key, epic: EPIC_KEY });
  if (pr) btns.push({ url: pr.url, label: "🔗 PR 열기" });
  btns.push({ url: `https://${cfg.jiraSite}/browse/${r.key}`, label: "🔗 Jira 열기" });
  btns.push(...epicBtn("epic-stop"));
  await slack(lines.join("\n"), btns);
}

// ----- 메인 -----
(async () => {
  // 에픽 설명(설계안)을 파일로 저장 → 하위 태스크 프롬프트에 주입
  let epicSummary = "";
  try {
    const ep = await jira("GET", `/rest/api/3/issue/${encodeURIComponent(EPIC_KEY)}?fields=summary,description`);
    epicSummary = (ep.fields && ep.fields.summary) || "";
    const design = lib.adfToText(ep.fields && ep.fields.description) || "";
    fs.writeFileSync(DESIGN_FILE, `# ${EPIC_KEY} ${epicSummary}\n\n${design}\n`);
  } catch (e) { log(`${EPIC_LABEL} 설명 조회 실패(설계안 없이 진행): ${e.message}`); }
  writeStatus({ epicSummary });

  log(`시작 · repo: ${epicRepos.map((r) => r.name).join(", ")}`);
  await slack(`🧭 [${EPIC_KEY}] ${EPIC_LABEL} 연속 개발 시작 — ${epicSummary || ""} · repo ${epicRepos.map((r) => r.name).join(", ")}`);
  history(EPIC_KEY, "started");

  // 재개 지점(대시보드 [이어서 진행]/[건너뛰기] 가 지정) — 카드별 { key → step }.
  // 멈췄던 그 카드에만 적용한다 — 그 사이 사람이 카드를 끝냈으면 그 카드는 목록에서 빠져 쓰이지 않는다.
  const resumePoints = new Map();
  try {
    for (const p of JSON.parse(process.env.EPIC_RESUME_POINTS || "[]")) {
      if (p && p.key && lib.EPIC_STEPS.includes(p.step)) resumePoints.set(String(p.key), p.step);
    }
  } catch { log("재개 지점(EPIC_RESUME_POINTS) 파싱 실패 — 카드별로 단계를 다시 판정합니다"); }
  // 예전 단일 재개 지점. 키가 없으면 첫 카드에 붙인다(예전 동작).
  let legacyStep = "";
  if (process.env.EPIC_RESUME_STEP && !resumePoints.size) {
    if (process.env.EPIC_RESUME_KEY) resumePoints.set(process.env.EPIC_RESUME_KEY, process.env.EPIC_RESUME_STEP);
    else legacyStep = process.env.EPIC_RESUME_STEP;
  }

  // 카드 콜백에서 보낸 알림 — 스케줄러를 붙잡지 않되, 종료 전에는 다 나가게 기다린다(순서 역전·유실 방지).
  const sent = new Set();
  const notify = (text, actions) => { const p = slack(text, actions).finally(() => sent.delete(p)); sent.add(p); };
  const flush = () => Promise.allSettled([...sent]);

  // 카드 한 장을 시작 단계부터 끝(병합)까지. 실패·중지는 결과로 돌려주고 프로세스를 끝내지 않는다 —
  // 함께 돌던 카드들의 처리는 스케줄러(lib.runEpicSlots)가 정한다.
  async function runTask(task0, startStep) {
    let task = task0, step = startStep;
    TASK_START.set(task.key, Date.now());
    // 어느 단계에서 시작하든 라벨부터 이번 실행 기준으로 맞춘다(prepare 를 건너뛰는 카드 포함).
    try {
      const sync = await syncTaskLabels(task);
      if (sync.changed) log(`${task.key} · ${sync.note}`);
    } catch (e) { log(`${task.key} · 라벨 동기화 실패(계속 진행): ${e.message}`); }
    while (step) {
      if (stopRequested()) return { stop: true, step };
      setWorker(task.key, { summary: task.summary, step, stepStartedAt: nowIso(), status: "running", reason: "", ...AWAIT_RESET });
      log(`${task.key} · ${step} …`);
      let r;
      try { r = await STEP_FN[step](task); }
      catch (e) { r = { ok: false, reason: `${step} 오류: ${String((e && e.message) || e)}` }; }
      if (r && r.stop) return { stop: true, step };
      if (!r || !r.ok) return { ok: false, step, reason: (r && r.reason) || `${step} 실패`, lastError: (r && r.lastError) || "", park: (r && r.park) || null };
      if (r.note) log(`${task.key} · ${step} ✓ ${r.note}`);
      step = lib.nextEpicStep(step);
      if (step) { try { task = { ...task, ...(await fetchTask(task.key)) }; } catch {} }
    }
    return { ok: true };
  }

  const res = await lib.runEpicSlots({
    cfg,
    pollMs: 60000,   // 카드가 끝날 때 외에도 주기적으로 본다(선행 해제·카드 추가·동시 실행 수 변경 반영)
    fetchChildren,
    capacity: () => 1 + readOpts().parallelExtra,
    stopRequested,
    runTask,
    preferKeys: () => [...resumePoints.keys()],
    takeRetries: takeCardRequests,
    parkMax: process.env.EPIC_PARK_MAX,
    onPark: (r, { count }) => {
      const p = r.park;
      const at = new Date(p.until).toISOString().replace(/\.\d{3}Z$/, "Z");
      const at2 = new Date(p.until).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
      const what = p.kind === "needs-human" ? `사람 작업 대기 — ${p.reason || r.reason}`
        : p.waitFor ? `선행 카드 ${p.waitFor} 완료 대기 — ${p.reason || ""} (끝나면 바로, 늦어도 ${at2} 에 다시 시도)`
        : `${p.reason || "시각 대기"} — ${at2} 에 다시 시도`;
      if (p.waitFor) WAITERS.set(r.key, p.waitFor); else WAITERS.delete(r.key);
      if (p.waitFor) linkBlocker(r.key, p.waitFor);
      setWorker(r.key, { status: "waiting", step: r.step, reason: what, wakeAt: at, parkKind: p.kind });
      log(`대기: ${r.key} · ${r.step} — ${what} (${count}회째)`);
      history(r.key, "parked");
      notify(`⏳ [${EPIC_KEY}] ${r.key} · ${r.step} — ${what}. 이 카드만 대기로 돌리고 다른 카드는 계속 진행합니다${p.kind === "needs-human" ? " (카드에 코멘트가 달리면 바로 다시 시도)" : ""}.`);
    },
    onWake: (t, { why, step }) => {
      WAITERS.delete(t.key);
      const label = why === "card-updated" ? "카드에 새 활동" : why === "request" ? "다시 시도 요청" : why === "dependency" ? "선행 카드 완료" : "대기 시각 도래";
      log(`대기 해제: ${t.key} · ${step} (${label})`);
      notify(`🔁 [${EPIC_KEY}] ${t.key} · ${step} — ${label}, 다시 시도합니다`);
      setWorker(t.key, { step, stepStartedAt: nowIso(), status: "running", reason: "", wakeAt: null, parkKind: "", ...AWAIT_RESET });
    },
    // ci·approve 에서 다시 시도하면 [이어서 진행]과 같이 미승인 PR 에 리뷰 루프를 한 번 다시 태운다.
    retryStep: (t, step) => { if (lib.reviewOnResume(step)) REVIEW_ON_RESUME.add(t.key); return step; },
    onRetry: (req, res) => {
      if (!res.ok) {
        const why = res.why === "last-step" ? "마지막 단계라 건너뛸 수 없습니다" : "멈춘 카드가 아닙니다(이미 다시 시작됐거나 끝남)";
        log(`다시 시도 요청 무시: ${req.key} — ${why}`);
        notify(`ℹ️ [${EPIC_KEY}] ${req.key} 다시 시도 요청을 처리하지 않았습니다 — ${why}`);
        return;
      }
      try { fs.unlinkSync(decisionFile(req.key)); } catch {}
      NOTIFIED_FAIL.delete(req.key);
      log(`다시 시도: ${req.key} · ${res.step}${req.skip ? " (건너뛰기)" : ""}`);
      notify(`🔁 [${EPIC_KEY}] ${req.key} · ${res.step} 부터 다시 시도합니다${req.skip ? " (멈춘 단계 건너뜀)" : ""}`);
      setWorker(req.key, { step: res.step, stepStartedAt: nowIso(), status: "running", reason: "", ...AWAIT_RESET });
    },
    startStep: (t) => {
      const resumed = resumePoints.get(t.key) || legacyStep;
      const step = resumed || t.step;
      if (lib.reviewOnResume(resumed)) REVIEW_ON_RESUME.add(t.key);
      resumePoints.delete(t.key); legacyStep = "";
      return step;
    },
    onStart: (t, step, { active, total, cap }) => {
      const n = active.length + 1;
      log(`태스크 ${t.key} — ${t.summary} (시작 단계: ${step})${cap > 1 ? ` · 동시 ${n}/${cap}` : ""}`);
      notify(`▶️ [${EPIC_KEY}] ${t.key} 처리 시작 (${(STATE.index || 0) + n}/${total})${cap > 1 ? ` · 동시 ${n}/${cap}` : ""} · ${t.summary}`);
      setWorker(t.key, { summary: t.summary, step, stepStartedAt: nowIso(), status: "running", reason: "", ...AWAIT_RESET });
    },
    onEnd: (r, { active, doneCount }) => {
      WAITERS.delete(r.key);
      if (r.stop) { setWorker(r.key, { status: "stopped", step: r.step }); return; }
      if (!r.ok) {
        setWorker(r.key, { status: "failed", step: r.step, reason: r.reason });
        log(`중단: ${r.key} · ${r.step}: ${r.reason}`);
        history(r.key, "paused");
        // 함께 돌던 카드가 없으면 곧 에픽이 멈추며 아래 paused 처리에서 알린다(같은 알림 두 번 방지).
        if (active.length) {
          NOTIFIED_FAIL.add(r.key);
          const p = failureNotice(r, `새 태스크는 시작하지 않고, 진행 중인 ${active.length}건(${active.join(", ")})이 끝나면 멈춥니다. 그 전에 이 카드만 다시 시도할 수 있습니다.`)
            .catch(() => {}).finally(() => sent.delete(p));
          sent.add(p);
        }
        return;
      }
      WORKERS.delete(r.key); publishWorkers();
      writeStatus({ index: doneCount });
      log(`태스크 ${r.key} 완료 (${doneCount})`);
      notify(`✅ [${EPIC_KEY}] ${r.key} 완료 — 다음 태스크로 진행합니다.`);
      history(r.key, "task-done");
    },
    onFetchError: (e, active) => log(`하위 태스크 조회 실패(진행 중 ${active.length}건은 계속, 다음 폴링에서 재시도): ${e.message}`),
    onTasks: (children, activeKeys, total) => writeStatus({
      total, index: STATE.index || 0, parallel: 1 + readOpts().parallelExtra, tasks: lib.epicTaskStates(children, activeKeys),
    }),
  });
  await flush();
  const doneCount = res.doneCount;

  if (res.outcome === "fetch-failed") {
    const msg = String((res.error && res.error.message) || res.error);
    await slack(`❌ [${EPIC_KEY}] 하위 태스크 조회 실패 — ${msg}`);
    finish("paused", `하위 태스크 조회 실패: ${msg}`, 1);
  }
  if (res.outcome === "stopped") {
    await slack(`⏹ [${EPIC_KEY}] ${EPIC_LABEL} 연속 개발 중지됨${WORKERS.size ? ` (${workerSummary()})` : ""}`);
    if (WORKERS.size) for (const k of WORKERS.keys()) history(k, "stopped"); else history(EPIC_KEY, "stopped");
    finish("stopped", "사용자 중지");
  }
  if (res.outcome === "paused") {
    // 실패 카드만 남아 있다(WORKERS) — 각자 멈춘 단계가 재개 지점이다.
    const fs0 = res.failures;
    // 카드마다 원인·선택지를 따로 보낸다. 이미 '진행 중 카드가 끝나면 멈춤' 알림을 받은 카드는 다시 보내지 않는다.
    const fresh = fs0.filter((f) => !NOTIFIED_FAIL.has(f.key));
    for (const f of fresh) await failureNotice(f, `${EPIC_LABEL} 연속 개발이 멈췄습니다. 다시 시도하면 이어서 진행됩니다.`).catch(() => {});
    if (fs0.length > 1 || !fresh.length) {
      await slack(`⏸ [${EPIC_KEY}] ${fs0.map((f) => `${f.key} · ${f.step}`).join(", ")} 에서 중단 — ${fs0.map((f) => f.reason).join(" / ")}`,
        epicBtn("epic-resume", "epic-skip", "epic-stop"));
    }
    finish("paused", fs0.map((f) => `${f.key} · ${f.step}: ${f.reason}`).join(" / "), 1, { lastError: fs0[0].lastError || "", pausedAt: nowIso() });
  }
  if (res.outcome === "blocked") {
    // 남은 카드가 전부 선행 대기면 완료가 아니다 — 멈추고 알린다(자동 재시도가 켜져 있으면 백오프로 다시 확인)
    log(`중단: ${res.blocked}`);
    await slack(`⏸ [${EPIC_KEY}] 남은 태스크가 모두 선행 카드를 기다립니다 — ${res.blocked}`, epicBtn("epic-resume", "epic-stop"));
    history(EPIC_KEY, "paused");
    finish("paused", res.blocked, 1, { pausedAt: nowIso(), current: null, step: "" });
  }

  log(`${EPIC_LABEL} 완료 — 하위 태스크 ${doneCount}건 처리`);
  await slack(`🎉 [${EPIC_KEY}] ${EPIC_LABEL} 연속 개발 완료 — 하위 태스크 ${doneCount}건 처리`);
  history(EPIC_KEY, "done");
  finish("done", `하위 태스크 ${doneCount}건 완료`);
})().catch(async (e) => {
  log(`오류: ${String((e && e.stack) || e)}`);
  await slack(`❌ [${EPIC_KEY}] ${EPIC_LABEL} 연속 개발 오류 — ${String((e && e.message) || e)}`);
  history(EPIC_KEY, "failed");
  finish("paused", String((e && e.message) || e), 1);
});
