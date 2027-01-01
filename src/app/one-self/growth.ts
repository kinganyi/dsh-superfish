import { randomUUID } from "node:crypto";
import type { SuperfishEngine } from "../../domain/engine.ts";
import { sha256Hex } from "../../domain/hashing.ts";
import { containsUnredactedCredential } from "../../domain/redact.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { HomeOwnerGuard, OwnerAttribution, ProposalView } from "./types.ts";
import { OneSelfError } from "./errors.ts";

export type GrowthSource = "reflection" | "periodic" | "teaching" |
  "corpus_reflection" | "knowledge_distillation" | "project_review";
export interface GrowthEvidence {
  source: GrowthSource; messageId: string; quote: string; habit: string; scopeId: string; intentKey: string;
  readonly sourceRef?: string;
}
export interface GrowthSourceInput {
  readonly messageId: string;
  readonly quote: string;
  readonly habit: string;
  readonly scopeId?: string;
  /** Optional host-selected evidence fields for turn/periodic review. */
  readonly evidenceQuote?: string;
  readonly sourceRef?: string;
}
export interface GrowthSourcePorts {
  /** Host adapters must resolve only authorised evidence. No request-supplied text is trusted. */
  readonly corpusReflection?: () => readonly GrowthSourceInput[];
  readonly knowledgeDistillation?: () => readonly GrowthSourceInput[];
  readonly projectReview?: () => readonly GrowthSourceInput[];
  /** Turn auto-hook consumes host-injected evidenceProvider quotes; periodic review consumes host planner sourceRef message ids (see createCompanionTastePlanner). */
  readonly evidenceProvider?: (mode: "turn" | "periodic") => readonly GrowthSourceInput[];
}
/** The host owns selection, scope and access logging, not the planner or HTTP body. */
export interface GrowthSelection {
  corpus(): readonly { volumeId: string; segmentId: number }[];
  knowledge(): readonly string[];
  projects(): readonly string[];
  /** Optional control DB used to record rejected source-selection inputs. */
  readonly auditDb?: SqlDatabase;
}
type GrowthSourceEngine = Pick<SuperfishEngine,
  "readCorpusSegmentWithContext" | "getVaultDocDetail" | "getProjectDetail"> &
  Partial<Pick<SuperfishEngine, "listCorpusVolumes">>;
