// @vitest-environment jsdom
/**
 * Mock backend for the S1 「现场」 live tests (`tests/soul-s1-mock-backend.ts`).
 *
 * It mirrors the real routed shapes (envelope `{ok,data,error,meta}`, method + path + body)
 * so the page under test runs its real `fetchSuperfish` transport and real API layer.
 * Nothing here is imported by production code.
 */
import { vi } from "vitest";

export const NOW = "2026-12-30T08:00:00.000Z";
export const LAST_SPACE_KEY = "sf.field.lastSpaceKey";
const sha = (ch: string) => ch.repeat(64);

export function binding(over: Record<string, any> = {}): any {
  return {
    sessionUid: "s-x",
    hostSessionId: "host-x",
    name: "会话",
    status: "idle",
    botId: "bot-x",
    botName: "伙伴",
    roleKey: "worker",
    roleLabel: "执行成员",
    roleTitle: "执行成员",
    streamId: null,
    streamName: null,
    locationGroup: "local",
    deviceId: null,
    executorKind: "dsh",
    executorModel: "默认模型",
    shareRule: "confirm_each",
    membershipId: "m-x",
    ...over,
  };
}

export function makeView(over: Record<string, any>): any {
  const deliveryId = over.deliveryId;
  const base = {
    deliveryId,
    outcomeId: over.outcomeId,
    outcomeName: over.outcomeName ?? "成果",
    groupId: "g1",
    versionLabel: "第 1 版",
    kind: "image",
    title: "版本标题",
    summary: "",
    createdAt: NOW,
    byBotName: "视觉伙伴",
    bySessionUid: null,
    accepted: false,
    acceptedVersionId: null,
    snapshot: null,
    drift: null,
    preview: { kind: "image", previewQuality: "native", notice: null, url: `/superfish/api/n1/file?deliveryId=${deliveryId}` },
    annotations: [],
    adoptedFrom: [],
  };
  return { ...base, ...over, preview: { ...base.preview, ...(over.preview ?? {}) } };
}

function snapshotFor(deliveryId: string): any {
  return {
    deliveryId,
    blobPath: "aa/bb",
    originalSha256: sha("b"),
    snapshotSha256: sha("a"),
    sizeBytes: 2048,
    mtimeMs: 1,
    summary: null,
  };
}

export function makeAnnotation(over: Record<string, any> = {}): any {
  return {
    annotationId: "an-x",
    deliveryId: "d-a2",
    snapshotSha256: sha("a"),
    anchor: { kind: "rect", x: 0.1, y: 0.1, w: 0.3, h: 0.2 },
    body: "批注内容",
    actor: "owner",
    createdAt: NOW,
    verdict: "pending",
    verdictNote: null,
    reviewedBy: null,
    reviewedAt: null,
    adoptedInDeliveryId: null,
    attribution: null,
    adoption: { state: "open", label: "待处理", adoptedVersionLabel: null },
    ...over,
  };
}

export function makeOutcome(over: Record<string, any> = {}): any {
  const versions = over.versions ?? [];
  return {
    id: "out-x",
    projectId: "p-a",
    name: "成果",
    spec: "成果需求说明",
    status: "review",
    teamSessionUids: [],
    versions,
    events: [],
    deliveryCount: versions.length,
    nudgeCount: 0,
    maxNudgeRounds: 2,
    blockReason: null,
    progressNote: null,
    updatedAt: NOW,
    ...over,
  };
}

function makeKr(over: Record<string, any> = {}): any {
  return {
    krId: "kr-a1",
    projectId: "p-a",
    streamId: null,
    streamName: null,
    title: "主视觉交付",
    acceptance: "交付可直接用于首页的主视觉",
    deliverable: "一张主视觉图",
    visibleOutcome: "首页主视觉",
    status: "in_progress",
    ownerBotId: null,
    ownerBotName: null,
    progressPct: 50,
    updatedBy: "owner",
    createdAt: NOW,
    updatedAt: NOW,
    lifecycle: "active",
    version: 1,
    deliverableSpec: { requiredKinds: ["path"], minValidDeliveries: 1 },
    requiredKinds: ["path"],
    minValidDeliveries: 1,
    approvedBy: null,
    approvedAt: null,
    achievedBy: null,
    achievedAt: null,
    dueAt: null,
    sourceProposalId: null,
    retiredBy: null,
    retiredAt: null,
    openProposalCount: 0,
    pendingDeliveryCount: 1,
    validDeliveryCount: 1,
    latestDeliveryAt: NOW,
    ...over,
  };
}

export interface MockBackend {
  spaces: any[];
  flags: Record<string, any>;
  calls: Array<{ method: string; path: string; search: string; body: any }>;
  globalCreds: any[];
  fetchMock: ReturnType<typeof vi.fn>;
  callsTo: (method: string, path: string) => Array<{ method: string; path: string; search: string; body: any }>;
}

