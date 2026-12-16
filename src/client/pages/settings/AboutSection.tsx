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
          <span className="sf-mono" style={{ fontSize: 13 }}>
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
                  <span className="sf-mono" style={{ fontSize: 13, letterSpacing: "0.03em" }}>
                    {tag}
                  </span>
                  <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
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

      <section className="sf-well" style={{padding:14}}>
        <strong>常用操作</strong>
        <p>用顶部导航切换工作区。点击顶栏或知识记忆页的「联合检索」按钮检索记忆、文档和历史语料，按 Esc 关闭弹窗。</p>
        <p>点击左上角的 SuperFish 标记可播放鲸跃。界面会遵循系统的减弱动态效果设置。</p>
      </section>
    </div>
  );
}
