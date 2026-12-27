/** 成果 pane: compact list (name + version count) → click opens preview, version switch and folded annotations. */
import { useState } from "react";
import type { RailOutcomeItem, RailOutcomeVersionItem } from "../../shared/sidebar-rail-contract.ts";
import { buildSnapshotStreamUrl } from "./client.ts";
import type { SidebarRailStore } from "./store-types.ts";
import type { SidebarRailState } from "./state.ts";
import type { PaneProps } from "./tabs-inbox-materials.tsx";

export const DRIFT_LABEL: Record<string, string> = { current: "与原件一致", changed: "原件已被修改", missing: "原件已缺失" };
export const VERDICT_LABEL: Record<string, string> = {
  pending: "待裁决", confirmed: "已确认", rejected: "已驳回", iterate: "需迭代", adopted: "已采纳",
};
const STATUS_LABEL: Record<string, string> = { review: "待你看", active: "在做", done: "已定稿" };

export function anchorText(anchor: unknown): string {
  if (anchor === null || typeof anchor !== "object") return "未标注位置";
  const a = anchor as Record<string, unknown>;
  if (a.kind === "time") return `第 ${String(a.seconds)} 秒`;
  if (a.kind === "point") return `位置（${String(a.x)}, ${String(a.y)}）`;
  if (a.kind === "range" || a.kind === "text") return `第 ${String(a.start)}–${String(a.end)} 字`;
  if (a.kind === "table_cell") return `表格 ${String(a.sheet)} 的 ${String(a.cell)}`;
  return "已标注位置";
}

function OutcomeVersion({ version, outcomeId, store, state }: { version: RailOutcomeVersionItem; outcomeId: string } & PaneProps) {
  const [imageFailed, setImageFailed] = useState(false);
  const [comment, setComment] = useState("");
  const snapshot = state.outcomes.snapshots[version.deliveryId];
  const streamUrl = buildSnapshotStreamUrl(version.deliveryId);
  const reviewable = (snapshot?.data?.annotations ?? []).filter(a => a.verdict === "confirmed" || a.verdict === "iterate");
  const sendNotes = (): void => {
    const text = reviewable.map(a => `[${VERDICT_LABEL[a.verdict ?? ""] ?? a.verdict ?? ""}] ${a.body}`).join("\n");
    store.addToBasket({ kind: "text", label: `批注意见-${version.versionLabel}`, text, deliveryId: version.deliveryId,
      note: `针对《${version.title}》${version.versionLabel}（deliveryId: ${version.deliveryId}）的批注意见` });
  };
  const addComment = (): void => {
    if (!comment.trim()) return;
    store.addToBasket({ kind: "text", label: `批注意见-${version.versionLabel}`, text: comment.trim(),
      deliveryId: version.deliveryId, note: `针对《${version.title}》${version.versionLabel}（deliveryId: ${version.deliveryId}）` });
    setComment("");
  };
  return (
    <div className="sfr-card sfr-outcome-version">
      <h4>{version.versionLabel} · {version.title}</h4>
      <p className="sfr-muted">类型：{version.kind} · 生成于 {version.createdAt}</p>
      <p>{version.summary}</p>
      {version.previewKind === "image" && !imageFailed && (
        <img src={streamUrl} alt={version.title} style={{ maxWidth: "100%", fontSize: 15 }} onError={() => setImageFailed(true)} />
      )}
      {version.previewKind === "image" && imageFailed && (
        <div>
          <p className="sfr-warn">预览暂不可用，可打开原文件或生成快照</p>
          <button type="button" onClick={() => void store.captureSnapshot(version.deliveryId)}>生成快照</button>
        </div>
      )}
      {version.previewKind === "audio" && <audio controls src={streamUrl} />}
      {version.previewKind === "video" && <video controls src={streamUrl} style={{ maxWidth: "100%" }} />}
      {/^https?:\/\//i.test(version.uri) ? (
        <a href={version.uri} target="_blank" rel="noreferrer">打开原交付</a>
      ) : (
        <span className="sfr-muted">原件：{version.uri || "未提供"}</span>
      )}
      <div className="sfr-actions">
        <button type="button" onClick={() => store.addToBasket({ kind: "outcome", refId: outcomeId, label: version.title || version.versionLabel,
          text: version.summary, deliveryId: version.deliveryId })}>加入引用篮</button>
        <button type="button" onClick={() => void store.loadSnapshot(version.deliveryId)}>展开快照与批注</button>
      </div>
      <details className="sfr-annotation-input">
        <summary>写批注</summary>
        <textarea aria-label={`批注-${version.deliveryId}`} placeholder="写下对这份成果的批注意见…" value={comment}
          onChange={event => setComment(event.target.value)} />
        <button type="button" disabled={!comment.trim()} onClick={addComment}>将批注意见加入引用篮</button>
      </details>
      {snapshot?.loading && <p className="sfr-state">正在读取快照与批注…</p>}
      {snapshot?.notReady && (
        <div className="sfr-warn">
          <p>快照批注服务正在初始化或该版本暂无快照，可先查看原件</p>
          <button type="button" onClick={() => void store.captureSnapshot(version.deliveryId)}>生成快照</button>
        </div>
      )}
      {snapshot?.error && <p className="sfr-error">{snapshot.error}</p>}
      {snapshot?.data && (
        <div className="sfr-annotation-list">
          <p>原件对照：{DRIFT_LABEL[snapshot.data.drift] ?? snapshot.data.drift}</p>
          {snapshot.data.annotations.length === 0 && <p className="sfr-muted">暂无批注。</p>}
          {snapshot.data.annotations.map(a => (
            <div className="sfr-annotation" key={a.annotationId}>
              <p>{a.body}</p>
              <p className="sfr-muted">位置：{anchorText(a.anchor)}</p>
              <p className="sfr-verdict">{VERDICT_LABEL[a.verdict ?? "pending"] ?? a.verdict ?? "待裁决"}</p>
              {(a.verdict ?? "pending") === "pending" && (
                <div className="sfr-actions">
                  <button type="button" onClick={() => void store.reviewAnnotation(a.annotationId, "confirmed", version.deliveryId)}>确认</button>
                  <button type="button" onClick={() => void store.reviewAnnotation(a.annotationId, "rejected", version.deliveryId)}>驳回</button>
                  <button type="button" onClick={() => void store.reviewAnnotation(a.annotationId, "iterate", version.deliveryId)}>需迭代</button>
                </div>
              )}
            </div>
          ))}
          <button type="button" disabled={reviewable.length === 0} onClick={sendNotes}>将批注意见加入引用篮</button>
        </div>
      )}
    </div>
  );
}

