# OS sampler for the real-state load gate (load-gate.mjs), Windows. Same output as load-sample.py.
# $env:LOAD_LOG_FROM=<log bytes before launch>; load-sample.ps1 -Match <command line substring of the server process> -Log <server.log> -Out <dir> [-Seconds 600]
# CPU = UserModeTime + KernelModeTime, writes = WriteTransferCount (OS counters, summed over every matching
# process; an exited process keeps its last reading). Health = GET /api/health on the port logged after LOAD_LOG_FROM, every
# second until it answers, then every 15 s. Reads only; never stops any process.
param([Parameter(Mandatory)] [string]$Match, [Parameter(Mandatory)] [string]$Log, [Parameter(Mandatory)] [string]$Out, [int]$Seconds = 600)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Out | Out-Null
[DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ") | Set-Content -Encoding ascii (Join-Path $Out 'launched-at.txt')
$tsv = Join-Path $Out 'samples.tsv'
"# t_ms`tcpu_ms`twrite_bytes`thealth_ms" | Set-Content -Encoding ascii $tsv
$seen = @{}; $port = $null; $healthy = $false; $nextHealth = 0
$clock = [Diagnostics.Stopwatch]::StartNew()
# only a port this launch logged: the log is shared across launches, so bytes before the launch (launch 1's port) are skipped;
# a log shorter than that was rotated or truncated at launch and is read whole. The driver reads the size BEFORE it launches the app.
if ("$env:LOAD_LOG_FROM" -notmatch '^\d+$') { [Console]::Error.WriteLine('LOAD_LOG_FROM=<server.log size in bytes before the launch> is required'); exit 2 }
$logMark = [int64]$env:LOAD_LOG_FROM
function Get-Port {
  try {
    $fs = [IO.File]::Open($Log, 'Open', 'Read', 'ReadWrite')
    try { if ($fs.Length -ge $logMark) { [void]$fs.Seek($logMark, 'Begin') }; $text = (New-Object IO.StreamReader($fs)).ReadToEnd() } finally { $fs.Dispose() }
    $m = [regex]::Matches($text, 'murage server on http://127\.0\.0\.1:(\d+)')
    if ($m.Count) { $m[$m.Count - 1].Groups[1].Value }
  } catch { $null }
}
function Get-HealthMs($p) {
  if (-not $p) { return -1 }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 "http://127.0.0.1:$p/api/health" | Out-Null }
  catch { if (-not $_.Exception.Response) { return -1 } }
  return [int]$sw.ElapsedMilliseconds
}
while ($true) {
  $t = $clock.ElapsedMilliseconds
  foreach ($p in Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($Match) -and $_.ProcessId -ne $PID }) {
    $seen[[int]$p.ProcessId] = @((($p.UserModeTime + $p.KernelModeTime) / 10000), [int64]$p.WriteTransferCount)
  }
  $h = -1
  if ($t -ge $nextHealth) {
    if (-not $port) { $port = Get-Port }
    $h = Get-HealthMs $port
    if ($healthy -and $h -lt 0) { $h = 999999 }   # answered before, not now: a stall or a dead server
    if ($h -ge 0) { $healthy = $true }
    $nextHealth = $t + $(if ($healthy) { 15000 } else { 1000 })
  }
  $cpu = 0; $wb = [int64]0
  foreach ($v in $seen.Values) { $cpu += $v[0]; $wb += $v[1] }
  "{0}`t{1}`t{2}`t{3}" -f $t, [math]::Round($cpu), $wb, $h | Add-Content -Encoding ascii $tsv
  if ($t -ge $Seconds * 1000) { break }
  Start-Sleep -Seconds $(if ($healthy) { 5 } else { 1 })
}
if ($seen.Count -eq 0) { Write-Error "NO_PROCESS_MEASURED: no process matched $Match"; exit 3 }
