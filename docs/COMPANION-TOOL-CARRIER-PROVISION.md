# P3 只读工具载体 — owner 一次性开通入口（宿主内）

日期：2026-12-23 · 基线 `87fe4a7` · 无新迁移（沿用 control v37 的 0021/0022）

## 0. 状态与边界

这是 P3 只读工具载体（tool carrier）**唯一的正式宿主内 owner 入口**：

- 只新增 `src/host/tool-carrier-provision.ts`、`src/host/routes/companion-tool-carrier-routes.ts`
  与对应测试；`panel-routes.ts` 挂一条 domain route，`route-helpers.ts` 的 `PanelRouteDeps`
  加可选 `toolCarrierProvisionService`，`host/index.ts` 在 `bootRuntime` 内构造并注入。
- 不新建数据库表、不跑新迁移；复用现有 `CarrierAdminService`（`provision()` → 官方
  `engine.createBot`；`grant()` → 现有 grant 账本）与同一 control handle。
- 不开任何通用 admin 面：只有 `GET/POST /superfish/api/companion/tool-carrier/provision`。
  不开模型 tool、不调 provider、不出网、无定时器。
- 测试只在 `mkdtemp` 临时 SQLite 上跑（`tests/tool-carrier-provision.test.ts`，26 个 it），
  不打开任何生产库。

## 1. 为什么需要这个入口

`carrier-admin.ts` 的 `CarrierAdminService` 是可信的进程内服务；Gate0 之后 `/v1/carrier/*`
管理 HTTP 面已彻底移除，`CarrierAdminService` 没有路由、没有 UI，也**没有能把它从生产
控制库里真正跑起来的入口**：`provision()` 只有代码能调。另一方面，直接写 `sf_bots`（或
直接调 `engine.createBot`）会绕开 `CarrierAdminService` 的全部防重/纯度/归属校验。

本入口把「预览 → 显式 owner 确认 → 一次性开通」做成正式的宿主内路由：
人（owner）在 Web 面板点确认，才走 `CarrierAdminService.provision()` 创建**唯一**
`kind='tool_carrier'` 的 BOT，并给它一份固定的只读 preset grant。

## 2. HTTP 入口（owner-only）

