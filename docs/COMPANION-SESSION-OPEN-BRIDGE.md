# 桌宠打开 DSH 会话：一次性票据与渲染桥（Phase II P4，MIT 半）

## 边界与范围

本文件是 **MIT Host + MIT client** 的契约；fork 端（桌宠 Core / 气泡按钮）尚未实现。它不改
DSH main/preload、不改安装包、不新增数据库表或迁移：票据与待办全部在 Host 进程内存里。
Host 重启即遗忘（安全拒绝，`TICKET_UNKNOWN`）。不调用模型，不读写会话状态。

```
active DshSessionAlert (status=active, safe hostSessionId)
  └─ presence item.openTicket  ──(/v1/snapshot | /v1/events，配对 Bearer 的桌宠通道)──► 桌宠 Core 内存
       桌宠 Core  POST /v1/session-open {ticket,clientId,nonce}
            └─ 成功：202 {ok:true,requestId,status:'pending'} → pending open request
                 GET  /superfish/api/companion/session-open/next?waitMs=..&windowId=..   (owner-only 长轮询)
                 POST /superfish/api/companion/session-open/result {requestId,outcome,windowId}
                      → uiWorkspace.openSession(sessionId)（渲染层，同一 owner 页）
```

`openTicket` **只**在桌宠配对通道的 presence 项里（`/v1/snapshot` 的 `items[]` 与
`/v1/events` 的 `upsert` 帧的 `item`）。**绝不进入** owner 面板 DTO
`GET /superfish/api/companion/session-alerts`、HTML、`localStorage`/`sessionStorage` 或 URL。
`normalizeSessionAlertViews` 的白名单没有 `openTicket` 字段。

## 1. 签发的 DTO 字段

`PresenceExportItem`（`src/host/desktop-presence.ts`）新增**可选**字段：

```ts
readonly openTicket?: string;   // 43 字符 base64url = randomBytes(32)（256 bit）不透明票据
```

- 仅当 `feed.sessionAlerts` 条目 `status === "active"` **且** `sessionId` 通过
  `isSafeHostSessionId`（`/^[A-Za-z0-9._:-]{1,256}$/`）时，`DesktopPresenceExporter.refresh()`
  才会给投影出来的 item 附加 `openTicket`。其他 kind（attention/commitment）永不附带；
  非 active、无安全 hostSessionId 的条目没有该字段。
- `sourceRevision` 的计算不含 `openTicket`（同一提醒/修订的 `sourceRevision` 不变）；
  同一 `(alert.id, alert.revision)` 的 ticket 在到期前保持稳定（`issueForSlot`），
  距过期不足 60 s 且仍 active 时下一次刷新换一张新票据（此时 item JSON 变化 → 发一个 upsert）。
  已兑换（claimed）的票据在到期前继续留在快照里（同 nonce 重试仍可用），不再续签。
- ticket 只存 `sha256(ticket)` 索引：`SessionOpenTicketStore` 的 ticket record 无明文；
  只有短命的 `lease`/presence 投影对象持有可下发的明文，不写日志、不落盘、不写 DB。
- `PresenceProjectionOptions.openTicketFor` 是纯函数 `projectPresenceFeed(feed, now, options)`
  的第三参数；不传时投影与旧版完全一致（无 `openTicket` 键，JSON 相同）。
- 无 `SUPERFISH_DESKTOP_PRESENCE=1` 时不会创建 store、不签发、渲染桥 routes 返回
  `503 SESSION_OPEN_UNAVAILABLE`；旧 `/v1/snapshot` / `/v1/events` 完全照旧。

## 2. `SessionOpenTicketStore`（`src/host/session-open-tickets.ts`，纯内存）

构造带注入时钟 `now` 与 `serverInstanceId`（exporter 的 `serverInstanceId` 快照同值）；
可选 `isAlertCurrent(ticket)` / `isSessionArchived(sessionId)` 在兑换时重查。

### 2.1 状态机

票据（ticket）状态：`issued → claimed → expired`（`claimed` 即“已消费，一次”）。

