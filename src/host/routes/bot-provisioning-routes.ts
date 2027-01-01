/**
 * Sample 2 Backend — Quick-create 3-field partner routes.
 *
 *   POST /bots/quick-create         (requireOwner) -> QuickCreateSagaResult data
 *   GET  /bots/quick-create-status?clientRequestId=... -> QuickCreateSagaResult data
 */
import type { QuickCreateOutcome, Sample2BotProvisioningService } from "../../storage/bot-provisioning-store.ts";
import { sample2Error, sample2Ok, sample2OwnerRequired, sample2StatusForCode, type Sample2ApiRequest, type Sample2ApiResult } from "./runtime-options-routes.ts";

function fromQuickCreateOutcome(outcome: QuickCreateOutcome): Sample2ApiResult {
  if (outcome.ok) return sample2Ok(outcome.data);
  return sample2Error(sample2StatusForCode(outcome.code), outcome.code, outcome.message);
}

export function handleBotProvisioningRoutes(
  req: Sample2ApiRequest,
  service: Sample2BotProvisioningService,
): Sample2ApiResult | null {
  if (req.method === "POST" && req.path === "/bots/quick-create") {
    if (!req.isOwner) return sample2OwnerRequired();
    return fromQuickCreateOutcome(service.create(req.body ?? {}));
  }
  if (req.method === "GET" && req.path === "/bots/quick-create-status") {
    const clientRequestId = (req.search.get("clientRequestId") ?? "").trim();
    return fromQuickCreateOutcome(service.status(clientRequestId));
  }
  return null;
}
