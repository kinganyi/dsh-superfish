/**
 * PartnerLensSwitch — shared「全部伙伴 / 全部职能」segmented switch.
 * Rendered once inside the current view's own top toolbar (never a page header).
 */
import type { ReactElement } from "react";
import { LENS_ITEMS, type PartnerLens } from "./model.ts";

export interface PartnerLensSwitchProps {
  readonly section: PartnerLens;
  readonly onSelect: (next: PartnerLens) => void;
}

export function PartnerLensSwitch(props: PartnerLensSwitchProps): ReactElement {
  return (
    <nav className="sfp-lens-tabs" role="tablist" aria-label="伙伴与职能">
      {LENS_ITEMS.map((item) => {
        const active = props.section === item.id;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-active={active ? "true" : "false"}
            className="sfp-lens-tab"
            data-testid={`lens-${item.id}`}
            onClick={() => props.onSelect(item.id)}
          >
            {item.label}
          </button>
        );
      })}
    </nav>
  );
}
