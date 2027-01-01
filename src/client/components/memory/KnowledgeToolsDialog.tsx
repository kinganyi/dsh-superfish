/**
 * One-layer「导入与来源工具」dialog (`SfDialog` modal: official overlay stack, background inert,
 * Esc closes this top layer only and returns focus to trigger).
 * Four first-level tabs: 文件与导入 / 修复断链 / 检查本地文件 / 回收站与断链.
 * Every action calls a real backend route; failures stay visible and never fake success.
 */
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { SfButton, SfDialog, SfInput, SfTabs, SfTextarea } from "../ui/index.ts";
import type { KnowledgeVault } from "./useKnowledgeVault.ts";
import { memoryAliasVars } from "./palette.ts";
import {
  errorCodeOf,
  errorMessageOf,
  ingestVault,
  listMissingDocs,
  listVaultBatches,
  reconcileStorage,
  restoreMissingDoc,
  rollbackVaultBatch,
  scribeDraft,
  type IngestFileInput,
  type IngestInput,
  type MissingVaultDocDto,
  type ReconcileDto,
  type VaultBatchDto,
} from "./liveMemoryApi.ts";
import { formatDateTime } from "./memoryLiveMappers.ts";
import { BrokenLinksSection, VaultMaintenancePanel, pastedImportRelPath } from "./VaultMaintenancePanel.tsx";

/**
 * The SfDialog portal root already carries the shared store-resolved palette
 * (custom slots + paperGrain). The panel only adds the local `--mem-*` aliases
 * pointing back to those tokens; it must not re-declare `--sf-*` or
 * `--folio-fibre` (that used to paint the old fixed vivid palette / no grain).
 */
const MEMORY_PANEL_ALIASES = memoryAliasVars();

export type ToolsImportKind = "feishu" | "markdown" | "ai";

export interface KnowledgeToolsDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly vault: KnowledgeVault;
  readonly themeMode: "light" | "dark";
  readonly initialTab?: string;
  readonly initialImportKind?: ToolsImportKind;
}

interface Feedback {
  readonly kind: "ok" | "error";
  readonly text: string;
}

interface OverwritePrompt {
  readonly fileKind: "feishu" | "markdown";
  readonly files: readonly IngestFileInput[];
  readonly sourceLabel: string;
}

function readFileText(file: File): Promise<string> {
  if (typeof file.text === "function") {
    return file.text();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
    reader.readAsText(file);
  });
}

