import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { localTime } from "./client.ts";
import {
  decideToolCapabilityGrantRequest,
  fetchToolCapabilities,
  fetchToolCapabilityGrantRequests,
  type ToolCapabilityDto,
  type ToolCapabilityGrantRequestDecision,
  type ToolCapabilityGrantRequestDto,
  type ToolCapabilityGrantRequestListDto,
  type ToolCapabilitiesSnapshotDto,
} from "./tool-capabilities-client.ts";

/**
 * 「待你确认的一次性工具授权（N）」— the owner UI for the v58 capability-grant request flow.
 *
 * The host view is a 12-key whitelist (ids / state / times only); this component renders only
 * those fields and never copies unknown server fields (no token, no grant id). Every decision is
 * an explicit click: 「允许一次」 first opens an inline local confirmation step and only the
 * second click POSTs `{confirm:true}` to `.../owner/requests/:requestId/allow`. 拒绝 / 取消 POST
 * to the other routes directly. There is no auto approval and no auto grant.
 *
 * P0-12 fixes: (1) poll on a real cadence — 2s while any request is pending, 15s heartbeat while
 * idle, paused while the document is hidden and refreshed immediately when it becomes visible
 * again; (2) when the caller's `capabilities` prop is empty or missing a capability, the
 * component fetches the real registry list itself (short module cache) instead of falling back
 * to a wrong name; (3) list rows show a human capability name and a readable impact summary,
 * with raw ids kept in a `title` tooltip and the「复制诊断信息」button rather than prose.
 */
export const CAPABILITY_GRANT_SECTION_TITLE = "待你确认的一次性工具授权";

export const CAPABILITY_GRANT_NOTICE =
  "只有你确认后，她才会立即执行这一次操作；不会永久放开权限。";

export const CAPABILITY_GRANT_ALLOW_CONFIRM_TEXT =
  "确认后，她才会立即执行这一次操作；仅此一次，不会永久放开权限。";

export const CAPABILITY_GRANT_ALLOWED_NOTICE = "已允许，她正在执行这一次操作。";
export const CAPABILITY_GRANT_DENIED_NOTICE = "已拒绝：这次申请不会执行。";
export const CAPABILITY_GRANT_CANCELLED_NOTICE = "已取消：这次申请不会执行。";
export const CAPABILITY_GRANT_LOAD_ERROR_TEXT = "暂时无法读取待确认的一次性工具授权，请稍后重试。";
export const CAPABILITY_GRANT_BAD_RESPONSE_TEXT = "能力授权申请返回的结果不符合预期，已忽略。";
export const CAPABILITY_GRANT_CONNECT_ERROR_TEXT = "暂时无法连接本地服务，请稍后重试。";
export const CAPABILITY_GRANT_REGISTRY_ERROR_TEXT = "能力清单暂时读不到，无法显示能力名称。";
export const CAPABILITY_GRANT_NAME_UNKNOWN_TEXT = "未识别的能力";

/** Poll cadence: a pending request is chased every 2s; an idle list is a 15s heartbeat. */
export const CAPABILITY_GRANT_PENDING_POLL_MS = 2_000;
export const CAPABILITY_GRANT_IDLE_POLL_MS = 15_000;
/** Short registry cache: enough to stop each poll from re-reading the whole capability list. */
export const CAPABILITY_GRANT_REGISTRY_CACHE_MS = 30_000;

/** Built-in capability human names. Keyed by stableKey (the manifest's stable identity). */
export const CAPABILITY_GRANT_BUILTIN_HUMAN_NAMES: Readonly<Record<string, string>> = Object.freeze({
  "superfish:builtin.system_status.v1": "查看 SuperFish 运行状态",
  "builtin.system_status.v1": "查看 SuperFish 运行状态",
});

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

/** Next poll delay in ms: 2s while a request is pending, otherwise the 15s heartbeat. */
export function capabilityGrantPollDelayMs(pendingCount: number): number {
  return pendingCount > 0 ? CAPABILITY_GRANT_PENDING_POLL_MS : CAPABILITY_GRANT_IDLE_POLL_MS;
}

