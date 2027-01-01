/**
 * LivePartnersPage — real data assembly for the「伙伴」top-level page.
 *
 * Loads GET /bots (filtering status==="active"), resolves each active bot's
 * mounted functions through GET /functions/:id, and exposes async commands that
 * map every workshop / detail / partner action to its real HTTP endpoint. All
 * mapping is done by pure functions in livePartnersMapper.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import { PartnersStudio, type PartnersStudioProps } from "./PartnersStudio.tsx";
import {
  addCase,
  createBot,
  createFunction,
  createLongTerm,
  createRevision,
  draftFunctionWithAi,
  getFunctionDetail,
  getInjectionReceipt,
  getMemoryBuckets,
  getProjectRoster,
  importFunction,
  listAiTasks,
  listBots,
  listFunctions,
  listPolicies,
  listProjectsClassic,
  mergeFunctions,
  mountBotFunction,
  patchMemoryVisibility,
  patchN1Bot,
  publishRevision,
  readLongTerm,
  recordOutcome,
  rollbackFunction,
  submitRevision,
  unmountBotFunction,
  updateBotVersion,
  updateLongTerm,
  updateRevision,
  type ApiAiTask,
  type ApiBot,
  type ApiFunctionBrief,
  type ApiFunctionDetail,
  type ApiInjectionReceipt,
  type ApiMemoryBuckets,
  type ApiMemoryItem,
  type RevisionPayload,
} from "./livePartnersApi.ts";
import {
  buildPredictionJson,
  mapBotToPartner,
  mapFunctionBrief,
  mapFunctionDetail,
  mapPoliciesForBot,
  stepsToBackend,
} from "./livePartnersMapper.ts";
import {
  normalizedLines,
  type FunctionDef,
  type FunctionDraftState,
  type PartnerDef,
} from "./model.ts";
import type {
  AiRequestInput,
  AiTaskState,
  CaseInput,
  CreateFunctionInput,
  LongTermSaveInput,
  MemoryItemView,
  PartnerCreateInput,
  PartnerMemoryView,
  PartnerPositionView,
  PartnerUpdateInput,
  PartnersNavTarget,
  ReceiptRow,
} from "./livePartnersTypes.ts";

export type { PartnersNavTarget } from "./livePartnersTypes.ts";

export interface LivePartnersPageProps {
  readonly isActive?: boolean;
  readonly navTarget?: PartnersNavTarget | null;
  readonly onNavTargetHandled?: (seq: number) => void;
  readonly onOpenSheHome: () => void;
  readonly onOpenSettings?: (section?: string, anchor?: string) => void;
  readonly onOpenProjectField?: (projectKey: string, view?: "settings" | "materials" | "sessions") => void;
  readonly registerLeaveGuard?: (guard: (proceed: () => void, reason?: string) => void) => () => void;
  /** Optional deep-entry props for embedded/controlled use (the shell always mounts at「全部伙伴」). */
  readonly initialLens?: "all" | "detail" | "revision" | "functions";
  readonly initialPartnerId?: string;
  readonly initialFunctionId?: string;
  readonly onReceipt?: (message: string) => void;
}

function mappedTask(task: ApiAiTask): AiTaskState {
  return {
    taskId: task.taskId,
    kind: task.kind,
    scope: task.scope,
    status: task.status,
    parkReason: task.parkReason ?? null,
    result: task.result,
    updatedAt: task.updatedAt,
  };
}

function memoryItemView(item: ApiMemoryItem, categoryId: string, categoryLabel: string): MemoryItemView {
  return {
    entryId: item.entryId,
    title: item.title ?? "",
    excerpt: item.excerpt ?? "",
    kind: item.kind ?? "",
    kindLabel: item.kindLabel ?? "记忆",
    updatedAt: item.updatedAt ?? "",
    pinned: item.pinned === true,
    aiVisible: item.aiVisible !== false,
    sourceCount: typeof item.sourceCount === "number" ? item.sourceCount : 0,
    categoryId,
    categoryLabel,
  };
}

function mapBuckets(buckets: ApiMemoryBuckets): PartnerMemoryView {
  const longTerm = (buckets.longTerm ?? []).map((item) => memoryItemView(item, "long-term", "长期记忆"));
  const groups = (buckets.projects ?? []).map((project) => {
    const projectId = project.projectId ?? "";
    const projectName = project.projectName ?? "未命名现场";
    return {
      projectId,
      projectName,
      shared: (project.shared ?? []).map((item) =>
        memoryItemView(item, `shared-${projectId}`, `${projectName} · 共享`),
      ),
      personal: (project.personal ?? []).map((item) =>
        memoryItemView(item, `personal-${projectId}`, `${projectName} · 个人`),
      ),
    };
  });
  return {
    botId: buckets.botId,
    longTerm,
    groups,
    totalCount: typeof buckets.totalCount === "number" ? buckets.totalCount : 0,
  };
}

