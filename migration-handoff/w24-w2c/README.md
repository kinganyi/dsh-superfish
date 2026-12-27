# W24-W2C 后端交接件（Q11 统一真相 Phase 1 · D5 sf:// 路径与冷迁移协调器 · IN-005 主动资料巡检）

本目录全部为**交接件**，未改 `src/storage/migrations/`、`scripts/build-artifact-check.mjs`、`src/host/panel-routes.ts` 等现有文件；PM 集成时按正式序号落位并挂载。

## SQL 交接（PM 择机入正式迁移）

| 文件 | 目标库 | 预期正式位置 |
|---|---|---|
| `migration-handoff/w24-w2c/memory/0010_w24_truth_projection.sql` | memory.sqlite | `src/storage/migrations/memory/0010_w24_truth_projection.sql` |
| `migration-handoff/w24-w2c/control/0081_w24_path_roots.sql` | control.sqlite | `src/storage/migrations/control/0081_w24_path_roots.sql` |

- 全部 `CREATE ... IF NOT EXISTS`，可重复执行；代码侧 `ensureTruthSchema(db)` / `ensurePathRootSchema(db)` 执行同一份 DDL（测试与 PM 初始化可直接调）。
- memory 三表：`truth_objects(id, object_kind, canonical_key UNIQUE, lifecycle_state active|superseded|forgotten|archived, current_version, created_at, updated_at)`、`truth_versions(object_id, version, content_hash, title, body_text, source_ref_json, tokens, created_at; PK(object_id,version))`、`truth_source_refs(... UNIQUE(object_id,source_kind,source_id))`；`truth_fts` 用 `unicode61 remove_diacritics 2` + `tokensColumn` 预切词（与 `domain/search-provenance.ts` 的 buildMatchPlan/passesCoverageFilter 同口径，防 MAX_EXPR_DEPTH）。
- control 表：`sf_path_roots(alias PK, kind data|vault|project|ext, abs_path, created_at, updated_at)`。

## 导出模块（全部新文件、依赖注入，无全局单例）

- `src/storage/w24-truth-store.ts` — `ensureTruthSchema(db)`、`truthContentHash(title, body)`、`W24TruthStore`（`applyProjection` / `search` / `getDetail` / `list` / `listObjectsByKinds` / `setLifecycleState`）。
- `src/app/truth/truth-projection-service.ts` — `TruthProjectionService({ db, now?, ensureSchema? })`：
  - `projectMemory(entry)` / `projectVaultDoc(doc)` → `{ action: added|updated|unchanged, id, version, contentHash }`（幂等；canonical_key 约定 `memory:<entry_id>` / `vault:<doc_id>`）
  - `markForgotten(canonicalKeyOrId)` / `markSuperseded(...)` → `{ changed, id, lifecycleState }`
  - `reconcile({ memories?, docs? }, { dryRun = true } = {})` → `{ dryRun, added, updated, toMarkSuperseded, unchanged, counts }`（默认只读；`dryRun:false` 才落库）
  - `searchTruth(query, { limit?, includeSuperseded? })` → `TruthSearchHit[]`（默认排除 forgotten/superseded）
  - `getTruthDetail(id, { includeSuperseded? })` → `TruthDetail | null`（未遗忘可读，含版本史与 sourceRefs）
- `src/app/storage/sf-path-registry.ts` — `ensurePathRootSchema(db)`、`SfPathRegistry({ db, dataRoot?, vaultRoot?, projectRootResolver? })`：`registerRoot(alias,absPath,kind)`（持久化 sf_path_roots）、`toFsPath(uri)`（拒 `..`、拒 realpath 符号链接/junction 逃逸）、`inspectRootHealth(alias)` → `{status:ok|missing|unreadable, drift, message}`、`listRootHealth()`。
- `src/app/storage/cold-migration-coordinator.ts` — `planMigration({ sourceRoot, targetRoot, fileRelPaths? })` → `{ planId, sourceRoot, targetRoot, files:[{rel,size,sha256}], totalFiles, totalBytes, createdAt }`；`stageAndVerify(plan, { sandboxTargetRoot })` → `{ verified:true, stagedRoot, totalFiles, totalBytes }`（只写显式沙箱的 `.staging-<planId>/`；源改/哈希不符抛错并清理；root 重叠拒绝）。**不含**改 storage-locations.json 或切换正式 DB 的代码。
- `src/app/library/material-patrol-service.ts` — `MaterialPatrolService({ libraryService, clock? })`：`buildPatrolPromptPacket(projectId)`、`ingestPatrolCandidates(projectId, sessionUid, candidates)`。真实 `LibraryService.propose` 签名是 `propose(sid, input, fromUser)`（三参，`fromUser=false` 才进 pending）。

## 路由导出（PM 挂载，均 `(ctx: RouteContext, deps) => Promise<boolean>` + 全部 `ctx.requireOwner()`）

| 文件 | 前缀 | 导出 | deps 形状 |
|---|---|---|---|
| `src/host/routes/w24-truth-routes.ts` | `/superfish/api/n1/w24/truth` | `tryHandleW24TruthRoutes(ctx, deps)` | `{ truth: TruthProjectionService }` |
| `src/host/routes/w24-path-routes.ts` | `/superfish/api/n1/w24/paths` | `tryHandleW24PathRoutes(ctx, deps)` | `{ registry: SfPathRegistry; planMigration?: default planMigration }` |
| `src/host/routes/w24-library-patrol-routes.ts` | `/superfish/api/n1/w24/library-patrol` | `tryHandleW24LibraryPatrolRoutes(ctx, deps)` | `{ patrol: MaterialPatrolService }` |

挂载点：`src/host/panel-routes.ts` 的 `handlePanelRequest`（`/superfish/api` 前缀的 rctx，subpath=`/n1/w24/...`）内：
`if (await tryHandleW24TruthRoutes(rctx, deps)) return;`（其余两个同）。三文件顶部 5 行注释有同样签名说明。
路由表：truth → GET `/search?q=&limit=&includeSuperseded=`、GET `/detail?id=`、POST `/reconcile {memories,docs,dryRun?}`、POST `/forget {id|canonicalKey}`；paths → GET `/roots`(+`/list`/`/`)、GET `/health?alias=`、POST `/resolve {uri}`、POST `/plan {sourceRoot,targetRoot,fileRelPaths?}`（**无任何 HTTP 写盘迁移入口**）；library-patrol → GET/POST `/preview`、POST `/ingest {projectId,sessionUid,candidates}`。

## 未做项 (out of scope)

- 未改 `src/domain/engine.ts` / `src/host/index.ts` / `src/host/panel-routes.ts` / `src/app/library-service.ts` / `src/storage/migrations/` / `package.json` / `scripts/build-artifact-check.mjs`。
- 未改 `storage-locations.json` 或切换正式数据库；cold migration 只做安全预迁移+校验（stage 后的人工审批/提交由 PM 负责）。
- 未将 route 挂进 panel-routes；由 PM 按上表挂载。
- 未动其他 wave 的 `migration-handoff/*`。
