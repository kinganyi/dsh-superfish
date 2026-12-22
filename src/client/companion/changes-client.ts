/**
 * Owner-panel read-only client for `GET /superfish/api/companion/changes?limit=50`.
 *
 * Uses the existing same-origin `fetchSuperfish` transport (owner cookie stays the host's
 * responsibility; no token/localStorage is added here). The response is re-normalized through
 * the shared browser-safe whitelist view and narrowed to `source === "attention"` entries,
 * because memory suggestions and session alerts already have their own Home areas.
 *
 * There is no write endpoint here: the Home attention center only displays text and never
 * confirms, answers, approves, acknowledges or executes `openIntent`.
 */
import { fetchSuperfish, type FetchResult } from "../api.ts";
import {
  filterAttentionChangeViews,
  normalizeCompanionChangePage,
  type CompanionChangeView,
  type CompanionChangeViewOpenIntent,
  type CompanionChangeViewPriority,
  type CompanionChangeViewSource,
} from "../../domain/change-ledger-view.ts";

export type {
  CompanionChangeView,
  CompanionChangeViewOpenIntent,
  CompanionChangeViewPriority,
  CompanionChangeViewSource,
} from "../../domain/change-ledger-view.ts";

export const COMPANION_CHANGES_PATH = "/companion/changes?limit=50";
export const COMPANION_CHANGES_LIMIT = 50;
export const COMPANION_CHANGES_TIMEOUT_MS = 15_000;

/**
 * Fetch the derived owner-only ledger page once and return only the normalized attention
 * entries, in server order. A failed response is passed through as a `FetchResult` failure
 * (callers decide how silently to degrade); malformed successful payloads normalize to `[]`.
 */
export async function fetchAttentionChanges(
  signal?: AbortSignal,
): Promise<FetchResult<readonly CompanionChangeView[]>> {
  const result = await fetchSuperfish<unknown>(COMPANION_CHANGES_PATH, {
    timeoutMs: COMPANION_CHANGES_TIMEOUT_MS,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!result.ok) return result;
  const all = normalizeCompanionChangePage(result.data);
  return { ...result, data: filterAttentionChangeViews(all) };
}
