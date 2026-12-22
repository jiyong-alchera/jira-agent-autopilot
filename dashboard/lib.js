// =============================================================================
// lib.js — server.js 의 순수 로직 + 프로젝트 스토어(파일 경로 주입형). 단위 테스트 대상.
// =============================================================================
const fs = require("fs");
const crypto = require("crypto");

// 카드 env 암호화(AES-256-GCM) — 첨부엔 암호문만, 빌드 시 로컬 키로만 복호화
const ENC_PREFIX = "ENCv1:";
function loadOrCreateEnvKey(keyPath) {
  try { const b = Buffer.from(fs.readFileSync(keyPath, "utf8").trim(), "base64"); if (b.length === 32) return b; } catch {}
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key.toString("base64"), { mode: 0o600 });
  return key;
}
function encryptEnv(plain, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return ENC_PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}
function decryptEnv(data, key) {
  const s = String(data);
  if (!s.startsWith(ENC_PREFIX)) return s; // 평문 첨부 호환
  const buf = Buffer.from(s.slice(ENC_PREFIX.length), "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}

const DEFAULT_CREDS = { anthropicApiKey: "", openaiApiKey: "", geminiApiKey: "", githubToken: "", atlassianEmail: "", atlassianToken: "", slackWebhookUrl: "", slackAppToken: "", slackAllowUsers: "" };

const readJson = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const writeJson = (p, obj, mode) => fs.writeFileSync(p, JSON.stringify(obj, null, 2), { mode: mode || 0o644 });

function slugify(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "proj";
}

// 카드↔repo 매핑 라벨 접두사 (Jira 라벨 안전 문자만 사용: repo_<name>)
const REPO_LABEL_PREFIX = "repo_";
function repoNameFromUrl(url) {
  return slugify(String(url || "").replace(/\.git$/, "").split("/").filter(Boolean).pop() || "repo");
}
// 프로젝트의 repo 목록 정규화: repos 배열 우선, 없으면 레거시 repoUrl 1개로 변환
function normalizeRepos(p) {
  if (Array.isArray(p.repos) && p.repos.length) {
    return p.repos.filter((r) => r && r.url).map((r) => ({
      name: r.name || repoNameFromUrl(r.url),
      url: r.url,
      baseBranch: r.baseBranch || p.baseBranch || "main",
      envDest: r.envDest || "",
    }));
  }
  if (p.repoUrl) return [{ name: repoNameFromUrl(p.repoUrl), url: p.repoUrl, baseBranch: p.baseBranch || "main", envDest: p.envDest || "" }];
  return [];
}
// ===== LLM 엔진 선택 =====
// 지원 엔진과 전역 기본값. 프로젝트가 engine/model 을 비우면 이 기본값을 상속한다.
const ENGINES = ["claude", "codex", "gemini"];
const DEFAULT_ENGINE = "claude";
const DEFAULT_MODEL = "";   // 비우면 엔진 CLI 의 기본 모델 사용

// 프로젝트 설정에서 실제 사용할 엔진/모델을 해석한다(잘못된 값·빈 값은 전역 기본값으로 폴백).
// 반환: { engine, model } — run-cycle.js·server.js 가 ENGINE/MODEL env 로 주입.
function resolveEngine(cfg) {
  const raw = (cfg && typeof cfg.engine === "string" ? cfg.engine : "").trim().toLowerCase();
  const engine = ENGINES.includes(raw) ? raw : DEFAULT_ENGINE;
  const model = (cfg && typeof cfg.model === "string" ? cfg.model : "").trim();
  return { engine, model };
}

const REVIEW_LOOP_MAX_DEFAULT = 5;
const REVIEW_LOOP_MAX_LIMIT = 20;

// 리뷰 승인 루프 반복 상한: 요청값 → 프로젝트 설정 → 기본 5. 1~20 으로 clamp.
// (승인까지 루프 API 와 build 후 자동 연결 양쪽에서 같은 규칙을 쓴다)
function clampReviewLoopMax(requested, cfg) {
  const pick = [requested, cfg && cfg.reviewLoopMax, REVIEW_LOOP_MAX_DEFAULT]
    .map((v) => parseInt(v, 10))
    .find((v) => Number.isFinite(v) && v > 0);
  return Math.min(pick || REVIEW_LOOP_MAX_DEFAULT, REVIEW_LOOP_MAX_LIMIT);
}

// 프로젝트 비활성(enabled: false) — 자동 루프·동기화·재시도·Sentry 에서 빠지고 실행 API 는 거부한다. 미설정이면 활성.
const projectEnabled = (p) => !(p && p.enabled === false);
const disabledMessage = (p) => (projectEnabled(p) ? "" : `프로젝트 '${(p && (p.name || p.id)) || ""}' 는 비활성화돼 있습니다. 설정에서 '프로젝트 활성' 을 켜면 다시 실행할 수 있습니다.`);

const REVIEW_CI_WAIT_MIN_LIMIT = 180;

// 재리뷰 전 CI 대기 분: 프로젝트 설정 reviewLoopCiWaitMin(0=대기 안 함, 최대 180).
// 미설정·잘못된 값이면 "" → env 를 넣지 않아 스크립트 기본값(40)을 쓴다.
function reviewCiWaitMin(cfg) {
  const raw = cfg && cfg.reviewLoopCiWaitMin;
  if (raw === undefined || raw === null || raw === "") return "";
  const v = parseInt(raw, 10);
  if (!Number.isFinite(v) || v < 0) return "";
  return String(Math.min(v, REVIEW_CI_WAIT_MIN_LIMIT));
}

// 카드 라벨로 대상 repo 결정: repo_<name> 라벨과 매칭. 없으면 첫 repo(기본).
function cardRepos(p, labels) {
  const repos = normalizeRepos(p);
  const names = (labels || []).filter((l) => l.indexOf(REPO_LABEL_PREFIX) === 0).map((l) => l.slice(REPO_LABEL_PREFIX.length));
  const sel = repos.filter((r) => names.includes(r.name));
  return sel.length ? sel : (repos.length ? [repos[0]] : []);
}

// 에픽 러너의 prepare 단계가 카드에 맞춰야 할 라벨 변경분.
// 라벨을 '추가만' 하면 이전 실행이 남긴 repo_<name> 이 그대로 붙어 있고, 카드 단위 경로
// (run-cycle.js 의 예약 루프 · 대시보드 개별 실행)는 CARD_REPOS 가 아니라 이 라벨로 대상 repo 를
// 정하므로 이번 실행에서 뺀 repo 가 계속 딸려온다. 그래서 '이번 실행에 없는 repo_ 라벨'은 지운다.
// 다른 라벨(claude-*, 사람이 붙인 것)은 건드리지 않는다.
function epicPrepareLabelDiff(labels, repoNames, cfg) {
  const cur = labels || [];
  const want = [(cfg && cfg.triggerLabel) || "claude-work", ...(repoNames || []).map((n) => REPO_LABEL_PREFIX + n)];
  const add = want.filter((l) => !cur.includes(l));
  const remove = cur.filter((l) => l.indexOf(REPO_LABEL_PREFIX) === 0 && !want.includes(l));
  return { add, remove };
}

function triggerClause(cfg) {
  return cfg.triggerMode === "text" ? `text ~ "${cfg.triggerText}"` : `labels = "${cfg.triggerLabel}"`;
}

// 완료 전환 대상(doneStatus): 쉼표 구분 복수 허용. 첫 번째가 병합 시 전환 대상(주 완료 상태). 배열/문자열 수용.
function doneStatusList(cfg) {
  const raw = cfg && cfg.doneStatus;
  const arr = Array.isArray(raw) ? raw : String(raw == null ? "" : raw).split(",");
  return arr.map((s) => String(s).trim()).filter(Boolean);
}
// '완료로 인식'할 상태 집합 = doneStatus(전환 대상) ∪ 상태→단계 매핑에서 '완료(done)'로 지정한 상태들.
// 탐지 제외·'완료' 단계 판정에 쓰인다(중복 제거).
function effectiveDoneStatuses(cfg) {
  const mapped = Object.entries((cfg && cfg.statusStageMap) || {}).filter(([, v]) => v === "done").map(([k]) => k);
  return [...new Set([...doneStatusList(cfg), ...mapped])];
}

function detectJql(mode, cfg) {
  const proj = cfg.projectKey ? ` AND project = "${cfg.projectKey}"` : "";
  const failed = ` AND (labels != "${cfg.failedLabel}" OR labels IS EMPTY) AND (labels != "${cfg.skipLabel || "claude-skip"}" OR labels IS EMPTY)`;
  // 완료 제외: 상태 카테고리 Done + '완료로 인식'하는 상태들(doneStatus ∪ 매핑 완료). (워크플로마다 완료가
  // 'Done 카테고리'일 수도, 'DEV COMPLETED'/'QA READY' 처럼 카테고리가 다른 커스텀 상태일 수도 있어 둘 다 제외)
  const dones = effectiveDoneStatuses(cfg);
  const doneName = dones.length === 1 ? ` AND status != "${dones[0]}"`
    : dones.length > 1 ? ` AND status NOT IN (${dones.map((s) => `"${s}"`).join(", ")})` : "";
  const prLabel = cfg.prOpenLabel || "claude-pr";
  const base = `assignee = currentUser() AND statusCategory != Done${doneName} AND ${triggerClause(cfg)}`;
  if (mode === "plan") return `${base} AND (labels != "${cfg.plannedLabel}" OR labels IS EMPTY)${failed}${proj}`;
  // review: PR 을 올린(claude-pr) 카드 = 병합 대기 PR. 이 PR 들을 자동 리뷰한다(build 와 상보적).
  if (mode === "review") return `${base} AND labels = "${prLabel}"${failed}${proj}`;
  // build: PR 을 이미 올린(claude-pr) 카드는 병합 대기 상태이므로 재빌드 대상에서 제외
  return `${base} AND labels = "${cfg.plannedLabel}" AND labels = "${cfg.answeredLabel}" AND (labels != "${prLabel}" OR labels IS EMPTY)${failed}${proj}`;
}

// PR 리뷰 승인 마커(자기 자신의 PR 은 formal approve 불가 → 이 고유 텍스트 코멘트로 승인 표시).
// 이 문자열이 PR 코멘트에 존재하면 review 루프는 해당 PR 을 승인 완료로 보고 이후 영구 스킵한다.
const REVIEW_APPROVED_MARKER = "CLAUDE-REVIEW-APPROVED";

// onMedia(attrs) 를 주면 media/mediaInline 노드를 그 반환값으로 치환(이미지 인라인 표시용). 없으면 무시(기존 동작).
function adfToText(node, onMedia) {
  if (!node) return "";
  if (Array.isArray(node)) return node.map((n) => adfToText(n, onMedia)).join("");
  if (node.type === "text") return node.text || "";
  if (node.type === "hardBreak") return "\n";
  if (node.type === "mention") return "@" + (node.attrs && node.attrs.text ? node.attrs.text.replace(/^@/, "") : "");
  if (node.type === "emoji") return (node.attrs && (node.attrs.shortName || node.attrs.text)) || "";
  if ((node.type === "media" || node.type === "mediaInline") && onMedia) return onMedia(node.attrs || {});
  const inner = node.content ? adfToText(node.content, onMedia) : "";
  if (node.type === "listItem") return "• " + inner.replace(/\n+$/, "") + "\n";
  if (node.type === "blockquote") { const t = inner.replace(/\n+$/, ""); return t.split("\n").map((l) => "> " + l).join("\n") + "\n"; }
  if (["paragraph", "heading", "codeBlock", "rule", "panel"].indexOf(node.type) !== -1) return inner + "\n";
  return inner;
}

// ADF media 노드 → 세그먼트. imgByName(첨부 filename→{id}) + images(순서 보존 첨부 목록)로 매칭.
// 반환: {type:"image", id|url, filename} | {type:"unavailable", reason, filename} | {type:"text", text}
const SEG_NUL = String.fromCharCode(0); // 일반 텍스트와 충돌하지 않는 구분자
function adfSegments(adf, imgByName, images) {
  imgByName = imgByName || {};
  images = images || [];
  const medias = [];
  const text = adfToText(adf, (a) => { medias.push(a || {}); return SEG_NUL + (medias.length - 1) + SEG_NUL; });
  const used = new Set();
  let cursor = 0; // 순서 기반 폴백용 다음 첨부 인덱스
  const resolve = (a) => {
    const alt = a.alt || "";
    if (alt && imgByName[alt]) { used.add(imgByName[alt].id); return { type: "image", id: imgByName[alt].id, filename: alt }; }
    // 외부 미디어: 공개 http(s) URL 은 직접 표시, blob: 등 서버가 못 가져오는 건 표시 불가 안내
    if (a.type === "external" && a.url) {
      if (/^https?:\/\//i.test(a.url)) return { type: "image", url: a.url, filename: alt };
      return { type: "unavailable", reason: "inline", filename: alt };
    }
    // 순서 기반 폴백: alt 가 없어 매칭 실패한 첨부 이미지를 노드 순서대로 연결
    while (cursor < images.length && used.has(images[cursor].id)) cursor++;
    if (cursor < images.length) { const att = images[cursor++]; used.add(att.id); return { type: "image", id: att.id, filename: att.filename || alt }; }
    return { type: "text", text: `[이미지: ${alt || "?"}]` };
  };
  const segs = [];
  const re = new RegExp(SEG_NUL + "(\\d+)" + SEG_NUL, "g");
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) segs.push({ type: "text", text: text.slice(last, m.index) });
    segs.push(resolve(medias[+m[1]]));
    last = re.lastIndex;
  }
  if (last < text.length) segs.push({ type: "text", text: text.slice(last) });
  return segs;
}

function toADF(text) {
  return { type: "doc", version: 1, content: String(text).split("\n").map((ln) => ({ type: "paragraph", content: ln ? [{ type: "text", text: ln }] : [] })) };
}

// 인라인 마크다운(**굵게**, `코드`, [텍스트](url)·맨 URL) → ADF inline 노드 배열
function mdInline(s) {
  const nodes = [];
  const re = /(\*\*([^*]+)\*\*)|(`([^`]+)`)|(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))|(https?:\/\/[^\s)]+)/g;
  let last = 0, m;
  const pushText = (t) => { if (t) nodes.push({ type: "text", text: t }); };
  while ((m = re.exec(s))) {
    pushText(s.slice(last, m.index));
    if (m[2] !== undefined) nodes.push({ type: "text", text: m[2], marks: [{ type: "strong" }] });
    else if (m[4] !== undefined) nodes.push({ type: "text", text: m[4], marks: [{ type: "code" }] });
    else if (m[5] !== undefined) nodes.push({ type: "text", text: m[6], marks: [{ type: "link", attrs: { href: m[7] } }] });
    else if (m[8] !== undefined) nodes.push({ type: "text", text: m[8], marks: [{ type: "link", attrs: { href: m[8] } }] });
    last = re.lastIndex;
  }
  pushText(s.slice(last));
  return nodes.length ? nodes : [{ type: "text", text: s }];
}

// 요약 마크다운 → ADF 문서(제목/불릿/표/구분선/문단). FE prefill 친화적 서식 보존용.
function mdToADF(md) {
  const lines = String(md == null ? "" : md).replace(/\r\n/g, "\n").split("\n");
  const content = [];
  const isBullet = (l) => /^\s*[*\-]\s+/.test(l);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i], t = line.trim();
    if (t === "") { i++; continue; }                                   // 빈 줄 = 문단 경계
    if (/^(-{3,}|\*{3,})$/.test(t)) { content.push({ type: "rule" }); i++; continue; }
    const hx = t.match(/^(#{1,6})\s+(.*)$/);
    if (hx) { content.push({ type: "heading", attrs: { level: hx[1].length }, content: mdInline(hx[2]) }); i++; continue; }
    if (isBullet(line)) {
      const items = [];
      while (i < lines.length && isBullet(lines[i])) {
        items.push({ type: "listItem", content: [{ type: "paragraph", content: mdInline(lines[i].replace(/^\s*[*\-]\s+/, "")) }] });
        i++;
      }
      content.push({ type: "bulletList", content: items });
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {                                 // 표: 헤더/구분선 행 스킵, 나머지는 '·' 로 연결한 문단(우아한 강등)
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) { i++; continue; }
      const cells = t.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()).filter(Boolean);
      content.push({ type: "paragraph", content: mdInline(cells.join(" · ")) });
      i++; continue;
    }
    content.push({ type: "paragraph", content: mdInline(t) });
    i++;
  }
  return { type: "doc", version: 1, content };
}

function buildReplyADF(body, replyTo) {
  const content = [];
  if (replyTo && replyTo.snippet) {
    const q = String(replyTo.snippet).split("\n").map((ln) => ({ type: "paragraph", content: ln ? [{ type: "text", text: ln }] : [] }));
    content.push({ type: "blockquote", content: q.length ? q : [{ type: "paragraph", content: [] }] });
  }
  String(body).split("\n").forEach((ln, idx) => {
    const para = { type: "paragraph", content: [] };
    if (idx === 0 && replyTo && replyTo.accountId) {
      para.content.push({ type: "mention", attrs: { id: replyTo.accountId, text: "@" + (replyTo.author || "user") } });
      para.content.push({ type: "text", text: " " });
    }
    if (ln) para.content.push({ type: "text", text: ln });
    content.push(para);
  });
  if (content.length === 0) content.push({ type: "paragraph", content: [] });
  return { type: "doc", version: 1, content };
}

function maskCreds(c) {
  return {
    anthropicApiKey: !!c.anthropicApiKey, openaiApiKey: !!c.openaiApiKey, geminiApiKey: !!c.geminiApiKey, githubToken: !!c.githubToken,
    atlassianEmail: c.atlassianEmail || "", atlassianToken: !!c.atlassianToken, slackWebhookUrl: !!c.slackWebhookUrl,
    slackAppToken: !!c.slackAppToken, slackAllowUsers: c.slackAllowUsers || "",
    sentryToken: !!c.sentryToken, sentrySlackWebhookUrl: !!c.sentrySlackWebhookUrl,
  };
}

function applyCreds(cur, b) {
  const apply = (k) => (b[k] === undefined ? cur[k] : b[k] === "__CLEAR__" ? "" : b[k] === "" ? cur[k] : b[k]);
  return {
    anthropicApiKey: apply("anthropicApiKey"),
    openaiApiKey: apply("openaiApiKey"),
    geminiApiKey: apply("geminiApiKey"),
    githubToken: apply("githubToken"),
    atlassianEmail: b.atlassianEmail !== undefined ? b.atlassianEmail : cur.atlassianEmail,
    atlassianToken: apply("atlassianToken"),
    slackWebhookUrl: apply("slackWebhookUrl"),
    slackAppToken: apply("slackAppToken"),
    slackAllowUsers: b.slackAllowUsers !== undefined ? b.slackAllowUsers : cur.slackAllowUsers,
    sentryToken: apply("sentryToken"),
    sentrySlackWebhookUrl: apply("sentrySlackWebhookUrl"),
  };
}

// 프로젝트 스토어(파일 경로 주입형) — 단위 테스트는 임시 경로로 생성해 검증한다.
function createStore({ projectsPath, credsPath, configPath, credPath, defaultConfig }) {
  function migrateIfNeeded() {
    if (readJson(projectsPath, null)) return false;
    const legacy = configPath && readJson(configPath, null);
    if (legacy) {
      const id = slugify(legacy.projectKey || "default");
      const name = legacy.projectKey || "기본 프로젝트";
      writeJson(projectsPath, { projects: [{ id, name, ...legacy }] });
      const lc = credPath && readJson(credPath, null);
      if (lc) writeJson(credsPath, { [id]: { ...DEFAULT_CREDS, ...lc } }, 0o600);
      return id;
    }
    writeJson(projectsPath, { projects: [] });
    return false;
  }
  function listProjects() {
    const raw = readJson(projectsPath, { projects: [] });
    return (raw.projects || []).map((p) => { const m = { ...defaultConfig, ...p }; return { ...m, repos: normalizeRepos(m) }; });
  }
  function getProject(id) { return listProjects().find((p) => p.id === id) || null; }
  function defaultProjectId() { const l = listProjects(); return l.length ? l[0].id : null; }
  function saveProject(p) {
    const list = listProjects();
    let id = p.id || slugify(p.name || p.projectKey || "proj");
    if (!p.id) { const base = id; let n = 2; while (list.some((x) => x.id === id)) id = `${base}-${n++}`; }
    const idx = list.findIndex((x) => x.id === id);
    const merged = idx >= 0 ? { ...list[idx], ...p, id } : { ...defaultConfig, ...p, id };
    if (idx >= 0) list[idx] = merged; else list.push(merged);
    writeJson(projectsPath, { projects: list });
    return merged;
  }
  function removeProject(id) {
    writeJson(projectsPath, { projects: listProjects().filter((p) => p.id !== id) });
    const all = readJson(credsPath, {});
    if (all[id]) { delete all[id]; writeJson(credsPath, all, 0o600); }
  }
  function getProjectCreds(id) { const all = readJson(credsPath, {}); return { ...DEFAULT_CREDS, ...(all[id] || {}) }; }
  function setProjectCreds(id, next) { const all = readJson(credsPath, {}); all[id] = { ...DEFAULT_CREDS, ...(all[id] || {}), ...next }; writeJson(credsPath, all, 0o600); }
  return { migrateIfNeeded, listProjects, getProject, defaultProjectId, saveProject, removeProject, getProjectCreds, setProjectCreds };
}

// plan 질문 코멘트의 "제안:" 줄을 뽑아 답변 초안을 만든다.
// 권장 형식(run-jira-agent.sh plan 프롬프트가 지시):
//   1. <질문>
//      💡 제안: <제안 답변> (근거: <한 줄 근거>)
// 엔진이 번호 대신 불릿(•/-/*)을 쓰거나 💡·근거를 빼는 경우도 흔해서 둘 다 받는다.
// 여러 plan 회차가 쌓일 수 있으므로 제안이 담긴 '마지막' 코멘트만 본다.
const SUGGEST_MARK = "💡 제안:";
const SUGGEST_RE = /^[\s>]*(?:[•·\-*]\s*)?(?:💡\s*)?제안\s*[:：]\s*(.+?)\s*$/;
const QUESTION_RE = /^[\s>]*(?:(\d+)\s*[.)]|[•·\-*])\s*(.+?)\s*$/;
function parseSuggestedAnswers(comments) {
  const hasSuggestion = (c) => String((c && c.body) || "").split(/\r?\n/).some((l) => SUGGEST_RE.test(l));
  const src = (Array.isArray(comments) ? comments : []).filter(hasSuggestion).pop();
  if (!src) return null;
  const items = [];
  let num = 0, question = "";
  for (const raw of String(src.body).split(/\r?\n/)) {
    const sug = raw.match(SUGGEST_RE);
    if (!sug) {
      const q = raw.match(QUESTION_RE);
      if (q) { num = q[1] ? parseInt(q[1], 10) : 0; question = q[2]; }
      continue;
    }
    // 근거는 답변 초안에서 빼고 따로 보관 — 초안은 그대로 Jira 코멘트로 나가기 때문.
    let text = sug[1], rationale = "";
    const m = text.match(/^(.*?)\s*[(（]\s*근거\s*[:：]\s*(.+?)\s*[)）][.。]?\s*$/);
    if (m) { text = m[1].trim(); rationale = m[2].trim(); }
    if (!text) continue;
    items.push({ n: num || items.length + 1, question, suggestion: text, rationale });
    num = 0; question = "";
  }
  if (!items.length) return null;
  return {
    commentId: src.id, count: items.length, items,
    draft: items.map((it, i) => `${it.n || i + 1}. ${it.suggestion}`).join("\n"),
  };
}
// 프로젝트 공통 작업 규칙(설정 agentRules)을 에이전트 프롬프트 꼬리말로. 빈 줄·앞뒤 공백은 버리고
// 줄마다 '- ' 를 붙인다. 레포 문서로는 알 수 없는 조직 환경 제약(사내 CI 러너 라벨 등)을 모든 단계에 전한다.
function projectRulesInstr(rules) {
  const lines = String(rules || "").split(/\r?\n/).map((l) => l.trim().replace(/^[-*]\s+/, "")).filter(Boolean);
  if (!lines.length) return "";
  return "\n\n[프로젝트 규칙] 이 프로젝트에서 반드시 지킬 규칙입니다. 레포 문서·기존 코드와 충돌하면 이 규칙을 따르세요:\n"
    + lines.map((l) => `- ${l}`).join("\n");
}
// 하위 스크립트 출력의 마지막 'SKIP:' 줄 사유. plan 이 카드를 스스로 건너뛰었을 때 중단 사유로 보여 준다(PO-148).
function skipLine(out) {
  const m = String(out || "").match(/^SKIP:[ \t]*(.+)$/gm);
  return m ? m[m.length - 1].replace(/^SKIP:[ \t]*/, "").trim() : "";
}
// plan 이 질문 없이 「질문 없음 — 구현 준비 완료」 로 끝났는가. 그 뒤에 제안 달린 질문 코멘트가 다시 있으면
// (재-plan) 질문이 살아 있는 것으로 본다. adopt 는 이 경우 채택할 것 없이 통과해야 한다(PO-145).
const NO_QUESTION_RE = /질문\s*없음\s*[—–-]+\s*구현\s*준비\s*완료/;
function planHasNoQuestions(comments) {
  const list = Array.isArray(comments) ? comments : [];
  let noQ = -1, sug = -1;
  list.forEach((c, i) => {
    const body = String((c && c.body) || "");
    if (NO_QUESTION_RE.test(body)) noQ = i;
    if (body.split(/\r?\n/).some((l) => SUGGEST_RE.test(l))) sug = i;
  });
  return noQ >= 0 && noQ > sug;
}

// ===== 에픽 연속 개발(run-epic-loop.js) 순수 로직 =====
// 한 에픽의 하위 태스크를 Jira 순위순으로 하나씩: prepare→plan→adopt→build(+리뷰 승인 루프)→await-merge.
// 러너는 상태를 <CLONE_BASE>/.state/<EPIC>.epic.json 에 쓰고 대시보드가 폴링한다.
// 연속 개발의 '상위 카드' 는 에픽 계층(hierarchyLevel 1)이면 무엇이든 된다 — 프로젝트마다 이름이
// 다르다(에픽 · 워크스트림 · Initiative …). 러너는 parent 로만 하위를 찾으므로 타입 이름과 무관하게 돈다.
const EPIC_HIERARCHY_LEVEL = 1;
const EPIC_LABEL_FALLBACK = "에픽";
// 프로젝트 메타(project.issueTypes)에서 에픽 계층 타입만 추린다.
function topLevelIssueTypes(issueTypes) {
  return (issueTypes || []).filter((t) => t && t.id && !t.subtask && Number(t.hierarchyLevel) === EPIC_HIERARCHY_LEVEL);
}
// 에픽 계층 카드 목록 JQL.
// Jira 는 JQL 의 issuetype 을 '지역화된 표시 이름' 으로 매칭하지 못한다 — `issuetype = "워크스트림"`,
// `issuetype = "에픽"` 모두 에러 없이 0건을 준다. 반드시 타입 id 로 조회하고, 메타를 못 읽었을 때만
// 영문 canonical 이름으로 떨어진다.
function epicSearchJql(projectKey, types) {
  const ids = topLevelIssueTypes(types).map((t) => String(t.id));
  const clause = ids.length ? `issuetype IN (${ids.join(", ")})` : "issuetype = Epic";
  return `project = "${projectKey}" AND ${clause} ORDER BY created DESC`;
}
// 이 프로젝트가 에픽 계층을 부르는 이름(UI·Slack 문구용). 못 찾으면 "에픽".
function epicTypeLabel(types) {
  const t = topLevelIssueTypes(types)[0];
  return (t && t.name) || EPIC_LABEL_FALLBACK;
}
// ci 는 build(+리뷰 승인 루프) 와 approve 사이에 있다. CI 를 고치면 코드가 바뀌므로 그 자리에서
// 리뷰 루프를 다시 태우고, 뒤따르는 approve 가 '최종 승인 마커' 를 확인하는 순서가 된다.
const EPIC_STEPS = ["prepare", "plan", "adopt", "build", "ci", "approve", "await-merge"];
// 하위 태스크 조회 JQL — 내게 할당된 미완료(완료 상태·Done 카테고리 제외) 카드, Jira 순위(Rank)순.
// 처리 순서는 사람이 Jira 백로그에서 끌어다 놓은 순서를 그대로 따른다.
// 남의 카드·미할당 카드는 목록에서도 빠지고 처리도 안 한다. 선행(is blocked by)으로 걸린 남의 카드는
// issuelinks 로 계속 보므로, 그 카드가 끝날 때까지는 기다린다.
// link: "parent"(기본) 또는 "epic-link" — 구형 company-managed 프로젝트는 'Epic Link' 만 먹는다.
// order: "rank"(기본) 또는 "created" — Rank 필드가 없는 프로젝트(비즈니스 템플릿 등) 폴백.
function epicChildrenJql(epicKey, cfg, link, order) {
  const done = effectiveDoneStatuses(cfg || {});
  const excl = done.length ? ` AND status NOT IN (${done.map((s) => `"${s}"`).join(", ")})` : "";
  const clause = link === "epic-link" ? `"Epic Link" = "${epicKey}"` : `parent = "${epicKey}"`;
  return `${clause} AND assignee = currentUser() AND statusCategory != Done${excl} ORDER BY ${order === "created" ? "created" : "Rank"} ASC`;
}
// 하위 조회를 (link, order) 조합 순서대로 시도한다. 성공한 조합부터 다시 시작하도록 돌려준다.
// search: jql => Promise<data>. 폴백은 JQL 오류(HTTP 400)일 때만 — 네트워크 오류로 폴백하면
// 그 실행 내내 생성순으로 굳어 버린다. 그 외 오류나 모든 조합 실패는 그대로 던진다.
const EPIC_CHILD_QUERIES = [["parent", "rank"], ["parent", "created"], ["epic-link", "rank"], ["epic-link", "created"]];
const isJqlError = (e) => /(→ |Jira )400\b/.test(String((e && e.message) || e));
async function searchEpicChildren(search, epicKey, cfg, startAt) {
  let err;
  for (let i = Math.max(0, startAt || 0); i < EPIC_CHILD_QUERIES.length; i++) {
    const [link, order] = EPIC_CHILD_QUERIES[i];
    try { return { data: await search(epicChildrenJql(epicKey, cfg, link, order)), queryIndex: i }; }
    catch (e) { err = e; if (!isJqlError(e)) throw e; }
  }
  throw err;
}
// 이 카드를 막는 선행 카드 — Jira 기본 'Blocks' 링크의 inwardIssue('is blocked by' 쪽).
// 에픽 밖 카드도 선행으로 인정한다. 완료 판정은 epicTaskStep 의 done 과 같은 기준.
function epicBlockers(issuelinks, cfg) {
  const doneNames = effectiveDoneStatuses(cfg || {});
  return (issuelinks || [])
    .filter((l) => l && l.type && l.type.name === "Blocks" && l.inwardIssue)
    .map((l) => {
      const st = (l.inwardIssue.fields && l.inwardIssue.fields.status) || {};
      const done = (st.statusCategory && st.statusCategory.key === "done") || doneNames.includes(st.name);
      return { key: l.inwardIssue.key, status: st.name || "", done: !!done };
    });
}
// 'blocked 는 blocker 에 막힘' 연결을 만드는 요청 본문. Jira 는 outwardIssue 쪽이 'is blocked by' 로 읽힌다
// (2026-12-21 EKYB-1817/1816 으로 확인 — 반대로 넣으면 선행 카드가 막힌 것으로 걸린다).
function blockerLinkBody(blocked, blocker) {
  return { type: { name: "Blocks" }, inwardIssue: { key: blocker }, outwardIssue: { key: blocked } };
}
// 대기 표시에서 밝힌 선행 카드를 Jira 연결로 남길지. 자기 자신·키 형식이 아닌 값·이미 걸린 선행이면 건너뛴다.
function shouldLinkBlocker(blocked, blocker, existing) {
  if (!/^[A-Z][A-Z0-9]*-\d+$/.test(String(blocker || "")) || blocker === blocked) return false;
  return !(existing || []).some((b) => b && b.key === blocker);
}
const pendingBlockers = (t) => ((t && t.blockedBy) || []).filter((b) => !b.done);
// 태스크의 남은 단계 판정 — 라벨/상태로 '어디부터 하면 되는지'를 정한다(중단 후 재개·중복 실행 방지).
function epicTaskStep(task, cfg) {
  const c = cfg || {};
  const labels = (task && task.labels) || [];
  if (task && task.done) return null;                                   // 이미 완료된 카드는 건너뜀
  if (labels.includes(c.skipLabel || "claude-skip")) return null;       // 작업 제외 표시(기록용 카드 등)
  // PR 올림 → ci 부터. ci 는 초록이면 즉시 통과하므로, 재개할 때마다 CI 를 한 번 더 확인하는 값이
  // 비용보다 크다(중단된 사이 base 가 움직여 깨져 있는 경우가 실제로 있다).
  if (labels.includes(c.prOpenLabel || "claude-pr")) return "ci";
  if (!labels.includes(c.triggerLabel || "claude-work")) return "prepare";
  if (!labels.includes(c.plannedLabel || "claude-planned")) return "plan";
  if (!labels.includes(c.answeredLabel || "claude-answered")) return "adopt";
  return "build";
}
// 빈 슬롯에 넣을 태스크 최대 n 건(순위순, 선행이 덜 끝난 카드·exclude 키는 건너뜀).
// prefer 키(재개 지점이 남은 카드)는 순위와 무관하게 먼저 고른다 — 동시 실행 수를 줄인 뒤 재개해도
// 멈췄던 카드가 순위 뒤라는 이유로 밀려나 '재개 지점'이 버려지지 않게 한다.
function pickEpicTasks(tasks, cfg, n, exclude, prefer) {
  const skip = new Set(exclude || []);
  const first = new Set(prefer || []);
  const ok = [];
  for (const t of tasks || []) {
    if (skip.has(t.key) || pendingBlockers(t).length) continue;
    const step = epicTaskStep(t, cfg);
    if (step) ok.push({ ...t, step });
  }
  ok.sort((a, b) => (first.has(b.key) ? 1 : 0) - (first.has(a.key) ? 1 : 0));
  return ok.slice(0, Math.max(0, n || 0));
}
// 다음에 처리할 태스크(순위순으로 처리할 게 남은 첫 카드, 선행이 덜 끝난 카드는 건너뜀).
// null 이면 에픽 완료이거나 남은 카드가 전부 선행 대기 — epicBlockedReason 으로 구분한다.
function nextEpicTask(tasks, cfg) {
  return pickEpicTasks(tasks, cfg, 1)[0] || null;
}
// 대시보드·상태 파일용 카드별 상태. active: 지금 돌고 있는 태스크(하나 또는 배열). waitingOn: 아직 안 끝난 선행 카드 키.
function epicTaskStates(tasks, active) {
  const cur = new Set((Array.isArray(active) ? active : [active]).filter(Boolean).map((t) => (typeof t === "string" ? t : t.key)));
  return (tasks || []).map((t) => {
    const waitingOn = pendingBlockers(t).map((b) => b.key);
    const state = cur.has(t.key) ? "current" : waitingOn.length ? "blocked" : "pending";
    return { key: t.key, summary: t.summary, status: t.status, state, waitingOn };
  });
}
// 동시 실행 — 선행이 없는 카드는 '1 + 추가 동시 실행 수' 개까지 함께 돈다. 0 이면 예전처럼 순차.
// 카드마다 clone(<repo>-<KEY>)·락이 따로라 작업 공간은 안 부딪친다. 상한은 사용량 한도·리뷰 부담 때문.
const EPIC_PARALLEL_EXTRA_MAX = 4;
function clampParallelExtra(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, EPIC_PARALLEL_EXTRA_MAX);
}
// 중단·중지된 실행의 재개 지점 [{key, step}]. 동시 실행이면 카드마다 멈춘 단계가 다르다(workers).
// 예전 상태 파일(current/step 하나)도 그대로 읽는다. skip 이면 각자 다음 단계부터 — 마지막 단계라
// 건너뛸 곳이 없는 카드는 빠진다(그 카드는 다시 판정해 처음 단계부터 본다).
function epicResumePoints(st, skip) {
  const s = st || {};
  const ws = Array.isArray(s.workers) && s.workers.length
    ? s.workers.map((w) => ({ key: w && w.key, step: w && w.step }))
    : [{ key: s.current && s.current.key, step: s.step }];
  return ws
    .filter((w) => w.key && w.step)
    .map((w) => ({ key: String(w.key), step: skip ? nextEpicStep(w.step) : String(w.step) }))
    .filter((w) => w.step);
}
// 전 프로젝트 에픽 실행 개요(대시보드 '진행 중인 에픽' 영역). 실행 중·중단·중지만 남기고(완료·idle 제외)
// 프로젝트 이름 → 에픽 키 순으로 고정한다 — 갱신 시각(러너 heartbeat 15초)이나 상태로 정렬하면 폴링마다
// 행이 자리를 바꿔 읽기 어렵다. 카드별 행은 workers, 없으면 예전 단일 필드(current/step)로 채운다.
// 프로젝트들이 cloneBase(.state)를 공유하면 같은 상태 파일이 프로젝트마다 잡히므로 에픽 키로 한 번만 —
// 상태 파일에 적힌 project 와 맞는 쪽을 쓴다.
const EPIC_RUN_VISIBLE = ["running", "paused", "stopped"];
// 에픽 실행 기록이 이 프로젝트 것인지. 기록에 프로젝트가 없으면(옛 기록) 어느 프로젝트에서 봐도 내 것으로 친다.
function epicOwnedBy(st, projectId) {
  return !(st && st.project) || st.project === projectId;
}

function summarizeEpicRuns(entries) {
  const byEpic = new Map();
  for (const e of entries || []) {
    const st = (e && e.run) || {};
    const k = st.epic || (e && e.key);
    const prev = byEpic.get(k);
    if (!prev || (st.project && e.project === st.project && prev.project !== st.project)) byEpic.set(k, e);
  }
  const out = [];
  for (const e of byEpic.values()) {
    const st = (e && e.run) || {};
    if (!EPIC_RUN_VISIBLE.includes(st.status)) continue;
    const ws = Array.isArray(st.workers) && st.workers.length
      ? st.workers
      : (st.current && st.current.key ? [{ key: st.current.key, summary: st.current.summary, step: st.step, stepStartedAt: st.stepStartedAt, status: st.status === "running" ? "running" : "failed" }] : []);
    out.push({
      project: e.project, projectName: e.projectName || e.project,
      epic: st.epic || e.key, label: st.label || "", status: st.status, running: !!st.running, stopping: !!st.stopping,
      reason: st.reason || "", index: st.index || 0, total: st.total || 0, repos: st.repos || [],
      startedAt: st.startedAt || null, updatedAt: st.updatedAt || null,
      retry: st.retry ? { willRetry: !!st.retry.willRetry, at: st.retry.at || null, attempt: st.retry.attempt || 0, max: st.retry.max || 0 } : null,
      workers: ws.map((w) => ({ key: w.key, summary: w.summary || "", step: w.step || "", stepStartedAt: w.stepStartedAt || null, status: w.status || "running", reason: w.reason || "",
        wakeAt: w.wakeAt || null, parkKind: w.parkKind || "" })),
    });
  }
  const cmp = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
  return out.sort((a, b) => cmp(a.projectName, b.projectName) || cmp(a.epic, b.epic));
}
// 처리할 카드가 남았는데 전부 선행 대기면 그 사유, 아니면 "".
// 에픽 안의 선행은 순서상 먼저 끝나므로, 여기 걸리는 건 에픽 밖 선행이거나 순환 링크다.
function epicBlockedReason(tasks, cfg) {
  const stuck = (tasks || []).filter((t) => epicTaskStep(t, cfg) && pendingBlockers(t).length);
  if (!stuck.length || nextEpicTask(tasks, cfg)) return "";
  return "선행 대기: " + stuck.map((t) => `${t.key} ← ${pendingBlockers(t).map((b) => `${b.key}(${b.status})`).join(", ")}`).join(" · ");
}
// ----- 대기 후 자동 재처리(park) -----
// 실패가 아니라 '때가 되면 풀리는' 멈춤은 그 카드만 대기로 돌리고 에픽은 계속 간다.
//   WAIT_UNTIL: <ISO 8601 시각> — <이유>   정해진 시각(9시 뒤·도는 중인 CI 등)이 지나야 할 수 있음
//   NEEDS_HUMAN: <누가 무엇을>             사람만 할 수 있는 일 — 카드에 새 활동이 생기거나 주기적으로 다시 본다
// 2026-11-25~26 AML-298(9시 대기·CI 진행 중)·EKYB-1199(실측) 처럼 같은 실패를 반복하다 에픽 전체가 멈추던 일 대응.
const PARK_WAIT_MIN_MS = 5 * 60000;
const PARK_WAIT_MAX_MS = 24 * 3600000;
const PARK_WAIT_DEFAULT_MS = 30 * 60000;    // 시각을 못 읽으면
const PARK_HUMAN_RECHECK_MIN_DEFAULT = 60;  // 사람 작업 대기 카드를 다시 보는 주기(분)
const PARK_MAX_DEFAULT = 8;                 // 같은 카드를 대기에서 다시 띄우는 최대 횟수 — 넘으면 실패로(무한 재시도 방지)
const PARK_LINE_RE = /^[\s*`>-]*(WAIT_UNTIL|WAIT_FOR|NEEDS_HUMAN)\s*:\s*(.+?)[\s*`]*$/;
const PARK_WAIT_FOR_FALLBACK_MS = 30 * 60000;   // 선행 카드 완료를 못 알아챌 때(다른 에픽 카드 등) 다시 보는 시각
function clampParkHumanMin(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.max(n, 30), 1440) : PARK_HUMAN_RECHECK_MIN_DEFAULT;
}
function clampParkMax(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 50) : PARK_MAX_DEFAULT;
}
// 에이전트 출력의 마지막 대기 표시 → { kind: "wait"|"needs-human", until(ms), reason, wakeOnUpdate } | null
function parseParkMarker(text, nowMs, opts) {
  const o = opts || {};
  const now = nowMs == null ? Date.now() : nowMs;
  let last = null;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const m = raw.match(PARK_LINE_RE);
    if (m) last = { tag: m[1], body: m[2].trim() };
  }
  if (!last) return null;
  if (last.tag === "WAIT_FOR") {
    // 'WAIT_FOR: PHYS-618 — 이유' — 그 카드가 끝나면 러너가 바로 깨운다. 시각은 못 알아챌 때를 위한 안전장치.
    const w = last.body.match(/^([A-Z][A-Z0-9]*-\d+)\b\s*(?:[—–-]+\s*)?(.*)$/);
    if (w) return { kind: "wait", waitFor: w[1], until: now + PARK_WAIT_FOR_FALLBACK_MS, reason: clip(mdStrip(w[2] || `선행 카드 ${w[1]} 완료 대기`), 300), wakeOnUpdate: true };
    return { kind: "wait", until: now + PARK_WAIT_DEFAULT_MS, reason: clip(mdStrip(last.body), 300), wakeOnUpdate: false };
  }
  if (last.tag === "NEEDS_HUMAN") {
    return { kind: "needs-human", until: now + clampParkHumanMin(o.humanRecheckMin) * 60000, reason: clip(mdStrip(last.body), 300), wakeOnUpdate: true };
  }
  const m = last.body.match(/^(\S+)\s*(?:[—–-]+\s*)?(.*)$/);
  const at = Date.parse(m ? m[1] : "");
  const want = Number.isFinite(at) ? at : now + PARK_WAIT_DEFAULT_MS;
  const until = Math.min(Math.max(want, now + PARK_WAIT_MIN_MS), now + PARK_WAIT_MAX_MS);
  return { kind: "wait", until, reason: clip(mdStrip((m && m[2]) || last.body), 300), wakeOnUpdate: false };
}
// 같은 실행에서 후속 카드를 만들고 '사람 작업 대기' 로 멈춘 경우, 사람이 하라는 일이 대개 그 후속 카드다
// (수정 카드 병합 → 다시 시도). 후속 카드는 에픽이 이어서 처리하므로 사람을 기다리지 않고 그 카드 완료를 기다린다.
// 카드에 코멘트가 달려도 깨는 것은 그대로 둔다. 후속 카드가 여럿이면 첫 장만 기다리고, 깨어난 뒤 남은 것은 에이전트가 다시 판단한다.
function parkOnFollowups(park, createdKeys, nowMs) {
  const keys = (createdKeys || []).filter((k) => /^[A-Z][A-Z0-9]*-\d+$/.test(k));
  if (!park || park.kind !== "needs-human" || !keys.length) return park;
  const now = nowMs == null ? Date.now() : nowMs;
  return {
    kind: "wait", waitFor: keys[0], until: now + PARK_WAIT_FOR_FALLBACK_MS, wakeOnUpdate: true,
    reason: clip(`후속 카드 ${keys.join("·")} 완료 대기 — ${park.reason || ""}`, 300),
  };
}
// 대기 표시가 없어도, 선택지(DECISION) 없이 '담당자 결정 필요' 로만 끝난 실패는 사람 작업 대기로 본다 —
// 그대로 실패로 두면 자동 결정이 작동하지 못한 채 에픽 전체가 멈춘다. 선택지가 있으면 종전대로 결정 알림으로 간다.
const FAIL_LINE_RE = /^[\s*`>-]*(REWORK_FAILED|FAILED|PR_NOT_CREATED)\s*:\s*(.+?)[\s*`]*$/;
function parkFromOutput(text, nowMs, opts) {
  const marked = parseParkMarker(text, nowMs, opts);
  if (marked) return marked;
  if (parseDecision(text)) return null;
  let last = "";
  for (const raw of String(text || "").split(/\r?\n/)) { const m = raw.match(FAIL_LINE_RE); if (m) last = m[2]; }
  if (!last || !/(담당자|사람)[^.\n]{0,20}(결정|확인|판단)|결정(이)?\s*필요/.test(last)) return null;
  const now = nowMs == null ? Date.now() : nowMs;
  return { kind: "needs-human", until: now + clampParkHumanMin((opts || {}).humanRecheckMin) * 60000, reason: clip(mdStrip(last), 300), wakeOnUpdate: true };
}
// ----- 하루 한 번 요약: 사람이 봐야 할 것만 -----
// 대기·자동 재시도로 스스로 풀리는 것은 빼고, 멈춘 에픽·멈춘 카드·사람 작업 대기 카드만 모은다.
// runs: summarizeEpicRuns 결과 → { text, count, byProject: { <project>: text } }
function epicDigest(runs, opts) {
  const o = opts || {};
  const site = o.jiraSite ? (k) => `<https://${o.jiraSite}/browse/${k}|${k}>` : (k) => k;
  const cut = (t) => clip(mdStrip(t || "사유 없음"), 160);
  const byProject = {};
  let count = 0;
  for (const r of runs || []) {
    const lines = [];
    if (["paused", "stopped"].includes(r.status)) lines.push(`⏸ 에픽 ${site(r.epic)} ${r.status === "stopped" ? "중지됨" : "멈춤"} — ${cut(r.reason)}`);
    for (const w of r.workers || []) {
      if (w.status === "failed" && r.status === "running") lines.push(`⏸ ${site(w.key)} · ${w.step} 멈춤 — ${cut(w.reason)}`);
      if (w.status === "waiting" && w.parkKind === "needs-human") lines.push(`🙋 ${site(w.key)} 사람 작업 대기 — ${cut(w.reason)}`);
    }
    if (!lines.length) continue;
    count += lines.length;
    const head = `*${r.projectName || r.project}* · ${site(r.epic)}`;
    byProject[r.project] = [byProject[r.project], head, ...lines.map((l) => `• ${l}`)].filter(Boolean).join("\n");
  }
  const body = Object.values(byProject).join("\n\n");
  return { count, byProject, text: count ? `📋 오늘 사람이 봐야 할 자동화 항목 ${count}건\n\n${body}` : "" };
}
// ----- 에이전트 요청을 러너가 대신 처리 -----
// 헤드리스 에이전트는 Jira 카드 생성·CI 실행 취소가 권한 판정에서 자주 거절된다(2026-11-25~26 REWORK_FAILED 5건).
// 에이전트는 표시만 남기고, 러너가 정해진 API 로 처리한다 — 허용된 두 동작만 하므로 범위가 좁다.
//   FOLLOWUP_CARD: <제목> — <무엇을 할지 한 줄>   같은 에픽 아래 후속 카드
//   CANCEL_RUN: <owner/repo>#<실행 id>            이 에픽 대상 repo 의 Actions 실행 취소
const FOLLOWUP_MAX_PER_RUN = 3;
const FOLLOWUP_MAX_PER_CARD = 5;
function parseAgentRequests(text) {
  const followups = [];
  const cancels = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/^[\s*`>-]+/, "").replace(/[\s*`]+$/, "");
    let m = line.match(/^FOLLOWUP_CARD\s*:\s*(.+)$/);
    if (m) {
      const parts = m[1].split(/\s+[—–]\s+|\s+-\s+/);
      const title = clip(mdStrip(parts[0]), 200);
      const body = clip(mdStrip(parts.slice(1).join(" — ")), 1000);
      if (title && !followups.some((f) => f.title === title) && followups.length < FOLLOWUP_MAX_PER_RUN) followups.push({ title, body });
      continue;
    }
    m = line.match(/^CANCEL_RUN\s*:\s*([\w.-]+\/[\w.-]+)\s*[#\s]\s*(\d+)\b/);
    if (m && !cancels.some((c) => c.repo === m[1] && c.runId === m[2])) cancels.push({ repo: m[1], runId: m[2] });
  }
  return { followups, cancels };
}
// 에픽 슬롯 스케줄러 — 선행이 없는 카드를 capacity() 장까지 함께 돌린다. 부수효과는 전부 훅으로 받는다
// (러너는 Jira·gh·Slack 을 붙이고, 테스트는 가짜 카드로 순서·동시성·중단 규칙을 검증한다).
//   h.fetchChildren()        미완료 하위 태스크(순위순). 실패하면 throw
//   h.capacity()             지금 허용 동시 실행 수(>=1, 매 회 다시 읽음)
//   h.stopRequested()        중지 요청 여부
//   h.runTask(task, step)    카드 한 장을 끝까지 → { ok } | { ok:false, step, reason, lastError } | { stop:true, step }
//   h.startStep(task)        시작 단계(재개 지점 반영). h.preferKeys() 는 먼저 고를 카드 키
//   h.onStart(task, step, { active, total }) / h.onEnd(r, { active, doneCount }) / h.onFetchError(e, active)
//   h.onTasks(children, activeKeys, total)   목록·진행 상태 갱신
//   h.takeRetries()          멈춘 카드 다시 시도 요청 [{ key, skip }] (Slack·대시보드 → 러너, 읽으면 비움)
//   h.retryStep(task, step)  다시 시도 시작 단계 보정(재리뷰 표시 등). h.onRetry(req, { ok, step, why })
//   runTask 가 { ok:false, park:{ kind, until, wakeOnUpdate } } 를 돌려주면 실패가 아니라 대기: 그 카드만 빼 두고
//   다른 카드는 계속 띄운다. until 이 지나거나(wakeOnUpdate 면) 카드 updated 가 대기 뒤로 바뀌면 같은 단계부터 다시 띄운다.
//   h.onPark(r, { count }) / h.onWake(task, { why, step }). h.parkMax 회를 넘게 대기하면 그때는 실패로 둔다. h.now() 는 테스트용 시계
// 규칙: 실패가 하나라도 나오면 새 카드는 안 띄우고, 돌던 카드가 다 끝나면 paused. 병합 대기도 슬롯을 차지한다
// (runTask 가 병합까지 끝나야 돌아오므로). 다른 카드가 도는 동안 멈춘 카드는 takeRetries 로 그 카드만 다시
// 띄울 수 있다 — 실패 목록에서 빠지므로 남은 실패가 없으면 새 카드도 다시 시작한다.
// 반환 { outcome: "done"|"blocked"|"paused"|"stopped"|"fetch-failed", doneCount, failures, blocked, error }
async function runEpicSlots(h) {
  const active = new Map();
  const seen = new Map();   // key → 마지막으로 띄운 task(다시 시도할 때 같은 카드 정보로)
  const failures = [];
  const parked = new Map(); // key → { r, since, until, wakeOnUpdate }
  const parkCount = new Map();
  const now = () => (h.now ? h.now() : Date.now());
  const parkMax = clampParkMax(h.parkMax);
  // settled: 루프가 대기에 들어가기 전에 끝난 카드가 있었다는 표시 — 그 깨움을 잃으면 pollMs 0 에서 영영 멈춘다.
  let doneCount = 0, stopping = false, wake = null, settled = false;
  const pollMs = h.pollMs == null ? 60000 : h.pollMs;
  const settle = (r) => {
    active.delete(r.key);
    if (r.stop) stopping = true;
    else if (!r.ok && r.park && (parkCount.get(r.key) || 0) < parkMax) {
      const count = (parkCount.get(r.key) || 0) + 1;
      parkCount.set(r.key, count);
      parked.set(r.key, { r, since: now(), until: r.park.until, wakeOnUpdate: !!r.park.wakeOnUpdate, waitFor: r.park.waitFor || "" });
      if (h.onPark) h.onPark(r, { count, active: [...active.keys()] });
      if (wake) { const w = wake; wake = null; w(); } else settled = true;
      return;
    } else if (!r.ok) failures.push(r.park ? { ...r, reason: `${r.reason} (대기 후 재시도 ${parkMax}회를 넘김)`, park: undefined } : r);
    else { doneCount += 1; wakeWaiters(r.key); }
    if (h.onEnd) h.onEnd(r, { active: [...active.keys()], doneCount });
    if (wake) { const w = wake; wake = null; w(); } else settled = true;
  };
  // 선행 카드가 끝나면 그 카드를 기다리던 카드의 대기 시각을 지금으로 당긴다 — 실제로 띄우는 건 아래 루프가 동시 실행 수 안에서.
  const known = new Set();
  const wakeWaiters = (doneKey) => {
    for (const p of parked.values()) if (p.waitFor === doneKey && p.until > now()) { p.until = now(); p.depDone = true; }
  };
  const unpark = (key, why) => {
    const p = parked.get(key);
    parked.delete(key);
    const t = seen.get(key) || { key };
    const s = h.retryStep ? h.retryStep(t, p.r.step) : p.r.step;
    if (h.onWake) h.onWake(t, { why, step: s });
    launch(t, s);
  };
  const launch = (t, step) => {
    const key = t.key;
    seen.set(key, t);
    const p = Promise.resolve()
      .then(() => h.runTask(t, step))
      .catch((e) => ({ ok: false, step, reason: `오류: ${String((e && e.message) || e)}` }))
      .then((r) => settle({ ...(r || { ok: false, step, reason: "결과 없음" }), key }));
    active.set(key, p);
  };
  for (;;) {
    if (h.stopRequested && h.stopRequested()) stopping = true;
    // 대기에서 깨는 카드도 동시 실행 수 안에서만 띄운다 — 빈 자리가 없으면 다음 자리가 날 때 먼저 띄운다
    // (아래 새 카드 고르기보다 앞서므로 오래 기다린 카드가 자리를 먼저 얻는다).
    if (!stopping) {
      const capNow = Math.max(1, h.capacity ? h.capacity() : 1);
      const due = [...parked].filter(([, p]) => now() >= p.until).sort((a, b) => a[1].until - b[1].until);
      for (const [key, p] of due) { if (active.size >= capNow) break; unpark(key, p.depDone ? "dependency" : "time"); }
    }
    if (!stopping && (failures.length || parked.size) && h.takeRetries) {
      for (const req of h.takeRetries() || []) {
        if (parked.has(req.key) && !req.skip) { unpark(req.key, "request"); if (h.onRetry) h.onRetry(req, { ok: true, step: (seen.get(req.key) || {}).step }); continue; }
        const i = failures.findIndex((f) => f.key === req.key);
        if (i < 0) { if (h.onRetry) h.onRetry(req, { ok: false, why: "not-failed" }); continue; }
        const step = epicRetryStep(failures[i].step, req.skip);
        if (!step) { if (h.onRetry) h.onRetry(req, { ok: false, why: "last-step" }); continue; }
        failures.splice(i, 1);
        const t = seen.get(req.key) || { key: req.key };
        const s = h.retryStep ? h.retryStep(t, step) : step;
        if (h.onRetry) h.onRetry(req, { ok: true, step: s });
        launch(t, s);
      }
    }
    const cap = Math.max(1, h.capacity ? h.capacity() : 1);
    if (!stopping && !failures.length && active.size < cap) {
      let children = null;
      try { children = await h.fetchChildren(); }
      catch (e) {
        if (!active.size) return { outcome: "fetch-failed", doneCount, failures, error: e };
        if (h.onFetchError) h.onFetchError(e, [...active.keys()]);
      }
      if (children) {
        // 이 에픽에서 본 적 있는 선행 카드가 목록에서 빠졌으면(밖에서 병합 등) 끝난 것으로 본다.
        // 처음부터 없던 카드(다른 에픽)는 알 수 없으니 안전장치 시각에 맡긴다.
        for (const c of children) known.add(c.key);
        for (const p of parked.values()) if (p.waitFor && known.has(p.waitFor) && !children.some((c) => c.key === p.waitFor)) wakeWaiters(p.waitFor);
        // 사람 작업 대기 카드: 카드에 대기 뒤 새 활동이 있으면 다시 띄운다. 목록에서 빠졌으면(사람이 완료) 대기를 푼다.
        for (const [key, p] of [...parked]) {
          const c = children.find((x) => x.key === key);
          if (!c) { parked.delete(key); doneCount += 1; if (h.onEnd) h.onEnd({ ok: true, key, note: "대기 중 완료됨" }, { active: [...active.keys()], doneCount }); continue; }
          const up = Date.parse(c.updated || "");
          if (p.wakeOnUpdate && Number.isFinite(up) && up > p.since && active.size < cap) unpark(key, "card-updated");
        }
        const total = doneCount + children.length;
        const picks = pickEpicTasks(children, h.cfg, Math.max(0, cap - active.size), [...active.keys(), ...parked.keys()], h.preferKeys ? h.preferKeys() : []);
        for (const t of picks) {
          const step = h.startStep ? h.startStep(t) : t.step;
          if (h.onStart) h.onStart(t, step, { active: [...active.keys()], total, cap });
          launch(t, step);
        }
        if (h.onTasks) h.onTasks(children, [...active.keys()], total);
        if (!active.size && !parked.size) {
          const blocked = epicBlockedReason(children, h.cfg);
          return blocked ? { outcome: "blocked", doneCount, failures, blocked } : { outcome: "done", doneCount, failures };
        }
      }
    }
    if (!active.size) {
      if (stopping) return { outcome: "stopped", doneCount, failures, parked: [...parked.keys()] };
      if (failures.length) return { outcome: "paused", doneCount, failures, parked: [...parked.keys()] };
      if (parked.size) {   // 대기 카드만 남음 — 가장 이른 시각까지(또는 폴링 주기마다 카드 활동 확인) 잔다
        const soonest = Math.min(...[...parked.values()].map((p) => p.until)) - now();
        const ms = Math.max(1, Math.min(soonest, pollMs > 0 ? pollMs : 20));
        if (settled) { settled = false; continue; }
        await new Promise((r) => { wake = r; setTimeout(() => { if (wake === r) { wake = null; r(); } }, ms); });
      }
      continue;
    }
    if (settled) { settled = false; continue; }
    await new Promise((r) => { wake = r; if (pollMs > 0) setTimeout(() => { if (wake === r) { wake = null; r(); } }, pollMs); });
  }
}
// 다른 카드가 기다리는 선행 카드가 병합 대기 중이면 나머지 카드의 자동 병합을 잠시 미룬다 — 먼저 들어가면
// base 가 움직여 선행 카드가 또 충돌하고, 기다리는 카드도 계속 밀린다(PHYS-618 · PHYS-640).
// waitFor: Map(대기 카드 → 선행 카드) · awaiting: 지금 병합 대기 단계인 카드 키들. 미룰 선행 카드 키 | null
const MERGE_HOLD_MAX_MIN = 90;
function mergeHoldFor(key, waitFor, awaiting) {
  const deps = new Set([...(waitFor || new Map()).values()].filter(Boolean));
  if (!deps.size || deps.has(key)) return null;
  for (const k of awaiting || []) if (k !== key && deps.has(k)) return k;
  return null;
}
// 이번 단계 다음 단계(마지막이면 null)
function nextEpicStep(step) {
  const i = EPIC_STEPS.indexOf(step);
  return (i < 0 || i >= EPIC_STEPS.length - 1) ? null : EPIC_STEPS[i + 1];
}
// 멈춘 카드 한 장을 다시 띄울 단계 — 그 단계부터, 또는 건너뛰면 다음 단계부터(마지막 단계면 null).
function epicRetryStep(step, skip) {
  if (!EPIC_STEPS.includes(step)) return null;
  return skip ? nextEpicStep(step) : step;
}

