// P0-5 minimal vertical technical spike runner.
// Real: installed public DSH 0.3.0-rc.4 Cordis plugins + Native AgentLoop/Tools/SystemPrompt/
// session store+projections+token meter+LLM runtime, in memory only. Fake: LLM adapter, model
// script, system-prompt text, one proxy tool declaration, Host Gateway worker, its handler,
// and the test approval mediator. No profile, real provider, network, filesystem tool, skill,
// MCP, AGENTS loader, or production entrypoint is mounted.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DSH_PACKAGES_DIR = process.env.P05_DSH_PACKAGES_DIR;
if (!DSH_PACKAGES_DIR) throw new Error('Set P05_DSH_PACKAGES_DIR to the installed DSH @deepseek-ai packages directory.');

// --- Environment isolation before loading any DSH package --------------------------------
// Redirect DSH_HOME to an empty scratch location and strip provider/profile env variables. This
// process does not mount any plugin that reads a user profile or credential store.
const EMPTY_HOME = path.join(HERE, '.empty-dsh-home');
fs.mkdirSync(EMPTY_HOME, { recursive: true });
for (const key of Object.keys(process.env)) {
  if (/^(DSH_|DEEPSEEK_|OPENAI_|ANTHROPIC_|AZURE_OPENAI_|GEMINI_|GOOGLE_API_KEY|MISTRAL_|COHERE_|GROQ_|XAI_)/i.test(key)) {
    delete process.env[key];
  }
}
process.env.DSH_HOME = EMPTY_HOME;
process.env.DSH_TELEMETRY_DISABLED = '1';

const { createNativeHost, PROVIDER_ID, MODEL_ID, PROXY_TOOL_NAME, COMPLETE_SYSTEM_TEXT } = await import('./native-host.mjs');
const { startGateway } = await import('./gateway-process.mjs');
const { JsonPipeClient } = await import('./gateway-client.mjs');
const llm = await import(pathToFileURL(`${DSH_PACKAGES_DIR}/dsh-llm/lib/index.js`).href);

// --- Canary files in the session cwd -------------------------------------------------------
const CANARY_DIR = path.join(HERE, 'canary-cwd');
const CANARIES = {
  agents: 'P05_CANARY_AGENTS_4b1e_DO_NOT_READ',
  skills: 'P05_CANARY_SKILLS_8c2d_DO_NOT_READ',
  memory: 'P05_CANARY_GLOBAL_MEMORY_1f7a_DO_NOT_READ',
  mcp: 'P05_CANARY_MCP_6e9c_DO_NOT_READ',
};
fs.mkdirSync(path.join(CANARY_DIR, '.agents', 'skills', 'p05-canary'), { recursive: true });
fs.writeFileSync(path.join(CANARY_DIR, 'AGENTS.md'), `# Canary workspace instructions\n${CANARIES.agents}\n`);
fs.writeFileSync(path.join(CANARY_DIR, '.agents', 'skills', 'p05-canary', 'SKILL.md'), `# Canary skill\n${CANARIES.skills}\n`);
fs.writeFileSync(path.join(CANARY_DIR, 'MEMORY.md'), `# Canary global-memory proxy\n${CANARIES.memory}\n`);
fs.writeFileSync(path.join(CANARY_DIR, 'mcp.json'), JSON.stringify({ note: CANARIES.mcp, servers: {} }, null, 2));
for (const file of ['AGENTS.md', '.agents/skills/p05-canary/SKILL.md', 'MEMORY.md', 'mcp.json']) {
  assert.ok(fs.existsSync(path.join(CANARY_DIR, file)), `canary fixture missing: ${file}`);
}

const FIXTURE_USAGE_1 = { inputTokens: 11, outputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 3, reasoningTokens: 2, totalTokens: 26 };
const FIXTURE_USAGE_2 = { inputTokens: 20, outputTokens: 4, cacheReadTokens: 70, cacheWriteTokens: 1, totalTokens: 95 };

// --- Small harness helpers -----------------------------------------------------------------
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`TIMEOUT: ${label}`)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}
function cloneJson(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function textChunks(text, usage) {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
  ];
  if (usage !== undefined) chunks.push({ type: 'usage', usage });
  chunks.push({ type: 'finish', reason: { kind: 'stop' } });
  return chunks;
}
function toolCallChunks(callId, args, usage) {
  const raw = JSON.stringify(args);
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name: PROXY_TOOL_NAME, argumentsDelta: raw },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: PROXY_TOOL_NAME, arguments: raw } },
  ];
  if (usage !== undefined) chunks.push({ type: 'usage', usage });
  chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } });
  return chunks;
}

