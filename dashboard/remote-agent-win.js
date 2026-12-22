// Windows 실행 장비에서 에이전트(claude) 돌리기 — bin/remote-agent 가 쓰는 PowerShell 스크립트 조각.
// 자격 증명은 표준입력 스크립트의 환경 변수로만 넘기고 기기 디스크에는 남기지 않는다.
const RS = require("./remote-shell");

const { psq, winDir } = RS;
const b64 = (s) => Buffer.from(String(s), "utf8").toString("base64");
const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";

// $HOME 아래 상대 경로(역슬래시) — 작업 폴더 · 상태 파일 위치
function agentRel(device, key) { return winDir(`${device.workDir || "autopilot-worker"}/agent/${key}/repos`); }

// 보내기 전 정리 — rsync --delete 대신. git 이 무시하지 않는 파일과 .git 만 지우고, 설치 · 빌드 결과(node_modules · target 등)는 남긴다.
function cleanScript(relDir) {
  return [
    `$d=Join-Path $HOME ${psq(winDir(relDir))}`,
    "if(Test-Path (Join-Path $d '.git')){",
    "  $l=(& git -C $d ls-files -z --cached --others --exclude-standard) -join \"`n\"",
    "  foreach($f in ($l -split \"`0\")){ $f=$f.Trim(\"`n\"); if($f){ Remove-Item -LiteralPath (Join-Path $d $f) -Force -ErrorAction SilentlyContinue } }",
    "  Remove-Item -LiteralPath (Join-Path $d '.git') -Recurse -Force -ErrorAction SilentlyContinue",
    "}",
    "$global:LASTEXITCODE=0",
    "",
  ].join("\n");
}

// 되돌리기 1 — 기기 폴더에서 보낼 목록(git 이 무시하지 않는 실제 파일 + .git)을 폴더 옆 파일로 적는다.
// tar 출력은 바이너리라 PowerShell 을 거치면 깨진다 — 묶기는 tarOutCommand(cmd.exe)가 한다.
function listFile(relDir) { return `${winDir(relDir)}.aw-list.txt`; }
function listScript(relDir) {
  return [
    `$d=Join-Path $HOME ${psq(winDir(relDir))}`,
    "Set-Location $d -ErrorAction Stop",
    "$fs=@(& git -c core.quotePath=false ls-files --cached --others --exclude-standard | Where-Object { $_ -and (Test-Path -LiteralPath $_) }) + '.git'",
    `[IO.File]::WriteAllLines((Join-Path $HOME ${psq(listFile(relDir))}),[string[]]$fs,(New-Object System.Text.UTF8Encoding $false))`,
    "$global:LASTEXITCODE=0",
    "",
  ].join("\n");
}
// 되돌리기 2 — cmd.exe(Windows OpenSSH 기본 셸)에서 목록대로 tar 를 표준출력으로.
function tarOutCommand(relDir) {
  const w = winDir(relDir).replace(/"/g, ""), l = listFile(relDir).replace(/"/g, "");
  return `cmd /d /c "cd /d "%USERPROFILE%\\${w}" && tar -cf - -T "%USERPROFILE%\\${l}""`;
}

