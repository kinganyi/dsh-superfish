/**
 * W4 复审欠账清账 · Y02：头像 URL 校验过宽（data:image/svg+xml / 超大 base64）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { W3PartnerCreateService } from "../src/app/bots/w3-partner-create-service.ts";
import { W3PartnerError } from "../src/app/bots/w3-project-personal-memory-service.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function okData<T>(result: DomainResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: ${result.code} ${result.message}`);
  return result.data;
}

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "sf-w4-y02-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try { storage.close(); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  });
  const svc = new W3PartnerCreateService(engine);
  return { dir, storage, engine, svc };
}

describe("W4 复审欠账 · Y02 头像 URL 收紧", () => {
  it("Y02: 拒绝 data:image/svg+xml、超大 base64、含空白/控制字符与超长 URL，且拒绝发生在 createBot 之前", () => {
    const { engine, svc } = rig();
    const before = okData(engine.listBots(), "list").length;
    const huge = "data:image/png;base64," + Buffer.alloc(512 * 1024 + 1).toString("base64");
    const bads = [
      "data:image/svg+xml;base64," + Buffer.from("<svg onload=alert(1)>").toString("base64"),
      "javascript:alert(1)",
      "ftp://example.com/a.png",
      "https://example.com/a b.png",
      "https://example.com/a\nb.png",
      "https://example.com/" + "a".repeat(2050),
      huge,
      "data:image/png;base64,***",
      "data:image/png,abc",
      "data:image/png;base64,",
    ];
    for (const [i, avatarUrl] of bads.entries()) {
      let caught: unknown = null;
      try {
        svc.createPartner({ name: `Y02 非法头像${i}`, responsibility: "职责", avatarUrl }, "owner");
      } catch (error) { caught = error; }
      expect(caught, `bad[${i}]`).toBeInstanceOf(W3PartnerError);
      expect((caught as W3PartnerError).code, `bad[${i}]`).toBe("INVALID_AVATAR_URL");
      expect((caught as W3PartnerError).status, `bad[${i}]`).toBe(400);
    }
    expect(okData(engine.listBots(), "list").length).toBe(before);
  });

  it("Y02: 合法 http(s) 与 png/jpeg/webp/gif 的 base64 data URL 仍可创建", () => {
    const { svc } = rig();
    const okA = svc.createPartner({ name: "Y02 合法链接", responsibility: "职责", avatarUrl: "https://example.com/avatar.png" }, "owner");
    expect(okA.avatarUrl).toBe("https://example.com/avatar.png");
    const png = "data:image/png;base64," + Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const okB = svc.createPartner({ name: "Y02 合法数据", responsibility: "职责", avatarUrl: png }, "owner");
    expect(okB.avatarUrl).toBe(png);
  });
});
