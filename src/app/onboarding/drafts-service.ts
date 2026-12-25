/**
 * Cold-start A draft generation (local rules), draft editing/merging and the two-stage
 * owner commit with fingerprint-protected rollback.
 *
 * The created preview projects live in the self-managed `sf_ob3_created_*` tables — the
 * formal `sf_projects` business table is never touched by this sample line.
 */
import { randomUUID } from "node:crypto";
import { sha256Hex } from "../../domain/hashing.ts";
import { buildOnboardingBubbles, classifyOnboardingSession } from "../../domain/onboarding/cluster.ts";
import type { OnboardingDraft, OnboardingSessionSummary } from "../../domain/onboarding/types.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { inImmediateTx } from "../../storage/sqlite-engine.ts";
import {
  getCreatedProject,
  listCreatedSessionAssignments,
  listCreatedWorklines,
} from "../../storage/onboarding-store.ts";
import { OnboardingError } from "./scan-service.ts";

export interface OwnerAttribution4 {
  readonly actor: string;
  readonly onBehalfOf: string;
  readonly recordedBy: string;
  readonly delegationRef: string;
}

interface TemplateDef {
  readonly suffix: string;
  readonly label: string;
  readonly goalText: string;
  readonly worklines: readonly string[];
  readonly bots: readonly { name: string; existing: boolean; botId?: string }[];
  readonly overlapHint?: string;
}

const TEMPLATES: readonly TemplateDef[] = [
  {
    suffix: "yanwen",
    label: "漫剧《言纹》",
    goalText: "做出一部让观众追下去的东方奇幻短剧，完成第 3 集全流程交付",
    worklines: ["剧本与台词", "画面与镜头", "声音与混音"],
    bots: [
      { name: "编剧阿纸", existing: true, botId: "bot-bianju-azhi" },
      { name: "海报设计师阿蓝", existing: true, botId: "bot-haibao-alan" },
      { name: "混音师小满", existing: false },
    ],
  },
  {
    suffix: "superfish",
    label: "SuperFish 插件研发",
    goalText: "把 SuperFish 3.0 插件做成每天都能用的桌面副驾",
    worklines: ["核心引擎", "路由与接口", "前端体验"],
    bots: [
      { name: "引擎工程师阿深", existing: true, botId: "bot-engine-ashen" },
      { name: "体验设计师阿晴", existing: false },
    ],
    overlapHint: "与现有项目『SuperFish自进化』重合度 78%，建议并入现有项目而非新建",
  },
  {
    suffix: "renovation",
    label: "家庭装修",
    goalText: "把新家的装修预算、设计与施工安排清楚",
    worklines: ["预算与采购", "设计方案", "施工跟进"],
    bots: [{ name: "装修管家阿筑", existing: false }],
  },
  {
    suffix: "codex",
    label: "Codex 外部协作",
    goalText: "把 Codex 外部协作的调研与实验结论沉淀下来",
    worklines: ["调研", "实验", "接口对接"],
    bots: [{ name: "调研助手阿查", existing: true, botId: "bot-diaoyan-acha" }],
  },
];

function templateFor(label: string): TemplateDef | undefined {
  return TEMPLATES.find((t) => t.label === label);
}

export function buildDraftsFromSessions(sessions: readonly OnboardingSessionSummary[], runId = "run"): OnboardingDraft[] {
  const bubbles = buildOnboardingBubbles(sessions);
  const drafts: OnboardingDraft[] = [];
  for (const bubble of bubbles) {
    const tpl = templateFor(bubble.label);
    if (!tpl) continue;
    const members = sessions.filter((s) => classifyOnboardingSession(s).label === bubble.label);
    const draftId = `draft_${runId}_${tpl.suffix}`;
    drafts.push({
      draftId,
      name: tpl.label,
      goalText: tpl.goalText,
      selected: true,
      worklines: tpl.worklines.map((name, i) => ({ id: `${draftId}_wl_${i + 1}`, name })),
      recommendedBots: tpl.bots.map((b) => ({ ...(b.botId ? { botId: b.botId } : {}), name: b.name, existing: b.existing, selected: true })),
      sessions: members.slice(0, 12).map((s) => ({ sessionId: s.sessionId, title: s.title, selected: true })),
      ...(tpl.overlapHint ? { overlapHint: tpl.overlapHint } : {}),
    });
  }
  return drafts;
}

