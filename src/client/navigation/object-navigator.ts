/**
 * W24 W2-A — typed object direct-open adapter over the existing `SuperfishNavigator`.
 *
 * `SuperfishNavigator` speaks `SfNavTarget` domain coordinates. This module adds the
 * object-centric entry point callers actually hold: a discriminated `ObjectRef`
 * (`project` / `libraryItem` / `knowledgeDoc` / `memory` / `session` / `outcome` / `bot`
 * / `delivery` / `artifact` / `proposal`). Every kind dispatches to an injected real
 * callback (for example the `LibraryManagerModal` projectId/itemId props, the
 * stage-n1 reader `initialId = readerRef`, the host `openSession` callback) and falls
 * back to `SuperfishNavigator.navigate(...)` when only the domain navigator is wired.
 *
 * Missing callbacks return `false` — the adapter never pretends a jump happened.
 * A small back stack records `captureCurrent()` before every successful `openObject`.
 */
import { ackPendingDeepLink, peekDeepLinkQueue, type SfNavTarget, type SuperfishNavigator } from "../platform/navigator.ts";

export interface ProjectObjectRef {
  readonly kind: "project";
  readonly id: string;
  readonly view?: "results" | "workstreams" | "materials" | "sessions" | "goal" | "settings";
  readonly krId?: string;
}

export interface LibraryItemObjectRef {
  readonly kind: "libraryItem";
  readonly id: string;
  readonly projectId: string;
  readonly readerRef?: string;
}

export interface KnowledgeDocObjectRef {
  readonly kind: "knowledgeDoc";
  readonly id: string;
  readonly readerRef?: string;
  readonly version?: number;
  readonly line?: number;
}

export interface MemoryObjectRef {
  readonly kind: "memory";
  readonly id: string;
  readonly readerRef?: string;
}

export interface SessionObjectRef {
  readonly kind: "session";
  readonly id: string;
  readonly seq?: number;
}

export interface OutcomeObjectRef {
  readonly kind: "outcome";
  readonly id: string;
  readonly projectId?: string;
}

export interface BotObjectRef {
  readonly kind: "bot";
  readonly id: string;
  readonly tab?: "overview" | "sessions" | "functions" | "permissions";
}

export interface DeliveryObjectRef {
  readonly kind: "delivery";
  readonly id: string;
  readonly projectId: string;
  readonly krId: string;
}

export interface ArtifactObjectRef {
  readonly kind: "artifact";
  readonly id: string;
  readonly versionId?: string;
  readonly annotationId?: string;
}

export interface ProposalObjectRef {
  readonly kind: "proposal";
  readonly id: string;
  readonly tab?: "evolution" | "self";
}

export type ObjectRef =
  | ProjectObjectRef
  | LibraryItemObjectRef
  | KnowledgeDocObjectRef
  | MemoryObjectRef
  | SessionObjectRef
  | OutcomeObjectRef
  | BotObjectRef
  | DeliveryObjectRef
  | ArtifactObjectRef
  | ProposalObjectRef;

export type ObjectRefKind = ObjectRef["kind"];

export type ObjectOpenResult = boolean | void | Promise<boolean | void>;

