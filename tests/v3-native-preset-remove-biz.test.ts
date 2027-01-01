/**
 * Native preset selective non-target function removal (`replaceNativePreset` explicit
 * `removeNonTargetFunctions: true` + `preserveUnmountedFunctionIds` whitelist).
 *
 * Covers:
 *  1. Default mode backward compatibility (no new flags): the 11 non-target business functions
 *     stay in the library with 0 active mounts, the 3 legacy `fn-*` seeds are only marked
 *     `deprecated` (0 physical deletions), total 24 functions.
 *  2. Explicit remove mode + whitelist: exactly 10 active partners / 10 active 1:1 mounts on the
 *     ten target functions; the 5 whitelisted non-target functions keep their exact row /
 *     revisions / steps / status / cases / ops / aliases / samples with 0 active mounts; the other
 *     9 non-target functions (incl. the 3 legacy `fn-*` seeds) are physically deleted together
 *     with every cascaded child row; FK check empty; skills provider never injects the preserved
 *     unmounted `published` functions; memory/corpus bytes + sessions untouched.
 *  3. Negative validation (unknown preserve id / preserve without remove flag / preserve target
 *     id / confirmed false + remove): coded errors with whole-DB SHA unchanged (zero writes).
 *  4. Three-phase idempotency: default -> remove+whitelist -> same remove+whitelist again.
 *  5. Mid-transaction fault injection during the physical delete: whole transaction rolls back
 *     (partially deleted functions/revisions/steps/mounts all restored), FK check 0.
 *  6. Real CLI child-process (`scripts/replace-native-preset.mjs`) guards, recoverable export,
 *     cold snapshots, idempotency and default-mode regression.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import {
  SUPERFISH_SKILL_PROVIDER_NAME,
  type DshSkillCandidate,
  type DshSkillDefinition,
  type DshSkillProviderControl,
} from "../src/host/skills-provider.ts";
import { FACTORY_ROLE_BOTS } from "../src/domain/factory-preset.ts";
import {
  ENGINE_FOR_TOOLS_METHODS,
  createToolsEngineProxy,
} from "../src/domain/engine.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = join(ROOT, "scripts", "replace-native-preset.mjs");
const ACTOR = "native-preset-replace-script";
const ATTR = { actorKind: "plugin" as const };

const WHITELIST_SLUGS = [
  "cdql-live-replay-ops",
  "ai-video-production",
  "general-calibration",
  "ai-manju",
  "ppt-master",
] as const;
const REMOVED_NON_TARGET_SLUGS = [
  "ai",
  "content-planning-method",
  "fn-8536d9c6",
  "fn-8b24816e",
  "fn-926d7f5d",
  "fn-a74778c2",
  "fn-aa03b2d4",
  "legacy-storyboard",
  "ppt",
] as const;
const LEGACY_SEED_SLUGS = ["fn-8b24816e", "fn-a74778c2", "fn-aa03b2d4"] as const;
const BUSINESS_SLUGS = [
  ...WHITELIST_SLUGS,
  "ai",
  "content-planning-method",
  "fn-8536d9c6",
  "fn-926d7f5d",
  "legacy-storyboard",
  "ppt",
] as const;
const TOP_TARGET_SLUGS = [
  "super-agent-pm",
  "prd-writing",
  "architecture-design",
  "code-implementation",
  "test-and-route",
  "independent-review",
] as const;
const ALL_TARGET_SLUGS = [
  "super-agent-pm",
  "prd-writing",
  "experience-design",
  "architecture-design",
  "code-implementation",
  "test-and-route",
  "independent-review",
  "security-audit",
  "release-canary",
  "delivery-retro",
] as const;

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

interface SeedEnv {
  readonly engine: SuperfishRuntimeHandle["engine"];
  readonly storage: any;
  readonly controlDb: DbLike;
}

interface FnIdentity {
  readonly functionId: string;
  readonly slug: string;
  readonly name: string;
  status: string;
}

interface Fixture {
  readonly flagshipId: string;
  readonly oldRoleBots: Record<string, { botId: string; oldName: string }>;
  readonly customBots: Record<string, string>;
  readonly targetOldFnIds: Record<string, string>;
  readonly legacyFnIds: string[];
  readonly business: Record<string, FnIdentity>;
  readonly nonTargetBySlug: Record<string, FnIdentity>;
  readonly whitelistIds: string[];
  readonly whitelistSlugs: string[];
  readonly removedIds: string[];
  readonly removedSlugs: string[];
  readonly nonTargetIds: string[];
  readonly nonTargetSlugs: string[];
  readonly projectId: string;
  readonly streamIds: { live: string; course: string; content: string };
  readonly roomId: string;
  readonly sessionIds: { flagship: string; xiaozhou: string; laozhang: string; pm: string };
}

function newRig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), "sf-native-remove-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }));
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
    memoryAccessRetention: false,
    memoryAccessRetentionIntervalMs: 0,
    corpusBackfillOnBoot: false,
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

function n(value: unknown): number {
  return Number(value ?? 0);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function namesOf(c: ReadonlyArray<{ name: string }>): string[] {
  return c.map((x) => x.name).sort();
}

function scopeOf(sessionId: string): { scope: { id: string } } {
  return { scope: { id: sessionId } };
}

const oldStep = (i: number) => ({
  ordinal: i,
  title: `旧步骤${i}`,
  instruction: `旧步骤${i}的旧说明文字，用于构造历史数据。`,
  acceptance: `旧验收标准${i}`,
});

const FIXTURE_NOW = "2026-12-20T00:00:00.000Z";

function addExtraRevision(
  env: SeedEnv,
  functionId: string,
  revNo: number,
  body: string,
  steps: Array<{ ordinal: number; title: string; instruction: string; acceptance: string }>,
): string {
  const revId = `funcRev_fix_${functionId}_${revNo}`;
  env.controlDb
    .prepare(
      `INSERT INTO sf_function_revisions
         (revision_id, function_id, revision, body, body_hash, steps_hash, status, gates_json, root_cause, why_change,
          prediction_json, observed_json, context_json, utility_json, proposed_by, proposed_at,
          covers_json, does_not_cover_json, boundary_snapshot_at)
       VALUES (?, ?, ?, ?, ?, ?, 'draft', '{}', '', 'fixture historical revision', '{}', '{}', '{}', '{}', 'owner', ?, '[]', '[]', NULL)`,
    )
    .run(revId, functionId, revNo, body, "a".repeat(64), "b".repeat(64), FIXTURE_NOW);
  for (const s of steps) {
    env.controlDb
      .prepare(
        `INSERT INTO sf_function_steps (step_id, revision_id, ordinal, title, instruction, acceptance, evidence_required)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(`step_fix_${revId}_${s.ordinal}`, revId, s.ordinal, s.title, s.instruction, s.acceptance);
  }
  env.controlDb.prepare("UPDATE sf_functions SET revision = MAX(revision, ?) WHERE function_id = ?").run(revNo, functionId);
  return revId;
}

function addFixtureCase(env: SeedEnv, functionId: string, caseId: string, title: string): void {
  env.controlDb
    .prepare(
      `INSERT INTO sf_function_cases
         (case_id, function_id, kind, source_kind, source_ref, title, input_json, expected_behavior, avoid_behavior,
          status, created_by, created_at, updated_at)
       VALUES (?, ?, 'golden', 'manual', '', ?, '{}', '期望行为', '避免行为', 'active', 'owner', ?, ?)`,
    )
    .run(caseId, functionId, title, FIXTURE_NOW, FIXTURE_NOW);
}

function addFixtureAlias(env: SeedEnv, functionId: string, alias: string): void {
  env.controlDb
    .prepare("INSERT INTO sf_function_scope_aliases (alias, function_id, origin, created_at) VALUES (?, ?, 'manual', ?)")
    .run(alias, functionId, FIXTURE_NOW);
}

function addFixtureOp(env: SeedEnv, functionId: string, opId: string, revision: number): void {
  env.controlDb
    .prepare(
      `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
       VALUES (?, ?, 'status', 'owner', ?, '{}', ?)`,
    )
    .run(opId, functionId, revision, FIXTURE_NOW);
}

function addFixtureOutcomeSample(env: SeedEnv, functionId: string, revisionId: string, sampleId: string): void {
  env.controlDb
    .prepare(
      `INSERT INTO sf_function_outcome_samples
         (sample_id, function_id, revision_id, success, note, source, actor_kind, actor_id, execution_id, observed_at, created_at)
       VALUES (?, ?, ?, 1, 'fixture outcome', 'manual', 'human', 'owner', NULL, ?, ?)`,
    )
    .run(sampleId, functionId, revisionId, FIXTURE_NOW, FIXTURE_NOW);
}

function rawMount(
  env: SeedEnv,
  botId: string,
  functionId: string,
  opts: { readonly active?: boolean; readonly at?: string; readonly un?: string } = {},
): void {
  const mountedAt = opts.at ?? "2026-12-06T10:45:00.000Z";
  const active = opts.active === true;
  env.controlDb
    .prepare(
      `INSERT INTO sf_bot_functions (bot_id, function_id, mounted_at, mounted_by, unmounted_at, unmounted_by, note)
       VALUES (?, ?, ?, 'legacy', ?, ?, 'fixture历史挂载')`,
    )
    .run(botId, functionId, mountedAt, active ? null : opts.un ?? "2026-12-17T07:39:00.000Z", active ? null : "legacy");
}

/** Mirror the formal DB shape: 20 functions (6 old targets + 14 non-target) and 13 bots. */
function seedFixture(env: SeedEnv): Fixture {
  const e = env.engine;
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

  // 1. flagship (old persona) + 8 old role bots + 4 custom partners
  const flagship = mkBot({
    name: "超级肥鱼",
    promptContent: "你是旧版超级肥鱼，旧统筹人设。",
    whenText: "旧旗舰场景",
    expectedText: "旧旗舰产出",
    avoidText: "旧旗舰红线",
  });
  okData(e.setFlagshipBot(flagship.botId, "owner"), "setFlagshipBot");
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
  const customBots: Record<string, string> = {};
  for (const name of ["老张", "小周", "阿元", "小李"]) customBots[name] = mkBot({ name }).botId;

  // 2. six old target functions (same shape as the formal DB: the other four target slugs are new)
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
  const targetOldFnIds: Record<string, string> = {
    "super-agent-pm": oldSuper.functionId,
    "prd-writing": oldPrd.functionId,
    "architecture-design": oldArch.functionId,
    "code-implementation": oldCode.functionId,
    "test-and-route": oldTest.functionId,
    "independent-review": oldReview.functionId,
  };

  // 3. three legacy fn-* role seeds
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
  });
  const legacyRetro = mkFn({
    slug: "fn-aa03b2d4",
    name: "交付复盘",
    summary: "旧种子复盘草案。",
    level: "L1",
    status: "draft",
    body: "# 交付复盘\n\n旧版复盘草案正文。",
  });

  // 4. eleven non-target business/calibration functions (5 whitelist + 6 other business)
  const businessDefs: Array<Record<string, unknown>> = [
    {
      slug: "cdql-live-replay-ops",
      name: "cdql 直播录播上架",
      level: "L2",
      status: "published",
      body: "# cdql 直播录播上架\n\n旧版直播录播 SOP 正文（保留白名单）。",
      steps: [1, 2, 3, 4, 5, 6, 7].map(oldStep),
    },
    {
      slug: "ai-video-production",
      name: "AI 漫剧视频生成与提交流程",
      level: "L2",
      status: "review",
      body: "# AI 漫剧视频生成与提交流程\n\n保留白名单正文。",
      steps: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(oldStep),
    },
    { slug: "general-calibration", name: "通用协作偏好校准", level: "L1", status: "draft", body: "# 通用协作偏好校准\n\n保留白名单正文。" },
    { slug: "ai-manju", name: "AI 漫剧专家", level: "L2", status: "published", body: "# AI 漫剧专家\n\n保留白名单业务职能正文。" },
    { slug: "ppt-master", name: "PPT 专家", level: "L2", status: "published", body: "# PPT 专家\n\n保留白名单业务职能正文。" },
    {
      slug: "ai",
      name: "AI漫剧分镜设计",
      level: "L2",
      status: "review",
      body: "# AI漫剧分镜设计\n\n待移除业务职能正文。",
    },
    {
      slug: "content-planning-method",
      name: "内容策划方法论",
      level: "L3",
      status: "published",
      body: "# 内容策划方法论\n\n待移除多步骤业务职能正文。",
      steps: [1, 2, 3, 4, 5].map(oldStep),
    },
    { slug: "fn-8536d9c6", name: "配音指导", level: "L1", status: "draft", body: "# 配音指导\n\n待移除业务职能正文。" },
    { slug: "fn-926d7f5d", name: "选题判断", level: "L2", status: "review", body: "# 选题判断\n\n待移除业务职能正文。" },
    { slug: "legacy-storyboard", name: "传统分镜（旧）", level: "L2", status: "draft", body: "# 传统分镜（旧）\n\n待移除旧业务职能正文。" },
    { slug: "ppt", name: "PPT设计与制作", level: "L3", status: "draft", body: "# PPT设计与制作\n\n待移除业务职能正文。" },
  ];
  const business: Record<string, FnIdentity> = {};
  for (const def of businessDefs) {
    const fn = mkFn(def);
    business[String(def.slug)] = {
      functionId: fn.functionId,
      slug: String(fn.slug),
      name: String(fn.name),
      status: String(fn.status),
    };
  }
  const legacyStoryboardDeprecated = okData(
    e.setFunctionStatus(business["legacy-storyboard"]!.functionId, "deprecated", "owner", "旧资产归档"),
    "deprecate legacy-storyboard",
  );
  business["legacy-storyboard"]!.status = String(legacyStoryboardDeprecated.status);

  // 5. multi-version revisions / steps / cases / ops / aliases / outcome samples (removed + preserved)
  const cpId = business["content-planning-method"]!.functionId;
  const cpRev1 = String(
    (env.controlDb.prepare("SELECT current_revision_id FROM sf_functions WHERE function_id = ?").get(cpId) as any).current_revision_id,
  );
  addExtraRevision(env, cpId, 2, "# 内容策划方法论 v2\n\n多版本正文（待移除）。", [1, 2].map(oldStep));
  addFixtureCase(env, cpId, "case_fix_cp_1", "内容策划黄金案例一");
  addFixtureCase(env, cpId, "case_fix_cp_2", "内容策划黄金案例二");
  addFixtureOp(env, cpId, "op_fix_cp_extra", 2);
  addFixtureOutcomeSample(env, cpId, cpRev1, "sample_fix_cp_1");
  addFixtureAlias(env, cpId, "内容策划旧别名");

  const legacyReleaseId = legacyRelease.functionId;
  addExtraRevision(env, legacyReleaseId, 2, "# 发布与金丝雀 v2\n\n多步骤历史修订。", [1, 2, 3, 4].map(oldStep));
  addFixtureOp(env, legacyReleaseId, "op_fix_release_1", 2);

  const aiVideoId = business["ai-video-production"]!.functionId;
  addExtraRevision(env, aiVideoId, 2, "# AI 漫剧视频生成与提交 v2\n\n保留白名单历史修订。", [1, 2].map(oldStep));
  addFixtureOp(env, aiVideoId, "op_fix_aivideo_1", 2);
  const aiVideoRev1 = String(
    (env.controlDb.prepare("SELECT current_revision_id FROM sf_functions WHERE function_id = ?").get(aiVideoId) as any).current_revision_id,
  );
  addFixtureOutcomeSample(env, aiVideoId, aiVideoRev1, "sample_fix_aivideo_1");

  const aiManjuId = business["ai-manju"]!.functionId;
  addFixtureAlias(env, aiManjuId, "AI漫剧");
  addFixtureCase(env, aiManjuId, "case_fix_manju_1", "AI漫剧黄金案例一");
  addFixtureCase(env, aiManjuId, "case_fix_manju_2", "AI漫剧黄金案例二");
  addFixtureCase(env, aiManjuId, "case_fix_manju_3", "AI漫剧黄金案例三");

  const generalId = business["general-calibration"]!.functionId;
  addFixtureAlias(env, generalId, "general");
  addFixtureAlias(env, generalId, "通用经验");
  addFixtureCase(env, generalId, "case_fix_general_1", "校准黄金案例一");
  addFixtureCase(env, generalId, "case_fix_general_2", "校准黄金案例二");

  const aiId = business["ai"]!.functionId;
  addFixtureAlias(env, aiId, "AI分镜旧别名");
  addFixtureCase(env, aiId, "case_fix_ai_1", "AI漫剧分镜案例");

  // 6. mounts: 10 active on old targets / legacy seeds / cdql + rich historical rows
  const mount = (botId: string, functionId: string, note = "旧挂载") =>
    okData(e.mountBotFunction(botId, functionId, note, "owner"), `mount ${botId} -> ${functionId}`);
  mount(flagship.botId, targetOldFnIds["super-agent-pm"]!);
  mount(oldRoleBots["product-manager"]!.botId, targetOldFnIds["prd-writing"]!);
  mount(oldRoleBots["architect"]!.botId, targetOldFnIds["architecture-design"]!);
  mount(oldRoleBots["engineer"]!.botId, targetOldFnIds["code-implementation"]!);
  mount(oldRoleBots["qa"]!.botId, targetOldFnIds["test-and-route"]!);
  mount(oldRoleBots["reviewer"]!.botId, targetOldFnIds["independent-review"]!);
  rawMount(env, oldRoleBots["security"]!.botId, legacySecurity.functionId, { active: true });
  rawMount(env, oldRoleBots["release"]!.botId, legacyReleaseId, { active: true });
  rawMount(env, oldRoleBots["retro"]!.botId, legacyRetro.functionId, { active: true });
  mount(customBots["小周"]!, business["cdql-live-replay-ops"]!.functionId, "小周 cdql 挂载");
  // preserved non-target history
  rawMount(env, customBots["阿元"]!, aiManjuId);
  rawMount(env, customBots["小李"]!, business["ppt-master"]!.functionId);
  // removed non-target history (including legacy-storyboard deprecated + ai + ppt + fn-8536/926)
  rawMount(env, flagship.botId, cpId);
  rawMount(env, customBots["老张"]!, cpId);
  rawMount(env, customBots["阿元"]!, cpId);
  rawMount(env, flagship.botId, business["ppt"]!.functionId);
  rawMount(env, customBots["小周"]!, business["ppt"]!.functionId);
  rawMount(env, customBots["阿元"]!, aiId);
  rawMount(env, customBots["小李"]!, business["fn-8536d9c6"]!.functionId);
  rawMount(env, customBots["老张"]!, business["fn-926d7f5d"]!.functionId);
  rawMount(env, customBots["阿元"]!, business["legacy-storyboard"]!.functionId);

  // 7. project + streams led by retiring custom partners / reused role partner + memberships
  const project = okData(e.createProject({ key: "legacy-proj", name: "旧项目", type: "mixed" }, "owner"), "createProject");
  const pid = project.projectId;
  env.storage.assignProjectRole({
    projectKey: "legacy-proj",
    botId: flagship.botId,
    role: "pm",
    title: "项目经理",
    assignedBy: "owner",
  });
  const s1 = env.storage.createStream({ projectKey: "legacy-proj", name: "直播运营", actorId: "owner" });
  const s2 = env.storage.createStream({ projectKey: "legacy-proj", name: "课程交付", actorId: "owner" });
  const s3 = env.storage.createStream({ projectKey: "legacy-proj", name: "内容策划", actorId: "owner" });
  env.storage.updateStreamLeader("legacy-proj", s1.streamId, customBots["小周"]!, null);
  env.storage.updateStreamLeader("legacy-proj", s2.streamId, customBots["老张"]!, null);
  env.storage.updateStreamLeader("legacy-proj", s3.streamId, oldRoleBots["product-manager"]!.botId, null);
  env.storage.assignProjectRole({
    projectKey: "legacy-proj",
    botId: customBots["阿元"]!,
    role: "worker",
    streamId: s1.streamId,
    title: "执行成员",
    assignedBy: "owner",
  });
  env.storage.assignProjectRole({
    projectKey: "legacy-proj",
    botId: customBots["小李"]!,
    role: "worker",
    streamId: s2.streamId,
    title: "执行成员",
    assignedBy: "owner",
  });

  // 8. historical sessions (retiring partners' sessions must survive)
  okData(
    e.upsertSession({ host: "dsh", sessionId: "host-legacy-flagship", botId: flagship.botId, projectId: pid, title: "旗舰老会话", status: "active" }),
    "sess1",
  );
  okData(
    e.upsertSession({
      host: "dsh",
      sessionId: "host-legacy-xiaozhou",
      botId: customBots["小周"]!,
      projectId: pid,
      streamId: s1.streamId,
      title: "直播运营会话",
      status: "active",
    }),
    "sess2",
  );
  okData(
    e.upsertSession({
      host: "dsh",
      sessionId: "host-legacy-laozhang",
      botId: customBots["老张"]!,
      projectId: pid,
      streamId: s2.streamId,
      title: "课程交付会话",
      status: "active",
    }),
    "sess3",
  );
  okData(
    e.upsertSession({
      host: "dsh",
      sessionId: "host-legacy-pm",
      botId: oldRoleBots["product-manager"]!.botId,
      projectId: pid,
      streamId: s3.streamId,
      title: "内容策划会话",
      status: "active",
    }),
    "sess4",
  );

  // 9. historical steering messages + memories (memory.sqlite untouched)
  const detail = okData(e.getProjectDetail("legacy-proj"), "project detail");
  const roomId = detail.steeringRoom!.roomId;
  okData(e.postRoomMessage({ roomId, actor: "owner", kind: "status", body: "旧历史消息一：项目启动。" }), "msg1");
  okData(e.postRoomMessage({ roomId, actor: "flagship", kind: "decision", body: "旧历史消息二：决定继续推进。" }), "msg2");
  okData(
    e.writeMemory({
      scopeKind: "bot",
      scopeId: flagship.botId,
      kind: "preference",
      title: "旗舰旧记忆",
      body: "旗舰长期正文",
      createdByKind: "human",
      createdById: "human:owner",
    }),
    "mem1",
  );
  okData(
    e.writeMemory({
      scopeKind: "project",
      scopeId: pid,
      kind: "lesson",
      title: "项目旧记忆",
      body: "项目共享正文",
      createdByKind: "human",
      createdById: "human:owner",
    }),
    "mem2",
  );
  okData(
    e.writeMemory({
      scopeKind: "bot",
      scopeId: customBots["老张"]!,
      kind: "preference",
      title: "老张旧记忆",
      body: "老张的长期正文",
      createdByKind: "human",
      createdById: "human:owner",
    }),
    "mem3",
  );

  const whitelistIds = WHITELIST_SLUGS.map((slug) => business[slug]!.functionId);
  const nonTargetBySlug: Record<string, FnIdentity> = { ...business };
  nonTargetBySlug["fn-8b24816e"] = { functionId: legacySecurity.functionId, slug: legacySecurity.slug, name: legacySecurity.name, status: String(legacySecurity.status) };
  nonTargetBySlug["fn-a74778c2"] = { functionId: legacyRelease.functionId, slug: legacyRelease.slug, name: legacyRelease.name, status: String(legacyRelease.status) };
  nonTargetBySlug["fn-aa03b2d4"] = { functionId: legacyRetro.functionId, slug: legacyRetro.slug, name: legacyRetro.name, status: String(legacyRetro.status) };
  const removedSlugs = ["ai", "content-planning-method", "fn-8536d9c6", "fn-926d7f5d", "legacy-storyboard", "ppt"];
  const removedIds = [
    ...removedSlugs.map((slug) => business[slug]!.functionId),
    legacySecurity.functionId,
    legacyRelease.functionId,
    legacyRetro.functionId,
  ];
  return {
    flagshipId: flagship.botId,
    oldRoleBots,
    customBots,
    targetOldFnIds,
    legacyFnIds: [legacySecurity.functionId, legacyRelease.functionId, legacyRetro.functionId],
    business,
    nonTargetBySlug,
    whitelistIds,
    whitelistSlugs: [...WHITELIST_SLUGS],
    removedIds,
    removedSlugs: [...REMOVED_NON_TARGET_SLUGS],
    nonTargetIds: [...whitelistIds, ...removedIds],
    nonTargetSlugs: [...BUSINESS_SLUGS, ...LEGACY_SEED_SLUGS],
    projectId: pid,
    streamIds: { live: s1.streamId, course: s2.streamId, content: s3.streamId },
    roomId,
    sessionIds: {
      flagship: "host-legacy-flagship",
      xiaozhou: "host-legacy-xiaozhou",
      laozhang: "host-legacy-laozhang",
      pm: "host-legacy-pm",
    },
  };
}

