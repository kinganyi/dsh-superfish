/**
 * Layer 4 Host Channel Notifier (`src/host/channel-notifier.ts`).
 *
 * Replaces `dsh-hive` `de_notify` + `de_channel_send` with a single unified,
 * registry-based outbound notification engine:
 *  - Every notification enters `sf_attention` FIRST (24h dedup + dismissal-driven downgrade).
 *  - Every external channel send MUST pass the 6-layer `channel.send` policy engine
 *    and Layer 5 Human Approval Gate, recording immutable `sf_audit` rows with 4-slot attribution.
 *  - Channel webhook credentials are read ONLY from environment variables or `~/.dsh/.credentials.yaml`
 *    pointers — NEVER hardcoded, stored in SQLite, or written into logs/errors.
 *  - Supports `notify` (structured card text) and `direct` (concise plain text) styles,
 *    `dryRun` preview, injectable `fetchImpl` for offline tests, and `registerAdapter(...)`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SuperfishEngine } from "../domain/engine.ts";
import type { ActorKind, AttributionEnvelope } from "../domain/executors-policy.ts";
import { resolveDshHomeDir } from "./host-ctx.ts";
import { nowIso } from "../domain/ids.ts";
import { canonicalJson } from "../domain/events-hashchain.ts";
import { sha256Hex } from "../domain/hashing.ts";
import { computeOutboundActionDigest, OUTBOUND_APPROVAL_TTL_MS } from "../storage/m5-executors-policy-store.ts";
import type {
  AttentionDeliveryMode,
  AttentionKind,
  AttentionStatus,
} from "../domain/storage-port.ts";

export type NotificationStyle = "notify" | "direct";

export interface ChannelSendRequest {
  readonly channel: string;
  readonly style: NotificationStyle;
  readonly title: string;
  readonly content: string;
  readonly formattedBody: string;
  readonly topicKey: string;
  readonly kind: AttentionKind;
  readonly actorId: string;
  readonly projectId: string | null;
  readonly attentionId: string;
  readonly dryRun: boolean;
}

export interface ChannelSendResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly externalMessageId?: string | null;
  readonly dryRun?: boolean;
  readonly detail?: Record<string, unknown>;
}

export interface ChannelAdapter {
  readonly id: string;
  readonly label: string;
  readonly isExternal: boolean;
  send(req: ChannelSendRequest): Promise<ChannelSendResult>;
}

export interface ChannelDispatchRequest {
  readonly channel: string;
  /** Logical recipient bound into the outbound action digest (default `channel:<channel>`). */
  readonly target?: string | null;
  /** Scheduled delivery window bound into the outbound action digest (default `immediate`). */
  readonly scheduledWindow?: string;
  /** Pre-computed attachments digest bound into the outbound action digest (default sha256("[]")). */
  readonly attachmentsDigest?: string;
  readonly style?: NotificationStyle;
  readonly title: string;
  readonly content: string;
  readonly topicKey?: string;
  readonly projectKey?: string | null;
  readonly projectId?: string | null;
  readonly kind?: AttentionKind;
  readonly priority?: number;
  readonly dedupKey?: string;
  readonly actorKind: ActorKind;
  readonly actorId: string;
  readonly humanApprovalId?: string | null;
  readonly humanConfirmed?: boolean;
  /** Explicit host-verified owner flag from transport peer (false blocks human privilege). */
  readonly verifiedHumanOwner?: boolean;
  readonly dryRun?: boolean;
  readonly attribution?: Partial<AttributionEnvelope>;
}

export interface ChannelDispatchResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly channel: string;
  readonly style: NotificationStyle;
  readonly delivered: boolean;
  readonly attentionId?: string;
  readonly attentionStatus?: AttentionStatus;
  readonly deliveryMode?: AttentionDeliveryMode;
  readonly downgradeLevel?: number;
  readonly deduplicated?: boolean;
  readonly approvalId?: string;
  readonly policyLayer?: string;
  readonly externalMessageId?: string | null;
  readonly dryRun?: boolean;
  readonly detail?: Record<string, unknown>;
}

