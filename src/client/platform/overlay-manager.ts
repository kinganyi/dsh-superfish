/**
 * OverlayManager singleton modal stack & global overlay governance
 * (`src/client/platform/overlay-manager.ts`).
 *
 * Responsibilities (spec `03` §4.2):
 *  - Immutable stack array (push / remove by exact id — never overwrite siblings).
 *  - `hasOpenModalOverlay()` and `isEventInsideOpenOverlay(target)` pure queries.
 *  - Window capture Escape: closes topmost open popup listbox first, otherwise ONLY the top
 *    stack entry (`preventDefault` + `stopPropagation` + `stopImmediatePropagation`).
 *  - Modal `inert` + `aria-hidden` background isolation & `body` scroll lock with exact original
 *    value snapshot/restore (reference-counted by derived modal presence).
 *  - Tab focus trap across dialog + owned portaled popovers sharing `data-sf-overlay-id`, plus
 *    focus-in containment and focus return to `returnFocusTo` on close.
 *  - Bubble-phase shield on `document` so keydown inside overlays never reaches `window` global
 *    hotkey listeners; `data-sf-modal-open="true"` on `<body>` while modal is open.
 *  - `useOverlayStack()`, `useGlobalHotkeys()` and `OverlayOwnerContext` for UI primitives.
 */
