/**
 * Settings → 交互偏好 · 加载提示文案编辑器
 * (`src/client/pages/settings/LoadingTipsSection.tsx`).
 *
 * - 挂载时直接 GET `/loading-tips` 读出已保存的文案（失败如实显示错误横幅 + 重试），
 *   同时强制刷新全局 store，让预览与全站 `SfLoading` 用同一份生效文案。
 * - 「换一句」优先从当前草稿里的其它有效文案里随机换一条，草稿没有可选值时退回
 *   `pickLoadingTip(previewTip)`（全局 store）——所以未保存的修改也能先在预览里看到。
 * - 保存前先在本地逐条校验（空条目 / 2–20 个可见字、不计空白 / 重复 / 最多 60 条），再把最终写入交给
 *   `saveLoadingTips()`（它负责归一化、POST 并更新全局 store）；成功后用返回的归一化文案
 *   回填草稿并提示。失败时把真实的后端 / 校验 message 显示在卡片内（role="alert"）。
 * - 读取走宽松清洗（旧的长句原样展示并标红，绝不静默覆盖用户草稿）；保存走严格校验。
 * - 「恢复默认文案」二段确认（同一 SfButton 体系），成功后草稿回到返回的默认列表。
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { fetchSuperfish, type FetchResult } from "../../api.ts";
import { ErrorBanner } from "../../components/Primitives.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfTextarea } from "../../components/ui/SfTextarea.tsx";
import { SfPlusIcon } from "../../components/ui/icons.ts";
import {
  ensureLoadingTipsLoaded,
  getLoadingTipsDefaults,
  pickLoadingTip,
  resetLoadingTips,
  saveLoadingTips,
  useLoadingTips,
  type LoadingTipsPayload,
  type LoadingTipsSaveResult,
} from "../../components/loading-tips.ts";
import {
  countTipVisibleChars,
  LOADING_TIPS_MAX_ITEMS,
  LOADING_TIPS_MAX_LENGTH,
  LOADING_TIPS_MIN_LENGTH,
  normalizeLoadingTips,
  sanitizeStoredLoadingTips,
} from "../../../shared/loading-tips.ts";

export interface LoadingTipsSectionProps {
  readonly onNotice: (msg: string | null) => void;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
}

type LoadState =
  | { readonly status: "loading" }
  | { readonly status: "ready" }
  | { readonly status: "error"; readonly code: string; readonly message: string };

interface ActionIssue {
  readonly action: "save" | "reset";
  readonly code: string;
  readonly message: string;
}

const MAX_LENGTH = LOADING_TIPS_MAX_LENGTH;

/** Same whitespace folding the shared model applies, so preview / checks match what is saved. */
function cleanTip(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function draftTipPool(draft: readonly string[]): string[] {
  const pool: string[] = [];
  for (const raw of draft) {
    const cleaned = cleanTip(raw);
    if (cleaned.length > 0 && !pool.includes(cleaned)) pool.push(cleaned);
  }
  return pool;
}

/**
 * Stricter than `normalizeLoadingTips` on purpose: blank rows are kept visible in the
 * editor, so they must be reported instead of silently dropped. Duplicates are blocked
 * too so a save never quietly removes a row the person typed.
 */
function validateDraft(draft: readonly string[]): { readonly code: string; readonly message: string } | null {
  if (draft.length === 0) return { code: "EMPTY_TIPS", message: "至少保留一条加载提示文案。" };
  if (draft.length > LOADING_TIPS_MAX_ITEMS) {
    return { code: "TOO_MANY_TIPS", message: `最多保存 ${LOADING_TIPS_MAX_ITEMS} 条加载提示文案。` };
  }
  const seen = new Map<string, number>();
  for (let i = 0; i < draft.length; i += 1) {
    const cleaned = cleanTip(draft[i] ?? "");
    if (cleaned.length === 0) {
      return {
        code: "EMPTY_TIP_ITEM",
        message: `第 ${i + 1} 条文案还是空的，请填写内容，或点右侧「删除」移除这一条。`,
      };
    }
    const length = countTipVisibleChars(cleaned);
    if (length < LOADING_TIPS_MIN_LENGTH || length > MAX_LENGTH) {
      return {
        code: "TIP_LENGTH",
        message: `第 ${i + 1} 条文案需要 ${LOADING_TIPS_MIN_LENGTH}–${MAX_LENGTH} 个字（不计空格），当前 ${length} 个字。`,
      };
    }
    const first = seen.get(cleaned);
    if (first !== undefined) {
      return { code: "DUPLICATE_TIP", message: `第 ${i + 1} 条与第 ${first + 1} 条文案重复，请只保留一条。` };
    }
    seen.set(cleaned, i);
  }
  const normalized = normalizeLoadingTips(draft);
  if (!normalized.ok) return { code: normalized.code, message: normalized.message };
  return null;
}

export function LoadingTipsSection(props: LoadingTipsSectionProps): ReactNode {
  const { onNotice, onError } = props;
  const headingId = useId();
  const activeTips = useLoadingTips();
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [draft, setDraft] = useState<string[]>([]);
  const [previewTip, setPreviewTip] = useState<string>("");
  const [actionIssue, setActionIssue] = useState<ActionIssue | null>(null);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetConfirm, setResetConfirm] = useState(false);
  const busy = saving || resetting;
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const rowRefs = useRef<Array<HTMLTextAreaElement | null>>([]);
  const pendingFocusRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    setLoadState({ status: "loading" });
    setActionIssue(null);
    // Refresh the shared store in parallel so every SfLoading uses the saved list.
    // That helper is silent on failure; the direct request below is the honest one here.
    void ensureLoadingTipsLoaded(true);
    let result: FetchResult<LoadingTipsPayload>;
    try {
      result = await fetchSuperfish<LoadingTipsPayload>("/loading-tips");
    } catch (error) {
      result = {
        ok: false,
        code: "LOADING_TIPS_READ_FAILED",
        message: error instanceof Error && error.message ? error.message : "读取加载提示文案失败，请稍后重试。",
      };
    }
    if (!mountedRef.current || seq !== loadSeqRef.current) return;
    if (!result.ok) {
      setLoadState({ status: "error", code: result.code, message: result.message });
      return;
    }
    const rawTips = result.data && Array.isArray(result.data.tips) ? result.data.tips : null;
    if (!rawTips) {
      setLoadState({
        status: "error",
        code: "INVALID_PAYLOAD",
        message: "读取加载提示文案失败：服务返回的数据格式不正确。",
      });
      return;
    }
    // 读宽：旧版本可能保存过 21–80 字的长句，必须原样展示让用户自行精简，绝不静默替换。
    const stored = sanitizeStoredLoadingTips(rawTips);
    if (!stored.ok) {
      // An empty / invalid saved list is never shown as a successful empty editor.
      setLoadState({ status: "error", code: "INVALID_TIPS", message: "读取到的加载提示文案无效：至少需要一条文案。" });
      return;
    }
    setDraft(stored.tips);
    setPreviewTip(stored.tips[0] ?? "");
    setLoadState({ status: "ready" });
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Focus the freshly appended row (after React has committed it).
  useEffect(() => {
    const index = pendingFocusRef.current;
    if (index === null) return;
    pendingFocusRef.current = null;
    const row = rowRefs.current[index];
    if (row) {
      row.focus();
      row.scrollIntoView?.({ block: "nearest" });
    }
  }, [draft]);

  // Keep the preview honest when the active list changes elsewhere (store update) while
  // the previewed line is gone from both the draft and the active list.
  useEffect(() => {
    if (loadState.status !== "ready") return;
    if (previewTip.length === 0) {
      const first = draftTipPool(draft)[0] ?? activeTips[0];
      if (first) setPreviewTip(first);
      return;
    }
    const inDraft = draft.some((raw) => cleanTip(raw) === previewTip);
    if (inDraft || activeTips.includes(previewTip)) return;
    const next = draftTipPool(draft)[0] ?? activeTips[0];
    if (next && next !== previewTip) setPreviewTip(next);
  }, [loadState.status, draft, previewTip, activeTips]);

  const changePreview = (): void => {
    const fresh = draftTipPool(draft).filter((tip) => tip !== previewTip);
    if (fresh.length > 0) {
      const pick = fresh[Math.floor(Math.random() * fresh.length)] ?? fresh[0]!;
      setPreviewTip(pick);
      return;
    }
    const next = pickLoadingTip(previewTip);
    if (next !== previewTip) {
      setPreviewTip(next);
      return;
    }
    const fallback = activeTips.find((tip) => tip !== previewTip);
    if (fallback) setPreviewTip(fallback);
  };

  const updateRow = (index: number, value: string): void => {
    const previous = draft[index];
    setDraft((rows) => rows.map((row, i) => (i === index ? value : row)));
    setActionIssue(null);
    // If the edited row is the line currently shown in the preview, follow the typing live.
    if (previous !== undefined && cleanTip(previous) === previewTip) {
      const next = cleanTip(value);
      if (next.length > 0 && next !== previewTip) setPreviewTip(next);
    }
  };

  const addRow = (): void => {
    if (busy || draft.length >= LOADING_TIPS_MAX_ITEMS) return;
    pendingFocusRef.current = draft.length;
    setDraft((rows) => [...rows, ""]);
    setActionIssue(null);
  };

  const deleteRow = (index: number): void => {
    if (busy || draft.length <= 1) return;
    const removed = cleanTip(draft[index] ?? "");
    const next = draft.filter((_, i) => i !== index);
    setDraft(next);
    setActionIssue(null);
    if (removed === previewTip) {
      const replacement = draftTipPool(next).find((tip) => tip !== previewTip);
      if (replacement) setPreviewTip(replacement);
    }
  };

  const save = async (): Promise<void> => {
    if (busyRef.current) return;
    const snapshot = draft;
    const invalid = validateDraft(snapshot);
    if (invalid) {
      setActionIssue({ action: "save", code: invalid.code, message: invalid.message });
      onError({ code: invalid.code, message: invalid.message });
      return;
    }
    busyRef.current = true;
    setSaving(true);
    setActionIssue(null);
    onError(null);
    let result: FetchResult<LoadingTipsSaveResult>;
    try {
      result = await saveLoadingTips(snapshot);
    } catch (error) {
      result = {
        ok: false,
        code: "LOADING_TIPS_SAVE_FAILED",
        message: error instanceof Error && error.message ? error.message : "保存加载提示文案失败，请稍后重试。",
      };
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
    if (!mountedRef.current) return;
    if (!result.ok) {
      setActionIssue({ action: "save", code: result.code, message: result.message });
      onError({ code: result.code, message: result.message });
      return;
    }
    const data = result.data as Partial<LoadingTipsSaveResult> | null | undefined;
    if (!data || data.saved !== true || !Array.isArray(data.tips)) {
      const message = "保存未生效：服务返回的结果不完整，请重试。";
      setActionIssue({ action: "save", code: "INVALID_SAVE_RESPONSE", message });
      onError({ code: "INVALID_SAVE_RESPONSE", message });
      return;
    }
    const echoed = normalizeLoadingTips(data.tips);
    const local = normalizeLoadingTips(snapshot);
    const nextTips = echoed.ok ? echoed.tips : local.ok ? local.tips : [...snapshot];
    setDraft(nextTips);
    setPreviewTip((current) => (nextTips.includes(current) ? current : nextTips[0] ?? current));
    onNotice("加载提示文案已保存，下次加载时生效。");
  };

  const reset = async (): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    setResetting(true);
    setActionIssue(null);
    onError(null);
    let result: FetchResult<LoadingTipsSaveResult>;
    try {
      result = await resetLoadingTips();
    } catch (error) {
      result = {
        ok: false,
        code: "LOADING_TIPS_RESET_FAILED",
        message: error instanceof Error && error.message ? error.message : "恢复默认加载提示文案失败，请稍后重试。",
      };
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setResetting(false);
    }
    if (!mountedRef.current) return;
    if (!result.ok) {
      setActionIssue({ action: "reset", code: result.code, message: result.message });
      onError({ code: result.code, message: result.message });
      return;
    }
    const data = result.data as Partial<LoadingTipsSaveResult> | null | undefined;
    const returned = data && Array.isArray(data.tips) ? normalizeLoadingTips(data.tips) : null;
    const nextTips = returned && returned.ok ? returned.tips : [...getLoadingTipsDefaults()];
    setDraft(nextTips);
    setPreviewTip(nextTips[0] ?? "");
    setResetConfirm(false);
    onNotice("已恢复默认加载提示文案。");
  };

  const rows = draft;
  const atLimit = rows.length >= LOADING_TIPS_MAX_ITEMS;
  const errorTitle = actionIssue?.action === "reset" ? "恢复默认失败" : "保存失败";

  return (
    <section
      className="sf-card"
      data-setting-anchor="prefs-loading-tips"
      aria-labelledby={headingId}
      aria-busy={busy || loadState.status === "loading"}
      style={{ display: "flex", flexDirection: "column", gap: 12 }}
    >
      {/* 不用 <header>：设置页样式 `.sf-sys-panel header` 会把它居中并加上下外边距。 */}
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <strong id={headingId} style={{ fontSize: "var(--sf-font-title, 18px)", lineHeight: "var(--sf-leading-title, 24px)", fontWeight: 600 }}>
          加载提示文案
        </strong>
        <p style={{ margin: 0, fontSize: "var(--sf-font-body, 15px)", lineHeight: "var(--sf-leading-body, 22px)", color: "var(--sf-ink-2)" }}>
          应用内加载时会随机展示其中一句；每条最多 {MAX_LENGTH} 个可见字（不计空格），保存后生效。
        </p>
      </div>

      {loadState.status === "loading" && (
        <div style={{ padding: "6px 0" }}>
          <SfLoading variant="inline" label="正在读取加载提示文案…" testId="loading-tips-read" />
        </div>
      )}

      {loadState.status === "error" && (
        <ErrorBanner
          inline
          code={loadState.code}
          message={loadState.message}
          onRetry={() => {
            void load();
          }}
        />
      )}

      {loadState.status === "ready" && (
        <>
          {/* 预览区：真实 SfLoading，永远展示当前要预览的那一句 */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 2,
              padding: "8px 12px 4px",
              border: "1px solid var(--sf-border)",
              borderRadius: 12,
              background: "var(--sf-surface-subtle)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <span style={{ fontSize: "var(--sf-font-meta, 15px)", lineHeight: "var(--sf-leading-meta, 22px)", fontWeight: 600, color: "var(--sf-ink-2)" }}>
                效果预览
              </span>
              <SfButton size="sm" onClick={changePreview} data-testid="loading-tips-shuffle">
                换一句
              </SfButton>
            </div>
            <SfLoading label="正在加载…" tip={previewTip} testId="loading-tips-preview" />
          </div>

          {/* 编辑列表 */}
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }} role="group" aria-label="加载提示文案列表">
            {rows.map((value, index) => {
              const length = countTipVisibleChars(value);
              const over = length > MAX_LENGTH || (length > 0 && length < LOADING_TIPS_MIN_LENGTH);
              return (
                <div
                  key={index}
                  data-loading-tip-row={index}
                  style={{ display: "flex", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}
                >
                  <div style={{ display: "flex", alignItems: "flex-start", gap: 8, flex: "1 1 320px", minWidth: 0 }}>
                    <span
                      aria-hidden="true"
                      style={{
                        flex: "none",
                        minWidth: 22,
                        textAlign: "right",
                        paddingTop: 10,
                        fontSize: "var(--sf-font-meta, 15px)",
                        lineHeight: "var(--sf-leading-meta, 22px)",
                        fontWeight: 600,
                        color: "var(--sf-ink-3)",
                      }}
                    >
                      {index + 1}.
                    </span>
                    <SfTextarea
                      ref={(node) => {
                        rowRefs.current[index] = node;
                      }}
                      minRows={2}
                      maxAutoHeight={140}
                      value={value}
                      aria-label={`提示文案 ${index + 1}`}
                      aria-invalid={over || undefined}
                      placeholder="写一句加载时展示的小技巧"
                      disabled={busy}
                      onChange={(event) => updateRow(index, event.target.value)}
                      style={{ flex: "1 1 auto", minWidth: 0 }}
                    />
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flex: "none", marginLeft: "auto", paddingTop: 2 }}>
                    <span
                      style={{
                        fontSize: "var(--sf-font-meta, 15px)",
                        lineHeight: "var(--sf-leading-meta, 22px)",
                        color: over ? "var(--sf-danger)" : "var(--sf-ink-3)",
                        fontVariantNumeric: "tabular-nums",
                        whiteSpace: "nowrap",
                      }}
                      title={`最多 ${MAX_LENGTH} 个字`}
                    >
                      {length}/{MAX_LENGTH}
                    </span>
                    <SfButton
                      variant="ghost"
                      size="sm"
                      aria-label={`删除第 ${index + 1} 条文案`}
                      disabled={busy || rows.length <= 1}
                      title={rows.length <= 1 ? "至少保留一条文案" : undefined}
                      onClick={() => deleteRow(index)}
                    >
                      删除
                    </SfButton>
                  </div>
                </div>
              );
            })}
          </div>

          {/* 新增与条数说明 */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <SfButton
              size="sm"
              icon={<SfPlusIcon />}
              disabled={busy || atLimit}
              onClick={addRow}
              data-testid="loading-tips-add"
            >
              新增一条
            </SfButton>
            <span style={{ fontSize: "var(--sf-font-meta, 15px)", lineHeight: "var(--sf-leading-meta, 22px)", color: atLimit ? "var(--sf-warn)" : "var(--sf-ink-3)" }}>
              {atLimit
                ? `已达到 ${LOADING_TIPS_MAX_ITEMS} 条上限，可先删除不用的文案再添加。`
                : `共 ${rows.length} 条文案 · 每条 ${LOADING_TIPS_MIN_LENGTH}–${MAX_LENGTH} 个可见字（不计空格），最多 ${LOADING_TIPS_MAX_ITEMS} 条`}
            </span>
          </div>

          {actionIssue && (
            <div
              role="alert"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 2,
                padding: "9px 12px",
                borderRadius: 8,
                background: "var(--sf-danger-soft)",
                border: "1px solid var(--sf-danger-border)",
                color: "var(--sf-danger)",
                fontSize: "var(--sf-font-meta, 15px)",
                lineHeight: "var(--sf-leading-meta, 22px)",
                overflowWrap: "anywhere",
              }}
            >
              <strong style={{ fontSize: "var(--sf-font-meta, 15px)", fontWeight: 600 }}>{errorTitle}</strong>
              <span>{actionIssue.message}</span>
            </div>
          )}

          {/* 操作区 */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
              borderTop: "1px solid var(--sf-border)",
              paddingTop: 12,
            }}
          >
            <SfButton
              variant="primary"
              loading={saving}
              disabled={busy}
              onClick={() => {
                void save();
              }}
              data-testid="loading-tips-save"
            >
              {saving ? "正在保存…" : "保存文案"}
            </SfButton>
            {!resetConfirm ? (
              <SfButton disabled={busy} onClick={() => setResetConfirm(true)} aria-expanded={false}>
                恢复默认文案
              </SfButton>
            ) : (
              <>
                <span style={{ fontSize: "var(--sf-font-meta, 15px)", color: "var(--sf-ink-2)" }}>
                  确认恢复默认？会替换当前已保存的文案。
                </span>
                <SfButton variant="danger" loading={resetting} disabled={busy} onClick={() => void reset()} aria-expanded={true}>
                  确认恢复默认
                </SfButton>
                <SfButton disabled={busy} onClick={() => setResetConfirm(false)}>
                  取消
                </SfButton>
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}

export default LoadingTipsSection;
