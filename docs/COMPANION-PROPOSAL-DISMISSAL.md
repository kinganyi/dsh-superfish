# Companion 普通建议的持久忽略（Proposal Dismissal）

Phase II P2：owner 在主页收件箱或原对话中对普通 `memory` / `commitment` / `reflection` 建议选择“忽略”后，忽略状态写入控制库，刷新页面、重新打开主页或重启宿主后不再出现该待确认建议。原答复消息、`details` 中的建议正文、来源和复制能力保持不变；不创建记录、不调用模型，也不改动审核、核心记忆、摘要或自动触发逻辑。

## 1. 迁移（control v33 → v34）

新增迁移：`src/storage/migrations/control/0034_v49_companion_proposal_dismissals.sql`。

- 当前控制库版本 **v34**；迁移清单共 **47** 个 SQL（control 34 + memory 9 + corpus 4）。
- 只新增表/索引/触发器，不重建、不修改旧的 `sf_companion_messages`、`sf_companion_records`、线程、资料、FTS 或审核表。
- 新表 `sf_companion_proposal_dismissals`：

| 列 | 约束 |
| --- | --- |
| `message_id` | `TEXT PRIMARY KEY`，长度 1..160、非首尾空白，外键 `REFERENCES sf_companion_messages(id) ON UPDATE RESTRICT ON DELETE CASCADE` |
| `dismissed_at` | `TEXT NOT NULL`，必须是规范的 24 字符 UTC ISO 时间（`YYYY-MM-DDTHH:mm:ss.sssZ`）；CHECK 同时验证形状、真实日历时间和毫秒精度 |
| `note` | 可选 `TEXT`；非空时长度 1..500，并拒绝 NUL 字节。路由不接收 `note`，仅可信 store API 可用 |

触发器与 DB 语义：

- `trg_sf_companion_proposal_dismissals_insert_guard`（`BEFORE INSERT`）：只有对应消息存在、角色为 `assistant`、`details` 是合法 JSON 且 `proposal` 为对象、`kind ∈ {memory,commitment,reflection}`、`text` 为非空字符串且不超过 4000 字符时才可写入；若该 `message_id` 已有 `current = 1` 的记录，则拒绝。`theme` / `quiet`、用户消息、无消息、无/坏建议、无 `message_id` 均无法落库。
- `trg_sf_companion_proposal_dismissals_no_update`：任何 UPDATE 均拒绝。
- `trg_sf_companion_proposal_dismissals_no_delete`：当原消息仍存在时直接 DELETE 被拒绝（append-only）；只是在通过既有 `deleteThread` 删除整个线程、原消息已随父级级联删除时，关联 dismissal 才可被级联清理。
- `trg_sf_companion_records_not_dismissed_bi` / `_bu`：`sf_companion_records` 插入或更新为 `current = 1` 且引用已忽略 `message_id` 时拒绝，防止绕过 store 直接写记录。
- 已保存（`current = 1` 且 `message_id` 相同）时，dismissal 插入被触发器拒绝；store 在事务中先做同样的检查并返回 `CONFLICT`。

迁移由既有 checksum 迁移器执行；旧 v33 数据、记录与 FTS 原样保留，重启不重复执行。

## 2. Store API 与控制库语义

`CompanionStore`：

```ts
dismissPendingProposal(
  messageId: string,
  options?: { note?: string; now?: string },
): CompanionProposalDismissal

interface CompanionProposalDismissal {
  readonly messageId: string;
  readonly dismissedAt: string;
  readonly note?: string;
}
```

