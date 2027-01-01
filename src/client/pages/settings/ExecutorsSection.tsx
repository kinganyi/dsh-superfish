/**
 * 设置 · 外部执行器与默认预设（`src/client/pages/settings/ExecutorsSection.tsx`）。
 */
import { useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type ExecutorDispatchResultDto,
  type ExecutorDto,
} from "../../api.ts";
import { Badge, InlineConfirmButton } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/ui/SfSelect.tsx";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfInput } from "../../components/ui/SfInput.tsx";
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
  { value: "channel_webhook", label: "对外消息通道", hint: "外发需审批" },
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
      `默认预设已应用，新增 ${res.data.executorsSeeded} 个执行器。`,
    );
    await props.onReload();
    props.onOverviewChanged?.();
  };

  const probeExecutor = async (ex: ExecutorDto): Promise<void> => {
    setBusyKey(`probe:${ex.executorId}`);
    props.onError(null);
    const res = await fetchSuperfish<{ readonly status: string; readonly detail: string }>(
      `/executors/${encodeURIComponent(ex.executorId)}/probe`,
      jsonRequestInit({}),
    );
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    props.onNotice(
      res.data.status === "ready" ? `「${ex.name}」连接正常。` : `「${ex.name}」连接不可用。`,
    );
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
        summary: `权限模拟测试：${ex.name}`,
      }),
    );
    setBusyKey(null);
    if (res.ok) {
      const msg = "模拟测试通过，当前规则允许调度。";
      setDryRunResultByExec((prev) => ({ ...prev, [ex.executorId]: { ok: true, text: msg } }));
      props.onNotice(`「${ex.name}」模拟测试通过。`);
      await props.onReload();
      return;
    }
    const detail = res.detailData as ExecutorDispatchResultDto | undefined;
    const approvalHint = detail?.approvalId ? "已生成待审批单，请前往「进化」页处理。" : "";
    const text = `未通过：${res.message}${approvalHint ? ` ${approvalHint}` : ""}`;
    setDryRunResultByExec((prev) => ({ ...prev, [ex.executorId]: { ok: false, text } }));
    props.onError({
      code: res.code,
      message: `「${ex.name}」模拟测试未通过：${res.message}${approvalHint ? ` ${approvalHint}` : ""}`,
    });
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
    props.onNotice(`已删除执行器「${ex.name}」。`);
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
      <div data-setting-anchor="exec-preset" className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <div>
            <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>推荐默认预设</strong>
            <div style={{ fontSize: "var(--sf-font-body, 15px)", lineHeight: "var(--sf-leading-body, 22px)", color: "var(--sf-ink-2)", marginTop: 4 }}>
              为默认 BOT「超级肥鱼」启用总控职能，并预置常用执行器与外发通道。
            </div>
          </div>
          <SfButton
            variant="primary"
            loading={busyKey === "preset"}
            disabled={busyKey === "preset"}
            onClick={() => void applyFlagshipPreset()}
          >
            {busyKey === "preset" ? "应用中…" : "应用默认预设"}
          </SfButton>
        </div>
      </div>

      <div data-setting-anchor="exec-list" className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <strong style={{ fontSize: "var(--sf-font-title, 18px)" }}>执行器列表</strong>
        <div data-setting-anchor="exec-permission" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {props.executors.length === 0 ? (
          <div style={{ fontSize: "var(--sf-font-body, 15px)", lineHeight: "var(--sf-leading-body, 22px)", color: "var(--sf-ink-2)" }}>
            尚未添加执行器。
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
                    padding: 12,
                    borderRadius: 8,
                    border: "1px solid var(--sf-border)",
                    background: "var(--sf-surface-subtle)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>{ex.name}</strong>
                        <Badge tone="neutral">{EXECUTOR_KIND_LABEL[ex.kind] ?? ex.kind}</Badge>
                        <Badge tone={probeMeta.tone}>{probeMeta.label}</Badge>
                        {(ex.kind === "channel_webhook" || ex.capabilityTier === "remote") && (
                          <Badge tone="warn">外发需审批</Badge>
                        )}
                      </div>
                      <div style={{ fontSize: "var(--sf-font-body, 15px)", lineHeight: "var(--sf-leading-body, 22px)", color: "var(--sf-ink-2)" }}>
                        命令：{ex.command || "未配置"} · 工作目录：
                        {EXECUTOR_CWD_POLICY_ZH[ex.cwdPolicy] ?? ex.cwdPolicy}
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", flexShrink: 0 }}>
                      <SfButton
                        size="sm"
                        loading={busyKey === `probe:${ex.executorId}`}
                        disabled={busyKey === `probe:${ex.executorId}`}
                        onClick={() => void probeExecutor(ex)}
                      >
                        {busyKey === `probe:${ex.executorId}` ? "测试中…" : "测试连接"}
                      </SfButton>
                      <SfButton
                        size="sm"
                        loading={busyKey === `dryrun:${ex.executorId}`}
                        disabled={busyKey === `dryrun:${ex.executorId}`}
                        onClick={() => void dryRunExecutor(ex)}
                        title="仅检查权限与审批，不执行命令"
                      >
                        {busyKey === `dryrun:${ex.executorId}` ? "测试中…" : "权限模拟测试"}
                      </SfButton>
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
                        fontSize: "var(--sf-font-body, 15px)",
                        lineHeight: "var(--sf-leading-body, 22px)",
                        padding: "8px 12px",
                        borderRadius: 8,
                        background: dryRes.ok ? "var(--sf-ok-soft)" : "var(--sf-warn-soft)",
                        border: `1px solid ${dryRes.ok ? "var(--sf-ok-border)" : "var(--sf-warn-border)"}`,
                        color: dryRes.ok ? "var(--sf-ok)" : "var(--sf-warn)",
                      }}
                    >
                      模拟测试结果：{dryRes.text}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        </div>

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
            <SfInput
              style={{ flex: 1, minWidth: 130 }}
              value={execName}
              onChange={(e) => setExecName(e.target.value)}
              placeholder="执行器名称"
            />
            <SfInput
              style={{ flex: 1, minWidth: 160 }}
              value={execCmd}
              onChange={(e) => setExecCmd(e.target.value)}
              placeholder={execKind === "channel_webhook" ? "外部 Webhook 地址（https://...）" : "本地可执行文件名（如 codex）"}
            />
            <SfButton
              variant="primary"
              loading={busyKey === "addExec"}
              disabled={busyKey === "addExec" || !execName.trim()}
              onClick={() => void addExecutor()}
            >
              新增
            </SfButton>
          </div>
        </details>
      </div>
    </>
  );
}
