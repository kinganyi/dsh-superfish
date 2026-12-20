/**
 * 「运行位置」drawer tab — per project-member-session runtime location
 * (`src/client/pages/projects/ProjectRuntimePanel.tsx`).
 *
 * Every active membership (a BOT bound to a project role + session) owns its own
 * `runtimeNodeId`: empty = this machine (default); a station id = that remote station.
 * Changing one row never affects the same BOT in another project, stream or role.
 *
 * The stations list is read lazily when this tab opens, so the drawer's other tabs
 * issue no `/stations` request. Drafts are keyed by membershipId so the 4s roster
 * refresh cannot overwrite an unsaved choice. A successful save clears the draft, keeps
 * the saved baseline until `props.memberships` catches up, refreshes the project, and
 * nudges `/stations` subscribers so bound-session counts are not stale.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type ProjectMembershipDto,
  type StationDto,
} from "../../api.ts";
import { notifySuperfishCachePath } from "../../cache.ts";
import { BusyLabel } from "../../components/BusyLabel.tsx";
import { Badge, ErrorBanner } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import { PROJECT_ROLE_META, STATION_STATUS_META } from "../../i18n-labels.ts";
import { shortHostSessionId } from "../../../domain/session-membership.ts";

interface RuntimeSaveResponse {
  readonly membership?: ProjectMembershipDto;
  readonly previousNodeId?: string | null;
  readonly changed?: boolean;
}

const LOCAL_VALUE = "";

function membershipSessionLabel(m: ProjectMembershipDto): string {
  const base = m.sessionTitle?.trim() || m.title?.trim() || "未命名会话";
  const shortId = shortHostSessionId(m.hostSessionId);
  return shortId ? `${base} · #${shortId}` : base;
}

function stationStateLabel(st: StationDto): string {
  if (st.enabled === false) return "已停用";
  const meta = st.lastProbeStatus ? STATION_STATUS_META[st.lastProbeStatus] : undefined;
  return meta?.label ?? "待探测";
}

/** Short note for a non-ready station that is only chosen as a draft (not saved yet). */
function stationStateNotice(st: StationDto): string {
  if (st.enabled === false) return "所选驻点已停用，请先在设置中启用后再保存。";
  if (st.lastProbeStatus === "offline") return "所选驻点当前离线：仍可保存，恢复后生效。";
  if (st.lastProbeStatus === "needs_init") return "所选驻点待初始化：可保存，首次执行前需先在设置中初始化工作区。";
  if (st.lastProbeStatus === "incompatible") return "所选驻点不兼容：可保存，但需先修复远端环境才能执行。";
  if (st.lastProbeStatus === "error") return "所选驻点探测异常：可保存，建议先到设置查看探测详情。";
  return "";
}

function runtimeSaveError(code: string, message: string): string {
  if (code === "RUNTIME_NODE_DISABLED") {
    return "该驻点已停用，请先在「设置 → 执行器与外发 → 远程驻点」启用后再保存。";
  }
  if (code === "RUNTIME_NODE_NOT_FOUND") return "所选驻点已不存在，请刷新驻点列表后重新选择。";
  if (code === "MEMBERSHIP_NOT_FOUND") return "该成员会话不存在或已变更，请刷新项目后重试。";
  if (code === "INVALID_RUNTIME_NODE_ID") return "所选驻点无效，请重新选择。";
  return `保存运行位置失败：${message}`;
}

