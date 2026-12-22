# Companion 工具能力：首条只读能力与宿主 Gateway（Phase II P3）

本文只描述本机、只读、宿主内部的第一个真实能力切片，以及后补的 **owner 明确确认的单次只读执行
通道**。**对话中的工具调用仍未开放**：没有接 LLM 工具循环，没有调用任何模型，没有自动调用，
没有创建真实载体、grant token 或外部系统写入，也没有新增文件工具或外网读取。控制库迁移为
control v33（`0032_v47_companion_capability_invocations.sql` 与
`0033_v48_companion_capability_owner_confirm.sql`）。

control v42 起另有默认未接线的宿主内部单次 owner grant 账本与 `executeWithOwnerGrant()` 入口，
仅宿主可信代码可用、不发 route、不接模型；详见 [`COMPANION-CAPABILITY-GRANTS.md`](./COMPANION-CAPABILITY-GRANTS.md)。

## 1. 首个内置能力

仅当 Companion V2 本地配置为 enabled 时，宿主在构造能力注册表后幂等注册唯一一条清单：

| 字段 | 值 |
| --- | --- |
| `stableKey` | `superfish:builtin.system_status.v1`（沿用注册表的 `sourceId:toolName` 稳定键格式） |
| `displayName` | `SuperFish 运行状态（只读）` |
| `description` | `读取SuperFish本机安全状态摘要，不查询项目/聊天正文、不访问网络` |
| `source` / `sourceRef` | `superfish` / `builtin://system-status` |
| `riskClass` / `effectKind` | `read` / `none_read` |
| `idempotent` / `productionReady` | `true` / `true` |
| `toolProvider` | `host_gateway` |
| `inputSchema` | `{ "type": "object", "properties": {}, "additionalProperties": false }` |

第二次启动以相同内容注册会返回已有清单，不新增注册审计。Companion V2 disabled 时不构造注册表、
不注册清单、不写任何表，也不暴露 Gateway。

内置 reader `readCompanionBuiltinSystemStatus()` 是固定、纯、无 I/O 的函数，仅返回：

```json
{ "service": "superfish", "companion": "online", "readOnly": true }
```

不读取环境变量、文件、数据库、项目、聊天、数量统计或主人身份。

**不会自动启用。** 注册后主人的 `ownerConfig` 仍为空；`resolveCapabilityPolicy` 返回 `deny`。
主人必须在现有的「工具能力」界面中显式保存 `enabled=true`、精确的 `allowedScopes`（例如
`["global:read"]`）和可选的预算/到期时间。`execute()` 自动路径仍要求 `allowAuto=true`；
owner 手动确认的单次只读通道在 `allowAuto=false` 时也可执行（仍需 enabled、未过期、精确 scope、
预算未超）。

## 2. 宿主内部 Gateway

`CompanionCapabilityGateway`（`src/app/companion-capability-gateway.ts`）只由可信宿主代码在
Companion V2 enabled 分支中构造，并通过 `SuperfishRuntimeHandle.companionCapabilityGateway`
暴露给宿主内部。它有两个分离的入口，均不可由模型工具、能力参数或未认证请求直接调用：

- `execute(capabilityId, { scope, now? })`：自动判定路径，保持原样 —— 只执行
  `auto_allowed`，`owner_confirm` 仍只写 `approval_required` 并不执行 handler；请求中带
  `ownerConfirmed` 等未知字段仍直接 `CAPABILITY_INVALID`。
- `executeOwnerConfirmed(capabilityId, { scope, now?, ownerConfirmed: true })`：**owner 明确确认的
  单次只读执行通道**。显式 `ownerConfirmed: true` 证据必需；缺失、`false`、字符串、未知字段
  （`args` / `actor` / `approval` / `allowAuto`…）在写审计前即返回 `CAPABILITY_INVALID`。
  该入口只被 owner 鉴权的宿主 route 调用（见 §3）。

`executeOwnerConfirmed` 的固定顺序：

1. 校验能力 id、选项白名单（只允许 `scope`、`now`、`ownerConfirmed`）与证据
   `ownerConfirmed === true`、UTC 时钟；无效请求不写审计、不执行。
2. 未注册能力返回 `CAPABILITY_NOT_FOUND`，不写审计。已注册能力按精确 scope 与 `now` 调用
   `resolveCapabilityPolicy`。
3. 策略 `deny`（无 owner config、owner 关闭、过期、scope 不匹配/空/通配符）→ 写一条
   `denied` 审计并返回 `CAPABILITY_DENIED`，零 handler 调用；不会回退到自动路径。
4. 仅 manifest 为 `enabled + productionReady + read + idempotent + none_read + host_gateway`
   且派生风险下限为 `auto_allowed_candidate` 才可能继续；否则写 `denied`
   （`UNSUPPORTED_CAPABILITY` 或 `HANDLER_NOT_FOUND`），零 handler。write / egress / execute /
   destructive 与带副作用的 read 归类均无法经此通道执行。