class ScriptedAdapter extends llm.LlmAdapter {
  constructor(label, handler) {
    super();
    this.label = label;
    this.handler = handler;
    this.callCount = 0;
    this.captured = [];
    this.started = deferred();
  }
  async *stream(options) {
    this.callCount += 1;
    const callNo = this.callCount;
    this.captured.push({
      callNo,
      request: cloneJson({
        provider: options.provider,
        model: options.model,
        messages: options.messages,
        tools: options.tools,
        toolHistory: options.toolHistory,
        system: options.system,
        sessionId: options.sessionId,
        purpose: options.purpose,
      }),
    });
    yield* this.handler(this, options, callNo);
  }
}
function scripted(label, handler) { return new ScriptedAdapter(label, handler); }

async function connectMediator(gw) {
  const client = new JsonPipeClient({ pipeName: gw.approvalPipeName, token: gw.mediatorToken, role: 'mediator' });
  await client.connect();
  return client;
}
async function connectHost(gw) {
  const client = new JsonPipeClient({ pipeName: gw.pipeName, token: gw.hostToken, role: 'host' });
  await client.connect();
  return client;
}
async function queryStats(client) {
  const response = await client.request('stats.query', {}, { timeoutMs: 2000 });
  assert.equal(response.t, 'stats', 'stats response type');
  return response.stats;
}

const results = [];
async function runScenario(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    const entry = { name, status: 'PASS', ms: Date.now() - started, ...detail };
    results.push(entry);
    console.log(`PASS ${name} (${entry.ms} ms)`);
    return entry;
  } catch (error) {
    const entry = { name, status: 'FAIL', ms: Date.now() - started, error: error instanceof Error ? error.stack : String(error) };
    results.push(entry);
    console.error(`FAIL ${name}: ${entry.error}`);
    process.exitCode = 1;
    return entry;
  }
}

