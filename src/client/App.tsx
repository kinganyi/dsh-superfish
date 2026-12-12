/**
 * SuperFish v2.1 Main Console Shell (5 Conventional Chinese Tabs).
 *
 * Tabs:
 *   1. 项目 (projects)
 *   2. BOT 与职能 (bots)
 *   3. 记忆与知识 (memory)
 *   4. 进化 (evolution)
 *   5. 设置 (settings — includes live System Health & Diagnostics)
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type DoctorDto,
  type HealthDto,
  type OverviewDto,
} from "./api.ts";
import {
  Badge,
  ErrorBanner,
  MetricCard,
  SectionHeader,
  StatusDot,
} from "./components/Primitives.tsx";
import {
  detectDshDarkMode,
  resolvePalette,
  SCOPED_PANEL_CSS,
  tokensToCssVars,
  type ThemeMode,
} from "./theme.ts";
import { ProjectsPage } from "./pages/ProjectsPage.tsx";
import { BotsFunctionsPage } from "./pages/BotsFunctionsPage.tsx";
import { MemoryVaultPage } from "./pages/MemoryVaultPage.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { ProvenanceDrawer } from "./components/ProvenanceDrawer.tsx";

export const CONSOLE_TABS = [
  { id: "projects", label: "项目" },
  { id: "bots", label: "BOT 与职能" },
  { id: "memory", label: "记忆与知识" },
  { id: "evolution", label: "进化" },
  { id: "settings", label: "设置" },
] as const;

export type ConsoleTabId = (typeof CONSOLE_TABS)[number]["id"];

export function SuperfishBrandMark(props: { readonly size?: number }): ReactNode {
  const s = props.size ?? 18;
  return (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M3.5 12C5.8 7.5 10.2 5.5 15 6.3C17.4 6.7 19.6 8.2 21 10.1L18.6 12L21 13.9C19.6 15.8 17.4 17.3 15 17.7C10.2 18.5 5.8 16.5 3.5 12Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <circle cx="9.2" cy="11.2" r="1.35" fill="currentColor" />
    </svg>
  );
}

export function SuperfishMainPanel(props: {
  readonly openSession?: (sessionId: string) => void;
} = {}): ReactNode {
  const [activeTab, setActiveTab] = useState<ConsoleTabId>("projects");
  const [themeMode, setThemeMode] = useState<ThemeMode>("auto");
  const [hostDark, setHostDark] = useState<boolean>(() => detectDshDarkMode());

  const [health, setHealth] = useState<HealthDto | null>(null);
  const [overview, setOverview] = useState<OverviewDto | null>(null);
  const [doctor, setDoctor] = useState<DoctorDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [verifyingChain, setVerifyingChain] = useState<boolean>(false);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [provenanceTarget, setProvenanceTarget] = useState<{ readonly kind: string; readonly id: string } | null>(null);

  // Global Cmd/Ctrl+K shortcut for instant federated search
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Sync live with DSH document.body[data-ds-dark-theme]
  useEffect(() => {
    if (typeof document === "undefined" || !document.body) return;
    const sync = (): void => setHostDark(detectDshDarkMode());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
    return () => obs.disconnect();
  }, []);

  const refreshCore = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [hRes, oRes, dRes] = await Promise.all([
      fetchSuperfish<HealthDto>("/health"),
      fetchSuperfish<OverviewDto>("/overview"),
      fetchSuperfish<DoctorDto>("/doctor?verifyChain=0"),
    ]);
    if (!hRes.ok) {
      setHealth(null);
      setOverview(null);
      setDoctor(null);
      setError({ code: hRes.code, message: hRes.message });
      setLoading(false);
      return;
    }
    setHealth(hRes.data);
    setOverview(oRes.ok ? oRes.data : null);
    setDoctor(dRes.ok ? dRes.data : null);
    setLoading(false);
  }, []);

  const runFullChainVerify = useCallback(async () => {
    setVerifyingChain(true);
    const res = await fetchSuperfish<DoctorDto>("/doctor?verifyChain=1");
    if (res.ok) setDoctor(res.data);
    else setError({ code: res.code, message: res.message });
    setVerifyingChain(false);
  }, []);

  useEffect(() => {
    void refreshCore();
  }, [refreshCore]);

  const palette = resolvePalette(themeMode, hostDark);
  const readyCount = overview?.counts.readyDecisions ?? 0;
  const allDbOk = Boolean(health?.ok);

  return (
    <div className="sf-root" style={tokensToCssVars(palette)}>
      <style>{SCOPED_PANEL_CSS}</style>

      <header className="sf-topbar">
        <div className="sf-brand">
          <span style={{ color: "var(--sf-accent)", display: "inline-flex" }}>
            <SuperfishBrandMark size={20} />
          </span>
          <span>SuperFish</span>
          <Badge tone="accent">v2.1</Badge>
        </div>

        <nav className="sf-tabs" role="tablist" aria-label="SuperFish 主导航">
          {CONSOLE_TABS.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className="sf-tab"
                onClick={() => setActiveTab(tab.id)}
              >
                <span>{tab.label}</span>
                {tab.id === "evolution" && readyCount > 0 && (
                  <Badge tone="warn">{readyCount}</Badge>
                )}
              </button>
            );
          })}
        </nav>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="sf-btn"
            onClick={() => setSearchOpen(true)}
            title="全局联合检索（Cmd/Ctrl + K）"
          >
            <span>检索</span>
            <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>⌘K</span>
          </button>
          <button
            type="button"
            className="sf-btn"
            onClick={() => setActiveTab("settings")}
            title="查看三库健康与系统诊断"
          >
            <StatusDot tone={health === null ? "neutral" : allDbOk ? "ok" : "danger"} />
            <span>{health === null ? "检测中" : allDbOk ? "三库正常" : "需检查"}</span>
          </button>
          <button
            type="button"
            className="sf-btn"
            onClick={() => void refreshCore()}
            disabled={loading}
          >
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </header>

      <main className="sf-main">
        <div className="sf-container">
          {error && (
            <ErrorBanner
              code={error.code}
              message={error.message}
              onRetry={() => void refreshCore()}
            />
          )}

          {activeTab === "projects" && (
            <ProjectsPage
              openSession={props.openSession}
              onOverviewChanged={() => void refreshCore()}
            />
          )}

          {activeTab === "bots" && (
            <BotsFunctionsPage onOverviewChanged={() => void refreshCore()} />
          )}

          {activeTab === "memory" && (
            <MemoryVaultPage
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOpenSearch={() => setSearchOpen(true)}
              onOverviewChanged={() => void refreshCore()}
            />
          )}

          {activeTab === "evolution" && (
            <>
              <SectionHeader
                title="进化"
                subtitle="仅呈现已完成后台预检与回放的「就绪决策」故事卡；您的每次编辑、拒绝与暂缓都会持续反哺系统进化。"
              />
              <div className="sf-grid-3">
                <MetricCard
                  label="待您拍板（就绪）"
                  value={overview?.counts.readyDecisions ?? "—"}
                  tone={readyCount > 0 ? "warn" : "ok"}
                  hint="前置校验全部通过，只缺您的确认"
                />
                <MetricCard
                  label="后台酝酿中"
                  value={overview?.counts.brewingDecisions ?? "—"}
                  hint="后台自动执行冲突扫描与用例回放"
                />
                <MetricCard
                  label="审计记录"
                  value={overview?.counts.audits ?? "—"}
                  hint="所有决策与门禁操作全程留痕"
                />
              </div>
            </>
          )}

          {activeTab === "settings" && (
            <>
              <SectionHeader
                title="设置 · 系统健康与诊断"
                subtitle="实时读取三库迁移状态、哈希口径自证向量、DSH 宿主服务与全量事件链核验。"
                actions={
                  <div style={{ display: "flex", gap: 6 }}>
                    {(["auto", "light", "dark"] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`sf-btn ${themeMode === m ? "sf-btn-primary" : ""}`}
                        onClick={() => setThemeMode(m)}
                      >
                        {m === "auto" ? "跟随宿主" : m === "light" ? "浅色" : "深色"}
                      </button>
                    ))}
                  </div>
                }
              />

              <div className="sf-grid-3">
                {(["control", "memory", "corpus"] as const).map((dbKey) => {
                  const info = health?.databases[dbKey];
                  const labelMap = {
                    control: "控制库 control.sqlite",
                    memory: "记忆库 memory.sqlite",
                    corpus: "语料库 corpus.sqlite",
                  };
                  return (
                    <div key={dbKey} className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <strong style={{ fontSize: 13.5 }}>{labelMap[dbKey]}</strong>
                        <Badge tone={info?.ok ? "ok" : "danger"}>{info?.ok ? "健康" : "异常"}</Badge>
                      </div>
                      <div className="sf-mono" style={{ color: "var(--sf-ink-2)" }}>
                        v{info?.version ?? "?"} · {info?.journalMode ?? "?"} · FK={info?.foreignKeys ? "ON" : "OFF"}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>{info?.detail ?? "等待读取…"}</div>
                    </div>
                  );
                })}
              </div>

              <div className="sf-grid-2">
                <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong style={{ fontSize: 14 }}>数据完整性与密码学核验</strong>
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      onClick={() => void runFullChainVerify()}
                      disabled={verifyingChain}
                    >
                      {verifyingChain ? "核验全量事件链…" : "全量哈希链核验"}
                    </button>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13 }}>
                    <div>
                      哈希口径双向量：{" "}
                      <Badge tone={doctor?.hashCaliber.ok ? "ok" : "danger"}>
                        {doctor?.hashCaliber.ok ? "通过（content + body v1）" : "未通过"}
                      </Badge>
                    </div>
                    <div>
                      事件哈希链：{" "}
                      <Badge tone={doctor?.eventChain.ok ? "ok" : "danger"}>
                        {doctor?.eventChain.verified
                          ? `${doctor.eventChain.verified}/${doctor.eventChain.total} 全部通过`
                          : `共 ${doctor?.eventChain.total ?? 0} 条（点击右侧执行全量校验）`}
                      </Badge>
                    </div>
                    <div>
                      ETL 迁移回执：{" "}
                      <Badge tone={doctor?.etlReceiptPresent ? "ok" : "neutral"}>
                        {doctor?.etlReceiptPresent ? "已归档 etl-receipt.json" : "新建数据目录"}
                      </Badge>
                    </div>
                    <div className="sf-mono" style={{ color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                      数据目录：{health?.dataDir ?? "—"}
                    </div>
                  </div>
                </div>

                <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong style={{ fontSize: 14 }}>DSH 0.3.0 宿主服务探测</strong>
                    <Badge tone={health?.toolsProbe.state === "ok" ? "ok" : "warn"}>
                      工具注册表：{health?.toolsProbe.state === "ok" ? `${health.toolsProbe.count} 个工具` : health?.toolsProbe.state ?? "—"}
                    </Badge>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {(health?.hostServices ?? []).map((svc) => (
                      <Badge key={svc.name} tone={svc.present ? "ok" : "neutral"}>
                        <StatusDot tone={svc.present ? "ok" : "neutral"} />
                        <span>{svc.name}</span>
                      </Badge>
                    ))}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </main>

      <CommandPalette
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
      />
      <ProvenanceDrawer
        target={provenanceTarget}
        onNavigate={(kind, id) => setProvenanceTarget({ kind, id })}
        onClose={() => setProvenanceTarget(null)}
      />
    </div>
  );
}
