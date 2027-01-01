/**
 * PartnerGallery — lens ①「全部伙伴」: the body-control band + craft gallery.
 *
 * R4-1：伙伴卡右下原几何印章位换成真实伙伴头像（DiverPortrait，白色圆环底座 +
 * 柔和阴影），优先读本机已保存的 `useAvatar(botId)`；左上手艺标签与水彩横幅保留。
 * R4-8：名录/职能名/状态全部来自契约 13 的真实伙伴与绑定职能，不再出现虚构称谓。
 * 「她」只以 52px 圆角金瞳小头像出现在顶部本体总控带，旗舰职能显示「总控统筹与交付」。
 */
import type { CSSProperties, ReactElement, ReactNode } from "react";
import { SfButton, SfEditIcon, SfPlusIcon } from "../ui/index.ts";
import { CraftArt } from "./CraftArt.tsx";
import {
  FLAGSHIP,
  FUNCTION_STATUS_LABEL,
  assetUrl,
  functionsOfPartner,
  partnerById,
  SHE_AVATAR_URL,
  type FunctionDef,
  type PartnerDef,
  type PartnerId,
} from "./model.ts";
import { PartnerAvatar } from "./PartnerAvatar.tsx";
import { usePartnersStyles } from "./partnersStyles.ts";

export interface PartnerGalleryProps {
  readonly partners: readonly PartnerDef[];
  readonly flagshipPartner?: PartnerDef | null;
  readonly functions: readonly FunctionDef[];
  /** Real active mount ownership: PartnerDef.id -> functionIds (GET /bots mountedFunctions). */
  readonly mountsByPartner?: Readonly<Record<string, readonly string[]>>;
  /** First entrance plays the staggered rise once; later returns are static (L3). */
  readonly playEntrance?: boolean;
  readonly onOpenPartner: (partnerId: PartnerId) => void;
  readonly onOpenRevision: (partnerId: PartnerId, functionId: string) => void;
  readonly onOpenSheHome: () => void;
  readonly onCreatePartner?: () => void;
  readonly onOpenBackdrop?: (partner: PartnerDef) => void;
  /** Section switch placed in this toolbar's leading slot (replaces the old title). */
  readonly lensTabs?: ReactNode;
}

/** 9 位真实非旗舰伙伴排成 3×3 清爽网格（12 栏栅格每张占 4 栏）。 */
const CARD_SPAN = "sfp-card--span4";

function mountedFunctionsFor(
  partner: PartnerDef,
  functions: readonly FunctionDef[],
  mountsByPartner?: Readonly<Record<string, readonly string[]>>,
): readonly FunctionDef[] {
  if (mountsByPartner !== undefined) {
    const ids = mountsByPartner[partner.id] ?? [];
    return functions.filter((item) => ids.includes(item.id));
  }
  return functionsOfPartner(functions, partner.id);
}

function representativeOf(list: readonly FunctionDef[]): FunctionDef | undefined {
  return (
    list.find((item) => item.status === "published" && item.draftVersion > item.publishedVersion)
    ?? list.find((item) => item.status === "published")
    ?? list.find((item) => item.status === "review")
    ?? list[0]
  );
}

function metaLineFromList(list: readonly FunctionDef[]): string {
  if (list.length === 0) return "还没有挂载职能";
  const published = list.filter((item) => item.status === "published").length;
  const review = list.filter((item) => item.status === "review").length;
  const draft = list.length - published - review;
  const parts: string[] = [];
  if (published > 0) parts.push(`已发布 ${published} 项职能`);
  if (review > 0) parts.push(`审阅中 ${review} 项`);
  if (draft > 0) parts.push(`草稿及其他 ${draft} 项`);
  return parts.join(" · ");
}

function metaLine(partner: PartnerDef, functions: readonly FunctionDef[]): string {
  return metaLineFromList(functionsOfPartner(functions, partner.id));
}

function SheControlBand(props: {
  readonly onOpenSheHome: () => void;
  readonly flagshipPartner?: PartnerDef | null;
  readonly flagshipFunctions: readonly FunctionDef[];
  readonly flagshipId?: string;
  readonly mountsByPartner?: Readonly<Record<string, readonly string[]>>;
}): ReactElement {
  const flagship = props.flagshipPartner ?? null;
  const flagshipFn = props.flagshipFunctions.find((item) => item.publishedVersion > 0) ?? props.flagshipFunctions[0] ?? null;
  const flagshipName = flagship?.name ?? FLAGSHIP.name;
  const functionLine = flagshipFn
    ? `${FUNCTION_STATUS_LABEL[flagshipFn.status]} · ${flagshipFn.name}`
    : `旗舰职能 · ${FLAGSHIP.functionName}`;
  return (
    <section className="sfp-she-band" aria-label="本体总控入口">
      <img className="sfp-she-band-wash" src={assetUrl("r2-artwork-whale-v1.webp")} alt="" aria-hidden="true" />
      <span className="sfp-she-avatar" data-testid="she-avatar">
        <img className="sfp-she-avatar-img" src={SHE_AVATAR_URL} alt="超级肥鱼头像" />
      </span>
      <div className="sfp-she-band-text">
        <div className="sfp-she-band-title">
          <span className="sfp-she-band-name">本体 · {FLAGSHIP.name}</span>
          <span className="sfp-she-band-dot" aria-hidden="true" />
          <span className="sfp-she-band-status" data-testid="flagship-function">
            {functionsLineLabel(functionLine, flagshipName)}
          </span>
        </div>
        <p className="sfp-she-band-sub">协调全部现场与伙伴</p>
      </div>
      <SfButton
        className="sfp-she-band-cta"
        variant="secondary"
        size="sm"
        data-testid="she-home-link"
        onClick={props.onOpenSheHome}
      >
        进入主场
      </SfButton>
    </section>
  );
}

