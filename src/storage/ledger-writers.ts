/** Synchronous row writers. Transactions, validation and notifications belong to callers. */
import { canonicalJson, computeEventHash, EVENT_SCHEMA, GENESIS_HASH, redactSecrets } from "../domain/events-hashchain.ts";
import type { GovernanceAuditEntry } from "../domain/governance-kernel.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import type { AppendEventParams } from "../domain/storage-port.ts";
import type { SqlDatabase } from "./sqlite-engine.ts";

// A lazy trace preserves the ID allocation order of ticket events and standalone N1 audits.
type Trace = { readonly traceId: string | (() => string) };
type WithTrace<T> = Omit<T, "traceId"> & Trace;
function resolveTrace({ traceId }: Trace): string {
  return typeof traceId === "function" ? traceId() : traceId;
}

export function insertAuditRow(
  db: SqlDatabase,
  entry: WithTrace<GovernanceAuditEntry>,
  tsIso?: string,
  notWritten?: () => Error,
): { auditId: string } {
  const auditId = nextId("audit");
  const written = db.prepare(`
    INSERT INTO sf_audit (
      audit_id, ts, actor_kind, actor_id, action, target_kind, target_id,
      decision, reason, trace_id, event_id, on_behalf_of, recorded_by, delegation_ref
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    auditId, tsIso ?? nowIso(), entry.actorKind, entry.actorId, entry.action, entry.targetKind, entry.targetId,
    entry.decision, entry.reason, resolveTrace(entry), entry.eventId ?? null,
    entry.onBehalfOf ?? null, entry.recordedBy ?? "dsh-superfish", entry.delegationRef ?? null,
  );
  if (notWritten && Number(written.changes) !== 1) throw notWritten();
  return { auditId };
}

export function appendChainedEventRow(
  db: SqlDatabase,
  input: WithTrace<AppendEventParams>,
  options: {
    readonly redact: boolean;
    readonly tsIso?: string;
    readonly indexOriginalRefs?: boolean;
    readonly notWritten?: () => Error;
  },
): { seq: number; eventId: string; hash: string } {
  const last = db.prepare("SELECT hash FROM sf_events ORDER BY seq DESC LIMIT 1").get();
  const prevHash = last ? String(last.hash) : GENESIS_HASH;
  const eventId = nextId("event");
  const ts = options.tsIso ?? nowIso();
  const trace = { trace_id: resolveTrace(input) };
  const payload = options.redact ? redactSecrets(input.payload) : input.payload;
  const refs = options.redact ? redactSecrets(input.refs) : input.refs;
  const payloadJson = canonicalJson(payload);
  const traceJson = canonicalJson(options.redact ? redactSecrets(trace) : trace);
  const refsJson = canonicalJson(refs);
  const actorJson = canonicalJson(input.actor);
  const subjectJson = canonicalJson(input.subject);
  const cause = input.causeEventId ?? null;
  const hash = computeEventHash({
    event_id: eventId, ts, type: input.type, actor: JSON.parse(actorJson), subject: JSON.parse(subjectJson),
    payload: JSON.parse(payloadJson), cause_event_id: cause, refs: JSON.parse(refsJson), schema: EVENT_SCHEMA,
    trace: JSON.parse(traceJson), prev_hash: prevHash,
  });
  const result = db.prepare(`INSERT INTO sf_events
    (event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(eventId, ts, input.type, payloadJson, cause, refsJson, EVENT_SCHEMA, traceJson, prevHash, hash, actorJson, subjectJson);
  if (options.notWritten && Number(result.changes) !== 1) throw options.notWritten();
  const seq = Number(result.lastInsertRowid);
  const refStmt = db.prepare("INSERT OR IGNORE INTO sf_event_refs (event_seq, ref_kind, ref_id) VALUES (?, ?, ?)");
  for (const ref of options.indexOriginalRefs ? input.refs : refs) refStmt.run(seq, ref.kind, ref.id);
  return { seq, eventId, hash };
}
