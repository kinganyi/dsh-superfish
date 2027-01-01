/**
 * `<SfSwitch>` strictly controlled switch (`src/client/components/ui/SfSwitch.tsx`).
 *
 * Anti-fake-switch contract: there is NO internal checked state. The switch
 * always reflects `checked` and calls `onChange(!checked)` on click / Space /
 * Enter. If neither `onChange` nor `readOnlyReason` is supplied, the switch
 * renders disabled and logs a dev-time `console.error`. Supplying
 * `readOnlyReason` always disables interaction and shows that reason next to
 * the switch.
 */
import {
  useEffect,
  useId,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";

export interface SfSwitchProps {
  readonly checked: boolean;
  readonly onChange?: (next: boolean) => void | Promise<void>;
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly readOnlyReason?: string;
  readonly id?: string;
  readonly className?: string;
}

function isDevEnvironment(): boolean {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    if (env && env.NODE_ENV === "production") return false;
  } catch {
    // fall through: treat as development
  }
  return true;
}

export function SfSwitch(props: SfSwitchProps) {
  const reactId = useId();
  const baseId = `sf-switch-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const reasonId = `${baseId}-reason`;
  const descriptionId = `${baseId}-description`;
  const hasReadOnlyReason = typeof props.readOnlyReason === "string" && props.readOnlyReason.trim() !== "";
  const missingHandler = typeof props.onChange !== "function" && !hasReadOnlyReason;
  const reportedMissingHandler = useRef(false);

  useEffect(() => {
    if (!missingHandler || reportedMissingHandler.current) return;
    reportedMissingHandler.current = true;
    if (isDevEnvironment()) {
      console.error("[SfSwitch] 需要提供 onChange 或 readOnlyReason；缺少回调的开关已禁用。");
    }
  }, [missingHandler]);

  const interactive = typeof props.onChange === "function"
    && !hasReadOnlyReason
    && props.disabled !== true
    && props.loading !== true;

  const toggle = (): void => {
    if (!interactive) return;
    const next = !props.checked;
    void props.onChange?.(next);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    const isSpace = event.key === " " || event.key === "Space" || event.key === "Spacebar";
    if (!isSpace && event.key !== "Enter") return;
    if (!interactive) return;
    // Cancel the native button activation so Space / Enter toggles exactly once.
    event.preventDefault();
    if (event.repeat) return;
    toggle();
  };

  const describedByParts: string[] = [];
  if (props.description !== undefined && props.description !== null && props.description !== "") {
    describedByParts.push(descriptionId);
  }
  if (hasReadOnlyReason) describedByParts.push(reasonId);
  const describedBy = describedByParts.join(" ") || undefined;
  const className = ["sf-ui-switch", props.className].filter(Boolean).join(" ");

  return (
    <div
      className={className}
      data-disabled={interactive ? undefined : "true"}
      data-readonly={hasReadOnlyReason ? "true" : undefined}
    >
      <button
        type="button"
        role="switch"
        id={props.id}
        aria-checked={props.checked}
        aria-busy={props.loading ? true : undefined}
        aria-describedby={describedBy}
        disabled={!interactive}
        className="sf-ui-switch-control"
        data-loading={props.loading ? "true" : undefined}
        onClick={toggle}
        onKeyDown={handleKeyDown}
      >
        <span className="sf-ui-switch-track" aria-hidden="true">
          <span className="sf-ui-switch-thumb" />
        </span>
        <span className="sf-ui-switch-text">
          <span className="sf-ui-switch-label">{props.label}</span>
          {props.description !== undefined && props.description !== null && props.description !== "" ? (
            <span id={descriptionId} className="sf-ui-switch-description">{props.description}</span>
          ) : null}
        </span>
      </button>
      {hasReadOnlyReason ? (
        <span id={reasonId} className="sf-ui-switch-reason">{props.readOnlyReason}</span>
      ) : null}
    </div>
  );
}
