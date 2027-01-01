import { useStudio } from "../../atelier/studioContext.ts";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import type { N1BotDetail, N1BotMemoryItem, N1BotSummary, StageN1BotPageProps } from "../../../shared/stage-n1-contracts.ts";
import type { BotEnhancementsClient } from "../../../shared/n1-bot-overview-contract.ts";
import { Avatar, Icon, Identity, Sessions, Skills, type ProfileDraft } from "./sections.tsx";
import { partnerStyles } from "./styles.ts";
import { createBotEnhancementsClient } from "./bot-enhancements-client.ts";
import { BotFunctionsSection } from "./function-lifecycle.tsx";
import { MemoryBucketsSection } from "./memory-buckets.tsx";
import { createW3PartnerClient, type W3PartnerClient, type W3PartnerCreateResult, type W3PartnerMemoryCount } from "./w3-partner-client.ts";
import { W3PartnerCreateDialog } from "./w3-partner-create-dialog.tsx";
import { Reef } from "./portfolio.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { Stamp } from "../../atelier/Print.tsx";
import { FunctionLibrary } from "./FunctionLibrary.tsx";
import { galleryStyle } from "./galleryStyle.ts";
import { SUBNAV_STYLES, SUBNAV_TAB_ICON_SIZE } from "../../styles/subnav.ts";
const rooms = { functions:"已挂载职能", sessions:"项目会话", memory:"记忆", identity:"伙伴资料" };
type Room = keyof typeof rooms;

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
    {message}<button type="button" className="sf-btn sf-btn-sm" onClick={retry}>重试</button>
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
  const visit = useStudio()?.visit;
  const [selection, select] = useState<string>();
  const [forBot,targetBot]=useState<string>();
  const [library,showLibrary] = useState(false);
  const [room,openRoom] = useState<Room>("functions");
  const [search, setSearch] = useState("");
  const [writing, setWriting] = useState(false);
  const [drafts, setDrafts] = useState(() => new Map<string, ProfileDraft>());
  const [createOpen, setCreateOpen] = useState(false);
  const [createdNotice, setCreatedNotice] = useState("");
  const [memoryCounts, setMemoryCounts] = useState<Record<string, number> | null>(null);
  const handled = useRef<typeof visit>(undefined);
  useEffect(() => {
    if (!visit || visit === handled.current || !list.data || writing) return;
    handled.current = visit;
    if (!list.data.some(bot=>bot.botId===visit.botId)) {
      setCreatedNotice("名录中已找不到这位伙伴。");
      return;
    }
    setSearch("");
    showLibrary(false);
    targetBot(undefined);
    const requested = visit.room;
    openRoom(requested === "functions" || requested === "memory" || requested === "identity" ? requested : "sessions");
    select(visit.botId);
  }, [visit, list.data, writing]);
  const query = search.trim().toLowerCase();
  const visible = list.data?.filter(bot => matches(bot, query)) ?? [];
  const active = list.data?.find(bot=>bot.botId===selection);
  useEffect(() => {
    if (!createdNotice) return;
    const timer = window.setTimeout(() => setCreatedNotice(""), 3400);
    return () => window.clearTimeout(timer);
  }, [createdNotice]);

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
    select(result.botId); openRoom("identity");
    void list.refresh();
  }

  return <div className="n1b-page crew-gallery">
    <style>{SUBNAV_STYLES}{partnerStyles}{galleryStyle}</style>
    {createdNotice && <div className="n1b-toast" role="status">{createdNotice}</div>}
    <header className="crew-bar sf-subnav-bar">
      <button type="button" className="sf-subnav-tab" aria-pressed={!library} onClick={()=>{targetBot(undefined);showLibrary(false)}}><Stamp size={SUBNAV_TAB_ICON_SIZE} name="bot"/>伙伴</button>
      <button type="button" className="sf-subnav-tab" aria-pressed={library} onClick={()=>{targetBot(undefined);select(undefined);showLibrary(true);}}><Stamp size={SUBNAV_TAB_ICON_SIZE} name="knowledge"/>职能库</button>
      <span className="sf-subnav-spacer"/>
      {!library && <><label className="n1b-search"><Icon name="search"/><input type="search" aria-label="搜索伙伴" placeholder="搜索名字或定位" value={search} onChange={e=>setSearch(e.target.value)}/></label>
        <button type="button" className="sf-btn sf-btn-primary" onClick={()=>setCreateOpen(true)}><Icon name="add"/>新建伙伴</button></>}
    </header>
    {list.status==="failed" && <Retry message="无法读取伙伴名录" retry={()=>void list.refresh()} />}
    {library ? <FunctionLibrary client={enhancementsClient} members={list.data??[]} changed={()=>void list.refresh()}
      recipient={list.data?.find(b=>b.botId===forBot)} clearRecipient={()=>targetBot(undefined)}
      onReturnToBot={botId=>{targetBot(undefined);showLibrary(false);select(botId);openRoom("functions");void list.refresh()}}
      inspect={id=>{targetBot(undefined);showLibrary(false);select(id);openRoom("functions")}}/> :
    <section className="crew-stage" aria-label="伙伴名录">
      <div className="crew-water"><Reef/></div>
      {list.status==="loading"&&!list.data&&<SfLoading variant="block" label="正在读取伙伴名录…" />}
      {list.data && !visible.length && <p role="status">{list.data.length?<><span>没有匹配的伙伴</span> <button type="button" className="sf-btn sf-btn-sm" onClick={()=>setSearch("")}>清空搜索</button></>:<><span>还没有伙伴</span> <button type="button" className="sf-btn sf-btn-sm" onClick={()=>setCreateOpen(true)}>创建第一位伙伴</button></>}</p>}
      <div className="crew-line">
      {visible.map((bot,i)=><article key={bot.botId}>
        <button type="button" className="crew-open" disabled={writing} onClick={()=>{select(bot.botId);openRoom("functions")}} title={"查看"+bot.name+"的职能装配"}>
          <span className="crew-print" style={{ animationDelay: (i%5)*70+"ms", "--crew-phase": `-${((i%7)*0.4).toFixed(1)}s` } as CSSProperties}><Avatar bot={bot}/></span>
          <strong>{bot.name}{drafts.has(bot.botId)&&<span style={{ fontSize: 15, fontWeight: 500, lineHeight: "22px" }}> · 草稿</span>}</strong>
          <span>{bot.tagline || "职能 "+bot.skillCount}</span>
        </button>
        <div className="crew-options" role="group" aria-label={bot.name+" 快捷入口"}>
          {(Object.keys(rooms) as Room[]).map(key=><button type="button" className="crew-cell-btn" key={key} disabled={writing} aria-label={bot.name+" · "+rooms[key]} onClick={()=>{select(bot.botId);openRoom(key)}}>
            {key==="functions"?"职能 "+bot.skillCount:key==="memory"?"记忆 "+(memoryCounts?.[bot.botId]??bot.memoryCount):key==="sessions"?"会话":"资料"}
          </button>)}
        </div>
      </article>)}
      </div>
    </section>}
    {active && <SfDialog layoutKind="workspace" open className="crew-popup" width={900} title={active.name} onRequestClose={()=>!writing} onClose={()=>select(undefined)}>
      <div className="n1b-page crew-room">
        <aside className="crew-pass">
          <div className="crew-bust" role="group" aria-label="伙伴头像"><Reef/><Avatar bot={active}/></div>
          <nav aria-label="伙伴功能">{(Object.keys(rooms) as Room[]).map(key=><button type="button" className="sf-btn sf-btn-ghost" key={key} disabled={writing} aria-pressed={room===key} onClick={()=>openRoom(key)}><Stamp size={21} name={key==="functions"?"journal":key==="memory"?"knowledge":key==="identity"?"bot":"letter"}/>{rooms[key]}</button>)}</nav>
        </aside>
        <Partner key={active.botId} {...props} room={room} chooseFunction={()=>{targetBot(active.botId);select(undefined);showLibrary(true)}} enhancementsClient={enhancementsClient} w3Client={w3Client} botId={active.botId}
          draft={drafts.get(active.botId)} onDraft={draft=>changeDraft(active.botId,draft)} onCloseBot={()=>select(undefined)}
          onWriting={setWriting} onCommit={committed} onListChanged={()=>void list.refresh()} />
      </div>
    </SfDialog>}
    <W3PartnerCreateDialog open={createOpen} client={w3Client} onClose={() => setCreateOpen(false)} onCreated={created} />
  </div>;
}