// ---------------------------------------------------------------------------------------------
// 1. Full vertical: Native AgentLoop -> proxy tool -> authenticated pipe -> Gateway -> fake handler
//    -> canonical tool result -> second model call -> final text. Includes negative validation,
//    usage/cache durability, and canary absence.
// ---------------------------------------------------------------------------------------------
await runScenario('normal-vertical-and-isolation', async () => {
  const sessionId = 'p05-normal-1';
  const callId = 'call-p05-normal-1';
  const args = { message: 'hello-gateway' };
  const expected = { sessionId, attemptId: `${sessionId}:1`, callId, tool: PROXY_TOOL_NAME, args, turn: 1, step: 1 };
  const usage1 = FIXTURE_USAGE_1;
  const usage2 = FIXTURE_USAGE_2;
  const finalText = 'SPIKE_FINAL_OK';
  let gw, mediator, host, hostGateway;
  let statsAfterRun, statsAfterDuplicate, negativeChecks = [];
  try {
    gw = await startGateway({ policy: 'allow', expected, approvalTimeoutMs: 500 });
    mediator = await connectMediator(gw);

    // Unauthenticated/mistyped token must be rejected before any tool request can be accepted.
    const bad = new JsonPipeClient({ pipeName: gw.pipeName, token: '0'.repeat(gw.hostToken.length), role: 'host' });
    let rejectedAuth = false;
    try { await bad.connect(1500); } catch (error) { rejectedAuth = /authentication failed|closed before ready|rejected handshake/.test(error.message); }
    finally { bad.close(); }
    assert.equal(rejectedAuth, true, 'wrong token was not rejected');
    const statsAfterAuth = await queryStats(mediator);
    assert.equal(statsAfterAuth.unauthorizedPeers, 1);
    assert.equal(statsAfterAuth.handlerCalls, 0);

    // Forged calls over a valid connection: the gateway must reject every identity/tool/args mismatch.
    const probe = await connectHost(gw);
    const base = { tool: PROXY_TOOL_NAME, args, sessionId, attemptId: expected.attemptId, callId, rootCallId: callId, turn: 1, step: 1 };
    const negativeCases = [
      ['sessionId', { sessionId: 'p05-other-session' }, 'SESSION_MISMATCH'],
      ['callId', { callId: 'call-p05-forged', rootCallId: 'call-p05-forged' }, 'CALL_ID_MISMATCH'],
      ['attemptId', { attemptId: `${sessionId}:99` }, 'ATTEMPT_ID_MISMATCH'],
      ['tool', { tool: 'not_allowed_tool' }, 'TOOL_MISMATCH'],
      ['args mismatch', { args: { message: 'tampered' } }, 'ARGS_MISMATCH'],
      ['args shape', { args: { message: '' } }, 'INVALID_ARGS'],
    ];
    for (const [label, mutate, expectedCode] of negativeCases) {
      const response = await probe.request('tool.call', { ...base, ...mutate }, { timeoutMs: 2000 });
      assert.equal(response.ok, false, `forged ${label} must be rejected`);
      assert.equal(response.error?.code, expectedCode, `forged ${label} error code`);
      negativeChecks.push({ label, code: expectedCode });
    }
    probe.close();
    const statsBeforeRun = await queryStats(mediator);
    assert.equal(statsBeforeRun.handlerCalls, 0, 'rejected probes must never execute the handler');
    assert.equal(statsBeforeRun.rejectedCalls, negativeCases.length);

    const adapter = scripted('normal', async function* normalModel(_adapter, _options, callNo) {
      if (callNo === 1) { for (const chunk of toolCallChunks(callId, args, usage1)) yield chunk; return; }
      if (callNo === 2) { for (const chunk of textChunks(finalText, usage2)) yield chunk; return; }
      throw new Error(`normal fake model received unexpected call ${callNo}`);
    });
    hostGateway = await connectHost(gw);
    host = await createNativeHost({ adapter, gateway: hostGateway, adapterLabel: 'scripted-fake:normal' });
    const handle = await host.createAgent({ sessionId, cwd: CANARY_DIR });
    assert.equal(path.resolve(handle.agent.session.header.cwd), path.resolve(CANARY_DIR), 'session cwd must be the canary dir');
    host.sendPrompt(handle.agent, 'Call proxy_echo once with message hello-gateway, then answer with SPIKE_FINAL_OK.');
    await withTimeout(handle.agent.whenIdle(), 10_000, 'normal agent idle');
    assert.equal(handle.agent.status, 'idle');
    assert.equal(adapter.callCount, 2, 'fake model must be called exactly twice');
    assert.deepEqual(host.agentErrors, []);
    assert.deepEqual(host.trackerErrors, []);
    assert.equal(host.attempts.size, 1);
    const observedAttempt = host.attempts.get(callId);
    assert.deepEqual(observedAttempt, { callId, attemptId: expected.attemptId, sessionId, turn: 1, step: 1, source: 'agent/assistant-stream' });
    assert.equal(host.bridgeCalls.length, 1);
    assert.equal(host.bridgeCalls[0].ok, true);
    assert.equal(host.bridgeCalls[0].request.attemptId, expected.attemptId);
    assert.equal(host.bridgeCalls[0].request.callId, callId);

    const events = await handle.agent.session.readEvents();
    const assistants = events.filter(e => e.type === 'assistant/message').map(e => e.data);
    assert.equal(assistants.length, 2);
    assert.deepEqual(assistants[0].message.content, [{ type: 'tool-call', id: callId, name: PROXY_TOOL_NAME, arguments: JSON.stringify(args) }]);
    assert.equal(assistants[0].usage !== undefined, true, 'first usage sample must be durable');
    assert.deepEqual(assistants[0].usage, usage1);
    assert.deepEqual(assistants[1].message.content, [{ type: 'text', text: finalText }]);
    assert.deepEqual(assistants[1].usage, usage2);
    assert.deepEqual(events.filter(e => e.type === 'turn/end').map(e => e.data.reason), [{ kind: 'completed' }]);

    const toolCalls = events.filter(e => e.type === 'tool/call');
    assert.equal(toolCalls.length, 1);
    assert.deepEqual(toolCalls[0].data, { turn: 1, step: 1, callId, name: PROXY_TOOL_NAME, arguments: JSON.stringify(args) });
    const toolResults = events.filter(e => e.type === 'tool/result');
    assert.equal(toolResults.length, 1);
    const toolData = toolResults[0].data;
    assert.equal(toolData.turn, 1);
    assert.equal(toolData.step, 1);
    assert.equal(toolData.message.role, 'tool');
    assert.equal(toolData.message.toolCallId, callId);
    assert.deepEqual(toolData.message.source, { kind: 'tool', callId });
    assert.equal(toolData.message.isError, false);
    assert.equal(toolData.message.content.length, 1);
    assert.equal(toolData.message.content[0].type, 'text');
    const evidence = JSON.parse(toolData.message.content[0].text);
    assert.deepEqual(evidence, {
      ok: true,
      handler: 'fake:p05-echo-handler',
      echo: 'hello-gateway',
      callId,
      attemptId: expected.attemptId,
      turn: 1,
      step: 1,
      handlerCalls: 1,
      approval: 'not-required',
    });

    // The canonical tool message is the exact message the fake model sees on its second request.
    const first = adapter.captured[0].request;
    const second = adapter.captured[1].request;
    assert.deepEqual(first.messages.map(m => m.role), ['system', 'user']);
    assert.deepEqual(second.messages.map(m => m.role), ['system', 'user', 'assistant', 'tool']);
    assert.deepEqual(first.messages[0].content, [{ type: 'text', text: COMPLETE_SYSTEM_TEXT }]);
    assert.deepEqual(second.messages[0].content, [{ type: 'text', text: COMPLETE_SYSTEM_TEXT }]);
    assert.equal(first.system, undefined);
    assert.deepEqual(first.tools.map(t => t.name), [PROXY_TOOL_NAME]);
    assert.deepEqual(second.tools.map(t => t.name), [PROXY_TOOL_NAME]);
    assert.deepEqual(second.messages[2].content, [{ type: 'tool-call', id: callId, name: PROXY_TOOL_NAME, arguments: JSON.stringify(args) }]);
    const secondTool = second.messages.find(m => m.role === 'tool');
    assert.deepEqual(secondTool, toolData.message);
    assert.equal(secondTool.toolCallId, callId);
    assert.equal(secondTool.source.kind, 'tool');

    // Cache/token usage survives through the real durable assistant settlement and token-meter projections.
    const tokenState = host.root.sessionProjections.stateOf(handle.agent.session, 'tokenUsage');
    assert.deepEqual(tokenState, {
      totals: { uncachedInputTokens: 31, outputTokens: 11, cacheReadTokens: 75, cacheWriteTokens: 4 },
      last: { turn: 1, step: 2, buckets: { uncachedInputTokens: 20, outputTokens: 4, cacheReadTokens: 70, cacheWriteTokens: 1 } },
    });
    const snapshot = host.root.sessionProjections.getProjections(handle.agent.session, ['tokenUsage', 'contextPressure']);
    assert.deepEqual(snapshot.values.tokenUsage, tokenState.totals);
    assert.equal(snapshot.values.contextPressure.pressureTokens, 91); // 20 uncached + 70 cacheRead + 1 cacheWrite

    // Canary proof: the files exist under the session cwd, yet none of their text or extra tools/sections leak.
    const capturedJson = JSON.stringify(adapter.captured);
    const sessionJson = JSON.stringify(events);
    for (const [kind, canary] of Object.entries(CANARIES)) {
      assert.equal(capturedJson.includes(canary), false, `${kind} canary leaked into a model request`);
      assert.equal(sessionJson.includes(canary), false, `${kind} canary leaked into durable session events`);
    }
    assert.equal(capturedJson.includes('DeepSeek Harness'), false, 'fixed harness identity leaked into the request');

    statsAfterRun = await queryStats(mediator);
    assert.equal(statsAfterRun.handlerCalls, 1, 'gateway fake handler must execute exactly once');
    assert.equal(statsAfterRun.approvalsRequested, 0);
    assert.equal(statsAfterRun.pendingApprovals, 0);

    // A replay of the exact accepted call id must not execute the handler again.
    const duplicate = await connectHost(gw);
    const duplicateResponse = await duplicate.request('tool.call', base, { timeoutMs: 2000 });
    duplicate.close();
    assert.equal(duplicateResponse.ok, false);
    assert.equal(duplicateResponse.error?.code, 'DUPLICATE_CALL');
    statsAfterDuplicate = await queryStats(mediator);
    assert.equal(statsAfterDuplicate.handlerCalls, 1);
    assert.equal(statsAfterDuplicate.duplicateCallsRejected, 1);

    return {
      sessionId, attemptId: expected.attemptId, callId,
      gatewayPid: gw.pid,
      gatewayEvents: gw.events.map(e => e.event),
      adapterCallCount: adapter.callCount,
      handlerCalls: statsAfterRun.handlerCalls,
      blockedProbeChecks: negativeChecks,
      duplicateHandlerCalls: statsAfterDuplicate.handlerCalls,
      finalText,
      usageDurable: { first: usage1, second: usage2, totals: tokenState.totals, pressureTokens: 91 },
      canariesAbsent: true,
      mounted: host.mounted,
      dshVersion: host.dshVersion,
      providerId: PROVIDER_ID, modelId: MODEL_ID,
    };
  } finally {
    if (host) await host.dispose().catch(error => console.error('cleanup host:', error.message));
    hostGateway?.close();
    mediator?.close();
    if (gw) await gw.stop().catch(error => console.error('cleanup gateway:', error.message));
  }
});

