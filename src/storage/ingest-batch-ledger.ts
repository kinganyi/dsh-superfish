import { createHash } from "node:crypto";
import { inImmediateTx, unwrapRawSqliteDb, type SqlDatabase } from "./sqlite-engine.ts";

export type CandidateKind = "material" | "memory";
export type IngestStatus = "scanning" | "preview_ready" | "running" | "pausing" | "paused"
  | "stopped_by_budget" | "ready_for_selection" | "committing" | "committed" | "partially_committed" | "cancelled";
export interface PreviewFile {
  sourceRef: string;
  status: "readable" | "skipped_too_large" | "skipped_excluded" | "needs_redaction";
  reason?: string;
}
interface Preview {
  /** File descriptors from the directory scanner; never raw file contents. */
  previewFiles?: PreviewFile[];
  totalFiles?: number;
  skippedFiles?: number;
}
export interface CreatePreviewRun extends Preview {
  runId: string;
  idempotencyKey: string;
  rootDirs: string[];
  label?: string;
  initialStatus?: "scanning" | "preview_ready";
  budgetCapTokens?: number | null;
  actor: string;
  onBehalfOf: string;
  recordedBy?: string;
  delegationRef: string;
  now?: string;
}
export interface IngestRun {
  runId: string;
  idempotencyKey: string;
  rootDirs: string[];
  label: string | null;
  status: IngestStatus;
  revision: number;
  budgetCapTokens: number | null;
  spentTokens: number;
  totalFiles: number;
  skippedFiles: number;
  processedCount: number;
  scopeHash: string | null;
  stopReason: string | null;
  commitBatchToken: string | null;
  actor: string;
  onBehalfOf: string;
  recordedBy: string;
  delegationRef: string;
  createdAt: string;
  updatedAt: string;
}
export interface CandidateInput {
  candidateId: string;
  kind: CandidateKind;
  title: string;
  sourceRef: string;
  excerptText?: string;
  tags?: string[];
  sensitivityFlags?: string[];
  estTokens?: number;
}
export interface Candidate extends CandidateInput {
  tags: string[];
  sensitivityFlags: string[];
  estTokens: number;
  userSelected: boolean;
  committed: boolean;
}
export interface CommittedItem {
  candidateId: string;
  kind: CandidateKind;
  committedRefId: string;
  contentSha256?: string;
}
export interface SelectionChange { kind: CandidateKind; selectIds: string[]; deselectIds: string[] }
export interface CommitSelection { selectedMaterialIds: string[]; selectedMemoryIds: string[] }
export interface CommitReceipt { committedRefs: CommittedItem[]; failedCandidateIds: string[] }
/** A durable per-item write intent: the stable source key is independent of the candidate/run id. */
export interface CommitIntent {
  intentKey: string;
  candidateId: string;
  kind: CandidateKind;
  sourceRef: string;
  contentSha256: string;
  title?: string;
  text?: string;
}
export interface ProgressChange {
  deltaProcessed?: number;
  deltaTokens?: number;
  status?: IngestStatus;
  stopReason?: string | null;
  expectedRevision?: number;
}

export interface RevokeClaimInfo {
  claim: string;
  actor: string;
  at: number;
  exp: number;
  stage: "claimed" | "acting";
}

export interface RevokeTerminalItem {
  committedRefId: string;
  kind: CandidateKind;
  disposition: "manual_edit" | "content_changed";
}

export interface RevokeClaimResult {
  items: CommittedItem[];
  claimValue: string;
  terminal: RevokeTerminalItem[];
  reclaimedRefIds: string[];
}

export class IngestError extends Error {
  constructor(readonly code: "INVALID_INPUT" | "RUN_NOT_FOUND" | "RUN_STATE_CONFLICT" | "CANDIDATE_ID_CONFLICT"
    | "RUN_ID_CONFLICT" | "BATCH_TOKEN_CONFLICT" | "REVOKE_IN_PROGRESS") { super(code); }
}
export function validInput(condition: unknown): asserts condition {
  if (!condition) throw new IngestError("INVALID_INPUT");
}
export function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}
export function isIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isId);
}
function isKind(value: unknown): value is CandidateKind { return value === "material" || value === "memory"; }
function count(n: number): number { validInput(Number.isSafeInteger(n) && n >= 0); return n; }
const now = () => new Date().toISOString();
const conflict = { ok: false, code: "RUN_STATE_CONFLICT" } as const;

