/**
 * DSH 0.3.0-alpha.1 `ToolsService` presence wrapper.
 *
 * Critical invariants verified from `packages/core/tools/src/index.ts`:
 *  - `schemas()` / `definitions()` were removed in 0.3.0; use `tools.getAll(scope)` / `tools.get(name, scope)`.
 *  - NEVER detach `getAll` / `get` from `tools` (`this` binding required).
 *  - Catch `ToolRegistryUnavailableError` cleanly and surface structured state.
 */

export interface DshToolSummary {
  readonly name: string;
  readonly description?: string;
}

export interface DshToolsServiceLike {
  getAll?(scope?: unknown): ReadonlyArray<{ readonly name: string; readonly description?: string }>;
  get?(name: string, scope?: unknown): { readonly name: string; readonly description?: string } | undefined;
}

export interface ToolPresenceResult {
  readonly state: "ok" | "unavailable" | "error";
  readonly tools: readonly DshToolSummary[];
  readonly reason?: string;
}

export function listToolsSafe(
  toolsService: DshToolsServiceLike | null,
  scope?: unknown,
): ToolPresenceResult {
  if (!toolsService || typeof toolsService.getAll !== "function") {
    return { state: "unavailable", tools: [], reason: "tools_service_missing" };
  }
  try {
    // Call directly on `toolsService` to preserve `this` binding.
    const raw = scope === undefined ? toolsService.getAll() : toolsService.getAll(scope);
    const list = Array.isArray(raw)
      ? raw.map((t) => ({ name: String(t.name), description: t.description ? String(t.description) : undefined }))
      : [];
    return { state: "ok", tools: list };
  } catch (err) {
    const errName = err instanceof Error ? err.name : "";
    if (errName === "ToolRegistryUnavailableError") {
      return { state: "unavailable", tools: [], reason: "ToolRegistryUnavailableError" };
    }
    return {
      state: "error",
      tools: [],
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function hasToolSafe(
  toolsService: DshToolsServiceLike | null,
  toolName: string,
  scope?: unknown,
): { readonly state: "ok" | "unavailable" | "error"; readonly present: boolean; readonly reason?: string } {
  if (!toolsService || typeof toolsService.get !== "function") {
    return { state: "unavailable", present: false, reason: "tools_service_missing" };
  }
  try {
    const found = scope === undefined
      ? toolsService.get(toolName)
      : toolsService.get(toolName, scope);
    return { state: "ok", present: found !== undefined && found !== null };
  } catch (err) {
    const errName = err instanceof Error ? err.name : "";
    if (errName === "ToolRegistryUnavailableError") {
      return { state: "unavailable", present: false, reason: "ToolRegistryUnavailableError" };
    }
    return {
      state: "error",
      present: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
