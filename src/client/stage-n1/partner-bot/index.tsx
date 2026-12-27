import { useCallback, useEffect, useRef, useState } from "react";
import type { N1BotDetail, N1BotMemoryItem, N1BotSummary, StageN1BotPageProps } from "../../../shared/stage-n1-contracts.ts";
import type { BotEnhancementsClient } from "../../../shared/n1-bot-overview-contract.ts";
import { Avatar, Icon, Identity, Sessions, Skills, type ProfileDraft } from "./sections.tsx";
import { partnerStyles } from "./styles.ts";
import { createBotEnhancementsClient } from "./bot-enhancements-client.ts";
import { BotFunctionsSection } from "./function-lifecycle.tsx";
import { MemoryBucketsSection } from "./memory-buckets.tsx";
import { createW3PartnerClient, type W3PartnerClient, type W3PartnerCreateResult, type W3PartnerMemoryCount } from "./w3-partner-client.ts";
import { W3PartnerCreateDialog } from "./w3-partner-create-dialog.tsx";

// Keep the last successful read during revalidation, never across identities.
function useResource<T>(read: () => Promise<T>) {
  const sequence = useRef(0);
  const [state, setState] = useState<{
    read: typeof read; data?: T; status: "loading" | "ready" | "failed";
  }>({ read, status: "loading" });

  const refresh = useCallback(async (confirmed?: T) => {
    const request = ++sequence.current;
    setState(prev => ({ read, status: "loading", data: confirmed ?? (prev.read === read ? prev.data : undefined) }));
    try {
      const data = await read();
      if (request === sequence.current) setState({ read, data, status: "ready" });
    } catch {
      if (request === sequence.current) setState(prev => ({ ...prev, status: "failed" }));
    }
  }, [read]);

  useEffect(() => {
    void refresh();
    return () => { sequence.current++; };
  }, [refresh]);
  const current = state.read === read;
  return { data: current ? state.data : undefined, status: current ? state.status : "loading", refresh };
}

function Retry({ message, retry }: { message: string; retry: () => void }) {
  return <div className="n1b-feedback" role="alert">
    {message}<button type="button" onClick={retry}>重试</button>
  </div>;
}

function matches(bot: Pick<N1BotSummary, "name" | "tagline">, query: string) {
  return bot.name.toLowerCase().includes(query) || bot.tagline.toLowerCase().includes(query);
}

export type PartnerBotPageProps = StageN1BotPageProps & { enhancementsClient?: BotEnhancementsClient; w3Client?: W3PartnerClient };

export function PartnerBotPage(props: PartnerBotPageProps) {
  const { client } = props;
  const [fallbackEnhancements] = useState(() => createBotEnhancementsClient());
  const enhancementsClient = props.enhancementsClient ?? fallbackEnhancements;
  const [fallbackW3] = useState(() => createW3PartnerClient());
  const w3Client = props.w3Client ?? fallbackW3;
  const list = useResource(useCallback(() => client.listBotSummaries(), [client]));
  const [selection, select] = useState<string>();
  const [search, setSearch] = useState("");
  const [writing, setWriting] = useState(false);
  const [drafts, setDrafts] = useState(() => new Map<string, ProfileDraft>());
  const [createOpen, setCreateOpen] = useState(false);
  const [createdNotice, setCreatedNotice] = useState("");
  const [memoryCounts, setMemoryCounts] = useState<Record<string, number> | null>(null);
  const query = search.trim().toLowerCase();
  const visible = list.data?.filter(bot => matches(bot, query)) ?? [];
  const active = visible.find(bot => bot.botId === selection) ?? visible[0];

  // A new client can represent another data source with overlapping ids.
  useEffect(() => {
    setDrafts(prev => prev.size ? new Map() : prev);
  }, [client]);
  useEffect(() => {
    let cancelled = false;
    w3Client.getMemoryCounts()
      .then((counts: readonly W3PartnerMemoryCount[]) => {
        if (!cancelled) setMemoryCounts(Object.fromEntries(counts.map((count) => [count.botId, count.totalCount])));
      })
      .catch(() => { /* older hosts: keep the server-reported summary count */ });
    return () => { cancelled = true; };
  }, [w3Client, list.data]);

  function changeDraft(botId: string, draft?: ProfileDraft) {
    setDrafts(prev => {
      const next = new Map(prev);
      if (draft) next.set(botId, draft);
      else next.delete(botId);
      return next;
    });
  }

  function committed(bot: N1BotDetail) {
    // A rename can remove the very result being edited from the search.
    select(bot.botId);
    if (!matches(bot, query)) setSearch("");
    void list.refresh();
  }

  function created(result: W3PartnerCreateResult) {
    setCreatedNotice(`已创建伙伴「${result.name}」`);
    setSearch("");
    select(result.botId);
    void list.refresh();
  }

  return <div className="n1b-page">
    <style>{partnerStyles}</style>
    <div className="n1b-pagehead">
      <button type="button" onClick={() => setCreateOpen(true)}>新建伙伴</button>
      {createdNotice && <span role="status">{createdNotice}</span>}
    </div>
    <div className="n1b-layout">
      <aside className="n1b-directory" aria-label="伙伴名录">
        <h2>伙伴{list.data && <span className="n1b-count">{visible.length}</span>}</h2>
        <label className="n1b-search">
          <Icon name="search" />
          <input type="search" aria-label="搜索伙伴" placeholder="搜索名字或定位" value={search}
            disabled={writing} onChange={event => setSearch(event.currentTarget.value)} />
        </label>
        {list.status === "failed" && <Retry message={list.data ? "名录刷新失败" : "无法读取伙伴名录"} retry={() => void list.refresh()} />}
        {list.status === "loading" && !list.data && <p className="n1b-empty" role="status">正在读取伙伴名录…</p>}
        {list.data && visible.length === 0 && <div className="n1b-empty" role="status">
          {list.data.length ? <>没有匹配的伙伴<button type="button" onClick={() => setSearch("")}>清空搜索</button></> : "还没有伙伴"}
        </div>}
        <div className="n1b-roster" aria-busy={list.status === "loading"}>
          {visible.map(bot => <button key={bot.botId} type="button" className="n1b-person"
            disabled={writing} aria-pressed={active?.botId === bot.botId} onClick={() => select(bot.botId)}>
            <Avatar bot={bot} />
            <span className="n1b-summary">
              <strong title={bot.name}>{bot.name}</strong>
              {bot.tagline && <span title={bot.tagline}>{bot.tagline}</span>}
              <span>职能 {bot.skillCount} · 记忆 {memoryCounts?.[bot.botId] ?? bot.memoryCount}</span>
            </span>
          </button>)}
        </div>
      </aside>
      {active ? <Partner key={active.botId} {...props} enhancementsClient={enhancementsClient} w3Client={w3Client} botId={active.botId}
        draft={drafts.get(active.botId)} onDraft={draft => changeDraft(active.botId, draft)}
        onWriting={setWriting} onCommit={committed} /> :
        <div className="n1b-blank">
          {list.data && <><Icon name="person" /><p>{list.data.length ? "换个名字或定位试试" : "在项目中添加伙伴后，就能在这里查看它的资料。"}</p></>}
      </div>}
    </div>
    <W3PartnerCreateDialog open={createOpen} client={w3Client} onClose={() => setCreateOpen(false)} onCreated={created} />
  </div>;
}

