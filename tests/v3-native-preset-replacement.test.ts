/**
 * Native 10-partner / 10-function full replacement (`SuperfishEngine.replaceNativePreset`) —
 * owner-confirmed, single-transaction, idempotent, human-gated.
 *
 * Covers:
 *  1. Legacy-like DB (old flagship persona + 8 old nickname role bots + duplicate roleKey + 4
 *     custom partners + old 6 target slugs + 3 legacy fn-* seeds + business functions + streams
 *     led by retiring bots + memberships + sessions + steering messages + memories) is fully
 *     replaced: exactly 10 active partners / 10 active 1:1 mounts, reused bot_ids, retired custom
 *     partners (0 mounts, 0 active memberships, streams handed over), target functions new
 *     body/steps/metadata, 7 published + 3 unpublished, legacy seeds deprecated, business
 *     functions preserved untouched with 0 active mounts, historical sessions/messages/memories
 *     zero-loss, skills provider sees only each partner's own published function.
 *  2. Idempotency of a second `confirmed: true` call.
 *  3. Human gate: `confirmed !== true` → NATIVE_PRESET_RESET_CONFIRM_REQUIRED, zero writes.
 *  4. Exemption isolation: public engine options and real HTTP bodies cannot enable the internal
 *     replacement publish/mount exemption (`PREDICTION_REQUIRED` / `ADMISSION_GATE_FAILED` /
 *     `FUNCTION_NOT_PUBLISHED` still hold).
 *  5. `avoid_frozen` respected + reported.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import type { PanelRequestHandler } from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import {
  buildBotSkillAllowance,
  type BotSkillAllowance,
} from "../src/app/bot-skill-filter.ts";
import {
  installSuperfishSkillsProvider,
  SUPERFISH_SKILL_PROVIDER_NAME,
  type DshSkillCandidate,
  type DshSkillDefinition,
  type DshSkillProviderControl,
} from "../src/host/skills-provider.ts";
import {
  FACTORY_ROLE_BOTS,
  FACTORY_ROLE_FUNCTIONS,
} from "../src/domain/factory-preset.ts";
import {
  FLAGSHIP_BOT_AVOID,
  FLAGSHIP_BOT_EXPECTED,
  FLAGSHIP_BOT_PROMPT,
  FLAGSHIP_BOT_WHEN,
  FLAGSHIP_PM_FUNCTION_PACKAGE,
} from "../src/domain/flagship-preset.ts";
import { parseFunctionPackage } from "../src/domain/bots-functions.ts";
import { normalizePersonaExcerpt } from "../src/domain/vault-push.ts";
import { FunctionNotPublishedError } from "../src/storage/m2-bots-functions-store.ts";
import {
  ENGINE_FOR_TOOLS_METHODS,
  createToolsEngineProxy,
  type NativePresetReplacementResult,
} from "../src/domain/engine.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const run = cleanup.pop()!;
    try {
      await run();
    } catch {
      /* best effort */
    }
  }
});

interface DbLike {
  prepare(sql: string): {
    all(...args: unknown[]): Array<Record<string, unknown>>;
    get(...args: unknown[]): Record<string, unknown> | undefined;
    run(...args: unknown[]): { changes?: number | bigint };
  };
  exec(sql: string): void;
}

interface CapturedProvider {
  readonly name: string;
  list(options?: unknown): Promise<readonly DshSkillCandidate[]>;
  get(candidate: DshSkillCandidate, options?: unknown): Promise<DshSkillDefinition | undefined>;
}

interface Rig {
  readonly dir: string;
  readonly handle: SuperfishRuntimeHandle;
  readonly engine: SuperfishRuntimeHandle["engine"];
  readonly controlDb: DbLike;
  readonly memoryDb: DbLike;
  readonly storage: any;
  readonly provider: CapturedProvider;
}

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };

