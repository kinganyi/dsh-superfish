/**
 * Test-only build entry (`lib/test-exports.js`, NOT shipped — absent from package.json#files).
 *
 * `verify-m4` and `verify-v31-roster-governance` exercise pure client view helpers that are
 * not part of the host bundle's public surface. Re-exporting them through this small tsdown
 * entry lets those suites load a built artifact instead of importing src TypeScript files
 * directly (Artifact Truth), without pulling React/client `.d.ts` files into the host bundle.
 *
 * Every export here is a pure function with type-only imports; no React or DOM code is
 * bundled. If a helper gains runtime dependencies, this entry will fail the build rather
 * than silently testing unbuilt sources.
 */
export { classifySessionScope, groupProjectSessions } from "../client/pages/projects/sessionScope.ts";
export { deriveRosterRowView } from "../client/pages/projects/rosterView.ts";
export { computeFloatingCoords } from "../client/utils/floatingGeometry.ts";
export { resolveSuperfishInvalidationPrefixes } from "../client/cache.ts";
// Storage primitives for the worker-thread concurrency race (verify-o10 T5). A worker thread
// must not import `lib/index.js` (the host bundle's corpus worker channel keeps it alive);
// this small artifact carries only the storage constructor/open helper.
export { openSqlite } from "../storage/sqlite-engine.ts";
export { CompanionStore } from "../storage/companion-store.ts";
// Cross-process DirLock proof (verify-o09 T4/T5): its child processes must not boot the full host
// bundle either — that would start the corpus-worker channel and blur the pure lock race.
export { DirLock, DirLockError } from "../storage/dir-lock.ts";
export { summarizeOwnerAttention } from "../client/pages/projects/projectAttention.ts";
export { shouldRefreshKrDetail, shouldRefreshProjectDetail } from "../client/pages/projects/krRefresh.ts";
export {
  KR_FORMAL_LIFECYCLES,
  KR_VISIBLE_FORMAL_LIFECYCLES,
  formalKrCounts,
  isVisibleKr,
  krCanEditDefinition,
  krCanReopen,
  visibleFormalKrs,
} from "../client/pages/projects/krView.ts";
export {
  LEGACY_ADOPT_NOTE,
  buildLegacyAdoptPayload,
  krCanRetire,
  krDeliveryAcceptBlock,
  krDeliveryTarget,
  pendingProposalList,
  submittedDeliveries,
} from "../client/pages/projects/krQuickActions.ts";
export { artifactRootRows, defaultSessionWorkspaces } from "../client/pages/projects/artifactRootsView.ts";
export {
  buildPatrolRows,
  closedPatrolReminderKeys,
  patrolGoalRefDisplay,
  patrolFollowupStatusMeta,
  patrolStatusMeta,
  selectClosedFollowups,
  selectOrphanActiveFollowups,
  summarizePatrolView,
  visiblePatrolReminders,
} from "../client/pages/projects/patrolView.ts";
export {
  SIGNALS_PAGE_LIMIT,
  SIGNALS_FILTER_DRAIN_MAX_PAGES,
  collectSignalFilterKinds,
  planSignalFilterDrain,
} from "../client/pages/evolution/signalPaging.ts";
