const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { PassThrough, Writable } = require("stream");
const C = require("../console");

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const ENV = { PATH: "/usr/bin:/bin" };
const alwaysAvailable = (a) => ({ ...a, available: () => ({ ok: true }) });

// 가짜 프로세스: 받은 표준입력을 기록하고, 테스트가 줄을 흘리고 닫는다.
function fakeSpawn() {
  const calls = [];
  const fn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.pid = 999999;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let stdin = "";
    child.stdin = new Writable({ write(c, _e, cb) { stdin += c; cb(); } });
    child.kill = () => { child.emit("close", null); };
    const call = { bin, args, opts, child, get stdin() { return stdin; } };
    call.emitLines = (lines) => { for (const l of lines) child.stdout.write(l + "\n"); };
    call.close = (code = 0) => new Promise((r) => setImmediate(() => { child.emit("close", code); r(); }));
    calls.push(call);
    return child;
  };
  fn.calls = calls;
  return fn;
}
const flush = () => new Promise((r) => setImmediate(r));

test("claude stream-json 줄을 공통 이벤트로 바꾼다", () => {
  assert.deepStrictEqual(C.parseClaudeStreamLine('{"type":"system","subtype":"init","session_id":"s1"}'), [{ type: "session", sessionId: "s1" }]);
  const a = C.parseClaudeStreamLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: " 안녕 " }, { type: "tool_use", name: "Bash", input: { command: "ls" } }] } }));
  assert.deepStrictEqual(a.map((e) => e.type), ["text", "tool"]);
  assert.strictEqual(a[0].text, "안녕");
  assert.strictEqual(a[1].name, "Bash");
  const u = C.parseClaudeStreamLine(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: [{ text: "ok" }], is_error: true }] } }));
  assert.deepStrictEqual(u, [{ type: "tool_result", text: "ok", isError: true }]);
  const r = C.parseClaudeStreamLine(JSON.stringify({ type: "result", result: "끝", is_error: false, session_id: "s1", total_cost_usd: 0.5, duration_ms: 10 }));
  assert.strictEqual(r[0].type, "result");
  assert.strictEqual(r[0].text, "끝");
  assert.deepStrictEqual(C.parseClaudeStreamLine("not json"), []);
});

test("claude 어댑터는 세션이 있으면 --resume 을 붙이고 프롬프트는 표준입력으로 넘긴다", () => {
  const a = C.makeClaudeAdapter();
  const c1 = a.command({ text: "hi", guide: "G" });
  assert.ok(!c1.args.includes("--resume"));
  assert.ok(c1.args.includes("stream-json"));
  assert.strictEqual(c1.args[c1.args.indexOf("--append-system-prompt") + 1], "G");
  assert.strictEqual(c1.stdin, "hi");
  const c2 = a.command({ text: "hi", sessionId: "abc" });
  assert.strictEqual(c2.args[c2.args.indexOf("--resume") + 1], "abc");
});

test("command 어댑터: {prompt} 자리에 넣거나 표준입력으로 넘긴다", () => {
  assert.deepStrictEqual(C.splitCommand(`codex exec -m "gpt x" {prompt}`), ["codex", "exec", "-m", "gpt x", "{prompt}"]);
  const a = C.makeCommandAdapter({ command: "codex exec {prompt}" });
  const c = a.command({ text: "질문" });
  assert.deepStrictEqual([c.bin, c.args, c.stdin], ["codex", ["exec", "질문"], ""]);
  const b = C.makeCommandAdapter({ command: "gemini -p" }).command({ text: "질문", guide: "G" });
  assert.ok(b.stdin.endsWith("질문") && b.stdin.startsWith("G"));
  assert.strictEqual(C.makeCommandAdapter({ command: "" }).available().ok, false);
});

