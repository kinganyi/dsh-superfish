# WP3-EGRESS migration handoff (P0-07 / SEC-T06 + SEC-T07)

`0001_outbound_consume_and_revoke.sql.draft` 是 P0-07 的增量迁移草案（不进正式迁移目录，由 WP0 集成窗口提升为正式号）。

## 现场 schema 证据（shipped 0001 / 0043）

- `0001_v21_control.sql:546-568`：`sf_approvals.status` 的 CHECK 只有 `pending|approved|rejected|expired|withdrawn`——没有 `consumed`，SQLite 不能原地改 CHECK。
- 全量 `src/storage/migrations/control/*.sql` 搜 `sf_approvals` 只命中 0001 的 CREATE TABLE 与一个 INDEX：**没有任何 sf_approvals 的 UPDATE 触发器**。0043 的 `sf_companion_capability_grant_requests` 是另一张表（companion 能力授权请求），与 sf_approvals 无关。
- `0001_v21_control.sql:566` 已有 `expires_at TEXT` 列——草案**不再重复 ADD**（重复会报 duplicate column）。只加 `consumed_at` / `consumed_by_action` / `bound_action_digest` 三列。

## 取舍

1. **已消费真值 = `consumed_at IS NOT NULL`**，不改 `status` 枚举（保持合法 `approved`）。条件 UPDATE 同时要求 `subject_kind='executor_outbound' AND status='approved' AND consumed_at IS NULL AND bound_action_digest=? AND (expires_at IS NULL OR expires_at > ?)`；0 行 → 抛 `OUTBOUND_APPROVAL_INVALID_OR_CONSUMED` 回滚。另配 3 个触发器：consumed 一次性迁移守卫、consumed 行不可变、bound digest 不可改绑。
2. **policy_epoch** 存 `sf_meta(key='policy_epoch')`（TEXT 自增，初始 0）；`createPolicy` / `revokePolicy` 成功时 +1，进程内策略快照以 epoch 为版本，epoch 不一致即重读 `listPolicies()`。
3. **持久撤权命令表** `sf_policy_revocation_commands` 有三种 command_kind：`clear_policy_cache`（每次 revokePolicy 必写一条）、`cancel_remote_worker`（在途 running/finalizing job 的取消信令）、`recheck_claim`（queued/dispatched 待领 job 的领单前复核）。
4. **revocation_pending=1** 标在 `sf_avatar_jobs`、`sf_avatar_bridge_grants`、`sf_avatar_bridge_requests` 三张真实表（都是既有表）；不碰不存在的 `sf_exec_*` 规划表名。
5. 全部 additive：无新外键、不改历史行。
