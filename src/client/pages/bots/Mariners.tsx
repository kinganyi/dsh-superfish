import { Plate } from "../../atelier/Print.tsx";
import { useMemo, type ReactNode } from "react";
import type { BotBriefDto, FunctionBriefDto } from "../../api.ts";
import { parseRobotAvatar, useAvatar, type AvatarChoice } from "./avatar.ts";

// A role keeps its diving suit when the roster is filtered, resorted or reloaded.
const suitColors = [
  ["#62e0d1", "#138d9c", "#0a4b68"],
  ["#ffc975", "#ee7b45", "#834649"],
  ["#aca1ff", "#756acb", "#434372"],
  ["#79bbfd", "#377fd1", "#154675"],
  ["#c6de79", "#5bae7e", "#186265"],
  ["#ffaeab", "#e3627e", "#8d3959"],
  ["#72d9ee", "#4b92bb", "#363b73"],
  ["#f6d379", "#cb993e", "#77563c"],
  ["#caa1f6", "#9975b3", "#603564"],
] as const;
function signature(key: string): number {
  let value = 13;
  for (const ch of key) value = (Math.imul(value, 31) + ch.charCodeAt(0)) >>> 0;
  return value;
}
export type AvatarBot = Pick<BotBriefDto, "name" | "botId"> & Partial<BotBriefDto> & { readonly roleKey?: string | null };
type DiverProps = {
  readonly bot: AvatarBot;
  readonly size?: number;
};

// Avoid rebuilding the same SVG on every keystroke in the discussion room.
export function Diver({ bot, size }: DiverProps): ReactNode {
  const avatar = useAvatar(bot.botId);
  return useMemo(() => <DiverPortrait bot={bot} size={size} avatar={avatar}/>,
    [bot.botId, bot.name, bot.roleKey, bot.isFlagship, size, avatar]);
}

export function DiverPortrait({ bot, size = 42, avatar }: DiverProps & { readonly avatar: AvatarChoice }): ReactNode {
  if (typeof avatar === "string" && avatar.startsWith("data:image/")) {
    return <img className="sf-crew-diver" alt="" width={size} height={size} draggable={false}
      style={{ borderRadius: "50%", objectFit: "cover", flexShrink: 0 }} src={avatar}/>;
  }
  if (typeof avatar === "number" && avatar >= 9) {
    const known = [/项目经理|总编|超级肥鱼|船长/,/设计|绘画|美术/,/工程|研发|架构/,/内容|文案|编辑/,/分析|研究|记忆/,/测试|交付|运营/];
    const role = known.findIndex(pattern => pattern.test(bot.name));
    const index = avatar - 9 >= 0 && avatar - 9 < 6 ? avatar - 9 : role >= 0 ? role : 0;
    return <Plate subject={index} size={size} />;
  }
  // A new role does not have an ID until creation. Its name keeps the automatic
  // preview identical to the saved portrait. Explicit suits are always stable.
  const hash = signature(bot.roleKey ? bot.botId : bot.name.trim());
  const styled = typeof avatar === "string" ? parseRobotAvatar(avatar) : null;
  let index: number;
  let fin: number;
  let eyes: number;
  if (styled) {
    index = styled.index;
    fin = styled.fin;
    eyes = styled.eyes;
  } else if (typeof avatar === "number") {
    // 0..8 keep their original stable look (0 is the crowned flagship suit).
    index = avatar;
    const crown = avatar === 0;
    fin = crown ? 0 : 1 + (index || hash) % 4;
    eyes = crown ? 0 : index % 4;
  } else {
    // Automatic look: the old animated robot returns as the default, tinted by identity.
    const crown = !!bot.isFlagship;
    index = crown ? 0 : hash % suitColors.length;
    fin = crown ? 0 : 1 + hash % 4;
    eyes = crown ? 0 : (hash >>> 8) % 4;
  }
  const [shine, suit, shade] = suitColors[index] ?? suitColors[0];
  return (
    <svg aria-hidden="true" className="sf-crew-diver" width={size} height={size} viewBox="0 0 96 96">
      <circle cx="48" cy="48" r="47" fill={suit} opacity=".13"/>
      <circle cx="48" cy="48" r="43" stroke={suit} opacity=".28" fill="none" strokeDasharray="2 4"/>
      <ellipse cx="48" cy="85" rx="25" ry="3.5" fill={shade} opacity=".17"/>
      <g className="sf-crew-dive" stroke={shade} strokeWidth="2.35" strokeLinejoin="round" strokeLinecap="round">
        <path d="M26 49 Q10 35 7 47 L14 56 9 68 Q16 72 26 59 M70 49 Q86 35 89 47 L82 56 87 68 Q80 72 70 59" fill={suit}/>
        <path d="M25 69 Q16 82 27 82 L38 76 58 76 69 82 Q80 82 71 69" fill={shine}/>
        {fin === 0 && <path d="M30 28 27 13 41 19 48 7 55 19 69 13 66 28Z" stroke="#aa6b22" fill="#ffd262"/>}
        {fin === 1 && <><path d="M48 28 55 12" fill="none"/><circle cx="56" cy="10" r="5" fill={shine}/></>}
        {fin === 2 && <path d="M26 35 20 15 Q36 15 41 26 L55 26 Q60 15 76 15 L70 35" fill={shine}/>}
        {fin === 3 && <path d="M30 26 Q38 8 59 9 L55 16 Q62 16 67 24" fill={shine}/>}
        {fin === 4 && <path d="M30 25 Q29 8 42 16 L48 21 54 16 Q67 8 66 25" fill={suit}/>}
        <path d="M17 51 Q17 22 48 22 Q79 22 79 51 V56 Q79 78 48 78 Q17 78 17 56Z" fill={suit}/>
        <path d="M21 48 Q23 26 48 26 Q66 26 72 39 Q49 28 21 48" stroke="none" fill={shine}/>
        <path d="M29 33 36 30" stroke="white" opacity=".72" strokeWidth="3"/>
        <path d="M22 54 Q22 36 48 36 Q74 36 74 54 Q74 69 48 69 Q22 69 22 54" fill="#102d45" stroke={shine} strokeWidth="3.6"/>
        <path d="M30 49 Q34 42 46 42" fill="none" stroke="#346278" strokeWidth="4"/>
        <g className="sf-crew-gaze" stroke="#a9fff1" strokeWidth="5" fill="none">
          {eyes === 1 ? <path d="M34 55 38 51 42 55 M54 55 58 51 62 55" strokeWidth="3.5"/> :
            eyes === 2 ? <path d="M35 54 H41 M55 54 H61" strokeWidth="4"/> :
              <path d="M38 51 V56 M58 51 V56"/>}
        </g>
        {eyes === 3 && <path d="M49 54 A9 9 0 1 0 67 54 A9 9 0 1 0 49 54 M67 54 H73" fill="none" stroke="#fbca74"/>}
        <path d="M45 60 Q48 63 51 60" stroke="#c8eff6" strokeWidth="1.8" fill="none"/>
        <path d="M43 73 H53" stroke={shine} strokeWidth="3"/>
      </g>
    </svg>
  );
}

