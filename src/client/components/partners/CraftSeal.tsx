/**
 * CraftSeal — self-drawn geometric line-art emblems for partner identities.
 *
 * Five seals: prism (visual), quill (narrative), gear (engineering),
 * reticle (quality), compass (release). No portraits, only technical line work
 * that sits inside a thin gold frame on cards, banners and function covers.
 */
import type { ReactElement } from "react";
import type { SealKind } from "./model.ts";

export interface CraftSealProps {
  readonly kind: SealKind;
  readonly size?: number;
  readonly className?: string;
}

const GEAR_TEETH: readonly (readonly [number, number, number, number])[] = [
  [43, 32, 47.2, 32],
  [39.78, 39.78, 42.75, 42.75],
  [32, 43, 32, 47.2],
  [24.22, 39.78, 21.25, 42.75],
  [21, 32, 16.8, 32],
  [24.22, 24.22, 21.25, 21.25],
  [32, 21, 32, 16.8],
  [39.78, 24.22, 42.75, 21.25],
];

function PrismLines(): ReactElement {
  return (
    <>
      <path className="sfp-seal-accent" d="M32 14 L50 45 H14 Z" />
      <path className="sfp-seal-line" d="M7 41 L25 34" />
      <path className="sfp-seal-line" d="M27 35 L39 38" />
      <path className="sfp-seal-accent" d="M40 35 L56 22" />
      <path className="sfp-seal-accent" d="M41 37 L57 37" />
      <path className="sfp-seal-accent" d="M41 39 L55 50" />
      <circle className="sfp-seal-dot" cx="22" cy="51" r="1.6" />
      <circle className="sfp-seal-dot" cx="28" cy="51" r="1.6" />
      <circle className="sfp-seal-dot" cx="34" cy="51" r="1.6" />
    </>
  );
}

function QuillLines(): ReactElement {
  return (
    <>
      <path className="sfp-seal-line" d="M17 46 C22 31 33 19 48 12" />
      <path className="sfp-seal-accent" d="M45 13 C36 15 27 23 22 34 C31 32 40 25 45 13 Z" />
      <path className="sfp-seal-accent" d="M41 18 C46 22 47 29 44 36 C39 33 37 27 39 21 Z" />
      <path className="sfp-seal-line" d="M24 31 L36 30" />
      <path className="sfp-seal-line" d="M28 25 L38 23" />
      <path className="sfp-seal-line" d="M33 20 L41 17" />
      <path className="sfp-seal-line" d="M40 26 L46 21" />
      <path className="sfp-seal-line" d="M40 31 L46 29" />
      <path className="sfp-seal-line" d="M12 51 H30" />
      <path className="sfp-seal-line" d="M16 55 H26" />
      <circle className="sfp-seal-dot" cx="39" cy="47" r="2.1" />
      <circle className="sfp-seal-dot" cx="45" cy="50" r="1.2" />
    </>
  );
}

function GearLines(): ReactElement {
  return (
    <>
      <path className="sfp-seal-line" d="M13 19 H8 V45 H13" />
      <path className="sfp-seal-line" d="M51 19 H56 V45 H51" />
      {GEAR_TEETH.map(([x1, y1, x2, y2], index) => (
        <path key={index} className="sfp-seal-accent" d={`M${x1} ${y1} L${x2} ${y2}`} />
      ))}
      <circle className="sfp-seal-accent" cx="32" cy="32" r="11" />
      <circle className="sfp-seal-line" cx="32" cy="32" r="4.2" />
      <circle className="sfp-seal-dot" cx="32" cy="32" r="1.4" />
      <path className="sfp-seal-line" d="M21 56 H43" />
    </>
  );
}

function ReticleLines(): ReactElement {
  return (
    <>
      <path className="sfp-seal-line" d="M8 16 V8 H16" />
      <path className="sfp-seal-line" d="M48 8 H56 V16" />
      <path className="sfp-seal-line" d="M56 48 V56 H48" />
      <path className="sfp-seal-line" d="M16 56 H8 V48" />
      <circle className="sfp-seal-accent" cx="27" cy="28" r="13" />
      <path className="sfp-seal-line" d="M36.5 37.5 L49 50" />
      <path className="sfp-seal-line" d="M18 28 H36" />
      <path className="sfp-seal-line" d="M27 19 V37" />
      <circle className="sfp-seal-dot" cx="27" cy="28" r="1.5" />
      <path className="sfp-seal-line" d="M40 50 L44 46" />
      <path className="sfp-seal-line" d="M42 52 L46 48" />
    </>
  );
}

function CompassLines(): ReactElement {
  return (
    <>
      <circle className="sfp-seal-line" cx="32" cy="32" r="21" strokeDasharray="1.5 4" />
      <circle className="sfp-seal-accent" cx="32" cy="32" r="17" />
      <path className="sfp-seal-accent" d="M32 11 L36 28 L53 32 L36 36 L32 53 L28 36 L11 32 L28 28 Z" />
      <path className="sfp-seal-line" d="M32 22 L36 32 L32 42 L28 32 Z" />
      <circle className="sfp-seal-dot" cx="32" cy="32" r="1.7" />
      <circle className="sfp-seal-dot" cx="32" cy="11" r="1.5" />
    </>
  );
}

export function CraftSeal(props: CraftSealProps): ReactElement {
  const size = props.size ?? 64;
  const className = ["sfp-seal", props.className].filter(Boolean).join(" ");
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-seal={props.kind}
    >
      <rect className="sfp-seal-frame" x="2.5" y="2.5" width="59" height="59" rx="14" strokeWidth={1.1} />
      {props.kind === "prism" ? <PrismLines /> : null}
      {props.kind === "quill" ? <QuillLines /> : null}
      {props.kind === "gear" ? <GearLines /> : null}
      {props.kind === "reticle" ? <ReticleLines /> : null}
      {props.kind === "compass" ? <CompassLines /> : null}
    </svg>
  );
}
