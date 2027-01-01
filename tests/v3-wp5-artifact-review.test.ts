/**
 * SAMPLE-1 (WP5) artifact review backend slice — contract behavior tests.
 *
 * Sandbox only: every sqlite file and media file lives under os.tmpdir(); never touches the
 * production data dir. Run directly:
 *   node .../vitest.mjs run --root <worktree> --maxWorkers=2 tests/v3-wp5-artifact-review.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { ARTIFACT_SAMPLE_TABLES, ensureArtifactSampleSchema } from "../src/storage/artifact-store.ts";
import { seedSample1Preview, SAMPLE1_SEED_IDS } from "../src/app/artifacts/seed-sample1.ts";
import { ensureSampleMedia } from "../src/app/artifacts/media-generator.ts";
import {
  createArtifactHttpHandler,
  createArtifactRouter,
  registerArtifactRoutes,
  type ArtifactRouteResult,
} from "../src/host/routes/artifact-routes.ts";

const ROOT_TMP = mkdtempSync(join(tmpdir(), "sf-s1-art-"));
const MEDIA_DIR = join(ROOT_TMP, "seed-media");
const TEMPLATE_DB_PATH = join(ROOT_TMP, "template-control.sqlite");
const cleanupTasks: Array<() => void> = [];
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));

beforeAll(() => {
  // One-off warm-up: ffmpeg testsrc generation (42s 1280x720) takes several seconds once.
  ensureSampleMedia(MEDIA_DIR);
  // One migrated control DB template (all formal migrations), copied per sandbox test.
  const template = openSqlite(TEMPLATE_DB_PATH);
  const migrated = ensureMigrations(template, "control");
  expect(migrated.version).toBe(CONTROL_MAX_VERSION);
  template.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  template.close();
}, 180_000);

afterAll(() => {
  while (cleanupTasks.length > 0) {
    try {
      cleanupTasks.pop()!();
    } catch {
      /* ignore */
    }
  }
  try {
    rmSync(ROOT_TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

interface Sandbox {
  readonly db: SqlDatabase;
  readonly call: (method: string, subpath: string, body?: Record<string, unknown>, isOwner?: boolean) => ArtifactRouteResult;
}

function dataOf(result: ArtifactRouteResult): any {
  if (result.kind !== "json") throw new Error("expected json result");
  expect(result.body.ok).toBe(true);
  expect(result.body.error).toBeNull();
  return result.body.data;
}

function failOf(result: ArtifactRouteResult): { status: number; code: string; message: string } {
  if (result.kind !== "json") throw new Error("expected json result");
  expect(result.body.ok).toBe(false);
  return { status: result.status, code: result.body.error?.code ?? "", message: result.body.error?.message ?? "" };
}

function makeSandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "sf-s1-art-db-"));
  const dbPath = join(dir, "control.sqlite");
  copyFileSync(TEMPLATE_DB_PATH, dbPath);
  const db = openSqlite(dbPath);
  ensureArtifactSampleSchema(db);
  ensureArtifactSampleSchema(db); // idempotent
  seedSample1Preview(db, { mediaDir: MEDIA_DIR });
  const router = createArtifactRouter({ db, mediaDir: MEDIA_DIR });
  cleanupTasks.push(() => db.close());
  cleanupTasks.push(() => rmSync(dir, { recursive: true, force: true }));
  return {
    db,
    call: (method, subpath, body, isOwner = true) =>
      router({
        method,
        path: `/superfish/api/v3${subpath}`,
        ...(body !== undefined ? { body } : {}),
        isOwner,
      }),
  };
}

