/**
 * Shared DSH 0.3.0-alpha.1 Native Tool Primitives (`src/host/tool-primitives.ts`).
 *
 * Zero-business-dependency foundation for all SuperFish native tools (strictly acyclic DAG):
 *  - DSH 0.3.0 tool definition & JSON schema subset types (`DshToolDefinitionLike`, etc.)
 *  - Shared `OBJECT_OUTPUT_SCHEMA`, `renderJsonText`, `DEFAULT_TOOL_OUTPUT`
 *  - Lossless JSON normalization (`toLosslessJsonObject`) & standard error payload (`toolErrorResponse`)
 *  - Authoritative anti-spoofing actor resolution (`resolveTrustedToolActor`)
 *  - Uniform Cordis `ctx.tools.register` installer (`registerToolDefinitions`)
 */
import { extractHostSessionId } from "../app/host-session-identity.ts";
import type { EngineForTools } from "../domain/engine.ts";
import { safeService, type HostContextLike } from "./host-ctx.ts";

export interface DshTextContentBlock {
  readonly type: "text";
  readonly text: string;
}

export interface DshJsonSchemaNode {
  readonly type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  readonly properties?: Readonly<Record<string, DshJsonSchemaNode>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: DshJsonSchemaNode;
  readonly enum?: ReadonlyArray<string | number | boolean | null>;
  readonly const?: string | number | boolean | null;
  readonly description?: string;
}

export interface DshToolDefinitionLike {
  readonly name: string;
  readonly description: string;
  readonly parameters: DshJsonSchemaNode & { readonly type: "object" };
  readonly output: {
    readonly schema: DshJsonSchemaNode & { readonly type: "object" };
    readonly render: (args: unknown, value: unknown) => DshTextContentBlock[];
  };
  readonly execute: (
    args: Record<string, unknown>,
    exec?: DshToolExecContextLike,
  ) => Promise<Record<string, unknown>>;
}

export interface DshToolExecContextLike {
  readonly callId?: string;
  readonly origin?: string;
  readonly delegationDepth?: number;
  readonly agent?: {
    readonly id?: string;
    readonly origin?: string;
    readonly delegationDepth?: number;
    readonly cwd?: string;
    readonly session?: {
      readonly id?: string;
      readonly origin?: string;
      readonly delegationDepth?: number;
      readonly cwd?: string;
      readonly header?: {
        readonly origin?: string;
        readonly delegationDepth?: number;
        readonly cwd?: string;
      };
    };
  };
}

export type TrustedToolActorResult =
  | {
      readonly ok: true;
      readonly actorId: string;
      readonly sessionUid: string | null;
      readonly hostSessionId: string | null;
      readonly delegationRef: string;
    }
  | {
      readonly ok: false;
      readonly error: "ACTOR_SPOOFING_DENIED";
      readonly message: string;
    };

export const HUMAN_SPOOF_RE = /^human(?::|$)/i;

export const OBJECT_OUTPUT_SCHEMA: DshJsonSchemaNode & { readonly type: "object" } = {
  type: "object",
};

