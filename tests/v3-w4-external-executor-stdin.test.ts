import { test, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExternalExecutorRunner } from "../src/host/external-executor-runner.ts";

/**
 * Regression test for ExternalExecutorRunner child stdin handling:
 * Many CLIs (notably `codex exec`) block reading piped stdin until EOF even when a prompt
 * argument is supplied. The runner must not leave the child's stdin pipe open.
 */
test("ExternalExecutorRunner closes child stdin so stdin-EOF-dependent CLIs do not hang until timeout", async () => {
  // Copy node binary into a whitespace-free temp dir (validateExecutorCommand rejects spaces in command path).
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-stdin-test-"));
  const nodeExe = path.join(tmpDir, "node-probe.exe");
  fs.copyFileSync(process.execPath, nodeExe);
  try {
    // Child script writes STDIN_EOF_OK and exits ONLY after receiving stdin 'end'.
    // If stdin is left open as an unread pipe, this child hangs forever and is killed by runner timeout.
    const childScript = "process.stdin.on('end', () => { process.stdout.write('STDIN_EOF_OK'); process.exit(0); }); process.stdin.resume();";

    const exec = {
      executorId: "exec-stdin-eof-test",
      name: "stdin EOF probe",
      kind: "cli_codex" as const,
      command: nodeExe,
    args: ["-e", childScript],
      cwdPolicy: "readonly" as const,
      enabled: true,
      capabilityTier: "local" as const,
    };

    const engineStub: Record<string, unknown> = {
      getExecutor: (id: string) => (id === exec.executorId ? { ok: true, data: exec } : { ok: false, code: "NOT_FOUND", message: "not found" }),
      evaluatePolicy: () => ({ ok: true, data: { allowed: true, requiresHumanGate: false, reason: "test allow" } }),
      listProjects: () => ({ ok: true, data: [] }),
    };

    const runner = new ExternalExecutorRunner(engineStub as never);
    const started = Date.now();
    const res = await runner.dispatch({
      executorId: exec.executorId,
      actorKind: "human",
      actorId: "owner-test",
      verifiedHumanOwner: true,
      dryRun: false,
      timeoutMs: 4000,
      extraArgs: [],
    });
    const elapsed = Date.now() - started;

    expect(res.ok, `dispatch must succeed, got code=${res.code} message=${res.message}`).toBe(true);
    expect(res.code).toBe("EXECUTED");
    expect(res.stdout).toContain("STDIN_EOF_OK");
    expect(elapsed).toBeLessThan(3800);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}, 20000);
