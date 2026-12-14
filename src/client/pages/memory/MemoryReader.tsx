import type { MemoryEntryDto } from "../../api.ts";
import { Badge } from "../../components/Primitives.tsx";
import { MEMORY_KIND_ZH } from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { AtlasIcon, ReaderActions } from "./AtlasUI.tsx";

const STATUS: Readonly<Record<string, string>> = {
  active: "生效中", superseded: "已被取代", archived: "已归档", draft: "草案", rejected: "已拒绝",
};

function formatConfidence(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const pct = value <= 1 ? Math.round(value * 100) : Math.round(value);
  return `${Math.max(0, Math.min(100, pct))}%`;
}

export function MemoryReader(props: {
  entry: MemoryEntryDto;
  actions: Parameters<typeof ReaderActions>[0];
  onInspect: (id: string) => void;
  onTag: (tag: string) => void;
}) {
  const { entry: m, actions, onInspect, onTag } = props;
  const { uses, successes, failures, failureStreak } = m.utility;
  const old = m.supersedesEntryId;
  return (
    <article className="atlas-reader">
      <div className="atlas-tools">
        <div className="atlas-row">
          <Badge tone="accent">{MEMORY_KIND_ZH[m.kind] ?? m.kind}</Badge>
          <Badge tone={m.status === "active" ? "ok" : "neutral"}>{STATUS[m.status] ?? m.status}</Badge>
        </div>
        <ReaderActions {...actions} />
      </div>
      <div className="atlas-reading" tabIndex={0} aria-label="记忆正文">
        <div className="atlas-paper">
          <div className="atlas-path"><AtlasIcon name="memories" />{m.scopeDisplayName}</div>
          <h2>{m.title}</h2>
          <div className="atlas-row atlas-meta">
            <Badge tone={m.aiVisible ? "ok" : "warn"}>{m.aiVisible ? "AI 可见" : "仅人类可见"}</Badge>
            <span>置信度 {formatConfidence(m.confidence)}</span>
            <span>{formatIso(m.updatedAt)} 更新</span>
          </div>
          <div className="atlas-body">{m.body || "（空正文）"}</div>
          <div className="atlas-row atlas-tags">
            {m.tags.length ? m.tags.map((tag) => (
              <button type="button" key={tag} className="atlas-wiki" title="查看同标签记忆" onClick={() => onTag(tag)}>
                #{tag}
              </button>
            )) : "未打标签"}
          </div>
          <div className="atlas-meta">创建于 {formatIso(m.createdAt)}</div>
          {old ? <button type="button" className="atlas-wiki" onClick={() => onInspect(old)}>
            查看被取代的记忆 {old} ↗
          </button> : <span className="atlas-meta">未取代旧记忆</span>}
        </div>
      </div>
      <dl className="atlas-performance">
        {[["召回", m.accessCount], ["使用", uses], ["成功", successes], ["失败", failures], ["连续失败", failureStreak]].map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
        ))}
      </dl>
    </article>
  );
}
