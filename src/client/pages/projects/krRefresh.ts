/**
 * Pure gating helper for live KR detail refresh (`src/client/pages/projects/krRefresh.ts`).
 *
 * The project page's existing serialized poll re-fetches the project detail only while the
 * KR drawer tab is open and the panel is active; opening the drawer/tab refreshes immediately.
 */
export function shouldRefreshKrDetail(
  drawerOpen: boolean,
  drawerTab: string | null | undefined,
  isActive: boolean,
  selectedKey: string | null | undefined,
): boolean {
  return (
    drawerOpen === true
    && drawerTab === "krs"
    && isActive === true
    && typeof selectedKey === "string"
    && selectedKey.trim().length > 0
  );
}
