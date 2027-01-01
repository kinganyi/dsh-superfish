/**
 * `<SafeMarkdownReader>` 纯 React 节点 Markdown 渲染器。
 * 安全红线：
 * - 全程仅生成 React 元素与文本节点（React 自动转义 `<script>` 等原始尖括号文本），绝不拼接 HTML 字符串注入；
 * - 链接 `href` 与图片 `src` 均过白名单校验：`javascript:` / `data:text/html` 等一律不渲染为 `<a>` 或 `<img>`；
 * - 支持标题、段落、任务复选框（本地可切换）、GFM 表格、有序/无序列表、引用、代码块/行内代码、粗斜体、链接与图片；
 * - 点击图片打开灯箱 Lightbox（`<SfDialog>`），支持缩放与框选圈选批注。
 */
import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { isSafeImageSrc, isSafeLinkHref } from "../delivery-logic/format.ts";
import { ImageAnnotator, type ImageCreateAnnotationInput } from "./ImageAnnotator.tsx";
import type { Annotation, RegionBox } from "./types.ts";

export interface SafeMarkdownReaderProps {
  readonly markdownText?: string;
  readonly text?: string;
  readonly imageUrls?: readonly string[];
  readonly onSaveRegionAnnotation?: (input: { kind: "point"; region: RegionBox; body: string; mentions?: string[] }) => Promise<unknown> | unknown;
  readonly compact?: boolean;
}

function makeInlineRegex(): RegExp {
  return /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`|(?<![A-Za-z0-9_])\*\*([^*]+)\*\*(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])__([^_]+)__(?![A-Za-z0-9_])|~~([^~]+)~~|(?<![A-Za-z0-9_*])\*([^*\n]+)\*(?![A-Za-z0-9_*])/g;
}

function cleanUrl(raw: string): string {
  const t = raw.trim();
  if (t.startsWith("<") && t.endsWith(">")) return t.slice(1, -1).trim();
  return t;
}

function renderInline(source: string, onOpenImage: (src: string, alt: string) => void, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let idx = 0;
  // 每次调用使用独立正则实例，避免递归渲染时共享 lastIndex 被重置导致死循环
  const re = makeInlineRegex();
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    if (m.index > last) out.push(source.slice(last, m.index));
    const key = `${keyPrefix}-${idx++}`;
    if (m[1] !== undefined) {
      // 图片
      const alt = m[1];
      const src = cleanUrl(m[2] ?? "");
      if (isSafeImageSrc(src)) {
        out.push(
          <img
            key={key}
            src={src}
            alt={alt}
            data-testid="md-inline-image"
            onClick={() => onOpenImage(src, alt)}
            style={{ cursor: "zoom-in" }}
          />,
        );
      } else {
        out.push(<span key={key}>{alt || "图片"}</span>);
      }
    } else if (m[3] !== undefined) {
      // 链接
      const label = m[3];
      const href = cleanUrl(m[4] ?? "");
      if (isSafeLinkHref(href)) {
        const external = /^https?:\/\//i.test(href);
        out.push(
          <a
            key={key}
            href={href}
            {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
            style={{ color: "var(--dl-accent)" }}
          >
            {renderInline(label, onOpenImage, `${key}-l`)}
          </a>,
        );
      } else {
        // 危险协议链接：只输出纯文本，不生成 <a> 元素
        out.push(<span key={key}>{label}</span>);
      }
    } else if (m[5] !== undefined) {
      out.push(<code key={key}>{m[5]}</code>);
    } else if (m[6] !== undefined || m[7] !== undefined) {
      out.push(<strong key={key}>{renderInline(m[6] ?? m[7] ?? "", onOpenImage, `${key}-b`)}</strong>);
    } else if (m[8] !== undefined) {
      out.push(<del key={key}>{renderInline(m[8], onOpenImage, `${key}-d`)}</del>);
    } else if (m[9] !== undefined) {
      out.push(<em key={key}>{renderInline(m[9], onOpenImage, `${key}-i`)}</em>);
    }
    last = re.lastIndex;
  }
  if (last < source.length) out.push(source.slice(last));
  return out;
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  if (!t.includes("-")) return false;
  return /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(t);
}

function splitTableRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  return t.split("|").map((cell) => cell.trim());
}

function isSpecialLine(lines: readonly string[], i: number): boolean {
  const line = lines[i] ?? "";
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^```/.test(trimmed)) return true;
  if (/^#{1,6}\s+/.test(trimmed)) return true;
  if (/^\s*([-*+]|\d+\.)\s+/.test(trimmed)) return true;
  if (/^\s*>\s?/.test(trimmed)) return true;
  if (/^(\s*[-*_]){3,}\s*$/.test(trimmed)) return true;
  if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? "")) return true;
  return false;
}

