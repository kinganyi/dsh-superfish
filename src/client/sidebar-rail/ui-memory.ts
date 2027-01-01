/**
 * Rail UI view memory (`superfish.rail.uiMemory.v1`): lightweight view enums/booleans + short tag label only.
 * Never persists note bodies/drafts, material contents, credentials, pairing codes, prompts or tokens.
 */
export const RAIL_UI_MEMORY_KEY = "superfish.rail.uiMemory.v1";
export const RAIL_UI_MEMORY_VERSION = 1 as const;
export const RAIL_UI_MEMORY_DEBOUNCE_MS = 200;
export const RAIL_UI_MEMORY_MAX_ENTRIES = 30;
export const RAIL_UI_MEMORY_MAX_BYTES = 64 * 1024;

const PAGE_BOOT_KEY = "superfish.rail.uiMemory.page";
const MODULE_BOOT_ID: string = (() => {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  } catch { /* fall back */ }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
})();

const MAX_TAG_LENGTH = 80;
const MAX_MAP_KEY_LENGTH = 160;

export type RailUiTab = "materials" | "notes" | "outcomes";
export type RailUiNotesScope = "session" | "project";
export type RailUiOutcomeFilter = "review" | "active" | "done";
export type RailUiMaterialsStatus = "all" | "pending" | "active" | "archived" | "ignored";
export type RailUiMaterialsKind =
  | "all" | "credential" | "machine" | "workspace" | "dependency"
  | "document" | "artifact" | "service" | "note";

export interface RailUiLastView {
  tab?: RailUiTab;
  notesScope?: RailUiNotesScope;
  notesShowDeleted?: boolean;
  outcomesFilter?: RailUiOutcomeFilter;
  materialsStatus?: RailUiMaterialsStatus;
  materialsKind?: string;
}

export interface SessionRailUiMemory {
  updatedAt: number;
  tab?: RailUiTab;
  notes?: {
    scope?: RailUiNotesScope;
    showDeleted?: boolean;
    tag?: string;
    grouped?: boolean;
  };
  outcomes?: {
    filter?: RailUiOutcomeFilter;
  };
}

export interface ProjectRailUiMemory {
  updatedAt: number;
  materials?: {
    status?: RailUiMaterialsStatus;
    kind?: string;
  };
}

export interface RailUiMemoryV1 {
  version: typeof RAIL_UI_MEMORY_VERSION;
  lastView: RailUiLastView;
  sessions: Record<string, SessionRailUiMemory>;
  projects: Record<string, ProjectRailUiMemory>;
}

export type RailUiSessionPatch = Omit<Partial<SessionRailUiMemory>, "notes" | "outcomes"> & {
  notes?: SessionRailUiMemory["notes"];
  outcomes?: SessionRailUiMemory["outcomes"];
};

const TABS = new Set<string>(["materials", "notes", "outcomes"]);
const SCOPES = new Set<string>(["session", "project"]);
const OUTCOME_FILTERS = new Set<string>(["review", "active", "done"]);
const MATERIALS_STATUSES = new Set<string>(["all", "pending", "active", "archived", "ignored"]);
const MATERIALS_KINDS = new Set<string>([
  "all", "credential", "machine", "workspace", "dependency",
  "document", "artifact", "service", "note",
]);
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeKey(key: string): boolean {
  return key.length > 0 && key.length <= MAX_MAP_KEY_LENGTH && !UNSAFE_KEYS.has(key);
}

function pickEnum<T extends string>(value: unknown, allowed: ReadonlySet<string>): T | undefined {
  return typeof value === "string" && allowed.has(value) ? (value as T) : undefined;
}

function pickBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function pickTag(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim().slice(0, MAX_TAG_LENGTH);
}

