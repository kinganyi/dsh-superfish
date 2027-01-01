import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { SfLoading } from "../components/SfLoading.tsx";
import {
  fetchCompanionRuntimeConfig,
  saveCompanionRuntimeConfig,
  type CompanionRuntimeConfigLimitsDto,
  type CompanionRuntimeConfigSnapshotDto,
} from "./tool-capabilities-client.ts";

export const RUNTIME_CONFIG_TITLE = "SuperFish 运行配置";
export const RUNTIME_CONFIG_DEFAULT_TEXT =
  "Companion V2 默认关闭：同目录没有 companion-v2.json 时，宿主完全沿用旧路径。本区由主人填写并保存完整运行配置（enabled / attempt / context）；每次保存都要二次确认，严格校验不通过不会写入任何字节。";
export const RUNTIME_CONFIG_CONFIRM_TEXT =
  "确认保存 SuperFish 运行配置？保存后会按上面的数值重写 companion-v2.json；部分改动需要重启或重新加载 SuperFish 宿主后生效。";
export const RUNTIME_CONFIG_ENABLE_CONFIRM_TEXT =
  "确认保存并启用 Companion V2？启用后宿主启动时将走 Companion V2 运行时（attempt=true 时尝试执行，stream=true 时启用流式输出）；保存只写 companion-v2.json，需重启或重新加载 SuperFish 宿主后生效。";
export const RUNTIME_CONFIG_RELOAD_TEXT = "已保存的改动需要重启或重新加载 SuperFish 宿主后生效。";
export const RUNTIME_CONFIG_INVALID_TEXT =
  "当前 companion-v2.json 无效，已按 fail-closed 保持原样：本区不会覆盖或“修复”该文件。请手动修复或移除文件后重新读取。";
export const RUNTIME_CONFIG_TOOL_LOOP_NOTE = "在「对话工具循环（实验）」区单独配置，本区只读展示。";
export const RUNTIME_CONFIG_COUNTER_NOTE = "固定，只读：确定性 UTF-16 字符估算计数器，不是模型精确分词器。";

const STRICT_CONTROLS = /[\u0000-\u001F\u007F-\u009F\u061C\u202A-\u202E\u2066-\u2069]/u;

/** Fixed safe error copy for a failed runtime-config request (never raw server errors). */
export function companionRuntimeConfigErrorMessage(code?: string | null): string {
  switch (code) {
    case "RUNTIME_CONFIG_CONFIRM_REQUIRED":
      return "保存并启用 Companion V2 需要二次确认。";
    case "RUNTIME_CONFIG_UNAVAILABLE":
      return "当前 companion-v2.json 无效，已按 fail-closed 保持原样，未保存。请先手动修复或移除该文件。";
    case "RUNTIME_CONFIG_INVALID":
      return "运行配置未通过校验（字段类型、范围、预留 token 之和、counterId 或窗口来源无效），未保存。";
    default:
      return "运行配置没有保存，请稍后重试。";
  }
}

/** Why the runtime config cannot be edited right now; content-free codes only. */
export function runtimeConfigUnavailableText(
  snap: Pick<CompanionRuntimeConfigSnapshotDto, "state" | "code">,
): string {
  if (snap.state === "invalid") {
    return `${RUNTIME_CONFIG_INVALID_TEXT}${snap.code ? `（${snap.code}）` : ""}`;
  }
  return "";
}

/** Human-readable state pill label (pure, content-free). */
export function runtimeConfigStateLabel(state: CompanionRuntimeConfigSnapshotDto["state"]): string {
  switch (state) {
    case "enabled":
      return "已启用";
    case "disabled":
      return "已关闭";
    case "missing":
      return "未找到配置文件（默认关闭）";
    case "invalid":
      return "配置无效";
  }
}

export interface RuntimeConfigFormState {
  readonly enabled: boolean;
  readonly attempt: boolean;
  readonly stream: boolean;
  readonly inputWindowTokens: string;
  readonly outputReserveTokens: string;
  readonly safetyMarginTokens: string;
  readonly toolSchemaReserveTokens: string;
  readonly windowSource: string;
}

