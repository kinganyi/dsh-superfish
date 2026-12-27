/**
 * `<ForwardDialog>` — three-level forwarding: 发给伙伴 / 另一个会话 / 跨工具转达.
 *
 * Within one open dialog each distinct operation has its own stable retry key.
 * "另一个会话" defaults to a draft placement; only an
 * explicit checkbox adds `immediateSend: true`.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { SAMPLE2_DEFAULT_FORWARD_PEERS } from "../surface-dsh/sample2-defaults.ts";
import type { ForwardDialogPeer, ForwardRequest, ForwardResult } from "../surface-dsh/sample2-types.ts";
import { SAMPLE2_API_BASE, makeSample2RequestId, sample2PostJson } from "./sample2-client.ts";

export type ForwardDialogTab = "peer" | "session" | "cross";

const FORWARD_DIALOG_CSS =
  '[data-testid="forward-dialog"] button, [data-testid="forward-dialog"] select, [data-testid="forward-dialog"] input, [data-testid="forward-dialog"] textarea { font-size: 15px; }';

export interface ForwardDialogProps {
  readonly open: boolean;
  readonly selectedText: string;
  readonly sourceLabel: string;
  readonly sourceSessionUid?: string;
  readonly onClose: () => void;
  readonly onDone?: (result: ForwardResult) => void;
  readonly apiBase?: string;
  readonly peers?: readonly ForwardDialogPeer[];
  readonly capturedAt?: string;
}

export interface CrossToolCardInput {
  readonly selectedText: string;
  readonly sourceLabel: string;
  readonly sourceSessionUid?: string;
  readonly capturedAt?: string;
}

export function buildCrossToolCardMarkdown(input: CrossToolCardInput): string {
  const time = input.capturedAt ?? new Date().toISOString();
  const lines = [
    "### 跨工具转达卡",
    `来源：${input.sourceLabel || "当前会话"}`,
    `时间：${time}`,
  ];
  if (input.sourceSessionUid) lines.push(`来源会话：${input.sourceSessionUid}`);
  lines.push("", "正文：", input.selectedText, "", "（以上内容来自 SuperFish 会话，供参考）");
  return lines.join("\n");
}

export function ForwardDialog(props: ForwardDialogProps): ReactElement {
  const apiBase = props.apiBase ?? SAMPLE2_API_BASE;
  const peers = props.peers ?? SAMPLE2_DEFAULT_FORWARD_PEERS;
  const [tab, setTab] = useState<ForwardDialogTab>("peer");
  const [peerChoice, setPeerChoice] = useState<string | null>(null);
  const [sessionChoice, setSessionChoice] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [immediate, setImmediate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ForwardResult | null>(null);
  const [crossMarkdown, setCrossMarkdown] = useState("");
  const [copied, setCopied] = useState(false);
  const [copiedFallback, setCopiedFallback] = useState(false);
  const busyRef = useRef(false);
  const requestIds = useRef(new Map<string, string>());

  useEffect(() => {
    if (!props.open) return;
    setTab("peer");
    setPeerChoice(null);
    setSessionChoice(null);
    setNote("");
    setImmediate(false);
    setBusy(false);
    setError(null);
    setReceipt(null);
    busyRef.current = false;
    requestIds.current = new Map();
    return () => { requestIds.current = new Map(); };
  }, [props.open]);

  useEffect(() => {
    setReceipt(null);
    setError(null);
    setCrossMarkdown("");
    setCopied(false);
    setCopiedFallback(false);
  }, [props.open, props.selectedText, props.sourceLabel, props.sourceSessionUid, tab, peerChoice, sessionChoice, immediate, note]);

  const defaultPeerId = useMemo(() => {
    const preferred = peers.find((p) => p.name.includes("老白"));
    return (preferred ?? peers[0])?.botId ?? "";
  }, [peers]);
  const peerId = peerChoice ?? defaultPeerId;

  const defaultSession = useMemo(
    () => peers.find((p) => Boolean(p.sessionUid) && p.name.includes("阿蓝")) ?? peers.find((p) => Boolean(p.sessionUid)),
    [peers],
  );
  const targetSession =
    peers.find((p) => p.botId === sessionChoice || p.sessionUid === sessionChoice) ?? defaultSession;

  const localMarkdown = useMemo(
    () =>
      buildCrossToolCardMarkdown({
        selectedText: props.selectedText,
        sourceLabel: props.sourceLabel,
        sourceSessionUid: props.sourceSessionUid,
        capturedAt: props.capturedAt,
      }),
    [props.selectedText, props.sourceLabel, props.sourceSessionUid, props.capturedAt],
  );
  const cardMarkdown = crossMarkdown || localMarkdown;

  const submit = async (payload: Omit<ForwardRequest, "requestId">): Promise<void> => {
    if (busyRef.current) return;
    const ids = requestIds.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setReceipt(null);
    try {
      const signature = JSON.stringify([
        payload.kind, payload.immediateSend === true, payload.targetBotId, payload.targetSessionUid,
        payload.text.replace(/\r\n?/g, "\n"), payload.note?.trim() ?? "", payload.sourceLabel, payload.sourceSessionUid,
      ]);
      const requestId = ids.get(signature) ?? makeSample2RequestId("fwd");
      ids.set(signature, requestId);
      const body: ForwardRequest = { ...payload, requestId };
      if (body.kind === "cross_tool") {
        setCopied(false);
        setCopiedFallback(false);
        const result = await sample2PostJson<ForwardResult>(apiBase, "/forward", body).catch(() => null);
        if (requestIds.current !== ids) return;
        const markdown = result?.copyMarkdown || cardMarkdown;
        setCrossMarkdown(markdown);
        await handleCopy(markdown);
        return;
      }
      const result = await sample2PostJson<ForwardResult>(apiBase, "/forward", body);
      if (requestIds.current !== ids) return;
      setReceipt(result);
      props.onDone?.(result);
    } catch {
      if (requestIds.current === ids) setError("转发未成功，请再试一次");
    } finally {
      if (requestIds.current === ids) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const handlePeerSend = (): void => {
    if (!peerId) {
      setError("请先选择伙伴");
      return;
    }
    void submit({
      kind: "to_peer",
      targetBotId: peerId,
      text: props.selectedText,
      note: note.trim(),
      sourceLabel: props.sourceLabel,
      ...(props.sourceSessionUid ? { sourceSessionUid: props.sourceSessionUid } : {}),
    });
  };

  const handleSessionSend = (): void => {
    if (!targetSession?.sessionUid) {
      setError("请先选择目标会话");
      return;
    }
    const payload: Omit<ForwardRequest, "requestId"> = {
      kind: "to_session",
      targetSessionUid: targetSession.sessionUid,
      text: props.selectedText,
      note: note.trim(),
      sourceLabel: props.sourceLabel,
      ...(props.sourceSessionUid ? { sourceSessionUid: props.sourceSessionUid } : {}),
    };
    if (immediate) {
      (payload as { immediateSend?: boolean }).immediateSend = true;
    }
    void submit(payload);
  };

  const handleCopy = async (text: string): Promise<void> => {
    const ids = requestIds.current;
    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (requestIds.current !== ids) return;
    if (!ok && typeof document !== "undefined") {
      try {
        const area = document.createElement("textarea");
        area.value = text;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        const exec = (document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand;
        ok = typeof exec === "function" ? Boolean(exec.call(document, "copy")) : false;
        area.remove();
        if (ok) setCopiedFallback(true);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopied(true);
    } else {
      setError("复制未成功，请手动选择文本复制");
    }
  };

  const tabButton = (value: ForwardDialogTab, label: string, testId: string): ReactElement => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === value}
      data-testid={testId}
      disabled={busy}
      onClick={() => setTab(value)}
      style={{ fontWeight: tab === value ? 700 : 400, padding: "4px 8px" }}
    >
      {label}
    </button>
  );

  return (
    <SfDialog open={props.open} title="转发" width={660} onClose={() => props.onClose()}>
      <div data-testid="forward-dialog" style={{ fontSize: 15 }}>
        <style>{FORWARD_DIALOG_CSS}</style>
        <div role="tablist" aria-label="转发方式" style={{ display: "flex", gap: 4, marginBottom: 8 }}>
          {tabButton("peer", "发给伙伴", "forward-tab-peer")}
          {tabButton("session", "另一个会话", "forward-tab-session")}
          {tabButton("cross", "跨工具转达", "forward-tab-cross")}
        </div>
        <div data-testid="forward-selected-text" style={{ borderLeft: "3px solid #d1d5db", paddingLeft: 8, marginBottom: 8, whiteSpace: "pre-wrap" }}>
          {props.selectedText}
        </div>

        {tab === "peer" ? (
          <div data-testid="forward-pane-peer">
            <label>
              发给伙伴
              <select
                aria-label="发给伙伴"
                data-testid="forward-peer-select"
                value={peerId}
                disabled={busy}
                onChange={(event) => setPeerChoice(event.target.value)}
              >
                {peers.map((peer) => (
                  <option key={peer.botId} value={peer.botId}>
                    {peer.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              附言
              <input
                aria-label="附言"
                data-testid="forward-note-input"
                value={note}
                disabled={busy}
                placeholder="按这段改成 6 个镜头"
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
            <button type="button" data-testid="forward-peer-send" disabled={busy} onClick={handlePeerSend}>
              发送
            </button>
          </div>
        ) : null}

        {tab === "session" ? (
          <div data-testid="forward-pane-session">
            <label>
              目标会话
              <select
                aria-label="目标会话"
                data-testid="forward-session-select"
                value={targetSession?.botId ?? ""}
                disabled={busy}
                onChange={(event) => { setSessionChoice(event.target.value); setImmediate(false); }}
              >
                {peers
                  .filter((peer) => Boolean(peer.sessionUid))
                  .map((peer) => (
                    <option key={peer.botId} value={peer.botId}>
                      {peer.name}
                    </option>
                  ))}
              </select>
            </label>
            <div data-testid="forward-draft-notice" style={{ background: "#fef3c7", padding: 6, margin: "6px 0" }}>
              将把 1 段对话放入目标会话输入框草稿，由你确认后再发（推荐，防发错窗）
            </div>
            <label style={{ display: "block" }}>
              <input
                type="checkbox"
                data-testid="forward-immediate-checkbox"
                checked={immediate}
                disabled={busy}
                onChange={(event) => setImmediate(event.target.checked)}
              />
              立即发送（我已确认目标会话无误）
            </label>
            <button type="button" data-testid="forward-session-send" disabled={busy} onClick={handleSessionSend}>
              {immediate ? "立即发送" : "放入草稿"}
            </button>
          </div>
        ) : null}

        {tab === "cross" ? (
          <div data-testid="forward-pane-cross">
            <pre data-testid="cross-tool-card" style={{ whiteSpace: "pre-wrap", background: "#f9fafb", padding: 8 }}>
              {cardMarkdown}
            </pre>
            <button
              type="button"
              data-testid="forward-copy-button"
              data-copy-fallback={copiedFallback ? "exec-command" : undefined}
              disabled={busy}
              onClick={() => void submit({
                kind: "cross_tool",
                text: props.selectedText,
                sourceLabel: props.sourceLabel,
                ...(props.sourceSessionUid ? { sourceSessionUid: props.sourceSessionUid } : {}),
              })}
            >
              {copied ? "已复制到剪贴板" : "一键复制转达内容"}
            </button>
            {copiedFallback ? <span data-testid="forward-copy-fallback">已使用本地复制方式</span> : null}
          </div>
        ) : null}

        {error ? (
          <div data-testid="forward-error" role="status" style={{ color: "#b91c1c", marginTop: 6 }}>
            {error}
          </div>
        ) : null}
        {receipt ? (
          <div data-testid="forward-receipt" style={{ marginTop: 8, borderTop: "1px solid #e5e7eb", paddingTop: 6 }}>
            <div>{receipt.receiptMessage || "已处理"}</div>
            {receipt.deduplicated ? <div>（未重复发送）</div> : null}
            {receipt.mode === "placed_in_draft" ? (
              <div data-testid="forward-draft-preview">
                <div>已放入目标输入框草稿，由你确认后再发</div>
                <pre style={{ whiteSpace: "pre-wrap" }}>{receipt.draftText ?? ""}</pre>
              </div>
            ) : null}
            {receipt.mode === "sent_to_session" ? (
              <a data-testid="forward-immediate-link" href={receipt.openSessionUrl || "#"}>
                立即发送
              </a>
            ) : null}
          </div>
        ) : null}
      </div>
    </SfDialog>
  );
}