import {
  Fragment,
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { isImeComposing } from "../utils/keyboard.ts";
import { acquireSurfaceStyles, releaseSurfaceStyles } from "./surface-styles.ts";

export type OverlayKind = "dialog" | "confirm" | "menu" | "drawer-info" | "pet-popover";
export type OverlayCloseReason = "escape" | "backdrop" | "api";

export interface OverlayEntry {
  id: string;
  kind: OverlayKind;
  modal: boolean;
  rootEl: HTMLElement | null;
  returnFocusTo: HTMLElement | null;
  onRequestClose: (reason: OverlayCloseReason) => void;
  dismissOnBackdrop: boolean;
}

export type OverlayPushInput = Omit<OverlayEntry, "id" | "returnFocusTo"> & {
  readonly id?: string;
  readonly returnFocusTo?: HTMLElement | null;
};

export const OVERLAY_BASE_Z_INDEX = 1200;
export const OVERLAY_Z_INDEX_STEP = 10;

export function overlayZIndexForStackIndex(stackIndex: number): number {
  return OVERLAY_BASE_Z_INDEX + Math.max(0, stackIndex) * OVERLAY_Z_INDEX_STEP;
}

/** CSS selector fragments whale/global controls can exclude (spec `03` §4.1/§4.2). */
export const WHALE_SAFE_OVERLAY_SELECTOR = '[data-sf-overlay-id], [data-sf-portal-root]';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

let overlaySeq = 0;
export function createOverlayId(prefix = "sf-ov"): string {
  overlaySeq += 1;
  return `${prefix}-${String(overlaySeq)}`;
}

// ──────────────────────────────────────────────────────────────────────────────
// Store state
// ──────────────────────────────────────────────────────────────────────────────

let stack: readonly OverlayEntry[] = [];
const stackListeners = new Set<() => void>();

export interface OverlayPopupRegistration {
  readonly id: string;
  onEscape: () => void;
  onTab?: () => void;
  el?: HTMLElement | null;
}

const openPopups: OverlayPopupRegistration[] = [];

interface ElementLockSnapshot {
  readonly hadInertAttr: boolean;
  readonly inertAttr: string | null;
  readonly inertProp: boolean;
  readonly hadAriaHidden: boolean;
  readonly ariaHiddenAttr: string | null;
}

interface ModalLockState {
  readonly doc: Document;
  readonly snapshots: Map<HTMLElement, ElementLockSnapshot>;
  readonly bodyOverflow: string;
  readonly hadBodyModalOpen: boolean;
  readonly bodyModalOpenValue: string | null;
}

let modalLock: ModalLockState | null = null;
let attachedWindow: Window | null = null;
let attachedDocument: Document | null = null;
let focusRedirectInFlight = false;

// ──────────────────────────────────────────────────────────────────────────────
// Pure queries & DOM helpers
// ──────────────────────────────────────────────────────────────────────────────

export function getOverlayStack(): readonly OverlayEntry[] {
  return stack;
}

export function subscribeOverlayStack(listener: () => void): () => void {
  stackListeners.add(listener);
  return () => {
    stackListeners.delete(listener);
  };
}

export function getOverlayEntry(id: string): OverlayEntry | undefined {
  return stack.find((entry) => entry.id === id);
}

export function isTopOverlayEntry(id: string): boolean {
  return stack.length > 0 && stack[stack.length - 1]?.id === id;
}

export function getTopOverlayEntry(): OverlayEntry | undefined {
  return stack.length > 0 ? stack[stack.length - 1] : undefined;
}

export function getTopModalOverlayEntry(): OverlayEntry | undefined {
  return stack.findLast((entry) => entry.modal);
}

export function getOverlayStackIndex(id: string): number {
  return stack.findIndex((entry) => entry.id === id);
}

/** True when any modal overlay is open (used by global hotkey handlers to bail out). */
export function hasOpenModalOverlay(): boolean {
  return stack.some((entry) => entry.modal);
}

function toNode(value: unknown): Node | null {
  if (!value || typeof value !== "object") return null;
  if (typeof (value as Node).nodeType === "number") return value as Node;
  return null;
}

function containsNode(container: HTMLElement | null | undefined, node: Node | null): boolean {
  if (!container || !node || !container.isConnected) return false;
  try {
    return container === node || container.contains(node);
  } catch {
    return false;
  }
}

/** True if an event target lies inside an open overlay root, owned portaled subtree or open popup. */
export function isEventInsideOpenOverlay(target: EventTarget | null): boolean {
  const node = toNode(target);
  if (!node) return false;
  for (const entry of stack) {
    if (containsNode(entry.rootEl, node)) return true;
  }
  for (const popup of openPopups) {
    if (containsNode(popup.el, node)) return true;
  }
  const openIds = new Set<string>();
  for (const entry of stack) openIds.add(entry.id);
  if (openIds.size === 0) return false;

  let cur: Node | null = node;
  while (cur) {
    const el = cur as Element;
    if (typeof el.getAttribute === "function") {
      const ownerId = el.getAttribute("data-sf-overlay-id");
      if (ownerId && openIds.has(ownerId)) return true;
    }
    if (cur.parentNode) {
      cur = cur.parentNode;
    } else {
      const root: Node | null = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      const host: Element | null = root && (root as ShadowRoot).host ? (root as ShadowRoot).host : null;
      cur = host !== null && host !== cur ? host : null;
    }
  }
  return false;
}

function isElementStyleVisible(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  if (el.closest("[inert], [hidden], [aria-hidden='true']")) return false;
  try {
    const doc = el.ownerDocument;
    const win = doc?.defaultView;
    if (win && typeof win.getComputedStyle === "function") {
      const style = win.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
  } catch {
    // Inline fallback below if computed style is unavailable.
    if (el.style.display === "none" || el.style.visibility === "hidden") return false;
  }
  return true;
}

function isTabbableWithinEntry(el: HTMLElement, entryId: string): boolean {
  if (!el.isConnected || el.tabIndex < 0 || el.hasAttribute("disabled")) return false;
  const owner = el.closest("[data-sf-overlay-id]");
  if (owner && owner.getAttribute("data-sf-overlay-id") !== entryId) return false;
  if (el.closest("[data-sf-listbox-open='true']")) return false;
  return isElementStyleVisible(el);
}

/**
 * All focusable DOM roots belonging to `entry.id`: its dialog root plus every portaled element
 * carrying the matching `data-sf-overlay-id` (e.g. `<SfSelect>` listbox popovers), deduplicated
 * so nested matches never collect the same element twice.
 */
export function collectOverlayContainers(entry: OverlayEntry): HTMLElement[] {
  const containers: HTMLElement[] = [];
  if (entry.rootEl && entry.rootEl.isConnected) containers.push(entry.rootEl);
  const doc = entry.rootEl?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  if (!doc) return containers;

  const tagged = Array.from(doc.querySelectorAll<HTMLElement>("[data-sf-overlay-id]"));
  for (const el of tagged) {
    if (el.getAttribute("data-sf-overlay-id") !== entry.id || !el.isConnected) continue;
    if (containers.some((parent) => parent === el || parent.contains(el))) continue;
    containers.push(el);
  }
  return containers;
}

/** Collect tabbable controls for a stack entry in stable container/DOM order (deduplicated). */
export function collectOverlayFocusables(entry: OverlayEntry): HTMLElement[] {
  const seen = new Set<HTMLElement>();
  const out: HTMLElement[] = [];
  for (const container of collectOverlayContainers(entry)) {
    const candidates: HTMLElement[] = [];
    if (container.matches(FOCUSABLE_SELECTOR)) candidates.push(container);
    candidates.push(...Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)));
    for (const el of candidates) {
      if (seen.has(el)) continue;
      if (!isTabbableWithinEntry(el, entry.id)) continue;
      seen.add(el);
      out.push(el);
    }
  }
  return out;
}

