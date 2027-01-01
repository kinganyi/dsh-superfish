/** Pure target filtering, grouping and text formatting for the「转到会话」forward dialog. */

import {
  QUOTA_EXCEEDED_LABEL,
  isQuotaExceededReason,
  quotaExceededMessage,
} from "../../shared/agent-link-failure-reason.ts";

export interface RawForwardSessionRow {
  readonly sessionId?: unknown;
  readonly sessionUid?: unknown;
  readonly host?: unknown;
  readonly title?: unknown;
  readonly botName?: unknown;
  readonly cwd?: unknown;
  readonly projectId?: unknown;
  readonly projectKey?: unknown;
  readonly status?: unknown;
  readonly closedAt?: unknown;
  readonly lastSeenAt?: unknown;
  readonly openedAt?: unknown;
  readonly hostArchived?: unknown;
  readonly hostBlank?: unknown;
  /** Optional owner-only binding summary attached by GET /sessions (already whitelisted server-side). */
  readonly agentLink?: unknown;
}

export type ForwardAgentLinkApp = "dsh" | "chatgpt" | "codex" | "antigravity" | "workbuddy" | "zcode";
export type ForwardAgentLinkMode = "self" | "command" | "direct";

/** Client-side copy of the five-field binding summary; never carries paths, raw accounts or bodies. */
export interface ForwardAgentLinkSummary {
  readonly app: ForwardAgentLinkApp;
  readonly mode: ForwardAgentLinkMode;
  readonly generation: number;
  readonly title: string;
  readonly deviceId: string;
}

const FORWARD_AGENT_LINK_APPS: readonly ForwardAgentLinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const FORWARD_AGENT_LINK_MODES: readonly ForwardAgentLinkMode[] = ["self", "command", "direct"];
const AGENT_LINK_APP_LABELS: Readonly<Record<ForwardAgentLinkApp, string>> = {
  dsh: "DSH",
  chatgpt: "ChatGPT",
  codex: "Codex",
  antigravity: "Antigravity",
  workbuddy: "WorkBuddy",
  zcode: "ZCode",
};
const AGENT_LINK_MODE_LABELS: Readonly<Record<ForwardAgentLinkMode, string>> = {
  self: "本体",
  command: "指挥",
  direct: "直传",
};

/**
 * Validate and whitelist a binding summary returned by `/sessions`. Rebuilds a fresh five-field
 * object so unknown/extra properties from the network payload are never kept or rendered.
 */
export function parseForwardAgentLink(raw: unknown): ForwardAgentLinkSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const { app, mode, generation, title, deviceId, status } = record;
  // Defensive: a raw binding row accidentally passed through with a disabled/revoked lifecycle
  // state must not be shown or treated as available.
  if (typeof status === "string" && /^(disabled|paused|revoked|unbound|archived|closed|inactive|stopped|retired)$/i.test(status.trim())) {
    return null;
  }
  if (typeof app !== "string" || !(FORWARD_AGENT_LINK_APPS as readonly string[]).includes(app)) return null;
  if (typeof mode !== "string" || !(FORWARD_AGENT_LINK_MODES as readonly string[]).includes(mode)) return null;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return null;
  if (typeof title !== "string" || typeof deviceId !== "string") return null;
  return { app: app as ForwardAgentLinkApp, mode: mode as ForwardAgentLinkMode, generation, title, deviceId };
}

export function formatAgentLinkModeLabel(mode: ForwardAgentLinkMode): string {
  return AGENT_LINK_MODE_LABELS[mode];
}

export function formatAgentLinkAppLabel(app: ForwardAgentLinkApp): string {
  return AGENT_LINK_APP_LABELS[app];
}

/** Human label showing the REAL bound target and mode (never a raw path or account). */
export function formatAgentLinkTargetLabel(link: ForwardAgentLinkSummary): string {
  const app = AGENT_LINK_APP_LABELS[link.app];
  const mode = AGENT_LINK_MODE_LABELS[link.mode];
  const title = link.title.trim();
  const device = link.deviceId === "" ? "" : ` · ${link.deviceId === "local" ? "本机" : link.deviceId}`;
  return `${mode} · ${app}${title ? `「${title}」` : ""}${device}`;
}

