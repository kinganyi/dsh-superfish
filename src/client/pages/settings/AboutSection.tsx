/**
 * 设置 · 07 关于（`src/client/pages/settings/AboutSection.tsx`）
 *
 * 插件身份与运行环境：插件名、运行时版本、数据目录与数据库状态。
 */
import type { ReactNode } from "react";
import type { DoctorDto, HealthDto } from "../../api.ts";
import { CoordTag, StatusDot } from "../../components/Primitives.tsx";

const DB_ROWS = [
  ["control", "配置与权限"],
  ["memory", "记忆与知识"],
  ["corpus", "历史对话"],
] as const;

function Row(props: { readonly label: string; readonly children: ReactNode }): ReactNode {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "baseline",
        gap: 12,
        padding: "8px 0",
        borderTop: "1px solid var(--sf-hairline)",
      }}
    >
      <span style={{ fontSize: 13, color: "var(--sf-ink-3)", width: 104, flexShrink: 0 }}>{props.label}</span>
      <span style={{ fontSize: 13, color: "var(--sf-ink)", minWidth: 0, wordBreak: "break-all", lineHeight: 1.5 }}>
        {props.children}
      </span>
    </div>
  );
}

export function AboutSection(props: {
  readonly health: HealthDto | null;
  readonly doctor: DoctorDto | null;
  readonly doctorError?: string | null;
}): ReactNode {
  const health = props.health;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {/* 身份牌：插件名 + 运行时版本 */}
      <section
        style={{
          display: "flex",
          alignItems: "center",
          gap: 14,
          flexWrap: "wrap",
          padding: "14px 16px",
          border: "1px solid var(--sf-hairline)",
          borderRadius: 6,
          background: "var(--sf-surface-subtle)",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
            <span style={{ fontSize: 26, fontWeight: 700, letterSpacing: "-0.02em", color: "var(--sf-ink)" }}>
              SuperFish
            </span>
            <span style={{ fontSize: 13, fontWeight: 500, color: "var(--sf-ink-3)" }}>dsh-superfish</span>
          </div>
          <span style={{ fontSize: 13, color: "var(--sf-ink-2)", lineHeight: 1.5 }}>
            本地知识记忆与 AI 协作插件。
          </span>
        </div>
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <StatusDot tone={health === null ? "neutral" : health.ok ? "ok" : "danger"} />
          <CoordTag tone="accent">{health?.edition ?? "读取中"}</CoordTag>
        </div>
      </section>

      {/* 运行时坐标 */}
      <section style={{ padding: "2px 16px 12px", border: "1px solid var(--sf-hairline)", borderRadius: 3 }}>
        <Row label="运行时版本">{health?.edition ?? "—"}</Row>
        <Row label="数据目录">
          <span className="sf-mono" style={{ fontSize: 13 }}>
            {health?.dataDir ?? "—"}
          </span>
        </Row>
        <Row label="数据库状态">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
            {DB_ROWS.map(([key, label]) => {
              const db = health ? health.databases[key] : null;
              return (
                <span key={key} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <StatusDot tone={db === null ? "neutral" : db.ok ? "ok" : "danger"} />
                  <span style={{ fontSize: 13 }}>{label}</span>
                  <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                    {db === null ? "读取中" : db.ok ? "正常" : "异常"}
                  </span>
                </span>
              );
            })}
          </span>
        </Row>
        <Row label="上次检查">{health?.checkedAt ?? "—"}</Row>
        <Row label="服务诊断">
          {props.doctorError
            ? "暂时无法读取诊断结果，请稍后重试"
            : props.doctor
              ? "已连接，可在「健康检查与备份」中校验数据完整性。"
              : "读取中"}
        </Row>
      </section>
    </div>
  );
}
