/**
 * wb-outcomes-bridge 回归测试：项目成果聚合 / 负责人花名册 / 对话直达窄端口桥接。
 *
 * 全部用真实临时 SQLite 库（`:memory:`）+ 正式 control / memory 迁移建表造夹具，绝不触碰生产库；
 * 零新表零迁移；覆盖任务书第四节全部条目（负责人/花名册、三种成果来源、孤儿与跨项目隔离、
 * 记忆摘要脱敏、目录扫描安全、host 过滤与复用、投递开跑确认的三种终态）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import {
  ProjectNotFoundError,
  ProjectOutcomesService,
  type KrDeliveryOutcome,
  type ProjectResourceOutcome,
  type WorkMemoryOutcome,
} from "../src/app/projects/project-outcomes-service.ts";
import {
  ProjectConversationService,
  type ProjectBoundSessionRow,
  type ProjectConversationPorts,
} from "../src/app/projects/project-conversation-service.ts";

const TS = "2026-12-25T10:00:00.000Z";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function controlDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* closed */
    }
  });
  ensureMigrations(db, "control");
  return db;
}

function memoryDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* closed */
    }
  });
  ensureMigrations(db, "memory");
  return db;
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ── 夹具写入（只写测试临时库；列名来自正式迁移后的真实 schema） ──────────────────

function addBot(db: SqlDatabase, botId: string, name: string): void {
  db.prepare(
    `INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, created_at) VALUES (?, ?, 'org', 'org_fixture', ?)`,
  ).run(botId, name, TS);
}

function addPrincipal(db: SqlDatabase, principalId: string, displayName: string, kind = "human"): void {
  db.prepare(
    `INSERT INTO sf_principals (principal_id, kind, display_name, created_at) VALUES (?, ?, ?, ?)`,
  ).run(principalId, kind, displayName, TS);
}

function addProject(
  db: SqlDatabase,
  p: { id: string; key: string; name?: string; ownerPrincipalId?: string | null; rootPath?: string | null },
): void {
  db.prepare(
    `INSERT INTO sf_projects (project_id, key, name, type, status, root_path, owner_principal_id, created_at, updated_at)
     VALUES (?, ?, ?, 'content', 'active', ?, ?, ?, ?)`,
  ).run(p.id, p.key, p.name ?? p.key, p.rootPath ?? null, p.ownerPrincipalId ?? null, TS, TS);
}

function addStream(db: SqlDatabase, streamId: string, projectId: string, key: string, name: string): void {
  db.prepare(`INSERT INTO sf_streams (stream_id, project_id, key, name, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    streamId,
    projectId,
    key,
    name,
    TS,
  );
}

function addSession(
  db: SqlDatabase,
  s: { uid: string; sessionId: string; botId: string; projectId: string; host?: string; title?: string; status?: string; hostArchived?: number },
): void {
  db.prepare(
    `INSERT INTO sf_sessions (session_uid, host, session_id, bot_id, project_id, title, status, opened_at, last_seen_at, host_archived, host_blank)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
  ).run(
    s.uid,
    s.host ?? "dsh",
    s.sessionId,
    s.botId,
    s.projectId,
    s.title ?? "会话",
    s.status ?? "active",
    TS,
    TS,
    s.hostArchived ?? 0,
  );
}

function addMembership(
  db: SqlDatabase,
  m: {
    membershipId: string;
    projectId: string;
    role: "pm" | "leader" | "worker";
    botId: string;
    sessionUid?: string | null;
    streamId?: string | null;
    presetId?: string;
    title?: string;
    status?: "active" | "inactive";
  },
): void {
  db.prepare(
    `INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'owner', ?, ?)`,
  ).run(
    m.membershipId,
    m.projectId,
    m.streamId ?? null,
    m.botId,
    m.role,
    m.sessionUid ?? null,
    m.presetId ?? (m.role === "worker" ? "standard" : "super-agent-pm"),
    m.title ?? m.role,
    m.status ?? "active",
    TS,
    TS,
  );
}

function addKr(
  db: SqlDatabase,
  k: { krId: string; projectId: string; title: string; ownerBotId?: string | null; lifecycle?: string },
): void {
  db.prepare(
    `INSERT INTO sf_project_key_results (kr_id, project_id, title, status, owner_bot_id, updated_by, created_at, updated_at, lifecycle)
     VALUES (?, ?, ?, 'pending', ?, 'owner', ?, ?, ?)`,
  ).run(k.krId, k.projectId, k.title, k.ownerBotId ?? null, TS, TS, k.lifecycle ?? "active");
}

function addLinkDelivery(
  db: SqlDatabase,
  d: {
    deliveryId: string;
    krId: string;
    projectId: string;
    targetUrl: string;
    targetText?: string;
    note?: string;
    lifecycle?: string;
    submittedByKind?: string;
    submittedById?: string;
    createdAt?: string;
    updatedAt?: string;
  },
): void {
  db.prepare(
    `INSERT INTO sf_kr_deliveries (delivery_id, kr_id, project_id, kind, target_text, target_url, validation_status, validation_json,
       lifecycle, submitted_by_kind, submitted_by_id, note, created_at, updated_at)
     VALUES (?, ?, ?, 'link', ?, ?, 'valid', '{}', ?, ?, ?, ?, ?, ?)`,
  ).run(
    d.deliveryId,
    d.krId,
    d.projectId,
    d.targetText ?? "",
    d.targetUrl,
    d.lifecycle ?? "submitted",
    d.submittedByKind ?? "bot",
    d.submittedById ?? "bot_pm",
    d.note ?? "",
    d.createdAt ?? TS,
    d.updatedAt ?? d.createdAt ?? TS,
  );
}

function addPathDelivery(
  db: SqlDatabase,
  d: {
    deliveryId: string;
    krId: string;
    projectId: string;
    absPath: string;
    relPath?: string;
    sha256?: string;
    sizeBytes?: number;
    mtimeMs?: number;
    targetText?: string;
    note?: string;
    lifecycle?: string;
    createdAt?: string;
    updatedAt?: string;
  },
): void {
  db.prepare(
    `INSERT INTO sf_kr_deliveries (delivery_id, kr_id, project_id, kind, target_text, rel_path, abs_path, sha256, size_bytes, mtime_ms,
       validation_status, validation_json, lifecycle, submitted_by_kind, submitted_by_id, note, created_at, updated_at)
     VALUES (?, ?, ?, 'path', ?, ?, ?, ?, ?, ?, 'valid', '{}', ?, 'bot', 'bot_pm', ?, ?, ?)`,
  ).run(
    d.deliveryId,
    d.krId,
    d.projectId,
    d.targetText ?? "",
    d.relPath ?? "out/report.pdf",
    d.absPath,
    d.sha256 ?? "b".repeat(64),
    d.sizeBytes ?? 1234,
    d.mtimeMs ?? 1700000000000,
    d.lifecycle ?? "accepted",
    d.note ?? "",
    d.createdAt ?? TS,
    d.updatedAt ?? d.createdAt ?? TS,
  );
}

