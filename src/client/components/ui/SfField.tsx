/**
 * `<SfField>` unified field container (`src/client/components/ui/SfField.tsx`).
 *
 * Generates a stable control id and exposes it through `SfFieldContext` so
 * `<SfInput>` / `<SfTextarea>` automatically inherit `id`, `aria-describedby`
 * and `aria-invalid`. Hint / error text is always 15px; the required marker is
 * a styled span (never a small element).
 */
import { createContext, useContext, useId, type ReactNode } from "react";

export interface SfFieldContextValue {
  /** Id that the wrapped control should carry (and the label's `htmlFor`). */
  readonly controlId: string;
  /** Space separated hint / error ids for `aria-describedby`. */
  readonly describedById?: string;
  readonly hasError: boolean;
  readonly required: boolean;
}

export const SfFieldContext = createContext<SfFieldContextValue | null>(null);

/** Optional access for custom controls that live inside an `SfField`. */
export function useSfField(): SfFieldContextValue | null {
  return useContext(SfFieldContext);
}

export interface SfFieldProps {
  readonly label?: ReactNode;
  readonly hint?: ReactNode;
  readonly error?: ReactNode;
  readonly required?: boolean;
  readonly htmlFor?: string;
  readonly className?: string;
  readonly children: ReactNode;
  readonly layout?: "stack" | "inline";
}

function isPresent(node: ReactNode): boolean {
  return node !== undefined && node !== null && node !== false && node !== "";
}

export function SfField(props: SfFieldProps) {
  const reactId = useId();
  const baseId = `sf-field-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const controlId = typeof props.htmlFor === "string" && props.htmlFor.trim() !== ""
    ? props.htmlFor.trim()
    : baseId;
  const hasHint = isPresent(props.hint);
  const hasError = isPresent(props.error);
  const hintId = hasHint ? `${baseId}-hint` : undefined;
  const errorId = hasError ? `${baseId}-error` : undefined;
  const describedById = [hintId, errorId].filter((value): value is string => Boolean(value)).join(" ") || undefined;
  const required = props.required === true;
  const layout = props.layout ?? "stack";

  const contextValue: SfFieldContextValue = {
    controlId,
    describedById,
    hasError,
    required,
  };

  const className = ["sf-ui-field", props.className].filter(Boolean).join(" ");

  return (
    <div
      className={className}
      data-layout={layout}
      data-has-error={hasError ? "true" : undefined}
    >
      <SfFieldContext.Provider value={contextValue}>
        {isPresent(props.label) ? (
          <label className="sf-ui-field-label" htmlFor={controlId}>
            <span className="sf-ui-field-label-text">{props.label}</span>
            {required ? (
              <span className="sf-ui-field-required" aria-hidden="true">*</span>
            ) : null}
          </label>
        ) : null}
        <div className="sf-ui-field-control">
          {props.children}
          {hasHint ? (
            <span id={hintId} className="sf-ui-field-hint">{props.hint}</span>
          ) : null}
          {hasError ? (
            <span id={errorId} className="sf-ui-field-error">{props.error}</span>
          ) : null}
        </div>
      </SfFieldContext.Provider>
    </div>
  );
}
