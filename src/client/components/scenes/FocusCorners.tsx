/**
 * FocusCorners — precision four-corner lens frame signature.
 *
 * Corners close inward by 6px over 240ms (`cubic-bezier(0.22,1,0.36,1)`) whenever
 * `active` or `pulseKey` changes, using transform-only keyframes. Under reduced
 * motion all translation is removed and only a 140ms opacity fade remains.
 */
import type { CSSProperties, ReactElement } from "react";
import { useSceneStyles } from "./sceneStyles.ts";

export interface FocusCornersProps {
  readonly active?: boolean;
  readonly pulseKey?: string | number;
  readonly inset?: number;
}

export function FocusCorners(props: FocusCornersProps): ReactElement {
  useSceneStyles();
  const active = props.active ?? true;
  const inset = typeof props.inset === "number" && Number.isFinite(props.inset) ? props.inset : 12;
  const style = { "--sf-corner-inset": `${inset}px` } as CSSProperties;
  const biteKey = `${active ? "on" : "off"}:${props.pulseKey === undefined ? "" : String(props.pulseKey)}`;

  return (
    <span
      className="sf-lens-corners"
      data-active={active ? "true" : "false"}
      style={style}
      aria-hidden="true"
    >
      <span key={biteKey} className="sf-lens-corners-bite">
        <span className="sf-lens-corner is-tl" />
        <span className="sf-lens-corner is-tr" />
        <span className="sf-lens-corner is-bl" />
        <span className="sf-lens-corner is-br" />
      </span>
    </span>
  );
}
