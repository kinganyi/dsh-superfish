import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BotEnhancementsClient,
  N1BotMemoryBucketGroup,
  N1BotMemoryBucketItem,
  N1BotMemoryBuckets,
} from "../../../shared/n1-bot-overview-contract.ts";
import type { W3PartnerClient, W3PartnerMemoryBuckets } from "./w3-partner-client.ts";
import { W3MemoryBucketsView } from "./w3-memory-buckets.tsx";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import { SfLoading } from "../../components/SfLoading.tsx";

export type BucketForget = {
  readonly confirmId: string | null;
  readonly forgetting: boolean;
  readonly externalBusy: boolean;
  readonly error: string | null;
  readonly ask: (memoryId: string) => void;
  readonly cancel: () => void;
  readonly confirm: (memoryId: string) => void;
  readonly setForgetButton: (memoryId: string, node: HTMLButtonElement | null) => void;
  readonly setCancelButton: (node: HTMLButtonElement | null) => void;
};

function BucketItems({ items, shared = false, scopeLabel = "", forget }: {
  items: readonly N1BotMemoryBucketItem[];
  shared?: boolean;
  scopeLabel?: string;
  forget?: BucketForget;
}) {
  return <div className="n1e-items">
    {items.map((item) => <article className="n1e-item" key={item.entryId}>
      <div className="n1e-item-head">
        <strong>{item.title}</strong>
        <span className="n1e-kind">{item.kindLabel}</span>
        {item.pinned && <span className="n1e-pin">已置顶</span>}
      </div>
      <p>{item.excerpt}</p>
      <time dateTime={item.updatedAt}>{item.updatedAt}</time>
      {forget && forget.confirmId !== item.entryId && <button type="button" className="sf-btn sf-btn-sm"
        ref={node => { forget.setForgetButton(item.entryId, node); }}
        disabled={forget.forgetting || forget.externalBusy} onClick={() => forget.ask(item.entryId)}>遗忘</button>}
      {forget && forget.confirmId === item.entryId && <div role="group" aria-label="确认遗忘" className="n1e-confirm" data-sf-local-escape="" style={{ fontSize: 15 }}
        onKeyDown={event => {
          if (event.key === "Escape" && !forget.forgetting) {
            event.stopPropagation();
            event.preventDefault();
            forget.cancel();
          }
        }}>
        <p>{shared
          ? `这是${scopeLabel ? `「${scopeLabel}」的` : ""}共享记忆。遗忘后，项目里的其他伙伴也无法再使用它。`
          : "遗忘后，这位伙伴将不再使用这条记忆。"}</p>
        {forget.error && <p role="alert">{forget.error}</p>}
        <div className="n1e-actions">
          <button type="button" className="sf-btn" ref={forget.setCancelButton} disabled={forget.forgetting} onClick={forget.cancel}>取消</button>
          <button type="button" className="sf-btn sf-btn-danger" disabled={forget.forgetting || forget.externalBusy} onClick={() => forget.confirm(item.entryId)}>{forget.forgetting ? <SfLoading variant="compact" label="正在遗忘…" /> : "确认遗忘"}</button>
        </div>
      </div>}
    </article>)}
  </div>;
}

function BucketGroups({ groups, emptyText, shared = false, forget }: {
  groups: readonly N1BotMemoryBucketGroup[];
  emptyText: string;
  shared?: boolean;
  forget?: BucketForget;
}) {
  if (groups.length === 0) return <p className="n1e-empty">{emptyText}</p>;
  return <div className="n1e-groups">
    {groups.map((group) => <div className="n1e-group" key={group.projectId}>
      <h5 className="n1e-group-title">{group.projectName} <span className="n1e-count">{group.items.length} 条</span></h5>
      {group.items.length > 0
        ? <BucketItems items={group.items} shared={shared} scopeLabel={group.projectName} forget={forget} />
        : <p className="n1e-empty">这个项目暂无这一类的记忆。</p>}
    </div>)}
  </div>;
}

type State = {
  botId: string;
  status: "loading" | "ready" | "failed";
  data?: N1BotMemoryBuckets;
  w3?: W3PartnerMemoryBuckets;
  mode?: "legacy" | "w3";
};

