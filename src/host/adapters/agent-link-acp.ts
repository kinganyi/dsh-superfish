/**
 * ACP background-session LinkDriver for the three non-host apps in scope.
 *
 * The driver is constructed only by trusted host code. Scope, launch authority
 * and the trusted host's configuration-domain evidence are derived parameters;
 * none of them may come from an HTTP request or from user-entered executable paths.
 */
import { isAbsolute, resolve } from 'node:path';
import type {
  LinkCapabilities, LinkCheck, LinkDriver, LinkEvidence, LinkResult, LinkScope, LinkTarget, LinkTier, LinkTurn,
} from '../../shared/agent-link.ts';
import {
  AcpDispatchAuthorizationError, AcpReconciliationError, type AcpLaunch, type AcpLoadResult, type AcpSessionSummary, type PersistentAcpClient, type PersistentAcpClientPool,
} from '../acp-prototype/PersistentAcpClientPool.ts';

export const ACP_LINK_APPS = ['antigravity', 'workbuddy', 'zcode'] as const;
export type AcpLinkApp = (typeof ACP_LINK_APPS)[number];

export type AcpLinkFailure =
  | 'auth' | 'unsupported' | 'incomplete' | 'identity' | 'workspace' | 'protocol'
  | 'timeout' | 'closed' | 'offline' | 'not-found' | 'rejected' | 'archived';

export class AcpLinkError extends Error {
  readonly kind: AcpLinkFailure;
  constructor(kind: AcpLinkFailure, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AcpLinkError';
    this.kind = kind;
  }
}

/**
 * Host-derived evidence for the launched ACP server and its configuration domain.
 * `accountRef` is a configuration-domain tag derived by trusted host code from the
 * application, configuration directory and OS user; it is compared with verifyServer's
 * evidence together with agentInfo and workspace to detect program/configuration-domain
 * changes. It is not proof of an official logged-in account and cannot confirm an account
 * switch within the same configuration directory.
 */
export interface AcpServerIdentity {
  app: AcpLinkApp;
  deviceId: string;
  profileId: string;
  workspace: string;
  /** Must match the successful ACP initialize response's agentInfo. */
  agentName: string;
  agentVersion: string;
  /** Configuration-domain tag derived from app + configuration directory + OS user; not official-account proof. */
  accountRef: string;
}

/** Host-check evidence for the actual workspace, configuration-domain tag and agentInfo. */
export interface AcpServerAttestation {
  workspace: string;
  accountRef: string;
  agentName: string;
  agentVersion: string;
}

export type AcpServerVerifier = (client: PersistentAcpClient) =>
  AcpServerAttestation | null | undefined | Promise<AcpServerAttestation | null | undefined>;

export interface AcpLinkDriverOptions {
  pool: PersistentAcpClientPool;
  /** Trusted host-owned launch. cwd must equal scope.workspace and policy must be reject. */
  launch: AcpLaunch;
  scope: LinkScope;
  identity: AcpServerIdentity;
  /**
   * Required trusted host-only check of the actual workspace, configuration-domain tag and
   * agentInfo. It can detect program/configuration-domain changes but is not official-account
   * proof and cannot confirm an account switch within the same configuration directory.
   */
  verifyServer: AcpServerVerifier;
  /** Hard cap for session/list pages; a server that keeps offering cursors is refused. */
  maxListPages?: number;
  /** Whether close() also closes this launch key in the shared pool. Default true. */
  closePoolEntry?: boolean;
}

export interface OtherAppNoServiceEvidence {
  app: AcpLinkApp;
  capabilities: LinkCapabilities;
  reasons: Record<LinkTier, string>;
  detail: string;
}

const NO_SERVICE_EVIDENCE: Record<AcpLinkApp, { tiers: Record<LinkTier, LinkEvidence>; reasons: Record<LinkTier, string>; detail: string }> = {
  antigravity: {
    tiers: { sidebar: 'unsupported', background: 'auth', task: 'unknown', connector: 'setup' },
    reasons: {
      sidebar: '官方 ACP 不列举桌面或编辑器会话；独立 agy acp 只支持自己的 CLI/后台会话，不能进入桌面侧栏。',
      background: '独立 agy acp 需单独安装并认证；隔离复测 session/list 返回 -32000 Authentication required，不能当作空列表或已可用。',
      task: '未验证独立于 ACP 会话的后台任务分派接口。',
      connector: '需按目标端官方方式安装并授权连接器/MCP，当前未配置。',
    },
    detail: '未连接到已验证的 agy acp 后台会话；桌面侧栏不可用，独立 CLI 会话仍需另行配置与认证。',
  },
  workbuddy: {
    tiers: { sidebar: 'unknown', background: 'unknown', task: 'setup', connector: 'setup' },
    reasons: {
      sidebar: '桌面已有任务可由侧栏续聊，但未取得握手或同源证据，不能预设第三方可直接接续。',
      background: 'CLI/ACP 在受限隔离环境未完成握手，不能证明可控制桌面既有任务。',
      task: '官方开放平台需第三方应用注册和用户授权，且云端任务标识与桌面任务范围不同。',
      connector: '桌面连接器需目标端安装、登录与授权，当前未配置。',
    },
    detail: '不预设 WorkBuddy 兼容；未验证到可用的第三方后台接续入口，任务分派与连接器均需官方配置。',
  },
  zcode: {
    tiers: { sidebar: 'unknown', background: 'unsupported', task: 'unsupported', connector: 'setup' },
    reasons: {
      sidebar: '存在桌面任务索引，但第三方读取与侧栏收录/刷新未验证，且不得写库或改窗口。',
      background: 'app-server 属桌面内部集成，未提供已验证的公开第三方接口；不对私有接口发请求。',
      task: '仅官方远程控制配对场景可见，未验证可由 SuperFish 直接分派后台任务。',
      connector: '官方扩展连接器需在目标端安装并取得会话授权，当前未配置。',
    },
    detail: '第三方受限：不调用 ZCode 私有接口，桌面侧栏与后台接续均未证实；连接器需另行官方配置。',
  },
};

