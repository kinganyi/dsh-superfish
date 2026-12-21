# 工具载体只读桥（第一切片）

> 状态：仅新增 `src/host/tool-carrier-bridge.ts` 与 `tests/tool-carrier-bridge.test.ts`；未接入 `index.ts`、HTTP 路由、迁移、DSH LLM adapter 或任何生产库。
> 组合现有 `src/host/tool-carrier.ts`（`ToolCarrierCore`）与真实 `SuperfishEngine` 的只读方法。
> Gate0 更新：`/v1/carrier/*` 管理 HTTP 面已从 `DesktopPresenceExporter` 彻底移除（所有方法/凭据一律 404，不读请求体、零副作用）；`CarrierAdminService` 只保留为可信进程内服务，当前没有管理 UI/CLI，本桥接层仍无 HTTP 路由。

## 对外 API（均为可信宿主侧；模型只能看到 `ToolResult`）

```ts
const port = createEngineCarrierReadPort(engine); // 生产适配器：仅 listProjects()/getHealth()
const broker = createCarrierBroker({ port, brokerBotId: "bot-carrier-xxx" });
broker.registerGrant(grant);                       // host-only；授权由主人批准后登记
const result = await broker.invokeForCompanion({    // 主入口：内部签发一次性 token 并消费
  schemaVersion: 1,
  caller,                                          // 宿主从已认证会话/通道填充，不取模型文本
  grantId, grantVersion: 1,
  tool: "project.summary",                         // 或 "system.health"
  scope: ["project:read"],
  arguments: { limit: 5 },                         // 按工具严格白名单
  purpose: "回答主人关于项目进展的问题",
});
const audit = broker.listAudit();                  // 冻结、脱敏的 core 审计
```

- 低层宿主接口：`issueToken(request)`（内部填 `brokerBotId`，返回含一次性 token 的 `ToolCall`，只可留在宿主侧）与 `invokeIssuedCall(call)`（消费已签发调用）。`revokeGrant(grantId, version?)` 透传 core。
- `invokeForCompanion` 恒返回结构化 `ToolResult`：`success` / `denied` / `confirmation_required` / `error`；策略拒绝与非法参数都经 core 追加审计（真实 `brokerBotId`、`onBehalfOf`、`argumentsDigest`；core 对不可快照参数记 `argumentsDigest: null`、`toolKind: null`）。
- 例外：`INVALID_HOST_TOKEN`、`GRANT_ONE_TIME_EXHAUSTED`、时钟/配置错误由签发阶段抛 `ToolCarrierError`（core 无审计 invoke 路径）；`oneTime` 授权耗尽可通过低层“预签两个 token”路径得到带审计的拒绝。

## 工具与输出

| 工具 | scope | 参数（严格白名单） | 成功 `evidence.data` |
| --- | --- | --- | --- |
| `project.summary` | `project:read` | 无、`{ limit?: 1..20 }` 或 `{ projectId?: 真实ID }`（二者互斥，未知键拒绝）；默认 10 | `{ count, totalProjects, projects: [{ projectId, title, status, progress:{state,label,fraction,totalLeaves,doneLeaves,activeLeaves,blockedLeaves}, updatedAt }] }` |
| `system.health` | `system:read` | 无参数或 `{}`；额外键拒绝 | `{ status: "ok"\|"degraded", healthy, edition }` |

- `title` 是真实 `ProjectSummaryView.name` 的对外展示名；`progress` 是真实 `HonestProgress` 的七个公开字段；`totalProjects` 是端口快照总数，`count` 是本次返回数。
- `project.summary` 的 `evidence.sourceRef` 恒为本次返回的第一个真实 `projectId`（`projectId` 过滤时即该真实 ID）；无项目或指定 ID 不存在时夹紧失败为脱敏 `EXECUTION_FAILED`，不编造来源。`system.health` 固定为 `system:health`。
- `evidence.summary` 只由桥用数量/状态/截短的 edition 拼出，不拼入项目标题、标签或任何模型/端口文本；上限 256 字符。
- 上限：`project.summary` 结果 JSON ≤ 8192 字符、`projects` ≤ 20 项；`system.health` ≤ 512 字符。长度裁剪由 core 的字段白名单/字符串裁剪/数组裁剪完成，`evidence.truncated` 如实反映；桥另行显式投影字段并校验端口数据类型。
- `projectId` 只是过滤参数，不是资源级授权边界：本切片的 `project:read` 授予覆盖端口返回的全部项目；细粒度项目授权留待后续 scope 设计。

## 窄端口与生产适配器

```ts
interface CarrierReadPort {
  listProjects(): CarrierReadResult<readonly CarrierProjectRecord[]>;
  getHealth(): CarrierReadResult<CarrierHealthRecord>;
}
```

- 仅两个只读方法（`keyof` 静态断言 + 源码扫描测试；不使用 `createToolsEngineProxy`）。返回值失败仅带稳定 `code`，不转发引擎自由文本 `message`。
- `createEngineCarrierReadPort(engine)` 调用真实 `SuperfishEngine.listProjects()` / `getHealth()`，显式只拷贝公开字段：丢弃 `rootPath`、`roots`、`defaultBotId`、`dataDir`、`databases`、`checkedAt` 等；`ok` 映射为 `healthy` 与 `status: "ok"|"degraded"`。
- 端口由宿主注入；executor 只调用它，不触达别的引擎方法、数据库、文件或网络。端口抛错/返回失败哨兵/畸形记录 → core 返回固定 `EXECUTION_FAILED`，不泄露原文、不重试。
- 可选 `confirmationTools`（仅 `write|approval|publish|control`）只为让写类工具返回结构化 `NEEDS_OWNER_CONFIRMATION`（`channelAvailable:false`，零执行）；不存在写执行器。

## 测试覆盖

`tests/tool-carrier-bridge.test.ts`：fixture 端口覆盖成功/过滤/上限/脱敏/严格参数/未知工具/越 scope/非 owner/错 broker（含请求夹带 `brokerBotId`）/撤销/过期/令牌与 requestId 重放（含并发）/写类工具/端口异常脱敏/审计冻结；真实 `SuperfishEngine` + 临时 SQLite 库覆盖两个工具，并断言调用前后 `getGenerations()`、memory 表行数、overview counts 不变且输出不含临时路径与 `rootPath`。
