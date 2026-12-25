import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { PersistentAcpClientPool, type AcpLaunch } from "../src/host/acp-prototype/PersistentAcpClientPool.ts";

// Standalone JSON-RPC peer, not a stub of the pool/SDK. State only lives in this
// process; starting another one or calling session/new again loses the first turn.
const agent = String.raw`
const { createInterface } = require('node:readline');
const { spawn } = require('node:child_process');
const sessions = new Map(), pending = new Map();
let init = 0, requests = 0;
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const reply = (id, result) => send({ id, result });
const fault = id => send({ id, error: { code: -32603, message: 'fixture turn failed' } });
const chunk = (sessionId, text, kind = 'agent_message_chunk') => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate: kind, content: { type: 'text', text } } }
});
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (pending.has(id)) {
    const { turn, sid, text } = pending.get(id);
    pending.delete(id);
    const state = sessions.get(sid);
    chunk(sid, (result.outcome.optionId ?? result.outcome.outcome) + ':' + (state.previous ?? '-') + ':' + text);
    state.previous = text;
    return reply(turn, { stopReason: 'end_turn' });
  }
  if (method === 'initialize') {
    if (++init !== 1 || params.protocolVersion !== 1) return fault(id);
    return reply(id, { protocolVersion: process.env.MODE === 'wrong' ? 9 : 1, agentCapabilities: {} });
  }
  if (method === 'session/new' && init === 1) {
    const sessionId = process.pid + '-' + (sessions.size + 1);
    sessions.set(sessionId, {});
    return reply(id, { sessionId });
  }
  if (method !== 'session/prompt' || !sessions.has(params.sessionId)) return fault(id);
  const sid = params.sessionId, text = params.prompt[0].text;
  if (text === 'hang') return;
  if (text === 'helper') {
    const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
    helper.unref();
    chunk(sid, String(helper.pid));
    return reply(id, { stopReason: 'end_turn' });
  }
  chunk('unrelated', 'wrong session');
  chunk(sid, 'not assistant output', 'agent_thought_chunk');
  chunk(sid, init + '/' + sessions.size + ':');
  if (text === 'fail') return fault(id);
  const ticket = 'request-' + (++requests);
  const options = [{ kind: 'allow_always', optionId: 'persistent', name: 'Always' }];
  if (text !== 'no-once') options.push(
    { kind: 'reject_once', optionId: 'deny-' + requests, name: 'No' },
    { kind: 'allow_once', optionId: 'yes-' + requests, name: 'Yes' });
  pending.set(ticket, { turn: id, sid, text });
  send({ id: ticket, method: 'session/request_permission', params: {
    sessionId: sid, toolCall: { toolCallId: ticket }, options
  }});
});
if (process.env.MODE === 'stubborn') setTimeout(() => {}, 15000);
`;