export interface ObjectNavigatorDeps {
  /** Existing typed domain navigator (SfNavTarget dispatch). Used as fallback per kind. */
  readonly navigator?: SuperfishNavigator;
  readonly openProject?: (ref: ProjectObjectRef) => ObjectOpenResult;
  /** Open the project material XL modal and preselect `itemId` (LibraryManagerModal props). */
  readonly openLibraryItem?: (input: { readonly projectId: string; readonly itemId: string }) => ObjectOpenResult;
  /** Open the knowledge “查阅” reader at a readerRef (stage-n1 Reader `initialId`). */
  readonly openKnowledgeDoc?: (input: {
    readonly readerRef: string;
    readonly docId: string;
    readonly version?: number;
    readonly line?: number;
  }) => ObjectOpenResult;
  readonly openMemory?: (input: { readonly entryId: string; readonly readerRef?: string }) => ObjectOpenResult;
  /** Host `openSession` callback (open or focus the DSH session). */
  readonly openSession?: (sessionId: string, options?: { readonly seq?: number }) => ObjectOpenResult;
  readonly openOutcome?: (input: { readonly outcomeId: string; readonly projectId?: string }) => ObjectOpenResult;
  readonly openBot?: (input: { readonly botId: string; readonly tab?: string }) => ObjectOpenResult;
  readonly openDelivery?: (input: {
    readonly deliveryId: string;
    readonly projectId: string;
    readonly krId: string;
  }) => ObjectOpenResult;
  readonly openArtifact?: (input: { readonly artifactId: string; readonly versionId?: string }) => ObjectOpenResult;
  readonly openProposal?: (input: { readonly proposalId: string; readonly tab?: string }) => ObjectOpenResult;
  /** Snapshot the current on-screen object before an openObject jump (for goBack). */
  readonly captureCurrent?: () => ObjectRef | null | undefined | Promise<ObjectRef | null | undefined>;
}

export interface ObjectNavigator {
  openObject(ref: ObjectRef): Promise<boolean>;
  goBack(): Promise<boolean>;
  getHistory(): readonly ObjectRef[];
  canGoBack(): boolean;
  clearHistory(): void;
}

const OBJECT_KINDS: ReadonlySet<string> = new Set([
  "project",
  "libraryItem",
  "knowledgeDoc",
  "memory",
  "session",
  "outcome",
  "bot",
  "delivery",
  "artifact",
  "proposal",
]);

function isObjectRef(value: unknown): value is ObjectRef {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.kind === "string" && OBJECT_KINDS.has(candidate.kind) && typeof candidate.id === "string" && candidate.id.trim().length > 0;
}

function sameObject(a: ObjectRef, b: ObjectRef): boolean {
  const aRecord = a as unknown as Record<string, unknown>;
  const bRecord = b as unknown as Record<string, unknown>;
  return a.kind === b.kind && a.id === b.id && (aRecord.projectId ?? "") === (bRecord.projectId ?? "");
}

function toNavTarget(ref: ObjectRef): SfNavTarget | null {
  switch (ref.kind) {
    case "project":
      return {
        type: "project",
        key: ref.id,
        ...(ref.view ? { view: ref.view } : {}),
        ...(ref.krId ? { krId: ref.krId } : {}),
      };
    case "knowledgeDoc":
      return {
        type: "vault-doc",
        docId: ref.id,
        ...(ref.version !== undefined ? { version: ref.version } : {}),
        ...(ref.line !== undefined ? { line: ref.line } : {}),
      };
    case "memory":
      return { type: "memory", entryId: ref.id };
    case "session":
      return { type: "session", sessionId: ref.id, ...(ref.seq !== undefined ? { seq: ref.seq } : {}) };
    case "bot":
      return { type: "bot", botId: ref.id, ...(ref.tab ? { tab: ref.tab } : {}) };
    case "delivery":
      return { type: "delivery", projectKey: ref.projectId, krId: ref.krId, deliveryId: ref.id };
    case "artifact":
      return {
        type: "artifact",
        artifactId: ref.id,
        ...(ref.versionId ? { versionId: ref.versionId } : {}),
        ...(ref.annotationId ? { annotationId: ref.annotationId } : {}),
      };
    case "proposal":
      return { type: "proposal", proposalId: ref.id, ...(ref.tab ? { tab: ref.tab } : {}) };
    default:
      return null;
  }
}

