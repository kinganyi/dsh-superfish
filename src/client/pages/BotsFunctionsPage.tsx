/**
 * SuperFish v2.3 `BOT 与职能` (BOT × Function Binary Ontology) Console Page —
 * Living BOT Nameplate Deck & Function Loadout Workbench.
 *
 * Rewritten from the legacy scrolling form stack into an optical instrument deck
 * (`.sf-deck-shell`) that fills 1040×780 natively: flush 2-column workbenches, zero
 * side-sliding drawers, zero native dropdown elements, zero decorative glyphs.
 *
 *  Workstation 1 「BOT 实体与装备架」
 *    - Left: living nameplate roster (250px) — coordinate tag `BOT·01`, live LED
 *      (exclusive writer = accent / normal = ok), micro badges and mono telemetry.
 *    - Right: focused-entity console with a flush three-way sub-view bar:
 *        1. 职能装备架 — equipped loadout slot matrix (2-column grid) + supply shelf
 *           with search and status chips (mount / unmount via the panel toggle API).
 *        2. 人格契约 DNA — When / Expected / Avoid three-segment contract editor;
 *           `avoidFrozen` locks the Avoid segment and is strictly omitted from the
 *           outgoing PATCH payload.
 *        3. 会话与共享经验 — BOT session ledger + BOT-scoped shared memories with
 *           two-hop provenance inspection.
 *
 *  Workstation 2 「职能工坊与修订」
 *    - Left: function shelf (published / review / draft-and-others) with failure
 *      streak alarm dots and revision numbers.
 *    - Right: boundary projection (covers + doesNotCover, each exclusion can be
 *      projected into the focused BOT's hard red line), the embedded
 *      `<FunctionDraftEditor>` revision workshop, executable steps, and
 *      golden / negative calibration cases.
 *
 * Engineering guarantees:
 *  - Request-sequence race protection on `loadFnDetail` (`fnGuard`) and on the
 *    BOT session / memory bundle (`botExtrasGuard`).
 *  - Zero silent error swallowing across BOT / function / delegation / writer calls.
 *  - IME composition guard on every Enter shortcut (`createEnterHandler`).
 *  - Single-writer lease console with transfer / force release / force takeover.
 *  - Complete ARIA `role="tablist"` / `role="tab"` / `aria-selected` semantics.
 *  - All management surfaces are centered `SfGlassModal` optical modals.
 */
import { useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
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
  Badge,
  CoordTag,
  CopyButton,
  ErrorBanner,
  NoticeBanner,
  SfConfirmAction,
  SfGlassModal,
  StatusDot,
  type Tone,
} from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import { useRequestGuard } from "../hooks/useRequestGuard.ts";
import {
  CASE_KIND_ZH,
  CASE_SOURCE_ZH,
  FUNCTION_STATUS_META,
  labelSubject,
  MEMORY_KIND_ZH,
  SESSION_STATUS_META,
} from "../i18n-labels.ts";
import { formatIso } from "../utils/format.ts";
import { createEnterHandler } from "../utils/keyboard.ts";
import { FunctionDraftEditor } from "./bots/FunctionDraftEditor.tsx";

type Workbench = "entities" | "workshop";
type EntityView = "rack" | "contract" | "memory";
type ModalKey = "create" | "writer" | "delegation" | "import" | "export" | null;
type FnStatusFilter = "all" | "published" | "review" | "draft";

const FN_FILTER_CHIPS: ReadonlyArray<{ readonly value: FnStatusFilter; readonly label: string }> = [
  { value: "all", label: "全部" },
  { value: "published", label: "已发布" },
  { value: "review", label: "审阅中" },
  { value: "draft", label: "草稿" },
];

const CASE_KIND_OPTIONS: readonly SfSelectOption<"golden" | "negative">[] = [
  { value: "golden", label: "正例（希望保持的做法）", hint: "沉淀为黄金对照用例" },
  { value: "negative", label: "反例（必须避免的做法）", hint: "沉淀为反面警示用例" },
];

/** Compact status wording for dense instrument rows (the full label stays in the console head). */
const FN_STATUS_SHORT_ZH: Readonly<Record<string, string>> = {
  published: "已上线",
  review: "审阅中",
  draft: "草稿",
  blocked: "已熔断",
  deprecated: "已弃用",
  retired: "已退役",
};

const FIELD_LABEL: CSSProperties = {
  fontSize: 11,
  fontWeight: 600,
  color: "var(--sf-ink-3)",
  letterSpacing: "0.02em",
};

const FIELD_HINT: CSSProperties = {
  fontSize: 10.5,
  lineHeight: 1.5,
  color: "var(--sf-ink-3)",
};

const SECTION_TITLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  fontSize: 11,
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

const COMPACT_INPUT: CSSProperties = { padding: "4px 9px", fontSize: 12 };

const STACK: CSSProperties = { display: "flex", flexDirection: "column", gap: 7 };

function botCoord(index: number): string {
  return `BOT·${String(index + 1).padStart(2, "0")}`;
}

