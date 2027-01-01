import { BusyLabel } from "../../../components/BusyLabel.tsx";
import { SfLoading } from "../../../components/SfLoading.tsx";
/**
 * 存储 · 外部接入令牌与访问日志
 * (`src/client/pages/settings/corpus-storage/CorpusTokensAuditCard.tsx`).
 */
import { useState, type ReactNode } from "react";
import {
  superfishApi,
  type CorpusAccessLogDto,
  type CorpusIngestTokenChannelKindDto,
  type CorpusIngestTokenDto,
} from "../../../api.ts";
import { Badge } from "../../../components/Primitives.tsx";
import { useProtectedValue } from "../../../components/ProtectedValue.tsx";
import { SfSelect, type SfSelectOption } from "../../../components/SfSelect.tsx";
import {
  CORPUS_PRIVACY_TIER_ZH,
  DECISION_ZH,
  labelCorpusAccessAction,
  labelCorpusChannelKind,
  labelSubject,
} from "../../../i18n-labels.ts";
import { formatIso } from "../../../utils/format.ts";
import { SfButton } from "../../../components/ui/SfButton.tsx";
import { SfInput } from "../../../components/ui/SfInput.tsx";

const TOKEN_CHANNEL_OPTIONS: readonly SfSelectOption<CorpusIngestTokenChannelKindDto>[] = [
  { value: "protocol_bot", label: "协议接入 BOT", hint: "供外部程序或脚本上报对话" },
  { value: "im_channel", label: "IM 渠道桥接", hint: "接收飞书、企微、微信、QQ 的消息" },
  { value: "cli_executor", label: "外部命令行执行器", hint: "供外部命令行工具运行后自动回传记录" },
];

