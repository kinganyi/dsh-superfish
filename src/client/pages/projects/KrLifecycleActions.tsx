/**
 * KR lifecycle Owner actions (v3.0 W4 cgap UI).
 *
 * The five Owner-only KR capabilities sit here: propose a KR proposal, revise a KR
 * definition (optimistic version lock), submit delivery evidence, withdraw a pending
 * delivery, and re-verify a delivery. Every action calls the real `/superfish/api/projects/...`
 * route with the existing `fetchSuperfish` envelope: success is shown ONLY when the host
 * answers HTTP 2xx with `ok === true`; a host `error.message` is displayed verbatim.
 * Mount performs zero POST (dialogs open only on an explicit click).
 */
import { useState, type CSSProperties, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type KrDeliveryKindDto,
  type ProjectKeyResultDto,
} from "../../api.ts";
import { Feedback, useFeedback } from "../../components/Feedback.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { krIsoToLocalInput, krLocalInputToIso } from "./krView.ts";

type Refresh = () => Promise<void> | void;

const LABEL_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  fontSize: 15,
  fontWeight: 600,
  color: "var(--sf-ink-2)",
};
const INPUT_STYLE: CSSProperties = { fontSize: 15, width: "100%", boxSizing: "border-box" };
const HINT_STYLE: CSSProperties = { fontSize: 15, fontWeight: 400, color: "var(--sf-ink-3)", lineHeight: 1.5 };
const ERROR_STYLE: CSSProperties = { fontSize: 15, color: "var(--sf-danger)", lineHeight: 1.5 };

const KIND_LABEL: Readonly<Record<KrDeliveryKindDto, string>> = {
  link: "链接 link（URL）",
  path: "文件路径 path",
};

