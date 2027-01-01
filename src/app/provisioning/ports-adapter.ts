/**
 * W2-B K6 — adapters from the host's real provisioning primitives to the K6 saga ports.
 *
 * `waveb-kernel-dispatch.ts` currently wires all three `PartnerOnboardingSaga` ports to
 * `unconfiguredProvisioningPort()` (throws `PROVISIONING_PORT_NOT_CONFIGURED`). PM's integration
 * window can use these factories to replace those placeholders with real host calls:
 *
 *   - `createProfile` → the existing bot creation path (`createBot`, bots-functions-routes.ts)
 *   - `ensureSession` → validate/reuse a real DSH root session; only for a definite new session
 *     use `steeringDispatcher.spawnRoleSession` without a post binding (steering-dispatcher.ts)
 *   - `ensureMembership` → only the existing-UID binding branch (steering-dispatcher.ts)
 *
 * No fake `superfish-managed` row is ever produced here: every factory call simply forwards the
 * values returned by the host-supplied functions. Missing required primitives throw a fixed
 * `PARTNER_PROVISIONING_PORT_MISSING` error instead of silently fabricating an id.
 */
import type { BotProfilePort, MembershipPort, SessionProvisionPort } from "./partner-onboarding-saga.ts";
import type {
  PartnerSagaPlanInput,
  PartnerSagaPorts,
  PartnerSagaPreviewResult,
  PartnerSagaStepResult,
} from "./partner-saga-service.ts";

export interface PartnerProvisioningAdapterDeps {
  /** Real host call. Returns the bot id the host actually assigned (never a synthetic id). */
  readonly createProfile: (input: {
    readonly sagaId: string;
    readonly idempotencyKey: string;
    readonly name: string;
    readonly responsibility: string;
  }) => Promise<{ readonly botId: string; readonly createdNew?: boolean }> | { readonly botId: string; readonly createdNew?: boolean };
  /** Real host call. Must reuse/return an existing real root session uid, not a sample row. */
  readonly ensureSession: (input: {
    readonly sagaId: string;
    readonly idempotencyKey: string;
    readonly botId: string;
    readonly name: string;
    readonly runtimeSpec: Record<string, unknown>;
  }) => Promise<{ readonly sessionUid: string; readonly createdNew?: boolean }> | { readonly sessionUid: string; readonly createdNew?: boolean };
  /** Real host call. Uses the existing UID binding branch; returns the real membership id. */
  readonly ensureMembership: (input: {
    readonly sagaId: string;
    readonly idempotencyKey?: string;
    readonly botId: string;
    readonly sessionUid: string;
    readonly projectKey: string;
    readonly streamId?: string | null;
    readonly role?: string | null;
  }) => Promise<{ readonly membershipId: string; readonly createdNew?: boolean }> | { readonly membershipId: string; readonly createdNew?: boolean };
  readonly compensateProfile?: (input: { readonly sagaId: string; readonly idempotencyKey: string; readonly botId: string }) => Promise<void> | void;
  readonly compensateSession?: (input: { readonly sagaId: string; readonly idempotencyKey: string; readonly sessionUid: string }) => Promise<void> | void;
  readonly compensateMembership?: (input: { readonly sagaId: string; readonly idempotencyKey: string; readonly membershipId: string }) => Promise<void> | void;
  readonly verifyProfile?: (botId: string) => Promise<boolean | { readonly exists: boolean }> | boolean | { readonly exists: boolean };
  readonly verifySession?: (sessionUid: string) => Promise<boolean | { readonly exists: boolean }> | boolean | { readonly exists: boolean };
  readonly verifyMembership?: (membershipId: string) => Promise<boolean | { readonly exists: boolean }> | boolean | { readonly exists: boolean };
  readonly previewPlacement?: (input: PartnerSagaPlanInput) => Promise<PartnerSagaPreviewResult> | PartnerSagaPreviewResult;
}

function missing(name: string): never {
  throw new TypeError(`PARTNER_PROVISIONING_PORT_MISSING:${name}`);
}

function requireFn<T>(value: T | undefined, name: string): T {
  if (typeof value !== "function") missing(name);
  return value;
}

/**
 * Adapter for the legacy `PartnerOnboardingSaga` (the exact `profile/session/membership` ports
 * `waveb-kernel-dispatch.ts` builds today). Drop-in replacement for `unconfiguredProvisioningPort`.
 */
