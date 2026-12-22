// 기기 플랫폼별 원격 명령. mac · linux 는 `sh -s` 에 스크립트를 표준입력으로, windows 는 PowerShell 부트스트랩이
// 표준입력(UTF-8)의 스크립트를 읽어 실행한다. 명령줄 길이 제한(cmd.exe 8191자)을 피하려고 본문은 늘 표준입력으로 보낸다.

// Windows OpenSSH 의 기본 셸은 cmd.exe — 거기서 powershell 을 띄운다.
const BOOT = [
  "$ErrorActionPreference='Continue'",
  "$ProgressPreference='SilentlyContinue'",
  "$u=New-Object System.Text.UTF8Encoding $false",
  "[Console]::InputEncoding=$u; [Console]::OutputEncoding=$u; $OutputEncoding=$u",
  "$s=[Console]::In.ReadToEnd()",
  "$global:LASTEXITCODE=0",
  "& ([ScriptBlock]::Create($s))",
  "exit $global:LASTEXITCODE",
].join("; ");
const BOOT_B64 = Buffer.from(BOOT, "utf16le").toString("base64");
const PS_ARGS = ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", BOOT_B64];
// 부하 수집이 자기 자신(수집용 셸)을 빼는 데 쓴다.
const PS_MARK = BOOT_B64.slice(0, 24);

const isWindows = (d) => (d && (d.platform === "windows" || (d.specs && d.specs.os === "windows")));

// [ssh 뒤에 붙일 원격 명령 인자]
function shellArgs(d) { return isWindows(d) ? PS_ARGS.slice() : ["sh", "-s"]; }