test("로컬 세션 목록: 대화형(cli)만, 최신순, 제목은 ai-title", () => {
  const root = tmp("cprojects-");
  const dir = path.join(root, C.encodeProjectDir("/w/loop-work"));
  const other = path.join(root, C.encodeProjectDir("/elsewhere"));
  fs.mkdirSync(dir); fs.mkdirSync(other);
  const line = (o) => JSON.stringify(o) + "\n";
  fs.writeFileSync(path.join(dir, "aaaaaaaa-1.jsonl"), line({ type: "user", cwd: "/w/loop-work", entrypoint: "cli", message: { content: "첫 질문" } }) + line({ type: "ai-title", aiTitle: "오토 파일럿 실행" }));
  fs.writeFileSync(path.join(dir, "bbbbbbbb-2.jsonl"), line({ type: "user", cwd: "/w/loop-work", entrypoint: "sdk-cli", message: { content: "헤드리스" } }));
  fs.writeFileSync(path.join(other, "cccccccc-3.jsonl"), line({ type: "user", cwd: "/elsewhere", entrypoint: "cli", message: { content: "x" } }));
  const s = C.listLocalSessions({ projectsRoot: root, cwdPrefix: "/w/loop-work" });
  assert.deepStrictEqual(s.map((x) => x.id), ["aaaaaaaa-1"]);
  assert.strictEqual(s[0].title, "오토 파일럿 실행");
  assert.strictEqual(s[0].cwd, "/w/loop-work");
  assert.strictEqual(s[0].busy, true);
  assert.strictEqual(C.listLocalSessions({ projectsRoot: root, cwdPrefix: "/w/loop-work", includeHeadless: true }).length, 2);
  assert.strictEqual(C.findLocalSession("aaaaaaaa-1", { projectsRoot: root, cwdPrefix: "/w/loop-work" }).title, "오토 파일럿 실행");
  assert.strictEqual(C.findLocalSession("../etc", { projectsRoot: root }), null);
});

test("hub: 보내기 → 이벤트 → 완료, 세션 ID 를 기억해 다음 요청에 --resume", async () => {
  const spawnFn = fakeSpawn();
  const stateDir = tmp("cstate-");
  const hub = new C.ConsoleHub({ stateDir, adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, guide: "G", defaultCwd: stateDir, env: ENV });
  const r = hub.send({ text: "EKYB 진행 상황" });
  assert.strictEqual(r.turn.status, "running");
  const seen = [];
  hub.subscribe(r.turn.id, (e) => seen.push(e.type));
  const call = spawnFn.calls[0];
  assert.strictEqual(call.stdin, "EKYB 진행 상황");
  call.emitLines([
    '{"type":"system","subtype":"init","session_id":"sess-1"}',
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "curl" } }] } }),
    JSON.stringify({ type: "result", result: "에픽 2건 진행 중", session_id: "sess-1" }),
  ]);
  await flush();
  await call.close(0);
  const { turn, conversation } = hub.getTurn(r.turn.id);
  assert.strictEqual(turn.status, "done");
  assert.strictEqual(turn.answer, "에픽 2건 진행 중");
  assert.strictEqual(conversation.sessionId, "sess-1");
  assert.strictEqual(conversation.title, "EKYB 진행 상황");
  assert.ok(seen.includes("event") && seen.includes("answer") && seen.includes("end"));
  assert.match(C.turnAsText(turn), /^상태: 완료 · 요청 ID t-/);

  hub.send({ conversationId: conversation.id, text: "다음" });
  const args = spawnFn.calls[1].args;
  assert.strictEqual(args[args.indexOf("--resume") + 1], "sess-1");
});

