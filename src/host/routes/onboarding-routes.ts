/**
 * Cold-start A routes: /superfish/api/v3/onboarding/*
 * scan/start + scan/progress, drafts/generate|update|merge, commit, rollback.
 */
import type { RouteContext } from "../route-helpers.ts";
import { readVerifiedOwnerContext } from "../route-helpers.ts";
import type { Sample3Runtime } from "../../app/one-self/runtime.ts";
import { OnboardingError } from "../../app/onboarding/scan-service.ts";

function attributionOf(rctx: RouteContext, suffix: string) {
  const verified = readVerifiedOwnerContext(rctx);
  return {
    actor: verified?.principalId && verified.principalId.trim().length > 0 ? verified.principalId : "owner",
    onBehalfOf: "human:owner",
    recordedBy: "panel:http",
    delegationRef: `owner_panel:${suffix}`,
  };
}

function sendOk(rctx: RouteContext, data: unknown): true {
  rctx.sendJson(200, true, data, null);
  return true;
}

function str(value: unknown): string { return typeof value === "string" ? value : ""; }

export async function tryHandleOnboardingRoute(runtime: Sample3Runtime, rctx: RouteContext): Promise<boolean> {
  const path = rctx.subpath.replace(/\/+$/, "") || "/";
  if (!(path === "/onboarding" || path.startsWith("/onboarding/"))) return false;
  if (!rctx.requireOwner()) return true;
  try {
    if (rctx.method === "GET") {
      if (path === "/onboarding/scan/progress") {
        return sendOk(rctx, runtime.scans.getProgress(str(rctx.sp.get("runId"))));
      }
      if (path === "/onboarding/drafts") {
        return sendOk(rctx, { drafts: runtime.drafts.listDrafts(str(rctx.sp.get("runId"))) });
      }
      return false;
    }
    if (rctx.method !== "POST") return false;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const body = parsed.body;
    switch (path) {
      case "/onboarding/scan/start":
        return sendOk(rctx, await runtime.scans.startScan({ mode: str(body.mode) || "synthetic" }));
      case "/onboarding/drafts/generate":
        return sendOk(rctx, runtime.drafts.generateDrafts({
          runId: str(body.runId), useModel: body.useModel === true, approvedBudget: body.approvedBudget === true,
        }));
      case "/onboarding/drafts/update":
        return sendOk(rctx, runtime.drafts.updateDrafts({ runId: body.runId === undefined ? undefined : str(body.runId), drafts: body.drafts }));
      case "/onboarding/drafts/merge":
        return sendOk(rctx, runtime.drafts.mergeDrafts(str(body.firstId), str(body.secondId)));
      case "/onboarding/commit": {
        const ids = Array.isArray(body.selectedDraftIds) ? (body.selectedDraftIds as string[]) : [];
        return sendOk(rctx, runtime.drafts.commit({ runId: str(body.runId), selectedDraftIds: ids, attribution: attributionOf(rctx, "onboarding_commit") }));
      }
      case "/onboarding/rollback":
        return sendOk(rctx, runtime.drafts.rollback(str(body.batchId), attributionOf(rctx, "onboarding_rollback"),
          body.confirmed === true && !!readVerifiedOwnerContext(rctx)));
      default:
        return false;
    }
  } catch (err) {
    if (err instanceof OnboardingError) {
      rctx.sendJson(err.status, false, null, { code: err.code, message: err.message });
      return true;
    }
    rctx.sendJson(500, false, null, { code: "ONBOARDING_INTERNAL", message: "冷启动服务暂时没有完成这次操作。" });
    return true;
  }
}