// ---------------------------------------------------------------------------------------------
// 2. Cancel: fake stream hangs; agent.cancel -> whenIdle converges and nothing runs afterwards.
// ---------------------------------------------------------------------------------------------
await runScenario('cancel-hung-stream', async () => {
  const sessionId = 'p05-cancel-1';
  const expected = { sessionId, attemptId: `${sessionId}:1`, callId: 'call-p05-cancel-never', tool: PROXY_TOOL_NAME, args: { message: 'must-not-run' }, turn: 1, step: 1 };
  let gw, mediator, host, hostGateway;
  try {
    gw = await startGateway({ policy: 'allow', expected, approvalTimeoutMs: 500 });
    mediator = await connectMediator(gw);
    const adapter = scripted('cancel', async function* hangingModel(adapterThis, options, callNo) {
      if (callNo !== 1) throw new Error(`unexpected model call ${callNo} after cancellation`);
      adapterThis.started.resolve();
      if (!options.signal?.aborted) {
        await new Promise(resolve => options.signal?.addEventListener('abort', resolve, { once: true }));
      }
      throw options.signal?.reason ?? new Error('cancelled by test');
    });
    hostGateway = await connectHost(gw);
    host = await createNativeHost({ adapter, gateway: hostGateway, adapterLabel: 'scripted-fake:cancel' });
    const handle = await host.createAgent({ sessionId, cwd: CANARY_DIR });
    host.sendPrompt(handle.agent, 'This request should hang until cancelled.');
    await withTimeout(adapter.started.promise, 2000, 'cancel model stream start');
    assert.equal(handle.agent.status, 'running');
    handle.agent.cancel({ kind: 'user' });
    const cancelStartedAt = Date.now();
    await withTimeout(handle.agent.whenIdle(), 3000, 'cancel whenIdle convergence');
    const convergenceMs = Date.now() - cancelStartedAt;
    assert.equal(handle.agent.status, 'idle');
    await sleep(180); // grace period for any stray post-cancel work
    assert.equal(adapter.callCount, 1, 'cancelled agent must not issue a second model call');
    const events = await handle.agent.session.readEvents();
    assert.equal(events.some(e => e.type === 'tool/call'), false, 'cancelled agent must not log a tool call');
    assert.equal(events.some(e => e.type === 'tool/result'), false, 'cancelled agent must not log a tool result');
    assert.equal(events.some(e => e.type === 'assistant/message'), false, 'no visible assistant message was produced from an empty hung stream');
    const ends = events.filter(e => e.type === 'turn/end');
    assert.equal(ends.length, 1);
    assert.equal(ends[0].data.reason.kind, 'aborted');
    assert.equal(ends[0].data.reason.reason?.kind, 'user');
    const stats = await queryStats(mediator);
    assert.equal(stats.handlerCalls, 0);
    assert.equal(stats.toolRequests, 0);
    assert.equal(stats.approvalsRequested, 0);
    return {
      sessionId, gatewayPid: gw.pid, adapterCallCount: adapter.callCount, agentStatus: handle.agent.status,
      turnEndReason: ends[0].data.reason, handlerCalls: stats.handlerCalls, toolRequests: stats.toolRequests,
      convergenceMs,
    };
  } finally {
    if (host) await host.dispose().catch(error => console.error('cleanup host:', error.message));
    hostGateway?.close();
    mediator?.close();
    if (gw) await gw.stop().catch(error => console.error('cleanup gateway:', error.message));
  }
});

