# win-canary-1026.ps1 -Setup <Murage-1.0.26-setup.exe> -Sha256 <hex> -TrustGate <fuigo-folder-trust-gate.mjs from the same sha> -TrustGateSha256 <hex> [-Node <node.exe> -NodeSha256 <hex> -Git <PortableGit\cmd\git.exe> -GitSha256 <hex>] [-Old25 <1.0.25 setup> -Old25Sha256 <hex>] [-Evidence <dir>]
# Owners: script = q1026-rehearse2; runner = MAIN (laptop relays to the Windows gate box, standard user); fixture data only.
# RUN AFTER TRAIN 3 on the SIGNED installer of the final run. Request it with _small/WINRUN-REQ/<lane>.txt + "SEAT-REQ WINRUN".
# The gate box has 1.0.25 installed per-user (the update-from-1.0.25 row needs it; if it is absent the row is NOT-RUN, never faked).
#
# Rows: W0 signature (Authenticode Valid, Ferrox signer) + sha256    W1 FOLDER TRUST (relfixW1): the INSTALLED fuigo.exe (Ferrox-signed, and equal to the
#       published Fuigo 1.0.53 with both signatures removed) passes scripts/fuigo-folder-trust-gate.mjs run by a real node.exe (-Node), NOT Murage.exe: the gate strips ELECTRON_RUN_AS_NODE
#       W2 update from 1.0.25: silent per-user install over 1.0.25, version 1.0.26 after
#       W3 first boot on a fresh fixture profile; Terms accepted through the window (a real click, cdp.mjs accept-terms) so W4/W5 run past Terms
#       W4 restart opens the app itself on the same profile (not the Terms gate)
#       W5a straight reinstall (-Old25): 1.0.25 over the 1.0.26 folder shows "Murage needs a newer version" (any UI language; read through
#           its start-up splash) AND the data folder is unchanged except the files 1.0.25 writes before it refuses (H263, :35954)
#       W5b prepared step back (-Old25, after W5c, MAIN-RULING :36628): the real Help > Prepare to reinstall Murage 1.0.25 item to its Ready dialog
#           (UI Automation), then 1.0.25 over that folder OPENS THE APP, then 1.0.26 over it again opens the app, data-version.json names
#           1.0.26 and the chat lines + memory record count (rows.mjs) are unchanged. A build without the item: NOT-RUN with that reason, never PASS
#       W5c after W5a: 1.0.26 reinstalled over that folder opens the app and data-version.json still names 1.0.26 (H263, :35954)
# Every launch of the installed Murage.exe (Boot, Rows, Cdp, State) needs the install that put it there verified first (MAIN-RULING :36738): its
# installer sha256, then the installed ProductVersion and an Authenticode Valid Ferrox signature with that release's signer thumbprint.
# Each install withdraws that trust and only a verified install gives it back; W5b runs only after a W5c PASS.
# Running-app and port checks use no CIM (a standard SSH logon is denied CIM): a check that throws or cannot read is a STOP, never a pass.
# Kills only the exact process id this script started. Never Stop-Process by name.
param(
  [Parameter(Mandatory)] [string] $Setup,
  [Parameter(Mandatory)] [string] $Sha256,
  [Parameter(Mandatory)] [string] $TrustGate,
  [string] $TrustGateSha256 = "",  # required for W1: sha256 of scripts/fuigo-folder-trust-gate.mjs at the release sha (git show <sha>:scripts/fuigo-folder-trust-gate.mjs | sha256sum); checked BEFORE node runs it
  [string] $Old25 = "",
  [string] $Old25Sha256 = "",   # required with -Old25: the rollback installer is hash- and signer-checked BEFORE it runs
  [string] $Node = "",   # a real node.exe (>= 22): the trust gate strips ELECTRON_RUN_AS_NODE from its children (fuigo-folder-trust-gate.mjs:24,54-60), so W1 cannot run under Murage.exe
  [string] $NodeSha256 = "",    # required with -Node: node.exe is hash-checked BEFORE it runs
  # required for W1: a git.exe (PortableGit\cmd\git.exe). The gate's control row runs `git init` (fuigo-folder-trust-gate.mjs:53) and the
  # gate box has no git on PATH: without it the hook row FAILs as "did not run hook" and proves nothing (relfixW1 :34129). Its folder goes
  # first on PATH for the gate run only. -GitSha256 pins the cmd\git.exe launcher, checked BEFORE the gate runs.
  [string] $Git = "",
  [string] $GitSha256 = "",
  # No longer read (MAIN-RULING :34895/:34897): W1 checks the installed fuigo.exe against the published digest pinned below. Kept so
  # an older command line still parses; a value given is named in run.log and changes nothing.
  [string] $FuigoSha256 = "",
  [string] $Evidence = "$env:USERPROFILE\canary-1026-win-$((Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ'))"
)
$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path $Evidence, "$Evidence\data", "$Evidence\userdata" | Out-Null
$Res = "$Evidence\results.tsv"; "step`tverdict`tnote" | Set-Content $Res
function Log($m) { "$((Get-Date).ToUniversalTime().ToString('HH:mm:ss')) $m" | Tee-Object -FilePath "$Evidence\run.log" -Append }
function Rec($s, $v, $n = "") { if ($v -eq "FAIL") { $script:Failed = $true }; "$s`t$v`t$n" | Add-Content $Res; Log "$s $v $n" }   # any FAIL row makes the exit code 1
function Stop-Canary($m) { throw "STOP: $m" }   # the outer try/finally stops the app this script started, then exits 1
# Every binary is resolved ONCE to an absolute filesystem path; that same path is hashed and run (never a bare name from PATH).
function Sha($f) { (Get-FileHash -Algorithm SHA256 -LiteralPath $f).Hash.ToLower() }
function Abs($f) { if (-not $f) { return "" }; $r = Resolve-Path -LiteralPath $f -ErrorAction Stop; if ($r.Provider.Name -ne "FileSystem") { throw "STOP: $f is not a file" }; $r.ProviderPath }
$Setup = Abs $Setup; $TrustGate = Abs $TrustGate; $Node = Abs $Node; $Git = Abs $Git; $Old25 = Abs $Old25
$Install = "$env:LOCALAPPDATA\Programs\Murage"
$Exe = "$Install\Murage.exe"
$Port = 9333
$Kit = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:App = $null
$script:Failed = $false
$script:Trust = $null      # @{ Ver; Thumb } of the verified install now on disk; $null = Murage.exe is never launched
$script:W5cPass = $false
$code = 0
# cdp.mjs ships with this script; it runs under Murage.exe at every boot, so it is pinned here and checked before anything runs.
$CdpSha256 = "14eabe41fa84e8aff816173d57efa4893c44e8d4c1f2969d07dec360147e3e6b"
$RowsSha256 = "04e8833a922a6f65290ac50acd4b30844edacd6ced8c46221273306abb091c80"   # rows.mjs (W5b) runs under Murage.exe too
# W1 identity (MAIN :34626): the published Fuigo 1.0.53 fuigo-1.0.53-windows-x86_64 (v1.0.53 SHA256SUMS and the npm package
# @fuigo/win32-x64, each fetched on its own: same bytes). That file is itself Authenticode-signed, and CI re-signs the packaged copy (after-pack.mjs signIf), so no raw hash of the
# installed file can equal it. Both are compared with the signature removed, the same way (Get-StrippedSha256): the bytes before the
# certificate table, with the PE checksum and the security-directory entry zeroed, the only three parts a signature changes.
$FuigoPublishedSha256 = "a23517c7858aa7f7e271e08860fa4a1f89f38d62135b5c604fbb48490b4850fa"           # the published file
$FuigoPublishedStrippedSha256 = "26261b7a087e334164a9e7f1b1cae9b4da23d78cde2921fe58c61c8007e74673"   # that file, Get-StrippedSha256
# sha256 of a signed PE without its Authenticode signature; $null unless it is a PE whose certificate table is present and ends the file
# (bytes after the table would be outside the comparison).
function Get-StrippedSha256($f) {
  try { $b = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $f -ErrorAction Stop).ProviderPath) } catch { return $null }   # unreadable = no digest
  if ($b.Length -lt 0x40) { return $null }
  $pe = [BitConverter]::ToInt32($b, 0x3C)
  if ($pe -lt 0 -or $pe + 26 -gt $b.Length -or [BitConverter]::ToUInt32($b, $pe) -ne 0x4550) { return $null }
  $opt = $pe + 24; $magic = [BitConverter]::ToUInt16($b, $opt)
  if ($magic -eq 0x20b) { $dd = $opt + 112 } elseif ($magic -eq 0x10b) { $dd = $opt + 96 } else { return $null }
  $sec = $dd + 4 * 8   # data directory 4 = the certificate table
  if ($sec + 8 -gt $b.Length -or [BitConverter]::ToUInt32($b, $dd - 4) -lt 5) { return $null }
  $off = [BitConverter]::ToUInt32($b, $sec); $size = [BitConverter]::ToUInt32($b, $sec + 4)
  if ($off -lt $sec + 8 -or $size -eq 0 -or [int64]$off + $size -ne $b.Length) { return $null }
  [Array]::Clear($b, $opt + 64, 4); [Array]::Clear($b, $sec, 8)
  $h = [Security.Cryptography.SHA256]::Create()
  try { -join ($h.ComputeHash($b, 0, [int]$off) | ForEach-Object { $_.ToString("x2") }) } finally { $h.Dispose() }
}
# No CIM: every process this user may see. Any process named Murage* (whatever its path reads as: 8.3 names, junctions) or running
# from the install path counts. A list that cannot be read is a STOP.
function Get-MurageProcs($why) {
  try { $procs = @(Get-Process -ErrorAction Stop) } catch { Stop-Canary "cannot list processes ($why): $($_.Exception.Message)" }
  @($procs | Where-Object { $path = $null; try { $path = $_.Path } catch { }
    $_.ProcessName -match '^Murage' -or ($path -and $path.Replace('/','\') -ieq $Exe.Replace('/','\')) })
}
# 1.0.26's scheduled health check is a Murage.exe that lives a few seconds, every 2 minutes, app open or not (electron/sentinel-schedule.mjs): it may
# end by itself for up to 20 s; anything still there after that is a STOP. Nothing is ever stopped here.
function Assert-NotRunning($why) { for ($i = 0; $i -lt 20 -and ($m = @(Get-MurageProcs $why)).Count; $i++) { Start-Sleep 1 }; $m = @(Get-MurageProcs $why); if ($m.Count) { Stop-Canary "Murage is running (pid $(($m | ForEach-Object { $_.Id }) -join ','), $why); MAIN quits it first" } }
# No CIM: the .NET listener table. A failure to read it is a STOP.
function Test-PortListening($n) {
  try { $l = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() } catch { Stop-Canary "cannot read the TCP listener table: $($_.Exception.Message)" }
  [bool]($l | Where-Object { $_.Port -eq $n })
}
# "" when the installed Murage.exe is version $ver, Authenticode Valid, Ferrox, signed by certificate $thumb; else why not.
function Test-Installed($ver, $thumb) {
  $v = (Get-Item $Exe).VersionInfo.ProductVersion; $s = Get-AuthenticodeSignature -LiteralPath $Exe
  if ($v -like "$ver*" -and $s.Status -eq "Valid" -and $s.SignerCertificate.Subject -match "Ferrox" -and $thumb -and $s.SignerCertificate.Thumbprint -eq $thumb) { return "" }
  "installed Murage.exe is '$v', $($s.Status) '$($s.SignerCertificate.Subject)' thumbprint '$($s.SignerCertificate.Thumbprint)', not $ver signed by '$thumb'" }
# Right before Murage.exe runs: the trusted install is still the one on disk. Anything else is a STOP: nothing runs.
function Assert-Trusted($why) {
  if (-not $script:Trust) { Stop-Canary "${why}: no verified install on disk: Murage.exe never launched" }
  if ($r = Test-Installed $script:Trust.Ver $script:Trust.Thumb) { Stop-Canary "${why}: ${r}: never launched" } }
# One install of a later leg: its sha256 again, then the installer, then the installed exe. "" when verified (trust given), else why not.
function Install-Verified($file, $hash, $ver, $thumb) {
  if ((Sha $file) -ne $hash.ToLower()) { return "$ver installer sha256 changed since it was checked: not run" }
  Assert-NotRunning "before the $ver install"
  $script:Trust = $null
  $p = Start-Process -FilePath $file -ArgumentList "/S" -PassThru -Wait
  if ($p.ExitCode -ne 0) { return "$ver install exit $($p.ExitCode)" }
  if ($r = Test-Installed $ver $thumb) { return "${r}: never launched" }
  $script:Trust = @{ Ver = $ver; Thumb = $thumb }; "" }
try {
if ((Sha "$Kit\cdp.mjs") -ne $CdpSha256) { Stop-Canary "cdp.mjs sha256 is not the reviewed one: nothing launched" }
if ((Sha "$Kit\rows.mjs") -ne $RowsSha256) { Stop-Canary "rows.mjs sha256 is not the reviewed one: nothing launched" }

# ---- W0 ------------------------------------------------------------------------------------------------------------------------
if ((Sha $Setup) -ne $Sha256.ToLower()) { Stop-Canary "installer sha256 mismatch" }
$sig = Get-AuthenticodeSignature -LiteralPath $Setup
if ($sig.Status -ne "Valid") { Rec W0 FAIL "Authenticode $($sig.Status)"; Stop-Canary "unsigned installer" }
if ($sig.SignerCertificate.Subject -notmatch "Ferrox") { Rec W0 FAIL "signer is not Ferrox: $($sig.SignerCertificate.Subject)"; Stop-Canary "wrong signer" }
Rec W0 PASS "sha256 ok; signer $($sig.SignerCertificate.Subject)"

# ---- W2 update from 1.0.25 --------------------------------------------------------------------------------------------------------
$before = if (Test-Path $Exe) { (Get-Item $Exe).VersionInfo.ProductVersion } else { "" }
Assert-NotRunning "before the 1.0.26 install"
$script:Trust = $null
$p = Start-Process -FilePath $Setup -ArgumentList "/S" -PassThru -Wait
if ($p.ExitCode -ne 0) { Rec W2 FAIL "installer exit $($p.ExitCode)"; Stop-Canary "install" }
$after = (Get-Item $Exe).VersionInfo.ProductVersion
if ($before -like "1.0.25*" -and $after -like "1.0.26*") { Rec W2 PASS "$before -> $after" }
elseif ($after -like "1.0.26*") { Rec W2 NOT-RUN "no 1.0.25 was installed before ($before); fresh install $after" }
else { Rec W2 FAIL "after install: $after"; Stop-Canary "installed version is not 1.0.26: never launched" }
$isig = Get-AuthenticodeSignature -LiteralPath $Exe
if ($isig.Status -ne "Valid" -or $isig.SignerCertificate.Subject -notmatch "Ferrox") { Rec W2b FAIL "installed Murage.exe: $($isig.Status) $($isig.SignerCertificate.Subject)"; Stop-Canary "installed exe not signed by Ferrox: never launched" } else { Rec W2b PASS "installed exe signed by $($isig.SignerCertificate.Subject)" }
$script:Trust = @{ Ver = "1.0.26"; Thumb = $isig.SignerCertificate.Thumbprint }   # the 1.0.26 signer for every later 1.0.26 leg

# ---- W1 folder trust on the installed fuigo.exe -------------------------------------------------------------------------------------
# Nothing runs unless its hash matches: the exact packaged path (electron-builder.yml:459), the given node.exe.
$fuigo = "$Install\resources\fuigo\fuigo.exe"
if ($FuigoSha256) { Log "W1 -FuigoSha256 $FuigoSha256 given: not read, W1 uses the published digest" }
if (-not (Test-Path $fuigo)) { Rec W1 FAIL "no $fuigo" }
elseif (-not $Node -or -not $NodeSha256 -or -not $Git -or -not $GitSha256 -or -not $TrustGateSha256) { Rec W1 NOT-RUN "needs -Node, -NodeSha256, -Git, -GitSha256 and -TrustGateSha256 (the gate cannot run under Murage.exe, its control row needs git; nothing unverified runs)" }
elseif ((Sha $Node) -ne $NodeSha256.ToLower()) { Rec W1 FAIL "node.exe sha256 mismatch: not run" }
elseif ((Sha $Git) -ne $GitSha256.ToLower()) { Rec W1 FAIL "git.exe sha256 mismatch: not run" }
elseif (($fsig = Get-AuthenticodeSignature -LiteralPath $fuigo).Status -ne "Valid" -or $fsig.SignerCertificate.Subject -notmatch "Ferrox") { Rec W1 FAIL "installed fuigo.exe signature $($fsig.Status), signer '$($fsig.SignerCertificate.Subject)': not Authenticode Valid with the Ferrox signer: not run" }
# MAIN-RULING :35845 (1): a subject containing "Ferrox" is not enough; the signer certificate must be the installed Murage.exe's own (W2b).
elseif (-not ($ft = $fsig.SignerCertificate.Thumbprint) -or $ft -ne ($mt = $isig.SignerCertificate.Thumbprint)) { Rec W1 FAIL "installed fuigo.exe signer thumbprint '$ft' is not the installed Murage.exe signer thumbprint '$mt': not run" }
elseif (($fs = Get-StrippedSha256 $fuigo) -ne $FuigoPublishedStrippedSha256) { Rec W1 FAIL "installed fuigo.exe (signer $($fsig.SignerCertificate.Subject)) with its signature removed hashes to '$fs', not $FuigoPublishedStrippedSha256 = published Fuigo 1.0.53 $FuigoPublishedSha256 with its signature removed: not run" }
elseif ((Sha $TrustGate) -ne $TrustGateSha256.ToLower()) { Rec W1 FAIL "trust gate .mjs sha256 mismatch: not run" }
else {
  # Windows PowerShell 5.1 turns a redirected stderr line into a terminating error under EAP Stop; the gate may write stderr and still pass.
  $fh = Sha $fuigo   # the hash of the file the gate runs, read before it runs
  $boxPath = $env:PATH; $env:PATH = (Split-Path -Parent $Git) + [IO.Path]::PathSeparator + $boxPath   # the gate keeps PATH for its children
  try { $out = & { $ErrorActionPreference = "Continue"; & $Node $TrustGate $fuigo 2>&1 }; $rc = $LASTEXITCODE } finally { $env:PATH = $boxPath }
  $out | ForEach-Object { "$_" } | Set-Content "$Evidence\w1-trust-gate.txt"
  # MAIN-RULING :34190 (2): the gate's SETUP exit (EXIT_SETUP = 3, folder is no repository) proved nothing either way: NOT-RUN, never a verdict
  if ($rc -eq 3) { Rec W1 NOT-RUN "trust gate exit 3 SETUP (git init failed, folder is not a repository): nothing proved (see w1-trust-gate.txt)" }
  elseif ($rc -ne 0) { Rec W1 FAIL "trust gate exit $rc (see w1-trust-gate.txt)" }
  else { Rec W1 PASS "trust gate exit 0 on the installed fuigo.exe $fh; signer $($fsig.SignerCertificate.Subject) (Authenticode Valid), thumbprint $ft = installed Murage.exe signer thumbprint $mt; with its signature removed $fs = published Fuigo 1.0.53 $FuigoPublishedSha256 with its signature removed" }
}

# ---- W3 / W4 boot on a fixture profile ------------------------------------------------------------------------------------------------
function Boot($tag) {
  Assert-NotRunning "before boot $tag"
  if (Test-PortListening $Port) { Stop-Canary "port $Port already has a listener: CDP must reach only the app this script starts" }
  Assert-Trusted "boot $tag"
  $env:MURAGE_DATA_DIR = "$Evidence\data"; $env:MURAGE_USER_DATA = "$Evidence\userdata"
  $script:App = Start-Process -FilePath $Exe -ArgumentList "--remote-debugging-port=$Port" -PassThru
  $null = $script:App.Handle   # keep the handle so ExitCode stays readable after the app exits
  Remove-Item Env:MURAGE_DATA_DIR, Env:MURAGE_USER_DATA
  $script:App.Id | Set-Content "$Evidence\pid-$tag.txt"
  $ok = Cdp wait   # stdout and stderr (CDP-TIMEOUT names every target seen and the last error) go to run.log
  # The app quitting by itself is not "no window": name it, with its exit code (the 1.0.26 SSH runs read as "no window", :34447).
  if ($ok -ne 0 -and $script:App.HasExited) { Stop-Canary "$tag the app exited by itself (exit code $($script:App.ExitCode)) before any page: not a window or CDP problem" }
  if ($ok -ne 0) { Stop-Canary "$tag no window (no app or data: page) in 120 s; the app is still running (targets seen: run.log)" }
  Start-Sleep 20
}
function Cdp { Assert-Trusted "cdp $($args[0])"; $ErrorActionPreference = "Continue"; $env:ELECTRON_RUN_AS_NODE = "1"; & $Exe "$Kit\cdp.mjs" $Port @args 2>&1 | Add-Content "$Evidence\run.log"; $c = $LASTEXITCODE; Remove-Item Env:ELECTRON_RUN_AS_NODE; return $c }   # stderr CDP-ERROR must not abort; exit 2 maps to FAIL
# three-way: "yes" present, "no" missing, "error" = the check failed (cdp.mjs exit 2 or other); never read error as absent
function Present($re) { $c = Cdp has $re; if ($c -eq 0) { "yes" } elseif ($c -eq 1) { "no" } else { "error" } }
# The named state of the window (cdp.mjs STATE): app | terms | recovery | refusal-newer-data | data-page | blank; "error" if the check failed.
# Murage.exe is a GUI-subsystem exe: Windows PowerShell 5.1 waits for it and hands back its stdout only when that output is piped. As the
# last command of an assignment ($o = & $Exe ...) it is not waited for, $o is empty and $LASTEXITCODE is not set (:34956), so it is piped.
# Exactly one CDP-STATE line with exit 0 is a state; no line, a malformed line, two lines or any other exit (or none) is "error".
function State { Assert-Trusted "state"; $ErrorActionPreference = "Continue"; $env:ELECTRON_RUN_AS_NODE = "1"
  $o = @(& $Exe "$Kit\cdp.mjs" $Port state 2>$null | ForEach-Object { "$_" }); $c = $LASTEXITCODE; Remove-Item Env:ELECTRON_RUN_AS_NODE
  "STATE exit=$c $($o -join ' | ')" | Add-Content "$Evidence\run.log"; $s = @($o | Where-Object { $_ -match '^CDP-STATE' })
  if ($c -ne 0 -or $s.Count -ne 1 -or $s[0] -notmatch '^CDP-STATE ([a-z-]+)( |$)') { "error" } else { $Matches[1] } }
# Data folder fingerprint: every path (sorted, relative) and the sha256 of every file. A read failure is a STOP.
function Fingerprint($name) {
  try { $root = (Resolve-Path -LiteralPath "$Evidence\data" -ErrorAction Stop).ProviderPath
    $lines = Get-ChildItem -LiteralPath $root -Recurse -Force -ErrorAction Stop | Sort-Object FullName | ForEach-Object {
      $rel = $_.FullName.Substring($root.Length); if ($_.PSIsContainer) { "d $rel" } else { "f $rel $(Sha $_.FullName)" } }
  } catch { Stop-Canary "cannot read the data folder ($name): $($_.Exception.Message)" }
  @($lines) | Set-Content "$Evidence\$name"; @($lines) }
# Close gracefully first (so the app closes its database cleanly before a data fingerprint), then the exact pid; then wait until
# every Murage process (renderer, GPU, server children) is gone, so the next guard does not STOP on our own leftovers.
function Down($tag) {
  if (-not ($script:App.CloseMainWindow() -and $script:App.WaitForExit(20000))) { $script:App | Stop-Process -ErrorAction SilentlyContinue }
  if (-not $script:App.WaitForExit(30000)) { Stop-Canary "$tag pid $($script:App.Id) did not exit" }
  $script:App = $null
  for ($i = 0; $i -lt 30 -and @(Get-MurageProcs "after $tag").Count; $i++) { Start-Sleep 1 }
  if (@(Get-MurageProcs "after $tag").Count) { Stop-Canary "$tag Murage processes still running 30 s after the app exited" }
}
# H263 (:35954): before it refuses, 1.0.25 rewrites its own trigger text in messages.db and writes its upgrade notes, boot progress and
# health files (1.0.26 reads all of them back, W5c). Every other entry must be there after with the same hash; data-version.json and
# memory-index.db are never on the list. Returns one "removed|changed|new <path>" per entry outside it; empty = unchanged as allowed.
function Compare-StepBack($before, $after) {
  $may = '^[\\/](messages\.db(-wal|-shm)?|memory-upgrade-(counts|overall|status)\.json|boot-progress\.json|health([\\/].*)?)$'
  $b = @{}; $a = @{}
  foreach ($l in @($before)) { if ($l -match '^f (.+) ([0-9a-f]{64})$') { $b["f$($Matches[1])"] = $Matches[2] } elseif ($l -match '^d (.+)$') { $b["d$($Matches[1])"] = "" } }
  foreach ($l in @($after)) { if ($l -match '^f (.+) ([0-9a-f]{64})$') { $a["f$($Matches[1])"] = $Matches[2] } elseif ($l -match '^d (.+)$') { $a["d$($Matches[1])"] = "" } }
  @(foreach ($k in $b.Keys) { $rel = $k.Substring(1)
      if (-not $a.ContainsKey($k)) { "removed $rel" } elseif ($a[$k] -ne $b[$k] -and $rel -notmatch $may) { "changed $rel" } }
    foreach ($k in $a.Keys) { $rel = $k.Substring(1); if (-not $b.ContainsKey($k) -and $rel -notmatch $may) { "new $rel" } }) | Sort-Object
}
# H263 (:35954): a start may sit on its start-up splash (a data: page) for minutes on a cold box. Keep reading the window until it is not a
# data: page, blank or unreadable, for at most 240 s from the launch ($clock started before Boot) and 60 reads; the last state is the answer.
function Settle($clock) {
  $st = State
  for ($i = 0; $i -lt 60 -and $st -in @("data-page", "blank", "error") -and $clock.Elapsed.TotalSeconds -lt 240; $i++) { Start-Sleep 5; $st = State }
  $null = Log "window state $st after $([int]$clock.Elapsed.TotalSeconds) s"; $st   # Log tees to the output: kept out of the return value
}
# H263 (:35954) W5c: the 1.0.26 under test, reinstalled over the stepped-back folder, opens the app (the folder is past Terms, W3/W4) and
# data-version.json still names 1.0.26. This is the leg that shows nothing 1.0.25 wrote keeps 1.0.26 from reading the folder.
function W5c {
  if ((Sha $Setup) -ne $Sha256.ToLower()) { Rec W5c FAIL "1.0.26 installer sha256 mismatch"; Stop-Canary "W5c: the installer changed since W0: not run" }
  if ($r = Install-Verified $Setup $Sha256 "1.0.26" $isig.SignerCertificate.Thumbprint) { Rec W5c FAIL "1.0.26 reinstall: $r"; return }
  $clock = [Diagnostics.Stopwatch]::StartNew(); Boot w5c; $st = Settle $clock; Cdp shot "$Evidence\W5c.png" | Out-Null; Down w5c
  $dv = try { "$((Get-Content -Raw -LiteralPath "$Evidence\data\data-version.json" -ErrorAction Stop | ConvertFrom-Json).newest)" } catch { "unreadable: $($_.Exception.Message)" }
  if ($st -eq "app" -and $dv -like "1.0.26*") { $script:W5cPass = $true; Rec W5c PASS "1.0.26 reinstalled over the stepped-back folder opens the app; data-version.json names $dv" }
  else { Rec W5c FAIL "1.0.26 reinstalled over the stepped-back folder shows $st; data-version.json names '$dv'" }
}

# W5b/L5b chat lines + memory records: a copy of messages.db (never the live folder) read by rows.mjs under Murage.exe. "error" if unread.
function Rows($tag) {
  try { $copy = "$Evidence\rows-$tag"; New-Item -ItemType Directory -Force -Path $copy | Out-Null
    Get-ChildItem -LiteralPath "$Evidence\data" -Filter "messages.db*" -ErrorAction Stop | Copy-Item -Destination $copy -ErrorAction Stop } catch { return "error" }
  Assert-Trusted "rows $tag"
  $ErrorActionPreference = "Continue"; $env:ELECTRON_RUN_AS_NODE = "1"
  $o = @(& $Exe "$Kit\rows.mjs" "$copy\messages.db" 2>$null | ForEach-Object { "$_" }); $c = $LASTEXITCODE; Remove-Item Env:ELECTRON_RUN_AS_NODE
  "ROWS $tag exit=$c $($o -join ' | ')" | Add-Content "$Evidence\run.log"; $r = @($o | Where-Object { $_ -match '^ROWS messages=\d+ lines=[0-9a-f]{64} memory=\d+$' })
  if ($c -ne 0 -or $r.Count -ne 1) { "error" } else { $r[0].Substring(5) } }
# W5b: the app's own Help item and its two native dialogs, found through UI Automation on the exact pid this script started and pressed as a
# person does: Alt shows the menu bar Windows hides, then the mouse (each click only where that pid is on top; nothing is called inside the
# app). Tried on Windows PowerShell 5.1: UI Automation cannot open this menu, and it lists the dialogs' buttons without a button type. Returns
# "absent" (no such item in this build), "ready" (the Ready dialog named 1.0.25 was shown and its Quit pressed) or "fail <why>".
function Invoke-HelpStepBack25 {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  $A = [Windows.Automation.AutomationElement]; $T = [Windows.Automation.TreeScope]
  $byPid = [Windows.Automation.PropertyCondition]::new($A::ProcessIdProperty, $script:App.Id)
  $find = { param($scope, $root, $name, $type, $secs) for ($i = 0; $i -lt $secs; $i++) {
      $hit = @($root.FindAll($scope, $byPid) | Where-Object { $_.Current.Name -eq $name -and $_.Current.ControlType -eq $type }); if ($hit.Count) { return $hit[0] }; Start-Sleep 1 } }
  # the app window: the pid's one top-level window before any dialog (its title may name the room, so it is not matched by name)
  for ($i = 0; $i -lt 30 -and -not ($win = @($A::RootElement.FindAll($T::Children, $byPid))[0]); $i++) { Start-Sleep 1 }
  if (-not $win) { return "fail no window for pid $($script:App.Id)" }
  if (-not ("WckInput" -as [type])) { Add-Type 'using System; using System.Runtime.InteropServices; public static class WckInput { [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e); [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); }' }
  $named = { param($name) [Windows.Automation.PropertyCondition]::new($A::NameProperty, $name) }
  $press = { param($e) $q = $e.Current.BoundingRectangle; $x = [int]($q.X + $q.Width / 2); $y = [int]($q.Y + $q.Height / 2)
    if ($A::FromPoint([Windows.Point]::new($x, $y)).Current.ProcessId -ne $script:App.Id) { return $false }
    $null = [WckInput]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 200; [WckInput]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero); [WckInput]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero); $true }
  $front = [IntPtr]$win.Current.NativeWindowHandle; $null = [WckInput]::SetForegroundWindow($front); Start-Sleep 1
  if ([WckInput]::GetForegroundWindow() -ne $front) { return "fail the Murage window is not in front, so Alt cannot show its menu bar" }
  [WckInput]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 80; [WckInput]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  # Help from the menu bar itself: the page may have a Help button of its own
  $isBar = [Windows.Automation.PropertyCondition]::new($A::ControlTypeProperty, [Windows.Automation.ControlType]::MenuBar); $help = $null
  for ($i = 0; $i -lt 10 -and -not $help; $i++) { Start-Sleep 1; foreach ($bar in $win.FindAll($T::Descendants, $isBar)) { if (-not $help) { $help = $bar.FindFirst($T::Descendants, (& $named "Help")) } } }
  if (-not $help) { return "fail no Help menu in the window" }
  if (-not (& $press $help)) { return "fail another window covers the Help menu" }
  # the ellipsis by number: Windows PowerShell 5.1 reads this file in the ANSI code page, so a literal one never matches
  $item = & $find $T::Descendants $A::RootElement "Prepare to reinstall Murage 1.0.25$([char]0x2026)" ([Windows.Automation.ControlType]::MenuItem) 10
  if (-not $item) { return "absent" }
  $item.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
  # this dialog belongs to the app window, so it is listed under that window, not on the desktop
  $confirm = & $find $T::Descendants $A::RootElement "Prepare to reinstall Murage 1.0.25" ([Windows.Automation.ControlType]::Window) 30
  if (-not $confirm) { return "fail the item opened no 'Prepare to reinstall Murage 1.0.25' confirm" }
  Start-Sleep 1; $go = $confirm.FindFirst($T::Descendants, (& $named "Prepare and quit"))
  if (-not $go) { return "fail no 'Prepare and quit' button" }
  if (-not (& $press $go)) { return "fail another window covers the confirm" }
  # The step back runs, then one "Murage" dialog says how it ended; only "Ready for Murage 1.0.25." is ready.
  for ($i = 0; $i -lt 600; $i++) { $d = @($A::RootElement.FindAll($T::Children, $byPid) | Where-Object { $_.Current.Name -eq "Murage" -and $_ -ne $win -and $_.FindFirst($T::Descendants, (& $named "Quit")) })
    if ($d.Count) { break }; Start-Sleep 1 }
  if (-not $d.Count) { return "fail no result dialog 600 s after 'Prepare and quit'" }
  $text = @($d[0].FindAll($T::Descendants, [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name }) -join " | "
  "W5b dialog: $text" | Add-Content "$Evidence\run.log"
  Start-Sleep 1; if (-not (& $press $d[0].FindFirst($T::Descendants, (& $named "Quit")))) { return "fail another window covers the result dialog: $text" }
  if ($text -notmatch 'Ready for Murage 1\.0\.25\.') { return "fail the step back ended with: $text" }
  "ready" }
# W5b (H124c (b), MAIN-RULING :36628): on the 1.0.26 folder W5c left, the real Help item prepares the step back to its Ready dialog; the
# real 1.0.25 installed over that folder then OPENS THE APP (not "Murage needs a newer version"); 1.0.26 installed over it again opens the
# app, data-version.json names 1.0.26, and every saved chat line and the memory record count are what they were before the step back.
function W5b {
  $before = Rows w5b-before
  if ($before -eq "error") { Rec W5b FAIL "cannot read the chat lines and memory records before the step back"; return }
  $clock = [Diagnostics.Stopwatch]::StartNew(); Boot w5b; $st = Settle $clock
  if ($st -ne "app") { Rec W5b FAIL "1.0.26 shows $st before the step back"; Down w5b; return }
  $r = Invoke-HelpStepBack25; Cdp shot "$Evidence\W5b-prepare.png" | Out-Null
  if ($r -eq "absent") { Down w5b; Rec W5b NOT-RUN "this build has no Help > Prepare to reinstall Murage 1.0.25 item"; return }
  if ($r -ne "ready") { Down w5b; Rec W5b FAIL "prepare: $($r -replace '^fail ', '')"; return }
  if (-not $script:App.WaitForExit(60000)) { Down w5b; Rec W5b FAIL "Murage did not quit after Ready"; return }
  $script:App = $null; for ($i = 0; $i -lt 30 -and @(Get-MurageProcs "after the step back").Count; $i++) { Start-Sleep 1 }
  if ($r = Install-Verified $Old25 $Old25Sha256 "1.0.25" $osig.SignerCertificate.Thumbprint) { Rec W5b FAIL "1.0.25 install: $r"; return }
  $clock = [Diagnostics.Stopwatch]::StartNew(); Boot w5b25; $st25 = Settle $clock; Cdp shot "$Evidence\W5b-125.png" | Out-Null; Down w5b25
  if ($st25 -ne "app") { Rec W5b FAIL "1.0.25 over the prepared folder shows $st25, not the app"; return }
  if ($r = Install-Verified $Setup $Sha256 "1.0.26" $isig.SignerCertificate.Thumbprint) { Rec W5b FAIL "1.0.26 reinstall: $r"; return }
  $clock = [Diagnostics.Stopwatch]::StartNew(); Boot w5b26; $st26 = Settle $clock; Cdp shot "$Evidence\W5b-126.png" | Out-Null; Down w5b26
  $dv = try { "$((Get-Content -Raw -LiteralPath "$Evidence\data\data-version.json" -ErrorAction Stop | ConvertFrom-Json).newest)" } catch { "unreadable" }
  $after = Rows w5b-after
  if ($st26 -eq "app" -and $dv -like "1.0.26*" -and $after -eq $before) { Rec W5b PASS "Help item Ready; 1.0.25 opens the app; 1.0.26 reopens the app, data-version.json names $dv, chat lines and memory records unchanged ($before)" }
  else { Rec W5b FAIL "1.0.25 opened the app; 1.0.26 again shows $st26, data-version.json names '$dv', rows before '$before' after '$after'" }
}

Boot w3; Cdp shot "$Evidence\W3-terms.png" | Out-Null
$st = State
if ($st -ne "terms") { Rec W3 FAIL "fresh profile shows $st, not the Terms screen"; Stop-Canary "W3: no Terms screen on a fresh profile" }
$c = Cdp accept-terms; $st = State; Cdp shot "$Evidence\W3.png" | Out-Null
if ($c -eq 0 -and $st -eq "app") { Rec W3 PASS "fixture profile boots (installed version $after, W2); Terms accepted through the window; the app shows" }
else { Rec W3 FAIL "after accepting Terms the window shows $st (accept-terms exit $c)"; Stop-Canary "W3: not past Terms, so W4/W5 would test the gate" }
Down w3
Boot w4; Cdp shot "$Evidence\W4.png" | Out-Null
$st = State
if ($st -eq "app") { Rec W4 PASS "restart opens the app on the same profile (Terms stay accepted)" } else { Rec W4 FAIL "after restart the window shows $st" }
Down w4

# ---- W5 step back ------------------------------------------------------------------------------------------------------------------------
if ($Old25) {
  if (-not $Old25Sha256 -or (Sha $Old25) -ne $Old25Sha256.ToLower()) { Rec W5a FAIL "1.0.25 installer sha256 missing or mismatch"; Stop-Canary "unverified rollback installer: not run" }
  $osig = Get-AuthenticodeSignature -LiteralPath $Old25
  if ($osig.Status -ne "Valid" -or $osig.SignerCertificate.Subject -notmatch "Ferrox") { Rec W5a FAIL "1.0.25 installer: $($osig.Status) $($osig.SignerCertificate.Subject)"; Stop-Canary "rollback installer not signed by Ferrox: not run" }
  Assert-NotRunning "before the 1.0.25 reinstall"
  $fpBefore = Fingerprint "data-before-W5a.txt"
  $script:Trust = $null
  $p = Start-Process -FilePath $Old25 -ArgumentList "/S" -PassThru -Wait
  if ($p.ExitCode -ne 0) { Rec W5a FAIL "1.0.25 installer exit $($p.ExitCode)"; Stop-Canary "rollback install failed: nothing launched" }
  $rsig = Get-AuthenticodeSignature -LiteralPath $Exe
  if ($rsig.Status -ne "Valid" -or $rsig.SignerCertificate.Subject -notmatch "Ferrox" -or $rsig.SignerCertificate.Thumbprint -ne $osig.SignerCertificate.Thumbprint) { Rec W5a FAIL "reinstalled Murage.exe: $($rsig.Status) $($rsig.SignerCertificate.Subject)"; Stop-Canary "reinstalled exe not signed by Ferrox: never launched" }
  $v = (Get-Item $Exe).VersionInfo.ProductVersion
  if ($v -notlike "1.0.25*") { Rec W5a FAIL "reinstall gave $v"; Rec W5c NOT-RUN "1.0.25 was not installed, nothing stepped back" } else {
    $script:Trust = @{ Ver = "1.0.25"; Thumb = $osig.SignerCertificate.Thumbprint }   # the 1.0.25 installer's own signer
    # H263 (:35954): 1.0.25 first shows its start-up splash (a data: page, "Finishing the update"), then refuses. Keep reading the window
    # through the splash for at least 180 s after the launch; only the refusal, or another screen (the app, Terms, recovery), ends the wait.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Boot w5
    $st = Settle $clock
    Cdp shot "$Evidence\W5a.png" | Out-Null
    Down w5
    $fpAfter = Fingerprint "data-after-W5a.txt"
    $diff = @(Compare-StepBack $fpBefore $fpAfter)
    if ($st -eq "refusal-newer-data" -and -not $diff.Count) { Rec W5a PASS "1.0.25 shows 'Murage needs a newer version'; data folder unchanged except the files 1.0.25 may write ($(@($fpBefore).Count) entries before, $(@($fpAfter).Count) after)" }
    else { Rec W5a FAIL "1.0.25 shows $st; data folder entries changed outside the allowed list: $(if ($diff.Count) { $diff -join ', ' } else { 'none' })" }
    W5c
  }
} else { Rec W5a NOT-RUN "no -Old25 installer given" }
if (-not $Old25) { Rec W5c NOT-RUN "no -Old25 installer given (nothing stepped back)"; Rec W5b NOT-RUN "no -Old25 installer given (nothing to step back to)" }
elseif (-not $script:W5cPass) { Rec W5b NOT-RUN "W5c did not pass (W5c names why): W5b needs a verified 1.0.26 reopen first; nothing launched" }
else { W5b }

# The shared gate VM is left with whatever this run installed; say so, so the next lane's W2 is not silently NOT-RUN.
$left = if (Test-Path $Exe) { (Get-Item $Exe).VersionInfo.ProductVersion } else { "none" }
Rec LEFT-INSTALLED INFO "gate box now has Murage $left (was $before); MAIN restores 1.0.25 (installer or gate snapshot) before the next W2 run"
Log "DONE"
} catch { Log "$_"; $code = 1 }
finally {
  # Any STOP or terminating error: never leave the app this script started running with its CDP port open (process object, not a name).
  if ($script:App -and -not $script:App.HasExited) { $script:App | Stop-Process -ErrorAction SilentlyContinue; $null = $script:App.WaitForExit(30000); Log "cleanup: stopped pid $($script:App.Id)" }
  Remove-Item Env:ELECTRON_RUN_AS_NODE, Env:MURAGE_DATA_DIR, Env:MURAGE_USER_DATA -ErrorAction SilentlyContinue
}
if ($script:Failed -and $code -eq 0) { $code = 1 }   # a FAIL row without a STOP still fails the run
Get-Content $Res
exit $code
