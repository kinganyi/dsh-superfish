// SuperFish Remote Avatar Phase1B — deterministic preflight canary LLM adapter (test-only).
// Loaded only by the worker's one-shot `dsh --patch <canary overlay>` run. It never chooses a real
// model, reads credentials, or receives an answer: it proves the profile-only MCP client mounted
// and that ask_local is visible and callable through the real stdio bridge.
import fs from "node:fs";

const LOG = process.env.SF_AVATAR_CANARY_LOG || "";
const ARGS_JSON = process.env.SF_AVATAR_CANARY_ARGS_JSON || JSON.stringify({
  kind: "clarify",
  question: "Preflight canary: confirm ask_local is visible and callable.",
});
const ASK_TOOL = "mcp__ask_local__ask_local";
let calls = 0;

function log(entry) {
  if (!LOG) return;
  try {
    fs.mkdirSync(LOG.replace(/[\\/][^\\/]+$/, ""), { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry }) + "\n", "utf8");
  } catch { /* logging must not mask canary evaluation */ }
}

function textBlock(text) { return { type: "text", text }; }
function extractToolText(message) {
  if (!message || message.role !== "tool") return "";
  const content = Array.isArray(message.content) ? message.content : [];
  return content.filter((b) => b && b.type === "text").map((b) => b.text).join("");
}
function parseDeferred(text) {
  let value = text;
  try {
    for (let i = 0; i < 4; i += 1) {
      if (typeof value === "string") { value = JSON.parse(value); continue; }
      if (value && typeof value === "object") {
        if (value.status === "deferred") return value;
        if (value.structuredContent) { value = value.structuredContent; continue; }
        if (Array.isArray(value.content)) {
          value = value.content.filter((c) => c && c.type === "text").map((c) => c.text).join("");
          continue;
        }
      }
      return null;
    }
  } catch { return null; }
  return value && value.status === "deferred" ? value : null;
}

class AvatarCanaryProviderAdapter {
  providerInfo(provider) { return { id: provider, name: "avatar-canary" }; }
  providerRetryPolicy() { return undefined; }
  async resolveModel(provider, model) { return { provider, id: model, name: model }; }
  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: (options) => this.stream(options) };
  }
  async *stream(options) {
    calls += 1;
    const tools = Array.isArray(options.tools) ? options.tools : [];
    const names = tools.map((t) => t.name);
    const ask = tools.find((t) => t.name === ASK_TOOL);
    const last = Array.isArray(options.messages) ? options.messages[options.messages.length - 1] : null;
    const lastRole = last?.role ?? null;
    const lastToolText = extractToolText(last);
    log({
      callIndex: calls, provider: options.provider, model: options.model,
      toolNames: names, hasAskLocal: names.includes(ASK_TOOL),
      lastMessageRole: lastRole, lastToolText: lastToolText.slice(0, 4000),
    });
    const finishText = (reply) => ({ reply });
    let reply;
    if (lastRole === "tool") {
      const deferred = parseDeferred(lastToolText);
      const ok = deferred && deferred.status === "deferred"
        && typeof deferred.bridgeRequestId === "string" && deferred.bridgeRequestId.length > 0
        && /^sha256:[0-9a-f]{64}$/.test(deferred.requestHash ?? "")
        && /^sha256:[0-9a-f]{64}$/.test(deferred.bridgeManifestHash ?? "");
      reply = ok
        ? `SF_AVATAR_CANARY_OK ${deferred.bridgeRequestId} ${deferred.requestHash} ${deferred.bridgeManifestHash}`
        : `SF_AVATAR_CANARY_FAIL ${lastToolText || "empty tool result"}`;
    } else if (!ask) {
      reply = "SF_AVATAR_CANARY_FAIL TOOL_NOT_VISIBLE";
    } else {
      const argsText = ARGS_JSON;
      try { JSON.parse(argsText); } catch { reply = "SF_AVATAR_CANARY_FAIL BAD_ARGS_JSON"; }
      if (reply === undefined) {
        const callId = "sf-avatar-canary-tool-call-1";
        yield { type: "block-start", index: 0, blockType: "tool-call" };
        yield { type: "tool-call-delta", index: 0, id: callId, name: ASK_TOOL, argumentsDelta: argsText };
        yield { type: "block-end", index: 0, block: { type: "tool-call", id: callId, name: ASK_TOOL, arguments: argsText } };
        yield { type: "usage", usage: { inputTokens: 11, outputTokens: 3 } };
        yield { type: "finish", reason: { kind: "tool-calls" } };
        return;
      }
    }
    const text = finishText(reply).reply;
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    yield { type: "block-end", index: 0, block: textBlock(text) };
    yield { type: "usage", usage: { inputTokens: 9, outputTokens: 5 } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

export const name = "sf-avatar-canary-adapter";
export const inject = ["llm"];

export function apply(ctx) {
  ctx.llm.registerAdapter(["sf-avatar-canary"], new AvatarCanaryProviderAdapter());
}
