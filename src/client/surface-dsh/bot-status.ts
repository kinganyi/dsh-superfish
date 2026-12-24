/**
 * Status dot / label metadata shared by ContextCard, SteeringPanel and peers.
 */
import type { BotRuntimeStatus } from "./sample2-types.ts";

export interface BotStatusMeta {
  readonly label: string;
  readonly color: string;
}

export const BOT_STATUS_META: Record<BotRuntimeStatus, BotStatusMeta> = {
  idle: { label: "空闲", color: "#6b8f71" },
  running: { label: "执行中", color: "#22c55e" },
  standby: { label: "待命中", color: "#f59e0b" },
  external_bridge: { label: "外部桥", color: "#8b5cf6" },
};

export function botStatusMeta(status: string | undefined): BotStatusMeta {
  if (status && status in BOT_STATUS_META) return BOT_STATUS_META[status as BotRuntimeStatus];
  return { label: status || "未知", color: "#9ca3af" };
}
