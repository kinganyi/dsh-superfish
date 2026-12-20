# Remote Avatar Phase1A Contract（核心后端冻结契约）

- **as-of**：2026-12-20（Asia/Shanghai）
- **分支/基线**：`feat/avatar-phase1a`，自 `main @ 07a6fcb` 分叉；仅本 worktree 修改。
- **权威来源**：`docs/ARCHITECTURE-REMOTE-AVATAR.md` v0.9，按 **§20 > §19 > §18 > §17 > §16 > §15 > §14 > §13** 取真值；凡旧 §6.1 / §15.1 与 §16–§20 冲突的条款一律以最终条为准。本文件是实施后冻结的**唯一契约**；若与架构最终条冲突，以架构最终条为准并修正本文件。
- **里程碑范围**：Phase1A 核心后端（迁移 / 契约 / 存储 / 领域 / AvatarService / 本地工具 / 测试）。**Worker v2、Avatar Relay、Phase1B 桥（deferred-only）、UI、生产 ACL 取证不在本里程碑**；已冻结端口和表结构供下一里程碑接入。
- **启用状态**：`avatarEnabled` feature flag **默认 false**；插件照常注册 `superfish_remote_avatar`，调用返回 `AVATAR_UNAVAILABLE`，不创建 job，不改变旧本地 / v1 station 路径。生产 profile / 生产库 / 远端驻点未触碰。

## 1. 最终迁移与 DDL 清单

**唯一迁移**：`src/storage/migrations/control/0023_v38_avatar_phase1.sql`（control v22 → v23；合计 control 23 + memory 9 + corpus 4 = **36 SQL files**）。
`sf_events`（既有哈希链）是**唯一语义事件账本**；`sf_avatar_outbox` 只存投递/传输状态，不重复存语义 payload。迁移为纯增量，无 `--disable-foreign-keys`，FK 全程 ON。

| 表 | 作用 | 关键列 |
| --- | --- | --- |
| `sf_avatar_endpoints` | 成员席位 × 驻点绑定（一个 membership 只允许一个非 retired endpoint） | `endpoint_id PK`、`membership_id FK`、`project_id`、`bot_id`、`local_session_uid FK`、`node_id FK`、`node_name_snapshot`、`remote_dsh_home`、`remote_profile`、`workspace_dir`、`remote_session_id`、`avatar_state`、`enabled`(default 0)、`protocol_version`(default 0)、`capabilities_json`、`last_error`、`supersedes_endpoint_id`、`fencing_token`(default 0)、`lease_owner`、`lease_expires_at`、`bridge_cursor`、`next_task_ordinal`、`answer_key_id`、`answer_public_key_pem`、`answer_key_fingerprint`、`answer_key_provisioned_at`、`answer_key_provision_event_id`、`row_version`(default 1)、`created_at`、`updated_at` |
| `sf_avatar_jobs` | 分身任务（一 job 一执行） | `job_id PK`、`endpoint_id`、`membership_id`、`project_id`、`bot_id`、`local_session_uid`、`trigger_kind`(`direct_chat/steering_room/retry/owner_manual/resume_from_bridge`)、`source_message_id`、`thread_id`、`parent_job_id`、`delegation_id`、`task_ordinal`、`objective`、`context_bundle_json`、`context_bundle_sha256`、`input_manifest_json`、`input_manifest_sha256`、`idempotency_key UNIQUE`、`idempotency_hash`、`status`、`attempts`、`remote_session_id`、`workspace_snapshot_sha256`、`result_ref`、`result_preview`、`result_json`、`error_code`、`error_detail`、`cancel_requested`、`cancel_requested_at`、`cancelled_by`、`lease_owner`、`lease_expires_at`、`fencing_token`、`remote_execution_id`、`outbox_seq`、`outbox_ack_at`、`partial_result_ref`、`resume_context_json`、`bridge_manifest_hash`、`deferred_request_ids_json`、`expected_count`、`finalizing_deadline_at`、`started_at`、`finished_at`、`last_event_id`、`row_version`、`created_at`、`updated_at` |
| `sf_avatar_bridge_requests` | Phase1B 桥请求域（1A 建表/存储就绪，不启用桥运行时） | `bridge_request_id PK`、`request_nonce`、`request_remote_seq`、`job_id`、`endpoint_id`、`remote_session_id`、`membership_id`、`request_kind`(旧称 kind；`project_context.read/role_memory.search/file.read/status.read/clarify/local_action`)、`request_json`、`request_hash`、`manifest_hash`、`status`(`pending/answered/denied/expired/cancelled/failed`)、`answer_json`、`answer_hash`、`answer_version`(default 0)、`resolution_kind`(`broker_reply/deferred_resume/deny`，回答时必填)、`resolved_by`、`deferred_job_id`、`resume_job_id`、`resume_state`(`none/pending/enqueued/consumed/failed`)、`retry_seq`、`parent_bridge_request_id`、`retry_of_request_id`、`confirmation_ref`、`grant_id`、`grant_version`、`target_version`、`target_hash`、`created_at`、`answered_at`、`expires_at`、`consumed_at`、`attempts`、`row_version` |
| `sf_avatar_bridge_resumes` | **不可变**回答版本→唯一 child job 锚（§16.1 / §18.1） | `bridge_request_id`、`answer_version`、`child_job_id UNIQUE`、`resume_idempotency_key UNIQUE`、`created_at`；`PRIMARY KEY(bridge_request_id, answer_version)`；no-update/no-delete 触发器 |
| `sf_avatar_outbox` | 按 topic 分状态的投递 / 传输 outbox（§17.1） | `delivery_id PK`、`topic`(`event_delivery/job_dispatch/bridge_answer`)、`ref_id`、`target_kind`(`local_session/room_thread/owner_panel/station_inbox`)、`target_id`、`state`、`attempt`、`lease_owner`、`lease_expires_at`、`last_error`、`last_sent_at`、`claimed_at`、`finalized_at`、`created_at`、`updated_at`；`UNIQUE(topic, ref_id, target_kind, target_id)` |
| `sf_avatar_artifacts` | 可选表（§6.1）：已校验本地 artifact staging 元数据 | `artifact_id PK`、`job_id`、`endpoint_id`、`rel_path`、`sha256`、`bytes`、`source`(`remote_change/delivered/staged`)、`local_staging_path`、`mime`、`state`(`staged/applied/rejected`)、`verified_at`、`applied_at`、`created_at`；`UNIQUE(job_id, rel_path)`、`UNIQUE(local_staging_path)` |

**关键约束 / 索引 / 触发器**

