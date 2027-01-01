import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import * as barrel from "../src/domain/api-contract/index.ts";
import * as artifacts from "../src/domain/api-contract/contract-artifacts.ts";
import * as bots from "../src/domain/api-contract/contract-bots.ts";
import * as capabilities from "../src/domain/api-contract/contract-capabilities.ts";
import * as forward from "../src/domain/api-contract/contract-forward.ts";
import * as onboarding from "../src/domain/api-contract/contract-onboarding.ts";
import * as oneself from "../src/domain/api-contract/contract-oneself.ts";
import * as orchestration from "../src/domain/api-contract/contract-orchestration.ts";
import * as storage from "../src/domain/api-contract/contract-storage.ts";
import * as truth from "../src/domain/api-contract/contract-truth.ts";
import * as vaultStudy from "../src/domain/api-contract/contract-vault-study.ts";
import * as routesCache from "../src/domain/api-contract/routes-cache-map.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACT_DIR_REL = "src/domain/api-contract";
const CONTRACT_DIR = join(REPO_ROOT, CONTRACT_DIR_REL);
const BASELINE_PATH = join(CONTRACT_DIR, "contract-baseline.json");

const DOMAIN_TS_FILES = [
  "contract-artifacts.ts",
  "contract-bots.ts",
  "contract-capabilities.ts",
  "contract-forward.ts",
  "contract-onboarding.ts",
  "contract-oneself.ts",
  "contract-orchestration.ts",
  "contract-storage.ts",
  "contract-truth.ts",
  "contract-vault-study.ts",
  "routes-cache-map.ts",
] as const;

const EXPECTED_BASELINE_KEYS = [
  ...DOMAIN_TS_FILES.map((name) => `${CONTRACT_DIR_REL}/${name}`),
  `${CONTRACT_DIR_REL}/index.ts`,
].sort();

const EXPECTED_DIR_ENTRIES = [
  ...DOMAIN_TS_FILES,
  "contract-baseline.json",
  "index.ts",
].sort();

/**
 * Self-contained in-repo isolated spec fixtures: verbatim excerpts from planning docs
 * 00/01/02/03, frozen by LF-normalized UTF-8 SHA-256 digests below. They replace the former
 * external planning doc directory overrides / workspace planning dir and sibling worktree
 * .sql.draft probes so every CHECK/narrative reconciliation runs unconditionally on every
 * machine and CI (no existence-gated silent return, no skip, no tautological pass).
 * Fixture strings are literal snapshots and are NEVER built from the imported contract constants.
 */
const SPEC_DOC_00_SHA256 = "3ff018c3261ac88c5e0199a77e92e2a3bf1beb141a66968e6c8d206424439aff";
const SPEC_DOC_01_SHA256 = "c90ee12f4dd1acbfeca401f76cc92c89737f6be3d9be1bf5575119db40ac3503";
const SPEC_DOC_02_SHA256 = "f04d43e5654eddf4cf0335257da3abd7c10b7f20ee8549345925c1afe999c183";
const SPEC_DOC_03_SHA256 = "d0ad1fa7c9b7fc8d8b5ec2f977d95b11d3e4b5e94d0170fcad157950bba30101";

const ISOLATED_SPEC_DOC_00_LINES: readonly string[] = [
  "| # | 能力 | L-A · DSH 情境微界面（侧栏/上下文/消息旁/浮层） | L-B · SuperFish 主面板 | L-C · 随身面（她/气泡/右栏她 Tab） |",
];
const ISOLATED_SPEC_DOC_00 = ISOLATED_SPEC_DOC_00_LINES.join("\n");

