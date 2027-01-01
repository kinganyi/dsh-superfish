/**
 * Host-injected local ports for the WorkBuddy / ZCode local-link channels.
 *
 * The concrete factories live in their own modules and are injected explicitly through
 * `AgentLinkHostAssemblyOptions.localPorts`. This module deliberately owns only the frozen
 * protocol types and the pure validation / diagnostic helpers shared by the host assembly:
 *
 *   - A `LocalEntry` is trusted handshake evidence for exactly one local workspace. Its
 *     `profileId`, `fingerprint` and `capabilities` are never derived or upgraded here.
 *   - `current(workspace)` is a synchronous, side-effect-free query. The host may call it
 *     before every submission, but must never call `probe()` outside an explicit user probe.
 *   - `open(scope, expectedFingerprint)` receives the already canonical host scope; the host
 *     verifies the returned driver scope/capabilities against the exact same evidence.
 *   - Failure diagnostics may carry a concise Chinese reason supplied by the port, but raw
 *     stacks, causes and technical exception messages are never forwarded to the UI.
 */
import type {
  LinkCapabilities,
  LinkDriver,
  LinkEvidence,
  LinkScope,
  LinkTier,
} from "../../shared/agent-link.ts";
import { isTrustedLinkFingerprint } from "../agent-link-runtime.ts";

export const LOCAL_PORT_APPS = ["workbuddy", "zcode"] as const;
export type LocalPortApp = (typeof LOCAL_PORT_APPS)[number];

/** Frozen local-port contract (`control/local2-ports.md`). */
export interface LocalEntry {
  profileId: string;
  fingerprint: string;
  capabilities: LinkCapabilities;
  detail: string;
}

/** Frozen local-port contract (`control/local2-ports.md`). */
export interface LocalPort {
  probe(workspace: string): Promise<LocalEntry | null>;
  current(workspace: string): LocalEntry | null;
  /**
   * Read-only identity evidence (configured domain + fingerprint) for an already-paired
   * workspace. Non-null does NOT mean ready/waiting: hosts may use it only to verify the
   * identity of an existing binding while `current` is null. Probe, unbound listing, open and
   * verified-state validity must continue to require `current`.
   */
  readIdentity?(workspace: string): LocalEntry | null;
  /**
   * WorkBuddy-only host-trusted pairing entry. Implemented by the concrete port; the host
   * invokes it only for the real source session's canonical workspace and never derives a
   * pairing code from status/detail/reason strings.
   */
  workbuddyInvite?(workspace: string): Promise<{ code: string; expiresAt: number }>;
  open(scope: LinkScope, expectedFingerprint: string): Promise<LinkDriver | null>;
  close(): Promise<void>;
}

export type LocalEntryInspection =
  | { readonly ok: true; readonly entry: LocalEntry }
  | { readonly ok: false; readonly reason: string };

const LOCAL_PORT_TIERS: readonly LinkTier[] = ["sidebar", "background", "task", "connector"];
const LOCAL_PORT_EVIDENCE: ReadonlySet<string> = new Set([
  "available",
  "unsupported",
  "unknown",
  "offline",
  "auth",
  "setup",
]);
const MAX_LOCAL_DETAIL_LENGTH = 500;
const MAX_LOCAL_PORTS = new Set<string>(LOCAL_PORT_APPS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isLocalPortApp(value: unknown): value is LocalPortApp {
  return typeof value === "string" && MAX_LOCAL_PORTS.has(value);
}

/** Strict snapshot of the LinkCapabilities shape; malformed evidence becomes `unknown`. */
export function snapshotLocalCapabilities(raw: unknown): LinkCapabilities | null {
  if (!isRecord(raw) || !isRecord(raw.tiers)) return null;
  for (const key of ["create", "resume", "context", "observe"] as const) {
    if (typeof raw[key] !== "boolean") return null;
  }
  const tiersRaw = raw.tiers;
  const tiers = {} as Record<LinkTier, LinkEvidence>;
  for (const tier of LOCAL_PORT_TIERS) {
    const value = tiersRaw[tier];
    tiers[tier] = typeof value === "string" && LOCAL_PORT_EVIDENCE.has(value)
      ? (value as LinkEvidence)
      : "unknown";
  }
  const capabilities: LinkCapabilities = {
    tiers,
    create: raw.create as boolean,
    resume: raw.resume as boolean,
    context: raw.context as boolean,
    observe: raw.observe as boolean,
  };
  if (Array.isArray(raw.models) && raw.models.every((model) => typeof model === "string")) {
    capabilities.models = [...(raw.models as string[])];
  }
  return capabilities;
}

/** Whether any capability tier is actually claimed available. */
export function hasAvailableLocalCapability(capabilities: LinkCapabilities): boolean {
  return LOCAL_PORT_TIERS.some((tier) => capabilities.tiers[tier] === "available");
}

/** Structural equality used to keep the opened driver's capabilities identical to probe evidence. */
export function sameLocalCapabilities(left: LinkCapabilities, right: LinkCapabilities): boolean {
  if (
    left.create !== right.create
    || left.resume !== right.resume
    || left.context !== right.context
    || left.observe !== right.observe
  ) return false;
  for (const tier of LOCAL_PORT_TIERS) {
    if (left.tiers[tier] !== right.tiers[tier]) return false;
  }
  const leftModels = left.models;
  const rightModels = right.models;
  if (leftModels === undefined || rightModels === undefined) {
    return leftModels === rightModels;
  }
  if (leftModels.length !== rightModels.length) return false;
  return leftModels.every((model, index) => model === rightModels[index]);
}

function cleanDetail(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  return firstLine
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_LOCAL_DETAIL_LENGTH);
}

