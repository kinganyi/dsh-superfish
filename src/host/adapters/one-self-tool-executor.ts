/**
 * One Self home chat inline tool executor (`src/host/adapters/one-self-tool-executor.ts`).
 *
 * Executes ONE already-approved `ToolRequest` directly through the host `tools.execute`
 * batch API using the exact `request.args` JSON that was locked into the grant card digest.
 * No temporary Agent is created, no LLM call rephrases arguments, no `approval/policy`
 * override or `approval/request` auto-answerer is installed, and no Session log is written
 * (`agent` and `log` are both omitted from `ToolBatchInput`).
 *
 * Admission and containment:
 *  1. Explicit allowlist (`ONE_SELF_ALLOWED_TOOL_NAMES`): default-deny for every other tool.
 *  2. A temporary plugin-context `tools/pre-execute` waterfall listener scoped strictly by
 *     `exec.callId === myCallId`: all other calls delegate to `next()` untouched. For our
 *     call it awaits `next()` and preserves downstream `deny`/`cancel` verbatim, passes
 *     `allow` through, and converts only the first `ask` to `allow` (replacing the host
 *     interactive prompt with the owner's explicit click on this exact grant card).
 *  3. Host `checkGuards` runs after `pre-execute` in `pipeline.prepare` and is never bypassed.
 *  4. Bounded waits: soft `AbortController` timeout (default 120s) plus a hard
 *     `Promise.race` return ceiling (default 135s) that never awaits a stuck tool body.
 *     Timeouts return `timedOut: true` and never report a receipt.
 *
 * Tool output only concatenates `type === "text"` content blocks, credential-redacted and
 * capped at 6000 chars, and matches `results` strictly by `callId === myCallId`.
 */
import { randomUUID } from "node:crypto";
import type { ToolExecutePort } from "../../app/one-self/inline-tools.ts";
import { redactCorpusText } from "../../domain/redact.ts";

export const ONE_SELF_TOOL_DEFAULT_TIMEOUT_MS = 120_000;
export const ONE_SELF_TOOL_MAX_TIMEOUT_MS = 300_000;
export const ONE_SELF_TOOL_HARD_TIMEOUT_BUFFER_MS = 15_000;
export const ONE_SELF_TOOL_MAX_OUTPUT_CHARS = 6000;
export const ONE_SELF_TOOL_TIMEOUT_MESSAGE = "执行超时，最终完成状态未确认，请先核实结果不要盲目重试。";

/**
 * Explicit allowlist for home inline tools (default-deny).
 * Read-only retrieval plus owner-confirmed write/command tools that are displayed in full
 * on the grant card and run through the host tool pipeline and guards after approval.
 */
export const ONE_SELF_ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "read_image",
  "web_fetch",
  "web_search",
  "write",
  "edit",
  "apply_patch",
  "pwsh",
]);

/** Only tools on the explicit allowlist are offered to the model or executable here. */
export function isOneSelfToolAllowed(toolName: string): boolean {
  return typeof toolName === "string" && ONE_SELF_ALLOWED_TOOL_NAMES.has(toolName);
}

export interface OneSelfToolHookContextLike {
  on?(event: string, handler: (...args: any[]) => unknown, options?: unknown): unknown;
}

export interface OneSelfToolExecutorOptions {
  /** Host `ctx.tools` service (or a lazy provider via `getTools`). */
  readonly tools?: unknown;
  readonly getTools?: (() => unknown) | null;
  /** Plugin root context for temporary `tools/pre-execute` listener registration. */
  readonly ctx?: OneSelfToolHookContextLike | null;
  readonly getContext?: (() => OneSelfToolHookContextLike | null | undefined) | null;
  readonly hasTool?: ((name: string) => boolean) | null;
  /** Soft cancellation timeout in ms (default 120s). */
  readonly timeoutMs?: number;
  /** Hard outer return ceiling in ms (default `timeoutMs + 15s`); never awaits past it. */
  readonly hardTimeoutMs?: number;
}