const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;
const winDir = (dir) => String(dir).replace(/\//g, "\\");

// 처음 붙을 때 플랫폼을 알아낸다. uname 이 되면 posix, 아니면 PowerShell 로 Windows 확인.
async function detectPlatform(exec, sshArgs) {
  const a = await exec("ssh", sshArgs.concat(["uname", "-s"]), { timeout: 20000 });
  const k = String(a.stdout || "").trim().toLowerCase();
  if (a.code === 0 && /^(darwin|linux)/.test(k)) return { platform: k.startsWith("darwin") ? "mac" : "linux" };
  // Git for Windows · MSYS · Cygwin 의 uname 이 PATH 에 있는 Windows
  if (a.code === 0 && /^(mingw|msys|cygwin|windows)/.test(k)) return { platform: "windows" };
  const b = await exec("ssh", sshArgs.concat(PS_ARGS), { input: "[Environment]::OSVersion.Platform", timeout: 30000 });
  if (b.code === 0 && /win32nt/i.test(String(b.stdout))) return { platform: "windows" };
  const msg = String(b.stderr || a.stderr || b.stdout || a.stdout || "").trim().split("\n").slice(-3).join(" / ");
  return { platform: null, error: msg || "플랫폼을 알 수 없습니다" };
}

// 사양 수집(PowerShell). 출력 형식은 sh 판(PROBE_SCRIPT)과 같은 key=value.
const WIN_TOOLS = ["node", "npm", "corepack", "pnpm", "git", "gh", "go", "java", "mvn", "python", "uv", "docker", "dotnet", "cargo", "claude", "winget", "scoop", "choco", "nvidia-smi"];
// sshd 는 서비스가 뜰 때의 Path 를 물려주므로, 그 뒤 설치한 도구(winget 등)는 레지스트리에서 다시 읽어야 보인다.
const WIN_PATH = [
  "$env:Path=(@($env:Path,[Environment]::GetEnvironmentVariable('Path','Machine'),[Environment]::GetEnvironmentVariable('Path','User')) -join ';')",
  "$tb=Join-Path $HOME 'autopilot-worker\\tools'",
  "$env:Path=\"$tb\\bin;$HOME\\scoop\\shims;$HOME\\.local\\bin;$env:Path\"",
  "if(Test-Path \"$tb\\env.ps1\"){ . \"$tb\\env.ps1\" }",
].join("\n");
const PROBE_PS1 = `
$ErrorActionPreference='SilentlyContinue'
${WIN_PATH}
"os=windows"
$a=$env:PROCESSOR_ARCHITECTURE; "arch=" + $(if($a -eq 'ARM64'){'arm64'}elseif($a -eq 'AMD64'){'x64'}else{$a})
"hostname=$env:COMPUTERNAME"
$o=Get-CimInstance Win32_OperatingSystem
"osVersion=$($o.Caption) $($o.Version)"
"cpus=$([Environment]::ProcessorCount)"
"memBytes=$([int64]$o.TotalVisibleMemorySize*1024)"
Get-CimInstance Win32_VideoController | Where-Object { $_.Name -notmatch 'Microsoft|Basic Display|Remote' } | ForEach-Object { "gpu=$($_.Name)" }
"diskFreeBytes=$((Get-Item $HOME).PSDrive.Free)"
foreach($t in @(${WIN_TOOLS.map((t) => `'${t}'`).join(",")})){
  if(!(Get-Command $t -ErrorAction SilentlyContinue)){ continue }
  $global:LASTEXITCODE=0
  $v = switch($t){ 'go'{ go version 2>&1 } 'java'{ cmd /c "java -version 2>&1" } 'docker'{ docker version --format 'docker {{.Server.Version}}' 2>&1 } 'nvidia-smi'{ nvidia-smi --query-gpu=name --format=csv,noheader 2>&1 } 'scoop'{ 'scoop' } 'winget'{ winget --version 2>&1 } default{ & $t --version 2>&1 } }
  if($LASTEXITCODE -ne 0){ continue }
  $line = (($v | Select-Object -First 1) -as [string]); if(!$line){ continue }
  $name = if($t -eq 'python'){'python3'}else{$t}
  "tool.$name=$($line.Trim())"
}
"probe=ok"
`;

// 1분 지표(PowerShell). Windows 에는 load 평균이 없어 CPU 사용률 × 코어로 대신한다. 프로세스별 CPU 는 0(비싸서 안 잰다).
const METRICS_PS1 = `
$ErrorActionPreference='SilentlyContinue'
$n=[Environment]::ProcessorCount
$c=[math]::Round((Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average,1)
"cpu=$c"
$l=[math]::Round($c*$n/100,2); "load1=$l"; "load5=$l"; "load15=$l"
$o=Get-CimInstance Win32_OperatingSystem; $t=[double]$o.TotalVisibleMemorySize; $f=[double]$o.FreePhysicalMemory
if($t -gt 0){ "mem=$([math]::Round(($t-$f)*100/$t,1))"; "memFree=$([math]::Round($f*100/$t))"; "memTotalBytes=$([int64]($t*1024))" }
"cores=$n"
$pf=Get-CimInstance Win32_PageFileUsage | Measure-Object -Property AllocatedBaseSize,CurrentUsage -Sum
$pt=($pf | Where-Object Property -eq 'AllocatedBaseSize').Sum; $pu=($pf | Where-Object Property -eq 'CurrentUsage').Sum
if($pt){ "swap=total = $($pt)M  used = $($pu)M  free = $($pt-$pu)M" }
if(Get-Command nvidia-smi -ErrorAction SilentlyContinue){ nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>$null | ForEach-Object { "gpu=" + ($_ -replace ' ','') } }
$dr=(Get-Item $HOME).PSDrive; $tot=[double]$dr.Used+[double]$dr.Free; if($tot -gt 0){ "disk=$([math]::Round($dr.Used*100/$tot))" }
$ps=Get-CimInstance Win32_Process
"jobs=$(@($ps | Where-Object { $_.CommandLine -like '*aw-job:*' }).Count)"
"metrics=ok"
"@@ps"
$now=Get-Date
$pc=@{}; try { Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction Stop | ForEach-Object { if($_.IDProcess -gt 0){ $pc[[int]$_.IDProcess]=[int]$_.PercentProcessorTime } } } catch {}
foreach($p in $ps){
  $e=0; if($p.CreationDate){ $e=[int]($now-$p.CreationDate).TotalSeconds }
  $et='{0}-{1:00}:{2:00}:{3:00}' -f [math]::Floor($e/86400),[math]::Floor(($e%86400)/3600),[math]::Floor(($e%3600)/60),($e%60)
  $cmd=$p.CommandLine; if(!$cmd){ $cmd=$p.Name }
  $cp=0; if($pc.ContainsKey([int]$p.ProcessId)){ $cp=$pc[[int]$p.ProcessId] }
  "$($p.ProcessId) $($p.ParentProcessId) $cp $([int64]($p.WorkingSetSize/1024)) $et $($cmd -replace '\\s+',' ')"
}
`;

// 원격 실행(Windows) — 작업 폴더로 가서 명령을 .aw-cmd.ps1 로 적고 별도 powershell 로 돌린다.
// 그 프로세스 명령줄 끝의 aw-job 태그로 부하 수집 · 중지가 이 작업을 찾는다.
function winRunScript({ dir, cmd, project, key, jobId }) {
  const body = Buffer.from(`${cmd}\nexit $LASTEXITCODE\n`, "utf8").toString("base64");
  return [
    "$ErrorActionPreference='Continue'",
    WIN_PATH,
    `$d=Join-Path $HOME ${psq(winDir(dir))}`,
    "if(!(Test-Path $d)){ New-Item -ItemType Directory -Force $d | Out-Null }",
    "Set-Location $d -ErrorAction Stop",
    `$f=Join-Path $d '.aw-cmd.ps1'`,
    `[IO.File]::WriteAllText($f,[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${body}')),(New-Object System.Text.UTF8Encoding $true))`,
    "Set-Content -Path (Join-Path $d '.aw-run.pid') -Value $PID",
    `"@@awpid $PID"`,
    `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f ${psq(`aw-job:${project}/${key}/${jobId}`)}`,
    "$global:LASTEXITCODE=$LASTEXITCODE",
    "",
  ].join("\n");
}

function winStopScript({ project, key }) {
  return [
    `$tag=${psq(`*aw-job:${project}/${key}/*`)}`,
    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like $tag } | ForEach-Object { taskkill /PID $_.ProcessId /T /F 2>&1 | Out-Null }",
    "$global:LASTEXITCODE=0",
    "",
  ].join("\n");
}

// tar 를 표준입력으로 받아 작업 폴더에 푼다. cmd.exe(Windows OpenSSH 기본 셸)에서 그대로 돈다 — tar.exe 는 Windows 10 이상 기본.
function winUntarCommand(dir) {
  const w = winDir(dir).replace(/"/g, "");
  return `cmd /d /c "cd /d "%USERPROFILE%" && (if not exist "${w}" mkdir "${w}") && tar -xf - -C "${w}""`;
}

module.exports = { shellArgs, detectPlatform, isWindows, PS_ARGS, PS_MARK, BOOT, PROBE_PS1, METRICS_PS1, WIN_PATH, WIN_TOOLS, winRunScript, winStopScript, winUntarCommand, winDir, psq };
