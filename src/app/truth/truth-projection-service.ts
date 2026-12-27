/**
 * W24-W2C · Q11 统一真相 Phase 1 — truth projection service。
 *
 * 面向 memory 条目 / vault 文档的统一真相投影：按 canonical_key 幂等建对象、内容变化才追加
 * truth_versions 新版本并同步 truth_fts；支持 markForgotten / markSuperseded、跨源对账
 * reconcile（默认 dryRun=true 只出清单不动库）以及只读 searchTruth / getTruthDetail。
 *
 * 本文件不依赖全局单例：构造时注入已打开并已 ensureTruthSchema 的 memory.sqlite SqlDatabase。
 */
import {
  W24TruthStore,
  ensureTruthSchema,
  truthContentHash,
  type TruthDetail,
  type TruthListItem,
  type TruthLifecycleChange,
  type TruthObjectRecord,
  type TruthProjectionWriteResult,
  type TruthSearchHit,
  type TruthSourceRefInput,
  type W24TruthLifecycleState,
} from "../../storage/w24-truth-store.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";

export { ensureTruthSchema };
export type { TruthDetail, TruthListItem, TruthSearchHit, TruthLifecycleChange };

export class TruthProjectionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TruthProjectionError";
    this.code = code;
  }
}

export interface TruthMemoryEntryLike {
  readonly entry_id?: string;
  readonly entryId?: string;
  readonly id?: string;
  readonly title?: string;
  readonly body?: string;
  readonly body_text?: string;
  readonly bodyText?: string;
  readonly canonical_key?: string;
  readonly canonicalKey?: string;
  readonly scope_kind?: string;
  readonly scope_id?: string;
  readonly locator?: string;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly [key: string]: unknown;
}

export interface TruthVaultDocLike {
  readonly doc_id?: string;
  readonly docId?: string;
  readonly id?: string;
  readonly title?: string;
  readonly body?: string;
  readonly body_text?: string;
  readonly bodyText?: string;
  readonly content?: string;
  readonly rel_path?: string;
  readonly relPath?: string;
  readonly path?: string;
  readonly canonical_key?: string;
  readonly canonicalKey?: string;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly [key: string]: unknown;
}

/** canonical_key 规范：memory:<entry_id> / vault:<doc_id>。 */
export function truthCanonicalKey(objectKind: "memory" | "vault_doc", sourceId: string): string {
  return objectKind === "memory" ? `memory:${sourceId}` : `vault:${sourceId}`;
}

function pickString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

interface NormalizedEntry {
  readonly canonicalKey: string;
  readonly objectKind: "memory" | "vault_doc";
  readonly sourceId: string;
  readonly title: string;
  readonly bodyText: string;
  readonly sourceRefs: readonly TruthSourceRefInput[];
}

function normalizeMemory(entry: unknown): NormalizedEntry {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new TruthProjectionError("INVALID_TRUTH_INPUT", "memory 条目必须是对象。");
  }
  const record = entry as Record<string, unknown>;
  const sourceId = pickString(record, ["entry_id", "entryId", "id"]);
  if (!sourceId) throw new TruthProjectionError("INVALID_TRUTH_INPUT", "memory 条目缺少 entry_id。");
  const title = typeof record.title === "string" ? record.title : "";
  const bodyText = pickString(record, ["body", "body_text", "bodyText", "content"]) ?? "";
  const locator = pickString(record, ["scope_kind"]) && pickString(record, ["scope_id"])
    ? `${pickString(record, ["scope_kind"])}:${pickString(record, ["scope_id"])}`
    : (pickString(record, ["locator"]) ?? "");
  return {
    canonicalKey: pickString(record, ["canonical_key", "canonicalKey"]) ?? truthCanonicalKey("memory", sourceId),
    objectKind: "memory",
    sourceId,
    title,
    bodyText,
    sourceRefs: [{ sourceKind: "memory", sourceId, locator }],
  };
}

