/**
 * Production OpenSSH/scp transport for Remote Avatar Worker v2.
 *
 * Reuses the v1 station OpenSSH primitives from `station-ssh.ts` (strict host key, allow-listed
 * local environment, fixed argv, no shell). File payloads travel only via scp -s SFTP into a
 * random temp under `<workDir>/station/avatars/.tmp/` and are atomically committed after a remote
 * SHA-256 check; small control operations travel as UTF-16LE EncodedCommand PowerShell scripts
 * with JSON on stdin.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildOpenSshArgs,
  buildOpenSshEnv,
  buildStationScpArgs,
  resolveOpenSshPath,
  resolveOpenSshTool,
  validateSshTarget,
  type ValidatedSshTarget,
} from "./station-ssh.ts";
import {
  AVATAR_TRANSPORT_OPS,
  isSafeAvatarRelPath,
  isSafeRemoteWorkDir,
  type AvatarStationTransport,
  type AvatarTransportCall,
  type AvatarTransportCallOptions,
  type AvatarTransportGetInput,
  type AvatarTransportGetResult,
  type AvatarTransportOp,
  type AvatarTransportPutInput,
  type AvatarTransportPutResult,
  type AvatarTransportResult,
  type AvatarTransportTarget,
} from "../app/avatar-transport.ts";

export interface OpenSshAvatarTransportOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly sshPath?: string;
  readonly scpPath?: string;
  readonly spawnImpl?: typeof spawn;
  readonly localTempRoot?: string;
  readonly logger?: { warn?: (message: string) => void; info?: (message: string) => void; error?: (message: string) => void };
  readonly sshTimeoutMs?: number;
  readonly scpTimeoutMs?: number;
}

const JSON_MARKER = "SF_AVATAR_JSON:";
const PROBE_MARKER = "SF_AVATAR_PROBE_JSON:";
const TMP_REL = "station/avatars/.tmp";

/**
 * Fixed PowerShell dispatcher. All dynamic values are read from stdin JSON; `workDir` and
 * `relPath` are revalidated remotely and resolved below workDir before any filesystem call.
 */
