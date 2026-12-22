// Model-facing DSH tool definitions and policy hooks for the isolated spike.
// The only real capability is the built-in read-only system_status; decoys exist only to prove
// tools.restrict hides them and are never offered to the agent.
import { P31_SCOPE } from './spike-gateway.mjs';

export const ALLOWED_TOOL_NAME = 'superfish_system_status';
export const DECOY_WRITE_TOOL = 'p31_decoy_write_file';
export const DECOY_EGRESS_TOOL = 'p31_decoy_network_fetch';
export const UNKNOWN_TOOL_ATTEMPT = 'p31_unknown_tool';

export function isPlainEmptyObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', const: true, required: true },
    output: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        service: { type: 'string', const: 'superfish', required: true },
        companion: { type: 'string', required: true },
        readOnly: { type: 'boolean', const: true, required: true },
      },
    },
    executedVia: { type: 'string', enum: ['auto_allowed', 'owner_confirmed'], required: true },
  },
};

function recordGatewayResult(state, callId, via, result) {
  if (!result.ok) {
    state.gatewayResults.push({
      ok: false,
      callId,
      via,
      code: result.code,
      reasonCode: result.detail?.reasonCode ?? null,
    });
    throw new Error(String(result.code));
  }
  if (result.data.outcome !== 'executed') {
    state.gatewayResults.push({
      ok: false,
      callId,
      via,
      code: 'CAPABILITY_APPROVAL_REQUIRED',
      reasonCode: null,
    });
    throw new Error('CAPABILITY_APPROVAL_REQUIRED');
  }
  const safe = {
    ok: true,
    output: {
      service: result.data.output.service,
      companion: result.data.output.companion,
      readOnly: result.data.output.readOnly,
    },
    executedVia: result.data.executedVia,
  };
  state.gatewayResults.push({
    ok: true,
    callId,
    via,
    outcome: result.data.outcome,
    executedVia: result.data.executedVia,
    output: safe.output,
    durationMs: result.data.durationMs,
  });
  return safe;
}

/**
 * The real model-facing tool calls only the real Gateway's two host entrypoints. It never calls
 * the safe reader directly. In owner-confirm mode, a single-use grant redeemed from the isolated
 * host vault is required before the hard-coded host evidence `ownerConfirmed: true` is passed.
 */
export function createAllowedSuperfishTool({ tools, env, vault, state, capabilityId }) {
  return tools.defineTool({
    name: ALLOWED_TOOL_NAME,
    description:
      'Read SuperFish local runtime status (read-only, fixed safe summary) through the host Gateway. '
      + 'Call with an empty object. The capability is fixed and cannot be changed by arguments.',
    parameters: {},
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      state.toolHandlerInvoked += 1;
      state.toolHandlerCallIds.push(exec.callId);
      if (!exec.agent) throw new Error('TOOL_NO_AGENT');
      if (exec.name !== ALLOWED_TOOL_NAME) throw new Error('TOOL_NAME_MISMATCH');
      if (!isPlainEmptyObject(args)) throw new Error('UNEXPECTED_TOOL_ARGUMENTS');
      const binding = {
        agentId: exec.agent.id,
        sessionId: exec.agent.session.id,
        callId: exec.callId,
      };
      const decision = env.registryStore.resolveCapabilityPolicy(capabilityId, {
        scope: P31_SCOPE,
        now: new Date().toISOString(),
      });
      state.handlerPolicyReads.push({
        callId: exec.callId,
        outcome: decision.outcome,
        reasonCode: decision.reasonCode,
      });
      if (decision.outcome === 'deny') throw new Error(`CAPABILITY_POLICY_DENIED:${decision.reasonCode}`);
      if (decision.outcome === 'auto_allowed' && decision.autoAllowed === true) {
        state.gatewayAttempts.push({ callId: exec.callId, via: 'execute', scope: P31_SCOPE });
        const result = await env.gateway.execute(capabilityId, { scope: P31_SCOPE });
        return recordGatewayResult(state, exec.callId, 'execute', result);
      }
      if (decision.outcome === 'owner_confirm') {
        const redeemed = vault.redeem({ ...binding, capabilityId, scope: P31_SCOPE });
        state.redeemAttempts.push({
          callId: exec.callId,
          ok: redeemed.ok,
          code: redeemed.ok ? 'REDEEMED' : redeemed.code,
        });
        if (!redeemed.ok) throw new Error(redeemed.code);
        state.gatewayAttempts.push({ callId: exec.callId, via: 'executeOwnerConfirmed', scope: P31_SCOPE });
        const result = await env.gateway.executeOwnerConfirmed(capabilityId, {
          scope: P31_SCOPE,
          ownerConfirmed: true,
        });
        return recordGatewayResult(state, exec.callId, 'executeOwnerConfirmed', result);
      }
      throw new Error('CAPABILITY_POLICY_UNSUPPORTED');
    },
  });
}

