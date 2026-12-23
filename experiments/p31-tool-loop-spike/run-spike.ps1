param(
  [string]$DshExe = $env:DSH_EXE,
  [string]$DshPackagesDir = $env:DSH_PACKAGES_DIR
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($DshExe)) {
  throw 'Pass -DshExe <path> or set DSH_EXE to the DeepSeek Harness executable.'
}
if ([string]::IsNullOrWhiteSpace($DshPackagesDir)) {
  throw 'Pass -DshPackagesDir <path> or set DSH_PACKAGES_DIR to the installed @deepseek-ai package directory.'
}
if (-not (Test-Path -LiteralPath $DshExe -PathType Leaf)) {
  throw "DSH executable not found: $DshExe (pass -DshExe)"
}
# Do not Test-Path the packages directory here: it lives inside app.asar, which plain PowerShell
# cannot see. The Electron-as-Node process reads it through its asar-aware fs.

$env:ELECTRON_RUN_AS_NODE = '1'
$env:P31_DSH_PACKAGES_DIR = $DshPackagesDir

$scriptPath = Join-Path $PSScriptRoot 'run-spike.mjs'
$quotedScript = '"' + $scriptPath.Replace('"', '\"') + '"'
# The DSH executable is a Windows GUI-subsystem Electron app. Start-Process -Wait is required;
# bare `& $exe` can return immediately in PowerShell and race a caller's exit-code check.
$process = Start-Process -FilePath $DshExe -ArgumentList $quotedScript -NoNewWindow -Wait -PassThru
exit $process.ExitCode
