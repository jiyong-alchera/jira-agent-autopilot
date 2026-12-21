// 레포가 빌드 · 테스트에 쓰는 도구를 레포 파일에서 읽고(감지), 실행 장비에 그 도구를 까는 스크립트를 만든다(레시피).
// 감지는 GitHub 트리 한 번 + 버전 파일 몇 개만 읽는다. 로컬 clone 이 없어도 된다.
const { execFile } = require("child_process");

const SKIP_DIR = /(^|\/)(node_modules|vendor|\.git|dist|build|out|target|third_party|\.venv|venv|Pods|DerivedData|__pycache__)(\/|$)/;
const MAX_DEPTH = 4;

const major = (v) => { const m = String(v || "").match(/(\d+)/); return m ? m[1] : null; };
const minor = (v) => { const m = String(v || "").match(/(\d+)\.(\d+)/); return m ? `${m[1]}.${m[2]}` : null; };

function add(tc, name, version, from) {
  const t = tc[name] || (tc[name] = { versions: [], from: [] });
  if (version && !t.versions.includes(String(version))) t.versions.push(String(version));
  if (from && !t.from.includes(from) && t.from.length < 6) t.from.push(from);
}

// 어떤 파일을 읽어야 버전을 알 수 있는지
function filesToRead(paths, { forLlm = false } = {}) {
  const core = paths.filter((p) => /(^|\/)(go\.mod|\.nvmrc|\.node-version|package\.json|pom\.xml|pyproject\.toml|\.python-version|build\.gradle(\.kts)?|\.tool-versions)$/.test(p)).slice(0, 30);
  if (!forLlm) return core;
  const extra = paths.filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p) || /(^|\/)Dockerfile[^/]*$/.test(p) || /^(Makefile|README\.md|CLAUDE\.md|AGENTS\.md)$/.test(p)).slice(0, 14);
  return [...new Set([...core, ...extra])];
}