const paths = {
  roster: "M17 20v-2a5 5 0 0 0-5-5H8a5 5 0 0 0-5 5v2 M10 10a4 4 0 1 0 0-8 4 4 0 1 0 0 8 M17 3q6 4 0 8 M19 14q3 1 3 6",
  layers: "M12 2 2 7l10 5 10-5Z M2 12l10 5 10-5 M2 17l10 5 10-5",
  case: "M5 6h14q2 0 2 2v11q0 2-2 2H5q-2 0-2-2V8q0-2 2-2Z M8 6V3h8v3 M3 11q9 4 18 0 M12 12v3",
  compass: "M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20 M16.5 7.5 14 14l-6.5 2.5L10 10Z",
  star: "M12 2 15 9 22 10 16.7 14.5 18.2 22 12 18 5.8 22 7.3 14.5 2 10 9 9Z",
  anchor: "M12 8a3 3 0 1 0 0-6 3 3 0 1 0 0 6 M12 8v14 M7 11h10 M2 14q0 6 10 8 10-2 10-8 M2 14l3 2 M22 14l-3 2",
  chart: "M3 5 9 3 15 5 21 3V19L15 21 9 19 3 21Z M9 3v16 M15 5v16",
  orbit: "M16 4a9 9 0 1 0 4 4 M14 10 19 5 M16 5 20 1 20 4 23 4 19 8Z M12 8a4 4 0 1 0 4 4",
  signal: "M8 4q-11 8 0 16 M16 4q11 8 0 16 M10 8q-6 4 0 8 M14 8q6 4 0 8 M12 12h.01",
  plus: "M12 5v14 M5 12h14",
  folder: "M3 6V4h6l3 3h9v13H3Z M12 9v8 M9 14l3 3 3-3",
  sync: "M4 10a8 8 0 0 1 14-4l2 3 M16 9h4V4 M20 14a8 8 0 0 1-14 4l-2-3 M8 15H4v5",
  search: "M10 3a7 7 0 1 0 0 14 7 7 0 1 0 0-14 M15 15l6 6",
  edit: "M14 5l5 5 M4 16l13-13 4 4-13 13-5 1Z",
  check: "M4 13l5 5L20 6",
  upload: "M12 16V3 M6 9l6-6 6 6 M4 15v4q0 2 2 2h12q2 0 2-2v-4",
  arrow: "M5 12h14 M13 6l6 6-6 6",
  lock: "M5 10h14v11H5Z M8 10V7a4 4 0 0 1 8 0v3 M12 14v3",
};
export function Mark({ name, size = 16 }: { readonly name: keyof typeof paths; readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none"
      stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]}/>
    </svg>
  );
}

const symbols = ["layers", "chart", "anchor", "signal", "orbit", "compass", "case"] as const;
export function Insignia({ skill }: { readonly skill: Pick<FunctionBriefDto, "functionId" | "level"> }): ReactNode {
  const index = signature(skill.functionId);
  return (
    <span className="sf-crew-pin" data-rank={skill.level} aria-hidden="true">
      <Mark name={symbols[index % symbols.length]!} size={20}/>
    </span>
  );
}