export const AVATAR_REMOTE_POWERSHELL = String.raw`
param([string]$AvatarReqJson)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$req = $AvatarReqJson | ConvertFrom-Json
$script:marker = 'SF_AVATAR_JSON:'
if ([string]$req.op -eq 'probe') { $script:marker = 'SF_AVATAR_PROBE_JSON:' }
function Emit($o) { Write-Output ($script:marker + ($o | ConvertTo-Json -Compress -Depth 14)) }
function Get-RelFull([string]$work, [string]$rel) {
  if ([string]::IsNullOrWhiteSpace($rel)) { throw 'UNSAFE_REL_PATH' }
  if ($rel -match '(^[\\/]|\.\.|:|[\x00-\x1f])') { throw 'UNSAFE_REL_PATH' }
  $full = [IO.Path]::GetFullPath((Join-Path $work ($rel -replace '/', '\')))
  $prefix = $work.TrimEnd('\') + '\'
  if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'UNSAFE_REL_PATH' }
  return $full
}
function Get-Sha([string]$path) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($path))).Replace('-', '').ToLowerInvariant()) }
  finally { $sha.Dispose() }
}
try {
  $rawWork = [string]$req.workDir
  if ($rawWork -notmatch '^[A-Za-z]:\\' -or $rawWork.Contains('..')) { throw 'UNSAFE_WORK_DIR' }
  $work = [IO.Path]::GetFullPath($rawWork).TrimEnd('\')
  if ($work.Length -lt 4) { throw 'UNSAFE_WORK_DIR' }
  $op = [string]$req.op
  if ($op -eq 'whoami_sid') {
    try {
      $who = Join-Path ([string]$env:SystemRoot) 'System32\whoami.exe'
      if (-not (Test-Path -LiteralPath $who -PathType Leaf)) { Emit @{ ok = $false; code = 'ACL_SID_DISCOVERY_FAILED'; message = 'whoami.exe missing' }; exit 0 }
      $out = @(& $who /user /fo csv /nh 2>$null)
      if ($LASTEXITCODE -ne 0) { Emit @{ ok = $false; code = 'ACL_SID_DISCOVERY_FAILED'; message = 'whoami /user failed' }; exit 0 }
      Emit @{ ok = $true; data = @{ raw = ((@($out) -join [Environment]::NewLine).Trim()); userProfile = [string]$env:USERPROFILE } }
    } catch { Emit @{ ok = $false; code = 'ACL_SID_DISCOVERY_FAILED'; message = 'whoami /user failed' } }
    exit 0
  }
  if ($op -eq 'mcp_client_info') {
    try {
      $entryDsh = [string]$req.dshEntry
      if ($entryDsh -notmatch '^[A-Za-z]:\\' -or $entryDsh.Contains('..')) { Emit @{ ok = $false; code = 'AVATAR_PROVISION_FAILED'; message = 'invalid dshEntry' }; exit 0 }
      $cliDir = Split-Path -Parent (Split-Path -Parent $entryDsh)
      $pkgDir = Join-Path (Join-Path $cliDir 'node_modules') '@deepseek-ai\dsh-mcp-client'
      $pkgFile = Join-Path $pkgDir 'package.json'
      $mcpEntry = Join-Path $pkgDir 'lib\index.js'
      if (-not (Test-Path -LiteralPath $pkgFile -PathType Leaf) -or -not (Test-Path -LiteralPath $mcpEntry -PathType Leaf)) { Emit @{ ok = $false; code = 'AVATAR_PROVISION_FAILED'; message = 'installed @deepseek-ai/dsh-mcp-client package/entry missing' }; exit 0 }
      $pkg = Get-Content -LiteralPath $pkgFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ([string]$pkg.name -ne '@deepseek-ai/dsh-mcp-client') { Emit @{ ok = $false; code = 'AVATAR_PROVISION_FAILED'; message = 'unexpected mcp-client package name' }; exit 0 }
      $pkgVersion = [string]$pkg.version
      if ([string]::IsNullOrWhiteSpace($pkgVersion)) { Emit @{ ok = $false; code = 'AVATAR_PROVISION_FAILED'; message = 'mcp-client version missing' }; exit 0 }
      $sha = [Security.Cryptography.SHA256]::Create()
      try { $hex = ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($mcpEntry))).Replace('-', '').ToLowerInvariant()) } finally { $sha.Dispose() }
      Emit @{ ok = $true; data = @{ name = [string]$pkg.name; version = $pkgVersion; entryPath = $mcpEntry; entrySha256 = ('sha256:' + $hex) } }
    } catch { Emit @{ ok = $false; code = 'AVATAR_PROVISION_FAILED'; message = 'mcp-client discovery failed' } }
    exit 0
  }
  if ($op -eq 'ping') { Emit @{ ok = $true; data = @{ pong = $true } }; exit 0 }
  if ($op -eq 'probe') {
    $cfgPath = Join-Path $work 'station\avatars\config.json'
    if (-not (Test-Path -LiteralPath $cfgPath -PathType Leaf)) { Emit @{ ok = $false; code = 'AVATAR_UNAVAILABLE'; message = 'avatar worker config missing' }; exit 0 }
    $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $nodeExe = [string]$cfg.nodeExe
    $worker = Join-Path $work 'station\bin\avatar-worker-v2.mjs'
    $endpointId = [string]$req.endpointId
    if ($endpointId -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$') { Emit @{ ok = $false; code = 'INVALID_ARGUMENT'; message = 'invalid endpoint id' }; exit 0 }
    if (-not (Test-Path -LiteralPath $worker -PathType Leaf)) { Emit @{ ok = $false; code = 'AVATAR_UNAVAILABLE'; message = 'avatar worker v2 asset missing' }; exit 0 }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.WorkingDirectory = $work
    $psi.FileName = $nodeExe
    $psi.Arguments = '"' + $worker + '" --work-dir "' + $work + '" --endpoint "' + $endpointId + '" probe'
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    [void]$p.Start()
    $out = $p.StandardOutput.ReadToEnd()
    $err = $p.StandardError.ReadToEnd()
    if (-not $p.WaitForExit(90000)) { try { $p.Kill() } catch {}; Emit @{ ok = $false; code = 'PREFLIGHT_FAILED'; message = 'worker probe timeout' }; exit 0 }
    $lines = @($out -split '\r?\n' | Where-Object { $_.Trim().StartsWith('{') })
    if ($lines.Count -eq 0) { Emit @{ ok = $false; code = 'PREFLIGHT_FAILED'; message = ('worker probe emitted no JSON; stderr=' + $err.Substring(0, [Math]::Min(200, $err.Length))) }; exit 0 }
    $last = $lines[$lines.Count - 1].Trim()
    Write-Output ('SF_AVATAR_PROBE_JSON:' + $last)
    exit 0
  }
  if ($op -eq 'list_dir') {
    $rel = [string]$req.relPath
    $full = Get-RelFull $work $rel
    if (-not (Test-Path -LiteralPath $full -PathType Container)) { Emit @{ ok = $false; code = 'REMOTE_FILE_NOT_FOUND'; message = 'directory not found' }; exit 0 }
    $limit = 128
    try { $requestedLimit = [int]$req.limit; if ($requestedLimit -gt 0 -and $requestedLimit -le 512) { $limit = $requestedLimit } } catch { }
    $items = New-Object System.Collections.ArrayList
    $entries = @(Get-ChildItem -LiteralPath $full -Force | Select-Object -First ($limit + 1))
    $truncated = $entries.Count -gt $limit
    foreach ($it in @($entries | Select-Object -First $limit)) {
      $kind = 'file'
      $size = [long]0
      try { $size = [long]$it.Length } catch { $size = [long]0 }
      if (($it.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { $kind = 'unsafe' }
      elseif ($it.PSIsContainer) { $kind = 'dir' }
      [void]$items.Add(@{ name = [string]$it.Name; type = $kind; size = $size; mtimeMs = [long]([DateTimeOffset]$it.LastWriteTimeUtc).ToUnixTimeMilliseconds() })
    }
    Emit @{ ok = $true; data = @{ entries = @($items); count = $items.Count; truncated = $truncated } }
    exit 0
  }
  if ($op -eq 'provision_key') {
    $cfgPath = Join-Path $work 'station\avatars\config.json'
    if (-not (Test-Path -LiteralPath $cfgPath -PathType Leaf)) { Emit @{ ok = $false; code = 'AVATAR_UNAVAILABLE'; message = 'avatar worker config missing' }; exit 0 }
    $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $trustObj = $req.trust
    if ($null -eq $trustObj -or $null -eq $trustObj.keys) { Emit @{ ok = $false; code = 'INVALID_ARGUMENT'; message = 'trust store payload missing' }; exit 0 }
    $cfg | Add-Member -NotePropertyName answerTrust -NotePropertyValue $trustObj -Force
    $backupDir = Join-Path $work 'station\avatars\backups'
    if (-not (Test-Path -LiteralPath $backupDir)) { [void](New-Item -ItemType Directory -Path $backupDir -Force) }
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ')
    Copy-Item -LiteralPath $cfgPath -Destination (Join-Path $backupDir ('config.json.' + $stamp + '.bak')) -Force
    $tmp = $cfgPath + '.tmp-' + [Guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($tmp, ($cfg | ConvertTo-Json -Depth 20), (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $cfgPath -Force
    Emit @{ ok = $true; data = @{ provisioned = $true; keyCount = @($trustObj.keys).Count } }
    exit 0
  }
  $rel = [string]$req.relPath
  if ($op -eq 'commit_upload') {
    $tmpName = [string]$req.tempName
    if ($tmpName -notmatch '^[A-Za-z0-9._-]{1,100}$') { throw 'UNSAFE_TEMP_NAME' }
    $tmpFull = Join-Path $work ('station\avatars\.tmp\' + $tmpName)
    if (-not (Test-Path -LiteralPath $tmpFull -PathType Leaf)) { Emit @{ ok = $false; code = 'REMOTE_TEMP_MISSING'; message = 'uploaded temp missing' }; exit 0 }
    $dest = Get-RelFull $work $rel
    $expected = [string]$req.sha256
    $actual = Get-Sha $tmpFull
    if ($actual -ne $expected) { Remove-Item -LiteralPath $tmpFull -Force; Emit @{ ok = $false; code = 'REMOTE_HASH_MISMATCH'; message = 'uploaded temp hash mismatch' }; exit 0 }
    $bytes = [long](Get-Item -LiteralPath $tmpFull).Length
    if ($bytes -ne [long]$req.bytes) { Remove-Item -LiteralPath $tmpFull -Force; Emit @{ ok = $false; code = 'REMOTE_HASH_MISMATCH'; message = 'uploaded temp size mismatch' }; exit 0 }
    $parent = Split-Path -Parent $dest
    if (-not (Test-Path -LiteralPath $parent)) { [void](New-Item -ItemType Directory -Path $parent -Force) }
    if (Test-Path -LiteralPath $dest) {
      $destHash = Get-Sha $dest
      if ($destHash -eq $expected -and [bool]$req.idempotentExisting) {
        Remove-Item -LiteralPath $tmpFull -Force
        Emit @{ ok = $true; data = @{ bytes = $bytes; sha256 = $expected; idempotent = $true } }; exit 0
      }
      Remove-Item -LiteralPath $tmpFull -Force
      Emit @{ ok = $false; code = 'REMOTE_FILE_CONFLICT'; message = 'destination exists with different content' }; exit 0
    }
    try { [IO.File]::Move($tmpFull, $dest) } catch {
      if (Test-Path -LiteralPath $dest) {
        $destHash = Get-Sha $dest
        if ($destHash -eq $expected -and [bool]$req.idempotentExisting) { Remove-Item -LiteralPath $tmpFull -Force -ErrorAction SilentlyContinue; Emit @{ ok = $true; data = @{ bytes = $bytes; sha256 = $expected; idempotent = $true } }; exit 0 }
        Emit @{ ok = $false; code = 'REMOTE_FILE_CONFLICT'; message = 'destination race with different content' }; exit 0
      }
      throw
    }
    Emit @{ ok = $true; data = @{ bytes = $bytes; sha256 = $expected; idempotent = $false } }; exit 0
  }
  $full = Get-RelFull $work $rel
  if ($op -eq 'mkdir') {
    if (-not (Test-Path -LiteralPath $full)) { [void](New-Item -ItemType Directory -Path $full -Force) }
    Emit @{ ok = $true; data = @{ created = $true } }; exit 0
  }
  if ($op -eq 'read_file') {
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { Emit @{ ok = $false; code = 'REMOTE_FILE_NOT_FOUND'; message = 'file not found' }; exit 0 }
    $item = Get-Item -LiteralPath $full -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { Emit @{ ok = $false; code = 'REMOTE_FILE_UNSAFE'; message = 'reparse point rejected' }; exit 0 }
    $max = [long]$req.maxBytes
    if ($max -le 0) { $max = 2097152 }
    if ($item.Length -gt $max) { Emit @{ ok = $false; code = 'REMOTE_FILE_TOO_LARGE'; message = 'file exceeds read limit' }; exit 0 }
    $bytes = [IO.File]::ReadAllBytes($full)
    $b64 = [Convert]::ToBase64String($bytes)
    Emit @{ ok = $true; data = @{ contentBase64 = $b64; bytes = $bytes.Length; sha256 = (Get-Sha $full) } }; exit 0
  }
  if ($op -eq 'write_file') {
    $parent = Split-Path -Parent $full
    if (-not (Test-Path -LiteralPath $parent)) { [void](New-Item -ItemType Directory -Path $parent -Force) }
    $bytes = [Convert]::FromBase64String([string]$req.contentBase64)
    $tmp = $full + '.tmp-' + [Guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllBytes($tmp, $bytes)
    $replace = [bool]$req.replace
    if ($replace) { Move-Item -LiteralPath $tmp -Destination $full -Force }
    else { [IO.File]::Move($tmp, $full) }
    Emit @{ ok = $true; data = @{ bytes = $bytes.Length; sha256 = (Get-Sha $full) } }; exit 0
  }
  if ($op -eq 'remove_file') {
    if (Test-Path -LiteralPath $full -PathType Leaf) { Remove-Item -LiteralPath $full -Force }
    Emit @{ ok = $true; data = @{ removed = $true } }; exit 0
  }
  Emit @{ ok = $false; code = 'REMOTE_SCRIPT_ERROR'; message = 'unknown op' }
} catch {
  Emit @{ ok = $false; code = 'REMOTE_SCRIPT_ERROR'; message = $_.Exception.Message }
}
`;

