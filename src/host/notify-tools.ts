/**
 * DSH 0.3.0-alpha.1 Unified Outbound Notification Native Tool (`src/host/notify-tools.ts`).
 *
 * Replaces both `dsh-hive` `de_notify` and `de_channel_send` with a single tool:
 *  - `superfish_notify` (channel: `web | feishu | wecom`, style: `notify | direct`)
 *
 * Strictly obeys:
 *  - DSH 0.3.0-alpha.1 `assertSupportedJsonSchema` keyword whitelist.
 *  - `resolveTrustedToolActor` anti-spoofing verification (never trusts claimed human identity).
 *  - Mandatory `sf_attention` enqueue + 6-layer `channel.send` policy + Layer 5 human gate.
 */
import type { EngineForTools } from "../domain/engine.ts";
import type { AttentionKind } from "../domain/storage-port.ts";
import { ChannelNotifier, type NotificationStyle } from "./channel-notifier.ts";
import type {
  DshJsonSchemaNode,
  DshTextContentBlock,
  DshToolDefinitionLike,
  DshToolExecContextLike,
} from "./steering-tools.ts";
import { resolveTrustedToolActor, toLosslessJsonObject } from "./steering-tools.ts";

export interface NotifyToolsDeps {
  readonly engine: EngineForTools;
  readonly channelNotifier?: ChannelNotifier;
}

const OBJECT_OUTPUT_SCHEMA: DshJsonSchemaNode & { readonly type: "object" } = {
  type: "object",
};

const VALID_ATTENTION_KINDS: ReadonlySet<string> = new Set([
  "stuck",
  "ready",
  "done",
  "review",
  "approval",
  "alert",
  "digest",
]);

function renderJsonText(_args: unknown, value: unknown): DshTextContentBlock[] {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

export function buildNotifyToolDefinitions(
  deps: NotifyToolsDeps,
): readonly DshToolDefinitionLike[] {
  const defaultOutput = {
    schema: OBJECT_OUTPUT_SCHEMA,
    render: renderJsonText,
  };
  const fallbackNotifier = deps.channelNotifier ?? new ChannelNotifier({ engine: deps.engine });

  return [
    {
      name: "superfish_notify",
      description:
        "SuperFish 统一对外通知与渠道发送工具（替代 de_notify 与 de_channel_send）：所有通知先进入 sf_attention 注意力队列（24h 去重 + 连续忽略自动降级），外发渠道（feishu / wecom）强制经过 6 层 channel.send 策略与人类审批门禁。",
      parameters: {
        type: "object",
        properties: {
          channel: {
            type: "string",
            enum: ["web", "feishu", "wecom"],
            description: "目标渠道：web（站内控制台队列）| feishu（飞书 Webhook）| wecom（企微 Webhook）",
          },
          style: {
            type: "string",
            enum: ["notify", "direct"],
            description: "消息样式：notify（主题/摘要/来源/时间结构化通知）| direct（简洁直发正文）",
          },
          title: {
            type: "string",
            description: "通知主题或简短标题",
          },
          content: {
            type: "string",
            description: "通知正文内容",
          },
          topicKey: {
            type: "string",
            description: "可选：主题归类键（用于 sf_attention_states 连续忽略降级统计）",
          },
          projectKey: {
            type: "string",
            description: "可选：关联 SuperFish 项目标识或项目 ID",
          },
          kind: {
            type: "string",
            enum: ["stuck", "ready", "done", "review", "approval", "alert", "digest"],
            description: "可选：注意力类型（缺省 alert）",
          },
          humanApprovalId: {
            type: "string",
            description: "可选：人类所有者已批准的外发审批单号（apr_...），用于通过 Layer 5 人门校验",
          },
          dryRun: {
            type: "boolean",
            description: "可选：true=仅做预检与注意力入队演练，不真正发起外部网络请求",
          },
          botId: {
            type: "string",
            description: "可选：发起发送的 BOT ID（宿主会自动校对防冒充）",
          },
        },
        required: ["channel", "style", "title", "content"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_notify",
          { sensitive: true, defaultFallback: "notify_bot" },
        );
        if (!actor.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: actor.error,
            message: actor.message,
            recordedBy: "tool:superfish_notify",
          });
        }

        const channel = String(args.channel ?? "").trim().toLowerCase();
        const style: NotificationStyle = args.style === "direct" ? "direct" : "notify";
        const kindRaw = typeof args.kind === "string" ? args.kind.trim() : "";
        const kind: AttentionKind = VALID_ATTENTION_KINDS.has(kindRaw)
          ? (kindRaw as AttentionKind)
          : "alert";

        const result = await fallbackNotifier.dispatch({
          channel,
          style,
          title: String(args.title ?? ""),
          content: String(args.content ?? ""),
          topicKey: typeof args.topicKey === "string" && args.topicKey.trim() ? args.topicKey.trim() : undefined,
          projectKey: typeof args.projectKey === "string" && args.projectKey.trim() ? args.projectKey.trim() : undefined,
          kind,
          actorKind: "bot",
          actorId: actor.actorId,
          humanApprovalId:
            typeof args.humanApprovalId === "string" && args.humanApprovalId.trim()
              ? args.humanApprovalId.trim()
              : undefined,
          verifiedHumanOwner: false,
          dryRun: args.dryRun === true,
          attribution: {
            actorKind: "bot",
            actorId: actor.actorId,
            onBehalfOf: null,
            recordedBy: "tool:superfish_notify",
            delegationRef:
              (typeof args.humanApprovalId === "string" && args.humanApprovalId.trim())
              || actor.delegationRef,
          },
        });

        return toLosslessJsonObject({
          ...result,
          ...(result.ok ? {} : { error: result.code }),
          recordedBy: "tool:superfish_notify",
          delegationRef: actor.delegationRef,
        });
      },
    },
  ];
}