| 状态 | 进入 | 说明 |
|---|---|---|
| `issued` | `issue()` / `issueForSlot()` | 活跃、未用、未过期 |
| `claimed` | `redeem()` 成功那一步（同步完成） | 已生成唯一 open request；同 nonce 幂等，不同 nonce 拒绝 |
| `expired` | `now >= expiresAt`（`cleanup()` 惰性） | `TICKET_EXPIRED` |

open request 状态：`pending → delivered → opened | failed | expired`。

| 状态 | 进入 |
|---|---|
| `pending` | 兑换成功即写入（只存 `requestId`, `sessionId`, 时间；**不存 ticket**） |
| `delivered` | `waitForRequest` 把一个 pending request 交给唯一一个长轮询等待者（记 `deliveredWindowId` / `deliveredAt`） |
| `opened` | 渲染层 `POST result {outcome:"opened"}` |
| `failed` | `outcome` 为 `missing|unavailable|error`；或 `no_renderer`（pending 30 s 无人领）/ `renderer_timeout`（delivered 10 s 未回报） |
| `expired` | 请求存活 300 s（`expiresAt = createdAt + 300000`） |

时间常量（`SESSION_OPEN_*`）：ticket TTL 300 000 ms（上限，不可调大）；续签阈值 60 000 ms；
request TTL 300 000 ms；`SESSION_OPEN_NO_RENDERER_TIMEOUT_MS` 30 000；
`SESSION_OPEN_RENDERER_TIMEOUT_MS` 10 000；`SESSION_OPEN_MAX_PENDING_REQUESTS` 32；
`SESSION_OPEN_MAX_TICKETS` 512。超 pending 上限的兑换返回 `QUEUE_FULL`（不消耗票据）。

### 2.2 绑定与兑换顺序

票据 record 绑定：`sessionId`, `alertId`, `alertRevision`（alert.revision）, `sourceRevision`
（presence item.sourceRevision）, `clientId`（trim；presence 配对文件里的 `desktop-pet`）,
`serverInstanceId`, `issuedAt`, `expiresAt`。兑换依次检查（全同步、无 await）：

1. `sha256(ticket)` 命中记录 → 否则 `TICKET_UNKNOWN`（404，含 Host 重启后旧票）。
2. `serverInstanceId` 相同（store 内固有）→ 否则 `TICKET_UNKNOWN`。
3. 未过期 → `TICKET_EXPIRED`（410）；到期边界 `now >= expiresAt`。
4. `clientId` 一致 → 否则 `CLIENT_MISMATCH`（403）。
5. 已消费：同 `nonce` → 幂等成功、**同一个 `requestId`**、`status` 为它的当前状态
   （`pending|opened|failed`）；不同 `nonce` → `TICKET_USED`（409）。
6. `isAlertCurrent`：alert 仍 active 且 `revision === alertRevision` → 否则 `STALE_REVISION`（409）。
7. `isSessionArchived` → `SESSION_ARCHIVED`（409，不自动取消归档）。
8. 成功：写 request（`requestId = sor_<16B base64url>`）、ticket → `claimed`、记
   `claimedNonce`/`requestId`/`claimedAt`。**同 tick 完成，无并发双花**（Node 单线程）。

`SessionOpenTicketStore` 不提供会泄漏明文 ticket 的列表：`inspectTicket(ticket)` 仅
`{state,ticketId,expiresAt}`；`getRequest(requestId)` 仅 `{requestId,sessionId,state,createdAt,
expiresAt,deliveredAt?,deliveredWindowId?,outcome?,failure?}`。`clear()` 清空（host dispose）。

## 3. 桌宠兑换端点（`DesktopPresenceExporter`，现有回环 HTTP，同配对 Bearer）

### `POST /v1/session-open`

请求头：`Authorization: Bearer <pairing token>`（现有 `authorized()` 常量时间比较）。
**新增 Host/Origin 栅栏**（只此路径）：`Host` 必须是本监听回环地址与端口
（`127.0.0.1:<port>`、`[::1]:<port>` 或 `localhost:<port>`），若带 `Origin` 必须是
`http(s)://<同 Host>`，`sec-fetch-site: cross-site` 一律拒绝 → `403 FORBIDDEN_ORIGIN`
（在读取请求体、任何状态变更之前）。缺/错 Bearer → `401 UNAUTHORIZED`（`WWW-Authenticate: Bearer`）。

