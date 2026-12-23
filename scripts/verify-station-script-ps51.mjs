#!/usr/bin/env node
/**
 * verify-station-script-ps51.mjs — R-03 static + behavioral gate for the remote station PS 5.1 scripts.
 *
 * Why this exists: PowerShell 5.1 parses `_ = $_` as a *command* named `_`; syntax parsing passes and
 * the CommandNotFoundException only fires at runtime inside a catch block. A plain "parse succeeded"
 * gate is therefore blind. This gate:
 *   1. parses every generated station script with the real Windows PowerShell 5.1 AST parser and
 *      rejects (a) any parser error and (b) any bare `_` command invocation (the `_ = $_` class);
 *   2. mutates the real script constants (`$null = $_` -> `_ = $_`, a broken function body) and proves
 *      the gate turns red for those counterexamples while the unmutated controls stay green;
 *   3. runs the *actual* ConvertTo-WinArg extracted from the live script and checks both the quoted
 *      output for zero-backslash quotes and a real CreateProcess round-trip: `node -e` echoes the
 *      argv it actually received, which must equal the original argument vector.
 *
 * Uses only built-ins, the generated script constants from the built host artifact (`lib/index.js`;
 * source text is read only for the static legacy-pattern assertion) and local Windows PowerShell 5.1.
 * No remote/SSH traffic, no production data.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const STATION_SCRIPT_SRC = join(REPO_ROOT, "src", "host", "station-script.ts");
const IS_WIN = process.platform === "win32";
const hostBundle = await import(pathToFileURL(join(REPO_ROOT, "lib", "index.js")).href);

let checks = 0;
function check(condition, message) {
  checks += 1;
  if (!condition) throw new Error(message || "check failed");
}
function eq(actual, expected, message) {
  checks += 1;
  assert.deepEqual(actual, expected, message);
}

function findPowerShell51() {
  const root = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const preferred = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (existsSync(preferred)) return preferred;
  if (existsSync("powershell.exe")) return "powershell.exe";
  return null;
}

/** Canonical MS CRT / CommandLineToArgvW quoting, mirroring the fixed ConvertTo-WinArg algorithm. */
function expectedWinArg(arg) {
  const s = String(arg);
  if (s.length > 0 && !/[\s"]/.test(s)) return s;
  let out = '"';
  let bs = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === "\\") { bs += 1; continue; }
    if (c === '"') { out += "\\".repeat(bs * 2 + 1) + '"'; bs = 0; continue; }
    if (bs > 0) { out += "\\".repeat(bs); bs = 0; }
    out += c;
  }
  if (bs > 0) out += "\\".repeat(bs * 2);
  return out + '"';
}

const VECTORS = [
  "plain",
  "has space",
  'a" --evil "b',
  'a\\"b',
  'a\\\\"b',
  "trail\\",
  "trail\\\\",
  "",
  '中文 参数 "quoted"',
  '"leading',
  'ending"',
  "C:\\Program Files\\node js\\",
  'a"b"c',
  '""',
  "semi;colon&amp",
  '--profile="x y"',
];