// paths: 레포 안 파일 경로 목록, contents: { 경로: 내용 }
function detect(paths, contents = {}) {
  const tc = {};
  const ps = paths.filter((p) => !SKIP_DIR.test(p) && p.split("/").length <= MAX_DEPTH + 1);
  const base = (p) => p.split("/").pop();
  for (const p of ps) {
    const b = base(p);
    const c = contents[p];
    if (b === "go.mod") add(tc, "go", c && minor((c.match(/^go\s+(\S+)/m) || [])[1]), p);
    else if (b === ".nvmrc" || b === ".node-version") add(tc, "node", c && major(c), p);
    else if (b === "package.json") {
      let j = null; try { j = c ? JSON.parse(c) : null; } catch {}
      add(tc, "node", j && j.engines && j.engines.node ? major(j.engines.node) : null, p);
      const pm = j && j.packageManager ? String(j.packageManager) : "";
      if (pm.startsWith("pnpm@")) add(tc, "pnpm", major(pm.slice(5)), p);
      else if (pm.startsWith("yarn@")) add(tc, "yarn", major(pm.slice(5)), p);
      const deps = j ? { ...(j.dependencies || {}), ...(j.devDependencies || {}) } : {};
      if (deps["@playwright/test"] || deps.playwright) add(tc, "playwright", null, p);
    } else if (b === "pnpm-lock.yaml") add(tc, "pnpm", null, p);
    else if (b === "yarn.lock") add(tc, "yarn", null, p);
    else if (/^playwright\.config\.(t|j|mj|cj)s$/.test(b)) add(tc, "playwright", null, p);
    else if (b === "pom.xml") {
      const v = c && ((c.match(/<maven\.compiler\.release>\s*(\d+)/) || c.match(/<java\.version>\s*(\d+)/) || c.match(/<release>\s*(\d+)\s*<\/release>/) || c.match(/<maven\.compiler\.target>\s*(?:1\.)?(\d+)/) || [])[1]);
      add(tc, "java", v || null, p); add(tc, "maven", null, p);
    } else if (/^build\.gradle(\.kts)?$/.test(b)) {
      const v = c && ((c.match(/jvmToolchain\s*\(\s*(\d+)/) || c.match(/JavaVersion\.VERSION_(?:1_)?(\d+)/) || c.match(/jvmTarget\s*=\s*["'](?:1\.)?(\d+)/) || [])[1]);
      add(tc, "java", v || null, p);
      if (c && /com\.android\.(application|library)|id\s*\(?\s*["']com\.android/.test(c)) {
        add(tc, "android-sdk", c && ((c.match(/compileSdk(?:Version)?\s*=?\s*(\d+)/) || [])[1]) || null, p);
      }
      add(tc, "gradle", null, p);
    } else if (b === "pyproject.toml") {
      const rp = c && (c.match(/requires-python\s*=\s*["']([^"']+)["']/) || [])[1];
      add(tc, "python", rp ? minor(rp) : null, p);
    } else if (b === ".python-version") add(tc, "python", c && minor(c), p);
    else if (/^requirements.*\.txt$/.test(b)) add(tc, "python", null, p);
    else if (b === "uv.lock") add(tc, "uv", null, p);
    else if (/^Dockerfile/.test(b)) add(tc, "docker", null, p);
    else if (/^(docker-)?compose.*\.ya?ml$/.test(b)) { add(tc, "docker", null, p); add(tc, "docker-compose", null, p); }
    else if (b === "Package.swift" || /\.xcodeproj\/project\.pbxproj$/.test(p) || b === "Podfile") { add(tc, "xcode", null, p); if (b === "Podfile") add(tc, "cocoapods", null, p); }
    else if (b === "Cargo.toml") add(tc, "rust", null, p);
    else if (/\.csproj$/.test(b)) add(tc, "dotnet", null, p);
  }
  for (const t of Object.values(tc)) t.versions.sort((a, b) => parseFloat(b) - parseFloat(a));
  return tc;
}

// ----- LLM 분석 -----
const TOOL_NAMES = ["node", "pnpm", "yarn", "playwright", "go", "java", "maven", "gradle", "android-sdk", "python", "uv", "docker", "docker-compose", "xcode", "cocoapods", "rust", "dotnet"];
const clip = (s, n) => (s.length > n ? s.slice(0, n) + "\n…(생략)" : s);

function analysisPrompt({ repo, paths, contents, hints }) {
  const tree = paths.filter((p) => !SKIP_DIR.test(p) && p.split("/").length <= 3).slice(0, 400).join("\n");
  const files = Object.entries(contents).map(([p, c]) => `--- ${p}\n${clip(String(c), /README|CLAUDE|AGENTS/.test(p) ? 2500 : 4000)}`).join("\n\n");
  return `다음은 GitHub 레포 ${repo.name}(${repo.url}, 브랜치 ${repo.baseBranch || "main"})의 파일 목록 일부와 빌드 관련 파일입니다.
이 레포를 사내 실행 장비에서 '빌드 · 단위 테스트 · E2E 테스트'까지 돌리려면 장비에 미리 설치해야 하는 도구와 버전을 정리하세요.

규칙:
- 도구 이름은 다음 중에서만 고르세요: ${TOOL_NAMES.join(", ")}
- 버전은 레포가 요구하는 것만 적습니다(node/java 는 주 버전 "22", go/python 은 "1.26"·"3.12" 형식). 근거가 없으면 빈 배열.
- 근거는 파일 경로와 한 줄 이유로. 추측이면 '추측'이라고 쓰세요.
- 레포 안에서 실행 때 자동으로 받는 것(npm 패키지, go 모듈, maven 의존성, playwright 브라우저)은 설치 목록이 아니라 notes 에 적으세요. 단 playwright 를 쓰면 "playwright" 도구는 넣으세요.
- CI 워크플로(.github/workflows)의 setup-* 버전과 Dockerfile 의 베이스 이미지 버전을 우선 근거로 삼으세요.
- 출력은 아래 JSON 한 개만. 앞뒤 설명 · 코드펜스 금지.
{"tools":{"<도구>":{"versions":["<버전>"],"why":"<근거>"}},"notes":"<설치 외에 알아 둘 점, 한두 문장>"}

[규칙 기반 1차 감지 — 참고용, 틀릴 수 있음]
${JSON.stringify(Object.fromEntries(Object.entries(hints || {}).map(([k, v]) => [k, v.versions])))}

[파일 목록(깊이 3까지)]
${tree}

[파일 내용]
${files}`;
}

function parseAnalysis(text) {
  const s = String(text || "");
  const i = s.indexOf("{"), j = s.lastIndexOf("}");
  if (i < 0 || j <= i) throw new Error("LLM 응답에서 JSON 을 찾지 못했습니다");
  const o = JSON.parse(s.slice(i, j + 1));
  const tc = {};
  for (const [k, v] of Object.entries((o && o.tools) || {})) {
    const name = String(k).toLowerCase();
    if (!TOOL_NAMES.includes(name)) continue;
    const vers = (Array.isArray(v && v.versions) ? v.versions : []).map((x) => String(x).trim()).filter((x) => /^\d+(\.\d+){0,2}$/.test(x)).slice(0, 4);
    tc[name] = { versions: vers.sort((a, b) => parseFloat(b) - parseFloat(a)), from: v && v.why ? [String(v.why).slice(0, 200)] : [] };
  }
  return { toolchain: tc, notes: String((o && o.notes) || "").slice(0, 600) };
}

async function collectGithub(repo, { token, gh = ghJson, forLlm = true } = {}) {
  const or = ownerRepo(repo.url);
  if (!or) throw new Error(`GitHub 주소가 아닙니다: ${repo.url}`);
  const env = token ? { GH_TOKEN: token } : {};
  const ref = encodeURIComponent(repo.baseBranch || "main");
  const tree = await gh([`repos/${or}/git/trees/${ref}?recursive=1`], env);
  const paths = (tree.tree || []).filter((t) => t.type === "blob").map((t) => t.path);
  const contents = {};
  for (const p of filesToRead(paths.filter((x) => !SKIP_DIR.test(x) && x.split("/").length <= MAX_DEPTH + 1), { forLlm })) {
    try { const f = await gh([`repos/${or}/contents/${p.split("/").map(encodeURIComponent).join("/")}?ref=${ref}`], env); contents[p] = Buffer.from(f.content || "", "base64").toString("utf8"); } catch {}
  }
  return { paths, contents, truncated: !!tree.truncated };
}

// llm(prompt) → 텍스트. 실패하면 규칙 기반 결과로 남기고 사유를 기록한다.
async function analyzeRepo(repo, { token, gh, llm }) {
  const { paths, contents, truncated } = await collectGithub(repo, { token, gh, forLlm: true });
  const hints = detect(paths, contents);
  const base = { analyzedAt: new Date().toISOString(), ref: repo.baseBranch || "main", files: paths.length, truncated, url: repo.url };
  if (!llm) return { ...base, method: "rules", toolchain: hints, notes: "" };
  try {
    const out = parseAnalysis(await llm(analysisPrompt({ repo, paths, contents, hints })));
    return { ...base, method: "llm", toolchain: out.toolchain, notes: out.notes, hints };
  } catch (e) {
    return { ...base, method: "rules", toolchain: hints, notes: "", error: `LLM 분석 실패 — 규칙 기반 결과 사용: ${e.message}` };
  }
}

// 사람이 더하는 도구: "docker, python@3.12, -playwright"(앞에 - 면 뺌)
function applyExtra(tc, extra) {
  const out = JSON.parse(JSON.stringify(tc || {}));
  for (const raw of String(extra || "").split(/[,\s]+/).filter(Boolean)) {
    const m = raw.match(/^(-?)([a-z0-9-]+)(?:@([\d.]+))?$/i);
    if (!m) continue;
    const name = m[2].toLowerCase();
    if (m[1]) { delete out[name]; continue; }
    add(out, name, m[3] || null, "수동");
  }
  return out;
}

function merge(list) {
  const out = {};
  for (const tc of list) for (const [k, v] of Object.entries(tc || {})) { for (const ver of v.versions.length ? v.versions : [null]) add(out, k, ver, null); }
  for (const t of Object.values(out)) { t.versions.sort((a, b) => parseFloat(b) - parseFloat(a)); delete t.from; }
  return out;
}

// 감지한 도구 → 기기 매칭 능력(tool:<probe 이름>)
const CAP = { go: "tool:go", node: "tool:node", pnpm: "tool:corepack", yarn: "tool:corepack", java: "tool:java", maven: "tool:mvn", python: "tool:python3", uv: "tool:uv",
  docker: "tool:docker", "docker-compose": "tool:docker", "android-sdk": "tool:sdkmanager", xcode: "tool:xcodebuild", cocoapods: "tool:pod", rust: "tool:cargo", dotnet: "tool:dotnet" };
const needsOf = (tc) => [...new Set(Object.keys(tc || {}).map((k) => CAP[k]).filter(Boolean))];

// ----- GitHub 에서 감지 -----
function ghJson(args, env) {
  return new Promise((resolve, reject) => execFile("gh", ["api", ...args], { env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, timeout: 60000 }, (e, out, err) => {
    if (e) return reject(new Error(String(err || e.message).trim().split("\n").pop()));
    try { resolve(JSON.parse(out)); } catch (x) { reject(x); }
  }));
}
const ownerRepo = (url) => { const m = String(url || "").match(/github\.com[:/]([^/]+)\/([^/.\s]+?)(?:\.git)?\/?$/); return m ? `${m[1]}/${m[2]}` : null; };

async function detectGithub(repo, opts = {}) {
  const c = await collectGithub(repo, { ...opts, forLlm: false });
  return { toolchain: detect(c.paths, c.contents), detectedAt: new Date().toISOString(), ref: repo.baseBranch || "main", files: c.paths.length, truncated: c.truncated };
}

// ----- macOS 설치 스크립트(brew) -----
// 지원하지 않는 도구는 건너뛰고 이유를 남긴다. 이미 있으면 그대로 둔다. sudo 는 쓰지 않는다.
function macInstallScript(tc, { workDir = "autopilot-worker" } = {}) {
  const T = `$HOME/${workDir}/tools`;
  const L = [
    "set -u",
    'export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_ENV_HINTS=1 NONINTERACTIVE=1',
    `mkdir -p "${T}/bin"`,
    `ENVF="${T}/env.sh"; : > "$ENVF.new"`,
    'FAIL=0',
    'step() { echo "@@step $1"; }',
    'ok() { echo "@@ok $1 ${2:-}"; }',
    'bad() { echo "@@fail $1 ${2:-}"; FAIL=1; }',
    'skip() { echo "@@skip $1 ${2:-}"; }',
    'command -v brew >/dev/null 2>&1 || { echo "@@fail brew Homebrew 가 없습니다 — 사람이 한 번 설치해야 합니다(https://brew.sh)"; exit 3; }',
    'binst() { brew list --versions "$1" >/dev/null 2>&1 || brew install --quiet "$1" </dev/null; }',
    'cinst() { brew list --cask --versions "$1" >/dev/null 2>&1 || brew install --cask --quiet "$1" </dev/null; }',
    `lnk() { ln -sf "$1" "${T}/bin/$(basename "$1")"; }`,
  ];
  const has = (k) => !!tc[k];
  const top = (k, def) => (tc[k] && tc[k].versions[0]) || def;
  if (has("node") || has("pnpm") || has("yarn") || has("playwright")) {
    const n = major(top("node", "22")) || "22";
    L.push(`step node; if binst node@${n} || binst node; then P=$(brew --prefix node@${n} 2>/dev/null || brew --prefix node); for b in node npm npx corepack; do [ -x "$P/bin/$b" ] && lnk "$P/bin/$b"; done; ok node "$("${T}/bin/node" -v)"; else bad node "brew install node@${n} 실패"; fi`);
    if (has("pnpm") || has("yarn")) L.push(`step corepack; if "${T}/bin/corepack" enable --install-directory "${T}/bin" 2>/dev/null || { binst corepack && corepack enable --install-directory "${T}/bin"; }; then echo 'export COREPACK_ENABLE_DOWNLOAD_PROMPT=0' >> "$ENVF.new"; ok corepack "pnpm · yarn 은 레포 packageManager 버전으로"; else bad corepack "corepack enable 실패"; fi`);
  }
  if (has("go")) L.push(`step go; if binst go; then ok go "$(go version | awk '{print $3}') · go.mod 의 toolchain 은 go 가 받음"; else bad go "brew install go 실패"; fi`);
  if (has("java") || has("maven") || has("gradle") || has("android-sdk")) {
    const vs = (tc.java && tc.java.versions.length ? tc.java.versions : ["21"]).map(major);
    const j = vs[0];
    for (const v of vs) L.push(`step java${v}; if binst openjdk@${v} || { [ "${v}" = "$(brew info --json=v2 openjdk 2>/dev/null | /usr/bin/python3 -c 'import json,sys;print(json.load(sys.stdin)["formulae"][0]["versions"]["stable"].split(".")[0])' 2>/dev/null)" ] && binst openjdk; }; then ok java${v} "openjdk ${v}"; else bad java${v} "openjdk@${v} 를 찾지 못함"; fi`);
    L.push(`JH=$(brew --prefix openjdk@${j} 2>/dev/null || brew --prefix openjdk 2>/dev/null); [ -d "$JH/libexec/openjdk.jdk/Contents/Home" ] && { echo "export JAVA_HOME=\\"$JH/libexec/openjdk.jdk/Contents/Home\\"" >> "$ENVF.new"; for b in java javac jar; do lnk "$JH/bin/$b"; done; }`);
  }
  if (has("maven")) L.push(`step maven; if binst maven; then lnk "$(brew --prefix maven)/bin/mvn"; ok maven "$(brew list --versions maven)"; else bad maven "brew install maven 실패"; fi`);
  if (has("python") || has("uv")) {
    L.push(`step uv; if binst uv; then ok uv "$(uv --version)"; else bad uv "brew install uv 실패"; fi`);
    for (const v of (tc.python && tc.python.versions.length ? tc.python.versions : ["3.12"])) L.push(`step python${v}; if uv python install ${v} >/dev/null 2>&1 || binst python@${v}; then ok python${v} "uv python ${v}"; else bad python${v} "python ${v} 설치 실패"; fi`);
    L.push(`[ -x "$(brew --prefix python@3.12 2>/dev/null)/bin/python3.12" ] && ln -sf "$(brew --prefix python@3.12)/bin/python3.12" "${T}/bin/python3"`);
  }
  if (has("docker") || has("docker-compose")) {
    L.push(`step docker; if binst docker && binst docker-compose && binst docker-buildx && binst colima; then mkdir -p "$HOME/.docker"; /usr/bin/python3 - <<'PY'
import json, os
p = os.path.expanduser("~/.docker/config.json")
try: c = json.load(open(p))
except Exception: c = {}
d = c.setdefault("cliPluginsExtraDirs", [])
for x in ["/opt/homebrew/lib/docker/cli-plugins"]:
    if x not in d: d.append(x)
json.dump(c, open(p, "w"), indent=2)
PY
  colima status >/dev/null 2>&1 || colima start --cpu 4 --memory 8 --disk 100 >/dev/null 2>&1; brew services start colima >/dev/null 2>&1; if docker info >/dev/null 2>&1; then ok docker "colima · $(docker --version | awk '{print $3}' | tr -d ,) · compose $(docker compose version --short 2>/dev/null)"; else bad docker "colima 는 깔렸지만 docker 데몬에 닿지 않음"; fi; else bad docker "brew install docker · colima 실패"; fi`);
  }
  if (has("android-sdk")) {
    const sdk = (tc["android-sdk"].versions[0]) || "34";
    L.push(`step android-sdk; if cinst android-commandlinetools; then SDK="$(brew --prefix)/share/android-commandlinetools"; export ANDROID_HOME="$SDK" JAVA_HOME="\${JH:-}/libexec/openjdk.jdk/Contents/Home"; yes 2>/dev/null | sdkmanager --licenses >/dev/null 2>&1; if sdkmanager "platform-tools" "platforms;android-${sdk}" "build-tools;${sdk}.0.0" >/dev/null 2>&1; then echo "export ANDROID_HOME=\\"$SDK\\" ANDROID_SDK_ROOT=\\"$SDK\\"" >> "$ENVF.new"; lnk "$(command -v sdkmanager)"; ok android-sdk "platform ${sdk}"; else bad android-sdk "sdkmanager 설치 실패"; fi; else bad android-sdk "brew install --cask android-commandlinetools 실패"; fi`);
  }
  if (has("xcode")) L.push(`step xcode; if xcodebuild -version >/dev/null 2>&1; then ok xcode "$(xcodebuild -version | head -1)"; else bad xcode "Xcode 가 없거나 라이선스 동의 전 — 사람이 그 맥에서 설치 · 동의해야 합니다"; fi`);
  if (has("cocoapods")) L.push(`step cocoapods; if binst cocoapods; then ok cocoapods "$(pod --version 2>/dev/null)"; else bad cocoapods "brew install cocoapods 실패"; fi`);
  if (has("playwright")) L.push(`skip playwright "브라우저는 레포마다 실행 때 npx playwright install 로 받습니다"`);
  if (has("rust")) L.push(`step rust; if binst rust; then ok rust "$(cargo --version)"; else bad rust "brew install rust 실패"; fi`);
  if (has("dotnet")) L.push(`skip dotnet "dotnet SDK 는 설치에 관리자 비밀번호가 필요해 자동 설치하지 않습니다"`);
  if (has("gradle")) L.push(`skip gradle "레포의 gradlew 를 씁니다"`);
  L.push('mv "$ENVF.new" "$ENVF"', 'echo "@@done $FAIL"', 'exit $FAIL', "");
  return L.join("\n");
}

module.exports = { detect, filesToRead, applyExtra, merge, needsOf, detectGithub, collectGithub, analyzeRepo, analysisPrompt, parseAnalysis, ownerRepo, macInstallScript, CAP, TOOL_NAMES };
