// 오토파일럿 콘솔 HTTP 라우트. 규격은 console.js 의 manifest() 와 맞춘다.
const path = require("path");
const fs = require("fs");
const C = require("./console");

const MANIFEST_VERSION = "2.2";
const WAIT_MAX_S = 600;

function mountConsole(app, { hub, publicDir, token = "", sessionsOpts = {}, baseUrl = "" }) {
  const sendErr = (res, e) => res.status((e && e.code >= 400 && e.code < 600 && e.code) || 500).json({ ok: false, message: String((e && e.message) || e), turnId: e && e.turnId });
  const waitSec = (v) => Math.max(0, Math.min(WAIT_MAX_S, parseInt(v, 10) || 0));
  const wantsText = (req) => String(req.query.format || "").toLowerCase() === "text";

  // 토큰이 설정되면 이 PC 에서 바로 연 요청만 토큰 없이 통과. 원격 화면은 ?token= 으로 받아 API 호출에 붙인다.
  app.use(["/api/console", "/console"], (req, res, next) => {
    if (C.checkAccess(token, req)) return next();
    res.status(401).json({ ok: false, message: "콘솔 토큰이 필요합니다(Authorization: Bearer <token> 또는 ?token=)" });
  });

  app.get("/console", (req, res) => res.sendFile(path.join(publicDir, "console.html")));

  // 이름 + 비밀번호(헤더 X-Console-Password) 또는 열람 토큰(?v=, 헤더 X-Console-View)이 맞아야 그 이름의 기록을 본다.
  const creds = (req) => ({ password: req.get("x-console-password") || "", view: req.get("x-console-view") || String(req.query.v || "") });
  const denied = (res, html) => html
    ? res.status(403).type("html").send("<p>이름과 비밀번호가 맞아야 볼 수 있습니다</p>")
    : res.status(403).json({ ok: false, locked: true, message: "이름과 비밀번호가 맞아야 볼 수 있습니다" });

  // 끝난 답 하나를 읽기 전용 HTML 로 — 화면 조작형 에이전트가 일반 텍스트 응답을 못 읽는 경우가 있어 문단 <p> 로 낸다.
  app.get("/console/answer/:id", (req, res) => {
    const found = hub.getTurn(req.params.id);
    if (!found) return res.status(404).type("html").send("<p>요청을 찾을 수 없습니다</p>");
    if (!hub.canView(found.conversation.name, creds(req))) return denied(res, true);
    const t = found.turn;
    const esc = (x) => String(x || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const body = String(t.answer || t.error || (t.status === "running" ? "(아직 실행 중입니다)" : "(답 없음)")).split(/\n{2,}/).map((p) => `<p>${esc(p)}</p>`).join("\n");
    res.type("html").send(`<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>답 · ${esc(t.id)}</title>
<style>body{font:16px/1.6 -apple-system,"Apple SD Gothic Neo",sans-serif;max-width:860px;margin:24px auto;padding:0 16px}p{white-space:pre-wrap;word-break:break-word}.meta{color:#666;font-size:14px}</style></head>
<body><h1 style="font-size:18px">최종 답</h1><p class="meta" id="answer-meta">상태: ${esc(C.STATUS_LABEL[t.status] || t.status)} · 요청 ID ${esc(t.id)}</p><p class="meta" id="answer-request">요청: ${esc(t.text)}</p><main id="answer-body">${body}</main><p class="meta" id="answer-end">— 답 끝 · 요청 ID ${esc(t.id)}</p></body></html>`);
  });

  app.get("/api/console/manifest", (req, res) => {
    const host = baseUrl || `${req.protocol}://${req.get("host")}`;
    res.json(C.manifest({ baseUrl: host, version: MANIFEST_VERSION, backends: hub.backends(), authRequired: !!token }));
  });

  app.get("/api/console/backends", (req, res) => res.json({ ok: true, backends: hub.backends() }));

  app.get("/api/console/sessions", (req, res) => {
    try {
      const all = req.query.all === "1";
      const sessions = C.listLocalSessions({ ...sessionsOpts, includeHeadless: all }).map((s) => {
        const conv = hub.findBySession(s.id);
        return { ...s, conversation: conv ? conv.id : "" };
      });
      res.json({ ok: true, sessions });
    } catch (e) { sendErr(res, e); }
  });

  // 이름 갈래 목록과 이름별 기록(그 이름의 모든 요청 · 답, 시간순)
  app.get("/api/console/names", (req, res) => res.json({ ok: true, defaultName: hub.defaultName(), names: hub.listNames() }));
  app.get("/api/console/names/:name", (req, res) => {
    const name = C.normName(req.params.name);
    const g = hub.listNames().find((x) => x.name === name);
    if (!g) return res.status(404).json({ ok: false, message: `이 이름의 기록이 없습니다: ${name}` });
    if (!hub.canView(name, creds(req))) return denied(res);
    const limit = Math.max(0, Math.min(500, parseInt(req.query.limit, 10) || 50));
    res.json({ ok: true, name: g, view: hub.issueView(name), turns: hub.nameHistory(name, { limit, withEvents: req.query.events === "1" }) });
  });
  app.get("/api/console/conversations", (req, res) => {
    const q = req.query.archived;
    const archived = req.query.all === "1" || q === "all" ? "all" : q === "1";
    res.json({ ok: true, conversations: hub.listConversations({ archived }) });
  });

  app.post("/api/console/conversations/:id/archive", (req, res) => {
    const on = !(req.body && (req.body.archived === false || req.body.archived === "false"));
    try { res.json({ ok: true, conversation: hub.archive(req.params.id, on) }); } catch (e) { sendErr(res, e); }
  });

  // 끝난 대화 한꺼번에 보관. keep: 남길 대화 ID 목록(보통 지금 보고 있는 대화)
  app.post("/api/console/archive-done", (req, res) => {
    const b = req.body || {};
    const keep = Array.isArray(b.keep) ? b.keep.map(String) : (b.keep ? [String(b.keep)] : []);
    const hours = Number(b.olderThanHours);
    const ids = hub.archiveDone({ keep, olderThanMs: Number.isFinite(hours) && hours > 0 ? hours * 3600000 : 0 });
    res.json({ ok: true, archived: ids.length, ids });
  });

  app.post("/api/console/conversations", (req, res) => {
    try {
      const b = req.body || {};
      const c = hub.createConversation({ backend: b.backend || "claude", sessionId: b.session || b.sessionId || "", cwd: b.cwd || "" });
      res.json({ ok: true, conversation: hub.summary(c) });
    } catch (e) { sendErr(res, e); }
  });

  app.get("/api/console/conversations/:id", (req, res) => {
    const c = hub.getConversation(req.params.id);
    if (c) hub.markViewed(c.id);
    if (!c) return res.status(404).json({ ok: false, message: `대화를 찾을 수 없습니다: ${req.params.id}` });
    if (!hub.canView(c.name, creds(req))) return denied(res);
    const withEvents = req.query.events === "1";
    res.json({ ok: true, conversation: hub.summary(c), turns: c.turns.map((t) => hub.publicTurn(t, { withEvents })) });
  });

  app.post("/api/console/send", async (req, res) => {
    try {
      const b = req.body || {};
      const r = hub.send({ name: b.name || req.query.name || "", password: b.password || req.get("x-console-password") || "", conversationId: b.conversation || b.conversationId || "", backend: b.backend || "", sessionId: b.session || b.sessionId || "", cwd: b.cwd || "", text: b.text });
      const w = waitSec(b.wait != null ? b.wait : req.query.wait);
      const turn = w ? await hub.waitTurn(r.turn.id, w * 1000) : hub.getTurn(r.turn.id).turn;
      if (wantsText(req)) return res.type("text/plain; charset=utf-8").send(C.turnAsText(turn));
      res.json({ ok: true, name: r.conversation.name, view: hub.issueView(r.conversation.name), conversation: r.conversation.id, turn: hub.publicTurn(turn) });
    } catch (e) { sendErr(res, e); }
  });

  app.get("/api/console/turns/:id", async (req, res) => {
    const found = hub.getTurn(req.params.id);
    if (!found) return res.status(404).json({ ok: false, message: `요청을 찾을 수 없습니다: ${req.params.id}` });
    if (!hub.canView(found.conversation.name, creds(req))) return denied(res);
    const w = waitSec(req.query.wait);
    const turn = w ? await hub.waitTurn(req.params.id, w * 1000) : found.turn;
    if (wantsText(req)) return res.type("text/plain; charset=utf-8").send(C.turnAsText(turn));
    res.json({ ok: true, conversation: found.conversation.id, turn: hub.publicTurn(turn, { withEvents: req.query.events === "1" }) });
  });

  app.get("/api/console/turns/:id/stream", (req, res) => {
    const found = hub.getTurn(req.params.id);
    if (!found) return res.status(404).json({ ok: false, message: `요청을 찾을 수 없습니다: ${req.params.id}` });
    if (!hub.canView(found.conversation.name, creds(req))) return denied(res);
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders?.();
    const write = (type, data) => { try { res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };
    for (const ev of found.turn.events || []) write("event", { type: "event", event: ev });
    if (found.turn.answer) write("answer", { type: "answer", text: found.turn.answer });
    if (found.turn.status !== "running") { write("status", { type: "status", turn: hub.publicTurn(found.turn) }); write("end", { type: "end" }); return res.end(); }
    const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 15000);
    const off = hub.subscribe(req.params.id, (ev) => {
      write(ev.type, ev);
      if (ev.type === "end") { clearInterval(ping); if (off) off(); res.end(); }
    });
    if (!off) { write("status", { type: "status", turn: hub.publicTurn(found.turn) }); write("end", { type: "end" }); clearInterval(ping); return res.end(); }
    req.on("close", () => { clearInterval(ping); off(); });
  });

  app.post("/api/console/turns/:id/cancel", (req, res) => {
    const found = hub.getTurn(req.params.id);
    if (found && !hub.canView(found.conversation.name, creds(req))) return denied(res);
    try { res.json({ ok: true, turn: hub.cancel(req.params.id) }); } catch (e) { sendErr(res, e); }
  });
}

function createConsole({ scriptsDir, stateDir, env = process.env, refs = null }) {
  const guidePath = path.join(__dirname, "console-guide.md");
  const guide = fs.existsSync(guidePath) ? fs.readFileSync(guidePath, "utf8") : "";
  const adapters = [C.makeClaudeAdapter({ bin: env.CONSOLE_CLAUDE_BIN || "claude" }), C.makeCommandAdapter({ command: env.CONSOLE_COMMAND || "" })];
  const sessionsOpts = { cwdPrefix: scriptsDir };
  const hub = new C.ConsoleHub({
    stateDir, adapters, guide, defaultCwd: scriptsDir, env, refs,
    sessionLookup: (id) => C.findLocalSession(id, sessionsOpts),
  });
  return { hub, sessionsOpts };
}

module.exports = { mountConsole, createConsole, MANIFEST_VERSION };
