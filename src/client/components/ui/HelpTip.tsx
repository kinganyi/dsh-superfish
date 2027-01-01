/**
 * `<HelpTip>` — unified `?` help button (`src/client/components/ui/HelpTip.tsx`).
 *
 * Reuses the globally installed `atelier/hints.ts` `installHints()` runtime via
 * `data-sf-tip` (with native `title` fallback and `aria-label`); it never creates
 * its own tooltip box or positioner.
 */
import type { ReactElement } from "react";

export interface HelpTipProps {
  /** Full explanation shown inside the shared hint tooltip. */
  readonly text: string;
  /** Accessible name for the button (`aria-label`); defaults to `text`. */
  readonly label?: string;
  readonly className?: string;
  readonly testId?: string;
}

export function HelpTip(props: HelpTipProps): ReactElement {
  const { text, label, className, testId } = props;
  const mergedClassName = ["sf-help-tip", className ?? ""].filter(Boolean).join(" ");
  return (
    <button
      type="button"
      className={mergedClassName}
      aria-label={label ?? text}
      data-sf-tip={text}
      title={text}
      data-testid={testId ?? "sf-help-tip"}
      onClick={(event) => event.stopPropagation()}
    >
      ?
    </button>
  );
}
