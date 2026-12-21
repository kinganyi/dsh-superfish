// Independent Host Gateway worker for P0-5 spike. Runs in its own Node process.
// It authenticates local named-pipe peers with per-run in-memory tokens, validates the
// real Native attempt/call identity + tool + args, enforces owner-confirm, invokes a fake
// handler at most once, and returns bounded evidence. No network, provider, UI, or logs of secrets.
import net from 'node:net';
import readline from 'node:readline';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const MAX_FRAME = 64 * 1024;
const MAX_MESSAGE = 120;

function failStart(message) {
  process.stderr.write(`gateway start error: ${message}\n`);
  process.exit(2);
}

function send(socket, value) {
  if (!socket || socket.destroyed || !socket.writable) return;
  try { socket.write(`${JSON.stringify(value)}\n`); } catch { /* peer went away */ }
}
function emit(event) {
  try { process.stdout.write(`${JSON.stringify(event)}\n`); } catch { /* ignore */ }
}
function tokenMatches(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function isBoundedString(value, max = 256) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}
function validateArgsShape(args) {
  if (!isPlainObject(args)) return 'INVALID_ARGS';
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== 'message') return 'INVALID_ARGS';
  if (!isBoundedString(args.message, MAX_MESSAGE)) return 'INVALID_ARGS';
  if (/[\u0000-\u001f\u007f]/.test(args.message)) return 'INVALID_ARGS';
  return undefined;
}

const configLine = await new Promise((resolve, reject) => {
  const rl = readline.createInterface({ input: process.stdin });
  let settled = false;
  rl.once('line', line => { settled = true; resolve(line); rl.close(); });
  rl.once('close', () => { if (!settled) reject(new Error('stdin closed before config')); });
}).catch(error => { failStart(error.message); });

let config;
try { config = JSON.parse(configLine); } catch { failStart('invalid config JSON'); }
const requiredStrings = ['pipeName', 'approvalPipeName', 'hostToken', 'mediatorToken'];
for (const key of requiredStrings) {
  if (!isBoundedString(config?.[key], 512)) failStart(`missing config.${key}`);
}
if (!['allow', 'owner-confirm'].includes(config.policy)) failStart('unsupported policy');
if (!Number.isFinite(config.approvalTimeoutMs) || config.approvalTimeoutMs <= 0 || config.approvalTimeoutMs > 60_000) failStart('bad approvalTimeoutMs');
const expected = config.expected;
if (!isPlainObject(expected)
  || !isBoundedString(expected.sessionId, 160)
  || !isBoundedString(expected.attemptId, 200)
  || !isBoundedString(expected.callId, 160)
  || !isBoundedString(expected.tool, 80)
  || !Number.isSafeInteger(expected.turn) || expected.turn < 1
  || !Number.isSafeInteger(expected.step) || expected.step < 1
  || validateArgsShape(expected.args) !== undefined) {
  failStart('invalid expected call contract');
}

const stats = {
  handlerCalls: 0,
  toolRequests: 0,
  rejectedCalls: 0,
  unauthorizedPeers: 0,
  duplicateCallsRejected: 0,
  approvalsRequested: 0,
  approvalsAllowed: 0,
  approvalsDenied: 0,
  approvalsTimedOut: 0,
  pendingApprovals: 0,
};
const rejectedByCode = Object.create(null);
const seenCalls = new Set();
const pendingApprovals = new Map();
const allConnections = new Set();
const mediatorConnections = new Set();

function snapshotStats() {
  return { ...stats, rejectedByCode: { ...rejectedByCode } };
}
function rejectValidation(reqId, socket, code, message) {
  stats.rejectedCalls += 1;
  rejectedByCode[code] = (rejectedByCode[code] ?? 0) + 1;
  const error = { code, message };
  send(socket, { t: 'tool.result', reqId, ok: false, error });
  return error;
}
function validateCall(message) {
  if (message.sessionId !== expected.sessionId) return { code: 'SESSION_MISMATCH', message: 'session id does not match this run' };
  if (message.callId !== expected.callId || message.rootCallId !== expected.callId || message.callId !== message.rootCallId) {
    return { code: 'CALL_ID_MISMATCH', message: 'call id is not the expected real root call' };
  }
  if (message.attemptId !== expected.attemptId) return { code: 'ATTEMPT_ID_MISMATCH', message: 'attempt id does not match the expected real Native attempt' };
  if (message.turn !== expected.turn || message.step !== expected.step) return { code: 'STEP_MISMATCH', message: 'turn/step does not match the expected Native step' };
  if (message.tool !== expected.tool) return { code: 'TOOL_MISMATCH', message: 'tool is not allowed for this run' };
  const shape = validateArgsShape(message.args);
  if (shape !== undefined) return { code: shape, message: 'tool arguments violate the bounded shape contract' };
  if (!isDeepStrictEqual(message.args, expected.args)) return { code: 'ARGS_MISMATCH', message: 'tool arguments do not match the expected canonical arguments' };
  return undefined;
}