function preview(input: Preview) {
  validInput(input.previewFiles === undefined || Array.isArray(input.previewFiles));
  const files = input.previewFiles?.map((file) => {
    validInput(isId(file?.sourceRef) && ["readable", "skipped_too_large", "skipped_excluded", "needs_redaction"].includes(file.status));
    validInput(file.status === "readable" && file.reason === undefined || isId(file.reason));
    return { sourceRef: file.sourceRef, status: file.status, reason: file.reason };
  });
  const total = count(input.totalFiles ?? files?.length ?? 0);
  const skippedByScan = files?.filter((f) => f.status.startsWith("skipped_")).length;
  const skipped = count(input.skippedFiles ?? skippedByScan ?? 0);
  validInput(skipped <= total && (!files || (files.length === total && skippedByScan === skipped)));
  // Distinguish an explicitly empty manifest (no permissible files) from a counter-only
  // scanner. When supplied, the manifest is authoritative even if the list is empty.
  validInput(!files || new Set(files.map((f) => f.sourceRef)).size === files.length);
  return { json: JSON.stringify(files ?? null), total, skipped };
}

function candidate(row: Record<string, unknown>): Candidate {
  return {
    candidateId: String(row.candidate_id), kind: row.kind as CandidateKind,
    title: String(row.title), sourceRef: String(row.source_ref),
    excerptText: row.excerpt_text as string | null ?? undefined,
    tags: JSON.parse(String(row.tags_json)), sensitivityFlags: JSON.parse(String(row.sensitivity_flags_json)),
    estTokens: Number(row.est_tokens), userSelected: row.user_selected === 1, committed: row.committed === 1,
  };
}

/** All mutations use the connection's short, synchronous write lock. No downstream calls here. */
export class IngestBatchLedger {
  constructor(private readonly db: SqlDatabase) {}

  private readRun(runId: string): IngestRun {
    validInput(isId(runId));
    const row = this.db.prepare(`SELECT run_id AS runId, idempotency_key AS idempotencyKey, label,
      CASE WHEN scan_pending=1 THEN 'scanning' ELSE status END AS status, revision,
      root_dirs_json, budget_cap_tokens AS budgetCapTokens, spent_tokens AS spentTokens,
      total_files AS totalFiles, skipped_files AS skippedFiles, processed_count AS processedCount,
      scope_hash AS scopeHash, stop_reason AS stopReason, commit_batch_token AS commitBatchToken,
      actor, on_behalf_of AS onBehalfOf, recorded_by AS recordedBy, delegation_ref AS delegationRef,
      created_at AS createdAt, updated_at AS updatedAt FROM sf_ingest_batch_runs WHERE run_id=?`).get(runId);
    if (!row) throw new IngestError("RUN_NOT_FOUND");
    const { root_dirs_json, ...run } = row;
    return { ...run, rootDirs: JSON.parse(String(root_dirs_json)) } as IngestRun;
  }

  getRun(runId: string) { return inImmediateTx(this.db, () => this.readRun(runId)); }

  private readManifest(runId: string, requireReady: boolean): PreviewFile[] | null {
    const row = inImmediateTx(this.db, () => this.db.prepare(
      "SELECT scan_pending, preview_files_json FROM sf_ingest_batch_runs WHERE run_id=?").get(runId));
    if (!row) throw new IngestError("RUN_NOT_FOUND");
    if (requireReady && row.scan_pending) throw new IngestError("RUN_STATE_CONFLICT");
    return JSON.parse(String(row.preview_files_json));
  }

  getPreviewFiles(runId: string): PreviewFile[] { return this.readManifest(runId, false) ?? []; }

