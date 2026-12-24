# P0-08 统一增强脱敏与记忆准入门禁修复 — WP2 交接说明

- 任务：`task_id=p0-redact`，`delegation_ref=tree-d47d1759babbcf39/p0-redact@v1`，执行者 `p0-redact-dev`。
- 写面文件：`src/domain/redact.ts`、`src/domain/admission-gates.ts`、`src/host/memory-tools.ts`、`scripts/verify-3.0-p0-redaction.mjs`、`tests/v3-wp2-redaction.test.ts`、`migration-handoff/wp2/`。
- 无正式 SQL 迁移、无 `.sql.draft`：本任务不改三库 schema（也未改 `package.json`、`src/storage/migrations/**`、`scripts/verify-all.mjs`、`scripts/verify-corpus-v3.mjs`、`src/host/index.ts` 等共享装配/迁移文件）。

## 1. 行为契约与双闸分工

### 1.1 `src/domain/redact.ts`（统一规则库，保持既有导出签名向后兼容）
- 未改参数或返回类型的既有导出：`redactCorpusText(raw, maxChars?)`、`redactMetaString(raw, maxChars?)`、`credentialAssignment(label, options?)`、`looksLikeCredentialValue(raw)`、`REDACT_RULES`、`TOKEN_LABEL`、`PASSWORD_LABEL`。
- 新增纯函数导出：
  - `containsUnredactedCredential(text: string): boolean`：基于统一规则管线检测是否仍含未脱敏凭据；已脱敏标记不会二次触发，因此幂等。
  - `redactTextWithOptions(raw: string, options?: { maxChars?: number; pii?: "off" | "mask" }): RedactCorpusResult`：新增可选 PII 档（大陆手机号、18 位证件号、银行卡号保留首尾掩码；邮箱默认保留便于协作）。`redactCorpusText` 本身签名保持不变，冷启动送外部模型前可显式改调本函数并传 `{ pii: "mask" }`。
- 占位符格式决策（与 Mandate 字面建议的对齐说明）：继续使用全库既有统一标记 `〔已脱敏:<ruleName>〕`（内部含「已脱敏」字样、不含 `KEY`/`sk-` 等触发片段、二次运行 `redactedCount=0`）。原因：
  1. `scripts/verify-corpus-v3.mjs`（约 317、348、354–399 行）精确断言 `〔已脱敏:<ruleName>〕` 形状；
  2. `src/domain/presence-redact.ts:17` 的 `DOMAIN_MARKER` 正则按该格式剥离域标记；
  3. 该格式同样满足「全库统一、不含 KEY、不触发二次误杀」的安全目的。若未来统一替换为 `<REDACTED>`，需同步更新上述两文件与语料门禁。
- `REDACT_RULES` 导出数组仍保持原 16 个规则名与顺序不变；P0-08 新增的平台/裸赋值补充规则放入内部 `SUPPLEMENTAL_REDACT_RULES` 与主表合并执行（`applyAllRules` 遍历 `ALL_ACTIVE_RULES`），从而兼容 `verify-corpus-v3.mjs` 对规则名顺序的严格 `deepEqual`，同时 `matchedRules` 在补充规则命中时返回对应补充规则名。
- 关键规则口径：
  - 强密码标签（`password/passwd/pwd/密码/口令`）后跟 `=`、`:`、`：`、`是`、`为`、`is` 时，值长度 >=4（中文无引号序列 >=3）且不在常见非秘密词白名单（`true/false/null/yes/no/unknown/example/placeholder/required/invalid/configuration/must/should/...`）即脱敏；中文无引号值截止到空白与标点、最长 64 字符，并排除「用于登录的 / 空时请先设置 / 是否… / 怎么… / 结尾带“的”」等散文结构。
  - 带引号值仍保留既有短值脱敏；`process.env.API_KEY` 等点路径环境引用与代码点路径不当作密码值。
  - `sk-` 裸前缀要求词边界后 >=20 位 `[A-Za-z0-9_-]`，并显式排除 `sk-learn`、`sk-image` 及其连字符后缀词；另补 `sk-proj-` / `sk-ant-`（前缀后 >=16 位）、`token sk-...` 显式带标签短令牌（后缀 >=16 位）。`gh[pousr]_`、`github_pat_`、`AKIA`/`ASIA`、PEM、JWT、飞书 webhook、URL 密码段规则保留；`bearer_token` 收紧为 `Bearer` + 空白 + >=20 位令牌字符集（排除 `${...}` 模板占位且不吞中文标点）；补充 `xox[baprs]-` Slack、`AIza` Google 模式、裸 `KEY=` / `API：` / `KEY <base64>` 赋值规则。32/64 位 hex 仅在明确密钥/令牌赋值标签语境脱敏，`md5:`、git commit、颜色 `#hex` 等普通哈希上下文保留。