function getPanelElementForEntry(entry: OverlayEntry): HTMLElement | null {
  if (!entry.rootEl || !entry.rootEl.isConnected) return null;
  return entry.rootEl.querySelector<HTMLElement>('[role="dialog"]') ?? entry.rootEl;
}

function focusElementSafe(el: HTMLElement | null | undefined): void {
  if (!el || !el.isConnected) return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    try {
      el.focus();
    } catch {
      // Never throw on focus restoration.
    }
  }
}

function isNodeInsideEntry(target: Node | null, entry: OverlayEntry): boolean {
  if (!target) return false;
  for (const container of collectOverlayContainers(entry)) {
    if (containsNode(container, target)) return true;
  }
  return false;
}

function focusFallbackIntoEntry(entry: OverlayEntry): void {
  const items = collectOverlayFocusables(entry);
  if (items.length > 0) {
    focusElementSafe(items[0]);
    return;
  }
  focusElementSafe(getPanelElementForEntry(entry));
}

// ──────────────────────────────────────────────────────────────────────────────
// Global listeners & side-effect synchronization
// ──────────────────────────────────────────────────────────────────────────────

function notifyStackListeners(): void {
  for (const listener of [...stackListeners]) {
    try {
      listener();
    } catch {
      // Subscriber failures must not break overlay bookkeeping.
    }
  }
}

function onWindowKeyDownCapture(e: KeyboardEvent): void {
  if (isImeComposing(e)) return;

  if (e.key === "Escape") {
    // Open listboxes/popovers consume Escape before any dialog beneath them.
    if (openPopups.length > 0) {
      const popup = openPopups[openPopups.length - 1]!;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      try {
        popup.onEscape();
      } catch {
        // Dismisser must never throw into window event dispatch.
      }
      return;
    }
    if (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      try {
        top.onRequestClose("escape");
      } catch {
        // Request-close handler is caller-owned; never break keyboard loop.
      }
    }
    return;
  }

  if (e.key === "Tab") {
    const topModal = getTopModalOverlayEntry();
    if (!topModal) return;

    // Tab dismisses open listbox popups without returning focus to their trigger first.
    for (const popup of [...openPopups]) {
      try {
        popup.onTab?.();
      } catch {
        // Ignore individual popup cleanup errors.
      }
    }

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const items = collectOverlayFocusables(topModal);
    if (items.length === 0) {
      focusElementSafe(getPanelElementForEntry(topModal));
      return;
    }
    const doc = topModal.rootEl?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    const active = (doc?.activeElement ?? null) as HTMLElement | null;
    const idx = active ? items.indexOf(active) : -1;
    const nextIdx =
      idx < 0
        ? e.shiftKey
          ? items.length - 1
          : 0
        : e.shiftKey
          ? (idx - 1 + items.length) % items.length
          : (idx + 1) % items.length;
    focusElementSafe(items[nextIdx]);
  }
}

/** Bubble listener on `document`: stops modal keystrokes from reaching `window` hotkey handlers. */
function onDocumentKeyDownBubble(e: KeyboardEvent): void {
  if (hasOpenModalOverlay() || isEventInsideOpenOverlay(e.target)) {
    e.stopPropagation();
  }
}

/** Focus containment for modal dialogs (redirects programmatic/outside focus back inside). */
function onDocumentFocusIn(e: FocusEvent): void {
  if (focusRedirectInFlight) return;
  const topModal = getTopModalOverlayEntry();
  if (!topModal) return;
  const node = toNode(e.target);
  if (isNodeInsideEntry(node, topModal)) return;
  for (const popup of openPopups) {
    if (containsNode(popup.el, node)) return;
  }
  focusRedirectInFlight = true;
  try {
    focusFallbackIntoEntry(topModal);
  } finally {
    focusRedirectInFlight = false;
  }
}

