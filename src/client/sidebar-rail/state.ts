/** Immutable state shape for the sidebar rail store. Plain data only (no React). */
import type {
  RailContextDto, RailContextReceipt, RailFunctionOption, RailInboxResult, RailMaterialDetail,
  RailMaterialItem, RailMaterialKindFilter, RailNoteDto, RailNotePatch, RailNoteScope,
  RailNoteSendReceipt, RailOutcomeFilter, RailOutcomeItem, RailReferenceBasketResult,
} from "../../shared/sidebar-rail-contract.ts";
import type { RailArtifactSnapshotView, RailSeatOption } from "./client.ts";

export type RailViewTab = "inbox" | "materials" | "outcomes" | "notes";

export interface RailBasketItem {
  readonly key: string;
  readonly kind: "material" | "note" | "outcome" | "text";
  readonly refId?: string;
  readonly label: string;
  readonly text?: string;
  readonly note?: string;
}

export interface RailMaterialsState {
  readonly items: readonly RailMaterialItem[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly query: string;
  readonly kind: RailMaterialKindFilter;
  readonly selectedDetail: RailMaterialDetail | null;
  readonly detailLoading: boolean;
  readonly detailError: string | null;
  readonly authorizeMessage: string | null;
}

export interface RailSnapshotState {
  readonly loading: boolean;
  readonly error: string | null;
  readonly notReady: boolean;
  readonly data: RailArtifactSnapshotView | null;
}

export interface RailOutcomesState {
  readonly items: readonly RailOutcomeItem[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly filter: RailOutcomeFilter;
  readonly snapshots: Readonly<Record<string, RailSnapshotState>>;
}

export interface RailNotesState {
  readonly items: readonly RailNoteDto[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly scope: RailNoteScope;
  readonly showDeleted: boolean;
  readonly dirtyIds: readonly string[];
  readonly conflictIds: readonly string[];
  readonly drafts: Readonly<Record<string, RailNotePatch>>;
  readonly savedIds: readonly string[];
  readonly savingIds: readonly string[];
  readonly sendReceipts: Readonly<Record<string, RailNoteSendReceipt>>;
}

export interface RailBasketState {
  readonly items: readonly RailBasketItem[];
  readonly open: boolean;
  readonly sending: boolean;
  readonly lastResult: RailReferenceBasketResult | null;
  readonly error: string | null;
  readonly notice: string | null;
  readonly seatOptions: readonly RailSeatOption[];
}

export interface SidebarRailState {
  readonly sessionUid: string | null;
  readonly viewTab: RailViewTab;
  readonly context: RailContextDto | null;
  readonly contextLoading: boolean;
  readonly contextError: string | null;
  readonly contextReceipt: RailContextReceipt | null;
  readonly contextReceiptLoading: boolean;
  readonly contextReceiptError: string | null;
  readonly functions: readonly RailFunctionOption[];
  readonly functionsLoading: boolean;
  readonly functionsError: string | null;
  readonly inbox: RailInboxResult | null;
  readonly inboxLoading: boolean;
  readonly inboxError: string | null;
  readonly inboxScope: RailNoteScope;
  readonly busyActionId: string | null;
  readonly actionMessage: string | null;
  readonly materials: RailMaterialsState;
  readonly outcomes: RailOutcomesState;
  readonly notes: RailNotesState;
  readonly basket: RailBasketState;
}

export function createInitialRailState(): SidebarRailState {
  return {
    sessionUid: null,
    viewTab: "inbox",
    context: null,
    contextLoading: false,
    contextError: null,
    contextReceipt: null,
    contextReceiptLoading: false,
    contextReceiptError: null,
    functions: [],
    functionsLoading: false,
    functionsError: null,
    inbox: null,
    inboxLoading: false,
    inboxError: null,
    inboxScope: "session",
    busyActionId: null,
    actionMessage: null,
    materials: {
      items: [], loading: false, error: null, query: "", kind: "all",
      selectedDetail: null, detailLoading: false, detailError: null, authorizeMessage: null,
    },
    outcomes: { items: [], loading: false, error: null, filter: "review", snapshots: {} },
    notes: {
      items: [], loading: false, error: null, scope: "session", showDeleted: false,
      dirtyIds: [], conflictIds: [], drafts: {}, savedIds: [], savingIds: [], sendReceipts: {},
    },
    basket: { items: [], open: false, sending: false, lastResult: null, error: null, notice: null, seatOptions: [] },
  };
}
