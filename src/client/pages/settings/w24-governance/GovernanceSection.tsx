/**
 * W24-M2 governance settings section — the "协作与存储治理" settings group body.
 * Three real-backend panels: capability governance, unified truth/path migration, material patrol.
 */
import { useEffect, useState, type ReactNode } from "react";
import { CapabilityGovernancePanel } from "./CapabilityGovernancePanel.tsx";
import { TruthPathMigrationPanel } from "./TruthPathMigrationPanel.tsx";
import { MaterialPatrolPanel } from "./MaterialPatrolPanel.tsx";
import { CapabilityTierPanel } from "../w3-storage/CapabilityTierPanel.tsx";
import { W24_GOV_CSS } from "./styles.ts";

export interface GovernanceSectionProps {
  readonly isActive?: boolean;
  /** 受控的二级页签请求：搜索直达或跨分区互跳时切到指定子页签；不传时保持组件内自由切换。 */
  readonly requestedTab?: GovTabId | null;
  readonly onRequestedTabHandled?: () => void;
}

export type GovTabId = "capability" | "tiers" | "truth" | "patrol";

const TABS: readonly { readonly id: GovTabId; readonly label: string }[] = [
  { id: "capability", label: "能力治理" },
  { id: "tiers", label: "三层开关" },
  { id: "truth", label: "统一真相与路径" },
  { id: "patrol", label: "主动资料巡检" },
];

export function GovernanceSection(props: GovernanceSectionProps): ReactNode {
  const isActive = props.isActive !== false;
  const [tab, setTab] = useState<GovTabId>("capability");
  const { onRequestedTabHandled, requestedTab } = props;
  useEffect(() => {
    if (!requestedTab) return;
    setTab(requestedTab);
    onRequestedTabHandled?.();
  }, [onRequestedTabHandled, requestedTab]);
  return (
    <section className="w24-gov-root" aria-label="协作与存储治理">
      <style>{W24_GOV_CSS}</style>
      <div className="w24-gov-tabs" role="tablist" aria-label="协作与存储治理面板">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            className="w24-gov-tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {tab === "capability" ? <CapabilityGovernancePanel isActive={isActive && tab === "capability"} /> : null}
      {tab === "tiers" ? <CapabilityTierPanel isActive={isActive && tab === "tiers"} /> : null}
      {tab === "truth" ? <TruthPathMigrationPanel isActive={isActive && tab === "truth"} /> : null}
      {tab === "patrol" ? <MaterialPatrolPanel isActive={isActive && tab === "patrol"} /> : null}
    </section>
  );
}
