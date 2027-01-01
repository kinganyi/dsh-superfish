/**
 * Deterministic preview seed for the One Self home page.
 * Counts match SAMPLE-3 API contract v1: artifact 2 / grant 2 / memory 3 / question 1.
 */
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";

const GRANT_OPTIONS_JSON = JSON.stringify([
  { action: "allow_once", label: "允许这一次" },
  { action: "allow_session", label: "本会话内同类都允许" },
  { action: "deny", label: "拒绝" },
]);

interface SeedInboxRow {
  id: string; kind: string; title: string; summary: string; source: string;
  grantDetail?: Record<string, string>; order: number;
}

const INBOX_SEED: readonly SeedInboxRow[] = [
  {
    id: "inbox-artifact-1", kind: "artifact", title: "第 3 集 V3 初剪 · 42 秒",
    summary: "导剪成片已交付，等你验收", source: "言纹 · 第 3 集 / 视频", order: 1,
  },
  {
    id: "inbox-artifact-2", kind: "artifact", title: "第 3 集分镜与台词对照表",
    summary: "表格已更新，等你确认", source: "言纹 · 第 3 集 / 分镜", order: 2,
  },
  {
    id: "inbox-grant-1", kind: "grant", title: "授权请求：新建 海报文案.md",
    summary: "她想在项目『言纹』目录里新建文件 海报文案.md", source: "言纹 · 第 3 集 / 剧本与台词", order: 3,
    grantDetail: {
      actionHumanText: "她想在项目『言纹』目录里新建文件 海报文案.md，大小约 2KB",
      reasonText: "给第 3 集写宣传文案",
      impactText: "只新建这一个文件，不会改动其他内容",
      targetName: "海报文案.md",
      targetDesc: "言纹 · 第 3 集 / 剧本与台词",
    },
  },
  {
    id: "inbox-grant-2", kind: "grant", title: "授权请求：生成海报草图",
    summary: "她想调用海报草图工具，给第 3 集写宣传文案", source: "言纹 · 第 3 集 / 宣传", order: 4,
    grantDetail: {
      actionHumanText: "她想用「海报草图」能力给第 3 集写宣传文案，只生成 1 张草稿",
      reasonText: "给第 3 集写宣传文案",
      impactText: "只读取素材并生成 1 张草图，不会外发",
      targetName: "海报草图工具",
      targetDesc: "言纹 · 第 3 集 / 宣传",
    },
  },
  { id: "inbox-memory-1", kind: "memory", title: "记忆提案：《言纹》的配色偏好", summary: "她记得你喜欢冷调海蓝与金色点缀", source: "记忆与知识", order: 5 },
  { id: "inbox-memory-2", kind: "memory", title: "记忆提案：第 3 集的人设口吻", summary: "她提议把台词口吻记成「克制、短句」", source: "记忆与知识", order: 6 },
  { id: "inbox-memory-3", kind: "memory", title: "记忆提案：周会时间", summary: "她猜你习惯周四下午开周会，请确认", source: "记忆与知识", order: 7 },
  { id: "inbox-question-1", kind: "question", title: "她有个小问题想问你", summary: "第 3 集的海报，想走清冷风还是热闹风？", source: "主页对话", order: 8 },
];

const PINNED_SEED = [
  { key: "yanwen-ep3", title: "言纹 · 第 3 集", pendingCount: 2, latest: "第 3 集 V3 初剪 · 42 秒", order: 1 },
  { key: "superfish-3", title: "SuperFish 3.0 插件", pendingCount: 1, latest: "3.0 样板验收清单", order: 2 },
  { key: "home-renovation", title: "家庭装修", pendingCount: 1, latest: "装修报价对比表", order: 3 },
] as const;

export interface OneSelfSeedResult {
  readonly inboxSeeded: number;
  readonly pinnedSeeded: number;
}

export function seedOneSelfPreview(db: SqlDatabase): OneSelfSeedResult {
  const ts = "2026-12-25T00:00:00.000Z";
  let inboxSeeded = 0;
  for (const row of INBOX_SEED) {
    const detail = row.grantDetail
      ? JSON.stringify({ ...row.grantDetail, options: JSON.parse(GRANT_OPTIONS_JSON) })
      : null;
    const res = db.prepare(
      "INSERT OR IGNORE INTO sf_os_home_inbox (id, kind, title, summary_text, source_label, grant_detail_json, status, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
    ).run(row.id, row.kind, row.title, row.summary, row.source, detail, row.order, ts);
    inboxSeeded += Number(res.changes);
  }
  let pinnedSeeded = 0;
  for (const p of PINNED_SEED) {
    const res = db.prepare(
      "INSERT OR IGNORE INTO sf_os_pinned_projects (project_key, title, pending_count, latest_artifact_name, sort_order) VALUES (?, ?, ?, ?, ?)",
    ).run(p.key, p.title, p.pendingCount, p.latest, p.order);
    pinnedSeeded += Number(res.changes);
  }
  db.prepare("INSERT OR IGNORE INTO sf_os_self_settings (id, keep_main_chat_clean, record_to_memory, updated_at) VALUES (1, 1, 1, ?)").run(ts);
  return { inboxSeeded, pinnedSeeded };
}