const HAN_TEXT_RE = /\p{Script=Han}/u;
const MACHINE_TOKEN_RE = /^[A-Za-z0-9_.:/@-]+$/;

function externalToolNameToChinese(raw: string): string {
  const tokens = raw.split(/[_.:/\-@]+/).filter((part) => part.length > 0);
  const words: Record<string, string> = {
    read: "读取", list: "列表", get: "查看", view: "查看", search: "搜索", query: "查询",
    write: "写入", create: "新建", add: "添加", update: "更新", edit: "编辑", delete: "删除",
    remove: "删除", send: "发送", post: "提交", run: "运行", exec: "执行", file: "文件",
    files: "文件", note: "笔记", notes: "笔记", project: "项目", projects: "项目",
    message: "消息", messages: "消息", mail: "邮件", calendar: "日程", event: "日程",
  };
  const translated = tokens.map((token) => words[token.toLowerCase()] ?? token);
  return translated.join(" ");
}

/**
 * A human capability name for a grant row. Preference: manifest `displayNameZh`, then the
 * built-in Chinese name table, then a clear business displayName; machine-looking external
 * tool names get a safe Chinese rendering; never the shared wrong fallback name.
 */
export function capabilityGrantDisplayName(
  manifest: ToolCapabilityDto | null | undefined,
  capabilityId?: string,
): string {
  if (manifest) {
    const zh = manifest.displayNameZh?.trim();
    if (zh) return zh;
    const stableKey = manifest.stableKey?.trim();
    if (stableKey && CAPABILITY_GRANT_BUILTIN_HUMAN_NAMES[stableKey]) {
      return CAPABILITY_GRANT_BUILTIN_HUMAN_NAMES[stableKey];
    }
    const raw = manifest.displayName?.trim();
    if (raw) {
      if (HAN_TEXT_RE.test(raw) || !MACHINE_TOKEN_RE.test(raw) || !/[_.:/\-@]/.test(raw)) return raw;
      const chinese = externalToolNameToChinese(raw);
      return chinese.length > 0 ? `外部工具：${chinese}` : `外部工具：${raw}`;
    }
  }
  if (capabilityId && CAPABILITY_GRANT_BUILTIN_HUMAN_NAMES[capabilityId]) {
    return CAPABILITY_GRANT_BUILTIN_HUMAN_NAMES[capabilityId];
  }
  return CAPABILITY_GRANT_NAME_UNKNOWN_TEXT;
}

/** One readable line for the capability's own description ("为什么需要"). */
export function capabilityGrantDescription(manifest: ToolCapabilityDto | null | undefined): string {
  const zh = manifest?.descriptionZh?.trim();
  if (zh) return zh;
  const raw = manifest?.description?.trim();
  return raw && raw.length > 0 ? raw : "你的伙伴想在你的会话里使用这项能力。";
}

/** "可读 / 可改哪些": a readable scope summary derived from the request's scope token. */
export function capabilityGrantImpactSummary(scope: string): string {
  const text = scope.trim();
  if (text.length === 0) return "影响范围未注明";
  const lower = text.toLowerCase();
  const canWrite = /(write|edit|update|create|delete|remove|append|send|post|exec|run|apply|put|patch)/.test(lower);
  const canRead = /(read|list|get|view|search|query|open|fetch|select)/.test(lower);
  if (canWrite && canRead) return `可读可改：${text}`;
  if (canWrite) return `可改：${text}`;
  if (canRead) return `可读：${text}`;
  return `按申请范围使用：${text}`;
}

/** Full diagnostic payload for the「复制诊断信息」button and the title tooltip (never prose). */
export function capabilityGrantDiagnosticText(request: ToolCapabilityGrantRequestDto): string {
  return [
    `requestId=${request.requestId}`,
    `capabilityId=${request.capabilityId}`,
    `scope=${request.scope}`,
    `callId=${request.callId}`,
    `agentId=${request.agentId}`,
    `sessionId=${request.sessionId}`,
    `requestedAt=${request.requestedAt}`,
    `expiresAt=${request.expiresAt}`,
  ].join("\n");
}