interface DraftRow {
  draft_id: string; run_id: string; ordinal: number; name: string; goal_text: string; selected: number;
  worklines_json: string; recommended_bots_json: string; sessions_json: string;
  overlap_hint: string | null; merged_from_json: string | null;
}

function rowToDraft(row: DraftRow): OnboardingDraft {
  return {
    draftId: String(row.draft_id),
    name: String(row.name),
    goalText: String(row.goal_text),
    selected: Number(row.selected) === 1,
    worklines: JSON.parse(String(row.worklines_json ?? "[]")),
    recommendedBots: JSON.parse(String(row.recommended_bots_json ?? "[]")),
    sessions: JSON.parse(String(row.sessions_json ?? "[]")),
    ...(row.overlap_hint ? { overlapHint: String(row.overlap_hint) } : {}),
    ...(row.merged_from_json ? { mergedFrom: JSON.parse(String(row.merged_from_json)) } : {}),
  };
}

export interface OnboardingDraftServiceOptions {
  readonly db: SqlDatabase;
  readonly now?: () => string;
}

export class OnboardingDraftService {
  private readonly db: SqlDatabase;
  private readonly clock: () => string;

  constructor(options: OnboardingDraftServiceOptions) {
    this.db = options.db;
    this.clock = options.now ?? (() => new Date().toISOString());
  }

  private requireRun(runId: string): Record<string, unknown> {
    const row = this.db.prepare("SELECT * FROM sf_ob3_scan_runs WHERE run_id = ?").get(runId);
    if (!row) throw new OnboardingError("SCAN_RUN_NOT_FOUND", "这次扫描记录不存在。", 404);
    return row;
  }

  listDrafts(runId: string): OnboardingDraft[] {
    const rows = this.db.prepare("SELECT * FROM sf_ob3_drafts WHERE run_id = ? ORDER BY ordinal, draft_id").all(runId) as unknown as DraftRow[];
    return rows.map(rowToDraft);
  }

  private saveDrafts(runId: string, drafts: readonly OnboardingDraft[]): void {
    this.db.prepare("DELETE FROM sf_ob3_drafts WHERE run_id = ?").run(runId);
    const ts = this.clock();
    let i = 0;
    for (const d of drafts) {
      i += 1;
      this.db.prepare(
        "INSERT INTO sf_ob3_drafts (draft_id, run_id, ordinal, name, goal_text, selected, worklines_json, recommended_bots_json, sessions_json, overlap_hint, merged_from_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        String(d.draftId), runId, i, String(d.name), String(d.goalText), d.selected === false ? 0 : 1,
        JSON.stringify(d.worklines ?? []), JSON.stringify(d.recommendedBots ?? []), JSON.stringify(d.sessions ?? []),
        d.overlapHint ? String(d.overlapHint) : null,
        d.mergedFrom ? JSON.stringify(d.mergedFrom) : null, ts, ts,
      );
    }
  }

  generateDrafts(input: { runId: string; useModel?: boolean; approvedBudget?: boolean }): { runId: string; drafts: OnboardingDraft[]; modelNote: string } {
    const useModel = input.useModel === true;
    if (useModel && input.approvedBudget !== true) {
      throw new OnboardingError("MODEL_BUDGET_CONFIRM_REQUIRED", "要请 AI 帮忙起名归纳，请先确认这次预计的用量与费用。", 400);
    }
    this.requireRun(input.runId);
    const sessionsRow = this.db.prepare("SELECT sessions_json FROM sf_ob3_scan_runs WHERE run_id = ?").get(input.runId);
    let sessions: OnboardingSessionSummary[] = [];
    try { sessions = JSON.parse(String(sessionsRow?.sessions_json ?? "[]")) as OnboardingSessionSummary[]; } catch { sessions = []; }
    const drafts = buildDraftsFromSessions(sessions, input.runId.replace(/[^A-Za-z0-9]/g, "").slice(-10));
    if (drafts.length < 4) {
      // Fall back to the four canonical cards when the scan has no session set yet.
      const labels = ["漫剧《言纹》", "SuperFish 插件研发", "家庭装修", "Codex 外部协作"];
      const have = new Set(drafts.map((d) => d.name));
      for (const label of labels) {
        if (have.has(label)) continue;
        const tpl = templateFor(label)!;
        const draftId = `draft_${input.runId.replace(/[^A-Za-z0-9]/g, "").slice(-10)}_${tpl.suffix}`;
        drafts.push({
          draftId, name: tpl.label, goalText: tpl.goalText, selected: true,
          worklines: tpl.worklines.map((name, i) => ({ id: `${draftId}_wl_${i + 1}`, name })),
          recommendedBots: tpl.bots.map((b) => ({ ...(b.botId ? { botId: b.botId } : {}), name: b.name, existing: b.existing, selected: true })),
          sessions: [],
          ...(tpl.overlapHint ? { overlapHint: tpl.overlapHint } : {}),
        });
      }
    }
    this.saveDrafts(input.runId, drafts);
    const modelNote = useModel
      ? "样板环境本地规则模拟模型归纳结果（未调用外部模型）"
      : "本地规则命名（未调用模型）";
    return { runId: input.runId, drafts: this.listDrafts(input.runId), modelNote };
  }

