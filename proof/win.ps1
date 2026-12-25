# win.ps1 <verb> ...: what needs Windows itself. Real mouse, pictures of the whole screen, the tray, and facts about the install. Prints one JSON value.
param([Parameter(Mandatory)][string]$verb,[string]$a,[string]$b,[string]$c)
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $home1="$env:LOCALAPPDATA\Programs\Murage"
function Out($v){ ConvertTo-Json -InputObject $v -Compress -Depth 6 }
# The background check of the app starts Murage.exe by the Windows task list, app open or not: those processes and their children are named apart.
function Procs(){ $all=@(Get-CimInstance Win32_Process); $m=@($all | ? { $_.ExecutablePath -and $_.ExecutablePath -like "$home1\*" }); $s=@($m | ? { $_.CommandLine -match 'murage-sentinel-scan|MurageSentinel' } | % { [int]$_.ProcessId })
  do { $n=$s.Count; $s=@($s+@($m | ? { $s -contains [int]$_.ParentProcessId } | % { [int]$_.ProcessId }) | Select -Unique) } while($s.Count -gt $n)
  $i=@($all | ? { $_.Name -match '^(Murage-.*-setup|Un_[A-Z]|Uninstall Murage|old-uninstaller)\.exe$' -or ($_.ExecutablePath -like '*murage-updater*') })
  $ids=@($m | % { [int]$_.ProcessId })   # main = started from outside the app, not a helper the app started itself
  @(@($m)+@($i) | % { [pscustomobject]@{ pid=[int]$_.ProcessId; name=$_.Name; main=($_.Name -eq 'Murage.exe' -and $_.CommandLine -notmatch '--type=' -and $s -notcontains [int]$_.ProcessId -and $ids -notcontains [int]$_.ParentProcessId); parent=[int]$_.ParentProcessId; line="$($_.CommandLine)" -replace '[0-9A-Za-z_-]{24,}','...'; background=($s -contains [int]$_.ProcessId); installer=($m -notcontains $_) } }) }
function Load(){
  Add-Type -AssemblyName WindowsBase,UIAutomationClient,UIAutomationTypes,System.Windows.Forms,System.Drawing
  Add-Type -TypeDefinition @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class U {
  [StructLayout(LayoutKind.Sequential)] public struct R { public int L,T,Rt,B; } [StructLayout(LayoutKind.Sequential)] public struct P { public int X,Y; } [StructLayout(LayoutKind.Sequential)] public struct ID { public uint cb; public IntPtr h; public uint id; public Guid g; }
  public delegate bool EP(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y); [DllImport("user32.dll")] public static extern void mouse_event(uint f,uint x,uint y,uint d,UIntPtr e);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int n); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(P p); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("shell32.dll")] static extern int Shell_NotifyIconGetRect(ref ID i, out R r); [DllImport("user32.dll")] static extern bool EnumWindows(EP p, IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  public static uint At(int x,int y){ uint p; GetWindowThreadProcessId(WindowFromPoint(new P{X=x,Y=y}),out p); return p; }
  public static string Icon(int pid){ string o="none"; EnumWindows((h,l)=>{ uint p; GetWindowThreadProcessId(h,out p); var s=new StringBuilder(256); GetClassNameW(h,s,256); if(p==pid && s.ToString().IndexOf("NotifyIconHost")>=0){ for(uint k=0;k<16;k++){ var i=new ID{h=h,id=k}; i.cb=(uint)Marshal.SizeOf(i); R r; int hr=Shell_NotifyIconGetRect(ref i,out r); if(hr==0||hr==1){ o=(hr==1?"hidden:":"")+((r.L+r.Rt)/2)+","+((r.T+r.B)/2); return false; } } } return true; },IntPtr.Zero); return o; }
}
'@
  $null=[U]::SetProcessDPIAware() }