function newRig(options?: { readonly factoryPresetOnBoot?: boolean }): Rig {
  const dir = mkdtempSync(join(tmpdir(), "sf-native-preset-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let captured: CapturedProvider | null = null;
  const ac = new AbortController();
  const hostCtx = {
    webServer: { register: () => () => {} },
    skills: {
      registerProvider(create: (control: DshSkillProviderControl) => CapturedProvider) {
        captured = create({ signal: ac.signal, invalidate() {} });
        return () => {
          ac.abort();
        };
      },
    },
  };
  const handle = applyForTest(hostCtx as never, {
    dataDir: dir,
    aiWorkerEnabled: false,
    mainBrainGuidance: false,
    ...(options?.factoryPresetOnBoot === true ? { factoryPresetOnBoot: true } : {}),
  });
  cleanup.push(() => handle.dispose());
  const storage = (handle.engine as unknown as { storage: any }).storage;
  if (!captured) throw new Error("ctx.skills provider was not captured");
  return {
    dir,
    handle,
    engine: handle.engine,
    storage,
    controlDb: storage.controlDb as DbLike,
    memoryDb: storage.memoryDb as DbLike,
    get provider() {
      return captured as CapturedProvider;
    },
  };
}

function okData<T>(res: { ok: boolean; data?: T; code?: string; message?: string }, label: string): T {
  if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
  return res.data as T;
}

function namesOf(c: ReadonlyArray<{ name: string }>): string[] {
  return c.map((x) => x.name).sort();
}

function scopeOf(sessionId: string): { scope: { id: string } } {
  return { scope: { id: sessionId } };
}

function n(value: unknown): number {
  return Number(value ?? 0);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const OLD_NICKNAMES = ["许清楚", "高见远", "寇豆码", "严过关", "甄明察", "杜渐微", "车稳达", "温故知"];
const CUSTOM_NAMES = ["老张", "小周", "阿元", "小李"];
const TARGET_SLUGS = ["super-agent-pm", ...FACTORY_ROLE_FUNCTIONS.map((f) => f.slug)];
const PUBLISHED_ROLE_SLUGS = FACTORY_ROLE_FUNCTIONS.filter((f) => f.status === "published").map((f) => f.slug);
const UNPUBLISHED_STATUS = Object.fromEntries(
  FACTORY_ROLE_FUNCTIONS.filter((f) => f.status !== "published").map((f) => [f.slug, f.status]),
) as Record<string, "review" | "draft">;

const oldStep = (i: number) => ({
  ordinal: i,
  title: `旧步骤${i}`,
  instruction: `旧步骤${i}的旧说明文字，用于构造历史数据。`,
  acceptance: `旧验收标准${i}`,
});

/** Mirror the production shape: old flagship persona, 8 old-nickname role bots (no designer),
 *  a duplicate roleKey bot, 4 custom partners, old target functions (some with 0 steps),
 *  legacy fn-* seeds, business functions, mounts, streams/memberships, sessions, messages, memories. */
function seedLegacyLike(rig: Rig) {
  const e = rig.engine;
  const storage = rig.storage;
  const scope = { scopeKind: "org" as const, scopeId: "org:dafish-team" };
  const mkBot = (input: Record<string, unknown>) =>
    okData(
      e.createBot(
        {
          promptContent: "旧人设：你是旧版伙伴，按旧流程工作。",
          whenText: "旧适用场景",
          expectedText: "旧预期产出",
          avoidText: "旧红线",
          owner: "owner",
          ...scope,
          ...input,
        } as never,
        "owner",
      ),
      `createBot ${String(input.name)}`,
    );
  const mkFn = (input: Record<string, unknown>) =>
    okData(
      e.createFunction(
        {
          level: "L2",
          summary: `${String(input.name)} 旧版摘要。`,
          body: `# ${String(input.name)}\n\n旧版正文：围绕 ${String(input.slug)} 完成任务并交付。`,
          ...input,
        } as never,
        "owner",
      ),
      `createFunction ${String(input.slug)}`,
    );

  // 1. flagship (old persona) — reused in place by replacement
  const flagship = mkBot({
    name: "超级肥鱼",
    promptContent: "你是旧版超级肥鱼，旧统筹人设。",
    whenText: "旧旗舰场景",
    expectedText: "旧旗舰产出",
    avoidText: "旧旗舰红线",
  });
  okData(e.setFlagshipBot(flagship.botId, "owner"), "setFlagshipBot");

  // 2. eight old role bots (no designer) + one duplicate roleKey (created later)
  const roleSpecs = [
    { roleKey: "product-manager", oldName: "产品经理 许清楚" },
    { roleKey: "architect", oldName: "架构师 高见远" },
    { roleKey: "engineer", oldName: "工程师 寇豆码" },
    { roleKey: "qa", oldName: "QA 工程师 严过关" },
    { roleKey: "reviewer", oldName: "评审官 甄明察" },
    { roleKey: "security", oldName: "安全官 杜渐微" },
    { roleKey: "release", oldName: "发布工程师 车稳达" },
    { roleKey: "retro", oldName: "复盘官 温故知" },
  ];
  const oldRoleBots: Record<string, { botId: string; oldName: string }> = {};
  for (const spec of roleSpecs) {
    const bot = mkBot({ name: spec.oldName, roleKey: spec.roleKey });
    oldRoleBots[spec.roleKey] = { botId: bot.botId, oldName: spec.oldName };
  }
  // duplicate roleKey: created strictly later → must be retired, earliest primary reused
  const duplicatePm = mkBot({ name: "产品经理 许清楚 旧副本", roleKey: "product-manager" });
  expect(duplicatePm.botId).not.toBe(oldRoleBots["product-manager"]!.botId);

  // 3. four custom partners
  const customBots: Record<string, string> = {};
  for (const name of CUSTOM_NAMES) {
    customBots[name] = mkBot({ name }).botId;
  }

  // 4. old target functions (6 published slugs; designer's experience-design missing)
  const pmPkgParsed = parseFunctionPackage(FLAGSHIP_PM_FUNCTION_PACKAGE);
  if (!pmPkgParsed.ok) throw new Error(pmPkgParsed.message);
  const oldSuper = mkFn({
    slug: "super-agent-pm",
    name: "Super Agent PM (v2.0.0) — 旗舰主脑总控职能",
    summary: "旧版旗舰主脑职能摘要。",
    level: "L3",
    status: "published",
    body: "# 旧旗舰主脑\n\n旧版统筹说明与交付条款，和全新出厂正文完全不同。",
    steps: [1, 2, 3, 4].map(oldStep),
  });
  const oldPrd = mkFn({
    slug: "prd-writing",
    name: "需求分析与 PRD",
    summary: "旧版需求分析摘要。",
    level: "L3",
    status: "published",
    body: "# 旧需求分析\n\n旧版需求正文，没有任何步骤。",
  });
  const oldArch = mkFn({
    slug: "architecture-design",
    name: "系统架构设计",
    summary: "旧版架构设计摘要。",
    level: "L3",
    status: "published",
    body: "# 旧架构设计\n\n旧版架构正文，没有任何步骤。",
  });
  const oldCode = mkFn({
    slug: "code-implementation",
    name: "代码实现",
    summary: "旧版代码实现摘要。",
    level: "L3",
    status: "published",
    body: "# 旧代码实现\n\n旧版实现正文。",
    steps: [1, 2, 3, 4].map(oldStep),
  });
  const oldTest = mkFn({
    slug: "test-and-route",
    name: "测试与智能路由",
    summary: "旧版测试路由摘要。",
    level: "L2",
    status: "published",
    body: "# 旧测试路由\n\n旧版测试正文。",
    steps: [1, 2, 3, 4].map(oldStep),
  });
  const oldReview = mkFn({
    slug: "independent-review",
    name: "独立评审",
    summary: "旧版独立评审摘要。",
    level: "L2",
    status: "published",
    body: "# 旧独立评审\n\n旧版评审正文。",
    steps: [1, 2, 3].map(oldStep),
  });

  // 5. legacy role-seed functions with random fn-* slugs (review/draft/draft)
  const legacySecurity = mkFn({
    slug: "fn-8b24816e",
    name: "安全审计",
    summary: "旧种子安全审计草案。",
    level: "L2",
    status: "review",
    body: "# 安全审计\n\n旧版安全审计草案正文。",
  });
  const legacyRelease = mkFn({
    slug: "fn-a74778c2",
    name: "发布与金丝雀",
    summary: "旧种子发布草案。",
    level: "L2",
    status: "draft",
    body: "# 发布与金丝雀\n\n旧版发布草案正文。",
    steps: [1, 2, 3, 4].map(oldStep),
  });
  const legacyRetro = mkFn({
    slug: "fn-aa03b2d4",
    name: "交付复盘",
    summary: "旧种子复盘草案。",
    level: "L1",
    status: "draft",
    body: "# 交付复盘\n\n旧版复盘草案正文。",
  });

  // 6. business / custom functions that must be preserved untouched, all mounts unmounted
  const businessDefs: Array<Record<string, unknown>> = [
    { slug: "cdql-live-replay-ops", name: "cdql 直播录播上架", level: "L2", status: "published", body: "# cdql 直播录播上架\n\n旧版直播录播 SOP 正文。", steps: [1, 2].map(oldStep) },
    { slug: "ai-manju", name: "AI 漫剧专家", level: "L2", status: "published", body: "# AI 漫剧专家\n\n业务职能正文。", steps: [1].map(oldStep) },
    { slug: "ppt-master", name: "PPT 专家", level: "L2", status: "published", body: "# PPT 专家\n\n业务职能正文。", steps: [1].map(oldStep) },
    { slug: "content-planning-method", name: "内容策划方法论", level: "L3", status: "published", body: "# 内容策划方法论\n\n业务职能正文。", steps: [1, 2].map(oldStep) },
    { slug: "ppt", name: "PPT设计与制作", level: "L3", status: "draft", body: "# PPT设计与制作\n\n业务职能正文。" },
    { slug: "ai", name: "AI漫剧分镜设计", level: "L2", status: "review", body: "# AI漫剧分镜设计\n\n业务职能正文。" },
    { slug: "fn-8536d9c6", name: "配音指导", level: "L1", status: "draft", body: "# 配音指导\n\n业务职能正文。" },
    { slug: "fn-926d7f5d", name: "选题判断", level: "L2", status: "review", body: "# 选题判断\n\n业务职能正文。" },
    { slug: "legacy-storyboard", name: "传统分镜（旧）", level: "L2", status: "draft", body: "# 传统分镜（旧）\n\n业务职能正文。" },
    { slug: "general-calibration", name: "通用协作偏好校准", level: "L1", status: "draft", body: "# 通用协作偏好校准\n\n业务职能正文。" },
  ];
  const businessFns: Record<string, { functionId: string }> = {};
  for (const def of businessDefs) {
    const fn = mkFn(def);
    businessFns[String(def.slug)] = { functionId: fn.functionId };
  }
  okData(e.setFunctionStatus(businessFns["legacy-storyboard"]!.functionId, "deprecated", "owner", "旧资产归档"), "deprecate legacy-storyboard");

  // 7. active mounts (published via engine; non-published legacy rows raw-inserted like historical data)
  const targetFnId: Record<string, string> = {
    "super-agent-pm": oldSuper.functionId,
    "prd-writing": oldPrd.functionId,
    "architecture-design": oldArch.functionId,
    "code-implementation": oldCode.functionId,
    "test-and-route": oldTest.functionId,
    "independent-review": oldReview.functionId,
  };
  const mount = (botId: string, functionId: string, note = "旧挂载") =>
    okData(e.mountBotFunction(botId, functionId, note, "owner"), `mount ${botId} -> ${functionId}`);
  mount(flagship.botId, targetFnId["super-agent-pm"]!);
  mount(oldRoleBots["product-manager"]!.botId, targetFnId["prd-writing"]!);
  mount(oldRoleBots["architect"]!.botId, targetFnId["architecture-design"]!);
  mount(oldRoleBots["engineer"]!.botId, targetFnId["code-implementation"]!);
  mount(oldRoleBots["qa"]!.botId, targetFnId["test-and-route"]!);
  mount(oldRoleBots["reviewer"]!.botId, targetFnId["independent-review"]!);
  // historical non-published legacy mounts (guard did not exist when they were created)
  for (const [botId, fnId] of [
    [oldRoleBots["security"]!.botId, legacySecurity.functionId],
    [oldRoleBots["release"]!.botId, legacyRelease.functionId],
    [oldRoleBots["retro"]!.botId, legacyRetro.functionId],
  ] as const) {
    rig.controlDb
      .prepare(
        "INSERT INTO sf_bot_functions (bot_id, function_id, mounted_at, mounted_by, note) VALUES (?, ?, ?, 'legacy', '历史挂载')",
      )
      .run(botId, fnId, "2026-01-01T00:00:00.000Z");
  }
  mount(customBots["小周"]!, businessFns["cdql-live-replay-ops"]!.functionId);
  mount(customBots["老张"]!, businessFns["content-planning-method"]!.functionId);
  mount(customBots["阿元"]!, businessFns["ai-manju"]!.functionId);
  mount(customBots["小李"]!, businessFns["ppt-master"]!.functionId);

  // 8. project + streams led by retiring custom partners / reused role partner + memberships
  const project = okData(
    e.createProject({ key: "legacy-proj", name: "旧项目", type: "mixed" }, "owner"),
    "createProject",
  );
  const pid = project.projectId;
  storage.assignProjectRole({
    projectKey: "legacy-proj",
    botId: flagship.botId,
    role: "pm",
    title: "项目经理",
    assignedBy: "owner",
  });
  const s1 = storage.createStream({ projectKey: "legacy-proj", name: "直播运营", actorId: "owner" });
  const s2 = storage.createStream({ projectKey: "legacy-proj", name: "课程交付", actorId: "owner" });
  const s3 = storage.createStream({ projectKey: "legacy-proj", name: "内容策划", actorId: "owner" });
  storage.updateStreamLeader("legacy-proj", s1.streamId, customBots["小周"]!, null);
  storage.updateStreamLeader("legacy-proj", s2.streamId, customBots["老张"]!, null);
  storage.updateStreamLeader("legacy-proj", s3.streamId, oldRoleBots["product-manager"]!.botId, null);
  storage.assignProjectRole({
    projectKey: "legacy-proj",
    botId: customBots["阿元"]!,
    role: "worker",
    streamId: s1.streamId,
    title: "执行成员",
    assignedBy: "owner",
  });
  storage.assignProjectRole({
    projectKey: "legacy-proj",
    botId: customBots["小李"]!,
    role: "worker",
    streamId: s2.streamId,
    title: "执行成员",
    assignedBy: "owner",
  });

  // 9. historical sessions (including sessions belonging to retiring custom partners)
  okData(e.upsertSession({ host: "dsh", sessionId: "host-legacy-flagship", botId: flagship.botId, projectId: pid, title: "旗舰老会话", status: "active" }), "sess1");
  okData(e.upsertSession({ host: "dsh", sessionId: "host-legacy-xiaozhou", botId: customBots["小周"]!, projectId: pid, streamId: s1.streamId, title: "直播运营会话", status: "active" }), "sess2");
  okData(e.upsertSession({ host: "dsh", sessionId: "host-legacy-laozhang", botId: customBots["老张"]!, projectId: pid, streamId: s2.streamId, title: "课程交付会话", status: "active" }), "sess3");
  okData(e.upsertSession({ host: "dsh", sessionId: "host-legacy-pm", botId: oldRoleBots["product-manager"]!.botId, projectId: pid, streamId: s3.streamId, title: "内容策划会话", status: "active" }), "sess4");

  // 10. historical steering messages
  const detail = okData(e.getProjectDetail("legacy-proj"), "project detail");
  const roomId = detail.steeringRoom!.roomId;
  okData(e.postRoomMessage({ roomId, actor: "owner", kind: "status", body: "旧历史消息一：项目启动。" }), "msg1");
  okData(e.postRoomMessage({ roomId, actor: "flagship", kind: "decision", body: "旧历史消息二：决定继续推进。" }), "msg2");

  // 11. memories (must survive with identical count + content)
  okData(e.writeMemory({ scopeKind: "bot", scopeId: flagship.botId, kind: "preference", title: "旗舰旧记忆", body: "旗舰长期正文", createdByKind: "human", createdById: "human:owner" }), "mem1");
  okData(e.writeMemory({ scopeKind: "project", scopeId: pid, kind: "lesson", title: "项目旧记忆", body: "项目共享正文", createdByKind: "human", createdById: "human:owner" }), "mem2");
  okData(e.writeMemory({ scopeKind: "bot", scopeId: customBots["老张"]!, kind: "preference", title: "老张旧记忆", body: "老张的长期正文", createdByKind: "human", createdById: "human:owner" }), "mem3");

  return {
    flagshipId: flagship.botId,
    oldRoleBots,
    duplicatePmId: duplicatePm.botId,
    customBots,
    targetFnId,
    businessFns,
    legacyFnIds: [legacySecurity.functionId, legacyRelease.functionId, legacyRetro.functionId],
    projectId: pid,
    streamIds: { live: s1.streamId, course: s2.streamId, content: s3.streamId },
    roomId,
  };
}

type LegacyFixture = ReturnType<typeof seedLegacyLike>;

function functionSnapshot(rig: Rig, functionId: string) {
  const row = rig.controlDb.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionId) as Record<string, unknown>;
  const revs = rig.controlDb
    .prepare("SELECT revision_id, revision, status, body, body_hash, steps_hash, covers_json, does_not_cover_json, context_json FROM sf_function_revisions WHERE function_id = ? ORDER BY revision ASC")
    .all(functionId);
  return JSON.stringify({ row, revs });
}

function activeMountCount(rig: Rig): number {
  return n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE unmounted_at IS NULL").get() as any)?.n);
}

function tableSnapshot(rig: Rig): string {
  const tables = [
    "sf_bots", "sf_bot_versions", "sf_bot_functions", "sf_functions", "sf_function_revisions",
    "sf_function_steps", "sf_function_ops", "sf_project_memberships", "sf_streams", "sf_projects",
    "sf_sessions", "sf_room_messages", "sf_settings_kv", "sf_docs",
  ];
  const out: Record<string, unknown> = {};
  for (const t of tables) out[t] = rig.controlDb.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all();
  out["sf_events_count"] = n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_events").get() as any)?.n);
  out["sf_audit_count"] = n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_audit").get() as any)?.n);
  out["memory"] = rig.memoryDb.prepare("SELECT entry_id, scope_kind, scope_id, kind, title, body, status FROM mem_entries ORDER BY entry_id").all();
  return JSON.stringify(out);
}

/** Every persona prompt `.md` file under `<dataDir>/docs/bots`, relative + sorted (P2-3 orphan check). */
function listBotPersonaFiles(dataDir: string): string[] {
  const root = join(dataDir, "docs", "bots");
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else out.push(relative(dataDir, p).replace(/\\/g, "/"));
    }
  };
  walk(root);
  return out.sort();
}

