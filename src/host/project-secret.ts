/**
 * Project Library's host-only credential codec. Keep the envelope in private
 * storage. The caller is responsible for authorization, including a fresh check
 * after the asynchronous decrypt, and for never logging tool inputs/outputs.
 *
 * CurrentUser DPAPI protects a database copied off the Windows profile. It does
 * not isolate processes running under that same Windows identity. The stable
 * scope/item binding rejects accidental swaps, not malicious same-user code.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { win32 } from "node:path";

const PREFIX = "dpapi-user-v1:";
const MAX_SECRET_BYTES = 16 * 1024;
const MAX_BLOB_BYTES = 32 * 1024;
const UNAVAILABLE = "当前环境无法使用 Windows 用户凭据保护，已拒绝明文存取。";
const DECRYPT_FAILED = "无法解密此凭据，请检查 Windows 用户、设备和条目完整性。";

function systemPowerShell(): string | null {
  if (process.platform !== "win32") return null;
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:\\/i.test(root)) return null;
  const path = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(path) ? path : null;
}

/** Platform hint only. A restricted PowerShell host may still refuse the operation. */
function projectSecretSupported(): boolean {
  return systemPowerShell() !== null;
}

function binding(scope: string, itemId: string): Buffer {
  for (const id of [scope, itemId]) {
    if (typeof id !== "string" || !id.trim() || id.length > 512 || !id.isWellFormed()) {
      throw new Error("凭据缺少有效的归属标识。");
    }
  }
  return createHash("sha256")
    .update(JSON.stringify(["superfish:project-secret:v1", scope, itemId]))
    .digest();
}

