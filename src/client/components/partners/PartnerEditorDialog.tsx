/**
 * PartnerEditorDialog — single-layer form for creating a partner or editing
 * basic profile + the role contract's three real fields.
 *
 * Real endpoints (see livePartnersApi):
 *  - POST /bots (name, whenText, expectedText, avoidText, promptContent)
 *  - PATCH /n1/bots/:botId (name / bio)
 *  - PATCH /bots/:botId/version (whenText / expectedText / avoidText; avoidText
 *    is omitted entirely while avoidFrozen is true).
 */
import { useEffect, useState, type ReactElement } from "react";
import { SfAlertIcon, SfButton, SfDialog, SfInput, SfTextarea } from "../ui/index.ts";
import { apiErrorMessage } from "./livePartnersApi.ts";
import type { PartnerCreateInput, PartnerUpdateInput } from "./livePartnersTypes.ts";
import type { PartnerDef } from "./model.ts";

export interface PartnerEditorDialogProps {
  readonly mode: "create" | "edit";
  readonly partner: PartnerDef | null;
  readonly onClose: () => void;
  readonly onCreate: (input: PartnerCreateInput) => Promise<void>;
  readonly onUpdate: (partner: PartnerDef, input: PartnerUpdateInput) => Promise<void>;
}

export function PartnerEditorDialog(props: PartnerEditorDialogProps): ReactElement {
  const editing = props.mode === "edit" && props.partner !== null;
  const partner = props.partner;
  const [name, setName] = useState(editing ? partner!.name : "");
  const [bio, setBio] = useState(editing ? partner!.bio ?? partner!.intro ?? "" : "");
  const [whenText, setWhenText] = useState(editing ? partner!.whenText ?? "" : "");
  const [expectedText, setExpectedText] = useState(editing ? partner!.expectedText ?? "" : "");
  const [avoidText, setAvoidText] = useState(editing ? partner!.avoidText ?? "" : "");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const frozen = editing && partner!.avoidFrozen === true;

  useEffect(() => {
    setError(null);
  }, [props.mode, partner?.botId]);

  const submit = async (): Promise<void> => {
    if (busy) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("请填写伙伴名称。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (editing && partner) {
        const patch: {
          name?: string;
          bio?: string;
          whenText?: string;
          expectedText?: string;
          avoidText?: string;
        } = {};
        if (trimmedName !== partner.name) patch.name = trimmedName;
        if (bio.trim() !== (partner.bio ?? partner.intro ?? "").trim()) patch.bio = bio.trim();
        if (whenText.trim() !== (partner.whenText ?? "")) patch.whenText = whenText.trim();
        if (expectedText.trim() !== (partner.expectedText ?? "")) patch.expectedText = expectedText.trim();
        if (!frozen && avoidText.trim() !== (partner.avoidText ?? "")) patch.avoidText = avoidText.trim();
        if (Object.keys(patch).length === 0) {
          props.onClose();
          return;
        }
        await props.onUpdate(partner, patch);
      } else {
        const create: PartnerCreateInput = {
          name: trimmedName,
          bio: bio.trim() || undefined,
          whenText: whenText.trim() || undefined,
          expectedText: expectedText.trim() || undefined,
          avoidText: avoidText.trim() || undefined,
        };
        await props.onCreate(create);
      }
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SfDialog
      open
      title={editing ? `编辑伙伴 · ${partner?.name ?? ""}` : "新建伙伴"}
      subtitle={
        editing
          ? "名称与简介写入伙伴资料；角色契约三项写入伙伴版本（每次保存生成新版本）"
          : "创建后会一并写入角色契约三项；伙伴名称全局唯一"
      }
      width={640}
      data-testid="partner-editor-dialog"
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <SfButton size="sm" variant="secondary" disabled={busy} data-testid="partner-editor-cancel" onClick={props.onClose}>
            取消
          </SfButton>
          <SfButton
            size="sm"
            variant="primary"
            disabled={busy}
            data-testid="partner-save-btn"
            data-sf-cap="bot.create.advanced"
            onClick={() => {
              void submit();
            }}
          >
            {busy ? "正在保存…" : editing ? "保存改动" : "创建伙伴"}
          </SfButton>
        </>
      }
    >
      <div className="sfp-editor-form">
        <label className="sfp-field-label" htmlFor="sfp-partner-name-input">
          伙伴名称
        </label>
        <SfInput
          id="sfp-partner-name-input"
          data-testid="partner-name-input"
          aria-label="伙伴名称"
          value={name}
          disabled={busy}
          placeholder="例如：发布工程师"
          onChange={(event) => setName(event.target.value)}
        />
        <label className="sfp-field-label" htmlFor="sfp-partner-bio-input">
          职责简介（选填）
        </label>
        <SfTextarea
          id="sfp-partner-bio-input"
          data-testid="partner-bio-input"
          aria-label="职责简介"
          value={bio}
          rows={3}
          maxAutoHeight={120}
          disabled={busy}
          placeholder="用一句大白话说明这位伙伴负责什么"
          onChange={(event) => setBio(event.target.value)}
        />

        <details
          className="sfp-step-advanced"
          data-testid="role-contract-advanced"
          open={advancedOpen}
          onToggle={(event) => setAdvancedOpen((event.target as HTMLDetailsElement).open)}
        >
          <summary className="sfp-step-advanced-summary">
            <span>角色契约（高级）</span>
            <span className="sfp-step-advanced-peek">什么时候找我 · 期望怎么做 · 底线避免的</span>
          </summary>
          <div className="sfp-step-advanced-body">
            <label className="sfp-field-label" htmlFor="sfp-when-text-input">
              什么时候找我（适用场景）
            </label>
            <SfInput
              id="sfp-when-text-input"
              data-testid="when-text-input"
              aria-label="什么时候找我"
              value={whenText}
              disabled={busy}
              placeholder="例如：需要审查隐私边界和安全风险时"
              onChange={(event) => setWhenText(event.target.value)}
            />
            <label className="sfp-field-label" htmlFor="sfp-expected-text-input">
              期望我怎么做
            </label>
            <SfTextarea
              id="sfp-expected-text-input"
              data-testid="expected-text-input"
              aria-label="期望我怎么做"
              value={expectedText}
              rows={2}
              maxAutoHeight={110}
              disabled={busy}
              placeholder="例如：先列风险证据，再给可执行的修复建议"
              onChange={(event) => setExpectedText(event.target.value)}
            />
            <label className="sfp-field-label" htmlFor="sfp-avoid-text-input">
              底线避免怎么做
            </label>
            <SfTextarea
              id="sfp-avoid-text-input"
              data-testid="avoid-text-input"
              aria-label="底线避免怎么做"
              value={avoidText}
              rows={2}
              maxAutoHeight={110}
              disabled={busy || frozen}
              placeholder="例如：不臆测未验证的漏洞，不跳过人工确认对外发布"
              onChange={(event) => setAvoidText(event.target.value)}
            />
            {frozen ? (
              <p className="sfp-inline-warn" data-testid="avoid-frozen-note">
                这条边界底线已锁定，需走正式修订确认才能改。
              </p>
            ) : null}
          </div>
        </details>

        {error ? (
          <p className="sfp-inline-error" role="alert" data-testid="partner-editor-error">
            <SfAlertIcon size={15} strokeWidth={1.7} />
            <span>{error}</span>
          </p>
        ) : null}
      </div>
    </SfDialog>
  );
}
