/**
 * Shared library-core store: one snapshot store per projectId, consumed by both the sidebar
 * materials workbench and any 3.0 surface. Uses a generation counter so a slow old response
 * can never overwrite a newer one (project switch or repeated refresh).
 *
 * IN-2026-12-31-013 补充：
 *  - mutate/authorize 在整个「写入 + 列表刷新」期间保持 busy，快速二次点击不会重复 POST；
 *  - 消费 LibraryRequestError 的 status/code：分类 forbidden/not_found/stale/conflict/project/invalid/
 *    unavailable/network/unknown，保留后端可辨业务文案并按状态回退安全文案；404/409 自动重拉快照以便重试；
 *  - 写入成功但刷新失败时：保留既有快照（不丢数据），同时给出写入成功回执与可重试的刷新错误；
 *  - 所有错误文案仅取安全短中文并脱敏（bearer/密钥/token/URL 等），不回显任何凭据或原始响应体；
 *  - 每个 projectId 独立 store + refreshGen：切换项目/过期响应不会覆盖新项目或更新快照。
 */
import type { LibraryMutation, LibrarySnapshot } from "../../domain/library.ts";
import { defaultLibraryClient, LibraryRequestError, type LibraryClient } from "./client.ts";

export interface LibrarySourceState {
  readonly id: string | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly text: string;
  readonly truncated: boolean;
}

export type LibraryErrorKind =
  | "forbidden" | "not_found" | "stale" | "conflict" | "project"
  | "invalid" | "unavailable" | "network" | "unknown";

export interface LibraryCoreState {
  readonly projectId: string;
  readonly snapshot: LibrarySnapshot | null;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string | null;
  /** HTTP 状态码（LibraryRequestError.status）；网络/超时等无状态码时为 null。可选以兼容外部只读消费者。 */
  readonly errorStatus?: number | null;
  /** 信封错误码（如 LIBRARY_STALE / LIBRARY_PROJECT_FORBIDDEN）；没有时为 null。 */
  readonly errorCode?: string | null;
  /** 由状态码/错误码归类的失败类型，供 UI 决定是否提示刷新/重试。 */
  readonly errorKind?: LibraryErrorKind | null;
  /** Monotonic commit counter: increments only when a newer snapshot is committed. */
  readonly revision: number;
  readonly busy: boolean;
  readonly message: string | null;
  readonly source: LibrarySourceState;
}

export interface LibraryStore {
  readonly projectId: string;
  subscribe(listener: () => void): () => void;
  getState(): LibraryCoreState;
  refresh(): Promise<void>;
  ensureLoaded(): Promise<void>;
  mutate(body: LibraryMutation): Promise<boolean>;
  loadSource(id: string): Promise<void>;
  authorizeForSession(itemId: string, sessionUid: string): Promise<boolean>;
  setMessage(message: string | null): void;
}

const EMPTY_SOURCE: LibrarySourceState = { id: null, loading: false, error: null, text: "", truncated: false };

const ACTION_MESSAGE: Record<string, string> = {
  save: "已保存", accept: "已收录", ignore: "已移至已忽略", restore: "已恢复",
  archive: "已归档", link: "已关联项目", unlink: "已解除引用", share: "已更新访问权限",
  grant: "已更新授权会话", rotate: "已更新原凭据", delete: "已删除凭据",
};

/** 仅保留安全短中文业务提示；凭据、令牌、URL、换行和控制字符一律脱敏/剔除。 */
function safeErrorText(error: unknown): string {
  if (!(error instanceof Error) || typeof error.message !== "string") return "";
  const cleaned = error.message
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***")
    .replace(/\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[baprs]|AKIA)[-_A-Za-z0-9]{8,}\b/g, "***")
    .replace(/([?&](?:token|key|secret|password|passwd|signature|auth|sig|api_key)=)[^&\s]+/gi, "$1***")
    .replace(/(\b(?:token|secret|password|passwd|api[_-]?key|authorization)\b\s*[=:：]\s*)[^\s，。；;,]+/gi, "$1***")
    .replace(/https?:\/\/[^\s，。]+/gi, "***")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > 160) return "";
  if (!/[\u4e00-\u9fff]/.test(cleaned)) return "";
  if (/sessionUid|\bowner\b|https?:|[\r\n]|Authorization|Bearer\s+\*\*\*|stack/i.test(cleaned)) return "";
  return cleaned;
}