- `sf_avatar_endpoints`：`avatar_state ∈ provisioning|idle|queued|running|paused|offline|error|retired`；`UNIQUE INDEX uq_sf_avatar_endpoints_active_membership ON (membership_id) WHERE avatar_state <> 'retired'`（paused/offline/error 仍占槽，只有 retired 释放）；`idx_node`、`idx_project_membership`、`idx_state`、`idx_remote_session`；`node_id` FK 为 `ON DELETE RESTRICT`（与既有驻点删除保护一致）。
- `sf_avatar_jobs`：`status ∈ queued|dispatched|running|finalizing|completed|needs_local|failed|cancelled|interrupted|indeterminate`（**无 waiting_local / waiting_user**）；`CHECK (status NOT IN ('running','finalizing') OR fencing_token IS NOT NULL)`；`CHECK (cancel_requested = 1 OR (cancel_requested_at IS NULL AND cancelled_by IS NULL))`；`CHECK (status <> 'finalizing' OR (bridge_manifest_hash IS NOT NULL AND deferred_request_ids_json IS NOT NULL AND finalizing_deadline_at IS NOT NULL))`；`UNIQUE INDEX uq_sf_avatar_jobs_active_execution ON (endpoint_id) WHERE status IN ('dispatched','running')`（**finalizing 不占执行锁**，queued 不限）；`UNIQUE INDEX uq_sf_avatar_jobs_endpoint_ordinal (endpoint_id, task_ordinal)`；`idempotency_key UNIQUE`；`idx_membership_created`、`idx_status_updated`、`idx_source_message`、`idx_parent`、`idx_session_created`。
- `sf_avatar_bridge_requests`：`UNIQUE(endpoint_id, request_nonce)`、`UNIQUE(job_id, request_remote_seq)`；`CHECK (status<>'answered' OR (answer_json IS NOT NULL AND answer_hash IS NOT NULL AND answered_at IS NOT NULL AND resolution_kind IS NOT NULL AND (resolution_kind='broker_reply' OR answer_version>=1)))`；`resolution_kind='deferred_resume'` 必须 `answer_version>=1 AND resume_state IN ('enqueued','consumed','failed') AND resume_job_id IS NOT NULL`；`resume_state<>'none'` 必须 answered/deferred_resume；`retry_of_request_id IS NOT NULL` 必须 `confirmation_ref IS NOT NULL AND status='answered'`。`answer_version` 只由一次 `pending→answered`（deferred_resume）CAS 递增；broker_reply / deny / expired / cancelled 不递增。`deny/expired/cancelled` 不建 child。
- `sf_avatar_bridge_resumes`：**没有 `state/attempt/last_error`**（§16.1 删除）；唯一锚同时被 PK、`child_job_id UNIQUE`、`resume_idempotency_key UNIQUE` 保护；触发器禁止 UPDATE/DELETE。
- `sf_avatar_outbox`：topic 专属 CHECK：
  - `event_delivery`：`recorded|queued|accepted|consumed|handled|failed`，`target_kind ∈ local_session|room_thread|owner_panel`
  - `job_dispatch`：`queued|sent|claimed|finalized|failed|cancelled|cancelling`，`target_kind='station_inbox'`
  - `bridge_answer`：`queued|sent|claimed_by_bridge|failed|cancelled`，`target_kind='station_inbox'`
  不存在单一 state 枚举；`accepted/consumed` 不用于 `job_dispatch`。
- `sf_avatar_artifacts`：`sha256` 形如 `sha256:<64hex>`；`bytes >= 0`。
- `sf_events` 唯一语义事件；**不存在** `sf_avatar_events` 表。
- 既有 `sf_station_tasks`、`sf_runtime_nodes`、v1 worker/relay 代码均未改动。

**明确未实现 / 被覆盖的旧 §15 条款**（禁止按旧文恢复）

1. 旧 `sf_avatar_events` 独立语义表 → 删除；只用 `sf_events` + `sf_avatar_outbox`。
2. 旧 jobs `waiting_local` / `waiting_user` → 删除；`needs_local` 是终态，`finalizing` 是非终态收件态（§19.2/§20.2，不占执行锁）。
3. `sf_avatar_jobs.resume_from_bridge_id`、`consumed_answer_version` 及 `uq_avatar_job_resume` → **不存在**（§17.2/§18.1）。唯一关系读 `sf_avatar_bridge_resumes`。
4. `sf_avatar_bridge_resumes.state/attempt/last_error` → 不存在（§16.1）。
5. 旧 outbox 单状态枚举 / `delivered_to_local_session_at` / job `detached_acked_at` → 不采用；事件投递由 `event_delivery` 行 + 本契约 §4 的收件箱状态机承载。
6. inline Broker 为首选 / 必选等待路线 → 被 §17.3 删除；Phase1B 契约是 **deferred-only**（`ask_local` 立即 deferred → `needs_local` → 新 child job resume）。inline 仅为未来可选增强，不属 1A/1B。
7. 共享 HMAC `bridge_auth_key/auth_tag` → 被 §14.1 作废；1B 采用不可信请求 + 策略校验；答案只经 child job 传递，`answer/answer.json` 回程与 1A ACK 文件分离（§19.3）。
8. 旧 `job.state` / outbox `accepted` 语义 → 不以 outbox 状态代替 `sf_avatar_jobs.status`；job 执行事实只读 jobs，传输事实只读 outbox。
9. `answer_version` 对 broker_reply/deny/expired/cancelled 递增 → 作废；仅 deferred_resume 递增一次。

## 2. 状态机（合法迁移）

### 2.1 Endpoint

`provisioning → idle`；`idle → queued|paused|offline|error|retired`；`queued → running|idle|paused|offline|error|retired`；`running → idle|queued|error|offline`；`paused → idle|offline|error|retired`；`offline → idle|error|retired`；`error → idle|retired`；`retired → ∅`。
实际约束：dispatch 仅当 endpoint `enabled=1`、`protocol_version>=2`、`avatar_state ∈ idle|queued|running`，且 `membership.runtime_node_id === endpoint.node_id`；否则返回 `AVATAR_UNAVAILABLE` / `LEGACY_REMOTE` / `ENDPOINT_CONFLICT`。`paused/offline/error/provisioning` 与 retired 不可派发。切换驻点：`switchEndpoint` 在一个 `BEGIN IMMEDIATE` 内校验 owner 权限（Human Gate）、active membership、目标 node enabled、**无非终态 job**（否则 `AVATAR_SWITCH_BUSY`）→ 旧 endpoint `retired` → 新 endpoint（`supersedes_endpoint_id=旧`）→ 按旧 `runtime_node_id` 值 CAS 更新 `sf_project_memberships.runtime_node_id` → 事件/审计；任一步失败整体回滚。成员表没有 `row_version`（§14.7 Y1），使用 `UPDATE ... WHERE membership_id=? AND status='active' AND runtime_node_id IS ?` 并检查 `changes()=1`。`retireEndpoint` 释放槽位（有未终态 job 时拒绝）；`pauseEndpoint` 禁用并置 paused；`enableEndpoint` 需 `protocol_version>=2`。

### 2.2 Job

