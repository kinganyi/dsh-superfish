/**
 * Owner-panel read-only client for `GET /superfish/api/companion/session-alerts`.
 *
 * The response is re-normalized through the shared whitelist DTO so a faulty or unexpected
 * payload can never reach the renderer as arbitrary fields. There is no write endpoint here:
 * the panel only opens a session; answering/approving stays in DSH's own UI.
 */
import { fetchSuperfish, type FetchResult } from "../api.ts";
import {
  normalizeSessionAlertViews,
  type SessionAlertView,
  type SessionAlertViewKind,
} from "../../domain/session-alert-view.ts";

export type { SessionAlertView, SessionAlertViewKind } from "../../domain/session-alert-view.ts";

export const SESSION_ALERTS_PATH = "/companion/session-alerts";

export async function fetchSessionAlerts(): Promise<FetchResult<readonly SessionAlertView[]>> {
  const result = await fetchSuperfish<unknown>(SESSION_ALERTS_PATH, { timeoutMs: 15_000 });
  if (!result.ok) return result;
  return { ...result, data: normalizeSessionAlertViews(result.data) };
}