const ISOLATED_SPEC_DOC_01_LINES: readonly string[] = [
  "```sql",
  "CREATE TABLE sf_capability_approval_tickets (",
  "  id TEXT PRIMARY KEY,",
  "  owner_id TEXT NOT NULL,",
  "  bot_id TEXT,",
  "  session_id TEXT NOT NULL,",
  "  agent_id TEXT NOT NULL,",
  "  call_id TEXT NOT NULL,",
  "  capability_id TEXT NOT NULL,",
  "  action_digest TEXT NOT NULL,",
  "  args_json TEXT NOT NULL,",
  "  summary_zh TEXT NOT NULL,",
  "  risk_class TEXT NOT NULL CHECK (risk_class IN ('read','write','egress','execute','destructive')),",
  "  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','consumed','denied','cancelled','expired')),",
  "  decision TEXT CHECK (decision IS NULL OR decision IN ('allow','deny')),",
  "  close_reason TEXT CHECK (close_reason IS NULL OR close_reason IN (",
  "    'CONSUMED','OWNER_DENIED','OWNER_CANCELLED','REQUEST_ABORTED','APPROVAL_TIMEOUT')),",
  "  closed_by_kind TEXT CHECK (closed_by_kind IS NULL OR closed_by_kind IN ('human','runtime')),",
  "  human_actor_id TEXT,",
  "  requested_at TEXT NOT NULL",
  "    CHECK (length(requested_at) = 24 AND requested_at GLOB '????-??-??T??:??:??.???Z' AND julianday(requested_at) IS NOT NULL),",
  "  expires_at TEXT NOT NULL",
  "    CHECK (length(expires_at) = 24 AND expires_at GLOB '????-??-??T??:??:??.???Z' AND julianday(expires_at) IS NOT NULL),",
  "  decided_at TEXT",
  "    CHECK (decided_at IS NULL OR (length(decided_at) = 24 AND decided_at GLOB '????-??-??T??:??:??.???Z' AND julianday(decided_at) IS NOT NULL)),",
  "  consumed_at TEXT",
  "    CHECK (consumed_at IS NULL OR (length(consumed_at) = 24 AND consumed_at GLOB '????-??-??T??:??:??.???Z' AND julianday(consumed_at) IS NOT NULL)),",
  "  execution_command_id TEXT,",
  "  CHECK (length(args_json) <= 65536 AND julianday(expires_at) > julianday(requested_at)),",
  "  CHECK (julianday(expires_at) <= julianday(requested_at, '+7 days')),",
  "  UNIQUE (owner_id, session_id, call_id),",
  "  CHECK (",
  "    (status = 'pending' AND decision IS NULL AND close_reason IS NULL AND closed_by_kind IS NULL",
  "      AND human_actor_id IS NULL AND decided_at IS NULL AND consumed_at IS NULL AND execution_command_id IS NULL)",
  "    OR (status = 'consumed' AND decision = 'allow' AND close_reason = 'CONSUMED' AND closed_by_kind = 'human'",
  "        AND human_actor_id IS NOT NULL AND decided_at IS NOT NULL AND consumed_at IS NOT NULL AND execution_command_id IS NOT NULL)",
  "    OR (status = 'denied' AND decision = 'deny' AND close_reason = 'OWNER_DENIED' AND closed_by_kind = 'human'",
  "        AND human_actor_id IS NOT NULL AND decided_at IS NOT NULL AND consumed_at IS NULL AND execution_command_id IS NULL)",
  "    OR (status = 'cancelled' AND decision IS NULL AND close_reason IN ('OWNER_CANCELLED','REQUEST_ABORTED') AND decided_at IS NOT NULL AND consumed_at IS NULL",
  "        AND execution_command_id IS NULL",
  "        AND ((close_reason = 'OWNER_CANCELLED' AND closed_by_kind = 'human' AND human_actor_id IS NOT NULL)",
  "          OR (close_reason = 'REQUEST_ABORTED' AND closed_by_kind = 'runtime' AND human_actor_id IS NULL)))",
  "    OR (status = 'expired' AND decision IS NULL AND close_reason = 'APPROVAL_TIMEOUT' AND closed_by_kind = 'runtime'",
  "        AND human_actor_id IS NULL AND decided_at IS NOT NULL AND consumed_at IS NULL AND execution_command_id IS NULL)",
  "  )",
  ")",
  "",
  "CREATE TABLE sf_capability_execution_commands (",
  "  command_id TEXT PRIMARY KEY,",
  "  ticket_id TEXT NOT NULL UNIQUE REFERENCES sf_capability_approval_tickets(id),",
  "  action_digest TEXT NOT NULL,",
  "  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','succeeded','failed')),",
  "  attempt_count INTEGER NOT NULL DEFAULT 0,",
  "  result_summary_json TEXT,",
  "  error_code TEXT,",
  "  created_at TEXT NOT NULL",
  "    CHECK (length(created_at) = 24 AND created_at GLOB '????-??-??T??:??:??.???Z' AND julianday(created_at) IS NOT NULL),",
  "  updated_at TEXT NOT NULL",
  "    CHECK (length(updated_at) = 24 AND updated_at GLOB '????-??-??T??:??:??.???Z' AND julianday(updated_at) IS NOT NULL),",
  "  CHECK ((state = 'queued' AND result_summary_json IS NULL AND error_code IS NULL)",
  "      OR (state = 'running' AND result_summary_json IS NULL AND error_code IS NULL)",
  "      OR (state = 'succeeded' AND error_code IS NULL)",
  "      OR (state = 'failed' AND error_code IS NOT NULL))",
  ")",
  "",
  "CREATE TABLE truth_objects (",
  "  truth_id TEXT PRIMARY KEY,                    -- 'tr_' + 26位ULID",
  "  kind TEXT NOT NULL CHECK (kind IN ('knowledge_doc','memory','core_memory','self_profile')),",
  "  host_table TEXT NOT NULL,                     -- 'vault_doc' | 'mem_entries' | 'sf_companion_core_memory' | ...",
  "  host_id TEXT NOT NULL,                        -- 宿主主键（doc_id / entry_id / ...）",
  "  title TEXT NOT NULL,",
  "  visibility_scope TEXT NOT NULL DEFAULT 'scoped'",
  "    CHECK (visibility_scope IN ('owner_only','self_and_owner','scoped','shared')),",
  "  scope_kind TEXT,                              -- visibility_scope='scoped' 时：'project'|'bot'|'stream'",
  "  scope_id TEXT,                                -- 对应规范 ID（project_id / bot_id；禁止存项目 key！）",
  "  current_version_id TEXT,                      -- 当前 active 版本（若 lifecycle 非 active 仍指最后已知版本供回看）",
  "  lifecycle TEXT NOT NULL DEFAULT 'active'",
  "    CHECK (lifecycle IN ('proposed','active','superseded','stale','forgotten','trashed')),",
  "  stale_reasons_json TEXT NOT NULL DEFAULT '[]', -- 数组：如 [{\"code\":\"source_changed\",\"ref\":\"...\"}]",
  "  created_by_kind TEXT NOT NULL,                -- 'human' | 'bot' | 'plugin'",
  "  created_by_id TEXT NOT NULL,",
  "  human_touched INTEGER NOT NULL DEFAULT 0,",
  "  created_at TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL,",
  "  UNIQUE (host_table, host_id),",
  "  CHECK ((visibility_scope = 'scoped' AND scope_kind IS NOT NULL AND scope_id IS NOT NULL)",
  "         OR visibility_scope <> 'scoped')",
  ")",
  "",
  "CREATE TABLE truth_source_refs (",
  "  ref_id TEXT PRIMARY KEY,                      -- 'tsr_' + ULID",
  "  truth_id TEXT NOT NULL REFERENCES truth_objects(truth_id),",
  "  truth_version_id TEXT NOT NULL REFERENCES truth_versions(truth_version_id),",
  "  ref_kind TEXT NOT NULL CHECK (ref_kind IN (",
  "    'corpus_segment','session_event','vault_doc_version','artifact_version',",
  "    'truth_version','file_path','url','conversation_thread'",
  "  )),",
  "  ref_key TEXT NOT NULL,                        -- 规范标识：segment id 字符串 / sessionId:seq / docId:version / artifactVersionId / truth_version_id / sf://... / https://...",
  "  pinned_sha256 TEXT,                           -- 钉住时的内容哈希（无稳定哈希的外部 URL 可空，标 weak_ref）",
  "  ref_label TEXT,                               -- 人话显示名（如《xxx》文档 v3 / 2026-12-20 会话片段）",
  "  weak_ref INTEGER NOT NULL DEFAULT 0,",
  "  last_checked_at TEXT,",
  "  last_observed_sha256 TEXT,",
  "  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','changed','missing','forgotten','unresolved')),",
  "  UNIQUE (truth_version_id, ref_kind, ref_key)",
  ")",
  "",
  "CREATE TABLE sf_capability_catalog (",
  "  capability_id TEXT PRIMARY KEY,               -- 'cap_' + ULID",
  "  stable_key TEXT NOT NULL UNIQUE,              -- 'superfish:builtin.system_status.v1' | 'tool:native:write' | 'mcp:<server>:<tool>' 等",
  "  source TEXT NOT NULL CHECK (source IN ('native','plugin','superfish','mcp','companion_builtin','carrier')),",
  "  tool_name TEXT NOT NULL,                      -- 运行时调用名",
  "  provider_ref TEXT,                            -- MCP server 名 / 插件 id / provider 实例名",
  "  display_name_zh TEXT NOT NULL,                -- 人话名称（无黑话）",
  "  description_zh TEXT NOT NULL,                 -- 一句话说明它干什么、会改动什么",
  "  risk_class TEXT NOT NULL CHECK (risk_class IN ('read','write','egress','execute','destructive')),",
  "  effect_kind TEXT NOT NULL CHECK (effect_kind IN ('none_read','local_write','external_write','network','local_exec')),",
  "  idempotent INTEGER NOT NULL DEFAULT 0,",
  "  params_schema_json TEXT NOT NULL DEFAULT '{}',-- 脱敏后的 JSON Schema 子集（类型/必填/枚举，不含示例密钥）",
  "  default_policy TEXT NOT NULL DEFAULT 'ask_owner'",
  "    CHECK (default_policy IN ('allow_policy','ask_owner','deny')),",
  "  default_scope_json TEXT NOT NULL DEFAULT '{}',-- 目录/项目/URL 域名等默认作用域限制",
  "  enabled INTEGER NOT NULL DEFAULT 1,",
  "  lifecycle TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active','unavailable','deprecated')),",
  "  meta_json TEXT NOT NULL DEFAULT '{}',",
  "  discovered_at TEXT NOT NULL,",
  "  last_seen_at TEXT NOT NULL",
  ")",
  "",
  "CREATE TABLE sf_placement_configs (",
  "  placement_id TEXT PRIMARY KEY,                -- 'plc_' + ULID",
  "  target_kind TEXT NOT NULL CHECK (target_kind IN (",
  "    'session','membership','stream','bot_preference','system_default'",
  "  )),",
  "  target_id TEXT NOT NULL,                      -- session_uid / membership_id / stream_id / bot_id / 'global'",
  "  binding_epoch INTEGER NOT NULL DEFAULT 1,     -- 该目标每次改配置递增（乐观锁与在途失效依据）",
  "  node_id TEXT,                                 -- null = inherit；'local' = 明确本机；或远端 node_id",
  "  runtime_kind TEXT CHECK (runtime_kind IN (",
  "    'inherit','local_dsh','remote_dsh_worker','external_subagent','external_cli'",
  "  )),",
  "  provider_name TEXT,                           -- runtime_kind='external_subagent' 时的宿主 subagent provider id",
  "  agent_preset TEXT,                            -- local/remote DSH 时 preset 名（已验证真实存在）",
  "  model_provider TEXT,",
  "  model_name TEXT,",
  "  reasoning_effort TEXT,",
  "  lock_mode TEXT NOT NULL DEFAULT 'inherit'",
  "    CHECK (lock_mode IN ('inherit','keep','fixed')),",
  "  -- inherit=本级未设置的字段跟随上级；keep=本级一旦显式设了某字段，批量上级调整不覆盖它；",
  "  -- fixed=本级锁定（上级批量覆盖被忽略，解析器直接返回本级值并标 locked）",
  "  credential_owner TEXT NOT NULL DEFAULT 'target_device'",
  "    CHECK (credential_owner IN ('target_device','central_bridge')),",
  "  -- target_device 默认用目标设备自带模型凭据（owner 原话 id=2966114「模型费用API用那个设备自带的」）",
  "  policy_version INTEGER NOT NULL DEFAULT 1,",
  "  created_at TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL,",
  "  UNIQUE (target_kind, target_id)",
  ")",
  "",
  "CREATE TABLE sf_one_self_turns (",
  "  turn_id TEXT PRIMARY KEY,                     -- 'ot_' + ULID",
  "  thread_id TEXT NOT NULL,                      -- 对应 sf_companion_threads.id（统一对话存储）",
  "  origin_surface TEXT NOT NULL CHECK (origin_surface IN ('home','overlay_pet','side_tab','quick_modal','external')),",
  "  state TEXT NOT NULL CHECK (state IN (",
  "    'queued','running_model','awaiting_owner','executing_tool','completed','failed','cancelled'",
  "  )),",
  "  model_ref_json TEXT,                          -- 本次实际选用的模型（provider/model，来自 selectCompanionModelRoute）",
  "  user_message_id TEXT NOT NULL,",
  "  assistant_message_id TEXT,                    -- 预创建或完成时写入 sf_companion_messages 的行",
  "  step_count INTEGER NOT NULL DEFAULT 0,",
  "  max_steps INTEGER NOT NULL DEFAULT 6,",
  "  budget_reservation_id TEXT,",
  "  pending_action_json TEXT,                     -- awaiting_owner 时存 {requestId, capabilityId, actionDigest, argsSummary}",
  "  loop_history_json TEXT NOT NULL DEFAULT '[]', -- 本轮模型/工具消息序列（非用户敏感长期记忆，仅本 turn 上下文）",
  "  last_error_code TEXT,",
  "  last_error_message_zh TEXT,",
  "  cancel_requested INTEGER NOT NULL DEFAULT 0,",
  "  created_at TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL",
  ")",
  "```",
  "",
  "**六级继承链（从上到下优先级递减）**：",
  "1. `task_override`（单次派工/转发显式指定，运行时参数存于该次 Invocation 行，不改长期配置）；",
  "2. `session`（会话级显式配置）；",
  "3. `membership`（项目岗位席位默认配置，兼容迁移现有 `sf_project_memberships.runtime_node_id`：非空值迁成 `node_id=<node>, runtime_kind='remote_dsh_worker'` 的 `membership` 行，保留原字段只读一段时间做审计对照后不再用于路由）；",
  "4. `stream`（项目工作线默认配置）；",
  "5. `bot_preference`（伙伴全局默认偏好——明确 UI 文案写「默认偏好（可被具体会话覆盖）」，避免用户以为锁死了该伙伴所有会话，回应 `3879005`）；",
  "6. `system_default`（系统默认：本机 `local` + `local_dsh` + 当前会话/宿主默认模型）。",
  "",
  "- **Agent 运行时（Runtime）**：`runtimeKind` 枚举：",
  "  - `local_dsh`：本机 DSH 独立根会话（走 `sessionController.create` + `promptSession`，有完整 `superfish_*` 工具、`assertLiveRoot` 提问单资格与记忆注入）；",
  "  - `remote_dsh_worker`：远端机器上由 supervisor 拉起的 DSH headless 或远端根会话（复用远端 profile 与模型凭据）；",
  "  - `external_subagent`：宿主外部子代理 provider（如 `subagent-codex`，由 `providerName` + 命名 provider 实例区分）；",
  "  - `external_cli`：外部 CLI 执行器（`executor_id` 关联 `sf_executors`）。",
  "",
  "#### （1）`ownerMode` 枚举闭集（任务责任模式）",
  "",
  "所有计划项、Invocation 与派工消息统一携带 `ownerMode` 三值枚举（DB CHECK 约束强制）：",
  "- **`owner_assigned`**：由人类 owner 直接明确指派给某席位/会话（目标 owner 对该会话负责，优先级默认高，不能被同级其他 bot 委派自动抢占）；",
  "- **`delegated_bot`**：由有相应权限的 PM/Leader BOT 在其职责范围内向下委派（受 `delegation` 预算、`hopCount` 上限与人门策略约束）；",
  "- **`autonomous_policy`**：由她（One Self）或自动规则按已授权策略发起的候选任务（默认只落 `proposed` 任务卡进收件箱，**不经 owner 确认不进入真实执行队列**——除非该具体任务类型已被 owner 在策略中显式配置为 `allow_policy` 低风险自动执行白名单）。",
  "- 非此三值一律拒收（含 `null` 字符串、`'auto'`、`'system'` 等历史混用别名一律在迁移映射表里显式转换并留审计）。",
  "",
  "| 枚举值 | 谁可以看与读全文 | 注入谁 | UI 人话标签（过 `copy-lint`） | 迁移与默认规则 |",
  "|---|---|---|---|---|",
  "| `owner_only` | 仅人类 owner（本机已认证面板操作） | **谁都不注入**（也不进她的上下文） | 「仅我自己可见」 | 旧 `ai_visible = 0` 一律保守迁移为此档（保持不喂 AI 原语义）；书房显示锁标。 |",
  "| `self_and_owner` | 人类 owner + 她（One Self 本体自我上下文） | 只注入她的会话上下文；**项目伙伴默认不直接注入此条原文**，她可在回答中转述（转述时若含敏感信息给出提示） | 「我与她可见」 | 私密新建条目**推荐默认档**（见 README 待 owner 确认项，备选默认 `owner_only`）。 |",
  "| `scoped` | owner + 指定 `scope_kind/scope_id` 范围（项目成员会话 / 指定伙伴 / 指定工作线）内的伙伴与她 | 注入范围内伙伴与她的上下文 | 「指定范围可见」（显示项目名/伙伴名） | 旧 `ai_visible=1` 且原 `visibility='scope'` 的记忆迁移到此档并填 `scope_id`（`role` 作用域记忆注意：Phase 1A 远端曾拒 role scope，统一真相层按职能挂载范围映射可读成员集合，显式配置不默认全员放开）。 |",
  "| `shared` | owner 与所有已认证内部伙伴（外部未授权 CLI 仍需项目关联过滤） | 注入所有内部伙伴与她 | 「伙伴共享」 | 旧 `ai_visible=1` 且 `visibility='shared'` 迁移到此档。 |",
  "",
  " 的 `requestId` 传给宿主，让宿主 `hasPromptRequest` 也参与防重！）、`state`（`claimed|running|accepted|delivered|failed`）、`lease_expires_at`、`attempt_count`、`last_error`、`created_",
  "",
  "  4. **状态文案诚实**：发送按钮点击后的提示严格按真实阶段区分——`已写入投递队列`（仅 claim 落库）→ `已递交宿主会话队列`（`promptSession` 返回 `ok:true`）→ `对方已开始处理`（会话进入 running 且该 turn 关联到本次 prompt）→ `已回执`。绝不把“入了队列”显示成“已送达对方”（直接治 `586336`）；对 `@` 不唤醒，检查目标会话模型可用性预检与归档状态，若因模型配置/额度/会话忙被预检拦下，返回明确 `wakeBlockReason` 人话说明与「重试唤醒」按钮（治 `583506` 不知道为什么没反应）。",
  "",
  "  - `verified_local`：本机直接计算的文件 sha/测试退出码/进程状态（最强证据）；",
  "  - `verified_remote_sha`：远端签名 outbox + 文件 sha256 清单逐字节核对一致（强证据）；",
  "  - `reported`：外部 Agent 在文本里自报“我改了某文件/测试通过/用了模型 X”（较弱证据，UI 标「伙伴自报，待核验」）。",
  "",
  "| `P0-01` | 删旗标自批钩子 | `SEC-T01` | `verify-3.0-p0-security.mjs` 内建 |",
  "| `P0-02` | 不可伪造人门凭据（WeakMap 上下文）+ 删公开 `decideAsOwner` | `SEC-T02` | `verify-3.0-p0-security.mjs` 内建 |",
  "| `P0-03` | 删 L670 宿主审批折算代批 | `SEC-T03` | `verify-3.0-p0-security.mjs` 内建 |",
  "| `P0-04` | `auto_allowed` 私分支收敛唯一 PDP | `SEC-T04` | `verify-3.0-p0-security.mjs` 内建 |",
  "| `P0-05` | 关闭原因三分拆（新票据表） | `SEC-T05` | `verify-3.0-p0-security.mjs` 内建 |",
  "| `P0-06` | 授权与执行原子绑定、24h 持久 TTL | `SEC-T13` | `verify-3.0-p0-security.mjs` 内建 |",
  "| `P0-07` | 外发一次消费 + 撤权全链路传播 | `SEC-T06`（外发一次消费）、`SEC-T07`（撤权 B9） | `SEC-T06` 在 `verify-3.0-p0-security.mjs` 内建；`SEC-T07` 在 `verify-3.0-p0-security.mjs` 内调用撤权测试模块 runner 执行（`verify-3.0-revocation.mjs` 另做扩展矩阵） |",
  "| `P0-08` | 统一增强脱敏 | `SEC-T08` | `runSecT08()` 导出自 `verify-3.0-p0-redaction.mjs` |",
  "| `P0-09` | 租约三态、TTL 心跳、全局 fence、证据优先恢复 | `SEC-T14` | `runSecT14()` 导出自 `verify-3.0-lease-fence.mjs` |",
  "| `P0-10` | 职能 published 强校验与 `ctx.skills` 按伙伴过滤 | `SEC-T09` | `runSecT09()` 导出（`WP7` 实现，`verify-3.0-bot-provisioning.mjs` 同步包含） |",
  "| `P0-11` | `sf_ai_tasks` 未知 kind fail-closed | `SEC-T10` | `verify-3.0-p0-security.mjs` 内建（调用 `WP4` 的 worker 接口） |",
  "| `P0-12` | 授权卡三宗罪 + `l1-action-cards` 丢卡修复 | `SEC-T11` | `verify-3.0-p0-security.mjs` 内建 |",
  "| `P0-13` | 投递去重收口与诚实阶段回执 | `SEC-T12` | `verify-3.0-delivery-idempotency.mjs` 导出 runner 由总入口调用，同时独立可跑 |",
  "| `P0-14` | 构建产物防自批扫描与迁移清单同步 | `SEC-T15` | `verify-3.0-p0-security.mjs` 内建（检查 `build-artifact-check.mjs` 输出与 `lib` 扫描结果） |",
  "",
  "| V1（英文键序与嵌套） | `{\"action\":\"grant.decide\",\"callId\":\"call_demo_001\",\"capabilityId\":\"superfish:project.read.v1\",\"decision\":\"allow\",\"scope\":\"project:prj_demo\",\"version\":1}` | 151 | `748ab5cfc4254417fc5146755ff76d982d9bfdfb114b416d5922243b3825f325` |",
  "| V2（含中文键与中文值、未转义非 ASCII） | `{\"actorId\":\"owner\",\"argsHash\":\"h1\",\"scopeId\":\"prj_01\",\"项目\":\"言纹\"}` | 72 | `4d92c4fe57d6fea3d771f1459ccaa2aef8fcbdc9f2376ee8202f03e123a5c40c` |",
  "| V3（整数/字符串金额/布尔/数组顺序/emoji 代理对 UTF-8） | `{\"amountCents\":\"1990\",\"count\":3,\"enabled\":true,\"items\":[\"a\",\"b\"],\"memo\":\"批注含emoji😀\"}` | 93 | `82a2289ef0dd2dd02db9ab1d856bd1857884776cb930b360264a82eadcd13990` |",
];
const ISOLATED_SPEC_DOC_01 = ISOLATED_SPEC_DOC_01_LINES.join("\n");

