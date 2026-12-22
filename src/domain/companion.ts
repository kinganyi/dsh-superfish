/** Owner-only companion. These types never confer the identity or permissions of any BOT. */
export interface CompanionSource {
  readonly kind: string;
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  /** Signature of the cited content at citation time; revalidated before replaying history. */
  readonly signature?: string;
}

export type CompanionSetting =
  | { readonly kind: "theme"; readonly theme: "dark" | "light" | "auto"; readonly text: string }
  | { readonly kind: "quiet"; readonly quiet: boolean; readonly text: string };

export type CompanionProposal = CompanionSetting | {
  readonly kind: "memory" | "commitment" | "reflection";
  readonly text: string;
  readonly dueAt?: string;
};

export interface CompanionReply {
  readonly text: string;
  readonly model: string | null;
  readonly sources: readonly CompanionSource[];
  readonly localOnly?: boolean;
  readonly proposal?: CompanionProposal;
  readonly notice?: string;
}

export interface CompanionMessage {
  readonly savedRecordId?: string;
  /** A persisted owner dismissal hides the proposal UI; text, sources and details stay intact. */
  readonly proposalDismissed: boolean;
  /**
   * A durable forget tombstone: the owner's own message text/sources/copy stay intact, but the
   * message is excluded from model context, summary input and proposal save/dismiss surfaces.
   */
  readonly forgotten?: boolean;
  readonly id: string;
  readonly threadId: string;
  readonly role: "user" | "assistant";
  readonly createdAt: string;
  readonly text: string;
  readonly model?: string | null;
  readonly sources?: readonly CompanionSource[];
  readonly localOnly?: boolean;
  readonly proposal?: CompanionProposal;
  readonly notice?: string;
}

/** Owner-home projection of one still-pending ordinary proposal. Whitelisted display fields only. */
export interface CompanionPendingProposal {
  readonly messageId: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly kind: "memory" | "commitment" | "reflection";
  readonly text: string;
  readonly dueAt?: string;
  readonly createdAt: string;
}

/** Durable, append-only owner dismissal of one ordinary proposal (no original text stored here). */
export interface CompanionProposalDismissal {
  readonly messageId: string;
  readonly dismissedAt: string;
  readonly note?: string;
}

export interface CompanionPreferences {
  /** Empty follows the selected DSH model. */
  readonly modelRef: string;
  readonly quiet: boolean;
  readonly allowContext: boolean;
}

export interface CompanionProfile extends CompanionPreferences {
  readonly id: string;
  readonly createdAt: string;
}

export interface CompanionThread {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * Structural form of a persisted Companion thread id. The Companion store mints `ct_` + ULID and
 * the attempt runtime mints `ct_` + a deterministic hex digest, so every real thread id starts
 * with `ct_`. This checks only the shape (single-line, bounded, no control characters); it never
 * proves that a thread exists in storage.
 */
export const COMPANION_THREAD_ID_MAX_CHARS = 128;
const COMPANION_THREAD_ID_FORMAT = /^ct_[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function isCompanionThreadId(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= COMPANION_THREAD_ID_MAX_CHARS
    && COMPANION_THREAD_ID_FORMAT.test(value);
}

export interface CompanionTurn {
  readonly thread: CompanionThread;
  readonly user: CompanionMessage;
  readonly assistant: CompanionMessage;
}

const recordKinds = ["memory", "commitment", "reflection", "origin"] as const;

export function isCompanionRecordKind(value: unknown): value is CompanionRecord["kind"] {
  return recordKinds.some((kind) => kind === value);
}

export interface CompanionRecord {
  readonly id: string;
  readonly kind: typeof recordKinds[number];
  readonly text: string;
  readonly dueAt?: string | null;
  /** Ordinary memory only: ISO-8601 UTC instant after which recall/local answers skip it. */
  readonly validUntil: string | null;
  /** Derived on read from validUntil (never stored, never changes done or deletes the row). */
  readonly expired: boolean;
  readonly done: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messageId?: string | null;
  readonly version: number;
}

export interface CompanionRecordInput {
  readonly id?: string;
  readonly kind: CompanionRecord["kind"];
  readonly text: string;
  readonly dueAt?: string | null;
  /**
   * Ordinary memory only. Omit to keep the previous value (or null for a new record), null to
   * clear the expiry, or supply an ISO-8601 instant / YYYY-MM-DD (UTC day end) in the future.
   */
  readonly validUntil?: string | null;
  readonly done?: boolean;
  readonly messageId?: string | null;
  /** Supply on edits to reject stale updates. */
  readonly version?: number;
}

export interface CompanionPage {
  readonly limit?: number;
  readonly offset?: number;
}

export interface CompanionRecordFilter extends CompanionPage {
  readonly q?: string;
  readonly kind?: CompanionRecord["kind"];
  readonly openOnly?: boolean;
  /** Owner lists include expired rows by default; pass false for recall-style filtering. */
  readonly includeExpired?: boolean;
}

export interface CompanionQuestion {
  readonly requestId: string;
  /** Explicit opt-in for earlier local-only turns in this thread. */
  readonly includeLocalHistory?: boolean;
  /**
   * Delivery surface for this turn. Absent means the regular SuperFish page answer.
   * Only the loopback desktop bridge fixes this to "desktop-pet"; it is never read from
   * an external HTTP request body.
   */
  readonly delivery?: CompanionDelivery;
  readonly threadId?: string;
  readonly originId?: string;
  readonly previousId?: string;
  readonly text: string;
}

export type CompanionDelivery = "desktop-pet";

export interface CompanionTurnInput extends CompanionQuestion {
  readonly reply: CompanionReply;
  /**
   * Opt-in preallocated thread id for a brand-new conversation (used by the attempt ledger so
   * the attempt's threadId is the real committed thread id). Ignored when `threadId` is set and
   * never part of the request hash; legacy callers leave it undefined.
   */
  readonly newThreadId?: string;
}

export class CompanionError extends Error {
  readonly code: "INVALID" | "NOT_FOUND" | "CONFLICT";
  constructor(code: CompanionError["code"], message: string) {
    super(message);
    this.name = "CompanionError";
    this.code = code;
  }
}

export interface CompanionArchive {
  readonly format: "superfish-companion/1";
  readonly exportedAt: string;
  readonly profile: CompanionProfile;
  readonly threads: readonly CompanionThread[];
  readonly messages: readonly CompanionMessage[];
  readonly records: readonly CompanionRecord[];
  /** Superseded versions only. Current heads are in records. */
  readonly revisions: readonly CompanionRecord[];
}