test("hub: 실행 중인 대화에는 다시 보낼 수 없고(409), 실패는 오류와 함께 남는다", async () => {
  const spawnFn = fakeSpawn();
  const hub = new C.ConsoleHub({ stateDir: tmp("cstate-"), adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, env: ENV });
  const r = hub.send({ text: "a" });
  assert.throws(() => hub.send({ conversationId: r.conversation.id, text: "b" }), (e) => e.code === 409 && e.turnId === r.turn.id);
  spawnFn.calls[0].child.stderr.write("인증 실패\n");
  await flush();
  await spawnFn.calls[0].close(1);
  const t = hub.getTurn(r.turn.id).turn;
  assert.strictEqual(t.status, "failed");
  assert.match(t.error, /인증 실패/);
  assert.throws(() => hub.send({ text: "  " }), (e) => e.code === 400);
  assert.throws(() => hub.send({ conversationId: "c-없음", text: "x" }), (e) => e.code === 404);
});

test("hub: 이어받을 수 없는 엔진에는 앞선 대화를 프롬프트에 붙인다", async () => {
  const spawnFn = fakeSpawn();
  const hub = new C.ConsoleHub({ stateDir: tmp("cstate-"), adapters: [alwaysAvailable(C.makeCommandAdapter({ command: "agent" }))], spawnFn, env: ENV });
  const r = hub.send({ backend: "command", text: "첫 질문" });
  spawnFn.calls[0].emitLines(["첫 답"]);
  await flush();
  await spawnFn.calls[0].close(0);
  assert.strictEqual(hub.getTurn(r.turn.id).turn.answer, "첫 답");
  hub.send({ conversationId: r.conversation.id, text: "둘째" });
  assert.match(spawnFn.calls[1].stdin, /\[앞선 대화\][\s\S]*첫 질문[\s\S]*첫 답[\s\S]*\[이번 요청\]\n둘째$/);
  assert.throws(() => hub.createConversation({ backend: "command", sessionId: "abc" }), (e) => e.code === 400);
});

test("hub: 중단하면 canceled 로 끝난다", async () => {
  const spawnFn = fakeSpawn();
  const hub = new C.ConsoleHub({ stateDir: tmp("cstate-"), adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, env: ENV });
  const r = hub.send({ text: "오래 걸리는 일" });
  hub.cancel(r.turn.id);
  await spawnFn.calls[0].close(null);
  assert.strictEqual(hub.getTurn(r.turn.id).turn.status, "canceled");
});

test("hub: waitTurn 은 끝나면 바로, 아니면 시간이 되면 돌려준다", async () => {
  const spawnFn = fakeSpawn();
  const hub = new C.ConsoleHub({ stateDir: tmp("cstate-"), adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, env: ENV });
  const r = hub.send({ text: "x" });
  const short = await hub.waitTurn(r.turn.id, 20);
  assert.strictEqual(short.status, "running");
  const p = hub.waitTurn(r.turn.id, 5000);
  spawnFn.calls[0].emitLines([JSON.stringify({ type: "result", result: "ok" })]);
  await flush();
  await spawnFn.calls[0].close(0);
  assert.strictEqual((await p).status, "done");
});

test("hub: 저장된 대화를 다시 읽고, 실행 중이던 요청은 끊긴 것으로 표시한다", () => {
  const stateDir = tmp("cstate-");
  const hub = new C.ConsoleHub({ stateDir, adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn: fakeSpawn(), env: ENV });
  const r = hub.send({ text: "x" });
  const hub2 = new C.ConsoleHub({ stateDir, adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn: fakeSpawn(), env: ENV });
  const t = hub2.getTurn(r.turn.id).turn;
  assert.strictEqual(t.status, "failed");
  assert.match(t.error, /다시 시작/);
  assert.strictEqual(hub2.listConversations()[0].id, r.conversation.id);
});

test("hub: 로컬 세션 이어받기는 같은 세션이면 같은 대화를 돌려준다", () => {
  const hub = new C.ConsoleHub({ stateDir: tmp("cstate-"), adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn: fakeSpawn(), env: ENV,
    sessionLookup: (id) => ({ cwd: "/somewhere", title: `세션 ${id}` }) });
  const a = hub.createConversation({ sessionId: "s-9" });
  assert.strictEqual(a.title, "세션 s-9");
  assert.strictEqual(a.cwd, "/somewhere");
  assert.strictEqual(hub.createConversation({ sessionId: "s-9" }).id, a.id);
});

