// =============================================================================
// 오토파일럿 콘솔 — 대화형 제어 창의 서버 쪽 핵심.
//
// 두 방향으로 열려 있다.
//   - 엔진(아래쪽): 메시지를 실제로 처리하는 에이전트 CLI. 어댑터 하나 = 엔진 하나
//     (claude · command). 새 엔진은 makeXxxAdapter 를 추가해 adapters 에 넣으면 된다.
//   - 클라이언트(위쪽): 콘솔을 쓰는 사람·에이전트 앱(Muse 등). 화면 규격(UI_CONTRACT)과
//     HTTP 규격(manifest)을 고정해 두고, 어느 앱이든 그 규격만 따르면 붙는다.
// =============================================================================
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");

const STATUS_LABEL = { idle: "대기", running: "실행 중", done: "완료", failed: "실패", canceled: "중단됨" };
const MAX_EVENTS = 400;
const MAX_TEXT = 4000;

const newId = (prefix) => `${prefix}-${crypto.randomBytes(5).toString("hex")}`;
const clip = (s, n = MAX_TEXT) => { s = String(s == null ? "" : s); return s.length > n ? s.slice(0, n) + " …(생략)" : s; };

// ----- claude -p --output-format stream-json 한 줄 → 공통 이벤트 -----
// 공통 이벤트: session{sessionId} · text{text} · tool{name,text} · tool_result{text,isError} · result{text,isError,sessionId,costUsd,durationMs}
function parseClaudeStreamLine(line) {
  line = String(line || "").trim();
  if (!line) return [];
  let ev;
  try { ev = JSON.parse(line); } catch { return []; }
  const out = [];
  if (ev.type === "system" && ev.subtype === "init" && ev.session_id) out.push({ type: "session", sessionId: ev.session_id });
  else if (ev.type === "assistant" && ev.message && Array.isArray(ev.message.content)) {
    for (const c of ev.message.content) {
      if (c.type === "text" && c.text && c.text.trim()) out.push({ type: "text", text: c.text.trim() });
      else if (c.type === "tool_use") out.push({ type: "tool", name: c.name || "?", text: clip(JSON.stringify(c.input || {}), 600) });
    }
  } else if (ev.type === "user" && ev.message && Array.isArray(ev.message.content)) {
    for (const c of ev.message.content) {
      if (c.type !== "tool_result") continue;
      const t = Array.isArray(c.content) ? c.content.map((x) => x.text || "").join("") : (c.content || "");
      out.push({ type: "tool_result", text: clip(t, 800), isError: !!c.is_error });
    }
  } else if (ev.type === "result") {
    out.push({
      type: "result", text: ev.result || "", isError: !!ev.is_error, sessionId: ev.session_id || "",
      costUsd: ev.total_cost_usd || 0, durationMs: ev.duration_ms || 0,
    });
  }
  return out;
}

// PATH 에서 실행 파일 찾기(어댑터 사용 가능 여부 판단용)
function findBin(bin, envPath = process.env.PATH || "") {
  if (!bin) return "";
  if (bin.includes("/")) return fs.existsSync(bin) ? bin : "";
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, bin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return "";
}

// 따옴표를 고려해 명령 문자열을 인자 배열로 나눈다.
function splitCommand(cmd) {
  const out = []; let cur = ""; let q = ""; let has = false;
  for (const ch of String(cmd || "")) {
    if (q) { if (ch === q) q = ""; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (cur || has) { out.push(cur); cur = ""; has = false; } continue; }
    cur += ch;
  }
  if (cur || has) out.push(cur);
  return out;
}

// ----- 엔진 어댑터 -----
// 규격: { id, label, supportsResume, available(env)→{ok,reason}, command({text,sessionId,guide,model})→{bin,args,stdin}, parse(line)→events[] }
function makeClaudeAdapter(opts = {}) {
  const bin = opts.bin || "claude";
  return {
    id: "claude",
    label: "Claude Code",
    supportsResume: true,
    available(envPath) { return findBin(bin, envPath) ? { ok: true } : { ok: false, reason: `${bin} 실행 파일을 찾을 수 없습니다` }; },
    command({ text, sessionId, guide, model, addDirs = [], fork = false }) {
      const args = ["-p", "--output-format", "stream-json", "--verbose"];
      if (sessionId) args.push("--resume", sessionId);
      if (sessionId && fork) args.push("--fork-session");
      for (const d of addDirs) args.push("--add-dir", d);
      if (model) args.push("--model", model);
      if (guide) args.push("--append-system-prompt", guide);
      return { bin, args, stdin: text };
    },
    parse: parseClaudeStreamLine,
  };
}

// 아무 CLI 에이전트나 붙이는 범용 어댑터. 명령에 {prompt} 가 있으면 그 자리에, 없으면 표준입력으로 넘긴다.
// 대화를 이어 갈 수단이 없으니 hub 가 앞선 대화를 프롬프트 앞에 붙여 준다(supportsResume:false).
function makeCommandAdapter(opts = {}) {
  const cmd = String(opts.command || "").trim();
  const parts = splitCommand(cmd);
  return {
    id: opts.id || "command",
    label: opts.label || (cmd ? `명령: ${parts[0]}` : "명령(미설정)"),
    supportsResume: false,
    available(envPath) {
      if (!cmd) return { ok: false, reason: "CONSOLE_COMMAND 가 비어 있습니다" };
      return findBin(parts[0], envPath) ? { ok: true } : { ok: false, reason: `${parts[0]} 실행 파일을 찾을 수 없습니다` };
    },
    command({ text, guide }) {
      const prompt = guide ? `${guide}\n\n---\n\n${text}` : text;
      const usesArg = parts.some((p) => p.includes("{prompt}"));
      const args = parts.slice(1).map((p) => p.split("{prompt}").join(prompt));
      return { bin: parts[0], args, stdin: usesArg ? "" : prompt };
    },
    parse(line) { return line.trim() ? [{ type: "text", text: line.replace(/\s+$/, "") }] : []; },
  };
}

