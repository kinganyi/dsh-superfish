/**
 * Pure gating helpers for live project-detail refresh (`src/client/pages/projects/krRefresh.ts`).
 *
 * The project page's serialized 4s poll refreshes the lightweight `detail` snapshot while the
 * project overview is active. With the management drawer closed the overview header / attention
 * panel ("待你处理", proposed KR count) must keep up with async AI proposals and deliveries.
 * Other open drawer tabs (e.g. the goal editor) are deliberately skipped so a background detail
 * replacement can never reset a local draft; the KR drawer tab stays live as before.
 */
export function shouldRefreshProjectDetail(
  drawerOpen: boolean,
  drawerTab: string | null | undefined,
  isActive: boolean,
  selectedKey: string | null | undefined,
): boolean {
  const hasProject = typeof selectedKey === "string" && selectedKey.trim().length > 0;
  if (isActive !== true || !hasProject) return false;
  return drawerOpen !== true || drawerTab === "krs";
}

/**
 * Immediate refresh trigger when opening the KR drawer or switching to its tab.
 * (Polling uses `shouldRefreshProjectDetail`; this helper keeps the open/tab-switch semantics.)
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
    && shouldRefreshProjectDetail(drawerOpen, drawerTab, isActive, selectedKey)
  );
}