function flattenReceipts(data: ApiInjectionReceipt): ReceiptRow[] {
  const sessions = new Map<string, string>();
  for (const session of data.sessions ?? []) {
    if (session.sessionUid) sessions.set(session.sessionUid, session.title ?? session.sessionUid);
  }
  const rows: ReceiptRow[] = [];
  let index = 0;
  for (const batch of data.ledger?.batches ?? []) {
    // Real W3InjectionReceiptBatch shape: { traceId, ts, sessionUid, projectId, entries };
    // time and session live on the batch, never on each entry.
    const sessionUid = typeof batch.sessionUid === "string" ? batch.sessionUid : "";
    const sessionName =
      (sessionUid && sessions.get(sessionUid)) || (sessionUid ? `会话 ${sessionUid}` : "未关联会话");
    const tsRaw = typeof batch.ts === "string" ? batch.ts : "";
    const time = tsRaw ? tsRaw.slice(0, 16).replace("T", " ") : "时间未记录";
    for (const raw of batch.entries ?? []) {
      index += 1;
      const title = typeof raw.title === "string" && raw.title ? raw.title : "记忆条目";
      const kindLabel = typeof raw.kindLabel === "string" && raw.kindLabel ? `（${raw.kindLabel}）` : "";
      const excerpt = typeof raw.excerpt === "string" && raw.excerpt ? ` · ${raw.excerpt}` : "";
      rows.push({
        id: `${typeof raw.entryId === "string" ? raw.entryId : "receipt"}-${index}`,
        time,
        session: sessionName,
        status: "loaded",
        detail: `「${title}」${kindLabel}已注入本次会话上下文${excerpt}`,
      });
    }
  }
  return rows;
}

