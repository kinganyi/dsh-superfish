import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { localTime } from "./client.ts";
import {
  decideToolCapabilityGrantRequest,
  fetchToolCapabilityGrantRequests,
  type ToolCapabilityDto,
  type ToolCapabilityGrantRequestDecision,
  type ToolCapabilityGrantRequestDto,
  type ToolCapabilityGrantRequestListDto,
} from "./tool-capabilities-client.ts";

/**
 * 「待你确认的一次性工具授权（N）」— the owner UI for the v58 capability-grant request flow.
 *
 * The host view is a 12-key whitelist (ids / state / times only); this component renders only
 * those fields and never copies unknown server fields (no token, no grant id). Every decision is
 * an explicit click: 「允许一次」 first opens an inline local confirmation step and only the
 * second click POSTs `{confirm:true}` to `.../owner/requests/:requestId/allow`. 拒绝 / 取消 POST
 * to the other two routes directly. There is no auto approval, no auto grant, no polling and no
 * auto retry. The countdown is local-only, derived from the loaded `expiresAt`; at zero the row
 * is hidden (the server's TTL is the authority).
 */
export const CAPABILITY_GRANT_SECTION_TITLE = "待你确认的一次性工具授权";

export const CAPABILITY_GRANT_NOTICE =
  "仅这一次、不自动调用：只有你手动确认后才会发放一次性授权；不会自动批准，也不会自动执行任何工具。";

export const CAPABILITY_GRANT_ALLOW_CONFIRM_TEXT =
  "仅这一次、不自动调用：确认后才会向本地宿主发出这一张一次性授权（grant）的「允许一次」请求。";

export const CAPABILITY_GRANT_ALLOWED_NOTICE = "已允许一次（allowed）：一次性授权 grant 已发放，仅这一次有效。";
export const CAPABILITY_GRANT_DENIED_NOTICE = "已拒绝（denied）：这次申请不会发放授权。";
export const CAPABILITY_GRANT_CANCELLED_NOTICE = "已取消（cancelled）：这次申请不会发放授权。";
export const CAPABILITY_GRANT_LOAD_ERROR_TEXT = "暂时无法读取待确认的一次性工具授权，请稍后重试。";
export const CAPABILITY_GRANT_BAD_RESPONSE_TEXT = "能力授权申请返回的结果不符合预期，已忽略。";
export const CAPABILITY_GRANT_CONNECT_ERROR_TEXT = "暂时无法连接本地服务，请稍后重试。";

/** Fixed, safe error copy for a failed request action (never raw server text or exception detail). */
export function capabilityGrantRequestErrorText(code: string): string {
  switch (code) {
    case "GRANT_REQUEST_INVALID":
      return "能力授权申请无效。";
    case "GRANT_REQUEST_NOT_FOUND":
      return "没有找到这个能力授权申请。";
    case "GRANT_REQUEST_NOT_PENDING":
      return "这个能力授权申请已不在待确认状态。";
    case "GRANT_REQUEST_EXPIRED":
      return "这个能力授权申请已过期。";
    case "GRANT_REQUEST_POLICY_DENIED":
      return "能力访问策略不允许这次申请。";
    case "GRANT_REQUEST_NOT_REQUIRED":
      return "这个能力不需要主人确认。";
    case "GRANT_REQUEST_UNSUPPORTED":
      return "这个能力不支持通过授权申请执行。";
    case "GRANT_REQUEST_DUPLICATE":
      return "这个能力授权申请已存在。";
    case "GRANT_REQUEST_CONFLICT":
      return "同一调用的能力授权申请与已有申请不一致。";
    case "GRANT_REQUEST_LIMIT_EXCEEDED":
      return "待确认的能力授权申请超过上限。";
    case "GRANT_REQUEST_BINDING_MISMATCH":
      return "能力授权申请与本次调用不匹配。";
    case "GRANT_REQUEST_TOKEN_UNAVAILABLE":
      return "能力授权申请暂时无法兑换。";
    case "GRANT_REQUEST_STORAGE_FAILED":
      return "能力授权申请存储失败。";
    case "GRANT_REQUEST_GRANT_FAILED":
      return "能力授权申请未能发出授权。";
    case "GRANT_REQUEST_POLICY_CHANGED":
      return "能力访问策略在申请期间发生了变化。";
    default:
      return "能力授权申请操作未完成，请稍后重试。";
  }
}

/** Remaining whole seconds from a loaded `expiresAt` (local-only; never trusted over server TTL). */
export function grantRequestRemainingSeconds(expiresAt: string, nowMs: number = Date.now()): number {
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) return 0;
  return Math.max(0, Math.ceil((expiresMs - nowMs) / 1000));
}

