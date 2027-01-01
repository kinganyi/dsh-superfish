/**
 * PartnerAvatarEditor — 伙伴详情里的「更换头像」单层 SfDialog（R4-1）。
 *
 * 走系统原生头像体系：列出 15 个内置头像（0..8 机器人涂装 + 9..14 动物 Plate），
 * 点击即调用 `saveAvatar(真实 botId, value)` 同步写入本机偏好（返回 null 才算成功，
 * 返回字符串是错误提示）；「恢复自动」调用 `saveAvatar(botId, null)` 清除本机自定义。
 * 头像没有服务端接口，只在当前设备浏览器存储内生效。
 */
import { useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import { SfButton, SfDialog } from "../ui/index.ts";
import { DiverPortrait } from "../../pages/bots/Mariners.tsx";
import { SUIT_NAMES, saveAvatar, useAvatar } from "../../pages/bots/avatar.ts";
import { DEFAULT_PARTNER_AVATAR, type PartnerDef } from "./model.ts";
import { avatarBotFor, effectiveAvatarFor } from "./PartnerAvatar.tsx";

const BUILTIN_CHOICES: readonly number[] = Array.from({ length: SUIT_NAMES.length }, (_, index) => index);

export interface PartnerAvatarEditorProps {
  readonly partner: PartnerDef;
  readonly onClose: () => void;
}

export function PartnerAvatarEditor(props: PartnerAvatarEditorProps): ReactElement {
  const { partner } = props;
  const local = useAvatar(partner.botId);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const effective = effectiveAvatarFor(partner, local);
  const bot = avatarBotFor(partner);
  const hasSelectedBuiltin = typeof local === "number" && local >= 0 && local < BUILTIN_CHOICES.length;

  const choose = (value: number | null): void => {
    const issue = saveAvatar(partner.botId, value);
    if (issue) {
      setError(issue);
      setNotice(null);
      return;
    }
    setError(null);
    setNotice(
      value === null
        ? "已恢复按角色自动头像（已清除本机自定义，当前设备生效）"
        : `头像已保存在本机（当前设备生效）· ${SUIT_NAMES[value] ?? "内置头像"}`,
    );
  };

  /** Roving radio focus inside the role-portrait grid (arrow keys / Home / End). */
  const onGridKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-testid^="avatar-choice-"]')];
    if (buttons.length === 0) return;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let index = focused ? buttons.indexOf(focused as HTMLButtonElement) : -1;
    if (index < 0) index = hasSelectedBuiltin ? Math.min(Number(local), buttons.length - 1) : 0;
    let next: number;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = buttons.length - 1;
    else if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % buttons.length;
    else next = (index - 1 + buttons.length) % buttons.length;
    const target = buttons[next]!;
    target.focus();
    choose(next);
  };

  return (
    <SfDialog
      open
      title={`更换头像 · ${partner.name}`}
      subtitle="头像保存在本机浏览器存储中，本设备所有伙伴页面同步显示"
      width={640}
      layoutKind="picker"
      data-testid="partner-avatar-dialog"
      onClose={props.onClose}
      footer={
        <>
          <SfButton size="sm" variant="secondary" data-testid="avatar-restore-auto-btn" onClick={() => choose(null)}>
            恢复自动（按角色）
          </SfButton>
          <SfButton size="sm" variant="primary" data-testid="avatar-editor-close-btn" onClick={props.onClose}>
            完成
          </SfButton>
        </>
      }
    >
      <div className="sfp-avatar-editor" data-testid="partner-avatar-editor">
        <div className="sfp-avatar-editor-current">
          <span className="sfp-avatar-editor-preview">
            <DiverPortrait bot={bot} avatar={effective} size={88} />
          </span>
          <div className="sfp-avatar-editor-copy">
            <strong>{partner.name}</strong>
            <span className="sfp-muted-hint">
              当前：{local === null ? `按角色自动（${SUIT_NAMES[DEFAULT_PARTNER_AVATAR[partner.id] ?? effective] ?? "内置头像"}）` : SUIT_NAMES[Number(local)] ?? "自定义图片"}
            </span>
            <span className="sfp-muted-hint">点下方头像立即保存，白色圆环为伙伴卡上的头像底座。</span>
          </div>
        </div>
        <div className="sfp-avatar-grid" role="radiogroup" aria-label="内置头像" onKeyDown={onGridKeyDown}>
          {BUILTIN_CHOICES.map((value) => {
            const selected = local !== null && effective === value;
            return (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected || (!hasSelectedBuiltin && value === 0) ? 0 : -1}
                aria-label={`${SUIT_NAMES[value] ?? "内置头像"}${selected ? "（已选中）" : ""}`}
                className="sfp-avatar-choice"
                data-selected={selected ? "true" : "false"}
                data-testid={`avatar-choice-${value}`}
                onClick={() => choose(value)}
              >
                <span className="sfp-avatar-choice-icon">
                  <DiverPortrait bot={bot} avatar={value} size={42} />
                </span>
                <span className="sfp-avatar-choice-name">{SUIT_NAMES[value]}</span>
              </button>
            );
          })}
        </div>
        {notice ? (
          <p className="sfp-avatar-notice" role="status" data-testid="avatar-save-notice">
            {notice}
          </p>
        ) : null}
        {error ? (
          <p className="sfp-avatar-error" role="alert" data-testid="avatar-save-error">
            {error}
          </p>
        ) : null}
      </div>
    </SfDialog>
  );
}