type PartnerProps = StageN1BotPageProps & {
  botId: string;
  enhancementsClient: BotEnhancementsClient;
  w3Client: W3PartnerClient;
  draft?: ProfileDraft;
  onDraft: (draft?: ProfileDraft) => void;
  onWriting: (writing: boolean) => void;
  onCommit: (detail: N1BotDetail) => void;
};

function Partner({ client, openSession, botId, enhancementsClient, w3Client, draft, onDraft, onWriting, onCommit }: PartnerProps) {
  const detail = useResource(useCallback(async () => {
    const result = await client.getBotDetail(botId);
    if (result.botId !== botId) throw new Error("伙伴资料不匹配");
    return result;
  }, [client, botId]));
  const [pending, setPending] = useState<"profile" | "memory">();
  const pendingRef = useRef<"profile" | "memory" | undefined>(undefined);
  const [notice, setNotice] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; onWriting(false); };
  }, [onWriting]);

  const bot = detail.data;
  if (!bot) return <div className="n1b-blank">
    {detail.status === "failed" ? <Retry message="无法读取伙伴详情" retry={() => void detail.refresh()} /> :
      <p role="status">正在读取伙伴详情…</p>}
  </div>;

  // Only retry a failed read after a successful write, never replay the write.
  async function commit(kind: "profile" | "memory", write: () => Promise<N1BotDetail>): Promise<boolean> {
    if (pendingRef.current) return false;
    pendingRef.current = kind;
    setPending(kind);
    onWriting(true);
    setNotice("");
    try {
      const confirmed = await write();
      if (!mounted.current) return false;
      if (kind === "profile") onDraft();
      setNotice(kind === "profile" ? "资料已保存" : "已遗忘这条记忆");
      onCommit(confirmed);
      void detail.refresh(confirmed);
      return true;
    } finally {
      pendingRef.current = undefined;
      if (mounted.current) {
        onWriting(false);
        setPending(undefined);
      }
    }
  }

  const disabled = !!pending || detail.status !== "ready";
  return <div className="n1b-detail">
    <Identity bot={bot} draft={draft} disabled={disabled} saving={pending === "profile"}
      change={value => { setNotice(""); onDraft(value); }}
      save={input => commit("profile", () => client.updateBotProfile(botId, input)).then(() => undefined)} />
    <div className="n1b-notices">
      {notice && <span role="status">{notice}</span>}
      {detail.status === "failed" && <Retry message="详情刷新失败" retry={() => void detail.refresh()} />}
    </div>
    <div className="n1b-work">
      <Skills skills={bot.skills} />
      <Sessions sessions={bot.activeSessions} openSession={openSession} />
    </div>
    <div className="n1b-enhance">
      <MemoryBucketsSection botId={botId} client={enhancementsClient} w3Client={w3Client}
        externalBusy={!!pending}
        onForgetMemory={memoryId => commit("memory", async () => {
          await client.forgetBotMemory(botId, memoryId);
          const keep = (item: N1BotMemoryItem) => item.id !== memoryId;
          return { ...bot, longTermMemories: bot.longTermMemories.filter(keep), projectMemories: bot.projectMemories.filter(keep) };
        })}
        onMemoryChanged={() => setNotice("已遗忘这条记忆")} />
      <BotFunctionsSection botId={botId} client={enhancementsClient} />
    </div>
  </div>;
}

export default PartnerBotPage;
