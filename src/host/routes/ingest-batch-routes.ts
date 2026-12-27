import type { IngestBatchService } from "../../app/ingest-batch/ingest-batch-service.ts";
import {
  IngestError, isId, isIds, validInput,
  type CreatePreviewRun, type IngestBatchLedger, type CommitSelection,
} from "../../storage/ingest-batch-ledger.ts";

const prefix = "/superfish/api/v3/ingest-batches/";
const writes = new Set(["create-preview", "confirm-scope", "candidates", "selection", "pause", "ack-chunk", "resume", "commit", "revoke"]);
interface Request { method: string; path: string; body?: unknown; isOwner: boolean }
function failure(code: string, status = code === "INVALID_INPUT" || code === "EMPTY_SELECTION" ? 400 : 409) {
  return { status, body: { ok: false, code } };
}
function reply<T extends { ok: true } | { ok: false; code: string }>(body: T) {
  return { status: body.ok ? 200 : failure(body.code).status, body };
}
function visible(params: URLSearchParams, key: string) {
  return params.has(key) ? params.getAll(key).filter((v) => v !== "") : undefined;
}
function auditFields(input: Record<string, unknown>) {
  validInput([input.actor, input.onBehalfOf, input.recordedBy, input.delegationRef].every(isId));
}

/** isOwner must be supplied by the authenticated host, never derived from the request body. */
export function createIngestBatchRouter({ ledger, service }: { ledger: IngestBatchLedger; service: IngestBatchService }) {
  return async (req: Request) => {
    if (req.isOwner !== true) return failure("OWNER_REQUIRED", 403);
    try {
      const [path, query] = req.path.split("?", 2);
      if (!path.startsWith(prefix)) return failure("NOT_FOUND", 404);
      const action = path.slice(prefix.length);
      if (action === "review" && req.method === "GET") {
        const params = new URLSearchParams(query);
        const runId = params.get("runId");
        validInput(isId(runId));
        const review = service.getReviewSummary(runId, {
          visibleMaterialIds: visible(params, "visibleMaterialIds"), visibleMemoryIds: visible(params, "visibleMemoryIds"),
        });
        return { status: 200, body: { ok: true, ...review, previewFiles: ledger.getPreviewFiles(runId) } };
      }
      if (!writes.has(action) || req.method !== "POST") return failure("NOT_FOUND", 404);
      validInput(req.body && typeof req.body === "object" && !Array.isArray(req.body));
      const body = req.body as Record<string, unknown>;
      const { runId, kind, batchToken } = body;
      validInput(isId(runId));
      if (action === "create-preview") {
        auditFields(body);
        // The ledger validates the input fields. Never import caller-supplied timestamps or run state.
        const run = ledger.createPreviewRun({ ...(body as unknown as CreatePreviewRun), now: undefined });
        return { status: 200, body: { ok: true, run } };
      }
      const run = ledger.getRun(runId);
      auditFields({ ...run });
      switch (action) {
        case "confirm-scope":
          validInput(body.expectedRevision === undefined || Number.isSafeInteger(body.expectedRevision));
          return reply(ledger.confirmScope(runId, { expectedRevision: body.expectedRevision as number | undefined }));
        case "candidates":
          validInput(Array.isArray(body.items));
          return reply(ledger.upsertCandidates(runId, body.items));
        case "selection": {
          validInput(kind === "material" || kind === "memory");
          if (body.candidateIds !== undefined) {
            validInput(isIds(body.candidateIds) && typeof body.select === "boolean");
            return reply(ledger.toggleVisibleSelection(runId, { kind, candidateIds: body.candidateIds, select: body.select }));
          }
          validInput(isIds(body.selectIds) && isIds(body.deselectIds));
          return reply(ledger.setSelection(runId, { kind, selectIds: body.selectIds, deselectIds: body.deselectIds }));
        }
        case "pause": return reply(service.requestPause(runId));
        case "ack-chunk": return reply(service.acknowledgeChunkSettled(runId));
        case "resume":
          validInput(body.newBudgetCapTokens === undefined || typeof body.newBudgetCapTokens === "number");
          return reply(service.resumeRun(runId, { newBudgetCapTokens: body.newBudgetCapTokens }));
        case "commit": {
          // Direct/demo routers have no formal write ports: fail closed BEFORE any reservation or receipt.
          if (!service.formalPortsConfigured()) return { status: 503, body: { ok: false, code: "FORMAL_PORTS_UNAVAILABLE" } };
          // No count, predicate or preview object can stand in for the two exact ID sets.
          validInput(Object.keys(body).every((key) => ["runId", "batchToken", "selectedMaterialIds", "selectedMemoryIds"].includes(key)));
          validInput(batchToken === undefined || isId(batchToken));
          let expectedSelection: CommitSelection | undefined;
          if (body.selectedMaterialIds !== undefined || body.selectedMemoryIds !== undefined) {
            validInput(isIds(body.selectedMaterialIds) && isIds(body.selectedMemoryIds));
            if (!body.selectedMaterialIds.length && !body.selectedMemoryIds.length) return failure("EMPTY_SELECTION");
            expectedSelection = { selectedMaterialIds: body.selectedMaterialIds, selectedMemoryIds: body.selectedMemoryIds };
          }
          const result = await service.commitSelected(runId, { batchToken, expectedSelection });
          if (!result.ok && "failures" in result) {
            const missingPorts = service.missingPorts(result.failures.some(f => f.port === "commitMaterial"),
              result.failures.some(f => f.port === "commitMemory"));
            return { status: missingPorts.length ? 503 : 409, body: { ...result, missingPorts } };
          }
          return reply(result);
        }
        case "revoke": {
          if (!service.formalPortsConfigured()) return { status: 503, body: { ok: false, code: "FORMAL_PORTS_UNAVAILABLE" } };
          validInput(isId(batchToken) && (body.reason === undefined || typeof body.reason === "string"));
          const outcome = await service.revokeBatch(runId, { batchToken, actor: run.actor, reason: body.reason });
          // Legacy previews acknowledge a ledger operation over HTTP; the body still reports no downstream removal.
          if (outcome.mode === "ledger_only" && outcome.ledgerOnlyRefIds.length) return { status: 200, body: outcome };
          return reply(outcome);
        }
        default: return failure("NOT_FOUND", 404);
      }
    } catch (error) {
      if (error instanceof IngestError) return failure(error.code);
      return { status: 500, body: { ok: false, code: "INTERNAL_ERROR", message: "暂时无法处理这批资料，请稍后重试。" } };
    }
  };
}
