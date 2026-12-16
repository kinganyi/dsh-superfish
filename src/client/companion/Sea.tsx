import { memo, useId } from "react";

/** Deliberately a place, not a person. One coast, two light conditions. */
export const Sea = memo(function Sea() {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const ref = (name: string) => "url(#" + id + name + ")";
  return <svg className="sf-sea" viewBox="0 0 1200 366" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs>
      <linearGradient id={id+"sky"} x2="0" y2="1">
        <stop stopColor="var(--sky)" /><stop offset=".64" stopColor="var(--air)"/><stop offset=".95" stopColor="var(--sun)"/>
      </linearGradient>
      <linearGradient id={id+"water"} x2="0" y2="1">
        <stop stopColor="var(--horizon)" /><stop offset="1" stopColor="var(--water)"/>
      </linearGradient>
      <radialGradient id={id+"dawn"}>
        <stop stopColor="#ffdda4" stopOpacity=".86"/><stop offset="1" stopColor="#ffdda4" stopOpacity="0"/>
      </radialGradient>
      <linearGradient id={id+"beam"}>
        <stop stopColor="#ffe690" stopOpacity="0"/><stop offset="1" stopColor="#fff8b5" stopOpacity=".86"/>
      </linearGradient>
      <pattern id={id+"spray"} width="146" height="32" patternUnits="userSpaceOnUse">
        <path d="M0 12h29m8 1h14M97 8h37M23 25h74m10 2h3m-58-8h25m-48-2h5m46-16h7" stroke="#fff" strokeWidth=".9" opacity=".3"/>
      </pattern>
    </defs>
    <rect width="1200" height="366" fill={ref("sky")}/>
    <circle cx="735" cy="194" r="210" fill={ref("dawn")} opacity=".6"/>
    <circle cx="735" cy="194" r="49" fill="#fff3c6"/>
    <g stroke="var(--contour)" fill="none" opacity=".44">
      <circle cx="735" cy="194" r="70" strokeDasharray="1 5"/>
      <circle cx="735" cy="194" r="89" strokeWidth=".6"/>
      <circle cx="735" cy="194" r="139" strokeDasharray="82 6 2 4 1 268"/>
    </g>
    <g className="sf-sea-stars" fill="#fffde7">
      {Array.from({length:90},(_,i)=><circle key={i} cx={(i*881)%1200} cy={(i*i*67)%212} r={i%5===1?1.35:.76}/>)}
      <path d="m613 70 2 6 5 2-5 1-2 6-1-6-6-1 6-2zM1126 62l1 4 4 1-4 1-1 4-1-4-4-1 4-1z"/>
    </g>
    <g fill="var(--cloud)">
      <path d="M411 153q113 1 141-7l22-2q14-14 34-4 30-26 63-13l64 12 115 6-164 4-61 7z"/>
      <path d="M935 103q94-3 114-21 27-7 44 1 31-26 57-14 20-21 50-24v65l-75-5z"/>
      <path d="M550 191l68-11 62 1 72 6-158 5zm233-41 133-7 61 2-84 7z"/>
    </g>
    <path fill="var(--ridge)" d="m0 173 298 13 113-4 61 20 52-3 68 25 65-5 51 17 37-7 45 1 16-8 35-7 68-47 24 5 28-23 41 16 198-63v163H0z"/>
    <path fill="var(--ridge2)" d="M0 210l270 5 111 24 80-11 94 23 68-3 40 7h151l52-19 41-30 36-2 50-14 119-21 88-40v156H0z"/>
    <rect y="254" width="1200" height="112" fill={ref("water")}/>
    <rect y="254" width="1200" height="112" fill={ref("spray")}/>
    <g className="sf-sea-light" stroke="#fff0ae" strokeLinecap="round">
      {Array.from({length:42},(_,i)=>{
        const x = 722 + Math.sin(i**2)*(13+i*.5);
        return <path key={i} d={"M"+x+" "+(255+i*2.65)+"h"+(4+(i*7)%25)} strokeWidth={i%3===0?2:1}/>;
      })}
    </g>
    <g className="sf-sea-birds" fill="none" stroke="var(--birds)" strokeWidth="2" strokeLinecap="round">
      <path d="M598 165q12-2 17 5 4-8 15-10M630 145q7 0 12 4 5-7 11-6M591 139q6-1 10 3 1-5 8-7M835 103q9 0 13 7 4-8 16-8"/>
    </g>
    <path d="M745 271l71-13 39-27 50-7 25-23 39 2 12 5 27-13 29 5 13 16 37 8 43 31 41 17 29 0v13l-156-5-105 4-77-11z" fill="#325563"/>
    <path d="M823 262l37-20 26-3 28-26 52-8 18 6 8-6 23-3-34 16-28 6-38-1-18 16-18 1-43 24z" fill="#6b9786"/>
    <path d="m773 269 85-14 35-15-14 18 55-24 47-13 28-16 29 6 26 33 15-11 69 31 52 9v9l-73-3-95 8-106-9-65-5z" fill="#173946"/>
    <g transform="translate(975 107)">
      <path className="sf-sea-beam" d="M-380-58 0-2v7l-380 30z" fill={ref("beam")}/>
      <path d="M-61 77h46v29h-46z" fill="#fce0b1"/>
      <path d="M-40 63h31l11 18h-35z" fill="#8e4740"/>
      <path d="M-65 81l16-17h13l8 17z" fill="#a35942"/>
      <path fill="#6f5141" d="M-34 81h24v23h-24zM-54 88h7v17h-7z"/>
      <path d="M-40 87v9m15-10v10m7-10v10" stroke="#ffca69" strokeWidth="4"/>
      <path fill="#ffe7bc" d="M-11 17h22l10 85h-41z"/>
      <path fill="#c7593e" d="M-13 40h27l2 17h-31zM-17 76h34l2 16h-38z"/>
      <path fill="#163448" d="M-1 17h12l10 85H1z" opacity=".52"/>
      <path d="M-17 12h34v6h-34zM-10-10h20v22h-20zM-16-9 0-22 16-9z" fill="#163448"/>
      <path d="M0-20v-14M-16 12V4h32v8M5 27v7M5 62v7M-4 96v7" fill="none" stroke="#153545" strokeWidth="2.4"/>
      <rect x="-8" y="-7" width="16" height="16" fill="#ffca52"/>
      <circle cy="1" r="36" fill={ref("dawn")}/><circle cy="1" r="6" fill="#fff9da"/>
    </g>
    <path d="M848 277h60m4 5h57m69 6h108m-172 7h63m14-17h122" stroke="#99dae1" strokeWidth="2"/>
    <path fill="#0a2c39" d="M1070 366l33-29 37-14 19-21 41-14v78z"/>
  </svg>;
});