export function runtimeConfigFormFromSnapshot(
  snap: CompanionRuntimeConfigSnapshotDto,
): RuntimeConfigFormState {
  return {
    enabled: snap.enabled,
    attempt: snap.attempt,
    stream: snap.context.stream,
    inputWindowTokens: snap.context.inputWindowTokens === null ? "" : String(snap.context.inputWindowTokens),
    outputReserveTokens: snap.context.outputReserveTokens === null ? "" : String(snap.context.outputReserveTokens),
    safetyMarginTokens: snap.context.safetyMarginTokens === null ? "" : String(snap.context.safetyMarginTokens),
    toolSchemaReserveTokens: snap.context.toolSchemaReserveTokens === null
      ? ""
      : String(snap.context.toolSchemaReserveTokens),
    windowSource: snap.context.windowSource ?? snap.limits.defaultWindowSource,
  };
}

export interface RuntimeConfigParsedForm {
  readonly enabled: boolean;
  readonly attempt: boolean;
  readonly context: {
    readonly inputWindowTokens: number;
    readonly outputReserveTokens: number;
    readonly safetyMarginTokens: number;
    readonly toolSchemaReserveTokens: number;
    readonly stream: boolean;
    readonly windowSource: string;
  };
}

export type RuntimeConfigFormParseResult =
  | { readonly ok: true; readonly value: RuntimeConfigParsedForm }
  | { readonly ok: false; readonly error: string };

const NON_NEGATIVE_INTEGER_TEXT = /^(?:0|[1-9]\d*)$/;

/** Client-side pre-check mirroring the host parser (the host re-validates anyway). */
export function parseRuntimeConfigForm(
  form: RuntimeConfigFormState,
  limits: CompanionRuntimeConfigLimitsDto,
): RuntimeConfigFormParseResult {
  const numbers: Record<string, number> = {};
  const numericFields: ReadonlyArray<readonly [keyof Pick<RuntimeConfigFormState,
    "inputWindowTokens" | "outputReserveTokens" | "safetyMarginTokens" | "toolSchemaReserveTokens">,
    string, number]> = [
    ["inputWindowTokens", "输入窗口 token 数（inputWindowTokens）", limits.inputWindowTokensMin],
    ["outputReserveTokens", "输出预留 token 数（outputReserveTokens）", limits.outputReserveTokensMin],
    ["safetyMarginTokens", "安全余量 token 数（safetyMarginTokens）", limits.safetyMarginTokensMin],
    ["toolSchemaReserveTokens", "工具定义预留 token 数（toolSchemaReserveTokens）",
      limits.toolSchemaReserveTokensMin],
  ];
  for (const [key, label, min] of numericFields) {
    const raw = form[key].trim();
    if (!NON_NEGATIVE_INTEGER_TEXT.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min) {
      return { ok: false, error: `${label}需为不小于 ${min} 的整数；当前值无效，未保存。` };
    }
    numbers[key] = Number(raw);
  }
  const inputWindowTokens = numbers.inputWindowTokens!;
  const outputReserveTokens = numbers.outputReserveTokens!;
  const safetyMarginTokens = numbers.safetyMarginTokens!;
  const toolSchemaReserveTokens = numbers.toolSchemaReserveTokens!;
  if (inputWindowTokens - outputReserveTokens - safetyMarginTokens - toolSchemaReserveTokens <= 0) {
    return {
      ok: false,
      error: "输出预留 + 安全余量 + 工具定义预留之和必须小于输入窗口（至少保留 1 token）；未保存。",
    };
  }
  if (form.stream && !form.attempt) {
    return { ok: false, error: "开启流式输出（stream）前必须先开启尝试执行（attempt）；未保存。" };
  }
  const windowSource = form.windowSource.trim();
  if (windowSource.length === 0 || windowSource.length > limits.maxWindowSourceChars) {
    return {
      ok: false,
      error: `窗口来源（windowSource）需为 1–${limits.maxWindowSourceChars} 个字符的非空说明文字；未保存。`,
    };
  }
  if (!windowSource.isWellFormed() || STRICT_CONTROLS.test(windowSource)) {
    return { ok: false, error: "窗口来源（windowSource）不能包含控制字符；未保存。" };
  }
  return {
    ok: true,
    value: {
      enabled: form.enabled,
      attempt: form.attempt,
      context: {
        inputWindowTokens,
        outputReserveTokens,
        safetyMarginTokens,
        toolSchemaReserveTokens,
        stream: form.stream,
        windowSource,
      },
    },
  };
}

export interface CompanionRuntimeConfigSectionProps {
  readonly onNotice?: (message: string) => void;
  /** Called after a successful save so the surrounding page can refresh sibling sections. */
  readonly onSaved?: () => void;
}