// ----- Claude 로컬 세션 목록(~/.claude/projects) -----
const encodeProjectDir = (p) => String(p).replace(/[^a-zA-Z0-9]/g, "-");

function readChunk(file, start, len) {
  const fd = fs.openSync(file, "r");
  try { const buf = Buffer.alloc(len); const n = fs.readSync(fd, buf, 0, len, start); return buf.slice(0, n).toString("utf8"); }
  finally { fs.closeSync(fd); }
}

// 세션 파일 앞·뒤 일부만 읽어 제목·작업 폴더·진입 방식을 얻는다(파일이 수백 MB 일 수 있음).
function sessionInfo(file, { headBytes = 262144, tailBytes = 262144 } = {}) {
  const st = fs.statSync(file);
  const head = readChunk(file, 0, Math.min(headBytes, st.size));
  const tail = st.size > headBytes ? readChunk(file, Math.max(0, st.size - tailBytes), Math.min(tailBytes, st.size)) : "";
  let cwd = "", entrypoint = "", title = "", firstPrompt = "", lastPrompt = "";
  const scan = (txt, fromTail) => {
    for (const line of txt.split("\n")) {
      if (!line.startsWith("{")) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (!cwd && o.cwd) cwd = o.cwd;
      if (!entrypoint && o.entrypoint) entrypoint = o.entrypoint;
      if (o.type === "custom-title" && o.customTitle) title = o.customTitle;
      else if (o.type === "ai-title" && o.aiTitle && (fromTail || !title)) title = o.aiTitle;
      if (o.type === "last-prompt" && o.lastPrompt) lastPrompt = o.lastPrompt;
      if (!firstPrompt && o.type === "user" && o.message && typeof o.message.content === "string" && !o.message.content.startsWith("<")) firstPrompt = o.message.content;
    }
  };
  scan(head, false);
  if (tail) scan(tail, true);
  return {
    id: path.basename(file, ".jsonl"), cwd, entrypoint,
    title: clip((title || lastPrompt || firstPrompt || "(제목 없음)").replace(/\s+/g, " "), 80),
    lastPrompt: clip((lastPrompt || "").replace(/\s+/g, " "), 120),
    mtime: st.mtime.toISOString(), sizeKb: Math.round(st.size / 1024),
  };
}

// cwdPrefix 아래에서 시작된 Claude 세션. 기본은 사람이 터미널에서 연 대화형 세션(entrypoint=cli)만.
// 세션 파일은 수천 개(대부분 헤드리스 실행)라 매번 열면 수십 초 — 수정 시각이 같으면 앞서 읽은 정보를 쓴다.
const infoCache = new Map();
function cachedInfo(f, m) {
  const c = infoCache.get(f);
  if (c && c.m === m) return c.info;
  const info = sessionInfo(f);
  infoCache.set(f, { m, info });
  if (infoCache.size > 20000) infoCache.delete(infoCache.keys().next().value);
  return info;
}

function listLocalSessions({ projectsRoot = path.join(os.homedir(), ".claude", "projects"), cwdPrefix, limit = 30, includeHeadless = false, now = Date.now(), busyMs = 120000 } = {}) {
  if (!fs.existsSync(projectsRoot)) return [];
  const prefix = cwdPrefix ? encodeProjectDir(cwdPrefix) : "";
  const files = [];
  for (const d of fs.readdirSync(projectsRoot)) {
    if (prefix && !d.startsWith(prefix)) continue;
    const dir = path.join(projectsRoot, d);
    let names; try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith(".jsonl")) continue;
      const f = path.join(dir, n);
      try { files.push({ f, m: fs.statSync(f).mtimeMs }); } catch {}
    }
  }
  files.sort((a, b) => b.m - a.m);
  const out = [];
  for (const { f, m } of files) {
    if (out.length >= limit) break;
    let info; try { info = cachedInfo(f, m); } catch { continue; }
    if (!includeHeadless && info.entrypoint && info.entrypoint !== "cli") continue;
    out.push({ ...info, busy: now - m < busyMs });
  }
  return out;
}

// 세션 ID 로 파일을 바로 찾는다(목록 전체를 읽지 않음).
function findLocalSession(id, { projectsRoot = path.join(os.homedir(), ".claude", "projects"), cwdPrefix } = {}) {
  if (!/^[0-9a-f-]{8,}$/i.test(String(id || "")) || !fs.existsSync(projectsRoot)) return null;
  const prefix = cwdPrefix ? encodeProjectDir(cwdPrefix) : "";
  for (const d of fs.readdirSync(projectsRoot)) {
    if (prefix && !d.startsWith(prefix)) continue;
    const f = path.join(projectsRoot, d, `${id}.jsonl`);
    if (fs.existsSync(f)) { try { return sessionInfo(f); } catch { return null; } }
  }
  return null;
}