const GRANT_REQUEST_STATES = new Set([
  "pending",
  "allowed",
  "denied",
  "cancelled",
  "expired",
  "consumed",
]);

function fieldString(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256;
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/**
 * Whitelist-copy one RequestView. Unknown extra fields (a hostile `token`, `grantId`, …) are
 * dropped by construction: only the 12 documented keys can ever enter the rendered state.
 */
export function pickToolCapabilityGrantRequest(raw: unknown): ToolCapabilityGrantRequestDto | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!fieldString(r.requestId) || !fieldString(r.capabilityId) || !fieldString(r.scope)) return null;
  if (!fieldString(r.callId) || !fieldString(r.agentId) || !fieldString(r.sessionId)) return null;
  if (!fieldString(r.requestedAt) || !fieldString(r.expiresAt)) return null;
  if (typeof r.state !== "string" || !GRANT_REQUEST_STATES.has(r.state)) return null;
  if (!nullableString(r.decidedAt) || !nullableString(r.grantExpiresAt) || !nullableString(r.consumedAt)) return null;
  return {
    requestId: r.requestId,
    capabilityId: r.capabilityId,
    scope: r.scope,
    callId: r.callId,
    agentId: r.agentId,
    sessionId: r.sessionId,
    requestedAt: r.requestedAt,
    expiresAt: r.expiresAt,
    state: r.state as ToolCapabilityGrantRequestDto["state"],
    decidedAt: r.decidedAt,
    grantExpiresAt: r.grantExpiresAt,
    consumedAt: r.consumedAt,
  };
}

export function pickToolCapabilityGrantRequestList(raw: unknown): ToolCapabilityGrantRequestListDto | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.pendingCount !== "number" || !Number.isSafeInteger(r.pendingCount) || r.pendingCount < 0) return null;
  if (!Array.isArray(r.items)) return null;
  const items: ToolCapabilityGrantRequestDto[] = [];
  for (const item of r.items) {
    const picked = pickToolCapabilityGrantRequest(item);
    if (!picked) return null;
    items.push(picked);
  }
  return { pendingCount: r.pendingCount, items };
}

export interface CapabilityGrantRequestsSectionProps {
  readonly capabilities: readonly ToolCapabilityDto[];
  readonly onNotice: (notice: string) => void;
}

function decisionNotice(decision: ToolCapabilityGrantRequestDecision): string {
  return decision === "allow"
    ? CAPABILITY_GRANT_ALLOWED_NOTICE
    : decision === "deny"
      ? CAPABILITY_GRANT_DENIED_NOTICE
      : CAPABILITY_GRANT_CANCELLED_NOTICE;
}

function decisionState(decision: ToolCapabilityGrantRequestDecision): string {
  return decision === "allow" ? "allowed" : decision === "deny" ? "denied" : "cancelled";
}

