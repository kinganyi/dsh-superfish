/**
 * 设置 · 07 关于（`src/client/pages/settings/AboutSection.tsx`）
 *
 * 顶栏退役后，插件身份与运行时坐标迁到这里：插件名、运行时版本、数据目录、
 * 三库落点。顶栏原本承载的「SuperFish + 版本号」由此处接管，不再占用主界面高度。
 */
import type { ReactNode } from "react";
import type { DoctorDto, HealthDto } from "../../api.ts";
import { CoordTag, StatusDot } from "../../components/Primitives.tsx";

const DB_ROWS = [
  ["control", "控制与治理库", "CTL"],
  ["memory", "记忆与知识库", "MEM"],
  ["corpus", "全域语料热库", "CRP"],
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
      <span style={{ fontSize: 16, color: "var(--sf-ink-3)", width: 104, flexShrink: 0 }}>{props.label}</span>
      <span style={{ fontSize: 16, color: "var(--sf-ink)", minWidth: 0, wordBreak: "break-all", lineHeight: 1.5 }}>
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
          borderRadius: 3,
          background: "var(--sf-surface-subtle)",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
            <span style={{ fontSize: 26, fontWeight: 700, letterSpacing: "-0.02em", color: "var(--sf-ink)" }}>
              SuperFish
            </span>
            <span style={{ fontSize: 16, fontWeight: 500, color: "var(--sf-ink-3)" }}>dsh-superfish</span>
          </div>
          <span style={{ fontSize: 16, color: "var(--sf-ink-2)", lineHeight: 1.5 }}>
            「会话之外那颗人机共有的大脑」—— 你与 AI 共用的第二大脑。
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
          <span className="sf-mono" style={{ fontSize: 16 }}>
            {health?.dataDir ?? "—"}
          </span>
        </Row>
        <Row label="三库落点">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
            {DB_ROWS.map(([key, label, tag]) => {
              const db = health ? health.databases[key] : null;
              return (
                <span key={key} style={{ display: "inline-flex", alignItems: "center", gap: 6 }} title={label}>
                  <StatusDot tone={db === null ? "neutral" : db.ok ? "ok" : "danger"} />
                  <span className="sf-mono" style={{ fontSize: 16, letterSpacing: "0.03em" }}>
                    {tag}
                  </span>
                  <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                    {db === null ? "读取中" : db.ok ? "正常" : "异常"}
                  </span>
                </span>
              );
            })}
          </span>
        </Row>
        <Row label="自检时刻">{health?.checkedAt ?? "—"}</Row>
        <Row label="宿主体检">
          {props.doctorError
            ? `读取失败：${props.doctorError}`
            : props.doctor
              ? "已连接，可前往「06 三库健康与热备」执行全量哈希链核验"
              : "读取中"}
        </Row>
      </section>

      {/* 界面约定：把顶栏退役这件事写清楚，避免以后有人又加回去 */}
      <section
        style={{
          padding: "10px 14px",
          border: "1px solid var(--sf-hairline)",
          borderLeft: "2.5px solid var(--sf-zone-accent)",
          borderRadius: 3,
          background: "var(--sf-surface-subtle)",
          fontSize: 16,
          color: "var(--sf-ink-2)",
          lineHeight: 1.6,
        }}
      >
        主界面已取消常驻顶栏：页面切换由左上角浮标拉起主面板（项目跟进 / 知识记忆 / BOT 角色）与工具条（设置 / 进化）；
        主题明暗在「05 交互偏好」，检索仍可用 ⌘K 随时唤起，三库健康与热备归「06」。
      </section>
    </div>
  );
}
