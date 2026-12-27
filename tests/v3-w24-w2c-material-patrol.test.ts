import { describe, expect, it } from "vitest";
import type { LibraryInput } from "../src/domain/library.ts";
import {
  MATERIAL_PATROL_ALLOWED_KINDS,
  MATERIAL_PATROL_COOLDOWN_MS,
  MaterialPatrolService,
} from "../src/app/library/material-patrol-service.ts";

function fakeLibrary(initialItems: Array<{ kind: string; title: string; state: string }> = []) {
  const items = [...initialItems];
  const calls: Array<{ sessionUid: string; input: LibraryInput; fromUser: boolean }> = [];
  let failOn: string | null = null;
  const service = {
    snapshot: () => ({ items: [...items] }),
    propose: async (sessionUid: string, input: LibraryInput, fromUser: boolean) => {
      calls.push({ sessionUid, input, fromUser });
      if (failOn && input.title.includes(failOn)) throw new Error("boom");
      return { status: "pending", id: "p1" };
    },
  };
  return { service, items, calls, setFailOn: (v: string | null) => { failOn = v; } };
}

const valid = (i: number) => ({ kind: "machine", title: `生产服务器${i}`, location: `ssh://host${i}/srv/app` });

describe("W24-W2C IN-005 material patrol prompt packet", () => {
  it("builds the structured prompt packet with a credential-free kind:title digest", () => {
    const fake = fakeLibrary([
      { kind: "machine", title: "生产服务器", state: "active" },
      { kind: "credential", title: "数据库口令", state: "active" },
      { kind: "document", title: "架构说明", state: "pending" },
    ]);
    const svc = new MaterialPatrolService({ libraryService: fake.service, clock: () => 1_000_000 });
    const packet = svc.buildPatrolPromptPacket("p-1");
    expect(packet.projectId).toBe("p-1");
    expect(packet.existingCount).toBe(3);
    expect(packet.pendingCount).toBe(1);
    expect(packet.canPropose).toBe(true);
    expect(packet.existingDigest).toContain("machine:生产服务器");
    expect(packet.existingDigest).not.toContain("数据库口令");
    expect(packet.allowedKinds).toEqual([...MATERIAL_PATROL_ALLOWED_KINDS]);
    expect(packet.instructions).toContain("长期可复用");
    expect(packet.instructions).toContain("临时方案");
    expect(packet.instructions).toContain("密码与密钥");
    expect(packet.instructions).toContain("最多提议 3 条");
    expect(packet.instructions).toContain("空数组");
  });
});

describe("W24-W2C IN-005 material patrol candidate filtering", () => {
  it("drops credential/note kinds, short or placeholder titles, sensitive values and temporary paths", async () => {
    const fake = fakeLibrary();
    const svc = new MaterialPatrolService({ libraryService: fake.service, clock: () => 1_000_000 });
    const fakeSk = "s" + "k" + "-" + "FAKE_SENTINEL_123456";
    const candidates: unknown[] = [
      { kind: "machine", title: "生产服务器一", location: "ssh://host1/srv/app" },
      { kind: "credential", title: "服务器密码", location: "ssh://host1/srv/app" },
      { kind: "note", title: "随手记的说明", location: "/srv/app" },
      { kind: "machine", title: "ab", location: "/srv/app" },
      { kind: "machine", title: "TODO", location: "/srv/app" },
      { kind: "machine", title: "带密钥的服务器", location: "ssh://host2/srv", note: "password=FAKE_SENTINEL_123456" },
      { kind: "service", title: "接口入口", location: "https://service.example.com", note: fakeSk },
      { kind: "document", title: "缓存文件说明", location: "/tmp/cache-file.txt" },
      { kind: "document", title: "临时目录文档", location: "C:\\Users\\x\\AppData\\Local\\Temp\\docs" },
      { kind: "document", title: "依赖缓存说明", location: "C:\\proj\\node_modules\\pkg\\cache\\x" },
      { kind: "document", title: "缺位置文档", location: "" },
      null,
      42,
    ];
    const res = await svc.ingestPatrolCandidates("p-1", "su-1", candidates);
    expect(res.proposedCount).toBe(1);
    expect(res.items.length).toBe(1);
    expect(res.items[0]?.state).toBe("pending");
    expect(fake.calls.length).toBe(1);
    expect(fake.calls[0]!.fromUser).toBe(false);
    expect(fake.calls[0]!.input.title).toBe("生产服务器一");
    expect(res.skippedReasons).toEqual(expect.arrayContaining([
      "kind_not_allowed", "title_too_short", "placeholder_title", "sensitive_pattern", "temporary_path", "missing_location", "invalid_candidate",
    ]));
    expect(res.skippedCount).toBe(candidates.length - 1);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("FAKE_SENTINEL_123456");
    expect(serialized).not.toContain(fakeSk);
  });

  it("caps proposals at 3 per run and marks the rest max_candidates", async () => {
    const fake = fakeLibrary();
    const svc = new MaterialPatrolService({ libraryService: fake.service, clock: () => 1_000_000 });
    const res = await svc.ingestPatrolCandidates("p-1", "su-1", [valid(1), valid(2), valid(3), valid(4), valid(5)]);
    expect(res.proposedCount).toBe(3);
    expect(fake.calls.length).toBe(3);
    expect(res.skippedCount).toBe(2);
    expect(res.skippedReasons).toEqual(["max_candidates", "max_candidates"]);
    expect(res.items.every((i) => i.state === "pending")).toBe(true);
  });

  it("skips same-batch duplicate fingerprints and catches one propose exception without blocking others", async () => {
    const fake = fakeLibrary();
    fake.setFailOn("坏候选");
    const svc = new MaterialPatrolService({ libraryService: fake.service, clock: () => 1_000_000 });
    const res = await svc.ingestPatrolCandidates("p-1", "su-1", [
      { kind: "machine", title: "生产服务器一", location: "ssh://host1/srv/app" },
      { kind: "machine", title: "生产服务器一", location: "ssh://host1/srv/app" },
      { kind: "machine", title: "坏候选服务器", location: "ssh://host2/srv/app" },
      { kind: "machine", title: "生产服务器三", location: "ssh://host3/srv/app" },
    ]);
    expect(res.proposedCount).toBe(2);
    expect(res.items.map((i) => i.title)).toEqual(["生产服务器一", "生产服务器三"]);
    expect(res.skippedReasons).toContain("duplicate_fingerprint");
    expect(res.skippedReasons).toContain("propose_error");
  });
});

