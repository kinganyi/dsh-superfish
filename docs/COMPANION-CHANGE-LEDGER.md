# CompanionChangeLedger（最小派生读模型）

Phase II P2。2026-12-22，由 `CompanionChangeLedgerService` 与 owner-only `GET /superfish/api/companion/changes` 提供；**不是第二真相源，不写数据库、不 ack/resolve/approve、不调用模型、不建定时器**。

## 数据来源（只读投影）

- `memory_suggestion`：`CompanionStore.pendingProposals` 的普通 memory/commitment/reflection 待审建议；`decisionRequired:true`；有效线程 ID 时给出 `openIntent:{kind:"open_thread",threadId}`。
- `session_alert`：既有 `DshSessionAlerts.activeItems()` 中 `status==="active"` 的会话提醒；不返回 cwd、问题正文、错误原文、工具参数；安全 hostSessionId 才给 `openIntent:{kind:"open_session",hostSessionId}`。
- `attention`：M5AttentionStore 只读列表，过滤终态（acked/dismissed/expired/suppressed）与 `expiresAt<=now` 的项；仅返回脱敏标题/来源类摘要，不提供打开动作。

## DTO 与安全

每条 change 为白名单：`changeId, source, sourceId, kind, title, summary?, priority(urgent|high|normal|low), decisionRequired, visibility:"owner", createdAt, updatedAt, revision, openIntent`。

- `changeId` 由 `source|sourceId|revision` 确定性哈希，不依赖当前时间/排序；revision 变化生成新 ID。
- title/summary 经控制字符清洗/长度上限（title≤160、summary≤240）；不含内部 ownerId/token/secret。
- 排序：decisionRequired 优先，其次 urgency（urgent>high>normal>low），再时间倒序与 changeId；limit 1..100（默认50）、offset安全整数。
- `cursor` 是**完整快照的确定性摘要**（`cur_...`），不是持久事件游标，不支持 since/delta/resume；limit/offset 只影响返回切片，cursor 仍基于完整快照。无变更时为稳定空快照 token。
- 单来源异常只跳过该源并给固定 `warnings:["source_unavailable"]`；provider 返回坏项丢弃；不泄漏底层错误。
- 路由 `GET` 仅接受 `limit`/`offset`（重复/未知/非法字符 400），复用 owner 面板认证（无 cookie/pet/member/配对 Bearer 403零写），no-store+nosniff；服务未接线返回空快照，服务异常503固定文案。

## 未做 / 边界

- 未新增独立 Home UI；现有待审收件箱、会话提醒区保持原行为。
- 不读取/不合并 outbox/delegation 等未接入源；不跨进程同步、不做增量游标/确认/已读状态。
- 不能替代各来源的权威状态；任何操作仍须去其来源页面（打开线程/会话、保存/忽略、审批/回答）。