### 1.2 `src/domain/admission-gates.ts`（结构门保留拦截、消除误杀）
- `evaluateStructureGate` 移除旧 3 条裸正则（`/-----BEGIN/`、`/sk-/`、`/[0-9a-fA-F]{32,}/`），改为调用 `containsUnredactedCredential` 检测正文与标题。
- 语义仍为「拒绝含明文凭据入库」，失败返回 `{ status: "fail", detail: "疑似凭证：内容包含密钥或访问令牌，请删除后再试" }`（与旧格式完全一致）；`sk-learn`、普通 MD5/commit 哈希、`apiKey` 标识符等正常内容放行。`function-admission.ts`、`m2-bots-functions-store.ts`、`m4-decision-evolution-store.ts` 的提案预检自动受益（`proposeEvolutionItem` 原始含凭据正文仍 `structure=fail`、`readyState=brewing`）。
- 新增纯函数导出 `redactMemoryTextForWrite(text: string): string`，供需要主动脱敏落库的路径直接调用。

### 1.3 `src/host/memory-tools.ts`（AI 记忆工具 `superfish_remember` 写入前自动脱敏 + scope_id 规范化）
- 对 AI 工具写入的 `title`、`body`、`tags` 在大小门/结构门之前调用 `redactCorpusText(..., 0)` 脱敏；大小门按脱敏后 `body` 字节数计算，结构门对已脱敏文本不再误判。工具返回 JSON 新增 `redactedCount`（数字，新增字段不改既有字段类型）与私钥提示可选字段 `notice`（命中 PEM 私钥规则时提示改用密码与凭证库保管）。
- `mem_entries` 表本身没有 `redacted_count` 列（`redacted_count` 是 `corpus_segment` 的列），在不改正式迁移的前提下通过工具返回 `redactedCount` 与已脱敏 `body`/`tags_json` 落库承载；端到端测试直接 `SELECT body` 校验库内无明文。
- `scopeKind='project'` 时先用 `engine.getProjectDetail(scopeRes.scopeId)`（只读既有方法）校验，再用 `projectCheck.data.project.projectId`（`prj_` 前缀内部 ID）规范化 `scope_id` 传给 `writeMemory`；项目 key 或内部 ID 传入均落同一 `scope_id`。注意 `ProjectDetailView` 的字段是 `detail.project.projectId`（不是顶层 `detail.projectId`）。

## 2. PM 集成指引

### 2.1 汇总进 `SEC-T01..SEC-T15` 门禁
- 文件 `scripts/verify-3.0-p0-redaction.mjs` 直接由 Node 执行（Node 原生 TS 类型剥离直跑 `src/`，不依赖 `lib/` 是否刚重建）：
  - `import { runSecT08 } from "./verify-3.0-p0-redaction.mjs";`
  - `const report = await runSecT08({ quiet: true });`
  - 返回顶层组级 `caseId: "SEC-T08"`、`ok`、`passedCount/failedCount`、`caseIds`（各子用例 `SEC-T08-01` 等），子用例数组在 `cases`（别名 `results`），失败明细在 `failures`。
  - 脚本 import 时不会自动跑 `main`（用 `import.meta.url` 与 `process.argv[1]` 比对守卫）；CLI 失败时 `process.exitCode = 1`。
  - `--self-test` 在子进程内用 `module.registerHooks` 对内存加载的 `.ts` 源码注入 4 种真实变异（恒等脱敏、中文密码判定关闭、`sk-` 裸子串门禁回潮、记忆工具跳过 body 脱敏），校验子进程退出码非 0 且预期 `caseId` 必失败，未变异对照组退出码 0，全部满足才返回 EXIT 0。

### 2.2 可选 barrel 导出
- 新增导出目前可直接从 `src/domain/redact.ts` / `src/domain/admission-gates.ts` import。`src/host/index.ts` 不在本单写面内未改；若希望外部从 `lib/index.js` 引入 `containsUnredactedCredential`、`redactTextWithOptions` 或 `redactMemoryTextForWrite`，PM 可在 `src/host/index.ts` 第 487 行附近顺手补一行 re-export（本单验收脚本不依赖该 barrel，直接从 `src/` 导入）。

### 2.3 语料出口二次脱敏建议接入点（本单未改 `corpus-v3-store.ts`）
历史已入库漏脱的语料行保持原字节不改写，建议在读取送模型/注入/展示的出口封装 `readCorpusTextSafe`（内部 `redactCorpusText(text, 0).storedText`，冷启动外发可叠加 `redactTextWithOptions(text, { pii: "mask" })`）：
1. 领域统一出口（首选单点收敛）：
   - `src/domain/engine.ts:12119` `SuperfishEngine.searchCorpusCascade`（对返回 `hits` 的 `snippet`/`text` 字段二次脱敏）；
   - `src/domain/engine.ts:12127` `SuperfishEngine.readCorpusSegmentWithContext`（对片段及上下文正文的 `text` 二次脱敏）。
2. 存储映射层兜底：
   - `src/storage/corpus-v3-store.ts:448` `rowToSegmentDetail`（`text` 取自第 453 行，赋出在第 465 行）与 `readSegmentFromDb`（`:2140` 起，供 `:2204` `readSegmentWithContext` 调用）；
   - `src/storage/corpus-v3-store.ts:2038` `searchCascade`（FTS/LIKE 命中 `snippet` 出口）及 `src/storage/sqlite-storage.ts:781` 冷卷 `snippet: h.snippet` 联邦检索映射。