export function CapabilityGrantRequestsSection({
  capabilities,
  onNotice,
}: CapabilityGrantRequestsSectionProps): ReactNode {
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const hasPendingRef = useRef(false);
  const [list, setList] = useState<ToolCapabilityGrantRequestListDto | null>(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const load = useCallback(async (): Promise<void> => {
    setLoadError("");
    try {
      const result = await fetchToolCapabilityGrantRequests();
      if (!mounted.current) return;
      if (!result.ok) {
        setLoadError(CAPABILITY_GRANT_LOAD_ERROR_TEXT);
        return;
      }
      const picked = pickToolCapabilityGrantRequestList(result.data);
      if (!picked) {
        setLoadError(CAPABILITY_GRANT_LOAD_ERROR_TEXT);
        return;
      }
      hasPendingRef.current = picked.pendingCount > 0;
      setList(picked);
      setNowMs(Date.now());
    } catch {
      if (mounted.current) setLoadError(CAPABILITY_GRANT_LOAD_ERROR_TEXT);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    // A pending request can appear while this modal is already open (the 工具能力 tab is
    // disabled during the turn). Keep the owner-facing list fresh with a light local poll;
    // every decision still needs the explicit 允许一次 → 确认允许一次 click.
    const timer = window.setInterval(() => { if (!hasPendingRef.current) void load(); }, 1000);
    return () => { mounted.current = false; window.clearInterval(timer); };
  }, [load]);

  useEffect(() => {
    if (!list || list.items.length === 0) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [list]);

  const runDecision = async (requestId: string, decision: ToolCapabilityGrantRequestDecision): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(requestId);
    setError("");
    try {
      const result = await decideToolCapabilityGrantRequest(requestId, decision);
      if (!mounted.current) return;
      if (!result.ok) {
        setError(capabilityGrantRequestErrorText(result.code));
        return;
      }
      if (!result.data || result.data.state !== decisionState(decision)) {
        setError(CAPABILITY_GRANT_BAD_RESPONSE_TEXT);
        return;
      }
      setList((prev) => prev
        ? (() => {
          const next = { pendingCount: Math.max(0, prev.pendingCount - 1), items: prev.items.filter((item) => item.requestId !== requestId) };
          hasPendingRef.current = next.pendingCount > 0;
          return next;
        })()
        : prev);
      setConfirmingId(null);
      setError("");
      onNotice(decisionNotice(decision));
    } catch {
      if (mounted.current) setError(CAPABILITY_GRANT_CONNECT_ERROR_TEXT);
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusyId(null);
    }
  };

  if (!list) {
    if (!loadError) return null;
    return <div className="sf-self-error sf-cap-grant-load-error" role="alert">
      <span>{loadError}</span>
      <button type="button" className="sf-btn sf-btn-sm" onClick={() => void load()}>重试</button>
    </div>;
  }

  const visible = list.items.filter((item) =>
    item.state === "pending" && grantRequestRemainingSeconds(item.expiresAt, nowMs) > 0);
  if (visible.length === 0) return null;

  return <section className="sf-self-section sf-cap-grant-section" aria-label={CAPABILITY_GRANT_SECTION_TITLE}
    data-testid="capability-grant-requests-section">
    <div className="sf-self-section-head">
      <h3>{`${CAPABILITY_GRANT_SECTION_TITLE}（${visible.length}）`}</h3>
      <span className="sf-self-pill" data-status="draft">仅主人可见</span>
    </div>
    <p className="sf-cap-grant-notice">{CAPABILITY_GRANT_NOTICE}</p>
    {error && <div className="sf-self-error" role="alert">{error}</div>}
    <ul className="sf-cap-grant-list" aria-label="待你确认的一次性工具授权列表">
      {visible.map((request) => {
        const remaining = grantRequestRemainingSeconds(request.expiresAt, nowMs);
        const capabilityName = capabilities.find((cap) => cap.id === request.capabilityId)?.displayName
          ?? request.capabilityId;
        const confirming = confirmingId === request.requestId;
        return <li key={request.requestId} className="sf-cap-grant-item" data-request-id={request.requestId}>
          <div className="sf-cap-grant-head">
            <strong className="sf-cap-grant-name">{capabilityName}</strong>
            <span className="sf-self-pill" data-status="draft">待你确认 · pending</span>
            <time dateTime={request.expiresAt}>{localTime(request.expiresAt)}</time>
          </div>
          <dl className="sf-cap-grant-facts">
            <div><dt>能力 ID</dt><dd>{request.capabilityId}</dd></div>
            <div><dt>exact scope</dt><dd>{request.scope}</dd></div>
            <div><dt>callId</dt><dd>{request.callId}</dd></div>
            <div><dt>agentId</dt><dd>{request.agentId}</dd></div>
            <div><dt>sessionId</dt><dd>{request.sessionId}</dd></div>
            <div><dt>过期倒计时</dt><dd className="sf-cap-grant-countdown"
              data-testid={`capability-grant-countdown-${request.requestId}`}>剩余 {remaining} 秒</dd></div>
          </dl>
          {confirming
            ? <div className="sf-cap-confirm" role="group" aria-label={`确认允许一次：${request.requestId}`}>
              <p className="sf-cap-confirm-text">{CAPABILITY_GRANT_ALLOW_CONFIRM_TEXT}</p>
              <div className="sf-cap-actions">
                <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busyId !== null}
                  onClick={() => void runDecision(request.requestId, "allow")}>确认允许一次</button>
                <button type="button" className="sf-btn sf-btn-sm" disabled={busyId !== null}
                  onClick={() => setConfirmingId(null)}>取消确认</button>
              </div>
            </div>
            : <div className="sf-cap-actions">
              <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busyId !== null}
                onClick={() => { setError(""); setConfirmingId(request.requestId); }}>允许一次</button>
              <button type="button" className="sf-btn sf-btn-sm" disabled={busyId !== null}
                onClick={() => void runDecision(request.requestId, "deny")}>拒绝</button>
              <button type="button" className="sf-btn sf-btn-sm" disabled={busyId !== null}
                onClick={() => void runDecision(request.requestId, "cancel")}>取消</button>
              <span className="sf-cap-hint">仅这一次、不自动调用。</span>
            </div>}
        </li>;
      })}
    </ul>
  </section>;
}