function OutcomeCard({ item, store, state }: { item: RailOutcomeItem } & PaneProps) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState(item.versions[0]?.deliveryId ?? "");
  const version = item.versions.find(v => v.deliveryId === selectedId) ?? item.versions[0];
  return (
    <article className="sfr-outcome" aria-label={`成果-${item.outcomeId}`}>
      <button type="button" className="sfr-outcome-row" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <strong className="sfr-grow">{item.name}</strong>
        <span className="sfr-chip">{STATUS_LABEL[item.status] ?? item.status}</span>
        <span className="sfr-muted">{item.versions.length} 个版本</span>
      </button>
      {open && <>
        {item.versions.length > 0 && (
          <select aria-label={`成果版本-${item.outcomeId}`} value={version?.deliveryId ?? ""}
            onChange={event => setSelectedId(event.target.value)}>
            {item.versions.map(v => <option key={v.deliveryId} value={v.deliveryId}>{v.versionLabel} · {v.title}</option>)}
          </select>
        )}
        {version ? <OutcomeVersion key={version.deliveryId} version={version} outcomeId={item.outcomeId} store={store} state={state} /> : <p className="sfr-state">还没有版本。</p>}
      </>}
    </article>
  );
}

export function OutcomesPane({ store, state }: PaneProps) {
  const filters: Array<[string, string]> = [["review", "待你看"], ["active", "在做"], ["done", "已定稿"]];
  return (
    <div className="sfr-root" aria-label="成果分段">
      <div className="sfr-actions">
        {filters.map(([value, label]) => (
          <button key={value} type="button" aria-pressed={state.outcomes.filter === value}
            onClick={() => void store.setOutcomeFilter(value as SidebarRailState["outcomes"]["filter"])}>{label}</button>
        ))}
        <button type="button" onClick={() => void store.loadOutcomes()}>刷新成果</button>
      </div>
      {state.outcomes.loading && <p className="sfr-state">正在加载成果…</p>}
      {state.outcomes.error && <p className="sfr-error">{state.outcomes.error}</p>}
      {state.outcomes.items.length === 0 && !state.outcomes.loading && <p className="sfr-state">这里还没有成果。</p>}
      {state.outcomes.items.map(item => <OutcomeCard key={item.outcomeId} item={item} store={store} state={state} />)}
    </div>
  );
}
