/**
 * Status dot / label metadata shared by ContextCard, SteeringPanel and peers.
 */
import type { BotRuntimeStatus } from "./sample2-types.ts";

export interface BotStatusMeta {
  readonly label: string;
  readonly color: string;
}

export const BOT_STATUS_META: Record<BotRuntimeStatus, BotStatusMeta> = {
  idle: { label: "空闲", color: "var(--dsw-alias-label-secondary)" },
  running: { label: "执行中", color: "var(--dsw-alias-state-success-primary)" },
  standby: { label: "待命中", color: "var(--dsw-alias-state-warn-primary)" },
  external_bridge: { label: "外部桥", color: "var(--dsw-alias-state-business-primary)" },
};

export function botStatusMeta(status: string | undefined): BotStatusMeta {
  if (status && status in BOT_STATUS_META) return BOT_STATUS_META[status as BotRuntimeStatus];
  return { label: status || "未知", color: "var(--dsw-alias-label-secondary)" };
}
