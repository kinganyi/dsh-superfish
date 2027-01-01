import { useId } from "react";

// Hand-drawn coast, with generated engraved hatching. The actual controls stay in the DOM.
function swells(row: number) {
  return Array.from({ length: 135 }, (_, i) => {
    const x = i * 10 - 60;
    const y = 268 + row * 21 + 13 * Math.cos(x / 117 + row * .41) + 6 * Math.sin(x / 43 - row * .7) + Math.sin(x / 12) * 2;
    return (i ? "L" : "M") + x + "," + y.toFixed(1);
  }).join("");
}

const sea = Array.from({ length: 6 }, (_, i) => swells(i));
export function Tidemark() {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  return <>
    <svg className="sf-orrery" aria-hidden="true" viewBox="0 0 400 400" fill="none">
      <g stroke="var(--brass)" opacity=".66" transform="translate(50 43)">
        {Array.from({length:72},(_,i)=><path key={i} d={"M150 38v-"+(i%3===0 ? 69:24)} transform={"rotate("+i*5+" 150 157)"} strokeWidth=".85"/>)}
        <circle cx="150" cy="157" r="112" fill="var(--sun)" />
        <circle cx="150" cy="157" r="105" strokeWidth="2"/>
        <circle cx="150" cy="157" r="158" strokeDasharray="1 7"/>
      </g>
    </svg>
    <svg className="sf-tidemark" aria-hidden="true" viewBox="0 0 1200 380" preserveAspectRatio="none">
    <defs>
      <pattern id={id+"ream"} width="7" height="4" patternUnits="userSpaceOnUse">
        <path d="M0 1h7" stroke="currentColor" strokeWidth=".8" opacity=".5"/>
      </pattern>
      <g id={id+"cloud"} stroke="currentColor" strokeWidth="1.1">
        <path fill="var(--lit-cloud)" d="M0 63q3-10 37-11 7-19 31-14Q88-5 139 13q18 7 26 26 36-7 42 12l49 12Z"/>
        <path fill="none" d="M24 58h71m-52-5h35m5-10q8-22 30-22m-44 20q12-7 28 1m34-18q18 2 25 17m-50 17h96m-70-6h54m-52 16h97M10 70h25"/>
      </g>
    </defs>
    <g className="sf-dust" fill="#fff8dc">
      {Array.from({length:63},(_,i)=>{
        const x=510+((i*173)%691), y=3+((i*i*61)%219);
        return i%6 ? <circle key={i} cx={x} cy={y} r={i%4===0 ? 1.55 : .95} opacity={.3+i%5*.14}/>
          : <path key={i} transform={`translate(${x} ${y}) scale(${.42+(i%5)*.13})`} d="M0 -9Q1 0 7 0Q1 0 0 9Q-1 0 -7 0Q-1 0 0 -9Z"/>;
      })}
    </g>
    <g fill="none" stroke="currentColor" strokeLinecap="round">
      <g className="sf-cloudbank" opacity=".35"><use href={"#"+id+"cloud"} transform="translate(974 28) scale(1.15)"/>
        <use href={"#"+id+"cloud"} transform="translate(474 97) scale(.68)"/>
        <use href={"#"+id+"cloud"} transform="translate(-104 170) scale(.83)"/>
        <use href={"#"+id+"cloud"} transform="translate(1051 145) scale(.92)"/>
      </g>
      <path strokeWidth="2" d="M575 60q10-4 17 4 3-12 20-14m2 34q9 0 12 6 5-7 13-7m-95-6q8 1 10 6 4-7 13-7M1080 130q9-4 17 2 4-10 14-10" />
      <path opacity=".33" fill={"url(#"+id+"ream)"} d="M0 241l68-16 75 19 32-6 157 29 130-13 127-31 29 5 60-15 155 25 98-5 167-40 28 7 34-12 45-31v121H0Z"/>
      <path opacity=".5" d="M1130 224l2-28h7l3 28m-14-28h15l-8-6Zm7 0v-8m-20 42h43m-48 8h60" />
    </g>
    {sea.map((d,i)=><g key={i} stroke="currentColor" strokeWidth=".9">
      <path d={d+" V405H-60Z"} fill="var(--tidal-ink)" opacity={.25+i*.075} />
      {[3,7,11].map(y=><path key={y} d={d} fill="none" transform={"translate(0 "+y+")"} stroke="var(--wave-light)" strokeDasharray={y===7?"63 6 19 3":"16 5 70 3"} opacity=".66" />)}
    </g>)}
  </svg></>;
}
