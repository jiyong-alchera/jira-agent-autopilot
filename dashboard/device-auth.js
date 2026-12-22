// 기기 에이전트에 넘길 인증 — 실행할 때마다 메인에서 모으고, 유효한 것만 표준입력 스크립트의 환경 변수로 넘긴다.
// 값은 어디에도 남기지 않는다(로그 · 결과에는 항목 이름만). 빈 값 · 만료된 값은 넘기지 않는다 — 빈 값을 export 하면
// 기기 env.sh 값을 덮고, 만료된 값을 넘기면 기기 에이전트가 끝까지 일한 뒤 인증에서 막힌다(AML-830 · 832 · 833 · 843).
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

// 넘기는 항목. sources 순서대로 찾되, 확인(check)에서 거절(401 · 403)된 값은 버리고 다음 출처를 본다.
// required 가 못 모이면 기기에서 돌리지 않는다(메인에서 다시 돈다).
const ITEMS = [
  {
    id: "github", label: "GitHub", vars: ["GH_TOKEN", "GITHUB_TOKEN"], required: true,
    renew: "메인에서 `gh auth login` 으로 다시 로그인하거나 대시보드 설정의 GitHub 토큰을 새로 넣으세요",
  },
  {
    id: "atlassian", label: "Jira", vars: ["ATLASSIAN_EMAIL", "ATLASSIAN_TOKEN", "JIRA_SITE", "JIRA_CLOUD_ID"],
    renew: "id.atlassian.com → 보안 → API 토큰을 새로 만들어 대시보드 설정 「Atlassian 토큰」에 넣으세요",
  },
  {
    id: "figma", label: "Figma", vars: ["FIGMA_API_KEY"],
    renew: "Figma → Settings → Security → Personal access tokens 에서 새로 만들고(File content: Read) 메인의 FIGMA_API_KEY(또는 ~/.mcp.json figma 의 --figma-api-key)를 바꾸세요",
  },
];

// 넘기지 않는 항목과 이유 · 대안 — 문서 · 점검 출력에 그대로 쓴다.
const NEVER = [
  { name: "ANTHROPIC_API_KEY", why: "기기 claude 가 OAuth 대신 API 키 과금으로 돈다", alt: "실행 장비 화면에 등록한 기기용 Claude 토큰(claude setup-token)" },
  { name: "메인 claude.ai 로그인(OAuth)", why: "메인 세션 전용 — 갱신 토큰이 바뀌면 메인 로그인이 끊긴다", alt: "기기용 Claude 토큰" },
  { name: "claude.ai 커넥터(Figma · Atlassian · Slack 등)", why: "토큰이 claude.ai 서버에 있어 꺼낼 수 없고, 무인 실행 토큰에는 커넥터가 붙지 않는다", alt: "같은 서비스의 API 토큰(ATLASSIAN_TOKEN · FIGMA_API_KEY)을 넘기거나 메인에서 실행" },
  { name: "Claude Code MCP OAuth(키체인 mcpOAuth)", why: "갱신 토큰 회전으로 메인 연결이 끊길 수 있다", alt: "API 토큰" },
  { name: "OPENAI_API_KEY · GEMINI_API_KEY", why: "기기 에이전트는 claude 엔진만 돈다", alt: "다른 엔진은 메인에서" },
  { name: "SLACK_WEBHOOK_URL · Slack 앱 토큰 · Sentry 토큰", why: "알림 · Sentry 탐지는 메인 루프가 한다 — 카드 작업에 필요 없다", alt: "메인 루프" },
];

// 기기에 「다음에 쓸 수 있는」 도구 설정 — 값 없이 환경 변수 이름만 담는다.
const FIGMA_MCP = { mcpServers: { figma: { command: "npx", args: ["-y", "figma-developer-mcp", "--stdio"] } } };

function ghAuthToken() {
  const r = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], { encoding: "utf8", timeout: 15000 });
  return r.status === 0 ? (r.stdout || "").trim() : "";
}