function finishApproval(approval, decision) {
  if (approval.done) return;
  approval.done = true;
  if (approval.timer !== undefined) clearTimeout(approval.timer);
  pendingApprovals.delete(approval.id);
  stats.pendingApprovals = pendingApprovals.size;
  const { conn, reqId, call } = approval;
  if (decision === 'allow') {
    stats.approvalsAllowed += 1;
    emit({ event: 'approval.decided', approvalId: approval.id, decision: 'allow' });
    executeHandler(conn, reqId, call, 'allowed');
    return;
  }
  if (decision === 'deny') {
    stats.approvalsDenied += 1;
    emit({ event: 'approval.decided', approvalId: approval.id, decision: 'deny' });
    send(conn.socket, {
      t: 'tool.result', reqId, ok: false,
      error: { code: 'OWNER_DENIED', message: 'owner-confirm denied the proxy call; handler was not invoked' },
    });
    return;
  }
  stats.approvalsTimedOut += 1;
  emit({ event: 'approval.decided', approvalId: approval.id, decision: 'timeout' });
  send(conn.socket, {
    t: 'tool.result', reqId, ok: false,
    error: { code: 'OWNER_APPROVAL_TIMEOUT', message: 'owner-confirm timed out; handler was not invoked' },
  });
}

function executeHandler(conn, reqId, call, approval) {
  // The fake handler has exactly one side effect: incrementing the in-process counter and returning bounded evidence.
  stats.handlerCalls += 1;
  const evidence = {
    ok: true,
    handler: 'fake:p05-echo-handler',
    echo: call.args.message,
    callId: call.callId,
    attemptId: call.attemptId,
    turn: call.turn,
    step: call.step,
    handlerCalls: stats.handlerCalls,
    approval,
  };
  emit({ event: 'handler.called', callId: call.callId, handlerCalls: stats.handlerCalls, approval });
  send(conn.socket, { t: 'tool.result', reqId, ok: true, value: evidence });
}

function requestOwnerConfirmation(conn, reqId, call) {
  const approval = {
    id: `apr-${randomUUID()}`,
    reqId,
    conn,
    call: structuredClone(call),
    done: false,
    timer: undefined,
  };
  pendingApprovals.set(approval.id, approval);
  stats.approvalsRequested += 1;
  stats.pendingApprovals = pendingApprovals.size;
  emit({ event: 'approval.requested', approvalId: approval.id, callId: call.callId, timeoutMs: config.approvalTimeoutMs });
  for (const peer of mediatorConnections) {
    send(peer.socket, {
      t: 'approval.request',
      approvalId: approval.id,
      callId: call.callId,
      attemptId: call.attemptId,
      tool: call.tool,
      args: call.args,
      timeoutMs: config.approvalTimeoutMs,
    });
  }
  approval.timer = setTimeout(() => finishApproval(approval, 'timeout'), config.approvalTimeoutMs);
  approval.timer.unref?.();
}

function handleToolCall(conn, message) {
  if (!isBoundedString(message.reqId, 100)) return;
  const reqId = message.reqId;
  stats.toolRequests += 1;
  const invalid = validateCall(message);
  if (invalid !== undefined) {
    rejectValidation(reqId, conn.socket, invalid.code, invalid.message);
    return;
  }
  if (seenCalls.has(message.callId)) {
    stats.duplicateCallsRejected += 1;
    const error = { code: 'DUPLICATE_CALL', message: 'this call id was already accepted; the handler is not re-executed' };
    rejectedByCode[error.code] = (rejectedByCode[error.code] ?? 0) + 1;
    send(conn.socket, { t: 'tool.result', reqId, ok: false, error });
    return;
  }
  seenCalls.add(message.callId);
  const call = {
    sessionId: message.sessionId,
    attemptId: message.attemptId,
    callId: message.callId,
    tool: message.tool,
    args: message.args,
    turn: message.turn,
    step: message.step,
  };
  if (config.policy === 'allow') {
    executeHandler(conn, reqId, call, 'not-required');
  } else {
    requestOwnerConfirmation(conn, reqId, call);
  }
}