// PowerShell 5.1 은 네이티브 인자 안의 " 를 이스케이프하지 않는다 — 미리 \" 로 바꿔 둔다.
function nativeArg(a) { return String(a).replace(/\\(?=\\*")/g, "\\\\").replace(/"/g, '\\"'); }

// 에이전트 실행기(.aw-agent.ps1) — 비밀 없음. 프롬프트 파일을 claude 표준입력으로.
function runnerPs1(args) {
  return [
    "$u=New-Object System.Text.UTF8Encoding $false",
    "[Console]::InputEncoding=$u; [Console]::OutputEncoding=$u; $OutputEncoding=$u",
    `$a=@(${args.map((x) => psq(nativeArg(x))).join(",")})`,
    "Get-Content -Raw -Encoding UTF8 (Join-Path $PSScriptRoot '.prompt') | & claude @a",
    "exit $LASTEXITCODE",
    "",
  ].join("\n");
}

// 표준입력으로 보내는 실행 스크립트. 실행기는 별도 powershell 이고, 그 명령줄 끝의 aw-job 태그로 부하 수집 · 중지가 이 작업을 찾는다.
function runScript({ rel, env, prompt, args, key, jobId }) {
  return [
    "$ErrorActionPreference='Continue'",
    RS.WIN_PATH,
    ...Object.entries(env).map(([k, v]) => `$env:${k}=${psq(v)}`),
    // 기기 git 은 실행 비트 · 줄바꿈을 건드리지 않는다(메인으로 되돌릴 때 모드 · CRLF 변경이 섞이지 않게). 설정 파일은 그대로 둔다.
    "$env:GIT_CONFIG_COUNT='2'; $env:GIT_CONFIG_KEY_0='core.fileMode'; $env:GIT_CONFIG_VALUE_0='false'; $env:GIT_CONFIG_KEY_1='core.autocrlf'; $env:GIT_CONFIG_VALUE_1='false'",
    `if(Test-Path ${psq(GIT_BASH)}){ $env:CLAUDE_CODE_GIT_BASH_PATH=${psq(GIT_BASH)} }`,
    `$d=Join-Path $HOME ${psq(rel)}`,
    "New-Item -ItemType Directory -Force $d | Out-Null",
    "Set-Location $d -ErrorAction Stop",
    "$p=Split-Path $d -Parent",
    `[IO.File]::WriteAllText((Join-Path $p '.prompt'),[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(prompt)}')),(New-Object System.Text.UTF8Encoding $false))`,
    `[IO.File]::WriteAllText((Join-Path $p '.aw-agent.ps1'),[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(runnerPs1(args))}')),(New-Object System.Text.UTF8Encoding $true))`,
    "Set-Content -Path (Join-Path $p '.aw-agent.pid') -Value $PID",
    `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $p '.aw-agent.ps1') ${psq(`aw-job:agent/${key}/${jobId}`)}`,
    "$global:LASTEXITCODE=$LASTEXITCODE",
    "",
  ].join("\n");
}

// 시작 감시 — spawnedAt(ms) 무렵 뜬 부트스트랩 powershell 중 자식이 없는 것(스크립트를 아직 못 받은 셸)과 그 cmd 를 끝낸다.
// 실행기까지 간 작업은 .aw-agent.ps1 자식이 있으므로 건드리지 않는다.
function stalledBootKillScript(spawnedAt) {
  return [
    `$t=[DateTimeOffset]::FromUnixTimeMilliseconds(${Number(spawnedAt)}).LocalDateTime`,
    "$all=@(Get-CimInstance Win32_Process)",
    `$hit=@($all | Where-Object { $_.Name -eq 'powershell.exe' -and $_.ProcessId -ne $PID -and $_.CommandLine -like ${psq(`*${RS.PS_MARK}*`)} -and $_.CreationDate -ge $t.AddSeconds(-5) -and $_.CreationDate -le $t.AddSeconds(20) })`,
    "foreach($h in $hit){ if(-not ($all | Where-Object { $_.ParentProcessId -eq $h.ProcessId -and $_.Name -ne 'conhost.exe' })){ Stop-Process -Id $h.ProcessId -Force -ErrorAction SilentlyContinue; $c=$all | Where-Object { $_.ProcessId -eq $h.ParentProcessId -and $_.Name -eq 'cmd.exe' }; if($c){ Stop-Process -Id $c.ProcessId -Force -ErrorAction SilentlyContinue } } }",
    "$global:LASTEXITCODE=0",
    "",
  ].join("\n");
}

function stopScript(key) { return RS.winStopScript({ project: "agent", key }); }

// 에이전트 준비(설치 · 설정 · 시험 실행). 메인 Claude 설정 중 권한 · 자동 모드만 옮긴다.
function prepareScript({ settingsJson, globalMd, token }) {
  const write = (file, text) => `[IO.File]::WriteAllText((Join-Path $HOME ${psq(file)}),[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(text)}')),(New-Object System.Text.UTF8Encoding $false))`;
  return [
    "function step($n){ \"@@step $n\" }",
    "step claude",
    "if(-not (Get-Command claude -ErrorAction SilentlyContinue)){ irm https://claude.ai/install.ps1 | iex; $env:Path=\"$HOME\\.local\\bin;$env:Path\" }",
    "claude --version 2>&1 | Select-Object -First 1",
    "step gh",
    "if(-not (Get-Command gh -ErrorAction SilentlyContinue)){ winget install --id GitHub.cli -e --silent --scope machine --accept-package-agreements --accept-source-agreements --disable-interactivity 2>&1 | Select-Object -Last 2; $env:Path=\"$env:Path;C:\\Program Files\\GitHub CLI\" }",
    "gh --version 2>&1 | Select-Object -First 1",
    "step gitbash",
    `if(Test-Path ${psq(GIT_BASH)}){ 'git-bash ok' } else { 'git-bash 없음 — Git for Windows 를 설치하세요' }`,
    "step settings",
    "New-Item -ItemType Directory -Force (Join-Path $HOME '.claude') | Out-Null",
    write(".claude\\settings.json", settingsJson),
    ...(globalMd ? [write(".claude\\CLAUDE.md", globalMd)] : []),
    "'settings ok'",
    ...(token ? [
      "step smoke",
      `$env:CLAUDE_CODE_OAUTH_TOKEN=${psq(token)}`,
      `if(Test-Path ${psq(GIT_BASH)}){ $env:CLAUDE_CODE_GIT_BASH_PATH=${psq(GIT_BASH)} }`,
      // 빈 입력을 넘기지 않으면 SSH 표준 입력을 기다리며 멈춘다.
      "'' | claude -p '한 단어로만 답하세요: OK' 2>&1 | Select-Object -Last 3",
    ] : []),
    "$global:LASTEXITCODE=0",
    "",
  ].join("\n");
}

module.exports = { agentRel, cleanScript, listScript, listFile, tarOutCommand, runScript, runnerPs1, nativeArg, stopScript, stalledBootKillScript, prepareScript, GIT_BASH };