```
queued → dispatched → running → finalizing → needs_local
   │         │           │          │
   │         ├→ cancelled/failed/interrupted/indeterminate
   │         └→ running
   ├→ cancelled / failed
   └→ dispatched
running → completed | needs_local | failed | cancelled | interrupted | indeterminate
finalizing → needs_local | failed | completed | cancelled | interrupted | indeterminate
completed / needs_local / failed / cancelled / interrupted / indeterminate → ∅（终态不可回退）
```
- `finalizing` 不是终态、不占 endpoint 执行锁（唯一索引只含 dispatched/running）；只用于 1B `needs_local` final 清单待收齐；1A 运行时不进入 finalizing。权限优先级按 §20.2：合法 `completed/failed` final 直接终态；`needs_local` 仅在 deadline 前收齐清单才 CAS；`cancelled` 需 worker 确认；迟到 final 只追加 `avatar.job.late_final_evidence`。
- **取消**：queued 或 dispatched-before-claim（outbox queued/sent）→ 立即 `cancelled` + outbox `cancelled` + 终态事件/收件箱；running/finalizing（或 outbox claimed）→ 持久化 `cancel_requested=1/cancel_requested_at/cancelled_by`，outbox `claimed→cancelling`，仅等待 worker final；终态后取消不覆盖（completed/failed 等返回 `JOB_ALREADY_TERMINAL`；cancelled 幂等返回）。
- **indeterminate**：本地结果丢失/无法判断 → 终态 `indeterminate`（`error_code='INDETERMINATE'`），outbox `job_dispatch.failed`，endpoint `error`（`last_error='INDETERMINATE_RECONCILE_REQUIRED'`），必须 owner 对账；**禁止自动重试/盲重放**。同 callId 重放仍返回同一 indeterminate job。`recoverOnStartup()`：`running/finalizing` 或 outbox 已 claimed 的 dispatched → `indeterminate`；仍为 queued/sent 且未 claim 的 dispatched 保持可重试（同一 outbox 行，不新建 job）。不自动重跑。
- **CAS/row_version**：所有 job 状态写入带 `WHERE row_version=?`；失败回滚整事务。Endpoint 写入同用 row_version。Outbox 用 `WHERE state=?` 的 CAS（失败回滚）。
- **Lease / fencing**（Worker v2 注入端口）：`claimJob(jobId,{fencingToken,leaseOwner,leaseExpiresAt?,remoteExecutionId?})` 仅在 job=`dispatched` 且 `fencingToken === endpoint.fencing_token + 1`、outbox `sent/claimed` 时成功；同一事务写 endpoint（token/lease/state=running）与 job（status=running、attempts+1、token/lease/started_at）。旧 token 的 claim/final/indeterminate 一律 `STALE_FENCING_TOKEN`，不改状态，写 deny 审计 + `avatar.worker.*_rejected` 事件。`recordWorkerFinal` 仅接受 `endpoint.fencing_token === job.fencing_token === input.fencingToken` 且 job 非终态；`sent` 缺失 claim 回执时先补 `claimed` 再 `finalized`。越权/迟到 final 只留证据。

### 2.3 Outbox（按 topic）

- `event_delivery`：`recorded → queued → accepted → consumed → handled`，任意非终态可 `failed`；`queued → consumed`（本地无自动注入，直接由 report 推进）；`consumed → handled`。
- `job_dispatch`：`queued → sent → claimed → finalized`；`queued/sent → failed|cancelled`；`claimed → cancelling|failed`；`cancelling → finalized|failed`。重试仅在 `queued/sent` 且未 claimed：同一 outbox 行、同一 job、同一 idempotency（attempt+1，last_error），绝不新建 job/outbox。`claimed` 后结果不明 → `failed` + job `indeterminate`。
- `bridge_answer`：`queued → sent → claimed_by_bridge`；`queued/sent → failed|cancelled`（1B 才运行）。
- **测试/实现只用 `canTransitionAvatarOutbox(topic,from,to)` 判定**；DB CHECK 为最后屏障。
- 失败/取消/超时/最终化写入 `last_sent_at/claimed_at/finalized_at`。

### 2.4 Bridge request / resume（表已就绪，**Phase1B 才启用**）

`pending → answered|denied|expired|cancelled|failed`；`answered` 的 `resolution_kind ∈ broker_reply|deferred_resume`，`denied` 使用 `deny`；`deferred_resume` 的 `answered` 与 child job + `sf_avatar_bridge_resumes` + `job_dispatch outbox` + 事件同一事务（§15.1/§16.1/§17.2/§18.1）。`sf_avatar_bridge_resumes` 是一次性预留锚：即使 child 取消/失败/终态，锚不复用，同 `(bridge_request_id,answer_version)` 永远最多一个 child；续聊只能 owner 显式 `retry_from_bridge` 建**新 request**（新 requestId/nonce/seq/hash/answer_version=1/新 child/新锚），重验当前 grant/target（§19.1/§20.1）。`finalizing` 清单/游标/ACK 语义按 §18.2/§19.2/§19.3/§20.2 留待 1B；1A 不创建 bridge 请求、不提供 `respond_bridge`。

## 3. Canonical 哈希与幂等公式（Phase0B 硬化约定）

统一 `canonicalJson(value)`：JCS 风格，对象键按 UTF-16 code-unit 升序、无空白、`undefined` 键省略、有限数字 `JSON.stringify`、字符串 `JSON.stringify`、数组保序；非有限数抛错。摘要一律 `sha256:<64 小写 hex>`（`sha256Tag`）。与 `spike/avatar-phase0b/src/canonical.mjs` 一致。

| 用途 | 公式 |
| --- | --- |
| 工具派发幂等键 | `idempotencyKey = "avatar-dispatch-v1:" + sha256Hex(canonicalJson({v:"avatar-dispatch-idem-v1", hostSessionId, callId}))`；`hostSessionId = 宿主 exec.agent.id`，`callId = 宿主 exec.callId`（缺 callId 拒绝 `AVATAR_CALL_ID_REQUIRED`） |
| 派发请求哈希 | `idempotencyHash = sha256Tag(canonicalJson({v:"avatar-dispatch-v1", membershipId, objective(trim), contextRefs(规范化、去重、按 canonical 排序), mode, timeoutSec}))`；同 key 不同 hash → `IDEMPOTENCY_CONFLICT` |
| ContextBundle | `contextBundleSha256 = sha256Canonical(bundle)` |
| 输入文件清单 | `manifestSha256 = sha256Tag(canonicalJson({v:"avatar-input-manifest-v1", jobId, endpointId, files:[{path,sha256,bytes,mode?,mime?}] sorted by path}))`；磁盘 `manifest.json` 额外带 `createdAt` 与 `manifestSha256` |
| Bridge request（1B） | `requestHash = sha256Tag(canonicalJson({v:"avatar-bridge-request-v1", endpointId, jobId, remoteSessionId, requestId, nonce, seq, kind, question, refs, expiresAt, deferredJobId}))`；**不含 manifestHash**（manifest items 已提交每个 requestHash，避免循环；manifest 作为独立 envelope 绑定） |
| Bridge manifest（1B，采用 Phase0B 硬化公式） | items 按 requestId UTF-16 排序且每项恰好 `{requestId, requestHash, expiresAt}`（`expiresAt` 归一化为 `new Date(ms).toISOString()`）；`manifestHash = sha256Tag(canonicalJson({v:"avatar-bridge-manifest-v1", endpointId, jobId, remoteSessionId, expectedCount, items}))`；expectedCount = items.length（1..1000） |
| Resume 幂等键（1B） | §15.1/§16.2 原文：`sha256("avatar-resume-v1\0"+parent_job_id+"\0"+bridge_request_id+"\0"+answer_version+"\0"+answer_hash)`（实现返回 `avatar-resume-v1:` + hex，用于 `resume_idempotency_key` / child `idempotency_key`） |

