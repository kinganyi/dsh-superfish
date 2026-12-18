import { BusyLabel } from "../components/BusyLabel.tsx";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type BotDetailDto,
  type DelegationPlanDto,
  type FunctionBriefDto,
  type FunctionDetailDto,
  type MemoryEntryDto,
  type SessionDto,
  type StationDto,
} from "../api.ts";
import {
  Badge,
  CopyButton,
  ErrorBanner,
  SfConfirmAction,
  SfGlassModal,
  StatusDot,
  type Tone,
} from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import { useRequestGuard } from "../hooks/useRequestGuard.ts";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import {
  CASE_KIND_ZH,
  CASE_SOURCE_ZH,
  labelSubject,
  MEMORY_KIND_ZH,
  FUNCTION_STATUS_META,
  SESSION_STATUS_META,
  STATION_STATUS_META,
} from "../i18n-labels.ts";
import { formatIso } from "../utils/format.ts";
import { createEnterHandler } from "../utils/keyboard.ts";
import { Seascape } from "../components/Seascape.tsx";
import { Diver, Mark } from "./bots/Mariners.tsx";
import { AvatarPicker, EditAvatar } from "./bots/AvatarPicker.tsx";
import { saveAvatar, type AvatarChoice } from "./bots/avatar.ts";
import { Blank, BotRow, CrewTabs, Profile, SearchBar, SkillCard, SkillHeader, SkillRow } from "./bots/CrewUI.tsx";
import { CREW_CSS } from "./bots/crewStyles.ts";
import { FunctionDraftEditor, type RevisionDraft } from "./bots/FunctionDraftEditor.tsx";

type Workbench = "entities" | "workshop";
type EntityView = "rack" | "contract" | "memory";
type ModalKey = "create" | "avatar" | "writer" | "delegation" | "import" | "export" | null;
type FnStatusFilter = "all" | "published" | "review" | "draft";

const FN_FILTER_CHIPS: ReadonlyArray<{ readonly value: FnStatusFilter; readonly label: string }> = [
  { value: "all", label: "全部" },
  { value: "published", label: "已发布" },
  { value: "review", label: "审阅中" },
  { value: "draft", label: "草稿及其他" },
];

const CASE_KIND_OPTIONS: readonly SfSelectOption<"golden" | "negative">[] = [
  { value: "golden", label: "正例（希望保持的做法）", hint: "沉淀为黄金对照用例" },
  { value: "negative", label: "反例（必须避免的做法）", hint: "沉淀为反面警示用例" },
];

/** SfSelect only speaks strings: this sentinel is 本机（默认） and maps to API `nodeId: null`. */
const LOCAL_RUNTIME_VALUE = "__local__";

function stationStatusMeta(raw: string | null | undefined): { readonly label: string; readonly tone: Tone } {
  const meta = raw ? STATION_STATUS_META[raw] : undefined;
  return meta ?? { label: raw || "待探测", tone: "neutral" };
}

const FIELD_LABEL: CSSProperties = {
  fontSize: 13,
  fontWeight: 600,
  color: "var(--sf-ink-3)",
  letterSpacing: "0.02em",
};

const FIELD_HINT: CSSProperties = {
  fontSize: 13,
  lineHeight: 1.5,
  color: "var(--sf-ink-3)",
};

const SECTION_TITLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  fontSize: 13,
  fontWeight: 700,
  letterSpacing: "0.04em",
  color: "var(--sf-ink-2)",
};

const HAIRLINE_GROW: CSSProperties = {
  flex: 1,
  minWidth: 12,
  height: 1,
  background: "var(--sf-hairline)",
};


const STACK: CSSProperties = { display: "flex", flexDirection: "column", gap: 7 };