const ISOLATED_SPEC_DOC_02_LINES: readonly string[] = [
  "```sql",
  "CREATE TABLE sf_artifacts (",
  "  artifact_id TEXT PRIMARY KEY,                 -- 'art_' + ULID",
  "  project_id TEXT NOT NULL,                     -- 所属项目 ID（prj_...，强制存在）",
  "  kr_id TEXT,                                   -- 关联关键成果（可空=未挂 KR 的成果池条目）",
  "  stream_id TEXT,                               -- 归属工作线（可空）",
  "  title TEXT NOT NULL,",
  "  artifact_kind TEXT NOT NULL CHECK (artifact_kind IN (",
  "    'markdown','text','code','image','video','audio','pdf','spreadsheet',",
  "    'document','archive','link','other'",
  "  )),",
  "  origin_kind TEXT NOT NULL CHECK (origin_kind IN (",
  "    'presented','produced','kr_submission','manual','vault_save','external_link'",
  "  )),",
  "  origin_session_uid TEXT,                      -- 产生它的会话（可溯源、可跳回）",
  "  origin_event_seq INTEGER,                     -- 若来自会话事件，记 seq（配合 msgId 溯源）",
  "  origin_membership_id TEXT,",
  "  current_version_id TEXT,                      -- 当前最新捕获版本 ID（版本行本身在子表）",
  "  visibility_scope TEXT NOT NULL DEFAULT 'shared'",
  "    CHECK (visibility_scope IN ('owner_only','self_and_owner','scoped','shared')),",
  "  lifecycle TEXT NOT NULL DEFAULT 'active'",
  "    CHECK (lifecycle IN ('active','archived','trashed')),  -- trashed 默认列表绝不返回",
  "  pinned INTEGER NOT NULL DEFAULT 0,",
  "  created_by_kind TEXT NOT NULL,",
  "  created_by_id TEXT NOT NULL,",
  "  human_touched INTEGER NOT NULL DEFAULT 0,",
  "  created_at TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL",
  ")",
  "",
  "CREATE TABLE sf_artifact_annotations (",
  "  annotation_id TEXT PRIMARY KEY,               -- 'ann_' + ULID",
  "  artifact_id TEXT NOT NULL REFERENCES sf_artifacts(artifact_id),",
  "  version_id TEXT NOT NULL REFERENCES sf_artifact_versions(version_id), -- 钉死在哪一版上",
  "  anchor_type TEXT NOT NULL CHECK (anchor_type IN (",
  "    'text_quote','line_range','time_offset','rect_region','table_cell','dom_region','general'",
  "  )),",
  "  anchor_json TEXT NOT NULL DEFAULT '{}',       -- 如 {\"startLine\":12,\"endLine\":18} / {\"startSec\":42.0,\"endSec\":45.5} / {\"quote\":\"...\",\"prefix\":\"...\",\"suffix\":\"...\"}",
  "  body TEXT NOT NULL,                           -- 批注意见原文（owner 或伙伴写的）",
  "  author_kind TEXT NOT NULL CHECK (author_kind IN ('human','bot')),",
  "  author_id TEXT NOT NULL,",
  "  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','addressed','resolved','archived')),",
  "  resolved_in_version_id TEXT,                  -- 哪一版交付被标为处理了它（便于 owner 回看对照）",
  "  reply_note TEXT NOT NULL DEFAULT '',          -- AI 提交新版时针对这条意见的回复说明",
  "  created_at TEXT NOT NULL,",
  "  resolved_at TEXT",
  ")",
  "",
  "CREATE TABLE sf_project_materials (",
  "  material_id TEXT PRIMARY KEY,                 -- 'pm_' + ULID",
  "  project_id TEXT NOT NULL,",
  "  title TEXT NOT NULL,",
  "  kind TEXT NOT NULL DEFAULT 'document' CHECK (kind IN ('document','image','code','data','link','archive','other')),",
  "  ref_kind TEXT NOT NULL CHECK (ref_kind IN ('artifact_version','path','link','vault_doc')),",
  "  ref_id TEXT NOT NULL,                         -- version_id / 规范路径 / URL / doc_id",
  "  content_sha256 TEXT,                          -- 收录时哈希（用于去重与变更提示）",
  "  category TEXT NOT NULL DEFAULT '未分类',",
  "  source_kind TEXT NOT NULL CHECK (source_kind IN (",
  "    'auto_presented','auto_produced','auto_attachment','manual_add','promoted_from_library','artifact_linked'",
  "  )),",
  "  source_session_uid TEXT,",
  "  pinned INTEGER NOT NULL DEFAULT 0,",
  "  lifecycle TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active','trashed')),",
  "  created_by_kind TEXT NOT NULL,",
  "  created_by_id TEXT NOT NULL,",
  "  created_at TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL,",
  "  UNIQUE (project_id, ref_kind, ref_id)         -- 同项目同来源文件不重复入库刷屏",
  ")",
  "",
  "CREATE TABLE sf_storage_bindings (",
  "  binding_id TEXT PRIMARY KEY,                  -- 'sbd_' + ULID",
  "  role TEXT NOT NULL CHECK (role IN (",
  "    'external_vault','workspace_root','artifact_source','backup_target','mirror_source'",
  "  )),",
  "  uri TEXT NOT NULL UNIQUE,                     -- 'sf://external/<binding_id>' 规范句柄",
  "  current_path TEXT NOT NULL,                   -- 当前解析出的绝对路径（由本注册表维护，非正文引用）",
  "  volume_serial TEXT,                           -- Windows 卷序列号（防盘符漂移静默指错目录！）",
  "  volume_label TEXT,                            -- 卷标（如「资料盘」给人看）",
  "  volume_guid TEXT,                             -- 卷 GUID（\\\\?\\Volume{...}\\ 持久标识）",
  "  health TEXT NOT NULL DEFAULT 'online' CHECK (health IN ('online','missing','readonly','degraded')),",
  "  health_detail TEXT,                           -- 例如「盘符 E: 不存在（原卷标：资料盘），检测到同卷序列号在 F:」",
  "  last_checked_at TEXT,",
  "  mirror_enabled INTEGER NOT NULL DEFAULT 0,    -- 仅对轻量文本/md 元数据允许可选单向镜像",
  "  write_policy TEXT NOT NULL DEFAULT 'read_index' CHECK (write_policy IN ('read_index','managed_write')),",
  "  label TEXT NOT NULL,                          -- 人话名称（如「安逸 Obsidian 知识库」）",
  "  created_at TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL",
  ")",
  "",
  "CREATE TABLE sf_storage_path_aliases (",
  "  alias_id TEXT PRIMARY KEY,",
  "  alias_prefix TEXT NOT NULL,                   -- 例如 'C:\\\\Users\\\\...\\\\.dsh'（原文脱敏示例）或旧数据根前缀",
  "  canonical_prefix TEXT NOT NULL,               -- realpath 归一后的物理前缀",
  "  kind TEXT NOT NULL CHECK (kind IN ('junction','drive_move','relocated_root')),",
  "  created_at TEXT NOT NULL,",
  "  UNIQUE (alias_prefix, canonical_prefix)",
  ")",
  "",
  "CREATE TABLE sf_scan_grants (",
  "  grant_id TEXT PRIMARY KEY,                    -- 'sg_' + 32位随机hex（不可猜测，相当于临时只读凭证）",
  "  scope_hash TEXT NOT NULL,                     -- 所选数据源+目录清单+排除规则的 canonical 哈希",
  "  scope_json TEXT NOT NULL,                     -- 明确勾选的数据源类型与目录根数组",
  "  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','expired')),",
  "  expires_at TEXT NOT NULL,                     -- 默认 2 小时有效（冷启动 A 大规模扫描给足时间）",
  "  created_by_peer TEXT NOT NULL,",
  "  created_at TEXT NOT NULL,",
  "  revoked_at TEXT",
  ")",
  "",
  "CREATE TABLE sf_onboarding_runs (",
  "  run_id TEXT PRIMARY KEY,                      -- 'obr_' + ULID",
  "  kind TEXT NOT NULL CHECK (kind IN ('project_scan','folder_ingest')),",
  "  status TEXT NOT NULL CHECK (status IN (",
  "    'granted','scanning','scanned','generating','preview',",
  "    'awaiting_review','confirming','confirmed','partially_failed',",
  "    'paused','cancelled','rolled_back','failed'",
  "  )),",
  "  grant_id TEXT,                                -- A 必须持有效 scanGrantId；B 目录单源可用简化授权记录",
  "  scope_hash TEXT NOT NULL,",
  "  config_json TEXT NOT NULL,                    -- { localRulesOnly, piiMask:true, excludeKeywords[], excludePaths[], modelRef?, targetVaultDir?, categories[] }",
  "  progress_json TEXT NOT NULL DEFAULT '{}',     -- { sessionsTotal, sessionsScanned, realMessagesKept, clustersFound, filesTotal, filesScanned, bytesRead, itemsDone, itemsParked, draftDocs, draftMemories }",
  "  usage_json TEXT NOT NULL DEFAULT '{}',        -- { llmCalls, inputTokens, outputTokens, estimatedCostUnits, tokenSource: 'provider'|'estimated' }",
  "  budget_limit_json TEXT NOT NULL DEFAULT '{}', -- { maxLlmCalls, maxTokens }（每次 run 硬上限，到点转 paused 请用户决定是否追加，绝不静默烧钱或躺进旧 parked 黑盒）",
  "  draft_json TEXT,                              -- 暂存草案（仅脱敏摘要与结构化草案，确认前 0 正式业务表写入）",
  "  applied_manifest_json,                        -- 见下方说明（精确记录每次创建/修改的 ID 与改前值，供一键撤销）",
  "  version INTEGER NOT NULL DEFAULT 1,           -- 乐观锁（预览确认传 baseVersion 防旧页面重复确认）",
  "  error_message_zh TEXT,",
  "  created_by TEXT NOT NULL,",
  "  created_at TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL,",
  "  finished_at TEXT",
  ")",
  "",
  "CREATE TABLE sf_onboarding_items (",
  "  item_id TEXT PRIMARY KEY,                     -- 'obi_' + ULID",
  "  run_id TEXT NOT NULL REFERENCES sf_onboarding_runs(run_id),",
  "  item_key TEXT NOT NULL,                       -- 簇ID / 文件相对路径 / sessionId（同 run 内唯一）",
  "  source_ref_json TEXT NOT NULL,                -- { sessionIds?: [...], paths?: [...], relPath?: string }（仅引用指针）",
  "  content_sha256 TEXT,                          -- 源内容哈希（用于去重与续跑跳过未变项）",
  "  status TEXT NOT NULL CHECK (status IN (",
  "    'pending','reading','extracting','extracted','skipped','failed','parked',",
  "    'imported','adopted','rolled_back'",
  "  )),",
  "  result_json TEXT,                             -- 该簇摘要 / 该分片提炼出的草稿正文片段（已脱敏）",
  "  error_code TEXT,",
  "  skip_reason TEXT,                             -- 跳过原因（黑名单目录/超大文件/二进制/重复哈希/0 真人发言）",
  "  created_at TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL,",
  "  UNIQUE (run_id, item_key)",
  ")",
  "```",
  "",
  "   - 字段：`forward_id` PK、`client_request_id TEXT NOT NULL UNIQUE`、`source_session_uid`、`source_session_title`、`source_locator_json`（`{type:'message'|'turn'|'text_selection'|'artifact', messageId?, turnSeq?, quoteText?}`）、`speaker_label`、`quote_text`（脱敏后快照，上限 32KB 超长截断并注明原文长度与出处链接）、`note`、`target_kind`（`'steering_room'|'dsh_session'|'external_card'`）、`target_project_id`、`target_session_uid`、`delivery_mode`（`'room_send'|'draft_only'|'send_now'|'external_bridge'|'copy_card'`）、`status`（`'drafted'|'sent'|'failed'`）、`receipt_room_message_id`、`receipt_prompt_request_id`、`error_message`、`created_by_kind`（`'human'|'bot'`）、`created_by_id`、`created_at`。",
  "",
  "quest_id UNIQUE`、`project_id`、`status`（`running|succeeded|partial_failed`）、`steps_json`（各步骤名称/状态/错误码/产出 ID）、`cre",
  "",
  "6-282` 已核实全文纯 SQL 无内部事务包裹）写入 `proposedByKind: 'bot'`、`proposedById: 'onboarding:<runId>'`（CHECK 允许 `'",
];
const ISOLATED_SPEC_DOC_02 = ISOLATED_SPEC_DOC_02_LINES.join("\n");

const ISOLATED_SPEC_DOC_03_LINES: readonly string[] = [
  "| `/artifacts`、`/artifact-versions`、`/annotations`、`/materials` 开头 | `['/artifacts', '/projects', '/overview', '/one-self', '/delivery']` |",
  "| `/memberships`、`/agent-seats` 开头 | `['/projects', '/bots', '/sessions', '/overview', '/avatars', '/orchestration']` |",
  "| `/bots`、`/functions` 开头（角色、头像、挂载、修订、发布） | `['/bots', '/functions', '/skills', '/projects', '/overview']` |",
  "| `/sessions`、`/forward` 开头（转发到会话、唤醒、改名、session-open） | `['/sessions', '/projects', '/overview', '/steering']` |",
  "| `/steering`、`/rooms`、`/room-messages` 开头 | `['/steering', '/projects', '/overview', '/inbox', '/tickets']` |",
  "| `/vault`、`/knowledge` 开头（新建、更新、导入、回滚、恢复、relink、save-from-artifact） | `['/vault', '/graph', '/truth', '/search', '/overview', '/library-study']` |",
  "| `/memories`、`/evolution` 开头（记忆提案、采纳、批采纳、忘记、评分） | `['/memory', '/memories', '/evolution', '/graph', '/truth', '/one-self', '/overview']` |",
  "| `/truth` 开头（可见性调整、核对、forget） | `['/truth', '/memory', '/vault', '/graph', '/overview', '/one-self']` |",
  "| `/credentials`、`/library` 开头（资料库 save/accept/ignore/archive/link/grant） | `['/library', '/projects', '/overview']`（凭据本身内容不走缓存见黑名单） |",
  "| `/capabilities`、`/policies`、`/approvals` 开头 | `['/capabilities', '/policies', '/inbox', '/tickets', '/one-self', '/overview', '/settings']` |",
  "| `/onboarding`、`/kb-ingest` 开头 | `['/onboarding', '/projects', '/streams', '/bots', '/sessions', '/vault', '/memory', '/overview', '/evolution']` |",
  "| `/placements`、`/orchestration`、`/exec` 开头 | `['/orchestration', '/placements', '/sessions', '/projects', '/overview', '/runtime-options']` |",
  "| `/backups`、`/storage` 开头（绑定、迁移、恢复） | `['/storage', '/backups', '/settings', '/overview']` |",
  "| `/companion`、`/one-self` 开头（对话、自我、核心记忆、偏好、随身开关） | `['/companion', '/one-self', '/overview']`（若改的是模型/配置再附加 `/settings`） |",
  "| `/settings` 开头 | `['/settings', '/overview', '/prefs']` |",
  "",
  "2. **关键路径的跨域精确附加规则（在首段规则之上做并集）**：即便路径以 `/projects` 开头，如果子路径含 `deliveries` 或 `artifacts`，把 `/artifacts` 加进失效集；如果子路径含 `key-results` 或 `proposals`，附加 `/projects` 详情页所有细分缓存 key（按 `['projects']` 前缀全失效对应项目详情缓存，简单可靠不残留旧 KR 详情缓存）；如果是删除/归档/退回操作，**同时使关联列表缓存立即作废并触发重新拉取**（不只标记 stale 等下次 focus 才拉——用户正盯着当前页呢！失效后若该 SWR key 有活跃订阅者立即触发 revalidate）。",
  "3. **未知路径兜底与开发期告警**：若一个写请求所有规则都没匹配上：① 兜底失效 `['/overview', '/projects', '/sessions', '/bots', '/one-self']`（比只失效 `/overview` 安全得多）；② 在开发/预览环境 `console.warn('[SuperFish cache] 写接口未配置精确失效规则，已执行宽失效：' + url)`——开发者一眼看见立刻把规则补进上表。同时新增一个**轻量静态测试**扫描 `src/host/routes/` 中所有 `method === \"POST\"` / `\"PUT\"` 路由的子路径前缀，检查每一条是否至少命中上表中的一条规则（未命中直接 `EXIT 1` 让测试变红！）——从 CI 门禁上强制「加路由必配缓存失效」，以后永远不会再出现漏配导致删了还显示！",
];
const ISOLATED_SPEC_DOC_03 = ISOLATED_SPEC_DOC_03_LINES.join("\n");

function sha256LfHex(content: string): string {
  const norm = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return createHash("sha256").update(Buffer.from(norm, "utf8")).digest("hex");
}

