/**
 * Single-source maintenance sections for the「知识库」tools dialog:
 * - 回收站：GET /vault/trash, POST restore, POST purge { confirm:true }（内联确认，不叠第二层弹窗）
 * - 断链检查与修复：GET /vault/broken-links, POST /n1/knowledge/w3/study/relink
 * Rendered inside the one-layer SfDialog only (never its own modal).
 */
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { SfButton, SfInput } from "../ui/index.ts";
import type { KnowledgeVault } from "./useKnowledgeVault.ts";
import {
  errorCodeOf,
  errorMessageOf,
  getReaderItem,
  listBrokenLinks,
  listTrash,
  purgeTrash,
  relinkVault,
  restoreTrash,
  type BrokenLinkDto,
  type VaultTrashEntryDto,
} from "./liveMemoryApi.ts";
import { brokenLinkLabel, formatDateTime, slugifyDocFileStem } from "./memoryLiveMappers.ts";

export interface MaintenanceSectionProps {
  readonly vault: KnowledgeVault;
  readonly onNotify: (message: string) => void;
}

export function TrashSection(props: MaintenanceSectionProps): ReactElement {
  const { vault, onNotify } = props;
  const [entries, setEntries] = useState<readonly VaultTrashEntryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<VaultTrashEntryDto | null>(null);
  const [purgeError, setPurgeError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setEntries((await listTrash()) ?? []);
    } catch (cause) {
      setError(errorMessageOf(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRestore = async (entry: VaultTrashEntryDto): Promise<void> => {
    if (busyId) return;
    setBusyId(entry.trashId);
    setError(null);
    setNotice(null);
    try {
      await restoreTrash(entry.trashId);
      setEntries((prev) => prev.filter((e) => e.trashId !== entry.trashId));
      if (purgeTarget?.trashId === entry.trashId) setPurgeTarget(null);
      await vault.refreshDocs();
      const message = `已恢复「${entry.title || "未命名文档"}」到 ${entry.originalRelPath || "原路径"}`;
      setNotice(message);
      onNotify(message);
    } catch (cause) {
      setError(`恢复失败：${errorMessageOf(cause)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handlePurge = async (entry: VaultTrashEntryDto): Promise<void> => {
    if (busyId) return;
    setBusyId(entry.trashId);
    setPurgeError(null);
    setError(null);
    setNotice(null);
    try {
      const res = await purgeTrash(entry.trashId);
      setEntries((prev) => prev.filter((e) => e.trashId !== entry.trashId));
      setPurgeTarget(null);
      const message = `已彻底删除「${entry.title || "未命名文档"}」及 ${res.versionCount ?? entry.versionCount ?? 0} 个历史版本`;
      setNotice(message);
      onNotify(message);
    } catch (cause) {
      const message = `彻底删除失败：${errorMessageOf(cause)}`;
      setPurgeError(message);
      setError(message);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="mem-maint-section" data-testid="vault-trash-section" aria-label="知识库回收站">
      <div className="mem-maint-head">
        <div>
          <div className="mem-field-label">回收站</div>
          <div className="mem-tools-muted">回收站里的文档可以恢复到原路径；彻底删除后文档和全部历史版本都不能找回。</div>
        </div>
        <SfButton variant="secondary" size="sm" data-testid="vault-trash-refresh" onClick={() => void load()} disabled={loading || busyId !== null}>
          刷新
        </SfButton>
      </div>

      {error ? (
        <div className="mem-alert" role="alert" data-testid="vault-trash-error">
          <span>{error}</span>
        </div>
      ) : null}
      {notice ? (
        <div className="mem-tools-note" role="status" data-testid="vault-trash-notice">
          {notice}
        </div>
      ) : null}

      {loading ? (
        <div className="mem-tools-empty" data-testid="vault-trash-loading" role="status">
          正在读取回收站…
        </div>
      ) : entries.length === 0 ? (
        <div className="mem-tools-empty" data-testid="vault-trash-empty">
          回收站是空的。
        </div>
      ) : (
        <div className="mem-maint-list" data-testid="vault-trash-list">
          {entries.map((entry) => {
            const confirming = purgeTarget?.trashId === entry.trashId;
            const busy = busyId === entry.trashId;
            return (
              <article key={entry.trashId} className="mem-maint-item" data-testid={`vault-trash-item-${entry.trashId}`}>
                <div className="mem-maint-item-top">
                  <strong className="mem-maint-title">{entry.title || "未命名文档"}</strong>
                  <span className="mem-tag-pill">{entry.versionCount ?? 0} 个版本</span>
                </div>
                <div className="mem-maint-meta">原位置：{entry.originalRelPath || "未知"}</div>
                <div className="mem-maint-meta">
                  删除于 {formatDateTime(entry.deletedAt) || "未知时间"}
                  {entry.reason ? ` · ${entry.reason}` : ""}
                </div>
                <div className="mem-proposal-actions">
                  <SfButton
                    variant="secondary"
                    size="sm"
                    data-testid={`trash-restore-${entry.trashId}`}
                    disabled={busy || busyId !== null}
                    onClick={() => void handleRestore(entry)}
                  >
                    {busy && !confirming ? "处理中…" : "恢复"}
                  </SfButton>
                  <SfButton
                    variant="ghost"
                    size="sm"
                    data-testid={`trash-purge-${entry.trashId}`}
                    disabled={busy || busyId !== null}
                    onClick={() => {
                      setPurgeError(null);
                      setPurgeTarget(confirming ? null : entry);
                    }}
                  >
                    {confirming ? "收起确认" : "彻底删除"}
                  </SfButton>
                </div>
                {confirming ? (
                  <div className="mem-maint-confirm" data-testid={`trash-purge-confirm-box-${entry.trashId}`} role="group" aria-label="确认彻底删除">
                    <div className="mem-inline-error" data-testid="trash-purge-warning">
                      彻底删除「{entry.title || "未命名文档"}」及其 {entry.versionCount ?? 0} 个历史版本？删除后不可恢复。
                    </div>
                    {purgeError ? (
                      <div className="mem-inline-error" role="alert" data-testid={`trash-purge-error-${entry.trashId}`}>
                        {purgeError}
                      </div>
                    ) : null}
                    <div className="mem-proposal-actions">
                      <SfButton
                        variant="primary"
                        size="sm"
                        data-testid={`trash-purge-confirm-${entry.trashId}`}
                        disabled={busy}
                        onClick={() => void handlePurge(entry)}
                      >
                        {busy ? "删除中…" : "确认彻底删除"}
                      </SfButton>
                      <SfButton
                        variant="secondary"
                        size="sm"
                        data-testid={`trash-purge-cancel-${entry.trashId}`}
                        disabled={busy}
                        onClick={() => {
                          setPurgeTarget(null);
                          setPurgeError(null);
                        }}
                      >
                        取消
                      </SfButton>
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function BrokenLinksSection(props: MaintenanceSectionProps): ReactElement {
  const { vault, onNotify } = props;
  const [links, setLinks] = useState<readonly BrokenLinkDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [targets, setTargets] = useState<Readonly<Record<string, string>>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorById, setErrorById] = useState<Readonly<Record<string, string>>>({});
  const [resultById, setResultById] = useState<Readonly<Record<string, string>>>({});
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const list = (await listBrokenLinks()) ?? [];
      setLinks(list);
      setTargets((prev) => {
        const next = { ...prev };
        for (const link of list) {
          if (next[link.linkId] === undefined) next[link.linkId] = link.targetRaw;
        }
        return next;
      });
    } catch (cause) {
      setError(errorMessageOf(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const runRelink = async (
    link: BrokenLinkDto,
    action: "relink" | "write-target",
  ): Promise<void> => {
    if (busyKey) return;
    const key = `${link.linkId}:${action}`;
    const newTarget = (targets[link.linkId] ?? link.targetRaw).trim();
    if (!newTarget) {
      setErrorById((prev) => ({ ...prev, [link.linkId]: "请填写要指向的文档路径或名称" }));
      return;
    }
    setBusyKey(key);
    setErrorById((prev) => {
      const next = { ...prev };
      delete next[link.linkId];
      return next;
    });
    setNotice(null);
    try {
      const source = await getReaderItem(link.docId);
      const baseSha256 = source.sha256;
      if (!baseSha256) throw new Error("缺少当前文档指纹，无法修复");
      const res = await relinkVault({
        action,
        docId: link.docId,
        oldTarget: link.targetRaw,
        newTarget,
        baseSha256,
        ...(action === "write-target" ? { targetDir: "" } : {}),
      });
      const message =
        action === "relink"
          ? `已把「${link.docTitle || link.docId}」里的 ${res.replacedCount ?? 0} 处引用改为「${newTarget}」（新版本 v${res.newVersion ?? "?"}）`
          : res.created
            ? `已补写目标文档：${res.relPath ?? newTarget}`
            : `目标文档已存在：${res.relPath ?? newTarget}（复用现有文档）`;
      setResultById((prev) => ({ ...prev, [link.linkId]: message }));
      setNotice(message);
      onNotify(message);
      await load();
      await vault.refreshDocs(vault.currentDoc?.id);
    } catch (cause) {
      const message = `${action === "relink" ? "修复断链" : "补写目标文档"}失败：${errorMessageOf(cause)}${
        errorCodeOf(cause) ? `（${errorCodeOf(cause)}）` : ""
      }`;
      setErrorById((prev) => ({ ...prev, [link.linkId]: message }));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section className="mem-maint-section" data-testid="vault-broken-links-section" aria-label="断链检查与修复">
      <div className="mem-maint-head">
        <div>
          <div className="mem-field-label">断链检查</div>
          <div className="mem-tools-muted">
            列出文档里指向不存在目标的引用；可以改指向新目标（relink）或补写同名目标文档（write-target）。
          </div>
        </div>
        <SfButton variant="secondary" size="sm" data-testid="broken-refresh" onClick={() => void load()} disabled={loading || busyKey !== null}>
          刷新
        </SfButton>
      </div>

      {error ? (
        <div className="mem-alert" role="alert" data-testid="vault-broken-links-error">
          <span>读取断链清单失败：{error}</span>
          <SfButton variant="secondary" size="sm" onClick={() => void load()}>
            重试
          </SfButton>
        </div>
      ) : null}
      {notice ? (
        <div className="mem-tools-note" role="status" data-testid="vault-broken-links-notice">
          {notice}
        </div>
      ) : null}

      {loading ? (
        <div className="mem-tools-empty" data-testid="vault-broken-links-loading" role="status">
          正在检查断链…
        </div>
      ) : links.length === 0 ? (
        <div className="mem-tools-empty" data-testid="vault-broken-links-empty">
          {error ? "暂时无法读取断链清单" : "没有发现断链，文档引用都能找到目标。"}
        </div>
      ) : (
        <div className="mem-maint-list" data-testid="vault-broken-links-list">
          {links.map((link) => {
            const busyRelink = busyKey === `${link.linkId}:relink`;
            const busyWrite = busyKey === `${link.linkId}:write-target`;
            const anyBusy = busyKey !== null;
            return (
              <article key={link.linkId} className="mem-maint-item" data-testid={`broken-link-${link.linkId}`}>
                <div className="mem-maint-item-top">
                  <strong className="mem-maint-title">{link.docTitle || "未命名文档"}</strong>
                  <span className="mem-tag-pill">{brokenLinkLabel(link)}</span>
                </div>
                <div className="mem-maint-meta">
                  位置：{link.docRelPath || "文档"} · 第 {link.lineNo ?? "?"} 行 · 原目标：{link.targetRaw}
                </div>
                {link.candidates && link.candidates.length > 0 ? (
                  <div className="mem-maint-meta">候选目标：{link.candidates.join("、")}</div>
                ) : null}
                <div className="mem-tools-form">
                  <label className="mem-field-label" htmlFor={`broken-target-${link.linkId}`}>
                    新的目标文档
                  </label>
                  <SfInput
                    id={`broken-target-${link.linkId}`}
                    data-testid={`broken-new-target-${link.linkId}`}
                    aria-label={`修复 ${link.docTitle || "文档"} 断链的新目标`}
                    value={targets[link.linkId] ?? link.targetRaw}
                    onChange={(e) => setTargets((prev) => ({ ...prev, [link.linkId]: e.target.value }))}
                  />
                </div>
                <div className="mem-proposal-actions">
                  <SfButton
                    variant="primary"
                    size="sm"
                    data-testid={`broken-relink-${link.linkId}`}
                    disabled={anyBusy}
                    onClick={() => void runRelink(link, "relink")}
                  >
                    {busyRelink ? "修复中…" : "修复断链"}
                  </SfButton>
                  <SfButton
                    variant="secondary"
                    size="sm"
                    data-testid={`broken-write-target-${link.linkId}`}
                    disabled={anyBusy}
                    onClick={() => void runRelink(link, "write-target")}
                  >
                    {busyWrite ? "写入中…" : "补写目标文档"}
                  </SfButton>
                </div>
                {errorById[link.linkId] ? (
                  <div className="mem-inline-error" role="alert" data-testid={`broken-error-${link.linkId}`}>
                    {errorById[link.linkId]}
                  </div>
                ) : null}
                {resultById[link.linkId] ? (
                  <div className="mem-tools-note" role="status" data-testid={`broken-result-${link.linkId}`}>
                    {resultById[link.linkId]}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
      <div className="mem-tools-muted">
        这里只修复真实的文档引用；不会修改任何记忆条目。新目标路径默认沿用原目标名称，可直接改成实际存在的文档名。
      </div>
    </section>
  );
}

/** One-layer maintenance panel with simple segmented switch (no nested dialogs). */
export function VaultMaintenancePanel(props: MaintenanceSectionProps): ReactElement {
  const [section, setSection] = useState<"trash" | "links">("trash");
  return (
    <div className="mem-tools-pane" data-testid="kb-tools-pane-maint">
      <div className="mem-chip-row" role="group" aria-label="回收站与断链检查">
        <button
          type="button"
          className="mem-chip"
          data-testid="maint-tab-trash"
          aria-pressed={section === "trash"}
          data-active={section === "trash" ? "true" : "false"}
          onClick={() => setSection("trash")}
        >
          回收站
        </button>
        <button
          type="button"
          className="mem-chip"
          data-testid="maint-tab-links"
          aria-pressed={section === "links"}
          data-active={section === "links" ? "true" : "false"}
          onClick={() => setSection("links")}
        >
          断链检查
        </button>
      </div>
      {section === "trash" ? <TrashSection {...props} /> : <BrokenLinksSection {...props} />}
    </div>
  );
}

/** Placeholder helper to keep a stable draft-name suggestion for pasted imports. */
export function pastedImportRelPath(prefix: string, title: string): string {
  const clean = prefix.replace(/\/+$/g, "");
  return `${clean ? `${clean}/` : ""}${slugifyDocFileStem(title || "导入文档")}.md`;
}
