/** Outcomes pane: clean filter bar, continuous outcome rows with art thumb + version strip, inline detail & annotations. */
import { useRef, useState } from "react";
import { Plate } from "../atelier/Print.tsx";
import { Glyph } from "../components/Icons.tsx";
import { SfLoading } from "../components/SfLoading.tsx";
import { SfButton } from "../components/ui/SfButton.tsx";
import { SfTextarea } from "../components/ui/SfTextarea.tsx";
import { Feedback, FeedbackLayer } from "../components/Feedback.tsx";
import { SessionForwardDialog } from "../forward/SessionForwardDialog.tsx";
import type { RailOutcomeFilter, RailOutcomeItem, RailOutcomeVersionItem } from "../../shared/sidebar-rail-contract.ts";
import type { N1OutcomeItem, N1PushReceipt } from "../../shared/stage-n1-contracts.ts";
import { buildSnapshotStreamUrl } from "./client.ts";
import { OutcomeRequestDialog } from "./OutcomeRequestDialog.tsx";
import type { SidebarRailStore } from "./store-types.ts";
import type { SidebarRailState } from "./state.ts";
import type { PaneProps } from "./tabs-inbox-materials.tsx";

export const DRIFT_LABEL: Record<string, string> = { current: "与原件一致", changed: "原件已被修改", missing: "原件已缺失" };
export const VERDICT_LABEL: Record<string, string> = {
  pending: "待裁决", confirmed: "已确认", rejected: "已驳回", iterate: "需迭代", adopted: "已采纳",
};
const STATUS_LABEL: Record<string, string> = { pending: "待开工", running: "在做", blocked: "受阻", review: "待你看", active: "在做", done: "已定稿" };

const KIND_LABELS: Record<string, string> = {
  image: "插画", photo: "图片", picture: "图片", video: "视频", audio: "音频",
  text: "文案", markdown: "文档", document: "文档", doc: "文档", file: "文件", pdf: "PDF 文档",
  spreadsheet: "表格", sheet: "表格", xlsx: "表格", slides: "演示文稿", ppt: "演示文稿",
  code: "代码", link: "链接", url: "链接", html: "网页", zip: "压缩包", archive: "压缩包",
  design: "设计稿", other: "作品",
};

/** Human-readable Chinese label for an outcome version kind (never leaks raw ASCII kind keys). */
export function outcomeKindLabel(kind: string): string {
  const key = (kind ?? "").trim().toLowerCase();
  if (key in KIND_LABELS) return KIND_LABELS[key]!;
  const raw = (kind ?? "").trim();
  if (raw && /[一-龥]/.test(raw)) return raw;
  return "作品";
}

function twoDigits(n: number): string {
  return String(n).padStart(2, "0");
}

