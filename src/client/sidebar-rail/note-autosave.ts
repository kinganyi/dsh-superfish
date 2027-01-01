/**
 * 便签自动保存与新建编辑器状态：
 * - 单条便签保存泵：停输 700ms 保存、离开编辑区立即 flush、输入法组合期间不提交；
 * - 保存中继续输入时等待在途请求结束后自动补写最新草稿；失败/409 保留草稿并停住自动重试，等手动重试或冲突解决；
 * - 新建编辑器元数据（标题/标签/颜色/可见范围/已绑定 noteId/创建中/创建失败）按 store+sessionUid 存在模块级小仓，
 *   跨 NotesPane 切页卸载与切会话重挂保留；正文继续由 view.tsx 的 quick/drafts 保存，不需要改父层接口。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { RailNoteColor, RailNoteDto, RailNotePatch } from "../../shared/sidebar-rail-contract.ts";
import type { SidebarRailStore } from "./store-types.ts";
import { DEFAULT_NOTE_COLOR } from "./noteSwatches.ts";

export const NOTE_AUTOSAVE_DELAY_MS = 700;

/**
 * 失败锁存按 store+会话+便签保存在内存中（不写本地存储）：保存失败后切会话/切页再回来，
 * 同一草稿仍停住自动重试并显示「重试保存」，只有新输入或手动重试才解除。
 */
const failedDrafts = new WeakMap<SidebarRailStore, Map<string, RailNotePatch>>();

function failedDraftKey(sessionUid: string | null, noteId: string): string {
  return `${sessionUid ?? ""}\u0000${noteId}`;
}

function failedDraftMap(store: SidebarRailStore): Map<string, RailNotePatch> {
  let map = failedDrafts.get(store);
  if (!map) { map = new Map(); failedDrafts.set(store, map); }
  return map;
}

/** 与服务端 tagJson 同口径：中英文逗号分隔、trim、去空、去重。 */
export function parseNoteTags(text: string): string[] {
  return Array.from(new Set(text.split(/[,，]/).map(tag => tag.trim()).filter(Boolean)));
}

/** 与服务端 titleFor 同口径：正文首行 trim 后取前 24 个码点，空则「未命名便签」。 */
export function derivedNoteTitle(body: string): string {
  const first = (body.split(/\r?\n/)[0] ?? "").trim();
  const cut = Array.from(first).slice(0, 24).join("");
  return cut || "未命名便签";
}

export function notePatchBodyValid(draft: RailNotePatch | undefined): boolean {
  return !(draft && draft.body !== undefined && draft.body.trim().length === 0);
}

/* ── 新建编辑器状态仓（跨 remount 保留） ─────────────────────────────────── */

export interface NoteComposerMeta {
  readonly title: string;
  readonly tagText: string;
  readonly across: boolean;
  readonly color: RailNoteColor;
  readonly boundNoteId: string | null;
  readonly creating: boolean;
  readonly createFailed: boolean;
}

export const EMPTY_NOTE_COMPOSER: NoteComposerMeta = Object.freeze({
  title: "",
  tagText: "",
  across: false,
  color: DEFAULT_NOTE_COLOR,
  boundNoteId: null,
  creating: false,
  createFailed: false,
});

interface ComposerBox {
  meta: NoteComposerMeta;
  readonly listeners: Set<() => void>;
}

const composerBoxes = new WeakMap<SidebarRailStore, Map<string, ComposerBox>>();

function composerMap(store: SidebarRailStore): Map<string, ComposerBox> {
  let map = composerBoxes.get(store);
  if (!map) { map = new Map(); composerBoxes.set(store, map); }
  return map;
}

function composerBox(store: SidebarRailStore, sessionUid: string): ComposerBox {
  const map = composerMap(store);
  let box = map.get(sessionUid);
  if (!box) { box = { meta: EMPTY_NOTE_COMPOSER, listeners: new Set() }; map.set(sessionUid, box); }
  return box;
}

export function getComposerSnapshot(store: SidebarRailStore, sessionUid: string): NoteComposerMeta {
  return composerBox(store, sessionUid).meta;
}

export function subscribeComposer(store: SidebarRailStore, sessionUid: string, listener: () => void): () => void {
  const box = composerBox(store, sessionUid);
  box.listeners.add(listener);
  return () => { box.listeners.delete(listener); };
}