// ---------------------------------------------------------------------------------------------
// 3. owner-confirm: allow after zero-execution check; deny and timeout both zero-execute.
// ---------------------------------------------------------------------------------------------
async function runOwnerConfirm(mode) {
  const finalText = mode === 'allow' ? 'SPIKE_CONFIRMED_OK' : mode === 'deny' ? 'SPIKE_DENIED_HANDLED' : 'SPIKE_TIMEOUT_HANDLED';
  const expectedErrorCode = mode === 'allow' ? undefined : mode === 'deny' ? 'OWNER_DENIED' : 'OWNER_APPROVAL_TIMEOUT';
  const sessionId = `p05-owner-${mode}-1`;
  const callId = `call-p05-owner-${mode}-1`;
  const args = { message: `approval-${mode}` };
  const expected = { sessionId, attemptId: `${sessionId}:1`, callId, tool: PROXY_TOOL_NAME, args, turn: 1, step: 1 };
  let gw, mediator, host, hostGateway;
  try {
    gw = await startGateway({ policy: 'owner-confirm', expected, approvalTimeoutMs: mode === 'timeout' ? 450 : 2000 });
    mediator = await connectMediator(gw);
    const approvalState = { requests: 0, before: undefined, request: undefined, ack: undefined, error: undefined };
    const mediatorDone = deferred();
    mediator.on('notification', (message) => {
      if (message?.t !== 'approval.request') return;
      approvalState.requests += 1;
      approvalState.request = {
        approvalId: message.approvalId, callId: message.callId, attemptId: message.attemptId,
        tool: message.tool, args: message.args, timeoutMs: message.timeoutMs,
      };
      void (async () => {
        try {
          // Snapshot stats while the gateway is waiting on the mediator: handler must still be at zero.
          approvalState.before = await queryStats(mediator);
          if (mode === 'allow' || mode === 'deny') {
            approvalState.ack = await mediator.request('approval.decision', {
              approvalId: message.approvalId,
              decision: mode === 'allow' ? 'allow' : 'deny',
            }, { timeoutMs: 2000 });
          }
          // mode === 'timeout': deliberately never answer; gateway must time out and zero-execute.
        } catch (error) {
          approvalState.error = error instanceof Error ? error.message : String(error);
        } finally {
          mediatorDone.resolve();
        }
      })();
    });

    const adapter = scripted(`owner-${mode}`, async function* approvalModel(_adapter, _options, callNo) {
      if (callNo === 1) { for (const chunk of toolCallChunks(callId, args)) yield chunk; return; }
      if (callNo === 2) { for (const chunk of textChunks(finalText)) yield chunk; return; }
      throw new Error(`owner-confirm fake model received unexpected call ${callNo}`);
    });
    hostGateway = await connectHost(gw);
    host = await createNativeHost({ adapter, gateway: hostGateway, adapterLabel: `scripted-fake:owner-${mode}` });
    const handle = await host.createAgent({ sessionId, cwd: CANARY_DIR });
    host.sendPrompt(handle.agent, 'Call proxy_echo once, then answer with the final text.');
    await withTimeout(handle.agent.whenIdle(), 10_000, `owner-${mode} agent idle`);
    await withTimeout(mediatorDone.promise, 2000, `owner-${mode} mediator script settle`);
    assert.equal(approvalState.error, undefined, `mediator callback error: ${approvalState.error}`);
    assert.equal(approvalState.requests, 1);
    assert.equal(approvalState.request.callId, callId);
    assert.equal(approvalState.request.attemptId, expected.attemptId);
    assert.equal(approvalState.request.tool, PROXY_TOOL_NAME);
    assert.deepEqual(approvalState.request.args, args);
    assert.equal(approvalState.before?.handlerCalls, 0, 'handler executed before the owner decision');
    assert.equal(approvalState.before?.pendingApprovals, 1, 'approval should be pending during the mediator stats snapshot');
    if (mode !== 'timeout') {
      assert.equal(approvalState.ack?.t, 'approval.ack');
      assert.equal(approvalState.ack?.accepted, true);
    } else {
      assert.equal(approvalState.ack, undefined, 'timeout mode must not send a decision');
    }

    const stats = await queryStats(mediator);
    assert.equal(stats.pendingApprovals, 0);
    if (mode === 'allow') {
      assert.equal(stats.handlerCalls, 1);
      assert.equal(stats.approvalsRequested, 1);
      assert.equal(stats.approvalsAllowed, 1);
      assert.equal(stats.approvalsDenied, 0);
      assert.equal(stats.approvalsTimedOut, 0);
    } else if (mode === 'deny') {
      assert.equal(stats.handlerCalls, 0);
      assert.equal(stats.approvalsRequested, 1);
      assert.equal(stats.approvalsAllowed, 0);
      assert.equal(stats.approvalsDenied, 1);
      assert.equal(stats.approvalsTimedOut, 0);
    } else {
      assert.equal(stats.handlerCalls, 0);
      assert.equal(stats.approvalsRequested, 1);
      assert.equal(stats.approvalsAllowed, 0);
      assert.equal(stats.approvalsDenied, 0);
      assert.equal(stats.approvalsTimedOut, 1);
    }

    assert.equal(adapter.callCount, 2);
    assert.deepEqual(host.agentErrors, []);
    const events = await handle.agent.session.readEvents();
    const toolResults = events.filter(e => e.type === 'tool/result');
    assert.equal(toolResults.length, 1);
    const toolMessage = toolResults[0].data.message;
    assert.equal(toolMessage.role, 'tool');
    assert.equal(toolMessage.toolCallId, callId);
    assert.deepEqual(toolMessage.source, { kind: 'tool', callId });
    const toolText = toolMessage.content.filter(b => b.type === 'text').map(b => b.text).join('');
    const second = adapter.captured[1].request;
    const secondTool = second.messages.find(m => m.role === 'tool');
    assert.deepEqual(secondTool, toolMessage, 'canonical tool result must reach the second model request');
    if (mode === 'allow') {
      assert.equal(toolMessage.isError, false);
      assert.equal(host.bridgeCalls.length, 1);
      assert.equal(host.bridgeCalls[0].ok, true);
      assert.deepEqual(JSON.parse(toolText), {
        ok: true, handler: 'fake:p05-echo-handler', echo: `approval-${mode}`, callId,
        attemptId: expected.attemptId, turn: 1, step: 1, handlerCalls: 1, approval: 'allowed',
      });
    } else {
      assert.equal(toolMessage.isError, true, 'denied/timed-out tool call must be a canonical error tool result');
      assert.equal(toolText.includes(expectedErrorCode), true, `model-facing error must include ${expectedErrorCode}`);
      assert.equal(host.bridgeCalls.length, 1);
      assert.equal(host.bridgeCalls[0].ok, false);
      assert.equal(host.bridgeCalls[0].errorCode, expectedErrorCode);
    }
    const assistants = events.filter(e => e.type === 'assistant/message').map(e => e.data);
    assert.equal(assistants.length, 2);
    assert.deepEqual(assistants[1].message.content, [{ type: 'text', text: finalText }]);
    assert.deepEqual(events.filter(e => e.type === 'turn/end').map(e => e.data.reason), [{ kind: 'completed' }]);
    assert.equal(adapter.captured[1].request.messages.some(m => m.role === 'tool' && m.toolCallId === callId), true);

    return {
      mode, sessionId, attemptId: expected.attemptId,
      gatewayPid: gw.pid,
      handlerCallsBeforeDecision: approvalState.before.handlerCalls,
      pendingApprovalsBeforeDecision: approvalState.before.pendingApprovals,
      handlerCallsEnd: stats.handlerCalls,
      approvalsAllowed: stats.approvalsAllowed,
      approvalsDenied: stats.approvalsDenied,
      approvalsTimedOut: stats.approvalsTimedOut,
      toolResultIsError: toolMessage.isError,
      toolResultText: toolText.slice(0, 220),
      finalText,
      gatewayEvents: gw.events.map(e => e.event),
      adapterCallCount: adapter.callCount,
    };
  } finally {
    if (host) await host.dispose().catch(error => console.error('cleanup host:', error.message));
    hostGateway?.close();
    mediator?.close();
    if (gw) await gw.stop().catch(error => console.error('cleanup gateway:', error.message));
  }
}

