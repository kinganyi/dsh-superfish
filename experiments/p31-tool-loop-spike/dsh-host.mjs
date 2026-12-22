// Isolated native DSH host composition for the P3.1 tool-loop spike.
//
// REAL: installed public DSH rc.4 packages (Cordis, LLM runtime/adapter boundary, session store,
// in-memory session data, session projections, system prompt, ApprovalService, ToolsService,
// native tool registry, AgentLoop, token meter) run in memory.
// FAKE/TEST-ONLY: Scripted LLM adapter, prompt text, tool definitions, owner mediator and the
// scratch SuperFish env. No profile, provider plugin, network, fs/bash/egress tools, MCP, skills,
// AGENTS loader, persistence backend, GUI or production entry point is mounted.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PROVIDER_ID = 'p31-fake-provider';
export const MODEL_ID = 'p31-fake-model';
export const COMPLETE_SYSTEM_TEXT =
  'P31_NATIVE_SYSTEM_COMPLETE: Isolated fake-model tool-loop spike. Only superfish_system_status is available; use it once when required, then answer with the requested final text.';

export const DSH_PACKAGES_DIR = process.env.P31_DSH_PACKAGES_DIR;
if (!DSH_PACKAGES_DIR) {
  throw new Error('Set P31_DSH_PACKAGES_DIR to the installed DSH @deepseek-ai packages directory.');
}

async function loadPackage(name) {
  return await import(pathToFileURL(`${DSH_PACKAGES_DIR}/${name}/lib/index.js`).href);
}

export function installedDshVersion() {
  try {
    const pkg = JSON.parse(readFileSync(`${DSH_PACKAGES_DIR}/dsh-agent-loop/package.json`, 'utf8'));
    return pkg.version ?? 'unknown';
  } catch {
    return 'unreadable';
  }
}

export async function loadDshModules() {
  return {
    cordis: await loadPackage('cordis'),
    llm: await loadPackage('dsh-llm'),
    sessionStore: await loadPackage('dsh-session-store'),
    sessionData: await loadPackage('dsh-session-data-persisted'),
    sessionProjection: await loadPackage('dsh-session-projection'),
    systemPrompt: await loadPackage('dsh-system-prompt'),
    userApproval: await loadPackage('dsh-user-approval'),
    tools: await loadPackage('dsh-tools'),
    toolRegistryNative: await loadPackage('dsh-tool-registry-native'),
    agent: await loadPackage('dsh-agent'),
    agentLoop: await loadPackage('dsh-agent-loop'),
    tokenMeter: await loadPackage('dsh-token-meter'),
  };
}

/**
 * Mount only the real core needed for a bounded loop + approval + tool registry. No persistence
 * backend is mounted, so session-data-persisted stays in memory.
 */
export async function mountRealCore(root, modules) {
  const mounted = [];
  const mount = async (label, plugin, config) => {
    const fiber = await root.plugin(plugin, config);
    mounted.push(label);
    return fiber;
  };
  await mount('dsh-llm', modules.llm.default);
  await mount('dsh-session-store', modules.sessionStore.default);
  await mount('dsh-session-data-persisted(memory-only)', modules.sessionData.default);
  await mount('dsh-session-projection', modules.sessionProjection.default);
  await mount('dsh-system-prompt', modules.systemPrompt.default, {
    includeHarnessIdentity: false,
    includeRuntimeContext: false,
    personaPrefix: '',
  });
  await mount('dsh-user-approval', modules.userApproval.default, { policy: 'ask' });
  await mount('dsh-tools', modules.tools.default);
  await mount('dsh-tool-registry-native', modules.toolRegistryNative, {});
  await mount('dsh-agent', modules.agent.default);
  await mount('dsh-agent-loop', modules.agentLoop.default);
  await mount('dsh-token-meter', modules.tokenMeter.default);
  return mounted;
}

/**
 * Create one fresh Cordis root. `tools` are registered in the global scope so the per-agent
 * `agentCtx.tools.restrict({ allow: [...] })` can actually restrict inherited tools.
 */
export async function createDshHost({
  modules,
  adapter,
  allowedToolName,
  toolDefinitions,
  onPreExecute,
  onApprovalRequest,
}) {
  if (adapter === undefined) throw new Error('createDshHost requires a fake adapter');
  if (!Array.isArray(toolDefinitions) || toolDefinitions.length === 0) {
    throw new Error('createDshHost requires at least the allowed tool definition');
  }
  if (typeof onPreExecute !== 'function' || typeof onApprovalRequest !== 'function') {
    throw new Error('createDshHost requires test policy and owner-answerer callbacks');
  }
  const root = new modules.cordis.Context();
  const mounted = await mountRealCore(root, modules);
  root.llm.registerAdapter([PROVIDER_ID], adapter);

  for (const definition of toolDefinitions) root.tools.register(definition);
  root.on('tools/pre-execute', onPreExecute);
  root.on('approval/request', onApprovalRequest);

  const handles = new Set();
  const agentErrors = [];
  root.on('agent/error', (payload) => {
    agentErrors.push({
      agentId: payload.agent?.id,
      turn: payload.turn,
      step: payload.step,
      code: payload.error?.code,
      name: payload.error?.name,
      message: String(payload.error?.message ?? payload.error).slice(0, 240),
    });
  });

  let disposed = false;
  async function createAgent({ sessionId, cwd }) {
    const handle = await root.agents.create({
      sessionId,
      meta: { cwd },
      agentOptions: { provider: PROVIDER_ID, model: MODEL_ID },
      setup(agentCtx) {
        agentCtx.systemPrompt.section({
          name: 'p31:isolated-complete',
          order: 0,
          text: COMPLETE_SYSTEM_TEXT,
          complete: true,
          interpolate: false,
        });
        // Real public API: inherited tools are filtered to this one name; own registrations
        // (none here) would remain visible by design.
        agentCtx.tools.restrict({ allow: [allowedToolName] });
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

  function visibleToolNames(agent) {
    return root.tools.getAll(agent).map((tool) => tool.name);
  }

  async function executeToolBatch({ agent, calls, signal }) {
    return await root.tools.execute({
      calls,
      signal,
      agent,
    });
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    const failures = [];
    for (const handle of handles) {
      try {
        await handle.dispose();
      } catch (error) {
        failures.push(error);
      }
    }
    handles.clear();
    try {
      await root.fiber.dispose();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'isolated DSH host disposal failed');
  }

  return {
    root,
    modules,
    mounted,
    handles,
    agentErrors,
    createAgent,
    sendPrompt,
    visibleToolNames,
    executeToolBatch,
    dispose,
  };
}
