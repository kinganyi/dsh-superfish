/**
 * Dual-Owned Agent Write-Scope Guard & Disk-Evidence Projection (`src/host/agent-scope-guard.ts`).
 *
 * Subscribes to DSH `'agent/created'` AND retroactively attaches to all live agents in `ctx.agents.list()`:
 *  1. `agent.ctx.tools.guard(exec => ...)` — enforces physical write-scope isolation
 *     using `EngineForRuntime.checkSessionWriteScope` (reads true host `exec.arguments` with
 *     fallback to legacy test fixture `exec.args`, passes `toolName` for `apply_patch` parsing,
 *     and ALWAYS invokes `checkSessionWriteScope` for write tools even when `targets.length === 0`
 *     so Wave 1B fail-closed protection holds).
 *  2. `agent.ctx.on('tools/result', (exec, result) => ...)` — projects verified file writes
 *     into `sf_session_presence.active_files_json`.
 *
 * Hard DSH 0.3.0 Dual-Ownership Rule:
 *   Every disposer registered on `agent.ctx` is tracked in a plugin-owned `Map<string, () => void>`
 *   so BOTH `'agent/disposed'` AND plugin teardown (`ctx.effect`) clean up 100% of guards/listeners
 *   with zero leaked references!
 */
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { extractHostSessionId } from "../app/host-session-identity.ts";
import type { EngineForRuntime } from "../domain/engine.ts";
import {
  extractTargetPathsFromArgs,
  isShellToolName,
  isWriteToolName,
} from "../domain/presence-scope.ts";
import { safeService, type HostContextLike } from "./host-ctx.ts";

interface AgentRefLike {
  readonly id?: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly session?: {
    readonly id?: string;
    readonly cwd?: string;
    readonly header?: { readonly cwd?: string };
  };
}

interface ToolExecutionLike {
  readonly name?: string;
  readonly arguments?: unknown;
  readonly args?: unknown;
  readonly agent?: AgentRefLike;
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

interface AgentLike extends AgentRefLike {
  readonly ctx?: AgentCtxLike;
}

interface AgentsListLike {
  list?(): readonly AgentLike[];
  values?(): Iterable<AgentLike>;
}

function resolveSessionId(execAgent: AgentRefLike | undefined, fallbackAgent: AgentRefLike | undefined): string {
  return extractHostSessionId(execAgent) ?? extractHostSessionId(fallbackAgent) ?? "";
}

function extractRawArgs(exec: ToolExecutionLike): unknown {
  return exec.arguments !== undefined ? exec.arguments : exec.args;
}

function extractCwd(execAgent: AgentRefLike | undefined, fallbackAgent: AgentRefLike | undefined): string | null {
  for (const candidate of [
    execAgent?.cwd,
    execAgent?.session?.cwd,
    execAgent?.session?.header?.cwd,
    fallbackAgent?.cwd,
    fallbackAgent?.session?.cwd,
    fallbackAgent?.session?.header?.cwd,
  ]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return null;
}

/**
 * Resolves an existing path (or the nearest existing ancestor of a not-yet-created target) through
 * `realpathSync.native`, collapsing symlinks / junctions / 8.3 short names before write-scope
 * comparison. Relative paths are anchored at the host-injected session cwd.
 */
export function resolveScopePathWithRealpath(rawPath: string, cwd: string | null): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return rawPath;
  const raw = rawPath.trim();
  if (raw.includes("\0")) return raw;
  let absolute = raw;
  if (!isAbsolute(raw) && !/^[A-Za-z]:[\\/]/.test(raw) && !raw.startsWith("\\\\")) {
    if (!cwd) return raw;
    absolute = resolvePath(cwd, raw);
  }
  try {
    absolute = resolvePath(absolute);
  } catch {
    return raw;
  }
  let current = absolute;
  const tail: string[] = [];
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = typeof realpathSync.native === "function" ? realpathSync.native(current) : realpathSync(current);
      return tail.length > 0 ? join(real, ...tail) : real;
    } catch {
      const parent = dirname(current);
      if (!parent || parent === current) break;
      tail.unshift(basename(current));
      current = parent;
    }
  }
  return absolute;
}

