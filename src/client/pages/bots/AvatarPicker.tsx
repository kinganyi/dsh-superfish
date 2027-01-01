import { Feedback } from "../../components/Feedback.tsx";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { parseRobotAvatar, readAvatar, saveAvatar, SUIT_NAMES, type AvatarChoice } from "./avatar.ts";
import { DiverPortrait, Mark, type AvatarBot } from "./Mariners.tsx";

const formats = "image/png,image/jpeg,image/webp";

export async function decodeAvatar(file: File): Promise<ImageBitmap> {
  if (file.size > 8 * 1024 * 1024) throw new Error("图片超过 8 MB，请换一张小一些的图片。");
  const header = String.fromCharCode(...new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  const supported = file.type === "image/png" && header.startsWith("\x89PNG\r\n\x1a\n")
    || file.type === "image/jpeg" && header.startsWith("\xff\xd8\xff")
    || file.type === "image/webp" && header.startsWith("RIFF") && header.endsWith("WEBP");
  if (!supported) throw new Error("请选择 PNG、JPG 或 WebP 图片。");
  const image = await createImageBitmap(file).catch(() => null);
  if (!image) throw new Error("无法读取图片，请检查文件是否损坏。");
  if (image.width * image.height > 24_000_000) {
    image.close();
    throw new Error("图片分辨率过高，请缩小至 2400 万像素以内。");
  }
  return image;
}

// Persist only a static, cropped thumbnail. Neither the original image nor
// metadata such as EXIF coordinates is copied to the preference.
export function cropAvatar(image: ImageBitmap, offset: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 192;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("当前环境无法处理图片，请选择内置头像。");
  const edge = Math.min(image.width, image.height);
  context.imageSmoothingQuality = "high";
  context.drawImage(image, (image.width - edge) * offset / 100, (image.height - edge) * offset / 100,
    edge, edge, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/webp", .9);
}

export function AvatarPicker({ bot, value, onChange, busy, onBusy, disabled, children }: {
  readonly bot: AvatarBot;
  readonly value: AvatarChoice;
  readonly onChange: (next: AvatarChoice) => void;
  readonly busy: boolean;
  readonly onBusy: (busy: boolean) => void;
  readonly disabled?: boolean;
  readonly children?: ReactNode;
}): ReactNode {
  const id = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const source = useRef<ImageBitmap | null>(null);
  const alive = useRef(false);
  const [offset, setOffset] = useState(50);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const locked = disabled || busy;
  const robot = typeof value === "string" ? parseRobotAvatar(value) : null;
  const label = value === null ? "默认头像"
    : typeof value === "number" ? (SUIT_NAMES[value] ?? "默认头像")
      : robot ? `${SUIT_NAMES[robot.index] ?? "配色"}机器人` : "自定义图片";
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      source.current?.close();
      onBusy(false);
    };
  }, [onBusy]);

  const pick = (next: AvatarChoice) => {
    source.current?.close();
    source.current = null;
    setError(null);
    onChange(next);
  };
  const upload = async (file?: File) => {
    if (!file || locked) return;
    onBusy(true);
    setError(null);
    let image: ImageBitmap | null = null;
    try {
      image = await decodeAvatar(file);
      if (!alive.current) return;
      pick(cropAvatar(image, 50));
      setOffset(50);
      if (image.width !== image.height) {
        source.current = image;
        image = null;
      }
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : "无法读取图片。");
    } finally {
      image?.close();
      if (alive.current) onBusy(false);
    }
  };
  const axis = source.current && (source.current.width > source.current.height ? "左右" : "上下");
  return (
    <section className="sf-avatar" aria-label="头像" aria-busy={busy} data-dragging={dragging}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(!locked);
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void upload(event.dataTransfer.files[0]);
      }}
      onPaste={(event) => {
        const file = event.clipboardData.files[0];
        if (!file) return;
        event.preventDefault();
        void upload(file);
      }}>
      <div className="sf-avatar-head">
        <span className="sf-avatar-preview" role="img" aria-label={`头像预览 · ${label}`}>
          <DiverPortrait bot={bot} avatar={value} size={80}/>
        </span>
        {children ?? <div>
          <h3>{bot.name}</h3>
          <span className="sf-crew-meta">选择内置头像，或拖入、粘贴图片。</span>
        </div>}
      </div>
      <div className="sf-crew-row sf-crew-apart">
        <strong role="status">头像 · {busy ? <SfLoading variant="compact" label="读取中…"/> : label}</strong>
        <div className="sf-crew-row">
          <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" disabled={locked || value === null}
            onClick={() => pick(null)}>恢复默认</button>
          <input type="file" ref={fileInput} hidden accept={formats} aria-label="选择头像文件"
            disabled={locked} onChange={(event) => {
              void upload(event.currentTarget.files?.[0]);
              event.currentTarget.value = "";
            }}/>
          <button type="button" className="sf-btn sf-btn-sm" disabled={locked}
            data-dialog-focus={children ? undefined : true} onClick={() => fileInput.current?.click()}>
            <Mark name="upload" size={15}/>上传图片
          </button>
        </div>
      </div>
      {axis && <label className="sf-avatar-crop">
        {axis}取景
        <input type="range" min={0} max={100} value={offset} disabled={locked}
          onChange={(event) => {
            if (!source.current) return;
            const next = Number(event.currentTarget.value);
            setOffset(next);
            onChange(cropAvatar(source.current, next));
          }}/>
      </label>}
      <div className="sf-avatar-suits" role="radiogroup" aria-label="内置头像">
        {SUIT_NAMES.map((name, index) => (
          <label key={name} className="sf-avatar-option" data-selected={index === value}>
            <input type="radio" className="sf-avatar-radio" name={id} value={index} checked={index === value}
              disabled={locked} onChange={() => pick(index)}/>
            <span className="sf-avatar-icon" aria-hidden="true">
              <DiverPortrait bot={bot} avatar={index} size={40}/>
            </span>
            <span className="sf-avatar-name">{name}</span>
            {index === value && (
              <span className="sf-avatar-check" aria-hidden="true">
                <Mark name="check" size={12}/>
              </span>
            )}
          </label>
        ))}
      </div>
      <span className="sf-crew-meta">支持 PNG、JPG、WebP（最大 8 MB），仅保存在本地浏览器。</span>
      {error && <Feedback tone="danger" message={error} onDismiss={() => setError(null)} />}
    </section>
  );
}

export function EditAvatar({ bot, onClose }: {
  readonly bot: AvatarBot;
  readonly onClose: () => void;
}): ReactNode {
  const [choice, setChoice] = useState(() => readAvatar(bot.botId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <SfDialog layoutKind="picker" open title="更换头像" width={560} onClose={() => onClose()}
      footer={<>
        <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" onClick={onClose}>取消</button>
        <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={busy} onClick={() => {
          const problem = saveAvatar(bot.botId, choice);
          if (problem) setError(problem);
          else onClose();
        }}>保存头像</button>
      </>}>
      <AvatarPicker bot={bot} value={choice} onChange={(next) => { setChoice(next); setError(null); }}
        busy={busy} onBusy={setBusy}/>
      {error && <Feedback tone="danger" message={error} onDismiss={() => setError(null)} />}
    </SfDialog>
  );
}