  updateDrafts(input: { runId?: string; drafts: unknown }): { runId: string; drafts: OnboardingDraft[] } {
    if (!Array.isArray(input.drafts)) throw new OnboardingError("DRAFTS_INVALID", "草案列表格式不对。");
    const runId = input.runId && input.runId.length > 0
      ? input.runId
      : String(this.db.prepare("SELECT run_id FROM sf_ob3_scan_runs ORDER BY created_at DESC LIMIT 1").get()?.run_id ?? "");
    if (runId.length === 0) throw new OnboardingError("SCAN_RUN_NOT_FOUND", "没有可保存的草案。", 404);
    this.requireRun(runId);
    const cleaned: OnboardingDraft[] = [];
    for (const raw of input.drafts as Array<Record<string, unknown>>) {
      if (!raw || typeof raw !== "object") continue;
      cleaned.push({
        draftId: String(raw.draftId ?? `draft_${randomUUID()}`),
        name: String(raw.name ?? ""),
        goalText: String(raw.goalText ?? ""),
        selected: raw.selected !== false,
        worklines: Array.isArray(raw.worklines) ? raw.worklines as OnboardingDraft["worklines"] : [],
        recommendedBots: Array.isArray(raw.recommendedBots) ? raw.recommendedBots as OnboardingDraft["recommendedBots"] : [],
        sessions: Array.isArray(raw.sessions) ? raw.sessions as OnboardingDraft["sessions"] : [],
        ...(raw.overlapHint ? { overlapHint: String(raw.overlapHint) } : {}),
        ...(Array.isArray(raw.mergedFrom) ? { mergedFrom: raw.mergedFrom as string[] } : {}),
      });
    }
    this.saveDrafts(runId, cleaned);
    return { runId, drafts: this.listDrafts(runId) };
  }

  mergeDrafts(firstId: string, secondId: string): { merged: true; draft: OnboardingDraft; removedDraftId: string } {
    const rows = this.db.prepare("SELECT * FROM sf_ob3_drafts WHERE draft_id IN (?, ?)").all(firstId, secondId) as unknown as DraftRow[];
    const first = rows.find((r) => r.draft_id === firstId);
    const second = rows.find((r) => r.draft_id === secondId);
    if (!first || !second) throw new OnboardingError("DRAFT_NOT_FOUND", "要合并的草案不存在。", 404);
    if (first.run_id !== second.run_id) throw new OnboardingError("DRAFT_NOT_SAME_RUN", "只能合并同一批草案。", 400);
    const a = rowToDraft(first); const b = rowToDraft(second);
    const wlNames = new Set<string>(); const worklines = [];
    for (const w of [...a.worklines, ...b.worklines]) { if (!wlNames.has(w.name)) { wlNames.add(w.name); worklines.push(w); } }
    const botNames = new Set<string>(); const bots = [];
    for (const x of [...a.recommendedBots, ...b.recommendedBots]) { if (!botNames.has(x.name)) { botNames.add(x.name); bots.push(x); } }
    const sessIds = new Set<string>(); const sessions = [];
    for (const s of [...a.sessions, ...b.sessions]) { if (!sessIds.has(s.sessionId)) { sessIds.add(s.sessionId); sessions.push(s); } }
    const merged: OnboardingDraft = {
      draftId: a.draftId, name: a.name, goalText: a.goalText, selected: true,
      worklines, recommendedBots: bots, sessions,
      ...(a.overlapHint ?? b.overlapHint ? { overlapHint: a.overlapHint ?? b.overlapHint } : {}),
      mergedFrom: [firstId, secondId],
    };
    const next = this.listDrafts(String(first.run_id)).filter((d) => d.draftId !== secondId).map((d) => d.draftId === firstId ? merged : d);
    this.saveDrafts(String(first.run_id), next);
    return { merged: true, draft: merged, removedDraftId: secondId };
  }

