/**
 * Shared self-contained SVG icon primitives (`src/client/components/Icons.tsx`).
 * Pure inline SVG paths — zero decorative Unicode glyphs and zero external icon dependencies.
 */
import type { CSSProperties, ReactNode } from "react";

export function SuperfishBrandMark(props: { readonly size?: number }): ReactNode {
  const s = props.size ?? 18;
  return (
    <svg width={s} height={s} viewBox="0 0 319 263" preserveAspectRatio="xMidYMid meet" aria-hidden="true" className="sf-orca-logo">
      <path d="M 52.18095 177.5236 C 68.9924392700195 161.321807861328 89.1637802124023 154.976776123047 97.2349624633789 163.351654052734 C 105.306144714355 171.726608276367 98.2206344604492 191.649917602539 81.4091262817383 207.851654052734 C 64.5976409912109 224.053466796875 44.4263000488281 230.398498535156 36.3551177978516 222.023620605469 C 28.283935546875 213.648666381836 35.3694458007813 193.725357055664 52.1809463500977 177.523620605469  Z" fill="#FFC905" />
      <path d="M 114.926 67.53299 C 114.238502502441 55.8455123901367 167.881805419922 8.64622116088867 185.800933837891 22.5329933166504 C 194.178741455078 29.0255126953125 179.509521484375 52.3152770996094 181.300933837891 67.1579513549805 C 183.051025390625 81.6579513549805 187.050933837891 84.1579513549805 189.925994873047 92.6579513549805 L 114.926 67.53299 Z " fill="#FFC905" />
      <path d="M 298.3706 24.20047 C 304.688720703125 54.2995300292969 277.644805908203 56.9572448730469 273.691711425781 65.3047256469727 C 272.503601074219 67.8136215209961 272.346435546875 70.2492141723633 272.117004394531 73.0040130615234 C 270.676055908203 85.9929122924805 271.774322509766 100.856773376465 268.676208496094 114.783157348633 C 234.095123291016 270.229187011719 16.1713371276855 222.468902587891 20.0511779785156 131.658111572266 C 21.6386642456055 94.5014953613281 63.9202346801758 57.2503128051758 112.921409606934 56.3440170288086 C 116.188194274902 56.2835464477539 119.484809875488 56.3846435546875 122.80118560791 56.6581115722656 C 163.388488769531 60.0045700073242 197.959533691406 91.0944900512695 219.176208496094 92.6581115722656 C 240.392913818359 94.2217330932617 252.665496826172 77.3160629272461 254.372680664063 66.0400009155273 C 256.079833984375 54.7639389038086 223.781951904297 56.364013671875 229.419128417969 25.0014953613281 C 230.511657714844 18.9233856201172 258.506378173828 31.239372253418 264.95849609375 38.3109474182129 C 271.387878417969 31.2400016784668 297.338897705078 19.2853546142578 298.370635986328 24.2004737854004  Z" fill="#FFC905" />
      <path d="M 45.34331 128.6035 C 59.5968475341797 129.120391845703 75.9231491088867 135.124572753906 86.4259872436523 140.282913208008 C 111.113380432129 152.40788269043 145.676055908203 189.15803527832 176.801116943359 186.032989501953 C 202.977783203125 183.404800415039 240.671478271484 167.622985839844 259.567230224609 140.564483642578 L 261.7209 137.1361 L 260.0583 141.5681 C 209.031799316406 259.90966796875 28.9841766357422 219.751174926758 20.3233032226563 140.040237426758 L 20.2989 139.2881 L 20.85 138.2031 C 26.0385818481445 130.664886474609 35.1622009277344 128.234405517578 45.3433074951172 128.603546142578  Z" fill="#FEF5E6" />
      <path d="M 169.4454 214.1242 C 151.808258056641 195.899917602539 144.962829589844 173.913940429688 154.15576171875 165.017166137695 C 163.348663330078 156.120315551758 185.098754882813 163.681732177734 202.735992431641 181.905899047852 C 220.373138427734 200.130157470703 227.218566894531 222.116149902344 218.025665283203 231.012908935547 C 208.832733154297 239.909774780273 187.082672119141 232.348342895508 169.445434570313 214.124176025391  Z" fill="#FFC905" />
      <path d="M 98.95118 110.5531 C 99.2948837280273 119.428115844727 118.982444763184 122.459457397461 130.826232910156 126.865676879883 C 142.670013427734 131.271896362305 162.401245117188 144.996780395508 170.013702392578 136.990631103516 C 177.343780517578 129.281494140625 173.004577636719 109.454803466797 149.013702392578 97.2406311035156 C 121.149925231934 83.0547256469727 98.6074752807617 101.678192138672 98.9511795043945 110.553146362305  Z" fill="#FEF5E6" />
    </svg>
  );
}