5. owner-confirm 门禁：策略必须仍为 `enabled` 且安全只读三元组（`read` + `idempotent` +
   `none_read` + `auto_allowed_candidate`），`outcome` 为 `auto_allowed` 或 `owner_confirm` 均可
   执行。也就是说 `allowAuto=false` 的 `owner_confirm` 在 owner 明确确认后允许执行；而
   `execute()` 的 `approval_required` 行为不变。`allowAuto=true` 不影响本通道：仍记录
   `OWNER_CONFIRMED` 标记并返回 `executedVia: "owner_confirmed"`。
6. 预算：与 `execute()` 共用同一按 `capabilityId` 串行的队列，并统计同一张审计表中滑动窗口
   `(now - windowSeconds, now]` 内 `outcome='executed'` 的行数（两个通道的成功执行都计数）。
   达到上限只写 `budget_exceeded` 审计并返回 `CAPABILITY_BUDGET_EXCEEDED`，零 handler。失败尝试
   （`error`）与预算拒绝不消耗预算。
7. 执行前先追加 `started` 审计。**若该审计写入失败，handler 一次也不会被调用**，返回
   `CAPABILITY_AUDIT_FAILED`。handler 仅调用一次，不重试。
8. handler 抛出异常：追加 `error`（`HANDLER_ERROR`），返回固定错误
   `CAPABILITY_EXECUTION_FAILED`，绝不复制异常原文；不存在 `executed` 行。
9. 输出校验与自动路径完全相同：普通对象，仅允许 `service`、`companion`、`status`、`readOnly`、
   `version`；`service === "superfish"`、`readOnly === true`，其余可选字段为非空字符串；拒绝
   未知键、控制字符、密钥形状以及规范化 JSON 超过 4096 字节。拒绝时追加 `error`
   （`OUTPUT_INVALID` 或 `OUTPUT_TOO_LARGE`），返回 `CAPABILITY_OUTPUT_REJECTED`，不泄露输出。
10. 成功后追加 `executed`，只记录规范化输出的 SHA-256 `resultDigest` 与 UTF-8 字节数
    `resultBytes`。若终态审计写入失败，则不返回输出并返回 `CAPABILITY_AUDIT_FAILED`；已写入的
    `started` 行保留。成功 DTO 为
    `{ outcome: "executed", output, auditId, durationMs, executedVia }`：
    owner-confirm 通道为 `"owner_confirmed"`；原 `execute()` 自动成功路径附加
    `"auto_allowed"`（仅补充字段，授权/审计/预算规则未变）。两种 DTO 均不含 ownerId、原始入参、
    scope、token 或 handler 错误。

## 3. Owner-gated 单次只读执行 route

```http
POST /superfish/api/companion/tool-capabilities/owner/invoke-readonly
Cookie/主机会话（requireOwner）
Content-Type: application/json

{ "capabilityId": "cp_…", "scope": "global:read", "confirm": true }
```

- 仍位于既有 owner 鉴权前缀下并先走 `requireOwner()`。无 cookie、配对 Bearer、pet peer 均
  `403 OWNER_REQUIRED`，零 handler、零审计。
- body 严格白名单 `{ capabilityId, scope, confirm }`，三者缺一不可。`confirm` 必须是布尔
  `true`；`actor` / `ownerId` / `approvedBy` / `allowAuto` / `ownerConfirmed` / `args` / `now` /
  `note` 等任何未知字段，或非法 capabilityId/scope 形状，一律 `400 CAPABILITY_INVALID`，在
  gateway 调用前拒绝且零写。scope 必须匹配注册表的精确 scope token（无空白、无通配符）。
- 仅在 `service` 与 Gateway 都已挂载时可达；runtime 未启用或 Gateway 不在 host handle 时
  `404 COMPANION_CAPABILITY_DISABLED`。
- route 将已鉴权的 `confirm: true` 映射为 gateway 固定证据 `ownerConfirmed: true`，调用
  `executeOwnerConfirmed`；绝不会因 owner-confirm 被拒而自动降级调用 `execute()`。
- 固定安全状态映射（错误体只含 `code` 与固定 `message`，不返回 `reasonCode`/原始 detail）：
  - `200`：`data = { outcome: "executed", output, auditId, durationMs, executedVia }`
  - `400 CAPABILITY_INVALID`：请求形状/证据非法；`400 CAPABILITY_UNSUPPORTED`：write / egress /
    execute / destructive / 带副作用 read / 非生产就绪 / 缺 handler
  - `403 CAPABILITY_DENIED`：无配置、owner 停用、过期、scope 错误；未认证为 `403 OWNER_REQUIRED`
  - `404 CAPABILITY_NOT_FOUND`：未知能力；`404 COMPANION_CAPABILITY_DISABLED`：gateway 未挂载
  - `429 CAPABILITY_BUDGET_EXCEEDED`：滑动窗口预算用尽
  - `500 CAPABILITY_EXECUTION_FAILED` / `CAPABILITY_OUTPUT_REJECTED` /
    `CAPABILITY_AUDIT_FAILED`：handler 异常、输出被拒、审计写入失败（固定文案，无内部异常）