const PROJECT_ID = /^[a-z0-9][a-z0-9_-]{1,63}$/;
function rejectSourceInput(db: SqlDatabase | undefined, field: string, value: unknown): never {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  try {
    db?.prepare(`INSERT INTO sf_os_audit_log
      (audit_id,ts,category,action,target_id,actor,on_behalf_of,recorded_by,delegation_ref,detail_json)
      VALUES(?,?,?,'reject',NULL,?,?,?,?,?)`).run(
      randomUUID(), new Date().toISOString(), "home_growth_source_validation", "worker:one-self",
      "system:one-self", "one_self:growth-source", "input-validation",
      JSON.stringify({ field, valueSha256: sha256Hex(text), valueLength: text.length }),
    );
  } catch { /* rejection must remain deterministic even if the audit sink is unavailable */ }
  throw new OneSelfError("GROWTH_SOURCE_INVALID", "成长来源参数不合法。", 400);
}
export function createGrowthSourcePorts(engine: GrowthSourceEngine, selection: GrowthSelection,
  auditDb?: SqlDatabase): GrowthSourcePorts {
  const audit = auditDb ?? selection.auditDb;
  const auditAccess = (kind: string, count: number) => {
    try {
      audit?.prepare(`INSERT INTO sf_os_audit_log
        (audit_id,ts,category,action,target_id,actor,on_behalf_of,recorded_by,delegation_ref,detail_json)
        VALUES(?,?,'home_growth_source_access','read',?,?,?,?,?,?)`).run(randomUUID(), new Date().toISOString(),
        kind, "worker:one-self", "human:owner", "one_self:growth", `source:${kind}`, JSON.stringify({ kind, count }));
    } catch { /* audit sink failure never turns an authorised read into a crash */ }
  };
  const corpusSelection = () => {
    const rows = selection.corpus();
    auditAccess("corpus", Array.isArray(rows) ? rows.length : 0);
    if (!Array.isArray(rows)) rejectSourceInput(audit, "corpus", rows);
    for (const row of rows) {
      if (!row || typeof row !== "object" || !Number.isInteger(row.segmentId) || row.segmentId <= 0) {
        rejectSourceInput(audit, "segmentId", row?.segmentId);
      }
      if (row.volumeId !== undefined && row.volumeId !== null &&
          (typeof row.volumeId !== "string" || !row.volumeId.trim())) {
        rejectSourceInput(audit, "volumeId", row.volumeId);
      }
    }
    return rows;
  };
  const projectSelection = () => {
    const rows = selection.projects();
    auditAccess("projects", Array.isArray(rows) ? rows.length : 0);
    if (!Array.isArray(rows)) rejectSourceInput(audit, "projects", rows);
    for (const projectId of rows) {
      if (typeof projectId !== "string" || !PROJECT_ID.test(projectId.trim())) {
        rejectSourceInput(audit, "projectId", projectId);
      }
    }
    return rows;
  };
  return {
    corpusReflection() {
      return corpusSelection().slice(0, 20).flatMap(({ volumeId: rawVolumeId, segmentId }) => {
        const volumeId = (typeof rawVolumeId === "string" ? rawVolumeId.trim() : "") || "hot";
        const r = engine.readCorpusSegmentWithContext(segmentId, volumeId, 0);
        if (!r.ok || r.data.privacyTier !== "project_shared") return [];
        const s = r.data.segment;
        if (s.role !== "user" || s.volumeId !== volumeId || s.segmentId !== segmentId || s.recordKind !== "dialogue" ||
            s.shadowed || s.redactedCount || !isPreferenceMessage(s.text) || transient.test(s.text)) return [];
        return [{ messageId: s.pointer, quote: s.text, habit: s.text }];
      });
    },
    knowledgeDistillation() {
      const ids = selection.knowledge();
      auditAccess("knowledge", ids.length);
      return ids.slice(0, 20).flatMap(id => {
        const r = engine.getVaultDocDetail(id);
        if (!r.ok || r.data.docId !== id || !r.data.aiVisible || r.data.diskChanged || r.data.presence !== "present") return [];
        const quote = r.data.body.split(/\r?\n/).map(s => s.trim()).find(s => s.length >= 8 && !/^(#|---|来源：)/.test(s));
        return quote ? [{ messageId: `${id}@${r.data.currentVersion}`, quote, habit: `${r.data.title}：${quote}` }] : [];
      });
    },
    projectReview() {
      return projectSelection().slice(0, 20).flatMap(key => {
        const r = engine.getProjectDetail(key);
        if (!r.ok) return [];
        return (r.data.krDeliveries ?? []).filter(d => !d.evidenceChanged && !!d.decidedAt && !!d.decidedBy &&
          (d.lifecycle === "accepted" || d.lifecycle === "rejected") && d.decisionNote.trim()).slice(0, 5).map(d => ({
            messageId: `${d.projectId}:${d.deliveryId}`, quote: d.decisionNote,
            habit: `${r.data.project.name} · ${d.lifecycle === "accepted" ? "验收通过" : "退回修改"}：${d.decisionNote}`,
          }));
      });
    },
  };
}
type Decision = "adopt" | "edit_adopt" | "reject";
export interface EvolutionPort {
  readonly scopeId: string;
  propose(evidence: GrowthEvidence): { status: "proposed"; proposalId: string };
  decide(id: string, action: Decision, owner: OwnerAttribution, edit?: string): boolean;
  read(id: string): { status: string; body: string; effective: boolean } | null;
  /** Formal-idempotency recovery: find the original proposal for exactly this evidence intent. */
  findByIntent?(evidence: GrowthEvidence): { proposalId: string } | null;
}
type Engine = Pick<SuperfishEngine, "proposeEvolutionItem" | "getEvolutionProposal" | "rejectEvolutionProposal" |
  "adoptEvolutionProposal" | "getMemoryDetail">;
const proposer = "worker:one-self";
/** Formal admissions are authoritative. The home table holds only an evidence projection keyed by their real ids. */
export function createEvolutionPort(engine: Engine, scopeId = "bot:superfish", memoryDb?: SqlDatabase): EvolutionPort {
  function lookup(id: string) {
    const p = engine.getEvolutionProposal(id);
    return p.ok && p.data.scopeId === scopeId && p.data.proposedBy === proposer ? p.data : null;
  }
  function findByIntent(e: GrowthEvidence): { proposalId: string } | null {
    if (!memoryDb) return null;
    const rows = memoryDb.prepare(`SELECT proposal_id, source_refs_json FROM mem_admissions
      WHERE scope_id=? AND proposed_by=? AND body=? ORDER BY proposed_at ASC, proposal_id ASC`).all(scopeId, proposer, e.habit);
    for (const row of rows) {
      let refs: unknown = null;
      try { refs = JSON.parse(String(row.source_refs_json ?? "[]")); } catch { continue; }
      if (!Array.isArray(refs)) continue;
      const hit = refs.some((ref) => ref && typeof ref === "object"
        && (ref as Record<string, unknown>).intentKey === e.intentKey
        && (ref as Record<string, unknown>).messageId === e.messageId
        && (ref as Record<string, unknown>).source === e.source
        && (ref as Record<string, unknown>).quote === e.quote
        && (e.sourceRef === undefined || (ref as Record<string, unknown>).sourceRef === e.sourceRef));
      if (hit) return { proposalId: String(row.proposal_id) };
    }
    return null;
  }
  return {
    scopeId,
    propose(e) {
      // Boundary guard: even direct callers of the evolution port must never persist a
      // credential-bearing sourceRef into the formal source_refs JSON.
      const sourceRef = typeof e.sourceRef === "string" ? e.sourceRef.trim() : "";
      if (sourceRef.length > 0 && (sourceRef.length > 256 || /[\u0000-\u0020\u007f]/u.test(sourceRef)
        || containsUnredactedCredential(sourceRef) || sourceRef.includes("〔已脱敏"))) {
        throw new OneSelfError("GROWTH_SOURCE_INVALID", "成长来源参数不合法。", 400);
      }
      const lesson = e.source === "knowledge_distillation" || e.source === "project_review";
      const r = engine.proposeEvolutionItem({ scopeId, kind: lesson ? "lesson" : "preference",
        title: `${lesson ? "经验" : "对话偏好"}：${e.habit}`.slice(0, 80).toWellFormed(),
        body: e.habit, sourceRefs: [{ kind: "one_self", messageId: e.messageId, source: e.source,
          ...(sourceRef ? { sourceRef } : {}), quote: e.quote, intentKey: e.intentKey }],
        tags: ["one-self", e.source], proposedBy: proposer, proposerKind: "worker" });
      if (!r.ok || r.data.status !== "proposed") throw new OneSelfError("PROPOSAL_FAILED", "未取得正式提案回执。", 409);
      return { status: "proposed", proposalId: r.data.proposalId };
    },
    decide(proposalId, action, owner, editedBody) {
      if (!approvedOwners.has(owner) || lookup(proposalId)?.status !== "proposed") return false;
      const actor = { actorKind: "human" as const, actorId: owner.actor, attribution: { onBehalfOf: owner.onBehalfOf,
        recordedBy: owner.recordedBy, delegationRef: owner.delegationRef } };
      return action === "reject" ? engine.rejectEvolutionProposal({ ...actor, proposalId, reason: "未采纳本次习惯建议" }).ok
        : engine.adoptEvolutionProposal({ ...actor, proposalId, editedBody, humanApprovalVerified: true }).ok;
    },
    read(id) {
      const p = lookup(id);
      if (!p) return null;
      const m = p.publishedEntryId ? engine.getMemoryDetail(p.publishedEntryId) : null;
      const active = m?.ok && m.data.scopeId === scopeId && m.data.aiVisible && m.data.status === "active" ? m.data : null;
      return { status: p.status, body: active?.body ?? p.body, effective: !!active && ["admitted", "published"].includes(p.status) };
    },
    findByIntent,
  };
}

const approvedOwners = new WeakSet<OwnerAttribution>();
const transient = /仅(?:限)?这?次|仅本次|只(?:有|限)?这(?:一)?次|这回|本次|此次|这次|先不要记|不要记住|不必记住|别记|不要长期|不用记|临时/;
const explicitTeaching = /^(?:以后|今后|从现在起|请记住|记住|每次都|下次|一直都|默认|始终|务必|必须|禁止|请不要|不要再|别再|请统一|请始终)/u;
/** Questions and common colloquial idioms are not explicit teaching instructions. */
export function isExplicitTeachingInstruction(s: string): boolean {
  if (/[?？]/.test(s) || /(?:吗|呢)[\s。.!！]*$/u.test(s)) return false;
  if (/^(?:以后|下次)(?:再说|再看|再聊|的事|注意|一定|有空)/u.test(s)) return false;
  if (/^(?:禁止|严禁)(?:停车|吸烟|入内|通行|拍照|喧哗)/u.test(s)) return false;
  return explicitTeaching.test(s);
}
export const isPreferenceMessage = (s: string) => transient.test(s) || isExplicitTeachingInstruction(s);
const unavailable = () => new OneSelfError("EVOLUTION_UNAVAILABLE", "正式提案服务尚未连接，未修改长期偏好。", 503);
export class HomeGrowth {
  constructor(private readonly db: SqlDatabase, private readonly now: () => string, private readonly port?: EvolutionPort,
    private readonly sources: GrowthSourcePorts = {}, private readonly verifyOwner?: HomeOwnerGuard) {}

  private source(messageId: string) {
    const row = this.db.prepare(`SELECT m.text,m.turn_id,t.proposal_id FROM sf_os_main_messages m
      JOIN sf_os_chat_turns t ON t.turn_id=m.turn_id WHERE m.role='user' AND m.message_id=?`).get(messageId);
    if (!row) throw new OneSelfError("EVIDENCE_NOT_FOUND", "找不到对应的原话。", 404);
    return { text: String(row.text), turn: String(row.turn_id), proposalId: row.proposal_id ? String(row.proposal_id) : null };
  }

  /** Control-DB write-ahead intent: recorded before the formal proposal so retry can rebuild the projection. */
  private recordGrowthIntent(source: GrowthSource, messageId: string, quote: string, habit: string, scopeId: string, intentKey: string) {
    try {
      this.db.prepare(`INSERT OR IGNORE INTO sf_os_audit_log
        (audit_id,ts,category,action,target_id,actor,on_behalf_of,recorded_by,delegation_ref,detail_json)
        VALUES(?,?,'home_growth_intent','propose',NULL,?,?,?,?,?)`).run(`growth_intent_${intentKey}`, this.now(),
        proposer, scopeId, "one_self:growth", `evidence:${intentKey}`,
        JSON.stringify({ source, messageId, quote, habit, intentKey, scopeId }));
    } catch { /* best effort: a missing intent row must not block the formal proposal */ }
  }

  private writeMessageProjection(id: string, source: GrowthSource, habit: string, quote: string, turn: string,
    messageId: string, intentKey: string, scopeId: string) {
    inImmediateTx(this.db, () => {
      this.db.prepare(`INSERT OR IGNORE INTO sf_os_proposals (proposal_id,kind,habit_text,evidence_quote,status,created_at)
        VALUES(?,?,?,?,'proposed',?)`).run(id, source, habit, quote, this.now());
      this.db.prepare("UPDATE sf_os_chat_turns SET proposal_id=? WHERE turn_id=? AND proposal_id IS NULL").run(id, turn);
      this.db.prepare("UPDATE sf_os_main_messages SET meta_json=? WHERE message_id=?").run(JSON.stringify({ source, intentKey, scopeId, proposalId: id }), messageId);
    });
  }

  private writeSourceProjection(id: string, source: GrowthSource, habit: string, quote: string, messageId: string,
    intentKey: string, scopeId: string) {
    const auditId = `growth_${intentKey}`;
    inImmediateTx(this.db, () => {
      this.db.prepare(`INSERT OR IGNORE INTO sf_os_proposals (proposal_id,kind,habit_text,evidence_quote,status,created_at)
        VALUES(?,?,?,?,'proposed',?)`).run(id, source, habit, quote, this.now());
      this.db.prepare(`INSERT OR IGNORE INTO sf_os_audit_log(audit_id,ts,category,action,target_id,actor,on_behalf_of,recorded_by,delegation_ref,detail_json)
        VALUES(?,?,'home_growth_propose',?,?,?,?,'one_self:growth',?,?)`).run(auditId, this.now(), source, id, proposer, scopeId,
          `evidence:${intentKey}`, JSON.stringify({ source, messageId, intentKey, scopeId }));
    });
  }

  /** Only actual owner utterances are evidence. A user correction can have only one canonical intent per message. */
  fromMessage(messageId: string, mode: "turn" | "periodic" | "explicit", requestedQuote?: string): ProposalView | null {
    const { text, turn, proposalId } = this.source(messageId);
    if (requestedQuote !== undefined && (!requestedQuote.trim() || !text.includes(requestedQuote))) {
      throw new OneSelfError("EVIDENCE_QUOTE_MISMATCH", "引用的原话不在用户输入里，未生成提案。");
    }
    if (transient.test(text) || text.includes("〔已脱敏") || containsUnredactedCredential(text)) return null;
    let source: GrowthSource | null = null;
    let quoteSource = requestedQuote;
    if (mode === "turn") {
      // 回合后自动钩子只接受 host 注入、与当前消息绑定的 evidenceProvider 证据；无匹配证据不落提案。
      const evidence = this.sources.evidenceProvider?.("turn")?.find(
        item => item.messageId === messageId && typeof item.quote === "string" && item.quote.length > 0 && text.includes(item.quote));
      if (!evidence) return null;
      source = "reflection";
      quoteSource = evidence.quote;
    } else if (mode === "periodic") source = "periodic";
    else if (requestedQuote !== undefined) source = isExplicitTeachingInstruction(text) ? "teaching" : "reflection";
    else source = isExplicitTeachingInstruction(text) ? "teaching" : null;
    if (!source) return null;
    if (!this.port) throw unavailable();
    if (proposalId) return this.get(proposalId);
    const quote = (quoteSource || text).trim().slice(0, 480);
    if (quote.length < 4 || text.length > 2000) return null;
    const scopeId = this.port.scopeId;
    const intentKey = sha256Hex(JSON.stringify([scopeId, messageId, text.normalize("NFKC").replace(/\s+/g, "")]));
    const habit = source === "periodic" ? `留意这条反馈：${quote}` : quote;
    const prior = this.port.findByIntent?.({ source, quote, habit, messageId, scopeId, intentKey });
    if (prior?.proposalId) {
      this.writeMessageProjection(prior.proposalId, source, habit, quote, turn, messageId, intentKey, scopeId);
      return this.get(prior.proposalId);
    }
    this.recordGrowthIntent(source, messageId, quote, habit, scopeId, intentKey);
    const result = this.port.propose({ source, quote, habit, messageId, scopeId, intentKey });
    if (result?.status !== "proposed" || !result.proposalId?.trim() || this.port.read(result.proposalId)?.status !== "proposed") throw unavailable();
    const id = result.proposalId;
    this.writeMessageProjection(id, source, habit, quote, turn, messageId, intentKey, scopeId);
    return this.get(id);
  }

  private fromSource(source: Exclude<GrowthSource, "reflection" | "periodic" | "teaching">,
    input: GrowthSourceInput): ProposalView | null {
    const quote = typeof input.quote === "string" ? input.quote.trim() : "";
    const habit = typeof input.habit === "string" ? input.habit.trim() : "";
    const messageId = typeof input.messageId === "string" ? input.messageId.trim() : "";
    const sourceRef = typeof input.sourceRef === "string" ? input.sourceRef.trim() : "";
    if (quote.length < 4 || quote.length > 480 || !habit || habit.length > 1000 || !messageId || messageId.length > 512 ||
        [quote, habit, messageId].some(s => containsUnredactedCredential(s) || s.includes("〔已脱敏")) ||
        (sourceRef.length > 0 && (sourceRef.length > 256 || /[\u0000-\u0020\u007f]/u.test(sourceRef)
          || containsUnredactedCredential(sourceRef) || sourceRef.includes("〔已脱敏"))) ||
        (source === "corpus_reflection" && transient.test(quote))) return null;
    if (!this.port) throw unavailable();
    const scopeId = input.scopeId?.trim() || this.port.scopeId;
    if (scopeId !== this.port.scopeId) throw new OneSelfError("GROWTH_SCOPE_MISMATCH", "成长证据不属于当前本体范围。", 409);
    const intentKey = sha256Hex(JSON.stringify([scopeId, source, messageId, quote, habit]));
    const auditId = `growth_${intentKey}`;
    const recovered = this.port.findByIntent?.({ source, quote, habit, messageId, scopeId, intentKey, ...(sourceRef ? { sourceRef } : {}) });
    if (recovered?.proposalId) {
      this.writeSourceProjection(recovered.proposalId, source, habit, quote, messageId, intentKey, scopeId);
      return this.get(recovered.proposalId);
    }
    this.recordGrowthIntent(source, messageId, quote, habit, scopeId, intentKey);
    const previous = this.db.prepare("SELECT target_id FROM sf_os_audit_log WHERE audit_id=? AND category='home_growth_propose'").get(auditId);
    if (previous) {
      const existing = this.get(String(previous.target_id));
      if (!existing || existing.status === "unavailable") throw unavailable();
      return existing;
    }
    const result = this.port.propose({ source, quote, habit, messageId, scopeId, intentKey,
      ...(sourceRef ? { sourceRef } : {}) });
    const read = result?.proposalId ? this.port.read(result.proposalId) : null;
    if (result?.status !== "proposed" || !result.proposalId?.trim() || read?.status !== "proposed" || read.effective || read.body !== habit) {
      throw unavailable();
    }
    const id = result.proposalId;
    this.writeSourceProjection(id, source, habit, quote, messageId, intentKey, scopeId);
    return this.get(id);
  }

  private fromPort(source: Exclude<GrowthSource, "reflection" | "periodic" | "teaching">,
    port: (() => readonly GrowthSourceInput[]) | undefined): ProposalView[] {
    if (!port) throw new OneSelfError("GROWTH_SOURCE_UNAVAILABLE", "成长证据来源未接入。", 503);
    const rows = port();
    if (!Array.isArray(rows) || rows.length > 100) throw new OneSelfError("GROWTH_SOURCE_INVALID", "成长来源没有返回有效证据列表。", 502);
    return rows.map(row => this.fromSource(source, row)).filter((p): p is ProposalView => !!p);
  }

  generateFromCorpusReflection() { return this.fromPort("corpus_reflection", this.sources.corpusReflection); }
  generateFromKnowledgeDistillation() { return this.fromPort("knowledge_distillation", this.sources.knowledgeDistillation); }
  generateFromProjectReview() { return this.fromPort("project_review", this.sources.projectReview); }
  /** Three formal sources. Each source is independently injectable and returns proposed-only rows. */
  generateAllSources() {
    if (!this.sources.corpusReflection || !this.sources.knowledgeDistillation || !this.sources.projectReview) {
      throw new OneSelfError("GROWTH_SOURCE_UNAVAILABLE", "成长证据来源未全部接入。", 503);
    }
    return {
      corpusReflection: this.generateFromCorpusReflection(),
      knowledgeDistillation: this.generateFromKnowledgeDistillation(),
      projectReview: this.generateFromProjectReview(),
    };
  }

  reflect(input: { messageId?: unknown; message?: unknown; quote?: unknown }) {
    const quote = typeof input.quote === "string" ? input.quote : "";
    if (!quote.trim()) throw new OneSelfError("EVIDENCE_QUOTE_EMPTY", "请引用一段你的原话。");
    const id = typeof input.messageId === "string" && input.messageId ? input.messageId : String(this.db.prepare(
      `SELECT message_id FROM sf_os_main_messages WHERE role='user' AND (?='' OR text=?) ORDER BY seq DESC LIMIT 1`)
      .get(String(input.message ?? ""), String(input.message ?? ""))?.message_id ?? "");
    const proposal = this.fromMessage(id, "explicit", quote);
    if (!proposal) throw new OneSelfError("NO_LONG_TERM_INTENT", "本次意见不会改动长期偏好。", 409);
    return proposal;
  }

  get(id: string): ProposalView | null {
    const row = this.db.prepare("SELECT * FROM sf_os_proposals WHERE proposal_id=?").get(id);
    if (!row) return null;
    const p = this.port?.read(id);
    const status = !p ? "unavailable" : ["published", "admitted"].includes(p.status) ? "adopted" : p.status;
    return { proposalId: id, kind: String(row.kind), habitText: p?.body ?? String(row.habit_text), evidenceQuote: String(row.evidence_quote),
      status, createdAt: String(row.created_at), decidedAt: row.decided_at ? String(row.decided_at) : null,
      editedText: row.edited_text ? String(row.edited_text) : null };
  }
  list() {
    return { items: this.db.prepare("SELECT proposal_id FROM sf_os_proposals ORDER BY created_at,proposal_id").all().map(r => this.get(String(r.proposal_id))!) };
  }
  effective() {
    if (!this.port) return [];
    // Filter by formal effective state BEFORE applying the 40-item context budget: new pending or
    // rejected proposals must not push an older, still-effective preference out of the list.
    const out: string[] = [];
    const page = this.db.prepare("SELECT proposal_id FROM sf_os_proposals ORDER BY created_at DESC, proposal_id ASC LIMIT ? OFFSET ?");
    for (let offset = 0; out.length < 40; offset += 100) {
      const rows = page.all(100, offset) as Array<{ proposal_id?: unknown }>;
      if (!rows.length) break;
      for (const row of rows) {
        const p = this.port.read(String(row.proposal_id));
        if (p?.effective && ["published", "admitted"].includes(p.status)) out.push(p.body);
        if (out.length >= 40) break;
      }
    }
    return out;
  }
  decide(id: string, action: string, edit: unknown, actor?: OwnerAttribution) {
    if (!actor || !this.verifyOwner?.(actor) || ![actor.actor, actor.onBehalfOf, actor.recordedBy, actor.delegationRef].every(v => v?.trim())) {
      throw new OneSelfError("OWNER_REQUIRED", "请本人确认。", 403);
    }
    if (action !== "adopt" && action !== "edit_adopt" && action !== "reject") throw new OneSelfError("PROPOSAL_INVALID_ACTION", "提案决定动作无效。");
    if (!this.port) throw unavailable();
    const proposal = this.get(id);
    if (!proposal) throw new OneSelfError("PROPOSAL_NOT_FOUND", "找不到提案。", 404);
    const text = action === "edit_adopt" && typeof edit === "string" ? edit.trim() : undefined;
    if (action === "edit_adopt" && (!text || containsUnredactedCredential(text))) throw new OneSelfError("INVALID_EDIT", "请检查修改后的内容。");
    const status = action === "reject" ? "rejected" : "adopted";
    if (proposal.status !== "proposed") {
      // Recovery only for a partial failure where the formal decision succeeded but the local mirror/audit tx rolled back.
      // inImmediateTx keeps a rolled-back local row at status='proposed', so this never matches a completed prior decision.
      const local = this.db.prepare("SELECT status FROM sf_os_proposals WHERE proposal_id=?").get(id) as { status?: string } | undefined;
      if (local?.status === "proposed" && proposal.status === status) {
        this.writeLocalDecision(id, action, status, action === "edit_adopt" ? (proposal.habitText || text || null) : null, actor);
        return this.get(id)!;
      }
      throw new OneSelfError("PROPOSAL_ALREADY_DECIDED", "提案状态已改变。", 409);
    }
    approvedOwners.add(actor);
    try {
      if (!this.port.decide(id, action, actor, text)) throw new OneSelfError("DECISION_FAILED", "正式提案未能完成处理。", 409);
    } finally { approvedOwners.delete(actor); }
    if (this.get(id)?.status !== status) throw new OneSelfError("DECISION_UNVERIFIED", "未能核实决定。", 409);
    this.writeLocalDecision(id, action, status, text ?? null, actor);
    return this.get(id)!;
  }

  private writeLocalDecision(id: string, action: string, status: "rejected" | "adopted", editedText: string | null, actor: OwnerAttribution) {
    const ts = this.now();
    inImmediateTx(this.db, () => {
      this.db.prepare("UPDATE sf_os_proposals SET status=?,decided_at=?,edited_text=?,decision_action=? WHERE proposal_id=?")
        .run(status, ts, editedText, action, id);
      const auditId = `decide_${id}`;
      const existing = this.db.prepare("SELECT audit_id FROM sf_os_audit_log WHERE audit_id=?").get(auditId);
      if (!existing) {
        this.db.prepare(`INSERT INTO sf_os_audit_log(audit_id,ts,category,action,target_id,actor,on_behalf_of,recorded_by,delegation_ref)
          VALUES(?,?,'home_producer_decide',?,?,?,?,?,?)`).run(auditId, ts, action, id, actor.actor, actor.onBehalfOf, actor.recordedBy, actor.delegationRef);
      }
    });
  }
}
