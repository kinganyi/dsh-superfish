/**
 * Track 2 local-side LinkDriver proxy for an isolated remote DSH host reached through the
 * loopback-only tunnel bridge RPC (`/superfish/api/agent-links/bridge-rpc`).
 *
 * The outer scope keeps the real remote deviceId (shown to the user and stored in bindings).
 * Every RPC maps the scope to `deviceId: "local"` because the isolated host resolves sessions
 * against its own local SessionController; returned targets are mapped back and strictly
 * checked against the outer scope.
 *
 * Identity rules enforced here before any mapping or dispatch:
 * - The bound outer scope is a non-local DSH device identity.
 * - `send` validates the entire outer target (device, app, profile, workspace, nativeId, title)
 *   and rejects mismatches locally without calling the remote tunnel.
 * - `list`, `create` and `inspect` only accept inner targets whose deviceId is exactly `local`
 *   and whose app/profile/workspace match the bound scope before rewriting deviceId back to
 *   the outer remote device; `inspect` additionally requires the returned nativeId to equal
 *   the requested nativeId exactly and rejects blank request identities.
 *
 * Send semantics: the HTTP request is never retried. Any transport/HTTP/RPC failure is treated
 * as "delivery unknown" and reported as `uncertain` with reason `RESULT_UNKNOWN`; only a
 * well-formed LinkResult returned by the remote host is passed through unchanged.
 */
import type {
  LinkCapabilities,
  LinkCheck,
  LinkDriver,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTurn,
} from "../../shared/agent-link.ts";

export interface RemoteTunnelDshDriverOptions {
  readonly scope: LinkScope;
  readonly capabilities: LinkCapabilities;
  readonly fingerprint: string;
  readonly callRpc: (op: string, payload: Record<string, unknown>) => Promise<unknown>;
}

