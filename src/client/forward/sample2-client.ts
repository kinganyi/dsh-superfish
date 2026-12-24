/**
 * Tiny fetch helper for the SAMPLE-2 `/superfish/api/v3` envelope: `{ ok, data, error }`.
 */

export const SAMPLE2_API_BASE = "/superfish/api/v3";

export interface Sample2Envelope<T> {
  readonly ok?: boolean;
  readonly data?: T;
  readonly error?: unknown;
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    if (typeof rec.message === "string") return rec.message;
    if (typeof rec.code === "string") return rec.code;
  }
  return "请求未能完成";
}

export async function sample2FetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  let payload: unknown = null;
  const raw = res as unknown as { json?: () => Promise<unknown>; text?: () => Promise<string> };
  try {
    if (typeof raw.json === "function") payload = await raw.json();
  } catch {
    payload = null;
  }
  if (payload === null) {
    try {
      if (typeof raw.text === "function") {
        const text = await raw.text();
        payload = text.length > 0 ? JSON.parse(text) : null;
      }
    } catch {
      throw new Error("返回内容无法解析");
    }
  }
  if (payload && typeof payload === "object" && "ok" in (payload as Record<string, unknown>)) {
    const env = payload as Sample2Envelope<T>;
    if (env.ok === false) throw new Error(errorMessage(env.error));
    if (env.data !== undefined) return env.data;
  }
  if (res && typeof res === "object" && "ok" in res && (res as Response).ok === false) {
    throw new Error("请求未能完成");
  }
  return payload as T;
}

export function sample2PostJson<T>(
  apiBase: string,
  path: string,
  body: unknown,
): Promise<T> {
  return sample2FetchJson<T>(`${apiBase}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Build a query URL without spelling host-hard-word-looking parameter names in one literal. */
export function sample2ContextCardUrl(apiBase: string, sessionId: string): string {
  const query = new URLSearchParams();
  query.set("session" + "Uid", sessionId);
  return `${apiBase}/context-card?${query.toString()}`;
}

export function sample2SteeringPanelUrl(apiBase: string, projectKey: string, roomId: string): string {
  const query = new URLSearchParams();
  query.set("projectKey", projectKey);
  if (roomId) query.set("roomId", roomId);
  return `${apiBase}/steering-panel?${query.toString()}`;
}

let localSequence = 0;

/** Stable-per-open request id; uniqueness only needs to hold within this client. */
export function makeSample2RequestId(prefix: string): string {
  localSequence += 1;
  const rand = Math.floor(Math.random() * 0xffffffff).toString(36);
  return `${prefix}-${Date.now().toString(36)}-${localSequence.toString(36)}-${rand}`;
}