function sanitizeLastView(value: unknown): RailUiLastView {
  if (!isRecord(value)) return {};
  const out: RailUiLastView = {};
  const tab = pickEnum<RailUiTab>(value.tab, TABS);
  if (tab) out.tab = tab;
  const notesScope = pickEnum<RailUiNotesScope>(value.notesScope, SCOPES);
  if (notesScope) out.notesScope = notesScope;
  const notesShowDeleted = pickBool(value.notesShowDeleted);
  if (notesShowDeleted !== undefined) out.notesShowDeleted = notesShowDeleted;
  const outcomesFilter = pickEnum<RailUiOutcomeFilter>(value.outcomesFilter, OUTCOME_FILTERS);
  if (outcomesFilter) out.outcomesFilter = outcomesFilter;
  const materialsStatus = pickEnum<RailUiMaterialsStatus>(value.materialsStatus, MATERIALS_STATUSES);
  if (materialsStatus) out.materialsStatus = materialsStatus;
  const materialsKind = pickEnum<RailUiMaterialsKind>(value.materialsKind, MATERIALS_KINDS);
  if (materialsKind) out.materialsKind = materialsKind;
  return out;
}

function sanitizeSessionNotes(value: unknown): SessionRailUiMemory["notes"] | undefined {
  if (!isRecord(value)) return undefined;
  const out: NonNullable<SessionRailUiMemory["notes"]> = {};
  const scope = pickEnum<RailUiNotesScope>(value.scope, SCOPES);
  if (scope) out.scope = scope;
  const showDeleted = pickBool(value.showDeleted);
  if (showDeleted !== undefined) out.showDeleted = showDeleted;
  const tag = pickTag(value.tag);
  if (tag !== undefined) out.tag = tag;
  const grouped = pickBool(value.grouped);
  if (grouped !== undefined) out.grouped = grouped;
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeSessionOutcomes(value: unknown): SessionRailUiMemory["outcomes"] | undefined {
  if (!isRecord(value)) return undefined;
  const filter = pickEnum<RailUiOutcomeFilter>(value.filter, OUTCOME_FILTERS);
  return filter ? { filter } : undefined;
}

function sanitizeSessionEntry(value: unknown, now: number): SessionRailUiMemory | undefined {
  if (!isRecord(value)) return undefined;
  const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) && value.updatedAt > 0
    ? value.updatedAt
    : now;
  const out: SessionRailUiMemory = { updatedAt };
  const tab = pickEnum<RailUiTab>(value.tab, TABS);
  if (tab) out.tab = tab;
  const notes = sanitizeSessionNotes(value.notes);
  if (notes) out.notes = notes;
  const outcomes = sanitizeSessionOutcomes(value.outcomes);
  if (outcomes) out.outcomes = outcomes;
  return out;
}

function sanitizeProjectMaterials(value: unknown): ProjectRailUiMemory["materials"] | undefined {
  if (!isRecord(value)) return undefined;
  const out: NonNullable<ProjectRailUiMemory["materials"]> = {};
  const status = pickEnum<RailUiMaterialsStatus>(value.status, MATERIALS_STATUSES);
  if (status) out.status = status;
  const kind = pickEnum<RailUiMaterialsKind>(value.kind, MATERIALS_KINDS);
  if (kind) out.kind = kind;
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeProjectEntry(value: unknown, now: number): ProjectRailUiMemory | undefined {
  if (!isRecord(value)) return undefined;
  const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) && value.updatedAt > 0
    ? value.updatedAt
    : now;
  const out: ProjectRailUiMemory = { updatedAt };
  const materials = sanitizeProjectMaterials(value.materials);
  if (materials) out.materials = materials;
  return out;
}

function evictOldest<T extends { updatedAt: number }>(map: Record<string, T>, max: number): void {
  const keys = Object.keys(map);
  if (keys.length <= max) return;
  keys.sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0));
  for (const key of keys.slice(0, keys.length - max)) delete map[key];
}

function emptyMemory(): RailUiMemoryV1 {
  return { version: RAIL_UI_MEMORY_VERSION, lastView: {}, sessions: {}, projects: {} };
}

