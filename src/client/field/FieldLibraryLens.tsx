/**
 * 「项目资料」 lens — the project's real reference library (`src/client/field/FieldLibraryLens.tsx`).
 *
 * Carries all five real abilities through `/superfish/api/library*`:
 *  1. list + versions (`GET /library?projectId=`, `GET /library/history?id=`)
 *  2. source reference + verification (`GET /library/source?id=`, refState)
 *  3. sharing / per-session grants (`POST /library {action:'share'|'grant'}`)
 *  4. project credential links (kind === 'credential' is a global-credential reference only:
 *     metadata + 「全局凭据 · 仅引用」+ per-session grant + read audit; open the global
 *     credential shelf through `onOpenCredentials` (top 「记忆」→「密码与凭证」), link/unlink via
 *     `{action:'link'|'unlink'}`, never reveal plaintext, never jump to the retired settings path)
 *  5. pending intake queue (accept / ignore via real actions; only leaves the queue after success)
 * Rendered as paper cards + an A3 `InspectionPanel` (never a nested modal).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { SfButton, SfInput } from "../components/ui/index.ts";
import {
  SfBookIcon,
  SfFileIcon,
  SfFolderIcon,
  SfLinkIcon,
  SfLockIcon,
  SfPlusIcon,
  SfRefreshIcon,
} from "../components/ui/icons.ts";
import { SfLoading } from "../components/SfLoading.tsx";
import { InspectionPanel, type InspectionTab } from "../components/scenes/index.ts";
import { UI_RESHAPE_ART_URLS } from "../agent/home/portrait/assets/manifest.ts";
import {
  fieldErrorText,
  fieldErrorCode,
  getLibraryHistory,
  getLibraryReads,
  getLibrarySnapshot,
  getLibrarySource,
  mutateLibrary,
} from "./fieldApi.ts";
import { formatDateTime, libraryKindLabel, libraryStateLabel, refStateLabel } from "./fieldModel.ts";
import { FieldLibraryEditorDialog, FieldLinkCredentialDialog, buildLibrarySavePayload } from "./FieldLibraryDialogs.tsx";
import type {
  FieldLibraryEditorDraft,
  FieldSpaceActions,
  LibraryItem,
  LibraryMutation,
  LibrarySnapshot,
  SpaceLocalState,
} from "./types.ts";
import type { LibraryReader } from "../../domain/library.ts";

export interface FieldLibraryLensProps {
  readonly projectId: string;
  readonly projectName: string;
  readonly isActive: boolean;
  readonly openSession?: (sessionIdOrUid: string) => void;
  /** 打开全局凭据库（顶部「记忆」→「密码与凭证」）；缺省时用 onNotice 如实提示入口。 */
  readonly onOpenCredentials?: () => void;
  readonly onNotice: (tone: "ok" | "error", message: string) => void;
  readonly onPendingCount?: (count: number) => void;
  /** Page-level per-space local state (holds the lifted editor draft + credential grant selection). */
  readonly local: SpaceLocalState;
  readonly actions: FieldSpaceActions;
  /** True while a page-level confirm dialog is open so only one SfDialog is mounted at a time. */
  readonly suspendModals?: boolean;
  /** 外部深链定位：进入「项目资料」后直接打开该资料详情（优先 id，其次标题兜底）。 */
  readonly focusItemId?: string | null;
  readonly focusItemTitle?: string | null;
}

type StateFilter = "all" | LibraryItem["state"];
const STATE_FILTERS: readonly { readonly id: StateFilter; readonly label: string }[] = [
  { id: "all", label: "全部" },
  { id: "active", label: "使用中" },
  { id: "pending", label: "待确认收录" },
  { id: "archived", label: "已归档" },
  { id: "ignored", label: "已忽略" },
];

const OK_TEXT: Readonly<Record<LibraryMutation["action"], string>> = {
  save: "已保存资料",
  accept: "已确认收录",
  ignore: "已忽略这份资料",
  archive: "已归档",
  restore: "已恢复",
  link: "已关联到本现场",
  unlink: "已解除关联",
  share: "已共享给本现场成员",
  grant: "已更新会话授权",
  rotate: "已更新原凭据",
  delete: "已删除凭据",
};

function stateTone(state: LibraryItem["state"]): "emerald" | "gold" | "plain" | "coral" {
  if (state === "active") return "emerald";
  if (state === "pending") return "gold";
  if (state === "ignored") return "coral";
  return "plain";
}

function kindGlyph(kind: string): ReactElement {
  switch (kind) {
    case "credential":
      return <SfLockIcon size={16} strokeWidth={1.5} />;
    case "link":
      return <SfLinkIcon size={16} strokeWidth={1.5} />;
    case "workspace":
      return <SfFolderIcon size={16} strokeWidth={1.5} />;
    case "note":
      return <SfBookIcon size={16} strokeWidth={1.5} />;
    default:
      return <SfFileIcon size={16} strokeWidth={1.5} />;
  }
}

interface PanelAsync<T> {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly data: T | null;
  readonly error: string | null;
}

const IDLE = { status: "idle", data: null, error: null } as const;

/** Full credential-reader identity: a sessionUid alone never identifies a membership or BOT. */
interface GrantTriple {
  readonly sessionUid: string;
  readonly botId: string;
  readonly membershipId: string;
}

/**
 * A lifted grant draft is still stored in `SpaceLocalState.grantSelectionByItem` (a string[]
 * per item), so its version and member identities are encoded into opaque tokens. The first
 * token binds the item version; the rest bind the complete reader triple. A draft is only
 * honoured while its version equals the current item.version and every triple still exists,
 * so a stale selection can never be replayed against a newer server version.
 */
interface GrantDraft {
  readonly version: number;
  readonly selected: readonly GrantTriple[];
}

const GRANT_DRAFT_PREFIX = "sf-grant-draft/v1:";
const GRANT_MEMBER_PREFIX = "sf-grant-member/v1:";

function tripleOf(reader: GrantTriple): GrantTriple {
  return { sessionUid: reader.sessionUid, botId: reader.botId, membershipId: reader.membershipId };
}

function tripleKey(triple: GrantTriple): string {
  return JSON.stringify([triple.membershipId, triple.sessionUid, triple.botId]);
}

function encodeGrantDraft(version: number, selected: readonly GrantTriple[]): readonly string[] {
  return [
    `${GRANT_DRAFT_PREFIX}${version}`,
    ...selected.map((triple) => `${GRANT_MEMBER_PREFIX}${encodeURIComponent(tripleKey(triple))}`),
  ];
}