function snapshotElementLock(el: HTMLElement): ElementLockSnapshot {
  const inertProp = (el as HTMLElement & { inert?: boolean }).inert;
  return {
    hadInertAttr: el.hasAttribute("inert"),
    inertAttr: el.getAttribute("inert"),
    inertProp: typeof inertProp === "boolean" ? inertProp : el.hasAttribute("inert"),
    hadAriaHidden: el.hasAttribute("aria-hidden"),
    ariaHiddenAttr: el.getAttribute("aria-hidden"),
  };
}

function applyElementLock(el: HTMLElement): void {
  try {
    (el as HTMLElement & { inert?: boolean }).inert = true;
  } catch {
    // Attribute fallback below still marks inertness.
  }
  el.setAttribute("inert", "");
  el.setAttribute("aria-hidden", "true");
}

function restoreElementLock(el: HTMLElement, snap: ElementLockSnapshot): void {
  try {
    (el as HTMLElement & { inert?: boolean }).inert = snap.inertProp;
  } catch {
    // Attribute restore below is authoritative.
  }
  if (snap.hadInertAttr) el.setAttribute("inert", snap.inertAttr ?? "");
  else el.removeAttribute("inert");

  if (snap.hadAriaHidden) el.setAttribute("aria-hidden", snap.ariaHiddenAttr ?? "");
  else el.removeAttribute("aria-hidden");
}

function isNonBackgroundTag(tagName: string): boolean {
  return (
    tagName === "SCRIPT"
    || tagName === "STYLE"
    || tagName === "LINK"
    || tagName === "META"
    || tagName === "TEMPLATE"
    || tagName === "NOSCRIPT"
  );
}

function collectBackgroundTargets(doc: Document): HTMLElement[] {
  const out: HTMLElement[] = [];
  if (!doc.body) return out;
  const modalEntries = stack.filter((entry) => entry.modal);
  const openIds = new Set(stack.map((entry) => entry.id));
  const isSafeTarget = (el: HTMLElement): boolean => {
    if (isNonBackgroundTag(el.tagName)) return false;
    if (el.hasAttribute("data-sf-portal-root")) return false;
    if (el.getAttribute("data-sf-keep-interactive") === "true") return false;
    // Never inert an open overlay root, owned portaled subtree root, or any of their ancestors.
    const taggedOwner = el.getAttribute("data-sf-overlay-id");
    if (taggedOwner && openIds.has(taggedOwner)) return false;
    for (const entry of modalEntries) {
      if (entry.rootEl && (entry.rootEl === el || el.contains(entry.rootEl))) return false;
    }
    return true;
  };

  for (const child of Array.from(doc.body.children)) {
    if (child instanceof HTMLElement && isSafeTarget(child)) out.push(child);
  }
  const rootById = doc.getElementById("root");
  if (rootById && isSafeTarget(rootById) && !out.includes(rootById)) out.push(rootById);

  // Keep only topmost containers so nested containers are locked via their ancestor.
  return out.filter((candidate) => !out.some((other) => other !== candidate && other.contains(candidate)));
}

function syncModalLock(): void {
  const shouldLock = stack.some((entry) => entry.modal);
  if (shouldLock) {
    const doc =
      stack.find((entry) => entry.modal && entry.rootEl)?.rootEl?.ownerDocument
      ?? (typeof document !== "undefined" ? document : null);
    if (!doc || !doc.body) return;

    if (!modalLock) {
      modalLock = {
        doc,
        snapshots: new Map(),
        bodyOverflow: doc.body.style.overflow,
        hadBodyModalOpen: doc.body.hasAttribute("data-sf-modal-open"),
        bodyModalOpenValue: doc.body.getAttribute("data-sf-modal-open"),
      };
    }
    if (modalLock.doc !== doc) return;

    const targets = collectBackgroundTargets(doc);
    for (const el of targets) {
      if (!modalLock.snapshots.has(el)) {
        modalLock.snapshots.set(el, snapshotElementLock(el));
      }
      // Re-assert in case external code touched attributes during the modal session.
      applyElementLock(el);
    }
    doc.body.style.overflow = "hidden";
    doc.body.setAttribute("data-sf-modal-open", "true");
    return;
  }

  if (modalLock) {
    const lock = modalLock;
    modalLock = null;
    for (const [el, snap] of lock.snapshots.entries()) {
      restoreElementLock(el, snap);
    }
    if (lock.doc.body) {
      lock.doc.body.style.overflow = lock.bodyOverflow;
      if (lock.hadBodyModalOpen) {
        lock.doc.body.setAttribute("data-sf-modal-open", lock.bodyModalOpenValue ?? "");
      } else {
        lock.doc.body.removeAttribute("data-sf-modal-open");
      }
    }
  }
}

