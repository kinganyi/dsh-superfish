-- WP3 / P0-06 存量旧 open grant 切换清理草案（幂等、只追加审计，不改动 0042/0043 历史行）。
-- 背景约束（亲核 0042 DDL）：
--   sf_companion_capability_grants.outcome CHECK 仅允许 ('issued','consumed')，且 update_guard 只允许
--   单次核销（consumed_at NULL -> 非 NULL），任何把 open grant 就地改成 'expired' 的 UPDATE 都会被
--   CHECK 与触发器拒绝。同时旧 grant 核销前已有 expires_at（最长 300s）读时拒绝。
-- 因此安全切换方式为：对切换时仍处于 outcome='issued' AND consumed_at IS NULL 的存量未核销 grant，
-- 在 sf_audit 追加不可变的人工门关闭记录（action/reason = 'P0_CUTOVER_LEGACY_OPEN_GRANT'），由网关/服务
-- 核销前检查该关闭审计行拒绝使用。重复执行幂等：确定性 audit_id + WHERE NOT EXISTS 双保险。

INSERT INTO sf_audit (
  audit_id, ts, actor_kind, actor_id, action, target_kind, target_id,
  decision, reason, trace_id, event_id, on_behalf_of, recorded_by, delegation_ref
)
SELECT
  'audit_cutover_' || g.id,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'principal',
  'runtime:p0-cutover',
  'P0_CUTOVER_LEGACY_OPEN_GRANT',
  'companion_capability_grant',
  g.id,
  'deny',
  'P0_CUTOVER_LEGACY_OPEN_GRANT',
  'cutover_' || g.id,
  NULL,
  NULL,
  'runtime:p0-cutover',
  'P0_CUTOVER_LEGACY_OPEN_GRANT'
FROM sf_companion_capability_grants g
WHERE g.outcome = 'issued'
  AND g.consumed_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM sf_audit a
    WHERE a.audit_id = 'audit_cutover_' || g.id
       OR (a.action = 'P0_CUTOVER_LEGACY_OPEN_GRANT' AND a.target_id = g.id)
  );