export function ProjectRuntimePanel(props: {
  readonly projectKey: string;
  readonly memberships: readonly ProjectMembershipDto[];
  readonly onRefresh: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string }) => void;
  readonly onNotice: (msg: string) => void;
}): ReactNode {
  const { projectKey, memberships, onRefresh, onError, onNotice } = props;

  const [stations, setStations] = useState<readonly StationDto[] | null>(null);
  const [stationsLoading, setStationsLoading] = useState<boolean>(false);
  const [stationsError, setStationsError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const loadSeq = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeq.current += 1;
    };
  }, []);

  const loadStations = useCallback(async (silent = false): Promise<void> => {
    const seq = ++loadSeq.current;
    if (!silent) {
      setStationsLoading(true);
      setStationsError(null);
    }
    const res = await fetchSuperfish<readonly StationDto[]>("/stations");
    if (seq !== loadSeq.current) return;
    setStationsLoading(false);
    if (!res.ok) {
      setStationsError({ code: res.code, message: res.message });
      return;
    }
    setStationsError(null);
    setStations(Array.isArray(res.data) ? res.data : []);
  }, []);

  useEffect(() => {
    void loadStations();
    return () => {
      // Invalidate an in-flight list response when the tab closes or the project changes.
      loadSeq.current += 1;
    };
  }, [loadStations, projectKey]);

  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  /** Just-saved value per membershipId, kept until refreshed `props.memberships` catches up. */
  const [savedAhead, setSavedAhead] = useState<Readonly<Record<string, string>>>({});
  const [savingId, setSavingId] = useState<string | null>(null);

  useEffect(() => {
    setSavedAhead((prev) => {
      let changed = false;
      const next: Record<string, string> = { ...prev };
      for (const m of memberships) {
        if (m.membershipId in next && (m.runtimeNodeId ?? "") === next[m.membershipId]) {
          delete next[m.membershipId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [memberships]);

  const active = useMemo(
    () => memberships.filter((m) => m.status === "active"),
    [memberships],
  );
  const stationList = stations ?? [];
  const loadingFirst = stations === null && stationsLoading;
  const stationsFailed = stations === null && stationsError !== null;

  /** One unique accessible name per member row (same BOT/title can appear twice). */
  const ariaLabels = useMemo(() => {
    const counts = new Map<string, number>();
    const bases = new Map<string, string>();
    for (const m of active) {
      const base = `成员运行位置：${m.botName}·${membershipSessionLabel(m)}`;
      bases.set(m.membershipId, base);
      counts.set(base, (counts.get(base) ?? 0) + 1);
    }
    const used = new Set<string>();
    const out = new Map<string, string>();
    for (const m of active) {
      let label = bases.get(m.membershipId) ?? "成员运行位置";
      if ((counts.get(label) ?? 0) > 1) {
        label = `${label}·${PROJECT_ROLE_META[m.role]?.label ?? "成员"}`;
      }
      if (used.has(label)) label = `${label}·${m.membershipId.slice(-6)}`;
      used.add(label);
      out.set(m.membershipId, label);
    }
    return out;
  }, [active]);

  const optionsFor = (m: ProjectMembershipDto, draft: string): readonly SfSelectOption[] => {
    const options: SfSelectOption[] = [{ value: LOCAL_VALUE, label: "本机（默认）" }];
    for (const st of stationList) {
      options.push({
        value: st.nodeId,
        label: `${st.name} · ${stationStateLabel(st)}`,
        ...(st.host ? { hint: st.host } : {}),
      });
    }
    // Keep a saved/draft id that is missing from GET /stations selectable so the row can
    // still show its real value and switch back to 本机（默认） without a dead empty select.
    const savedId = m.runtimeNodeId ?? "";
    for (const id of [savedId, draft]) {
      if (!id || options.some((option) => option.value === id)) continue;
      const label = id === savedId ? (m.runtimeNodeName?.trim() || id) : id;
      options.push({ value: id, label, hint: "不在当前驻点列表" });
    }
    return options;
  };

  const saveRuntime = async (m: ProjectMembershipDto, draft: string): Promise<void> => {
    if (savingId !== null) return;
    const savedId = savedAhead[m.membershipId] ?? (m.runtimeNodeId ?? "");
    if (draft === savedId) return;
    const nextId = draft === LOCAL_VALUE ? null : draft;
    setSavingId(m.membershipId);
    try {
      const res = await fetchSuperfish<RuntimeSaveResponse>(
        `/projects/${encodeURIComponent(projectKey)}/memberships/${encodeURIComponent(m.membershipId)}/runtime-node`,
        jsonRequestInit({ nodeId: nextId }, "PATCH"),
      );
      if (!res.ok) {
        onError({ code: res.code, message: runtimeSaveError(res.code, res.message) });
        return;
      }
      const appliedId = res.data?.membership?.runtimeNodeId ?? nextId ?? "";
      setSavedAhead((prev) => ({ ...prev, [m.membershipId]: appliedId }));
      setDrafts((prev) => {
        if (!(m.membershipId in prev)) return prev;
        const next = { ...prev };
        delete next[m.membershipId];
        return next;
      });
      onNotice("运行位置已保存");
      await onRefresh();
      // Keep the shared /stations cache honest (boundMembershipCount changed) and refresh
      // this tab's own copy silently for any later re-render.
      notifySuperfishCachePath("/stations");
      if (mountedRef.current) void loadStations(true);
    } catch (err) {
      onError({
        code: "RUNTIME_NODE_SAVE_FAILED",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: "var(--sf-ink-3)" }}>
        每个项目成员会话单独选择本机或远程驻点；修改只影响这一条成员会话，不会影响同一 BOT 在其他项目或岗位的运行位置。
      </p>
      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: "var(--sf-ink-3)" }}>
        运行位置仅决定该席位任务在本机或远端驻点执行；当前旧驻点一次性执行，不唤醒本地会话、非 remote avatar 持久分身。
      </p>

      {loadingFirst && (
        <div role="status" style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
          正在读取远程驻点…
        </div>
      )}
      {stationsFailed && stationsError && (
        <ErrorBanner
          code={stationsError.code}
          message={`驻点列表读取失败：${stationsError.message}`}
          inline
          onRetry={() => void loadStations()}
        />
      )}
      {!stationsFailed && stations !== null && stationsError && (
        <div style={{ fontSize: 13, color: "var(--sf-warn)", overflowWrap: "anywhere" }}>
          驻点列表可能不是最新：{stationsError.message}
        </div>
      )}
      {stations !== null && stationList.length === 0 && (
        <div className="sf-well" style={{ padding: "9px 11px", fontSize: 13, color: "var(--sf-ink-3)", lineHeight: 1.6 }}>
          还没有远程驻点。可先在「设置 → 执行器与外发 → 远程驻点」添加并初始化。
        </div>
      )}

      {active.length === 0 ? (
        <div className="sf-well" style={{ padding: 12, fontSize: 13, color: "var(--sf-ink-3)" }}>
          还没有项目成员
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {active.map((m) => {
            const savedId = savedAhead[m.membershipId] ?? (m.runtimeNodeId ?? "");
            const draft = drafts[m.membershipId] ?? savedId;
            const dirty = draft !== savedId;
            const rowBusy = savingId === m.membershipId;
            const anySaving = savingId !== null;
            const role = PROJECT_ROLE_META[m.role];
            const roleLabel = role?.label ?? "成员";
            const sessionLabel = membershipSessionLabel(m);
            const stationOfSaved = savedId ? stationList.find((s) => s.nodeId === savedId) : undefined;
            const savedName = stationOfSaved?.name
              ?? (savedId === (m.runtimeNodeId ?? "") ? m.runtimeNodeName : null)
              ?? savedId;
            const chosen = draft ? stationList.find((s) => s.nodeId === draft) : undefined;
            const notice = dirty && chosen ? stationStateNotice(chosen) : "";
            return (
              <div
                key={m.membershipId}
                className="sf-well"
                style={{
                  padding: "10px 12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 7,
                  minWidth: 0,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
                  <strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>{m.botName}</strong>
                  <Badge tone={role?.tone}>{roleLabel}</Badge>
                  {m.streamName && (
                    <span style={{ fontSize: 12, color: "var(--sf-ink-3)", overflowWrap: "anywhere" }}>
                      工作线：{m.streamName}
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 13, color: "var(--sf-ink-2)", display: "flex", gap: 4, flexWrap: "wrap", minWidth: 0 }}>
                  <span style={{ color: "var(--sf-ink-3)" }}>会话：</span>
                  <span style={{ fontWeight: 600, overflowWrap: "anywhere" }} title={m.hostSessionId ?? undefined}>{sessionLabel}</span>
                </div>
                <div style={{ fontSize: 13, color: "var(--sf-ink-3)", overflowWrap: "anywhere" }}>
                  当前运行位置：{savedId ? `远程驻点「${savedName}」` : "本机（默认）"}
                  {dirty && <span style={{ color: "var(--sf-warn)" }}> · 有未保存改动</span>}
                </div>
                {notice && (
                  <div style={{ fontSize: 13, color: "var(--sf-warn)", overflowWrap: "anywhere" }}>{notice}</div>
                )}
                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
                  <SfSelect
                    ariaLabel={ariaLabels.get(m.membershipId) ?? `成员运行位置：${m.botName}`}
                    value={draft}
                    options={optionsFor(m, draft)}
                    onChange={(next) => setDrafts((prev) => ({ ...prev, [m.membershipId]: next }))}
                    disabled={anySaving}
                    style={{ flex: "1 1 220px", minWidth: 180, maxWidth: 440 }}
                  />
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary sf-btn-sm"
                    disabled={!dirty || anySaving}
                    onClick={() => void saveRuntime(m, draft)}
                  >
                    <BusyLabel busy={rowBusy} pending="保存中…">保存</BusyLabel>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