  createPreviewRun(input: CreatePreviewRun): IngestRun {
    const { runId, idempotencyKey, rootDirs, actor, onBehalfOf, delegationRef, recordedBy = "ingest-batch" } = input;
    validInput([runId, idempotencyKey, actor, onBehalfOf, delegationRef, recordedBy].every(isId));
    validInput(isIds(rootDirs) && rootDirs.length && (input.label === undefined || typeof input.label === "string"));
    validInput(input.initialStatus === undefined || input.initialStatus === "scanning" || input.initialStatus === "preview_ready");
    // Same bounded default as the onboarding sample. Unlimited processing is opt-in only.
    const cap = input.budgetCapTokens === null ? null : count(input.budgetCapTokens ?? 100_000);
    const { json, total, skipped } = preview(input);
    const at = input.now ?? now();
    return inImmediateTx(this.db, () => {
      const prior = this.db.prepare("SELECT run_id FROM sf_ingest_batch_runs WHERE idempotency_key=?").get(idempotencyKey);
      if (prior) return this.readRun(String(prior.run_id));
      if (this.db.prepare("SELECT 1 FROM sf_ingest_batch_runs WHERE run_id=?").get(runId)) throw new IngestError("RUN_ID_CONFLICT");
      this.db.prepare(`INSERT INTO sf_ingest_batch_runs
        (run_id,idempotency_key,label,root_dirs_json,status,scan_pending,preview_files_json,total_files,
         skipped_files,budget_cap_tokens,actor,on_behalf_of,recorded_by,delegation_ref,created_at,updated_at)
        VALUES (?,?,?,?,'preview_ready',?,?,?,?,?,?,?,?,?,?,?)`).run(runId, idempotencyKey, input.label ?? null,
        JSON.stringify(rootDirs), Number(input.initialStatus === "scanning"), json, total, skipped, cap,
        actor, onBehalfOf, recordedBy, delegationRef, at, at);
      return this.readRun(runId);
    });
  }

  finishPreview(runId: string, input: Preview) {
    const { json, total, skipped } = preview(input);
    return inImmediateTx(this.db, () => {
      const result = this.db.prepare(`UPDATE sf_ingest_batch_runs SET scan_pending=0, preview_files_json=?,
        total_files=?, skipped_files=?, updated_at=?, revision=revision+1 WHERE run_id=? AND scan_pending=1`)
        .run(json, total, skipped, now(), runId);
      return result.changes ? { ok: true, run: this.readRun(runId) } as const : conflict;
    });
  }

  confirmScope(runId: string, opts: { expectedRevision?: number; now?: string } = {}) {
    // Hash the exact persisted file manifest outside the writer lock. CAS protects the snapshot.
    const snapshot = this.db.prepare(`SELECT revision,root_dirs_json,preview_files_json,total_files,skipped_files
      FROM sf_ingest_batch_runs WHERE run_id=? AND status='preview_ready' AND scan_pending=0`).get(runId);
    if (!snapshot || (opts.expectedRevision !== undefined && snapshot.revision !== opts.expectedRevision)) return conflict;
    const { revision, ...scope } = snapshot;
    const hash = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
    return inImmediateTx(this.db, () => {
      const result = this.db.prepare(`UPDATE sf_ingest_batch_runs SET scope_hash=?, updated_at=?, revision=revision+1,
        status=CASE WHEN budget_cap_tokens=0 THEN 'stopped_by_budget' ELSE 'running' END,
        stop_reason=CASE WHEN budget_cap_tokens=0 THEN 'BUDGET_CAP_REACHED' END
        WHERE run_id=? AND status='preview_ready' AND scan_pending=0 AND revision=?`)
        .run(hash, opts.now ?? now(), runId, revision);
      return result.changes ? { ok: true, run: this.readRun(runId) } as const : conflict;
    });
  }

  updateRunProgress(runId: string, change: ProgressChange) {
    return inImmediateTx(this.db, () => {
      const run = this.readRun(runId);
      if (change.expectedRevision !== undefined && change.expectedRevision !== run.revision) return conflict;
      if (run.status !== "running" && run.status !== "pausing") return conflict;
      const processed = count(run.processedCount + count(change.deltaProcessed ?? 0));
      const spent = count(run.spentTokens + count(change.deltaTokens ?? 0));
      let status = change.status ?? run.status;
      // A worker may report its pre-pause state while finishing the current chunk. Charge
      // its usage, but never overwrite the pause request with that stale state.
      if (run.status === "pausing" && (status === "running" || status === "ready_for_selection")) status = "pausing";
      if (status === "ready_for_selection" && processed < run.totalFiles - run.skippedFiles) return conflict;
      const allowed = run.status === "running" ? ["running", "pausing", "ready_for_selection"] : ["pausing", "paused"];
      if (!allowed.includes(status) && status !== "stopped_by_budget" && status !== "cancelled") return conflict;
      // Budget takes precedence even when a pause and the last chunk race.
      if (run.budgetCapTokens !== null && spent >= run.budgetCapTokens) status = "stopped_by_budget";
      const budgetStopped = status === "stopped_by_budget";
      const reason = budgetStopped ? "BUDGET_CAP_REACHED" : status === "paused" ? "USER_PAUSED" : change.stopReason ?? null;
      this.db.prepare(`UPDATE sf_ingest_batch_runs SET processed_count=?, spent_tokens=?, status=?, stop_reason=?,
        revision=revision+1, updated_at=? WHERE run_id=?`).run(processed, spent, status, reason, now(), runId);
      return { ok: true, run: this.readRun(runId), budgetStopped } as const;
    });
  }

