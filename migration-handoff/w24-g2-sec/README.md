# G2 冷启动与主页交接

2026-12-27，工作树 `I:/app/sf3-worktrees/w24-g2-fix`，分支 `feat/3.0-w24-g2-fix`，基线 `61feb1a3`。追踪 `tree-5b7e58b406032108/w4-review-debt-zero@g2-sec-onboard-fix`。PM 紧急收尾，余项由 DeepSeek 接手。未改正式宿主，未运行构建或触碰正式数据。

## 已提交

- `7cf349c` R1、Y1。项目按不可变 ID 在同一事务内核查资料、版本和删除依赖。保留后加的普通资料及其项目，凭据仅解绑并返回提示。确认回执说明目标、成员仍待本人处理。临时库先复现 2 项失败，修复后含既有选择性撤回测试 3 项通过。
- `8982198` R2、Y2–Y4、O9。独立 worker 先脱敏，主进程应用统一规则复核展示字段，异常 ID 不认领。真实扫描单遍增量上报，限频持久化，区分示例、空目录和部分失败。`package.json` 的 `files` 加 `lib/host/assets/onboarding-scanner.mjs`。历史扫描快照可在受控维护窗口备份后对已有运行时执行 `sample3.scans.scrubStoredSnapshots()` 并核对 `{ cleaned, failed }`，跳过运行中记录。旧草案读取时净化，原有草案行未做批量改写。新增扫描测试 2 项通过，二次脱敏幂等已复测。worker 保持自包含，规则独立维护，未验证 npm 实包，集成时在解包目录外测试空目录及压缩会话。
- `946e3cd` O1 服务与路由已加授权检查。真实预览、启动、请求重放和确认核对宿主句柄和根路径，缺授权拒绝。撤回无需原目录在线。未接原生选择器，未跑 O1 回归。需覆盖缺失、撤销、重新绑定、相同请求重放、真实与示例隔离。
- 最新代码 `946e3cd` 上 `node scripts/typecheck.mjs` 退出 0，TypeScript 6.0.3，0 错误。Node 26.14.0，Vitest 4.1.11。完整指定测试集与 copy-lint 未跑。

## PM 集成位置

查找 `src/host/index.ts` 约 3433 行，紧接 `createWave2ExecutionPorts` 调用，原段如下。

```ts
const wave2Sample3Ports = () => createWave2Sample3Ports({
  engine,
  controlDb: storage.controlDb,
  llm: dynamicLlm,
  agentDefaultModel: dynamicDefaultModel,
});
const routeDeps = {
```

O1 可立即在文件顶部引入 `import { createDirectoryGrants } from "../app/onboarding/ingest-directory.ts";`，在上述工厂外创建一次 `const directoryGrants = createDirectoryGrants();`，工厂参数对象增加 `directoryHandles: directoryGrants.handles,`。宿主仅在本人完成可信原生目录选择后调用 `directoryGrants.grant(selectedAbsolutePath)`，把返回值作为 `directoryName`，真实请求省略 `source` 或传 `local`。取消授权用 `directoryGrants.revoke(directoryName)`，宿主停止时 `directoryGrants.clear()`。禁止接收 HTTP 路径签发授权。重启后需受信宿主重新验证原有授权或重新选择后新建运行。

### O2、O4、O6、O8 所需正式库注入

以下是**接手后的目标签名和接线**。当前两个工厂均未实现 memoryDb 参数，需先由接手者实现下列签名及下文恢复逻辑，再由 PM 粘贴，提前粘贴会类型报错。使用宿主已持有的 `storage.memoryDb`，保留写入代际追踪，不读取引擎私有属性，不另开数据库。

```ts
// src/app/ingest-batch/formal-ports.ts
export function createFormalIngestPorts(db: SqlDatabase, engine: Engine,
  scopeId = "bot:superfish", memoryDb?: SqlDatabase): IngestBatchPorts {
// src/app/one-self/growth.ts
export function createEvolutionPort(engine: Engine,
  scopeId = "bot:superfish", memoryDb?: SqlDatabase): EvolutionPort {
```

在 `src/host/index.ts` 顶部补齐下列导入，已有的合并。将锚点从 `const wave2Sample3Ports` 到 `});` 替换为下段，保留 `const routeDeps` 及其后代码。若已接 O1，保留一份 `directoryGrants`。