function functionsLineLabel(functionLine: string, flagshipName: string): string {
  return flagshipName === FLAGSHIP.name ? functionLine : `本体 ${flagshipName} · ${functionLine}`;
}

export function PartnerGallery(props: PartnerGalleryProps): ReactElement {
  usePartnersStyles();
  return (
    <div className="sfp-gallery-scroll" data-testid="lens-all-view">
      <div className="sfp-gallery-inner">
        <SheControlBand
          onOpenSheHome={props.onOpenSheHome}
          flagshipPartner={props.flagshipPartner ?? null}
          flagshipFunctions={
            props.flagshipPartner
              ? mountedFunctionsFor(props.flagshipPartner, props.functions, props.mountsByPartner)
              : []
          }
          mountsByPartner={props.mountsByPartner}
        />
        {props.lensTabs || props.onCreatePartner ? (
          <div className="sfp-gallery-toolbar">
            {props.lensTabs ?? <span />}
            {props.onCreatePartner ? (
              <SfButton
                size="sm"
                variant="secondary"
                icon={<SfPlusIcon size={15} strokeWidth={1.7} />}
                data-testid="new-partner-btn"
                onClick={props.onCreatePartner}
              >
                新建伙伴
              </SfButton>
            ) : null}
          </div>
        ) : null}
        {props.partners.length === 0 ? (
          <div className="sfp-empty sfp-empty-page" data-testid="gallery-empty">
            还没有伙伴
          </div>
        ) : (
        <div
          className={`sfp-gallery-grid${props.playEntrance === false ? " sfp-gallery-static" : ""}`}
          aria-label="伙伴手艺群像"
        >
          {props.partners.map((partner, index) => {
            const partnerFunctions = mountedFunctionsFor(partner, props.functions, props.mountsByPartner);
            const rep = representativeOf(partnerFunctions);
            const style = { "--sfp-i": String(index) } as CSSProperties;
            return (
              <article
                key={partner.id}
                className={`sfp-card sfp-part-${partner.id} ${CARD_SPAN}`}
                style={style}
                data-partner={partner.id}
                data-testid={`partner-card-wrap-${partner.id}`}
              >
                <button
                  type="button"
                  className="sfp-card-hit"
                  data-testid={`partner-card-${partner.id}`}
                  aria-label={`查看${partner.name}详情`}
                  onClick={() => props.onOpenPartner(partner.id)}
                >
                  <CraftArt partner={partner} variant="band" showSeal={false} />
                  <PartnerAvatar partner={partner} size={68} className="sfp-card-avatar" />
                  <span className="sfp-card-body">
                    <span className="sfp-card-title-row">
                      <span className="sfp-card-name">{partner.name}</span>
                      <span className="sfp-card-index" aria-hidden="true">
                        {String(index + 1).padStart(2, "0")}
                      </span>
                    </span>
                    <span className="sfp-card-tagline">{partner.tagline}</span>
                    <span className="sfp-card-meta">
                      {props.mountsByPartner
                        ? metaLineFromList(partnerFunctions)
                        : metaLine(partner, props.functions)}
                    </span>
                  </span>
                </button>
                <div className="sfp-card-actions">
                  <SfButton
                    variant="secondary"
                    size="sm"
                    data-testid={`partner-open-${partner.id}`}
                    onClick={() => props.onOpenPartner(partner.id)}
                  >
                    查看伙伴
                  </SfButton>
                  {props.onOpenBackdrop ? (
                    <SfButton
                      variant="ghost"
                      size="sm"
                      className="sfp-card-bg-inline-btn"
                      aria-label={`给${partner.name}换背景`}
                      data-testid={`partner-bg-open-${partner.botId}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        props.onOpenBackdrop?.(partner);
                      }}
                    >
                      换背景
                    </SfButton>
                  ) : null}
                  <SfButton
                    variant="ghost"
                    size="sm"
                    className="sfp-card-rev-btn"
                    icon={<SfEditIcon size={15} strokeWidth={1.6} />}
                    disabled={rep === undefined}
                    data-testid={`partner-rev-${partner.id}`}
                    onClick={() => {
                      if (rep) props.onOpenRevision(partner.id, rep.id);
                    }}
                  >
                    职能修订
                  </SfButton>
                </div>
              </article>
            );
          })}
        </div>
        )}
      </div>
    </div>
  );
}

export function partnerOrFirst(partners: readonly PartnerDef[], id: PartnerId | null): PartnerDef {
  return partnerById(partners, id ?? "designer");
}