export function SafeMarkdownReader(props: SafeMarkdownReaderProps): ReactElement {
  const source = props.markdownText ?? props.text ?? "";
  const [checkedMap, setCheckedMap] = useState<Record<string, boolean>>({});
  const [lightbox, setLightbox] = useState<{ src: string; alt: string; index: number } | null>(null);
  const [lightboxAnnotations, setLightboxAnnotations] = useState<Annotation[]>([]);

  const galleryImages = useMemo(() => {
    const urls: string[] = [];
    if (props.imageUrls) {
      for (const u of props.imageUrls) if (isSafeImageSrc(u) && !urls.includes(u)) urls.push(u);
    }
    const imgRe = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = imgRe.exec(source)) !== null) {
      const u = cleanUrl(m[2] ?? "");
      if (isSafeImageSrc(u) && !urls.includes(u)) urls.push(u);
    }
    return urls;
  }, [props.imageUrls, source]);

  useEffect(() => {
    setCheckedMap({});
  }, [source]);

  const openImageByUrl = (src: string, alt: string): void => {
    const idx = galleryImages.indexOf(src);
    setLightbox({ src, alt, index: idx >= 0 ? idx : 0 });
  };

  const blocks = useMemo(() => {
    const lines = source.replace(/\r\n/g, "\n").split("\n");
    const nodes: ReactNode[] = [];
    let i = 0;
    let key = 0;
    while (i < lines.length) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      if (!trimmed) {
        i += 1;
        continue;
      }

      if (/^```/.test(trimmed)) {
        const buf: string[] = [];
        i += 1;
        while (i < lines.length && !/^```/.test((lines[i] ?? "").trim())) {
          buf.push(lines[i] ?? "");
          i += 1;
        }
        i += 1; // skip closing fence
        nodes.push(
          <pre key={`code-${key++}`}>
            <code>{buf.join("\n")}</code>
          </pre>,
        );
        continue;
      }

      const h = /^(#{1,6})\s+(.*)$/.exec(trimmed);
      if (h) {
        const level = h[1]!.length;
        const content = renderInline(h[2] ?? "", openImageByUrl, `h-${key}`);
        if (level === 1) nodes.push(<h1 key={`h-${key++}`}>{content}</h1>);
        else if (level === 2) nodes.push(<h2 key={`h-${key++}`}>{content}</h2>);
        else if (level === 3) nodes.push(<h3 key={`h-${key++}`}>{content}</h3>);
        else nodes.push(<h4 key={`h-${key++}`}>{content}</h4>);
        i += 1;
        continue;
      }

      if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? "")) {
        const headers = splitTableRow(line);
        i += 2;
        const bodyRows: string[][] = [];
        while (i < lines.length && (lines[i] ?? "").trim() && (lines[i] ?? "").includes("|")) {
          bodyRows.push(splitTableRow(lines[i] ?? ""));
          i += 1;
        }
        nodes.push(
          <table key={`tbl-${key++}`}>
            <thead>
              <tr>
                {headers.map((hCell, ci) => (
                  <th key={`th-${ci}`}>{renderInline(hCell, openImageByUrl, `th-${key}-${ci}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, ri) => (
                <tr key={`tr-${ri}`}>
                  {headers.map((_h, ci) => (
                    <td key={`td-${ci}`}>{renderInline(row[ci] ?? "", openImageByUrl, `td-${key}-${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>,
        );
        continue;
      }

      // 任务列表与普通无序列表
      if (/^\s*[-*+]\s+/.test(line)) {
        const items: ReactNode[] = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
          const rawLine = lines[i] ?? "";
          const lineIdx = i;
          const taskMatch = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(rawLine);
          const k = key;
          if (taskMatch) {
              const initialChecked = taskMatch[1]!.toLowerCase() === "x";
              const checked = checkedMap[`t-${lineIdx}`] ?? initialChecked;
              const label = taskMatch[2] ?? "";
              items.push(
                <li key={`task-${lineIdx}`} style={{ listStyle: "none", display: "flex", alignItems: "flex-start", gap: 8, margin: "4px 0" }}>
                  <input
                    type="checkbox"
                    checked={checked}
                    aria-label={`任务：${label}`}
                    onChange={() => setCheckedMap((prev) => ({ ...prev, [`t-${lineIdx}`]: !(prev[`t-${lineIdx}`] ?? initialChecked) }))}
                    style={{ marginTop: 3, width: 16, height: 16, accentColor: "var(--sf-btn-primary-bg, #075c63)" }}
                />
                <span style={checked ? { textDecoration: "line-through", opacity: 0.75 } : undefined}>
                  {renderInline(label, openImageByUrl, `tk-${k}`)}
                </span>
              </li>,
            );
          } else {
            const body = rawLine.replace(/^\s*[-*+]\s+/, "");
            items.push(<li key={`ul-${i}`}>{renderInline(body, openImageByUrl, `ul-${k}`)}</li>);
          }
          i += 1;
        }
        nodes.push(<ul key={`ul-block-${key++}`} style={{ paddingLeft: 20, margin: "8px 0" }}>{items}</ul>);
        continue;
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        const items: ReactNode[] = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
          const body = (lines[i] ?? "").replace(/^\s*\d+\.\s+/, "");
          items.push(<li key={`ol-${i}`}>{renderInline(body, openImageByUrl, `ol-${key}`)}</li>);
          i += 1;
        }
        nodes.push(<ol key={`ol-block-${key++}`} style={{ paddingLeft: 24, margin: "8px 0" }}>{items}</ol>);
        continue;
      }

      if (/^\s*>\s?/.test(line)) {
        const parts: string[] = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
          parts.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
          i += 1;
        }
        nodes.push(<blockquote key={`bq-${key++}`}>{renderInline(parts.join(" "), openImageByUrl, `bq-${key}`)}</blockquote>);
        continue;
      }

      if (/^(\s*[-*_]){3,}\s*$/.test(trimmed)) {
        nodes.push(<hr key={`hr-${key++}`} style={{ border: "none", borderTop: "1px solid var(--dl-border)", margin: "12px 0" }} />);
        i += 1;
        continue;
      }

      const paraLines: string[] = [];
      while (i < lines.length && !isSpecialLine(lines, i)) {
        paraLines.push((lines[i] ?? "").trim());
        i += 1;
      }
      if (paraLines.length > 0) {
        nodes.push(<p key={`p-${key++}`}>{renderInline(paraLines.join(" "), openImageByUrl, `p-${key}`)}</p>);
      } else {
        i += 1;
      }
    }
    return nodes;
  }, [source, checkedMap, galleryImages]);

  const handleLightboxAnnotation = async (input: ImageCreateAnnotationInput): Promise<void> => {
    if (props.onSaveRegionAnnotation) {
      await props.onSaveRegionAnnotation({
        kind: "point",
        region: input.region,
        body: input.body,
        mentions: input.mentions,
      });
    }
    // 灯箱内即时展示选框（与外部共享列表互不冲突，按 id 去重）
    const localId = `lightbox_local_${Date.now()}_${Math.round(Math.random() * 1e6)}`;
    const localAnn: Annotation = {
      annotationId: localId,
      krId: "lightbox",
      versionId: "lightbox",
      kind: "point",
      region: input.region,
      body: input.body,
      mentions: input.mentions ?? [],
      author: "owner",
      createdAt: new Date().toISOString(),
      verifiedByOwner: false,
    };
    setLightboxAnnotations((prev) => [...prev, localAnn]);
  };

  const switchLightbox = (delta: number): void => {
    if (galleryImages.length === 0) return;
    const nextIdx = (lightbox!.index + delta + galleryImages.length) % galleryImages.length;
    const nextSrc = galleryImages[nextIdx]!;
    setLightboxAnnotations([]);
    setLightbox({ src: nextSrc, alt: `配图 ${nextIdx + 1}`, index: nextIdx });
  };

  return (
    <div className="sf-dl-markdown-wrap" data-testid="markdown-preview" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="sf-dl-md">{blocks}</div>

      {galleryImages.length > 0 ? (
        <div data-testid="md-image-group" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div className="sf-dl-muted">场景参考图片组（点击可放大与框选批注）</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {galleryImages.map((u, idx) => (
              <button
                key={u}
                type="button"
                onClick={() => openImageByUrl(u, `参考图 ${idx + 1}`)}
                style={{ padding: 0, border: "1px solid var(--dl-border)", borderRadius: 8, background: "none", cursor: "zoom-in", width: props.compact ? 96 : 132, height: props.compact ? 60 : 80, overflow: "hidden" }}
              >
                <img src={u} alt={`参考图 ${idx + 1}`} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <SfDialog layoutKind="reader"
        open={lightbox !== null}
        title={lightbox ? `图片灯箱预览${galleryImages.length > 1 ? `（${lightbox.index + 1} / ${galleryImages.length}）` : ""}` : "图片灯箱预览"}
        width={940}
        onClose={() => {
          setLightbox(null);
          setLightboxAnnotations([]);
        }}
      >
        {lightbox ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {galleryImages.length > 1 ? (
              <div style={{ display: "flex", gap: 8, justifyContent: "space-between" }}>
                <button type="button" className="sf-btn" onClick={() => switchLightbox(-1)}>上一张</button>
                <button type="button" className="sf-btn" onClick={() => switchLightbox(1)}>下一张</button>
              </div>
            ) : null}
            <ImageAnnotator
              src={lightbox.src}
              alt={lightbox.alt}
              annotations={lightboxAnnotations}
              onCreateAnnotation={handleLightboxAnnotation}
            />
          </div>
        ) : null}
      </SfDialog>
    </div>
  );
}
