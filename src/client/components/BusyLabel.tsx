/** Both labels share one grid cell. Only the current one is readable or selectable. */
export function BusyLabel({ busy, pending, children }: {
  readonly busy: boolean | undefined;
  readonly pending: string;
  readonly children: string;
}) {
  return (
    <span className="sf-busy-label" data-reserve={busy ? children : pending}>
      <span>{busy ? pending : children}</span>
    </span>
  );
}