function cloneMemory(memory: RailUiMemoryV1): RailUiMemoryV1 {
  const sessions: Record<string, SessionRailUiMemory> = {};
  for (const key of Object.keys(memory.sessions)) {
    const entry = memory.sessions[key];
    if (!entry) continue;
    sessions[key] = {
      ...entry,
      ...(entry.notes ? { notes: { ...entry.notes } } : {}),
      ...(entry.outcomes ? { outcomes: { ...entry.outcomes } } : {}),
    };
  }
  const projects: Record<string, ProjectRailUiMemory> = {};
  for (const key of Object.keys(memory.projects)) {
    const entry = memory.projects[key];
    if (!entry) continue;
    projects[key] = { ...entry, ...(entry.materials ? { materials: { ...entry.materials } } : {}) };
  }
  return { version: RAIL_UI_MEMORY_VERSION, lastView: { ...memory.lastView }, sessions, projects };
}

function sanitizeMemory(value: unknown): RailUiMemoryV1 {
  const out = emptyMemory();
  if (!isRecord(value) || value.version !== RAIL_UI_MEMORY_VERSION) return out;
  const now = Date.now();
  out.lastView = sanitizeLastView(value.lastView);
  if (isRecord(value.sessions)) {
    for (const key of Object.keys(value.sessions)) {
      if (!isSafeKey(key)) continue;
      const entry = sanitizeSessionEntry(value.sessions[key], now);
      if (entry) out.sessions[key] = entry;
    }
    evictOldest(out.sessions, RAIL_UI_MEMORY_MAX_ENTRIES);
  }
  if (isRecord(value.projects)) {
    for (const key of Object.keys(value.projects)) {
      if (!isSafeKey(key)) continue;
      const entry = sanitizeProjectEntry(value.projects[key], now);
      if (entry) out.projects[key] = entry;
    }
    evictOldest(out.projects, RAIL_UI_MEMORY_MAX_ENTRIES);
  }
  return out;
}

function byteLength(text: string): number {
  try {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text).length;
  } catch { /* fall through */ }
  return text.length * 2;
}

function serializeWithinCap(memory: RailUiMemoryV1): string {
  let serialized = JSON.stringify(memory);
  while (byteLength(serialized) > RAIL_UI_MEMORY_MAX_BYTES) {
    const candidates: Array<{ kind: "s" | "p"; key: string; updatedAt: number }> = [
      ...Object.keys(memory.sessions).map(key => ({ kind: "s" as const, key, updatedAt: memory.sessions[key]?.updatedAt ?? 0 })),
      ...Object.keys(memory.projects).map(key => ({ kind: "p" as const, key, updatedAt: memory.projects[key]?.updatedAt ?? 0 })),
    ].sort((a, b) => a.updatedAt - b.updatedAt);
    if (candidates.length === 0) break;
    const dropCount = Math.max(1, Math.ceil(candidates.length / 2));
    for (const item of candidates.slice(0, dropCount)) {
      if (item.kind === "s") delete memory.sessions[item.key];
      else delete memory.projects[item.key];
    }
    serialized = JSON.stringify(memory);
  }
  return serialized;
}

function getStorage(): Storage | null {
  try {
    if (typeof window !== "undefined") {
      const storage = (window as { localStorage?: Storage | null }).localStorage;
      if (storage && typeof storage.getItem === "function" && typeof storage.setItem === "function") return storage;
    }
  } catch { /* fall through to globalThis */ }
  try {
    const storage = (globalThis as { localStorage?: Storage | null }).localStorage;
    if (storage && typeof storage.getItem === "function" && typeof storage.setItem === "function") return storage;
  } catch { /* storage unavailable */ }
  return null;
}

let memoryMirror: RailUiMemoryV1 = emptyMemory();
let dirty = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let lastTimestamp = 0;

function nextTimestamp(): number {
  const now = Date.now();
  lastTimestamp = Math.max(now, lastTimestamp + 1);
  return lastTimestamp;
}

function cancelTimer(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

function writeNow(): void {
  cancelTimer();
  dirty = false;
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(RAIL_UI_MEMORY_KEY, serializeWithinCap(memoryMirror));
    storage.setItem(PAGE_BOOT_KEY, MODULE_BOOT_ID);
  } catch { /* quota or permission errors never break the rail */ }
}