export function updateComposer(store: SidebarRailStore, sessionUid: string, patch: Partial<NoteComposerMeta>): void {
  const box = composerBox(store, sessionUid);
  const next = { ...box.meta, ...patch };
  if (Object.keys(patch).every(key => box.meta[key as keyof NoteComposerMeta] === next[key as keyof NoteComposerMeta])) return;
  box.meta = next;
  for (const listener of [...box.listeners]) { try { listener(); } catch { /* listener isolation */ } }
}

export function useComposerState(store: SidebarRailStore, sessionUid: string): NoteComposerMeta {
  const subscribe = useCallback((listener: () => void) => subscribeComposer(store, sessionUid, listener), [store, sessionUid]);
  const getSnapshot = useCallback(() => getComposerSnapshot(store, sessionUid), [store, sessionUid]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 等待某条便签在途保存结束（store.saveNote 的并发二次调用按旧契约立即返回，不等待在途）。 */
export function waitForNoteSaveSettled(store: SidebarRailStore, noteId: string, timeoutMs = 10_000): Promise<void> {
  const settled = (): boolean => !store.getState().notes.savingIds.includes(noteId);
  if (settled()) return Promise.resolve();
  return new Promise<void>(resolve => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
      resolve();
    };
    const unsubscribe = store.subscribe(() => { if (settled()) finish(); });
    timer = setTimeout(finish, timeoutMs);
  });
}

/* ── 单条便签自动保存泵 ─────────────────────────────────────────────────── */

export interface NoteAutosaveControllerOptions {
  delayMs?: number;
  now?: () => number;
  /** 当前编辑器是否仍挂载/启用。 */
  isEnabled?: () => boolean;
  /** 保存前规范化草稿；返回 null 表示当前草稿无效（例如正文被清空），不提交且保留草稿。 */
  resolvePatch?: (draft: RailNotePatch, note: RailNoteDto | undefined) => RailNotePatch | null;
  onFailedChange?: (failed: boolean) => void;
}

/**
 * 每个便签编辑器/已绑定新建编辑器一个保存泵。
 * 与 store 的 savingIds 防重配合：同一时刻只允许一个 updateNote；保存期间的新输入由本轮完成后的补写定时器合并为最新草稿。
 */
export class NoteAutosaveController {
  private readonly store: SidebarRailStore;
  private readonly noteId: string;
  private readonly sessionUid: string | null;
  private readonly delayMs: number;
  private readonly now: () => number;
  private readonly opts: NoteAutosaveControllerOptions;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private composing = false;
  private active = true;
  private saving = false;
  private lastEditAt = 0;
  private failedDraft: RailNotePatch | null = null;
  private failed = false;

  constructor(store: SidebarRailStore, noteId: string, options: NoteAutosaveControllerOptions = {}) {
    this.store = store;
    this.noteId = noteId;
    this.sessionUid = store.getState().sessionUid;
    this.delayMs = options.delayMs ?? NOTE_AUTOSAVE_DELAY_MS;
    this.now = options.now ?? (() => Date.now());
    this.opts = options;
    const storedFailed = failedDrafts.get(store)?.get(failedDraftKey(this.sessionUid, noteId));
    if (storedFailed && store.getState().notes.drafts[noteId] === storedFailed) {
      this.failedDraft = storedFailed;
      this.failed = true;
    }
  }

  get isFailed(): boolean { return this.failed; }

  private setFailed(next: boolean): void {
    if (this.failed === next) return;
    this.failed = next;
    this.opts.onFailedChange?.(next);
  }

  private enabled(): boolean { return this.opts.isEnabled ? this.opts.isEnabled() : true; }

  private rememberFailed(draft: RailNotePatch | null): void {
    const key = failedDraftKey(this.sessionUid, this.noteId);
    if (draft === null) failedDrafts.get(this.store)?.delete(key);
    else failedDraftMap(this.store).set(key, draft);
  }

  private cancel(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
  }