function detachGlobalListeners(): void {
  if (attachedWindow) {
    attachedWindow.removeEventListener("keydown", onWindowKeyDownCapture, true);
    attachedWindow = null;
  }
  if (attachedDocument) {
    attachedDocument.removeEventListener("keydown", onDocumentKeyDownBubble, false);
    attachedDocument.removeEventListener("focusin", onDocumentFocusIn, false);
    attachedDocument = null;
  }
}

function syncGlobalListeners(): void {
  const needed = stack.length > 0 || openPopups.length > 0;
  if (!needed) {
    detachGlobalListeners();
    return;
  }
  const doc =
    stack.find((entry) => entry.rootEl)?.rootEl?.ownerDocument
    ?? openPopups.find((p) => p.el)?.el?.ownerDocument
    ?? (typeof document !== "undefined" ? document : null);
  if (!doc) return;
  const win = doc.defaultView ?? (typeof window !== "undefined" ? window : null);
  if (!win) return;

  if (attachedDocument && attachedDocument !== doc) detachGlobalListeners();
  if (attachedWindow && attachedWindow !== win) detachGlobalListeners();
  if (!attachedWindow) {
    attachedWindow = win;
    win.addEventListener("keydown", onWindowKeyDownCapture, true);
  }
  if (!attachedDocument) {
    attachedDocument = doc;
    doc.addEventListener("keydown", onDocumentKeyDownBubble, false);
    doc.addEventListener("focusin", onDocumentFocusIn, false);
  }
}

function syncOverlaySideEffects(): void {
  syncModalLock();
  syncGlobalListeners();
}

// ──────────────────────────────────────────────────────────────────────────────
// Public stack operations & popup registration
// ──────────────────────────────────────────────────────────────────────────────

export function pushOverlay(input: OverlayPushInput): string {
  const kind: OverlayKind = input.kind;
  const id = input.id ?? createOverlayId("sf-ov");
  const returnFocusTo =
    input.returnFocusTo !== undefined
      ? input.returnFocusTo
      : typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  const normalized: OverlayEntry = {
    id,
    kind,
    modal: input.modal,
    rootEl: input.rootEl ?? null,
    returnFocusTo,
    onRequestClose: input.onRequestClose,
    dismissOnBackdrop: input.dismissOnBackdrop,
  };
  stack = [...stack.filter((entry) => entry.id !== id), normalized];
  syncOverlaySideEffects();
  notifyStackListeners();
  return id;
}

function restoreFocusAfterClose(removed: OverlayEntry): void {
  const target = removed.returnFocusTo;
  const modalStillOpen = stack.some((entry) => entry.modal);
  if (target && target.isConnected) {
    if (!modalStillOpen || isEventInsideOpenOverlay(target)) {
      focusElementSafe(target);
      return;
    }
  }
  const topModal = getTopModalOverlayEntry();
  if (topModal) {
    focusFallbackIntoEntry(topModal);
    return;
  }
  const doc =
    target?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  if (!doc) return;
  const fallback = doc.querySelector<HTMLElement>(
    "main button:not([disabled]), [role='main'] button:not([disabled]), .sf-main button:not([disabled]), main [tabindex='0']",
  );
  if (fallback && !fallback.closest("[inert]")) focusElementSafe(fallback);
}

export function removeOverlay(id: string, options?: { readonly restoreFocus?: boolean }): boolean {
  const idx = stack.findIndex((entry) => entry.id === id);
  if (idx < 0) return false;
  const removed = stack[idx]!;
  stack = [...stack.slice(0, idx), ...stack.slice(idx + 1)];
  syncOverlaySideEffects();
  notifyStackListeners();
  if (options?.restoreFocus !== false) {
    restoreFocusAfterClose(removed);
  }
  return true;
}

export function setOverlayRootElement(id: string, el: HTMLElement | null): void {
  const entry = stack.find((item) => item.id === id);
  if (!entry || entry.rootEl === el) return;
  stack = stack.map((item) => (item.id === id ? { ...item, rootEl: el } : item));
  syncOverlaySideEffects();
  notifyStackListeners();
}

/** Invoke a stack entry's caller-owned close callback (caller decides whether to unmount). */
export function requestOverlayClose(id: string, reason: OverlayCloseReason = "api"): boolean {
  const entry = stack.find((item) => item.id === id);
  if (!entry) return false;
  entry.onRequestClose(reason);
  return true;
}