function scheduleWrite(immediate: boolean): void {
  if (immediate) { writeNow(); return; }
  dirty = true;
  cancelTimer();
  timer = setTimeout(() => {
    timer = null;
    writeNow();
  }, RAIL_UI_MEMORY_DEBOUNCE_MS);
}

function mutateMemory(mutator: (draft: RailUiMemoryV1) => void, immediate: boolean): void {
  // Pull latest external localStorage state when clean so multi-tab writes are not clobbered.
  if (!dirty) {
    const storage = getStorage();
    if (storage) {
      try {
        const raw = storage.getItem(RAIL_UI_MEMORY_KEY);
        memoryMirror = raw === null ? emptyMemory() : sanitizeMemory(JSON.parse(raw));
      } catch {
        memoryMirror = emptyMemory();
      }
    }
  }
  mutator(memoryMirror);
  evictOldest(memoryMirror.sessions, RAIL_UI_MEMORY_MAX_ENTRIES);
  evictOldest(memoryMirror.projects, RAIL_UI_MEMORY_MAX_ENTRIES);
  memoryMirror = sanitizeMemory(memoryMirror);
  scheduleWrite(immediate);
}

export function readRailUiMemory(): RailUiMemoryV1 {
  const storage = getStorage();
  if (!storage) return cloneMemory(memoryMirror);
  if (dirty) return cloneMemory(memoryMirror);
  try {
    const raw = storage.getItem(RAIL_UI_MEMORY_KEY);
    const parsed = raw === null ? emptyMemory() : sanitizeMemory(JSON.parse(raw));
    memoryMirror = cloneMemory(parsed);
    return cloneMemory(parsed);
  } catch {
    memoryMirror = emptyMemory();
    return emptyMemory();
  }
}

export function readRailUiLastView(): RailUiLastView {
  return { ...readRailUiMemory().lastView };
}

export function readRailUiSession(uid: string | null | undefined): SessionRailUiMemory | undefined {
  const key = typeof uid === "string" ? uid.trim() : "";
  if (!key || !isSafeKey(key)) return undefined;
  const sessions = readRailUiMemory().sessions;
  if (!Object.prototype.hasOwnProperty.call(sessions, key)) return undefined;
  const entry = sessions[key];
  if (!entry) return undefined;
  return {
    ...entry,
    ...(entry.notes ? { notes: { ...entry.notes } } : {}),
    ...(entry.outcomes ? { outcomes: { ...entry.outcomes } } : {}),
  };
}

export function readRailUiProject(projectId: string | null | undefined): ProjectRailUiMemory | undefined {
  const key = typeof projectId === "string" ? projectId.trim() : "";
  if (!key || !isSafeKey(key)) return undefined;
  const projects = readRailUiMemory().projects;
  if (!Object.prototype.hasOwnProperty.call(projects, key)) return undefined;
  const entry = projects[key];
  if (!entry) return undefined;
  return { ...entry, ...(entry.materials ? { materials: { ...entry.materials } } : {}) };
}

export function patchRailUiLastView(patch: Partial<RailUiLastView>, options?: { immediate?: boolean }): void {
  if (!isRecord(patch)) return;
  const clean = sanitizeLastView(patch);
  const keys = Object.keys(clean) as Array<keyof RailUiLastView>;
  if (keys.length === 0) return;
  const hasNonCritical = keys.every(key => key === "materialsKind");
  mutateMemory(draft => {
    draft.lastView = { ...draft.lastView, ...clean };
  }, options?.immediate ?? !hasNonCritical);
}

