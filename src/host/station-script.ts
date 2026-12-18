/**
 * Static remote PowerShell bootstrap for the SuperFish remote station (Windows PowerShell 5.1).
 *
 * SECURITY / INJECTION MODEL
 *  - `STATION_BOOTSTRAP_POWERSHELL` is the only thing sent via `powershell.exe -EncodedCommand`
 *    (as UTF-16LE base64). It is a tiny, static loader: it reads UTF-8 JSON from stdin, pulls
 *    `stationScript` from it and runs that script through a ScriptBlock. This extra hop exists
 *    because Windows' CreateProcess command line is capped at 32,767 UTF-16 units — a full
 *    PowerShell script base64'd into -EncodedCommand would exceed that limit.
 *  - `stationScript` is ALWAYS the local compile-time constant `STATION_REMOTE_POWERSHELL_SCRIPT`
 *    attached by `src/host/station-ssh.ts`; no task text / message content / remote input is ever
 *    accepted into that field. Every dynamic value (paths, task ids, prompt text, file bytes)
 *    travels as data inside the UTF-8 stdin JSON and is validated again inside the script.
 *  - This script never embeds a target machine path, user name, host name, drive letter or
 *    credential value. The only credentials-related action is an existence check (`Test-Path`)
 *    on the credentials file path derived from the remote `USERPROFILE`; content is never read.
 *
 * Wire protocol: the script writes EXACTLY one line `SF_STATION_JSON:<compact-json>` to stdout.
 *  success -> {"ok":true,"data":{...}}
 *  failure -> {"ok":false,"code":"UPPER_CODE","message":"..."}
 * Diagnostics go to stderr only. All files are UTF-8 without BOM and replaced atomically.
 *
 * Ops: probe (read-only), initialize (idempotent full provisioning), enqueue, status,
 * fetch_artifact (chunked), ack, remove_autostart.
 *
 * NOTE: keep this file free of template-literal backticks and `${` sequences.
 */