// Cold PowerShell startup can take several seconds on a busy Windows desktop.
// One short-lived process per plugin instance, never a cache of decrypted data.
// Signed little-endian frame size indicates protect (+) or unprotect (-).
// Only one operation is sent at a time. Never forward child output on failure.
const SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Security
  $reader = [IO.BinaryReader]::new([Console]::OpenStandardInput())
  $writer = [IO.BinaryWriter]::new([Console]::OpenStandardOutput())
  $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  while ($true) {
    $header = $reader.ReadInt32()
    $size = [Math]::Abs($header)
    if ($size -lt 33 -or $size -gt 32800) { exit 1 }
    $entropy = $reader.ReadBytes(32)
    $payload = $reader.ReadBytes($size - 32)
    if ($payload.Length -ne ($size - 32)) { exit 1 }
    $result = $null
    try {
      if ($header -gt 0) {
        $result = [System.Security.Cryptography.ProtectedData]::Protect($payload, $entropy, $scope)
      } else {
        $result = [System.Security.Cryptography.ProtectedData]::Unprotect($payload, $entropy, $scope)
      }
    } catch { $result = $null }
    finally { [Array]::Clear($payload, 0, $payload.Length) }
    if ($null -eq $result) {
      $writer.Write([int]0)
    } else {
      $writer.Write([int]$result.Length)
      $writer.Write([byte[]]$result)
      [Array]::Clear($result, 0, $result.Length)
    }
    $writer.Flush()
  }
} catch { exit 1 }
`;

type Job = {
  header: number;
  input: Buffer;
  deadline: number;
  resolve: (data: Buffer) => void;
  reject: (error: Error) => void;
};

function startProcess(executable: string) {
  return spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", SCRIPT], {
    cwd: win32.dirname(executable),
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot },
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
}

/**
 * Production omits every option. The spawn seam and shorter timeouts exist so the test
 * suite can exercise child exit, per-job timeout and idle exit without waiting 20–30s.
 */
export interface ProjectSecretCodecOptions {
  readonly spawnProcess?: (executable: string) => ReturnType<typeof startProcess>;
  readonly jobTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

class DpapiPipe {
  private child?: ReturnType<typeof startProcess>;
  private jobs: Job[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly options: ProjectSecretCodecOptions;

  constructor(options: ProjectSecretCodecOptions = {}) {
    this.options = options;
  }

  dispose() {
    this.closed = true;
    this.stop();
  }
  private stop() {
    clearTimeout(this.timer);
    const child = this.child;
    this.child = undefined;
    child?.kill();
    for (const job of this.jobs.splice(0)) job.reject(new Error(UNAVAILABLE));
  }

  private start(executable: string) {
    const child = (this.options.spawnProcess ?? startProcess)(executable);
    this.child = child;
    const frame = Buffer.alloc(MAX_BLOB_BYTES + 4);
    let offset = 0;
    const fail = () => {
      frame.fill(0);
      if (child === this.child) this.stop();
    };
    child.once("error", fail).once("exit", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stdout.on("data", (data: Buffer) => {
      const job = this.jobs[0];
      if (!job || this.child !== child || offset + data.length > frame.length) {
        data.fill(0);
        return fail();
      }
      offset += data.copy(frame, offset);
      data.fill(0);
      if (offset < 4) return;
      const length = frame.readUInt32LE(0);
      if (length > MAX_BLOB_BYTES || offset > length + 4) return fail();
      if (offset < length + 4) return;
      this.jobs.shift();
      if (length === 0) job.reject(new Error(job.header > 0 ? UNAVAILABLE : DECRYPT_FAILED));
      else job.resolve(Buffer.from(frame.subarray(4, offset)));
      frame.fill(0, 0, offset);
      offset = 0;
      this.send();
    });
  }

  private send() {
    clearTimeout(this.timer);
    const job = this.jobs[0];
    if (!job) {
      this.timer = setTimeout(() => this.stop(), this.options.idleTimeoutMs ?? 20_000);
      return;
    }
    const executable = systemPowerShell();
    const remaining = job.deadline - Date.now();
    if (!executable || remaining <= 0) return this.stop();
    this.timer = setTimeout(() => this.stop(), remaining);
    try {
      if (!this.child) this.start(executable);
      const header = Buffer.alloc(4);
      header.writeInt32LE(job.header);
      this.child!.stdin.write(header);
      this.child!.stdin.write(job.input);
    } catch {
      this.stop();
    }
  }

  run(protect: boolean, input: Buffer): Promise<Buffer> {
    if (this.closed || this.jobs.length >= 32 || !systemPowerShell()) throw new Error(UNAVAILABLE);
    return new Promise((resolve, reject) => {
      this.jobs.push({
        header: protect ? input.length : -input.length, input,
        deadline: Date.now() + (this.options.jobTimeoutMs ?? 30_000), resolve, reject,
      });
      if (this.jobs.length === 1) this.send();
    });
  }
}

export function createProjectSecretCodec(options: ProjectSecretCodecOptions = {}) {
  const pipe = new DpapiPipe(options);
  // Single-flight warm-up: concurrent calls share one harmless protect operation, and a
  // settled (including failed) warm-up is never remembered, so the next call can retry.
  let warming: Promise<void> | null = null;
  const warm = (): Promise<void> => {
    if (warming) return warming;
    const task = warmProjectSecret(pipe).finally(() => {
      if (warming === task) warming = null;
    });
    warming = task;
    return task;
  };
  return {
    supported: projectSecretSupported,
    seal: sealProjectSecret.bind(null, pipe),
    open: openProjectSecret.bind(null, pipe),
    warm,
    dispose: () => {
      warming = null;
      pipe.dispose();
    },
  };
}

// 32-byte fixed entropy + 1-byte dummy payload = 33 bytes, the minimum frame the helper
// script accepts in its protect branch. It carries no credential material: the op only
// forces PowerShell + Add-Type to start; the produced blob is discarded and buffers are zeroed.
const WARM_FRAME_BYTES = 33;

async function warmProjectSecret(pipe: DpapiPipe): Promise<void> {
  const input = Buffer.alloc(WARM_FRAME_BYTES);
  let output: Buffer | undefined;
  try {
    output = await pipe.run(true, input);
  } finally {
    input.fill(0);
    output?.fill(0);
  }
}

async function sealProjectSecret(pipe: DpapiPipe, scope: string, itemId: string, plaintext: string): Promise<string> {
  const entropy = binding(scope, itemId);
  if (typeof plaintext !== "string" || !plaintext.length || plaintext.length > MAX_SECRET_BYTES
      || !plaintext.isWellFormed() || Buffer.byteLength(plaintext) > MAX_SECRET_BYTES) {
    throw new Error("凭据必须是非空文本，编码后最多 16 KiB。");
  }
  const input = Buffer.alloc(entropy.length + Buffer.byteLength(plaintext));
  entropy.copy(input);
  input.write(plaintext, entropy.length);
  try {
    const envelope = await pipe.run(true, input);
    return PREFIX + envelope.toString("base64");
  } finally {
    input.fill(0);
  }
}

async function openProjectSecret(pipe: DpapiPipe, scope: string, itemId: string, envelope: string): Promise<string> {
  const entropy = binding(scope, itemId);
  if (typeof envelope !== "string" || !envelope.startsWith(PREFIX)
      || envelope.length > PREFIX.length + 4 * Math.ceil(MAX_BLOB_BYTES / 3)) {
    throw new Error(DECRYPT_FAILED);
  }
  const encoded = envelope.slice(PREFIX.length);
  const blob = Buffer.from(encoded, "base64");
  if (!blob.length || blob.length > MAX_BLOB_BYTES || blob.toString("base64") !== encoded) {
    throw new Error(DECRYPT_FAILED);
  }
  const output = await pipe.run(false, Buffer.concat([entropy, blob]));
  try {
    if (output.length > MAX_SECRET_BYTES) throw new Error(DECRYPT_FAILED);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output);
  } catch {
    throw new Error(DECRYPT_FAILED);
  } finally {
    output.fill(0);
  }
}