// 메인 Claude 설정의 figma-developer-mcp 에 적힌 키(--figma-api-key 인자 또는 env).
function figmaFromMcpConfig(home = os.homedir(), read = (p) => fs.readFileSync(p, "utf8")) {
  const out = [];
  for (const f of [path.join(home, ".mcp.json"), path.join(home, ".claude.json")]) {
    let j; try { j = JSON.parse(read(f)); } catch { continue; }
    const servers = [j.mcpServers || {}, ...Object.values(j.projects || {}).map((p) => p.mcpServers || {})];
    for (const s of servers) for (const v of Object.values(s)) {
      const args = (v && v.args) || [];
      if (!args.some((a) => String(a).includes("figma-developer-mcp"))) continue;
      const i = args.indexOf("--figma-api-key");
      const k = i >= 0 ? args[i + 1] : (args.find((a) => String(a).startsWith("--figma-api-key=")) || "").split("=")[1];
      if (k) out.push(k);
      if (v.env && v.env.FIGMA_API_KEY) out.push(v.env.FIGMA_API_KEY);
    }
  }
  return out;
}

// 항목별 확인. ok:false 는 서버가 거절(만료 · 취소)한 경우만 — 네트워크 오류는 '확인 못 함'으로 두고 넘긴다.
async function httpStatus(url, headers) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    return r.status;
  } catch { return 0; }
}
const rejected = (s) => s === 401 || s === 403;
const PROBES = {
  github: async (v) => httpStatus("https://api.github.com/user", { Authorization: `token ${v.GH_TOKEN}`, "User-Agent": "autopilot" }),
  atlassian: async (v) => httpStatus(`https://${v.JIRA_SITE}/rest/api/3/myself`, { Authorization: `Basic ${Buffer.from(`${v.ATLASSIAN_EMAIL}:${v.ATLASSIAN_TOKEN}`).toString("base64")}`, Accept: "application/json" }),
  figma: async (v) => httpStatus("https://api.figma.com/v1/me", { "X-Figma-Token": v.FIGMA_API_KEY }),
};

// 출처별 후보 — 앞에서부터 쓴다. 같은 값은 한 번만.
function candidates(id, penv, deps) {
  const uniq = (xs) => [...new Set(xs.filter(Boolean))];
  if (id === "github") {
    return uniq([penv.GH_TOKEN, penv.GITHUB_TOKEN]).map((t) => ({ from: "러너 환경", v: { GH_TOKEN: t } }))
      .concat({ from: "메인 gh 로그인", lazy: () => { const t = deps.ghToken(); return t ? { GH_TOKEN: t } : null; } });
  }
  if (id === "atlassian") {
    return penv.ATLASSIAN_TOKEN && penv.ATLASSIAN_EMAIL ? [{ from: "대시보드 설정", v: { ATLASSIAN_EMAIL: penv.ATLASSIAN_EMAIL, ATLASSIAN_TOKEN: penv.ATLASSIAN_TOKEN } }] : [];
  }
  if (id === "figma") {
    return uniq([penv.FIGMA_API_KEY, penv.FIGMA_ACCESS_TOKEN, penv.FIGMA_TOKEN]).map((t) => ({ from: "러너 환경", v: { FIGMA_API_KEY: t } }))
      .concat(uniq(deps.figmaConfig()).map((t) => ({ from: "메인 Claude 설정(figma MCP)", v: { FIGMA_API_KEY: t } })));
  }
  return [];
}