export const STATION_REMOTE_POWERSHELL_SCRIPT = String.raw`param($p)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

function Write-Protocol($obj) {
  $json = $obj | ConvertTo-Json -Depth 16 -Compress
  [Console]::Out.WriteLine('SF_STATION_JSON:' + $json)
  [Console]::Out.Flush()
}

function Throw-Coded([string]$code, [string]$message) {
  throw ($code + '::' + $message)
}

function New-List { return ,(New-Object System.Collections.ArrayList) }

function Test-Reparse([string]$path) {
  try {
    $item = Get-Item -LiteralPath $path -Force -ErrorAction Stop
    return (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
  } catch { return $false }
}

function Get-Utf8NoBom { return (New-Object System.Text.UTF8Encoding($false)) }

function Write-TextAtomic([string]$path, [string]$text, $encoding) {
  if ($null -eq $encoding) { $encoding = Get-Utf8NoBom }
  $dir = [System.IO.Path]::GetDirectoryName($path)
  if (-not [System.IO.Directory]::Exists($dir)) { [System.IO.Directory]::CreateDirectory($dir) | Out-Null }
  $tmp = $path + '.tmp.' + [Guid]::NewGuid().ToString('N')
  [System.IO.File]::WriteAllText($tmp, $text, $encoding)
  if ([System.IO.File]::Exists($path)) {
    try { [System.IO.File]::Replace($tmp, $path, $null) }
    catch { [System.IO.File]::Delete($path); [System.IO.File]::Move($tmp, $path) }
  } else {
    [System.IO.File]::Move($tmp, $path)
  }
}

function Write-BytesAtomic([string]$path, [byte[]]$bytes) {
  $dir = [System.IO.Path]::GetDirectoryName($path)
  if (-not [System.IO.Directory]::Exists($dir)) { [System.IO.Directory]::CreateDirectory($dir) | Out-Null }
  $tmp = $path + '.tmp.' + [Guid]::NewGuid().ToString('N')
  [System.IO.File]::WriteAllBytes($tmp, $bytes)
  if ([System.IO.File]::Exists($path)) {
    try { [System.IO.File]::Replace($tmp, $path, $null) }
    catch { [System.IO.File]::Delete($path); [System.IO.File]::Move($tmp, $path) }
  } else {
    [System.IO.File]::Move($tmp, $path)
  }
}

function Get-Sha256HexOfBytes([byte[]]$bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $hash = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
  return [BitConverter]::ToString($hash).Replace('-', '').ToLowerInvariant()
}

function Get-FileSha256Hex([string]$path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $fs = [System.IO.File]::OpenRead($path)
  try { $hash = $sha.ComputeHash($fs) } finally { $fs.Dispose(); $sha.Dispose() }
  return [BitConverter]::ToString($hash).Replace('-', '').ToLowerInvariant()
}

function Read-TextUtf8([string]$path) {
  if (-not [System.IO.File]::Exists($path)) { return $null }
  return [System.IO.File]::ReadAllText($path, (Get-Utf8NoBom)).TrimStart([char]0xFEFF)
}

function Read-JsonFile([string]$path) {
  try {
    $raw = Read-TextUtf8 $path
    if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
    return ($raw | ConvertFrom-Json)
  } catch { return $null }
}

function Get-UserProfilePath {
  $up = [string]$env:USERPROFILE
  if ([string]::IsNullOrWhiteSpace($up)) {
    try { $up = [Environment]::GetFolderPath('UserProfile') } catch { $up = '' }
  }
  return $up.Trim().TrimEnd('\')
}

function Normalize-WorkDir([string]$raw) {
  if ($null -eq $raw -or $raw.Length -eq 0) { Throw-Coded 'INVALID_STATION_WORK_DIR' 'workDir is empty' }
  $raw = $raw.Trim()
  if ($raw.Length -gt 240) { Throw-Coded 'INVALID_STATION_WORK_DIR' 'workDir is too long' }
  $bad = [char[]](0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,34,39,96,36,59,38,124,60,62,94,42,63)
  if ($raw.IndexOfAny($bad) -ge 0) { Throw-Coded 'INVALID_STATION_WORK_DIR' 'workDir contains unsupported characters' }
  if ($raw -notmatch '^[A-Za-z]:\\') { Throw-Coded 'INVALID_STATION_WORK_DIR' 'workDir must be an absolute Windows drive path' }
  $normalized = $raw.Replace('/', '\').TrimEnd('\')
  $parts = @($normalized.Split([char]92))
  if ($parts.Length -lt 2) { Throw-Coded 'INVALID_STATION_WORK_DIR' 'workDir must not be a drive root' }
  for ($i = 1; $i -lt $parts.Length; $i++) {
    $seg = $parts[$i]
    if ($seg.Length -eq 0) { continue }
    if ($seg -eq '.' -or $seg -eq '..') { Throw-Coded 'INVALID_STATION_WORK_DIR' 'workDir must not contain dot segments' }
    if ($seg -ne $seg.TrimEnd(' ', '.')) { Throw-Coded 'INVALID_STATION_WORK_DIR' 'workDir contains an ambiguous segment' }
  }
  if ($normalized -match '^[A-Za-z]:$') { Throw-Coded 'INVALID_STATION_WORK_DIR' 'workDir must not be a drive root' }
  $rel = $normalized.Substring(3).ToLowerInvariant()
  $top = @($rel.Split([char]92))[0]
  if ($top -eq 'windows' -or $top -eq 'program files' -or $top -eq 'program files (x86)' -or $top -eq 'users' -or $rel -match '^windows(\\|$)') {
    Throw-Coded 'INVALID_STATION_WORK_DIR' 'workDir must not be a system directory'
  }
  try { $full = [System.IO.Path]::GetFullPath($normalized).TrimEnd('\') } catch { Throw-Coded 'INVALID_STATION_WORK_DIR' 'workDir is not a valid path' }
  if ($full -notmatch '^[A-Za-z]:\\') { Throw-Coded 'INVALID_STATION_WORK_DIR' 'workDir is not an absolute Windows path' }
  return $full
}

function Assert-OptionalWinPath([string]$raw, [string]$code, [string]$label) {
  if ([string]::IsNullOrWhiteSpace($raw)) { return '' }
  $raw = $raw.Trim()
  if ($raw.Length -gt 260) { Throw-Coded $code ($label + ' is too long') }
  if ($raw -notmatch '^[A-Za-z]:\\') { Throw-Coded $code ($label + ' must be an absolute Windows path') }
  $bad = [char[]](0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,34,60,62,124,63,42)
  if ($raw.IndexOfAny($bad) -ge 0) { Throw-Coded $code ($label + ' contains unsupported characters') }
  foreach ($seg in @($raw.Replace('/', '\').Split([char]92))) {
    if ($seg -eq '..' -or $seg -eq '.') { Throw-Coded $code ($label + ' must not contain dot segments') }
  }
  try { return [System.IO.Path]::GetFullPath($raw.Replace('/', '\')) } catch { Throw-Coded $code ($label + ' is not a valid path') }
}

function Test-NodeVersionSatisfies([string]$version) {
  if ($version -match '(\d+)\.(\d+)\.(\d+)') {
    $maj = [int]$Matches[1]; $min = [int]$Matches[2]; $pat = [int]$Matches[3]
    if ($maj -gt 24) { return $true }
    if ($maj -eq 24 -and $min -gt 22) { return $true }
    if ($maj -eq 24 -and $min -eq 22 -and $pat -ge 3) { return $true }
  }
  return $false
}

function Test-DshVersionSatisfies([string]$version) {
  $v = ([string]$version).Trim()
  if ($v -match '(?m)^v?0\.3\.0-rc\.4\s*$') { return $true }
  return $false
}

function Invoke-NodeCapture([string]$nodePath, [string[]]$arguments, [int]$timeoutMs, [string]$workingDir, [hashtable]$envSet) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $nodePath
  $psi.Arguments = (@($arguments) -join ' ')
  $psi.WorkingDirectory = $workingDir
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = $false
  $keys = @($psi.EnvironmentVariables.Keys)
  foreach ($k in $keys) {
    if ($k -match '^(?i)(DSH_|DEEPSEEK_)') { try { $psi.EnvironmentVariables.Remove($k) } catch { } }
  }
  if ($null -ne $envSet) {
    foreach ($k in $envSet.Keys) { $psi.EnvironmentVariables[[string]$k] = [string]$envSet[$k] }
  }
  $proc = [System.Diagnostics.Process]::Start($psi)
  $outTask = $proc.StandardOutput.ReadToEndAsync()
  $errTask = $proc.StandardError.ReadToEndAsync()
  $exited = $proc.WaitForExit($timeoutMs)
  if (-not $exited) {
    try { $proc.Kill() } catch { }
    return @{ exitCode = -1; timedOut = $true; stdout = ''; stderr = '' }
  }
  try { $proc.WaitForExit() } catch { }
  $out = ''
  $err = ''
  try { $out = $outTask.GetAwaiter().GetResult() } catch { $out = '' }
  try { $err = $errTask.GetAwaiter().GetResult() } catch { $err = '' }
  if ($out.Length -gt 1048576) { $out = $out.Substring(0, 1048576) }
  if ($err.Length -gt 262144) { $err = $err.Substring(0, 262144) }
  return @{ exitCode = $proc.ExitCode; timedOut = $false; stdout = $out; stderr = $err }
}

# ---------------------------------------------------------------------------
# Candidate discovery (probe only; read-only)
# ---------------------------------------------------------------------------
$script:NodeList = New-List
$script:NodeSeen = @{}
$script:DshList = New-List
$script:DshSeen = @{}

function Add-NodeCandidate([string]$path, [string]$source) {
  try {
    if ([string]::IsNullOrWhiteSpace($path)) { return }
    $path = $path.Trim().Trim('"')
    if ($path -notmatch '^[A-Za-z]:\\') { return }
    if (-not [System.IO.File]::Exists($path)) { return }
    $key = $path.ToLowerInvariant()
    if ($script:NodeSeen.ContainsKey($key)) { return }
    $script:NodeSeen[$key] = $true
    if ($script:NodeList.Count -ge 16) { return }
    $ver = ''
    try {
      $r = Invoke-NodeCapture $path @('--version') 6000 ([System.IO.Path]::GetDirectoryName($path)) $null
      if (-not $r.timedOut -and $r.exitCode -eq 0) {
        $first = @($r.stdout -split ([string][char]10))[0].Trim()
        if ($first -match '(?i)v?\d+\.\d+\.\d+') { $ver = ([regex]::Match($first, 'v?\d+\.\d+\.\d+')).Value }
      }
    } catch { $ver = '' }
    $sat = $false
    if ($ver -ne '') { $sat = Test-NodeVersionSatisfies $ver }
    [void]$script:NodeList.Add(@{ path = $path; version = $ver; satisfies = $sat; source = $source })
  } catch { }
}

function Add-DshCandidate([string]$entry, [string]$source, [string]$nodePath) {
  try {
    if ([string]::IsNullOrWhiteSpace($entry)) { return }
    $entry = $entry.Trim().Trim('"')
    if ($entry -notmatch '^[A-Za-z]:\\') { return }
    if (-not [System.IO.File]::Exists($entry)) { return }
    $key = $entry.ToLowerInvariant()
    if ($script:DshSeen.ContainsKey($key)) { return }
    $script:DshSeen[$key] = $true
    if ($script:DshList.Count -ge 16) { return }
    $ver = ''
    if (-not [string]::IsNullOrWhiteSpace($nodePath)) {
      try {
        $r = Invoke-NodeCapture $nodePath @($entry, '--version') 8000 ([System.IO.Path]::GetDirectoryName($entry)) $null
        if (-not $r.timedOut -and $r.exitCode -eq 0) {
          $lines = @($r.stdout -split ([string][char]10) | Where-Object { $_.Trim().Length -gt 0 })
          if ($lines.Length -gt 0) { $ver = $lines[0].Trim() }
        }
      } catch { $ver = '' }
    }
    $sat = $false
    if ($ver -ne '') { $sat = Test-DshVersionSatisfies $ver }
    [void]$script:DshList.Add(@{ entry = $entry; version = $ver; satisfies = $sat; source = $source; nodePath = $nodePath })
  } catch { }
}

function Get-CommandPathQuiet([string]$name) {
  try {
    $c = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $c -and $c.Source) { return [string]$c.Source }
  } catch { }
  return ''
}

function Get-ProcessSnapshot {
  try {
    return @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  } catch { return @() }
}

function Extract-ExeTokens([string]$cmdLine) {
  $out = @()
  if ([string]::IsNullOrWhiteSpace($cmdLine)) { return $out }
  foreach ($m in [regex]::Matches($cmdLine, '"([^"]+\.exe)"|([^\s"]+\.exe)')) {
    if ($m.Groups[1].Success) { $out += $m.Groups[1].Value } else { $out += $m.Groups[2].Value }
  }
  return $out
}

function Extract-JsTokens([string]$cmdLine) {
  $out = @()
  if ([string]::IsNullOrWhiteSpace($cmdLine)) { return $out }
  foreach ($m in [regex]::Matches($cmdLine, '"([^"]+\.(?:js|mjs|cjs))"|([^\s"]+\.(?:js|mjs|cjs))')) {
    if ($m.Groups[1].Success) { $out += $m.Groups[1].Value } else { $out += $m.Groups[2].Value }
  }
  return $out
}

function Get-CandidateRoots {
  $roots = New-List
  $seen = @{}
  $sd = [string]$env:SystemDrive
  if ($sd -match '^[A-Za-z]:') { $seen[$sd.ToLowerInvariant()] = $true; [void]$roots.Add($sd + '\') }
  try {
    foreach ($d in [System.IO.DriveInfo]::GetDrives()) {
      if ($d.DriveType -eq [System.IO.DriveType]::Fixed -and $d.IsReady) {
        $n = $d.Name
        if ($n -and -not $seen.ContainsKey($n.ToLowerInvariant())) { $seen[$n.ToLowerInvariant()] = $true; [void]$roots.Add($n) }
      }
    }
  } catch { }
  return $roots
}

function Invoke-Probe($p) {
  $work = Normalize-WorkDir ([string]$p.workDir)
  $profile = [string]$p.profile
  if ([string]::IsNullOrWhiteSpace($profile)) { $profile = 'superfish-station' }
  if ($profile -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') { Throw-Coded 'INVALID_STATION_PROFILE' 'profile is invalid' }
  $userProfile = Get-UserProfilePath
  $credPath = Join-Path (Join-Path $userProfile '.dsh') '.credentials.yaml'
  $credExists = $false
  $credSize = 0
  try {
    if ([System.IO.File]::Exists($credPath)) { $credExists = $true; $credSize = (New-Object System.IO.FileInfo($credPath)).Length }
  } catch { }

  # ── Directory state (strictly read-only) ──
  $workExists = [System.IO.Directory]::Exists($work)
  $workIsFile = [System.IO.File]::Exists($work)
  $workReparse = $false
  if ($workExists) { $workReparse = Test-Reparse $work }
  $stationDir = Join-Path $work 'station'
  $configPath = Join-Path $stationDir 'config.json'
  $configExists = [System.IO.File]::Exists($configPath)
  $configValid = $false
  $configNodeId = ''
  if ($configExists) {
    $cfg = Read-JsonFile $configPath
    if ($null -ne $cfg -and $cfg.formatVersion -eq 1 -and $cfg.nodeId) {
      $configValid = $true
      $configNodeId = [string]$cfg.nodeId
    }
  }
  $nonEmpty = $false
  if ($workExists -and -not $workReparse) {
    try {
      $probe = Get-ChildItem -LiteralPath $work -Force -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($null -ne $probe) { $nonEmpty = $true }
    } catch { }
  }
  $parentExists = $false
  try { $parentExists = [System.IO.Directory]::Exists([System.IO.Path]::GetDirectoryName($work)) } catch { }

  # ── Profile state ──
  $homeDir = Join-Path $work 'home'
  $profileDir = Join-Path (Join-Path $homeDir 'profiles') $profile
  $profileExists = [System.IO.Directory]::Exists($profileDir)
  $pkgPath = Join-Path $profileDir 'package.json'
  $hasPkg = [System.IO.File]::Exists($pkgPath)
  $pkgName = ''
  $bundles = @()
  $profileManaged = $false
  if ($hasPkg) {
    $pkg = Read-JsonFile $pkgPath
    if ($null -ne $pkg) {
      $pkgName = [string]$pkg.name
      if ($pkg.dsh -and $pkg.dsh.profile -and $pkg.dsh.profile.bundles) { $bundles = @($pkg.dsh.profile.bundles) }
      $hasBase = $false; $hasHeadless = $false
      foreach ($b in $bundles) { if ([string]$b -eq '@deepseek-ai/dsh-base') { $hasBase = $true }; if ([string]$b -eq '@deepseek-ai/dsh-headless') { $hasHeadless = $true } }
      if ($pkgName -eq ('dsh-profile-' + $profile) -and $hasBase -and $hasHeadless) { $profileManaged = $true }
    }
  }
  $patchExists = [System.IO.File]::Exists((Join-Path $profileDir 'cordis.patch.yml'))

  # ── Worker heartbeat ──
  $workerInfo = Get-WorkerInfo $work
  $workerPublic = @{
    exists = $workerInfo.exists; pid = $workerInfo.pid; pidAlive = $workerInfo.pidAlive
    heartbeatAt = $workerInfo.heartbeatAt; stale = $workerInfo.stale; alive = $workerInfo.alive
    version = $workerInfo.version; state = $workerInfo.state
  }

  # ── Candidate discovery ──
  $script:NodeList = New-List; $script:NodeSeen = @{}; $script:DshList = New-List; $script:DshSeen = @{}
  $userNode = [string]$p.nodeExe
  $userDsh = [string]$p.dshEntry
  if (-not [string]::IsNullOrWhiteSpace($userNode)) { Add-NodeCandidate $userNode 'user' }
  $cmdNode = Get-CommandPathQuiet 'node.exe'
  if ($cmdNode -ne '') { Add-NodeCandidate $cmdNode 'path' }
  $procs = Get-ProcessSnapshot
  foreach ($pr in $procs) {
    if ($pr.Name -and $pr.Name.ToLowerInvariant() -eq 'node.exe') {
      if ($pr.ExecutablePath) { Add-NodeCandidate ([string]$pr.ExecutablePath) 'process' }
      if ($pr.CommandLine) {
        foreach ($tok in (Extract-ExeTokens ([string]$pr.CommandLine))) {
          if ($tok.ToLowerInvariant().EndsWith('\node.exe')) { Add-NodeCandidate $tok 'process-cmd' }
        }
      }
    }
  }
  $roots = Get-CandidateRoots
  foreach ($root in $roots) {
    $dirsToCheck = @((Join-Path $root 'app\tools'), (Join-Path $root 'tools'))
    foreach ($d in $dirsToCheck) {
      if ([System.IO.Directory]::Exists($d)) {
        try {
          foreach ($sub in (Get-ChildItem -LiteralPath $d -Directory -Filter 'node-v*' -ErrorAction SilentlyContinue | Select-Object -First 8)) {
            Add-NodeCandidate (Join-Path $sub.FullName 'node.exe') 'tools-dir'
          }
        } catch { }
      }
    }
    $pf = Join-Path $root 'Program Files\nodejs\node.exe'
    if ([System.IO.File]::Exists($pf)) { Add-NodeCandidate $pf 'program-files' }
  }
  if ($env:LOCALAPPDATA) {
    $ln = Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'
    if ([System.IO.File]::Exists($ln)) { Add-NodeCandidate $ln 'local-appdata' }
  }
  # Additional drive-level patterns (non-hardcoded): <drive>/app/node-v*, <drive>/node-v*
  foreach ($root in $roots) {
    foreach ($base in @((Join-Path $root 'app'), $root)) {
      if ([System.IO.Directory]::Exists($base)) {
        try {
          foreach ($sub in (Get-ChildItem -LiteralPath $base -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'node-v*' } | Select-Object -First 4)) {
            Add-NodeCandidate (Join-Path $sub.FullName 'node.exe') 'dir-glob'
          }
        } catch { }
      }
    }
  }

  # Choose a node to probe dsh --version with.
  $probeNode = $null
  if (-not [string]::IsNullOrWhiteSpace($userNode)) {
    foreach ($n in $script:NodeList) { if ($n.path -ieq $userNode.Trim()) { $probeNode = $n; break } }
  }
  if ($null -eq $probeNode) { foreach ($n in $script:NodeList) { if ($n.satisfies) { $probeNode = $n; break } } }
  if ($null -eq $probeNode) { if ($script:NodeList.Count -gt 0) { $probeNode = $script:NodeList[0] } }

  if (-not [string]::IsNullOrWhiteSpace($userDsh)) { Add-DshCandidate $userDsh 'user' ($(if ($null -ne $probeNode) { $probeNode.path } else { '' })) }
  foreach ($pr in $procs) {
    if (-not $pr.CommandLine) { continue }
    $cl = [string]$pr.CommandLine
    if ($cl -notmatch '(?i)(deepseek|harness|dsh)') { continue }
    foreach ($tok in (Extract-JsTokens $cl)) {
      if ($tok -match '(?i)(apps[\\/]+cli[\\/]+lib[\\/]+bin\.js|deepseek-harness.*\.js)$') {
        Add-DshCandidate $tok 'process-cmd' ($(if ($null -ne $probeNode) { $probeNode.path } else { '' }))
      }
    }
  }
  # Heuristic: sibling of the node runtime's app dir: <drive>/app/<deepseek|harness dirs>/apps/cli/lib/bin.js
  $appDirs = New-List
  $seenApp = @{}
  if ($null -ne $probeNode) {
    try {
      $nodeDir = [System.IO.Path]::GetDirectoryName($probeNode.path)
      $p1 = [System.IO.Path]::GetDirectoryName($nodeDir)
      $p2 = if ($p1) { [System.IO.Path]::GetDirectoryName($p1) } else { '' }
      $p3 = if ($p2) { [System.IO.Path]::GetDirectoryName($p2) } else { '' }
      foreach ($cand in @($p2, $p3)) { if ($cand -and -not $seenApp.ContainsKey($cand.ToLowerInvariant())) { $seenApp[$cand.ToLowerInvariant()] = $true; [void]$appDirs.Add($cand) } }
    } catch { }
  }
  foreach ($root in $roots) {
    foreach ($cand in @((Join-Path $root 'app'), $root)) {
      if ($cand -and -not $seenApp.ContainsKey($cand.ToLowerInvariant())) { $seenApp[$cand.ToLowerInvariant()] = $true; [void]$appDirs.Add($cand) }
    }
  }
  foreach ($ad in $appDirs) {
    foreach ($known in @('deepseek-harness', 'deepseek', 'dsh', 'harness')) {
      $entry = Join-Path $ad (Join-Path $known 'apps\cli\lib\bin.js')
      if ([System.IO.File]::Exists($entry)) { Add-DshCandidate $entry 'sibling-scan' ($(if ($null -ne $probeNode) { $probeNode.path } else { '' })) }
    }
    if ([System.IO.Directory]::Exists($ad)) {
      try {
        foreach ($sub in (Get-ChildItem -LiteralPath $ad -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '(?i)(deepseek|harness|dsh)' } | Select-Object -First 8)) {
          $entry = Join-Path $sub.FullName 'apps\cli\lib\bin.js'
          if ([System.IO.File]::Exists($entry)) { Add-DshCandidate $entry 'dir-scan' ($(if ($null -ne $probeNode) { $probeNode.path } else { '' })) }
        }
      } catch { }
    }
  }

  $selectedNode = $null
  if (-not [string]::IsNullOrWhiteSpace($userNode)) {
    foreach ($n in $script:NodeList) { if ($n.path -ieq $userNode.Trim()) { $selectedNode = $n; break } }
  }
  if ($null -eq $selectedNode) { foreach ($n in $script:NodeList) { if ($n.satisfies) { $selectedNode = $n; break } } }
  if ($null -eq $selectedNode) { if ($script:NodeList.Count -gt 0) { $selectedNode = $script:NodeList[0] } }
  $selectedDsh = $null
  if (-not [string]::IsNullOrWhiteSpace($userDsh)) {
    foreach ($d in $script:DshList) { if ($d.entry -ieq $userDsh.Trim()) { $selectedDsh = $d; break } }
  }
  if ($null -eq $selectedDsh) { foreach ($d in $script:DshList) { if ($d.satisfies) { $selectedDsh = $d; break } } }
  if ($null -eq $selectedDsh) { if ($script:DshList.Count -gt 0) { $selectedDsh = $script:DshList[0] } }

  return @{
    os = @{
      isWindows = ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
      name = $(if ($env:OS) { [string]$env:OS } else { 'Windows' })
      version = [System.Environment]::OSVersion.VersionString
      is64Bit = [System.Environment]::Is64BitOperatingSystem
      psVersion = [string]$PSVersionTable.PSVersion
    }
    user = @{ name = [string]$env:USERNAME; userProfile = $userProfile; home = $userProfile }
    workDir = @{
      path = $work; exists = $workExists; isReparse = $workReparse; isFile = $workIsFile
      configExists = $configExists; configValid = $configValid; configNodeId = $configNodeId
      nonEmpty = $nonEmpty; parentExists = $parentExists
    }
    profile = @{ path = $profileDir; exists = $profileExists; hasPackageJson = $hasPkg; managed = $profileManaged; packageName = $pkgName; bundles = @($bundles); patchExists = $patchExists }
    credentials = @{ path = $credPath; exists = $credExists; sizeBytes = $credSize }
    nodeCandidates = @($script:NodeList)
    dshCandidates = @($script:DshList)
    selected = @{
      nodeExe = $(if ($null -ne $selectedNode) { $selectedNode.path } else { '' })
      nodeVersion = $(if ($null -ne $selectedNode) { $selectedNode.version } else { '' })
      nodeSatisfies = $(if ($null -ne $selectedNode) { $selectedNode.satisfies } else { $false })
      dshEntry = $(if ($null -ne $selectedDsh) { $selectedDsh.entry } else { '' })
      dshVersion = $(if ($null -ne $selectedDsh) { $selectedDsh.version } else { '' })
      dshSatisfies = $(if ($null -ne $selectedDsh) { $selectedDsh.satisfies } else { $false })
    }
    worker = $workerPublic
  }
}

function Get-WorkerInfo([string]$work) {
  $statePath = Join-Path $work 'station\state\worker.json'
  $obj = $null
  if ([System.IO.File]::Exists($statePath)) { $obj = Read-JsonFile $statePath }
  $pidVal = 0
  $pidAlive = $false
  $hb = $null
  $stale = $true
  $version = ''
  if ($null -ne $obj) {
    try { if ($obj.pid) { $pidVal = [int]$obj.pid } } catch { $pidVal = 0 }
    if ($pidVal -gt 0) {
      try { $proc = Get-Process -Id $pidVal -ErrorAction Stop; $pidAlive = $true } catch { $pidAlive = $false }
    }
    if ($obj.heartbeatAt) {
      try {
        $hbDate = [DateTime]::Parse([string]$obj.heartbeatAt, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
        $hb = $hbDate.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        $age = ([DateTime]::UtcNow - $hbDate.ToUniversalTime()).TotalSeconds
        $stale = ($age -gt 120 -or $age -lt -120)
      } catch { $stale = $true }
    }
    $version = [string]$obj.version
  } else { $stale = $true }
  return @{
    exists = ($null -ne $obj); state = $obj; pid = $pidVal; pidAlive = $pidAlive
    heartbeatAt = $hb; stale = $stale; alive = ($pidAlive -and -not $stale); version = $version
  }
}

function Invoke-Initialize($p) {
  $work = Normalize-WorkDir ([string]$p.workDir)
  $nodeId = [string]$p.nodeId
  if ($nodeId -notmatch '^[A-Za-z0-9_.:-]{1,128}$') { Throw-Coded 'INVALID_STATION_ID' 'nodeId is invalid' }
  $profile = [string]$p.profile
  if ([string]::IsNullOrWhiteSpace($profile)) { $profile = 'superfish-station' }
  if ($profile -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') { Throw-Coded 'INVALID_STATION_PROFILE' 'profile is invalid' }
  $nodeExe = Assert-OptionalWinPath ([string]$p.nodeExe) 'NEED_NODE_EXE' 'nodeExe'
  if ($nodeExe -eq '' -or -not [System.IO.File]::Exists($nodeExe)) { Throw-Coded 'NEED_NODE_EXE' 'nodeExe is missing' }
  $dshEntry = Assert-OptionalWinPath ([string]$p.dshEntry) 'NEED_DSH_ENTRY' 'dshEntry'
  if ($dshEntry -eq '' -or -not [System.IO.File]::Exists($dshEntry)) { Throw-Coded 'NEED_DSH_ENTRY' 'dshEntry is missing' }
  $homeDir = Join-Path $work 'home'
  if (-not [string]::IsNullOrWhiteSpace([string]$p.dshHome)) {
    $wantedHome = Assert-OptionalWinPath ([string]$p.dshHome) 'INVALID_STATION_DSH_HOME' 'dshHome'
    if ($wantedHome.TrimEnd('\') -ine $homeDir) { Throw-Coded 'INVALID_STATION_DSH_HOME' 'dshHome must be <workDir>\home for the dedicated station profile' }
  }
  $workspace = Join-Path $work 'workspace'
  $artifacts = Join-Path $work 'artifacts'
  $stationDir = Join-Path $work 'station'
  $configPath = Join-Path $stationDir 'config.json'
  $profileDir = Join-Path (Join-Path $homeDir 'profiles') $profile

  $expectedCred = Join-Path (Join-Path (Get-UserProfilePath) '.dsh') '.credentials.yaml'
  $credPath = Assert-OptionalWinPath ([string]$p.credentialsPath) 'INVALID_STATION_CREDENTIALS_PATH' 'credentialsPath'
  if ($credPath -ieq '' -or $credPath.TrimEnd('\') -ine $expectedCred) { Throw-Coded 'INVALID_STATION_CREDENTIALS_PATH' 'credentialsPath must be the remote USERPROFILE credential file' }
  if (-not [System.IO.File]::Exists($expectedCred)) { Throw-Coded 'STATION_CREDENTIALS_MISSING' 'remote credentials file is missing' }
  $patchContent = [string]$p.patchContent
  if ([string]::IsNullOrWhiteSpace($patchContent) -or $patchContent.Length -gt 16384) { Throw-Coded 'INVALID_STATION_PROFILE_PATCH' 'patchContent is empty or too large' }
  if ($patchContent.IndexOf([char]0) -ge 0) { Throw-Coded 'INVALID_STATION_PROFILE_PATCH' 'patchContent contains a NUL character' }

  # ── Existing directory / marker checks ──
  $existingCfg = $null
  $workExists = [System.IO.Directory]::Exists($work)
  if ([System.IO.File]::Exists($work)) { Throw-Coded 'STATION_WORKDIR_NOT_EMPTY' 'workDir exists as a file' }
  if ($workExists) {
    if (Test-Reparse $work) { Throw-Coded 'STATION_WORKDIR_NOT_EMPTY' 'workDir must not be a reparse point' }
    if ([System.IO.File]::Exists($configPath)) {
      $c = Read-JsonFile $configPath
      if ($null -eq $c -or $c.formatVersion -ne 1 -or -not $c.nodeId) { Throw-Coded 'STATION_WORKDIR_NOT_EMPTY' 'station/config.json is not a valid marker' }
      if ([string]$c.nodeId -ne $nodeId) { Throw-Coded 'STATION_WORKDIR_FOREIGN' 'workDir belongs to a different station nodeId' }
      $existingCfg = $c
    } else {
      $anyFile = Get-ChildItem -LiteralPath $work -Force -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($null -ne $anyFile) { Throw-Coded 'STATION_WORKDIR_NOT_EMPTY' 'workDir is not empty and has no station marker' }
    }
  }

  $steps = New-List
  function Add-Step([string]$name, [string]$status, [string]$detail) { [void]$steps.Add(@{ name = $name; status = $status; detail = $detail }) }

  $hasChanged = $false
  $failed = $false
  $createdAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
  if ($null -ne $existingCfg -and $existingCfg.createdAt) { $createdAt = [string]$existingCfg.createdAt }

  # 1) directories
  try {
    $dirs = @($stationDir, (Join-Path $stationDir 'bin'), (Join-Path $stationDir 'inbox'), (Join-Path $stationDir 'outbox'), (Join-Path $stationDir 'outbox\acked'), (Join-Path $stationDir 'state'), (Join-Path $stationDir 'logs'), (Join-Path $stationDir 'backups'), $workspace, $homeDir, (Join-Path $homeDir 'profiles'), $artifacts)
    $made = 0
    foreach ($d in $dirs) { if (-not [System.IO.Directory]::Exists($d)) { [System.IO.Directory]::CreateDirectory($d) | Out-Null; $made++ } }
    if ($made -gt 0) { $hasChanged = $true }
    Add-Step 'directories' 'ok' ("dirs created=$made; existing inbox/outbox/workspace are left untouched")
  } catch {
    _ = $_
    $failed = $true
    Add-Step 'directories' 'failed' 'could not create station directories'
  }

  # 2) config marker
  if (-not $failed) {
    try {
      $config = [ordered]@{
        formatVersion = 1; nodeId = $nodeId; root = $work; workDir = $work; workspaceDir = $workspace; artifactsDir = $artifacts
        dshHome = $homeDir; nodeExe = $nodeExe; dshEntry = $dshEntry; profile = $profile; taskTimeoutMs = 900000
        createdAt = $createdAt; updatedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); workerVersion = [string]$p.workerVersion
      }
      $same = $false
      if ($null -ne $existingCfg) {
        $fields = @('formatVersion','nodeId','root','workDir','workspaceDir','artifactsDir','dshHome','nodeExe','dshEntry','profile','taskTimeoutMs','createdAt','workerVersion')
        $same = $true
        foreach ($f in $fields) { if ([string]$existingCfg.$f -ne [string]$config[$f]) { $same = $false; break } }
      }
      if ($same) { Add-Step 'config' 'skipped' 'station/config.json already matches; unchanged' }
      else {
        Write-TextAtomic $configPath (($config | ConvertTo-Json -Depth 8) + [string][char]10) (Get-Utf8NoBom)
        $hasChanged = $true
        Add-Step 'config' 'ok' 'station/config.json written (no credentials stored)'
      }
    } catch {
      _ = $_
      $failed = $true
      Add-Step 'config' 'failed' 'could not write station/config.json'
    }
  }

  # 3) worker asset install
  $workerPath = Join-Path $stationDir 'bin\worker.mjs'
  if (-not $failed) {
    try {
      $srcB64 = [string]$p.workerSourceBase64
      $srcBytes = [Convert]::FromBase64String($srcB64)
      if ($srcBytes.Length -lt 100) { Throw-Coded 'STATION_WORKER_ASSET_INVALID' 'worker asset is empty' }
      $srcHash = Get-Sha256HexOfBytes $srcBytes
      $wantHash = ([string]$p.workerSha256).ToLowerInvariant()
      if ($wantHash -ne '' -and $srcHash -ne $wantHash) { Throw-Coded 'STATION_WORKER_HASH_MISMATCH' 'worker asset hash mismatch' }
      $curHash = ''
      if ([System.IO.File]::Exists($workerPath)) { $curHash = Get-FileSha256Hex $workerPath }
      if ($curHash -eq $srcHash) { Add-Step 'worker_asset' 'skipped' ("station/bin/worker.mjs unchanged sha256=" + $srcHash.Substring(0, 12)) }
      else {
        if ([System.IO.Directory]::Exists($workerPath)) { Throw-Coded 'STATION_WORKER_INSTALL_FAILED' 'worker path is a directory' }
        Write-BytesAtomic $workerPath $srcBytes
        $hasChanged = $true
        Add-Step 'worker_asset' 'ok' ("station/bin/worker.mjs installed sha256=" + $srcHash.Substring(0, 12) + " version=" + [string]$p.workerVersion)
      }
    } catch {
      $em = $_.Exception.Message
      $failed = $true
      if ($em -match '^([A-Z][A-Z0-9_]+)::(.*)$') { Add-Step 'worker_asset' 'failed' $Matches[2] } else { Add-Step 'worker_asset' 'failed' 'could not install worker asset' }
    }
  }

  # 4) dedicated profile (create ONLY when package.json is absent; never overwrite/refresh an existing one)
  if (-not $failed) {
    try {
      $pkgPath = Join-Path $profileDir 'package.json'
      if ([System.IO.File]::Exists($pkgPath)) {
        $pkg = Read-JsonFile $pkgPath
        $okPkg = $false
        if ($null -ne $pkg) {
          $pname = [string]$pkg.name
          $bl = @()
          if ($pkg.dsh -and $pkg.dsh.profile -and $pkg.dsh.profile.bundles) { $bl = @($pkg.dsh.profile.bundles) }
          $hb = $false; $hh = $false
          foreach ($b in $bl) { if ([string]$b -eq '@deepseek-ai/dsh-base') { $hb = $true }; if ([string]$b -eq '@deepseek-ai/dsh-headless') { $hh = $true } }
          $okPkg = ($pname -eq ('dsh-profile-' + $profile) -and $hb -and $hh)
        }
        if (-not $okPkg) { Throw-Coded 'STATION_PROFILE_NOT_MANAGED' 'existing profile is not a managed headless station profile' }
        Add-Step 'profile' 'skipped' 'managed dedicated profile already exists; not recreated'
      } else {
        if ([System.IO.Directory]::Exists($profileDir)) {
          $inside = Get-ChildItem -LiteralPath $profileDir -Force -ErrorAction SilentlyContinue | Select-Object -First 1
          if ($null -ne $inside) { Throw-Coded 'STATION_PROFILE_NOT_MANAGED' 'profile directory is not empty and has no package.json' }
        }
        $envs = @{ DSH_HOME = $homeDir; DSH_AGENTS_HOME = (Join-Path $homeDir '.agents'); DSH_TELEMETRY_DISABLED = '1' }
        $r = Invoke-NodeCapture $nodeExe @($dshEntry, '--profile', $profile, '--from-default-profile', 'headless', '--dump-default-config') 90000 $workspace $envs
        if ($r.timedOut -or $r.exitCode -ne 0 -or -not [System.IO.File]::Exists($pkgPath)) {
          $errtail = ''
          try { if ($r.stderr) { $errtail = ([string]$r.stderr).Substring(0, [Math]::Min(180, ([string]$r.stderr).Length)).Replace([string][char]13, ' ').Replace([string][char]10, ' ') } } catch { }
          Throw-Coded 'STATION_PROFILE_INIT_FAILED' ("official headless profile dump failed exit=" + [string]$r.exitCode + " timedOut=" + [string]$r.timedOut + " stderr=" + $errtail)
        }
        $hasChanged = $true
        Add-Step 'profile' 'ok' 'dedicated profile created from shipped headless template (one-time, boot-free dump)'
      }
    } catch {
      $em = $_.Exception.Message
      $failed = $true
      if ($em -match '^([A-Z][A-Z0-9_]+)::(.*)$') { Add-Step 'profile' 'failed' $Matches[2] } else { Add-Step 'profile' 'failed' 'could not create dedicated profile' }
    }
  }

  # 5) cordis.patch.yml (R1 credentials pointer + fixed default model, no secret values)
  if (-not $failed) {
    try {
      $patchPath = Join-Path $profileDir 'cordis.patch.yml'
      $currentPatch = ''
      if ([System.IO.File]::Exists($patchPath)) { $currentPatch = [System.IO.File]::ReadAllText($patchPath, (Get-Utf8NoBom)) }
      if ($currentPatch -ceq $patchContent) {
        Add-Step 'profile_patch' 'skipped' 'cordis.patch.yml already matches R1 content'
      } else {
        if ([System.IO.File]::Exists($patchPath)) {
          $backupDir = Join-Path $stationDir 'backups\profile-patch'
          [System.IO.Directory]::CreateDirectory($backupDir) | Out-Null
          $bk = Join-Path $backupDir ('cordis.patch.' + (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfff') + '.yml')
          [System.IO.File]::WriteAllText($bk, $currentPatch, (Get-Utf8NoBom))
        }
        Write-TextAtomic $patchPath $patchContent (Get-Utf8NoBom)
        $hasChanged = $true
        Add-Step 'profile_patch' 'ok' 'cordis.patch.yml written atomically (credentials pointer watch=false, model deepseek-official/deepseek-flash)'
      }
    } catch {
      _ = $_
      $failed = $true
      Add-Step 'profile_patch' 'failed' 'could not write cordis.patch.yml'
    }
  }

  # 6) --dump-config boot-free composition check (writes only the profile's own cordis.yml)
  if (-not $failed) {
    try {
      $envs = @{ DSH_HOME = $homeDir; DSH_AGENTS_HOME = (Join-Path $homeDir '.agents'); DSH_TELEMETRY_DISABLED = '1' }
      $r = Invoke-NodeCapture $nodeExe @($dshEntry, '--profile', $profile, '--dump-config') 90000 $workspace $envs
      $outText = [string]$r.stdout
      $hasCred = ($outText -match 'credentials')
      $hasProv = ($outText -match 'deepseek-official')
      $hasModel = ($outText -match 'deepseek-flash')
      if ($r.timedOut -or $r.exitCode -ne 0 -or -not ($hasCred -and $hasProv -and $hasModel)) {
        Add-Step 'profile_validate' 'failed' ("dump-config check failed exit=" + [string]$r.exitCode + " credentials=" + [string]$hasCred + " provider=" + [string]$hasProv + " model=" + [string]$hasModel)
        $failed = $true
      } else {
        Add-Step 'profile_validate' 'ok' 'dump-config exit 0; credentials + deepseek-official + deepseek-flash present (boot-free composition view)'
      }
    } catch {
      _ = $_
      $failed = $true
      Add-Step 'profile_validate' 'failed' 'dump-config check failed'
    }
  }

  # 7) start worker only when it is not already alive (never start a duplicate)
  if (-not $failed) {
    try {
      $w = Get-WorkerInfo $work
      if ($w.exists -and $w.pid -gt 0 -and $w.pidAlive) {
        if ($w.alive) {
          Add-Step 'worker' 'skipped' ("worker already running pid=" + [string]$w.pid + "; heartbeat is fresh")
        } else {
          Add-Step 'worker' 'failed' ("worker process exists pid=" + [string]$w.pid + " but heartbeat is stale; refusing to start a duplicate")
          $failed = $true
        }
      } else {
        $argString = '"' + $workerPath + '" --root "' + $work + '"'
        $startedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        # Detached start WITHOUT Start-Process -RedirectStandardOutput/-RedirectStandardError: on
        # Windows those switches make PowerShell create the child with bInheritHandles=true, so
        # the long-lived worker inherits the remote PowerShell/SSH stdout pipe and keeps the SSH
        # channel open until it exits (blocking initialize for the full wall timeout). Instead,
        # ShellExecute a hidden cmd.exe that redirects the worker's stdout/stderr into
        # station/logs/worker.stdout.log and worker.host.stderr.log; cmd waits for the worker, but
        # it is detached from the SSH pipe. Worker also writes its own worker.log/task logs.
        $stdoutLog = Join-Path $stationDir 'logs\worker.host.stdout.log'
        $stderrLog = Join-Path $stationDir 'logs\worker.host.stderr.log'
        $cmdExe = Join-Path $env:SystemRoot 'System32\cmd.exe'
        $cmdInner = '"' + $nodeExe + '" "' + $workerPath + '" --root "' + $work + '" >> "' + $stdoutLog + '" 2>> "' + $stderrLog + '"'
        $cmdArgs = '/d /s /c "' + $cmdInner + '"'
        $sp = Start-Process -FilePath $cmdExe -ArgumentList $cmdArgs -WorkingDirectory $work -WindowStyle Hidden -PassThru
        $fresh = $false
        $startedWorkerPid = $null
        for ($i = 0; $i -lt 30; $i++) {
          Start-Sleep -Milliseconds 200
          $w2 = Get-WorkerInfo $work
          if ($w2.exists -and $w2.pidAlive -and $w2.alive) {
            try {
              $hbMs = [DateTimeOffset]::Parse([string]$w2.heartbeatAt).ToUnixTimeMilliseconds()
              if ($hbMs -ge ($startedAtMs - 2000)) { $fresh = $true; $startedWorkerPid = $w2.pid; break }
            } catch { }
          }
          try { if ($sp.HasExited) { break } } catch { }
        }
        if ($fresh) {
          $hasChanged = $true
          Add-Step 'worker' 'ok' ("worker started hidden pid=" + [string]$startedWorkerPid + "; fresh heartbeat observed")
        } else {
          Add-Step 'worker' 'failed' 'worker process started but no fresh heartbeat was observed'
          $failed = $true
        }
      }
    } catch {
      _ = $_
      $failed = $true
      Add-Step 'worker' 'failed' 'could not start worker process'
    }
  }

  # 8) user-level logon autostart (HKCU Run, current user only) — optional, policy-denied => skipped
  if (-not $failed) {
    try {
      if ($p.registerAutostart -ne $true) {
        Add-Step 'autostart' 'skipped' 'autostart not requested'
      } else {
        $vbsPath = Join-Path $stationDir 'bin\start-worker-hidden.vbs'
        $cmd = '"' + $nodeExe + '" "' + $workerPath + '" --root "' + $work + '"'
        $vbsLine = 'sh.Run "' + $cmd.Replace('"', '""') + '", 0, False'
        $vbsText = [string]::Join([string][char]13 + [string][char]10, @('Set sh = CreateObject("WScript.Shell")', $vbsLine))
        $vbsExists = [System.IO.File]::Exists($vbsPath)
        $vbsSame = $false
        if ($vbsExists) { try { $vbsSame = ([System.IO.File]::ReadAllText($vbsPath) -ceq $vbsText) } catch { $vbsSame = $false } }
        $valueName = 'SuperFishStation_' + $nodeId
        $wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
        $runValue = '"' + $wscript + '" //B //Nologo "' + $vbsPath + '"'
        $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
        $oldValue = $null
        try {
          $props = Get-ItemProperty -Path $runKey -ErrorAction Stop
          if ($props.PSObject.Properties.Name -contains $valueName) { $oldValue = [string]$props.$valueName }
        } catch { $oldValue = $null }
        $changedAuto = $false
        if (-not $vbsSame) {
          [System.IO.File]::WriteAllText($vbsPath, $vbsText, [System.Text.Encoding]::Unicode)
          $changedAuto = $true
        }
        if ($oldValue -ne $runValue) {
          Set-ItemProperty -Path $runKey -Name $valueName -Value $runValue -ErrorAction Stop
          $changedAuto = $true
        }
        if ($changedAuto) { $hasChanged = $true; Add-Step 'autostart' 'ok' 'per-user logon autostart registered (HKCU Run, hidden wscript launcher)' }
        else { Add-Step 'autostart' 'skipped' 'per-user logon autostart already registered; unchanged' }
      }
    } catch {
      _ = $_
      Add-Step 'autostart' 'skipped' 'HKCU Run autostart is unavailable or denied; worker was started for this session only'
    }
  }

  $wf = Get-WorkerInfo $work
  $ready = ((-not $failed) -and $wf.exists -and $wf.alive)
  return @{
    ready = $ready; changed = $hasChanged; steps = @($steps)
    worker = @{ alive = $wf.alive; pid = $wf.pid; pidAlive = $wf.pidAlive; heartbeatAt = $wf.heartbeatAt; stale = $wf.stale; version = $wf.version; state = $wf.state }
    config = @{ nodeId = $nodeId; workDir = $work; workspaceDir = $workspace; artifactsDir = $artifacts; dshHome = $homeDir; profile = $profile; nodeExe = $nodeExe; dshEntry = $dshEntry }
    profile = @{ path = $profileDir; managed = $true }
  }
}

function Invoke-Enqueue($p) {
  $work = Normalize-WorkDir ([string]$p.workDir)
  $nodeId = [string]$p.nodeId
  $taskId = [string]$p.taskId
  if ($taskId -notmatch '^[A-Za-z0-9_-]{8,64}$') { Throw-Coded 'INVALID_STATION_TASK_ID' 'taskId is invalid' }
  $stationDir = Join-Path $work 'station'
  $cfg = Read-JsonFile (Join-Path $stationDir 'config.json')
  if ($null -eq $cfg -or $cfg.formatVersion -ne 1) { Throw-Coded 'STATION_CONFIG_MISSING' 'station/config.json is missing or invalid' }
  if ([string]$cfg.nodeId -ne $nodeId) { Throw-Coded 'STATION_NODE_ID_MISMATCH' 'station config nodeId does not match' }
  $taskObj = $p.task
  if ($null -eq $taskObj) { Throw-Coded 'INVALID_STATION_TASK' 'task object is missing' }
  if ([int]$taskObj.protocol -ne 1) { Throw-Coded 'INVALID_STATION_TASK' 'task protocol must be 1' }
  if ([string]$taskObj.taskId -ne $taskId) { Throw-Coded 'INVALID_STATION_TASK' 'task.taskId mismatch' }
  if ([string]$taskObj.nodeId -ne $nodeId) { Throw-Coded 'INVALID_STATION_TASK' 'task.nodeId mismatch' }
  if ([string]::IsNullOrWhiteSpace([string]$taskObj.prompt)) { Throw-Coded 'INVALID_STATION_TASK' 'task.prompt is empty' }

  $inboxDir = Join-Path $stationDir 'inbox'
  $inboxFile = Join-Path $inboxDir ($taskId + '.json')
  $stateJson = Join-Path (Join-Path $stationDir 'state') ($taskId + '.json')
  $stateClaimed = Join-Path (Join-Path $stationDir 'state') ($taskId + '.claimed')
  $outboxFile = Join-Path (Join-Path $stationDir 'outbox') ($taskId + '.json')
  $ackedFile = Join-Path (Join-Path $stationDir 'outbox\acked') ($taskId + '.json')
  if ([System.IO.File]::Exists($stateJson) -or [System.IO.File]::Exists($stateClaimed) -or [System.IO.File]::Exists($outboxFile) -or [System.IO.File]::Exists($ackedFile)) {
    return @{ status = 'already'; written = $false; reason = 'processed'; taskId = $taskId }
  }
  $incoming = ($taskObj | ConvertTo-Json -Depth 14 -Compress)
  if ([System.IO.File]::Exists($inboxFile)) {
    $before = Read-JsonFile $inboxFile
    if ($null -ne $before) {
      $beforeJson = ($before | ConvertTo-Json -Depth 14 -Compress)
      if ($beforeJson -ceq $incoming) { return @{ status = 'already'; written = $false; reason = 'same_content'; taskId = $taskId } }
    }
    Throw-Coded 'STATION_INBOX_CONFLICT' 'inbox already has a different task payload; refusing to overwrite'
  }
  [System.IO.Directory]::CreateDirectory($inboxDir) | Out-Null
  Write-TextAtomic $inboxFile $incoming (Get-Utf8NoBom)
  return @{ status = 'written'; written = $true; taskId = $taskId }
}

function Read-SmallJsonFile([string]$path, [long]$maxBytes) {
  if (-not [System.IO.File]::Exists($path)) { return @{ exists = $false; value = $null; error = '' } }
  try {
    $fi = New-Object System.IO.FileInfo($path)
    if ($fi.Length -gt $maxBytes) { return @{ exists = $true; value = $null; error = 'TOO_LARGE' } }
    $txt = [System.IO.File]::ReadAllText($path, (Get-Utf8NoBom)).TrimStart([char]0xFEFF)
    $val = $txt | ConvertFrom-Json
    return @{ exists = $true; value = $val; error = '' }
  } catch { return @{ exists = $true; value = $null; error = 'INVALID_JSON' } }
}

function Invoke-Status($p) {
  $work = Normalize-WorkDir ([string]$p.workDir)
  $stationDir = Join-Path $work 'station'
  $cfg = Read-JsonFile (Join-Path $stationDir 'config.json')
  if ($null -eq $cfg -or $cfg.formatVersion -ne 1) { Throw-Coded 'STATION_CONFIG_MISSING' 'station/config.json is missing or invalid' }
  if ($p.nodeId -and [string]$cfg.nodeId -ne [string]$p.nodeId) { Throw-Coded 'STATION_NODE_ID_MISMATCH' 'station config nodeId does not match' }
  $wf = Get-WorkerInfo $work
  $taskIds = @()
  if ($p.taskIds) { foreach ($t in @($p.taskIds)) { if ([string]$t -match '^[A-Za-z0-9_-]{8,64}$') { $taskIds += [string]$t } } }
  $tasks = New-List
  foreach ($tid in ($taskIds | Select-Object -Unique)) {
    if ($tasks.Count -ge 60) { break }
    $inboxFile = Join-Path $stationDir ('inbox\' + $tid + '.json')
    $stateFile = Join-Path $stationDir ('state\' + $tid + '.json')
    $outboxFile = Join-Path $stationDir ('outbox\' + $tid + '.json')
    $ackedFile = Join-Path $stationDir ('outbox\acked\' + $tid + '.json')
    $st = Read-SmallJsonFile $stateFile 262144
    $ob = Read-SmallJsonFile $outboxFile 1500000
    $entry = @{
      taskId = $tid
      inbox = [System.IO.File]::Exists($inboxFile)
      state = $(if ($null -ne $st.value) { $st.value } else { $null })
      outbox = $(if ($null -ne $ob.value) { $ob.value } else { $null })
      outboxError = [string]$ob.error
      outboxAcked = [System.IO.File]::Exists($ackedFile)
    }
    [void]$tasks.Add($entry)
  }
  $outboxIds = New-List
  try {
    $od = Join-Path $stationDir 'outbox'
    if ([System.IO.Directory]::Exists($od)) {
      foreach ($f in (Get-ChildItem -LiteralPath $od -File -Filter '*.json' -ErrorAction SilentlyContinue | Select-Object -First 200)) {
        $stem = $f.Name.Substring(0, $f.Name.Length - 5)
        if ($stem -match '^[A-Za-z0-9_-]{8,64}$') { [void]$outboxIds.Add($stem) }
      }
    }
  } catch { }
  return @{
    workDir = $work
    station = @{ nodeId = [string]$cfg.nodeId; configValid = $true }
    worker = @{ exists = $wf.exists; pid = $wf.pid; pidAlive = $wf.pidAlive; heartbeatAt = $wf.heartbeatAt; stale = $wf.stale; alive = $wf.alive; version = $wf.version; state = $wf.state }
    tasks = @($tasks)
    outboxTaskIds = @($outboxIds)
  }
}

function Invoke-FetchArtifact($p) {
  $work = Normalize-WorkDir ([string]$p.workDir)
  $taskId = [string]$p.taskId
  if ($taskId -notmatch '^[A-Za-z0-9_-]{8,64}$') { Throw-Coded 'INVALID_STATION_TASK_ID' 'taskId is invalid' }
  $stationDir = Join-Path $work 'station'
  $cfg = Read-JsonFile (Join-Path $stationDir 'config.json')
  if ($null -eq $cfg -or $cfg.formatVersion -ne 1) { Throw-Coded 'STATION_CONFIG_MISSING' 'station/config.json is missing or invalid' }
  if ($p.nodeId -and [string]$cfg.nodeId -ne [string]$p.nodeId) { Throw-Coded 'STATION_NODE_ID_MISMATCH' 'station config nodeId does not match' }
  $rel = [string]$p.relPath
  if ([string]::IsNullOrWhiteSpace($rel) -or $rel.Length -gt 400) { Throw-Coded 'INVALID_ARTIFACT_PATH' 'artifact relPath is empty or too long' }
  if ($rel.IndexOf('\') -ge 0 -or $rel.IndexOf(':') -ge 0 -or $rel.StartsWith('/') -or $rel -match '(^|/)\.\.?(/|$)' -or $rel -match '//') { Throw-Coded 'INVALID_ARTIFACT_PATH' 'artifact relPath must be a clean relative path' }
  foreach ($seg in $rel.Split('/')) {
    if ($seg.Length -eq 0 -or $seg -eq '.' -or $seg -eq '..') { Throw-Coded 'INVALID_ARTIFACT_PATH' 'artifact relPath has an empty or dot segment' }
    if ($seg -match '[\x00-\x1f<>"|?*]' -or $seg.EndsWith(' ') -or $seg.EndsWith('.')) { Throw-Coded 'INVALID_ARTIFACT_PATH' 'artifact relPath contains unsupported characters' }
  }
  $expectedSha = ([string]$p.expectedSha256).ToLowerInvariant()
  if ($expectedSha -notmatch '^[0-9a-f]{64}$') { Throw-Coded 'INVALID_ARTIFACT_EXPECTATION' 'expectedSha256 is invalid' }
  $expectedSize = [long]$p.expectedSizeBytes
  if ($expectedSize -lt 0 -or $expectedSize -gt 8388608) { Throw-Coded 'STATION_ARTIFACT_TOO_LARGE' 'artifact exceeds the 8 MiB transfer limit' }
  $offset = [long]$p.offset
  if ($offset -lt 0) { Throw-Coded 'INVALID_ARTIFACT_RANGE' 'offset is negative' }
  $maxBytes = [int]$p.maxBytes
  if ($maxBytes -le 0 -or $maxBytes -gt 1048576) { $maxBytes = 524288 }
  $workspace = [System.IO.Path]::GetFullPath((Join-Path $work 'workspace'))
  if (-not [System.IO.Directory]::Exists($workspace)) { Throw-Coded 'INVALID_ARTIFACT_PATH' 'workspace is missing' }
  if (Test-Reparse $workspace) { Throw-Coded 'INVALID_ARTIFACT_PATH' 'workspace must not be a reparse point' }
  $cursor = $workspace
  $segs = $rel.Split('/')
  for ($i = 0; $i -lt $segs.Length; $i++) {
    $cursor = Join-Path $cursor $segs[$i]
    if (-not (Test-Path -LiteralPath $cursor)) { Throw-Coded 'ARTIFACT_NOT_FOUND' 'artifact file is missing' }
    $item = Get-Item -LiteralPath $cursor -Force -ErrorAction Stop
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { Throw-Coded 'INVALID_ARTIFACT_PATH' 'artifact path contains a reparse point' }
    if ($i -lt ($segs.Length - 1)) {
      if (-not $item.PSIsContainer) { Throw-Coded 'ARTIFACT_NOT_FOUND' 'artifact parent is not a directory' }
    } else {
      if ($item.PSIsContainer) { Throw-Coded 'ARTIFACT_NOT_FOUND' 'artifact path is a directory' }
    }
  }
  $full = [System.IO.Path]::GetFullPath($cursor)
  $wsPrefix = $workspace.TrimEnd('\') + '\'
  if (-not $full.StartsWith($wsPrefix, [System.StringComparison]::OrdinalIgnoreCase)) { Throw-Coded 'INVALID_ARTIFACT_PATH' 'artifact resolves outside the workspace' }
  $fi = New-Object System.IO.FileInfo($full)
  if ($fi.Length -ne $expectedSize) { Throw-Coded 'ARTIFACT_METADATA_MISMATCH' 'artifact size does not match outbox metadata' }
  $actualSha = Get-FileSha256Hex $full
  if ($actualSha -ne $expectedSha) { Throw-Coded 'ARTIFACT_HASH_MISMATCH' 'artifact sha256 does not match outbox metadata' }
  if ($offset -gt $expectedSize) { Throw-Coded 'INVALID_ARTIFACT_RANGE' 'offset is beyond end of file' }
  $toRead = [int][Math]::Min([long]$maxBytes, ($expectedSize - $offset))
  $buf = New-Object byte[] $toRead
  $read = 0
  if ($toRead -gt 0) {
    $fs = [System.IO.File]::Open($full, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
    try { $fs.Seek($offset, [System.IO.SeekOrigin]::Begin) | Out-Null; while ($read -lt $toRead) { $n = $fs.Read($buf, $read, $toRead - $read); if ($n -le 0) { break }; $read += $n } } finally { $fs.Dispose() }
  }
  if ($read -ne $toRead) { Throw-Coded 'ARTIFACT_READ_FAILED' 'short read while fetching artifact chunk' }
  $chunk = [Convert]::ToBase64String($buf)
  return @{
    taskId = $taskId; relPath = $rel; sizeBytes = $expectedSize; sha256 = $actualSha
    chunkOffset = $offset; chunkBytes = $read; chunkBase64 = $chunk; complete = (($offset + $read) -ge $expectedSize)
  }
}

function Invoke-Ack($p) {
  $work = Normalize-WorkDir ([string]$p.workDir)
  $taskId = [string]$p.taskId
  if ($taskId -notmatch '^[A-Za-z0-9_-]{8,64}$') { Throw-Coded 'INVALID_STATION_TASK_ID' 'taskId is invalid' }
  $stationDir = Join-Path $work 'station'
  $cfg = Read-JsonFile (Join-Path $stationDir 'config.json')
  if ($null -eq $cfg -or $cfg.formatVersion -ne 1) { Throw-Coded 'STATION_CONFIG_MISSING' 'station/config.json is missing or invalid' }
  if ($p.nodeId -and [string]$cfg.nodeId -ne [string]$p.nodeId) { Throw-Coded 'STATION_NODE_ID_MISMATCH' 'station config nodeId does not match' }
  $outboxFile = Join-Path $stationDir ('outbox\' + $taskId + '.json')
  $ackedDir = Join-Path $stationDir 'outbox\acked'
  $ackedFile = Join-Path $ackedDir ($taskId + '.json')
  if (-not [System.IO.File]::Exists($outboxFile)) {
    return @{ status = 'already'; acked = $true; moved = $false; taskId = $taskId }
  }
  [System.IO.Directory]::CreateDirectory($ackedDir) | Out-Null
  if ([System.IO.File]::Exists($ackedFile)) { [System.IO.File]::Delete($ackedFile) }
  [System.IO.File]::Move($outboxFile, $ackedFile)
  return @{ status = 'acked'; acked = $true; moved = $true; taskId = $taskId }
}

function Invoke-RemoveAutostart($p) {
  $work = Normalize-WorkDir ([string]$p.workDir)
  $nodeId = [string]$p.nodeId
  if ($nodeId -notmatch '^[A-Za-z0-9_.:-]{1,128}$') { Throw-Coded 'INVALID_STATION_ID' 'nodeId is invalid' }
  $removed = $false
  try {
    $valueName = 'SuperFishStation_' + $nodeId
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $props = Get-ItemProperty -Path $runKey -ErrorAction SilentlyContinue
    if ($null -ne $props -and $props.PSObject.Properties.Name -contains $valueName) {
      Remove-ItemProperty -Path $runKey -Name $valueName -ErrorAction Stop
      $removed = $true
    }
  } catch { }
  try {
    $vbsPath = Join-Path (Join-Path $work 'station\bin') 'start-worker-hidden.vbs'
    if ([System.IO.File]::Exists($vbsPath)) { [System.IO.File]::Delete($vbsPath); $removed = $true }
  } catch { }
  return @{ removed = $removed; nodeId = $nodeId }
}

try {
  $op = [string]$p.op
  $data = $null
  switch ($op) {
    'probe' { $data = Invoke-Probe $p }
    'initialize' { $data = Invoke-Initialize $p }
    'enqueue' { $data = Invoke-Enqueue $p }
    'status' { $data = Invoke-Status $p }
    'fetch_artifact' { $data = Invoke-FetchArtifact $p }
    'ack' { $data = Invoke-Ack $p }
    'remove_autostart' { $data = Invoke-RemoveAutostart $p }
    default { Throw-Coded 'UNKNOWN_STATION_OP' 'unknown station operation' }
  }
  Write-Protocol @{ ok = $true; data = $data }
} catch {
  $m = [string]$_.Exception.Message
  if ($m -match '^([A-Z][A-Z0-9_]+)::(.*)$') {
    Write-Protocol @{ ok = $false; code = $Matches[1]; message = $Matches[2] }
  } else {
    try { [Console]::Error.WriteLine($m) } catch { }
    Write-Protocol @{ ok = $false; code = 'REMOTE_SCRIPT_ERROR'; message = 'remote station bootstrap failed' }
  }
}
`;