请求体严格校验（≤ 2 KiB=2048 B；只允许这 3 个键，多/少/类型错 → `400 BAD_REQUEST`；
>2 KiB → `413 BODY_TOO_LARGE`）：

```json
{ "ticket": "<43 字符 base64url>", "clientId": "desktop-pet", "nonce": "<8–128 字符 [A-Za-z0-9._:-]>" }
```

- `ticket` 16–128 字符 `[A-Za-z0-9_-]`（正常为 43）；`clientId` 符合 presence `ITEM_ID`
  （`^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$`）；`nonce` 推荐 16 字节随机 base64url。
- 限速：按 `clientId` 固定窗口，默认 10 次/分钟（`sessionOpenRateLimitPerMinute` 可配），
  超限 `429 RATE_LIMITED`（在 `redeem` 前后不触票据状态）。

成功（新兑换）：**`202 Accepted`**

```json
{ "ok": true, "requestId": "sor_…", "status": "pending" }
```

成功（同 nonce 重试）：同 HTTP 202，**同 `requestId`**，`status` 为当前状态
`"pending" | "opened" | "failed"`（不新建 request、不重复投递）。
**响应绝不含 sessionId、ticket、异常原文**。错误体沿用 presence：`{"ok":false,"error":{"code","message"}}`
（message 为固定中文短句，无数据）。

| code | HTTP | 触发 |
|---|---:|---|
| `UNAUTHORIZED` | 401 | 缺/错 Bearer |
| `FORBIDDEN_ORIGIN` | 403 | Host/Origin 栅栏或 cross-site |
| `BAD_REQUEST` / `BODY_TOO_LARGE` | 400 / 413 | 请求体不合约 |
| `CLIENT_MISMATCH` | 403 | clientId 与票据记录不一致 |
| `TICKET_UNKNOWN` | 404 | 不存在（Host 重启、错实例、伪造、未知） |
| `TICKET_EXPIRED` | 410 | 超过 300 s TTL |
| `TICKET_USED` | 409 | 已消费且 nonce 不同 |
| `STALE_REVISION` | 409 | 提醒已改/已解决/不再 active |
| `SESSION_ARCHIVED` | 409 | 会话已归档 |
| `RATE_LIMITED` | 429 | 超限速 |
| `QUEUE_FULL` | 503 | 待处理 request 超过 32 |

不触碰会话状态、不写数据库、不调用模型。`/v1/session-open/*` 其它路径 404 NOT_FOUND，
其它方法 404 NOT_FOUND。旧 `/v1/snapshot`、`/v1/events`、`/v1/chat`、`/v1/receipts` 不加此栅栏、
行为不变（`/v1/carrier/*`→404、`/v1/chat/proposal`→410 仍最前）。

## 4. Owner 渲染桥（`src/host/routes/companion-session-open-routes.ts`，挂在 `/superfish/api`）

两条都 **owner-only + 真实 peer**：`ctx.peer !== undefined && ctx.isOwner`
（`peer.principal.kind === "owner"`）。**不使用** `allowUnauthenticatedLocalOwner` 缝隙：
即使宿主把该离线开关设 true，无 peer 的请求仍有 `403 OWNER_REQUIRED`（零状态）。
未接 ticket store（`SUPERFISH_DESKTOP_PRESENCE != 1`）→ `503 SESSION_OPEN_UNAVAILABLE`。

### `GET /superfish/api/companion/session-open/next?waitMs=<0..25000>&windowId=<8..128 chars>`

- `waitMs` 缺省 20000，纯数字；`>25000` 截到 25000，非数字/负值 → 400 `INVALID_WAIT_MS`。
- `windowId` 可选，`^[A-Za-z0-9._:-]{8,128}$`（client 每页加载生成）；非法 → 400 `INVALID_WINDOW_ID`。
- 200 `{ok:true,data:{request:{requestId,sessionId,expiresAt}},error:null,meta:…}`；
  无待处理（等到 `waitMs` 超时）→ 200 `{ok:true,data:{request:null},…}`。**最长 25 s**。
