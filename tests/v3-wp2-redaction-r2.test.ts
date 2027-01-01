/**
 * P0-08 R2（盲审红 R2）回归：强密码括号/书名号包裹、3 位密码、<...>/${...}、不/的启发式、
 * 12 位 Bearer、URL 含 @ 密码等 28 个样本必须全部脱敏；并在真实 SqliteStorage +
 * SuperfishEngine.writeMemory / superfish_remember 落库 E2E 中确认 mem_entries 无明文。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { containsUnredactedCredential, redactCorpusText } from "../src/domain/redact.ts";
import { evaluateStructureGate } from "../src/domain/admission-gates.ts";
import { assertHumanGate } from "../src/domain/governance-kernel.ts";
import { buildMemoryToolDefinitions } from "../src/host/memory-tools.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

const R2_VECTORS: ReadonlyArray<{ readonly id: string; readonly text: string; readonly needle: string }> = [
  { id: "R2-01", text: "密码：(hunter2)", needle: "hunter2" },
  { id: "R2-02", text: "密码: (hunter2)", needle: "hunter2" },
  { id: "R2-03", text: "token=(Ab9#xK2p)", needle: "Ab9#xK2p" },
  { id: "R2-04", text: "token: (Ab9#xK2p)", needle: "Ab9#xK2p" },
  { id: "R2-05", text: "密码是「hunter2」", needle: "hunter2" },
  { id: "R2-06", text: "密码是【hunter2】", needle: "hunter2" },
  { id: "R2-07", text: "登录密码是【hunter2】", needle: "hunter2" },
  { id: "R2-08", text: "密码是『hunter2』", needle: "hunter2" },
  { id: "R2-09", text: "密码是（hunter2）", needle: "hunter2" },
  { id: "R2-10", text: "口令是abc", needle: "abc" },
  { id: "R2-11", text: "password is qwe", needle: "qwe" },
  { id: "R2-12", text: "password is abc", needle: "abc" },
  { id: "R2-13", text: "密码是<Ab9xK2p>", needle: "Ab9xK2p" },
  { id: "R2-14", text: "密码是${Ab9xK2p}", needle: "Ab9xK2p" },
  { id: "R2-15", text: "token: <Ab9#xK2p>", needle: "Ab9#xK2p" },
  { id: "R2-16", text: "password = ${Ab9xK2p}", needle: "Ab9xK2p" },
  { id: "R2-17", text: "密码是不要给别人abc1", needle: "不要给别人abc1" },
  { id: "R2-18", text: "密码是Asdf的", needle: "Asdf的" },
  { id: "R2-19", text: "password is Abcd的", needle: "Abcd的" },
  { id: "R2-20", text: "Bearer a1b2c3d4e5f6", needle: "a1b2c3d4e5f6" },
  { id: "R2-21", text: "Bearer Zx9Qw8Er7Ty6", needle: "Zx9Qw8Er7Ty6" },
  { id: "R2-22", text: "postgres://user:pa@ss123@db.example.org:5432/app", needle: "pa@ss123" },
  { id: "R2-23", text: "https://admin:Ab@cd12@host.example.com/path", needle: "Ab@cd12" },
  { id: "R2-24", text: "postgres://user:<Pass123>@db.example.org:5432/app", needle: "Pass123" },
  { id: "R2-25", text: "mysql://root:<Ab9#xK2p>@db.example.org:3306/prod", needle: "Ab9#xK2p" },
  { id: "R2-26", text: "密码是「不要给别人abc1」", needle: "不要给别人abc1" },
  { id: "R2-27", text: "password： (Ab9#xK2p)", needle: "Ab9#xK2p" },
  { id: "R2-28", text: "密码是（不要给别人abc1）", needle: "不要给别人abc1" },
];

describe("P0-08 R2 强密码包裹/短密码 28 向量全部脱敏", () => {
  it("28 个盲审 R2 样本类型：redactedCount>0、无明文残留、幂等、结构门拦截", () => {
    expect(R2_VECTORS.length).toBe(28);
    for (const v of R2_VECTORS) {
      const res = redactCorpusText(v.text, 0);
      expect(res.redactedCount, `redactedCount for ${v.id}: ${v.text}`).toBeGreaterThan(0);
      expect(res.storedText.includes(v.needle), `secret survived ${v.id}`).toBe(false);
      expect(res.storedText).toContain("已脱敏");
      const second = redactCorpusText(res.storedText, 0);
      expect(second.redactedCount).toBe(0);
      expect(second.storedText).toBe(res.storedText);
      expect(containsUnredactedCredential(v.text)).toBe(true);
      expect(evaluateStructureGate({ kind: "lesson", title: "R2", body: v.text }).status).toBe("fail");
    }
  });

  it("模板占位符仍不误杀：${TOKEN}、${API_KEY}、<your-token>、{token}", () => {
    for (const text of [
      'token: "${TOKEN}"',
      "api_key = ${API_KEY}",
      "token: <your-token>",
      "token: {token}",
      "Authorization: Bearer ${ACCESS_TOKEN_PLACEHOLDER}",
    ]) {
      expect(redactCorpusText(text, 0).redactedCount, text).toBe(0);
    }
  });

  it("括号包住整段赋值：`(token=abc123)` 也脱敏，尾部括号原样保留（P0-08 R2 漏网回归）", () => {
    for (const [text, needle] of [
      ["上游鉴权失败 (token=abc123)", "abc123"],
      ["日志： (password=Q9w8E7r6)", "Q9w8E7r6"],
    ] as const) {
      const res = redactCorpusText(text, 0);
      expect(res.redactedCount, text).toBeGreaterThan(0);
      expect(res.storedText.includes(needle)).toBe(false);
      expect(res.storedText).toContain("已脱敏");
      expect(res.storedText.endsWith(")")).toBe(true);
      expect(containsUnredactedCredential(text)).toBe(true);
    }
  });

  it("《》包裹与纯小写字母包裹密码均脱敏；占位词仍不误杀（R2 复审追加回归）", () => {
    for (const [text, needle] of [
      ["密码是《Ab9xK2》", "Ab9xK2"],
      ["口令：《Ab9xK2p》", "Ab9xK2p"],
      ["token=《Ab9xK2》", "Ab9xK2"],
      ["密码=\"《Ab9xK2》\"", "Ab9xK2"],
      ["password=<hunterpass>", "hunterpass"],
      ["password={hunterpass}", "hunterpass"],
      ["password=[hunterpass]", "hunterpass"],
      ["password=（hunterpass）", "hunterpass"],
      ["password=<supersecret>", "supersecret"],
    ] as const) {
      const res = redactCorpusText(text, 0);
      expect(res.redactedCount, text).toBeGreaterThan(0);
      expect(res.storedText.includes(needle), text).toBe(false);
      expect(res.storedText).toContain("已脱敏");
      expect(containsUnredactedCredential(text), text).toBe(true);
    }
    for (const text of ["<your-token>", "<token>", "${API_KEY}", "{password}"]) {
      expect(redactCorpusText(text, 0).redactedCount, text).toBe(0);
    }
  });
});

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), "sf-v3-wp2-r2-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanup.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const bot = engine.createBot({ name: "R2 脱敏测试 BOT" }, "owner");
  if (!bot.ok) throw new Error(bot.message);
  const sess = engine.upsertSession({ host: "dsh", sessionId: "host-r2-redact", botId: bot.data.botId, status: "active" });
  if (!sess.ok) throw new Error(sess.message);
  const exec = { callId: "call_r2_redact", agent: { id: sess.data.sessionId } };
  const tool = buildMemoryToolDefinitions({ engine }).find((d) => d.name === "superfish_remember");
  if (!tool) throw new Error("superfish_remember missing");
  return { storage, engine, botId: bot.data.botId, exec, tool };
}

describe("P0-08 R2 E2E：真实 SqliteStorage 落库无明文", () => {
  it("SuperfishEngine.writeMemory 直调：括号/书名号 wrapped 密码写 mem_entries 前脱敏", () => {
    const h = makeHarness();
    for (const sample of [
      { text: "密码：(hunter2)", needle: "hunter2" },
      { text: "登录密码是「hunter2」", needle: "hunter2" },
      { text: "password: (Q9w8E7r6)", needle: "Q9w8E7r6" },
    ]) {
      const wm = h.engine.writeMemory({
        scopeKind: "bot", scopeId: h.botId, kind: "lesson",
        title: "R2 直调脱敏", body: sample.text,
        createdByKind: "human", createdById: "owner", origin: "human", aiVisible: true,
      });
      expect(wm.ok).toBe(true);
      if (!wm.ok) continue;
      expect(wm.data.redactedCount).toBeGreaterThan(0);
      const row = h.storage.memoryDb
        .prepare("SELECT title, body, tags_json FROM mem_entries WHERE entry_id = ?")
        .get(String(wm.data.entry.entryId))!;
      expect(JSON.stringify(row).includes(sample.needle)).toBe(false);
      expect(String(row.body)).toContain("已脱敏");
    }
  });

  it("superfish_remember 工具：token=(Ab9#xK2p) 提交返回 redactedCount 且 mem_entries 无明文", async () => {
    const h = makeHarness();
    const res = await h.tool.execute(
      { title: "R2 工具脱敏", body: "备注：token=(Ab9#xK2p) 用于本地联调", kind: "lesson" },
      h.exec,
    );
    expect(res.ok).toBe(true);
    expect(Number(res.redactedCount)).toBeGreaterThan(0);
    const row = h.storage.memoryDb
      .prepare("SELECT title, body, tags_json FROM mem_entries WHERE entry_id = ?")
      .get(String(res.entryId))!;
    expect(JSON.stringify(row).includes("Ab9#xK2p")).toBe(false);
  });
});

const FULL_OWNER_ATTR = {
  actorKind: "human" as const,
  actorId: "owner",
  onBehalfOf: "human:owner",
  recordedBy: "panel:evolution",
  delegationRef: "human_gate:evolution.adopt",
};

describe("P0-08 R3：adoptProposal 采纳链脱敏（历史 ready 提案 / admissionNote / editedBody）", () => {
  it("历史 ready 明文提案经 adoptEvolutionProposal 写 mem_entries 前脱敏，无明文密码与令牌", () => {
    const h = makeHarness();
    const proposed = h.engine.proposeEvolutionItem({
      scopeId: "R3历史提案域", kind: "lesson", title: "历史明文提案标题", body: "占位正文内容。",
      tags: ["安全"], proposedBy: "r3-probe", proposerKind: "worker", autoPreflight: true,
    });
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    const pw = "LegacyPass99!";
    const gh = "gh" + "p_" + "D".repeat(36);
    const legacyBody = `历史遗留提案正文：password: ${pw}，令牌 ${gh}`;
    h.storage.memoryDb
      .prepare("UPDATE mem_admissions SET title = ?, body = ?, content_hash = ?, ready_state = 'ready' WHERE proposal_id = ?")
      .run("历史明文提案标题", legacyBody, "0".repeat(64), proposed.data.proposalId);
    const res = h.engine.adoptEvolutionProposal({
      proposalId: proposed.data.proposalId,
      actorId: "owner", actorKind: "human", humanApprovalVerified: true,
      attribution: FULL_OWNER_ATTR,
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    expect(res.data.redactedCount).toBeGreaterThan(0);
    const row = h.storage.memoryDb
      .prepare("SELECT title, body, tags_json FROM mem_entries WHERE entry_id = ?")
      .get(String(res.data.publishedEntryId))!;
    const serial = JSON.stringify(row);
    expect(serial.includes(pw)).toBe(false);
    expect(serial.includes(gh)).toBe(false);
    expect(String(row.body)).toContain("已脱敏");
  });

  it("新提案采纳时 admissionNote 与 editedBody 的密码均被脱敏且 redactedCount 可回执", () => {
    const h = makeHarness();
    const proposed = h.engine.proposeEvolutionItem({
      scopeId: "R3附言域", kind: "lesson", title: "新提案标题", body: "干净正文，没有敏感词。",
      tags: ["安全"], proposedBy: "r3-probe", proposerKind: "worker", autoPreflight: true,
    });
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    const res = h.engine.adoptEvolutionProposal({
      proposalId: proposed.data.proposalId,
      editedBody: "改写后的正文：password: (Q9w8E7r6) 与 密码：(hunter2)",
      admissionNote: "录入说明：token=(Ab9#xK2p)",
      actorId: "owner", actorKind: "human", humanApprovalVerified: true,
      attribution: FULL_OWNER_ATTR,
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    expect(res.data.redactedCount).toBeGreaterThan(0);
    expect(typeof res.data.notice).toBe("string");
    const row = h.storage.memoryDb
      .prepare("SELECT title, body, tags_json FROM mem_entries WHERE entry_id = ?")
      .get(String(res.data.publishedEntryId))!;
    const serial = JSON.stringify(row);
    for (const needle of ["Q9w8E7r6", "hunter2", "Ab9#xK2p"]) expect(serial.includes(needle)).toBe(false);
    const adm = h.storage.memoryDb
      .prepare("SELECT admission_note FROM mem_admissions WHERE proposal_id = ?")
      .get(proposed.data.proposalId)!;
    expect(String(adm.admission_note ?? "").includes("Ab9#xK2p")).toBe(false);
    const edits = h.storage.memoryDb
      .prepare("SELECT title, body FROM mem_admission_edits WHERE proposal_id = ?")
      .all(proposed.data.proposalId) as Array<Record<string, unknown>>;
    expect(edits.length).toBeGreaterThan(0);
    expect(JSON.stringify(edits).includes("Q9w8E7r6")).toBe(false);
  });
});

describe("P0-08 O7：adoptEvolutionProposal 人门 fail-closed 与 legacyKindOnly 不可绕过", () => {
  it("省略 humanApprovalVerified 的 bot_ 身份与 owner 调用均被拒（不再推断为真）", () => {
    const h = makeHarness();
    const p = h.engine.proposeEvolutionItem({
      scopeId: "O7人门域", kind: "lesson", title: "O7 人门提案", body: "O7 人门提案的干净正文。",
      tags: ["安全"], proposedBy: "o7-probe", proposerKind: "worker", autoPreflight: true,
    });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const omittedBot = h.engine.adoptEvolutionProposal({ proposalId: p.data.proposalId, actorId: "bot_attacker", actorKind: "human" });
    expect(omittedBot.ok).toBe(false);
    if (!omittedBot.ok) expect(omittedBot.code).toBe("HUMAN_GATE_REQUIRED");
    const omittedOwner = h.engine.adoptEvolutionProposal({ proposalId: p.data.proposalId, actorId: "owner", actorKind: "human" });
    expect(omittedOwner.ok).toBe(false);
    if (!omittedOwner.ok) expect(omittedOwner.code).toBe("HUMAN_GATE_REQUIRED");
    const forgedFlag = h.engine.adoptEvolutionProposal({
      proposalId: p.data.proposalId, actorId: "bot_attacker", actorKind: "human",
      humanApprovalVerified: true, attribution: { ...FULL_OWNER_ATTR, actorId: "bot_attacker" },
    });
    expect(forgedFlag.ok).toBe(false);
    if (!forgedFlag.ok) expect(forgedFlag.code).toBe("HUMAN_GATE_REQUIRED");
  });

  it("governance-kernel: forbidLegacyKindOnly 下 legacyKindOnly 不能再绕过 NON_HUMAN_ACTOR_ID_RE", () => {
    const audits: unknown[] = [];
    const sink = {
      appendAudit: () => { audits.push(null); return { auditId: "a" }; },
    };
    const base = {
      action: "mem_admission.admit", targetKind: "admission", targetId: "p1",
      denyMessage: "human required", legacyAttributionSlots: true,
    };
    const legacySink = { appendAudit: () => ({ auditId: "a" }) };
    const allowedLegacy = assertHumanGate(legacySink, {
      actorId: "bot_masq", actorKind: "human", humanApprovalVerified: true,
    }, { ...base, legacyKindOnly: true });
    expect(allowedLegacy.ok).toBe(true);
    const blocked = assertHumanGate(sink, {
      actorId: "bot_masq", actorKind: "human", humanApprovalVerified: true,
    }, { ...base, legacyKindOnly: true, forbidLegacyKindOnly: true });
    expect(blocked.ok).toBe(false);
    expect(audits.length).toBe(1);
  });
});
