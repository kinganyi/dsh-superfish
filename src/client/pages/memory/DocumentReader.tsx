import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { VaultDocDetailDto } from "../../api.ts";
import { Badge } from "../../components/Primitives.tsx";
import { formatIso } from "../../utils/format.ts";
import { AtlasIcon, ReaderActions } from "./AtlasUI.tsx";

type Link = VaultDocDetailDto["outgoingLinks"][number];
type Open = (doc: string, line?: number) => void;

function linkText(link: Link): string {
  return link.targetRaw.replace(/^\[\[|\]\]$/g, "");
}

function WikiLink({ link, open, children }: { link: Link; open: Open; children?: ReactNode }) {
  const id = link.resolvedDocId;
  const reason = link.resolution === "missing" ? "目标缺失" : "多个匹配";
  return (
    <button type="button" className="atlas-wiki" disabled={!id}
      title={`第 ${link.lineNo} 行 · ${id ? link.targetRaw : reason}`}
      onClick={() => { if (id) open(id); }}>
      {children || `[[${linkText(link)}]]`}{!id && `（${reason}）`}
    </button>
  );
}

// Lightweight reading view. Keep unknown syntax literal, never render HTML or load remote assets.
function inline(text: string, links: Link[] | undefined, open: Open): ReactNode {
  if (text.length > 6000) return text;
  return text.split(/(\[\[[^\]]+\]\]|\x60[^\x60]+\x60|\*\*[^*]+\*\*)/g).map((token, i) => {
    if (i % 2 === 0) return token;
    if (token.startsWith("\x60")) return <code key={i}>{token.slice(1, -1)}</code>;
    if (token.startsWith("**")) return <strong key={i}>{token.slice(2, -2)}</strong>;
    const raw = token.slice(2, -2);
    const target = raw.split(/[|#]/)[0]?.trim();
    const link = links?.find((item) => linkText(item) === target);
    if (!link) return token;
    return <WikiLink key={i} link={link} open={open}>{raw.split("|")[1] ?? raw}</WikiLink>;
  });
}

function ReadingView({ doc, open }: { doc: VaultDocDetailDto; open: Open }) {
  const byLine = useMemo(() => {
    const map = new Map<number, Link[]>();
    for (const link of doc.outgoingLinks) {
      const line = map.get(link.lineNo) ?? [];
      line.push(link);
      map.set(link.lineNo, line);
    }
    return map;
  }, [doc]);
  const lines = doc.body.split(/\r?\n/);
  const boundary = lines[0]?.trim() === "---"
    ? lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(line)) : -1;
  let fence = "";
  const blocks: ReactNode[] = [];
  let code: string[] = [];
  for (let i = boundary + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence)) {
        blocks.push(<pre key={i}>{code.join("\n")}</pre>);
        code = [];
        fence = "";
      } else code.push(line);
      continue;
    }
    if (marker) { fence = marker; continue; }
    if (!line.trim()) continue;
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    const bullet = line.match(/^([ \t]*)[-*+]\s+(.+)$/);
    const content = (str: string) => inline(str, byLine.get(i + 1), open);
    if (heading) {
      if (!blocks.length && heading[2]!.trim() === doc.title.trim()) continue;
      blocks.push(<h3 key={i} data-level={heading[1]!.length}>{content(heading[2]!)}</h3>);
    } else if (bullet) {
      blocks.push(<div key={i} className="atlas-bullet" style={{ marginLeft: Math.min(bullet[1]!.length * 6, 60) }}>
        {content(bullet[2]!)}
      </div>);
    } else if (line.startsWith("> ")) {
      blocks.push(<blockquote key={i}>{content(line.slice(2))}</blockquote>);
    } else if (line === "---") {
      blocks.push(<hr key={i} />);
    } else {
      blocks.push(<p key={i}>{content(line)}</p>);
    }
  }
  return (
    <div className="atlas-prose">
      {boundary > 0 && <details><summary>文档属性</summary><pre>{lines.slice(1, boundary).join("\n")}</pre></details>}
      {blocks}
      {fence && <pre>{code.join("\n")}</pre>}
    </div>
  );
}