  private arm(ms: number): void {
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush(false);
    }, Math.max(0, ms));
  }

  /** 草稿对象变化（每次 editNoteLocal 都会产生新对象）时调用：重置 700ms 停顿计时并解除上次失败锁存。 */
  onDraftChange(_draft?: RailNotePatch): void {
    if (!this.active || !this.enabled()) return;
    this.lastEditAt = this.now();
    this.setFailed(false);
    this.failedDraft = null;
    this.rememberFailed(null);
    if (this.composing) return;
    if (!this.store.getState().notes.dirtyIds.includes(this.noteId)) return;
    this.arm(this.delayMs);
  }

  /** 草稿被显式重载/删除：解除该便签失败锁存。 */
  onDraftCleared(): void {
    this.failedDraft = null;
    this.rememberFailed(null);
    this.setFailed(false);
  }

  beginComposition(): void {
    if (!this.active) return;
    this.composing = true;
    this.cancel();
  }

  endComposition(): void {
    if (!this.active) return;
    this.composing = false;
    this.lastEditAt = this.now();
    if (!this.enabled()) return;
    if (!this.store.getState().notes.drafts[this.noteId]) return;
    this.arm(this.delayMs);
  }

  /** 保存完成或外部保存结束后补排：若还有未失败、未在途、未组合的最新草稿，按剩余停顿时间自动补写。 */
  kick(): void {
    if (!this.active || !this.enabled() || this.composing || this.saving || this.timer !== null) return;
    if (this.store.getState().sessionUid !== this.sessionUid) return;
    const notes = this.store.getState().notes;
    const draft = notes.drafts[this.noteId];
    if (!draft || !notes.dirtyIds.includes(this.noteId)) return;
    if (notes.savingIds.includes(this.noteId) || notes.conflictIds.includes(this.noteId)) return;
    if (this.failedDraft === draft) return;
    const note = notes.items.find(item => item.noteId === this.noteId);
    const resolved = this.opts.resolvePatch ? this.opts.resolvePatch(draft, note) : draft;
    if (resolved === null) return;
    if (this.lastEditAt === 0) this.lastEditAt = this.now();
    this.arm(Math.max(0, this.delayMs - (this.now() - this.lastEditAt)));
  }

  /**
   * 立即提交当前草稿。manual=true 时忽略失败锁存（手动重试）；普通离开/失焦用 manual=false，尊重组合输入与失败锁存。
   * 若在途保存后续又来新输入，本次 flush 的收尾会自动按剩余停顿补写最新草稿，保证串行不丢字。
   */
  async flush(manual = false, force = false): Promise<void> {
    this.cancel();
    if (!this.active) return;
    if (!force && !this.enabled()) return;
    const store = this.store;
    if (store.getState().sessionUid !== this.sessionUid) return;
    const noteId = this.noteId;
    let notes = store.getState().notes;
    let draft = notes.drafts[noteId];
    if (!draft || !notes.dirtyIds.includes(noteId)) { this.failedDraft = null; this.rememberFailed(null); this.setFailed(false); return; }
    if (notes.conflictIds.includes(noteId)) { this.failedDraft = null; this.rememberFailed(null); this.setFailed(false); return; }
    if (notes.savingIds.includes(noteId) || this.saving) return;
    if (this.composing && !manual) return;
    if (!manual && this.failedDraft === draft) return;
    const note = notes.items.find(item => item.noteId === noteId);
    const resolved = this.opts.resolvePatch ? this.opts.resolvePatch(draft, note) : draft;
    if (resolved === null) return;
    if (resolved !== draft) {
      store.editNoteLocal(noteId, resolved);
      notes = store.getState().notes;
      draft = notes.drafts[noteId];
      if (!draft || notes.conflictIds.includes(noteId) || notes.savingIds.includes(noteId)) return;
    }
    if (manual) { this.setFailed(false); this.failedDraft = null; this.rememberFailed(null); }
    const sent = draft;
    this.saving = true;
    try { await store.saveNote(noteId); } finally { this.saving = false; }
    if (!this.active) return;
    if (store.getState().sessionUid !== this.sessionUid) return;
    const after = store.getState().notes;
    if (after.conflictIds.includes(noteId)) { this.setFailed(false); this.failedDraft = null; this.rememberFailed(null); return; }
    const latest = after.drafts[noteId];
    if (after.dirtyIds.includes(noteId) && latest) {
      if (latest !== sent) {
        // 保存期间又输入：自动补写最新草稿（按最后一次输入时间计算剩余停顿）。
        this.setFailed(false);
        this.failedDraft = null;
        this.rememberFailed(null);
        this.arm(Math.max(0, this.delayMs - (this.now() - this.lastEditAt)));
      } else if (after.savingIds.includes(noteId)) {
        // 另一个在途保存还没结束，结束后由 kick()/补写接上，不误判失败。
        return;
      } else {
        // 同一草稿仍脏且不在途：保存失败；保留草稿并停住自动重试，等手动重试或新输入。
        this.failedDraft = latest;
        this.rememberFailed(latest);
        this.setFailed(true);
      }
    } else {
      this.cancel();
      this.failedDraft = null;
      this.rememberFailed(null);
      this.setFailed(false);
    }
  }

  retry(): Promise<void> { return this.flush(true); }

  /**
   * StrictMode 会 setup → cleanup → setup 复用同一个 controller：失活只 flush + 取消计时，
   * 再次 activate 后仍可正常自动保存，绝不能永久 dispose。
   */
  activate(): void {
    this.active = true;
  }

  /** 卸载/收起：同一会话内立即提交未保存草稿；跨会话时 store 已重置，直接放弃写入。 */
  deactivate(): void {
    if (!this.active) { this.cancel(); return; }
    void this.flush(false, true);
    this.active = false;
    this.cancel();
  }
}

