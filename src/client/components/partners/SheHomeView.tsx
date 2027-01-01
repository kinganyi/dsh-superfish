/**
 * SheHomeView — legacy lightweight entry kept for backwards-compatible exports.
 * The real「超级肥鱼」top-level page is owned by its own page component; the
 * partners page only links there through onOpenSheHome. This view therefore
 * carries no fake today-list or full-size illustration.
 */
import type { ReactElement } from "react";
import { SfArrowLeftIcon, SfButton } from "../ui/index.ts";
import { usePartnersStyles } from "./partnersStyles.ts";

export interface SheHomeViewProps {
  readonly onBackToPartners: () => void;
  readonly onOpenRevision?: () => void;
}

export function SheHomeView(props: SheHomeViewProps): ReactElement {
  usePartnersStyles();
  return (
    <div className="sfp-she-home" data-testid="she-home-view">
      <div className="sfp-she-home-inner">
        <section className="sfp-she-home-copy" aria-label="超级肥鱼入口提示">
          <span className="sfp-she-home-eyebrow">本体 · 超级肥鱼</span>
          <h1 className="sfp-she-home-title">超级肥鱼</h1>
          <p className="sfp-she-home-lead">
            超级肥鱼的日常与总控主场在顶部「超级肥鱼」一级页；这里只保留一个返回伙伴群像的入口。
          </p>
          <div className="sfp-she-home-actions">
            <SfButton
              variant="primary"
              icon={<SfArrowLeftIcon size={15} strokeWidth={1.7} />}
              data-testid="back-to-partners"
              onClick={props.onBackToPartners}
            >
              回到伙伴群像
            </SfButton>
            {props.onOpenRevision ? (
              <SfButton variant="secondary" data-testid="she-open-revision" onClick={props.onOpenRevision}>
                去看伙伴的职能修订
              </SfButton>
            ) : null}
          </div>
        </section>
      </div>
    </div>
  );
}