  private snapshotOf(projectKey: string): { title: string; goalText: string; worklines: string[]; sessions: string[] } | null {
    const p = getCreatedProject(this.db, projectKey);
    if (!p) return null;
    return {
      title: p.title,
      goalText: p.goalText,
      worklines: listCreatedWorklines(this.db, projectKey).map((w) => w.name),
      sessions: listCreatedSessionAssignments(this.db, projectKey).map((s) => s.sessionId).sort(),
    };
  }

  private hashSnapshot(snapshot: unknown): string {
    return sha256Hex(JSON.stringify(snapshot));
  }

  commit(input: { runId: string; selectedDraftIds: readonly string[]; attribution: OwnerAttribution4 }): {
    batchId: string; createdProjects: Array<{ projectKey: string; title: string; streamCount: number; sessionCount: number }>;
    message: string; proposedByKind: string; skippedStaleIds?: string[];
  } {
    this.requireRun(input.runId);
    const ids = (input.selectedDraftIds ?? []).filter((x) => typeof x === "string");
    if (ids.length === 0) throw new OnboardingError("NO_DRAFT_SELECTED", "请先勾选要创建的项目草案。", 400);
    const byId = new Map(this.listDrafts(input.runId).map((d) => [d.draftId, d]));
    const chosen = ids.map((id) => byId.get(id)).filter((d): d is OnboardingDraft => Boolean(d));
    if (chosen.length === 0) throw new OnboardingError("DRAFT_NOT_FOUND", "勾选的草案不存在。", 404);
    const skippedStaleIds = [...new Set(ids.filter((id) => !byId.has(id)))].sort();
    const batchId = `ob3b_${randomUUID()}`;
    const ts = this.clock();
    const created: Array<{ projectKey: string; title: string; streamCount: number; sessionCount: number }> = [];
    inImmediateTx(this.db, () => {
      this.db.prepare(
        "INSERT INTO sf_ob3_commit_batches (batch_id, run_id, status, created_at, actor, on_behalf_of, recorded_by, delegation_ref, proposed_by_kind) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, 'bot')",
      ).run(batchId, input.runId, ts, input.attribution.actor, input.attribution.onBehalfOf, input.attribution.recordedBy, input.attribution.delegationRef);
      let i = 0;
      for (const d of chosen) {
        i += 1;
        const projectKey = `ob3p_${batchId.slice(-8)}_${i}`;
        const openUrl = `/superfish/v3/projects/${projectKey}`;
        this.db.prepare(
          "INSERT INTO sf_ob3_created_projects (project_key, batch_id, draft_id, title, goal_text, open_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(projectKey, batchId, d.draftId, d.name, d.goalText, openUrl, ts, ts);
        let w = 0;
        for (const wl of d.worklines) {
          w += 1;
          this.db.prepare("INSERT INTO sf_ob3_created_worklines (workline_id, project_key, batch_id, name, ordinal) VALUES (?, ?, ?, ?, ?)")
            .run(`${projectKey}_wl_${w}`, projectKey, batchId, wl.name, w);
        }
        let s = 0;
        for (const sess of d.sessions) {
          if (sess.selected === false) continue;
          s += 1;
          this.db.prepare("INSERT INTO sf_ob3_created_session_assignments (assignment_id, project_key, batch_id, session_id, title) VALUES (?, ?, ?, ?, ?)")
            .run(`${projectKey}_sa_${s}`, projectKey, batchId, sess.sessionId, sess.title);
        }
        const snapshot = this.snapshotOf(projectKey)!;
        this.db.prepare(
          "INSERT INTO sf_ob3_commit_items (item_id, batch_id, project_key, label, snapshot_json, snapshot_hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)",
        ).run(`${batchId}_item_${i}`, batchId, projectKey, d.name, JSON.stringify(snapshot), this.hashSnapshot(snapshot), ts);
        created.push({
          projectKey,
          title: d.name,
          streamCount: d.worklines.length,
          sessionCount: d.sessions.filter((x) => x.selected !== false).length,
        });
      }
      this.db.prepare(
        "INSERT INTO sf_ob3_audit_log (audit_id, ts, action, target_id, actor, on_behalf_of, recorded_by, delegation_ref, detail_json) VALUES (?, ?, 'onboarding_commit', ?, ?, ?, ?, ?, ?)",
      ).run(`oba_${randomUUID()}`, ts, batchId, input.attribution.actor, input.attribution.onBehalfOf, input.attribution.recordedBy, input.attribution.delegationRef, JSON.stringify({ proposedByKind: "bot", createdCount: created.length }));
    });
    return {
      batchId, createdProjects: created, proposedByKind: "bot",
      message: skippedStaleIds.length > 0
        ? `已创建 ${created.length} 个项目，另有 ${skippedStaleIds.length} 项已失效，已跳过。`
        : "已经为你建好啦！",
      ...(skippedStaleIds.length > 0 ? { skippedStaleIds } : {}),
    };
  }

  rollback(batchId: string, attribution: OwnerAttribution4): {
    rolledBack: true; removedCount: number; skippedEditedItems: Array<{ label: string; reason: string }>;
    removedWorklineCount: number; removedSessionCount: number;
  } {
    const batch = this.db.prepare("SELECT * FROM sf_ob3_commit_batches WHERE batch_id = ?").get(batchId);
    if (!batch) throw new OnboardingError("ONBOARDING_BATCH_NOT_FOUND", "找不到这批创建记录。", 404);
    if (String(batch.status) !== "active") throw new OnboardingError("ONBOARDING_BATCH_NOT_ACTIVE", "这批创建已经撤回过了。", 409);
    const items = this.db.prepare("SELECT * FROM sf_ob3_commit_items WHERE batch_id = ? AND status = 'active' ORDER BY item_id").all(batchId);
    const skippedEditedItems: Array<{ label: string; reason: string }> = [];
    let removedCount = 0;
    let removedWorklineCount = 0;
    let removedSessionCount = 0;
    const ts = this.clock();
    inImmediateTx(this.db, () => {
      for (const it of items) {
        const projectKey = String(it.project_key);
        const current = this.snapshotOf(projectKey);
        const same = current !== null && this.hashSnapshot(current) === String(it.snapshot_hash);
        if (!same) {
          skippedEditedItems.push({ label: String(it.label), reason: "你后来改过的内容已为你保留，未被撤回删掉" });
          this.db.prepare("UPDATE sf_ob3_commit_items SET status = 'skipped_edited', rolled_at = ? WHERE item_id = ?").run(ts, String(it.item_id));
          continue;
        }
        const wl = this.db.prepare("SELECT COUNT(*) AS n FROM sf_ob3_created_worklines WHERE project_key = ?").get(projectKey);
        const sa = this.db.prepare("SELECT COUNT(*) AS n FROM sf_ob3_created_session_assignments WHERE project_key = ?").get(projectKey);
        removedWorklineCount += Number(wl?.n ?? 0);
        removedSessionCount += Number(sa?.n ?? 0);
        this.db.prepare("DELETE FROM sf_ob3_created_worklines WHERE project_key = ?").run(projectKey);
        this.db.prepare("DELETE FROM sf_ob3_created_session_assignments WHERE project_key = ?").run(projectKey);
        this.db.prepare("DELETE FROM sf_ob3_created_projects WHERE project_key = ?").run(projectKey);
        this.db.prepare("UPDATE sf_ob3_commit_items SET status = 'rolled_back', rolled_at = ? WHERE item_id = ?").run(ts, String(it.item_id));
        removedCount += 1;
      }
      this.db.prepare("UPDATE sf_ob3_commit_batches SET status = 'rolled_back', removed_count = ?, skipped_count = ? WHERE batch_id = ?")
        .run(removedCount, skippedEditedItems.length, batchId);
      this.db.prepare(
        "INSERT INTO sf_ob3_audit_log (audit_id, ts, action, target_id, actor, on_behalf_of, recorded_by, delegation_ref, detail_json) VALUES (?, ?, 'onboarding_rollback', ?, ?, ?, ?, ?, ?)",
      ).run(`oba_${randomUUID()}`, ts, batchId, attribution.actor, attribution.onBehalfOf, attribution.recordedBy, attribution.delegationRef, JSON.stringify({ removedCount, skipped: skippedEditedItems.length }));
    });
    return { rolledBack: true, removedCount, skippedEditedItems, removedWorklineCount, removedSessionCount };
  }
}