/** Pure explanation for catalogs when no verified ACP service is available. */
export function explainOtherAppWithoutService(app: AcpLinkApp): OtherAppNoServiceEvidence {
  if (!isAcpLinkApp(app)) throw new RangeError(`Unsupported link app: ${String(app)}`);
  const entry = NO_SERVICE_EVIDENCE[app];
  return {
    app,
    capabilities: {
      tiers: { ...entry.tiers },
      create: false, resume: false, context: false, observe: false,
    },
    reasons: { ...entry.reasons },
    detail: entry.detail,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Local-only dispatch guard; undefined keeps legacy callers compatible. */
function dispatchAuthorized(authorizeDispatch: unknown): boolean {
  if (authorizeDispatch === undefined) return true;
  if (typeof authorizeDispatch !== 'function') return false;
  let verdict: unknown;
  try {
    verdict = (authorizeDispatch as () => unknown)();
  } catch {
    return false;
  }
  if (verdict === true) return true;
  if (verdict !== null && (typeof verdict === 'object' || typeof verdict === 'function')) {
    try {
      void Promise.resolve(verdict).catch(() => {});
    } catch {
      /* a hostile thenable getter cannot escape the refused dispatch */
    }
  }
  return false;
}

function createPreSubmitRefusal(): Error {
  return Object.assign(new Error("AUTHORIZATION_UNVERIFIED"), {
    name: "LinkCreateRefused",
    code: "AUTHORIZATION_UNVERIFIED",
    preSubmit: true,
    sent: false,
  });
}

function isAcpLinkApp(value: unknown): value is AcpLinkApp {
  return typeof value === 'string' && (ACP_LINK_APPS as readonly string[]).includes(value);
}

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function classifyFailure(error: unknown): AcpLinkFailure {
  if (error instanceof AcpLinkError) return error.kind;
  if (error instanceof AcpReconciliationError) {
    return /timed out/i.test(error.message) ? 'timeout' : 'closed';
  }
  const message = error instanceof Error ? error.message : String(error);
  const code = isRecord(error) && typeof error.code === 'number' ? error.code : undefined;
  if (code === -32000 || /authentication required|auth(?:entication)? (?:is )?required|unauthori[sz]ed|not (?:logged|signed) in/i.test(message)) return 'auth';
  if (code === -32002) return 'not-found';
  if (/timed out|timeout/i.test(message)) return 'timeout';
  if (/ACP connection closing|ACP connection closed|connection closed|shut down|closing/i.test(message)) return 'closed';
  if (/unsupported|not offered|does not support/i.test(message)) return 'unsupported';
  if (/cursor loop|page limit|incomplete/i.test(message)) return 'incomplete';
  if (/identity|agentInfo/i.test(message)) return 'identity';
  if (/workspace|session cwd/i.test(message)) return 'workspace';
  if (/already loaded|busy|already has an active prompt|already active/i.test(message)) return 'rejected';
  if (/archiv/i.test(message)) return 'archived';
  return 'protocol';
}

function toLinkError(error: unknown, context: string): AcpLinkError {
  if (error instanceof AcpLinkError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new AcpLinkError(classifyFailure(error), `${context}: ${message}`, { cause: error });
}

/**
 * Merge a fresh session/load replay into the cached observation view.
 *
 * The replay is authoritative for order and membership: historical turns the server no
 * longer returns disappear. Previously seen turns are matched in order by role and text so
 * their event ids stay stable, and locally confirmed sends keep their acp-send ids. Sends
 * missing from the replay are retained so a confirmed exchange is never dropped; nothing
 * that already appears in the replay is appended twice.
 *
 * `issued` is the connection's high-water set of event ids already handed out for this
 * session. A new turn never reuses one of them (not even an id belonging to a turn that a
 * shortened history dropped), so consumers that dedupe by eventId never lose a new turn.
 */
function mergeReplay(
  previous: readonly LinkTurn[],
  reloaded: readonly { role: 'user' | 'assistant'; text: string }[],
  sessionId: string,
  issued: Set<string>,
): LinkTurn[] {
  const merged: LinkTurn[] = [];
  const used = new Set<string>();
  const matched = new Set<number>();
  for (const turn of previous) issued.add(turn.eventId);
  let cursor = 0;
  for (let index = 0; index < reloaded.length; index++) {
    const turn = reloaded[index];
    let found = -1;
    for (let j = cursor; j < previous.length; j++) {
      if (previous[j].role === turn.role && previous[j].text === turn.text) { found = j; break; }
    }
    let eventId: string;
    if (found >= 0) {
      matched.add(found);
      eventId = previous[found].eventId;
      cursor = found + 1;
    } else {
      const base = `acp-load:${sessionId}:${index}`;
      eventId = base;
      for (let suffix = 1; used.has(eventId) || issued.has(eventId); suffix++) {
        eventId = `${base}:${suffix}`;
      }
    }
    used.add(eventId);
    issued.add(eventId);
    merged.push({ role: turn.role, text: turn.text, eventId });
  }
  for (let j = 0; j < previous.length; j++) {
    const turn = previous[j];
    if (matched.has(j) || !turn.eventId.startsWith('acp-send:') || used.has(turn.eventId)) continue;
    used.add(turn.eventId);
    merged.push({ ...turn });
  }
  return merged;
}

function validateOptions(options: AcpLinkDriverOptions): void {
  if (!isRecord(options)) throw new RangeError('ACP link driver options are required');
  const { pool, launch, scope, identity } = options;
  if (!pool || typeof pool.acquire !== 'function' || typeof pool.close !== 'function') {
    throw new RangeError('ACP link driver requires a PersistentAcpClientPool');
  }
  if (!isRecord(scope) || !isAcpLinkApp(scope.app)) {
    throw new RangeError('ACP link driver supports only antigravity, workbuddy and zcode');
  }
  if (!isNonEmptyString(scope.deviceId) || !isNonEmptyString(scope.profileId)
    || !isNonEmptyString(scope.workspace) || !isAbsolute(scope.workspace)) {
    throw new RangeError('ACP link scope requires trusted deviceId, profileId and an absolute workspace');
  }
  if (!isRecord(identity)) throw new RangeError('ACP link identity is required');
  if (identity.app !== scope.app || identity.deviceId !== scope.deviceId
    || identity.profileId !== scope.profileId || identity.workspace !== scope.workspace) {
    throw new AcpLinkError('identity', 'ACP identity does not match the trusted scope');
  }
  if (!isNonEmptyString(identity.agentName) || !isNonEmptyString(identity.agentVersion)) {
    throw new RangeError('ACP identity requires server-confirmed agentName and agentVersion');
  }
  if (!isNonEmptyString(identity.accountRef)) {
    throw new AcpLinkError('identity', 'ACP identity requires a stable configuration-domain accountRef tag (not official-account proof)');
  }
  if (!isRecord(launch) || !isNonEmptyString(launch.command)) throw new RangeError('ACP launch command is required');
  if (launch.permissionPolicy !== 'reject') {
    throw new RangeError('ACP link driver requires permissionPolicy "reject"');
  }
  if (!isNonEmptyString(launch.cwd) || !isAbsolute(launch.cwd) || !samePath(launch.cwd, scope.workspace)) {
    throw new AcpLinkError('workspace', 'ACP launch cwd must equal the trusted workspace');
  }
  if (launch.key !== undefined && !isNonEmptyString(launch.key)) throw new RangeError('ACP launch key must be non-empty');
  if (typeof options.verifyServer !== 'function') {
    throw new AcpLinkError('identity', 'ACP link driver requires trusted host identity attestation for workspace and configuration-domain tag');
  }
  if (options.maxListPages !== undefined
    && (!Number.isSafeInteger(options.maxListPages) || options.maxListPages < 1)) {
    throw new RangeError('ACP maxListPages must be a positive safe integer');
  }
}

/** A verified connection plus the generation token every async continuation must still match. */
interface AcpConnection {
  readonly client: PersistentAcpClient;
  readonly generation: number;
}

class AcpLinkDriverImpl implements LinkDriver {
  readonly scope: LinkScope;
  readonly capabilities: LinkCapabilities;
  readonly #pool: PersistentAcpClientPool;
  readonly #launch: AcpLaunch;
  readonly #identity: Readonly<AcpServerIdentity>;
  readonly #workspace: string;
  readonly #maxListPages: number;
  readonly #verifyServer: AcpServerVerifier;
  readonly #closePoolEntry: boolean;
  #client: PersistentAcpClient | null = null;
  #capabilitiesClient: PersistentAcpClient | null = null;
  /** Bumped whenever the owned connection is adopted, retired or closed; stale work carries an old value. */
  #generation = 0;
  #lastClientKey: string | null = null;
  readonly #loaded = new Set<string>();
  readonly #replays = new Map<string, LinkTurn[]>();
  readonly #loading = new Map<string, Promise<void>>();
  readonly #refreshing = new Map<string, Promise<void>>();
  /** Every event id already issued for a session on this connection; ids are never recycled. */
  readonly #issued = new Map<string, Set<string>>();
  /**
   * Ids created through session/new on the current connection, with the requested title.
   * An entry only compensates a session list that has never mentioned the id; the first
   * list snapshot that shows it (any workspace, archived or contradicting) revokes it.
   */
  readonly #created = new Map<string, string>();
  /** Last session/list updatedAt observed for each loaded session (null when the server omits it). */
  readonly #versions = new Map<string, string | null>();
  #canList = false;
  #canLoad = false;
  #listOk = false;
  #authRequired = false;
  #closed = false;
  #closing?: Promise<void>;

  constructor(options: AcpLinkDriverOptions) {
    this.#pool = options.pool;
    this.#launch = Object.freeze({ ...options.launch, args: [...(options.launch.args ?? [])], env: { ...options.launch.env } });
    this.scope = Object.freeze({
      app: options.scope.app, deviceId: options.scope.deviceId,
      profileId: options.scope.profileId, workspace: options.scope.workspace,
    });
    this.#identity = Object.freeze({
      app: options.identity.app, deviceId: options.identity.deviceId, profileId: options.identity.profileId,
      workspace: options.identity.workspace, agentName: options.identity.agentName,
      agentVersion: options.identity.agentVersion, accountRef: options.identity.accountRef,
    });
    this.#workspace = resolve(options.scope.workspace);
    this.#maxListPages = options.maxListPages ?? 1000;
    this.#verifyServer = options.verifyServer;
    this.#closePoolEntry = options.closePoolEntry !== false;
    this.capabilities = {
      tiers: { sidebar: 'unsupported', background: 'unknown', task: 'unknown', connector: 'unknown' },
      create: false, resume: false, context: false, observe: false,
    };
  }

  async ready(): Promise<void> {
    await this.#connect();
  }

  #ensureOpen(): void {
    if (this.#closed) throw new AcpLinkError('closed', 'ACP link driver is closed');
  }

  #matchesScope(target: LinkTarget): boolean {
    return target.app === this.scope.app && target.deviceId === this.scope.deviceId
      && target.profileId === this.scope.profileId && target.workspace === this.scope.workspace;
  }

  #target(entry: AcpSessionSummary): LinkTarget {
    return {
      app: this.scope.app, deviceId: this.scope.deviceId, profileId: this.scope.profileId,
      workspace: this.scope.workspace, nativeId: entry.sessionId, title: entry.title ?? '',
    };
  }

  #applyCapabilities(): void {
    const c = this.capabilities;
    c.tiers.sidebar = 'unsupported';
    c.tiers.background = this.#authRequired ? 'auth'
      : this.#canList && this.#canLoad && this.#listOk ? 'available' : 'unsupported';
    c.tiers.task = 'unknown';
    c.tiers.connector = 'unknown';
    c.create = this.#listOk && !this.#authRequired;
    c.resume = this.#listOk && !this.#authRequired && this.#canList && this.#canLoad;
    c.context = false;
    c.observe = this.#listOk && !this.#authRequired && this.#canLoad;
  }

  async #verify(client: PersistentAcpClient): Promise<void> {
    const info = client.initialized.agentInfo;
    if (!isRecord(info) || info.name !== this.#identity.agentName || info.version !== this.#identity.agentVersion) {
      throw new AcpLinkError('identity',
        `ACP server identity mismatch (expected ${this.#identity.agentName}@${this.#identity.agentVersion})`);
    }
    if (client.permissions.allow_once !== 0) {
      throw new AcpLinkError('protocol', 'ACP server reported an allowed permission under reject-only policy');
    }
    let evidence: unknown;
    try {
      evidence = await this.#verifyServer(client);
    } catch (error) {
      throw new AcpLinkError('identity', 'ACP server identity verification failed', { cause: error });
    }
    if (!isRecord(evidence) || !isNonEmptyString(evidence.workspace) || !isNonEmptyString(evidence.accountRef)
      || !isNonEmptyString(evidence.agentName) || !isNonEmptyString(evidence.agentVersion)) {
      throw new AcpLinkError('identity', 'ACP server attestation is missing workspace or configuration-domain tag');
    }
    if (!samePath(evidence.workspace, this.scope.workspace)
      || evidence.accountRef !== this.#identity.accountRef
      || evidence.agentName !== this.#identity.agentName
      || evidence.agentVersion !== this.#identity.agentVersion) {
      throw new AcpLinkError('identity', 'ACP server attestation does not match trusted workspace or configuration-domain tag');
    }
  }

  async #refreshCapabilities(client: PersistentAcpClient, generation: number): Promise<void> {
    this.#requireOwned(client, generation);
    const caps = client.initialized.agentCapabilities;
    let canList = Boolean(caps?.sessionCapabilities?.list);
    const canLoad = caps?.loadSession === true;
    let listOk = false;
    let authRequired = false;
    if (canList) {
      try {
        await client.listSessions({ cwd: this.#workspace });
        this.#requireOwned(client, generation);
        listOk = true;
      } catch (error) {
        if (error instanceof AcpLinkError && error.kind === 'closed') throw error;
        this.#requireOwned(client, generation);
        const kind = classifyFailure(error);
        if (kind === 'auth') authRequired = true;
        else if (kind === 'unsupported') canList = false;
        else throw toLinkError(error, 'ACP session list probe failed');
      }
    }
    this.#requireOwned(client, generation);
    this.#canList = canList;
    this.#canLoad = canLoad;
    this.#listOk = listOk;
    this.#authRequired = authRequired;
    this.#applyCapabilities();
  }

  #isOwned(client: PersistentAcpClient, generation: number): boolean {
    return !this.#closed && this.#client === client && this.#generation === generation;
  }

  #requireOwned(client: PersistentAcpClient, generation: number): void {
    if (!this.#isOwned(client, generation)) {
      throw new AcpLinkError('closed', 'ACP connection changed before this result could be applied');
    }
  }

  #resetCapabilities(): void {
    this.#canList = false;
    this.#canLoad = false;
    this.#listOk = false;
    this.#authRequired = false;
    this.#applyCapabilities();
  }

  #clearConnectionCaches(): void {
    this.#loaded.clear();
    this.#replays.clear();
    this.#loading.clear();
    this.#refreshing.clear();
    this.#issued.clear();
    this.#created.clear();
    this.#versions.clear();
  }

  /** Make `client` the one connection whose caches this driver owns; older generations become stale. */
  #adoptClient(client: PersistentAcpClient): void {
    if (this.#client === client) return;
    this.#generation++;
    this.#clearConnectionCaches();
    this.#client = client;
    this.#capabilitiesClient = null;
    this.#resetCapabilities();
  }

  /** Drop trust in `client` after a failed identity check; late work from it can no longer apply. */
  #retireClient(client: PersistentAcpClient): void {
    if (this.#client !== client) return;
    this.#generation++;
    this.#clearConnectionCaches();
    this.#client = null;
    this.#capabilitiesClient = null;
    this.#resetCapabilities();
  }

  #noteSessionFailure(error: unknown): void {
    if (classifyFailure(error) !== 'auth') return;
    this.#authRequired = true;
    this.#listOk = false;
    this.#applyCapabilities();
  }

  async #connect(): Promise<AcpConnection> {
    this.#ensureOpen();
    let client: PersistentAcpClient;
    try {
      client = await this.#pool.acquire(this.#launch);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const knownKey = this.#client?.key ?? this.#lastClientKey;
      if (knownKey && (classifyFailure(error) === 'closed' || /closing/i.test(message))) {
        await this.#pool.close(knownKey).catch(() => {});
        this.#ensureOpen();
        client = await this.#pool.acquire(this.#launch);
      } else throw error;
    }
    this.#ensureOpen();
    this.#lastClientKey = client.key;
    if (this.#client !== client) this.#adoptClient(client);
    const generation = this.#generation;
    try {
      await this.#verify(client);
    } catch (error) {
      this.#retireClient(client);
      throw error;
    }
    this.#requireOwned(client, generation);
    if (this.#capabilitiesClient !== client) {
      await this.#refreshCapabilities(client, generation);
      this.#requireOwned(client, generation);
      this.#capabilitiesClient = client;
    }
    return { client, generation };
  }

  async #listAllDetailed(client: PersistentAcpClient, generation: number): Promise<{
    matches: AcpSessionSummary[];
    seen: Map<string, string>;
    archived: Set<string>;
    drift: AcpLinkError | null;
  }> {
    this.#ensureOpen();
    this.#requireOwned(client, generation);
    if (this.#authRequired) throw new AcpLinkError('auth', 'ACP authentication required');
    if (!this.#canList) throw new AcpLinkError('unsupported', 'ACP session listing unsupported');
    const matches = new Map<string, AcpSessionSummary>();
    const seen = new Map<string, string>();
    const archived = new Set<string>();
    let drift: AcpLinkError | null = null;
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      let page;
      try {
        page = await client.listSessions({ cwd: this.#workspace, cursor });
      } catch (error) {
        if (this.#isOwned(client, generation)) {
          const kind = classifyFailure(error);
          if (kind === 'auth') {
            this.#authRequired = true;
            this.#listOk = false;
            this.#applyCapabilities();
          }
          throw toLinkError(error, 'ACP session list failed');
        }
        throw new AcpLinkError('closed', 'ACP connection changed before this result could be applied');
      }
      this.#requireOwned(client, generation);
      pages++;
      if (pages > this.#maxListPages) {
        throw new AcpLinkError('incomplete', `ACP session list exceeded ${this.#maxListPages} pages`);
      }
      for (const entry of page.sessions) {
        if (!isAbsolute(entry.cwd)) {
          throw new AcpLinkError('incomplete', 'ACP session list returned a non-absolute workspace');
        }
        if (entry.archived === true) archived.add(entry.sessionId);
        const previous = seen.get(entry.sessionId);
        if (previous !== undefined) {
          if (!samePath(previous, entry.cwd)) {
            drift ??= new AcpLinkError('workspace', `ACP session ${entry.sessionId} changed workspace across pages`);
          }
          continue;
        }
        seen.set(entry.sessionId, entry.cwd);
        if (samePath(entry.cwd, this.#workspace)) {
          matches.set(entry.sessionId, { ...entry, cwd: this.#workspace });
        }
      }
      if (drift) break;
      const next = page.nextCursor;
      if (next === null || next === undefined) break;
      if (typeof next !== 'string' || next.length === 0) {
        throw new AcpLinkError('incomplete', 'ACP session list returned an invalid cursor');
      }
      if (seenCursors.has(next)) throw new AcpLinkError('incomplete', 'ACP session list cursor loop detected');
      seenCursors.add(next);
      cursor = next;
    }
    // Any complete list snapshot that mentions a created id (own workspace, another
    // workspace, archived, or contradicting across pages) permanently revokes the
    // creation-only fallback for that id: a later disappearance must not revive it.
    for (const id of [...this.#created.keys()]) {
      if (seen.has(id) || archived.has(id)) this.#created.delete(id);
    }
    return { matches: [...matches.values()], seen, archived, drift };
  }

  async #listAll(client: PersistentAcpClient, generation: number): Promise<AcpSessionSummary[]> {
    const listed = await this.#listAllDetailed(client, generation);
    if (listed.drift) throw listed.drift;
    return listed.matches;
  }

  /**
   * Confirm that a native id belongs to this driver's trusted workspace.
   *
   * A listed, non-archived session with this workspace cwd is proven by the server's list.
   * A session this driver created through session/new on this same connection was accepted
   * for the trusted workspace by the server, but some ACP servers lag or omit active sessions
   * from session/list; that id may be used without a list entry only until the first list
   * snapshot mentions it at all. Once a snapshot lists it anywhere (own workspace, another
   * workspace, archived, or contradicting across pages) the creation record is gone for good,
   * so a later disappearance can never re-enable it. External ids always need the list.
   */
  async #confirmSession(
    client: PersistentAcpClient,
    generation: number,
    nativeId: string,
  ): Promise<{ summary: AcpSessionSummary; listed: boolean }> {
    const listed = await this.#listAllDetailed(client, generation);
    this.#requireOwned(client, generation);
    if (listed.drift) throw listed.drift;
    const found = listed.matches.find(entry => entry.sessionId === nativeId);
    if (found) {
      if (found.archived === true || listed.archived.has(nativeId)) {
        throw new AcpLinkError('archived', 'ACP session is archived');
      }
      return { summary: found, listed: true };
    }
    if (listed.archived.has(nativeId)) {
      throw new AcpLinkError('archived', 'ACP session is archived');
    }
    if (listed.seen.has(nativeId)) {
      // The server lists this id, but not under this driver's workspace: contradictory evidence.
      throw new AcpLinkError('workspace', 'ACP session is listed under a different workspace');
    }
    const createdTitle = this.#created.get(nativeId);
    if (createdTitle !== undefined) {
      return { summary: { sessionId: nativeId, cwd: this.#workspace, title: createdTitle }, listed: false };
    }
    throw new AcpLinkError('not-found', 'ACP session is not proven in the trusted workspace');
  }

  #rememberServerVersion(sessionId: string, confirmed: { summary: AcpSessionSummary; listed: boolean }): void {
    if (!confirmed.listed) {
      this.#versions.delete(sessionId);
      return;
    }
    this.#versions.set(sessionId, typeof confirmed.summary.updatedAt === 'string' ? confirmed.summary.updatedAt : null);
  }

  /**
   * Whether a cached replay must be re-read before it can be returned as fresh.
   *
   * ACP has no public watch/subscribe method: session/update notifications only stream the
   * turn this connection started, plus the history replay during session/load. Other
   * clients' appends are therefore only visible through session/list metadata, and
   * session/load is the only public full-history read. A changed or missing updatedAt (or a
   * server that omits it) cannot prove the cache current, so it triggers a reload.
   */
  #needsRefresh(sessionId: string, confirmed: { summary: AcpSessionSummary; listed: boolean }): boolean {
    if (!confirmed.listed) return false;
    const updatedAt = confirmed.summary.updatedAt;
    if (typeof updatedAt !== 'string') return true;
    return this.#versions.get(sessionId) !== updatedAt;
  }

  #assignLoadIds(sessionId: string, replay: readonly { role: 'user' | 'assistant'; text: string }[]): LinkTurn[] {
    let existing = this.#issued.get(sessionId);
    if (!existing) {
      existing = new Set<string>();
      this.#issued.set(sessionId, existing);
    }
    const issued = existing;
    return replay.map((turn, index) => {
      const base = `acp-load:${sessionId}:${index}`;
      let eventId = base;
      let suffix = 1;
      while (issued.has(eventId)) eventId = `${base}:${suffix++}`;
      issued.add(eventId);
      return { role: turn.role, text: turn.text, eventId };
    });
  }

  async #ensureLoaded(client: PersistentAcpClient, generation: number, sessionId: string): Promise<void> {
    this.#requireOwned(client, generation);
    if (this.#loaded.has(sessionId)) return;
    const inflight = this.#loading.get(sessionId);
    if (inflight) {
      await inflight;
      this.#requireOwned(client, generation);
      return;
    }
    const work = (async () => {
      let loaded: AcpLoadResult;
      try {
        loaded = await client.loadSession(sessionId, this.#workspace);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/already loaded/i.test(message) && typeof client.refreshSession === 'function') {
          // The shared pool still holds this session (for example after identity re-verification
          // on the same live connection): re-reading its replay is the same public load read.
          try {
            loaded = await client.refreshSession(sessionId, this.#workspace);
          } catch (retryError) {
            if (this.#isOwned(client, generation)) this.#noteSessionFailure(retryError);
            throw toLinkError(retryError, 'ACP session load failed');
          }
        } else {
          if (this.#isOwned(client, generation)) this.#noteSessionFailure(error);
          throw toLinkError(error, 'ACP session load failed');
        }
      }
      this.#requireOwned(client, generation);
      this.#loaded.add(sessionId);
      this.#replays.set(sessionId, this.#assignLoadIds(sessionId, loaded.replay));
      const model = client.readModel(sessionId);
      if (model) this.capabilities.models = [...model.available];
    })();
    this.#loading.set(sessionId, work);
    try {
      await work;
      this.#requireOwned(client, generation);
    } finally {
      if (this.#loading.get(sessionId) === work) this.#loading.delete(sessionId);
    }
  }

  /**
   * Re-read the server's full authoritative history for a loaded session and merge it into
   * the observation view. Shared connections stay open; an in-flight or queued prompt makes
   * the pool refuse the refresh (the caller reports that state instead of stale turns).
   */
  async #refreshSession(
    client: PersistentAcpClient,
    generation: number,
    sessionId: string,
    confirmed: { summary: AcpSessionSummary; listed: boolean },
  ): Promise<void> {
    this.#requireOwned(client, generation);
    const inflight = this.#refreshing.get(sessionId);
    if (inflight) {
      await inflight;
      this.#requireOwned(client, generation);
      return;
    }
    const work = (async () => {
      let loaded: AcpLoadResult;
      if (typeof client.refreshSession === 'function') {
        try {
          loaded = await client.refreshSession(sessionId, this.#workspace);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/Unknown ACP session/.test(message)) throw error;
          // The shared pool no longer holds this session: a normal load is the same public read.
          try {
            loaded = await client.loadSession(sessionId, this.#workspace);
          } catch (loadError) {
            if (this.#isOwned(client, generation)) {
              this.#loaded.delete(sessionId);
              this.#versions.delete(sessionId);
            }
            throw loadError;
          }
        }
      } else {
        // Clients without the in-place refresh can release idle local state and load again.
        const released = client.releaseSession?.(sessionId) === true;
        if (!released) {
          throw new AcpLinkError('rejected', 'ACP session is busy or unknown; cannot refresh its history');
        }
        try {
          loaded = await client.loadSession(sessionId, this.#workspace);
        } catch (error) {
          if (this.#isOwned(client, generation)) {
            this.#loaded.delete(sessionId);
            this.#versions.delete(sessionId);
          }
          throw error;
        }
      }
      this.#requireOwned(client, generation);
      let existing = this.#issued.get(sessionId);
      if (!existing) {
        existing = new Set<string>();
        this.#issued.set(sessionId, existing);
      }
      this.#replays.set(sessionId, mergeReplay(this.#replays.get(sessionId) ?? [], loaded.replay, sessionId, existing));
      this.#rememberServerVersion(sessionId, confirmed);
      const model = client.readModel(sessionId);
      if (model) this.capabilities.models = [...model.available];
    })();
    this.#refreshing.set(sessionId, work);
    try {
      await work;
      this.#requireOwned(client, generation);
    } catch (error) {
      if (this.#isOwned(client, generation)) this.#noteSessionFailure(error);
      throw error;
    } finally {
      if (this.#refreshing.get(sessionId) === work) this.#refreshing.delete(sessionId);
    }
  }

  #checkStatus(error: unknown): 'auth' | 'unsupported' | 'mismatch' | 'offline' | 'unknown' | 'archived' {
    switch (classifyFailure(error)) {
      case 'auth': return 'auth';
      case 'unsupported': return 'unsupported';
      case 'archived': return 'archived';
      case 'identity': case 'workspace': return 'mismatch';
      case 'timeout': case 'closed': case 'offline': return 'offline';
      default: return 'unknown';
    }
  }

  /**
   * Append one confirmed send turn to the local replay view. Confirmed prompt results are
   * authoritative evidence for this connection; a later session/load refresh matches them
   * by role/text and keeps these ids instead of duplicating them.
   * Event ids derive from the caller's requestId and already-seen ids are skipped, so
   * the same send is never appended twice. A rejected send appends nothing.
   */
  #appendConfirmed(sessionId: string, requestId: string, userText: string, assistantText: string): void {
    const replay = this.#replays.get(sessionId);
    if (!replay) return;
    const userId = `acp-send:${requestId}:u`;
    const assistantId = `acp-send:${requestId}:a`;
    const seen = new Set(replay.map(turn => turn.eventId));
    let existing = this.#issued.get(sessionId);
    if (!existing) {
      existing = new Set<string>();
      this.#issued.set(sessionId, existing);
    }
    const issued = existing;
    if (!seen.has(userId)) {
      replay.push({ role: 'user', text: userText, eventId: userId });
      issued.add(userId);
    }
    if (!seen.has(assistantId)) {
      replay.push({ role: 'assistant', text: assistantText, eventId: assistantId });
      issued.add(assistantId);
    }
  }

  async list(query: string): Promise<{ targets: LinkTarget[]; complete: boolean }> {
    this.#ensureOpen();
    try {
      const { client, generation } = await this.#connect();
      const sessions = await this.#listAll(client, generation);
      const needle = (typeof query === 'string' ? query : '').trim().toLowerCase();
      const targets = sessions
        .filter(entry => !needle || entry.sessionId.toLowerCase().includes(needle)
          || (entry.title ?? '').toLowerCase().includes(needle))
        .map(entry => this.#target(entry));
      return { targets, complete: true };
    } catch (error) {
      throw toLinkError(error, 'ACP list failed');
    }
  }

  async inspect(nativeId: string): Promise<LinkCheck> {
    if (this.#closed) return { status: 'offline' };
    if (!isNonEmptyString(nativeId)) return { status: 'unknown' };
    try {
      const { client, generation } = await this.#connect();
      const confirmed = await this.#confirmSession(client, generation, nativeId);
      this.#requireOwned(client, generation);
      // A complete, authenticated list miss is still not proof of deletion.
      return { status: 'ready', target: this.#target(confirmed.summary) };
    } catch (error) {
      return { status: this.#checkStatus(error) };
    }
  }

  async create(
    input: { title: string; requestId: string; model?: string },
    authorizeCreate?: () => boolean,
  ): Promise<LinkTarget> {
    this.#ensureOpen();
    if (typeof input.title !== 'string') throw new AcpLinkError('rejected', 'Invalid ACP target title');
    if (input.model !== undefined && !isNonEmptyString(input.model)) {
      throw new AcpLinkError('rejected', 'Invalid ACP model id');
    }
    let created = false;
    try {
      const { client, generation } = await this.#connect();
      if (this.#authRequired) throw new AcpLinkError('auth', 'ACP authentication required');
      if (!this.#listOk) throw new AcpLinkError('unsupported', 'ACP session creation is not verified');
      // Last local check after pool acquisition, attestation and capability probes, immediately
      // before client.newSession. The pool performs the same check inside session/new for real
      // clients; keeping this check here also fences synthetic/custom clients. The callback is
      // passed only as a local option, never placed in any ACP payload.
      if (!dispatchAuthorized(authorizeCreate)) throw createPreSubmitRefusal();
      const nativeId = authorizeCreate === undefined
        ? await client.newSession(this.#workspace)
        : await client.newSession(this.#workspace, { authorizeCreate });
      // From here on the session exists on the ACP server: failures in ownership refresh,
      // local bookkeeping or model negotiation are submitted failures, never pre-submit refusals.
      created = true;
      // A creation that lands after this connection was replaced or closed must not mark
      // anything on the new connection.
      this.#requireOwned(client, generation);
      this.#loaded.add(nativeId);
      this.#replays.set(nativeId, []);
      this.#issued.delete(nativeId);
      this.#created.set(nativeId, input.title);
      this.#versions.delete(nativeId);
      if (input.model !== undefined) {
        const state = client.readModel(nativeId);
        if (!state || (state.current !== input.model && !state.available.includes(input.model))) {
          this.#loaded.delete(nativeId);
          this.#replays.delete(nativeId);
          this.#issued.delete(nativeId);
          this.#created.delete(nativeId);
          this.#versions.delete(nativeId);
          client.releaseSession?.(nativeId);
          throw new AcpLinkError('rejected', state ? `ACP model not offered: ${input.model}` : 'ACP model negotiation unsupported');
        }
        if (state.current !== input.model) {
          await client.setModel(nativeId, input.model);
          this.#requireOwned(client, generation);
        }
      }
      return this.#target({ sessionId: nativeId, cwd: this.#workspace, title: input.title });
    } catch (error) {
      const refusalShape = isRecord(error)
        && (error as { code?: unknown }).code === 'AUTHORIZATION_UNVERIFIED'
        && (error as { preSubmit?: unknown }).preSubmit === true
        && (error as { sent?: unknown }).sent === false;
      if (!created && (error instanceof AcpDispatchAuthorizationError || refusalShape)) {
        throw createPreSubmitRefusal();
      }
      throw toLinkError(error, 'ACP create failed');
    }
  }

  async send(input: {
    target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[]; model?: string;
  }, authorizeDispatch?: () => boolean): Promise<LinkResult> {
    if (this.#closed) return { status: 'rejected', reason: 'ACP link driver is closed' };
    if (!this.#matchesScope(input.target)) return { status: 'rejected', reason: 'Target scope mismatch' };
    if (!isNonEmptyString(input.target.nativeId)) return { status: 'rejected', reason: 'Invalid target session id' };
    if (typeof input.text !== 'string') return { status: 'rejected', reason: 'Invalid prompt text' };
    if (input.text.length === 0) return { status: 'rejected', reason: 'Empty prompt text' };
    if ((input.history?.length ?? 0) > 0 || (input.notes?.length ?? 0) > 0) {
      return { status: 'rejected', reason: 'ACP background sessions cannot isolate history or notes from user input' };
    }
    if (input.model !== undefined && !isNonEmptyString(input.model)) {
      return { status: 'rejected', reason: 'Invalid model id' };
    }
    if (!dispatchAuthorized(authorizeDispatch)) {
      return { status: 'rejected', reason: 'AUTHORIZATION_UNVERIFIED' };
    }
    let dispatched = false;
    let connection: AcpConnection | null = null;
    try {
      connection = await this.#connect();
      const { client, generation } = connection;
      const confirmed = await this.#confirmSession(client, generation, input.target.nativeId);
      const listed = confirmed.summary;
      const wasLoaded = this.#loaded.has(listed.sessionId);
      await this.#ensureLoaded(client, generation, listed.sessionId);
      this.#requireOwned(client, generation);
      if (!wasLoaded) this.#rememberServerVersion(listed.sessionId, confirmed);
      if (input.model !== undefined) {
        const state = client.readModel(listed.sessionId);
        if (!state) return { status: 'rejected', reason: 'ACP model negotiation unsupported' };
        if (state.current !== input.model && !state.available.includes(input.model)) {
          return { status: 'rejected', reason: `ACP model not offered: ${input.model}` };
        }
      }
      this.#requireOwned(client, generation);
      // Driver-level last check after connection, confirmation, load, model negotiation and
      // ownership checks. The pool performs the true final check after its own queue wait.
      if (!dispatchAuthorized(authorizeDispatch)) {
        return { status: 'rejected', reason: 'AUTHORIZATION_UNVERIFIED' };
      }
      const promptOptions: {
        modelId?: string;
        authorizeDispatch?: () => boolean;
      } = {};
      if (input.model !== undefined) promptOptions.modelId = input.model;
      if (authorizeDispatch !== undefined) promptOptions.authorizeDispatch = authorizeDispatch;
      dispatched = true;
      const result = await client.prompt(listed.sessionId, input.text, promptOptions);
      if (!this.#isOwned(client, generation)) {
        // The prompt may already have reached the server on the retired connection. Its outcome
        // is not confirmed for the current connection, and it must never be dispatched again or
        // appended to the new connection's cache.
        return { status: 'uncertain', reason: 'ACP connection changed after the prompt was dispatched' };
      }
      if (result.stopReason === 'end_turn') {
        this.#appendConfirmed(listed.sessionId, input.requestId, input.text, result.text);
        return { status: 'completed', reply: result.text };
      }
      if (result.stopReason === 'cancelled') return { status: 'rejected', reason: 'ACP prompt cancelled' };
      if (result.stopReason === 'refusal') return { status: 'rejected', reason: 'ACP prompt refused' };
      if (typeof result.text === 'string' && result.text.length > 0) {
        this.#appendConfirmed(listed.sessionId, input.requestId, input.text, result.text);
      }
      return { status: 'uncertain', reply: result.text, reason: `ACP stop reason: ${result.stopReason}` };
    } catch (error) {
      if (error instanceof AcpDispatchAuthorizationError) {
        // The pool refused locally at the last synchronous point; nothing was sent.
        return { status: 'rejected', reason: 'AUTHORIZATION_UNVERIFIED' };
      }
      if (connection !== null && this.#isOwned(connection.client, connection.generation)) {
        this.#noteSessionFailure(error);
      }
      const reason = error instanceof Error ? error.message : String(error);
      // Only a prompt that may already have reached the server is uncertain; never auto-retry it.
      return dispatched
        ? { status: 'uncertain', reason: `ACP prompt result uncertain: ${reason}` }
        : { status: 'rejected', reason };
    }
  }

  async observe(nativeId: string): Promise<LinkTurn[]> {
    this.#ensureOpen();
    if (!isNonEmptyString(nativeId)) throw new AcpLinkError('rejected', 'Invalid ACP session id');
    try {
      const { client, generation } = await this.#connect();
      const confirmed = await this.#confirmSession(client, generation, nativeId);
      const sessionId = confirmed.summary.sessionId;
      const wasLoaded = this.#loaded.has(sessionId);
      await this.#ensureLoaded(client, generation, sessionId);
      this.#requireOwned(client, generation);
      if (!wasLoaded) {
        this.#rememberServerVersion(sessionId, confirmed);
      } else if (this.#needsRefresh(sessionId, confirmed)) {
        // Never return the cached replay when the server version moved or cannot be checked.
        await this.#refreshSession(client, generation, sessionId, confirmed);
      }
      this.#requireOwned(client, generation);
      return (this.#replays.get(sessionId) ?? []).map(turn => ({ ...turn }));
    } catch (error) {
      throw toLinkError(error, 'ACP observe failed');
    }
  }

  async close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    const client = this.#client;
    const loaded = [...this.#loaded];
    // Retire the generation before any await so late completions from this connection fail
    // the ownership check instead of reviving it or writing into a future connection's state.
    this.#generation++;
    this.#client = null;
    this.#capabilitiesClient = null;
    this.#clearConnectionCaches();
    this.#closing = (async () => {
      if (!client) return;
      for (const sessionId of loaded) {
        try { client.releaseSession?.(sessionId); } catch { /* session cleanup is best effort */ }
      }
      if (this.#closePoolEntry) await this.#pool.close(client.key);
    })();
    return this.#closing;
  }
}

/**
 * Start/attach a trusted background ACP session and return its shared LinkDriver.
 * Resolves only after the ACP initialize handshake and trusted identity check.
 */
export async function createAcpLinkDriver(options: AcpLinkDriverOptions): Promise<LinkDriver> {
  validateOptions(options);
  const driver = new AcpLinkDriverImpl(options);
  try {
    await driver.ready();
    return driver;
  } catch (error) {
    await driver.close().catch(() => {});
    throw toLinkError(error, 'ACP link driver failed to start');
  }
}