const spec: AcpLaunch = {
  key: "peer", command: process.execPath, args: ["--input-type=commonjs", "-e", agent],
  cwd: tmpdir(), permissionPolicy: "allow_once",
};
function expectExited(pid: number) {
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

describe("PersistentAcpClientPool / stdio", () => {
  const pool = new PersistentAcpClientPool({ graceMs: 350, timeoutMs: 10_000 });
  afterEach(async () => { await pool.close("peer"); });

  it("coalesces acquisition, initializes and creates once, streams only this turn, and joins EOF", async () => {
    const [first, second] = await Promise.all([pool.acquire(spec), pool.acquire(spec)]);
    expect(second).toBe(first);
    expect(first.initialized.protocolVersion).toBe(1);
    const sid = await first.newSession(spec.cwd);
    const pid = Number(sid.split("-")[0]);
    expect(await first.prompt(sid, "ALPHA-4271")).toEqual({ text: "1/1:yes-1:-:ALPHA-4271", stopReason: "end_turn" });
    expect(await (await pool.acquire(spec)).prompt(sid, "BETA-2")).toEqual({
      text: "1/1:yes-2:ALPHA-4271:BETA-2", stopReason: "end_turn",
    });
    expect(first.permissions).toEqual({ allow_once: 2, reject_once: 0, cancelled: 0 });
    const [a, b] = await Promise.all([pool.close(first.key), pool.close(second.key)]);
    expect(a).toEqual({ exitCode: 0, signal: null, treeExited: true, forced: false });
    expect(b).toEqual(a);
    expectExited(pid);
    await expect(first.prompt(sid, "stale")).rejects.toThrow(/closed/);
    expect(await pool.close(first.key)).toBeUndefined();
  });

  it("uses the offered reject_once id; a key cannot change permission policy or environment", async () => {
    const client = await pool.acquire({ ...spec, permissionPolicy: "reject" });
    await expect(pool.acquire(spec)).rejects.toThrow(/already bound/);
    await expect(pool.acquire({ ...spec, permissionPolicy: "reject", env: { MODE: "other" } })).rejects.toThrow(/already bound/);
    const sid = await client.newSession(spec.cwd);
    expect((await client.prompt(sid, "first")).text).toBe("1/1:deny-1:-:first");
    expect(client.permissions).toEqual({ reject_once: 1, allow_once: 0, cancelled: 0 });
  });

  it("cancels rather than granting persistent access when the one-shot option is missing", async () => {
    const client = await pool.acquire(spec);
    const sid = await client.newSession(spec.cwd);
    expect((await client.prompt(sid, "no-once")).text).toBe("1/1:cancelled:-:no-once");
    expect(client.permissions.cancelled).toBe(1);
  });

  it("isolates parallel sessions, rejects overlapping turns and discards failed turn chunks", async () => {
    const client = await pool.acquire(spec);
    const a = await client.newSession(spec.cwd);
    const b = await client.newSession(spec.cwd);
    await expect(client.prompt("unknown", "x")).rejects.toThrow(/Unknown/);
    await expect(client.prompt(a, "fail")).rejects.toThrow(/fixture turn failed/);
    const one = client.prompt(a, "甲");
    const two = client.prompt(b, "乙");
    await expect(client.prompt(a, "again")).rejects.toThrow(/active prompt/);
    expect((await one).text).toBe("1/2:yes-1:-:甲");
    expect((await two).text).toBe("1/2:yes-2:-:乙");
    expect((await client.prompt(a, "丙")).text).toBe("1/2:yes-3:甲:丙");
  });

  it("joins a surviving descendant even after its direct parent exits on EOF", async () => {
    const client = await pool.acquire(spec);
    const sid = await client.newSession(spec.cwd);
    const helper = Number((await client.prompt(sid, "helper")).text);
    expect(process.kill(helper, 0)).toBe(true);
    const exit = await pool.close(client.key);
    expect(exit?.treeExited).toBe(true);
    expectExited(Number(sid.split("-")[0]));
    expectExited(helper);
  });

  it("rejects pending prompts and terminates an EOF-resistant peer after grace", async () => {
    const client = await pool.acquire({ ...spec, env: { MODE: "stubborn" } });
    const sid = await client.newSession(spec.cwd);
    const pending = expect(client.prompt(sid, "hang")).rejects.toThrow(/closed/);
    const exit = await pool.close(client.key);
    await pending;
    expect(exit).toMatchObject({ forced: true, treeExited: true });
    expectExited(Number(sid.split("-")[0]));
  });

  it("disposes failed handshakes before allowing a fresh acquire under the same key", async () => {
    await expect(pool.acquire({ ...spec, env: { MODE: "wrong" } })).rejects.toThrow(/version mismatch/);
    expect((await pool.acquire(spec)).initialized.protocolVersion).toBe(1);
  });

  it("permits a corrected launch after executable lookup fails", async () => {
    await expect(pool.acquire({ ...spec, command: "sf-n1-acp-certainly-not-installed" })).rejects.toThrow();
    expect((await pool.acquire(spec)).initialized.protocolVersion).toBe(1);
  });

  it("retires a timed-out stream rather than mixing late chunks into the next turn", async () => {
    const short = new PersistentAcpClientPool({ graceMs: 350, timeoutMs: 3000 });
    const client = await short.acquire({ ...spec, key: undefined });
    try {
      const sid = await client.newSession(spec.cwd);
      await expect(client.prompt(sid, "hang")).rejects.toThrow(/session\/prompt timed out/);
      await expect(client.prompt(sid, "again")).rejects.toThrow(/closed/);
      await short.close(client.key);
      expectExited(Number(sid.split("-")[0]));
    } finally {
      await short.close(client.key);
    }
  });
});