### 2.4 其它写入路径（不在本单写面，供 PM 决定是否同步）
- `src/host/routes/memory-vault-routes.ts:132` 面板 `engine.writeMemory` 人类/管理写入入口不自动脱敏（由面板人工负责；如需统一可复用 `redactMemoryTextForWrite`）。
- `src/domain/engine.ts:8668` `writeMemory` 与 `m4` `proposeEvolutionItem` 引擎本体未改（写面外）：直接调引擎（非 AI 工具）写入仍按原样落库，其中 `proposeEvolutionItem` 的结构门 `preflight` 仍负责拦截未脱敏凭据进入 `ready`。

## 3. 既有门禁冲突清单（交 PM 集成处理）

### 3.1 已验证无冲突（全绿，无需改动）
- `scripts/verify-corpus-v3.mjs`：**24/24 PASS，EXIT 0**（最初曾因本线新增的 `password_space` 空格规则把英文情态句 `password must be at least 8 chars` 中的 `must` 误当密码导致 T1 失败，已通过把英文情态/虚词纳入 `NON_SECRET_WORDS` 白名单修复；非旧误杀断言残留）。
- `scripts/verify-function-admission.mjs`：EXIT 0。
- `scripts/verify-v29-loop-closure.mjs`：EXIT 0。
- `scripts/verify-project-library-session.mjs`：EXIT 0。
- `scripts/verify-vitest.mjs`（全量 Vitest）：**137 个测试文件、2196 个用例全部 PASS，EXIT 0**。

### 3.2 唯一冲突脚本：`scripts/verify-v29-memory-closure.mjs`（不在本单写面，未修改）
- 该脚本在 `scripts/verify-all.mjs` 的串行门禁清单中登记（键名 `verify-v29-memory-closure`），故全量 `verify-all` 跑到该门会因旧断言中断。
- 失败位置 1：`scripts/verify-v29-memory-closure.mjs:496-505`（实测在 `:503` `assert.equal(badCred.ok, false)` 处抛 `AssertionError: true !== false`）。
  - 旧断言期望：`superfish_remember` 正文为 `这条正文包含服务凭证样式 token sk-ABCDEFGH12345678，必须被结构门拒绝且不落库。` 时返回 `ok === false` 且 `error === "ADMISSION_STRUCTURE_FAILED"` 且零落库。
  - 新行为实测：`{ ok: true, redactedCount: 1 }`，正文落库为含 `token 〔已脱敏:labeled_sk_token〕` 的脱敏文本，不含原始 `sk-...` 明文。原因：Mandate 第 3 条与 `ATK-07` 明确要求 AI `memory`/`superfish_remember` 工具写入前**自动脱敏后落库**，而非拒写；`sk-ABCDEFGH12345678` 后缀仅 16 位，旧用例本依赖裸 `/sk-/` 子串拒写。
- 失败位置 2（同一脚本在 `:503` 提前退出后未执行到，探针单独实测确认）：`:521-532` role 提案分支同样断言 `ok === false` / `ADMISSION_STRUCTURE_FAILED`。
  - 新行为实测：`{ ok: true, status: "proposed", redactedCount: 1 }`，`mem_admissions` 中正文已脱敏。
- 该脚本 `:651-668`（直接调 `engine.proposeEvolutionItem` 期望 `structure.status === "fail"`、`preflight.passed === false`、`ready_state !== "ready"`）**经探针实测仍满足**（实测 `readyState: "brewing"`、`structure: "fail"`），无需修改。
- 建议 PM 改法（仅改 `scripts/verify-v29-memory-closure.mjs` 两处工具断言）：将 `:496-505` 与 `:521-532` 改为断言工具返回 `ok === true` 且 `redactedCount > 0`，并用只读连接查 `mem_entries`（或 `mem_admissions`）确认 `body` 不含 `sk-ABCDEFGH12345678` 原文且包含 `已脱敏`（参考 `tests/v3-wp2-redaction.test.ts` 中 ATK-07 用例写法）。

## 4. 复跑命令（均在独立工作树根目录执行，先设 DSH_SOURCE/DSH_HOME/DSH_ELECTRON）
- `node scripts/typecheck.mjs`（EXIT 0）
- `node scripts/build.mjs`（EXIT 0，含 `build-artifact-check PASS`）
- `node scripts/copy-lint.mjs` / `node scripts/boundary-check.mjs` / `node scripts/privacy-check.mjs`（均 EXIT 0）
- 按 `scripts/verify-vitest.mjs` 的 `resolveVitest()` 参数跑指定文件 `tests/v3-wp2-redaction.test.ts`（55 tests PASS，EXIT 0）；全量 `node scripts/verify-vitest.mjs` 也 EXIT 0。
- `node scripts/verify-3.0-p0-redaction.mjs`（56/56 PASS，EXIT 0）
- `node scripts/verify-3.0-p0-redaction.mjs --self-test`（EXIT 0）
- `node scripts/verify-corpus-v3.mjs`（24/24 PASS，EXIT 0）
