import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BotEnhancementsClient,
  N1BotMemoryBucketGroup,
  N1BotMemoryBucketItem,
  N1BotMemoryBuckets,
} from "../../../shared/n1-bot-overview-contract.ts";

function BucketItems({ items }: { items: readonly N1BotMemoryBucketItem[] }) {
  return <div className="n1e-items">
    {items.map((item) => <article className="n1e-item" key={item.entryId}>
      <div className="n1e-item-head">
        <strong>{item.title}</strong>
        <span className="n1e-kind">{item.kindLabel}</span>
        {item.pinned && <span className="n1e-pin">已置顶</span>}
      </div>
      <p>{item.excerpt}</p>
      <time dateTime={item.updatedAt}>{item.updatedAt}</time>
    </article>)}
  </div>;
}

function BucketGroups({ groups, emptyText }: { groups: readonly N1BotMemoryBucketGroup[]; emptyText: string }) {
  if (groups.length === 0) return <p className="n1e-empty">{emptyText}</p>;
  return <div className="n1e-groups">
    {groups.map((group) => <div className="n1e-group" key={group.projectId}>
      <h5 className="n1e-group-title">{group.projectName} <span className="n1e-count">{group.items.length} 条</span></h5>
      {group.items.length > 0 ? <BucketItems items={group.items} /> : <p className="n1e-empty">这个项目暂无这一类的记忆。</p>}
    </div>)}
  </div>;
}

type State = { botId: string; status: "loading" | "ready" | "failed"; data?: N1BotMemoryBuckets };

/** 伙伴详情内的三类记忆分区：① 自身长期记忆 ② 参与项目的共享记忆（按项目）③ 在该项目中的个人记忆。 */
export function MemoryBucketsSection({ botId, client }: { botId: string; client: BotEnhancementsClient }) {
  const sequence = useRef(0);
  const [state, setState] = useState<State>({ botId, status: "loading" });
  const load = useCallback(async () => {
    const request = ++sequence.current;
    setState({ botId, status: "loading" });
    try {
      const data = await client.getBotMemoryBuckets(botId);
      if (request === sequence.current) setState({ botId, status: "ready", data });
    } catch {
      if (request === sequence.current) setState({ botId, status: "failed" });
    }
  }, [botId, client]);
  useEffect(() => {
    void load();
    return () => { sequence.current++; };
  }, [load]);

  const current: State = state.botId === botId ? state : { botId, status: "loading" };
  const data = current.status === "ready" ? current.data : undefined;
  return <section className="n1e-section" aria-label="三类记忆" style={{ fontSize: 15 }}>
    <h3 className="n1e-title">三类记忆</h3>
    {current.status === "loading" && <p role="status" className="n1e-empty">正在读取三类记忆…</p>}
    {current.status === "failed" && <div role="alert" className="n1e-error">
      三类记忆读取失败
      <button type="button" aria-label="重试读取三类记忆" onClick={() => void load()}>重试</button>
    </div>}
    {data && <>
      <div className="n1e-block">
        <h4 className="n1e-subtitle">自身长期记忆 <span className="n1e-count">{data.longTerm.length} 条</span></h4>
        {data.longTerm.length > 0 ? <BucketItems items={data.longTerm} /> : <p className="n1e-empty">还没有自身长期记忆。</p>}
      </div>
      <div className="n1e-block">
        <h4 className="n1e-subtitle">参与项目的共享记忆</h4>
        <BucketGroups groups={data.projectShared} emptyText="还没有参与任何项目，暂无共享记忆。" />
        {data.truncated && <p className="n1e-note">项目共享记忆超出单次读取上限，当前只展示已读到的部分。</p>}
      </div>
      <div className="n1e-block">
        <h4 className="n1e-subtitle">在该项目中的个人记忆</h4>
        {data.personalMemoryModelSupported
          ? <><BucketGroups groups={data.projectPersonal} emptyText="还没有参与任何项目，暂无个人项目记忆。" />
            {data.personalMemoryModelNote && <p className="n1e-note">{data.personalMemoryModelNote}</p>}</>
          : <p className="n1e-note">{data.personalMemoryModelNote || "当前记忆库尚未区分项目内个人记忆与全员共享记忆，项目内记忆统一归入上方共享记忆展示"}</p>}
      </div>
    </>}
  </section>;
}