/** Complete per-function snapshot: row + every child row (mount history excluded when asked). */
function functionSnapshot(rig: Rig, functionId: string, opts: { readonly includeMounts?: boolean } = {}): string {
  const row = rig.controlDb.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionId) as Record<string, unknown>;
  const revisions = rig.controlDb.prepare("SELECT * FROM sf_function_revisions WHERE function_id = ? ORDER BY revision ASC").all(functionId);
  const steps = rig.controlDb
    .prepare(
      `SELECT s.* FROM sf_function_steps s JOIN sf_function_revisions r ON r.revision_id = s.revision_id
        WHERE r.function_id = ? ORDER BY s.revision_id ASC, s.ordinal ASC`,
    )
    .all(functionId);
  const cases = rig.controlDb.prepare("SELECT * FROM sf_function_cases WHERE function_id = ? ORDER BY case_id ASC").all(functionId);
  const ops = rig.controlDb.prepare("SELECT * FROM sf_function_ops WHERE function_id = ? ORDER BY op_id ASC").all(functionId);
  const relations = rig.controlDb
    .prepare("SELECT * FROM sf_function_relations WHERE from_id = ? OR to_id = ? ORDER BY from_id ASC, rel ASC, to_id ASC")
    .all(functionId, functionId);
  const aliases = rig.controlDb.prepare("SELECT * FROM sf_function_scope_aliases WHERE function_id = ? ORDER BY alias ASC").all(functionId);
  const samples = rig.controlDb
    .prepare("SELECT * FROM sf_function_outcome_samples WHERE function_id = ? ORDER BY sample_id ASC")
    .all(functionId);
  const mounts =
    opts.includeMounts === true
      ? rig.controlDb
          .prepare("SELECT * FROM sf_bot_functions WHERE function_id = ? ORDER BY bot_id ASC, mounted_at ASC")
          .all(functionId)
      : [];
  return JSON.stringify({ row, revisions, steps, cases, ops, relations, aliases, samples, mounts });
}