- 长轮询一次只给一个 request：取到即把该 request 置 `delivered` 并记
  `deliveredWindowId=windowId`；同一 request 不会再给第二个等待者。
- 返回的 `request` 仅 `{requestId,sessionId,expiresAt}`；**无 ticket**。这是 ticket 兑换后
  唯一允许把 sessionId 交给 owner 渲染层的路由（owner-only）。等待者连接关闭时 abort 等待。

### `POST /superfish/api/companion/session-open/result`

body 严格（≤2 KiB）：必须 `{ requestId, outcome, windowId? }`（未知字段 → 400 `INVALID_REQUEST`）：

```json
{ "requestId": "sor_…", "outcome": "opened|missing|unavailable|error", "windowId": "…" }
```

- `outcome` 只允许四值（`INVALID_OUTCOME` 400）。没有其它字段；绝不上传异常原文/stack。
- 200 `{ok:true,data:{requestId,state:"opened"|"failed",duplicate:false}}`（同结果重复回报
  `duplicate:true`）；`state` 与 outcome 对应：`opened`→opened，其他→failed。
- `404 REQUEST_UNKNOWN`（未知 requestId）；`409 REQUEST_NOT_DELIVERED`（还没被 next 取走）；
  `403 WRONG_WINDOW`（`windowId` 与投递窗口不同）；`409 REQUEST_ALREADY_FINAL`（已有终态且不同）。
- 回报必须带（client 总会带）`windowId`；投递记录有 `deliveredWindowId` 时必须一致。
- 拒绝也不回显异常文本。

## 5. MIT client 轮询（`src/client/companion/session-open-bridge.ts`）

**真实调用点**：`src/client/index.tsx` 的 `apply(ctx)` 末尾调用
`startSessionOpenBridge(ctx)`（若 `ctx.effect` 可用则以 `ctx.effect(() => start, "dsh-superfish: session-open bridge")`
挂生命周期；否则直接 start）。它由 DSH client 插件加载，与 `uiWorkspace` 同一 owner 页。
服务都通过 `ctx.get(name)` 懒取：`uiWorkspace`、`sessions`、`workspaces`。

`SessionOpenBridgePoller` 非阻塞长轮询循环（abortable）：

1. `GET /companion/session-open/next?waitMs=20000&windowId=<每页加载生成>`（`fetchSuperfish`，
   `timeoutMs=waitMs+8000`，`signal=AbortController`）。`windowId` 只在模块变量，无 storage。
2. 校验返回的 `request`：`requestId` 字符串、`sessionId` 过 `isSafeHostSessionId`、`expiresAt`
   有限数；不符合当没请求（不操作）。
3. 核对目标：`ctx.get("sessions").list.getSnapshot()` → `{phase, ids, byId}`；
   `ctx.get("workspaces").list.getSnapshot()` → `{phase, archivedSessionIds}`。
   `phase==="ready"` 且 `byId` 无该 id → `missing`；`archivedSessionIds` 包含 → `missing`；
   有该 id 且未归档 → 调用 `uiWorkspace.openSession(sessionId)`（同步、无返回值）。
   列表未就绪/服务缺失 → 仍尝试 `openSession`（`unknown` 不预判 missing）。
4. `openSession` 未抛错 → `opened`；抛错 → `error`；`uiWorkspace`/`openSession` 不存在 → `unavailable`。
5. `POST /companion/session-open/result` `{requestId,outcome,windowId}`（只枚举；无异常原文）。
6. 继续 poll。失败（fetch reject/`!ok`）→ 指数退避 1s → 2s → … → 30s，成功后复位；
   `request:null` 稍等 250 ms 后继续；document hidden 时不发请求（1s 再看）。
   `stop()` abort 整个循环；`start()` 的 promise 有 `.catch` 无 unhandled rejection。
7. 不写 DOM/localStorage/sessionStorage/URL；绝不接触 ticket（它到不了这一步）。

`outcome` 语义：`opened` = `openSession` 同步返回未抛错（不等于人眼确认）；`missing` = 列表无此
会话或已归档；`unavailable` = 无 uiWorkspace；`error` = 抛错/其它。

## 6. Fork 端要实现的契约（待办）