  resumeRun(runId: string, newBudgetCapTokens?: number) {
    return inImmediateTx(this.db, () => {
      const run = this.readRun(runId);
      if (run.status !== "paused" && run.status !== "stopped_by_budget") return conflict;
      let cap = run.budgetCapTokens;
      if (run.status === "stopped_by_budget") {
        if (newBudgetCapTokens === undefined || !Number.isSafeInteger(newBudgetCapTokens)
          || newBudgetCapTokens <= Math.max(run.spentTokens, cap ?? 0)) {
          return { ok: false, code: "BUDGET_INCREASE_REQUIRED" } as const;
        }
        cap = newBudgetCapTokens;
      }
      this.db.prepare(`UPDATE sf_ingest_batch_runs SET status='running', stop_reason=NULL, budget_cap_tokens=?,
        revision=revision+1, updated_at=? WHERE run_id=?`).run(cap, now(), runId);
      return { ok: true, run: this.readRun(runId) } as const;
    });
  }

  private ensureEditable(runId: string) {
    const { status } = this.readRun(runId);
    if (["scanning", "committing", "cancelled"].includes(status)) throw new IngestError("RUN_STATE_CONFLICT");
  }

  private touch(runId: string, at: string) {
    this.db.prepare("UPDATE sf_ingest_batch_runs SET updated_at=?, revision=revision+1 WHERE run_id=?").run(at, runId);
  }

  upsertCandidates(runId: string, items: CandidateInput[]) {
    validInput(Array.isArray(items));
    // Once scan_pending clears, no operation can change the manifest. Parse and check it
    // outside the candidate write lock; an excluded source must never reach a commit port.
    const files = this.readManifest(runId, true);
    const allowed = files && new Set(files.filter((f) => f.status === "readable" || f.status === "needs_redaction")
      .map((f) => f.sourceRef));
    const at = now();
    const rows = items.map((item) => {
      validInput(isId(item?.candidateId) && isKind(item.kind) && isId(item.title) && isId(item.sourceRef));
      validInput(!allowed || allowed.has(item.sourceRef));
      validInput(item.excerptText === undefined || typeof item.excerptText === "string");
      validInput(isIds(item.tags ?? []) && isIds(item.sensitivityFlags ?? []));
      return [runId, item.candidateId, item.kind, item.title, item.sourceRef, item.excerptText ?? null,
        JSON.stringify(item.tags ?? []), JSON.stringify(item.sensitivityFlags ?? []), count(item.estTokens ?? 0), at];
    });
    return inImmediateTx(this.db, () => {
      this.ensureEditable(runId);
      const upsert = this.db.prepare(`INSERT INTO sf_ingest_candidates
        (run_id,candidate_id,kind,title,source_ref,excerpt_text,tags_json,sensitivity_flags_json,est_tokens,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,candidate_id) DO UPDATE SET
        title=excluded.title, excerpt_text=excluded.excerpt_text, tags_json=excluded.tags_json,
        sensitivity_flags_json=excluded.sensitivity_flags_json, est_tokens=excluded.est_tokens, updated_at=excluded.updated_at
        WHERE kind=excluded.kind AND source_ref=excluded.source_ref`);
      for (const row of rows) {
        if (!upsert.run(...row).changes) throw new IngestError("CANDIDATE_ID_CONFLICT");
      }
      if (rows.length) this.touch(runId, at);
      return { ok: true, upsertedCount: rows.length } as const;
    });
  }

