/**
 * `<QuickCreateBotModal>` — three-field in-place partner creation.
 *
 * Main surface: 伙伴名字 / 一句话职责 / RuntimePicker (device -> Agent -> model).
 * 工作目录、人格、职能挂载 live behind a collapsed "高级设置" disclosure.
 * Submitting uses one stable `clientRequestId` per open so retries never create twice.
 */
import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { RuntimePicker } from "../runtime-picker/RuntimePicker.tsx";
import type {
  BotRuntimeRow,
  QuickCreateSagaResult,
  QuickCreateStep,
  RuntimeOption,
  RuntimeSelection,
} from "../surface-dsh/sample2-types.ts";
import {
  SAMPLE2_API_BASE,
  makeSample2RequestId,
  sample2FetchJson,
  sample2PostJson,
} from "../forward/sample2-client.ts";

export interface QuickCreateBotModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly projectKey: string;
  readonly apiBase?: string;
  readonly initialOptions?: readonly RuntimeOption[];
  readonly pollIntervalMs?: number;
  readonly onCreated?: (bot: BotRuntimeRow) => void;
}

export const QUICK_CREATE_DEFAULT_STEPS: readonly QuickCreateStep[] = [
  { key: "create_profile", label: "建伙伴档案", state: "pending" },
  { key: "bind_session", label: "绑定/拉起会话", state: "pending" },
  { key: "join_roster", label: "加入项目花名册", state: "pending" },
];

export const QUICK_CREATE_STEP_STATE_TEXT: Record<string, string> = {
  pending: "待进行",
  running: "进行中",
  done: "已完成",
  failed: "未完成",
};

function stepStateColor(state: string): string {
  if (state === "done") return "#0f7350";
  if (state === "running") return "#1f4fd8";
  if (state === "failed") return "#b91c1c";
  return "#9ca3af";
}

