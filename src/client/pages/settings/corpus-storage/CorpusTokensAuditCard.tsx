import { BusyLabel } from "../../../components/BusyLabel.tsx";
/**
 * Storage Card 4: External Bot / IM Ingest Tokens & Privacy Access Audit
 * (`src/client/pages/settings/corpus-storage/CorpusTokensAuditCard.tsx`).
 */
import { useState, type ReactNode } from "react";
import {
  superfishApi,
  type CorpusAccessLogDto,
  type CorpusIngestTokenChannelKindDto,
  type CorpusIngestTokenDto,
  type CreatedCorpusIngestTokenDto,
} from "../../../api.ts";
import { Badge, CopyButton } from "../../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../../components/SfSelect.tsx";
import {
  CORPUS_PRIVACY_TIER_ZH,
  DECISION_ZH,
  labelCorpusAccessAction,
  labelCorpusChannelKind,
  labelSubject,
} from "../../../i18n-labels.ts";
import { formatIso } from "../../../utils/format.ts";

const TOKEN_CHANNEL_OPTIONS: readonly SfSelectOption<CorpusIngestTokenChannelKindDto>[] = [
  { value: "protocol_bot", label: "协议接入 Bot", hint: "适合外部 Agent / 脚本通过 HTTP 上报对话" },
  { value: "im_channel", label: "IM 渠道桥接", hint: "适合飞书 / 企微 / 微信 / QQ Webhook 桥接" },
  { value: "cli_executor", label: "外部 CLI 执行器", hint: "适合外部 CLI 代理运行完自动回传语料" },
];