export function createObjectNavigator(deps: ObjectNavigatorDeps = {}): ObjectNavigator {
  const history: ObjectRef[] = [];

  async function attempt(call: () => ObjectOpenResult): Promise<boolean> {
    try {
      const outcome = await call();
      return outcome !== false;
    } catch {
      return false;
    }
  }

  async function fallbackNavigate(ref: ObjectRef): Promise<boolean> {
    const navigator = deps.navigator;
    if (!navigator || typeof navigator.navigate !== "function") return false;
    const target = toNavTarget(ref);
    if (!target) return false;
    try {
      navigator.navigate(target);
      // fallbackSuperfishNavigator enqueues synchronously and broadcasts on sfNavEventTarget synchronously:
      // a live shell handles & acks the item by reference before navigate() returns. If `target` is still
      // in the persistent queue, nothing consumed it — remove it so it cannot rot/replay and report false.
      if (target.type !== "session" && peekDeepLinkQueue().includes(target)) {
        ackPendingDeepLink(target);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async function dispatch(ref: ObjectRef): Promise<boolean> {
    switch (ref.kind) {
      case "project":
        return deps.openProject ? attempt(() => deps.openProject!(ref)) : fallbackNavigate(ref);
      case "libraryItem":
        if (!deps.openLibraryItem) return false;
        if (typeof ref.projectId !== "string" || ref.projectId.length === 0) return false;
        return attempt(() => deps.openLibraryItem!({ projectId: ref.projectId, itemId: ref.id }));
      case "knowledgeDoc":
        if (deps.openKnowledgeDoc) {
          return attempt(() =>
            deps.openKnowledgeDoc!({
              readerRef: ref.readerRef ?? ref.id,
              docId: ref.id,
              ...(ref.version !== undefined ? { version: ref.version } : {}),
              ...(ref.line !== undefined ? { line: ref.line } : {}),
            }),
          );
        }
        return fallbackNavigate(ref);
      case "memory":
        if (deps.openMemory) {
          return attempt(() =>
            deps.openMemory!({ entryId: ref.id, ...(ref.readerRef ? { readerRef: ref.readerRef } : {}) }),
          );
        }
        return fallbackNavigate(ref);
      case "session":
        if (deps.openSession) {
          return attempt(() => (ref.seq !== undefined ? deps.openSession!(ref.id, { seq: ref.seq }) : deps.openSession!(ref.id)));
        }
        return fallbackNavigate(ref);
      case "outcome":
        if (!deps.openOutcome) return false;
        return attempt(() =>
          deps.openOutcome!({ outcomeId: ref.id, ...(ref.projectId ? { projectId: ref.projectId } : {}) }),
        );
      case "bot":
        if (deps.openBot) return attempt(() => deps.openBot!({ botId: ref.id, ...(ref.tab ? { tab: ref.tab } : {}) }));
        return fallbackNavigate(ref);
      case "delivery":
        if (deps.openDelivery) {
          return attempt(() =>
            deps.openDelivery!({ deliveryId: ref.id, projectId: ref.projectId, krId: ref.krId }),
          );
        }
        return fallbackNavigate(ref);
      case "artifact":
        if (deps.openArtifact) {
          return attempt(() =>
            deps.openArtifact!({ artifactId: ref.id, ...(ref.versionId ? { versionId: ref.versionId } : {}) }),
          );
        }
        return fallbackNavigate(ref);
      case "proposal":
        if (deps.openProposal) {
          return attempt(() => deps.openProposal!({ proposalId: ref.id, ...(ref.tab ? { tab: ref.tab } : {}) }));
        }
        return fallbackNavigate(ref);
      default:
        return false;
    }
  }

  return {
    async openObject(ref: ObjectRef): Promise<boolean> {
      if (!isObjectRef(ref)) return false;

      let previous: ObjectRef | null | undefined;
      if (deps.captureCurrent) {
        try {
          previous = await deps.captureCurrent();
        } catch {
          previous = undefined;
        }
      }

      const pushed = previous && isObjectRef(previous) && !sameObject(previous, ref) ? previous : null;
      if (pushed) history.push(pushed);

      const ok = await dispatch(ref);
      if (!ok && pushed) {
        const last = history[history.length - 1];
        if (last === pushed) history.pop();
      }
      return ok;
    },

    async goBack(): Promise<boolean> {
      const previous = history.pop();
      if (!previous) return false;
      return dispatch(previous);
    },

    getHistory(): readonly ObjectRef[] {
      return [...history];
    },

    canGoBack(): boolean {
      return history.length > 0;
    },

    clearHistory(): void {
      history.length = 0;
    },
  };
}