function clip(text: string, max: number): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function resolveSessionStatus(status: string): { readonly label: string; readonly tone: Tone } {
  return {
    label: SESSION_STATUS_META[status]?.label ?? status,
    tone: SESSION_STATUS_META[status]?.tone ?? "neutral",
  };
}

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
  readonly openSession?: (sessionId: string) => void;
  readonly onInspectProvenance?: (kind: string, id: string) => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const { onInspectProvenance, onOverviewChanged } = props;

  // ── Deck navigation ────────────────────────────────────────────────────────
  const [workbench, setWorkbench] = useState<Workbench>("entities");
  const [entityView, setEntityView] = useState<EntityView>("rack");
  const [modal, setModal] = useState<ModalKey>(null);

  // ── Core catalogues ────────────────────────────────────────────────────────
  const [bots, setBots] = useState<readonly BotDetailDto[]>([]);
  const [functions, setFunctions] = useState<readonly FunctionBriefDto[]>([]);
  const [sessions, setSessions] = useState<readonly SessionDto[]>([]);
  /** `/sessions` is a lazy, once-per-lifetime fetch (write-weight picker only). */
  const [sessionsLoaded, setSessionsLoaded] = useState<boolean>(false);
  const [sessionsLoading, setSessionsLoading] = useState<boolean>(false);
  const [selectedBotId, setSelectedBotId] = useState<string>("");
  const [selectedFnId, setSelectedFnId] = useState<string>("");
  const selectedFnRef = useRef(selectedFnId);
  selectedFnRef.current = selectedFnId;
  const revisionDrafts = useRef(new Map<string, RevisionDraft>());
  const [fnDetail, setFnDetail] = useState<FunctionDetailDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const { notice, setNotice, error, setError } = useFeedback();

  // ── Loadout shelf query / filter ───────────────────────────────────────────
  const [fnQuery, setFnQuery] = useState<string>("");
  const [fnStatusFilter, setFnStatusFilter] = useState<FnStatusFilter>("all");
  const [fnShelfQuery, setFnShelfQuery] = useState<string>("");

  // ── Create BOT ─────────────────────────────────────────────────────────────
  const [newBotName, setNewBotName] = useState<string>("");
  const [newBotAvatar, setNewBotAvatar] = useState<AvatarChoice>(null);
  const [readingAvatar, setReadingAvatar] = useState(false);
  const [newBotWhen, setNewBotWhen] = useState<string>("");
  const [newBotExpected, setNewBotExpected] = useState<string>("");
  const [newBotAvoid, setNewBotAvoid] = useState<string>("");
  const [creatingBot, setCreatingBot] = useState<boolean>(false);

  // ── Persona contract drafts ────────────────────────────────────────────────
  // Per-role unsaved edits remain in memory while switching between members.
  const [contractDrafts, setContractDrafts] = useState<Record<string, {
    when?: string;
    expected?: string;
    avoid?: string;
  }>>({});
  const [savingVersion, setSavingVersion] = useState<boolean>(false);
  const [freezing, setFreezing] = useState<boolean>(false);

  // ── Remote runtime location (v3.2; independent from persona-contract saving) ──
  const stationsQuery = useSwrSuperfish<readonly StationDto[]>("/stations", {
    enabled: props.isActive !== false,
  });
  const [runtimeDrafts, setRuntimeDrafts] = useState<Record<string, string>>({});
  const [savingRuntime, setSavingRuntime] = useState<boolean>(false);

  // ── Single-writer lease console ────────────────────────────────────────────
  const [writerTargetSession, setWriterTargetSession] = useState<string>("");
  const [writerReason, setWriterReason] = useState<string>("");
  const [writerBusy, setWriterBusy] = useState<boolean>(false);

  // ── Skill package import / export ──────────────────────────────────────────
  const [importRaw, setImportRaw] = useState<string>("");
  const [importPublish, setImportPublish] = useState<boolean>(false);
  const [importBusy, setImportBusy] = useState<boolean>(false);
  const [exportedMd, setExportedMd] = useState<string>("");

  // ── Calibration case composer ──────────────────────────────────────────────
  const [savingCase, setSavingCase] = useState(false);
  const [addingCase, setAddingCase] = useState<boolean>(false);
  const [caseKind, setCaseKind] = useState<"golden" | "negative">("golden");
  const [caseTitle, setCaseTitle] = useState<string>("");
  const [caseExpected, setCaseExpected] = useState<string>("");
  const [caseAvoid, setCaseAvoid] = useState<string>("");

  // ── Delegation probe ───────────────────────────────────────────────────────
  const [delegationTask, setDelegationTask] = useState<string>("");
  const [delegationPlan, setDelegationPlan] = useState<DelegationPlanDto | null>(null);
  const [delegationBusy, setDelegationBusy] = useState<boolean>(false);

  // ── Focused BOT extras (sessions + shared memories, race protected) ────────
  const [botSessions, setBotSessions] = useState<readonly SessionDto[]>([]);
  const [botMemories, setBotMemories] = useState<readonly MemoryEntryDto[]>([]);
  const [extrasOwner, setExtrasOwner] = useState("");
  const [botExtrasLoading, setBotExtrasLoading] = useState<boolean>(false);
  const [botExtrasError, setBotExtrasError] = useState<{
    readonly code: string;
    readonly message: string;
  } | null>(null);

  const fnGuard = useRequestGuard();
  const botExtrasGuard = useRequestGuard();

  const closeModal = useCallback((): void => setModal(null), []);

  // ═══ Loaders ═══════════════════════════════════════════════════════════════

  const loadAll = useCallback(async (): Promise<void> => {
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

  const loadFnDetail = useCallback(
    async (id: string): Promise<void> => {
      if (id !== selectedFnRef.current) return;
      const req = fnGuard.next();
      if (!id) {
        setFnDetail(null);
        return;
      }
      const res = await fetchSuperfish<FunctionDetailDto>(`/functions/${encodeURIComponent(id)}`);
      if (!req.isCurrent() || selectedFnRef.current !== id) return;
      if (!res.ok) {
        setError({ code: res.code, message: `加载职能详情失败：${res.message}` });
        return;
      }
      setFnDetail(res.data);
      setExportedMd("");

    },
    [fnGuard],
  );

  const loadBotExtras = useCallback(
    async (botId: string): Promise<void> => {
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
      setExtrasOwner(botId);
      setBotSessions(sessRes.ok ? sessRes.data : []);
      setBotMemories(memRes.ok ? memRes.data : []);
      if (!sessRes.ok || !memRes.ok) {
        const parts: string[] = [];
        if (!sessRes.ok) parts.push(`会话列表：${sessRes.message}`);
        if (!memRes.ok) parts.push(`共享经验：${memRes.message}`);
        setBotExtrasError({
          code: !sessRes.ok ? sessRes.code : !memRes.ok ? memRes.code : "LOAD_FAILED",
          message: `加载该 BOT 关联数据失败（${parts.join("；")}）`,
        });
      }
      setBotExtrasLoading(false);
    },
    [botExtrasGuard],
  );

  // ═══ Effects ═══════════════════════════════════════════════════════════════

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const selectedBot = useMemo(
    () => bots.find((b) => b.botId === selectedBotId) ?? null,
    [bots, selectedBotId],
  );

  // ── Remote runtime location derived values (v3.2) ──────────────────────────
  const stationList: readonly StationDto[] = Array.isArray(stationsQuery.data) ? stationsQuery.data : [];
  const runtimeSaved = selectedBot?.runtimeNodeId ? selectedBot.runtimeNodeId : LOCAL_RUNTIME_VALUE;
  const runtimeDraft = selectedBot ? (runtimeDrafts[selectedBot.botId] ?? runtimeSaved) : LOCAL_RUNTIME_VALUE;
  const runtimeDirty = Boolean(selectedBot) && runtimeDraft !== runtimeSaved;
  const runtimeStation = runtimeDraft === LOCAL_RUNTIME_VALUE
    ? null
    : (stationList.find((station) => station.nodeId === runtimeDraft) ?? null);
  const runtimeOptions: readonly SfSelectOption[] = (() => {
    const options: SfSelectOption[] = [
      { value: LOCAL_RUNTIME_VALUE, label: "本机（默认）", hint: "在本机 DSH 进程执行" },
    ];
    for (const station of stationList) {
      const status = stationStatusMeta(station.lastProbeStatus).label;
      options.push({
        value: station.nodeId,
        label: station.name,
        hint: `${station.enabled === false ? "已停用 · " : ""}${status}${station.host ? ` · ${station.host}` : ""}`,
      });
    }
    if (selectedBot) {
      const savedId = selectedBot.runtimeNodeId ?? "";
      for (const id of [runtimeDraft, savedId]) {
        if (!id || id === LOCAL_RUNTIME_VALUE || options.some((option) => option.value === id)) continue;
        options.push({
          value: id,
          label: id === savedId ? (selectedBot.runtimeNodeName ?? id) : id,
          hint: "不在当前驻点列表（可能已被移除）",
        });
      }
    }
    return options;
  })();
  let runtimeBlockReason = "";
  if (runtimeDraft !== LOCAL_RUNTIME_VALUE && !runtimeStation) {
    if (stationsQuery.error) runtimeBlockReason = "远程驻点列表读取失败，暂时无法确认所选驻点；请点「重试」后再保存。";
    else if (stationsQuery.data === null) runtimeBlockReason = "正在读取远程驻点列表…";
    else runtimeBlockReason = "所选驻点已不在本地登记中，请改选其他驻点或本机。";
  } else if (runtimeStation && runtimeStation.enabled === false) {
    runtimeBlockReason = "所选驻点已停用，请先到「设置 → 执行器与外发 → 远程驻点」启用后再保存。";
  }

  const selectedFnBrief = useMemo(
    () => functions.find((f) => f.functionId === selectedFnId) ?? null,
    [functions, selectedFnId],
  );

  /** Re-hydrate the contract drafts only when the entity or its active version changes. */
  const contractKey = selectedBot
    ? `${selectedBot.botId}|${selectedBot.activeVersion}|${selectedBot.avoidFrozen ? "frozen" : "open"}`
    : "";

  const draft = contractDrafts[contractKey];
  const whenDraft = draft?.when ?? selectedBot?.currentVersion?.whenText ?? "";
  const expectedDraft = draft?.expected ?? selectedBot?.currentVersion?.expectedText ?? "";
  const avoidDraft = draft?.avoid ?? selectedBot?.currentVersion?.avoidText ?? "";
  const updateContract = (field: "when" | "expected" | "avoid", text: string): void => {
    setContractDrafts((old) => ({ ...old, [contractKey]: { ...old[contractKey], [field]: text } }));
  };


  useEffect(() => {
    setWriterTargetSession("");
    setWriterReason("");
    setModal((prev) => (prev === "writer" ? null : prev));
  }, [selectedBotId]);

  useEffect(() => {
    // Only the `workshop` workbench renders the function console: never
    // pre-fetch a detail while the human is browsing BOT entities.
    if (workbench !== "workshop" || props.isActive === false) return;
    if (selectedFnId) void loadFnDetail(selectedFnId);
    else setFnDetail(null);
  }, [workbench, selectedFnId, loadFnDetail, props.isActive]);

  useEffect(() => {
    if (props.isActive === false) return;
    void loadBotExtras(selectedBotId);
  }, [props.isActive, selectedBotId, loadBotExtras]);

  // ═══ Derived values ════════════════════════════════════════════════════════

  const mountedFunctions = selectedBot?.mountedFunctions ?? [];

  const mountedSet = useMemo(
    () => new Set(mountedFunctions.map((f) => f.functionId)),
    [mountedFunctions],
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

  const fnShelfGroups = useMemo(() => {
    const q = fnShelfQuery.trim().toLowerCase();
    const match = (f: FunctionBriefDto): boolean =>
      !q || f.name.toLowerCase().includes(q) || f.summary.toLowerCase().includes(q);
    return {
      published: functions.filter((f) => f.status === "published" && match(f)),
      review: functions.filter((f) => f.status === "review" && match(f)),
      other: functions.filter((f) => f.status !== "published" && f.status !== "review" && match(f)),
    };
  }, [functions, fnShelfQuery]);

  const activeBotCount = useMemo(() => bots.filter((b) => b.status === "active").length, [bots]);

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

  // Once the lazily-loaded session list lands, default the picker to the first
  // eligible target so the human never faces an empty selector.
  useEffect(() => {
    if (modal !== "writer" || writerTargetSession) return;
    const first = sessionOptions[0]?.value;
    if (first) setWriterTargetSession(first);
  }, [modal, sessionOptions, writerTargetSession]);

  const activeWriterSession = useMemo(() => {
    const writer = selectedBot?.activeWriter;
    if (!writer) return null;
    return sessions.find((s) => s.sessionUid === writer.sessionUid || s.sessionId === writer.hostSessionId) ?? null;
  }, [selectedBot?.activeWriter, sessions]);

  const writerLeaseLabel = useMemo(() => {
    const writer = selectedBot?.activeWriter;
    if (!writer) return "";
    return (
      activeWriterSession?.title?.trim()
      || writer.hostSessionId?.slice(0, 14)
      || writer.sessionUid.slice(0, 14)
    );
  }, [selectedBot?.activeWriter, activeWriterSession]);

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

  // ═══ Actions ═══════════════════════════════════════════════════════════════

  const handleRefreshAll = useCallback(async (): Promise<void> => {
    // Parallel refresh instead of a three-step waterfall.
    const refreshes: Array<Promise<unknown>> = [loadAll(), loadBotExtras(selectedBotId)];
    if (selectedFnId) refreshes.push(loadFnDetail(selectedFnId));
    await Promise.all(refreshes);
    onOverviewChanged?.();
  }, [loadAll, loadFnDetail, loadBotExtras, selectedFnId, selectedBotId, onOverviewChanged]);

  const handleCreateBot = async (): Promise<void> => {
    if (!newBotName.trim() || creatingBot || readingAvatar) return;
    setCreatingBot(true);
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
    setCreatingBot(false);
    if (!res.ok) {
      setError({ code: res.code, message: `创建 BOT 角色失败：${res.message}` });
      return;
    }
    const avatarError = newBotAvatar === null ? null : saveAvatar(res.data.botId, newBotAvatar);
    closeModal();
    setNewBotName("");
    setNewBotAvatar(null);
    setNewBotWhen("");
    setNewBotExpected("");
    setNewBotAvoid("");
    setWorkbench("entities");
    setNotice(`已创建 BOT 角色「${res.data.name}」${avatarError ? `，${avatarError}` : ""}`);
    await loadAll();
    setBotQuery("");
    setEntityView("rack");
    setSelectedBotId(res.data.botId);
    onOverviewChanged?.();
  };

  const handleSaveBotVersion = async (): Promise<void> => {
    if (!selectedBot) return;
    setSavingVersion(true);
    setError(null);
    const res = await fetchSuperfish<BotDetailDto>(
      `/bots/${encodeURIComponent(selectedBot.botId)}/version`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          whenText: whenDraft,
          expectedText: expectedDraft,
          // Red line frozen: the field must be strictly absent from the payload.
          avoidText: selectedBot.avoidFrozen ? undefined : avoidDraft,
        }),
      },
    );
    setSavingVersion(false);
    if (!res.ok) {
      setError({ code: res.code, message: `保存人格契约失败：${res.message}` });
      return;
    }
    setNotice(
      selectedBot.avoidFrozen
        ? `已保存「${res.data.name}」第 ${res.data.activeVersion} 版（已跳过冻结的红线）`
        : `已保存「${res.data.name}」第 ${res.data.activeVersion} 版`,
    );
    await loadAll();
  };

  // Owner-only BOT rename: PATCH /bots/:botId {name}. The host renames the record globally and
  // auto-syncs active session titles containing the old name; partial failures come back per item.
  const handleRenameBot = async (nextName: string): Promise<void> => {
    if (!selectedBot) return;
    const clean = nextName.trim();
    if (!clean || clean === selectedBot.name) return;
    setError(null);
    const res = await fetchSuperfish<
      BotDetailDto & {
        readonly sessionsRenamed?: ReadonlyArray<{ readonly title: string; readonly hostRenamed?: boolean }>;
        readonly sessionsFailed?: ReadonlyArray<{ readonly title: string; readonly message?: string }>;
      }
    >(`/bots/${encodeURIComponent(selectedBot.botId)}`, jsonRequestInit({ name: clean }, "PATCH"));
    if (!res.ok) {
      setError({ code: res.code, message: `重命名 BOT 失败：${res.message}` });
      return;
    }
    const renamedCount = res.data.sessionsRenamed?.length ?? 0;
    const failedCount = res.data.sessionsFailed?.length ?? 0;
    const hostUnconfirmed = (res.data.sessionsRenamed ?? []).filter((r) => r.hostRenamed === false).length;
    const parts = ["已更新 BOT 名称（全局生效：花名册、@提及与后续引用均按新名）"];
    if (renamedCount > 0 || failedCount > 0) {
      parts.push(
        `活跃会话标题联动：${renamedCount} 个成功${hostUnconfirmed > 0 ? `（其中 ${hostUnconfirmed} 个宿主改名未确认）` : ""}，${failedCount} 个失败`,
      );
    }
    setNotice(parts.join("；"));
    await loadAll();
    if (selectedBot.botId) await loadBotExtras(selectedBot.botId);
    onOverviewChanged?.();
  };

  // v3.2 runtime location: its own endpoint (PATCH /bots/:botId/runtime-node {nodeId}),
  // its own draft map and its own busy flag — never mixed with rename / persona version saves.
  const handleSaveRuntime = async (): Promise<void> => {
    if (!selectedBot || savingRuntime || !runtimeDirty || runtimeBlockReason) return;
    const botId = selectedBot.botId;
    const botName = selectedBot.name;
    const nextId = runtimeDraft === LOCAL_RUNTIME_VALUE ? null : runtimeDraft;
    setSavingRuntime(true);
    setError(null);
    const res = await fetchSuperfish<BotDetailDto>(
      `/bots/${encodeURIComponent(botId)}/runtime-node`,
      jsonRequestInit({ nodeId: nextId }, "PATCH"),
    );
    setSavingRuntime(false);
    if (!res.ok) {
      setError({ code: res.code, message: `保存「${botName}」的运行位置失败：${res.message}` });
      return;
    }
    const updated = res.data;
    if (updated && typeof updated.botId === "string") {
      setBots((prev) => prev.map((bot) => (bot.botId === botId ? updated : bot)));
    }
    setRuntimeDrafts((prev) => {
      const next = { ...prev };
      delete next[botId];
      return next;
    });
    const nodeLabel = updated?.runtimeNodeName ?? (nextId === null ? "" : nextId);
    setNotice(nextId === null
      ? `已将「${updated?.name ?? botName}」的运行位置保存为：本机（默认）。`
      : `已将「${updated?.name ?? botName}」的运行位置保存为远程驻点「${nodeLabel}」。保存的是绑定配置；离线驻点恢复后生效。`);
    await loadAll();
    onOverviewChanged?.();
  };

  const handleFreezeAvoid = async (): Promise<void> => {
    if (!selectedBot) return;
    setFreezing(true);
    setError(null);
    const res = await fetchSuperfish<BotDetailDto>(
      `/bots/${encodeURIComponent(selectedBot.botId)}/freeze-avoid`,
      jsonRequestInit({}),
    );
    setFreezing(false);
    if (!res.ok) {
      setError({ code: res.code, message: `永久冻结红线失败：${res.message}` });
      return;
    }
    setNotice(`已永久冻结「${res.data.name}」的红线禁忌，此后如需调整请新建角色`);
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
      setError({ code: res.code, message: `设置默认主脑失败：${res.message}` });
      return;
    }
    setNotice(`已将「${res.data.name}」设为默认旗舰主脑`);
    await loadAll();
    onOverviewChanged?.();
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
      setError({ code: res.code, message: `平滑移交写权失败：${res.message}` });
      return;
    }
    closeModal();
    setWriterReason("");
    setNotice(`已将「${selectedBot.name}」的单写者写权平滑移交至目标会话`);
    await loadAll();
  };

  const handleWriterTakeover = async (mode: "takeover" | "release"): Promise<void> => {
    if (!selectedBot) return;
    const targetUid = mode === "release" ? `panel-released-${Date.now()}` : writerTargetSession.trim();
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
      setError({
        code: res.code,
        message: `${mode === "release" ? "强制释放写权" : "强制接管写权"}失败：${res.message}`,
      });
      return;
    }
    closeModal();
    setWriterReason("");
    setNotice(
      mode === "release"
        ? `已强制解除原会话对「${selectedBot.name}」的写权独占，并记入审计`
        : `已将「${selectedBot.name}」的单写者写权强制接管至目标会话，并记入审计`,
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
    setNotice(mounted ? "已卸载该职能，并同步更新 DSH 技能目录" : "已装配该职能，并同步更新 DSH 技能目录");
    // Parallel refresh instead of a two-step waterfall.
    const refreshes: Array<Promise<unknown>> = [loadAll()];
    if (selectedFnId === fnId) refreshes.push(loadFnDetail(fnId));
    await Promise.all(refreshes);
  };

  const focusFunctionInWorkshop = (fnId: string): void => {
    setWorkbench("workshop");
    setSelectedFnId(fnId);
  };

  const handleProjectBoundaryToBot = async (boundaryText: string): Promise<void> => {
    const targetBot = selectedBot;
    if (!targetBot) {
      setError({ code: "BOT_NOT_SELECTED", message: "请先在「角色名录」选择一只 BOT，再写入硬红线" });
      return;
    }
    // Pre-emptive interception: a frozen red line rejects every append attempt.
    if (targetBot.avoidFrozen) {
      setError({
        code: "BOT_AVOID_FROZEN",
        message: `「${targetBot.name}」的红线已永久冻结，无法追加新条目`,
      });
      return;
    }
    const existing = targetBot.currentVersion?.avoidText ?? "";
    if (existing.includes(boundaryText)) {
      setNotice(`「${targetBot.name}」的红线中已包含该边界条款`);
      return;
    }
    const line = `绝不越界承接：${boundaryText}`;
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
      setError({ code: res.code, message: `写入硬红线失败：${res.message}` });
      return;
    }
    setNotice(`已将边界条款「${boundaryText}」写入「${targetBot.name}」的硬拒绝红线`);
    await loadAll();
  };

  const handleImportPackage = async (): Promise<void> => {
    if (!importRaw.trim()) return;
    setImportBusy(true);
    setError(null);
    const res = await fetchSuperfish<FunctionDetailDto>("/functions/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ raw: importRaw, publish: importPublish }),
    });
    setImportBusy(false);
    if (!res.ok) {
      setError({ code: res.code, message: `导入技能包失败：${res.message}` });
      return;
    }
    closeModal();
    setImportRaw("");
    setWorkbench("workshop");
    setNotice(`已导入技能包「${res.data.name}」（v${res.data.revision}）`);
    setFnShelfQuery("");
    setFnView("scope");
    setImportPublish(false);
    setSelectedFnId(res.data.functionId);
    await Promise.all([loadAll(), loadFnDetail(res.data.functionId)]);
    onOverviewChanged?.();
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
    if (selectedFnRef.current !== fnDetail.functionId) return;
    setExportedMd(res.data.markdown);
    setModal("export");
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
    if (!fnDetail || !caseTitle.trim() || savingCase) return;
    setSavingCase(true);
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
    setSavingCase(false);
    if (!res.ok) {
      setError({ code: res.code, message: `添加校准用例失败：${res.message}` });
      return;
    }
    if (selectedFnRef.current === fnDetail.functionId) {
      setAddingCase(false);
      setCaseTitle("");
      setCaseExpected("");
      setCaseAvoid("");
    }
    setNotice("已保存实战校准用例");
    await Promise.all([loadAll(), loadFnDetail(fnDetail.functionId)]);
  };

  useEffect(() => {
    setAddingCase(false);
    setCaseTitle("");
    setCaseExpected("");
    setCaseAvoid("");
    setCaseKind("golden");
  }, [selectedFnId]);

  const handlePlanDelegation = async (): Promise<void> => {
    if (!delegationTask.trim()) return;
    setDelegationBusy(true);
    setDelegationPlan(null);
    setError(null);
    const res = await fetchSuperfish<DelegationPlanDto>("/delegation/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskSummary: delegationTask.trim() }),
    });
    setDelegationBusy(false);
    if (!res.ok) {
      setError({ code: res.code, message: `派工试算失败：${res.message}` });
      return;
    }
    setDelegationPlan(res.data);
  };

  const openWriterModal = (): void => {
    // Session options are only needed here — fetch on demand, exactly once.
    if (!sessionsLoaded && !sessionsLoading) void loadSessions();
    if (!writerTargetSession && sessionOptions[0]) setWriterTargetSession(sessionOptions[0].value);
    openDialog("writer");
  };


  const [botQuery, setBotQuery] = useState("");
  const [fnView, setFnView] = useState<"scope" | "steps" | "cases" | "revision">("scope");
  const [mountingId, setMountingId] = useState<string | null>(null);
  const viewAnchor = useRef<HTMLDivElement>(null);
  const visibleBots = bots.filter((bot) => {
    const query = botQuery.trim().toLowerCase();
    return !query || [bot.name, bot.roleKey, ...bot.mountedFunctions.map((fn) => fn.name)]
      .some((s) => s?.toLowerCase().includes(query));
  });
  const showRoster = workbench === "entities";
  const viewDetail = fnDetail?.functionId === selectedFnId ? fnDetail : null;
  const readingExtras = botExtrasLoading || extrasOwner !== selectedBotId;
  const dirtyContract = selectedBot && (
    (selectedBot.currentVersion?.whenText ?? "") !== whenDraft ||
    (selectedBot.currentVersion?.expectedText ?? "") !== expectedDraft ||
    (!selectedBot.avoidFrozen && (selectedBot.currentVersion?.avoidText ?? "") !== avoidDraft)
  );
  const runtimeSelectedMeta = runtimeStation ? stationStatusMeta(runtimeStation.lastProbeStatus) : null;
  const runtimeSavedName = runtimeStation?.name ?? selectedBot?.runtimeNodeName ?? runtimeSaved;
  const runtimeSummary = !selectedBot
    ? ""
    : runtimeDirty
      ? (runtimeDraft === LOCAL_RUNTIME_VALUE
        ? "有未保存的改动：将保存为「本机（默认）」。点击「保存运行位置」后生效。"
        : `有未保存的改动：将保存为远程驻点「${runtimeStation?.name ?? runtimeDraft}」。点击「保存运行位置」后生效。`)
      : runtimeSaved === LOCAL_RUNTIME_VALUE
        ? "当前：本机（默认），在本机 DSH 进程执行。"
        : `当前：远程驻点「${runtimeSavedName}」${runtimeSelectedMeta ? `（${runtimeSelectedMeta.label}）` : ""}。`;

  const revealSelection = (): void => {
    const node = viewAnchor.current;
    if (node && node.getBoundingClientRect().top < 0) node.scrollIntoView({ block: "start" });
  };
  const openDialog = (key: ModalKey): void => {
    setError(null);
    setNotice(null);
    setModal(key);
  };
  const renderSkill = (fn: FunctionBriefDto): ReactNode => {
    const equipped = mountedSet.has(fn.functionId);
    const preview = fnDetail?.functionId === fn.functionId && equipped
      ? fnDetail.covers.slice(0, 3).join(" · ") : undefined;
    return (
      <SkillCard key={fn.functionId} fn={fn} equipped={equipped} preview={preview}
        busy={mountingId === fn.functionId} disabled={mountingId !== null}
        onInspect={() => {
          setFnShelfQuery("");
          setFnView("scope");
          focusFunctionInWorkshop(fn.functionId);
          revealSelection();
        }}
        onToggle={() => {
          setMountingId(fn.functionId);
          void handleToggleMount(fn.functionId, equipped).finally(() => setMountingId(null));
        }}/>
    );
  };
  const feedback = (
    <>
      {error && <ErrorBanner {...error} retryLabel="重新读取" onDismiss={() => setError(null)}
        onRetry={modal ? undefined : () => { setError(null); void handleRefreshAll(); }}/>}
      {notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)}/>}
    </>
  );

  return (
    <div className="sf-page sf-crew">
      <style>{CREW_CSS}</style>
      <Seascape zone="beings" title="BOT 角色" subtitle={loading && !bots.length ? "正在读取名录…" :
        `${activeBotCount} 个活跃角色 · ${functions.filter((f) => f.status === "published").length} 项已发布职能`}
        actions={<>
          <button className="sf-btn sf-btn-sm sf-btn-primary" type="button" onClick={() => openDialog("create")}>
            <Mark name="plus"/>新建 BOT
          </button>
          <button className="sf-btn sf-btn-sm" type="button" onClick={() => openDialog("delegation")}>
            <Mark name="compass"/>派工试算
          </button>
        </>}/>
      <div className="sf-crew-row sf-crew-apart" ref={viewAnchor}>
        <CrewTabs<Workbench> label="角色与职能" value={workbench} onPick={setWorkbench}
          items={[
            ["entities", "角色名录", bots.length, <Mark name="roster"/>],
            ["workshop", "职能工坊", functions.length, <Mark name="layers"/>],
          ]}/>
        <div className="sf-crew-row">
          <button type="button" className="sf-btn sf-btn-sm" onClick={() => openDialog("import")}>
            <Mark name="folder"/>导入技能包
          </button>
          <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" disabled={loading} onClick={() => void handleRefreshAll()}>
            <Mark name="sync"/><BusyLabel busy={loading} pending="刷新中…">刷新</BusyLabel>
          </button>
        </div>
      </div>
      {!modal && feedback}

      <section className="sf-crew-grid" hidden={!showRoster}>
        <aside className="sf-crew-rail" aria-label="角色名录">
          <SearchBar query={botQuery} onChange={setBotQuery} label="搜索角色或已装职能"/>
          <div className="sf-crew-list">
            {loading && !bots.length ? <Blank busy>正在读取角色…</Blank> :
              !bots.length ? <Blank>尚未创建角色</Blank> :
              !visibleBots.length ? <Blank>没有匹配的角色</Blank> :
              visibleBots.map((bot) => (
                <BotRow bot={bot} selected={bot.botId === selectedBotId} key={bot.botId}
                  onPick={() => { setSelectedBotId(bot.botId); revealSelection(); }}/>
              ))}
          </div>
        </aside>
        <section className="sf-crew-dossier">
          {!selectedBot ? loading ? <Blank busy>正在读取角色档案…</Blank> :
            <Blank>创建一个 BOT，选择它擅长的职能并定义工作边界。<br/>
              <button type="button" className="sf-btn sf-btn-primary" onClick={() => openDialog("create")}>新建 BOT</button>
            </Blank> : (
            <>
              <Profile key={selectedBotId} bot={selectedBot} writerLabel={writerLeaseLabel}
                onEditAvatar={() => openDialog("avatar")}
                onRename={handleRenameBot}
                onSetFlagship={handleSetFlagship} onOpenWriter={openWriterModal}/>
              <div
                role="group"
                aria-label="运行位置"
                style={{
                  margin: "0 var(--crew-pad) 10px",
                  padding: "9px 12px",
                  borderRadius: 8,
                  border: "1px solid var(--sf-hairline)",
                  background: "var(--sf-surface-subtle)",
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ minWidth: 0, flex: "1 1 240px", display: "flex", flexDirection: "column", gap: 3 }}>
                  <span style={SECTION_TITLE}>运行位置</span>
                  <span className="sf-crew-meta" style={{ overflowWrap: "anywhere" }}>{runtimeSummary}</span>
                  {runtimeDraft !== LOCAL_RUNTIME_VALUE && (
                    <span className="sf-crew-meta" style={{ overflowWrap: "anywhere" }}>
                      仅支持 Windows 远端；仅推进组房间消息会派往远端，远端使用自己的模型凭据，不自动传输图片附件。
                    </span>
                  )}
                  {runtimeStation && runtimeStation.enabled !== false && runtimeSelectedMeta && (
                    <span className="sf-crew-meta" style={{ overflowWrap: "anywhere" }}>
                      所选驻点状态：{runtimeSelectedMeta.label}
                      {runtimeStation.lastProbeStatus === "offline"
                        ? "（仍可保存；离线期间不会执行，恢复后生效）"
                        : runtimeStation.lastProbeStatus === "needs_init"
                          ? "（可保存；首次执行前请先在设置中初始化工作区）"
                          : runtimeStation.lastProbeStatus === "incompatible"
                            ? "（可保存；需先修复远端环境才能执行）"
                            : runtimeStation.lastProbeStatus === "error"
                              ? "（可保存；建议先查看设置中的探测详情）"
                              : ""}
                    </span>
                  )}
                  {runtimeBlockReason && (
                    <span
                      style={{
                        fontSize: 13,
                        color: stationsQuery.data === null && !stationsQuery.error ? "var(--sf-ink-3)" : "var(--sf-danger)",
                        overflowWrap: "anywhere",
                      }}
                    >
                      {runtimeBlockReason}
                    </span>
                  )}
                  {stationsQuery.error && (
                    <span className="sf-crew-meta" style={{ color: "var(--sf-warn)", overflowWrap: "anywhere" }}>
                      驻点列表读取失败：{stationsQuery.error.message}
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm sf-btn-ghost"
                        onClick={() => void stationsQuery.refresh()}
                      >
                        重试
                      </button>
                    </span>
                  )}
                  {!stationsQuery.error && stationsQuery.data === null && runtimeDraft === LOCAL_RUNTIME_VALUE && (
                    <span className="sf-crew-meta">正在读取远程驻点列表…</span>
                  )}
                  {!stationsQuery.error && stationsQuery.data !== null && stationList.length === 0 && (
                    <span className="sf-crew-meta" style={{ overflowWrap: "anywhere" }}>
                      还没有远程驻点。可到「设置 → 执行器与外发 → 远程驻点」添加。
                    </span>
                  )}
                </div>
                <div className="sf-crew-row" style={{ flexWrap: "wrap", alignItems: "center", flex: "0 1 auto", minWidth: 0 }}>
                  <SfSelect
                    ariaLabel="BOT 运行位置"
                    value={runtimeDraft}
                    options={runtimeOptions}
                    onChange={(next) => {
                      if (!selectedBot || savingRuntime) return;
                      setRuntimeDrafts((prev) => ({ ...prev, [selectedBot.botId]: next }));
                    }}
                    disabled={savingRuntime}
                    style={{ minWidth: 190, maxWidth: 280 }}
                  />
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary sf-btn-sm"
                    disabled={savingRuntime || !runtimeDirty || Boolean(runtimeBlockReason)}
                    onClick={() => void handleSaveRuntime()}
                  >
                    <BusyLabel busy={savingRuntime} pending="保存中…">保存运行位置</BusyLabel>
                  </button>
                </div>
              </div>
              <CrewTabs<EntityView> label="角色档案" value={entityView} onPick={setEntityView}
                items={[
                  ["rack", "职能装配", mountedFunctions.length],
                  ["contract", "人格契约", undefined, dirtyContract ? <i className="sf-crew-dirty" role="img" title="未保存" aria-label="未保存" /> : null],
                  ["memory", "会话与经验", readingExtras ? null : botSessions.length + botMemories.length],
                ]}/>
              <div className="sf-crew-pane" role="tabpanel" key={entityView}>
                {entityView === "rack" && (
                  <>
                    <div className="sf-crew-row sf-crew-apart">
                      <h3>已装配 <span className="sf-crew-meta">{mountedFunctions.length} / {functions.length}</span></h3>
                      <span className="sf-crew-meta">变更将同步到 DSH 技能目录</span>
                    </div>
                    {mountedFunctions.length > 0 ? mountedFunctions.map(renderSkill) :
                      <Blank>从下方职能库选择要挂载的职能。</Blank>}
                    <div className="sf-crew-row sf-crew-apart sf-crew-library">
                      <h3>职能库 <span className="sf-crew-meta">{filteredCatalog.length} / {functions.length}</span></h3>
                      <div className="sf-crew-row">
                        <SearchBar query={fnQuery} onChange={setFnQuery} label="搜索名称或职责"/>
                        <div className="sf-chip-bar" role="group" aria-label="职能状态">
                          {FN_FILTER_CHIPS.map((chip) => (
                            <button key={chip.value} className="sf-chip" type="button"
                              aria-pressed={fnStatusFilter === chip.value} data-active={fnStatusFilter === chip.value}
                              onClick={() => setFnStatusFilter(chip.value)}>{chip.label}</button>
                          ))}
                        </div>
                      </div>
                    </div>
                    {!functions.length ? <Blank>导入技能包后，可在这里为角色装配职能。</Blank> :
                      !filteredCatalog.length ? (
                        <Blank>没有符合条件的职能。<button className="sf-btn sf-btn-ghost sf-btn-sm" type="button"
                          onClick={() => { setFnQuery(""); setFnStatusFilter("all"); }}>清除筛选</button></Blank>
                      ) : (
                        <div className="sf-crew-catalog">
                          {filteredCatalog.map(renderSkill)}
                        </div>
                      )}
                  </>
                )}

                {entityView === "contract" && (
                  <>
                    <div className="sf-crew-row sf-crew-apart">
                      <h3>工作约定 <span className="sf-crew-meta">v{selectedBot.activeVersion}</span></h3>
                      <span className="sf-crew-meta">保存后生成新版本，保留历史记录</span>
                    </div>
                    <label className="sf-crew-field">
                      <span><b>01</b>适用场景</span>
                      <textarea className="sf-textarea" rows={3} value={whenDraft} disabled={savingVersion}
                        onChange={(e) => updateContract("when", e.target.value)} placeholder="哪些任务需要这个角色参与？"/>
                      <small>写明触发条件，便于派工试算时匹配。</small>
                    </label>
                    <label className="sf-crew-field">
                      <span><b>02</b>预期交付与标准</span>
                      <textarea className="sf-textarea" rows={4} value={expectedDraft} disabled={savingVersion}
                        onChange={(e) => updateContract("expected", e.target.value)} placeholder="例如，交付方案时一并提供验收标准和风险清单。"/>
                      <small>将用于角色提示词和派工交接说明。</small>
                    </label>
                    <label className="sf-crew-field">
                      <span><b>03</b>硬拒绝红线</span>
                      <textarea className="sf-textarea" rows={4} value={avoidDraft}
                        readOnly={selectedBot.avoidFrozen} disabled={savingVersion}
                        onChange={(e) => updateContract("avoid", e.target.value)} placeholder="哪些事禁止这个角色承接？"/>
                      {selectedBot.avoidFrozen && <small>已于 {formatIso(selectedBot.avoidFrozenAt, "minute")} 由
                        {selectedBot.avoidFrozenBy ? labelSubject("human", selectedBot.avoidFrozenBy) : "所有者"}
                        永久冻结。保存时将跳过此项。</small>}
                    </label>
                    <div className="sf-crew-row sf-crew-apart">
                      <span className="sf-crew-meta">{dirtyContract ? "有未保存的改动" : "正在查看当前版本"}</span>
                      <button type="button" className="sf-btn sf-btn-primary" onClick={() => void handleSaveBotVersion()}
                        disabled={savingVersion || freezing}><BusyLabel busy={savingVersion} pending="保存中…">保存新版本</BusyLabel></button>
                    </div>
                    {!selectedBot.avoidFrozen && (
                      <div className="sf-crew-warning sf-crew-row sf-crew-apart">
                        <span>{dirtyContract ? "请先保存改动，再冻结红线。" : "冻结后，该角色的红线将永久无法更改。"}</span>
                        <SfConfirmAction key={contractKey + dirtyContract} busy={freezing}
                          disabled={Boolean(dirtyContract) || savingVersion} label="永久冻结红线"
                          confirmLabel="确认永久冻结" busyLabel="冻结中…" onConfirm={handleFreezeAvoid}/>
                      </div>
                    )}
                  </>
                )}

                {entityView === "memory" && (
                  <>
                    {botExtrasError && <ErrorBanner code={botExtrasError.code} message={botExtrasError.message}
                      onRetry={() => void loadBotExtras(selectedBotId)}/>}
                    <div className="sf-crew-row sf-crew-apart">
                      <span className="sf-crew-meta">同一角色的会话可追加共享经验，无需持有写权。</span>
                      <button className="sf-btn sf-btn-sm" type="button" disabled={readingExtras}
                        onClick={() => void loadBotExtras(selectedBotId)}><BusyLabel busy={readingExtras} pending="刷新中…">刷新记录</BusyLabel></button>
                    </div>
                    {readingExtras ? <Blank busy>正在读取会话与共享经验…</Blank> :
                      <div className="sf-crew-columns">
                        <section>
                          <h3>关联会话 <span className="sf-crew-meta">{botSessions.length}</span></h3>
                          {!botSessions.length && <Blank>在 DSH 中为会话绑定「{selectedBot.name}」后即可查看。</Blank>}
                          {botSessions.map((s) => {
                            const meta = resolveSessionStatus(s.status);
                            return (
                              <article key={s.sessionUid} className="sf-crew-log">
                                <div className="sf-crew-row"><StatusDot tone={meta.tone}/>
                                  <strong>{s.title?.trim() || "会话 " + s.sessionId.slice(0, 12)}</strong>
                                  <Badge tone={meta.tone}>{meta.label}</Badge>
                                </div>
                                <div className="sf-crew-meta">{s.projectKey || "未归属项目"} · {s.cwd || "工作目录未记录"}</div>
                                <div className="sf-crew-row sf-crew-apart">
                                  <span className="sf-crew-meta">最后活跃 {formatIso(s.lastSeenAt ?? s.openedAt, "short")}</span>
                                  {props.openSession && <button type="button" className="sf-btn sf-btn-sm"
                                    onClick={() => props.openSession?.(s.sessionId)}>打开会话</button>}
                                </div>
                              </article>
                            );
                          })}
                        </section>
                        <section>
                          <h3>共享经验 <span className="sf-crew-meta">{botMemories.length} · 最近 50 条</span></h3>
                          {!botMemories.length && <Blank>「{selectedBot.name}」的会话还没有写入共享经验。</Blank>}
                          {botMemories.map((mem) => (
                            <article key={mem.entryId} className="sf-crew-log">
                              <div className="sf-crew-row">
                                <Badge tone="accent">{MEMORY_KIND_ZH[mem.kind] ?? mem.kind}</Badge>
                                <strong>{mem.title}</strong>{!mem.aiVisible && <Badge tone="warn">仅人类可见</Badge>}
                              </div>
                              <p>{clip(mem.body, 150) || "暂无正文"}</p>
                              <span className="sf-crew-meta">{resolveMemoryOriginLabel(mem, sessionsLookupMap, selectedBot.name)}</span>
                              <div className="sf-crew-row sf-crew-apart">
                                <span className="sf-crew-meta">召回 {mem.accessCount} 次</span>
                                <button className="sf-btn sf-btn-sm" type="button" disabled={!onInspectProvenance}
                                  onClick={() => onInspectProvenance?.("memory", mem.entryId)}>两跳溯源</button>
                              </div>
                            </article>
                          ))}
                        </section>
                      </div>}
                  </>
                )}
              </div>
            </>
          )}
        </section>
      </section>
      <section className="sf-crew-grid" hidden={showRoster}>
        <aside className="sf-crew-rail" aria-label="职能名录">
          <SearchBar query={fnShelfQuery} onChange={setFnShelfQuery} label="搜索职能或职责"/>
          <div className="sf-crew-list">
            {loading && !functions.length ? <Blank busy>正在读取职能…</Blank> :
              !functions.length ? <Blank>尚未导入职能</Blank> :
              !Object.values(fnShelfGroups).some((list) => list.length) ? <Blank>没有匹配的职能</Blank> :
              ([
                ["已发布", fnShelfGroups.published],
                ["审阅中", fnShelfGroups.review],
                ["草稿及其他", fnShelfGroups.other],
              ] as const).map(([group, fns]) => fns.length > 0 && (
                <div key={group} className="sf-crew-group">
                  <h4>{group} · {fns.length}</h4>
                  {fns.map((fn) => (
                    <SkillRow fn={fn} selected={fn.functionId === selectedFnId} key={fn.functionId}
                      onPick={() => { setSelectedFnId(fn.functionId); revealSelection(); }}/>
                  ))}
                </div>
              ))}
          </div>
        </aside>
        <section className="sf-crew-dossier">
          {!viewDetail ? (
            loading || (selectedFnId && !error) ? <Blank busy>正在读取职能档案…</Blank> :
              selectedFnId ? <Blank>职能读取失败。<button className="sf-btn sf-btn-sm" type="button"
                onClick={() => void loadFnDetail(selectedFnId)}>重试</button></Blank> :
                <Blank>导入 SuperFish 职能包或 DSH 的 SKILL.md，即可开始修订。<br/>
                  <button type="button" className="sf-btn sf-btn-primary" onClick={() => openDialog("import")}>导入技能包</button>
                </Blank>
          ) : (
            <>
              <SkillHeader key={selectedFnId} fn={viewDetail} brief={selectedFnBrief}
                onStatus={handleFnStatus} onExport={() => void handleExportPackage()}/>
              <CrewTabs<typeof fnView> value={fnView} onPick={setFnView} label="职能档案"
                items={[
                  ["scope", "职责边界"],
                  ["steps", "执行步骤", viewDetail.steps.length],
                  ["cases", "校准用例", viewDetail.cases.length],
                  ["revision", "版本修订", viewDetail.revisions?.length],
                ]}/>
              <div className="sf-crew-pane" role="tabpanel">
                {fnView === "scope" && (
                  <>
                    <h3>适用范围</h3>
                    {!viewDetail.covers.length ? <span className="sf-crew-meta">尚未声明覆盖范围</span> :
                      <ul className="sf-crew-covers">{viewDetail.covers.map((c, i) => <li key={i}>{c}</li>)}</ul>}
                    <div className="sf-crew-row sf-crew-apart">
                      <h3>不承接的工作</h3>
                      {selectedBot && (
                        <div className="sf-crew-row">
                          <span className="sf-crew-meta">写入目标</span>
                          <SfSelect ariaLabel="选择红线写入目标" value={selectedBotId} onChange={setSelectedBotId}
                            options={bots.map((bot) => ({ value: bot.botId, label: bot.name }))}
                            style={{ width: "min(200px, 100%)" }}/>
                        </div>
                      )}
                    </div>
                    {!viewDetail.doesNotCover.length ? <span className="sf-crew-meta">尚未声明排除范围</span> :
                      <>
                        {selectedBot?.avoidFrozen && <div className="sf-crew-warning">此角色的红线已永久冻结，无法追加。</div>}
                        {dirtyContract && <div className="sf-crew-warning">请先在角色名录保存当前角色的人格契约。</div>}
                        {viewDetail.doesNotCover.map((c, i) => {
                          const included = Boolean(selectedBot?.currentVersion?.avoidText.includes(c));
                          return (
                            <div key={i} className="sf-crew-row sf-crew-apart sf-crew-boundary">
                              <span>{c}</span>
                              <SfConfirmAction key={selectedBotId + selectedFnId + c + dirtyContract}
                                disabled={!selectedBot || selectedBot.avoidFrozen || !!dirtyContract || included}
                                label={included ? "已写入红线" : "写入硬红线"} confirmLabel="确认追加"
                                onConfirm={() => handleProjectBoundaryToBot(c)}/>
                            </div>
                          );
                        })}
                      </>}
                    <div className="sf-crew-row">
                      <h3>已装配角色</h3>
                      {viewDetail.mountedBots.length === 0 && <span className="sf-crew-meta">暂无角色挂载</span>}
                      {viewDetail.mountedBots.map((bot) => (
                        <button key={bot.botId} className="sf-btn sf-btn-sm" type="button"
                          onClick={() => { setBotQuery(""); setSelectedBotId(bot.botId); setWorkbench("entities"); setEntityView("rack"); revealSelection(); }}>
                          {bot.name}<Mark name="arrow" size={14}/>
                        </button>
                      ))}
                    </div>
                    <details className="sf-crew-manual">
                      <summary>查看当前职能正文</summary>
                      <pre className="sf-pre sf-mono">{viewDetail.body || "暂无正文"}</pre>
                    </details>
                  </>
                )}
                {fnView === "steps" && (
                  !viewDetail.steps.length ? <Blank>暂无步骤。选择「版本修订」编排执行指令与验收标准。</Blank> :
                    viewDetail.steps.map((step) => (
                      <article key={step.stepId} className="sf-crew-step">
                        <span className="sf-crew-index">{String(step.ordinal).padStart(2, "0")}</span>
                        <div>
                          <div className="sf-crew-row">
                            <h3>{step.title}</h3>{step.evidenceRequired && <Badge tone="accent">需留存实证</Badge>}
                          </div>
                          <p>{step.instruction}</p>
                          <div className="sf-crew-accept">验收标准 · {step.acceptance || "未填写"}</div>
                        </div>
                      </article>
                    ))
                )}
                {fnView === "cases" && (
                  <>
                    <div className="sf-crew-row sf-crew-apart">
                      <h3>正例与反例</h3>
                      <button type="button" className="sf-btn sf-btn-sm" onClick={() => setAddingCase((v) => !v)}>
                        {addingCase ? "收起表单" : "添加用例"}
                      </button>
                    </div>
                    {addingCase && (
                      <div className="sf-crew-form">
                        <SfSelect ariaLabel="校准用例类型" value={caseKind} options={CASE_KIND_OPTIONS} onChange={setCaseKind}/>
                        <input className="sf-input" autoFocus aria-label="用例标题" value={caseTitle}
                          placeholder="用例标题，例如「交付前附验收清单」" onChange={(e) => setCaseTitle(e.target.value)}
                          onKeyDown={createEnterHandler(() => void handleAddCase(), { guard: () => !!caseTitle.trim() && !savingCase })}/>
                        <input className="sf-input" aria-label="期望表现" value={caseExpected}
                          placeholder="期望表现" onChange={(e) => setCaseExpected(e.target.value)}/>
                        <input className="sf-input" aria-label="避免做法" value={caseAvoid}
                          placeholder="避免的做法（可选）" onChange={(e) => setCaseAvoid(e.target.value)}/>
                        <div className="sf-crew-row">
                          <button type="button" className="sf-btn sf-btn-primary" disabled={!caseTitle.trim() || savingCase}
                            onClick={() => void handleAddCase()}><BusyLabel busy={savingCase} pending="保存中…">保存用例</BusyLabel></button>
                          <button type="button" className="sf-btn sf-btn-ghost" onClick={() => setAddingCase(false)}>取消</button>
                        </div>
                      </div>
                    )}
                    {!viewDetail.cases.length ? <Blank>还没有用例。您可以手动添加，也可以从进化页和对话标注中积累。</Blank> :
                      viewDetail.cases.map((item) => (
                        <article key={item.caseId} className="sf-crew-log">
                          <div className="sf-crew-row">
                            <Badge tone={item.kind === "negative" ? "danger" : "ok"}>{CASE_KIND_ZH[item.kind] ?? item.kind}</Badge>
                            <strong>{item.title}</strong>
                            <span className="sf-crew-meta">来自 {CASE_SOURCE_ZH[item.sourceKind] ?? item.sourceKind}</span>
                          </div>
                          {item.expectedBehavior && <p>期望 · {item.expectedBehavior}</p>}
                          {item.avoidBehavior && <div className="sf-crew-danger">避免 · {item.avoidBehavior}</div>}
                        </article>
                      ))}
                  </>
                )}
                <div hidden={fnView !== "revision"}>
                  <FunctionDraftEditor
                    key={viewDetail.functionId}
                    fnDetail={viewDetail}
                    allFunctions={functions}
                    onError={setError}
                    onNotice={setNotice}
                    onInspectProvenance={onInspectProvenance}
                    drafts={revisionDrafts.current}
                    onReload={async (focusFnId) => {
                      const targetId = focusFnId || viewDetail.functionId;
                      if (selectedFnRef.current === viewDetail.functionId) {
                        setSelectedFnId(targetId);
                        await Promise.all([loadAll(), loadFnDetail(targetId)]);
                      } else {
                        await loadAll();
                      }
                      onOverviewChanged?.();
                    }}
                  />
                </div>
              </div>
            </>
          )}
        </section>
      </section>

      {modal === "avatar" && selectedBot && (
        <EditAvatar key={selectedBot.botId} bot={selectedBot} onClose={closeModal}/>
      )}

      <SfGlassModal
        open={modal === "create"}
        title="新建 BOT 角色"
        coord="BOT.NEW"
        subtitle="先为角色命名，其他约定可以在创建后补充。"
        width={640}
        onClose={closeModal}
        footer={
          <>
            <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" onClick={closeModal}>
              取消
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm sf-btn-primary"
              disabled={!newBotName.trim() || creatingBot || readingAvatar}
              onClick={() => void handleCreateBot()}
            >
              <BusyLabel busy={creatingBot} pending="创建中…">确认创建</BusyLabel>
            </button>
          </>
        }
      >
        {feedback}
        <AvatarPicker bot={{ botId: "", name: newBotName }} value={newBotAvatar} onChange={setNewBotAvatar}
          busy={readingAvatar} onBusy={setReadingAvatar} disabled={creatingBot}>
          <label className="sf-crew-fill" style={STACK}>
          <span style={FIELD_LABEL}>BOT 名称</span>
          <input
            className="sf-input"
            data-dialog-focus
            placeholder="如：研发线负责人 / 独立盲审官"
            value={newBotName}
            onChange={(e) => setNewBotName(e.target.value)}
            onKeyDown={createEnterHandler(() => void handleCreateBot(), {
              guard: () => newBotName.trim().length > 0 && !creatingBot && !readingAvatar,
            })}
          />
          <span style={FIELD_HINT}>同一范围内，角色名称需要唯一。</span>
          </label>
        </AvatarPicker>
        <div className="sf-crew-columns">
        <label style={STACK}>
          <span style={FIELD_LABEL}>01 · 何时由它出场</span>
          <textarea
            className="sf-textarea"
            rows={3}
            placeholder="例：当任务涉及跨工作线协调与对外统一口径时，由本 BOT 出面承接。"
            value={newBotWhen}
            onChange={(e) => setNewBotWhen(e.target.value)}
          />
        </label>

        <label style={STACK}>
          <span style={FIELD_LABEL}>02 · 预期交付与标准</span>
          <textarea
            className="sf-textarea"
            rows={3}
            placeholder="例：先给方案骨架，再逐条推进；交付必须包含可核验的验收口径。"
            value={newBotExpected}
            onChange={(e) => setNewBotExpected(e.target.value)}
          />
        </label>

        </div>
        <label style={STACK}>
          <span style={FIELD_LABEL}>03 · 硬拒绝红线</span>
          <textarea
            className="sf-textarea"
            rows={3}
            placeholder="例：绝不越界承接未授权的对外发布；绝不自行为验收标准签字。"
            value={newBotAvoid}
            onChange={(e) => setNewBotAvoid(e.target.value)}
          />
          <span style={FIELD_HINT}>红线可后续在「人格契约」中补写，一经永久冻结即不可再改。</span>
        </label>
      </SfGlassModal>

      <SfGlassModal
        open={modal === "writer" && selectedBot !== null}
        title="写权管理"
        coord="WRITER.LEASE"
        subtitle={
          selectedBot
            ? `「${selectedBot.name}」同一时间只有一个会话能更改人格契约和职能装配。`
            : "选择一个 BOT 角色"
        }
        width={660}
        onClose={closeModal}
        footer={
          <>
            <SfConfirmAction label="强制释放当前持锁" confirmLabel="确认强制释放" busy={writerBusy}
              disabled={!selectedBot?.activeWriter} onConfirm={() => handleWriterTakeover("release")}/>
            <button
              type="button"
              className="sf-btn sf-btn-sm sf-btn-primary"
              disabled={writerBusy || !selectedBot?.activeWriter || !writerTargetSession.trim()}
              onClick={() => void handleWriterTransfer()}
            >
              <BusyLabel busy={writerBusy} pending="处理中…">平滑移交写权</BusyLabel>
            </button>
            <SfConfirmAction key={writerTargetSession} label="强制接管写权" confirmLabel="确认强制接管" busy={writerBusy}
              disabled={!writerTargetSession.trim()} onConfirm={() => handleWriterTakeover("takeover")}/>
          </>
        }
      >
        {feedback}
        <div className="sf-well" style={{ padding: "9px 11px", display: "flex", flexDirection: "column", gap: 5 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <StatusDot tone={selectedBot?.activeWriter ? "accent" : "neutral"} />
            <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>
              {selectedBot?.activeWriter ? "当前持锁会话" : "当前无会话持锁"}
            </span>
          </div>
          {selectedBot?.activeWriter ? (
            <>
              <span className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink)" }}>
                {writerLeaseLabel}
              </span>
              <span className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                获锁于 {formatIso(selectedBot.activeWriter.acquiredAt, "minute")} · 租约{" "}
                {selectedBot.activeWriter.expiresAt
                  ? `至 ${formatIso(selectedBot.activeWriter.expiresAt, "time")}`
                  : "无自动过期"}
              </span>
            </>
          ) : (
            <span style={{ fontSize: 13, lineHeight: 1.55, color: "var(--sf-ink-3)" }}>
              当前无人持锁。写权只保护人格 / 红线 / 职能装配等整包配置；共享经验采用追加式写入，多会话无需抢锁。
            </span>
          )}
        </div>

        <div style={STACK}>
          <span style={FIELD_LABEL}>目标会话</span>
          {sessionOptions.length > 0 ? (
            <SfSelect
              ariaLabel="写权目标会话"
              value={writerTargetSession}
              options={sessionOptions}
              onChange={setWriterTargetSession}
              placeholder={sessionsLoading ? "正在读取宿主会话列表…" : "选择目标会话…"}
              style={{ width: "100%" }}
            />
          ) : (
            <input
              className="sf-input"
              placeholder={
                sessionsLoading
                  ? "正在读取宿主会话列表…"
                  : "无登记会话，可直接输入目标会话标识（sessionUid）"
              }
              value={writerTargetSession}
              onChange={(e) => setWriterTargetSession(e.target.value)}
            />
          )}
          <span style={FIELD_HINT}>列表已自动排除当前持锁会话，避免自移交。</span>
        </div>

        <label style={STACK}>
          <span style={FIELD_LABEL}>变更原因（写入审计台账）</span>
          <input
            className="sf-input"
            placeholder="如：原会话已结束，写权归还值班会话"
            value={writerReason}
            onChange={(e) => setWriterReason(e.target.value)}
          />
        </label>

        <div className="sf-well" style={{ padding: "9px 11px", display: "flex", flexDirection: "column", gap: 3 }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>三种操作的区别</span>
          <span style={{ fontSize: 13, lineHeight: 1.6, color: "var(--sf-ink-3)" }}>
            平滑移交适合两个会话都在场时交接。<br/>
            如果原会话已失联，可以强制释放，或强制接管到指定会话。强制操作都会记入审计。
          </span>
        </div>
      </SfGlassModal>

      <SfGlassModal
        open={modal === "delegation"}
        title="派工试算"
        coord="DELEGATION.PLAN"
        subtitle="根据已装配职能和适用场景推荐活跃角色。试算不会派发任务。"
        width={760}
        onClose={closeModal}
        footer={
          <>
            <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" onClick={closeModal}>
              关闭
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm sf-btn-primary"
              disabled={!delegationTask.trim() || delegationBusy}
              onClick={() => void handlePlanDelegation()}
            >
              <BusyLabel busy={delegationBusy} pending="试算中…">试算最佳人选</BusyLabel>
            </button>
          </>
        }
      >
        {feedback}
        <label style={STACK}>
          <span style={FIELD_LABEL}>任务描述</span>
          <textarea
            className="sf-textarea"
            rows={3}
            data-dialog-focus
            placeholder="输入一个真实任务，例如：给 AI 漫剧第一集写分镜提示词并核查违禁词。Enter 试算 / Shift+Enter 换行"
            value={delegationTask}
            disabled={delegationBusy}
            onChange={(e) => { setDelegationTask(e.target.value); setDelegationPlan(null); }}
            onKeyDown={createEnterHandler(() => void handlePlanDelegation(), {
              allowShiftNewline: true,
              guard: () => delegationTask.trim().length > 0 && !delegationBusy,
            })}
          />
        </label>

        {delegationPlan ? (
          delegationPlan.recommendedBot ? (
            <>
              <div
                className="sf-well"
                style={{
                  padding: "10px 12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  borderColor: "var(--sf-accent-border)",
                  background: "var(--sf-accent-soft)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                  <Diver bot={bots.find((b) => b.botId === delegationPlan.recommendedBot?.botId) ?? { ...delegationPlan.recommendedBot, status: "active" }} size={50}/>
                  <strong style={{ fontSize: 15 }}>推荐人选：{delegationPlan.recommendedBot.name}</strong>
                  {delegationPlan.recommendedBot.isFlagship && <Badge tone="accent">默认主脑</Badge>}
                  <Badge tone="accent">匹配分 {delegationPlan.recommendedBot.score}</Badge>
                  <button type="button" className="sf-btn sf-btn-sm" onClick={() => {
                    if (!delegationPlan.recommendedBot) return;
                    setBotQuery("");
                    setSelectedBotId(delegationPlan.recommendedBot.botId);
                    setWorkbench("entities");
                    setEntityView("rack");
                    closeModal();
                    revealSelection();
                  }}>查看角色<Mark name="arrow" size={14}/></button>
                </div>
                <span style={{ fontSize: 13, lineHeight: 1.55, color: "var(--sf-ink-2)" }}>
                  命中理由：
                  {delegationPlan.recommendedBot.matchReasons.join(" · ") || "综合能力最匹配"}
                </span>
                {delegationPlan.mountedFunctions.length > 0 && (
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>将调用已装配职能</span>
                    {delegationPlan.mountedFunctions.map((fn) => (
                      <Badge key={fn.functionId} tone="ok">
                        {fn.name}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>

              {delegationPlan.candidates.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={SECTION_TITLE}>候选成员评分对照 · {delegationPlan.candidates.length}</span>
                    <span style={HAIRLINE_GROW} />
                  </div>
                  {delegationPlan.candidates.map((cand) => {
                    const isWinner = cand.botId === delegationPlan.recommendedBot?.botId;
                    return (
                      <div
                        key={cand.botId}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          flexWrap: "wrap",
                          padding: "6px 9px",
                          borderRadius: "var(--sf-r-ctrl)",
                          background: isWinner ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
                          border: `1px solid ${isWinner ? "var(--sf-accent-border)" : "var(--sf-hairline)"}`,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: 13 }}>{cand.name}</strong>
                          {isWinner && <Badge tone="ok">首选</Badge>}
                          <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                            {cand.reasons.length > 0 ? cand.reasons.join(" · ") : "未命中显式关键词，按默认兜底"}
                          </span>
                        </div>
                        <Badge tone={isWinner ? "accent" : "neutral"}>得分 {cand.score}</Badge>
                      </div>
                    );
                  })}
                </div>
              )}

              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={SECTION_TITLE}>交接说明</span>
                  <span style={HAIRLINE_GROW} />
                  <CopyButton
                    text={delegationPlan.handoffPrompt}
                    label="复制交接说明"
                    style={{ padding: "2px 8px", fontSize: 13 }}
                    onFallback={() => setNotice("剪贴板不可用，请手动选中交接说明复制。")}
                  />
                </div>
                <pre className="sf-pre sf-mono" style={{ maxHeight: 200 }}>
                  {delegationPlan.handoffPrompt}
                </pre>
              </div>
            </>
          ) : (
            <Blank>没有匹配的活跃角色。请为角色装配相应职能，或补充任务描述后重试。</Blank>
          )
        ) : (
          <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            试算结果将展示推荐 BOT、匹配分、命中理由、将调用的职能与候选评分对照。
          </span>
        )}
      </SfGlassModal>

      <SfGlassModal
        open={modal === "import"}
        title="导入技能包"
        coord="FUNCTION.IMPORT"
        subtitle="粘贴 SuperFish 职能包或 DSH 的 SKILL.md 原文。"
        width={760}
        onClose={closeModal}
        footer={
          <>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontSize: 13,
                color: "var(--sf-ink-2)",
                marginRight: "auto",
              }}
            >
              <input
                type="checkbox"
                checked={importPublish}
                onChange={(e) => setImportPublish(e.target.checked)}
              />
              导入后直接上线并开放挂载
            </label>
            <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" onClick={closeModal}>
              取消
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm sf-btn-primary"
              disabled={!importRaw.trim() || importBusy}
              onClick={() => void handleImportPackage()}
            >
              <BusyLabel busy={importBusy} pending="导入中…">执行导入</BusyLabel>
            </button>
          </>
        }
      >
        {feedback}
        <label style={STACK}>
          <span className="sf-crew-row sf-crew-apart">
            <span style={FIELD_LABEL}>技能包原文</span>
            <span className="sf-crew-meta">{importRaw.length} 字符</span>
          </span>
          <textarea
            className="sf-textarea sf-mono"
            rows={12}
            data-dialog-focus
            style={{ fontSize: 13, lineHeight: 1.6 }}
            placeholder={"---\nname: super-agent-pm\ndescription: 通用大型项目总控与多智能体编排\n---\n\n# 核心工作流程\n..."}
            value={importRaw}
            onChange={(e) => setImportRaw(e.target.value)}
          />
          <span style={FIELD_HINT}>
            系统会解析职能名称、正文、执行步骤和覆盖范围。勾选直接上线前，请核对原文。
          </span>
        </label>
      </SfGlassModal>

      <SfGlassModal
        open={modal === "export" && exportedMd.length > 0}
        title="导出技能包"
        coord="FUNCTION.EXPORT"
        subtitle={fnDetail ? `「${fnDetail.name}」v${fnDetail.revision} 的标准 Markdown 技能包` : "标准 Markdown 技能包"}
        width={780}
        onClose={closeModal}
        footer={
          <>
            <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" onClick={closeModal}>
              关闭
            </button>
            <CopyButton
              text={exportedMd}
              label="复制 Markdown"
              primary
              onFallback={() => setNotice("剪贴板不可用，请手动选中下方 Markdown 内容复制。")}
            />
          </>
        }
      >
        {feedback}
        <div className="sf-crew-meta">Markdown · {exportedMd.split("\n").length} 行 · {exportedMd.length} 字符</div>
        <pre className="sf-pre sf-mono" style={{ maxHeight: "56vh" }}>
          {exportedMd}
        </pre>
        <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
          复制后可直接在另一台设备或另一个工作区通过「导入技能包」还原同一职能。
        </span>
      </SfGlassModal>
    </div>
  );
}
