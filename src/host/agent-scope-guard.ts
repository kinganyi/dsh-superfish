/**
 * Dual-Owned Agent Write-Scope Guard & Disk-Evidence Projection (`src/host/agent-scope-guard.ts`).
 *
 * Subscribes to DSH `'agent/created'` and registers on `agent.ctx`:
 *  1. `agent.ctx.tools.guard(exec => ...)` — enforces physical write-scope isolation
 *     using `EngineForRuntime.checkSessionWriteScope`.
 *  2. `agent.ctx.on('tools/result', (exec, result) => ...)` — projects verified file writes
 *     into `sf_session_presence.active_files_json`.
 *
 * Hard DSH 0.3.0 Dual-Ownership Rule:
 *   Every disposer registered on `agent.ctx` is tracked in a plugin-owned `Map<string, () => void>`
 *   so BOTH `'agent/disposed'` AND plugin teardown (`ctx.effect`) clean up 100% of guards/listeners
 *   with zero leaked references!
 */
import type { EngineForRuntime } from "../domain/engine.ts";
import {
  extractTargetPathsFromArgs,
  isWriteToolName,
} from "../domain/presence-scope.ts";
import type { HostContextLike } from "./host-ctx.ts";

interface ToolExecutionLike {
  readonly name?: string;
  readonly args?: unknown;
  readonly agent?: { readonly sessionId?: string; readonly id?: string };
}

interface ToolResultLike {
  readonly isError?: boolean;
}

interface AgentCtxLike {
  tools?: {
    guard?(fn: (exec: ToolExecutionLike) => string | { readonly reason: string } | undefined): () => void;
  };
  on?(event: string, listener: (...args: unknown[]) => unknown): () => void;
}

interface AgentLike {
  readonly id?: string;
  readonly sessionId?: string;
  readonly ctx?: AgentCtxLike;
}

export function installAgentScopeGuards(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForRuntime;
}): () => void {
  if (typeof deps.ctx.on !== "function") return () => {};

  const perAgentDisposers = new Map<string, () => void>();
  let fallbackCounter = 0;

  const disposeAgentKey = (key: string): void => {
    const undo = perAgentDisposers.get(key);
    if (!undo) return;
    perAgentDisposers.delete(key);
    try { undo(); } catch { /* ignore */ }
  };

  const offCreated = deps.ctx.on("agent/created", (payload: unknown) => {
    const agent = (
      payload && typeof payload === "object" && "agent" in payload
        ? (payload as { agent?: AgentLike }).agent
        : payload
    ) as AgentLike | undefined;
    if (!agent || !agent.ctx) return;

    const agentKey = agent.id ?? agent.sessionId ?? `agent_${++fallbackCounter}`;
    disposeAgentKey(agentKey);

    const localCleanups: Array<() => void> = [];
    const sessionId = agent.sessionId ?? agent.id ?? "";

    // 1. Physical write-scope enforcement via `agent.ctx.tools.guard()`
    if (agent.ctx.tools && typeof agent.ctx.tools.guard === "function") {
      const undoGuard = agent.ctx.tools.guard((exec: ToolExecutionLike) => {
        const toolName = typeof exec.name === "string" ? exec.name : "";
        if (!isWriteToolName(toolName)) return undefined;
        const sid = exec.agent?.sessionId ?? sessionId;
        if (!sid) return undefined;
        const targets = extractTargetPathsFromArgs(exec.args);
        if (targets.length === 0) return undefined;
        const check = deps.engine.checkSessionWriteScope(sid, targets);
        if (!check.allowed) {
          return { reason: check.reason ?? `SuperFish 写域守卫拦截了越界写入: ${targets.join(", ")}` };
        }
        return undefined;
      });
      if (typeof undoGuard === "function") localCleanups.push(undoGuard);
    }

    // 2. Disk-evidence projection via `agent.ctx.on('tools/result')`
    if (typeof agent.ctx.on === "function") {
      const undoResult = agent.ctx.on("tools/result", (exec: unknown, result: unknown) => {
        const ex = (exec && typeof exec === "object" ? exec : {}) as ToolExecutionLike;
        const res = (result && typeof result === "object" ? result : {}) as ToolResultLike;
        const toolName = typeof ex.name === "string" ? ex.name : "";
        if (!isWriteToolName(toolName)) return;
        const sid = ex.agent?.sessionId ?? sessionId;
        if (!sid) return;
        const targets = extractTargetPathsFromArgs(ex.args);
        if (targets.length === 0) return;
        deps.engine.recordDiskEvidence({
          hostSessionId: sid,
          toolName,
          paths: targets,
          isError: Boolean(res.isError),
        });
      });
      if (typeof undoResult === "function") localCleanups.push(undoResult);
    }

    perAgentDisposers.set(agentKey, () => {
      for (const fn of localCleanups) {
        try { fn(); } catch { /* ignore */ }
      }
      localCleanups.length = 0;
    });
  });

  const offDisposed = deps.ctx.on("agent/disposed", (payload: unknown) => {
    const agent = (
      payload && typeof payload === "object" && "agent" in payload
        ? (payload as { agent?: AgentLike }).agent
        : payload
    ) as AgentLike | undefined;
    if (!agent) return;
    const key = agent.id ?? agent.sessionId;
    if (key) disposeAgentKey(key);
  });

  // Plugin-owned master disposer (enforces Dual Ownership!)
  return () => {
    try { offCreated(); } catch { /* ignore */ }
    try { offDisposed(); } catch { /* ignore */ }
    for (const key of [...perAgentDisposers.keys()]) {
      disposeAgentKey(key);
    }
  };
}
