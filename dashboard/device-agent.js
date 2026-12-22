// 실행 장비에서 에이전트(claude)까지 돌리기 — 자격 증명은 메인 디바이스에만 두고 실행할 때만 넘긴다.
// 기기용 Claude 토큰(`claude setup-token`)은 repos/.state/devices/agent-secrets.json(0600)에 둔다.
const fs = require("fs");
const path = require("path");

const AGENT_OS = ["mac", "linux", "windows"];

function secretsFile(stateDir) { return path.join(stateDir, "agent-secrets.json"); }

function readSecrets(stateDir) {
  try { return JSON.parse(fs.readFileSync(secretsFile(stateDir), "utf8")) || {}; } catch { return {}; }
}

function writeSecrets(stateDir, patch) {
  const f = secretsFile(stateDir);
  const next = { ...readSecrets(stateDir), ...patch };
  for (const k of Object.keys(next)) if (next[k] == null || next[k] === "") delete next[k];
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + ".tmp", JSON.stringify(next), { mode: 0o600 });
  fs.renameSync(f + ".tmp", f);
  fs.chmodSync(f, 0o600);
  return next;
}

// 기기가 에이전트를 받을 수 있는지와 그 이유
function agentReadiness(device, { tokenSet }) {
  const caps = new Set(device.capabilities || []);
  const os = ((device.specs && device.specs.os) || "").toLowerCase();
  const missing = [];
  if (!device.agentMode) missing.push("에이전트 실행 꺼짐");
  if (!AGENT_OS.includes(os)) missing.push(`${os || "OS 모름"} 는 아직 지원 안 함(macOS · Linux · Windows)`);
  if (!caps.has("tool:claude")) missing.push("claude 미설치");
  if (!caps.has("tool:gh")) missing.push("gh 미설치");
  if (!caps.has("tool:git")) missing.push("git 미설치");
  if (!tokenSet) missing.push("기기용 Claude 토큰 미등록");
  return { ready: missing.length === 0, missing };
}

// 메인 디바이스 Claude 설정에서 기기로 옮길 것 — 권한 · 자동 모드만. 훅 · 플러그인 · 상태 줄은 로컬 경로를 쓰므로 뺀다.
function deviceSettings(mainSettings) {
  const s = mainSettings || {};
  const out = {};
  for (const k of ["permissions", "autoMode", "skipAutoPermissionPrompt", "skipDangerousModePermissionPrompt", "model"]) if (s[k] !== undefined) out[k] = s[k];
  return out;
}

module.exports = { AGENT_OS, readSecrets, writeSecrets, agentReadiness, deviceSettings, secretsFile };
