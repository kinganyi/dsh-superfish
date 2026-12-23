# Companion 能力 owner 审批：grant request 账本与 owner 路由（Phase II P3）

日期：2026-12-23 · control schema v58 · migration `0043_v58_companion_capability_grant_requests.sql`

## 0. 范围

本文件记录 owner-approval 流程的宿主侧实现：`sf_companion_capability_grant_requests`
（request 账本）+ `CompanionCapabilityGrantRequestService` + 5 条 owner-authenticated 路由。

**request 不是权限。** 唯一授权动作是 owner 的 `allow`：它在同一个 `BEGIN IMMEDIATE`
事务里把 `pending` → `allowed`，并调用 `CompanionCapabilityGrantStore.issue()` 恰好一次。
明文 grantId 只在 service 的内存 vault；唯一核销是 `CompanionCapabilityGateway.executeWithOwnerGrant()`
内部的 `grantStore.redeem()`。没有 HTTP submit、没有 auto-grant、没有长期同意、没有 grant revoke。

不改 `sf_companion_capability_grants`（0042）、`CompanionCapabilityGateway` 的既有入口和行为。

## 1. 新表 `sf_companion_capability_grant_requests`（control v57 → v58）

17 列：`seq`（INTEGER PRIMARY KEY AUTOINCREMENT）、`id`（`crq_` + 32 random bytes
base64url，256-bit，UNIQUE）、`owner_id`、`capability_id`、`scope`、`call_id`、`agent_id`、
`session_id`（五项绑定全必填）、`requested_at`、`expires_at`、`state`、`decided_at`、
`grant_ref`、`grant_expires_at`、`consumed_at`、`last_audit_id`、`close_reason`。

无正文列：没有 prompt/text/messages/args/output/result/note/reason/actor/approved_by，也没有
token/token_hash。`grant_ref` 是 `sf_companion_capability_grants.id`（`cg_...` 公开账本 id），
不是 grant token；`last_audit_id` 是 `ci_...` 公开 invocation id。

- `state ∈ pending|allowed|denied|cancelled|expired|consumed`
- `close_reason ∈ OWNER_DENIED|OWNER_CANCELLED|REQUEST_EXPIRED|GRANT_EXPIRED_UNUSED|OWNER_GRANT_CONSUMED`
- `expires_at`：`requested_at < expires_at <= requested_at + 120s`；TTL 默认 60s，最大 120s。
- 索引：`uq_..._call(owner_id, session_id, call_id)` UNIQUE（一次 tool call 永久一条请求）、
  `uq_..._grant_ref(grant_ref) WHERE grant_ref IS NOT NULL`、`idx_..._owner_state_expiry
  (owner_id, state, expires_at ASC, seq ASC)`、`idx_..._expiry(expires_at)`。
- 触发器：`insert_guard` 只许初始 `pending` 且决定列全 NULL；`update_guard` 只许六条合法边：
  `pending→allowed|denied|cancelled|expired`、`allowed→consumed|expired`；任何其它 UPDATE
  ABORT；身份/绑定字段不可改。`no_delete` 拒绝一切 DELETE。
- 终态（denied/cancelled/expired/consumed）不可再改；`allowed` 之后没有撤销 API，只能等
  ≤30s 的 grant 自然过期 → `GRANT_EXPIRED_UNUSED`。

## 2. CompanionCapabilityGrantRequestService

`src/app/companion-capability-grant-request-service.ts`。构造依赖：
`{ requestStore, grantStore, registryStore, gateway, now? }`；只有 host 代码构造它，绝不把
它或它的参数交给模型工具。

Requester 面（host-trusted adapter / 测试）：`submit({capabilityId, scope, callId, agentId,
sessionId, ttlMs?})`、`cancel(requestId, binding)`、`get(requestId)`。

Owner 面（owner route 闭包）：`listPending({state?, limit?, offset?})`、
`decideAsOwner(requestId, "allow"|"deny")`、`cancelAsOwner(requestId)`、`expireDue(now?)`。

宿主工具面（唯一兑换入口）：`redeemForToolCall(requestId, binding)` →
`gateway.executeWithOwnerGrant(...)` → consumed。

`submit`：严格字段白名单（未知键 → `GRANT_REQUEST_INVALID` 零写）→ registry get →
`resolveCapabilityPolicy`（deny → `GRANT_REQUEST_POLICY_DENIED`；auto_allowed →
`GRANT_REQUEST_NOT_REQUIRED`；只有 owner_confirm 可入）→ 同 7 项 safe read-only manifest
门槛（否则 `GRANT_REQUEST_UNSUPPORTED`）→ 同 `(owner,session,call)` 同值幂等同 View /
不同值 `GRANT_REQUEST_CONFLICT` → 限额（owner pending ≥20 或 session pending ≥1 →
`GRANT_REQUEST_LIMIT_EXCEEDED`）→ 写一行 pending。**不 issue、不 handler、不写 invocation。
**