// ----- 카드 중단 알림: 원인 요약 + 사람이 고를 선택지 -----
// 단계 실패 사유('리뷰 승인이 남았습니다' 등)는 증상일 뿐이라, 에이전트 출력에서 진짜 원인을 뽑아 붙인다.
// 에이전트가 사람의 결정을 요구하며 멈추면 아래 형식으로 선택지를 낸다(run-jira-agent.sh 종료 규칙):
//   DECISION: <질문 한 줄>
//   DECISION_OPTION a: <선택지 한 줄>
const DECISION_MARK = "DECISION";
const DECISION_MAX_OPTIONS = 4;
const mdStrip = (s) => String(s || "").replace(/\*\*/g, "").replace(/`/g, "").replace(/\s+/g, " ").trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// 마지막 DECISION 묶음 → { question, options: [{ id, label }] } | null (선택지 2개 미만이면 null)
function parseDecision(text) {
  const lines = String(text || "").split(/\r?\n/);
  let cur = null, last = null;
  for (const raw of lines) {
    const line = raw.replace(/^[\s*`>-]+/, "");
    let m = line.match(/^DECISION:\s*(.+)$/);
    if (m) { cur = { question: clip(mdStrip(m[1]), 300), options: [] }; last = cur; continue; }
    m = line.match(/^DECISION_DEFAULT:?\s*([a-z0-9]{1,8})\b\s*[—–:\-]*\s*(.*)$/i);
    if (m && cur) { cur.recommendedRaw = { id: m[1].toLowerCase(), why: clip(mdStrip(m[2]), 300) }; continue; }
    m = line.match(/^DECISION_OPTION\s+([a-z0-9]{1,8})\s*[:：]\s*(.+)$/i);
    if (m && cur && cur.options.length < DECISION_MAX_OPTIONS && !cur.options.some((o) => o.id === m[1].toLowerCase())) {
      cur.options.push({ id: m[1].toLowerCase(), label: clip(mdStrip(m[2]), 200) });
    }
  }
  if (!last || last.options.length < 2) return null;
  // 권장안은 선택지에 있는 id 일 때만 — 없는 id 로 자동 결정하면 아무 선택지도 아닌 결정이 남는다.
  const rec = last.recommendedRaw && last.options.some((o) => o.id === last.recommendedRaw.id) ? last.recommendedRaw : null;
  return { question: last.question, options: last.options, recommended: rec };
}
// 에이전트 출력들(최근 것부터 아무 순서) → { lines: [원인 요약 줄], decision }
// 뽑는 것: REWORK_FAILED 사유, '다음에 할 일', '반영하지 못한 이유'·'남은 문제' 아래 항목.
const CAUSE_HEADS = /^(반영하지 못한 이유|남은 문제[^*]*|멈춘 이유|막힌 이유|중단 이유)$/;
function failureDigest(texts, max) {
  const limit = max || 5;
  const lines = [];
  const add = (s) => { const t = clip(mdStrip(s), 220); if (t && !lines.includes(t) && lines.length < limit) lines.push(t); };
  let decision = null;
  for (const text of texts || []) {
    const src = String(text || "");
    if (!src.trim()) continue;
    decision = decision || parseDecision(src);
    const rows = src.split(/\r?\n/);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      let m = row.match(/^[\s*`]*REWORK_FAILED:\s*(.+)$/);
      if (m) { add(`리뷰 반영 실패: ${m[1]}`); continue; }
      m = row.match(/\*\*다음에 할 일:?\*\*:?\s*(.+)$/);
      if (m) { add(`다음에 할 일: ${m[1]}`); continue; }
      // 원인 제목 아래 목록 항목(최대 3개). 제목 줄에 문장이 이어 붙은 꼴('**멈춘 이유:** …')도 받는다.
      const bullets = () => {
        for (let j = i + 1, n = 0; j < rows.length && n < 3; j++) {
          const b = rows[j].match(/^\s*[-*]\s+(.+)$/);
          if (!b) { if (rows[j].trim()) break; continue; }
          add(b[1]); n += 1;
        }
      };
      m = row.match(/\*\*(멈춘 이유|막힌 이유|중단 이유):?\*\*:?\s*(.+)$/);
      if (m) { add(`${m[1]}: ${m[2]}`); bullets(); continue; }
      const head = mdStrip(row).replace(/[:：]$/, "");
      if (/^\*\*.+\*\*:?$/.test(row.trim()) && CAUSE_HEADS.test(head)) bullets();
    }
  }
  return { lines, decision };
}
// 결정 대기 자동 결정 — 담당자가 정한 시간 안에 고르지 않으면 권장안(DECISION_DEFAULT)으로 정한다.
const EPIC_DECIDE_MIN_DEFAULT = 60;
const EPIC_DECIDE_MIN_LIMIT = 1440;
function clampDecideMin(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) return EPIC_DECIDE_MIN_DEFAULT;
  return Math.min(Math.max(n, 5), EPIC_DECIDE_MIN_LIMIT);
}
// → { due, at(ms), reason }. reason: off | no-recommendation | already | waiting | due
function autoDecisionDue(d, opts, nowMs) {
  if (!opts || !opts.autoDecide) return { due: false, reason: "off" };
  if (!d || !d.recommended || !d.recommended.id) return { due: false, reason: "no-recommendation" };
  if (d.autoTriedAt) return { due: false, reason: "already" };
  const start = Date.parse(d.at || "");
  if (!Number.isFinite(start)) return { due: false, reason: "no-recommendation" };
  const at = start + clampDecideMin(opts.autoDecideAfterMin) * 60000;
  return (nowMs == null ? Date.now() : nowMs) >= at ? { due: true, at, reason: "due" } : { due: false, at, reason: "waiting" };
}
// [선택] 버튼으로 고른 결정 → PR·Jira 코멘트 본문. 리뷰어·에이전트가 같은 글을 읽고 이어서 판단한다.
function decisionComment(d, opt, auto) {
  const head = auto
    ? [`[결정 (${opt.id}) · 자동] ${opt.label}`, "",
       `${auto.afterMin}분 동안 담당자 결정이 없어, 서비스 안정성을 최우선으로 한 에이전트 권장안으로 자동 결정했습니다.`,
       ...(d.recommended && d.recommended.why ? [`권장 이유: ${d.recommended.why}`] : []), ""]
    : [`[결정 (${opt.id})] ${opt.label}`, ""];
  return [
    ...head,
    `질문: ${d.question}`,
    "",
    ...(d.options || []).map((o) => `- ${o.id}) ${o.label}${o.id === opt.id ? " ← 선택" : ""}`),
    "",
    auto ? "다른 선택이 필요하면 담당자가 이 코멘트 아래에 새 결정을 남겨 주세요. 이 결정을 기준으로 반영·재리뷰해 주세요."
      : "담당자가 Slack 에서 고른 결정입니다. 이 결정을 기준으로 반영·재리뷰해 주세요.",
    "선택지에 사람이 할 일(후속 카드 만들기·범위 줄이기 등)이 들어 있으면 담당자가 따로 처리합니다.",
  ].join("\n");
}
// build 가 '이미 base 에 반영돼 바꿀 코드가 없다'(ALREADY_IMPLEMENTED 마커)로 끝났을 때 남기는 Jira 코멘트.
// 카드를 자동 완료하므로 근거(커밋·테스트)를 남겨 사람이 나중에 판단을 되짚을 수 있게 한다.
const ALREADY_DONE_MARK = "ALREADY_IMPLEMENTED";
function alreadyDoneComment(evidence, doneStatus) {
  const ev = String(evidence || "").trim() || "(근거 미기재)";
  return [
    `[자동화] 요구된 변경이 이미 base 브랜치에 반영돼 있어 PR 없이 '${doneStatus}' 로 완료 처리했습니다.`,
    `근거: ${ev}`,
    "판단이 틀렸다면 상태를 되돌리고 담당 코멘트로 남은 작업을 적어 주세요.",
  ].join("\n");
}
// 중지 6초 뒤 강제 정리에서 에픽 락을 지워도 되는가. 그 사이 [이어서 진행]으로 뜬 새 러너가 락을 잡았으면
// 지우면 안 된다 — 지우면 살아 있는 러너가 '중단됨'으로 보이고, 재개를 누를 때마다 복제 러너가 뜬다(EKYB-951).
function stopLockClearable(lockPid, stoppedPid, isAlive) {
  if (!lockPid || lockPid === stoppedPid) return true;
  return !isAlive(lockPid);
}
// approve 단계에서 리뷰 루프를 다시 태울 PR. [이어서 진행]으로 approve 에 들어온 카드만 대상이다 —
// 그 단계는 승인 마커만 보므로, 그대로 두면 미승인 PR 은 반영 없이 즉시 다시 멈춘다.
// 평소 흐름(build·ci 직후)은 이미 리뷰 루프를 거쳤으니 다시 돌리지 않는다.
// 재개 지점이 ci 여도 같다 — 사람이 CI 를 고치려 커밋을 올린 뒤 ci 에서 재개하면(AML-12) 그 뒤 approve 는
// 리뷰 없이 바로 멈춘다. 이미 승인된 PR 은 approveReviewTargets 가 거르므로 다시 리뷰하지 않는다.
const REVIEW_ON_RESUME_STEPS = ["ci", "approve"];
function reviewOnResume(step) { return REVIEW_ON_RESUME_STEPS.includes(step); }
function approveReviewTargets(prs, resumed) {
  if (!resumed) return [];
  return (prs || []).filter((p) => p && !p.approved);
}
// 제안 답변 → Jira 답변 코멘트 본문. 자동 채택임을 명시해 사람이 나중에 구분할 수 있게 한다.
function buildAdoptedAnswerBody(suggested, epicKey, label) {
  if (!suggested || !suggested.items || !suggested.items.length) return "";
  const head = `[${label || EPIC_LABEL_FALLBACK} 연속 개발${epicKey ? ` · ${epicKey}` : ""}] plan 이 제시한 제안 답변을 그대로 채택합니다.`;
  const lines = suggested.items.map((it, i) => {
    const n = it.n || i + 1;
    return it.question ? `${n}. ${it.question}\n→ ${it.suggestion}` : `${n}. ${it.suggestion}`;
  });
  return `${head}\n\n${lines.join("\n\n")}`;
}

// PR 이 정말 이 카드의 것인지 판정.
// `gh pr list --search <KEY>` 는 PR 본문까지 전문 검색하므로, 본문에 다른 카드 키를 언급한 PR
// (예: "후속: EKYB-820")이 그 카드의 PR 로도 잡힌다. 자동화는 브랜치를 `feat/<KEY>-…`,
// 제목을 `… (<KEY>)` 로 만들므로 둘 중 하나에 키가 있으면 그 카드의 PR 로 본다.
function prBelongsToCard(pr, key) {
  if (!pr || !key) return false;
  const k = String(key).toUpperCase();
  const has = (v) => String(v || "").toUpperCase().includes(k);
  return has(pr.branch) || has(pr.title);
}

// ===== CI(체크) 상태 판정 =====
// gh 의 statusCheckRollup 은 두 종류가 섞여 온다:
//   CheckRun      { name, status: QUEUED|IN_PROGRESS|COMPLETED, conclusion: SUCCESS|FAILURE|SKIPPED|… }
//   StatusContext { context, state: SUCCESS|PENDING|FAILURE|ERROR }
// 병합 게이트(shouldAutoMerge)와 CI 수정 루프가 '같은 기준'으로 판정하도록 여기 한 곳에 둔다.
const CI_FAIL_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "CANCELLED"]);
const CI_FAIL_STATES = new Set(["FAILURE", "ERROR"]);
// 체크 1건의 상태 → "pass" | "fail" | "pending"
// CANCELLED 를 실패로 본다: 새 푸시에 밀려 취소된 경우든 진짜 취소든, 초록이 아닌 채로 병합되면 안 된다.
// (재실행으로 풀릴 종류인지는 CI 수정 루프가 로그를 보고 판단한다)
function ciCheckState(c) {
  if (!c) return "pass";
  if (c.__typename === "StatusContext" || (!c.status && c.state)) {
    const s = String(c.state || "").toUpperCase();
    if (CI_FAIL_STATES.has(s)) return "fail";
    return (s === "PENDING" || s === "EXPECTED") ? "pending" : "pass";
  }
  if (String(c.status || "").toUpperCase() !== "COMPLETED") return "pending";
  return CI_FAIL_CONCLUSIONS.has(String(c.conclusion || "").toUpperCase()) ? "fail" : "pass";
}
// rollup 에는 같은 커밋의 '모든 실행'이 섞여 온다. concurrency cancel-in-progress 로 밀려 취소된
// 옛 실행의 CANCELLED 가 뒤 실행의 통과와 함께 남으므로, 같은 체크는 가장 최근 것만 본다.
// 시작 시각이 없으면(대기 중) 가장 최근으로 친다.
function checkTime(c) {
  const t = Date.parse(c.startedAt || c.completedAt || "");
  return Number.isFinite(t) && t > 0 ? t : Infinity;
}
// 체크 이름만으로 고르면 부족하다: needs 로 묶인 잡(e2e·runtime 등)은 앞 잡이 끝나야 새 실행에 항목이 생겨,
// 그 사이엔 옛 실행의 CANCELLED 만 남아 '가장 최근'으로 뽑힌다(aml-lite PR #35). 그래서 같은 워크플로에
// 더 새 실행(run id 가 큰 것)이 있으면 옛 실행의 취소는 이름이 겹치든 말든 버린다.
// 옛 실행의 FAILURE 는 남긴다 — 새 실행에 그 잡이 없을 수도 있어, 진짜 실패를 숨기면 안 된다.
function supersededCancels(list) {
  const newest = new Map();
  for (const c of list) {
    const id = Number(runIdFromCheckUrl(c.detailsUrl));
    if (!id) continue;
    const wf = c.workflowName || "";
    if (!(newest.get(wf) >= id)) newest.set(wf, id);
  }
  return (c) => {
    if (String(c.conclusion || "").toUpperCase() !== "CANCELLED") return false;
    const id = Number(runIdFromCheckUrl(c.detailsUrl));
    return !!id && id < (newest.get(c.workflowName || "") || 0);
  };
}
function latestChecks(rollup) {
  const list = (Array.isArray(rollup) ? rollup : []).filter(Boolean);
  const superseded = supersededCancels(list);
  const byKey = new Map();
  for (const c of list) {
    if (superseded(c)) continue;
    const key = (c.__typename === "StatusContext" || (!c.status && c.state))
      ? `ctx:${c.context || ""}`
      : `run:${c.workflowName || ""}/${c.name || ""}`;
    const prev = byKey.get(key);
    if (!prev || checkTime(c) >= checkTime(prev)) byKey.set(key, c);
  }
  return [...byKey.values()];
}
// PR 1건의 CI 상태 → "pass" | "fail" | "pending" | "none"(체크 자체가 없음)
// 하나라도 실패면 실패, 실패는 없고 도는 게 있으면 대기.
function ciStateOf(rollup) {
  const list = latestChecks(rollup);
  if (!list.length) return "none";
  let pending = false;
  for (const c of list) {
    const s = ciCheckState(c);
    if (s === "fail") return "fail";
    if (s === "pending") pending = true;
  }
  return pending ? "pending" : "pass";
}
// 실패한 체크만 추림 — 알림 문구와 CI_FIX 프롬프트에 '무엇이 왜 깨졌는지' 넣기 위한 것.
function failedChecks(rollup) {
  return latestChecks(rollup)
    .filter((c) => ciCheckState(c) === "fail")
    .map((c) => ({
      name: c.name || c.context || "(이름없음)",
      conclusion: String(c.conclusion || c.state || "").toUpperCase(),
      url: c.detailsUrl || c.targetUrl || "",
    }));
}
// ----- 원래부터 깨진 CI 판정(baseline) -----
// PR 이 고치지 않은(고칠 범위가 아닌) 검사가 base·다른 PR 에서도 실패 중이면 그 PR 탓이 아니다 — 막지 않는다.
// 2026-11-26 ekyb-web-test-automation 옛 Full E2E(10월부터 실패)·physical-ai 취소된 작업 때문에
// 'CI 수정 5회 반복 → 중단' 을 되풀이하던 일 대응.
// 체크 상세 URL 의 Actions 실행 id(…/actions/runs/<id>/job/<id>). 없으면 "".
function runIdOfCheckUrl(url) {
  const m = String(url || "").match(/\/actions\/runs\/(\d+)/);
  return m ? m[1] : "";
}
// CI 실패의 지문 — 같은 커밋 · 같은 실패 작업(체크 URL 의 job id)이면 같다. 재실행이 걸리면 job id 가 바뀌고,
// 수정 커밋이 올라가면 sha 가 바뀐다. 한 회차가 끝났는데 지문이 그대로면 아무것도 바뀌지 않은 것이다.
function ciFailSig(c) {
  if (!c || c.state !== "fail") return "";
  return `${c.sha || ""}|${(c.failed || []).map((f) => String(f.url || f.name || "")).sort().join(",")}`;
}
// history: 최근 완료 실행(최신 먼저) [{ branch, jobs: { <작업 이름>: <conclusion> } }]. 이 PR 브랜치 것은 빼고 넘긴다.
// 이름별로 그 작업이 있는 실행을 브랜치마다 최신 하나만 본다.
//   base 브랜치의 최신 결과가 실패면 원래부터 깨진 것
//   base 결과가 없으면 서로 다른 브랜치 최신 2곳이 모두 실패일 때 원래부터 깨진 것(한 곳만으로는 그 PR 탓일 수 있다)
// → 원래부터 깨진 작업 이름 배열
function preexistingFailures(failedNames, history, baseBranch) {
  // 취소는 판정에 쓰지 않는다 — 새 커밋이 오면 지난 실행을 취소하는 동시 실행 규칙 때문에 흔하고, 결과를 말해 주지 않는다.
  const bad = (c) => /^(failure|timed_out|startup_failure)$/i.test(String(c || ""));
  const usable = (c) => !/^(cancelled|skipped|neutral|stale)$/i.test(String(c || ""));
  const out = [];
  for (const name of failedNames || []) {
    const seenBranch = new Set();
    const latest = [];
    for (const h of history || []) {
      if (!h || !h.jobs || !(name in h.jobs) || !usable(h.jobs[name]) || seenBranch.has(h.branch)) continue;
      seenBranch.add(h.branch);
      latest.push({ branch: h.branch, conclusion: h.jobs[name] });
    }
    const base = latest.find((x) => x.branch === baseBranch);
    if (base ? bad(base.conclusion) : (latest.length >= 2 && latest.slice(0, 2).every((x) => bad(x.conclusion)))) out.push(name);
  }
  return out;
}
// 실패 판정에 baseline 을 반영 → { state, preexisting: [이름] }. 실패한 검사가 전부 원래부터 깨진 것일 때만 pass 로 본다.
function ciWithBaseline(state, failed, preexisting) {
  if (state !== "fail") return { state, preexisting: [] };
  const names = (failed || []).map((f) => f.name);
  const pre = new Set(preexisting || []);
  if (names.length && names.every((n) => pre.has(n))) return { state: "pass", preexisting: names };
  return { state, preexisting: names.filter((n) => pre.has(n)) };
}
// 체크가 하나도 없어도 head 에 대기·진행 중인 Actions 실행이 있으면 CI 는 아직 도는 중이다.
// 러너 대기열이 밀리면 체크 등록이 수 분씩 늦어, 그 사이의 'none' 을 'CI 없는 repo' 로 읽으면 실패를 놓친다.
// runs: GET /repos/{o}/{r}/actions/runs?head_sha= 의 workflow_runs([{status}]). 조회 실패면 null → 판정 유지.
function ciStateWithRuns(state, runs) {
  if (state !== "none" || !Array.isArray(runs)) return state;
  return runs.some((r) => r && String(r.status || "").toLowerCase() !== "completed") ? "pending" : "none";
}
// 체크 상세 URL 에서 Actions 실행 id 를 뽑는다(…/actions/runs/<id>/job/<jid>) — 'gh run view <id> --log-failed' 용.
function runIdFromCheckUrl(url) {
  const m = /\/actions\/runs\/(\d+)/.exec(String(url || ""));
  return m ? m[1] : "";
}

// ===== 에픽 CI 수정 루프 =====
// CI 가 깨진 PR 을 '원인 파악 → 수정/재실행 → 재검증' 으로 초록이 될 때까지 반복한다.
// 리뷰 승인 루프와 같은 기본값(5회)을 쓴다 — 두 루프의 성격(엔진 1회 실행 × N회차)이 같다.
const CI_LOOP_MAX_DEFAULT = 5;
const CI_LOOP_MAX_LIMIT = 20;
function clampCiLoopMax(v, cfg) {
  const raw = (v === undefined || v === null || v === "") ? (cfg && cfg.ciLoopMax) : v;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return CI_LOOP_MAX_DEFAULT;
  return Math.min(n, CI_LOOP_MAX_LIMIT);
}

// ===== 에픽 자동 병합 옵션 =====
// 리뷰 승인까지 끝난 PR 을 사람이 오래 병합하지 않으면 대기 시간 뒤에 자동 병합한다.
// 기본 60분, 1분~24시간(1440분) 범위.
const EPIC_AUTO_MERGE_MIN_DEFAULT = 60;
const EPIC_AUTO_MERGE_MIN_LIMIT = 1440;
function clampAutoMergeMin(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) return EPIC_AUTO_MERGE_MIN_DEFAULT;
  return Math.min(n, EPIC_AUTO_MERGE_MIN_LIMIT);
}
// 자동 병합 판정 — 켜져 있고, 대기 시간을 넘겼고, 열린 PR 이 '모두 리뷰 승인 + CI 초록' 일 때만.
// 미승인 PR 이 하나라도 있으면 시간이 지나도 병합하지 않는다(승인 게이트를 우회하지 않기 위해).
//
// CI 게이트: ci 단계에서 초록을 확인하고 왔더라도, 병합 대기 중에 base 가 움직여 다시 깨질 수 있다.
// 그 회귀를 여기서 한 번 더 막는다. 판정 불능("unknown" — gh 조회 실패)도 막는다: 모르면 병합하지
// 않는 쪽이 안전하고, 다음 폴링에서 다시 판정하므로 스스로 풀린다.
// "none"(체크 자체가 없는 repo)과 undefined(CI 필드를 안 채우는 옛 호출부)는 통과시킨다.
const CI_BLOCKING = { fail: "ci-failed", pending: "ci-pending", unknown: "ci-unknown" };

// '병합만 남은' 상태인지 — 열린 PR 이 있고, 충돌·CI 가 막지 않으며, 전부 리뷰 승인됨.
// 대기 시간은 보지 않는다(자동 병합 시점 판정은 shouldAutoMerge 몫).
function mergeReadyState(openPRs) {
  const prs = openPRs || [];
  if (!prs.length) return "no-open-pr";
  // base 충돌 PR 은 병합 자체가 불가능하다 — 시도하면 실패하고 에픽이 멈춘다. 먼저 걸러 '충돌 해소' 로 보낸다.
  if (prs.some(isConflicting)) return "conflicting";
  const blocked = prs.map((p) => CI_BLOCKING[p.ci]).find(Boolean);
  if (blocked) return blocked;
  if (!prs.every((p) => p.approved)) return "not-approved";
  return "ready";
}
const isMergeReady = (openPRs) => mergeReadyState(openPRs) === "ready";
// 병합 대기에 들어설 때의 첫 알림 종류. [병합] 버튼은 '병합만 남음' 알림 하나에만 붙인다 —
// 진입 알림에도 붙이면 승인·CI 가 이미 끝난 카드는 몇 초 차이로 버튼 달린 알림이 두 번 나간다.
//   skip-ready    : 곧바로 '병합만 남음' 알림이 나간다(진입 안내는 거기에 합친다)
//   skip-conflict : 충돌 알림이 진입 안내를 겸한다
//   waiting       : 버튼 없는 ⏳ 안내만(조회 실패도 여기 — 모르면 버튼을 주지 않는다)
function awaitMergeEntryNotice(openPRs, prsErr) {
  if (prsErr) return "waiting";
  const s = mergeReadyState(openPRs);
  if (s === "ready") return "skip-ready";
  if (s === "conflicting") return "skip-conflict";
  return "waiting";
}
// 병합 대기 중 CI 수정을 돌릴 PR — CI 가 깨진 PR 만. 충돌 PR 은 rebase 해소가 먼저다(해소 뒤 CI 가 다시 돈다).
function ciFixTargets(openPRs) {
  return (openPRs || []).filter((p) => p.ci === "fail" && !isConflicting(p));
}

function shouldAutoMerge(opts, waitStartedAt, openPRs, now) {
  if (!opts || !opts.autoMerge) return { merge: false, reason: "off" };
  const prs = openPRs || [];
  const state = mergeReadyState(prs);
  if (state !== "ready") return { merge: false, reason: state };
  const start = Date.parse(waitStartedAt || "");
  if (!Number.isFinite(start)) return { merge: false, reason: "no-start" };
  const dueMs = start + clampAutoMergeMin(opts.autoMergeAfterMin) * 60000;
  const t = (now instanceof Date ? now.getTime() : Number(now)) || Date.now();
  return t >= dueMs ? { merge: true, reason: "due", dueMs } : { merge: false, reason: "waiting", dueMs };
}

// ===== 에픽 자동 충돌 해소 =====
// base 가 움직여 충돌난 PR 은 사람이 볼 때까지 병합도 리뷰도 진행되지 않는다. 지정한 시간이 지나면
// 러너가 'rebase 해소 → 재푸시 → (승인 무효화) 재리뷰' 를 대신 태워 흐름을 다시 굴린다.
// 기본 15분, 1분~24시간(1440분) 범위. 기본은 꺼짐(force-push 를 동반하므로 명시적으로 켜야 한다).
const EPIC_CONFLICT_MIN_DEFAULT = 15;
const EPIC_CONFLICT_MIN_LIMIT = 1440;
function clampConflictMin(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) return EPIC_CONFLICT_MIN_DEFAULT;
  return Math.min(n, EPIC_CONFLICT_MIN_LIMIT);
}
// gh 의 mergeable 은 MERGEABLE | CONFLICTING | UNKNOWN. UNKNOWN(계산 중)은 충돌로 보지 않는다 —
// 모르는 상태에서 force-push 를 동반하는 rebase 를 걸면 안 된다(다음 폴링에서 다시 본다).
const isConflicting = (p) => String((p && p.mergeable) || "").toUpperCase() === "CONFLICTING";
// 승인 마커 무효화 본문 — 남의 코멘트를 지우지 않고 봇이 쓴 자기 코멘트의 마커만 바꿔 무력화한다.
// (CI 수정·충돌 해소가 같은 방식을 쓰되, 무효 사유는 마커로 구분한다)
const REVIEW_SUPERSEDED_CI = "CLAUDE-REVIEW-SUPERSEDED-BY-CI-FIX";
const REVIEW_SUPERSEDED_CONFLICT = "CLAUDE-REVIEW-SUPERSEDED-BY-CONFLICT-FIX";
const REVIEW_SUPERSEDED_STALE = "CLAUDE-REVIEW-SUPERSEDED-BY-NEW-COMMIT";
// 승인 마커가 지금 PR head 에 대한 것인지. 마커만 있으면 승인으로 보던 판정은, 승인 뒤 커밋이 올라오고
// 무효화가 빠지면(중단·재개로 '재리뷰 필요' 표시가 사라지는 등) 리뷰 안 된 코드를 승인된 것으로 읽었다.
//   마커에 SHA(<!-- CLAUDE-REVIEW-APPROVED:<sha> -->)가 있으면 head 와 같아야 유효.
//   SHA 가 없는 옛 마커는 코멘트 시각이 head 커밋 시각 이후여야 유효(커밋 시각을 모르면 유효로 둔다).
// comments: [{id, body, createdAt}], head: {sha, committedAt}
// → { approved, staleIds: 승인 마커가 있지만 head 에 대한 것이 아닌 코멘트 id }
const APPROVED_SHA_RE = new RegExp(`${REVIEW_APPROVED_MARKER}:([0-9a-f]{7,40})`, "gi");
function shaMatches(a, b) {
  const x = String(a || "").toLowerCase(), y = String(b || "").toLowerCase();
  if (x.length < 7 || y.length < 7) return false;
  return x.startsWith(y) || y.startsWith(x);
}
function approvalOf(comments, head) {
  const h = head || {};
  const headMs = Date.parse(h.committedAt || "");
  let approved = false;
  const staleIds = [];
  for (const c of comments || []) {
    const body = String((c && c.body) || "");
    if (!body.includes(REVIEW_APPROVED_MARKER)) continue;
    const shas = [...body.matchAll(APPROVED_SHA_RE)].map((m) => m[1]);
    let valid;
    if (shas.length) valid = !h.sha || shas.some((x) => shaMatches(x, h.sha));
    else {
      const at = Date.parse((c && c.createdAt) || "");
      valid = !Number.isFinite(headMs) || !Number.isFinite(at) || at >= headMs;
    }
    if (valid) approved = true;
    else if (c && c.id != null) staleIds.push(c.id);
  }
  return { approved, staleIds: approved ? [] : staleIds };
}
// 승인 마커 중 SHA 가 없는 것이 있어 head 커밋 시각이 있어야 판정할 수 있는지
const approvalNeedsCommitTime = (comments) => (comments || []).some((c) => {
  const b = String((c && c.body) || "");
  return b.includes(REVIEW_APPROVED_MARKER) && !new RegExp(`${REVIEW_APPROVED_MARKER}:[0-9a-f]{7,40}`, "i").test(b);
});
// gh 호출이 GitHub 일시 장애로 실패했는지(다시 보내면 풀릴 수 있는 것만). 권한·없는 대상·검증 실패는 아님.
function isTransientGhError(msg) {
  return /unexpected end of JSON input|Something went wrong|HTTP 5\d\d|\b50[234]\b|Bad Gateway|Service Unavailable|Gateway Time-?out|timed? ?out|ETIMEDOUT|ECONNRESET|connection reset|unexpected EOF|TLS handshake/i.test(String(msg || ""));
}
function supersededBody(body, marker, why, when) {
  return `${String(body || "").split(REVIEW_APPROVED_MARKER).join(marker)}\n\n> ⚠️ ${why} 이 승인은 무효화됐습니다(${when}). 재리뷰가 진행됩니다.\n`;
}
const conflictingPRs = (openPRs) => (openPRs || []).filter(isConflicting);
// mergeStateStatus BEHIND — 충돌은 없지만 base 가 앞서 있다. 'base 최신 필수' 보호 규칙이 켜진 저장소는
// 이 상태로 병합을 거부한다. 같은 에픽의 형제 PR 이 먼저 병합되면 흔히 생긴다.
const isBehind = (p) => String((p && p.mergeState) || "").toUpperCase() === "BEHIND" && !isConflicting(p);
const behindPRs = (openPRs) => (openPRs || []).filter(isBehind);
const isBehindMergeError = (msg) => /not up to date with the base branch|branch is out-of-date|head branch is not up to date/i.test(String(msg || ""));
// 한 카드의 병합 대기에서 base 따라잡기를 몇 번까지 할지 — base 가 계속 움직이면 사람이 봐야 한다.
const BEHIND_UPDATE_MAX = 3;
// 병합 대기 중 승인 표시가 아예 없는 PR. 충돌 해소·CI 수정으로 승인이 무효화된 뒤 재리뷰 루프가
// (재부팅·중지로) 끊기면 이렇게 남는데, 충돌·CI 실패·낡은 승인과 달리 리뷰를 다시 태울 경로가 없었다.
const isUnreviewed = (p) => !!p && !p.approved && !p.staleApproval && !isConflicting(p) && p.ci !== "fail";
const unreviewedPRs = (openPRs) => (openPRs || []).filter(isUnreviewed);
const UNREVIEWED_REVIEW_MAX = 2;
// 자동 충돌 해소 판정 — 켜져 있고, 충돌을 처음 본 시각부터 대기 시간을 넘겼을 때만.
function shouldAutoResolveConflict(opts, conflictSince, now) {
  if (!opts || !opts.autoResolveConflict) return { resolve: false, reason: "off" };
  const start = Date.parse(conflictSince || "");
  if (!Number.isFinite(start)) return { resolve: false, reason: "no-conflict" };
  const dueMs = start + clampConflictMin(opts.conflictAfterMin) * 60000;
  const t = (now instanceof Date ? now.getTime() : Number(now)) || Date.now();
  return t >= dueMs ? { resolve: true, reason: "due", dueMs } : { resolve: false, reason: "waiting", dueMs };
}

// ===== 에픽 자동 재시도 =====
// 중단(paused) 사유가 '시간이 지나면 풀리는' 종류면 대시보드가 일정 시간 뒤 자동으로 재개한다.
// 가장 흔한 원인은 사용량 한도(토큰 소진)이고, 엔진이 해제 시각을 함께 알려준다:
//   "You've hit your session limit · resets 1:40pm (Asia/Seoul)"
// 실측상 해제까지 9시간 넘게 걸리는 경우도 있어, 고정 백오프로는 닿지 않는다 → 시각을 파싱해 그때 재시도한다.
const EPIC_RETRY_MAX_DEFAULT = 5;
const EPIC_RETRY_MAX_LIMIT = 20;
// 해제 시각을 못 얻었을 때 쓰는 점증 백오프(분). 마지막 값을 넘어서면 마지막 값을 계속 쓴다.
const EPIC_RETRY_BACKOFF_MIN = [10, 30, 60, 120, 240];
const EPIC_RETRY_BUFFER_MIN = 2;    // 해제 시각 직후는 아직 안 풀릴 수 있어 여유를 둔다

function clampRetryMax(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) return EPIC_RETRY_MAX_DEFAULT;
  return Math.min(n, EPIC_RETRY_MAX_LIMIT);
}

// 지정 타임존에서 '지금'이 몇 분(0~1439)인지. TZ 변환 없이 '지금부터 몇 분 뒤'만 계산하기 위한 것.
function minutesOfDayInTZ(date, tz) {
  try {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour12: false, hour: "2-digit", minute: "2-digit" })
      .formatToParts(date).reduce((a, x) => (a[x.type] = x.value, a), {});
    const h = parseInt(p.hour, 10) % 24, m = parseInt(p.minute, 10);
    return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
  } catch { return null; }
}

// "resets 1:40pm (Asia/Seoul)" / "resets 3pm" / "resets 10am" → 재시도할 시각(Date). 못 읽으면 null.
// 해당 타임존 기준으로 '다음 번 그 시각'까지 남은 분을 구해 now 에 더한다(절대 TZ 변환을 피해 DST 영향을 줄임).
function parseUsageLimitReset(text, now) {
  const s = String(text || "");
  const m = s.match(/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]+)\))?/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = m[2] ? parseInt(m[2], 10) : 0;
  const ap = (m[3] || "").toLowerCase();
  if (h > 23 || min > 59) return null;
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  const tz = (m[4] || "").trim();
  const base = now instanceof Date ? now : new Date(now || Date.now());
  const nowMin = tz ? minutesOfDayInTZ(base, tz) : (base.getHours() * 60 + base.getMinutes());
  if (nowMin == null) return null;
  let delta = (h * 60 + min) - nowMin;
  if (delta <= 0) delta += 1440;                      // 이미 지난 시각이면 '내일 그 시각'
  return new Date(base.getTime() + (delta + EPIC_RETRY_BUFFER_MIN) * 60000);
}

// 중단 사유 분류. retryable=false 면 시간이 지나도 그대로라 사람이 봐야 한다.
function classifyPause(reason, lastError) {
  const t = `${reason || ""}\n${lastError || ""}`;
  if (/session limit|usage limit|rate limit|quota|too many requests|\b429\b|overloaded/i.test(t)) {
    return { retryable: true, kind: "usage-limit", label: "사용량 한도(토큰) 소진" };
  }
  // 사람 판단이 필요한 것들 — 재시도해도 결과가 같다
  // 'CI 수정 반복' 은 루프를 다 쓰고도 초록이 안 된 경우 — 같은 수정을 다시 돌려도 결과가 같다.
  if (/제안 답변이 없|리뷰 승인이 남았|자동 병합 실패|CI 수정 반복/.test(t)) {
    return { retryable: false, kind: "needs-human", label: "사람 확인 필요" };
  }
  // 에픽 밖 선행 카드가 끝나면 풀린다 — 백오프로 다시 확인한다
  if (/선행 대기/.test(t)) {
    return { retryable: true, kind: "blocked", label: "선행 카드 대기" };
  }
  if (/답변 대기|awaiting answers/i.test(t)) {
    return { retryable: false, kind: "awaiting-answer", label: "카드 질문 답변 대기" };
  }
  if (/실행 실패|exit \d+|오류|timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|socket hang up/i.test(t)) {
    return { retryable: true, kind: "transient", label: "일시적 실행 실패" };
  }
  return { retryable: false, kind: "unknown", label: "분류되지 않은 중단" };
}

// 다음 재시도 계획. attempt 는 '지금까지 시도한 횟수'(0부터).
function planRetry(run, attempt, cfg, now) {
  const opts = cfg || {};
  if (!opts.autoRetry) return { retry: false, why: "off" };
  const max = clampRetryMax(opts.autoRetryMax);
  const c = classifyPause(run && run.reason, run && run.lastError);
  if (!c.retryable) return { retry: false, why: c.kind, kind: c.kind, label: c.label };
  if (attempt >= max) return { retry: false, why: "max-attempts", kind: c.kind, label: c.label, max };
  const base = now instanceof Date ? now : new Date(now || Date.now());
  const reset = c.kind === "usage-limit" ? parseUsageLimitReset(run && run.lastError, base) : null;
  const at = reset || new Date(base.getTime() + EPIC_RETRY_BACKOFF_MIN[Math.min(attempt, EPIC_RETRY_BACKOFF_MIN.length - 1)] * 60000);
  return { retry: true, at, kind: c.kind, label: c.label, max, source: reset ? "reset-time" : "backoff" };
}


// ----- Slack 인터랙티브 알림 (Block Kit + Socket Mode) -----
// 알림 메시지에 버튼을 붙여 Slack 에서 바로 병합·재개 등을 수행한다.
// 버튼 클릭은 Socket Mode(아웃바운드 WebSocket)로 받는다 — 대시보드 포트를 외부에 열지 않는다.

// 버튼 id → 대시보드 API. 여기 없는 id 는 무시된다(위조 payload 방어).
const SLACK_ACTIONS = {
  "merge":       { label: "🔀 병합",        style: "primary", api: (a) => `/api/cards/${a.key}/merge`,            body: (a) => (a.owner && a.number ? { owner: a.owner, number: a.number } : {}) },
  "review-loop": { label: "🔁 재리뷰 루프",  style: undefined, api: (a) => `/api/cards/${a.key}/review-loop`,      body: (a) => ({ owner: a.owner, number: a.number }) },
  "card-run":    { label: "🔁 다시 실행",    style: undefined, api: (a) => `/api/cards/${a.key}/run`,              body: (a) => ({ phase: a.step || "build" }) },
  // 충돌 해소는 force-push 를 동반하므로 danger — 누른 사람이 무게를 알아보게 한다.
  "resolve-conflict": { label: "⚠️ 충돌 해소·재푸시", style: "danger", api: (a) => `/api/cards/${a.key}/resolve-conflict`, body: (a) => ({ owner: a.owner, number: a.number, epic: a.epic || "" }) },
  "epic-resume": { label: "▶️ 이어서 진행",  style: "primary", api: (a) => `/api/epics/${a.key}/run/resume`,       body: () => ({}) },
  "epic-skip":   { label: "⏭ 건너뛰기",      style: undefined, api: (a) => `/api/epics/${a.key}/run/resume`,       body: () => ({ skip: true }) },
  "epic-stop":   { label: "⏹ 중지",          style: "danger",  api: (a) => `/api/epics/${a.key}/run/stop`,         body: () => ({}) },
  // 에픽 안에서 멈춘 카드 한 장만 — 다른 카드가 도는 중이면 러너에 요청을 넘기고, 에픽이 멈춰 있으면 재개한다.
  "card-retry":  { label: "🔁 이 카드 다시 시도", style: "primary", api: (a) => `/api/epics/${a.epic || "-"}/run/card`, body: (a) => ({ card: a.key }) },
  "card-skip":   { label: "⏭ 이 카드 다음 단계로", style: undefined, api: (a) => `/api/epics/${a.epic || "-"}/run/card`, body: (a) => ({ card: a.key, skip: true }) },
  // 에이전트가 낸 선택지 고르기 — 결정 코멘트(PR·Jira) 후 그 카드를 다시 시도한다. 선택지 id 는 step 칸에 싣는다.
  "decide":      { label: "선택",            style: undefined, api: (a) => `/api/cards/${a.key}/decide`,          body: (a) => ({ epic: a.epic || "", option: a.step || "" }) },
};
const SLACK_ACTION_PREFIX = "jaa:";   // action_id 접두사 — 우리 버튼만 골라낸다

// 버튼 value(Slack 상한 2000자)에는 실행에 필요한 최소 필드만 담는다.
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]+-[0-9]+$/;
function encodeSlackAction(a) {
  return JSON.stringify({ a: a.id, p: a.project || "", k: a.key || "", o: a.owner || "", n: a.number == null ? "" : String(a.number), s: a.step || "", e: a.epic || "" });
}
function decodeSlackAction(value) {
  let o; try { o = JSON.parse(value); } catch { return null; }
  if (!o || !Object.prototype.hasOwnProperty.call(SLACK_ACTIONS, o.a)) return null;
  if (!ISSUE_KEY_RE.test(String(o.k || ""))) return null;   // 이슈 키 형식 강제
  // 에픽 키는 선택값 — 형식이 틀리면 통째로 거부하지 않고 버린다(그 버튼은 에픽 재개 없이 동작).
  const epic = ISSUE_KEY_RE.test(String(o.e || "")) ? String(o.e) : "";
  return { id: o.a, project: String(o.p || ""), key: String(o.k), owner: String(o.o || ""), number: String(o.n || ""), step: String(o.s || ""), epic };
}

const SLACK_BUTTONS_PER_ROW = 5;
const SLACK_BUTTONS_MAX = 10;
// 알림 1건 → Slack payload. actions 는 [{ id, project, key, owner, number, step, label? }] 또는 { url, label } 링크.
function slackMessage(text, actions) {
  const body = String(text || "");
  const blocks = [{ type: "section", text: { type: "mrkdwn", text: body.slice(0, 2900) } }];
  const elements = [];
  for (const a of actions || []) {
    if (a.url) {   // 링크 버튼은 인터랙션을 처리하지 않는다(그냥 열기)
      elements.push({ type: "button", text: { type: "plain_text", text: a.label || "열기", emoji: true }, url: a.url, action_id: `${SLACK_ACTION_PREFIX}link${elements.length}` });
      continue;
    }
    const def = SLACK_ACTIONS[a.id];
    if (!def) continue;
    const btn = {
      type: "button", text: { type: "plain_text", text: clip(String(a.label || def.label), 75), emoji: true },
      // 같은 동작 버튼이 여럿이면(선택지 a·b …) action_id 가 겹쳐 Slack 이 메시지를 통째로 거절한다(invalid_blocks).
      action_id: SLACK_ACTION_PREFIX + a.id + (elements.some((e) => e.action_id === SLACK_ACTION_PREFIX + a.id) ? `:${elements.length}` : ""),
      value: encodeSlackAction(a),
    };
    if (def.style) btn.style = def.style;
    elements.push(btn);
    if (elements.length >= SLACK_BUTTONS_MAX) break;
  }
  // 한 줄 5개씩 — 선택지 버튼과 진행 버튼이 함께 붙으면 두 줄이 된다.
  for (let i = 0; i < elements.length; i += SLACK_BUTTONS_PER_ROW) {
    blocks.push({ type: "actions", elements: elements.slice(i, i + SLACK_BUTTONS_PER_ROW) });
  }
  return { text: body, blocks };
}

// 버튼을 누른 사람이 실행 권한이 있는지. slackAllowUsers 미설정이면 거부한다 —
// 채널의 누구나 병합할 수 있게 되는 것을 막기 위한 기본값이다.
function slackActorAllowed(cred, userId) {
  const list = String((cred && cred.slackAllowUsers) || "").split(/[\s,]+/).filter(Boolean);
  if (!list.length) return false;
  return list.includes(String(userId || ""));
}

// ----- 오래된 작업 정리(보관 기간) -----
// 기록(.state 의 카드별 산출물)은 마지막 활동 후 retentionDays, clone 사본은 완료 후 cloneDays 가 지나면 지운다.
// 남기는 최소 기록: <KEY>.summary.md · <KEY>.epic.json · history.jsonl(서버가 건드리지 않음).
const RETENTION_DAYS_DEFAULT = 30;
const CLONE_RETENTION_DAYS_DEFAULT = 7;
const RETENTION_KEEP_SUFFIXES = [".summary.md", ".epic.json"];
const EPIC_FINISHED = new Set(["done", "stopped"]);
const DONE_EVENTS = new Set(["merge:merged", "epic:task-done", "build:already-done"]);
const DAY_MS = 86400000;

// 빈 값은 기본값, 0 이하는 끔(0), 그 밖은 정수 일수(최대 10년).
function clampRetentionDays(v, def) {
  if (v === "" || v == null) return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  if (n <= 0) return 0;
  return Math.min(3650, Math.floor(n));
}

// 상태 파일 이름의 카드 키. "AML-257.build.out", "AML-257-rebase-mvn.log", "AML-102.images" → "AML-257"…
function stateFileKey(name) {
  const m = /^([A-Z][A-Z0-9]+-\d+)(?:[.-]|$)/.exec(String(name || ""));
  return m ? m[1] : null;
}

// clone 디렉토리 이름(<repo>-<KEY>)의 카드 키.
function cloneDirKey(name) {
  const m = /-([A-Z][A-Z0-9]+-\d+)$/.exec(String(name || ""));
  return m ? m[1] : null;
}

// 무엇을 지울지만 계산한다(IO 없음).
// stateEntries [{name,mtimeMs}] · clones [{name,mtimeMs}] · history [{key,ts,phase,result}]
// active: 지금 손대면 안 되는 카드 키(락·실행 중 에픽·결정 대기 등) · epicStatus { KEY: status }
function retentionPlan({ now, retentionDays, cloneDays, stateEntries, clones, history, active, epicStatus }) {
  const nowMs = Number(now) || Date.now();
  const last = new Map(), done = new Set(), skip = new Set(active || []);
  const bump = (k, ms) => { if (k && Number.isFinite(ms) && ms > (last.get(k) || 0)) last.set(k, ms); };
  for (const e of stateEntries || []) bump(stateFileKey(e.name), e.mtimeMs);
  for (const c of clones || []) bump(cloneDirKey(c.name), c.mtimeMs);
  for (const h of history || []) {
    if (!h || !h.key) continue;
    bump(h.key, Date.parse(h.ts));
    if (DONE_EVENTS.has(`${h.phase}:${h.result}`)) done.add(h.key);
  }
  for (const [k, s] of Object.entries(epicStatus || {})) if (!EPIC_FINISHED.has(s)) skip.add(k);
  const age = (k) => (nowMs - (last.get(k) || nowMs)) / DAY_MS;
  const stateRemove = [];
  if (retentionDays > 0) {
    for (const e of stateEntries || []) {
      const k = stateFileKey(e.name);
      if (!k || skip.has(k) || age(k) < retentionDays) continue;
      if (RETENTION_KEEP_SUFFIXES.some((s) => e.name === k + s)) continue;
      stateRemove.push(e.name);
    }
  }
  const clonesRemove = [];
  for (const c of clones || []) {
    const k = cloneDirKey(c.name);
    if (!k || skip.has(k)) continue;
    const a = age(k);
    if (cloneDays > 0 && done.has(k) && a >= cloneDays) clonesRemove.push({ name: c.name, key: k, reason: "done" });
    else if (retentionDays > 0 && a >= retentionDays) clonesRemove.push({ name: c.name, key: k, reason: "old" });
  }
  return { stateRemove, clonesRemove };
}

// 로그에서 cutoff 보다 오래된 앞부분의 길이(문자 수). 줄 머리 "[YYYY-MM-DD HH:MM:SS]"(UTC)로 판단하고,
// 시각이 없는 줄은 바로 앞 시각 줄에 딸린 것으로 본다. 시각 줄이 하나도 없으면 0(건드리지 않음).
function logTrimOffset(text, cutoffMs) {
  const s = String(text || "");
  const re = /^\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\]/gm;
  let m, seen = false;
  while ((m = re.exec(s))) {
    seen = true;
    if (Date.parse(`${m[1]}T${m[2]}Z`) >= cutoffMs) return m.index;
  }
  return seen ? s.length : 0;
}

// 임시 폴더 정리 — 테스트가 지우지 않고 남긴 항목(prefixes 로 시작)을 hours 가 지나면 지운다.
// held: 지금 돌고 있는 프로세스 명령줄에 나오는 항목 이름(검사용 DB 가 아직 쓰는 폴더 등)은 건드리지 않는다.
const TMP_RETENTION_HOURS_DEFAULT = 24;

function parseTmpPrefixes(v) {
  return [...new Set(String(v || "").split(/[\s,]+/).map((s) => s.trim()).filter((s) => s.length >= 3 && !/[\/\\.]/.test(s)))];
}

function tmpCleanPlan({ now, hours, prefixes, entries, held }) {
  if (!(hours > 0) || !prefixes || !prefixes.length) return [];
  const cutoff = (Number(now) || Date.now()) - hours * 3600000;
  const busy = new Set(held || []);
  return (entries || [])
    .filter((e) => e && prefixes.some((p) => e.name.startsWith(p)) && !busy.has(e.name) && Number.isFinite(e.mtimeMs) && e.mtimeMs < cutoff)
    .map((e) => e.name);
}

// ps 명령줄들에서 tmpDir 바로 아래 항목 이름을 뽑는다(/var ↔ /private/var 둘 다).
function tmpHeldNames(psText, tmpDir) {
  const base = String(tmpDir || "").replace(/\/+$/, "").replace(/^\/private/, "");
  if (!base) return [];
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:/private)?${esc}/([^/\\s"']+)`, "g");
  const out = new Set();
  let m;
  while ((m = re.exec(String(psText || "")))) out.add(m[1]);
  return [...out];
}

// rebase 병합이 '방식' 때문에 거절됐는지(충돌·권한·CI 가 아니라). 브랜치에 merge 커밋이 있으면
// GitHub 가 "This branch can't be rebased" 로 거절하고, repo 가 rebase 병합을 꺼 두면
// "Rebase merges are not allowed" 로 거절한다 — 이때만 merge commit 방식으로 다시 시도한다.
function rebaseMergeUnsupported(stderr) {
  return /can(?:'|no)t be rebased|rebase merges? (?:is|are) not allowed/i.test(String(stderr || ""));
}

// 오래된 로그 파일 고르기 — 마지막 수정이 days 일보다 오래되고, 이름에서 뽑은 카드가 지금 처리 중이 아닌 것.
// match: 대상 파일 이름 정규식, keyOf: 이름 → 카드 키(없으면 null)
const CONSOLE_RETENTION_DAYS_DEFAULT = 7;
const CONSOLE_AUTO_ARCHIVE_HOURS_DEFAULT = 6;
function agentLogKey(name) { const m = /^([A-Z][A-Z0-9]+-\d+)-/.exec(String(name)); return m ? m[1] : null; }
function oldLogFiles({ now, days, entries = [], match = /\.log$/, keyOf = () => null, active = new Set() }) {
  if (!(days > 0)) return [];
  const cutoff = now - days * 86400000;
  return entries.filter((e) => match.test(e.name) && Number.isFinite(e.mtimeMs) && e.mtimeMs < cutoff && !active.has(keyOf(e.name))).map((e) => e.name);
}

// 리뷰 루프 진행 줄(">> [KEY] …") 가운데 마지막 것. 리뷰 에이전트가 아직 안 돌았을 때 review 탭에 지금 단계를 보여 준다.
function reviewLoopStage(text, key) {
  const tag = `>> [${key}]`;
  const lines = String(text || "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (l.startsWith(tag)) return l.slice(tag.length).trim();
  }
  return null;
}

// 카드 처리 중 단계 — build/plan(<KEY>.lock)·review(<KEY>.review.lock)·리뷰 승인 루프(<KEY>.reviewloop.lock).
// 여러 단계가 동시에 돌 수 있어 목록으로 돌려준다. PID 가 죽은 락(스테일)은 뺀다.
function cardProcPhases(stateDir, key, isAlive) {
  const path = require("path");
  const phases = [];
  for (const suffix of [".lock", ".review.lock", ".reviewloop.lock"]) {
    const lock = path.join(stateDir, `${key}${suffix}`);
    if (!fs.existsSync(lock)) continue;
    let pid = null; try { pid = parseInt(fs.readFileSync(`${lock}.pid`, "utf8").trim(), 10); } catch {}
    if (pid && !isAlive(pid)) continue;
    let ph = "run"; try { ph = fs.readFileSync(`${lock}.phase`, "utf8").trim() || "run"; } catch {}
    phases.push(ph);
  }
  return phases;
}

// 실행 중인 에픽 러너 중 이 카드를 잡고 있는 것 — { epic, step } 또는 null.
// statusOf(epicKey) 는 epicRunStatus 와 같은 모양({ running, workers, current, step })을 돌려준다.
function epicHoldingCard(stateDir, key, statusOf) {
  let files = [];
  try { files = fs.readdirSync(stateDir).filter((f) => f.endsWith(".epic.json")); } catch { return null; }
  for (const f of files) {
    const ek = f.slice(0, -".epic.json".length);
    let st; try { st = statusOf(ek); } catch { continue; }
    if (!st || !st.running) continue;
    const w = Array.isArray(st.workers) ? st.workers.find((x) => x && x.key === key) : null;
    if (w) return { epic: ek, step: w.step || st.step || "" };
    if (!Array.isArray(st.workers) && st.current && st.current.key === key) return { epic: ek, step: st.current.step || st.step || "" };
  }
  return null;
}

module.exports = {
  cardProcPhases, epicHoldingCard,
  epicOwnedBy, reviewLoopStage, blockerLinkBody, shouldLinkBlocker, oldLogFiles, agentLogKey, CONSOLE_RETENTION_DAYS_DEFAULT, CONSOLE_AUTO_ARCHIVE_HOURS_DEFAULT,
  DEFAULT_CREDS, readJson, writeJson, slugify, triggerClause, detectJql,
  adfToText, adfSegments, toADF, mdInline, mdToADF, buildReplyADF, maskCreds, applyCreds, createStore, doneStatusList, effectiveDoneStatuses,
  REPO_LABEL_PREFIX, repoNameFromUrl, normalizeRepos, cardRepos, epicPrepareLabelDiff, REVIEW_APPROVED_MARKER,
  loadOrCreateEnvKey, encryptEnv, decryptEnv,
  ENGINES, DEFAULT_ENGINE, DEFAULT_MODEL, resolveEngine,
  REVIEW_LOOP_MAX_DEFAULT, REVIEW_LOOP_MAX_LIMIT, clampReviewLoopMax, reviewCiWaitMin, projectEnabled, disabledMessage,
  ciCheckState, ciStateOf, ciStateWithRuns, failedChecks, latestChecks, runIdFromCheckUrl,
  CI_LOOP_MAX_DEFAULT, CI_LOOP_MAX_LIMIT, clampCiLoopMax,
  SUGGEST_MARK, parseSuggestedAnswers, planHasNoQuestions, skipLine, projectRulesInstr,
  epicRetryStep, parseDecision, failureDigest, decisionComment, DECISION_MARK, EPIC_DECIDE_MIN_DEFAULT, clampDecideMin, autoDecisionDue,
  EPIC_STEPS, epicChildrenJql, searchEpicChildren, epicBlockers, epicTaskStep, pickEpicTasks, nextEpicTask, epicTaskStates, epicBlockedReason, nextEpicStep, approveReviewTargets, reviewOnResume, stopLockClearable, ALREADY_DONE_MARK, alreadyDoneComment,
  EPIC_PARALLEL_EXTRA_MAX, clampParallelExtra, epicResumePoints, summarizeEpicRuns, runEpicSlots, buildAdoptedAnswerBody, prBelongsToCard,
  EPIC_HIERARCHY_LEVEL, EPIC_LABEL_FALLBACK, topLevelIssueTypes, epicSearchJql, epicTypeLabel,
  EPIC_AUTO_MERGE_MIN_DEFAULT, EPIC_AUTO_MERGE_MIN_LIMIT, clampAutoMergeMin, shouldAutoMerge, mergeReadyState, isMergeReady, awaitMergeEntryNotice, ciFixTargets,
  EPIC_CONFLICT_MIN_DEFAULT, EPIC_CONFLICT_MIN_LIMIT, clampConflictMin, isConflicting, conflictingPRs, shouldAutoResolveConflict,
  isBehind, behindPRs, isBehindMergeError, BEHIND_UPDATE_MAX, unreviewedPRs, UNREVIEWED_REVIEW_MAX,
  REVIEW_SUPERSEDED_CI, REVIEW_SUPERSEDED_CONFLICT, REVIEW_SUPERSEDED_STALE, supersededBody,
  parseParkMarker, parkFromOutput, parkOnFollowups, mergeHoldFor, MERGE_HOLD_MAX_MIN, clampParkHumanMin, clampParkMax, PARK_MAX_DEFAULT,
  parseAgentRequests, FOLLOWUP_MAX_PER_CARD, epicDigest,
  runIdOfCheckUrl, ciFailSig, preexistingFailures, ciWithBaseline,
  approvalOf, approvalNeedsCommitTime, isTransientGhError,
  EPIC_RETRY_MAX_DEFAULT, EPIC_RETRY_MAX_LIMIT, EPIC_RETRY_BACKOFF_MIN, clampRetryMax,
  parseUsageLimitReset, classifyPause, planRetry,
  SLACK_ACTIONS, SLACK_ACTION_PREFIX, encodeSlackAction, decodeSlackAction, slackMessage, slackActorAllowed,
  rebaseMergeUnsupported,
  RETENTION_DAYS_DEFAULT, CLONE_RETENTION_DAYS_DEFAULT, clampRetentionDays, stateFileKey, cloneDirKey, retentionPlan, logTrimOffset,
  TMP_RETENTION_HOURS_DEFAULT, parseTmpPrefixes, tmpCleanPlan, tmpHeldNames,
};