  setSelection(runId: string, input: SelectionChange) {
    validInput(isKind(input.kind) && isIds(input.selectIds) && isIds(input.deselectIds));
    const at = now();
    const add = JSON.stringify(input.selectIds), remove = JSON.stringify(input.deselectIds);
    return inImmediateTx(this.db, () => {
      this.ensureEditable(runId);
      const update = this.db.prepare(`UPDATE sf_ingest_candidates SET user_selected=?, updated_at=?
        WHERE run_id=? AND kind=? AND candidate_id IN (SELECT value FROM json_each(?)) AND user_selected<>?`);
      const selected = update.run(1, at, runId, input.kind, add, 1);
      const deselected = update.run(0, at, runId, input.kind, remove, 0);
      if (selected.changes || deselected.changes) this.touch(runId, at);
      const ids = this.db.prepare(`SELECT candidate_id FROM sf_ingest_candidates
        WHERE run_id=? AND kind=? AND user_selected=1 ORDER BY id`);
      const selectedMaterialIds = ids.all(runId, "material").map((r) => String(r.candidate_id));
      const selectedMemoryIds = ids.all(runId, "memory").map((r) => String(r.candidate_id));
      return { ok: true, selectedMaterialIds, selectedMemoryIds,
        selectedMaterialCount: selectedMaterialIds.length, selectedMemoryCount: selectedMemoryIds.length } as const;
    });
  }

  toggleVisibleSelection(runId: string, input: { kind: CandidateKind; candidateIds: string[]; select: boolean }) {
    validInput(typeof input.select === "boolean");
    return this.setSelection(runId, { kind: input.kind, selectIds: input.select ? input.candidateIds : [],
      deselectIds: input.select ? [] : input.candidateIds });
  }

  getReview(runId: string) {
    const { run, material, memory } = inImmediateTx(this.db, () => {
      const run = this.readRun(runId);
      const rows = this.db.prepare("SELECT * FROM sf_ingest_candidates WHERE run_id=? AND kind=? ORDER BY id");
      return { run, material: rows.all(runId, "material"), memory: rows.all(runId, "memory") };
    });
    return { run, material: material.map(candidate), memory: memory.map(candidate) };
  }

  private committedItems(runId: string, token: string, activeOnly = false): CommittedItem[] {
    const rows = this.db.prepare(`SELECT candidate_id,kind,committed_ref_id,content_sha256
      FROM sf_ingest_commit_ledger WHERE run_id=? AND batch_token=? AND (?=0 OR revoked_at IS NULL) ORDER BY id`)
      .all(runId, token, Number(activeOnly));
    return rows.map((row) => ({ candidateId: String(row.candidate_id), kind: row.kind as CandidateKind,
      committedRefId: String(row.committed_ref_id), contentSha256: row.content_sha256 as string | null ?? undefined }));
  }

  /** A reservation freezes selection and metadata across the two independent port calls. */
  beginCommit(runId: string, token: string, expected?: CommitSelection) {
    validInput(isId(token));
    return inImmediateTx(this.db, () => {
      const run = this.readRun(runId);
      const previous = this.db.prepare(`SELECT r.run_id, json_extract(j.value,'$.failedCandidateIds') AS failures
        FROM sf_ingest_batch_runs r, json_each(r.commit_receipts_json) j
        WHERE json_extract(j.value,'$.batchToken')=? LIMIT 1`).get(token);
      if (previous) {
        if (previous.run_id !== runId) throw new IngestError("BATCH_TOKEN_CONFLICT");
        const receipt: CommitReceipt = { committedRefs: this.committedItems(runId, token),
          failedCandidateIds: JSON.parse(String(previous.failures)) };
        return { ok: true, replay: true, receipt } as const;
      }
      if (this.db.prepare("SELECT 1 FROM sf_ingest_batch_runs WHERE commit_batch_token=? AND run_id<>?").get(token, runId)) {
        throw new IngestError("BATCH_TOKEN_CONFLICT");
      }
      if (run.status === "committing") return conflict;
      const pending = this.db.prepare(`SELECT * FROM sf_ingest_candidates
        WHERE run_id=? AND kind=? AND user_selected=1 AND committed=0 ORDER BY id`);
      const material = pending.all(runId, "material").map(candidate);
      const memory = pending.all(runId, "memory").map(candidate);
      if (!material.length && !memory.length) return { ok: false, code: "EMPTY_SELECTION" } as const;
      if (!run.scopeHash || !["ready_for_selection", "committed", "partially_committed"].includes(run.status)) return conflict;
      if (expected) {
        const matches = (kind: CandidateKind, rows: Candidate[], ids: string[]) => {
          const requested = new Set(ids);
          if (requested.size !== ids.length || rows.some((r) => !requested.delete(r.candidateId))) return false;
          if (!requested.size) return true;
          // A retry from the review screen may include still-checked successes from the
          // previous attempt. They require no new writes; no other extra ID is allowed.
          const prior = this.db.prepare(`SELECT candidate_id FROM sf_ingest_candidates
            WHERE run_id=? AND kind=? AND user_selected=1 AND committed=1`).all(runId, kind);
          for (const row of prior) requested.delete(String(row.candidate_id));
          return !requested.size;
        };
        validInput(isIds(expected.selectedMaterialIds) && isIds(expected.selectedMemoryIds));
        if (!matches("material", material, expected.selectedMaterialIds) || !matches("memory", memory, expected.selectedMemoryIds)) {
          return { ok: false, code: "SELECTION_CONFLICT" } as const;
        }
      }
      this.db.prepare(`UPDATE sf_ingest_batch_runs SET status='committing', commit_batch_token=?,
        revision=revision+1, updated_at=? WHERE run_id=?`).run(token, now(), runId);
      return { ok: true, replay: false, material, memory } as const;
    });
  }

