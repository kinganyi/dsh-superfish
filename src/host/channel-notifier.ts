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
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SuperfishEngine } from "../domain/engine.ts";
import type { ActorKind, AttributionEnvelope } from "../domain/executors-policy.ts";
import { nowIso } from "../domain/ids.ts";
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
}

const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const VALID_HTTPS_URL_RE = /^https:\/\/[^\s]+$/i;

function resolveCredentialsYamlPath(explicit?: string): string {
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return resolve(explicit.trim());
  }
  const envHome = process.env.DSH_HOME;
  if (typeof envHome === "string" && envHome.trim().length > 0) {
    return join(resolve(envHome.trim()), ".credentials.yaml");
  }
  try {
    const realDshDir = realpathSync(join(homedir(), ".dsh"));
    if (realDshDir) {
      return join(realDshDir, ".credentials.yaml");
    }
  } catch {
    /* fallback to homedir */
  }
  return join(homedir(), ".dsh", ".credentials.yaml");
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
          message: `${config.label} 渠道预演通过（未外发网络请求）`,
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
          message: `未配置 ${config.label} 外发凭证（请通过环境变量 ${config.envVarName} 或 ~/.dsh/.credentials.yaml 提供 HTTPS Webhook 地址）`,
        };
      }

      if (!VALID_HTTPS_URL_RE.test(webhookUrl)) {
        return {
          ok: false,
          code: "INVALID_CHANNEL_ENDPOINT",
          message: `${config.label} 外发地址必须使用合法 HTTPS URL（凭证值已脱敏）`,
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
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        // Never leak webhook URL in error message
        const safeReason = reason.replace(/https?:\/\/\S+/gi, "[REDACTED_URL]");
        return {
          ok: false,
          code: "CHANNEL_SEND_FAILED",
          message: `${config.label} 外发异常：${safeReason}`,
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

    const getEnv = (): Readonly<Record<string, string | undefined>> => this.envOverride ?? process.env;
    const getCredentialsPath = (): string | undefined => this.credentialsPath;
    const getFetch = (): FetchLike => this.fetchImpl;

    // 1. In-app console queue (`web`) — zero public network traffic
    this.registerAdapter({
      id: "web",
      label: "站内控制台队列",
      isExternal: false,
      async send(req: ChannelSendRequest): Promise<ChannelSendResult> {
        return {
          ok: true,
          code: req.dryRun ? "DRY_RUN_OK" : "QUEUED_WEB",
          message: req.dryRun
            ? "站内控制台通知预演通过"
            : "已写入站内控制台注意力队列（/superfish/api/attention）",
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
        message: `不支持的通知渠道「${channel}」（当前已注册：${[...this.adapters.keys()].join(", ")}）`,
        channel,
        style,
        delivered: false,
      };
    }

    if (req.actorKind === "human" && req.verifiedHumanOwner === false) {
      return {
        ok: false,
        code: "OWNER_REQUIRED",
        message: "仅经过验证的宿主所有者（owner）可执行该人类身份外发操作",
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
    const hasApprovalRetry = Boolean(req.humanApprovalId?.trim()) || req.humanConfirmed === true;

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
      } else if (
        req.actorKind === "human"
        && req.humanConfirmed === true
        && req.verifiedHumanOwner === true
      ) {
        humanApprovalVerified = true;
      }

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
          const created = this.engine.requestOutboundApproval({
            executorId: `channel:${channel}`,
            summary: `[${channel}/${style}] ${title || content.slice(0, 80)}`,
            requestedBy: `${req.actorKind}:${req.actorId}`,
          });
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
          message: "24 小时内已投递过相同通知，已自动去重防刷屏",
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
        message: "24 小时内已投递过相同通知，已自动去重防刷屏",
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
        message: "24 小时内已有相同的待处理站内通知，已自动合并计数",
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
        message: `主题「${topicKey}」因连续被忽略已自动降级为静默（level=${downgradeLevel}），仅记录不外发`,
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
        message: `主题「${topicKey}」因多次被忽略已降级为摘要模式（level=${downgradeLevel}），已入队等待汇总投递`,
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