/** Dismiss the current top entry through its `onRequestClose` callback. */
export function requestTopOverlayClose(reason: OverlayCloseReason = "api"): boolean {
  const top = getTopOverlayEntry();
  if (!top) return false;
  top.onRequestClose(reason);
  return true;
}

/**
 * Register an open non-dialog popup (such as an expanded `<SfSelect>` listbox) so Escape dismisses
 * it before any modal dialog underneath, and outside-overlay checks recognize its elements.
 * Most recently registered popup is treated as topmost. Disposer only removes its own registration.
 */
export function registerOverlayPopup(registration: OverlayPopupRegistration): () => void {
  const existingIdx = openPopups.indexOf(registration);
  if (existingIdx >= 0) openPopups.splice(existingIdx, 1);
  openPopups.push(registration);
  syncOverlaySideEffects();
  return () => {
    const idx = openPopups.indexOf(registration);
    if (idx < 0) return;
    openPopups.splice(idx, 1);
    syncOverlaySideEffects();
  };
}

/** Selector string for whale global controls to exclude (`03` §4.1). */
export function shouldSuppressGlobalHotkey(target?: EventTarget | null): boolean {
  if (hasOpenModalOverlay()) return true;
  if (target !== undefined && target !== null) return isEventInsideOpenOverlay(target);
  return false;
}

/**
 * Object-style facade over the same singleton stack (for callers preferring `overlayManager.push`
 * and `overlayManager.hasOpenModalOverlay()` over standalone functions).
 */
export const overlayManager = Object.freeze({
  push: pushOverlay,
  remove: removeOverlay,
  getStack: getOverlayStack,
  getTop: getTopOverlayEntry,
  getTopModal: getTopModalOverlayEntry,
  getById: getOverlayEntry,
  getIndex: getOverlayStackIndex,
  isTop: isTopOverlayEntry,
  requestClose: requestOverlayClose,
  requestTopClose: requestTopOverlayClose,
  hasOpenModalOverlay,
  isEventInsideOpenOverlay,
  subscribe: subscribeOverlayStack,
  setRootElement: setOverlayRootElement,
});

// ──────────────────────────────────────────────────────────────────────────────
// React bindings
// ──────────────────────────────────────────────────────────────────────────────

/** Context carrying the owning `<SfDialog>` overlay id so inner portals (e.g. selects) join it. */
export const OverlayOwnerContext = createContext<string | null>(null);

export function useOverlayOwnerId(): string | null {
  return useContext(OverlayOwnerContext);
}

export function useOverlayStack(): readonly OverlayEntry[] {
  return useSyncExternalStore(subscribeOverlayStack, getOverlayStack, getOverlayStack);
}

export interface UseGlobalHotkeysOptions {
  readonly enabled?: boolean;
  /** Allow handler to run even while a modal overlay is open (default false — spec default guard). */
  readonly allowInModal?: boolean;
  /** Listen in capture phase on window (default false). */
  readonly capture?: boolean;
}

/**
 * Global hotkey hook whose first guard is always `if (hasOpenModalOverlay()) return;`
 * (unless explicitly opted out via `allowInModal`), plus IME composition guard.
 */
export function useGlobalHotkeys(
  handler: (event: KeyboardEvent) => void,
  options: UseGlobalHotkeysOptions = {},
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const enabled = options.enabled !== false;
  const allowInModal = options.allowInModal === true;
  const capture = options.capture === true;

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!allowInModal && hasOpenModalOverlay()) return;
      if (isImeComposing(e)) return;
      handlerRef.current(e);
    };
    window.addEventListener("keydown", onKeyDown, capture);
    return () => window.removeEventListener("keydown", onKeyDown, capture);
  }, [enabled, allowInModal, capture]);
}

/**
 * `<OverlayManager>` convenience wrapper: groups overlay-triggering subtrees and keeps the
 * shared shell `<style data-sf-surface-styles="v3">` mounted while present. The stack itself is
 * a module-level singleton shared across all wrappers and portals.
 */
export function OverlayManager(props: { readonly children?: ReactNode }): ReactElement {
  useEffect(() => {
    const doc = typeof document !== "undefined" ? document : null;
    acquireSurfaceStyles(doc);
    return () => releaseSurfaceStyles(doc);
  }, []);
  return createElement(Fragment, null, props.children ?? null);
}
