import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ProjectMembershipDto, RoomMessageAttachmentDto, RoomMessageDto } from "../../api.ts";
import { Glyph } from "../../components/Icons.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import { MSG_KIND_LABEL, PROJECT_ROLE_META } from "../../i18n-labels.ts";
import { createEnterHandler, isImeComposing } from "../../utils/keyboard.ts";
import { shortThreadTag } from "./ChatMessage.tsx";

const MSG_KIND_OPTIONS: readonly SfSelectOption<"broadcast" | "decision" | "handoff" | "status">[] = [
  { value: "broadcast", label: MSG_KIND_LABEL.broadcast!.label },
  { value: "decision", label: "目标拍板", hint: "确认目标或调整权重" },
  { value: "handoff", label: MSG_KIND_LABEL.handoff!.label },
  { value: "status", label: MSG_KIND_LABEL.status!.label },
];

// —— 图片附件约束（与后端 host/room-attachment-validation.ts 保持一致）——
const ATTACHMENT_MAX_COUNT = 4;
const ATTACHMENT_MAX_DATA_URL_LENGTH = 2_000_000;
const ATTACHMENT_MIMES: readonly string[] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

function newAttachmentId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    /* fall through to timestamp id */
  }
  return `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsDataURL(file);
  });
}

export interface ChatDraft {
  readonly body: string;
  readonly kind: RoomMessageDto["kind"];
  readonly recipient: string;
  readonly attachments: readonly RoomMessageAttachmentDto[];
  readonly reply: { threadId: string; snippet: string } | null;
  readonly error: string;
}

export const emptyDraft: ChatDraft = {
  body: "", kind: "broadcast", recipient: "default", attachments: [], reply: null, error: "",
};

export type DraftPatch = Partial<ChatDraft> | ((current: ChatDraft) => Partial<ChatDraft>);

function fitInput(el: HTMLTextAreaElement) {
  const top = el.scrollTop;
  el.style.height = "auto";
  const height = el.scrollHeight;
  el.style.height = Math.min(110, height) + "px";
  el.style.overflowY = height > 110 ? "auto" : "hidden";
  el.scrollTop = top;
}

export function ChatComposer(props: {
  readonly draft: ChatDraft;
  readonly update: (patch: DraftPatch) => void;
  readonly main: boolean;
  readonly unavailable: boolean;
  readonly sending: boolean;
  readonly members: readonly ProjectMembershipDto[];
  readonly onSend: () => void;
  readonly onPreview: (attachment: RoomMessageAttachmentDto) => void;
}): ReactNode {
  const { draft, update, main, members, sending } = props;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [mention, setMention] = useState<{ start: number; end: number } | null>(null);
  const [choice, setChoice] = useState(-1);
  const listId = useId();
  const disabled = sending || props.unavailable;
  const reading = draft.attachments.some(att => !att.dataUrl);
  const options = useMemo(() => {
    const recipients: SfSelectOption[] = [
      { value: "default", label: members.some(x => x.role === "pm") ? "@项目经理" : "默认接收人",
        hint: "默认发给项目经理，无项目经理时发给工作线负责人" },
      ...members.map(m => ({
        value: "member:" + m.membershipId,
        label: "@" + m.botName,
        hint: (PROJECT_ROLE_META[m.role]?.label ?? "负责人") + (m.streamName ? " · " + m.streamName : ""),
      })),
      { value: "all", label: "@所有人", hint: "唤醒项目经理和各工作线负责人" },
      { value: "none", label: "仅留痕", hint: "只记录消息，不唤醒任何 BOT" },
    ];
    return recipients;
  }, [members]);
  const invalid = main && !options.some(o => o.value === draft.recipient);
  const canSend = !disabled && !reading && !invalid && Boolean(draft.body.trim() || draft.attachments.length);
  const matches = mention ? options.filter(o => o.value !== "none" && o.value !== "default" &&
    (o.label + o.hint).toLowerCase().includes(draft.body.slice(mention.start + 1, mention.end).toLowerCase())) : [];
  const mentionOpen = matches.length > 0;

  // Height follows the text and wraps again when the DSH pane changes width.
  useLayoutEffect(() => {
    if (inputRef.current) fitInput(inputRef.current);
  }, [draft.body]);
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || typeof ResizeObserver !== "function") return;
    let width = input.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (input.offsetWidth === width) return;
      width = input.offsetWidth;
      fitInput(input);
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (draft.reply) inputRef.current?.focus();
  }, [draft.reply]);
  useLayoutEffect(() => {
    const menu = inputRef.current?.parentElement?.querySelector(".sf-chat-mentions-menu");
    if (choice >= 0) menu?.children[choice]?.scrollIntoView({ block: "nearest" });
  }, [choice]);

  function chooseMention(recipient: string) {
    if (!mention) return;
    update({ body: draft.body.slice(0, mention.start) + draft.body.slice(mention.end), recipient });
    setMention(null);
    const input = inputRef.current;
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(mention.start, mention.start);
    });
  }

  // Reserve the slots synchronously. A late FileReader cannot re-add a removed
  // image or put it in a different room when the user switches mid-read.
  function addImages(files: File[]) {
    if (disabled || !files.length) return;
    const incoming: { file: File; attachment: RoomMessageAttachmentDto }[] = [];
    let error = "";
    for (const file of files) {
      const mime = file.type.toLowerCase();
      if (incoming.length + draft.attachments.length >= ATTACHMENT_MAX_COUNT) {
        error = "每条消息最多添加 4 张图片";
        break;
      }
      if (!ATTACHMENT_MIMES.includes(mime)) {
        error = "请使用 PNG、JPEG、WebP 或 GIF 图片";
        continue;
      }
      if (!file.size || file.size > ATTACHMENT_MAX_DATA_URL_LENGTH * .75) {
        error = file.size ? "单张图片不能超过约 1.5 MB" : "无法读取空图片";
        continue;
      }
      incoming.push({ file, attachment: {
        id: newAttachmentId(), mime, name: file.name || "粘贴的图片", size: file.size, dataUrl: "",
      } });
    }
    update(current => ({
      attachments: [...current.attachments, ...incoming.map(x => x.attachment)].slice(0, ATTACHMENT_MAX_COUNT),
      error,
    }));
    for (const { file, attachment } of incoming) {
      void readFileAsDataUrl(file).then(dataUrl => {
        if (!dataUrl.startsWith("data:image/")) throw new Error("图片读取失败");
        if (dataUrl.length > ATTACHMENT_MAX_DATA_URL_LENGTH) throw new Error("图片过大，请改用小于 1.5 MB 的图片");
        update(current => ({ attachments: current.attachments.map(att => att.id === attachment.id ? { ...att, dataUrl } : att) }));
      }).catch(err => {
        update(current => current.attachments.some(att => att.id === attachment.id) ? {
          attachments: current.attachments.filter(att => att.id !== attachment.id),
          error: err instanceof Error ? err.message : "图片读取失败，请重试",
        } : {});
      });
    }
    inputRef.current?.focus();
  }

  function send() {
    if (!canSend) return;
    setMention(null);
    props.onSend();
    inputRef.current?.focus({ preventScroll: true });
  }
  const onEnter = createEnterHandler(send, { allowShiftNewline: true });
  const shortcut = "Enter 发送，Shift + Enter 换行";
  const error = invalid ? "原接收人已不在小组内，请重新选择" : draft.error;

  return (
    <div className="sf-chat-compose" data-dragging={dragging}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = disabled ? "none" : "copy";
        setDragging(!disabled);
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={event => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        setDragging(false);
        addImages(Array.from(event.dataTransfer.files));
      }}
    >
      {error && <div className="sf-chat-context" data-error role="alert">
        <span title={error}>{error}</span>
        {!invalid && <button type="button" className="sf-chat-link" aria-label="关闭提示" onClick={() => update({ error: "" })}>
          <Glyph name="close" />
        </button>}
      </div>}
      {main && draft.reply && <div className="sf-chat-context" title="接续讨论串，发送后将重置自动流转计数">
        <Glyph name="reply" size={14} />
        <span>回复 {shortThreadTag(draft.reply.threadId)} · {draft.reply.snippet}</span>
        <button type="button" className="sf-chat-link" disabled={sending} onClick={() => update({ reply: null })}
          aria-label="取消回复" title="改为新话题">
          <Glyph name="close" />
        </button>
      </div>}
      {draft.attachments.length > 0 && <div className="sf-chat-tray">
        {draft.attachments.map(att => <div key={att.id}>
          <button type="button" className="sf-chat-thumbnail" onClick={() => props.onPreview(att)} disabled={!att.dataUrl}
            title={att.name + " · " + Math.ceil(att.size / 1024) + " KB"}>
            {att.dataUrl ? <img src={att.dataUrl} alt={att.name} /> : "读取中"}
          </button>
          <button type="button" aria-label={"移除图片 " + att.name} title="移除图片" disabled={sending}
            onClick={() => update(d => ({ attachments: d.attachments.filter(a => a.id !== att.id), error: "" }))}>
            <Glyph name="close" size={13} />
          </button>
        </div>)}
        <small>{draft.attachments.length} / {ATTACHMENT_MAX_COUNT}</small>
      </div>}
      {mentionOpen && <div className="sf-chat-mentions-menu sf-select-menu" id={listId} role="listbox" aria-label="选择接收人">
        {matches.map((option, i) => (
          <button type="button" key={option.value} role="option" tabIndex={-1}
            className="sf-select-option" id={listId + i} aria-selected={choice === i} data-active={choice === i}
            onMouseEnter={() => setChoice(i)} onMouseDown={event => event.preventDefault()}
            onClick={() => chooseMention(option.value)}>
            <span>{option.label}</span><small>{option.hint}</small>
          </button>
        ))}
      </div>}
      <textarea ref={inputRef} className="sf-textarea" aria-label="输入消息" title={shortcut}
        rows={2} value={draft.body} readOnly={sending} disabled={props.unavailable}
        aria-autocomplete={main ? "list" : undefined} aria-controls={mentionOpen ? listId : undefined}
        aria-activedescendant={mentionOpen && choice >= 0 ? listId + choice : undefined}
        placeholder={props.unavailable ? "请先选择讨论组" : main ? "输入消息，@ 选择成员，或粘贴图片…" : "输入消息，或粘贴图片…"}
        onChange={e => {
          const { value, selectionStart } = e.currentTarget;
          update({ body: value });
          if (!main) return;
          const token = /(?:^|\s)(@[^\s@]{0,32})$/.exec(value.slice(0, selectionStart))?.[1];
          setMention(token ? { start: selectionStart - token.length, end: selectionStart } : null);
          setChoice(-1);
        }}
        onBlur={() => setMention(null)}
        onClick={() => setMention(null)}
        onPaste={event => {
          const images = Array.from(event.clipboardData.items)
            .filter(item => item.kind === "file" && item.type.startsWith("image/"))
            .map(item => item.getAsFile()).filter((file): file is File => !!file);
          if (images.length === 0) return;
          event.preventDefault();
          addImages(images);
        }}
        onKeyDown={e => {
          if (isImeComposing(e)) return;
          if (mentionOpen) {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              setChoice(i => (i + (e.key === "ArrowDown" ? 1 : i < 0 ? 0 : -1) + matches.length) % matches.length);
              return;
            }
            if (e.key === "Escape") {
              e.stopPropagation();
              e.preventDefault();
              setMention(null);
              return;
            }
            if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
              e.preventDefault();
              // Never dispatch an unfinished @ token to the previous recipient.
              chooseMention((matches[choice] ?? matches[0]).value);
              return;
            }
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) setMention(null);
          }
          onEnter(e);
        }}
      />
      <div className="sf-chat-tools">
        <input ref={fileInputRef} type="file" accept={ATTACHMENT_MIMES.join(",")} multiple hidden
          onChange={e => {
            const files = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = "";
            addImages(files);
          }}
        />
        <button type="button" className="sf-btn sf-btn-ghost sf-chat-attach" aria-label="选择图片"
          title="选择、粘贴或拖入图片，最多 4 张，每张约 1.5 MB" disabled={disabled || draft.attachments.length >= ATTACHMENT_MAX_COUNT}
          onClick={() => fileInputRef.current?.click()}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="3" /><circle cx="8.5" cy="9.5" r="1.5" />
            <path d="m4 18 5-5 3 3 4-5 5 5" />
          </svg>
        </button>
        <SfSelect ariaLabel="消息类型" value={draft.kind} options={MSG_KIND_OPTIONS} disabled={disabled}
          onChange={kind => update({ kind })} />
        {main && <SfSelect ariaLabel="接收对象" value={draft.recipient} options={options} placeholder="选择接收人"
          disabled={disabled} onChange={recipient => update({ recipient })} />}
        <button type="button" className="sf-btn sf-btn-primary sf-chat-send" aria-label={sending ? "发送中" : "发送"}
          aria-busy={sending} disabled={!canSend} title={shortcut} onClick={send}>
          <Glyph name={sending ? "refresh" : "send"} size={16} /><span>{sending ? "发送中" : "发送"}</span>
        </button>
      </div>
    </div>
  );
}
