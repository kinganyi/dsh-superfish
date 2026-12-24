/**
 * ZIP + PDF 预览：
 * - ZIP：左侧可展开/收起目录树（按 path 分段构建），点击内部文本文件右侧立即显示 `previewText`（不整包下载解压）；
 * - PDF：`<iframe title="PDF 预览">` + `<a target="_blank" rel="noopener noreferrer">` 在新窗口/外部程序打开兜底。
 */
import { useEffect, useMemo, useState, type CSSProperties, type ReactElement } from "react";
import { isSafeImageSrc } from "../delivery-logic/format.ts";
import type { DeliveryDetail, ZipTreeNode } from "./types.ts";

interface DirNode {
  readonly kind: "dir";
  readonly name: string;
  readonly fullPath: string;
  readonly children: TreeItem[];
}

interface FileNode {
  readonly kind: "file";
  readonly name: string;
  readonly fullPath: string;
  readonly entry: ZipTreeNode;
}

type TreeItem = DirNode | FileNode;

function buildZipTree(entries: readonly ZipTreeNode[]): TreeItem[] {
  const roots: TreeItem[] = [];
  const dirMap = new Map<string, DirNode>();

  const ensureDir = (fullPath: string): DirNode => {
    const existing = dirMap.get(fullPath);
    if (existing) return existing;
    const idx = fullPath.lastIndexOf("/");
    const name = idx >= 0 ? fullPath.slice(idx + 1) : fullPath;
    const dir: DirNode = { kind: "dir", name, fullPath, children: [] };
    dirMap.set(fullPath, dir);
    if (idx > 0) {
      const parent = ensureDir(fullPath.slice(0, idx));
      if (!parent.children.some((c) => c.kind === "dir" && c.fullPath === fullPath)) {
        parent.children.push(dir);
      }
    } else {
      roots.push(dir);
    }
    return dir;
  };

  for (const entry of entries) {
    const cleanPath = entry.path.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!cleanPath) continue;
    if (entry.kind === "dir") {
      ensureDir(cleanPath);
      continue;
    }
    const idx = cleanPath.lastIndexOf("/");
    const parent = idx > 0 ? ensureDir(cleanPath.slice(0, idx)) : null;
    const name = idx >= 0 ? cleanPath.slice(idx + 1) : cleanPath;
    const fileNode: FileNode = { kind: "file", name, fullPath: cleanPath, entry: { ...entry, path: cleanPath } };
    const list = parent ? parent.children : roots;
    if (!list.some((item) => item.kind === "file" && item.fullPath === cleanPath)) {
      list.push(fileNode);
    }
  }
  return roots;
}

function collectAllDirPaths(items: readonly TreeItem[], out: Set<string> = new Set()): Set<string> {
  for (const item of items) {
    if (item.kind === "dir") {
      out.add(item.fullPath);
      collectAllDirPaths(item.children, out);
    }
  }
  return out;
}

function findFirstPreviewFile(items: readonly TreeItem[]): FileNode | null {
  for (const item of items) {
    if (item.kind === "file") {
      if (item.entry.previewText !== undefined || /\.(txt|md|csv|json|log)$/i.test(item.name)) return item;
    } else {
      const nested = findFirstPreviewFile(item.children);
      if (nested) return nested;
    }
  }
  for (const item of items) {
    if (item.kind === "file") return item;
    const nested = findFirstPreviewFile(item.children);
    if (nested) return nested;
  }
  return null;
}

export interface ZipPdfPreviewProps {
  readonly detail: DeliveryDetail;
  readonly compact?: boolean;
}

