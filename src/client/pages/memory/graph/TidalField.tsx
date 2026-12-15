import { CENTER_X, CENTER_Y } from "./constellation.ts";

// The faint bathymetry and suspended dust are a separate, inert layer.
// Neither participates in node picking or represents a graph relationship.
export function TidalField({ai}:{readonly ai:boolean}) {
  let state = ai ? 7743 : 36775;
  const rand = () => ((state = Math.imul(state,1664525) + 1013904223) >>> 0) / 4294967296;
  const dust = ["","","",""];
  for (let i=0;i<1700;i++) {
    const angle = rand()*Math.PI*2;
    const rad = (rand()+rand()+rand()-1.5)*122+155+Math.sin(angle*3)*32;
    const x = Math.round(Math.cos(angle)*rad*1.45);
    const y = Math.round(Math.sin(angle)*rad*.88);
    const level = Math.floor(rand()**3 * 4);
    dust[level] += `M${x} ${y}h.1`;
  }
  return (
    <g pointerEvents="none" aria-hidden="true" transform={`translate(${CENTER_X} ${CENTER_Y}) scale(${ai ? -1 : 1} 1)`}>
      {dust.map((path,i)=><path key={i} d={path} stroke="currentColor" opacity={.16+i*.1}
        strokeWidth={.8+i*.36} strokeLinecap="round" />)}
      <g fill="none" stroke="currentColor" strokeWidth=".7">
        {Array.from({length:29},(_,i) => {
          const t=i/28;
          return <path key={i} opacity={.072+t*.05}
            d={`M-390 ${185-t*135} C-164 ${250-t*20} ${-200+120*t} ${-112-t*175} 23 ${-120-t*38} S145 ${70-t*202} 345 ${-176+t*28}`} />;
        })}
        <ellipse rx="251" ry="168" strokeDasharray="2 6" opacity=".4" transform="rotate(-14)" />
        <path d="M-210 -78a224 181 -12 0 1 332 -91M207 74a219 181 -12 0 1 -314 95" opacity=".28" />
        {Array.from({length:120},(_,i)=><path key={i} transform={`rotate(${i*3})`}
          d={i%5 === 0 ? "M0 181v9" : "M0 184v3"} opacity={i%5===0 ? .48 : .24} />)}
      </g>
    </g>
  );
}
