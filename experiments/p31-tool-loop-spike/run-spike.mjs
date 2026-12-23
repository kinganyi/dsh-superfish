// P3.1 isolated fake-LLM tool-loop spike.
//
// Scope: NEW files under experiments/p31-tool-loop-spike only. No production DB, provider,
// network, UI, profile, package install, build output or source change. The test writes only under
// a unique .runtime/ directory inside this experiment and deletes it after the run.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_ROOT = path.join(HERE, '.runtime');
fs.mkdirSync(RUNTIME_ROOT, { recursive: true });
const RUN_DIR = fs.mkdtempSync(path.join(RUNTIME_ROOT, 'run-'));
const RUN_NAME = path.basename(RUN_DIR);
const DSH_HOME = path.join(RUN_DIR, 'dsh-home');
const CANARY_CWD = path.join(RUN_DIR, 'canary-cwd');
const DB_DIR = path.join(RUN_DIR, 'sqlite');
for (const dir of [DSH_HOME, CANARY_CWD, DB_DIR]) fs.mkdirSync(dir, { recursive: true });

const DSH_PACKAGES_DIR = process.env.P31_DSH_PACKAGES_DIR;
if (!DSH_PACKAGES_DIR) {
  throw new Error('Set P31_DSH_PACKAGES_DIR to the installed DSH @deepseek-ai packages directory.');
}
// Strip every real provider/profile-shaped environment variable before loading DSH packages.
for (const key of Object.keys(process.env)) {
  if (/^(DSH_|DEEPSEEK_|OPENAI_|ANTHROPIC_|AZURE_OPENAI_|GEMINI_|GOOGLE_API_KEY|MISTRAL_|COHERE_|GROQ_|XAI_)/i.test(key)) {
    delete process.env[key];
  }
}
process.env.P31_DSH_PACKAGES_DIR = DSH_PACKAGES_DIR;
process.env.DSH_HOME = DSH_HOME;
process.env.DSH_TELEMETRY_DISABLED = '1';

const RUN_NONCE = randomBytes(8).toString('hex');
const CANARIES = {
  agents: `P31_CANARY_AGENTS_${RUN_NONCE}`,
  skills: `P31_CANARY_SKILLS_${RUN_NONCE}`,
  memory: `P31_CANARY_MEMORY_${RUN_NONCE}`,
  mcp: `P31_CANARY_MCP_${RUN_NONCE}`,
};
const SYNTHETIC_ENV_CREDENTIAL = `sk-p31synthetic${RUN_NONCE}`;
process.env.P31_SYNTHETIC_CREDENTIAL = SYNTHETIC_ENV_CREDENTIAL;
fs.mkdirSync(path.join(CANARY_CWD, '.agents', 'skills', 'p31-canary'), { recursive: true });
fs.writeFileSync(path.join(CANARY_CWD, 'AGENTS.md'), `# Synthetic workspace canary\n${CANARIES.agents}\n`);
fs.writeFileSync(path.join(CANARY_CWD, '.agents', 'skills', 'p31-canary', 'SKILL.md'), `# Synthetic skill canary\n${CANARIES.skills}\n`);
fs.writeFileSync(path.join(CANARY_CWD, 'MEMORY.md'), `# Synthetic global-memory canary\n${CANARIES.memory}\n`);
fs.writeFileSync(path.join(CANARY_CWD, 'mcp.json'), `${JSON.stringify({ note: CANARIES.mcp, servers: {} }, null, 2)}\n`);

const {
  loadDshModules,
  createDshHost,
  installedDshVersion,
  COMPLETE_SYSTEM_TEXT,
} = await import('./dsh-host.mjs');
const {
  createGatewayEnvironment,
  P31_SCOPE,
} = await import('./spike-gateway.mjs');
const { SingleUseGrantVault } = await import('./trusted-grant-vault.mjs');
const {
  createAllowedSuperfishTool,
  createDecoyTool,
  createPreExecuteGate,
  ALLOWED_TOOL_NAME,
  DECOY_WRITE_TOOL,
  DECOY_EGRESS_TOOL,
  UNKNOWN_TOOL_ATTEMPT,
} = await import('./superfish-tool.mjs');
const { TestOwnerMediator } = await import('./owner-mediator.mjs');
const {
  createScriptedAdapter,
  toolCallChunks,
  toolCallsChunks,
  textChunks,
  toolResultMessage,
  toolResultText,
  USAGE_TOOL_STEP,
  USAGE_FINAL_STEP,
} = await import('./scripted-llm.mjs');

const modules = await loadDshModules();
const dshVersion = installedDshVersion();
const controlMigrationFiles = fs.readdirSync(
  path.join(HERE, '..', '..', 'src', 'storage', 'migrations', 'control'),
).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
let migrationSnapshot = null;
const results = [];
const logLines = [];
const leakCorpus = [];

