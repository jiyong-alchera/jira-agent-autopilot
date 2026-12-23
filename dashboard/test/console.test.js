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
  const r = hub.send({ password: "pw", text: "EKYB 진행 상황" });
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
  assert.strictEqual(conversation.name, "muse");
  assert.ok(seen.includes("event") && seen.includes("answer") && seen.includes("end"));
  assert.match(C.turnAsText(turn), /^상태: 완료 · 요청 ID t-/);

  hub.send({ password: "pw", conversationId: conversation.id, text: "다음" });
  const args = spawnFn.calls[1].args;
  assert.strictEqual(args[args.indexOf("--resume") + 1], "sess-1");
});

test("hub: 실행 중인 대화에 온 명령은 세션을 갈라 병행으로 바로 돌리고, 다음 명령은 본 대화로", async () => {
  const spawnFn = fakeSpawn();
  const hub = new C.ConsoleHub({ stateDir: tmp("cstate-"), adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, env: ENV });
  const r = hub.send({ password: "pw", text: "긴 작업" });
  spawnFn.calls[0].emitLines([JSON.stringify({ type: "system", subtype: "init", session_id: "sess-main" })]);
  await flush();
  const q = hub.send({ password: "pw", text: "조회" });
  assert.notStrictEqual(q.conversation.id, r.conversation.id);
  assert.strictEqual(q.conversation.forkOf, r.conversation.id);
  assert.strictEqual(q.turn.parallelTo, r.turn.id);
  const a1 = spawnFn.calls[1].args;
  assert.strictEqual(a1[a1.indexOf("--resume") + 1], "sess-main");
  assert.ok(a1.includes("--fork-session"));
  const byId = hub.send({ password: "pw", conversationId: r.conversation.id, text: "또 조회" });
  assert.strictEqual(byId.conversation.forkOf, r.conversation.id);
  await spawnFn.calls[0].close(0);
  hub.send({ password: "pw", text: "다음" });
  const a3 = spawnFn.calls[3].args;
  assert.strictEqual(a3[a3.indexOf("--resume") + 1], "sess-main");
  assert.ok(!a3.includes("--fork-session"));
});

test("hub: CONSOLE_PARALLEL=0 이면 실행 중인 대화에는 다시 보낼 수 없고(409), 실패는 오류와 함께 남는다", async () => {
  const spawnFn = fakeSpawn();
  const hub = new C.ConsoleHub({ stateDir: tmp("cstate-"), adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, env: { ...ENV, CONSOLE_PARALLEL: "0" } });
  const r = hub.send({ password: "pw", text: "a" });
  assert.throws(() => hub.send({ password: "pw", conversationId: r.conversation.id, text: "b" }), (e) => e.code === 409 && e.turnId === r.turn.id);
  spawnFn.calls[0].child.stderr.write("인증 실패\n");
  await flush();
  await spawnFn.calls[0].close(1);
  const t = hub.getTurn(r.turn.id).turn;
  assert.strictEqual(t.status, "failed");
  assert.match(t.error, /인증 실패/);
  assert.throws(() => hub.send({ password: "pw", text: "  " }), (e) => e.code === 400);
  assert.throws(() => hub.send({ password: "pw", conversationId: "c-없음", text: "x" }), (e) => e.code === 404);
});

test("hub: 이어받을 수 없는 엔진에는 앞선 대화를 프롬프트에 붙인다", async () => {
  const spawnFn = fakeSpawn();
  const hub = new C.ConsoleHub({ stateDir: tmp("cstate-"), adapters: [alwaysAvailable(C.makeCommandAdapter({ command: "agent" }))], spawnFn, env: ENV });
  const r = hub.send({ password: "pw", backend: "command", text: "첫 질문" });
  spawnFn.calls[0].emitLines(["첫 답"]);
  await flush();
  await spawnFn.calls[0].close(0);
  assert.strictEqual(hub.getTurn(r.turn.id).turn.answer, "첫 답");
  hub.send({ password: "pw", conversationId: r.conversation.id, text: "둘째" });
  assert.match(spawnFn.calls[1].stdin, /\[앞선 대화\][\s\S]*첫 질문[\s\S]*첫 답[\s\S]*\[이번 요청\]\n둘째$/);
  assert.throws(() => hub.createConversation({ backend: "command", sessionId: "abc" }), (e) => e.code === 400);
});

test("hub: 중단하면 canceled 로 끝난다", async () => {
  const spawnFn = fakeSpawn();
  const hub = new C.ConsoleHub({ stateDir: tmp("cstate-"), adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, env: ENV });
  const r = hub.send({ password: "pw", text: "오래 걸리는 일" });
  hub.cancel(r.turn.id);
  await spawnFn.calls[0].close(null);
  assert.strictEqual(hub.getTurn(r.turn.id).turn.status, "canceled");
});