const SNAPSHOT_TABLES = [
  "sf_bots",
  "sf_bot_versions",
  "sf_bot_functions",
  "sf_functions",
  "sf_function_revisions",
  "sf_function_steps",
  "sf_function_ops",
  "sf_function_relations",
  "sf_function_cases",
  "sf_function_scope_aliases",
  "sf_function_outcome_samples",
  "sf_project_memberships",
  "sf_streams",
  "sf_projects",
  "sf_sessions",
  "sf_room_messages",
  "sf_settings_kv",
  "sf_docs",
  "sf_events",
  "sf_audit",
] as const;

function tableSnapshot(rig: Rig): string {
  const out: Record<string, unknown> = {};
  for (const table of SNAPSHOT_TABLES) out[table] = rig.controlDb.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  out["memory"] = rig.memoryDb
    .prepare("SELECT entry_id, scope_kind, scope_id, kind, title, body, status FROM mem_entries ORDER BY entry_id")
    .all();
  return JSON.stringify(out);
}

function convergedSnapshot(rig: Rig): string {
  const bots = rig.controlDb
    .prepare("SELECT bot_id, name, role_key, scope_id, status, is_flagship, active_version, avoid_frozen, retired_at FROM sf_bots ORDER BY bot_id")
    .all();
  const versions = rig.controlDb
    .prepare("SELECT bot_id, version, prompt_doc_id, when_text, expected_text, avoid_text, avoid_frozen FROM sf_bot_versions ORDER BY bot_id, version")
    .all();
  const fns = rig.controlDb
    .prepare("SELECT function_id, slug, name, summary, level, status, revision, current_revision_id, covers_json, does_not_cover_json, updated_at FROM sf_functions ORDER BY slug")
    .all();
  const revs = rig.controlDb
    .prepare("SELECT revision_id, function_id, revision, status, body, body_hash, steps_hash, context_json, gates_json, prediction_json, observed_json FROM sf_function_revisions ORDER BY function_id, revision")
    .all();
  const steps = rig.controlDb
    .prepare("SELECT step_id, revision_id, ordinal, title, instruction, acceptance, evidence_required FROM sf_function_steps ORDER BY revision_id, ordinal")
    .all();
  const ops = rig.controlDb
    .prepare("SELECT op_id, function_id, op, actor, revision, payload_json, at FROM sf_function_ops ORDER BY op_id")
    .all();
  const cases = rig.controlDb.prepare("SELECT * FROM sf_function_cases ORDER BY case_id").all();
  const aliases = rig.controlDb.prepare("SELECT * FROM sf_function_scope_aliases ORDER BY alias, function_id").all();
  const samples = rig.controlDb.prepare("SELECT * FROM sf_function_outcome_samples ORDER BY sample_id").all();
  const mounts = rig.controlDb
    .prepare("SELECT bot_id, function_id, mounted_by, note, unmounted_at FROM sf_bot_functions ORDER BY bot_id, function_id, mounted_at")
    .all();
  const memberships = rig.controlDb
    .prepare("SELECT membership_id, project_id, stream_id, bot_id, role, status, session_uid, title FROM sf_project_memberships ORDER BY membership_id")
    .all();
  const streams = rig.controlDb.prepare("SELECT stream_id, leader_bot_id, leader_session_uid FROM sf_streams ORDER BY stream_id").all();
  const markerRow = rig.controlDb.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'factory_preset_v1'").get() as Record<string, unknown>;
  const defaultBotRow = rig.controlDb.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'default_bot'").get() as Record<string, unknown>;
  const m = JSON.parse(String(markerRow.value_json)) as Record<string, unknown>;
  return JSON.stringify({
    bots,
    versions,
    fns,
    revs,
    steps,
    ops,
    cases,
    aliases,
    samples,
    mounts,
    memberships,
    streams,
    defaultBot: defaultBotRow ? JSON.parse(String(defaultBotRow.value_json)) : null,
    marker: {
      version: m.version,
      appliedAt: m.appliedAt,
      replacedAt: m.replacedAt,
      mode: m.mode,
      bots: m.bots,
      activeMounts: m.activeMounts,
      functionsPublished: m.functionsPublished,
      functionsDraft: m.functionsDraft,
      replacedBy: m.replacedBy,
    },
  });
}

function activeMountCount(rig: Rig): number {
  return n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE unmounted_at IS NULL").get() as any)?.n);
}

function functionCount(rig: Rig): number {
  return n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_functions").get() as any)?.n);
}