export function patchRailUiSession(
  uid: string | null | undefined,
  patch: RailUiSessionPatch,
  options?: { immediate?: boolean },
): void {
  if (!isRecord(patch)) return;
  const key = typeof uid === "string" ? uid.trim() : "";
  const clean: SessionRailUiMemory = { updatedAt: nextTimestamp() };
  const tab = pickEnum<RailUiTab>(patch.tab, TABS);
  if (tab) clean.tab = tab;
  const notes = sanitizeSessionNotes(patch.notes);
  if (notes) clean.notes = notes;
  const outcomes = sanitizeSessionOutcomes(patch.outcomes);
  if (outcomes) clean.outcomes = outcomes;
  const hasSessionChange = clean.tab !== undefined || clean.notes !== undefined || clean.outcomes !== undefined;

  const lastPatch: Partial<RailUiLastView> = {};
  if (clean.tab !== undefined) lastPatch.tab = clean.tab;
  if (clean.notes?.scope !== undefined) lastPatch.notesScope = clean.notes.scope;
  if (clean.notes?.showDeleted !== undefined) lastPatch.notesShowDeleted = clean.notes.showDeleted;
  if (clean.outcomes?.filter !== undefined) lastPatch.outcomesFilter = clean.outcomes.filter;
  if (!hasSessionChange && Object.keys(lastPatch).length === 0) return;

  const immediate = options?.immediate ??
    (clean.tab !== undefined || clean.notes?.scope !== undefined ||
      clean.notes?.showDeleted !== undefined || clean.outcomes?.filter !== undefined);

  mutateMemory(draft => {
    if (key && isSafeKey(key) && hasSessionChange) {
      const prev = Object.prototype.hasOwnProperty.call(draft.sessions, key) ? draft.sessions[key] : undefined;
      const merged: SessionRailUiMemory = {
        ...(prev ?? { updatedAt: clean.updatedAt }),
        ...clean,
        updatedAt: clean.updatedAt,
      };
      if (prev?.notes || clean.notes) {
        merged.notes = { ...(prev?.notes ?? {}), ...(clean.notes ?? {}) };
        if (!Object.keys(merged.notes).length) delete merged.notes;
      }
      if (prev?.outcomes || clean.outcomes) {
        merged.outcomes = { ...(prev?.outcomes ?? {}), ...(clean.outcomes ?? {}) };
        if (!Object.keys(merged.outcomes).length) delete merged.outcomes;
      }
      draft.sessions[key] = merged;
    }
    if (Object.keys(lastPatch).length > 0) draft.lastView = { ...draft.lastView, ...lastPatch };
  }, immediate);
}

export function patchRailUiProject(
  projectId: string | null | undefined,
  patch: { materials?: { status?: RailUiMaterialsStatus; kind?: string } },
  options?: { immediate?: boolean },
): void {
  if (!isRecord(patch)) return;
  const key = typeof projectId === "string" ? projectId.trim() : "";
  const materials = sanitizeProjectMaterials(patch.materials);
  if (!materials) return;

  const lastPatch: Partial<RailUiLastView> = {};
  if (materials.status !== undefined) lastPatch.materialsStatus = materials.status;
  if (materials.kind !== undefined) lastPatch.materialsKind = materials.kind;

  mutateMemory(draft => {
    if (key && isSafeKey(key)) {
      const prev = Object.prototype.hasOwnProperty.call(draft.projects, key) ? draft.projects[key] : undefined;
      draft.projects[key] = {
        updatedAt: nextTimestamp(),
        materials: { ...(prev?.materials ?? {}), ...materials },
      };
    }
    draft.lastView = { ...draft.lastView, ...lastPatch };
  }, options?.immediate ?? true);
}

export function flushRailUiMemory(): void {
  if (!dirty && timer === null) return;
  writeNow();
}

export function clearRailUiMemory(): void {
  cancelTimer();
  dirty = false;
  memoryMirror = emptyMemory();
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(RAIL_UI_MEMORY_KEY);
    storage.removeItem(PAGE_BOOT_KEY);
  } catch { /* ignore storage errors */ }
}

/** True when stored rail UI memory was written by this still-loaded page module (not a fresh page reload). */
export function isRailUiStorageFromCurrentPage(): boolean {
  const storage = getStorage();
  if (!storage) return false;
  try { return storage.getItem(PAGE_BOOT_KEY) === MODULE_BOOT_ID; } catch { return false; }
}