export function installAgentScopeGuards(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForRuntime;
}): () => void {
  const perAgentDisposers = new Map<string, () => void>();
  let fallbackCounter = 0;

  const disposeAgentKey = (key: string): void => {
    const undo = perAgentDisposers.get(key);
    if (!undo) return;
    perAgentDisposers.delete(key);
    try {
      undo();
    } catch {
      /* ignore */
    }
  };

  const attachAgent = (agent: AgentLike | undefined): void => {
    if (!agent || !agent.ctx) return;

    const agentKey = extractHostSessionId(agent) ?? `agent_${++fallbackCounter}`;
    disposeAgentKey(agentKey);

    const localCleanups: Array<() => void> = [];

    // 1. Physical write-scope enforcement via `agent.ctx.tools.guard()`
    if (agent.ctx.tools && typeof agent.ctx.tools.guard === "function") {
      const undoGuard = agent.ctx.tools.guard((exec: ToolExecutionLike) => {
        const toolName = typeof exec.name === "string" ? exec.name : "";
        const sid = resolveSessionId(exec.agent, agent);
        if (!sid) return undefined;
        const rawArgs = extractRawArgs(exec);
        const cwd = extractCwd(exec.agent, agent);
        // Shell / terminal tools can write arbitrary paths without exposing a path argument:
        // when the session has locked a restricted write scope they are denied fail-closed.
        if (isShellToolName(toolName)) {
          const shellCheck = deps.engine.checkSessionWriteScope(sid, [], { cwd });
          if (!shellCheck.allowed) {
            return {
              reason:
                shellCheck.reason
                ?? `SuperFish 写域守卫：已锁定写域 [${toolName}] 的会话禁止调用 Shell/终端/代码执行工具`,
            };
          }
          return undefined;
        }
        if (!isWriteToolName(toolName)) return undefined;
        const targets = extractTargetPathsFromArgs(rawArgs, toolName);
        // Always delegate to checkSessionWriteScope (even when targets.length === 0) so
        // fail-closed blocks unparseable / pathless write tool calls when scopes are locked.
        const check = deps.engine.checkSessionWriteScope(sid, targets, {
          cwd,
          resolvePath: resolveScopePathWithRealpath,
        });
        if (!check.allowed) {
          return {
            reason:
              check.reason
              ?? `SuperFish 写域守卫拦截了越界写入: ${targets.length > 0 ? targets.join(", ") : toolName}`,
          };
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
        const sid = resolveSessionId(ex.agent, agent);
        if (!sid) return;
        const rawArgs = extractRawArgs(ex);
        const targets = extractTargetPathsFromArgs(rawArgs, toolName);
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
        try {
          fn();
        } catch {
          /* ignore */
        }
      }
      localCleanups.length = 0;
    });
  };

  // Retroactively attach to any already-live Agents present before plugin startup
  const agentsSvc = safeService<AgentsListLike>(deps.ctx, "agents");
  if (agentsSvc) {
    try {
      const existingAgents: Iterable<AgentLike> =
        typeof agentsSvc.list === "function"
          ? agentsSvc.list()
          : typeof agentsSvc.values === "function"
            ? agentsSvc.values()
            : [];
      for (const ag of existingAgents) {
        attachAgent(ag);
      }
    } catch {
      /* ignore enumeration errors on startup */
    }
  }

  let offCreated: (() => void) | null = null;
  let offDisposed: (() => void) | null = null;

  if (typeof deps.ctx.on === "function") {
    offCreated = deps.ctx.on("agent/created", (payload: unknown) => {
      const agent = (
        payload && typeof payload === "object" && "agent" in payload
          ? (payload as { agent?: AgentLike }).agent
          : payload
      ) as AgentLike | undefined;
      attachAgent(agent);
    });

    offDisposed = deps.ctx.on("agent/disposed", (payload: unknown) => {
      const agent = (
        payload && typeof payload === "object" && "agent" in payload
          ? (payload as { agent?: AgentLike }).agent
          : payload
      ) as AgentLike | undefined;
      if (!agent) return;
      const key = extractHostSessionId(agent);
      if (key) disposeAgentKey(key);
    });
  }

  // Plugin-owned master disposer (enforces Dual Ownership!)
  return () => {
    if (offCreated) {
      try {
        offCreated();
      } catch {
        /* ignore */
      }
      offCreated = null;
    }
    if (offDisposed) {
      try {
        offDisposed();
      } catch {
        /* ignore */
      }
      offDisposed = null;
    }
    for (const key of [...perAgentDisposers.keys()]) {
      disposeAgentKey(key);
    }
  };
}
