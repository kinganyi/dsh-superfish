/**
 * Redesigned `记忆与知识` (Human + AI Shared Second Brain) Console Page.
 *
 * Sub-views:
 *   1. `记忆库` — structured memories with per-entry AI privacy toggle & 2-hop provenance.
 *   2. `个人知识库 (Vault)` — File-over-App local Markdown browser (296+ docs), per-doc AI privacy toggle,
 *      wikilinks/backlinks, and reserved `DocumentEditorSlot` & `SelectionToTaskAction` extension slots.
 *   3. `AI 批量录入与回滚` — controlled Feishu/Markdown batch ingestion to disk + whole-batch rollback.
 *   4. `断链巡检` — all missing/ambiguous wikilinks (42 real migrated links) with source location.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type MemoryEntryDto,
  type VaultBrokenLinkDto,
  type VaultDocDetailDto,
  type VaultDocSummaryDto,
  type VaultImportBatchDto,
} from "../api.ts";
import { Badge, ErrorBanner } from "../components/Primitives.tsx";

type SubTab = "memories" | "vault" | "ingest" | "broken_links";

/** Reserved extension points for future native collaborative writing & task dispatch. */
export interface VaultExtensionSlots {
  readonly DocumentEditorSlot?: (props: { readonly doc: VaultDocDetailDto }) => ReactNode;
  readonly SelectionToTaskAction?: (props: { readonly docId: string; readonly selectedText: string }) => ReactNode;
}