export function ZipPdfPreview(props: ZipPdfPreviewProps): ReactElement {
  const { detail } = props;
  const zipEntries = useMemo(() => detail.zipTree ?? [], [detail.zipTree]);
  const hasZip = zipEntries.length > 0;
  const [mode, setMode] = useState<"zip" | "pdf">(hasZip ? "zip" : "pdf");

  useEffect(() => {
    setMode((detail.zipTree?.length ?? 0) > 0 ? "zip" : "pdf");
  }, [detail.kr.krId, detail.activeVersion.versionId, detail.zipTree]);

  const tree = useMemo(() => buildZipTree(zipEntries), [zipEntries]);
  const zipIdentity = `${detail.kr.krId}:${detail.activeVersion.versionId}:${zipEntries.length}`;
  const [prevZipIdentity, setPrevZipIdentity] = useState(zipIdentity);
  const [expanded, setExpanded] = useState<Set<string>>(() => collectAllDirPaths(tree));
  const [selectedPath, setSelectedPath] = useState<string | null>(() => findFirstPreviewFile(tree)?.fullPath ?? null);

  // React 官方「props 变化时渲染期同步调整状态」模式：仅在切换 KR/版本/资料包时重置目录展开与默认选中项，
  // 避免被动 useEffect 与用户点击竞争把刚点的文件重置回第一个。
  if (prevZipIdentity !== zipIdentity) {
    setPrevZipIdentity(zipIdentity);
    setExpanded(collectAllDirPaths(tree));
    setSelectedPath(findFirstPreviewFile(tree)?.fullPath ?? null);
  }

  const selectedFile = useMemo((): FileNode | null => {
    const walk = (items: readonly TreeItem[]): FileNode | null => {
      for (const it of items) {
        if (it.kind === "file" && it.fullPath === selectedPath) return it;
        if (it.kind === "dir") {
          const hit = walk(it.children);
          if (hit) return hit;
        }
      }
      return null;
    };
    return walk(tree);
  }, [tree, selectedPath]);

  const [lazyText, setLazyText] = useState<string | null>(null);
  const [lazyLoading, setLazyLoading] = useState(false);

  const toggleDir = (path: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const directPdfUrl =
    detail.pdfUrl
    ?? zipEntries.find((n) => n.kind === "file" && /\.pdf$/i.test(n.path))?.previewUrl
    ?? (/\.pdf(\?|#|$)/i.test(detail.activeVersion.snapshotUrl) ? detail.activeVersion.snapshotUrl : detail.activeVersion.snapshotUrl);

  const selectedPdfUrl =
    selectedFile && /\.pdf$/i.test(selectedFile.name)
      ? selectedFile.entry.previewUrl ?? directPdfUrl
      : null;

  const selectedNeedsFetch =
    selectedFile !== null
    && selectedFile.entry.previewText === undefined
    && selectedPdfUrl === null
    && Boolean(selectedFile.entry.previewUrl)
    && !/\.(png|jpe?g|webp|gif)$/i.test(selectedFile.name);

  useEffect(() => {
    let cancelled = false;
    if (!selectedNeedsFetch || !selectedFile?.entry.previewUrl) {
      setLazyText(null);
      setLazyLoading(false);
      return undefined;
    }
    const url = selectedFile.entry.previewUrl;
    setLazyLoading(true);
    fetch(url, { cache: "no-store" })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((txt) => {
        if (!cancelled) setLazyText(txt);
      })
      .catch(() => {
        if (!cancelled) setLazyText(null);
      })
      .finally(() => {
        if (!cancelled) setLazyLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedNeedsFetch, selectedFile?.entry.previewUrl]);

  const pdfFrameStyle: CSSProperties = {
    width: "100%",
    height: props.compact ? 300 : 470,
    border: "1px solid var(--dl-border)",
    borderRadius: 8,
    background: "#ffffff",
    display: "block",
  };

  const renderPdfPane = (url: string): ReactElement => (
    <div data-testid="pdf-preview-pane" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <iframe title="PDF 预览" src={url} style={pdfFrameStyle} />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <a href={url} target="_blank" rel="noopener noreferrer" className="sf-dl-btn sf-dl-btn-sm">
          在新窗口 / 外部程序打开 PDF
        </a>
        <span className="sf-dl-muted">若内嵌预览受浏览器限制，可用上方链接直接打开原文件。</span>
      </div>
    </div>
  );

  const renderTreeItems = (items: readonly TreeItem[], depth: number): ReactElement[] =>
    items.map((item) => {
      if (item.kind === "dir") {
        const isOpen = expanded.has(item.fullPath);
        return (
          <div key={`dir-${item.fullPath}`}>
            <button
              type="button"
              className="sf-dl-tree-item"
              aria-expanded={isOpen}
              data-testid={`zip-dir-${item.fullPath}`}
              style={{ paddingLeft: 6 + depth * 14, width: "100%", border: "none", background: "transparent", textAlign: "left", color: "var(--dl-ink)" }}
              onClick={() => toggleDir(item.fullPath)}
            >
              <span aria-hidden="true" className="sf-dl-mono">{isOpen ? "▾" : "▸"}</span>
              <span>{item.name}</span>
            </button>
            {isOpen ? renderTreeItems(item.children, depth + 1) : null}
          </div>
        );
      }
      const active = selectedFile?.fullPath === item.fullPath;
      return (
        <button
          key={`file-${item.fullPath}`}
          type="button"
          className="sf-dl-tree-item"
          data-selected={active ? "true" : "false"}
          data-testid={`zip-file-${item.fullPath}`}
          style={{
            paddingLeft: 22 + depth * 14,
            width: "100%",
            border: "none",
            background: active ? "var(--dl-accent-soft)" : "transparent",
            textAlign: "left",
            color: "var(--dl-ink)",
            justifyContent: "space-between",
          }}
          onClick={() => setSelectedPath(item.fullPath)}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{item.name}</span>
          <span className="sf-dl-muted" style={{ fontSize: 11 }}>{item.entry.sizeText}</span>
        </button>
      );
    });

  return (
    <div className="sf-dl-zippdf" data-testid="zip-pdf-preview" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {hasZip ? (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className={mode === "zip" ? "sf-dl-btn sf-dl-btn-sm sf-dl-btn-primary" : "sf-dl-btn sf-dl-btn-sm"}
            aria-pressed={mode === "zip"}
            onClick={() => setMode("zip")}
          >
            资料包目录
          </button>
          <button
            type="button"
            className={mode === "pdf" ? "sf-dl-btn sf-dl-btn-sm sf-dl-btn-primary" : "sf-dl-btn sf-dl-btn-sm"}
            aria-pressed={mode === "pdf"}
            onClick={() => setMode("pdf")}
          >
            PDF 文档
          </button>
        </div>
      ) : null}

      {!hasZip || mode === "pdf" ? (
        renderPdfPane(directPdfUrl)
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: props.compact ? "1fr" : "230px minmax(0, 1fr)", gap: 12 }}>
          <div
            className="sf-dl-subpanel"
            data-testid="zip-tree-panel"
            style={{ padding: 8, maxHeight: props.compact ? 200 : 460, overflow: "auto" }}
          >
            <div className="sf-dl-muted" style={{ padding: "2px 6px 6px" }}>压缩包目录树</div>
            {renderTreeItems(tree, 0)}
          </div>
          <div className="sf-dl-subpanel" data-testid="zip-preview-pane" style={{ padding: 12, minHeight: 220 }}>
            {selectedPdfUrl ? (
              renderPdfPane(selectedPdfUrl)
            ) : selectedFile ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  {selectedFile.name}
                  <span className="sf-dl-muted" style={{ marginLeft: 8, fontWeight: 400 }}>{selectedFile.entry.sizeText}</span>
                </div>
                {selectedFile.entry.previewText !== undefined ? (
                  <pre
                    data-testid="zip-preview-text"
                    style={{
                      margin: 0,
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                      fontSize: 12.5,
                      lineHeight: 1.65,
                      fontFamily: "var(--sf-font-mono, ui-monospace, monospace)",
                      color: "var(--dl-ink)",
                    }}
                  >
                    {selectedFile.entry.previewText}
                  </pre>
                ) : isSafeImageSrc(selectedFile.entry.previewUrl) && /\.(png|jpe?g|webp|gif)$/i.test(selectedFile.name) ? (
                  <img src={selectedFile.entry.previewUrl} alt={selectedFile.name} style={{ maxWidth: "100%", borderRadius: 6 }} />
                ) : (
                  <pre data-testid="zip-preview-text" className="sf-dl-muted" style={{ margin: 0, whiteSpace: "pre-wrap" }}>
                    {lazyLoading ? "正在读取文件预览…" : lazyText ?? "该文件暂不支持内嵌文本预览，可单独打开查看。"}
                  </pre>
                )}
                {selectedFile.entry.previewUrl ? (
                  <div>
                    <a href={selectedFile.entry.previewUrl} target="_blank" rel="noopener noreferrer" className="sf-dl-btn sf-dl-btn-sm">
                      单独打开此文件
                    </a>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="sf-dl-muted">选择左侧内部文件即可即时预览，无需整包下载解压。</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
