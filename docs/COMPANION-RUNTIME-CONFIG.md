# Companion V2 运行配置（「SuperFish 运行配置」owner UI + 路由）

日期：2026-12-23 · 默认关闭 · 不修改生产 `companion-v2.json` / 数据库 / 模型

`companion-v2.json` 不再只能手改或只改 `toolLoop.enabled`：`CapabilityCenter`（「工具能力」页）顶部新增
**「SuperFish 运行配置」**区，由 `src/client/companion/CompanionRuntimeConfigSection.tsx` 渲染，经 owner-only
路由读写同一份 `dataDir/companion-v2.json`。**默认仍关闭；不自动创建、不自动开启；不接 model/provider。**

## 1. 覆盖字段

| 字段 | 配置项 | 可编辑 | 说明 |
| --- | --- | --- | --- |
| `enabled` | Companion V2 总开关 | 是（默认关闭） | `true` 保存需 `confirm:true`；UI 二次确认后发送 |
| `attempt` | 尝试执行 | 是 | 开启后宿主才构造 attempt store |
| `context.inputWindowTokens` | 输入窗口 token 数 | 是 | ≥ 512 的安全整数 |
| `context.outputReserveTokens` | 输出预留 | 是 | ≥ 1 的安全整数 |
| `context.safetyMarginTokens` | 安全余量 | 是 | ≥ 0 的安全整数 |
| `context.toolSchemaReserveTokens` | 工具定义预留 | 是 | ≥ 0 的安全整数 |
| `context.stream` | 流式输出 | 是 | 仅 `attempt:true` 时可开（否则 `stream_requires_attempt`） |
| `context.windowSource` | 窗口来源说明 | 是 | 1–256 字符、非空、无控制字符；省略用 `owner-config:companion-v2.json` |
| `context.counterId` | 计数器 | **只读固定** | `estimate:utf-16-code-units-v1`（UTF-16 字符估算，非模型精确分词）；传其他值 400 |
| `toolLoop.enabled` | 对话工具循环 | **本区只读展示** | 由既有「对话工具循环（实验）」区（`CompanionToolLoopConfigSection` / `tool-loop-config` 路由）单独配置；保存时原样保留 |
| `autonomy.enabled` | P5-A-0 自主推进影子提案 | 本区不显示 | 默认 false；保存其它配置时原样保留（见 [COMPANION-AUTONOMY.md](./COMPANION-AUTONOMY.md)） |

数值约束由 `COMPANION_V2_CONTEXT_LIMITS` / `COMPANION_RUNTIME_CONFIG_LIMITS` 暴露给 UI 预检与提示，宿主端
仍以 `parseCompanionV2ConfigText` 为唯一权威：四个数值之和必须留下 ≥ 1 个可用 token
（`inputWindowTokens − outputReserveTokens − safetyMarginTokens − toolSchemaReserveTokens > 0`）。

## 2. owner-only 路由（挂在 `tryHandleCompanionToolCapabilitiesRoutes`）

整段先过 `ctx.requireOwner()`（非 owner / 匿名 → 403 `OWNER_REQUIRED`）；响应沿用全局 envelope，
`cache-control: no-store`、`x-content-type-options: nosniff`。请求体上限 4 KiB（超过 413 `BODY_TOO_LARGE`）。

- `GET /superfish/api/companion/tool-capabilities/runtime-config` → 安全快照（只读，不创建/修复/改写）：
  `{ state: "enabled"|"disabled"|"missing"|"invalid", code, editable, reloadRequired, enabled, attempt,
  context:{inputWindowTokens, outputReserveTokens, safetyMarginTokens, toolSchemaReserveTokens, counterId,
  stream, windowSource}, toolLoopEnabled, limits }`。
  `missing`/`invalid` 时数值字段为 `null`；`disabled` 时尽力展示可安全读取的当前值。
