// 카드 → 실행 장비 예약. build 계열 실행 직전 배정(/api/devices/pick)에서 잡고, 그 실행이 끝나면(run-jira-agent.sh 종료) 푼다.
// 동시에 시작한 카드들이 같은 기기를 받지 않게 한다. 스크립트가 죽어 풀지 못한 예약은 TTL 이 지나면 사라진다.
const DEFAULT_TTL_MS = 3 * 60 * 60 * 1000;

// file 을 주면 예약을 파일에 남겨 서버를 재시작해도 이어진다(실행 중인 build 는 재시작과 무관하게 계속 돈다).
function createReservations({ now = () => Date.now(), ttlMs = DEFAULT_TTL_MS, file = null } = {}) {
  const fs = require("node:fs");
  const byKey = new Map();   // key → { deviceId(null = 메인 디바이스), at, excludeOs[], history[] }
  if (file) { try { for (const [k, r] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")))) byKey.set(k, r); } catch {} }
  const save = () => { if (!file) return; try { fs.writeFileSync(file + ".tmp", JSON.stringify(Object.fromEntries(byKey))); fs.renameSync(file + ".tmp", file); } catch {} };
  const sweep = () => { const t = now(); let n = 0; for (const [k, r] of byKey) if (t - r.at > ttlMs) { byKey.delete(k); n++; } if (n) save(); };
  return {
    // 다른 카드가 잡고 있는 수(자기 카드 예약은 빼고 센다)
    countOn(deviceId, exceptKey) { sweep(); let n = 0; for (const [k, r] of byKey) if (r.deviceId === deviceId && k !== exceptKey) n++; return n; },
    reserve(key, deviceId, extra = {}) { const prev = byKey.get(key) || {}; byKey.set(key, { excludeOs: prev.excludeOs || [], history: prev.history || [], ...extra, deviceId, at: now() }); save(); },
    release(key) { const had = byKey.delete(key); if (had) save(); return had; },
    get(key) { sweep(); return byKey.get(key) || null; },
    list() { sweep(); return [...byKey].map(([key, r]) => ({ key, ...r })); },
  };
}

module.exports = { createReservations, DEFAULT_TTL_MS };
