/**
 * Sample 2 Backend — session-level runtime placement store (context card + runtime options).
 *
 * Key invariant this module exists for (fixes the `3879005` bug class):
 *   `POST /runtime/apply-batch` writes ONLY per-session overrides into
 *   `sf_session_runtime_overrides`; it MUST NEVER update `sf_bots` (the whole-BOT default).
 *   Reading a BotRuntimeRow joins the session override over the BOT default preference.
 *
 * Also hosts the idempotent sample-2 schema helper `ensureSample2Schema(db)` and the
 * synthetic demo seed `seedSample2Preview(db)` for every sample-2 table.
 */
import {
  SAMPLE2_MAIN_SESSION_UID,
  SAMPLE2_PROJECT_KEY,
  SAMPLE2_PROJECT_NAME,
  type BotRuntimeRow,
  type BotRuntimeSource,
  type BotRuntimeStatus,
  type ContextCardData,
  type ContextStreamOption,
  type RuntimeOption,
  resolveRuntimeSelection,
} from "../domain/bot-provisioning.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export const SAMPLE2_EXPLICIT_SOURCE_LABEL = "显式指定（覆盖伙伴默认偏好）" as const;
export const SAMPLE2_INHERITED_SOURCE_LABEL = "继承自会话设置" as const;
export const SAMPLE2_NEXT_SOURCE_LABEL = "会话显式设置" as const;

/** The complete list of tables owned by sample 2 (all `CREATE TABLE IF NOT EXISTS`). */
export const SAMPLE2_TABLES = [
  "sf_s2_streams",
  "sf_s2_session_streams",
  "sf_s2_bot_runtime",
  "sf_s2_runtime_devices",
  "sf_s2_runtime_agents",
  "sf_session_runtime_overrides",
  "sf_forward_records",
  "sf_forward_drafts",
  "sf_bot_provision_sagas",
  "sf_s2_steering_state",
  "sf_s2_steering_messages",
  "sf_s2_seat_assignments",
  "sf_s2_seed_meta",
] as const;

