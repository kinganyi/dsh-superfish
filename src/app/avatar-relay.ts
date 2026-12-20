/**
 * Remote Avatar Relay (Phase1A runtime revision).
 *
 * Implements the frozen `AvatarRelayPort` plus explicit worker-v2 polling/probing methods used by
 * `AvatarRuntimeRunner` and owner endpoint routes. It speaks only the file IPC protocol through
 * `AvatarStationTransport`; production uses OpenSSH/scp and tests use a fake backed by real files.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  avatarErr,
  avatarOk,
  canonicalJson,
  sha256Tag,
  type AvatarEndpointRecord,
  type AvatarJobEnvelopeV1,
  type AvatarJobRecord,
  type AvatarArtifactRecord,
  type AvatarRelayDeliveryResult,
  type AvatarRelayPort,
  type AvatarResult,
} from "../domain/avatar.ts";
import type { AvatarService } from "./avatar-service.ts";
import {
  avatarRemoteRel,
  isSafeAvatarRelPath,
  isSafeRemoteWorkDir,
  type AvatarStationTransport,
  type AvatarTransportCallOptions,
  type AvatarTransportTarget,
} from "./avatar-transport.ts";

export interface AvatarRelayNode {
  readonly nodeId: string;
  readonly host: string;
  readonly sshUser: string;
  readonly port: number;
  readonly workDir: string;
  readonly enabled?: boolean;
}

export interface AvatarRelayOptions {
  readonly service: AvatarService;
  readonly transport: AvatarStationTransport;
  readonly resolveNode: (nodeId: string) => AvatarRelayNode | null;
  /** Local avatar staging root (`<dataDir>/avatar`). */
  readonly avatarRoot: string;
  readonly now?: () => number;
  readonly logger?: { info?: (message: string) => void; warn?: (message: string) => void; error?: (message: string) => void };
  /** Extra grace after the job deadline before a missing outbox is declared lost. */
  readonly resultGraceMs?: number;
  readonly expectedWorkerAssetSha256?: string;
  readonly expectedBridgeAssetSha256?: string;
  /** Per-operation wall-clock cap for bridge lane SSH/list/get/put (default 5000ms). */
  readonly bridgeOpTimeoutMs?: number;
  /** Max bridge request files inspected/ingested per job per tick (default 32). */
  readonly bridgeMaxItemsPerPoll?: number;
  /** Max jobs inspected per endpoint per tick (default 4). */
  readonly bridgeMaxJobsPerEndpoint?: number;
}

export interface AvatarProbeCapabilities extends Record<string, unknown> {
  readonly workerVersion: string;
  readonly protocolVersion: 2;
  readonly capabilities: readonly string[];
  readonly aclSafe: true;
  readonly allowedSids: readonly string[];
  readonly workerAssetSha256?: string;
  readonly mcpClientAvailable: boolean;
  readonly bridgeTool: boolean;
  readonly bridgeHook: string;
  readonly deferredOnly?: boolean;
  readonly mcpClientVersion?: string;
  readonly mcpToolCallTimeoutMs?: number;
  readonly bridgeAssetSha256?: string;
  readonly inlineBrokerEnabled: boolean;
  readonly inlineBrokerUnsupported: boolean;
  readonly sessionResume: "session-id";
  readonly approvalPolicy: string;
  readonly permissionMode: string;
  readonly probedAt: string;
}

export interface AvatarProbeSuccess {
  readonly ok: true;
  readonly capabilities: AvatarProbeCapabilities;
  readonly preflight: Record<string, unknown>;
}

export interface AvatarProbeFailure {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly preflight?: Record<string, unknown>;
}

export interface AvatarRelayPollResult {
  readonly ok: boolean;
  readonly action?: "waiting" | "claimed" | "finalizing" | "finalized" | "indeterminate" | "stale" | "rejected";
  readonly code?: string;
  readonly message?: string;
  readonly status?: string;
  readonly retryable?: boolean;
}

export interface AvatarRelayBridgeLaneResult {
  readonly ok: boolean;
  readonly endpointsPolled: number;
  readonly ingested: number;
  readonly acked: number;
  readonly errors: number;
  readonly skippedBackoff: number;
}