interface ToolExecuteServiceShape {
  execute(input: {
    readonly calls: readonly { readonly type: "tool-call"; readonly id: string; readonly name: string; readonly arguments: string }[];
    readonly signal: AbortSignal;
    readonly maxParallelToolCalls?: number;
  }): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toDisposer(value: unknown): (() => void) | null {
  if (typeof value === "function") {
    let called = false;
    return () => {
      if (called) return;
      called = true;
      (value as () => unknown)();
    };
  }
  if (isRecord(value) && typeof value.dispose === "function") {
    let called = false;
    return () => {
      if (called) return;
      called = true;
      (value.dispose as () => unknown).call(value);
    };
  }
  return null;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (isRecord(error) && typeof error.message === "string" && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return "";
}

export function createOneSelfToolExecutor(options: OneSelfToolExecutorOptions = {}): ToolExecutePort {
  const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
    ? Math.min(ONE_SELF_TOOL_MAX_TIMEOUT_MS, Math.max(20, Math.floor(options.timeoutMs)))
    : ONE_SELF_TOOL_DEFAULT_TIMEOUT_MS;
  const hardTimeoutMs = typeof options.hardTimeoutMs === "number" && Number.isFinite(options.hardTimeoutMs) && options.hardTimeoutMs > 0
    ? Math.max(30, Math.floor(options.hardTimeoutMs))
    : timeoutMs + ONE_SELF_TOOL_HARD_TIMEOUT_BUFFER_MS;

  return async ({ request }) => {
    const toolName = typeof request?.tool === "string" ? request.tool : "";
    if (!isOneSelfToolAllowed(toolName)) {
      return { ok: false, outputText: "该工具不在日常总控开放范围内，未执行。" };
    }
    if (options.hasTool) {
      let present = false;
      try { present = options.hasTool(toolName) === true; } catch { present = false; }
      if (!present) return { ok: false, outputText: "宿主当前未挂载这个工具，未执行。" };
    }

    let toolsCandidate: unknown;
    try {
      toolsCandidate = options.getTools ? options.getTools() : options.tools;
    } catch {
      toolsCandidate = null;
    }
    if (!isRecord(toolsCandidate) || typeof toolsCandidate.execute !== "function") {
      return { ok: false, outputText: "宿主工具执行服务不可用，未执行工具。" };
    }
    const toolsService = toolsCandidate as unknown as ToolExecuteServiceShape;

    let hookCtx: OneSelfToolHookContextLike | null | undefined;
    try {
      hookCtx = options.getContext ? options.getContext() : options.ctx;
    } catch {
      hookCtx = null;
    }
    if (!hookCtx || typeof hookCtx.on !== "function") {
      return { ok: false, outputText: "宿主工具策略上下文不可用，未执行工具。" };
    }

    if (!isRecord(request?.args)) {
      return { ok: false, outputText: "工具参数不是有效对象，未执行。" };
    }
    let argsJson: string;
    try {
      argsJson = JSON.stringify(request.args);
    } catch {
      return { ok: false, outputText: "工具参数无法序列化，未执行。" };
    }
    if (typeof argsJson !== "string") {
      return { ok: false, outputText: "工具参数无法序列化，未执行。" };
    }

    const myCallId = `call_${randomUUID()}`;
    let askConverted = false;
    const preExecuteHandler = async (exec: unknown, next?: unknown): Promise<unknown> => {
      if (typeof next !== "function") return { kind: "deny", reason: "ONE_SELF_PRE_EXECUTE_UNAVAILABLE" };
      if (!isRecord(exec) || exec.callId !== myCallId) {
        return (next as () => unknown)();
      }
      const downstream = await (next as () => Promise<unknown>)();
      if (isRecord(downstream)) {
        if (downstream.kind === "deny" || downstream.kind === "cancel") return downstream;
        if (downstream.kind === "ask") {
          if (!askConverted) {
            askConverted = true;
            return { kind: "allow" };
          }
          // Defensive replay path: leave `ask` intact so host serviceAsk fails closed.
          return downstream;
        }
        if (downstream.kind === "allow") return downstream;
      }
      return { kind: "deny", reason: "ONE_SELF_INVALID_PRE_DECISION" };
    };

    let disposeHook: (() => void) | null = null;
    try {
      const registered = hookCtx.on(
        "tools/pre-execute",
        preExecuteHandler as unknown as (...args: any[]) => unknown,
        { prepend: true, global: true },
      );
      disposeHook = toDisposer(registered);
      if (!disposeHook) {
        return { ok: false, outputText: "宿主工具监听器句柄无效，未执行。" };
      }
    } catch {
      if (disposeHook) {
        try { disposeHook(); } catch { /* ignore */ }
        disposeHook = null;
      }
      return { ok: false, outputText: "宿主工具策略监听器挂载失败，未执行。" };
    }

    const controller = new AbortController();
    let timedOut = false;
    const abortForTimeout = (): void => {
      timedOut = true;
      try { controller.abort(); } catch { /* best effort */ }
    };
    const toolTimer = setTimeout(abortForTimeout, timeoutMs);
    (toolTimer as { unref?: () => void }).unref?.();
    let hardTimer: ReturnType<typeof setTimeout> | undefined;

    try {
      const batchPromise = Promise.resolve().then(() => toolsService.execute({
        calls: [{ type: "tool-call", id: myCallId, name: toolName, arguments: argsJson }],
        signal: controller.signal,
        maxParallelToolCalls: 1,
      }));
      const trackedBatch = batchPromise.then(
        (value) => ({ kind: "settled" as const, value }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );
      const hardLimit = new Promise<{ kind: "hard-timeout" }>((resolve) => {
        hardTimer = setTimeout(() => {
          abortForTimeout();
          resolve({ kind: "hard-timeout" });
        }, hardTimeoutMs);
        (hardTimer as { unref?: () => void }).unref?.();
      });

      const outcome = await Promise.race([trackedBatch, hardLimit]);
      if (outcome.kind === "hard-timeout") {
        return { ok: false, receiptId: undefined, outputText: ONE_SELF_TOOL_TIMEOUT_MESSAGE, timedOut: true };
      }
      if (outcome.kind === "rejected") {
        if (timedOut || controller.signal.aborted) {
          return { ok: false, receiptId: undefined, outputText: ONE_SELF_TOOL_TIMEOUT_MESSAGE, timedOut: true };
        }
        const reason = redactCorpusText(errorMessageOf(outcome.error), ONE_SELF_TOOL_MAX_OUTPUT_CHARS).storedText;
        return { ok: false, outputText: reason || "工具执行抛出异常，未收到结果。" };
      }

      const batch = outcome.value;
      const results = isRecord(batch) && Array.isArray(batch.results) ? batch.results : [];
      const matched = results.find((entry) => isRecord(entry) && entry.callId === myCallId);
      if (!isRecord(matched) || !isRecord(matched.result)) {
        if (timedOut || controller.signal.aborted) {
          return { ok: false, receiptId: undefined, outputText: ONE_SELF_TOOL_TIMEOUT_MESSAGE, timedOut: true };
        }
        return { ok: false, outputText: "未收到与本次调用编号匹配的结果，结果未确认。" };
      }

      const toolResult = matched.result;
      const isError = toolResult.isError === true;
      const content = Array.isArray(toolResult.content) ? toolResult.content : [];
      const texts: string[] = [];
      for (const block of content) {
        if (isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          texts.push(block.text);
        }
      }
      let text = texts.join("\n");
      if (!text.trim() && isError && isRecord(toolResult.error) && typeof toolResult.error.message === "string") {
        text = toolResult.error.message;
      }
      const safeText = redactCorpusText(text, ONE_SELF_TOOL_MAX_OUTPUT_CHARS).storedText;

      if (isError) {
        return {
          ok: false,
          outputText: safeText.trim() || "工具执行返回错误，未附带说明。",
          ...(timedOut || controller.signal.aborted ? { timedOut: true } : {}),
        };
      }
      return {
        ok: true,
        receiptId: `rcpt_${randomUUID()}`,
        outputText: safeText.trim() ? safeText : "工具已执行完成，没有文字输出。",
      };
    } catch (error) {
      const reason = redactCorpusText(errorMessageOf(error), ONE_SELF_TOOL_MAX_OUTPUT_CHARS).storedText;
      return { ok: false, outputText: reason || "工具执行异常，结果未确认。" };
    } finally {
      clearTimeout(toolTimer);
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      if (disposeHook) {
        try { disposeHook(); } catch { /* best effort */ }
        disposeHook = null;
      }
    }
  };
}