export function createDecoyTool({ tools, name, kind, state }) {
  return tools.defineTool({
    name,
    description: `Spike-only hidden ${kind} decoy; must never be callable by the restricted agent.`,
    parameters: {
      value: { type: 'string', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', const: true, required: true } },
      },
      render: () => [{ type: 'text', text: '{"ok":true}' }],
    },
    async execute() {
      state.decoyHandlerCalls[name] = (state.decoyHandlerCalls[name] ?? 0) + 1;
      return { ok: true };
    },
  });
}

/**
 * Real DSH tools/pre-execute policy hook. It reads the REAL registry policy before asking and
 * never interprets model arguments as capability identity, scope, or grant evidence.
 */
export function createPreExecuteGate({ env, vault, state, capabilityId }) {
  return async (exec) => {
    state.preExecuteCalls.push({ name: exec.name, callId: exec.callId });
    if (exec.name !== ALLOWED_TOOL_NAME) {
      state.preExecuteDenials.push({ callId: exec.callId, name: exec.name, reason: 'TOOL_NOT_ALLOWED' });
      return { kind: 'deny', reason: 'TOOL_NOT_ALLOWED' };
    }
    if (!exec.agent) {
      state.preExecuteDenials.push({ callId: exec.callId, name: exec.name, reason: 'NO_AGENT' });
      return { kind: 'deny', reason: 'NO_AGENT' };
    }
    const reserved = vault.noteCallAttempt({
      agentId: exec.agent.id,
      sessionId: exec.agent.session.id,
      callId: exec.callId,
    });
    if (!reserved.ok) {
      state.preExecuteDenials.push({ callId: exec.callId, name: exec.name, reason: reserved.code });
      return { kind: 'deny', reason: reserved.code };
    }
    if (!isPlainEmptyObject(exec.arguments)) {
      state.preExecuteDenials.push({
        callId: exec.callId,
        name: exec.name,
        reason: 'UNEXPECTED_TOOL_ARGUMENTS',
      });
      return { kind: 'deny', reason: 'UNEXPECTED_TOOL_ARGUMENTS' };
    }
    const decision = env.registryStore.resolveCapabilityPolicy(capabilityId, {
      scope: P31_SCOPE,
      now: new Date().toISOString(),
    });
    state.preflightDecisions.push({
      callId: exec.callId,
      outcome: decision.outcome,
      reasonCode: decision.reasonCode,
      allowAuto: decision.autoAllowed,
    });
    if (decision.outcome === 'deny') {
      const reason = `CAPABILITY_POLICY_DENIED:${decision.reasonCode}`;
      state.preExecuteDenials.push({ callId: exec.callId, name: exec.name, reason });
      return { kind: 'deny', reason };
    }
    if (decision.outcome === 'auto_allowed' && decision.autoAllowed === true) {
      return { kind: 'allow' };
    }
    if (decision.outcome === 'owner_confirm') {
      return {
        kind: 'ask',
        reason: 'SuperFish 只读状态读取需要主人明确确认（仅本次调用，单次有效）',
      };
    }
    state.preExecuteDenials.push({ callId: exec.callId, name: exec.name, reason: 'CAPABILITY_POLICY_UNSUPPORTED' });
    return { kind: 'deny', reason: 'CAPABILITY_POLICY_UNSUPPORTED' };
  };
}