- `POST /superfish/api/companion/tool-capabilities/runtime-config`，body **严格白名单**：
  `{ enabled, attempt, context:{ inputWindowTokens, outputReserveTokens, safetyMarginTokens,
  toolSchemaReserveTokens, stream, windowSource?, counterId? }, confirm?: true }`。任何其他键
  （actor/ownerId/approvedBy/toolLoop/…）、缺失字段或错误类型 → 400 `RUNTIME_CONFIG_INVALID`。
  `enabled:true` 而无字面 `confirm:true` → 400 `RUNTIME_CONFIG_CONFIRM_REQUIRED`；`enabled:false` 无需 confirm。
  通过后由 `parseCompanionV2ConfigText` 校验范围/预留之和/stream 依赖/windowSource/counterId；
  任何校验失败 → 400 `RUNTIME_CONFIG_INVALID` 且**不写任何字节**。
  既有文档 `state:"invalid"` → 409 `RUNTIME_CONFIG_UNAVAILABLE`（绝不覆盖“修复”）；写失败 500
  `RUNTIME_CONFIG_WRITE_FAILED`；无服务依赖 404 `COMPANION_CAPABILITY_DISABLED`。成功 200 返回新快照。
- 无 actor/ownerId/approver 等可传字段；`confirm` 只认布尔 `true`。

## 3. 持久化（`src/host/companion-runtime-config.ts`，`CompanionRuntimeConfigService`）

- 启动时在 `bootRuntime` 随 `dataDir` 构造（仅一次只读，无计时器/DB/模型），注入
  `routeDeps.companionRuntimeConfigService`；`SuperfishRuntimeHandle` 语义不变（仍只在启动加载
  `enabled:true` 时构造 V2 对象，**没有热替换**）。
- `snapshot()` 只有读 `companion-v2.json`：`enabled:true` 文档走 `parseCompanionV2ConfigText` 全量校验；
  `enabled:false`/缺省为 `disabled`；JSON/结构/校验失败为 `invalid` + 固定无内容代码；缺文件为 `missing`。
  `editable = state !== "invalid"`（缺文件与 disabled 可保存；invalid 不可写）。
- `save(input)`：读当前状态 → invalid 即 409 → 先做 **shadow 校验**（把同一候选上下文当作 `enabled:true`
  交严格解析器）：所以保存 `enabled:false` 的配置也必须上下文 schema 合法 → 再以规范化后的字段拼
  **完整候选文档**（`enabled`, `context`(含固定 `counterId`), `attempt`, `toolLoop:{enabled}`, `autonomy:{enabled}`）→ 对候选文档
  再跑一次严格解析并核对各字段 → **同值不写（no-op，字节不变）** → 同目录临时文件 + `renameSync` 原子替换
  （0600，失败清理临时文件）→ 重新读盘核对 → 返回新快照。
- `toolLoop.enabled` 从当前文档可读布尔值原样保留（缺省 `false`）；**disabled 旧文档里的未知键/旧 junk
  在显式保存时被规范化为受管 schema（丢弃）**，响应与快照不回显它们。
- `reloadRequired`：把「宿主启动时读到的有效配置」与「当前盘上有效配置」做签名比较（`disabled`/`missing`/
  `invalid` 均加载旧路径，共用 disabled 签名；签名含 enabled/attempt/四数值/stream/windowSource/toolLoop）。
  启动后任何落盘改动（含启用/停用/数值/toolLoop）在重载前都报 `true`；重启/重载宿主后 `false`。
- 文件字节上限仍为 `COMPANION_V2_CONFIG_MAX_BYTES`（64 KiB）。

## 4. UI（顶部「SuperFish 运行配置」区）

- 状态 pill：`已启用` / `已关闭` / `未找到配置文件（默认关闭）` / `配置无效`；标题与「仅主人可配置」。
- 可编辑时显示：`enabled`、`attempt`、`stream` 开关；四个数值输入；`windowSource` 输入（`maxLength=256`）；
  每个字段带范围提示与说明；只读展示 `counterId`（固定计数器）与 `toolLoop.enabled`（注明在「对话工具
  循环（实验）」区单独配置）。