`decideAsOwner(allow)`：一个 `inImmediateTx` 内读行；`state !== pending` →
`GRANT_REQUEST_NOT_PENDING`；`now >= expiresAt` → 落 expired，`GRANT_REQUEST_EXPIRED`，0
grant；复核 policy/manifest 非 owner_confirm → `GRANT_REQUEST_POLICY_CHANGED` 并落 expired；
`grantStore.issue({capabilityId, scope, callId, agentId, sessionId, ttlMs: min(30000, 剩余),
now})`（五项逐字取 row）→ `UPDATE ... state='allowed', decided_at, grant_ref,
grant_expires_at WHERE state='pending'`，changes===1 → commit 后把 issue 返回的明文
grantId 写入内存 vault（`Map<requestId,{grantId,expiresAtMs}>`）。返回的 `RequestView`
永不带 grantId。`deny` → denied + `OWNER_DENIED`；`cancelAsOwner` → cancelled +
`OWNER_CANCELLED`。同一 request 并发 allow 只有 1 个 CAS 赢家 → 恰一张 grant。

`redeemForToolCall`：读 row → 只认 allowed；`now >= grant_expires_at` → 落 expired →
`GRANT_REQUEST_EXPIRED`；binding 五项逐字等于 row，否则 `GRANT_REQUEST_BINDING_MISMATCH`
（不取 token、不调 gateway）；内存 vault 无 token → `GRANT_REQUEST_TOKEN_UNAVAILABLE`
（重启不补发）；取 vault grantId → `gateway.executeWithOwnerGrant(row.capabilityId,
{scope: row.scope, grantId, callId: row.callId, agentId: row.agentId, sessionId: row.sessionId,
now})`；之后 `grantStore.peek(row.grant_ref).outcome === 'consumed'` → 写 consumed、`consumed_at
= grant.consumedAt`、`last_audit_id = result.auditId` → 删 vault。gateway 前置拒（policy /
budget）不消费、request 留 allowed、vault 留 token（TTL 内可重试）；handler 失败也 consumed。

`expireDue`：`pending.expires_at <= now` → expired（`REQUEST_EXPIRED`）；`allowed.grant_expires_at
<= now` → expired（`GRANT_EXPIRED_UNUSED`）。读时判定为权威，无 timer，sweep 幂等。
`reconcile(now?)` 提供 §4 的只读对账计数（健康时全 0）。

错误码（固定短句）：`GRANT_REQUEST_INVALID`、`GRANT_REQUEST_NOT_FOUND`、
`GRANT_REQUEST_NOT_PENDING`、`GRANT_REQUEST_EXPIRED`、`GRANT_REQUEST_POLICY_DENIED`、
`GRANT_REQUEST_NOT_REQUIRED`、`GRANT_REQUEST_UNSUPPORTED`、`GRANT_REQUEST_DUPLICATE`、
`GRANT_REQUEST_CONFLICT`、`GRANT_REQUEST_LIMIT_EXCEEDED`、`GRANT_REQUEST_BINDING_MISMATCH`、
`GRANT_REQUEST_TOKEN_UNAVAILABLE`、`GRANT_REQUEST_STORAGE_FAILED`、
`GRANT_REQUEST_GRANT_FAILED`、`GRANT_REQUEST_POLICY_CHANGED`。

## 3. Owner 路由（沿用 `tryHandleCompanionToolCapabilitiesRoutes` 的 `requireOwner()`）

`ROUTE_PREFIX = /companion/tool-capabilities`（对外 `/superfish/api/...`）：

| 方法 | 路径 | 成功 data |
|---|---|---|
| GET | `/owner/requests?state=&limit=&offset=` | `{pendingCount, items:[RequestView]}`（默认 pending；先 sweep；expiresAt ASC, seq ASC） |
| GET | `/owner/requests/:requestId` | `RequestView` |
| POST | `/owner/requests/:requestId/allow` | `RequestView`（state=allowed） |
| POST | `/owner/requests/:requestId/deny` | `RequestView`（state=denied） |
| POST | `/owner/requests/:requestId/cancel` | `RequestView`（state=cancelled） |

- 全部先过 `requireOwner()`：无 cookie / 配对 Bearer / pet → 403 `OWNER_REQUIRED` 零读写。
- POST body 严格 `{confirm:true}`（boolean）；`actor`/`ownerId`/`approvedBy`/`allowAuto`/
  `args`/`note`/`now` 等未知键 → 400 `GRANT_REQUEST_INVALID`（service 前拒绝）。requestId
  必须 `^crq_[A-Za-z0-9_-]{1,124}$`，畸形 400；未知/别人的同 404 `GRANT_REQUEST_NOT_FOUND`。