/** Friendly local timestamp such as 今天 11:48 / 昨天 09:40 / 12月30日 11:48 (full value stays on time[title]). */
export function formatOutcomeTime(value: string, now: Date = new Date()): string {
  const raw = (value ?? "").trim();
  if (!raw) return "";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const hm = `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
  const startOfDay = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (dayDiff === 0) return `今天 ${hm}`;
  if (dayDiff === 1) return `昨天 ${hm}`;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
}

export function anchorText(anchor: unknown): string {
  if (anchor === null || typeof anchor !== "object") return "未标注位置";
  const a = anchor as Record<string, unknown>;
  if (a.kind === "time") return `第 ${String(a.seconds)} 秒`;
  if (a.kind === "point") return `位置（${String(a.x)}, ${String(a.y)}）`;
  if (a.kind === "range" || a.kind === "text") return `第 ${String(a.start)}–${String(a.end)} 字`;
  if (a.kind === "table_cell") return `表格 ${String(a.sheet)} 的 ${String(a.cell)}`;
  return "已标注位置";
}

function OutcomeThumb({ kind, previewKind }: { kind: string; previewKind: string }) {
  const mediaKind = (previewKind || kind || "").toLowerCase();
  return (
    <svg width={52} height={52} viewBox="0 0 52 52" aria-hidden="true" focusable="false">
      <rect width="52" height="52" fill="var(--sf-bg)" />
      {mediaKind === "image" || mediaKind === "photo" || mediaKind === "picture" ? (
        <>
          <rect x="5" y="5" width="42" height="42" rx="7" fill="var(--sf-accent)" fillOpacity={0.12} />
          <circle cx="35" cy="17" r="5" fill="var(--sf-accent)" fillOpacity={0.45} />
          <path d="M5 36 C15 26 24 28 31 33 C37 37 42 32 47 30 L47 40 A7 7 0 0 1 40 47 L12 47 A7 7 0 0 1 5 40 Z" fill="var(--sf-accent)" fillOpacity={0.32} />
          <path d="M5 41 C16 34 27 36 35 41 L47 38 L47 40 A7 7 0 0 1 40 47 L12 47 A7 7 0 0 1 5 40 Z" fill="var(--sf-accent)" fillOpacity={0.68} />
        </>
      ) : mediaKind === "video" || mediaKind === "audio" ? (
        <>
          <rect x="5" y="5" width="42" height="42" rx="7" fill="var(--sf-accent)" fillOpacity={0.12} />
          <path d="M21 18l14 8-14 8z" fill="var(--sf-accent)" />
        </>
      ) : (
        <>
          <rect x="11" y="7" width="30" height="38" rx="4" fill="var(--sf-surface)" stroke="var(--sf-hairline)" />
          <rect x="16" y="14" width="20" height="3" rx="1.5" fill="var(--sf-accent)" />
          <rect x="16" y="22" width="20" height="2.4" rx="1.2" fill="var(--sf-ink-3)" fillOpacity={0.5} />
          <rect x="16" y="29" width="16" height="2.4" rx="1.2" fill="var(--sf-ink-3)" fillOpacity={0.4} />
          <rect x="16" y="36" width="12" height="2.4" rx="1.2" fill="var(--sf-accent)" fillOpacity={0.6} />
        </>
      )}
    </svg>
  );
}

function OutcomeVersion({ version, store, state }: { version: RailOutcomeVersionItem } & PaneProps) {
  const [imageFailed, setImageFailed] = useState(false);
  const [comment, setComment] = useState("");
  const [forwardPayload, setForwardPayload] = useState<{ readonly text: string; readonly label: string } | null>(null);
  const snapshot = state.outcomes.snapshots[version.deliveryId];
  const streamUrl = buildSnapshotStreamUrl(version.deliveryId);
  const reviewable = (snapshot?.data?.annotations ?? []).filter(a => a.verdict === "confirmed" || a.verdict === "iterate");
  const versionForwardText = [
    `${version.versionLabel} · ${version.title}`,
    version.summary,
    /^https?:\/\//i.test(version.uri) ? version.uri : (version.uri ? `原件：${version.uri}` : ""),
  ].filter(part => part.trim().length > 0).join("\n");
  const openNotesForward = (): void => {
    const text = reviewable.map(a => `[${VERDICT_LABEL[a.verdict ?? ""] ?? a.verdict ?? ""}] ${a.body}`).join("\n");
    if (!text.trim()) return;
    setForwardPayload({ text, label: `批注意见 · ${version.versionLabel}` });
  };
  const openCommentForward = (): void => {
    const text = comment.trim();
    if (!text) return;
    setForwardPayload({ text, label: `批注 · ${version.versionLabel}` });
  };
  return (
    <div className="sfr-outcome-version">
      <h4>{version.versionLabel} · {version.title}</h4>
      <p className="sfr-muted sfr-outcome-kind-time">
        <time dateTime={version.createdAt} title={version.createdAt}>{formatOutcomeTime(version.createdAt)}</time>
        {version.createdAt ? " 更新" : ""} · {outcomeKindLabel(version.kind)}
      </p>
      {version.summary && <p className="sfr-outcome-desc">{version.summary}</p>}
      {version.previewKind === "image" && !imageFailed && (
        <div className="sfr-outcome-media">
          <img src={streamUrl} alt={version.title} style={{ maxWidth: "100%", fontSize: 15 }} onError={() => setImageFailed(true)} />
        </div>
      )}
      {version.previewKind === "image" && imageFailed && (
        <div className="sfr-outcome-preview-fallback">
          <p className="sfr-warn">预览暂不可用，可打开原文件或生成快照</p>
          <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void store.captureSnapshot(version.deliveryId)}>生成快照</SfButton>
        </div>
      )}
      {version.previewKind === "audio" && <audio controls src={streamUrl} />}
      {version.previewKind === "video" && <video controls src={streamUrl} style={{ maxWidth: "100%" }} />}
      <div className="sfr-outcome-origin">
        {/^https?:\/\//i.test(version.uri) ? (
          <a href={version.uri} target="_blank" rel="noreferrer" className="sfr-outcome-link">打开原交付</a>
        ) : (
          <span className="sfr-muted sfr-outcome-uri">{version.kind==="text" ? version.uri : "原件 · " + (version.uri || "未提供")}</span>
        )}
      </div>
      <div className="sfr-actions sfr-outcome-actions">
        <SfButton variant="primary" size="sm" className="sf-btn sf-btn-primary sfr-btn-primary" onClick={() => setForwardPayload({
          text: versionForwardText, label: `成果 · ${version.title || version.versionLabel}`,
        })}>转发</SfButton>
        <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void store.loadSnapshot(version.deliveryId)}>展开快照与批注</SfButton>
      </div>
      <details className="sfr-annotation-input">
        <summary>写批注</summary>
        <SfTextarea aria-label={`批注-${version.deliveryId}`} placeholder="写下对这份成果的批注意见…" value={comment} rows={2}
          className="sfr-annotation-textarea"
          onChange={event => setComment(event.target.value)} />
        <div className="sfr-actions">
          <SfButton variant="secondary" size="sm" className="sf-btn" disabled={!comment.trim()} onClick={openCommentForward}>转发批注</SfButton>
        </div>
      </details>
      {snapshot?.loading && <p className="sfr-state"><SfLoading label="正在读取快照与批注…" variant="inline" /></p>}
      {snapshot?.notReady && (
        <div className="sfr-warn">
          <p>快照批注服务正在初始化或该版本暂无快照，可先查看原件</p>
          <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void store.captureSnapshot(version.deliveryId)}>生成快照</SfButton>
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
                  <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void store.reviewAnnotation(a.annotationId, "confirmed", version.deliveryId)}>确认</SfButton>
                  <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void store.reviewAnnotation(a.annotationId, "rejected", version.deliveryId)}>驳回</SfButton>
                  <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void store.reviewAnnotation(a.annotationId, "iterate", version.deliveryId)}>需迭代</SfButton>
                </div>
              )}
            </div>
          ))}
          <SfButton variant="secondary" size="sm" className="sf-btn" disabled={reviewable.length === 0} onClick={openNotesForward}>转发批注意见</SfButton>
        </div>
      )}
      <SessionForwardDialog
        open={forwardPayload !== null}
        selectedText={forwardPayload?.text ?? ""}
        sourceLabel={forwardPayload?.label ?? "成果"}
        currentHostSessionId={state.context?.hostSessionId ?? null}
        onClose={() => setForwardPayload(null)}
      />
    </div>
  );
}

function OutcomeCard({ item, store, state }: { item: RailOutcomeItem } & PaneProps) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState(item.versions[0]?.deliveryId ?? "");
  const version = item.versions.find(v => v.deliveryId === selectedId) ?? item.versions[0];
  const statusText = STATUS_LABEL[item.status] ?? item.status;
  return (
    <article className="sfr-outcome" aria-label={`成果-${item.outcomeId}`} data-status={item.status}>
      <button type="button" className="sfr-outcome-row" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <span className="sfr-outcome-thumb" aria-hidden="true">
          {version ? <OutcomeThumb kind={version.kind} previewKind={version.previewKind} /> : <Plate subject="mail" size={52} />}
        </span>
        <span className="sfr-outcome-row-main">
          <span className="sfr-outcome-title-line">
            <strong className="sfr-grow">{item.name}</strong>
            <span className="sfr-chip sfr-outcome-status" data-status={item.status}>{statusText}</span>
          </span>
          <span className="sfr-outcome-sub-line">
            {version && <span className="sfr-ver-chip">{version.versionLabel}</span>}
            {version && (version.title || version.summary) && <span className="sfr-edition">{version.title || version.summary}</span>}
          </span>
          <span className="sfr-outcome-count-row">
            <span className="sfr-muted">{item.versions.length} 个版本</span>
            {version?.createdAt && (
              <span className="sfr-muted sfr-outcome-row-time"> · <time dateTime={version.createdAt} title={version.createdAt}>{formatOutcomeTime(version.createdAt)}</time></span>
            )}
          </span>
        </span>
      </button>
      {open && <div className="sfr-outcome-detail">
        {item.versions.length > 0 && (
          <div className="sfr-ver-strip" role="group" aria-label={`成果版本-${item.outcomeId}`}>
            <span className="sfr-ver-lab">版本</span>
            {item.versions.map(v => (
              <button key={v.deliveryId} type="button" className="sfr-ver-tab" aria-pressed={version?.deliveryId === v.deliveryId}
                onClick={() => setSelectedId(v.deliveryId)}>{v.versionLabel}</button>
            ))}
          </div>
        )}
        {version ? <OutcomeVersion key={version.deliveryId} version={version} store={store} state={state} /> : <p className="sfr-state">还没有版本。</p>}
      </div>}
    </article>
  );
}

/** 首次回执展示模型：只消费后端真实 initialReceipt；旧服务缺省时不得宣称投递成功。 */
export interface OutcomeSavedNotice {
  readonly tone: "ok" | "warn" | "danger";
  readonly heading?: string;
  readonly message: string;
}

function isValidPushReceipt(value: unknown): value is N1PushReceipt {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  for (const key of ["requestedCount", "confirmedRunningCount", "queuedUnconfirmedCount", "failedCount"] as const) {
    const v = r[key];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return false;
  }
  if (typeof r.honestSummary !== "string" || !Array.isArray(r.perSession)) return false;
  return r.perSession.every(entry => {
    if (!entry || typeof entry !== "object") return false;
    const row = entry as Record<string, unknown>;
    return typeof row.sessionUid === "string" && typeof row.message === "string"
      && (row.status === "running" || row.status === "queued_unconfirmed" || row.status === "failed");
  });
}

/** saved(result) 带回的 initialReceipt：逐项判定成功/排队未确认/失败/未投递/旧服未确认。 */
export function describeOutcomeSavedNotice(result: N1OutcomeItem): OutcomeSavedNotice {
  const name = (typeof result.name === "string" && result.name.trim()) || "未命名成果";
  const targets = Array.isArray(result.teamSessionUids) ? result.teamSessionUids.filter(uid => typeof uid === "string" && uid) : [];
  const raw = (result as N1OutcomeItem & { initialReceipt?: unknown }).initialReceipt;
  const receipt = isValidPushReceipt(raw) ? raw : null;
  const summary = receipt && receipt.honestSummary.trim() ? receipt.honestSummary.trim() : "";
  if (!receipt) {
    if (targets.length === 0) {
      return { tone: "ok", message: `已保存成果需求《${name}》，未选择承接会话，本次仅保存记录、未投递。` };
    }
    return {
      tone: "warn",
      heading: "需求已保存，投递结果未确认",
      message: `已创建成果需求《${name}》；当前服务未返回投递回执，不能视为投递成功。`,
    };
  }
  if (receipt.failedCount > 0) {
    return {
      tone: "danger",
      heading: `需求已保存，${receipt.failedCount} 个会话投递失败`,
      message: summary || `已创建成果需求《${name}》：${receipt.confirmedRunningCount} 个已确认开跑，${receipt.queuedUnconfirmedCount} 个入队未确认，${receipt.failedCount} 个投递失败。`,
    };
  }
  if (receipt.queuedUnconfirmedCount > 0) {
    return {
      tone: "warn",
      heading: `需求已保存，${receipt.queuedUnconfirmedCount} 个会话已入队、暂未确认开跑`,
      message: summary || `已创建成果需求《${name}》：${receipt.confirmedRunningCount} 个已确认开跑，${receipt.queuedUnconfirmedCount} 个排队未确认。`,
    };
  }
  if (receipt.confirmedRunningCount > 0) {
    return {
      tone: "ok",
      message: summary || `已创建成果需求《${name}》，${receipt.confirmedRunningCount} 个会话已确认开跑。`,
    };
  }
  return {
    tone: "warn",
    heading: "需求已保存，投递结果未确认",
    message: summary || `已创建成果需求《${name}》，但未能确认任何会话已收到投递。`,
  };
}

export function OutcomesPane({ store, state }: PaneProps) {
  const filters: Array<[string, string]> = [["review", "待你看"], ["active", "在做"], ["done", "已定稿"]];
  const [requestOpen, setRequestOpen] = useState(false);
  const [requestNotice, setRequestNotice] = useState<(OutcomeSavedNotice & { readonly id: number }) | null>(null);
  const noticeSeq = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  const handleRequestSaved = (result: N1OutcomeItem): void => {
    setRequestOpen(false);
    const target: RailOutcomeFilter = result.status === "review" ? "review" : result.status === "done" ? "done" : "active";
    const sameFilter = stateRef.current.outcomes.filter === target;
    setRequestNotice({ ...describeOutcomeSavedNotice(result), id: ++noticeSeq.current });
    void (async () => {
      try {
        if (sameFilter) await store.loadOutcomes();
        else await store.setOutcomeFilter(target);
      } catch { /* 刷新失败由 store 写入 outcomes.error 并显示在列表里。 */ }
    })();
  };
  return (
    <FeedbackLayer>
      <div className="sfr-root sfr-results" aria-label="成果分段">
      <div className="sfr-outcome-toolbar" data-testid="outcomes-toolbar" style={{ flexWrap: "wrap", rowGap: 8 }}>
        <div className="sfr-actions sfr-leaves sfr-outcome-filters" role="group" aria-label="成果筛选">
          {filters.map(([value, label]) => (
            <button key={value} type="button" aria-pressed={state.outcomes.filter === value}
              onClick={() => { setRequestNotice(null); void store.setOutcomeFilter(value as SidebarRailState["outcomes"]["filter"]); }}>{label}</button>
          ))}
        </div>
        <div className="sfr-outcome-side-actions" style={{ display: "inline-flex", alignItems: "center", gap: 6, flex: "none", marginLeft: "auto" }}>
          <button type="button" className="sf-btn sf-btn-sm sfr-outcome-refresh" aria-label="刷新成果" title="刷新成果"
            data-testid="outcomes-refresh" onClick={() => { setRequestNotice(null); void store.loadOutcomes(); }}>
            <Glyph name="refresh" size={16} />
          </button>
          <button type="button" className="sf-btn sf-btn-sm sfr-outcome-new" data-testid="outcomes-new-request" aria-label="提出成果需求" title="提出成果需求"
            onClick={() => { setRequestNotice(null); setRequestOpen(true); }}
            style={{ fontSize: 15, minHeight: 32, whiteSpace: "nowrap", flex: "none", display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 10px" }}>
            <Glyph name="plus" size={15} />提出成果需求
          </button>
        </div>
      </div>
      {requestNotice && (
        <Feedback key={requestNotice.id} tone={requestNotice.tone} heading={requestNotice.heading}
          message={requestNotice.message} onDismiss={() => setRequestNotice(null)} />
      )}
      {state.outcomes.loading && <p className="sfr-state"><SfLoading label="正在加载成果…" variant="inline" /></p>}
      {state.outcomes.error && <p className="sfr-error">{state.outcomes.error}</p>}
      {state.outcomes.items.length === 0 && !state.outcomes.loading && (
        <div className="sfr-state sfr-blank">
          <Plate subject="mail" size={136} />
          <p>{state.outcomes.filter === "review"
            ? "当前「待你看」筛选下暂无成果。"
            : state.outcomes.filter === "active"
              ? "当前「在做」筛选下暂无成果。"
              : "这里还没有成果。"}</p>
          <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void store.setOutcomeFilter(
            state.outcomes.filter === "done" ? "review" : state.outcomes.filter === "review" ? "active" : "done",
          )}>
            {state.outcomes.filter === "done" ? "查看待你看" : state.outcomes.filter === "review" ? "查看在做" : "查看已定稿"}
          </SfButton>
        </div>
      )}
      <div className="sfr-outcome-list">
        {state.outcomes.items.map(item => <OutcomeCard key={item.outcomeId} item={item} store={store} state={state} />)}
      </div>
      {requestOpen && <OutcomeRequestDialog projectId={state.context?.projectId ?? null}
        onClose={() => setRequestOpen(false)} onSaved={handleRequestSaved} />}
      </div>
    </FeedbackLayer>
  );
}