**为何统一**：Phase0B 已对“完整不可变清单/请求 hash/替换即拒绝”做过真实断言的硬化公式；Phase1A 的 `canonicalJson` / `sha256Tag` 与其逐字节兼容。Phase1A 输入文件清单是不同 item 形状（path/sha256/bytes），故使用独立域标签 `avatar-input-manifest-v1`，不混用 bridge 清单标签；1B 直接复用 `computeAvatarBridgeManifestHash/RequestHash`。

## 4. 收件箱（待汇报）语义（Phase1A 唯一结果呈现路线）

- rc.4 没有“非用户来源”的模型 prompt（§14.3）；本实现**不调用 `sessionController.prompt` / `queue` / `steer`，不自动注入模型，不把结果伪装成用户消息**。
- Job 进入终态（completed/needs_local/failed/cancelled/interrupted/indeterminate）时，同一事务写 `sf_events`（`avatar.job.<status>`）并写 `sf_avatar_outbox(topic='event_delivery', target_kind='local_session', target_id=local_session_uid, ref_id=event_id)`：先 `recorded`，再立即 CAS 到 `queued`（= 已落入持久“待汇报收件箱”，`delivered=false`）。
- 本地 BOT 在**下一次真实用户交互**调用 `superfish_remote_avatar {action:"status"}`，只读返回 `inbox`（queued/recorded/accepted）与 `awaitingAcceptance`（consumed）。**status 绝不改变收件箱状态（不自动已读）**。
- 本地 BOT 向用户汇报后，必须显式调用 `action:"report"`（`jobId` 或 `eventId` + 非空 `summary`）→ `queued→consumed`（写 `avatar.inbox.reported` 事件 + 审计）；然后才允许 `action:"accept"`（`consumed→handled`，写 `avatar.inbox.accepted`）。未 report 就 accept → `INBOX_NOT_CONSUMED`；report 缺 summary → `REPORT_REQUIRED`；重复 report/accept 幂等。
- 不自动递归派发；不因读到事件自动新建 job；结果只在本成员/本会话的 status 中可见（跨成员返回 `AVATAR_FORBIDDEN` / `INBOX_ITEM_NOT_FOUND`）。
- `event_delivery` 还保留 `accepted` 状态以兼容未来宿主扩展，但 Phase1A 不推进它。

## 5. ContextBundle、文件与 staging

### 5.1 ContextBundle v1（服务端组装）

`AvatarContextBundleV1`（`src/domain/avatar.ts`）包含：`schemaVersion:1, jobId, endpointId, identity{botId,membershipId,projectId,streamId,role,localSessionUid,botDisplayName}, roleBrief, remoteInstructions{userFacing:false, workspace:"<station-workspace>", askLocalTool:null, missingInfoRule, securityBoundary}, task{objective, acceptance:[], constraints[], deadlineMs}, projectContext(当前项目 goalDoc 摘要/标题/版本，默认带且经脱敏截断), memoryRefs, libraryRefs, inputFiles, allowedLocalReads{kinds:[],roots:[],scopes:[],maxResponseBytes:0}, createdAt, expiresAt, nonce`。
- **默认最小必要**：当前项目目标摘要 + 成员角色说明 + 任务目标；不自动带会话历史/全量记忆/凭据。
- `contextRefs` 仅四种：`project_goal`（无参数，仅当前项目）、`memory`（`id`）、`library_item`（`id`）、`workspace_file`（相对 `path`）；**schema 不接受任意 root/绝对路径/身份字段**；未知字段/类型直接拒绝。
- `memory`：Phase1A 仅允许当前项目 scope（`scope_kind='project' && scope_id ∈ {projectId, projectKey, project:projectId}`）或该成员 BOT 自有 scope（`scope_kind='bot' && scope_id=botId`），须 `status='active' && ai_visible=1 && visibility ∈ scope|shared`；仅返回脱敏标题 + ≤400 字脱敏摘要 + content_hash。**role scope 由 1B Broker 按职能解析，1A fail-closed 拒绝**。
- `library_item`：拒绝 `credential` / 未生效 / 未关联当前项目 / 当前成员无 `shared` 或 reader 授权；仅返回 metadata（id/kind/title，`contentMode:"metadata"`），不返回 location/note/secret 正文。inline/staged 正文需 1B 逐任务显式授权。
- `workspace_file`：见下。

### 5.2 文件安全与 staging 布局

`<avatarRoot>` 默认 `<dataDir>/avatar`。目录：

```
avatar/
  inputs/<endpointId>/<jobId>/
    manifest.json                       # AvatarInputManifestV1（files + manifestSha256）
    files/<relative path under workspace root>
  artifacts/<endpointId>/<jobId>/<relPath>
```

- 只允许项目 `rootPath` + `purpose='workspace'` 的 `sf_project_roots`；`library`/`artifacts` root 不参与输入。
- 纯相对路径（`/` 或 `\` 分隔）、拒绝：绝对/UNC/盘符、`..`、`.` 前导可忽略但 `..` 必拒、`:`（ADS）、控制字符、`<>"|?*`、Windows 保留设备名、尾点/尾空格、长度 >260、深度 >8、敏感目录（`.ssh/.aws/.gnupg/.git/.azure/.kube/node_modules/.venv/venv`）、敏感文件名（`.env*`、`*.pem/*.key/*.p12/*.pfx/*.jks/*.ppk/*.kdbx`、`id_rsa` 等、`credentials`、`client_secret*`、`secret(s).json|yaml|txt|env` 等）。
- 对每一段 `lstat`：发现 symlink/junction/reparse（`isSymbolicLink()`）立即 `CONTEXT_PATH_UNSAFE`；最终 `realpathSync.native` 必须仍在 canonical root 内；`nlink>1` 硬链接拒绝。
- 单文件 ≤ 2 MiB（可配 `maxContextFileBytes`），文件数 ≤ 8（`maxContextFiles`），总字节 ≤ 8 MiB（`maxContextTotalBytes`），深度 ≤ 8（`maxContextDepth`）。
- 只接受纯文本：拒绝可执行/压缩/PDF/OLE 等二进制魔数（MZ/ELF/Mach-O/ZIP/PDF/gzip/7z/OLE）、NUL 字节、非法 UTF-8；拒绝含 `sfcred://` 或命中 `redactCorpusText` 任一凭据/密钥规则的内容（`CONTEXT_SECRET_REJECTED`）。
- 任何文件校验/写入失败 → 清理整个 job staging 目录（含空的父目录）且不创建 job；`manifest.json` 与输入文件均 `open("wx")` 独占创建，拒绝覆盖。
- 上传到远端：下一里程碑 Relay 读取 `<avatarRoot>/inputs/<endpointId>/<jobId>/manifest.json` 并按 `AvatarJobEnvelopeV1` 发送；`AvatarInputManifestV1.manifestSha256` 与 `job.input_manifest_sha256` 相同，job `context_bundle_sha256` 为 bundle canonical hash。
- 远端产物：`stageArtifact(jobId,{relPath,content,expectedSha256?,expectedBytes?,mime?,source?})` 先校验 `sha256` 与字节数（不匹配 `ARTIFACT_HASH_MISMATCH` / `ARTIFACT_SIZE_MISMATCH`，不写文件），再独占写入 `<avatarRoot>/artifacts/<endpointId>/<jobId>/<relPath>`；已存在（磁盘或 DB）→ `ARTIFACT_ALREADY_EXISTS`，**绝不覆盖本地文件**；登记 `sf_avatar_artifacts(state='staged')` + `avatar.artifact.staged` 事件/审计。`reject` 的恶意路径 → `ARTIFACT_PATH_UNSAFE`。

