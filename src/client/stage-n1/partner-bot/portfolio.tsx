import { useId } from "react";
// A miniature kelp forest, printed in three inks. The transparent right side
// keeps the text legible across both colour schemes and arbitrary bio lengths.
export function Reef() {
  const id = useId();
  const ink = (name: string) => "url(#" + id + name + ")";
  return <svg className="n1b-reef" viewBox="0 0 420 286" preserveAspectRatio="none" aria-hidden="true">
    <defs>
      <linearGradient id={id + "water"} x1="0" y1="0" x2=".3" y2="1">
        <stop stopColor="#96e0cb"/><stop offset=".54" stopColor="#2d9796"/><stop offset="1" stopColor="#133f54"/>
      </linearGradient>
      <linearGradient id={id + "fade"}>
        <stop stopColor="white" offset=".45"/><stop stopColor="black" offset="1"/>
      </linearGradient>
      <mask id={id + "edge"}><rect width="420" height="286" fill={ink("fade")}/></mask>
      <pattern id={id + "dots"} width="4.3" height="4.3" patternUnits="userSpaceOnUse" patternTransform="rotate(25)">
        <circle r=".86" fill="#e5f8cf" cx="2" cy="2"/>
      </pattern>
      <path id={id + "leaf"} d="M0 0C-32 -37 -4 -63 -27 -104C9 -85 -9 -38 0 0Z"/>
      <g id={id + "kelp"}>
        <use href={"#" + id + "leaf"} transform="rotate(-21)"/>
        <use href={"#" + id + "leaf"} transform="rotate(12) scale(.91 1.33)"/>
        <use href={"#" + id + "leaf"} transform="rotate(36) scale(.65 .85)"/>
        <use href={"#" + id + "leaf"} transform="rotate(64) scale(.7 .62)"/>
      </g>
      <path id={id + "minnow"} d="M0 0Q12 -9 26 -1L35 -6L32 0L35 6L26 1Q14 9 0 0Z"/>
    </defs>
    <g mask={ink("edge")}>
      <rect width="420" height="286" fill={ink("water")}/>
      <path fill="#fffad5" opacity=".24" d="M80 0H97L0 162V124ZM141 0H207L5 275H0V236ZM222 0H231L34 286H24ZM276 0H308L94 286H73Z"/>
      <path fill="none" stroke="#f1ffe3" strokeWidth="1.6" opacity=".62" d="M-4 13Q22 6 57 16T139 14T218 7T305 13M17 22Q33 19 72 24T161 19M169 20Q187 14 215 18M6 36Q14 32 31 35"/>
      <g fill="#135469" opacity=".52">
        <use href={"#" + id + "kelp"} transform="translate(33 277) rotate(24) scale(1.42)"/>
        <use href={"#" + id + "kelp"} transform="translate(272 280) rotate(29) scale(.85)"/>
        <path d="M0 193Q45 177 80 228T213 257T370 184L420 286H0Z"/>
      </g>
      <g fill="#ffdf88">
        {[[208,56,.54],[238,44,.82],[269,61,.44],[260,87,.72],[297,76,.44],[56,84,.56],[31,71,.42]].map(([x,y,s]) =>
          <use key={x} href={"#" + id + "minnow"} transform={"translate(" + x + " " + y + ") rotate(-11) scale(" + s + ")"}/>)}
      </g>
      <g fill="#092f47">
        <path d="M-7 212Q32 202 59 237T133 268T242 261T412 231V292H-7Z"/>
        <use href={"#" + id + "kelp"} transform="translate(23 257) rotate(-3) scale(1.32)"/>
        <use href={"#" + id + "kelp"} transform="translate(269 298) rotate(72) scale(1.06)"/>
      </g>
      <g fill="#4eb8a7">
        <use href={"#" + id + "kelp"} transform="translate(93 295) rotate(-22) scale(.75)"/>
        <use href={"#" + id + "kelp"} transform="translate(225 278) rotate(34) scale(.6)"/>
      </g>
      <path fill="none" stroke="#f9ac6f" strokeWidth="5" strokeLinecap="round" d="M31 290Q53 221 38 197M47 239Q68 232 70 210M48 254Q27 248 20 229M54 234L55 223M241 288Q269 246 258 219M261 246Q281 239 283 225M249 263Q240 253 244 238"/>
      <rect width="420" height="286" fill={ink("dots")} opacity=".28"/>
      <g className="n1b-foam" fill="none" stroke="#ecffef" strokeWidth="1.3">
        {[ [66,148,3],[81,126,6],[66,113,2],[215,194,4],[228,179,2],[235,154,6],[34,42,3],[96,64,2] ].map(([x,y,r]) =>
          <circle key={y} cx={x} cy={y} r={r}/>)}
      </g>
    </g>
  </svg>;
}
