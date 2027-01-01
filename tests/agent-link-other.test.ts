import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PersistentAcpClientPool, type AcpLaunch, type AcpLoadResult, type AcpModelState, type AcpSessionSummary,
  type AcpTransport, type PersistentAcpClient,
} from '../src/host/acp-prototype/PersistentAcpClientPool.ts';
import {
  explainOtherAppWithoutService, createAcpLinkDriver,
  type AcpLinkApp, type AcpLinkDriverOptions, type AcpServerIdentity, type AcpServerVerifier,
} from '../src/host/adapters/agent-link-acp.ts';
import type { LinkTarget, LinkScope } from '../src/shared/agent-link.ts';

const DSH_SOURCE = process.env.DSH_SOURCE;
if (!DSH_SOURCE) throw new Error('DSH_SOURCE is required for this test');
const sdkFromSource = createRequire(join(DSH_SOURCE, 'packages/acp/acp/package.json'))('@agentclientprotocol/sdk');

// Controlled stdio peer speaking the installed ACP SDK protocol. Its state lives
// only in a per-test temp file so a restarted process can continue the same id.
const peer = String.raw`
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const stateFile = process.env.STATE_FILE;
const load = () => {
  let next = { sessions: [], nextId: 0, prompts: [], listCalls: 0 };
  try { next = { ...next, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch {}
  if (!Array.isArray(next.sessions)) next.sessions = [];
  if (!Array.isArray(next.prompts)) next.prompts = [];
  return next;
};
let state = load();
// Re-read the persisted peer state for every request so tests can play "another client".
const sync = () => { state = load(); };
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const reply = (id, result) => send({ id, result });
const fail = (id, code, message) => send({ id, error: { code, message } });
const update = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } });
const chunk = (sid, text) => update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const replayChunk = (sid, role, text) => update(sid, {
  sessionUpdate: role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
  content: { type: 'text', text },
});
const active = new Map();
const activated = new Set();
const pendingPerm = new Map();
let permSeq = 0;
function finish(sid, stopReason) {
  const ticket = active.get(sid);
  if (ticket === undefined) throw new Error('No active prompt');
  active.delete(sid);
  reply(ticket, { stopReason: stopReason || 'end_turn' });
}
function finishWithText(sid, before, text) {
  const session = state.sessions.find(s => s.sessionId === sid);
  const full = 'R' + before + '[' + text + ']';
  session.history.push({ role: 'user', text });
  session.history.push({ role: 'assistant', text: full });
  save();
  chunk(sid, 'R' + before + '[');
  chunk(sid, text);
  chunk(sid, ']');
  finish(sid, 'end_turn');
}
function emitStray(sid) {
  chunk('unrelated', 'WRONG-SESSION');
  update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'THOUGHT-ONLY' } });
}
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  if (!line.trim()) return;
  sync();
  const message = JSON.parse(line);
  if (pendingPerm.has(message.id)) {
    const entry = pendingPerm.get(message.id);
    pendingPerm.delete(message.id);
    const outcome = message.result && message.result.outcome;
    const label = outcome && outcome.outcome === 'selected' ? outcome.optionId : outcome && outcome.outcome || 'missing';
    finishWithText(entry.sid, entry.before, 'permission=' + label);
    return;
  }
  const { id, method, params } = message;
  if (method === 'initialize') {
    if (params.protocolVersion !== 1) return fail(id, -32602, 'unsupported protocol');
    const name = state.agentName || process.env.AGENT_NAME || 'fake-other-acp';
    const version = state.agentVersion || process.env.AGENT_VERSION || '1.0.0';
    const agentCapabilities = {};
    if (process.env.NO_LOAD !== '1') agentCapabilities.loadSession = true;
    if (process.env.NO_LIST !== '1') agentCapabilities.sessionCapabilities = { list: {} };
    return reply(id, {
      protocolVersion: process.env.WRONG_PROTO === '1' ? 9 : 1,
      agentInfo: { name, version },
      agentCapabilities,
      authMethods: [],
    });
  }
  if (method === 'session/list') {
    if (process.env.AUTH_REQUIRED === '1' || state.authRequired === true) return fail(id, -32000, 'Authentication required');
    state.listCalls = (state.listCalls || 0) + 1;
    save();
    const cwd = params && typeof params.cwd === 'string' ? params.cwd : undefined;
    if (process.env.DUP_DRIFT === '1') {
      if (params && params.cursor === 'p2') {
        return reply(id, { sessions: [{ sessionId: 'drift', cwd: (cwd || '') + '-other' }] });
      }
      return reply(id, {
        sessions: [{ sessionId: 'drift', cwd }, { sessionId: 'x', cwd }],
        nextCursor: 'p2',
      });
    }
    let entries = state.sessions.filter(s => !s.hidden).map(s => ({
      sessionId: s.sessionId,
      cwd: s.cwd,
      ...(s.title !== undefined ? { title: s.title } : {}),
      ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
      ...(s.archived ? { archived: true } : {}),
    }));
    for (const extra of state.contradictions || []) {
      entries.push({
        sessionId: extra.sessionId,
        cwd: extra.cwd,
        ...(extra.title !== undefined ? { title: extra.title } : {}),
        ...(extra.updatedAt ? { updatedAt: extra.updatedAt } : {}),
      });
    }
    if (process.env.IGNORE_CWD !== '1' && cwd) entries = entries.filter(e => e.cwd === cwd);
    entries.reverse();
    const pageSize = Number(process.env.PAGE_SIZE || 2);
    if (process.env.LOOP_CURSOR === 'same') {
      return reply(id, { sessions: entries.slice(0, pageSize), nextCursor: 'p-loop' });
    }
    if (process.env.LOOP_CURSOR === 'endless') {
      const offset = params && typeof params.cursor === 'string' ? Number(params.cursor.slice(1)) || 0 : 0;
      return reply(id, { sessions: entries.slice(offset, offset + pageSize), nextCursor: 'p' + (offset + pageSize) });
    }
    const offset = params && typeof params.cursor === 'string' ? Number(params.cursor.slice(1)) || 0 : 0;
    const page = entries.slice(offset, offset + pageSize);
    const next = offset + page.length < entries.length ? 'p' + (offset + page.length) : undefined;
    return reply(id, { sessions: page, ...(next === undefined ? {} : { nextCursor: next }) });
  }
  if (method === 'session/new') {
    state.lastNewKeys = Object.keys(params);
    state.lastNewRaw = JSON.stringify(params);
    state.nextId = (state.nextId || 0) + 1;
    const sessionId = 'new-' + state.nextId;
    const session = { sessionId, cwd: params.cwd, history: [] };
    if (state.hideNew === true) session.hidden = true;
    state.sessions.push(session);
    save();
    activated.add(sessionId);
    return reply(id, { sessionId });
  }
  if (method === 'session/load') {
    if (process.env.LOAD_AUTH === '1' || state.loadAuth === true) return fail(id, -32000, 'Authentication required');
    state.loadCalls = (state.loadCalls || 0) + 1;
    save();
    if (state.rejectLoad === true) return fail(id, -32603, 'session already active');
    const session = state.sessions.find(s => s.sessionId === params.sessionId);
    if (!session || session.cwd !== params.cwd) return fail(id, -32002, 'Resource not found');
    const emit = () => {
      sync();
      const current = state.sessions.find(s => s.sessionId === params.sessionId);
      if (!current || current.cwd !== params.cwd) return fail(id, -32002, 'Resource not found');
      for (const turn of current.history || []) replayChunk(current.sessionId, turn.role, turn.text);
      activated.add(current.sessionId);
      reply(id, {});
    };
    const delay = Number(state.loadDelayMs || process.env.LOAD_DELAY_MS || 0);
    if (delay > 0) { setTimeout(emit, delay); return; }
    emit();
    return;
  }
  if (method === 'session/cancel') {
    const sid = params.sessionId;
    if (active.has(sid)) finish(sid, 'cancelled');
    if (id !== undefined) return reply(id, {});
    return;
  }
  if (method !== 'session/prompt') return fail(id, -32601, 'Method not found');
  const sid = params.sessionId;
  const session = state.sessions.find(s => s.sessionId === sid);
  if (!session || !activated.has(sid)) return fail(id, -32603, 'Unknown or inactive session');
  if (active.has(sid)) return fail(id, -32603, 'overlap');
  const text = params.prompt && params.prompt[0] && params.prompt[0].text;
  if (typeof text !== 'string') return fail(id, -32602, 'Invalid prompt');
  state.lastPromptKeys = Object.keys(params);
  state.lastPromptRaw = JSON.stringify(params);
  state.prompts.push({ sessionId: sid, text });
  save();
  active.set(sid, id);
  if (text === 'hang') {
    setInterval(() => {}, 1000);
    setTimeout(() => { try { chunk(sid, 'LATE-AFTER-TIMEOUT'); } catch {} }, Number(process.env.LATE_MS || 100));
    return;
  }
  if (text === 'crash') process.exit(1);
  if (text === 'refuse') {
    finish(sid, 'refusal');
    return;
  }
  const before = session.history.length;
  if (text === 'perm' || text === 'perm-only') {
    permSeq++;
    const options = [
      { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
      ...(text === 'perm' ? [{ optionId: 'deny-1', name: 'Deny', kind: 'reject_once' }] : []),
    ];
    const ticket = 'perm-' + permSeq;
    pendingPerm.set(ticket, { sid, before });
    return send({ id: ticket, method: 'session/request_permission', params: {
      sessionId: sid, toolCall: { toolCallId: 'tool-' + permSeq }, options,
    }});
  }
  emitStray(sid);
  finishWithText(sid, before, text);
  if (text === 'stale-after') {
    setTimeout(() => { try { chunk(sid, 'STALE-LATE'); } catch {} }, 20);
  }
});
`;

const SAFE_ENV: NodeJS.ProcessEnv = {
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
  ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
  ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
};