1. 读 `PresenceExportItem.openTicket`（`/v1/snapshot` 或 `/v1/events` upsert）。存在时用 Core
   自己写死的按钮显示「打开会话」；**ticket 只在 Core 内存，绝不下发页面**（页面只见
   文字/按钮标签/气泡 id）。`openTicket` 是可选的新字段，老的 presence 解析器不得因未知字段
   拒绝该帧；校验它是 string 且 `^[A-Za-z0-9_-]{43}$` 才显示按钮。
2. 仅当 `dialog` 应答来自 `host=window` 且 key 校验通过的主连接，才按
   `id\0sourceRevision` 找 inbox 项，取 ticket。
3. 生成 `nonce`（16 字节随机 base64url，8–128 字符），`POST {pairing.baseUrl}/v1/session-open`，
   `Authorization: Bearer <pairing.token>`，`content-type: application/json`，body 必须**恰好**
   `{ticket,clientId,nonce}`，其中 `clientId` 用 pairing.json 的 `clientId`（当前 `desktop-pet`）。
   10 s 超时。**重试必须复用同一个 nonce**（同 nonce 返回同一 requestId/状态）。
4. 响应：`202 {ok:true,requestId,status}`，`status ∈ pending|opened|failed`（同 nonce 重试
   读到当前状态）；`4xx/5xx {ok:false,error:{code,message}}` 按 §3 表显示失败短句；
   连接被拒 `DSH_UNREACHABLE` 不自动拉起 DSH。**响应没有 sessionId，也永远不要向页面要 sessionId。**
5. 不取消/不确认提醒（不 ack、不 resolve）；不向页面分发 ticket；不写网页存储/URL。
6. 没有「主窗口进入工作区」的渲染桥时没有人会领取 → `NO_RENDERER`（30 s 失败），
   不要把它当成功。旧 `openTarget` 纯文本气泡路径保持旧样，不用于打开。

## 7. 安全不变量 / 负例（测试）

- 测试：`tests/companion-session-open-tickets.test.ts`（18）、
  `companion-session-open-routes.test.ts`（11）、`companion-session-open-http.test.ts`（13）、
  `companion-session-open-client.test.ts`（13）、`companion-session-open-host-wiring.test.ts`（2）。
- 负例覆盖：未知/垃圾/256 长 ticket；TTL 到期；错 clientId；错 serverInstance；replay（新
  nonce）；同 nonce 幂等（同 requestId、单 request）；不同 nonce replay；无/错 Bearer 401；
  恶意 Origin / cross-site / 错 Host 403 且零状态；next 无 peer 403（即使 allowLocalOwner
  开启）、无 pending 等待 ≤ waitMs、一次只给一个 request、别人 requestId 404、错窗口 403、
  result 只收枚举且未知字段 400；ticket 不在 owner DTO / 日志；只对 active + 安全
  hostSessionId 签发；issue→redeem→next→openSession→result opened 全链；missing/error 不重复；
  轮询 abort/退避/无 unhandled rejection。
- 关键断言：owner DTO 无 `openTicket`；`GET /v1/snapshot` 的 `openTicket` 只出现在 session
  alert 项；正常兑换的 response 无 ticket/sessionId；日志 JSON 无 ticket 明文。

## 8. 未做 / 风险

- **fork 端未实现**（不在本仓库）：气泡按钮、窗口连接判定、nonce/重试、失败文案留给 fork worker。
- **未实测真实 DSH UI**：client 调用的 `uiWorkspace.openSession` 是按源码签名注入的假实现
  测试；真实 DSH 列表快照/`phase` 形状取自源码但仍建议隔离环境人工验收。
- `windowId` 只是 client 每页生成的相关性标识（非密码学身份）；真正边界是 owner peer + Host
  Origin 栅栏。多窗口并发时只有第一个等到 next 的窗口能拿到 request，其他窗口结果返回 403。
- 没有独立的 status 查询端点：桌宠用**同 nonce 重试**读当前状态即可。
- 所有票据内存态：Host 重启 → `TICKET_UNKNOWN`；request 在 300 s 后 `expired`。
- 未做真实 Electron 点击、生产会话、模型调用。