export type ChannelNotifierEngineLike = Pick<
  SuperfishEngine,
  | "enqueueAttentionNotification"
  | "listAttentionItems"
  | "evaluatePolicy"
  | "requestOutboundApproval"
  | "getProjectDetail"
> &
  Partial<Pick<SuperfishEngine, "verifyOutboundApproval" | "markAttentionDelivered">>;

export type FetchLike = (
  input: string | URL,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}>;

export interface ChannelNotifierOptions {
  readonly engine: ChannelNotifierEngineLike;
  readonly fetchImpl?: FetchLike;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly credentialsPath?: string;
  readonly timeoutMs?: number;
  /** P0-07: injectable one-time outbound approval consumer (default: resolved from the engine). */
  readonly outboundApprovalConsumer?: OutboundApprovalConsumer;
}

export type OutboundApprovalConsumer = (input: {
  readonly approvalId: string;
  readonly actionDigest: string;
  readonly consumerRef: string;
  /** Optional executor subject binding passed through to consumeOutboundApprovalTx. */
  readonly executorId?: string;
  readonly nowIso?: string;
}) => unknown;

/** sha256 of the canonical empty attachment list — deterministic default attachmentsDigest. */
export const EMPTY_ATTACHMENTS_DIGEST = sha256Hex(canonicalJson([]));

/** P0-07: canonical content digest component of a channel dispatch action digest. */
export function computeChannelDispatchContentSha256(input: {
  readonly style: NotificationStyle;
  readonly title: string;
  readonly content: string;
}): string {
  return sha256Hex(canonicalJson({
    style: input.style,
    title: String(input.title ?? "").trim(),
    content: String(input.content ?? "").trim(),
  }));
}

/** P0-07: the exact canonical action digest for one ChannelNotifier.dispatch attempt. */
export function computeChannelDispatchActionDigest(input: {
  readonly channel: string;
  readonly target?: string | null;
  readonly style: NotificationStyle;
  readonly title: string;
  readonly content: string;
  readonly attachmentsDigest?: string;
  readonly scheduledWindow?: string;
}): string {
  const channel = String(input.channel ?? "").trim().toLowerCase();
  return computeOutboundActionDigest({
    channel,
    target: String(input.target ?? `channel:${channel}`).trim(),
    contentSha256: computeChannelDispatchContentSha256(input),
    attachmentsDigest: input.attachmentsDigest ?? EMPTY_ATTACHMENTS_DIGEST,
    scheduledWindow: String(input.scheduledWindow ?? "immediate").trim(),
  });
}

const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const VALID_HTTPS_URL_RE = /^https:\/\/[^\s]+$/i;

export const VALID_ATTENTION_KINDS: ReadonlySet<string> = new Set([
  "stuck",
  "ready",
  "done",
  "review",
  "approval",
  "alert",
  "digest",
]);

function resolveCredentialsYamlPath(explicit?: string): string {
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return resolve(explicit.trim());
  }
  return join(resolveDshHomeDir(), ".credentials.yaml");
}

/**
 * Reads a scalar string value from `~/.dsh/.credentials.yaml` without leaking file contents.
 * Supports simple top-level `key: value` or `key: "value"` lines.
 */
function readCredentialPointerFromYaml(yamlPath: string, keyNames: readonly string[]): string | null {
  if (!existsSync(yamlPath)) return null;
  try {
    const raw = readFileSync(yamlPath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      for (const key of keyNames) {
        if (!trimmed.startsWith(`${key}:`)) continue;
        let val = trimmed.slice(key.length + 1).trim();
        if (
          (val.startsWith("\"") && val.endsWith("\""))
          || (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1).trim();
        }
        if (val.length > 0) return val;
      }
    }
  } catch {
    /* never surface raw credential file errors */
  }
  return null;
}

function resolveWebhookUrl(params: {
  readonly envVarName: string;
  readonly yamlKeys: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly credentialsPath?: string;
}): string | null {
  const fromEnv = params.env[params.envVarName];
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  const yamlPath = resolveCredentialsYamlPath(params.credentialsPath);
  return readCredentialPointerFromYaml(yamlPath, params.yamlKeys);
}

