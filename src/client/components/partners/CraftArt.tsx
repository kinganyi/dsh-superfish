/**
 * CraftArt — framed backdrop band for a partner card / detail banner.
 *
 * Backdrop priority (IN-048):
 *  1. user custom (preset artwork or uploaded image, local to this browser);
 *  2. deterministic one-artwork-per-role default (bright watercolors);
 *  3. light watercolor paper wash when unassigned or when the image fails.
 *
 * The old decorative "craft" label is intentionally not rendered any more, and
 * a failed image falls back to the light wash immediately (never a dark block).
 */
import { useEffect, useState, type CSSProperties, type ReactElement } from "react";
import { CraftSeal } from "./CraftSeal.tsx";
import { resolvePartnerBackdrop, usePartnerBackdrop } from "./partnerBackdrop.ts";
import type { PartnerDef } from "./model.ts";

export interface CraftArtProps {
  readonly partner: PartnerDef;
  readonly variant?: "band" | "banner";
  readonly className?: string;
  /** Kept for backwards-compatible call sites; decorative craft labels are never shown. */
  readonly showCraft?: boolean;
  /** 伙伴卡右下角改由真实头像 `DiverPortrait` 入驻（R4-1），几何印章可按需隐藏。 */
  readonly showSeal?: boolean;
  readonly sealSize?: number;
}

export function CraftArt(props: CraftArtProps): ReactElement {
  const variant = props.variant ?? "band";
  const choice = usePartnerBackdrop(props.partner.botId);
  const resolved = resolvePartnerBackdrop(
    { botId: props.partner.botId, roleKey: props.partner.roleKey, isFlagship: props.partner.isFlagship },
    choice,
  );
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => {
    setImgFailed(false);
  }, [resolved.src, props.partner.botId, props.partner.id]);
  const showImg = Boolean(resolved.src) && !imgFailed;
  const style = {
    "--sfp-art-pos": props.partner.art.position,
    "--sfp-art-zoom": String(props.partner.art.zoom),
  } as CSSProperties;
  const className = [
    "sfp-art",
    `sfp-art-${variant}`,
    `sfp-part-${props.partner.id}`,
    showImg ? "" : `sfp-art-wash sfp-wash-${resolved.washIndex}`,
    props.className,
  ]
    .filter(Boolean)
    .join(" ");
  const sealSize = props.sealSize ?? (variant === "banner" ? 46 : 62);
  return (
    <div
      className={className}
      style={style}
      data-art-partner={props.partner.id}
      data-backdrop-layer={showImg ? resolved.layer : "wash"}
      aria-hidden="true"
    >
      {showImg ? (
        <img
          className="sfp-art-img"
          src={resolved.src ?? undefined}
          alt=""
          decoding="async"
          onError={() => setImgFailed(true)}
        />
      ) : (
        <span className="sfp-art-wash-layer" />
      )}
      <span className="sfp-art-veil" />
      {props.showSeal === false ? null : (
        <span className="sfp-art-seal">
          <CraftSeal kind={props.partner.seal} size={sealSize} />
        </span>
      )}
      <span className="sfp-art-line" />
    </div>
  );
}
