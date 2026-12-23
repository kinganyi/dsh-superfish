import type { ReactNode } from "react";
import type {
  CompanionChangeView,
  CompanionChangeViewPriority,
} from "../../domain/change-ledger-view.ts";
import { Glyph } from "../components/Icons.tsx";
import { localTime } from "./client.ts";

export const ATTENTION_CHANGE_PRIORITY_LABELS: Readonly<Record<CompanionChangeViewPriority, string>> =
  Object.freeze({
    urgent: "紧急",
    high: "高",
    normal: "普通",
    low: "低",
  });

export const ATTENTION_CHANGES_HINT = "仅展示，请到对应事项处理；不会在这里确认、回答或审批。";

interface Props {
  readonly changes: readonly CompanionChangeView[];
}

function timeParts(epochMs: number): { readonly iso: string; readonly label: string } {
  const date = new Date(epochMs);
  if (!Number.isFinite(date.getTime())) return { iso: "", label: "" };
  const iso = date.toISOString();
  return { iso, label: localTime(iso).slice(5) || iso.slice(5, 16).replace("T", " ") };
}

/**
 * Read-only "其他待处理提醒" center for the owner Home panel. It consumes already-normalized
 * change-ledger entries, re-checks the owner/attention boundary, and renders only inert text:
 * no buttons, links, ack/resolve/approve actions and no execution of `openIntent`. Entries come
 * from the server in its own order and are never re-sorted here.
 */
export function AttentionChangesCenter({ changes }: Props): ReactNode {
  const list: readonly CompanionChangeView[] = Array.isArray(changes) ? changes : [];
  const visible = list.filter(
    (change) => change && change.source === "attention" && change.visibility === "owner",
  );
  if (visible.length === 0) return null;
  const count = visible.length;

  return (
    <section className="sf-hm-attention" aria-labelledby="sf-hm-attention-title">
      <div className="sf-hm-inbox-head">
        <h2 className="sf-hm-inbox-title" id="sf-hm-attention-title">
          <Glyph name="pulse" />其他待处理提醒{" "}
          <span className="sf-hm-inbox-count" title={`${count} 条其他待处理提醒`}>({count})</span>
        </h2>
        <small className="sf-hm-inbox-hint">{ATTENTION_CHANGES_HINT}</small>
      </div>
      <ul className="sf-hm-attention-list">
        {visible.map((change) => {
          const time = timeParts(Date.parse(change.updatedAt));
          const priorityLabel = ATTENTION_CHANGE_PRIORITY_LABELS[change.priority] ?? "普通";
          return (
            <li
              className="sf-hm-attention-item"
              key={change.changeId}
              data-priority={change.priority}
              data-decision-required={change.decisionRequired ? "true" : "false"}
            >
              <div className="sf-hm-attention-meta">
                <span className="sf-hm-attention-priority" data-priority={change.priority}>
                  {priorityLabel}
                </span>
                {change.decisionRequired && <span className="sf-hm-attention-decision">需你处理</span>}
                <time dateTime={time.iso || undefined}>{time.label}</time>
              </div>
              <p className="sf-hm-attention-title">{change.title}</p>
              {change.summary && <p className="sf-hm-attention-summary">{change.summary}</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