## 6. 身份、权限、策略与审计

- **工具身份**：只信宿主 `exec.agent.id`（→ `sf_sessions.session_uid`）与 `exec.callId`；`exec` 缺失/未知会话 → `AVATAR_CALL_CONTEXT_REQUIRED` / `SESSION_UNKNOWN`。要求：`host='dsh'`、根会话（`parentSessionUid=null`）、未归档、`status ∈ active|idle`、有 `botId/projectId`、项目 `status='active'`；`matchActiveSessionMembership` 在 `findMembershipsBySessionUid(sessionUid)` 中精确匹配 `sessionUid+hostSessionId+projectId+botId` 的 active 成员；0/多 → `NO_ACTIVE_MEMBERSHIP`（绝不回退同 BOT/默认角色）。
- **所有权**：status/cancel/report/accept 只允许调用者 own membership+session 的 job/event；跨成员/跨项目 → `AVATAR_FORBIDDEN`（或对事件 `INBOX_ITEM_NOT_FOUND`），并写 deny 审计。工具 schema 无 `membershipId/projectId/botId/nodeId/root/绝对路径/凭据` 字段；执行前再显式拒绝未知字段与子代理上下文。
- **PolicyEngine**：dispatch/status/cancel/report/accept 均先过六层策略 `capability="avatar.use"`，`scopeKind='project'`, `scopeId=membership.projectId`, actor=`bot:<botId>`；默认没有 allow 即 `POLICY_DENIED`（default-deny；显式 deny 永远优先）。测试/owner 通过 `storage.createPolicy({effect:'allow',subjectKind:'bot',subjectId:botId,capability:'avatar.use',scopeKind:'project',scopeId:projectId,...})` 授权。`avatarEnabled` 与 endpoint `enabled` 是额外独立门（都开才可派发）。
- **Owner 管理动作（Human Gate）**：`bindEndpoint/switchEndpoint/enableEndpoint/pauseEndpoint/retireEndpoint` 只接受 `actorKind='human'` 且 `humanApprovalVerified===true` 的 owner，经 `assertHumanGate`（四格归属完整：`actor/onBehalfOf/recordedBy/delegationRef`；`recordedBy='panel:avatar'`，`delegationRef='human_gate:avatar.endpoint.*'`）。非人类 actor id（`bot:`/`worker:`/`session:`/`relay:` 等）即使带 `humanApprovalVerified` 也按 `HUMAN_GATE_REQUIRED` 拒绝并写 deny 审计。
- **工具调用审计**：`actorKind='bot'`, `actorId=membership.botId`, `onBehalfOf=null`（工具上下文不冒充人类授权）, `recordedBy='tool:superfish_remote_avatar'`, `delegationRef=exec.callId`；目标 `avatar_job`/`project`。Worker/Relay 回执：`actorKind='worker'` 或 `'plugin'`, actorId owner/relay，`recordedBy='relay:avatar'`，`delegationRef=jobId`。Stale token/越权/迟到 final 都写 `decision='deny'` 审计行。
- **事件/因果**：每 job 一个 trace 链；每个 job 事件 `refs` 含 `avatar_job` + `avatar_endpoint`；job.next 事件 `causeEventId = job.lastEventId`（`avatar.job.created → dispatched → claimed → completed/failed/... → avatar.inbox.reported`）；`sf_events` 由既有哈希链/脱敏写入，不写凭据原文。语义事件类型：`avatar.endpoint.bound|enabled|paused|retired|switched`、`avatar.job.created|dispatched|claimed|completed|needs_local|failed|cancelled|cancel_requested|interrupted|indeterminate`、`avatar.worker.claim_rejected|stale_receipt_rejected|late_final_evidence`、`avatar.inbox.reported|accepted`、`avatar.artifact.staged`、`avatar.job.late_final_evidence`。

## 7. 工具契约：`superfish_remote_avatar`（本地普通工具，不进 EngineForTools）

注册于 `tool-registry.ts`（仅当宿主 `avatarService` 存在），**仅**薄封装 AvatarService 的白名单方法；不暴露任何 engine/station/底层存储方法。参数 `additionalProperties:false`，`required:["action"]`。

| action | 参数 | 行为 / 返回 |
| --- | --- | --- |
| `dispatch` | `objective` 必填 1..8000；`contextRefs?` 数组；`mode?:"async"|"wait"`（默认 async）；`timeoutSec?` | 服务端解析 own membership→endpoint→Policy→ContextBundle/staging→job+outbox；返回 `{ok:true,data:{jobId,status,endpointId,queuePosition,idempotentReplay,mode,waitTimedOut?,waitedMs?}}`。`wait` 仅轮询 `min(timeoutSec*1000, maxWaitMs)`（默认 2000ms），超时如实 `status:"queued", waitTimedOut:true`，绝不无限阻塞。 |
| `status` | `jobId?` | 只读：own endpoint 摘要 + 最近 jobs（≤20）或指定 job + `inbox`/`awaitingAcceptance` + `pendingInboxCount`（+指定 job 的 `artifacts` 元数据）。**不修改状态、不自动已读**。 |
| `cancel` | `jobId` 必填 | 走 §2.2 取消状态机；返回 `{job, cancelRequested, pendingCancellation, alreadyTerminal}`。 |
| `report` | `jobId` 或 `eventId` + `summary` 必填（1..2000） | 本地 BOT 记录“已向用户汇报”；`queued→consumed`，返回 `{item,state:"consumed"}`；无 summary → `REPORT_REQUIRED`。 |
| `accept` | `jobId` 或 `eventId`；`note?` | 仅在 `report` 后允许 `consumed→handled`；未 report → `INBOX_NOT_CONSUMED`；已 handled 幂等。 |