export function renderJsonText(_args: unknown, value: unknown): DshTextContentBlock[] {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

export const DEFAULT_TOOL_OUTPUT = {
  schema: OBJECT_OUTPUT_SCHEMA,
  render: renderJsonText,
} as const;

/**
 * Strips `undefined` values, normalizes `-0` / non-finite numbers, and guarantees
 * a plain lossless-JSON object accepted by DSH's `validateJsonSchemaValue` & `isJsonValue`.
 */
export function toLosslessJsonObject(data: unknown): Record<string, unknown> {
  if (data === null || data === undefined || typeof data !== "object" || Array.isArray(data)) {
    return { result: data === undefined ? null : data };
  }
  const serialized = JSON.stringify(data, (_key, val: unknown) => {
    if (typeof val === "number") {
      if (!Number.isFinite(val)) return null;
      if (Object.is(val, -0)) return 0;
    }
    return val;
  });
  if (!serialized) return {};
  const parsed = JSON.parse(serialized) as unknown;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return { result: parsed };
}

export function toolErrorResponse(
  toolName: string,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return toLosslessJsonObject({
    ok: false,
    error: code,
    message,
    recordedBy: `tool:${toolName}`,
    ...(extra ?? {}),
  });
}

/**
 * Resolves the authoritative tool caller identity from host-injected `exec.agent`
 * and rejects any mismatch against caller-supplied `claimedBotId` (recording an immutable deny audit).
 */
export function resolveTrustedToolActor(
  engine: EngineForTools,
  exec: DshToolExecContextLike | undefined,
  claimedBotId: unknown,
  toolName: string,
  options?: {
    readonly sensitive?: boolean;
    readonly defaultFallback?: string;
  },
): TrustedToolActorResult {
  const claimed = typeof claimedBotId === "string" ? claimedBotId.trim() : "";
  const callId = typeof exec?.callId === "string" ? exec.callId.trim() : "";
  const hostSessionId = extractHostSessionId(exec?.agent) ?? "";

  if (claimed && HUMAN_SPOOF_RE.test(claimed)) {
    engine.recordToolSpoofAudit({
      toolName,
      hostSessionId: hostSessionId || null,
      claimedBotId: claimed,
      delegationRef: callId || hostSessionId || "unverified-local-call",
      reason: `工具 ${toolName} 禁止调用方声明或冒充人类身份（claimed=${claimed}）`,
    });
    return {
      ok: false,
      error: "ACTOR_SPOOFING_DENIED",
      message: "调用方声明的 BOT 身份与当前宿主会话归属不一致，禁止冒充他人权限",
    };
  }

  if (exec !== undefined && !hostSessionId) {
    if (options?.sensitive) {
      engine.recordToolSpoofAudit({
        toolName,
        claimedBotId: claimed || null,
        delegationRef: callId || null,
        reason: `敏感工具 ${toolName} 收到宿主 exec 上下文但缺失有效 agent.id，按默认拒绝拦截`,
      });
      return {
        ok: false,
        error: "ACTOR_SPOOFING_DENIED",
        message: "宿主调用上下文缺失有效会话归属，禁止执行敏感权限操作",
      };
    }
    return {
      ok: true,
      actorId: claimed || options?.defaultFallback || "bot",
      sessionUid: null,
      hostSessionId: null,
      delegationRef: callId || "unverified-local-call",
    };
  }

  if (hostSessionId) {
    const sessRes = engine.getSessionByHostId("dsh", hostSessionId);
    const boundBotId = sessRes.ok && sessRes.data?.botId ? sessRes.data.botId.trim() : "";
    const sessionUid = sessRes.ok && sessRes.data?.sessionUid ? sessRes.data.sessionUid : null;
    const authoritativeActorId = boundBotId || `session:${hostSessionId}`;
    const delegationRef = callId || hostSessionId;

    if (claimed && claimed !== authoritativeActorId) {
      engine.recordToolSpoofAudit({
        toolName,
        hostSessionId,
        actualBotId: authoritativeActorId,
        claimedBotId: claimed,
        delegationRef,
        reason: `宿主会话 ${hostSessionId} 真实归属为 ${authoritativeActorId}，拒绝冒充 claimedBotId=${claimed}`,
      });
      return {
        ok: false,
        error: "ACTOR_SPOOFING_DENIED",
        message: "调用方声明的 BOT 身份与当前宿主会话归属不一致，禁止冒充他人权限",
      };
    }

    return {
      ok: true,
      actorId: authoritativeActorId,
      sessionUid,
      hostSessionId,
      delegationRef,
    };
  }

  // Offline / local call without host `exec` context: preserve explicit claimedBotId for local tests
  // while tagging `delegationRef: "unverified-local-call"` (human spoofing already blocked above).
  return {
    ok: true,
    actorId: claimed || options?.defaultFallback || "bot",
    sessionUid: null,
    hostSessionId: null,
    delegationRef: "unverified-local-call",
  };
}

interface ToolsRegisterLike {
  register?(tool: DshToolDefinitionLike): () => void;
}

export type SteeringToolsDisposer = (() => void) & {
  readonly registrationErrors: readonly string[];
};

export function registerToolDefinitions(
  ctx: HostContextLike,
  definitions: readonly DshToolDefinitionLike[],
): SteeringToolsDisposer {
  const registrationErrors: string[] = [];
  const tools = safeService<ToolsRegisterLike>(ctx, "tools");
  const disposers: Array<() => void> = [];

  if (!tools || typeof tools.register !== "function") {
    const noop = (() => {}) as SteeringToolsDisposer;
    Object.defineProperty(noop, "registrationErrors", {
      value: registrationErrors,
      enumerable: true,
    });
    return noop;
  }

  for (const def of definitions) {
    try {
      const off = tools.register(def);
      if (typeof off === "function") disposers.push(off);
    } catch (err) {
      const msg = `[dsh-superfish] failed to register tool "${def.name}": ${err instanceof Error ? err.message : String(err)}`;
      registrationErrors.push(msg);
      if (typeof ctx.logger?.warn === "function") {
        ctx.logger.warn(msg);
      } else {
        console.warn(msg);
      }
    }
  }

  const dispose = (() => {
    for (const off of disposers.reverse()) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
  }) as SteeringToolsDisposer;

  Object.defineProperty(dispose, "registrationErrors", {
    value: registrationErrors,
    enumerable: true,
  });
  return dispose;
}