function normalizeVaultDoc(doc: unknown): NormalizedEntry {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new TruthProjectionError("INVALID_TRUTH_INPUT", "vault 文档必须是对象。");
  }
  const record = doc as Record<string, unknown>;
  const sourceId = pickString(record, ["doc_id", "docId", "id"]);
  if (!sourceId) throw new TruthProjectionError("INVALID_TRUTH_INPUT", "vault 文档缺少 doc_id。");
  const title = typeof record.title === "string" ? record.title : "";
  const bodyText = pickString(record, ["body_text", "bodyText", "body", "content"]) ?? "";
  const locator = pickString(record, ["rel_path", "relPath", "path"]) ?? "";
  return {
    canonicalKey: pickString(record, ["canonical_key", "canonicalKey"]) ?? truthCanonicalKey("vault_doc", sourceId),
    objectKind: "vault_doc",
    sourceId,
    title,
    bodyText,
    sourceRefs: [{ sourceKind: "vault", sourceId, locator }],
  };
}

export interface TruthReconcileInput {
  readonly memories?: readonly unknown[];
  readonly docs?: readonly unknown[];
}

export interface TruthReconcileOptions {
  readonly dryRun?: boolean;
}

export interface TruthReconcileItem {
  readonly canonicalKey: string;
  readonly objectKind: string;
  readonly title: string;
  readonly id?: string;
}

export interface TruthReconcileResult {
  readonly dryRun: boolean;
  readonly added: TruthReconcileItem[];
  readonly updated: TruthReconcileItem[];
  readonly toMarkSuperseded: TruthReconcileItem[];
  readonly unchanged: TruthReconcileItem[];
  readonly counts: { readonly added: number; readonly updated: number; readonly toMarkSuperseded: number; readonly unchanged: number };
}

export interface TruthProjectionServiceOptions {
  readonly db: SqlDatabase;
  readonly now?: () => number;
  /** 默认 true：构造时幂等建表（测试/PM 初始化方便）。 */
  readonly ensureSchema?: boolean;
}

/**
 * Q11 统一真相 Phase 1 投影服务。构造后可直接使用（默认自动 ensureTruthSchema）。
 * 所有写方法同步执行（node:sqlite 同步事务，无 await）。
 */
export class TruthProjectionService {
  readonly store: W24TruthStore;

  constructor(options: TruthProjectionServiceOptions) {
    if (options.ensureSchema !== false) ensureTruthSchema(options.db);
    this.store = new W24TruthStore(options.db, options.now ? { now: options.now } : {});
  }

  private write(entry: NormalizedEntry, now?: string): TruthProjectionWriteResult {
    return this.store.applyProjection({
      canonicalKey: entry.canonicalKey,
      objectKind: entry.objectKind,
      title: entry.title,
      bodyText: entry.bodyText,
      sourceRefs: entry.sourceRefs,
      ...(now ? { now } : {}),
    });
  }

  projectMemory(entry: unknown): TruthProjectionWriteResult {
    return this.write(normalizeMemory(entry));
  }

  projectVaultDoc(doc: unknown): TruthProjectionWriteResult {
    return this.write(normalizeVaultDoc(doc));
  }

  markForgotten(canonicalKeyOrId: string): TruthLifecycleChange {
    return this.store.setLifecycleState(canonicalKeyOrId, "forgotten");
  }

  markSuperseded(canonicalKeyOrId: string): TruthLifecycleChange {
    return this.store.setLifecycleState(canonicalKeyOrId, "superseded");
  }