export interface CorpusTokensAuditCardProps {
  /** Keep-Alive gate: leaving this tab/settings page wipes a displayed plaintext token. */
  readonly isActive?: boolean;
  readonly tokens: readonly CorpusIngestTokenDto[];
  readonly accessLogs: readonly CorpusAccessLogDto[];
  readonly accessLogsLoading?: boolean;
  /** Lazily fetch the audit trail the first time the folded section is opened. */
  readonly onLoadAccessLogs?: () => Promise<void>;
  readonly onRefreshStorage: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function CorpusTokensAuditCard(props: CorpusTokensAuditCardProps): ReactNode {
  const { isActive = true } = props;
  const { secretRef, areaRef, phase, show, hide, copy } = useProtectedValue({ active: isActive });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [tokenName, setTokenName] = useState("");
  const [tokenChannelKind, setTokenChannelKind] = useState<CorpusIngestTokenChannelKindDto>("protocol_bot");
  const [tokenBotId, setTokenBotId] = useState("");
  const [tokenAllowedHosts, setTokenAllowedHosts] = useState("*");
  // Only non-secret metadata enters state; the one-time plaintext lives solely in the DOM node.
  const [createdMeta, setCreatedMeta] = useState<{ readonly tokenId: string; readonly name: string } | null>(null);
  const [showAccessLogs, setShowAccessLogs] = useState(false);

  const dismissCreated = (): void => {
    hide();
    setCreatedMeta(null);
  };

  const toggleAccessLogs = (): void => {
    const next = !showAccessLogs;
    setShowAccessLogs(next);
    // First open only: the trail is not part of the group's first paint.
    if (next && props.accessLogs.length === 0 && !props.accessLogsLoading) {
      void props.onLoadAccessLogs?.();
    }
  };

  const handleCreateToken = async (): Promise<void> => {
    if (!tokenName.trim()) {
      props.onError({ code: "INVALID_TOKEN_NAME", message: "请填写外部接入令牌名称。" });
      return;
    }
    dismissCreated();
    setBusyKey("token:create");
    props.onError(null);
    const allowedHosts = tokenAllowedHosts
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await superfishApi.createCorpusToken({
      name: tokenName.trim(),
      channelKind: tokenChannelKind,
      botId: tokenBotId.trim() || null,
      allowedHosts: allowedHosts.length > 0 ? allowedHosts : ["*"],
    });
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `创建令牌失败：${res.message}` });
      return;
    }
    const tokenId = res.data.tokenId;
    const name = res.data.name;
    // The one-time plaintext goes straight from this response into the uncontrolled <code> node.
    // It is never assigned to React state/props; scrub the local response copy immediately after.
    const shown = show(res.data.plainToken);
    (res.data as { plainToken: string }).plainToken = "";
    if (shown) setCreatedMeta({ tokenId, name });
    setTokenName("");
    setTokenBotId("");
    props.onNotice(shown
      ? `已创建令牌「${name}」，请立即复制保存。`
      : `已创建令牌「${name}」，但页面已离开，未显示令牌。请吊销后重新创建。`);
    await props.onRefreshStorage();
  };

  const handleRevokeToken = async (tokenId: string, name: string): Promise<void> => {
    setBusyKey(`token:revoke:${tokenId}`);
    props.onError(null);
    const res = await superfishApi.revokeCorpusToken(tokenId);
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `吊销令牌「${name}」失败：${res.message}` });
      return;
    }
    if (createdMeta?.tokenId === tokenId) dismissCreated();
    props.onNotice(`已吊销令牌「${name}」。`);
    await props.onRefreshStorage();
  };

  return (
    <div className="sf-card" data-setting-anchor="storage-tokens" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div>
        <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>外部接入令牌与访问日志</strong>
        <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", marginTop: 4 }}>
          为外部工具或 IM 渠道创建访问令牌，并记录语料读写行为。
        </div>
      </div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <SfInput

          style={{ flex: 1, minWidth: 150 }}
          value={tokenName}
          onChange={(e) => setTokenName(e.target.value)}
          placeholder="令牌名称（如 飞书桥接）"
        />
        <SfSelect
          ariaLabel="令牌通道类型"
          value={tokenChannelKind}
          options={TOKEN_CHANNEL_OPTIONS}
          onChange={setTokenChannelKind}
          style={{ minWidth: 160 }}
        />
        <SfInput

          style={{ width: 150 }}
          value={tokenAllowedHosts}
          onChange={(e) => setTokenAllowedHosts(e.target.value)}
          placeholder="允许来源（* 或 im:feishu）"
        />
        <SfInput

          style={{ width: 135 }}
          value={tokenBotId}
          onChange={(e) => setTokenBotId(e.target.value)}
          placeholder="绑定 BOT ID（选填）"
        />
        <SfButton variant="primary" data-sf-cap="corpus.tokens"
          type="button"

          disabled={busyKey === "token:create" || !tokenName.trim()}
          onClick={() => void handleCreateToken()}
        >
          <BusyLabel busy={busyKey === "token:create"} pending="创建中…">新建接入令牌</BusyLabel>
        </SfButton>
      </div>

      {/* Always mounted so the one-time plaintext can be written straight into the <code> node.
          It is empty whenever the panel is hidden; non-secret metadata alone decides visibility. */}
      <div
        ref={areaRef}
        style={{
          display: createdMeta ? "flex" : "none",
          padding: "11px 13px",
          borderRadius: 8,
          background: "var(--sf-ok-soft)",
          border: "1px solid var(--sf-ok-border)",
          flexDirection: "column",
          gap: 7,
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <strong style={{ fontSize: "var(--sf-font-body, 15px)", color: phase === "visible" ? "var(--sf-ok)" : "var(--sf-ink-2)" }}>
            {phase === "visible" ? "令牌仅显示一次，15 秒后或离开时自动隐藏。" : "令牌已隐藏。如未保存，请吊销后重新创建。"}
          </strong>
          <div style={{ display: "flex", gap: 8 }}>
            {phase === "visible" && (
              <SfButton variant="primary" size="sm"
                type="button"

                onClick={() => void copy((copied) => props.onNotice(copied
                  ? "已复制令牌，请留意剪贴板。"
                  : "无法访问剪贴板，请手动选中令牌并复制。"))}
              >
                复制令牌
              </SfButton>
            )}
            <SfButton size="sm"
              type="button"

              onClick={dismissCreated}
            >
              收起
            </SfButton>
          </div>
        </div>
        <div
          className="sf-mono"
          style={{
            display: phase === "visible" ? "block" : "none",
            padding: "8px 12px",
            borderRadius: 8,
            background: "var(--sf-surface)",
            border: "1px solid var(--sf-border)",
            wordBreak: "break-all",
            userSelect: "all",
          }}
        >
          <code ref={secretRef} style={{ font: "inherit", color: "inherit" }} />
        </div>
        <div className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", lineHeight: 1.55 }}>
          <div>协议上报：POST /superfish/api/corpus/ingest · 请求头：Authorization: Bearer &lt;令牌&gt;</div>
          <div>IM 桥接：POST /superfish/api/corpus/im-webhook/feishu · 支持 feishu / wecom / weixin / qq</div>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>已创建令牌（{props.tokens.length}）</strong>
        {props.tokens.length === 0 ? (
          <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
            尚未创建接入令牌。
          </div>
        ) : (
          <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 200 }}>
            {props.tokens.map((tok) => {
              const revoked = Boolean(tok.revokedAt) || !tok.enabled;
              return (
                <div
                  key={tok.tokenId}
                  style={{
                    padding: "8px 12px",
                    borderRadius: 8,
                    background: "var(--sf-surface-subtle)",
                    border: "1px solid var(--sf-border)",
                    opacity: revoked ? 0.58 : 1,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                    fontSize: "var(--sf-font-body, 15px)",
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>{tok.name}</strong>
                      <Badge tone="neutral">{labelCorpusChannelKind(tok.channelKind)}</Badge>
                      <span className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>{tok.tokenPrefix}…</span>
                      {revoked ? <Badge tone="danger">已吊销</Badge> : <Badge tone="ok">生效中</Badge>}
                    </div>
                    <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
                      允许来源：{tok.allowedHosts.join(", ") || "*"}
                      {tok.botId ? ` · 绑定 BOT：${tok.botId}` : ""}
                      {" · "}最近使用：{formatIso(tok.lastUsedAt, "datetime", "尚未使用")}
                    </div>
                  </div>
                  {!revoked && (
                    <SfButton
                      type="button"

                      disabled={busyKey === `token:revoke:${tok.tokenId}`}
                      onClick={() => void handleRevokeToken(tok.tokenId, tok.name)}
                    >
                      <BusyLabel busy={busyKey === `token:revoke:${tok.tokenId}`} pending="吊销中…">吊销</BusyLabel>
                    </SfButton>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>
            访问日志（最近 {props.accessLogs.length} 条）
          </strong>
          <SfButton size="sm" data-sf-cap="corpus.access_log"
            type="button"

            disabled={props.accessLogsLoading}
            onClick={toggleAccessLogs}
          >
            {props.accessLogsLoading
              ? <SfLoading variant="compact" label="读取中…" />
              : showAccessLogs
                ? "收起"
                : "展开查看"}
          </SfButton>
        </div>
        {showAccessLogs && (
          props.accessLogs.length === 0 ? (
            <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
              暂无访问记录。
            </div>
          ) : (
            <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 240 }}>
              {props.accessLogs.map((log) => (
                <div
                  key={log.accessId}
                  style={{
                    padding: "8px 12px",
                    borderRadius: 8,
                    background: "var(--sf-surface-subtle)",
                    border: "1px solid var(--sf-border)",
                    fontSize: "var(--sf-font-body, 15px)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <Badge tone={log.decision === "allow" ? "ok" : "danger"}>
                        {DECISION_ZH[log.decision] ?? log.decision}
                      </Badge>
                      <Badge tone="accent">{labelCorpusAccessAction(log.action)}</Badge>
                      <Badge tone={log.privacyTier === "owner_private" ? "warn" : "neutral"}>
                        {CORPUS_PRIVACY_TIER_ZH[log.privacyTier] ?? log.privacyTier}
                      </Badge>
                      <span>{labelSubject(log.actorKind, log.actorId)}</span>
                    </div>
                    <span className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
                      {formatIso(log.createdAt, "datetime")}
                    </span>
                  </div>
                  <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", wordBreak: "break-all" }}>
                    目标：{log.targetRef}{log.reason ? ` · ${log.reason}` : ""}
                  </div>
                </div>
              ))}
            </div>
          )
        )}
      </div>
    </div>
  );
}