  recordCommittedItems(runId: string, items: CommittedItem[], batchToken: string): number {
    validInput(isId(batchToken) && Array.isArray(items));
    return inImmediateTx(this.db, () => {
      const run = this.readRun(runId);
      if (run.status !== "committing" || run.commitBatchToken !== batchToken) {
        if (this.db.prepare("SELECT 1 FROM sf_ingest_commit_ledger WHERE run_id=? AND batch_token=?").get(runId, batchToken)) return 0;
        throw new IngestError("RUN_STATE_CONFLICT");
      }
      const insert = this.db.prepare(`INSERT INTO sf_ingest_commit_ledger
        (run_id,batch_token,candidate_id,kind,committed_ref_id,content_sha256)
        SELECT run_id,?,candidate_id,kind,?,? FROM sf_ingest_candidates
        WHERE run_id=? AND candidate_id=? AND kind=? AND user_selected=1 AND committed=0
        ON CONFLICT DO NOTHING`);
      const mark = this.db.prepare(`UPDATE sf_ingest_candidates SET committed=1, updated_at=?
        WHERE run_id=? AND candidate_id=? AND kind=?`);
      const at = now();
      let inserted = 0;
      for (const item of items) {
        validInput(isKind(item.kind) && isId(item.candidateId) && isId(item.committedRefId));
        if (!insert.run(batchToken, item.committedRefId, item.contentSha256 ?? null, runId, item.candidateId, item.kind).changes) continue;
        mark.run(at, runId, item.candidateId, item.kind);
        inserted++;
      }
      if (inserted) this.touch(runId, at);
      return inserted;
    });
  }

