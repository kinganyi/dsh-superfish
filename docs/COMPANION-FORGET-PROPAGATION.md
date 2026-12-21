# Companion 遗忘传播内核（Phase II P2）

`src/app/companion-forget-service.ts` 的 `CompanionForgetService` 是宿主可信的 owner 手势，
同步执行、不调用模型、不新增路由/UI/迁移/表。它只负责「忘记一条普通 owner-confirmed 记录
并让已派生的宿主侧记忆不再继续复述它」。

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

- 未做 SelfRevision 的遗忘传播、rollback taint 清理、通用 provenance DAG 图、数据库/provider KV
  的物理清除、审计表、自动过期清理、摘要重新生成、任何 HTTP API/UI/宿主接线/迁移/新表。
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