export function MemoryVaultPage(props: {
  readonly onInspectProvenance: (kind: string, id: string) => void;
  readonly onOpenSearch: () => void;
  readonly onOverviewChanged?: () => void;
  readonly extensions?: VaultExtensionSlots;
}): ReactNode {
  const [subTab, setSubTab] = useState<SubTab>("vault");
  const [memories, setMemories] = useState<readonly MemoryEntryDto[]>([]);
  const [vaultDocs, setVaultDocs] = useState<readonly VaultDocSummaryDto[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string>("");
  const [docDetail, setDocDetail] = useState<VaultDocDetailDto | null>(null);
  const [brokenLinks, setBrokenLinks] = useState<readonly VaultBrokenLinkDto[]>([]);
  const [batches, setBatches] = useState<readonly VaultImportBatchDto[]>([]);
  const [vaultFilter, setVaultFilter] = useState<string>("");
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Add Memory form
  const [creatingMem, setCreatingMem] = useState<boolean>(false);
  const [memTitle, setMemTitle] = useState<string>("");
  const [memBody, setMemBody] = useState<string>("");
  const [memScopeId, setMemScopeId] = useState<string>("default");
  const [memKind, setMemKind] = useState<string>("fact");
  const [memAiVisible, setMemAiVisible] = useState<boolean>(true);

  // AI Batch Ingestion form
  const [batchLabel, setBatchLabel] = useState<string>("");
  const [batchSourceKind, setBatchSourceKind] = useState<"feishu" | "markdown" | "ai_ingest">("feishu");
  const [batchFilePath, setBatchFilePath] = useState<string>("inbox/飞书笔记.md");
  const [batchContent, setBatchContent] = useState<string>("");
  const [batchAiVisible, setBatchAiVisible] = useState<boolean>(true);

  const loadData = useCallback(async () => {
    const [mRes, vRes, blRes, btRes] = await Promise.all([
      fetchSuperfish<readonly MemoryEntryDto[]>("/memories?limit=100"),
      fetchSuperfish<readonly VaultDocSummaryDto[]>(
        `/vault/docs?limit=200${vaultFilter.trim() ? `&q=${encodeURIComponent(vaultFilter.trim())}` : ""}`,
      ),
      fetchSuperfish<readonly VaultBrokenLinkDto[]>("/vault/broken-links"),
      fetchSuperfish<readonly VaultImportBatchDto[]>("/vault/batches"),
    ]);
    if (!vRes.ok) {
      setError({ code: vRes.code, message: vRes.message });
      return;
    }
    setError(null);
    if (mRes.ok) setMemories(mRes.data);
    setVaultDocs(vRes.data);
    if (blRes.ok) setBrokenLinks(blRes.data);
    if (btRes.ok) setBatches(btRes.data);
    setSelectedDocId((prev) =>
      prev && vRes.data.some((d) => d.docId === prev) ? prev : (vRes.data[0]?.docId ?? ""),
    );
  }, [vaultFilter]);

  const loadDocDetail = useCallback(async (docId: string) => {
    if (!docId) {
      setDocDetail(null);
      return;
    }
    const res = await fetchSuperfish<VaultDocDetailDto>(`/vault/docs/${encodeURIComponent(docId)}`);
    if (res.ok) setDocDetail(res.data);
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (selectedDocId) void loadDocDetail(selectedDocId);
  }, [selectedDocId, loadDocDetail]);

  const handleCreateMemory = async (): Promise<void> => {
    const res = await fetchSuperfish<{ readonly entry: MemoryEntryDto }>("/memories", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeKind: "project",
        scopeId: memScopeId.trim() || "default",
        kind: memKind,
        title: memTitle.trim(),
        body: memBody.trim(),
        aiVisible: memAiVisible,
      }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setCreatingMem(false);
    setMemTitle("");
    setMemBody("");
    setNotice(`已记录记忆「${res.data.entry.title}」`);
    await loadData();
    props.onOverviewChanged?.();
  };

  const handleToggleMemoryPrivacy = async (m: MemoryEntryDto): Promise<void> => {
    const res = await fetchSuperfish<MemoryEntryDto>(
      `/memories/${encodeURIComponent(m.entryId)}/visibility`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ aiVisible: !m.aiVisible }),
      },
    );
    if (res.ok) {
      setNotice(`记忆「${m.title}」已设为 ${!m.aiVisible ? "AI 可见" : "仅自己可见（AI 不可检索/注入）"}`);
      await loadData();
    }
  };

  const handleToggleDocPrivacy = async (doc: VaultDocDetailDto): Promise<void> => {
    const res = await fetchSuperfish<VaultDocDetailDto>(
      `/vault/docs/${encodeURIComponent(doc.docId)}/visibility`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ aiVisible: !doc.aiVisible }),
      },
    );
    if (res.ok) {
      setDocDetail(res.data);
      setNotice(`文档「${doc.title}」已设为 ${res.data.aiVisible ? "AI 可见" : "仅自己可见"}`);
      await loadData();
    }
  };

  const handleIngestBatch = async (): Promise<void> => {
    const res = await fetchSuperfish<VaultImportBatchDto>("/vault/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceKind: batchSourceKind,
        sourceLabel: batchLabel.trim() || "飞书文档录入",
        files: [
          {
            relPath: batchFilePath.trim(),
            content: batchContent,
            aiVisible: batchAiVisible,
          },
        ],
      }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setBatchLabel("");
    setBatchContent("");
    setNotice(`已落盘写入知识库批次 ${res.data.batchId}（${res.data.files.length} 个标准 Markdown 文件）`);
    await loadData();
    props.onOverviewChanged?.();
  };

  const handleRollbackBatch = async (batchId: string): Promise<void> => {
    const res = await fetchSuperfish<VaultImportBatchDto>(
      `/vault/batches/${encodeURIComponent(batchId)}/rollback`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "owner_console_rollback" }),
      },
    );
    if (res.ok) {
      setNotice(`已整批回滚 ${batchId}，对应磁盘 Markdown 文件与索引已撤回`);
      await loadData();
      props.onOverviewChanged?.();
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void loadData()} />}
      {notice && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: 8,
            background: "var(--sf-ok-soft)",
            border: "1px solid var(--sf-ok-border)",
            color: "var(--sf-ok)",
            fontSize: 12.5,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>{notice}</span>
          <button type="button" className="sf-btn" onClick={() => setNotice(null)}>关闭</button>
        </div>
      )}

      {/* Top sub-tabs + instant Cmd+K launcher */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div className="sf-tabs">
          <button type="button" className="sf-tab" aria-selected={subTab === "vault"} onClick={() => setSubTab("vault")}>
            个人知识库 ({vaultDocs.length})
          </button>
          <button type="button" className="sf-tab" aria-selected={subTab === "memories"} onClick={() => setSubTab("memories")}>
            记忆条目 ({memories.length})
          </button>
          <button type="button" className="sf-tab" aria-selected={subTab === "ingest"} onClick={() => setSubTab("ingest")}>
            AI 批量录入 ({batches.length})
          </button>
          <button type="button" className="sf-tab" aria-selected={subTab === "broken_links"} onClick={() => setSubTab("broken_links")}>
            断链巡检 {brokenLinks.length > 0 && <Badge tone="warn">{brokenLinks.length}</Badge>}
          </button>
        </div>
        <button type="button" className="sf-btn" onClick={props.onOpenSearch}>
          联合检索（⌘K / Ctrl+K）
        </button>
      </div>

      {/* ── SubTab 1: Personal Knowledge Base (Vault) ─────────────────────── */}
      {subTab === "vault" && (
        <div className="sf-split">
          <aside className="sf-card" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
            <input
              className="sf-input"
              placeholder="筛选知识库文档名或路径…"
              value={vaultFilter}
              onChange={(e) => setVaultFilter(e.target.value)}
            />
            <div style={{ display: "flex", flexDirection: "column", gap: 3, maxHeight: 540, overflowY: "auto" }}>
              {vaultDocs.map((d) => (
                <button
                  key={d.docId}
                  type="button"
                  className="sf-list-item"
                  data-active={d.docId === selectedDocId}
                  onClick={() => setSelectedDocId(d.docId)}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                    <strong style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {d.title}
                    </strong>
                    {!d.aiVisible && <Badge tone="warn">私密</Badge>}
                  </div>
                  <div className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {d.relPath}
                  </div>
                </button>
              ))}
            </div>
          </aside>

          {docDetail ? (
            <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, flexWrap: "wrap" }}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <h3 style={{ margin: 0, fontSize: 17 }}>{docDetail.title}</h3>
                    <Badge tone={docDetail.aiVisible ? "ok" : "warn"}>
                      {docDetail.aiVisible ? "AI 可见" : "仅自己可见"}
                    </Badge>
                    <Badge tone="neutral">v{docDetail.currentVersion}</Badge>
                  </div>
                  <div className="sf-mono" style={{ color: "var(--sf-ink-3)", marginTop: 2 }}>{docDetail.relPath}</div>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button type="button" className="sf-btn" onClick={() => void handleToggleDocPrivacy(docDetail)}>
                    {docDetail.aiVisible ? "设为仅自己可见" : "开放给 AI 检索"}
                  </button>
                  <button
                    type="button"
                    className="sf-btn"
                    onClick={() => props.onInspectProvenance("vault_doc", docDetail.docId)}
                  >
                    两跳溯源
                  </button>
                </div>
              </div>

              {/* Reserved Future Native Collaborative Editor Slot */}
              {props.extensions?.DocumentEditorSlot ? (
                props.extensions.DocumentEditorSlot({ doc: docDetail })
              ) : (
                <pre className="sf-pre" style={{ maxHeight: 420 }}>{docDetail.body || "（空文档）"}</pre>
              )}

              {(docDetail.outgoingLinks.length > 0 || docDetail.backlinks.length > 0) && (
                <div className="sf-grid-2">
                  <div style={{ fontSize: 12.5 }}>
                    <strong>引用链接 ({docDetail.outgoingLinks.length})</strong>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 6 }}>
                      {docDetail.outgoingLinks.slice(0, 14).map((l) => (
                        <button
                          key={l.linkId}
                          type="button"
                          className="sf-btn"
                          style={{ fontSize: 11.5 }}
                          disabled={!l.resolvedDocId}
                          onClick={() => l.resolvedDocId && setSelectedDocId(l.resolvedDocId)}
                        >
                          [[{l.targetRaw}]] {l.resolution !== "resolved" ? `(${l.resolution})` : ""}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div style={{ fontSize: 12.5 }}>
                    <strong>被引用 / 反向链接 ({docDetail.backlinks.length})</strong>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 6 }}>
                      {docDetail.backlinks.map((b) => (
                        <button
                          key={`${b.fromDocId}:${b.lineNo}`}
                          type="button"
                          className="sf-btn"
                          style={{ fontSize: 11.5 }}
                          onClick={() => setSelectedDocId(b.fromDocId)}
                        >
                          ← {b.fromTitle}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </section>
          ) : (
            <div className="sf-card" style={{ color: "var(--sf-ink-3)" }}>请选择左侧知识库文档查看内容。</div>
          )}
        </div>
      )}

      {/* ── SubTab 2: Structured Memories ─────────────────────────────────── */}
      {subTab === "memories" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
              共展示最近 {memories.length} 条活跃记忆；设为「仅自己可见」后，AI 检索与上下文注入会自动跳过。
            </span>
            <button type="button" className="sf-btn sf-btn-primary" onClick={() => setCreatingMem((v) => !v)}>
              {creatingMem ? "取消" : "+ 记录新记忆"}
            </button>
          </div>

          {creatingMem && (
            <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <input className="sf-input" style={{ flex: 2, minWidth: 200 }} placeholder="记忆标题" value={memTitle} onChange={(e) => setMemTitle(e.target.value)} />
                <select className="sf-select" value={memKind} onChange={(e) => setMemKind(e.target.value)}>
                  <option value="fact">事实 (fact)</option>
                  <option value="rule">规则 (rule)</option>
                  <option value="lesson">教训 (lesson)</option>
                  <option value="preference">偏好 (preference)</option>
                </select>
                <input className="sf-input" style={{ width: 150 }} placeholder="作用域 ID" value={memScopeId} onChange={(e) => setMemScopeId(e.target.value)} />
              </div>
              <textarea className="sf-textarea" rows={4} placeholder="记忆正文（支持 Markdown）" value={memBody} onChange={(e) => setMemBody(e.target.value)} />
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                  <input type="checkbox" checked={memAiVisible} onChange={(e) => setMemAiVisible(e.target.checked)} />
                  允许 AI 在工作时检索与注入
                </label>
                <button type="button" className="sf-btn sf-btn-primary" disabled={!memTitle.trim() || !memBody.trim()} onClick={() => void handleCreateMemory()}>
                  写入记忆库
                </button>
              </div>
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {memories.map((m) => (
              <div key={m.entryId} className="sf-card" style={{ padding: "12px 15px", display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <Badge tone="accent">{m.kind}</Badge>
                    <Badge tone="neutral">{m.scopeKind}:{m.scopeId}</Badge>
                    <Badge tone={m.aiVisible ? "ok" : "warn"}>{m.aiVisible ? "AI 可见" : "仅自己可见"}</Badge>
                    <strong style={{ fontSize: 13.5 }}>{m.title}</strong>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button type="button" className="sf-btn" onClick={() => void handleToggleMemoryPrivacy(m)}>
                      {m.aiVisible ? "隐藏给 AI" : "开放给 AI"}
                    </button>
                    <button type="button" className="sf-btn" onClick={() => props.onInspectProvenance("memory", m.entryId)}>
                      两跳溯源
                    </button>
                  </div>
                </div>
                <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", whiteSpace: "pre-wrap" }}>
                  {m.body.length > 260 ? `${m.body.slice(0, 260)}…` : m.body}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── SubTab 3: AI Batch Ingestion & Rollback ───────────────────────── */}
      {subTab === "ingest" && (
        <div className="sf-grid-2">
          <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <strong style={{ fontSize: 14.5 }}>录入外部 / 飞书文档到个人知识库</strong>
            <span style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
              严格遵循 File-over-App：直接原子落盘为标准 Markdown 文件，并生成可整批回滚的导入批次记录。
            </span>
            <div style={{ display: "flex", gap: 8 }}>
              <select className="sf-select" value={batchSourceKind} onChange={(e) => setBatchSourceKind(e.target.value as "feishu" | "markdown" | "ai_ingest")}>
                <option value="feishu">飞书文档</option>
                <option value="markdown">外部 Markdown</option>
                <option value="ai_ingest">AI 整理录入</option>
              </select>
              <input className="sf-input" style={{ flex: 1 }} placeholder="批次说明（如 12月产品纪要）" value={batchLabel} onChange={(e) => setBatchLabel(e.target.value)} />
            </div>
            <input className="sf-input sf-mono" placeholder="知识库相对路径（如 inbox/产品纪要.md）" value={batchFilePath} onChange={(e) => setBatchFilePath(e.target.value)} />
            <textarea className="sf-textarea" rows={8} placeholder="粘贴飞书或 Markdown 原文（支持 [[双向链接]] 与 YAML frontmatter）…" value={batchContent} onChange={(e) => setBatchContent(e.target.value)} />
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                <input type="checkbox" checked={batchAiVisible} onChange={(e) => setBatchAiVisible(e.target.checked)} />
                录入后允许 AI 检索学习
              </label>
              <button type="button" className="sf-btn sf-btn-primary" disabled={!batchFilePath.trim() || !batchContent.trim()} onClick={() => void handleIngestBatch()}>
                原子落盘录入
              </button>
            </div>
          </section>

          <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <strong style={{ fontSize: 14.5 }}>录入批次记录与一键回滚 ({batches.length})</strong>
            {batches.length === 0 ? (
              <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>尚无批量录入记录。</div>
            ) : (
              batches.map((b) => (
                <div key={b.batchId} style={{ padding: "10px 12px", borderRadius: 8, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <strong>{b.sourceLabel}</strong>
                      <Badge tone={b.status === "committed" ? "ok" : "neutral"}>
                        {b.status === "committed" ? "已提交" : "已回滚"}
                      </Badge>
                    </div>
                    {b.status === "committed" && (
                      <button type="button" className="sf-btn" onClick={() => void handleRollbackBatch(b.batchId)}>
                        整批回滚
                      </button>
                    )}
                  </div>
                  <div className="sf-mono" style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                    {b.batchId} · {b.files.length} 个文件 · {b.createdAt.slice(0, 19).replace("T", " ")}
                  </div>
                </div>
              ))
            )}
          </section>
        </div>
      )}

      {/* ── SubTab 4: Broken Links Audit (42 real links!) ─────────────────── */}
      {subTab === "broken_links" && (
        <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong style={{ fontSize: 14.5 }}>知识库断链与歧义链接巡检 ({brokenLinks.length})</strong>
            <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>点击所属文档可直接定位阅读</span>
          </div>
          {brokenLinks.length === 0 ? (
            <div style={{ color: "var(--sf-ok)", fontSize: 13 }}>当前知识库零断链！</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {brokenLinks.map((bl) => (
                <div
                  key={bl.linkId}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 10,
                    padding: "8px 11px",
                    borderRadius: 8,
                    background: "var(--sf-surface-subtle)",
                    border: "1px solid var(--sf-border)",
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ fontSize: 12.5 }}>
                    <Badge tone={bl.resolution === "missing" ? "warn" : "danger"}>
                      {bl.resolution === "missing" ? "缺失目标" : "多目标歧义"}
                    </Badge>{" "}
                    <span className="sf-mono">[[{bl.targetRaw}]]</span>
                    <span style={{ color: "var(--sf-ink-3)", marginLeft: 8 }}>
                      位于 {bl.docRelPath} 第 {bl.lineNo} 行
                    </span>
                  </div>
                  <button
                    type="button"
                    className="sf-btn"
                    onClick={() => {
                      setSelectedDocId(bl.docId);
                      setSubTab("vault");
                    }}
                  >
                    打开源文档
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