function Click([int]$x,[int]$y,[bool]$right=$false){ $null=[U]::SetCursorPos($x,$y); Start-Sleep -Milliseconds 200; $d,$u=$(if($right){8,16}else{2,4}); [U]::mouse_event($d,0,0,0,[UIntPtr]::Zero); [U]::mouse_event($u,0,0,0,[UIntPtr]::Zero) }
function Shot([string]$f){ $r=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $m=New-Object Drawing.Bitmap $r.Width,$r.Height; $g=[Drawing.Graphics]::FromImage($m); $g.CopyFromScreen(0,0,0,0,$m.Size); $g.Dispose(); $m.Save($f); $m.Dispose() }
switch($verb){
  'procs' { Out @(Procs) }
  'facts' {   # everything this computer knows about the installed app
    $exe="$home1\Murage.exe"; $sig=$(if(Test-Path $exe){ Get-AuthenticodeSignature $exe }); $keys='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
    $un=@($keys | ? { Test-Path $_ } | % { Get-ChildItem $_ } | % { Get-ItemProperty $_.PSPath } | ? { "$($_.DisplayName)" -like 'Murage*' } | % { [pscustomobject]@{ name=$_.DisplayName; version=$_.DisplayVersion; command=$_.UninstallString } })
    $roots="$env:LOCALAPPDATA\Programs",$env:ProgramFiles,${env:ProgramFiles(x86)}; $copies=@($roots | % { Get-ChildItem $_ -Directory -Filter '*murage*' -ErrorAction SilentlyContinue } | % { $_.FullName })
    $exes=@(Get-ChildItem "$env:LOCALAPPDATA\Programs" -Recurse -Filter 'Murage.exe' -ErrorAction SilentlyContinue | % { $_.FullName })
    $links=@("$env:APPDATA\Microsoft\Windows\Start Menu","$env:ProgramData\Microsoft\Windows\Start Menu",[Environment]::GetFolderPath('Desktop') | % { Get-ChildItem $_ -Recurse -Filter '*Murage*.lnk' -ErrorAction SilentlyContinue } | % { $_.FullName })
    Out ([pscustomobject]@{ version=$(if($sig){ (Get-Item $exe).VersionInfo.FileVersion }); signature="$($sig.Status)"; signer="$($sig.SignerCertificate.Subject)"; stamped=[bool]$sig.TimeStamperCertificate; uninstall=$un; copies=$copies; exes=$exes; links=$links }) }
  'signature' { $s=Get-AuthenticodeSignature $a; Out "$($s.Status) $($s.SignerCertificate.Subject)" }
  'cert' {   # a one-day authority for the loopback pages, trusted on this throwaway runner only
    $ca=New-SelfSignedCertificate -Subject 'CN=update proof, one day' -CertStoreLocation Cert:\LocalMachine\My -KeyUsage CertSign,DigitalSignature -KeyExportPolicy Exportable -NotAfter (Get-Date).AddDays(1) -TextExtension @('2.5.29.19={text}CA=true')
    $leaf=New-SelfSignedCertificate -Subject 'CN=github.com' -DnsName 'github.com','api.github.com','raw.githubusercontent.com' -Signer $ca -CertStoreLocation Cert:\LocalMachine\My -NotAfter (Get-Date).AddHours(12)
    $null=Export-Certificate -Cert $ca -FilePath "$a.cer"; $null=Import-Certificate -FilePath "$a.cer" -CertStoreLocation Cert:\LocalMachine\Root
    $null=Export-PfxCertificate -Cert $leaf -FilePath $a -Password (ConvertTo-SecureString $env:PROOF_PASS -AsPlainText -Force) -ChainOption EndEntityCertOnly -CryptoAlgorithmOption AES256_SHA256; Out 'made' }
  'shot' { Load; Shot $a; Out 'shot' }
  'front' { Load; $h=(Get-Process -Id ([int]$a)).MainWindowHandle; $null=[U]::ShowWindow($h,6); Start-Sleep -Milliseconds 700; $null=[U]::ShowWindow($h,9); $null=[U]::SetForegroundWindow($h); Start-Sleep 1; Out "window $h" }
  'click' { Load; $q=[U]::At([int]$a,[int]$b); $n=(Get-Process -Id $q -ErrorAction SilentlyContinue).ProcessName; Click ([int]$a) ([int]$b); Out ([pscustomobject]@{ pid=[int]$q; name=$n }) }
  'traypick' {   # right click on the app's own tray icon, then a click on the named line of its menu
    Load; $id=[int]$a; $AE=[Windows.Automation.AutomationElement]; $TS=[Windows.Automation.TreeScope]; function PC($p,$v){ New-Object Windows.Automation.PropertyCondition($p,$v) }
    $x=[U]::Icon($id); if($x -eq 'none'){ Shot "$c-none.png"; Out 'no tray icon'; exit 0 }; $how='in the bar'
    # an icon Windows keeps in the hidden list is reported at the place of the arrow that opens that list
    $p=[int[]](($x -replace 'hidden:','') -split ','); $under=$AE::FromPoint((New-Object Windows.Point $p[0],$p[1])).Current.Name
    if($x -like 'hidden:*' -or $under -notlike 'Murage*'){ $how='in the hidden list'; Click $p[0] $p[1]; $to=$null; $seen=@()
      for($i=0;$i -lt 10 -and -not $to;$i++){ Start-Sleep -Milliseconds 400; $n="$([U]::Icon($id))" -replace 'hidden:',''; if($n -ne 'none' -and $n -ne ($p -join ',')){ $to=$n; break }   # Windows now names the place in the open list
        for($dy=30;$dy -le 100 -and -not $to;$dy+=14){ for($dx=-140;$dx -le 140;$dx+=14){ $e=$AE::FromPoint((New-Object Windows.Point ($p[0]+$dx),($p[1]-$dy))).Current; $seen+="$($e.Name)"; if($e.Name -like 'Murage*' -and $e.BoundingRectangle.Width -lt 80){ $r=$e.BoundingRectangle; $to="$([int]($r.X+$r.Width/2)),$([int]($r.Y+$r.Height/2))"; break } } } }
      Shot "$c-list.png"; if(-not $to){ Out "icon $how at the arrow $x, the open list shows [$(@($seen | Select -Unique) -join ' / ')]"; exit 0 }; $x=$to }
    $p=[int[]]($x -split ','); Click $p[0] $p[1] $true; $ids=@(Procs | % { $_.pid }); $items=@()
    for($i=0;$i -lt 25 -and -not $items.Count;$i++){ Start-Sleep -Milliseconds 300; foreach($w in $AE::RootElement.FindAll($TS::Children,[Windows.Automation.Condition]::TrueCondition)){ if($ids -contains $w.Current.ProcessId -and $w.Current.BoundingRectangle.Width -lt 500){ $items+=@($w.FindAll($TS::Descendants,(PC $AE::ControlTypeProperty ([Windows.Automation.ControlType]::MenuItem)))) } } }
    Shot "$c-menu.png"; $names=($items | % { $_.Current.Name }) -join ' / '; $hit=@($items | ? { $_.Current.Name -like $b })[0]; if(-not $hit){ Out "icon $how at $x, no line '$b' in the menu [$names]"; exit 0 }
    $r=$hit.Current.BoundingRectangle; Click ([int]($r.X+$r.Width/2)) ([int]($r.Y+$r.Height/2)); Out "clicked '$($hit.Current.Name)' of [$names], icon $how" }
  default { throw "no verb $verb" }
}