function clip(text: string, max: number): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function resolveFnStatus(status: string): { readonly label: string; readonly tone: Tone } {
  return {
    label: FN_STATUS_SHORT_ZH[status] ?? status,
    tone: FUNCTION_STATUS_META[status]?.tone ?? "neutral",
  };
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

function DeckEmpty(props: { readonly text: string }): ReactNode {
  return (
    <div
      className="sf-well"
      style={{ padding: "10px 12px", fontSize: 11.5, lineHeight: 1.6, color: "var(--sf-ink-3)" }}
    >
      {props.text}
    </div>
  );
}

export function BotsFunctionsPage(props: {
  /** Keep-Alive gate: while the tab is hidden no hidden-sub-view request runs. */
  readonly isActive?: boolean;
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
  const [fnDetail, setFnDetail] = useState<FunctionDetailDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // ── Loadout shelf query / filter ───────────────────────────────────────────
  const [fnQuery, setFnQuery] = useState<string>("");
  const [fnStatusFilter, setFnStatusFilter] = useState<FnStatusFilter>("all");
  const [fnShelfQuery, setFnShelfQuery] = useState<string>("");

  // ── Create BOT ─────────────────────────────────────────────────────────────
  const [newBotName, setNewBotName] = useState<string>("");
  const [newBotWhen, setNewBotWhen] = useState<string>("");
  const [newBotExpected, setNewBotExpected] = useState<string>("");
  const [newBotAvoid, setNewBotAvoid] = useState<string>("");
  const [creatingBot, setCreatingBot] = useState<boolean>(false);

  // ── Persona contract drafts ────────────────────────────────────────────────
  const [whenDraft, setWhenDraft] = useState<string>("");
  const [expectedDraft, setExpectedDraft] = useState<string>("");
  const [avoidDraft, setAvoidDraft] = useState<string>("");
  const [savingVersion, setSavingVersion] = useState<boolean>(false);
  const [freezing, setFreezing] = useState<boolean>(false);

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
      setExportedMd("");
      setAddingCase(false);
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

  const selectedFnBrief = useMemo(
    () => functions.find((f) => f.functionId === selectedFnId) ?? null,
    [functions, selectedFnId],
  );

  /** Re-hydrate the contract drafts only when the entity or its active version changes. */
  const contractKey = selectedBot
    ? `${selectedBot.botId}|${selectedBot.activeVersion}|${selectedBot.avoidFrozen ? "frozen" : "open"}`
    : "";

  useEffect(() => {
    if (!selectedBot) {
      setWhenDraft("");
      setExpectedDraft("");
      setAvoidDraft("");
      return;
    }
    setWhenDraft(selectedBot.currentVersion?.whenText ?? "");
    setExpectedDraft(selectedBot.currentVersion?.expectedText ?? "");
    setAvoidDraft(selectedBot.currentVersion?.avoidText ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by entity + active version
  }, [contractKey]);

  useEffect(() => {
    setWriterTargetSession("");
    setWriterReason("");
    setModal((prev) => (prev === "writer" ? null : prev));
  }, [selectedBotId]);

  useEffect(() => {
    // Only the `workshop` workbench renders the function console: never
    // pre-fetch a detail while the human is browsing BOT entities.
    if (workbench !== "workshop") return;
    if (selectedFnId) void loadFnDetail(selectedFnId);
    else setFnDetail(null);
  }, [workbench, selectedFnId, loadFnDetail]);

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
    if (!newBotName.trim()) return;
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
      setError({ code: res.code, message: `创建 BOT 实体失败：${res.message}` });
      return;
    }
    closeModal();
    setNewBotName("");
    setNewBotWhen("");
    setNewBotExpected("");
    setNewBotAvoid("");
    setWorkbench("entities");
    setNotice(`已创建 BOT 实体「${res.data.name}」`);
    await loadAll();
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
        ? `已保存「${res.data.name}」第 ${res.data.activeVersion} 版（红线封印态，未写入 Avoid 段）`
        : `已保存「${res.data.name}」第 ${res.data.activeVersion} 版`,
    );
    await loadAll();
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
    setNotice(`已永久冻结「${res.data.name}」的红线禁忌，此后只能追加式另立新实体`);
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
      setError({ code: "BOT_NOT_SELECTED", message: "请先在「BOT 实体与装备架」选择一只 BOT，再投影硬红线" });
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
      setError({ code: res.code, message: `投影硬红线失败：${res.message}` });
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
    setDelegationBusy(true);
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
    setModal("writer");
  };

  // ═══ Render ════════════════════════════════════════════════════════════════

  return (
    <div className="sf-deck-shell">
      {/* ═══ Optical Control Bar ════════════════════════════════════════════ */}
      <section className="sf-glass sf-deck-bar">
        <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0, flexWrap: "wrap" }}>
          <CoordTag tone="accent">BOT·ENTITY</CoordTag>
          <div className="sf-tabs" role="tablist" aria-label="BOT 与职能主工位">
            <button
              type="button"
              role="tab"
              className="sf-tab"
              aria-selected={workbench === "entities"}
              onClick={() => setWorkbench("entities")}
            >
              BOT 实体与装备架
              <span
                className="sf-mono"
                style={{
                  fontSize: 10.5,
                  fontWeight: 700,
                  padding: "1px 5px",
                  borderRadius: "var(--sf-r-micro)",
                  background: "var(--sf-zone-soft)",
                  color: "var(--sf-zone-accent)",
                }}
              >
                {bots.length}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              className="sf-tab"
              aria-selected={workbench === "workshop"}
              onClick={() => setWorkbench("workshop")}
            >
              职能工坊与修订
              <span
                className="sf-mono"
                style={{
                  fontSize: 10.5,
                  fontWeight: 700,
                  padding: "1px 5px",
                  borderRadius: "var(--sf-r-micro)",
                  background: "var(--sf-zone-soft)",
                  color: "var(--sf-zone-accent)",
                }}
              >
                {functions.length}
              </span>
            </button>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginLeft: "auto" }}>
          <button type="button" className="sf-btn sf-btn-sm" onClick={() => setModal("delegation")}>
            派工试算
          </button>
          <button type="button" className="sf-btn sf-btn-sm" onClick={() => setModal("import")}>
            导入技能包
          </button>
          <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" onClick={() => setModal("create")}>
            + 新建 BOT
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            disabled={loading}
            onClick={() => void handleRefreshAll()}
          >
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </section>

      {error && (
        <ErrorBanner code={error.code} message={error.message} onRetry={() => void handleRefreshAll()} />
      )}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      {/* ═══ Workstation 1 · BOT 实体与装备架 ═══════════════════════════════ */}
      {workbench === "entities" && (
        <section className="sf-glass sf-optic-stage sf-deck-grid sf-deck-grid--narrow">
          {/* Left · Living nameplate roster */}
          <aside className="sf-deck-col">
            <div className="sf-tech-head">
              <span className="sf-tech-code">{"// ROSTER"}</span>
              <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                在场 {activeBotCount} <span style={{ opacity: 0.45 }}>/</span> 共 {bots.length}
              </span>
            </div>
            <div className="sf-deck-scroll sf-pane-scroll">
              {loading && bots.length === 0 ? (
                <div style={{ padding: "12px 13px", fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                  正在加载 BOT 名录…
                </div>
              ) : bots.length === 0 ? (
                <div style={{ padding: "12px 13px" }}>
                  <DeckEmpty text="尚无 BOT 实体。点击右上角「+ 新建 BOT」建立第一只活体身份铭牌。" />
                </div>
              ) : (
                bots.map((bot, index) => {
                  const active = bot.botId === selectedBotId;
                  return (
                    <button
                      key={bot.botId}
                      type="button"
                      className="sf-entity-row"
                      data-active={active}
                      aria-current={active}
                      onClick={() => setSelectedBotId(bot.botId)}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <CoordTag tone={active ? "accent" : "neutral"}>{botCoord(index)}</CoordTag>
                        <StatusDot tone={bot.activeWriter ? "accent" : "ok"} />
                        <strong
                          style={{
                            fontSize: 12.5,
                            fontWeight: 650,
                            minWidth: 0,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          title={bot.name}
                        >
                          {bot.name}
                        </strong>
                      </div>
                      {(bot.isFlagship || bot.avoidFrozen || bot.activeWriter) && (
                        <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                          {bot.isFlagship && <Badge tone="accent">默认主脑</Badge>}
                          {bot.avoidFrozen && <Badge tone="warn">红线已封</Badge>}
                          {bot.activeWriter && <Badge tone="accent">持锁</Badge>}
                        </div>
                      )}
                      <div className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                        已装 {bot.mountedFunctions.length} 职能 · v{bot.activeVersion}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* Right · Focused living BOT console */}
          <div className="sf-deck-col">
            {!selectedBot ? (
              <div style={{ padding: "16px 14px" }}>
                <DeckEmpty text="左侧名录中尚无可用实体。建立 BOT 后即可在此装配职能、编写人格契约与查看共享经验。" />
              </div>
            ) : (
              <>
                <div className="sf-tech-head" style={{ flexWrap: "wrap", rowGap: 6 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flexWrap: "wrap" }}>
                    <StatusDot tone={selectedBot.activeWriter ? "accent" : "ok"} />
                    <strong style={{ fontSize: 13.5, fontWeight: 700 }}>{selectedBot.name}</strong>
                    <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                      v{selectedBot.activeVersion}
                    </span>
                    {selectedBot.isFlagship && <Badge tone="accent">默认主脑</Badge>}
                    {selectedBot.avoidFrozen && <Badge tone="warn">红线冻结</Badge>}
                    {selectedBot.activeWriter && (
                      <Badge tone="accent">单写锁 · {writerLeaseLabel}</Badge>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    {!selectedBot.isFlagship && (
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm"
                        onClick={() => void handleSetFlagship()}
                      >
                        设为默认主脑
                      </button>
                    )}
                    <button type="button" className="sf-btn sf-btn-sm" onClick={openWriterModal}>
                      写权管理
                    </button>
                    {!selectedBot.avoidFrozen && (
                      <SfConfirmAction
                        label="永久冻结红线"
                        confirmLabel="确认永久冻结"
                        busyLabel="冻结中…"
                        busy={freezing}
                        onConfirm={handleFreezeAvoid}
                        buttonStyle={{ padding: "3px 9px", fontSize: 11.5 }}
                      />
                    )}
                  </div>
                </div>

                {/* Flush sub-view bar */}
                <div className="sf-section-band" style={{ padding: "7px 12px" }}>
                  <div className="sf-chip-bar" role="tablist" aria-label="BOT 控制台子视图">
                    <button
                      type="button"
                      role="tab"
                      className="sf-chip"
                      aria-selected={entityView === "rack"}
                      data-active={entityView === "rack"}
                      onClick={() => setEntityView("rack")}
                    >
                      职能装备架
                      <span className="sf-mono" style={{ opacity: 0.7 }}>
                        {mountedFunctions.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      className="sf-chip"
                      aria-selected={entityView === "contract"}
                      data-active={entityView === "contract"}
                      onClick={() => setEntityView("contract")}
                    >
                      人格契约 DNA
                    </button>
                    <button
                      type="button"
                      role="tab"
                      className="sf-chip"
                      aria-selected={entityView === "memory"}
                      data-active={entityView === "memory"}
                      onClick={() => setEntityView("memory")}
                    >
                      会话与共享经验
                      <span className="sf-mono" style={{ opacity: 0.7 }}>
                        {botSessions.length + botMemories.length}
                      </span>
                    </button>
                  </div>
                </div>

                <div
                  className="sf-deck-scroll sf-pane-scroll"
                  style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 9 }}
                >
                  {/* ── Sub-view · 职能装备架 ─────────────────────────────── */}
                  {entityView === "rack" && (
                    <>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={SECTION_TITLE}>
                          已装配插槽 · {mountedFunctions.length} / {functions.length}
                        </span>
                        <span style={HAIRLINE_GROW} />
                        <span style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                          挂载变更实时同步 DSH 技能目录
                        </span>
                      </div>

                      {mountedFunctions.length === 0 ? (
                        <DeckEmpty text="当前装备架上没有任何职能。请从下方「职能补给库」挂载，为其安装可调用的标准技能。" />
                      ) : (
                        <div
                          style={{
                            display: "grid",
                            gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                            gap: 7,
                          }}
                        >
                          {mountedFunctions.map((fn) => {
                            const meta = resolveFnStatus(fn.status);
                            // True coverage needs `FunctionDetailDto`; fall back to the brief summary
                            // for slots whose detail is not the one currently loaded in the console.
                            const coveragePreview =
                              fnDetail && fnDetail.functionId === fn.functionId && fnDetail.covers.length > 0
                                ? clip(fnDetail.covers.slice(0, 3).join(" · "), 56)
                                : clip(fn.summary, 56);
                            return (
                              <div key={fn.functionId} className="sf-rack-slot" data-equipped="true">
                                <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                                  <strong
                                    style={{
                                      fontSize: 12,
                                      fontWeight: 650,
                                      minWidth: 0,
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                    }}
                                    title={fn.name}
                                  >
                                    {fn.name}
                                  </strong>
                                  <Badge tone="neutral">{fn.level}</Badge>
                                  <Badge tone={meta.tone}>{meta.label}</Badge>
                                </div>
                                <div
                                  style={{ fontSize: 10.5, lineHeight: 1.5, color: "var(--sf-ink-3)", minHeight: 30 }}
                                  title={fn.summary}
                                >
                                  {coveragePreview || "未填写职能摘要"}
                                </div>
                                <div style={{ display: "flex", alignItems: "center", gap: 4, justifyContent: "flex-end" }}>
                                  <span className="sf-mono" style={{ fontSize: 10, color: "var(--sf-ink-3)", marginRight: "auto" }}>
                                    v{fn.revision}
                                  </span>
                                  <button
                                    type="button"
                                    className="sf-btn sf-btn-sm sf-btn-ghost"
                                    onClick={() => focusFunctionInWorkshop(fn.functionId)}
                                  >
                                    去工坊
                                  </button>
                                  <button
                                    type="button"
                                    className="sf-btn sf-btn-sm"
                                    onClick={() => void handleToggleMount(fn.functionId, true)}
                                  >
                                    卸载
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 3 }}>
                        <span style={SECTION_TITLE}>职能补给库</span>
                        <span style={HAIRLINE_GROW} />
                        <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                          {filteredCatalog.length} / {functions.length}
                        </span>
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <input
                          className="sf-input"
                          style={{ flex: 1, minWidth: 170, ...COMPACT_INPUT }}
                          placeholder="按名称或职责筛选职能…"
                          value={fnQuery}
                          onChange={(e) => setFnQuery(e.target.value)}
                        />
                        <div className="sf-chip-bar">
                          {FN_FILTER_CHIPS.map((chip) => (
                            <button
                              key={chip.value}
                              type="button"
                              className="sf-chip"
                              data-active={fnStatusFilter === chip.value}
                              onClick={() => setFnStatusFilter(chip.value)}
                            >
                              {chip.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div style={{ display: "flex", flexDirection: "column" }}>
                        {filteredCatalog.length === 0 ? (
                          <DeckEmpty text="没有符合筛选条件的职能。换个关键词或把筛选切回「全部」。" />
                        ) : (
                          filteredCatalog.map((fn) => {
                            const mounted = mountedSet.has(fn.functionId);
                            const meta = resolveFnStatus(fn.status);
                            return (
                              <div
                                key={fn.functionId}
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  gap: 8,
                                  padding: "6px 2px",
                                  borderBottom: "1px solid var(--sf-hairline)",
                                  minWidth: 0,
                                }}
                              >
                                <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0, flex: 1 }}>
                                  <strong
                                    style={{
                                      fontSize: 12,
                                      fontWeight: 600,
                                      minWidth: 0,
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                    }}
                                    title={fn.name}
                                  >
                                    {fn.name}
                                  </strong>
                                  <Badge tone="neutral">{fn.level}</Badge>
                                  <Badge tone={meta.tone}>{meta.label}</Badge>
                                  {fn.unmountCount > 0 && (
                                    <span className="sf-mono" style={{ fontSize: 10, color: "var(--sf-warn)" }}>
                                      曾卸载 {fn.unmountCount} 次
                                    </span>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  className={`sf-btn sf-btn-sm ${mounted ? "" : "sf-btn-primary"}`}
                                  onClick={() => void handleToggleMount(fn.functionId, mounted)}
                                >
                                  {mounted ? "卸载" : "挂载"}
                                </button>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </>
                  )}

                  {/* ── Sub-view · 人格契约 DNA ───────────────────────────── */}
                  {entityView === "contract" && (
                    <>
                      {selectedBot.avoidFrozen && (
                        <div className="sf-alert-strip" data-tone="warn" role="status">
                          <strong style={{ fontSize: 11.5 }}>Avoid 段已进入封印态</strong>
                          <span style={{ fontSize: 11, lineHeight: 1.55, color: "var(--sf-ink-2)" }}>
                            红线已于 {formatIso(selectedBot.avoidFrozenAt, "minute")} 由{" "}
                            {selectedBot.avoidFrozenBy ? labelSubject("human", selectedBot.avoidFrozenBy) : "人类所有者"}{" "}
                            永久冻结，不可在此改写，也不会随本次保存回传。
                          </span>
                        </div>
                      )}

                      <div style={STACK}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-zone-accent)" }}>
                            01
                          </span>
                          <span style={FIELD_LABEL}>WHEN · 何时由该 BOT 出场</span>
                          <span style={HAIRLINE_GROW} />
                        </div>
                        <textarea
                          className="sf-textarea"
                          rows={4}
                          value={whenDraft}
                          onChange={(e) => setWhenDraft(e.target.value)}
                          disabled={savingVersion}
                          placeholder="例：当任务涉及项目里程碑拆解、跨工作线协调或需要对外统一口径时，由本 BOT 出面承接。"
                        />
                        <span style={FIELD_HINT}>触发条件越具体，派工试算时的匹配分越准。</span>
                      </div>

                      <div style={STACK}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-zone-accent)" }}>
                            02
                          </span>
                          <span style={FIELD_LABEL}>EXPECTED · 预期交付与工作标准</span>
                          <span style={HAIRLINE_GROW} />
                        </div>
                        <textarea
                          className="sf-textarea"
                          rows={4}
                          value={expectedDraft}
                          onChange={(e) => setExpectedDraft(e.target.value)}
                          disabled={savingVersion}
                          placeholder="例：交付必须包含可核验的验收口径与风险清单；先给方案骨架，再逐条推进，不以「已完成」替代证据。"
                        />
                        <span style={FIELD_HINT}>这段文字会同时进入该 BOT 的人格提示词与派工交接说明。</span>
                      </div>

                      <div style={STACK}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-danger)" }}>
                            03
                          </span>
                          <span style={{ ...FIELD_LABEL, color: selectedBot.avoidFrozen ? "var(--sf-warn)" : "var(--sf-ink-3)" }}>
                            AVOID · 硬拒绝红线{selectedBot.avoidFrozen ? "（封印锁定）" : ""}
                          </span>
                          <span style={HAIRLINE_GROW} />
                        </div>
                        <textarea
                          className="sf-textarea"
                          rows={4}
                          value={avoidDraft}
                          onChange={(e) => setAvoidDraft(e.target.value)}
                          disabled={selectedBot.avoidFrozen || savingVersion}
                          placeholder="例：绝不越界承接未授权的对外发布；绝不在缺少人工签字时变更职能验收标准。"
                        />
                        <span style={FIELD_HINT}>
                          {selectedBot.avoidFrozen
                            ? "封印后本条不可编辑，保存请求也会严格省略 avoidText 字段。"
                            : "冻结是单向的不可逆动作：请在冻结前确认红线已经写全。"}
                        </span>
                      </div>

                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          flexWrap: "wrap",
                          paddingTop: 8,
                          borderTop: "1px solid var(--sf-hairline)",
                        }}
                      >
                        <span style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                          保存将生成新的人格契约版本（当前 v{selectedBot.activeVersion}），历史版本只读保留。
                        </span>
                        <button
                          type="button"
                          className="sf-btn sf-btn-sm sf-btn-primary"
                          disabled={savingVersion}
                          onClick={() => void handleSaveBotVersion()}
                        >
                          {savingVersion ? "保存中…" : "保存新版本"}
                        </button>
                      </div>
                    </>
                  )}

                  {/* ── Sub-view · 会话与共享经验 ─────────────────────────── */}
                  {entityView === "memory" && (
                    <>
                      {botExtrasError && (
                        <ErrorBanner
                          code={botExtrasError.code}
                          message={botExtrasError.message}
                          onRetry={() => void loadBotExtras(selectedBot.botId)}
                        />
                      )}

                      <div className="sf-deck-grid--equal" style={{ flex: "none", gap: 0 }}>
                        {/* Left · Session ledger */}
                        <div className="sf-deck-col" style={{ gap: 6, paddingRight: 11 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <span style={SECTION_TITLE}>关联会话台账 · {botSessions.length}</span>
                            <span style={HAIRLINE_GROW} />
                            <button
                              type="button"
                              className="sf-btn sf-btn-sm sf-btn-ghost"
                              disabled={botExtrasLoading}
                              onClick={() => void loadBotExtras(selectedBot.botId)}
                            >
                              {botExtrasLoading ? "刷新中…" : "刷新"}
                            </button>
                          </div>

                          {botExtrasLoading && botSessions.length === 0 ? (
                            <span style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>正在加载会话台账…</span>
                          ) : botSessions.length === 0 ? (
                            <DeckEmpty
                              text={`该 BOT 暂无登记在册的会话。在 DSH 打开会话并绑定到「${selectedBot.name}」后会自动出现在这里。`}
                            />
                          ) : (
                            botSessions.map((sess) => {
                              const meta = resolveSessionStatus(sess.status);
                              return (
                                <div
                                  key={sess.sessionUid}
                                  style={{
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: 3,
                                    padding: "7px 9px",
                                    borderRadius: "var(--sf-r-ctrl)",
                                    background: "var(--sf-surface-subtle)",
                                    border: "1px solid var(--sf-hairline)",
                                    minWidth: 0,
                                  }}
                                >
                                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                                    <StatusDot tone={meta.tone} />
                                    <strong
                                      style={{
                                        fontSize: 11.5,
                                        fontWeight: 600,
                                        minWidth: 0,
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        whiteSpace: "nowrap",
                                      }}
                                      title={sess.title ?? sess.sessionId}
                                    >
                                      {sess.title?.trim() || `会话 ${sess.sessionId.slice(0, 12)}`}
                                    </strong>
                                    <Badge tone={meta.tone}>{meta.label}</Badge>
                                    <Badge tone={sess.projectKey ? "accent" : "neutral"}>
                                      {sess.projectKey ? `项目 · ${sess.projectKey}` : "未归属项目"}
                                    </Badge>
                                  </div>
                                  <span
                                    className="sf-mono"
                                    style={{
                                      fontSize: 10,
                                      color: "var(--sf-ink-3)",
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                    }}
                                    title={sess.cwd ?? undefined}
                                  >
                                    {sess.cwd ? `cwd · ${sess.cwd}` : "cwd · 未记录"}
                                  </span>
                                  <span className="sf-mono" style={{ fontSize: 10, color: "var(--sf-ink-3)" }}>
                                    最后活跃 {formatIso(sess.lastSeenAt ?? sess.openedAt, "short")}
                                  </span>
                                </div>
                              );
                            })
                          )}
                        </div>

                        {/* Right · Shared memories */}
                        <div className="sf-deck-col" style={{ gap: 6, paddingLeft: 11 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <span style={SECTION_TITLE}>共享经验 · {botMemories.length}</span>
                            <span style={HAIRLINE_GROW} />
                            <span style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>追加式写入，无需抢锁</span>
                          </div>

                          {botExtrasLoading && botMemories.length === 0 ? (
                            <span style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>正在加载共享经验…</span>
                          ) : botMemories.length === 0 ? (
                            <DeckEmpty
                              text={`该 BOT 暂未沉淀共享经验。任一属于「${selectedBot.name}」的会话写入记忆后会自动汇总于此，并对同 BOT 的其他会话可见。`}
                            />
                          ) : (
                            botMemories.map((mem) => {
                              const kindLabel = MEMORY_KIND_ZH[mem.kind] ?? mem.kind;
                              const excerpt = clip(mem.body, 150);
                              const originLabel = resolveMemoryOriginLabel(mem, sessionsLookupMap, selectedBot.name);
                              return (
                                <div
                                  key={mem.entryId}
                                  style={{
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: 4,
                                    padding: "7px 9px",
                                    borderRadius: "var(--sf-r-ctrl)",
                                    background: "var(--sf-surface-subtle)",
                                    border: "1px solid var(--sf-hairline)",
                                    minWidth: 0,
                                  }}
                                >
                                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                                    <Badge tone="accent">{kindLabel}</Badge>
                                    <strong
                                      style={{
                                        fontSize: 11.5,
                                        fontWeight: 600,
                                        minWidth: 0,
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        whiteSpace: "nowrap",
                                      }}
                                      title={mem.title}
                                    >
                                      {mem.title}
                                    </strong>
                                    {!mem.aiVisible && <Badge tone="warn">仅人类可见</Badge>}
                                  </div>
                                  <div style={{ fontSize: 11, lineHeight: 1.55, color: "var(--sf-ink-2)" }}>
                                    {excerpt || "（无正文摘要）"}
                                  </div>
                                  <div
                                    style={{
                                      display: "flex",
                                      alignItems: "center",
                                      gap: 6,
                                      flexWrap: "wrap",
                                      fontSize: 10,
                                      color: "var(--sf-ink-3)",
                                    }}
                                  >
                                    <span style={{ minWidth: 0 }}>{originLabel}</span>
                                    <span className="sf-mono">召回 {mem.accessCount} 次</span>
                                    <button
                                      type="button"
                                      className="sf-btn sf-btn-sm sf-btn-ghost"
                                      style={{ marginLeft: "auto", padding: "1px 7px", fontSize: 10.5 }}
                                      disabled={!onInspectProvenance}
                                      title="查看该条经验的两跳血缘出处"
                                      onClick={() => onInspectProvenance?.("memory", mem.entryId)}
                                    >
                                      两跳溯源
                                    </button>
                                  </div>
                                </div>
                              );
                            })
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </section>
      )}

      {/* ═══ Workstation 2 · 职能工坊与修订 ═════════════════════════════════ */}
      {workbench === "workshop" && (
        <section className="sf-glass sf-optic-stage sf-deck-grid sf-deck-grid--narrow">
          {/* Left · Function shelf */}
          <aside className="sf-deck-col">
            <div className="sf-tech-head">
              <span className="sf-tech-code">{"// FUNCTION.SHELF"}</span>
              <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                上线 {fnShelfGroups.published.length} <span style={{ opacity: 0.45 }}>/</span> 共 {functions.length}
              </span>
            </div>
            <div style={{ padding: "8px 10px", borderBottom: "1px solid var(--sf-hairline)", flexShrink: 0 }}>
              <input
                className="sf-input"
                style={{ width: "100%", ...COMPACT_INPUT }}
                placeholder="搜索职能名称或职责…"
                value={fnShelfQuery}
                onChange={(e) => setFnShelfQuery(e.target.value)}
              />
            </div>
            <div className="sf-deck-scroll sf-pane-scroll" style={{ padding: "6px 6px 10px" }}>
              {loading && functions.length === 0 ? (
                <div style={{ padding: "8px 7px", fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                  正在加载职能名录…
                </div>
              ) : functions.length === 0 ? (
                <div style={{ padding: "8px 4px" }}>
                  <DeckEmpty text="尚无职能条目。可点击右上角「导入技能包」把现成方法论直接解析为可挂载职能。" />
                </div>
              ) : (
                (
                  [
                    { key: "published", label: "已发布", items: fnShelfGroups.published },
                    { key: "review", label: "审阅中", items: fnShelfGroups.review },
                    { key: "other", label: "草稿与其他", items: fnShelfGroups.other },
                  ] as const
                ).map((group) => (
                  <div key={group.key} style={{ display: "flex", flexDirection: "column", gap: 1, marginBottom: 7 }}>
                    <div
                      className="sf-mono"
                      style={{
                        fontSize: 10,
                        fontWeight: 700,
                        letterSpacing: "0.05em",
                        color: "var(--sf-ink-3)",
                        padding: "3px 7px",
                      }}
                    >
                      {group.label} ({group.items.length})
                    </div>
                    {group.items.length === 0 ? (
                      <span style={{ fontSize: 10.5, color: "var(--sf-ink-3)", padding: "2px 7px" }}>
                        （暂无条目）
                      </span>
                    ) : (
                      group.items.map((fn) => {
                        const active = fn.functionId === selectedFnId;
                        const meta = resolveFnStatus(fn.status);
                        return (
                          <button
                            key={fn.functionId}
                            type="button"
                            className="sf-list-item"
                            data-active={active}
                            aria-current={active}
                            onClick={() => setSelectedFnId(fn.functionId)}
                            style={{ padding: "6px 8px" }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                              <strong
                                style={{
                                  fontSize: 11.5,
                                  fontWeight: active ? 650 : 550,
                                  minWidth: 0,
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                                title={fn.name}
                              >
                                {fn.name}
                              </strong>
                              <Badge tone="neutral">{fn.level}</Badge>
                              {fn.failureStreak > 0 && <StatusDot tone="danger" />}
                            </div>
                            <div
                              className="sf-mono"
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 6,
                                fontSize: 10,
                                color: "var(--sf-ink-3)",
                              }}
                            >
                              <span>v{fn.revision}</span>
                              <span style={{ opacity: 0.5 }}>·</span>
                              <span>{meta.label}</span>
                              {fn.mountedBotCount > 0 && (
                                <span style={{ marginLeft: "auto" }}>挂 {fn.mountedBotCount}</span>
                              )}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                ))
              )}
            </div>
          </aside>

          {/* Right · Function detail & revision workshop */}
          <div className="sf-deck-col">
            {!fnDetail ? (
              <div style={{ padding: "16px 14px" }}>
                <DeckEmpty text="左侧选择一项职能，即可在此查看覆盖边界、进入修订工坊、检视执行步骤与黄金/反面用例。" />
              </div>
            ) : (
              <>
                <div className="sf-tech-head" style={{ flexWrap: "wrap", rowGap: 6 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13.5, fontWeight: 700 }}>{fnDetail.name}</strong>
                    <Badge tone={FUNCTION_STATUS_META[fnDetail.status]?.tone ?? "neutral"}>
                      {FUNCTION_STATUS_META[fnDetail.status]?.label ?? fnDetail.status}
                    </Badge>
                    <Badge tone="neutral">成熟度 {fnDetail.level}</Badge>
                    <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                      v{fnDetail.revision}
                    </span>
                    {fnDetail.failureStreak > 0 && (
                      <Badge tone="danger">连败 {fnDetail.failureStreak}</Badge>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    {fnDetail.status !== "published" && (
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm sf-btn-primary"
                        onClick={() => void handleFnStatus("published")}
                      >
                        {fnDetail.status === "blocked" ? "解除熔断并上线" : "发布上线"}
                      </button>
                    )}
                    {fnDetail.status === "published" && (
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm"
                        onClick={() => void handleFnStatus("review")}
                      >
                        退回审阅
                      </button>
                    )}
                    <button
                      type="button"
                      className="sf-btn sf-btn-sm"
                      onClick={() => void handleExportPackage()}
                    >
                      导出技能包
                    </button>
                  </div>
                </div>

                <div
                  className="sf-deck-scroll sf-pane-scroll"
                  style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 10 }}
                >
                  {selectedFnBrief && (
                    <div
                      className="sf-mono"
                      style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 10, color: "var(--sf-ink-3)" }}
                    >
                      <span>曾挂 {selectedFnBrief.totalMountedEver} 只 BOT（当前 {selectedFnBrief.mountedBotCount}）</span>
                      <span>实战 {selectedFnBrief.executionCount} 次</span>
                      {selectedFnBrief.executionCount > 0 && (
                        <span style={{ color: "var(--sf-ok)" }}>
                          成功率 {Math.round((selectedFnBrief.successCount / selectedFnBrief.executionCount) * 100)}%
                        </span>
                      )}
                      <span style={{ color: selectedFnBrief.unmountCount > 0 ? "var(--sf-warn)" : undefined }}>
                        主动卸载 {selectedFnBrief.unmountCount} 次
                      </span>
                    </div>
                  )}

                  <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.6, color: "var(--sf-ink-2)" }}>
                    {fnDetail.summary}
                  </p>

                  {fnDetail.blockedReason && (
                    <div className="sf-alert-strip" data-tone="danger" role="alert">
                      <strong style={{ fontSize: 11.5 }}>连续失败自动熔断</strong>
                      <span style={{ fontSize: 11, lineHeight: 1.55, color: "var(--sf-ink-2)" }}>
                        {fnDetail.blockedReason}
                      </span>
                    </div>
                  )}

                  {/* Flush section 1 · Coverage boundary projection */}
                  <div className="sf-well" style={{ padding: "9px 11px", display: "flex", flexDirection: "column", gap: 7 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span style={SECTION_TITLE}>覆盖边界</span>
                      <span style={HAIRLINE_GROW} />
                      <span style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                        投影目标：{selectedBot ? selectedBot.name : "未选择 BOT"}
                      </span>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                      <span style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>覆盖</span>
                      {fnDetail.covers.length === 0 ? (
                        <span style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>尚未声明覆盖范围</span>
                      ) : (
                        fnDetail.covers.map((c) => (
                          <Badge key={c} tone="ok">
                            {c}
                          </Badge>
                        ))
                      )}
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 5, marginTop: 2 }}>
                      <span style={{ fontSize: 10.5, fontWeight: 600, color: "var(--sf-danger)" }}>
                        明确不管
                      </span>
                      <span style={HAIRLINE_GROW} />
                      <span style={{ fontSize: 10, color: "var(--sf-ink-3)" }}>
                        点击右侧可将该边界写入当前 BOT 的硬线
                      </span>
                    </div>

                    {fnDetail.doesNotCover.length === 0 ? (
                      <span style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                        尚未声明排除范围。建议为每项职能补齐「明确不管」，这是派工防越界的第一道护栏。
                      </span>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column" }}>
                        {fnDetail.doesNotCover.map((c) => (
                          <div
                            key={c}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 8,
                              padding: "3px 0",
                              borderBottom: "1px solid var(--sf-hairline)",
                              minWidth: 0,
                            }}
                          >
                            <span
                              style={{
                                fontSize: 11,
                                color: "var(--sf-ink-2)",
                                minWidth: 0,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                              title={c}
                            >
                              {c}
                            </span>
                            <button
                              type="button"
                              className="sf-btn sf-btn-sm"
                              disabled={!selectedBot}
                              title={
                                !selectedBot
                                  ? "请先选择一只 BOT"
                                  : selectedBot.avoidFrozen
                                    ? "该 BOT 红线已永久冻结，追加会被前置拦截"
                                    : `写入「${selectedBot.name}」的硬拒绝红线`
                              }
                              onClick={() => void handleProjectBoundaryToBot(c)}
                            >
                              转为当前 BOT 硬红线
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Flush section 2 · Embedded revision workshop */}
                  <FunctionDraftEditor
                    fnDetail={fnDetail}
                    allFunctions={functions}
                    onError={setError}
                    onNotice={setNotice}
                    onInspectProvenance={onInspectProvenance}
                    onReload={async (focusFnId) => {
                      const targetId = focusFnId || fnDetail.functionId;
                      setSelectedFnId(targetId);
                      await Promise.all([loadAll(), loadFnDetail(targetId)]);
                      onOverviewChanged?.();
                    }}
                  />

                  {/* Flush section 3a · Executable steps */}
                  <div className="sf-well" style={{ padding: "9px 11px", display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span style={SECTION_TITLE}>标准执行步骤 · {fnDetail.steps.length}</span>
                      <span style={HAIRLINE_GROW} />
                      <span className="sf-mono" style={{ fontSize: 10, color: "var(--sf-ink-3)" }}>
                        ordinal / instruction / acceptance
                      </span>
                    </div>
                    {fnDetail.steps.length === 0 ? (
                      <span style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                        尚未配置执行步骤。可在上方修订工坊起草新修订并逐条编排指令与验收口径。
                      </span>
                    ) : (
                      fnDetail.steps.map((step) => (
                        <div
                          key={step.stepId}
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            gap: 3,
                            padding: "6px 0",
                            borderTop: "1px solid var(--sf-hairline)",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <Badge tone="accent">第 {step.ordinal} 步</Badge>
                            <strong style={{ fontSize: 11.5, fontWeight: 600 }}>{step.title}</strong>
                            {step.evidenceRequired && <Badge tone="neutral">需留存实证</Badge>}
                          </div>
                          <div style={{ fontSize: 11, lineHeight: 1.55, color: "var(--sf-ink-2)" }}>
                            {step.instruction}
                          </div>
                          <div style={{ fontSize: 10.5, lineHeight: 1.5, color: "var(--sf-ok)" }}>
                            验收口径：{step.acceptance || "未填写"}
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  {/* Flush section 3b · Golden & negative calibration cases */}
                  <div className="sf-well" style={{ padding: "9px 11px", display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span style={SECTION_TITLE}>黄金与反面用例 · {fnDetail.cases.length}</span>
                      <span style={HAIRLINE_GROW} />
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm"
                        onClick={() => setAddingCase((v) => !v)}
                      >
                        {addingCase ? "取消" : "+ 添加用例"}
                      </button>
                    </div>

                    {addingCase && (
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                          padding: "9px 10px",
                          borderRadius: "var(--sf-r-ctrl)",
                          background: "var(--sf-surface)",
                          border: "1px solid var(--sf-accent-border)",
                          margin: "2px 0 4px",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <SfSelect
                            ariaLabel="校准用例类型"
                            value={caseKind}
                            options={CASE_KIND_OPTIONS}
                            onChange={setCaseKind}
                            style={{ minWidth: 190 }}
                          />
                          <input
                            className="sf-input"
                            style={{ flex: 1, minWidth: 170, ...COMPACT_INPUT }}
                            placeholder="用例标题（如：交付前必附验收清单）"
                            value={caseTitle}
                            onChange={(e) => setCaseTitle(e.target.value)}
                            onKeyDown={createEnterHandler(() => void handleAddCase(), {
                              guard: () => caseTitle.trim().length > 0,
                            })}
                          />
                        </div>
                        <input
                          className="sf-input"
                          style={COMPACT_INPUT}
                          placeholder="期望表现：希望它保持的做法"
                          value={caseExpected}
                          onChange={(e) => setCaseExpected(e.target.value)}
                        />
                        <input
                          className="sf-input"
                          style={COMPACT_INPUT}
                          placeholder="避免做法：必须避免的情况（可选）"
                          value={caseAvoid}
                          onChange={(e) => setCaseAvoid(e.target.value)}
                        />
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6 }}>
                          <button
                            type="button"
                            className="sf-btn sf-btn-sm sf-btn-ghost"
                            onClick={() => setAddingCase(false)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="sf-btn sf-btn-sm sf-btn-primary"
                            disabled={!caseTitle.trim()}
                            onClick={() => void handleAddCase()}
                          >
                            保存用例
                          </button>
                        </div>
                      </div>
                    )}

                    {fnDetail.cases.length === 0 ? (
                      <span style={{ fontSize: 11, lineHeight: 1.55, color: "var(--sf-ink-3)" }}>
                        尚无历史用例。全新领域会触发诚实冷启动提示；您在进化页的改后采纳、拒绝与对话标注都会自动沉淀为对照用例。
                      </span>
                    ) : (
                      fnDetail.cases.map((item) => (
                        <div
                          key={item.caseId}
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            gap: 3,
                            padding: "6px 0",
                            borderTop: "1px solid var(--sf-hairline)",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                            <Badge tone={item.kind === "negative" ? "danger" : "ok"}>
                              {CASE_KIND_ZH[item.kind] ?? item.kind}
                            </Badge>
                            <strong style={{ fontSize: 11.5, fontWeight: 600 }}>{item.title}</strong>
                            <span style={{ fontSize: 10, color: "var(--sf-ink-3)" }}>
                              来源：{CASE_SOURCE_ZH[item.sourceKind] ?? item.sourceKind}
                            </span>
                          </div>
                          {item.expectedBehavior && (
                            <div style={{ fontSize: 11, lineHeight: 1.5, color: "var(--sf-ink-2)" }}>
                              期望：{item.expectedBehavior}
                            </div>
                          )}
                          {item.avoidBehavior && (
                            <div style={{ fontSize: 11, lineHeight: 1.5, color: "var(--sf-danger)" }}>
                              避免：{item.avoidBehavior}
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        </section>
      )}

      {/* ═══ Centered Optical Modals ════════════════════════════════════════ */}
      <SfGlassModal
        open={modal === "create"}
        title="新建 BOT 实体"
        coord="BOT.NEW"
        subtitle="建立一只可被派工、可装配职能、可沉淀共享经验的活体身份"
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
              disabled={!newBotName.trim() || creatingBot}
              onClick={() => void handleCreateBot()}
            >
              {creatingBot ? "创建中…" : "确认创建"}
            </button>
          </>
        }
      >
        <label style={STACK}>
          <span style={FIELD_LABEL}>BOT 名称</span>
          <input
            className="sf-input"
            autoFocus
            placeholder="如：研发线负责人 / 独立盲审官"
            value={newBotName}
            onChange={(e) => setNewBotName(e.target.value)}
            onKeyDown={createEnterHandler(() => void handleCreateBot(), {
              guard: () => newBotName.trim().length > 0 && !creatingBot,
            })}
          />
          <span style={FIELD_HINT}>名称在同一范围内唯一，创建后即可装配职能与建立会话绑定。</span>
        </label>

        <label style={STACK}>
          <span style={FIELD_LABEL}>WHEN · 何时由它出场</span>
          <textarea
            className="sf-textarea"
            rows={3}
            placeholder="例：当任务涉及跨工作线协调与对外统一口径时，由本 BOT 出面承接。"
            value={newBotWhen}
            onChange={(e) => setNewBotWhen(e.target.value)}
          />
        </label>

        <label style={STACK}>
          <span style={FIELD_LABEL}>EXPECTED · 预期交付与工作标准</span>
          <textarea
            className="sf-textarea"
            rows={3}
            placeholder="例：先给方案骨架，再逐条推进；交付必须包含可核验的验收口径。"
            value={newBotExpected}
            onChange={(e) => setNewBotExpected(e.target.value)}
          />
        </label>

        <label style={STACK}>
          <span style={FIELD_LABEL}>AVOID · 硬拒绝红线</span>
          <textarea
            className="sf-textarea"
            rows={3}
            placeholder="例：绝不越界承接未授权的对外发布；绝不自行为验收标准签字。"
            value={newBotAvoid}
            onChange={(e) => setNewBotAvoid(e.target.value)}
          />
          <span style={FIELD_HINT}>红线可后续在「人格契约 DNA」中补写，一经永久冻结即不可再改。</span>
        </label>
      </SfGlassModal>

      <SfGlassModal
        open={modal === "writer" && selectedBot !== null}
        title="单写者写权控制"
        coord="WRITER.LEASE"
        subtitle={
          selectedBot
            ? `「${selectedBot.name}」的人格契约与职能装配由唯一会话持锁写入`
            : "选择一个 BOT 实体"
        }
        width={660}
        onClose={closeModal}
        footer={
          <>
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              disabled={writerBusy || !selectedBot?.activeWriter}
              onClick={() => void handleWriterTakeover("release")}
            >
              强制释放当前持锁
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm sf-btn-primary"
              disabled={writerBusy || !selectedBot?.activeWriter || !writerTargetSession.trim()}
              onClick={() => void handleWriterTransfer()}
            >
              {writerBusy ? "处理中…" : "平滑移交写权"}
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm sf-btn-danger"
              disabled={writerBusy || !writerTargetSession.trim()}
              onClick={() => void handleWriterTakeover("takeover")}
            >
              强制接管写权
            </button>
          </>
        }
      >
        <div className="sf-well" style={{ padding: "9px 11px", display: "flex", flexDirection: "column", gap: 5 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <StatusDot tone={selectedBot?.activeWriter ? "accent" : "neutral"} />
            <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--sf-ink-2)" }}>
              {selectedBot?.activeWriter ? "当前持锁会话" : "当前无会话持锁"}
            </span>
          </div>
          {selectedBot?.activeWriter ? (
            <>
              <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink)" }}>
                {writerLeaseLabel}
              </span>
              <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                获锁于 {formatIso(selectedBot.activeWriter.acquiredAt, "minute")} · 租约{" "}
                {selectedBot.activeWriter.expiresAt
                  ? `至 ${formatIso(selectedBot.activeWriter.expiresAt, "time")}`
                  : "无自动过期"}
              </span>
            </>
          ) : (
            <span style={{ fontSize: 11, lineHeight: 1.55, color: "var(--sf-ink-3)" }}>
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
          <span style={{ fontSize: 11, fontWeight: 600, color: "var(--sf-ink-2)" }}>三种操作的区别</span>
          <span style={{ fontSize: 10.5, lineHeight: 1.6, color: "var(--sf-ink-3)" }}>
            平滑移交：把写权从原会话转交目标会话，双方均在场时最安全。
            强制释放：解除原会话独占并标记为面板释放，适合原会话已失联时收权。
            强制接管：无视原持锁直接改写归属，用于紧急排障，全部计入审计。
          </span>
        </div>
      </SfGlassModal>

      <SfGlassModal
        open={modal === "delegation"}
        title="派工试算模拟器"
        coord="DELEGATION.PLAN"
        subtitle="按当前活跃 BOT 已装配职能与适用场景试算最佳人选，只试算、不真正派发"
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
              {delegationBusy ? "试算中…" : "试算最佳人选"}
            </button>
          </>
        }
      >
        <label style={STACK}>
          <span style={FIELD_LABEL}>任务描述</span>
          <textarea
            className="sf-textarea"
            rows={3}
            autoFocus
            placeholder="输入一个真实任务，例如：给 AI 漫剧第一集写分镜提示词并核查违禁词。Enter 试算 / Shift+Enter 换行"
            value={delegationTask}
            onChange={(e) => setDelegationTask(e.target.value)}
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
                  <StatusDot tone="ok" />
                  <strong style={{ fontSize: 12.5 }}>推荐人选：{delegationPlan.recommendedBot.name}</strong>
                  {delegationPlan.recommendedBot.isFlagship && <Badge tone="accent">默认主脑</Badge>}
                  <Badge tone="accent">匹配分 {delegationPlan.recommendedBot.score}</Badge>
                </div>
                <span style={{ fontSize: 11, lineHeight: 1.55, color: "var(--sf-ink-2)" }}>
                  命中理由：
                  {delegationPlan.recommendedBot.matchReasons.join(" · ") || "综合能力最匹配"}
                </span>
                {delegationPlan.mountedFunctions.length > 0 && (
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>将调用已装配职能</span>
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
                          <strong style={{ fontSize: 11.5 }}>{cand.name}</strong>
                          {isWinner && <Badge tone="ok">首选</Badge>}
                          <span style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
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
                  <span style={SECTION_TITLE}>交接说明 handoffPrompt</span>
                  <span style={HAIRLINE_GROW} />
                  <CopyButton
                    text={delegationPlan.handoffPrompt}
                    label="复制交接说明"
                    style={{ padding: "2px 8px", fontSize: 10.5 }}
                    onFallback={() => setNotice("剪贴板不可用，请手动选中交接说明复制。")}
                  />
                </div>
                <pre className="sf-pre sf-mono" style={{ maxHeight: 200 }}>
                  {delegationPlan.handoffPrompt}
                </pre>
              </div>
            </>
          ) : (
            <DeckEmpty text="当前没有匹配该任务的活跃 BOT。可先为 BOT 装配对应职能，或补充更具体的任务描述后重新试算。" />
          )
        ) : (
          <span style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
            试算结果将展示推荐 BOT、匹配分、命中理由、将调用的职能与候选评分对照。
          </span>
        )}
      </SfGlassModal>

      <SfGlassModal
        open={modal === "import"}
        title="导入技能包"
        coord="FUNCTION.IMPORT"
        subtitle="支持 SuperFish 职能包与标准 DSH SKILL.md：自动解析步骤、适用范围与边界护栏"
        width={760}
        onClose={closeModal}
        footer={
          <>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontSize: 11,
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
              {importBusy ? "导入中…" : "执行导入"}
            </button>
          </>
        }
      >
        <label style={STACK}>
          <span style={FIELD_LABEL}>技能包原文</span>
          <textarea
            className="sf-textarea sf-mono"
            rows={12}
            autoFocus
            style={{ fontSize: 11.5, lineHeight: 1.6 }}
            placeholder={"---\nname: super-agent-pm\ndescription: 通用大型项目总控与多智能体编排\n---\n\n# 核心工作流程\n..."}
            value={importRaw}
            onChange={(e) => setImportRaw(e.target.value)}
          />
          <span style={FIELD_HINT}>
            解析会抽取职能名称、正文、执行步骤与覆盖边界；正式上线仍需人类所有者签字确认。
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
        <pre className="sf-pre sf-mono" style={{ maxHeight: "56vh" }}>
          {exportedMd}
        </pre>
        <span style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
          复制后可直接在另一台设备或另一个工作区通过「导入技能包」还原同一职能。
        </span>
      </SfGlassModal>
    </div>
  );
}