function personaFiles(dataDir: string): string[] {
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

describe("replaceNativePreset — default mode is non-destructive (backward compatible)", () => {
  it("keeps the 11 non-target business functions in the library at 0 mounts and only deprecates the 3 legacy fn-* seeds", () => {
    const rig = newRig();
    const fx = seedFixture(rig);
    expect(functionCount(rig)).toBe(20);
    const beforeBusiness = Object.fromEntries(
      BUSINESS_SLUGS.map((slug) => [slug, functionSnapshot(rig, fx.business[slug]!.functionId)]),
    );
    const res = okData(
      rig.engine.replaceNativePreset({ confirmed: true, reason: "default mode regression" }, ACTOR, ATTR),
      "default replace",
    );
    expect(res.changed).toBe(true);
    expect(res.alreadyReplaced).toBe(false);
    expect(res.activeBots).toBe(10);
    expect(res.activeMounts).toBe(10);
    // New result fields are present and neutral in default mode.
    expect(res.removeNonTargetFunctions).toBe(false);
    expect(res.preservedUnmountedFunctionIds).toEqual([]);
    expect(res.removedNonTargetFunctionIds).toEqual([]);
    expect(res.removedNonTargetFunctions).toEqual([]);
    // Legacy behavior: 3 fn-* seeds deprecated (present), 11 business functions preserved untouched.
    expect([...res.deprecatedLegacyFunctionSlugs].sort()).toEqual([...LEGACY_SEED_SLUGS].sort());
    expect([...res.preservedBusinessFunctionSlugs].sort()).toEqual([...BUSINESS_SLUGS].sort());
    expect(functionCount(rig)).toBe(24); // 20 before + 4 newly created target slugs
    const presentIds = new Set(
      (rig.controlDb.prepare("SELECT function_id FROM sf_functions").all() as Array<Record<string, unknown>>).map((r) => String(r.function_id)),
    );
    for (const id of fx.nonTargetIds) expect(presentIds.has(id)).toBe(true);
    for (const slug of BUSINESS_SLUGS) {
      const info = fx.business[slug]!;
      expect(functionSnapshot(rig, info.functionId), `business ${slug} untouched`).toBe(beforeBusiness[slug]);
      const active = rig.controlDb
        .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL")
        .get(info.functionId) as Record<string, unknown>;
      expect(n(active.n)).toBe(0);
    }
    for (const id of fx.legacyFnIds) {
      const row = rig.controlDb.prepare("SELECT status FROM sf_functions WHERE function_id = ?").get(id) as Record<string, unknown>;
      expect(String(row.status)).toBe("deprecated");
      const active = rig.controlDb
        .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL")
        .get(id) as Record<string, unknown>;
      expect(n(active.n)).toBe(0);
    }
    // 10 targets present by slug, 10 active agent partners, 10 active mounts.
    const targetRows = rig.controlDb.prepare("SELECT slug FROM sf_functions").all() as Array<Record<string, unknown>>;
    const slugSet = new Set(targetRows.map((r) => String(r.slug)));
    for (const slug of ALL_TARGET_SLUGS) expect(slugSet.has(slug)).toBe(true);
    expect(
      n(
        (rig.controlDb
          .prepare("SELECT count(*) AS n FROM sf_bots WHERE kind = 'agent' AND status = 'active' AND retired_at IS NULL")
          .get() as any)?.n,
      ),
    ).toBe(10);
    expect(activeMountCount(rig)).toBe(10);
    // No physical deletion: all 14 non-target ids still have child rows (legacy 3 have create ops).
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_revisions WHERE function_id = ?").get(fx.removedIds[1]!) as any)?.n)).toBe(2);
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_cases WHERE function_id = ?").get(fx.removedIds[1]!) as any)?.n)).toBe(2);
    expect(rig.controlDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  }, 120_000);
});

describe("replaceNativePreset — explicit remove mode with preserve whitelist", () => {
  it("remove mode without a whitelist deletes every non-target function (target 10 remain)", () => {
    const rig = newRig();
    const fx = seedFixture(rig);
    const res = okData(
      rig.engine.replaceNativePreset(
        { confirmed: true, reason: "remove all non-target", removeNonTargetFunctions: true },
        ACTOR,
        ATTR,
      ),
      "remove without whitelist",
    );
    expect(res.removeNonTargetFunctions).toBe(true);
    expect(res.preservedUnmountedFunctionIds).toEqual([]);
    expect(res.preservedBusinessFunctionSlugs).toEqual([]);
    expect([...res.removedNonTargetFunctionIds].sort()).toEqual([...fx.nonTargetIds].sort());
    expect([...res.removedNonTargetFunctionIds].sort()).toEqual([...fx.removedIds, ...fx.whitelistIds].sort());
    expect(res.deprecatedLegacyFunctionSlugs).toEqual([]);
    expect(functionCount(rig)).toBe(10);
    expect(activeMountCount(rig)).toBe(10);
    expect(rig.controlDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    for (const id of fx.nonTargetIds) {
      expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_functions WHERE function_id = ?").get(id) as any)?.n)).toBe(0);
    }
  }, 90_000);

  it("physically removes exactly the non-whitelisted non-target functions, preserves whitelist rows untouched at 0 mounts, and isolates skills", async () => {
    const rig = newRig();
    const fx = seedFixture(rig);
    const whitelistIds = [...fx.whitelistIds].sort();
    const removedIds = [...fx.removedIds].sort();

    const beforeWhitelist = Object.fromEntries(
      fx.whitelistIds.map((id) => [id, functionSnapshot(rig, id)]),
    );
    const beforeWhitelistRows = Object.fromEntries(
      fx.whitelistIds.map((id) => [
        id,
        rig.controlDb.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(id) as Record<string, unknown>,
      ]),
    );
    const beforeRemoved = Object.fromEntries(
      fx.removedIds.map((id) => [
        id,
        {
          row: rig.controlDb.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(id) as Record<string, unknown>,
          revisions: n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_revisions WHERE function_id = ?").get(id) as any)?.n),
          steps: n(
            (rig.controlDb
              .prepare(
                "SELECT count(*) AS n FROM sf_function_steps s JOIN sf_function_revisions r ON r.revision_id = s.revision_id WHERE r.function_id = ?",
              )
              .get(id) as any)?.n,
          ),
          cases: n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_cases WHERE function_id = ?").get(id) as any)?.n),
          ops: n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_ops WHERE function_id = ?").get(id) as any)?.n),
          mounts: n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE function_id = ?").get(id) as any)?.n),
        },
      ]),
    );
    // Sanity: the fixture really has multi-version / multi-step / cases / ops / mounts on to-be-removed rows.
    expect(beforeRemoved[fx.business["content-planning-method"]!.functionId]!.revisions).toBe(2);
    expect(beforeRemoved[fx.business["content-planning-method"]!.functionId]!.steps).toBe(7);
    expect(beforeRemoved[fx.business["content-planning-method"]!.functionId]!.cases).toBe(2);
    expect(beforeRemoved[fx.nonTargetBySlug["fn-a74778c2"]!.functionId]!.steps).toBe(4);
    expect(beforeRemoved[fx.nonTargetBySlug["fn-a74778c2"]!.functionId]!.ops).toBeGreaterThanOrEqual(2);
    expect(activeMountCount(rig)).toBe(10);

    const memoryShaBefore = sha256File(join(rig.dir, "memory.sqlite"));
    const corpusShaBefore = sha256File(join(rig.dir, "corpus.sqlite"));
    const sessionsBefore = JSON.stringify(
      rig.controlDb.prepare("SELECT * FROM sf_sessions ORDER BY session_uid").all(),
    );
    const sessionCountBefore = n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_sessions").get() as any)?.n);
    expect(sessionCountBefore).toBeGreaterThanOrEqual(4);

    const res = okData(
      rig.engine.replaceNativePreset(
        {
          confirmed: true,
          reason: "remove non-target biz functions",
          removeNonTargetFunctions: true,
          preserveUnmountedFunctionIds: fx.whitelistIds,
        },
        ACTOR,
        ATTR,
      ),
      "remove+preserve replace",
    );
    expect(res.changed).toBe(true);
    expect(res.alreadyReplaced).toBe(false);
    expect(res.removeNonTargetFunctions).toBe(true);
    expect([...res.preservedUnmountedFunctionIds].sort()).toEqual(whitelistIds);
    expect([...res.removedNonTargetFunctionIds].sort()).toEqual(removedIds);
    expect([...res.preservedBusinessFunctionSlugs].sort()).toEqual([...fx.whitelistSlugs].sort());
    expect(res.deprecatedLegacyFunctions).toEqual([]);
    expect(res.deprecatedLegacyFunctionSlugs).toEqual([]);
    const removedById = Object.fromEntries(res.removedNonTargetFunctions.map((f) => [f.functionId, f]));
    expect([...res.removedNonTargetFunctions.map((f) => f.functionId)].sort()).toEqual(removedIds);
    for (const id of fx.removedIds) {
      const before = beforeRemoved[id]!.row;
      expect(removedById[id]).toMatchObject({
        functionId: id,
        slug: String(before.slug),
        name: String(before.name),
        status: String(before.status),
      });
    }

    // ── active partners / mounts invariant: exactly 10 active bots, 10 active 1:1 target mounts ──
    const activeAgentBots = rig.controlDb
      .prepare("SELECT bot_id FROM sf_bots WHERE kind = 'agent' AND status = 'active' AND retired_at IS NULL")
      .all() as Array<Record<string, unknown>>;
    expect(activeAgentBots).toHaveLength(10);
    expect(activeMountCount(rig)).toBe(10);
    const targetIdSet = new Set(res.functions.map((f) => f.functionId));
    expect(res.functions).toHaveLength(10);
    expect([...targetIdSet].sort()).toEqual(
      (rig.controlDb
        .prepare(`SELECT function_id FROM sf_functions WHERE slug IN (${ALL_TARGET_SLUGS.map(() => "?").join(",")})`)
        .all(...ALL_TARGET_SLUGS) as Array<Record<string, unknown>>)
        .map((r) => String(r.function_id))
        .sort(),
    );
    for (const bot of activeAgentBots) {
      const mounts = rig.controlDb
        .prepare("SELECT function_id FROM sf_bot_functions WHERE bot_id = ? AND unmounted_at IS NULL")
        .all(bot.bot_id) as Array<Record<string, unknown>>;
      expect(mounts).toHaveLength(1);
      expect(targetIdSet.has(String(mounts[0]!.function_id))).toBe(true);
    }
    // target functions: 10 present, each with current revision + steps intact (7 published / 3 unpublished)
    expect(res.functionsPublished).toBe(7);
    expect(res.functionsUnpublished).toBe(3);
    for (const f of res.functions) {
      const row = rig.controlDb.prepare("SELECT current_revision_id, status FROM sf_functions WHERE function_id = ?").get(f.functionId) as Record<string, unknown>;
      expect(row.current_revision_id).toBeTruthy();
      expect(String(row.status)).toBe(f.status);
      const revStepCount = n(
        (rig.controlDb
          .prepare("SELECT count(*) AS n FROM sf_function_steps WHERE revision_id = ?")
          .get(String(row.current_revision_id)) as any)?.n,
      );
      expect(revStepCount).toBe(f.stepCount);
      expect(revStepCount).toBeGreaterThan(0);
    }

    // ── whitelist 5: rows/children byte-identical, 0 active mounts, former cdql mount unmounted via formal path ──
    for (const id of fx.whitelistIds) {
      expect(functionSnapshot(rig, id), `whitelist ${id} untouched`).toBe(beforeWhitelist[id]);
      const row = rig.controlDb.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(id) as Record<string, unknown>;
      expect(String(row.name)).toBe(String(beforeWhitelistRows[id]!.name));
      expect(String(row.slug)).toBe(String(beforeWhitelistRows[id]!.slug));
      expect(String(row.status)).toBe(String(beforeWhitelistRows[id]!.status));
      expect(String(row.current_revision_id)).toBe(String(beforeWhitelistRows[id]!.current_revision_id));
      const active = rig.controlDb
        .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL")
        .get(id) as Record<string, unknown>;
      expect(n(active.n)).toBe(0);
    }
    // cdql's former active mount on 小周 is unmounted (row kept as history, unmounted_at set)
    const cdqlId = fx.business["cdql-live-replay-ops"]!.functionId;
    const cdqlMounts = rig.controlDb
      .prepare("SELECT bot_id, mounted_at, unmounted_at, unmounted_by FROM sf_bot_functions WHERE function_id = ? ORDER BY mounted_at ASC")
      .all(cdqlId) as Array<Record<string, unknown>>;
    expect(cdqlMounts).toHaveLength(1);
    expect(String(cdqlMounts[0]!.bot_id)).toBe(fx.customBots["小周"]!);
    expect(cdqlMounts[0]!.unmounted_at).toBeTruthy();
    expect(cdqlMounts[0]!.unmounted_by).toBe(ACTOR);
    // the preserved published/whitelist functions kept their original status (no deprecated forced)
    const statusBySlug = Object.fromEntries(
      fx.whitelistSlugs.map((slug) => [
        slug,
        String((rig.controlDb.prepare("SELECT status FROM sf_functions WHERE function_id = ?").get(fx.business[slug]!.functionId) as any).status),
      ]),
    );
    expect(statusBySlug).toEqual({
      "cdql-live-replay-ops": "published",
      "ai-video-production": "review",
      "general-calibration": "draft",
      "ai-manju": "published",
      "ppt-master": "published",
    });

    // ── removed 9: zero rows in sf_functions and every child table ──
    for (const id of fx.removedIds) {
      expect(
        rig.controlDb.prepare("SELECT count(*) AS n FROM sf_functions WHERE function_id = ?").get(id),
      ).toMatchObject({ n: 0 });
      for (const [table, col] of [
        ["sf_function_revisions", "function_id"],
        ["sf_function_ops", "function_id"],
        ["sf_function_cases", "function_id"],
        ["sf_bot_functions", "function_id"],
        ["sf_function_scope_aliases", "function_id"],
        ["sf_function_outcome_samples", "function_id"],
      ] as const) {
        expect(n((rig.controlDb.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${col} = ?`).get(id) as any)?.n)).toBe(0);
      }
      expect(
        n(
          (rig.controlDb
            .prepare(
              "SELECT count(*) AS n FROM sf_function_steps s JOIN sf_function_revisions r ON r.revision_id = s.revision_id WHERE r.function_id = ?",
            )
            .get(id) as any)?.n,
        ),
      ).toBe(0);
      expect(
        n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_relations WHERE from_id = ? OR to_id = ?").get(id, id) as any)?.n),
      ).toBe(0);
    }
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_functions").get() as any)?.n)).toBe(15);
    // hard proof: FK check empty + zero orphan child rows anywhere
    expect(rig.controlDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const qc = rig.controlDb.prepare("PRAGMA quick_check").all() as Array<Record<string, unknown>>;
    expect(String(Object.values(qc[0] as Record<string, unknown>)[0])).toBe("ok");
    for (const sql of [
      "SELECT count(*) AS n FROM sf_function_revisions r LEFT JOIN sf_functions f ON f.function_id = r.function_id WHERE f.function_id IS NULL",
      "SELECT count(*) AS n FROM sf_function_steps s LEFT JOIN sf_function_revisions r ON r.revision_id = s.revision_id WHERE r.revision_id IS NULL",
      "SELECT count(*) AS n FROM sf_function_ops o LEFT JOIN sf_functions f ON f.function_id = o.function_id WHERE f.function_id IS NULL",
      "SELECT count(*) AS n FROM sf_function_cases c LEFT JOIN sf_functions f ON f.function_id = c.function_id WHERE f.function_id IS NULL",
      "SELECT count(*) AS n FROM sf_bot_functions bf LEFT JOIN sf_functions f ON f.function_id = bf.function_id WHERE f.function_id IS NULL",
      "SELECT count(*) AS n FROM sf_function_scope_aliases a LEFT JOIN sf_functions f ON f.function_id = a.function_id WHERE f.function_id IS NULL",
      "SELECT count(*) AS n FROM sf_function_outcome_samples s LEFT JOIN sf_functions f ON f.function_id = s.function_id WHERE f.function_id IS NULL",
      "SELECT count(*) AS n FROM sf_function_relations r LEFT JOIN sf_functions f ON f.function_id = r.from_id WHERE f.function_id IS NULL",
      "SELECT count(*) AS n FROM sf_function_relations r LEFT JOIN sf_functions f ON f.function_id = r.to_id WHERE f.function_id IS NULL",
    ]) {
      expect(n((rig.controlDb.prepare(sql).get() as any)?.n), sql).toBe(0);
    }
    // preserved child rows still exist (e.g. ai-manju cases/aliases, ai-video revisions/steps, general cases/aliases)
    expect(
      n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_cases WHERE function_id = ?").get(fx.business["ai-manju"]!.functionId) as any)?.n),
    ).toBe(3);
    expect(
      n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_scope_aliases WHERE function_id = ?").get(fx.business["general-calibration"]!.functionId) as any)?.n),
    ).toBe(2);
    expect(
      n(
        (rig.controlDb
          .prepare(
            "SELECT count(*) AS n FROM sf_function_steps s JOIN sf_function_revisions r ON r.revision_id = s.revision_id WHERE r.function_id = ?",
          )
          .get(fx.business["ai-video-production"]!.functionId) as any)?.n,
      ),
    ).toBe(11);

    // ── untouched volumes / history ──
    expect(sha256File(join(rig.dir, "memory.sqlite"))).toBe(memoryShaBefore);
    expect(sha256File(join(rig.dir, "corpus.sqlite"))).toBe(corpusShaBefore);
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_sessions").get() as any)?.n)).toBe(sessionCountBefore);
    expect(JSON.stringify(rig.controlDb.prepare("SELECT * FROM sf_sessions ORDER BY session_uid").all())).toBe(sessionsBefore);

    // ── skills provider: only each partner's own active+published mount; preserved unmounted published never injected ──
    const sessionsByRole: Record<string, string> = {};
    const bindRoleSession = (roleKey: string, botId: string) => {
      const sessionId = `host-skill-${roleKey}`;
      okData(rig.engine.upsertSession({ host: "dsh", sessionId, botId, title: `技能检查 ${roleKey}`, status: "active" }), `bind ${roleKey}`);
      sessionsByRole[roleKey] = sessionId;
    };
    bindRoleSession("flagship", res.flagshipBotId);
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
    // Former custom partner sessions see nothing: cdql was unmounted from 小周, 老张's function was removed.
    expect(await rig.provider.list(scopeOf(fx.sessionIds.xiaozhou))).toEqual([]);
    expect(await rig.provider.list(scopeOf(fx.sessionIds.laozhang))).toEqual([]);
    // Even a direct get by name/locator for the preserved published unmounted functions must be undefined.
    for (const slug of ["cdql-live-replay-ops", "ai-manju", "ppt-master"]) {
      const id = fx.business[slug]!.functionId;
      const cand = {
        name: slug,
        locator: { functionId: id },
        provider: SUPERFISH_SKILL_PROVIDER_NAME,
      } as DshSkillCandidate;
      for (const roleKey of ["flagship", "product-manager", "reviewer"]) {
        expect(await rig.provider.get(cand, scopeOf(sessionsByRole[roleKey]!)), `${slug} not visible to ${roleKey}`).toBeUndefined();
      }
      expect(await rig.provider.get(cand, scopeOf(fx.sessionIds.xiaozhou))).toBeUndefined();
    }

    // ── tool-surface isolation unchanged ──
    expect((ENGINE_FOR_TOOLS_METHODS as readonly string[]).includes("replaceNativePreset")).toBe(false);
    const toolsProxy = createToolsEngineProxy(rig.engine);
    expect(() => (toolsProxy as any).replaceNativePreset).toThrow(/ENGINE_SCOPE_VIOLATION/);
  }, 120_000);
});

describe("replaceNativePreset — remove-mode parameter validation (zero writes)", () => {
  it("rejects unknown preserve ids, preserve without the remove flag, target overlap and missing confirmation before any write", () => {
    const rig = newRig();
    const fx = seedFixture(rig);
    const hashesBefore = {
      control: sha256File(join(rig.dir, "control.sqlite")),
      memory: sha256File(join(rig.dir, "memory.sqlite")),
      corpus: sha256File(join(rig.dir, "corpus.sqlite")),
    };
    const tableBefore = sha256(tableSnapshot(rig));
    const cases: Array<{ label: string; input: unknown; code: string; contains?: string[] }> = [
      {
        label: "unknown preserve id",
        input: {
          confirmed: true,
          removeNonTargetFunctions: true,
          preserveUnmountedFunctionIds: [fx.whitelistIds[0]!, "fn_does_not_exist_a", "fn_does_not_exist_b"],
        },
        code: "NATIVE_PRESET_PRESERVE_ID_NOT_FOUND",
        contains: ["fn_does_not_exist_a", "fn_does_not_exist_b"],
      },
      {
        label: "preserve without remove flag",
        input: { confirmed: true, preserveUnmountedFunctionIds: [fx.whitelistIds[0]!] },
        code: "NATIVE_PRESET_PRESERVE_REQUIRES_REMOVE_FLAG",
      },
      {
        label: "preserve target function (flagship super-agent-pm)",
        input: {
          confirmed: true,
          removeNonTargetFunctions: true,
          preserveUnmountedFunctionIds: [fx.targetOldFnIds["super-agent-pm"]!],
        },
        code: "NATIVE_PRESET_PRESERVE_OVERLAPS_TARGET",
      },
      {
        label: "preserve target function (prd-writing)",
        input: {
          confirmed: true,
          removeNonTargetFunctions: true,
          preserveUnmountedFunctionIds: [fx.whitelistIds[0]!, fx.targetOldFnIds["prd-writing"]!],
        },
        code: "NATIVE_PRESET_PRESERVE_OVERLAPS_TARGET",
      },
      {
        label: "confirmed false with remove flag",
        input: { confirmed: false, removeNonTargetFunctions: true },
        code: "NATIVE_PRESET_RESET_CONFIRM_REQUIRED",
      },
      {
        label: "non-boolean remove flag",
        input: { confirmed: true, removeNonTargetFunctions: "true", preserveUnmountedFunctionIds: [fx.whitelistIds[0]!] },
        code: "NATIVE_PRESET_INVALID",
      },
      {
        label: "empty preserve element",
        input: { confirmed: true, removeNonTargetFunctions: true, preserveUnmountedFunctionIds: ["  "] },
        code: "NATIVE_PRESET_INVALID",
      },
    ];
    for (const c of cases) {
      const res = rig.engine.replaceNativePreset(c.input as never, ACTOR, ATTR);
      expect(res.ok, c.label).toBe(false);
      if (!res.ok) {
        expect(res.code, c.label).toBe(c.code);
        for (const part of c.contains ?? []) expect(String(res.message), c.label).toContain(part);
      }
      expect(sha256File(join(rig.dir, "control.sqlite")), `${c.label} control sha`).toBe(hashesBefore.control);
      expect(sha256File(join(rig.dir, "memory.sqlite")), `${c.label} memory sha`).toBe(hashesBefore.memory);
      expect(sha256File(join(rig.dir, "corpus.sqlite")), `${c.label} corpus sha`).toBe(hashesBefore.corpus);
      expect(sha256(tableSnapshot(rig)), `${c.label} table snapshot`).toBe(tableBefore);
      expect(functionCount(rig)).toBe(20);
      expect(activeMountCount(rig)).toBe(10);
    }
  }, 90_000);
});

describe("replaceNativePreset — three-phase idempotency", () => {
  it("default -> remove+whitelist -> same remove+whitelist again converges and is byte-identical on the third call", () => {
    const rig = newRig();
    const fx = seedFixture(rig);
    const params = {
      confirmed: true as const,
      removeNonTargetFunctions: true as const,
      preserveUnmountedFunctionIds: [...fx.whitelistIds],
    };
    // phase 1: default mode keeps all 14 non-target rows
    const p1 = okData(rig.engine.replaceNativePreset({ confirmed: true, reason: "phase1 default" }, ACTOR, ATTR), "phase1");
    expect(p1.changed).toBe(true);
    expect(p1.alreadyReplaced).toBe(false);
    expect(p1.removedNonTargetFunctionIds).toEqual([]);
    expect(functionCount(rig)).toBe(24);
    const legacyDeprecatedNow = rig.controlDb
      .prepare(`SELECT count(*) AS n FROM sf_functions WHERE status = 'deprecated' AND function_id IN (${fx.legacyFnIds.map(() => "?").join(",")})`)
      .get(...fx.legacyFnIds) as Record<string, unknown>;
    expect(n(legacyDeprecatedNow.n)).toBe(3);

    // phase 2: explicit remove + whitelist completes the cleanup in one atomic pass
    const p2 = okData(rig.engine.replaceNativePreset({ ...params, reason: "phase2 remove" }, ACTOR, ATTR), "phase2");
    expect(p2.changed).toBe(true);
    expect(p2.alreadyReplaced).toBe(false);
    expect(p2.removeNonTargetFunctions).toBe(true);
    expect([...p2.removedNonTargetFunctionIds].sort()).toEqual([...fx.removedIds].sort());
    expect([...p2.preservedUnmountedFunctionIds].sort()).toEqual([...fx.whitelistIds].sort());
    expect(functionCount(rig)).toBe(15);
    expect(activeMountCount(rig)).toBe(10);
    const snapshotAfter2 = sha256(convergedSnapshot(rig));
    const opCountAfter2 = n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_ops").get() as any)?.n);
    const revCountAfter2 = n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_revisions").get() as any)?.n);
    const mountRowsAfter2 = n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_bot_functions").get() as any)?.n);
    const eventCountAfter2 = n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_events").get() as any)?.n);
    const auditCountAfter2 = n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_audit").get() as any)?.n);

    // phase 3: same params again must be a converged no-op (no revisions/ops/mounts/data changes)
    const p3 = okData(rig.engine.replaceNativePreset({ ...params, reason: "phase3 idempotent" }, ACTOR, ATTR), "phase3");
    expect(p3.changed).toBe(false);
    expect(p3.alreadyReplaced).toBe(true);
    expect(p3.removeNonTargetFunctions).toBe(true);
    expect(p3.removedNonTargetFunctionIds).toEqual([]);
    expect(p3.removedNonTargetFunctions).toEqual([]);
    expect([...p3.preservedUnmountedFunctionIds].sort()).toEqual([...fx.whitelistIds].sort());
    expect(p3.replacedAt).toBe(p2.replacedAt);
    expect([...p3.preservedBusinessFunctionSlugs].sort()).toEqual([...fx.whitelistSlugs].sort());
    expect(p3.deprecatedLegacyFunctionSlugs).toEqual([]);
    expect(functionCount(rig)).toBe(15);
    expect(activeMountCount(rig)).toBe(10);
    expect(sha256(convergedSnapshot(rig))).toBe(snapshotAfter2);
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_ops").get() as any)?.n)).toBe(opCountAfter2);
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_function_revisions").get() as any)?.n)).toBe(revCountAfter2);
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_bot_functions").get() as any)?.n)).toBe(mountRowsAfter2);
    // Existing idempotency convention: each call still appends exactly one trace event + one audit row (changed=false).
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_events").get() as any)?.n)).toBe(eventCountAfter2 + 1);
    expect(n((rig.controlDb.prepare("SELECT count(*) AS n FROM sf_audit").get() as any)?.n)).toBe(auditCountAfter2 + 1);
    expect(rig.controlDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  }, 120_000);
});

describe("replaceNativePreset — mid-transaction fault injection rolls the whole replacement back", () => {
  it("restores the partially deleted functions, their revisions/steps/cases/ops/mounts and the whitelist unmount when the delete throws", () => {
    const rig = newRig();
    const fx = seedFixture(rig);
    const storage = rig.storage as any;
    const beforeHash = sha256(tableSnapshot(rig));
    const filesBefore = personaFiles(rig.dir);
    const beforeCpSnapshot = functionSnapshot(rig, fx.business["content-planning-method"]!.functionId, { includeMounts: true });
    const beforeReleaseSnapshot = functionSnapshot(rig, fx.nonTargetBySlug["fn-a74778c2"]!.functionId, { includeMounts: true });
    const beforeCdqlSnapshot = functionSnapshot(rig, fx.business["cdql-live-replay-ops"]!.functionId, { includeMounts: true });

    const originalDelete = storage.deleteFunctionsForNativePreset;
    let deleteCalls = 0;
    let partialDeleted = 0;
    storage.deleteFunctionsForNativePreset = function (this: unknown, ids: readonly string[]) {
      deleteCalls += 1;
      // Physically delete the first 3 rows (cascading revisions/steps/ops/cases/mounts) inside the
      // engine transaction, then throw to simulate a failure part-way through the removal loop.
      partialDeleted = originalDelete.call(this, ids.slice(0, 3));
      throw Object.assign(new Error("INJECTED_DELETE_FAILURE"), { code: "INJECTED_DELETE_FAILURE" });
    };
    let res: { ok: boolean; code?: string; message?: string };
    try {
      res = rig.engine.replaceNativePreset(
        {
          confirmed: true,
          reason: "fault injection rollback",
          removeNonTargetFunctions: true,
          preserveUnmountedFunctionIds: fx.whitelistIds,
        },
        ACTOR,
        ATTR,
      );
    } finally {
      delete storage.deleteFunctionsForNativePreset;
    }
    expect(res.ok).toBe(false);
    expect(res.code).toBe("INJECTED_DELETE_FAILURE");
    expect(deleteCalls).toBe(1);
    expect(partialDeleted).toBe(3);
    // Whole control DB byte-identical to before the failed transaction (row snapshots incl events/audit/docs/memory).
    expect(sha256(tableSnapshot(rig))).toBe(beforeHash);
    expect(rig.controlDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const qc = rig.controlDb.prepare("PRAGMA quick_check").all() as Array<Record<string, unknown>>;
    expect(String(Object.values(qc[0] as Record<string, unknown>)[0])).toBe("ok");
    // Explicitly: the partially deleted functions and their children/mounts are fully restored.
    expect(functionSnapshot(rig, fx.business["content-planning-method"]!.functionId, { includeMounts: true })).toBe(beforeCpSnapshot);
    expect(functionSnapshot(rig, fx.nonTargetBySlug["fn-a74778c2"]!.functionId, { includeMounts: true })).toBe(beforeReleaseSnapshot);
    // The whitelist cdql mount unmounted earlier in the transaction (step 6) is restored to active.
    expect(functionSnapshot(rig, fx.business["cdql-live-replay-ops"]!.functionId, { includeMounts: true })).toBe(beforeCdqlSnapshot);
    expect(functionCount(rig)).toBe(20);
    expect(activeMountCount(rig)).toBe(10);
    expect(personaFiles(rig.dir)).toEqual(filesBefore);

    // Clean retry without the fault converges to the 15-function state.
    const retry = okData(
      rig.engine.replaceNativePreset(
        {
          confirmed: true,
          reason: "retry after rollback",
          removeNonTargetFunctions: true,
          preserveUnmountedFunctionIds: fx.whitelistIds,
        },
        ACTOR,
        ATTR,
      ),
      "retry",
    );
    expect(retry.changed).toBe(true);
    expect(retry.activeBots).toBe(10);
    expect(retry.activeMounts).toBe(10);
    expect(functionCount(rig)).toBe(15);
    expect([...retry.removedNonTargetFunctionIds].sort()).toEqual([...fx.removedIds].sort());
    expect(activeMountCount(rig)).toBe(10);
    expect(rig.controlDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  }, 120_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// CLI child-process suite (`scripts/replace-native-preset.mjs`)
// ─────────────────────────────────────────────────────────────────────────────

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-native-remove-cli-${tag}-`));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }));
  return dir;
}

function cliEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.SUPERFISH_LIVE_DATA_DIR;
  delete env.SUPERFISH_TEST_FAKE_LIVE_DIR;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env as NodeJS.ProcessEnv;
}

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
  json: any;
}

function runCli(args: readonly string[], extraEnv: Record<string, string | undefined> = {}, timeout = 180_000): CliRun {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: ROOT,
    env: cliEnv(extraEnv),
    encoding: "utf8",
    timeout,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  let json: any = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", json };
}

function dbHashes(dataDir: string): { control: string; memory: string; corpus: string } {
  return {
    control: sha256File(join(dataDir, "control.sqlite")),
    memory: sha256File(join(dataDir, "memory.sqlite")),
    corpus: sha256File(join(dataDir, "corpus.sqlite")),
  };
}

function openRo(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA query_only = ON");
  return db;
}

function roAll<T = Record<string, unknown>>(db: DatabaseSync, sql: string, ...params: Array<string | number>): T[] {
  return db.prepare(sql).all(...params) as T[];
}

function roScalar(db: DatabaseSync, sql: string, ...params: Array<string | number>): unknown {
  const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  return row ? Object.values(row)[0] : undefined;
}

function tableCounts(dbPath: string): Record<string, number> {
  const db = openRo(dbPath);
  try {
    const tables = roAll<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).map((r) => r.name);
    const out: Record<string, number> = {};
    for (const t of tables) {
      try {
        out[t] = Number(roScalar(db, `SELECT count(*) AS n FROM "${t.replace(/"/g, '""')}"`));
      } catch {
        out[t] = -1;
      }
    }
    return out;
  } finally {
    db.close();
  }
}

interface CliSeedInfo {
  readonly fixture: Fixture;
  readonly baseline: {
    readonly controlSha: string;
    readonly memorySha: string;
    readonly corpusSha: string;
    readonly memoryEntries: number;
    readonly sessionsCount: number;
    readonly sessionsJson: string;
    readonly memoryTableCounts: Record<string, number>;
    readonly corpusTableCounts: Record<string, number>;
    readonly functionCount: number;
    readonly userVersions: { control: number; memory: number; corpus: number };
    readonly whitelistRows: Record<string, Record<string, unknown>>;
    readonly removedSummary: Record<string, { revisions: number; steps: number; cases: number; ops: number; aliases: number; samples: number; mounts: number; slug: string; name: string; status: string }>;
  };
}

function seedCliDataDir(dataDir: string): CliSeedInfo {
  mkdirSync(dataDir, { recursive: true });
  let fx: Fixture | null = null;
  const handle = applyForTest(
    { webServer: { register: () => () => {} } } as never,
    {
      dataDir,
      aiWorkerEnabled: false,
      factoryPresetOnBoot: false,
      mainBrainGuidance: false,
      memoryAccessRetention: false,
      memoryAccessRetentionIntervalMs: 0,
      corpusBackfillOnBoot: false,
      stationRelayOnBoot: false,
      avatarRunnerOnBoot: false,
      delegationCoordinatorOnBoot: false,
      n1ExecutionOnBoot: false,
    },
  );
  try {
    const storage = (handle.engine as unknown as { storage: any }).storage;
    fx = seedFixture({ engine: handle.engine, storage, controlDb: storage.controlDb as DbLike });
  } finally {
    handle.dispose();
  }
  if (!fx) throw new Error("fixture seeding failed");
  return captureCliBaseline(dataDir, fx);
}

function captureCliBaseline(dataDir: string, fx: Fixture): CliSeedInfo {
  const cdb = openRo(join(dataDir, "control.sqlite"));
  try {
    const whitelistRows: Record<string, Record<string, unknown>> = {};
    const removedSummary: CliSeedInfo["baseline"]["removedSummary"] = {};
    for (const id of fx.whitelistIds) {
      whitelistRows[id] = { ...(cdb.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(id) as Record<string, unknown>) };
    }
    for (const id of fx.removedIds) {
      const row = cdb.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(id) as Record<string, unknown>;
      removedSummary[id] = {
        slug: String(row.slug),
        name: String(row.name),
        status: String(row.status),
        revisions: Number(roScalar(cdb, "SELECT count(*) FROM sf_function_revisions WHERE function_id = ?", id)),
        steps: Number(
          roScalar(
            cdb,
            "SELECT count(*) FROM sf_function_steps s JOIN sf_function_revisions r ON r.revision_id = s.revision_id WHERE r.function_id = ?",
            id,
          ),
        ),
        cases: Number(roScalar(cdb, "SELECT count(*) FROM sf_function_cases WHERE function_id = ?", id)),
        ops: Number(roScalar(cdb, "SELECT count(*) FROM sf_function_ops WHERE function_id = ?", id)),
        aliases: Number(roScalar(cdb, "SELECT count(*) FROM sf_function_scope_aliases WHERE function_id = ?", id)),
        samples: Number(roScalar(cdb, "SELECT count(*) FROM sf_function_outcome_samples WHERE function_id = ?", id)),
        mounts: Number(roScalar(cdb, "SELECT count(*) FROM sf_bot_functions WHERE function_id = ?", id)),
      };
    }
    const memoryDb = openRo(join(dataDir, "memory.sqlite"));
    let memoryEntries = 0;
    try {
      memoryEntries = Number(roScalar(memoryDb, "SELECT count(*) FROM mem_entries"));
    } finally {
      memoryDb.close();
    }
    return {
      fixture: fx,
      baseline: {
        controlSha: sha256File(join(dataDir, "control.sqlite")),
        memorySha: sha256File(join(dataDir, "memory.sqlite")),
        corpusSha: sha256File(join(dataDir, "corpus.sqlite")),
        memoryEntries,
        sessionsCount: Number(roScalar(cdb, "SELECT count(*) FROM sf_sessions")),
        sessionsJson: JSON.stringify(roAll(cdb, "SELECT * FROM sf_sessions ORDER BY session_uid")),
        memoryTableCounts: tableCounts(join(dataDir, "memory.sqlite")),
        corpusTableCounts: tableCounts(join(dataDir, "corpus.sqlite")),
        functionCount: Number(roScalar(cdb, "SELECT count(*) FROM sf_functions")),
        userVersions: {
          control: 83,
          memory: 11,
          corpus: 6,
        },
        whitelistRows,
        removedSummary,
      },
    };
  } finally {
    cdb.close();
  }
}

beforeAll(() => {
  if (existsSync(join(ROOT, "lib", "index.js"))) return;
  execFileSync(process.execPath, [join(ROOT, "scripts", "build.mjs")], {
    cwd: ROOT,
    env: process.env,
    stdio: "ignore",
    timeout: 600_000,
    windowsHide: true,
  });
}, 600_000);

describe("replace-native-preset CLI — remove mode", () => {
  it("refuses missing/unknown preserve ids and preserve-without-remove before creating any backup dir or writing the target DB", () => {
    const base = tempDir("guards");
    const data = join(base, "data");
    const seeded = seedCliDataDir(data);
    const fx = seeded.fixture;
    const before = dbHashes(data);

    // 1) --preserve-function-ids without --remove-non-target-functions => exit 2, no backup dir, zero writes.
    const backupNoFlag = join(base, "bk-no-remove-flag");
    const r1 = runCli([
      "--data-dir", data,
      "--backup-dir", backupNoFlag,
      "--yes",
      "--preserve-function-ids", fx.whitelistIds.join(","),
    ]);
    expect(r1.status).toBe(2);
    expect(r1.json?.ok).toBe(false);
    expect(r1.json?.error?.code).toBe("PRESERVE_FUNCTION_IDS_REQUIRES_REMOVE_FLAG");
    expect(existsSync(backupNoFlag)).toBe(false);
    expect(dbHashes(data)).toEqual(before);

    // 2) unknown preserve id with remove mode => exit 2 with missing id, no backup dir, zero writes.
    const backupMissing = join(base, "bk-missing-id");
    const r2 = runCli([
      "--data-dir", data,
      "--backup-dir", backupMissing,
      "--yes",
      "--remove-non-target-functions",
      "--preserve-function-ids", `${fx.whitelistIds[0]},fn_missing_preserve_id`,
    ]);
    expect(r2.status).toBe(2);
    expect(r2.json?.ok).toBe(false);
    expect(r2.json?.error?.code).toBe("PRESERVE_FUNCTION_ID_NOT_FOUND");
    expect(String(r2.json?.error?.message)).toContain("fn_missing_preserve_id");
    expect(existsSync(backupMissing)).toBe(false);
    expect(dbHashes(data)).toEqual(before);

    // 3) preserve id that is one of the ten target functions => exit 2, no backup dir, zero writes.
    const backupTarget = join(base, "bk-target-id");
    const r3 = runCli([
      "--data-dir", data,
      "--backup-dir", backupTarget,
      "--yes",
      "--remove-non-target-functions",
      "--preserve-function-ids", `${fx.whitelistIds[0]},${fx.targetOldFnIds["super-agent-pm"]}`,
    ]);
    expect(r3.status).toBe(2);
    expect(r3.json?.ok).toBe(false);
    expect(r3.json?.error?.code).toBe("PRESERVE_FUNCTION_ID_OVERLAPS_TARGET");
    expect(existsSync(backupTarget)).toBe(false);
    expect(dbHashes(data)).toEqual(before);
  }, 180_000);

  it("remove+preserve happy path writes verified cold snapshots + removed-functions-export.json, then is idempotent on a second run", () => {
    const base = tempDir("happy");
    const data = join(base, "data");
    const seeded = seedCliDataDir(data);
    const fx = seeded.fixture;
    const b = seeded.baseline;
    const whitelistIds = [...fx.whitelistIds];
    const removedIds = [...fx.removedIds].sort();
    expect(b.functionCount).toBe(20);
    expect(fx.removedIds).toHaveLength(9);
    expect(fx.whitelistIds).toHaveLength(5);

    const bk1 = join(base, "bk1");
    const args1 = [
      "--data-dir", data,
      "--backup-dir", bk1,
      "--yes",
      "--remove-non-target-functions",
      "--preserve-function-ids", whitelistIds.join(","),
      "--reason", "cli remove+preserve happy path",
    ];
    const r1 = runCli(args1);
    expect(r1.stderr, r1.stderr || r1.stdout.slice(0, 600)).toBe("");
    expect(r1.status).toBe(0);
    expect(r1.json?.ok).toBe(true);
    expect(r1.json?.confirmation?.yes).toBe(true);
    expect(r1.json?.replacement?.changed).toBe(true);
    expect(r1.json?.replacement?.alreadyReplaced).toBe(false);
    expect(r1.json?.replacement?.activeBots).toBe(10);
    expect(r1.json?.replacement?.activeMounts).toBe(10);
    expect(r1.json?.removeNonTargetFunctions).toBe(true);
    expect(r1.json?.preservedUnmountedCount).toBe(5);
    expect(r1.json?.removedNonTargetCount).toBe(9);
    expect([...r1.json?.preservedUnmountedFunctionIds].sort()).toEqual([...whitelistIds].sort());
    expect([...r1.json?.removedNonTargetFunctionIds].sort()).toEqual(removedIds);
    expect(r1.json?.removal?.removeNonTargetFunctions).toBe(true);
    expect(r1.json?.removal?.removedNonTargetCount).toBe(9);
    expect(existsSync(r1.json?.removedFunctionsExportPath)).toBe(true);
    expect(String(r1.json?.removedFunctionsExportPath)).toContain("removed-functions-export.json");
    expect(r1.json?.checks?.removal?.ok).toBe(true);
    expect(r1.json?.postDispose?.removal?.ok).toBe(true);
    expect(r1.json?.checks?.foreign_key_violations).toEqual([]);
    expect(r1.json?.postDispose?.foreign_key_violations).toEqual([]);
    expect(r1.json?.postDispose?.quick_check_ok).toBe(true);

    // ── cold snapshots: 3 sqlite files exist, verified ok, matching user_version ──
    const snaps = r1.json?.backup?.snapshots ?? [];
    expect(snaps.map((s: any) => s.name).sort()).toEqual(["control.sqlite", "corpus.sqlite", "memory.sqlite"]);
    for (const snap of snaps) {
      expect(existsSync(snap.snapshotPath)).toBe(true);
      expect(snap.quickCheck).toBe("ok");
      expect(snap.userVersion).toBe(b.userVersions[snap.name.replace(".sqlite", "") as "control" | "memory" | "corpus"]);
      const sdb = openRo(snap.snapshotPath);
      try {
        const qc = sdb.prepare("PRAGMA quick_check").all() as Array<Record<string, unknown>>;
        expect(String(Object.values(qc[0] as Record<string, unknown>)[0])).toBe("ok");
        expect(Number(roScalar(sdb, "PRAGMA user_version"))).toBe(snap.userVersion);
      } finally {
        sdb.close();
      }
    }
    // Cold backup control.sqlite still contains all 9 removed functions + their revisions/steps/cases.
    const cold = openRo(join(bk1, "db-snapshot", "control.sqlite"));
    try {
      expect(Number(roScalar(cold, "SELECT count(*) FROM sf_functions"))).toBe(20);
      for (const id of removedIds) {
        const row = cold.prepare("SELECT function_id, slug, name, status FROM sf_functions WHERE function_id = ?").get(id) as Record<string, unknown>;
        expect(row?.function_id).toBe(id);
        expect(String(row.slug)).toBe(b.removedSummary[id]!.slug);
        expect(String(row.name)).toBe(b.removedSummary[id]!.name);
        expect(String(row.status)).toBe(b.removedSummary[id]!.status);
        expect(Number(roScalar(cold, "SELECT count(*) FROM sf_function_revisions WHERE function_id = ?", id))).toBe(b.removedSummary[id]!.revisions);
        expect(
          Number(
            roScalar(
              cold,
              "SELECT count(*) FROM sf_function_steps s JOIN sf_function_revisions r ON r.revision_id = s.revision_id WHERE r.function_id = ?",
              id,
            ),
          ),
        ).toBe(b.removedSummary[id]!.steps);
        expect(Number(roScalar(cold, "SELECT count(*) FROM sf_function_cases WHERE function_id = ?", id))).toBe(b.removedSummary[id]!.cases);
      }
      expect(cold.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      cold.close();
    }

    // ── removed-functions-export.json: full recoverable export of exactly the 9 deleted functions ──
    const exportPath = join(bk1, "removed-functions-export.json");
    expect(existsSync(exportPath)).toBe(true);
    const exported = JSON.parse(readFileSync(exportPath, "utf8"));
    expect(exported.schema).toBe("superfish-removed-functions-export@1");
    expect(exported.removedCount).toBe(9);
    expect(Array.isArray(exported.functions)).toBe(true);
    expect(exported.functions).toHaveLength(9);
    expect(exported.functions.map((f: any) => f.functionId).sort()).toEqual(removedIds);
    expect(exported.functions.map((f: any) => f.slug).sort()).toEqual([...fx.removedSlugs].sort());
    expect(exported.functions.map((f: any) => f.slug).sort()).not.toContain("cdql-live-replay-ops");
    for (const item of exported.functions) {
      const expected = b.removedSummary[item.functionId]!;
      expect(item.slug).toBe(expected.slug);
      expect(item.name).toBe(expected.name);
      expect(item.status).toBe(expected.status);
      expect(item.function.function_id).toBe(item.functionId);
      expect(item.revisions.length).toBe(expected.revisions);
      expect(item.steps.length).toBe(expected.steps);
      expect(item.cases.length).toBe(expected.cases);
      expect(item.ops.length).toBe(expected.ops);
      expect(item.scopeAliases.length).toBe(expected.aliases);
      expect(item.outcomeSamples.length).toBe(expected.samples);
      // every revision carries its own complete step rows and full body text
      for (const rev of item.revisions) {
        expect(typeof rev.body).toBe("string");
        expect(rev.body.length).toBeGreaterThan(0);
        expect(Array.isArray(rev.steps)).toBe(true);
        expect(rev.steps.every((s: any) => s.revision_id === rev.revision_id)).toBe(true);
      }
      expect(item.revisions.reduce((sum: number, rev: any) => sum + rev.steps.length, 0)).toBe(item.steps.length);
    }
    const cpExport = exported.functions.find((f: any) => f.slug === "content-planning-method");
    expect(cpExport).toBeTruthy();
    expect(cpExport.revisions.length).toBe(2);
    expect(cpExport.steps.length).toBe(7);
    expect(cpExport.revisions.some((r: any) => String(r.body).includes("待移除多步骤业务职能正文"))).toBe(true);
    expect(cpExport.cases.length).toBe(2);
    expect(cpExport.revisions.some((r: any) => r.body.includes("多版本正文"))).toBe(true);
    const releaseExport = exported.functions.find((f: any) => f.slug === "fn-a74778c2");
    expect(releaseExport.steps.length).toBe(4);
    expect(releaseExport.revisions.length).toBe(2);
    expect(existsSync(join(bk1, "backup-manifest.json"))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(bk1, "backup-manifest.json"), "utf8"));
    expect(manifest.removedFunctionsExport?.path).toBe(exportPath);
    expect(existsSync(join(bk1, "replacement-result.json"))).toBe(true);

    // ── target DB after replacement (read-only verification) ──
    const after = openRo(join(data, "control.sqlite"));
    try {
      expect(Number(roScalar(after, "SELECT count(*) FROM sf_functions"))).toBe(15);
      expect(Number(roScalar(after, "SELECT count(*) FROM sf_bots WHERE status='active' AND retired_at IS NULL AND kind='agent'"))).toBe(10);
      expect(Number(roScalar(after, "SELECT count(*) FROM sf_bot_functions WHERE unmounted_at IS NULL"))).toBe(10);
      for (const slug of ALL_TARGET_SLUGS) {
        expect(Number(roScalar(after, "SELECT count(*) FROM sf_functions WHERE slug = ?", slug)), slug).toBe(1);
      }
      for (const id of removedIds) {
        expect(Number(roScalar(after, "SELECT count(*) FROM sf_functions WHERE function_id = ?", id)), id).toBe(0);
        expect(Number(roScalar(after, "SELECT count(*) FROM sf_bot_functions WHERE function_id = ?", id)), id).toBe(0);
        expect(Number(roScalar(after, "SELECT count(*) FROM sf_function_revisions WHERE function_id = ?", id)), id).toBe(0);
        expect(Number(roScalar(after, "SELECT count(*) FROM sf_function_cases WHERE function_id = ?", id)), id).toBe(0);
      }
      for (const id of whitelistIds) {
        const beforeRow = b.whitelistRows[id]!;
        const row = after.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(id) as Record<string, unknown>;
        expect(row?.function_id).toBe(id);
        expect(String(row.status)).toBe(String(beforeRow.status));
        expect(String(row.name)).toBe(String(beforeRow.name));
        expect(String(row.slug)).toBe(String(beforeRow.slug));
        expect(String(row.current_revision_id)).toBe(String(beforeRow.current_revision_id));
        expect(Number(row.revision)).toBe(Number(beforeRow.revision));
        expect(String(row.summary)).toBe(String(beforeRow.summary));
        const revBody = roScalar(after, "SELECT body FROM sf_function_revisions WHERE revision_id = ?", String(beforeRow.current_revision_id));
        const beforeCdb = openRo(join(bk1, "db-snapshot", "control.sqlite"));
        let beforeBody: unknown;
        try {
          beforeBody = roScalar(beforeCdb, "SELECT body FROM sf_function_revisions WHERE revision_id = ?", String(beforeRow.current_revision_id));
        } finally {
          beforeCdb.close();
        }
        expect(revBody).toBe(beforeBody);
        expect(Number(roScalar(after, "SELECT count(*) FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL", id)), id).toBe(0);
      }
      expect(after.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      const qc = after.prepare("PRAGMA quick_check").all() as Array<Record<string, unknown>>;
      expect(String(Object.values(qc[0] as Record<string, unknown>)[0])).toBe("ok");
      expect(Number(roScalar(after, "PRAGMA user_version"))).toBe(83);
      expect(Number(roScalar(after, "SELECT count(*) FROM sf_sessions"))).toBe(b.sessionsCount);
      expect(JSON.stringify(roAll(after, "SELECT * FROM sf_sessions ORDER BY session_uid"))).toBe(b.sessionsJson);
    } finally {
      after.close();
    }
    // memory/corpus byte-identical + all logical table counts unchanged + user_version 11/6
    expect(sha256File(join(data, "memory.sqlite"))).toBe(b.memorySha);
    expect(sha256File(join(data, "corpus.sqlite"))).toBe(b.corpusSha);
    expect(tableCounts(join(data, "memory.sqlite"))).toEqual(b.memoryTableCounts);
    expect(tableCounts(join(data, "corpus.sqlite"))).toEqual(b.corpusTableCounts);
    const memRo = openRo(join(data, "memory.sqlite"));
    const corRo = openRo(join(data, "corpus.sqlite"));
    try {
      expect(Number(roScalar(memRo, "PRAGMA user_version"))).toBe(11);
      expect(Number(roScalar(corRo, "PRAGMA user_version"))).toBe(6);
      expect(Number(roScalar(memRo, "SELECT count(*) FROM mem_entries"))).toBe(b.memoryEntries);
    } finally {
      memRo.close();
      corRo.close();
    }
    expect(r1.json?.untouchedVolumes?.memory?.unchanged).toBe(true);
    expect(r1.json?.untouchedVolumes?.corpus?.unchanged).toBe(true);

    // ── second run with the same remove+whitelist arguments: idempotent, fresh backup dir, 0 removals ──
    const bk2 = join(base, "bk2");
    const r2 = runCli([
      "--data-dir", data,
      "--backup-dir", bk2,
      "--yes",
      "--remove-non-target-functions",
      "--preserve-function-ids", whitelistIds.join(","),
      "--reason", "cli remove second run",
    ]);
    expect(r2.status).toBe(0);
    expect(r2.json?.ok).toBe(true);
    expect(r2.json?.replacement?.alreadyReplaced).toBe(true);
    expect(r2.json?.replacement?.changed).toBe(false);
    expect(r2.json?.removedNonTargetCount).toBe(0);
    expect(r2.json?.preservedUnmountedCount).toBe(5);
    expect(r2.json?.replacement?.removedNonTargetFunctionIds).toEqual([]);
    expect([...r2.json?.replacement?.preservedUnmountedFunctionIds].sort()).toEqual([...whitelistIds].sort());
    expect(r2.json?.preservedUnmountedFunctionIds).toEqual([...whitelistIds]);
    expect(r2.json?.checks?.removal?.ok).toBe(true);
    const export2 = JSON.parse(readFileSync(join(bk2, "removed-functions-export.json"), "utf8"));
    expect(export2.removedCount).toBe(0);
    expect(export2.functions).toEqual([]);
    const after2 = openRo(join(data, "control.sqlite"));
    try {
      expect(Number(roScalar(after2, "SELECT count(*) FROM sf_functions"))).toBe(15);
      expect(Number(roScalar(after2, "SELECT count(*) FROM sf_bot_functions WHERE unmounted_at IS NULL"))).toBe(10);
      expect(after2.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      after2.close();
    }
    expect(sha256File(join(data, "memory.sqlite"))).toBe(b.memorySha);
    expect(sha256File(join(data, "corpus.sqlite"))).toBe(b.corpusSha);
  }, 300_000);

  it("default CLI run without --remove-non-target-functions keeps all 11 business functions (and all 3 deprecated legacy seeds)", () => {
    const base = tempDir("default");
    const data = join(base, "data");
    const seeded = seedCliDataDir(data);
    const fx = seeded.fixture;
    const b = seeded.baseline;
    const bk = join(base, "bk-default");
    const r = runCli(["--data-dir", data, "--backup-dir", bk, "--yes", "--reason", "cli default regression"]);
    expect(r.status).toBe(0);
    expect(r.json?.ok).toBe(true);
    expect(r.json?.replacement?.changed).toBe(true);
    expect(r.json?.replacement?.activeBots).toBe(10);
    expect(r.json?.replacement?.activeMounts).toBe(10);
    expect(r.json?.removeNonTargetFunctions).toBe(false);
    expect(r.json?.removedNonTargetCount).toBe(0);
    expect(r.json?.preservedUnmountedCount).toBe(0);
    expect(r.json?.removedFunctionsExportPath).toBeNull();
    expect(r.json?.replacement?.removedNonTargetFunctionIds).toEqual([]);
    expect(existsSync(join(bk, "removed-functions-export.json"))).toBe(false);
    const after = openRo(join(data, "control.sqlite"));
    try {
      expect(Number(roScalar(after, "SELECT count(*) FROM sf_functions"))).toBe(24);
      for (const id of fx.nonTargetIds) {
        expect(Number(roScalar(after, "SELECT count(*) FROM sf_functions WHERE function_id = ?", id)), id).toBe(1);
        expect(Number(roScalar(after, "SELECT count(*) FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL", id)), id).toBe(0);
      }
      for (const slug of LEGACY_SEED_SLUGS) {
        expect(String(roScalar(after, "SELECT status FROM sf_functions WHERE slug = ?", slug))).toBe("deprecated");
      }
      expect(Number(roScalar(after, "SELECT count(*) FROM sf_functions WHERE slug = 'ai-video-production'"))).toBe(1);
      expect(Number(roScalar(after, "SELECT count(*) FROM sf_functions WHERE slug = 'cdql-live-replay-ops'"))).toBe(1);
      expect(after.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(Number(roScalar(after, "SELECT count(*) FROM sf_sessions"))).toBe(b.sessionsCount);
    } finally {
      after.close();
    }
    expect(sha256File(join(data, "memory.sqlite"))).toBe(b.memorySha);
    expect(sha256File(join(data, "corpus.sqlite"))).toBe(b.corpusSha);
  }, 240_000);
});