/** 伙伴详情内的伙伴记忆分区：① 自身长期记忆 ② 参与项目的共享记忆（按项目）③ 在该项目中的个人记忆。 */
export function MemoryBucketsSection({ botId, client, w3Client, onIndex, onForgetMemory, onMemoryChanged, externalBusy = false, onCloseBot }: {
  botId: string;
  client: BotEnhancementsClient;
  w3Client?: W3PartnerClient;
  onIndex?: (records: W3PartnerMemoryBuckets | undefined) => void;
  onForgetMemory?: (memoryId: string) => Promise<boolean | void>;
  onMemoryChanged?: () => void;
  externalBusy?: boolean;
  onCloseBot?: () => void;
}) {
  const sequence = useRef(0);
  const navigate = useSuperfishNavigator();
  const goBindProject = () => {
    onCloseBot?.();
    navigate.navigate({ type: "project", key: "", view: "sessions", botId });
  };
  const [state, setState] = useState<State>({ botId, status: "loading" });
  useEffect(() => { onIndex?.(state.botId === botId ? state.w3 : undefined); }, [botId, onIndex, state.w3, state.botId]);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const [forgetError, setForgetError] = useState<string | null>(null);
  const forgetBtnRefs = useRef(new Map<string, HTMLButtonElement>());
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusId = useRef<string | null>(null);
  const wasConfirming = useRef<string | null>(null);
  const setForgetButton = useCallback((memoryId: string, node: HTMLButtonElement | null) => {
    if (node) forgetBtnRefs.current.set(memoryId, node);
    else forgetBtnRefs.current.delete(memoryId);
  }, []);
  const setCancelButton = useCallback((node: HTMLButtonElement | null) => { cancelBtnRef.current = node; }, []);
  const load = useCallback(async () => {
    const request = ++sequence.current;
    setState(previous => previous.botId === botId && previous.mode === "w3"
      ? previous : { botId, status: "loading" });
    if (w3Client) {
      try {
        const w3 = await w3Client.getMemoryBuckets(botId);
        if (request === sequence.current) setState({ botId, status: "ready", mode: "w3", w3 });
        return;
      } catch {
        // W3 routes not mounted (older host) → fall through to the legacy three-bucket read.
      }
    }
    try {
      const data = await client.getBotMemoryBuckets(botId);
      if (request === sequence.current) setState({ botId, status: "ready", mode: "legacy", data });
    } catch {
      if (request === sequence.current) setState({ botId, status: "failed" });
    }
  }, [botId, client, w3Client]);
  useEffect(() => {
    void load();
    return () => { sequence.current++; };
  }, [load]);
  useEffect(() => {
    setConfirmId(null);
    setForgetError(null);
    setForgetting(false);
  }, [botId]);
  useEffect(() => {
    if (confirmId !== null) {
      cancelBtnRef.current?.focus();
    } else if (wasConfirming.current !== null && restoreFocusId.current !== null) {
      const button = forgetBtnRefs.current.get(restoreFocusId.current);
      restoreFocusId.current = null;
      if (button && button.isConnected) button.focus();
    }
    wasConfirming.current = confirmId;
  }, [confirmId]);

  const current: State = state.botId === botId ? state : { botId, status: "loading" };
  const data = current.status === "ready" ? current.data : undefined;

  function askForget(memoryId: string) {
    if (externalBusy || forgetting) return;
    setForgetError(null);
    setConfirmId(memoryId);
  }

  function cancelForget() {
    if (forgetting) return;
    restoreFocusId.current = confirmId;
    setConfirmId(null);
    setForgetError(null);
  }

  async function confirmForget(memoryId: string) {
    if (!onForgetMemory || forgetting || externalBusy) return;
    setForgetting(true);
    setForgetError(null);
    try {
      const ok = await onForgetMemory(memoryId);
      if (ok === false) return;
      setConfirmId(null);
      await load();
    } catch (error) {
      const detail = error instanceof Error && error.message.trim() ? error.message.trim() : "";
      setForgetError(detail ? `未能遗忘：${detail}` : "未能遗忘，请重试");
    } finally {
      setForgetting(false);
    }
  }

  const forget: BucketForget | undefined = onForgetMemory
    ? { confirmId, forgetting, externalBusy, error: forgetError, ask: askForget, cancel: cancelForget, confirm: memoryId => { void confirmForget(memoryId); }, setForgetButton, setCancelButton }
    : undefined;
  if (current.status === "ready" && current.mode === "w3" && current.w3 && w3Client) {
    return <W3MemoryBucketsView botId={botId} data={current.w3} client={w3Client} reload={async () => {
      onMemoryChanged?.();
      await load();
    }}
      externalBusy={externalBusy} forget={forget} onCloseBot={onCloseBot} />;
  }
  return <section className="n1e-section" aria-label="伙伴记忆" style={{ fontSize: 15 }}>
    <h3 className="n1e-title">伙伴记忆</h3>
    {current.status === "loading" && <div className="n1e-empty"><SfLoading variant="block" label="正在读取三类记忆…" /></div>}
    {current.status === "failed" && <div role="alert" className="n1e-error">
      三类记忆读取失败
      <button type="button" className="sf-btn sf-btn-sm" aria-label="重试读取三类记忆" onClick={() => void load()}>重试</button>
    </div>}
    {data && <>
      <div className="n1e-block">
        <h4 className="n1e-subtitle">自身长期记忆 <span className="n1e-count">{data.longTerm.length} 条</span></h4>
        {data.longTerm.length > 0 ? <BucketItems items={data.longTerm} forget={forget} /> : <p className="n1e-empty">还没有自身长期记忆。</p>}
        {data.longTermTruncated && <p className="n1e-note">自身长期记忆已达到单次读取上限（200 条），可能还有未显示的条目。</p>}
      </div>
      <div className="n1e-block">
        <h4 className="n1e-subtitle">参与项目的共享记忆</h4>
        <BucketGroups groups={data.projectShared} emptyText="还没有参与任何项目，暂无共享记忆。" />
        {data.truncated && <p className="n1e-note">项目共享记忆超出单次读取上限，当前只展示已读到的部分。</p>}
      </div>
      <div className="n1e-block">
        <h4 className="n1e-subtitle">在该项目中的个人记忆</h4>
        {data.personalMemoryModelSupported
          ? <><BucketGroups groups={data.projectPersonal} emptyText="还没有参与任何项目，暂无个人项目记忆。" forget={forget} />
            {data.personalMemoryModelNote && <p className="n1e-note">{data.personalMemoryModelNote}</p>}</>
          : <p className="n1e-note">{data.personalMemoryModelNote || "当前记忆库尚未区分项目内个人记忆与全员共享记忆，项目内记忆统一归入上方共享记忆展示"}</p>}
      </div>
      {data.projectShared.length === 0 && data.projectPersonal.length === 0 && <div className="n1e-empty" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <p className="n1e-empty" style={{ margin: 0 }}>暂未参与项目</p>
        <button type="button" className="sf-btn sf-btn-sm" onClick={goBindProject}>前往项目绑定会话</button>
      </div>}
    </>}
  </section>;
}