- 返回：成功 `{ok:true,data}`；失败 `{ok:false,error:<AvatarErrorCode>,message,recordedBy:"tool:superfish_remote_avatar"}`。
- 错误码（完整联合类型见 `src/domain/avatar.ts` `AvatarErrorCode`）：`AVATAR_UNAVAILABLE`（flag off / endpoint 未启用或状态不可派发）、`LEGACY_REMOTE`（成员 runtime_node_id 非空但无 active v2 endpoint，或 protocol<2）、`MEMBERSHIP_NOT_REMOTE`、`NO_ACTIVE_MEMBERSHIP`、`PROJECT_NOT_ACTIVE`、`SESSION_UNKNOWN/INACTIVE/NOT_ROOT/ARCHIVED`、`AVATAR_CALL_CONTEXT_REQUIRED`、`AVATAR_CALL_ID_REQUIRED`、`POLICY_DENIED`、`SECRET_DETECTED`、`IDEMPOTENCY_CONFLICT`、`CONTEXT_*`（`REF_UNSUPPORTED/REF_INVALID/REF_DENIED/PATH_UNSAFE/FILE_TOO_LARGE/FILE_TYPE_REJECTED/LIMIT_EXCEEDED/SECRET_REJECTED/STAGE_CONFLICT`）、`ENDPOINT_*`、`PROTOCOL_UNSUPPORTED`、`AVATAR_SWITCH_BUSY`、`HUMAN_GATE_REQUIRED`、`AVATAR_FORBIDDEN`、`JOB_*`、`STALE_FENCING_TOKEN`、`STALE_ROW_VERSION`、`INVALID_JOB_TRANSITION`、`OUTBOX_INVALID_TRANSITION`、`INBOX_ITEM_NOT_FOUND`、`REPORT_REQUIRED`、`INBOX_NOT_CONSUMED`、`INBOX_INVALID_TRANSITION`、`ARTIFACT_*`（`PATH_UNSAFE/HASH_MISMATCH/SIZE_MISMATCH/ALREADY_EXISTS`）、`TRANSPORT_UNAVAILABLE`、`AVATAR_INTERNAL_ERROR` 等。

**AvatarService 公共接口**（`src/app/avatar-service.ts`；工具只接前 5 个模型动作对应方法，其余仅供宿主/Relay/Worker 注入）：

- 模型动作：`dispatch(caller, rawInput): Promise<AvatarResult<…>>`、`status(caller,{jobId?,limit?})`、`cancelJob(caller,jobId)`、`reportInbox(caller,{eventId?,jobId?,summary})`、`acceptInbox(caller,{eventId?,jobId?,note?})`。
- Owner 管理（Human Gate）：`bindEndpoint(actor,{membershipId,nodeId,remoteDshHome?,remoteProfile?,workspaceDir?,protocolVersion?,capabilities?,enabled?})`、`switchEndpoint(...)`、`enableEndpoint(actor,endpointId,{protocolVersion?,capabilities?})`、`pauseEndpoint(actor,endpointId)`、`retireEndpoint(actor,endpointId)`。
- Relay：`setRelay(port)`、`pumpDispatchOnce(limit?)`、`markJobSent(jobId)`、`recordDispatchFailure(jobId,{errorCode,errorDetail,retryable})`。
- Worker v2：`claimJob(jobId,{fencingToken,leaseOwner,leaseExpiresAt?,remoteExecutionId?})`、`recordWorkerFinal(jobId,{fencingToken,status,resultPreview?,resultRef?,resultJson?,errorCode?,errorDetail?,remoteSessionId?,partialResultRef?,resumeContext?})`、`markJobIndeterminate(jobId,{reason?,fencingToken?})`、`recoverOnStartup()`、`stageArtifact(jobId,{relPath,content,expectedSha256?,expectedBytes?,mime?,source?})`。
- 注入端口 `AvatarRelayPort`（`domain/avatar.ts`）：`deliverJob({job,endpoint,outbox,envelope}): Promise<{ok,errorCode?,errorMessage?,retryable?}>`；可选 `requestCancel({job,endpoint})`。`pumpDispatchOnce` 仅在 `deliverJob.ok===true` 调 `markJobSent`；可重试失败保持同一 outbox 行 `queued`，永久失败 `recordDispatchFailure` 使 job `failed` + outbox `failed` + 收件箱事件。

**Worker v2 / Relay 协议边界（本里程碑冻结）**：`AvatarJobEnvelopeV1 = {protocolVersion:2, kind:"avatar_run", jobId, endpointId, membershipId, projectId, botId, taskOrdinal, objective, contextBundle, contextBundleSha256, inputManifest, timeoutMs, createdAt, idempotencyKey}`。Relay 用 `pumpDispatchOnce` 读取 `job_dispatch outbox queued` 行 + job/endpoint，写 `<workDir>/station/avatars/<endpointId>/inbox/<jobId>.json`，成功即 `markJobSent`（outbox `sent`，job `dispatched`）。Worker claim 回执经 Relay 调 `claimJob`（`fencingToken = endpoint.fencing_token+1`）；终态经 `recordWorkerFinal`（必须带当前 token）；超时/结果丢失经 `markJobIndeterminate`。Worker v2/Relay 文件布局、能力 probe、ACL 取证、重试调度器、finalizing 清单/桥 lane 均不在本里程碑代码内。**Phase1B 用户可见动作 `respond_bridge`、`ask_local`、ACK、签名、`retry_from_bridge` 尚未实现；表与哈希公式已冻结，下一里程碑接入。**

## 8. 配置与默认值

- 插件 `SuperfishPluginConfig.avatarEnabled?: boolean`（默认 false；`applyForTest` 默认同）；`SuperfishRuntimeHandle.avatar: AvatarService`。
- `AvatarServiceConfig`：`enabled`（默认 false）、`avatarRoot?`（默认 `<storage.dataDir>/avatar`）、`maxContextRefs`(16)、`maxContextFiles`(8)、`maxContextFileBytes`(2 MiB)、`maxContextTotalBytes`(8 MiB)、`maxContextDepth`(8)、`maxResultPreviewChars`(4000)、`maxEventPreviewChars`(512)、`maxTimeoutSec`(3600)、`defaultTimeoutSec`(900)、`maxWaitMs`(2000)、`requirePolicy`(true；仅测试可 false)。
- Endpoint：`enabled` 默认 0，`protocol_version` 默认 0，必须 owner 显式 `bindEndpoint(..., protocolVersion:2, enabled:true)` 或 `enableEndpoint`；`enabled=0`/`protocol<2`/状态 paused/offline/error/provisioning → `AVATAR_UNAVAILABLE` / `LEGACY_REMOTE`；**没有向本地或 v1 的静默降级**。
- 存储/迁移门：`scripts/build-artifact-check.mjs` 的 36 SQL manifest 已含 `0023_v38_avatar_phase1.sql`；`scripts/verify-vitest.mjs` 动态包含 `tests/avatar-phase1a.test.ts`。

## 9. 测试与验证基线

