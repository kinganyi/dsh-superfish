/**
 * `设置` Tab — 5-Group Unified Settings, External Executors, 6-Layer Policy & System Health.
 *
 * Groups:
 *  1. 模型与预算 (budgets, deciders, AiTaskWorker trigger)
 *  2. 对外执行器与指挥 (Codex/Claude/Kimi CLI probe, outbound Layer 5/6 gate, Flagship Main-Brain Preset)
 *  3. 外观与轻触点偏好 (theme auto/light/dark, quiet mode, auto-answer routine questions)
 *  4. 权限与安全审计 (sf_policies, live 6-layer policy tester, sf_audit trail)
 *  5. 系统健康与备份 (3-DB health, hash caliber, full event chain verify, 3-DB online sqlite.backup, DSH host probe)
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type BackupManifestDto,
  type DoctorDto,
  type ExecutorDto,
  type HealthDto,
  type SettingsOverviewDto,
} from "../api.ts";
import { Badge, ErrorBanner, SectionHeader, StatusDot } from "../components/Primitives.tsx";
import type { ThemeMode } from "../theme.ts";

type SettingsGroupId = "models" | "executors" | "prefs" | "security" | "health";

const GROUPS: ReadonlyArray<{ readonly id: SettingsGroupId; readonly label: string; readonly desc: string }> = [
  { id: "models", label: "模型与预算", desc: "后台复盘预算、模型决策器与任务队列" },
  { id: "executors", label: "对外执行器与指挥", desc: "CLI 探测、外发人工审批与主脑预设" },
  { id: "prefs", label: "外观与轻触点偏好", desc: "主题、静默免打扰与常规问题自动代答" },
  { id: "security", label: "权限与安全审计", desc: "6 层策略试算、授权管理与审计轨迹" },
  { id: "health", label: "系统健康与备份", desc: "三库状态、全量哈希链核验与在线热备份" },
];

const EXECUTOR_KIND_LABEL: Readonly<Record<string, string>> = {
  cli_codex: "Codex CLI",
  cli_claude: "Claude Code CLI",
  cli_kimi: "Kimi CLI",
  cli_custom: "自定义 CLI",
  channel_webhook: "外发通道（Layer 5/6）",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SettingsPage(props: {
  readonly health: HealthDto | null;
  readonly doctor: DoctorDto | null;
  readonly themeMode: ThemeMode;
  readonly onThemeModeChange: (mode: ThemeMode) => void;
  readonly verifyingChain: boolean;
  readonly onVerifyChain: () => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const [group, setGroup] = useState<SettingsGroupId>("executors");
  const [data, setData] = useState<SettingsOverviewDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Budget form
  const [budgetScope, setBudgetScope] = useState("global");
  const [budgetLimit, setBudgetLimit] = useState("8");

  // New decider form
  const [decKind, setDecKind] = useState("judge");
  const [decTier, setDecTier] = useState("standard");
  const [decRef, setDecRef] = useState("model:deepseek-chat");

  // New executor form
  const [execName, setExecName] = useState("");
  const [execKind, setExecKind] = useState<ExecutorDto["kind"]>("cli_custom");
  const [execCmd, setExecCmd] = useState("");

  // Policy tester form
  const [testActorKind, setTestActorKind] = useState<"human" | "bot" | "worker" | "panel">("bot");
  const [testActorId, setTestActorId] = useState("bot_test");
  const [testCap, setTestCap] = useState("executor.outbound");
  const [testResult, setTestResult] = useState<{
    readonly allowed: boolean;
    readonly layer: string;
    readonly reason: string;
  } | null>(null);

  // New policy form
  const [polSubjectKind, setPolSubjectKind] = useState<"bot" | "worker" | "panel" | "plugin">("bot");
  const [polSubjectId, setPolSubjectId] = useState("*");
  const [polCap, setPolCap] = useState("executor.dispatch");
  const [polEffect, setPolEffect] = useState<"allow" | "deny">("allow");
  const [polReason, setPolReason] = useState("");

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await fetchSuperfish<SettingsOverviewDto>("/settings/overview");
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      setLoading(false);
      return;
    }
    setData(res.data);
    const globalBudget = res.data.budgets.find((b) => b.scope === "global");
    if (globalBudget) setBudgetLimit(String(globalBudget.limitUnits));
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const savePrefs = async (patch: Partial<SettingsOverviewDto["prefs"]>): Promise<void> => {
    setBusyKey("prefs");
    const res = await fetchSuperfish<{ readonly saved: boolean }>("/settings/prefs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...patch, actor: "owner" }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    if (patch.themeMode) props.onThemeModeChange(patch.themeMode);
    setNotice("偏好设置已保存到本地控制库。");
    await loadSettings();
  };

  const saveBudget = async (): Promise<void> => {
    setBusyKey("budget");
    const res = await fetchSuperfish("/settings/budget", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: budgetScope, limitUnits: Number(budgetLimit) || 0, actor: "owner" }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(`预算范围「${budgetScope}」已更新为 ${Number(budgetLimit) || 0} 单位。`);
    await loadSettings();
  };

  const addDecider = async (): Promise<void> => {
    if (!decRef.trim()) return;
    setBusyKey("decider");
    const res = await fetchSuperfish("/settings/deciders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: decKind,
        tierTag: decTier,
        targetKind: decRef.startsWith("impl:") ? "impl" : "model",
        targetRef: decRef.trim(),
        enabled: true,
        actor: "owner",
      }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice("决策模型条目已保存。");
    await loadSettings();
  };

  const applyFlagshipPreset = async (): Promise<void> => {
    setBusyKey("preset");
    setNotice(null);
    const res = await fetchSuperfish<{
      readonly botName: string;
      readonly functionId: string;
      readonly executorsSeeded: number;
    }>("/flagship/apply-preset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "owner" }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(
      `旗舰主脑预设已应用：主脑「${res.data.botName}」已挂载并发布 Super Agent PM 职能，新增预置执行器 ${res.data.executorsSeeded} 项。`,
    );
    await loadSettings();
    props.onOverviewChanged?.();
  };

  const probeExecutor = async (executorId: string): Promise<void> => {
    setBusyKey(`probe:${executorId}`);
    const res = await fetchSuperfish<{ readonly status: string; readonly detail: string }>(
      `/executors/${encodeURIComponent(executorId)}/probe`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(`探测结果（${res.data.status}）：${res.data.detail}`);
    await loadSettings();
  };

  const addExecutor = async (): Promise<void> => {
    if (!execName.trim()) return;
    setBusyKey("addExec");
    const res = await fetchSuperfish("/executors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: execKind,
        name: execName.trim(),
        command: execCmd.trim(),
        cwdPolicy: execKind === "channel_webhook" ? "readonly" : "project_root",
        capabilityTier: execKind === "channel_webhook" ? "remote" : "local",
        enabled: execKind !== "channel_webhook",
        actor: "owner",
      }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setExecName("");
    setExecCmd("");
    setNotice("执行器配置已保存。");
    await loadSettings();
    props.onOverviewChanged?.();
  };

  const evaluatePolicyTest = async (): Promise<void> => {
    setBusyKey("evalPol");
    const res = await fetchSuperfish<{ readonly allowed: boolean; readonly layer: string; readonly reason: string }>(
      "/policies/evaluate",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          actorKind: testActorKind,
          actorId: testActorId,
          capability: testCap,
          scopeKind: "global",
          scopeId: "*",
          writeAudit: true,
        }),
      },
    );
    setBusyKey(null);
    if (res.ok) {
      setTestResult(res.data);
      await loadSettings();
    }
  };

  const addPolicy = async (): Promise<void> => {
    if (!polSubjectId.trim() || !polCap.trim()) return;
    setBusyKey("addPol");
    const res = await fetchSuperfish("/policies", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subjectKind: polSubjectKind,
        subjectId: polSubjectId.trim(),
        capability: polCap.trim(),
        scopeKind: "global",
        scopeId: "*",
        effect: polEffect,
        reason: polReason.trim() || "设置页手动授权",
        actor: "owner",
      }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setPolReason("");
    setNotice("安全策略已生效并写入不可变审计日志。");
    await loadSettings();
  };

  const revokePolicy = async (policyId: string): Promise<void> => {
    setBusyKey(`rev:${policyId}`);
    const res = await fetchSuperfish(`/policies/${encodeURIComponent(policyId)}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "owner_revoked_from_settings", actor: "owner" }),
    });
    setBusyKey(null);
    if (res.ok) {
      setNotice("策略已吊销并留痕。");
      await loadSettings();
    }
  };

  const runHotBackup = async (): Promise<void> => {
    setBusyKey("backup");
    setNotice(null);
    const res = await fetchSuperfish<BackupManifestDto>("/backup/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "owner" }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    const total = res.data.files.reduce((s, f) => s + f.sizeBytes, 0);
    setNotice(`三库在线热备份已完成：${res.data.backupId}（共 ${res.data.files.length} 个库，${formatBytes(total)}，已生成 SHA-256 校验清单）。`);
    await loadSettings();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <SectionHeader
        title="设置"
        subtitle="集中管理后台复盘预算、对外 CLI 执行器与旗舰主脑预设、人机轻触点偏好、6 层安全策略与三库在线热备份。"
      />

      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void loadSettings()} />}
      {notice && (
        <div
          className="sf-card"
          style={{
            borderColor: "var(--sf-ok)",
            background: "var(--sf-ok-soft)",
            fontSize: 13,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 10,
          }}
        >
          <span>{notice}</span>
          <button type="button" className="sf-btn" onClick={() => setNotice(null)}>
            关闭
          </button>
        </div>
      )}

      <div className="sf-split">
        {/* Left Navigation Groups */}
        <aside className="sf-card" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 4 }}>
          {GROUPS.map((g) => (
            <button
              key={g.id}
              type="button"
              className="sf-list-item"
              data-active={group === g.id ? "true" : "false"}
              onClick={() => setGroup(g.id)}
            >
              <strong style={{ fontSize: 13.5 }}>{g.label}</strong>
              <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>{g.desc}</span>
            </button>
          ))}
        </aside>

        {/* Right Detail Workspace */}
        <section style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {/* 1. Models & Budget */}
          {group === "models" && (
            <>
              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <strong style={{ fontSize: 14.5 }}>后台 AI 复盘预算上限</strong>
                <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
                  控制后台 Judge / 复盘任务在单周期内的最大消耗单位；超预算任务会自动进入安全暂停（parked），绝不静默超支。
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <input
                    className="sf-input"
                    style={{ width: 160 }}
                    value={budgetScope}
                    onChange={(e) => setBudgetScope(e.target.value)}
                    placeholder="范围（global）"
                  />
                  <input
                    className="sf-input"
                    type="number"
                    min={0}
                    style={{ width: 120 }}
                    value={budgetLimit}
                    onChange={(e) => setBudgetLimit(e.target.value)}
                  />
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyKey === "budget"}
                    onClick={() => void saveBudget()}
                  >
                    保存预算上限
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                  {(data?.budgets ?? []).map((b) => (
                    <Badge key={b.scope} tone="accent">
                      {b.scope}：{b.limitUnits} 单位
                    </Badge>
                  ))}
                </div>
              </div>

              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <strong style={{ fontSize: 14.5 }}>决策模型路由（Deciders）</strong>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <input
                    className="sf-input"
                    style={{ width: 120 }}
                    value={decKind}
                    onChange={(e) => setDecKind(e.target.value)}
                    placeholder="类型（judge）"
                  />
                  <input
                    className="sf-input"
                    style={{ width: 120 }}
                    value={decTier}
                    onChange={(e) => setDecTier(e.target.value)}
                    placeholder="档位（standard）"
                  />
                  <input
                    className="sf-input"
                    style={{ flex: 1, minWidth: 180 }}
                    value={decRef}
                    onChange={(e) => setDecRef(e.target.value)}
                    placeholder="model:deepseek-chat 或 impl:builtin"
                  />
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyKey === "decider"}
                    onClick={() => void addDecider()}
                  >
                    添加 / 更新
                  </button>
                </div>
                {(data?.deciders ?? []).length === 0 ? (
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    当前尚未指定自定义模型，后台复盘默认跟随 DSH 宿主主模型。
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {data!.deciders.map((d) => (
                      <div
                        key={d.deciderId}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          padding: "8px 10px",
                          borderRadius: 8,
                          background: "var(--sf-surface-subtle)",
                          fontSize: 12.5,
                        }}
                      >
                        <span>
                          <strong>{d.kind}</strong> · {d.tierTag} → <span className="sf-mono">{d.targetRef}</span>
                        </span>
                        <Badge tone={d.enabled ? "ok" : "neutral"}>{d.enabled ? "启用" : "停用"}</Badge>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {/* 2. External Executors & Flagship Preset */}
          {group === "executors" && (
            <>
              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                  <div>
                    <strong style={{ fontSize: 14.5 }}>旗舰默认主脑预设（超级肥鱼 × Super Agent PM）</strong>
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", marginTop: 2 }}>
                      一键将「Super Agent PM」总控职能发布并挂载到旗舰主脑「超级肥鱼」，同时预置 Codex / Claude Code / Kimi CLI 与 Layer 5/6 外发通道。
                    </div>
                  </div>
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyKey === "preset"}
                    onClick={() => void applyFlagshipPreset()}
                  >
                    {busyKey === "preset" ? "应用中…" : "应用旗舰主脑预设"}
                  </button>
                </div>
              </div>

              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <strong style={{ fontSize: 14.5 }}>对外执行器与指挥列表</strong>
                {(data?.executors ?? []).length === 0 ? (
                  <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                    尚未配置外部执行器；可点击上方「应用旗舰主脑预设」一键初始化 Codex / Claude Code / Kimi CLI，或在下方手动新增。
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {data!.executors.map((ex) => (
                      <div
                        key={ex.executorId}
                        style={{
                          padding: "10px 12px",
                          borderRadius: 9,
                          border: "1px solid var(--sf-border)",
                          background: "var(--sf-surface-subtle)",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: 10,
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <strong style={{ fontSize: 13.5 }}>{ex.name}</strong>
                            <Badge tone="neutral">{EXECUTOR_KIND_LABEL[ex.kind] ?? ex.kind}</Badge>
                            <Badge
                              tone={
                                ex.lastProbeStatus === "ready"
                                  ? "ok"
                                  : ex.lastProbeStatus === "unavailable"
                                    ? "warn"
                                    : "neutral"
                              }
                            >
                              {ex.lastProbeStatus === "ready"
                                ? "已就绪"
                                : ex.lastProbeStatus === "unavailable"
                                  ? "未检出/关闭"
                                  : "未探测"}
                            </Badge>
                            {(ex.kind === "channel_webhook" || ex.capabilityTier === "remote") && (
                              <Badge tone="warn">Layer 5/6 人门保护</Badge>
                            )}
                          </div>
                          <div className="sf-mono" style={{ color: "var(--sf-ink-2)" }}>
                            {ex.command || "（未配置命令/URL）"} · cwd={ex.cwdPolicy} · tier={ex.capabilityTier}
                          </div>
                          {ex.lastProbeDetail && (
                            <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>{ex.lastProbeDetail}</div>
                          )}
                        </div>
                        <button
                          type="button"
                          className="sf-btn"
                          disabled={busyKey === `probe:${ex.executorId}`}
                          onClick={() => void probeExecutor(ex.executorId)}
                        >
                          {busyKey === `probe:${ex.executorId}` ? "探测中…" : "探测可用性"}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                  <strong style={{ fontSize: 13 }}>新增执行器</strong>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <select
                      className="sf-select"
                      value={execKind}
                      onChange={(e) => setExecKind(e.target.value as ExecutorDto["kind"])}
                    >
                      <option value="cli_codex">Codex CLI</option>
                      <option value="cli_claude">Claude Code CLI</option>
                      <option value="cli_kimi">Kimi CLI</option>
                      <option value="cli_custom">自定义本地 CLI</option>
                      <option value="channel_webhook">外发 Webhook 通道</option>
                    </select>
                    <input
                      className="sf-input"
                      style={{ flex: 1, minWidth: 140 }}
                      value={execName}
                      onChange={(e) => setExecName(e.target.value)}
                      placeholder="显示名称"
                    />
                    <input
                      className="sf-input"
                      style={{ flex: 1, minWidth: 160 }}
                      value={execCmd}
                      onChange={(e) => setExecCmd(e.target.value)}
                      placeholder={execKind === "channel_webhook" ? "https://..." : "可执行文件名（如 codex）"}
                    />
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      disabled={busyKey === "addExec" || !execName.trim()}
                      onClick={() => void addExecutor()}
                    >
                      新增
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* 3. Appearance & Light Touchpoints */}
          {group === "prefs" && (
            <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
                <div>
                  <strong style={{ fontSize: 14 }}>界面主题</strong>
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    默认实时同步 DSH 宿主的明暗主题切换（无硬编码色值冲突）。
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  {(["auto", "light", "dark"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`sf-btn ${props.themeMode === m ? "sf-btn-primary" : ""}`}
                      onClick={() => void savePrefs({ themeMode: m })}
                    >
                      {m === "auto" ? "跟随宿主" : m === "light" ? "浅色" : "深色"}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 14, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <strong style={{ fontSize: 14 }}>静默免打扰模式</strong>
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    开启后仅保留左侧导航角标，减少对话内主动提醒。
                  </div>
                </div>
                <button
                  type="button"
                  className={`sf-btn ${data?.prefs.quietMode ? "sf-btn-primary" : ""}`}
                  disabled={busyKey === "prefs"}
                  onClick={() => void savePrefs({ quietMode: !data?.prefs.quietMode })}
                >
                  {data?.prefs.quietMode ? "已开启" : "已关闭"}
                </button>
              </div>

              <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 14, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <strong style={{ fontSize: 14 }}>常规偏好问题自动代答（DSH 提问拦截钩子）</strong>
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    默认关闭。开启后，仅当存在您已采纳且允许 AI 可见的「个人偏好/长期规则」明确命中时才透明代答，否则原样交给您确认。
                  </div>
                </div>
                <button
                  type="button"
                  className={`sf-btn ${data?.prefs.autoAnswerQuestions ? "sf-btn-primary" : ""}`}
                  disabled={busyKey === "prefs"}
                  onClick={() => void savePrefs({ autoAnswerQuestions: !data?.prefs.autoAnswerQuestions })}
                >
                  {data?.prefs.autoAnswerQuestions ? "已开启" : "默认关闭"}
                </button>
              </div>
            </div>
          )}

          {/* 4. Security Policies & Audit */}
          {group === "security" && (
            <>
              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <strong style={{ fontSize: 14.5 }}>6 层策略实时试算器（含 Layer 5/6 外发人门与防伪造身份拦截）</strong>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <select
                    className="sf-select"
                    value={testActorKind}
                    onChange={(e) => setTestActorKind(e.target.value as "human" | "bot" | "worker" | "panel")}
                  >
                    <option value="bot">bot</option>
                    <option value="worker">worker</option>
                    <option value="panel">panel</option>
                    <option value="human">human</option>
                  </select>
                  <input
                    className="sf-input"
                    style={{ width: 150 }}
                    value={testActorId}
                    onChange={(e) => setTestActorId(e.target.value)}
                    placeholder="调用方 ID"
                  />
                  <input
                    className="sf-input"
                    style={{ flex: 1, minWidth: 160 }}
                    value={testCap}
                    onChange={(e) => setTestCap(e.target.value)}
                    placeholder="能力（如 executor.outbound / project.read）"
                  />
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyKey === "evalPol"}
                    onClick={() => void evaluatePolicyTest()}
                  >
                    立即校验
                  </button>
                </div>
                {testResult && (
                  <div
                    style={{
                      padding: "8px 12px",
                      borderRadius: 8,
                      background: testResult.allowed ? "var(--sf-ok-soft)" : "var(--sf-danger-soft)",
                      fontSize: 12.5,
                    }}
                  >
                    <strong>{testResult.allowed ? "ALLOW 通过" : "DENY 拒绝"}</strong> · [{testResult.layer}] {testResult.reason}
                  </div>
                )}
              </div>

              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <strong style={{ fontSize: 14.5 }}>现役安全策略（{data?.policies.length ?? 0} 条）</strong>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <select
                    className="sf-select"
                    value={polSubjectKind}
                    onChange={(e) => setPolSubjectKind(e.target.value as "bot" | "worker" | "panel" | "plugin")}
                  >
                    <option value="bot">bot</option>
                    <option value="worker">worker</option>
                    <option value="panel">panel</option>
                    <option value="plugin">plugin</option>
                  </select>
                  <input className="sf-input" style={{ width: 120 }} value={polSubjectId} onChange={(e) => setPolSubjectId(e.target.value)} placeholder="subjectId (*)" />
                  <input className="sf-input" style={{ width: 150 }} value={polCap} onChange={(e) => setPolCap(e.target.value)} placeholder="capability" />
                  <select className="sf-select" value={polEffect} onChange={(e) => setPolEffect(e.target.value as "allow" | "deny")}>
                    <option value="allow">allow</option>
                    <option value="deny">deny</option>
                  </select>
                  <input className="sf-input" style={{ flex: 1, minWidth: 120 }} value={polReason} onChange={(e) => setPolReason(e.target.value)} placeholder="原因说明" />
                  <button type="button" className="sf-btn sf-btn-primary" disabled={busyKey === "addPol"} onClick={() => void addPolicy()}>
                    添加策略
                  </button>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 260, overflowY: "auto" }}>
                  {(data?.policies ?? []).map((p) => (
                    <div
                      key={p.policyId}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 8,
                        padding: "7px 10px",
                        borderRadius: 7,
                        background: "var(--sf-surface-subtle)",
                        opacity: p.revokedAt ? 0.55 : 1,
                        fontSize: 12.5,
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <Badge tone={p.effect === "allow" ? "ok" : "danger"}>{p.effect}</Badge>
                          <span className="sf-mono">{p.subjectKind}:{p.subjectId}</span>
                          <span>→</span>
                          <strong className="sf-mono">{p.capability}</strong>
                          <span style={{ color: "var(--sf-ink-3)" }}>({p.scopeKind}/{p.scopeId})</span>
                        </div>
                        {p.reason && <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>{p.reason}</span>}
                      </div>
                      {p.revokedAt ? (
                        <Badge tone="neutral">已吊销</Badge>
                      ) : (
                        <button
                          type="button"
                          className="sf-btn"
                          disabled={busyKey === `rev:${p.policyId}`}
                          onClick={() => void revokePolicy(p.policyId)}
                        >
                          吊销
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <strong style={{ fontSize: 14.5 }}>最近不可变审计轨迹（{data?.audits.length ?? 0} 条）</strong>
                <div style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 220, overflowY: "auto" }}>
                  {(data?.audits ?? []).slice(0, 20).map((a) => (
                    <div
                      key={a.auditId}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 8,
                        fontSize: 12,
                        padding: "5px 8px",
                        borderRadius: 6,
                        background: "var(--sf-surface-subtle)",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <Badge tone={a.decision === "allow" ? "ok" : "danger"}>{a.decision}</Badge>
                        <span className="sf-mono">{a.actorKind}:{a.actorId}</span>
                        <strong>{a.action}</strong>
                        <span style={{ color: "var(--sf-ink-3)" }}>{a.reason}</span>
                      </div>
                      <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>
                        {a.ts.slice(0, 19).replace("T", " ")}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}

          {/* 5. System Health & Online 3-DB Hot Backup */}
          {group === "health" && (
            <>
              <div className="sf-grid-3">
                {(["control", "memory", "corpus"] as const).map((dbKey) => {
                  const info = props.health?.databases[dbKey];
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
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>数据完整性与密码学核验</strong>
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      onClick={props.onVerifyChain}
                      disabled={props.verifyingChain}
                    >
                      {props.verifyingChain ? "核验全量事件链…" : "全量哈希链核验"}
                    </button>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13 }}>
                    <div>
                      哈希口径双向量：{" "}
                      <Badge tone={props.doctor?.hashCaliber.ok ? "ok" : "danger"}>
                        {props.doctor?.hashCaliber.ok ? "通过（content + body v1）" : "未通过"}
                      </Badge>
                    </div>
                    <div>
                      事件哈希链：{" "}
                      <Badge tone={props.doctor?.eventChain.ok ? "ok" : "danger"}>
                        {props.doctor?.eventChain.verified
                          ? `${props.doctor.eventChain.verified}/${props.doctor.eventChain.total} 全部通过`
                          : `共 ${props.doctor?.eventChain.total ?? 0} 条（点击右侧执行全量校验）`}
                      </Badge>
                    </div>
                    <div>
                      ETL 迁移回执：{" "}
                      <Badge tone={props.doctor?.etlReceiptPresent ? "ok" : "neutral"}>
                        {props.doctor?.etlReceiptPresent ? "已归档 etl-receipt.json" : "新建数据目录"}
                      </Badge>
                    </div>
                    <div className="sf-mono" style={{ color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                      数据目录：{props.health?.dataDir ?? "—"}
                    </div>
                  </div>
                </div>

                <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>三库在线热备份（sqlite.backup）</strong>
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      disabled={busyKey === "backup"}
                      onClick={() => void runHotBackup()}
                    >
                      {busyKey === "backup" ? "热备份中…" : "立即执行在线热备份"}
                    </button>
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
                    不停机原子快照 `control / memory / corpus` 三库，并生成 SHA-256 校验清单。
                  </div>
                  {(data?.backups ?? []).length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>暂无历史热备份快照。</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 150, overflowY: "auto" }}>
                      {data!.backups.slice(0, 6).map((b) => (
                        <div
                          key={b.backupId}
                          style={{
                            padding: "6px 9px",
                            borderRadius: 7,
                            background: "var(--sf-surface-subtle)",
                            fontSize: 12,
                            display: "flex",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          <span className="sf-mono">{b.backupId}</span>
                          <span style={{ color: "var(--sf-ink-3)" }}>
                            {b.files.length} 库 · {formatBytes(b.files.reduce((s, f) => s + f.sizeBytes, 0))}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong style={{ fontSize: 14 }}>DSH 0.3.0 宿主服务探测</strong>
                  <Badge tone={props.health?.toolsProbe.state === "ok" ? "ok" : "warn"}>
                    工具注册表：{props.health?.toolsProbe.state === "ok" ? `${props.health.toolsProbe.count} 个工具` : props.health?.toolsProbe.state ?? "—"}
                  </Badge>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {(props.health?.hostServices ?? []).map((svc) => (
                    <Badge key={svc.name} tone={svc.present ? "ok" : "neutral"}>
                      <StatusDot tone={svc.present ? "ok" : "neutral"} />
                      <span>{svc.name}</span>
                    </Badge>
                  ))}
                </div>
              </div>
            </>
          )}

          {loading && !data && (
            <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>正在加载设置项…</div>
          )}
        </section>
      </div>
    </div>
  );
}