- 所有成功与错误响应都带 `cache-control: no-store` 与 `x-content-type-options: nosniff`，并沿用
  既有 `{ ok, data, error, meta }` 信封。仍没有通用 `/execute`、自动调用或模型入口。

## 4. 调用审计（迁移 0032 + 0033）

`sf_companion_capability_invocations` 为 append-only；`UPDATE` / `DELETE` 被触发器拒绝。列为
封闭白名单：`seq, id, attempt_id, capability_id, owner_id, config_version, outcome,
reason_code, started_at, ended_at, duration_ms, args_digest, result_digest, result_bytes`。
不存输出正文、原始参数、scope、token、密钥、owner 备注或错误原文。

- `outcome` 白名单：`started | executed | denied | approval_required | error | budget_exceeded`。
- `reason_code` 白名单新增 `OWNER_CONFIRMED`：owner-confirm 成功调用的 `started` 与 `executed`
  两行都写入它，作为通道/触发来源标记；原 `execute()` 自动执行继续写 `AUTO_ALLOWED`，
  `approval_required` 继续写 `OWNER_CONFIRM_REQUIRED`，拒绝/预算/错误码不变。
- 迁移 0033（`0033_v48_companion_capability_owner_confirm.sql`）只替换插入守卫触发器：允许
  `started`/`executed` 使用 `AUTO_ALLOWED` 或 `OWNER_CONFIRMED`，并要求 `executed` 的
  `reason_code` 与其 `started` 行一致（不能把 owner-confirm 尝试改写成自动或反之）；不新增列、
  不改表与索引、不改 UPDATE/DELETE append-only 触发器。
- 一次成功调用有 `started` + `executed` 两行，共用 `attempt_id`；handler 失败为 `started` +
  `error`；纯拒绝/待确认/预算拒绝为单行。
- `args_digest` 每次都是空对象 `{}` 的固定 SHA-256（本 Gateway 不接受能力参数）；`result_digest`
  与 `result_bytes` 仅 `executed` 行非空，字节数 `0..4096`；`countExecutedInWindow()` 只统计
  `executed`（两个通道合计），`listInvocations()` 只返回元数据。

## 5. 界面与未开放范围

「工具能力」中心在存在已注册能力卡片时仍固定显示顶部提示：

> 当前版本尚未开放对话中的工具调用；以下配置用于未来受权 Gateway 的访问策略，不会让她自动调用工具。

卡片仍带「仅宿主只读通道 · 对话未接入」徽标；空态保持原文案；Home 既有入口和按钮顺序不变。

仅当能力同时满足 `riskClass=read + idempotent + effectKind=none_read + riskFloor=auto_allowed_candidate
+ productionReady + manifestEnabled`，且 `ownerConfig.enabled=true`、未过期、至少有一个允许
scope 时，卡片才显示次级按钮 **「测试只读读取」**。write / egress / execute / destructive、
未配置、未启用、过期或未生产就绪的卡片不显示该按钮；高风险能力显示只读说明
「高风险能力不支持面板测试。」。

- 点击「测试只读读取」先展开 inline 二次确认区，不发送任何请求。确认文案：
  「仅由你在宿主 Gateway 执行一次只读读取，不会发送给对话模型，不自动调用；计一次预算。」
  并说明这不是她（对话模型）发起的工具调用、不会自动重试或轮询。
- 确认区回填当前 owner config 第一个 `allowedScopes` 为测试 scope 输入框默认值（可编辑）；
  若改为不在 `allowedScopes` 内的值，前端直接拒绝且不发 POST，不会擅自用 `global` 绕过。
- 点击「取消」不发请求。点击「确认执行一次只读读取」才发送恰好一次
  `POST …/owner/invoke-readonly`，body 精确为 `{ capabilityId, scope, confirm: true }`；发送期间
  busy 且禁用确认/取消，防止重复。
- 成功后显示安全输出摘要（只取当前响应的白名单字段 `service`/`companion`/`status`/`readOnly`/
  `version` 以及合法 `auditId`/`durationMs`/`executedVia`，以 React 文本节点/`<pre>` 渲染，不用
  `innerHTML`，未知字段丢弃），并给出 notice；不刷新/轮询。失败显示固定安全提示并保留确认区与
  已填 scope，不自动重试。

**明确未做**：

- 没有 LLM 工具循环、工具定义注入或模型调用。`DshLlmGenerateOptions` 未修改，未尝试假工具调用；
  对话模型仍不能调用任何能力。
- 没有自动调用/定时器/轮询、桌面存在执行入口或外部 MCP/载体映射；唯一 HTTP 执行入口是上述
  owner 鉴权且需显式 `confirm:true` 的单次只读 route，且 UI 必须先点按钮再在二次确认中确认。
- 没有新增文件工具、外网读取、真实写入或生产数据写入；没有创建真实载体或 grant token。测试只用
  临时 SQLite、假 reader、假 owner/pet peer 与 jsdom 假 fetch；没有真实网络访问。
- 没有为 write / egress / execute / destructive 或带副作用的 read 开放任何执行通道；owner 确认
  不能用于这些能力，也不会把 `approval_required` 自动变成批准。
