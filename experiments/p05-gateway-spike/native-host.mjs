// Native Host composition for P0-5: real installed DSH public packages, in-memory only,
// fake LLM adapter + one host-proxy tool declaration. No profile, credentials, filesystem,
// network, MCP, skills, AGENTS, compaction, retry, or production entrypoints are mounted.
import { pathToFileURL } from 'node:url';

export const DSH_VERSION = '0.3.0-rc.4';
export const PROVIDER_ID = 'p05-fake-provider';
export const MODEL_ID = 'p05-fake-model';
export const PROXY_TOOL_NAME = 'proxy_echo';
export const COMPLETE_SYSTEM_TEXT = 'P05_NATIVE_SYSTEM_COMPLETE: Isolated spike agent. When asked, call proxy_echo once and then answer with the final text.';
export const DSH_PACKAGES_DIR = process.env.P05_DSH_PACKAGES_DIR;
if (!DSH_PACKAGES_DIR) throw new Error('Set P05_DSH_PACKAGES_DIR to the installed DSH @deepseek-ai packages directory.');

async function load(name) {
  return await import(pathToFileURL(`${DSH_PACKAGES_DIR}/${name}/lib/index.js`).href);
}

/** Mount the real core services in a fresh Cordis root, in dependency order. */
async function mountRealCore(root, modules) {
  const mounted = [];
  const mount = async (label, plugin, config) => {
    const fiber = await root.plugin(plugin, config);
    mounted.push(label);
    return fiber;
  };
  await mount('dsh-llm', modules.llm.default);
  await mount('dsh-session-store', modules.sessionStore.default);
  // No dsh-session-persistence backend is mounted: the real data service stays in memory.
  await mount('dsh-session-data-persisted(memory-only)', modules.sessionData.default);
  await mount('dsh-session-projection', modules.sessionProjection.default);
  await mount('dsh-system-prompt', modules.systemPrompt.default, {
    includeHarnessIdentity: false,
    includeRuntimeContext: false,
    personaPrefix: '',
  });
  await mount('dsh-tools', modules.tools.default);
  await mount('dsh-tool-registry-native', modules.toolRegistryNative, { allow: [PROXY_TOOL_NAME] });
  await mount('dsh-agent', modules.agent.default);
  await mount('dsh-agent-loop', modules.agentLoop.default);
  await mount('dsh-token-meter', modules.tokenMeter.default);
  return mounted;
}