interface CapabilityRegistryCacheEntry {
  readonly loadedAt: number;
  readonly byId: ReadonlyMap<string, ToolCapabilityDto>;
}

let capabilityRegistryCache: CapabilityRegistryCacheEntry | null = null;

/** Test seam: drop the short capability registry cache between renders. */
export function clearCapabilityGrantRegistryCache(): void {
  capabilityRegistryCache = null;
}

function readFreshCapabilityRegistryCache(nowMs: number): CapabilityRegistryCacheEntry | null {
  if (capabilityRegistryCache === null) return null;
  if (nowMs - capabilityRegistryCache.loadedAt > CAPABILITY_GRANT_REGISTRY_CACHE_MS) return null;
  return capabilityRegistryCache;
}

function rememberCapabilityRegistry(snapshot: ToolCapabilitiesSnapshotDto): ReadonlyMap<string, ToolCapabilityDto> {
  const byId = new Map<string, ToolCapabilityDto>();
  for (const capability of snapshot.capabilities) byId.set(capability.id, capability);
  capabilityRegistryCache = { loadedAt: Date.now(), byId };
  return byId;
}

export interface CapabilityGrantRequestsSectionProps {
  readonly capabilities: readonly ToolCapabilityDto[];
  readonly onNotice: (notice: string) => void;
}