export function formatNotificationBody(params: {
  readonly style: NotificationStyle;
  readonly title: string;
  readonly content: string;
  readonly actorId: string;
  readonly ts?: string;
}): string {
  const cleanTitle = params.title.trim();
  const cleanContent = params.content.trim();
  if (params.style === "direct") {
    if (!cleanTitle || cleanTitle === cleanContent) {
      return cleanContent;
    }
    return `${cleanTitle}\n\n${cleanContent}`;
  }
  const firstLine = cleanContent.split(/\r?\n/)[0] ?? "";
  const summary = firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine;
  const ts = params.ts ?? nowIso();
  return [
    `主题：${cleanTitle || "SuperFish 通知"}`,
    `摘要：${summary || cleanTitle || "（无摘要）"}`,
    `来源：${params.actorId}`,
    `时间：${ts}`,
    "",
    cleanContent,
  ].join("\n");
}

function createWebhookAdapter(config: {
  readonly id: string;
  readonly label: string;
  readonly envVarName: string;
  readonly yamlKeys: readonly string[];
  readonly buildPayload: (req: ChannelSendRequest) => Record<string, unknown>;
  readonly getEnv: () => Readonly<Record<string, string | undefined>>;
  readonly getCredentialsPath: () => string | undefined;
  readonly getFetch: () => FetchLike;
  readonly timeoutMs: number;
}): ChannelAdapter {
  return {
    id: config.id,
    label: config.label,
    isExternal: true,
    async send(req: ChannelSendRequest): Promise<ChannelSendResult> {
      const webhookUrl = resolveWebhookUrl({
        envVarName: config.envVarName,
        yamlKeys: config.yamlKeys,
        env: config.getEnv(),
        credentialsPath: config.getCredentialsPath(),
      });

      if (req.dryRun) {
        return {
          ok: true,
          code: "DRY_RUN_OK",
          message: `${config.label} 预演通过`,
          dryRun: true,
          detail: {
            channel: config.id,
            credentialConfigured: Boolean(webhookUrl && VALID_HTTPS_URL_RE.test(webhookUrl)),
            credentialEnv: config.envVarName,
            bodyChars: req.formattedBody.length,
          },
        };
      }

      if (!webhookUrl) {
        return {
          ok: false,
          code: "CHANNEL_NOT_CONFIGURED",
          message: `未配置 ${config.label} 外发凭证（请设置环境变量 ${config.envVarName}）`,
        };
      }

      if (!VALID_HTTPS_URL_RE.test(webhookUrl)) {
        return {
          ok: false,
          code: "INVALID_CHANNEL_ENDPOINT",
          message: `${config.label} 外发地址必须是合法的 HTTPS 地址`,
        };
      }

      const fetchImpl = config.getFetch();
      const ctrl = new AbortController();
      const timer = setTimeout(() => {
        try {
          ctrl.abort(new Error(`${config.id} webhook timed out after ${config.timeoutMs}ms`));
        } catch {
          /* ignore */
        }
      }, config.timeoutMs);
      (timer as { unref?: () => void }).unref?.();

      try {
        const resp = await fetchImpl(webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify(config.buildPayload(req)),
          signal: ctrl.signal,
        });
        const respText = await resp.text().catch(() => "");
        if (!resp.ok) {
          return {
            ok: false,
            code: "CHANNEL_HTTP_ERROR",
            message: `${config.label} 外发失败（HTTP ${resp.status}）`,
            detail: { status: resp.status, excerpt: respText.slice(0, 160) },
          };
        }
        let externalMessageId: string | null = null;
        try {
          const parsed = JSON.parse(respText) as Record<string, unknown>;
          if (typeof parsed.message_id === "string") externalMessageId = parsed.message_id;
          else if (typeof parsed.msgid === "string") externalMessageId = parsed.msgid;
        } catch {
          /* non-JSON response still acceptable when HTTP 2xx */
        }
        return {
          ok: true,
          code: "DELIVERED",
          message: `${config.label} 已发送`,
          externalMessageId,
          dryRun: false,
        };
      } catch {
        // Never leak the webhook URL or a raw network error to the caller.
        return {
          ok: false,
          code: "CHANNEL_SEND_FAILED",
          message: `${config.label} 外发失败，请检查网络或凭证`,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export class ChannelNotifier {
  private readonly engine: ChannelNotifierEngineLike;
  private readonly fetchImpl: FetchLike;
  private readonly envOverride: Readonly<Record<string, string | undefined>> | undefined;
  private readonly credentialsPath: string | undefined;
  private readonly timeoutMs: number;
  private readonly outboundApprovalConsumer: OutboundApprovalConsumer | null;
  private readonly adapters = new Map<string, ChannelAdapter>();

  constructor(options: ChannelNotifierOptions) {
    this.engine = options.engine;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.envOverride = options.env;
    this.credentialsPath = options.credentialsPath;
    this.timeoutMs =
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.min(options.timeoutMs, 60_000)
        : DEFAULT_HTTP_TIMEOUT_MS;
    this.outboundApprovalConsumer = options.outboundApprovalConsumer ?? this.resolveEngineOutboundApprovalConsumer();

    const getEnv = (): Readonly<Record<string, string | undefined>> => this.envOverride ?? process.env;
    const getCredentialsPath = (): string | undefined => this.credentialsPath;
    const getFetch = (): FetchLike => this.fetchImpl;

    // 1. In-app console queue (`web`) — zero public network traffic
    this.registerAdapter({
      id: "web",
      label: "站内通知",
      isExternal: false,
      async send(req: ChannelSendRequest): Promise<ChannelSendResult> {
        return {
          ok: true,
          code: req.dryRun ? "DRY_RUN_OK" : "QUEUED_WEB",
          message: req.dryRun
            ? "站内通知预演通过"
            : "已加入站内通知队列",
          externalMessageId: req.attentionId,
          dryRun: req.dryRun,
        };
      },
    });

    // 2. Feishu webhook (`feishu`)
    this.registerAdapter(
      createWebhookAdapter({
        id: "feishu",
        label: "飞书 Webhook",
        envVarName: "SUPERFISH_FEISHU_WEBHOOK_URL",
        yamlKeys: ["SUPERFISH_FEISHU_WEBHOOK_URL", "feishu_webhook_url", "feishuWebhookUrl"],
        buildPayload: (req) => ({
          msg_type: "text",
          content: { text: req.formattedBody },
        }),
        getEnv,
        getCredentialsPath,
        getFetch,
        timeoutMs: this.timeoutMs,
      }),
    );

    // 3. WeCom webhook (`wecom`)
    this.registerAdapter(
      createWebhookAdapter({
        id: "wecom",
        label: "企微 Webhook",
        envVarName: "SUPERFISH_WECOM_WEBHOOK_URL",
        yamlKeys: ["SUPERFISH_WECOM_WEBHOOK_URL", "wecom_webhook_url", "wecomWebhookUrl"],
        buildPayload: (req) => ({
          msgtype: "text",
          text: { content: req.formattedBody },
        }),
        getEnv,
        getCredentialsPath,
        getFetch,
        timeoutMs: this.timeoutMs,
      }),
    );
  }

  registerAdapter(adapter: ChannelAdapter): void {
    const id = adapter.id.trim().toLowerCase();
    if (!id) throw new Error("ChannelAdapter.id must be non-empty");
    this.adapters.set(id, { ...adapter, id });
  }

  /**
   * Resolve the P0-07 outbound approval consumer from the engine the host already passes in:
   * either a dedicated `consumeOutboundApprovalTx` method on the engine (wiring) or the M5
   * policy store reachable from `engine.storage` (no engine.ts edit needed).
   */
  private resolveEngineOutboundApprovalConsumer(): OutboundApprovalConsumer | null {
    const engine = this.engine as unknown as Record<string, unknown>;
    // Probe with `in` first: EngineForTools proxy `has` trap answers safely without throwing,
    // whereas direct property access to non-whitelisted keys throws ENGINE_SCOPE_VIOLATION.
    // When consumer stays null, outbound sending defaults to deny (never bypasses approval consumption).
    if ("consumeOutboundApprovalTx" in engine && typeof engine.consumeOutboundApprovalTx === "function") {
      const fn = engine.consumeOutboundApprovalTx as (input: unknown) => unknown;
      return (input) => fn.call(engine, input);
    }
    const storage = ("storage" in engine ? engine.storage : undefined) as Record<string, unknown> | undefined;
    const m5 = (storage && "m5" in storage ? storage.m5 : undefined) as Record<string, unknown> | undefined;
    if (m5 && "consumeOutboundApprovalTx" in m5 && typeof m5.consumeOutboundApprovalTx === "function") {
      const fn = m5.consumeOutboundApprovalTx as (input: unknown) => unknown;
      return (input) => fn.call(m5, input);
    }
    return null;
  }

  private recordOutboundConsumptionAudit(entry: {
    readonly decision: "allow" | "deny";
    readonly reason: string;
    readonly actorKind: ActorKind;
    readonly actorId: string;
    readonly channel: string;
    readonly approvalId: string;
  }): void {
    try {
      const storage = (this.engine as unknown as {
        storage?: { appendAudit?: (row: Record<string, unknown>) => unknown };
      }).storage;
      if (!storage || typeof storage.appendAudit !== "function") return;
      storage.appendAudit({
        actorKind: entry.actorKind,
        actorId: entry.actorId,
        action: "channel.send",
        targetKind: "channel",
        targetId: entry.channel,
        decision: entry.decision,
        reason: entry.reason.slice(0, 500),
        traceId: `channel-notifier-${Date.now()}`,
        onBehalfOf: null,
        recordedBy: "host:channel-notifier",
        delegationRef: entry.approvalId,
      });
    } catch {
      /* audit must never mask the dispatch outcome */
    }
  }

  listAdapters(): ReadonlyArray<{ readonly id: string; readonly label: string; readonly isExternal: boolean }> {
    return [...this.adapters.values()].map((a) => ({
      id: a.id,
      label: a.label,
      isExternal: a.isExternal,
    }));
  }

  getAdapter(channel: string): ChannelAdapter | null {
    return this.adapters.get(channel.trim().toLowerCase()) ?? null;
  }

  async dispatch(req: ChannelDispatchRequest): Promise<ChannelDispatchResult> {
    const channel = (req.channel ?? "").trim().toLowerCase();
    const style: NotificationStyle = req.style === "direct" ? "direct" : "notify";
    const adapter = this.getAdapter(channel);
    if (!adapter) {
      return {
        ok: false,
        code: "UNSUPPORTED_CHANNEL",
        message: `不支持的通知渠道「${channel}」`,
        channel,
        style,
        delivered: false,
      };
    }

    if (req.actorKind === "human" && req.verifiedHumanOwner === false) {
      return {
        ok: false,
        code: "OWNER_REQUIRED",
        message: "仅项目负责人可执行外发操作",
        channel,
        style,
        delivered: false,
      };
    }

    const title = typeof req.title === "string" ? req.title.trim() : "";
    const content = typeof req.content === "string" ? req.content.trim() : "";
    if (!title && !content) {
      return {
        ok: false,
        code: "EMPTY_NOTIFICATION",
        message: "通知标题与正文不能同时为空",
        channel,
        style,
        delivered: false,
      };
    }

    const kind: AttentionKind = req.kind ?? "alert";
    const topicKey = (req.topicKey?.trim() || `channel:${channel}`).slice(0, 128);
    const dryRun = req.dryRun === true;

    let projectId: string | null = req.projectId?.trim() || null;
    if (!projectId && req.projectKey && req.projectKey.trim().length > 0) {
      const projRes = this.engine.getProjectDetail(req.projectKey.trim());
      if (projRes.ok) {
        projectId = projRes.data.project.projectId;
      }
    }

    // Step 1: Enter `sf_attention` FIRST (attention budget, 24h dedup, dismissal downgrade)
    const reasonText = title && content ? `${title} — ${content.slice(0, 200)}` : (title || content.slice(0, 200));
    const enqueueRes = this.engine.enqueueAttentionNotification({
      kind,
      targetKind: adapter.isExternal ? "human" : "panel",
      targetId: `channel:${channel}`,
      sourceKind: req.actorKind,
      sourceId: req.actorId,
      projectId,
      priority: req.priority,
      deliveryMode: "immediate",
      reason: reasonText,
      dedupKey: req.dedupKey,
      topicKey,
    });

    if (!enqueueRes.ok) {
      return {
        ok: false,
        code: enqueueRes.code,
        message: enqueueRes.message,
        channel,
        style,
        delivered: false,
      };
    }

    const { item: attentionItem, downgradeLevel, deduplicated } = enqueueRes.data;
    const hasApprovalRetry = Boolean(req.humanApprovalId?.trim());

    // Step 2: Mandatory 6-layer `channel.send` policy & Layer 5 Human Gate for external channels
    // MUST execute BEFORE 24h `DEDUPLICATED` short-circuit so unauthorized replays always hit
    // 6-layer deny + `sf_audit(deny)` and NEVER receive `ok: true / DEDUPLICATED`.
    if (adapter.isExternal) {
      const approvalId = typeof req.humanApprovalId === "string" ? req.humanApprovalId.trim() : "";
      let humanApprovalVerified = false;
      if (approvalId && "verifyOutboundApproval" in this.engine) {
        const verifyFn = this.engine.verifyOutboundApproval;
        if (typeof verifyFn === "function") {
          humanApprovalVerified =
            verifyFn.call(this.engine, approvalId, `channel:${channel}`)
            || verifyFn.call(this.engine, approvalId, channel);
        }
      }
      // P0-07 Y3: the old humanConfirmed:true boolean bypass is removed. External delivery
      // always requires a valid, unconsumed, unexpired requestApprovalId.

      const attribution: Partial<AttributionEnvelope> = {
        actorKind: req.actorKind,
        actorId: req.actorId,
        onBehalfOf:
          req.attribution?.onBehalfOf
          ?? (req.actorKind === "human" && req.verifiedHumanOwner === true ? "human:owner" : null),
        recordedBy: req.attribution?.recordedBy ?? "host:channel-notifier",
        delegationRef: req.attribution?.delegationRef ?? (approvalId || null),
      };

      const policyRes = this.engine.evaluatePolicy({
        actorKind: req.actorKind,
        actorId: req.actorId,
        capability: "channel.send",
        scopeKind: "channel",
        scopeId: channel,
        capabilityTier: "remote",
        humanApprovalVerified,
        reason: `${style}:${title || content.slice(0, 80)}`,
        auditAction: "channel.send",
        auditTargetKind: "channel",
        auditTargetId: channel,
        writeAudit: true,
        attribution,
      });

      if (!policyRes.ok || !policyRes.data.allowed) {
        const verdict = policyRes.ok ? policyRes.data : null;
        if (verdict?.requiresHumanGate) {
          if (approvalId.length > 0) {
            // A supplied approvalId that could not be verified (consumed / expired / wrong
            // channel) is a typed single-use refusal — never mint a fresh approval here.
            this.recordOutboundConsumptionAudit({
              decision: "deny",
              reason: "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED: supplied approval not verified",
              actorKind: req.actorKind,
              actorId: req.actorId,
              channel,
              approvalId,
            });
            return {
              ok: false,
              code: "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED",
              message: "外发审批无效、已过期或已被消费，已拦截本次发送",
              channel,
              style,
              delivered: false,
              attentionId: attentionItem.attentionId,
              attentionStatus: attentionItem.status,
              deliveryMode: attentionItem.deliveryMode,
              downgradeLevel,
              deduplicated,
              dryRun,
            };
          }
          // P0-07: bind the exact action digest and a bounded expiry to the approval request, so
          // the eventual approval can only ever be consumed by this exact action.
          const boundDigest = computeChannelDispatchActionDigest({
            channel,
            target: req.target,
            style,
            title,
            content,
            attachmentsDigest: req.attachmentsDigest,
            scheduledWindow: req.scheduledWindow,
          });
          const requestParams = {
            executorId: `channel:${channel}`,
            summary: `[${channel}/${style}] ${title || content.slice(0, 80)}`,
            requestedBy: `${req.actorKind}:${req.actorId}`,
            boundActionDigest: boundDigest,
            expiresAt: new Date(Date.now() + OUTBOUND_APPROVAL_TTL_MS).toISOString(),
          };
          const created = this.engine.requestOutboundApproval(requestParams);
          return {
            ok: false,
            code: "HUMAN_APPROVAL_REQUIRED",
            message: verdict.reason,
            channel,
            style,
            delivered: false,
            attentionId: attentionItem.attentionId,
            attentionStatus: attentionItem.status,
            deliveryMode: attentionItem.deliveryMode,
            downgradeLevel,
            deduplicated,
            approvalId: created.ok ? created.data.approvalId : undefined,
            policyLayer: verdict.layer,
            dryRun,
          };
        }
        return {
          ok: false,
          code: "POLICY_DENIED",
          message: verdict?.reason ?? (policyRes.ok ? "外发策略拒绝" : policyRes.message),
          channel,
          style,
          delivered: false,
          attentionId: attentionItem.attentionId,
          attentionStatus: attentionItem.status,
          deliveryMode: attentionItem.deliveryMode,
          downgradeLevel,
          deduplicated,
          policyLayer: verdict?.layer,
          dryRun,
        };
      }

      // Authorized caller only: short-circuit already-delivered 24h duplicate without re-hitting HTTP
      if (deduplicated && attentionItem.status === "delivered") {
        return {
          ok: true,
          code: "DEDUPLICATED",
          message: "24 小时内已发送过相同通知，已自动去重",
          channel,
          style,
          delivered: false,
          attentionId: attentionItem.attentionId,
          attentionStatus: attentionItem.status,
          deliveryMode: attentionItem.deliveryMode,
          downgradeLevel,
          deduplicated: true,
          dryRun,
        };
      }
    } else if (deduplicated && attentionItem.status === "delivered") {
      return {
        ok: true,
        code: "DEDUPLICATED",
        message: "24 小时内已发送过相同通知，已自动去重",
        channel,
        style,
        delivered: false,
        attentionId: attentionItem.attentionId,
        attentionStatus: attentionItem.status,
        deliveryMode: attentionItem.deliveryMode,
        downgradeLevel,
        deduplicated: true,
        dryRun,
      };
    } else if (deduplicated && !hasApprovalRetry && attentionItem.status === "open") {
      return {
        ok: true,
        code: "DEDUPLICATED",
        message: "24 小时内已有相同的待处理通知，已自动合并计数",
        channel,
        style,
        delivered: false,
        attentionId: attentionItem.attentionId,
        attentionStatus: attentionItem.status,
        deliveryMode: attentionItem.deliveryMode,
        downgradeLevel,
        deduplicated: true,
        dryRun,
      };
    }

    // Step 3: Enforce dismissal-driven downgrade levels from `sf_attention_states`
    if (attentionItem.status === "suppressed" || attentionItem.deliveryMode === "silent") {
      return {
        ok: true,
        code: "SUPPRESSED_BY_DOWNGRADE",
        message: `主题「${topicKey}」已自动设为静音，不再外发通知`,
        channel,
        style,
        delivered: false,
        attentionId: attentionItem.attentionId,
        attentionStatus: attentionItem.status,
        deliveryMode: attentionItem.deliveryMode,
        downgradeLevel,
        deduplicated,
        dryRun,
      };
    }

    if (attentionItem.deliveryMode === "digest") {
      return {
        ok: true,
        code: "QUEUED_FOR_DIGEST",
        message: `主题「${topicKey}」已设为摘要通知，将合并发送`,
        channel,
        style,
        delivered: false,
        attentionId: attentionItem.attentionId,
        attentionStatus: attentionItem.status,
        deliveryMode: attentionItem.deliveryMode,
        downgradeLevel,
        deduplicated,
        dryRun,
      };
    }

    // P0-07 / SEC-T06 — single-use outbound approval consumption, immediately before the real
    // external HTTP send. All policy / dedupe / downgrade gates above have passed here; this is
    // the last gate before adapter.send(). 0 affected rows (already used / expired / digest
    // mismatch / unknown approvalId) blocks the send and returns a typed error code.
    // dryRun never sends HTTP and must never burn an approval -> skipped.
    const requestApprovalId = typeof req.humanApprovalId === "string" ? req.humanApprovalId.trim() : "";
    let approvalConsumed = false;
    if (adapter.isExternal && requestApprovalId && !dryRun) {
      const actionDigest = computeChannelDispatchActionDigest({
        channel,
        target: req.target,
        style,
        title,
        content,
        attachmentsDigest: req.attachmentsDigest,
        scheduledWindow: req.scheduledWindow,
      });
      try {
        if (this.outboundApprovalConsumer === null) {
          throw new Error("OUTBOUND_APPROVAL_CONSUMER_UNAVAILABLE");
        }
        this.outboundApprovalConsumer({
          approvalId: requestApprovalId,
          actionDigest,
          consumerRef: `channel-notifier:${channel}`,
          executorId: `channel:${channel}`,
        });
        approvalConsumed = true;
        this.recordOutboundConsumptionAudit({
          decision: "allow",
          reason: `outbound_approval_consumed:${requestApprovalId}`,
          actorKind: req.actorKind,
          actorId: req.actorId,
          channel,
          approvalId: requestApprovalId,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.recordOutboundConsumptionAudit({
          decision: "deny",
          reason: `OUTBOUND_APPROVAL_INVALID_OR_CONSUMED: ${message}`,
          actorKind: req.actorKind,
          actorId: req.actorId,
          channel,
          approvalId: requestApprovalId,
        });
        return {
          ok: false,
          code: "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED",
          message: `外发审批无效、已过期或已被消费，已拦截本次发送：${message}`,
          channel,
          style,
          delivered: false,
          attentionId: attentionItem.attentionId,
          attentionStatus: attentionItem.status,
          deliveryMode: attentionItem.deliveryMode,
          downgradeLevel,
          deduplicated,
          dryRun,
          detail: { approvalId: requestApprovalId, actionDigest, reason: message.slice(0, 200) },
        };
      }
    }

    // Step 4: Immediate delivery via registered adapter
    const formattedBody = formatNotificationBody({
      style,
      title,
      content,
      actorId: req.actorId,
    });
    const sendRes = await adapter.send({
      channel,
      style,
      title,
      content,
      formattedBody,
      topicKey,
      kind,
      actorId: req.actorId,
      projectId,
      attentionId: attentionItem.attentionId,
      dryRun,
    });

    if (!sendRes.ok) {
      // P0-07 retry policy: consumption is irreversible and a consumed approval is NEVER
      // re-usable. A network failure after consumption is recorded (audit below) and the caller
      // must start a NEW approval request; we do not retry with the same approval (at most once).
      if (approvalConsumed) {
        this.recordOutboundConsumptionAudit({
          decision: "deny",
          reason: `OUTBOUND_APPROVAL_CONSUMED_SEND_FAILED:${sendRes.code}`,
          actorKind: req.actorKind,
          actorId: req.actorId,
          channel,
          approvalId: requestApprovalId,
        });
      }
      return {
        ok: false,
        code: sendRes.code,
        message: sendRes.message,
        channel,
        style,
        delivered: false,
        attentionId: attentionItem.attentionId,
        attentionStatus: attentionItem.status,
        deliveryMode: attentionItem.deliveryMode,
        downgradeLevel,
        deduplicated,
        dryRun,
        ...(approvalConsumed
          ? { detail: { approvalConsumed: true, retryable: false, nextAction: "request_new_approval" } }
          : {}),
      };
    }

    let finalStatus: AttentionStatus = attentionItem.status;
    if (!dryRun && "markAttentionDelivered" in this.engine) {
      const markFn = this.engine.markAttentionDelivered;
      if (typeof markFn === "function") {
        const marked = markFn.call(this.engine, attentionItem.attentionId);
        if (marked.ok) {
          finalStatus = marked.data.item.status;
        }
      }
    }

    return {
      ok: true,
      code: sendRes.code,
      message: sendRes.message,
      channel,
      style,
      delivered: !dryRun,
      attentionId: attentionItem.attentionId,
      attentionStatus: finalStatus,
      deliveryMode: attentionItem.deliveryMode,
      downgradeLevel,
      deduplicated,
      externalMessageId: sendRes.externalMessageId ?? null,
      dryRun,
    };
  }
}
