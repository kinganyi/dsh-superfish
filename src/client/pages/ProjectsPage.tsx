/**
 * SuperFish v2.4 `项目` (Projects Governance & Live Steering Console) Page.
 *
 * v2.4 Upgrades:
 *  - Modularized sub-components under `src/client/pages/projects/`:
 *    `GoalProposalBanner` (human owner gate for PM goal drafts),
 *    `ProjectRosterBar` (PM / Leader / Worker roster & native DSH session launcher),
 *    `SteeringConsole` (live multi-session steering command deck with delivery receipts & retry),
 *    `ProgressBars`, `QuestionTicketCard`, `GoalBlock`.
 *  - Request-sequence race protection across `loadDetail`, `GET /projects/:key/roster` 4s polling,
 *    room message fetches, and doc preview.
 *  - Full cross-project draft reset when switching projects (zero draft bleed).
 *  - IME composition guards on all Enter handlers and zero silent error swallowing.
 *  - Complete ARIA `role="tablist"` / `role="tab"` / `aria-selected` semantics.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type BotBriefDto,
  type DeleteProjectResultDto,
  type DocContentDto,
  type GoalProposalDto,
  type ProjectDetailDto,
  type ProjectKeyResultDto,
  type ProjectMembershipDto,
  type ProjectPatrolReportDto,
  type ProjectRosterDto,
  type ProjectSummaryDto,
  type RoomMessageDto,
  type SessionDto,
  type SyncHostSessionsDto,
  type FetchResult,
} from "../api.ts";
import { Badge, CopyButton, ErrorBanner, NoticeBanner, StatusDot } from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import { peekSuperfishCache } from "../cache.ts";
import { usePolling } from "../hooks/usePolling.ts";
import { useRequestGuard } from "../hooks/useRequestGuard.ts";
import {
  KR_STATUS_META,
  PROJECT_STATUS_ZH,
  PROJECT_TYPE_ZH,
  SESSION_STATUS_META,
} from "../i18n-labels.ts";
import { createEnterHandler, isImeComposing } from "../utils/keyboard.ts";
import { GoalBlock } from "./projects/GoalBlock.tsx";
import { GoalProposalBanner } from "./projects/GoalProposalBanner.tsx";
import { HonestProgressBar, TimelineBar } from "./projects/ProgressBars.tsx";
import { ProjectRosterBar } from "./projects/ProjectRosterBar.tsx";
import { QuestionTicketCard } from "./projects/QuestionTicketCard.tsx";
import { SteeringConsole } from "./projects/SteeringConsole.tsx";

type ProjectSubTab = "steering" | "streams" | "goals";

const PROJECT_TYPE_OPTIONS: readonly SfSelectOption<"code" | "content" | "ops" | "mixed">[] = [
  { value: "code", label: PROJECT_TYPE_ZH.code!, hint: "代码仓库、工程与发布交付" },
  { value: "content", label: PROJECT_TYPE_ZH.content!, hint: "视频、漫剧、课程与文章系列" },
  { value: "ops", label: PROJECT_TYPE_ZH.ops!, hint: "增长、发布、复盘与协作事项" },
  { value: "mixed", label: PROJECT_TYPE_ZH.mixed!, hint: "跨研发、设计与内容的多线协作" },
];

const CONTENT_KIND_OPTIONS: readonly SfSelectOption<"" | "video" | "article">[] = [
  { value: "", label: "不细分内容形态" },
  { value: "video", label: "视频 / 漫剧", hint: "短片、系列漫剧、课程视频" },
  { value: "article", label: "图文 / 文章", hint: "专栏、公众号与图文内容" },
];

const PROJECT_STATUS_OPTIONS: readonly SfSelectOption<"active" | "paused" | "archived">[] = [
  { value: "active", label: PROJECT_STATUS_ZH.active! },
  { value: "paused", label: PROJECT_STATUS_ZH.paused! },
  { value: "archived", label: PROJECT_STATUS_ZH.archived! },
];

const KR_STATUS_OPTIONS: readonly SfSelectOption<"pending" | "in_progress" | "at_risk" | "achieved">[] = [
  { value: "pending", label: KR_STATUS_META.pending!.label },
  { value: "in_progress", label: KR_STATUS_META.in_progress!.label },
  { value: "at_risk", label: KR_STATUS_META.at_risk!.label },
  { value: "achieved", label: KR_STATUS_META.achieved!.label },
];

/** `/bots/brief` changes rarely: reuse the SWR copy for a minute across writes. */
const BOTS_BRIEF_STALE_MS = 60_000;