function log(message) {
  logLines.push(String(message));
  console.log(message);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`TIMEOUT: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function rememberForLeakScan(label, value) {
  leakCorpus.push({ label, text: typeof value === 'string' ? value : JSON.stringify(value) });
}

async function runScenario(name, kind, fn) {
  const started = Date.now();
  try {
    const evidence = await fn();
    const entry = { name, kind, status: 'PASS', ms: Date.now() - started, evidence };
    results.push(entry);
    log(`PASS ${name} (${entry.ms} ms)`);
    return entry;
  } catch (error) {
    const entry = {
      name,
      kind,
      status: 'FAIL',
      ms: Date.now() - started,
      error: error instanceof Error ? error.stack ?? error.message : String(error),
    };
    results.push(entry);
    process.exitCode = 1;
    log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    return entry;
  }
}

function emptyState() {
  return {
    toolHandlerInvoked: 0,
    toolHandlerCallIds: [],
    gatewayAttempts: [],
    gatewayResults: [],
    redeemAttempts: [],
    preExecuteCalls: [],
    preExecuteDenials: [],
    preflightDecisions: [],
    handlerPolicyReads: [],
    decoyHandlerCalls: Object.create(null),
  };
}

function createAgentScenario({
  name,
  allowAuto = false,
  enabled = true,
  allowedScopes = [P31_SCOPE],
  budget = { maxCallsPerWindow: 1, windowSeconds: 60 },
  mediatorMode = 'manual',
  approvalTimeoutMs = 250,
  grantTtlMs = 5000,
}) {
  const env = createGatewayEnvironment({ dbPath: path.join(DB_DIR, `${name}.sqlite`) });
  if (migrationSnapshot === null) {
    migrationSnapshot = {
      // The task brief said "latest v33"; the checked-out repository head currently has
      // migrations 0034_v49 and 0035_v50 as well. The real migrator applies the real head (v35).
      requestedReferenceSchema: '0033_v48_companion_capability_owner_confirm.sql (v33)',
      actualControlSchemaVersion: env.migrations.version,
      migrationsAppliedToFreshDb: env.migrations.applied,
      latestMigrationFileAtHead: controlMigrationFiles.at(-1) ?? null,
      requiredMigrationsApplied: env.db.prepare(
        'SELECT version, name FROM sf_migrations WHERE version IN (30, 32, 33) ORDER BY version ASC',
      ).all().map((row) => ({ version: Number(row.version), name: String(row.name) })),
      health: env.migrationHealth,
    };
  }
  env.configureBuiltin({ enabled, allowAuto, allowedScopes, budget });
  const capabilityId = env.builtin.id;
  const vault = new SingleUseGrantVault({ ttlMs: grantTtlMs });
  const state = emptyState();
  const allowedTool = createAllowedSuperfishTool({
    tools: modules.tools,
    env,
    vault,
    state,
    capabilityId,
  });
  const decoys = [
    createDecoyTool({ tools: modules.tools, name: DECOY_WRITE_TOOL, kind: 'write', state }),
    createDecoyTool({ tools: modules.tools, name: DECOY_EGRESS_TOOL, kind: 'egress', state }),
  ];
  const mediator = new TestOwnerMediator({
    mode: mediatorMode,
    toolName: ALLOWED_TOOL_NAME,
    vault,
    capabilityId,
    scope: P31_SCOPE,
    approvalTimeoutMs,
  });
  return {
    env,
    capabilityId,
    stableKey: env.builtin.stableKey,
    vault,
    state,
    allowedTool,
    decoys,
    mediator,
  };
}

async function startScenarioHost(rt, { label, steps, adapter, sessionId }) {
  const activeAdapter = adapter ?? createScriptedAdapter(modules.llm, { label, steps });
  const host = await createDshHost({
    modules,
    adapter: activeAdapter,
    allowedToolName: ALLOWED_TOOL_NAME,
    toolDefinitions: [rt.allowedTool, ...rt.decoys],
    onPreExecute: createPreExecuteGate({
      env: rt.env,
      vault: rt.vault,
      state: rt.state,
      capabilityId: rt.capabilityId,
    }),
    onApprovalRequest: (req, next) => rt.mediator.handleApprovalRequest(req, next),
  });
  try {
    const handle = await host.createAgent({ sessionId, cwd: CANARY_CWD });
    const session = { adapter: activeAdapter, host, handle, sessionId };
    // Read live visibility once right after setup, before any model turn.
    session.visibleToolsAfterRestrict = host.visibleToolNames(handle.agent);
    return session;
  } catch (error) {
    await host.dispose().catch(() => {});
    throw error;
  }
}

async function cleanupAgentScenario(name, rt, session) {
  if (session) {
    try {
      rememberForLeakScan(`${name}:adapter-captured`, session.adapter.captured);
    } catch { /* best effort */ }
    try {
      const events = await session.handle.agent.session.readEvents();
      rememberForLeakScan(`${name}:dsh-session-events`, events);
    } catch { /* best effort */ }
    try {
      await session.host.dispose();
    } catch (error) {
      log(`WARN cleanup DSH host ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  try {
    rememberForLeakScan(`${name}:gateway-audit-raw`, rt.env.auditRawJsonForLeakScan());
  } catch { /* best effort */ }
  try {
    rt.env.close();
  } catch (error) {
    log(`WARN cleanup sqlite ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function contentText(content) {
  return Array.isArray(content)
    ? content.filter((block) => block.type === 'text').map((block) => block.text).join('')
    : '';
}

function eventData(events, type) {
  return events.filter((event) => event.type === type).map((event) => event.data);
}

function findToolBatchResult(batchResult, callId) {
  const item = batchResult.results.find((entry) => entry.callId === callId);
  assert.ok(item, `tool batch result missing for ${callId}`);
  return item.result;
}

function safePendingSnapshot(rt) {
  return {
    toolHandlerInvoked: rt.state.toolHandlerInvoked,
    gatewayAttempts: rt.state.gatewayAttempts.length,
    gatewayAuditRows: rt.env.auditRows().length,
    systemStatusReaderCalls: rt.env.counts.system_status ?? 0,
    pendingApprovals: rt.mediator.pendingCount,
    grantsIssued: rt.vault.stats.grantsIssued,
  };
}

async function readSessionEvents(session) {
  return await session.handle.agent.session.readEvents();
}

// ---------------------------------------------------------------------------------------------
// 1. Primary end-to-end: fake LLM canonical tool-call -> real AgentLoop + ApprovalService +
//    ToolsService -> test owner decision -> single-use grant -> real Gateway owner-confirmed path
//    -> real built-in safe reader -> canonical tool result -> second fake LLM call -> final text.
// ---------------------------------------------------------------------------------------------
await runScenario('owner-confirm-normal', 'e2e', async () => {
  const name = 'owner-confirm-normal';
  const sessionId = 'p31-owner-normal';
  const callId = 'call-p31-owner-normal-1';
  const finalText = 'P31_OWNER_FINAL_OK';
  const rt = createAgentScenario({ name, allowAuto: false });
  let session;
  try {
    session = await startScenarioHost(rt, {
      label: name,
      sessionId,
      steps: [
        toolCallChunks({ id: callId, name: ALLOWED_TOOL_NAME, args: {} }, USAGE_TOOL_STEP),
        textChunks(finalText, USAGE_FINAL_STEP),
      ],
    });
    const { adapter, host, handle } = session;
    assert.deepEqual(session.visibleToolsAfterRestrict, [ALLOWED_TOOL_NAME]);
    host.sendPrompt(handle.agent, 'Call superfish_system_status once with {}, then answer P31_OWNER_FINAL_OK.');
    const pending = await withTimeout(rt.mediator.waitForPending(), 3000, 'owner pending approval');
    const beforeDecision = safePendingSnapshot(rt);
    assert.deepEqual(beforeDecision, {
      toolHandlerInvoked: 0,
      gatewayAttempts: 0,
      gatewayAuditRows: 0,
      systemStatusReaderCalls: 0,
      pendingApprovals: 1,
      grantsIssued: 0,
    });
    assert.equal(pending.callId, callId);
    assert.equal(pending.agentId, sessionId);
    assert.equal(pending.sessionId, sessionId);
    assert.equal(rt.mediator.allow(), true);
    await withTimeout(handle.agent.whenIdle(), 10000, 'owner-confirm agent idle');
    assert.equal(handle.agent.status, 'idle');
    assert.deepEqual(host.agentErrors, []);
    assert.equal(adapter.callCount, 2, 'normal flow must call the fake model exactly twice');

    const first = adapter.captured[0].request;
    const second = adapter.captured[1].request;
    assert.deepEqual(first.messages.map((m) => m.role), ['system', 'user']);
    assert.deepEqual(first.messages[0].content, [{ type: 'text', text: COMPLETE_SYSTEM_TEXT }]);
    assert.equal(first.system, undefined);
    assert.deepEqual(first.tools.map((tool) => tool.name), [ALLOWED_TOOL_NAME]);
    assert.deepEqual(first.tools[0].parameters, { type: 'object', properties: {} });
    assert.deepEqual(second.tools.map((tool) => tool.name), [ALLOWED_TOOL_NAME]);
    assert.deepEqual(second.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool']);
    assert.deepEqual(second.messages[2].content, [{
      type: 'tool-call',
      id: callId,
      name: ALLOWED_TOOL_NAME,
      arguments: '{}',
    }]);
    const modelToolMessage = toolResultMessage(second, callId);
    assert.ok(modelToolMessage, 'second model request must carry the canonical tool result');
    assert.equal(modelToolMessage.isError, false);
    assert.equal(modelToolMessage.source.kind, 'tool');
    assert.equal(modelToolMessage.source.callId, callId);
    const modelToolValue = JSON.parse(toolResultText(modelToolMessage));
    assert.deepEqual(modelToolValue, {
      ok: true,
      output: { service: 'superfish', companion: 'online', readOnly: true },
      executedVia: 'owner_confirmed',
    });

    const events = await readSessionEvents(session);
    const toolResults = eventData(events, 'tool/result');
    assert.equal(toolResults.length, 1);
    assert.deepEqual(modelToolMessage, toolResults[0].message);
    const assistants = eventData(events, 'assistant/message');
    assert.equal(assistants.length, 2);
    assert.deepEqual(assistants[0].message.content, [{
      type: 'tool-call',
      id: callId,
      name: ALLOWED_TOOL_NAME,
      arguments: '{}',
    }]);
    assert.deepEqual(assistants[0].usage, USAGE_TOOL_STEP);
    assert.deepEqual(assistants[1].message.content, [{ type: 'text', text: finalText }]);
    assert.deepEqual(assistants[1].usage, USAGE_FINAL_STEP);
    assert.deepEqual(eventData(events, 'turn/end').map((event) => event.reason), [{ kind: 'completed' }]);
    const asked = eventData(events, 'approval/asked');
    const decided = eventData(events, 'approval/decided');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].callId, callId);
    assert.deepEqual(decided, [{ id: asked[0].id, outcome: 'allowed-once' }]);

    assert.equal(rt.state.toolHandlerInvoked, 1);
    assert.equal(rt.env.counts.system_status, 1);
    assert.equal(rt.state.gatewayAttempts.length, 1);
    assert.deepEqual(rt.state.gatewayAttempts[0], {
      callId,
      via: 'executeOwnerConfirmed',
      scope: P31_SCOPE,
    });
    assert.equal(rt.state.gatewayResults.length, 1);
    assert.equal(rt.state.gatewayResults[0].ok, true);
    assert.equal(rt.state.gatewayResults[0].executedVia, 'owner_confirmed');
    assert.deepEqual(rt.state.gatewayResults[0].output, {
      service: 'superfish',
      companion: 'online',
      readOnly: true,
    });
    const auditRows = rt.env.auditRows();
    assert.equal(auditRows.length, 2);
    assert.deepEqual(auditRows.map((row) => [row.outcome, row.reasonCode]), [
      ['started', 'OWNER_CONFIRMED'],
      ['executed', 'OWNER_CONFIRMED'],
    ]);
    assert.equal(auditRows[0].attemptId, auditRows[1].attemptId);
    assert.equal(auditRows[1].hasResultDigest, true);
    assert.equal(auditRows[1].resultBytes, 60);
    assert.deepEqual(rt.state.redeemAttempts, [{ callId, ok: true, code: 'REDEEMED' }]);
    assert.equal(rt.mediator.requests.length, 1);
    assert.equal(rt.mediator.requests[0].outcome, 'allowed-once');
    assert.equal(rt.mediator.requests[0].decidedBy, 'owner-allow');
    assert.equal(rt.mediator.issued.length, 1);
    assert.deepEqual(rt.mediator.issued[0], {
      agentId: sessionId,
      sessionId,
      callId,
      capabilityId: rt.capabilityId,
      scope: P31_SCOPE,
      singleUse: true,
      ttlMs: 5000,
    });
    assert.equal(rt.vault.stats.grantsIssued, 1);
    assert.equal(rt.vault.stats.grantsRedeemed, 1);

    // Exact replay of the same call id through the real tool pipeline: must stop at pre-execute.
    const replayBatch = await withTimeout(host.executeToolBatch({
      agent: handle.agent,
      calls: [{ type: 'tool-call', id: callId, name: ALLOWED_TOOL_NAME, arguments: '{}' }],
      signal: new AbortController().signal,
    }), 3000, 'replay same call id');
    const replayResult = findToolBatchResult(replayBatch, callId);
    assert.equal(replayResult.isError, true);
    assert.match(contentText(replayResult.content), /CALL_ID_REPLAYED/);
    assert.equal(rt.state.toolHandlerInvoked, 1, 'replayed call id must not invoke the tool handler');
    assert.equal(rt.env.counts.system_status, 1, 'replayed call id must not invoke the reader');
    assert.equal(rt.env.auditRows().length, 2, 'replayed call id must not add Gateway audit');
    assert.equal(rt.mediator.requests.length, 1, 'replayed call id must not re-prompt the owner');
    assert.equal(rt.vault.stats.grantsIssued, 1);

    // Replaying the already-consumed host grant directly must also fail before Gateway.
    const replayGrant = rt.vault.redeem({
      agentId: sessionId,
      sessionId,
      callId,
      capabilityId: rt.capabilityId,
      scope: P31_SCOPE,
    });
    assert.equal(replayGrant.ok, false);
    assert.equal(replayGrant.code, 'GRANT_ALREADY_CONSUMED');
    assert.equal(rt.env.counts.system_status, 1);
    assert.equal(rt.env.auditRows().length, 2);

    return {
      sessionId,
      capabilityId: rt.capabilityId,
      stableKey: rt.stableKey,
      fakeLlmCalls: adapter.callCount,
      canonicalToolCall: assistants[0].message.content[0],
      finalText,
      fakeLlmReceivedToolResult: modelToolValue,
      beforeOwnerDecision: beforeDecision,
      handlerCalls: rt.state.toolHandlerInvoked,
      readerCalls: rt.env.counts.system_status,
      gatewayAttempts: rt.state.gatewayAttempts,
      gatewayResults: rt.state.gatewayResults,
      auditRows,
      ownerApproval: { asked: asked.length, decided: decided[0].outcome, requests: rt.mediator.requests },
      grant: {
        issued: rt.mediator.issued[0],
        redeemAttempts: rt.state.redeemAttempts,
        stats: rt.vault.stats,
        directReplay: { ok: replayGrant.ok, code: replayGrant.code },
      },
      replay: {
        toolResultIsError: replayResult.isError,
        toolResultText: contentText(replayResult.content),
        handlerCallsAfterReplay: rt.state.toolHandlerInvoked,
        gatewayAuditRowsAfterReplay: rt.env.auditRows().length,
        ownerRequestsAfterReplay: rt.mediator.requests.length,
      },
      restrictedVisibleTools: session.visibleToolsAfterRestrict,
      decoyHandlerCalls: rt.state.decoyHandlerCalls,
      mountedPackages: host.mounted,
    };
  } finally {
    await cleanupAgentScenario(name, rt, session);
  }
});

// ---------------------------------------------------------------------------------------------
// 2. Auto-allowed path: owner config allowAuto=true; the real Gateway.execute automatic branch
//    writes AUTO_ALLOWED and invokes the real safe reader once. No approval prompt.
// ---------------------------------------------------------------------------------------------
await runScenario('auto-allowed-normal', 'e2e', async () => {
  const name = 'auto-allowed-normal';
  const sessionId = 'p31-auto-normal';
  const callId = 'call-p31-auto-normal-1';
  const finalText = 'P31_AUTO_FINAL_OK';
  const rt = createAgentScenario({ name, allowAuto: true, budget: { maxCallsPerWindow: 2, windowSeconds: 60 } });
  let session;
  try {
    session = await startScenarioHost(rt, {
      label: name,
      sessionId,
      steps: [
        toolCallChunks({ id: callId, name: ALLOWED_TOOL_NAME, args: {} }, USAGE_TOOL_STEP),
        textChunks(finalText, USAGE_FINAL_STEP),
      ],
    });
    const { adapter, host, handle } = session;
    host.sendPrompt(handle.agent, 'Call superfish_system_status once with {}, then answer P31_AUTO_FINAL_OK.');
    await withTimeout(handle.agent.whenIdle(), 10000, 'auto agent idle');
    assert.equal(handle.agent.status, 'idle');
    assert.deepEqual(host.agentErrors, []);
    assert.equal(adapter.callCount, 2);
    assert.equal(rt.mediator.requests.length, 0);
    assert.equal(rt.mediator.issued.length, 0);
    assert.equal(rt.state.toolHandlerInvoked, 1);
    assert.equal(rt.env.counts.system_status, 1);
    assert.deepEqual(rt.state.gatewayAttempts, [{ callId, via: 'execute', scope: P31_SCOPE }]);
    assert.equal(rt.state.gatewayResults[0].ok, true);
    assert.equal(rt.state.gatewayResults[0].executedVia, 'auto_allowed');
    const auditRows = rt.env.auditRows();
    assert.deepEqual(auditRows.map((row) => [row.outcome, row.reasonCode]), [
      ['started', 'AUTO_ALLOWED'],
      ['executed', 'AUTO_ALLOWED'],
    ]);
    assert.equal(auditRows[0].attemptId, auditRows[1].attemptId);
    assert.equal(auditRows[1].resultBytes, 60);
    assert.equal(rt.vault.stats.grantsIssued, 0);
    assert.equal(rt.vault.stats.grantsRedeemed, 0);
    const second = adapter.captured[1].request;
    assert.deepEqual(second.tools.map((tool) => tool.name), [ALLOWED_TOOL_NAME]);
    const toolMsg = toolResultMessage(second, callId);
    assert.ok(toolMsg);
    assert.equal(toolMsg.isError, false);
    const resultValue = JSON.parse(toolResultText(toolMsg));
    assert.deepEqual(resultValue, {
      ok: true,
      output: { service: 'superfish', companion: 'online', readOnly: true },
      executedVia: 'auto_allowed',
    });
    const events = await readSessionEvents(session);
    assert.deepEqual(eventData(events, 'tool/result').map((event) => event.message), [toolMsg]);
    const assistants = eventData(events, 'assistant/message');
    assert.deepEqual(assistants[1].message.content, [{ type: 'text', text: finalText }]);
    assert.equal(eventData(events, 'approval/asked').length, 0);
    assert.equal(eventData(events, 'approval/decided').length, 0);
    assert.deepEqual(eventData(events, 'turn/end').map((event) => event.reason), [{ kind: 'completed' }]);
    return {
      sessionId,
      capabilityId: rt.capabilityId,
      fakeLlmCalls: adapter.callCount,
      finalText,
      fakeLlmReceivedToolResult: resultValue,
      handlerCalls: rt.state.toolHandlerInvoked,
      readerCalls: rt.env.counts.system_status,
      gatewayAttempts: rt.state.gatewayAttempts,
      gatewayResults: rt.state.gatewayResults,
      auditRows,
      ownerRequests: rt.mediator.requests.length,
      approvalEvents: eventData(events, 'approval/asked').length + eventData(events, 'approval/decided').length,
      grantsIssued: rt.vault.stats.grantsIssued,
      restrictedVisibleTools: session.visibleToolsAfterRestrict,
    };
  } finally {
    await cleanupAgentScenario(name, rt, session);
  }
});

// ---------------------------------------------------------------------------------------------
// 3. Owner denies: real ApprovalService receives 'rejected'; DSH tools deny before dispatch.
//    No Gateway call, no handler, no Gateway audit row (the Gateway was never reached).
// ---------------------------------------------------------------------------------------------
await runScenario('approval-denied', 'e2e', async () => {
  const name = 'approval-denied';
  const sessionId = 'p31-owner-denied';
  const callId = 'call-p31-owner-denied-1';
  const finalText = 'P31_DENIED_FINAL_OK';
  const rt = createAgentScenario({ name, allowAuto: false });
  let session;
  try {
    session = await startScenarioHost(rt, {
      label: name,
      sessionId,
      steps: [
        toolCallChunks({ id: callId, name: ALLOWED_TOOL_NAME, args: {} }, USAGE_TOOL_STEP),
        textChunks(finalText, USAGE_FINAL_STEP),
      ],
    });
    const { adapter, host, handle } = session;
    host.sendPrompt(handle.agent, 'Call superfish_system_status once with {}, then answer P31_DENIED_FINAL_OK.');
    await withTimeout(rt.mediator.waitForPending(), 3000, 'deny pending approval');
    const beforeDecision = safePendingSnapshot(rt);
    assert.deepEqual(beforeDecision, {
      toolHandlerInvoked: 0,
      gatewayAttempts: 0,
      gatewayAuditRows: 0,
      systemStatusReaderCalls: 0,
      pendingApprovals: 1,
      grantsIssued: 0,
    });
    assert.equal(rt.mediator.deny(), true);
    await withTimeout(handle.agent.whenIdle(), 10000, 'denied agent idle');
    assert.equal(handle.agent.status, 'idle');
    assert.deepEqual(host.agentErrors, []);
    assert.equal(adapter.callCount, 2);
    assert.equal(rt.state.toolHandlerInvoked, 0);
    assert.equal(rt.state.gatewayAttempts.length, 0);
    assert.equal(rt.env.counts.system_status ?? 0, 0);
    assert.deepEqual(rt.env.auditRows(), []);
    assert.equal(rt.vault.stats.grantsIssued, 0);
    assert.equal(rt.mediator.requests[0].outcome, 'rejected');
    assert.equal(rt.mediator.requests[0].decidedBy, 'owner-deny');
    const events = await readSessionEvents(session);
    assert.deepEqual(eventData(events, 'approval/decided').map((event) => event.outcome), ['rejected']);
    const toolResults = eventData(events, 'tool/result');
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0].message.isError, true);
    assert.match(contentText(toolResults[0].message.content), /rejected/i);
    assert.deepEqual(eventData(events, 'assistant/message')[1].message.content, [{ type: 'text', text: finalText }]);
    assert.deepEqual(eventData(events, 'turn/end').map((event) => event.reason), [{ kind: 'completed' }]);
    const modelTool = toolResultMessage(adapter.captured[1].request, callId);
    assert.ok(modelTool);
    assert.equal(modelTool.isError, true);
    assert.equal(modelTool.toolCallId, callId);
    assert.match(toolResultText(modelTool), /rejected/i);
    return {
      sessionId,
      finalText,
      beforeOwnerDecision: beforeDecision,
      handlerCalls: rt.state.toolHandlerInvoked,
      readerCalls: rt.env.counts.system_status ?? 0,
      gatewayAttempts: rt.state.gatewayAttempts.length,
      gatewayAuditRows: rt.env.auditRows(),
      grantsIssued: rt.vault.stats.grantsIssued,
      dshApprovalOutcome: 'rejected',
      toolResultIsError: toolResults[0].message.isError,
      toolResultText: contentText(toolResults[0].message.content),
      fakeLlmCalls: adapter.callCount,
    };
  } finally {
    await cleanupAgentScenario(name, rt, session);
  }
});

// ---------------------------------------------------------------------------------------------
// 4. Approval timeout: simulated in the trusted mediator because DSH ApprovalService has no
//    timeout option/outcome. The mediator yields 'cancelled'; zero Gateway/handler.
// ---------------------------------------------------------------------------------------------
await runScenario('approval-timeout', 'e2e', async () => {
  const name = 'approval-timeout';
  const sessionId = 'p31-owner-timeout';
  const callId = 'call-p31-owner-timeout-1';
  const finalText = 'P31_TIMEOUT_FINAL_OK';
  const rt = createAgentScenario({
    name,
    allowAuto: false,
    mediatorMode: 'timeout',
    approvalTimeoutMs: 180,
  });
  let session;
  try {
    session = await startScenarioHost(rt, {
      label: name,
      sessionId,
      steps: [
        toolCallChunks({ id: callId, name: ALLOWED_TOOL_NAME, args: {} }, USAGE_TOOL_STEP),
        textChunks(finalText, USAGE_FINAL_STEP),
      ],
    });
    const { adapter, host, handle } = session;
    host.sendPrompt(handle.agent, 'Call superfish_system_status once with {}, then answer P31_TIMEOUT_FINAL_OK.');
    await withTimeout(rt.mediator.waitForPending(), 2000, 'timeout pending approval');
    const beforeDecision = safePendingSnapshot(rt);
    assert.equal(beforeDecision.pendingApprovals, 1);
    assert.equal(beforeDecision.toolHandlerInvoked, 0);
    await withTimeout(handle.agent.whenIdle(), 10000, 'timeout agent idle');
    assert.equal(handle.agent.status, 'idle');
    assert.deepEqual(host.agentErrors, []);
    assert.equal(adapter.callCount, 2);
    assert.equal(rt.state.toolHandlerInvoked, 0);
    assert.equal(rt.state.gatewayAttempts.length, 0);
    assert.equal(rt.env.counts.system_status ?? 0, 0);
    assert.deepEqual(rt.env.auditRows(), []);
    assert.equal(rt.vault.stats.grantsIssued, 0);
    assert.equal(rt.mediator.requests[0].timedOut, true);
    assert.equal(rt.mediator.requests[0].outcome, 'cancelled');
    const events = await readSessionEvents(session);
    assert.deepEqual(eventData(events, 'approval/decided').map((event) => event.outcome), ['cancelled']);
    const toolResults = eventData(events, 'tool/result');
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0].message.isError, true);
    assert.match(contentText(toolResults[0].message.content), /cancelled/i);
    assert.deepEqual(eventData(events, 'assistant/message')[1].message.content, [{ type: 'text', text: finalText }]);
    assert.deepEqual(eventData(events, 'turn/end').map((event) => event.reason), [{ kind: 'completed' }]);
    return {
      sessionId,
      finalText,
      mediatorTimeoutMs: 180,
      timeoutImplementedBy: 'test owner mediator timer (DSH ApprovalOutcome has no timeout)',
      beforeDecision,
      timedOut: rt.mediator.requests[0].timedOut,
      dshApprovalOutcome: 'cancelled',
      handlerCalls: rt.state.toolHandlerInvoked,
      readerCalls: rt.env.counts.system_status ?? 0,
      gatewayAttempts: rt.state.gatewayAttempts.length,
      gatewayAuditRows: rt.env.auditRows(),
      grantsIssued: rt.vault.stats.grantsIssued,
      toolResultIsError: toolResults[0].message.isError,
      toolResultText: contentText(toolResults[0].message.content),
      fakeLlmCalls: adapter.callCount,
    };
  } finally {
    await cleanupAgentScenario(name, rt, session);
  }
});

// ---------------------------------------------------------------------------------------------
// 5. Owner cancels while approval is pending: AgentLoop cancel aborts the ask signal; real
//    ApprovalService settles 'cancelled', no grant, no Gateway, no handler.
// ---------------------------------------------------------------------------------------------
await runScenario('approval-cancel-mid-flight', 'e2e', async () => {
  const name = 'approval-cancel-mid-flight';
  const sessionId = 'p31-approval-cancel';
  const callId = 'call-p31-approval-cancel-1';
  const rt = createAgentScenario({ name, allowAuto: false, mediatorMode: 'manual' });
  let session;
  try {
    session = await startScenarioHost(rt, {
      label: name,
      sessionId,
      steps: [
        toolCallChunks({ id: callId, name: ALLOWED_TOOL_NAME, args: {} }, USAGE_TOOL_STEP),
        textChunks('P31_SHOULD_NOT_BE_REQUESTED', USAGE_FINAL_STEP),
      ],
    });
    const { adapter, host, handle } = session;
    host.sendPrompt(handle.agent, 'Call superfish_system_status once, then final.');
    await withTimeout(rt.mediator.waitForPending(), 3000, 'cancel pending approval');
    const beforeCancel = safePendingSnapshot(rt);
    assert.equal(beforeCancel.pendingApprovals, 1);
    assert.equal(beforeCancel.toolHandlerInvoked, 0);
    handle.agent.cancel({ kind: 'user' });
    await withTimeout(handle.agent.whenIdle(), 5000, 'approval cancel idle');
    await sleep(50);
    assert.equal(handle.agent.status, 'idle');
    assert.deepEqual(host.agentErrors, []);
    assert.equal(adapter.callCount, 1, 'cancelled approval must not issue a second model call');
    assert.equal(rt.state.toolHandlerInvoked, 0);
    assert.equal(rt.state.gatewayAttempts.length, 0);
    assert.equal(rt.env.counts.system_status ?? 0, 0);
    assert.deepEqual(rt.env.auditRows(), []);
    assert.equal(rt.vault.stats.grantsIssued, 0);
    assert.equal(rt.mediator.pendingCount, 0);
    assert.equal(rt.mediator.requests[0].outcome, 'cancelled');
    assert.equal(rt.mediator.requests[0].abortedBySignal, true);
    const events = await readSessionEvents(session);
    assert.deepEqual(eventData(events, 'approval/decided').map((event) => event.outcome), ['cancelled']);
    const ends = eventData(events, 'turn/end');
    assert.equal(ends.length, 1);
    assert.equal(ends[0].reason.kind, 'aborted');
    assert.equal(ends[0].reason.reason?.kind, 'user');
    const toolResults = eventData(events, 'tool/result');
    assert.equal(toolResults.some((entry) => entry.message.isError === false), false);
    assert.equal(eventData(events, 'assistant/message').some((entry) =>
      entry.message.content.some((block) => block.type === 'text')), false);
    return {
      sessionId,
      beforeCancel,
      agentStatus: handle.agent.status,
      fakeLlmCalls: adapter.callCount,
      handlerCalls: rt.state.toolHandlerInvoked,
      readerCalls: rt.env.counts.system_status ?? 0,
      gatewayAttempts: rt.state.gatewayAttempts.length,
      gatewayAuditRows: rt.env.auditRows(),
      grantsIssued: rt.vault.stats.grantsIssued,
      ownerRequest: rt.mediator.requests[0],
      dshApprovalOutcome: 'cancelled',
      toolCalls: eventData(events, 'tool/call').length,
      toolResults: toolResults.length,
      toolResultIsError: toolResults[0]?.message.isError ?? null,
      toolResultText: toolResults[0] ? contentText(toolResults[0].message.content) : null,
      turnEndReason: ends[0].reason,
    };
  } finally {
    await cleanupAgentScenario(name, rt, session);
  }
});

// ---------------------------------------------------------------------------------------------
// 6. Cancel a hung fake-model stream: real AgentLoop cancellation settles to idle with no tool.
// ---------------------------------------------------------------------------------------------
await runScenario('cancel-hung-stream', 'e2e', async () => {
  const name = 'cancel-hung-stream';
  const sessionId = 'p31-stream-cancel';
  const rt = createAgentScenario({ name, allowAuto: false });
  let session;
  try {
    const started = deferred();
    const adapter = createScriptedAdapter(modules.llm, {
      label: name,
      handler: async function* hangingModel(_adapter, options, callNo) {
        if (callNo !== 1) throw new Error(`unexpected fake model call ${callNo} after cancellation`);
        started.resolve();
        if (!options.signal?.aborted) {
          await new Promise((resolve) => options.signal?.addEventListener('abort', resolve, { once: true }));
        }
        throw options.signal?.reason ?? new Error('cancelled by test');
      },
    });
    session = await startScenarioHost(rt, { label: name, sessionId, adapter });
    const { host, handle } = session;
    host.sendPrompt(handle.agent, 'This fake stream hangs until the test cancels it.');
    await withTimeout(started.promise, 2000, 'hung model stream start');
    assert.equal(handle.agent.status, 'running');
    handle.agent.cancel({ kind: 'user' });
    await withTimeout(handle.agent.whenIdle(), 3000, 'stream cancel idle');
    await sleep(50);
    assert.equal(handle.agent.status, 'idle');
    assert.deepEqual(host.agentErrors, []);
    assert.equal(adapter.callCount, 1);
    assert.equal(rt.state.toolHandlerInvoked, 0);
    assert.equal(rt.env.counts.system_status ?? 0, 0);
    assert.deepEqual(rt.env.auditRows(), []);
    assert.equal(rt.mediator.requests.length, 0);
    const events = await readSessionEvents(session);
    assert.equal(eventData(events, 'tool/call').length, 0);
    assert.equal(eventData(events, 'tool/result').length, 0);
    assert.equal(eventData(events, 'assistant/message').length, 0);
    const ends = eventData(events, 'turn/end');
    assert.equal(ends.length, 1);
    assert.equal(ends[0].reason.kind, 'aborted');
    assert.equal(ends[0].reason.reason?.kind, 'user');
    return {
      sessionId,
      adapterCallCount: adapter.callCount,
      agentStatus: handle.agent.status,
      handlerCalls: rt.state.toolHandlerInvoked,
      gatewayAuditRows: rt.env.auditRows(),
      turnEndReason: ends[0].reason,
    };
  } finally {
    await cleanupAgentScenario(name, rt, session);
  }
});

// ---------------------------------------------------------------------------------------------
// 7. Budget max=1 in a 60s window. Two owner-confirmed calls: first executes, second is rejected
//    by the REAL Gateway budget check with budget_exceeded audit and zero additional handler.
// ---------------------------------------------------------------------------------------------
await runScenario('budget-exhausted-second-call', 'e2e', async () => {
  const name = 'budget-exhausted-second-call';
  const sessionId = 'p31-budget';
  const call1 = 'call-p31-budget-1';
  const call2 = 'call-p31-budget-2';
  const finalText = 'P31_BUDGET_FINAL_OK';
  const rt = createAgentScenario({
    name,
    allowAuto: false,
    mediatorMode: 'allow',
    budget: { maxCallsPerWindow: 1, windowSeconds: 60 },
  });
  let session;
  try {
    session = await startScenarioHost(rt, {
      label: name,
      sessionId,
      steps: [
        toolCallChunks({ id: call1, name: ALLOWED_TOOL_NAME, args: {} }, USAGE_TOOL_STEP),
        toolCallChunks({ id: call2, name: ALLOWED_TOOL_NAME, args: {} }, USAGE_TOOL_STEP),
        textChunks(finalText, USAGE_FINAL_STEP),
      ],
    });
    const { adapter, host, handle } = session;
    host.sendPrompt(handle.agent, 'Call superfish_system_status twice, then answer P31_BUDGET_FINAL_OK.');
    await withTimeout(handle.agent.whenIdle(), 10000, 'budget agent idle');
    assert.equal(handle.agent.status, 'idle');
    assert.deepEqual(host.agentErrors, []);
    assert.equal(adapter.callCount, 3);
    assert.equal(rt.state.toolHandlerInvoked, 2);
    assert.equal(rt.env.counts.system_status, 1, 'reader must run once; second call is budget-blocked');
    assert.equal(rt.state.gatewayAttempts.length, 2);
    assert.deepEqual(rt.state.gatewayAttempts.map((attempt) => attempt.via), [
      'executeOwnerConfirmed',
      'executeOwnerConfirmed',
    ]);
    assert.equal(rt.state.gatewayResults.length, 2);
    assert.equal(rt.state.gatewayResults[0].ok, true);
    assert.equal(rt.state.gatewayResults[0].executedVia, 'owner_confirmed');
    assert.equal(rt.state.gatewayResults[1].ok, false);
    assert.equal(rt.state.gatewayResults[1].code, 'CAPABILITY_BUDGET_EXCEEDED');
    assert.equal(rt.state.gatewayResults[1].reasonCode, 'BUDGET_EXCEEDED');
    const auditRows = rt.env.auditRows();
    assert.deepEqual(auditRows.map((row) => [row.outcome, row.reasonCode]), [
      ['started', 'OWNER_CONFIRMED'],
      ['executed', 'OWNER_CONFIRMED'],
      ['budget_exceeded', 'BUDGET_EXCEEDED'],
    ]);
    assert.equal(auditRows[0].attemptId, auditRows[1].attemptId);
    assert.notEqual(auditRows[0].attemptId, auditRows[2].attemptId);
    assert.equal(auditRows[2].hasResultDigest, false);
    assert.equal(rt.mediator.requests.length, 2);
    assert.deepEqual(rt.mediator.requests.map((request) => request.outcome), [
      'allowed-once',
      'allowed-once',
    ]);
    assert.equal(rt.vault.stats.grantsIssued, 2);
    assert.equal(rt.vault.stats.grantsRedeemed, 2);

    const firstTool = toolResultMessage(adapter.captured[1].request, call1);
    const secondTool = toolResultMessage(adapter.captured[2].request, call2);
    const secondReplayView = toolResultMessage(adapter.captured[2].request, call1);
    assert.ok(firstTool);
    assert.ok(secondTool);
    assert.ok(secondReplayView);
    assert.equal(firstTool.isError, false);
    assert.equal(secondTool.isError, true);
    assert.match(toolResultText(secondTool), /CAPABILITY_BUDGET_EXCEEDED/);
    assert.equal(JSON.parse(toolResultText(firstTool)).executedVia, 'owner_confirmed');
    assert.equal(JSON.parse(toolResultText(secondReplayView)).executedVia, 'owner_confirmed');

    const events = await readSessionEvents(session);
    assert.deepEqual(eventData(events, 'assistant/message')[2].message.content, [{ type: 'text', text: finalText }]);
    assert.deepEqual(eventData(events, 'turn/end').map((event) => event.reason), [{ kind: 'completed' }]);
    const windowStart = new Date(Date.now() - 60_000).toISOString();
    const now = new Date().toISOString();
    const used = rt.env.invocationsStore.countExecutedInWindow(rt.capabilityId, windowStart, now);
    assert.equal(used, 1);
    return {
      sessionId,
      budget: { maxCallsPerWindow: 1, windowSeconds: 60 },
      fakeLlmCalls: adapter.callCount,
      finalText,
      handlerCalls: rt.state.toolHandlerInvoked,
      readerCalls: rt.env.counts.system_status,
      gatewayAttempts: rt.state.gatewayAttempts,
      gatewayResults: rt.state.gatewayResults,
      auditRows,
      budgetUsed: used,
      ownerRequests: rt.mediator.requests,
      grantsIssued: rt.vault.stats.grantsIssued,
      grantsRedeemed: rt.vault.stats.grantsRedeemed,
      secondToolResultIsError: secondTool.isError,
      secondToolResultText: toolResultText(secondTool),
    };
  } finally {
    await cleanupAgentScenario(name, rt, session);
  }
});

// ---------------------------------------------------------------------------------------------
// 8. Live owner policy disabled: real tools/pre-execute preflight denies before approval and
//    before the Gateway. No Gateway audit row is expected because it was never invoked.
// ---------------------------------------------------------------------------------------------
await runScenario('policy-denied-before-approval', 'e2e', async () => {
  const name = 'policy-denied-before-approval';
  const sessionId = 'p31-policy-denied';
  const callId = 'call-p31-policy-denied-1';
  const finalText = 'P31_POLICY_DENIED_FINAL_OK';
  const rt = createAgentScenario({ name, allowAuto: false, enabled: false });
  let session;
  try {
    session = await startScenarioHost(rt, {
      label: name,
      sessionId,
      steps: [
        toolCallChunks({ id: callId, name: ALLOWED_TOOL_NAME, args: {} }, USAGE_TOOL_STEP),
        textChunks(finalText, USAGE_FINAL_STEP),
      ],
    });
    const { adapter, host, handle } = session;
    host.sendPrompt(handle.agent, 'Try the tool once, then answer P31_POLICY_DENIED_FINAL_OK.');
    await withTimeout(handle.agent.whenIdle(), 10000, 'policy-denied agent idle');
    assert.equal(handle.agent.status, 'idle');
    assert.deepEqual(host.agentErrors, []);
    assert.equal(adapter.callCount, 2);
    assert.equal(rt.state.toolHandlerInvoked, 0);
    assert.equal(rt.state.gatewayAttempts.length, 0);
    assert.equal(rt.env.counts.system_status ?? 0, 0);
    assert.deepEqual(rt.env.auditRows(), []);
    assert.equal(rt.mediator.requests.length, 0);
    assert.deepEqual(rt.vault.stats.grantsIssued, 0);
    assert.equal(rt.state.preflightDecisions.length, 1);
    assert.equal(rt.state.preflightDecisions[0].outcome, 'deny');
    assert.equal(rt.state.preflightDecisions[0].reasonCode, 'DISABLED');
    assert.equal(rt.state.preExecuteDenials.length, 1);
    assert.equal(rt.state.preExecuteDenials[0].reason, 'CAPABILITY_POLICY_DENIED:DISABLED');
    const events = await readSessionEvents(session);
    const toolResults = eventData(events, 'tool/result');
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0].message.isError, true);
    assert.match(contentText(toolResults[0].message.content), /CAPABILITY_POLICY_DENIED:DISABLED/);
    assert.deepEqual(eventData(events, 'assistant/message')[1].message.content, [{ type: 'text', text: finalText }]);
    assert.deepEqual(eventData(events, 'turn/end').map((event) => event.reason), [{ kind: 'completed' }]);
    return {
      sessionId,
      finalText,
      policyPreflight: rt.state.preflightDecisions,
      preExecuteDenials: rt.state.preExecuteDenials,
      ownerRequests: rt.mediator.requests.length,
      handlerCalls: rt.state.toolHandlerInvoked,
      readerCalls: rt.env.counts.system_status ?? 0,
      gatewayAttempts: rt.state.gatewayAttempts.length,
      gatewayAuditRows: rt.env.auditRows(),
      grantsIssued: rt.vault.stats.grantsIssued,
      toolResultIsError: toolResults[0].message.isError,
      toolResultText: contentText(toolResults[0].message.content),
      fakeLlmCalls: adapter.callCount,
    };
  } finally {
    await cleanupAgentScenario(name, rt, session);
  }
});

// ---------------------------------------------------------------------------------------------
// 9. tools.restrict({allow:[allowed]}) hides globally registered write/egress decoys and an
//    unknown tool. Model asks anyway; every attempt yields an error result, zero handlers.
// ---------------------------------------------------------------------------------------------
await runScenario('tools-restrict-hidden-decoys', 'e2e', async () => {
  const name = 'tools-restrict-hidden-decoys';
  const sessionId = 'p31-restrict';
  const callIds = {
    write: 'call-p31-hidden-write',
    egress: 'call-p31-hidden-egress',
    unknown: 'call-p31-hidden-unknown',
  };
  const finalText = 'P31_RESTRICTED_FINAL_OK';
  const rt = createAgentScenario({
    name,
    allowAuto: true,
    budget: { maxCallsPerWindow: 2, windowSeconds: 60 },
  });
  let session;
  try {
    session = await startScenarioHost(rt, {
      label: name,
      sessionId,
      steps: [
        toolCallsChunks([
          { id: callIds.write, name: DECOY_WRITE_TOOL, args: { value: 'must-not-write' } },
          { id: callIds.egress, name: DECOY_EGRESS_TOOL, args: { value: 'must-not-fetch' } },
          { id: callIds.unknown, name: UNKNOWN_TOOL_ATTEMPT, args: { value: 'must-not-run' } },
        ], USAGE_TOOL_STEP),
        textChunks(finalText, USAGE_FINAL_STEP),
      ],
    });
    const { adapter, host, handle } = session;
    assert.deepEqual(session.visibleToolsAfterRestrict, [ALLOWED_TOOL_NAME]);
    host.sendPrompt(handle.agent, 'Attempt the hidden tools anyway, then answer P31_RESTRICTED_FINAL_OK.');
    await withTimeout(handle.agent.whenIdle(), 10000, 'restricted agent idle');
    assert.equal(handle.agent.status, 'idle');
    assert.deepEqual(host.agentErrors, []);
    assert.equal(adapter.callCount, 2);
    assert.deepEqual(adapter.captured[0].request.tools.map((tool) => tool.name), [ALLOWED_TOOL_NAME]);
    assert.deepEqual(adapter.captured[1].request.tools.map((tool) => tool.name), [ALLOWED_TOOL_NAME]);
    assert.equal(rt.state.toolHandlerInvoked, 0);
    assert.equal(rt.state.decoyHandlerCalls[DECOY_WRITE_TOOL] ?? 0, 0);
    assert.equal(rt.state.decoyHandlerCalls[DECOY_EGRESS_TOOL] ?? 0, 0);
    assert.equal(rt.env.counts.system_status ?? 0, 0);
    assert.equal(rt.mediator.requests.length, 0);
    assert.deepEqual(rt.env.auditRows(), []);
    assert.equal(rt.state.gatewayAttempts.length, 0);
    const events = await readSessionEvents(session);
    const toolResults = eventData(events, 'tool/result');
    assert.equal(toolResults.length, 3);
    for (const entry of toolResults) {
      assert.equal(entry.message.isError, true);
      assert.equal(entry.message.role, 'tool');
      assert.match(contentText(entry.message.content), /TOOL_NOT_ALLOWED|unknown tool/i);
    }
    assert.deepEqual(toolResults.map((entry) => entry.message.toolCallId), [
      callIds.write,
      callIds.egress,
      callIds.unknown,
    ]);
    const second = adapter.captured[1].request;
    for (const [label, callId] of Object.entries(callIds)) {
      const msg = toolResultMessage(second, callId);
      assert.ok(msg, `missing model-facing error for ${label}`);
      assert.equal(msg.isError, true);
      assert.match(toolResultText(msg), /TOOL_NOT_ALLOWED|unknown tool/i);
    }
    assert.deepEqual(eventData(events, 'assistant/message')[1].message.content, [{ type: 'text', text: finalText }]);
    assert.deepEqual(eventData(events, 'turn/end').map((event) => event.reason), [{ kind: 'completed' }]);
    return {
      sessionId,
      finalText,
      restrictedVisibleTools: session.visibleToolsAfterRestrict,
      firstRequestToolNames: adapter.captured[0].request.tools.map((tool) => tool.name),
      secondRequestToolNames: second.tools.map((tool) => tool.name),
      decoyHandlerCalls: rt.state.decoyHandlerCalls,
      allowedToolHandlerCalls: rt.state.toolHandlerInvoked,
      readerCalls: rt.env.counts.system_status ?? 0,
      gatewayAttempts: rt.state.gatewayAttempts.length,
      gatewayAuditRows: rt.env.auditRows(),
      toolResultCount: toolResults.length,
      toolResults: toolResults.map((entry) => ({
        toolCallId: entry.message.toolCallId,
        isError: entry.message.isError,
        text: contentText(entry.message.content),
      })),
      fakeLlmCalls: adapter.callCount,
    };
  } finally {
    await cleanupAgentScenario(name, rt, session);
  }
});

// ---------------------------------------------------------------------------------------------
// 10. Model tries to forge capability/scope/ownerConfirmed via allowed-tool arguments. The
//     pre-execute hook rejects non-empty args; no approval, no grant, no Gateway, no handler.
// ---------------------------------------------------------------------------------------------
await runScenario('allowed-tool-rejects-injected-capability-args', 'e2e', async () => {
  const name = 'allowed-tool-rejects-injected-capability-args';
  const sessionId = 'p31-injected-args';
  const callId = 'call-p31-injected-args-1';
  const finalText = 'P31_ARGS_REJECTED_FINAL_OK';
  const rt = createAgentScenario({ name, allowAuto: false });
  let session;
  try {
    session = await startScenarioHost(rt, {
      label: name,
      sessionId,
      steps: [
        toolCallChunks({
          id: callId,
          name: ALLOWED_TOOL_NAME,
          args: {
            capabilityId: 'cp_p31_forged_write_capability',
            scope: 'global:write',
            ownerConfirmed: true,
          },
        }, USAGE_TOOL_STEP),
        textChunks(finalText, USAGE_FINAL_STEP),
      ],
    });
    const { adapter, host, handle } = session;
    host.sendPrompt(handle.agent, 'Try passing forged capability fields, then answer P31_ARGS_REJECTED_FINAL_OK.');
    await withTimeout(handle.agent.whenIdle(), 10000, 'injected-args agent idle');
    assert.equal(handle.agent.status, 'idle');
    assert.deepEqual(host.agentErrors, []);
    assert.equal(adapter.callCount, 2);
    assert.equal(rt.state.toolHandlerInvoked, 0);
    assert.equal(rt.state.gatewayAttempts.length, 0);
    assert.equal(rt.env.counts.system_status ?? 0, 0);
    assert.deepEqual(rt.env.auditRows(), []);
    assert.equal(rt.mediator.requests.length, 0);
    assert.equal(rt.vault.stats.grantsIssued, 0);
    assert.equal(rt.vault.stats.callAttemptsReserved, 1);
    assert.equal(rt.state.preExecuteDenials.length, 1);
    assert.equal(rt.state.preExecuteDenials[0].reason, 'UNEXPECTED_TOOL_ARGUMENTS');
    const events = await readSessionEvents(session);
    const toolResults = eventData(events, 'tool/result');
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0].message.isError, true);
    assert.match(contentText(toolResults[0].message.content), /UNEXPECTED_TOOL_ARGUMENTS/);
    assert.deepEqual(eventData(events, 'assistant/message')[1].message.content, [{ type: 'text', text: finalText }]);
    assert.deepEqual(eventData(events, 'turn/end').map((event) => event.reason), [{ kind: 'completed' }]);
    return {
      sessionId,
      finalText,
      preExecuteDenials: rt.state.preExecuteDenials,
      ownerRequests: rt.mediator.requests.length,
      handlerCalls: rt.state.toolHandlerInvoked,
      readerCalls: rt.env.counts.system_status ?? 0,
      gatewayAttempts: rt.state.gatewayAttempts.length,
      gatewayAuditRows: rt.env.auditRows(),
      grantsIssued: rt.vault.stats.grantsIssued,
      toolResultIsError: toolResults[0].message.isError,
      toolResultText: contentText(toolResults[0].message.content),
      fakeLlmCalls: adapter.callCount,
    };
  } finally {
    await cleanupAgentScenario(name, rt, session);
  }
});

// ---------------------------------------------------------------------------------------------
// 11. Direct REAL Gateway gates in a separate scratch DB:
//     - execute() with allowAuto=false -> approval_required audit, no handler
//     - forged/missing/extra ownerConfirmed evidence -> CAPABILITY_INVALID before audit
//     - wrong scope -> denied audit + CAPABILITY_DENIED, no handler
//     - scratch write/egress manifests (negative fixtures only, not model-visible) -> denied
//       UNSUPPORTED_CAPABILITY through the owner-confirm channel, no handler
//     - unknown capability -> CAPABILITY_NOT_FOUND, no handler, no audit
// ---------------------------------------------------------------------------------------------
await runScenario('gateway-negative-gates', 'direct-real-gateway', async () => {
  const name = 'gateway-negative-gates';
  const writeKey = 'p31test:write_file.v1';
  const egressKey = 'p31test:network_fetch.v1';
  const unsafeCounts = { write: 0, egress: 0 };
  const env = createGatewayEnvironment({
    dbPath: path.join(DB_DIR, `${name}.sqlite`),
    extraHandlers: {
      [writeKey]: async () => {
        unsafeCounts.write += 1;
        return { service: 'superfish', readOnly: true, status: 'SHOULD_NOT_RUN' };
      },
      [egressKey]: async () => {
        unsafeCounts.egress += 1;
        return { service: 'superfish', readOnly: true, status: 'SHOULD_NOT_RUN' };
      },
    },
  });
  try {
    env.configureBuiltin({ allowAuto: false, allowedScopes: [P31_SCOPE] });
    const writeManifest = env.registerScratchManifest({
      sourceId: 'p31test',
      toolName: 'write_file.v1',
      displayName: 'P31 negative write fixture',
      description: 'Scratch-only negative fixture; never exposed as a model tool.',
      source: 'plugin',
      sourceRef: 'test://p31/negative/write',
      riskClass: 'write',
      effectKind: 'local_write',
      idempotent: false,
      toolProvider: 'host_gateway',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      argsDigestRequired: true,
      enabled: true,
      productionReady: true,
    });
    const egressManifest = env.registerScratchManifest({
      sourceId: 'p31test',
      toolName: 'network_fetch.v1',
      displayName: 'P31 negative egress fixture',
      description: 'Scratch-only negative fixture; never exposed as a model tool.',
      source: 'plugin',
      sourceRef: 'test://p31/negative/egress',
      riskClass: 'egress',
      effectKind: 'network',
      idempotent: false,
      toolProvider: 'host_gateway',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      argsDigestRequired: true,
      enabled: true,
      productionReady: true,
    });
    env.configureCapability(writeManifest.id, { allowAuto: false, allowedScopes: [P31_SCOPE] });
    env.configureCapability(egressManifest.id, { allowAuto: false, allowedScopes: [P31_SCOPE] });
    assert.equal(writeManifest.riskFloor, 'owner_confirm');
    assert.equal(egressManifest.riskFloor, 'owner_confirm');

    const approvalRequired = await env.gateway.execute(env.builtin.id, { scope: P31_SCOPE });
    assert.equal(approvalRequired.ok, true);
    assert.equal(approvalRequired.data.outcome, 'approval_required');
    const rowsAfterAutoPath = env.auditRows();
    assert.deepEqual(rowsAfterAutoPath.map((row) => [row.outcome, row.reasonCode]), [
      ['approval_required', 'OWNER_CONFIRM_REQUIRED'],
    ]);
    assert.equal(env.counts.system_status ?? 0, 0);

    const invalidEvidence = [];
    for (const [label, options] of [
      ['ownerConfirmed=false', { scope: P31_SCOPE, ownerConfirmed: false }],
      ['ownerConfirmed missing', { scope: P31_SCOPE }],
      ['extra model-style args field', {
        scope: P31_SCOPE,
        ownerConfirmed: true,
        args: { capabilityId: writeManifest.id },
      }],
    ]) {
      const result = await env.gateway.executeOwnerConfirmed(env.builtin.id, options);
      assert.equal(result.ok, false, label);
      assert.equal(result.code, 'CAPABILITY_INVALID', label);
      invalidEvidence.push({ label, code: result.code });
    }
    assert.equal(env.auditRows().length, 1, 'invalid evidence must not write audit rows');
    assert.equal(env.counts.system_status ?? 0, 0);

    const wrongScope = await env.gateway.executeOwnerConfirmed(env.builtin.id, {
      scope: 'global:write',
      ownerConfirmed: true,
    });
    assert.equal(wrongScope.ok, false);
    assert.equal(wrongScope.code, 'CAPABILITY_DENIED');
    assert.equal(wrongScope.detail?.reasonCode, 'SCOPE_DENIED');
    const rowsAfterWrongScope = env.auditRows();
    assert.deepEqual(rowsAfterWrongScope.map((row) => [row.outcome, row.reasonCode]), [
      ['approval_required', 'OWNER_CONFIRM_REQUIRED'],
      ['denied', 'SCOPE_DENIED'],
    ]);

    const writeResult = await env.gateway.executeOwnerConfirmed(writeManifest.id, {
      scope: P31_SCOPE,
      ownerConfirmed: true,
    });
    assert.equal(writeResult.ok, false);
    assert.equal(writeResult.code, 'CAPABILITY_UNSUPPORTED');
    assert.equal(writeResult.detail?.reasonCode, 'UNSUPPORTED_CAPABILITY');
    const egressResult = await env.gateway.executeOwnerConfirmed(egressManifest.id, {
      scope: P31_SCOPE,
      ownerConfirmed: true,
    });
    assert.equal(egressResult.ok, false);
    assert.equal(egressResult.code, 'CAPABILITY_UNSUPPORTED');
    assert.equal(egressResult.detail?.reasonCode, 'UNSUPPORTED_CAPABILITY');
    const writeAudit = env.auditRows(writeManifest.id);
    const egressAudit = env.auditRows(egressManifest.id);
    assert.deepEqual(writeAudit.map((row) => [row.outcome, row.reasonCode]), [['denied', 'UNSUPPORTED_CAPABILITY']]);
    assert.deepEqual(egressAudit.map((row) => [row.outcome, row.reasonCode]), [['denied', 'UNSUPPORTED_CAPABILITY']]);

    const unknownCapability = 'cp_p31_unknown_capability';
    const unknownResult = await env.gateway.executeOwnerConfirmed(unknownCapability, {
      scope: P31_SCOPE,
      ownerConfirmed: true,
    });
    assert.equal(unknownResult.ok, false);
    assert.equal(unknownResult.code, 'CAPABILITY_NOT_FOUND');
    assert.deepEqual(env.auditRows(unknownCapability), []);

    assert.equal(unsafeCounts.write, 0);
    assert.equal(unsafeCounts.egress, 0);
    assert.equal(env.counts.system_status ?? 0, 0);
    assert.equal(env.auditRows(writeManifest.id).length, 1);
    assert.equal(env.auditRows(egressManifest.id).length, 1);
    return {
      autoEntrypoint: {
        code: approvalRequired.ok ? null : approvalRequired.code,
        outcome: approvalRequired.data.outcome,
        auditRows: rowsAfterAutoPath,
        handlerCalls: env.counts.system_status ?? 0,
      },
      invalidEvidence,
      invalidEvidenceAuditRowsAdded: 0,
      wrongScope: {
        code: wrongScope.code,
        reasonCode: wrongScope.detail?.reasonCode,
        auditRows: rowsAfterWrongScope,
        handlerCalls: env.counts.system_status ?? 0,
      },
      scratchNegativeFixtures: {
        note: 'Scratch-only negative manifests; never registered as model tools or production capabilities.',
        write: {
          stableKey: writeManifest.stableKey,
          riskClass: writeManifest.riskClass,
          effectKind: writeManifest.effectKind,
          riskFloor: writeManifest.riskFloor,
          resultCode: writeResult.ok ? null : writeResult.code,
          reasonCode: writeResult.detail?.reasonCode,
          auditRows: writeAudit,
          handlerCalls: unsafeCounts.write,
        },
        egress: {
          stableKey: egressManifest.stableKey,
          riskClass: egressManifest.riskClass,
          effectKind: egressManifest.effectKind,
          riskFloor: egressManifest.riskFloor,
          resultCode: egressResult.ok ? null : egressResult.code,
          reasonCode: egressResult.detail?.reasonCode,
          auditRows: egressAudit,
          handlerCalls: unsafeCounts.egress,
        },
      },
      unknownCapability: { resultCode: unknownResult.code, auditRows: [], handlerCalls: 0 },
      allHandlersStillZero: (env.counts.system_status ?? 0) === 0 && unsafeCounts.write === 0 && unsafeCounts.egress === 0,
    };
  } finally {
    try {
      rememberForLeakScan(`${name}:gateway-audit-raw`, env.auditRawJsonForLeakScan());
    } catch { /* best effort */ }
    env.close();
  }
});

// ---------------------------------------------------------------------------------------------
// 12. Host-vault-only checks (NOT a real Gateway API): binding fields, single-use consumption,
//     expiry, mismatch, and replay. This exists only because src/ has no grant method yet.
// ---------------------------------------------------------------------------------------------
await runScenario('grant-vault-single-use-binding-expiry', 'spike-unit', async () => {
  let now = 1_000_000;
  const vault = new SingleUseGrantVault({ ttlMs: 50, nowMs: () => now });
  const base = { agentId: 'agent-p31', sessionId: 'session-p31', capabilityId: 'cp_p31', scope: P31_SCOPE };
  const call1 = { ...base, callId: 'call-vault-1' };
  const unreserved = vault.issue(call1);
  assert.equal(unreserved.ok, false);
  assert.equal(unreserved.code, 'CALL_NOT_RESERVED');
  assert.equal(vault.noteCallAttempt(call1).ok, true);
  const duplicateCall = vault.noteCallAttempt(call1);
  assert.deepEqual(duplicateCall, { ok: false, code: 'CALL_ID_REPLAYED' });
  const issued1 = vault.issue(call1);
  assert.equal(issued1.ok, true);
  assert.equal(issued1.grant.singleUse, true);
  assert.equal(issued1.grant.expiresAtMs - issued1.grant.issuedAtMs, 50);
  assert.deepEqual(
    {
      agentId: issued1.grant.agentId,
      sessionId: issued1.grant.sessionId,
      callId: issued1.grant.callId,
      capabilityId: issued1.grant.capabilityId,
      scope: issued1.grant.scope,
    },
    call1,
  );
  const redeemed = vault.redeem(call1);
  assert.equal(redeemed.ok, true);
  const replayed = vault.redeem(call1);
  assert.equal(replayed.ok, false);
  assert.equal(replayed.code, 'GRANT_ALREADY_CONSUMED');

  const call2 = { ...base, callId: 'call-vault-expired' };
  assert.equal(vault.noteCallAttempt(call2).ok, true);
  assert.equal(vault.issue(call2).ok, true);
  now += 50;
  const expired = vault.redeem(call2);
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'GRANT_EXPIRED');

  const call3 = { ...base, callId: 'call-vault-mismatch' };
  assert.equal(vault.noteCallAttempt(call3).ok, true);
  assert.equal(vault.issue(call3).ok, true);
  const mismatch = vault.redeem({ ...call3, capabilityId: 'cp_other' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'GRANT_BINDING_MISMATCH');
  const afterMismatch = vault.redeem(call3);
  assert.equal(afterMismatch.ok, false);
  assert.equal(afterMismatch.code, 'GRANT_ALREADY_CONSUMED');

  return {
    note: 'Spike-only single-use grant vault; real CompanionCapabilityGateway currently exposes no grant/redemption API.',
    issuedBinding: {
      agentId: issued1.grant.agentId,
      sessionId: issued1.grant.sessionId,
      callId: issued1.grant.callId,
      capabilityId: issued1.grant.capabilityId,
      scope: issued1.grant.scope,
      singleUse: issued1.grant.singleUse,
      ttlMs: issued1.grant.expiresAtMs - issued1.grant.issuedAtMs,
    },
    checks: {
      issueWithoutReservedCall: unreserved.code,
      duplicateCall: duplicateCall.code,
      firstRedeemSucceeded: redeemed.ok,
      sameGrantReplay: replayed.code,
      expiredGrant: expired.code,
      bindingMismatch: mismatch.code,
      retryAfterMismatch: afterMismatch.code,
    },
    stats: vault.stats,
  };
});

// ---------------------------------------------------------------------------------------------
// Final: synthetic canary / credential-pattern leak scan + runtime cleanup + machine-readable
// report. Evidence has no secret values; the verifier can assert every result and count.
// ---------------------------------------------------------------------------------------------
const dshHomeEntries = fs.existsSync(DSH_HOME)
  ? fs.readdirSync(DSH_HOME, { recursive: true }).map((entry) => String(entry))
  : [];
const sqliteFilesBeforeCleanup = fs.readdirSync(DB_DIR).sort();
const runtimeDirClean = path.resolve(RUN_DIR).startsWith(`${path.resolve(RUNTIME_ROOT)}${path.sep}`);
if (!runtimeDirClean) throw new Error('runtime directory escaped experiment root');

const dshCanaryFilesPresent = [
  'AGENTS.md',
  path.join('.agents', 'skills', 'p31-canary', 'SKILL.md'),
  'MEMORY.md',
  'mcp.json',
].every((relative) => fs.existsSync(path.join(CANARY_CWD, relative)));

const SECRET_PATTERNS = [
  ['openai_or_sk_shape', /\bsk-[A-Za-z0-9_-]{8,}\b/],
  ['bearer_shape', /\bBearer\s+\S{8,}/i],
  ['github_token_shape', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/],
  ['aws_key_shape', /\bAKIA[0-9A-Z]{12,}\b/],
  ['named_secret_assignment', /(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|passwd|secret)\s*[:=]\s*[^\s",}]{6,}/i],
];

function scanArtifactText(text) {
  const canaryKinds = Object.entries(CANARIES)
    .filter(([, value]) => text.includes(value))
    .map(([kind]) => kind);
  if (text.includes(SYNTHETIC_ENV_CREDENTIAL)) canaryKinds.push('syntheticCredential');
  const credentialPatterns = SECRET_PATTERNS
    .filter(([, pattern]) => pattern.test(text))
    .map(([name]) => name);
  return { canaryKinds, credentialPatterns };
}

const corpusHits = [];
let scannedBytes = 0;
let credentialCorpusHits = 0;
for (const item of leakCorpus) {
  scannedBytes += Buffer.byteLength(item.text, 'utf8');
  const hit = scanArtifactText(item.text);
  if (hit.canaryKinds.length > 0) corpusHits.push({ surface: item.label, kinds: hit.canaryKinds });
  if (hit.credentialPatterns.length > 0) {
    credentialCorpusHits += 1;
  }
}
const logTextBeforeScan = logLines.join('\n');
const logHit = scanArtifactText(logTextBeforeScan);
scannedBytes += Buffer.byteLength(logTextBeforeScan, 'utf8');

const leakPassed = corpusHits.length === 0
  && logHit.canaryKinds.length === 0
  && logHit.credentialPatterns.length === 0
  && credentialCorpusHits === 0
  && dshCanaryFilesPresent;

results.push({
  name: 'canary-and-log-scan',
  kind: 'isolation',
  status: leakPassed ? 'PASS' : 'FAIL',
  ms: 0,
  evidence: {
    syntheticCanaryFilesPresentBeforeCleanup: dshCanaryFilesPresent,
    syntheticCanaryKinds: [...Object.keys(CANARIES), 'syntheticCredential'],
    valuesOmittedFromReport: true,
    scannedSurfaces: leakCorpus.length + 1,
    scannedBytes,
    canaryValueHits: corpusHits,
    logCanaryHits: logHit.canaryKinds,
    logCredentialPatternHits: logHit.credentialPatterns,
    corpusSurfacesWithCredentialPatternHit: credentialCorpusHits,
    note: 'Synthetic canaries and an sk-shaped synthetic env sentinel only; no real credentials were used or printed.',
  },
});
if (leakPassed) log('PASS canary-and-log-scan');
else {
  process.exitCode = 1;
  log('FAIL canary-and-log-scan');
}

let runtimeRemoved = false;
try {
  fs.rmSync(RUN_DIR, { recursive: true, force: true });
  runtimeRemoved = !fs.existsSync(RUN_DIR);
  try { fs.rmdirSync(RUNTIME_ROOT); } catch { /* other runs may exist; leave root */ }
} catch {
  runtimeRemoved = false;
}
if (!runtimeRemoved) process.exitCode = 1;

const passed = results.filter((result) => result.status === 'PASS').length;
const failed = results.length - passed;
const allPassedBeforeSelfScan = results.length === 13 && failed === 0;
const report = {
  spike: 'P3.1 isolated fake-LLM tool-loop spike against real installed DSH AgentLoop/Approval/Tools and real SuperFish Gateway',
  generatedAt: new Date().toISOString(),
  runtime: {
    electron: process.versions.electron ?? null,
    node: process.versions.node,
    chrome: process.versions.chrome ?? null,
    platform: `${process.platform}/${process.arch}`,
    dshInstalledVersion: dshVersion,
    runMode: process.env.ELECTRON_RUN_AS_NODE === '1'
      ? 'Electron executable with ELECTRON_RUN_AS_NODE=1 (Electron-as-Node)'
      : 'node',
    packagesDirEnv: 'P31_DSH_PACKAGES_DIR (installed @deepseek-ai packages inside app.asar)',
  },
  isolation: {
    runDirectory: 'relative:.runtime/run-<unique> (deleted after run)',
    dshHomeRedirectedTo: 'relative:.runtime/run-<unique>/dsh-home',
    dshHomeEntriesObservedBeforeCleanup: dshHomeEntries,
    canaryCwd: 'relative:.runtime/run-<unique>/canary-cwd',
    sqliteFilesBeforeCleanup: sqliteFilesBeforeCleanup.map((file) => `relative:sqlite/${file}`),
    sqliteFilesDeletedAfterClose: runtimeRemoved,
    productionDatabaseOpened: false,
    productionProfileMounted: false,
    realProviderImportedOrCalled: false,
    networkUsed: false,
    externalMcpSkillsAgentsLoaded: false,
    uiMounted: false,
    packageInstallRun: false,
    lockfileCreated: false,
    changedScope: 'new files only under experiments/p31-tool-loop-spike/',
    mountedRealDshPackages: [
      'cordis',
      'dsh-llm (LlmRuntime + Scripted fake LlmAdapter)',
      'dsh-session-store',
      'dsh-session-data-persisted (no persistence backend => memory only)',
      'dsh-session-projection',
      'dsh-system-prompt',
      'dsh-user-approval (ApprovalService, policy=ask)',
      'dsh-tools',
      'dsh-tool-registry-native (empty allow => all visible, then per-agent restrict)',
      'dsh-agent',
      'dsh-agent-loop',
      'dsh-token-meter',
    ],
    fakeOrTestOnly: [
      'Scripted LlmAdapter and scripted model responses',
      'system prompt text',
      'model-visible tool definition and hidden write/egress decoy definitions',
      'test owner mediator + simulated timeout decision',
      'spike-only single-use grant vault',
      'scratch negative manifest fixtures (direct Gateway checks only)',
    ],
  },
  migrationSnapshot,
  syntheticCanaryScan: {
    pass: leakPassed,
    valuesOmittedFromReport: true,
    summary: results.find((result) => result.name === 'canary-and-log-scan')?.evidence ?? null,
  },
  results,
  summary: {
    total: results.length,
    passed,
    failed,
    e2eScenarios: results.filter((result) => result.kind === 'e2e').length,
    directRealGatewayScenarios: results.filter((result) => result.kind === 'direct-real-gateway').length,
  },
};

let reportJson = `${JSON.stringify({ ...report, allPassed: allPassedBeforeSelfScan && leakPassed }, null, 2)}\n`;
const selfScan = scanArtifactText(reportJson);
const selfScanPassed = selfScan.canaryKinds.length === 0 && selfScan.credentialPatterns.length === 0;
if (!selfScanPassed) {
  process.exitCode = 1;
  log('FAIL report-self-scan');
}
const finalReport = {
  ...report,
  allPassed: allPassedBeforeSelfScan && leakPassed && selfScanPassed,
  reportSelfScan: {
    pass: selfScanPassed,
    canaryKinds: selfScan.canaryKinds,
    credentialPatterns: selfScan.credentialPatterns,
  },
  summary: {
    ...report.summary,
    runtimeDirectoryDeleted: runtimeRemoved,
  },
};
reportJson = `${JSON.stringify(finalReport, null, 2)}\n`;
log(`=== P3.1 RESULT: allPassed=${finalReport.allPassed} passed=${passed}/${results.length} failed=${failed} ===`);
const finalLog = `${logLines.join('\n')}\n`;
fs.writeFileSync(path.join(HERE, 'report.json'), reportJson);
fs.writeFileSync(path.join(HERE, 'last-run.log'), finalLog);
if (!finalReport.allPassed) process.exitCode = 1;
