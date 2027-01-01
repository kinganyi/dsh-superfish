/**
 * `<RuntimePicker>` — device -> Agent -> model three-step linked picker.
 *
 * Reads `GET /runtime-options` when `options` is not supplied. Choosing a device filters the
 * Agent choices to the Agents installed on that device and switches to its first Agent.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import type { RuntimeOption, RuntimeSelection, RuntimeSourceKind } from "../surface-dsh/sample2-types.ts";
import { SAMPLE2_API_BASE, sample2FetchJson } from "../forward/sample2-client.ts";

export interface RuntimePickerProps {
  readonly value?: RuntimeSelection | null;
  readonly defaultValue?: RuntimeSelection;
  readonly onChange?: (next: RuntimeSelection) => void;
  readonly options?: readonly RuntimeOption[];
  readonly apiBase?: string;
  readonly source?: RuntimeSourceKind | string;
  readonly sourceLabel?: string;
  readonly compact?: boolean;
  readonly disabled?: boolean;
  readonly idPrefix?: string;
  readonly label?: string;
}

export function runtimeSourceText(source?: string, sourceLabel?: string): string {
  if (sourceLabel && sourceLabel.length > 0) return sourceLabel;
  if (source === "explicit") return "显式指定（覆盖伙伴默认偏好）";
  if (source === "peer_default") return "伙伴默认偏好";
  return "继承自会话设置";
}

export function normalizeRuntimeSelection(
  options: readonly RuntimeOption[],
  current?: RuntimeSelection | null,
): RuntimeSelection | null {
  if (!options || options.length === 0) return null;
  const device = options.find((d) => d.deviceId === current?.deviceId) ?? options[0];
  if (!device) return null;
  const agent = device.agents.find((a) => a.agentId === current?.agentId) ?? device.agents[0];
  if (!agent) return { deviceId: device.deviceId, agentId: "" };
  const model = current?.model && agent.models.includes(current.model) ? current.model : undefined;
  return { deviceId: device.deviceId, agentId: agent.agentId, ...(model ? { model } : {}) };
}

function sameSelection(a: RuntimeSelection | null, b: RuntimeSelection | null): boolean {
  return (
    (a?.deviceId ?? "") === (b?.deviceId ?? "") &&
    (a?.agentId ?? "") === (b?.agentId ?? "") &&
    (a?.model ?? "") === (b?.model ?? "")
  );
}

export function RuntimePicker(props: RuntimePickerProps): ReactElement {
  const autoId = useId();
  const prefix = (props.idPrefix ?? autoId).replace(/[^a-zA-Z0-9_-]/g, "");
  const [fetchedOptions, setFetchedOptions] = useState<readonly RuntimeOption[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [inner, setInner] = useState<RuntimeSelection | null>(props.value ?? props.defaultValue ?? null);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;

  const options = props.options ?? fetchedOptions;

  useEffect(() => {
    if (props.options) return;
    let cancelled = false;
    setLoadError(null);
    sample2FetchJson<{ options: RuntimeOption[] }>(`${props.apiBase ?? SAMPLE2_API_BASE}/runtime-options`)
      .then((data) => {
        if (cancelled) return;
        setFetchedOptions(Array.isArray(data?.options) ? data.options : []);
      })
      .catch(() => {
        if (!cancelled) setLoadError("运行位置选项读取失败");
      });
    return () => {
      cancelled = true;
    };
  }, [props.options, props.apiBase]);

  const effective = useMemo(
    () => normalizeRuntimeSelection(options, props.value ?? inner),
    [options, props.value, inner],
  );

  useEffect(() => {
    if (!effective) return;
    if (!sameSelection(inner, effective)) {
      setInner(effective);
      onChangeRef.current?.(effective);
    }
  }, [effective, inner]);

  const emit = (next: RuntimeSelection): void => {
    setInner(next);
    onChangeRef.current?.(next);
  };

  const device = options.find((d) => d.deviceId === effective?.deviceId) ?? options[0];
  const agent = device?.agents.find((a) => a.agentId === effective?.agentId) ?? device?.agents[0];
  const modelValue = effective?.model ?? "";
  const sourceText = runtimeSourceText(props.source, props.sourceLabel);

  const rowStyle: CSSProperties = props.compact
    ? { display: "flex", flexWrap: "wrap", alignItems: "flex-end", gap: 8 }
    : { display: "flex", flexDirection: "column", gap: 12 };

  const labelStyle: CSSProperties = {
    fontSize: 15,
    fontWeight: 500,
    lineHeight: "22px",
    color: "var(--sf-ink, var(--dsw-alias-label-primary))",
    display: "flex",
    flexDirection: "column",
    gap: 4,
    ...(props.compact ? { flex: "1 1 140px" } : {}),
  };
  const selectStyle: CSSProperties = { width: "100%", fontSize: 15, outline: "none" };

  return (
    <div data-testid="runtime-picker" style={rowStyle} aria-label={props.label ?? "在哪个设备和 Agent 上工作"}>
      <label style={labelStyle}>
        设备
        <select
          aria-label="设备"
          className="sf-input"
          style={selectStyle}
          id={`${prefix}-device`}
          data-testid="runtime-device-select"
          value={effective?.deviceId ?? ""}
          disabled={props.disabled}
          onChange={(event) => {
            const nextDevice = options.find((d) => d.deviceId === event.target.value);
            if (!nextDevice) return;
            const firstAgent = nextDevice.agents[0];
            emit({ deviceId: nextDevice.deviceId, agentId: firstAgent?.agentId ?? "" });
          }}
        >
          {options.map((d) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.deviceLabel}
            </option>
          ))}
        </select>
      </label>
      <label style={labelStyle}>
        Agent
        <select
          aria-label="Agent"
          className="sf-input"
          style={selectStyle}
          id={`${prefix}-agent`}
          data-testid="runtime-agent-select"
          value={effective?.agentId ?? ""}
          disabled={props.disabled || !device}
          onChange={(event) => {
            if (!device) return;
            emit({ deviceId: device.deviceId, agentId: event.target.value });
          }}
        >
          {(device?.agents ?? []).map((a) => (
            <option key={a.agentId} value={a.agentId}>
              {a.agentLabel}
            </option>
          ))}
        </select>
      </label>
      <label style={labelStyle}>
        模型
        <select
          aria-label="模型"
          className="sf-input"
          style={selectStyle}
          id={`${prefix}-model`}
          data-testid="runtime-model-select"
          value={modelValue}
          disabled={props.disabled || !agent}
          onChange={(event) => {
            if (!effective) return;
            const value = event.target.value;
            emit({ ...effective, ...(value ? { model: value } : { model: undefined }) });
          }}
        >
          <option value="">跟随该 Agent 默认（可改）</option>
          {(agent?.models ?? []).map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </label>
      <span data-testid="runtime-source-label" style={{ fontSize: 15, lineHeight: "22px", color: "var(--sf-ink-2, var(--dsw-alias-label-secondary, #40515d))" }}>
        {sourceText}
      </span>
      {loadError ? (
        <span data-testid="runtime-picker-error" style={{ fontSize: 15, lineHeight: "22px", color: "var(--sf-danger)" }}>
          {loadError}
        </span>
      ) : null}
    </div>
  );
}
