# Companion 遗忘传播内核（Phase II P2）

`src/app/companion-forget-service.ts` 的 `CompanionForgetService` 是宿主可信的 owner 手势，
同步执行、不调用模型、不新增迁移/表。它只负责「忘记一条普通 owner-confirmed 记录并让已派生
的宿主侧记忆不再继续复述它」。宿主接线、HTTP 入口与 Journal UI 已接入（见下文），但这不是
物理擦除：核心记忆终态行、失效摘要历史、源消息/线程与 provider 侧缓存仍然保留。

## API

```ts
const service = new CompanionForgetService({
  recordStore: companionStore,          // 必填：getRecord / deleteRecord / threadIdOfMessage
  coreMemoryStore,                      // 可选：getBinding / listActive / listPending / retireOwnerEntry / rejectProposal
  threadSummaryStore,                   // 可选：getBinding / invalidate
});
const result = service.forgetRecord(recordId, { note?: string });
// DomainResult<CompanionForgetReport>；同步返回，不抛业务异常
```

- 主人身份固定为字面量 `"owner"`（`COMPANION_FORGET_SERVICE_OWNER_ID`）。构造时核对
  `coreMemoryStore.getBinding().ownerId` 与 `threadSummaryStore.getBinding().ownerId`，不一致直接
  抛配置错误；构造只接受上述三个注入键，不接受 `generate`/`ownerId` 等。
- `recordId` 校验为单行 `cr_` 前缀标识（≤128 字符，`[A-Za-z0-9._:-]`）；格式非法 `FORGET_INVALID`。
  payload 只允许 `note`；出现 `ownerId`/`actor`/`role`/`author`/`status` 等伪造权威字段返回
  `FORGET_FORBIDDEN`；其它未知键或超长/空白/控制字符 `note` 返回 `FORGET_INVALID`。
- 记录不存在（含已忘记后的重复调用）返回 `FORGET_NOT_FOUND`，不读写依赖。

## 宿主接线（仅 Companion V2 enabled）

- `src/host/index.ts` 在 `companionV2Config.enabled` 的既有 opt-in 分支里，于
  `CompanionCoreMemoryStore` / `CompanionThreadSummaryStore` 构造成功之后构造
  `CompanionForgetService({ recordStore: companionStore, coreMemoryStore, threadSummaryStore })`：
  三者同用 `storage.controlDb`、owner 均为固定 `"owner"`（构造期校验 binding）。构造不做写入、
  不启动计时器/模型。
- 服务挂到运行时返回 handle 的可选字段 `companionForgetService`，并通过 `routeDeps` 的
  `companionForgetService` 传入 home routes。`applyForTest` 返回的 handle 同样可见该字段。
- Companion V2 未启用（或配置无效）时不构造该服务、不创建相关 binding、不迁移额外表；旧路径
  保持原样。V2 初始化失败时整个 V2 runtime 回退到旧路径（`companionForgetService` 也不存在）。

## HTTP API

`POST /superfish/api/companion/forget`（沿用既有 owner 鉴权：只接受宿主认证的
`peer.principal.kind === "owner"` 或显式本地 owner 测试 seams；配对 Bearer、pet、guest、无
peer/无会话均为 `403 OWNER_REQUIRED`，在读取 body / 任何写入之前拒绝）。

- body 严格白名单：`{ id: string, note?: string }`。`actor` / `ownerId` / `role` / `owner` /
  `status` 等伪造权威字段、任何未知键、非字符串 `note` 均为 `400 FORGET_INVALID`，不调用
  service、零写入。`id` 与 `note` 的格式/长度/控制字符再由 service 校验（`FORGET_INVALID`）。
- 仅当服务存在（V2 enabled）时路由调用 `service.forgetRecord(id, { note? })`，**不会**落回
  `CompanionStore.deleteRecord`。成功：`200 { ok:true, data: CompanionForgetReport, error:null }`，
  响应 `cache-control: no-store` / `x-content-type-options: nosniff`；`data` 只重建以下字段，不透传
  service 额外字段：`recordId, kind, deleted, retiredCoreMemoryIds,
  rejectedCoreMemoryProposalIds, invalidatedThreads, warnings, partial`。
- 失败：永不返回 `200 ok:true`。`data` 为安全重建的失败报告（若有）或 `null`，`error.code` 为
  `FORGET_*` 固定码，`error.message` 为路由内固定文案（不采用 service/异常原始 message，避免
  正文/SQL/异常文本泄漏）。HTTP 映射：`FORGET_INVALID → 400`、`FORGET_FORBIDDEN → 403`、
  `FORGET_NOT_FOUND → 404`；核心记忆/摘要/删除/存储失败在 `report.partial === true` 时 `409`，
  否则 `500`。即使故障 service 错误返回 `ok:true` 但 `deleted !== true` 也为 `409`
  `FORGET_RECORD_DELETE_FAILED`；service 抛异常 → `500 FORGET_STORAGE_FAILED`。
- 兼容旧路径：service 不存在（V2 disabled/旧 Host/旧单测注入）时保持原行为
  `200 { ok:true, data: boolean }`，即 `store.deleteRecord(id)` 的 `true/false`，不做传播。