function kindOf(status: number | null, code: string | null): LibraryErrorKind {
  if (code === "LIBRARY_PROJECT_REQUIRED") return "project";
  if (code === "LIBRARY_STALE" || code === "LIBRARY_SOURCE_INVALID") return "stale";
  if (code === "LIBRARY_STATE_CONFLICT" || code === "LIBRARY_DUPLICATE") return "conflict";
  if (code === "LIBRARY_NOT_FOUND") return "not_found";
  if (code === "LIBRARY_PROJECT_FORBIDDEN") return "forbidden";
  if (status === 401 || status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "stale";
  if (status === 400 || status === 422) return "invalid";
  if (status === 429 || (status !== null && status >= 500)) return "unavailable";
  return "unknown";
}

const KIND_FALLBACK: Record<LibraryErrorKind, string> = {
  forbidden: "当前项目无权处理这份资料，请刷新后重试。",
  not_found: "这份资料已不存在或已被删除，请刷新资料列表。",
  stale: "资料已更新或状态已变化，请刷新后重试。",
  conflict: "资料当前状态不允许这个操作，请刷新后重试。",
  project: "缺少当前项目，请刷新项目资料后重试。",
  invalid: "资料操作未成功，请检查后重试。",
  unavailable: "资料服务暂时不可用，请稍后重试。",
  network: "无法连接资料服务，请检查网络后重试。",
  unknown: "资料服务暂时不可用，请稍后重试",
};

export interface LibraryFailure {
  readonly message: string;
  readonly status: number | null;
  readonly code: string | null;
  readonly kind: LibraryErrorKind;
}

/** 消费 LibraryRequestError 的 status/code；保留可辨中文业务文案，否则按状态给出安全回退。 */
export function describeLibraryFailure(error: unknown, fallback: string = KIND_FALLBACK.unknown): LibraryFailure {
  const status = error instanceof LibraryRequestError && typeof error.status === "number" && Number.isFinite(error.status)
    ? error.status : null;
  const code = error instanceof LibraryRequestError && typeof error.code === "string" && error.code ? error.code : null;
  const kind = kindOf(status, code);
  const safe = safeErrorText(error);
  const fallbackText = safe && kind === "unknown" ? safe : (kind === "unknown" ? (safe || fallback) : (safe || KIND_FALLBACK[kind]));
  return { message: fallbackText, status, code, kind };
}

class LibraryStoreImpl implements LibraryStore {
  readonly projectId: string;
  private readonly client: LibraryClient;
  private state: LibraryCoreState;
  private readonly listeners = new Set<() => void>();
  private refreshGen = 0;
  private sourceGen = 0;

  constructor(projectId: string, client: LibraryClient) {
    this.projectId = projectId;
    this.client = client;
    this.state = {
      projectId, snapshot: null, loading: false, loaded: false, error: null,
      errorStatus: null, errorCode: null, errorKind: null,
      revision: 0, busy: false, message: null, source: EMPTY_SOURCE,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getState = (): LibraryCoreState => this.state;

  private set(partial: Partial<LibraryCoreState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* listener errors are isolated */ }
    }
  }

  /**
   * 拉取快照并提交（同一 refreshGen 防线）。返回结果供写入流程判断「刷新成功/失败/已被更新请求取代」；
   * 旧代次响应不会覆盖新快照；失败时不清空已有 snapshot（既有数据保留）。
   */
  private async refreshInternal(): Promise<{ ok: boolean; stale: boolean }> {
    const gen = ++this.refreshGen;
    this.set({ loading: true });
    try {
      const snapshot = await this.client.snapshot(this.projectId);
      if (gen !== this.refreshGen) return { ok: false, stale: true };
      this.set({
        snapshot, loaded: true, loading: false, error: null,
        errorStatus: null, errorCode: null, errorKind: null,
        revision: this.state.revision + 1,
      });
      return { ok: true, stale: false };
    } catch (error) {
      if (gen !== this.refreshGen) return { ok: false, stale: true };
      const failure = describeLibraryFailure(error, "资料列表读取失败，请重试");
      this.set({
        loading: false, error: failure.message,
        errorStatus: failure.status, errorCode: failure.code, errorKind: failure.kind,
      });
      return { ok: false, stale: false };
    }
  }

  async refresh(): Promise<void> {
    this.set({ error: null, errorStatus: null, errorCode: null, errorKind: null });
    await this.refreshInternal();
  }

  async ensureLoaded(): Promise<void> {
    if (this.state.loaded || this.state.loading) return;
    await this.refresh();
  }

  /**
   * 写入操作统一管线：busy 覆盖「写入 + 刷新」全程；失败按状态码分类并脱敏；
   * 冲突/过期/不存在（404/409）时保持 busy 自动重拉快照，重试时使用最新数据；
   * 写入成功但刷新失败：保留旧快照，写入回执 + 可重试刷新错误同时明确展示。
   */
  private async runWrite<T>(operation: () => Promise<T>, successMessage: (result: T) => string): Promise<boolean> {
    if (this.state.busy) return false;
    this.set({
      busy: true, error: null, errorStatus: null, errorCode: null, errorKind: null, message: null,
    });
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      const failure = describeLibraryFailure(error, "资料操作未成功，请稍后重试");
      let message = failure.message;
      if (failure.kind === "not_found" || failure.kind === "stale" || failure.kind === "conflict") {
        // 保持 busy 直至对账刷新结束：列表刷新到最新状态后用户的重试才带正确版本/按钮状态。
        const reconciled = await this.refreshInternal();
        if (!reconciled.ok && !reconciled.stale) message = `${failure.message}（自动刷新列表失败，请点重试）`;
      }
      this.set({
        busy: false, message: null, error: message,
        errorStatus: failure.status, errorCode: failure.code, errorKind: failure.kind,
      });
      return false;
    }
    const refreshed = await this.refreshInternal();
    // ok：刷新成功已清错；stale：更新的刷新请求接管状态；失败：refreshInternal 已写入刷新错误且未清旧快照。
    // 写入本身已成功，因此都给出写入回执并结束 busy，让用户可重试刷新。
    void refreshed;
    this.set({ busy: false, message: successMessage(result) });
    return true;
  }

  async mutate(body: LibraryMutation): Promise<boolean> {
    // 右栏收录/忽略只带 action/id/version：仅在调用方缺省 projectId 时补当前项目。
    // 显式传入的 projectId（如「关联到指定项目」）原样保留；不修改调用方对象，也不改写任何凭据字段。
    const payload: LibraryMutation = body.projectId === undefined ? { ...body, projectId: this.projectId } : body;
    return this.runWrite(
      () => this.client.mutate(payload),
      () => ACTION_MESSAGE[body.action] ?? "已保存",
    );
  }

  async loadSource(id: string): Promise<void> {
    const gen = ++this.sourceGen;
    this.set({ source: { id, loading: true, error: null, text: "", truncated: false } });
    try {
      const result = await this.client.source(id);
      if (gen !== this.sourceGen) return;
      this.set({ source: { id, loading: false, error: null, text: result.text, truncated: result.truncated } });
    } catch (error) {
      if (gen !== this.sourceGen) return;
      const failure = describeLibraryFailure(error, "正文读取失败，请重试");
      this.set({ source: { id, loading: false, error: failure.message, text: "", truncated: false } });
    }
  }

  async authorizeForSession(itemId: string, sessionUid: string): Promise<boolean> {
    return this.runWrite(
      () => this.client.authorizeForSession(itemId, sessionUid),
      result => result.message,
    );
  }

  setMessage(message: string | null): void { this.set({ message }); }
}

const stores = new Map<string, LibraryStoreImpl>();

export function getLibraryStore(projectId: string, options?: { client?: LibraryClient }): LibraryStore {
  let store = stores.get(projectId);
  if (!store) {
    store = new LibraryStoreImpl(projectId, options?.client ?? defaultLibraryClient());
    stores.set(projectId, store);
  }
  return store;
}

/** Test helper: drop every cached per-project store (never called in production). */
export function resetLibraryStores(): void { stores.clear(); }
