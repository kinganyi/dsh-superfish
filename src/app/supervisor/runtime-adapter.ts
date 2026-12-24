import type { AdapterHandle, RuntimeAdapterKind, RuntimeUnitSpec } from "./types";

export interface AdapterStartContext {
  now: () => number;
  emit: (kind: string, detail?: Record<string, unknown>) => void;
  /** Optional local policy; applies even when the injected adapter has its own policy. */
  validateCwd?: (cwd: string) => boolean;
}

export interface AdapterProbe {
  alive: boolean;
  state: "starting" | "running" | "idle" | "exited" | "error" | "unreachable";
  exitCode?: number;
  detail?: string;
}

export interface AdapterStopResult {
  stopped: boolean;
  forced: boolean;
}

export interface RuntimeAdapter {
  readonly kind: RuntimeAdapterKind;
  start(spec: RuntimeUnitSpec, ctx: AdapterStartContext): Promise<AdapterHandle>;
  probe(handle: AdapterHandle): Promise<AdapterProbe>;
  send?(handle: AdapterHandle, message: string): Promise<void>;
  stop(handle: AdapterHandle, opts: { graceMs: number }): Promise<AdapterStopResult>;
  dispose?(): Promise<void>;
}