/**
 * Tiny static loader encoded on the ssh command line (cmd.exe caps it at ~8 KiB). The full
 * dispatcher text + JSON payload travel over stdin, matching the v1 station bootstrap pattern.
 */
export const AVATAR_REMOTE_LOADER = String.raw`
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$cand = ''
try {
  $ref = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $cand = [string]$ref.inputPath
  if ($cand -notmatch '(?i)^[A-Za-z]:\\[^\r\n]+\\sf-avatar-req-[0-9a-f]{24}\.json$' -or $cand.Contains('..')) { throw 'AVATAR_REQ_PATH_INVALID' }
  $cand = [IO.Path]::GetFullPath($cand)
  if (-not [IO.File]::Exists($cand)) { throw 'AVATAR_REQ_MISSING' }
  $txt = [IO.File]::ReadAllText($cand, [Text.UTF8Encoding]::new($false))
  try { [IO.File]::Delete($cand) } catch { }
  $raw = $txt | ConvertFrom-Json
  $sb = [ScriptBlock]::Create([string]$raw.script)
  & $sb ([string]$raw.payload)
} catch {
  try { [Console]::Error.WriteLine('AVATAR_LOADER_ERROR: ' + $_.Exception.Message) } catch { }
  exit 1
}
`;

export const AVATAR_TEMP_QUERY = [
  "[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)",
  "$t=[string]$env:TEMP; if([string]::IsNullOrWhiteSpace($t)){ $t=[IO.Path]::GetTempPath() }",
  "[Console]::Out.WriteLine('SF_AVATAR_TEMP:' + $t)",
].join("\n");