## Journal UI

- `src/client/companion/client.ts` 的 `personal.forget(id)` 返回 `boolean | CompanionForgetReport`
  （新增导出类型 `CompanionForgetReport` / `CompanionForgottenThreadSummary`）；旧 Host 的
  boolean 仍被接受。
- `Journal.tsx` 的删除按钮仍由 owner 点击「删除 → 永久删除全部版本」两步确认触发，不自动执行、
  不调用模型。同一时刻只允许一个 forget 请求（同步 ref 锁，重复点击只发一次）。
- 报告成功（`deleted:true`）时：显示安全 notice（如「已遗忘这条记录；生效中的 2 条核心记忆、
  1 段旧摘要已退出回答，不会自动恢复」，含被驳回的待审提案数；`warnings`/`partial` 明确说
  「未能核实/未能处理，未必已退出回答」，不称全部清除）；不展示被忘正文；调用 `props.onChange`
  让 Home 刷新最近对话/记录，Journal 自身重新拉取 records/history。
- 旧 Host boolean `true` 兼容旧文案；boolean `false`、`deleted:false` 或畸形响应按失败处理。
  请求失败时保留当前记录/详情与列表，不以成功文案覆盖，并显示服务端安全错误；不调用 `onChange`。
- 详情底部文案改为：遗忘后相关核心记忆与旧摘要会退出回答，但不会物理清除历史留档；原对话和
  备份不受影响。

### 成功报告（只含 id/kind/计数，无正文/来源/FTS token）

```ts
interface CompanionForgetReport {
  recordId: string;
  kind: "memory" | "commitment" | "reflection" | "origin";
  deleted: boolean;
  retiredCoreMemoryIds: string[];
  rejectedCoreMemoryProposalIds: string[];
  invalidatedThreads: { threadId: string; summaryId?: string; version?: number }[];
  warnings: ("DEPENDENCY_STORE_NOT_CONFIGURED")[];
  partial: boolean;
}
```

四种记录类型（memory/commitment/reflection/origin）均允许；已过期 memory 也可忘记。
未注入 `coreMemoryStore` 或 `threadSummaryStore` 时仍删除记录，但 `warnings` 带
`DEPENDENCY_STORE_NOT_CONFIGURED`（无法确认不存在派生引用），相应数组为空。

## 顺序

1. 读取目标记录（`getRecord`，含过期行）；不存在 → `FORGET_NOT_FOUND`，无副作用。
2. **写前收集依赖**：
   - `coreMemoryStore.listActive()` / `listPending()` 中 `sourceRefs` **精确包含** `recordId` 的条目；
   - 若 `record.messageId` 非空且注入了摘要 store：`recordStore.threadIdOfMessage(messageId)` 找线程。
3. 对收集到的 active 核心记忆逐条 `retireOwnerEntry(id, { reason })`；`reason` 形如
   `source forgotten: <recordId> — <归一化 note>`（≤500 码点）。终态审计行保留。
4. 对收集到的 pending 提案逐条 `rejectProposal(id, { reason })`。终态审计行保留。
5. 若找到线程：`threadSummaryStore.invalidate(threadId, "source_forgotten")`。**保守整线程失效**：
   不要求摘要的 `sourceMessageIds` 显式包含该消息 id。active → 终态 stale，历史与正文保留，
   `getActive` 不再返回可用摘要，`listHistory` 首行 `staleReason === "source_forgotten"`。
   已经逻辑过期（如 `thread_advanced`）但原始行仍 active 的摘要同样被终结。
6. 最后 `recordStore.deleteRecord(recordId)`：硬删该记录**所有版本**并删 FTS 行。记录删除是
   最后一步；前序任何一步失败都不会走到这里。

其他记录、其他线程摘要、`sourceRefs` 不精确等于 `recordId`（如带前缀/后缀）的核心记忆/提案
均不动；已 terminal 的核心记忆与摘要不回滚不改写；源消息、线程本身不删除。

## 原子性与失败语义

- **共享连接（生产控制库）**：三个具体 store 在构造时把各自 `SqlDatabase` 句柄登记到内部
  WeakMap（`src/storage/store-database.ts`）。当注入的全部 store 都登记且
  `unwrapRawSqliteDb` 后为同一连接时，整个流程包在一个 `inImmediateTx`（`BEGIN IMMEDIATE`）里；
  store 自己的事务调用自动降为 SAVEPOINT。任一步抛错/返回失败：抛内部哨兵 → 最外层
  `ROLLBACK`，`forgetRecord` 返回 `ok:false`，`detail = { report, rolledBack: true, stage, causeCode? }`，
  其中 `report.deleted=false`、各 id 数组为空、`partial=false`。**记录与依赖全部回到操作前**。
- **无法证明共享连接（包装器、测试替身、跨库 store）**：按同一顺序顺序执行，首个失败即停止，
  不清偿、不继续。返回 `ok:false`，`detail = { report, rolledBack: false, stage, causeCode? }`；
  `report` 如实列出已完成的 retire/reject/invalidate 与 `deleted`（最后一步失败时为 `false`），
  只要仍有任何已生效副作用即 `partial: true`。之后再次调用会只处理仍 eligible 的条目（已
  retired/rejected/stale 不再出现在 listActive/listPending 或 raw active 中），可安全续做。