// ----- 대화·실행 관리 -----
// 이름 = 콘솔 대화 갈래. 같은 이름으로 보내면 그 이름의 세션을 이어 쓴다. 이름 없이 온 외부 요청은 기본 이름(muse)으로.
const DEFAULT_NAME = "muse";
function normName(n) {
  const v = String(n == null ? "" : n).replace(/[\u0000-\u001f/\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
  return v;
}

// 이름 비밀번호 — 이름마다 scrypt 해시만 저장(names.json). 비밀번호가 없는 이름은 누구나 쓴다(Muse 의 muse 등).
function hashPassword(pw, salt = crypto.randomBytes(16).toString("hex")) {
  return { salt, hash: crypto.scryptSync(String(pw), salt, 32).toString("hex") };
}
function checkPassword(pw, rec) {
  if (!rec || !rec.hash) return true;
  const got = crypto.scryptSync(String(pw || ""), rec.salt, 32);
  const want = Buffer.from(rec.hash, "hex");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

class ConsoleHub {
  constructor({ stateDir, adapters = [], spawnFn = spawn, guide = "", defaultCwd = process.cwd(), env = process.env, now = () => Date.now(), sessionLookup = null, refs = null } = {}) {
    this.refs = refs;            // () → {dirs:[], guide:""} — 콘솔 에이전트가 읽을 레포 참조 클론
    this.stateDir = stateDir;
    this.adapters = new Map(adapters.map((a) => [a.id, a]));
    this.spawnFn = spawnFn;
    this.guide = guide;
    this.defaultCwd = defaultCwd;
    this.env = env;
    this.now = now;
    this.sessionLookup = sessionLookup; // (sessionId) → {cwd,title}|null — 로컬 세션 이어받기용
    this.convs = new Map();
    this.nameLocks = {};          // name → {salt, hash}
    this.viewTokens = new Map();  // 열람 토큰 → {name, exp} — 비밀번호 확인 뒤 스트림 · 답 페이지 링크용(메모리, 12시간)
    this.turnIndex = new Map();  // turnId → convId
    this.live = new Map();       // turnId → {child, listeners:Set}
    this.viewedAt = new Map();   // convId → ms. 최근에 누가 열어 본 대화는 자동 보관에서 뺀다(메모리에만)
    if (stateDir) this._load();
  }

  iso() { return new Date(this.now()).toISOString(); }

  defaultName() { return normName(this.env.CONSOLE_DEFAULT_NAME) || DEFAULT_NAME; }

  // 이름 갈래의 가장 최근 대화(이어 쓸 세션)
  latestByName(name) {
    let best = null;
    for (const c of this.convs.values()) if (c.name === name && !c.forkOf && (!best || String(c.updatedAt) > String(best.updatedAt))) best = c;
    return best;
  }

  // 실행 중인 대화에 온 명령은 줄 세우지 않고 병행 대화로 — 그 세션을 갈라(fork) 앞 대화는 기억한 채 바로 돌린다.
  // 갈래는 한 번 쓰고 끝(다음 명령은 다시 본 대화로, 본 대화가 여전히 바쁘면 새 갈래로).
  _sideOf(c) {
    const side = {
      id: newId("c"), name: c.name, backend: c.backend, sessionId: "", forkOf: c.id, forkSession: c.sessionId || "",
      adopted: false, cwd: c.cwd, title: `${clip(c.title, 30)} (병행)`, createdAt: this.iso(), updatedAt: this.iso(), turns: [],
    };
    this.convs.set(side.id, side);
    this._save(side);
    return side;
  }

  listNames() {
    const by = new Map();
    for (const c of this.convs.values()) {
      const g = by.get(c.name) || { name: c.name, conversations: 0, turns: 0, updatedAt: "", status: "idle", running: false };
      g.conversations += 1; g.turns += (c.turns || []).length;
      if (this.isRunning(c)) g.running = true;
      if (String(c.updatedAt) > g.updatedAt) { g.updatedAt = c.updatedAt; const last = (c.turns || [])[c.turns.length - 1]; g.status = last ? last.status : "idle"; g.latest = c.id; }
      by.set(c.name, g);
    }
    return [...by.values()].map((g) => ({ ...g, locked: this.isLocked(g.name), status: g.running ? "running" : g.status, statusLabel: STATUS_LABEL[g.running ? "running" : g.status] }))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  // 이름 갈래의 기록 — 그 이름의 모든 대화 요청을 시간순으로. limit 이면 최근 것만.
  nameHistory(name, { limit = 0, withEvents = false } = {}) {
    const turns = [];
    for (const c of this.convs.values()) if (c.name === name) for (const t of c.turns || []) turns.push({ ...this.publicTurn(t, { withEvents }), conversation: c.id });
    turns.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
    return limit > 0 ? turns.slice(-limit) : turns;
  }

  _namesFile() { return this.stateDir ? path.join(this.stateDir, "names.json") : ""; }
  _saveLocks() {
    const f = this._namesFile(); if (!f) return;
    try { fs.mkdirSync(this.stateDir, { recursive: true }); fs.writeFileSync(`${f}.tmp`, JSON.stringify(this.nameLocks, null, 1), { mode: 0o600 }); fs.renameSync(`${f}.tmp`, f); } catch {}
  }
  isLocked(name) { return !!(this.nameLocks[name] && this.nameLocks[name].hash); }

  // 이름 + 비밀번호 확인. 기록이 없는 새 이름이면 이번 비밀번호로 잠근다(비우면 잠그지 않음).
  // 기록이 있는데 잠기지 않은 이름에 비밀번호를 주면 그 비밀번호로 잠근다 — 그 뒤로는 같은 비밀번호여야 한다.
  authName(name, password = "", { claim = false } = {}) {
    const rec = this.nameLocks[name];
    if (rec && rec.hash) {
      if (!checkPassword(password, rec)) throw Object.assign(new Error("이름과 비밀번호가 맞지 않습니다"), { code: 403 });
      return true;
    }
    if (!password) throw Object.assign(new Error("이름에 쓸 비밀번호를 넣어 주세요 — 이름과 비밀번호가 같아야 그 세션 기록을 보고 이어 쓸 수 있습니다"), { code: claim ? 400 : 403 });
    if (!claim) throw Object.assign(new Error("이 이름은 아직 비밀번호가 없습니다 — 비밀번호를 넣어 한 번 보내면 잠기고 그 뒤로 기록을 볼 수 있습니다"), { code: 403 });
    this.nameLocks[name] = hashPassword(password); this._saveLocks();
    return true;
  }

  issueView(name) {
    const now = this.now();
    for (const [k, v] of this.viewTokens) if (v.exp < now) this.viewTokens.delete(k);
    const tok = crypto.randomBytes(18).toString("base64url");
    this.viewTokens.set(tok, { name, exp: now + 12 * 3600 * 1000 });
    return tok;
  }

  // 열람 확인 — 그 이름의 비밀번호 또는 비밀번호 확인 뒤 받은 열람 토큰. 이름이 없는(예전) 대화는 막는다.
  canView(name, { password = "", view = "" } = {}) {
    if (!name) return false;
    if (view) { const v = this.viewTokens.get(view); if (v && v.name === name && v.exp >= this.now()) return true; }
    if (!this.isLocked(name)) return false;
    return checkPassword(password, this.nameLocks[name]);
  }

  _load() {
    try { fs.mkdirSync(this.stateDir, { recursive: true }); } catch {}
    let names = [];
    try { names = fs.readdirSync(this.stateDir); } catch {}
    try { this.nameLocks = JSON.parse(fs.readFileSync(this._namesFile(), "utf8")) || {}; } catch { this.nameLocks = {}; }
    for (const n of names) {
      if (!n.endsWith(".json") || n === "names.json") continue;
      try {
        const c = JSON.parse(fs.readFileSync(path.join(this.stateDir, n), "utf8"));
        let dirty = false;
        for (const t of c.turns || []) {
          this.turnIndex.set(t.id, c.id);
          if (t.status === "running") { t.status = "failed"; t.error = "서버가 다시 시작되어 실행이 끊겼습니다"; t.endedAt = t.endedAt || this.iso(); dirty = true; }
        }
        // 이름 없는 예전 대화는 기본 이름 갈래로 묶고, 이름 기록은 보관하지 않으므로 보관 표시도 푼다.
        if (!c.name) { c.name = this.defaultName(); dirty = true; }
        if (c.archivedAt) { delete c.archivedAt; dirty = true; }
        this.convs.set(c.id, c);
        if (dirty) this._save(c);
      } catch {}
    }
  }

  _save(c) {
    if (!this.stateDir) return;
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      const p = path.join(this.stateDir, `${c.id}.json`);
      fs.writeFileSync(`${p}.tmp`, JSON.stringify(c, null, 1));
      fs.renameSync(`${p}.tmp`, p);
    } catch {}
  }

  backends() {
    return [...this.adapters.values()].map((a) => {
      const av = a.available(this.env.PATH);
      return { id: a.id, label: a.label, supportsResume: !!a.supportsResume, available: av.ok, reason: av.reason || "" };
    });
  }

  summary(c) {
    const last = (c.turns || [])[c.turns.length - 1];
    return {
      id: c.id, name: c.name || "", title: c.name || c.title, backend: c.backend, sessionId: c.sessionId || "", cwd: c.cwd,
      createdAt: c.createdAt, updatedAt: c.updatedAt, turns: (c.turns || []).length,
      status: last ? last.status : "idle", statusLabel: STATUS_LABEL[last ? last.status : "idle"],
      archived: !!c.archivedAt, archivedAt: c.archivedAt || "", forkOf: c.forkOf || "",
    };
  }

  // archived: false(기본) = 보관 안 된 것만, true = 보관된 것만, "all" = 전부
  listConversations({ archived = false } = {}) {
    return [...this.convs.values()]
      .filter((c) => archived === "all" || !!c.archivedAt === !!archived)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).map((c) => this.summary(c));
  }

  getConversation(id) { return this.convs.get(id) || null; }

  markViewed(id) { if (this.convs.has(id)) this.viewedAt.set(id, this.now()); }

  isRunning(c) { return (c.turns || []).some((t) => t.status === "running"); }

  archive(id, on = true) {
    const c = this.convs.get(id);
    if (!c) throw Object.assign(new Error("대화를 찾을 수 없습니다"), { code: 404 });
    if (on && c.name) throw Object.assign(new Error("이름 기록은 보관하지 않습니다 — 계속 남깁니다"), { code: 400 });
    if (on && this.isRunning(c)) throw Object.assign(new Error("실행 중인 대화는 보관할 수 없습니다"), { code: 409 });
    if (on && !c.archivedAt) c.archivedAt = this.iso();
    if (!on) delete c.archivedAt;
    this._save(c);
    return this.summary(c);
  }

  // 끝난 대화를 한꺼번에 보관. olderThanMs 를 주면 마지막 활동이 그보다 오래된 것만, keep 은 건너뛴다.
  // 자동 보관(auto)일 때는 최근 viewMs 안에 열어 본 대화도 건너뛴다.
  archiveDone({ olderThanMs = 0, keep = [], auto = false, viewMs = 30 * 60 * 1000 } = {}) {
    const now = this.now();
    const skip = new Set(keep);
    const ids = [];
    for (const c of this.convs.values()) {
      if (c.name || c.archivedAt || skip.has(c.id) || this.isRunning(c)) continue;
      if (olderThanMs > 0 && now - Date.parse(c.updatedAt || 0) < olderThanMs) continue;
      if (auto && now - (this.viewedAt.get(c.id) || 0) < viewMs) continue;
      c.archivedAt = this.iso();
      this._save(c);
      ids.push(c.id);
    }
    return ids;
  }

  // 보관된 지 오래된 대화를 지운다. 마지막 활동(updatedAt)이 olderThanMs 보다 오래된 것만.
  purgeArchived({ olderThanMs, dryRun = false } = {}) {
    const out = { removed: [], bytes: 0 };
    if (!(olderThanMs > 0)) return out;
    const now = this.now();
    for (const c of [...this.convs.values()]) {
      if (c.name || !c.archivedAt || this.isRunning(c)) continue;
      if (now - Date.parse(c.updatedAt || 0) < olderThanMs) continue;
      const p = this.stateDir ? path.join(this.stateDir, `${c.id}.json`) : "";
      try { if (p) out.bytes += fs.statSync(p).size; } catch {}
      out.removed.push(c.id);
      if (dryRun) continue;
      if (p) { try { fs.unlinkSync(p); } catch {} }
      for (const t of c.turns || []) this.turnIndex.delete(t.id);
      this.convs.delete(c.id);
      this.viewedAt.delete(c.id);
    }
    return out;
  }

  findBySession(sessionId) {
    if (!sessionId) return null;
    for (const c of this.convs.values()) if (c.sessionId === sessionId) return c;
    return null;
  }

  createConversation({ backend = "claude", sessionId = "", cwd = "", title = "", name = "" } = {}) {
    const a = this.adapters.get(backend);
    if (!a) throw Object.assign(new Error(`알 수 없는 엔진: ${backend}`), { code: 400 });
    if (sessionId && !a.supportsResume) throw Object.assign(new Error(`${a.label} 는 기존 세션을 이어받을 수 없습니다`), { code: 400 });
    if (sessionId) { const ex = this.findBySession(sessionId); if (ex) return ex; }
    let info = null;
    if (sessionId && this.sessionLookup) { try { info = this.sessionLookup(sessionId); } catch {} }
    const c = {
      id: newId("c"), name: normName(name) || this.defaultName(), backend, sessionId: sessionId || "", adopted: !!sessionId,
      cwd: cwd || (info && info.cwd) || this.defaultCwd,
      title: title || (info && info.title) || normName(name) || "새 대화",
      createdAt: this.iso(), updatedAt: this.iso(), turns: [],
    };
    this.convs.set(c.id, c);
    this._save(c);
    return c;
  }

  // 대화를 이어 갈 수 없는 엔진에는 최근 대화를 프롬프트 앞에 붙인다.
  _withHistory(c, text, adapter) {
    if (adapter.supportsResume) return text;
    const prev = (c.turns || []).filter((t) => t.status === "done").slice(-5);
    if (!prev.length) return text;
    const hist = prev.map((t) => `사용자: ${clip(t.text, 1500)}\n에이전트: ${clip(t.answer, 1500)}`).join("\n\n");
    return `[앞선 대화]\n${hist}\n\n[이번 요청]\n${text}`;
  }

  send({ conversationId = "", backend = "", sessionId = "", cwd = "", text = "", name = "", password = "" } = {}) {
    text = String(text || "").trim();
    if (!text) throw Object.assign(new Error("보낼 내용이 비어 있습니다"), { code: 400 });
    let c = conversationId ? this.convs.get(conversationId) : null;
    if (conversationId && !c) throw Object.assign(new Error(`대화를 찾을 수 없습니다: ${conversationId}`), { code: 404 });
    if (c && c.name) this.authName(c.name, password);
    // 대화 ID 가 없으면 이름 갈래로 — 그 이름의 최근 대화(세션)를 이어 쓰고, 처음이면 만든다.
    if (!c && !sessionId) {
      const nm = normName(name) || this.defaultName();
      this.authName(nm, password, { claim: true });
      c = this.latestByName(nm);
      if (c && backend && c.backend !== backend) c = null;
      if (!c) c = this.createConversation({ backend: backend || "claude", cwd, name: nm, title: nm });
    }
    if (!c) c = this.createConversation({ backend: backend || "claude", sessionId, cwd, name });
    const adapter = this.adapters.get(c.backend);
    if (!adapter) throw Object.assign(new Error(`알 수 없는 엔진: ${c.backend}`), { code: 400 });
    const av = adapter.available(this.env.PATH);
    if (!av.ok) throw Object.assign(new Error(`${adapter.label} 를 쓸 수 없습니다: ${av.reason}`), { code: 400 });
    const running = (c.turns || []).find((t) => t.status === "running");
    let side = null;
    if (running) {
      if (this.env.CONSOLE_PARALLEL === "0") throw Object.assign(new Error(`이 대화는 아직 실행 중입니다(요청 ID ${running.id}). 끝난 뒤 보내거나 중단하세요.`), { code: 409, turnId: running.id });
      side = running.id;
      c = this._sideOf(c);
    }

    const turn = { id: newId("t"), text, status: "running", startedAt: this.iso(), endedAt: "", answer: "", error: "", events: [], costUsd: 0 };
    if (side) turn.parallelTo = side;
    if (!c.turns.length && c.title === "새 대화") c.title = clip(text.replace(/\s+/g, " "), 40);
    c.turns.push(turn);
    c.updatedAt = turn.startedAt;
    delete c.archivedAt;   // 보관된 대화에 다시 보내면 목록으로 돌아온다
    this.turnIndex.set(turn.id, c.id);
    this._save(c);

    let ref = { dirs: [], guide: "" };
    try { if (this.refs) ref = this.refs() || ref; } catch {}
    const guide = [this.guide, ref.guide].filter(Boolean).join("\n\n");
    const forking = !c.sessionId && !!c.forkSession;
    const histConv = c.forkOf && !adapter.supportsResume ? (this.convs.get(c.forkOf) || c) : c;
    const cmd = adapter.command({ text: this._withHistory(histConv, text, adapter), sessionId: c.sessionId || c.forkSession || "", fork: forking, guide, model: this.env.CONSOLE_MODEL || "", addDirs: ref.dirs || [] });
    const live = { child: null, listeners: new Set(), buf: "", texts: [], canceled: false };
    this.live.set(turn.id, live);
    let child;
    try {
      child = this.spawnFn(cmd.bin, cmd.args, { cwd: fs.existsSync(c.cwd) ? c.cwd : this.defaultCwd, env: { ...this.env, CLAUDE_CODE_ARTIFACT: this.env.CLAUDE_CODE_ARTIFACT || "0" }, detached: true });
    } catch (e) {
      this._finish(c, turn, "failed", `실행 실패: ${e.message}`);
      return { conversation: this.summary(c), turn: this.publicTurn(turn) };
    }
    live.child = child;
    const onLine = (line) => { for (const ev of adapter.parse(line)) this._onEvent(c, turn, ev); };
    child.stdout && child.stdout.on("data", (d) => {
      live.buf += d.toString();
      let i;
      while ((i = live.buf.indexOf("\n")) >= 0) { const line = live.buf.slice(0, i); live.buf = live.buf.slice(i + 1); onLine(line); }
    });
    let errTail = "";
    child.stderr && child.stderr.on("data", (d) => { errTail = (errTail + d.toString()).slice(-2000); });
    child.on("error", (e) => this._finish(c, turn, "failed", `실행 실패: ${e.message}`));
    child.on("close", (code) => {
      if (live.buf.trim()) onLine(live.buf);
      if (turn.status !== "running") return;
      if (live.canceled) return this._finish(c, turn, "canceled", "사용자가 중단했습니다");
      if (!turn.answer && live.texts.length) turn.answer = live.texts.join("\n\n");
      if (code === 0 && !turn.error) this._finish(c, turn, "done");
      else this._finish(c, turn, "failed", turn.error || clip(errTail.trim(), 800) || `종료 코드 ${code}`);
    });
    if (child.stdin) { try { if (cmd.stdin) child.stdin.write(cmd.stdin); child.stdin.end(); } catch {} }
    return { conversation: this.summary(c), turn: this.publicTurn(turn) };
  }

  _emit(turnId, ev) {
    const live = this.live.get(turnId);
    if (!live) return;
    for (const fn of live.listeners) { try { fn(ev); } catch {} }
  }

  _onEvent(c, turn, ev) {
    const live = this.live.get(turn.id);
    if (ev.type === "session" && ev.sessionId) { c.sessionId = ev.sessionId; this._save(c); return; }
    if (ev.type === "result") {
      if (ev.sessionId) c.sessionId = ev.sessionId;
      turn.answer = ev.text || (live ? live.texts.join("\n\n") : "");
      turn.costUsd = ev.costUsd || 0;
      if (ev.isError) turn.error = clip(ev.text || "엔진이 오류로 끝났습니다", 800);
      this._emit(turn.id, { type: "answer", text: turn.answer });
      return;
    }
    if (ev.type === "text" && live) live.texts.push(ev.text);
    const rec = { at: this.iso(), type: ev.type, name: ev.name || "", text: clip(ev.text, 1200), isError: !!ev.isError };
    turn.events.push(rec);
    if (turn.events.length > MAX_EVENTS) turn.events.splice(0, turn.events.length - MAX_EVENTS);
    this._emit(turn.id, { type: "event", event: rec });
  }

  _finish(c, turn, status, error = "") {
    if (turn.status !== "running") return;
    turn.status = status;
    turn.error = status === "done" ? "" : (error || turn.error);
    turn.endedAt = this.iso();
    c.updatedAt = turn.endedAt;
    this._save(c);
    this._emit(turn.id, { type: "status", turn: this.publicTurn(turn) });
    const live = this.live.get(turn.id);
    if (live) { for (const fn of live.listeners) { try { fn({ type: "end" }); } catch {} } }
    this.live.delete(turn.id);
  }

  publicTurn(t, { withEvents = false } = {}) {
    const r = {
      id: t.id, text: t.text, status: t.status, statusLabel: STATUS_LABEL[t.status] || t.status,
      startedAt: t.startedAt, endedAt: t.endedAt, answer: t.answer, error: t.error, costUsd: t.costUsd,
      eventCount: (t.events || []).length,
    };
    if (t.parallelTo) r.parallelTo = t.parallelTo;
    if (withEvents) r.events = t.events || [];
    return r;
  }

  getTurn(turnId) {
    const cid = this.turnIndex.get(turnId);
    const c = cid && this.convs.get(cid);
    const t = c && c.turns.find((x) => x.id === turnId);
    return t ? { conversation: c, turn: t } : null;
  }

  subscribe(turnId, fn) {
    const live = this.live.get(turnId);
    if (!live) return null;
    live.listeners.add(fn);
    return () => live.listeners.delete(fn);
  }

  waitTurn(turnId, ms) {
    const found = this.getTurn(turnId);
    if (!found) return Promise.resolve(null);
    if (found.turn.status !== "running" || !(ms > 0)) return Promise.resolve(found.turn);
    return new Promise((resolve) => {
      let off = null;
      const timer = setTimeout(() => { if (off) off(); resolve(found.turn); }, ms);
      off = this.subscribe(turnId, (ev) => { if (ev.type === "end") { clearTimeout(timer); off(); resolve(found.turn); } });
      if (!off) { clearTimeout(timer); resolve(found.turn); }
    });
  }

  cancel(turnId) {
    const found = this.getTurn(turnId);
    if (!found) throw Object.assign(new Error(`요청을 찾을 수 없습니다: ${turnId}`), { code: 404 });
    if (found.turn.status !== "running") return this.publicTurn(found.turn);
    const live = this.live.get(turnId);
    if (live && live.child) {
      live.canceled = true;
      try { process.kill(-live.child.pid, "SIGTERM"); } catch { try { live.child.kill("SIGTERM"); } catch {} }
      const child = live.child;
      setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, 5000).unref?.();
    } else {
      this._finish(found.conversation, found.turn, "canceled", "사용자가 중단했습니다");
    }
    return this.publicTurn(found.turn);
  }
}

// ----- 클라이언트 규격 -----
// 화면을 보고 조작하는 에이전트 앱(Muse 등)이 기대어도 되는 /console 화면 요소. 바꾸면 manifest 버전을 올린다.
const UI_CONTRACT = {
  page: "/console",
  query: { name: "이름 — 그 이름 갈래를 연다", token: "콘솔 토큰(설정된 경우)" },
  elements: {
    "#console-session": "이름 선택 목록(이름 · 요청 수 · 마지막 활동 시각). 같은 이름은 같은 세션을 이어 쓴다",
    "#console-password": "「비밀번호」 글상자 — 이름과 비밀번호가 같아야 같은 세션. 새 이름은 첫 요청 때 이 비밀번호로 잠긴다(비우면 잠그지 않음). muse 는 비밀번호 없음",
    "#console-new-name": "「새 이름」 글상자 — 이름을 쓰고 「+ 새 이름」을 누르면 그 이름 갈래가 열린다(첫 요청을 보내면 목록에 기록)",
    "#console-new": "「+ 새 이름」 버튼",
    "#console-input": "「명령 입력」 글상자",
    "#console-send": "「보내기」 버튼 — 실행 중에는 눌리지 않음",
    "#console-cancel": "「중단」 버튼",
    "#console-retry": "「다시 보내기」 버튼 — 실패했을 때만 보임",
    "#console-status": "상태 글자: 대기 / 실행 중 / 완료 / 실패 / 중단됨. data-status 속성은 idle|running|done|failed|canceled",
    "#console-turn-id": "지금 보이는 답의 요청 ID",
    "#console-answer": "최종 답(일반 텍스트, 빈 줄 기준 문단 <p> 로 나뉨). aria-label 에 앞 300자",
    "#console-answer-text": "「답 전체를 텍스트로 열기」 링크 — /console/answer/<요청ID> 읽기 전용 페이지(#answer-body 에 문단 <p>)",
    "#console-answer-summary": "답이 40자 이하일 때 「짧은 답 — 최종 답은 「…」 입니다」 문장",
    "#console-current": "지금 열린 이름: 이름 · 상태 · 요청 수",
    "#console-done-mark": "답 끝 완료 표시 — 「— 완료 · 요청 ID …」",
    "#console-error": "실패 사유(실패했을 때만)",
    "#console-log": "실행 과정 로그(접혀 있음)",
    "#console-history": "이 이름의 이전 요청 · 답(최근 순)",
  },
  send: "이름을 고르고 글상자에 쓴 뒤 「보내기」 또는 Ctrl/⌘+Enter. Muse 는 이름 muse 를 쓴다",
  done: "#console-status 의 data-status 가 running 이 아니게 되면 끝",
};

function manifest({ baseUrl = "", version = "1", backends = [], authRequired = false } = {}) {
  return {
    name: "jira-agent-autopilot console",
    version,
    description: "오토파일럿을 대화로 제어하는 콘솔. 화면 조작형 에이전트는 ui 규격을, HTTP 를 부를 수 있는 에이전트는 http 규격을 쓴다.",
    baseUrl,
    auth: authRequired ? { type: "token", header: "Authorization: Bearer <token>", query: "token=<token>" } : { type: "none" },
    backends,
    ui: UI_CONTRACT,
    http: {
      send: { method: "POST", path: "/api/console/send", body: { text: "보낼 명령(필수)", name: "이름 갈래 — 같은 이름이면 같은 세션을 이어 쓴다(없으면 기본 이름 muse)", password: "이름의 비밀번호(잠긴 이름이면 필수, 새 이름이면 이것으로 잠금). 헤더 X-Console-Password 로도", backend: "엔진 ID(기본 claude)", wait: "끝날 때까지 기다릴 최대 초(0~600, 기본 0)", conversation: "(예전 방식) 이어 갈 대화 ID" }, returns: "{ok, name, conversation, turn}. ?format=text 면 답 텍스트만" },
      names: { method: "GET", path: "/api/console/names", returns: "{ok, defaultName, names:[{name, conversations, turns, updatedAt, status, statusLabel, running}]}" },
      nameHistory: { method: "GET", path: "/api/console/names/:name", headers: { "X-Console-Password": "잠긴 이름이면 필수(틀리면 403)" }, query: { limit: "최근 요청 수(기본 50, 최대 500)", events: "1 이면 실행 과정 포함" }, returns: "{ok, name, turns:[…시간순]}" },
      turn: { method: "GET", path: "/api/console/turns/:id", query: { wait: "기다릴 최대 초", format: "text 면 답 텍스트만", events: "1 이면 실행 과정 포함" } },
      stream: { method: "GET", path: "/api/console/turns/:id/stream", returns: "SSE — event: event|answer|status|end" },
      cancel: { method: "POST", path: "/api/console/turns/:id/cancel" },
      conversations: { method: "GET", path: "/api/console/conversations", query: { archived: "1 이면 보관된 대화만, all 이면 전부(기본: 보관 안 된 대화만)" } },
      conversation: { method: "GET", path: "/api/console/conversations/:id" },
      backends: { method: "GET", path: "/api/console/backends" },
    },
    textFormat: "?format=text 응답 첫 줄은 「상태: <상태> · 요청 ID <id>」, 빈 줄 뒤에 답 본문",
  };
}

function turnAsText(t) {
  const head = `상태: ${STATUS_LABEL[t.status] || t.status} · 요청 ID ${t.id}`;
  const body = t.status === "running" ? "(아직 실행 중입니다)" : (t.answer || t.error || "(답 없음)");
  const err = t.status === "failed" && t.answer && t.error ? `\n\n오류: ${t.error}` : "";
  return `${head}\n\n${body}${err}\n`;
}

const sameSecret = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// 토큰 확인. token 이 비어 있으면 누구나 통과(기본).
function checkToken(token, req) {
  if (!token) return true;
  const h = String((req.headers && req.headers.authorization) || "");
  const m = /^Bearer\s+(\S+)\s*$/i.exec(h);
  if (m && sameSecret(m[1], token)) return true;
  const q = req.query && req.query.token;
  return typeof q === "string" && q !== "" && sameSecret(q, token);
}

// CONSOLE_TOKEN 이 우선, 없으면 토큰 파일(기본 ~/.autopilot-console-token, 권한 600 으로 둔다).
const DEFAULT_TOKEN_FILE = path.join(os.homedir(), ".autopilot-console-token");
function loadConsoleToken({ env = process.env, file } = {}) {
  if (env.CONSOLE_TOKEN) return String(env.CONSOLE_TOKEN).trim();
  const f = file || env.CONSOLE_TOKEN_FILE || DEFAULT_TOKEN_FILE;
  try { return fs.readFileSync(f, "utf8").trim(); } catch { return ""; }
}

// tailscale serve 같은 역방향 프록시를 거친 요청. 프록시는 127.0.0.1 로 붙으므로 주소만으로는 못 가린다.
const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded", "x-real-ip"];
function isProxied(req) {
  const h = req.headers || {};
  return PROXY_HEADERS.some((k) => h[k] != null) || Object.keys(h).some((k) => k.startsWith("tailscale-"));
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
// 이 PC 의 브라우저가 프록시 없이 바로 연 요청 — 로컬 콘솔 화면은 토큰 없이 쓴다.
function isDirectLocal(req) {
  const addr = (req.socket && req.socket.remoteAddress) || "";
  if (!LOOPBACK.has(addr) || isProxied(req)) return false;
  const host = String((req.headers && req.headers.host) || "").toLowerCase().replace(/:\d+$/, "");
  return LOCAL_HOSTS.has(host);
}

function checkAccess(token, req) {
  return isDirectLocal(req) || checkToken(token, req);
}

module.exports = {
  STATUS_LABEL, UI_CONTRACT,
  parseClaudeStreamLine, splitCommand, findBin,
  makeClaudeAdapter, makeCommandAdapter,
  encodeProjectDir, sessionInfo, listLocalSessions, findLocalSession,
  ConsoleHub, manifest, turnAsText, checkToken, normName, DEFAULT_NAME,
  loadConsoleToken, isProxied, isDirectLocal, checkAccess,
};