export function LivePartnersPage(props: LivePartnersPageProps): ReactElement {
  const navigator = useSuperfishNavigator();
  const [partners, setPartners] = useState<PartnerDef[]>([]);
  const [flagshipPartner, setFlagshipPartner] = useState<PartnerDef | null>(null);
  const [detailsById, setDetailsById] = useState<Record<string, FunctionDef>>({});
  const [mountsByPartner, setMountsByPartner] = useState<Readonly<Record<string, readonly string[]>>>({});
  const [positionsByBotId, setPositionsByBotId] = useState<Readonly<Record<string, readonly PartnerPositionView[]>>>({});
  const [allBriefs, setAllBriefs] = useState<readonly ApiFunctionBrief[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const botToPartnerRef = useRef<Map<string, string>>(new Map());
  const flagshipIdRef = useRef<string | null>(null);
  const functionsRef = useRef<FunctionDef[]>([]);
  functionsRef.current = Object.values(detailsById);
  const mountsRef = useRef<Readonly<Record<string, readonly string[]>>>({});
  mountsRef.current = mountsByPartner;

  const syncBots = useCallback((bots: readonly ApiBot[]): { readonly cards: PartnerDef[]; readonly flagship: PartnerDef | null } => {
    const active = bots.filter((bot) => bot.status === "active");
    const map = new Map<string, string>();
    for (const bot of active) map.set(bot.botId, bot.roleKey ?? bot.botId);
    botToPartnerRef.current = map;
    const flagshipBot = active.find((bot) => bot.isFlagship === true) ?? null;
    flagshipIdRef.current = flagshipBot ? flagshipBot.roleKey ?? flagshipBot.botId : null;
    const flagship = flagshipBot ? mapBotToPartner(flagshipBot) : null;
    const cards = active.filter((bot) => bot.isFlagship !== true).map(mapBotToPartner);
    const mounts: Record<string, readonly string[]> = {};
    for (const bot of active) {
      const partnerId = bot.roleKey ?? bot.botId;
      const ids: string[] = [];
      for (const brief of bot.mountedFunctions ?? []) {
        const fid = brief.functionId ?? brief.slug;
        if (fid && !ids.includes(fid)) ids.push(fid);
      }
      mounts[partnerId] = ids;
    }
    setFlagshipPartner(flagship);
    setPartners(cards);
    setMountsByPartner(mounts);
    return { cards, flagship };
  }, []);

  const resolvePartnerId = useCallback((detail: ApiFunctionDetail, fallback?: string): string => {
    const existing = functionsRef.current.find((fn) => fn.id === detail.functionId);
    if (existing) return existing.partnerId;
    for (const [pid, ids] of Object.entries(mountsRef.current)) {
      if (ids.includes(detail.functionId) && pid !== flagshipIdRef.current) return pid;
    }
    for (const mounted of detail.mountedBots ?? []) {
      const pid = botToPartnerRef.current.get(mounted.botId);
      if (pid && pid !== flagshipIdRef.current) return pid;
    }
    if (detail.ownerBotId) {
      const pid = botToPartnerRef.current.get(detail.ownerBotId);
      if (pid) return pid;
    }
    if (fallback) return fallback;
    for (const mounted of detail.mountedBots ?? []) {
      const pid = botToPartnerRef.current.get(mounted.botId);
      if (pid) return pid;
    }
    return flagshipIdRef.current ?? "";
  }, []);

  const upsertFunction = useCallback((fn: FunctionDef): void => {
    setDetailsById((prev) => ({ ...prev, [fn.id]: fn }));
  }, []);

  const refreshFunction = useCallback(
    async (functionId: string, fallbackPartnerId?: string): Promise<FunctionDef> => {
      const detail = await getFunctionDetail(functionId);
      const partnerId = resolvePartnerId(detail, fallbackPartnerId);
      const mapped = mapFunctionDetail(detail, partnerId);
      upsertFunction(mapped.func);
      return mapped.func;
    },
    [resolvePartnerId, upsertFunction],
  );

  const loadPositions = useCallback(async (): Promise<void> => {
    try {
      const projects = await listProjectsClassic();
      const roles: Record<string, string> = { pm: "项目经理", leader: "负责人", worker: "执行成员" };
      const rosters = await Promise.all(
        projects.map(async (project) => {
          const key = project.key || project.projectId;
          if (!key) return null;
          try {
            return { project, roster: await getProjectRoster(key) };
          } catch {
            return null;
          }
        }),
      );
      const map: Record<string, PartnerPositionView[]> = {};
      for (const item of rosters) {
        if (!item) continue;
        const projectKey = item.roster.projectKey || item.project.key || item.roster.projectId || item.project.projectId || "";
        const projectName = item.roster.projectName || item.project.name || projectKey;
        for (const membership of item.roster.memberships ?? []) {
          if (!membership.botId) continue;
          if (membership.status && membership.status !== "active") continue;
          if (membership.archived === true) continue;
          const roleLabel = (membership.role && roles[membership.role]) || membership.role || "成员";
          const list = map[membership.botId] ?? (map[membership.botId] = []);
          const entry: PartnerPositionView = { projectKey, projectName, roleLabel };
          if (!list.some((existing) => existing.projectKey === projectKey && existing.roleLabel === roleLabel)) list.push(entry);
        }
      }
      setPositionsByBotId(map);
    } catch {
      // Read-only position tags are optional; a failed roster read never blocks the page.
      setPositionsByBotId({});
    }
  }, []);

  const loadAll = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      const bots = await listBots();
      syncBots(bots);
      const active = bots.filter((bot) => bot.status === "active");
      const jobs = new Map<string, { functionId: string; partnerId: string }>();
      for (const bot of active) {
        const partnerId = bot.roleKey ?? bot.botId;
        const isFlagship = bot.isFlagship === true;
        for (const brief of bot.mountedFunctions ?? []) {
          const fid = brief.functionId ?? brief.slug;
          if (!fid) continue;
          const existing = jobs.get(fid);
          if (!existing || (existing.partnerId === flagshipIdRef.current && !isFlagship)) {
            jobs.set(fid, { functionId: fid, partnerId });
          }
        }
      }
      // Load the full catalogue briefs first so every function (including the
      // unmounted ones) is reachable without selecting a partner.
      try {
        setAllBriefs(await listFunctions());
      } catch {
        setAllBriefs([]);
      }
      // Pre-load full details for the functions that are actively mounted so
      // the gallery representatives and「打开修订」work without extra clicks.
      const loaded = await Promise.all(
        [...jobs.values()].map(async (job) => {
          try {
            const detail = await getFunctionDetail(job.functionId);
            return mapFunctionDetail(detail, job.partnerId).func;
          } catch {
            return null;
          }
        }),
      );
      const map: Record<string, FunctionDef> = {};
      for (const fn of loaded) {
        if (fn) map[fn.id] = fn;
      }
      setDetailsById(map);
      functionsRef.current = Object.values(map);
      await loadPositions();
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "读取伙伴数据失败");
    } finally {
      setLoading(false);
    }
  }, [loadPositions, syncBots]);

  useEffect(() => {
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial load once
  }, []);

  const reloadBriefs = useCallback(async (): Promise<void> => {
    try {
      setAllBriefs(await listFunctions());
    } catch {
      /* briefs only feed merge candidates; detailed functions still work */
    }
  }, []);

  // ---- Revision payload helper (shared by save / submit / publish) --------
  const buildPayload = useCallback(
    (detail: ApiFunctionDetail, draft: FunctionDraftState, sourcePrediction: Readonly<Record<string, unknown>> | undefined): RevisionPayload => {
      const fallbackBody = (detail.body ?? "").trim() || `# ${detail.name}\n\n${(detail.summary ?? "").trim() || "待补充职能说明"}`;
      return {
        body: draft.body.trim() ? draft.body : fallbackBody,
        steps: stepsToBackend(draft),
        covers: normalizedLines(draft.covers),
        doesNotCover: normalizedLines(draft.doesNotCover),
        whyChange: draft.whyChange,
        predictionJson: buildPredictionJson(draft, sourcePrediction),
      };
    },
    [],
  );

  const latestRevisions = (detail: ApiFunctionDetail) => {
    const sorted = [...(detail.revisions ?? [])].sort((a, b) => b.revision - a.revision);
    const draft = sorted.find((rev) => rev.status === "draft") ?? null;
    const proposed = sorted.find((rev) => rev.status === "proposed") ?? null;
    const candidate = (() => {
      if (draft && proposed) return draft.revision >= proposed.revision ? draft : proposed;
      return draft ?? proposed ?? null;
    })();
    const existingPrediction =
      candidate?.predictionJson ??
      sorted.find((rev) => rev.revisionId === detail.currentRevisionId)?.predictionJson ??
      sorted[0]?.predictionJson;
    return { draft, proposed, candidate, existingPrediction };
  };

  // ---- Real commands -------------------------------------------------------
  const saveDraftCommand = useCallback<NonNullable<PartnersStudioProps["saveDraftCommand"]>>(
    async (functionId, draft) => {
      const detail = await getFunctionDetail(functionId);
      const { draft: draftRev, existingPrediction } = latestRevisions(detail);
      const payload = buildPayload(detail, draft, existingPrediction);
      if (draftRev) await updateRevision(draftRev.revisionId, payload);
      else await createRevision(functionId, payload);
      return refreshFunction(functionId);
    },
    [buildPayload, refreshFunction],
  );

  const submitReviewCommand = useCallback<NonNullable<PartnersStudioProps["submitReviewCommand"]>>(
    async (functionId, draft) => {
      const detail = await getFunctionDetail(functionId);
      const { draft: draftRev, existingPrediction } = latestRevisions(detail);
      const payload = buildPayload(detail, draft, existingPrediction);
      let targetId: string;
      if (draftRev) {
        await updateRevision(draftRev.revisionId, payload);
        targetId = draftRev.revisionId;
      } else {
        const created = await createRevision(functionId, payload);
        targetId = created.revisionId;
      }
      await submitRevision(targetId);
      return refreshFunction(functionId);
    },
    [buildPayload, refreshFunction],
  );

  const publishCommand = useCallback<NonNullable<PartnersStudioProps["publishCommand"]>>(
    async (functionId, draft) => {
      const detail = await getFunctionDetail(functionId);
      const { draft: draftRev, proposed, existingPrediction } = latestRevisions(detail);
      let targetId: string;
      let targetProposalKind: string | undefined;
      const candidateDraftNewer = draftRev && !proposed ? true : draftRev && proposed ? draftRev.revision >= proposed.revision : false;
      if (candidateDraftNewer && draftRev) {
        await updateRevision(draftRev.revisionId, buildPayload(detail, draft, existingPrediction));
        targetId = draftRev.revisionId;
        targetProposalKind =
          typeof draftRev.contextJson?.proposalKind === "string" ? draftRev.contextJson.proposalKind : undefined;
      } else if (proposed && (!draftRev || proposed.revision > draftRev.revision)) {
        targetId = proposed.revisionId;
        targetProposalKind =
          typeof proposed.contextJson?.proposalKind === "string" ? proposed.contextJson.proposalKind : undefined;
      } else {
        const payload = buildPayload(detail, draft, existingPrediction);
        if (draft.criteria.trim() || draft.prediction.trim()) {
          // No open revision yet: a deprecate intent cannot be inferred from
          // server context, so only explicit merge context could apply here.
        }
        const created = await createRevision(functionId, payload);
        targetId = created.revisionId;
        targetProposalKind =
          typeof created.contextJson?.proposalKind === "string" ? created.contextJson.proposalKind : undefined;
      }
      const publishIntent: "normal" | "deprecate" = targetProposalKind === "deprecate" ? "deprecate" : "normal";
      await publishRevision(targetId, { publishIntent });
      return refreshFunction(functionId);
    },
    [buildPayload, refreshFunction],
  );

  const newRevisionCommand = useCallback<NonNullable<PartnersStudioProps["newRevisionCommand"]>>(
    async (functionId, draft) => {
      const detail = await getFunctionDetail(functionId);
      const { candidate, existingPrediction } = latestRevisions(detail);
      const ctx = candidate?.contextJson ?? {};
      const payload: {
        body: string;
        steps?: RevisionPayload["steps"];
        covers?: RevisionPayload["covers"];
        doesNotCover?: RevisionPayload["doesNotCover"];
        whyChange?: string;
        predictionJson?: Readonly<Record<string, unknown>>;
        proposalKind?: "create" | "improve" | "deprecate" | "merge";
        mergeSourceIds?: readonly string[];
        mergeStrategy?: "deep_copy";
      } = {
        ...buildPayload(detail, draft, existingPrediction),
      };
      const kind = typeof ctx.proposalKind === "string" ? ctx.proposalKind : "";
      if (kind === "create" || kind === "improve" || kind === "deprecate" || kind === "merge") {
        payload.proposalKind = kind;
      }
      if (kind === "merge") {
        // Real /functions/merge writes `mergedFrom` into the source proposal's
        // contextJson, while submitFunctionRevisionProposal enforces
        // `mergeStrategy:"deep_copy"` + non-empty `mergeSourceIds` on the new
        // draft. Read both shapes so a draft copied from a real merge proposal
        // can pass the backend submit gate.
        const rawSources = Array.isArray(ctx.mergeSourceIds)
          ? ctx.mergeSourceIds
          : Array.isArray(ctx.mergedFrom)
            ? ctx.mergedFrom
            : [];
        const sources = rawSources.map(String).filter(Boolean);
        if (sources.length > 0) {
          payload.mergeSourceIds = sources;
          payload.mergeStrategy = "deep_copy";
        }
      }
      await createRevision(functionId, payload);
      return refreshFunction(functionId);
    },
    [buildPayload, refreshFunction],
  );

  const rollbackCommand = useCallback<NonNullable<PartnersStudioProps["rollbackCommand"]>>(
    async (functionId, targetRevisionId, reason) => {
      const detail = await getFunctionDetail(functionId);
      if (!detail.currentRevisionId) throw new Error("当前职能还没有线上生效修订，无法回滚");
      await rollbackFunction(functionId, {
        targetRevisionId,
        expectedCurrentRevisionId: detail.currentRevisionId,
        reason: reason.trim() || "回滚到历史版本",
      });
      return refreshFunction(functionId);
    },
    [refreshFunction],
  );

  const recordOutcomeCommand = useCallback<NonNullable<PartnersStudioProps["recordOutcomeCommand"]>>(
    async (functionId, input) => {
      await recordOutcome(functionId, {
        success: input.success,
        ...(input.revisionId ? { revisionId: input.revisionId } : {}),
        note: input.note.slice(0, 200),
      });
      return refreshFunction(functionId);
    },
    [refreshFunction],
  );

  const addCaseCommand = useCallback<NonNullable<PartnersStudioProps["addCaseCommand"]>>(
    async (functionId, input: CaseInput) => {
      await addCase(functionId, {
        kind: input.kind,
        title: input.title,
        ...(input.input && input.input.trim() ? { input: { text: input.input } } : {}),
        expectedBehavior: input.expectedBehavior,
        avoidBehavior: input.avoidBehavior,
      });
      return refreshFunction(functionId);
    },
    [refreshFunction],
  );

  const draftAiCommand = useCallback<NonNullable<PartnersStudioProps["draftAiCommand"]>>(
    async (functionId, input: AiRequestInput) => {
      const task = await draftFunctionWithAi(functionId, {
        whyChange: input.whyChange,
        proposalKind: input.proposalKind,
        ...(input.mergeSourceIds ? { mergeSourceIds: input.mergeSourceIds } : {}),
      });
      return mappedTask(task);
    },
    [],
  );

  const pollAiTaskCommand = useCallback<NonNullable<PartnersStudioProps["pollAiTaskCommand"]>>(async (taskId) => {
    const tasks = await listAiTasks();
    const found = tasks.find((task) => task.taskId === taskId);
    if (!found) {
      // /evolution/tasks only returns the latest 40 tasks of every kind: absence
      // is NOT failure. Keep polling (the dialog times out honestly after 5 min).
      return { taskId, status: "unknown", parkReason: null };
    }
    return mappedTask(found);
  }, []);

  const mergeFunctionsCommand = useCallback<NonNullable<PartnersStudioProps["mergeFunctionsCommand"]>>(
    async (targetFunctionId, sourceIds, whyChange, draft) => {
      const detail = await getFunctionDetail(targetFunctionId);
      const { existingPrediction } = latestRevisions(detail);
      const sources = await Promise.all(sourceIds.map((id) => getFunctionDetail(id)));
      const dedupe = (items: readonly string[]): string[] => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const raw of items) {
          const clean = raw.trim();
          if (!clean) continue;
          const key = clean.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(clean);
        }
        return out;
      };
      const bodyParts = [
        draft.body.trim(),
        ...sources
          .filter((source) => (source.body ?? "").trim().length > 0)
          .map((source) => `## 合并自职能：${source.name} (${source.slug ?? source.functionId})\n\n${(source.body ?? "").trim()}`),
      ].filter(Boolean);
      const body = bodyParts.join("\n\n") || `# ${detail.name}\n\n${(detail.summary ?? "").trim()}`;
      const stepKey = (step: { title?: string; instruction?: string }): string =>
        `${(step.title ?? "").trim().toLowerCase()}\n${(step.instruction ?? "").trim().toLowerCase()}`;
      const seenSteps = new Set<string>();
      const steps: Array<{
        ordinal: number;
        title: string;
        instruction: string;
        acceptance: string;
        evidenceRequired: boolean;
      }> = [];
      const pushStep = (step: { title?: string; instruction?: string; acceptance?: string; evidenceRequired?: boolean }): void => {
        const key = stepKey(step);
        if (seenSteps.has(key)) return;
        seenSteps.add(key);
        steps.push({
          ordinal: steps.length + 1,
          title: (step.title ?? "").trim() || `步骤 ${steps.length + 1}`,
          instruction: (step.instruction ?? "").trim() || (step.title ?? "").trim() || `步骤 ${steps.length + 1}`,
          acceptance: (step.acceptance ?? "").trim() || "步骤已完成且有可核查产物",
          evidenceRequired: step.evidenceRequired !== false,
        });
      };
      for (const step of stepsToBackend(draft)) pushStep(step);
      for (const source of sources) for (const step of source.steps ?? []) pushStep(step);
      const covers = dedupe([...normalizedLines(draft.covers), ...sources.flatMap((source) => [...(source.covers ?? [])])]);
      const doesNotCover = dedupe([
        ...normalizedLines(draft.doesNotCover),
        ...sources.flatMap((source) => [...(source.doesNotCover ?? [])]),
      ]);
      await mergeFunctions({
        targetFunctionId,
        sourceFunctionIds: sourceIds,
        whyChange: whyChange || `合并 ${sourceIds.length} 项来源职能`,
        targetStatus: "proposed",
        body,
        steps,
        covers,
        doesNotCover,
        predictionJson: buildPredictionJson(draft, existingPrediction),
      });
      await reloadBriefs();
      return refreshFunction(targetFunctionId);
    },
    [buildPayload, refreshFunction, reloadBriefs],
  );

  const reloadFunctionCommand = useCallback<NonNullable<PartnersStudioProps["reloadFunctionCommand"]>>(
    async (functionId) => {
      await reloadBriefs();
      return refreshFunction(functionId);
    },
    [refreshFunction, reloadBriefs],
  );

  // ---- Partner writes ------------------------------------------------------
  const createPartnerCommand = useCallback<NonNullable<PartnersStudioProps["createPartnerCommand"]>>(
    async (input: PartnerCreateInput) => {
      const created = await createBot({
        name: input.name,
        ...(input.whenText ? { whenText: input.whenText } : {}),
        ...(input.expectedText ? { expectedText: input.expectedText } : {}),
        ...(input.avoidText ? { avoidText: input.avoidText } : {}),
      });
      if (input.bio && input.bio.trim()) {
        try {
          await patchN1Bot(created.botId, { bio: input.bio.trim() });
        } catch (error) {
          await listBots().then(syncBots).catch(() => undefined);
          throw new Error(`伙伴已创建，但职责简介保存失败：${error instanceof Error ? error.message : "未知原因"}`);
        }
      }
      const bots = await listBots();
      syncBots(bots);
      const fresh = bots.find((bot) => bot.botId === created.botId) ?? created;
      const mapped = mapBotToPartner(fresh);
      if (fresh.isFlagship) setFlagshipPartner(mapped);
      else setPartners((prev) => [...prev.filter((item) => item.id !== mapped.id), mapped]);
      return mapped;
    },
    [syncBots],
  );

  const updatePartnerCommand = useCallback<NonNullable<PartnersStudioProps["updatePartnerCommand"]>>(
    async (partner, input: PartnerUpdateInput) => {
      const patchProfile: { name?: string; bio?: string } = {};
      if (typeof input.name === "string" && input.name.trim() !== partner.name) patchProfile.name = input.name.trim();
      if (typeof input.bio === "string" && input.bio.trim() !== (partner.bio ?? "")) patchProfile.bio = input.bio.trim();
      if (Object.keys(patchProfile).length > 0) {
        await patchN1Bot(partner.botId, patchProfile);
      }
      const patchContract: { whenText?: string; expectedText?: string; avoidText?: string } = {};
      if (typeof input.whenText === "string" && input.whenText !== (partner.whenText ?? "")) patchContract.whenText = input.whenText;
      if (typeof input.expectedText === "string" && input.expectedText !== (partner.expectedText ?? "")) patchContract.expectedText = input.expectedText;
      if (!partner.avoidFrozen && typeof input.avoidText === "string" && input.avoidText !== (partner.avoidText ?? "")) {
        patchContract.avoidText = input.avoidText;
      }
      if (Object.keys(patchContract).length > 0) {
        try {
          await updateBotVersion(partner.botId, patchContract);
        } catch (error) {
          const bots = await listBots().catch(() => null);
          if (bots) syncBots(bots);
          throw new Error(`资料已保存，但角色契约保存失败：${error instanceof Error ? error.message : "未知原因"}`);
        }
      }
      const bots = await listBots();
      syncBots(bots);
      const fresh = bots.find((bot) => bot.botId === partner.botId);
      return fresh ? mapBotToPartner(fresh) : { ...partner, ...(input.name ? { name: input.name.trim() } : {}) };
    },
    [syncBots],
  );

  const createFunctionCommand = useCallback<NonNullable<PartnersStudioProps["createFunctionCommand"]>>(
    async (partner, input: CreateFunctionInput) => {
      const name = input.name.trim();
      const summary = input.summary.trim();
      if (!name || !summary) throw new Error("请填写职能名称与一句说明");
      const slug = `fn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const body = `# ${name}\n\n${summary}`;
      const created = await createFunction({ name, slug, summary, body });
      const firstStep = input.firstStep.trim() || summary;
      const revPayload: RevisionPayload = {
        body,
        steps: [
          {
            ordinal: 1,
            title: firstStep.slice(0, 60),
            instruction: firstStep,
            acceptance: "步骤已完成且有可核查产物",
            evidenceRequired: true,
          },
        ],
        covers: [],
        doesNotCover: [],
        whyChange: "新建职能草稿",
        predictionJson: { summary: summary, criteriaSummary: "" },
      };
      try {
        // Real backend POST /functions already created draft revision 1 and
        // pointed current_revision_id at it. Fill that existing draft instead
        // of leaving it orphaned and creating a second draft.
        const freshDetail = await getFunctionDetail(created.functionId);
        const existingDraft = latestRevisions(freshDetail).draft;
        if (existingDraft) await updateRevision(existingDraft.revisionId, revPayload);
        else await createRevision(created.functionId, revPayload);
      } catch (error) {
        throw new Error(`职能已创建，但首个草稿修订保存失败：${error instanceof Error ? error.message : "未知原因"}`);
      }
      await reloadBriefs();
      const detail = await getFunctionDetail(created.functionId);
      const mapped = mapFunctionDetail(detail, partner.id, { unmounted: true });
      const func: FunctionDef = { ...mapped.func, unmounted: true, mountedBotCount: 0, mountedBots: [] };
      upsertFunction(func);
      return func;
    },
    [reloadBriefs, upsertFunction],
  );

  const importFunctionCommand = useCallback<NonNullable<PartnersStudioProps["importFunctionCommand"]>>(
    async (partner, raw) => {
      const imported = await importFunction(raw, false);
      await reloadBriefs();
      const detail = await getFunctionDetail(imported.functionId);
      const mapped = mapFunctionDetail(detail, partner.id, { unmounted: true });
      const func: FunctionDef = { ...mapped.func, unmounted: true, mountedBotCount: 0, mountedBots: [] };
      upsertFunction(func);
      return func;
    },
    [reloadBriefs, upsertFunction],
  );

  /** Re-read bot mounts + catalogue briefs after a mount / unmount write. */
  const refreshMountState = useCallback(
    async (functionId: string): Promise<void> => {
      const bots = await listBots();
      syncBots(bots);
      await reloadBriefs();
      try {
        await refreshFunction(functionId);
      } catch {
        /* the mount write already succeeded; detail refresh failure must not fake a write failure */
      }
    },
    [refreshFunction, reloadBriefs, syncBots],
  );

  const mountFunctionCommand = useCallback<NonNullable<PartnersStudioProps["mountFunctionCommand"]>>(
    async (botId, functionId) => {
      await mountBotFunction(botId, functionId);
      await refreshMountState(functionId);
    },
    [refreshMountState],
  );

  const unmountFunctionCommand = useCallback<NonNullable<PartnersStudioProps["unmountFunctionCommand"]>>(
    async (botId, functionId) => {
      await unmountBotFunction(botId, functionId);
      await refreshMountState(functionId);
    },
    [refreshMountState],
  );

  const loadMemoryCommand = useCallback<NonNullable<PartnersStudioProps["loadMemoryCommand"]>>(async (botId) => {
    const buckets = await getMemoryBuckets(botId);
    return mapBuckets(buckets);
  }, []);

  const readLongTermCommand = useCallback<NonNullable<PartnersStudioProps["readLongTermCommand"]>>(
    async (botId, memoryId) => {
      const data = await readLongTerm(botId, memoryId);
      return { title: data.title ?? "", body: data.body ?? "", updatedAt: data.updatedAt ?? "" };
    },
    [],
  );

  const saveLongTermCommand = useCallback<NonNullable<PartnersStudioProps["saveLongTermCommand"]>>(
    async (botId, input: LongTermSaveInput) => {
      if (input.memoryId) {
        let updatedAt = input.updatedAt ?? "";
        if (!updatedAt) {
          const current = await readLongTerm(botId, input.memoryId);
          updatedAt = current.updatedAt ?? "";
        }
        const saved = await updateLongTerm(botId, input.memoryId, {
          title: input.title,
          body: input.body,
          updatedAt,
        });
        return { entryId: saved.entryId };
      }
      const created = await createLongTerm(botId, { title: input.title, body: input.body });
      return { entryId: created.entryId };
    },
    [],
  );

  const setMemoryVisibilityCommand = useCallback<NonNullable<PartnersStudioProps["setMemoryVisibilityCommand"]>>(
    async (entryId, aiVisible) => {
      await patchMemoryVisibility(entryId, aiVisible);
    },
    [],
  );

  const loadPoliciesCommand = useCallback<NonNullable<PartnersStudioProps["loadPoliciesCommand"]>>(async (botId) => {
    const rows = await listPolicies();
    return mapPoliciesForBot(rows, botId);
  }, []);

  const loadReceiptsCommand = useCallback<NonNullable<PartnersStudioProps["loadReceiptsCommand"]>>(async (botId) => {
    const data = await getInjectionReceipt(botId, 20);
    return flattenReceipts(data);
  }, []);

  // Full catalogue: every brief from GET /functions, upgraded by any real detail
  // we already loaded (mounted pre-loads, selected unmounted functions, writes).
  const catalogFunctions = useMemo<FunctionDef[]>(() => {
    const detailById = new Map(Object.values(detailsById).map((fn) => [fn.id, fn]));
    const list: FunctionDef[] = [];
    for (const brief of allBriefs) {
      const detailed = detailById.get(brief.functionId);
      if (detailed) {
        list.push(detailed);
        detailById.delete(brief.functionId);
      } else {
        const mountBucket =
          Object.entries(mountsByPartner).find(
            ([partnerId, ids]) => partnerId !== flagshipIdRef.current && ids.includes(brief.functionId),
          )?.[0] ?? "";
        list.push(mapFunctionBrief(brief, mountBucket));
      }
    }
    for (const rest of detailById.values()) list.push(rest);
    return list;
  }, [allBriefs, detailsById, mountsByPartner]);

  const handleOpenSettings = useCallback(
    (section?: string, anchor?: string): void => {
      if (props.onOpenSettings) {
        // Do not forward an explicit `undefined` anchor: hosts that compare
        // arguments (and older shells) expect section-only calls when there is
        // no anchor to jump to.
        if (anchor) props.onOpenSettings(section, anchor);
        else props.onOpenSettings(section);
        return;
      }
      navigator.navigate({
        type: "settings",
        section: section ?? "security",
        ...(anchor ? { anchor } : {}),
      });
    },
    [navigator, props],
  );

  const handleOpenProjectField = useCallback(
    (projectKey: string, view?: "settings" | "materials" | "sessions"): void => {
      if (props.onOpenProjectField) {
        props.onOpenProjectField(projectKey, view);
        return;
      }
      navigator.navigate({ type: "project", key: projectKey, view: view ?? "settings" });
    },
    [navigator, props],
  );

  return (
    <PartnersStudio
      partners={partners}
      flagshipPartner={flagshipPartner}
      positions={positionsByBotId}
      functions={catalogFunctions}
      allFunctions={catalogFunctions}
      mountsByPartner={mountsByPartner}
      loading={loading}
      loadError={loadError}
      onRetry={() => {
        void loadAll();
      }}
      isActive={props.isActive ?? true}
      navTarget={props.navTarget}
      onNavTargetHandled={props.onNavTargetHandled}
      onOpenSheHome={props.onOpenSheHome}
      onOpenSettings={handleOpenSettings}
      onOpenProjectField={handleOpenProjectField}
      registerLeaveGuard={props.registerLeaveGuard}
      initialLens={props.initialLens}
      initialPartnerId={props.initialPartnerId}
      initialFunctionId={props.initialFunctionId}
      onReceipt={props.onReceipt}
      saveDraftCommand={saveDraftCommand}
      submitReviewCommand={submitReviewCommand}
      publishCommand={publishCommand}
      newRevisionCommand={newRevisionCommand}
      rollbackCommand={rollbackCommand}
      recordOutcomeCommand={recordOutcomeCommand}
      addCaseCommand={addCaseCommand}
      draftAiCommand={draftAiCommand}
      pollAiTaskCommand={pollAiTaskCommand}
      reloadFunctionCommand={reloadFunctionCommand}
      mergeFunctionsCommand={mergeFunctionsCommand}
      createPartnerCommand={createPartnerCommand}
      updatePartnerCommand={updatePartnerCommand}
      createFunctionCommand={createFunctionCommand}
      importFunctionCommand={importFunctionCommand}
      mountFunctionCommand={mountFunctionCommand}
      unmountFunctionCommand={unmountFunctionCommand}
      loadMemoryCommand={loadMemoryCommand}
      readLongTermCommand={readLongTermCommand}
      saveLongTermCommand={saveLongTermCommand}
      setMemoryVisibilityCommand={setMemoryVisibilityCommand}
      loadPoliciesCommand={loadPoliciesCommand}
      loadReceiptsCommand={loadReceiptsCommand}
    />
  );
}

/** Exported for tests: pure mapping of receipt ledger rows. */
export function mapReceiptsForTest(data: ApiInjectionReceipt): ReceiptRow[] {
  return flattenReceipts(data);
}

/** Exported for tests: pure memory mapping. */
export function mapMemoryBucketsForTest(data: ApiMemoryBuckets): PartnerMemoryView {
  return mapBuckets(data);
}
