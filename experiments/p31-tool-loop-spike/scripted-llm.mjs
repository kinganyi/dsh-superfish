// Scripted fake LLM adapter for the isolated spike. It emits canonical DSH stream chunks and
// captures the exact request it receives. No provider/network code is imported or called.
export const USAGE_TOOL_STEP = {
  inputTokens: 13,
  outputTokens: 8,
  cacheReadTokens: 5,
  cacheWriteTokens: 2,
  reasoningTokens: 0,
  totalTokens: 28,
};
export const USAGE_FINAL_STEP = {
  inputTokens: 21,
  outputTokens: 6,
  cacheReadTokens: 11,
  cacheWriteTokens: 1,
  reasoningTokens: 0,
  totalTokens: 39,
};

export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function textChunks(text, usage) {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
  ];
  if (usage !== undefined) chunks.push({ type: 'usage', usage });
  chunks.push({ type: 'finish', reason: { kind: 'stop' } });
  return chunks;
}

/**
 * Canonical tool-call stream: block-start, tool-call-delta(s), block-end(tool-call), optional
 * usage, finish(tool-calls). `calls` are { id, name, args }.
 */
export function toolCallsChunks(calls, usage) {
  const chunks = [];
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index];
    const raw = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {});
    chunks.push({ type: 'block-start', index, blockType: 'tool-call' });
    chunks.push({
      type: 'tool-call-delta',
      index,
      id: call.id,
      name: call.name,
      argumentsDelta: raw,
    });
    chunks.push({
      type: 'block-end',
      index,
      block: { type: 'tool-call', id: call.id, name: call.name, arguments: raw },
    });
  }
  if (usage !== undefined) chunks.push({ type: 'usage', usage });
  chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } });
  return chunks;
}

export function toolCallChunks(call, usage) {
  return toolCallsChunks([call], usage);
}

export function createScriptedAdapter(llm, { label, steps, handler }) {
  if (!Array.isArray(steps) && typeof handler !== 'function') {
    throw new Error('scripted adapter requires steps or handler');
  }
  return new class ScriptedAdapter extends llm.LlmAdapter {
    constructor() {
      super();
      this.label = label;
      this.callCount = 0;
      this.captured = [];
    }

    async *stream(options) {
      this.callCount += 1;
      const callNo = this.callCount;
      const request = cloneJson({
        provider: options.provider,
        model: options.model,
        messages: options.messages,
        tools: options.tools,
        toolHistory: options.toolHistory,
        system: options.system,
        sessionId: options.sessionId,
        purpose: options.purpose,
      });
      this.captured.push({ callNo, request });
      if (typeof handler === 'function') {
        yield* handler(this, options, callNo);
        return;
      }
      const step = steps[callNo - 1];
      if (step === undefined) throw new Error(`unexpected fake model call ${callNo}`);
      const chunks = typeof step === 'function' ? step(options, callNo) : step;
      for (const chunk of chunks) yield chunk;
    }
  }();
}

export function toolResultMessage(request, callId) {
  return request.messages.find((message) => message.role === 'tool' && message.toolCallId === callId);
}

export function toolResultText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
}