function safeFileName(name: string): string {
  const clean = name.replace(/[\\/:*?"<>|]+/g, "-").trim();
  return clean || "未命名文件.md";
}

function batchStatusLabel(status: string | undefined): string {
  if (status === "committed") return "已入库";
  if (status === "rolled_back") return "已撤销";
  return status || "状态未知";
}

export function KnowledgeToolsDialog(props: KnowledgeToolsDialogProps): ReactElement {
  const { vault, onClose, themeMode } = props;
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [tab, setTab] = useState(props.initialTab ?? "import");
  const [importKind, setImportKind] = useState<ToolsImportKind>(props.initialImportKind ?? "feishu");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [overwritePrompt, setOverwritePrompt] = useState<OverwritePrompt | null>(null);

  // Feishu paste import (no automatic fetching of feishu links).
  const [feishuTitle, setFeishuTitle] = useState("");
  const [feishuText, setFeishuText] = useState("");

  // Markdown import.
  const [files, setFiles] = useState<readonly File[]>([]);
  const [importBusy, setImportBusy] = useState(false);

  // AI scribe draft / polish.
  const [aiMode, setAiMode] = useState<"draft" | "polish">("draft");
  const [aiInstruction, setAiInstruction] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiResult, setAiResult] = useState<{ readonly draft: string; readonly model?: string } | null>(null);

  // Import batches.
  const [batches, setBatches] = useState<readonly VaultBatchDto[]>([]);
  const [batchesLoading, setBatchesLoading] = useState(false);
  const [batchesError, setBatchesError] = useState<string | null>(null);
  const [batchConfirmId, setBatchConfirmId] = useState<string | null>(null);
  const [batchBusyId, setBatchBusyId] = useState<string | null>(null);

  // Reconcile local files.
  const [recLoading, setRecLoading] = useState(false);
  const [recError, setRecError] = useState<string | null>(null);
  const [recData, setRecData] = useState<ReconcileDto | null>(null);
  const [recMissing, setRecMissing] = useState<readonly MissingVaultDocDto[]>([]);
  const [recNotice, setRecNotice] = useState<string | null>(null);
  const [recErrorById, setRecErrorById] = useState<Readonly<Record<string, string>>>({});
  const [recBusyId, setRecBusyId] = useState<string | null>(null);

  const loadBatches = useCallback(async (): Promise<void> => {
    setBatchesLoading(true);
    setBatchesError(null);
    try {
      const list = await listVaultBatches();
      setBatches(list ?? []);
    } catch (cause) {
      setBatchesError(errorMessageOf(cause));
    } finally {
      setBatchesLoading(false);
    }
  }, []);

  useEffect(() => {
    if (props.open) {
      setTab(props.initialTab ?? "import");
      setImportKind(props.initialImportKind ?? "feishu");
      setFeedback(null);
      setOverwritePrompt(null);
      setAiError(null);
      setBatchConfirmId(null);
      void loadBatches();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, props.initialTab, props.initialImportKind]);

  // Keep Tab / Shift+Tab cycling inside this tool dialog's SfDialog panel (the base SfDialog has
  // no forced trap). Escape is untouched so the overlay stack still closes only this top layer;
  // the query runs on every keypress so switching tabs updates the cycle automatically.
  useEffect(() => {
    if (!props.open || typeof document === "undefined") return undefined;
    const doc = document;
    const onTabKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Tab" || event.defaultPrevented || event.isComposing) return;
      // A top-level leave guard (when it exists) owns the focus cycle; never fight it.
      if (doc.querySelector('[data-testid="kb-leave-guard"], [data-leave-guard]')) return;
      const panel = contentRef.current?.closest<HTMLElement>(".sf-dialog-panel") ?? null;
      if (!panel) return;
      if (panel.querySelector('[role="listbox"]')) return;
      const nodes = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]',
        ),
      ).filter(
        (el) =>
          el.tabIndex >= 0
          && !el.hasAttribute("disabled")
          && !el.closest('[inert], [aria-hidden="true"]')
          && el.getClientRects().length > 0
          && getComputedStyle(el).visibility !== "hidden",
      );
      if (nodes.length === 0) {
        event.preventDefault();
        return;
      }
      const active = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
      const idx = active ? nodes.indexOf(active) : -1;
      const dir = event.shiftKey ? -1 : 1;
      const next = idx === -1
        ? nodes[event.shiftKey ? nodes.length - 1 : 0]!
        : nodes[(idx + dir + nodes.length) % nodes.length]!;
      event.preventDefault();
      next.focus({ preventScroll: true });
    };
    doc.addEventListener("keydown", onTabKeyDown, true);
    return () => doc.removeEventListener("keydown", onTabKeyDown, true);
  }, [props.open]);

  const refreshShelfIfClean = useCallback(async (): Promise<boolean> => {
    await vault.refreshDocs(vault.currentDoc?.id);
    return true;
  }, [vault]);

  const doIngest = async (prompt: OverwritePrompt, overwrite: boolean): Promise<void> => {
    if (importBusy) return;
    if (prompt.files.length === 0) {
      setFeedback({ kind: "error", text: "没有可导入的内容" });
      return;
    }
    setImportBusy(true);
    setFeedback(null);
    setOverwritePrompt(null);
    try {
      const payload: IngestInput = {
        sourceKind: prompt.fileKind,
        sourceLabel: prompt.sourceLabel,
        files: prompt.files,
        strictConflictCheck: true,
        ...(overwrite ? { overwriteExisting: true } : {}),
      };
      const batch = await ingestVault(payload);
      await refreshShelfIfClean();
      setFeedback({
        kind: "ok",
        text: `已导入 ${batch.files?.length ?? prompt.files.length} 个文件，批次 ${batch.batchId}`,
      });
      await loadBatches();
    } catch (cause) {
      if (errorCodeOf(cause) === "VAULT_IMPORT_EXISTS_CONFIRM_REQUIRED") {
        setOverwritePrompt(prompt);
        setFeedback({ kind: "error", text: "已存在同名文档，需要你确认后才会覆盖。" });
      } else {
        setFeedback({ kind: "error", text: `导入失败：${errorMessageOf(cause)}` });
      }
    } finally {
      setImportBusy(false);
    }
  };

  const submitImport = async (): Promise<void> => {
    if (importKind === "ai") return;
    if (importKind === "markdown") {
      if (files.length === 0) {
        setFeedback({ kind: "error", text: "请先选择要导入的 Markdown 文件" });
        return;
      }
      try {
        const payload: IngestFileInput[] = [];
        for (const file of files) {
          payload.push({ relPath: `imports/${safeFileName(file.name)}`, content: await readFileText(file) });
        }
        await doIngest({ fileKind: "markdown", files: payload, sourceLabel: "Markdown 文件导入" }, false);
      } catch (cause) {
        setFeedback({ kind: "error", text: `读取文件失败：${errorMessageOf(cause)}` });
      }
      return;
    }
    const clean = feishuText.trim();
    if (!clean) {
      setFeedback({ kind: "error", text: "请先把飞书文档正文粘贴到下方文本框" });
      return;
    }
    const title = feishuTitle.trim() || "飞书文档";
    const relPath = pastedImportRelPath("feishu", title);
    const content = feishuTitle.trim() ? `# ${title}\n\n${clean}` : clean;
    await doIngest({ fileKind: "feishu", files: [{ relPath, content }], sourceLabel: "飞书粘贴导入" }, false);
  };

  const runRollbackBatch = async (batch: VaultBatchDto): Promise<void> => {
    if (batchBusyId) return;
    setBatchBusyId(batch.batchId);
    setFeedback(null);
    try {
      await rollbackVaultBatch(batch.batchId, "owner_rollback");
      await refreshShelfIfClean();
      setFeedback({
        kind: "ok",
        text: `已撤销批次 ${batch.batchId}`,
      });
      setBatchConfirmId(null);
      await loadBatches();
    } catch (cause) {
      setFeedback({ kind: "error", text: `撤销批次失败：${errorMessageOf(cause)}` });
    } finally {
      setBatchBusyId(null);
    }
  };

  const runScribe = async (): Promise<void> => {
    if (aiBusy) return;
    const instruction = aiInstruction.trim();
    if (!instruction) {
      setAiError("请先写下起草或润色要求");
      return;
    }
    setAiBusy(true);
    setAiError(null);
    setAiResult(null);
    try {
      const res = await scribeDraft({
        instruction,
        mode: aiMode,
        ...(aiMode === "polish" ? { currentText: vault.draftBody || vault.currentDoc?.content || "" } : {}),
      });
      setAiResult({ draft: res.draft ?? "", model: res.model });
    } catch (cause) {
      setAiError(`生成失败：${errorMessageOf(cause)}`);
    } finally {
      setAiBusy(false);
    }
  };

  const loadReconcile = async (): Promise<void> => {
    if (recLoading) return;
    setRecLoading(true);
    setRecError(null);
    setRecNotice(null);
    try {
      const [rec, missing] = await Promise.all([reconcileStorage(true), listMissingDocs()]);
      setRecData(rec);
      setRecMissing(missing ?? []);
    } catch (cause) {
      setRecError(errorMessageOf(cause));
    } finally {
      setRecLoading(false);
    }
  };

  const restoreOneMissing = async (doc: MissingVaultDocDto): Promise<void> => {
    if (recBusyId) return;
    setRecBusyId(doc.docId);
    setRecErrorById((prev) => {
      const next = { ...prev };
      delete next[doc.docId];
      return next;
    });
    setRecNotice(null);
    try {
      const res = await restoreMissingDoc(doc.docId);
      await refreshShelfIfClean();
      setRecMissing((prev) => prev.filter((d) => d.docId !== doc.docId));
      const text = `已恢复本地文件：${doc.title || doc.relPath || "文档"}${res.restoredVersion ? `（v${res.restoredVersion}）` : ""}`;
      setRecNotice(text);
      setFeedback({ kind: "ok", text });
    } catch (cause) {
      const message = `恢复本地文件失败：${errorMessageOf(cause)}`;
      setRecErrorById((prev) => ({ ...prev, [doc.docId]: message }));
    } finally {
      setRecBusyId(null);
    }
  };

  const report = recData?.report;
  const issues = report?.issues ?? [];
  const recSummary = report
    ? `检查时间：${formatDateTime(report.checkedAt) || "刚刚"} · 知识库根目录：${report.vaultRootPresent ? "存在" : "缺失"} · 语料热卷：${report.corpusHotPresent ? "存在" : "缺失"} · 缺失文档 ${recMissing.length} 篇 · 磁盘问题 ${issues.length} 项`
    : "";

  return (
    <SfDialog
      open={props.open}
      onClose={() => onClose()}
      title="导入与来源工具"
      subtitle={`当前文档：${vault.currentDoc?.title ?? "尚未选择文档"} · 一层工具面板（不叠第二层弹窗）`}
      modal
      dismissOnBackdrop={false}
      width={720}
      theme={themeMode}
      data-testid="kb-tools-dialog"
      panelClassName="mem-tools-dialog-panel"
      panelStyle={MEMORY_PANEL_ALIASES}
      footer={
        <div className="mem-tools-foot">
          <span className="mem-tools-foot-note">导入、起草与修复都会调用本地服务；未保存的草稿不会被自动写入。</span>
          <SfButton variant="secondary" data-testid="kb-tools-close" onClick={onClose}>
            完成
          </SfButton>
        </div>
      }
    >
      <div ref={contentRef} className="mem-tools-body" data-testid="kb-tools-body">
        <div data-testid="kb-tools-tabs">
          <SfTabs
            tabs={[
              { id: "import", label: "文件与导入" },
              { id: "relink", label: "修复断链" },
              { id: "reconcile", label: "检查本地文件" },
              { id: "maintenance", label: "回收站与断链" },
            ]}
            activeId={tab}
            onChange={setTab}
            ariaLabel="导入与来源工具分区"
            variant="underline"
          />
        </div>

        {tab === "import" ? (
          <div className="mem-tools-pane" data-testid="kb-tools-pane-import">
            <div className="mem-field-label">选择来源方式</div>
            <div className="mem-chip-row" role="group" aria-label="导入来源方式">
              {(
                [
                  { id: "feishu", label: "飞书文档", testId: "kb-preflight-kind-feishu" },
                  { id: "markdown", label: "Markdown 文件", testId: "kb-preflight-kind-md" },
                  { id: "ai", label: "AI 整理", testId: "kb-preflight-kind-ai" },
                ] as const
              ).map((k) => (
                <button
                  key={k.id}
                  type="button"
                  className="mem-chip"
                  data-testid={k.testId}
                  aria-pressed={importKind === k.id}
                  data-active={importKind === k.id ? "true" : "false"}
                  onClick={() => {
                    setImportKind(k.id);
                    setFeedback(null);
                    setOverwritePrompt(null);
                  }}
                >
                  {k.label}
                </button>
              ))}
            </div>

            {importKind === "feishu" ? (
              <div className="mem-tools-form">
                <div className="mem-tools-muted" data-testid="kb-feishu-paste-note">
                  当前版本不自动抓取飞书链接：把飞书文档正文复制到下方粘贴框，就能一键入库为 Markdown 文档。
                </div>
                <label className="mem-field-label" htmlFor="kb-preflight-feishu-title">
                  文档标题（可选）
                </label>
                <SfInput
                  id="kb-preflight-feishu-title"
                  data-testid="kb-preflight-feishu-title"
                  placeholder="不填则用「飞书文档」并写入正文第一行"
                  value={feishuTitle}
                  onChange={(e) => setFeishuTitle(e.target.value)}
                />
                <label className="mem-field-label" htmlFor="kb-preflight-feishu-text">
                  粘贴飞书文档正文
                </label>
                <SfTextarea
                  id="kb-preflight-feishu-text"
                  data-testid="kb-preflight-feishu-text"
                  aria-label="粘贴飞书文档正文"
                  rows={5}
                  maxAutoHeight={180}
                  placeholder="把飞书里的正文粘贴到这里"
                  value={feishuText}
                  onChange={(e) => setFeishuText(e.target.value)}
                />
                <div className="mem-tools-muted">
                  将写入：{pastedImportRelPath("feishu", feishuTitle.trim() || "飞书文档")}
                </div>
              </div>
            ) : importKind === "markdown" ? (
              <div className="mem-tools-form">
                <label className="mem-field-label" htmlFor="kb-preflight-file-input">
                  选择本地 Markdown 文件
                </label>
                <input
                  id="kb-preflight-file-input"
                  type="file"
                  accept=".md,.markdown,.txt"
                  multiple
                  className="mem-file-input"
                  data-testid="kb-preflight-file-input"
                  aria-label="选择 Markdown 文件"
                  onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
                />
                <div className="mem-tools-muted">
                  {files.length > 0
                    ? `已选 ${files.length} 个文件：${files.map((f) => f.name).join("、")}；将写入 imports/ 目录`
                    : "支持 .md / .markdown / .txt；文件内容会作为原文入库，写入 imports/ 目录。"}
                </div>
              </div>
            ) : (
              <div className="mem-tools-form">
                <div className="mem-tools-muted">
                  会调用本地模型通道生成草稿；生成结果只做预览，需要点「采用到编辑器草稿」再保存，不会自动落盘。
                </div>
                <div className="mem-chip-row" role="group" aria-label="AI 起草方式">
                  <button
                    type="button"
                    className="mem-chip"
                    data-testid="kb-ai-mode-draft"
                    aria-pressed={aiMode === "draft"}
                    data-active={aiMode === "draft" ? "true" : "false"}
                    onClick={() => setAiMode("draft")}
                  >
                    起草新内容
                  </button>
                  <button
                    type="button"
                    className="mem-chip"
                    data-testid="kb-ai-mode-polish"
                    aria-pressed={aiMode === "polish"}
                    data-active={aiMode === "polish" ? "true" : "false"}
                    onClick={() => setAiMode("polish")}
                  >
                    润色当前正文
                  </button>
                </div>
                <label className="mem-field-label" htmlFor="kb-preflight-ai-text">
                  起草或润色要求
                </label>
                <SfTextarea
                  id="kb-preflight-ai-text"
                  data-testid="kb-preflight-ai-text"
                  aria-label="起草或润色要求"
                  rows={3}
                  maxAutoHeight={130}
                  placeholder="例如：整理成一篇关于海光封面配色落点的手记，分三小节"
                  value={aiInstruction}
                  onChange={(e) => setAiInstruction(e.target.value)}
                />
                <div className="mem-proposal-actions">
                  <SfButton variant="primary" data-testid="kb-ai-scribe-btn" disabled={aiBusy} onClick={() => void runScribe()}>
                    {aiBusy ? "正在生成，请稍候…" : "生成草稿"}
                  </SfButton>
                </div>
                {aiError ? (
                  <div className="mem-inline-error" role="alert" data-testid="kb-ai-error">
                    {aiError}
                  </div>
                ) : null}
                {aiResult ? (
                  <div className="mem-ai-result" data-testid="kb-ai-draft-result">
                    <div className="mem-tools-muted">
                      草稿预览{aiResult.model ? ` · 模型 ${aiResult.model}` : ""}（尚未写入知识库）
                    </div>
                    <div className="mem-ai-draft-text">{aiResult.draft}</div>
                    <div className="mem-proposal-actions">
                      <SfButton
                        variant="primary"
                        size="sm"
                        data-testid="kb-ai-adopt-draft"
                        onClick={() => {
                          vault.adoptDraftText(aiResult.draft, vault.currentDoc?.unsavedNew ? vault.draftTitle || undefined : undefined);
                          onClose();
                        }}
                      >
                        采用到编辑器草稿
                      </SfButton>
                    </div>
                  </div>
                ) : null}
              </div>
            )}

            {importKind !== "ai" ? (
              <div className="mem-preflight-action-row">
                <SfButton variant="primary" data-testid="kb-preflight-add" disabled={importBusy} onClick={() => void submitImport()}>
                  {importBusy ? "导入中…" : importKind === "markdown" ? "导入到知识库" : "一键入库"}
                </SfButton>
              </div>
            ) : null}

            {feedback ? (
              feedback.kind === "ok" ? (
                <div className="mem-tools-note" data-testid="kb-preflight-feedback" role="status">
                  {feedback.text}
                </div>
              ) : (
                <div className="mem-inline-error" data-testid="kb-preflight-error" role="alert">
                  {feedback.text}
                </div>
              )
            ) : null}

            {overwritePrompt ? (
              <div className="mem-maint-confirm" data-testid="kb-import-overwrite-box" role="group" aria-label="确认覆盖同名文件">
                <div className="mem-inline-error" data-testid="kb-import-overwrite-warning">
                  已存在同名文档。确认覆盖会生成新版本并保留原 AI 不可见设置；不确认则不会写入任何文件。
                </div>
                <div className="mem-proposal-actions">
                  <SfButton
                    variant="primary"
                    size="sm"
                    data-testid="kb-import-overwrite"
                    disabled={importBusy}
                    onClick={() => void doIngest(overwritePrompt, true)}
                  >
                    {importBusy ? "导入中…" : "覆盖同名文件并导入"}
                  </SfButton>
                  <SfButton
                    variant="secondary"
                    size="sm"
                    data-testid="kb-import-cancel-overwrite"
                    disabled={importBusy}
                    onClick={() => setOverwritePrompt(null)}
                  >
                    取消
                  </SfButton>
                </div>
              </div>
            ) : null}

            <div className="mem-preflight-honest" data-testid="kb-preflight-honest-note">
              导入、起草与检查都会调用真实本地服务；飞书链接不会自动抓取，生成草稿不会自动保存。
            </div>

            <div className="mem-maint-section" data-testid="kb-batches-section">
              <div className="mem-maint-head">
                <span className="mem-field-label">最近导入批次</span>
                <SfButton variant="ghost" size="sm" data-testid="kb-batches-refresh" onClick={() => void loadBatches()} disabled={batchesLoading}>
                  {batchesLoading ? "读取中…" : "刷新"}
                </SfButton>
              </div>
              {batchesError ? (
                <div className="mem-inline-error" role="alert" data-testid="kb-batches-error">
                  读取批次失败：{batchesError}
                </div>
              ) : batches.length === 0 && !batchesLoading ? (
                <div className="mem-tools-empty">还没有导入批次。</div>
              ) : (
                <div className="mem-maint-list" data-testid="kb-batches-list">
                  {batches.map((batch) => {
                    const confirming = batchConfirmId === batch.batchId;
                    const busy = batchBusyId === batch.batchId;
                    return (
                      <div key={batch.batchId} className="mem-maint-item" data-testid={`kb-batch-${batch.batchId}`}>
                        <div className="mem-maint-item-top">
                          <strong className="mem-maint-title">{batch.sourceLabel || batch.sourceKind || "导入批次"}</strong>
                          <span className="mem-tag-pill">{batchStatusLabel(batch.status)}</span>
                        </div>
                        <div className="mem-maint-meta">
                          批次 {batch.batchId} · {formatDateTime(batch.createdAt) || "时间未知"} · {batch.files?.length ?? 0} 个文件
                        </div>
                        {batch.status === "committed" ? (
                          confirming ? (
                            <div className="mem-maint-confirm" data-testid={`kb-batch-rollback-box-${batch.batchId}`}>
                              <div className="mem-inline-error">
                                撤销会删除本批次新建的文档，并恢复被覆盖的文档内容，确认撤销？
                              </div>
                              <div className="mem-proposal-actions">
                                <SfButton
                                  variant="primary"
                                  size="sm"
                                  data-testid={`kb-batch-rollback-confirm-${batch.batchId}`}
                                  disabled={busy}
                                  onClick={() => void runRollbackBatch(batch)}
                                >
                                  {busy ? "撤销中…" : "确认撤销"}
                                </SfButton>
                                <SfButton
                                  variant="secondary"
                                  size="sm"
                                  data-testid={`kb-batch-rollback-cancel-${batch.batchId}`}
                                  disabled={busy}
                                  onClick={() => setBatchConfirmId(null)}
                                >
                                  取消
                                </SfButton>
                              </div>
                            </div>
                          ) : (
                            <div className="mem-proposal-actions">
                              <SfButton
                                variant="secondary"
                                size="sm"
                                data-testid={`kb-batch-rollback-${batch.batchId}`}
                                disabled={batchBusyId !== null}
                                onClick={() => setBatchConfirmId(batch.batchId)}
                              >
                                撤销该批次
                              </SfButton>
                            </div>
                          )
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ) : tab === "relink" ? (
          <div className="mem-tools-pane" data-testid="kb-tools-pane-relink">
            <BrokenLinksSection vault={vault} onNotify={() => undefined} />
          </div>
        ) : tab === "reconcile" ? (
          <div className="mem-tools-pane" data-testid="kb-tools-pane-reconcile">
            <div className="mem-field-label">检查本地文件</div>
            <div className="mem-tools-muted">
              调用本地存储核对，比较磁盘上的文档与知识库记录，并列出缺失文档；发现缺失时会补读实时结果。
            </div>
            <div>
              <SfButton
                variant="primary"
                data-testid="kb-tools-run-check"
                disabled={recLoading}
                onClick={() => void loadReconcile()}
              >
                {recLoading ? "检查中…" : "检查本地文件"}
              </SfButton>
            </div>
            {recError ? (
              <div className="mem-inline-error" role="alert" data-testid="kb-tools-check-error">
                <span>检查失败：{recError}</span>
                <SfButton variant="secondary" size="sm" onClick={() => void loadReconcile()}>
                  重试
                </SfButton>
              </div>
            ) : null}
            {recData ? (
              <div className="mem-tools-note" data-testid="kb-tools-check-summary" role="status">
                {recSummary}
              </div>
            ) : null}
            {recNotice ? (
              <div className="mem-tools-note" role="status" data-testid="kb-restore-missing-notice">
                {recNotice}
              </div>
            ) : null}
            {recData ? (
              <>
                <div className="mem-field-label">磁盘问题（{issues.length} 项）</div>
                {issues.length === 0 ? (
                  <div className="mem-tools-empty" data-testid="kb-tools-check-clear">
                    没有发现磁盘问题。
                  </div>
                ) : (
                  <ul className="mem-preflight-list" data-testid="kb-tools-check-rows">
                    {issues.map((issue, idx) => (
                      <li key={issue.issueId ?? idx} className="mem-check-row">
                        <span className="mem-check-badge">{issue.severity === "error" ? "严重" : issue.severity === "warn" ? "注意" : "提示"}</span>
                        <span className="mem-check-title">{issue.code || issue.kind || "问题"}</span>
                        <span className="mem-check-detail">
                          {issue.detail || issue.relPath || issue.targetId || ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="mem-field-label">缺失文档（{recMissing.length} 篇）</div>
                {recMissing.length === 0 ? (
                  <div className="mem-tools-empty" data-testid="kb-missing-docs-empty">
                    没有缺失的本地文档。
                  </div>
                ) : (
                  <div className="mem-maint-list" data-testid="kb-missing-docs-list">
                    {recMissing.map((doc) => {
                      const busy = recBusyId === doc.docId;
                      return (
                        <div key={doc.docId} className="mem-maint-item" data-testid={`kb-missing-doc-${doc.docId}`}>
                          <div className="mem-maint-item-top">
                            <strong className="mem-maint-title">{doc.title || "未命名文档"}</strong>
                            <span className="mem-tag-pill">{doc.hasSnapshot ? "有历史快照" : "无历史快照"}</span>
                          </div>
                          <div className="mem-maint-meta">
                            {doc.relPath || "路径未知"} · 记录版本 v{doc.currentVersion ?? "?"}
                          </div>
                          <div className="mem-proposal-actions">
                            <SfButton
                              variant="secondary"
                              size="sm"
                              data-testid={`kb-restore-missing-${doc.docId}`}
                              disabled={busy || recBusyId !== null || !doc.hasSnapshot}
                              onClick={() => void restoreOneMissing(doc)}
                            >
                              {busy ? "恢复中…" : doc.hasSnapshot ? "恢复本地文件" : "无快照可恢复"}
                            </SfButton>
                          </div>
                          {recErrorById[doc.docId] ? (
                            <div className="mem-inline-error" role="alert" data-testid={`kb-restore-missing-error-${doc.docId}`}>
                              {recErrorById[doc.docId]}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            ) : null}
          </div>
        ) : (
          <VaultMaintenancePanel vault={vault} onNotify={(m) => setFeedback({ kind: "ok", text: m })} />
        )}
      </div>
    </SfDialog>
  );
}
