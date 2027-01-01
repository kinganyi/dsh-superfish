/**
 * Shared fixtures + in-memory fetch mock for soul-s4 live partners tests.
 * Simulates the real /superfish/api endpoints (envelope {ok,data,error,meta}).
 */
import { vi } from "vitest";
import type {
  ApiAiTask,
  ApiBot,
  ApiBotVersion,
  ApiFunctionCase,
  ApiFunctionDetail,
  ApiFunctionRevision,
  ApiFunctionStep,
  ApiInjectionReceipt,
  ApiMemoryBuckets,
  ApiPolicy,
} from "../src/client/components/partners/livePartnersApi.ts";
import {
  INITIAL_FUNCTIONS,
  INITIAL_PARTNERS,
  draftFromFunction,
  type FunctionDraftState,
  type FunctionStep,
} from "../src/client/components/partners/model.ts";

export interface MockCall {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly body: unknown;
}

export interface LongTermRecord {
  readonly title: string;
  readonly body: string;
  readonly updatedAt: string;
}

export interface MockFail {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

export interface MockState {
  bots: ApiBot[];
  details: Record<string, ApiFunctionDetail>;
  tasks: ApiAiTask[];
  policies: ApiPolicy[];
  buckets: Record<string, ApiMemoryBuckets>;
  longTerm: Record<string, Record<string, LongTermRecord>>;
  receipts: Record<string, ApiInjectionReceipt>;
  projects: Array<{ readonly projectId: string; readonly key: string; readonly name: string }>;
  rosters: Record<string, {
    readonly projectId: string;
    readonly projectKey: string;
    readonly projectName: string;
    readonly memberships: Array<{ readonly membershipId: string; readonly botId: string; readonly role: string; readonly status: string }>;
  }>;
  calls: MockCall[];
  publishFail: MockFail | null;
  updateFail: MockFail | null;
  submitFail: MockFail | null;
  mergeFail: MockFail | null;
  aiTaskStatus: string;
  aiParkReason: string | null;
  aiSkipRevision: boolean;
  appliedAiTaskIds: Record<string, boolean>;
  idCounter: number;
}

export function makeBot(input: {
  botId: string;
  name: string;
  roleKey: string | null;
  isFlagship?: boolean;
  status?: string;
  functions?: ApiFunctionDetail[];
  bio?: string;
  whenText?: string;
  expectedText?: string;
  avoidText?: string;
  avoidFrozen?: boolean;
  promptText?: string;
}): ApiBot {
  const version: ApiBotVersion = {
    versionId: `bv_${input.botId}_1`,
    botId: input.botId,
    version: 1,
    promptDocId: null,
    promptText: input.promptText ?? "",
    whenText: input.whenText ?? "",
    expectedText: input.expectedText ?? "",
    avoidText: input.avoidText ?? "",
    avoidFrozen: input.avoidFrozen === true,
    profileBio: input.bio ?? "",
  };
  return {
    botId: input.botId,
    name: input.name,
    kind: "agent",
    roleKey: input.roleKey,
    scopeKind: "org",
    scopeId: "org:default",
    status: input.status ?? "active",
    isFlagship: input.isFlagship === true,
    activeVersion: 1,
    avoidFrozen: input.avoidFrozen === true,
    currentVersion: version,
    mountedFunctions: (input.functions ?? []).map((fn) => ({
      functionId: fn.functionId,
      slug: fn.slug,
      name: fn.name,
      summary: fn.summary,
      status: fn.status,
      revision: fn.revision,
      stepCount: fn.steps?.length ?? 0,
      caseCount: fn.cases?.length ?? 0,
    })),
  };
}

export function makeStep(overrides: Partial<ApiFunctionStep> & { title: string }): ApiFunctionStep {
  return {
    stepId: `step_${overrides.title.replace(/\s+/g, "_").slice(0, 12)}`,
    ordinal: 1,
    instruction: `执行「${overrides.title}」`,
    acceptance: `${overrides.title}完成标准`,
    evidenceRequired: true,
    ...overrides,
  };
}

export function makeCase(overrides: Partial<ApiFunctionCase> & { caseId: string; title: string }): ApiFunctionCase {
  return {
    functionId: "fn-test",
    kind: "golden",
    sourceKind: "manual",
    input: { text: overrides.title },
    expectedBehavior: "符合预期",
    avoidBehavior: "避免出错",
    status: "active",
    createdAt: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

export function makeRevision(overrides: Partial<ApiFunctionRevision> & {
  revisionId: string;
  revision: number;
  status: string;
  body: string;
  steps: ApiFunctionStep[];
}): ApiFunctionRevision {
  return {
    functionId: "fn-test",
    whyChange: `变更理由 v${overrides.revision}`,
    predictionJson: {},
    contextJson: {},
    observedJson: {},
    utilityJson: {},
    gatesJson: {},
    publishedAt: null,
    ...overrides,
  };
}

export function makeDetail(overrides: Partial<ApiFunctionDetail> & {
  functionId: string;
  name: string;
  status: string;
  currentRevisionId: string;
  body: string;
  steps: ApiFunctionStep[];
  revisions: ApiFunctionRevision[];
}): ApiFunctionDetail {
  const current = overrides.revisions.find((rev) => rev.revisionId === overrides.currentRevisionId);
  return {
    slug: overrides.functionId,
    summary: overrides.name,
    revision: current?.revision ?? 0,
    covers: current?.contextJson && Array.isArray(current.contextJson.covers) ? (current.contextJson.covers as string[]) : [],
    doesNotCover: current?.contextJson && Array.isArray(current.contextJson.doesNotCover) ? (current.contextJson.doesNotCover as string[]) : [],
    cases: [],
    mountedBots: [],
    ...overrides,
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function envelopeOk(data: unknown, status = 200): Response {
  const payload = { ok: true, data, error: null, meta: { ts: new Date().toISOString(), durationMs: 1 } };
  return {
    ok: true,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as unknown as Response;
}

function envelopeFail(status: number, code: string, message: string): Response {
  const payload = { ok: false, data: null, error: { code, message }, meta: { ts: new Date().toISOString(), durationMs: 1 } };
  return {
    ok: false,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as unknown as Response;
}

function stepDraft(step: Partial<ApiFunctionStep>, index: number): ApiFunctionStep {
  return {
    ordinal: index + 1,
    title: typeof step.title === "string" ? step.title : `步骤 ${index + 1}`,
    instruction: typeof step.instruction === "string" ? step.instruction : typeof step.title === "string" ? step.title : "",
    acceptance: typeof step.acceptance === "string" ? step.acceptance : "步骤已完成且有可核查产物",
    evidenceRequired: step.evidenceRequired !== false,
  } as ApiFunctionStep;
}

export interface SeedOptions {
  /** Fail modes applied at start. */
  readonly publishFail?: MockFail | null;
  readonly updateFail?: MockFail | null;
}

/** Build a standard live fixture: designer (published fn with 3 revisions) + engineer. */
export function createBaseState(options: SeedOptions = {}): MockState {
  const liveSteps: ApiFunctionStep[] = [
    makeStep({
      stepId: "step_live_1",
      ordinal: 1,
      title: "确定主光源与色温",
      instruction: "根据委托原话确定主光源方向与色温。",
      acceptance: "海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%",
      evidenceRequired: true,
    }),
    makeStep({
      stepId: "step_live_2",
      ordinal: 2,
      title: "铺陈海雾底色与远景",
      instruction: "先铺冷调海雾底色，再画出远景层次。",
      acceptance: "远景与海雾交界没有脏灰",
      evidenceRequired: true,
    }),
  ];
  const cases: ApiFunctionCase[] = [
    makeCase({
      caseId: "case_golden_1",
      functionId: "fn-design",
      kind: "golden",
      title: "晨雾灯塔封面",
      input: { text: "清晨的海雾、冷一点的蓝灰，灯塔那一盏暖光要留住" },
      expectedBehavior: "用冷调海雾底色，把暖光留在灯塔与窗",
      avoidBehavior: "暖色铺满整张画面",
    }),
    makeCase({
      caseId: "case_negative_1",
      functionId: "fn-design",
      kind: "negative",
      title: "甜腻橙黄海报",
      input: { text: "整张画面都要橙黄甜腻" },
      expectedBehavior: "拒绝大面积暖色",
      avoidBehavior: "暖色面积超过 20%",
    }),
  ];
  const liveRevision = makeRevision({
    revisionId: "rev-design-3",
    functionId: "fn-design",
    revision: 3,
    status: "published",
    body: "旧正文：保持海雾明度差，暖色只作点睛。",
    steps: liveSteps,
    whyChange: "补齐冷暖面积自检",
    predictionJson: { summary: "暖色面积稳定在 20% 以内", criteriaSummary: "海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%" },
    contextJson: { covers: ["诗集封面与封底"], doesNotCover: ["跳过本人签字直接发布"] },
    observedJson: { samples: 4, successCount: 3, failureCount: 1, lastObservedAt: "2026-12-22T10:00:00Z" },
    utilityJson: { score: 0.72, successRate: 0.75, samples: 4, minSamples: 3 },
    gatesJson: { structure: { status: "pass" }, size: { status: "pass" }, replay: { status: "pass" }, no_regression: { status: "pass" } },
    publishedAt: "2026-12-20T10:00:00Z",
    decidedBy: "owner:local",
    decidedAt: "2026-12-20T10:00:00Z",
  });
  const oldRevision = makeRevision({
    revisionId: "rev-design-2",
    functionId: "fn-design",
    revision: 2,
    status: "superseded",
    body: "更旧正文：只用冷灰铺底。",
    steps: liveSteps.map((step) => ({ ...step, stepId: `${step.stepId}_old` })),
    whyChange: "旧版补色温",
    predictionJson: { summary: "旧版保持在 25% 以内", criteriaSummary: "暖色面积占比 ≤ 25%" },
    contextJson: { covers: ["诗集封面"], doesNotCover: ["跳过本人签字直接发布"] },
    publishedAt: "2026-12-10T10:00:00Z",
    decidedBy: "owner:local",
  });
  const oldestRevision = makeRevision({
    revisionId: "rev-design-1",
    functionId: "fn-design",
    revision: 1,
    status: "superseded",
    body: "首版正文。",
    steps: liveSteps,
    whyChange: "首版",
    contextJson: { covers: ["封面"], doesNotCover: [] },
    publishedAt: "2026-12-01T10:00:00Z",
  });
  const designDetail = makeDetail({
    functionId: "fn-design",
    slug: "experience-design",
    name: "交互与视觉设计",
    summary: "画面与版式的视觉设计",
    status: "published",
    revision: 3,
    currentRevisionId: "rev-design-3",
    body: liveRevision.body,
    steps: liveSteps,
    cases,
    mountedBots: [{ botId: "bot_designer", name: "体验设计师", isFlagship: false }],
    revisions: [liveRevision, oldRevision, oldestRevision],
  });
  const engRevision = makeRevision({
    revisionId: "rev-eng-1",
    functionId: "fn-eng",
    revision: 1,
    status: "published",
    body: "工程实现正文。",
    steps: [makeStep({ stepId: "step_eng_1", title: "实现核心逻辑", ordinal: 1 })],
    predictionJson: { summary: "实现稳定", criteriaSummary: "单元测试通过" },
    contextJson: { covers: ["功能实现"], doesNotCover: ["跳过评审"] },
    publishedAt: "2026-12-18T10:00:00Z",
  });
  const engDetail = makeDetail({
    functionId: "fn-eng",
    slug: "code-implementation",
    name: "实现与重构",
    summary: "代码实现与重构",
    status: "published",
    revision: 1,
    currentRevisionId: "rev-eng-1",
    body: engRevision.body,
    steps: engRevision.steps ?? [],
    cases: [makeCase({ caseId: "case_eng_1", functionId: "fn-eng", title: "重构一个小模块", input: { text: "重构" } })],
    mountedBots: [{ botId: "bot_engineer", name: "测试专用工程师乙", isFlagship: false }],
    revisions: [engRevision],
  });
  const flagshipDetail = makeDetail({
    functionId: "fn-super",
    slug: "super-agent-pm",
    name: "总控统筹与交付",
    summary: "总控统筹",
    status: "published",
    revision: 2,
    currentRevisionId: "rev-super-2",
    body: "总控正文",
    steps: [makeStep({ stepId: "step_super_1", title: "拆解委托目标" })],
    cases: [],
    mountedBots: [{ botId: "bot_flagship", name: "超级肥鱼", isFlagship: true }],
    revisions: [
      makeRevision({
        revisionId: "rev-super-2",
        functionId: "fn-super",
        revision: 2,
        status: "published",
        body: "总控正文",
        steps: [makeStep({ stepId: "step_super_1", title: "拆解委托目标" })],
        publishedAt: "2026-12-15T10:00:00Z",
      }),
    ],
  });
  const bots: ApiBot[] = [
    makeBot({
      botId: "bot_flagship",
      name: "超级肥鱼",
      roleKey: null,
      isFlagship: true,
      functions: [flagshipDetail],
      whenText: "统筹全部现场与伙伴",
    }),
    makeBot({
      botId: "bot_designer",
      name: "体验设计师",
      roleKey: "designer",
      functions: [designDetail],
      bio: "封面、插画与版面气质的共同打磨者",
      whenText: "需要打磨画面气质与版式时",
      expectedText: "先定光色再抠细节",
      avoidText: "不得跳过人门直接对外发布",
      avoidFrozen: true,
    }),
    makeBot({
      botId: "bot_engineer",
      name: "测试专用工程师乙",
      roleKey: "engineer",
      functions: [engDetail],
      bio: "负责实现与重构",
      whenText: "需要写代码与重构时",
      expectedText: "小步提交并自测",
      avoidText: "不得绕过安全边界",
    }),
    makeBot({
      botId: "bot_retired",
      name: "退休老伙伴",
      roleKey: "retro",
      status: "retired",
      functions: [designDetail],
    }),
  ];
  const buckets: Record<string, ApiMemoryBuckets> = {
    bot_designer: {
      botId: "bot_designer",
      longTerm: [
        {
          entryId: "mem_lt_1",
          title: "长期设定",
          excerpt: "先读原话再动笔",
          kind: "fact",
          kindLabel: "事实",
          updatedAt: "2026-12-20T09:00:00Z",
          pinned: false,
          aiVisible: true,
          sourceCount: 0,
        },
      ],
      longTermCount: 1,
      projects: [
        {
          projectId: "proj_1",
          projectName: "海光诗集",
          shared: [
            {
              entryId: "mem_shared_1",
              title: "诗集主色规范",
              excerpt: "海雾蓝灰打底，暖光只留给灯塔",
              kind: "preference",
              kindLabel: "偏好",
              updatedAt: "2026-12-21T09:00:00Z",
              pinned: false,
              aiVisible: true,
              sourceCount: 1,
            },
          ],
          personal: [],
        },
      ],
      totalCount: 2,
      generatedAt: "2026-12-29T10:00:00Z",
    },
  };
  const longTerm: Record<string, Record<string, LongTermRecord>> = {
    bot_designer: {
      mem_lt_1: {
        title: "长期设定",
        body: "先读原话里的情绪与硬要求，再动笔排布光色。",
        updatedAt: "2026-12-20T09:00:00Z",
      },
    },
  };
  const receipts: Record<string, ApiInjectionReceipt> = {
    bot_designer: {
      botId: "bot_designer",
      generatedAt: "2026-12-30T20:00:00Z",
      ledger: {
        batches: [
          {
            traceId: "trace_1",
            ts: "2026-12-29T10:20:00Z",
            sessionUid: "sess_1",
            projectId: "proj_1",
            entries: [
              {
                entryId: "mem_shared_1",
                title: "诗集主色规范",
                kind: "preference",
                kindLabel: "偏好",
                excerpt: "海雾蓝灰打底，暖光只留给灯塔",
              },
            ],
          },
        ],
      },
      sessions: [
        {
          sessionUid: "sess_1",
          title: "海光诗集封面讨论",
          projectId: "proj_1",
          projectName: "海光诗集",
          status: "active",
        },
      ],
    },
  };
  const projects = [{ projectId: "proj_1", key: "proj-1", name: "海光诗集" }];
  const rosters: MockState["rosters"] = {
    "proj-1": {
      projectId: "proj_1",
      projectKey: "proj-1",
      projectName: "海光诗集",
      memberships: [
        { membershipId: "mem_1", botId: "bot_designer", role: "leader", status: "active" },
        { membershipId: "mem_2", botId: "bot_engineer", role: "worker", status: "active" },
        { membershipId: "mem_3", botId: "bot_retired", role: "pm", status: "active" },
      ],
    },
  };
  const policies: ApiPolicy[] = [
    {
      policyId: "pol_1",
      subjectKind: "bot",
      subjectId: "bot_designer",
      capability: "library.read",
      scopeKind: "project",
      scopeId: "proj_1",
      effect: "allow",
      reason: "读取本项目资料",
      grantedAt: "2026-12-20T09:00:00Z",
    },
    {
      policyId: "pol_2",
      subjectKind: "bot",
      subjectId: "bot_designer",
      capability: "message.send_external",
      scopeKind: "org",
      scopeId: "org:default",
      effect: "deny",
      reason: "默认拒绝外发",
      grantedAt: "2026-12-20T09:00:00Z",
    },
    {
      policyId: "pol_other",
      subjectKind: "bot",
      subjectId: "bot_engineer",
      capability: "code.exec",
      scopeKind: "project",
      scopeId: "proj_1",
      effect: "allow",
    },
  ];
  return {
    bots,
    details: { "fn-design": designDetail, "fn-eng": engDetail, "fn-super": flagshipDetail },
    tasks: [],
    policies,
    buckets,
    longTerm,
    receipts,
    projects,
    rosters,
    calls: [],
    publishFail: options.publishFail ?? null,
    updateFail: options.updateFail ?? null,
    submitFail: null,
    mergeFail: null,
    aiTaskStatus: "done",
    aiParkReason: null,
    aiSkipRevision: false,
    appliedAiTaskIds: {},
    idCounter: 100,
  };
}

function nextId(state: MockState, prefix: string): string {
  state.idCounter += 1;
  return `${prefix}_${state.idCounter}`;
}

function findDetailByRevision(state: MockState, revisionId: string): { detail: ApiFunctionDetail; revision: ApiFunctionRevision } | null {
  for (const detail of Object.values(state.details)) {
    const revision = (detail.revisions ?? []).find((rev) => rev.revisionId === revisionId);
    if (revision) return { detail, revision };
  }
  return null;
}

/** Simulate the AI worker success path: create a draft revision then submit it as proposed. */
function applyAiTaskDone(state: MockState, task: ApiAiTask): void {
  if (task.status !== "done" || state.appliedAiTaskIds[task.taskId]) return;
  state.appliedAiTaskIds[task.taskId] = true;
  if (state.aiSkipRevision) return;
  const fnId = String(task.scope ?? "").replace(/^function:/, "");
  const detail = state.details[fnId];
  if (!detail) return;
  const payload = (task.payload ?? {}) as Record<string, unknown>;
  const proposalKind = typeof payload.proposalKind === "string" ? payload.proposalKind : "improve";
  const mergeSourceIds = Array.isArray(payload.mergeSourceIds) ? payload.mergeSourceIds.map(String) : [];
  const revs = detail.revisions ?? [];
  const maxRev = revs.reduce((max, rev) => Math.max(max, rev.revision), 0);
  const revisionId = `rev-${fnId}-${maxRev + 1}`;
  const baseSteps = detail.steps ?? [];
  const revision = makeRevision({
    revisionId,
    functionId: fnId,
    revision: maxRev + 1,
    status: "proposed",
    body: (detail.body ?? "").trim() || `# ${detail.name}\n\nAI 起草提案`,
    steps: baseSteps.map((step, index) => ({
      ...step,
      stepId: `step_${revisionId}_${index + 1}`,
      revisionId,
    })),
    whyChange: typeof payload.whyChange === "string" ? payload.whyChange : "AI 起草提案",
    predictionJson: { summary: "AI 起草提案的预期效果" },
    contextJson: {
      covers: detail.covers ?? [],
      doesNotCover: detail.doesNotCover ?? [],
      proposalKind,
      ...(proposalKind === "merge" ? { mergeSourceIds, mergeStrategy: "deep_copy" } : {}),
    },
  });
  detail.revisions = [revision, ...revs];
  (task as unknown as { result: unknown }).result = {
    functionId: fnId,
    revisionId,
    revision: revision.revision,
    status: "proposed",
  };
}

export function createMockServer(
  options: SeedOptions & { readonly state?: MockState } = {},
): { state: MockState; fetchMock: ReturnType<typeof vi.fn>; install: () => void } {
  const state = options.state ?? createBaseState(options);
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url ?? String(input);
    const parsed = new URL(rawUrl, "http://localhost");
    const search = parsed.search;
    let path = parsed.pathname;
    if (path.startsWith("/superfish/api")) path = path.slice("/superfish/api".length);
    if (!path.startsWith("/")) path = `/${path}`;
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> = {};
    if (typeof init?.body === "string" && init.body.trim()) {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    state.calls.push({ method, path, search, body });
    const seg = path.split("/").filter(Boolean).map((part) => decodeURIComponent(part));

    // ---------------- bots ----------------
    if (method === "GET" && path === "/bots") return envelopeOk(clone(state.bots));
    if (method === "POST" && path === "/bots") {
      const botId = nextId(state, "bot_new");
      const name = String(body.name ?? "新伙伴");
      const bot: ApiBot = makeBot({
        botId,
        name,
        roleKey: null,
        whenText: typeof body.whenText === "string" ? body.whenText : "",
        expectedText: typeof body.expectedText === "string" ? body.expectedText : "",
        avoidText: typeof body.avoidText === "string" ? body.avoidText : "",
      });
      state.bots.push(bot);
      return envelopeOk(clone(bot), 201);
    }
    if (method === "PATCH" && seg[0] === "n1" && seg[1] === "bots" && seg.length === 3) {
      const bot = state.bots.find((item) => item.botId === seg[2]);
      if (!bot) return envelopeFail(404, "BOT_NOT_FOUND", "没有找到这位伙伴");
      if (typeof body.name === "string" && body.name.trim()) bot.name = body.name.trim();
      if (typeof body.bio === "string") {
        bot.currentVersion = { ...(bot.currentVersion ?? {}), profileBio: body.bio };
      }
      return envelopeOk(clone(bot));
    }
    if (method === "PATCH" && seg[0] === "bots" && seg.length === 3 && seg[2] === "version") {
      const bot = state.bots.find((item) => item.botId === seg[1]);
      if (!bot) return envelopeFail(404, "BOT_NOT_FOUND", "没有找到这位伙伴");
      if (bot.avoidFrozen && typeof body.avoidText === "string" && body.avoidText !== (bot.currentVersion?.avoidText ?? "")) {
        return envelopeFail(400, "BOT_AVOID_FROZEN", "底线已冻结锁定，不能直接修改");
      }
      const prev = bot.currentVersion ?? {};
      const nextVersion = (prev.version ?? bot.activeVersion ?? 1) + 1;
      bot.activeVersion = nextVersion;
      bot.currentVersion = {
        ...prev,
        version: nextVersion,
        whenText: typeof body.whenText === "string" ? body.whenText : prev.whenText,
        expectedText: typeof body.expectedText === "string" ? body.expectedText : prev.expectedText,
        avoidText: typeof body.avoidText === "string" ? body.avoidText : prev.avoidText,
      };
      return envelopeOk(clone(bot));
    }
    if (method === "PATCH" && seg[0] === "bots" && seg.length === 2) {
      const bot = state.bots.find((item) => item.botId === seg[1]);
      if (!bot) return envelopeFail(404, "BOT_NOT_FOUND", "没有找到这位伙伴");
      if (typeof body.name === "string" && body.name.trim()) bot.name = body.name.trim();
      return envelopeOk(clone(bot));
    }

    // ---------------- functions/merge + revisions ----------------
    if (method === "GET" && path === "/functions") {
      return envelopeOk(
        Object.values(state.details).map((detail) => ({
          functionId: detail.functionId,
          slug: detail.slug,
          name: detail.name,
          summary: detail.summary,
          status: detail.status,
          revision: detail.revision ?? 0,
          stepCount: detail.steps?.length ?? 0,
          caseCount: detail.cases?.length ?? 0,
          updatedAt: "2026-12-29T10:00:00Z",
        })),
      );
    }
    if (method === "POST" && path === "/functions") {
      const functionId = nextId(state, "fn_new");
      const revId = nextId(state, "fn_rev");
      const bodyText = typeof body.body === "string" && body.body.trim()
        ? body.body
        : `# ${String(body.name ?? "新职能")}\n\n${String(body.summary ?? "")}`;
      // Real store.createFunction inserts revision 1 (draft unless published) and
      // immediately points current_revision_id at it.
      const firstRevision = makeRevision({
        revisionId: revId,
        functionId,
        revision: 1,
        status: body.status === "published" ? "published" : "draft",
        body: bodyText,
        steps: [],
        whyChange: "新建职能",
        predictionJson: {},
        contextJson: { covers: [], doesNotCover: [] },
      });
      const detail: ApiFunctionDetail = makeDetail({
        functionId,
        slug: typeof body.slug === "string" ? body.slug : functionId,
        name: String(body.name ?? "新职能"),
        summary: String(body.summary ?? ""),
        status: typeof body.status === "string" ? body.status : "draft",
        revision: 1,
        currentRevisionId: revId,
        body: bodyText,
        steps: [],
        cases: [],
        mountedBots: [],
        revisions: [firstRevision],
      });
      state.details[functionId] = detail;
      return envelopeOk(clone(detail), 201);
    }
    if (method === "POST" && path === "/functions/import") {
      const functionId = nextId(state, "fn_import");
      let name = "导入职能";
      const raw = String(body.raw ?? "");
      try {
        const parsedRaw = JSON.parse(raw) as Record<string, unknown>;
        if (typeof parsedRaw.name === "string") name = parsedRaw.name;
      } catch {
        const match = /^#\s+(.+)$/m.exec(raw);
        if (match) name = match[1]!.trim();
      }
      const draft = makeRevision({
        revisionId: `${functionId}-rev-1`,
        functionId,
        revision: 1,
        status: "draft",
        body: raw,
        steps: [makeStep({ stepId: `${functionId}-s1`, title: "导入后的第一步" })],
      });
      const detail: ApiFunctionDetail = makeDetail({
        functionId,
        slug: functionId,
        name,
        summary: "导入的职能",
        status: "review",
        revision: 1,
        // Real importFunctionPackage (new slug, publish=false) calls createFunction
        // with status "review": revision 1 is a draft and current_revision_id points at it.
        currentRevisionId: draft.revisionId,
        body: raw,
        steps: draft.steps ?? [],
        cases: [],
        mountedBots: [],
        revisions: [draft],
      });
      state.details[functionId] = detail;
      return envelopeOk(clone(detail), 201);
    }
    if (method === "POST" && path === "/functions/merge") {
      if (state.mergeFail) return envelopeFail(state.mergeFail.status, state.mergeFail.code, state.mergeFail.message);
      const targetId = String(body.targetFunctionId ?? "");
      const sourceIds = Array.isArray(body.sourceFunctionIds) ? body.sourceFunctionIds.map(String) : [];
      const target = state.details[targetId];
      if (!target) return envelopeFail(404, "FUNCTION_NOT_FOUND", "没有找到目标职能");
      if (sourceIds.length === 0 || sourceIds.includes(targetId)) {
        return envelopeFail(400, "MERGE_SELF_FORBIDDEN", "来源职能不能为空且不能包含目标职能自己");
      }
      const copies = sourceIds
        .map((id) => state.details[id])
        .filter((item): item is ApiFunctionDetail => Boolean(item));
      let mergedSteps: ApiFunctionStep[] = [];
      if (Array.isArray(body.steps)) {
        mergedSteps = (body.steps as Record<string, unknown>[]).map((step, index) =>
          stepDraft(step as Partial<ApiFunctionStep>, index),
        );
      } else {
        const seen = new Set<string>();
        for (const step of [...(target.steps ?? []), ...copies.flatMap((item) => item.steps ?? [])]) {
          const key = `${(step.title ?? "").toLowerCase()}|${(step.instruction ?? "").toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          mergedSteps.push({ ...step, stepId: undefined as unknown as string });
        }
      }
      const revs = target.revisions ?? [];
      const maxRev = revs.reduce((max, rev) => Math.max(max, rev.revision), 0);
      const mergedBody =
        typeof body.body === "string" && body.body.trim().length > 0
          ? body.body
          : target.body ?? "";
      const revision = makeRevision({
        revisionId: `rev-${targetId}-${maxRev + 1}`,
        functionId: targetId,
        revision: maxRev + 1,
        status: body.targetStatus === "published" ? "published" : "proposed",
        body: mergedBody,
        steps: mergedSteps.map((step, index) => ({ ...step, stepId: `step_merge_${index + 1}`, ordinal: index + 1 })),
        whyChange: typeof body.whyChange === "string" ? body.whyChange : "合并职能",
        predictionJson: (body.predictionJson as Record<string, unknown>) ?? { expectedImpact: "合并收敛" },
        contextJson: {
          covers: Array.isArray(body.covers) ? body.covers.map(String) : target.covers,
          doesNotCover: Array.isArray(body.doesNotCover) ? body.doesNotCover.map(String) : target.doesNotCover,
          proposalKind: "merge",
          // Matches the real store.mergeFunctions contextJson: source ids are
          // written as `mergedFrom` (submit separately requires mergeSourceIds
          // + mergeStrategy on the new draft).
          mergedFrom: sourceIds,
          mergedFromSlugs: copies.map((item) => item.slug ?? item.functionId),
          mergeStrategy: "deep_copy",
        },
        publishedAt: body.targetStatus === "published" ? "2026-12-29T12:00:00Z" : null,
      });
      target.revisions = [revision, ...revs];
      if (body.targetStatus === "published") {
        target.currentRevisionId = revision.revisionId;
        target.revision = revision.revision;
        target.status = "published";
      }
      for (const id of sourceIds) {
        const source = state.details[id];
        if (source) source.status = "deprecated";
      }
      return envelopeOk({
        target: clone(target),
        revision: clone(revision),
        deprecatedSourceIds: sourceIds,
        copiedStepCount: mergedSteps.length,
        copiedCaseCount: copies.reduce((sum, item) => sum + (item.cases?.length ?? 0), 0),
      });
    }
    if (seg[0] === "functions" && seg[1] && seg[2] === "revisions" && method === "POST") {
      const detail = state.details[seg[1]!];
      if (!detail) return envelopeFail(404, "FUNCTION_NOT_FOUND", "没有找到这个职能");
      if (typeof body.body !== "string" || !body.body.trim()) {
        return envelopeFail(400, "EMPTY_REVISION_BODY", "修订正文不能为空");
      }
      const revs = detail.revisions ?? [];
      const next = Math.max(detail.revision ?? 0, revs.reduce((max, rev) => Math.max(max, rev.revision), 0)) + 1;
      const revisionId = `rev-${detail.functionId}-${next}`;
      const stepsIn = Array.isArray(body.steps) ? (body.steps as Record<string, unknown>[]) : [];
      const steps = stepsIn.map((step, index) => ({
        ...stepDraft(step as Partial<ApiFunctionStep>, index),
        stepId: `step_${revisionId}_${index + 1}`,
        revisionId,
      }));
      const revision = makeRevision({
        revisionId,
        functionId: detail.functionId,
        revision: next,
        status: "draft",
        body: body.body,
        steps,
        whyChange: typeof body.whyChange === "string" ? body.whyChange : "",
        predictionJson: (body.predictionJson as Record<string, unknown>) ?? {},
        contextJson: {
          covers: Array.isArray(body.covers) ? body.covers : [],
          doesNotCover: Array.isArray(body.doesNotCover) ? body.doesNotCover : [],
          ...(typeof body.proposalKind === "string" ? { proposalKind: body.proposalKind } : {}),
          ...(Array.isArray(body.mergeSourceIds) ? { mergeSourceIds: body.mergeSourceIds.map(String) } : {}),
          ...(typeof body.mergeStrategy === "string" ? { mergeStrategy: body.mergeStrategy } : {}),
        },
      });
      detail.revisions = [revision, ...revs];
      return envelopeOk(clone(revision), 201);
    }
    if (seg[0] === "functions" && seg[1] === "revisions" && seg[2] && method === "PATCH") {
      const found = findDetailByRevision(state, seg[2]!);
      if (!found) return envelopeFail(404, "REVISION_NOT_FOUND", "没有找到这个修订");
      if (state.updateFail) return envelopeFail(state.updateFail.status, state.updateFail.code, state.updateFail.message);
      const { detail, revision } = found;
      if (revision.status !== "draft" && revision.status !== "proposed") {
        return envelopeFail(409, "PUBLISHED_REVISION_IMMUTABLE", "已发布修订不可修改");
      }
      const next: Record<string, unknown> = { ...revision };
      if (typeof body.body === "string") next.body = body.body;
      if (typeof body.whyChange === "string") next.whyChange = body.whyChange;
      if (body.predictionJson && typeof body.predictionJson === "object" && !Array.isArray(body.predictionJson)) {
        next.predictionJson = body.predictionJson;
      }
      if (Array.isArray(body.steps)) {
        const stepsIn = body.steps as Record<string, unknown>[];
        next.steps = stepsIn.map((step, index) => ({
          ...stepDraft(step as Partial<ApiFunctionStep>, index),
          stepId: `step_${revision.revisionId}_patched_${state.idCounter + index + 1}`,
          revisionId: revision.revisionId,
        }));
        state.idCounter += stepsIn.length + 1;
      }
      const ctx = { ...(revision.contextJson ?? {}) };
      if (Array.isArray(body.covers)) ctx.covers = body.covers;
      if (Array.isArray(body.doesNotCover)) ctx.doesNotCover = body.doesNotCover;
      next.contextJson = ctx;
      const updated = next as unknown as ApiFunctionRevision;
      detail.revisions = (detail.revisions ?? []).map((rev) => (rev.revisionId === revision.revisionId ? updated : rev));
      return envelopeOk(clone(updated));
    }
    if (seg[0] === "functions" && seg[1] === "revisions" && seg[2] && seg[3] === "submit" && method === "POST") {
      const found = findDetailByRevision(state, seg[2]!);
      if (!found) return envelopeFail(404, "REVISION_NOT_FOUND", "没有找到这个修订");
      if (state.submitFail) return envelopeFail(state.submitFail.status, state.submitFail.code, state.submitFail.message);
      // Mirror submitFunctionRevisionProposal: a merge proposal must declare
      // deep_copy + a non-empty mergeSourceIds in contextJson.
      const submitCtx = found.revision.contextJson ?? {};
      if (submitCtx.proposalKind === "merge") {
        const strategy = typeof submitCtx.mergeStrategy === "string" ? submitCtx.mergeStrategy.trim() : "";
        const sources = Array.isArray(submitCtx.mergeSourceIds) ? submitCtx.mergeSourceIds.filter(Boolean) : [];
        if (strategy !== "deep_copy" || sources.length === 0) {
          return envelopeFail(
            400,
            "MERGE_STRATEGY_REQUIRED",
            "合并提案必须显式声明 mergeStrategy='deep_copy' 及非空 mergeSourceIds；来源职能须从既有职能中选择（不允许自合并），且案例与步骤一律完整复制而非共享引用",
          );
        }
      }
      const updated = { ...found.revision, status: "proposed" };
      found.detail.revisions = (found.detail.revisions ?? []).map((rev) =>
        rev.revisionId === updated.revisionId ? updated : rev,
      );
      return envelopeOk(clone(updated));
    }
    if (seg[0] === "functions" && seg[1] === "revisions" && seg[2] && seg[3] === "publish" && method === "POST") {
      if (state.publishFail) return envelopeFail(state.publishFail.status, state.publishFail.code, state.publishFail.message);
      const found = findDetailByRevision(state, seg[2]!);
      if (!found) return envelopeFail(404, "REVISION_NOT_FOUND", "没有找到这个修订");
      const { detail, revision } = found;
      if (!["draft", "proposed", "admitted", "published"].includes(revision.status)) {
        return envelopeFail(400, "REVISION_NOT_PUBLISHABLE", "当前修订状态不可发布");
      }
      const nextRevisions = (detail.revisions ?? []).map((rev) => {
        if (rev.revisionId === revision.revisionId) {
          return {
            ...rev,
            status: "published",
            publishedAt: "2026-12-29T12:00:00Z",
            decidedBy: "owner:local",
            decidedAt: "2026-12-29T12:00:00Z",
          };
        }
        if (rev.revisionId === detail.currentRevisionId && rev.status === "published") return { ...rev, status: "superseded" };
        return rev;
      });
      const publishedRev = nextRevisions.find((rev) => rev.revisionId === revision.revisionId)!;
      detail.revisions = nextRevisions;
      detail.currentRevisionId = publishedRev.revisionId;
      detail.revision = publishedRev.revision;
      detail.status = body.publishIntent === "deprecate" ? "deprecated" : "published";
      detail.body = publishedRev.body;
      detail.steps = publishedRev.steps ?? [];
      const ctx = publishedRev.contextJson ?? {};
      detail.covers = Array.isArray(ctx.covers) ? (ctx.covers as string[]) : detail.covers;
      detail.doesNotCover = Array.isArray(ctx.doesNotCover) ? (ctx.doesNotCover as string[]) : detail.doesNotCover;
      return envelopeOk({ detail: clone(detail), revision: clone(publishedRev) });
    }
    if (seg[0] === "functions" && seg[1] && seg[2] === "rollback" && method === "POST") {
      const detail = state.details[seg[1]!];
      if (!detail) return envelopeFail(404, "FUNCTION_NOT_FOUND", "没有找到这个职能");
      const target = (detail.revisions ?? []).find((rev) => rev.revisionId === body.targetRevisionId);
      if (!target || target.status !== "superseded" || !target.publishedAt) {
        return envelopeFail(400, "ROLLBACK_TARGET_INVALID", "只能回滚到曾经发布且已归档的历史修订");
      }
      if (!body.expectedCurrentRevisionId || body.expectedCurrentRevisionId !== detail.currentRevisionId) {
        return envelopeFail(400, "ROLLBACK_CURRENT_MISMATCH", "线上版本已变化，请刷新后再回滚");
      }
      if (typeof body.reason !== "string" || !body.reason.trim()) {
        return envelopeFail(400, "ROLLBACK_REASON_REQUIRED", "请填写回滚理由");
      }
      const fromRevisionId = detail.currentRevisionId ?? "";
      detail.revisions = (detail.revisions ?? []).map((rev) => {
        if (rev.revisionId === fromRevisionId) return { ...rev, status: "rolled_back" };
        if (rev.revisionId === target.revisionId) return { ...rev, status: "published" };
        return rev;
      });
      detail.currentRevisionId = target.revisionId;
      detail.revision = target.revision;
      detail.status = "published";
      detail.body = target.body;
      detail.steps = target.steps ?? [];
      return envelopeOk({ detail: clone(detail), fromRevisionId, toRevisionId: target.revisionId });
    }
    if (seg[0] === "functions" && seg[1] && seg[2] === "outcome" && method === "POST") {
      const detail = state.details[seg[1]!];
      if (!detail) return envelopeFail(404, "FUNCTION_NOT_FOUND", "没有找到这个职能");
      const revisionId = typeof body.revisionId === "string" ? body.revisionId : detail.currentRevisionId;
      const rev = (detail.revisions ?? []).find((item) => item.revisionId === revisionId);
      if (!rev) return envelopeFail(400, "REVISION_NOT_FOUND", "没有找到被试用的修订");
      const observed = rev.observedJson ?? {};
      const samples = (typeof observed.samples === "number" ? observed.samples : 0) + 1;
      const successCount = (typeof observed.successCount === "number" ? observed.successCount : 0) + (body.success === true ? 1 : 0);
      const updatedObserved = {
        ...observed,
        samples,
        successCount,
        failureCount: samples - successCount,
        lastObservedAt: "2026-12-29T12:30:00Z",
      };
      const updatedUtility = {
        ...(rev.utilityJson ?? {}),
        samples,
        successRate: samples > 0 ? successCount / samples : 0,
        score: samples >= 3 ? successCount / samples : null,
        computedAt: "2026-12-29T12:30:00Z",
      };
      detail.revisions = (detail.revisions ?? []).map((item) =>
        item.revisionId === rev.revisionId ? { ...item, observedJson: updatedObserved, utilityJson: updatedUtility } : item,
      );
      return envelopeOk({ detail: clone(detail), revisionId: rev.revisionId, observed: updatedObserved, utility: updatedUtility });
    }
    if (seg[0] === "functions" && seg[1] && seg[2] === "cases" && method === "POST") {
      const detail = state.details[seg[1]!];
      if (!detail) return envelopeFail(404, "FUNCTION_NOT_FOUND", "没有找到这个职能");
      if (typeof body.title !== "string" || !body.title.trim()) {
        return envelopeFail(400, "CASE_TITLE_REQUIRED", "请填写测试题标题");
      }
      const created: ApiFunctionCase = {
        caseId: nextId(state, "case_new"),
        functionId: detail.functionId,
        kind: body.kind === "negative" ? "negative" : "golden",
        sourceKind: "manual",
        title: body.title.trim(),
        input: {},
        expectedBehavior: typeof body.expectedBehavior === "string" ? body.expectedBehavior : "",
        avoidBehavior: typeof body.avoidBehavior === "string" ? body.avoidBehavior : "",
        status: "active",
        createdAt: "2026-12-29T12:40:00Z",
      };
      detail.cases = [...(detail.cases ?? []), created];
      return envelopeOk(clone(created), 201);
    }
    if (seg[0] === "functions" && seg[1] && seg[2] === "draft-ai" && method === "POST") {
      const detail = state.details[seg[1]!];
      if (!detail) return envelopeFail(404, "FUNCTION_NOT_FOUND", "没有找到这个职能");
      const isMerge = body.proposalKind === "merge";
      const mergeSourceIds = Array.isArray(body.mergeSourceIds) ? body.mergeSourceIds.map(String).filter(Boolean) : [];
      if (isMerge && mergeSourceIds.length === 0) {
        // Real worker creates a merge draft without mergeSourceIds, then submit
        // fails MERGE_STRATEGY_REQUIRED and the task is parked.
        const failedTask: ApiAiTask = {
          taskId: nextId(state, "task"),
          kind: "function_draft",
          scope: `function:${detail.functionId}`,
          status: "parked",
          payload: body,
          result: null,
          parkReason: "function_draft_submit_failed",
          createdAt: "2026-12-29T12:50:00Z",
          updatedAt: "2026-12-29T12:51:00Z",
        };
        state.tasks.push(failedTask);
        return envelopeOk(clone(failedTask), 202);
      }
      const task: ApiAiTask = {
        taskId: nextId(state, "task"),
        kind: "function_draft",
        scope: `function:${detail.functionId}`,
        status: state.aiTaskStatus,
        payload: body,
        result: { functionId: detail.functionId },
        parkReason: state.aiTaskStatus === "parked" ? state.aiParkReason : null,
        createdAt: "2026-12-29T12:50:00Z",
        updatedAt: "2026-12-29T12:51:00Z",
      };
      if (state.aiTaskStatus === "done") applyAiTaskDone(state, task);
      state.tasks.push(task);
      return envelopeOk(clone(task), 202);
    }
    if (seg[0] === "functions" && seg[1] && seg.length === 2 && method === "GET") {
      const detail = state.details[seg[1]!];
      if (!detail) return envelopeFail(404, "FUNCTION_NOT_FOUND", "没有找到这个职能");
      return envelopeOk(clone(detail));
    }

    // ---------------- policies / memory / receipts / tasks ----------------
    if (method === "GET" && path === "/policies") return envelopeOk(clone(state.policies));
    if (method === "GET" && path === "/evolution/tasks") {
      for (const task of state.tasks) applyAiTaskDone(state, task);
      return envelopeOk(clone(state.tasks));
    }
    if (method === "GET" && path === "/projects") return envelopeOk(clone(state.projects));
    if (method === "GET" && seg[0] === "projects" && seg[2] === "roster" && seg[1]) {
      const roster = state.rosters[seg[1]];
      if (!roster) return envelopeFail(404, "PROJECT_NOT_FOUND", "没有找到这个现场");
      return envelopeOk(clone(roster));
    }
    if (seg[0] === "memories" && seg[2] === "visibility" && method === "PATCH") {
      const entryId = seg[1]!;
      const aiVisible = body.aiVisible === true;
      let found: Record<string, unknown> | null = null;
      for (const buckets of Object.values(state.buckets)) {
        const all = [
          ...(buckets.longTerm ?? []),
          ...(buckets.projects ?? []).flatMap((project) => [...(project.shared ?? []), ...(project.personal ?? [])]),
        ];
        for (const item of all) {
          if (item.entryId === entryId) found = { ...(item as Record<string, unknown>), aiVisible };
        }
        for (const bucket of [buckets]) {
          const mutate = (item: { entryId: string; aiVisible?: boolean }) => {
            if (item.entryId === entryId) item.aiVisible = aiVisible;
          };
          (bucket.longTerm ?? []).forEach(mutate);
          (bucket.projects ?? []).forEach((project) => {
            (project.shared ?? []).forEach(mutate);
            (project.personal ?? []).forEach(mutate);
          });
        }
      }
      if (!found) return envelopeFail(404, "MEMORY_NOT_FOUND", "没有找到这条记忆");
      return envelopeOk(found);
    }
    if (seg[0] === "w3" && seg[1] === "partner" && seg[2] === "bots" && seg[3]) {
      const botId = seg[3]!;
      if (seg[4] === "memory-buckets" && method === "GET") {
        return envelopeOk(clone(state.buckets[botId] ?? { botId, longTerm: [], longTermCount: 0, projects: [], totalCount: 0 }));
      }
      if (seg[4] === "injection-receipt" && method === "GET") {
        return envelopeOk(clone(state.receipts[botId] ?? { botId, ledger: { batches: [] } }));
      }
      if (seg[4] === "long-term" && seg.length === 5 && method === "POST") {
        const memoryId = nextId(state, "mem_lt");
        const record: LongTermRecord = {
          title: String(body.title ?? ""),
          body: String(body.body ?? ""),
          updatedAt: "2026-12-29T13:00:00Z",
        };
        state.longTerm[botId] = { ...(state.longTerm[botId] ?? {}), [memoryId]: record };
        const bucket = state.buckets[botId] ?? { botId, longTerm: [], projects: [], totalCount: 0 };
        bucket.longTerm = [
          ...(bucket.longTerm ?? []),
          {
            entryId: memoryId,
            title: record.title,
            excerpt: record.body.slice(0, 40),
            kind: "fact",
            kindLabel: "事实",
            updatedAt: record.updatedAt,
            pinned: false,
            aiVisible: true,
            sourceCount: 0,
          },
        ];
        bucket.longTermCount = bucket.longTerm.length;
        bucket.totalCount = (bucket.totalCount ?? 0) + 1;
        state.buckets[botId] = bucket;
        return envelopeOk(clone(bucket.longTerm[bucket.longTerm.length - 1]));
      }
      if (seg[4] === "long-term" && seg.length === 6) {
        const memoryId = seg[5]!;
        if (method === "GET") {
          const record = state.longTerm[botId]?.[memoryId];
          if (!record) return envelopeFail(409, "MEMORY_NOT_CURRENT", "这条记忆已被新版本替代，请刷新");
          return envelopeOk(clone(record));
        }
        if (method === "POST") {
          const existing = state.longTerm[botId]?.[memoryId];
          if (!existing) return envelopeFail(409, "MEMORY_NOT_CURRENT", "这条记忆已被新版本替代，请刷新");
          if (typeof body.updatedAt !== "string" || body.updatedAt !== existing.updatedAt) {
            return envelopeFail(409, "STALE_MEMORY", "这条记忆已被更新，请刷新后再保存");
          }
          const newId = nextId(state, "mem_lt");
          const record: LongTermRecord = {
            title: String(body.title ?? ""),
            body: String(body.body ?? ""),
            updatedAt: "2026-12-29T13:10:00Z",
          };
          state.longTerm[botId] = { ...(state.longTerm[botId] ?? {}), [newId]: record };
          const bucket = state.buckets[botId];
          if (bucket) {
            bucket.longTerm = (bucket.longTerm ?? []).map((item) =>
              item.entryId === memoryId
                ? { ...item, entryId: newId, title: record.title, excerpt: record.body.slice(0, 40), updatedAt: record.updatedAt }
                : item,
            );
          }
          const savedItem =
            state.buckets[botId]?.longTerm?.find((item) => item.entryId === newId) ?? {
              entryId: newId,
              title: record.title,
              excerpt: record.body.slice(0, 40),
              updatedAt: record.updatedAt,
            };
          return envelopeOk(clone(savedItem));
        }
      }
    }
    return envelopeFail(404, "MOCK_ROUTE_NOT_FOUND", `mock 未实现 ${method} ${path}`);
  });
  return {
    state,
    fetchMock,
    install: () => {
      vi.stubGlobal("fetch", fetchMock);
    },
  };
}

export function callsOf(state: MockState, method: string, pathPrefix: string, exact = false): MockCall[] {
  return state.calls.filter(
    (call) => call.method === method && (exact ? call.path === pathPrefix : call.path.startsWith(pathPrefix)),
  );
}

/** Attach a clean draft revision v4 to the designer function fixture. */
export function attachDraftToDesign(state: MockState, title = "草稿改写的主光源步骤"): void {
  const detail = state.details["fn-design"]!;
  const draft = makeRevision({
    revisionId: "rev-design-4",
    functionId: "fn-design",
    revision: 4,
    status: "draft",
    body: "草稿正文：保留海雾底色，暖色只留给灯塔。",
    steps: [
      makeStep({
        stepId: "step_draft_1",
        ordinal: 1,
        title,
        instruction: "草稿指令：先确认主光源方向，再落色温。",
        acceptance: "新步骤标准：暖色面积 ≤ 12%",
        evidenceRequired: true,
      }),
      makeStep({
        stepId: "step_draft_2",
        ordinal: 2,
        title: "铺陈海雾底色与远景（草稿）",
        instruction: "草稿指令：先铺冷调海雾底色。",
        acceptance: "新远景标准：交界无脏灰",
        evidenceRequired: false,
      }),
    ],
    whyChange: "草稿理由：收紧暖色面积",
    predictionJson: { summary: "草稿预期：暖色面积稳定在 12% 以内", criteriaSummary: "草稿总体标准：暖色面积 ≤ 12%" },
    contextJson: { covers: ["封面与封底"], doesNotCover: ["跳过签字直接发布"] },
  });
  detail.revisions = [draft, ...(detail.revisions ?? [])];
}

/**
 * Build a realistic backend state from the historical Sample-3 fixtures so the
 * restored 44-test regression file exercises the live components end-to-end.
 * The INITIAL_* arrays are used only as INPUT DATA for the fetch mock here.
 */
export function createSample3State(): MockState {
  const base = createBaseState();
  const toApiSteps = (steps: readonly FunctionStep[], revId: string): ApiFunctionStep[] =>
    steps.map((step, index) => ({
      stepId: `${revId}-s${index + 1}`,
      ordinal: index + 1,
      title: step.name,
      instruction: step.prompt,
      acceptance: step.criteria,
      evidenceRequired: step.evidenceRequired,
    }));
  const predictionOf = (draft: FunctionDraftState): Record<string, unknown> => ({
    summary: draft.prediction.trim() ? draft.prediction : "见各步骤完成标准",
    criteriaSummary: draft.criteria,
  });
  const makeRev = (
    fnId: string,
    revNo: number,
    status: string,
    draft: FunctionDraftState,
    extra: Partial<ApiFunctionRevision> = {},
  ): ApiFunctionRevision => {
    const revisionId = `${fnId}-r${revNo}`;
    return makeRevision({
      revisionId,
      functionId: fnId,
      revision: revNo,
      status,
      body: draft.body,
      steps: toApiSteps(draft.steps, revisionId),
      whyChange: draft.whyChange,
      predictionJson: predictionOf(draft),
      contextJson: { covers: draft.covers, doesNotCover: draft.doesNotCover },
      publishedAt: status === "published" || status === "superseded" ? "2026-12-20T10:00:00Z" : null,
      ...extra,
    });
  };
  const details: Record<string, ApiFunctionDetail> = {};
  const fnBriefsByPartner = new Map<string, ApiFunctionDetail[]>();
  for (const fn of INITIAL_FUNCTIONS) {
    const draftState = draftFromFunction(fn);
    const revisions: ApiFunctionRevision[] = [];
    if (fn.publishedVersion > 0 && fn.publishedSnapshot) {
      const snapDraft: FunctionDraftState = {
        steps: fn.publishedSnapshot.steps,
        criteria: fn.publishedSnapshot.criteria,
        body: fn.publishedSnapshot.body,
        covers: fn.publishedSnapshot.covers,
        doesNotCover: fn.publishedSnapshot.doesNotCover,
        whyChange: fn.publishedSnapshot.whyChange,
        prediction: fn.publishedSnapshot.prediction,
        tests: fn.publishedSnapshot.tests,
      };
      const isDesigner = fn.partnerId === "designer";
      revisions.push(
        makeRev(fn.id, fn.publishedVersion, "published", snapDraft, {
          utilityJson: isDesigner ? { samples: 5, successRate: 0.8, score: 0.82 } : {},
          observedJson: isDesigner ? { samples: 5, successCount: 4, failureCount: 1 } : {},
          decidedBy: "owner:local",
        }),
      );
      if (fn.publishedVersion >= 2) {
        revisions.push(
          makeRev(fn.id, fn.publishedVersion - 1, "superseded", snapDraft, {
            publishedAt: "2026-12-10T10:00:00Z",
            decidedBy: "owner:local",
          }),
        );
      }
      if (fn.draftVersion > fn.publishedVersion) {
        revisions.unshift(
          makeRev(fn.id, fn.draftVersion, "draft", draftState, {
            utilityJson: isDesigner ? { samples: 5, successRate: 0.6, score: 0.62 } : {},
            observedJson: isDesigner ? { samples: 5, successCount: 3, failureCount: 2 } : {},
            memEntryId: fn.id === "fn-experience-design" ? "mem_source_1" : null,
          }),
        );
      }
    } else if (fn.status === "review") {
      revisions.push(makeRev(fn.id, fn.draftVersion, "proposed", draftState));
    } else {
      revisions.push(makeRev(fn.id, fn.draftVersion, "draft", draftState));
    }
    const live = revisions.find((rev) => rev.status === "published");
    const current = live ?? revisions[0]!;
    const cases: ApiFunctionCase[] = fn.tests.map((test) => ({
      caseId: test.id,
      functionId: fn.id,
      kind: test.kind,
      sourceKind: "manual",
      title: test.name,
      input: { text: test.input },
      expectedBehavior: test.output,
      avoidBehavior: "",
      status: "active",
      createdAt: "2026-12-20T10:00:00Z",
    }));
    const detail = makeDetail({
      functionId: fn.id,
      slug: fn.id.replace(/^fn-/, ""),
      name: fn.name,
      summary: fn.name,
      status: fn.status,
      revision: current.revision,
      currentRevisionId: current.revisionId,
      body: current.body ?? "",
      steps: current.steps ?? [],
      covers: Array.isArray(current.contextJson?.covers) ? (current.contextJson!.covers as string[]) : [],
      doesNotCover: Array.isArray(current.contextJson?.doesNotCover)
        ? (current.contextJson!.doesNotCover as string[])
        : [],
      cases,
      mountedBots: [{ botId: `bot_${fn.partnerId}`, name: "", isFlagship: false }],
      revisions,
    });
    details[fn.id] = detail;
    const list = fnBriefsByPartner.get(fn.partnerId) ?? [];
    list.push(detail);
    fnBriefsByPartner.set(fn.partnerId, list);
  }
  // Flagship partner's published function (counts toward 10 functions / 7 published).
  const flagshipDraft: FunctionDraftState = {
    steps: [
      {
        id: "super-s1",
        name: "拆解总目标",
        type: "理解与提取",
        prompt: "读懂委托目标并拆给合适的伙伴",
        references: [],
        criteria: "目标、边界与验收口径写清",
        evidenceRequired: true,
      },
    ],
    criteria: "每个伙伴都拿到清楚的任务与验收口径",
    body: "# 总控统筹与交付\n\n负责统筹全部现场与伙伴。",
    covers: ["总控统筹"],
    doesNotCover: ["跳过签字直接发布"],
    whyChange: "首版总控职能",
    prediction: "交付有序推进",
    tests: [],
  };
  const flagshipDetail = makeDetail({
    functionId: "fn-super-agent-pm",
    slug: "super-agent-pm",
    name: "总控统筹与交付",
    summary: "总控统筹与交付",
    status: "published",
    revision: 1,
    currentRevisionId: "fn-super-agent-pm-r1",
    body: flagshipDraft.body,
    steps: toApiSteps(flagshipDraft.steps, "fn-super-agent-pm-r1"),
    covers: flagshipDraft.covers,
    doesNotCover: flagshipDraft.doesNotCover,
    cases: [],
    mountedBots: [{ botId: "bot_flagship", name: "超级肥鱼", isFlagship: true }],
    revisions: [
      makeRev("fn-super-agent-pm", 1, "published", flagshipDraft, {
        decidedBy: "owner:local",
      }),
    ],
  });
  details[flagshipDetail.functionId] = flagshipDetail;

  const bots: ApiBot[] = [];
  for (const partner of INITIAL_PARTNERS) {
    const botId = `bot_${partner.id}`;
    const mounted = (fnBriefsByPartner.get(partner.id) ?? []).map((detail) => ({
      functionId: detail.functionId,
      slug: detail.slug,
      name: detail.name,
      summary: detail.summary,
      status: detail.status,
      revision: detail.revision,
      stepCount: detail.steps?.length ?? 0,
      caseCount: detail.cases?.length ?? 0,
    }));
    const bot = makeBot({
      botId,
      name: partner.name,
      roleKey: partner.id,
      bio: partner.intro,
      whenText: partner.tagline,
      expectedText: partner.principles[0] ?? "",
      avoidText: partner.principles[partner.principles.length - 1] ?? "",
      promptText: partner.principles.join("\n"),
    });
    // replace mountedFunctions with real briefs
    (bot as unknown as { mountedFunctions: unknown[] }).mountedFunctions = mounted;
    bots.push(bot);
  }
  const flagshipBot = makeBot({
    botId: "bot_flagship",
    name: "超级肥鱼",
    roleKey: null,
    isFlagship: true,
    whenText: "统筹全部现场与伙伴",
    functions: [flagshipDetail],
  });
  bots.unshift(flagshipBot);

  // Policies for engineer: 5 rows to preserve the old detail perm assertion.
  const policies: MockState["policies"] = [
    { policyId: "eng_1", subjectKind: "bot", subjectId: "bot_engineer", capability: "library.read", scopeKind: "project", scopeId: "proj_1", effect: "allow" },
    { policyId: "eng_2", subjectKind: "bot", subjectId: "bot_engineer", capability: "code.edit", scopeKind: "project", scopeId: "proj_1", effect: "allow" },
    { policyId: "eng_3", subjectKind: "bot", subjectId: "bot_engineer", capability: "shell.run", scopeKind: "host", scopeId: "local", effect: "deny" },
    { policyId: "eng_4", subjectKind: "bot", subjectId: "bot_engineer", capability: "message.send", scopeKind: "channel", scopeId: "feishu", effect: "deny" },
    { policyId: "eng_5", subjectKind: "bot", subjectId: "bot_engineer", capability: "memory.write", scopeKind: "memory_scope", scopeId: "bot", effect: "allow" },
  ];

  // Memory buckets / long-term for designer & engineer from the old sample records.
  const designerPartner = INITIAL_PARTNERS.find((p) => p.id === "designer")!;
  const engineerPartner = INITIAL_PARTNERS.find((p) => p.id === "engineer")!;
  const buckets: MockState["buckets"] = {
    ...base.buckets,
    bot_designer: {
      botId: "bot_designer",
      longTerm: [
        {
          entryId: "mem_lt_designer",
          title: "长期设定",
          excerpt: designerPartner.principles[0] ?? "",
          kind: "fact",
          kindLabel: "事实",
          updatedAt: "2026-12-20T09:00:00Z",
          pinned: false,
          aiVisible: true,
          sourceCount: 0,
        },
      ],
      longTermCount: 1,
      projects: [
        {
          projectId: "proj_1",
          projectName: "海光诗集",
          shared: [
            {
              entryId: "designer-preference-0",
              title: "偏好：晨光冷调",
              excerpt: "偏好晨光与海雾的冷调底色，暖光只留给灯塔与窗。",
              kind: "preference",
              kindLabel: "偏好",
              updatedAt: "2026-12-21T09:00:00Z",
              pinned: false,
              aiVisible: true,
              sourceCount: 0,
            },
          ],
          personal: [],
        },
      ],
      totalCount: 2,
      generatedAt: "2026-12-29T10:00:00Z",
    },
    bot_engineer: {
      botId: "bot_engineer",
      longTerm: [
        {
          entryId: "mem_lt_engineer",
          title: "长期设定",
          excerpt: engineerPartner.principles[0] ?? "",
          kind: "fact",
          kindLabel: "事实",
          updatedAt: "2026-12-20T09:00:00Z",
          pinned: false,
          aiVisible: true,
          sourceCount: 0,
        },
      ],
      longTermCount: 1,
      projects: [],
      totalCount: 1,
      generatedAt: "2026-12-29T10:00:00Z",
    },
  };
  const longTerm: MockState["longTerm"] = {
    ...base.longTerm,
    bot_designer: {
      mem_lt_designer: {
        title: "长期设定",
        body: designerPartner.principles.join("\n"),
        updatedAt: "2026-12-20T09:00:00Z",
      },
    },
    bot_engineer: {
      mem_lt_engineer: {
        title: "长期设定",
        body: engineerPartner.principles.join("\n"),
        updatedAt: "2026-12-20T09:00:00Z",
      },
    },
  };
  // longTerm store must use plain mutable records; cast the readonly iles.
  return {
    ...base,
    bots,
    details,
    policies,
    buckets,
    longTerm: longTerm as unknown as MockState["longTerm"],
  };
}