const INNER_DEVICE_ID = "local";
const RESULT_STATUSES: ReadonlySet<string> = new Set(["completed", "accepted", "uncertain", "rejected"]);
const CHECK_STATUSES: ReadonlySet<string> = new Set([
  "deleted",
  "archived",
  "busy",
  "auth",
  "offline",
  "mismatch",
  "unknown",
  "unsupported",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Local-only dispatch guard. Omitted (undefined) preserves direct callers; any other value
 * must be a function returning the literal boolean true. Throws, non-boolean values, async
 * values and non-functions are refused, and a returned rejected promise is consumed.
 */
function dispatchAuthorized(authorizeDispatch: unknown): boolean {
  if (authorizeDispatch === undefined) return true;
  if (typeof authorizeDispatch !== "function") return false;
  let verdict: unknown;
  try {
    verdict = (authorizeDispatch as () => unknown)();
  } catch {
    return false;
  }
  if (verdict === true) return true;
  if (verdict !== null && (typeof verdict === "object" || typeof verdict === "function")) {
    try {
      void Promise.resolve(verdict).catch(() => {});
    } catch {
      // A hostile thenable getter cannot escape the refused dispatch.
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

/** Any throw from callRpc means the RPC was invoked; degrade refusal-shaped payloads to a
 *  plain submitted failure so a remote error can never impersonate a local pre-submit refusal. */
function submittedCreateFailure(error: unknown): Error {
  const message = error instanceof Error && error.message.length > 0
    ? error.message
    : "remote create RPC failed after submission";
  return new Error(message);
}

/** An inner target returned by the isolated host: deviceId must be exactly `local`. */
function innerTargetMatchesScope(scope: LinkScope, value: unknown): value is LinkTarget {
  if (!isRecord(value)) return false;
  if (value.deviceId !== INNER_DEVICE_ID) return false;
  if (!isNonEmptyString(value.nativeId)) return false;
  if (typeof value.title !== "string") return false;
  return value.app === scope.app && value.profileId === scope.profileId && value.workspace === scope.workspace;
}

/** The outer target handed to `send` must match the bound remote scope in every field. */
function outerTargetMatchesScope(scope: LinkScope, value: unknown): value is LinkTarget {
  if (!isRecord(value)) return false;
  if (value.deviceId !== scope.deviceId) return false;
  if (!isNonEmptyString(value.nativeId)) return false;
  if (typeof value.title !== "string") return false;
  return value.app === scope.app && value.profileId === scope.profileId && value.workspace === scope.workspace;
}

function hasInnerTargetScope(scope: LinkScope, value: Record<string, unknown>): boolean {
  return value.deviceId === INNER_DEVICE_ID
    && value.app === scope.app
    && value.profileId === scope.profileId
    && value.workspace === scope.workspace;
}

function mapTargetToOuter(scope: LinkScope, target: LinkTarget): LinkTarget {
  return {
    app: scope.app,
    deviceId: scope.deviceId,
    profileId: scope.profileId,
    workspace: scope.workspace,
    nativeId: target.nativeId,
    title: target.title,
  };
}

function isLinkTurn(value: unknown): value is LinkTurn {
  return (
    isRecord(value)
    && (value.role === "user" || value.role === "assistant")
    && typeof value.text === "string"
    && typeof value.eventId === "string"
  );
}

function isLinkResult(value: unknown): value is LinkResult {
  if (!isRecord(value) || typeof value.status !== "string" || !RESULT_STATUSES.has(value.status)) return false;
  for (const key of ["reply", "eventId", "reason"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") return false;
  }
  return true;
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

class RemoteTunnelDshDriverImpl implements LinkDriver {
  readonly scope: LinkScope;
  readonly capabilities: LinkCapabilities;
  private readonly callRpc: (op: string, payload: Record<string, unknown>) => Promise<unknown>;
  private closePromise: Promise<void> | null = null;

  constructor(options: RemoteTunnelDshDriverOptions) {
    this.scope = {
      app: options.scope.app,
      deviceId: options.scope.deviceId,
      profileId: options.scope.profileId,
      workspace: options.scope.workspace,
    };
    const caps: LinkCapabilities = {
      tiers: { ...options.capabilities.tiers },
      create: options.capabilities.create === true,
      resume: options.capabilities.resume === true,
      context: options.capabilities.context === true,
      observe: options.capabilities.observe === true,
    };
    if (Array.isArray(options.capabilities.models)) caps.models = [...options.capabilities.models];
    this.capabilities = caps;
    this.callRpc = options.callRpc;
  }

  private innerScope(): LinkScope {
    return {
      app: this.scope.app,
      deviceId: "local",
      profileId: this.scope.profileId,
      workspace: this.scope.workspace,
    };
  }

  async list(query: string): Promise<{ targets: LinkTarget[]; complete: boolean }> {
    if (typeof query !== "string") throw new RangeError("查询文本必须是字符串");
    const response = await this.callRpc("list", { scope: this.innerScope(), query });
    if (!isRecord(response) || !Array.isArray(response.targets)) {
      throw codedError("BRIDGE_INVALID_RESPONSE", "远端隧道列表响应格式不合法");
    }
    const targets: LinkTarget[] = [];
    let dropped = false;
    for (const item of response.targets) {
      if (innerTargetMatchesScope(this.scope, item)) {
        targets.push(mapTargetToOuter(this.scope, item));
      } else {
        dropped = true;
      }
    }
    return { targets, complete: response.complete === true && !dropped };
  }

  async inspect(nativeId: string): Promise<LinkCheck> {
    if (!isNonEmptyString(nativeId)) return { status: "unknown" };
    try {
      const response = await this.callRpc("inspect", { scope: this.innerScope(), nativeId });
      return this.validateCheck(response, nativeId);
    } catch {
      return { status: "unknown" };
    }
  }

  private validateCheck(value: unknown, requestedNativeId: string): LinkCheck {
    if (!isRecord(value) || typeof value.status !== "string") return { status: "unknown" };
    if (value.status === "ready") {
      const target = value.target;
      if (!isRecord(target)) return { status: "unknown" };
      const identityMatches = target.deviceId === INNER_DEVICE_ID
        && target.app === this.scope.app
        && target.profileId === this.scope.profileId
        && target.workspace === this.scope.workspace
        && target.nativeId === requestedNativeId;
      if (!identityMatches) return { status: "mismatch" };
      if (!innerTargetMatchesScope(this.scope, target)) return { status: "unknown" };
      return { status: "ready", target: mapTargetToOuter(this.scope, target) };
    }
    if (CHECK_STATUSES.has(value.status)) {
      return { status: value.status as Exclude<LinkCheck["status"], "ready"> };
    }
    return { status: "unknown" };
  }

  async create(
    input: { title: string; requestId: string; model?: string },
    authorizeCreate?: () => boolean,
  ): Promise<LinkTarget> {
    // Last local check immediately before the create RPC leaves this process. The callback is
    // never serialized into the RPC payload; once callRpc is invoked the request is submitted.
    if (!dispatchAuthorized(authorizeCreate)) throw createPreSubmitRefusal();
    let response: unknown;
    try {
      response = await this.callRpc("create", { scope: this.innerScope(), input });
    } catch (error) {
      if (isRecord(error) && (error.preSubmit === true || error.code === "AUTHORIZATION_UNVERIFIED")) {
        throw submittedCreateFailure(error);
      }
      throw error;
    }
    if (!isRecord(response)) {
      throw codedError("BRIDGE_INVALID_RESPONSE", "远端创建响应格式不合法");
    }
    if (!hasInnerTargetScope(this.scope, response)) {
      throw codedError("BRIDGE_SCOPE_MISMATCH", "远端目标身份与当前范围不一致");
    }
    if (!isNonEmptyString(response.nativeId) || typeof response.title !== "string") {
      throw codedError("BRIDGE_INVALID_RESPONSE", "远端创建响应格式不合法");
    }
    return mapTargetToOuter(this.scope, response as unknown as LinkTarget);
  }

  async send(input: {
    target: LinkTarget;
    requestId: string;
    text: string;
    history: LinkTurn[];
    notes: string[];
    model?: string;
  }, authorizeDispatch?: () => boolean): Promise<LinkResult> {
    if (!isRecord(input)) return { status: "rejected", reason: "invalid-input" };
    const target = input.target;
    if (!outerTargetMatchesScope(this.scope, target)) {
      return { status: "rejected", reason: "scope-mismatch" };
    }
    if (!isNonEmptyString(input.requestId)) return { status: "rejected", reason: "invalid-input" };
    if (typeof input.text !== "string") return { status: "rejected", reason: "invalid-input" };
    if (!Array.isArray(input.history) || !Array.isArray(input.notes)) {
      return { status: "rejected", reason: "invalid-input" };
    }
    if (input.notes.some((note) => typeof note !== "string")) {
      return { status: "rejected", reason: "invalid-input" };
    }
    if (input.history.some((turn) => !isRecord(turn)
      || (turn.role !== "user" && turn.role !== "assistant")
      || typeof turn.text !== "string"
      || typeof turn.eventId !== "string")) {
      return { status: "rejected", reason: "invalid-input" };
    }
    if (input.model !== undefined && typeof input.model !== "string") {
      return { status: "rejected", reason: "invalid-input" };
    }
    const mappedInput: Record<string, unknown> = {
      target: {
        app: this.scope.app,
        deviceId: INNER_DEVICE_ID,
        profileId: this.scope.profileId,
        workspace: this.scope.workspace,
        nativeId: target.nativeId,
        title: target.title,
      },
      requestId: input.requestId,
      text: input.text,
      history: input.history,
      notes: input.notes,
    };
    if (input.model !== undefined) mappedInput.model = input.model;
    // Local-only final check immediately before handing the mapped payload to the trusted
    // tunnel RPC. The callback is never serialized into the request or supplied by the peer.
    if (!dispatchAuthorized(authorizeDispatch)) {
      return { status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" };
    }
    let response: unknown;
    try {
      response = await this.callRpc("send", { scope: this.innerScope(), input: mappedInput });
    } catch {
      return { status: "uncertain", reason: "RESULT_UNKNOWN" };
    }
    if (!isLinkResult(response)) {
      return { status: "uncertain", reason: "RESULT_UNKNOWN" };
    }
    return response;
  }

  async observe(nativeId: string): Promise<LinkTurn[]> {
    if (this.capabilities.observe !== true) throw new Error("远端驱动未声明可观察能力");
    if (!isNonEmptyString(nativeId)) throw new RangeError("目标标识不能为空");
    const response = await this.callRpc("observe", { scope: this.innerScope(), nativeId });
    if (!Array.isArray(response) || !response.every(isLinkTurn)) {
      throw codedError("BRIDGE_INVALID_RESPONSE", "远端观察响应格式不合法");
    }
    return response as LinkTurn[];
  }

  close(): Promise<void> {
    if (!this.closePromise) this.closePromise = Promise.resolve();
    return this.closePromise;
  }
}

/** Creates the local LinkDriver proxy for one verified remote DSH scope. */
export function createRemoteTunnelDshDriver(options: RemoteTunnelDshDriverOptions): LinkDriver {
  if (!isRecord(options) || !isRecord(options.scope)) throw new RangeError("远端隧道驱动参数缺失");
  const scope = options.scope;
  if (
    scope.app !== "dsh"
    || !isNonEmptyString(scope.deviceId)
    || scope.deviceId.trim() === INNER_DEVICE_ID
    || !isNonEmptyString(scope.profileId)
    || !isNonEmptyString(scope.workspace)
  ) {
    throw new RangeError("远端隧道驱动 scope 必须是有效的远端设备身份");
  }
  if (!isRecord(options.capabilities) || !isRecord(options.capabilities.tiers)) {
    throw new RangeError("远端隧道驱动参数不完整");
  }
  if (typeof options.callRpc !== "function") throw new RangeError("远端隧道驱动缺少调用函数");
  if (!isNonEmptyString(options.fingerprint)) {
    throw new RangeError("远端隧道驱动缺少程序/配置域摘要");
  }
  return new RemoteTunnelDshDriverImpl(options);
}
