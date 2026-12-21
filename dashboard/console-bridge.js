// 파일 브리지 — 화면·HTTP 없이 폴더로 콘솔에 명령을 주고받는다(Mac 이 잠겨도 파일 동기화만 되면 된다).
//   inbox/<아무이름>.json  {"id","message","name?","password","conversationId?"}  — name 없으면 기본 이름(muse) 갈래, 비밀번호 필수   → 받으면 done/ 으로 옮긴다
//   outbox/<id>.json       {"id","status":"실행 중|완료|실패","answer","conversationId","requestId"}
const fs = require("fs");
const path = require("path");
const os = require("os");

const DEFAULT_DIR = path.join(os.homedir(), "autopilot-bridge");
const STATUS = { running: "실행 중", done: "완료", failed: "실패" };
// 쓰는 중인 파일을 반쯤 읽지 않도록, 마지막 수정 뒤 이만큼 지난 파일만 집는다.
const SETTLE_MS = 500;
const BAD_FILE_GRACE_MS = 10000;
const WAIT_SLICE_MS = 10 * 60 * 1000;

const safeId = (s) => String(s || "").trim().replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 120);

function createBridge({ hub, dir = DEFAULT_DIR, intervalMs = 3000, now = () => Date.now(), log = console } = {}) {
  const inbox = path.join(dir, "inbox"), outbox = path.join(dir, "outbox"), done = path.join(dir, "done");
  const inflight = new Set();
  let timer = null, ticking = false;

  for (const d of [inbox, outbox, done]) fs.mkdirSync(d, { recursive: true });

  const writeOut = (rec) => {
    const file = path.join(outbox, `${rec.id}.json`);
    const tmp = path.join(outbox, `.${rec.id}.json.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n");
    fs.renameSync(tmp, file);
  };
  const outRec = (id, turn, conversationId, extra = {}) => ({
    id,
    status: !turn ? STATUS.failed : STATUS[turn.status] || STATUS.failed,
    answer: turn ? (turn.status === "running" ? "" : turn.answer || turn.error || "") : "",
    conversationId: conversationId || "",
    requestId: turn ? turn.id : "",
    ...extra,
  });
  const archive = (file, id) => {
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
    try { fs.renameSync(file, path.join(done, `${id}-${stamp}.json`)); } catch {}
  };

  async function follow(id, turnId, conversationId) {
    let turn = null;
    for (;;) {
      turn = await hub.waitTurn(turnId, WAIT_SLICE_MS);
      if (!turn || turn.status !== "running") break;
    }
    writeOut(outRec(id, turn, conversationId));
  }

  function take(file) {
    const base = path.basename(file, ".json");
    let st;
    try { st = fs.statSync(file); } catch { return; }
    if (now() - st.mtimeMs < SETTLE_MS) return;
    let msg;
    try { msg = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {
      if (now() - st.mtimeMs < BAD_FILE_GRACE_MS) return;
      const id = safeId(base) || "invalid";
      writeOut({ id, status: STATUS.failed, answer: `JSON 을 읽지 못했습니다: ${e.message}`, conversationId: "", requestId: "" });
      return archive(file, id);
    }
    const id = safeId(msg && msg.id) || safeId(base);
    if (inflight.has(id)) return;
    const conversationId = String((msg && msg.conversationId) || "");
    let r;
    try {
      r = hub.send({ conversationId, name: (msg && msg.name) || "", password: (msg && msg.password) || "", text: msg && msg.message });
    } catch (e) {
      if (e && e.code === 409) return; // 같은 대화가 아직 실행 중 — 다음 확인 때 다시
      writeOut({ id, status: STATUS.failed, answer: String((e && e.message) || e), conversationId, requestId: "" });
      return archive(file, id);
    }
    // 받자마자 inbox 에서 뺀다 — 재시작 뒤 같은 명령을 두 번 실행하지 않도록.
    archive(file, id);
    inflight.add(id);
    writeOut(outRec(id, r.turn, r.conversation.id));
    follow(id, r.turn.id, r.conversation.id)
      .catch((e) => writeOut({ id, status: STATUS.failed, answer: String((e && e.message) || e), conversationId: r.conversation.id, requestId: r.turn.id }))
      .finally(() => inflight.delete(id));
  }

  function tick() {
    if (ticking) return;
    ticking = true;
    try {
      let names = [];
      try { names = fs.readdirSync(inbox); } catch {}
      for (const n of names.sort()) if (n.endsWith(".json") && !n.startsWith(".")) {
        try { take(path.join(inbox, n)); } catch (e) { log.warn(`[bridge] ${n} 처리 오류:`, e.message); }
      }
    } finally { ticking = false; }
  }

  // 서버가 다시 시작되면 "실행 중" 으로 남은 결과를 실제 상태로 맞춘다(끊긴 요청은 hub 가 실패로 읽어 온다).
  function recover() {
    let names = [];
    try { names = fs.readdirSync(outbox); } catch {}
    for (const n of names) if (n.endsWith(".json") && !n.startsWith(".")) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(outbox, n), "utf8"));
        if (rec.status !== STATUS.running) continue;
        const found = rec.requestId && hub.getTurn(rec.requestId);
        if (found && found.turn.status === "running") { inflight.add(rec.id); follow(rec.id, rec.requestId, rec.conversationId).finally(() => inflight.delete(rec.id)); continue; }
        writeOut(found ? outRec(rec.id, found.turn, rec.conversationId) : { ...rec, status: STATUS.failed, answer: "서버가 다시 시작되어 실행이 끊겼습니다" });
      } catch {}
    }
  }

  return {
    dir, inbox, outbox, done, tick, recover,
    start() { recover(); tick(); timer = setInterval(tick, intervalMs); timer.unref?.(); return this; },
    stop() { if (timer) clearInterval(timer); timer = null; },
    pending: () => inflight.size,
  };
}

module.exports = { createBridge, DEFAULT_DIR, STATUS };