- 从不把部分失败报成 `ok:true`。所有错误 `message` 为固定文案，`causeCode` 仅透传形如
  `CORE_MEMORY_STORAGE_FAILED` 的 store 错误码，不回显原始异常文本/记录正文。
- 错误码：`FORGET_INVALID`、`FORGET_FORBIDDEN`、`FORGET_NOT_FOUND`、
  `FORGET_CORE_MEMORY_FAILED`、`FORGET_THREAD_SUMMARY_FAILED`、`FORGET_RECORD_DELETE_FAILED`、
  `FORGET_STORAGE_FAILED`；`detail.stage` 标明 `load_record` / `load_core_memory` / `load_thread` /
  `core_retire` / `core_reject` / `thread_summary_invalidate` / `record_delete`。

## 明确未做 / 已知边界

- 后续（2026-12-22）：SelfRevision 的 source taint 已由 `COMPANION-SELF-TAINT.md` 接续补上；
  本条以下关于 SelfRevision 的“未做”是当时原文，保留为历史记录。
- 后续（2026-12-22 S1）：append-only `sf_companion_forget_audit` 审计表已由
  `COMPANION-FORGET-AUDIT.md` 接续补上（control v55 / `0040_v55_companion_forget_audit.sql`）；
  它只记 ids/counts/codes，不改本页的 forget 语义。
- 后续（2026-12-22 S2）：只读 `CompanionProvenanceView` 已由 `COMPANION-PROVENANCE-VIEW.md`
  接续（owner-only GET 只读汇总，不改 forget 行为，无新 migration）。
- 未做 SelfRevision 的遗忘传播、rollback taint 清理、通用 provenance DAG 图、数据库/provider KV/
  模型侧映像的物理清除、审计表、自动过期清理、摘要自动重新生成；本次未新增迁移/表。
- 摘要失效后不会自行 regeneration：需要主人通过既有线程摘要 UI（会话详情里的摘要面板 /
  `ThreadSummarySheet` 的「更新摘要」/「生成摘要」→ `/companion/thread-summary/refresh`）
  显式重新生成。
- **不是「彻底删除」**：核心记忆终态行（retired/rejected）、失效摘要历史行、源消息、线程与
  其它历史留档仍在库中；失效只保证它们不再作为 active 上下文/召回进入回答。provider 侧的
  KV/缓存/映像不在本服务触及范围。
- 不是「数据库全量擦除」：源消息、线程、核心记忆终态行、stale 摘要历史行及其正文仍留在库里
  （这是既有审计/历史契约）；失效保证它们不再进入 active 上下文/召回。FTS 只删除目标记录的
  当前索引行（其旧版本索引在保存时已不存在）。
- 摘要失效粒度是线程级的：同一线程里与目标记录无关的其他事实也会随摘要一起失效，直到宿主
  以后显式重新生成摘要（不在本服务范围）。
- 依赖识别只做 `sourceRefs` 字符串精确匹配与 `records.message_id` 直接所属线程；不解析间接
  引用、文本相似或其它表。
- 原子性只在注入的 store 可证明共享同一底层连接时成立；包装器/跨库 store 走顺序降级并如实
  报告部分失败，不做补偿回滚。
- 本服务没有模型、网络、文件或环境变量依赖；`forgetRecord` 为同步方法。

## 验证

`tests/companion-forget-service.test.ts`（21 个真实临时 SQLite 用例）覆盖：全量传播与无关行
不动、全部版本+FTS 删除、无 messageId、过期记录、四种 kind、重复忘记 NOT_FOUND、输入/伪造
字段拒绝、可选依赖缺失 warning、各阶段失败包装器与真实 DB 触发器下的共享事务回滚、owner
绑定不匹配、构造期无模型接缝、已逻辑过期摘要的终结。

接线/入口新增：

- `tests/companion-forget-host-wiring.test.ts`：V2 enabled 构造并暴露 `companionForgetService`；
  disabled 无 service 且保持 boolean 旧行为；经 Host route 成功报告 + 真实删除/核心退役/摘要
  stale + no-store/无正文泄漏；重复 forget 404 零额外副作用；错 id/未知键/伪造字段 400 零写；
  pet/配对 Bearer/无 peer 403 零写；真实 SQLite 触发器导致共享事务回滚并 500，移除后重试成功。
- `tests/companion-forget-routes.test.ts`：fake panel handler 下的报告/失败映射（400/403/404/
  409/500）、包装器非原子失败与 partial 真值、service 谎报 `ok:true+deleted:false` 不返 200、
  报告字段重建与异常文本脱敏、兼容 boolean、owner 门禁。
- `tests/companion-forget-client.test.ts`：client 解析 boolean 与 report、partial 错误 detailData。
- `tests/companion-forget-ui.test.ts`（jsdom）：Journal 确认后 notice/onChange/列表刷新、warnings
  与 partial 不称全清、失败保留列表与安全错误、boolean 兼容、无自动调用/模型、同步双击只发一次。
