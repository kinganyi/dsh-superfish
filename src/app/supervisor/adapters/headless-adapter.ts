import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AdapterProbe, AdapterStartContext, AdapterStopResult, RuntimeAdapter } from "../runtime-adapter";
import type { AdapterHandle, RuntimeUnitSpec } from "../types";

export interface ChildProcessLike {
  readonly pid?: number;
  readonly exitCode?: number | null;
  on(event: "exit", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: "SIGTERM" | "SIGKILL"): boolean;
}

export type SpawnFn = (command: string, args: string[], options: {
  shell: false;
  cwd?: string;
  env: Record<string, string>;
  windowsHide: true;
  stdio: "ignore";
}) => ChildProcessLike;

interface Tracked {
  handle: AdapterHandle;
  child: ChildProcessLike;
  exited?: AdapterProbe;
  stopping?: Promise<AdapterStopResult>;
  signalled: boolean;
  forced: boolean;
  wake?: () => void;
}

const spawnChild: SpawnFn = (cmd, args, options) => spawn(cmd, args, options);

/** Child ownership is the object obtained at spawn, never a persisted pid. */
export abstract class ProcessAdapter implements RuntimeAdapter {
  abstract readonly kind: "headless" | "external_cli";
  private readonly observed = new Set<string>();
  private readonly active = new Map<string, Tracked>();
  private readonly finished = new Map<string, { unitId: string; probe: AdapterProbe; forced: boolean }>();

  constructor(
    private readonly spawnFn: SpawnFn = spawnChild,
    private readonly now?: () => number,
    private readonly validateCwd?: (cwd: string) => boolean,
  ) {}

  async start(spec: RuntimeUnitSpec, ctx: AdapterStartContext): Promise<AdapterHandle> {
    if (spec.kind !== this.kind || !spec.command?.trim() || spec.command.includes("\0")) throw new Error("INVALID_COMMAND");
    const args = spec.args ?? [];
    if (!Array.isArray(args) || Array.from(args).some(a => typeof a !== "string" || a.includes("\0"))) throw new Error("INVALID_ARGS");
    const cwd = spec.cwd;
    if ((this.validateCwd && (!cwd || !this.validateCwd(cwd))) || (ctx.validateCwd && (!cwd || !ctx.validateCwd(cwd)))) {
      throw new Error("CWD_NOT_ALLOWED");
    }
    const env: Record<string, string> = Object.create(null);
    for (const [key, value] of Object.entries(spec.envAllowlist ?? {})) {
      if (!key || /[=\0]/.test(key) || typeof value !== "string" || value.includes("\0")) throw new Error("INVALID_ENV");
      env[key] = value;
    }
    const handle: AdapterHandle = { handleId: randomUUID(), unitId: spec.unitId, startedAt: new Date((this.now ?? ctx.now)()).toISOString() };
    let child: ChildProcessLike;
    try {
      child = this.spawnFn(spec.command, [...args], { shell: false, cwd, env, windowsHide: true, stdio: "ignore" });
    } catch {
      throw new Error("SPAWN_FAILED");
    }
    if (child.pid != null) handle.pid = child.pid;
    const entry: Tracked = { handle, child, signalled: false, forced: false };
    this.active.set(handle.handleId, entry);
    const finish = (probe: AdapterProbe): void => {
      if (entry.exited) return;
      entry.exited = probe;
      this.active.delete(handle.handleId);
      this.finished.set(handle.handleId, { unitId: handle.unitId, probe, forced: entry.forced });
      if (entry.signalled) this.remember(handle.handleId);
      entry.wake?.();
    };
    child.on("exit", code => finish({ alive: false, state: "exited", exitCode: code ?? undefined }));
    child.on("error", () => {
      // Unsuccessful kill requests also report 'error'; a failed signal is not proof of exit.
      if (!entry.signalled || child.pid == null) finish({ alive: false, state: "error" });
    });
    if (child.exitCode != null) finish({ alive: false, state: "exited", exitCode: child.exitCode });
    return { ...handle };
  }

  async probe(handle: AdapterHandle): Promise<AdapterProbe> {
    const entry = this.active.get(handle.handleId);
    if (entry?.handle.unitId === handle.unitId) return { alive: true, state: "running" };
    const last = this.finished.get(handle.handleId);
    if (last?.unitId !== handle.unitId) return { alive: false, state: "unreachable" };
    // Keep this exit available for an immediately following stop during drain.
    this.remember(handle.handleId);
    return { ...last.probe };
  }

  private remember(id: string): void {
    this.observed.add(id);
    if (this.observed.size > 512) {
      const oldest = this.observed.keys().next().value!;
      this.observed.delete(oldest);
      this.finished.delete(oldest);
    }
  }

  async stop(handle: AdapterHandle, { graceMs }: { graceMs: number }): Promise<AdapterStopResult> {
    const entry = this.active.get(handle.handleId);
    if (!entry || entry.handle.unitId !== handle.unitId) {
      const last = this.finished.get(handle.handleId);
      return last?.unitId === handle.unitId ? { stopped: true, forced: last.forced } : { stopped: false, forced: false };
    }
    if (entry.stopping) return entry.stopping;
    if (!Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > 2_147_483_647) return { stopped: false, forced: false };
    entry.stopping = this.terminate(entry, graceMs);
    try { return await entry.stopping; } finally { entry.stopping = undefined; }
  }

  private async terminate(entry: Tracked, graceMs: number): Promise<AdapterStopResult> {
    const ended = () => !!entry.exited || entry.child.exitCode != null;
    if (!ended() && !entry.signalled) {
      entry.signalled = true;
      try { entry.child.kill(); } catch { /* still allow escalation */ }
    }
    if (!ended() && !entry.forced && graceMs > 0) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, graceMs);
        entry.wake = () => { clearTimeout(timer); resolve(); };
      });
      entry.wake = undefined;
    }
    if (!ended() && !entry.forced) {
      entry.forced = true;
      try { entry.forced = entry.child.kill("SIGKILL"); } catch { entry.forced = false; }
    }
    // A delivered signal is not an exit. Unconfirmed stops stay pending until the next tick.
    return { stopped: ended(), forced: entry.forced };
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.active.values()].map(entry => this.stop(entry.handle, { graceMs: 0 })));
    this.finished.clear();
  }
}

export class HeadlessAdapter extends ProcessAdapter {
  readonly kind = "headless" as const;
}