type PartnerProps = StageN1BotPageProps & {
  room: Room;
  chooseFunction:()=>void;
  botId: string;
  enhancementsClient: BotEnhancementsClient;
  w3Client: W3PartnerClient;
  draft?: ProfileDraft;
  onDraft: (draft?: ProfileDraft) => void;
  onWriting: (writing: boolean) => void;
  onCommit: (detail: N1BotDetail) => void;
  onListChanged: () => void;
  /** 关掉伙伴详情弹窗（空态一键直达项目会话前先退出当前窗）。 */
  onCloseBot?: () => void;
};

function Partner({ room, chooseFunction, client, openSession, botId, enhancementsClient, w3Client, draft, onDraft, onWriting, onCommit, onListChanged, onCloseBot }: PartnerProps) {
  const detail = useResource(useCallback(async () => {
    const result = await client.getBotDetail(botId);
    if (result.botId !== botId) throw new Error("伙伴资料不匹配");
    return result;
  }, [client, botId]));
  const [pending, setPending] = useState<"profile" | "memory">();

  const pendingRef = useRef<"profile" | "memory" | undefined>(undefined);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3400);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; onWriting(false); };
  }, [onWriting]);

  const bot = detail.data;
  if (!bot) return <div className="n1b-blank">
    {detail.status === "failed" ? <Retry message="无法读取伙伴详情" retry={() => void detail.refresh()} /> :
      <SfLoading variant="block" label="正在读取伙伴详情…" />}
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
  return <div className="crew-chambers" data-room={room}>
    <div hidden={room!=="identity"}>
    <Identity bot={bot} draft={draft} disabled={disabled} saving={pending === "profile"}
      change={value => { setNotice(""); onDraft(value); }}
      save={input => commit("profile", () => client.updateBotProfile(botId, input)).then(() => undefined)} />
    </div>
    <div className="n1b-notices">
      {notice && <span className="n1b-toast" role="status">{notice}</span>}
      {detail.status === "failed" && <Retry message="详情刷新失败" retry={() => void detail.refresh()} />}
    </div>
    <div>
    <div hidden={room!=="sessions"}><div className="n1b-work" data-chapter="sessions">
      <Sessions sessions={bot.activeSessions} openSession={openSession} botId={botId} onCloseBot={onCloseBot}/>
    </div></div>
    <div hidden={room!=="functions"}>
      <div className="n1b-enhance" data-chapter="functions">
      <BotFunctionsSection readOnlySkills={bot.skills.length?<Skills skills={bot.skills}/>:null} choose={chooseFunction} botId={botId} client={enhancementsClient}
        onChanged={() => { onListChanged(); if (mounted.current) void detail.refresh(); }} />
    </div>

    </div>
    <div hidden={room!=="memory"}><div className="n1b-enhance" data-chapter="memory">
      <MemoryBucketsSection botId={botId} client={enhancementsClient} w3Client={w3Client}
        externalBusy={!!pending} onCloseBot={onCloseBot}
        onForgetMemory={memoryId => commit("memory", async () => {
          await client.forgetBotMemory(botId, memoryId);
          const keep = (item: N1BotMemoryItem) => item.id !== memoryId;
          return { ...bot, longTermMemories: bot.longTermMemories.filter(keep), projectMemories: bot.projectMemories.filter(keep) };
        })}
        onMemoryChanged={()=>{onListChanged();void detail.refresh()}} />
    </div>
    </div>
    </div>
  </div>;
}

export default PartnerBotPage;