export function ProjectsPage(props: {
  /** Keep-Alive gate: while the tab is hidden no polling / hidden refresh runs. */
  readonly isActive?: boolean;
  readonly openSession?: (sessionId: string) => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const [projects, setProjects] = useState<readonly ProjectSummaryDto[]>([]);
  const [bots, setBots] = useState<readonly BotBriefDto[]>([]);
  const [unassigned, setUnassigned] = useState<readonly SessionDto[]>([]);
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [detail, setDetail] = useState<ProjectDetailDto | null>(null);
  const [subTab, setSubTab] = useState<ProjectSubTab>("steering");
  const [filterText, setFilterText] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "paused" | "archived">("all");
  const [loadingList, setLoadingList] = useState<boolean>(true);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Clean project creation form
  const [creatingProject, setCreatingProject] = useState<boolean>(false);
  const [newName, setNewName] = useState<string>("");
  const [newType, setNewType] = useState<"code" | "content" | "ops" | "mixed">("code");
  const [newPmBotId, setNewPmBotId] = useState<string>("");

  // Project inline edit & double-confirmed delete state
  const [editingProject, setEditingProject] = useState<boolean>(false);
  const [editNameDraft, setEditNameDraft] = useState<string>("");
  const [editTypeDraft, setEditTypeDraft] = useState<"code" | "content" | "ops" | "mixed">("code");
  const [editContentKindDraft, setEditContentKindDraft] = useState<"" | "video" | "article">("");
  const [editStatusDraft, setEditStatusDraft] = useState<"active" | "paused" | "archived">("active");
  const [savingProjectEdit, setSavingProjectEdit] = useState<boolean>(false);
  const [confirmingDelete, setConfirmingDelete] = useState<boolean>(false);
  const [deletingProject, setDeletingProject] = useState<boolean>(false);

  // Multi-directory root binding
  const [addingRoot, setAddingRoot] = useState<boolean>(false);
  const [rootPathDraft, setRootPathDraft] = useState<string>("");
  const [rootLabelDraft, setRootLabelDraft] = useState<string>("");
  const [rootStreamDraft, setRootStreamDraft] = useState<string>("");

  // Stream creation & weight editing
  const [creatingStream, setCreatingStream] = useState<boolean>(false);
  const [streamNameDraft, setStreamNameDraft] = useState<string>("");
  const [streamDescDraft, setStreamDescDraft] = useState<string>("");
  const [streamLeaderDraft, setStreamLeaderDraft] = useState<string>("");
  const [streamWeightDraft, setStreamWeightDraft] = useState<string>("50");
  const [editingWeightId, setEditingWeightId] = useState<string | null>(null);
  const [weightDraft, setWeightDraft] = useState<string>("");
  const [claimStreamId, setClaimStreamId] = useState<string>("");
  const [unassignedQuery, setUnassignedQuery] = useState<string>("");
  const [syncingSessions, setSyncingSessions] = useState<boolean>(false);

  // PM Patrol report
  const [patrolReport, setPatrolReport] = useState<ProjectPatrolReportDto | null>(null);

  // Steering Group, Roster & Question sidebar
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [roomMessages, setRoomMessages] = useState<readonly RoomMessageDto[]>([]);
  const [roster, setRoster] = useState<ProjectRosterDto | null>(null);
  const [showLeaderAudit, setShowLeaderAudit] = useState<boolean>(false);
  /**
   * Room id whose messages are already on screen (either freshly fetched or just
   * mirrored from `roster.steeringMessages`). Reading the room list is the single
   * source of truth for the steering console, so we must never re-request the
   * main steering room right after the roster already handed us its messages.
   */
  const roomMessagesRoomIdRef = useRef<string | null>(null);

  // Key Results & Docs
  const [addingKr, setAddingKr] = useState<boolean>(false);
  const [krTitleDraft, setKrTitleDraft] = useState<string>("");
  const [krAcceptDraft, setKrAcceptDraft] = useState<string>("");
  const [krStreamDraft, setKrStreamDraft] = useState<string>("");
  const [krOwnerDraft, setKrOwnerDraft] = useState<string>("");
  const [previewDoc, setPreviewDoc] = useState<DocContentDto | null>(null);

  // Race-condition request guards
  const detailGuard = useRequestGuard();
  const roomGuard = useRequestGuard();
  const rosterGuard = useRequestGuard();
  const previewDocGuard = useRequestGuard();

  const resetProjectDrafts = useCallback(() => {
    setEditingProject(false);
    setEditNameDraft("");
    setEditTypeDraft("code");
    setEditContentKindDraft("");
    setEditStatusDraft("active");
    setSavingProjectEdit(false);
    setConfirmingDelete(false);
    setDeletingProject(false);
    setAddingRoot(false);
    setRootPathDraft("");
    setRootLabelDraft("");
    setRootStreamDraft("");
    setCreatingStream(false);
    setStreamNameDraft("");
    setStreamDescDraft("");
    setStreamLeaderDraft("");
    setStreamWeightDraft("50");
    setEditingWeightId(null);
    setWeightDraft("");
    setClaimStreamId("");
    setPatrolReport(null);
    setShowLeaderAudit(false);
    setAddingKr(false);
    setKrTitleDraft("");
    setKrAcceptDraft("");
    setKrStreamDraft("");
    setKrOwnerDraft("");
    setPreviewDoc(null);
  }, []);

  /**
   * `/bots/brief` is a near-static roster summary that every write used to
   * re-request. Serve it from the 60s SWR entry and only hit the host when stale
   * (any `/bots` write invalidates the entry, so renames still show up instantly).
   */
  const loadBotBrief = useCallback(async (): Promise<FetchResult<readonly BotBriefDto[]>> => {
    const cached = peekSuperfishCache<readonly BotBriefDto[]>("/bots/brief");
    if (cached && Date.now() - cached.fetchedAt < BOTS_BRIEF_STALE_MS) {
      return { ok: true, data: cached.data, durationMs: cached.durationMs, ts: cached.ts };
    }
    return fetchSuperfish<readonly BotBriefDto[]>("/bots/brief");
  }, []);

  const loadList = useCallback(async (silent = false) => {
    if (!silent) setLoadingList(true);
    const [pRes, bRes, uRes] = await Promise.all([
      fetchSuperfish<readonly ProjectSummaryDto[]>("/projects"),
      loadBotBrief(),
      fetchSuperfish<readonly SessionDto[]>("/sessions?unassigned=1"),
    ]);
    if (!pRes.ok) {
      if (!silent) {
        setError({ code: pRes.code, message: pRes.message });
        setLoadingList(false);
      }
      return;
    }
    const partialErr = !bRes.ok ? bRes : !uRes.ok ? uRes : null;
    setError(partialErr ? { code: partialErr.code, message: partialErr.message } : null);
    setProjects(pRes.data);
    if (bRes.ok) setBots(bRes.data);
    if (uRes.ok) setUnassigned(uRes.data);
    setSelectedKey((prev) => {
      if (prev && pRes.data.some((p) => p.key === prev)) return prev;
      const nonArchived = pRes.data.filter((p) => p.status !== "archived");
      const pool = nonArchived.length > 0 ? nonArchived : pRes.data;
      const preferred =
        pool.find((p) => p.openHumanQuestions > 0)
        ?? pool.find((p) => p.streamCount > 0 || p.docCount > 0)
        ?? pool[0];
      return preferred?.key ?? "";
    });
    if (!silent) setLoadingList(false);
  }, [loadBotBrief]);

  const loadRoster = useCallback(async (key: string, silent = false): Promise<ProjectRosterDto | null> => {
    const req = rosterGuard.next();
    if (!key) {
      setRoster(null);
      return null;
    }
    const res = await fetchSuperfish<ProjectRosterDto>(
      `/projects/${encodeURIComponent(key)}/roster`,
    );
    if (!req.isCurrent()) return null;
    if (!res.ok) {
      if (!silent) {
        setError({ code: res.code, message: `岗位花名册加载失败：${res.message}` });
      }
      return null;
    }
    setRoster(res.data);
    return res.data;
  }, [rosterGuard]);

  const loadRoomMessages = useCallback(async (roomId: string, silent = false): Promise<void> => {
    const req = roomGuard.next();
    if (!roomId) {
      setRoomMessages([]);
      roomMessagesRoomIdRef.current = null;
      return;
    }
    const res = await fetchSuperfish<readonly RoomMessageDto[]>(
      `/rooms/${encodeURIComponent(roomId)}/messages`,
    );
    if (!req.isCurrent()) return;
    if (!res.ok) {
      if (!silent) {
        setError({ code: res.code, message: `讨论组消息加载失败：${res.message}` });
      }
      return;
    }
    setRoomMessages(res.data);
    roomMessagesRoomIdRef.current = roomId;
  }, [roomGuard]);

  const loadDetail = useCallback(async (key: string) => {
    const req = detailGuard.next();
    if (!key) {
      setDetail(null);
      setRoster(null);
      setSelectedRoomId(null);
      setRoomMessages([]);
      return;
    }
    const [res, rosterData] = await Promise.all([
      fetchSuperfish<ProjectDetailDto>(`/projects/${encodeURIComponent(key)}`),
      loadRoster(key, true),
    ]);
    if (!req.isCurrent()) return;
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setDetail(res.data);
    const preferredRoom = res.data.steeringRoom ?? res.data.rooms[0] ?? null;
    if (preferredRoom) {
      setSelectedRoomId((prev) => {
        const nextRoomId =
          prev && res.data.rooms.some((r) => r.roomId === prev) ? prev : preferredRoom.roomId;
        if (
          rosterData
          && res.data.steeringRoom
          && nextRoomId === res.data.steeringRoom.roomId
        ) {
          setRoomMessages(rosterData.steeringMessages);
          // The roster snapshot IS this room's message log: remember it so the
          // `selectedRoomId` effect does not fire a 100%-duplicate GET.
          roomMessagesRoomIdRef.current = nextRoomId;
        }
        return nextRoomId;
      });
    } else {
      setSelectedRoomId(null);
      setRoomMessages([]);
      roomMessagesRoomIdRef.current = null;
    }
  }, [loadRoster, detailGuard]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    resetProjectDrafts();
    setSelectedRoomId(null);
    setRoomMessages([]);
    setRoster(null);
    roomMessagesRoomIdRef.current = null;
    previewDocGuard.invalidate();
    roomGuard.invalidate();
    rosterGuard.invalidate();
    if (selectedKey) void loadDetail(selectedKey);
    else setDetail(null);
  }, [selectedKey, loadDetail, resetProjectDrafts, previewDocGuard, roomGuard, rosterGuard]);

  useEffect(() => {
    if (!selectedRoomId) {
      roomGuard.invalidate();
      setRoomMessages([]);
      roomMessagesRoomIdRef.current = null;
      return;
    }
    // Already showing this room's log (mirrored from the roster or just fetched):
    // skip the redundant request, but keep the guard so freshness is restored the
    // next time the human actually switches back to this room.
    if (roomMessagesRoomIdRef.current === selectedRoomId) return;
    void loadRoomMessages(selectedRoomId, false);
  }, [selectedRoomId, loadRoomMessages, roomGuard]);

  // Gentle serialized 4-second polling while in Steering sub-tab to sync live BOT replies, receipts & goal proposals
  usePolling(
    async () => {
      if (!selectedKey) return;
      const data = await loadRoster(selectedKey, true);
      if (!data) return;
      const mainRoomId = data.steeringRoom?.roomId ?? null;
      if (mainRoomId && selectedRoomId === mainRoomId) {
        setRoomMessages(data.steeringMessages);
        roomMessagesRoomIdRef.current = mainRoomId;
      } else if (selectedRoomId) {
        await loadRoomMessages(selectedRoomId, true);
      }
    },
    {
      enabled: props.isActive !== false && subTab === "steering" && Boolean(selectedKey),
      intervalMs: 4000,
    },
  );

  // Coming back to a kept-alive tab: refresh silently (no loading flags, no flash).
  const wasActiveRef = useRef<boolean>(props.isActive !== false);
  useEffect(() => {
    const active = props.isActive !== false;
    const resumed = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!resumed) return;
    void loadList(true);
    if (selectedKey) void loadRoster(selectedKey, true);
  }, [props.isActive, selectedKey, loadList, loadRoster]);

  const botSelectOptions: SfSelectOption[] = useMemo(
    () => [
      { value: "", label: "暂不指定" },
      ...bots.map((b) => ({
        value: b.botId,
        label: b.isFlagship ? `${b.name}（默认主脑）` : b.name,
      })),
    ],
    [bots],
  );

  const streamSelectOptions: SfSelectOption[] = useMemo(
    () => [
      { value: "", label: "整个项目共用" },
      ...(detail?.streams ?? []).map((s) => ({
        value: s.streamId,
        label: s.name,
        hint: s.leaderBotName ? `负责人：${s.leaderBotName}` : "未指派负责人",
      })),
    ],
    [detail?.streams],
  );

  const filteredProjects = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return projects.filter((p) => {
      if (statusFilter === "all") {
        if (p.status === "archived") return false;
      } else if (p.status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return p.name.toLowerCase().includes(q);
    });
  }, [projects, filterText, statusFilter]);

  const archivedCount = useMemo(
    () => projects.filter((p) => p.status === "archived").length,
    [projects],
  );

  const filteredUnassigned = useMemo(() => {
    const q = unassignedQuery.trim().toLowerCase();
    if (!q) return unassigned;
    return unassigned.filter((u) => {
      const title = (u.title ?? "").toLowerCase();
      const cwd = (u.cwd ?? "").toLowerCase();
      const sid = (u.sessionId ?? "").toLowerCase();
      return title.includes(q) || cwd.includes(q) || sid.includes(q);
    });
  }, [unassigned, unassignedQuery]);

  const reassignProjectOptions: SfSelectOption[] = useMemo(() => {
    const nonArchived = projects.filter((p) => p.status !== "archived");
    const list: SfSelectOption[] = nonArchived.map((p) => ({
      value: p.projectId,
      label: p.name,
      hint: PROJECT_TYPE_ZH[p.type] ?? p.type,
    }));
    if (detail && detail.project.status === "archived" && !nonArchived.some((p) => p.projectId === detail.project.projectId)) {
      list.unshift({
        value: detail.project.projectId,
        label: `${detail.project.name}（已归档）`,
      });
    }
    return list;
  }, [projects, detail]);

  const handleCreateProject = async (): Promise<void> => {
    if (!newName.trim()) return;
    setError(null);
    const res = await fetchSuperfish<ProjectSummaryDto>("/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: newName.trim(),
        type: newType,
        defaultBotId: newPmBotId || null,
      }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setCreatingProject(false);
    setNewName("");
    setNewPmBotId("");
    setNotice(`已创建项目「${res.data.name}」，并自动建立「项目推进小组」`);
    await loadList();
    setSelectedKey(res.data.key);
    props.onOverviewChanged?.();
  };

  const openEditProject = (): void => {
    if (!detail) return;
    setConfirmingDelete(false);
    setEditNameDraft(detail.project.name);
    setEditTypeDraft(detail.project.type);
    setEditContentKindDraft(detail.project.contentKind ?? "");
    setEditStatusDraft(detail.project.status);
    setEditingProject(true);
  };

  const handleSaveProjectEdit = async (): Promise<void> => {
    if (!detail || !editNameDraft.trim() || savingProjectEdit) return;
    setError(null);
    setSavingProjectEdit(true);
    const res = await fetchSuperfish<ProjectSummaryDto>(
      `/projects/${encodeURIComponent(detail.project.key)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: editNameDraft.trim(),
          type: editTypeDraft,
          contentKind: editTypeDraft === "content" ? (editContentKindDraft || null) : null,
          status: editStatusDraft,
        }),
      },
    );
    setSavingProjectEdit(false);
    if (!res.ok) {
      setError({ code: res.code, message: `保存项目信息失败：${res.message}` });
      return;
    }
    setEditingProject(false);
    setNotice(`已更新项目「${res.data.name}」`);
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
    props.onOverviewChanged?.();
  };

  const handleToggleArchiveProject = async (): Promise<void> => {
    if (!detail) return;
    const nextStatus: "active" | "archived" = detail.project.status === "archived" ? "active" : "archived";
    setError(null);
    const res = await fetchSuperfish<ProjectSummaryDto>(
      `/projects/${encodeURIComponent(detail.project.key)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: nextStatus }),
      },
    );
    if (!res.ok) {
      setError({
        code: res.code,
        message: `${nextStatus === "archived" ? "归档项目" : "恢复推进项目"}失败：${res.message}`,
      });
      return;
    }
    setEditingProject(false);
    setConfirmingDelete(false);
    setNotice(
      nextStatus === "archived"
        ? `已归档项目「${res.data.name}」，可随时在左侧「已归档」筛选中恢复推进`
        : `已恢复推进项目「${res.data.name}」`,
    );
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
    props.onOverviewChanged?.();
  };

  const handleDeleteProject = async (): Promise<void> => {
    if (!detail || deletingProject) return;
    setError(null);
    setDeletingProject(true);
    const targetKey = detail.project.key;
    const res = await fetchSuperfish<DeleteProjectResultDto>(
      `/projects/${encodeURIComponent(targetKey)}`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmed: true }),
      },
    );
    setDeletingProject(false);
    if (!res.ok) {
      setError({ code: res.code, message: `彻底删除项目失败：${res.message}` });
      return;
    }
    setConfirmingDelete(false);
    setEditingProject(false);
    setDetail(null);
    setSelectedKey("");
    setNotice(
      `已彻底删除项目「${res.data.name}」（解绑 ${res.data.detachedSessions} 个会话至待认领列表，历史记忆资产已完整保留）`,
    );
    await loadList();
    props.onOverviewChanged?.();
  };

  const handleUpdateGovernance = async (patch: {
    readonly defaultBotId?: string | null;
    readonly leaderQuestionIntercept?: boolean;
  }): Promise<void> => {
    if (!detail) return;
    setError(null);
    const res = await fetchSuperfish<ProjectSummaryDto>(
      `/projects/${encodeURIComponent(detail.project.key)}/governance`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleAddRoot = async (): Promise<void> => {
    if (!detail || !rootPathDraft.trim()) return;
    setError(null);
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/roots`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: rootPathDraft.trim(),
          label: rootLabelDraft.trim(),
          streamId: rootStreamDraft || null,
        }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setRootPathDraft("");
    setRootLabelDraft("");
    setRootStreamDraft("");
    setAddingRoot(false);
    setNotice("已关联新的本地工作目录，该目录下的 DSH 会话将自动归属本项目");
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleRemoveRoot = async (rootId: string): Promise<void> => {
    if (!detail) return;
    setError(null);
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/roots/${encodeURIComponent(rootId)}`,
      { method: "DELETE" },
    );
    if (!res.ok) {
      setError({ code: res.code, message: `解除目录关联失败：${res.message}` });
      return;
    }
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleCreateStream = async (): Promise<void> => {
    if (!detail || !streamNameDraft.trim()) return;
    setError(null);
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/streams`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: streamNameDraft.trim(),
          description: streamDescDraft.trim(),
          leaderBotId: streamLeaderDraft || null,
          weight: Number(streamWeightDraft) || 50,
        }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setCreatingStream(false);
    setStreamNameDraft("");
    setStreamDescDraft("");
    setStreamLeaderDraft("");
    setNotice("已新建工作线");
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleAssignStreamLeader = async (streamId: string, leaderBotId: string): Promise<void> => {
    if (!detail) return;
    setError(null);
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/streams/${encodeURIComponent(streamId)}/leader`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ leaderBotId: leaderBotId || null }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: `调整工作线负责人失败：${res.message}` });
      return;
    }
    await loadDetail(detail.project.key);
  };

  const handleSaveWeight = async (streamId: string): Promise<void> => {
    if (!detail) return;
    const val = Number(weightDraft);
    if (!Number.isFinite(val)) return;
    setError(null);
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/streams/${encodeURIComponent(streamId)}/weight`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ weight: val }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setEditingWeightId(null);
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleRunPatrol = async (): Promise<void> => {
    if (!detail) return;
    setError(null);
    const res = await fetchSuperfish<ProjectPatrolReportDto>(
      `/projects/${encodeURIComponent(detail.project.key)}/patrol`,
    );
    if (!res.ok) {
      setError({ code: res.code, message: `项目巡视失败：${res.message}` });
      return;
    }
    setPatrolReport(res.data);
  };

  const handleClaimSession = async (sessionUid: string): Promise<void> => {
    if (!detail) return;
    setError(null);
    const res = await fetchSuperfish(`/sessions/${encodeURIComponent(sessionUid)}/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: detail.project.projectId, streamId: claimStreamId || null }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: `认领会话失败：${res.message}` });
      return;
    }
    setNotice("已将该会话归入本项目");
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
    props.onOverviewChanged?.();
  };

  const handleSyncHostSessions = async (): Promise<void> => {
    if (syncingSessions) return;
    setSyncingSessions(true);
    setError(null);
    const res = await fetchSuperfish<SyncHostSessionsDto>("/sessions/sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    setSyncingSessions(false);
    if (!res.ok) {
      setError({ code: res.code, message: `同步 DSH 现有会话失败：${res.message}` });
      return;
    }
    setNotice(
      `已同步 DSH ${res.data.synced} 条未归档主会话（已自动跳过 ${res.data.skippedArchived} 条已归档、${res.data.skippedSubagentOrBlank} 条子代理/空白会话）`,
    );
    await Promise.all([loadList(), ...(detail ? [loadDetail(detail.project.key)] : [])]);
    props.onOverviewChanged?.();
  };

  const handleReassignSessionProject = async (sessionUid: string, targetProjectId: string): Promise<void> => {
    if (!detail || !targetProjectId || targetProjectId === detail.project.projectId) return;
    setError(null);
    const res = await fetchSuperfish<SessionDto>(`/sessions/${encodeURIComponent(sessionUid)}/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: targetProjectId, streamId: null }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: `改归属会话失败：${res.message}` });
      return;
    }
    const targetProj = projects.find((p) => p.projectId === targetProjectId);
    setNotice(`已将会话改归属至「${targetProj?.name ?? targetProjectId}」`);
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
    props.onOverviewChanged?.();
  };

  const handleUnclaimSession = async (sessionUid: string): Promise<void> => {
    if (!detail) return;
    setError(null);
    const res = await fetchSuperfish<SessionDto>(`/sessions/${encodeURIComponent(sessionUid)}/unclaim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      setError({ code: res.code, message: `移出会话失败：${res.message}` });
      return;
    }
    setNotice("已将会话移出当前项目，已退回待认领列表");
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
    props.onOverviewChanged?.();
  };

  const handleSwitchBot = async (sessionUid: string, botId: string): Promise<void> => {
    if (!detail || !botId) return;
    setError(null);
    const res = await fetchSuperfish(`/sessions/${encodeURIComponent(sessionUid)}/bot`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botId }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: `切换会话执行 BOT 失败：${res.message}` });
      return;
    }
    await loadDetail(detail.project.key);
  };

  const handleSaveKr = async (): Promise<void> => {
    if (!detail || !krTitleDraft.trim()) return;
    setError(null);
    const res = await fetchSuperfish<ProjectKeyResultDto>(
      `/projects/${encodeURIComponent(detail.project.key)}/key-results`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: krTitleDraft.trim(),
          acceptance: krAcceptDraft.trim(),
          streamId: krStreamDraft || null,
          ownerBotId: krOwnerDraft || null,
          status: "in_progress",
        }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setKrTitleDraft("");
    setKrAcceptDraft("");
    setKrStreamDraft("");
    setKrOwnerDraft("");
    setAddingKr(false);
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleUpdateKrStatus = async (kr: ProjectKeyResultDto, status: ProjectKeyResultDto["status"]): Promise<void> => {
    if (!detail) return;
    setError(null);
    const progressPct = status === "achieved" ? 100 : status === "pending" ? 0 : Math.max(kr.progressPct, 30);
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/key-results`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          krId: kr.krId,
          title: kr.title,
          acceptance: kr.acceptance,
          streamId: kr.streamId,
          ownerBotId: kr.ownerBotId,
          status,
          progressPct,
        }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: `更新关键成果状态失败：${res.message}` });
      return;
    }
    await loadDetail(detail.project.key);
  };

  const handleDeleteKr = async (krId: string): Promise<void> => {
    if (!detail) return;
    setError(null);
    const res = await fetchSuperfish(`/key-results/${encodeURIComponent(krId)}`, { method: "DELETE" });
    if (!res.ok) {
      setError({ code: res.code, message: `移除关键成果失败：${res.message}` });
      return;
    }
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handlePreviewDoc = async (docId: string): Promise<void> => {
    const req = previewDocGuard.next();
    setError(null);
    const res = await fetchSuperfish<DocContentDto>(`/docs/${encodeURIComponent(docId)}/content`);
    if (!req.isCurrent()) return;
    if (!res.ok) {
      setError({ code: res.code, message: `预览文档失败：${res.message}` });
      return;
    }
    setPreviewDoc(res.data);
  };

  const totalWeight = useMemo(
    () => (detail?.streams ?? []).reduce((acc, s) => acc + (s.progressWeight ?? 0), 0),
    [detail],
  );

  const presenceBySession = useMemo(() => {
    const m = new Map<string, ProjectDetailDto["presence"][number]>();
    for (const p of detail?.presence ?? []) m.set(p.sessionUid, p);
    return m;
  }, [detail]);

  const ticketBuckets = useMemo(() => {
    const all = detail?.questionTickets ?? [];
    return {
      awaitingHuman: all.filter((t) => t.status === "awaiting_human"),
      activeLeader: all.filter((t) => t.status === "routed_to_leader" || t.status === "escalated_to_pm"),
      handled: all.filter((t) => t.status === "answered"),
    };
  }, [detail?.questionTickets]);

  const effectiveMemberships: readonly ProjectMembershipDto[] = useMemo(() => {
    if (roster && detail && roster.projectKey === detail.project.key) {
      return roster.memberships;
    }
    return detail?.memberships ?? [];
  }, [roster, detail]);

  const effectiveGoalProposals: readonly GoalProposalDto[] = useMemo(() => {
    if (roster && detail && roster.projectKey === detail.project.key) {
      return roster.goalProposals;
    }
    return detail?.goalProposals ?? [];
  }, [roster, detail]);

  const pendingProposalCount = useMemo(
    () => effectiveGoalProposals.filter((p) => p.status === "proposed").length,
    [effectiveGoalProposals],
  );

  const handleRefreshMessages = useCallback(async () => {
    if (!detail) return;
    const data = await loadRoster(detail.project.key, true);
    const mainRoomId = detail.steeringRoom?.roomId ?? data?.steeringRoom?.roomId ?? null;
    if (data && mainRoomId && selectedRoomId === mainRoomId) {
      setRoomMessages(data.steeringMessages);
    } else if (selectedRoomId) {
      await loadRoomMessages(selectedRoomId, false);
    }
  }, [detail, selectedRoomId, loadRoster, loadRoomMessages]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void loadList()} />}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      <div className="sf-split">
        {/* Left Project Rail (Viewport-Bounded) */}
        <aside
          className="sf-card"
          style={{
            padding: 12,
            display: "flex",
            flexDirection: "column",
            gap: 10,
            maxHeight: "calc(100vh - 104px)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: 14 }}>全部项目 ({projects.length})</strong>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              onClick={() => setCreatingProject((v) => !v)}
            >
              {creatingProject ? "收起" : "+ 新建项目"}
            </button>
          </div>

          {creatingProject && (
            <div
              style={{
                padding: 10,
                borderRadius: 9,
                background: "var(--sf-bg)",
                border: "1px solid var(--sf-border)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                项目位于工作文件夹之上，新建后可随时关联多个目录与工作线。
              </div>
              <input
                className="sf-input"
                placeholder="项目名称（如 AI 漫剧第一季）"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={createEnterHandler(
                  () => void handleCreateProject(),
                  { guard: () => Boolean(newName.trim()) },
                )}
              />
              <SfSelect
                ariaLabel="项目类型"
                value={newType}
                options={PROJECT_TYPE_OPTIONS}
                onChange={setNewType}
                style={{ width: "100%" }}
              />
              <SfSelect
                ariaLabel="指定项目经理 BOT"
                value={newPmBotId}
                options={botSelectOptions}
                onChange={setNewPmBotId}
                placeholder="可选：指派项目经理 BOT"
                style={{ width: "100%" }}
              />
              <button
                type="button"
                className="sf-btn sf-btn-primary"
                disabled={!newName.trim()}
                onClick={() => void handleCreateProject()}
              >
                确认创建
              </button>
            </div>
          )}

          <input
            className="sf-input"
            placeholder="搜索项目名称…"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />

          <div style={{ display: "flex", gap: 4 }}>
            {(["all", "active", "paused", "archived"] as const).map((st) => (
              <button
                key={st}
                type="button"
                className={`sf-btn ${statusFilter === st ? "sf-btn-primary" : ""}`}
                style={{ flex: 1, justifyContent: "center", padding: "4px 4px", fontSize: 11.5 }}
                onClick={() => setStatusFilter(st)}
              >
                {st === "all"
                  ? "全部"
                  : st === "active"
                    ? "推进中"
                    : st === "paused"
                      ? "已暂停"
                      : archivedCount > 0
                        ? `已归档 (${archivedCount})`
                        : "已归档"}
              </button>
            ))}
          </div>

          <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1 }}>
            {loadingList ? (
              <div style={{ padding: 12, color: "var(--sf-ink-3)", fontSize: 12.5 }}>加载项目中…</div>
            ) : filteredProjects.length === 0 ? (
              <div style={{ padding: 12, color: "var(--sf-ink-3)", fontSize: 12.5 }}>暂无匹配项目</div>
            ) : (
              filteredProjects.map((p) => {
                const active = p.key === selectedKey;
                return (
                  <button
                    key={p.projectId}
                    type="button"
                    className="sf-list-item"
                    data-active={active}
                    onClick={() => setSelectedKey(p.key)}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <span style={{ fontWeight: 600, fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {p.name}
                      </span>
                      <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                        {p.openHumanQuestions > 0 && (
                          <Badge tone="danger">{p.openHumanQuestions} 必答</Badge>
                        )}
                        {p.status === "archived" && <Badge tone="neutral">已归档</Badge>}
                        {p.status === "paused" && <Badge tone="warn">已暂停</Badge>}
                        <Badge tone={p.activeSessionCount > 0 ? "ok" : "neutral"}>
                          {PROJECT_TYPE_ZH[p.type] ?? p.type}
                        </Badge>
                      </div>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                      <span>{p.streamCount > 0 ? `${p.streamCount} 条工作线` : "尚未拆工作线"}</span>
                      <span className="sf-num">{p.progress.label}</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {unassigned.length > 0 && (
            <button
              type="button"
              onClick={() => setSubTab("streams")}
              style={{
                textAlign: "left",
                cursor: "pointer",
                padding: "8px 10px",
                borderRadius: 8,
                background: "var(--sf-warn-soft)",
                border: "1px solid var(--sf-warn-border)",
                fontSize: 12,
                color: "var(--sf-warn)",
              }}
            >
              <strong>{unassigned.length} 条未归属会话</strong> · 点击前往认领到工作线
            </button>
          )}
        </aside>

        {/* Right Project Governance Canvas */}
        <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
          {!detail ? (
            <div className="sf-card" style={{ color: "var(--sf-ink-3)" }}>
              请从左侧选择一个项目，或点击「+ 新建项目」启动新目标。
            </div>
          ) : (
            <>
              {/* Compact Governance Header */}
              <section className="sf-card" style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, flex: 1, minWidth: 240 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, letterSpacing: "-0.02em" }}>
                        {detail.project.name}
                      </h2>
                      <Badge tone="accent">{PROJECT_TYPE_ZH[detail.project.type] ?? detail.project.type}</Badge>
                      {detail.project.status === "archived" && <Badge tone="neutral">已归档</Badge>}
                      {detail.project.status === "paused" && <Badge tone="warn">已暂停</Badge>}
                      {detail.project.type === "content" && detail.project.contentKind && (
                        <Badge tone="neutral">
                          {detail.project.contentKind === "video" ? "视频 / 漫剧" : "图文 / 文章"}
                        </Badge>
                      )}
                      <Badge
                        tone={
                          detail.project.progress.state === "done"
                            ? "ok"
                            : detail.project.progress.state === "in_progress"
                              ? "accent"
                              : "neutral"
                        }
                      >
                        {detail.project.progress.label}
                      </Badge>
                      {detail.keyResults.length > 0 && (
                        <Badge tone="neutral">
                          关键成果 {detail.keyResults.filter((k) => k.status === "achieved").length}/{detail.keyResults.length}
                        </Badge>
                      )}
                    </div>
                    <HonestProgressBar progress={detail.project.progress} compact={detail.project.progress.totalLeaves === 0} />
                  </div>

                  {/* PM BOT + Leader Intercept + Project Lifecycle Controls */}
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span style={{ fontSize: 12, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>项目经理：</span>
                      <SfSelect
                        ariaLabel="项目经理 BOT"
                        value={detail.project.defaultBotId ?? ""}
                        options={botSelectOptions}
                        onChange={(v) => void handleUpdateGovernance({ defaultBotId: v || null })}
                        style={{ minWidth: 150 }}
                      />
                    </div>
                    <button
                      type="button"
                      className={`sf-btn ${detail.project.leaderQuestionIntercept ? "sf-btn-primary" : ""}`}
                      onClick={() =>
                        void handleUpdateGovernance({
                          leaderQuestionIntercept: !detail.project.leaderQuestionIntercept,
                        })
                      }
                      title="开启后，执行 BOT 提问先路由至对应工作线负责人现场代答；仅升级或高风险审批会暂停等待您拍板"
                    >
                      <StatusDot tone={detail.project.leaderQuestionIntercept ? "ok" : "neutral"} />
                      <span>负责人现场代答：{detail.project.leaderQuestionIntercept ? "已开启" : "已关闭"}</span>
                    </button>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <button
                        type="button"
                        className={`sf-btn ${editingProject ? "sf-btn-primary" : ""}`}
                        onClick={() => (editingProject ? setEditingProject(false) : openEditProject())}
                      >
                        {editingProject ? "收起编辑" : "编辑"}
                      </button>
                      <button
                        type="button"
                        className="sf-btn"
                        onClick={() => void handleToggleArchiveProject()}
                        title={detail.project.status === "archived" ? "恢复项目至推进中状态" : "归档后从日常列表收起，可随时恢复"}
                      >
                        {detail.project.status === "archived" ? "恢复推进" : "归档"}
                      </button>
                      <button
                        type="button"
                        className="sf-btn"
                        style={{
                          color: "var(--sf-danger)",
                          borderColor: confirmingDelete ? "var(--sf-danger)" : "var(--sf-danger-border)",
                          background: confirmingDelete ? "var(--sf-danger-soft)" : "var(--sf-surface)",
                        }}
                        onClick={() => {
                          setEditingProject(false);
                          setConfirmingDelete((v) => !v);
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                </div>

                {/* Inline Project Edit Strip */}
                {editingProject && (
                  <div
                    style={{
                      display: "flex",
                      gap: 8,
                      flexWrap: "wrap",
                      alignItems: "center",
                      padding: "10px 12px",
                      borderRadius: 9,
                      background: "var(--sf-bg)",
                      border: "1px solid var(--sf-border)",
                    }}
                  >
                    <input
                      className="sf-input"
                      style={{ flex: 1.4, minWidth: 180 }}
                      aria-label="编辑项目名称"
                      placeholder="项目名称"
                      value={editNameDraft}
                      onChange={(e) => setEditNameDraft(e.target.value)}
                      onKeyDown={createEnterHandler(
                        () => void handleSaveProjectEdit(),
                        { guard: () => Boolean(editNameDraft.trim()) },
                      )}
                    />
                    <SfSelect
                      ariaLabel="编辑项目类型"
                      value={editTypeDraft}
                      options={PROJECT_TYPE_OPTIONS}
                      onChange={(v) => {
                        setEditTypeDraft(v);
                        if (v !== "content") setEditContentKindDraft("");
                      }}
                      style={{ minWidth: 130 }}
                    />
                    {editTypeDraft === "content" && (
                      <SfSelect
                        ariaLabel="编辑内容子类型"
                        value={editContentKindDraft}
                        options={CONTENT_KIND_OPTIONS}
                        onChange={setEditContentKindDraft}
                        style={{ minWidth: 145 }}
                      />
                    )}
                    <SfSelect
                      ariaLabel="编辑项目状态"
                      value={editStatusDraft}
                      options={PROJECT_STATUS_OPTIONS}
                      onChange={setEditStatusDraft}
                      style={{ minWidth: 112 }}
                    />
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      disabled={!editNameDraft.trim() || savingProjectEdit}
                      onClick={() => void handleSaveProjectEdit()}
                    >
                      {savingProjectEdit ? "保存中…" : "保存修改"}
                    </button>
                    <button
                      type="button"
                      className="sf-btn"
                      disabled={savingProjectEdit}
                      onClick={() => setEditingProject(false)}
                    >
                      取消
                    </button>
                  </div>
                )}

                {/* Double-Confirmed Delete Panel */}
                {confirmingDelete && (
                  <div
                    role="alert"
                    style={{
                      padding: "11px 13px",
                      borderRadius: 9,
                      background: "var(--sf-danger-soft)",
                      border: "1px solid var(--sf-danger-border)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 13.5, color: "var(--sf-danger)" }}>
                        二次确认：彻底删除项目「{detail.project.name}」（状态：{PROJECT_STATUS_ZH[detail.project.status] ?? detail.project.status}）
                      </strong>
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
                      当前受影响明细：工作线 <strong>{detail.streams.length}</strong> 条、关联会话 <strong>{detail.sessions.length}</strong> 个、关联文档 <strong>{detail.docs.length}</strong> 份、关联目录 <strong>{detail.roots.length}</strong> 个、关键成果 <strong>{detail.keyResults.length}</strong> 条、讨论组 <strong>{detail.rooms.length}</strong> 个。
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--sf-danger)" }}>
                      确认后将永久删除该项目记录，关联会话自动退回待认领未归属列表，记忆库中的历史记忆资产完整保留。
                    </div>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <button
                        type="button"
                        className="sf-btn sf-btn-danger"
                        disabled={deletingProject}
                        onClick={() => void handleDeleteProject()}
                      >
                        {deletingProject ? "正在删除…" : "确认彻底删除"}
                      </button>
                      <button
                        type="button"
                        className="sf-btn"
                        disabled={deletingProject}
                        onClick={() => setConfirmingDelete(false)}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}

                {/* Multi-Directory Roots Strip */}
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", paddingTop: 4, borderTop: "1px solid var(--sf-border)" }}>
                  <span style={{ fontSize: 12, color: "var(--sf-ink-3)", fontWeight: 500 }}>关联工作文件夹：</span>
                  {detail.roots.length === 0 ? (
                    <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                      暂未关联（支持为本项目或不同工作线绑定多个本地目录，也支持授权 BOT 自动绑定）
                    </span>
                  ) : (
                    detail.roots.map((r) => (
                      <span
                        key={r.rootId}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          padding: "2px 8px",
                          borderRadius: 6,
                          background: "var(--sf-surface-subtle)",
                          border: "1px solid var(--sf-border)",
                          fontSize: 12,
                        }}
                      >
                        {r.streamName && <Badge tone="accent">{r.streamName}</Badge>}
                        {r.label && <span style={{ color: "var(--sf-ink-2)", fontWeight: 500 }}>{r.label}</span>}
                        <span className="sf-mono" style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>{r.path}</span>
                        <button
                          type="button"
                          onClick={() => void handleRemoveRoot(r.rootId)}
                          title="解除目录关联"
                          style={{
                            appearance: "none",
                            border: "none",
                            background: "transparent",
                            color: "var(--sf-ink-3)",
                            cursor: "pointer",
                            padding: "0 2px",
                            fontSize: 13,
                            lineHeight: 1,
                          }}
                        >
                          ×
                        </button>
                      </span>
                    ))
                  )}
                  <button type="button" className="sf-btn" style={{ padding: "3px 9px", fontSize: 12 }} onClick={() => setAddingRoot((v) => !v)}>
                    {addingRoot ? "取消" : "+ 关联目录"}
                  </button>
                </div>

                {addingRoot && (
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", padding: "8px 10px", borderRadius: 8, background: "var(--sf-bg)" }}>
                    <input
                      className="sf-input sf-mono"
                      style={{ flex: 2, minWidth: 200 }}
                      placeholder="本地目录路径（如工作区或代码仓绝对路径）"
                      value={rootPathDraft}
                      onChange={(e) => setRootPathDraft(e.target.value)}
                      onKeyDown={createEnterHandler(
                        () => void handleAddRoot(),
                        { guard: () => Boolean(rootPathDraft.trim()) },
                      )}
                    />
                    <input
                      className="sf-input"
                      style={{ flex: 1, minWidth: 110 }}
                      placeholder="备注（如 前端仓库）"
                      value={rootLabelDraft}
                      onChange={(e) => setRootLabelDraft(e.target.value)}
                      onKeyDown={createEnterHandler(
                        () => void handleAddRoot(),
                        { guard: () => Boolean(rootPathDraft.trim()) },
                      )}
                    />
                    <SfSelect
                      ariaLabel="关联到工作线"
                      value={rootStreamDraft}
                      options={streamSelectOptions}
                      onChange={setRootStreamDraft}
                      style={{ minWidth: 140 }}
                    />
                    <button type="button" className="sf-btn sf-btn-primary" disabled={!rootPathDraft.trim()} onClick={() => void handleAddRoot()}>
                      确认关联
                    </button>
                  </div>
                )}

                {/* 3 Crisp One-Screen Sub-Tabs */}
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <div className="sf-subtabs" role="tablist" aria-label="项目工作台子页">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={subTab === "steering"}
                      className="sf-subtab"
                      data-active={subTab === "steering"}
                      onClick={() => setSubTab("steering")}
                    >
                      <span>推进小组 &amp; 提问</span>
                      {ticketBuckets.awaitingHuman.length > 0 && (
                        <Badge tone="danger">{ticketBuckets.awaitingHuman.length}</Badge>
                      )}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={subTab === "streams"}
                      className="sf-subtab"
                      data-active={subTab === "streams"}
                      onClick={() => setSubTab("streams")}
                    >
                      <span>工作线与进度 ({detail.streams.length})</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={subTab === "goals"}
                      className="sf-subtab"
                      data-active={subTab === "goals"}
                      onClick={() => setSubTab("goals")}
                    >
                      <span>目标、关键成果与文档</span>
                      {pendingProposalCount > 0 && (
                        <Badge tone="warn">{pendingProposalCount} 待确认</Badge>
                      )}
                    </button>
                  </div>
                </div>
              </section>

              {/* ── Sub-Tab 1: Live Steering Console + Roster + Goal Proposal Gate + Question Sidebar ── */}
              {subTab === "steering" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <GoalProposalBanner
                    projectKey={detail.project.key}
                    proposals={effectiveGoalProposals}
                    currentGoalContent={detail.goalDoc?.content}
                    onChanged={async () => {
                      await Promise.all([loadList(), loadDetail(detail.project.key)]);
                    }}
                    onError={setError}
                    onNotice={setNotice}
                  />

                  <ProjectRosterBar
                    projectKey={detail.project.key}
                    memberships={effectiveMemberships}
                    streams={detail.streams}
                    bots={bots}
                    openSession={props.openSession}
                    onChanged={async () => {
                      await Promise.all([loadList(), loadDetail(detail.project.key)]);
                      props.onOverviewChanged?.();
                    }}
                    onError={setError}
                    onNotice={setNotice}
                  />

                  <div className="sf-steering-grid">
                    {/* Left: Live Project Steering Console */}
                    <SteeringConsole
                      projectKey={detail.project.key}
                      projectId={detail.project.projectId}
                      rooms={detail.rooms}
                      selectedRoomId={selectedRoomId}
                      onSelectRoom={setSelectedRoomId}
                      steeringRoomId={detail.steeringRoom?.roomId ?? null}
                      memberships={effectiveMemberships}
                      streams={detail.streams}
                      messages={roomMessages}
                      onMessagesChanged={handleRefreshMessages}
                      onProjectChanged={async () => {
                        await loadDetail(detail.project.key);
                      }}
                      openSession={props.openSession}
                      onError={setError}
                      onNotice={setNotice}
                    />

                    {/* Right: Live Tiered Question Aggregation Sidebar */}
                    <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <div>
                        <strong style={{ fontSize: 14 }}>现场提问聚合栏</strong>
                        <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                          一线技术细节由负责人代答；仅需您拍板的升级问题会暂停阻塞并置顶于此
                        </div>
                      </div>
                    </div>

                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 10, maxHeight: 420 }}>
                      {/* Priority 1: Blocking Human Required */}
                      {ticketBuckets.awaitingHuman.length > 0 ? (
                        ticketBuckets.awaitingHuman.map((t) => (
                          <QuestionTicketCard
                            key={t.ticketId}
                            ticket={t}
                            onError={setError}
                            onAnswered={async () => {
                              setNotice("已提交答复，被暂停的执行 BOT 已立即恢复推进");
                              await Promise.all([loadList(), loadDetail(detail.project.key)]);
                            }}
                          />
                        ))
                      ) : (
                        <div
                          style={{
                            padding: "16px 12px",
                            borderRadius: 9,
                            background: "var(--sf-ok-soft)",
                            border: "1px solid var(--sf-ok-border)",
                            color: "var(--sf-ok)",
                            fontSize: 12.5,
                          }}
                        >
                          当前没有阻塞等待您拍板的问题。各工作线正在由负责人自主推进。
                        </div>
                      )}

                      {/* Priority 2: Currently with Team Leader / PM */}
                      {ticketBuckets.activeLeader.length > 0 && (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                            负责人正在现场处理 ({ticketBuckets.activeLeader.length})
                          </div>
                          {ticketBuckets.activeLeader.map((t) => (
                            <QuestionTicketCard
                              key={t.ticketId}
                              ticket={t}
                              onError={setError}
                              onAnswered={async () => {
                                await Promise.all([loadList(), loadDetail(detail.project.key)]);
                              }}
                            />
                          ))}
                        </div>
                      )}

                      {/* Priority 3: Folded Leader-Handled Audit */}
                      {ticketBuckets.handled.length > 0 && (
                        <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 8 }}>
                          <button
                            type="button"
                            className="sf-btn"
                            style={{ width: "100%", justifyContent: "space-between" }}
                            onClick={() => setShowLeaderAudit((v) => !v)}
                          >
                            <span>已现场答复记录（{ticketBuckets.handled.length} 条，免打扰留痕）</span>
                            <span>{showLeaderAudit ? "收起" : "展开查看"}</span>
                          </button>
                          {showLeaderAudit && (
                            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                              {ticketBuckets.handled.map((t) => (
                                <QuestionTicketCard
                                  key={t.ticketId}
                                  ticket={t}
                                  onError={setError}
                                  onAnswered={async () => {
                                    await loadDetail(detail.project.key);
                                  }}
                                />
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </section>
                  </div>
                </div>
              )}

              {/* ── Sub-Tab 2: Streams, Team Leaders, Two-Level Progress & Sessions ── */}
              {subTab === "streams" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <ProjectRosterBar
                    projectKey={detail.project.key}
                    memberships={effectiveMemberships}
                    streams={detail.streams}
                    bots={bots}
                    openSession={props.openSession}
                    onChanged={async () => {
                      await Promise.all([loadList(), loadDetail(detail.project.key)]);
                      props.onOverviewChanged?.();
                    }}
                    onError={setError}
                    onNotice={setNotice}
                  />
                  <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div>
                        <strong style={{ fontSize: 14 }}>工作线与时间线汇总进度</strong>
                        <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                          每条工作线由团队负责人 BOT 维护时间线任务树，按权重汇总形成项目总进度（权重不干涉后台调度）
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button type="button" className="sf-btn" onClick={() => void handleRunPatrol()}>
                          项目经理一键巡视
                        </button>
                        <button type="button" className="sf-btn sf-btn-primary" onClick={() => setCreatingStream((v) => !v)}>
                          {creatingStream ? "取消" : "+ 新建工作线"}
                        </button>
                      </div>
                    </div>

                    {patrolReport && (
                      <div
                        style={{
                          padding: "11px 13px",
                          borderRadius: 9,
                          background: "var(--sf-accent-soft)",
                          border: "1px solid var(--sf-accent-border)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <strong style={{ fontSize: 13 }}>项目巡视简报 · 总进度 {patrolReport.overallProgress.label}</strong>
                          <button type="button" className="sf-btn" style={{ padding: "2px 8px" }} onClick={() => setPatrolReport(null)}>
                            关闭
                          </button>
                        </div>
                        <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", display: "flex", gap: 14, flexWrap: "wrap" }}>
                          <span>关键成果：{patrolReport.keyResultsSummary.achieved}/{patrolReport.keyResultsSummary.total} 已达成</span>
                          {patrolReport.keyResultsSummary.atRisk > 0 && (
                            <span style={{ color: "var(--sf-warn)" }}>有风险：{patrolReport.keyResultsSummary.atRisk} 项</span>
                          )}
                          <span>待您必答：{patrolReport.awaitingHumanTickets} 条</span>
                          <span>负责人处理中：{patrolReport.routedLeaderTickets} 条</span>
                        </div>
                        {patrolReport.streams.some((s) => s.alert) && (
                          <div style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 12, color: "var(--sf-warn)" }}>
                            {patrolReport.streams.filter((s) => s.alert).map((s) => (
                              <div key={s.streamId}>• {s.name}：{s.alert}</div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {creatingStream && (
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", padding: 10, borderRadius: 8, background: "var(--sf-bg)" }}>
                        <input
                          className="sf-input"
                          style={{ flex: 1, minWidth: 140 }}
                          placeholder="工作线名称（如 研发线 / 设计线）"
                          value={streamNameDraft}
                          onChange={(e) => setStreamNameDraft(e.target.value)}
                        />
                        <input
                          className="sf-input"
                          style={{ flex: 1.5, minWidth: 160 }}
                          placeholder="职责简述（可选）"
                          value={streamDescDraft}
                          onChange={(e) => setStreamDescDraft(e.target.value)}
                        />
                        <SfSelect
                          ariaLabel="工作线负责人 BOT"
                          value={streamLeaderDraft}
                          options={botSelectOptions}
                          onChange={setStreamLeaderDraft}
                          style={{ minWidth: 150 }}
                        />
                        <input
                          type="number"
                          className="sf-input sf-num"
                          style={{ width: 84 }}
                          min={0}
                          max={1000}
                          value={streamWeightDraft}
                          onChange={(e) => setStreamWeightDraft(e.target.value)}
                          title="展示权重"
                        />
                        <button type="button" className="sf-btn sf-btn-primary" disabled={!streamNameDraft.trim()} onClick={() => void handleCreateStream()}>
                          确认新建
                        </button>
                      </div>
                    )}

                    {detail.streams.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)", padding: "8px 0" }}>
                        该项目尚未划分工作线。点击右上角「+ 新建工作线」并为每条线指定团队负责人 BOT。
                      </div>
                    ) : (
                      <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 300 }}>
                        {detail.streams.map((st) => {
                          const share =
                            totalWeight > 0 && st.progressWeight !== null
                              ? Math.round((st.progressWeight / totalWeight) * 100)
                              : null;
                          return (
                            <div
                              key={st.streamId}
                              style={{
                                padding: "10px 12px",
                                borderRadius: 9,
                                background: "var(--sf-surface-subtle)",
                                border: "1px solid var(--sf-border)",
                                display: "flex",
                                flexDirection: "column",
                                gap: 8,
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                  <strong style={{ fontSize: 13.5 }}>{st.name}</strong>
                                  <Badge tone="neutral">{st.sessionCount} 个会话</Badge>
                                  {st.status === "archived" && <Badge tone="neutral">已归档</Badge>}
                                  {st.description && <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>{st.description}</span>}
                                </div>
                                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                  <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>负责人：</span>
                                  <SfSelect
                                    ariaLabel={`${st.name} 负责人`}
                                    value={st.leaderBotId ?? ""}
                                    options={botSelectOptions}
                                    onChange={(v) => void handleAssignStreamLeader(st.streamId, v)}
                                    style={{ minWidth: 148 }}
                                  />
                                  {editingWeightId === st.streamId ? (
                                    <>
                                      <input
                                        type="number"
                                        min={0}
                                        max={1000}
                                        className="sf-input sf-num"
                                        style={{ width: 76 }}
                                        value={weightDraft}
                                        onChange={(e) => setWeightDraft(e.target.value)}
                                      />
                                      <button type="button" className="sf-btn sf-btn-primary" onClick={() => void handleSaveWeight(st.streamId)}>
                                        保存
                                      </button>
                                      <button type="button" className="sf-btn" onClick={() => setEditingWeightId(null)}>
                                        取消
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      <Badge tone="accent">
                                        {st.progressWeight !== null
                                          ? `权重 ${st.progressWeight}${share !== null ? `（占比 ${share}%）` : ""}`
                                          : "默认均分"}
                                      </Badge>
                                      <button
                                        type="button"
                                        className="sf-btn"
                                        onClick={() => {
                                          setEditingWeightId(st.streamId);
                                          setWeightDraft(String(st.progressWeight ?? 50));
                                        }}
                                      >
                                        调权重
                                      </button>
                                    </>
                                  )}
                                </div>
                              </div>
                              <HonestProgressBar progress={st.progress} />
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* Active Sessions + Unassigned Session Claiming */}
                  <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <strong style={{ fontSize: 14 }}>项目关联会话 ({detail.sessions.length})</strong>
                      <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>实时跟踪执行会话的时间线树与写入边界</span>
                    </div>

                    {detail.scopeOverlaps.length > 0 && (
                      <div
                        role="alert"
                        style={{
                          padding: "8px 11px",
                          borderRadius: 8,
                          background: "var(--sf-warn-soft)",
                          border: "1px solid var(--sf-warn-border)",
                          color: "var(--sf-warn)",
                          fontSize: 12.5,
                        }}
                      >
                        检测到 {detail.scopeOverlaps.length} 处并发写入范围重叠：{detail.scopeOverlaps[0]!.reason}
                      </div>
                    )}

                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 260 }}>
                      {detail.sessions.length === 0 ? (
                        <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                          当前项目尚无活跃会话。在关联目录下打开 DSH 会话会自动归属，或在下方认领现有会话。
                        </div>
                      ) : (
                        detail.sessions.map((sess) => {
                          const pres = presenceBySession.get(sess.sessionUid);
                          const streamName = detail.streams.find((s) => s.streamId === sess.streamId)?.name;
                          return (
                            <div
                              key={sess.sessionUid}
                              style={{
                                padding: "9px 11px",
                                borderRadius: 8,
                                background: "var(--sf-surface-subtle)",
                                border: "1px solid var(--sf-border)",
                                display: "flex",
                                flexDirection: "column",
                                gap: 6,
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                                  <StatusDot tone={SESSION_STATUS_META[sess.status]?.tone ?? "neutral"} />
                                  <strong style={{ fontSize: 13 }}>{sess.title || "未命名会话"}</strong>
                                  {streamName && <Badge tone="accent">{streamName}</Badge>}
                                </div>
                                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                  <SfSelect
                                    ariaLabel="切换执行 BOT"
                                    value={sess.botId}
                                    options={bots.map((b) => ({ value: b.botId, label: b.name }))}
                                    onChange={(v) => void handleSwitchBot(sess.sessionUid, v)}
                                    style={{ minWidth: 130 }}
                                  />
                                  {reassignProjectOptions.length > 0 && (
                                    <SfSelect
                                      ariaLabel="改归属项目"
                                      value={detail.project.projectId}
                                      options={reassignProjectOptions}
                                      onChange={(v) => void handleReassignSessionProject(sess.sessionUid, v)}
                                      style={{ minWidth: 140 }}
                                    />
                                  )}
                                  <button
                                    type="button"
                                    className="sf-btn"
                                    onClick={() => void handleUnclaimSession(sess.sessionUid)}
                                    title="将该会话移出当前项目，退回下方待认领列表"
                                  >
                                    移出项目
                                  </button>
                                  {props.openSession && (
                                    <button type="button" className="sf-btn" onClick={() => props.openSession!(sess.sessionId)}>
                                      跳转会话
                                    </button>
                                  )}
                                </div>
                              </div>
                              {sess.timelineSummary && <TimelineBar metrics={sess.timelineSummary} />}
                              {pres && pres.writeScopes.length > 0 && (
                                <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                                  声明写入范围：{pres.writeScopes.join("，")}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>

                    <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: 13, color: unassigned.length > 0 ? "var(--sf-warn)" : "var(--sf-ink-2)" }}>
                            待认领的未归属会话
                          </strong>
                          <span className="sf-num" style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                            {unassignedQuery.trim()
                              ? `匹配 ${filteredUnassigned.length} / 共 ${unassigned.length} 条`
                              : `共 ${unassigned.length} 条`}
                          </span>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <button
                            type="button"
                            className="sf-btn"
                            disabled={syncingSessions}
                            onClick={() => void handleSyncHostSessions()}
                          >
                            {syncingSessions ? "同步中…" : "同步 DSH 现有会话"}
                          </button>
                          {detail.streams.length > 0 && (
                            <SfSelect
                              ariaLabel="认领目标工作线"
                              value={claimStreamId}
                              options={streamSelectOptions}
                              onChange={setClaimStreamId}
                              style={{ minWidth: 160 }}
                            />
                          )}
                        </div>
                      </div>

                      {unassigned.length > 0 && (
                        <input
                          className="sf-input"
                          placeholder="按会话标题或工作目录路径搜索过滤…"
                          value={unassignedQuery}
                          onChange={(e) => setUnassignedQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (isImeComposing(e)) return;
                            if (e.key === "Escape" && unassignedQuery) {
                              e.preventDefault();
                              setUnassignedQuery("");
                            }
                          }}
                        />
                      )}

                      {unassigned.length === 0 ? (
                        <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                          当前没有未归属会话。可点击右上角「同步 DSH 现有会话」从左侧栏拉取未归档主会话。
                        </div>
                      ) : filteredUnassigned.length === 0 ? (
                        <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                          未找到匹配「{unassignedQuery.trim()}」的未归属会话。
                        </div>
                      ) : (
                        <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 280 }}>
                          {filteredUnassigned.map((u) => (
                            <div
                              key={u.sessionUid}
                              style={{
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: 8,
                                padding: "7px 10px",
                                borderRadius: 7,
                                background: "var(--sf-surface-subtle)",
                                border: "1px solid var(--sf-border)",
                              }}
                            >
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ fontSize: 12.5, fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  {u.title || "未命名会话"}
                                </div>
                                {u.cwd && (
                                  <div className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                    {u.cwd}
                                  </div>
                                )}
                              </div>
                              <button
                                type="button"
                                className="sf-btn sf-btn-primary"
                                disabled={detail.project.status === "archived"}
                                title={detail.project.status === "archived" ? "已归档项目不支持认领新会话，请先恢复推进" : undefined}
                                onClick={() => void handleClaimSession(u.sessionUid)}
                              >
                                归入本项目
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </section>
                </div>
              )}

              {/* ── Sub-Tab 3: Key Results (KR), Goal Document & Project Docs ── */}
              {subTab === "goals" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <GoalProposalBanner
                    projectKey={detail.project.key}
                    proposals={effectiveGoalProposals}
                    currentGoalContent={detail.goalDoc?.content}
                    onChanged={async () => {
                      await Promise.all([loadList(), loadDetail(detail.project.key)]);
                    }}
                    onError={setError}
                    onNotice={setNotice}
                  />
                  {/* Structured Key Results */}
                  <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div>
                        <strong style={{ fontSize: 14 }}>关键成果清单（您最关注的核心里程碑）</strong>
                        <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                          由您与项目经理 BOT 共同敲定；日常琐碎执行交由团队负责人消化，这里只呈现真正关乎成败的关键结果
                        </div>
                      </div>
                      <button type="button" className="sf-btn sf-btn-primary" onClick={() => setAddingKr((v) => !v)}>
                        {addingKr ? "取消" : "+ 新增关键成果"}
                      </button>
                    </div>

                    {addingKr && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 10, borderRadius: 8, background: "var(--sf-bg)" }}>
                        <input
                          className="sf-input"
                          placeholder="关键成果描述（如：第一集样片完成配音与成片验收）"
                          value={krTitleDraft}
                          onChange={(e) => setKrTitleDraft(e.target.value)}
                        />
                        <input
                          className="sf-input"
                          placeholder="验收标准（如：画面无穿帮、节奏达标并经您确认通过）"
                          value={krAcceptDraft}
                          onChange={(e) => setKrAcceptDraft(e.target.value)}
                        />
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                          <SfSelect
                            ariaLabel="关联工作线"
                            value={krStreamDraft}
                            options={streamSelectOptions}
                            onChange={setKrStreamDraft}
                            style={{ minWidth: 150 }}
                          />
                          <SfSelect
                            ariaLabel="负责 BOT"
                            value={krOwnerDraft}
                            options={botSelectOptions}
                            onChange={setKrOwnerDraft}
                            style={{ minWidth: 150 }}
                          />
                          <button type="button" className="sf-btn sf-btn-primary" disabled={!krTitleDraft.trim()} onClick={() => void handleSaveKr()}>
                            保存关键成果
                          </button>
                        </div>
                      </div>
                    )}

                    {detail.keyResults.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                        暂未登记关键成果。点击右上角「+ 新增关键成果」，或在推进小组中让项目经理 BOT 帮您梳理。
                      </div>
                    ) : (
                      <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 7, maxHeight: 240 }}>
                        {detail.keyResults.map((kr) => {
                          const km = KR_STATUS_META[kr.status] ?? { label: kr.status, tone: "neutral" as const };
                          return (
                            <div
                              key={kr.krId}
                              style={{
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: 10,
                                padding: "9px 11px",
                                borderRadius: 8,
                                background: "var(--sf-surface-subtle)",
                                border: "1px solid var(--sf-border)",
                                flexWrap: "wrap",
                              }}
                            >
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                  <Badge tone={km.tone}>{km.label}</Badge>
                                  <strong style={{ fontSize: 13.5 }}>{kr.title}</strong>
                                  {kr.streamName && <Badge tone="neutral">{kr.streamName}</Badge>}
                                  {kr.ownerBotName && <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>负责：{kr.ownerBotName}</span>}
                                </div>
                                {kr.acceptance && (
                                  <div style={{ fontSize: 12, color: "var(--sf-ink-2)", marginTop: 3 }}>
                                    验收标准：{kr.acceptance}
                                  </div>
                                )}
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                                <SfSelect
                                  ariaLabel="更新关键成果状态"
                                  value={kr.status}
                                  options={KR_STATUS_OPTIONS}
                                  onChange={(v) => void handleUpdateKrStatus(kr, v)}
                                  style={{ minWidth: 104 }}
                                />
                                <button type="button" className="sf-btn" onClick={() => void handleDeleteKr(kr.krId)}>
                                  移除
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* Isolated GoalBlock with key={detail.project.key} */}
                  <GoalBlock
                    key={detail.project.key}
                    projectKey={detail.project.key}
                    projectName={detail.project.name}
                    goalDoc={detail.goalDoc}
                    onSaved={async () => {
                      await Promise.all([loadList(), loadDetail(detail.project.key)]);
                    }}
                  />

                  {/* Project Docs */}
                  {detail.docs.length > 0 && (
                    <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <strong style={{ fontSize: 14 }}>项目文档 ({detail.docs.length})</strong>
                      <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 200 }}>
                        {detail.docs.map((d) => (
                          <div
                            key={d.docId}
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: 8,
                              padding: "7px 10px",
                              borderRadius: 7,
                              background: "var(--sf-surface-subtle)",
                              border: "1px solid var(--sf-border)",
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                              <strong style={{ fontSize: 13 }}>{d.title}</strong>
                              <Badge tone="neutral">v{d.version}</Badge>
                            </div>
                            <button type="button" className="sf-btn" onClick={() => void handlePreviewDoc(d.docId)}>
                              预览正文
                            </button>
                          </div>
                        ))}
                      </div>
                      {previewDoc && (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                            <strong style={{ fontSize: 13 }}>{previewDoc.doc.title}（v{previewDoc.doc.version}）</strong>
                            <div style={{ display: "flex", gap: 6 }}>
                              <CopyButton
                                text={previewDoc.content}
                                label="复制正文"
                                onFallback={() => setNotice("请手动选中下方预览正文复制。")}
                              />
                              <button type="button" className="sf-btn" onClick={() => setPreviewDoc(null)}>关闭预览</button>
                            </div>
                          </div>
                          <pre className="sf-pre" style={{ maxHeight: 240 }}>{previewDoc.content}</pre>
                        </div>
                      )}
                    </section>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
