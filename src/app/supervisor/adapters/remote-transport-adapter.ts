import type { AdapterProbe, AdapterStartContext, AdapterStopResult, RuntimeAdapter } from "../runtime-adapter";
import type { AdapterHandle, RuntimeUnitSpec } from "../types";

export interface RuntimeTransport {
  request(endpoint: string, action: string, payload: unknown, timeoutMs: number): Promise<unknown>;
}

/** The endpoint is a stable routing identifier, not a URL containing credentials. */
export function validEndpoint(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\s@?#\0]/.test(value);
}

export class RemoteTransportAdapter implements RuntimeAdapter {
  readonly kind = "remote_transport" as const;
  constructor(private readonly transport: RuntimeTransport) {}

  private async request(endpoint: unknown, action: string, payload: unknown, timeoutMs: unknown): Promise<Record<string, unknown>> {
    if (!validEndpoint(endpoint)) throw new Error("INVALID_ENDPOINT");
    if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new Error("INVALID_TIMEOUT");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        this.transport.request(endpoint, action, payload, timeoutMs),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("TIMEOUT")), timeoutMs); }),
      ]);
      if (!response || typeof response !== "object" || Array.isArray(response)) throw new Error("INVALID_RESPONSE");
      const result = response as Record<string, unknown>;
      if (result.ok === false) throw new Error("REQUEST_FAILED");
      return result;
    } catch { throw new Error("TRANSPORT_UNAVAILABLE"); }
    finally { clearTimeout(timer); }
  }

  async start(spec: RuntimeUnitSpec, ctx: AdapterStartContext): Promise<AdapterHandle> {
    if (spec.kind !== this.kind) throw new Error("INVALID_KIND");
    const endpoint = spec.labels?.endpoint;
    const timeoutMs = spec.timeoutMs ?? 15_000;
    const startedAt = new Date(ctx.now()).toISOString();
    const result = await this.request(endpoint, "start", { ...spec }, timeoutMs);
    if (typeof result.handleId !== "string" || !result.handleId.trim()) throw new Error("MISSING_REMOTE_HANDLE");
    return { handleId: result.handleId, unitId: spec.unitId, startedAt, meta: { endpoint, timeoutMs } };
  }

  async probe(handle: AdapterHandle): Promise<AdapterProbe> {
    try {
      const { state, alive, exitCode } = await this.request(handle.meta?.endpoint, "status", { handleId: handle.handleId }, handle.meta?.timeoutMs);
      if (state === "exited" || state === "error") {
        return { state, alive: false, exitCode: typeof exitCode === "number" && Number.isInteger(exitCode) ? exitCode : undefined };
      }
      if (alive === true && (state === "running" || state === "idle" || state === "starting")) return { alive, state };
    } catch { /* Loss of contact is not proof of exit. */ }
    return { alive: false, state: "unreachable" };
  }

  async stop(handle: AdapterHandle, { graceMs }: { graceMs: number }): Promise<AdapterStopResult> {
    try {
      const { stopped, forced } = await this.request(handle.meta?.endpoint, "stop", { handleId: handle.handleId, graceMs }, handle.meta?.timeoutMs);
      return { stopped: stopped === true, forced: forced === true };
    } catch { return { stopped: false, forced: false }; }
  }
}
