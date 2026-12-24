import { randomUUID } from "node:crypto";
import { sha256Hex } from "../domain/hashing.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export const NODE_KINDS = ["utterance", "fact", "memory", "summary", "rule", "artifact_note"] as const;
const ORIGINS = ["human_utterance", "corpus_derived", "model_inferred", "manual_edit", "imported_doc"] as const;
const RELATIONS = ["derived_from", "summarizes", "supports"] as const;
export const NODE_STATUSES = ["active", "stale", "forgotten"] as const;
type NodeKind = typeof NODE_KINDS[number];
type Origin = typeof ORIGINS[number];
type Relation = typeof RELATIONS[number];
type Status = typeof NODE_STATUSES[number];
type Attribution = { actor: string; onBehalfOf?: string; recordedBy?: string; delegationRef?: string; now?: string };
type Change = Attribution & { reason: string };
export type PublishNodeInput = Attribution & {
  nodeId: string; nodeKind: NodeKind; content: string; originKind: Origin; sourceRef?: string; confidence?: number;
};
export type DeriveChildInput = PublishNodeInput & { parentIds: readonly string[]; relation?: Exclude<Relation, "supports"> };
type Fingerprint = { contentSha256: string; normalizedSha256: string; simhash: string };
type NodeState = { nodeId: string; status: Status; originKind: Origin; confidence: number; version: number };
type NodeRow = NodeState & Fingerprint & {
  nodeKind: NodeKind; content: string; sourceRef: string | null; staleReason: string | null;
  revisionCount: number; createdAt: string; updatedAt: string;
};
type Taint = { nodeId: string; status: Exclude<Status, "active"> };
type Neighbor = { nodeId: string; status: Status; relation: Relation; nodeKind: NodeKind; version: number };

// Business failures must throw through the transaction boundary, including failures after an INSERT.
export class StudyInputError extends Error {
  constructor(readonly code: string, readonly matchedTombstoneId?: string) { super(code); }
}
export function requireStudy(value: unknown, code = "INVALID_INPUT"): asserts value {
  if (!value) throw new StudyInputError(code);
}
export function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}
export function studyWrite<T extends object>(db: SqlDatabase, fn: () => T) {
  try {
    return { ok: true as const, ...inImmediateTx(db, fn) };
  } catch (error) {
    if (!(error instanceof StudyInputError)) throw error;
    return { ok: false as const, code: error.code,
      ...(error.matchedTombstoneId ? { matchedTombstoneId: error.matchedTombstoneId } : {}) };
  }
}
export function checkChange(result: { changes: number | bigint }) {
  requireStudy(Number(result.changes) === 1, "VERSION_CONFLICT");
}
export function validConfidence(value: number | undefined) {
  return value === undefined || (Number.isFinite(value) && value >= 0 && value <= 1);
}

export function normalizeTruth(text: string) {
  return text.replace(/\r\n?/g, "\n").trim().replace(/\s+/gu, " ").toLowerCase();
}