describe("SAMPLE-1 artifact review backend (WP5)", () => {
  it("schema + seed: overview order data, 3 pending, 3 streams with 2 sessions each, shelf of 7", () => {
    const s = makeSandbox();
    const data = dataOf(s.call("GET", "/project-overview?projectKey=proj_yanwen_ep3"));

    expect(data.projectKey).toBe("proj_yanwen_ep3");
    expect(data.title).toBe("言纹 · 第 3 集交付");
    expect(data.goalText).toBe("做出一部让观众追下去的东方奇幻短剧");
    expect(data.progressText).toBe("4 / 11 项关键成果已验收（36%）");
    expect(data.progressHint).toBe("项目不以 100% 为必须终点");
    expect(data.pendingCount).toBe(3);
    expect(data.removedCount).toBe(0);
    expect(data.streams.map((x: any) => x.name)).toEqual(["剧本与台词", "画面与镜头", "声音与混音"]);
    expect(data.streams[2].progressText).toBe("3/7");
    for (const stream of data.streams) {
      expect(stream.sessionCount).toBe(2);
      expect(stream.sessions.length).toBe(2);
      for (const sess of stream.sessions) {
        expect(sess.streamId).toBe(stream.streamId);
        expect(sess.roleLabel.length).toBeGreaterThan(0);
        expect(sess.deviceAgentLabel.length).toBeGreaterThan(0);
        expect(sess.lastActiveText.length).toBeGreaterThan(0);
        expect(sess.doingText.length).toBeGreaterThan(0);
      }
    }
    expect(data.pendingItems.length).toBe(3);
    expect(data.pendingItems[0].krId).toBe("kr_video_v3");
    expect(data.pendingItems.map((x: any) => x.krId).sort()).toEqual(["kr_image_character", "kr_video_v3", "kr_xlsx_story"]);
    expect(data.shelfItems.length).toBe(7);
    expect(new Set(data.shelfItems.map((x: any) => x.kind))).toEqual(new Set(["video", "xlsx", "markdown", "image", "zip_pdf"]));
    const accepted = data.shelfItems.find((x: any) => x.krId === "kr_episode1_accepted");
    expect(accepted.status).toBe("accepted");
    expect(accepted.acceptedMeta.actor).toBe("owner");
    expect(accepted.acceptedMeta.at).toBe("2026-12-21T16:40:00.000Z");
    expect(accepted.acceptedMeta.comment.length).toBeGreaterThan(0);
    const draft = data.shelfItems.find((x: any) => x.krId === "kr_test_draft");
    expect(draft).toBeTruthy();

    const tableNames = (s.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sf_art_v3_%'").all() as any[]).map((r) => String(r.name));
    for (const t of ARTIFACT_SAMPLE_TABLES) expect(tableNames).toContain(t);
    expect(tableNames.length).toBeGreaterThanOrEqual(ARTIFACT_SAMPLE_TABLES.length);
  });

  it("owner gate: every write route rejects a non-owner with 403 and leaves state intact", () => {
    const s = makeSandbox();
    const writes: Array<[string, Record<string, unknown>]> = [
      ["/sessions/assign-stream", { sessionUid: "ses_script_01", targetStreamId: "ws_sound" }],
      ["/kr-annotations", { krId: "kr_video_v3", versionId: "ver_video_v3", kind: "time", startSec: 1, body: "x" }],
      ["/kr-versions/simulate", { krId: "kr_video_v3" }],
      ["/kr-annotations/verdict", { annotationId: "ann_video_v3_time_1250", verdict: "confirmed" }],
      ["/kr-decision", { krId: "kr_image_character", decision: "accept" }],
      ["/asset-edit", { entryId: "asset_setting_md", content: "x" }],
      ["/kr-save-to-library", { krId: "kr_markdown_setting", folder: "设定资料", tags: [] }],
      ["/kr-remove", { krId: "kr_test_draft" }],
      ["/kr-restore", { krId: "kr_test_draft" }],
    ];
    for (const [path, body] of writes) {
      const res = s.call("POST", path, body, false);
      const f = failOf(res);
      expect(f.status).toBe(403);
      expect(f.code).toBe("OWNER_REQUIRED");
    }
    const after = dataOf(s.call("GET", "/project-overview?projectKey=proj_yanwen_ep3", undefined, false));
    expect(after.pendingCount).toBe(3);
    expect(after.removedCount).toBe(0);
    const anns = dataOf(s.call("GET", "/kr-annotations?krId=kr_video_v3&versionId=ver_video_v3", undefined, false));
    expect(anns.items.length).toBe(3);
  });

  it("sessions/assign-stream: only streamId changes; title and role unchanged", () => {
    const s = makeSandbox();
    const before = dataOf(s.call("GET", "/project-overview?projectKey=proj_yanwen_ep3"));
    const beforeSession = before.streams.flatMap((x: any) => x.sessions).find((x: any) => x.sessionUid === "ses_script_01");
    expect(beforeSession.streamId).toBe("ws_script");

    const data = dataOf(s.call("POST", "/sessions/assign-stream", { sessionUid: "ses_script_01", targetStreamId: "ws_sound" }));
    expect(data).toEqual({ sessionUid: "ses_script_01", streamId: "ws_sound", titleUnchanged: true, roleUnchanged: true });

    const after = dataOf(s.call("GET", "/project-overview?projectKey=proj_yanwen_ep3"));
    const moved = after.streams.flatMap((x: any) => x.sessions).find((x: any) => x.sessionUid === "ses_script_01");
    expect(moved.streamId).toBe("ws_sound");
    expect(moved.title).toBe(beforeSession.title);
    expect(moved.roleLabel).toBe(beforeSession.roleLabel);
    expect(after.streams.find((x: any) => x.streamId === "ws_sound").sessionCount).toBe(3);
    expect(after.streams.find((x: any) => x.streamId === "ws_script").sessionCount).toBe(1);
  });

  it("preset V3 annotations: exactly 3 exact anchors; add 31.2s mention annotation -> count 3→4", () => {
    const s = makeSandbox();
    const before = dataOf(s.call("GET", "/kr-annotations?krId=kr_video_v3&versionId=ver_video_v3"));
    expect(before.items.length).toBe(3);
    expect(before.items.map((a: any) => a.body)).toEqual([
      "开场黑场太长，前 2 秒要见人物眼睛",
      "此处牌匾字有 AI 乱码，重绘",
      "BGM 在第 30 秒盖过人声",
    ]);
    const time = before.items.find((a: any) => a.kind === "time");
    expect(time.startSec).toBe(12.5);
    const range = before.items.find((a: any) => a.kind === "range");
    expect(range.startSec).toBe(24);
    expect(range.endSec).toBe(26.5);
    expect(range.region).toBeTruthy();
    expect(before.items.every((a: any) => a.verifiedByOwner === false)).toBe(true);

    const added = dataOf(
      s.call("POST", "/kr-annotations", {
        krId: "kr_video_v3",
        versionId: "ver_video_v3",
        kind: "time",
        startSec: 31.2,
        body: "这里人声被配乐盖住，把人声拉高 3dB",
        mentions: ["@混音负责人"],
      }),
    );
    expect(added.annotationCount).toBe(4);
    expect(added.annotation.verifiedByOwner).toBe(false);
    expect(added.annotation.author).toBe("owner");
    expect(added.annotation.startSec).toBe(31.2);
    expect(added.annotation.mentions).toEqual(["@混音负责人"]);
    expect(typeof added.annotation.annotationId).toBe("string");
    expect(added.annotation.annotationId.length).toBeGreaterThan(0);

    const after = dataOf(s.call("GET", "/kr-annotations?krId=kr_video_v3&versionId=ver_video_v3"));
    expect(after.items.length).toBe(4);
    const detail = dataOf(s.call("GET", "/kr-detail?krId=kr_video_v3"));
    expect(detail.kr.annotationCount).toBe(4);
    expect(detail.annotations.length).toBe(4);
  });

  it("region annotation roundtrip: region coordinates survive save and read exactly", () => {
    const s = makeSandbox();
    const region = { x: 0.6123, y: 0.2841, w: 0.1525, h: 0.0876 };
    const data = dataOf(
      s.call("POST", "/kr-annotations", {
        krId: "kr_image_character",
        versionId: "ver_image_v2",
        kind: "range",
        region,
        body: "袖口纹样改成云雷纹",
      }),
    );
    expect(data.annotationCount).toBe(2);
    expect(data.annotation.region).toEqual(region);
    const list = dataOf(s.call("GET", "/kr-annotations?krId=kr_image_character&versionId=ver_image_v2"));
    const found = list.items.find((a: any) => a.annotationId === data.annotation.annotationId);
    expect(found.region).toEqual(region);
    const presets = list.items.filter((a: any) => a.annotationId === "ann_image_v2_cuff");
    expect(presets.length).toBe(1);
    expect(presets[0].region.w).toBeGreaterThan(0);
  });

  it("simulate V4 compare: declared 3/4 before any verdict, all verifiedByOwner stay false", () => {
    const s = makeSandbox();
    dataOf(s.call("POST", "/kr-annotations", {
      krId: "kr_video_v3", versionId: "ver_video_v3", kind: "time", startSec: 31.2,
      body: "这里人声被配乐盖住，把人声拉高 3dB", mentions: ["@混音负责人"],
    }));
    const sim = dataOf(s.call("POST", "/kr-versions/simulate", { krId: "kr_video_v3", versionLabel: "V4" }));
    expect(sim.version.label).toBe("V4");
    expect(sim.version.versionId).toBe("ver_video_v4");
    expect(sim.version.authorClaimResolved).toBe(3);
    expect(sim.version.authorClaimTotal).toBe(4);
    const cmp = sim.compare;
    expect(cmp.fromVersionLabel).toBe("V3");
    expect(cmp.toVersionLabel).toBe("V4");
    expect(cmp.items.length).toBe(4);
    expect(cmp.declaredDoneCount).toBe(3);
    expect(cmp.declaredOpenCount).toBe(1);
    expect(cmp.items.filter((x: any) => x.authorClaim === "open").length).toBe(1);
    expect(cmp.items.find((x: any) => x.authorClaim === "open").body).toContain("BGM");
    expect(cmp.items.every((x: any) => x.verifiedByOwner === false)).toBe(true);

    const detail = dataOf(s.call("GET", "/kr-detail?krId=kr_video_v3"));
    expect(detail.kr.currentVersionId).toBe("ver_video_v4");
    expect(detail.activeVersion.label).toBe("V4");
    expect(detail.compareSummary.declaredDoneCount).toBe(3);
    expect(detail.compareSummary.declaredOpenCount).toBe(1);
    expect(detail.compareSummary.items.every((x: any) => x.verifiedByOwner === false)).toBe(true);
    const v3list = dataOf(s.call("GET", "/kr-annotations?krId=kr_video_v3&versionId=ver_video_v3"));
    expect(v3list.items.every((x: any) => x.verifiedByOwner === false)).toBe(true);
  });

  it("verdict: only confirmed becomes verifiedByOwner true; rejected stays false with verdictNote", () => {
    const s = makeSandbox();
    dataOf(s.call("POST", "/kr-annotations", {
      krId: "kr_video_v3", versionId: "ver_video_v3", kind: "time", startSec: 31.2,
      body: "这里人声被配乐盖住，把人声拉高 3dB", mentions: ["@混音负责人"],
    }));
    const sim = dataOf(s.call("POST", "/kr-versions/simulate", { krId: "kr_video_v3" }));
    const done = sim.compare.items.filter((x: any) => x.authorClaim === "declared_done");
    const rejectedItem = sim.compare.items.find((x: any) => x.authorClaim === "open");

    const confirmed = dataOf(s.call("POST", "/kr-annotations/verdict", { annotationId: done[0].annotationId, verdict: "confirmed" }));
    expect(confirmed.annotation.verifiedByOwner).toBe(true);
    expect(confirmed.annotation.ownerVerdict).toBe("confirmed");

    const rejected = dataOf(s.call("POST", "/kr-annotations/verdict", {
      annotationId: rejectedItem.annotationId, verdict: "rejected", note: "人声还是被压着，BGM 再降 3dB",
    }));
    expect(rejected.annotation.verifiedByOwner).toBe(false);
    expect(rejected.annotation.ownerVerdict).toBe("rejected");
    expect(rejected.annotation.verdictNote).toBe("人声还是被压着，BGM 再降 3dB");

    const detail = dataOf(s.call("GET", "/kr-detail?krId=kr_video_v3"));
    const flags = detail.compareSummary.items.map((x: any) => x.verifiedByOwner);
    expect(flags.filter((v: boolean) => v).length).toBe(1);
    const verifiedItem = detail.compareSummary.items.find((x: any) => x.verifiedByOwner === true);
    expect(verifiedItem.annotationId).toBe(done[0].annotationId);
    const openAfter = detail.compareSummary.items.find((x: any) => x.annotationId === rejectedItem.annotationId);
    expect(openAfter.verifiedByOwner).toBe(false);
    expect(openAfter.ownerVerdict).toBe("rejected");
  });

  it("kr-decision accept: status accepted + acceptedMeta; pending count 3 -> 2", () => {
    const s = makeSandbox();
    const data = dataOf(s.call("POST", "/kr-decision", { krId: "kr_image_character", decision: "accept" }));
    expect(data.kr.status).toBe("accepted");
    expect(data.kr.acceptedMeta.actor).toBe("owner");
    expect(Number.isNaN(Date.parse(data.kr.acceptedMeta.at))).toBe(false);
    expect(typeof data.kr.acceptedMeta.comment).toBe("string");
    const overview = dataOf(s.call("GET", "/project-overview?projectKey=proj_yanwen_ep3"));
    expect(overview.pendingCount).toBe(2);
    expect(overview.pendingItems.some((x: any) => x.krId === "kr_image_character")).toBe(false);
    expect(overview.shelfItems.find((x: any) => x.krId === "kr_image_character").status).toBe("accepted");
  });

  it("kr-decision reject: empty reason 400 (no state change); valid reason -> rejected + delivery receipt", () => {
    const s = makeSandbox();
    const empty = failOf(s.call("POST", "/kr-decision", { krId: "kr_xlsx_story", decision: "reject", reason: "   " }));
    expect(empty.status).toBe(400);
    expect(empty.message).toContain("退回");
    const unchanged = dataOf(s.call("GET", "/kr-detail?krId=kr_xlsx_story"));
    expect(unchanged.kr.status).toBe("pending_acceptance");

    const data = dataOf(s.call("POST", "/kr-decision", {
      krId: "kr_xlsx_story", decision: "reject", reason: "台词表第 3 场对白和分镜对不上，先改台词",
    }));
    expect(data.kr.status).toBe("rejected");
    expect(data.kr.rejectReason).toContain("台词表第 3 场");
    expect(data.deliveryReceipt.queued).toBe(true);
    expect(["host_queued", "queued"]).toContain(data.deliveryReceipt.deliveryState);
    expect(data.deliveryReceipt.message).toBe("已通过统一投递队列通知负责伙伴");
    const receiptCount = Number((s.db.prepare("SELECT COUNT(*) AS c FROM sf_art_v3_delivery_receipts WHERE kr_id = ?").get("kr_xlsx_story") as any).c);
    expect(receiptCount).toBe(1);
    const overview = dataOf(s.call("GET", "/project-overview?projectKey=proj_yanwen_ep3"));
    expect(overview.pendingCount).toBe(2);
  });

  it("kr-decision iterate: creates the next version and resets status to pending_acceptance", () => {
    const s = makeSandbox();
    const before = dataOf(s.call("GET", "/kr-detail?krId=kr_episode1_accepted"));
    expect(before.kr.status).toBe("accepted");
    const data = dataOf(s.call("POST", "/kr-decision", { krId: "kr_episode1_accepted", decision: "iterate" }));
    expect(data.kr.status).toBe("pending_acceptance");
    expect(data.newVersion.versionId).toBeTruthy();
    expect(data.newVersion.versionId).not.toBe(before.kr.currentVersionId);
    expect(data.kr.currentVersionId).toBe(data.newVersion.versionId);
    const overview = dataOf(s.call("GET", "/project-overview?projectKey=proj_yanwen_ep3"));
    expect(overview.pendingCount).toBe(4);
  });

  it("asset-directory + asset-edit: default workspace aggregation and new content hash/source label", () => {
    const s = makeSandbox();
    const dir = dataOf(s.call("GET", "/asset-directory?projectKey=proj_yanwen_ep3"));
    expect(dir.items.length).toBeGreaterThanOrEqual(5);
    const entry = dir.items.find((x: any) => x.entryId === "asset_setting_md");
    expect(entry).toBeTruthy();
    expect(entry.editedByUser).toBe(false);
    expect(entry.contentText.length).toBeGreaterThan(0);
    expect(entry.workspaceLabel).toContain("美术指导阿蓝");

    const newText = "# 场景设定与色彩脚本\n\n已按你的意见更新场景设定。\n";
    const edited = dataOf(s.call("POST", "/asset-edit", { entryId: "asset_setting_md", content: newText }));
    expect(edited.editedByUser).toBe(true);
    expect(edited.sourceLabel).toBe("由你手动编辑");
    expect(edited.newContentHash).toBe(createHash("sha256").update(newText, "utf8").digest("hex"));
    expect(edited.newContentHash).not.toBe(entry.contentSha256);
    expect(edited.entry.editedByUser).toBe(true);
    expect(edited.entry.contentText).toBe(newText);

    const again = dataOf(s.call("GET", "/asset-directory?projectKey=proj_yanwen_ep3"));
    expect(again.items.find((x: any) => x.entryId === "asset_setting_md").contentText).toBe(newText);
    const edits = Number((s.db.prepare("SELECT COUNT(*) AS c FROM sf_art_v3_edits WHERE entry_id = ?").get("asset_setting_md") as any).c);
    expect(edits).toBe(1);
  });

  it("kr-save-to-library: pending draft record with draftId and 书房 link", () => {
    const s = makeSandbox();
    const data = dataOf(s.call("POST", "/kr-save-to-library", { krId: "kr_markdown_setting", folder: "设定资料", tags: ["设定", "色彩"] }));
    expect(data.saved).toBe(true);
    expect(data.draftId.length).toBeGreaterThan(0);
    expect(data.message).toContain("书房草稿");
    expect(data.openLibraryUrl).toContain(data.draftId);
    const row = s.db.prepare("SELECT * FROM sf_art_v3_library_drafts WHERE draft_id = ?").get(data.draftId) as any;
    expect(row.status).toBe("pending");
    expect(row.folder).toBe("设定资料");
    expect(JSON.parse(String(row.tags_json))).toEqual(["设定", "色彩"]);
  });

  it("kr-remove -> immediate zero residue -> recently removed -> restore", () => {
    const s = makeSandbox();
    const before = dataOf(s.call("GET", "/project-overview?projectKey=proj_yanwen_ep3"));
    expect(before.shelfItems.some((x: any) => x.krId === "kr_test_draft")).toBe(true);

    const removed = dataOf(s.call("POST", "/kr-remove", { krId: "kr_test_draft" }));
    expect(removed).toEqual({ removed: true, krId: "kr_test_draft" });
    const after = dataOf(s.call("GET", "/project-overview?projectKey=proj_yanwen_ep3"));
    expect(after.shelfItems.some((x: any) => x.krId === "kr_test_draft")).toBe(false);
    expect(after.shelfItems.length).toBe(before.shelfItems.length - 1);
    expect(after.removedCount).toBe(1);
    expect(after.pendingCount).toBe(before.pendingCount);

    const gone = failOf(s.call("GET", "/kr-detail?krId=kr_test_draft"));
    expect(gone.status).toBe(404);
    expect(gone.message).toContain("已移除");
    const recent = dataOf(s.call("GET", "/kr-recently-removed?projectKey=proj_yanwen_ep3"));
    expect(recent.items.length).toBe(1);
    expect(recent.items[0].krId).toBe("kr_test_draft");

    const restored = dataOf(s.call("POST", "/kr-restore", { krId: "kr_test_draft" }));
    expect(restored.restored).toBe(true);
    expect(restored.kr.krId).toBe("kr_test_draft");
    const back = dataOf(s.call("GET", "/project-overview?projectKey=proj_yanwen_ep3"));
    expect(back.shelfItems.some((x: any) => x.krId === "kr_test_draft")).toBe(true);
    expect(back.removedCount).toBe(0);
    expect(dataOf(s.call("GET", "/kr-recently-removed?projectKey=proj_yanwen_ep3")).items.length).toBe(0);
    expect(dataOf(s.call("GET", "/kr-detail?krId=kr_test_draft")).kr.krId).toBe("kr_test_draft");
  });

  it("xlsx detail: two sheets with freezeFirstRow and Chinese rows for cell annotation", () => {
    const s = makeSandbox();
    const detail = dataOf(s.call("GET", "/kr-detail?krId=kr_xlsx_story"));
    expect(detail.sheets.length).toBe(2);
    expect(detail.sheets.map((x: any) => x.name)).toEqual(["分镜表", "台词表"]);
    for (const sheet of detail.sheets) {
      expect(sheet.freezeFirstRow).toBe(true);
      expect(sheet.columns.length).toBeGreaterThan(0);
      expect(sheet.rows.length).toBeGreaterThan(0);
      expect(sheet.rows[0].length).toBe(sheet.columns.length);
    }
    expect(detail.sheets[0].columns).toContain("镜号");
    expect(detail.sheets[1].name).toBe("台词表");
  });

  it("markdown detail: real markdown text with heading/table/task-list and whitelisted image urls", () => {
    const s = makeSandbox();
    const detail = dataOf(s.call("GET", "/kr-detail?krId=kr_markdown_setting"));
    expect(detail.markdownText).toContain("# 场景设定与色彩脚本");
    expect(detail.markdownText).toContain("| 场景 | 主色 | 光源 | 出现镜号 |");
    expect(detail.markdownText).toContain("- [ ] 补第 3 场夜戏的光位示意");
    expect(detail.imageUrls.length).toBe(2);
    expect(detail.imageUrls[0]).toContain("/superfish/api/v3/seed-media/");
    expect(detail.markdownText).toContain(detail.imageUrls[0]);
  });

  it("zip_pdf detail: zipTree with dir/file/previewText/previewUrl and pdfUrl", () => {
    const s = makeSandbox();
    const detail = dataOf(s.call("GET", "/kr-detail?krId=kr_zip_package"));
    expect(Array.isArray(detail.zipTree)).toBe(true);
    expect(detail.zipTree.some((x: any) => x.kind === "dir")).toBe(true);
    const textEntry = detail.zipTree.find((x: any) => x.kind === "file" && typeof x.previewText === "string");
    expect(textEntry.previewText.length).toBeGreaterThan(0);
    const pdfEntry = detail.zipTree.find((x: any) => typeof x.previewUrl === "string" && x.previewUrl.endsWith(".pdf"));
    expect(pdfEntry).toBeTruthy();
    expect(detail.pdfUrl).toContain("episode2_package.pdf");
    expect(detail.activeVersion.snapshotUrl).toContain("episode2_package.zip");
  });

  it("seed media: whitelisted files 200 with correct content types; traversal names rejected", () => {
    const s = makeSandbox();
    for (const [name, type] of [
      ["kr_video_v3.mp4", "video/mp4"],
      ["kr_video_v3_poster.png", "image/png"],
      ["episode2_package.pdf", "application/pdf"],
      ["episode2_package.zip", "application/zip"],
    ] as const) {
      const res = s.call("GET", `/seed-media/${name}`, undefined, false);
      expect(res.kind).toBe("file");
      if (res.kind === "file") {
        expect(res.status).toBe(200);
        expect(res.contentType).toBe(type);
        expect(res.size).toBeGreaterThan(100);
        expect(existsSync(res.filePath)).toBe(true);
      }
    }
    expect(existsSync(join(MEDIA_DIR, "kr_video_v3.mp4"))).toBe(true);
    expect(statSync(join(MEDIA_DIR, "kr_video_v3.mp4")).size).toBeGreaterThan(1000);

    const bad = [
      "/seed-media/..%2F..%2Fsecret.txt",
      "/seed-media/../secret.txt",
      "/seed-media/%2e%2e%2fsecret.txt",
      "/seed-media/a%5Cb.png",
      "/seed-media/..",
      "/seed-media/",
    ];
    for (const path of bad) {
      const res = s.call("GET", path, undefined, false);
      if (res.kind === "file") throw new Error(`traversal not rejected: ${path}`);
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
  });

  it("router factory + registerArtifactRoutes returns a working disposer and mounts /superfish/api/v3 prefix", () => {
    const s = makeSandbox();
    let captured: any = null;
    let disposed = false;
    const fakeCtx = {
      webServer: {
        register(spec: any) {
          captured = spec;
          return () => {
            disposed = true;
          };
        },
      },
    };
    const dispose = registerArtifactRoutes(fakeCtx as any, { db: s.db, mediaDir: MEDIA_DIR });
    expect(typeof dispose).toBe("function");
    expect(captured.kind).toBe("prefix");
    expect(captured.path).toBe("/superfish/api/v3");
    expect(typeof captured.handler).toBe("function");
    dispose();
    expect(disposed).toBe(true);
    const noop = registerArtifactRoutes({} as any, { db: s.db });
    expect(typeof noop).toBe("function");
    noop();
  });

  it("http handler factory: envelope JSON, pre-parsed body path, authorizeWrite seam", async () => {
    const s = makeSandbox();
    const handler = createArtifactHttpHandler({ db: s.db, mediaDir: MEDIA_DIR, authorizeWrite: () => true });
    const out: { status: number; body: string } = { status: 0, body: "" };
    const res = {
      writeHead(status: number) {
        out.status = status;
      },
      end(payload: string) {
        out.body = String(payload);
      },
    } as unknown as ServerResponse;
    const req = { method: "GET", url: "/superfish/api/v3/project-overview?projectKey=proj_yanwen_ep3", headers: {} } as unknown as IncomingMessage;
    await handler(req, res, undefined);
    expect(out.status).toBe(200);
    const parsed = JSON.parse(out.body);
    expect(parsed.ok).toBe(true);
    expect(parsed.data.pendingCount).toBe(3);

    const postOut: { status: number; body: string } = { status: 0, body: "" };
    const postRes = {
      writeHead(status: number) {
        postOut.status = status;
      },
      end(payload: string) {
        postOut.body = String(payload);
      },
    } as unknown as ServerResponse;
    const postReq = {
      method: "POST",
      url: "/superfish/api/v3/kr-annotations",
      headers: {},
      body: { krId: "kr_video_v3", versionId: "ver_video_v3", kind: "text", body: "handler 工厂入口新增的一条批注" },
    } as unknown as IncomingMessage;
    await handler(postReq, postRes, undefined);
    expect(postOut.status).toBe(200);
    expect(JSON.parse(postOut.body).data.annotationCount).toBe(4);
  });
});