export async function createNativeHost({ adapter, gateway, adapterLabel = 'scripted-fake' }) {
  if (adapter === undefined) throw new Error('createNativeHost requires a fake adapter');
  const modules = {
    cordis: await load('cordis'),
    llm: await load('dsh-llm'),
    sessionStore: await load('dsh-session-store'),
    sessionData: await load('dsh-session-data-persisted'),
    sessionProjection: await load('dsh-session-projection'),
    systemPrompt: await load('dsh-system-prompt'),
    tools: await load('dsh-tools'),
    toolRegistryNative: await load('dsh-tool-registry-native'),
    agent: await load('dsh-agent'),
    agentLoop: await load('dsh-agent-loop'),
    tokenMeter: await load('dsh-token-meter'),
  };
  const root = new modules.cordis.Context();
  const mounted = await mountRealCore(root, modules);
  root.llm.registerAdapter([PROVIDER_ID], adapter);

  // Correlate real Native assistant attempt identity with the tool-call id the loop later
  // hands to the tool executor. AgentLoop's live frames are the source of both values.
  const attempts = new Map();
  const liveAttempts = new Map();
  const trackerErrors = [];
  root.on('agent/assistant-stream', ({ agent, frame }) => {
    try {
      if (frame.type === 'start') {
        liveAttempts.set(frame.attemptId, { sessionId: agent.id, turn: frame.turn, step: frame.step });
        return;
      }
      if (frame.type !== 'chunk') return;
      const info = liveAttempts.get(frame.attemptId);
      if (info === undefined) return;
      const chunk = frame.chunk;
      let callId;
      if (chunk.type === 'tool-call-delta') callId = chunk.id;
      else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') callId = chunk.block.id;
      if (typeof callId !== 'string' || callId.length === 0) return;
      attempts.set(callId, {
        callId,
        attemptId: frame.attemptId,
        sessionId: info.sessionId,
        turn: info.turn,
        step: info.step,
        source: 'agent/assistant-stream',
      });
    } catch (error) {
      trackerErrors.push(error instanceof Error ? error.message : String(error));
    }
  });

  const bridgeCalls = [];
  const proxyTool = modules.tools.defineTool({
    name: PROXY_TOOL_NAME,
    description: 'Spike-only host-proxy declaration. It forwards the validated call to the authenticated Host Gateway; this process never runs the real handler.',
    parameters: {
      message: { type: 'string', required: true, description: 'Bounded message (1..120 printable characters) for the gateway fake handler.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          handler: { type: 'string', required: true },
          echo: { type: 'string', required: true },
          callId: { type: 'string', required: true },
          attemptId: { type: 'string', required: true },
          turn: { type: 'integer', required: true },
          step: { type: 'integer', required: true },
          handlerCalls: { type: 'integer', required: true },
          approval: { type: 'string', required: true, enum: ['not-required', 'allowed'] },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('proxy_echo requires a calling Native Agent');
      if (exec.name !== PROXY_TOOL_NAME) throw new Error('proxy_echo tool name mismatch in execution context');
      const attempt = attempts.get(exec.callId);
      if (attempt === undefined) throw new Error('no Native assistant attempt observed for this tool-call id');
      if (attempt.sessionId !== exec.agent.id) throw new Error('Native attempt session does not match exec.agent');
      if (gateway === undefined) throw new Error('no Host Gateway configured for this spike run');
      const payload = {
        tool: exec.name,
        args,
        sessionId: exec.agent.id,
        attemptId: attempt.attemptId,
        callId: exec.callId,
        rootCallId: exec.rootCallId,
        turn: attempt.turn,
        step: attempt.step,
      };
      // The request-only proxy body: authenticate to the independent gateway and wait for its evidence/error.
      const response = await gateway.request('tool.call', payload, { timeoutMs: 10_000, signal: exec.signal });
      const trace = {
        request: { ...payload, args: { ...args } },
        ok: response.ok === true,
        errorCode: response.ok === true ? undefined : response.error?.code,
        errorMessage: response.ok === true ? undefined : response.error?.message,
        evidence: response.ok === true ? { ...response.value } : undefined,
      };
      bridgeCalls.push(trace);
      if (response.ok !== true) {
        const code = response.error?.code ?? 'GATEWAY_ERROR';
        const message = typeof response.error?.message === 'string' ? response.error.message : 'gateway rejected the proxy call';
        throw new Error(`${code}: ${message}`);
      }
      const value = response.value;
      if (value === null || typeof value !== 'object'
        || value.callId !== exec.callId || value.attemptId !== attempt.attemptId) {
        throw new Error('gateway evidence is not bound to this Native call/attempt');
      }
      return value;
    },
  });

  const handles = new Set();
  const agentErrors = [];
  root.on('agent/error', (payload) => {
    agentErrors.push({
      agentId: payload.agent?.id,
      turn: payload.turn,
      step: payload.step,
      code: payload.error?.code,
      message: payload.error?.message ?? String(payload.error),
    });
  });

  async function createAgent({ sessionId, cwd }) {
    const handle = await root.agents.create({
      sessionId,
      meta: { cwd },
      agentOptions: { provider: PROVIDER_ID, model: MODEL_ID },
      setup(agentCtx) {
        // Exclusive complete prompt for this programmatic Agent, scoped to its own context.
        agentCtx.systemPrompt.section({
          name: 'p05:isolated-complete',
          order: 0,
          text: COMPLETE_SYSTEM_TEXT,
          complete: true,
          interpolate: false,
        });
        agentCtx.tools.register(proxyTool);
      },
    });
    handles.add(handle);
    return handle;
  }

  function sendPrompt(agent, text) {
    agent.followup(modules.llm.createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }));
  }

  let disposed = false;
  async function dispose() {
    if (disposed) return;
    disposed = true;
    const failures = [];
    for (const handle of handles) {
      try { await handle.dispose(); } catch (error) { failures.push(error); }
    }
    handles.clear();
    try { await root.fiber.dispose(); } catch (error) { failures.push(error); }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'native host disposal failed');
  }

  return {
    root,
    modules,
    mounted,
    dshVersion: DSH_VERSION,
    adapterLabel,
    attempts,
    trackerErrors,
    bridgeCalls,
    agentErrors,
    proxyTool,
    createAgent,
    sendPrompt,
    dispose,
  };
}
