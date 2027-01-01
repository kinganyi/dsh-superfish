/**
 * 设置 · 07 关于（`src/client/pages/settings/AboutSection.tsx`）
 *
 * 插件身份与运行环境：插件名、插件版本与构建（包版本 / 构建号 / 提交 / 时间）、
 * 数据结构版本（schema edition / user_version）、数据目录与数据库状态。
 */
import type { ReactNode } from "react";
import type { DoctorDto, HealthDto } from "../../api.ts";
import { CoordTag, StatusDot } from "../../components/Primitives.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { PLUGIN_RELEASE_LABEL, formatBuildTimeUtc, gitDirtyLabel, shortGitCommit } from "../../utils/build-info.ts";

const DB_ROWS = [
  ["control", "配置与权限"],
  ["memory", "记忆与知识"],
  ["corpus", "历史对话"],
] as const;

function Row(props: { readonly label: string; readonly children: ReactNode; readonly anchor?: string }): ReactNode {
  return (
    <div
      data-setting-anchor={props.anchor}
      style={{
        display: "flex",
        alignItems: "baseline",
        gap: 12,
        padding: "8px 0",
        borderTop: "1px solid var(--sf-hairline)",
      }}
    >
      <span style={{ fontSize: "var(--sf-font-body, 15px)", lineHeight: "var(--sf-leading-body, 22px)", color: "var(--sf-ink-2)", width: 104, flexShrink: 0 }}>{props.label}</span>
      <span style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink)", minWidth: 0, wordBreak: "break-all", lineHeight: "var(--sf-leading-body, 22px)" }}>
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
  const build = health?.build;
  const pluginVersion = health?.pluginVersion ?? build?.packageVersion ?? null;
  const shortCommit = shortGitCommit(build?.gitCommit);
  const buildTime = formatBuildTimeUtc(build?.builtAt);
  const dirtyNote = gitDirtyLabel(build?.gitDirty);
  const versionTag = pluginVersion
    ? `v${pluginVersion}${shortCommit ? ` · ${shortCommit}` : ""}`
    : "版本未提供";
  const controlSchema = health?.databases.control;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {/* 身份牌：插件名 + 插件版本（短提交）；数据结构版本在下方单独列出 */}
      <section
        style={{
          display: "flex",
          alignItems: "center",
          gap: 16,
          flexWrap: "wrap",
          padding: 16,
          border: "1px solid var(--sf-hairline)",
          borderRadius: 8,
          background: "var(--sf-surface-subtle)",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
            <span data-sf-cap="about.view" style={{ fontSize: "var(--sf-font-heading, 22px)", lineHeight: "var(--sf-leading-heading, 30px)", fontWeight: 600, color: "var(--sf-ink)" }}>
              SuperFish
            </span>
            <span style={{ fontSize: "var(--sf-font-body, 15px)", fontWeight: 500, color: "var(--sf-ink-2)" }}>dsh-superfish</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span
              data-testid="about-release-codename"
              style={{
                display: "inline-flex",
                alignItems: "center",
                padding: "2px 10px",
                borderRadius: 999,
                border: "1px solid var(--sf-accent)",
                background: "var(--sf-accent-soft, rgba(29, 111, 214, 0.10))",
                color: "var(--sf-accent)",
                fontSize: "var(--sf-font-body, 15px)",
                lineHeight: "var(--sf-leading-body, 22px)",
                fontWeight: 600,
              }}
            >
              {PLUGIN_RELEASE_LABEL}
            </span>
            <span style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", lineHeight: "var(--sf-leading-body, 22px)" }}>
              本地知识记忆与 AI 协作插件
            </span>
          </div>
        </div>
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <StatusDot tone={health === null ? "neutral" : health.ok ? "ok" : "danger"} />
          {health === null ? (
            <span className="sf-coord" data-tone="accent">
              <SfLoading variant="compact" label="读取中" />
            </span>
          ) : (
            <CoordTag tone="accent">{versionTag}</CoordTag>
          )}
        </div>
      </section>

      {/* 运行时坐标 */}
      <section data-setting-anchor="about-version" style={{ padding: "0 16px 12px", border: "1px solid var(--sf-hairline)", borderRadius: 8 }}>
        <Row label="版本名称">{PLUGIN_RELEASE_LABEL}</Row>
        <Row label="插件版本">
          {health === null ? "—" : pluginVersion ? `v${pluginVersion}` : "未提供"}
        </Row>
        <Row label="构建号">
          <span className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)" }}>
            {build?.buildId ?? (health === null ? "—" : "未提供")}
          </span>
        </Row>
        <Row label="Git 提交">
          {build && shortCommit ? (
            <span title={build.gitCommit}>
              <span className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)" }}>
                {shortCommit}
              </span>
              {dirtyNote ? `（${dirtyNote}）` : ""}
            </span>
          ) : build ? (
            "未知"
          ) : health === null ? (
            "—"
          ) : (
            "未提供"
          )}
        </Row>
        <Row label="构建时间">
          {build ? (
            <span title={build.builtAt}>{buildTime || (build.builtAt !== "unknown" ? build.builtAt : "未知")}</span>
          ) : health === null ? (
            "—"
          ) : (
            "未提供"
          )}
        </Row>
        <Row label="数据结构版本">
          {health?.edition ?? "—"}
          {controlSchema ? ` · user_version ${String(controlSchema.version)}` : ""}
        </Row>
        <Row label="数据目录" anchor="about-data-dir">
          <span className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)" }}>
            {health?.dataDir ?? "—"}
          </span>
        </Row>
        <Row label="数据库状态">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
            {DB_ROWS.map(([key, label]) => {
              const db = health ? health.databases[key] : null;
              return (
                <span key={key} style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <StatusDot tone={db === null ? "neutral" : db.ok ? "ok" : "danger"} />
                  <span style={{ fontSize: "var(--sf-font-body, 15px)" }}>{label}</span>
                  <span style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
                    {db === null ? <SfLoading variant="compact" label="读取中" /> : db.ok ? "正常" : "异常"}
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
              : <SfLoading variant="compact" label="读取中" />}
        </Row>
      </section>
    </div>
  );
}