export interface UseNoteAutosaveOptions {
  noteId: string;
  store: SidebarRailStore;
  enabled?: boolean;
  resolvePatch?: (draft: RailNotePatch, note: RailNoteDto | undefined) => RailNotePatch | null;
}

export interface UseNoteAutosaveResult {
  readonly failed: boolean;
  flush: (manual?: boolean) => Promise<void>;
  retry: () => Promise<void>;
  beginComposition: () => void;
  endComposition: () => void;
}

export function useNoteAutosave({ noteId, store, enabled = true, resolvePatch }: UseNoteAutosaveOptions): UseNoteAutosaveResult {
  const [failed, setFailed] = useState(false);
  const optsRef = useRef({ enabled, resolvePatch });
  optsRef.current = { enabled, resolvePatch };
  const controller = useMemo(() => new NoteAutosaveController(store, noteId, {
    isEnabled: () => optsRef.current.enabled,
    resolvePatch: (draft, note) => (optsRef.current.resolvePatch ? optsRef.current.resolvePatch(draft, note) : draft),
    onFailedChange: setFailed,
  }), [store, noteId]);
  const lastControllerRef = useRef(controller);
  const lastDraftRef = useRef<RailNotePatch | undefined>(undefined);
  if (lastControllerRef.current !== controller) {
    lastControllerRef.current = controller;
    lastDraftRef.current = undefined;
  }

  useEffect(() => {
    controller.activate();
    return () => { controller.deactivate(); };
  }, [controller]);
  useEffect(() => { setFailed(controller.isFailed); }, [controller]);

  const notes = store.getState().notes;
  const draft = noteId ? notes.drafts[noteId] : undefined;
  const saving = !!noteId && notes.savingIds.includes(noteId);
  const dirty = !!noteId && notes.dirtyIds.includes(noteId);
  const conflict = !!noteId && notes.conflictIds.includes(noteId);

  useEffect(() => {
    if (!enabled || !noteId) return;
    if (!draft) {
      if (lastDraftRef.current !== undefined) {
        lastDraftRef.current = undefined;
        controller.onDraftCleared();
      }
      return;
    }
    if (draft !== lastDraftRef.current) {
      const isInitialDraft = lastDraftRef.current === undefined;
      lastDraftRef.current = draft;
      // 首次挂载拿到的旧草稿（切换会话/StrictMode 恢复）只恢复调度，不解除已保存的失败锁存；
      // 真正的新输入（草稿对象从 A 变成 B）才解除并重新计时。
      if (isInitialDraft) controller.kick(); else controller.onDraftChange(draft);
    }
  }, [controller, enabled, noteId, draft]);

  useEffect(() => {
    if (!enabled || !noteId) return;
    controller.kick();
  }, [controller, enabled, noteId, draft, saving, dirty, conflict]);

  const flush = useCallback((manual = false) => controller.flush(manual), [controller]);
  const retry = useCallback(() => controller.flush(true), [controller]);
  const beginComposition = useCallback(() => controller.beginComposition(), [controller]);
  const endComposition = useCallback(() => controller.endComposition(), [controller]);

  return { failed, flush, retry, beginComposition, endComposition };
}
