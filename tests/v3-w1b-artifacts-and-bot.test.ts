import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { N1BotOverviewService } from "../src/app/bots/n1-bot-overview-service.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "sf-w1b-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

it.each(["bio", "description", null])("versions profile changes and refreshes injection (legacy column %s)", async (col) => {
  const storage = SqliteStorage.open({ dataDir: tempDir(), memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const created = engine.createBot({ name: "仲夏", promptContent: "保留人设。", expectedText: "保留原任务" }, "human:owner");
  if (!created.ok) throw Error(created.message);
  const id = created.data.botId;
  if (col) storage.controlDb.exec(`ALTER TABLE sf_bots ADD COLUMN ${col} TEXT DEFAULT '旧资料'`);
  const api = new N1BotOverviewService(engine, storage.controlDb);
  const prompt = () => {
    const res = engine.assembleInjectContext({ botId: id, mode: "bot-only", recordAccess: false });
    if (!res.ok) throw Error(res.message);
    return res.data.staticPrefix;
  };
  expect(prompt()).not.toContain("新介绍");
  const gen = engine.getStorageGenerations().controlGen;
  expect((await api.updateBotProfile(id, { bio: "新介绍" })).bio).toBe("新介绍");
  expect(engine.getStorageGenerations().controlGen).toBeGreaterThan(gen);
  expect(prompt()).toContain("新介绍");
  expect((await api.updateBotProfile(id, { bio: "修改后" })).bio).toBe("修改后");
  expect(prompt()).toContain("修改后");
  expect(prompt()).not.toContain("新介绍");
  expect(prompt()).toContain("保留人设");
  expect(prompt()).toContain("保留原任务");
  expect((await api.updateBotProfile(id, { bio: "" })).bio).toBe("");
  expect(prompt()).not.toContain("修改后");
});