function routeMessage(conn, message) {
  if (!isPlainObject(message) || typeof message.t !== 'string') {
    send(conn.socket, { t: 'protocol.error', code: 'BAD_MESSAGE' });
    return;
  }
  if (!conn.authed) {
    if (message.t !== 'auth' || !tokenMatches(conn.serverRole === 'host' ? config.hostToken : config.mediatorToken, message.token)) {
      stats.unauthorizedPeers += 1;
      send(conn.socket, { t: 'auth.error', code: 'UNAUTHORIZED' });
      conn.socket.end();
      return;
    }
    conn.authed = true;
    conn.role = conn.serverRole;
    if (conn.role === 'mediator') mediatorConnections.add(conn);
    send(conn.socket, { t: 'ready', role: conn.role });
    return;
  }
  if (message.t === 'stats.query') {
    if (isBoundedString(message.reqId, 100)) send(conn.socket, { t: 'stats', reqId: message.reqId, stats: snapshotStats() });
    return;
  }
  if (conn.role === 'host' && message.t === 'tool.call') {
    handleToolCall(conn, message);
    return;
  }
  if (conn.role === 'mediator' && message.t === 'approval.decision') {
    const approval = typeof message.approvalId === 'string' ? pendingApprovals.get(message.approvalId) : undefined;
    let accepted = false;
    let code;
    if (approval === undefined) {
      code = 'UNKNOWN_OR_RESOLVED_APPROVAL';
    } else if (message.decision !== 'allow' && message.decision !== 'deny') {
      code = 'INVALID_DECISION';
    } else {
      accepted = true;
      finishApproval(approval, message.decision);
    }
    if (message.reqId !== undefined) {
      send(conn.socket, { t: 'approval.ack', reqId: message.reqId, approvalId: message.approvalId ?? null, accepted, ...(code === undefined ? {} : { code }) });
    }
    return;
  }
  send(conn.socket, { t: 'protocol.error', code: 'FORBIDDEN_OR_UNKNOWN', ...(message.reqId === undefined ? {} : { reqId: message.reqId }) });
}

function attachConnection(socket, serverRole) {
  socket.setEncoding('utf8');
  socket.setNoDelay(true);
  const conn = { socket, serverRole, authed: false, role: null };
  allConnections.add(conn);
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_FRAME) { socket.destroy(); return; }
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.length === 0) continue;
      let message;
      try { message = JSON.parse(line); } catch { send(socket, { t: 'protocol.error', code: 'INVALID_JSON' }); continue; }
      routeMessage(conn, message);
    }
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    allConnections.delete(conn);
    mediatorConnections.delete(conn);
  });
}

const hostServer = net.createServer(socket => attachConnection(socket, 'host'));
const mediatorServer = net.createServer(socket => attachConnection(socket, 'mediator'));
hostServer.on('error', error => failStart(`host pipe: ${error.code ?? error.message}`));
mediatorServer.on('error', error => failStart(`mediator pipe: ${error.code ?? error.message}`));

function listen(server, name) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(name, () => { server.removeListener('error', reject); resolve(); });
  });
}

try {
  await listen(hostServer, config.pipeName);
  await listen(mediatorServer, config.approvalPipeName);
  emit({ event: 'ready', protocol: 'p05.v1' });
} catch (error) {
  failStart(error?.message ?? 'listen failed');
}

const control = readline.createInterface({ input: process.stdin });
control.on('line', (line) => {
  try {
    const message = JSON.parse(line);
    if (message?.cmd === 'shutdown') {
      emit({ event: 'shutdown', stats: snapshotStats() });
      for (const approval of [...pendingApprovals.values()]) {
        if (approval.timer !== undefined) clearTimeout(approval.timer);
      }
      pendingApprovals.clear();
      for (const conn of allConnections) conn.socket.destroy();
      hostServer.close();
      mediatorServer.close();
      setTimeout(() => process.exit(0), 5).unref?.();
    }
  } catch { /* ignore malformed control */ }
});
control.on('close', () => { setTimeout(() => process.exit(0), 5).unref?.(); });
process.on('SIGTERM', () => process.exit(0));