test("manifest 는 화면·HTTP 규격과 엔진 목록을 담고, 토큰은 설정됐을 때만 확인한다", () => {
  const m = C.manifest({ baseUrl: "http://x", backends: [{ id: "claude" }], authRequired: false });
  assert.strictEqual(m.ui.page, "/console");
  for (const id of ["#console-input", "#console-send", "#console-status", "#console-answer", "#console-turn-id"]) assert.ok(m.ui.elements[id], id);
  assert.strictEqual(m.http.send.path, "/api/console/send");
  assert.deepStrictEqual(m.auth, { type: "none" });
  assert.strictEqual(C.checkToken("", { headers: {}, query: {} }), true);
  assert.strictEqual(C.checkToken("k", { headers: {}, query: {} }), false);
  assert.strictEqual(C.checkToken("k", { headers: { authorization: "Bearer k" }, query: {} }), true);
  assert.strictEqual(C.checkToken("k", { headers: {}, query: { token: "k" } }), true);
});

test("콘솔 토큰: 이 PC 직접 접속만 토큰 없이 통과, 프록시를 거치면 Bearer 토큰이 있어야 한다", () => {
  const req = (over = {}) => ({ socket: { remoteAddress: "127.0.0.1" }, headers: { host: "localhost:4317" }, query: {}, ...over });
  assert.strictEqual(C.checkAccess("k", req()), true);
  assert.strictEqual(C.checkAccess("k", req({ headers: { host: "127.0.0.1:4317" } })), true);
  assert.strictEqual(C.checkAccess("k", req({ socket: { remoteAddress: "192.168.0.9" } })), false);
  const viaTs = { host: "mac.tail1234.ts.net", "x-forwarded-for": "100.64.0.2", "tailscale-user-login": "a@b" };
  assert.strictEqual(C.isProxied(req({ headers: viaTs })), true);
  assert.strictEqual(C.checkAccess("k", req({ headers: viaTs })), false);
  assert.strictEqual(C.checkAccess("k", req({ headers: { host: "localhost:4317", "x-forwarded-for": "100.64.0.2" } })), false);
  assert.strictEqual(C.checkAccess("k", req({ headers: { ...viaTs, authorization: "Bearer wrong" } })), false);
  assert.strictEqual(C.checkAccess("k", req({ headers: { ...viaTs, authorization: "Bearer k" } })), true);
  assert.strictEqual(C.checkToken("k", { headers: {}, query: { token: ["k"] } }), false);
});

test("콘솔 토큰은 CONSOLE_TOKEN 이 우선이고 없으면 토큰 파일을 읽는다", () => {
  const f = path.join(os.tmpdir(), `console-token-${process.pid}`);
  fs.writeFileSync(f, "from-file\n");
  try {
    assert.strictEqual(C.loadConsoleToken({ env: { CONSOLE_TOKEN: "from-env" }, file: f }), "from-env");
    assert.strictEqual(C.loadConsoleToken({ env: {}, file: f }), "from-file");
    assert.strictEqual(C.loadConsoleToken({ env: {}, file: f + ".none" }), "");
  } finally { fs.unlinkSync(f); }
});

test("화면 파일에 규격의 요소 ID 가 모두 있다", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "console.html"), "utf8");
  for (const sel of Object.keys(C.UI_CONTRACT.elements)) assert.ok(html.includes(`id="${sel.slice(1)}"`), sel);
});