test("hub: waitTurn 은 끝나면 바로, 아니면 시간이 되면 돌려준다", async () => {
  const spawnFn = fakeSpawn();
  const hub = new C.ConsoleHub({ stateDir: tmp("cstate-"), adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, env: ENV });
  const r = hub.send({ password: "pw", text: "x" });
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
  const r = hub.send({ password: "pw", text: "x" });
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

test("hub: 이름 갈래 — 같은 이름은 같은 세션을 이어 쓰고, 이름 없는 요청은 기본 이름(muse)으로", async () => {
  const spawnFn = fakeSpawn();
  const stateDir = tmp("cname-");
  const hub = new C.ConsoleHub({ stateDir, adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, defaultCwd: stateDir, env: ENV });
  const a = hub.send({ password: "pw", name: " 팀 조회 ", text: "첫 질문" });
  assert.strictEqual(a.conversation.name, "팀 조회");
  spawnFn.calls[0].emitLines(['{"type":"system","subtype":"init","session_id":"s-team"}', JSON.stringify({ type: "result", result: "답1", session_id: "s-team" })]);
  await flush(); await spawnFn.calls[0].close(0);
  const b = hub.send({ password: "pw", name: "팀 조회", text: "두 번째" });
  assert.strictEqual(b.conversation.id, a.conversation.id, "같은 이름이면 같은 대화");
  const args = spawnFn.calls[1].args;
  assert.strictEqual(args[args.indexOf("--resume") + 1], "s-team");
  await spawnFn.calls[1].close(0);
  const m = hub.send({ password: "pw", text: "이름 없이" });
  assert.strictEqual(m.conversation.name, "muse");
  await spawnFn.calls[2].close(0);
  const names = hub.listNames().map((g) => g.name).sort();
  assert.deepStrictEqual(names, ["muse", "팀 조회"]);
  assert.deepStrictEqual(hub.nameHistory("팀 조회").map((t) => t.text), ["첫 질문", "두 번째"]);
});

test("hub: 이름 기록은 보관 · 자동 보관 · 삭제하지 않고, 이름 없는 예전 대화는 불러올 때 기본 이름으로 묶는다", async () => {
  const stateDir = tmp("carch-");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "c-old.json"), JSON.stringify({ id: "c-old", backend: "claude", title: "옛 대화", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", archivedAt: "2026-01-02T00:00:00Z", turns: [] }));
  let now = Date.parse("2026-12-01T00:00:00Z");
  const hub = new C.ConsoleHub({ stateDir, adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn: fakeSpawn(), defaultCwd: stateDir, env: ENV, now: () => now });
  const c = hub.getConversation("c-old");
  assert.strictEqual(c.name, "muse");
  assert.ok(!c.archivedAt, "보관 표시를 푼다");
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(stateDir, "c-old.json"), "utf8")).name, "muse", "묶은 결과를 파일에도 남긴다");
  assert.throws(() => hub.archive("c-old"), /보관하지 않습니다/);
  assert.deepStrictEqual(hub.archiveDone({ olderThanMs: 1 }), []);
  assert.deepStrictEqual(hub.purgeArchived({ olderThanMs: 1 }).removed, []);
  assert.ok(fs.existsSync(path.join(stateDir, "c-old.json")));
});

test("claude 어댑터: 레포 참조 폴더를 --add-dir 로, 참조 안내를 지시문에 붙인다", async () => {
  const spawnFn = fakeSpawn();
  const stateDir = tmp("cref-");
  const hub = new C.ConsoleHub({ stateDir, adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, guide: "G", defaultCwd: stateDir, env: ENV,
    refs: () => ({ dirs: ["/r/a", "/r/b"], guide: "[레포 코드 참조]" }) });
  hub.send({ password: "pw", name: "x", text: "질문" });
  const args = spawnFn.calls[0].args;
  assert.deepStrictEqual(args.filter((x, i) => args[i - 1] === "--add-dir"), ["/r/a", "/r/b"]);
  assert.match(args[args.indexOf("--append-system-prompt") + 1], /^G\n\n\[레포 코드 참조\]$/);
  await spawnFn.calls[0].close(0);
});

test("hub: 이름 + 비밀번호 — 새 이름은 첫 비밀번호로 잠기고, 다르면 거절, 같으면 같은 세션", async () => {
  const spawnFn = fakeSpawn();
  const stateDir = tmp("cpw-");
  const hub = new C.ConsoleHub({ stateDir, adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn, defaultCwd: stateDir, env: ENV });
  const a = hub.send({ password: "pw", name: "개인", password: "p1", text: "첫" });
  await spawnFn.calls[0].close(0);
  assert.throws(() => hub.send({ password: "pw", name: "개인", password: "틀림", text: "x" }), (e) => e.code === 403);
  assert.throws(() => hub.send({ password: "pw", name: "개인", text: "x" }), (e) => e.code === 403);
  assert.throws(() => hub.send({ password: "pw", conversationId: a.conversation.id, text: "x" }), (e) => e.code === 403, "대화 ID 로 우회 불가");
  const b = hub.send({ password: "pw", name: "개인", password: "p1", text: "둘" });
  assert.strictEqual(b.conversation.id, a.conversation.id);
  await spawnFn.calls[1].close(0);
  assert.ok(hub.listNames().find((g) => g.name === "개인").locked);
  const raw = fs.readFileSync(path.join(stateDir, "names.json"), "utf8");
  assert.ok(!raw.includes("p1"), "평문 비밀번호를 저장하지 않는다");
  // 다시 불러와도 잠금 유지, 비밀번호 없는 이름(muse)은 그대로 열림
  const hub2 = new C.ConsoleHub({ stateDir, adapters: [alwaysAvailable(C.makeClaudeAdapter())], spawnFn: fakeSpawn(), defaultCwd: stateDir, env: ENV });
  assert.throws(() => hub2.authName("개인", "no"), (e) => e.code === 403);
  assert.ok(hub2.authName("개인", "p1"));
  assert.throws(() => hub2.authName("없는이름", ""), (e) => e.code === 403, "비밀번호 없는 이름은 열 수 없다");
  assert.strictEqual(hub2.canView("개인", { password: "p1" }), true);
  assert.strictEqual(hub2.canView("개인", { password: "no" }), false);
  const tok = hub2.issueView("개인");
  assert.strictEqual(hub2.canView("개인", { view: tok }), true);
  assert.strictEqual(hub2.canView("다른이름", { view: tok }), false, "열람 토큰은 그 이름에만");
  assert.throws(() => hub2.send({ name: "새이름", text: "x" }), (e) => e.code === 400, "새 이름은 비밀번호 필수");
});
