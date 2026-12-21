// 기기 스스로 새 작업을 받을지 판단 — 수락 정책은 기기 ~/<workDir>/accept.json 에 두고, 배정 직전 기기에서
// 지금 상태(CPU · 메모리 · 디스크 · 사람 입력 · 배터리 · 시간대 · 사용자 스크립트 accept.d/*)를 재서 ACCEPT / REJECT <이유> 로 답한다.
const DEFAULT_POLICY = Object.freeze({ cpu: 85, mem: 85, disk: 95, idleMin: 5, rejectOnBattery: true, hours: "" });

const clampPct = (v, def) => { const n = Number(v); return Number.isFinite(n) ? Math.max(1, Math.min(100, Math.round(n))) : def; };

function normalizePolicy(p = {}, prev = DEFAULT_POLICY) {
  const base = { ...DEFAULT_POLICY, ...prev };
  const out = {
    cpu: p.cpu !== undefined ? clampPct(p.cpu, base.cpu) : base.cpu,
    mem: p.mem !== undefined ? clampPct(p.mem, base.mem) : base.mem,
    disk: p.disk !== undefined ? clampPct(p.disk, base.disk) : base.disk,
    idleMin: p.idleMin !== undefined ? Math.max(0, Math.min(240, parseInt(p.idleMin, 10) || 0)) : base.idleMin,
    rejectOnBattery: p.rejectOnBattery !== undefined ? !!p.rejectOnBattery : base.rejectOnBattery,
    hours: p.hours !== undefined ? String(p.hours || "").trim() : base.hours,
  };
  if (out.hours && !/^([01]?\d|2[0-3])-([01]?\d|2[0-3]|24)$/.test(out.hours)) throw Object.assign(new Error("시간대는 HH-HH 형식(예: 19-8, 0-24)입니다"), { code: 400 });
  return out;
}

// "19-8" 처럼 자정을 넘는 구간도 된다. 빈 값 = 언제나.
function inHours(hours, hour) {
  if (!hours) return true;
  const [a, b] = hours.split("-").map(Number);
  if (a === b) return true;
  return a < b ? hour >= a && hour < b : hour >= a || hour < b;
}

// 기기 쪽 판단 스크립트(sh) — accept.json 은 평평한 숫자 · 불 · 문자열 키만 쓰므로 sed 로 읽는다.
function posixScript(workDir) {
  return `
cd "$HOME/${workDir}" 2>/dev/null || { echo "ACCEPT 작업 폴더 없음 — 기본 허용"; exit 0; }
f=accept.json; [ -f "$f" ] || { echo "ACCEPT 정책 없음"; exit 0; }
g() { sed -n "s/.*\\"$1\\": *\\"\\{0,1\\}\\([^,\\"}]*\\).*/\\1/p" "$f" | head -1; }
P_CPU=$(g cpu); P_MEM=$(g mem); P_DISK=$(g disk); P_IDLE=$(g idleMin); P_BATT=$(g rejectOnBattery); P_HOURS=$(g hours)
why=""
add() { why="\${why:+$why · }$1"; }
os=$(uname -s)
if [ "$os" = Darwin ]; then
  cpu=$(top -l 2 -n 0 -s 1 | grep "CPU usage" | tail -1 | awk '{gsub("%","",$7); print int(100-$7)}')
  mem=$(memory_pressure -Q 2>/dev/null | awk -F': ' '/free percentage/{gsub("%","",$2); print 100-$2}')
  idle=$(ioreg -c IOHIDSystem 2>/dev/null | awk '/HIDIdleTime/ {print int($NF/1000000000); exit}')
  pmset -g batt 2>/dev/null | grep -q "Battery Power" && batt=1 || batt=0
else
  a=$(head -1 /proc/stat); sleep 1; b=$(head -1 /proc/stat)
  cpu=$(printf '%s\\n%s\\n' "$a" "$b" | awk 'NR==1{for(i=2;i<=NF;i++)t1+=$i; i1=$5+$6} NR==2{for(i=2;i<=NF;i++)t2+=$i; i2=$5+$6} END{dt=t2-t1; print (dt>0)?int(100*(1-(i2-i1)/dt)):0}')
  mem=$(awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} END{print (t>0)?int(100-100*a/t):0}' /proc/meminfo)
  idle=$(command -v xprintidle >/dev/null 2>&1 && DISPLAY=:0 xprintidle 2>/dev/null | awk '{print int($1/1000)}')
  batt=0; for s in /sys/class/power_supply/*/online; do [ -f "$s" ] && [ "$(cat "$s")" = 0 ] && batt=1; done
fi
disk=$(df -P "$HOME" | awk 'NR==2{gsub("%","",$5); print $5}')
[ -n "$cpu" ] && [ -n "$P_CPU" ] && [ "$cpu" -ge "$P_CPU" ] && add "CPU \${cpu}% ≥ \${P_CPU}%"
[ -n "$mem" ] && [ -n "$P_MEM" ] && [ "\${mem%.*}" -ge "$P_MEM" ] && add "메모리 \${mem%.*}% ≥ \${P_MEM}%"
[ -n "$disk" ] && [ -n "$P_DISK" ] && [ "$disk" -ge "$P_DISK" ] && add "디스크 \${disk}% ≥ \${P_DISK}%"
if [ -n "$idle" ] && [ -n "$P_IDLE" ] && [ "$P_IDLE" -gt 0 ] && [ "$idle" -lt $((P_IDLE*60)) ]; then add "사람이 사용 중($((idle/60))분 전 입력)"; fi
[ "$P_BATT" = true ] && [ "$batt" = 1 ] && add "배터리 사용 중"
if [ -n "$P_HOURS" ]; then
  h=$(date +%H | sed 's/^0//'); s=\${P_HOURS%-*}; e=\${P_HOURS#*-}
  if [ "$s" != "$e" ]; then
    if [ "$s" -lt "$e" ]; then [ "$h" -ge "$s" ] && [ "$h" -lt "$e" ] || add "받는 시간대 아님($P_HOURS시)"
    else [ "$h" -ge "$s" ] || [ "$h" -lt "$e" ] || add "받는 시간대 아님($P_HOURS시)"; fi
  fi
fi
for x in accept.d/*.sh; do
  [ -f "$x" ] || continue
  o=$(AW_CPU="$cpu" AW_MEM="$mem" sh "$x" 2>&1); rc=$?; o=$(printf '%s\n' "$o" | tail -1)
  [ "$rc" -eq 0 ] || add "\${o:-$(basename "$x") 거절}"
done
echo "@@state cpu=$cpu mem=$mem disk=$disk idle=$idle batt=$batt"
if [ -n "$why" ]; then echo "REJECT $why"; else echo "ACCEPT"; fi
`;
}

