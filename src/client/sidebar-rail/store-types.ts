/** Public store interface (kept in its own file to keep store.ts within the file-size cap). */
import type {
  RailNoteColor, RailNoteDto, RailNotePatch, RailNoteScope, RailOutcomeFilter, RailQuestionAnswer,
} from "../../shared/sidebar-rail-contract.ts";
import type { RailBasketItem, SidebarRailState } from "./state.ts";

export interface SidebarRailStoreOptions {
  now?: () => number;
  uuid?: () => string;
  /** Optional async host-session-id to rail sessionUid mapper (used when getContext 404s). */
  resolveSessionUid?: (candidate: string) => Promise<string | null>;
}

export interface SidebarRailStore {
  getState(): SidebarRailState;
  subscribe(listener: () => void): () => void;
  setViewTab(tab: SidebarRailState["viewTab"]): void;
  setSessionUid(sessionUid: string | null, options?: { autoCandidate?: boolean }): Promise<void>;
  refreshAll(autoCandidate?: boolean): Promise<void>;
  loadContext(autoCandidate?: boolean): Promise<void>;
  loadContextReceipt(): Promise<void>;
  loadFunctions(): Promise<void>;
  mountFunction(functionId: string): Promise<void>;
  unmountFunction(functionId: string): Promise<void>;
  loadInbox(scope?: RailNoteScope): Promise<void>;
  setInboxScope(scope: RailNoteScope): Promise<void>;
  answerQuestion(ticketId: string, answers: readonly RailQuestionAnswer[]): Promise<void>;
  decideApproval(approvalId: string, decision: "approved" | "rejected", scope?: "once" | "session"): Promise<void>;
  searchMaterials(query?: string, kind?: SidebarRailState["materials"]["kind"]): Promise<void>;
  loadMaterialDetail(materialId: string): Promise<void>;
  authorizeMaterial(materialId: string): Promise<void>;
  loadOutcomes(): Promise<void>;
  setOutcomeFilter(filter: RailOutcomeFilter): Promise<void>;
  loadSnapshot(deliveryId: string): Promise<void>;
  captureSnapshot(deliveryId: string): Promise<void>;
  reviewAnnotation(annotationId: string, verdict: "confirmed" | "rejected" | "iterate" | "adopted", deliveryId: string): Promise<void>;
  loadNotes(): Promise<void>;
  reloadNotes(noteId?: string): Promise<void>;
  setNotesScope(scope: RailNoteScope): Promise<void>;
  setNotesShowDeleted(show: boolean): Promise<void>;
  createNote(input: { tags?:readonly string[]; crossProject?:boolean; title?: string; body: string; color?: RailNoteColor | null }): Promise<RailNoteDto | null>;
  editNoteLocal(noteId: string, patch: RailNotePatch): void;
  saveNote(noteId: string): Promise<void>;
  deleteNote(noteId: string): Promise<void>;
  restoreNote(noteId: string, baseRevision?: number): Promise<void>;
  sendNote(noteId: string, targetSessionUid?: string): Promise<void>;
  addToBasket(item: Omit<RailBasketItem, "key"> & { key?: string }): void;
  removeFromBasket(key: string): void;
  updateBasketItemNote(key: string, note: string): void;
  clearBasket(): void;
  setBasketOpen(open: boolean): void;
  deliverBasket(input: { target: "current" | "seat"; targetSessionUid?: string; instruction?: string }): Promise<void>;
  loadSeatOptions(): Promise<void>;
}