/** Extract a single CREATE TABLE DDL statement (balanced parentheses, single-quote aware). */
function extractCreateTableBlock(sqlText: string, tableName: string): string | null {
  const norm = sqlText.replace(/\r\n/g, "\n");
  const re = new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${tableName}\\b\\s*\\(`, "i");
  const m = re.exec(norm);
  if (!m) return null;
  const openIdx = norm.indexOf("(", m.index);
  return sliceBalancedParens(norm, openIdx);
}

function sliceBalancedParens(text: string, openIdx: number): string | null {
  if (openIdx < 0 || text[openIdx] !== "(") return null;
  let depth = 0;
  let inStr = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i += 1;
        } else {
          inStr = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inStr = true;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(openIdx, i + 1);
    }
  }
  return null;
}

/** Extract exact ordered string list inside `<column> IN ('a','b',...)` within a DDL snippet. */
function extractColumnCheckValues(tableDdl: string | null, column: string): string[] | null {
  if (tableDdl === null) return null;
  const norm = tableDdl.replace(/\r\n/g, "\n");
  const re = new RegExp(`\\b${column}\\b\\s+TEXT[\\s\\S]{0,240}?\\bCHECK\\s*\\(`, "i");
  const m = re.exec(norm);
  if (!m) return null;
  const checkOpen = norm.indexOf("(", m.index + m[0].lastIndexOf("CHECK"));
  const checkBody = sliceBalancedParens(norm, checkOpen);
  if (checkBody === null) return null;
  const inRe = new RegExp(`\\b${column}\\b\\s+IN\\s*\\(`, "i");
  const inMatch = inRe.exec(checkBody);
  if (!inMatch) return null;
  const inOpen = checkBody.indexOf("(", inMatch.index);
  const listBody = sliceBalancedParens(checkBody, inOpen);
  if (listBody === null) return null;
  return [...listBody.matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

/** Extract the full verbatim `CREATE TABLE <name> (...)` statement (from keyword to closing paren). */
function extractCreateTableStatement(sqlText: string, tableName: string): string | null {
  const norm = sqlText.replace(/\r\n/g, "\n");
  const re = new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${tableName}\\b\\s*\\(`, "i");
  const m = re.exec(norm);
  if (!m) return null;
  const openIdx = norm.indexOf("(", m.index);
  const body = sliceBalancedParens(norm, openIdx);
  if (body === null) return null;
  return norm.slice(m.index, openIdx + body.length);
}

/** Extract `<column> IN (...)` values from a standalone column CHECK clause (e.g. ALTER TABLE ADD COLUMN). */
function extractCheckClauseColumnValues(sqlText: string, column: string): string[] | null {
  const norm = sqlText.replace(/\r\n/g, "\n");
  const re = new RegExp(`(?:ADD\\s+COLUMN\\s+)?\\b${column}\\b\\s+TEXT\\b[\\s\\S]{0,160}?\\bCHECK\\s*\\(`, "i");
  const m = re.exec(norm);
  if (!m) return null;
  const checkOpen = norm.indexOf("(", m.index + m[0].lastIndexOf("CHECK"));
  const checkBody = sliceBalancedParens(norm, checkOpen);
  if (checkBody === null) return null;
  const inMatch = new RegExp(`\\b${column}\\b\\s+IN\\s*\\(`, "i").exec(checkBody);
  if (!inMatch) return null;
  const listBody = sliceBalancedParens(checkBody, checkBody.indexOf("(", inMatch.index));
  if (listBody === null) return null;
  return [...listBody.matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

interface BaselineJsonShape {
  schemaVersion: number;
  frozenAt: string;
  baseCommit: string;
  canonicalization: string;
  files: Record<string, string>;
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as BaselineJsonShape;

describe("v3-wp0 Phase 0 contract v1 baseline snapshot", () => {
  it("contract-baseline.json has exact schemaVersion/canonicalization metadata and 12 sorted file keys", () => {
    expect(baseline.schemaVersion).toBe(1);
    expect(baseline.canonicalization).toBe("LF-normalized-utf8");
    expect(typeof baseline.frozenAt).toBe("string");
    expect(Number.isNaN(Date.parse(baseline.frozenAt))).toBe(false);
    expect(baseline.baseCommit).toMatch(/^[0-9a-f]{7,40}$/);
    expect(Object.keys(baseline.files)).toEqual(EXPECTED_BASELINE_KEYS);
    expect(Object.keys(baseline.files).length).toBe(12);
  });

  it("directory holds exactly the 12 baseline .ts files plus contract-baseline.json (13 entries, PM ruling B)", () => {
    const entries = readdirSync(CONTRACT_DIR).sort();
    expect(entries).toEqual(EXPECTED_DIR_ENTRIES);
  });

  it("every frozen .ts file sha256 (LF-normalized UTF-8 bytes) matches baseline exactly", () => {
    for (const [rel, expectedSha] of Object.entries(baseline.files)) {
      const raw = readFileSync(join(REPO_ROOT, rel), "utf8");
      expect(sha256LfHex(raw), rel).toBe(expectedSha);
    }
  });

  it("aggregate index.ts re-exports every runtime export of all 11 domain contract modules by identity", () => {
    const domainModules: Array<[string, Record<string, unknown>]> = [
      ["contract-artifacts", artifacts],
      ["contract-bots", bots],
      ["contract-capabilities", capabilities],
      ["contract-forward", forward],
      ["contract-onboarding", onboarding],
      ["contract-oneself", oneself],
      ["contract-orchestration", orchestration],
      ["contract-storage", storage],
      ["contract-truth", truth],
      ["contract-vault-study", vaultStudy],
      ["routes-cache-map", routesCache],
    ];
    const barrelRecord = barrel as unknown as Record<string, unknown>;
    for (const [modName, mod] of domainModules) {
      const runtimeKeys = Object.keys(mod);
      expect(runtimeKeys.length).toBeGreaterThan(5);
      for (const key of runtimeKeys) {
        expect(Object.prototype.hasOwnProperty.call(barrelRecord, key), `${modName} export ${key} missing in index.ts`).toBe(true);
        expect(barrelRecord[key], `${modName} export ${key} identity mismatch`).toBe(mod[key]);
      }
    }
  });
});

describe("v3-wp0 core closed-set enums (exact element and order assertions)", () => {
  it("Placement six-level chain and related placement closed sets", () => {
    expect(orchestration.PLACEMENT_LAYERS).toEqual([
      "task_override",
      "session",
      "membership",
      "stream",
      "bot_preference",
      "system_default",
    ]);
    expect(orchestration.PLACEMENT_TARGET_KINDS).toEqual([
      "session",
      "membership",
      "stream",
      "bot_preference",
      "system_default",
    ]);
    expect(orchestration.PLACEMENT_LOCK_MODES).toEqual(["inherit", "keep", "fixed"]);
    expect(orchestration.PLACEMENT_CREDENTIAL_OWNERS).toEqual(["target_device", "central_bridge"]);
  });

  it("runtimeKind effective set (4) vs DDL column CHECK set (5 incl inherit)", () => {
    expect(orchestration.RUNTIME_KINDS).toEqual([
      "local_dsh",
      "remote_dsh_worker",
      "external_subagent",
      "external_cli",
    ]);
    expect(orchestration.PLACEMENT_RUNTIME_KIND_COLUMN_VALUES).toEqual([
      "inherit",
      "local_dsh",
      "remote_dsh_worker",
      "external_subagent",
      "external_cli",
    ]);
  });

  it("ownerMode closed set", () => {
    expect(oneself.OWNER_MODES).toEqual(["owner_assigned", "delegated_bot", "autonomous_policy"]);
  });

  it("sf_capability_approval_tickets close_reason and related ticket CHECK sets", () => {
    expect(capabilities.APPROVAL_TICKET_CLOSE_REASONS).toEqual([
      "CONSUMED",
      "OWNER_DENIED",
      "OWNER_CANCELLED",
      "REQUEST_ABORTED",
      "APPROVAL_TIMEOUT",
    ]);
    expect(capabilities.CAPABILITY_TICKET_CLOSE_REASONS).toBe(capabilities.APPROVAL_TICKET_CLOSE_REASONS);
    expect(capabilities.APPROVAL_TICKET_STATUSES).toEqual(["pending", "consumed", "denied", "cancelled", "expired"]);
    expect(capabilities.APPROVAL_TICKET_DECISIONS).toEqual(["allow", "deny"]);
    expect(capabilities.APPROVAL_CLOSED_BY_KINDS).toEqual(["human", "runtime"]);
    expect(capabilities.CAPABILITY_RISK_CLASSES).toEqual(["read", "write", "egress", "execute", "destructive"]);
    expect(capabilities.EXECUTION_COMMAND_STATES).toEqual(["queued", "running", "succeeded", "failed"]);
    expect(capabilities.PDP_DECISION_KINDS).toEqual(["allow_policy", "ask_owner", "deny"]);
  });

  it("lease liveness tri-state, unknown reasons and recovery review_state closed sets", () => {
    expect(orchestration.LEASE_LIVENESS_STATES).toEqual(["alive", "dead", "unknown"]);
    expect(orchestration.PROCESS_UNKNOWN_REASONS).toEqual(["timeout", "query_error", "bad_pid", "parse_error"]);
    expect(orchestration.LEASE_REVIEW_STATES).toEqual(["indeterminate_review", "abandoned_quarantined"]);
  });

  it("honest delivery stage and sf_delivery_claims state closed sets", () => {
    expect(orchestration.DELIVERY_STAGES).toEqual(["queued", "host_queued", "processing", "acknowledged"]);
    expect(orchestration.DELIVERY_CLAIM_STATES).toEqual(["claimed", "running", "accepted", "delivered", "failed"]);
    expect(orchestration.DELIVERY_STAGE_HINTS_ZH).toEqual({
      queued: "已写入投递队列",
      host_queued: "已递交宿主会话队列",
      processing: "对方已开始处理",
      acknowledged: "已回执",
    });
  });

  it("truth visibility and truth object closed sets", () => {
    expect(truth.TRUTH_VISIBILITY_SCOPES).toEqual(["owner_only", "self_and_owner", "scoped", "shared"]);
    expect(truth.TRUTH_KINDS).toEqual(["knowledge_doc", "memory", "core_memory", "self_profile"]);
    expect(truth.TRUTH_LIFECYCLES).toEqual(["proposed", "active", "superseded", "stale", "forgotten", "trashed"]);
    expect(truth.TRUTH_SCOPE_KINDS).toEqual(["project", "bot", "stream"]);
    expect(truth.TRUTH_SURFACE_SPACES).toEqual(["L-A", "L-B", "L-C"]);
    expect(truth.TRUTH_VIEWER_KINDS).toEqual(["human_owner", "self", "bot", "external_agent"]);
    expect(truth.TRUTH_SOURCE_REF_STATUSES).toEqual(["ok", "changed", "missing", "forgotten", "unresolved"]);
    expect(truth.TRUTH_SOURCE_REF_KINDS).toEqual([
      "corpus_segment",
      "session_event",
      "vault_doc_version",
      "artifact_version",
      "truth_version",
      "file_path",
      "url",
      "conversation_thread",
    ]);
  });

  it("artifact lifecycle and related D1 closed sets", () => {
    expect(artifacts.ARTIFACT_LIFECYCLES).toEqual(["active", "archived", "trashed"]);
    expect(artifacts.ARTIFACT_KINDS).toEqual([
      "markdown",
      "text",
      "code",
      "image",
      "video",
      "audio",
      "pdf",
      "spreadsheet",
      "document",
      "archive",
      "link",
      "other",
    ]);
    expect(artifacts.ARTIFACT_ORIGIN_KINDS).toEqual([
      "presented",
      "produced",
      "kr_submission",
      "manual",
      "vault_save",
      "external_link",
    ]);
    expect(artifacts.ARTIFACT_ANNOTATION_STATUSES).toEqual(["open", "addressed", "resolved", "archived"]);
    expect(artifacts.PROJECT_MATERIAL_LIFECYCLES).toEqual(["active", "trashed"]);
  });

  it("One Self turn / origin_surface, directory picker, forward, storage, bot and onboarding closed sets", () => {
    expect(oneself.ONE_SELF_TURN_STATES).toEqual([
      "queued",
      "running_model",
      "awaiting_owner",
      "executing_tool",
      "completed",
      "failed",
      "cancelled",
    ]);
    expect(oneself.ONE_SELF_ORIGIN_SURFACES).toEqual(["home", "overlay_pet", "side_tab", "quick_modal", "external"]);
    expect(storage.DIRECTORY_PICKER_MODES).toEqual(["official", "allowlist_tree"]);
    expect(onboarding.ONBOARDING_DIRECTORY_PICKER_MODES).toEqual(["official", "allowlist_tree"]);
    expect(forward.FORWARD_TARGET_KINDS).toEqual(["steering_room", "dsh_session", "external_card"]);
    expect(forward.FORWARD_DELIVERY_MODES).toEqual(["room_send", "draft_only", "send_now", "external_bridge", "copy_card"]);
    expect(forward.FORWARD_RECORD_STATUSES).toEqual(["drafted", "sent", "failed"]);
    expect(forward.FORWARD_SOURCE_LOCATOR_TYPES).toEqual(["message", "turn", "text_selection", "artifact"]);

    expect(onboarding.SCAN_GRANT_STATUSES).toEqual(["active", "revoked", "expired"]);
    expect(onboarding.ONBOARDING_RUN_KINDS).toEqual(["project_scan", "folder_ingest"]);
    expect(onboarding.ONBOARDING_RUN_STATUSES).toEqual([
      "granted",
      "scanning",
      "scanned",
      "generating",
      "preview",
      "awaiting_review",
      "confirming",
      "confirmed",
      "partially_failed",
      "paused",
      "cancelled",
      "rolled_back",
      "failed",
    ]);
    expect(onboarding.ONBOARDING_ITEM_STATUSES).toEqual([
      "pending",
      "reading",
      "extracting",
      "extracted",
      "skipped",
      "failed",
      "parked",
      "imported",
      "adopted",
      "rolled_back",
    ]);
    expect(onboarding.KR_PROPOSED_BY_KINDS).toEqual(["bot", "human", "panel"]);
    expect(onboarding.ONBOARDING_MEMORY_CANDIDATE_KINDS).toEqual(["rule", "lesson", "procedure", "preference"]);
    expect(onboarding.ONBOARDING_MEMORY_SCOPE_SUGGESTIONS).toEqual(["project", "general"]);

    expect(bots.BOT_STATUSES).toEqual(["active", "paused", "retired"]);
    expect(bots.BOT_KINDS).toEqual(["agent", "tool_carrier"]);
    expect(bots.BOT_SCOPE_KINDS).toEqual(["project", "org"]);
    expect(bots.FUNCTION_LEVELS).toEqual(["L1", "L2", "L3"]);
    expect(bots.FUNCTION_STATUSES).toEqual(["draft", "review", "published", "blocked", "deprecated", "retired"]);
    expect(bots.FUNCTION_REVISION_STATUSES).toEqual([
      "draft",
      "proposed",
      "admitted",
      "published",
      "superseded",
      "rolled_back",
      "rejected",
      "withdrawn",
    ]);
    expect(bots.BOT_PROVISION_ROLES).toEqual(["worker", "leader", "pm"]);
    expect(bots.BOT_PROVISION_RUN_STATUSES).toEqual(["running", "succeeded", "partial_failed"]);
    expect(bots.BOT_SKILL_RESOLUTIONS).toEqual(["session", "flagship_fallback", "none"]);

    expect(storage.STORAGE_BINDING_ROLES).toEqual([
      "external_vault",
      "workspace_root",
      "artifact_source",
      "backup_target",
      "mirror_source",
    ]);
    expect(storage.STORAGE_BINDING_HEALTHS).toEqual(["online", "missing", "readonly", "degraded"]);
    expect(storage.STORAGE_WRITE_POLICIES).toEqual(["read_index", "managed_write"]);
    expect(storage.STORAGE_BOOTSTRAP_PHASES).toEqual(["boot_unverified", "committed", "normal"]);
    expect(storage.STORAGE_MIGRATION_PHASES).toEqual(["planned", "copying", "verifying", "switching", "completed"]);
    expect(vaultStudy.VAULT_IMPORT_SOURCE_KINDS).toEqual(["feishu", "markdown", "folder", "ai_ingest"]);
    expect(vaultStudy.ONBOARDING_VAULT_SOURCE_KINDS).toEqual(["folder", "ai_ingest"]);

    const expectedSecIds = Array.from({ length: 15 }, (_, i) => `SEC-T${String(i + 1).padStart(2, "0")}`);
    expect(capabilities.SEC_GATE_CASE_IDS).toEqual(expectedSecIds);
    expect(capabilities.P0_SECURITY_ITEM_IDS.length).toBe(14);
  });
});

describe("v3-wp0 three-way reconciliation: contract vs isolated planning spec fixtures vs SQL DDL / migrations", () => {
  it("shipped migration SQL CHECK sets always match contract closed sets (in-repo, non-skippable)", () => {
    const controlMigDir = join(REPO_ROOT, "src/storage/migrations/control");
    const memoryMigDir = join(REPO_ROOT, "src/storage/migrations/memory");
    const readMig = (dir: string, prefix: string): string => {
      const file = readdirSync(dir).find((n) => n.startsWith(prefix) && n.endsWith(".sql"));
      expect(file, `migration starting with ${prefix} must exist`).toBeDefined();
      return readFileSync(join(dir, file as string), "utf8").replace(/\r\n/g, "\n");
    };

    const m0001Control = readMig(controlMigDir, "0001_");
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Control, "sf_bots"), "status")).toEqual(bots.BOT_STATUSES);
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Control, "sf_bots"), "scope_kind")).toEqual(bots.BOT_SCOPE_KINDS);
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Control, "sf_functions"), "status")).toEqual(bots.FUNCTION_STATUSES);
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Control, "sf_functions"), "level")).toEqual(bots.FUNCTION_LEVELS);
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Control, "sf_function_revisions"), "status")).toEqual(bots.FUNCTION_REVISION_STATUSES);

    const m0021 = readMig(controlMigDir, "0021_");
    expect(extractColumnCheckValues(m0021, "kind")).toEqual(bots.BOT_KINDS);

    const m0013 = readMig(controlMigDir, "0013_");
    expect(extractColumnCheckValues(extractCreateTableBlock(m0013, "sf_kr_proposals") ?? m0013, "proposed_by_kind")).toEqual(
      onboarding.KR_PROPOSED_BY_KINDS,
    );

    const m0043 = readMig(controlMigDir, "0043_");
    const legacyCloseReasons = extractColumnCheckValues(extractCreateTableBlock(m0043, "sf_companion_capability_grant_requests"), "close_reason");
    expect(legacyCloseReasons).toEqual(["OWNER_DENIED", "OWNER_CANCELLED", "REQUEST_EXPIRED", "GRANT_EXPIRED_UNUSED", "OWNER_GRANT_CONSUMED"]);
    expect(legacyCloseReasons).not.toEqual(capabilities.APPROVAL_TICKET_CLOSE_REASONS);

    const m0023 = readMig(controlMigDir, "0023_");
    const jobStatuses = extractColumnCheckValues(extractCreateTableBlock(m0023, "sf_avatar_jobs"), "status");
    expect(jobStatuses).toContain("indeterminate");
    for (const reviewState of orchestration.LEASE_REVIEW_STATES) {
      expect(jobStatuses).not.toContain(reviewState);
    }

    const m0002 = readMig(controlMigDir, "0002_");
    const metaBlock = extractCreateTableBlock(m0002, "sf_vault_doc_meta");
    expect(metaBlock).not.toBeNull();
    expect(vaultStudy.VAULT_DOC_META_DATABASE).toBe("control");
    for (const col of vaultStudy.VAULT_DOC_META_CURRENT_COLUMNS) {
      expect(metaBlock as string).toContain(col);
    }
    expect(metaBlock as string).not.toContain("content_sha256");
    expect(vaultStudy.VAULT_DOC_META_CURRENT_COLUMNS).toEqual(["doc_id", "category", "summary", "analyzed_batch_id", "updated_at"]);

    const m0001Memory = readMig(memoryMigDir, "0001_");
    expect(extractColumnCheckValues(extractCreateTableBlock(m0001Memory, "vault_import_batches"), "source_kind")).toEqual(
      vaultStudy.VAULT_IMPORT_SOURCE_KINDS,
    );
  });

  it("planning doc 01 SQL DDL blocks and narrative closed sets reconcile with isolated spec fixture (non-skippable)", () => {
    const doc01 = ISOLATED_SPEC_DOC_01;
    expect(sha256LfHex(doc01)).toBe(SPEC_DOC_01_SHA256);

    const ticket = extractCreateTableBlock(doc01, "sf_capability_approval_tickets");
    expect(extractColumnCheckValues(ticket, "risk_class")).toEqual(capabilities.CAPABILITY_RISK_CLASSES);
    expect(extractColumnCheckValues(ticket, "status")).toEqual(capabilities.APPROVAL_TICKET_STATUSES);
    expect(extractColumnCheckValues(ticket, "decision")).toEqual(capabilities.APPROVAL_TICKET_DECISIONS);
    expect(extractColumnCheckValues(ticket, "close_reason")).toEqual(capabilities.APPROVAL_TICKET_CLOSE_REASONS);
    expect(extractColumnCheckValues(ticket, "closed_by_kind")).toEqual(capabilities.APPROVAL_CLOSED_BY_KINDS);

    const execCmd = extractCreateTableBlock(doc01, "sf_capability_execution_commands");
    expect(extractColumnCheckValues(execCmd, "state")).toEqual(capabilities.EXECUTION_COMMAND_STATES);

    const truthObj = extractCreateTableBlock(doc01, "truth_objects");
    expect(extractColumnCheckValues(truthObj, "kind")).toEqual(truth.TRUTH_KINDS);
    expect(extractColumnCheckValues(truthObj, "visibility_scope")).toEqual(truth.TRUTH_VISIBILITY_SCOPES);
    expect(extractColumnCheckValues(truthObj, "lifecycle")).toEqual(truth.TRUTH_LIFECYCLES);

    const tsr = extractCreateTableBlock(doc01, "truth_source_refs");
    expect(extractColumnCheckValues(tsr, "ref_kind")).toEqual(truth.TRUTH_SOURCE_REF_KINDS);
    expect(extractColumnCheckValues(tsr, "status")).toEqual(truth.TRUTH_SOURCE_REF_STATUSES);

    const catalog = extractCreateTableBlock(doc01, "sf_capability_catalog");
    expect(extractColumnCheckValues(catalog, "source")).toEqual(capabilities.CAPABILITY_CATALOG_SOURCES);
    expect(extractColumnCheckValues(catalog, "effect_kind")).toEqual(capabilities.CAPABILITY_EFFECT_KINDS);
    expect(extractColumnCheckValues(catalog, "default_policy")).toEqual(capabilities.PDP_DECISION_KINDS);
    expect(extractColumnCheckValues(catalog, "lifecycle")).toEqual(capabilities.CAPABILITY_CATALOG_LIFECYCLES);

    const plc = extractCreateTableBlock(doc01, "sf_placement_configs");
    expect(extractColumnCheckValues(plc, "target_kind")).toEqual(orchestration.PLACEMENT_TARGET_KINDS);
    expect(extractColumnCheckValues(plc, "runtime_kind")).toEqual(orchestration.PLACEMENT_RUNTIME_KIND_COLUMN_VALUES);
    expect(extractColumnCheckValues(plc, "lock_mode")).toEqual(orchestration.PLACEMENT_LOCK_MODES);
    expect(extractColumnCheckValues(plc, "credential_owner")).toEqual(orchestration.PLACEMENT_CREDENTIAL_OWNERS);

    const ot = extractCreateTableBlock(doc01, "sf_one_self_turns");
    expect(extractColumnCheckValues(ot, "origin_surface")).toEqual(oneself.ONE_SELF_ORIGIN_SURFACES);
    expect(extractColumnCheckValues(ot, "state")).toEqual(oneself.ONE_SELF_TURN_STATES);

    // Narrative closed-set ordering checks (Placement six chain, runtimeKind, ownerMode, visibility table, delivery claims, SEC IDs)
    const sixChainStart = doc01.indexOf("**六级继承链");
    expect(sixChainStart).toBeGreaterThan(0);
    const sixChainText = doc01.slice(sixChainStart, sixChainStart + 3000);
    let lastIdx = -1;
    for (const layer of orchestration.PLACEMENT_LAYERS) {
      const idx = sixChainText.indexOf(`\`${layer}\``);
      expect(idx, `placement layer ${layer} in doc order`).toBeGreaterThan(lastIdx);
      lastIdx = idx;
    }

    const rtSecStart = doc01.indexOf("`runtimeKind` 枚举：");
    expect(rtSecStart).toBeGreaterThan(0);
    const rtSec = doc01.slice(rtSecStart, rtSecStart + 1600);
    let rtLast = -1;
    for (const rk of orchestration.RUNTIME_KINDS) {
      const idx = rtSec.indexOf(`\`${rk}\``);
      expect(idx, `runtimeKind ${rk} in doc order`).toBeGreaterThan(rtLast);
      rtLast = idx;
    }

    const ownerModeStart = doc01.indexOf("`ownerMode` 枚举闭集");
    expect(ownerModeStart).toBeGreaterThan(0);
    const ownerModeSec = doc01.slice(ownerModeStart, ownerModeStart + 1500);
    let omLast = -1;
    for (const om of oneself.OWNER_MODES) {
      const idx = ownerModeSec.indexOf(`\`${om}\``);
      expect(idx).toBeGreaterThan(omLast);
      omLast = idx;
    }

    for (const v of truth.TRUTH_VISIBILITY_SCOPES) {
      expect(doc01).toContain(`| \`${v}\` |`);
    }
    expect(doc01).toContain("claimed|running|accepted|delivered|failed");
    for (const hint of Object.values(orchestration.DELIVERY_STAGE_HINTS_ZH)) {
      expect(doc01).toContain(`\`${hint}\``);
    }
    for (const tier of orchestration.EVIDENCE_TIERS) {
      expect(doc01).toContain(`\`${tier}\``);
    }
    for (const id of capabilities.SEC_GATE_CASE_IDS) {
      expect(doc01).toContain(`\`${id}\``);
    }

    // Negative parser/DDL sensitivity self-proof: tampering the DDL CHECK value breaks reconciliation.
    expect(ticket as string).toContain("'APPROVAL_TIMEOUT'");
    const tamperedTicket = (ticket as string).replace("'APPROVAL_TIMEOUT'", "'TAMPERED_TIMEOUT'");
    expect(extractColumnCheckValues(tamperedTicket, "close_reason")).not.toEqual(capabilities.APPROVAL_TICKET_CLOSE_REASONS);
  });

  it("planning doc 02 DDL blocks and doc 00 surface spaces reconcile with isolated spec fixtures (non-skippable)", () => {
    const doc02 = ISOLATED_SPEC_DOC_02;
    const doc00 = ISOLATED_SPEC_DOC_00;
    expect(sha256LfHex(doc02)).toBe(SPEC_DOC_02_SHA256);
    expect(sha256LfHex(doc00)).toBe(SPEC_DOC_00_SHA256);

    const art = extractCreateTableBlock(doc02, "sf_artifacts");
    expect(extractColumnCheckValues(art, "artifact_kind")).toEqual(artifacts.ARTIFACT_KINDS);
    expect(extractColumnCheckValues(art, "origin_kind")).toEqual(artifacts.ARTIFACT_ORIGIN_KINDS);
    expect(extractColumnCheckValues(art, "visibility_scope")).toEqual(truth.TRUTH_VISIBILITY_SCOPES);
    expect(extractColumnCheckValues(art, "lifecycle")).toEqual(artifacts.ARTIFACT_LIFECYCLES);

    const ann = extractCreateTableBlock(doc02, "sf_artifact_annotations");
    expect(extractColumnCheckValues(ann, "anchor_type")).toEqual(artifacts.ARTIFACT_ANNOTATION_ANCHOR_TYPES);
    expect(extractColumnCheckValues(ann, "status")).toEqual(artifacts.ARTIFACT_ANNOTATION_STATUSES);

    const mat = extractCreateTableBlock(doc02, "sf_project_materials");
    expect(extractColumnCheckValues(mat, "kind")).toEqual(artifacts.PROJECT_MATERIAL_KINDS);
    expect(extractColumnCheckValues(mat, "ref_kind")).toEqual(artifacts.PROJECT_MATERIAL_REF_KINDS);
    expect(extractColumnCheckValues(mat, "source_kind")).toEqual(artifacts.PROJECT_MATERIAL_SOURCE_KINDS);
    expect(extractColumnCheckValues(mat, "lifecycle")).toEqual(artifacts.PROJECT_MATERIAL_LIFECYCLES);

    const sb = extractCreateTableBlock(doc02, "sf_storage_bindings");
    expect(extractColumnCheckValues(sb, "role")).toEqual(storage.STORAGE_BINDING_ROLES);
    expect(extractColumnCheckValues(sb, "health")).toEqual(storage.STORAGE_BINDING_HEALTHS);
    expect(extractColumnCheckValues(sb, "write_policy")).toEqual(storage.STORAGE_WRITE_POLICIES);

    const sa = extractCreateTableBlock(doc02, "sf_storage_path_aliases");
    expect(extractColumnCheckValues(sa, "kind")).toEqual(storage.STORAGE_ALIAS_KINDS);

    const sg = extractCreateTableBlock(doc02, "sf_scan_grants");
    expect(extractColumnCheckValues(sg, "status")).toEqual(onboarding.SCAN_GRANT_STATUSES);
    const obr = extractCreateTableBlock(doc02, "sf_onboarding_runs");
    expect(extractColumnCheckValues(obr, "kind")).toEqual(onboarding.ONBOARDING_RUN_KINDS);
    expect(extractColumnCheckValues(obr, "status")).toEqual(onboarding.ONBOARDING_RUN_STATUSES);
    const obi = extractCreateTableBlock(doc02, "sf_onboarding_items");
    expect(extractColumnCheckValues(obi, "status")).toEqual(onboarding.ONBOARDING_ITEM_STATUSES);

    // Forward field enumerations and bot provision statuses appear verbatim in doc 02 text
    for (const v of forward.FORWARD_TARGET_KINDS) expect(doc02).toContain(`'${v}'`);
    for (const v of forward.FORWARD_DELIVERY_MODES) expect(doc02).toContain(`'${v}'`);
    for (const v of forward.FORWARD_RECORD_STATUSES) expect(doc02).toContain(`'${v}'`);
    expect(doc02).toContain("running|succeeded|partial_failed");
    expect(doc02).toContain("proposedByKind: 'bot'");

    for (const sp of truth.TRUTH_SURFACE_SPACES) expect(doc00).toContain(sp);

    // Negative parser/DDL sensitivity self-proof: tampering artifact_kind breaks reconciliation.
    expect(art as string).toContain("'markdown'");
    const tamperedArt = (art as string).replace("'markdown'", "'markdown_tampered'");
    expect(extractColumnCheckValues(tamperedArt, "artifact_kind")).not.toEqual(artifacts.ARTIFACT_KINDS);
  });

  it("shipped migration SQL and isolated CRLF .sql.draft fixtures reconcile with ticket, exec, lease review and delivery sets (no external paths)", () => {
    const migDir = join(REPO_ROOT, "src", "storage", "migrations", "control");
    const readMigSql = (prefix: string): string => {
      const file = readdirSync(migDir).find((n) => n.startsWith(prefix) && n.endsWith(".sql"));
      expect(file, `in-repo control migration starting with ${prefix} must exist`).toBeDefined();
      return readFileSync(join(migDir, file as string), "utf8").replace(/\r\n/g, "\n");
    };

    // 1) Ticket & execution command checks from shipped 0046 migration (supersedes old wp3 draft).
    const ticketsSql = readMigSql("0046_");
    const ticketDdl = extractCreateTableBlock(ticketsSql, "sf_capability_approval_tickets");
    expect(ticketDdl).not.toBeNull();
    expect(extractColumnCheckValues(ticketDdl, "close_reason")).toEqual(capabilities.APPROVAL_TICKET_CLOSE_REASONS);
    expect(extractColumnCheckValues(ticketDdl, "status")).toEqual(capabilities.APPROVAL_TICKET_STATUSES);
    expect(extractColumnCheckValues(ticketDdl, "risk_class")).toEqual(capabilities.CAPABILITY_RISK_CLASSES);
    expect(extractColumnCheckValues(ticketDdl, "close_reason")).toEqual([
      "CONSUMED",
      "OWNER_DENIED",
      "OWNER_CANCELLED",
      "REQUEST_ABORTED",
      "APPROVAL_TIMEOUT",
    ]);
    expect(extractColumnCheckValues(extractCreateTableBlock(ticketsSql, "sf_capability_execution_commands"), "state")).toEqual(
      capabilities.EXECUTION_COMMAND_STATES,
    );

    // 2) Delivery claims state CHECK from shipped 0047 migration (supersedes old delivery handoff draft).
    const deliverySql = readMigSql("0047_");
    const deliveryDdl = extractCreateTableBlock(deliverySql, "sf_delivery_claims");
    expect(deliveryDdl).not.toBeNull();
    expect(extractColumnCheckValues(deliveryDdl, "state")).toEqual(orchestration.DELIVERY_CLAIM_STATES);
    expect(extractColumnCheckValues(deliveryDdl, "state")).toEqual(["claimed", "running", "accepted", "delivered", "failed"]);

    // 3) Lease review_state CHECK from shipped 0048 migration (supersedes old lease handoff draft).
    const leaseSql = readMigSql("0048_");
    expect(extractCheckClauseColumnValues(leaseSql, "review_state")).toEqual(orchestration.LEASE_REVIEW_STATES);
    expect(extractCheckClauseColumnValues(leaseSql, "review_state")).toEqual(["indeterminate_review", "abandoned_quarantined"]);

    // 4) Isolated temp-dir .sql.draft round-trip with real CRLF line endings + mutation sensitivity.
    const ticketStmt = extractCreateTableStatement(ticketsSql, "sf_capability_approval_tickets");
    const execStmt = extractCreateTableStatement(ticketsSql, "sf_capability_execution_commands");
    const deliveryStmt = extractCreateTableStatement(deliverySql, "sf_delivery_claims");
    expect(ticketStmt).not.toBeNull();
    expect(execStmt).not.toBeNull();
    expect(deliveryStmt).not.toBeNull();
    const sandbox = mkdtempSync(join(tmpdir(), "sf-wp0-draft-fixture-"));
    try {
      const draftPath = join(sandbox, "handoff-checks.sql.draft");
      const draftContent = `-- isolated draft fixture generated from shipped in-repo DDL\n${ticketStmt as string};\n\n${execStmt as string};\n\n${deliveryStmt as string};\n`;
      writeFileSync(draftPath, draftContent.replace(/\n/g, "\r\n"), "utf8");
      const rawDraft = readFileSync(draftPath, "utf8");
      expect(rawDraft).toContain("\r\n");
      const normalizedDraft = rawDraft.replace(/\r\n/g, "\n");

      expect(extractColumnCheckValues(extractCreateTableBlock(normalizedDraft, "sf_capability_approval_tickets"), "close_reason")).toEqual(
        capabilities.APPROVAL_TICKET_CLOSE_REASONS,
      );
      expect(extractColumnCheckValues(extractCreateTableBlock(normalizedDraft, "sf_capability_approval_tickets"), "status")).toEqual(
        capabilities.APPROVAL_TICKET_STATUSES,
      );
      expect(extractColumnCheckValues(extractCreateTableBlock(normalizedDraft, "sf_capability_approval_tickets"), "risk_class")).toEqual(
        capabilities.CAPABILITY_RISK_CLASSES,
      );
      expect(extractColumnCheckValues(extractCreateTableBlock(normalizedDraft, "sf_capability_execution_commands"), "state")).toEqual(
        capabilities.EXECUTION_COMMAND_STATES,
      );
      expect(extractColumnCheckValues(extractCreateTableBlock(normalizedDraft, "sf_delivery_claims"), "state")).toEqual(
        orchestration.DELIVERY_CLAIM_STATES,
      );

      const tamperedDraft = normalizedDraft.replace("'REQUEST_ABORTED'", "'REQUEST_TAMPERED'");
      expect(tamperedDraft).not.toBe(normalizedDraft);
      expect(
        extractColumnCheckValues(extractCreateTableBlock(tamperedDraft, "sf_capability_approval_tickets"), "close_reason"),
      ).not.toEqual(capabilities.APPROVAL_TICKET_CLOSE_REASONS);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

});

describe("v3-wp0 pure functions and DTO guards (valid, invalid, missing fields)", () => {
  it("canonicalizeProtocolJson obeys 01 §5.7(3) cross-language rules and vectors V1-V3", () => {
    const v1Obj = {
      decision: "allow",
      version: 1,
      capabilityId: "superfish:project.read.v1",
      callId: "call_demo_001",
      scope: "project:prj_demo",
      action: "grant.decide",
    };
    const v1Expected = '{"action":"grant.decide","callId":"call_demo_001","capabilityId":"superfish:project.read.v1","decision":"allow","scope":"project:prj_demo","version":1}';
    expect(capabilities.canonicalizeProtocolJson(v1Obj)).toBe(v1Expected);
    expect(Buffer.byteLength(v1Expected, "utf8")).toBe(151);

    const v2Obj: Record<string, unknown> = { "项目": "言纹", scopeId: "prj_01", argsHash: "h1", actorId: "owner" };
    const v2Expected = '{"actorId":"owner","argsHash":"h1","scopeId":"prj_01","项目":"言纹"}';
    expect(capabilities.canonicalizeProtocolJson(v2Obj)).toBe(v2Expected);
    expect(Buffer.byteLength(v2Expected, "utf8")).toBe(72);

    const v3Obj = {
      memo: "批注含emoji😀",
      items: ["a", "b"],
      enabled: true,
      count: 3,
      amountCents: "1990",
    };
    const v3Expected = '{"amountCents":"1990","count":3,"enabled":true,"items":["a","b"],"memo":"批注含emoji😀"}';
    expect(capabilities.canonicalizeProtocolJson(v3Obj)).toBe(v3Expected);
    expect(Buffer.byteLength(v3Expected, "utf8")).toBe(93);

    // Full sha256 check against hashes embedded in isolated verbatim doc 01 vector rows (non-skippable)
    const doc01 = ISOLATED_SPEC_DOC_01;
    expect(sha256LfHex(doc01)).toBe(SPEC_DOC_01_SHA256);
    const rows = [
      ["V1", v1Expected],
      ["V2", v2Expected],
      ["V3", v3Expected],
    ] as const;
    for (const [tag, expectedCanonical] of rows) {
      const line = doc01.split("\n").find((l) => l.startsWith(`| ${tag}（`) && l.includes(expectedCanonical));
      expect(line, `doc 01 vector row ${tag}`).toBeDefined();
      const hexes = (line as string).match(/[0-9a-f]{64}/g) ?? [];
      expect(hexes.length).toBe(1);
      const actualHash = createHash("sha256").update(expectedCanonical, "utf8").digest("hex");
      expect(actualHash).toBe(hexes[0]);
    }

    // Negative mutations from doc 01 line 1286 must all change digest
    const baseHash = createHash("sha256").update(v1Expected, "utf8").digest("hex");
    expect(createHash("sha256").update(JSON.stringify(v1Obj), "utf8").digest("hex")).not.toBe(baseHash);
    expect(createHash("sha256").update(capabilities.canonicalizeProtocolJson({ ...v3Obj, items: ["b", "a"] }), "utf8").digest("hex"))
      .not.toBe(createHash("sha256").update(v3Expected, "utf8").digest("hex"));

    // True Unicode code-point key ordering: U+E000 (57344) sorts before U+1F600 (128512)
    const cpOrdered = capabilities.canonicalizeProtocolJson({ "\u{1F600}": 1, "\uE000": 2 });
    expect(cpOrdered).toBe('{"\uE000":2,"\u{1F600}":1}');

    // Rejections: undefined fields, undefined array items, non-integers, NaN/Infinity, class instances, functions
    expect(() => capabilities.canonicalizeProtocolJson({ a: 1, b: undefined })).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson([1, undefined])).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson(1.5)).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson(Number.NaN)).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson(new Date(0))).toThrow();
    expect(() => capabilities.canonicalizeProtocolJson({ fn: () => 1 })).toThrow();
    expect(capabilities.tryCanonicalizeProtocolJson(undefined)).toBeNull();
    expect(capabilities.tryCanonicalizeProtocolJson(null)).toBe("null");
  });

  it("ticket/command state machine guards and riskFloor", () => {
    expect(capabilities.isApprovalTicketCloseReason("REQUEST_ABORTED")).toBe(true);
    expect(capabilities.isApprovalTicketCloseReason("REQUEST_EXPIRED")).toBe(false);
    expect(capabilities.isApprovalTicketCloseReason(undefined)).toBe(false);
    expect(capabilities.isApprovalTicketStatusTransitionAllowed("pending", "consumed")).toBe(true);
    expect(capabilities.isApprovalTicketStatusTransitionAllowed("pending", "pending")).toBe(false);
    expect(capabilities.isApprovalTicketStatusTransitionAllowed("consumed", "cancelled")).toBe(false);
    expect(capabilities.isExecutionCommandStateTransitionAllowed("queued", "running")).toBe(true);
    expect(capabilities.isExecutionCommandStateTransitionAllowed("queued", "succeeded")).toBe(false);
    expect(capabilities.isExecutionCommandStateTransitionAllowed("running", "succeeded")).toBe(true);
    expect(capabilities.isExecutionCommandStateTransitionAllowed("running", "failed")).toBe(true);
    expect(capabilities.isExecutionCommandStateTransitionAllowed("failed", "queued")).toBe(false);
    expect(capabilities.isActionDigest("a".repeat(64))).toBe(true);
    expect(capabilities.isActionDigest("a".repeat(63))).toBe(false);
    expect(capabilities.isActionDigest("A".repeat(64))).toBe(false);
    expect(capabilities.isActionDigest(undefined)).toBe(false);
    expect(capabilities.isEligibleForAllowPolicy({ riskClass: "read", effectKind: "none_read", idempotent: true })).toBe(true);
    expect(capabilities.isEligibleForAllowPolicy({ riskClass: "write", effectKind: "local_write", idempotent: true })).toBe(false);
    expect(capabilities.isEligibleForAllowPolicy({ riskClass: "read", effectKind: "none_read", idempotent: true }, { touchesCredential: true })).toBe(false);

    const view: capabilities.HumanGateProofContextViewDto = {
      verified: true,
      principalId: "human:owner",
      authSource: "http.requireOwner",
      requestId: "t1",
      actionDigest: "a".repeat(64),
      expMs: 12345,
    };
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });

  it("vault meta skip predicate uses contentSha256 (HF-VAULTMETA-1) and never silently skips hand edits", () => {
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const baseMeta: vaultStudy.VaultDocAnalysisMetaDto = {
      docId: "doc_1",
      category: "未分类",
      summary: "",
      analyzedBatchId: "batch-1",
      updatedAt: "2026-12-24T00:00:00.000Z",
      contentSha256: shaA,
    };
    expect(vaultStudy.shouldSkipVaultDocAnalysis({ docId: "doc_1", currentContentSha256: shaA, meta: null })).toBe(false);
    expect(vaultStudy.shouldSkipVaultDocAnalysis({ docId: "doc_1", currentContentSha256: shaA, meta: baseMeta })).toBe(true);
    expect(vaultStudy.shouldSkipVaultDocAnalysis({ docId: "doc_1", currentContentSha256: shaB, meta: baseMeta })).toBe(false);
    expect(vaultStudy.shouldSkipVaultDocAnalysis({ docId: "doc_1", currentContentSha256: shaA, meta: baseMeta, isClaimedInBatch: true })).toBe(true);

    const legacyMeta: vaultStudy.VaultDocAnalysisMetaDto = { ...baseMeta, contentSha256: null };
    expect(vaultStudy.shouldSkipVaultDocAnalysis({ docId: "doc_1", currentContentSha256: shaB, meta: legacyMeta })).toBe(false);
    expect(vaultStudy.shouldSkipVaultDocAnalysis({
      docId: "doc_1",
      currentContentSha256: shaB,
      meta: legacyMeta,
      legacyMissingHashPolicy: "skip_by_presence",
    })).toBe(true);

    expect(vaultStudy.isVaultDocAnalysisMetaDto(baseMeta)).toBe(true);
    const missingHashKey: Record<string, unknown> = { ...baseMeta };
    delete missingHashKey.contentSha256;
    expect(vaultStudy.isVaultDocAnalysisMetaDto(missingHashKey)).toBe(false);
    expect(vaultStudy.isVaultDocAnalysisMetaDto({ ...baseMeta, contentSha256: "bad" })).toBe(false);

    expect(vaultStudy.isVaultVersionRestoreRequest({ targetVersion: 2, baseSha256: shaA })).toBe(true);
    expect(vaultStudy.isVaultVersionRestoreRequest({ targetVersion: 0, baseSha256: shaA })).toBe(false);
    expect(vaultStudy.isVaultVersionRestoreRequest({ baseSha256: shaA })).toBe(false);
    expect(vaultStudy.isVaultRelinkRequest({ sourceDocId: "a", lineNumber: 3, oldLinkRaw: "x", targetDocId: "b", baseSha256: shaA })).toBe(true);
    expect(vaultStudy.isVaultRelinkRequest({ sourceDocId: "a", lineNumber: 0, oldLinkRaw: "x", targetDocId: "b", baseSha256: shaA })).toBe(false);
    expect(vaultStudy.isVaultRelinkRequest({ sourceDocId: "a" })).toBe(false);
  });

  it("truth visibility predicate enforces 01 §2.3/§2.4 rules incl owner_only invisible to One Self", () => {
    const ownerOnly = { visibilityScope: "owner_only" as const, scopeKind: null, scopeId: null };
    expect(truth.canViewerReadTruthScope(ownerOnly, { viewerKind: "human_owner" })).toBe(true);
    expect(truth.canViewerReadTruthScope(ownerOnly, { viewerKind: "self" })).toBe(false);
    expect(truth.canViewerReadTruthScope(ownerOnly, { viewerKind: "bot" })).toBe(false);

    const selfAndOwner = { visibilityScope: "self_and_owner" as const, scopeKind: null, scopeId: null };
    expect(truth.canViewerReadTruthScope(selfAndOwner, { viewerKind: "self" })).toBe(true);
    expect(truth.canViewerReadTruthScope(selfAndOwner, { viewerKind: "bot", botId: "b1" })).toBe(false);

    const projScoped = { visibilityScope: "scoped" as const, scopeKind: "project" as const, scopeId: "prj_1" };
    expect(truth.canViewerReadTruthScope(projScoped, { viewerKind: "bot", botId: "b1", projectIds: ["prj_1"] })).toBe(true);
    expect(truth.canViewerReadTruthScope(projScoped, { viewerKind: "bot", botId: "b1", projectIds: ["prj_2"] })).toBe(false);
    expect(truth.canViewerReadTruthScope({ visibilityScope: "scoped", scopeKind: "project", scopeId: null }, { viewerKind: "human_owner" })).toBe(false);

    expect(truth.isVisibilityScope("shared")).toBe(true);
    expect(truth.isVisibilityScope("public")).toBe(false);
    expect(truth.isTruthLifecycleVisibleInQuery("active")).toBe(true);
    expect(truth.isTruthLifecycleVisibleInQuery("stale")).toBe(false);
    expect(truth.isTruthLifecycleVisibleInQuery("stale", true)).toBe(true);
    expect(truth.isTruthLifecycleVisibleInQuery("forgotten", true)).toBe(false);
  });

  it("placement/runtime/lease/delivery pure guards and evidence-mapped delivery stages", () => {
    expect(orchestration.isPlacementLayer("task_override")).toBe(true);
    expect(orchestration.isPlacementLayer("project")).toBe(false);
    expect(orchestration.isRuntimeKind("local_dsh")).toBe(true);
    expect(orchestration.isRuntimeKind("inherit")).toBe(false);

    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: false })).toBe("queued");
    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: true })).toBe("host_queued");
    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: true, runStage: "accepted" })).toBe("host_queued");
    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: true, runStage: "consumed" })).toBe("processing");
    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: true, runStage: "completed" })).toBe("acknowledged");
    expect(orchestration.resolveHonestDeliveryStage({ hostAccepted: true, hostStatus: "delivered" })).toBe("acknowledged");

    expect(orchestration.buildRoomDeliveryClaimKey("rm1", "ts1")).toBe("room:rm1:ts1");
    expect(orchestration.isDeliveryClaimState("accepted")).toBe(true);
    expect(orchestration.isDeliveryClaimState("sent")).toBe(false);
    expect(orchestration.isDeliveryStage("host_queued")).toBe(true);
    expect(orchestration.isDeliveryStage("sent")).toBe(false);

    const busy = orchestration.evaluateLeaseTakeoverByLiveness({
      ownerLiveness: "alive",
      childLiveness: null,
      heartbeatAgeMs: 999_999,
      ttlMs: 30_000,
    });
    expect(busy).toEqual({ allowed: false, reasonCode: "REMOTE_SESSION_BUSY" });
    const unknown = orchestration.evaluateLeaseTakeoverByLiveness({
      ownerLiveness: "dead",
      childLiveness: "unknown",
      heartbeatAgeMs: 999_999,
      ttlMs: 30_000,
    });
    expect(unknown).toEqual({ allowed: false, reasonCode: "WORKER_LEASE_IDENTITY_UNKNOWN" });
    expect(orchestration.evaluateLeaseTakeoverByLiveness({
      ownerLiveness: "dead",
      childLiveness: "dead",
      heartbeatAgeMs: 29_999,
      ttlMs: 30_000,
    }).allowed).toBe(false);
    expect(orchestration.evaluateLeaseTakeoverByLiveness({
      ownerLiveness: "dead",
      childLiveness: "dead",
      heartbeatAgeMs: 30_000,
      ttlMs: 30_000,
    })).toEqual({ allowed: true });
  });

  it("One Self ownerMode and HF-CAP-1 agent context / batch plan / PEP bridge rules", () => {
    expect(oneself.isOwnerMode("owner_assigned")).toBe(true);
    expect(oneself.isOwnerMode("delegated_bot")).toBe(true);
    expect(oneself.isOwnerMode("autonomous_policy")).toBe(true);
    expect(oneself.isOwnerMode("auto")).toBe(false);
    expect(oneself.isOwnerMode("system")).toBe(false);
    expect(oneself.isOwnerMode("null")).toBe(false);
    expect(oneself.isOwnerMode(null)).toBe(false);

    const ctxA: oneself.OneSelfToolExecutionContextDto = {
      mode: "unscoped_memory_batch",
      agentContextRef: { kind: "none" },
      sessionLog: { enabled: false },
    };
    const calls: oneself.OneSelfToolCallBlockDto[] = [{ type: "tool-call", id: "c1", name: "read", arguments: '{"path":"a.md"}' }];
    const planA = oneself.buildOneSelfToolBatchPlan(ctxA, calls);
    expect(planA.ok).toBe(true);
    if (planA.ok) {
      expect(planA.plan.omitAgent).toBe(true);
      expect(planA.plan.omitLog).toBe(true);
      expect(planA.plan.omitToolStep).toBe(true);
      expect(planA.plan.maxParallelToolCalls).toBe(1);
    }

    // Forged context trying to enable session log without agent is rejected
    const badCtx = {
      mode: "unscoped_memory_batch",
      agentContextRef: { kind: "none" },
      sessionLog: { enabled: true, turn: 1, step: 1 },
    } as unknown as oneself.OneSelfToolExecutionContextDto;
    const badPlan = oneself.buildOneSelfToolBatchPlan(badCtx, calls);
    expect(badPlan.ok).toBe(false);
    if (!badPlan.ok) expect(badPlan.code).toBe("LOG_REQUIRES_AGENT");

    expect(oneself.buildOneSelfToolBatchPlan(ctxA, []).ok).toBe(false);
    expect(oneself.buildOneSelfToolBatchPlan(ctxA, [{ type: "tool-call", id: "", name: "read", arguments: "{}" }]).ok).toBe(false);

    // bound_root_session context with log requires positive integer turn/step and includes agent
    const ctxB: oneself.OneSelfToolExecutionContextDto = {
      mode: "bound_root_session",
      agentContextRef: { kind: "bound_root_session", hostSessionId: "sess_root_1", botId: null, sessionCwd: null },
      sessionLog: { enabled: true, turn: 2, step: 1 },
    };
    const planB = oneself.buildOneSelfToolBatchPlan(ctxB, calls);
    expect(planB.ok).toBe(true);
    if (planB.ok) {
      expect(planB.plan.omitAgent).toBe(false);
      expect(planB.plan.omitLog).toBe(false);
      expect(planB.plan.log).toEqual({ turn: 2, step: 1 });
    }

    // Never emit 'ask' to host pre-execute
    expect(oneself.toOneSelfHostPreExecuteVerdict({ kind: "allow_policy" })).toEqual({ kind: "allow" });
    expect(oneself.toOneSelfHostPreExecuteVerdict({ kind: "ask_owner" })).toEqual({ kind: "deny", reason: "HUMAN_GATE_TICKET_REQUIRED" });
    expect(oneself.toOneSelfHostPreExecuteVerdict({ kind: "deny", reasonCode: "RISK_FLOOR" })).toEqual({ kind: "deny", reason: "RISK_FLOOR" });

    expect(oneself.isOneSelfTurnStartRequest({
      threadId: "th1",
      text: "你好",
      clientRequestId: "req-1",
      originSurface: "home",
      ownerMode: "owner_assigned",
    })).toBe(true);
    expect(oneself.isOneSelfTurnStartRequest({ threadId: "th1", text: "你好", originSurface: "home" })).toBe(false);
    expect(oneself.isOneSelfTurnStartRequest({ threadId: "th1", text: "你好", clientRequestId: "r", originSurface: "home", ownerMode: "auto" })).toBe(false);
    expect(oneself.isOneSelfTurnStartRequest({ threadId: "th1", text: "你好", clientRequestId: "r", originSurface: "popup" })).toBe(false);
  });

  it("artifact presentedFileUrl builders, official parser semantics and request guards (HF-PRESENTURL-1)", () => {
    expect(artifacts.presentedFileUrl("owner", 7, 0)).toBe("api/present.open?sessionId=owner&seq=7&index=0");
    expect(artifacts.changedFileUrl("owner", 7, 0)).toBe("api/changes.open?sessionId=owner&seq=7&index=0");
    expect(artifacts.PRESENT_OPEN_ROUTE).toBe("api/present.open");
    expect(artifacts.CHANGES_OPEN_ROUTE).toBe("api/changes.open");

    const encoded = artifacts.presentedFileUrl("sess-去/测试 x", 12, 3);
    expect(encoded).toBe("api/present.open?sessionId=sess-%E5%8E%BB%2F%E6%B5%8B%E8%AF%95+x&seq=12&index=3");
    expect(artifacts.parsePresentedFileUrl(encoded)).toEqual({ sessionId: "sess-去/测试 x", seq: 12, index: 3 });
    expect(artifacts.parseDeliverableActionUrl(artifacts.changedFileUrl("owner", 9, 0))).toEqual({
      kind: "changed",
      sessionId: "owner",
      seq: 9,
      index: 0,
    });
    // changed coordinates must never be accepted as presented
    expect(artifacts.parsePresentedFileUrl(artifacts.changedFileUrl("owner", 9, 0))).toBeNull();

    // Reject absolute URLs, protocol-relative URLs, invalid coordinates, non-strings, oversized strings
    expect(artifacts.parseDeliverableActionUrl("https://example.com/api/present.open?sessionId=o&seq=1&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("//example.com/api/present.open?sessionId=o&seq=1&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("api/present.open?sessionId=o&seq=-1&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("api/present.open?sessionId=o&seq=1.5&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("api/present.open?sessionId=o&seq=1e3&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("api/present.open?sessionId=&seq=1&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("api/other.open?sessionId=o&seq=1&index=0")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl(null)).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("")).toBeNull();
    expect(artifacts.parseDeliverableActionUrl("x".repeat(4097))).toBeNull();
    expect(() => artifacts.presentedFileUrl("", 0, 0)).toThrow();
    expect(() => artifacts.presentedFileUrl("s", -1, 0)).toThrow();

    expect(artifacts.isPresentedEventData({ turn: 1, callId: "c1", files: [{ path: "a.md" }] })).toBe(true);
    expect(artifacts.isPresentedEventData({ turn: 0, callId: "c1", files: [{ path: "a.md" }] })).toBe(false);
    expect(artifacts.isPresentedEventData({ turn: 1, callId: "c1", files: [{ path: "  " }] })).toBe(false);
    expect(artifacts.isPresentedEventData({ callId: "c1", files: [] })).toBe(false);

    expect(artifacts.isArtifactLifecycle("active")).toBe(true);
    expect(artifacts.isArtifactLifecycle("deleted")).toBe(false);
    expect(artifacts.isArtifactCreateRequest({ projectKey: "p1", title: "成果", kind: "markdown", text: "# 正文", idempotencyKey: "idem-1" })).toBe(true);
    expect(artifacts.isArtifactCreateRequest({ projectKey: "p1", title: "成果", kind: "link", idempotencyKey: "idem-1", text: "x" })).toBe(false);
    expect(artifacts.isArtifactCreateRequest({ projectKey: "p1", title: "成果", kind: "markdown", text: "# 正文" })).toBe(false);
    expect(artifacts.isArtifactCreateRequest({ projectKey: "p1", title: "成果", kind: "markdown", idempotencyKey: "idem-1" })).toBe(false);
  });

  it("bot mounts, skill filter, cache keys, avatar spec and QuickCreate Saga validation", () => {
    expect(bots.FUNCTION_NOT_PUBLISHED).toBe("FUNCTION_NOT_PUBLISHED");
    expect(bots.FUNCTION_NOT_PUBLISHED_CODE).toBe("FUNCTION_NOT_PUBLISHED");
    expect(bots.isFunctionNotPublishedError({ code: bots.FUNCTION_NOT_PUBLISHED })).toBe(true);
    expect(bots.isFunctionNotPublishedError(new Error("FUNCTION_NOT_PUBLISHED"))).toBe(false);
    expect(bots.isFunctionNotPublishedError(null)).toBe(false);

    expect(bots.isBotSkillMountExposable({ functionStatus: "published", revisionStatus: "published" })).toBe(true);
    expect(bots.isBotSkillMountExposable({ functionStatus: "draft", revisionStatus: "published" })).toBe(false);
    expect(bots.isBotSkillMountExposable({ functionStatus: "published", revisionStatus: "proposed" })).toBe(false);
    expect(bots.isBotSkillMountExposable({ functionStatus: "published", revisionStatus: null })).toBe(false);

    expect(bots.buildBotSkillCacheKey("botA", "v1")).not.toBe(bots.buildBotSkillCacheKey("botB", "v1"));
    expect(bots.isValidBotSkillSlug("my-skill-01")).toBe(true);
    expect(bots.isValidBotSkillSlug("Bad_Slug")).toBe(false);

    expect(bots.isBotAvatarSpec({ kind: "diver_suit", suitIndex: 0, isCrown: true })).toBe(true);
    expect(bots.isBotAvatarSpec({ kind: "diver_suit", suitIndex: 9, isCrown: false })).toBe(false);
    expect(bots.isBotAvatarSpec({ kind: "image", blobSha256: "a".repeat(64), mime: "image/png", width: 256, height: 256 })).toBe(true);
    expect(bots.isBotAvatarSpec({ kind: "image", blobSha256: "a".repeat(64), mime: "text/html", width: 256, height: 256 })).toBe(false);

    const baseReq = {
      clientRequestId: "crq-1",
      bot: { name: "阿策", personaBrief: "写代码" },
      role: "worker",
      placement: { nodeId: "local", runtimeKind: "local_dsh" },
      startSession: true,
    };
    expect(bots.isBotProvisionRequest(baseReq)).toBe(true);
    expect(bots.isBotProvisionRequest({ ...baseReq, role: "leader" })).toBe(false);
    expect(bots.isBotProvisionRequest({ ...baseReq, role: "leader", streamId: "st1" })).toBe(true);
    expect(bots.isBotProvisionRequest({ ...baseReq, sessionTitle: "名".repeat(26) })).toBe(true);
    expect(bots.isBotProvisionRequest({ ...baseReq, sessionTitle: "名".repeat(27) })).toBe(false);
    expect(bots.isBotProvisionRequest({ ...baseReq, bot: {} })).toBe(false);
  });

  it("storage allowlist segments, URI validator, directory mode and storage enums", () => {
    expect(storage.isDirectoryPickerMode("official")).toBe(true);
    expect(storage.isDirectoryPickerMode("allowlist_tree")).toBe(true);
    expect(storage.isDirectoryPickerMode("native")).toBe(false);
    expect(storage.isOfficialDirectoryPickerKind("native")).toBe(true);
    expect(storage.isOfficialDirectoryPickerKind("official")).toBe(false);

    expect(storage.isAllowlistRelativeSegments([])).toBe(true);
    expect(storage.isAllowlistRelativeSegments(["docs", "a.md"])).toBe(true);
    expect(storage.isAllowlistRelativeSegments([".."])).toBe(false);
    expect(storage.isAllowlistRelativeSegments(["a/b"])).toBe(false);
    expect(storage.isAllowlistRelativeSegments(["a\\b"])).toBe(false);
    expect(storage.isAllowlistRelativeSegments([""])).toBe(false);
    expect(storage.isAllowlistRelativeSegments(["C:"])).toBe(false);
    expect(storage.isAllowlistRelativeSegments("docs")).toBe(false);

    expect(storage.isSfStorageUri(`sf://blob/${"a".repeat(64)}`)).toBe(true);
    expect(storage.isSfStorageUri("sf://blob/short")).toBe(false);
    expect(storage.isSfStorageUri("sf://local/vault/note.md")).toBe(true);
    expect(storage.isSfStorageUri("sf://local/../escape")).toBe(false);
    expect(storage.isSfStorageUri("sf://ext/b1/sub/file.md")).toBe(true);
    expect(storage.isSfStorageUri("https://example.com/x")).toBe(false);
  });

  it("forward idempotency key, default-draft safety guard, hop guard and request validator", () => {
    expect(forward.buildForwardPromptRequestId("cr-123")).toBe("fwd:cr-123");
    expect(() => forward.buildForwardPromptRequestId("")).toThrow();

    expect(forward.canSubmitToForwardSendEndpoint({ target: { kind: "steering_room", projectKey: "pk" } })).toEqual({ allowed: true });
    expect(forward.canSubmitToForwardSendEndpoint({ target: { kind: "dsh_session", sessionId: "s1", mode: "draft_only" } })).toEqual({
      allowed: false,
      reasonCode: "FORWARD_DRAFT_ONLY_USE_DRAFT_ENDPOINT",
    });
    expect(forward.canSubmitToForwardSendEndpoint({ target: { kind: "dsh_session", sessionId: "s1", mode: "send_now" } })).toEqual({ allowed: true });

    expect(forward.computeForwardNextHop(0, 3)).toEqual({ allowed: true, nextHop: 1 });
    expect(forward.computeForwardNextHop(3, 3)).toEqual({ allowed: false, nextHop: 4 });

    const validForward: forward.ForwardCreateRequestDto = {
      clientRequestId: "cr-1",
      sourceSnapshot: {
        sourceSessionTitle: "来源会话",
        speakerLabel: "助手",
        quoteText: "引用内容",
        capturedAt: "2026-12-24T15:00:00.000Z",
      },
      sourceLocator: { type: "message", messageId: "m1" },
      note: "请评估",
      target: { kind: "steering_room", projectKey: "p1", mentionBotIds: ["b1"] },
    };
    expect(forward.isForwardCreateRequest(validForward)).toBe(true);
    expect(forward.isForwardCreateRequest({ ...validForward, clientRequestId: "" })).toBe(false);
    expect(forward.isForwardCreateRequest({ ...validForward, sourceLocator: { type: "other" } })).toBe(false);
    expect(forward.isForwardCreateRequest({ ...validForward, target: { kind: "dsh_session", sessionId: "", mode: "send_now" } })).toBe(false);
    expect(forward.isForwardCreateRequest({ ...validForward, sourceSnapshot: { ...validForward.sourceSnapshot, quoteText: " " } })).toBe(false);
  });

  it("onboarding scan-grant usability, batch confirm body, directory selection and status guards", () => {
    const grant: onboarding.ScanGrantDto = {
      grantId: "sg_1",
      scopeHash: "scope-hash-a",
      scopeJson: "{}",
      status: "active",
      expiresAt: "2026-12-24T12:00:00.000Z",
      createdByPeer: "peer-1",
      createdAt: "2026-12-24T10:00:00.000Z",
      revokedAt: null,
    };
    expect(onboarding.isScanGrantUsable(grant, "scope-hash-a", "2026-12-24T11:59:59.000Z")).toBe(true);
    expect(onboarding.isScanGrantUsable(grant, "scope-hash-a", "2026-12-24T12:00:00.000Z")).toBe(false);
    expect(onboarding.isScanGrantUsable(grant, "other-hash", "2026-12-24T11:00:00.000Z")).toBe(false);
    expect(onboarding.isScanGrantUsable({ ...grant, status: "revoked" }, "scope-hash-a", "2026-12-24T11:00:00.000Z")).toBe(false);
    expect(onboarding.isScanGrantUsable(null, "scope-hash-a", "2026-12-24T11:00:00.000Z")).toBe(false);

    const confirm: onboarding.OnboardingConfirmRequestDto = {
      selectedProjectDraftIds: ["dp1"],
      selectedKrIds: ["kr1"],
      approveSelectedKrs: true,
      includeSessionAttribution: true,
      spawnPmSessionProjectIds: [],
      idempotencyKey: "idem-confirm-1",
      baseVersion: 3,
    };
    expect(onboarding.isOnboardingConfirmRequest(confirm)).toBe(true);
    expect(onboarding.isOnboardingConfirmRequest({ ...confirm, baseVersion: 0 })).toBe(false);
    expect(onboarding.isOnboardingConfirmRequest({ ...confirm, baseVersion: 1.5 })).toBe(false);
    expect(onboarding.isOnboardingConfirmRequest({ ...confirm, idempotencyKey: "" })).toBe(false);
    expect(onboarding.isOnboardingConfirmRequest({ ...confirm, selectedKrIds: "kr1" })).toBe(false);

    expect(onboarding.isOnboardingDirectorySelection({ mode: "official", absolutePath: "some/abs/dir" })).toBe(true);
    expect(onboarding.isOnboardingDirectorySelection({ mode: "official" })).toBe(false);
    expect(onboarding.isOnboardingDirectorySelection({ mode: "allowlist_tree", rootId: "r1", relSegments: ["sub"] })).toBe(true);
    expect(onboarding.isOnboardingDirectorySelection({ mode: "allowlist_tree", rootId: "r1", relSegments: [".."] })).toBe(false);
    expect(onboarding.isOnboardingDirectorySelection({ mode: "allowlist_tree", rootId: "", relSegments: [] })).toBe(false);

    expect(onboarding.onboardingPipelineCode("project_scan")).toBe("A");
    expect(onboarding.onboardingPipelineCode("folder_ingest")).toBe("B");
    expect(onboarding.isOnboardingRunStatus("preview")).toBe(true);
    expect(onboarding.isOnboardingRunStatus("done")).toBe(false);
    expect(onboarding.isOnboardingItemStatus("imported")).toBe(true);
    expect(onboarding.isOnboardingItemStatus("completed")).toBe(false);
  });

  it("route cache map matches 03 §6.2 rules, cross-domain extras, fallback and never-cache blacklist", () => {
    expect(routesCache.ROUTE_CACHE_RULES.length).toBe(16);
    expect(Object.keys(routesCache.ROUTE_PREFIX_CACHE_MAP).length).toBe(34);
    expect(routesCache.ROUTE_PREFIX_CACHE_MAP["/projects"]).toEqual(["/projects", "/overview", "/sessions", "/bots", "/artifacts", "/one-self"]);
    expect(routesCache.ROUTE_PREFIX_CACHE_MAP["/artifacts"]).toEqual(routesCache.ROUTE_PREFIX_CACHE_MAP["/materials"]);
    expect(routesCache.ROUTE_PREFIX_CACHE_MAP["/bots"]).toEqual(routesCache.ROUTE_PREFIX_CACHE_MAP["/functions"]);
    expect(routesCache.ROUTE_PREFIX_CACHE_LOOKUP.get("/forward")).toEqual(routesCache.ROUTE_PREFIX_CACHE_MAP["/forward"]);

    const projArt = routesCache.resolveRouteCacheInvalidationPrefixes("/superfish/api/projects/p1/artifacts?x=1");
    expect(projArt).toEqual(routesCache.ROUTE_PREFIX_CACHE_MAP["/projects"]);
    expect(routesCache.resolveRouteCacheInvalidationPrefixes("/deliveries/submit")).toContain("/artifacts");
    expect(routesCache.resolveRouteCacheInvalidationPrefixes("/projects/p1/key-results/kr1/approve")).toEqual(
      expect.arrayContaining(["/projects", "/overview"]),
    );
    expect(routesCache.resolveRouteCacheInvalidationPrefixes("/one-self/model/select")).toContain("/settings");
    expect(routesCache.resolveRouteCacheInvalidationPrefixes("/companion/threads")).not.toContain("/settings");

    expect(routesCache.isKnownRoutePrefixForCache("/brand-new-unlisted")).toBe(false);
    expect(routesCache.resolveRouteCacheInvalidationPrefixes("/brand-new-unlisted")).toEqual([
      "/overview",
      "/projects",
      "/sessions",
      "/bots",
      "/one-self",
    ]);

    expect(routesCache.isCacheKeyMatchedByPrefix("/projects?tab=1", "/projects")).toBe(true);
    expect(routesCache.isCacheKeyMatchedByPrefix("/projects/p1", "/projects")).toBe(true);
    expect(routesCache.isCacheKeyMatchedByPrefix("/projectsExtra", "/projects")).toBe(false);
    expect(routesCache.shouldInvalidateCacheKeyForMutation("/artifacts/a1", "/artifacts/a1/archive")).toBe(true);
    expect(routesCache.shouldInvalidateCacheKeyForMutation("/unrelated-key", "/artifacts/a1/archive")).toBe(false);

    expect(routesCache.isNeverCachePath("/library/reveal")).toBe(true);
    expect(routesCache.isNeverCachePath("/credentials/c1/reveal")).toBe(true);
    expect(routesCache.isNeverCachePath("/library/items")).toBe(false);

    const doc03 = ISOLATED_SPEC_DOC_03;
    expect(sha256LfHex(doc03)).toBe(SPEC_DOC_03_SHA256);
    for (const rule of routesCache.ROUTE_CACHE_RULES) {
      for (const prefix of rule.pathPrefixes) {
        expect(doc03).toContain(`\`${prefix}`);
      }
      for (const invKey of rule.invalidate) {
        expect(doc03).toContain(`'${invKey}'`);
      }
    }
    expect(doc03).toContain("['/overview', '/projects', '/sessions', '/bots', '/one-self']");
  });
});

