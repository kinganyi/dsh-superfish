import { useRef, useState } from "react";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { decodeAvatar, cropAvatar } from "../../pages/bots/AvatarPicker.tsx";
import { DiverPortrait } from "../../pages/bots/Mariners.tsx";
import {
  ROBOT_AVATAR_STYLES,
  SUIT_NAMES,
  robotAvatarValue,
  saveAvatar,
  type AvatarChoice,
} from "../../pages/bots/avatar.ts";
import type { W3PartnerClient, W3PartnerCreateResult } from "./w3-partner-client.ts";

const avatarStyles = `
.w3-avatar-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(56px,1fr));gap:8px}
.w3-avatar-option{appearance:none;display:grid;place-items:center;min-height:56px;padding:6px;border:1px solid var(--sf-border,#b9c9cc);border-radius:10px;background:var(--sf-surface-subtle,#f4f7f5);color:var(--sf-ink-2,#40515d);cursor:pointer;font-size:15px;line-height:1.2}
.w3-avatar-option:hover:not(:disabled){border-color:var(--sf-zone-accent,#197574);background:var(--sf-surface-hover,#eaf3f1)}
.w3-avatar-option[aria-pressed=true]{border-color:var(--sf-zone-accent,#197574);background:var(--sf-zone-soft,#e2f2ef);box-shadow:0 0 0 1px var(--sf-zone-accent,#197574);color:var(--sf-zone-accent,#197574);font-weight:600}
.w3-avatar-option:focus-visible{outline:2px solid var(--sf-focus-ring,#197574);outline-offset:2px}
.w3-avatar-option:disabled{opacity:.45;cursor:not-allowed}
.w3-avatar-preview{display:grid;place-items:center;width:64px;height:64px;flex:none;border-radius:50%;border:1px solid var(--sf-zone-line,#c6d8d6);background:radial-gradient(circle at 50% 35%,var(--sf-surface,#ffffff),var(--sf-surface-subtle,#eef5f3));overflow:hidden}
.w3-avatar-preview > :is(svg,img){width:64px;height:64px;display:block}
`;