async function isolatedLaunch(spec: AcpLaunch): Promise<AcpTransport> {
  const processChild = spawn(spec.command, [...(spec.args ?? [])], {
    cwd: spec.cwd,
    env: { ...SAFE_ENV, ...spec.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (!processChild.stdin || !processChild.stdout || !processChild.stderr) {
    throw new Error('ACP test pipes unavailable');
  }
  let exited = false;
  const done = new Promise<{ exitCode: number | null; signal: string | null }>(resolve => {
    processChild.once('exit', (exitCode, signal) => {
      exited = true;
      resolve({ exitCode, signal });
    });
  });
  const waitForExit = (signal?: AbortSignal) => {
    if (exited) return Promise.resolve(true);
    return new Promise<boolean>(resolve => {
      const cleanup = () => {
        processChild.removeListener('exit', onExit);
        signal?.removeEventListener('abort', onAbort);
      };
      const onExit = () => { cleanup(); resolve(true); };
      const onAbort = () => { cleanup(); resolve(false); };
      processChild.once('exit', onExit);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  };
  processChild.stderr.resume();
  return {
    child: {
      stdin: processChild.stdin, stdout: processChild.stdout, stderr: processChild.stderr,
      done, terminate: () => { processChild.kill(); }, waitForExit,
    },
    sdk: sdkFromSource,
    fiber: { async dispose() {} },
  };
}

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) {
    try { await cleanup.pop()!(); } catch { /* test cleanup is best effort */ }
  }
});

function workspaceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'sf-link-other-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const stateFile = join(root, 'state.json');
  return { root, workspace, stateFile };
}

interface PeerState {
  sessions: Array<{
    sessionId: string; cwd: string; title?: string; updatedAt?: string;
    history: Array<{ role: 'user' | 'assistant'; text: string }>;
    hidden?: boolean; archived?: boolean;
  }>;
  contradictions?: Array<{ sessionId: string; cwd: string; title?: string; updatedAt?: string }>;
  nextId?: number;
  prompts: Array<{ sessionId: string; text: string }>;
  listCalls?: number;
  loadCalls?: number;
  agentName?: string;
  agentVersion?: string;
  hideNew?: boolean;
  authRequired?: boolean;
  loadAuth?: boolean;
  rejectLoad?: boolean;
  loadDelayMs?: number;
  lastPromptKeys?: string[];
  lastPromptRaw?: string;
  lastNewKeys?: string[];
  lastNewRaw?: string;
}

function seed(stateFile: string, sessions: PeerState['sessions'], extra: Partial<PeerState> = {}) {
  writeFileSync(stateFile, JSON.stringify({
    sessions, nextId: 100, prompts: [], listCalls: 0, ...extra,
  }), 'utf8');
}

function readState(stateFile: string): PeerState {
  return JSON.parse(readFileSync(stateFile, 'utf8')) as PeerState;
}

/** Simulates another client mutating the persisted session between two observe calls. */
function appendExternal(
  stateFile: string,
  sessionId: string,
  turns: Array<{ role: 'user' | 'assistant'; text: string }>,
  updatedAt?: string,
) {
  const state = readState(stateFile);
  const session = state.sessions.find(entry => entry.sessionId === sessionId);
  if (!session) throw new Error(`missing seeded session ${sessionId}`);
  session.history.push(...turns);
  if (updatedAt !== undefined) session.updatedAt = updatedAt;
  writeFileSync(stateFile, JSON.stringify(state), 'utf8');
  return state;
}

function updatePeer(stateFile: string, edit: (state: PeerState) => void): void {
  const state = readState(stateFile);
  edit(state);
  writeFileSync(stateFile, JSON.stringify(state), 'utf8');
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the synthetic peer state');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

type SyntheticTurn = { role: 'user' | 'assistant'; text: string };

interface SyntheticHooks {
  list?: (input: { cwd?: string; cursor?: string | null }) => Promise<{ sessions: AcpSessionSummary[]; nextCursor: string | null }>;
  load?: (sessionId: string, cwd: string) => Promise<AcpLoadResult>;
  refresh?: (sessionId: string, cwd: string) => Promise<AcpLoadResult>;
  prompt?: (sessionId: string, text: string) => Promise<{ text: string; stopReason: string }>;
  newSession?: (cwd: string) => Promise<string>;
}

interface SyntheticClient extends PersistentAcpClient {
  sessions: Array<{ sessionId: string; cwd: string; title?: string; updatedAt?: string | null; archived?: boolean }>;
  histories: Map<string, SyntheticTurn[]>;
  prompts: Array<{ sessionId: string; text: string }>;
  calls: { list: number; load: number; refresh: number; prompt: number; newSession: number; release: number };
  hooks: SyntheticHooks;
}

function syntheticClient(key: string, seed: {
  sessions?: SyntheticClient['sessions'];
  histories?: Record<string, SyntheticTurn[]>;
} = {}): SyntheticClient {
  const sessions = (seed.sessions ?? []).map(entry => ({ ...entry }));
  const histories = new Map<string, SyntheticTurn[]>();
  for (const [id, turns] of Object.entries(seed.histories ?? {})) histories.set(id, turns.map(turn => ({ ...turn })));
  const client: SyntheticClient = {
    key,
    initialized: {
      protocolVersion: 1,
      agentInfo: { name: 'fake-other-acp', version: '1.0.0' },
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
      authMethods: [],
    },
    permissions: { allow_once: 0, reject_once: 0, cancelled: 0 },
    sessions,
    histories,
    prompts: [],
    calls: { list: 0, load: 0, refresh: 0, prompt: 0, newSession: 0, release: 0 },
    hooks: {},
    async listSessions(input = {}) {
      client.calls.list++;
      if (client.hooks.list) return client.hooks.list(input);
      return { sessions: sessions.map(entry => ({ ...entry })), nextCursor: null };
    },
    async loadSession(sessionId, cwd) {
      client.calls.load++;
      if (client.hooks.load) return client.hooks.load(sessionId, cwd);
      return { configOptions: null, replay: (histories.get(sessionId) ?? []).map(turn => ({ ...turn })) };
    },
    async refreshSession(sessionId, cwd) {
      client.calls.refresh++;
      if (client.hooks.refresh) return client.hooks.refresh(sessionId, cwd);
      return { configOptions: null, replay: (histories.get(sessionId) ?? []).map(turn => ({ ...turn })) };
    },
    async prompt(sessionId, text) {
      client.calls.prompt++;
      if (client.hooks.prompt) return client.hooks.prompt(sessionId, text);
      return { text: `回复:${text}`, stopReason: 'end_turn' };
    },
    async enqueuePrompt(sessionId, text, options) { return client.prompt(sessionId, text, options); },
    async cancel() { return false; },
    readModel(): AcpModelState | null { return null; },
    async setModel(): Promise<AcpModelState> { throw new Error('ACP model negotiation unsupported'); },
    releaseSession() { client.calls.release++; return true; },
    async newSession(cwd) {
      client.calls.newSession++;
      if (client.hooks.newSession) return client.hooks.newSession(cwd);
      const sessionId = `syn-new-${client.calls.newSession}`;
      sessions.push({ sessionId, cwd });
      histories.set(sessionId, []);
      return sessionId;
    },
  };
  return client;
}

async function makeSyntheticFixture(fixture: { workspace: string }, initial: SyntheticClient) {
  const state = { current: initial, account: 'acct-1' };
  const pool = {
    async acquire(): Promise<PersistentAcpClient> { return state.current; },
    async close(): Promise<void> {},
  };
  const driver = await createAcpLinkDriver({
    pool: pool as unknown as PersistentAcpClientPool,
    launch: {
      command: process.execPath, args: ['--synthetic-acp'], cwd: fixture.workspace,
      permissionPolicy: 'reject', key: 'synthetic-conn',
    },
    scope: { app: 'antigravity', deviceId: 'local', profileId: 'profile-synthetic', workspace: fixture.workspace },
    identity: {
      app: 'antigravity', deviceId: 'local', profileId: 'profile-synthetic', workspace: fixture.workspace,
      agentName: 'fake-other-acp', agentVersion: '1.0.0', accountRef: 'acct-1',
    },
    verifyServer: () => ({
      workspace: fixture.workspace, accountRef: state.account, agentName: 'fake-other-acp', agentVersion: '1.0.0',
    }),
    closePoolEntry: false,
  });
  cleanup.push(() => driver.close?.());
  return { driver, state };
}

function makePool(options: ConstructorParameters<typeof PersistentAcpClientPool>[0] = {}) {
  const pool = new PersistentAcpClientPool({ graceMs: 350, timeoutMs: 5000, launch: isolatedLaunch, ...options });
  cleanup.push(() => pool.shutdown(0));
  return pool;
}

interface FixtureOptions {
  workspace?: string;
  stateFile?: string;
  app?: AcpLinkApp;
  deviceId?: string;
  profileId?: string;
  env?: Record<string, string>;
  pool?: PersistentAcpClientPool;
  poolOptions?: ConstructorParameters<typeof PersistentAcpClientPool>[0];
  launch?: Partial<AcpLaunch>;
  identity?: Partial<AcpServerIdentity>;
  maxListPages?: number;
  verifyServer?: AcpLinkDriverOptions['verifyServer'] | null;
  closePoolEntry?: boolean;
  key?: string;
}

async function makeFixture(options: FixtureOptions = {}) {
  if ((options.workspace === undefined) !== (options.stateFile === undefined)) {
    throw new Error('Pass both workspace and stateFile when supplying a fixture');
  }
  const supplied = options.workspace !== undefined
    ? { workspace: options.workspace, stateFile: options.stateFile! }
    : workspaceFixture();
  const { workspace, stateFile } = supplied;
  const pool = options.pool ?? makePool(options.poolOptions);
  const app: AcpLinkApp = options.app ?? 'antigravity';
  const scope: LinkScope = {
    app, deviceId: options.deviceId ?? 'local', profileId: options.profileId ?? 'profile-1', workspace,
  };
  const launch: AcpLaunch = {
    ...(options.key === undefined ? {} : { key: options.key }),
    command: process.execPath,
    args: ['--input-type=commonjs', '-e', peer],
    cwd: workspace,
    env: { STATE_FILE: stateFile, ...(options.env ?? {}) },
    permissionPolicy: 'reject',
    ...(options.launch ?? {}),
  };
  const identity: AcpServerIdentity = {
    app, deviceId: scope.deviceId, profileId: scope.profileId, workspace,
    agentName: 'fake-other-acp', agentVersion: '1.0.0', accountRef: 'acct-1',
    ...(options.identity ?? {}),
  };
  const defaultVerifier: AcpServerVerifier = () => ({
    workspace,
    accountRef: identity.accountRef,
    agentName: identity.agentName,
    agentVersion: identity.agentVersion,
  });
  const verifier = options.verifyServer === null ? undefined : options.verifyServer ?? defaultVerifier;
  const config = {
    pool, launch, scope, identity,
    ...(options.maxListPages === undefined ? {} : { maxListPages: options.maxListPages }),
    ...(options.closePoolEntry === undefined ? {} : { closePoolEntry: options.closePoolEntry }),
    ...(verifier === undefined ? {} : { verifyServer: verifier }),
  } as unknown as AcpLinkDriverOptions;
  const driver = await createAcpLinkDriver(config);
  cleanup.push(() => driver.close?.());
  return { workspace, stateFile, pool, launch, scope, identity, driver };
}

function target(scope: LinkScope, nativeId: string, title = ''): LinkTarget {
  return { app: scope.app, deviceId: scope.deviceId, profileId: scope.profileId, workspace: scope.workspace, nativeId, title };
}

let requestSeq = 0;
function sendInput(targetValue: LinkTarget, text: string, extra: Partial<{
  history: Array<{ role: 'user' | 'assistant'; text: string; eventId: string }>;
  notes: string[]; model?: string;
}> = {}) {
  return {
    target: targetValue, requestId: `request-${++requestSeq}`, text,
    history: extra.history ?? [], notes: extra.notes ?? [], ...(extra.model === undefined ? {} : { model: extra.model }),
  };
}

describe('ACP LinkDriver / other apps', () => {
  it('confirms the SDK from DSH_SOURCE exposes listSessions and loadSession', () => {
    const proto = sdkFromSource.ClientSideConnection.prototype as Record<string, unknown>;
    expect(typeof proto.listSessions).toBe('function');
    expect(typeof proto.loadSession).toBe('function');
    expect(typeof proto.initialize).toBe('function');
  });

  it('lists every page, filters by trusted workspace, and keeps same-name sessions distinct', async () => {
    const fixture = workspaceFixture();
    const { workspace, stateFile } = fixture;
    seed(stateFile, [
      { sessionId: 's1', cwd: workspace, title: '同名', history: [{ role: 'user', text: 'one' }] },
      { sessionId: 's2', cwd: workspace, title: '同名', history: [] },
      { sessionId: 's3', cwd: workspace, title: '其他', history: [] },
      { sessionId: 's4', cwd: workspace, title: '同名', history: [] },
      { sessionId: 's5', cwd: workspace, title: '末页', history: [] },
      { sessionId: 'foreign', cwd: join(workspace, 'other'), title: '同名', history: [] },
    ]);
    const { driver, scope } = await makeFixture({ ...fixture, env: { PAGE_SIZE: '2', IGNORE_CWD: '1' } });
    expect(driver.capabilities.tiers.background).toBe('available');
    expect(driver.capabilities.tiers.sidebar).toBe('unsupported');
    expect(driver.capabilities.resume).toBe(true);
    expect(driver.capabilities.context).toBe(false);
    const all = await driver.list('');
    expect(all.complete).toBe(true);
    expect(all.targets.map(t => t.nativeId).sort()).toEqual(['s1', 's2', 's3', 's4', 's5']);
    expect(all.targets.every(t => t.app === scope.app && t.workspace === workspace && t.profileId === scope.profileId)).toBe(true);
    const same = await driver.list('同名');
    expect(same).toMatchObject({ complete: true });
    expect(same.targets.map(t => t.nativeId).sort()).toEqual(['s1', 's2', 's4']);
    expect(same.targets.every(t => t.title === '同名')).toBe(true);
    expect((await driver.list('s3')).targets.map(t => t.nativeId)).toEqual(['s3']);
    expect(readState(stateFile).listCalls).toBeGreaterThanOrEqual(3);
    const s1 = target(scope, 's1', '同名');
    const s2 = target(scope, 's2', '同名');
    expect(await driver.send(sendInput(s1, '甲'))).toMatchObject({ status: 'completed', reply: 'R1[甲]' });
    expect(await driver.send(sendInput(s2, '乙'))).toMatchObject({ status: 'completed', reply: 'R0[乙]' });
    const state = readState(stateFile);
    expect(state.sessions.find(s => s.sessionId === 's1')!.history.map(t => t.text)).toEqual(['one', '甲', 'R1[甲]']);
    expect(state.sessions.find(s => s.sessionId === 's2')!.history.map(t => t.text)).toEqual(['乙', 'R0[乙]']);
  });

  it('refuses repeated and endless cursors instead of hanging or reporting an empty list', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [
      { sessionId: 'a', cwd: fixture.workspace, title: 'a', history: [] },
      { sessionId: 'b', cwd: fixture.workspace, title: 'b', history: [] },
    ]);
    const repeated = await makeFixture({ ...fixture, env: { LOOP_CURSOR: 'same' } });
    await expect(repeated.driver.list('')).rejects.toMatchObject({ kind: 'incomplete', message: expect.stringMatching(/cursor loop/) });
    expect(await repeated.driver.inspect('a')).toEqual({ status: 'unknown' });
    const endlessFixture = workspaceFixture();
    seed(endlessFixture.stateFile, [{ sessionId: 'a', cwd: endlessFixture.workspace, title: 'a', history: [] }]);
    const endless = await makeFixture({ ...endlessFixture, env: { LOOP_CURSOR: 'endless', PAGE_SIZE: '1' }, maxListPages: 3 });
    await expect(endless.driver.list('')).rejects.toMatchObject({ kind: 'incomplete', message: expect.stringMatching(/exceeded 3 pages/) });
  });

  it('treats an authenticated empty list as complete and creates without sending a placeholder', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const { driver, scope } = await makeFixture(fixture);
    expect(await driver.list('')).toEqual({ targets: [], complete: true });
    expect(await driver.inspect('missing')).toEqual({ status: 'unknown' });
    const created = await driver.create({ title: '  新会话\n😀  ', requestId: 'create-1' });
    expect(created).toMatchObject({
      app: scope.app, deviceId: scope.deviceId, profileId: scope.profileId, workspace: fixture.workspace, title: '  新会话\n😀  ',
    });
    expect(created.nativeId).toBeTruthy();
    const after = readState(fixture.stateFile);
    expect(after.prompts).toEqual([]);
    expect(after.sessions.find(s => s.sessionId === created.nativeId)!.history).toEqual([]);
    expect(await driver.observe(created.nativeId)).toEqual([]);
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'ready', target: { ...created, title: '' } });
    expect((await driver.list('')).targets.map(t => t.nativeId)).toEqual([created.nativeId]);
  });

  it('returns fresh confirmed turns from observe after a send on an existing session', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'fresh-1', cwd: fixture.workspace, title: '新鲜性',
      history: [{ role: 'user', text: '旧问题' }, { role: 'assistant', text: '旧回答' }],
    }]);
    const { driver, scope } = await makeFixture(fixture);
    const before = await driver.observe('fresh-1');
    expect(before.map(t => ({ role: t.role, text: t.text }))).toEqual([
      { role: 'user', text: '旧问题' }, { role: 'assistant', text: '旧回答' },
    ]);
    const sent = await driver.send(sendInput(target(scope, 'fresh-1', '新鲜性'), '新问题\n带换行 😀'));
    expect(sent).toEqual({ status: 'completed', reply: 'R2[新问题\n带换行 😀]' });
    const after = await driver.observe('fresh-1');
    expect(after.map(t => ({ role: t.role, text: t.text }))).toEqual([
      { role: 'user', text: '旧问题' }, { role: 'assistant', text: '旧回答' },
      { role: 'user', text: '新问题\n带换行 😀' }, { role: 'assistant', text: 'R2[新问题\n带换行 😀]' },
    ]);
    expect(new Set(after.map(t => t.eventId)).size).toBe(4);
    expect(after.slice(2).every(t => t.eventId.startsWith('acp-send:'))).toBe(true);
    // Re-observing the same live view is stable and never duplicates a turn.
    expect(await driver.observe('fresh-1')).toEqual(after);
  }, 15000);

  it('returns turns sent on a freshly created session without inventing any before send', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const { driver, scope } = await makeFixture(fixture);
    const created = await driver.create({ title: '新会话', requestId: 'create-fresh' });
    expect(await driver.observe(created.nativeId)).toEqual([]);
    const sent = await driver.send(sendInput(target(scope, created.nativeId, created.title), '  首轮原文\n😀  '));
    expect(sent).toEqual({ status: 'completed', reply: 'R0[  首轮原文\n😀  ]' });
    const observed = await driver.observe(created.nativeId);
    expect(observed.map(t => ({ role: t.role, text: t.text }))).toEqual([
      { role: 'user', text: '  首轮原文\n😀  ' }, { role: 'assistant', text: 'R0[  首轮原文\n😀  ]' },
    ]);
    expect(observed.every(t => t.eventId.startsWith('acp-send:'))).toBe(true);
    expect(new Set(observed.map(t => t.eventId)).size).toBe(2);
    expect(await driver.observe(created.nativeId)).toEqual(observed);
  }, 15000);

  it('does not append any turn to the observed view when a send is rejected', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const { driver, scope } = await makeFixture(fixture);
    const created = await driver.create({ title: '拒绝', requestId: 'create-reject' });
    const rejectedNotes = await driver.send(
      sendInput(target(scope, created.nativeId, created.title), '带备注', { notes: ['备注'] }),
    );
    expect(rejectedNotes.status).toBe('rejected');
    expect(await driver.observe(created.nativeId)).toEqual([]);
    const refused = await driver.send(sendInput(target(scope, created.nativeId, created.title), 'refuse'));
    expect(refused).toEqual({ status: 'rejected', reason: 'ACP prompt refused' });
    expect(await driver.observe(created.nativeId)).toEqual([]);
  }, 15000);

  it('never turns an authentication failure into an empty complete list', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{ sessionId: 'secret', cwd: fixture.workspace, title: '同名', history: [] }]);
    const { driver, scope } = await makeFixture({ ...fixture, env: { AUTH_REQUIRED: '1' } });
    expect(driver.capabilities.tiers.background).toBe('auth');
    expect(driver.capabilities.resume).toBe(false);
    expect(driver.capabilities.observe).toBe(false);
    expect(driver.capabilities.create).toBe(false);
    await expect(driver.list('')).rejects.toMatchObject({ kind: 'auth' });
    expect(await driver.inspect('secret')).toEqual({ status: 'auth' });
    const result = await driver.send(sendInput(target(scope, 'secret'), '不应发出'));
    expect(result).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/auth/i) });
    expect(readState(fixture.stateFile).prompts).toEqual([]);
    expect(readState(fixture.stateFile).sessions).toHaveLength(1);
    await expect(driver.create({ title: '不应新建', requestId: 'auth-create' })).rejects.toMatchObject({ kind: 'auth' });
    expect(readState(fixture.stateFile).sessions).toHaveLength(1);
  });

  it('continues the same native id after a backend restart and replays history separately', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const { driver, scope, pool, launch } = await makeFixture(fixture);
    const created = await driver.create({ title: '续接', requestId: 'c1' });
    const first = await driver.send(sendInput(target(scope, created.nativeId), '第一轮 😀\n'));
    expect(first).toMatchObject({ status: 'completed', reply: 'R0[第一轮 😀\n]' });
    expect(readState(fixture.stateFile).sessions).toHaveLength(1);
    expect(readState(fixture.stateFile).sessions[0]!.history).toHaveLength(2);
    const client = await pool.acquire(launch);
    await pool.close(client.key);
    expect(pool.size).toBe(0);
    expect(await driver.inspect(created.nativeId)).toMatchObject({ status: 'ready' });
    const observed = await driver.observe(created.nativeId);
    expect(observed.map(t => ({ role: t.role, text: t.text }))).toEqual([
      { role: 'user', text: '第一轮 😀\n' },
      { role: 'assistant', text: 'R0[第一轮 😀\n]' },
    ]);
    expect(observed.every(t => t.eventId.length > 0)).toBe(true);
    const second = await driver.send(sendInput(target(scope, created.nativeId), '第二轮'));
    expect(second).toMatchObject({ status: 'completed', reply: 'R2[第二轮]' });
    expect(readState(fixture.stateFile).sessions).toHaveLength(1);
    expect(readState(fixture.stateFile).sessions[0]!.sessionId).toBe(created.nativeId);
  }, 15000);

  it('reports uncertain once after a backend crash and resumes the same id without retrying the prompt', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const { driver, scope } = await makeFixture(fixture);
    const created = await driver.create({ title: '崩溃续接', requestId: 'c1' });
    const crashed = await driver.send(sendInput(target(scope, created.nativeId), 'crash'));
    expect(crashed.status).toBe('uncertain');
    expect(await driver.inspect(created.nativeId)).toMatchObject({ status: 'ready' });
    const resumed = await driver.send(sendInput(target(scope, created.nativeId), '恢复'));
    expect(resumed).toMatchObject({ status: 'completed', reply: 'R0[恢复]' });
    expect(readState(fixture.stateFile).prompts.filter(p => p.text === 'crash')).toHaveLength(1);
  }, 15000);

  it('rejects identity drift, workspace drift and unsafe launch/scope input', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const { driver, scope, pool, launch } = await makeFixture(fixture);
    const created = await driver.create({ title: 'drift', requestId: 'c1' });
    const state = readState(fixture.stateFile);
    writeFileSync(fixture.stateFile, JSON.stringify({ ...state, agentVersion: '9.9.9' }), 'utf8');
    await pool.close((await pool.acquire(launch)).key);
    await expect(driver.list('')).rejects.toMatchObject({ kind: 'identity' });
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'mismatch' });
    expect(await driver.send(sendInput(target(scope, created.nativeId), '不应发出'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/identity mismatch/i),
    });
    expect(readState(fixture.stateFile).prompts).toEqual([]);
    expect(readState(fixture.stateFile).sessions).toHaveLength(1);

    const driftFixture = workspaceFixture();
    seed(driftFixture.stateFile, []);
    const drifted = await makeFixture({ ...driftFixture, env: { DUP_DRIFT: '1' } });
    await expect(drifted.driver.list('')).rejects.toMatchObject({
      kind: 'workspace', message: expect.stringMatching(/changed workspace/),
    });

    const wrongIdentity = workspaceFixture();
    seed(wrongIdentity.stateFile, []);
    await expect(makeFixture({ ...wrongIdentity, identity: { agentVersion: '2.0.0' } }))
      .rejects.toMatchObject({ kind: 'identity' });
    const wrongPolicy = workspaceFixture();
    seed(wrongPolicy.stateFile, []);
    await expect(makeFixture({ ...wrongPolicy, launch: { permissionPolicy: 'allow_once' } }))
      .rejects.toThrow(/permissionPolicy/);
    const wrongScope = workspaceFixture();
    seed(wrongScope.stateFile, []);
    await expect(makeFixture({ ...wrongScope, identity: { profileId: 'other-profile' } }))
      .rejects.toMatchObject({ kind: 'identity' });
    const wrongWorkspace = workspaceFixture();
    seed(wrongWorkspace.stateFile, []);
    await expect(makeFixture({ ...wrongWorkspace, launch: { cwd: join(wrongWorkspace.workspace, '..') } }))
      .rejects.toMatchObject({ kind: 'workspace' });
  }, 15000);

  it('requires independent workspace/account attestation and rejects missing or drifted evidence without side effects', async () => {
    const noVerifier = workspaceFixture();
    seed(noVerifier.stateFile, []);
    await expect(makeFixture({ ...noVerifier, verifyServer: null })).rejects.toMatchObject({ kind: 'identity' });
    expect(readState(noVerifier.stateFile)).toMatchObject({ sessions: [], prompts: [] });

    const booleanVerifier = workspaceFixture();
    seed(booleanVerifier.stateFile, []);
    await expect(makeFixture({
      ...booleanVerifier, verifyServer: (() => true) as unknown as AcpServerVerifier,
    })).rejects.toMatchObject({ kind: 'identity' });
    expect(readState(booleanVerifier.stateFile)).toMatchObject({ sessions: [], prompts: [] });

    const missingAccountRef = workspaceFixture();
    seed(missingAccountRef.stateFile, []);
    await expect(makeFixture({
      ...missingAccountRef, identity: { accountRef: undefined as unknown as string },
    })).rejects.toMatchObject({ kind: 'identity' });
    expect(readState(missingAccountRef.stateFile)).toMatchObject({ sessions: [], prompts: [] });

    const wrongWorkspaceEvidence = workspaceFixture();
    seed(wrongWorkspaceEvidence.stateFile, []);
    await expect(makeFixture({
      ...wrongWorkspaceEvidence,
      verifyServer: () => ({
        workspace: join(wrongWorkspaceEvidence.workspace, 'other'), accountRef: 'acct-1',
        agentName: 'fake-other-acp', agentVersion: '1.0.0',
      }),
    })).rejects.toMatchObject({ kind: 'identity' });
    expect(readState(wrongWorkspaceEvidence.stateFile)).toMatchObject({ sessions: [], prompts: [] });

    const drift = workspaceFixture();
    seed(drift.stateFile, []);
    let account = 'acct-1';
    let attestedWorkspace = drift.workspace;
    const { driver, scope } = await makeFixture({
      ...drift,
      verifyServer: () => ({
        workspace: attestedWorkspace, accountRef: account,
        agentName: 'fake-other-acp', agentVersion: '1.0.0',
      }),
    });
    const created = await driver.create({ title: 'attest', requestId: 'c1' });
    account = 'acct-2';
    await expect(driver.list('')).rejects.toMatchObject({ kind: 'identity' });
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'mismatch' });
    expect(await driver.send(sendInput(target(scope, created.nativeId), '不应发出'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/attestation|identity/i),
    });
    await expect(driver.create({ title: '不应新建', requestId: 'c2' })).rejects.toMatchObject({ kind: 'identity' });
    expect(readState(drift.stateFile).prompts).toEqual([]);
    expect(readState(drift.stateFile).sessions).toHaveLength(1);
    account = 'acct-1';
    attestedWorkspace = join(drift.workspace, 'elsewhere');
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'mismatch' });
    expect(await driver.send(sendInput(target(scope, created.nativeId), '也不应发出'))).toMatchObject({ status: 'rejected' });
    expect(readState(drift.stateFile).prompts).toEqual([]);
    expect(readState(drift.stateFile).sessions).toHaveLength(1);
  }, 15000);

  it('always rejects permission requests and never selects allow_once', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const { driver, scope, pool, launch } = await makeFixture(fixture);
    const created = await driver.create({ title: '权限', requestId: 'c1' });
    const acceptedTarget = target(scope, created.nativeId);
    expect(await driver.send(sendInput(acceptedTarget, 'perm'))).toEqual({
      status: 'completed', reply: 'R0[permission=deny-1]',
    });
    let client = await pool.acquire(launch);
    expect(client.permissions).toEqual({ allow_once: 0, reject_once: 1, cancelled: 0 });
    expect(await driver.send(sendInput(acceptedTarget, 'perm-only'))).toEqual({
      status: 'completed', reply: 'R2[permission=cancelled]',
    });
    client = await pool.acquire(launch);
    expect(client.permissions).toEqual({ allow_once: 0, reject_once: 1, cancelled: 1 });
  });

  it('keeps user text verbatim and rejects non-empty history or notes before dispatch', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const { driver, scope } = await makeFixture(fixture);
    const created = await driver.create({ title: '原文', requestId: 'c1' });
    const acceptedTarget = target(scope, created.nativeId);
    const history = [{ role: 'user' as const, text: '旧上下文', eventId: 'e1' }];
    const rejectedHistory = await driver.send(sendInput(acceptedTarget, '正文', { history }));
    expect(rejectedHistory).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/isolate history or notes/) });
    const rejectedNotes = await driver.send(sendInput(acceptedTarget, '正文', { notes: ['备注'] }));
    expect(rejectedNotes).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/isolate history or notes/) });
    expect(readState(fixture.stateFile).prompts).toEqual([]);
    expect(readState(fixture.stateFile).sessions).toHaveLength(1);
    const original = '  前后空白\n中文😀 `code`  \n';
    expect(await driver.send(sendInput(acceptedTarget, original))).toEqual({
      status: 'completed', reply: 'R0[' + original + ']',
    });
    expect(readState(fixture.stateFile).prompts[0]!.text).toBe(original);
  });

  it('does not mix load replay, stray session updates, thoughts or stale updates into answers', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'old-1', cwd: fixture.workspace, title: '旧会话',
      history: [{ role: 'user', text: '旧问题' }, { role: 'assistant', text: '旧回答-REPLAY' }],
    }]);
    const { driver, scope } = await makeFixture(fixture);
    const observed = await driver.observe('old-1');
    expect(observed.map(t => ({ role: t.role, text: t.text }))).toEqual([
      { role: 'user', text: '旧问题' }, { role: 'assistant', text: '旧回答-REPLAY' },
    ]);
    const acceptedTarget = target(scope, 'old-1', '旧会话');
    const answer = await driver.send(sendInput(acceptedTarget, '新问题'));
    expect(answer).toEqual({ status: 'completed', reply: 'R2[新问题]' });
    expect(answer.reply).not.toContain('旧回答-REPLAY');
    expect(answer.reply).not.toContain('旧问题');
    const stale = await driver.send(sendInput(acceptedTarget, 'stale-after'));
    expect(stale).toEqual({ status: 'completed', reply: 'R4[stale-after]' });
    await new Promise(resolve => setTimeout(resolve, 120));
    const clean = await driver.send(sendInput(acceptedTarget, '清理'));
    expect(clean).toEqual({ status: 'completed', reply: 'R6[清理]' });
    expect(clean.reply).not.toContain('STALE-LATE');
    expect(clean.reply).not.toContain('WRONG-SESSION');
    expect(clean.reply).not.toContain('THOUGHT-ONLY');
  }, 15000);

  it('times out as uncertain, retires the stream, and prevents late updates from contaminating later turns', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const { driver, scope, pool } = await makeFixture({
      ...fixture, poolOptions: { timeoutMs: 2500, graceMs: 250 }, env: { LATE_MS: '2700' },
    });
    const created = await driver.create({ title: '超时', requestId: 'c1' });
    const acceptedTarget = target(scope, created.nativeId);
    const timedOut = await driver.send(sendInput(acceptedTarget, 'hang'));
    expect(timedOut).toMatchObject({ status: 'uncertain', reason: expect.stringMatching(/timed out/i) });
    expect(readState(fixture.stateFile).prompts.filter(p => p.text === 'hang')).toHaveLength(1);
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(pool.size).toBe(0);
    const later = await driver.send(sendInput(acceptedTarget, '超时之后'));
    expect(later).toEqual({ status: 'completed', reply: 'R0[超时之后]' });
    expect(readState(fixture.stateFile).prompts.filter(p => p.text === 'hang')).toHaveLength(1);
    expect(later.reply).not.toContain('LATE-AFTER-TIMEOUT');
  }, 15000);

  it('reports unsupported capabilities honestly when load or list is absent and rejects wrong protocol', async () => {
    const noLoad = workspaceFixture();
    seed(noLoad.stateFile, [{ sessionId: 'x', cwd: noLoad.workspace, history: [] }]);
    const noLoadFixture = await makeFixture({ ...noLoad, env: { NO_LOAD: '1' } });
    expect(noLoadFixture.driver.capabilities).toMatchObject({
      tiers: { background: 'unsupported', sidebar: 'unsupported' },
      resume: false, observe: false, create: true, context: false,
    });
    expect((await noLoadFixture.driver.list('')).targets.map(t => t.nativeId)).toEqual(['x']);
    expect(await noLoadFixture.driver.send(sendInput(target(noLoadFixture.scope, 'x'), 'hello'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/loading unsupported/i),
    });
    expect(readState(noLoad.stateFile).prompts).toEqual([]);
    expect(readState(noLoad.stateFile).sessions).toHaveLength(1);

    const noList = workspaceFixture();
    seed(noList.stateFile, []);
    const noListFixture = await makeFixture({ ...noList, env: { NO_LIST: '1' } });
    expect(noListFixture.driver.capabilities.tiers.background).toBe('unsupported');
    expect(noListFixture.driver.capabilities.resume).toBe(false);
    await expect(noListFixture.driver.list('')).rejects.toMatchObject({ kind: 'unsupported' });
    expect(await noListFixture.driver.inspect('any')).toEqual({ status: 'unsupported' });
    expect(readState(noList.stateFile)).toMatchObject({ sessions: [], prompts: [] });

    const wrongProto = workspaceFixture();
    await expect(makeFixture({ ...wrongProto, env: { WRONG_PROTO: '1' } })).rejects.toThrow(/version mismatch/);
  }, 15000);

  it('keeps legacy pool newSession/prompt working when the server lacks list/load', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const pool = makePool();
    const spec: AcpLaunch = {
      key: 'legacy', command: process.execPath, args: ['--input-type=commonjs', '-e', peer],
      cwd: fixture.workspace,
      env: { STATE_FILE: fixture.stateFile, NO_LOAD: '1', NO_LIST: '1' },
      permissionPolicy: 'reject',
    };
    const client = await pool.acquire(spec);
    expect(client.initialized.agentCapabilities?.loadSession).toBeUndefined();
    expect(client.initialized.agentCapabilities?.sessionCapabilities).toBeUndefined();
    const sid = await client.newSession(fixture.workspace);
    expect(await client.prompt(sid, '旧调用 😀')).toEqual({ text: 'R0[旧调用 😀]', stopReason: 'end_turn' });
    await expect(client.listSessions({ cwd: fixture.workspace })).rejects.toThrow(/listing unsupported/);
    await expect(client.loadSession(sid, fixture.workspace)).rejects.toThrow(/loading unsupported/);
    const second = await client.newSession(fixture.workspace);
    expect(second).not.toBe(sid);
    expect(await client.prompt(second, '第二次')).toEqual({ text: 'R0[第二次]', stopReason: 'end_turn' });
    expect(await pool.close('legacy')).toMatchObject({ treeExited: true });
    expect(pool.size).toBe(0);
  }, 15000);

  it('explains no-service evidence for the three non-host apps without claiming availability', () => {
    const antigravity = explainOtherAppWithoutService('antigravity');
    expect(antigravity.capabilities.tiers).toEqual({
      sidebar: 'unsupported', background: 'auth', task: 'unknown', connector: 'setup',
    });
    expect(antigravity.capabilities).toMatchObject({ create: false, resume: false, context: false, observe: false });
    expect(antigravity.reasons.background).toMatch(/Authentication required|-32000/);
    const workbuddy = explainOtherAppWithoutService('workbuddy');
    expect(workbuddy.capabilities.tiers).toEqual({
      sidebar: 'unknown', background: 'unknown', task: 'setup', connector: 'setup',
    });
    expect(workbuddy.reasons.background).toMatch(/未完成握手|不能证明/);
    const zcode = explainOtherAppWithoutService('zcode');
    expect(zcode.capabilities.tiers).toEqual({
      sidebar: 'unknown', background: 'unsupported', task: 'unsupported', connector: 'setup',
    });
    expect(zcode.reasons.background).toMatch(/私有接口/);
    const second = explainOtherAppWithoutService('antigravity');
    second.capabilities.tiers.sidebar = 'available';
    expect(explainOtherAppWithoutService('antigravity').capabilities.tiers.sidebar).toBe('unsupported');
    expect(() => explainOtherAppWithoutService('dsh' as AcpLinkApp)).toThrow(RangeError);
  });

  it('re-reads the full authoritative history when another client appends and bumps updatedAt on the same connection', async () => {
    const fixture = workspaceFixture();
    const seeded = [
      { role: 'user' as const, text: '旧一' }, { role: 'assistant' as const, text: '旧答一' },
      { role: 'user' as const, text: '旧二' }, { role: 'assistant' as const, text: '旧答二' },
      { role: 'user' as const, text: '旧三' }, { role: 'assistant' as const, text: '旧答三' },
    ];
    seed(fixture.stateFile, [{
      sessionId: 'shared-1', cwd: fixture.workspace, title: '共享', updatedAt: '2026-12-29T00:00:00.000Z', history: seeded,
    }]);
    const { driver, pool, launch } = await makeFixture(fixture);
    const clientBefore = await pool.acquire(launch);
    const first = await driver.observe('shared-1');
    expect(first.map(t => ({ role: t.role, text: t.text }))).toEqual(seeded);
    expect(first.every(t => t.eventId.startsWith('acp-load:shared-1:'))).toBe(true);
    expect(new Set(first.map(t => t.eventId)).size).toBe(6);
    const loadsBefore = readState(fixture.stateFile).loadCalls ?? 0;

    // Another client appends two turns to the same persisted session and updates the version.
    appendExternal(fixture.stateFile, 'shared-1', [
      { role: 'user', text: '外部问题' }, { role: 'assistant', text: '外部回答' },
    ], '2026-12-29T00:00:05.000Z');

    const refreshed = await driver.observe('shared-1');
    expect(refreshed).toHaveLength(8);
    expect(refreshed.slice(0, 6)).toEqual(first);
    expect(refreshed.slice(6).map(t => ({ role: t.role, text: t.text }))).toEqual([
      { role: 'user', text: '外部问题' }, { role: 'assistant', text: '外部回答' },
    ]);
    expect(new Set(refreshed.map(t => t.eventId)).size).toBe(8);
    const after = readState(fixture.stateFile);
    expect(after.loadCalls).toBe(loadsBefore + 1);
    expect(after.prompts).toEqual([]);
    // The shared connection was refreshed in place, not recreated or torn down.
    expect(pool.size).toBe(1);
    expect(await pool.acquire(launch)).toBe(clientBefore);
    // Re-observing at the recorded version serves the same view without another reload.
    expect(await driver.observe('shared-1')).toEqual(refreshed);
    expect(readState(fixture.stateFile).loadCalls).toBe(loadsBefore + 1);
  }, 15000);

  it('refreshes on every read when the server omits updatedAt and stays stable across repeated reads', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'no-ts', cwd: fixture.workspace, history: [
        { role: 'user', text: '一' }, { role: 'assistant', text: '答一' },
      ],
    }]);
    const { driver } = await makeFixture(fixture);
    const first = await driver.observe('no-ts');
    expect(first.map(t => t.text)).toEqual(['一', '答一']);
    appendExternal(fixture.stateFile, 'no-ts', [
      { role: 'user', text: '二' }, { role: 'assistant', text: '答二' },
      { role: 'user', text: '三' }, { role: 'assistant', text: '答三' },
    ]);
    const second = await driver.observe('no-ts');
    expect(second.map(t => t.text)).toEqual(['一', '答一', '二', '答二', '三', '答三']);
    expect(second.slice(0, 2)).toEqual(first);
    expect(new Set(second.map(t => t.eventId)).size).toBe(6);
    const loads = readState(fixture.stateFile).loadCalls ?? 0;
    const third = await driver.observe('no-ts');
    expect(third).toEqual(second);
    expect(readState(fixture.stateFile).loadCalls).toBe(loads + 1);
    expect(readState(fixture.stateFile).prompts).toEqual([]);
  }, 15000);

  it('shares one reload between concurrent repeated observes of the same session', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'dup-1', cwd: fixture.workspace, updatedAt: 'v1', history: [
        { role: 'user', text: '旧' }, { role: 'assistant', text: '旧答' },
      ],
    }]);
    const { driver } = await makeFixture(fixture);
    expect(await driver.observe('dup-1')).toHaveLength(2);
    appendExternal(fixture.stateFile, 'dup-1', [
      { role: 'user', text: '新问' }, { role: 'assistant', text: '新答' },
    ], 'v2');
    const loadsBefore = readState(fixture.stateFile).loadCalls ?? 0;
    const [left, right] = await Promise.all([driver.observe('dup-1'), driver.observe('dup-1')]);
    expect(left).toEqual(right);
    expect(left.map(t => t.text)).toEqual(['旧', '旧答', '新问', '新答']);
    expect(readState(fixture.stateFile).loadCalls).toBe(loadsBefore + 1);
    expect(new Set(left.map(t => t.eventId)).size).toBe(4);
  }, 15000);

  it('follows a shortened authoritative history while keeping locally confirmed sends', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'shrink-1', cwd: fixture.workspace, updatedAt: 'v1', history: [
        { role: 'user', text: '旧一' }, { role: 'assistant', text: '旧答一' },
        { role: 'user', text: '旧二' }, { role: 'assistant', text: '旧答二' },
      ],
    }]);
    const { driver, scope } = await makeFixture(fixture);
    const first = await driver.observe('shrink-1');
    expect(first).toHaveLength(4);
    const sent = await driver.send(sendInput(target(scope, 'shrink-1'), '本连接发送'));
    expect(sent).toEqual({ status: 'completed', reply: 'R4[本连接发送]' });
    const withSend = await driver.observe('shrink-1');
    expect(withSend).toHaveLength(6);
    expect(withSend.slice(4).map(t => t.text)).toEqual(['本连接发送', 'R4[本连接发送]']);
    expect(withSend.slice(4).every(t => t.eventId.startsWith('acp-send:'))).toBe(true);

    // Another client truncates the persisted history back to the first two turns.
    updatePeer(fixture.stateFile, (state) => {
      state.sessions[0]!.history = state.sessions[0]!.history.slice(0, 2);
      state.sessions[0]!.updatedAt = 'v2';
    });

    const shrunk = await driver.observe('shrink-1');
    // Historical turns removed by the server disappear from the authoritative view.
    expect(shrunk.slice(0, 2)).toEqual(first.slice(0, 2));
    expect(shrunk.some(t => t.text === '旧二' || t.text === '旧答二')).toBe(false);
    // The two turns confirmed by this connection are never dropped by a reload.
    expect(shrunk).toHaveLength(4);
    expect(shrunk.slice(2)).toEqual(withSend.slice(4));
    expect(new Set(shrunk.map(t => t.eventId)).size).toBe(4);
    expect(readState(fixture.stateFile).prompts).toEqual([{ sessionId: 'shrink-1', text: '本连接发送' }]);
  }, 15000);

  it('never reuses a dropped cached event id for a newly discovered turn after the history shrinks', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'reuse-1', cwd: fixture.workspace, updatedAt: 'v1', history: [
        { role: 'user', text: '甲' }, { role: 'assistant', text: '答甲' },
        { role: 'user', text: '乙' }, { role: 'assistant', text: '答乙' },
      ],
    }]);
    const { driver } = await makeFixture(fixture);
    const first = await driver.observe('reuse-1');
    expect(first.map(t => t.eventId)).toEqual([
      'acp-load:reuse-1:0', 'acp-load:reuse-1:1', 'acp-load:reuse-1:2', 'acp-load:reuse-1:3',
    ]);
    updatePeer(fixture.stateFile, (state) => {
      // Truncate to the first pair, then append two different turns from another client.
      state.sessions[0]!.history = [
        { role: 'user', text: '甲' }, { role: 'assistant', text: '答甲' },
        { role: 'user', text: '丙' }, { role: 'assistant', text: '答丙' },
      ];
      state.sessions[0]!.updatedAt = 'v2';
    });
    const second = await driver.observe('reuse-1');
    expect(second.map(t => t.text)).toEqual(['甲', '答甲', '丙', '答丙']);
    expect(second.slice(0, 2)).toEqual(first.slice(0, 2));
    // Ids of the dropped turns must not be recycled for the new turns.
    expect(second.slice(2).map(t => t.eventId)).not.toContain('acp-load:reuse-1:2');
    expect(second.slice(2).map(t => t.eventId)).not.toContain('acp-load:reuse-1:3');
    expect(new Set(second.map(t => t.eventId)).size).toBe(4);
    expect(await driver.observe('reuse-1')).toEqual(second);
  }, 15000);

  it('reports login loss during list or refresh as an explicit auth failure, never returning the cached view', async () => {
    const loadFixture = workspaceFixture();
    seed(loadFixture.stateFile, [{
      sessionId: 'auth-load', cwd: loadFixture.workspace, updatedAt: 'v1', history: [
        { role: 'user', text: '旧' }, { role: 'assistant', text: '答' },
      ],
    }]);
    const loadCase = await makeFixture(loadFixture);
    expect(await loadCase.driver.observe('auth-load')).toHaveLength(2);
    updatePeer(loadFixture.stateFile, (state) => {
      state.sessions[0]!.updatedAt = 'v2';
      state.sessions[0]!.history.push({ role: 'user', text: '没读到的新问' }, { role: 'assistant', text: '没读到的新答' });
      state.loadAuth = true;
    });
    await expect(loadCase.driver.observe('auth-load')).rejects.toMatchObject({ kind: 'auth' });
    expect(loadCase.driver.capabilities.observe).toBe(false);
    expect(loadCase.driver.capabilities.create).toBe(false);
    expect(loadCase.driver.capabilities.tiers.background).toBe('auth');
    // After a fresh connection the restored login can read the authoritative history again.
    updatePeer(loadFixture.stateFile, (state) => { state.loadAuth = false; state.sessions[0]!.updatedAt = 'v3'; });
    await loadCase.pool.close((await loadCase.pool.acquire(loadCase.launch)).key);
    const recovered = await loadCase.driver.observe('auth-load');
    expect(recovered.map(t => t.text)).toEqual(['旧', '答', '没读到的新问', '没读到的新答']);

    const listFixture = workspaceFixture();
    seed(listFixture.stateFile, [{
      sessionId: 'auth-list', cwd: listFixture.workspace, updatedAt: 'v1', history: [
        { role: 'user', text: '旧' }, { role: 'assistant', text: '答' },
      ],
    }]);
    const listCase = await makeFixture(listFixture);
    expect(await listCase.driver.observe('auth-list')).toHaveLength(2);
    updatePeer(listFixture.stateFile, (state) => {
      state.sessions[0]!.updatedAt = 'v2';
      state.sessions[0]!.history.push({ role: 'user', text: '侧端' }, { role: 'assistant', text: '侧答' });
      state.authRequired = true;
    });
    await expect(listCase.driver.observe('auth-list')).rejects.toMatchObject({ kind: 'auth' });
    expect(listCase.driver.capabilities.observe).toBe(false);
    expect(listCase.driver.capabilities.tiers.background).toBe('auth');
    expect(readState(listFixture.stateFile).prompts).toEqual([]);
    expect(readState(loadFixture.stateFile).prompts).toEqual([]);
  }, 15000);

  it('refuses to serve the cached view when the independent server attestation is revoked', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'rev-1', cwd: fixture.workspace, updatedAt: 'v1', history: [
        { role: 'user', text: '旧' }, { role: 'assistant', text: '答' },
      ],
    }]);
    let account = 'acct-1';
    const { driver } = await makeFixture({
      ...fixture,
      verifyServer: () => ({
        workspace: fixture.workspace, accountRef: account, agentName: 'fake-other-acp', agentVersion: '1.0.0',
      }),
    });
    expect(await driver.observe('rev-1')).toHaveLength(2);
    account = 'acct-2';
    appendExternal(fixture.stateFile, 'rev-1', [
      { role: 'user', text: '外部问' }, { role: 'assistant', text: '外部答' },
    ], 'v2');
    await expect(driver.observe('rev-1')).rejects.toMatchObject({ kind: 'identity' });
    expect(await driver.inspect('rev-1')).toEqual({ status: 'mismatch' });
    // Restoring the attested account lets the same live connection refresh and read again.
    account = 'acct-1';
    const recovered = await driver.observe('rev-1');
    expect(recovered.map(t => t.text)).toEqual(['旧', '答', '外部问', '外部答']);
  }, 15000);

  it('refuses to refresh while a prompt is in flight and never disturbs it', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'busy-1', cwd: fixture.workspace, updatedAt: 'v1', history: [
        { role: 'user', text: '旧一' }, { role: 'assistant', text: '旧答一' },
      ],
    }]);
    const { driver, scope, pool, launch } = await makeFixture(fixture);
    expect(await driver.observe('busy-1')).toHaveLength(2);
    const inflight = driver.send(sendInput(target(scope, 'busy-1'), 'hang'));
    await waitFor(() => readState(fixture.stateFile).prompts.length === 1);
    expect(readState(fixture.stateFile).prompts.map(p => p.text)).toEqual(['hang']);
    const loadsBefore = readState(fixture.stateFile).loadCalls ?? 0;
    // Another client changes the persisted session while this connection is mid-prompt.
    appendExternal(fixture.stateFile, 'busy-1', [
      { role: 'user', text: '外部问' }, { role: 'assistant', text: '外部答' },
    ], 'v2');
    // The cached two turns are not returned as fresh; the busy state is reported instead.
    await expect(driver.observe('busy-1')).rejects.toMatchObject({
      kind: 'rejected', message: expect.stringMatching(/busy|refresh/i),
    });
    expect(readState(fixture.stateFile).loadCalls).toBe(loadsBefore);
    // The in-flight prompt stays the only prompt and settles normally when cancelled.
    const client = await pool.acquire(launch);
    expect(await client.cancel('busy-1')).toBe(true);
    await expect(inflight).resolves.toMatchObject({ status: 'rejected', reason: expect.stringMatching(/cancelled/i) });
    expect(readState(fixture.stateFile).prompts.map(p => p.text)).toEqual(['hang']);
    // Once idle, the same connection refreshes to the authoritative history without re-prompting.
    const after = await driver.observe('busy-1');
    expect(after.map(t => t.text)).toEqual(['旧一', '旧答一', '外部问', '外部答']);
    expect(readState(fixture.stateFile).prompts.map(p => p.text)).toEqual(['hang']);
  }, 15000);

  it('lets a send started during a refresh wait for it and keeps the reply intact', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'gate-1', cwd: fixture.workspace, updatedAt: 'v1', history: [
        { role: 'user', text: '旧' }, { role: 'assistant', text: '旧答' },
      ],
    }]);
    const { driver, scope } = await makeFixture(fixture);
    expect(await driver.observe('gate-1')).toHaveLength(2);
    updatePeer(fixture.stateFile, (state) => {
      state.sessions[0]!.updatedAt = 'v2';
      state.loadDelayMs = 300;
    });
    const observed = driver.observe('gate-1');
    await waitFor(() => (readState(fixture.stateFile).loadCalls ?? 0) >= 2);
    const sent = await driver.send(sendInput(target(scope, 'gate-1'), '并发新问题'));
    expect(sent).toEqual({ status: 'completed', reply: 'R2[并发新问题]' });
    expect((await observed).map(t => t.text)).toEqual(['旧', '旧答']);
    const after = await driver.observe('gate-1');
    expect(after.map(t => ({ role: t.role, text: t.text }))).toEqual([
      { role: 'user', text: '旧' }, { role: 'assistant', text: '旧答' },
      { role: 'user', text: '并发新问题' }, { role: 'assistant', text: 'R2[并发新问题]' },
    ]);
    expect(after.slice(2).every(t => t.eventId.startsWith('acp-send:'))).toBe(true);
    expect(readState(fixture.stateFile).prompts.map(p => p.text)).toEqual(['并发新问题']);
    expect(new Set(after.map(t => t.eventId)).size).toBe(4);
  }, 15000);

  it('reports an explicit failure when the server refuses to reload and keeps the connection usable', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'deny-1', cwd: fixture.workspace, updatedAt: 'v1', history: [
        { role: 'user', text: '旧' }, { role: 'assistant', text: '旧答' },
      ],
    }]);
    const { driver, scope, pool } = await makeFixture(fixture);
    expect(await driver.observe('deny-1')).toHaveLength(2);
    updatePeer(fixture.stateFile, (state) => {
      state.sessions[0]!.history.push({ role: 'user', text: '外部' }, { role: 'assistant', text: '外部答' });
      state.sessions[0]!.updatedAt = 'v2';
      state.rejectLoad = true;
    });
    await expect(driver.observe('deny-1')).rejects.toMatchObject({
      kind: 'rejected', message: expect.stringMatching(/already active|refresh/i),
    });
    expect(pool.size).toBe(1);
    // The failed refresh did not drop the session from the shared connection: sends still work.
    const sent = await driver.send(sendInput(target(scope, 'deny-1'), '失败后仍可发送'));
    expect(sent).toEqual({ status: 'completed', reply: 'R4[失败后仍可发送]' });
    expect(readState(fixture.stateFile).prompts.map(p => p.text)).toEqual(['失败后仍可发送']);
    updatePeer(fixture.stateFile, (state) => {
      state.rejectLoad = false;
      state.sessions[0]!.updatedAt = 'v3';
    });
    const recovered = await driver.observe('deny-1');
    expect(recovered.map(t => t.text)).toEqual(['旧', '旧答', '外部', '外部答', '失败后仍可发送', 'R4[失败后仍可发送]']);
    expect(recovered.slice(4).every(t => t.eventId.startsWith('acp-send:'))).toBe(true);
    expect(new Set(recovered.map(t => t.eventId)).size).toBe(6);
  }, 15000);

  it('sends and observes a session created on this connection while session/list does not show it yet', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [], { hideNew: true });
    const { driver, scope, pool } = await makeFixture(fixture);
    const created = await driver.create({ title: '列表延迟', requestId: 'hidden-create' });
    expect((await driver.list('')).targets).toEqual([]);
    // list omits the fresh session; the driver that created it on this connection still confirms it.
    expect(await driver.observe(created.nativeId)).toEqual([]);
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'ready', target: created });
    const sent = await driver.send(sendInput(target(scope, created.nativeId, created.title), '隐藏会话首条'));
    expect(sent).toEqual({ status: 'completed', reply: 'R0[隐藏会话首条]' });
    const observed = await driver.observe(created.nativeId);
    expect(observed.map(t => ({ role: t.role, text: t.text }))).toEqual([
      { role: 'user', text: '隐藏会话首条' }, { role: 'assistant', text: 'R0[隐藏会话首条]' },
    ]);
    expect(observed.every(t => t.eventId.startsWith('acp-send:'))).toBe(true);
    expect(readState(fixture.stateFile).prompts).toHaveLength(1);
    expect(readState(fixture.stateFile).loadCalls ?? 0).toBe(0);
    expect(pool.size).toBe(1);

    // Once the session becomes listed with a version and another client appends, observe refreshes.
    updatePeer(fixture.stateFile, (state) => {
      const session = state.sessions.find(entry => entry.sessionId === created.nativeId)!;
      delete session.hidden;
      session.updatedAt = 'v1';
      session.history.push({ role: 'user', text: '外部问' }, { role: 'assistant', text: '外部答' });
    });
    const refreshed = await driver.observe(created.nativeId);
    expect(refreshed.map(t => t.text)).toEqual(['隐藏会话首条', 'R0[隐藏会话首条]', '外部问', '外部答']);
    expect(refreshed.slice(0, 2).every(t => t.eventId.startsWith('acp-send:'))).toBe(true);
    expect(new Set(refreshed.map(t => t.eventId)).size).toBe(4);
    expect(readState(fixture.stateFile).prompts).toHaveLength(1);
  }, 15000);

  it('still rejects nonexistent and cross-workspace ids after accepting a created session without listing', async () => {
    const fixture = workspaceFixture();
    const foreign = mkdtempSync(join(fixture.root, 'foreign-'));
    seed(fixture.stateFile, [
      { sessionId: 'foreign-1', cwd: foreign, title: '外部', history: [] },
    ], { hideNew: true });
    const { driver, scope, pool } = await makeFixture({ ...fixture, env: { IGNORE_CWD: '1' } });
    const created = await driver.create({ title: '自己的', requestId: 'own-create' });
    expect((await driver.send(sendInput(target(scope, created.nativeId, created.title), '自己的消息'))).status).toBe('completed');

    const unknownTarget = target(scope, 'never-existed', '');
    expect(await driver.send(sendInput(unknownTarget, '不应发送'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/not proven in the trusted workspace/),
    });
    await expect(driver.observe('never-existed')).rejects.toMatchObject({ kind: 'not-found' });
    expect(await driver.inspect('never-existed')).toEqual({ status: 'unknown' });

    const foreignTarget = target(scope, 'foreign-1', '外部');
    expect(await driver.send(sendInput(foreignTarget, '不应跨区发送'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/different workspace|not proven in the trusted workspace/),
    });
    await expect(driver.observe('foreign-1')).rejects.toMatchObject({ kind: 'workspace' });
    expect(await driver.inspect('foreign-1')).toEqual({ status: 'mismatch' });

    // A second connection does not inherit the first connection's creation record.
    const other = await makeFixture({ ...fixture, env: { IGNORE_CWD: '1' }, pool: makePool() });
    expect(await other.driver.send(sendInput(target(other.scope, created.nativeId, created.title), '不应冒认'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/not proven in the trusted workspace/),
    });
    await expect(other.driver.observe(created.nativeId)).rejects.toMatchObject({ kind: 'not-found' });

    expect(readState(fixture.stateFile).prompts).toEqual([{ sessionId: created.nativeId, text: '自己的消息' }]);
    expect(pool.size).toBe(1);
  }, 15000);

  it('reloads the full server history after a reconnect and drops the old connection cache', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 're-1', cwd: fixture.workspace, updatedAt: 'v1', history: [
        { role: 'user', text: '旧一' }, { role: 'assistant', text: '旧答一' },
      ],
    }]);
    const { driver, scope, pool, launch } = await makeFixture(fixture);
    expect(await driver.observe('re-1')).toHaveLength(2);
    await pool.close((await pool.acquire(launch)).key);
    expect(pool.size).toBe(0);
    appendExternal(fixture.stateFile, 're-1', [
      { role: 'user', text: '断线期间外部问' }, { role: 'assistant', text: '断线期间外部答' },
    ], 'v2');
    const after = await driver.observe('re-1');
    expect(after.map(t => t.text)).toEqual(['旧一', '旧答一', '断线期间外部问', '断线期间外部答']);
    expect(after.every(t => t.eventId.startsWith('acp-load:re-1:'))).toBe(true);
    expect(new Set(after.map(t => t.eventId)).size).toBe(4);
    expect(pool.size).toBe(1);
    const sent = await driver.send(sendInput(target(scope, 're-1'), '重连后发送'));
    expect(sent).toEqual({ status: 'completed', reply: 'R4[重连后发送]' });
    expect(readState(fixture.stateFile).prompts.map(p => p.text)).toEqual(['重连后发送']);
  }, 15000);

  it('revokes the creation-record fallback when the created id is listed under another workspace', async () => {
    const fixture = workspaceFixture();
    const foreign = mkdtempSync(join(fixture.root, 'foreign-ws-'));
    seed(fixture.stateFile, [], { hideNew: true });
    const { driver, scope } = await makeFixture({ ...fixture, env: { IGNORE_CWD: '1' } });
    const created = await driver.create({ title: '新建', requestId: 'foreign-c1' });
    expect((await driver.send(sendInput(target(scope, created.nativeId, created.title), '先发一条'))).status).toBe('completed');
    expect(await driver.observe(created.nativeId)).toHaveLength(2);

    // The server lists the created id, but for a different workspace: creation evidence must not rescue it.
    updatePeer(fixture.stateFile, (state) => {
      const session = state.sessions.find(entry => entry.sessionId === created.nativeId)!;
      delete session.hidden;
      session.cwd = foreign;
    });
    await expect(driver.observe(created.nativeId)).rejects.toMatchObject({ kind: 'workspace' });
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'mismatch' });
    expect(await driver.send(sendInput(target(scope, created.nativeId, created.title), '不应发送'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/different workspace/),
    });
    expect(readState(fixture.stateFile).prompts.map(p => p.text)).toEqual(['先发一条']);

    // Even after the id is absent from a later list snapshot, the revoked creation record never returns.
    updatePeer(fixture.stateFile, (state) => {
      const session = state.sessions.find(entry => entry.sessionId === created.nativeId)!;
      session.hidden = true;
      session.cwd = fixture.workspace;
    });
    await expect(driver.observe(created.nativeId)).rejects.toMatchObject({ kind: 'not-found' });
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'unknown' });
    expect(await driver.send(sendInput(target(scope, created.nativeId, created.title), '仍不应发送'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/not proven in the trusted workspace/),
    });
    expect(readState(fixture.stateFile).prompts.map(p => p.text)).toEqual(['先发一条']);
  }, 15000);

  it('revokes the creation-record fallback after the first formal listing even if the id later disappears', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [], { hideNew: true });
    const { driver, scope } = await makeFixture(fixture);
    const created = await driver.create({ title: '曾列出', requestId: 'listed-c1' });
    expect(await driver.observe(created.nativeId)).toEqual([]);
    // The session appears in the list for the first time, for this workspace.
    updatePeer(fixture.stateFile, (state) => {
      const session = state.sessions.find(entry => entry.sessionId === created.nativeId)!;
      delete session.hidden;
      session.updatedAt = 'v1';
    });
    expect(await driver.observe(created.nativeId)).toEqual([]);
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'ready', target: { ...created, title: '' } });
    // It disappears from the list again (deleted/archived externally): the old creation record must not revive access.
    updatePeer(fixture.stateFile, (state) => {
      const session = state.sessions.find(entry => entry.sessionId === created.nativeId)!;
      session.hidden = true;
    });
    await expect(driver.observe(created.nativeId)).rejects.toMatchObject({ kind: 'not-found' });
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'unknown' });
    expect(await driver.send(sendInput(target(scope, created.nativeId, created.title), '不应发送'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/not proven in the trusted workspace/),
    });
    expect(readState(fixture.stateFile).prompts).toEqual([]);
  }, 15000);

  it('blocks archived sessions and never falls back to the creation record once an archived id is listed', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'arch-1', cwd: fixture.workspace, updatedAt: 'v1', archived: true, history: [
        { role: 'user', text: '旧' }, { role: 'assistant', text: '答' },
      ],
    }], { hideNew: true });
    const { driver, scope } = await makeFixture(fixture);
    await expect(driver.observe('arch-1')).rejects.toMatchObject({ kind: 'archived' });
    expect(await driver.inspect('arch-1')).toEqual({ status: 'archived' });
    expect(await driver.send(sendInput(target(scope, 'arch-1'), '不应发送'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/archived/i),
    });

    // A just-created session that is archived on its first listing must not use the creation record.
    const created = await driver.create({ title: '归档', requestId: 'arch-c1' });
    expect(await driver.observe(created.nativeId)).toEqual([]);
    updatePeer(fixture.stateFile, (state) => {
      const session = state.sessions.find(entry => entry.sessionId === created.nativeId)!;
      delete session.hidden;
      session.archived = true;
    });
    await expect(driver.observe(created.nativeId)).rejects.toMatchObject({ kind: 'archived' });
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'archived' });
    expect(await driver.send(sendInput(target(scope, created.nativeId, created.title), '不应发送'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/archived/i),
    });
    // Later absence must not revive the revoked creation record.
    updatePeer(fixture.stateFile, (state) => {
      const session = state.sessions.find(entry => entry.sessionId === created.nativeId)!;
      session.hidden = true;
    });
    await expect(driver.observe(created.nativeId)).rejects.toMatchObject({ kind: 'not-found' });
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'unknown' });
    expect(readState(fixture.stateFile).prompts).toEqual([]);
  }, 15000);

  it('treats a contradictory workspace for the same id as a mismatch and revokes the creation fallback', async () => {
    const fixture = workspaceFixture();
    const foreign = mkdtempSync(join(fixture.root, 'contra-ws-'));
    seed(fixture.stateFile, [], { hideNew: true });
    const { driver, scope } = await makeFixture({ ...fixture, env: { IGNORE_CWD: '1' } });
    const created = await driver.create({ title: '矛盾', requestId: 'contra-c1' });
    expect(await driver.observe(created.nativeId)).toEqual([]);
    // The same id is listed once for this workspace and once for another one in the same snapshot.
    updatePeer(fixture.stateFile, (state) => {
      const session = state.sessions.find(entry => entry.sessionId === created.nativeId)!;
      delete session.hidden;
      session.updatedAt = 'v1';
      state.contradictions = [{ sessionId: created.nativeId, cwd: foreign, title: '冲突' }];
    });
    await expect(driver.observe(created.nativeId)).rejects.toMatchObject({ kind: 'workspace' });
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'mismatch' });
    expect(await driver.send(sendInput(target(scope, created.nativeId, created.title), '不应发送'))).toMatchObject({
      status: 'rejected', reason: expect.stringMatching(/changed workspace|different workspace/),
    });
    // Removing the contradiction and hiding the session again must not revive creation fallback.
    updatePeer(fixture.stateFile, (state) => {
      state.contradictions = [];
      const session = state.sessions.find(entry => entry.sessionId === created.nativeId)!;
      session.hidden = true;
    });
    await expect(driver.observe(created.nativeId)).rejects.toMatchObject({ kind: 'not-found' });
    expect(await driver.inspect(created.nativeId)).toEqual({ status: 'unknown' });
    expect(readState(fixture.stateFile).prompts).toEqual([]);
  }, 15000);

  it('keeps repeated identical texts distinct across refresh, shortened history and regrowth', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{
      sessionId: 'repeat-1', cwd: fixture.workspace, updatedAt: 'v1', history: [
        { role: 'user', text: '同文' }, { role: 'assistant', text: '同答' },
        { role: 'user', text: '同文' }, { role: 'assistant', text: '同答' },
      ],
    }]);
    const { driver } = await makeFixture(fixture);
    const first = await driver.observe('repeat-1');
    expect(first.map(t => t.text)).toEqual(['同文', '同答', '同文', '同答']);
    expect(first.map(t => t.eventId)).toEqual([
      'acp-load:repeat-1:0', 'acp-load:repeat-1:1', 'acp-load:repeat-1:2', 'acp-load:repeat-1:3',
    ]);
    // Another client appends the identical pair again and bumps the version.
    appendExternal(fixture.stateFile, 'repeat-1', [
      { role: 'user', text: '同文' }, { role: 'assistant', text: '同答' },
    ], 'v2');
    const second = await driver.observe('repeat-1');
    expect(second.map(t => t.text)).toEqual(['同文', '同答', '同文', '同答', '同文', '同答']);
    expect(second.slice(0, 4)).toEqual(first);
    expect(new Set(second.map(t => t.eventId)).size).toBe(6);
    expect(await driver.observe('repeat-1')).toEqual(second);

    // History shrinks to one pair, then regrows with the identical pair again.
    updatePeer(fixture.stateFile, (state) => {
      state.sessions[0]!.history = state.sessions[0]!.history.slice(0, 2);
      state.sessions[0]!.updatedAt = 'v3';
    });
    const shrunk = await driver.observe('repeat-1');
    expect(shrunk).toEqual(first.slice(0, 2));
    appendExternal(fixture.stateFile, 'repeat-1', [
      { role: 'user', text: '同文' }, { role: 'assistant', text: '同答' },
      { role: 'user', text: '同文' }, { role: 'assistant', text: '同答' },
    ], 'v4');
    const regrown = await driver.observe('repeat-1');
    expect(regrown.map(t => t.text)).toEqual(['同文', '同答', '同文', '同答', '同文', '同答']);
    expect(regrown.slice(0, 2)).toEqual(first.slice(0, 2));
    expect(new Set(regrown.map(t => t.eventId)).size).toBe(6);
    // Ids already handed out (including for dropped turns) are never recycled for new turns.
    const earlierIds = new Set([...first, ...second].map(t => t.eventId));
    for (const turn of regrown.slice(2)) expect(earlierIds.has(turn.eventId)).toBe(false);
    updatePeer(fixture.stateFile, (state) => { state.sessions[0]!.updatedAt = 'v5'; });
    expect(await driver.observe('repeat-1')).toEqual(regrown);
  }, 15000);

  it('rejects a stale load completion from a replaced connection instead of polluting the new cache', async () => {
    const fixture = workspaceFixture();
    const oldClient = syntheticClient('conn-old', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v1' }],
      histories: { s1: [{ role: 'user', text: '旧连接历史' }] },
    });
    const { driver, state } = await makeSyntheticFixture(fixture, oldClient);
    const loadGate = deferred<AcpLoadResult>();
    oldClient.hooks.load = () => loadGate.promise;
    const stale = driver.observe('s1');
    await waitFor(() => oldClient.calls.load === 1);
    const newClient = syntheticClient('conn-new', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v2' }],
      histories: { s1: [{ role: 'user', text: '新连接历史' }] },
    });
    state.current = newClient;
    const fresh = await driver.observe('s1');
    expect(fresh.map(t => t.text)).toEqual(['新连接历史']);
    expect(newClient.calls.load).toBe(1);
    loadGate.resolve({ configOptions: null, replay: [{ role: 'user', text: '旧连接迟到历史' }] });
    await expect(stale).rejects.toMatchObject({ kind: 'closed' });
    const again = await driver.observe('s1');
    expect(again).toEqual(fresh);
    expect(again.map(t => t.text)).toEqual(['新连接历史']);
    expect(newClient.calls.load).toBe(1);
    expect(oldClient.calls.load).toBe(1);
  }, 15000);

  it('does not let an auth failure from a retired connection mark the replacement connection', async () => {
    const fixture = workspaceFixture();
    const oldClient = syntheticClient('conn-old', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v1' }],
      histories: { s1: [{ role: 'user', text: '旧' }] },
    });
    const { driver, state } = await makeSyntheticFixture(fixture, oldClient);
    const loadGate = deferred<AcpLoadResult>();
    oldClient.hooks.load = () => loadGate.promise;
    const stale = driver.observe('s1');
    await waitFor(() => oldClient.calls.load === 1);
    const newClient = syntheticClient('conn-new', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v2' }],
      histories: { s1: [{ role: 'user', text: '新' }, { role: 'assistant', text: '新答' }] },
    });
    state.current = newClient;
    const fresh = await driver.observe('s1');
    expect(fresh.map(t => t.text)).toEqual(['新', '新答']);
    loadGate.reject(Object.assign(new Error('Authentication required'), { code: -32000 }));
    await expect(stale).rejects.toMatchObject({ kind: 'auth' });
    expect(driver.capabilities.observe).toBe(true);
    expect(driver.capabilities.create).toBe(true);
    expect(driver.capabilities.tiers.background).toBe('available');
    expect(await driver.observe('s1')).toEqual(fresh);
    expect(newClient.calls.load).toBe(1);
  }, 15000);

  it('rejects a stale refresh completion from a replaced connection instead of backfilling the new cache', async () => {
    const fixture = workspaceFixture();
    const oldClient = syntheticClient('conn-old', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v1' }],
      histories: { s1: [{ role: 'user', text: '甲' }, { role: 'assistant', text: '答甲' }] },
    });
    const { driver, state } = await makeSyntheticFixture(fixture, oldClient);
    expect((await driver.observe('s1')).map(t => t.text)).toEqual(['甲', '答甲']);
    const refreshGate = deferred<AcpLoadResult>();
    oldClient.hooks.refresh = () => refreshGate.promise;
    oldClient.sessions[0]!.updatedAt = 'v2';
    const stale = driver.observe('s1');
    await waitFor(() => oldClient.calls.refresh === 1);
    const newClient = syntheticClient('conn-new', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v9' }],
      histories: {
        s1: [
          { role: 'user', text: '甲' }, { role: 'assistant', text: '答甲' },
          { role: 'user', text: '乙' }, { role: 'assistant', text: '答乙' },
        ],
      },
    });
    state.current = newClient;
    const fresh = await driver.observe('s1');
    expect(fresh.map(t => t.text)).toEqual(['甲', '答甲', '乙', '答乙']);
    refreshGate.resolve({ configOptions: null, replay: [
      { role: 'user', text: '甲' }, { role: 'assistant', text: '答甲' },
      { role: 'user', text: '旧连接回放' }, { role: 'assistant', text: '旧连接旧答' },
    ] });
    await expect(stale).rejects.toMatchObject({ kind: 'closed' });
    const again = await driver.observe('s1');
    expect(again).toEqual(fresh);
    expect(newClient.calls.load).toBe(1);
    expect(newClient.calls.refresh).toBe(0);
  }, 15000);

  it('rejects a stale create completion from a replaced connection without marking it on the new connection', async () => {
    const fixture = workspaceFixture();
    const oldClient = syntheticClient('conn-old', { sessions: [], histories: {} });
    const { driver, state } = await makeSyntheticFixture(fixture, oldClient);
    const createGate = deferred<string>();
    oldClient.hooks.newSession = () => createGate.promise;
    const staleCreate = driver.create({ title: '旧连接创建', requestId: 'stale-create-1' });
    await waitFor(() => oldClient.calls.newSession === 1);
    const newClient = syntheticClient('conn-new', {
      sessions: [{ sessionId: 'other', cwd: fixture.workspace, updatedAt: 'v1' }],
      histories: { other: [] },
    });
    state.current = newClient;
    expect((await driver.list('')).targets.map(t => t.nativeId)).toEqual(['other']);
    createGate.resolve('old-created-1');
    await expect(staleCreate).rejects.toMatchObject({ kind: 'closed' });
    // The old connection's id was never created on the new connection: no fallback and no mark.
    expect(await driver.inspect('old-created-1')).toEqual({ status: 'unknown' });
    const scope = { app: 'antigravity' as const, deviceId: 'local', profileId: 'profile-synthetic', workspace: fixture.workspace };
    expect(await driver.send({
      target: { ...scope, nativeId: 'old-created-1', title: '旧连接创建' }, requestId: 'r-old',
      text: '不应发送', history: [], notes: [],
    })).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/not proven/) });
    await expect(driver.observe('old-created-1')).rejects.toMatchObject({ kind: 'not-found' });
    expect(oldClient.calls.prompt).toBe(0);
    expect(newClient.calls.prompt).toBe(0);
    expect(await driver.observe('other')).toEqual([]);
  }, 15000);

  it('retires the owned connection when attestation changes and rejects its late replay', async () => {
    const fixture = workspaceFixture();
    const client = syntheticClient('conn-1', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v1' }],
      histories: { s1: [{ role: 'user', text: '旧' }, { role: 'assistant', text: '旧答' }] },
    });
    const { driver, state } = await makeSyntheticFixture(fixture, client);
    expect((await driver.observe('s1')).map(t => t.text)).toEqual(['旧', '旧答']);
    const refreshGate = deferred<AcpLoadResult>();
    client.hooks.refresh = () => refreshGate.promise;
    client.sessions[0]!.updatedAt = 'v2';
    const stale = driver.observe('s1');
    await waitFor(() => client.calls.refresh === 1);
    // Authorization evidence changes while the refresh is in flight.
    state.account = 'acct-2';
    await expect(driver.observe('s1')).rejects.toMatchObject({ kind: 'identity' });
    expect(driver.capabilities.observe).toBe(false);
    expect(driver.capabilities.tiers.background).not.toBe('available');
    refreshGate.resolve({ configOptions: null, replay: [
      { role: 'user', text: '旧' }, { role: 'assistant', text: '旧答' },
      { role: 'user', text: '过期回放' }, { role: 'assistant', text: '过期答' },
    ] });
    await expect(stale).rejects.toMatchObject({ kind: 'closed' });
    expect(await driver.inspect('s1')).toEqual({ status: 'mismatch' });
    // Restoring the attested identity re-verifies on the same connection and loads authoritative history.
    state.account = 'acct-1';
    client.hooks.refresh = undefined;
    client.histories.set('s1', [
      { role: 'user', text: '旧' }, { role: 'assistant', text: '旧答' },
      { role: 'user', text: '新问' }, { role: 'assistant', text: '新答' },
    ]);
    const recovered = await driver.observe('s1');
    expect(recovered.map(t => t.text)).toEqual(['旧', '旧答', '新问', '新答']);
    expect(recovered.every(t => t.eventId.startsWith('acp-load:s1:'))).toBe(true);
  }, 15000);

  it('reports a dispatched prompt as uncertain and never resends when the connection changes in flight', async () => {
    const fixture = workspaceFixture();
    const clientA = syntheticClient('conn-a', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v1' }],
      histories: { s1: [{ role: 'user', text: '旧问' }, { role: 'assistant', text: '旧答' }] },
    });
    const { driver, state } = await makeSyntheticFixture(fixture, clientA);
    expect(await driver.observe('s1')).toHaveLength(2);
    const scope = { app: 'antigravity' as const, deviceId: 'local', profileId: 'profile-synthetic', workspace: fixture.workspace };
    const promptGate = deferred<{ text: string; stopReason: string }>();
    clientA.hooks.prompt = () => promptGate.promise;
    const pending = driver.send({
      target: { ...scope, nativeId: 's1', title: '旧问' }, requestId: 'req-a', text: '正在发送', history: [], notes: [],
    });
    await waitFor(() => clientA.calls.prompt === 1);
    // The connection is replaced after dispatch already happened.
    const clientB = syntheticClient('conn-b', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v5' }],
      histories: { s1: [{ role: 'user', text: '旧问' }, { role: 'assistant', text: '旧答' }] },
    });
    state.current = clientB;
    const fresh = await driver.observe('s1');
    expect(fresh.map(t => t.text)).toEqual(['旧问', '旧答']);
    // The old prompt finally answers end_turn, but the current connection cannot confirm it.
    promptGate.resolve({ text: '旧连接已确认但迟到', stopReason: 'end_turn' });
    await expect(pending).resolves.toMatchObject({
      status: 'uncertain', reason: expect.stringMatching(/connection changed/i),
    });
    expect(clientA.calls.prompt).toBe(1);
    expect(clientB.calls.prompt).toBe(0);
    // The late result was not appended to the new connection's cache.
    expect(await driver.observe('s1')).toEqual(fresh);
    expect(clientB.calls.load).toBe(1);
  }, 15000);

  it('does not let a dispatched prompt failing on the old connection mark the replacement connection', async () => {
    const fixture = workspaceFixture();
    const clientA = syntheticClient('conn-a', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v1' }],
      histories: { s1: [{ role: 'user', text: '旧问' }, { role: 'assistant', text: '旧答' }] },
    });
    const { driver, state } = await makeSyntheticFixture(fixture, clientA);
    expect(await driver.observe('s1')).toHaveLength(2);
    const scope = { app: 'antigravity' as const, deviceId: 'local', profileId: 'profile-synthetic', workspace: fixture.workspace };
    const promptGate = deferred<{ text: string; stopReason: string }>();
    clientA.hooks.prompt = () => promptGate.promise;
    const pending = driver.send({
      target: { ...scope, nativeId: 's1', title: '旧问' }, requestId: 'req-a2', text: '正在发送', history: [], notes: [],
    });
    await waitFor(() => clientA.calls.prompt === 1);
    const clientB = syntheticClient('conn-b', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v5' }],
      histories: { s1: [{ role: 'user', text: '旧问' }, { role: 'assistant', text: '旧答' }] },
    });
    state.current = clientB;
    await driver.observe('s1');
    promptGate.reject(Object.assign(new Error('Authentication required'), { code: -32000 }));
    await expect(pending).resolves.toMatchObject({ status: 'uncertain' });
    expect(clientA.calls.prompt).toBe(1);
    expect(clientB.calls.prompt).toBe(0);
    expect(driver.capabilities.observe).toBe(true);
    expect(driver.capabilities.create).toBe(true);
    expect(driver.capabilities.tiers.background).toBe('available');
  }, 15000);

  it('rejects a stale list completion from a replaced connection before it can confirm a session', async () => {
    const fixture = workspaceFixture();
    const oldClient = syntheticClient('conn-old', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v1' }],
      histories: { s1: [{ role: 'user', text: '旧连接' }] },
    });
    const { driver, state } = await makeSyntheticFixture(fixture, oldClient);
    const listGate = deferred<{ sessions: AcpSessionSummary[]; nextCursor: string | null }>();
    oldClient.hooks.list = () => listGate.promise;
    const stale = driver.observe('s1');
    await waitFor(() => oldClient.calls.list >= 1);
    const newClient = syntheticClient('conn-new', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v2' }],
      histories: { s1: [{ role: 'user', text: '新连接' }, { role: 'assistant', text: '新答' }] },
    });
    state.current = newClient;
    const fresh = await driver.observe('s1');
    expect(fresh.map(t => t.text)).toEqual(['新连接', '新答']);
    // The old probe resolves late; it must neither confirm the session nor overwrite capabilities.
    listGate.resolve({ sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v1' }], nextCursor: null });
    await expect(stale).rejects.toMatchObject({ kind: 'closed' });
    expect(driver.capabilities.observe).toBe(true);
    expect(driver.capabilities.tiers.background).toBe('available');
    expect(await driver.observe('s1')).toEqual(fresh);
    expect(newClient.calls.load).toBe(1);
  }, 15000);

  it('rejects late refresh, create and dispatched-prompt completions after the driver is closed', async () => {
    // 1. A refresh in flight when the driver closes must not write into the cache or revive it.
    const refreshFixture = workspaceFixture();
    const refreshClient = syntheticClient('conn-close-refresh', {
      sessions: [{ sessionId: 's1', cwd: refreshFixture.workspace, updatedAt: 'v1' }],
      histories: { s1: [{ role: 'user', text: '旧' }, { role: 'assistant', text: '旧答' }] },
    });
    const refreshCase = await makeSyntheticFixture(refreshFixture, refreshClient);
    expect(await refreshCase.driver.observe('s1')).toHaveLength(2);
    const refreshGate = deferred<AcpLoadResult>();
    refreshClient.hooks.refresh = () => refreshGate.promise;
    refreshClient.sessions[0]!.updatedAt = 'v2';
    const staleRefresh = refreshCase.driver.observe('s1');
    await waitFor(() => refreshClient.calls.refresh === 1);
    await refreshCase.driver.close();
    refreshGate.resolve({ configOptions: null, replay: [
      { role: 'user', text: '旧' }, { role: 'assistant', text: '旧答' },
      { role: 'user', text: '关闭后回放' }, { role: 'assistant', text: '关闭后旧答' },
    ] });
    await expect(staleRefresh).rejects.toMatchObject({ kind: 'closed' });
    await expect(refreshCase.driver.observe('s1')).rejects.toMatchObject({ kind: 'closed' });

    // 2. A dispatched prompt in flight when the driver closes stays uncertain and is never resent.
    const promptFixture = workspaceFixture();
    const promptClient = syntheticClient('conn-close-prompt', {
      sessions: [{ sessionId: 's1', cwd: promptFixture.workspace, updatedAt: 'v1' }],
      histories: { s1: [{ role: 'user', text: '旧问' }, { role: 'assistant', text: '旧答' }] },
    });
    const promptCase = await makeSyntheticFixture(promptFixture, promptClient);
    expect(await promptCase.driver.observe('s1')).toHaveLength(2);
    const promptScope = { app: 'antigravity' as const, deviceId: 'local', profileId: 'profile-synthetic', workspace: promptFixture.workspace };
    const promptGate = deferred<{ text: string; stopReason: string }>();
    promptClient.hooks.prompt = () => promptGate.promise;
    const pendingSend = promptCase.driver.send({
      target: { ...promptScope, nativeId: 's1', title: '旧问' }, requestId: 'close-req', text: '关闭时发送', history: [], notes: [],
    });
    await waitFor(() => promptClient.calls.prompt === 1);
    await promptCase.driver.close();
    promptGate.resolve({ text: '关闭后才返回', stopReason: 'end_turn' });
    await expect(pendingSend).resolves.toMatchObject({ status: 'uncertain', reason: expect.stringMatching(/connection changed/i) });
    expect(promptClient.calls.prompt).toBe(1);

    // 3. A create in flight when the driver closes must not mark a session on the closed driver.
    const createFixture = workspaceFixture();
    const createClient = syntheticClient('conn-close-create', { sessions: [], histories: {} });
    const createCase = await makeSyntheticFixture(createFixture, createClient);
    const createGate = deferred<string>();
    createClient.hooks.newSession = () => createGate.promise;
    const staleCreate = createCase.driver.create({ title: '关闭时创建', requestId: 'close-create-1' });
    await waitFor(() => createClient.calls.newSession === 1);
    await createCase.driver.close();
    createGate.resolve('late-created-id');
    await expect(staleCreate).rejects.toMatchObject({ kind: 'closed' });
    expect(await createCase.driver.inspect('late-created-id')).toEqual({ status: 'offline' });
  }, 15000);
});