function isSafeLocalProfileId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 512
    && /^[\x21-\x7e]+$/.test(value)
    && /[A-Za-z0-9]/.test(value);
}

/**
 * Validate one port-produced entry without inventing or upgrading any evidence.
 * The returned snapshot is independent of the mutable object owned by the port.
 */
function inspectLocalEntryShape(raw: unknown, requireAvailable: boolean): LocalEntryInspection {
  try {
    if (!isRecord(raw)) return { ok: false, reason: "握手结果不是有效对象。" };
    const profileId = raw.profileId;
    if (!isSafeLocalProfileId(profileId)) {
      return { ok: false, reason: "缺少有效的配置域标识（profileId）。" };
    }
    const fingerprint = raw.fingerprint;
    if (!isTrustedLinkFingerprint(fingerprint)) {
      return { ok: false, reason: "缺少有效的程序/配置域摘要（fingerprint）。" };
    }
    const capabilities = snapshotLocalCapabilities(raw.capabilities);
    if (capabilities === null) {
      return { ok: false, reason: "缺少有效的能力描述（capabilities）。" };
    }
    if (requireAvailable && !hasAvailableLocalCapability(capabilities)) {
      return { ok: false, reason: "未声明任何可用能力档位，不能标记为已通过。" };
    }
    return {
      ok: true,
      entry: {
        profileId,
        fingerprint,
        capabilities,
        detail: cleanDetail(raw.detail),
      },
    };
  } catch {
    return { ok: false, reason: "握手结果读取失败。" };
  }
}

export function inspectLocalEntry(raw: unknown): LocalEntryInspection {
  return inspectLocalEntryShape(raw, true);
}

export function sanitizeLocalEntry(raw: unknown): LocalEntry | null {
  const inspected = inspectLocalEntry(raw);
  return inspected.ok ? inspected.entry : null;
}

/**
 * Identity-only snapshot: same shape as a proof, but capability availability is not required
 * because identity evidence alone never establishes readiness.
 */
export function inspectLocalIdentity(raw: unknown): LocalEntryInspection {
  return inspectLocalEntryShape(raw, false);
}

export function sanitizeLocalIdentity(raw: unknown): LocalEntry | null {
  const inspected = inspectLocalIdentity(raw);
  return inspected.ok ? inspected.entry : null;
}

/**
 * Exact product / tool names that may remain readable in a port-supplied Chinese diagnostic.
 * Only these bounded, case-sensitive tokens are exempt from token redaction. Anything attached
 * to a name (e.g. a suffix, separator, underscore continuation or extra characters) is not a
 * whitelist match and is redacted as a whole token.
 */
