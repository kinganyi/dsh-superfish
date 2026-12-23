// Spike-only host-trusted single-use grant vault.
//
// This is deliberately OUTSIDE the real CompanionCapabilityGateway: the repository Gateway has
// no grant argument or atomic grant-redemption method yet. The spike proves the binding mechanics
// here and calls the real Gateway.executeOwnerConfirmed only after a successful redemption.
import { randomUUID } from 'node:crypto';

export class SingleUseGrantVault {
  #ttlMs;
  #nowMs;
  #seenCalls = new Set();
  #grants = new Map();
  #byCall = new Map();
  #consumedCalls = new Set();
  #expiredCalls = new Set();

  constructor({ ttlMs = 5000, nowMs = () => Date.now() } = {}) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('grant ttlMs must be positive');
    this.#ttlMs = ttlMs;
    this.#nowMs = nowMs;
    this.stats = {
      callAttemptsReserved: 0,
      callAttemptsReplayed: 0,
      grantsIssued: 0,
      grantsRedeemed: 0,
      grantsRejected: 0,
    };
    this.issuedMetadata = [];
    this.redeemLog = [];
  }

  #callKey({ agentId, sessionId, callId }) {
    if (typeof agentId !== 'string' || !agentId || typeof sessionId !== 'string' || !sessionId
      || typeof callId !== 'string' || !callId) {
      throw new Error('grant binding requires non-empty agentId, sessionId and callId');
    }
    return JSON.stringify([agentId, sessionId, callId]);
  }

  /** Reserve a call id once, before policy/approval, so the same call cannot prompt twice. */
  noteCallAttempt(binding) {
    let key;
    try {
      key = this.#callKey(binding);
    } catch {
      return { ok: false, code: 'CALL_BINDING_INVALID' };
    }
    if (this.#seenCalls.has(key)) {
      this.stats.callAttemptsReplayed += 1;
      return { ok: false, code: 'CALL_ID_REPLAYED' };
    }
    this.#seenCalls.add(key);
    this.stats.callAttemptsReserved += 1;
    return { ok: true };
  }

  /**
   * Mint a grant only after a trusted owner-allow decision. The model never receives or supplies
   * this object; model arguments cannot alter capability, scope, call, session or expiry.
   */
  issue({ agentId, sessionId, callId, capabilityId, scope }) {
    let key;
    try {
      key = this.#callKey({ agentId, sessionId, callId });
    } catch {
      return { ok: false, code: 'GRANT_BINDING_INVALID' };
    }
    if (!this.#seenCalls.has(key)) return { ok: false, code: 'CALL_NOT_RESERVED' };
    if (this.#byCall.has(key) || this.#consumedCalls.has(key) || this.#expiredCalls.has(key)) {
      return { ok: false, code: 'GRANT_ALREADY_ISSUED' };
    }
    if (typeof capabilityId !== 'string' || !capabilityId
      || typeof scope !== 'string' || !scope) {
      return { ok: false, code: 'GRANT_BINDING_INVALID' };
    }
    const issuedAtMs = this.#nowMs();
    const expiresAtMs = issuedAtMs + this.#ttlMs;
    const grant = Object.freeze({
      grantId: `grant_${randomUUID()}`,
      agentId,
      sessionId,
      callId,
      capabilityId,
      scope,
      issuedAtMs,
      expiresAtMs,
      singleUse: true,
    });
    this.#grants.set(grant.grantId, grant);
    this.#byCall.set(key, grant.grantId);
    this.stats.grantsIssued += 1;
    this.issuedMetadata.push(Object.freeze({
      agentId,
      sessionId,
      callId,
      capabilityId,
      scope,
      singleUse: true,
      ttlMs: expiresAtMs - issuedAtMs,
    }));
    return { ok: true, grant };
  }

  /**
   * Redeem exactly once, synchronously, into host-owned code. Wrong binding/expiry consumes the
   * grant fail-closed; no rolled-back attempt can mint or reuse a second execution.
   */
  redeem({ agentId, sessionId, callId, capabilityId, scope }) {
    const key = this.#callKey({ agentId, sessionId, callId });
    const grantId = this.#byCall.get(key);
    if (grantId === undefined) {
      this.stats.grantsRejected += 1;
      const code = this.#consumedCalls.has(key)
        ? 'GRANT_ALREADY_CONSUMED'
        : this.#expiredCalls.has(key) ? 'GRANT_EXPIRED' : 'GRANT_MISSING';
      this.redeemLog.push({ callId, ok: false, code });
      return { ok: false, code };
    }
    const grant = this.#grants.get(grantId);
    // Consume before policy/Gateway work: this vault is an atomic single-use. A Gateway failure
    // after redemption leaves no replayable grant.
    this.#grants.delete(grantId);
    this.#byCall.delete(key);
    if (!grant || grant.agentId !== agentId || grant.sessionId !== sessionId
      || grant.callId !== callId || grant.capabilityId !== capabilityId || grant.scope !== scope) {
      this.#consumedCalls.add(key);
      this.stats.grantsRejected += 1;
      this.redeemLog.push({ callId, ok: false, code: 'GRANT_BINDING_MISMATCH' });
      return { ok: false, code: 'GRANT_BINDING_MISMATCH' };
    }
    if (this.#nowMs() >= grant.expiresAtMs) {
      this.#expiredCalls.add(key);
      this.stats.grantsRejected += 1;
      this.redeemLog.push({ callId, ok: false, code: 'GRANT_EXPIRED' });
      return { ok: false, code: 'GRANT_EXPIRED' };
    }
    this.#consumedCalls.add(key);
    this.stats.grantsRedeemed += 1;
    this.redeemLog.push({ callId, ok: true, code: 'REDEEMED' });
    return { ok: true, grant };
  }
}
