import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type FetchResult,
  type VaultDocDetailDto,
} from "../../api.ts";
import { Badge, SfGlassModal } from "../../components/Primitives.tsx";
import { formatIso } from "../../utils/format.ts";
import { AtlasIcon, ReaderActions } from "./AtlasUI.tsx";

type Link = VaultDocDetailDto["outgoingLinks"][number];
type Open = (doc: string, line?: number) => void;

type ViewMode = "read" | "source" | "edit-body" | "edit-source";
type SaveStatus = "idle" | "dirty" | "saving" | "saved" | "error" | "conflict";

interface ConflictInfo {
  readonly actualSha256: string | null;
  readonly currentVersion: number | null;
  readonly message: string;
}

export interface DocumentReaderHandle {
  /** Persist any pending draft now. Resolves false when a conflict/failure blocks navigation. */
  readonly flush: () => Promise<boolean>;
  readonly hasUnsaved: () => boolean;
}

const AUTOSAVE_DEBOUNCE_MS = 1100;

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

// ── v3.1 real-file editor helpers ─────────────────────────────────────────────

function toLfText(input: string): string {
  return input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/** LF-normalized frontmatter split (same fence rules as the server-side body editor). */
function splitFrontmatterLf(source: string): { readonly hasFrontmatter: boolean; readonly body: string } {
  let pos = 0;
  let first = true;
  while (pos <= source.length) {
    const nl = source.indexOf("\n", pos);
    const contentEnd = nl < 0 ? source.length : nl;
    const lineEnd = nl < 0 ? source.length : nl + 1;
    const trimmed = source.slice(pos, contentEnd).trim();
    if (first) {
      if (trimmed !== "---") break;
      first = false;
    } else if (trimmed === "---" || trimmed === "...") {
      return { hasFrontmatter: true, body: source.slice(lineEnd) };
    }
    if (nl < 0) break;
    pos = lineEnd;
  }
  return { hasFrontmatter: false, body: source };
}

function rawSourceOf(doc: VaultDocDetailDto): string {
  return toLfText(doc.sourceContent ?? doc.body ?? "");
}

function draftForMode(doc: VaultDocDetailDto, mode: ViewMode): string {
  const source = rawSourceOf(doc);
  return mode === "edit-body" ? splitFrontmatterLf(source).body : source;
}

export interface DocumentReaderProps {
  doc: VaultDocDetailDto;
  line?: number;
  onOpen: Open;
  onBack?: () => void;
  actions: Parameters<typeof ReaderActions>[0];
  editor?: (props: { doc: VaultDocDetailDto }) => ReactNode;
  /** v3.1: receives the imperative flush handle (plain ref object — no forwardRef needed). */
  handleRef?: { current: DocumentReaderHandle | null };
  /** v3.1: called after a successful autosave / reload with the server's fresh detail. */
  onDocUpdated?: (doc: VaultDocDetailDto) => void;
  /** v3.1: owner confirmed moving this document to the trash (real file + history). */
  onTrash?: (doc: VaultDocDetailDto) => Promise<boolean>;
  /** v3.1: transient notice (copy / reload feedback). */
  onNotice?: (message: string) => void;
}

export function DocumentReader(props: DocumentReaderProps) {
  const { doc, line, onOpen, onBack, actions, editor, onTrash, handleRef } = props;

  const [liveDoc, setLiveDoc] = useState<VaultDocDetailDto>(doc);
  const liveDocRef = useRef<VaultDocDetailDto>(doc);
  const [mode, setMode] = useState<ViewMode>(() =>
    line ? "source" : doc.body.length > 150_000 ? "source" : "read");
  const modeRef = useRef<ViewMode>(mode);
  const [draft, setDraft] = useState<string>("");
  const draftRef = useRef<string>("");
  const [baseline, setBaseline] = useState<string>("");
  const baselineRef = useRef<string>("");
  const baseShaRef = useRef<string>(doc.contentSha256 ?? "");
  const [status, setStatus] = useState<SaveStatus>("idle");
  const statusRef = useRef<SaveStatus>("idle");
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const conflictRef = useRef<ConflictInfo | null>(null);
  const dirtyRef = useRef<boolean>(false);
  const savingRef = useRef<Promise<boolean> | null>(null);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef<boolean>(true);
  const runSaveRef = useRef<() => Promise<boolean>>(async () => true);
  const callbacksRef = useRef({
    onDocUpdated: props.onDocUpdated,
    onTrash: props.onTrash,
    onNotice: props.onNotice,
  });
  callbacksRef.current = {
    onDocUpdated: props.onDocUpdated,
    onTrash: props.onTrash,
    onNotice: props.onNotice,
  };
  const [trashOpen, setTrashOpen] = useState<boolean>(false);
  const [trashBusy, setTrashBusy] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [linksOpen, setLinksOpen] = useState<boolean>(false);

  const reading = useRef<HTMLDivElement>(null);
  const progress = useRef<HTMLDivElement>(null);

  const clearTimer = (): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  const updateStatus = (next: SaveStatus): void => {
    statusRef.current = next;
    setStatus(next);
  };

  const scheduleAutosave = (): void => {
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void runSaveRef.current();
    }, AUTOSAVE_DEBOUNCE_MS);
  };

  const doOneSave = async (): Promise<boolean> => {
    const currentMode = modeRef.current;
    if (currentMode !== "edit-body" && currentMode !== "edit-source") return true;
    if (conflictRef.current) return false;
    const sendDraft = draftRef.current;
    if (sendDraft === baselineRef.current) {
      dirtyRef.current = false;
      updateStatus("idle");
      return true;
    }
    const target = liveDocRef.current;
    updateStatus("saving");
    setStatusMessage("");
    let res: FetchResult<VaultDocDetailDto>;
    try {
      res = await fetchSuperfish<VaultDocDetailDto>(
        `/vault/docs/${encodeURIComponent(target.docId)}/content`,
        jsonRequestInit({
          baseSha256: baseShaRef.current,
          content: sendDraft,
          mode: currentMode === "edit-source" ? "source" : "body",
        }, "PUT"),
      );
    } catch (err) {
      res = {
        ok: false,
        code: "NETWORK_UNREACHABLE",
        message: err instanceof Error ? err.message : "保存请求失败",
      };
    }
    if (!mountedRef.current) return res.ok;
    if (res.ok) {
      liveDocRef.current = res.data;
      setLiveDoc(res.data);
      baseShaRef.current = res.data.contentSha256 ?? "";
      baselineRef.current = sendDraft;
      setBaseline(sendDraft);
      const stillDirty = draftRef.current !== sendDraft;
      dirtyRef.current = stillDirty;
      conflictRef.current = null;
      setConflict(null);
      if (stillDirty) {
        updateStatus("dirty");
      } else {
        updateStatus("saved");
        setStatusMessage(`已保存 · v${res.data.currentVersion}`);
      }
      callbacksRef.current.onDocUpdated?.(res.data);
      return true;
    }
    if (res.code === "VAULT_CONFLICT") {
      const detail = (res.detailData ?? null) as
        | { readonly actualSha256?: unknown; readonly currentVersion?: unknown }
        | null;
      const info: ConflictInfo = {
        actualSha256: typeof detail?.actualSha256 === "string" ? detail.actualSha256 : null,
        currentVersion: typeof detail?.currentVersion === "number" ? detail.currentVersion : null,
        message: res.message,
      };
      conflictRef.current = info;
      setConflict(info);
      dirtyRef.current = true;
      updateStatus("conflict");
      setStatusMessage(res.message);
      return false;
    }
    dirtyRef.current = true;
    updateStatus("error");
    setStatusMessage(res.message || "保存失败");
    return false;
  };

  const runSave = async (): Promise<boolean> => {
    clearTimer();
    if (conflictRef.current) return false;
    if (savingRef.current) {
      try { await savingRef.current; } catch { /* reported by the owning call */ }
      if (conflictRef.current) return false;
    }
    while (dirtyRef.current && !conflictRef.current) {
      if (savingRef.current) {
        try { await savingRef.current; } catch { /* re-checked below */ }
        continue;
      }
      const pending = doOneSave();
      savingRef.current = pending;
      let ok = false;
      try {
        ok = await pending;
      } finally {
        if (savingRef.current === pending) savingRef.current = null;
      }
      if (!ok) return false;
      if (!dirtyRef.current) break;
    }
    return !dirtyRef.current && !conflictRef.current;
  };
  runSaveRef.current = runSave;

  useEffect(() => {
    if (!handleRef) return;
    const handle: DocumentReaderHandle = {
      flush: () => runSaveRef.current(),
      hasUnsaved: () => dirtyRef.current || savingRef.current !== null || conflictRef.current !== null,
    };
    handleRef.current = handle;
    return () => {
      if (handleRef.current === handle) handleRef.current = null;
    };
  }, [handleRef]);

  // Adopt fresh server props only while the editor is clean; never clobber unsaved input.
  useEffect(() => {
    if (doc.docId !== liveDocRef.current.docId) return;
    if ((doc.contentSha256 ?? "") === (liveDocRef.current.contentSha256 ?? "")) return;
    if (dirtyRef.current || savingRef.current || conflictRef.current) return;
    liveDocRef.current = doc;
    setLiveDoc(doc);
    baseShaRef.current = doc.contentSha256 ?? "";
    if (modeRef.current === "edit-body" || modeRef.current === "edit-source") {
      const base = draftForMode(doc, modeRef.current);
      draftRef.current = base;
      setDraft(base);
      baselineRef.current = base;
      setBaseline(base);
    }
  }, [doc]);

  useEffect(() => {
    mountedRef.current = true;
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      if (dirtyRef.current || savingRef.current || conflictRef.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    const onPageHide = (): void => {
      if (dirtyRef.current && !conflictRef.current) void runSaveRef.current();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", onPageHide);
      mountedRef.current = false;
      clearTimer();
      // Navigation flushes via the imperative handle first; this is the last-resort flush.
      if (dirtyRef.current && !conflictRef.current) void runSaveRef.current();
    };
  }, []);

  const handleDraftChange = (value: string): void => {
    draftRef.current = value;
    setDraft(value);
    setCopied(false);
    const dirty = value !== baselineRef.current;
    dirtyRef.current = dirty;
    if (conflictRef.current) return; // paused: never overwrite an externally changed file
    if (dirty) {
      updateStatus("dirty");
      setStatusMessage("");
      scheduleAutosave();
    } else {
      clearTimer();
      if (statusRef.current !== "saving") updateStatus("idle");
    }
  };

  const beginEdit = async (nextMode: "edit-body" | "edit-source"): Promise<void> => {
    if (modeRef.current === nextMode) return;
    if ((modeRef.current === "edit-body" || modeRef.current === "edit-source") && dirtyRef.current) {
      const ok = await runSaveRef.current();
      if (!ok) return;
    }
    if (savingRef.current) {
      try { await savingRef.current; } catch { /* reported above */ }
    }
    if (dirtyRef.current || conflictRef.current) return;
    clearTimer();
    setConflict(null);
    conflictRef.current = null;
    const base = draftForMode(liveDocRef.current, nextMode);
    draftRef.current = base;
    setDraft(base);
    baselineRef.current = base;
    setBaseline(base);
    baseShaRef.current = liveDocRef.current.contentSha256 ?? baseShaRef.current;
    dirtyRef.current = false;
    modeRef.current = nextMode;
    setMode(nextMode);
    updateStatus("idle");
    setStatusMessage("");
  };

  const leaveEdit = async (nextMode: "read" | "source"): Promise<void> => {
    if (dirtyRef.current) {
      const ok = await runSaveRef.current();
      if (!ok) return;
    }
    if (savingRef.current) {
      try { await savingRef.current; } catch { /* reported above */ }
    }
    if (dirtyRef.current) return;
    clearTimer();
    modeRef.current = nextMode;
    setMode(nextMode);
    updateStatus("idle");
    setStatusMessage("");
    setConflict(null);
    conflictRef.current = null;
  };

  const reloadFromServer = async (): Promise<void> => {
    clearTimer();
    if (savingRef.current) {
      try { await savingRef.current; } catch { /* ignore */ }
    }
    const target = liveDocRef.current;
    const res = await fetchSuperfish<VaultDocDetailDto>(`/vault/docs/${encodeURIComponent(target.docId)}`);
    if (!mountedRef.current) return;
    if (!res.ok) {
      updateStatus("error");
      setStatusMessage(`重新加载失败：${res.message}`);
      return;
    }
    liveDocRef.current = res.data;
    setLiveDoc(res.data);
    baseShaRef.current = res.data.contentSha256 ?? "";
    conflictRef.current = null;
    setConflict(null);
    dirtyRef.current = false;
    const curMode = modeRef.current;
    if (curMode === "edit-body" || curMode === "edit-source") {
      const base = draftForMode(res.data, curMode);
      draftRef.current = base;
      setDraft(base);
      baselineRef.current = base;
      setBaseline(base);
    }
    updateStatus("idle");
    setStatusMessage("");
    callbacksRef.current.onDocUpdated?.(res.data);
    callbacksRef.current.onNotice?.("已重新加载磁盘上的最新内容，当前未保存的修改已丢弃。");
  };

  const copyDraft = async (): Promise<void> => {
    const text = draftRef.current;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        ok = document.execCommand("copy");
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }
    setCopied(ok);
    callbacksRef.current.onNotice?.(
      ok
        ? "当前文本已复制到剪贴板；可在外部编辑器手动处理后重新加载。"
        : "复制失败，请手动选中编辑区文本复制。",
    );
  };

  const confirmTrash = async (): Promise<void> => {
    if (!onTrash) return;
    setTrashBusy(true);
    try {
      const flushed = await runSaveRef.current();
      if (!flushed) {
        setTrashOpen(false);
        return;
      }
      if (dirtyRef.current || savingRef.current) return;
      const done = await onTrash(liveDocRef.current);
      if (done) setTrashOpen(false);
    } finally {
      if (mountedRef.current) setTrashBusy(false);
    }
  };

  const update = (): void => {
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
  }, [mode]);

  const customEditor = Boolean(editor);
  const isEditing = mode === "edit-body" || mode === "edit-source";
  const canEdit = !customEditor
    && liveDoc.presence === "present"
    && liveDoc.diskChanged !== true
    && typeof liveDoc.sourceContent === "string";
  const editBlockedHint = liveDoc.presence !== "present"
    ? "磁盘文件缺失，无法编辑"
    : liveDoc.diskChanged
      ? "磁盘文件与索引不一致，请先重新加载"
      : !canEdit
        ? "文件不是可编辑的 UTF-8 Markdown"
        : undefined;
  const saveLabel = status === "saving"
    ? "保存中…"
    : status === "saved"
      ? "已保存"
      : status === "conflict"
        ? "已暂停 · 文件冲突"
        : status === "error"
          ? "保存失败"
          : status === "dirty"
            ? "未保存 · 将自动保存"
            : "自动保存已开启";
  const actionsWithTrash = onTrash && liveDoc.presence === "present"
    ? { ...actions, onTrash: () => setTrashOpen(true), trashBusy }
    : actions;

  return (
    <article className="atlas-reader">
      <div className="atlas-tools">
        <div className="atlas-row">
          {onBack && <button className="atlas-icon" type="button" title="返回上篇" aria-label="返回上篇" onClick={onBack}>
            <AtlasIcon name="back" />
          </button>}
          {!editor && <div className="atlas-mode" role="group" aria-label="阅读方式">
            <button type="button" aria-pressed={mode === "read"} onClick={() => void leaveEdit("read")}>阅读</button>
            <button type="button" aria-pressed={mode === "source"} onClick={() => void leaveEdit("source")}>原文</button>
          </div>}
          {!editor && (
            <>
              <button type="button" className="sf-btn sf-btn-sm" aria-pressed={mode === "edit-body"}
                disabled={!canEdit || status === "saving"} title={editBlockedHint ?? "编辑正文（保留 frontmatter 原文）"}
                onClick={() => { if (mode === "edit-body") void leaveEdit("read"); else void beginEdit("edit-body"); }}>
                编辑正文
              </button>
              <button type="button" className="sf-btn sf-btn-sm" aria-pressed={mode === "edit-source"}
                disabled={!canEdit || status === "saving"} title={editBlockedHint ?? "编辑整份 Markdown 原文（含 frontmatter）"}
                onClick={() => { if (mode === "edit-source") void leaveEdit("source"); else void beginEdit("edit-source"); }}>
                编辑原文
              </button>
            </>
          )}
        </div>
        <ReaderActions {...actionsWithTrash} />
        <div className="atlas-progress" ref={progress} />
      </div>
      <div className="atlas-reading" ref={reading} onScroll={update} tabIndex={0} aria-label="文档正文">
        <div className="atlas-paper">
          <div className="atlas-path"><AtlasIcon name="doc" />{liveDoc.relPath}</div>
          <h2>{liveDoc.title}</h2>
          <div className="atlas-row atlas-meta">
            {liveDoc.category && <Badge tone="accent">{liveDoc.category}</Badge>}
            <Badge tone={liveDoc.aiVisible ? "ok" : "warn"}>{liveDoc.aiVisible ? "AI 可见" : "仅人类可见"}</Badge>
            <span>v{liveDoc.currentVersion}</span>
            <span>{formatIso(liveDoc.updatedAt, "minute")} 更新</span>
            {(mode === "source" || isEditing) && line && <Badge tone="warn">第 {line} 行</Badge>}
          </div>
          {liveDoc.analysisSummary && <details className="atlas-summary">
            <summary>分析摘要</summary>{liveDoc.analysisSummary}
          </details>}
          {editor ? editor({ doc: liveDoc })
            : isEditing ? (
              <>
                <div className="atlas-editbar" role="status" aria-live="polite">
                  <span className="atlas-savechip" data-state={status}>{saveLabel}</span>
                  <span className="atlas-meta">
                    {mode === "edit-body"
                      ? "编辑正文 · 自动保留 YAML 原文与换行风格"
                      : "编辑原文 · 整份 Markdown（含 frontmatter）"}
                  </span>
                  <span className="atlas-meta">{draft.length} 字符</span>
                  {statusMessage && <span className="atlas-meta">{statusMessage}</span>}
                  <button type="button" className="sf-btn sf-btn-sm" disabled={status === "saving" || status === "conflict"}
                    onClick={() => void runSaveRef.current()}>
                    {status === "saving" ? "保存中…" : "立即保存"}
                  </button>
                </div>
                {conflict && (
                  <div className="atlas-conflict" role="alert" data-kind="conflict">
                    <strong>文件已被外部修改，请重新加载或保留当前文本</strong>
                    <span>
                      自动保存已暂停，不会覆盖外部修改。磁盘版本
                      {conflict.actualSha256 ? ` ${conflict.actualSha256.slice(0, 12)}…` : "（缺失）"}
                      {conflict.currentVersion !== null ? ` · 当前索引 v${conflict.currentVersion}` : ""}
                      。可复制当前文本后手动处理，或重新加载磁盘上的最新内容（丢弃当前修改）。
                    </span>
                    <div className="atlas-row">
                      <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" onClick={() => void reloadFromServer()}>
                        重新加载（丢弃当前修改）
                      </button>
                      <button type="button" className="sf-btn sf-btn-sm" onClick={() => void copyDraft()}>
                        {copied ? "已复制" : "复制当前文本"}
                      </button>
                    </div>
                  </div>
                )}
                {status === "error" && !conflict && (
                  <div className="atlas-conflict" role="alert" data-kind="error">
                    <strong>保存失败</strong>
                    <span>{statusMessage || "保存请求失败，当前文本仍保留在编辑区。"}</span>
                    <div className="atlas-row">
                      <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" onClick={() => void runSaveRef.current()}>
                        重试保存
                      </button>
                      <button type="button" className="sf-btn sf-btn-sm" onClick={() => void copyDraft()}>
                        {copied ? "已复制" : "复制当前文本"}
                      </button>
                    </div>
                  </div>
                )}
                <textarea
                  className="atlas-editor sf-textarea sf-mono"
                  aria-label={mode === "edit-body" ? "编辑正文 Markdown" : "编辑原文 Markdown"}
                  value={draft}
                  spellCheck={false}
                  onChange={(e) => handleDraftChange(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                      e.preventDefault();
                      void runSaveRef.current();
                    }
                  }}
                />
              </>
            ) : !liveDoc.body ? "（空文档）"
            : mode === "source" ? <Source body={rawSourceOf(liveDoc)} line={line} />
            : <ReadingView doc={liveDoc} open={onOpen} />}
          {!editor && !canEdit && editBlockedHint && liveDoc.presence === "present" && (
            <div className="atlas-meta" style={{ marginTop: 10 }}>{editBlockedHint}</div>
          )}
        </div>
      </div>
      <div className="atlas-links">
        <button type="button" className="atlas-link-toggle" aria-expanded={linksOpen} onClick={() => setLinksOpen(!linksOpen)}>
          <AtlasIcon name="link" />
          <strong>双向链接</strong>
          出链 {liveDoc.outgoingLinks.length} · 反链 {liveDoc.backlinks.length}
          <span>{linksOpen ? "收起" : "展开"}</span>
        </button>
        {linksOpen && <div className="atlas-row">
          {liveDoc.outgoingLinks.map((link) => <WikiLink key={link.linkId} link={link} open={onOpen} />)}
          {liveDoc.backlinks.map((back, i) => (
            <button key={i} className="atlas-wiki" type="button" title={`${back.fromRelPath} 第 ${back.lineNo} 行`}
              onClick={() => onOpen(back.fromDocId, back.lineNo)}>← {back.fromTitle}</button>
          ))}
          {!liveDoc.outgoingLinks.length && !liveDoc.backlinks.length && "此文档暂无双向链接。"}
        </div>}
      </div>
      <SfGlassModal open={trashOpen} title="移入回收站？" width={560}
        onClose={() => { if (!trashBusy) setTrashOpen(false); }}
        subtitle="真实 Markdown 文件会移动到知识库受控回收站目录，保留全部历史版本，可随时恢复或彻底删除。"
        footer={<>
          <button type="button" className="sf-btn sf-btn-ghost" disabled={trashBusy} onClick={() => setTrashOpen(false)}>取消</button>
          <button type="button" className="sf-btn sf-btn-primary" disabled={trashBusy} onClick={() => void confirmTrash()}>
            {trashBusy ? "移入中…" : "确认移入回收站"}
          </button>
        </>}>
        <div className="atlas-form">
          <div><strong>{liveDoc.title}</strong></div>
          <div className="atlas-meta sf-mono">{liveDoc.relPath}</div>
          <div className="atlas-meta">当前版本 v{liveDoc.currentVersion} · AI 可见性设置将一并保留。</div>
          <div className="atlas-meta">删除后文档将从目录、全文检索、标签与图谱中移除；可在「回收站」恢复或二次确认彻底删除。</div>
        </div>
      </SfGlassModal>
    </article>
  );
}