export interface CorpusTokensAuditCardProps {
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
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [tokenName, setTokenName] = useState("");
  const [tokenChannelKind, setTokenChannelKind] = useState<CorpusIngestTokenChannelKindDto>("protocol_bot");
  const [tokenBotId, setTokenBotId] = useState("");
  const [tokenAllowedHosts, setTokenAllowedHosts] = useState("*");
  const [createdToken, setCreatedToken] = useState<CreatedCorpusIngestTokenDto | null>(null);
  const [showAccessLogs, setShowAccessLogs] = useState(false);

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
      props.onError({ code: res.code, message: `签发接入令牌失败：${res.message}` });
      return;
    }
    setCreatedToken(res.data);
    setTokenName("");
    setTokenBotId("");
    props.onNotice(`已签发外部接入令牌「${res.data.name}」，请立即复制保存明文令牌（仅展示这一次）。`);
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
    if (createdToken?.tokenId === tokenId) setCreatedToken(null);
    props.onNotice(`已吊销外部接入令牌「${name}」，后续请求将立即失效。`);
    await props.onRefreshStorage();
  };

  return (
    <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div>
        <strong style={{ fontSize: 15 }}>外部 Bot 接入令牌与隐私供数留痕</strong>
        <div style={{ fontSize: 13, color: "var(--sf-ink-3)", marginTop: 2 }}>
          为外部协议 Bot、CLI 执行器或 IM 渠道签发只落盘哈希的 Bearer 收录令牌，并对所有语料供数逐笔审计留痕。
        </div>
      </div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <input
          className="sf-input"
          style={{ flex: 1, minWidth: 150 }}
          value={tokenName}
          onChange={(e) => setTokenName(e.target.value)}
          placeholder="令牌名称（如 飞书桥接 Bot）"
        />
        <SfSelect
          ariaLabel="令牌通道类型"
          value={tokenChannelKind}
          options={TOKEN_CHANNEL_OPTIONS}
          onChange={setTokenChannelKind}
          style={{ minWidth: 160 }}
        />
        <input
          className="sf-input"
          style={{ width: 150 }}
          value={tokenAllowedHosts}
          onChange={(e) => setTokenAllowedHosts(e.target.value)}
          placeholder="允许宿主（* 或 im:feishu）"
        />
        <input
          className="sf-input"
          style={{ width: 135 }}
          value={tokenBotId}
          onChange={(e) => setTokenBotId(e.target.value)}
          placeholder="绑定 BOT ID（可选）"
        />
        <button
          type="button"
          className="sf-btn sf-btn-primary"
          disabled={busyKey === "token:create" || !tokenName.trim()}
          onClick={() => void handleCreateToken()}
        >
          <BusyLabel busy={busyKey === "token:create"} pending="签发中…">新建接入令牌</BusyLabel>
        </button>
      </div>

      {createdToken && (
        <div
          style={{
            padding: "11px 13px",
            borderRadius: 9,
            background: "var(--sf-ok-soft)",
            border: "1px solid var(--sf-ok-border)",
            display: "flex",
            flexDirection: "column",
            gap: 7,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 13, color: "var(--sf-ok)" }}>
              一次性明文令牌（请立即复制，刷新后不再显示）
            </strong>
            <div style={{ display: "flex", gap: 6 }}>
              <CopyButton
                text={createdToken.plainToken}
                label="一键复制令牌"
                copiedLabel="已复制"
                primary
                style={{ fontSize: 13, padding: "3px 9px" }}
                onFallback={() => props.onNotice("请手动选中上方明文令牌并复制。")}
              />
              <button
                type="button"
                className="sf-btn"
                style={{ fontSize: 13, padding: "3px 8px" }}
                onClick={() => setCreatedToken(null)}
              >
                我已保存，收起
              </button>
            </div>
          </div>
          <div
            className="sf-mono"
            style={{
              padding: "7px 10px",
              borderRadius: 6,
              background: "var(--sf-surface)",
              border: "1px solid var(--sf-border)",
              wordBreak: "break-all",
              userSelect: "all",
            }}
          >
            {createdToken.plainToken}
          </div>
          <div className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-2)", lineHeight: 1.55 }}>
            <div>协议上报：POST /superfish/api/corpus/ingest（Header: Authorization: Bearer &lt;令牌&gt;）</div>
            <div>IM 桥接：POST /superfish/api/corpus/im-webhook/feishu（支持 feishu / wecom / weixin / qq）</div>
          </div>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <strong style={{ fontSize: 13 }}>已签发令牌 ({props.tokens.length})</strong>
        {props.tokens.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            尚未签发任何外部 Bot / IM 接入令牌。
          </div>
        ) : (
          <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 200 }}>
            {props.tokens.map((tok) => {
              const revoked = Boolean(tok.revokedAt) || !tok.enabled;
              return (
                <div
                  key={tok.tokenId}
                  style={{
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "var(--sf-surface-subtle)",
                    border: "1px solid var(--sf-border)",
                    opacity: revoked ? 0.58 : 1,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                    fontSize: 13,
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <strong>{tok.name}</strong>
                      <Badge tone="neutral">{labelCorpusChannelKind(tok.channelKind)}</Badge>
                      <span className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>{tok.tokenPrefix}…</span>
                      {revoked ? <Badge tone="danger">已吊销</Badge> : <Badge tone="ok">生效中</Badge>}
                    </div>
                    <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                      允许宿主：{tok.allowedHosts.join(", ") || "*"}
                      {tok.botId ? ` · 绑定 BOT：${tok.botId}` : ""}
                      {" · "}最近使用：{formatIso(tok.lastUsedAt, "datetime", "尚未使用")}
                    </div>
                  </div>
                  {!revoked && (
                    <button
                      type="button"
                      className="sf-btn"
                      disabled={busyKey === `token:revoke:${tok.tokenId}`}
                      onClick={() => void handleRevokeToken(tok.tokenId, tok.name)}
                    >
                      <BusyLabel busy={busyKey === `token:revoke:${tok.tokenId}`} pending="吊销中…">吊销</BusyLabel>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <strong style={{ fontSize: 13 }}>
            面向 BOT 的语料供数与隐私留痕（最近 {props.accessLogs.length} 条）
          </strong>
          <button
            type="button"
            className="sf-btn"
            style={{ fontSize: 13, padding: "3px 9px" }}
            disabled={props.accessLogsLoading}
            onClick={toggleAccessLogs}
          >
            {props.accessLogsLoading
              ? "读取留痕中…"
              : showAccessLogs
                ? "收起留痕"
                : "展开查看留痕"}
          </button>
        </div>
        {showAccessLogs && (
          props.accessLogs.length === 0 ? (
            <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
              暂无面向 BOT 的语料读取或上报留痕记录。
            </div>
          ) : (
            <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 240 }}>
              {props.accessLogs.map((log) => (
                <div
                  key={log.accessId}
                  style={{
                    padding: "7px 10px",
                    borderRadius: 7,
                    background: "var(--sf-surface-subtle)",
                    border: "1px solid var(--sf-border)",
                    fontSize: 13,
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <Badge tone={log.decision === "allow" ? "ok" : "danger"}>
                        {DECISION_ZH[log.decision] ?? log.decision}
                      </Badge>
                      <Badge tone="accent">{labelCorpusAccessAction(log.action)}</Badge>
                      <Badge tone={log.privacyTier === "owner_private" ? "warn" : "neutral"}>
                        {CORPUS_PRIVACY_TIER_ZH[log.privacyTier] ?? log.privacyTier}
                      </Badge>
                      <span>{labelSubject(log.actorKind, log.actorId)}</span>
                    </div>
                    <span className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                      {formatIso(log.createdAt, "datetime")}
                    </span>
                  </div>
                  <div style={{ fontSize: 13, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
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