- `tests/avatar-phase1a.test.ts`：33 tests（迁移空库/升级 v22→v23/失败回滚/CHECK/FK/唯一；canonical 公式；endpoint 唯一/切换/retire/pause；flag off；dispatch 幂等/冲突/策略/凭据；跨成员/跨项目；outbox 分 topic 状态；lease/fencing/旧 token；row_version CAS 与 finalizing 不占执行锁；取消/indeterminate/恢复不重跑；Context 路径/symlink-junction/超限/魔数/密钥拒绝；artifact hash/bytes/不覆盖；收件箱不自动已读/未 report 不可 accept；events 因果与四格审计；工具适配）。
- **变异自证（临时副本，单点变异后仅跑 `tests/avatar-phase1a.test.ts`，基线 33/33 PASS）**：5/5 变异被杀，均 exit=1（1 failed / 32 passed）：M1 `completed→running` 非法迁移被放行；M2 claim 不校验 `fencingToken=current+1`；M3 未 report 即可 accept；M4 artifact 跳过 sha256 校验；M5 文本文件跳过凭据脱敏扫描。临时副本已删除，未改本工作树。
- `verify-vitest`：30 files / 370 tests PASS。
- 需随本分支跑的验证：typecheck、build + build-artifact-check、boundary-check --self-test、copy-lint、privacy-check、verify-vitest，以及受迁移计数/工具注册影响的 verify 脚本（verify-delegations、verify-m1、verify-o04/o09/o10、verify-r09、verify-v26/v28/v29/v31*/v32*/w2/hive-retire、verify-phase-c-cognition 等）。
- 已知未在本里程碑执行/证明：Worker v2 真机与 Relay 真实 SSH、Phase1B bridge、完整 UI、生产 ACL 三主体、Wave0 独立签字、全量 110 门（下一里程碑合流后跑）。`live`/生产状态一律未变，本分支能力默认关闭。

## 10. Runtime revision（Worker v2 / Relay / ACL / Host wiring，追加，不修改以上冻结核心）