- 这是 owner 信任边界内的 store API，不接收 owner/actor 参数；owner 鉴权仍在路由层。
- `messageId` 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$`，否则 `INVALID`。
- 只接受普通三类 `memory` / `commitment` / `reflection`；`theme` / `quiet` 走原有本地设置确认路径并返回 `INVALID`；不存在消息、用户消息或无建议消息返回 `NOT_FOUND`；存在但坏的建议返回 `INVALID`。
- 已保存：`CONFLICT`（“这条建议已经保存…”）。已忽略：**幂等**返回现有 dismissal；不改 `dismissedAt` / `note`，不重复写行，不产生额外变更。
- 整个“查重 + 校验 + 插入”在 `BEGIN IMMEDIATE` 事务中执行；同一消息的 `message_id` 主键提供第二层唯一约束。跨连接并发 `saveRecord` 与 `dismissPendingProposal` 由 SQLite 写事务串行化：恰好一方成功，另一方得到 `CONFLICT`，不会同时出现记录与 dismissal。
- `saveRecord` 对带 `messageId` 的新记录额外检查 dismissal，已忽略时返回 `CONFLICT`（包括 `/companion/save` 的 `messageId` 绑定路径与 `/companion/proposal` 的 `save`）。不带 `messageId` 的 Journal 手动新建仍是独立记录，不会解除忽略或将记录绑定到原消息。
- `forget` / `deleteRecord` 只操作记录；不会清除 dismissal。被忽略的原答复和 `details` 不会因 dismiss 被删除或改写。

## 3. 读取投影与 API

- `CompanionMessage` 增加必填 `proposalDismissed: boolean`。`messageQuery` 左连接 dismissal，并同时左连接当前保存记录，因此 `getMessage()`、`messages()`、`messagesWithSeq()`、回放与导出归档都带该标记，普通消息为 `false`，已忽略消息为 `true`。
- `pendingProposals()` 增加 `LEFT JOIN sf_companion_proposal_dismissals … AND d.message_id IS NULL`，已忽略建议不再进入待确认列表；`HomeService.snapshot().pendingProposals` 与 `CompanionChangeLedgerService`（含对显式 `proposalDismissed` 的防御过滤）随之排除。
- 原 `details.proposal` 和原答复正文继续可读取；读取侧不会改写正文或把忽略当成保存。

### `POST /superfish/api/companion/proposal`

继承现有 owner-only 鉴权、`no-store` 响应和错误封装；请求体仍只消费 `messageId` 与 `decision`（`save` / `dismiss`，`save` 可带既有 `validUntil`；不带 `note`）。`validUntil` 仍不能用于 `dismiss`；多余展示字段不能决定保存内容。

- `dismiss` 成功（含首次写入）：`200 { ok:true, data:{ decision:"dismissed", messageId, dismissedAt } }`。
- 重复 `dismiss`：`200`，返回同一 `dismissedAt`，只保留一行。
- `save` 遇到已忽略消息：`409 CONFLICT`；`/companion/save` 携带已忽略 `messageId` 同样 `409 CONFLICT`。普通错误映射：`NOT_FOUND → 404`、`CONFLICT → 409`、`INVALID → 400`。
- 无 cookie/本地匿名、pet、bot、裸/配对 Bearer 等非 owner 调用返回 `403 OWNER_REQUIRED` 且零写入；已退役的桌面配对 `/v1/chat/proposal` 仍为 `410`，不会因本功能恢复写入口。

## 4. 客户端 UI

### Conversation

- `proposalDismissed === true` 时立即把建议卡视为不存在：不渲染建议卡、不显示“核对并保存”“忽略”“查看建议”，并隐藏原先 `!p && !savedRecordId` 的“存为记录”手动按钮，避免已忽略内容冒充可保存建议。正文、来源、模型标记与“复制”保持原样。
- 普通建议点击“忽略”成功后会同时关闭当前卡片；不提供撤销/取消忽略/重新打开建议的入口。失败时卡片保持可见，由 Home 显示安全错误。设置建议（`theme` / `quiet`）仍使用原有本地“收起”/“查看建议”逻辑。
- 文案由“仅收起，之后仍可查看建议”改为“忽略后不再提示，原对话正文仍保留”。

### Home 收件箱

- 每条待确认建议新增“忽略”按钮，与“核对并保存”“查看原对话”一样受进行中状态互斥保护（请求期间禁用，防重复提交）。
- 忽略成功：从本地 `pendingProposals` 移除该项、清理保留期输入、显示“已忽略这条建议，之后不再提示；原对话正文仍保留。”并调用主页刷新，由服务端 flag 决定后续状态；原对话消息也被标记为已忽略，避免本次页面里继续出现建议卡。
- 忽略失败/网络拒绝：条目保留，显示路由安全错误或“忽略没有完成，请稍后重试。”，不清除条目、不声称成功、不刷新列表；非 owner 的写请求由路由拒绝。
- 收件箱提示同步说明忽略后不再提示且原对话正文仍保留。

## 5. 非目标与边界

- 不修改模型、模型选择、审核/人工门、核心记忆、线程摘要、自动触发或任何生产数据；不调用真实模型。
- 不新增撤销/恢复忽略 UI 或 API；dismissal 为 append-only 记录。
- 不把 `theme` / `quiet` 写入 dismissal 表，也不改变其既有设置路径。
- 不物理删除原消息或 `details.proposal`；忽略只影响待确认投影与可保存性。
- 不改变记录 forget 传播、核心记忆失效与摘要失效链路；无关记录的 forget 继续正常，已存在的 dismissal 不受影响。

## 6. 证据

新增测试（fixtures only；真实 SQLite + 临时文件 + owner 路由 + worker threads + JSDOM）：

- `tests/companion-proposal-dismissal.test.ts`：25 项，覆盖 v33→v34 保旧、迁移清单/触发器/CHECK、持久与重启、三类建议投影、`pendingProposals`/snapshot/archive/ChangeLedger 排除、幂等、坏输入零写、saved↔dismiss 冲突、并发 worker 双赢家校验、路由状态/鉴权/`no-store`、独立手动记录与 forget。
- `tests/companion-proposal-dismissal-ui.test.ts`：12 项，覆盖 Conversation 隐藏建议/保存/手动保存但保留正文/来源/复制、新文案、失败保留、服务端 flag 刷新、Home 收件箱成功/失败/拒绝/并发保护与原对话联动。
- 既有 `pending-proposals-inbox*`、`home-proposal*`、`desktop-proposal-retired*`、`companion-record-validity*`、迁移/版本断言测试同步更新至 control v34 / 47 SQL。
