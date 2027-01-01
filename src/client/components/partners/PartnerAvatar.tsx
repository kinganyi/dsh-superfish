/**
 * PartnerAvatar — 真实伙伴头像徽章（R4-1）。
 *
 * 复用系统原生头像体系（只读 import `DiverPortrait` / `useAvatar`）：
 *  - 优先显示本机已保存的用户自定义头像（`useAvatar(partner.botId)`）；
 *  - 未设置时回落到该 role_key 的默认内置涂装（9 套机器人涂装 + 6 款动物 Plate）；
 *  - 外层是 76×76 的白色圆形底座 + 3px 白环 + 柔和蓝调阴影，避免与横幅背景糊在一起。
 */
import type { CSSProperties, ReactElement } from "react";
import { DiverPortrait } from "../../pages/bots/Mariners.tsx";
import { useAvatar, type AvatarChoice } from "../../pages/bots/avatar.ts";
import { DEFAULT_PARTNER_AVATAR, type PartnerDef } from "./model.ts";

/** 传给 DiverPortrait 的最小 bot 形状（不写入任何正式库记录）。 */
export function avatarBotFor(partner: PartnerDef) {
  return {
    botId: partner.botId,
    name: partner.name,
    roleKey: partner.id,
    isFlagship: false,
  } as const;
}

/** 本地保存优先，未设置时用该 role_key 的默认涂装；新建/未知伙伴走自动配色（null，不戴旗舰皇冠）。 */
export function effectiveAvatarFor(partner: PartnerDef, local: AvatarChoice): AvatarChoice {
  return local ?? DEFAULT_PARTNER_AVATAR[partner.id] ?? null;
}

export interface PartnerAvatarProps {
  readonly partner: PartnerDef;
  readonly size?: number;
  readonly className?: string;
  readonly testId?: string;
}

export function PartnerAvatar(props: PartnerAvatarProps): ReactElement {
  const local = useAvatar(props.partner.botId);
  const effective = effectiveAvatarFor(props.partner, local);
  const size = props.size ?? 68;
  const style = { "--sfp-avatar-size": `${size}px` } as CSSProperties;
  return (
    <span
      className={`sfp-avatar-ring${props.className ? ` ${props.className}` : ""}`}
      style={style}
      data-testid={props.testId ?? `partner-avatar-${props.partner.id}`}
      data-avatar-source={local === null ? "role-default" : "local"}
    >
      <DiverPortrait bot={avatarBotFor(props.partner)} avatar={effective} size={size} />
    </span>
  );
}