export function createProvisioningPortsAdapter(deps: PartnerProvisioningAdapterDeps): {
  readonly profile: BotProfilePort;
  readonly session: SessionProvisionPort;
  readonly membership: MembershipPort;
} {
  requireFn(deps?.createProfile, "createProfile");
  requireFn(deps?.ensureSession, "ensureSession");
  requireFn(deps?.ensureMembership, "ensureMembership");
  return {
    profile: {
      createProfile: (input) => {
        const result = deps.createProfile(input);
        return Promise.resolve(result).then((row) => ({ botId: String(row.botId), createdNew: row.createdNew === true }));
      },
    },
    session: {
      ensureSession: (input) => {
        const result = deps.ensureSession(input);
        return Promise.resolve(result).then((row) => ({ sessionUid: String(row.sessionUid), createdNew: row.createdNew === true }));
      },
    },
    membership: {
      ensureMembership: (input) => {
        // The legacy MembershipPort has no idempotencyKey field: sagaId itself is its stable
        // request key (per PartnerOnboardingSaga's comment). Pass it explicitly for host code.
        const result = deps.ensureMembership({ ...input, idempotencyKey: input.sagaId });
        return Promise.resolve(result).then((row) => ({ membershipId: String(row.membershipId), createdNew: row.createdNew === true }));
      },
    },
  };
}

/** Alias name for the same factory (named after the Wave B kernel dispatch placeholder). */
export const createWaveBProvisioningPorts = createProvisioningPortsAdapter;

/**
 * Adapter for the new three-stage `PartnerSagaService` ports (create + compensate + verify).
 * Compensation/verification functions are optional here: an absent one is treated as an honest
 * failure (compensation → partial_rollback_failed; verification → verify_failed), never a pass.
 */
export function createPartnerSagaPorts(deps: PartnerProvisioningAdapterDeps): PartnerSagaPorts {
  requireFn(deps?.createProfile, "createProfile");
  requireFn(deps?.ensureSession, "ensureSession");
  requireFn(deps?.ensureMembership, "ensureMembership");
  const wrap = (fn: ((value: string) => unknown) | undefined) => async (input: { readonly resourceId: string }): Promise<boolean> => {
    if (typeof fn !== "function") return false;
    const out = await fn(input.resourceId);
    if (typeof out === "boolean") return out;
    return typeof out === "object" && out !== null && (out as { exists?: unknown }).exists === true;
  };
  const compensate = (
    fn: ((input: { readonly sagaId: string; readonly idempotencyKey: string; readonly resourceId: string }) => unknown) | undefined,
    name: string,
  ) =>
    async (input: { readonly resourceId: string; readonly planId: string; readonly idempotencyKey: string }): Promise<void> => {
      if (typeof fn !== "function") throw new Error(`PARTNER_COMPENSATION_PORT_MISSING:${name}`);
      await fn({ sagaId: input.planId, idempotencyKey: input.idempotencyKey, resourceId: input.resourceId });
    };
  return {
    ...(deps.previewPlacement ? { preview: deps.previewPlacement } : {}),
    profile: {
      create: async (input): Promise<PartnerSagaStepResult> => {
        const row = await deps.createProfile({
          sagaId: input.planId,
          idempotencyKey: input.idempotencyKey,
          name: input.name,
          responsibility: input.responsibility,
        });
        return { id: String(row.botId), ...(row.createdNew === undefined ? {} : { createdNew: row.createdNew }) };
      },
      compensate: compensate(
        deps.compensateProfile
          ? (c) => deps.compensateProfile!({ sagaId: c.sagaId, idempotencyKey: c.idempotencyKey, botId: c.resourceId })
          : undefined,
        "profile",
      ),
      verify: wrap(deps.verifyProfile ? (id) => deps.verifyProfile!(id) : undefined),
    },
    session: {
      create: async (input): Promise<PartnerSagaStepResult> => {
        const row = await deps.ensureSession({
          sagaId: input.planId,
          idempotencyKey: input.idempotencyKey,
          botId: input.botId,
          name: input.name,
          runtimeSpec: input.runtimeSpec,
        });
        return { id: String(row.sessionUid), ...(row.createdNew === undefined ? {} : { createdNew: row.createdNew }) };
      },
      compensate: compensate(
        deps.compensateSession
          ? (c) => deps.compensateSession!({ sagaId: c.sagaId, idempotencyKey: c.idempotencyKey, sessionUid: c.resourceId })
          : undefined,
        "session",
      ),
      verify: wrap(deps.verifySession ? (id) => deps.verifySession!(id) : undefined),
    },
    membership: {
      create: async (input): Promise<PartnerSagaStepResult> => {
        const row = await deps.ensureMembership({
          sagaId: input.planId,
          idempotencyKey: input.idempotencyKey,
          botId: input.botId,
          sessionUid: input.sessionUid,
          projectKey: input.projectKey,
          streamId: input.streamId,
          role: input.role,
        });
        return { id: String(row.membershipId), ...(row.createdNew === undefined ? {} : { createdNew: row.createdNew }) };
      },
      compensate: compensate(
        deps.compensateMembership
          ? (c) => deps.compensateMembership!({ sagaId: c.sagaId, idempotencyKey: c.idempotencyKey, membershipId: c.resourceId })
          : undefined,
        "membership",
      ),
      verify: wrap(deps.verifyMembership ? (id) => deps.verifyMembership!(id) : undefined),
    },
  };
}