const SAMPLE2_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sf_s2_streams (
  stream_id   TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  stream_name TEXT NOT NULL,
  sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_s2_session_streams (
  session_uid  TEXT PRIMARY KEY,
  project_key  TEXT NOT NULL,
  project_name TEXT NOT NULL,
  stream_id    TEXT NOT NULL,
  stream_name  TEXT NOT NULL,
  session_title TEXT NOT NULL,
  session_role  TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_s2_bot_runtime (
  bot_id              TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  helmet_color        TEXT,
  session_uid         TEXT NOT NULL UNIQUE,
  device_id           TEXT NOT NULL,
  device_label        TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  agent_label         TEXT NOT NULL,
  model_label         TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('idle','running','standby','external_bridge')),
  current_task_text   TEXT NOT NULL DEFAULT '',
  runtime_source      TEXT NOT NULL DEFAULT 'peer_default' CHECK (runtime_source IN ('inherited','explicit','peer_default')),
  runtime_source_label TEXT NOT NULL DEFAULT '',
  location_hint       TEXT NOT NULL DEFAULT '',
  responsibility      TEXT NOT NULL DEFAULT '',
  context_role        TEXT NOT NULL DEFAULT 'peer' CHECK (context_role IN ('lead','peer','pm','member')),
  sort_order          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_s2_runtime_devices (
  device_id    TEXT PRIMARY KEY,
  device_label TEXT NOT NULL,
  sort_order   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_s2_runtime_agents (
  agent_id      TEXT PRIMARY KEY,
  device_id     TEXT NOT NULL,
  agent_label   TEXT NOT NULL,
  models_json   TEXT NOT NULL CHECK (json_valid(models_json)),
  default_model TEXT NOT NULL,
  sort_order    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_session_runtime_overrides (
  session_uid   TEXT PRIMARY KEY,
  device_id     TEXT NOT NULL,
  device_label  TEXT NOT NULL,
  agent_id      TEXT NOT NULL,
  agent_label   TEXT NOT NULL,
  model_label   TEXT NOT NULL,
  runtime_source TEXT NOT NULL DEFAULT 'explicit' CHECK (runtime_source = 'explicit'),
  updated_at    TEXT NOT NULL,
  updated_by    TEXT NOT NULL DEFAULT 'owner'
);

CREATE TABLE IF NOT EXISTS sf_forward_records (
  forward_id        TEXT PRIMARY KEY,
  request_id        TEXT NOT NULL UNIQUE,
  kind              TEXT NOT NULL CHECK (kind IN ('to_peer','to_session','cross_tool')),
  source_label      TEXT NOT NULL,
  source_session_uid TEXT,
  text              TEXT NOT NULL,
  note              TEXT,
  target_bot_id     TEXT,
  target_session_uid TEXT,
  immediate_send    INTEGER NOT NULL DEFAULT 0 CHECK (immediate_send IN (0,1)),
  mode              TEXT NOT NULL CHECK (mode IN ('sent_to_peer','placed_in_draft','sent_to_session','copy_card')),
  draft_text        TEXT,
  copy_markdown     TEXT,
  open_session_url  TEXT,
  delivery_count    INTEGER NOT NULL DEFAULT 0 CHECK (delivery_count >= 0),
  receipt_message   TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_forward_records_created ON sf_forward_records (created_at DESC);

CREATE TABLE IF NOT EXISTS sf_forward_drafts (
  target_session_uid TEXT PRIMARY KEY,
  draft_text    TEXT NOT NULL,
  request_id    TEXT NOT NULL,
  source_label  TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_bot_provision_sagas (
  client_request_id TEXT PRIMARY KEY,
  project_key       TEXT NOT NULL,
  name              TEXT NOT NULL,
  responsibility    TEXT NOT NULL,
  device_id         TEXT NOT NULL,
  agent_id          TEXT NOT NULL,
  model             TEXT,
  status            TEXT NOT NULL CHECK (status IN ('running','succeeded','failed')),
  steps_json        TEXT NOT NULL CHECK (json_valid(steps_json)),
  bot_id            TEXT,
  session_uid       TEXT,
  membership_id     TEXT,
  error             TEXT,
  attempt_count     INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_s2_steering_state (
  project_key  TEXT PRIMARY KEY,
  unread_count INTEGER NOT NULL DEFAULT 0,
  todo_count   INTEGER NOT NULL DEFAULT 0,
  member_count INTEGER NOT NULL DEFAULT 0,
  hop_blocked  INTEGER NOT NULL DEFAULT 0 CHECK (hop_blocked IN (0,1)),
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_s2_steering_messages (
  message_id        TEXT PRIMARY KEY,
  project_key       TEXT NOT NULL,
  author            TEXT NOT NULL,
  text              TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  source_session_uid TEXT,
  source_label      TEXT,
  kind              TEXT NOT NULL CHECK (kind IN ('discussion','todo')),
  sort_order        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_s2_seat_assignments (
  assignment_id TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  bot_id        TEXT NOT NULL,
  session_uid   TEXT,
  membership_id TEXT NOT NULL,
  seat_key      TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','released')),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (project_id, seat_key)
);

CREATE TABLE IF NOT EXISTS sf_s2_seed_meta (
  seed_key  TEXT PRIMARY KEY,
  seeded_at TEXT NOT NULL
);
`;

/** Idempotent sample-2 schema helper: safe to call repeatedly and after `ensureMigrations`. */
export function ensureSample2Schema(db: SqlDatabase): void {
  db.exec(SAMPLE2_SCHEMA_SQL);
}

const SEED_TIMESTAMP = "2026-12-24T18:00:00.000Z";

interface SeedBot {
  readonly botId: string;
  readonly name: string;
  readonly helmetColor: string;
  readonly sessionUid: string;
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly agentId: string;
  readonly agentLabel: string;
  readonly modelLabel: string;
  readonly status: BotRuntimeStatus;
  readonly currentTaskText: string;
  readonly runtimeSource: BotRuntimeSource;
  readonly runtimeSourceLabel: string;
  readonly locationHint: string;
  readonly responsibility: string;
  readonly contextRole: "lead" | "peer" | "pm";
  readonly sortOrder: number;
}

const SEED_BOTS: readonly SeedBot[] = [
  {
    botId: "bot_paper",
    name: "编剧阿纸",
    helmetColor: "#F45B24",
    sessionUid: "sess_writer",
    deviceId: "dev_local_desktop",
    deviceLabel: "本机 DESKTOP",
    agentId: "agent_dsh_native",
    agentLabel: "DSH 原生",
    modelLabel: "deepseek-flash",
    status: "idle",
    currentTaskText: "打磨第 3 集台词与节奏",
    runtimeSource: "inherited",
    runtimeSourceLabel: "继承自会话设置",
    locationHint: "本机 DESKTOP · DSH 原生",
    responsibility: "负责第 3 集台词与剧本打磨",
    contextRole: "lead",
    sortOrder: 1,
  },
  {
    botId: "bot_storyboard",
    name: "分镜师老白",
    helmetColor: "#1F4FD8",
    sessionUid: "sess_storyboard",
    deviceId: "dev_win_studio_02",
    deviceLabel: "远端工作站 WIN-STUDIO-02",
    agentId: "agent_codex_cli",
    agentLabel: "Codex CLI",
    modelLabel: "gpt-5.2-codex",
    status: "idle",
    currentTaskText: "",
    runtimeSource: "peer_default",
    runtimeSourceLabel: "伙伴默认设置",
    locationHint: "远端工作站 WIN-STUDIO-02 · Codex CLI",
    responsibility: "负责第 3 集分镜与镜头设计",
    contextRole: "peer",
    sortOrder: 2,
  },
  {
    botId: "bot_cutter",
    name: "剪辑阿剪",
    helmetColor: "#0F7350",
    sessionUid: "sess_cutter",
    deviceId: "dev_local_desktop",
    deviceLabel: "本机 DESKTOP",
    agentId: "agent_claude_code",
    agentLabel: "Claude Code",
    modelLabel: "claude-sonnet-4-5",
    status: "running",
    currentTaskText: "重绘 24 秒牌匾镜头",
    runtimeSource: "peer_default",
    runtimeSourceLabel: "伙伴默认设置",
    locationHint: "本机 DESKTOP · Claude Code",
    responsibility: "负责第 3 集剪辑与画面修复",
    contextRole: "peer",
    sortOrder: 3,
  },
  {
    botId: "bot_mixer",
    name: "混音师小满",
    helmetColor: "#7C3AED",
    sessionUid: "sess_mixer",
    deviceId: "dev_win_studio_02",
    deviceLabel: "远端工作站 WIN-STUDIO-02",
    agentId: "agent_codex_cli",
    agentLabel: "Codex CLI",
    modelLabel: "gpt-5.2-codex",
    status: "standby",
    currentTaskText: "",
    runtimeSource: "peer_default",
    runtimeSourceLabel: "伙伴默认设置",
    locationHint: "远端工作站 WIN-STUDIO-02 · Codex CLI",
    responsibility: "负责第 3 集混音与声音设计",
    contextRole: "peer",
    sortOrder: 4,
  },
  {
    botId: "bot_external",
    name: "外部协作伙伴",
    helmetColor: "#6B7280",
    sessionUid: "sess_external",
    deviceId: "dev_workbuddy_bridge",
    deviceLabel: "WorkBuddy 外部桥（只读桥接收）",
    agentId: "agent_workbuddy_bridge",
    agentLabel: "WorkBuddy 外部桥",
    modelLabel: "只读接收",
    status: "external_bridge",
    currentTaskText: "",
    runtimeSource: "peer_default",
    runtimeSourceLabel: "外部桥固定",
    locationHint: "WorkBuddy 外部桥（只读桥接收）",
    responsibility: "负责外部协作信息的只读转达",
    contextRole: "peer",
    sortOrder: 5,
  },
  {
    botId: "bot_pm",
    name: "项目经理阿舵",
    helmetColor: "#B45309",
    sessionUid: "sess_pm",
    deviceId: "dev_local_desktop",
    deviceLabel: "本机 DESKTOP",
    agentId: "agent_dsh_native",
    agentLabel: "DSH 原生",
    modelLabel: "deepseek-flash",
    status: "idle",
    currentTaskText: "统筹第 3 集交付进度",
    runtimeSource: "inherited",
    runtimeSourceLabel: "继承自会话设置",
    locationHint: "本机 DESKTOP · DSH 原生",
    responsibility: "统筹第 3 集交付进度",
    contextRole: "pm",
    sortOrder: 0,
  },
];

const SEED_SESSIONS: readonly {
  readonly sessionUid: string;
  readonly botId: string;
  readonly streamId: string;
  readonly streamName: string;
  readonly title: string;
  readonly role: string;
}[] = [
  { sessionUid: "sess_writer", botId: "bot_paper", streamId: "line_script", streamName: "剧本工作线", title: "编剧工作台", role: "编剧" },
  { sessionUid: "sess_storyboard", botId: "bot_storyboard", streamId: "line_visual", streamName: "画面与镜头", title: "分镜工作台", role: "分镜师" },
  { sessionUid: "sess_cutter", botId: "bot_cutter", streamId: "line_visual", streamName: "画面与镜头", title: "剪辑工作台", role: "剪辑师" },
  { sessionUid: "sess_mixer", botId: "bot_mixer", streamId: "line_audio", streamName: "声音与混音", title: "混音工作台", role: "混音师" },
  { sessionUid: "sess_external", botId: "bot_external", streamId: "line_audio", streamName: "声音与混音", title: "外部协作桥", role: "外部协作伙伴" },
  { sessionUid: "sess_pm", botId: "bot_pm", streamId: "line_script", streamName: "剧本工作线", title: "项目推进组", role: "项目经理" },
];

const SEED_STEERING_MESSAGES: readonly {
  readonly messageId: string;
  readonly author: string;
  readonly text: string;
  readonly createdAt: string;
  readonly sourceSessionUid: string;
  readonly sourceLabel: string;
  readonly kind: "discussion" | "todo";
  readonly sortOrder: number;
}[] = [
  {
    messageId: "stm_d1",
    author: "编剧阿纸",
    text: "第 3 集开场旁白已按上一轮意见改到第三稿，请导演组看看节奏。",
    createdAt: "2026-12-24T09:30:00.000Z",
    sourceSessionUid: "sess_writer",
    sourceLabel: "编剧工作台",
    kind: "discussion",
    sortOrder: 1,
  },
  {
    messageId: "stm_d2",
    author: "分镜师老白",
    text: "24 秒牌匾镜头重绘完成，已交给剪辑阿剪继续合成。",
    createdAt: "2026-12-24T10:05:00.000Z",
    sourceSessionUid: "sess_storyboard",
    sourceLabel: "分镜工作台",
    kind: "discussion",
    sortOrder: 2,
  },
  {
    messageId: "stm_d3",
    author: "剪辑阿剪",
    text: "牌匾镜头预计今天下午合成完毕，请混音师小满准备接片。",
    createdAt: "2026-12-24T10:40:00.000Z",
    sourceSessionUid: "sess_cutter",
    sourceLabel: "剪辑工作台",
    kind: "discussion",
    sortOrder: 3,
  },
  {
    messageId: "stm_t1",
    author: "项目推进组",
    text: "确认第 3 集片头字幕的最终写法",
    createdAt: "2026-12-24T08:00:00.000Z",
    sourceSessionUid: "sess_writer",
    sourceLabel: "编剧工作台",
    kind: "todo",
    sortOrder: 11,
  },
  {
    messageId: "stm_t2",
    author: "项目推进组",
    text: "核对 24 秒牌匾镜头的重绘效果",
    createdAt: "2026-12-24T08:10:00.000Z",
    sourceSessionUid: "sess_storyboard",
    sourceLabel: "分镜工作台",
    kind: "todo",
    sortOrder: 12,
  },
  {
    messageId: "stm_t3",
    author: "项目推进组",
    text: "补齐第 3 集音效清单",
    createdAt: "2026-12-24T08:20:00.000Z",
    sourceSessionUid: "sess_mixer",
    sourceLabel: "混音工作台",
    kind: "todo",
    sortOrder: 13,
  },
  {
    messageId: "stm_t4",
    author: "项目推进组",
    text: "整理第 3 集宣传海报需求",
    createdAt: "2026-12-24T08:30:00.000Z",
    sourceSessionUid: "sess_pm",
    sourceLabel: "项目推进组",
    kind: "todo",
    sortOrder: 14,
  },
  {
    messageId: "stm_t5",
    author: "项目推进组",
    text: "确认成片交付清单",
    createdAt: "2026-12-24T08:40:00.000Z",
    sourceSessionUid: "sess_pm",
    sourceLabel: "项目推进组",
    kind: "todo",
    sortOrder: 15,
  },
];

/**
 * Seed the complete synthetic sample-2 demo dataset. Idempotent (`INSERT OR IGNORE`).
 * Order: projects -> streams -> bots -> sessions -> runtime options -> memberships/seats ->
 * steering messages -> statuses. Safe to call after `ensureMigrations(db, 'control')`.
 */
export function seedSample2Preview(db: SqlDatabase): void {
  ensureSample2Schema(db);
  const ts = SEED_TIMESTAMP;

  db.prepare(
    `INSERT OR IGNORE INTO sf_projects (project_id, key, name, type, content_kind, status, default_bot_id, created_at, updated_at)
     VALUES (?, ?, ?, 'content', 'video', 'active', ?, ?, ?)`,
  ).run(SAMPLE2_PROJECT_KEY, SAMPLE2_PROJECT_KEY, SAMPLE2_PROJECT_NAME, "bot_pm", ts, ts);

  const seedStreams = [
    ["line_script", "剧本工作线", 1],
    ["line_visual", "画面与镜头", 2],
    ["line_audio", "声音与混音", 3],
  ] as const;
  for (const [streamId, streamName, order] of seedStreams) {
    db.prepare(
      `INSERT OR IGNORE INTO sf_s2_streams (stream_id, project_key, stream_name, sort_order) VALUES (?, ?, ?, ?)`,
    ).run(streamId, SAMPLE2_PROJECT_KEY, streamName, order);
    db.prepare(
      `INSERT OR IGNORE INTO sf_streams (stream_id, project_id, key, name, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)`,
    ).run(streamId, SAMPLE2_PROJECT_KEY, streamId, streamName, ts);
  }

  for (const bot of SEED_BOTS) {
    db.prepare(
      `INSERT OR IGNORE INTO sf_bots (bot_id, name, scope_kind, scope_id, status, created_by, created_at)
       VALUES (?, ?, 'project', ?, 'active', 'sample2-preview', ?)`,
    ).run(bot.botId, bot.name, SAMPLE2_PROJECT_KEY, ts);
    db.prepare(
      `INSERT OR IGNORE INTO sf_s2_bot_runtime
         (bot_id, name, helmet_color, session_uid, device_id, device_label, agent_id, agent_label, model_label,
          status, current_task_text, runtime_source, runtime_source_label, location_hint, responsibility, context_role, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      bot.botId, bot.name, bot.helmetColor, bot.sessionUid, bot.deviceId, bot.deviceLabel, bot.agentId,
      bot.agentLabel, bot.modelLabel, bot.status, bot.currentTaskText, bot.runtimeSource, bot.runtimeSourceLabel,
      bot.locationHint, bot.responsibility, bot.contextRole, bot.sortOrder,
    );
  }

  for (const session of SEED_SESSIONS) {
    const bot = SEED_BOTS.find((entry) => entry.botId === session.botId);
    if (!bot) continue;
    db.prepare(
      `INSERT OR IGNORE INTO sf_sessions (session_uid, host, session_id, session_key, bot_id, project_id, stream_id, title, status, opened_at, last_seen_at)
       VALUES (?, 'superfish-sample2', ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    ).run(session.sessionUid, session.sessionUid, session.sessionUid, session.botId, SAMPLE2_PROJECT_KEY, session.streamId, session.title, ts, ts);
    db.prepare(
      `INSERT OR IGNORE INTO sf_s2_session_streams
         (session_uid, project_key, project_name, stream_id, stream_name, session_title, session_role, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(session.sessionUid, SAMPLE2_PROJECT_KEY, SAMPLE2_PROJECT_NAME, session.streamId, session.streamName, session.title, session.role, ts);
  }

  const seedDevices = [
    ["dev_local_desktop", "本机 DESKTOP", 1],
    ["dev_win_studio_02", "远端工作站 WIN-STUDIO-02", 2],
  ] as const;
  for (const [deviceId, deviceLabel, order] of seedDevices) {
    db.prepare(
      `INSERT OR IGNORE INTO sf_s2_runtime_devices (device_id, device_label, sort_order) VALUES (?, ?, ?)`,
    ).run(deviceId, deviceLabel, order);
  }
  const seedAgents = [
    ["agent_dsh_native", "dev_local_desktop", "DSH 原生", ["deepseek-flash"], "deepseek-flash", 1],
    ["agent_claude_code", "dev_local_desktop", "Claude Code", ["claude-sonnet-4-5"], "claude-sonnet-4-5", 2],
    ["agent_codex_cli", "dev_win_studio_02", "Codex CLI", ["gpt-5.2-codex"], "gpt-5.2-codex", 1],
  ] as const;
  for (const [agentId, deviceId, agentLabel, models, defaultModel, order] of seedAgents) {
    db.prepare(
      `INSERT OR IGNORE INTO sf_s2_runtime_agents (agent_id, device_id, agent_label, models_json, default_model, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(agentId, deviceId, agentLabel, JSON.stringify(models), defaultModel, order);
  }

  for (const bot of SEED_BOTS) {
    const membershipId = bot.contextRole === "pm" ? "pmb_s2_pm" : `pmb_s2_${bot.botId}`;
    const role = bot.contextRole === "pm" ? "pm" : "worker";
    db.prepare(
      `INSERT OR IGNORE INTO sf_project_memberships
         (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'active', 'sample2-preview', ?, ?)`,
    ).run(membershipId, SAMPLE2_PROJECT_KEY, bot.botId, role, bot.sessionUid, role === "pm" ? "super-agent-pm" : "standard", bot.name, ts, ts);
    db.prepare(
      `INSERT OR IGNORE INTO sf_s2_seat_assignments
         (assignment_id, project_id, bot_id, session_uid, membership_id, seat_key, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    ).run(`seat_s2_${bot.botId}`, SAMPLE2_PROJECT_KEY, bot.botId, bot.sessionUid, membershipId, bot.contextRole === "pm" ? "pm" : `worker:${bot.botId}`, ts, ts);
  }

  db.prepare(
    `INSERT OR IGNORE INTO sf_s2_steering_state (project_key, unread_count, todo_count, member_count, hop_blocked, updated_at)
     VALUES (?, 2, 5, 6, 0, ?)`,
  ).run(SAMPLE2_PROJECT_KEY, ts);

  for (const message of SEED_STEERING_MESSAGES) {
    db.prepare(
      `INSERT OR IGNORE INTO sf_s2_steering_messages
         (message_id, project_key, author, text, created_at, source_session_uid, source_label, kind, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(message.messageId, SAMPLE2_PROJECT_KEY, message.author, message.text, message.createdAt, message.sourceSessionUid, message.sourceLabel, message.kind, message.sortOrder);
  }

  db.prepare(`INSERT OR IGNORE INTO sf_s2_seed_meta (seed_key, seeded_at) VALUES ('sample2-preview-v1', ?)`).run(ts);
}

// ---------------------------------------------------------------------------
// Read models (BotRuntimeRow join: session override wins over BOT default)
// ---------------------------------------------------------------------------

interface JoinedBotRow extends Record<string, unknown> {
  readonly o_session_uid?: unknown;
  readonly o_device_id?: unknown;
  readonly o_device_label?: unknown;
  readonly o_agent_id?: unknown;
  readonly o_agent_label?: unknown;
  readonly o_model_label?: unknown;
}

function toText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function mapJoinedBotRow(row: JoinedBotRow): BotRuntimeRow {
  const hasOverride = row.o_session_uid !== null && row.o_session_uid !== undefined;
  const deviceId = hasOverride ? String(row.o_device_id) : String(row.device_id);
  const deviceLabel = hasOverride ? String(row.o_device_label) : String(row.device_label);
  const agentId = hasOverride ? String(row.o_agent_id) : String(row.agent_id);
  const agentLabel = hasOverride ? String(row.o_agent_label) : String(row.agent_label);
  const modelLabel = hasOverride ? String(row.o_model_label) : String(row.model_label);
  const runtimeSource: BotRuntimeSource = hasOverride
    ? "explicit"
    : (String(row.runtime_source) as BotRuntimeSource);
  const runtimeSourceLabel = hasOverride
    ? SAMPLE2_EXPLICIT_SOURCE_LABEL
    : String(row.runtime_source_label);
  return {
    botId: String(row.bot_id),
    name: String(row.name),
    helmetColor: row.helmet_color === null || row.helmet_color === undefined ? undefined : String(row.helmet_color),
    sessionUid: String(row.session_uid),
    deviceLabel,
    agentLabel,
    modelLabel,
    status: String(row.status) as BotRuntimeStatus,
    currentTaskText: toText(row.current_task_text),
    runtimeSource,
    runtimeSourceLabel,
    locationHint: hasOverride ? `${deviceLabel} · ${agentLabel}` : String(row.location_hint),
    deviceId,
    agentId,
  };
}

const JOINED_BOT_SELECT = `
  SELECT r.*, o.session_uid AS o_session_uid, o.device_id AS o_device_id, o.device_label AS o_device_label,
         o.agent_id AS o_agent_id, o.agent_label AS o_agent_label, o.model_label AS o_model_label
    FROM sf_s2_bot_runtime r
    LEFT JOIN sf_session_runtime_overrides o ON o.session_uid = r.session_uid
`;

export function readBotRuntimeBySession(db: SqlDatabase, sessionUid: string): BotRuntimeRow | null {
  const row = db.prepare(`${JOINED_BOT_SELECT} WHERE r.session_uid = ?`).get(sessionUid) as JoinedBotRow | undefined;
  return row ? mapJoinedBotRow(row) : null;
}

export function readBotRuntimeByBotId(db: SqlDatabase, botId: string): BotRuntimeRow | null {
  const row = db.prepare(`${JOINED_BOT_SELECT} WHERE r.bot_id = ?`).get(botId) as JoinedBotRow | undefined;
  return row ? mapJoinedBotRow(row) : null;
}

export function listBotRuntimeRows(db: SqlDatabase): BotRuntimeRow[] {
  const rows = db.prepare(`${JOINED_BOT_SELECT} ORDER BY r.sort_order ASC, r.bot_id ASC`).all() as JoinedBotRow[];
  return rows.map(mapJoinedBotRow);
}

export function listRuntimeOptions(db: SqlDatabase): RuntimeOption[] {
  const devices = db.prepare(`SELECT device_id, device_label FROM sf_s2_runtime_devices ORDER BY sort_order ASC, device_id ASC`).all();
  return devices.map((device) => {
    const deviceId = String(device.device_id);
    const agents = db
      .prepare(`SELECT agent_id, agent_label, models_json, default_model FROM sf_s2_runtime_agents WHERE device_id = ? ORDER BY sort_order ASC, agent_id ASC`)
      .all(deviceId)
      .map((agent) => {
        let models: string[] = [];
        try {
          const parsed = JSON.parse(String(agent.models_json));
          if (Array.isArray(parsed)) models = parsed.filter((entry): entry is string => typeof entry === "string");
        } catch {
          models = [];
        }
        return {
          agentId: String(agent.agent_id),
          agentLabel: String(agent.agent_label),
          models,
          defaultModel: String(agent.default_model),
        };
      });
    return { deviceId, deviceLabel: String(device.device_label), agents };
  });
}

type N1ContextCardData = ContextCardData & { readonly projectId?: string; readonly unbound?: boolean };
type N1ContextBotRow = BotRuntimeRow & { readonly hostSessionId?: string; readonly roleLabel?: string };

const N1_CONTEXT_ROLE_LABELS: Record<string, string> = {
  pm: "项目经理",
  leader: "工作线负责人",
  worker: "执行成员",
};
const N1_CONTEXT_EXECUTOR_LABELS: Record<string, string> = {
  dsh: "DSH 原生",
  codex: "Codex",
  claude: "Claude Code",
  custom: "自定义",
};

function n1Text(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

/** Build one BotRuntimeRow from the real N1 session binding (sf_sessions + sf_bots + exec config). */
function makeN1ContextBotRow(
  db: SqlDatabase,
  projectId: string,
  input: { botId: string; name: string; sessionUid: string; hostSessionId?: string; role?: string },
): N1ContextBotRow {
  let deviceLabel = "当前设备";
  let agentLabel = "DSH 原生";
  let modelLabel = "默认模型";
  try {
    const cfg = db
      .prepare(`SELECT device_id, executor_kind, executor_model FROM sf_n1_session_exec_config WHERE project_id = ? AND session_uid = ?`)
      .get(projectId, input.sessionUid) as Record<string, unknown> | undefined;
    if (cfg) {
      if (cfg.device_id) deviceLabel = String(cfg.device_id);
      const kind = String(cfg.executor_kind ?? "dsh");
      agentLabel = N1_CONTEXT_EXECUTOR_LABELS[kind] ?? kind;
      if (cfg.executor_model) modelLabel = String(cfg.executor_model);
    }
  } catch {
    /* old test databases may not have the optional exec-config table */
  }
  return {
    botId: input.botId,
    name: input.name,
    sessionUid: input.sessionUid,
    deviceLabel,
    agentLabel,
    modelLabel,
    status: "idle",
    currentTaskText: "",
    runtimeSource: "inherited",
    runtimeSourceLabel: "继承自会话设置",
    locationHint: "",
    ...(input.hostSessionId ? { hostSessionId: input.hostSessionId } : {}),
    ...(input.role ? { roleLabel: N1_CONTEXT_ROLE_LABELS[input.role] ?? input.role } : {}),
  };
}

/**
 * W4 M2 FE O2: build the context card from the real N1 binding tables first.
 * N1 truth is `sf_sessions` + `sf_project_memberships` + `sf_bots` (+ `sf_streams`).
 * A host session that exists but belongs to no project gets an explicit `unbound` marker
 * (200 with empty project fields) instead of a 404 crash.
 */
function getN1ContextCard(db: SqlDatabase, sessionUid: string): N1ContextCardData | null {
  let session: Record<string, unknown> | undefined;
  try {
    session = db
      .prepare(`SELECT session_uid, session_id, project_id, stream_id, bot_id, title, status FROM sf_sessions WHERE session_uid = ? AND host = 'dsh'`)
      .get(sessionUid) as Record<string, unknown> | undefined;
  } catch {
    return null;
  }
  if (!session) return null;
  const sessionAny = session as Record<string, unknown>;

  let seat: Record<string, unknown> | undefined;
  try {
    seat = db
      .prepare(`SELECT membership_id, project_id, stream_id, bot_id, role, session_uid FROM sf_project_memberships WHERE session_uid = ? AND status = 'active' ORDER BY created_at ASC, membership_id ASC LIMIT 1`)
      .get(sessionUid) as Record<string, unknown> | undefined;
  } catch {
    seat = undefined;
  }
  const projectId = n1Text(seat?.project_id ?? sessionAny.project_id);
  const sessionTitle = n1Text(sessionAny.title) || n1Text(sessionAny.session_id);
  if (!projectId) {
    let botName = n1Text(sessionAny.bot_id);
    try {
      const b = db.prepare(`SELECT name FROM sf_bots WHERE bot_id = ?`).get(n1Text(sessionAny.bot_id)) as Record<string, unknown> | undefined;
      if (b?.name) botName = String(b.name);
    } catch {
      /* sf_bots may be absent in minimal fixtures */
    }
    return {
      projectKey: "",
      projectName: "",
      streamId: "",
      streamName: "",
      bot: makeN1ContextBotRow(db, "", { botId: n1Text(sessionAny.bot_id), name: botName, sessionUid }),
      peers: [],
      bots: [],
      availableTargets: [],
      availableStreams: [],
      sessionTitle,
      sessionRole: "",
      unbound: true,
    } as unknown as N1ContextCardData;
  }

  let project: Record<string, unknown> | undefined;
  try {
    project = db.prepare(`SELECT project_id, key, name FROM sf_projects WHERE project_id = ?`).get(projectId) as Record<string, unknown> | undefined;
  } catch {
    project = undefined;
  }
  if (!project) return null;

  const streamId = n1Text(seat?.stream_id ?? sessionAny.stream_id);
  let streamName = "";
  const streamRows = (() => {
    try {
      return db.prepare(`SELECT stream_id, name FROM sf_streams WHERE project_id = ? AND status = 'active' ORDER BY created_at ASC, stream_id ASC`).all(projectId) as Array<Record<string, unknown>>;
    } catch {
      return [] as Array<Record<string, unknown>>;
    }
  })();
  for (const row of streamRows) {
    if (String(row.stream_id) === streamId) streamName = n1Text(row.name);
  }
  const availableStreams: ContextStreamOption[] = streamRows.map((row) => ({
    streamId: String(row.stream_id),
    streamName: n1Text(row.name),
  }));

  const botId = n1Text(seat?.bot_id ?? sessionAny.bot_id);
  let botName = botId;
  try {
    const b = db.prepare(`SELECT name FROM sf_bots WHERE bot_id = ?`).get(botId) as Record<string, unknown> | undefined;
    if (b?.name) botName = String(b.name);
  } catch {
    /* names fall back to botId */
  }
  const bot = makeN1ContextBotRow(db, projectId, {
    botId,
    name: botName,
    sessionUid,
    hostSessionId: n1Text(sessionAny.session_id),
    role: n1Text(seat?.role),
  });

  const seatRows = (() => {
    try {
      return db
        .prepare(
          `SELECT m.membership_id, m.bot_id, m.role, m.session_uid, m.stream_id,
                  b.name AS bot_name, s.session_id AS host_session_id
             FROM sf_project_memberships m
             LEFT JOIN sf_bots b ON b.bot_id = m.bot_id
             LEFT JOIN sf_sessions s ON s.session_uid = m.session_uid
            WHERE m.project_id = ? AND m.status = 'active'
            ORDER BY m.role ASC, m.bot_id ASC`,
        )
        .all(projectId) as Array<Record<string, unknown>>;
    } catch {
      return [] as Array<Record<string, unknown>>;
    }
  })();
  const selfMembership = n1Text(seat?.membership_id);
  const peers: N1ContextBotRow[] = seatRows
    .filter((row) => n1Text(row.membership_id) !== selfMembership && n1Text(row.session_uid) !== sessionUid)
    .map((row) =>
      makeN1ContextBotRow(db, projectId, {
        botId: n1Text(row.bot_id),
        name: n1Text(row.bot_name) || n1Text(row.bot_id),
        sessionUid: n1Text(row.session_uid),
        hostSessionId: n1Text(row.host_session_id),
        role: n1Text(row.role),
      }),
    );

  return {
    projectKey: n1Text(project.key),
    projectName: n1Text(project.name),
    streamId,
    streamName,
    bot,
    peers,
    bots: [bot, ...peers],
    availableTargets: [],
    availableStreams,
    sessionTitle,
    sessionRole: N1_CONTEXT_ROLE_LABELS[n1Text(seat?.role)] ?? n1Text(seat?.role),
    projectId,
  } as unknown as N1ContextCardData;
}

/** Resolve a DSH host sessionId (`sf_sessions.session_id`) to the internal session_uid. */
export function resolveContextCardSessionUid(db: SqlDatabase, hostSessionId: string): string | null {
  const raw = String(hostSessionId ?? "").trim();
  if (!raw) return null;
  try {
    const row = db.prepare(`SELECT session_uid FROM sf_sessions WHERE session_id = ? ORDER BY session_uid LIMIT 1`).get(raw) as Record<string, unknown> | undefined;
    return row ? String(row.session_uid) : null;
  } catch {
    return null;
  }
}

export function getContextCard(db: SqlDatabase, sessionUid: string): ContextCardData | null {
  // W4 M2 FE O2: N1 formal project binding is the primary source; the sample-2 demo projection is
  // only a fallback for its own seeded fixtures.
  const n1Card = getN1ContextCard(db, sessionUid);
  if (n1Card) return n1Card;
  const session = db.prepare(`SELECT * FROM sf_s2_session_streams WHERE session_uid = ?`).get(sessionUid);
  if (!session) return null;
  const bot = readBotRuntimeBySession(db, sessionUid);
  if (!bot) return null;
  const peerRows = db
    .prepare(`${JOINED_BOT_SELECT} WHERE r.context_role <> 'pm' AND r.session_uid <> ? ORDER BY r.sort_order ASC, r.bot_id ASC`)
    .all(sessionUid) as JoinedBotRow[];
  const streams = db
    .prepare(`SELECT stream_id, stream_name FROM sf_s2_streams WHERE project_key = ? ORDER BY sort_order ASC`)
    .all(String(session.project_key)) as Array<Record<string, unknown>>;
  const availableStreams: ContextStreamOption[] = streams.map((stream) => ({
    streamId: String(stream.stream_id),
    streamName: String(stream.stream_name),
  }));
  return {
    projectKey: String(session.project_key),
    projectName: String(session.project_name),
    streamId: String(session.stream_id),
    streamName: String(session.stream_name),
    bot,
    peers: peerRows.map(mapJoinedBotRow),
    bots: [bot, ...peerRows.map(mapJoinedBotRow)],
    availableTargets: listRuntimeOptions(db),
    availableStreams,
    sessionTitle: String(session.session_title),
    sessionRole: String(session.session_role),
  };
}

// ---------------------------------------------------------------------------
// Placement outcomes and batch runtime change (the 3879005 bug fix)
// ---------------------------------------------------------------------------

export type PlacementOutcome<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface AssignStreamData {
  readonly streamId: string;
  readonly streamName: string;
  readonly sessionTitleUnchanged: true;
  readonly sessionTitle: string;
}

export function assignStream(
  db: SqlDatabase,
  sessionUid: string,
  streamId: string,
  now: string,
): PlacementOutcome<AssignStreamData> {
  const session = db.prepare(`SELECT * FROM sf_s2_session_streams WHERE session_uid = ?`).get(sessionUid);
  if (!session) return { ok: false, code: "SESSION_NOT_FOUND", message: "找不到这个会话" };
  const stream = db
    .prepare(`SELECT stream_id, stream_name FROM sf_s2_streams WHERE stream_id = ? AND project_key = ?`)
    .get(streamId, String(session.project_key));
  if (!stream) return { ok: false, code: "STREAM_NOT_FOUND", message: "找不到这条工作线" };
  db.prepare(`UPDATE sf_s2_session_streams SET stream_id = ?, stream_name = ?, updated_at = ? WHERE session_uid = ?`).run(
    String(stream.stream_id),
    String(stream.stream_name),
    now,
    sessionUid,
  );
  // Only the stream membership column changes; the session title and its role stay untouched.
  db.prepare(`UPDATE sf_sessions SET stream_id = ? WHERE session_uid = ?`).run(String(stream.stream_id), sessionUid);
  return {
    ok: true,
    data: {
      streamId: String(stream.stream_id),
      streamName: String(stream.stream_name),
      sessionTitleUnchanged: true,
      sessionTitle: String(session.session_title),
    },
  };
}

export interface RuntimeBatchInput {
  readonly sessionUids: string[];
  readonly targetDeviceId: string;
  readonly targetAgentId: string;
  readonly targetModel: string | null;
}

export interface RuntimeBatchPreview {
  readonly diffSummary: string;
  readonly affectedCount: number;
  readonly runningUnaffectedCount: number;
  readonly nextSourceLabel: typeof SAMPLE2_NEXT_SOURCE_LABEL;
  readonly targetDeviceLabel: string;
  readonly targetAgentLabel: string;
  readonly targetModelLabel: string;
}

export interface RuntimeBatchApplyResult {
  readonly updated: BotRuntimeRow[];
  readonly diffSummary: string;
}

function parseRuntimeBatchInput(db: SqlDatabase, raw: unknown): PlacementOutcome<{
  input: RuntimeBatchInput;
  deviceLabel: string;
  agentLabel: string;
  modelLabel: string;
}> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "RUNTIME_BATCH_INVALID", message: "请求内容格式不对" };
  }
  const body = raw as Record<string, unknown>;
  const rawList = Array.isArray(body.sessionUids) ? body.sessionUids : [];
  const sessionUids = Array.from(
    new Set(rawList.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter((entry) => entry.length > 0)),
  );
  if (sessionUids.length === 0) {
    return { ok: false, code: "RUNTIME_BATCH_INVALID", message: "请先选择要调整的会话" };
  }
  const targetDeviceId = typeof body.targetDeviceId === "string" ? body.targetDeviceId.trim() : "";
  const targetAgentId = typeof body.targetAgentId === "string" ? body.targetAgentId.trim() : "";
  const targetModel = typeof body.targetModel === "string" && body.targetModel.trim().length > 0 ? body.targetModel.trim() : null;
  if (targetDeviceId.length === 0 || targetAgentId.length === 0) {
    return { ok: false, code: "RUNTIME_BATCH_INVALID", message: "请选择目标设备和 Agent" };
  }
  const selection = resolveRuntimeSelection(listRuntimeOptions(db), targetDeviceId, targetAgentId, targetModel);
  if (!selection.ok) return selection;
  return {
    ok: true,
    data: {
      input: { sessionUids, targetDeviceId, targetAgentId, targetModel },
      deviceLabel: selection.value.deviceLabel,
      agentLabel: selection.value.agentLabel,
      modelLabel: selection.value.modelLabel,
    },
  };
}

function runtimeShortLabel(deviceId: string, agentId: string, deviceLabel: string, agentLabel: string): string {
  const deviceShort =
    deviceId === "dev_local_desktop" ? "本机" : deviceId === "dev_win_studio_02" ? "远端" : deviceLabel;
  const agentShort =
    agentId === "agent_dsh_native"
      ? "DSH"
      : agentId === "agent_codex_cli"
        ? "Codex"
        : agentId === "agent_claude_code"
          ? "Claude Code"
          : agentLabel;
  return `${deviceShort} ${agentShort}`;
}

function buildRuntimeBatchPreview(
  rows: readonly BotRuntimeRow[],
  targetDeviceId: string,
  targetAgentId: string,
  targetDeviceLabel: string,
  targetAgentLabel: string,
): RuntimeBatchPreview {
  const fromLabels = Array.from(
    new Set(
      rows.map((row) =>
        runtimeShortLabel(row.deviceId ?? "", row.agentId ?? "", row.deviceLabel, row.agentLabel),
      ),
    ),
  );
  const toLabel = runtimeShortLabel(targetDeviceId, targetAgentId, targetDeviceLabel, targetAgentLabel);
  const affectedCount = rows.length;
  const runningUnaffectedCount = rows.filter((row) => row.status === "running").length;
  const head =
    fromLabels.length === 1 && fromLabels[0] !== toLabel
      ? `${affectedCount} 个会话将从 ${fromLabels[0]} 改为 ${toLabel}`
      : `${affectedCount} 个会话将改为 ${toLabel}`;
  const effect =
    runningUnaffectedCount > 0
      ? `；下次新任务生效，正在跑的 ${runningUnaffectedCount} 个任务不受影响`
      : "；下次新任务生效";
  const diffSummary = `${head}${effect}；运行位置来源将标记为 会话显式设置`;
  return {
    diffSummary,
    affectedCount,
    runningUnaffectedCount,
    nextSourceLabel: SAMPLE2_NEXT_SOURCE_LABEL,
    targetDeviceLabel,
    targetAgentLabel,
    targetModelLabel: "",
  };
}

export function previewRuntimeBatch(db: SqlDatabase, raw: unknown): PlacementOutcome<RuntimeBatchPreview> {
  const parsed = parseRuntimeBatchInput(db, raw);
  if (!parsed.ok) return parsed;
  const rows: BotRuntimeRow[] = [];
  for (const sessionUid of parsed.data.input.sessionUids) {
    const row = readBotRuntimeBySession(db, sessionUid);
    if (!row) return { ok: false, code: "SESSION_NOT_FOUND", message: `找不到会话：${sessionUid}` };
    rows.push(row);
  }
  const preview = buildRuntimeBatchPreview(
    rows,
    parsed.data.input.targetDeviceId,
    parsed.data.input.targetAgentId,
    parsed.data.deviceLabel,
    parsed.data.agentLabel,
  );
  return { ok: true, data: { ...preview, targetModelLabel: parsed.data.modelLabel } };
}

export function applyRuntimeBatch(
  db: SqlDatabase,
  raw: unknown,
  actor: string,
  now: string,
): PlacementOutcome<RuntimeBatchApplyResult> {
  const parsed = parseRuntimeBatchInput(db, raw);
  if (!parsed.ok) return parsed;
  const { input } = parsed.data;
  const before: BotRuntimeRow[] = [];
  for (const sessionUid of input.sessionUids) {
    const row = readBotRuntimeBySession(db, sessionUid);
    if (!row) return { ok: false, code: "SESSION_NOT_FOUND", message: `找不到会话：${sessionUid}` };
    before.push(row);
  }
  const preview = buildRuntimeBatchPreview(before, input.targetDeviceId, input.targetAgentId, parsed.data.deviceLabel, parsed.data.agentLabel);

  inImmediateTx(db, () => {
    const upsert = db.prepare(
      `INSERT INTO sf_session_runtime_overrides
         (session_uid, device_id, device_label, agent_id, agent_label, model_label, runtime_source, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, 'explicit', ?, ?)
       ON CONFLICT(session_uid) DO UPDATE SET
         device_id = excluded.device_id, device_label = excluded.device_label,
         agent_id = excluded.agent_id, agent_label = excluded.agent_label,
         model_label = excluded.model_label, runtime_source = 'explicit',
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    );
    for (const sessionUid of input.sessionUids) {
      upsert.run(
        sessionUid,
        input.targetDeviceId,
        parsed.data.deviceLabel,
        input.targetAgentId,
        parsed.data.agentLabel,
        parsed.data.modelLabel,
        now,
        actor,
      );
    }
  });

  const updated = input.sessionUids
    .map((sessionUid) => readBotRuntimeBySession(db, sessionUid))
    .filter((row): row is BotRuntimeRow => row !== null);
  return { ok: true, data: { updated, diffSummary: preview.diffSummary } };
}

// ---------------------------------------------------------------------------
// Steering panel (讨论/待办/hop-block demo state)
// ---------------------------------------------------------------------------

export interface SteeringMessageView {
  readonly id: string;
  readonly author: string;
  readonly text: string;
  readonly createdAt: string;
  readonly sourceSessionUid: string | null;
  readonly sourceLabel: string | null;
  readonly kind: "discussion" | "todo";
}

export interface SteeringPanelData {
  readonly unreadCount: number;
  readonly todoCount: number;
  readonly memberCount: number;
  readonly hopBlocked: boolean;
  readonly messages: SteeringMessageView[];
  readonly todos: SteeringMessageView[];
  readonly members: Array<{
    readonly botId: string;
    readonly name: string;
    readonly deviceLabel: string;
    readonly agentLabel: string;
    readonly modelLabel: string;
    readonly status: string;
  }>;
}

export function getSteeringPanel(db: SqlDatabase, projectKey: string): SteeringPanelData | null {
  const state = db.prepare(`SELECT * FROM sf_s2_steering_state WHERE project_key = ?`).get(projectKey);
  if (!state) return null;
  const rows = db
    .prepare(`SELECT * FROM sf_s2_steering_messages WHERE project_key = ? ORDER BY sort_order ASC, message_id ASC`)
    .all(projectKey) as Array<Record<string, unknown>>;
  const messages: SteeringMessageView[] = rows.map((row) => ({
    id: String(row.message_id),
    author: String(row.author),
    text: String(row.text),
    createdAt: String(row.created_at),
    sourceSessionUid: row.source_session_uid === null || row.source_session_uid === undefined ? null : String(row.source_session_uid),
    sourceLabel: row.source_label === null || row.source_label === undefined ? null : String(row.source_label),
    kind: String(row.kind) as "discussion" | "todo",
  }));
  const todos = messages.filter((message) => message.kind === "todo");
  const memberCountRow = db
    .prepare(`SELECT COUNT(*) AS n FROM sf_project_memberships WHERE project_id = ? AND status = 'active'`)
    .get(projectKey) as { n?: number | bigint } | undefined;
  const memberCount = Number(memberCountRow?.n ?? 0);
  const memberRows = listBotRuntimeRows(db);
  return {
    unreadCount: Number(state.unread_count ?? 0),
    todoCount: todos.length,
    memberCount,
    hopBlocked: Number(state.hop_blocked ?? 0) === 1,
    messages,
    todos,
    members: memberRows.map((row) => ({
      botId: row.botId,
      name: row.name,
      deviceLabel: row.deviceLabel,
      agentLabel: row.agentLabel,
      modelLabel: row.modelLabel,
      status: row.status,
    })),
  };
}

export function setSteeringHopBlocked(db: SqlDatabase, projectKey: string, blocked: boolean, now: string): boolean {
  const existing = db.prepare(`SELECT project_key FROM sf_s2_steering_state WHERE project_key = ?`).get(projectKey);
  if (!existing) return false;
  db.prepare(`UPDATE sf_s2_steering_state SET hop_blocked = ?, updated_at = ? WHERE project_key = ?`).run(blocked ? 1 : 0, now, projectKey);
  return true;
}