  private commitIntents(runId: string): CommitIntent[] {
    const row = this.db.prepare("SELECT commit_receipts_json FROM sf_ingest_batch_runs WHERE run_id=?").get(runId);
    if (!row) return [];
    let parsed: unknown;
    try { parsed = JSON.parse(String(row.commit_receipts_json)); } catch { return []; }
    if (!Array.isArray(parsed)) return [];
    const out: CommitIntent[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.ingestWriteIntent !== "string" || !isId(e.ingestWriteIntent)) continue;
      out.push({ intentKey: e.ingestWriteIntent, candidateId: String(e.candidateId ?? ""),
        kind: e.kind === "memory" ? "memory" : "material", sourceRef: String(e.sourceRef ?? ""),
        contentSha256: String(e.contentSha256 ?? ""), ...(typeof e.title === "string" ? { title: e.title } : {}),
        ...(typeof e.text === "string" ? { text: e.text } : {}) });
    }
    return out;
  }

  /** Persist the per-item write intent before any formal port is called. Reuses commit_receipts_json
   *  with a distinct `ingestWriteIntent` key so it never acquires a receipt's batchToken lookup. */
  recordCommitIntents(runId: string, batchToken: string, intents: readonly CommitIntent[]): number {
    validInput(isId(runId) && isId(batchToken) && Array.isArray(intents));
    for (const it of intents) {
      validInput(isKind(it.kind) && isId(it.intentKey) && isId(it.candidateId) && isId(it.sourceRef) && isId(it.contentSha256));
    }
    return inImmediateTx(this.db, () => {
      const run = this.readRun(runId);
      if (run.status !== "committing" || run.commitBatchToken !== batchToken) return 0;
      const seen = new Set(this.commitIntents(runId).map((it) => it.intentKey));
      const append = this.db.prepare(`UPDATE sf_ingest_batch_runs
        SET commit_receipts_json=json_insert(commit_receipts_json,'$[#]',json(?)) WHERE run_id=?`);
      let added = 0;
      for (const it of intents) {
        if (seen.has(it.intentKey)) continue;
        seen.add(it.intentKey);
        append.run(JSON.stringify({ ingestWriteIntent: it.intentKey, candidateId: it.candidateId, kind: it.kind,
          sourceRef: it.sourceRef, contentSha256: it.contentSha256, ...(it.title !== undefined ? { title: it.title } : {}),
          ...(it.text !== undefined ? { text: it.text } : {}), at: now() }), runId);
        added++;
      }
      return added;
    });
  }

  listCommitIntents(runId: string): CommitIntent[] {
    validInput(isId(runId));
    return inImmediateTx(this.db, () => this.commitIntents(runId));
  }

  /** Every non-revoked receipt of this run across all tokens (used for whole-run index verification). */
  listActiveCommittedItems(runId: string): CommittedItem[] {
    validInput(isId(runId));
    return this.db.prepare(`SELECT candidate_id,kind,committed_ref_id,content_sha256
      FROM sf_ingest_commit_ledger WHERE run_id=? AND revoked_at IS NULL ORDER BY id`).all(runId)
      .map((row) => ({ candidateId: String(row.candidate_id), kind: row.kind as CandidateKind,
        committedRefId: String(row.committed_ref_id), contentSha256: row.content_sha256 as string | null ?? undefined }));
  }

  finishCommit(runId: string, batchToken: string): CommitReceipt {
    return inImmediateTx(this.db, () => {
      const run = this.readRun(runId);
      if (run.status !== "committing" || run.commitBatchToken !== batchToken) throw new IngestError("RUN_STATE_CONFLICT");
      const failedCandidateIds = this.db.prepare(`SELECT candidate_id FROM sf_ingest_candidates
        WHERE run_id=? AND user_selected=1 AND committed=0 ORDER BY kind,id`).all(runId).map((r) => String(r.candidate_id));
      this.db.prepare(`UPDATE sf_ingest_batch_runs SET status=?, revision=revision+1, updated_at=?,
        commit_receipts_json=json_insert(commit_receipts_json,'$[#]',json(?)) WHERE run_id=?`)
        .run(failedCandidateIds.length ? "partially_committed" : "committed", now(),
          JSON.stringify({ batchToken, failedCandidateIds }), runId);
      return { committedRefs: this.committedItems(runId, batchToken), failedCandidateIds };
    });
  }

  /**
   * Reserve only live references owned by this run AND batch, never a whole run or a caller-supplied ref list.
   * The claim stores its owner, expiry and stage. Expired claims may be reclaimed for a safe recovery pass;
   * terminal dispositions (manual retention / content change) are replayed from revoke_note and never re-run.
   */
  claimRevoke(runId: string, token: string, claim: string,
    opts: { actor?: string; nowMs?: number; ttlMs?: number } = {}): RevokeClaimResult {
    validInput(isId(token) && isId(claim));
    const at = opts.nowMs ?? Date.now();
    const ttl = opts.ttlMs ?? 5 * 60_000;
    validInput(Number.isFinite(ttl) && ttl > 0);
    const claimValue = JSON.stringify({ claim, actor: opts.actor ?? "", at, exp: at + ttl, stage: "claimed" });
    return inImmediateTx(this.db, () => {
      const run = this.readRun(runId);
      if (run.status === "committing" && run.commitBatchToken === token) throw new IngestError("RUN_STATE_CONFLICT");
      const rows = this.db.prepare(`SELECT candidate_id,kind,committed_ref_id,content_sha256,
        revoke_claim,revoke_note,revoked_at FROM sf_ingest_commit_ledger
        WHERE run_id=? AND batch_token=? ORDER BY id`).all(runId, token);
      const items: CommittedItem[] = [];
      const terminal: RevokeTerminalItem[] = [];
      const reclaimedRefIds: string[] = [];
      let activeClaims = 0;
      for (const row of rows) {
        if (row.revoked_at !== null && row.revoked_at !== undefined) continue;
        let disposition = "";
        try { disposition = String((JSON.parse(String(row.revoke_note ?? "{}")) as Record<string, unknown>).disposition ?? ""); } catch { /* ignore */ }
        if (disposition === "manual_edit" || disposition === "content_changed") {
          terminal.push({ committedRefId: String(row.committed_ref_id), kind: row.kind === "memory" ? "memory" : "material",
            disposition });
          continue;
        }
        if (row.revoke_claim === null || row.revoke_claim === undefined) {
          items.push({ candidateId: String(row.candidate_id), kind: row.kind === "memory" ? "memory" : "material",
            committedRefId: String(row.committed_ref_id), contentSha256: row.content_sha256 ? String(row.content_sha256) : undefined });
          continue;
        }
        let info: RevokeClaimInfo | null = null;
        try {
          const p = JSON.parse(String(row.revoke_claim)) as Record<string, unknown>;
          if (p && typeof p.claim === "string" && typeof p.exp === "number") {
            info = { claim: p.claim, actor: String(p.actor ?? ""), at: Number(p.at ?? 0), exp: Number(p.exp),
              stage: p.stage === "acting" ? "acting" : "claimed" };
          }
        } catch { /* malformed legacy claim is treated as recoverable */ }
        if (info && info.exp > at) { activeClaims++; continue; }
        items.push({ candidateId: String(row.candidate_id), kind: row.kind === "memory" ? "memory" : "material",
          committedRefId: String(row.committed_ref_id), contentSha256: row.content_sha256 ? String(row.content_sha256) : undefined });
        reclaimedRefIds.push(String(row.committed_ref_id));
      }
      if (activeClaims > 0) throw new IngestError("REVOKE_IN_PROGRESS");
      const claimByRef = this.db.prepare(`UPDATE sf_ingest_commit_ledger SET revoke_claim=?
        WHERE run_id=? AND batch_token=? AND committed_ref_id=? AND revoked_at IS NULL
          AND (revoke_claim IS NULL OR revoke_claim=?)`);
      for (const item of items) {
        const old = rows.find((r) => String(r.committed_ref_id) === item.committedRefId)?.revoke_claim ?? null;
        if (!claimByRef.run(claimValue, runId, token, item.committedRefId, old).changes) throw new IngestError("REVOKE_IN_PROGRESS");
      }
      return { items, claimValue, terminal, reclaimedRefIds };
    });
  }

  /** Advance a live claim's stage (claimed -> acting) before the downstream call, so a crash shows as an interrupted action. */
  markRevokeStage(runId: string, token: string, claimValue: string, refId: string, stage: "acting"): boolean {
    validInput(isId(token) && isId(claimValue) && isId(refId));
    return inImmediateTx(this.db, () => {
      const r = this.db.prepare(`UPDATE sf_ingest_commit_ledger SET revoke_claim=json_set(revoke_claim,'$.stage',?)
        WHERE run_id=? AND batch_token=? AND committed_ref_id=? AND revoke_claim=? AND revoked_at IS NULL`).run(stage, runId, token, refId, claimValue);
      return Number(r.changes) > 0;
    });
  }

  /** Reset an orphaned committing reservation left by a crashed process or failed write, preserving committed ledger rows. */
  releaseStaleCommit(runId: string, expectedToken?: string): boolean {
    return inImmediateTx(this.db, () => {
      const run = this.readRun(runId);
      if (run.status !== "committing") return false;
      if (expectedToken !== undefined && run.commitBatchToken !== expectedToken) return false;
      this.db.prepare(`UPDATE sf_ingest_batch_runs SET status='partially_committed', commit_batch_token=NULL,
        revision=revision+1, updated_at=? WHERE run_id=? AND status='committing'`).run(now(), runId);
      return true;
    });
  }

  /** Canonical bottom-most SQLite handle shared by all ledgers on this database in this process (same key as txDepthMap). */
  activeCommitScope(): SqlDatabase {
    return unwrapRawSqliteDb(this.db);
  }

  settleRevoke(runId: string, token: string, claim: string, refId: string, revoked: boolean, note: string) {
    inImmediateTx(this.db, () => {
      const result = this.db.prepare(`UPDATE sf_ingest_commit_ledger SET revoked_at=?, revoke_note=?, revoke_claim=NULL
        WHERE run_id=? AND batch_token=? AND committed_ref_id=? AND revoked_at IS NULL
          AND (revoke_claim=? OR CASE WHEN json_valid(revoke_claim) THEN json_extract(revoke_claim,'$.claim') END=?)`)
        .run(revoked ? now() : null, note, runId, token, refId, claim, claim);
      if (!result.changes) throw new IngestError("RUN_STATE_CONFLICT");
    });
  }
}
