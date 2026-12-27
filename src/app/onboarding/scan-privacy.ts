import { redactMetaString } from "../../domain/redact.ts";
import type { OnboardingSessionSummary } from "../../domain/onboarding/types.ts";

const marker = "〔已脱敏:credential〕";
export function sanitizeScanText(value: string) {
  // Also cover short local assignments and opaque tokens not covered by corpus heuristics.
  const local = value.replace(/(?:密码|口令|密钥|凭据|令牌|私钥|password|passwd|pwd|passphrase|token|secret(?:[ _-]?key)?|(?:api|access)[ _-]?key)["']?\s*[=:：是为]\s*(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|“[^”]*(?:”|$)|(?:Bearer\s+)?[^\s,，。;；}]+)/gi, marker)
    .replace(/\bBearer\s+[\w.~+/=-]+|(?:gh[pousr]_|github_pat_|fsh_|sk-)[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+/gi, marker)
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, v => /^[a-f\d]{32,}$/i.test(v) || new Set(v).size >= 12 ? marker : v);
  return redactMetaString(local, 0);
}

export function safeSessionId(id: unknown): id is string {
  return typeof id === "string" && !id.startsWith("unverified-") && /^[\p{L}\d][\p{L}\d_.-]{0,127}$/u.test(id) &&
    (/^(?:session-)?[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id) || sanitizeScanText(id) === id);
}

export function cleanDisplay<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (key, v) => {
    if (typeof v !== "string") return v;
    if (key === "sessionId") return safeSessionId(v) ? v : "";
    if ((key === "draftId" || key === "id") && /^draft_[a-f\d]{24}(?:_main)?$/i.test(v)) return v;
    return sanitizeScanText(v);
  })) as T;
}

export function cleanSessions(rows: OnboardingSessionSummary[]) {
  const ids = new Set<string>();
  return cleanDisplay(rows).filter(row => {
    if (!row?.sessionId || ids.has(row.sessionId)) return false;
    ids.add(row.sessionId);
    return true;
  });
}