test("hub: 보관·자동 보관·보관 해제 — 실행 중인 대화와 최근 열어 본 대화는 건너뛴다", async () => {
  const spawnFn = fakeSpawn();
  const stateDir = tmp("cstate-");
  let now = Date.parse("2026-12-21T00:00:00Z");
  const H = 3600000;
  const hub = new C.ConsoleHub({ stateDir, adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, env: ENV, now: () => now });
  const finish = async (i, text) => { spawnFn.calls[i].emitLines([JSON.stringify({ type: "result", result: text })]); await flush(); await spawnFn.calls[i].close(0); };
  const a = hub.send({ text: "오래된 조회" }); await finish(0, "a");
  const b = hub.send({ text: "열어 본 대화" }); await finish(1, "b");
  now += 7 * H;
  const c = hub.send({ text: "실행 중" });
  const d = hub.send({ text: "최근 대화" }); await finish(3, "d");
  hub.markViewed(b.conversation.id);

  assert.deepStrictEqual(hub.archiveDone({ olderThanMs: 6 * H, auto: true }), [a.conversation.id]);
  assert.deepStrictEqual(hub.listConversations().map((x) => x.id).sort(), [b, c, d].map((x) => x.conversation.id).sort());
  assert.deepStrictEqual(hub.listConversations({ archived: true }).map((x) => x.id), [a.conversation.id]);
  assert.strictEqual(hub.listConversations({ archived: "all" }).length, 4);
  assert.throws(() => hub.archive(c.conversation.id), (e) => e.code === 409);

  // 손으로 모두 보관: keep 과 실행 중은 남긴다
  assert.deepStrictEqual(hub.archiveDone({ keep: [d.conversation.id] }), [b.conversation.id]);
  assert.strictEqual(hub.archive(d.conversation.id).archived, true);
  assert.strictEqual(hub.archive(d.conversation.id, false).archived, false);

  // 보관된 대화에 다시 보내면 목록으로 돌아온다
  hub.send({ conversationId: a.conversation.id, text: "다시" });
  assert.strictEqual(hub.summary(hub.getConversation(a.conversation.id)).archived, false);

  // 보관 상태는 저장돼 다시 읽어도 남는다
  const hub2 = new C.ConsoleHub({ stateDir, adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn: fakeSpawn(), env: ENV });
  assert.strictEqual(hub2.summary(hub2.getConversation(b.conversation.id)).archived, true);
});

test("hub: 보관된 지 오래된 대화만 지운다(파일까지)", async () => {
  const spawnFn = fakeSpawn();
  const stateDir = tmp("cstate-");
  let now = Date.parse("2026-12-01T00:00:00Z");
  const D = 86400000;
  const hub = new C.ConsoleHub({ stateDir, adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, env: ENV, now: () => now });
  const finish = async (i) => { spawnFn.calls[i].emitLines([JSON.stringify({ type: "result", result: "x" })]); await flush(); await spawnFn.calls[i].close(0); };
  const old = hub.send({ text: "오래된 보관" }); await finish(0);
  const keepLive = hub.send({ text: "보관 안 함" }); await finish(1);
  hub.archive(old.conversation.id);
  now += 8 * D;
  const fresh = hub.send({ text: "최근 보관" }); await finish(2);
  hub.archive(fresh.conversation.id);

  assert.deepStrictEqual(hub.purgeArchived({ olderThanMs: 0 }).removed, []);
  const dry = hub.purgeArchived({ olderThanMs: 7 * D, dryRun: true });
  assert.deepStrictEqual(dry.removed, [old.conversation.id]);
  assert.ok(fs.existsSync(path.join(stateDir, `${old.conversation.id}.json`)));
  const r = hub.purgeArchived({ olderThanMs: 7 * D });
  assert.deepStrictEqual(r.removed, [old.conversation.id]);
  assert.ok(r.bytes > 0);
  assert.ok(!fs.existsSync(path.join(stateDir, `${old.conversation.id}.json`)));
  assert.strictEqual(hub.getTurn(old.turn.id), null);
  assert.ok(hub.getConversation(keepLive.conversation.id) && hub.getConversation(fresh.conversation.id));
});