const DRIVER_PS = String.raw`param([string]$dir)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$manifest = Get-Content -LiteralPath (Join-Path $dir 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$vectors = Get-Content -LiteralPath (Join-Path $dir 'vectors.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$res = @()
foreach ($m in $manifest) {
  $tokens = $null; $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile([string]$m.file, [ref]$tokens, [ref]$errors)
  $errs = @()
  if ($errors) { foreach ($e in $errors) { $errs += ([string]$e.Extent.StartLineNumber + ':' + [string]$e.Message) } }
  $bad = @()
  if ($ast) {
    $cmds = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)
    foreach ($c in $cmds) {
      $n = $c.GetCommandName()
      if ($n -eq '_') { $bad += @{ line = [int]$c.Extent.StartLineNumber; text = [string]$c.Extent.Text } }
    }
  }
  $res += @{ id = [string]$m.id; parseErrors = @($errs); bareUnderscore = @($bad) }
}
$remoteFile = [string](($manifest | Where-Object { $_.id -eq 'remote' }).file)
$rtokens = $null; $rerrors = $null
$rast = [System.Management.Automation.Language.Parser]::ParseFile($remoteFile, [ref]$rtokens, [ref]$rerrors)
$fn = $rast.Find({ param($n) ($n -is [System.Management.Automation.Language.FunctionDefinitionAst]) -and ($n.Name -eq 'ConvertTo-WinArg') }, $true)
if ($null -eq $fn) { throw 'ConvertTo-WinArg function not found in remote script' }
. ([scriptblock]::Create([string]$fn.Extent.Text))
$quoted = @()
foreach ($v in @($vectors)) { $quoted += [string](ConvertTo-WinArg ([string]$v)) }
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = [string]$env:SF_NODE_EXE
$psi.Arguments = '-e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" ' + ((@($vectors) | ForEach-Object { ConvertTo-WinArg ([string]$_) }) -join ' ')
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true
$psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
$psi.StandardErrorEncoding = New-Object System.Text.UTF8Encoding($false)
$proc = [System.Diagnostics.Process]::Start($psi)
$out = $proc.StandardOutput.ReadToEnd()
$err = $proc.StandardError.ReadToEnd()
$proc.WaitForExit()
$childArgv = @()
$parsedArgv = $null
try { $parsedArgv = $out | ConvertFrom-Json } catch { $parsedArgv = $null }
if ($null -ne $parsedArgv) { foreach ($a in $parsedArgv) { $childArgv += [string]$a } }
$payload = @{
  ast = @($res)
  quoted = @($quoted)
  childArgv = @($childArgv)
  childExit = [int]$proc.ExitCode
  childStderr = [string]$err
  psVersion = [string]$PSVersionTable.PSVersion
}
[Console]::Out.Write('SF_PS51_JSON:' + ($payload | ConvertTo-Json -Depth 10 -Compress))
`;