- 状态码：409 `GRANT_REQUEST_NOT_PENDING`、410 `GRANT_REQUEST_EXPIRED`、403 `OWNER_REQUIRED`、
  500 `GRANT_REQUEST_STORAGE_FAILED`；响应沿用 `sendJson` 的 no-store / nosniff / envelope。
- **没有 submit 路由**（`POST .../owner/requests` 404），没有 grant 路由，没有 ownerId query。
- `RequestView` 唯一对外形状（12 键，无 ownerId/grantRef/token）：
  `{requestId, capabilityId, scope, callId, agentId, sessionId, requestedAt, expiresAt,
  state, decidedAt, grantExpiresAt, consumedAt}`。

## 4. 对账（三层账）

`request.grant_ref → grant.id`；`request.last_audit_id → invocation.id`。健康时：
state in (allowed,consumed) ⇔ grant_ref 非空且 grant 存在；grant 的五个绑定字段、issued_at ==
decided_at、expires_at == grant_expires_at <= expires_at；consumed ⇔ grant.outcome=consumed
且 consumed_at 相等；consumed 的 last_audit_id 指向 reason_code='OWNER_GRANT' 的 executed/error
invocation 且有同 attempt 的 started；无幽灵 grant；无 overdue pending/allowed；request 全表
无 `grt_`、无 64-hex token_hash。

## 5. 接线与边界

enabled 的 Companion V2 块里构造 `CompanionCapabilityGrantStore` 并通过 `grantsStore` 传给
`CompanionCapabilityGateway`，再构造 `CompanionCapabilityGrantRequestStore` 与
`CompanionCapabilityGrantRequestService`。`PanelRouteDeps.companionCapabilityGrantRequestService`
只在 enabled V2 时出现；disabled 不构造、不写、无 timer。

不做：接真实 provider / LLM / AgentLoop；注册新能力或真实工具；网络/外发；生产 DB；
改 0042 的 trigger/CHECK；把 requestId 当凭证；给 requestId 做授权；改 `executeOwnerConfirmed`
或给它加 fallback。

## 6. Owner UI：工具能力页「待你确认的一次性工具授权（N）」

`src/client/companion/CapabilityGrantRequests.tsx` 的 `CapabilityGrantRequestsSection` 挂在
`CapabilityCenter.tsx`「工具能力」页顶部。打开页面时只发一次
`GET /companion/tool-capabilities/owner/requests?state=pending&limit=50`（仍是 owner-only
`requireOwner()`）：返回 `{pendingCount, items}`，`pendingCount>0` 才显示区块，标题
「待你确认的一次性工具授权（N）」（N 为当前可见待确认条数）；空列表整节隐藏。

每项显示 capability 显示名（取自当前 snapshot，找不到回退 capabilityId）/ capabilityId /
exact scope / callId / agentId / sessionId / `expiresAt` 的本地倒计时（`剩余 N 秒`）。倒计时
只由已加载 view 的 `expiresAt` 与本地时钟计算，不生成新时间；到 0 该行（空则整节）自动隐藏，
不发任何请求——服务端 TTL 与 `expireDue` 仍是唯一权威。视图只认 `RequestView` 的 12 键
白名单（`pickToolCapabilityGrantRequest` 逐字段拷贝，未知字段如 token/grantId 被丢弃）；
不显示 secret/token。

三个按钮：「允许一次」先展开 inline 本地确认（`CAPABILITY_GRANT_ALLOW_CONFIRM_TEXT`，
「仅这一次、不自动调用」）；点「取消确认」零 POST，点「确认允许一次」才 POST
`.../owner/requests/:requestId/allow`，body 恰好 `{confirm:true}`，200 allowed 后该行移出
待确认列表并提示「一次性授权 grant 已发放」（`CAPABILITY_GRANT_ALLOWED_NOTICE`）。
「拒绝」「取消」直接 POST `.../deny` / `.../cancel`，body 同 `{confirm:true}`。无自动批准、
无 auto-grant、无自动轮询、无自动重试（倒计时仅是本地 `setInterval` 刷新 now）。
加载/操作失败只显示固定文案（`capabilityGrantRequestErrorText`）的 inline `role=alert`，
不弹 modal，不回显 raw server text。

测试：`tests/companion-capability-grant-request-ui.test.ts`（13 条 jsdom：假 fetch 挂真实
CapabilityCenter / fetchSuperfish）；`tests/companion-tool-capabilities-ui.test.ts` 既有 16 条
回归照跑（该 fake fetch 补了默认空 `owner/requests` 响应）。
