/**
 * PartnerBackdropDialog — single-layer SfDialog for choosing a local partner
 * backdrop: pick a preset watercolor, upload a local image (compressed in the
 * browser), or restore the deterministic default. Stored only in this browser
 * under `dsh-superfish:partner-bg:v1:<botId>`.
 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import { SfButton, SfDialog } from "../ui/index.ts";
import { trapTabKey } from "./focusUtils.ts";
import { assetUrl, type PartnerDef } from "./model.ts";
import {
  PARTNER_BACKDROP_PRESETS,
  backdropWashIndex,
  prepareBackdropUpload,
  readPartnerBackdrop,
  savePartnerBackdrop,
} from "./partnerBackdrop.ts";

export interface PartnerBackdropDialogProps {
  readonly partner: PartnerDef;
  readonly onClose: () => void;
}

function BackdropThumb(props: { readonly file: string; readonly alt: string }): ReactElement {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [props.file]);
  if (failed) {
    return <span className={`sfp-backdrop-thumb sfp-art-wash sfp-wash-${backdropWashIndex(props.file)}`} aria-hidden="true" />;
  }
  return (
    <img
      className="sfp-backdrop-thumb"
      src={assetUrl(props.file)}
      alt={props.alt}
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

export function PartnerBackdropDialog(props: PartnerBackdropDialogProps): ReactElement {
  const { partner } = props;
  const current = readPartnerBackdrop(partner.botId);
  const [presetSelected, setPresetSelected] = useState<string | null>(
    current?.kind === "preset" ? current.file : null,
  );
  const [customReady, setCustomReady] = useState<string | null>(
    current?.kind === "custom" ? current.dataUrl : null,
  );
  const [fileName, setFileName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const firstPresetRef = useRef<HTMLButtonElement | null>(null);
  const panelBodyRef = useRef<HTMLDivElement | null>(null);

  // SfDialog is deliberately non-trapping, so the whole dialog panel (header
  // close + preset picks + upload trigger + footer actions) gets one focus
  // cycle here. Never trap only the body: that made footer buttons unreachable.
  useEffect(() => {
    const panel = panelBodyRef.current?.closest<HTMLElement>('[role="dialog"]') ?? null;
    if (!panel) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      trapTabKey(event, panel);
    };
    panel.addEventListener("keydown", onKeyDown);
    // Initial focus lands on the first preset; do not pass SfDialog's
    // initialFocusRef here because it would also replace returnFocusTo (the
    // page trigger) with an element that unmounts with the dialog.
    firstPresetRef.current?.focus({ preventScroll: true });
    return () => panel.removeEventListener("keydown", onKeyDown);
  }, []);

  const choosePreset = (file: string): void => {
    if (busy) return;
    setPresetSelected(file);
    setCustomReady(null);
    setFileName(null);
    setError(null);
    setNotice(null);
  };

  const handleFile = async (file: File | null): Promise<void> => {
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await prepareBackdropUpload(file);
    if (!result.ok) {
      setError(result.error);
      setBusy(false);
      return;
    }
    setCustomReady(result.dataUrl);
    setPresetSelected(null);
    setFileName(file.name);
    setNotice("图片已在本机压缩好，点「保存这张背景」后生效。");
    setBusy(false);
  };

  const save = (): void => {
    if (busy) return;
    let choice: { readonly kind: "preset"; readonly file: string } | { readonly kind: "custom"; readonly dataUrl: string } | null = null;
    if (customReady) choice = { kind: "custom", dataUrl: customReady };
    else if (presetSelected) choice = { kind: "preset", file: presetSelected };
    if (!choice) {
      setError("请先选择一张水彩画片，或上传自己的图片。");
      setNotice(null);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    const issue = savePartnerBackdrop(partner.botId, choice);
    setBusy(false);
    if (issue) {
      setError(issue);
      return;
    }
    props.onClose();
  };

  const restoreDefault = (): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const issue = savePartnerBackdrop(partner.botId, null);
    setBusy(false);
    if (issue) {
      setError(issue);
      return;
    }
    props.onClose();
  };

  return (
    <SfDialog
      open
      title={`给「${partner.name}」换背景`}
      subtitle="自定义背景仅保存在本机浏览器，对本机生效；不影响其它电脑。"
      width={760}
      data-testid="partner-backdrop-dialog"
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <SfButton
            size="sm"
            variant="secondary"
            disabled={busy}
            data-testid="partner-bg-restore-btn"
            onClick={restoreDefault}
          >
            恢复默认专属背景
          </SfButton>
          <SfButton
            size="sm"
            variant="ghost"
            disabled={busy}
            data-testid="partner-bg-cancel-btn"
            onClick={props.onClose}
          >
            取消
          </SfButton>
          <SfButton
            size="sm"
            variant="primary"
            disabled={busy || (!customReady && !presetSelected)}
            data-testid="partner-bg-save-btn"
            onClick={save}
          >
            {busy ? "正在保存…" : "保存这张背景"}
          </SfButton>
        </>
      }
    >
      <div ref={panelBodyRef} className="sfp-backdrop-panel">
        <section className="sfp-backdrop-section" aria-label="从水彩画片库挑选">
          <h3 className="sfp-backdrop-section-title">从水彩画片库挑选</h3>
          <div className="sfp-backdrop-grid">
            {PARTNER_BACKDROP_PRESETS.map((preset, index) => {
              const active = presetSelected === preset.file && customReady === null;
              return (
                <button
                  ref={index === 0 ? firstPresetRef : undefined}
                  key={preset.file}
                  type="button"
                  className="sfp-backdrop-option"
                  data-active={active ? "true" : "false"}
                  aria-pressed={active}
                  aria-label={`选择画片：${preset.label}`}
                  data-testid={`partner-bg-preset-${index}`}
                  data-file={preset.file}
                  disabled={busy}
                  onClick={() => choosePreset(preset.file)}
                >
                  <BackdropThumb file={preset.file} alt={preset.label} />
                  <span>{preset.label}</span>
                </button>
              );
            })}
          </div>
        </section>

        <section className="sfp-backdrop-section" aria-label="上传自己的图片">
          <h3 className="sfp-backdrop-section-title">上传自己的图片</h3>
          <div className="sfp-backdrop-upload-row">
            <SfButton
              size="sm"
              variant="secondary"
              disabled={busy}
              data-testid="partner-bg-upload-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              选择本地图片
            </SfButton>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              aria-label="上传背景图片"
              tabIndex={-1}
              data-testid="partner-bg-file-input"
              className="sfp-file-input"
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files && event.target.files[0] ? event.target.files[0] : null;
                void handleFile(file);
              }}
            />
          </div>
          <span className="sfp-muted-hint">
            支持 PNG、JPG、WebP；会等比缩到宽不超过 960px、高不超过 400px 并压成 WebP 后只存在本机。
          </span>
          {fileName ? <span className="sfp-muted-hint">已选文件：{fileName}</span> : null}
          {customReady ? (
            <img className="sfp-backdrop-preview" src={customReady} alt="自定义背景预览" data-testid="partner-bg-custom-preview" />
          ) : null}
        </section>

        {notice ? (
          <p className="sfp-inline-notice" role="status" data-testid="partner-bg-notice">
            {notice}
          </p>
        ) : null}
        {error ? (
          <p className="sfp-inline-error" role="alert" data-testid="partner-bg-error">
            {error}
          </p>
        ) : null}
      </div>
    </SfDialog>
  );
}