function dialogFooter(props: {
  readonly busy: boolean;
  readonly done: boolean;
  readonly submitLabel: string;
  readonly onClose: () => void;
  readonly onSubmit: () => void;
}): ReactNode {
  if (props.done) {
    return (
      <button type="button" className="sf-btn" onClick={props.onClose}>
        完成
      </button>
    );
  }
  return (
    <>
      <button type="button" className="sf-btn" disabled={props.busy} onClick={props.onClose}>
        取消
      </button>
      <button type="button" className="sf-btn sf-btn-primary" disabled={props.busy} onClick={props.onSubmit}>
        {props.busy ? "处理中…" : props.submitLabel}
      </button>
    </>
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Operation results are floating Feedback cards, never inline paragraphs that move the form.
 * Dialog-hosted cards portal into the dialog's own FeedbackLayer (supplied by SfDialog);
 * row-level actions portal into the page layer. Failures stay until the user closes them.
 */
function KrFeedback({ feedback }: { readonly feedback: ReturnType<typeof useFeedback> }): ReactNode {
  const { notice, setNotice, error, setError } = feedback;
  return (
    <>
      {notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
      {error && (
        <Feedback
          key={error.code + error.message}
          tone="danger"
          code={error.code}
          message={error.message}
          onDismiss={() => setError(null)}
        />
      )}
    </>
  );
}

/** 「提议关键成果」：POST /projects/:key/key-result-proposals → 待 Owner 认可队列（非直接生效）。 */
export function KrProposeButton(props: {
  readonly projectKey: string;
  readonly onChanged?: Refresh;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [deliverable, setDeliverable] = useState("");
  const [visibleOutcome, setVisibleOutcome] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [rationale, setRationale] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [linkKind, setLinkKind] = useState(true);
  const [pathKind, setPathKind] = useState(true);
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const feedback = useFeedback();
  const { setNotice, setError } = feedback;

  const openDialog = (): void => {
    setTitle("");
    setDeliverable("");
    setVisibleOutcome("");
    setAcceptance("");
    setRationale("");
    setDueAt("");
    setLinkKind(true);
    setPathKind(true);
    setInvalid(null);
    setNotice(null);
    setError(null);
    setDone(false);
    setBusy(false);
    setOpen(true);
  };

  const submit = async (): Promise<void> => {
    if (busy) return;
    const t = title.trim();
    const d = deliverable.trim();
    const v = visibleOutcome.trim();
    const a = acceptance.trim();
    if (!t || !d || !v || !a) {
      setInvalid("请填写四项必填：关键成果标题、交付什么、最终看到什么、验收标准");
      return;
    }
    const requiredKinds: KrDeliveryKindDto[] = [];
    if (linkKind) requiredKinds.push("link");
    if (pathKind) requiredKinds.push("path");
    if (requiredKinds.length === 0) {
      setInvalid("请至少选择一种交付类型：链接 link 或文件路径 path");
      return;
    }
    setBusy(true);
    setInvalid(null);
    setError(null);
    setNotice(null);
    try {
      const body: Record<string, unknown> = { title: t, deliverable: d, visibleOutcome: v, acceptance: a, requiredKinds };
      if (rationale.trim()) body.rationale = rationale.trim();
      if (dueAt.trim()) body.dueAt = dueAt.trim();
      const res = await fetchSuperfish<unknown>(
        `/projects/${encodeURIComponent(props.projectKey)}/key-result-proposals`,
        jsonRequestInit(body),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setDone(true);
      setNotice("已提交提议，待你确认后生效");
      await props.onChanged?.();
    } catch (err) {
      setError({ code: "NETWORK_ERROR", message: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="sf-btn sf-btn-sm"
       
        data-sf-cap="kr.propose"
        onClick={openDialog}
      >
        提议关键成果
      </button>
      <SfDialog layoutKind="editor"
        open={open}
        title="提议关键成果"
        subtitle="提交一份关键成果提案，进入待你认可队列（认可后才生效）。"
        width={720}
        onClose={() => setOpen(false)}
        panelStyle={{ maxHeight: "min(860px, 88vh)" }}
        footer={dialogFooter({ busy, done, submitLabel: "提交提议", onClose: () => setOpen(false), onSubmit: () => void submit() })}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <label style={LABEL_STYLE}>
            关键成果标题（必填）
            <input
              aria-label="关键成果标题"
              className="sf-input"
              style={INPUT_STYLE}
              value={title}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label style={LABEL_STYLE}>
            交付什么（必填）
            <textarea
              aria-label="交付什么"
              className="sf-textarea"
              style={INPUT_STYLE}
              rows={3}
              value={deliverable}
              disabled={busy}
              onChange={(e) => setDeliverable(e.target.value)}
            />
          </label>
          <label style={LABEL_STYLE}>
            最终看到什么（必填）
            <textarea
              aria-label="最终看到什么"
              className="sf-textarea"
              style={INPUT_STYLE}
              rows={3}
              value={visibleOutcome}
              disabled={busy}
              onChange={(e) => setVisibleOutcome(e.target.value)}
            />
          </label>
          <label style={LABEL_STYLE}>
            验收标准（必填）
            <textarea
              aria-label="验收标准"
              className="sf-textarea"
              style={INPUT_STYLE}
              rows={3}
              value={acceptance}
              disabled={busy}
              onChange={(e) => setAcceptance(e.target.value)}
            />
          </label>
          <fieldset style={{ border: "1px solid var(--sf-border)", borderRadius: 6, padding: "8px 12px", display: "flex", gap: 12, flexWrap: "wrap", fontSize: 15 }}>
            <legend style={{ fontSize: 15 }}>证据要求（至少选一项）</legend>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 15 }}>
              <input type="checkbox" checked={linkKind} disabled={busy} onChange={(e) => setLinkKind(e.target.checked)} />
              链接 link
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 15 }}>
              <input type="checkbox" checked={pathKind} disabled={busy} onChange={(e) => setPathKind(e.target.checked)} />
              文件路径 path
            </label>
          </fieldset>
          <label style={LABEL_STYLE}>
            依据（选填）
            <input
              aria-label="依据"
              className="sf-input"
              style={INPUT_STYLE}
              value={rationale}
              disabled={busy}
              onChange={(e) => setRationale(e.target.value)}
            />
          </label>
          <label style={LABEL_STYLE}>
            截止日期（选填）
            <input
              aria-label="截止日期"
              className="sf-input"
              style={INPUT_STYLE}
              value={dueAt}
              placeholder="YYYY-MM-DD"
              disabled={busy}
              onChange={(e) => setDueAt(e.target.value)}
            />
          </label>
          {invalid && <div role="alert" style={ERROR_STYLE}>{invalid}</div>}
          <KrFeedback feedback={feedback} />
        </div>
      </SfDialog>
    </>
  );
}

/** 「修订」：PATCH /projects/:key/key-results/:krId，携带当前 version 的 baseVersion 与 edits。 */
export function KrReviseButton(props: {
  readonly projectKey: string;
  readonly kr: ProjectKeyResultDto;
  readonly onChanged?: Refresh;
}): ReactNode {
  const { kr } = props;
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [deliverable, setDeliverable] = useState("");
  const [visibleOutcome, setVisibleOutcome] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const feedback = useFeedback();
  const { setNotice, setError } = feedback;
  const initialDue = krIsoToLocalInput(kr.dueAt);

  const openDialog = (): void => {
    setTitle(kr.title ?? "");
    setDeliverable(kr.deliverable ?? "");
    setVisibleOutcome(kr.visibleOutcome ?? "");
    setAcceptance(kr.acceptance ?? "");
    setDueAt(initialDue);
    setInvalid(null);
    setNotice(null);
    setError(null);
    setDone(false);
    setBusy(false);
    setOpen(true);
  };

  const submit = async (): Promise<void> => {
    if (busy) return;
    if (!title.trim() || !deliverable.trim() || !visibleOutcome.trim() || !acceptance.trim()) {
      setInvalid("关键成果标题、交付什么、最终看到什么、验收标准不能为空");
      return;
    }
    const edits: Record<string, unknown> = {};
    if (title.trim() !== (kr.title ?? "").trim()) edits.title = title.trim();
    if (deliverable.trim() !== (kr.deliverable ?? "").trim()) edits.deliverable = deliverable.trim();
    if (visibleOutcome.trim() !== (kr.visibleOutcome ?? "").trim()) edits.visibleOutcome = visibleOutcome.trim();
    if (acceptance.trim() !== (kr.acceptance ?? "").trim()) edits.acceptance = acceptance.trim();
    if (dueAt !== initialDue) edits.dueAt = krLocalInputToIso(dueAt);
    if (Object.keys(edits).length === 0) {
      setInvalid("没有改动：请至少修改一项后再提交");
      return;
    }
    setBusy(true);
    setInvalid(null);
    setError(null);
    setNotice(null);
    try {
      const res = await fetchSuperfish<ProjectKeyResultDto>(
        `/projects/${encodeURIComponent(props.projectKey)}/key-results/${encodeURIComponent(kr.krId)}`,
        jsonRequestInit({ baseVersion: kr.version, edits }, "PATCH"),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        if (res.code === "KR_VERSION_CONFLICT" || res.code === "HTTP_409") void props.onChanged?.();
        return;
      }
      setDone(true);
      setNotice("修订已保存");
      await props.onChanged?.();
    } catch (err) {
      setError({ code: "NETWORK_ERROR", message: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" className="sf-btn sf-btn-sm" data-sf-cap="kr.revise" onClick={openDialog}>
        修订
      </button>
      <SfDialog layoutKind="editor"
        open={open}
        title="修订关键成果"
        subtitle={`当前版本 v${kr.version} · 提交时携带 baseVersion，防止覆盖他人修改。`}
        width={720}
        onClose={() => setOpen(false)}
        panelStyle={{ maxHeight: "min(860px, 88vh)" }}
        footer={dialogFooter({ busy, done, submitLabel: "保存修订", onClose: () => setOpen(false), onSubmit: () => void submit() })}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <label style={LABEL_STYLE}>
            关键成果标题
            <input aria-label="关键成果标题" className="sf-input" style={INPUT_STYLE} value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label style={LABEL_STYLE}>
            交付什么
            <textarea aria-label="交付什么" className="sf-textarea" style={INPUT_STYLE} rows={3} value={deliverable} disabled={busy} onChange={(e) => setDeliverable(e.target.value)} />
          </label>
          <label style={LABEL_STYLE}>
            最终看到什么
            <textarea aria-label="最终看到什么" className="sf-textarea" style={INPUT_STYLE} rows={3} value={visibleOutcome} disabled={busy} onChange={(e) => setVisibleOutcome(e.target.value)} />
          </label>
          <label style={LABEL_STYLE}>
            验收标准
            <textarea aria-label="验收标准" className="sf-textarea" style={INPUT_STYLE} rows={3} value={acceptance} disabled={busy} onChange={(e) => setAcceptance(e.target.value)} />
          </label>
          <label style={LABEL_STYLE}>
            截止日期
            <input aria-label="截止日期" className="sf-input" style={INPUT_STYLE} type="datetime-local" value={dueAt} disabled={busy} onChange={(e) => setDueAt(e.target.value)} />
          </label>
          {invalid && <div role="alert" style={ERROR_STYLE}>{invalid}</div>}
          <KrFeedback feedback={feedback} />
        </div>
      </SfDialog>
    </>
  );
}

/** 「提交交付」：POST /projects/:key/key-results/:krId/deliveries。kind 只给 requiredKinds 允许项。 */
export function KrSubmitDeliveryButton(props: {
  readonly projectKey: string;
  readonly kr: ProjectKeyResultDto;
  readonly onChanged?: Refresh;
}): ReactNode {
  const { kr } = props;
  const allowedKinds: readonly KrDeliveryKindDto[] =
    kr.requiredKinds && kr.requiredKinds.length > 0 ? kr.requiredKinds : ["link", "path"];
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<KrDeliveryKindDto>(allowedKinds[0] ?? "link");
  const [target, setTarget] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const feedback = useFeedback();
  const { setNotice, setError } = feedback;

  const openDialog = (): void => {
    setKind(allowedKinds[0] ?? "link");
    setTarget("");
    setNote("");
    setInvalid(null);
    setNotice(null);
    setError(null);
    setDone(false);
    setBusy(false);
    setOpen(true);
  };

  const submit = async (): Promise<void> => {
    if (busy) return;
    if (!allowedKinds.includes(kind)) {
      setInvalid("请选择该关键成果允许的交付类型");
      return;
    }
    if (!target.trim()) {
      setInvalid("请填写交付目标：链接 URL 或成果文件路径");
      return;
    }
    setBusy(true);
    setInvalid(null);
    setError(null);
    setNotice(null);
    try {
      const body: Record<string, unknown> = { kind, target: target.trim() };
      if (note.trim()) body.note = note.trim();
      const res = await fetchSuperfish<unknown>(
        `/projects/${encodeURIComponent(props.projectKey)}/key-results/${encodeURIComponent(kr.krId)}/deliveries`,
        jsonRequestInit(body),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setDone(true);
      setNotice("交付已提交");
      await props.onChanged?.();
    } catch (err) {
      setError({ code: "NETWORK_ERROR", message: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" className="sf-btn sf-btn-sm" data-sf-cap="delivery.submit" onClick={openDialog}>
        提交交付
      </button>
      <SfDialog layoutKind="editor"
        open={open}
        title="提交 KR 交付证据"
        subtitle={`「${kr.title ?? kr.krId}」· 提交后进入待验收`}
        width={680}
        onClose={() => setOpen(false)}
        panelStyle={{ maxHeight: "min(860px, 88vh)" }}
        footer={dialogFooter({ busy, done, submitLabel: "提交交付", onClose: () => setOpen(false), onSubmit: () => void submit() })}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <label style={LABEL_STYLE}>
            交付类型
            <select
              aria-label="交付类型"
              className="sf-input"
              style={INPUT_STYLE}
              value={kind}
              disabled={busy || allowedKinds.length <= 1}
              onChange={(e) => setKind(e.target.value as KrDeliveryKindDto)}
            >
              {allowedKinds.map((k) => (
                <option key={k} value={k}>{KIND_LABEL[k] ?? k}</option>
              ))}
            </select>
          </label>
          <label style={LABEL_STYLE}>
            交付目标（必填）
            <input
              aria-label="交付目标"
              className="sf-input"
              style={INPUT_STYLE}
              value={target}
              placeholder={kind === "link" ? "https://…" : "成果区或会话工作区内的文件路径"}
              disabled={busy}
              onChange={(e) => setTarget(e.target.value)}
            />
          </label>
          <label style={LABEL_STYLE}>
            备注（选填）
            <textarea aria-label="交付备注" className="sf-textarea" style={INPUT_STYLE} rows={2} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} />
          </label>
          <div style={HINT_STYLE}>{`该关键成果要求的交付类型：${allowedKinds.map((k) => KIND_LABEL[k] ?? k).join("、")}`}</div>
          {invalid && <div role="alert" style={ERROR_STYLE}>{invalid}</div>}
          <KrFeedback feedback={feedback} />
        </div>
      </SfDialog>
    </>
  );
}

/** 「撤回」：POST …/deliveries/:deliveryId/withdraw（仅待验收 delivered 可撤，二次确认）。 */
export function KrDeliveryWithdrawButton(props: {
  readonly projectKey: string;
  readonly krId: string;
  readonly deliveryId: string;
  readonly onChanged?: Refresh;
}): ReactNode {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const feedback = useFeedback();
  const { setNotice, setError } = feedback;

  const confirm = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetchSuperfish<unknown>(
        `/projects/${encodeURIComponent(props.projectKey)}/key-results/${encodeURIComponent(props.krId)}/deliveries/${encodeURIComponent(props.deliveryId)}/withdraw`,
        jsonRequestInit({}),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setArmed(false);
      setNotice("已撤回该次交付");
      await props.onChanged?.();
    } catch (err) {
      setError({ code: "NETWORK_ERROR", message: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 15 }}>
      {!armed ? (
        <button
          type="button"
          className="sf-btn sf-btn-sm"
         
          data-sf-cap="delivery.withdraw"
          disabled={busy}
          onClick={() => setArmed(true)}
        >
          撤回
        </button>
      ) : (
        <>
          <span style={{ fontSize: 15 }}>确认撤回该次交付？</span>
          <button type="button" className="sf-btn sf-btn-danger sf-btn-sm" disabled={busy} onClick={() => void confirm()}>
            {busy ? "处理中…" : "确认撤回"}
          </button>
          <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => { setArmed(false); setError(null); }}>
            取消
          </button>
        </>
      )}
      <KrFeedback feedback={feedback} />
    </span>
  );
}

/** 「重验」：POST …/deliveries/:deliveryId/reverify。 */
export function KrDeliveryReverifyButton(props: {
  readonly projectKey: string;
  readonly krId: string;
  readonly deliveryId: string;
  readonly onChanged?: Refresh;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const feedback = useFeedback();
  const { setNotice, setError } = feedback;

  const reverify = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetchSuperfish<{ readonly changed?: boolean }>(
        `/projects/${encodeURIComponent(props.projectKey)}/key-results/${encodeURIComponent(props.krId)}/deliveries/${encodeURIComponent(props.deliveryId)}/reverify`,
        jsonRequestInit({}),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setNotice(res.data?.changed === true ? "已重验：证据已变化" : "已重验：证据有效");
      await props.onChanged?.();
    } catch (err) {
      setError({ code: "NETWORK_ERROR", message: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 15 }}>
      <button type="button" className="sf-btn sf-btn-sm" data-sf-cap="delivery.reverify" disabled={busy} onClick={() => void reverify()}>
        {busy ? "处理中…" : "重验"}
      </button>
      <KrFeedback feedback={feedback} />
    </span>
  );
}