/**
 * Tiny STATIC loader passed through `powershell.exe -EncodedCommand` (UTF-16LE base64).
 *
 * Why a file-staged request is required: Windows OpenSSH relays the remote command through
 * cmd/PowerShell and a large stdin stream (>= ~10 KB) deadlocks before `[Console]::In.ReadToEnd()`
 * returns. Therefore stdin now carries only a <1 KB JSON reference `{ inputPath }`; the full request
 * JSON (static stationScript + operation payload/prompt) is uploaded by scp to a random file under
 * the remote TEMP directory and referenced by that path.
 *
 * The loader:
 *  - accepts only `<drive>:\...\sf-station-<32 lowercase hex>.json` under the remote temp root;
 *  - reads the UTF-8 JSON into memory and DELETES the temp file immediately (before parsing/running
 *    anything, also in a finally block) so long-running work never leaves a sensitive prompt on disk;
 *  - runs `stationScript` (always the local compile-time constant above from the host request —
 *    never task text / model text / remote content) through a ScriptBlock with `$p` as argument;
 *  - writes a structured SF_STATION_JSON error line on loader failure (no raw path leaked).
 */
export const STATION_BOOTSTRAP_POWERSHELL = [
  "$ProgressPreference='SilentlyContinue'",
  "[Console]::InputEncoding=New-Object System.Text.UTF8Encoding($false)",
  "[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)",
  "$OutputEncoding=[Console]::OutputEncoding",
  "$cand=''",
  "try {",
  "  $raw=[Console]::In.ReadToEnd()",
  "  $ref=$raw|ConvertFrom-Json",
  "  $inputPath=[string]$ref.inputPath",
  "  if ($inputPath -notmatch '^(?i)[A-Za-z]:[\\\\/].*[\\\\/]sf-station-[0-9a-f]{32}\\.json$') { throw 'STATION_INPUT_PATH_INVALID' }",
  "  $cand=$inputPath.Replace('/','\\')",
  "  $tmpNorm=[IO.Path]::GetTempPath().Replace('/','\\').TrimEnd('\\')",
  "  $envNorm=''; if ($env:TEMP) { $envNorm=([string]$env:TEMP).Replace('/','\\').TrimEnd('\\') }",
  "  $underTmp=$cand.StartsWith($tmpNorm+'\\',[StringComparison]::OrdinalIgnoreCase)",
  "  if ($envNorm -and $cand.StartsWith($envNorm+'\\',[StringComparison]::OrdinalIgnoreCase)) { $underTmp=$true }",
  "  if (-not $underTmp) { throw 'STATION_INPUT_PATH_INVALID' }",
  "  if (-not [IO.File]::Exists($cand)) { throw 'STATION_INPUT_MISSING' }",
  "  $txt=[IO.File]::ReadAllText($cand,[Text.UTF8Encoding]::new($false))",
  "  try { [IO.File]::Delete($cand) } catch { }",
  "  $p=$txt|ConvertFrom-Json",
  "  $stationScript=[string]$p.stationScript",
  "  if ([string]::IsNullOrWhiteSpace($stationScript)) { throw 'STATION_BOOTSTRAP_NO_SCRIPT' }",
  "  & ([ScriptBlock]::Create($stationScript)) $p",
  "} catch {",
  "  $m=[string]$_.Exception.Message",
  "  $code='REMOTE_SCRIPT_ERROR'; $msg='remote station bootstrap failed'",
  "  if ($m -match '^(STATION_INPUT_PATH_INVALID|STATION_INPUT_MISSING|STATION_BOOTSTRAP_NO_SCRIPT)$') { $code=$m; $msg='station request file is invalid or missing' } else { try { [Console]::Error.WriteLine($m) } catch { } }",
  "  [Console]::Out.WriteLine('SF_STATION_JSON:{\"ok\":false,\"code\":\"'+$code+'\",\"message\":\"'+$msg+'\"}')",
  "  throw",
  "} finally {",
  "  try { if ($cand -and [IO.File]::Exists($cand) -and $cand -match '(?i)sf-station-[0-9a-f]{32}\\.json$') { [IO.File]::Delete($cand) } } catch { }",
  "}",
].join("\n");

