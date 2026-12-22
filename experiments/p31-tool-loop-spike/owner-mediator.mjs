// Test-only mediator representing the owner's decision. It runs behind DSH's real
// approval/request waterfall; on allow it mints the isolated single-use grant.
export class TestOwnerMediator {
  #mode;
  #vault;
  #toolName;
  #capabilityId;
  #scope;
  #approvalTimeoutMs;
  #pending = null;
  #pendingWaiters = [];

  constructor({ mode, vault, toolName = 'superfish_system_status', capabilityId, scope, approvalTimeoutMs = 250 }) {
    if (!['allow', 'deny', 'timeout', 'manual'].includes(mode)) {
      throw new Error(`unsupported owner mediator mode: ${mode}`);
    }
    this.#mode = mode;
    this.#vault = vault;
    this.#toolName = toolName;
    this.#capabilityId = capabilityId;
    this.#scope = scope;
    this.#approvalTimeoutMs = approvalTimeoutMs;
    this.requests = [];
    this.issued = [];
  }

  get pendingCount() {
    return this.#pending === null ? 0 : 1;
  }

  waitForPending(timeoutMs = 2000) {
    if (this.#pending !== null) return Promise.resolve(this.#pending.info);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      waiter.timer = setTimeout(() => {
        const index = this.#pendingWaiters.indexOf(waiter);
        if (index >= 0) this.#pendingWaiters.splice(index, 1);
        reject(new Error('timed out waiting for approval/request pending'));
      }, timeoutMs);
      this.#pendingWaiters.push(waiter);
    });
  }

  #notifyPending(info) {
    for (const waiter of this.#pendingWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(info);
    }
  }

  allow() {
    if (this.#pending === null) return false;
    this.#pending.answer('allow');
    return true;
  }

  deny() {
    if (this.#pending === null) return false;
    this.#pending.answer('deny');
    return true;
  }

  async handleApprovalRequest(req, next) {
    // Only our exact tool/agent request may reach this test mediator; everything else falls
    // through to the fail-closed approval chain.
    if (req.toolName !== this.#toolName || !req.agent || typeof req.callId !== 'string') {
      return await next();
    }
    const info = {
      seq: this.requests.length + 1,
      agentId: req.agent.id,
      sessionId: req.agent.session.id,
      toolName: req.toolName,
      callId: req.callId,
      reason: typeof req.reason === 'string' ? req.reason : null,
      outcome: null,
      issueError: null,
      decidedBy: null,
      abortedBySignal: false,
      timedOut: false,
    };
    this.requests.push(info);
    return await new Promise((resolve) => {
      let settled = false;
      let timer;
      const onAbort = () => answer('cancel');

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        if (this.#pending?.info === info) this.#pending = null;
      };

      const answer = (decision) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (decision === 'allow') {
          if (req.signal?.aborted) {
            info.decidedBy = 'signal';
            info.abortedBySignal = true;
            info.outcome = 'cancelled';
            resolve('cancelled');
            return;
          }
          const issued = this.#vault.issue({
            agentId: req.agent.id,
            sessionId: req.agent.session.id,
            callId: req.callId,
            capabilityId: this.#capabilityId,
            scope: this.#scope,
          });
          if (!issued.ok) {
            info.decidedBy = 'vault-rejected';
            info.outcome = 'cancelled';
            info.issueError = issued.code;
            resolve('cancelled');
            return;
          }
          this.issued.push({
            agentId: issued.grant.agentId,
            sessionId: issued.grant.sessionId,
            callId: issued.grant.callId,
            capabilityId: issued.grant.capabilityId,
            scope: issued.grant.scope,
            singleUse: issued.grant.singleUse,
            ttlMs: issued.grant.expiresAtMs - issued.grant.issuedAtMs,
          });
          info.decidedBy = 'owner-allow';
          info.outcome = 'allowed-once';
          resolve('allowed-once');
          return;
        }
        if (decision === 'deny') {
          info.decidedBy = 'owner-deny';
          info.outcome = 'rejected';
          resolve('rejected');
          return;
        }
        if (decision === 'cancel' && req.signal?.aborted) {
          info.decidedBy = 'signal';
          info.abortedBySignal = true;
        } else if (decision === 'timeout') {
          info.decidedBy = 'timeout';
          info.timedOut = true;
        }
        info.outcome = 'cancelled';
        resolve('cancelled');
      };

      this.#pending = { info, answer };
      if (req.signal?.aborted) {
        answer('cancel');
      } else {
        req.signal?.addEventListener('abort', onAbort, { once: true });
        if (this.#mode === 'allow') queueMicrotask(() => answer('allow'));
        else if (this.#mode === 'deny') queueMicrotask(() => answer('deny'));
        else if (this.#mode === 'timeout') timer = setTimeout(() => answer('timeout'), this.#approvalTimeoutMs);
      }
      this.#notifyPending(info);
    });
  }
}