// 기기 쪽 판단 스크립트(PowerShell 5.1)
function windowsScript(workDir) {
  const wd = workDir.replace(/\//g, "\\");
  return `
$d = Join-Path $env:USERPROFILE '${wd}'
$f = Join-Path $d 'accept.json'
if (!(Test-Path $f)) { 'ACCEPT 정책 없음'; exit 0 }
$p = Get-Content $f -Raw | ConvertFrom-Json
$why = @()
$cpu = [int](Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
$os = Get-CimInstance Win32_OperatingSystem
$mem = [int](100 - 100 * $os.FreePhysicalMemory / $os.TotalVisibleMemorySize)
$dr = (Get-Item $env:USERPROFILE).PSDrive; $disk = [int](100 * $dr.Used / ($dr.Used + $dr.Free))
Add-Type -Namespace AW -Name Idle -MemberDefinition '[StructLayout(LayoutKind.Sequential)] public struct LII { public uint cbSize; public uint dwTime; } [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LII p);' -ErrorAction SilentlyContinue
$idle = $null
try { $l = New-Object AW.Idle+LII; $l.cbSize = 8; if ([AW.Idle]::GetLastInputInfo([ref]$l)) { $idle = [int](([Environment]::TickCount - $l.dwTime) / 1000) } } catch {}
# SSH 세션(세션 0)의 GetLastInputInfo 는 화면 세션의 입력을 정확히 보지 못할 수 있다 — 참고값.
$batt = $false; try { $b = Get-CimInstance Win32_Battery -ErrorAction Stop; if ($b -and $b.BatteryStatus -eq 1) { $batt = $true } } catch {}
if ($p.cpu -and $cpu -ge $p.cpu) { $why += "CPU $cpu% ≥ $($p.cpu)%" }
if ($p.mem -and $mem -ge $p.mem) { $why += "메모리 $mem% ≥ $($p.mem)%" }
if ($p.disk -and $disk -ge $p.disk) { $why += "디스크 $disk% ≥ $($p.disk)%" }
if ($p.idleMin -gt 0 -and $idle -ne $null -and $idle -lt $p.idleMin * 60) { $why += "사람이 사용 중($([int]($idle/60))분 전 입력)" }
if ($p.rejectOnBattery -and $batt) { $why += '배터리 사용 중' }
if ($p.hours) {
  $s, $e = $p.hours.Split('-') | ForEach-Object { [int]$_ }; $h = (Get-Date).Hour
  if ($s -ne $e) { $ok = if ($s -lt $e) { $h -ge $s -and $h -lt $e } else { $h -ge $s -or $h -lt $e }; if (!$ok) { $why += "받는 시간대 아님($($p.hours)시)" } }
}
Get-ChildItem (Join-Path $d 'accept.d') -Filter *.ps1 -ErrorAction SilentlyContinue | ForEach-Object {
  $o = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $_.FullName 2>&1 | Select-Object -Last 1
  if ($LASTEXITCODE -ne 0) { $why += $(if ($o) { "$o" } else { "$($_.Name) 거절" }) }
}
"@@state cpu=$cpu mem=$mem disk=$disk idle=$idle batt=$batt"
if ($why.Count) { 'REJECT ' + ($why -join ' · ') } else { 'ACCEPT' }
`;
}

function parseDecision(text) {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim());
  const st = lines.find((l) => l.startsWith("@@state ")) || "";
  const state = {};
  for (const kv of st.slice(8).split(/\s+/)) { const [k, v] = kv.split("="); if (k) state[k] = v === "" ? null : v; }
  const last = [...lines].reverse().find((l) => /^(ACCEPT|REJECT)\b/.test(l));
  if (!last) return null;
  return { accept: last.startsWith("ACCEPT"), reason: last.replace(/^(ACCEPT|REJECT)\s*/, ""), state };
}

module.exports = { DEFAULT_POLICY, normalizePolicy, inHours, posixScript, windowsScript, parseDecision };