/**
 * 「工具能力」页的「SuperFish 运行配置」区：只读展示 companion-v2.json 的完整配置，并允许主人
 * 编辑 enabled / attempt / 四个 token 数值 / stream / windowSource。counterId 固定只读，
 * toolLoop.enabled 由「对话工具循环（实验）」区单独配置（此处只读展示）。保存前必须经过本地
 * 二次确认；它只调用 owner-only 的 GET/POST 配置路由，不调用模型、不自动轮询、不自动开启。
 */
export function CompanionRuntimeConfigSection({
  onNotice,
  onSaved,
}: CompanionRuntimeConfigSectionProps = {}): ReactNode {
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const [snap, setSnap] = useState<CompanionRuntimeConfigSnapshotDto | null>(null);
  const [form, setForm] = useState<RuntimeConfigFormState | null>(null);
  const [loading, setLoading] = useState(true);
  const [invalid, setInvalid] = useState("");
  const { notice, setNotice, error, setError } = useFeedback();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState<RuntimeConfigParsedForm | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const result = await fetchCompanionRuntimeConfig();
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "RUNTIME_CONFIG_LOAD_FAILED", message: companionRuntimeConfigErrorMessage(result.code) });
        return;
      }
      setSnap(result.data);
      setForm(runtimeConfigFormFromSnapshot(result.data));
      setConfirming(false);
      setPending(null);
      setError(null);
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [setError]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  const updateForm = (patch: Partial<RuntimeConfigFormState>): void => {
    setConfirming(false);
    setPending(null);
    setInvalid("");
    setError(null);
    setNotice(null);
    setForm((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const requestSave = (): void => {
    if (busy || !snap || !snap.editable || !form) return;
    setInvalid("");
    setError(null);
    setNotice(null);
    const parsed = parseRuntimeConfigForm(form, snap.limits);
    if (!parsed.ok) {
      setConfirming(false);
      setPending(null);
      setInvalid(parsed.error);
      return;
    }
    setPending(parsed.value);
    setConfirming(true);
  };

  const confirmSave = async (): Promise<void> => {
    if (busyRef.current || !pending) return;
    busyRef.current = true;
    setBusy(true);
    setInvalid("");
    setError(null);
    setNotice(null);
    try {
      const result = await saveCompanionRuntimeConfig({
        enabled: pending.enabled,
        attempt: pending.attempt,
        context: pending.context,
      });
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "RUNTIME_CONFIG_SAVE_FAILED", message: companionRuntimeConfigErrorMessage(result.code) });
        setConfirming(false);
        return;
      }
      setSnap(result.data);
      setForm(runtimeConfigFormFromSnapshot(result.data));
      setConfirming(false);
      setPending(null);
      const message = result.data.reloadRequired
        ? "SuperFish 运行配置已保存；需重启或重新加载 SuperFish 宿主后生效。"
        : "SuperFish 运行配置已保存。";
      if (onNotice) onNotice(message);
      else setNotice(message);
      onSaved?.();
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const editable = snap !== null && snap.editable;
  const enabling = pending?.enabled === true && snap?.enabled !== true;
  const confirmText = enabling ? RUNTIME_CONFIG_ENABLE_CONFIRM_TEXT : RUNTIME_CONFIG_CONFIRM_TEXT;

  return <section className="sf-cap-loop sf-cap-runtime" data-testid="runtime-config-section"
    aria-label="SuperFish 运行配置">
    <div className="sf-cap-title-row">
      <h3 className="sf-cap-title">{RUNTIME_CONFIG_TITLE}</h3>
      <span className="sf-self-pill" data-testid="runtime-config-state"
        data-state={snap?.state ?? "loading"}>
        {loading ? <SfLoading label="正在读取…" variant="compact" /> : snap ? runtimeConfigStateLabel(snap.state) : "未读取"}
      </span>
      <span className="sf-self-pill" data-status="draft">仅主人可配置</span>
    </div>
    <p className="sf-cap-hint">{RUNTIME_CONFIG_DEFAULT_TEXT}</p>
    {loading && <p className="sf-cap-hint"><SfLoading label="正在读取运行配置…" variant="inline" /></p>}
    {!loading && snap && <>
      {snap.state === "missing" && <p className="sf-cap-hint" data-testid="runtime-config-missing">
        未找到 companion-v2.json（Companion V2 默认关闭）。填写下面的完整配置并保存会新建该文件；不保存不会创建或改动任何文件。
      </p>}
      {snap.state === "disabled" && <p className="sf-cap-hint" data-testid="runtime-config-disabled">
        当前 companion-v2.json 存在但根 enabled 不是 true，Companion V2 未启用。保存会按表单写入完整规范化配置。
      </p>}
      {snap.state === "invalid" && <p className="sf-cap-hint" data-testid="runtime-config-unavailable">
        {runtimeConfigUnavailableText(snap)}
      </p>}
      {snap.reloadRequired && editable && <p className="sf-self-notice" role="status" data-testid="runtime-config-reload">
        {RUNTIME_CONFIG_RELOAD_TEXT}
      </p>}
      {editable && form && <>
        <div className="sf-cap-form" role="group" aria-label="SuperFish 运行配置表单">
          <div className="sf-cap-field sf-cap-field-wide">
            <label className="sf-cap-check">
              <input type="checkbox" role="switch" aria-label="启用 Companion V2（enabled）"
                data-testid="runtime-config-enabled"
                checked={form.enabled} disabled={busy || loading}
                onChange={(event) => updateForm({ enabled: event.target.checked })} />
              <span><strong>启用 Companion V2（enabled）</strong>：开启后宿主启动时走 Companion V2 运行时；保存并开启需要二次确认，重启或重新加载宿主后生效。</span>
            </label>
            <label className="sf-cap-check">
              <input type="checkbox" role="switch" aria-label="尝试执行（attempt）"
                data-testid="runtime-config-attempt"
                checked={form.attempt} disabled={busy || loading}
                onChange={(event) => updateForm({ attempt: event.target.checked })} />
              <span><strong>尝试执行（attempt）</strong>：开启后宿主才构造尝试存储；开启流式输出前必须先开启本项。</span>
            </label>
            <label className="sf-cap-check">
              <input type="checkbox" role="switch" aria-label="流式输出（stream）"
                data-testid="runtime-config-stream"
                checked={form.stream} disabled={busy || loading}
                onChange={(event) => updateForm({ stream: event.target.checked })} />
              <span><strong>流式输出（stream）</strong>：仅当 attempt 也为 true 时有效；否则严格校验会拒绝保存。</span>
            </label>
          </div>
          <label className="sf-cap-field">
            <span className="sf-cap-field-label"><span>输入窗口 token 数（inputWindowTokens）</span>
              <small>≥ {snap.limits.inputWindowTokensMin} 的整数</small></span>
            <input type="number" className="sf-cap-input" inputMode="numeric" step={1}
              min={snap.limits.inputWindowTokensMin} aria-label="输入窗口 token 数（inputWindowTokens）"
              data-testid="runtime-config-input-window"
              value={form.inputWindowTokens} disabled={busy || loading}
              onChange={(event) => updateForm({ inputWindowTokens: event.target.value })} />
          </label>
          <label className="sf-cap-field">
            <span className="sf-cap-field-label"><span>输出预留 token 数（outputReserveTokens）</span>
              <small>≥ {snap.limits.outputReserveTokensMin} 的整数</small></span>
            <input type="number" className="sf-cap-input" inputMode="numeric" step={1}
              min={snap.limits.outputReserveTokensMin} aria-label="输出预留 token 数（outputReserveTokens）"
              data-testid="runtime-config-output-reserve"
              value={form.outputReserveTokens} disabled={busy || loading}
              onChange={(event) => updateForm({ outputReserveTokens: event.target.value })} />
          </label>
          <label className="sf-cap-field">
            <span className="sf-cap-field-label"><span>安全余量 token 数（safetyMarginTokens）</span>
              <small>≥ {snap.limits.safetyMarginTokensMin} 的整数</small></span>
            <input type="number" className="sf-cap-input" inputMode="numeric" step={1}
              min={snap.limits.safetyMarginTokensMin} aria-label="安全余量 token 数（safetyMarginTokens）"
              data-testid="runtime-config-safety-margin"
              value={form.safetyMarginTokens} disabled={busy || loading}
              onChange={(event) => updateForm({ safetyMarginTokens: event.target.value })} />
          </label>
          <label className="sf-cap-field">
            <span className="sf-cap-field-label"><span>工具定义预留 token 数（toolSchemaReserveTokens）</span>
              <small>≥ {snap.limits.toolSchemaReserveTokensMin} 的整数</small></span>
            <input type="number" className="sf-cap-input" inputMode="numeric" step={1}
              min={snap.limits.toolSchemaReserveTokensMin} aria-label="工具定义预留 token 数（toolSchemaReserveTokens）"
              data-testid="runtime-config-tool-schema-reserve"
              value={form.toolSchemaReserveTokens} disabled={busy || loading}
              onChange={(event) => updateForm({ toolSchemaReserveTokens: event.target.value })} />
          </label>
          <label className="sf-cap-field sf-cap-field-wide">
            <span className="sf-cap-field-label"><span>窗口来源（windowSource）</span>
              <small>1–{snap.limits.maxWindowSourceChars} 个字符</small></span>
            <input type="text" className="sf-cap-input" maxLength={snap.limits.maxWindowSourceChars}
              aria-label="窗口来源（windowSource）" data-testid="runtime-config-window-source"
              value={form.windowSource} disabled={busy || loading} autoComplete="off" spellCheck={false}
              onChange={(event) => updateForm({ windowSource: event.target.value })} />
            <span className="sf-cap-hint">用于标明输入窗口数值的来源，写入 context.windowSource；默认 {snap.limits.defaultWindowSource}。</span>
          </label>
          <div className="sf-cap-field sf-cap-field-wide">
            <p className="sf-cap-hint" data-testid="runtime-config-reserves-hint">
              可用输入 = inputWindowTokens − outputReserveTokens − safetyMarginTokens − toolSchemaReserveTokens，必须 ≥ 1 token；所有数值都会由宿主用与加载相同的严格解析器再次校验。
            </p>
          </div>
          <dl className="sf-cap-facts sf-cap-field-wide">
            <div>
              <dt>固定计数器 counterId（只读）</dt>
              <dd data-testid="runtime-config-counter">{snap.context.counterId} · {RUNTIME_CONFIG_COUNTER_NOTE}</dd>
            </div>
            <div>
              <dt>对话工具循环 toolLoop.enabled（只读）</dt>
              <dd data-testid="runtime-config-toolloop">{snap.toolLoopEnabled ? "true（已开启）" : "false（默认关闭）"} · {RUNTIME_CONFIG_TOOL_LOOP_NOTE}</dd>
            </div>
          </dl>
        </div>
        {confirming && pending && <div className="sf-cap-confirm" role="group" aria-label="确认保存 SuperFish 运行配置">
          <p className="sf-cap-confirm-text">{confirmText}</p>
          <p className="sf-cap-hint" data-testid="runtime-config-confirm-summary">
            {`enabled=${pending.enabled ? "true" : "false"} · attempt=${pending.attempt ? "true" : "false"} · stream=${pending.context.stream ? "true" : "false"} · inputWindowTokens=${pending.context.inputWindowTokens} · outputReserveTokens=${pending.context.outputReserveTokens} · safetyMarginTokens=${pending.context.safetyMarginTokens} · toolSchemaReserveTokens=${pending.context.toolSchemaReserveTokens} · windowSource=${pending.context.windowSource}`}
          </p>
          <div className="sf-cap-actions">
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busy}
              onClick={() => void confirmSave()}>{busy ? "正在保存…" : "确认保存运行配置"}</button>
            <button type="button" className="sf-btn sf-btn-sm" disabled={busy}
              onClick={() => { setConfirming(false); setPending(null); }}>取消</button>
          </div>
        </div>}
        <div className="sf-cap-actions">
          <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busy || loading || confirming}
            data-testid="runtime-config-save" onClick={requestSave}>保存配置</button>
          <span className="sf-self-muted">点击保存后还要在下方再次确认，才会发出 POST；不保存不会改动配置文件。</span>
        </div>
      </>}
      {!editable && snap && <div className="sf-self-actions">
        <button type="button" className="sf-btn sf-btn-sm" disabled={loading}
          onClick={() => void load()}>重新读取运行配置</button>
        <span className="sf-self-muted">无效文件不会被本区覆盖；请手动修复或移除后重新读取。</span>
      </div>}
    </>}
    {invalid && <div className="sf-self-error" role="alert" data-testid="runtime-config-error">{invalid}</div>}
    {error && (
      <Feedback
        key={error.code + error.message}
        tone="danger"
        code={error.code}
        message={error.message}
        onDismiss={() => setError(null)}
      />
    )}
    {notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
    {!loading && !snap && <div className="sf-self-actions">
      <button type="button" className="sf-btn sf-btn-sm" onClick={() => void load()}>重试读取运行配置</button>
    </div>}
  </section>;
}