- **保存必须二次确认**：点「保存配置」先在本地用与宿主同规则的 `parseRuntimeConfigForm` 预检（非整数/
  低于下限/预留之和不足 1 token/stream 无 attempt/空 windowSource 都直接固定文案报错、不发请求），通过后
  展示确认区（摘要逐字段显示待保存值；从「未启用」改为 `enabled=true` 时使用启用专属确认文案，否则普通确认文案）；
  点「确认保存运行配置」才发出**唯一一次** `POST`（body 完整字段 + `confirm:true`）；「取消」零请求；
  确认后再改任一字段会关闭确认区，避免提交陈旧值；`busyRef` 单飞，双击最多一次 POST。无轮询/自动重试。
- 成功：显示「已保存」notice；`reloadRequired:true` 时显示「已保存的改动需要重启或重新加载 SuperFish 宿主
  后生效。」；`onSaved` 让同页的「对话工具循环（实验）」区重新 GET（刚创建/启用文档后它变为可切换）。
- 失败：按错误码显示本地固定安全文案（绝不渲染服务端原始 message / 额外字段）；保持原状态与用户输入。
- `state:"missing"`：提示未找到且「不保存不会创建或改动任何文件」；`state:"disabled"`：提示根 enabled 不是 true；
  `state:"invalid"`：不显示表单/保存按钮，只显示固定原因 + content-free code，仅「重新读取运行配置」。
- `state.enabled` 由 `state === "enabled"` 决定（invalid 根 enabled:true 不会显示为已启用）。

## 5. 测试

- `tests/companion-runtime-config-routes.test.ts` **24** 个 `it`（RTC01–RTC24）：GET missing/enabled/disabled/
  invalid（含无内容泄露）、owner gate、headers、无服务依赖；POST confirm/严格白名单/类型/JSON 畸形/
  数值范围/预留之和（含 enabled:false shadow）/stream 依赖/windowSource/counterId/不覆盖 invalid/
  创建 disabled 或 enabled/编辑保留 toolLoop/停用/no-op/重载后 reloadRequired 清除/413 超限/丢弃未知键。
- `tests/companion-runtime-config-ui.test.ts` **18** 个 `it`（RUI01–RUI18）：字段预填与只读事实、missing/
  disabled/invalid 展示、reload 提示、二次确认（普通/启用文案）、POST 完整 body、取消零请求、失败安全文案、
  双击单飞、客户端校验、GET 失败重试、改字段清确认、转义、CapabilityCenter 挂载顺序与 toolLoop 回归/刷新、
  `parseRuntimeConfigForm` 单测。
- `tests/companion-runtime-config-host-wiring.test.ts` **2** 个 `it`（RH01–RH02）：默认启动路由可用且零文件；
  POST 写入真实 dataDir 文件、运行中句柄不热替换、新启动句柄加载成功且 reloadRequired 清除。
- 既有 3 个 UI 测试的 fetch fake 仅补 `runtime-config` 的默认 200 分支；不改变原断言（除按钮名不撞
  `运行` 正则）。
- 门禁：`typecheck` PASS；`build` + `build-artifact-check` PASS；`boundary-check` / `copy-lint` /
  `privacy-check` / `host-upgrade-check` PASS；相关 13 文件 **224** tests PASS（含 `companion-v2-config` /
  `companion-v2-wiring` / tool-loop 全套 / tool-capabilities owner 路由 & host wiring）；全量
  `verify-vitest` **121 files / 1941 tests PASS**（首轮 1 个无关的 `companion-forget-ui` 用例偶发超时，
  单跑 6/6 PASS、全量重跑 1941/1941 PASS）。生产 `companion-v2.json` 未改动。