const LOCAL_PORT_MESSAGE_WHITELIST = [
  "WorkBuddy",
  "SuperFish",
  "ZCode",
  "Node",
  "workbuddy_pair",
  "workbuddy_claim",
  "workbuddy_reply",
  "workbuddy_status",
] as const;
const LOCAL_PORT_MESSAGE_WHITELIST_SENTINELS = [
  "\uE000",
  "\uE001",
  "\uE002",
  "\uE003",
  "\uE004",
  "\uE005",
  "\uE006",
  "\uE007",
] as const;

function protectLocalPortMessageWhitelist(text: string): string {
  let protectedText = text;
  LOCAL_PORT_MESSAGE_WHITELIST.forEach((name, index) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const bounded = new RegExp(
      `(?<![A-Za-z0-9_+/=-])${escaped}(?![A-Za-z0-9_+/=-])`,
      "g",
    );
    protectedText = protectedText.replace(bounded, LOCAL_PORT_MESSAGE_WHITELIST_SENTINELS[index]!);
  });
  return protectedText;
}

function restoreLocalPortMessageWhitelist(text: string): string {
  let restoredText = text;
  LOCAL_PORT_MESSAGE_WHITELIST.forEach((name, index) => {
    restoredText = restoredText.split(LOCAL_PORT_MESSAGE_WHITELIST_SENTINELS[index]!).join(name);
  });
  return restoredText;
}

/** Remove token-like / one-time-code-like fragments from a port-supplied diagnostic. */
function redactLocalPortMessage(text: string): string {
  let redacted = text
    .replace(/(?:https?:\/\/|www\.)\S+/gi, "[链接已隐藏]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[联系方式已隐藏]");
  // Links and e-mail addresses are hidden first so a whitelisted name inside either cannot
  // survive as readable text. Then exact bounded product/tool names are shielded while all
  // remaining code/token-shaped fragments are redacted.
  redacted = protectLocalPortMessageWhitelist(redacted);
  redacted = redacted
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9]{2,}(?:-[A-Za-z0-9]{2,})+(?![A-Za-z0-9_-])/g, "[已隐藏]")
    .replace(/(?<![A-Za-z0-9_-])[A-Z0-9]{4,}(?![A-Za-z0-9_-])/g, "[已隐藏]")
    .replace(/(?<![A-Za-z0-9])[A-Za-z0-9]{0,}[0-9][A-Za-z0-9]{2,}(?![A-Za-z0-9])/g, "[已隐藏]")
    .replace(/(?<![A-Za-z0-9_+/=-])[A-Za-z0-9_+/=-]{6,}(?![A-Za-z0-9_+/=-])/g, "[已隐藏]")
    .replace(/(?<!\d)\d{4,}(?!\d)/g, "[已隐藏]")
    .replace(/\s+/g, " ")
    .trim();
  return restoreLocalPortMessageWhitelist(redacted);
}

/**
 * Turn a port failure into a single-line Chinese diagnostic. Raw exception messages that do not
 * look like concise Chinese user-facing reasons are replaced by the caller's fallback, so
 * stacks, causes and technical exceptions never reach catalog details. Code-like fragments
 * (including any one-time pairing code) are redacted before the message can leave the host.
 */
export function safeLocalPortFailureReason(error: unknown, fallback: string): string {
  const safeFallback = cleanDetail(fallback) || "本机连接通道操作失败，请重试。";
  try {
    let message: unknown;
    if (error instanceof Error) {
      message = error.message;
    } else if (isRecord(error)) {
      message = error.message;
    }
    if (typeof message !== "string") return safeFallback;
    const firstLine = message.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
    const cleaned = firstLine
      .replace(/^(?:Error|TypeError|RangeError|SyntaxError|URIError|EvalError):\s*/i, "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length === 0 || cleaned.length > MAX_LOCAL_DETAIL_LENGTH) return safeFallback;
    // Only concise Chinese diagnostics are intended for users. Technical exception messages
    // (including stack-like English frames) fall back to a fixed copy.
    if (!/[\u3400-\u9fff]/.test(cleaned)) return safeFallback;
    if (/\bat\s+\S+\s*\(/.test(cleaned)) return safeFallback;
    if (/\((?:\/|[A-Za-z]:\\|\\\\).*?:\d+/.test(cleaned)) return safeFallback;
    const redacted = redactLocalPortMessage(cleaned);
    return /[\u3400-\u9fff]/.test(redacted) ? redacted : safeFallback;
  } catch {
    return safeFallback;
  }
}