export function W3PartnerCreateDialog({ open, client, onClose, onCreated }: {
  open: boolean;
  client: W3PartnerClient;
  onClose: () => void;
  onCreated: (result: W3PartnerCreateResult) => void;
}) {
  const [name, setName] = useState("");
  const [responsibility, setResponsibility] = useState("");
  const [choice, setChoice] = useState<AvatarChoice>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [createdResult, setCreatedResult] = useState<W3PartnerCreateResult | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const locked = busy || uploading;

  function reset() {
    setName("");
    setResponsibility("");
    setChoice(null);
    setError(null);
    setAvatarError(null);
    setCreatedResult(null);
  }

  function close() {
    if (locked) return;
    const created = createdResult;
    reset();
    if (created) onCreated(created);
    onClose();
  }

  function choose(next: AvatarChoice) {
    if (locked || createdResult) return;
    setError(null);
    setAvatarError(null);
    setChoice(next);
  }

  async function upload(file?: File) {
    if (!file || locked || createdResult) return;
    setUploading(true);
    setError(null);
    setAvatarError(null);
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await decodeAvatar(file);
      setChoice(cropAvatar(bitmap, 50));
    } catch (cause) {
      setAvatarError(cause instanceof Error && cause.message ? cause.message : "无法读取图片，请换一张重试。");
    } finally {
      bitmap?.close?.();
      setUploading(false);
    }
  }

  async function submit() {
    if (locked || createdResult) return;
    if (!name.trim() || !responsibility.trim()) { setError("请填写伙伴名字和一句话职责"); return; }
    setBusy(true);
    setError(null);
    try {
      const created = await client.createPartner({
        name: name.trim(),
        responsibility: responsibility.trim(),
      });
      if (choice !== null) {
        const issue = saveAvatar(created.botId, choice);
        if (issue) {
          // The partner exists; keep the dialog open so the notice is visible and the
          // user cannot accidentally create the same partner twice.
          setCreatedResult(created);
          setName("");
          setResponsibility("");
          setError(`伙伴已创建，但头像未保存：${issue} 请关闭后在伙伴资料里重新选择头像。`);
          return;
        }
      }
      reset();
      onCreated(created);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : "创建失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  const previewBot = { botId: "", name: name.trim() || "新伙伴" };
  return <SfDialog layoutKind="editor" open={open} className="n1b-modal" title="新建伙伴" width={590} onClose={close}
    onRequestClose={() => !locked}
    footer={<>
      <button type="button" className="sf-btn" onClick={close} disabled={locked}>{createdResult ? "关闭" : "取消"}</button>
      <button type="button" className="sf-btn sf-btn-primary" data-testid="w3-partner-create-submit" onClick={() => void submit()} disabled={locked || !!createdResult}>
        {createdResult ? "已创建" : busy ? <SfLoading variant="compact" label="正在创建…" /> : uploading ? <SfLoading variant="compact" label="正在读取头像…" /> : "创建伙伴"}
      </button>
    </>}>
    <style>{avatarStyles}</style>
    <div style={{ display: "flex", flexDirection: "column", gap: 12, fontSize: 15 }}>
      <p style={{ fontSize: 15, margin: 0 }}>先取个名字，写下它擅长的事。选一个喜欢的机器人，或上传一张图片当头像。</p>
      <label style={{ fontSize: 15 }} htmlFor="w3-partner-new-name">伙伴名字</label>
      <input id="w3-partner-new-name" aria-label="伙伴名字" value={name} placeholder="例如：封面设计师阿蓝"
        disabled={locked || !!createdResult}
        onChange={(event) => setName(event.target.value)}
        style={{ fontSize: 15, border: "1px solid var(--sf-border-strong, var(--sf-border, #76868f))", borderRadius: 8, padding: "8px 12px", outline: "none" }} />
      <label style={{ fontSize: 15 }} htmlFor="w3-partner-new-responsibility">一句话职责</label>
      <input id="w3-partner-new-responsibility" aria-label="一句话职责" value={responsibility} placeholder="例如：负责第 3 集宣传海报与封面图设计"
        disabled={locked || !!createdResult}
        onChange={(event) => setResponsibility(event.target.value)}
        style={{ fontSize: 15, border: "1px solid var(--sf-border-strong, var(--sf-border, #76868f))", borderRadius: 8, padding: "8px 12px", outline: "none" }} />
      <span id="w3-partner-avatar-label" style={{ fontSize: 15, fontWeight: 600 }}>选择头像</span>
      <div role="group" aria-labelledby="w3-partner-avatar-label" style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
        <span role="img" aria-label="当前头像预览" className="w3-avatar-preview">
          <DiverPortrait bot={previewBot} avatar={choice} size={64} />
        </span>
        <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start", minWidth: 0, flex: "1 1 200px" }}>
          <span style={{ fontSize: 15, color: "var(--sf-ink-2, #40515d)" }}>
            {choice === null ? "自动推荐：按名字为伙伴配一位机器人"
              : typeof choice === "string" && choice.startsWith("data:image/") ? "已选择本地上传的图片"
                : "已选择机器人造型"}
          </span>
          <input ref={fileInput} type="file" hidden accept="image/png,image/jpeg,image/webp" aria-label="从本地上传头像文件"
            disabled={locked || !!createdResult} onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              void upload(file);
            }} />
          <button type="button" className="sf-btn sf-btn-sm" disabled={locked || !!createdResult}
            onClick={() => fileInput.current?.click()}>上传头像</button>
        </div>
      </div>
      {avatarError && <p role="alert" style={{ fontSize: 15, margin: 0, color: "var(--sf-danger, #b91c1c)" }}>{avatarError}</p>}
      <div className="w3-avatar-grid" role="group" aria-label="头像款式">
        <button type="button" className="w3-avatar-option" aria-label="自动推荐（默认）" title="自动推荐（默认）"
          aria-pressed={choice === null} disabled={locked || !!createdResult} onClick={() => choose(null)}>
          <DiverPortrait bot={previewBot} avatar={null} size={40} />
          <span style={{ fontSize: 15 }}>自动</span>
        </button>
        {ROBOT_AVATAR_STYLES.map((style, order) => {
          const value = robotAvatarValue(style.index, style.fin, style.eyes);
          const label = `机器人头像 ${order + 1}（${SUIT_NAMES[style.index]}）`;
          return <button key={value} type="button" className="w3-avatar-option" aria-label={label} title={label}
            aria-pressed={choice === value} disabled={locked || !!createdResult} onClick={() => choose(value)}>
            <DiverPortrait bot={previewBot} avatar={value} size={44} />
          </button>;
        })}
      </div>
      {error && <p role="alert" style={{ fontSize: 15, margin: 0, color: "var(--sf-danger, #b91c1c)" }}>{error}</p>}
    </div>
  </SfDialog>;
}