const paths = {
  home: "M3 10 12 3l9 7v10h-6v-6H9v6H3ZM5 8V4h3",
  history: "M3 12a9 9 0 1 0 2.2-5.9L3 8M3 3v5h5M12 7v5l3 2",
  book: "M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14",
  done: "M4 12l5 5L20 6",
  back: "M10 5l-7 7 7 7M3 12h18",
  compact: "M4 2h16M4 22h16M8 6l4 4 4-4M8 18l4-4 4 4",
  expand: "M4 2h16M4 22h16M8 10l4-4 4 4M8 14l4 4 4-4",
  "projects": "M4 6h16v14H4z M8 6V3h8v3 M8 11h8 M8 15h5",
  "memory": "M12 2 1.8 7 12 12 22.2 7Z M2 12l10 5 10-5 M2 17l10 5 10-5",
  "bots": "M12 2v4 M7 6h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4v-6a4 4 0 0 1 4-4 M8 12v2 M16 12v2 M1 12v2 M23 12v2",
  "evolution": "M12 2c0 6-4 10-10 10 6 0 10 4 10 10 0-6 4-10 10-10-6 0-10-4-10-10Z M18 3v4 M16 5h4",
  "settings": "M3 6h4m4 0h10M3 12h10m4 0h4M3 18h3m4 0h11M7 4v4h4V4ZM13 10v4h4v-4ZM6 16v4h4v-4Z",
  "search": "M17 10A7 7 0 1 1 3 10a7 7 0 1 1 14 0ZM15 15l6 6",
  "plus": "M5 12h14M12 5v14",
  "chat": "M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-7l-6 3v-3H4a2 2 0 0 1-2-2V8a4 4 0 0 1 4-4ZM7 9h9M7 13h6",
  "users": "M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 20a7 6 0 0 1 14 0 M17 5a3 3 0 0 1 0 6 M18 14q4 1 4 6",
  "pulse": "M2 12h5l3-9 5 18 3-9h4",
  "target": "M20 12a8 8 0 1 1-8-8 M15 12a3 3 0 1 1-3-3 M12 12l5-5 M17 7V4l3-2v3h3l-3 3Z",
  "branch": "M6 3v12 M6 15a3 3 0 1 1 0 6 3 3 0 1 1 0-6ZM18 3a3 3 0 1 1 0 6 3 3 0 1 1 0-6Z M18 9q0 7-10 8",
  "go": "M6 18 18 6M7 6h11v11",
  "reply": "M10 6l-6 6 6 6 M4 12h10q6 0 6 6",
  "send": "M3 3l19 9-19 9 3-9ZM6 12h15",
  "prefs": "M5 4h14v16H5z M9 8h6 M9 12h3",
  "executors": "M3 4h18v16H3z M7 9l3 3-3 3 M13 15h4",
  "storage": "M3 6a9 3 0 1 1 18 0 9 3 0 1 1-18 0Z M3 6v12a9 3 0 0 0 18 0V6M3 12a9 3 0 0 0 18 0",
  "security": "M12 2 3 6q0 12 9 16 9-4 9-16Z M8 12l3 3 5-6",
  "about": "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 8v.2 M11 11h1v5h1",
  "close": "M6 6l12 12M18 6 6 18",
  "refresh": "M4 10a8 8 0 0 1 15-2l2 3m0-6v6h-6 M20 14A8 8 0 0 1 5 16l-2-3m0 6v-6h6",
  "link": "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2",
  "folder": "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"
} as const;

export function Glyph({ name, size = 16 }: { name: keyof typeof paths; size?: number }): ReactNode {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true">
    <path d={paths[name]} />
  </svg>;
}

export function ChevronDownIcon(props: {
  readonly size?: number;
  readonly rotated?: boolean;
  readonly style?: CSSProperties;
}): ReactNode {
  const size = props.size ?? 14;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      style={{
        flexShrink: 0,
        color: "var(--sf-ink-3)",
        transform: props.rotated ? "rotate(180deg)" : "none",
        transition: "transform 140ms ease",
        ...props.style,
      }}
    >
      <path
        d="M5.5 7.75L10 12.25L14.5 7.75"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ChevronRightIcon(props: {
  readonly size?: number;
  readonly rotated?: boolean;
  readonly style?: CSSProperties;
}): ReactNode {
  const size = props.size ?? 12;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{
        flexShrink: 0,
        color: "var(--sf-ink-3)",
        transform: props.rotated ? "rotate(90deg)" : "none",
        transition: "transform 110ms ease",
        ...props.style,
      }}
    >
      <path
        d="M6 3.5L10.5 8L6 12.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function CheckMarkIcon(props: {
  readonly size?: number;
  readonly style?: CSSProperties;
}): ReactNode {
  const size = props.size ?? 14;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0, color: "var(--sf-accent)", ...props.style }}
    >
      <path
        d="M4.5 10.5L8.2 14.2L15.5 6.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function FolderIcon(props: {
  readonly size?: number;
  readonly style?: CSSProperties;
}): ReactNode {
  const size = props.size ?? 14;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0, color: "var(--sf-accent)", ...props.style }}
    >
      <path
        d="M2.5 5.5A1.5 1.5 0 0 1 4 4h3.4l1.8 2H16a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-9Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}
