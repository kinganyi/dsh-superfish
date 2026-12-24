/** Discovery can never silently opt a new capability into execution. */
export type SideEffect = "none" | "local_reversible" | "external_irreversible" | "privileged";
export type RiskLevel = "L0" | "L1" | "L2";
export type PolicyEffect = "allow" | "deny" | "require_approval";

export const SIDE_EFFECT_DEFAULT_POLICY: Readonly<Record<SideEffect, PolicyEffect>> = Object.freeze({
  none: "deny",
  local_reversible: "deny",
  external_irreversible: "require_approval",
  privileged: "require_approval",
});

export function classifyRisk(desc: { id: string; sideEffect: SideEffect; categoryHint?: string }): {
  riskLevel: RiskLevel; reason: string;
} {
  switch (desc.sideEffect) {
    case "external_irreversible": return { riskLevel: "L2", reason: "外部操作无法撤回，需要人工确认" };
    case "privileged": return { riskLevel: "L2", reason: "涉及特权操作，需要人工确认" };
    case "local_reversible": return { riskLevel: "L1", reason: "会更改本地内容，可以撤销" };
    case "none":
      if (/(?:^|[._-])(?:delete|remove|destroy|drop|purge)(?:[._-]|$)/i.test(desc.id)) {
        return { riskLevel: "L1", reason: "名称与只读声明不符，请人工复核" };
      }
      return { riskLevel: "L0", reason: "声明为只读操作" };
    default: throw new TypeError("未知的操作类型");
  }
}
