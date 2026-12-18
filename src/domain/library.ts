/** Library documents and credentials share metadata and links. Plaintext is write-only here. */
export const libraryKinds = ["credential", "machine", "workspace", "dependency", "document", "artifact", "service", "note"] as const;
export type LibraryKind = typeof libraryKinds[number];
export type LibraryRef = { kind: "vault" | "memory" | "project" | "workspace" | "artifact"; id: string };
export interface LibraryInput {
  kind: LibraryKind;
  title: string;
  location?: string;
  account?: string;
  secret?: string;
  note?: string;
  environment?: string;
  ref?: LibraryRef;
}

/** Stable grants cannot follow a BOT to a different session or a role to a replacement. */
export type LibraryReader = { sessionUid: string; botId: string; membershipId: string; author?: boolean };
export type LibraryLink = {
  projectId: string;
  name: string;
  shared: boolean;
  readers: LibraryReader[];
};
export interface LibraryItem extends Omit<Required<LibraryInput>, "ref" | "secret"> {
  id: string;
  version: number;
  state: "active" | "pending" | "ignored" | "archived";
  source: "owner" | "session" | "agent";
  sessionId: string | null;
  botId: string | null;
  updatedAt: string;
  links: LibraryLink[];
  ref?: LibraryRef;
  sourceRevision?: string;
  // Computed at view time, never trusted as input.
  refState?: "current" | "changed" | "missing";
  currentLocation?: string;
  currentRevision?: string;
  sourceHidden?: boolean;
  conflict?: { id: string; title: string; version: number; projects: number };
}
export interface LibrarySnapshot {
  items: LibraryItem[];
  projects: { projectId: string; name: string }[];
  members: (LibraryReader & { name: string; projectId: string })[];
  supported: boolean;
  sources: (LibraryRef & { title: string; location: string; visible: boolean })[];
}
export interface LibraryMutation {
  action: "save" | "accept" | "ignore" | "archive" | "restore" | "link" | "unlink" | "share" | "grant" | "rotate" | "delete";
  projectId?: string;
  id?: string;
  version?: number;
  input?: LibraryInput;
  shared?: boolean;
  readers?: LibraryReader[];
  targetId?: string;
  targetVersion?: number;
}