type NodeResult = { readonly ok: true; readonly target: AvatarTransportTarget } | { readonly ok: false; readonly code: string; readonly message: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clip(s: unknown, n = 400): string {
  const t = typeof s === "string" ? s : String(s ?? "");
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function parseJsonBuffer(buf: Buffer): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(buf.toString("utf8").replace(/^\uFEFF/, ""));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export class AvatarRelay implements AvatarRelayPort {
  private readonly service: AvatarService;
  private readonly transport: AvatarStationTransport;
  private readonly resolveNode: (nodeId: string) => AvatarRelayNode | null;
  private readonly avatarRoot: string;
  private readonly now: () => number;
  private readonly logger: AvatarRelayOptions["logger"];
  private readonly resultGraceMs: number;
  private readonly expectedWorkerAssetSha256: string | undefined;
  private readonly expectedBridgeAssetSha256: string | undefined;
  private readonly bridgeOpTimeoutMs: number;
  private readonly bridgeMaxItemsPerPoll: number;
  private readonly bridgeMaxJobsPerEndpoint: number;

  constructor(options: AvatarRelayOptions) {
    this.service = options.service;
    this.transport = options.transport;
    this.resolveNode = options.resolveNode;
    this.avatarRoot = options.avatarRoot;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger;
    this.resultGraceMs = Math.max(0, Number(options.resultGraceMs ?? 30_000));
    this.expectedWorkerAssetSha256 = options.expectedWorkerAssetSha256;
    this.expectedBridgeAssetSha256 = options.expectedBridgeAssetSha256;
    this.bridgeOpTimeoutMs = Math.max(50, Number(options.bridgeOpTimeoutMs ?? 5000));
    this.bridgeMaxItemsPerPoll = Math.max(1, Math.min(128, Number(options.bridgeMaxItemsPerPoll ?? 32)));
    this.bridgeMaxJobsPerEndpoint = Math.max(1, Math.min(16, Number(options.bridgeMaxJobsPerEndpoint ?? 4)));
  }

  private targetFor(endpoint: Pick<AvatarEndpointRecord, "nodeId">): NodeResult {
    let node: AvatarRelayNode | null = null;
    try { node = this.resolveNode(endpoint.nodeId); } catch { node = null; }
    if (!node) return { ok: false, code: "NODE_NOT_FOUND", message: "runtime node for avatar endpoint not found" };
    if (!isSafeRemoteWorkDir(node.workDir)) {
      return { ok: false, code: "AVATAR_UNAVAILABLE", message: "runtime node workDir is not a safe absolute Windows directory" };
    }
    return {
      ok: true,
      target: {
        nodeId: node.nodeId, host: node.host, sshUser: node.sshUser,
        port: Number(node.port), workDir: node.workDir,
      },
    };
  }

  /** Real worker-v2 preflight/probe (ACL + DSH + profile + persisted-session adoptability). */
  async probeEndpoint(
    endpoint: Pick<AvatarEndpointRecord, "nodeId"> | AvatarRelayNode,
    endpointIdForProbe: string,
    options?: AvatarTransportCallOptions,
  ): Promise<AvatarProbeSuccess | AvatarProbeFailure> {
    let target: AvatarTransportTarget;
    if ("workDir" in endpoint && "nodeId" in endpoint) {
      const node = endpoint as AvatarRelayNode;
      if (!isSafeRemoteWorkDir(node.workDir)) {
        return { ok: false, code: "AVATAR_UNAVAILABLE", message: "runtime node workDir is not safe", retryable: false };
      }
      target = { nodeId: node.nodeId, host: node.host, sshUser: node.sshUser, port: Number(node.port), workDir: node.workDir };
    } else {
      const resolved = this.targetFor(endpoint as Pick<AvatarEndpointRecord, "nodeId">);
      if (!resolved.ok) return { ...resolved, retryable: false };
      target = resolved.target;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(endpointIdForProbe)) {
      return { ok: false, code: "INVALID_ARGUMENT", message: "invalid probe endpoint id", retryable: false };
    }
    let res;
    try {
      res = await this.transport.call({
        target, op: "probe", payload: { endpointId: endpointIdForProbe },
        options: { timeoutMs: 90_000, ...(options ?? {}) },
      });
    } catch (err) {
      return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: clip(err instanceof Error ? err.message : err), retryable: true };
    }
    if (!res.ok) {
      return {
        ok: false, code: res.code, message: res.message,
        retryable: res.retryable === true,
      };
    }
    const pf = isObject(res.data) ? res.data : {};
    const topCode = typeof pf.code === "string" ? pf.code : "PREFLIGHT_FAILED";
    if (pf.ok !== true) {
      return {
        ok: false,
        code: topCode === "OK" ? "PREFLIGHT_FAILED" : topCode,
        message: clip(pf.message ?? "worker v2 preflight failed"),
        retryable: topCode === "PREFLIGHT_FAILED" ? true : false,
        preflight: pf,
      };
    }
    const acl = isObject(pf.acl) ? pf.acl : null;
    const allowedSids = acl && Array.isArray(acl.allowedSids) ? acl.allowedSids.map((x) => String(x).toUpperCase()) : [];
    const caps = Array.isArray(pf.capabilities) ? pf.capabilities.map((x) => String(x)) : [];
    const workerVersion = typeof pf.workerVersion === "string" ? pf.workerVersion : "";
    const assetSha = typeof pf.workerAssetSha256 === "string" ? pf.workerAssetSha256 : undefined;
    const checkRecord = isObject(pf.checks) ? pf.checks : null;
    if (pf.protocolVersion !== 2 || !/^2\.\d+\.\d+/.test(workerVersion)
      || !caps.includes("avatarJobs") || !caps.includes("persistentSession")
      || !caps.includes("mcpBridge") || !caps.includes("deferredOnly")
      || pf.mcpClientAvailable !== true || pf.bridgeTool !== true
      || pf.inlineBrokerEnabled === true
      || checkRecord?.acl !== true || checkRecord?.canary !== true || !acl || acl.ok !== true || acl.safe !== true || allowedSids.length === 0) {
      return { ok: false, code: "AVATAR_UNAVAILABLE", message: "worker probe did not satisfy v2 + persistentSession + deferredOnly MCP bridge + real canary + ACL safe capability matrix", retryable: false, preflight: pf };
    }
    if (this.expectedWorkerAssetSha256 && assetSha && assetSha !== this.expectedWorkerAssetSha256) {
      return { ok: false, code: "AVATAR_UNAVAILABLE", message: "worker asset hash mismatch", retryable: false, preflight: pf };
    }
    const bridgeAssetSha = typeof pf.bridgeAssetSha256 === "string" ? pf.bridgeAssetSha256 : undefined;
    if (this.expectedBridgeAssetSha256 && bridgeAssetSha !== this.expectedBridgeAssetSha256) {
      return { ok: false, code: "AVATAR_UNAVAILABLE", message: "thin bridge asset hash mismatch", retryable: false, preflight: pf };
    }
    const deferredOnly = pf.inlineBrokerEnabled !== true && pf.inlineBrokerUnsupported === true;
    const capabilities: AvatarProbeCapabilities = {
      workerVersion,
      protocolVersion: 2,
      capabilities: caps,
      aclSafe: true,
      allowedSids,
      ...(assetSha ? { workerAssetSha256: assetSha } : {}),
      mcpClientAvailable: pf.mcpClientAvailable === true,
      bridgeTool: pf.bridgeTool === true,
      bridgeHook: typeof pf.bridgeHook === "string" ? pf.bridgeHook : "deferred-only",
      deferredOnly,
      ...(typeof pf.mcpClientVersion === "string" ? { mcpClientVersion: pf.mcpClientVersion } : {}),
      ...(Number.isFinite(Number(pf.mcpToolCallTimeoutMs)) ? { mcpToolCallTimeoutMs: Number(pf.mcpToolCallTimeoutMs) } : {}),
      ...(bridgeAssetSha ? { bridgeAssetSha256: bridgeAssetSha } : {}),
      inlineBrokerEnabled: false,
      inlineBrokerUnsupported: true,
      sessionResume: "session-id",
      approvalPolicy: typeof pf.approvalPolicy === "string" ? pf.approvalPolicy : "never",
      permissionMode: typeof pf.permissionMode === "string" ? pf.permissionMode : "workspace-write",
      probedAt: typeof pf.checkedAt === "string" ? pf.checkedAt : new Date(this.now()).toISOString(),
      ...(typeof pf.dshVersion === "string" ? { dshVersion: pf.dshVersion } : {}),
      acl: { safe: true, allowedSids, rootCount: Array.isArray(acl.roots) ? acl.roots.length : 0 },
    };
    return { ok: true, capabilities, preflight: pf };
  }

  private recheckEnvelope(envelope: AvatarJobEnvelopeV1): string | null {
    if (!isObject(envelope)) return "envelope missing";
    if (envelope.protocolVersion !== 2 || envelope.kind !== "avatar_run") return "envelope protocol/kind invalid";
    if (typeof envelope.jobId !== "string" || typeof envelope.endpointId !== "string") return "envelope identity missing";
    if (typeof envelope.envelopeSha256 !== "string") return "envelopeSha256 missing";
    const { envelopeSha256: _drop, ...base } = envelope as unknown as Record<string, unknown>;
    let actual: string;
    try { actual = sha256Tag(canonicalJson(base)); } catch { return "envelope is not canonicalizable"; }
    if (actual !== envelope.envelopeSha256) return "envelopeSha256 mismatch";
    return null;
  }

  async deliverJob(input: {
    readonly job: AvatarJobRecord;
    readonly endpoint: AvatarEndpointRecord;
    readonly outbox: { readonly deliveryId: string; readonly state: string };
    readonly envelope: AvatarJobEnvelopeV1;
  }): Promise<AvatarRelayDeliveryResult> {
    const { job, endpoint, envelope } = input;
    if (envelope.jobId !== job.jobId || envelope.endpointId !== endpoint.endpointId || envelope.idempotencyKey !== job.idempotencyKey) {
      return { ok: false, errorCode: "ENVELOPE_INVALID", errorMessage: "envelope does not match job/endpoint/idempotency", retryable: false };
    }
    const envErr = this.recheckEnvelope(envelope);
    if (envErr) return { ok: false, errorCode: "ENVELOPE_INVALID", errorMessage: envErr, retryable: false };
    const t = this.targetFor(endpoint);
    if (!t.ok) return { ok: false, errorCode: t.code, errorMessage: t.message, retryable: false };
    const target = t.target;
    // Fail-closed gate on every delivery (no cached pass): the real worker preflight re-runs the
    // ACL probe against the exact allowlist and checks worker v2/profile/session adoption.
    const probe = await this.probeEndpoint(target, endpoint.endpointId);
    if (!probe.ok) {
      return {
        ok: false, errorCode: probe.code, errorMessage: probe.message,
        retryable: probe.retryable || probe.code === "TRANSPORT_UNAVAILABLE" || probe.code === "SSH_TIMEOUT" || probe.code === "SSH_NOT_FOUND",
      };
    }
    const manifest = envelope.inputManifest;
    if (!isObject(manifest) || !Array.isArray(manifest.files)) {
      return { ok: false, errorCode: "ENVELOPE_INVALID", errorMessage: "input manifest missing", retryable: false };
    }
    if (job.inputManifestSha256 && manifest.manifestSha256 !== job.inputManifestSha256) {
      return { ok: false, errorCode: "ENVELOPE_INVALID", errorMessage: "input manifest hash differs from job", retryable: false };
    }
    for (const f of manifest.files) {
      if (!isObject(f) || typeof f.path !== "string" || !isSafeAvatarRelPath(f.path) || typeof f.sha256 !== "string" || !Number.isFinite(f.bytes)) {
        return { ok: false, errorCode: "ENVELOPE_INVALID", errorMessage: "unsafe input manifest entry", retryable: false };
      }
      const local = join(this.avatarRoot, "inputs", endpoint.endpointId, job.jobId, "files", ...f.path.split("/"));
      let content: Buffer;
      try { content = readFileSync(local); } catch {
        return { ok: false, errorCode: "INPUT_STAGING_MISSING", errorMessage: `local staged input missing: ${f.path}`, retryable: false };
      }
      if (content.length !== f.bytes || sha256Tag(content) !== f.sha256) {
        return { ok: false, errorCode: "INPUT_HASH_MISMATCH", errorMessage: `local staged input hash mismatch: ${f.path}`, retryable: false };
      }
      const rel = avatarRemoteRel(endpoint.endpointId, "inbox", `${job.jobId}.inputs`, ...f.path.split("/"));
      let put;
      try {
        put = await this.transport.putFile({ target, relPath: rel, content, idempotentExisting: true });
      } catch (err) {
        return { ok: false, errorCode: "TRANSPORT_UNAVAILABLE", errorMessage: clip(err instanceof Error ? err.message : err), retryable: true };
      }
      if (!put.ok) return { ok: false, errorCode: put.code, errorMessage: put.message, retryable: put.retryable === true };
    }
    const envelopeRel = avatarRemoteRel(endpoint.endpointId, "inbox", `${job.jobId}.json`);
    const envelopeBytes = Buffer.from(JSON.stringify(envelope) + "\n", "utf8");
    let put;
    try {
      put = await this.transport.putFile({ target, relPath: envelopeRel, content: envelopeBytes, idempotentExisting: true });
    } catch (err) {
      return { ok: false, errorCode: "TRANSPORT_UNAVAILABLE", errorMessage: clip(err instanceof Error ? err.message : err), retryable: true };
    }
    if (!put.ok) {
      return { ok: false, errorCode: put.code, errorMessage: put.message, retryable: put.retryable === true };
    }
    return { ok: true };
  }

  async requestCancel(input: { readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord }): Promise<{
    readonly ok: boolean; readonly errorCode?: string; readonly errorMessage?: string;
  }> {
    const t = this.targetFor(input.endpoint);
    if (!t.ok) return { ok: false, errorCode: t.code, errorMessage: t.message };
    const marker = {
      protocolVersion: 2, jobId: input.job.jobId, requestedAt: new Date(this.now()).toISOString(), requestedBy: "relay",
    };
    const content = Buffer.from(JSON.stringify(marker) + "\n", "utf8");
    const relPath = avatarRemoteRel(input.endpoint.endpointId, "state", input.job.jobId, "cancel.json");
    let res;
    try {
      res = await this.transport.call({
        target: t.target, op: "write_file",
        payload: { relPath, contentBase64: content.toString("base64"), replace: true },
        options: { timeoutMs: 15_000 },
      });
    } catch (err) {
      return { ok: false, errorCode: "TRANSPORT_UNAVAILABLE", errorMessage: clip(err instanceof Error ? err.message : err) };
    }
    if (!res.ok) return { ok: false, errorCode: res.code, errorMessage: res.message };
    return { ok: true };
  }

  private async readRel(target: AvatarTransportTarget, relPath: string, maxBytes = 2 * 1024 * 1024): Promise<
    | { readonly ok: true; readonly parsed: Record<string, unknown>; readonly sha256: string }
    | { readonly ok: false; readonly code: string; readonly message: string; readonly retryable: boolean; readonly notFound?: boolean }
  > {
    let file;
    try {
      file = await this.transport.getFile({ target, relPath, maxBytes });
    } catch (err) {
      return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: clip(err instanceof Error ? err.message : err), retryable: true };
    }
    if (!file.ok) return { ...file, retryable: file.retryable === true, notFound: /NOT_FOUND|MISSING|ENOENT/i.test(file.code) };
    const parsed = parseJsonBuffer(file.content);
    if (!parsed) return { ok: false, code: "REMOTE_JSON_INVALID", message: `invalid JSON at ${relPath}`, retryable: false };
    return { ok: true, parsed, sha256: file.sha256 };
  }

  private validateOutboxShape(outbox: Record<string, unknown>, job: AvatarJobRecord, endpoint: AvatarEndpointRecord): string | null {
    if (outbox.protocolVersion !== 2) return "outbox protocolVersion != 2";
    if (outbox.jobId !== job.jobId || outbox.endpointId !== endpoint.endpointId) return "outbox identity mismatch";
    if (outbox.idempotencyKey !== job.idempotencyKey) return "outbox idempotencyKey mismatch";
    if (!Number.isInteger(outbox.fencingToken)) return "outbox fencingToken invalid";
    if (typeof outbox.status !== "string" || ![
      "completed", "failed", "cancelled", "interrupted", "needs_local", "indeterminate",
    ].includes(outbox.status)) return "outbox status invalid";
    if (outbox.status === "needs_local") {
      if (!Array.isArray(outbox.deferredRequestIds) || outbox.deferredRequestIds.length < 1 || outbox.deferredRequestIds.length > 1000
        || outbox.deferredRequestIds.some((x) => typeof x !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(x) || x.includes(".."))
        || new Set(outbox.deferredRequestIds).size !== outbox.deferredRequestIds.length) return "needs_local deferredRequestIds invalid";
      if (!Number.isInteger(outbox.expectedCount) || outbox.expectedCount !== outbox.deferredRequestIds.length) return "needs_local expectedCount invalid";
      if (typeof outbox.bridgeManifestHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(outbox.bridgeManifestHash)) return "needs_local bridgeManifestHash invalid";
      if (!isObject(outbox.bridgeManifest)) return "needs_local bridgeManifest missing";
    }
    if (!Array.isArray(outbox.artifacts)) return "outbox artifacts missing";
    if (outbox.artifacts.length > 256) return "outbox artifacts exceed hard cap";
    for (const a of outbox.artifacts) {
      if (!isObject(a) || typeof a.relPath !== "string" || !isSafeAvatarRelPath(a.relPath)
        || typeof a.sizeBytes !== "number" || !Number.isInteger(a.sizeBytes) || a.sizeBytes < 0
        || typeof a.sha256 !== "string" || !/^sha256:[0-9a-f]{64}$/.test(a.sha256)) {
        return `outbox artifact entry invalid: ${String(a?.relPath ?? "").slice(0, 80)}`;
      }
    }
    return null;
  }

  private timeoutFor(job: AvatarJobRecord): number {
    const task = isObject(job.contextBundle) && isObject(job.contextBundle.task) ? job.contextBundle.task : null;
    const d = task ? Number(task.deadlineMs) : Number.NaN;
    return Number.isFinite(d) && d > 0 ? d : 900_000;
  }

  /**
   * Poll one active job: read claim -> call AvatarService.claimJob -> read/validate outbox ->
   * verify & stage artifacts -> recordWorkerFinal / markJobIndeterminate. Never re-delivers or
   * reruns a claimed job. Idempotent across repeated polls and Relay restarts.
   */
  async pollJob(input: { readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord }): Promise<AvatarRelayPollResult> {
    const { job, endpoint } = input;
    const t = this.targetFor(endpoint);
    if (!t.ok) return { ok: false, code: t.code, message: t.message, retryable: false };
    const target = t.target;
    if (!["dispatched", "running"].includes(job.status)) return { ok: true, action: "waiting", status: job.status };
    // Claim receipt first (worker writes it before spawning DSH).
    let currentJob = job;
    let currentEndpoint = endpoint;
    const claimRel = avatarRemoteRel(endpoint.endpointId, "state", job.jobId, "claim.json");
    const claimRead = await this.readRel(target, claimRel, 256 * 1024);
    if (claimRead.ok) {
      const claim = claimRead.parsed;
      if (claim.jobId !== job.jobId || claim.endpointId !== endpoint.endpointId || claim.idempotencyKey !== job.idempotencyKey
        || !Number.isInteger(claim.fencingToken)) {
        return { ok: false, code: "REMOTE_CLAIM_INVALID", message: "claim receipt identity/token mismatch", retryable: false };
      }
      if (job.status === "dispatched") {
        const claimed = this.service.claimJob(job.jobId, {
          fencingToken: Number(claim.fencingToken),
          leaseOwner: clip(claim.workerId ?? `worker-pid-${claim.pid}`, 128),
          remoteExecutionId: `worker:${clip(claim.workerId ?? claim.pid, 80)}:${job.jobId}`.slice(0, 128),
        });
        if (!claimed.ok) {
          const code = claimed.code;
          if (code === "STALE_FENCING_TOKEN" || code === "REMOTE_SESSION_BUSY" || code === "INVALID_JOB_TRANSITION") {
            return { ok: false, action: "stale", code, message: claimed.message, retryable: false };
          }
          return { ok: false, code, message: claimed.message, retryable: true };
        }
        currentJob = claimed.data.job;
        currentEndpoint = claimed.data.endpoint;
      }
    } else if (!claimRead.notFound) {
      return { ok: false, code: claimRead.code, message: claimRead.message, retryable: claimRead.retryable };
    }
    const outboxRel = avatarRemoteRel(endpoint.endpointId, "outbox", `${job.jobId}.json`);
    const outboxRead = await this.readRel(target, outboxRel, 4 * 1024 * 1024);
    if (!outboxRead.ok) {
      if (!outboxRead.notFound) return { ok: false, code: outboxRead.code, message: outboxRead.message, retryable: outboxRead.retryable };
      // No result yet. Honor the job deadline + grace: lost/never-started work becomes
      // indeterminate; already-claimed jobs are never replayed or re-delivered.
      if (currentJob.status === "running") {
        const started = Date.parse(currentJob.startedAt ?? currentJob.updatedAt);
        if (Number.isFinite(started) && this.now() - started > this.timeoutFor(currentJob) + this.resultGraceMs) {
          const cancel = await this.requestCancel({ job: currentJob, endpoint: currentEndpoint });
          void cancel;
          const ind = this.service.markJobIndeterminate(job.jobId, {
            reason: "RESULT_TIMEOUT_OR_LOST",
            ...(currentJob.fencingToken !== null ? { fencingToken: currentJob.fencingToken } : {}),
          });
          if (!ind.ok) return { ok: false, code: ind.code, message: ind.message, retryable: true };
          return { ok: true, action: "indeterminate", status: ind.data.job.status, code: "RESULT_TIMEOUT_OR_LOST" };
        }
      }
      return { ok: true, action: claimRead.ok ? "claimed" : "waiting", status: currentJob.status };
    }
    const outbox = outboxRead.parsed;
    const shapeErr = this.validateOutboxShape(outbox, currentJob, currentEndpoint);
    if (shapeErr) {
      const ind = this.service.markJobIndeterminate(job.jobId, {
        reason: `REMOTE_OUTBOX_INVALID: ${shapeErr}`,
        ...(currentJob.fencingToken !== null ? { fencingToken: currentJob.fencingToken } : {}),
      });
      return {
        ok: ind.ok, action: "indeterminate",
        ...(ind.ok ? { status: ind.data.job.status } : {}),
        code: "REMOTE_OUTBOX_INVALID", message: shapeErr, retryable: false,
      };
    }
    const outboxToken = Number(outbox.fencingToken);
    // Stale worker receipts are never allowed to mutate state or stage files.
    if (outboxToken !== currentEndpoint.fencingToken
      || (currentJob.fencingToken !== null && outboxToken !== currentJob.fencingToken)) {
      // B1 compatibility: a recovery-only indeterminate receipt (old worker / crash recovery) may
      // legitimately carry the higher generation that the restarted worker acquired. It can only
      // converge the job to safe terminal indeterminate, never complete/stage/rerun it.
      const recoveryCode = typeof outbox.errorCode === "string" ? outbox.errorCode : "";
      const isRecoveryOnly = outbox.status === "indeterminate"
        && Number.isInteger(outboxToken) && outboxToken >= currentEndpoint.fencingToken
        && (recoveryCode === "ALREADY_CLAIMED_NO_RESULT" || recoveryCode === "CLAIMED_NO_RESULT_ON_WORKER_RESTART");
      if (isRecoveryOnly) {
        const reason = clip(typeof outbox.errorDetail === "string" && outbox.errorDetail ? outbox.errorDetail : recoveryCode);
        const ind = this.service.markJobIndeterminate(job.jobId, { reason });
        if (!ind.ok) {
          if (ind.code === "JOB_ALREADY_TERMINAL") return { ok: true, action: "finalized", status: ind.message };
          return { ok: false, code: ind.code, message: ind.message, retryable: true };
        }
        return { ok: true, action: "indeterminate", status: ind.data.job.status, code: ind.data.job.errorCode };
      }
      const started = Date.parse(currentJob.startedAt ?? currentJob.updatedAt);
      if (currentJob.status === "running" && Number.isFinite(started)
        && this.now() - started > this.timeoutFor(currentJob) + this.resultGraceMs) {
        const ind = this.service.markJobIndeterminate(job.jobId, {
          reason: "STALE_FENCING_OUTBOX_RECONCILE_TIMEOUT",
          ...(currentJob.fencingToken !== null ? { fencingToken: currentJob.fencingToken } : {}),
        });
        if (ind.ok) return { ok: true, action: "indeterminate", status: ind.data.job.status, code: ind.data.job.errorCode };
      }
      return { ok: false, action: "stale", code: "STALE_FENCING_TOKEN", message: "outbox token is not current endpoint/job generation", retryable: false };
    }
    if (outbox.status === "indeterminate") {
      const reason = clip(typeof outbox.errorDetail === "string" && outbox.errorDetail ? outbox.errorDetail : (outbox.errorCode ?? "WORKER_INDETERMINATE"));
      const ind = this.service.markJobIndeterminate(job.jobId, { reason, fencingToken: outboxToken });
      if (!ind.ok) {
        if (ind.code === "JOB_ALREADY_TERMINAL") return { ok: true, action: "finalized", status: ind.message };
        return { ok: false, code: ind.code, message: ind.message, retryable: true };
      }
      return { ok: true, action: "indeterminate", status: ind.data.job.status, code: ind.data.job.errorCode };
    }
    const finalStatus = outbox.status as "completed" | "failed" | "cancelled" | "interrupted" | "needs_local";
    const artifacts = outbox.artifacts as Array<Record<string, unknown>>;
    const stagedForResult: { relPath: string; sha256: string; bytes: number; state: string; mime: string }[] = [];
    let integrityError: { code: string; detail: string } | null = null;
    for (const a of artifacts) {
      const relPath = String(a.relPath);
      const expectedSha = String(a.sha256);
      const expectedBytes = Number(a.sizeBytes);
      const existing: AvatarArtifactRecord | null = this.service.getStagedArtifactForRuntime(job.jobId, relPath);
      if (existing) {
        if (existing.sha256 !== expectedSha || existing.bytes !== expectedBytes) {
          integrityError = { code: "ARTIFACT_ALREADY_EXISTS_CONFLICT", detail: `existing staged artifact differs: ${relPath}` };
          break;
        }
        stagedForResult.push({ relPath: existing.relPath, sha256: existing.sha256, bytes: existing.bytes, state: existing.state, mime: existing.mime });
        continue;
      }
      const relSegments = relPath.split("/");
      const remoteArtifactRel = avatarRemoteRel(endpoint.endpointId, "state", job.jobId, "artifacts", ...relSegments);
      let file;
      try {
        file = await this.transport.getFile({ target, relPath: remoteArtifactRel, maxBytes: expectedBytes + 1024 });
      } catch (err) {
        return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: clip(err instanceof Error ? err.message : err), retryable: true };
      }
      if (!file.ok) {
        if (file.retryable === true || /TIMEOUT|SSH_|TRANSPORT/i.test(file.code)) {
          return { ok: false, code: file.code, message: file.message, retryable: true };
        }
        integrityError = { code: "ARTIFACT_MISSING", detail: `remote artifact missing: ${relPath}` };
        break;
      }
      if (file.content.length !== expectedBytes || sha256Tag(file.content) !== expectedSha) {
        integrityError = { code: "ARTIFACT_HASH_MISMATCH", detail: `remote artifact hash/size mismatch: ${relPath}` };
        break;
      }
      const staged = this.service.stageArtifact(job.jobId, {
        relPath,
        content: file.content,
        expectedSha256: expectedSha,
        expectedBytes,
        mime: typeof a.mime === "string" ? a.mime : "application/octet-stream",
        source: "remote_change",
      });
      if (!staged.ok) {
        if (staged.code === "ARTIFACT_ALREADY_EXISTS") {
          const again = this.service.getStagedArtifactForRuntime(job.jobId, relPath);
          if (again && again.sha256 === expectedSha && again.bytes === expectedBytes) {
            stagedForResult.push({ relPath: again.relPath, sha256: again.sha256, bytes: again.bytes, state: again.state, mime: again.mime });
            continue;
          }
        }
        integrityError = { code: staged.code, detail: clip(staged.message) };
        break;
      }
      stagedForResult.push({
        relPath: staged.data.artifact.relPath, sha256: staged.data.artifact.sha256,
        bytes: staged.data.artifact.bytes, state: staged.data.artifact.state, mime: staged.data.artifact.mime,
      });
    }
    const observedOutboxSession = typeof outbox.remoteSessionId === "string" && outbox.remoteSessionId.trim() ? outbox.remoteSessionId.trim().slice(0, 128) : null;
    const remoteSessionId = finalStatus === "completed" || finalStatus === "needs_local" ? observedOutboxSession : null;
    if (integrityError) {
      const res = this.service.recordWorkerFinal(job.jobId, {
        fencingToken: outboxToken,
        status: "failed",
        resultPreview: "",
        resultJson: { error: integrityError.code, detail: integrityError.detail, outboxSha256: outboxRead.sha256, remoteSessionId },
        errorCode: integrityError.code,
        errorDetail: integrityError.detail,
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
      if (!res.ok) return { ok: false, code: res.code, message: res.message, retryable: res.code !== "JOB_ALREADY_TERMINAL" };
      return { ok: true, action: "finalized", status: "failed", code: integrityError.code };
    }
    const resultPreview = typeof outbox.finalText === "string" ? outbox.finalText : "";
    const errorCode = typeof outbox.errorCode === "string" ? outbox.errorCode : "";
    const errorDetail = typeof outbox.errorDetail === "string" ? outbox.errorDetail : "";
    const dsh = isObject(outbox.dsh) ? outbox.dsh : {};
    const resultJson: Record<string, unknown> = {
      remoteSessionId,
      exitCode: outbox.exitCode ?? null,
      durationMs: outbox.durationMs ?? null,
      finalizedAt: outbox.finalizedAt ?? null,
      outboxSha256: outboxRead.sha256,
      artifactCount: stagedForResult.length,
      artifacts: stagedForResult.map((a) => ({ relPath: a.relPath, sha256: a.sha256, bytes: a.bytes })),
      skippedArtifactCount: Array.isArray(outbox.skippedArtifacts) ? outbox.skippedArtifacts.length : 0,
      ...(isObject(outbox.workspaceAclRepair) ? { workspaceAclRepair: outbox.workspaceAclRepair } : {}),
      dsh: {
        exitCode: dsh.exitCode ?? outbox.exitCode ?? null,
        finalKind: dsh.finalKind ?? null,
        sessionIdConsistent: dsh.sessionIdConsistent === true,
        toolCallCount: Array.isArray(dsh.toolCalls) ? dsh.toolCalls.length : 0,
        timedOut: dsh.timedOut === true,
        cancelled: dsh.cancelled === true,
        killConfirmed: dsh.killConfirmed === true,
      },
    };
    const resultRef = stagedForResult.length > 0 ? `avatar-artifact:${job.jobId}:${stagedForResult[0]!.relPath}` : null;
    const res = this.service.recordWorkerFinal(job.jobId, {
      fencingToken: outboxToken,
      status: finalStatus,
      resultPreview,
      ...(resultRef ? { resultRef } : {}),
      resultJson,
      ...(errorCode ? { errorCode } : {}),
      ...(errorDetail ? { errorDetail } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
      ...(finalStatus === "needs_local" ? {
        deferredRequestIds: outbox.deferredRequestIds as readonly string[],
        expectedCount: Number(outbox.expectedCount),
        manifestHash: String(outbox.bridgeManifestHash),
        bridgeManifest: outbox.bridgeManifest,
      } : {}),
    });
    if (!res.ok) {
      if (res.code === "JOB_ALREADY_TERMINAL") return { ok: true, action: "finalized", status: res.message };
      return { ok: false, code: res.code, message: res.message, retryable: true };
    }
    return {
      ok: true,
      action: res.data.job.status === "finalizing" ? "finalizing" : "finalized",
      status: res.data.job.status, code: errorCode || undefined,
    };
  }

  // ── Phase1B bridge lane ──────────────────────────────────────────────────────────────────

  private async withAbort<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = Object.assign(new Error("BRIDGE_OP_TIMEOUT"), { code: "BRIDGE_OP_TIMEOUT" });
        controller.abort(error);
        reject(error);
      }, this.bridgeOpTimeoutMs);
      (timer as { unref?: () => void }).unref?.();
    });
    try {
      return await Promise.race([fn(controller.signal), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Owner-governed provisioning of the pinned public key trust store in remote config.json. */
  async provisionAnswerTrust(endpoint: AvatarEndpointRecord, trust: { readonly keys: readonly Record<string, unknown>[] }): Promise<
    { readonly ok: true; readonly keyCount: number } | { readonly ok: false; readonly code: string; readonly message: string }
  > {
    const t = this.targetFor(endpoint);
    if (!t.ok) return { ok: false, code: t.code, message: t.message };
    try {
      const res = await this.transport.call({
        target: t.target, op: "provision_key", payload: { trust },
        options: { timeoutMs: Math.max(15_000, this.bridgeOpTimeoutMs) },
      });
      if (!res.ok) return { ok: false, code: res.code, message: res.message };
      return { ok: true, keyCount: Number(res.data.keyCount ?? trust.keys.length) };
    } catch (err) {
      return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: clip(err instanceof Error ? err.message : err) };
    }
  }

  private async readBridgeJsonFile(target: AvatarTransportTarget, relPath: string, maxBytes: number, signal: AbortSignal): Promise<
    { readonly ok: true; readonly parsed: Record<string, unknown>; readonly sha256: string }
    | { readonly ok: false; readonly code: string; readonly message: string; readonly notFound?: boolean; readonly retryable?: boolean }
  > {
    let file;
    try { file = await this.transport.getFile({ target, relPath, maxBytes, options: { timeoutMs: this.bridgeOpTimeoutMs, signal } }); } catch (err) {
      return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: clip(err instanceof Error ? err.message : err), retryable: true };
    }
    if (!file.ok) return { ...file, notFound: /NOT_FOUND|MISSING|ENOENT/i.test(file.code), retryable: file.retryable === true };
    const parsed = parseJsonBuffer(file.content);
    if (!parsed) return { ok: false, code: "REMOTE_JSON_INVALID", message: `invalid JSON at ${relPath}`, retryable: false };
    return { ok: true, parsed, sha256: file.sha256 };
  }

  private async writeAckForRequest(target: AvatarTransportTarget, endpointId: string, req: {
    readonly bridgeRequestId: string; readonly jobId: string;
    readonly ackJson: Record<string, unknown> | null; readonly ackSha256: string | null; readonly ackWrittenAt: string | null;
  }, signal: AbortSignal): Promise<{ readonly ok: boolean; readonly acked: boolean; readonly error?: string }> {
    if (req.ackWrittenAt) return { ok: true, acked: false };
    if (!req.ackJson) return { ok: false, acked: false, error: "ACK_MISSING" };
    const content = Buffer.from(JSON.stringify(req.ackJson, null, 2) + "\n", "utf8");
    const relPath = avatarRemoteRel(endpointId, "state", req.jobId, "bridge", `${req.bridgeRequestId}.ack.json`);
    try {
      const put = await this.transport.putFile({ target, relPath, content, idempotentExisting: true, options: { timeoutMs: this.bridgeOpTimeoutMs, signal } });
      if (!put.ok) {
        this.service.recordBridgeAckFailure(req.bridgeRequestId, put.code || put.message);
        return { ok: false, acked: false, error: put.code || put.message };
      }
      const sha = req.ackSha256 || sha256Tag(canonicalJson(req.ackJson));
      const marked = this.service.markBridgeAckWritten(req.bridgeRequestId, sha);
      if (!marked.ok) return { ok: false, acked: false, error: marked.code };
      return { ok: true, acked: true };
    } catch (err) {
      this.service.recordBridgeAckFailure(req.bridgeRequestId, clip(err instanceof Error ? err.message : err));
      return { ok: false, acked: false, error: clip(err instanceof Error ? err.message : err) };
    }
  }

  private async pollBridgeEndpoint(item: {
    readonly endpoint: AvatarEndpointRecord;
    readonly finalizingJobIds: readonly string[];
    readonly activeJobIds: readonly string[];
    readonly pendingAckRequestIds: readonly string[];
  }): Promise<{ readonly ok: boolean; readonly ingested: number; readonly acked: number; readonly errors: number; readonly error?: string }> {
    const t = this.targetFor(item.endpoint);
    if (!t.ok) return { ok: false, ingested: 0, acked: 0, errors: 1, error: `${t.code}: ${t.message}` };
    const target = t.target;
    let ingested = 0; let acked = 0; let errors = 0; let lastError = "";
    const processedRequestIds = new Set<string>();
    const jobIds = [...item.finalizingJobIds, ...item.activeJobIds].slice(0, this.bridgeMaxJobsPerEndpoint);
    for (const jobId of jobIds) {
      const job = this.service.getJobForRuntime(jobId);
      if (!job) continue;
      const relDir = avatarRemoteRel(item.endpoint.endpointId, "state", jobId, "bridge");
      let names: string[] = [];
      let listFailed = false;
      try {
        const listed = await this.withAbort((signal) => this.transport.call({
          target, op: "list_dir", payload: { relPath: relDir, limit: this.bridgeMaxItemsPerPoll + 1 },
          options: { timeoutMs: this.bridgeOpTimeoutMs, signal },
        }));
        if (listed.ok) {
          const entries = Array.isArray(listed.data.entries) ? listed.data.entries : [];
          names = entries
            .filter((e): e is Record<string, unknown> => isObject(e) && e.type === "file" && typeof e.name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.req\.json$/.test(e.name))
            .map((e) => String(e.name)).sort().slice(0, this.bridgeMaxItemsPerPoll);
        } else if (listed.code === "REMOTE_FILE_NOT_FOUND") {
          names = [];
        } else if (listed.code === "UNSUPPORTED" && Array.isArray(job.deferredRequestIds)) {
          names = job.deferredRequestIds.slice(0, this.bridgeMaxItemsPerPoll).map((id) => `${id}.req.json`);
        } else { listFailed = true; lastError = `${listed.code}: ${listed.message}`; }
      } catch (err) {
        listFailed = true; lastError = clip(err instanceof Error ? err.message : err);
      }
      if (listFailed) {
        // A timeout/transport error on any job's bridge directory is an endpoint failure and
        // participates in persisted exponential backoff; missing directory is not a failure.
        errors += 1;
        continue;
      }
      for (const name of names) {
        const requestId = name.slice(0, -".req.json".length);
        if (processedRequestIds.has(requestId)) continue;
        processedRequestIds.add(requestId);
        const reqRel = `${relDir}/${name}`;
        const maxBytes = 64 * 1024;
        let read;
        try {
          read = await this.withAbort((signal) => this.readBridgeJsonFile(target, reqRel, maxBytes, signal));
        } catch (err) {
          errors += 1; lastError = clip(err instanceof Error ? err.message : err); continue;
        }
        if (!read.ok) { if (!read.notFound) { errors += 1; lastError = `${read.code}: ${read.message}`; } continue; }
        let ing;
        try {
          ing = this.service.ingestBridgeRequest(item.endpoint.endpointId, read.parsed, { requestId });
        } catch (err) {
          errors += 1; lastError = clip(err instanceof Error ? err.message : err); continue;
        }
        if (!ing.ok) {
          errors += 1; lastError = `${ing.code}: ${ing.message}`;
          continue;
        }
        if (ing.data.created) ingested += 1;
        const ackRes = await this.withAbort((signal) => this.writeAckForRequest(target, item.endpoint.endpointId, ing.data.request, signal));
        if (ackRes.acked) acked += 1;
        if (!ackRes.ok && ackRes.error) { errors += 1; lastError = ackRes.error; }
        void ing.data.ack;
      }
    }
    for (const requestId of item.pendingAckRequestIds.slice(0, this.bridgeMaxItemsPerPoll)) {
      if (processedRequestIds.has(requestId)) continue;
      const req = this.service.getBridgeRequestForRuntime(requestId);
      if (!req || req.ackWrittenAt) continue;
      try {
        const ackRes = await this.withAbort((signal) => this.writeAckForRequest(target, item.endpoint.endpointId, req, signal));
        if (ackRes.acked) acked += 1;
        if (!ackRes.ok && ackRes.error) { errors += 1; lastError = ackRes.error; }
      } catch (err) { errors += 1; lastError = clip(err instanceof Error ? err.message : err); }
    }
    return { ok: errors === 0, ingested, acked, errors, ...(lastError ? { error: lastError } : {}) };
  }

  /**
   * Weighted fair bridge lane tick: finalizing (deadline) endpoints >> ordinary active endpoints
   * > ACK-only cleanup. Each eligible endpoint gets one independent bounded slot per tick; slow or
   * failing endpoints arm persisted exponential backoff and never block the others.
   */
  async pollBridgeOnce(): Promise<AvatarRelayBridgeLaneResult> {
    if (!this.service.enabled) return { ok: true, endpointsPolled: 0, ingested: 0, acked: 0, errors: 0, skippedBackoff: 0 };
    this.service.applyBridgeLifecycle();
    const nowMs = this.now();
    const plan = this.service.listBridgeLaneWork();
    const weighted = plan.items.map((item) => ({
      item,
      priority: item.finalizingJobIds.length > 0 ? 3 : ((item.activeJobIds.length > 0 || item.pendingAckRequestIds.length > 0) ? 2 : 1),
    })).sort((a, b) => b.priority - a.priority || a.item.endpoint.endpointId.localeCompare(b.item.endpoint.endpointId));
    const eligible = [];
    let skippedBackoff = 0;
    for (const entry of weighted) {
      const persisted = this.service.getBridgeLaneStateForRuntime(entry.item.endpoint.endpointId);
      if (persisted?.nextEligibleAt && Date.parse(persisted.nextEligibleAt) > nowMs) { skippedBackoff += 1; continue; }
      eligible.push(entry);
    }
    let endpointsPolled = 0; let ingested = 0; let acked = 0; let errors = 0;
    const results = await Promise.all(eligible.map(async (entry) => {
      const outcome = await this.pollBridgeEndpoint(entry.item);
      const updated = this.service.recordBridgeLaneOutcome(entry.item.endpoint.endpointId, {
        ok: outcome.ok, error: outcome.error, ingested: outcome.ingested, acked: outcome.acked, nowMs: this.now(),
      });
      void updated;
      return outcome;
    }));
    for (const r of results) { endpointsPolled += 1; ingested += r.ingested; acked += r.acked; errors += r.errors; }
    this.service.applyBridgeLifecycle();
    return { ok: errors === 0, endpointsPolled, ingested, acked, errors, skippedBackoff };
  }
}

export function buildAvatarTargetFromNode(node: AvatarRelayNode): AvatarResult<AvatarTransportTarget> {
  if (!isSafeRemoteWorkDir(node.workDir)) return avatarErr("AVATAR_UNAVAILABLE", "runtime node workDir unsafe");
  return avatarOk({ nodeId: node.nodeId, host: node.host, sshUser: node.sshUser, port: Number(node.port), workDir: node.workDir });
}