function decodeGrantDraft(tokens: readonly string[] | undefined): GrantDraft | null {
  if (!tokens || tokens.length === 0) return null;
  const header = tokens[0];
  if (!header || !header.startsWith(GRANT_DRAFT_PREFIX)) return null;
  const version = Number(header.slice(GRANT_DRAFT_PREFIX.length));
  if (!Number.isInteger(version) || version < 0) return null;
  const selected: GrantTriple[] = [];
  const seen = new Set<string>();
  for (const token of tokens.slice(1)) {
    if (!token.startsWith(GRANT_MEMBER_PREFIX)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(decodeURIComponent(token.slice(GRANT_MEMBER_PREFIX.length)));
    } catch {
      return null;
    }
    if (!Array.isArray(parsed) || parsed.length !== 3 || !parsed.every((part) => typeof part === "string")) return null;
    const [membershipId, sessionUid, botId] = parsed as [string, string, string];
    const key = tripleKey({ membershipId, sessionUid, botId });
    if (seen.has(key)) return null;
    seen.add(key);
    selected.push({ membershipId, sessionUid, botId });
  }
  return { version, selected };
}

function sameTripleSet(a: readonly GrantTriple[], b: readonly GrantTriple[]): boolean {
  const left = [...new Set(a.map(tripleKey))].sort();
  const right = [...new Set(b.map(tripleKey))].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Real baseline: shared=true means every current project member; otherwise only readers whose
 * complete triple still matches a current member. Same-uid replacement is never inherited.
 */
function grantBaselineFor(
  members: readonly (GrantTriple & { readonly projectId?: string })[],
  link: LibraryItem["links"][number] | null,
): GrantTriple[] {
  if (!link) return [];
  if (link.shared === true) return members.map(tripleOf);
  return members
    .filter((member) => link.readers.some((reader) =>
      reader.sessionUid === member.sessionUid
      && reader.botId === member.botId
      && reader.membershipId === member.membershipId))
    .map(tripleOf);
}

export function FieldLibraryLens(props: FieldLibraryLensProps): ReactElement {
  const { projectId, projectName, isActive, local, actions } = props;
  const [snapshot, setSnapshot] = useState<LibrarySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [stateFilter, setStateFilter] = useState<StateFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [panelTab, setPanelTab] = useState<string>("detail");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [grantStaleNote, setGrantStaleNote] = useState<{ readonly itemId: string; readonly message: string } | null>(null);
  const [historyState, setHistoryState] = useState<PanelAsync<LibraryItem[]>>(IDLE);
  const [sourceState, setSourceState] = useState<PanelAsync<{ title: string; text: string; truncated: boolean }>>(IDLE);
  const [readsState, setReadsState] = useState<PanelAsync<Array<{ actor: string; at: string }>>>(IDLE);
  const pendingRef = useRef(props.onPendingCount);
  pendingRef.current = props.onPendingCount;
  const noticeRef = useRef(props.onNotice);
  noticeRef.current = props.onNotice;
  const historyReqRef = useRef(0);
  const sourceReqRef = useRef(0);
  const handledFocusRef = useRef<string | null>(null);

  const load = useCallback(
    async (silent = false): Promise<void> => {
      if (!silent) setLoading(true);
      setLoadError(null);
      try {
        const snap = await getLibrarySnapshot(projectId);
        setSnapshot(snap);
        pendingRef.current?.(snap.items.filter((item) => item.state === "pending").length);
      } catch (cause) {
        setLoadError(fieldErrorText(cause));
      } finally {
        setLoading(false);
      }
    },
    [projectId],
  );

  useEffect(() => {
    setSnapshot(null);
    setSelectedId(null);
    setStateFilter("all");
    setQuery("");
    setPanelError(null);
    setHistoryState(IDLE);
    setSourceState(IDLE);
    setReadsState(IDLE);
    setGrantStaleNote(null);
    handledFocusRef.current = null;
    void load();
  }, [load]);

  const items = snapshot?.items ?? [];
  const selectedItem = useMemo(() => (selectedId ? items.find((item) => item.id === selectedId) ?? null : null), [items, selectedId]);
  const pendingItems = useMemo(() => items.filter((item) => item.state === "pending"), [items]);

  // Close the side panel when the selected item is no longer in the snapshot.
  useEffect(() => {
    if (selectedId && snapshot && !snapshot.items.some((item) => item.id === selectedId)) {
      setSelectedId(null);
    }
  }, [selectedId, snapshot]);

  // Deep-link focus: open the exact item once this project's snapshot has loaded. Title is only a fallback.
  useEffect(() => {
    const focusId = props.focusItemId?.trim() ?? "";
    const focusTitle = props.focusItemTitle ?? "";
    if (!focusId && !focusTitle) return;
    const key = `${focusId}\u0000${focusTitle}`;
    if (!snapshot || handledFocusRef.current === key) return;
    const byId = focusId ? snapshot.items.find((item) => item.id === focusId) : undefined;
    const byTitle = !byId && focusTitle ? snapshot.items.find((item) => item.title === focusTitle) : undefined;
    const target = byId ?? byTitle;
    if (!target) {
      handledFocusRef.current = key;
      noticeRef.current("error", `资料「${focusTitle || focusId}」未在「${projectName}」中找到，已停在项目资料列表。`);
      return;
    }
    handledFocusRef.current = key;
    setStateFilter("all");
    setSelectedId(target.id);
  }, [props.focusItemId, props.focusItemTitle, snapshot]);

  // Reset panel-local transient state whenever another item is opened; invalidate in-flight loads.
  useEffect(() => {
    historyReqRef.current += 1;
    sourceReqRef.current += 1;
    setPanelTab("detail");
    setPanelError(null);
    setHistoryState(IDLE);
    setSourceState(IDLE);
    setReadsState(IDLE);
  }, [selectedId]);

  // Lazy-load version history when its tab becomes visible. The request token (not an effect
  // cleanup) guards against stale responses, because entering "loading" re-runs this effect.
  useEffect(() => {
    if (!selectedItem || panelTab !== "history" || historyState.status !== "idle") return;
    const req = ++historyReqRef.current;
    setHistoryState({ status: "loading", data: null, error: null });
    void getLibraryHistory(selectedItem.id).then(
      (rows) => {
        if (historyReqRef.current === req) setHistoryState({ status: "ready", data: rows, error: null });
      },
      (cause) => {
        if (historyReqRef.current === req) setHistoryState({ status: "error", data: null, error: fieldErrorText(cause) });
      },
    );
  }, [selectedItem, panelTab, historyState.status]);

  // Lazy-load source content (never for credentials).
  useEffect(() => {
    if (!selectedItem || panelTab !== "source" || selectedItem.kind === "credential" || sourceState.status !== "idle") return;
    const req = ++sourceReqRef.current;
    setSourceState({ status: "loading", data: null, error: null });
    void getLibrarySource(selectedItem.id).then(
      (data) => {
        if (sourceReqRef.current === req) setSourceState({ status: "ready", data, error: null });
      },
      (cause) => {
        if (sourceReqRef.current === req) setSourceState({ status: "error", data: null, error: fieldErrorText(cause) });
      },
    );
  }, [selectedItem, panelTab, sourceState.status]);

  const runMutation = async (
    action: LibraryMutation["action"],
    item: LibraryItem,
    extra: Partial<LibraryMutation> = {},
    okMessage?: string,
    onSuccess?: () => void,
  ): Promise<boolean> => {
    if (busyAction) return false;
    setBusyAction(`${action}:${item.id}`);
    setPanelError(null);
    try {
      await mutateLibrary({ action, projectId, id: item.id, version: item.version, ...extra });
      onSuccess?.();
      await load(true);
      noticeRef.current("ok", okMessage ?? OK_TEXT[action]);
      return true;
    } catch (cause) {
      const msg = fieldErrorText(cause);
      setPanelError(msg);
      noticeRef.current("error", msg);
      // Another entry advanced the item: reload so the stale local draft is invalidated
      // with a visible re-confirm prompt instead of being replayed against the new version.
      if (fieldErrorCode(cause) === "LIBRARY_STALE") await load(true);
      return false;
    } finally {
      setBusyAction(null);
    }
  };

  const loadReads = async (item: LibraryItem): Promise<void> => {
    setReadsState({ status: "loading", data: null, error: null });
    try {
      const rows = await getLibraryReads(item.id);
      setReadsState({ status: "ready", data: rows, error: null });
    } catch (cause) {
      setReadsState({ status: "error", data: null, error: fieldErrorText(cause) });
    }
  };

  // 凭据的明文、新建、更换与归档只属于全局凭据库（顶部「记忆」→「密码与凭证」）。
  // 现场只引用、按会话授权与读取审计：有回调时交给壳打开全局凭据库，缺省时如实提示入口，
  // 绝不回退到已撤销的旧设置跳转路径。
  const openGlobalCredentials = (opts?: { readonly closeLinkDialog?: boolean }): void => {
    if (opts?.closeLinkDialog) setLinkOpen(false);
    if (props.onOpenCredentials) {
      props.onOpenCredentials();
      return;
    }
    noticeRef.current("error", "请到顶部「记忆」→「密码与凭证」打开全局凭据库。");
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (stateFilter !== "all" && item.state !== stateFilter) return false;
      if (!q) return true;
      return [item.title, item.location, item.account, item.note, item.environment].some((text) =>
        (text || "").toLowerCase().includes(q),
      );
    });
  }, [items, stateFilter, query]);

  const countOf = (filter: StateFilter): number => (filter === "all" ? items.length : items.filter((item) => item.state === filter).length);

  const panelTabs: readonly InspectionTab[] = selectedItem
    ? [
        { id: "detail", label: "详情" },
        { id: "history", label: "版本" },
        { id: "source", label: selectedItem.kind === "credential" ? "读取记录" : "来源" },
      ]
    : [{ id: "detail", label: "详情" }];

  const projectLink = selectedItem ? selectedItem.links.find((link) => link.projectId === projectId) ?? null : null;
  // Active credentials have no in-field mutations (no edit/archive/history): the global shelf owns them.
  // Hide the empty 「可以做的事」 block for them; pending/archived/ordinary materials keep their actions.
  const canShowActions =
    selectedItem !== null &&
    (selectedItem.state === "pending" ||
      (selectedItem.state === "active" && selectedItem.kind !== "credential") ||
      selectedItem.state === "archived" ||
      selectedItem.state === "ignored");
  const members = useMemo(
    () => (snapshot?.members ?? []).filter((member) => member.projectId === projectId),
    [snapshot, projectId],
  );
  const memberName = (reader: LibraryReader): string => {
    const hit = members.find((m) => m.sessionUid === reader.sessionUid
      && m.botId === reader.botId
      && m.membershipId === reader.membershipId);
    return hit ? hit.name : reader.sessionUid;
  };

  // Invalidate lifted grant drafts whose bound item.version no longer matches the server snapshot,
  // whose full member triple disappeared (same-uid replacement is a different grantee), or that
  // are no longer a change from the real baseline. The notice asks the user to confirm again.
  useEffect(() => {
    if (!snapshot) return;
    const snapshotMembers = snapshot.members.filter((member) => member.projectId === projectId);
    const currentKeys = new Set(snapshotMembers.map((member) => tripleKey(tripleOf(member))));
    const stale: Array<{ readonly id: string; readonly message: string }> = [];
    let nextMap: Record<string, readonly string[]> | null = null;
    for (const [id, raw] of Object.entries(local.grantSelectionByItem)) {
      const item = snapshot.items.find((entry) => entry.id === id);
      if (!item) {
        // The item left this project (for example unlinked): its draft must not keep the leave guard dirty.
        if (!nextMap) nextMap = { ...local.grantSelectionByItem };
        delete nextMap[id];
        continue;
      }
      const draft = decodeGrantDraft(raw);
      const link = item.links.find((entry) => entry.projectId === projectId) ?? null;
      let remove = false;
      if (!draft) {
        remove = true;
        stale.push({
          id,
          message: `「${item.title}」的会话授权草稿无法识别，已作废，请重新确认授权名单后再保存。`,
        });
      } else if (draft.version !== item.version) {
        remove = true;
        stale.push({
          id,
          message: `「${item.title}」已更新到 v${item.version}，之前的授权草稿（基于 v${draft.version}）已作废，请重新确认授权名单后再保存。`,
        });
      } else if (!draft.selected.every((triple) => currentKeys.has(tripleKey(triple)))) {
        remove = true;
        stale.push({
          id,
          message: `「${item.title}」的成员或会话绑定已变化，之前的授权草稿已作废，请重新确认授权名单后再保存。`,
        });
      } else if (item.kind !== "credential" || item.state !== "active") {
        remove = true;
      } else if (sameTripleSet(draft.selected, grantBaselineFor(snapshotMembers, link))) {
        remove = true;
      }
      if (remove) {
        if (!nextMap) nextMap = { ...local.grantSelectionByItem };
        delete nextMap[id];
      }
    }
    if (nextMap) actions.patchLocal({ grantSelectionByItem: nextMap });
    const first = stale[0];
    if (first) {
      setGrantStaleNote({ itemId: first.id, message: first.message });
      for (const entry of stale) noticeRef.current("error", entry.message);
    }
  }, [snapshot, projectId, local.grantSelectionByItem, actions]);

  // Credential grant selection is a draft bound to the item's version and full reader triples:
  // lifted into the page-level per-space state so a lens or space switch never silently drops
  // half-checked readers. Baseline = the real saved readers list, except a project-shared link
  // (shared === true): that means 全员可读 (every project member session can read the credential),
  // so its effective baseline is every project member — never "无人授权".
  const projectShared = projectLink?.shared === true;
  const grantBaseline: readonly GrantTriple[] = selectedItem ? grantBaselineFor(members, projectLink) : [];
  const grantDraftRaw = selectedItem ? local.grantSelectionByItem[selectedItem.id] : undefined;
  const decodedGrantDraft = decodeGrantDraft(grantDraftRaw);
  const memberTripleKeys = new Set(members.map((member) => tripleKey(tripleOf(member))));
  const grantDraftValid =
    selectedItem !== null
    && decodedGrantDraft !== null
    && decodedGrantDraft.version === selectedItem.version
    && decodedGrantDraft.selected.every((triple) => memberTripleKeys.has(tripleKey(triple)));
  const grantDraftChanged = grantDraftValid && !sameTripleSet(decodedGrantDraft.selected, grantBaseline);
  const grantSelected: readonly GrantTriple[] = grantDraftValid ? decodedGrantDraft.selected : grantBaseline;
  const grantSelectedKeys = new Set(grantSelected.map(tripleKey));
  const grantHasDraft = grantDraftChanged;

  const clearGrantDraft = (id: string, message?: string): void => {
    actions.patchLocal((prev) => {
      if (!(id in prev.grantSelectionByItem)) return {};
      const next = { ...prev.grantSelectionByItem };
      delete next[id];
      return { grantSelectionByItem: next };
    });
    if (message) {
      setGrantStaleNote({ itemId: id, message });
      noticeRef.current("error", message);
    }
  };

  const submitGrant = async (item: LibraryItem): Promise<void> => {
    if (busyAction) return;
    const draft = decodeGrantDraft(local.grantSelectionByItem[item.id]);
    // 初始名单（含 shared=true 的全员基线）尚未改动时不提交：直接保存会与默认勾选形成误收窄。
    if (!draft) return;
    if (draft.version !== item.version) {
      clearGrantDraft(
        item.id,
        `「${item.title}」已更新到 v${item.version}，之前的授权草稿（基于 v${draft.version}）已作废，请重新确认授权名单后再保存。`,
      );
      return;
    }
    const currentKeys = new Set(members.map((member) => tripleKey(tripleOf(member))));
    if (!draft.selected.every((triple) => currentKeys.has(tripleKey(triple)))) {
      clearGrantDraft(
        item.id,
        `「${item.title}」的成员或会话绑定已变化，之前的授权草稿已作废，请重新确认授权名单后再保存。`,
      );
      return;
    }
    if (sameTripleSet(draft.selected, grantBaseline)) {
      clearGrantDraft(item.id);
      return;
    }
    const selectedKeys = new Set(draft.selected.map(tripleKey));
    const readers: LibraryReader[] = members
      .filter((member) => selectedKeys.has(tripleKey(tripleOf(member))))
      .map((member) => ({ sessionUid: member.sessionUid, botId: member.botId, membershipId: member.membershipId }));
    const submittedTokens = local.grantSelectionByItem[item.id];
    const ok = await runMutation(
      "grant",
      item,
      // Bind the request itself to the draft version: never borrow a newer snapshot's version.
      { readers, version: draft.version },
      readers.length > 0 ? `已授权给 ${readers.length} 个会话` : "已清空该凭据的会话授权",
      () => {
        actions.patchLocal((prev) => {
          if (prev.grantSelectionByItem[item.id] !== submittedTokens) return {};
          const next = { ...prev.grantSelectionByItem };
          delete next[item.id];
          return { grantSelectionByItem: next };
        });
      },
    );
    void ok;
  };

  // ── controlled material editor (draft lives in SpaceLocalState.libraryEditor) ───────────────
  const openEditorNew = (): void => {
    setEditorError(null);
    actions.patchLocal({
      libraryEditor: { mode: "new", itemId: null, kind: "document", title: "", location: "", note: "", environment: "" },
    });
  };

  const openEditorEdit = (item: LibraryItem): void => {
    // Real backend only allows saving active materials; archived/ignored rows must be restored first.
    if (item.state !== "active" || item.kind === "credential") return;
    setEditorError(null);
    actions.patchLocal({
      libraryEditor: {
        mode: "edit",
        itemId: item.id,
        kind: item.kind,
        title: item.title,
        location: item.ref ? item.currentLocation ?? item.location : item.location,
        note: item.note,
        environment: item.environment,
      },
    });
  };

  const patchEditor = (patch: Partial<FieldLibraryEditorDraft>): void => {
    actions.patchLocal((prev) => (prev.libraryEditor ? { libraryEditor: { ...prev.libraryEditor, ...patch } } : {}));
  };

  const closeEditor = (): void => {
    if (editorBusy) return;
    setEditorError(null);
    actions.patchLocal({ libraryEditor: null });
  };

  const submitEditor = async (): Promise<void> => {
    const draft = local.libraryEditor;
    if (!draft || editorBusy) return;
    const src = draft.mode === "edit" && draft.itemId ? items.find((item) => item.id === draft.itemId) ?? null : null;
    if (draft.mode === "edit" && !src) {
      setEditorError("这份资料已不在当前列表，请刷新后重试。");
      return;
    }
    if (draft.mode === "edit" && src && src.state !== "active") {
      setEditorError("只有使用中的资料可以编辑，请先恢复。");
      return;
    }
    const built = buildLibrarySavePayload(draft, src);
    if ("error" in built) {
      setEditorError(built.error);
      return;
    }
    setEditorBusy(true);
    setEditorError(null);
    try {
      const body: LibraryMutation =
        draft.mode === "edit" && src
          ? { action: "save", projectId, id: src.id, version: src.version, input: built.input }
          : { action: "save", projectId, input: built.input };
      const res = await mutateLibrary(body);
      actions.patchLocal((prev) => (prev.libraryEditor ? { libraryEditor: null } : {}));
      noticeRef.current("ok", draft.mode === "edit" ? "已保存资料修改" : "已保存新资料");
      await load(true);
      if (res && res.id) setSelectedId(res.id);
    } catch (cause) {
      setEditorError(fieldErrorText(cause));
    } finally {
      setEditorBusy(false);
    }
  };

  return (
    <section className="sf-field-lib" aria-label="项目资料" data-files-space={projectId}>
      <div className="sf-field-lib-top">
        <div className="sf-field-lib-title-row">
          <h2 className="sf-field-gallery-title">项目资料</h2>
          <span className="sf-field-gallery-sub">
            {snapshot ? `${items.length} 份资料` : "正在读取资料"} · 只属于「{projectName}」现场 · 与成果作品分开存放
          </span>
        </div>
        <div className="sf-field-lib-actions">
          <SfButton
            id="field-lib-link-btn"
            size="sm"
            variant="secondary"
            icon={<SfLockIcon size={15} strokeWidth={1.5} />}
            disabled={loading}
            onClick={() => setLinkOpen(true)}
          >
            关联已有凭据
          </SfButton>
          <SfButton
            id="field-lib-new-btn"
            size="sm"
            variant="secondary"
            icon={<SfPlusIcon size={16} strokeWidth={1.5} />}
            disabled={loading || snapshot === null}
            onClick={openEditorNew}
          >
            新增资料
          </SfButton>
          <SfButton
            id="field-lib-refresh-btn"
            size="sm"
            variant="secondary"
            icon={<SfRefreshIcon size={15} strokeWidth={1.5} />}
            loading={loading}
            onClick={() => void load()}
          >
            刷新
          </SfButton>
        </div>
      </div>

      <div className="sf-field-cred-callout" role="note" aria-label="凭据与项目资料关系" data-testid="field-cred-relation">
        <span className="sf-field-cred-callout-icon" aria-hidden="true">
          <SfLockIcon size={17} strokeWidth={1.5} />
        </span>
        <div className="sf-field-cred-callout-main">
          <div className="sf-field-cred-callout-head">
            <strong className="sf-field-cred-callout-title">凭据与项目资料关系</strong>
            <span className="sf-field-cred-badge">全局凭据 · 仅引用</span>
          </div>
          <p className="sf-field-cred-callout-text">
            现场「项目资料」只登记凭据引用、按会话保存读取授权并记录读取审计；凭据本身保存在全局凭据库，修改、更换或查看明文请到顶部「记忆」→「密码与凭证」。明文不会进入现场资料，也不会写入页面缓存。
          </p>
        </div>
      </div>

      {loading && !snapshot ? (
        <div className="sf-field-loading">
          <SfLoading variant="block" scene="ingest" label="正在读取本现场的项目资料…" delayMs={120} />
        </div>
      ) : null}

      {!snapshot && loadError ? (
        <div className="sf-field-error-panel" role="alert">
          <strong>项目资料没有读取成功</strong>
          <span>{loadError}</span>
          <div className="sf-field-row">
            <SfButton size="sm" variant="secondary" onClick={() => void load()}>
              重试
            </SfButton>
          </div>
        </div>
      ) : null}

      {snapshot ? (
        <>
          {pendingItems.length > 0 ? (
            <div className="sf-field-pending-strip" aria-label="待确认收录">
              <div className="sf-field-pending-head">
                <span>待你确认收录 · {pendingItems.length} 项</span>
                <span>确认后才会进入本现场的资料目录</span>
              </div>
              {pendingItems.map((item) => (
                <div key={item.id} className="sf-field-pending-card" data-pending-id={item.id}>
                  <div className="sf-field-pending-info">
                    <span className="sf-field-pending-name">{item.title}</span>
                    <span className="sf-field-muted">
                      {libraryKindLabel(item.kind)} · {item.location || item.note || "没有补充说明"} · 提交于{" "}
                      {formatDateTime(item.updatedAt)}
                    </span>
                  </div>
                  <div className="sf-field-row">
                    <SfButton
                      size="sm"
                      variant="secondary"
                      loading={busyAction === `accept:${item.id}`}
                      disabled={busyAction !== null}
                      onClick={() => void runMutation("accept", item, {}, `已确认收录「${item.title}」`)}
                    >
                      确认收录
                    </SfButton>
                    <SfButton
                      size="sm"
                      variant="ghost"
                      loading={busyAction === `ignore:${item.id}`}
                      disabled={busyAction !== null}
                      onClick={() => void runMutation("ignore", item, {}, `已忽略「${item.title}」`)}
                    >
                      忽略
                    </SfButton>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {!snapshot.supported ? (
            <div className="sf-field-art-notice" role="status">
              <span>
                当前设备暂不支持本机凭据加密保护：凭据只能查看名称与元信息，新建或更换凭据请到顶部「记忆 → 密码与凭证」。
              </span>
            </div>
          ) : null}

          <div className="sf-field-lib-layout">
            <aside className="sf-field-lib-rail" aria-label="资料分类">
              <div className="sf-field-rail-art" aria-hidden="true">
                <img src={UI_RESHAPE_ART_URLS.stillLife} alt="" />
              </div>
              <div className="sf-field-rail-title">资料分类</div>
              {STATE_FILTERS.map((filter) => (
                <button
                  key={filter.id}
                  type="button"
                  className="sf-field-rail-btn"
                  data-active={stateFilter === filter.id ? "true" : "false"}
                  data-file-rail={filter.id}
                  aria-pressed={stateFilter === filter.id}
                  onClick={() => setStateFilter(filter.id)}
                >
                  <span>{filter.label}</span>
                  <span className="sf-field-rail-count">{countOf(filter.id)}</span>
                </button>
              ))}
              <SfInput
                aria-label="搜索本现场资料"
                placeholder="搜索本现场资料"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </aside>

            <div className="sf-field-lib-main">
              {filtered.length === 0 ? (
                <div className="sf-field-empty-card">
                  <span className="sf-field-art-icon">
                    <SfBookIcon size={24} strokeWidth={1.5} />
                  </span>
                  <strong>{items.length === 0 ? "这个现场还没有资料" : "没有符合条件的资料"}</strong>
                  <span>
                    {items.length === 0
                      ? "可以新增一份资料，或者把已有的凭据关联进来。项目资料只属于本现场，不会混进作品库。"
                      : "换个分类或搜索词再看看。"}
                  </span>
                  {items.length === 0 ? (
                    <SfButton size="sm" variant="secondary" icon={<SfPlusIcon size={16} strokeWidth={1.5} />} onClick={openEditorNew}>
                      新增第一份资料
                    </SfButton>
                  ) : (
                    <SfButton
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setStateFilter("all");
                        setQuery("");
                      }}
                    >
                      清除筛选
                    </SfButton>
                  )}
                </div>
              ) : (
                <div className="sf-field-lib-grid" role="list" aria-label="本现场资料列表">
                  {filtered.map((item) => {
                    const link = item.links.find((l) => l.projectId === projectId) ?? null;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="listitem"
                        className="sf-field-lib-card"
                        data-item-id={item.id}
                        data-sf-cap="proj.library.open"
                        data-state={item.state}
                        onClick={() => {
                          setSelectedId(item.id);
                        }}
                      >
                        <span className="sf-field-lib-card-title">
                          <span>{item.title}</span>
                          <span className="sf-field-badge" data-tone={stateTone(item.state)}>
                            {libraryStateLabel(item.state)}
                          </span>
                        </span>
                        <span className="sf-field-lib-card-meta">
                          <span style={{ display: "inline-flex", color: "var(--fld-blue)" }}>{kindGlyph(item.kind)}</span>
                          <span>
                            {libraryKindLabel(item.kind)} · 第 v{item.version} 版
                          </span>
                          {item.refState && item.refState !== "current" ? (
                            <span className="sf-field-badge" data-tone="coral">
                              {refStateLabel(item.refState)}
                            </span>
                          ) : null}
                          {link?.shared ? <span className="sf-field-badge" data-tone="plain">已共享</span> : null}
                        </span>
                        <span className="sf-field-lib-card-excerpt">{item.note || item.location || item.account || "没有补充说明"}</span>
                        <span className="sf-field-lib-card-foot">
                          <span className="sf-field-muted">更新于 {formatDateTime(item.updatedAt)}</span>
                          {item.kind === "credential" ? (
                            <span className="sf-field-muted">凭据 · 只显示名称与元信息</span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </>
      ) : null}

      {local.libraryEditor && !props.suspendModals ? (
        <FieldLibraryEditorDialog
          draft={local.libraryEditor}
          sourceItem={
            local.libraryEditor.itemId
              ? items.find((item) => item.id === local.libraryEditor?.itemId) ?? null
              : null
          }
          projectName={projectName}
          busy={editorBusy}
          error={editorError}
          onPatch={patchEditor}
          onClose={closeEditor}
          onSubmit={() => void submitEditor()}
        />
      ) : null}

      {linkOpen && !props.suspendModals ? (
        <FieldLinkCredentialDialog
          projectId={projectId}
          projectName={projectName}
          onOpenCredentials={() => openGlobalCredentials({ closeLinkDialog: true })}
          onClose={() => setLinkOpen(false)}
          onLinked={async () => {
            await load(true);
            noticeRef.current("ok", "已把这个凭据关联到本现场");
          }}
        />
      ) : null}

      <InspectionPanel
        open={selectedItem !== null}
        onClose={() => setSelectedId(null)}
        title={selectedItem?.title ?? "资料详情"}
        subtitle={
          selectedItem
            ? `${projectName} · ${libraryKindLabel(selectedItem.kind)} · ${libraryStateLabel(selectedItem.state)}`
            : undefined
        }
        avatarUrl={UI_RESHAPE_ART_URLS.stillLife}
        tabs={panelTabs}
        activeTab={panelTab}
        onTabChange={(id) => {
          setPanelTab(id);
          setPanelError(null);
        }}
        footer={
          selectedItem ? (
            <div className="sf-field-panel-foot">
              <span className="sf-field-muted">
                v{selectedItem.version} · 更新于 {formatDateTime(selectedItem.updatedAt)}
              </span>
            </div>
          ) : undefined
        }
      >
        {selectedItem ? (
          <div className="sf-field-panel" data-library-panel={selectedItem.id} data-sf-cap="library.m14.focus-read">
            {panelError ? (
              <div className="sf-field-alert" role="alert" data-testid="field-library-panel-error">
                {panelError}
              </div>
            ) : null}

            {panelTab === "detail" ? (
              <>
                {selectedItem.kind === "credential" ? (
                  <div className="sf-field-panel-section sf-field-cred-detail" data-cred-relation="global-reference">
                    <div className="sf-field-cred-detail-head">
                      <span className="sf-field-panel-label">凭据引用</span>
                      <span className="sf-field-cred-badge" data-testid="field-cred-badge">
                        <SfLockIcon size={15} strokeWidth={1.5} />
                        全局凭据 · 仅引用
                      </span>
                    </div>
                    <p className="sf-field-panel-text">
                      这是凭据类资料：只显示名称与元信息，不显示明文，也不会把明文写进现场资料或页面缓存。凭据本身保存在全局凭据库，本现场只登记引用、按会话授权并记录读取审计；需要修改、更换或查看明文，请到顶部「记忆」→「密码与凭证」。
                    </p>
                    <div className="sf-field-panel-foot">
                      <SfButton
                        id="field-credential-open-btn"
                        size="sm"
                        variant="primary"
                        icon={<SfLockIcon size={15} strokeWidth={1.5} />}
                        onClick={() => openGlobalCredentials()}
                      >
                        打开密码与凭证
                      </SfButton>
                      {projectLink ? (
                        <SfButton
                          id="field-credential-unlink-btn"
                          size="sm"
                          variant="ghost"
                          loading={busyAction === `unlink:${selectedItem.id}`}
                          disabled={busyAction !== null}
                          onClick={() => void runMutation("unlink", selectedItem, {}, `已解除「${selectedItem.title}」与本现场的关联`)}
                        >
                          解除关联
                        </SfButton>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                <div className="sf-field-panel-section">
                  <span className="sf-field-panel-label">资料信息</span>
                  <dl className="sf-field-kv">
                    <dt>类型</dt>
                    <dd>{libraryKindLabel(selectedItem.kind)}</dd>
                    <dt>状态</dt>
                    <dd>{libraryStateLabel(selectedItem.state)}</dd>
                    <dt>位置</dt>
                    <dd>{selectedItem.location || "未填写"}</dd>
                    <dt>账号</dt>
                    <dd>{selectedItem.account || "未填写"}</dd>
                    <dt>环境</dt>
                    <dd>{selectedItem.environment || "未记录"}</dd>
                    <dt>说明</dt>
                    <dd>{selectedItem.note || "无"}</dd>
                    <dt>来源</dt>
                    <dd>
                      {selectedItem.source === "owner" ? "本人创建" : selectedItem.source === "session" ? "会话收集" : "伙伴整理"}
                    </dd>
                    <dt>关联来源</dt>
                    <dd>{selectedItem.ref ? `${selectedItem.ref.kind} · ${selectedItem.ref.id}` : "无"}</dd>
                    {selectedItem.refState ? (
                      <>
                        <dt>来源核对</dt>
                        <dd>
                          <span className="sf-field-badge" data-tone={selectedItem.refState === "current" ? "emerald" : selectedItem.refState === "changed" ? "gold" : "coral"}>
                            {refStateLabel(selectedItem.refState)}
                          </span>
                        </dd>
                      </>
                    ) : null}
                  </dl>
                  {selectedItem.refState && selectedItem.refState !== "current" ? (
                    <span className="sf-field-hint">
                      来源内容已经变化或缺失，可以切到「来源」页读取最新内容核对，再决定是否编辑或归档。
                    </span>
                  ) : null}
                </div>

                <div className="sf-field-panel-section">
                  <span className="sf-field-panel-label">共享与授权</span>
                  {selectedItem.kind === "credential" ? (
                    <>
                      <p className="sf-field-panel-text">
                        {projectLink?.shared === true
                          ? "当前为全员可读：项目内全部成员会话可读取明文。如需改为仅指定会话，请取消勾选不需要的会话后再保存授权。"
                          : projectLink?.readers && projectLink.readers.length > 0
                            ? `已授权给：${projectLink.readers.map((reader) => memberName(reader)).join("、")}`
                            : "还没有授权给任何会话。"}
                      </p>
                      {grantStaleNote?.itemId === selectedItem.id ? (
                        <p className="sf-field-hint" role="status" data-testid="field-credential-grant-stale">
                          {grantStaleNote.message}
                        </p>
                      ) : null}
                      {selectedItem.state === "active" ? (
                        members.length === 0 ? (
                          <span className="sf-field-muted">本现场还没有可授权的会话，请先到「项目设置 → 会话归属」绑定会话。</span>
                        ) : (
                          <>
                            <span className="sf-field-label">
                              {projectLink?.shared === true
                                ? "勾选允许使用这份凭据的会话（保存后改为仅指定会话，全员可读随之取消）"
                                : "勾选允许使用这份凭据的会话（保存后覆盖当前名单）"}
                            </span>
                            <div className="sf-field-chip-row" role="group" aria-label="选择可读取凭据的会话">
                              {members.map((member) => {
                                const memberTriple = tripleOf(member);
                                const checked = grantSelectedKeys.has(tripleKey(memberTriple));
                                return (
                                  <button
                                    key={member.membershipId}
                                    type="button"
                                    className="sf-field-chip"
                                    data-active={checked ? "true" : "false"}
                                    aria-pressed={checked}
                                    onClick={() => {
                                      const key = tripleKey(memberTriple);
                                      const next = checked
                                        ? grantSelected.filter((triple) => tripleKey(triple) !== key)
                                        : [...grantSelected, memberTriple];
                                      setGrantStaleNote((prev) => (prev?.itemId === selectedItem.id ? null : prev));
                                      actions.patchLocal((prev) => {
                                        const nextMap = { ...prev.grantSelectionByItem };
                                        // A stored entry always means "changed versus the real saved readers".
                                        // All-unchecked ([]) stays stored when the saved list was non-empty,
                                        // and a selection back equal to the saved list is cleared (never dirty).
                                        if (sameTripleSet(next, grantBaseline)) delete nextMap[selectedItem.id];
                                        else nextMap[selectedItem.id] = encodeGrantDraft(selectedItem.version, next);
                                        return { grantSelectionByItem: nextMap };
                                      });
                                    }}
                                  >
                                    {member.name}
                                  </button>
                                );
                              })}
                            </div>
                            <div className="sf-field-panel-foot">
                              <SfButton
                                id="field-credential-grant-btn"
                                size="sm"
                                variant="secondary"
                                loading={busyAction === `grant:${selectedItem.id}`}
                                disabled={busyAction !== null || !grantHasDraft}
                                title={!grantHasDraft ? "尚未改动会话勾选；直接离开不会改变现有授权。" : undefined}
                                onClick={() => void submitGrant(selectedItem)}
                              >
                                保存授权
                              </SfButton>
                              {!grantHasDraft ? (
                                <span className="sf-field-muted" data-testid="field-credential-grant-unchanged">
                                  {projectShared
                                    ? "尚未改动勾选：未改动不会保存，全员可读保持不变。"
                                    : "尚未改动勾选：未改动不会保存，现有授权名单保持不变。"}
                                </span>
                              ) : null}
                            </div>
                          </>
                        )
                      ) : null}
                    </>
                  ) : (
                    <>
                      <p className="sf-field-panel-text">
                        {projectLink?.shared
                          ? "已共享给本现场成员阅读。普通资料共享后不能单独撤回；如需停止使用可以归档。"
                          : "这份资料目前只供你本人查看，尚未共享给本现场成员。"}
                      </p>
                      {selectedItem.state === "active" && projectLink && !projectLink.shared ? (
                        <div className="sf-field-panel-foot">
                          <SfButton
                            id="field-library-share-btn"
                            size="sm"
                            variant="secondary"
                            loading={busyAction === `share:${selectedItem.id}`}
                            disabled={busyAction !== null}
                            onClick={() => void runMutation("share", selectedItem, { shared: true }, `已把「${selectedItem.title}」共享给本现场成员`)}
                          >
                            共享给本现场成员
                          </SfButton>
                        </div>
                      ) : null}
                    </>
                  )}
                </div>

                {canShowActions ? (
                  <div className="sf-field-panel-section">
                    <span className="sf-field-panel-label">可以做的事</span>
                    <div className="sf-field-panel-foot">
                    {selectedItem.state === "pending" ? (
                      <>
                        <SfButton
                          size="sm"
                          variant="secondary"
                          loading={busyAction === `accept:${selectedItem.id}`}
                          disabled={busyAction !== null}
                          onClick={() => void runMutation("accept", selectedItem, {}, `已确认收录「${selectedItem.title}」`)}
                        >
                          确认收录
                        </SfButton>
                        <SfButton
                          size="sm"
                          variant="ghost"
                          loading={busyAction === `ignore:${selectedItem.id}`}
                          disabled={busyAction !== null}
                          onClick={() => void runMutation("ignore", selectedItem, {}, `已忽略「${selectedItem.title}」`)}
                        >
                          忽略
                        </SfButton>
                      </>
                    ) : null}
                    {selectedItem.state === "active" && selectedItem.kind !== "credential" ? (
                      <>
                        <SfButton
                          size="sm"
                          variant="secondary"
                          onClick={() => openEditorEdit(selectedItem)}
                        >
                          编辑资料
                        </SfButton>
                        <SfButton
                          size="sm"
                          variant="ghost"
                          loading={busyAction === `archive:${selectedItem.id}`}
                          disabled={busyAction !== null}
                          onClick={() => void runMutation("archive", selectedItem, {}, `已归档「${selectedItem.title}」`)}
                        >
                          归档
                        </SfButton>
                      </>
                    ) : null}
                    {selectedItem.state === "archived" || selectedItem.state === "ignored" ? (
                      <>
                        <SfButton
                          size="sm"
                          variant="secondary"
                          loading={busyAction === `restore:${selectedItem.id}`}
                          disabled={busyAction !== null}
                          onClick={() => void runMutation("restore", selectedItem, {}, `已恢复「${selectedItem.title}」`)}
                        >
                          恢复
                        </SfButton>
                      </>
                    ) : null}
                    {selectedItem.kind !== "credential" && selectedItem.state === "active" ? (
                      <SfButton
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setPanelTab("history");
                        }}
                      >
                        查看版本记录
                      </SfButton>
                    ) : null}
                    </div>
                  </div>
                ) : null}
              </>
            ) : null}

            {panelTab === "history" ? (
              <>
                {historyState.status === "idle" || historyState.status === "loading" ? (
                  <p className="sf-field-panel-text">正在读取版本记录…</p>
                ) : null}
                {historyState.status === "error" ? (
                  <div className="sf-field-alert" role="alert">
                    <span>版本记录没有读取成功：{historyState.error}</span>
                    <SfButton size="sm" variant="secondary" onClick={() => setHistoryState(IDLE)}>
                      重试
                    </SfButton>
                  </div>
                ) : null}
                {historyState.status === "ready" ? (
                  (historyState.data ?? []).length === 0 ? (
                    <p className="sf-field-panel-text">还没有历史版本记录。</p>
                  ) : (
                    <div className="sf-field-timeline">
                      {(historyState.data ?? []).map((row, index) => (
                        <div key={`${row.id}:${row.version}`} className="sf-field-timeline-item">
                          <span className="sf-field-timeline-dot" aria-hidden="true" />
                          <div className="sf-field-timeline-body">
                            <span className="sf-field-timeline-title">
                              v{row.version}
                              {index === 0 ? " · 最新记录" : ""} · {row.title}
                            </span>
                            <span className="sf-field-timeline-meta">
                              {formatDateTime(row.updatedAt)} · {libraryStateLabel(row.state)}
                            </span>
                            <span className="sf-field-panel-text">{row.note || row.location || "没有补充说明"}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                ) : null}
              </>
            ) : null}

            {panelTab === "source" ? (
              selectedItem.kind === "credential" ? (
                <>
                  <p className="sf-field-panel-text">
                    凭据类资料不提供正文预览。下面只显示这份凭据在系统里被读取的审计记录。
                  </p>
                  {readsState.status === "idle" ? (
                    <div className="sf-field-panel-foot">
                      <SfButton size="sm" variant="secondary" onClick={() => void loadReads(selectedItem)}>
                        加载读取记录
                      </SfButton>
                    </div>
                  ) : null}
                  {readsState.status === "loading" ? <p className="sf-field-panel-text">正在读取记录…</p> : null}
                  {readsState.status === "error" ? (
                    <div className="sf-field-alert" role="alert">
                      <span>读取记录没有读取成功：{readsState.error}</span>
                      <SfButton size="sm" variant="secondary" onClick={() => void loadReads(selectedItem)}>
                        重试
                      </SfButton>
                    </div>
                  ) : null}
                  {readsState.status === "ready" ? (
                    (readsState.data ?? []).length === 0 ? (
                      <p className="sf-field-panel-text">还没有读取记录。</p>
                    ) : (
                      <div className="sf-field-timeline">
                        {(readsState.data ?? []).map((row, index) => (
                          <div key={`${row.at}:${index}`} className="sf-field-timeline-item">
                            <span className="sf-field-timeline-dot" aria-hidden="true" />
                            <div className="sf-field-timeline-body">
                              <span className="sf-field-timeline-title">{row.actor}</span>
                              <span className="sf-field-timeline-meta">{formatDateTime(row.at)}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )
                  ) : null}
                </>
              ) : (
                <>
                  <div className="sf-field-panel-section">
                    <span className="sf-field-panel-label">来源引用</span>
                    <p className="sf-field-panel-text">
                      {selectedItem.ref
                        ? `引用自 ${selectedItem.ref.kind} · ${selectedItem.ref.id}`
                        : "这份资料没有登记外部引用来源，内容以本页保存的版本为准。"}
                    </p>
                    {selectedItem.currentLocation ? (
                      <p className="sf-field-panel-text">来源当前位置：{selectedItem.currentLocation}</p>
                    ) : null}
                    {selectedItem.refState ? (
                      <span className="sf-field-badge" data-tone={selectedItem.refState === "current" ? "emerald" : selectedItem.refState === "changed" ? "gold" : "coral"}>
                        {refStateLabel(selectedItem.refState)}
                      </span>
                    ) : null}
                  </div>
                  {sourceState.status === "idle" || sourceState.status === "loading" ? (
                    <p className="sf-field-panel-text">正在读取来源内容…</p>
                  ) : null}
                  {sourceState.status === "error" ? (
                    <div className="sf-field-alert" role="alert">
                      <span>来源内容没有读取成功：{sourceState.error}</span>
                      <SfButton size="sm" variant="secondary" onClick={() => setSourceState(IDLE)}>
                        重试
                      </SfButton>
                    </div>
                  ) : null}
                  {sourceState.status === "ready" && sourceState.data ? (
                    <>
                      <div className="sf-field-panel-section">
                        <span className="sf-field-panel-label">{sourceState.data.title || "来源内容"}</span>
                        <pre className="sf-field-panel-preview">{sourceState.data.text || "来源内容为空。"}</pre>
                        {sourceState.data.truncated ? (
                          <span className="sf-field-muted">内容较长，这里只显示前一部分。</span>
                        ) : null}
                      </div>
                    </>
                  ) : null}
                </>
              )
            ) : null}
          </div>
        ) : null}
      </InspectionPanel>

      {/* Keeps the isActive contract explicit: this lens does not poll, so inactive only skips refreshes. */}
      <span hidden data-active={isActive ? "true" : "false"} aria-hidden="true" />
    </section>
  );
}
