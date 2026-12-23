/**
 * Phase II P4: read-only owner-panel session alerts (`GET /companion/session-alerts`).
 *
 * The route only reads the host's single existing in-memory `DshSessionAlerts` instance via
 * its `activeItems()` snapshot. It never acks, resolves, answers, approves, mutates the
 * tracker or touches storage. All free-form alert payloads (cwd, questions, error text,
 * toolName, reason, ...) are dropped by the whitelist projection in `session-alert-view.ts`.
 *
 * Authentication reuses the owner-panel gate (`requireOwner`): a verified owner peer only.
 * Pairing Bearer tokens, pet peers and unauthenticated callers are rejected before reading.
 * A host without a wired alert source answers an empty list so the panel simply hides.
 */
import {
  normalizeSessionAlertViews,
  type SessionAlertView,
} from "../../domain/session-alert-view.ts";
import { redactPresenceText } from "../../domain/presence-redact.ts";
import type { SessionAlert } from "../dsh-session-alerts.ts";
import type { RouteContext } from "../route-helpers.ts";

const SESSION_ALERTS_SUBPATH = "/companion/session-alerts";
const UNAVAILABLE_MESSAGE = "会话提醒暂时无法读取，请稍后再试。";

/** Whitelist-map the tracker's active snapshot. Never pass tracker objects through as-is. */
function projectSessionAlerts(items: unknown): readonly SessionAlertView[] {
  if (!Array.isArray(items)) return Object.freeze([]);
  const candidates: Record<string, unknown>[] = [];
  for (const raw of items as readonly Partial<SessionAlert>[]) {
    if (raw === null || typeof raw !== "object") continue;
    try {
      // Defense in depth: activeItems() already filters active, but a faulty source must not
      // make resolved tombstones (or arbitrary upstream objects) visible.
      if (raw.status !== "active") continue;
      candidates.push({
        id: raw.id,
        kind: raw.kind,
        hostSessionId: raw.sessionId,
        ...(typeof raw.title === "string" ? { title: redactPresenceText(raw.title) } : {}),
        priority: raw.priority,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
        revision: raw.revision,
      });
    } catch {
      // A throwing getter on one entry must not fail the whole list.
    }
  }
  return normalizeSessionAlertViews(candidates);
}

export async function tryHandleCompanionSessionAlertsRoutes(ctx: RouteContext): Promise<boolean> {
  if (ctx.subpath !== SESSION_ALERTS_SUBPATH || ctx.method !== "GET") return false;
  if (!ctx.requireOwner()) return true;
  const source = ctx.deps.sessionAlerts;
  let items: readonly SessionAlert[] = [];
  if (source && typeof source.activeItems === "function") {
    try {
      items = source.activeItems();
    } catch {
      ctx.sendJson(503, false, null, { code: "SESSION_ALERTS_UNAVAILABLE", message: UNAVAILABLE_MESSAGE });
      return true;
    }
  }
  ctx.sendJson(200, true, projectSessionAlerts(items), null);
  return true;
}
