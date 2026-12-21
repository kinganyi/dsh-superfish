# 主面板会话提醒：只读展示与安全打开（Phase II P4）

## 范围与边界

本功能只在 **SuperFish 主面板**（Home 页）内展示宿主内存中的 active DSH 会话提醒，并提供一个「打开会话」按钮调用 DSH 既有的 `uiWorkspace.openSession`。它不发送消息、不回答问题、不批准请求、不确认/解决提醒，也不写数据库。

**桌宠跨进程 / Desktop A 未做。** 本改动不触碰桌宠适配仓、DSH 桌面端 `main`/`preload`，不 fork 应用，不新增配对或外发通道；原有桌宠提醒导出仍按 [DESKTOP-PRESENCE.md](./DESKTOP-PRESENCE.md) 独立工作。这里不声称 DSH 桌面端与桌宠已打通，也没有用真实 GUI 或真实会话验证「打开」。

## Host：owner-only 只读路由

- 路由：`GET /superfish/api/companion/session-alerts`，实现于 `src/host/routes/companion-session-alerts-routes.ts`，在 `src/host/panel-routes.ts` 的 `DOMAIN_ROUTES` 注册。
- 鉴权：与主面板 Home 路由相同，复用 `RouteContext.requireOwner()`（`isVerifiedHumanOwner`）。DSH 提供 `peer` 时只接受 `peer.principal.kind === "owner"`；无 `peer` 时只有宿主显式设置 `allowUnauthenticatedLocalOwner === true` 的离线模式才通过。配对 Bearer token、pet/member peer、任意 cookie 都不是所有者凭证，返回 `403 OWNER_REQUIRED`，在读取提醒之前拒绝，不产生任何读取或变更。
- 数据源：`bootRuntime` 原本就无条件创建唯一的 `DshSessionAlerts` 实例（`sessionAlerts`）。现在把**同一个实例**作为 `routeDeps.sessionAlerts` 注入（`PanelRouteDeps` 中只暴露 `SessionAlertsReadSource`，唯一方法是 `activeItems()`）。不会创建第二个 tracker，也不依赖 Companion V2。
- 采集开关不变：现有 `createDshSessionAlertsPlugin` 仍只在 `SUPERFISH_DESKTOP_PRESENCE=1` 时挂载。未启用采集时实例存在但为空，路由返回 `200` + `data: []`，Home 不显示提醒区。路由本身不因该开关隐藏；无注入数据源（旧单测/缺省 deps）同样安全返回空列表。
- 只读：只调用 `activeItems()`，再额外过滤 `status === "active"`。不调用 `resolvePending`、`reconcilePending`、`clear`、`clearSession` 或任何采集方法；不改写提醒对象（返回的是全新冻结 DTO 数组）。已解决条目不会出现在响应里；没有任何 POST/PUT/PATCH/DELETE 行为（其他方法落空，不改变状态）。
- 读失败（`activeItems()` 抛出）→ `503` + 固定文案「会话提醒暂时无法读取，请稍后再试。」，不回传异常文本。
- 响应沿用 `sendJson`：`content-type: application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff`，统一 `{ ok, data, error, meta }` 包装。

### 白名单 DTO

`data` 是数组，每项只包含：

`{ id, kind, hostSessionId, title?, priority, createdAt, updatedAt, revision }`

- `kind` 仅允许 `completed | error | interrupted | waiting_answer | waiting_approval`。
- `hostSessionId` 取 `alert.sessionId`；`createdAt` / `updatedAt` 保持现有毫秒时间戳形状。
- `title` 可选：宿主先经 `redactPresenceText` 隐藏路径与凭据，再用共享 normalizer 扁平化换行与控制字符、压缩空白、去首尾空白、按 Unicode 码点截到 120；清洗后为空则省略。
- **绝不返回** `cwd`、`questions`、`questionCount`、`pendingRef`、`error` 正文、`toolName`、`reason`、`origin`、`turn`、`key`、`status`、`resolvedAt`/`resolvedBy` 或会话历史。
- 排序：`priority` 数值升序（10 最靠前）→ `createdAt` 升序 → `id` 字典序；排序后截取最多 50 条。`activeItems()` 本身已按同一顺序排序，路由仍显式重排，防止替换数据源无序。

白名单重建、标题清洗与排序集中在纯模块 `src/domain/session-alert-view.ts`，路由和浏览器各调用一次 `normalizeSessionAlertViews`，任何上游额外字段都不会透传。

## Client：Home 内的只读提醒区