function invalidDispatchGuards(): Array<[string, unknown]> {
  return [
    ['false', () => false],
    ['throw', () => { throw new Error('synthetic-revoked'); }],
    ['truthy-number', () => 1],
    ['truthy-string', () => 'true'],
    ['object', () => ({})],
    ['null-return', () => null],
    ['async-true', async () => true],
    ['async-reject', () => Promise.reject(new Error('synthetic-revoked-later'))],
    ['thenable-reject', () => ({
      then: (_resolve: unknown, reject: (error: Error) => void) => { reject(new Error('synthetic-thenable')); },
    })],
    ['null-guard', null],
    ['boolean-guard', false],
    ['object-guard', {}],
    ['string-guard', 'yes'],
  ];
}

describe('ACP 与客户端池：实际 session/prompt 前的最后授权复核', () => {
  it('最后等待期间 true→false：连接、确认、加载后在实际投递前拒绝且不写入任何 prompt', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, [{ sessionId: 's1', cwd: fixture.workspace, title: '合成会话', history: [] }]);
    const { driver, scope } = await makeFixture(fixture);
    const acceptedTarget = target(scope, 's1', '合成会话');
    updatePeer(fixture.stateFile, state => { state.loadDelayMs = 350; });
    let allowed = true;
    const guardCalls: boolean[] = [];
    const guardedDriverSend = driver.send.bind(driver) as unknown as (
      input: ReturnType<typeof sendInput>, guard?: () => boolean,
    ) => Promise<{ status: string; reason?: string }>;
    const pending = guardedDriverSend(sendInput(acceptedTarget, '最后等待被撤权'), () => {
      guardCalls.push(allowed);
      return allowed;
    });
    await waitFor(() => (readState(fixture.stateFile).loadCalls ?? 0) >= 1);
    expect(guardCalls.every(value => value === true)).toBe(true);
    allowed = false;
    await expect(pending).resolves.toEqual({ status: 'rejected', reason: 'AUTHORIZATION_UNVERIFIED' });
    expect(guardCalls.at(-1)).toBe(false);
    expect(readState(fixture.stateFile).prompts).toEqual([]);

    // Not submitted and therefore not cached: a retry with a fresh true guard sends once.
    const retried = await guardedDriverSend(sendInput(acceptedTarget, '重新获准'), () => true);
    expect(retried).toMatchObject({ status: 'completed' });
    const after = readState(fixture.stateFile);
    expect(after.prompts).toHaveLength(1);
    expect(after.prompts[0]!.text).toBe('重新获准');
    expect((after.lastPromptKeys ?? []).slice().sort()).toEqual(['prompt', 'sessionId']);
    expect(after.lastPromptRaw ?? '').not.toContain('authorizeDispatch');
  }, 15000);

  it('驱动对抛出、非布尔、异步或不可用回调一律拒绝并零派发，true 与未传保持兼容', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const fixture = workspaceFixture();
      const client = syntheticClient('conn-auth', {
        sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v1' }],
        histories: { s1: [] },
      });
      const { driver } = await makeSyntheticFixture(fixture, client);
      const scope = {
        app: 'antigravity' as const, deviceId: 'local', profileId: 'profile-synthetic', workspace: fixture.workspace,
      };
      const acceptedTarget = { ...scope, nativeId: 's1', title: '' };
      const guarded = driver.send.bind(driver) as unknown as (
        input: ReturnType<typeof sendInput>, guard?: unknown,
      ) => Promise<{ status: string; reason?: string }>;
      for (const [label, guard] of invalidDispatchGuards()) {
        await expect(guarded(sendInput(acceptedTarget, `拒绝-${label}`), guard), label).resolves.toEqual({
          status: 'rejected', reason: 'AUTHORIZATION_UNVERIFIED',
        });
      }
      expect(client.calls.prompt).toBe(0);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
      await expect(guarded(sendInput(acceptedTarget, '允许-true'), () => true)).resolves.toMatchObject({ status: 'completed' });
      expect(client.calls.prompt).toBe(1);
      await expect(guarded(sendInput(acceptedTarget, '显式-undefined'), undefined)).resolves.toMatchObject({ status: 'completed' });
      await expect(driver.send(sendInput(acceptedTarget, '无第二参'))).resolves.toMatchObject({ status: 'completed' });
      expect(client.calls.prompt).toBe(3);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 15000);

  it('加载等待期间 true→false 也由驱动在调用客户端前复核拒绝，零 prompt 调用', async () => {
    const fixture = workspaceFixture();
    const client = syntheticClient('conn-load-wait', {
      sessions: [{ sessionId: 's1', cwd: fixture.workspace, updatedAt: 'v1' }],
      histories: { s1: [] },
    });
    const { driver } = await makeSyntheticFixture(fixture, client);
    const scope = {
      app: 'antigravity' as const, deviceId: 'local', profileId: 'profile-synthetic', workspace: fixture.workspace,
    };
    const acceptedTarget = { ...scope, nativeId: 's1', title: '' };
    const loadGate = deferred<AcpLoadResult>();
    client.hooks.load = () => loadGate.promise;
    let allowed = true;
    const guardCalls: boolean[] = [];
    const guarded = driver.send.bind(driver) as unknown as (
      input: ReturnType<typeof sendInput>, guard?: () => boolean,
    ) => Promise<{ status: string; reason?: string }>;
    const pending = guarded(sendInput(acceptedTarget, '加载期间撤权'), () => {
      guardCalls.push(allowed);
      return allowed;
    });
    await waitFor(() => client.calls.load === 1);
    expect(guardCalls).toEqual([true]);
    allowed = false;
    loadGate.resolve({ configOptions: null, replay: [] });
    await expect(pending).resolves.toEqual({ status: 'rejected', reason: 'AUTHORIZATION_UNVERIFIED' });
    expect(guardCalls).toEqual([true, false]);
    expect(client.calls.prompt).toBe(0);
  }, 15000);

  it('池直接调用：排队后撤权在实际投递前拒绝，异常/异步拒绝被消费，旧调用与 true 兼容', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const pool = makePool();
    const spec: AcpLaunch = {
      key: 'auth-pool', command: process.execPath, args: ['--input-type=commonjs', '-e', peer],
      cwd: fixture.workspace, env: { STATE_FILE: fixture.stateFile }, permissionPolicy: 'reject',
    };
    const client = await pool.acquire(spec);
    const sid = await client.newSession(fixture.workspace);
    await expect(client.prompt(sid, '旧调用')).resolves.toEqual({ text: 'R0[旧调用]', stopReason: 'end_turn' });
    await expect(client.prompt(sid, '显式true', { authorizeDispatch: () => true })).resolves.toEqual({
      text: 'R2[显式true]', stopReason: 'end_turn',
    });
    let state = readState(fixture.stateFile);
    expect(state.prompts.map(p => p.text)).toEqual(['旧调用', '显式true']);
    expect((state.lastPromptKeys ?? []).slice().sort()).toEqual(['prompt', 'sessionId']);
    expect(state.lastPromptRaw ?? '').not.toContain('authorizeDispatch');

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      for (const [label, guard] of invalidDispatchGuards()) {
        let caught: unknown;
        try {
          await client.prompt(sid, `池拒绝-${label}`, { authorizeDispatch: guard as never });
        } catch (error) {
          caught = error;
        }
        expect(caught, label).toMatchObject({ code: 'AUTHORIZATION_UNVERIFIED' });
      }
      expect(readState(fixture.stateFile).prompts.map(p => p.text)).toEqual(['旧调用', '显式true']);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);

      const first = client.prompt(sid, 'hang');
      await waitFor(() => readState(fixture.stateFile).prompts.some(p => p.text === 'hang'));
      let allowed = true;
      const guardCalls: boolean[] = [];
      const queued = client.enqueuePrompt(sid, '排队后撤权', {
        authorizeDispatch: () => {
          guardCalls.push(allowed);
          return allowed;
        },
      });
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(guardCalls).toEqual([]);
      allowed = false;
      await expect(client.cancel(sid)).resolves.toBe(true);
      await expect(first).resolves.toMatchObject({ stopReason: 'cancelled' });
      let queuedError: unknown;
      try {
        await queued;
      } catch (error) {
        queuedError = error;
      }
      expect(queuedError).toMatchObject({ code: 'AUTHORIZATION_UNVERIFIED' });
      expect(guardCalls).toEqual([false]);
      state = readState(fixture.stateFile);
      expect(state.prompts.map(p => p.text)).toEqual(['旧调用', '显式true', 'hang']);

      const later = await client.prompt(sid, '恢复后');
      expect(later.stopReason).toBe('end_turn');
      expect(later.text).toContain('[恢复后]');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    await expect(pool.close('auth-pool')).resolves.toMatchObject({ treeExited: true });
  }, 20000);
});

