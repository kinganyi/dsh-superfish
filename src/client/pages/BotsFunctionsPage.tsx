/**
 * SuperFish v2.3 `BOT 与职能` (BOT × Function Binary Ontology) Console Page.
 *
 * v2.3 Hardening Upgrades:
 *  - Request-sequence race protection on `loadFnDetail`.
 *  - Zero silent error swallowing across all BOT/function/delegation/writer operations.
 *  - IME composition guard on delegation tester Enter.
 *  - Complete Single-Writer management UI (active lock holder + Transfer / Force Takeover).
 *  - Delegation plan result displays full `candidates` scoring breakdown and `mountedFunctions`.
 *  - Complete ARIA `role="tablist"` / `role="tab"` / `aria-selected` semantics.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type BotDetailDto,
  type DelegationPlanDto,
  type FunctionBriefDto,
  type FunctionDetailDto,
  type MemoryEntryDto,
  type SessionDto,
} from "../api.ts";
import {
  CASE_KIND_ZH,
  CASE_SOURCE_ZH,
  FUNCTION_STATUS_META,
  labelSubject,
  MEMORY_KIND_ZH,
  SESSION_STATUS_META,
} from "../i18n-labels.ts";
import {
  Badge,
  CopyButton,
  ErrorBanner,
  InlineConfirmButton,
  NoticeBanner,
  StatusDot,
} from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import { useRequestGuard } from "../hooks/useRequestGuard.ts";
import { formatIso } from "../utils/format.ts";
import { createEnterHandler } from "../utils/keyboard.ts";
import { FunctionDraftEditor } from "./bots/FunctionDraftEditor.tsx";

type SubView = "bots" | "functions" | "delegation";

const FN_FILTER_OPTIONS: readonly SfSelectOption<"all" | "published" | "review" | "draft">[] = [
  { value: "all", label: "全部状态" },
  { value: "published", label: "仅看已上线" },
  { value: "review", label: "仅看审阅中" },
  { value: "draft", label: "仅看草稿与熔断" },
];

const CASE_KIND_OPTIONS: readonly SfSelectOption<"golden" | "negative">[] = [
  { value: "golden", label: "正例（希望保持的做法）" },
  { value: "negative", label: "反例（必须避免的做法）" },
];

function resolveMemoryOriginLabel(
  mem: MemoryEntryDto,
  sessionsById: ReadonlyMap<string, SessionDto>,
  botName: string,
): string {
  if (Array.isArray(mem.sourceRefs)) {
    for (const rawRef of mem.sourceRefs) {
      if (!rawRef || typeof rawRef !== "object") continue;
      const ref = rawRef as Record<string, unknown>;
      const refKind = typeof ref.kind === "string" ? ref.kind : "";
      const refId = typeof ref.id === "string" ? ref.id.trim() : "";
      if (refKind === "session" && refId) {
        const matched = sessionsById.get(refId);
        return matched?.title
          ? `来自会话「${matched.title}」`
          : `来自会话 ${refId.slice(0, 14)}`;
      }
    }
  }
  const kind = mem.createdByKind ?? "";
  const id = mem.createdById ?? "";
  if (kind === "bot") {
    return id === mem.scopeId ? `由 ${botName} 沉淀` : `由 ${labelSubject(kind, id)} 沉淀`;
  }
  if (kind) return `来源：${labelSubject(kind, id || "unknown")}`;
  return "BOT 共享经验";
}

export function BotsFunctionsPage(props: {
  /** Keep-Alive gate: while the tab is hidden no hidden-sub-view request runs. */
  readonly isActive?: boolean;
  readonly onInspectProvenance?: (kind: string, id: string) => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const [subView, setSubView] = useState<SubView>("bots");
  const [bots, setBots] = useState<readonly BotDetailDto[]>([]);
  const [functions, setFunctions] = useState<readonly FunctionBriefDto[]>([]);
  const [sessions, setSessions] = useState<readonly SessionDto[]>([]);
  const [sessionsLoaded, setSessionsLoaded] = useState<boolean>(false);
  const [sessionsLoading, setSessionsLoading] = useState<boolean>(false);
  const [selectedBotId, setSelectedBotId] = useState<string>("");
  const [selectedFnId, setSelectedFnId] = useState<string>("");
  const [fnDetail, setFnDetail] = useState<FunctionDetailDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Catalog search/filter for compact bounded mount list
  const [fnQuery, setFnQuery] = useState<string>("");
  const [fnStatusFilter, setFnStatusFilter] = useState<"all" | "published" | "review" | "draft">("all");

  // Create BOT form
  const [creatingBot, setCreatingBot] = useState<boolean>(false);
  const [newBotName, setNewBotName] = useState<string>("");
  const [newBotWhen, setNewBotWhen] = useState<string>("");
  const [newBotExpected, setNewBotExpected] = useState<string>("");
  const [newBotAvoid, setNewBotAvoid] = useState<string>("");

  // Edit BOT version form
  const [whenDraft, setWhenDraft] = useState<string>("");
  const [expectedDraft, setExpectedDraft] = useState<string>("");
  const [avoidDraft, setAvoidDraft] = useState<string>("");
  const [confirmFreeze, setConfirmFreeze] = useState<boolean>(false);

  // Single-writer management form
  const [managingWriter, setManagingWriter] = useState<boolean>(false);
  const [writerTargetSession, setWriterTargetSession] = useState<string>("");
  const [writerReason, setWriterReason] = useState<string>("");
  const [writerBusy, setWriterBusy] = useState<boolean>(false);

  // Import / Export skill package
  const [importingFn, setImportingFn] = useState<boolean>(false);
  const [importRaw, setImportRaw] = useState<string>("");
  const [importPublish, setImportPublish] = useState<boolean>(false);
  const [exportedMd, setExportedMd] = useState<string | null>(null);

  // Boundary projection target BOT
  const [projectTargetBotId, setProjectTargetBotId] = useState<string>("");

  // Add case form
  const [addingCase, setAddingCase] = useState<boolean>(false);
  const [caseKind, setCaseKind] = useState<"golden" | "negative">("golden");
  const [caseTitle, setCaseTitle] = useState<string>("");
  const [caseExpected, setCaseExpected] = useState<string>("");
  const [caseAvoid, setCaseAvoid] = useState<string>("");

  // Dynamic delegation test
  const [delegationTask, setDelegationTask] = useState<string>("");
  const [delegationPlan, setDelegationPlan] = useState<DelegationPlanDto | null>(null);

  // Selected BOT's sessions & shared BOT-scope memories (race-protected)
  const [botSessions, setBotSessions] = useState<readonly SessionDto[]>([]);
  const [botMemories, setBotMemories] = useState<readonly MemoryEntryDto[]>([]);
  const [botExtrasLoading, setBotExtrasLoading] = useState<boolean>(false);
  const [botExtrasError, setBotExtrasError] = useState<{ readonly code: string; readonly message: string } | null>(null);

  const fnGuard = useRequestGuard();
  const botExtrasGuard = useRequestGuard();

  const loadAll = useCallback(async () => {
    setLoading(true);
    // `/sessions` is NOT part of the first paint: it is only needed by the
    // single-writer hand-over picker, so it loads on demand (see `loadSessions`).
    const [bRes, fRes] = await Promise.all([
      fetchSuperfish<readonly BotDetailDto[]>("/bots"),
      fetchSuperfish<readonly FunctionBriefDto[]>("/functions"),
    ]);
    if (!bRes.ok) {
      setError({ code: bRes.code, message: bRes.message });
      setLoading(false);
      return;
    }
    const partialErr = !fRes.ok ? fRes : null;
    setError(partialErr ? { code: partialErr.code, message: partialErr.message } : null);
    setBots(bRes.data);
    if (fRes.ok) setFunctions(fRes.data);
    setSelectedBotId((prev) =>
      prev && bRes.data.some((b) => b.botId === prev) ? prev : (bRes.data[0]?.botId ?? ""),
    );
    setProjectTargetBotId((prev) =>
      prev && bRes.data.some((b) => b.botId === prev) ? prev : (bRes.data[0]?.botId ?? ""),
    );
    if (fRes.ok) {
      setSelectedFnId((prev) =>
        prev && fRes.data.some((f) => f.functionId === prev)
          ? prev
          : (fRes.data.find((f) => f.stepCount > 0)?.functionId ?? fRes.data[0]?.functionId ?? ""),
      );
    }
    setLoading(false);
  }, []);

  /** Lazily fetch the whole host session list (write-weight picker options only). */
  const loadSessions = useCallback(async (): Promise<void> => {
    setSessionsLoading(true);
    const res = await fetchSuperfish<readonly SessionDto[]>("/sessions");
    setSessionsLoading(false);
    if (!res.ok) {
      setError({ code: res.code, message: `会话列表读取失败：${res.message}` });
      return;
    }
    setSessions(res.data);
    setSessionsLoaded(true);
  }, []);

  const loadFnDetail = useCallback(async (id: string) => {
    const req = fnGuard.next();
    if (!id) {
      setFnDetail(null);
      return;
    }
    const res = await fetchSuperfish<FunctionDetailDto>(`/functions/${encodeURIComponent(id)}`);
    if (!req.isCurrent()) return;
    if (!res.ok) {
      setError({ code: res.code, message: `加载职能详情失败：${res.message}` });
      return;
    }
    setFnDetail(res.data);
    setExportedMd(null);
    setAddingCase(false);
  }, [fnGuard]);

  const loadBotExtras = useCallback(async (botId: string) => {
    const req = botExtrasGuard.next();
    if (!botId) {
      setBotSessions([]);
      setBotMemories([]);
      setBotExtrasError(null);
      setBotExtrasLoading(false);
      return;
    }
    setBotExtrasLoading(true);
    setBotExtrasError(null);
    const [sessRes, memRes] = await Promise.all([
      fetchSuperfish<readonly SessionDto[]>(`/bots/${encodeURIComponent(botId)}/sessions`),
      fetchSuperfish<readonly MemoryEntryDto[]>(`/bots/${encodeURIComponent(botId)}/memories?limit=50`),
    ]);
    if (!req.isCurrent()) return;
    if (sessRes.ok) {
      setBotSessions(sessRes.data);
    } else {
      setBotSessions([]);
    }
    if (memRes.ok) {
      setBotMemories(memRes.data);
    } else {
      setBotMemories([]);
    }
    if (!sessRes.ok || !memRes.ok) {
      const errParts: string[] = [];
      if (!sessRes.ok) errParts.push(`会话列表：${sessRes.message}`);
      if (!memRes.ok) errParts.push(`共享经验：${memRes.message}`);
      setBotExtrasError({
        code: !sessRes.ok ? sessRes.code : (!memRes.ok ? memRes.code : "LOAD_FAILED"),
        message: `加载该 BOT 关联数据失败（${errParts.join("；")}）`,
      });
    }
    setBotExtrasLoading(false);
  }, [botExtrasGuard]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const selectedBot = useMemo(
    () => bots.find((b) => b.botId === selectedBotId) ?? null,
    [bots, selectedBotId],
  );

  const selectedFnBrief = useMemo(
    () => functions.find((f) => f.functionId === selectedFnId) ?? null,
    [functions, selectedFnId],
  );

  useEffect(() => {
    if (!selectedBot) return;
    setWhenDraft(selectedBot.currentVersion?.whenText ?? "");
    setExpectedDraft(selectedBot.currentVersion?.expectedText ?? "");
    setAvoidDraft(selectedBot.currentVersion?.avoidText ?? "");
    setConfirmFreeze(false);
    setManagingWriter(false);
    setWriterReason("");
  }, [selectedBot]);

  useEffect(() => {
    // Only the `functions` sub-view actually renders the detail panel: never
    // pre-fetch it while the human is browsing BOTs.
    if (subView !== "functions") return;
    if (selectedFnId) void loadFnDetail(selectedFnId);
    else setFnDetail(null);
  }, [subView, selectedFnId, loadFnDetail]);

  useEffect(() => {
    if (props.isActive === false) return;
    void loadBotExtras(selectedBotId);
  }, [props.isActive, selectedBotId, loadBotExtras]);

  const handleCreateBot = async (): Promise<void> => {
    setError(null);
    const res = await fetchSuperfish<BotDetailDto>("/bots", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: newBotName.trim(),
        whenText: newBotWhen.trim(),
        expectedText: newBotExpected.trim(),
        avoidText: newBotAvoid.trim(),
      }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setCreatingBot(false);
    setNewBotName("");
    setNewBotWhen("");
    setNewBotExpected("");
    setNewBotAvoid("");
    setNotice(`已创建 BOT「${res.data.name}」`);
    await loadAll();
    setSelectedBotId(res.data.botId);
    props.onOverviewChanged?.();
  };

  const handleSaveBotVersion = async (): Promise<void> => {
    if (!selectedBot) return;
    setError(null);
    const res = await fetchSuperfish<BotDetailDto>(
      `/bots/${encodeURIComponent(selectedBot.botId)}/version`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          whenText: whenDraft,
          expectedText: expectedDraft,
          avoidText: selectedBot.avoidFrozen ? undefined : avoidDraft,
        }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(`已保存「${res.data.name}」第 ${res.data.activeVersion} 版`);
    await loadAll();
  };

  const handleFreezeAvoid = async (): Promise<void> => {
    if (!selectedBot) return;
    setError(null);
    const res = await fetchSuperfish<BotDetailDto>(
      `/bots/${encodeURIComponent(selectedBot.botId)}/freeze-avoid`,
      jsonRequestInit({}),
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setConfirmFreeze(false);
    setNotice(`已永久冻结「${res.data.name}」的红线禁忌`);
    await loadAll();
  };

  const handleSetFlagship = async (): Promise<void> => {
    if (!selectedBot) return;
    setError(null);
    const res = await fetchSuperfish<BotDetailDto>(
      `/bots/${encodeURIComponent(selectedBot.botId)}/flagship`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    if (!res.ok) {
      setError({ code: res.code, message: `设置默认旗舰主脑失败：${res.message}` });
      return;
    }
    setNotice(`已将「${res.data.name}」设为默认旗舰主脑`);
    await loadAll();
    props.onOverviewChanged?.();
  };

  const handleWriterTransfer = async (): Promise<void> => {
    if (!selectedBot || !selectedBot.activeWriter || !writerTargetSession.trim()) return;
    setWriterBusy(true);
    setError(null);
    const res = await fetchSuperfish(
      `/bots/${encodeURIComponent(selectedBot.botId)}/writer/transfer`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fromSessionUid: selectedBot.activeWriter.sessionUid,
          toSessionUid: writerTargetSession.trim(),
          reason: writerReason.trim() || "owner_panel_transfer",
          actor: "owner",
        }),
      },
    );
    setWriterBusy(false);
    if (!res.ok) {
      setError({ code: res.code, message: `移交单写者写权失败：${res.message}` });
      return;
    }
    setManagingWriter(false);
    setWriterReason("");
    setNotice(`已将「${selectedBot.name}」的单写者写权移交至指定会话。`);
    await loadAll();
  };

  const handleWriterTakeover = async (mode: "takeover" | "release"): Promise<void> => {
    if (!selectedBot) return;
    const targetUid =
      mode === "release"
        ? `panel-released-${Date.now()}`
        : writerTargetSession.trim();
    if (!targetUid) return;
    setWriterBusy(true);
    setError(null);
    const res = await fetchSuperfish(
      `/bots/${encodeURIComponent(selectedBot.botId)}/writer/takeover`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          toSessionUid: targetUid,
          reason:
            writerReason.trim()
            || (mode === "release" ? "所有者在控制台强制释放原会话写权" : "owner_panel_takeover"),
          actor: "owner",
          force: true,
        }),
      },
    );
    setWriterBusy(false);
    if (!res.ok) {
      setError({ code: res.code, message: `接管/释放单写者写权失败：${res.message}` });
      return;
    }
    setManagingWriter(false);
    setWriterReason("");
    setNotice(
      mode === "release"
        ? `已强制解除原会话对「${selectedBot.name}」的写权独占并记入审计。`
        : `已将「${selectedBot.name}」的单写者写权强制接管至目标会话并记入审计。`,
    );
    await loadAll();
  };

  const handleToggleMount = async (fnId: string, mounted: boolean): Promise<void> => {
    if (!selectedBot) return;
    setError(null);
    const res = await fetchSuperfish(
      `/bots/${encodeURIComponent(selectedBot.botId)}/functions/${encodeURIComponent(fnId)}/mount`,
      {
        method: mounted ? "DELETE" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ note: "panel_toggle" }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: `${mounted ? "卸载" : "挂载"}职能失败：${res.message}` });
      return;
    }
    if (mounted) {
      setNotice("已卸载该职能，并同步更新 DSH 技能目录");
    }
    // Parallel refresh instead of a two-step waterfall.
    const refreshes: Array<Promise<unknown>> = [loadAll()];
    if (selectedFnId === fnId) refreshes.push(loadFnDetail(fnId));
    await Promise.all(refreshes);
  };

  const handleProjectBoundaryToBot = async (boundaryText: string): Promise<void> => {
    const targetBot = bots.find((b) => b.botId === projectTargetBotId);
    if (!targetBot) return;
    if (targetBot.avoidFrozen) {
      setError({ code: "BOT_AVOID_FROZEN", message: `「${targetBot.name}」的红线已永久冻结，无法追加新条目` });
      return;
    }
    const existing = targetBot.currentVersion?.avoidText ?? "";
    const line = `绝不越界承接：${boundaryText}`;
    if (existing.includes(boundaryText)) {
      setNotice(`「${targetBot.name}」的红线中已包含该边界条款`);
      return;
    }
    const nextAvoid = existing ? `${existing}\n${line}` : line;
    setError(null);
    const res = await fetchSuperfish<BotDetailDto>(
      `/bots/${encodeURIComponent(targetBot.botId)}/version`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ avoidText: nextAvoid }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(`已将边界条款「${boundaryText}」写入「${targetBot.name}」的红线禁忌`);
    await loadAll();
  };

  const handleImportPackage = async (): Promise<void> => {
    setError(null);
    const res = await fetchSuperfish<FunctionDetailDto>("/functions/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ raw: importRaw, publish: importPublish }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setImportingFn(false);
    setImportRaw("");
    setNotice(`已导入技能包「${res.data.name}」（v${res.data.revision}）`);
    setSelectedFnId(res.data.functionId);
    await Promise.all([loadAll(), loadFnDetail(res.data.functionId)]);
    props.onOverviewChanged?.();
  };

  const handleExportPackage = async (): Promise<void> => {
    if (!fnDetail) return;
    setError(null);
    const res = await fetchSuperfish<{ readonly markdown: string }>(
      `/functions/${encodeURIComponent(fnDetail.functionId)}/export`,
    );
    if (!res.ok) {
      setError({ code: res.code, message: `导出技能包失败：${res.message}` });
      return;
    }
    setExportedMd(res.data.markdown);
  };

  const handleFnStatus = async (status: "draft" | "review" | "published"): Promise<void> => {
    if (!fnDetail) return;
    setError(null);
    const res = await fetchSuperfish<FunctionDetailDto>(
      `/functions/${encodeURIComponent(fnDetail.functionId)}/status`,
      jsonRequestInit({ status, reason: "owner_console_transition" }, "PATCH"),
    );
    if (!res.ok) {
      setError({ code: res.code, message: `变更职能状态失败：${res.message}` });
      return;
    }
    setNotice(`职能「${res.data.name}」状态已更新为 ${FUNCTION_STATUS_META[status]?.label ?? status}`);
    await Promise.all([loadAll(), loadFnDetail(fnDetail.functionId)]);
  };

  const handleAddCase = async (): Promise<void> => {
    if (!fnDetail || !caseTitle.trim()) return;
    setError(null);
    const res = await fetchSuperfish(
      `/functions/${encodeURIComponent(fnDetail.functionId)}/cases`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: caseKind,
          sourceKind: "manual",
          title: caseTitle.trim(),
          expectedBehavior: caseExpected.trim(),
          avoidBehavior: caseAvoid.trim(),
        }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: `添加校准用例失败：${res.message}` });
      return;
    }
    setAddingCase(false);
    setCaseTitle("");
    setCaseExpected("");
    setCaseAvoid("");
    setNotice("已保存实战校准用例");
    await Promise.all([loadAll(), loadFnDetail(fnDetail.functionId)]);
  };

  const handlePlanDelegation = async (): Promise<void> => {
    if (!delegationTask.trim()) return;
    setError(null);
    const res = await fetchSuperfish<DelegationPlanDto>("/delegation/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskSummary: delegationTask.trim() }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: `派工匹配试算失败：${res.message}` });
      return;
    }
    setDelegationPlan(res.data);
  };

  const fnGroups = useMemo(() => {
    const published = functions.filter((f) => f.status === "published");
    const review = functions.filter((f) => f.status === "review");
    const other = functions.filter((f) => f.status !== "published" && f.status !== "review");
    return { published, review, other };
  }, [functions]);

  const mountedSet = useMemo(
    () => new Set((selectedBot?.mountedFunctions ?? []).map((f) => f.functionId)),
    [selectedBot],
  );

  const filteredCatalog = useMemo(() => {
    const q = fnQuery.trim().toLowerCase();
    return functions.filter((f) => {
      if (fnStatusFilter === "published" && f.status !== "published") return false;
      if (fnStatusFilter === "review" && f.status !== "review") return false;
      if (fnStatusFilter === "draft" && (f.status === "published" || f.status === "review")) return false;
      if (!q) return true;
      return f.name.toLowerCase().includes(q) || f.summary.toLowerCase().includes(q);
    });
  }, [functions, fnQuery, fnStatusFilter]);

  const botOptions: SfSelectOption[] = useMemo(
    () => bots.map((b) => ({ value: b.botId, label: b.isFlagship ? `${b.name}（默认主脑）` : b.name })),
    [bots],
  );

  const sessionOptions: SfSelectOption[] = useMemo(() => {
    const activeUid = selectedBot?.activeWriter?.sessionUid;
    return sessions
      .filter((s) => s.sessionUid !== activeUid)
      .map((s) => ({
        value: s.sessionUid,
        label: s.title ? `${s.title}（${s.botName}）` : `${s.botName} · ${s.sessionId.slice(0, 12)}`,
        hint: s.projectKey ? `项目：${s.projectKey}` : undefined,
      }));
  }, [selectedBot?.activeWriter?.sessionUid, sessions]);

  const activeWriterSession = useMemo(() => {
    const writer = selectedBot?.activeWriter;
    if (!writer) return null;
    return sessions.find((s) => s.sessionUid === writer.sessionUid || s.sessionId === writer.hostSessionId) ?? null;
  }, [selectedBot?.activeWriter, sessions]);

  // Once the lazily-loaded session list lands, default the picker to the first
  // eligible target so the human never faces an empty selector.
  useEffect(() => {
    if (!managingWriter || writerTargetSession) return;
    const first = sessionOptions[0]?.value;
    if (first) setWriterTargetSession(first);
  }, [managingWriter, sessionOptions, writerTargetSession]);

  const sessionsLookupMap = useMemo(() => {
    const map = new Map<string, SessionDto>();
    for (const s of sessions) {
      map.set(s.sessionUid, s);
      map.set(s.sessionId, s);
    }
    for (const s of botSessions) {
      map.set(s.sessionUid, s);
      map.set(s.sessionId, s);
    }
    return map;
  }, [sessions, botSessions]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void loadAll()} />}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      {/* Top sub-view switcher */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div className="sf-tabs" role="tablist" aria-label="BOT 与职能子视图">
          <button type="button" role="tab" className="sf-tab" aria-selected={subView === "bots"} onClick={() => setSubView("bots")}>
            BOT 编队 ({bots.length})
          </button>
          <button type="button" role="tab" className="sf-tab" aria-selected={subView === "functions"} onClick={() => setSubView("functions")}>
            职能模块 ({functions.length})
          </button>
          <button type="button" role="tab" className="sf-tab" aria-selected={subView === "delegation"} onClick={() => setSubView("delegation")}>
            派工匹配测试
          </button>
        </div>

        <div style={{ display: "flex", gap: 8 }}>
          {subView === "bots" && (
            <button type="button" className="sf-btn sf-btn-primary" onClick={() => setCreatingBot((v) => !v)}>
              {creatingBot ? "取消新建" : "+ 新建 BOT"}
            </button>
          )}
          {subView === "functions" && (
            <button type="button" className="sf-btn sf-btn-primary" onClick={() => setImportingFn((v) => !v)}>
              {importingFn ? "取消导入" : "导入技能包"}
            </button>
          )}
        </div>
      </div>

      {/* ── SubView 1: BOTs & One-Screen Bounded Function Assembly ─────────── */}
      {subView === "bots" && (
        <>
          {creatingBot && (
            <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <strong>创建新 BOT 成员</strong>
              <div className="sf-grid-2">
                <input className="sf-input" placeholder="BOT 名称（如 研发线负责人 / 审阅官）" value={newBotName} onChange={(e) => setNewBotName(e.target.value)} />
                <input className="sf-input" placeholder="适用场景：什么时候由它出面" value={newBotWhen} onChange={(e) => setNewBotWhen(e.target.value)} />
                <input className="sf-input" placeholder="期望表现：希望它怎么工作与交付" value={newBotExpected} onChange={(e) => setNewBotExpected(e.target.value)} />
                <input className="sf-input" placeholder="红线禁忌：绝对不能越界的底线" value={newBotAvoid} onChange={(e) => setNewBotAvoid(e.target.value)} />
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="button" className="sf-btn sf-btn-primary" disabled={!newBotName.trim()} onClick={() => void handleCreateBot()}>
                  确认创建
                </button>
              </div>
            </div>
          )}

          <div className="sf-split">
            <aside
              className="sf-card sf-pane-scroll"
              style={{ padding: 10, display: "flex", flexDirection: "column", gap: 4, maxHeight: "calc(100vh - 150px)" }}
            >
              {loading ? (
                <div style={{ padding: 12, color: "var(--sf-ink-3)" }}>加载 BOT 编队…</div>
              ) : (
                bots.map((b) => (
                  <button
                    key={b.botId}
                    type="button"
                    className="sf-list-item"
                    data-active={b.botId === selectedBotId}
                    onClick={() => setSelectedBotId(b.botId)}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <strong style={{ fontSize: 13.5 }}>{b.name}</strong>
                      <div style={{ display: "flex", gap: 4 }}>
                        {b.isFlagship && <Badge tone="accent">默认主脑</Badge>}
                        {b.avoidFrozen && <Badge tone="warn">红线冻结</Badge>}
                      </div>
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)", display: "flex", justifyContent: "space-between" }}>
                      <span>已装配 {b.mountedFunctions.length} 项职能</span>
                      <span>{b.activeWriter ? "独占写入中" : `第 ${b.activeVersion} 版`}</span>
                    </div>
                  </button>
                ))
              )}
            </aside>

            {selectedBot && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <h3 style={{ margin: 0, fontSize: 17 }}>{selectedBot.name}</h3>
                      <Badge tone="neutral">第 {selectedBot.activeVersion} 版</Badge>
                      {selectedBot.isFlagship && <Badge tone="accent">默认旗舰主脑</Badge>}
                      {selectedBot.avoidFrozen && <Badge tone="warn">红线已永久冻结</Badge>}
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      {!selectedBot.isFlagship && (
                        <button type="button" className="sf-btn" onClick={() => void handleSetFlagship()}>
                          设为默认主脑
                        </button>
                      )}
                      <button type="button" className="sf-btn sf-btn-primary" onClick={() => void handleSaveBotVersion()}>
                        保存新版本
                      </button>
                    </div>
                  </div>

                  {/* Single-Writer Lock Status & Transfer / Force Takeover Management */}
                  <div
                    style={{
                      padding: "9px 11px",
                      borderRadius: 8,
                      background: selectedBot.activeWriter ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
                      border: `1px solid ${selectedBot.activeWriter ? "var(--sf-accent-border)" : "var(--sf-border)"}`,
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                      fontSize: 12.5,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <StatusDot tone={selectedBot.activeWriter ? "accent" : "neutral"} />
                        {selectedBot.activeWriter ? (
                          <span>
                            单写者持锁会话：
                            <strong>
                              {activeWriterSession?.title
                                || selectedBot.activeWriter.hostSessionId?.slice(0, 14)
                                || selectedBot.activeWriter.sessionUid.slice(0, 14)}
                            </strong>
                            <span style={{ color: "var(--sf-ink-3)", marginLeft: 6 }}>
                              （获锁于 {formatIso(selectedBot.activeWriter.acquiredAt, "short")}
                              {selectedBot.activeWriter.expiresAt
                                ? ` · 租约至 ${formatIso(selectedBot.activeWriter.expiresAt, "time").slice(0, 5)}`
                                : ""}）
                            </span>
                          </span>
                        ) : (
                          <span style={{ color: "var(--sf-ink-2)" }}>
                            当前无会话持锁（单写者仅保护人格/红线/职能等整包配置；记忆采用追加式写入，多会话无需抢锁）。
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="sf-btn"
                        style={{ padding: "3px 9px", fontSize: 12 }}
                        onClick={() => {
                          const next = !managingWriter;
                          setManagingWriter(next);
                          if (!next) return;
                          // Session options are only needed here — fetch on demand.
                          if (!sessionsLoaded) void loadSessions();
                          if (!writerTargetSession && sessionOptions[0]) {
                            setWriterTargetSession(sessionOptions[0].value);
                          }
                        }}
                      >
                        {managingWriter ? "收起写权管理" : selectedBot.activeWriter ? "管理写权（释放 / 移交 / 接管）" : "指定写权会话"}
                      </button>
                    </div>

                    {managingWriter && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 6, borderTop: "1px solid var(--sf-border)" }}>
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                          {sessionOptions.length > 0 ? (
                            <SfSelect
                              ariaLabel="目标接管会话"
                              value={writerTargetSession}
                              options={sessionOptions}
                              onChange={setWriterTargetSession}
                              placeholder="选择目标会话…"
                              style={{ flex: 1, minWidth: 200 }}
                            />
                          ) : (
                            <input
                              className="sf-input"
                              style={{ flex: 1, minWidth: 200 }}
                              placeholder={sessionsLoading ? "正在读取宿主会话列表…" : "输入目标会话标识（sessionUid）"}
                              value={writerTargetSession}
                              onChange={(e) => setWriterTargetSession(e.target.value)}
                            />
                          )}
                          <input
                            className="sf-input"
                            style={{ flex: 1, minWidth: 160 }}
                            placeholder="变更原因（留档审计）"
                            value={writerReason}
                            onChange={(e) => setWriterReason(e.target.value)}
                          />
                        </div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                          {selectedBot.activeWriter && (
                            <>
                              <button
                                type="button"
                                className="sf-btn"
                                disabled={writerBusy}
                                onClick={() => void handleWriterTakeover("release")}
                              >
                                {writerBusy ? "处理中…" : "强制释放当前持锁"}
                              </button>
                              <button
                                type="button"
                                className="sf-btn sf-btn-primary"
                                disabled={writerBusy || !writerTargetSession.trim()}
                                onClick={() => void handleWriterTransfer()}
                              >
                                {writerBusy ? "处理中…" : "平滑移交写权"}
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="sf-btn sf-btn-danger"
                            disabled={writerBusy || !writerTargetSession.trim()}
                            onClick={() => void handleWriterTakeover("takeover")}
                          >
                            {writerBusy ? "处理中…" : "强制接管写权"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="sf-grid-3" style={{ gap: 10 }}>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <span style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)" }}>适用场景（何时出面）</span>
                      <textarea className="sf-textarea" rows={3} value={whenDraft} onChange={(e) => setWhenDraft(e.target.value)} />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <span style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)" }}>期望产出与风格</span>
                      <textarea className="sf-textarea" rows={3} value={expectedDraft} onChange={(e) => setExpectedDraft(e.target.value)} />
                    </label>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                        <span style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                          红线禁忌{selectedBot.avoidFrozen ? "（已锁定）" : ""}
                        </span>
                        {!selectedBot.avoidFrozen && (
                          <InlineConfirmButton
                            label="永久冻结"
                            confirmLabel="确认永久冻结"
                            confirming={confirmFreeze}
                            onConfirmingChange={setConfirmFreeze}
                            onConfirm={handleFreezeAvoid}
                            buttonStyle={{ padding: "2px 7px", fontSize: 11.5 }}
                          />
                        )}
                      </div>
                      <textarea
                        className="sf-textarea"
                        rows={3}
                        disabled={selectedBot.avoidFrozen}
                        value={avoidDraft}
                        onChange={(e) => setAvoidDraft(e.target.value)}
                      />
                    </div>
                  </div>
                </section>

                {/* Bounded One-Screen Function Mounting Matrix */}
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <div>
                      <strong style={{ fontSize: 14 }}>装配职能（已挂载 {selectedBot.mountedFunctions.length} / {functions.length}）</strong>
                      <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                        挂载或卸载变更会实时同步至 DSH 技能目录
                      </div>
                    </div>
                  </div>

                  {/* Pinned Mounted Chips */}
                  {selectedBot.mountedFunctions.length > 0 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", padding: "8px 10px", borderRadius: 8, background: "var(--sf-accent-soft)", border: "1px solid var(--sf-accent-border)" }}>
                      {selectedBot.mountedFunctions.map((f) => (
                        <span
                          key={f.functionId}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            padding: "3px 8px",
                            borderRadius: 6,
                            background: "var(--sf-surface)",
                            border: "1px solid var(--sf-accent-border)",
                            fontSize: 12.5,
                          }}
                        >
                          <strong>{f.name}</strong>
                          <button
                            type="button"
                            className="sf-btn"
                            style={{ padding: "1px 6px", fontSize: 11.5 }}
                            onClick={() => void handleToggleMount(f.functionId, true)}
                          >
                            卸载
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Search + Filter Controls */}
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <input
                      className="sf-input"
                      style={{ flex: 1 }}
                      placeholder="按名称或职责筛选职能…"
                      value={fnQuery}
                      onChange={(e) => setFnQuery(e.target.value)}
                    />
                    <SfSelect
                      ariaLabel="按状态筛选职能"
                      value={fnStatusFilter}
                      options={FN_FILTER_OPTIONS}
                      onChange={setFnStatusFilter}
                      style={{ minWidth: 148 }}
                    />
                  </div>

                  {/* Strictly Viewport-Bounded Scrollable Catalog */}
                  <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 290 }}>
                    {filteredCatalog.map((f) => {
                      const mounted = mountedSet.has(f.functionId);
                      const meta = FUNCTION_STATUS_META[f.status] ?? { label: f.status, tone: "neutral" as const };
                      return (
                        <div
                          key={f.functionId}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: 10,
                            padding: "8px 11px",
                            borderRadius: 8,
                            background: mounted ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
                            border: `1px solid ${mounted ? "var(--sf-accent-border)" : "var(--sf-border)"}`,
                          }}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <strong style={{ fontSize: 13 }}>{f.name}</strong>
                              <Badge tone={meta.tone}>{meta.label}</Badge>
                              <Badge tone="neutral">{f.level}</Badge>
                              {f.unmountCount > 0 && (
                                <span style={{ fontSize: 11.5, color: "var(--sf-warn)" }}>曾被卸载 {f.unmountCount} 次</span>
                              )}
                            </div>
                            <div style={{ fontSize: 12, color: "var(--sf-ink-2)", marginTop: 2 }}>{f.summary}</div>
                          </div>
                          <button
                            type="button"
                            className={`sf-btn ${mounted ? "" : "sf-btn-primary"}`}
                            onClick={() => void handleToggleMount(f.functionId, mounted)}
                          >
                            {mounted ? "卸载" : "挂载"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>

                {botExtrasError && (
                  <ErrorBanner
                    code={botExtrasError.code}
                    message={botExtrasError.message}
                    onRetry={() => void loadBotExtras(selectedBot.botId)}
                  />
                )}

                {/* Selected BOT's Multi-Session Overview */}
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <div>
                      <strong style={{ fontSize: 14 }}>该 BOT 名下的会话 ({botSessions.length})</strong>
                      <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                        同一 BOT 在不同会话中各自保持独立对话上下文，但共享人格、能力与下方 BOT 级经验
                      </div>
                    </div>
                    <button
                      type="button"
                      className="sf-btn"
                      style={{ padding: "3px 9px", fontSize: 12 }}
                      disabled={botExtrasLoading}
                      onClick={() => void loadBotExtras(selectedBot.botId)}
                    >
                      {botExtrasLoading ? "刷新中…" : "刷新"}
                    </button>
                  </div>

                  {botExtrasLoading && botSessions.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)", padding: "6px 2px" }}>正在加载会话列表…</div>
                  ) : botSessions.length === 0 ? (
                    <div
                      style={{
                        padding: "12px 14px",
                        borderRadius: 8,
                        background: "var(--sf-surface-subtle)",
                        border: "1px dashed var(--sf-border)",
                        fontSize: 12.5,
                        color: "var(--sf-ink-3)",
                      }}
                    >
                      该 BOT 暂无登记在册的会话。在 DSH 打开会话并绑定到「{selectedBot.name}」后，将自动出现在这里。
                    </div>
                  ) : (
                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 220 }}>
                      {botSessions.map((sess) => {
                        const statusMeta = SESSION_STATUS_META[sess.status] ?? { label: sess.status, tone: "neutral" as const };
                        return (
                          <div
                            key={sess.sessionUid}
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: 10,
                              padding: "8px 11px",
                              borderRadius: 8,
                              background: "var(--sf-surface-subtle)",
                              border: "1px solid var(--sf-border)",
                            }}
                          >
                            <div style={{ minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: 3 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <StatusDot tone={statusMeta.tone} />
                                <strong style={{ fontSize: 13 }}>
                                  {sess.title?.trim() || `会话 ${sess.sessionId.slice(0, 12)}`}
                                </strong>
                                <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                                <Badge tone={sess.projectKey ? "accent" : "neutral"}>
                                  {sess.projectKey ? `项目 · ${sess.projectKey}` : "未归属项目"}
                                </Badge>
                              </div>
                              <div
                                style={{
                                  fontSize: 11.5,
                                  color: "var(--sf-ink-3)",
                                  whiteSpace: "nowrap",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                }}
                                title={sess.cwd ?? undefined}
                              >
                                {sess.cwd ? `目录：${sess.cwd}` : "目录：未记录"}
                              </div>
                            </div>
                            <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)", whiteSpace: "nowrap", flexShrink: 0 }}>
                              活跃：{formatIso(sess.lastSeenAt ?? sess.openedAt, "short")}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Selected BOT's Shared Memories */}
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <div>
                      <strong style={{ fontSize: 14 }}>该 BOT 共享经验 ({botMemories.length})</strong>
                      <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                        同一 BOT 的多会话自动共享此处经验，追加式写入无需抢锁
                      </div>
                    </div>
                  </div>

                  {botExtrasLoading && botMemories.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)", padding: "6px 2px" }}>正在加载共享经验…</div>
                  ) : botMemories.length === 0 ? (
                    <div
                      style={{
                        padding: "12px 14px",
                        borderRadius: 8,
                        background: "var(--sf-surface-subtle)",
                        border: "1px dashed var(--sf-border)",
                        fontSize: 12.5,
                        color: "var(--sf-ink-3)",
                      }}
                    >
                      该 BOT 暂未沉淀共享经验。任一属于「{selectedBot.name}」的会话默认写入记忆后，会自动汇总于此并对其他会话可见。
                    </div>
                  ) : (
                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 280 }}>
                      {botMemories.map((mem) => {
                        const kindLabel = MEMORY_KIND_ZH[mem.kind] ?? mem.kind;
                        const excerpt = mem.body.replace(/\s+/g, " ").trim();
                        const originLabel = resolveMemoryOriginLabel(mem, sessionsLookupMap, selectedBot.name);
                        return (
                          <div
                            key={mem.entryId}
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: 4,
                              padding: "9px 11px",
                              borderRadius: 8,
                              background: "var(--sf-surface-subtle)",
                              border: "1px solid var(--sf-border)",
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <Badge tone="accent">{kindLabel}</Badge>
                                <strong style={{ fontSize: 13 }}>{mem.title}</strong>
                                {!mem.aiVisible && <Badge tone="warn">仅人类可见</Badge>}
                              </div>
                              <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>
                                更新：{formatIso(mem.updatedAt, "short")}
                              </span>
                            </div>
                            <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", lineHeight: 1.5 }}>
                              {excerpt.length > 180 ? `${excerpt.slice(0, 180)}…` : excerpt}
                            </div>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                              <span>{originLabel}</span>
                              <span>召回 {mem.accessCount} 次</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        </>
      )}

      {/* ── SubView 2: Functions Catalog, Maturity & Boundary Guardrails ───── */}
      {subView === "functions" && (
        <>
          {importingFn && (
            <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <strong>导入标准技能包（支持 SuperFish 职能包或标准 DSH SKILL.md 文档）</strong>
              <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                把外部写好的技能说明或团队方法论直接粘贴到这里，系统会自动解析步骤、适用范围与边界护栏。
              </div>
              <textarea
                className="sf-textarea"
                rows={7}
                placeholder={"---\nname: super-agent-pm\ndescription: 超级项目经理方法论\n---\n\n# 核心工作流程\n..."}
                value={importRaw}
                onChange={(e) => setImportRaw(e.target.value)}
              />
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                  <input type="checkbox" checked={importPublish} onChange={(e) => setImportPublish(e.target.checked)} />
                  导入后立即上线并开放给 BOT 挂载
                </label>
                <button type="button" className="sf-btn sf-btn-primary" disabled={!importRaw.trim()} onClick={() => void handleImportPackage()}>
                  执行导入
                </button>
              </div>
            </div>
          )}

          <div className="sf-split">
            <aside
              className="sf-card sf-pane-scroll"
              style={{ padding: 10, display: "flex", flexDirection: "column", gap: 10, maxHeight: "calc(100vh - 150px)" }}
            >
              {[
                { label: `已上线 (${fnGroups.published.length})`, items: fnGroups.published },
                { label: `审阅中 (${fnGroups.review.length})`, items: fnGroups.review },
                { label: `草稿与熔断 (${fnGroups.other.length})`, items: fnGroups.other },
              ].map((g) => (
                <div key={g.label} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 650, color: "var(--sf-ink-3)", padding: "2px 6px" }}>
                    {g.label}
                  </div>
                  {g.items.map((f) => (
                    <button
                      key={f.functionId}
                      type="button"
                      className="sf-list-item"
                      data-active={f.functionId === selectedFnId}
                      onClick={() => setSelectedFnId(f.functionId)}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                        <strong style={{ fontSize: 13 }}>{f.name}</strong>
                        <Badge tone="neutral">{f.level}</Badge>
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)", display: "flex", justifyContent: "space-between" }}>
                        <span>{f.mountedBotCount > 0 ? `已挂 ${f.mountedBotCount} 只 BOT` : "暂未挂载"}</span>
                        <span>{f.stepCount > 0 ? `${f.stepCount} 步流程` : `v${f.revision}`}</span>
                      </div>
                    </button>
                  ))}
                </div>
              ))}
            </aside>

            {fnDetail && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <h3 style={{ margin: 0, fontSize: 17 }}>{fnDetail.name}</h3>
                        <Badge tone={FUNCTION_STATUS_META[fnDetail.status]?.tone ?? "neutral"}>
                          {FUNCTION_STATUS_META[fnDetail.status]?.label ?? fnDetail.status}
                        </Badge>
                        <Badge tone="neutral">成熟度 {fnDetail.level} · v{fnDetail.revision}</Badge>
                        <Badge tone="accent">验收标准与等级仅所有者可定</Badge>
                      </div>
                      {selectedFnBrief && (
                        <div className="sf-num" style={{ display: "flex", gap: 12, fontSize: 12, color: "var(--sf-ink-3)", flexWrap: "wrap" }}>
                          <span>曾挂 {selectedFnBrief.totalMountedEver} 只 BOT（当前 {selectedFnBrief.mountedBotCount}）</span>
                          <span>实战记录 {selectedFnBrief.executionCount} 次</span>
                          {selectedFnBrief.executionCount > 0 && (
                            <span style={{ color: "var(--sf-ok)" }}>
                              成功率 {Math.round((selectedFnBrief.successCount / selectedFnBrief.executionCount) * 100)}%
                            </span>
                          )}
                          <span style={{ color: selectedFnBrief.unmountCount > 0 ? "var(--sf-warn)" : "var(--sf-ink-3)" }}>
                            主动卸载 {selectedFnBrief.unmountCount} 次
                          </span>
                        </div>
                      )}
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {fnDetail.status !== "published" && (
                        <button type="button" className="sf-btn sf-btn-primary" onClick={() => void handleFnStatus("published")}>
                          {fnDetail.status === "blocked" ? "解除熔断并上线" : "发布上线"}
                        </button>
                      )}
                      {fnDetail.status === "published" && (
                        <button type="button" className="sf-btn" onClick={() => void handleFnStatus("review")}>
                          退回审阅
                        </button>
                      )}
                      <button type="button" className="sf-btn" onClick={() => void handleExportPackage()}>
                        导出技能包
                      </button>
                    </div>
                  </div>

                  <p style={{ margin: 0, fontSize: 13.5, color: "var(--sf-ink-2)" }}>{fnDetail.summary}</p>

                  {fnDetail.blockedReason && (
                    <div
                      role="alert"
                      style={{
                        padding: "9px 12px",
                        borderRadius: 8,
                        background: "var(--sf-danger-soft)",
                        border: "1px solid var(--sf-danger-border)",
                        color: "var(--sf-danger)",
                        fontSize: 12.5,
                      }}
                    >
                      连续失败自动熔断：{fnDetail.blockedReason}
                    </div>
                  )}

                  {fnDetail.covers.length > 0 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                      <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>适用范围：</span>
                      {fnDetail.covers.map((c) => <Badge key={c} tone="ok">{c}</Badge>)}
                    </div>
                  )}

                  {fnDetail.doesNotCover.length > 0 && (
                    <div
                      style={{
                        padding: "9px 11px",
                        borderRadius: 8,
                        background: "var(--sf-surface-subtle)",
                        border: "1px solid var(--sf-border)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 7,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <strong style={{ fontSize: 12.5 }}>明确不管范围（边界护栏）</strong>
                        {bots.length > 0 && (
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>投影目标 BOT：</span>
                            <SfSelect
                              ariaLabel="边界投影目标 BOT"
                              value={projectTargetBotId}
                              options={botOptions}
                              onChange={setProjectTargetBotId}
                              style={{ minWidth: 145 }}
                            />
                          </div>
                        )}
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                        {fnDetail.doesNotCover.map((c) => (
                          <div key={c} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                            <span style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>• 不管：{c}</span>
                            <button
                              type="button"
                              className="sf-btn"
                              style={{ padding: "2px 8px", fontSize: 11.5 }}
                              onClick={() => void handleProjectBoundaryToBot(c)}
                            >
                              转为该 BOT 硬拒绝红线
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {exportedMd && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <strong style={{ fontSize: 12.5 }}>导出的标准技能包（Markdown 格式，可直接跨设备分享或复用）</strong>
                        <CopyButton
                          text={exportedMd}
                          label="复制 Markdown"
                          style={{ fontSize: 11.5, padding: "2px 8px" }}
                          onFallback={() => setNotice("请手动选中下方 Markdown 内容复制。")}
                        />
                      </div>
                      <pre className="sf-pre sf-mono" style={{ maxHeight: 220 }}>{exportedMd}</pre>
                    </div>
                  )}
                </section>

                {/* Structured Executable Steps */}
                <FunctionDraftEditor
                  fnDetail={fnDetail}
                  allFunctions={functions}
                  onError={setError}
                  onNotice={setNotice}
                  onInspectProvenance={props.onInspectProvenance}
                  onReload={async (focusFnId) => {
                    const targetId = focusFnId || fnDetail.functionId;
                    setSelectedFnId(targetId);
                    await Promise.all([loadAll(), loadFnDetail(targetId)]);
                    props.onOverviewChanged?.();
                  }}
                />

                {fnDetail.steps.length > 0 && (
                  <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>标准执行步骤与验收口径 ({fnDetail.steps.length})</strong>
                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 7, maxHeight: 260 }}>
                      {fnDetail.steps.map((st) => (
                        <div
                          key={st.stepId}
                          style={{
                            padding: "9px 11px",
                            borderRadius: 8,
                            background: "var(--sf-surface-subtle)",
                            border: "1px solid var(--sf-border)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <Badge tone="accent">第 {st.ordinal} 步</Badge>
                            <strong style={{ fontSize: 13 }}>{st.title}</strong>
                          </div>
                          <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>{st.instruction}</div>
                          <div style={{ fontSize: 12, color: "var(--sf-ok)" }}>验收口径：{st.acceptance}</div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {/* Evaluation & Calibration Cases */}
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong style={{ fontSize: 14 }}>实战校准用例 ({fnDetail.cases.length})</strong>
                    <button type="button" className="sf-btn" onClick={() => setAddingCase((v) => !v)}>
                      {addingCase ? "取消" : "+ 添加用例"}
                    </button>
                  </div>
                  {addingCase && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 7, padding: 10, borderRadius: 8, background: "var(--sf-bg)" }}>
                      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <SfSelect
                          ariaLabel="用例类型"
                          value={caseKind}
                          options={CASE_KIND_OPTIONS}
                          onChange={setCaseKind}
                          style={{ minWidth: 195 }}
                        />
                        <input className="sf-input" style={{ flex: 1 }} placeholder="用例标题" value={caseTitle} onChange={(e) => setCaseTitle(e.target.value)} />
                      </div>
                      <input className="sf-input" placeholder="期望表现" value={caseExpected} onChange={(e) => setCaseExpected(e.target.value)} />
                      <input className="sf-input" placeholder="避免做法（可选）" value={caseAvoid} onChange={(e) => setCaseAvoid(e.target.value)} />
                      <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <button type="button" className="sf-btn sf-btn-primary" disabled={!caseTitle.trim()} onClick={() => void handleAddCase()}>
                          保存用例
                        </button>
                      </div>
                    </div>
                  )}
                  {fnDetail.cases.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                      尚无历史用例（全新领域将触发诚实冷启动提示；您在进化页的改后采纳、拒绝与对话标注都会自动沉淀对照用例）。
                    </div>
                  ) : (
                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 240 }}>
                      {fnDetail.cases.map((c) => (
                        <div key={c.caseId} style={{ padding: "8px 11px", borderRadius: 8, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <Badge tone={c.kind === "negative" ? "danger" : "ok"}>{CASE_KIND_ZH[c.kind] ?? c.kind}</Badge>
                            <strong style={{ fontSize: 13 }}>{c.title}</strong>
                            <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>来源：{CASE_SOURCE_ZH[c.sourceKind] ?? c.sourceKind}</span>
                          </div>
                          {c.expectedBehavior && <div style={{ fontSize: 12.5, marginTop: 3 }}>期望：{c.expectedBehavior}</div>}
                          {c.avoidBehavior && <div style={{ fontSize: 12.5, color: "var(--sf-danger)", marginTop: 2 }}>避免：{c.avoidBehavior}</div>}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        </>
      )}

      {/* ── SubView 3: Dynamic Task-to-BOT Matching Tester ─────────────────── */}
      {subView === "delegation" && (
        <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div>
            <strong style={{ fontSize: 15 }}>派工匹配测试（验证任务会被分给哪只 BOT）</strong>
            <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", marginTop: 2 }}>
              输入一项实际任务，系统会根据当前所有活跃 BOT 已装配的职能与适用场景，自动推荐最合适的执行成员并生成交接说明（只试算，不会真的派发）。
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              className="sf-input"
              style={{ flex: 1 }}
              placeholder="输入一个真实任务（如：给 AI 漫剧第一集写分镜提示词并核查违禁词）…"
              value={delegationTask}
              onChange={(e) => setDelegationTask(e.target.value)}
              onKeyDown={createEnterHandler(() => void handlePlanDelegation())}
            />
            <button type="button" className="sf-btn sf-btn-primary" disabled={!delegationTask.trim()} onClick={() => void handlePlanDelegation()}>
              试算最佳人选
            </button>
          </div>

          {delegationPlan && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {delegationPlan.recommendedBot ? (
                <>
                  <div style={{ padding: "12px 14px", borderRadius: 9, background: "var(--sf-accent-soft)", border: "1px solid var(--sf-accent-border)", display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <StatusDot tone="ok" />
                      <strong>推荐人选：{delegationPlan.recommendedBot.name}</strong>
                      {delegationPlan.recommendedBot.isFlagship && <Badge tone="accent">默认主脑</Badge>}
                      <Badge tone="accent">匹配度 {delegationPlan.recommendedBot.score}</Badge>
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
                      推荐理由：{delegationPlan.recommendedBot.matchReasons.join(" · ") || "综合能力最匹配"}
                    </div>
                    {delegationPlan.mountedFunctions.length > 0 && (
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", paddingTop: 2 }}>
                        <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>将调用已装配职能：</span>
                        {delegationPlan.mountedFunctions.map((fn) => (
                          <Badge key={fn.functionId} tone="ok">{fn.name}</Badge>
                        ))}
                      </div>
                    )}
                  </div>

                  {delegationPlan.candidates.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <strong style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
                        候选成员评分对照 ({delegationPlan.candidates.length})
                      </strong>
                      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                        {delegationPlan.candidates.map((cand) => {
                          const isWinner = cand.botId === delegationPlan.recommendedBot?.botId;
                          return (
                            <div
                              key={cand.botId}
                              style={{
                                padding: "8px 11px",
                                borderRadius: 8,
                                background: isWinner ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
                                border: `1px solid ${isWinner ? "var(--sf-accent-border)" : "var(--sf-border)"}`,
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: 10,
                                flexWrap: "wrap",
                                fontSize: 12.5,
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <strong>{cand.name}</strong>
                                {isWinner && <Badge tone="ok">首选</Badge>}
                                <span style={{ color: "var(--sf-ink-3)" }}>
                                  {cand.reasons.length > 0 ? cand.reasons.join(" · ") : "未命中显式关键词，按默认兜底"}
                                </span>
                              </div>
                              <Badge tone={isWinner ? "accent" : "neutral"}>得分 {cand.score}</Badge>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <pre className="sf-pre">{delegationPlan.handoffPrompt}</pre>
                </>
              ) : (
                <div style={{ color: "var(--sf-ink-3)", fontSize: 13 }}>当前没有匹配该任务的活跃 BOT，可先为 BOT 装配对应职能。</div>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
