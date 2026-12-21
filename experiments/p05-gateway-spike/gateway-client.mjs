// Minimal token-authenticated, newline-JSON named-pipe client used by the spike host and test mediator.
// Tokens live only in memory and are never logged or embedded in errors.
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

const MAX_FRAME = 64 * 1024;

export class JsonPipeClient extends EventEmitter {
  constructor({ pipeName, token, role = 'host' }) {
    super();
    this.pipeName = pipeName;
    this.token = token;
    this.role = role;
    this.socket = undefined;
    this.ready = false;
    this.pending = new Map();
    this.seq = 0;
    this.buffer = '';
    this.connectResolvers = undefined;
    this.closed = false;
  }

  async connect(timeoutMs = 3000) {
    if (this.ready) return;
    if (this.socket !== undefined) throw new Error('client already connecting');
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => finish(new Error('gateway client connect timeout')), timeoutMs);
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connectResolvers = undefined;
        if (error) { this.socket?.destroy(); reject(error); } else resolve();
      };
      this.connectResolvers = { resolve: () => finish(), reject: (error) => finish(error) };
      const socket = net.connect(this.pipeName);
      this.socket = socket;
      socket.setEncoding('utf8');
      socket.setNoDelay(true);
      socket.once('connect', () => {
        this.writeRaw({ t: 'auth', token: this.token });
      });
      socket.on('data', (chunk) => this.onData(chunk));
      socket.on('error', (error) => {
        if (!this.ready) this.connectResolvers?.reject(new Error(`gateway client socket error: ${error.code ?? 'ERROR'}`));
      });
      socket.on('close', () => {
        this.closed = true;
        if (!this.ready) this.connectResolvers?.reject(new Error('gateway connection closed before ready'));
        this.socket = undefined;
        this.ready = false;
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.signal?.removeEventListener('abort', pending.onAbort);
          pending.reject(new Error('gateway connection closed'));
        }
        this.pending.clear();
        this.emit('close');
      });
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_FRAME) { this.socket?.destroy(); return; }
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.length === 0) continue;
      let message;
      try { message = JSON.parse(line); } catch { this.socket?.destroy(); return; }
      this.onMessage(message);
    }
  }

  onMessage(message) {
    if (!this.ready) {
      if (message?.t === 'ready') {
        if (message.role !== this.role) {
          this.connectResolvers?.reject(new Error(`gateway role mismatch for ${this.role}`));
          this.socket?.destroy();
          return;
        }
        this.ready = true;
        this.connectResolvers?.resolve();
        return;
      }
      if (message?.t === 'auth.error') {
        this.connectResolvers?.reject(new Error(`gateway authentication failed: ${message.code ?? 'UNAUTHORIZED'}`));
        this.socket?.destroy();
        return;
      }
      this.connectResolvers?.reject(new Error(`gateway rejected handshake: ${message?.t ?? 'unknown'}`));
      this.socket?.destroy();
      return;
    }
    if (typeof message?.reqId === 'string' && this.pending.has(message.reqId)
      && ['tool.result', 'stats', 'approval.ack'].includes(message.t)) {
      const pending = this.pending.get(message.reqId);
      this.pending.delete(message.reqId);
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener('abort', pending.onAbort);
      pending.resolve(message);
      return;
    }
    this.emit('notification', message);
  }

  writeRaw(value) {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) throw new Error('gateway connection is not writable');
    this.socket.write(`${JSON.stringify(value)}\n`);
  }

  request(t, payload = {}, { timeoutMs = 5000, signal } = {}) {
    if (!this.ready) throw new Error('gateway client is not ready');
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('operation aborted'));
    const reqId = payload.reqId ?? `req-${++this.seq}-${randomUUID().slice(0, 8)}`;
    const message = { ...payload, t, reqId };
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject, timer: undefined, signal, onAbort: undefined };
      if (signal) {
        pending.onAbort = () => {
          if (!this.pending.has(reqId)) return;
          this.pending.delete(reqId);
          clearTimeout(pending.timer);
          reject(signal.reason ?? new Error('operation aborted'));
        };
        signal.addEventListener('abort', pending.onAbort, { once: true });
      }
      pending.timer = setTimeout(() => {
        if (!this.pending.has(reqId)) return;
        this.pending.delete(reqId);
        signal?.removeEventListener('abort', pending.onAbort);
        reject(new Error(`gateway request timed out: ${t}`));
      }, timeoutMs);
      this.pending.set(reqId, pending);
      try { this.writeRaw(message); } catch (error) {
        this.pending.delete(reqId);
        clearTimeout(pending.timer);
        signal?.removeEventListener('abort', pending.onAbort);
        reject(error);
      }
    });
  }

  close() {
    if (this.socket) this.socket.destroy();
  }
}
