// /api/devices/pick 응답(JSON, stdin) → run-jira-agent.sh 가 read 로 받는 8줄:
// 기기 id · 이름 · OS · 능력 · 조건 미충족(1) · 조건 · 사유 · 에이전트도 기기에서(1)
let s = "";
process.stdin.on("data", (b) => { s += b; }).on("end", () => {
  let j = {};
  try { j = JSON.parse(s); } catch {}
  const d = j.device || {};
  const one = (v) => String(v == null ? "" : v).replace(/[\r\n]+/g, " ");
  process.stdout.write([d.id, d.name, d.os, (d.capabilities || []).join(", "), j.unmet ? "1" : "", (j.requires || []).join(", "), j.reason || (j.ok === false ? j.message : ""), j.agent ? "1" : ""].map(one).join("\n") + "\n");
});