export interface CapabilityGrantRequestsViewProps {
  readonly density?: "full" | "compact";
  /** Optional preloaded capability manifests; missing ids are fetched from the real registry. */
  readonly capabilities?: readonly ToolCapabilityDto[];
  readonly onNotice?: (notice: string) => void;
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

/**
 * P0-12/O5: the ticket-mode allow response returns the ticket status `consumed` (not the legacy
 * grant-world `allowed`). Accept both for an allow click; deny/cancel keep their exact states.
 */
export function capabilityGrantDecisionAccepted(
  decision: ToolCapabilityGrantRequestDecision,
  state: string,
): boolean {
  if (decision === "allow") return state === "consumed" || state === "allowed";
  return state === decisionState(decision);
}

/**
 * Self-sufficient grant request view. Mount with `density="compact"` in a home inbox or badge
 * bubble; both densities share the same data source (the owner requests endpoint) and disappear
 * together once a decision settles.
 */
export function CapabilityGrantRequestsView({
  density = "full",
  capabilities,
  onNotice,
}: CapabilityGrantRequestsViewProps): ReactNode {
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const loadRef = useRef<() => Promise<void>>(async () => {});
  const [list, setList] = useState<ToolCapabilityGrantRequestListDto | null>(null);
  const [loadError, setLoadError] = useState("");
  const { notice, setNotice, error, setError } = useFeedback();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [registryById, setRegistryById] = useState<ReadonlyMap<string, ToolCapabilityDto>>(() => new Map());
  const [registryError, setRegistryError] = useState(false);
  const [registryAttempt, setRegistryAttempt] = useState(0);

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const armNext = useCallback((pendingCount: number): void => {
    clearTimer();
    if (!mounted.current) return;
    if (document.visibilityState === "hidden") return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void loadRef.current();
    }, capabilityGrantPollDelayMs(pendingCount));
  }, [clearTimer]);

  const load = useCallback(async (): Promise<void> => {
    try {
      const result = await fetchToolCapabilityGrantRequests();
      if (!mounted.current) return;
      if (!result.ok) {
        setLoadError(CAPABILITY_GRANT_LOAD_ERROR_TEXT);
        armNext(0);
        return;
      }
      const picked = pickToolCapabilityGrantRequestList(result.data);
      if (!picked) {
        setLoadError(CAPABILITY_GRANT_LOAD_ERROR_TEXT);
        armNext(0);
        return;
      }
      setLoadError("");
      setList(picked);
      setNowMs(Date.now());
      armNext(picked.pendingCount);
    } catch {
      if (mounted.current) {
        setLoadError(CAPABILITY_GRANT_LOAD_ERROR_TEXT);
        armNext(0);
      }
    }
  }, [armNext]);

  useEffect(() => {
    mounted.current = true;
    loadRef.current = load;
    void load();
    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") clearTimer();
      else void load();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      mounted.current = false;
      clearTimer();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [load, clearTimer]);

  useEffect(() => {
    if (!list || list.items.length === 0) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [list]);

  // The caller may pass `capabilities={[]}` (or omit a capability): fetch the real registry
  // list ourselves and build the capabilityId → manifest map. A short module cache keeps the
  // per-poll path from re-reading the whole registry.
  const passedById = useMemo(() => {
    const map = new Map<string, ToolCapabilityDto>();
    for (const capability of capabilities ?? []) map.set(capability.id, capability);
    return map;
  }, [capabilities]);

  const mergedById = useMemo(() => {
    const map = new Map<string, ToolCapabilityDto>(passedById);
    for (const [id, manifest] of registryById) if (!map.has(id)) map.set(id, manifest);
    return map;
  }, [passedById, registryById]);

  const missingCapabilityIds = useMemo(() => {
    if (!list) return [] as string[];
    const missing = new Set<string>();
    for (const request of list.items) {
      if (request.state !== "pending") continue;
      if (!mergedById.has(request.capabilityId)) missing.add(request.capabilityId);
    }
    return [...missing].sort();
  }, [list, mergedById]);

  const missingCapabilityKey = missingCapabilityIds.join("|");

  useEffect(() => {
    if (missingCapabilityKey.length === 0) return;
    const cached = readFreshCapabilityRegistryCache(Date.now());
    if (cached && missingCapabilityIds.every((id) => cached.byId.has(id))) {
      setRegistryById(cached.byId);
      setRegistryError(false);
      return;
    }
    let cancelled = false;
    setRegistryError(false);
    void (async () => {
      try {
        const result = await fetchToolCapabilities();
        if (cancelled) return;
        if (!result.ok || !result.data || !Array.isArray(result.data.capabilities)) {
          setRegistryError(true);
          return;
        }
        const byId = rememberCapabilityRegistry(result.data);
        if (cancelled) return;
        setRegistryById(byId);
      } catch {
        if (!cancelled) setRegistryError(true);
      }
    })();
    return () => { cancelled = true; };
  }, [missingCapabilityKey, registryAttempt]);

  const runDecision = async (requestId: string, decision: ToolCapabilityGrantRequestDecision): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(requestId);
    setError(null);
    setNotice(null);
    try {
      const result = await decideToolCapabilityGrantRequest(requestId, decision);
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "CAPABILITY_GRANT_DECISION_FAILED", message: capabilityGrantRequestErrorText(result.code) });
        return;
      }
      if (!result.data || !capabilityGrantDecisionAccepted(decision, result.data.state)) {
        setError({ code: "CAPABILITY_GRANT_BAD_RESPONSE", message: CAPABILITY_GRANT_BAD_RESPONSE_TEXT });
        return;
      }
      setList((prev) => prev
        ? {
          pendingCount: Math.max(0, prev.pendingCount - 1),
          items: prev.items.filter((item) => item.requestId !== requestId),
        }
        : prev);
      setConfirmingId(null);
      setError(null);
      if (onNotice) onNotice(decisionNotice(decision));
      else setNotice(decisionNotice(decision));
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: CAPABILITY_GRANT_CONNECT_ERROR_TEXT });
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusyId(null);
    }
  };

  const copyDiagnostic = (request: ToolCapabilityGrantRequestDto): void => {
    const text = capabilityGrantDiagnosticText(request);
    try {
      void navigator.clipboard?.writeText(text);
    } catch {
      /* clipboard unavailable: the same text is available from the title tooltip */
    }
    setNotice("已复制诊断信息");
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
  if (visible.length === 0) {
    // The last pending request may disappear right after a decision; keep its floating
    // result reachable for standalone mounts (hosting panels render it via onNotice instead).
    if (!notice && !error) return null;
    return <>
      {error && (
        <Feedback
          key={error.code + error.message}
          tone="danger"
          code={error.code}
          message={error.message}
          onDismiss={() => setError(null)}
        />
      )}
      {notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
    </>;
  }

  const compact = density === "compact";

  return <section className="sf-self-section sf-cap-grant-section" aria-label={CAPABILITY_GRANT_SECTION_TITLE}
    data-testid="capability-grant-requests-section" data-density={density}>
    <div className="sf-self-section-head">
      <h3>{`${CAPABILITY_GRANT_SECTION_TITLE}（${visible.length}）`}</h3>
      <span className="sf-self-pill" data-status="draft">仅主人可见</span>
    </div>
    {!compact && <p className="sf-cap-grant-notice">{CAPABILITY_GRANT_NOTICE}</p>}
    {error && (
      <Feedback
        key={error.code + error.message}
        tone="danger"
        code={error.code}
        message={error.message}
        onDismiss={() => setError(null)}
      />
    )}
    {notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
    {registryError && (
      <Feedback
        tone="danger"
        code="CAPABILITY_REGISTRY_LOAD_FAILED"
        message={CAPABILITY_GRANT_REGISTRY_ERROR_TEXT}
        onDismiss={() => setRegistryError(false)}
      >
        <button type="button" className="sf-btn sf-btn-sm" onClick={() => setRegistryAttempt((n) => n + 1)}>重试</button>
      </Feedback>
    )}
    <ul className="sf-cap-grant-list" aria-label="待你确认的一次性工具授权列表">
      {visible.map((request) => {
        const remaining = grantRequestRemainingSeconds(request.expiresAt, nowMs);
        const manifest = mergedById.get(request.capabilityId);
        const capabilityName = capabilityGrantDisplayName(manifest, request.capabilityId);
        const diagnostic = capabilityGrantDiagnosticText(request);
        const impact = capabilityGrantImpactSummary(request.scope);
        const confirming = confirmingId === request.requestId;
        return <li key={request.requestId} className="sf-cap-grant-item" data-request-id={request.requestId}>
          <div className="sf-cap-grant-head">
            <strong className="sf-cap-grant-name" title={diagnostic}>{capabilityName}</strong>
            <span className="sf-self-pill" data-status="draft">待你确认 · pending</span>
            <time dateTime={request.expiresAt}>{localTime(request.expiresAt)}</time>
          </div>
          {!compact && <p className="sf-cap-grant-subtitle">
            你的伙伴会话想使用这项能力：{capabilityGrantDescription(manifest)}
          </p>}
          <dl className="sf-cap-grant-facts">
            <div><dt>影响范围</dt><dd className="sf-cap-grant-impact">{impact}</dd></div>
            <div><dt>过期倒计时</dt><dd className="sf-cap-grant-countdown"
              data-testid={`capability-grant-countdown-${request.requestId}`}>剩余 {remaining} 秒</dd></div>
          </dl>
          <div className="sf-cap-grant-diagnostic-row">
            <button type="button" className="sf-btn sf-btn-sm sf-cap-grant-copy"
              title={diagnostic} onClick={() => copyDiagnostic(request)}>复制诊断信息</button>
          </div>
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
                onClick={() => { setError(null); setConfirmingId(request.requestId); }}>允许一次</button>
              <button type="button" className="sf-btn sf-btn-sm" disabled={busyId !== null}
                onClick={() => void runDecision(request.requestId, "deny")}>拒绝</button>
              <button type="button" className="sf-btn sf-btn-sm" disabled={busyId !== null}
                onClick={() => void runDecision(request.requestId, "cancel")}>取消</button>
              <span className="sf-cap-hint">仅这一次，确认后立即执行。</span>
            </div>}
        </li>;
      })}
    </ul>
  </section>;
}

/** Backwards-compatible owner section: same props as before, now backed by the self-healing view. */
export function CapabilityGrantRequestsSection({
  capabilities,
  onNotice,
}: CapabilityGrantRequestsSectionProps): ReactNode {
  return <CapabilityGrantRequestsView density="full" capabilities={capabilities} onNotice={onNotice} />;
}
