import type { ReactNode } from "react";
import type { ZoneId } from "../theme.ts";
import { seascapeAtlas } from "./seascapeAtlas.ts";

const plates = {
  warroom: 0,
  brain: 1,
  beings: 2,
  evolution: 3,
  system: 4,
} as const;

export function Seascape({ zone, title, subtitle, actions }: {
  readonly zone: ZoneId;
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly actions?: ReactNode;
}): ReactNode {
  const index = plates[zone];
  return (
    <header className="sf-horizon">
      <div className="sf-plate" aria-hidden="true">
        <div className="sf-print" style={{
          backgroundImage: `url(${seascapeAtlas})`,
          backgroundPosition: `72% ${index * 25}%`,
        }} />
        <div className="sf-sighting" />
      </div>
      <div className="sf-caption">
        <div className="sf-title">{title}</div>
        {subtitle && <div className="sf-summary">{subtitle}</div>}
      </div>
      {actions && <div className="sf-actions">{actions}</div>}
    </header>
  );
}
