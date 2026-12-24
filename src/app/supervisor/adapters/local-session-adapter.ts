import { randomUUID } from "node:crypto";
import type { AdapterProbe, AdapterStartContext, AdapterStopResult, RuntimeAdapter } from "../runtime-adapter";
import type { AdapterHandle, RuntimeUnitSpec } from "../types";

export interface SessionBridge {
  spawn(spec: RuntimeUnitSpec): Promise<{ sessionUid: string }>;
  status(sessionUid: string): Promise<{ state: string; alive: boolean }>;
  prompt(sessionUid: string, text: string): Promise<void>;
  close(sessionUid: string): Promise<void>;
}

export class LocalSessionAdapter implements RuntimeAdapter {
  readonly kind = "local_session" as const;
  constructor(private readonly sessionBridge: SessionBridge) {}

  async start(spec: RuntimeUnitSpec, ctx: AdapterStartContext): Promise<AdapterHandle> {
    if (spec.kind !== this.kind) throw new Error("INVALID_KIND");
    const startedAt = new Date(ctx.now()).toISOString();
    try {
      const { sessionUid } = await this.sessionBridge.spawn(spec);
      if (!sessionUid?.trim()) throw new Error("MISSING_SESSION");
      return { unitId: spec.unitId, handleId: randomUUID(), sessionUid, startedAt };
    } catch { throw new Error("SESSION_START_FAILED"); }
  }

  async probe(handle: AdapterHandle): Promise<AdapterProbe> {
    if (!handle.sessionUid) return { alive: false, state: "unreachable" };
    try {
      const { alive, state } = await this.sessionBridge.status(handle.sessionUid);
      if (typeof alive !== "boolean" || state === "unreachable" || state === "lost") return { alive: false, state: "unreachable" };
      if (state === "error" || state === "failed") return { alive: false, state: "error" };
      if (!alive || state === "closed" || state === "exited") return { alive: false, state: "exited" };
      if (state === "opening" || state === "starting") return { alive, state: "starting" };
      return { alive, state: state === "idle" ? "idle" : "running" };
    } catch { return { alive: false, state: "unreachable" }; }
  }

  async send(handle: AdapterHandle, message: string): Promise<void> {
    if (!handle.sessionUid) throw new Error("MISSING_SESSION");
    try { await this.sessionBridge.prompt(handle.sessionUid, message); }
    catch { throw new Error("SESSION_SEND_FAILED"); }
  }

  async stop(handle: AdapterHandle, _opts: { graceMs: number }): Promise<AdapterStopResult> {
    if (!handle.sessionUid) return { stopped: false, forced: false };
    try {
      await this.sessionBridge.close(handle.sessionUid);
      return { stopped: true, forced: false };
    } catch { return { stopped: false, forced: false }; }
  }
}