export const AVATAR_DELETE_LOADER = String.raw`
$ProgressPreference = 'SilentlyContinue'
try {
  $raw = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $p = [string]$raw.deletePath
  if ($p -match '(?i)^[A-Za-z]:\\[^\r\n]+\\sf-avatar-req-[0-9a-f]{24}\.json$' -and -not $p.Contains('..')) {
    $p = [IO.Path]::GetFullPath($p)
    if ([IO.File]::Exists($p)) { [IO.File]::Delete($p) }
  }
} catch { }
`;

const TEMP_PREFIX = "SF_AVATAR_TEMP:";

function encodedPowershell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

// Keep this local symbol distinct from storage/versioned-file-store's `sha256Hex`: tsdown's
// module flattening otherwise renames the existing bundle symbol and breaks an O-03 mutation
// anchor (`verify-o03-self-proof` matches the exact identifier in lib/index.js).
function avatarSha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

interface RawResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly overflow: boolean;
  readonly spawnError: string | null;
}

export function createOpenSshAvatarTransport(options: OpenSshAvatarTransportOptions = {}): AvatarStationTransport {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const spawnImpl = options.spawnImpl ?? spawn;
  const localTempRoot = options.localTempRoot ?? tmpdir();
  const sshTimeoutDefault = options.sshTimeoutMs ?? 45_000;
  const scpTimeoutDefault = options.scpTimeoutMs ?? 120_000;
  const encoded = encodedPowershell(AVATAR_REMOTE_LOADER);
  const encodedTempQuery = encodedPowershell(AVATAR_TEMP_QUERY);
  const encodedDelete = encodedPowershell(AVATAR_DELETE_LOADER);
  const remoteTempCache = new Map<string, string>();

  function killTree(child: ChildProcess | null): void {
    if (!child) return;
    try { child.kill(); } catch { /* ignore */ }
    if (platform === "win32" && child.pid) {
      try {
        const root = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
        const tk = spawn(join(root, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        tk.on("error", () => {});
      } catch { /* ignore */ }
    }
  }

  function spawnRaw(cmd: string, args: string[], stdin: string | null, timeoutMs: number, maxOut: number): Promise<RawResult> {
    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let overflow = false;
      let stdout = "";
      let stderr = "";
      let outBytes = 0;
      let errBytes = 0;
      let child: ChildProcess | null = null;
      const timer = setTimeout(() => { timedOut = true; killTree(child); }, Math.max(1, timeoutMs));
      (timer as { unref?: () => void }).unref?.();
      const finish = (exitCode: number | null, spawnError: string | null = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode, stdout, stderr, timedOut, overflow, spawnError });
      };
      try {
        child = spawnImpl(cmd, args, {
          env: buildOpenSshEnv(env), shell: false, windowsHide: true,
          stdio: [stdin === null ? "ignore" : "pipe", "pipe", "pipe"],
        });
      } catch (err) {
        finish(null, err instanceof Error ? err.message : String(err));
        return;
      }
      child.on("error", (err) => finish(null, err.message));
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        outBytes += buf.length;
        if (outBytes > maxOut) { overflow = true; killTree(child); return; }
        stdout += buf.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (errBytes < 64 * 1024) { stderr += buf.subarray(0, Math.max(0, 64 * 1024 - errBytes)).toString("utf8"); errBytes += buf.length; }
      });
      child.on("close", (code) => finish(code));
      if (stdin !== null) {
        try { child.stdin?.end(stdin, "utf8"); } catch { /* close/error settle */ }
        child.stdin?.on("error", () => {});
      }
    });
  }

  async function invoke(target: AvatarTransportTarget, op: string, payload: Record<string, unknown>, opts?: AvatarTransportCallOptions): Promise<AvatarTransportResult> {
    const validated = validateSshTarget(target);
    if (!validated || !isSafeRemoteWorkDir(target.workDir)) {
      return { ok: false, code: "SSH_INVALID_TARGET", message: "驻点连接参数或 workDir 不合法", retryable: false };
    }
    const sshPath = options.sshPath ?? resolveOpenSshPath(env);
    if (!sshPath || !existsSync(sshPath)) return { ok: false, code: "SSH_NOT_FOUND", message: "未找到本机 OpenSSH 客户端 ssh.exe", retryable: false };
    const timeoutMs = Math.max(1000, Math.floor(opts?.timeoutMs ?? sshTimeoutDefault));
    const maxOut = Math.max(256 * 1024, Math.min(32 * 1024 * 1024, Math.floor(opts?.maxOutputBytes ?? 8 * 1024 * 1024)));
    // Resolve the remote TEMP directory once (tiny static command, no stdin read).
    const tempKey = `${validated.host.toLowerCase()}|${validated.sshUser.toLowerCase()}|${validated.port}`;
    let remoteTemp = remoteTempCache.get(tempKey) ?? "";
    if (!remoteTemp) {
      const q = await spawnRaw(sshPath, buildOpenSshArgs(validated, encodedTempQuery), "", 15_000, 64 * 1024);
      if (q.spawnError) return { ok: false, code: "SSH_NOT_FOUND", message: "无法执行本机 OpenSSH 客户端", retryable: false };
      if (q.timedOut) return { ok: false, code: "SSH_TIMEOUT", message: "查询远端临时目录超时", retryable: true };
      const line = q.stdout.split(/\r?\n/).find((l) => l.startsWith(TEMP_PREFIX));
      const candidate = line ? line.slice(TEMP_PREFIX.length).trim().replace(/[\\/]+$/, "") : "";
      if (q.exitCode !== 0 || !/^[A-Za-z]:\\[^\r\n"<>|?*]+$/.test(candidate) || candidate.includes("..")) {
        return { ok: false, code: "REMOTE_SCRIPT_ERROR", message: "远端未返回可用的 TEMP 路径", retryable: true };
      }
      remoteTemp = candidate;
      remoteTempCache.set(tempKey, remoteTemp);
    }
    const reqName = `sf-avatar-req-${randomBytes(12).toString("hex")}.json`;
    const remoteReqScp = `${remoteTemp.replaceAll("\\", "/")}/${reqName}`;
    const remoteReq = `${remoteTemp}\\${reqName}`;
    let localDir: string | null = null;
    try {
      localDir = mkdtempSync(join(localTempRoot, "sf-avatar-req-"));
      const localFile = join(localDir, "request.json");
      writeFileSync(localFile, JSON.stringify({
        script: AVATAR_REMOTE_POWERSHELL,
        payload: JSON.stringify({ ...(payload ?? {}), op, workDir: target.workDir }),
      }), { encoding: "utf8", mode: 0o600, flag: "wx" });
      const scpPath = options.scpPath ?? resolveOpenSshTool("scp.exe", env);
      if (!scpPath || !existsSync(scpPath)) return { ok: false, code: "SSH_NOT_FOUND", message: "未找到本机 OpenSSH 客户端 scp.exe", retryable: false };
      const up = await spawnRaw(scpPath, buildStationScpArgs(target, localFile, remoteReqScp), null, scpTimeoutDefault, 256 * 1024);
      if (up.spawnError) return { ok: false, code: "SSH_NOT_FOUND", message: "scp 无法启动", retryable: false };
      if (up.timedOut) return { ok: false, code: "SSH_TIMEOUT", message: "上传远端请求超时", retryable: true };
      if (up.exitCode !== 0) return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: "上传远端请求失败", retryable: true };
      const raw = await spawnRaw(sshPath, buildOpenSshArgs(validated, encoded), JSON.stringify({ inputPath: remoteReq }), timeoutMs, maxOut);
      try { if (localDir) rmSync(localDir, { recursive: true, force: true }); } catch { /* ignore */ }
      localDir = null;
      if (raw.spawnError) return { ok: false, code: "SSH_NOT_FOUND", message: `无法执行本机 OpenSSH 客户端：${raw.spawnError.slice(0, 120)}`, retryable: false };
      if (raw.timedOut) {
        // Best-effort cleanup of our own unique request file; never mask the timeout.
        try { await spawnRaw(sshPath, buildOpenSshArgs(validated, encodedDelete), JSON.stringify({ deletePath: remoteReq }), 5000, 4096); } catch { /* ignore */ }
        void timeoutMs;
        return { ok: false, code: "SSH_TIMEOUT", message: "远端 Avatar SSH 操作超时", retryable: true };
      }
      if (raw.overflow) return { ok: false, code: "SSH_OUTPUT_OVERFLOW", message: "远端输出超过上限", retryable: false };
      const lines = raw.stdout.split(/\r?\n/);
      let markerLine: string | null = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (lines[i]!.startsWith(JSON_MARKER) || lines[i]!.startsWith(PROBE_MARKER)) { markerLine = lines[i]!; break; }
      }
      if (markerLine) {
        const isProbe = markerLine.startsWith(PROBE_MARKER);
        const body = markerLine.slice((isProbe ? PROBE_MARKER : JSON_MARKER).length).trim();
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(body) as Record<string, unknown>; } catch {
          return { ok: false, code: "REMOTE_SCRIPT_ERROR", message: "远端返回的 JSON 无法解析", retryable: true };
        }
        if (isProbe) return { ok: true, op: "probe", data: parsed };
        if (parsed.ok === true) {
          const data = parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
            ? parsed.data as Record<string, unknown> : {};
          return { ok: true, op: op as AvatarTransportOp, data };
        }
        return {
          ok: false,
          code: typeof parsed.code === "string" ? parsed.code : "REMOTE_SCRIPT_ERROR",
          message: typeof parsed.message === "string" ? parsed.message.slice(0, 300) : "remote script error",
          retryable: false,
        };
      }
      if (raw.exitCode === 255) return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: "SSH 连接失败（host key/auth/network）", retryable: true };
      return { ok: false, code: "REMOTE_SCRIPT_ERROR", message: `远端未返回协议标记（exit=${String(raw.exitCode)}）`, retryable: true };
    } finally {
      if (localDir) { try { rmSync(localDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    }
  }

  async function call(input: AvatarTransportCall): Promise<AvatarTransportResult> {
    if (!input || !AVATAR_TRANSPORT_OPS.includes(input.op)) {
      return { ok: false, code: "SSH_INVALID_TARGET", message: "未知的 Avatar 传输操作", retryable: false };
    }
    const payload = { ...(input.payload ?? {}) };
    if (input.op !== "ping" && input.op !== "probe" && input.op !== "provision_key"
      && input.op !== "whoami_sid" && input.op !== "mcp_client_info") {
      if (!isSafeAvatarRelPath(payload.relPath)) {
        return { ok: false, code: "AVATAR_PATH_UNSAFE", message: "relPath 不合法", retryable: false };
      }
    }
    if (input.op === "probe" && (typeof payload.endpointId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(payload.endpointId))) {
      return { ok: false, code: "INVALID_ARGUMENT", message: "invalid probe endpointId", retryable: false };
    }
    if (input.op === "mcp_client_info") {
      const dshEntry = payload.dshEntry;
      if (typeof dshEntry !== "string" || !/^[A-Za-z]:\\/.test(dshEntry) || dshEntry.includes("..") || /[\r\n"<>|?*]/.test(dshEntry)) {
        return { ok: false, code: "INVALID_ARGUMENT", message: "invalid dshEntry for mcp_client_info", retryable: false };
      }
    }
    return await invoke(input.target, input.op, payload, input.options);
  }

  async function putFile(input: AvatarTransportPutInput): Promise<AvatarTransportPutResult> {
    if (!isSafeRemoteWorkDir(input.target.workDir) || !isSafeAvatarRelPath(input.relPath)) {
      return { ok: false, code: "AVATAR_PATH_UNSAFE", message: "unsafe remote path", retryable: false };
    }
    const target = input.target;
    const relSegs = input.relPath.split("/");
    const parentRel = relSegs.slice(0, -1).join("/");
    // Ensure remote avatars/.tmp and destination parent exist.
    const mk1 = await invoke(target, "mkdir", { relPath: TMP_REL }, input.options);
    if (!mk1.ok) return mk1 as AvatarTransportPutResult;
    if (parentRel) {
      const mk2 = await invoke(target, "mkdir", { relPath: parentRel }, input.options);
      if (!mk2.ok) return mk2 as AvatarTransportPutResult;
    }
    let localDir: string | null = null;
    let localFile: string | null = null;
    try {
      localDir = mkdtempSync(join(localTempRoot, "sf-avatar-put-"));
      localFile = join(localDir, "payload.bin");
      writeFileSync(localFile, input.content);
      const tempName = `put-${randomBytes(12).toString("hex")}.tmp`;
      const remoteTemp = `${target.workDir.replaceAll("\\", "/").replace(/\/+$/, "")}/${TMP_REL}/${tempName}`;
      const scpPath = options.scpPath ?? resolveOpenSshTool("scp.exe", env);
      if (!scpPath || !existsSync(scpPath)) return { ok: false, code: "SSH_NOT_FOUND", message: "未找到本机 OpenSSH 客户端 scp.exe", retryable: false };
      const scpRaw = await spawnRaw(scpPath, buildStationScpArgs(target, localFile, remoteTemp), null, scpTimeoutDefault, 256 * 1024);
      if (scpRaw.spawnError) return { ok: false, code: "SSH_NOT_FOUND", message: "scp 无法启动", retryable: false };
      if (scpRaw.timedOut) return { ok: false, code: "SSH_TIMEOUT", message: "scp 上传超时", retryable: true };
      if (scpRaw.exitCode !== 0) return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: "scp 上传失败", retryable: true };
      const digest = avatarSha256Hex(input.content);
      const committed = await invoke(target, "commit_upload", {
        relPath: input.relPath, tempName, sha256: digest, bytes: input.content.length,
        idempotentExisting: input.idempotentExisting !== false,
      }, input.options);
      if (!committed.ok) return committed as AvatarTransportPutResult;
      return {
        ok: true, bytes: input.content.length,
        sha256: `sha256:${digest}`,
        idempotent: committed.data.idempotent === true,
      };
    } finally {
      if (localDir) { try { rmSync(localDir, { recursive: true, force: true }); } catch { /* ignore */ } }
      void localFile;
    }
  }

  async function getFile(input: AvatarTransportGetInput): Promise<AvatarTransportGetResult> {
    if (!isSafeRemoteWorkDir(input.target.workDir) || !isSafeAvatarRelPath(input.relPath)) {
      return { ok: false, code: "AVATAR_PATH_UNSAFE", message: "unsafe remote path", retryable: false };
    }
    const validated = validateSshTarget(input.target);
    if (!validated) return { ok: false, code: "SSH_INVALID_TARGET", message: "invalid target", retryable: false };
    const scpPath = options.scpPath ?? resolveOpenSshTool("scp.exe", env);
    if (!scpPath || !existsSync(scpPath)) return { ok: false, code: "SSH_NOT_FOUND", message: "未找到本机 OpenSSH 客户端 scp.exe", retryable: false };
    let localDir: string | null = null;
    try {
      localDir = mkdtempSync(join(localTempRoot, "sf-avatar-get-"));
      const localFile = join(localDir, "payload.bin");
      const remoteFile = `${input.target.workDir.replaceAll("\\", "/").replace(/\/+$/, "")}/${input.relPath}`;
      const host = String(input.target.host).includes(":") && !String(input.target.host).startsWith("[")
        ? `[${input.target.host}]` : String(input.target.host);
      const args = [
        "-s", "-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
        "-o", "StrictHostKeyChecking=yes", "-o", `User=${validated.sshUser}`,
        "-P", String(validated.port), `${host}:${remoteFile}`, localFile,
      ];
      const timeoutMs = Math.max(1000, Math.floor(input.options?.timeoutMs ?? scpTimeoutDefault));
      const raw = await spawnRaw(scpPath, args, null, timeoutMs, 256 * 1024);
      if (raw.spawnError) return { ok: false, code: "SSH_NOT_FOUND", message: "scp 无法启动", retryable: false };
      if (raw.timedOut) return { ok: false, code: "SSH_TIMEOUT", message: "scp 下载超时", retryable: true };
      if (raw.exitCode !== 0) {
        const missing = /no such file|not found|does not exist|找不到|cannot find/i.test(raw.stderr);
        if (missing) return { ok: false, code: "REMOTE_FILE_NOT_FOUND", message: "remote file not found", retryable: false };
        if (raw.exitCode === 255) return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: "SSH 连接失败", retryable: true };
        return { ok: false, code: "REMOTE_FILE_NOT_FOUND", message: "scp 下载失败", retryable: false };
      }
      if (!existsSync(localFile)) return { ok: false, code: "REMOTE_FILE_NOT_FOUND", message: "downloaded file missing", retryable: false };
      const content = readFileSync(localFile);
      const maxBytes = input.maxBytes;
      if (maxBytes !== undefined && content.length > maxBytes) {
        return { ok: false, code: "REMOTE_FILE_TOO_LARGE", message: "remote file exceeds size limit", retryable: false };
      }
      return { ok: true, bytes: content.length, sha256: `sha256:${avatarSha256Hex(content)}`, content };
    } catch (err) {
      return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: err instanceof Error ? err.message.slice(0, 200) : "transport error", retryable: true };
    } finally {
      if (localDir) { try { rmSync(localDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    }
  }

  return { call, putFile, getFile };
}