function addMemory(
  db: SqlDatabase,
  e: {
    entryId: string;
    scopeId: string;
    title: string;
    body: string;
    kind?: string;
    status?: string;
    aiVisible?: number;
    visibility?: string;
    createdById?: string;
    createdByKind?: string;
    createdAt?: string;
    updatedAt?: string;
    tags?: string[];
  },
): void {
  const hash = createHash("sha256").update(e.entryId).digest("hex");
  db.prepare(
    `INSERT INTO mem_entries (entry_id, scope_kind, scope_id, kind, title, body, tags_json, visibility, ai_visible, status, content_hash,
       created_by_kind, created_by_id, created_at, updated_at, trace_id)
     VALUES (?, 'project', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    e.entryId,
    e.scopeId,
    e.kind ?? "artifact",
    e.title,
    e.body,
    JSON.stringify(e.tags ?? []),
    e.visibility ?? "scope",
    e.aiVisible ?? 1,
    e.status ?? "active",
    hash,
    e.createdByKind ?? "bot",
    e.createdById ?? "bot_pm",
    e.createdAt ?? TS,
    e.updatedAt ?? e.createdAt ?? TS,
    `trace_${e.entryId}`,
  );
}

function addArtifact(
  db: SqlDatabase,
  a: { itemId: string; projectId: string; metadata: unknown; kind?: string; sealed?: string | null },
): void {
  const metadataText = typeof a.metadata === "string" ? a.metadata : JSON.stringify(a.metadata);
  const kind = a.kind ?? "artifact";
  db.prepare(
    `INSERT INTO sf_library_items (id, version, kind, metadata, sealed, stamp, identity) VALUES (?, 1, ?, ?, ?, NULL, ?)`,
  ).run(a.itemId, kind, metadataText, a.sealed ?? null, a.itemId);
  db.prepare(`INSERT INTO sf_library_projects (project_id, item_id) VALUES (?, ?)`).run(a.projectId, a.itemId);
}

function artifactMetadata(itemId: string, title: string, location: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: itemId,
    version: 1,
    kind: "artifact",
    state: "active",
    title,
    location,
    note: "",
    source: "session",
    sessionId: null,
    botId: null,
    updatedAt: TS,
    links: [],
    ...extra,
  };
}

function addRoot(db: SqlDatabase, rootId: string, projectId: string, path: string, purpose = "workspace"): void {
  db.prepare(
    `INSERT INTO sf_project_roots (root_id, project_id, path, label, added_by, created_at, purpose) VALUES (?, ?, ?, '根目录', 'owner', ?, ?)`,
  ).run(rootId, projectId, path, TS, purpose);
}

// ─────────────────────────────────────────────────────────────────────────────
// 一、负责人 / 花名册
// ─────────────────────────────────────────────────────────────────────────────

describe("项目负责人花名册（只读 sf_project_memberships 等权威表）", () => {
  it("PM/Leader/Worker 的角色、伙伴名、预设、原生会话 ID 与一级负责人标记准确", () => {
    const db = controlDb();
    addBot(db, "bot_pm", "项目经理甲");
    addBot(db, "bot_leader", "工作线负责人乙");
    addBot(db, "bot_worker", "执行伙伴丙");
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲" });
    addStream(db, "str_line1", "prj_test_a", "line1", "剧本工作线");
    addSession(db, { uid: "ses_pm", sessionId: "session-native-pm", botId: "bot_pm", projectId: "prj_test_a", title: "PM 会话", status: "active" });
    addSession(db, { uid: "ses_leader", sessionId: "session-native-leader", botId: "bot_leader", projectId: "prj_test_a", title: "Leader 会话", status: "idle" });
    addSession(db, { uid: "ses_worker", sessionId: "session-native-worker", botId: "bot_worker", projectId: "prj_test_a", title: "Worker 会话", status: "opening" });
    // 故意按 worker → leader → pm 插入，验证按 PM → leader → worker 排序。
    addMembership(db, { membershipId: "pmb_worker", projectId: "prj_test_a", role: "worker", botId: "bot_worker", sessionUid: "ses_worker", presetId: "standard", title: "执行成员" });
    addMembership(db, { membershipId: "pmb_leader", projectId: "prj_test_a", role: "leader", botId: "bot_leader", sessionUid: "ses_leader", streamId: "str_line1", presetId: "super-agent-pm", title: "工作线负责人" });
    addMembership(db, { membershipId: "pmb_pm", projectId: "prj_test_a", role: "pm", botId: "bot_pm", sessionUid: "ses_pm", presetId: "super-agent-pm", title: "项目经理" });

    const svc = new ProjectOutcomesService({ controlDb: db });
    const res = svc.getProjectResponsibles("alpha");
    expect(res.projectId).toBe("prj_test_a");
    expect(res.projectKey).toBe("alpha");
    expect(res.projectName).toBe("项目甲");
    expect(res.responsibles.map((r) => r.role)).toEqual(["pm", "leader", "worker"]);

    const pm = res.responsibles[0]!;
    expect(pm.isPrimary).toBe(true);
    expect(pm.botId).toBe("bot_pm");
    expect(pm.botName).toBe("项目经理甲");
    expect(pm.presetId).toBe("super-agent-pm");
    expect(pm.sessionUid).toBe("ses_pm");
    expect(pm.hostSessionId).toBe("session-native-pm");
    expect(pm.sessionHost).toBe("dsh");
    expect(pm.sessionStatus).toBe("active");
    expect(pm.hostArchived).toBe(false);
    expect(res.primaryResponsible?.membershipId).toBe("pmb_pm");
    expect(res.responsibles.filter((r) => r.isPrimary).length).toBe(1);

    const leader = res.responsibles[1]!;
    expect(leader.isPrimary).toBe(false);
    expect(leader.streamId).toBe("str_line1");
    expect(leader.streamName).toBe("剧本工作线");
    expect(leader.hostSessionId).toBe("session-native-leader");
    expect(leader.sessionStatus).toBe("idle");

    const worker = res.responsibles[2]!;
    expect(worker.isPrimary).toBe(false);
    expect(worker.presetId).toBe("standard");
    expect(worker.hostSessionId).toBe("session-native-worker");
    expect(res.counts).toEqual({ total: 3, pm: 1, leader: 1, worker: 1 });

    // 内部 ID 与短键两种入参结果一致。
    expect(svc.getProjectResponsibles("prj_test_a")).toEqual(res);
  });

  it("owner_principal_id 为 NULL 时如实返回 null 不编造名字；有委托人时返回真实委托人", () => {
    const db = controlDb();
    addPrincipal(db, "human_owner_1", "委托人甲", "human");
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲", ownerPrincipalId: null });
    addProject(db, { id: "prj_test_b", key: "beta", name: "项目乙", ownerPrincipalId: "human_owner_1" });

    const svc = new ProjectOutcomesService({ controlDb: db });
    const a = svc.getProjectResponsibles("alpha");
    expect(a.ownerPrincipalId).toBeNull();
    expect(a.owner).toEqual({ principalId: null, displayName: null, kind: null });
    expect(JSON.stringify(a)).not.toContain("超级肥鱼");
    expect(a.responsibles).toEqual([]);
    expect(a.primaryResponsible).toBeNull();

    const b = svc.getProjectResponsibles("beta");
    expect(b.ownerPrincipalId).toBe("human_owner_1");
    expect(b.owner).toEqual({ principalId: "human_owner_1", displayName: "委托人甲", kind: "human" });

    const outcomes = svc.listProjectOutcomes("alpha");
    expect(outcomes.ownerPrincipalId).toBeNull();
    expect(outcomes.owner).toEqual({ principalId: null, displayName: null, kind: null });
    expect(JSON.stringify(outcomes)).not.toContain("超级肥鱼");
  });

  it("无负责人岗位时返回空数组合法不崩；非 dsh 会话不冒充原生 hostSessionId；includeInactive 才列离岗成员", () => {
    const db = controlDb();
    addBot(db, "bot_pm", "项目经理甲");
    addProject(db, { id: "prj_test_empty", key: "empty", name: "无岗位项目" });
    addProject(db, { id: "prj_test_fake", key: "fakehost", name: "假会话项目" });
    addSession(db, { uid: "ses_fake", host: "superfish-managed", sessionId: "fake-native-looking", botId: "bot_pm", projectId: "prj_test_fake", title: "假会话", status: "active" });
    addMembership(db, { membershipId: "pmb_fake_pm", projectId: "prj_test_fake", role: "pm", botId: "bot_pm", sessionUid: "ses_fake", status: "active" });
    addMembership(db, { membershipId: "pmb_fake_old", projectId: "prj_test_fake", role: "worker", botId: "bot_pm", sessionUid: "ses_fake", status: "inactive" });

    const svc = new ProjectOutcomesService({ controlDb: db });
    const empty = svc.getProjectResponsibles("empty");
    expect(empty.responsibles).toEqual([]);
    expect(empty.primaryResponsible).toBeNull();
    expect(empty.counts).toEqual({ total: 0, pm: 0, leader: 0, worker: 0 });

    const fake = svc.getProjectResponsibles("fakehost");
    expect(fake.responsibles.length).toBe(1);
    const pm = fake.responsibles[0]!;
    expect(pm.sessionUid).toBe("ses_fake");
    expect(pm.sessionHost).toBe("superfish-managed");
    expect(pm.hostSessionId).toBeNull();

    const withInactive = svc.getProjectResponsibles("fakehost", { includeInactive: true });
    expect(withInactive.responsibles.map((r) => r.membershipId)).toEqual(["pmb_fake_pm", "pmb_fake_old"]);
    const inactive = withInactive.responsibles[1]!;
    expect(inactive.status).toBe("inactive");
    expect(inactive.isPrimary).toBe(false);
    expect(withInactive.counts.total).toBe(2);
  });

  it("项目不存在时两个方法都抛明确的 ProjectNotFoundError（不静默返回空冒充存在）", () => {
    const db = controlDb();
    const svc = new ProjectOutcomesService({ controlDb: db });
    const calls: Array<() => unknown> = [
      () => svc.getProjectResponsibles("no-such-project"),
      () => svc.listProjectOutcomes("no-such-project"),
    ];
    for (const invoke of calls) {
      let caught: unknown;
      try {
        invoke();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProjectNotFoundError);
      expect((caught as ProjectNotFoundError).code).toBe("PROJECT_NOT_FOUND");
      expect(String((caught as Error).message)).toContain("PROJECT_NOT_FOUND");
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 二、成果聚合
// ─────────────────────────────────────────────────────────────────────────────

describe("项目成果聚合（KR 交付 / 作品记忆 / 项目资料 三类真实来源）", () => {
  it("三种 sourceKind 均能查出，字段/归属标签/计数/时间倒序准确", () => {
    const db = controlDb();
    const mem = memoryDb();
    addBot(db, "bot_pm", "项目经理甲");
    addBot(db, "bot_author", "汇总主脑");
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲" });
    addKr(db, { krId: "kr_a_1", projectId: "prj_test_a", title: "成片交付", ownerBotId: "bot_pm" });
    addLinkDelivery(db, {
      deliveryId: "krd_a_link",
      krId: "kr_a_1",
      projectId: "prj_test_a",
      targetText: "成片链接",
      targetUrl: "https://example.com/final.mp4",
      note: "第一版交付",
      lifecycle: "submitted",
      createdAt: "2026-12-20T08:00:00.000Z",
      updatedAt: "2026-12-20T09:00:00.000Z",
    });
    addMemory(mem, {
      entryId: "mem_a_1",
      scopeId: "prj_test_a",
      title: "成片说明",
      body: "成片说明正文",
      createdById: "bot_author",
      createdAt: "2026-12-21T08:00:00.000Z",
      updatedAt: "2026-12-21T09:00:00.000Z",
    });
    addArtifact(db, {
      itemId: "lib_a_dir",
      projectId: "prj_test_a",
      metadata: artifactMetadata("lib_a_dir", "成片目录", "C:/work/out/artifacts", {
        note: "目录书签",
        botId: "bot_pm",
        sessionId: "session-native-pm",
        updatedAt: "2026-12-22T09:00:00.000Z",
      }),
    });

    const svc = new ProjectOutcomesService({ controlDb: db, memoryDb: mem, now: () => "2026-12-25T10:00:00.000Z" });
    const res = svc.listProjectOutcomes("alpha");
    expect(res.projectId).toBe("prj_test_a");
    expect(res.projectKey).toBe("alpha");
    expect(res.projectName).toBe("项目甲");
    expect(res.counts).toEqual({ kr_delivery: 1, work_memory: 1, project_resource: 1, total: 3 });
    expect(res.sourceStatus).toEqual({ kr_delivery: "ok", work_memory: "ok", project_resource: "ok" });
    expect(res.generatedAt).toBe("2026-12-25T10:00:00.000Z");
    expect(res.folderScanStatus).toBe("not_requested");
    expect(res.folderFiles).toEqual([]);
    // 时间倒序：资料(12-22) > 记忆(12-21) > 交付(12-20)
    expect(res.items.map((i) => i.id)).toEqual(["lib_a_dir", "mem_a_1", "krd_a_link"]);

    const kr = res.items.find((i) => i.sourceKind === "kr_delivery") as KrDeliveryOutcome;
    expect(kr.title).toBe("成片交付");
    expect(kr.location).toBe("https://example.com/final.mp4");
    expect(kr.ownerBotId).toBe("bot_pm");
    expect(kr.ownerBotName).toBe("项目经理甲");
    expect(kr.status).toBe("submitted");
    expect(kr.projectMatchBy).toBe("foreign_key");
    expect(kr.deliveryKind).toBe("link");
    expect(kr.summary).toBe("第一版交付");
    expect(kr.targetText).toBe("成片链接");

    const memory = res.items.find((i) => i.sourceKind === "work_memory") as WorkMemoryOutcome;
    expect(memory.title).toBe("成片说明");
    expect(memory.summary).toBe("成片说明正文");
    expect(memory.ownerBotId).toBeNull();
    expect(memory.ownerBotName).toBeNull();
    expect(memory.createdById).toBe("bot_author");
    expect(memory.status).toBe("active");
    expect(memory.projectMatchBy).toBe("project_id");
    expect(memory.location).toBeNull();

    const resource = res.items.find((i) => i.sourceKind === "project_resource") as ProjectResourceOutcome;
    expect(resource.title).toBe("成片目录");
    expect(resource.location).toBe("C:/work/out/artifacts");
    expect(resource.itemKind).toBe("directory");
    expect(resource.itemKindBasis).toBe("no_extension");
    expect(resource.ownerBotId).toBe("bot_pm");
    expect(resource.ownerBotName).toBe("项目经理甲");
    expect(resource.status).toBe("active");
    expect(resource.projectMatchBy).toBe("foreign_key");
    expect(resource.sessionId).toBe("session-native-pm");
    expect(resource.summary).toBe("目录书签");
  });

  it("path 交付以 abs_path 为 location；KR owner_bot_id 为空时 ownerBotId 为 null 不编造名字", () => {
    const db = controlDb();
    const mem = memoryDb();
    addBot(db, "bot_pm", "项目经理甲");
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲" });
    addKr(db, { krId: "kr_a_2", projectId: "prj_test_a", title: "报告定稿", ownerBotId: null });
    addPathDelivery(db, {
      deliveryId: "krd_a_path",
      krId: "kr_a_2",
      projectId: "prj_test_a",
      absPath: "C:/work/out/report.pdf",
      relPath: "out/report.pdf",
      lifecycle: "accepted",
      targetText: "报告 PDF",
      note: "已验收版本",
    });

    const res = new ProjectOutcomesService({ controlDb: db, memoryDb: mem }).listProjectOutcomes("prj_test_a");
    expect(res.items.length).toBe(1);
    const item = res.items[0] as KrDeliveryOutcome;
    expect(item.sourceKind).toBe("kr_delivery");
    expect(item.location).toBe("C:/work/out/report.pdf");
    expect(item.absPath).toBe("C:/work/out/report.pdf");
    expect(item.relPath).toBe("out/report.pdf");
    expect(item.deliveryKind).toBe("path");
    expect(item.ownerBotId).toBeNull();
    expect(item.ownerBotName).toBeNull();
    expect(item.status).toBe("accepted");
    expect(item.sizeBytes).toBe(1234);
    expect(item.mtimeMs).toBe(1700000000000);
    expect(item.sha256).toBe("b".repeat(64));
    expect(item.submittedById).toBe("bot_pm");
    expect(item.krLifecycle).toBe("active");
    expect(item.projectMatchBy).toBe("foreign_key");
  });

  it("作品记忆按项目短键归属标 project_key；ai_visible=0 仍如实返回原字段不做隐藏过滤", () => {
    const db = controlDb();
    const mem = memoryDb();
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲" });
    addMemory(mem, {
      entryId: "mem_a_key",
      scopeId: "alpha",
      title: "按短键归属的作品",
      body: "正文",
      aiVisible: 0,
      visibility: "private",
      createdById: "bot_author",
      tags: ["分镜", "成片"],
    });

    const svc = new ProjectOutcomesService({ controlDb: db, memoryDb: mem });
    const res = svc.listProjectOutcomes("alpha");
    expect(res.items.length).toBe(1);
    const item = res.items[0] as WorkMemoryOutcome;
    expect(item.projectMatchBy).toBe("project_key");
    expect(item.scopeId).toBe("alpha");
    expect(item.aiVisible).toBe(false);
    expect(item.visibility).toBe("private");
    expect(item.createdById).toBe("bot_author");
    expect(item.createdByKind).toBe("bot");
    expect(item.tags).toEqual(["分镜", "成片"]);
    expect(item.ownerBotId).toBeNull();

    // 用内部 ID 查询同样命中（scope_id = 短键，按短键匹配）。
    const byId = svc.listProjectOutcomes("prj_test_a");
    expect(byId.items.map((i) => i.id)).toEqual(["mem_a_key"]);
    expect((byId.items[0] as WorkMemoryOutcome).projectMatchBy).toBe("project_key");
  });

  it("A 项目的记忆与资料绝不混入 B 项目；指向已删旧项目的孤儿记忆不串进任何现存项目", () => {
    const db = controlDb();
    const mem = memoryDb();
    addBot(db, "bot_pm", "项目经理甲");
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲" });
    addProject(db, { id: "prj_test_b", key: "beta", name: "项目乙" });
    addKr(db, { krId: "kr_a_1", projectId: "prj_test_a", title: "A 的交付", ownerBotId: "bot_pm" });
    addLinkDelivery(db, { deliveryId: "krd_a_1", krId: "kr_a_1", projectId: "prj_test_a", targetUrl: "https://example.com/a", updatedAt: "2026-12-20T00:00:00.000Z" });

    addMemory(mem, { entryId: "mem_a_by_id", scopeId: "prj_test_a", title: "A 项目记忆", body: "A", updatedAt: "2026-12-21T00:00:00.000Z" });
    addMemory(mem, { entryId: "mem_b_by_key", scopeId: "beta", title: "B 项目记忆", body: "B", updatedAt: "2026-12-21T00:00:00.000Z" });
    addMemory(mem, { entryId: "mem_orphan", scopeId: "prj_test_deleted_old", title: "孤儿作品", body: "孤儿内容", updatedAt: "2026-12-22T00:00:00.000Z" });
    addMemory(mem, { entryId: "mem_a_other_kind", scopeId: "prj_test_a", title: "非作品记忆", body: "x", kind: "lesson", updatedAt: "2026-12-23T00:00:00.000Z" });
    addMemory(mem, { entryId: "mem_a_forgotten", scopeId: "prj_test_a", title: "已遗忘作品", body: "x", status: "forgotten", updatedAt: "2026-12-24T00:00:00.000Z" });

    addArtifact(db, { itemId: "lib_a_only", projectId: "prj_test_a", metadata: artifactMetadata("lib_a_only", "A 的资料", "C:/work/a/out", { updatedAt: "2026-12-19T00:00:00.000Z" }) });
    addArtifact(db, { itemId: "lib_b_only", projectId: "prj_test_b", metadata: artifactMetadata("lib_b_only", "B 的资料", "C:/work/b/out", { updatedAt: "2026-12-19T00:00:00.000Z" }) });

    const svc = new ProjectOutcomesService({ controlDb: db, memoryDb: mem });
    const a = svc.listProjectOutcomes("alpha");
    const b = svc.listProjectOutcomes("beta");

    expect(a.items.map((i) => i.id).sort()).toEqual(["krd_a_1", "lib_a_only", "mem_a_by_id"]);
    expect(b.items.map((i) => i.id)).toEqual(["mem_b_by_key", "lib_b_only"]);
    expect(a.counts).toEqual({ kr_delivery: 1, work_memory: 1, project_resource: 1, total: 3 });
    expect(b.counts).toEqual({ kr_delivery: 0, work_memory: 1, project_resource: 1, total: 2 });

    // 孤儿记忆、非 artifact 记忆、非 active 记忆都不出现在任何现存项目列表里。
    for (const list of [a, b]) {
      const ids = list.items.map((i) => i.id);
      expect(ids).not.toContain("mem_orphan");
      expect(ids).not.toContain("mem_a_other_kind");
      expect(ids).not.toContain("mem_a_forgotten");
      expect(JSON.stringify(list)).not.toContain("孤儿作品");
    }
    expect(a.items.some((i) => i.id === "lib_b_only")).toBe(false);
    expect(b.items.some((i) => i.id === "mem_a_by_id")).toBe(false);
    expect(JSON.stringify(a)).not.toContain("B 项目记忆");
    expect(JSON.stringify(b)).not.toContain("A 项目记忆");
  });

  it("作品记忆摘要截前 200 字且经 readCorpusTextSafe 脱敏，不回传未脱敏正文", () => {
    const db = controlDb();
    const mem = memoryDb();
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲" });
    const longTail = "TAIL_MARKER_SHOULD_NOT_LEAK";
    const body = "交付说明 password = SuperSecret123 联系电话 13812345678。" + "正".repeat(300) + longTail;
    addMemory(mem, {
      entryId: "mem_a_secret",
      scopeId: "prj_test_a",
      title: "作品说明 password = TitleSecret456",
      body,
      tags: ["分镜"],
    });

    const res = new ProjectOutcomesService({ controlDb: db, memoryDb: mem }).listProjectOutcomes("alpha");
    const item = res.items[0] as WorkMemoryOutcome;
    expect(item.summary.length).toBeLessThanOrEqual(200);
    expect(item.summary).toBe(item.bodyPreview);
    expect(item.summary).not.toContain("SuperSecret123");
    expect(item.summary).not.toContain("13812345678");
    expect(item.summary).toContain("138****5678");
    expect(item.title).not.toContain("TitleSecret456");
    expect(item.bodyChars).toBe(body.length);

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("SuperSecret123");
    expect(serialized).not.toContain("TitleSecret456");
    expect(serialized).not.toContain("13812345678");
    expect(serialized).not.toContain(longTail);
  });

  it("资料 artifact 按位置形态如实标 file/directory/bookmark_link/unmounted，凭据条目绝不进入成果", () => {
    const db = controlDb();
    const mem = memoryDb();
    addBot(db, "bot_pm", "项目经理甲");
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲" });
    const dir = tempDir("wb-outcomes-classify-");
    const existingDir = join(dir, "artifacts");
    mkdirSync(existingDir);
    const existingFile = join(dir, "report.pdf");
    writeFileSync(existingFile, "pdf");
    const missingDrive = ["Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z"].find((d) => !existsSync(`${d}:\\`));
    expect(missingDrive).toBeTruthy();

    addArtifact(db, { itemId: "lib_dir", projectId: "prj_test_a", metadata: artifactMetadata("lib_dir", "成果目录", existingDir, { botId: "bot_pm" }) });
    addArtifact(db, { itemId: "lib_file", projectId: "prj_test_a", metadata: artifactMetadata("lib_file", "报告文件", existingFile, { state: "pending" }) });
    addArtifact(db, { itemId: "lib_url", projectId: "prj_test_a", metadata: artifactMetadata("lib_url", "外部链接", "https://example.com/share/demo") });
    addArtifact(db, { itemId: "lib_empty", projectId: "prj_test_a", metadata: artifactMetadata("lib_empty", "空位置", "", { state: "ignored" }) });
    addArtifact(db, { itemId: "lib_unmounted", projectId: "prj_test_a", metadata: artifactMetadata("lib_unmounted", "离线盘书签", `${missingDrive}:\\deliverables\\final`) });
    addArtifact(db, {
      itemId: "lib_cred",
      projectId: "prj_test_a",
      kind: "credential",
      sealed: "ciphertext-not-plaintext",
      metadata: {
        id: "lib_cred",
        version: 1,
        kind: "credential",
        state: "active",
        title: "凭据不应出现",
        location: "https://secret.example.com",
        note: "secret note",
        botId: "bot_pm",
        links: [],
      },
    });

    const res = new ProjectOutcomesService({ controlDb: db, memoryDb: mem }).listProjectOutcomes("alpha");
    expect(res.counts.project_resource).toBe(5);
    expect(res.items.some((i) => i.id === "lib_cred")).toBe(false);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("凭据不应出现");
    expect(serialized).not.toContain("ciphertext-not-plaintext");

    const byId = new Map(res.items.map((i) => [i.id, i as ProjectResourceOutcome]));
    expect(byId.get("lib_dir")!.itemKind).toBe("directory");
    expect(byId.get("lib_dir")!.itemKindBasis).toBe("no_extension");
    expect(byId.get("lib_dir")!.location).toBe(existingDir);
    expect(byId.get("lib_dir")!.ownerBotId).toBe("bot_pm");
    expect(byId.get("lib_dir")!.ownerBotName).toBe("项目经理甲");

    expect(byId.get("lib_file")!.itemKind).toBe("file");
    expect(byId.get("lib_file")!.itemKindBasis).toBe("file_extension");
    expect(byId.get("lib_file")!.status).toBe("pending"); // 原样状态，不翻译成定稿

    expect(byId.get("lib_url")!.itemKind).toBe("bookmark_link");
    expect(byId.get("lib_url")!.itemKindBasis).toBe("url_scheme");

    expect(byId.get("lib_empty")!.itemKind).toBe("unmounted");
    expect(byId.get("lib_empty")!.itemKindBasis).toBe("no_location");
    expect(byId.get("lib_empty")!.status).toBe("ignored");

    expect(byId.get("lib_unmounted")!.itemKind).toBe("unmounted");
    expect(byId.get("lib_unmounted")!.itemKindBasis).toBe("drive_root_missing");
  });

  it("来源表/库缺失时对应来源返回空数组与 unavailable 不抛错；单条损坏资料元数据不拖垮整页", () => {
    // 1) 完整 control，但未注入 memoryDb → work_memory unavailable 且空数组
    const db = controlDb();
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲" });
    addArtifact(db, { itemId: "lib_good", projectId: "prj_test_a", metadata: artifactMetadata("lib_good", "正常资料", "C:/work/out") });
    addArtifact(db, { itemId: "lib_bad_shape", projectId: "prj_test_a", metadata: [] });

    const svc = new ProjectOutcomesService({ controlDb: db });
    const res = svc.listProjectOutcomes("alpha");
    expect(res.sourceStatus.work_memory).toBe("unavailable");
    expect(res.items.filter((i) => i.sourceKind === "work_memory")).toEqual([]);
    expect(res.items.map((i) => i.id)).toEqual(["lib_good"]);
    expect(res.sourceStatus.kr_delivery).toBe("ok");
    expect(res.sourceStatus.project_resource).toBe("ok");

    // 2) memoryDb 存在但没有迁移表 → 仍不抛错
    const bareMem = openSqlite(":memory:");
    cleanups.push(() => {
      try {
        bareMem.close();
      } catch {
        /* closed */
      }
    });
    const res2 = new ProjectOutcomesService({ controlDb: db, memoryDb: bareMem }).listProjectOutcomes("alpha");
    expect(res2.sourceStatus.work_memory).toBe("unavailable");
    expect(res2.items.map((i) => i.id)).toEqual(["lib_good"]);

    // 3) control 库只有 sf_projects（其它权威表缺失）→ 三个来源 unavailable 且空数组，不抛错
    const bare = openSqlite(":memory:");
    cleanups.push(() => {
      try {
        bare.close();
      } catch {
        /* closed */
      }
    });
    bare.exec(
      `CREATE TABLE sf_projects (project_id TEXT PRIMARY KEY, key TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', owner_principal_id TEXT, root_path TEXT, created_at TEXT, updated_at TEXT)`,
    );
    bare
      .prepare(`INSERT INTO sf_projects (project_id, key, name, status, created_at, updated_at) VALUES ('prj_bare', 'bare', '裸库项目', 'active', ?, ?)`)
      .run(TS, TS);
    const res3 = new ProjectOutcomesService({ controlDb: bare }).listProjectOutcomes("bare");
    expect(res3.items).toEqual([]);
    expect(res3.counts).toEqual({ kr_delivery: 0, work_memory: 0, project_resource: 0, total: 0 });
    expect(res3.sourceStatus).toEqual({ kr_delivery: "unavailable", work_memory: "unavailable", project_resource: "unavailable" });
    expect(res3.owner).toEqual({ principalId: null, displayName: null, kind: null });
    expect(res3.folderScanStatus).toBe("not_requested");
    expect(res3.folderFiles).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 三、目录扫描安全
// ─────────────────────────────────────────────────────────────────────────────

describe("绑定文件夹第一层浅扫（默认绝不碰磁盘）", () => {
  it("默认不传 includeFolderFiles 绝不扫描（not_requested + 空数组），即使绑定目录真实存在且有文件", () => {
    const db = controlDb();
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲", rootPath: null });
    const root = tempDir("wb-outcomes-folder-");
    writeFileSync(join(root, "should-not-be-listed.txt"), "hello");
    addRoot(db, "root_a_1", "prj_test_a", root);

    const svc = new ProjectOutcomesService({ controlDb: db });
    const byDefault = svc.listProjectOutcomes("alpha");
    expect(byDefault.folderScanStatus).toBe("not_requested");
    expect(byDefault.folderFiles).toEqual([]);
    const explicitFalse = svc.listProjectOutcomes("alpha", { includeFolderFiles: false });
    expect(explicitFalse.folderScanStatus).toBe("not_requested");
    expect(explicitFalse.folderFiles).toEqual([]);

    // 仅显式开启才扫描，且只返回 name/sizeBytes/mtimeMs 三项。
    const scanned = svc.listProjectOutcomes("alpha", { includeFolderFiles: true });
    expect(scanned.folderScanStatus).toBe("scanned");
    expect(scanned.folderFiles.map((f) => f.name)).toEqual(["should-not-be-listed.txt"]);
    const entry = scanned.folderFiles[0]!;
    expect(Object.keys(entry).sort()).toEqual(["mtimeMs", "name", "sizeBytes"]);
    expect(entry.sizeBytes).toBe(5);
    expect(Number.isFinite(entry.mtimeMs)).toBe(true);
  });

  it("开启时只列第一层普通文件，跳过子目录/.git/node_modules/符号链接，不递归不读内容", () => {
    const db = controlDb();
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲" });
    const base = tempDir("wb-outcomes-scan-");
    const root = join(base, "root");
    mkdirSync(root);
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "outside-secret.txt"), "outside");
    writeFileSync(join(root, "a.txt"), "12345");
    writeFileSync(join(root, "b.md"), "1234567");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "nested.txt"), "nested");
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "config"), "git");
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "pkg.js"), "pkg");
    // 目录联接（junction）在 Windows 上无需管理员即可创建；指向目录外，绝不能被跟随。
    symlinkSync(outside, join(root, "linked-outside"), "junction");
    addRoot(db, "root_a_1", "prj_test_a", root);

    const res = new ProjectOutcomesService({ controlDb: db }).listProjectOutcomes("alpha", { includeFolderFiles: true });
    expect(res.folderScanStatus).toBe("scanned");
    const names = res.folderFiles.map((f) => f.name).sort();
    expect(names).toEqual(["a.txt", "b.md"]);
    expect(names).not.toContain("nested.txt");
    expect(names).not.toContain("outside-secret.txt");
    expect(names).not.toContain("linked-outside");
    expect(names).not.toContain(".git");
    expect(names).not.toContain("config");
    expect(names).not.toContain("pkg.js");
  });

  it("最多返回 200 个第一层文件", () => {
    const db = controlDb();
    addProject(db, { id: "prj_test_a", key: "alpha", name: "项目甲" });
    const root = tempDir("wb-outcomes-limit-");
    for (let i = 0; i < 205; i += 1) {
      writeFileSync(join(root, `f${String(i).padStart(3, "0")}.txt`), "x");
    }
    addRoot(db, "root_a_1", "prj_test_a", root);
    const res = new ProjectOutcomesService({ controlDb: db }).listProjectOutcomes("alpha", { includeFolderFiles: true });
    expect(res.folderScanStatus).toBe("scanned");
    expect(res.folderFiles.length).toBe(200);
    expect(res.folderFiles[0]!.name).toBe("f000.txt");
    expect(res.folderFiles[199]!.name).toBe("f199.txt");
  });

  it("未绑定返回 unbound；目录不存在/是文件/是符号链接根时返回 unavailable 且不抛错；旧单根 root_path 可兜底", () => {
    const db = controlDb();
    addProject(db, { id: "prj_test_unbound", key: "unbound", name: "未绑定项目", rootPath: null });
    addProject(db, { id: "prj_test_missing", key: "missingdir", name: "缺目录项目" });
    addProject(db, { id: "prj_test_file", key: "fileroot", name: "文件根项目" });
    addProject(db, { id: "prj_test_link", key: "linkroot", name: "链接根项目" });
    addProject(db, { id: "prj_test_legacy", key: "legacyroot", name: "旧单根项目" });

    const base = tempDir("wb-outcomes-unavail-");
    const realDir = join(base, "real");
    mkdirSync(realDir);
    writeFileSync(join(realDir, "inside.txt"), "inside");
    const fileRoot = join(base, "not-a-dir.txt");
    writeFileSync(fileRoot, "file");
    const linkRoot = join(base, "root-link");
    symlinkSync(realDir, linkRoot, "junction");

    addRoot(db, "root_missing", "prj_test_missing", join(base, "does-not-exist"));
    addRoot(db, "root_file", "prj_test_file", fileRoot);
    addRoot(db, "root_link", "prj_test_link", linkRoot);
    // legacyroot 不写 sf_project_roots，只在 sf_projects.root_path 绑定（旧单根字段兜底）。
    db.prepare(`UPDATE sf_projects SET root_path = ? WHERE project_id = 'prj_test_legacy'`).run(realDir);

    const svc = new ProjectOutcomesService({ controlDb: db });
    const unbound = svc.listProjectOutcomes("unbound", { includeFolderFiles: true });
    expect(unbound.folderScanStatus).toBe("unbound");
    expect(unbound.folderFiles).toEqual([]);
    for (const key of ["missingdir", "fileroot", "linkroot"]) {
      const res = svc.listProjectOutcomes(key, { includeFolderFiles: true });
      expect(res.folderScanStatus).toBe("unavailable");
      expect(res.folderFiles).toEqual([]);
    }
    const legacy = svc.listProjectOutcomes("legacyroot", { includeFolderFiles: true });
    expect(legacy.folderScanStatus).toBe("scanned");
    expect(legacy.folderFiles.map((f) => f.name)).toEqual(["inside.txt"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 四、对话直达窄端口桥接
// ─────────────────────────────────────────────────────────────────────────────

function fakePorts(overrides: Partial<ProjectConversationPorts> = {}): ProjectConversationPorts {
  return {
    listBoundSessions: vi.fn(async (): Promise<ProjectBoundSessionRow[]> => []),
    provision: vi.fn(async () => ({ hostSessionId: "session-new-default", sessionUid: "ses_new_default" })),
    prompt: vi.fn(async () => ({ requestId: "req-default", accepted: true })),
    isDeliveryStarted: vi.fn(async () => false),
    ...overrides,
  };
}

describe("对话直达：查找/复用真实会话（窄端口注入）", () => {
  it("findConversation 严格过滤 host !== 'dsh' 的假会话行，优先活跃原生会话并区分原生 ID 与内部 sessionUid", async () => {
    const rows: ProjectBoundSessionRow[] = [
      { host: "superfish-managed", hostSessionId: "fake-native-looking", sessionUid: "ses_fake", botId: "bot_pm", status: "active" },
      { host: "dsh", hostSessionId: "session-idle", sessionUid: "ses_idle", botId: "bot_pm", status: "idle" },
      { host: "dsh", hostSessionId: "session-active", sessionUid: "ses_active", botId: "bot_pm", status: "active" },
      { host: "dsh", hostSessionId: "session-closed", sessionUid: "ses_closed", botId: "bot_pm", status: "closed" },
      { host: "dsh", hostSessionId: null, sessionUid: "ses_no_native", botId: "bot_pm", status: "active" },
    ];
    const listBoundSessions = vi.fn(async () => rows);
    const svc = new ProjectConversationService(fakePorts({ listBoundSessions }));
    const found = await svc.findConversation({ projectKey: "alpha", botId: "bot_pm" });
    expect(found.found).toBe(true);
    expect(found.conversation).toEqual({
      hostSessionId: "session-active",
      sessionUid: "ses_active",
      botId: "bot_pm",
      host: "dsh",
      status: "active",
    });
    expect(found.conversation!.hostSessionId).not.toBe(found.conversation!.sessionUid);
    expect(found.ignored).toEqual({ nonDsh: 1, missingNativeId: 1, unusableStatus: 1 });
    expect(listBoundSessions).toHaveBeenCalledWith({ projectKey: "alpha", botId: "bot_pm" });

    // 只有假行时绝不把内部 sessionUid 当原生 hostSessionId 返回。
    const fakeOnly = new ProjectConversationService(fakePorts({ listBoundSessions: vi.fn(async () => [rows[0]!]) }));
    const none = await fakeOnly.findConversation({ projectKey: "alpha" });
    expect(none.found).toBe(false);
    expect(none.conversation).toBeNull();
    expect(none.ignored.nonDsh).toBe(1);
  });

  it("已有活跃 dsh 会话时 ensureConversation 复用（reused=true，provision 调用 0 次）", async () => {
    const listBoundSessions = vi.fn(async (): Promise<ProjectBoundSessionRow[]> => [
      { host: "superfish-managed", hostSessionId: "fake", sessionUid: "ses_fake", status: "active" },
      { host: "dsh", hostSessionId: "session-real-1", sessionUid: "ses_real_1", botId: "bot_pm", status: "idle" },
    ]);
    const provision = vi.fn(async () => ({ hostSessionId: "session-should-not-exist", sessionUid: "ses_should_not" }));
    const svc = new ProjectConversationService(fakePorts({ listBoundSessions, provision }));
    const res = await svc.ensureConversation({
      projectKey: "alpha",
      botId: "bot_pm",
      role: "pm",
      cwd: "C:/work/alpha",
      agentPreset: "super-agent-pm",
    });
    expect(res).toEqual({ hostSessionId: "session-real-1", sessionUid: "ses_real_1", reused: true });
    expect(provision).toHaveBeenCalledTimes(0);
  });

  it("无可用会话时 ensureConversation 调 provision 一次，透传参数并返回原生 hostSessionId（reused=false）", async () => {
    const listBoundSessions = vi.fn(async (): Promise<ProjectBoundSessionRow[]> => [
      { host: "superfish-managed", hostSessionId: "fake", sessionUid: "ses_fake", status: "active" },
      { host: "dsh", hostSessionId: "session-closed", sessionUid: "ses_closed", status: "closed" },
    ]);
    const provision = vi.fn(async () => ({ hostSessionId: "session-new-1", sessionUid: "ses_new_1" }));
    const svc = new ProjectConversationService(fakePorts({ listBoundSessions, provision }));
    const res = await svc.ensureConversation({
      projectKey: "alpha",
      botId: "bot_pm",
      role: "pm",
      cwd: "C:/work/alpha",
      agentPreset: "super-agent-pm",
    });
    expect(res).toEqual({ hostSessionId: "session-new-1", sessionUid: "ses_new_1", reused: false });
    expect(provision).toHaveBeenCalledTimes(1);
    expect(provision).toHaveBeenCalledWith({
      projectKey: "alpha",
      role: "pm",
      botId: "bot_pm",
      cwd: "C:/work/alpha",
      agentPreset: "super-agent-pm",
    });
    expect(res.hostSessionId).not.toBe(res.sessionUid);
  });

  it("未给 role 时按最小权限 worker 传给端口；provision 返回空原生 ID 时抛错不冒充", async () => {
    const provision = vi.fn(async () => ({ hostSessionId: "session-new-2", sessionUid: "ses_new_2" }));
    const svc = new ProjectConversationService(fakePorts({ provision }));
    await svc.ensureConversation({ projectKey: "alpha" });
    expect(provision).toHaveBeenCalledWith({ projectKey: "alpha", role: "worker" });

    const broken = new ProjectConversationService(
      fakePorts({ provision: vi.fn(async () => ({ hostSessionId: "", sessionUid: "ses_only" })) }),
    );
    await expect(broken.ensureConversation({ projectKey: "alpha" })).rejects.toThrow(/PROVISION_RESULT_INVALID/);
  });
});

describe("对话直达：投递并确认开跑（不把入队说成已运行）", () => {
  it("prompt 返回 accepted:false 立即 failed（confirmed=false），不调用 isDeliveryStarted", async () => {
    const prompt = vi.fn(async () => ({ requestId: "req-rejected", accepted: false }));
    const isDeliveryStarted = vi.fn(async () => true);
    const svc = new ProjectConversationService(fakePorts({ prompt, isDeliveryStarted }));
    const res = await svc.promptAndConfirmRunning({
      hostSessionId: "session-real-1",
      text: "请开始处理",
      timeoutMs: 200,
      pollIntervalMs: 10,
    });
    expect(res.confirmed).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.message).not.toContain("已开始处理");
    expect(prompt).toHaveBeenCalledWith({ hostSessionId: "session-real-1", text: "请开始处理" });
    expect(isDeliveryStarted).toHaveBeenCalledTimes(0);
  });

  it("prompt 抛错返回 failed 诚实文案，不调用观测器", async () => {
    const prompt = vi.fn(async () => {
      throw new Error("transport down");
    });
    const isDeliveryStarted = vi.fn(async () => true);
    const svc = new ProjectConversationService(fakePorts({ prompt, isDeliveryStarted }));
    const res = await svc.promptAndConfirmRunning({ hostSessionId: "session-real-1", text: "x", timeoutMs: 100, pollIntervalMs: 10 });
    expect(res.confirmed).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.message).toContain("投递失败");
    expect(isDeliveryStarted).toHaveBeenCalledTimes(0);
  });

  it("isDeliveryStarted 第 2 次变 true → confirmed=true / status='running' / '对方已开始处理'", async () => {
    const prompt = vi.fn(async () => ({ requestId: "req-run-1", accepted: true }));
    const observations: Array<{ requestId?: string | null; hostSessionId: string }> = [];
    const isDeliveryStarted = vi.fn(async (input: { requestId?: string | null; hostSessionId: string }) => {
      observations.push(input);
      return observations.length >= 2;
    });
    const svc = new ProjectConversationService(fakePorts({ prompt, isDeliveryStarted }));
    const res = await svc.promptAndConfirmRunning({ hostSessionId: "session-real-1", text: "开始吧", timeoutMs: 500, pollIntervalMs: 10 });
    expect(res).toEqual({ confirmed: true, status: "running", message: "对方已开始处理" });
    expect(isDeliveryStarted).toHaveBeenCalledTimes(2);
    expect(observations[0]).toEqual({ requestId: "req-run-1", hostSessionId: "session-real-1" });
  });

  it("始终未观测到开跑，超过超时后诚实返回 queued_unconfirmed（不把入队说成已运行）", async () => {
    const prompt = vi.fn(async () => ({ requestId: "req-queued-1", accepted: true }));
    const isDeliveryStarted = vi.fn(async () => false);
    const svc = new ProjectConversationService(fakePorts({ prompt, isDeliveryStarted }));
    const startedAt = Date.now();
    const res = await svc.promptAndConfirmRunning({ hostSessionId: "session-real-1", text: "排队吧", timeoutMs: 80, pollIntervalMs: 15 });
    const elapsed = Date.now() - startedAt;
    expect(res.confirmed).toBe(false);
    expect(res.status).toBe("queued_unconfirmed");
    expect(res.message).toBe("消息已送入会话，暂未确认对方已开始处理");
    expect(res.message).not.toBe("对方已开始处理");
    expect(isDeliveryStarted.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(elapsed).toBeGreaterThanOrEqual(70);
  });

  it("观测器抛错不当作已开跑，超时仍返回 queued_unconfirmed", async () => {
    const isDeliveryStarted = vi.fn(async () => {
      throw new Error("observer down");
    });
    const svc = new ProjectConversationService(fakePorts({ isDeliveryStarted }));
    const res = await svc.promptAndConfirmRunning({ hostSessionId: "session-real-1", text: "x", timeoutMs: 40, pollIntervalMs: 10 });
    expect(res.confirmed).toBe(false);
    expect(res.status).toBe("queued_unconfirmed");
    expect(res.message).toBe("消息已送入会话，暂未确认对方已开始处理");
    expect(isDeliveryStarted.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("prompt 未返回 requestId 时以 null 传给观测器，仍按观测结果确认开跑", async () => {
    const prompt = vi.fn(async () => ({ accepted: true }));
    const isDeliveryStarted = vi.fn(async () => true);
    const svc = new ProjectConversationService(fakePorts({ prompt, isDeliveryStarted }));
    const res = await svc.promptAndConfirmRunning({ hostSessionId: "session-real-1", text: "x", timeoutMs: 50, pollIntervalMs: 5 });
    expect(res.confirmed).toBe(true);
    expect(res.status).toBe("running");
    expect(isDeliveryStarted).toHaveBeenCalledWith({ requestId: null, hostSessionId: "session-real-1" });
  });
});
