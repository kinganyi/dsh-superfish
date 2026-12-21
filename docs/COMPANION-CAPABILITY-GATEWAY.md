# Companion 工具能力：首条只读能力与宿主 Gateway（Phase II P3）

本文只描述本机、只读、宿主内部的第一个真实能力切片。**对话中的工具调用尚未开放**：没有接
LLM 工具循环，没有调用任何模型，没有创建真实载体、grant token 或外部系统写入，也没有新增
HTTP 执行接口。控制库迁移为 control v32（`0032_v47_companion_capability_invocations.sql`）。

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
主人必须在现有的「工具能力」界面中显式保存 `enabled=true`、`allowAuto=true`、精确的
`allowedScopes`（例如 `["global:read"]`）和可选的预算/到期时间。

## 2. 宿主内部 Gateway

`CompanionCapabilityGateway`（`src/app/companion-capability-gateway.ts`）只由可信宿主代码在
Companion V2 enabled 分支中构造，并通过 `SuperfishRuntimeHandle.companionCapabilityGateway`
暴露给宿主内部；**不是 HTTP 路由、桌面存在通道、模型工具或客户端可调用 API**。首个实现不设
`ownerConfirmed` 参数，也不提供进程内的 owner-confirm 执行通道。

`execute(capabilityId, { scope, now? })` 的顺序固定：

1. 严格校验能力 id、选项（只允许 `scope`、`now`）、UTC 时钟。未知字段（例如 `args`、
   `ownerConfirmed`）直接无效，不写审计、不执行。
2. 未注册能力返回 `CAPABILITY_NOT_FOUND`，不写审计。已注册能力按精确 scope 与 `now` 调用
   `resolveCapabilityPolicy`。
3. `deny`：写一条 `denied` 审计（`configVersion` 为当时版本，未配置为 0），零 handler 调用。
4. 仅当 manifest 为 `enabled + productionReady + read + idempotent + none_read + host_gateway`
   且派生风险下限为 `auto_allowed_candidate` 时才可能自动执行；否则写 `denied`
   （`UNSUPPORTED_CAPABILITY` 或 `HANDLER_NOT_FOUND`），零 handler。write / egress / execute /
   destructive 以及带副作用的 read 归类能力均无法经此 Gateway 执行。
5. 策略为 `owner_confirm`（例如 `allowAuto=false`）时只写 `approval_required`
   （`OWNER_CONFIRM_REQUIRED`）并返回 `{ outcome: "approval_required", auditId, durationMs: 0 }`，
   不执行 handler。本切片没有把布尔参数当作主人确认的旁路。
6. 预算：若最新 owner config 配置了 `{ maxCallsPerWindow, windowSeconds }`，按审计表统计该能力
   在滑动窗口 `(now - windowSeconds, now]` 内 `outcome='executed'` 的行数。达到上限时只写一条
   `budget_exceeded` 审计并返回 `CAPABILITY_BUDGET_EXCEEDED`，零 handler。预算拒绝自身不计入
   `executed`，失败尝试（`error`）也不消耗预算。Gateway 按 `capabilityId` 串行排队调用，
   避免并发调用同时看到空余预算而超发。
7. 执行前先追加 `started` 审计。**若该审计写入失败，handler 一次也不会被调用**，返回
   `CAPABILITY_AUDIT_FAILED`。handler 仅调用一次，不重试。
8. handler 抛出异常：追加 `error`（`HANDLER_ERROR`），返回固定错误
   `CAPABILITY_EXECUTION_FAILED`，绝不复制异常原文；不存在 `executed` 行。
9. 输出校验：必须是普通对象，仅允许键 `service`、`companion`、`status`、`readOnly`、`version`；
   `service` 必须为 `"superfish"`，`readOnly` 必须为 `true`，其余可选字段为非空字符串；
   拒绝未知键、函数、循环/非普通对象、控制字符、密钥形状（如 `sk-…`、`Bearer …`、`xoxb-…`）
   以及规范化 JSON 超过 4096 字节的输出。拒绝时追加 `error`（`OUTPUT_INVALID` 或
   `OUTPUT_TOO_LARGE`），返回 `CAPABILITY_OUTPUT_REJECTED`，不泄露任何输出。
10. 成功后追加 `executed`，只记录规范化输出的 SHA-256 `resultDigest` 与 UTF-8 字节数
    `resultBytes`，返回 `{ outcome: "executed", output, auditId, durationMs }`。若终态审计写入
    失败，则不返回输出并返回 `CAPABILITY_AUDIT_FAILED`；已写入的 `started` 行保留，且不会被
    改写成成功。返回 DTO 不含 ownerId、原始入参、token 或 handler 错误。

## 3. 调用审计（迁移 0032）

`sf_companion_capability_invocations` 为 append-only；`UPDATE` / `DELETE` 被触发器拒绝。
列为封闭白名单：`seq, id, attempt_id, capability_id, owner_id, config_version, outcome,
reason_code, started_at, ended_at, duration_ms, args_digest, result_digest, result_bytes`。
不存输出正文、原始参数、scope、token、密钥、owner 备注或错误原文。

- `outcome` 白名单：`started | executed | denied | approval_required | error | budget_exceeded`。
- 一次成功调用有 `started` + `executed` 两行，共用 `attempt_id`；handler 失败为 `started` +
  `error`；纯拒绝/待确认/预算拒绝为单行。`started` 行 `ended_at`/`duration_ms` 为空，终态行必填。
- `args_digest` 每次都是空对象 `{}` 的固定 SHA-256（本 Gateway 不接受能力参数）；`result_digest`
  与 `result_bytes` 仅 `executed` 行非空，字节数 `0..4096`。
- 插入守卫检查 owner 绑定、config 版本归属、outcome/reason 组合、attempt 关联与单终态约束；
  数据库索引 `(capability_id, outcome, started_at)` 支撑预算统计，`(capability_id, started_at DESC,
  seq DESC)` 支撑查询。
- `listInvocations()` 只返回上述元数据；`countExecutedInWindow()` 只统计 `executed`。

## 4. 界面与未开放范围

「工具能力」中心在存在已注册能力卡片时固定显示：

> 当前版本尚未开放对话中的工具调用；以下配置用于未来受权 Gateway 的访问策略，不会让她自动调用工具。

卡片带「仅宿主只读通道 · 对话未接入」徽标；空态保持原文案；页面仍无「运行/执行/调用」按钮。

**明确未做**：

- 没有 LLM 工具循环、工具定义注入或模型调用。`DshLlmGenerateOptions` 当前没有 `tools` 字段，
  本切片未修改它，也没有尝试假工具调用。
- 没有新增 HTTP 执行路由、客户端执行入口、桌面存在执行入口或外部 MCP/载体映射。
- 没有创建真实载体、grant token、项目文件、外部系统记录或生产数据写入；测试只用临时 SQLite
  与假 reader；没有真实网络访问。
- 没有进程内 owner-confirm 执行通道；本切片中的 `approval_required` 不等于批准，未来若开放
  必须另行设计和审计。
