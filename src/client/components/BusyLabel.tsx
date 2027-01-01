import { useEffect } from "react";
import { ensureLoadingStyles } from "./loading-styles.ts";

/** Both labels share one grid cell. Only the current one is readable or selectable. */
export function BusyLabel({ busy, pending, children }: {
  readonly busy: boolean | undefined;
  readonly pending: string;
  readonly children: string;
}) {
  // The busy dot is pure CSS from loading-styles.ts; make sure those rules exist even on
  // surfaces that never mount an SfLoading (idempotent, never touches DOM text).
  useEffect(() => {
    ensureLoadingStyles();
  }, []);
  return (
    <span className="sf-busy-label" data-reserve={busy ? children : pending} data-busy={busy ? "true" : undefined}>
      <span>{busy ? pending : children}</span>
    </span>
  );
}