/** Tiny static command that returns the remote `$env:TEMP` (no stdin read, tiny command line). */
export const STATION_TEMP_QUERY_POWERSHELL = [
  "$ProgressPreference='SilentlyContinue'",
  "try { [Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false) } catch { }",
  "$t=[string]$env:TEMP",
  "if ([string]::IsNullOrWhiteSpace($t)) { try { $t=[IO.Path]::GetTempPath() } catch { } }",
  "[Console]::Out.WriteLine('SF_STATION_TEMP:' + $t)",
].join("\n");

/**
 * Tiny static best-effort cleanup command used only when the main request failed without the
 * loader's own finally running (timeout / cancel / overflow / transport failure). Reads
 * `{ deletePath }` from tiny stdin, validates the strict temp-file shape and deletes it.
 */
export const STATION_DELETE_POWERSHELL = [
  "$ProgressPreference='SilentlyContinue'",
  "try {",
  "  $raw=[Console]::In.ReadToEnd()",
  "  $ref=$raw|ConvertFrom-Json",
  "  $p=[string]$ref.deletePath",
  "  $cand=$p.Replace('/','\\')",
  "  if ($p -notmatch '^(?i)[A-Za-z]:[\\\\/].*[\\\\/]sf-station-[0-9a-f]{32}\\.json$') { [Console]::Out.WriteLine('SF_STATION_CLEANUP:invalid'); exit 0 }",
  "  $tmpNorm=[IO.Path]::GetTempPath().Replace('/','\\').TrimEnd('\\')",
  "  $envNorm=''; if ($env:TEMP) { $envNorm=([string]$env:TEMP).Replace('/','\\').TrimEnd('\\') }",
  "  $underTmp=$cand.StartsWith($tmpNorm+'\\',[StringComparison]::OrdinalIgnoreCase)",
  "  if ($envNorm -and $cand.StartsWith($envNorm+'\\',[StringComparison]::OrdinalIgnoreCase)) { $underTmp=$true }",
  "  if (-not $underTmp) { [Console]::Out.WriteLine('SF_STATION_CLEANUP:invalid'); exit 0 }",
  "  if ([IO.File]::Exists($cand)) { [IO.File]::Delete($cand); [Console]::Out.WriteLine('SF_STATION_CLEANUP:deleted') } else { [Console]::Out.WriteLine('SF_STATION_CLEANUP:missing') }",
  "} catch { [Console]::Out.WriteLine('SF_STATION_CLEANUP:error') }",
].join("\n");