```ts
import { createDirectoryGrants } from "../app/onboarding/ingest-directory.ts";
import { createFormalIngestPorts } from "../app/ingest-batch/formal-ports.ts";
import { createEvolutionPort } from "../app/one-self/growth.ts";
```

```ts
const directoryGrants = createDirectoryGrants();
const wave2Sample3Ports = () => ({
  ...createWave2Sample3Ports({
    engine,
    controlDb: storage.controlDb,
    llm: dynamicLlm,
    agentDefaultModel: dynamicDefaultModel,
    directoryHandles: directoryGrants.handles,
  }),
  ingestPorts: createFormalIngestPorts(storage.controlDb, engine, undefined, storage.memoryDb),
  evolutionPort: createEvolutionPort(engine, undefined, storage.memoryDb),
});
```

## 尚未修复，按审查编号接手

| 项 | 当前缺口及建议落点 |
| --- | --- |
| O2 | 正式写入和控制库回执存在中断窗口。在 `ingest-batch-service.ts`、`ingest-batch-ledger.ts` 逐件先记稳定来源意图，再写入并立即记正式 ID。可复用 `commit_receipts_json`，意图避免占用已有 `batchToken` 回执键。`formal-ports.ts` 按来源、范围、写者、版本和内容核实，不能仅按标题认领。`directory-commit.ts` 两处释放过期提交前先补账，确认和撤回均覆盖。 |
| O3 | 目前只核本次 token 或已有批号。每次完成前遍历运行中全部生效文档，用 `sf_vault_doc_meta.analyzed_batch_id` 的现有内容标志验证或单独补索引，保护人工修改。 |
| O4 | `claimRevoke` 缺失失效回收。持久化认领人、期限及阶段，核实无活跃请求后查 `vault_trash` 或 `mem_admissions` 的来源和终态，已成功只补结算。 |
| O5 | `revoke_note` 中的人工保留及内容变更应成为终态，重复撤回重放首份结果，已保留条目不能重新下发。 |
| O6 | 当前仍调 `rejectEvolutionProposal`，会产生负向反馈。实现批次归属、scope、来源、原文、写者、无编辑、未发布和 proposed 条件校验，短事务改 `withdrawn` 并审计。缺 memoryDb 时拒绝。禁止写拒绝信号，明确同内容再导入冲突。同步更新 W1D 旧 rejected 预期。 |
| O7 | 宿主入口在 PM 写面。引入 `createGrowthSourcePorts` 后在上述返回对象增加 `growthSources: { ...createGrowthSourcePorts(engine, selection, storage.controlDb), evidenceProvider },`。需先实现受权 `selection.corpus()` 返回 `{volumeId,segmentId}[]`、`knowledge()` 返回文档 ID 数组、`projects()` 返回项目 ID 数组及访问审计。`evidenceProvider(mode)` 仅返回已验证本人主消息 `{messageId,quote,habit}`。在约 3088 行查 `createCompanionTastePlanner`，为周期入口注入同一复盘服务和原话引用，缺授权不得自动遍历。 |
| O8 | `growth.ts` 在控制库先记提案意图，`createEvolutionPort` 按 `mem_admissions.source_refs_json` 的 intentKey、消息、来源、原话、范围、写者及正文核验，复用同一正式 ID 补主页投影。不同原话不能仅按正文归并。 |
| O10 | `sample-v3-dispatch.ts` 约 388 行及 `waveb-kernel-dispatch.ts` 约 90 行的直连入口缺正式端口。优先在 `ingest-batch-routes.ts` 的提交和撤回分支、调用 service 之前明确拒绝未配置的正式写入，确保无占用。启用时必须验证宿主身份和候选来源，共享 O2 恢复服务。禁改区域由 PM 处理。 |
| Y5–Y8 | `growth.ts` 结构化校验 sourceRef 及正式来源全部字段，先筛有效偏好再取 40 条。`turns.ts` 暂存跨块敏感尾段，保护旧游标。`service.ts` 分段合并长随身记录并只标记实际覆盖项。 |

交接后补跑定向 Vitest、类型检查和 `node scripts/copy-lint.mjs`，集成窗口再验证真实宿主与发布包。所有未完成项均受本次紧急停工或 PM 专属写面限制，未宣称已通过。