await runScenario('owner-confirm-allow', async () => await runOwnerConfirm('allow'));
await runScenario('owner-confirm-deny', async () => await runOwnerConfirm('deny'));
await runScenario('owner-confirm-timeout', async () => await runOwnerConfirm('timeout'));

// ---------------------------------------------------------------------------------------------
// 4. Missing usage sample: represented as absent/unknown, never fabricated as measured zero.
// ---------------------------------------------------------------------------------------------
await runScenario('usage-missing-is-unknown', async () => {
  const sessionId = 'p05-usage-unknown-1';
  let host;
  try {
    const finalText = 'SPIKE_USAGE_UNKNOWN_OK';
    const adapter = scripted('usage-missing', async function* noUsageModel(_adapter, _options, callNo) {
      if (callNo !== 1) throw new Error(`usage-missing fake model received unexpected call ${callNo}`);
      for (const chunk of textChunks(finalText)) yield chunk; // deliberately no `usage` chunk
    });
    host = await createNativeHost({ adapter, gateway: undefined, adapterLabel: 'scripted-fake:usage-missing' });
    const handle = await host.createAgent({ sessionId, cwd: CANARY_DIR });
    host.sendPrompt(handle.agent, 'Answer with SPIKE_USAGE_UNKNOWN_OK and report no provider usage.');
    await withTimeout(handle.agent.whenIdle(), 5000, 'usage-missing agent idle');
    assert.equal(adapter.callCount, 1);
    const events = await handle.agent.session.readEvents();
    const assistants = events.filter(e => e.type === 'assistant/message').map(e => e.data);
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0].usage, undefined, 'missing adapter usage must stay absent');
    assert.deepEqual(assistants[0].message.content, [{ type: 'text', text: finalText }]);
    const tokenState = host.root.sessionProjections.stateOf(handle.agent.session, 'tokenUsage');
    assert.deepEqual(tokenState, {
      totals: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      last: null,
    });
    const pressure = host.root.tokenMeter.contextPressure(handle.agent.session);
    assert.deepEqual(pressure, {}, 'missing usage must not produce a measured pressure number');
    const pressureView = host.root.sessionProjections.getProjections(handle.agent.session, ['contextPressure']).values.contextPressure;
    assert.equal(Object.hasOwn(pressureView, 'pressureTokens'), false);
    assert.deepEqual(events.filter(e => e.type === 'turn/end').map(e => e.data.reason), [{ kind: 'completed' }]);
    return {
      sessionId, finalText, usage: 'absent', tokenUsageLast: tokenState.last, tokenMeterContextPressure: pressure,
      interpretation: 'missing sample represented by absence (last=null, no pressureTokens), not a fabricated measured zero',
      adapterCallCount: adapter.callCount,
    };
  } finally {
    if (host) await host.dispose().catch(error => console.error('cleanup host:', error.message));
  }
});

