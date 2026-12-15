import type { ReactNode } from "react";
import type { ZoneId } from "../theme.ts";
import { seascapeAtlas } from "./seascapeAtlas.ts";

const plates = {
  warroom: [0, "PROJECTS"],
  brain: [1, "MEMORY"],
  beings: [2, "ROSTER"],
  evolution: [3, "EVOLUTION"],
  system: [4, "SYSTEM"],
} as const;

export function Seascape({ zone, title, subtitle, actions }: {
  readonly zone: ZoneId;
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly actions?: ReactNode;
}): ReactNode {
  const [index, name] = plates[zone];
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
        <div className="sf-index"><i />0{index + 1} &nbsp;/&nbsp; {name}</div>
        <div className="sf-title">{title}</div>
        {subtitle && <div className="sf-summary">{subtitle}</div>}
      </div>
      {actions && <div className="sf-actions">{actions}</div>}
    </header>
  );
}
