// @vitest-environment node
/**
 * R-32：纯路径登记型资料（无内部 ref）的正文预览。
 * 覆盖本地文本读取、多项目链接、失败原因、扩展名/二进制/凭据/非 active 门禁与 forBotDelivery 拒绝。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { LibraryService, LibraryError } from "../src/app/library-service.ts";
import { LibraryStore } from "../src/storage/library-store.ts";

const TS = "2026-12-28T00:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

const codec = {
  supported: () => true,
  seal: async (_s: string, _i: string, p: string) => `sealed:${Buffer.from(p, "utf8").toString("base64")}`,
  open: async (_s: string, _i: string, x: string) => Buffer.from(x.slice(7), "base64").toString("utf8"),
};

function makeWorld() {
  const dir = mkdtempSync(join(tmpdir(), "sf-r32-lib-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const library = new LibraryService(new LibraryStore(storage.controlDb, storage.memoryDb), storage, codec);
  const db = storage.controlDb;
  db.prepare(`INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at)
    VALUES (?, ?, ?, 'content', 'active', ?, ?)`).run("proj-1", "p1", "项目一", TS, TS);
  db.prepare(`INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at)
    VALUES (?, ?, ?, 'content', 'active', ?, ?)`).run("proj-2", "p2", "项目二", TS, TS);
  const bot = db.prepare(`INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, created_at) VALUES (?, ?, 'org', 'org_fixture', ?)`);
  bot.run("bot-1", "伙伴甲", TS); bot.run("bot-4", "伙伴丁", TS);
  const session = db.prepare(`INSERT INTO sf_sessions (session_uid, host, session_id, bot_id, project_id, stream_id, title, status, opened_at, last_seen_at, host_archived, host_blank)
    VALUES (?, 'dsh', ?, ?, ?, NULL, ?, 'active', ?, ?, 0, 0)`);
  session.run("sess-1", "host-1", "bot-1", "proj-1", "会话一", TS, TS);
  session.run("sess-4", "host-4", "bot-4", "proj-2", "会话四", TS, TS);
  const mem = db.prepare(`INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
    VALUES (?, ?, NULL, ?, 'worker', ?, 'standard', '', 'active', 'owner', ?, ?)`);
  mem.run("mem-1", "proj-1", "bot-1", "sess-1", TS, TS);
  mem.run("mem-4", "proj-2", "bot-4", "sess-4", TS, TS);
  return { storage, engine, library, db };
}

type World = ReturnType<typeof makeWorld>;

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "sf-r32-files-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function savePathDoc(w: World, title: string, location: string) {
  const out = await w.library.mutate({ action: "save", projectId: "proj-1",
    input: { kind: "document", title, location } });
  expect(out.saved).toBe(true);
  const item = w.library.snapshot("proj-1").items.find((i) => i.id === out.id);
  expect(item).toBeTruthy();
  return item!;
}

function expectLibraryError(fn: () => unknown, message: string): void {
  let caught: unknown;
  try { fn(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(LibraryError);
  expect((caught as Error).message).toBe(message);
}

describe("R-32 纯路径登记型资料正文预览", () => {
  it("无 ref 的 active document 可读取本地中文文本，多项目链接同样可读", async () => {
    const w = makeWorld();
    const dir = tempDir();
    const file = join(dir, "00-3.0方案与引用文档总索引.md");
    const body = "# 方案与引用文档总索引\n\n"
      + "正文段落：纯路径登记型资料应可直接预览，不再误报文件已移动。\n".repeat(500);
    writeFileSync(file, body, "utf8");
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(20000);
    expect(Buffer.byteLength(body, "utf8")).toBeLessThan(256 * 1024);
    const item = await savePathDoc(w, "方案与引用文档总索引", file);
    expect(item.ref).toBeUndefined();
    expect(item.links).toHaveLength(1);
    const result = w.library.sourceText(item.id);
    expect(result.title).toBe("方案与引用文档总索引");
    expect(result.text).toContain("纯路径登记型资料应可直接预览");
    expect(result.text).toBe(body);
    expect(result.truncated).toBe(false);

    // 多项目共享的纯路径资料（links.length >= 2）也不要求唯一链接。
    const multi = { ...item, links: [...item.links, { projectId: "proj-2", name: "项目二", shared: true, readers: [] }] };
    w.db.prepare("UPDATE sf_library_items SET metadata=? WHERE id=?").run(JSON.stringify(multi), item.id);
    w.db.prepare("INSERT OR IGNORE INTO sf_library_projects (project_id, item_id) VALUES (?, ?)").run("proj-2", item.id);
    const multiItem = w.library.snapshot("proj-1").items.find((i) => i.id === item.id)!;
    expect(multiItem.links).toHaveLength(2);
    expect(w.library.sourceText(item.id).text).toBe(body);
  });

  it("超大文件只读文件头并标记截断", async () => {
    const w = makeWorld();
    const dir = tempDir();
    const file = join(dir, "large.log");
    writeFileSync(file, "A".repeat(300 * 1024), "utf8");
    const item = await savePathDoc(w, "大日志", file);
    const result = w.library.sourceText(item.id);
    expect(result.text).toHaveLength(64000);
    expect(result.truncated).toBe(true);
  });

  it("文件不存在或资料不存在时给出真实原因，不误称路径已移动", async () => {
    const w = makeWorld();
    const dir = tempDir();
    const item = await savePathDoc(w, "缺失文件", join(dir, "not-there.md"));
    expectLibraryError(() => w.library.sourceText(item.id), "文件不存在或当前无法读取，请确认路径仍可访问。");
    let caught: unknown;
    try { w.library.sourceText(item.id); } catch (error) { caught = error; }
    expect((caught as Error).message).not.toContain("已移动");
    expectLibraryError(() => w.library.sourceText("no-such-id"), "资料不存在或当前无权操作。");
  });

  it("拒绝非本地绝对路径、网络共享路径、目录跳转与非白名单扩展名", async () => {
    const w = makeWorld();
    const dir = tempDir();
    const urlItem = await savePathDoc(w, "网页链接", "https://example.com/doc.md");
    expectLibraryError(() => w.library.sourceText(urlItem.id),
      "该资料登记的位置不是本地文件路径，暂不支持正文预览，可复制上方路径查看。");
    const uncItem = await savePathDoc(w, "共享路径", "\\\\server\\share\\doc.md");
    expectLibraryError(() => w.library.sourceText(uncItem.id), "不支持预览网络共享路径，可复制上方路径查看。");
    const traversalItem = await savePathDoc(w, "跳转路径", `${dir}\\..\\escape.md`);
    expectLibraryError(() => w.library.sourceText(traversalItem.id), "文件路径无效（包含上级目录跳转），不能预览正文。");
    const exeFile = join(dir, "tool.exe");
    writeFileSync(exeFile, "MZ", "utf8");
    const exeItem = await savePathDoc(w, "可执行文件", exeFile);
    expectLibraryError(() => w.library.sourceText(exeItem.id), "该文件类型暂不支持正文预览，可复制上方路径查看。");
    const zipFile = join(dir, "archive.zip");
    writeFileSync(zipFile, "PK", "utf8");
    const zipItem = await savePathDoc(w, "压缩包", zipFile);
    expectLibraryError(() => w.library.sourceText(zipItem.id), "该文件类型暂不支持正文预览，可复制上方路径查看。");
  });

  it("含 NUL 字节的文本与目录路径被拒", async () => {
    const w = makeWorld();
    const dir = tempDir();
    const nullFile = join(dir, "binary.txt");
    writeFileSync(nullFile, Buffer.concat([Buffer.from("正常文本", "utf8"), Buffer.from([0]), Buffer.from("后续", "utf8")]));
    const nullItem = await savePathDoc(w, "含空字节文本", nullFile);
    expectLibraryError(() => w.library.sourceText(nullItem.id), "二进制文件不支持正文预览，可复制上方路径查看。");
    const dirAsFile = join(dir, "folder.md");
    mkdirSync(dirAsFile);
    const dirItem = await savePathDoc(w, "目录冒充文件", dirAsFile);
    expectLibraryError(() => w.library.sourceText(dirItem.id), "路径不是可读取的文件。");
  });

  it("凭据资料与非 active 状态都不可预览正文", async () => {
    const w = makeWorld();
    const dir = tempDir();
    const file = join(dir, "secret.md");
    writeFileSync(file, "凭据文件里的正文不应被读取。", "utf8");
    const saved = await w.library.mutate({ action: "save", projectId: "proj-1", input: {
      kind: "credential", title: "路径凭据", account: "ops", secret: "initial-secret-value", location: file,
    } });
    expect(saved.saved).toBe(true);
    const credential = w.library.snapshot("proj-1").items.find((i) => i.id === saved.id)!;
    expect(credential.kind).toBe("credential");
    expect(credential.ref).toBeUndefined();
    expect(credential.state).toBe("active");
    expectLibraryError(() => w.library.sourceText(credential.id), "凭据资料仅展示元信息，不支持正文预览。");

    const archived = await savePathDoc(w, "归档路径文档", join(dir, "archived.md"));
    writeFileSync(join(dir, "archived.md"), "归档前存在的正文。", "utf8");
    const archivedResult = await w.library.mutate({ action: "archive", projectId: "proj-1", id: archived.id, version: archived.version });
    expect(archivedResult.saved).toBe(true);
    expectLibraryError(() => w.library.sourceText(archived.id), "该资料当前不可预览正文。");
  });

  it("纯路径资料 forBotDelivery 直接拒绝，有效成员身份也不放行", async () => {
    const w = makeWorld();
    const dir = tempDir();
    const file = join(dir, "delivery.md");
    writeFileSync(file, "不应被自动投递给会话的正文。", "utf8");
    const item = await savePathDoc(w, "投递测试文档", file);
    const expected = "该资料仅登记了文件路径，不支持正文自动投递，请按路径查看。";
    expectLibraryError(() => w.library.sourceText(item.id, { forBotDelivery: true, targetSessionUid: "sess-1" }), expected);
    expectLibraryError(() => w.library.sourceText(item.id, { forBotDelivery: true }), expected);
    expect(w.library.sourceText(item.id).text).toContain("不应被自动投递给会话的正文");
  });

  it("带 ref 的内部来源正文投递行为保持不变", async () => {
    const w = makeWorld();
    const made = w.engine.writeMemory({ scopeKind: "project", scopeId: "proj-1", kind: "fact",
      title: "记忆源", body: "带引用的正文仍按原路径解析。", createdByKind: "human", createdById: "owner" });
    expect(made.ok).toBe(true);
    const entryId = made.ok ? made.data.entry.entryId : "";
    const saved = await w.library.mutate({ action: "save", projectId: "proj-1",
      input: { kind: "document", title: "说明", location: "memory://" + entryId, ref: { kind: "memory", id: entryId } } });
    expect(saved.saved).toBe(true);
    const item = w.library.snapshot("proj-1").items.find((i) => i.id === saved.id)!;
    expect(item.ref).toEqual({ kind: "memory", id: entryId });
    expect(w.library.sourceText(item.id).text).toContain("带引用的正文仍按原路径解析");
    expect(w.library.sourceText(item.id, { forBotDelivery: true, targetSessionUid: "sess-1" }).text)
      .toContain("带引用的正文仍按原路径解析");
    expectLibraryError(() => w.library.sourceText(item.id, { forBotDelivery: true, targetSessionUid: "sess-4" }),
      "目标会话没有该项目的有效成员身份。");
  });
});