export function QuickCreateBotModal(props: QuickCreateBotModalProps): ReactElement {
  const apiBase = props.apiBase ?? SAMPLE2_API_BASE;
  const [name, setName] = useState("");
  const [responsibility, setResponsibility] = useState("");
  const [selection, setSelection] = useState<RuntimeSelection | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saga, setSaga] = useState<QuickCreateSagaResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const requestIdRef = useRef<string>(makeSample2RequestId("qcb"));
  const busyRef = useRef(false);
  const notifiedRef = useRef<string | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (props.open && !wasOpenRef.current) {
      requestIdRef.current = makeSample2RequestId("qcb");
      setSaga(null);
      setError(null);
      setBusy(false);
      setStarted(false);
      setAdvancedOpen(false);
      notifiedRef.current = null;
    }
    wasOpenRef.current = props.open;
  }, [props.open]);

  // Poll `quick-create-status` while the Saga is still running.
  useEffect(() => {
    if (!props.open || !saga || saga.status !== "running") return;
    let cancelled = false;
    const query = new URLSearchParams();
    query.set("clientRequestId", requestIdRef.current);
    const timer = setTimeout(() => {
      sample2FetchJson<QuickCreateSagaResult>(
        `${apiBase}/bots/quick-create-status?${query.toString()}`,
      )
        .then((next) => {
          if (!cancelled) setSaga(next);
        })
        .catch(() => {
          if (!cancelled) setError("进度读取失败，请重试");
        });
    }, props.pollIntervalMs ?? 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [props.open, saga, apiBase, props.pollIntervalMs]);

  useEffect(() => {
    if (!saga || saga.status !== "succeeded" || !saga.bot) return;
    if (notifiedRef.current === requestIdRef.current) return;
    notifiedRef.current = requestIdRef.current;
    props.onCreated?.(saga.bot);
  }, [saga, props]);

  const handleCreate = async (): Promise<void> => {
    if (busyRef.current) return;
    if (name.trim().length === 0 || responsibility.trim().length === 0) {
      setError("请先填写伙伴名字和一句话职责");
      return;
    }
    if (!selection || !selection.deviceId || !selection.agentId) {
      setError("请先选择设备和 Agent");
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setStarted(true);
    setError(null);
    try {
      const body: Record<string, unknown> = {
        clientRequestId: requestIdRef.current,
        projectKey: props.projectKey,
        name: name.trim(),
        responsibility: responsibility.trim(),
        deviceId: selection.deviceId,
        agentId: selection.agentId,
      };
      if (selection.model) body.model = selection.model;
      const result = await sample2PostJson<QuickCreateSagaResult>(
        apiBase,
        "/bots/quick-create",
        body,
      );
      setSaga(result);
    } catch {
      setError("创建请求未成功，可再点一次重试");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const shownSteps: readonly QuickCreateStep[] =
    saga && saga.steps && saga.steps.length > 0 ? saga.steps : QUICK_CREATE_DEFAULT_STEPS;
  const succeeded = saga?.status === "succeeded";
  const failed = saga?.status === "failed" || (error !== null && saga === null);
  const errorText = saga?.error ?? error;

  return (
    <SfDialog
      open={props.open}
      title="就这个项目新建伙伴"
      onClose={() => props.onClose()}
      width={620}
      footer={
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" onClick={() => props.onClose()}>
            取消
          </button>
          <button
            type="button"
            data-testid="quick-create-submit"
            disabled={busy || succeeded}
            onClick={() => void handleCreate()}
          >
            创建并放到项目里
          </button>
        </div>
      }
    >
      <div data-testid="quick-create-main">
        <p style={{ marginTop: 0, color: "#6b7280", fontSize: 13 }}>
          只填 3 项，就能建好一个同项目伙伴。
        </p>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <label htmlFor="sf-qcb-name">伙伴名字</label>
          <input
            id="sf-qcb-name"
            data-testid="quick-create-name"
            aria-label="伙伴名字"
            value={name}
            placeholder="例如：海报设计师阿蓝"
            onChange={(event) => setName(event.target.value)}
          />
          <label htmlFor="sf-qcb-responsibility">一句话职责</label>
          <input
            id="sf-qcb-responsibility"
            data-testid="quick-create-responsibility"
            aria-label="一句话职责"
            value={responsibility}
            placeholder="例如：负责第 3 集宣传海报与封面图设计"
            onChange={(event) => setResponsibility(event.target.value)}
          />
          <span style={{ fontSize: 13, fontWeight: 600 }}>在哪个设备和 Agent 上工作</span>
          <RuntimePicker
            options={props.initialOptions}
            apiBase={apiBase}
            compact
            source="inherited"
            onChange={setSelection}
          />
        </div>

        <div style={{ marginTop: 12 }}>
          <button data-sf-cap="bot.create.advanced"
            type="button"
            data-testid="quick-create-advanced-toggle"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((prev) => !prev)}
          >
            高级设置（工作目录、人格、职能挂载）
          </button>
          {advancedOpen ? (
            <div data-testid="quick-create-advanced" style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
              <label htmlFor="sf-qcb-workdir">工作目录</label>
              <input id="sf-qcb-workdir" data-testid="quick-create-workdir" aria-label="工作目录" />
              <label htmlFor="sf-qcb-persona">人格</label>
              <input id="sf-qcb-persona" data-testid="quick-create-persona" aria-label="人格" />
              <label htmlFor="sf-qcb-functions">职能挂载</label>
              <input id="sf-qcb-functions" data-testid="quick-create-functions" aria-label="职能挂载" />
            </div>
          ) : null}
        </div>

        {started ? (
          <ol data-testid="quick-create-steps" style={{ listStyle: "none", padding: 0, marginTop: 14 }}>
            {shownSteps.map((step) => (
              <li
                key={step.key}
                data-testid={`quick-create-step-${step.key}`}
                data-state={step.state}
                style={{ display: "flex", alignItems: "center", gap: 8, color: stepStateColor(step.state) }}
              >
                <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 4, background: stepStateColor(step.state) }} />
                <span>{step.label}</span>
                <span>{QUICK_CREATE_STEP_STATE_TEXT[step.state] ?? step.state}</span>
              </li>
            ))}
          </ol>
        ) : null}

        {succeeded ? (
          <div data-testid="quick-create-success" style={{ marginTop: 10, color: "#0f7350" }}>
            {saga?.bot?.name ?? name} 已创建，已绑定到项目受管席位。
          </div>
        ) : null}
        {errorText || failed ? (
          <div data-testid="quick-create-error" style={{ marginTop: 10, color: "#b91c1c" }}>
            {errorText ?? "创建未完成，请重试"}
          </div>
        ) : null}
      </div>
    </SfDialog>
  );
}