/** Existing warning/danger tone vocabulary used by forward surfaces. */
export type ForwardFailureTone = "danger";

/** User-facing failure presentation: short label, tone and detailed non-retry hint. */
export interface ForwardFailureView {
  readonly label: string;
  readonly tone: ForwardFailureTone;
  readonly detail: string;
}

/**
 * Map a failed-forward reason to an explicit user-facing label/detail. Only quota/usage-limit
 * exhaustion has a dedicated view; every other failure returns null so its existing copy and
 * rendering path stay unchanged.
 */
export function forwardFailureView(reason: unknown): ForwardFailureView | null {
  if (!isQuotaExceededReason(reason)) return null;
  return {
    label: QUOTA_EXCEEDED_LABEL,
    tone: "danger",
    detail: quotaExceededMessage("forward"),
  };
}

/** Live host-session cross-check info read from the DSH client stores (optional, read-only). */
export interface ForwardLiveHostSession {
  readonly id: string;
  readonly title?: string;
  readonly blank?: boolean;
  readonly origin?: string;
  readonly parentId?: string;
}

export interface ForwardLiveHostSnapshot {
  /** Host-confirmed archived session ids (workspaces store); always authoritative when present. */
  readonly archivedIds: readonly string[];
  /**
   * Host-visible session rows when `sessions.list` snapshot is ready; `null` when unknown/not ready.
   * When an array is supplied it is authoritative membership (including an empty ready list).
   */
  readonly listed: readonly ForwardLiveHostSession[] | null;
}

export type ForwardSessionGroupKey = "project" | "other";

export interface ForwardSessionTarget {
  readonly sessionId: string;
  readonly sessionUid: string;
  readonly title: string;
  readonly botName: string;
  readonly cwd: string;
  readonly projectId: string;
  readonly projectKey: string;
  readonly status: string;
  readonly group: ForwardSessionGroupKey;
  readonly lastSeenAt: string;
  readonly openedAt: string;
  /** Binding summary when the session has a live agent-link binding; `null` for unbound sessions. */
  readonly agentLink: ForwardAgentLinkSummary | null;
}

export interface ForwardSessionGroup {
  readonly key: ForwardSessionGroupKey;
  readonly label: string;
  readonly items: readonly ForwardSessionTarget[];
}

export interface FilterForwardSessionsResult {
  /** Flat list in display order: 「项目会话」 first, then 「其他会话」; each group ordered active/recent first. */
  readonly items: readonly ForwardSessionTarget[];
  /** Non-empty groups only, fixed order: project first, other second. */
  readonly groups: readonly ForwardSessionGroup[];
  readonly totalMatched: number;
}

export interface FilterForwardSessionOptions {
  readonly currentHostSessionId?: string | null;
  readonly query?: string;
  readonly limit?: number;
  readonly liveHost?: ForwardLiveHostSnapshot | null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : v === null || v === undefined ? "" : String(v).trim();
}

const EMPTY_ID = /^(?:null|undefined|nan|none)$/i;

/** Normalize ids; mapSessionRow stringifies SQL NULL to "null", which must count as missing. */
function idStr(v: unknown): string {
  const s = str(v);
  if (!s || EMPTY_ID.test(s)) return "";
  return s;
}

function flagTrue(v: unknown): boolean {
  if (v === true || v === 1) return true;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    return s === "true" || s === "1";
  }
  return false;
}

function statusRank(status: string): number {
  if (status === "active") return 0;
  if (status === "opening") return 1;
  if (status === "idle") return 2;
  return 3;
}