describe("v3-wp0 static purity scan of src/domain/api-contract/**", () => {
  function stripComments(text: string): string {
    return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  }

  it("all .ts files have zero forbidden imports and only same-directory .ts relative references", () => {
    const tsFiles = readdirSync(CONTRACT_DIR).filter((n) => n.endsWith(".ts")).sort();
    expect(tsFiles.length).toBe(12);
    const importRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

    for (const file of tsFiles) {
      const text = readFileSync(join(CONTRACT_DIR, file), "utf8");
      expect(/^[a-zA-Z]:\//.test(text)).toBe(false);
      const specs: string[] = [];
      let m: RegExpExecArray | null;
      const codeForImportScan = stripComments(text);
      while ((m = importRe.exec(codeForImportScan)) !== null) {
        const spec = m[1] ?? m[2];
        if (spec) specs.push(spec);
      }
      for (const spec of specs) {
        expect(spec, `${file} import ${spec}`).not.toContain("node:");
        expect(spec, `${file} import ${spec}`).not.toContain("@deepseek-ai/");
        expect(spec, `${file} import ${spec}`).not.toMatch(/(^|\/)react(\/|$)/);
        expect(spec, `${file} import ${spec}`).not.toContain("../storage/");
        expect(spec, `${file} import ${spec}`).not.toContain("../host/");
        expect(spec, `${file} import ${spec}`).not.toContain("../app/");
        expect(spec, `${file} import ${spec}`).not.toContain("../client/");
        expect(spec, `${file} import ${spec}`).not.toMatch(/engine|migrations|sqlite/i);
        // Only zero-import self-contained or same-directory `.ts` suffix relative references
        expect(spec.startsWith("./"), `${file} non-local spec ${spec}`).toBe(true);
        expect(spec.endsWith(".ts"), `${file} missing .ts suffix ${spec}`).toBe(true);
        expect(spec.includes(".."), `${file} parent traversal ${spec}`).toBe(false);
      }

      const codeOnly = stripComments(text);
      expect(codeOnly).not.toContain("new WeakMap");
      expect(codeOnly).not.toContain("new WeakSet");
      expect(codeOnly).not.toContain("eval(");
      expect(codeOnly).not.toContain("process.env");
    }
  });
});
