# Companion 物理 purge 核心（Phase II P2 S4）

日期：2026-12-23 · control schema v59（migration `0044_v59_companion_purge.sql`）

`src/app/companion-purge-service.ts` 的 `CompanionPurgeService` 是 **owner 明示、不可逆、只清 control 数据库
受控副本** 的物理清除核心。它与 `CompanionForgetService` 是两条 API、两条状态机：`forget` 只让派生面
“不再复述”，从不擦正文；只有 `confirmPurge` 的 `outcome:'ok'` 才可称“已彻底清除”。本轮不接 HTTP、不接 UI。

## 流程（owner intent）

1. `preview(recordId)`：只读计算 P01–P19 的逐表影响 `impact: [{code,target,action,count,ids}]`，只含
   id / 数字 / 固定 code，绝无 text；**同时签发** `intentId`（`cpi_…`，≥128-bit 随机，存
   `sf_companion_purge_intents`），绑定 recordId + `plan_digest`（plan JSON 的 SHA-256）+
   `expires_at = created_at + 5 分钟`。
2. `await confirmPurge(intentId)`：唯一破坏入口。没有 recordId 参数、没有 `confirm:true` 布尔——
   持有服务器签发的一次性 token 就是“explicit confirm”。
   - intent 不存在 → `PURGE_INTENT_INVALID`；过期 → `PURGE_INTENT_EXPIRED`；用过 → `PURGE_INTENT_USED`；
     预览后 plan 变了 → `PURGE_PLAN_CHANGED`。以上任何一条都 **0 记录写**。
   - **备份先于任何写**：`node:sqlite backup()` → `<backupDir>/companion-purge-<intent>-<ulid>.sqlite`
     → `PRAGMA integrity_check` + record 行数核对 + SHA-256/size；任何失败 → `PURGE_BACKUP_FAILED`
     0 记录写。备份含被清除原文（告知 `BACKUP_CONTAINS_ORIGINAL_TEXT`）；path/sha256 只进 receipt。
   - `BEGIN IMMEDIATE`：重读 plan 对比 digest（TOCTOU）→ `consumeIntent` 单次消费 → 抹除 → COMMIT。
   - COMMIT 后 `PRAGMA wal_checkpoint(TRUNCATE)` → `VACUUM` → 再 checkpoint → `PRAGMA integrity_check`。
     清理/校验失败如实 `outcome:'partial'` + `errorCode:'PURGE_CLEANUP_FAILED'`，不谎报 ok。
   - 成功后写 append-only `sf_companion_purge_receipts`（ids/counts/codes + backup sha/size/path）；
     再 preview 同 record → `PURGE_NOT_FOUND`，同 intent 重放 → `PURGE_INTENT_USED`。
   - `confirmPurge` 是 async（node:sqlite backup 为 async），调用方必须 await。

## P01–P19 受控副本清单（preview 的 19 行）

| code | 表 / 对象 | 动作 | 说明 |
|---|---|---|---:|
| P01 | `sf_companion_records`（全部 version text） | delete | 同 forget 的 delete；`secure_delete=ON` |
| P02 | `sf_companion_recall`（FTS5） | delete | 同 record seq rowid |
| P03 | `sf_companion_messages.text/details` | **excluded** | 原对话是 owner 原始资料，不默认清；另立 deleteMessage 门 |
| P04 | `sf_companion_threads.title` | wipe → `[已清除:<id>]` | 首条 40 字 snippet |
| P05 | `sf_companion_thread_summaries.text` 全部 version | wipe | 保留 id/version/status/time 骨架 |
| P06 | `sf_companion_core_memory.text/decision_note/source_refs_json` | wipe | 命中 sourceRefs 含 recordId 或 decision_note 含 recordId |
| P07 | `sf_companion_self_revisions` 四个 text 字段/decision_note/source_refs_json | wipe | record refs ∪ thread_summary refs ∪ taint record_id |
| P08 | `sf_companion_summary_candidates.text` | wipe | 同 thread / summary / accepted_record_id |
| P09 | `sf_companion_self_suggestions` 五字段 | wipe | 同 thread / summary / accepted revision |
| P10 | `sf_companion_forgotten_messages` | retain | 审计只验证 |
| P11 | `sf_companion_self_source_taints` | retain | 审计只验证 |
| P12 | `sf_companion_forget_audit` | retain | 只 ids/counts/codes |
| P13 | attempts/model_runs/capability_invocations | metadata | 无文本，不留不删 |
| P14 | proposal_dismissals / 控制 reason | retain | owner 自己字，不是 record 原文 |
| P15 | SQLite 底层 | sqlite | secure_delete ON + checkpoint(TRUNCATE) + VACUUM + integrity_check |
| P16 | exportArchive 旧导出 | out-of-scope | 文件副本不在线；不承诺已清 |
| P17 | 应用/OS 备份 | out-of-scope | 仅本次 backup 文件有 SHA/size 记录 |
| P18 | provider 缓存 | out-of-scope | 不可触达，不得承诺 |
| P19 | logs | none | 无 companion 正文日志 |

## 实现要点

- **只动请求的记录**：P04–P09 的 ids 由 record.message_id→thread / accepted_record_id→candidate.thread
  →同 thread summaries → sourceRefs 等现有列推导（与 ProvenanceView 同口径），无全局 LIKE 扫描；
  测试 P16 断言另一条 record 的六类文本 byte-identical。
- **跨库边界**：只看 `storage.controlDb`。`memory.sqlite` / `corpus.sqlite` / session 日志不在 scope；
  P16/P17/P18 已标 out-of-scope。不做跨库。
- **immutability 的“第二套写路径”**：`wipePlan` 在一个 `BEGIN IMMEDIATE` 内按表 `DROP TRIGGER`
  → UPDATE placeholder → 用 `sqlite_master.sql` 原样重建全部 trigger；任何异常 ROLLBACK，原 trigger
  原样回来。历史 trigger 契约只在这一个事务窗口内被短接，成功提交后原 trigger 仍生效（再 UPDATE 被拒）。
- **只 ids/counts/codes**：`CompanionPurgePreview`/`CompanionPurgeReceipt` 无 text/note/error_message 字段；
  receipt 表无 prose 列；`JSON.stringify(preview|receipt)` 对 secret 全量 `instr=0`。
- **不做的**：HTTP route / UI / model；hash chain；自动过期删除 intent；批量跨 record。

## 验证

`tests/companion-purge.test.ts` 21 条（P01–P21）：19 类 impact、TTL、无 intent 0 写、过期/重放/plan
change、backup 抛错/校验失败拒、备份 sha、happy path P04–P09 占位/ P01P02 删、P03 保留、P10–P12 保留、
receipt append-only、control.sqlite+WAL 无原文字节、无关行 byte-identical、live record 直接 purge、
migration 表/列、intent digest。`tests/companion-provenance-closure.test.ts` 14 条（H1/H2/H3）。
另更新 `tests/companion-provenance-view.test.ts` T22 的 H2 断言并全局更新 migration 44 计数。
`node scripts/typecheck.mjs` PASS。