前缀沿用 `DEFAULT_PANEL_API_PREFIX`（`/superfish/api`）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/superfish/api/companion/tool-carrier/provision` | 只读预览，不写任何东西 |
| `POST` | `/superfish/api/companion/tool-carrier/provision` | body 必须严格是 `{"confirm":true}` |

两条路由都在 `tryHandleCompanionToolCarrierRoutes` 最前面调用 `ctx.requireOwner()`：
owner 身份只来自已认证的宿主 peer（`peer.principal.kind === "owner"`）或显式的
本地 owner 测试缝；非 owner / 匿名一律 `403 OWNER_REQUIRED`，不读 body、不写任何东西。
body 永远不能选择 actor / ownerId / approvedBy。

### 预览（GET）返回的数据（`ToolCarrierProvisionPreview`）

- `state`: `"absent"` | `"provisioned"`；`canProvision`: boolean；`reason`: null 或
  `ALREADY_PROVISIONED` / `CONFIG_INVALID` / `GRAY_GATE_BLOCKED`。
- `carrier`: 现有 carrier 摘要（botId/name/kind/status）或 null。
- `preset`: `{ tools: ["system.health","project.summary"], scopes: ["system:read","project:read"] }`。
- `presetGrantActive`: 当前是否已有覆盖整个 preset 的有效 grant。
- `gray`: `{ enabled, state: disabled|observing|ready|paused, reasons[] }`（见 §6）。
- `configError`: 配置无效时的固定码，否则 null。
- `confirm`: 固定 `{ field: "confirm", value: true }`（下一次 POST 唯一接受的 body 形状）。

## 3. POST 的严格确认

- body 只允许恰好一个字段 `confirm`，且必须是字面量 boolean `true`（`parseToolCarrierProvisionConfirm`）。
- 缺失 / `false` / `"true"` → `400 TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED`；
  多任何字段（actorId、ownerId、approvedBy…）或非对象 → `400 TOOL_CARRIER_PROVISION_INVALID`。
- **这些拒绝在调用 service 之前发生，零写入**：不建 BOT、不建 grant、不写 audit。
- 只有 `{"confirm":true}` 才会进入 `ToolCarrierProvisionService.confirm()`（service 内部
  再验一次，fixture/直调也不能绕开）。

## 4. 确认成功后做什么

固定只读 preset（`TOOL_CARRIER_PROVISION_PRESET`，来自 `P3_REAL_CARRIER_TOOL_SCOPES`，不可由
body 改）：

| tool | scope |
| --- | --- |
| `system.health` | `system:read` |
| `project.summary` | `project:read` |

1. `CarrierAdminService.provision()`：只传 name=`工具载体`、kind=`tool_carrier`、
   scopeKind=`org`、scopeId=`org:default`。走官方 `engine.createBot`（自带 `bot.created`
   事件与 `bot.create` sf_audit）。**新 BOT 无角色（roleKey null）、无人格（personaRef null）、
   无记忆范围（memoryScope null）、无挂载 function、无 prompt/when/expected/avoid 文本、
   非 flagship、状态 active**——`carrierPurityViolations(bot)` 为空。
2. `CarrierAdminService.grant({tools: preset.tools, scopes: preset.scopes, expiresInMs: grantTtlMs})`
   建一条 `/preset` 覆盖的 grant；默认 TTL 24h（`CARRIER_ADMIN_DEFAULT_EXPIRES_IN_MS`），
   可经 §6 配置到 1ms..7d。
3. 返回 `{ created, granted, alreadyProvisioned, carrier, grant, preset, auditId }`。

**幂等，不重复建**：如果已存在唯一的 carrier，`provision()` 返回 `created:false`（不再新建）；
只在缺预设 grant 时补一条（`granted:true`）；已有覆盖 grant 时 `created:false granted:false
alreadyProvisioned:true`，**不写任何东西**（含 audit）。若出现多个 active carrier / 已退役
carrier，`provision()` 抛 `CARRIER_CONFLICT`/`CARRIER_RETIRED`，映射为
`409 TOOL_CARRIER_PROVISION_CONFLICT`，不改任何状态。

## 5. 审计

- 状态改变的 confirm 额外 append 一条 `sf_audit`：`action='tool_carrier.provision'`、
  `decision='allow'`、`target_kind='tool_carrier'`、`target_id=<botId>`、`actor_kind='human'`、
  `actor_id=<peer.principal.id 或 owner>`、`reason='owner_confirm_create'` /
  `'owner_confirm_grant'`、`recordedBy='host:tool-carrier-provision'`，并返回其 `auditId`。
- `engine.createBot` 自己的 `bot.create` sf_audit 和 `bot.created` 事件照旧（不是本模块写）。
- 无变化 / 无效 confirm 不写 audit；audit 里没有 token、无参数原文、无模型文本。
- 注：`sf_tool_carrier_audit` 是 permission 决策账本（没有 provisioning 行），
  `evaluateGrayGate` 只看它；本入口不会往它写任何伪造行。

## 6. 配置化：`tool-carrier-provision.json`（dataDir，可选）

默认不存在 = `gray.enabled:false`（不启用灰度门）和 24h grant TTL：**因为 L3 灰度门要求
至少 72 小时观察窗口 + 50 次成功，在「刚创建、还没有 audit」时永远不可能 ready**，不能
把它当默认前置条件。`gray.enabled:true` 是显式选择，启用后 confirm 前用现有
`evaluateGrayGate()` 读整个 `sf_tool_carrier_audit` 账本：只有 `state === "ready"` 才允许，
否则 `409 TOOL_CARRIER_PROVISION_GRAY_GATE_BLOCKED` 零写入。`gray.observationStartedAt` 在
enabled 时必填（ISO，毫秒时间）。

```json
{
  "gray": { "enabled": false, "observationStartedAt": "2026-12-20T00:00:00.000Z" },
  "grantTtlMs": 86400000
}
```

- 允许的键只有上面的；未知字段、非法 JSON、`grantTtlMs` 不在 1..7d、`enabled:true` 无有效
  `observationStartedAt` → 整个加载 `TOOL_CARRIER_PROVISION_CONFIG_INVALID`，**fail-closed**：
  preview `canProvision:false reason:"CONFIG_INVALID"`，confirm 返回
  `409 TOOL_CARRIER_PROVISION_CONFIG_INVALID`，零写入。
- 读取函数：`loadToolCarrierProvisionConfig(dataDir)` / `parseToolCarrierProvisionConfigText(text)`；
  `bootRuntime` 在构造 `ToolCarrierProvisionService` 时传入。

## 7. 错误码

`TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED` / `TOOL_CARRIER_PROVISION_INVALID`（400）；
`TOOL_CARRIER_PROVISION_CONFIG_INVALID` / `TOOL_CARRIER_PROVISION_GRAY_GATE_BLOCKED` /
`TOOL_CARRIER_PROVISION_CONFLICT`（409）；`TOOL_CARRIER_PROVISION_UNAVAILABLE`（503，服务
未接线）；`TOOL_CARRIER_PROVISION_FAILED`（500）。message 固定短句，不回显 raw 异常。

## 8. 测试

`tests/tool-carrier-provision.test.ts` — 26 个 `it`（TCP01..TCP26），全部临时目录 SQLite：
纯解析（confirm 严格白名单 / config 默认与非法）；preview 零写入 / 重复 preview 不写；
缺 confirm 零写；extra 字段零写；成功只建 1 个 carrier 且 purity 全空；preset grant 精确
（tools/scopes/TTL/version）；重复 confirm 幂等（不建第二个/不写 audit）；已有 carrier 不
重复建但补缺 grant；sf_audit row 内容；冲突；gray 门 blocked/ready；非法 config fail-closed；
owner 路由 200/403/400/503；applyForTest host 接线端到端。

运行：`node <vitest entry> run --root <repo> tests/tool-carrier-provision.test.ts`（26/26 通过）。

## 9. 生产界面（「工具能力」页「工具载体（只读）」区）

`src/client/companion/ToolCarrierProvisionSection.tsx` 挂在 `CapabilityCenter`（运行配置、对话工具循环之后）：

- 进入页面只 GET `/superfish/api/companion/tool-carrier/provision` 一次（无轮询），只读展示
  state / 是否已存在 / canProvision / reason / carrier（botId、name、status）/ preset /
  presetGrantActive / gray（enabled、state、reasons）/ configError。
- 仅当 canProvision=true 时出现「创建只读工具载体」：先本地二次确认（明确会创建 tool_carrier
  BOT + 固定预设只读授权，24 小时），确认后 POST body 严格是 `{"confirm":true}`；取消零请求；
  busyRef 双击最多一次；无自动创建、无自动重试、无轮询。
- 成功显示 carrier botId 与「已创建」（幂等已存在显示「未重复创建」）；失败只显示按错误码的本地
  固定文案，不渲染服务端 raw message 或未知字段。
- 测试：`tests/companion-tool-carrier-provision-ui.test.ts` 16 个 it（TCPUI01–TCPUI16，jsdom + fetch 路由 mock）。
