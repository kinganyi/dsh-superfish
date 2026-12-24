/**
 * Barrel export for SuperFish shell platform layer (`src/client/platform/`).
 * Pure local structural interfaces — no host package imports.
 */
export * from "./ports.ts";
export type {
  SfNavTarget,
  SfNavTargetType,
  SfNavigateOptions,
  SuperfishNavigator,
  SfNavigatorSurface,
  CreateSuperfishNavigatorOptions,
  NavigatorProviderProps,
} from "./navigator.ts";
export {
  SF_NAVIGATE_EVENT,
  SF_MAIN_PANEL_KEY,
  sfNavEventTarget,
  onSfNavigateEvent,
  enqueueDeepLink,
  peekDeepLinkQueue,
  getDeepLinkQueueSnapshot,
  subscribeDeepLinkQueue,
  getPendingDeepLink,
  ackPendingDeepLink,
  consumePendingDeepLink,
  clearDeepLinkQueue,
  navTargetToContentKind,
  DefaultSuperfishNavigator,
  createSuperfishNavigator,
  createBridgeSuperfishNavigator,
  noopSuperfishNavigator,
  fallbackSuperfishNavigator,
  NavigatorContext,
  NavigatorProvider,
  useSuperfishNavigator,
} from "./navigator.ts";

export type {
  OverlayKind,
  OverlayCloseReason,
  OverlayEntry,
  OverlayPushInput,
  OverlayPopupRegistration,
  UseGlobalHotkeysOptions,
} from "./overlay-manager.ts";
export {
  OVERLAY_BASE_Z_INDEX,
  OVERLAY_Z_INDEX_STEP,
  WHALE_SAFE_OVERLAY_SELECTOR,
  overlayZIndexForStackIndex,
  createOverlayId,
  getOverlayStack,
  subscribeOverlayStack,
  getOverlayEntry,
  isTopOverlayEntry,
  getTopOverlayEntry,
  getTopModalOverlayEntry,
  getOverlayStackIndex,
  hasOpenModalOverlay,
  isEventInsideOpenOverlay,
  collectOverlayContainers,
  collectOverlayFocusables,
  pushOverlay,
  removeOverlay,
  setOverlayRootElement,
  requestOverlayClose,
  requestTopOverlayClose,
  registerOverlayPopup,
  shouldSuppressGlobalHotkey,
  overlayManager,
  OverlayOwnerContext,
  useOverlayOwnerId,
  useOverlayStack,
  useGlobalHotkeys,
  OverlayManager,
} from "./overlay-manager.ts";

export type {
  SfDensity,
  SfZone,
  SfSurfaceKind,
  SfSurfaceScopeProps,
  SfSurfaceScopeContextValue,
} from "./surface-scope.tsx";
export {
  SfSurfaceScope,
  SurfaceScopeContext,
  DEFAULT_SURFACE_SCOPE_CONTEXT,
  useOptionalSurfaceScope,
  useSurfaceScope,
  zoneToThemeZone,
  readHostDarkFromDom,
} from "./surface-scope.tsx";

export {
  SURFACE_STYLE_ATTR,
  SURFACE_STYLE_VERSION,
  SURFACE_STYLE_SELECTOR,
  SURFACE_STYLE_DEFAULT_HEIGHT,
  SURFACE_STYLES_CSS,
  acquireSurfaceStyles,
  releaseSurfaceStyles,
  ensureSurfaceStyles,
} from "./surface-styles.ts";
