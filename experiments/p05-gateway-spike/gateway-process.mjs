// Parent-side harness for the independent Host Gateway child process.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(HERE, 'gateway-worker.mjs');

export async function startGateway({ policy, expected, approvalTimeoutMs = 250 }) {
  const suffix = `${process.pid}-${randomUUID().slice(0, 8)}-${randomBytes(4).toString('hex')}`;
  const pipeName = `\\\\.\\pipe\\dsh-p05-${suffix}`;
  const approvalPipeName = `\\\\.\\pipe\\dsh-p05-${suffix}-approval`;
  const hostToken = randomBytes(32).toString('hex');
  const mediatorToken = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, [WORKER], {
    cwd: HERE,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_TELEMETRY_DISABLED: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdin.on('error', () => {});
  const events = [];
  let stderr = '';
  let stdoutBuffer = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 16_000) stderr = stderr.slice(-16_000); });
  child.stdout.setEncoding('utf8');
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('gateway worker ready timeout')), 5000);
    const onExit = (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`gateway worker exited before ready (code=${code}, signal=${signal})`));
    };
    child.once('exit', onExit);
    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk;
      let index;
      while ((index = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, index);
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        if (line.length === 0) continue;
        let value;
        try { value = JSON.parse(line); } catch { continue; }
        events.push(value);
        if (value?.event === 'ready' && value?.protocol === 'p05.v1') {
          clearTimeout(timer);
          child.removeListener('exit', onExit);
          resolve();
        }
      }
    });
  });
  const config = { pipeName, approvalPipeName, hostToken, mediatorToken, policy, expected, approvalTimeoutMs };
  child.stdin.write(`${JSON.stringify(config)}\n`);
  try {
    await ready;
  } catch (error) {
    child.kill();
    throw new Error(`${error.message}${stderr ? ` | ${stderr.trim().split('\n').slice(-1)[0]}` : ''}`);
  }

  let stopping;
  return {
    pid: child.pid,
    pipeName,
    approvalPipeName,
    hostToken,
    mediatorToken,
    policy,
    expected,
    approvalTimeoutMs,
    events,
    get stderr() { return stderr; },
    async stop() {
      stopping ??= (async () => {
        if (child.exitCode !== null) return;
        try { child.stdin.write('{"cmd":"shutdown"}\n'); } catch { /* ignore */ }
        const exited = new Promise(resolve => child.once('exit', () => resolve(true)));
        const timeout = new Promise(resolve => setTimeout(() => resolve(false), 1000));
        const ok = await Promise.race([exited, timeout]);
        if (!ok && child.exitCode === null) {
          child.kill();
          await Promise.race([
            new Promise(resolve => child.once('exit', resolve)),
            new Promise(resolve => setTimeout(resolve, 1000)),
          ]);
        }
      })();
      return stopping;
    },
  };
}