function Source({ body, line }: { body: string; line?: number }) {
  const selected = useRef<HTMLElement>(null);
  useEffect(() => {
    selected.current?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [line]);
  if (!line) return <pre className="atlas-source">{body}</pre>;
  const lines = body.split("\n");
  return (
    <pre className="atlas-source">
      {lines.slice(0, line - 1).join("\n")}{line > 1 && "\n"}
      <mark ref={selected} title={`第 ${line} 行`}>{lines[line - 1]}</mark>
      {"\n"}{lines.slice(line).join("\n")}
    </pre>
  );
}

export function DocumentReader(props: {
  doc: VaultDocDetailDto;
  line?: number;
  onOpen: Open;
  onBack?: () => void;
  actions: Parameters<typeof ReaderActions>[0];
  editor?: (props: { doc: VaultDocDetailDto }) => ReactNode;
}) {
  const { doc, line, onOpen, onBack, actions, editor } = props;
  const [source, setSource] = useState(Boolean(line) || doc.body.length > 150_000);
  const [linksOpen, setLinksOpen] = useState(false);
  const reading = useRef<HTMLDivElement>(null);
  const progress = useRef<HTMLDivElement>(null);
  const update = () => {
    const box = reading.current;
    if (!box || !progress.current) return;
    const range = box.scrollHeight - box.clientHeight;
    progress.current.style.transform = `scaleX(${range <= 0 ? 0 : Math.min(1, box.scrollTop / range)})`;
  };
  useEffect(() => {
    const box = reading.current;
    if (!box) return;
    const resize = new ResizeObserver(update);
    resize.observe(box);
    return () => resize.disconnect();
  }, [source]);
  return (
    <article className="atlas-reader">
      <div className="atlas-tools">
        <div className="atlas-row">
          {onBack && <button className="atlas-icon" type="button" title="返回上篇" aria-label="返回上篇" onClick={onBack}>
            <AtlasIcon name="back" />
          </button>}
          {!editor && <div className="atlas-mode" role="group" aria-label="阅读方式">
            <button type="button" aria-pressed={!source} onClick={() => setSource(false)}>阅读</button>
            <button type="button" aria-pressed={source} onClick={() => setSource(true)}>原文</button>
          </div>}
        </div>
        <ReaderActions {...actions} />
        <div className="atlas-progress" ref={progress} />
      </div>
      <div className="atlas-reading" key={String(source)} ref={reading} onScroll={update} tabIndex={0} aria-label="文档正文">
        <div className="atlas-paper">
          <div className="atlas-path"><AtlasIcon name="doc" />{doc.relPath}</div>
          <h2>{doc.title}</h2>
          <div className="atlas-row atlas-meta">
            {doc.category && <Badge tone="accent">{doc.category}</Badge>}
            <Badge tone={doc.aiVisible ? "ok" : "warn"}>{doc.aiVisible ? "AI 可见" : "仅人类可见"}</Badge>
            <span>v{doc.currentVersion}</span>
            <span>{formatIso(doc.updatedAt, "minute")} 更新</span>
            {source && line && <Badge tone="warn">第 {line} 行</Badge>}
          </div>
          {doc.analysisSummary && <details className="atlas-summary">
            <summary>分析摘要</summary>{doc.analysisSummary}
          </details>}
          {editor ? editor({ doc }) : !doc.body ? "（空文档）"
            : source ? <Source body={doc.body} line={line} /> : <ReadingView doc={doc} open={onOpen} />}
        </div>
      </div>
      <div className="atlas-links">
        <button type="button" className="atlas-link-toggle" aria-expanded={linksOpen} onClick={() => setLinksOpen(!linksOpen)}>
          <AtlasIcon name="link" />
          <strong>双向链接</strong>
          出链 {doc.outgoingLinks.length} · 反链 {doc.backlinks.length}
          <span>{linksOpen ? "收起" : "展开"}</span>
        </button>
        {linksOpen && <div className="atlas-row">
          {doc.outgoingLinks.map((link) => <WikiLink key={link.linkId} link={link} open={onOpen} />)}
          {doc.backlinks.map((back, i) => (
            <button key={i} className="atlas-wiki" type="button" title={`${back.fromRelPath} 第 ${back.lineNo} 行`}
              onClick={() => onOpen(back.fromDocId, back.lineNo)}>← {back.fromTitle}</button>
          ))}
          {!doc.outgoingLinks.length && !doc.backlinks.length && "此文档暂无双向链接。"}
        </div>}
      </div>
    </article>
  );
}
