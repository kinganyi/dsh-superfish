/**
 * Host-authorised growth-source selection (O7).
 *
 * The host owns selection, scope and access logging. Without an explicit host grant every
 * accessor is empty and `canPropose` is false — this module never scans a corpus, the vault
 * or the project list on its own.
 */
import { randomUUID } from "node:crypto";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { GrowthSelection, GrowthSourceInput } from "./growth.ts";

export interface GrowthSourceSelectionInput {
  readonly corpus?: readonly { volumeId?: string | null; segmentId: number }[];
  readonly knowledge?: readonly string[];
  readonly projects?: readonly string[];
  readonly evidence?: readonly { messageId: string; quote: string; habit?: string }[];
}

export interface GrowthSourceSelectionController extends GrowthSelection {
  /** Replace the host-authorised snapshot. Call only from a trusted host selection flow. */
  authorize(input: GrowthSourceSelectionInput): void;
  clear(): void;
  readonly canPropose: boolean;
  evidenceProvider(mode: "turn" | "periodic"): readonly GrowthSourceInput[];
}

export function createGrowthSourceSelection(db?: SqlDatabase, initial?: GrowthSourceSelectionInput): GrowthSourceSelectionController {
  type State = { corpus: { volumeId: string; segmentId: number }[]; knowledge: string[]; projects: string[];
    evidence: { messageId: string; quote: string; habit?: string }[] };
  let state: State = { corpus: [], knowledge: [], projects: [], evidence: [] };
  const audit = (kind: string, count: number) => {
    if (!db) return;
    try {
      db.prepare(`INSERT INTO sf_os_audit_log
        (audit_id,ts,category,action,target_id,actor,on_behalf_of,recorded_by,delegation_ref,detail_json)
        VALUES(?,?,'home_growth_source_access','read',?,?,?,?,?,?)`).run(randomUUID(), new Date().toISOString(), kind,
        "host:growth-source", "human:owner", "host:growth-source", `selection:${kind}`,
        JSON.stringify({ kind, count }));
    } catch { /* audit must not block a read of an already authorised source */ }
  };
  const assign = (input: GrowthSourceSelectionInput | undefined) => {
    state = {
      corpus: Array.isArray(input?.corpus) ? input!.corpus.map((c) => ({ volumeId: c.volumeId ?? "", segmentId: c.segmentId })) : [],
      knowledge: Array.isArray(input?.knowledge) ? input!.knowledge.map(String) : [],
      projects: Array.isArray(input?.projects) ? input!.projects.map(String) : [],
      evidence: Array.isArray(input?.evidence) ? input!.evidence.map((e) => ({ messageId: String(e.messageId),
        quote: String(e.quote), habit: e.habit === undefined ? undefined : String(e.habit) })) : [],
    };
  };
  assign(initial);
  return {
    get auditDb() { return db; },
    get canPropose() { return state.corpus.length > 0 || state.knowledge.length > 0 || state.projects.length > 0 || state.evidence.length > 0; },
    authorize(input) { assign(input); },
    clear() { state = { corpus: [], knowledge: [], projects: [], evidence: [] }; },
    corpus() { audit("corpus", state.corpus.length); return state.corpus.map((c) => ({ ...c })); },
    knowledge() { audit("knowledge", state.knowledge.length); return [...state.knowledge]; },
    projects() { audit("projects", state.projects.length); return [...state.projects]; },
    evidenceProvider(mode: "turn" | "periodic"): readonly GrowthSourceInput[] {
      if (mode !== "turn") return [];
      if (!state.evidence.length) return [];
      const out: GrowthSourceInput[] = [];
      for (const item of state.evidence) {
        try {
          const row = db?.prepare(`SELECT m.text FROM sf_os_main_messages m JOIN sf_os_chat_turns t
            ON t.turn_id=m.turn_id WHERE m.message_id=? AND m.role='user'`).get(item.messageId);
          if (!row || !String(row.text).includes(item.quote)) continue;
          out.push({ messageId: item.messageId, quote: item.quote, habit: item.habit ?? item.quote });
        } catch { /* unavailable database means no verified evidence */ }
      }
      return out;
    },
  };
}
