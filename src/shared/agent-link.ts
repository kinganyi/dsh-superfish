/** Device-scoped target contracts. Only trusted host adapters produce capability and identity evidence. */
export type LinkApp = 'dsh' | 'chatgpt' | 'codex' | 'antigravity' | 'workbuddy' | 'zcode';
export type LinkTier = 'sidebar' | 'background' | 'task' | 'connector';
export type LinkMode = 'self' | 'command' | 'direct';
export type LinkEvidence = 'available' | 'unsupported' | 'unknown' | 'offline' | 'auth' | 'setup';
export interface LinkScope { app: LinkApp; deviceId: string; profileId: string; workspace: string }
export interface LinkTarget extends LinkScope { nativeId: string; title: string }
export interface LinkCapabilities {
  tiers: Record<LinkTier, LinkEvidence>;
  create: boolean; resume: boolean; context: boolean; observe: boolean; models?: string[];
}
export interface LinkDiscovery {
  app: LinkApp; installed: boolean | null; executable: string | null; dataDir: string | null;
  detail: string; version?: string; indexPath?: string; databasePath?: string;
}
export interface LinkTurn { role: 'user' | 'assistant'; text: string; eventId: string }
export type LinkCheck = { status: 'ready'; target: LinkTarget } | {
  status: 'deleted' | 'archived' | 'busy' | 'auth' | 'offline' | 'mismatch' | 'unknown' | 'unsupported';
};
export interface LinkResult {
  status: 'completed' | 'accepted' | 'uncertain' | 'rejected';
  reply?: string; eventId?: string; reason?: string;
}
/**
 * Error shape a driver throws only when it refused a create BEFORE submitting anything to the
 * native target. Callers may settle it as a definite rejection; any other create failure must
 * still be treated as an uncertain submitted attempt.
 */
export interface LinkCreateRefusal extends Error {
  readonly code: 'AUTHORIZATION_UNVERIFIED';
  readonly preSubmit: true;
  readonly sent: false;
}
/** Bound to one verified scope. A list miss never proves deletion. Context is separate from user input. */
export interface LinkDriver {
  scope: LinkScope; capabilities: LinkCapabilities;
  list(query: string): Promise<{ targets: LinkTarget[]; complete: boolean }>;
  inspect(nativeId: string): Promise<LinkCheck>;
  /**
   * Create one target. The optional second argument is a local, in-process, synchronous
   * re-authorization fence re-checked after the driver's own async waits and immediately
   * before the actual host submission. It must stay out of `input`, persisted records, logs
   * and cross-device payloads; only literal `true` permits creation. A refusal before
   * submission rejects with {@link LinkCreateRefusal}; once submitted, every failure keeps
   * its ordinary error/uncertain shape so callers never mistake it for unsent.
   */
  create(
    input: { title: string; requestId: string; model?: string },
    authorizeCreate?: () => boolean,
  ): Promise<LinkTarget>;
  /**
   * Deliver one turn. The optional second argument is a local, in-process, synchronous
   * re-authorization fence: the driver must keep it out of `input`, persisted records, logs
   * and cross-device payloads, and only literal `true` permits delivery or context use.
   */
  send(
    input: { target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[]; model?: string },
    authorizeDispatch?: () => boolean,
  ): Promise<LinkResult>;
  observe?(nativeId: string): Promise<LinkTurn[]>;
  close?(): Promise<void>;
}
export interface LinkBinding extends LinkScope {
  sessionUid: string; generation: number; title: string; nativeId: string | null;
  tier: LinkTier; mode: LinkMode; model?: string; keepContext: boolean; status: string;
}

/**
 * Official-account assurance for one external target. Program/configuration-domain
 * verification (the existing scope/fingerprint checks) is separate and never upgrades
 * an unverified official account.
 */
export type LinkAccountAssurance = 'verified' | 'unverified' | 'not-applicable' | 'unsupported';

export interface LinkAccountCandidate {
  readonly source: string;
  readonly enabled: false;
  readonly reason: string;
}

export interface LinkAccountAssuranceInfo {
  readonly level: LinkAccountAssurance;
  readonly label: string;
  readonly detail: string;
  readonly warning?: string;
  readonly candidate?: LinkAccountCandidate;
}

const UNVERIFIED_ACP_DETAIL = '无公开只读账号身份接口；无法确认当前登录账号或自动检测同目录换号。';
const UNVERIFIED_ACP_WARNING =
  '官方账号未核：SuperFish 只核验了程序、配置域与工作区，不能确认该应用当前登录账号，也不能自动检测同目录换号。'
  + '请先在目标应用中核对当前账号与目标会话归属；换号后需手动解除并重新绑定，SuperFish 不会自动重绑或重建。';

export const LINK_ACCOUNT_ASSURANCE: Readonly<Record<LinkApp, LinkAccountAssuranceInfo>> = {
  dsh: {
    level: 'not-applicable',
    label: '不适用',
    detail: '本机 DeepSeek Harness 宿主，不是外部应用账号绑定。',
  },
  chatgpt: {
    level: 'unsupported',
    label: '不支持',
    detail: '普通 ChatGPT 桌面聊天无公开第三方控制接口。',
  },
  codex: {
    level: 'verified',
    label: '已核',
    detail: '由 ChatGPT·包内 Codex 驱动返回的稳定账号摘要确认。',
  },
  antigravity: {
    level: 'unverified',
    label: '未核',
    detail: UNVERIFIED_ACP_DETAIL,
    warning: UNVERIFIED_ACP_WARNING,
  },
  workbuddy: {
    level: 'unverified',
    label: '未核',
    detail: UNVERIFIED_ACP_DETAIL + '候选接口未启用（仅 CodeBuddy Code CLI 文档，桌面映射未证）。',
    warning: UNVERIFIED_ACP_WARNING + '候选接口未启用（仅 CodeBuddy Code CLI 文档，桌面映射未证）。',
    candidate: {
      source: 'CodeBuddy Code CLI ACP authenticate._meta["codebuddy.ai/userinfo"].userId',
      enabled: false,
      reason: 'WorkBuddy 桌面登录态映射未证；不调用 authenticate，不接收或绑定 userId。',
    },
  },
  zcode: {
    level: 'unverified',
    label: '未核',
    detail: UNVERIFIED_ACP_DETAIL,
    warning: UNVERIFIED_ACP_WARNING,
  },
};

export function linkAccountAssurance(app: LinkApp): LinkAccountAssuranceInfo {
  return LINK_ACCOUNT_ASSURANCE[app];
}

export function linkAccountNeedsConfirmation(app: LinkApp): boolean {
  return LINK_ACCOUNT_ASSURANCE[app].level === 'unverified';
}
