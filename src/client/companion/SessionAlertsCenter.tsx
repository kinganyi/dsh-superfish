import { useState, type MouseEvent, type ReactNode } from "react";
import {
  isSafeHostSessionId,
  type SessionAlertView,
  type SessionAlertViewKind,
} from "../../domain/session-alert-view.ts";
import { Glyph } from "../components/Icons.tsx";
import {
  sessionOpenFailure,
  type OpenSessionHandler,
  type SessionOpenResult,
} from "../utils/sessionOpen.ts";
import { localTime } from "./client.ts";

export const SESSION_ALERT_KIND_LABELS: Readonly<Record<SessionAlertViewKind, string>> = Object.freeze({
  waiting_answer: "等待回答",
  waiting_approval: "等待审批",
  completed: "已完成",
  interrupted: "已中断",
  error: "出错",
});

export const SESSION_ALERT_OPEN_FAILED = "未能打开该会话，请在 DSH 的会话列表中重试。";
export const SESSION_ALERT_OPEN_UNAVAILABLE = "当前环境不支持打开会话。";
export const SESSION_ALERT_OPEN_INVALID = "该提醒的会话标识无效，无法打开。";

interface Props {
  readonly alerts: readonly SessionAlertView[];
  readonly openSession?: OpenSessionHandler;
}

function timeParts(epochMs: number): { readonly iso: string; readonly label: string } {
  const date = new Date(epochMs);
  if (!Number.isFinite(date.getTime())) return { iso: "", label: "" };
  const iso = date.toISOString();
  return { iso, label: localTime(iso).slice(5) || iso.slice(5, 16).replace("T", " ") };
}

/**
 * Read-only "会话提醒" center for the SuperFish Home panel. It renders only active reminders
 * (the host route already filters tombstones), never exposes alert payloads, and its sole
 * action opens the existing DSH session through Home's native `openSession` handler.
 */
export function SessionAlertsCenter({ alerts, openSession }: Props): ReactNode {
  const [failure, setFailure] = useState<{ readonly alertId: string; readonly message: string } | null>(null);
  if (!alerts || alerts.length === 0) return null;

  const fail = (alertId: string, message: string): void => {
    setFailure({ alertId, message });
  };

  const open = (alert: SessionAlertView): void => {
    if (!isSafeHostSessionId(alert.hostSessionId)) {
      fail(alert.id, SESSION_ALERT_OPEN_INVALID);
      return;
    }
    if (typeof openSession !== "function") {
      fail(alert.id, SESSION_ALERT_OPEN_UNAVAILABLE);
      return;
    }
    let result: SessionOpenResult | void;
    try {
      result = openSession(alert.hostSessionId);
    } catch {
      // Never surface an exception message: the handler may carry host-internal details.
      fail(alert.id, SESSION_ALERT_OPEN_FAILED);
      return;
    }
    if (sessionOpenFailure(result) !== null) {
      fail(alert.id, SESSION_ALERT_OPEN_FAILED);
      return;
    }
    setFailure(null);
  };

  const visibleFailure = failure && alerts.some((alert) => alert.id === failure.alertId) ? failure : null;
  const count = alerts.length;

  return (
    <section className="sf-hm-alerts" aria-labelledby="sf-hm-alerts-title">
      <div className="sf-hm-inbox-head">
        <h2 className="sf-hm-inbox-title" id="sf-hm-alerts-title">
          <Glyph name="pulse" />会话提醒{" "}
          <span className="sf-hm-inbox-count" title={`${count} 条会话提醒`}>({count})</span>
        </h2>
        <small className="sf-hm-inbox-hint">只打开原会话；回答、审批请在 DSH 中处理。</small>
      </div>
      <ul className="sf-hm-alert-list">
        {alerts.map((alert, index) => {
          const titledId = `sf-hm-alert-title-${index}`;
          const title = alert.title && alert.title.trim().length > 0 ? alert.title : "未命名会话";
          const canOpen = isSafeHostSessionId(alert.hostSessionId);
          const time = timeParts(alert.updatedAt);
          return (
            <li className="sf-hm-alert" key={alert.id} data-kind={alert.kind}>
              <div className="sf-hm-alert-main">
                <div className="sf-hm-alert-meta">
                  <span className="sf-hm-alert-kind">{SESSION_ALERT_KIND_LABELS[alert.kind] ?? "提醒"}</span>
                  <span className="sf-hm-alert-priority">优先级 {alert.priority}</span>
                  <time dateTime={time.iso || undefined}>{time.label}</time>
                </div>
                <p className="sf-hm-alert-title" id={titledId}>{title}</p>
              </div>
              {canOpen
                ? (
                  <button
                    type="button"
                    className="sf-btn sf-btn-sm"
                    aria-label="打开会话"
                    aria-describedby={titledId}
                    title="在 DSH 中打开该会话，不发送、不代答、不审批"
                    onClick={(event: MouseEvent<HTMLButtonElement>) => {
                      event.preventDefault();
                      event.stopPropagation();
                      open(alert);
                    }}
                  >打开会话</button>
                )
                : <span className="sf-hm-alert-muted">该提醒没有可打开的会话</span>}
            </li>
          );
        })}
      </ul>
      {visibleFailure && <p className="sf-hm-alert-error" role="alert">{visibleFailure.message}</p>}
    </section>
  );
}