/** Contiguous Han bigrams, singletons, and whole words. Punctuation is not evidence. */
export function truthSimHash(text: string): string {
  const normalized = normalizeTruth(text);
  const counts = new Map<string, number>();
  const count = (token: string) => counts.set(token, (counts.get(token) ?? 0) + 1);
  const tokens = normalized.replace(/(?<=\p{Script=Han})[\p{P}\s]+(?=\p{Script=Han})/gu, "");
  for (const [token] of tokens.matchAll(/\p{Script=Han}+|[\p{Script=Latin}\p{N}]+/gu)) {
    if (!/\p{Script=Han}/u.test(token)) { count(token); continue; }
    const chars = [...token];
    if (chars.length === 1) count(token);
    for (let i = 1; i < chars.length; i++) count(chars[i - 1] + chars[i]);
  }
  // Unrecognized scripts and symbol-only strings must not all share an empty vector.
  if (counts.size === 0) count(normalized);
  const weights = new Int32Array(64);
  for (const [token, frequency] of counts) {
    let bits = BigInt("0x" + sha256Hex(token).slice(0, 16));
    for (let i = 0; i < 64; i++, bits >>= 1n) weights[i] += bits & 1n ? frequency : -frequency;
  }
  let signature = 0n;
  for (let i = 0; i < 64; i++) if (weights[i] > 0) signature |= 1n << BigInt(i);
  return signature.toString(16).padStart(16, "0");
}
export function hammingDistance64(a: string, b: string): number {
  return (BigInt("0x" + a) ^ BigInt("0x" + b)).toString(2).split("1").length - 1;
}
function fingerprint(content: string): Fingerprint | null {
  if (!nonblank(content)) return null;
  return { contentSha256: sha256Hex(content), normalizedSha256: sha256Hex(normalizeTruth(content)), simhash: truthSimHash(content) };
}
function automatic(origin: Origin) { return origin === "corpus_derived" || origin === "model_inferred"; }
function validTime(time?: string) { return time === undefined || (nonblank(time) && Number.isFinite(Date.parse(time))); }
function checkAttribution(a: Attribution) {
  requireStudy(nonblank(a.actor) && nonblank(a.onBehalfOf) && nonblank(a.delegationRef)
    && (a.recordedBy === undefined || nonblank(a.recordedBy)), "ATTRIBUTION_REQUIRED");
  requireStudy(validTime(a.now));
  return { actor: a.actor, onBehalfOf: a.onBehalfOf, recordedBy: a.recordedBy ?? "super-agent-pm",
    delegationRef: a.delegationRef, now: a.now ?? new Date().toISOString() };
}

const STATE = `n.node_id AS nodeId, n.origin_kind AS originKind, n.status, n.confidence, n.version`;
const NODE_SELECT = `SELECT ${STATE}, n.node_kind AS nodeKind, n.content, n.source_ref AS sourceRef,
  n.content_sha256 AS contentSha256, n.normalized_sha256 AS normalizedSha256, n.simhash,
  n.stale_reason AS staleReason, n.created_at AS createdAt, n.updated_at AS updatedAt,
  (SELECT count(*) FROM sf_truth_node_revisions r WHERE r.node_id=n.node_id) AS revisionCount
  FROM sf_truth_nodes n`;
const NEIGHBOR = `n.node_id AS nodeId, n.node_kind AS nodeKind, n.version, n.status, e.relation`;

export class TruthProvenanceStore {
  constructor(private readonly db: SqlDatabase) {}

  private state(id: string) {
    requireStudy(nonblank(id));
    const row = this.db.prepare(`SELECT ${STATE} FROM sf_truth_nodes n WHERE n.node_id=?`).get(id);
    requireStudy(row, "NODE_NOT_FOUND");
    return row as NodeState;
  }

  private match(fp: Fingerprint): string | undefined {
    // Exact matches take precedence even if there are several close signatures.
    const table = "SELECT tombstone_id, simhash FROM sf_forgotten_tombstones WHERE lifted_at IS NULL AND ";
    const exact = this.db.prepare(table + "content_sha256=?").get(fp.contentSha256)
      ?? this.db.prepare(table + "normalized_sha256=?").get(fp.normalizedSha256);
    if (exact) return String(exact.tombstone_id);
    const s = fp.simhash;
    const candidates = this.db.prepare(table + `(substr(simhash,1,4)=? OR substr(simhash,5,4)=?
        OR substr(simhash,9,4)=? OR substr(simhash,13,4)=?)`)
      .iterate(s.slice(0, 4), s.slice(4, 8), s.slice(8, 12), s.slice(12));
    for (const row of candidates) {
      if (hammingDistance64(s, String(row.simhash)) <= 3) return String(row.tombstone_id);
    }
    return undefined;
  }

  private admission(fp: Fingerprint, origin: Origin) {
    const id = this.match(fp);
    if (id && automatic(origin)) throw new StudyInputError("FORGOTTEN_CONTENT_REVIVED", id);
    return id ? { warnings: ["MATCHES_FORGOTTEN_TOMBSTONE"], matchedTombstoneId: id } : { warnings: [] as string[] };
  }

