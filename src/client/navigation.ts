import type { ZoneId } from "./theme.ts";

export const CONSOLE_TABS = [
  { id: "home", label: "主页", zone: "warroom" as ZoneId, primary: true },
  { id: "projects", label: "项目跟进", zone: "warroom" as ZoneId, primary: true },
  { id: "memory", label: "知识记忆", zone: "brain" as ZoneId, primary: true },
  { id: "bots", label: "BOT 角色", zone: "beings" as ZoneId, primary: false },
  { id: "evolution", label: "进化", zone: "evolution" as ZoneId, primary: false },
  { id: "settings", label: "设置", zone: "system" as ZoneId, primary: false },
] as const;

export type ConsoleTabId = (typeof CONSOLE_TABS)[number]["id"];
