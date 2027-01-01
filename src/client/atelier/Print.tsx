import { studio } from "./studioPlate.ts";
import { instruments } from "./instruments.ts";
import { scenes, portraits } from "./plates.ts";

// Each stamp is drawn for this edition, with a solid brass inlay over a navy keyline.
const dies = {
  project: ["M3 18h24l-5 6H8z M14 18V3L5 15h9m3-9 7 9h-7zM4 27q3-3 6 0t6 0 6 0 6 0", "M14 2v6l9-4zM4 18h22l-4 5H8z"],
  knowledge:["M15 10Q9 5 2 6v17q8-1 13 4 5-5 13-4V6q-7-1-13 4Zm0 0v17M6 12l5 2m-5 3 5 2","M21 3h4v14l-2-2-2 2zM12 6l3-5 3 5-3 2z"],
  bot:["M4 15Q4 6 15 6t11 9q0 10-11 10T4 15ZM4 12l-3 3 3 4m22-7 3 3-3 4M15 6V3M10 25l-1 2m11-2 1 2M9 11h12q5 6-1 9H10q-6-3-1-9Z","M12 2l3-2 3 2-3 3zM10 13h2v4h-2zm8 0h2v4h-2z"],
  evolution:["M26 22Q20 30 9 25C-1 20 2 3 15 3c12 0 16 14 6 18-7 3-14-3-10-9 3-5 11-1 7 4M8 23l3-5m-8-3 7 1m-4-9 5 5m3-9v7m8-4-4 5m8 2-7 1", "M22 20q-5 4-10 0l-2 5q9 5 16-3z"],
  settings:["M15 6a9 9 0 1 1-1 0zM15 2v6m0 14v6M2 15h6m14 0h6M6 6l5 5m8 8 5 5M24 6l-5 5m-8 8-5 5M11 15a4 4 0 1 0 8 0 4 4 0 1 0-8 0", "M15 10l4 5-4 5-4-5z"],
  archive:["M3 9h24v16H3zM2 9l4-5h18l4 5M3 14h24M9 9v16m12-16v16", "M12 12h6v6l-3 2-3-2z"],
  letter:["M2 6h26v18H2zM2 6l13 11L28 6M3 23l9-9m6 0 9 9","M11 16a4 4 0 1 1 0 .1Z"],
  flag:["M7 28V3m0 2c8-8 10 7 20-1l-4 6 3 6C16 22 15 9 7 16M3 27h9","M7 5q5-4 9 0v11q-5-4-9 0Z"],
  quill:["M3 27 20 10M9 21C7 13 14 6 27 3q0 8-5 12l-5 1 2 2q-3 3-10 3zM12 26h14","M3 27 15 15l-3 6Z"],
  star:["M15 1l3 10 10 4-10 3-3 11-4-11-10-3 10-4z","m15 7 3 7-3 7-3-7z"],
  cabinet:["M5 3h20v24H5ZM5 11h20M5 19h20", "M12 6h6v2h-6zm0 8h6v2h-6zm0 8h6v2h-6z"],
  compass:["M3 15a12 12 0 1 1 0 .1ZM15 1v4m0 20v4M1 15h4m20 0h4M9 21l4-9 9-4-4 9Z","m13 12 9-4-4 9Z"],
  atlas:["M15 16C11 3 2 6 2 15c0 9 10 10 13 1s13-10 13-1c0 9-10 10-13 1ZM8 21v5m14-5v5M15 6V3", "M15 10l4 5-4 5-4-5zM5 14h5v3H5zm15 0h5v3h-5z"],
  gramophone:["M4 22h21v5H4zM9 18h16M6 17V6l15-4v13L9 11M6 6H3v5h3m0 0 3 1 3 6M10 22v-3m11 3v-3","M18 3l5-2q6 7 0 15l-5-2q3-5 0-11zM10 24h9v2h-9z"],
  key:["M14 18a7 7 0 1 1-3-3L23 3h5v5h-4v4h-4v3h-3zM8 20a2 2 0 1 1-.1 0","m14 12 9-9h4L16 14zM8 19l3 3-3 3-3-3z"],
  seal:["M8 18v-4c0-4 3-3 3-7a4 4 0 1 1 8 0c0 4 3 3 3 7v4M5 18h20v5H5zM3 27h24","M11 14h8v4h-8zM8 25h14v3H8z"],
  engine:["M5 21h20v6H5zM8 21V10h6v11m4 0V4h5v17M6 10h10M16 4h9M4 24H2m24 0h2","M9 15h4v6H9zm10-7h3v13h-3z"],
  probe:["M4 22h22M9 26h12M7 18a9 9 0 1 1 16 0M15 2v4M3 8l4 2m16 0 4-2M10 19h10","M12 15l10-9-4 11q-5 3-6-2z"],
  link:["M2 26h10M18 26h10M7 26V14h16v12M3 14a4 4 0 1 1 8 0 4 4 0 1 1-8 0Zm16 0a4 4 0 1 1 8 0 4 4 0 1 1-8 0ZM15 4l-3 3m3-3 3 3","M12 12h6v4h-6zM5 20h4v5H5zm16 0h4v5h-4z"],
  route:["M15 24V12M6 7v8q0 4 4 4h10q4 0 4-4V7M2 3h8v5H2zm18 0h8v5h-8zM11 22h8v6h-8z","M15 1l5 5-5 6-5-6zM4 10h4v4H4zm18 0h4v4h-4z"],
  lantern:["M10 6a5 5 0 0 1 10 0M4 11l6-5h10l6 5H4ZM7 12l2 11h12l2-11M6 27h18M9 23l-2 4m14-4 2 4","M15 12q7 9 0 10-7-1 0-10Z"],
  guard:["M15 2C11 5 7 6 4 6v7q0 10 11 15 11-5 11-15V6q-6 0-11-4Z","M15 6v18q-8-5-8-12V9z"],
  switch:["M4 6h22M4 15h22M4 24h22M8 2v8m11 1v8M9 20v8","M6 3h5v6H6zm11 9h5v6h-5zM7 21h5v6H7z"],
  heart:["M3 10C4 3 12 3 15 8c4-6 12-5 12 2 0 6-6 10-12 17q-6-6-9-10M2 14h7l3-4 4 8 3-4h9","M23 2h3v8h-3zM21 4h7v3h-7z"],
  whale:["M3 17Q6 7 14 10c4 2 5 7 9 6l-3-6 4 1 4-4-1 9Q24 27 10 24q-5-1-7-7ZM8 7 6 4m5 2 2-4","M8 14h3v3H8zm5 5 7-3q-2 9-7 3Z"],
  journal:["M8 3h18v24H8M8 3a4 4 0 0 0-4 4v16a4 4 0 0 0 4 4M10 3v24m4-12h8m-8 4h5","M17 3h5v9l-2-2-3 2Z"],
  lens:["M8 9a6 6 0 1 1 12 6 6 6 0 0 1-12-6Zm13-5q7 4 5 12M4 18Q0 11 5 5M18 19l6 8H8l3-6","M14 7l2 4 5 1-5 1-2 4-1-4-5-1 5-1z"],
} as const;

