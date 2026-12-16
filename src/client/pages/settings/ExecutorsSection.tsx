import { BusyLabel } from "../../components/BusyLabel.tsx";
/**
 * Settings Group 2: External Executors & Flagship Preset (`src/client/pages/settings/ExecutorsSection.tsx`).
 */
import { useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type ExecutorDispatchResultDto,
  type ExecutorDto,
} from "../../api.ts";
import { Badge, InlineConfirmButton } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import {
  EXECUTOR_CWD_POLICY_ZH,
  EXECUTOR_KIND_LABEL,
  EXECUTOR_PROBE_STATUS_META,
} from "../../i18n-labels.ts";

const EXECUTOR_KIND_OPTIONS: readonly SfSelectOption<ExecutorDto["kind"]>[] = [
  { value: "cli_codex", label: "Codex 命令行执行器" },
  { value: "cli_claude", label: "Claude Code 命令行执行器" },
  { value: "cli_kimi", label: "Kimi 命令行执行器" },
  { value: "cli_custom", label: "自定义本地命令执行器" },
  { value: "channel_webhook", label: "对外消息通道（需人工审批）" },
];

export interface ExecutorsSectionProps {
  readonly executors: readonly ExecutorDto[];
  readonly onReload: () => Promise<void>;
  readonly onOverviewChanged?: () => void;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function ExecutorsSection(props: ExecutorsSectionProps): ReactNode {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [execName, setExecName] = useState("");
  const [execKind, setExecKind] = useState<ExecutorDto["kind"]>("cli_custom");
  const [execCmd, setExecCmd] = useState("");
  const [confirmDeleteExecId, setConfirmDeleteExecId] = useState<string | null>(null);
  const [dryRunResultByExec, setDryRunResultByExec] = useState<
    Readonly<Record<string, { readonly ok: boolean; readonly text: string }>>
  >({});

  const applyFlagshipPreset = async (): Promise<void> => {
    setBusyKey("preset");
    props.onNotice(null);
    props.onError(null);
    const res = await fetchSuperfish<{
      readonly botName: string;
      readonly functionId: string;
      readonly executorsSeeded: number;
    }>("/flagship/apply-preset", jsonRequestInit({ actor: "owner" }));
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    props.onNotice(
      `旗舰主脑预设已应用：「${res.data.botName}」已挂载并上线 Super Agent PM 职能，新增预置执行器 ${res.data.executorsSeeded} 项。`,
    );
    await props.onReload();
    props.onOverviewChanged?.();
  };

  const probeExecutor = async (executorId: string): Promise<void> => {
    setBusyKey(`probe:${executorId}`);
    props.onError(null);
    const res = await fetchSuperfish<{ readonly status: string; readonly detail: string }>(
      `/executors/${encodeURIComponent(executorId)}/probe`,
      jsonRequestInit({}),
    );
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    props.onNotice(`探测结果（${res.data.status === "ready" ? "已就绪" : "不可用"}）：${res.data.detail}`);
    await props.onReload();
  };

  const dryRunExecutor = async (ex: ExecutorDto): Promise<void> => {
    setBusyKey(`dryrun:${ex.executorId}`);
    props.onError(null);
    const res = await fetchSuperfish<ExecutorDispatchResultDto>(
      `/executors/${encodeURIComponent(ex.executorId)}/dispatch`,
      jsonRequestInit({
        dryRun: true,
        actorKind: "human",
        actor: "owner",
        summary: `控制台策略干跑测试：${ex.name}`,
      }),
    );
    setBusyKey(null);
    if (res.ok) {
      const msg = res.data.message || "干跑校验通过，当前策略允许调度";
      setDryRunResultByExec((prev) => ({ ...prev, [ex.executorId]: { ok: true, text: `通过：${msg}` } }));
      props.onNotice(`「${ex.name}」策略干跑通过：${msg}`);
      await props.onReload();
      return;
    }
    const detail = res.detailData as ExecutorDispatchResultDto | undefined;
    const approvalHint = detail?.approvalId ? "（已生成待审批单，可在「进化」页高风险区独立确认）" : "";
    const text = `拦截（${res.code}）：${res.message}${approvalHint}`;
    setDryRunResultByExec((prev) => ({ ...prev, [ex.executorId]: { ok: false, text } }));
    props.onError({ code: res.code, message: `「${ex.name}」策略干跑未放行：${res.message}${approvalHint}` });
    await props.onReload();
  };

  const deleteExecutor = async (ex: ExecutorDto): Promise<void> => {
    setBusyKey(`delExec:${ex.executorId}`);
    props.onError(null);
    const res = await fetchSuperfish(`/executors/${encodeURIComponent(ex.executorId)}`, {
      method: "DELETE",
    });
    setBusyKey(null);
    setConfirmDeleteExecId(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    props.onNotice(`已删除外部执行器「${ex.name}」并记录审计。`);
    await props.onReload();
    props.onOverviewChanged?.();
  };

  const addExecutor = async (): Promise<void> => {
    if (!execName.trim()) return;
    setBusyKey("addExec");
    props.onError(null);
    const res = await fetchSuperfish(
      "/executors",
      jsonRequestInit({
        kind: execKind,
        name: execName.trim(),
        command: execCmd.trim(),
        cwdPolicy: execKind === "channel_webhook" ? "readonly" : "project_root",
        capabilityTier: execKind === "channel_webhook" ? "remote" : "local",
        enabled: execKind !== "channel_webhook",
        actor: "owner",
      }),
    );
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    setExecName("");
    setExecCmd("");
    props.onNotice("执行器配置已保存。");
    await props.onReload();
    props.onOverviewChanged?.();
  };

  return (
    <>
      <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <div>
            <strong style={{ fontSize: 15 }}>旗舰预设 · 超级肥鱼 × Super Agent PM</strong>
            <div style={{ fontSize: 13, color: "var(--sf-ink-2)", marginTop: 2 }}>
              一键将「Super Agent PM」总控职能发布并挂载到旗舰主脑「超级肥鱼」，同时预置 Codex / Claude Code / Kimi 执行器与外发审批通道。
            </div>
          </div>
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            disabled={busyKey === "preset"}
            onClick={() => void applyFlagshipPreset()}
          >
            <BusyLabel busy={busyKey === "preset"} pending="应用中…">应用旗舰主脑预设</BusyLabel>
          </button>
        </div>
      </div>

      <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <strong style={{ fontSize: 15 }}>执行器列表</strong>
        {props.executors.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            尚未配置外部执行器；可点击上方「应用旗舰主脑预设」一键初始化，或在下方手动新增。
          </div>
        ) : (
          <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 320 }}>
            {props.executors.map((ex) => {
              const dryRes = dryRunResultByExec[ex.executorId];
              const probeMeta = EXECUTOR_PROBE_STATUS_META[ex.lastProbeStatus] ?? EXECUTOR_PROBE_STATUS_META.unknown!;
              return (
                <div
                  key={ex.executorId}
                  style={{
                    padding: "10px 12px",
                    borderRadius: 9,
                    border: "1px solid var(--sf-border)",
                    background: "var(--sf-surface-subtle)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <strong style={{ fontSize: 13 }}>{ex.name}</strong>
                        <Badge tone="neutral">{EXECUTOR_KIND_LABEL[ex.kind] ?? ex.kind}</Badge>
                        <Badge tone={probeMeta.tone}>{probeMeta.label}</Badge>
                        {(ex.kind === "channel_webhook" || ex.capabilityTier === "remote") && (
                          <Badge tone="warn">外发人工审批保护</Badge>
                        )}
                      </div>
                      <div style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
                        命令：{ex.command || "（未配置）"} · 工作目录策略：
                        {EXECUTOR_CWD_POLICY_ZH[ex.cwdPolicy] ?? ex.cwdPolicy}
                      </div>
                      {ex.lastProbeDetail && (
                        <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>{ex.lastProbeDetail}</div>
                      )}
                    </div>

                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", flexShrink: 0 }}>
                      <button
                        type="button"
                        className="sf-btn"
                        disabled={busyKey === `probe:${ex.executorId}`}
                        onClick={() => void probeExecutor(ex.executorId)}
                      >
                        <BusyLabel busy={busyKey === `probe:${ex.executorId}`} pending="探测中…">探测可用性</BusyLabel>
                      </button>
                      <button
                        type="button"
                        className="sf-btn"
                        disabled={busyKey === `dryrun:${ex.executorId}`}
                        onClick={() => void dryRunExecutor(ex)}
                        title="不实际执行命令，仅演练 6 层权限与人工审批门"
                      >
                        <BusyLabel busy={busyKey === `dryrun:${ex.executorId}`} pending="测试中…">策略干跑测试</BusyLabel>
                      </button>
                      <InlineConfirmButton
                        label="删除"
                        confirmLabel="确认删除"
                        busyLabel="删除中…"
                        busy={busyKey === `delExec:${ex.executorId}`}
                        confirming={confirmDeleteExecId === ex.executorId}
                        onConfirmingChange={(next) => setConfirmDeleteExecId(next ? ex.executorId : null)}
                        onConfirm={() => deleteExecutor(ex)}
                      />
                    </div>
                  </div>

                  {dryRes && (
                    <div
                      style={{
                        fontSize: 13,
                        padding: "5px 9px",
                        borderRadius: 6,
                        background: dryRes.ok ? "var(--sf-ok-soft)" : "var(--sf-warn-soft)",
                        border: `1px solid ${dryRes.ok ? "var(--sf-ok-border)" : "var(--sf-warn-border)"}`,
                        color: dryRes.ok ? "var(--sf-ok)" : "var(--sf-warn)",
                      }}
                    >
                      策略干跑结果：{dryRes.text}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <details className="sf-config-extra">
          <summary>新增执行器</summary>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <SfSelect
              ariaLabel="执行器类型"
              value={execKind}
              options={EXECUTOR_KIND_OPTIONS}
              onChange={setExecKind}
              style={{ minWidth: 200 }}
            />
            <input
              className="sf-input"
              style={{ flex: 1, minWidth: 130 }}
              value={execName}
              onChange={(e) => setExecName(e.target.value)}
              placeholder="显示名称"
            />
            <input
              className="sf-input"
              style={{ flex: 1, minWidth: 160 }}
              value={execCmd}
              onChange={(e) => setExecCmd(e.target.value)}
              placeholder={execKind === "channel_webhook" ? "外部 Webhook 地址 (https://...)" : "本地可执行文件名（如 codex）"}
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
        </details>
      </div>
    </>
  );
}
