// 오토파일럿 콘솔 HTTP 라우트. 규격은 console.js 의 manifest() 와 맞춘다.
const path = require("path");
const fs = require("fs");
const C = require("./console");

const MANIFEST_VERSION = "1.1";
const WAIT_MAX_S = 600;

function mountConsole(app, { hub, publicDir, token = "", sessionsOpts = {}, baseUrl = "" }) {
  const sendErr = (res, e) => res.status((e && e.code >= 400 && e.code < 600 && e.code) || 500).json({ ok: false, message: String((e && e.message) || e), turnId: e && e.turnId });
  const waitSec = (v) => Math.max(0, Math.min(WAIT_MAX_S, parseInt(v, 10) || 0));
  const wantsText = (req) => String(req.query.format || "").toLowerCase() === "text";

  // 토큰이 설정된 경우에만 확인(기본은 열려 있음). 화면은 ?token= 으로 받아 API 호출에 붙인다.
  app.use(["/api/console", "/console"], (req, res, next) => {
    if (C.checkToken(token, req)) return next();
    res.status(401).json({ ok: false, message: "콘솔 토큰이 필요합니다(Authorization: Bearer <token> 또는 ?token=)" });
  });

  app.get("/console", (req, res) => res.sendFile(path.join(publicDir, "console.html")));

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

  app.get("/api/console/conversations", (req, res) => res.json({ ok: true, conversations: hub.listConversations() }));

  app.post("/api/console/conversations", (req, res) => {
    try {
      const b = req.body || {};
      const c = hub.createConversation({ backend: b.backend || "claude", sessionId: b.session || b.sessionId || "", cwd: b.cwd || "" });
      res.json({ ok: true, conversation: hub.summary(c) });
    } catch (e) { sendErr(res, e); }
  });

  app.get("/api/console/conversations/:id", (req, res) => {
    const c = hub.getConversation(req.params.id);
    if (!c) return res.status(404).json({ ok: false, message: `대화를 찾을 수 없습니다: ${req.params.id}` });
    const withEvents = req.query.events === "1";
    res.json({ ok: true, conversation: hub.summary(c), turns: c.turns.map((t) => hub.publicTurn(t, { withEvents })) });
  });

  app.post("/api/console/send", async (req, res) => {
    try {
      const b = req.body || {};
      const r = hub.send({ conversationId: b.conversation || b.conversationId || "", backend: b.backend || "", sessionId: b.session || b.sessionId || "", cwd: b.cwd || "", text: b.text });
      const w = waitSec(b.wait != null ? b.wait : req.query.wait);
      const turn = w ? await hub.waitTurn(r.turn.id, w * 1000) : hub.getTurn(r.turn.id).turn;
      if (wantsText(req)) return res.type("text/plain; charset=utf-8").send(C.turnAsText(turn));
      res.json({ ok: true, conversation: r.conversation.id, turn: hub.publicTurn(turn) });
    } catch (e) { sendErr(res, e); }
  });

  app.get("/api/console/turns/:id", async (req, res) => {
    const found = hub.getTurn(req.params.id);
    if (!found) return res.status(404).json({ ok: false, message: `요청을 찾을 수 없습니다: ${req.params.id}` });
    const w = waitSec(req.query.wait);
    const turn = w ? await hub.waitTurn(req.params.id, w * 1000) : found.turn;
    if (wantsText(req)) return res.type("text/plain; charset=utf-8").send(C.turnAsText(turn));
    res.json({ ok: true, conversation: found.conversation.id, turn: hub.publicTurn(turn, { withEvents: req.query.events === "1" }) });
  });

  app.get("/api/console/turns/:id/stream", (req, res) => {
    const found = hub.getTurn(req.params.id);
    if (!found) return res.status(404).json({ ok: false, message: `요청을 찾을 수 없습니다: ${req.params.id}` });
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
    try { res.json({ ok: true, turn: hub.cancel(req.params.id) }); } catch (e) { sendErr(res, e); }
  });
}

function createConsole({ scriptsDir, stateDir, env = process.env }) {
  const guidePath = path.join(__dirname, "console-guide.md");
  const guide = fs.existsSync(guidePath) ? fs.readFileSync(guidePath, "utf8") : "";
  const adapters = [C.makeClaudeAdapter({ bin: env.CONSOLE_CLAUDE_BIN || "claude" }), C.makeCommandAdapter({ command: env.CONSOLE_COMMAND || "" })];
  const sessionsOpts = { cwdPrefix: scriptsDir };
  const hub = new C.ConsoleHub({
    stateDir, adapters, guide, defaultCwd: scriptsDir, env,
    sessionLookup: (id) => C.findLocalSession(id, sessionsOpts),
  });
  return { hub, sessionsOpts };
}

module.exports = { mountConsole, createConsole, MANIFEST_VERSION };