function timeValue(value: string): number {
  if (!value) return 0;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

function compareTargets(a: ForwardSessionTarget, b: ForwardSessionTarget): number {
  const rankDiff = statusRank(a.status) - statusRank(b.status);
  if (rankDiff !== 0) return rankDiff;
  const ta = timeValue(a.lastSeenAt) || timeValue(a.openedAt);
  const tb = timeValue(b.lastSeenAt) || timeValue(b.openedAt);
  if (ta !== tb) return tb - ta;
  return a.title < b.title ? -1 : a.title > b.title ? 1 : 0;
}

/**
 * Keep real, usable root DSH sessions:
 * - drop closed/lost rows and rows with a closedAt tombstone;
 * - drop host-archived / host-blank / missing-identity rows;
 * - cross-check against the live host list and archive set when available;
 * - never offer the source session itself;
 * - group project-bound sessions first (「项目会话」), then the rest (「其他会话」);
 * - within each group: active/opening before idle, then most recently seen/opened first.
 */
export function filterForwardSessionTargets(
  rows: readonly RawForwardSessionRow[],
  opts: FilterForwardSessionOptions = {},
): FilterForwardSessionsResult {
  const selfId = idStr(opts.currentHostSessionId);
  const query = str(opts.query).toLowerCase();
  const limit = typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : 60;

  const live = opts.liveHost ?? null;
  const archivedIds = new Set<string>();
  for (const raw of live?.archivedIds ?? []) {
    const id = idStr(raw);
    if (id) archivedIds.add(id);
  }
  let listedById: Map<string, ForwardLiveHostSession> | null = null;
  if (live && live.listed !== null && live.listed !== undefined) {
    listedById = new Map();
    for (const row of live.listed) {
      const id = idStr(row?.id);
      if (id) listedById.set(id, row);
    }
  }

  const normalized: ForwardSessionTarget[] = [];
  for (const r of rows || []) {
    if (!r || typeof r !== "object") continue;
    const host = str(r.host).toLowerCase();
    if (host && host !== "dsh") continue;
    const sid = idStr(r.sessionId);
    const suid = idStr(r.sessionUid);
    if (!sid || !suid) continue;
    if (selfId && sid === selfId) continue;
    const status = str(r.status).toLowerCase();
    if (status === "closed" || status === "lost") continue;
    if (str(r.closedAt)) continue;
    if (flagTrue(r.hostArchived) || flagTrue(r.hostBlank)) continue;
    if (archivedIds.has(sid)) continue;

    let liveRow: ForwardLiveHostSession | undefined;
    if (listedById) {
      liveRow = listedById.get(sid);
      if (!liveRow) continue;
      if (liveRow.blank === true) continue;
      const origin = str(liveRow.origin).toLowerCase();
      if (origin === "subagent" || origin === "side") continue;
    }

    const rawTitle = str(r.title);
    const liveTitle = liveRow ? str(liveRow.title) : "";
    const botName = str(r.botName);
    const cwd = str(r.cwd);
    const projectId = idStr(r.projectId);
    const projectKey = str(r.projectKey);
    const fallbackTitle = botName ? `未命名会话 · ${botName}` : "未命名会话";
    const title = rawTitle || liveTitle || fallbackTitle;
    const agentLink = parseForwardAgentLink(r.agentLink);
    const linkHaystack = agentLink ? `\n${agentLink.title}\n${agentLink.app}\n${agentLink.deviceId}` : "";
    const haystack = `${rawTitle}\n${liveTitle}\n${title}\n${botName}\n${cwd}\n${projectKey}\n${sid}${linkHaystack}`.toLowerCase();
    if (query && !haystack.includes(query)) continue;

    normalized.push({
      sessionId: sid,
      sessionUid: suid,
      title,
      botName,
      cwd,
      projectId,
      projectKey,
      status,
      group: projectId ? "project" : "other",
      lastSeenAt: str(r.lastSeenAt),
      openedAt: str(r.openedAt),
      agentLink,
    });
  }

  normalized.sort(compareTargets);

  const projectAll = normalized.filter((item) => item.group === "project");
  const otherAll = normalized.filter((item) => item.group === "other");
  const combined = [...projectAll, ...otherAll];
  const items = combined.slice(0, limit);
  const groups: ForwardSessionGroup[] = [];
  const projectItems = items.filter((item) => item.group === "project");
  const otherItems = items.filter((item) => item.group === "other");
  if (projectItems.length > 0) groups.push({ key: "project", label: "项目会话", items: projectItems });
  if (otherItems.length > 0) groups.push({ key: "other", label: "其他会话", items: otherItems });

  return { items, groups, totalMatched: combined.length };
}

/** Format the full forwarded text shared by「发送到对话框」(host draft) and「直接发送」(host delivery). Never truncated. */
export function buildSessionForwardDraftText(input: {
  readonly text: string;
  readonly sourceLabel?: string;
  readonly note?: string;
}): string {
  const body = (input.text ?? "").trim();
  const note = (input.note ?? "").trim();
  const source = (input.sourceLabel ?? "").trim();
  const parts: string[] = [];
  if (note) parts.push(note);
  if (source) parts.push(`> 转发自：${source}`);
  parts.push(body);
  return parts.join("\n\n");
}

/**
 * Direct pass-through text: ONLY the selected verbatim original text plus the note the user
 * explicitly typed. Never adds a source header, never trims leading/trailing whitespace/newlines.
 * With a note, the note is appended after one blank line; both parts keep their exact characters.
 */
export function buildSessionForwardDirectText(input: {
  readonly text: string;
  readonly note?: string;
}): string {
  const body = input.text ?? "";
  const note = input.note ?? "";
  return note.length > 0 ? `${body}\n\n${note}` : body;
}

/** Compact one-line source meta label for list item subtitle (never leaks a raw session id). */
export function formatSessionMetaLabel(item: ForwardSessionTarget): string {
  const pieces: string[] = [];
  if (item.botName) pieces.push(item.botName);
  if (item.projectKey && !pieces.includes(item.projectKey)) {
    pieces.push(item.projectKey);
  } else if (item.cwd) {
    const seg = item.cwd.replace(/\\/g, "/").split("/").filter(Boolean);
    const tail = seg.length > 0 ? seg[seg.length - 1] : item.cwd;
    if (tail && !pieces.includes(tail)) pieces.push(tail);
  }
  if (pieces.length === 0) pieces.push(item.group === "project" ? "项目会话" : "其他会话");
  if (item.agentLink) pieces.push(formatAgentLinkTargetLabel(item.agentLink));
  return pieces.join(" · ");
}

/**
 * Viewport-space rectangle accepted by the pure forward-target dropdown geometry.
 * The dialog measures real DOM rects and passes plain numbers here so unit tests can inject
 * synthetic viewports/footer rects without a layout engine.
 */
export interface ForwardDropdownRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface ForwardDropdownPosition {
  readonly left: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly width: number;
  readonly maxHeight: number;
  readonly placement: "down" | "up";
}

export interface ForwardDropdownGeometryInput {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  /** Trigger button rect in viewport coordinates; null/all-zero falls back to a safe default anchor. */
  readonly trigger: ForwardDropdownRect | null;
  /** Bottom edge of the dialog header (an upward popup stops here so the close control stays uncovered). */
  readonly headerBottom?: number;
  /** Visible dialog footer action bar rect; the popup must never intersect it. */
  readonly footer?: Pick<ForwardDropdownRect, "top" | "bottom"> | null;
  readonly itemCount: number;
  readonly groupCount: number;
  readonly margin?: number;
  readonly gap?: number;
  readonly maxHeight?: number;
}

/** Preferred minimum usable height when the larger side can physically provide it. */
export const FORWARD_DROPDOWN_MIN_USABLE_HEIGHT = 96;

export function estimateForwardDropdownHeight(itemCount: number, groupCount: number): number {
  const items = Number.isFinite(itemCount) && itemCount > 0 ? itemCount : 0;
  const groups = Number.isFinite(groupCount) && groupCount > 0 ? groupCount : 0;
  const list = Math.min(280, Math.max(44, items * 56 + groups * 30 + 8));
  // 8px padding top/bottom + 36px search row + 8px gap + list
  return 16 + 36 + 8 + list;
}

/**
 * Fixed-position dropdown geometry anchored to the trigger. Opens below by default; flips above
 * when the space below is tight and the space above is larger. Both sides account for the visible
 * footer bar so the expanded popup never overlaps the dialog's bottom action buttons, and the
 * popup never leaves the viewport safe area or covers the dialog header.
 */
export function computeForwardDropdownGeometry(input: ForwardDropdownGeometryInput): ForwardDropdownPosition {
  const vwRaw = Number.isFinite(input.viewportWidth) && input.viewportWidth > 0 ? input.viewportWidth : 1024;
  const vhRaw = Number.isFinite(input.viewportHeight) && input.viewportHeight > 0 ? input.viewportHeight : 800;
  const margin = Math.max(0, Number.isFinite(input.margin) ? (input.margin as number) : 8);
  const gap = Math.max(0, Number.isFinite(input.gap) ? (input.gap as number) : 6);
  const maxHeightCap = Math.max(0, Number.isFinite(input.maxHeight) ? (input.maxHeight as number) : 336);

  const trigger = input.trigger;
  const triggerValid = !!trigger
    && Number.isFinite(trigger.left) && Number.isFinite(trigger.top)
    && Number.isFinite(trigger.right) && Number.isFinite(trigger.bottom)
    && ((trigger.right - trigger.left) > 0
      || (trigger.bottom - trigger.top) > 0
      || trigger.left > 0
      || trigger.top > 0
      || trigger.bottom > 0);
  const fallbackWidth = 340;
  const fallbackTop = 120;
  const tLeft = triggerValid ? trigger!.left : margin;
  const tTop = triggerValid ? trigger!.top : fallbackTop;
  const tBottom = triggerValid ? trigger!.bottom : fallbackTop + 36;
  const tWidth = triggerValid ? Math.max(0, trigger!.right - trigger!.left) : fallbackWidth;
  const widthRaw = tWidth > 0 ? tWidth : fallbackWidth;
  const availableWidth = Math.max(120, vwRaw - margin * 2);
  const width = Math.min(Math.max(widthRaw, 220), availableWidth);
  const left = Math.max(margin, Math.min(tLeft, Math.max(margin, vwRaw - width - margin)));

  const headerRaw = input.headerBottom;
  const headerBottom = typeof headerRaw === "number" && Number.isFinite(headerRaw) && headerRaw > 0
    ? Math.max(margin, headerRaw)
    : margin;
  const footer = input.footer
    && Number.isFinite(input.footer.top) && Number.isFinite(input.footer.bottom)
    && input.footer.bottom > input.footer.top
    ? input.footer
    : null;

  // Downward space: below the trigger, ending at the earlier of the viewport safe edge and the
  // top of a visible footer that sits below the trigger.
  const downTopRaw = tBottom + gap;
  const viewportBottom = vhRaw - margin;
  const footerBelowTop = footer && footer.top >= tBottom ? footer.top : null;
  const downLimit = footerBelowTop !== null
    ? Math.min(viewportBottom, Math.max(0, footerBelowTop - gap))
    : viewportBottom;
  const spaceDown = Math.max(0, downLimit - downTopRaw);

  // Upward space: above the trigger, starting at the later of the viewport safe edge, the dialog
  // header bottom, and the bottom of a visible footer that sits above the trigger.
  const upBottomRaw = tTop - gap;
  const footerAboveBottom = footer && footer.bottom <= tTop ? footer.bottom : null;
  const upStart = Math.max(margin, headerBottom, footerAboveBottom !== null ? footerAboveBottom + gap : margin);
  const spaceUp = Math.max(0, upBottomRaw - upStart);

  const estimated = estimateForwardDropdownHeight(input.itemCount, input.groupCount);
  const preferred = Math.min(estimated, 200);
  let placement: "down" | "up";
  if (spaceDown >= preferred) placement = "down";
  else if (spaceUp > spaceDown) placement = "up";
  else if (spaceDown >= FORWARD_DROPDOWN_MIN_USABLE_HEIGHT) placement = "down";
  else if (spaceUp >= FORWARD_DROPDOWN_MIN_USABLE_HEIGHT) placement = "up";
  else placement = spaceUp > spaceDown ? "up" : "down";

  const space = placement === "up" ? spaceUp : spaceDown;
  const maxHeight = Math.max(0, Math.min(maxHeightCap, space, estimated));
  if (placement === "up") {
    const bottom = Math.max(margin, vhRaw - Math.max(margin, upBottomRaw));
    return { left, bottom, width, maxHeight, placement: "up" };
  }
  const top = Math.min(Math.max(margin, downTopRaw), Math.max(margin, vhRaw - margin));
  return { left, top, width, maxHeight, placement: "down" };
}