export function Stamp({ name, size = 26 }: { name: keyof typeof dies; size?: number }) {
  const [line, inlay] = dies[name];
  return <svg width={size} height={size} viewBox="0 0 30 30" aria-hidden="true" className="folio-die">
    <path fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round" strokeLinecap="round" d={line}/>
    <path fill="var(--brass,currentColor)" d={inlay}/>
  </svg>;
}

const places = { studio:0, mail:1, shell:2, vessel:3, gramophone:4, vault:5, trunk:6, sail:7 } as const;
export function Plate({ subject, size }: { subject: keyof typeof places | number; size?: number }) {
  if(subject==="studio") return <span aria-hidden="true" className="folio-object" data-plate="studio"
    style={{display:"inline-block",width:size??"100%",aspectRatio:"1.5",background:"url("+studio+") center/contain no-repeat"}}/>;
  const person = typeof subject === "number";
  const instrument = !person && places[subject] >= 4;
  const n = person ? subject : places[subject] % 4;
  const columns = person ? 3 : 2;
  return <span aria-hidden="true" className={person ? "folio-actor" : "folio-object"} data-plate={subject}
    style={{ display:"inline-block", width:size ?? "100%", aspectRatio:person ? "1" : "1.5", flexShrink:0,
      backgroundImage:"url(" + (person ? portraits : instrument ? instruments : scenes) + ")", backgroundRepeat:"no-repeat",
      maskImage:subject==="shell"?"linear-gradient(transparent,#000 5%,#000 92%,transparent 100%)":undefined,
      backgroundSize:columns*100+"% 200%", backgroundPosition:((n%columns)*100/(columns-1))+"% "+(n>=columns?100:0)+"%" }}/>;
}