async function main() {
  const psExe = IS_WIN ? findPowerShell51() : null;
  if (!psExe) {
    console.log("verify-station-script-ps51: SKIP (Windows PowerShell 5.1 required for the AST gate)");
    return 0;
  }
  const remote = String(hostBundle.STATION_REMOTE_POWERSHELL_SCRIPT || "");
  const bootstrap = String(hostBundle.STATION_BOOTSTRAP_POWERSHELL || "");
  const tempQuery = String(hostBundle.STATION_TEMP_QUERY_POWERSHELL || "");
  const deleteScript = String(hostBundle.STATION_DELETE_POWERSHELL || "");
  check(remote.length > 1000, "remote station script constant loaded");
  check(bootstrap.length > 100 && tempQuery.length > 40 && deleteScript.length > 40, "helper script constants loaded");

  const work = mkdtempSync(join(tmpdir(), "sf-station-ps51-"));
  try {
    // Static source assertions: the five legacy `_ = $_` statements are gone, replaced by `$null = $_`.
    const srcText = readFileSync(STATION_SCRIPT_SRC, "utf8");
    const legacy = srcText.match(/(^|[^\w$])_\s*=\s*\$_/gm) || [];
    eq(legacy.length, 0, `station-script.ts must contain zero legacy \`_ = $_\` patterns (found ${legacy.length})`);
    check((srcText.match(/\$null\s*=\s*\$_/g) || []).length >= 5, "five catch blocks use $null = $_");

    const names = [
      ["remote", remote],
      ["bootstrap", bootstrap],
      ["tempquery", tempQuery],
      ["delete", deleteScript],
    ];
    // Mutation counterexamples (must turn the gate red).
    const underscoreMutant = remote.replace("$null = $_", "_ = $_");
    check(underscoreMutant !== remote, "mutation fixture: found $null = $_ to mutate");
    const syntheticCatch = "try { throw 'boom' } catch { _ = $_; Write-Output 'AFTER' }";
    const syntaxMutant = remote + "\nfunction Broken-Mutation( {\n";
    names.push(["mutant-underscore", underscoreMutant], ["mutant-catch", syntheticCatch], ["mutant-syntax", syntaxMutant]);

    const manifest = [];
    for (let i = 0; i < names.length; i += 1) {
      const file = join(work, `script-${i}.ps1`);
      writeFileSync(file, names[i][1], "utf8");
      manifest.push({ id: names[i][0], file });
    }
    writeFileSync(join(work, "manifest.json"), JSON.stringify(manifest), "utf8");
    writeFileSync(join(work, "vectors.json"), JSON.stringify(VECTORS), "utf8");
    writeFileSync(join(work, "driver.ps1"), DRIVER_PS, "utf8");

    const started = Date.now();
    const run = spawnSync(psExe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(work, "driver.ps1"), work], {
      encoding: "utf8",
      timeout: 180_000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, SF_NODE_EXE: process.execPath },
    });
    if (run.error) throw run.error;
    const marker = String(run.stdout || "").split(/\r?\n/).filter((line) => line.startsWith("SF_PS51_JSON:")).pop();
    check(!!marker, `PowerShell 5.1 driver emitted no result marker (exit=${String(run.status)}; stderr=${String(run.stderr || "").slice(0, 1200)})`);
    const payload = JSON.parse(marker.slice("SF_PS51_JSON:".length));
    const byId = new Map((payload.ast || []).map((item) => [item.id, item]));

    console.log(`PowerShell ${String(payload.psVersion || "?")} AST check (${Date.now() - started}ms for gate + WinArg round-trip):`);
    for (const id of ["remote", "bootstrap", "tempquery", "delete"]) {
      const item = byId.get(id);
      check(!!item, `AST result present for ${id}`);
      eq(item.parseErrors, [], `${id}: zero PowerShell 5.1 parse errors`);
      eq(item.bareUnderscore, [], `${id}: zero bare _ commands / \`_ = $_\` statements`);
      console.log(`  AST OK  ${id} (parseErrors=0, bareUnderscore=0)`);
    }
    const mutU = byId.get("mutant-underscore");
    check(!!mutU && mutU.bareUnderscore.length === 1, `mutant \`$null = $_\` -> \`_ = $_\` must produce exactly one bare _ command (got ${JSON.stringify(mutU && mutU.bareUnderscore)})`);
    eq(mutU.parseErrors, [], "mutant `_ = $_` is syntactically valid for PS 5.1 (why the AST command rule is required)");
    okLine(mutU.bareUnderscore[0], "mutant-underscore");
    const mutC = byId.get("mutant-catch");
    check(!!mutC && mutC.bareUnderscore.length === 1, "synthetic catch { _ = $_ } mutation must be flagged");
    const mutS = byId.get("mutant-syntax");
    check(!!mutS && mutS.parseErrors.length > 0, "syntax-error mutation must be flagged by the parser");
    console.log("  MUTANT  caught: `_ = $_` (1 bare command), synthetic catch (1), broken function (parse error)");

    // Reparse-point guards: one static check per remote op that touches workDir.
    for (const op of ["enqueue", "status", "fetch_outbox", "fetch_artifact", "ack", "remove_autostart"]) {
      check(remote.includes(`Assert-StationWorkDirSafe $work '${op}'`), `remote op ${op} calls Assert-StationWorkDirSafe`);
    }
    check(bootstrap.includes("[IO.FileAttributes]::ReparsePoint"), "bootstrap loader refuses a reparse-point input file");
    check(deleteScript.includes("[IO.FileAttributes]::ReparsePoint"), "delete helper refuses a reparse-point cleanup target");
    console.log("  REPARSE guard present for 6 workDir ops + bootstrap/delete loader");

    // ConvertTo-WinArg behavioral tests (function text comes from the live generated script).
    const quoted = Array.isArray(payload.quoted) ? payload.quoted : [];
    eq(quoted.length, VECTORS.length, "ConvertTo-WinArg returned one quoted string per vector");
    for (let i = 0; i < VECTORS.length; i += 1) {
      eq(quoted[i], expectedWinArg(VECTORS[i]), `ConvertTo-WinArg(${JSON.stringify(VECTORS[i])})`);
    }
    const evil = VECTORS.indexOf('a" --evil "b');
    eq(quoted[evil], '"a\\" --evil \\"b"', 'zero-backslash quote is escaped as \\" (no argument breakout)');
    eq(payload.childExit, 0, `node argv echo exit (stderr=${String(payload.childStderr || "").slice(0, 400)})`);
    eq(payload.childArgv, VECTORS, "CreateProcess round-trip: node received exactly the original argv (no injection/split/loss)");
    console.log(`  WinArg OK: ${VECTORS.length} quote vectors + real CreateProcess argv round-trip (exit ${payload.childExit})`);
  } finally {
    try { rmSync(work, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }); } catch { /* ignore */ }
  }
  console.log(`SUMMARY: PASS (${checks} checks) verify-station-script-ps51`);
  return 0;
}

function okLine(entry, label) {
  check(entry && Number.isInteger(entry.line) && entry.line > 0, `${label}: flagged line number`);
  check(typeof entry.text === "string" && entry.text.includes("_"), `${label}: flagged command text`);
}

main().then((code) => {
  process.exitCode = typeof code === "number" ? code : 0;
}, (error) => {
  console.error("verify-station-script-ps51 FAILED:", error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