- **as-of**：2026-12-20（Asia/Shanghai）；在 §1–§9 冻结契约之上新增 Phase1A runtime 实施字段；如与 §1–§9 冲突，以本节记录的实施增补为准，核心语义（状态机、表、收件箱、权限、错误码、默认关闭）不变。
- **独立资产**：`src/host/station/avatar-worker-v2.mjs`（无相对依赖 ESM；构建复制为 `lib/avatar-worker-v2.mjs`，独立于 v1 `station-worker.mjs`；v1 目录/协议/任务不变）。资产导出 `AVATAR_WORKER_V2_VERSION="2.0.0"`、`AVATAR_WORKER_PROTOCOL_VERSION=2`、`AVATAR_WORKER_CAPABILITIES=["avatarJobs","persistentSession","sessionResume","aclProbe","preflightGate"]`。CLI：`--version` / `selftest` / `probe` / `run` / `serve` / `recover` / `cancel` / `inspect`（`--work-dir <root> --endpoint <id> [--job <id>]`）。
- **远端布局**：`<workDir>/station/avatars/config.json`（独立 v2 配置；不写/不改 v1 `station/config.json`）、`worker-v2.lock`（单实例排他锁，含 pid/processStartTime/workerId）、`<endpointId>/inbox/<jobId>.json`、`<endpointId>/inbox/<jobId>.inputs/<relPath>`、`<endpointId>/state/<jobId>/{claim.json,envelope.json,child.json,stdout.ndjson,stderr.txt,artifacts/<relPath>,cancel.json,rejected.json}`、`<endpointId>/outbox/<jobId>.json`、`<endpointId>/lease.json`、`<endpointId>/session.json`、`<endpointId>/preflight.json`、`<endpointId>/worker.json`、`<endpointId>/bridge/`（Phase1B 预留，1A 不启用）、`logs/`。`state/<jobId>` 为目录（对应 §5.2/任务口径的 `state/<jobId>`），`outbox/<jobId>.json` 为唯一不可变终态回执。
- **Envelope 增补（additive）**：在 §7 Envelope 上追加 `requestedSessionId: string|null`（服务端取 `endpoint.remote_session_id`；worker 只信该字段与 `session.json` 的匹配；二者不一致/缺失会话即 `REMOTE_SESSION_UNAVAILABLE`，绝不静默新建）、`artifactPaths: string[]`（空数组=采集 workspace 全部普通文件；非空=显式清单，缺失/越界即失败并报告）、`limits:{maxArtifacts,maxArtifactBytes,maxTotalArtifactBytes}`、`envelopeSha256=sha256Tag(canonicalJson(envelope 去掉 envelopeSha256))`。worker 重新校验 protocolVersion=2/kind/ids/objective/contextBundleSha256/inputManifest 的 v+files+manifestSha256/requestedSessionId/limits/envelopeSha256；校验失败只写 `state/<jobId>/rejected.json`，不 claim、不写 outbox。
- **lease/fencing**：`lease.json` 含 `token`（并与 `fencingToken` 等值）、`ownerWorkerId`、`pid`、`processStartTime`/`processStartTimeMs`、`leaseId`、`state=active|released`、`jobId`、`heartbeatAt`、`ttlMs`、`childPid/childStartTimeMs/childCommandLine`。新 token 仅当旧 lease=released，或经 PID+创建时间+命令行（`avatar-worker-v2.mjs`）证实旧 worker 与其记录的 DSH 子进程均不存在时才 `current.token+1`；TTL 只作失联信号，绝不抢占；仍有活 owner/child 返回 `REMOTE_SESSION_BUSY`；损坏 lease 返回 `LEASE_CORRUPTED`。worker 运行期每 ttl/3 心跳；所有 outbox/claim 写前校验 active+token+job+ownerWorkerId+leaseId，不符 `STALE_FENCING` 拒绝。旧 token 的迟到回执由 Relay/Service 再以 endpoint/job token 校验（`STALE_FENCING_TOKEN`）。`recover` 仅核对 claim/outbox 与 lease 身份，无结果的有 claim job 写 `indeterminate`（`ALREADY_CLAIMED_NO_RESULT`/`CLAIMED_NO_RESULT_ON_WORKER_RESTART`），绝不重跑。
- **Persistent session**：首次（无 `session.json` 且 `requestedSessionId=null`）允许新会话；仅当 `exitCode=0` + NDJSON `final.reason.kind="completed"` + `final.sessionId` 存在 + `session` 事件的 `sessionId` 与 final 一致且格式合法时 completed，并将 `{remoteSessionId,cwd,profile,dshHome,createdAt,...}` 原子写入 `session.json`。后续（`session.json` 已存在或 envelope.requestedSessionId 非空）必须同 cwd/profile/DSH_HOME 且 `--session-id` 续聊；请求与存档冲突/JSONL 缺失/`--session-id` 报 preset/lock/cwd 错分别 fail closed，首轮失败不创建替代会话。`sessionStorage:{relativePath,sizeBytes}` 追加在 outbox 便于核对同路径增长。NDJSON 原文保留在 `state/<jobId>/stdout.ndjson`，outbox 记录解析后的 `toolCalls`/exit/final 摘要。
- **Preflight/ACL gate**：worker `probe`/派发前 `runPreflight` 顺序验证路径与权限模式（必须 `workspace-write` + `never`）、真实只读 `acl-probe.ps1` 对 `workDir/home/station/workspace` 逐根执行（exit0、`safe=true`、`reasonCodes=[]`、`unverifiable=[]`；精确 SID allowlist、拒绝宽组 SID）、DSH 版本可执行、profile-only headless + deepseek-flash patch、已有 session 可 adopt（cwd/profile/DSH_HOME/JSONL）。任一项失败不 claim；ACL 失败码 `STATION_ACL_UNSAFE`。`probe` 返回 workerVersion/protocolVersion/capabilities/checks/acl/workerAssetSha256/dshVersion/session/canary（`canary` 为 Phase1B 保留钩子；1A 不声明 bridge/MCP/inline）。`capabilities` 增补 `mcpClientAvailable:false,bridgeTool:false,bridgeHook:"phase1b-reserved",inlineBrokerEnabled:false,inlineBrokerUnsupported:true`。
- **Capability matrix（强制，不回落）**：`isValidAvatarRuntimeCapabilities` 要求 `workerVersion` major>=2、`protocolVersion=2`、capabilities 含 `avatarJobs`+`persistentSession`、`aclSafe=true`、精确 SID allowlist（非空且非 Everyone/Users/Authenticated Users 等宽组）。`bindEndpoint/switchEndpoint(enabled) 与 enableEndpoint` 无有效能力记录返回 `AVATAR_UNAVAILABLE`；dispatch 时无能力/仅旧格式返回 `LEGACY_REMOTE`，有版本但 ACL/能力不全返回 `AVATAR_UNAVAILABLE`。endpoint 记录 `remoteSessionId` 在 `recordWorkerFinal` 同事务持久化，供下一 job `requestedSessionId`。`pumpDispatchOnce` 的 `failed` 计数同时统计永久与可重试派送失败。
- **产物采集/outbox**：仅 workspace 普通文件；拒绝/跳过 symlink/junction/reparse、硬链接、越界、绝对/UNC/ADS/`..`、控制字符、保留名、深/超大/总数/总字节超限；排除 `.git/node_modules/.superfish/.dsh/.agents/.venv/venv/__pycache__`；`skippedArtifacts[{relPath,reason,sizeBytes?}]` 明示原因；产物先独占写入 `state/<jobId>/artifacts/<relPath>`（0444），outbox `artifacts:[{relPath,sizeBytes,sha256:"sha256:..."}]`；`artifactCount`、`finalText`、`exitCode`、`durationMs`、`finalizedAt`、`remoteSessionId`、`resume/cancel` 标记齐全。outbox 用临时文件 fsync + link 原子排他创建；已存在同 canonical 内容幂等，异内容 `IMMUTABLE_FILE_CONFLICT`。Relay 取回后逐件校验大小+sha256 再 `stageArtifact`；篡改/缺失不改 job 为完成，而是 `failed`（`ARTIFACT_HASH_MISMATCH`/`ARTIFACT_MISSING` 等）。
- **取消/超时**：`cancel.json` 为 mark（`state/<jobId>/cancel.json`）；claim 前取消 → 直接 `cancelled`；运行中发现 cancel → 用记录的真实 PID+创建时间+命令行（dshEntry/profile/--json）再核验后 `taskkill /PID <pid> /T /F`（仅自己的 DSH 树）；无法核验不杀，返回 `indeterminate/DSH_KILL_UNVERIFIED`；成功确认 → `cancelled` + `workerConfirmation:{confirmed:true,killVerified:true,killedAt}`，服务仅接受 worker 终态，已终态不可覆盖。超时 → 身份核验后杀树 → `indeterminate/DSH_TIMEOUT`；由 Relay 调 `markJobIndeterminate`，禁止自动重跑。
- **Relay/Transport**：`AvatarRelay`（`src/app/avatar-relay.ts`）实现 `AvatarRelayPort.deliverJob/requestCancel` 与 `probeEndpoint/pollJob`；每次派发前重新执行真实 probe（不缓存 pass；ACL unsafe → 永久失败 `STATION_ACL_UNSAFE`，不写 inbox），上传输入文件+envelope 到远端 inbox，scp 临时文件+远端 sha256 校验+原子提交（同内容幂等，异内容 `REMOTE_FILE_CONFLICT`）。`pollJob` 读取 claim → `claimJob`（token 单调）→ 读取并校验 outbox（identity/idempotency/token/status/artifact 形状）→ artifacts 逐个 get+hash 校验+stage → `recordWorkerFinal`；indeterminate 转 `markJobIndeterminate`；过期无结果先请求取消再标 `RESULT_TIMEOUT_OR_LOST`；从不重投已 claim job。生产传输 `src/host/avatar-ssh.ts`：OpenSSH/scp（严格 host key、固定 argv、允许列表环境），小控制请求经 scp 到远端 TEMP 的随机请求文件 + 静态编码 loader 执行（规避 cmd 行长度与 PowerShell stdin 大输入问题），文件上传先落 `.tmp` 再远端校验提交；仅复用 `station-ssh.ts` 的 OpenSSH 参数/环境/校验原语，不改 v1 脚本、不加 SSH 库。
- **Host wiring**：`src/app/avatar-runtime-runner.ts` 单飞 tick（`pumpDispatchOnce` → cancel 信号 → `pollJob`）；`applyForTest` 增加 `avatarTransport?` / `avatarRunnerOnBoot?` / `avatarRunnerIntervalMs?`；宿主 `avatarEnabled=false`（默认）时**不创建** relay/transport/timer（零网络/行为），为 true 时装配 `AvatarRelay`、`AvatarRuntimeRunner`、`recoverOnStartup()` 与可关后台 timer（unref，dispose 停止并等待进行中 tick）。`handle.avatarRelay/avatarRuntimeRunner` 可选暴露供测试/路由；off 时不出现。
- **Owner endpoint 路由（最小）**：`src/host/routes/avatars-routes.ts`（`/superfish/api/avatars/endpoints...`，全部 owner 认证 + 四格 Human Gate 归属）：`GET /avatars/endpoints`、`POST /avatars/endpoints`、`POST /avatars/endpoints/:id/{probe,enable,resume,pause,retire,switch}`；能力只取真实远端 probe，绝不接受请求体伪造；probe 失败不 enable/switch。未新增控制台 UI（按 Phase1B/后续）。
- **测试**：`tests/avatar-phase1a-runtime.test.ts` 17 tests 覆盖 Worker v2 envelope/claim/session/artifact/traversal/lease/fencing/outbox/cancel/timeout(real child)/recover/preflight ACL fail-closed/capability matrix/Relay 真实临时文件 IPC/ACL gate/artifact tamper/runner single-flight/Host wiring；Worker 自带 `selftest`。真实隔离端到端证据见运行时取证目录（非生产库/非生产根）。Phase1B bridge/MCP/签名/动态清单/完整 UI 仍不在本修订范围，`mcpClientAvailable=false`、`bridgeHook=phase1b-reserved`。