describe('ACP 创建提交前的最后授权复核（驱动与连接池）', () => {
  it('等待连接池返回期间 true→false：驱动在 client.newSession 前拒绝、零新建、未缓存；非法回调被拒绝并消费异步拒绝', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const fixture = workspaceFixture();
      const client = syntheticClient('conn-create-auth', { sessions: [], histories: {} });
      const gate = deferred<PersistentAcpClient>();
      let acquireCalls = 0;
      let allow = true;
      const guardCalls: boolean[] = [];
      const pool = {
        async acquire(): Promise<PersistentAcpClient> {
          acquireCalls += 1;
          // First acquire completes driver startup; the create path's own #connect acquire
          // is held until the test flips the guard.
          if (acquireCalls === 2) return gate.promise;
          return client;
        },
        async close(): Promise<void> {},
      };
      const driver = await createAcpLinkDriver({
        pool: pool as unknown as PersistentAcpClientPool,
        launch: {
          command: process.execPath, args: ['--synthetic-acp'], cwd: fixture.workspace,
          permissionPolicy: 'reject', key: 'create-auth-conn',
        },
        scope: { app: 'antigravity', deviceId: 'local', profileId: 'profile-synthetic', workspace: fixture.workspace },
        identity: {
          app: 'antigravity', deviceId: 'local', profileId: 'profile-synthetic', workspace: fixture.workspace,
          agentName: 'fake-other-acp', agentVersion: '1.0.0', accountRef: 'acct-1',
        },
        verifyServer: () => ({
          workspace: fixture.workspace, accountRef: 'acct-1', agentName: 'fake-other-acp', agentVersion: '1.0.0',
        }),
        closePoolEntry: false,
      });
      cleanup.push(() => driver.close?.());
      const guardedCreate = driver.create.bind(driver) as unknown as (
        input: { title: string; requestId: string }, guard?: unknown,
      ) => Promise<LinkTarget>;
      const pending = guardedCreate({ title: '门禁', requestId: 'create-auth-1' }, () => {
        guardCalls.push(allow);
        return allow;
      });
      await waitFor(() => acquireCalls === 2);
      // Still waiting on pool.acquire: neither the guard nor newSession may have been touched.
      expect(guardCalls).toEqual([]);
      expect(client.calls.newSession).toBe(0);
      allow = false;
      gate.resolve(client);
      let caught: unknown;
      try {
        await pending;
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'AUTHORIZATION_UNVERIFIED', preSubmit: true, sent: false });
      expect(guardCalls).toEqual([false]);
      expect(client.calls.newSession).toBe(0);
      expect(client.sessions).toEqual([]);

      // A pre-submit denial is not cached: the same requestId creates once under fresh true.
      const created = await guardedCreate({ title: '门禁', requestId: 'create-auth-1' }, () => true);
      expect(created.nativeId).toBe('syn-new-1');
      expect(client.calls.newSession).toBe(1);
      for (const [label, guard] of invalidDispatchGuards()) {
        let invalidCaught: unknown;
        try {
          await guardedCreate({ title: '拒绝', requestId: `create-bad-${label}` }, guard);
        } catch (error) {
          invalidCaught = error;
        }
        expect(invalidCaught, label).toMatchObject({
          code: 'AUTHORIZATION_UNVERIFIED', preSubmit: true, sent: false,
        });
      }
      expect(client.calls.newSession).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
      await expect(guardedCreate({ title: '兼容', requestId: 'create-auth-undef' }, undefined)).resolves.toMatchObject({
        nativeId: 'syn-new-2',
      });
      await expect(driver.create({ title: '旧调用', requestId: 'create-auth-legacy' })).resolves.toMatchObject({
        nativeId: 'syn-new-3',
      });
      expect(client.calls.newSession).toBe(3);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 15000);

  it('驱动先验通过后连接池在真实 session/new 前再次复核：第二次 false 零新建，true 时只发一次且报文无回调', async () => {
    const fixture = workspaceFixture();
    seed(fixture.stateFile, []);
    const { driver, scope } = await makeFixture(fixture);
    const guardedCreate = driver.create.bind(driver) as unknown as (
      input: { title: string; requestId: string }, guard?: () => boolean,
    ) => Promise<LinkTarget>;
    let calls = 0;
    const guard = Object.assign(() => {
      calls += 1;
      return calls === 1;
    }, { marker: 'LOCAL-ACP-POOL-CREATE-GUARD' });
    let caught: unknown;
    try {
      await guardedCreate({ title: '池内撤权', requestId: 'pool-create-deny' }, guard);
    } catch (error) {
      caught = error;
    }
    expect(calls).toBe(2);
    expect(caught).toMatchObject({ code: 'AUTHORIZATION_UNVERIFIED', preSubmit: true, sent: false });
    let state = readState(fixture.stateFile);
    expect(state.sessions).toEqual([]);
    expect(state.lastNewKeys).toBeUndefined();

    const created = await guardedCreate({ title: '允许', requestId: 'pool-create-allow' }, () => true);
    expect(created.nativeId).toBeTruthy();
    state = readState(fixture.stateFile);
    expect(state.sessions.map(session => session.sessionId)).toEqual([created.nativeId]);
    expect((state.lastNewKeys ?? []).slice().sort()).toEqual(['cwd', 'mcpServers']);
    expect(state.lastNewRaw ?? '').not.toContain('LOCAL-ACP-POOL-CREATE-GUARD');
    expect(state.lastNewRaw ?? '').not.toContain('authorizeCreate');
    expect(scope.workspace).toBe(fixture.workspace);
  }, 20000);

  it('池 newSession 直接调用：非法回调抛 AUTHORIZATION_UNVERIFIED 且零新建，显式 true 与未传保持兼容', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const fixture = workspaceFixture();
      seed(fixture.stateFile, []);
      const pool = makePool();
      const spec: AcpLaunch = {
        key: 'create-auth-pool', command: process.execPath, args: ['--input-type=commonjs', '-e', peer],
        cwd: fixture.workspace, env: { STATE_FILE: fixture.stateFile }, permissionPolicy: 'reject',
      };
      const client = await pool.acquire(spec);
      const guardedNewSession = client.newSession.bind(client) as unknown as (
        cwd: string, options?: { authorizeCreate?: unknown },
      ) => Promise<string>;
      const legacy = await client.newSession(fixture.workspace);
      expect(legacy).toBeTruthy();
      for (const [label, guard] of invalidDispatchGuards()) {
        let invalidCaught: unknown;
        try {
          await guardedNewSession(fixture.workspace, { authorizeCreate: guard });
        } catch (error) {
          invalidCaught = error;
        }
        expect(invalidCaught, label).toMatchObject({ code: 'AUTHORIZATION_UNVERIFIED' });
      }
      let state = readState(fixture.stateFile);
      expect(state.sessions.map(session => session.sessionId)).toEqual([legacy]);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);

      const markerGuard = Object.assign(() => true, { marker: 'LOCAL-ACP-POOL-DIRECT-GUARD' });
      const allowed = await guardedNewSession(fixture.workspace, { authorizeCreate: markerGuard });
      expect(allowed).not.toBe(legacy);
      state = readState(fixture.stateFile);
      expect(state.sessions.map(session => session.sessionId)).toEqual([legacy, allowed]);
      expect((state.lastNewKeys ?? []).slice().sort()).toEqual(['cwd', 'mcpServers']);
      expect(state.lastNewRaw ?? '').not.toContain('LOCAL-ACP-POOL-DIRECT-GUARD');
      expect(state.lastNewRaw ?? '').not.toContain('authorizeCreate');
      await expect(pool.close('create-auth-pool')).resolves.toMatchObject({ treeExited: true });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 20000);

  it('client.newSession 成功后 setModel 抛同名 code：已创建会话不得被误报为 pre-submit 拒绝', async () => {
    const fixture = workspaceFixture();
    const client = syntheticClient('conn-setmodel-code', { sessions: [], histories: {} });
    client.readModel = () => ({ configId: 'model', current: 'old-model', available: ['old-model', 'new-model'] });
    client.setModel = async () => {
      throw Object.assign(new Error('model update failed after session/new'), {
        code: 'AUTHORIZATION_UNVERIFIED', preSubmit: true, sent: false,
      });
    };
    const { driver } = await makeSyntheticFixture(fixture, client);
    let caught: unknown;
    try {
      await driver.create({ title: '模型失败', requestId: 'model-fail', model: 'new-model' }, () => true);
    } catch (error) {
      caught = error;
    }
    expect(client.calls.newSession).toBe(1);
    expect(client.sessions.map(session => session.sessionId)).toEqual(['syn-new-1']);
    expect(caught).toMatchObject({ name: 'AcpLinkError', kind: 'protocol' });
    expect((caught as { message?: unknown }).message).toContain('model update failed after session/new');
    expect((caught as { preSubmit?: unknown }).preSubmit).not.toBe(true);
    expect((caught as { sent?: unknown }).sent).not.toBe(false);
    expect((caught as { code?: unknown }).code).not.toBe('AUTHORIZATION_UNVERIFIED');
  }, 15000);

  it('非本地 newSession 抛 sent=true 或仅同名 code：不得伪装为本地 pre-submit 拒绝', async () => {
    const fixture = workspaceFixture();
    const client = syntheticClient('conn-new-sent-code', { sessions: [], histories: {} });
    const { driver } = await makeSyntheticFixture(fixture, client);
    const shapes: Array<[string, Record<string, unknown>]> = [
      ['sent-true', { code: 'AUTHORIZATION_UNVERIFIED', preSubmit: true, sent: true }],
      ['plain-code-only', { code: 'AUTHORIZATION_UNVERIFIED' }],
    ];
    for (const [label, fields] of shapes) {
      client.hooks.newSession = async () => {
        throw Object.assign(new Error(`remote newSession failure ${label}`), fields);
      };
      let caught: unknown;
      try {
        await driver.create({ title: '远端已发', requestId: `new-session-${label}` }, () => true);
      } catch (error) {
        caught = error;
      }
      expect(caught, label).toMatchObject({ name: 'AcpLinkError', kind: 'protocol' });
      expect((caught as { message?: unknown }).message, label).toContain(`remote newSession failure ${label}`);
      expect((caught as { preSubmit?: unknown }).preSubmit, label).not.toBe(true);
      expect((caught as { sent?: unknown }).sent, label).not.toBe(false);
      expect((caught as { code?: unknown }).code, label).not.toBe('AUTHORIZATION_UNVERIFIED');
    }
    expect(client.calls.newSession).toBe(2);
    expect(client.sessions).toEqual([]);
  }, 15000);
});
