/**
 * `<ContextCard>` — the session context card for the DSH side rail.
 *
 * Row 1: project / workline with a two-column two-step workline picker (session title unchanged).
 * Row 2: the session's own partner and its inherited runtime source.
 * Below: same-project partners with helmet avatar, device · Agent tag and a clickable status
 * bubble (模型 / 运行位置继承自 / 当前任务 / 查看运行环境), plus 新建伙伴 and 批量调整运行位置.
 */
import { useEffect, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import { QuickCreateBotModal } from "../bots/QuickCreateBotModal.tsx";
import { BatchRuntimeDialog } from "./BatchRuntimeDialog.tsx";
import { botStatusMeta } from "./bot-status.ts";
import {
  SAMPLE2_DEFAULT_CONTEXT_CARD,
  SAMPLE2_DEFAULT_RUNTIME_OPTIONS,
  SAMPLE2_DEFAULT_STREAMS,
} from "./sample2-defaults.ts";
import type {
  BotRuntimeRow,
  ContextAssignStreamResult,
  ContextCardData,
  RuntimeOption,
} from "./sample2-types.ts";
import {
  SAMPLE2_API_BASE,
  sample2ContextCardUrl,
  sample2FetchJson,
  sample2PostJson,
} from "../forward/sample2-client.ts";

export interface ContextCardProps {
  readonly sessionUid: string;
  readonly sessionTitle: string;
  readonly apiBase?: string;
  readonly initialData?: ContextCardData;
  readonly streams?: readonly { readonly streamId: string; readonly streamName: string }[];
  readonly onOpenRuntimeEnvironment?: (bot: BotRuntimeRow) => void;
  readonly className?: string;
  readonly style?: CSSProperties;
}

const CONTEXT_CARD_CSS =
  '[data-testid="context-card"] button, [data-testid="context-card"] select, [data-testid="context-card"] input { font-size: 15px; }' +
  '[data-testid="context-card"], [data-testid="context-card"] * { font-size: 15px !important; }';

function HelmetAvatar(props: { color?: string; name: string }): ReactElement {
  return (
    <span data-testid="peer-helmet-avatar" aria-label={`${props.name} 的头盔头像`} style={{ display: "inline-flex" }}>
      <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="11" fill={props.color ?? "#9ca3af"} />
        <path
          d="M5.5 13a6.5 6.5 0 0 1 13 0v4.5h-3v-4.5a3.5 3.5 0 0 0-7 0v4.5h-3z"
          fill="rgba(255,255,255,0.88)"
        />
      </svg>
    </span>
  );
}

export function ContextCard(props: ContextCardProps): ReactElement {
  const apiBase = props.apiBase ?? SAMPLE2_API_BASE;
  const [data, setData] = useState<ContextCardData | null>(props.initialData ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [streamName, setStreamName] = useState<string>(
    props.initialData?.streamName ?? SAMPLE2_DEFAULT_CONTEXT_CARD.streamName,
  );
  const [peers, setPeers] = useState<readonly BotRuntimeRow[]>(
    props.initialData?.peers ?? SAMPLE2_DEFAULT_CONTEXT_CARD.peers,
  );
  const [assignOpen, setAssignOpen] = useState(false);
  const [selectedStreamId, setSelectedStreamId] = useState<string>(props.initialData?.streamId ?? "");
  const [assignBusy, setAssignBusy] = useState(false);
  const [assignError, setAssignError] = useState<string | null>(null);
  const [activePeerId, setActivePeerId] = useState<string | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (props.initialData) {
      setData(props.initialData);
      setStreamName(props.initialData.streamName);
      setPeers(props.initialData.peers);
    }
  }, [props.initialData]);

  useEffect(() => {
    if (props.initialData) return;
    let cancelled = false;
    setLoadError(null);
    sample2FetchJson<ContextCardData>(sample2ContextCardUrl(apiBase, props.sessionUid))
      .then((next) => {
        if (cancelled) return;
        setData(next);
        setStreamName(next.streamName);
        setPeers(next.peers);
      })
      .catch(() => {
        if (!cancelled) setLoadError("上下文卡读取失败");
      });
    return () => {
      cancelled = true;
    };
  }, [apiBase, props.sessionUid, props.initialData]);

  if (!data) {
    return (
      <section data-testid="context-card" className={props.className} style={{ ...(props.style ?? {}), fontSize: 15 }}>
        <style>{CONTEXT_CARD_CSS}</style>
        {loadError ?? <span data-testid="context-card-loading" style={{ fontSize: 15 }}>正在读取上下文卡…</span>}
      </section>
    );
  }

  const streamChoices = props.streams ?? data.availableStreams ?? SAMPLE2_DEFAULT_STREAMS;
  const runtimeOptions: readonly RuntimeOption[] =
    data.availableTargets !== undefined
      ? data.availableTargets
      : props.initialData
        ? SAMPLE2_DEFAULT_RUNTIME_OPTIONS
        : [];
  const bot = data.bot;
  const botStatus = botStatusMeta(bot.status);

  const openAssign = (): void => {
    setSelectedStreamId(data.streamId);
    setAssignError(null);
    setAssignOpen(true);
  };

  const confirmAssign = async (): Promise<void> => {
    if (assignBusy || !selectedStreamId) return;
    setAssignBusy(true);
    setAssignError(null);
    try {
      const result = await sample2PostJson<ContextAssignStreamResult>(
        apiBase,
        "/context-card/assign-stream",
        { sessionUid: props.sessionUid, streamId: selectedStreamId },
      );
      const chosen = streamChoices.find((item) => item.streamId === selectedStreamId);
      setStreamName(result?.streamName || chosen?.streamName || streamName);
      setAssignOpen(false);
    } catch {
      setAssignError("更改未成功，请稍后再试");
    } finally {
      setAssignBusy(false);
    }
  };

  const handleApplied = (updated: readonly BotRuntimeRow[]): void => {
    setPeers((prev) =>
      prev.map((peer) => {
        const found = updated.find((item) => item.botId === peer.botId || item.sessionUid === peer.sessionUid);
        return found ? { ...peer, ...found } : peer;
      }),
    );
    setNotice("运行位置已更新");
  };

  return (
    <section data-testid="context-card" className={props.className} style={{ ...(props.style ?? {}), fontSize: 15 }}>
      <style>{CONTEXT_CARD_CSS}</style>
      <div data-testid="context-card-session-title" style={{ fontSize: 15, color: "#6b7280" }}>
        {props.sessionTitle || data.sessionTitle || ""}
      </div>

      <div data-testid="context-card-line1" style={{ display: "flex", alignItems: "center", gap: 4 }}>
        <span style={{ fontSize: 15 }}>所属项目：{data.projectName} / </span>
        <strong data-testid="context-card-stream-name" style={{ fontSize: 15 }}>{streamName}</strong>
        <button type="button" data-testid="context-card-change-stream" onClick={openAssign} style={{ fontSize: 15 }}>
          更改
        </button>
      </div>

      {assignOpen ? (
        <div data-testid="assign-stream-dialog" role="dialog" aria-label="更改所属工作线" style={{ fontSize: 15 }}>
          <div data-testid="assign-stream-col-projects" style={{ display: "inline-block", verticalAlign: "top", minWidth: 120, fontSize: 15 }}>
            <div style={{ fontWeight: 600, fontSize: 15 }}>{data.projectName}</div>
            <div style={{ color: "#6b7280", fontSize: 15 }}>项目</div>
          </div>
          <div data-testid="assign-stream-col-streams" style={{ display: "inline-block", verticalAlign: "top", marginLeft: 12 }}>
            {streamChoices.map((stream) => (
              <button
                key={stream.streamId}
                type="button"
                data-testid={`assign-stream-option-${stream.streamId}`}
                aria-pressed={selectedStreamId === stream.streamId}
                style={{
                  display: "block",
                  fontSize: 15,
                  fontWeight: selectedStreamId === stream.streamId ? 700 : 400,
                }}
                onClick={() => setSelectedStreamId(stream.streamId)}
              >
                {stream.streamName}
              </button>
            ))}
          </div>
          <div style={{ marginTop: 6, fontSize: 15 }}>
            <button type="button" data-testid="assign-stream-confirm" disabled={assignBusy} onClick={() => void confirmAssign()} style={{ fontSize: 15 }}>
              确认
            </button>
            <button type="button" onClick={() => setAssignOpen(false)} style={{ fontSize: 15 }}>
              取消
            </button>
            {assignError ? <span style={{ color: "#b91c1c", fontSize: 15 }}>{assignError}</span> : null}
          </div>
        </div>
      ) : null}

      <div data-testid="context-card-line2" style={{ fontSize: 15 }}>
        <span style={{ fontSize: 15 }}>
          本会话伙伴：{bot.name} · {bot.deviceLabel} · {bot.agentLabel} · {bot.modelLabel}
        </span>
        <span data-testid="context-card-bot-source" style={{ color: "#6b7280", fontSize: 15, marginLeft: 6 }}>
          {bot.runtimeSourceLabel}
        </span>
        <span className="sf-steering-dot" style={{ background: botStatus.color, marginLeft: 6 }} />
      </div>

      <div style={{ display: "flex", gap: 6, margin: "6px 0" }}>
        <button type="button" data-testid="context-card-quick-create" onClick={() => setQuickOpen(true)} style={{ fontSize: 15 }}>
          + 就这个项目新建伙伴
        </button>
        <button type="button" data-testid="context-card-batch-runtime" onClick={() => setBatchOpen(true)} style={{ fontSize: 15 }}>
          批量调整运行位置
        </button>
      </div>

      <div data-testid="context-card-peers-title" style={{ fontWeight: 600, fontSize: 15 }}>
        同项目伙伴（{peers.length}）
      </div>
      <div data-testid="context-card-peers">
        {peers.map((peer) => {
          const meta = botStatusMeta(peer.status);
          return (
            <div key={peer.botId} data-testid={`context-peer-${peer.botId}`} style={{ padding: "4px 0" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <HelmetAvatar color={peer.helmetColor} name={peer.name} />
                <span style={{ fontSize: 15 }}>{peer.name}</span>
                <span style={{ color: "#6b7280", fontSize: 15 }}>
                  {peer.deviceLabel} · {peer.agentLabel}
                </span>
                <button
                  type="button"
                  data-testid={`peer-status-${peer.botId}`}
                  data-status={peer.status}
                  aria-label={`${peer.name} 状态`}
                  onClick={() => setActivePeerId((prev) => (prev === peer.botId ? null : peer.botId))}
                  style={{ color: meta.color, border: 0, background: "transparent", cursor: "pointer", fontSize: 15 }}
                >
                  <span className="sf-steering-dot" style={{ background: meta.color, marginRight: 4 }} />
                  {meta.label}
                </button>
                <span data-testid={`peer-source-${peer.botId}`} style={{ color: "#6b7280", fontSize: 15 }}>
                  {peer.runtimeSourceLabel}
                </span>
              </div>
              {activePeerId === peer.botId ? (
                <div data-testid="peer-status-bubble" role="tooltip" className="sf-context-peer-bubble" style={{ marginTop: 4, fontSize: 15 }}>
                  <div style={{ fontSize: 15 }}>模型：{peer.modelLabel}</div>
                  <div style={{ fontSize: 15 }}>运行位置继承自：{peer.runtimeSourceLabel}</div>
                  <div style={{ fontSize: 15 }}>当前任务：{peer.currentTaskText || "暂无"}</div>
                  <button
                    type="button"
                    data-testid="peer-status-open-environment"
                    onClick={() => props.onOpenRuntimeEnvironment?.(peer)}
                    style={{ fontSize: 15 }}
                  >
                    查看运行环境
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {notice ? (
        <div data-testid="context-card-notice" style={{ color: "#0f7350", fontSize: 15 }}>
          {notice}
        </div>
      ) : null}

      <QuickCreateBotModal
        open={quickOpen}
        projectKey={data.projectKey}
        apiBase={apiBase}
        initialOptions={runtimeOptions}
        onClose={() => setQuickOpen(false)}
        onCreated={(created) => {
          setPeers((prev) => [...prev, created]);
          setNotice(`${created.name} 已加入同项目伙伴`);
        }}
      />
      <BatchRuntimeDialog
        open={batchOpen}
        onClose={() => setBatchOpen(false)}
        peers={peers}
        apiBase={apiBase}
        options={runtimeOptions}
        onApplied={handleApplied}
      />
    </section>
  );
}