  private snapshot(nodeId: string, actor: string, reason: string | null, now: string) {
    checkChange(this.db.prepare(`INSERT INTO sf_truth_node_revisions
      (node_id,version,content,content_sha256,status,change_reason,actor,created_at)
      SELECT node_id,version,content,content_sha256,status,?,?,? FROM sf_truth_nodes WHERE node_id=?`)
      .run(reason, actor, now, nodeId));
  }

  publishNode(input: PublishNodeInput) { return this.insert(input); }
  deriveChild(input: DeriveChildInput) { return this.insert(input, input); }

  private insert(input: PublishNodeInput, derived?: DeriveChildInput) {
    const fp = fingerprint(input.content); // hash before taking the write lock
    return studyWrite(this.db, () => {
      const a = checkAttribution(input);
      const { nodeId, nodeKind, content, originKind, sourceRef } = input;
      requireStudy(fp && nonblank(nodeId) && NODE_KINDS.includes(nodeKind) && ORIGINS.includes(originKind)
        && (sourceRef === undefined || nonblank(sourceRef)) && validConfidence(input.confidence));
      const relation = derived?.relation === undefined ? "derived_from" : derived.relation;
      if (derived) {
        requireStudy(Array.isArray(derived.parentIds) && derived.parentIds.length && derived.parentIds.every(nonblank)
          && (relation === "derived_from" || relation === "summarizes"));
        requireStudy(!derived.parentIds.includes(nodeId), "PROVENANCE_CYCLE");
      }
      requireStudy(!this.db.prepare("SELECT 1 FROM sf_truth_nodes WHERE node_id=?").get(nodeId), "NODE_ALREADY_EXISTS");
      const parents = [...new Set(derived?.parentIds ?? [])].map(id => this.state(id));
      const confidence = parents.reduce((min, p) => Math.min(min, p.confidence), input.confidence ?? (derived ? 0.8 : 1));
      const dirty = parents.find(p => p.status !== "active" || this.taints(p.nodeId).length > 0);
      const status: Status = dirty ? "stale" : "active";
      const staleReason = dirty ? `UPSTREAM_TAINTED:${dirty.nodeId}` : null;
      const admission = this.admission(fp, originKind);
      checkChange(this.db.prepare(`INSERT INTO sf_truth_nodes
        (node_id,node_kind,content,content_sha256,normalized_sha256,simhash,origin_kind,source_ref,
         author_actor,on_behalf_of,recorded_by,delegation_ref,status,stale_reason,confidence,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(nodeId, nodeKind, content, fp.contentSha256, fp.normalizedSha256,
          fp.simhash, originKind, sourceRef ?? null, a.actor, a.onBehalfOf, a.recordedBy, a.delegationRef,
          status, staleReason, confidence, a.now, a.now));
      this.snapshot(nodeId, a.actor, null, a.now);
      const edgeIds = parents.map(p => this.connect(p.nodeId, nodeId, relation, a.now));
      return { nodeId, version: 1, confidence, status, staleReason, edgeIds, ...admission };
    });
  }

  linkEdge(parentNodeId: string, childNodeId: string, relation: Relation, now = new Date().toISOString()) {
    return studyWrite(this.db, () => {
      requireStudy(RELATIONS.includes(relation) && validTime(now));
      requireStudy(parentNodeId !== childNodeId, "PROVENANCE_CYCLE");
      this.state(parentNodeId);
      this.state(childNodeId);
      return { edgeId: this.connect(parentNodeId, childNodeId, relation, now) };
    });
  }

  private connect(parent: string, child: string, relation: Relation, now: string) {
    // UNION deduplicates the BFS frontier on node id alone. Test *every* relation, not just derivations.
    const cycle = this.db.prepare(`WITH RECURSIVE reachable(id) AS (
      SELECT ? UNION SELECT e.child_node_id FROM sf_truth_edges e JOIN reachable r ON e.parent_node_id=r.id
    ) SELECT 1 FROM reachable WHERE id=? LIMIT 1`).get(child, parent);
    requireStudy(!cycle, "PROVENANCE_CYCLE");
    const existing = this.db.prepare(`SELECT edge_id FROM sf_truth_edges WHERE parent_node_id=? AND child_node_id=? AND relation=?`)
      .get(parent, child, relation);
    if (existing) return String(existing.edge_id);
    const edgeId = randomUUID();
    checkChange(this.db.prepare(`INSERT INTO sf_truth_edges(edge_id,parent_node_id,child_node_id,relation,created_at)
      VALUES (?,?,?,?,?)`).run(edgeId, parent, child, relation, now));
    return edgeId;
  }

  /** Visit through protected and previously invalidated nodes. A diamond contributes each id once. */
  private downstream(root: string) {
    const stmt = this.db.prepare(`SELECT ${STATE} FROM sf_truth_edges e JOIN sf_truth_nodes n ON n.node_id=e.child_node_id
      WHERE e.parent_node_id=? AND e.relation IN ('derived_from','summarizes') ORDER BY n.node_id`);
    const queue = [root], visited = new Set(queue), nodes: NodeState[] = [];
    for (let i = 0; i < queue.length; i++) {
      for (const child of stmt.all(queue[i]) as NodeState[]) {
        if (visited.has(child.nodeId)) continue;
        visited.add(child.nodeId);
        nodes.push(child);
        queue.push(child.nodeId);
      }
    }
    return nodes;
  }

  private propagate(root: string, a: ReturnType<typeof checkAttribution>, forgetReason?: string, cascade = true) {
    const staleIds: string[] = [], manualReviewRequiredIds: string[] = [], forgottenIds: string[] = [], tombstoneIds: string[] = [];
    const markStale = this.db.prepare(`UPDATE sf_truth_nodes SET status='stale',stale_reason=?,updated_at=?
      WHERE node_id=? AND status='active' AND version=?`);
    const forget = this.db.prepare(`UPDATE sf_truth_nodes SET status='forgotten',stale_reason=NULL,updated_at=?
      WHERE node_id=? AND status=? AND version=?`);
    const rememberBlock = this.db.prepare(`INSERT INTO sf_forgotten_tombstones
      (tombstone_id,source_node_id,content_sha256,normalized_sha256,simhash,reason,forgotten_by,on_behalf_of,recorded_by,delegation_ref,created_at)
      SELECT ?,node_id,content_sha256,normalized_sha256,simhash,?,?,?,?,?,? FROM sf_truth_nodes WHERE node_id=?`);
    const forgetOne = (node: NodeState) => {
      if (node.status === "forgotten") return;
      checkChange(forget.run(a.now, node.nodeId, node.status, node.version));
      const id = randomUUID();
      checkChange(rememberBlock.run(id, forgetReason, a.actor, a.onBehalfOf, a.recordedBy, a.delegationRef, a.now, node.nodeId));
      forgottenIds.push(node.nodeId);
      tombstoneIds.push(id);
    };
    const forgetting = forgetReason !== undefined;
    if (forgetting) forgetOne(this.state(root));
    const nodes = cascade ? this.downstream(root) : [];
    // A still-active sibling on another path from this same root is NOT independent.
    // Exclude that entire cone before testing other parents, irrespective of BFS order.
    const affected = new Set([root, ...nodes.map(n => n.nodeId)]);
    const activeParents = this.db.prepare(`SELECT DISTINCT n.node_id FROM sf_truth_edges e
      JOIN sf_truth_nodes n ON n.node_id=e.parent_node_id WHERE e.child_node_id=? AND n.status='active'`);
    const independent = (nodeId: string) => activeParents.all(nodeId).some(row => {
      const id = String(row.node_id);
      return !affected.has(id) && this.taints(id).length === 0;
    });
    for (const node of nodes) {
      if (node.originKind === "manual_edit" || node.originKind === "human_utterance") {
        manualReviewRequiredIds.push(node.nodeId);
      } else if (forgetting && automatic(node.originKind) && !independent(node.nodeId)) {
        forgetOne(node);
      } else if (node.status === "active") {
        const reason = (forgetting ? "UPSTREAM_FORGOTTEN:" : "UPSTREAM_REVISED:") + root;
        checkChange(markStale.run(reason, a.now, node.nodeId, node.version));
        staleIds.push(node.nodeId);
      }
    }
    return { staleIds, manualReviewRequiredIds, forgottenIds, tombstoneIds };
  }

  reviseNode(nodeId: string, opts: Change & { expectedVersion: number; newContent: string }) {
    const fp = fingerprint(opts.newContent);
    return studyWrite(this.db, () => {
      const a = checkAttribution(opts);
      requireStudy(fp && nonblank(opts.reason) && Number.isSafeInteger(opts.expectedVersion) && opts.expectedVersion > 0);
      const current = this.state(nodeId);
      requireStudy(current.version === opts.expectedVersion, "VERSION_CONFLICT");
      const admission = this.admission(fp, current.originKind);
      checkChange(this.db.prepare(`UPDATE sf_truth_nodes SET content=?,content_sha256=?,normalized_sha256=?,simhash=?,
        version=version+1,status='active',stale_reason=NULL,updated_at=?,author_actor=?,on_behalf_of=?,recorded_by=?,delegation_ref=?
        WHERE node_id=? AND version=?`).run(opts.newContent, fp.contentSha256, fp.normalizedSha256, fp.simhash, a.now,
          a.actor, a.onBehalfOf, a.recordedBy, a.delegationRef, nodeId, opts.expectedVersion));
      this.snapshot(nodeId, a.actor, opts.reason, a.now);
      const { staleIds, manualReviewRequiredIds } = this.propagate(nodeId, a);
      return { version: current.version + 1, staleIds, manualReviewRequiredIds, ...admission };
    });
  }

  forgetNode(nodeId: string, opts: Change & { cascadeDerived?: boolean }) {
    return studyWrite(this.db, () => {
      const a = checkAttribution(opts);
      requireStudy(nonblank(opts.reason) && (opts.cascadeDerived === undefined || typeof opts.cascadeDerived === "boolean"));
      return this.propagate(nodeId, a, opts.reason, opts.cascadeDerived !== false);
    });
  }

  liftTombstone(tombstoneId: string, opts: Change) {
    return studyWrite(this.db, () => {
      const a = checkAttribution(opts);
      requireStudy(nonblank(tombstoneId) && nonblank(opts.reason));
      const row = this.db.prepare("SELECT lifted_at FROM sf_forgotten_tombstones WHERE tombstone_id=?").get(tombstoneId);
      requireStudy(row, "TOMBSTONE_NOT_FOUND");
      if (row.lifted_at !== null) return { tombstoneId, liftedAt: String(row.lifted_at) };
      checkChange(this.db.prepare(`UPDATE sf_forgotten_tombstones SET lifted_at=?,lifted_by=?,lift_reason=?
        WHERE tombstone_id=? AND lifted_at IS NULL`).run(a.now, a.actor, opts.reason, tombstoneId));
      checkChange(this.db.prepare(`INSERT INTO sf_audit
        (audit_id,ts,actor_kind,actor_id,action,target_kind,target_id,decision,reason,trace_id,on_behalf_of,recorded_by,delegation_ref)
        VALUES (?,?,?,?,'truth.lift_tombstone','forgotten_tombstone',?,'allow',?,?,?,?,?)`).run(randomUUID(), a.now,
          a.actor.startsWith("human:") ? "human" : "bot", a.actor, tombstoneId, opts.reason, randomUUID(),
          a.onBehalfOf, a.recordedBy, a.delegationRef));
      return { tombstoneId, liftedAt: a.now };
    });
  }

  listTombstones() {
    return this.db.prepare(`SELECT tombstone_id AS tombstoneId,source_node_id AS sourceNodeId,reason,
      forgotten_by AS forgottenBy,created_at AS createdAt FROM sf_forgotten_tombstones
      WHERE lifted_at IS NULL ORDER BY created_at DESC,tombstone_id`).all();
  }

  // No display-depth limit here: taint is a safety property, not a UI traversal option.
  private taints(id: string): Taint[] {
    return this.db.prepare(`WITH RECURSIVE upstream(id) AS (
      SELECT parent_node_id FROM sf_truth_edges WHERE child_node_id=? UNION
      SELECT e.parent_node_id FROM sf_truth_edges e JOIN upstream u ON e.child_node_id=u.id
    ) SELECT n.node_id AS nodeId,n.status FROM upstream u JOIN sf_truth_nodes n ON n.node_id=u.id
      WHERE n.status IN ('stale','forgotten') ORDER BY n.node_id`).all(id) as Taint[];
  }
  private withTaints(row: NodeRow) {
    const taintSources = this.taints(row.nodeId);
    return { ...row, taintedByUpstream: taintSources.length !== 0, taintSources };
  }
  getNode(nodeId: string, opts: { checkUpstream?: boolean } = {}) {
    requireStudy(nonblank(nodeId));
    const row = this.db.prepare(`${NODE_SELECT} WHERE n.node_id=?`).get(nodeId) as NodeRow | undefined;
    if (!row) return null;
    // Consumers cannot opt out of the taint flag; false only suppresses expanded parent details.
    return { ...this.withTaints(row), parents: opts.checkUpstream === false ? [] : this.parents(nodeId) };
  }
  private parents(nodeId: string) {
    return this.db.prepare(`SELECT ${NEIGHBOR} FROM sf_truth_edges e JOIN sf_truth_nodes n ON n.node_id=e.parent_node_id
      WHERE e.child_node_id=? ORDER BY n.node_id,e.relation`).all(nodeId) as Neighbor[];
  }
  getProvenanceChain(nodeId: string, maxDepth = 6) {
    requireStudy(Number.isSafeInteger(maxDepth) && maxDepth >= 0);
    const node = this.getNode(nodeId);
    if (!node) return null;
    const ancestors: (Neighbor & { depth: number })[] = [];
    const edges: { parentNodeId: string; childNodeId: string; relation: Relation }[] = [];
    const seen = new Set([nodeId]), queue = [{ nodeId, depth: 0 }];
    for (let i = 0; i < queue.length; i++) {
      const curr = queue[i];
      if (curr.depth >= maxDepth) continue;
      for (const parent of curr.depth === 0 ? node.parents : this.parents(curr.nodeId)) {
        edges.push({ parentNodeId: parent.nodeId, childNodeId: curr.nodeId, relation: parent.relation });
        if (seen.has(parent.nodeId)) continue;
        seen.add(parent.nodeId);
        const entry = { ...parent, depth: curr.depth + 1 };
        ancestors.push(entry);
        queue.push(entry);
      }
    }
    const children = this.db.prepare(`SELECT ${NEIGHBOR} FROM sf_truth_edges e JOIN sf_truth_nodes n ON n.node_id=e.child_node_id
      WHERE e.parent_node_id=? ORDER BY n.node_id,e.relation`).all(nodeId) as Neighbor[];
    return { node, revisionCount: node.revisionCount, ancestors, edges, children,
      taintedByUpstream: node.taintedByUpstream, taintSources: node.taintSources };
  }
  listNodes(filter: { status?: Status; nodeKind?: NodeKind; limit?: number } = {}) {
    const { status, nodeKind, limit = 100 } = filter;
    requireStudy((status === undefined || NODE_STATUSES.includes(status)) && (nodeKind === undefined || NODE_KINDS.includes(nodeKind))
      && Number.isSafeInteger(limit) && limit > 0);
    const rows = this.db.prepare(`${NODE_SELECT} WHERE (? IS NULL OR n.status=?) AND (? IS NULL OR n.node_kind=?)
      ORDER BY n.updated_at DESC,n.node_id LIMIT ?`).all(status ?? null, status ?? null, nodeKind ?? null, nodeKind ?? null,
        Math.min(limit, 500)) as NodeRow[];
    return rows.map(row => this.withTaints(row));
  }
}