export function makeBackend(): MockBackend {
  const spaces: any[] = [
    {
      id: "p-a",
      key: "ka",
      name: "晨光短片",
      goal: "完成第三集短片的主视觉与海报",
      archived: false,
      classicStatus: "active",
      progress: { state: "in_progress", label: "进行中", fraction: 0.5, totalLeaves: 4, doneLeaves: 2, activeLeaves: 1, blockedLeaves: 0 },
      streams: [
        { streamId: "st-a1", name: "画面组", status: "active" },
        { streamId: "st-old", name: "旧分组", status: "archived" },
      ],
      bots: [
        { botId: "bot-pm-a", name: "制片阿鲸", description: null, avatarUrl: null },
        { botId: "bot-a-work", name: "视觉伙伴", description: null, avatarUrl: null },
        { botId: "bot-extra", name: "节奏伙伴", description: null, avatarUrl: null },
      ],
      sessions: [
        binding({ sessionUid: "s-a-pm", hostSessionId: "host-a-pm", name: "统筹间", botId: "bot-pm-a", botName: "制片阿鲸", roleKey: "pm", roleLabel: "项目经理", roleTitle: "项目经理", membershipId: "m-a-pm" }),
        binding({ sessionUid: "s-a-work", hostSessionId: "host-a-work", name: "画面组", botId: "bot-a-work", botName: "视觉伙伴", roleKey: "leader", roleLabel: "负责人", roleTitle: "负责人", streamId: "st-a1", streamName: "画面组", membershipId: "m-a-work" }),
      ],
      pool: [
        { hostSessionId: "host-new-1", title: "待绑定的新会话", cwd: "C:\\work", updatedAt: NOW },
        { hostSessionId: "host-new-2", title: "另一个候选会话", cwd: "C:\\work", updatedAt: NOW },
      ],
      settings: { managerSessionUid: "s-a-pm", maxNudgeRounds: 2 },
      outcomes: [
        makeOutcome({
          id: "out-a1",
          projectId: "p-a",
          name: "晨光短片主视觉",
          spec: "做一张晨光主题的主视觉海报，用于首页推荐。",
          status: "review",
          teamSessionUids: ["s-a-work"],
          versions: [
            {
              id: "d-a1", groupId: "g1", versionLabel: "第 1 版", kind: "image", title: "初版主视觉",
              uri: "C:\\workspace\\hero-v1.png", summary: "完成了第一版构图，标题放在左上角。",
              bySessionUid: "s-a-work", byHostSessionId: "host-a-work", byBotName: "视觉伙伴", createdAt: "2026-12-29T10:00:00.000Z",
            },
            {
              id: "d-a2", groupId: "g2", versionLabel: "第 2 版", kind: "image", title: "第二版主视觉",
              uri: "C:\\workspace\\hero-v2.png", summary: "按意见把标题放大，补了晨光光晕。",
              bySessionUid: "s-a-work", byHostSessionId: "host-a-work", byBotName: "视觉伙伴", createdAt: "2026-12-30T06:30:00.000Z",
            },
          ],
          events: [
            { id: "ev-req", outcomeId: "out-a1", kind: "requirement", text: "做一张晨光主题的主视觉海报，用于首页推荐。", timecodeSec: null, isRevision: null, targetSessionUids: ["s-a-work"], targetLabels: ["画面组"], deliveryId: null, createdAt: "2026-12-29T09:00:00.000Z" },
            { id: "ev-ask", outcomeId: "out-a1", kind: "ask", text: "把标题再放大一些", timecodeSec: null, isRevision: true, targetSessionUids: ["s-a-work"], targetLabels: ["画面组"], deliveryId: null, createdAt: "2026-12-29T15:00:00.000Z" },
            { id: "ev-del", outcomeId: "out-a1", kind: "delivery", text: "交付了第二版主视觉", timecodeSec: null, isRevision: null, targetSessionUids: [], targetLabels: [], deliveryId: "d-a2", createdAt: "2026-12-30T06:30:00.000Z" },
          ],
          updatedAt: NOW,
        }),
        makeOutcome({
          id: "out-a2",
          projectId: "p-a",
          name: "夜航海报",
          spec: "夜航主题海报，深蓝底色，大字标题。",
          status: "pending",
          teamSessionUids: [],
          versions: [],
          events: [],
          deliveryCount: 0,
          updatedAt: "2026-12-30T07:30:00.000Z",
        }),
      ],
      views: {
        "d-a1": makeView({ deliveryId: "d-a1", outcomeId: "out-a1", outcomeName: "晨光短片主视觉", versionLabel: "第 1 版", title: "初版主视觉", summary: "完成了第一版构图，标题放在左上角。", snapshot: null }),
        "d-a2": makeView({
          deliveryId: "d-a2", outcomeId: "out-a1", outcomeName: "晨光短片主视觉", versionLabel: "第 2 版", title: "第二版主视觉",
          summary: "按意见把标题放大，补了晨光光晕。", snapshot: snapshotFor("d-a2"),
          annotations: [makeAnnotation({ annotationId: "an-pre", deliveryId: "d-a2", body: "标题可以再大一点", createdAt: "2026-12-30T07:00:00.000Z" })],
        }),
      },
      keyResults: [
        makeKr({ lifecycle: "pending_acceptance" }),
        makeKr({
          krId: "kr-a2", title: "海报发布链接验收", deliverable: "一条可公开访问的发布链接", acceptance: "链接可打开且指向定档海报",
          requiredKinds: ["path", "link"], deliverableSpec: { requiredKinds: ["path", "link"], minValidDeliveries: 1 },
          lifecycle: "pending_acceptance", pendingDeliveryCount: 1, validDeliveryCount: 0, latestDeliveryAt: NOW,
        }),
        makeKr({
          krId: "kr-a3", title: "历史遗留关键成果", lifecycle: "legacy_unreviewed", status: "pending",
          requiredKinds: ["link"], deliverableSpec: { requiredKinds: ["link"], minValidDeliveries: 1 }, pendingDeliveryCount: 0, validDeliveryCount: 0, latestDeliveryAt: null, achievedAt: null,
        }),
      ],
      krProposals: [],
      krDeliveries: [
        { deliveryId: "kr-del-1", krId: "kr-a1", projectId: "p-a", kind: "path", targetText: "C:\\workspace\\hero-v2.png", validationStatus: "valid", lifecycle: "submitted", note: "第二版主视觉", createdAt: NOW },
        { deliveryId: "kr-del-2", krId: "kr-a2", projectId: "p-a", kind: "path", targetText: "C:\\workspace\\night-poster.png", validationStatus: "valid", lifecycle: "submitted", note: "定档海报文件", createdAt: NOW },
      ],
      // Real backend GoalProposalView shape only (src/domain/project-governance.ts:40-58):
      // proposedContent / createdAt / proposedByKind / proposedById / rationale. No legacy aliases.
      goalProposals: [
        {
          proposalId: "gp-1", projectId: "p-a", baseDocId: "doc-goal", baseVersion: 1, title: "补充预告片目标",
          proposedContent: "完成第三集主视觉与 30 秒预告片，并完成一次公开发布。",
          rationale: "来自推进组的目标建议", sourceMessageId: "msg-goal-1",
          proposedByKind: "bot", proposedById: "bot:planner", status: "proposed",
          appliedDocId: null, decidedBy: null, decidedAt: null, decisionNote: "",
          createdAt: "2026-12-30T06:00:00.000Z", updatedAt: "2026-12-30T06:00:00.000Z",
        },
        {
          proposalId: "gp-2", projectId: "p-a", baseDocId: "doc-goal", baseVersion: 1, title: "把交付日期提前",
          proposedContent: "把所有成果提前到本周五前完成。",
          rationale: "需要你拍板", sourceMessageId: null,
          proposedByKind: "bot", proposedById: "bot:planner", status: "proposed",
          appliedDocId: null, decidedBy: null, decidedAt: null, decisionNote: "",
          createdAt: "2026-12-30T06:30:00.000Z", updatedAt: "2026-12-30T06:30:00.000Z",
        },
      ],
      steeringRoom: { roomId: "room-a", title: "晨光短片推进组" },
      // Real backend RoomMessageView shape only (src/domain/projects.ts:380-400): botName / actor, no senderName.
      steeringMessages: [
        {
          messageId: "msg-goal-1", roomId: "room-a", sessionUid: null, botId: "bot-planner", botName: "策划伙伴", actor: "bot:planner",
          kind: "broadcast", threadId: "t-goal",
          body: "【项目目标讨论】\n第 1 版\n\n我的问题：预告片的长度大概多少？\n请在本讨论中回复。",
          refs: ["project-goal"], attachments: [], hopCount: 0, mentions: [], deliveryStatus: "delivered", deliveryDetail: {},
          createdAt: "2026-12-29T12:00:00.000Z",
        },
      ],
      historyById: {
        "lib-doc": [
          {
            id: "lib-doc", version: 1, kind: "document", title: "分镜脚本", location: "docs/storyboard.md", account: "", note: "初版分镜说明", environment: "正式",
            state: "active", source: "owner", sessionId: null, botId: null, updatedAt: "2026-12-28T08:00:00.000Z", links: [],
          },
        ],
      },
      library: {
        items: [
          {
            id: "lib-doc", version: 2, kind: "document", title: "分镜脚本", location: "docs/storyboard.md", account: "", note: "第三集分镜的最新版本", environment: "正式",
            state: "active", source: "owner", sessionId: null, botId: null, updatedAt: NOW,
            links: [{ projectId: "p-a", name: "晨光短片", shared: false, readers: [] }],
            ref: { kind: "vault", id: "doc-9" }, refState: "changed", currentLocation: "docs/storyboard.md",
          },
          {
            id: "lib-pending", version: 1, kind: "artifact", title: "现场花絮照片", location: "C:\\photos\\bts.jpg", account: "", note: "会话收集中整理出的候选资料", environment: "",
            state: "pending", source: "session", sessionId: null, botId: null, updatedAt: NOW,
            links: [{ projectId: "p-a", name: "晨光短片", shared: false, readers: [] }],
          },
          {
            id: "lib-cred", version: 3, kind: "credential", title: "图床发布凭据", location: "", account: "publisher@studio", note: "", environment: "正式",
            state: "active", source: "owner", sessionId: null, botId: null, updatedAt: NOW,
            links: [{ projectId: "p-a", name: "晨光短片", shared: false, readers: [] }],
          },
        ],
        projects: [{ projectId: "p-a", name: "晨光短片" }],
        members: [
          { sessionUid: "s-a-pm", botId: "bot-pm-a", membershipId: "m-a-pm", name: "统筹间 · 制片阿鲸", projectId: "p-a" },
          { sessionUid: "s-a-work", botId: "bot-a-work", membershipId: "m-a-work", name: "画面组 · 视觉伙伴", projectId: "p-a" },
        ],
        supported: true,
        sources: [],
      },
    },
    {
      id: "p-b",
      key: "kb",
      name: "夜航海报",
      goal: "做一套夜航主题的海报",
      archived: false,
      classicStatus: "active",
      progress: { state: "in_progress", label: "进行中", fraction: null, totalLeaves: 0, doneLeaves: 0, activeLeaves: 0, blockedLeaves: 0 },
      streams: [{ streamId: "st-b1", name: "夜航组", status: "active" }],
      bots: [{ botId: "bot-b-pm", name: "制片夜鲸", description: null, avatarUrl: null }],
      sessions: [
        binding({ sessionUid: "s-b-pm", hostSessionId: "host-b-pm", name: "夜航统筹", botId: "bot-b-pm", botName: "制片夜鲸", roleKey: "pm", roleLabel: "项目经理", roleTitle: "项目经理", membershipId: "m-b-pm" }),
      ],
      pool: [],
      settings: { managerSessionUid: "s-b-pm", maxNudgeRounds: 3 },
      outcomes: [
        makeOutcome({
          id: "out-b1",
          projectId: "p-b",
          name: "夜航海报初稿",
          spec: "夜航主题海报，深蓝底色。",
          status: "review",
          teamSessionUids: ["s-b-pm"],
          versions: [
            { id: "d-b1", groupId: "g1", versionLabel: "第 1 版", kind: "text", title: "第一版文案", uri: "夜航海报第一版文案：驶向灯火。", summary: "先写了一版文案。", bySessionUid: "s-b-pm", byHostSessionId: "host-b-pm", byBotName: "制片夜鲸", createdAt: "2026-12-29T11:00:00.000Z" },
            { id: "d-b2", groupId: "g2", versionLabel: "第 2 版", kind: "image", title: "第二版画面", uri: "C:\\workspace\\night-v2.png", summary: "按文案做出了第一张画面。", bySessionUid: "s-b-pm", byHostSessionId: "host-b-pm", byBotName: "制片夜鲸", createdAt: "2026-12-30T05:00:00.000Z" },
          ],
          events: [],
          updatedAt: NOW,
        }),
      ],
      views: {
        "d-b1": makeView({ deliveryId: "d-b1", outcomeId: "out-b1", kind: "text", preview: { kind: "text", url: undefined, text: "夜航海报第一版文案：驶向灯火。", previewQuality: "native", notice: null } }),
        "d-b2": makeView({ deliveryId: "d-b2", outcomeId: "out-b1", versionLabel: "第 2 版", snapshot: snapshotFor("d-b2") }),
      },
      keyResults: [],
      krDeliveries: [],
      historyById: {},
      library: { items: [], projects: [{ projectId: "p-b", name: "夜航海报" }], members: [], supported: true, sources: [] },
    },
    {
      id: "p-empty",
      key: "ke",
      name: "空现场",
      goal: "",
      archived: false,
      classicStatus: "active",
      progress: { state: "not_started", label: "未开始", fraction: null, totalLeaves: 0, doneLeaves: 0, activeLeaves: 0, blockedLeaves: 0 },
      streams: [],
      bots: [],
      sessions: [],
      pool: [],
      settings: { managerSessionUid: null, maxNudgeRounds: 2 },
      outcomes: [],
      views: {},
      keyResults: [],
      krDeliveries: [],
      historyById: {},
      library: { items: [], projects: [{ projectId: "p-empty", name: "空现场" }], members: [], supported: true, sources: [] },
    },
  ];

  const globalCreds: any[] = [
    {
      id: "cred-global", version: 4, kind: "credential", title: "全局发布凭据", location: "", account: "release@studio", note: "", environment: "正式",
      state: "active", source: "owner", sessionId: null, botId: null, updatedAt: NOW, links: [],
    },
  ];

  // One credential row shared by the global shelf and the project snapshot (single-store modelling).
  const sharedLibCred = spaces[0].library.items.find((i: any) => i.id === "lib-cred");
  if (sharedLibCred && !globalCreds.some((g) => g.id === sharedLibCred.id)) globalCreds.unshift(sharedLibCred);

  const flags: Record<string, any> = {
    failAccept: false,
    failAsk: false,
    failFailAnnotationWait: false,
    failAnnotation: false,
    requireSnapshot: true,
    failCreateOutcome: false,
    askMode: "running",
    failLibraryActions: [] as string[],
    failGoal: false,
    failSettings: false,
    failBindReturnEmpty: false,
    failUnbind: false,
    failKrAction: "" as string,
    failGoalDecision: false,
    failGoalPost: false,
    createOutcomeGate: null as Promise<void> | null,
    acceptMessage: "验收保存失败：数据库暂时不可用",
  };
  const calls: MockBackend["calls"] = [];
  let seq = 0;

  const json = (status: number, payload: unknown): Response =>
    ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    }) as unknown as Response;
  const ok = (data: unknown, status = 200) => json(status, { ok: true, data, error: null, meta: { ts: NOW, durationMs: 1 } });
  const fail = (status: number, code: string, message: string) => json(status, { ok: false, data: null, error: { code, message }, meta: { ts: NOW, durationMs: 1 } });

  const findSpace = (idOrKey: string) => spaces.find((s) => s.id === idOrKey || s.key === idOrKey);
  const findOutcome = (id: string): { sp: any; o: any } | null => {
    for (const sp of spaces) {
      const o = sp.outcomes.find((x: any) => x.id === id);
      if (o) return { sp, o };
    }
    return null;
  };
  const findView = (deliveryId: string): { sp: any; v: any } | null => {
    for (const sp of spaces) {
      const v = sp.views[deliveryId];
      if (v) return { sp, v };
    }
    return null;
  };
  const findLibraryItem = (id: string): { sp: any; item: any } | null => {
    for (const sp of spaces) {
      const item = sp.library.items.find((x: any) => x.id === id);
      if (item) return { sp, item };
    }
    const g = globalCreds.find((x) => x.id === id);
    if (g) return { sp: null, item: g };
    return null;
  };
  const n1Summary = (sp: any) => {
    const counts = { pending: 0, running: 0, review: 0, blocked: 0, done: 0 };
    for (const o of sp.outcomes) counts[o.status as keyof typeof counts] += 1;
    return { id: sp.id, key: sp.key, name: sp.name, description: "", archived: sp.archived, updatedAt: NOW, sessionCount: sp.sessions.length, outcomeCounts: counts };
  };
  const n1Detail = (sp: any) => ({
    ...n1Summary(sp),
    rootPaths: [],
    goalContent: sp.goal,
    goalVersion: 1,
    pendingGoalProposals: (sp.goalProposals ?? []).filter((p: any) => p.status === "proposed").length,
    streams: sp.streams,
  });
  const classicSummary = (sp: any) => ({
    projectId: sp.id,
    key: sp.key,
    name: sp.name,
    type: "content",
    contentKind: "video",
    status: sp.archived ? "archived" : sp.classicStatus,
    rootPath: null,
    roots: [],
    defaultBotId: null,
    defaultBotName: null,
    leaderQuestionIntercept: false,
    streamCount: sp.streams.length,
    activeSessionCount: sp.sessions.length,
    docCount: 1,
    keyResultCount: sp.keyResults.length,
    openHumanQuestions: 0,
    progress: sp.progress,
    updatedAt: NOW,
  });
  const artifactsOf = (sp: any) =>
    sp.outcomes.map((o: any) => {
      const acceptedEvent = [...o.events].reverse().find((e: any) => e.kind === "accept" && e.deliveryId);
      const acceptedVersionId = acceptedEvent?.deliveryId ?? null;
      return {
        outcomeId: o.id,
        outcomeName: o.name,
        acceptedVersionId,
        versions: o.versions.map((v: any, i: number) => ({
          deliveryId: v.id,
          groupId: v.groupId,
          versionLabel: v.versionLabel,
          kind: v.kind,
          title: v.title,
          createdAt: v.createdAt,
          byBotName: v.byBotName,
          bySessionUid: v.bySessionUid,
          ordinal: i,
          accepted: acceptedVersionId === v.id && o.status === "done",
          snapshot: sp.views[v.id]?.snapshot ?? null,
          previewKind: sp.views[v.id]?.preview?.kind ?? null,
        })),
      };
    });

  const fetchMock = vi.fn(async (input: any, init: any = {}) => {
    const raw = typeof input === "string" ? input : String(input?.url ?? input);
    const u = new URL(raw, "http://localhost");
    const path = u.pathname;
    const method = String(init?.method ?? "GET").toUpperCase();
    let body: any;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ method, path, search: u.search, body });
    await Promise.resolve();
    const seg: string[] = path
      .replace(/^\/superfish\/api/, "")
      .split("/")
      .filter(Boolean)
      .map((part) => decodeURIComponent(part));
    const [a, b, c, d, e, f, g] = seg;

    // ── projects: N1 ───────────────────────────────────────────────────────
    if (a === "n1" && b === "projects" && seg.length === 2) {
      if (method === "GET") return ok(spaces.map(n1Summary));
      if (method === "POST") {
        const name = String(body?.name ?? "").trim();
        if (!name) return fail(400, "INVALID_INPUT", "请填写现场名称");
        seq += 1;
        const sp = {
          id: `p-new-${seq}`, key: `k-new-${seq}`, name, goal: typeof body?.goal === "string" ? body.goal : "", archived: false, classicStatus: "active",
          progress: { state: "not_started", label: "未开始", fraction: null, totalLeaves: 0, doneLeaves: 0, activeLeaves: 0, blockedLeaves: 0 },
          streams: [], bots: [], sessions: [], pool: [], settings: { managerSessionUid: null, maxNudgeRounds: 2 }, outcomes: [], views: {},
          keyResults: [], krDeliveries: [], historyById: {}, library: { items: [], projects: [{ projectId: `p-new-${seq}`, name }], members: [], supported: true, sources: [] },
        };
        spaces.push(sp);
        return ok(n1Detail(sp));
      }
    }
    if (a === "n1" && b === "projects" && c) {
      const sp = findSpace(c);
      if (!sp) return fail(404, "PROJECT_NOT_FOUND", "现场不存在");
      if (seg.length === 3 && method === "GET") return ok(n1Detail(sp));
      if (d === "goal" && method === "PUT") {
        if (flags.failGoal) return fail(500, "MOCK_GOAL_FAIL", "目标保存暂时失败");
        const content = String(body?.content ?? "").trim();
        if (!content) return fail(400, "INVALID_INPUT", "请填写目标内容");
        sp.goal = content;
        return ok({ version: 2 });
      }
      if (d === "archive" && method === "POST") {
        sp.archived = Boolean(body?.archived);
        return ok({ archived: sp.archived });
      }
      if (d === "outcomes" && method === "GET") return ok(sp.outcomes);
      if (d === "outcomes" && method === "POST") {
        if (flags.failCreateOutcome) return fail(500, "MOCK_CREATE_FAIL", "成果需求保存暂时失败");
        const name = String(body?.name ?? "").trim();
        const spec = String(body?.spec ?? "").trim();
        if (!name || !spec) return fail(400, "INVALID_INPUT", "请填写有效内容");
        if (flags.createOutcomeGate) await flags.createOutcomeGate;
        const team: string[] = Array.isArray(body?.teamSessionUids) ? body.teamSessionUids : [];
        seq += 1;
        const id = `out-new-${seq}`;
        // Real backend (n1-project-follow-service.ts:619, n1-outcome-store.ts:427):
        // requirement event text = `${name}：${spec}`, then recordReceipt appends "\n" + honestSummary.
        const receiptSummary = team.length > 0
          ? `已把需求放进投递队列（${team.length} 个会话），等待会话确认接手`
          : "";
        const created = makeOutcome({
          id,
          projectId: sp.id,
          name,
          spec,
          status: "pending",
          teamSessionUids: team,
          versions: [],
          events: [
            {
              id: `ev-new-${seq}`, outcomeId: id, kind: "requirement",
              text: `${name}：${spec}` + (receiptSummary ? `\n${receiptSummary}` : ""),
              timecodeSec: null, isRevision: null, targetSessionUids: team, targetLabels: [], deliveryId: null, createdAt: NOW,
            },
          ],
          updatedAt: NOW,
        });
        sp.outcomes.unshift(created);
        return ok(created);
      }
      if (d === "artifact-versions" && method === "GET") return ok({ outcomes: artifactsOf(sp) });
      if (d === "artifact-view" && e && method === "GET") {
        const v = sp.views[e];
        return v ? ok(v) : fail(404, "DELIVERY_NOT_FOUND", "交付版本不存在");
      }
      if (d === "artifact-snapshots" && method === "POST") {
        const view = sp.views[body?.deliveryId];
        if (!view) return fail(404, "DELIVERY_NOT_FOUND", "交付版本不存在");
        if (!view.snapshot) view.snapshot = snapshotFor(view.deliveryId);
        return ok({ created: true, snapshot: view.snapshot });
      }
      if (d === "artifact-annotations" && method === "POST") {
        if (flags.failAnnotation) return fail(500, "ANNOTATION_WRITE_FAILED", "批注写入暂时失败");
        const view = sp.views[body?.deliveryId];
        if (!view) return fail(404, "DELIVERY_NOT_FOUND", "交付版本不存在");
        if (flags.requireSnapshot && !view.snapshot) return fail(409, "SNAPSHOT_REQUIRED", "请先生成快照");
        if (!String(body?.body ?? "").trim()) return fail(400, "INVALID_ANNOTATION_INPUT", "批注内容不能为空");
        seq += 1;
        const item = makeAnnotation({
          annotationId: `an-new-${seq}`, deliveryId: view.deliveryId, snapshotSha256: view.snapshot?.snapshotSha256 ?? sha("a"),
          anchor: body?.anchor, body: body.body, createdAt: NOW,
        });
        view.annotations = [...(view.annotations ?? []), item];
        return ok({ item }, 201);
      }
      if (d === "sessions" && seg.length === 4 && method === "GET") return ok(sp.sessions);
      if (d === "sessions" && seg.length === 4 && method === "POST") {
        const ids: string[] = Array.isArray(body?.hostSessionIds) ? body.hostSessionIds : [];
        if (ids.length === 0) return fail(400, "INVALID_INPUT", "请至少选择一个会话");
        // Synthetic partial-response scenario: server reports success with no rows and binds nothing.
        if (flags.failBindReturnEmpty) return ok([]);
        const role = body?.role ?? "worker";
        if (role === "leader") {
          const streamOk = sp.streams.some((s: any) => s.streamId === body?.streamId && s.status === "active");
          if (!streamOk) return fail(400, "STREAM_REQUIRED", "负责人需要有效的所属分组");
        }
        if (role === "pm") {
          const existingPm = sp.sessions.find((s: any) => s.roleKey === "pm");
          if (existingPm && !body?.confirmPmHandover) return fail(409, "PM_HANDOVER_CONFIRM_REQUIRED", "该现场已有项目经理，交接需要确认");
          if (existingPm) existingPm.roleKey = "worker";
        }
        for (const hostId of ids) {
          const candIdx = sp.pool.findIndex((x: any) => x.hostSessionId === hostId);
          const cand = candIdx >= 0 ? sp.pool.splice(candIdx, 1)[0] : null;
          if (!cand) continue;
          const bot = sp.bots.find((bb: any) => bb.botId === body?.botId) ?? null;
          const stream = sp.streams.find((s: any) => s.streamId === body?.streamId) ?? null;
          seq += 1;
          sp.sessions.push(
            binding({
              sessionUid: `s-bound-${seq}`, hostSessionId: hostId, name: cand.title, botId: bot?.botId ?? null, botName: bot?.name ?? null,
              roleKey: role, roleLabel: role === "pm" ? "项目经理" : role === "leader" ? "负责人" : "执行成员",
              streamId: body?.streamId ?? null, streamName: stream?.name ?? null, membershipId: `m-bound-${seq}`,
            }),
          );
        }
        return ok(sp.sessions);
      }
      if (d === "sessions" && e && method === "PATCH") {
        const session = sp.sessions.find((s: any) => s.sessionUid === e);
        if (!session) return fail(404, "MEMBERSHIP_NOT_FOUND", "会话不存在");
        const role = body?.role;
        if (role === "pm") {
          const otherPm = sp.sessions.find((s: any) => s.roleKey === "pm" && s.sessionUid !== e);
          if (otherPm && !body?.confirmPmHandover) return fail(409, "PM_HANDOVER_CONFIRM_REQUIRED", "该现场已有项目经理，交接需要确认");
          if (otherPm) otherPm.roleKey = "worker";
          session.roleKey = "pm";
          session.roleLabel = "项目经理";
          session.roleTitle = "项目经理";
        } else if (role === "leader") {
          // Real backend (n1-project-follow-service.ts:374-379): role=leader REQUIRES patch.streamId
          // to be a non-empty active stream of THIS project. There is no fallback to old.streamId.
          const sid = typeof body?.streamId === "string" ? body.streamId.trim() : "";
          if (!sid) return fail(400, "STREAM_REQUIRED", "负责人必须选择所属分组");
          const stream = sp.streams.find((s: any) => s.streamId === sid && s.status === "active");
          if (!stream) return fail(400, "STREAM_NOT_FOUND", "所选分组不存在或已归档");
          session.roleKey = "leader";
          session.roleLabel = "负责人";
          session.roleTitle = "负责人";
          session.streamId = stream.streamId;
          session.streamName = stream.name;
        } else if (role === "worker") {
          // Backend keeps the existing streamId unless explicitly passed; the page never passes null.
          session.roleKey = "worker";
          session.roleLabel = "执行成员";
          session.roleTitle = "执行成员";
        }
        if (body && typeof body.botId === "string") session.botId = body.botId;
        if (body && typeof body.executorKind === "string") session.executorKind = body.executorKind;
        if (body && typeof body.executorModel === "string") session.executorModel = body.executorModel;
        if (body && typeof body.locationGroup === "string") session.locationGroup = body.locationGroup;
        if (body && "deviceId" in body) session.deviceId = body.deviceId ?? null;
        if (body && typeof body.shareRule === "string") session.shareRule = body.shareRule;
        return ok(session);
      }
      if (d === "sessions" && e && method === "DELETE") {
        if (flags.failUnbind) return fail(500, "MOCK_UNBIND_FAIL", "服务暂不可用");
        const idx = sp.sessions.findIndex((s: any) => s.sessionUid === e);
        if (idx < 0) return fail(404, "MEMBERSHIP_NOT_FOUND", "会话不存在");
        const [removed] = sp.sessions.splice(idx, 1);
        if (removed.hostSessionId) sp.pool.push({ hostSessionId: removed.hostSessionId, title: removed.name, cwd: "C:\\work", updatedAt: NOW });
        return ok({ unbound: true });
      }
      if (d === "session-candidates" && method === "GET") return ok(sp.pool);
      if (d === "settings" && seg.length === 4 && method === "GET") return ok(sp.settings);
      if (d === "settings" && seg.length === 4 && method === "PUT") {
        if (flags.failSettings) return fail(500, "MOCK_SETTINGS_FAIL", "参数保存暂时失败");
        const rounds = body?.maxNudgeRounds;
        if (!Number.isInteger(rounds) || rounds < 0 || rounds > 10) return fail(400, "INVALID_INPUT", "自动催收轮数需为 0 到 10 的整数");
        if (body?.managerSessionUid !== null) {
          const pm = sp.sessions.find((s: any) => s.sessionUid === body.managerSessionUid && s.roleKey === "pm");
          if (!pm) return fail(400, "MANAGER_NOT_CURRENT_PM", "管理会话只能指定现任项目经理");
        }
        sp.settings = { managerSessionUid: body?.managerSessionUid ?? null, maxNudgeRounds: rounds };
        return ok(sp.settings);
      }
    }

    // ── outcomes / ask / accept ────────────────────────────────────────────
    if (a === "n1" && b === "outcomes" && c) {
      const found = findOutcome(c);
      if (!found) return fail(404, "OUTCOME_NOT_FOUND", "成果不存在");
      const { o } = found;
      if (d === "accept" && method === "POST") {
        if (flags.failAccept) return fail(500, "ACCEPT_FAILED", flags.acceptMessage);
        const versionId = body?.versionId;
        const version = o.versions.find((v: any) => v.id === versionId);
        if (!version) return fail(400, "INVALID_INPUT", "请选择该成果已有的版本");
        o.status = "done";
        o.events.push({
          id: `ev-accept-${o.events.length + 1}`, outcomeId: o.id, kind: "accept", text: `已定稿：${version.versionLabel} · ${version.title}`,
          timecodeSec: null, isRevision: null, targetSessionUids: [], targetLabels: [], deliveryId: version.id, createdAt: NOW,
        });
        o.updatedAt = NOW;
        return ok(o);
      }
      if (d === "ask" && method === "POST") {
        if (flags.failAsk) return fail(500, "MOCK_ASK_FAIL", "想法投递暂时失败");
        const text = String(body?.text ?? "").trim();
        const targets: string[] = Array.isArray(body?.targetSessionUids) ? body.targetSessionUids : [];
        if (!text) return fail(400, "INVALID_INPUT", "请填写想法");
        if (targets.length === 0) return fail(400, "INVALID_INPUT", "请至少选择一个收件会话");
        if (typeof body?.isRevision !== "boolean") return fail(400, "INVALID_INPUT", "请明确是否要求修改");
        const mode = flags.askMode as "running" | "queued" | "failed";
        const perSession = targets.map((uid) => ({
          sessionUid: uid,
          status: mode === "failed" ? "failed" : mode === "queued" ? "queued_unconfirmed" : "running",
          message: mode === "failed" ? "会话离线，未投递" : mode === "queued" ? "已入队" : "已开始处理",
        }));
        const receipt = {
          requestedCount: targets.length,
          confirmedRunningCount: mode === "running" ? targets.length : 0,
          queuedUnconfirmedCount: mode === "queued" ? targets.length : 0,
          failedCount: mode === "failed" ? targets.length : 0,
          perSession,
          honestSummary:
            mode === "failed"
              ? "没有一个会话收到这次想法"
              : mode === "queued"
                ? "已把想法放进投递队列，等待会话确认接手"
                : "已送达，伙伴正在处理",
        };
        o.events.push({
          id: `ev-ask-${o.events.length + 1}`, outcomeId: o.id, kind: "ask", text, timecodeSec: body?.timecodeSec ?? null,
          isRevision: body?.isRevision ?? null, targetSessionUids: targets, targetLabels: [], deliveryId: null, createdAt: NOW,
        });
        if (body.isRevision === true) o.status = "running";
        o.updatedAt = NOW;
        return ok({ outcome: o, receipt });
      }
    }

    // ── classic projects + KR governance ──────────────────────────────────
    if (a === "projects" && seg.length === 1 && method === "GET") return ok(spaces.map(classicSummary));
    if (a === "projects" && b) {
      const sp = findSpace(b);
      if (!sp) return fail(404, "PROJECT_NOT_FOUND", "项目不存在");
      if (seg.length === 2 && method === "GET") {
        return ok({
          project: classicSummary(sp),
          goalDoc: { docId: "doc-goal", title: "目标文档", content: sp.goal, versions: [] },
          roots: [], keyResults: sp.keyResults, streams: sp.streams, docs: [], sessions: [], timelines: [], presence: [], scopeOverlaps: [],
          rooms: [], steeringRoom: null, questionTickets: [],
          libraryPending: sp.library.items.filter((i: any) => i.state === "pending").length,
        });
      }
      if (c === "roster" && seg.length === 3 && method === "GET") {
        return ok({
          projectId: sp.id, projectKey: sp.key, projectName: sp.name,
          memberships: [], streams: sp.streams,
          goalProposals: sp.goalProposals ?? [],
          steeringRoom: sp.steeringRoom ?? null,
          steeringMessages: sp.steeringMessages ?? [],
        });
      }
      if (c === "goal-proposals" && seg.length === 5 && d && e && method === "POST" && (e === "approve" || e === "reject")) {
        if (flags.failGoalDecision) return fail(500, "MOCK_GOAL_DECISION_FAIL", "目标提案处理暂时失败");
        const proposal = (sp.goalProposals ?? []).find((p: any) => p.proposalId === d);
        if (!proposal) return fail(404, "PROPOSAL_NOT_FOUND", "目标提案不存在");
        if (proposal.status !== "proposed") return fail(409, "PROPOSAL_NOT_PENDING", "该目标提案已处理");
        proposal.decidedAt = NOW;
        proposal.decidedBy = "owner";
        if (e === "approve") {
          proposal.status = "approved";
          // Real backend: approving a goal proposal writes proposedContent into the project's goal document.
          sp.goal = String(proposal.proposedContent ?? sp.goal);
          proposal.appliedDocId = "doc-goal";
        } else {
          proposal.status = "rejected";
        }
        return ok(proposal);
      }
      if (c === "steering" && d === "post" && method === "POST") {
        if (flags.failGoalPost) return fail(500, "MOCK_STEERING_FAIL", "推进组发言暂时失败");
        const text = String(body?.body ?? "").trim();
        if (!text) return fail(400, "EMPTY_PROMPT", "请输入要发送的内容");
        seq += 1;
        const message = {
          messageId: `msg-${seq}`, roomId: sp.steeringRoom?.roomId ?? "room-a", sessionUid: null, botId: null, botName: null,
          actor: "owner", kind: "broadcast", threadId: body?.threadId ?? "t-goal", body: text,
          refs: Array.isArray(body?.refs) ? body.refs : [], attachments: [], hopCount: 0, mentions: [],
          deliveryStatus: "delivered", deliveryDetail: { senderOrigin: "human_owner" }, createdAt: NOW,
        };
        if (!Array.isArray(sp.steeringMessages)) sp.steeringMessages = [];
        sp.steeringMessages.push(message);
        return ok({ message, deliveryStatus: "delivered" });
      }
      const ensureKrProposals = () => {
        if (!Array.isArray(sp.krProposals)) sp.krProposals = [];
      };
      // ── KR definition proposals ──
      if (c === "key-result-proposals") {
        ensureKrProposals();
        if (seg.length === 3 && method === "GET") {
          const status = u.searchParams.get("status");
          return ok(sp.krProposals.filter((p: any) => !status || p.status === status));
        }
        if (seg.length === 3 && method === "POST") {
          if (flags.failKrAction === "propose") return fail(400, "INVALID_INPUT", "关键成果提案校验失败");
          const requiredKinds = Array.isArray(body?.requiredKinds) && body.requiredKinds.length ? body.requiredKinds : ["link"];
          seq += 1;
          const proposal = {
            proposalId: `krp-${seq}`, projectId: sp.id, krId: body?.krId ?? null, baseVersion: body?.baseVersion ?? null,
            kind: body?.krId ? "revise" : "create", status: "proposed",
            title: String(body?.title ?? "").trim(), deliverable: String(body?.deliverable ?? "").trim(),
            visibleOutcome: String(body?.visibleOutcome ?? "").trim(), acceptance: String(body?.acceptance ?? "").trim(),
            requiredKinds, deliverableSpec: body?.deliverableSpec ?? { requiredKinds, minValidDeliveries: 1 },
            streamId: body?.streamId ?? null, ownerBotId: body?.ownerBotId ?? null, dueAt: body?.dueAt ?? null,
            rationale: body?.rationale ?? "", openQuestions: [],
            proposedByKind: "human", proposedById: "owner", createdAt: NOW, updatedAt: NOW,
          };
          sp.krProposals.unshift(proposal);
          return ok(proposal);
        }
        if (seg.length === 5 && d && e && method === "POST" && (e === "approve" || e === "reject")) {
          const proposal = sp.krProposals.find((p: any) => p.proposalId === d);
          if (!proposal) return fail(404, "PROPOSAL_NOT_FOUND", "关键成果提案不存在");
          if (proposal.status !== "proposed") return fail(409, "PROPOSAL_NOT_PENDING", "该提案已处理，不能重复决定");
          if (e === "reject") {
            proposal.status = "rejected";
            proposal.decidedAt = NOW;
            proposal.decisionNote = body?.note ?? "";
            return ok(proposal);
          }
          const edits = body?.edits && typeof body.edits === "object" ? body.edits : body ?? {};
          if (proposal.kind === "revise" && proposal.krId) {
            const kr = sp.keyResults.find((k: any) => k.krId === proposal.krId);
            if (!kr) return fail(404, "KR_NOT_FOUND", "关键成果不存在");
            if (proposal.baseVersion !== kr.version) return fail(409, "KR_VERSION_CONFLICT", "关键成果已被更新，请刷新后重试");
            kr.title = edits.title || proposal.title || kr.title;
            kr.deliverable = edits.deliverable ?? proposal.deliverable;
            kr.visibleOutcome = edits.visibleOutcome ?? proposal.visibleOutcome;
            kr.acceptance = edits.acceptance ?? proposal.acceptance;
            kr.requiredKinds = edits.requiredKinds ?? proposal.requiredKinds;
            kr.deliverableSpec = edits.deliverableSpec ?? proposal.deliverableSpec;
            kr.version += 1;
            kr.updatedAt = NOW;
            proposal.status = "approved";
            proposal.decidedAt = NOW;
            proposal.appliedKrId = kr.krId;
            return ok({ proposal, keyResult: kr });
          }
          seq += 1;
          const keyResult = makeKr({
            krId: `kr-new-${seq}`, projectId: sp.id, title: proposal.title, deliverable: proposal.deliverable,
            visibleOutcome: proposal.visibleOutcome, acceptance: proposal.acceptance,
            requiredKinds: proposal.requiredKinds, deliverableSpec: proposal.deliverableSpec,
            lifecycle: "active", version: 1, validDeliveryCount: 0, pendingDeliveryCount: 0, latestDeliveryAt: null, achievedAt: null,
          });
          sp.keyResults.push(keyResult);
          proposal.status = "approved";
          proposal.decidedAt = NOW;
          proposal.appliedKrId = keyResult.krId;
          return ok({ proposal, keyResult });
        }
      }
      if (c === "key-results" && d) {
        const kr = sp.keyResults.find((k: any) => k.krId === d);
        if (!kr) return fail(404, "KR_NOT_FOUND", "关键成果不存在");
        const bumpKr = () => {
          kr.version += 1;
          kr.updatedAt = NOW;
        };
        const pendingCountOf = (krId: string) => sp.krDeliveries.filter((x: any) => x.krId === krId && x.lifecycle === "submitted").length;
        if (seg.length === 4 && method === "PATCH") {
          // PATCH /projects/:key/key-results/:krId { baseVersion, edits } — optimistic lock + whitelist.
          if (body?.baseVersion !== kr.version) return fail(409, "KR_VERSION_CONFLICT", "关键成果已被更新，请刷新后重试");
          const edits = body?.edits && typeof body.edits === "object" ? body.edits : body ?? {};
          const forbidden = ["status", "progressPct", "lifecycle", "achieved", "achievedBy", "achievedAt"];
          for (const k of forbidden) {
            if (Object.prototype.hasOwnProperty.call(edits, k) || Object.prototype.hasOwnProperty.call(body ?? {}, k)) {
              return fail(400, "FIELD_NOT_ALLOWED", `不允许修改字段：${k}`);
            }
          }
          if (kr.lifecycle === "achieved") return fail(409, "KR_ACHIEVED_REOPEN_REQUIRED", "已达成关键成果需先重新开启才能修改");
          for (const k of ["title", "deliverable", "visibleOutcome", "acceptance", "requiredKinds", "deliverableSpec", "dueAt", "ownerBotId", "streamId"]) {
            if (edits[k] !== undefined) kr[k] = edits[k];
          }
          bumpKr();
          return ok(kr);
        }
        if (e === "adopt-legacy" && seg.length === 5 && method === "POST") {
          if (kr.lifecycle !== "legacy_unreviewed") return fail(409, "KR_STATE_CONFLICT", "只有历史未评审的关键成果可以认可生效");
          if (!String(body?.title ?? "").trim() || !String(body?.acceptance ?? "").trim()) {
            return fail(400, "INVALID_INPUT", "请填写关键成果标题与验收标准");
          }
          kr.title = body.title;
          kr.deliverable = body.deliverable ?? kr.deliverable;
          kr.visibleOutcome = body.visibleOutcome ?? kr.visibleOutcome;
          kr.acceptance = body.acceptance;
          kr.requiredKinds = Array.isArray(body.requiredKinds) && body.requiredKinds.length ? body.requiredKinds : kr.requiredKinds;
          kr.deliverableSpec = body.deliverableSpec ?? { requiredKinds: kr.requiredKinds, minValidDeliveries: 1 };
          kr.lifecycle = "active";
          bumpKr();
          return ok({ keyResult: kr });
        }
        if (seg.length === 5 && method === "POST" && (e === "retire" || e === "reopen")) {
          if (flags.failKrAction === e) return fail(500, "MOCK_KR_FAIL", "关键成果操作暂时失败");
          if (e === "retire" && kr.lifecycle === "retired") return fail(409, "KR_STATE_CONFLICT", "关键成果已退役");
          if (e === "reopen" && kr.lifecycle === "active") return fail(409, "KR_STATE_CONFLICT", "关键成果已是进行中");
          kr.lifecycle = e === "retire" ? "retired" : "active";
          bumpKr();
          return ok(kr);
        }
        if (e === "deliveries" && seg.length === 5 && method === "GET") {
          return ok(sp.krDeliveries.filter((x: any) => x.krId === d));
        }
        if (e === "deliveries" && seg.length === 5 && method === "POST") {
          // POST /projects/:key/key-results/:krId/deliveries { kind, target, note? }
          if (kr.lifecycle === "retired" || kr.lifecycle === "achieved") {
            return fail(409, "KR_NOT_ACCEPTING_DELIVERIES", "该关键成果当前不接受交付证据");
          }
          const kind = body?.kind;
          if (!kr.requiredKinds.includes(kind)) {
            return fail(400, "INVALID_INPUT", `该关键成果只接受 ${kr.requiredKinds.join(" / ")} 类型的交付证据`);
          }
          const target = String(body?.target ?? "").trim();
          if (!target) return fail(400, "INVALID_INPUT", "请填写交付目标");
          if (kind === "link" && !/^https?:\/\//i.test(target)) return fail(400, "INVALID_INPUT", "链接交付需要有效的 http(s) 地址");
          const invalid = target.includes("validation-fail");
          seq += 1;
          const delivery = {
            deliveryId: `kr-del-new-${seq}`, krId: kr.krId, projectId: sp.id, kind, targetText: target,
            ...(kind === "link" ? { targetUrl: target } : {}),
            validationStatus: invalid ? "invalid" : "valid",
            lifecycle: "submitted", note: String(body?.note ?? ""), createdAt: NOW,
          };
          sp.krDeliveries.unshift(delivery);
          kr.pendingDeliveryCount = pendingCountOf(kr.krId);
          kr.latestDeliveryAt = NOW;
          if (kr.lifecycle === "active" || kr.lifecycle === "rework" || kr.lifecycle === "legacy_unreviewed") kr.lifecycle = "pending_acceptance";
          bumpKr();
          return ok({ delivery, keyResult: kr });
        }
        if (e === "deliveries" && f && g && method === "POST" && (g === "withdraw" || g === "reverify")) {
          const delivery = sp.krDeliveries.find((x: any) => x.deliveryId === f && x.krId === kr.krId);
          if (!delivery) return fail(404, "DELIVERY_NOT_FOUND", "交付证据不存在");
          if (g === "withdraw") {
            if (delivery.lifecycle !== "submitted") return fail(409, "KR_DELIVERY_NOT_PENDING", "只有待验收的交付证据可以撤回");
            delivery.lifecycle = "withdrawn";
            kr.pendingDeliveryCount = pendingCountOf(kr.krId);
            if (kr.lifecycle === "pending_acceptance" && kr.pendingDeliveryCount === 0) kr.lifecycle = "active";
            bumpKr();
            return ok({ delivery, keyResult: kr });
          }
          // reverify: recompute validation from the mock target text
          delivery.validationStatus = String(delivery.targetText ?? "").includes("validation-fail") ? "invalid" : "valid";
          bumpKr();
          return ok({ delivery, keyResult: kr, changed: true });
        }
        if (e === "deliveries" && f && g && method === "POST" && (g === "accept" || g === "reject")) {
          if (flags.failKrAction === g) return fail(500, "MOCK_KR_FAIL", "关键成果操作暂时失败");
          if (g === "reject") {
            if (kr.lifecycle !== "pending_acceptance") return fail(409, "KR_STATE_CONFLICT", "关键成果当前不在待验收状态");
            const delivery = sp.krDeliveries.find((x: any) => x.deliveryId === f && x.krId === kr.krId);
            if (!delivery) return fail(404, "DELIVERY_NOT_FOUND", "交付证据不存在");
            if (delivery.lifecycle !== "submitted") return fail(409, "KR_DELIVERY_NOT_PENDING", "该交付证据当前状态不可退回");
            delivery.lifecycle = "rejected";
            kr.pendingDeliveryCount = pendingCountOf(kr.krId);
            kr.lifecycle = "rework";
            bumpKr();
            return ok({ delivery, keyResult: kr, achieved: false, missingKinds: [] });
          }
          // accept: real rules — pending_acceptance + submitted valid delivery, then requiredKinds / minValidDeliveries.
          if (kr.lifecycle !== "pending_acceptance") return fail(409, "KR_STATE_CONFLICT", "关键成果当前不在待验收状态");
          const delivery = sp.krDeliveries.find((x: any) => x.deliveryId === f && x.krId === kr.krId);
          if (!delivery) return fail(404, "DELIVERY_NOT_FOUND", "交付证据不存在");
          if (delivery.lifecycle !== "submitted") return fail(409, "KR_DELIVERY_NOT_PENDING", "该交付证据当前状态不可验收");
          if (delivery.validationStatus !== "valid") {
            return fail(400, "DELIVERY_INVALID", "该交付证据校验未通过（invalid），请提交者重新交付后再验收");
          }
          delivery.lifecycle = "accepted";
          const acceptedRows = sp.krDeliveries.filter((x: any) => x.krId === kr.krId && x.lifecycle === "accepted" && x.validationStatus === "valid");
          const missingKinds = (kr.requiredKinds ?? []).filter((kind: string) => !acceptedRows.some((x: any) => x.kind === kind));
          const minValid = kr.deliverableSpec?.minValidDeliveries ?? kr.minValidDeliveries ?? 1;
          const achieved = missingKinds.length === 0 && acceptedRows.length >= minValid;
          kr.pendingDeliveryCount = pendingCountOf(kr.krId);
          kr.validDeliveryCount = acceptedRows.length;
          if (achieved) {
            kr.lifecycle = "achieved";
            kr.achievedAt = NOW;
          } else {
            kr.lifecycle = "pending_acceptance";
          }
          bumpKr();
          return ok({ delivery, keyResult: kr, achieved, missingKinds });
        }
      }
    }
    // ── bots options ───────────────────────────────────────────────────────
    if (a === "n1" && b === "bots" && c === "options" && method === "GET") return ok(spaces[0].bots);

    // ── library ────────────────────────────────────────────────────────────
    if (a === "library") {
      if (seg.length === 1 && method === "GET") {
        const projectId = u.searchParams.get("projectId");
        if (projectId) {
          const sp = findSpace(projectId);
          if (!sp) return fail(400, "LIBRARY_INVALID", "找不到对应现场");
          return ok(sp.library);
        }
        return ok({ items: globalCreds, projects: [], members: [], supported: true, sources: [] });
      }
      if (seg.length === 2 && b === "history" && method === "GET") {
        const id = u.searchParams.get("id");
        const found = id ? findLibraryItem(id) : null;
        if (!found) return fail(400, "LIBRARY_INVALID", "资料不存在");
        return ok(found.sp ? found.sp.historyById[id as string] ?? [] : []);
      }
      if (seg.length === 2 && b === "source" && method === "GET") {
        const id = u.searchParams.get("id");
        const found = id ? findLibraryItem(id) : null;
        if (!found) return fail(400, "LIBRARY_INVALID", "资料不存在");
        if (found.item.kind === "credential") return fail(400, "LIBRARY_INVALID", "凭据不可预览来源正文");
        return ok({ title: found.item.title, text: "来源正文：这是真实的来源内容，用于核对。", truncated: false });
      }
      if (seg.length === 2 && b === "reads" && method === "GET") {
        return ok([{ actor: "本人 · 面板", at: NOW }]);
      }
      if (seg.length === 1 && method === "POST") {
        const action = String(body?.action ?? "");
        if ((flags.failLibraryActions as string[]).includes(action)) return fail(400, "LIBRARY_INVALID", `模拟失败：${action}`);
        const sp = findSpace(body?.projectId);
        const projectId = sp?.id ?? body?.projectId;
        const cleanStr = (v: any): string => (typeof v === "string" ? v.trim() : "");
        // Mirrors library-service.ts fields() lines 35-52.
        const validateInput = (input: any): { error?: [string, string]; data?: any } => {
          const kind = input?.kind;
          if (!["credential", "machine", "workspace", "dependency", "document", "artifact", "service", "note"].includes(String(kind))) {
            return { error: ["LIBRARY_INVALID", "请选择资料类型。"] };
          }
          const title = cleanStr(input?.title);
          const location = cleanStr(input?.location);
          const note = cleanStr(input?.note);
          const account = cleanStr(input?.account);
          const environment = cleanStr(input?.environment);
          const secret = input?.secret;
          if (!title || !(location || kind === "credential" || kind === "note")) {
            return { error: ["LIBRARY_INVALID", "请填写名称与位置。"] };
          }
          if (/^(?:javascript|vbscript|data|blob):/i.test(location)) {
            return { error: ["LIBRARY_INVALID", "请填写正常路径、主机或链接。"] };
          }
          if (kind !== "credential" && (secret || account)) {
            return { error: ["LIBRARY_INVALID", "账号和密钥请保存到凭据库。"] };
          }
          return { data: { kind, title, location, note, account, environment } };
        };
        const bump = (item: any): void => {
          item.version += 1;
          item.updatedAt = NOW;
        };
        if (action === "save") {
          const parsed = validateInput(body?.input ?? {});
          if (parsed.error) return fail(400, parsed.error[0], parsed.error[1]);
          const data = parsed.data;
          if (!body?.id) {
            if (!sp) return fail(400, "LIBRARY_INVALID", "找不到对应现场");
            if (data.kind === "credential") return fail(400, "LIBRARY_INVALID", "请在「密码与凭证」中新建凭据。");
            // library-service.ts:538: ordinary materials are always shared to the project (shared:false is rejected).
            if (body?.shared === false) return fail(400, "LIBRARY_INVALID", "普通资料对项目内全部成员可查阅，不能取消共享。");
            seq += 1;
            const id = `lib-new-${seq}`;
            sp.library.items.unshift({
              id, version: 1, ...data, state: "active", source: "owner", sessionId: null, botId: null, updatedAt: NOW,
              links: [{ projectId: sp.id, name: sp.name, shared: true, readers: [] }],
            });
            return ok({ saved: true, id });
          }
          const found = findLibraryItem(body.id);
          if (!found) return fail(400, "LIBRARY_INVALID", "资料不存在");
          const { sp: lsp, item } = found;
          if (body.version !== item.version) return fail(400, "LIBRARY_INVALID", "内容已更新，请刷新后重试。");
          // library-service.ts:535: only active items can be saved; kind is immutable.
          if (item.state !== "active") return fail(400, "LIBRARY_INVALID", "只有使用中的资料可以编辑。");
          if (item.kind !== data.kind) return fail(400, "LIBRARY_INVALID", "资料类型创建后不可修改。");
          if (lsp && item.kind !== "credential" && !item.links.some((l: any) => l.projectId === projectId)) {
            return fail(400, "LIBRARY_INVALID", "资料未关联当前现场");
          }
          if (data.kind === "credential" && lsp) {
            return fail(400, "LIBRARY_INVALID", "请在「密码与凭证」中编辑，修改会同步到所有关联项目。");
          }
          // library-service.ts:553-559: a referenced material must resend its ref and match the source's current location.
          if (body?.input?.ref || item.ref) {
            const ref = body?.input?.ref;
            if (!ref || !item.ref || ref.kind !== item.ref.kind || ref.id !== item.ref.id) {
              return fail(400, "LIBRARY_INVALID", "来源引用必须原样保留。");
            }
            const sourceLocation = item.currentLocation ?? item.location;
            if (item.refState === "missing") return fail(400, "LIBRARY_INVALID", "来源不存在，请刷新或归档该引用。");
            if (data.location !== sourceLocation) {
              return fail(400, "LIBRARY_INVALID", "请先换用来源的最新位置。");
            }
          }
          Object.assign(item, data);
          bump(item);
          return ok({ saved: true, id: item.id });
        }
        if (action === "link") {
          if (!sp) return fail(400, "LIBRARY_INVALID", "找不到对应现场");
          const g = globalCreds.find((x) => x.id === body?.id) ?? globalCreds.find((x) => x.id === body?.id);
          if (!g) return fail(400, "LIBRARY_INVALID", "凭据不存在");
          if (g.kind !== "credential" || g.state !== "active") return fail(400, "LIBRARY_INVALID", "只有使用中的凭据可以关联到现场");
          // library-service.ts:606: reject duplicate links; mutate the SAME credential row and bump version.
          if (g.links.some((l: any) => l.projectId === sp.id)) return fail(400, "LIBRARY_INVALID", "该凭据已关联本现场");
          g.links.push({ projectId: sp.id, name: sp.name, readers: [], shared: body?.shared === true });
          bump(g);
          if (!sp.library.items.some((i: any) => i.id === g.id)) sp.library.items.unshift(g);
          return ok({ saved: true, id: g.id });
        }
        const found = findLibraryItem(body?.id);
        if (!found) return fail(400, "LIBRARY_INVALID", "资料不存在");
        const { sp: lsp, item } = found;
        const link = item.links.find((l: any) => l.projectId === projectId);
        if (body?.projectId && lsp && !link) return fail(400, "LIBRARY_INVALID", "资料未关联当前现场");
        if (body?.version !== undefined && body.version !== item.version) {
          return fail(400, "LIBRARY_INVALID", "内容已更新，请刷新后重试。");
        }
        if (action === "accept") {
          if (item.state !== "pending") return fail(400, "LIBRARY_INVALID", "只有待确认的资料可以收录");
          item.state = "active";
          bump(item);
          return ok({ saved: true, id: item.id });
        }
        if (action === "ignore") {
          if (item.state !== "pending") return fail(400, "LIBRARY_INVALID", "只有待确认的资料可以忽略");
          item.state = "ignored";
          bump(item);
          return ok({ saved: true, id: item.id });
        }
        if (action === "archive") {
          if (item.state !== "active") return fail(400, "LIBRARY_INVALID", "只有使用中的资料可以归档");
          item.state = "archived";
          bump(item);
          return ok({ saved: true, id: item.id });
        }
        if (action === "restore") {
          if (item.state !== "archived" && item.state !== "ignored") return fail(400, "LIBRARY_INVALID", "只有已归档或已忽略的资料可以恢复");
          // library-service.ts:579: ignored items return to the pending confirmation queue.
          item.state = item.state === "ignored" ? "pending" : "active";
          bump(item);
          return ok({ saved: true, id: item.id });
        }
        if (action === "share") {
          if (!link || item.state !== "active" || typeof body?.shared !== "boolean") {
            return fail(400, "LIBRARY_INVALID", "当前资料不能共享");
          }
          if (item.kind !== "credential" && body.shared === false) {
            return fail(400, "LIBRARY_INVALID", "普通资料对项目内全部成员可查阅，不能取消共享。");
          }
          link.shared = body.shared;
          link.readers = (link.readers ?? []).filter((r: any) => r.author);
          bump(item);
          return ok({ saved: true, id: item.id });
        }
        if (action === "grant") {
          if (item.kind !== "credential") return fail(400, "LIBRARY_INVALID", "只有凭据可以指定可访问的会话。");
          if (!link || item.state !== "active" || !Array.isArray(body?.readers)) {
            return fail(400, "LIBRARY_INVALID", "当前凭据不能授权");
          }
          link.readers = body.readers.map((r: any) => ({ sessionUid: r.sessionUid, membershipId: r.membershipId, botId: r.botId }));
          link.shared = false;
          bump(item);
          return ok({ saved: true, id: item.id });
        }
        if (action === "unlink") {
          if (item.kind !== "credential" || !link) return fail(400, "LIBRARY_INVALID", "当前凭据未关联本现场");
          item.links = item.links.filter((l: any) => l !== link);
          if (lsp) lsp.library.items = lsp.library.items.filter((i: any) => i.id !== item.id);
          bump(item);
          return ok({ saved: true, id: item.id });
        }
        return fail(400, "LIBRARY_INVALID", `不支持的动作：${action}`);
      }
    }
    if (a === "n1" && b === "executor-catalog" && method === "GET") {
      return ok([
        {
          group: "default", label: "默认位置", deviceId: null, online: true,
          executors: [{ kind: "dsh", label: "DSH 原生", models: ["默认模型"], available: true, deliveryReady: true }],
        },
        {
          group: "local", label: "本设备", deviceId: null, online: true,
          executors: [
            { kind: "dsh", label: "DSH 原生", models: ["默认模型", "对话一号", "对话二号"], available: true, deliveryReady: true },
            { kind: "codex", label: "Codex", models: ["开发一号"], available: true, deliveryReady: false, deliveryNote: "ACP 启动配置未配置" },
          ],
        },
      ]);
    }
    if (a === "n1" && b === "rail" && c === "notes" && method === "POST") {
      return ok({ note: { id: "rail-note-1", sessionUid: body?.sessionUid, body: body?.body } });
    }
    if (a === "executors" && seg.length === 1 && method === "GET") return ok([]);
    if (a === "stations" && b && c === "probe" && method === "POST") return ok({ status: "ready" });

    return fail(404, "NOT_FOUND", `未模拟的接口：${method} ${path}`);
  });

  return {
    spaces,
    flags,
    calls,
    globalCreds,
    fetchMock,
    callsTo: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path),
  };
}
