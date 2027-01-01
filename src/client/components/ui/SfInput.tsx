/**
 * `<SfInput>` unified text / number input (`src/client/components/ui/SfInput.tsx`).
 *
 * Native `<input>` wrapper with the isolated `.sf-ui-input` class. Consumes
 * `SfFieldContext` so `id`, `aria-describedby` and `aria-invalid` are wired
 * automatically when rendered inside `<SfField>`; explicit props still win.
 */
import { forwardRef, useContext, type InputHTMLAttributes } from "react";
import { SfFieldContext } from "./SfField.tsx";

export type SfInputProps = InputHTMLAttributes<HTMLInputElement>;

export const SfInput = forwardRef<HTMLInputElement, SfInputProps>(function SfInput(
  {
    className,
    id,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
    "aria-required": ariaRequired,
    ...rest
  },
  ref,
) {
  const field = useContext(SfFieldContext);
  const resolvedId = id ?? field?.controlId;
  const describedBy = [ariaDescribedBy, field?.describedById]
    .filter((value): value is string => typeof value === "string" && value !== "")
    .join(" ") || undefined;
  const invalid = ariaInvalid ?? (field?.hasError ? true : undefined);
  const required = ariaRequired ?? (field?.required ? true : undefined);
  const mergedClassName = ["sf-ui-input", className].filter(Boolean).join(" ");

  return (
    <input
      ref={ref}
      id={resolvedId}
      className={mergedClassName}
      aria-describedby={describedBy}
      aria-invalid={invalid}
      aria-required={required}
      {...rest}
    />
  );
});

SfInput.displayName = "SfInput";