- `src/client/companion/session-alerts-client.ts`：`fetchSessionAlerts()` 通过既有 `fetchSuperfish` GET `/companion/session-alerts`（`/companion*` 路径不进入共享 SWR 缓存），再经同一白名单 normalizer 归一化。没有写接口。
- `src/client/companion/Home.tsx`：提醒状态与 Home 快照在**同一个既有 refresh** 中并行拉取（`usePolling(..., { intervalMs: 30000, immediate: true })`），不新增定时器；初次挂载也同时拉取。alerts 很快应用；Home 快照不等 alerts，alerts 失败、超时、拒绝或格式异常只把提醒列表置空，不设置 Home 级错误、不阻塞 Home 显示，也不会额外重拉 Home。隐藏页面时沿用原 `usePolling` 行为。
- `src/client/companion/SessionAlertsCenter.tsx`：位于「待你确认的记忆建议」区块之后、「最近对话 / 未完成待办」两栏之前；只在有 active 提醒时渲染，`[]` 时返回 `null` 不占位。标题为 `会话提醒 (N)`（`N` 为当前列表长度，`title` 提供「N 条会话提醒」）。
- 每张卡只显示：五种中文标签之一（等待回答 / 等待审批 / 已完成 / 已中断 / 出错）、标题或「未命名会话」、`优先级 <数值>`、由 `updatedAt` 生成的短时间（`<time dateTime="ISO">`）。全部为 React 纯文本节点，不使用 `innerHTML`/`dangerouslySetInnerHTML`；恶意标题只作为文本显示。
- **打开会话**：真实 `<button type="button">`，`aria-label="打开会话"`，`aria-describedby` 关联本卡标题。仅当 `hostSessionId` 满足 `^[A-Za-z0-9._:-]{1,256}$`（覆盖实际 `session-<uuid>` 以及冒号/下划线/点/短横线）才渲染按钮，不满足（含空、空白、斜杠、尖括号、超长）显示「该提醒没有可打开的会话」且不调用任何东西。点击时再次校验，然后调用 `openSession(hostSessionId)`：它由 `src/client/index.tsx` 的既有包装函数经 `ctx.get("uiWorkspace").openSession(sessionId)` 提供，经 `App.tsx` → `Home` → `SessionAlertsCenter` 原样透传；不拼 URL、不写 DOM、不落 `localStorage`。点击不发起任何 fetch/写/ack。是否回答、批准、发送完全留给 DSH 原会话 UI。
- 失败处理：`openSession` 缺失、抛错或返回 `{ ok: false, message }` 时，在提醒区内显示固定安全提示「未能打开该会话，请在 DSH 的会话列表中重试。」/「当前环境不支持打开会话。」（`role="alert"`）；**不显示 handler 返回或异常里的原始 message**。列出错不会崩溃或移除列表。没有自动打开、键盘模拟或重试按钮。

## 测试与验证

- `tests/companion-session-alerts-routes.test.ts`（14 个）：真实 `DshSessionAlerts` + 假 panel handler；五种 kind + resolved、白名单键、敏感字段/路径/错误/工具名/reason 不出现、标题清洗、非法条目过滤、排序与 50 截断、resolve/reconcile/clear/update 实时反映、只读调用断言、所有者门（无 peer / Bearer / pet / member / cookie）、空源、读失败 503、非 GET 不生效。
- `tests/companion-session-alerts-ui.test.ts`（17 个）：jsdom 挂载真实 Home / SessionAlertsCenter + 假 fetch / 假 `openSession`；N 与标签/标题/时间/优先级、敏感扩展字段不渲染、畸形 DTO、XSS 纯文本、逐按钮调用同一 `hostSessionId` 且零 fetch、失败/抛错/缺失 handler 固定提示、不安全 ID 不渲染按钮不调用、256 字符边界、点击不冒泡触发邻近动作、无提醒隐藏、接口 500/网络失败不拖垮 Home、并行且慢 alerts 不阻塞 Home、30 秒轮询同时刷新两个接口、既有 inbox/工具栏顺序/核心记忆/工具能力入口回归。
- `tests/companion-session-alerts-host-wiring.test.ts`（2 个）：真实 `applyForTest` 隔离启动（不启桌宠/不启 V2）验证路由读取 `handle.sessionAlerts` 同一实例且实时反映、非 owner 403 无读取；默认未挂采集器时仍为 owner-only 空列表且不新增告警钩子。
- 回归：`dsh-session-alerts*.test.ts`、`desktop-presence-session-alerts.test.ts`、`host-session-alerts-wiring.test.ts`、四个 Home UI 套件；`typecheck`、`build`、`verify:artifacts`、`verify:boundary`、`verify:copy`、`verify:privacy`。

## 已知限制与风险

- 只有启用了现有 `SUPERFISH_DESKTOP_PRESENCE=1` 采集开关，提醒才会产生；否则主面板提醒区永远隐藏。未改变该开关语义，也未扩大其适用范围。
- 路由对所有 owner 可见（只读），不按会话权限再过滤——提醒本身来自 DSH 发给所有者主面板旁听的根会话事件，DTO 不含正文；若未来引入多所有者/共享面板，需要重新评估。
- 前端安全 ID 正则是有意保守的白名单；若真实 DSH 会话 ID 出现白名单之外的字符，该提醒仍显示标题但不会提供打开按钮（需按实际 ID 契约评估扩展，仍不得拼 URL/HTML）。
- 「打开会话」只验证到调用注入的 `openSession(hostSessionId)` 并检查其同步返回/异常；真实 DSH 的导航结果（不存在/已归档等）未在真实 GUI 中实机验证。