describe("replaceNativePreset — legacy-like DB full replacement", () => {
  it("replaces partners/functions/mounts atomically, reuses ids, preserves history and business functions", async () => {
    const rig = newRig();
    const e = rig.engine;
    const fx = seedLegacyLike(rig);

    const before = {
      bots: rig.controlDb.prepare("SELECT bot_id, name, role_key, scope_kind, scope_id, status, is_flagship, active_version, avoid_frozen, retired_at FROM sf_bots ORDER BY bot_id").all(),
      activeBotIds: (e.listBots() as any).data.filter((b: any) => b.status === "active").map((b: any) => b.botId).sort(),
      businessSnapshots: Object.fromEntries(Object.entries(fx.businessFns).map(([slug, info]) => [slug, functionSnapshot(rig, info.functionId)])),
      memory: JSON.stringify(rig.memoryDb.prepare("SELECT entry_id, scope_kind, scope_id, kind, title, body, status FROM mem_entries ORDER BY entry_id").all()),
      memoryCount: n((rig.memoryDb.prepare("SELECT count(*) AS n FROM mem_entries").get() as any)?.n),
      sessions: JSON.stringify(rig.controlDb.prepare("SELECT session_uid, host, session_id, bot_id, project_id, stream_id, title, status FROM sf_sessions ORDER BY session_uid").all()),
      sessionCount: n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_sessions").get() as any)?.n),
      roomMessages: JSON.stringify(rig.controlDb.prepare("SELECT * FROM sf_room_messages ORDER BY rowid").all()),
      roomMessageCount: n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_room_messages").get() as any)?.n),
      activeMounts: activeMountCount(rig),
      flagshipDoc: okData(e.getBotDetail(fx.flagshipId), "flagship before").currentVersion?.promptDocId,
      eventsCount: n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_events").get() as any)?.n),
    };
    expect(before.activeMounts).toBe(13);
    expect(before.memoryCount).toBe(3);
    expect(before.sessionCount).toBe(4);
    expect(before.roomMessageCount).toBe(2);

    const res = okData(
      e.replaceNativePreset(
        { confirmed: true, reason: "vitest full replacement" },
        "native-preset-replace-script",
        { actorKind: "plugin" },
      ),
      "replaceNativePreset",
    ) as NativePresetReplacementResult;

    // ── result summary ──────────────────────────────────────────────────────────────────────
    expect(res.mode).toBe("native-replacement");
    expect(res.changed).toBe(true);
    expect(res.alreadyReplaced).toBe(false);
    expect(res.activeBots).toBe(10);
    expect(res.activeMounts).toBe(10);
    expect(res.flagshipBotId).toBe(fx.flagshipId);
    expect(res.functionsPublished).toBe(7);
    expect(res.functionsUnpublished).toBe(3);
    expect(res.publishedFunctionSlugs.sort()).toEqual(["super-agent-pm", ...PUBLISHED_ROLE_SLUGS].sort());
    expect(res.unpublishedFunctionSlugs.sort()).toEqual(Object.keys(UNPUBLISHED_STATUS).sort());
    expect(res.reusedBotIds.sort()).toEqual([fx.flagshipId, ...Object.values(fx.oldRoleBots).map((b) => b.botId)].sort());
    expect(res.createdBotIds).toHaveLength(1);
    expect(res.retiredBotIds.sort()).toEqual(
      [...Object.values(fx.customBots), fx.duplicatePmId].sort(),
    );
    expect(res.unmountedMounts).toBe(7); // 3 legacy fn-* + 4 custom mounts
    expect(res.mountedFunctions).toBe(4); // designer + security-audit + release-canary + delivery-retro
    expect(res.membershipsDeactivated).toBe(4); // 小周 leader, 老张 leader, 阿元 worker, 小李 worker
    expect(res.streamLeaderHandovers.map((h) => h.fromBotId).sort()).toEqual([fx.customBots["小周"]!, fx.customBots["老张"]!].sort());
    for (const h of res.streamLeaderHandovers) expect(h.toBotId).toBe(fx.flagshipId);
    expect(res.avoidFrozenBotIds).toEqual([]);
    expect(res.flagshipAvoidFrozen).toBe(false);

    // ── active partners: exactly the 10 shipped names, zero old nicknames/custom names ──────
    const botsAfter = okData(e.listBots(), "listBots after");
    const activeBots = botsAfter.filter((b) => b.status === "active" && b.kind === "agent");
    expect(activeBots).toHaveLength(10);
    // listBots() itself is NOT status-filtered (history rows stay visible): 10 active + 5 retired.
    expect(botsAfter).toHaveLength(15);
    const expectedNames = ["超级肥鱼", ...FACTORY_ROLE_BOTS.map((b) => b.name)].sort();
    expect(activeBots.map((b) => b.name).sort()).toEqual(expectedNames);
    for (const b of activeBots) {
      for (const nick of [...OLD_NICKNAMES, ...CUSTOM_NAMES]) expect(b.name).not.toContain(nick);
      expect(b.roleKey === null || FACTORY_ROLE_BOTS.some((seed) => seed.roleKey === b.roleKey)).toBe(true);
    }

    // ── reused in place: flagship + 8 role bots keep bot_id; names/personas upgraded ────────
    const flagshipDetail = okData(e.getBotDetail(fx.flagshipId), "flagship detail");
    expect(flagshipDetail.botId).toBe(fx.flagshipId);
    expect(flagshipDetail.name).toBe("超级肥鱼");
    expect(flagshipDetail.isFlagship).toBe(true);
    expect(flagshipDetail.activeVersion).toBe(2);
    expect(flagshipDetail.currentVersion?.promptDocId).not.toBe(before.flagshipDoc);
    expect(flagshipDetail.currentVersion?.promptText).toBe(FLAGSHIP_BOT_PROMPT);
    expect(flagshipDetail.currentVersion?.whenText).toBe(FLAGSHIP_BOT_WHEN);
    expect(flagshipDetail.currentVersion?.expectedText).toBe(FLAGSHIP_BOT_EXPECTED);
    expect(flagshipDetail.currentVersion?.avoidText).toBe(FLAGSHIP_BOT_AVOID);
    for (const seed of FACTORY_ROLE_BOTS) {
      const old = fx.oldRoleBots[seed.roleKey];
      if (old) {
        const detail = okData(e.getBotDetail(old.botId), `role bot ${seed.roleKey}`);
        expect(detail.botId).toBe(old.botId);
        expect(detail.name).toBe(seed.name);
        expect(detail.roleKey).toBe(seed.roleKey);
        expect(detail.status).toBe("active");
        expect(detail.activeVersion).toBe(2);
        expect(detail.currentVersion?.promptText).toBe(seed.prompt);
        expect(detail.currentVersion?.whenText).toBe(seed.whenText);
        expect(detail.currentVersion?.expectedText).toBe(seed.expectedText);
        expect(detail.currentVersion?.avoidText).toBe(seed.avoidText);
      }
    }
    // designer missing in old DB → created fresh with org:default scope
    const designer = activeBots.find((b) => b.roleKey === "designer")!;
    expect(designer.name).toBe("体验设计师");
    expect(designer.scopeKind).toBe("org");
    expect(designer.scopeId).toBe("org:default");
    expect(designer.activeVersion).toBe(1);
    expect(designer.currentVersion?.promptText).toBe(FACTORY_ROLE_BOTS.find((b) => b.roleKey === "designer")!.prompt);
    expect(res.createdBotIds).toEqual([designer.botId]);
    expect(res.roleBotIds["designer"]).toBe(designer.botId);

    // ── retired custom partners + duplicate roleKey: soft-retired, 0 mounts, 0 active seats ───
    for (const customId of [...Object.values(fx.customBots), fx.duplicatePmId]) {
      const detail = okData(e.getBotDetail(customId), `retired ${customId}`);
      expect(detail.status).toBe("retired");
      const row = rig.controlDb.prepare("SELECT status, retired_at FROM sf_bots WHERE bot_id = ?").get(customId) as Record<string, unknown>;
      expect(String(row.status)).toBe("retired");
      expect(row.retired_at).toBeTruthy();
      expect(detail.mountedFunctions).toHaveLength(0);
      const activeRows = rig.controlDb
        .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE bot_id = ? AND unmounted_at IS NULL")
        .get(customId) as Record<string, unknown>;
      expect(n(activeRows.n)).toBe(0);
    }
    const activeMembershipRows = rig.controlDb
      .prepare("SELECT membership_id, bot_id, role, status FROM sf_project_memberships WHERE project_id = ? AND status = 'active'")
      .all(fx.projectId);
    expect(activeMembershipRows.some((m) => [...Object.values(fx.customBots), fx.duplicatePmId].includes(String(m.bot_id)))).toBe(false);
    // roster (active) no longer contains retired custom partners
    const roster = okData(e.listProjectMemberships(fx.projectId), "roster");
    expect(roster.some((m) => [...Object.values(fx.customBots), fx.duplicatePmId].includes(m.botId))).toBe(false);
    // streams: none points at a retired partner; the two retired leaders handed to flagship
    const detailAfter = okData(e.getProjectDetail("legacy-proj"), "project after");
    for (const st of detailAfter.streams) {
      expect(st.leaderBotId === null || ![...Object.values(fx.customBots), fx.duplicatePmId].includes(st.leaderBotId)).toBe(true);
    }
    expect(detailAfter.streams.find((s) => s.streamId === fx.streamIds.live)?.leaderBotId).toBe(fx.flagshipId);
    expect(detailAfter.streams.find((s) => s.streamId === fx.streamIds.course)?.leaderBotId).toBe(fx.flagshipId);
    // reused role bot kept leading its stream (same bot_id, new name)
    expect(detailAfter.streams.find((s) => s.streamId === fx.streamIds.content)?.leaderBotId).toBe(fx.oldRoleBots["product-manager"]!.botId);

    // ── active mounts: exactly 10, 1:1 partner → target function ────────────────────────────
    const mounts = rig.controlDb
      .prepare(
        `SELECT bf.bot_id, bf.function_id, b.status AS bot_status, b.name AS bot_name, f.slug, f.status AS fn_status
           FROM sf_bot_functions bf JOIN sf_bots b ON b.bot_id = bf.bot_id JOIN sf_functions f ON f.function_id = bf.function_id
          WHERE bf.unmounted_at IS NULL ORDER BY b.name`,
      )
      .all();
    expect(mounts).toHaveLength(10);
    expect(new Set(mounts.map((m) => `${m.bot_id}::${m.function_id}`)).size).toBe(10);
    const mountByBot = new Map(mounts.map((m) => [String(m.bot_id), m]));
    for (const seed of FACTORY_ROLE_BOTS) {
      const botId = res.roleBotIds[seed.roleKey]!;
      expect(mountByBot.get(botId)?.slug).toBe(seed.functionSlug);
      expect(mountByBot.get(botId)?.bot_status).toBe("active");
    }
    expect(mountByBot.get(fx.flagshipId)?.slug).toBe("super-agent-pm");
    for (const m of mounts) {
      expect(TARGET_SLUGS).toContain(String(m.slug));
    }

    // ── target functions: metadata/body/steps replaced; published vs unpublished states ──────
    const pmPkg = parseFunctionPackage(FLAGSHIP_PM_FUNCTION_PACKAGE);
    if (!pmPkg.ok) throw new Error(pmPkg.message);
    const superDetail = okData(e.getFunctionDetail("super-agent-pm"), "super detail");
    expect(superDetail.functionId).toBe(fx.targetFnId["super-agent-pm"]);
    expect(superDetail.name).toBe("总控统筹与交付");
    expect(superDetail.status).toBe("published");
    expect(superDetail.steps).toHaveLength(4);
    expect(superDetail.body).toBe(pmPkg.pkg.body.trim());
    expect(superDetail.covers).toEqual([...pmPkg.pkg.covers]);
    expect(superDetail.doesNotCover).toEqual([...pmPkg.pkg.doesNotCover]);
    expect(superDetail.revision).toBe(2); // old rev 1 preserved as superseded
    const superRevs = rig.controlDb
      .prepare("SELECT revision, status FROM sf_function_revisions WHERE function_id = ? ORDER BY revision ASC")
      .all(superDetail.functionId);
    expect(superRevs.map((r) => [n(r.revision), String(r.status)])).toEqual([[1, "superseded"], [2, "published"]]);
    const superSteps = rig.controlDb
      .prepare("SELECT s.ordinal, s.title, s.instruction, s.acceptance FROM sf_function_steps s WHERE s.revision_id = ? ORDER BY s.ordinal ASC")
      .all(superDetail.currentRevisionId!);
    expect(superSteps).toHaveLength(4);
    expect(superSteps.map((s) => String(s.title))).toEqual(pmPkg.pkg.steps.map((s: any) => s.title));

    for (const seed of FACTORY_ROLE_FUNCTIONS) {
      const detail = okData(e.getFunctionDetail(seed.slug), `function ${seed.slug}`);
      expect(detail.name).toBe(seed.name);
      expect(detail.summary).toBe(seed.summary);
      expect(detail.level).toBe(seed.level);
      expect(detail.status).toBe(seed.status);
      expect(detail.body).toBe(seed.body.trim());
      expect(detail.covers).toEqual([...seed.covers]);
      expect(detail.doesNotCover).toEqual([...seed.doesNotCover]);
      expect(detail.steps).toHaveLength(3);
      expect(detail.steps.map((s) => ({ ordinal: s.ordinal, title: s.title, instruction: s.instruction, acceptance: s.acceptance })))
        .toEqual(seed.steps.map((s: any) => ({ ordinal: s.ordinal, title: s.title, instruction: s.instruction, acceptance: s.acceptance })));
      // steps really persisted in sf_function_steps for the current revision
      const persisted = rig.controlDb
        .prepare("SELECT count(*) AS n FROM sf_function_steps WHERE revision_id = ?")
        .get(detail.currentRevisionId) as Record<string, unknown>;
      expect(n(persisted.n)).toBe(3);
      const curRev = rig.controlDb
        .prepare("SELECT status, context_json FROM sf_function_revisions WHERE revision_id = ?")
        .get(detail.currentRevisionId) as Record<string, unknown>;
      if (seed.status === "published") {
        expect(String(curRev.status)).toBe("published");
      } else {
        expect(String(curRev.status)).toBe("draft");
        expect(detail.status).not.toBe("published");
      }
      const ctx = JSON.parse(String(curRev.context_json ?? "{}"));
      expect(ctx.covers).toEqual([...seed.covers]);
      expect(ctx.doesNotCover).toEqual([...seed.doesNotCover]);
    }
    // existing target slugs kept their function_id; missing ones were created
    expect(okData(e.getFunctionDetail("prd-writing"), "prd").functionId).toBe(fx.targetFnId["prd-writing"]);
    expect(okData(e.getFunctionDetail("architecture-design"), "arch").functionId).toBe(fx.targetFnId["architecture-design"]);
    expect(okData(e.getFunctionDetail("code-implementation"), "code").functionId).toBe(fx.targetFnId["code-implementation"]);
    expect(okData(e.getFunctionDetail("test-and-route"), "test").functionId).toBe(fx.targetFnId["test-and-route"]);
    expect(okData(e.getFunctionDetail("independent-review"), "review").functionId).toBe(fx.targetFnId["independent-review"]);
    // 7 published target slugs all exist; old live revisions superseded; no duplicate slugs
    const targetCount = n((rig.controlDb.prepare(`SELECT count(*) AS n FROM sf_functions WHERE slug IN (${TARGET_SLUGS.map(() => "?").join(",")})`).get(...TARGET_SLUGS) as any)?.n);
    expect(targetCount).toBe(10);

    // ── legacy role-seed functions deprecated + unmounted; business functions preserved ─────
    expect(res.deprecatedLegacyFunctionSlugs.sort()).toEqual(["fn-8b24816e", "fn-a74778c2", "fn-aa03b2d4"]);
    for (const fnId of fx.legacyFnIds) {
      const row = rig.controlDb.prepare("SELECT status FROM sf_functions WHERE function_id = ?").get(fnId) as Record<string, unknown>;
      expect(String(row.status)).toBe("deprecated");
      const active = rig.controlDb
        .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL")
        .get(fnId) as Record<string, unknown>;
      expect(n(active.n)).toBe(0);
    }
    expect(res.preservedBusinessFunctionSlugs.sort()).toEqual(Object.keys(fx.businessFns).sort());
    for (const [slug, info] of Object.entries(fx.businessFns)) {
      // status / body / revision history / metadata identical to before
      expect(functionSnapshot(rig, info.functionId)).toBe(before.businessSnapshots[slug]);
      const active = rig.controlDb
        .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL")
        .get(info.functionId) as Record<string, unknown>;
      expect(n(active.n)).toBe(0);
    }
    // total function count: 19 before + 4 new target slugs (experience-design, security-audit,
    // release-canary, delivery-retro) = 23, no duplicate target slug.
    const functionCountAfter = n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_functions").get() as any)?.n);
    expect(functionCountAfter).toBe(23);

    // ── settings: default_bot + factory_preset_v1 marker ────────────────────────────────────
    const defaultBot = okData(e.getSetting("default_bot"), "default_bot setting");
    expect(defaultBot).toMatchObject({ botId: fx.flagshipId, name: "超级肥鱼" });
    const marker = okData(e.getSetting("factory_preset_v1"), "factory marker");
    expect(marker).toMatchObject({
      version: 2,
      mode: "native-replacement",
      bots: 10,
      activeMounts: 10,
      functionsPublished: 7,
      functionsDraft: 3,
    });
    expect(typeof marker.replacedAt).toBe("string");

    // ── history & memory zero-loss; FK / quick_check healthy ────────────────────────────────
    expect(JSON.stringify(rig.memoryDb.prepare("SELECT entry_id, scope_kind, scope_id, kind, title, body, status FROM mem_entries ORDER BY entry_id").all())).toBe(before.memory);
    expect(n((rig.memoryDb.prepare("SELECT count(*) AS n FROM mem_entries").get() as any)?.n)).toBe(before.memoryCount);
    expect(JSON.stringify(rig.controlDb.prepare("SELECT session_uid, host, session_id, bot_id, project_id, stream_id, title, status FROM sf_sessions ORDER BY session_uid").all())).toBe(before.sessions);
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_sessions").get() as any)?.n)).toBe(before.sessionCount);
    expect(JSON.stringify(rig.controlDb.prepare("SELECT * FROM sf_room_messages ORDER BY rowid").all())).toBe(before.roomMessages);
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_room_messages").get() as any)?.n)).toBe(before.roomMessageCount);
    // sessions of retired partners still reference their (retired) bot rows → FK intact
    const retiredSessionBots = rig.controlDb
      .prepare("SELECT s.session_id, b.status AS bot_status FROM sf_sessions s JOIN sf_bots b ON b.bot_id = s.bot_id WHERE s.session_id IN ('host-legacy-xiaozhou','host-legacy-laozhang')")
      .all();
    expect(retiredSessionBots).toHaveLength(2);
    expect(retiredSessionBots.every((r) => String(r.bot_status) === "retired")).toBe(true);

    expect(rig.controlDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const qc = rig.controlDb.prepare("PRAGMA quick_check").all();
    expect(String(Object.values(qc[0] as Record<string, unknown>)[0])).toBe("ok");

    // ── skills provider: each partner sees only its own published function; review/draft → [] ─
    const sessionsByRole: Record<string, string> = {};
    const bindRoleSession = (roleKey: string, botId: string) => {
      const sessionId = `host-skill-${roleKey}`;
      okData(e.upsertSession({ host: "dsh", sessionId, botId, title: `技能检查 ${roleKey}`, status: "active" }), `bind ${roleKey}`);
      sessionsByRole[roleKey] = sessionId;
    };
    bindRoleSession("flagship", fx.flagshipId);
    for (const seed of FACTORY_ROLE_BOTS) bindRoleSession(seed.roleKey, res.roleBotIds[seed.roleKey]!);
    const expectedSkills: Array<[string, string[]]> = [
      ["flagship", ["super-agent-pm"]],
      ["product-manager", ["prd-writing"]],
      ["designer", ["experience-design"]],
      ["architect", ["architecture-design"]],
      ["engineer", ["code-implementation"]],
      ["qa", ["test-and-route"]],
      ["reviewer", ["independent-review"]],
      ["security", []],
      ["release", []],
      ["retro", []],
    ];
    for (const [roleKey, expected] of expectedSkills) {
      const list = await rig.provider.list(scopeOf(sessionsByRole[roleKey]!));
      expect(namesOf(list), `skills for ${roleKey}`).toEqual(expected);
    }
    // review/draft function can still not be loaded by name for the bound partner
    const securityFn = okData(e.getFunctionDetail("security-audit"), "security-audit");
    expect(
      await rig.provider.get(
        { name: "security-audit", locator: { functionId: securityFn.functionId }, provider: SUPERFISH_SKILL_PROVIDER_NAME } as DshSkillCandidate,
        scopeOf(sessionsByRole["security"]!),
      ),
    ).toBeUndefined();
    // flagship sees the new main-brain content (not the old one)
    const flagshipSkill = await rig.provider.get(
      { name: "super-agent-pm", locator: { functionId: superDetail.functionId }, provider: SUPERFISH_SKILL_PROVIDER_NAME } as DshSkillCandidate,
      scopeOf(sessionsByRole["flagship"]!),
    );
    expect(flagshipSkill?.content).toContain("总控统筹与交付");
    expect(flagshipSkill?.content).toContain("站在使用者的位置收货");

    // ── normalizePersonaExcerpt does not truncate any of the 10 new personas ────────────────
    for (const bot of activeBots) {
      const detail = okData(e.getBotDetail(bot.botId), `persona ${bot.name}`);
      const text = detail.currentVersion?.promptText ?? "";
      expect(text.length).toBeGreaterThan(0);
      expect(normalizePersonaExcerpt(text)).toBe(text.replace(/\s+/g, " ").trim());
    }

    // ── replaceNativePreset is not exposed on the tool surface ──────────────────────────────
    expect((ENGINE_FOR_TOOLS_METHODS as readonly string[]).includes("replaceNativePreset")).toBe(false);

    // ── events / audit recorded ─────────────────────────────────────────────────────────────
    const evt = rig.controlDb
      .prepare("SELECT type, actor, subject FROM sf_events WHERE event_id = ?")
      .get(res.eventId) as Record<string, unknown>;
    expect(String(evt.type)).toBe("native_preset.replaced");
    expect(String(evt.actor)).toContain("native-preset-replace-script");
    const audit = rig.controlDb
      .prepare("SELECT actor_kind, actor_id, action, decision, recorded_by, on_behalf_of, delegation_ref FROM sf_audit WHERE event_id = ?")
      .get(res.eventId) as Record<string, unknown>;
    expect(audit).toMatchObject({
      actor_kind: "plugin",
      actor_id: "native-preset-replace-script",
      action: "native_preset.replace",
      decision: "allow",
      recorded_by: "script:replace-native-preset",
      on_behalf_of: "owner",
      delegation_ref: "owner:confirmed-native-preset-replacement",
    });
  }, 120_000);

  it("is idempotent on a second confirmed call (converged state, no duplicate versions/revisions/mounts)", async () => {
    const rig = newRig();
    const e = rig.engine;
    const fx = seedLegacyLike(rig);
    const first = okData(e.replaceNativePreset({ confirmed: true, reason: "first" }, "native-preset-replace-script", { actorKind: "plugin" }), "first");
    expect(first.changed).toBe(true);

    const converged = () => {
      const bots = rig.controlDb
        .prepare("SELECT bot_id, name, role_key, scope_id, status, is_flagship, active_version, avoid_frozen, retired_at FROM sf_bots ORDER BY bot_id")
        .all();
      const versions = rig.controlDb.prepare("SELECT count(*) AS n FROM sf_bot_versions").get() as Record<string, unknown>;
      const versionsHash = rig.controlDb
        .prepare("SELECT bot_id, version, prompt_doc_id, when_text, expected_text, avoid_text, avoid_frozen FROM sf_bot_versions ORDER BY bot_id, version")
        .all();
      const fns = rig.controlDb
        .prepare("SELECT function_id, slug, name, summary, level, status, revision, current_revision_id, covers_json, does_not_cover_json, updated_at FROM sf_functions ORDER BY slug")
        .all();
      const revCount = rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_revisions").get() as Record<string, unknown>;
      const stepCount = rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_steps").get() as Record<string, unknown>;
      const revs = rig.controlDb
        .prepare("SELECT revision_id, function_id, revision, status, body, body_hash, steps_hash, context_json, gates_json, prediction_json, observed_json FROM sf_function_revisions ORDER BY function_id, revision")
        .all();
      const mounts = rig.controlDb
        .prepare("SELECT bot_id, function_id, mounted_by, note, unmounted_at FROM sf_bot_functions ORDER BY bot_id, function_id, mounted_at")
        .all();
      const memberships = rig.controlDb
        .prepare("SELECT membership_id, project_id, stream_id, bot_id, role, status, session_uid, title FROM sf_project_memberships ORDER BY membership_id")
        .all();
      const streams = rig.controlDb.prepare("SELECT stream_id, leader_bot_id, leader_session_uid FROM sf_streams ORDER BY stream_id").all();
      const marker = rig.controlDb.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'factory_preset_v1'").get() as Record<string, unknown>;
      return JSON.stringify({
        bots, versions: n(versions.n), versionsHash, fns, revCount: n(revCount.n), stepCount: n(stepCount.n),
        revs, mounts, memberships, streams,
        marker: (() => {
          const m = JSON.parse(String(marker.value_json)) as Record<string, unknown>;
          return {
            version: m.version, appliedAt: m.appliedAt, replacedAt: m.replacedAt, mode: m.mode,
            bots: m.bots, activeMounts: m.activeMounts, functionsPublished: m.functionsPublished,
            functionsDraft: m.functionsDraft, replacedBy: m.replacedBy,
          };
        })(),
        business: Object.fromEntries(Object.entries(fx.businessFns).map(([slug, info]) => [slug, functionSnapshot(rig, info.functionId)])),
      });
    };

    const snapshotAfterFirst = sha256(converged());
    const second = okData(e.replaceNativePreset({ confirmed: true, reason: "second" }, "native-preset-replace-script", { actorKind: "plugin" }), "second");
    expect(second.alreadyReplaced).toBe(true);
    expect(second.changed).toBe(false);
    expect(second.replacedAt).toBe(first.replacedAt);
    expect(second.activeBots).toBe(10);
    expect(second.activeMounts).toBe(10);
    expect(second.createdBotIds).toEqual([]);
    expect(second.retiredBotIds).toEqual([]);
    expect(second.renamedBotIds).toEqual([]);
    expect(second.versionUpdatedBotIds).toEqual([]);
    expect(second.reactivatedBotIds).toEqual([]);
    expect(second.unmountedMounts).toBe(0);
    expect(second.mountedFunctions).toBe(0);
    expect(second.membershipsDeactivated).toBe(0);
    expect(second.pmHandovers).toEqual([]);
    expect(second.streamLeaderHandovers).toEqual([]);
    expect(second.functions.every((f) => f.action === "unchanged")).toBe(true);
    // second run reuses all ten active partners (the designer created by the first run is reused too)
    expect(second.reusedBotIds).toHaveLength(10);
    expect(second.reusedBotIds.sort()).toEqual([first.flagshipBotId, ...Object.values(first.roleBotIds)].sort());
    expect(second.roleBotIds).toEqual(first.roleBotIds);
    expect([...second.preservedBusinessFunctionSlugs].sort()).toEqual([...first.preservedBusinessFunctionSlugs].sort());
    expect([...second.deprecatedLegacyFunctionSlugs].sort()).toEqual([...first.deprecatedLegacyFunctionSlugs].sort());
    // converged state is byte-identical (no new bot versions, revisions, steps, mounts, memberships)
    expect(sha256(converged())).toBe(snapshotAfterFirst);

    // startup seeding stays a no-op after replacement
    const seeded = okData(e.applyFactoryPresetOnFirstRun(), "applyFactoryPresetOnFirstRun");
    expect(seeded.applied).toBe(false);
    expect(seeded.reason).toBe("already_applied");
    expect(sha256(converged())).toBe(snapshotAfterFirst);
  }, 120_000);
});

describe("replaceNativePreset — human gate", () => {
  it("rejects missing/false/non-boolean confirmation with NATIVE_PRESET_RESET_CONFIRM_REQUIRED and zero writes", () => {
    const rig = newRig();
    const e = rig.engine;
    seedLegacyLike(rig);
    const before = sha256(tableSnapshot(rig));
    const cases: unknown[] = [undefined, null, {}, { confirmed: false }, { confirmed: "true" }, { confirmed: 1 }];
    for (const input of cases) {
      const res = e.replaceNativePreset(input as never, "native-preset-replace-script", { actorKind: "plugin" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("NATIVE_PRESET_RESET_CONFIRM_REQUIRED");
    }
    // also rejected when actor id is empty
    const noActor = e.replaceNativePreset({ confirmed: true }, "   ", { actorKind: "plugin" });
    expect(noActor.ok).toBe(false);
    // zero writes: every relevant table + event/audit/memory snapshot unchanged
    expect(sha256(tableSnapshot(rig))).toBe(before);
  }, 60_000);
});

describe("replaceNativePreset — trusted exemption isolation", () => {
  it("public engine options, HTTP bodies and storage extras cannot bypass prediction/sample gates or the mount guard", async () => {
    const rig = newRig();
    const e = rig.engine;
    const bot = okData(e.createBot({ name: "隔离测试伙伴", promptContent: "你是测试伙伴。" }, "owner"), "bot");
    const fn = okData(
      e.createFunction(
        {
          slug: "guard-target",
          name: "守卫目标",
          summary: "守卫目标摘要",
          level: "L2",
          status: "published",
          body: "# 守卫目标\n\n旧正文。",
          steps: [{ ordinal: 1, title: "旧步骤", instruction: "旧步骤说明文字", acceptance: "旧验收标准" }],
        },
        "owner",
      ),
      "fn",
    );
    const draft = okData(
      e.createFunctionRevisionDraft(functionIdOrSlugCompat(fn), {
        body: "# 守卫目标\n\n新候选正文。",
        steps: [{ ordinal: 1, title: "新步骤", instruction: "新步骤说明文字", acceptance: "新验收标准" }],
        whyChange: "隔离测试候选",
      }, "owner"),
      "draft",
    );
    // sanity: draft really lacks prediction
    expect(draft.predictionJson).toEqual({});

    // 1) public engine publish with junk exemption options → still PREDICTION_REQUIRED
    const noPrediction = e.publishFunctionRevision(draft.revisionId, "owner", null, {
      internalNativePresetReplacement: true,
      internalFactoryReplacement: true,
      requirePrediction: false,
      humanApprovalVerified: true,
    } as never);
    expect(noPrediction.ok).toBe(false);
    if (!noPrediction.ok) expect(noPrediction.code).toBe("PREDICTION_REQUIRED");

    // 1b) storage.publishFunctionRevision 4th param: junk exemption keys are ignored (no
    //     requirePrediction → PREDICTION_REQUIRED; with requirePrediction:false the four gates still
    //     block replay/no_regression → ADMISSION_GATE_FAILED). No live revision/state change.
    const storageNoPrediction = (rig.storage as any).publishFunctionRevision(draft.revisionId, "owner", null, {
      internalNativePresetReplacement: true,
      internalFactoryReplacement: true,
    } as never);
    expect(storageNoPrediction.ok).toBe(false);
    if (!storageNoPrediction.ok) expect(storageNoPrediction.code).toBe("PREDICTION_REQUIRED");
    const storageNoPredictionGated = (rig.storage as any).publishFunctionRevision(draft.revisionId, "owner", null, {
      internalNativePresetReplacement: true,
      internalFactoryReplacement: true,
      requirePrediction: false,
    } as never);
    expect(storageNoPredictionGated.ok).toBe(false);
    if (!storageNoPredictionGated.ok) expect(storageNoPredictionGated.code).toBe("ADMISSION_GATE_FAILED");
    expect(okData(e.getFunctionDetail("guard-target"), "untouched after storage 4th-param probe").currentRevisionId).toBe(fn.currentRevisionId);

    // 2) add prediction, no active cases / samples → still ADMISSION_GATE_FAILED (exemption keys ignored)
    okData(e.updateFunctionRevisionDraft(draft.revisionId, { predictionJson: { expectedImpact: "隔离验证" } }, "owner"), "add prediction");
    const storageGated = (rig.storage as any).publishFunctionRevision(draft.revisionId, "owner", null, {
      internalNativePresetReplacement: true,
      internalFactoryReplacement: true,
      requirePrediction: false,
    } as never);
    expect(storageGated.ok).toBe(false);
    if (!storageGated.ok) expect(storageGated.code).toBe("ADMISSION_GATE_FAILED");
    const gated = e.publishFunctionRevision(draft.revisionId, "owner", null, {
      internalNativePresetReplacement: true,
      internalFactoryReplacement: true,
      requirePrediction: false,
      humanApprovalVerified: true,
    } as never);
    expect(gated.ok).toBe(false);
    if (!gated.ok) expect(gated.code).toBe("ADMISSION_GATE_FAILED");
    // function untouched
    const stillOld = okData(e.getFunctionDetail("guard-target"), "still old");
    expect(stillOld.currentRevisionId).toBe(fn.currentRevisionId);
    expect(stillOld.status).toBe("published");
    expect(stillOld.body).toBe("# 守卫目标\n\n旧正文。");

    // 3) real HTTP publish body carrying exemption flags → gate still blocks
    const httpPublish = await invokePanel(
      rig.handle.panelHandler,
      OWNER_PEER,
      "POST",
      `/superfish/api/functions/revisions/${draft.revisionId}/publish`,
      {
        actor: "owner",
        publishIntent: "normal",
        internalNativePresetReplacement: true,
        internalFactoryReplacement: true,
        requirePrediction: false,
        humanApprovalVerified: true,
      },
    );
    expect(httpPublish.body?.ok).not.toBe(true);
    expect(JSON.stringify(httpPublish.body ?? httpPublish.text)).toContain("ADMISSION_GATE_FAILED");
    const stillOld2 = okData(e.getFunctionDetail("guard-target"), "still old 2");
    expect(stillOld2.currentRevisionId).toBe(fn.currentRevisionId);
    expect(stillOld2.body).toBe("# 守卫目标\n\n旧正文。");

    // 4) non-published mount: engine public / HTTP body / storage-call extras all still refuse
    const draftFn = okData(
      e.createFunction(
        { slug: "unpublished-mount-target", name: "未发布挂载目标", summary: "摘要", level: "L2", status: "draft", body: "# 未发布\n\n正文。" },
        "owner",
      ),
      "draftFn",
    );
    const mountBefore = activeMountCount(rig);
    expect(mountBefore).toBe(0);
    const engineMount = e.mountBotFunction(bot.botId, draftFn.functionId, "尝试", "owner", {
      internalNativePresetReplacement: true,
      internalFactoryReplacement: true,
    } as never);
    expect(engineMount.ok).toBe(false);
    let storageThrown: unknown = null;
    try {
      rig.storage.mountBotFunction(bot.botId, draftFn.functionId, "尝试", "owner", {
        internalNativePresetReplacement: true,
        internalFactoryReplacement: true,
      });
    } catch (err) {
      storageThrown = err;
    }
    expect(storageThrown).toBeInstanceOf(FunctionNotPublishedError);
    const httpMount = await invokePanel(
      rig.handle.panelHandler,
      OWNER_PEER,
      "POST",
      `/superfish/api/bots/${bot.botId}/functions/${draftFn.functionId}/mount`,
      { note: "尝试", actor: "owner", internalNativePresetReplacement: true, internalFactoryReplacement: true },
    );
    expect(httpMount.body?.ok).not.toBe(true);
    expect(JSON.stringify(httpMount.body ?? httpMount.text)).toContain("FUNCTION_NOT_PUBLISHED");
    expect(activeMountCount(rig)).toBe(0);

    // 5) unknown route for the replacement itself does not exist over HTTP
    const httpReplace = await invokePanel(
      rig.handle.panelHandler,
      OWNER_PEER,
      "POST",
      "/superfish/api/replace-native-preset",
      { confirmed: true },
    );
    expect(httpReplace.status).toBe(404);

    // 6) runtime tools proxy throws ENGINE_SCOPE_VIOLATION for the replacement method (static list + runtime)
    expect((ENGINE_FOR_TOOLS_METHODS as readonly string[]).includes("replaceNativePreset")).toBe(false);
    const toolsProxy = createToolsEngineProxy(e);
    expect(() => (toolsProxy as any).replaceNativePreset).toThrow(/ENGINE_SCOPE_VIOLATION/);
  }, 90_000);
});

describe("replaceNativePreset — mid-transaction rollback cleanup (P2-3)", () => {
  it("rolls back the control DB atomically, removes persona files newly created by the failed transaction, then converges on retry", () => {
    const rig = newRig();
    const e = rig.engine;
    const storage = rig.storage as any;
    seedLegacyLike(rig);
    const beforeHash = sha256(tableSnapshot(rig));
    const filesBefore = listBotPersonaFiles(rig.dir);
    expect(filesBefore.length).toBeGreaterThan(0);

    const original = storage.mountBotFunctionForNativePreset;
    let calls = 0;
    storage.mountBotFunctionForNativePreset = function (this: unknown, ...args: unknown[]) {
      calls += 1;
      if (calls === 2) {
        throw Object.assign(new Error("INJECTED_MOUNT_FAILURE"), { code: "INJECTED_MOUNT_FAILURE" });
      }
      return original.apply(this, args);
    };
    let res: { ok: boolean; code?: string; message?: string };
    try {
      res = e.replaceNativePreset(
        { confirmed: true, reason: "fault injection" },
        "native-preset-replace-script",
        { actorKind: "plugin" },
      );
    } finally {
      delete storage.mountBotFunctionForNativePreset;
    }
    expect(res.ok).toBe(false);
    expect(res.code).toBe("INJECTED_MOUNT_FAILURE");
    expect(calls).toBe(2);
    // 1) control-DB tables (incl. bots/versions/docs/functions/revisions/steps/mounts/settings/events/audit) unchanged
    expect(sha256(tableSnapshot(rig))).toBe(beforeHash);
    expect(rig.controlDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const qc = rig.controlDb.prepare("PRAGMA quick_check").all();
    expect(String(Object.values(qc[0] as Record<string, unknown>)[0])).toBe("ok");
    // 2) no orphan prompt.vN.md created by the rolled-back transaction remains on disk
    expect(listBotPersonaFiles(rig.dir)).toEqual(filesBefore);

    // 3) clean retry with the restored storage method converges to the full 10/10 state
    const retry = okData(
      e.replaceNativePreset(
        { confirmed: true, reason: "retry after rollback" },
        "native-preset-replace-script",
        { actorKind: "plugin" },
      ),
      "retry after rollback",
    );
    expect(retry.changed).toBe(true);
    expect(retry.activeBots).toBe(10);
    expect(retry.activeMounts).toBe(10);
    expect(retry.functionsPublished).toBe(7);
    expect(retry.functionsUnpublished).toBe(3);
  }, 120_000);
});

describe("replaceNativePreset — pre-existing retired BOT residue (P2-4)", () => {
  it("sweeps active memberships and stream leader references of BOTs already retired before this run", () => {
    const rig = newRig();
    const e = rig.engine;
    const storage = rig.storage as any;
    const flagship = okData(
      e.createBot({ name: "旧旗舰", promptContent: "你是旧旗舰。", scopeKind: "org", scopeId: "org:default", owner: "owner" }, "owner"),
      "flagship",
    );
    okData(e.setFlagshipBot(flagship.botId, "owner"), "setFlagshipBot");
    const retired = okData(
      e.createBot({ name: "早已退休的伙伴", promptContent: "旧人设。", scopeKind: "org", scopeId: "org:default", owner: "owner" }, "owner"),
      "retired-bot",
    );
    okData(e.createProject({ key: "residue-proj", name: "残留项目", type: "mixed" }, "owner"), "project");
    storage.assignProjectRole({ projectKey: "residue-proj", botId: flagship.botId, role: "pm", title: "项目经理", assignedBy: "owner" });
    const stream = storage.createStream({ projectKey: "residue-proj", name: "残留工作线", actorId: "owner" });
    storage.updateStreamLeader("residue-proj", stream.streamId, retired.botId, null);
    storage.assignProjectRole({
      projectKey: "residue-proj",
      botId: retired.botId,
      role: "worker",
      streamId: stream.streamId,
      title: "执行成员",
      assignedBy: "owner",
    });
    // Mark it retired BEFORE the replacement (legacy residue with active seats still attached).
    rig.controlDb.prepare("UPDATE sf_bots SET status='retired', retired_at=? WHERE bot_id=?").run(new Date().toISOString(), retired.botId);
    const activeBefore = n(
      (rig.controlDb.prepare("SELECT count(*) AS n FROM sf_project_memberships WHERE bot_id=? AND status='active'").get(retired.botId) as any)?.n,
    );
    expect(activeBefore).toBeGreaterThanOrEqual(2);

    const res = okData(
      e.replaceNativePreset(
        { confirmed: true, reason: "preexisting retired residue" },
        "native-preset-replace-script",
        { actorKind: "plugin" },
      ),
      "replace",
    );
    expect(res.preexistingRetiredBotIds).toContain(retired.botId);
    expect(res.preexistingRetiredMembershipsDeactivated).toBe(activeBefore);
    expect(res.preexistingRetiredStreamLeaderHandovers).toBe(1);
    const activeAfter = n(
      (rig.controlDb.prepare("SELECT count(*) AS n FROM sf_project_memberships WHERE bot_id=? AND status='active'").get(retired.botId) as any)?.n,
    );
    expect(activeAfter).toBe(0);
    const roster = okData(e.listProjectMemberships("residue-proj"), "roster");
    expect(roster.some((m) => m.botId === retired.botId)).toBe(false);
    const detail = okData(e.getProjectDetail("residue-proj"), "detail");
    const streamAfter = detail.streams.find((s) => s.streamId === stream.streamId)!;
    expect(streamAfter.leaderBotId).toBe(flagship.botId);
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_streams WHERE leader_bot_id=?").get(retired.botId) as any)?.n)).toBe(0);
    expect(rig.controlDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE unmounted_at IS NULL").get() as any)?.n)).toBe(10);
  }, 90_000);
});

describe("replaceNativePreset — legacy seed identity matching (P2-5)", () => {
  it("deprecates only legacy seed leftovers with seed slug/id identity; a same-named user function is preserved", () => {
    const rig = newRig();
    const e = rig.engine;
    const fx = seedLegacyLike(rig);
    const customAudit = okData(
      e.createFunction(
        {
          slug: "custom-security-audit",
          name: "安全审计",
          summary: "用户自建同名安全审计职能",
          level: "L2",
          status: "published",
          body: "# 用户自建安全审计\n\n这是用户自己创建的业务职能正文。",
          steps: [{ ordinal: 1, title: "自定义步骤", instruction: "执行用户自定义流程", acceptance: "用户自定义验收" }],
        },
        "owner",
      ),
      "custom security-audit",
    );
    okData(e.mountBotFunction(fx.customBots["老张"]!, customAudit.functionId, "用户自建挂载", "owner"), "mount custom");

    const res = okData(
      e.replaceNativePreset(
        { confirmed: true, reason: "legacy identity" },
        "native-preset-replace-script",
        { actorKind: "plugin" },
      ),
      "replace",
    );
    expect([...res.deprecatedLegacyFunctionSlugs].sort()).toEqual(["fn-8b24816e", "fn-a74778c2", "fn-aa03b2d4"]);
    expect(res.deprecatedLegacyFunctionSlugs).not.toContain("custom-security-audit");
    expect(res.preservedBusinessFunctionSlugs).toContain("custom-security-audit");
    const customDetail = okData(e.getFunctionDetail("custom-security-audit"), "custom detail");
    expect(customDetail.status).toBe("published");
    expect(customDetail.functionId).toBe(customAudit.functionId);
    expect(
      n(
        (rig.controlDb
          .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE function_id=? AND unmounted_at IS NULL")
          .get(customAudit.functionId) as any)?.n,
      ),
    ).toBe(0);
    for (const [slug, name] of [
      ["fn-8b24816e", "安全审计"],
      ["fn-a74778c2", "发布与金丝雀"],
      ["fn-aa03b2d4", "交付复盘"],
    ] as const) {
      const legacy = okData(e.getFunctionDetail(slug), slug);
      expect(legacy.name).toBe(name);
      expect(legacy.status).toBe("deprecated");
    }
  }, 90_000);
});

describe("replaceNativePreset — avoid_frozen", () => {
  it("respects an irreversible frozen avoid on the flagship and reports it", () => {
    const rig = newRig();
    const e = rig.engine;
    const oldAvoid = "旧旗舰冻结红线：绝不越权。";
    const flagship = okData(
      e.createBot(
        {
          name: "超级肥鱼",
          scopeKind: "org",
          scopeId: "org:default",
          promptContent: "你是旧版超级肥鱼。",
          whenText: "旧场景",
          expectedText: "旧产出",
          avoidText: oldAvoid,
          owner: "owner",
        },
        "owner",
      ),
      "flagship",
    );
    okData(e.setFlagshipBot(flagship.botId, "owner"), "setFlagshipBot");
    okData(e.freezeAvoid(flagship.botId, "owner"), "freezeAvoid");

    const res = okData(
      e.replaceNativePreset({ confirmed: true, reason: "frozen test" }, "native-preset-replace-script", { actorKind: "plugin" }),
      "replace",
    );
    expect(res.flagshipAvoidFrozen).toBe(true);
    expect(res.avoidFrozenBotIds).toContain(flagship.botId);
    expect(res.flagshipBotId).toBe(flagship.botId);
    expect(res.activeBots).toBe(10);
    const detail = okData(e.getBotDetail(flagship.botId), "flagship detail");
    expect(detail.avoidFrozen).toBe(true);
    expect(detail.currentVersion?.avoidText).toBe(oldAvoid); // frozen old avoid preserved verbatim
    expect(detail.currentVersion?.promptText).toBe(FLAGSHIP_BOT_PROMPT);
    expect(detail.currentVersion?.whenText).toBe(FLAGSHIP_BOT_WHEN);
    expect(detail.currentVersion?.expectedText).toBe(FLAGSHIP_BOT_EXPECTED);
    expect(detail.activeVersion).toBe(2);
  }, 60_000);
});

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; headers: Record<string, string>; body: any; text: string }> {
  const result = { status: 0, headers: {} as Record<string, string>, body: null as any, text: "" };
  const req = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
      return this;
    },
    setHeader(key: string, value: unknown) {
      result.headers[key.toLowerCase()] = String(value);
    },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try {
        result.body = JSON.parse(result.text);
      } catch {
        result.body = null;
      }
      return this;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    off() {
      return this;
    },
  };
  await handler(req, res, peer);
  return result;
}

function functionIdOrSlugCompat(fn: { functionId: string; slug: string }): string {
  return fn.functionId;
}
