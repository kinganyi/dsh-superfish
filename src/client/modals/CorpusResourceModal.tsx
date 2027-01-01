import { useEffect, useMemo, useState } from "react";
import type { N1CorpusSegment, N1CorpusSession } from "../../shared/stage-n1-contracts.ts";
import type { LibraryKind, LibrarySnapshot } from "../../domain/library.ts";
import { fetchSuperfish, jsonRequestInit } from "../api.ts";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { SfDialog } from "../components/ui/SfDialog.tsx";

const RESOURCE_KINDS: readonly [Exclude<LibraryKind, "credential" | "note">, string][] = [
  ["machine", "服务器 / 设备连接"],
  ["workspace", "工作区路径"],
  ["dependency", "开发依赖"],
  ["document", "文档与记忆"],
  ["artifact", "项目产出"],
  ["service", "服务与网站"],
];

type Props = {
  readonly open: boolean;
  readonly segment: N1CorpusSegment;
  readonly session: N1CorpusSession;
  readonly text: string;
  readonly onClose: () => void;
  readonly onSubmitted?: (message: string) => void;
};

function sourceLocation(text: string): string {
  const match = text.match(/https?:\/\/[^\s，。）)]+/) ?? text.match(/[A-Za-z]:\\[^\s，。）)]+/) ?? text.match(/(?:^|\s)(\/[^\s，。）)]+)/);
  return (match?.[1] ?? match?.[0] ?? "").trim();
}

export function CorpusResourceModal(props: Props) {
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<Exclude<LibraryKind, "credential" | "note">>("document");
  const [note, setNote] = useState("");
  const [projectId, setProjectId] = useState(props.session.projectId ?? "");
  const [projects, setProjects] = useState<LibrarySnapshot["projects"]>([]);
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const { notice, setNotice, error, setError } = useFeedback();
  const location = useMemo(() => sourceLocation(props.text), [props.text]);

  useEffect(() => {
    if (!props.open) return;
    setTitle(props.session.title || props.text.replace(/\s+/g, " ").slice(0, 40));
    setKind("document");
    setNote("");
    setProjectId(props.session.projectId ?? "");
    setBusy(false); setInvalid(""); setSubmitted(false);
    setNotice(null); setError(null);
  }, [props.open, props.segment.id, props.session.projectId, props.session.title, props.text, setNotice, setError]);

  useEffect(() => {
    if (!props.open || props.session.projectId) return;
    let live = true;
    void fetchSuperfish<LibrarySnapshot>("/library").then((result) => {
      if (live && result.ok) setProjects(result.data.projects);
    });
    return () => { live = false; };
  }, [props.open, props.session.projectId]);

  const submit = async () => {
    if (busy || submitted) return;
    if (!projectId) { setInvalid("请先选择要收入的项目"); return; }
    if (!location) { setInvalid("原话里没有找到可收入的固定路径或链接"); return; }
    if (!title.trim()) { setInvalid("请填写资料标题"); return; }
    setBusy(true); setInvalid(""); setError(null); setNotice(null);
    try {
      const result = await fetchSuperfish<{ saved?: boolean; id?: string }>("/library", jsonRequestInit({
        action: "save",
        projectId,
        input: { kind, title: title.trim(), location, note: note.trim() },
      }));
      if (!result.ok) {
        setError({ code: result.code || "LIBRARY_SAVE_FAILED", message: result.message || "资料收入失败，请重试" });
        return;
      }
      const message = result.data.saved
        ? "已收入项目资料，可在资料管理中查看。"
        : "已进入资料待确认队列，请到资料管理中继续处理。";
      setSubmitted(true); setNotice(message); props.onSubmitted?.(message);
    } catch (err) {
      setError({ code: "NETWORK_ERROR", message: err instanceof Error ? err.message : "资料收入失败，请重试" });
    } finally { setBusy(false); }
  };

  return (
    <SfDialog
      layoutKind="editor"
      open={props.open}
      title="收入项目资料确认"
      width={640}
      onClose={() => props.onClose()}
      dismissOnBackdrop={!busy}
      footer={
        <>
          <button type="button" className="sf-btn" disabled={busy} onClick={props.onClose}>取消</button>
          {!submitted ? <button type="button" className="sf-btn sf-btn-primary" disabled={busy} onClick={() => void submit()}>{busy ? "收入中…" : "确认收入"}</button> : null}
        </>
      }
    >
      <div data-testid="corpus-resource-modal" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <p style={{ margin: 0, fontSize: 15, color: "var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))" }}>确认下面这条原话提到的固定资料，并补充归类和说明。</p>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 15, fontWeight: 500 }}>资料标题<input aria-label="资料标题" className="sf-input" value={title} disabled={busy || submitted} onChange={(e) => setTitle(e.target.value)} /></label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 15, fontWeight: 500 }}>资料类型<select aria-label="资料类型" className="sf-input" value={kind} disabled={busy || submitted} onChange={(e) => setKind(e.target.value as typeof kind)}>
          {RESOURCE_KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        {props.session.projectId ? <p style={{ margin: 0, fontSize: 15 }}>收入项目：{props.session.projectId}</p> : (
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 15, fontWeight: 500 }}>收入项目<select aria-label="收入项目" className="sf-input" value={projectId} disabled={busy || submitted} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">请选择项目</option>{projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
          </select></label>
        )}
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 15, fontWeight: 500 }}>说明<textarea aria-label="资料说明" className="sf-textarea" rows={4} value={note} disabled={busy || submitted} onChange={(e) => setNote(e.target.value)} placeholder="这份资料用于什么？" /></label>
        <div style={{ padding: 12, borderRadius: 8, background: "var(--sf-surface-subtle)", display: "grid", gap: 8, fontSize: 15 }}>
          <strong>来源（只读）</strong>
          <span style={{ fontSize: 15, overflowWrap: "anywhere" }}>{props.session.host} / {props.session.sessionId}</span>
          <span style={{ fontSize: 15 }}>片段 {props.segment.loc}</span>
          <span style={{ fontSize: 15, overflowWrap: "anywhere" }}>固定位置：{location || "原话中没有发现固定路径或链接"}</span>
        </div>
        {invalid ? <div role="alert" style={{ color: "var(--sf-danger)", fontSize: 15 }}>{invalid}</div> : null}
        {notice ? <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} /> : null}
        {error ? (
          <Feedback
            key={error.code + error.message}
            tone="danger"
            code={error.code}
            message={error.message}
            onDismiss={() => setError(null)}
          />
        ) : null}
      </div>
    </SfDialog>
  );
}