// 모으기. 반환: env(넘길 값), sent(이름), skipped(메인에 없음), expired(거절돼 버림), missing(필수인데 없음),
// unavailable(기기에서 못 쓰는 항목 — 에이전트 안내 · 로그용), mcpConfig(기기 claude 에 붙일 도구 설정 또는 null).
async function collectDeviceAuth(penv = process.env, deps = {}) {
  const d = { ghToken: ghAuthToken, figmaConfig: () => figmaFromMcpConfig(), probe: (id, v) => PROBES[id](v), ...deps };
  const env = {}, sent = [], skipped = [], expired = [], unavailable = [];
  for (const it of ITEMS) {
    let got = null, sawRejected = false;
    for (const c of candidates(it.id, penv, d)) {
      const v = c.lazy ? c.lazy() : c.v;
      if (!v) continue;
      const probeEnv = it.id === "atlassian" ? { ...v, JIRA_SITE: penv.JIRA_SITE } : v;
      if (it.id === "atlassian" && !penv.JIRA_SITE) { got = v; break; }
      const status = await d.probe(it.id, probeEnv);
      if (rejected(status)) { sawRejected = true; continue; }
      got = v; break;
    }
    if (it.id === "atlassian") {
      for (const k of ["JIRA_SITE", "JIRA_CLOUD_ID"]) if (penv[k]) env[k] = penv[k];
    }
    if (got) Object.assign(env, got);
    else {
      (sawRejected ? expired : skipped).push(it.label);
      unavailable.push({ label: it.label, why: sawRejected ? "만료 · 거절됨" : "메인에 없음", renew: it.renew, required: !!it.required });
    }
  }
  if (env.GH_TOKEN) {
    Object.assign(env, {
      GITHUB_TOKEN: env.GH_TOKEN,
      GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "credential.https://github.com.helper", GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "credential.https://github.com.helper", GIT_CONFIG_VALUE_1: "!f() { echo username=x-access-token; echo \"password=$GH_TOKEN\"; }; f",
    });
  }
  for (const it of ITEMS) for (const k of it.vars) if (env[k]) sent.push(k);
  return {
    env, sent, skipped, expired, unavailable,
    missing: ITEMS.filter((it) => it.required && !it.vars.some((k) => env[k])).map((it) => it.vars[0]),
    mcpConfig: env.FIGMA_API_KEY ? FIGMA_MCP : null,
  };
}

// 기기 에이전트 지시문 끝에 붙는 안내 — 못 쓰는 인증 때문에 사람 대기로 멈추지 않고 메인으로 넘기게 한다.
const NEEDS_MAIN = "NEEDS_MAIN_DEVICE:";
function deviceNote(a) {
  const lines = ["", "", "[실행 장비 인증 — 메인 디바이스가 이번 실행에 넘긴 것]",
    `  - 쓸 수 있음: ${a.sent.length ? a.sent.join(", ") : "없음"}${a.mcpConfig ? " (Figma 는 figma MCP 도구로 읽으세요)" : ""}`];
  if (a.unavailable.length) {
    lines.push(`  - 이 기기에서 못 씀: ${a.unavailable.map((u) => `${u.label}(${u.why})`).join(", ")}`);
    lines.push(`  - 위 인증이 꼭 필요해 진행할 수 없으면 '사람 작업 대기'로 두지 말고, 커밋할 것은 커밋한 뒤 마지막 줄에 '${NEEDS_MAIN} <항목 이름>' 한 줄만 쓰고 끝내세요. 러너가 메인 디바이스에서 다시 돌립니다(메인에는 claude.ai 커넥터가 있습니다).`);
  }
  lines.push("  - 토큰 값은 출력 · 커밋 · 코멘트 어디에도 쓰지 마세요.");
  return lines.join("\n");
}

// 결과 이벤트(stream-json 의 type:result)에 메인 이관 표시가 있으면 그 항목 이름을 돌려준다.
function needsMain(line) {
  let j; try { j = JSON.parse(line); } catch { return ""; }
  if (!j || j.type !== "result" || typeof j.result !== "string") return "";
  const m = j.result.match(new RegExp(`^${NEEDS_MAIN}\\s*(.+)$`, "m"));
  return m ? m[1].trim() : "";
}

module.exports = { ITEMS, NEVER, FIGMA_MCP, NEEDS_MAIN, collectDeviceAuth, figmaFromMcpConfig, deviceNote, needsMain, ghAuthToken };