describe("W24-W2C IN-005 material patrol budget and cooldown", () => {
  it("sets canPropose=false when pending count is at the 15 cap and refuses ingest", async () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ kind: "document", title: `待确认${i}`, state: "pending" }));
    const fake = fakeLibrary(many);
    const svc = new MaterialPatrolService({ libraryService: fake.service, clock: () => 1_000_000 });
    const packet = svc.buildPatrolPromptPacket("p-1");
    expect(packet.pendingCount).toBe(15);
    expect(packet.canPropose).toBe(false);
    const res = await svc.ingestPatrolCandidates("p-1", "su-1", [valid(1)]);
    expect(res.proposedCount).toBe(0);
    expect(res.skippedReasons).toContain("pending_cap");
    expect(fake.calls.length).toBe(0);
  });

  it("starts a 6-hour cooldown after ingest and re-enables after it elapses", async () => {
    let now = 1_000_000;
    const fake = fakeLibrary();
    const svc = new MaterialPatrolService({ libraryService: fake.service, clock: () => now });
    expect(svc.buildPatrolPromptPacket("p-1").canPropose).toBe(true);
    const first = await svc.ingestPatrolCandidates("p-1", "su-1", [valid(1)]);
    expect(first.proposedCount).toBe(1);
    expect(first.nextEligibleAt).toBe(new Date(now + MATERIAL_PATROL_COOLDOWN_MS).toISOString());
    expect(svc.buildPatrolPromptPacket("p-1").canPropose).toBe(false);
    const blocked = await svc.ingestPatrolCandidates("p-1", "su-1", [valid(2)]);
    expect(blocked.proposedCount).toBe(0);
    expect(blocked.skippedReasons).toContain("cooldown");
    now += MATERIAL_PATROL_COOLDOWN_MS - 1;
    expect(svc.buildPatrolPromptPacket("p-1").canPropose).toBe(false);
    now += 1;
    expect(svc.buildPatrolPromptPacket("p-1").canPropose).toBe(true);
    const again = await svc.ingestPatrolCandidates("p-1", "su-1", [valid(2)]);
    expect(again.proposedCount).toBe(1);
  });

  it("forces fromUser=false so every accepted candidate stays pending (never auto active)", async () => {
    const fake = fakeLibrary();
    const svc = new MaterialPatrolService({ libraryService: fake.service, clock: () => 1_000_000 });
    const res = await svc.ingestPatrolCandidates("p-1", "su-1", [valid(1)]);
    expect(res.proposedCount).toBe(1);
    expect(fake.calls.every((c) => c.fromUser === false)).toBe(true);
    expect(res.items[0]?.state).toBe("pending");
    expect(fake.calls[0]!.sessionUid).toBe("su-1");
  });
});