  /**
   * 跨源对账：比对传入 memories/docs 与当前 truth_objects。
   * 默认 dryRun=true 只返回 { added, updated, toMarkSuperseded, unchanged } 清单，不改任何表；
   * 只有显式 dryRun=false 才执行幂等投影并把不再出现的对象标 superseded。
   */
  reconcile(input: TruthReconcileInput, options: TruthReconcileOptions = {}): TruthReconcileResult {
    const dryRun = options.dryRun !== false;
    const memoryList = input.memories ?? [];
    const docList = input.docs ?? [];
    const consideredKinds: string[] = [];
    if (input.memories !== undefined) consideredKinds.push("memory");
    if (input.docs !== undefined) consideredKinds.push("vault_doc");

    const normalized: NormalizedEntry[] = [
      ...memoryList.map((entry) => normalizeMemory(entry)),
      ...docList.map((doc) => normalizeVaultDoc(doc)),
    ];

    const added: TruthReconcileItem[] = [];
    const updated: TruthReconcileItem[] = [];
    const unchanged: TruthReconcileItem[] = [];
    const seenCanonical = new Set<string>();

    for (const entry of normalized) {
      seenCanonical.add(entry.canonicalKey);
      const existing = this.store.findByKeyOrId(entry.canonicalKey);
      if (!existing) {
        added.push({ canonicalKey: entry.canonicalKey, objectKind: entry.objectKind, title: entry.title });
        continue;
      }
      const current = this.store.getCurrentVersion(existing.id);
      const hash = truthContentHash(entry.title, entry.bodyText);
      if (current && current.contentHash === hash) {
        unchanged.push({ canonicalKey: entry.canonicalKey, objectKind: entry.objectKind, title: entry.title, id: existing.id });
      } else {
        updated.push({ canonicalKey: entry.canonicalKey, objectKind: entry.objectKind, title: entry.title, id: existing.id });
      }
    }

    const toMarkSuperseded: TruthReconcileItem[] = [];
    if (consideredKinds.length > 0) {
      const existingActive = this.store.listObjectsByKinds(consideredKinds, ["active"]);
      for (const obj of existingActive) {
        if (seenCanonical.has(obj.canonicalKey)) continue;
        const cur = this.store.getCurrentVersion(obj.id);
        toMarkSuperseded.push({
          canonicalKey: obj.canonicalKey,
          objectKind: obj.objectKind,
          title: cur?.title ?? "",
          id: obj.id,
        });
      }
    }

    if (!dryRun) {
      for (const entry of normalized) {
        const isNew = added.some((x) => x.canonicalKey === entry.canonicalKey);
        const isUpdated = updated.some((x) => x.canonicalKey === entry.canonicalKey);
        if (isNew || isUpdated) this.write(entry);
      }
      for (const item of toMarkSuperseded) {
        if (item.canonicalKey) this.store.setLifecycleState(item.canonicalKey, "superseded");
      }
    }

    return {
      dryRun,
      added,
      updated,
      toMarkSuperseded,
      unchanged,
      counts: {
        added: added.length,
        updated: updated.length,
        toMarkSuperseded: toMarkSuperseded.length,
        unchanged: unchanged.length,
      },
    };
  }

  /** 默认排除 forgotten 与 superseded；includeSuperseded=true 可把 superseded 纳入。 */
  searchTruth(query: string, options: { readonly limit?: number; readonly includeSuperseded?: boolean } = {}): TruthSearchHit[] {
    return this.store.search(query, options);
  }

  /** 未遗忘对象详情（含版本史与来源引用；superseded 默认可追溯）。 */
  getTruthDetail(id: string, options: { readonly includeSuperseded?: boolean } = {}): TruthDetail | null {
    return this.store.getDetail(id, options);
  }

  listTruth(options: { readonly limit?: number; readonly includeSuperseded?: boolean } = {}): TruthListItem[] {
    return this.store.list(options);
  }

  /** 只读：取全部对象记录（诊断/核对）。 */
  listObjectRecords(): TruthObjectRecord[] {
    return this.store.listObjectsByKinds(
      ["memory", "vault_doc"],
      ["active", "superseded", "forgotten", "archived"] as readonly W24TruthLifecycleState[],
    );
  }
}