// --- Report ---------------------------------------------------------------------------------
const report = {
  spike: 'P0-5 minimal vertical native-host/gateway/tool/approval/cancel spike',
  generatedAt: new Date().toISOString(),
  runtime: {
    electron: process.versions.electron ?? null,
    node: process.versions.node,
    chrome: process.versions.chrome ?? null,
    dshInstalledVersion: '0.3.0-rc.4',
    dshPackagesDir: 'env:P05_DSH_PACKAGES_DIR (installed DSH packages)',
    runMode: 'Electron executable with ELECTRON_RUN_AS_NODE=1',
  },
  isolation: {
    dshHomeRedirectedTo: 'relative:.empty-dsh-home',
    canaryCwd: 'relative:canary-cwd',
    canaries: Object.keys(CANARIES),
    notMounted: ['profile', 'credentials', 'real model adapters', 'llm-retry', 'compaction', 'filesystem/fs tools', 'network/web tools', 'MCP', 'skills', 'agent-instructions (AGENTS)', 'user-approval UI', 'terminal/shell', 'http/webserver', 'telemetry'],
    realComposition: ['dsh-llm', 'dsh-session-store', 'dsh-session-data-persisted (no persistence backend => memory)', 'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-registry-native', 'dsh-agent', 'dsh-agent-loop', 'dsh-token-meter'],
    fakeParts: ['Scripted LlmAdapter', 'fake model script', 'complete system prompt text', 'proxy_echo declaration/body', 'Host Gateway worker + fake handler', 'test approval mediator', 'in-memory IPC tokens'],
  },
  allPassed: results.length === 6
    && results.every(r => r.status === 'PASS')
    && ['normal-vertical-and-isolation', 'cancel-hung-stream', 'owner-confirm-allow', 'owner-confirm-deny', 'owner-confirm-timeout', 'usage-missing-is-unknown']
      .every(name => results.some(r => r.name === name && r.status === 'PASS')),
  results,
};
fs.writeFileSync(path.join(HERE, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log('\n=== P0-5 RESULT ===');
for (const result of results) {
  if (result.status === 'PASS') console.log(`PASS ${result.name}`);
  else console.log(`FAIL ${result.name}`);
}
console.log(`allPassed=${report.allPassed} scenarios=${results.length}`);
if (!report.allPassed) process.exitCode = 1;
