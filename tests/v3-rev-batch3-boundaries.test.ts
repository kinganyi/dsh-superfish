import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sample3Runtime } from "../src/app/one-self/runtime.ts";
import { sha256Hex } from "../src/domain/hashing.ts";
import { containsUnredactedCredential, redactCorpusText } from "../src/domain/redact.ts";
import { makeSnippet, type FederatedSearchHit } from "../src/domain/search-provenance.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";
import { tryHandleKbIngestRoute } from "../src/host/routes/kb-ingest-routes.ts";
import { Sample2BotProvisioningService } from "../src/storage/bot-provisioning-store.ts";
import { CorpusV3Store } from "../src/storage/corpus-v3-store.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { ensureSample2Schema, seedSample2Preview } from "../src/storage/placement-store.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const sampleKey = "sk-" + "A".repeat(24);
const marker = "〔已脱敏:openai_key〕";
const query = "r11search";
// Leave only 18 characters for a 27-character credential, including its prefix.
const beforeCut = `${query} `.padEnd(162, "甲");
const tail = "后".repeat(40);

function seedCorpus(title: string, text: string) {
  const dir = mkdtempSync(join(tmpdir(), "sf-r11-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanups.push(() => store.close());
  const corpusDb = openSqlite(join(dir, "corpus.sqlite"));
  cleanups.push(() => corpusDb.close());
  corpusDb.prepare(`INSERT INTO corpus_session (host, session_id, sid8, title, origin, delegation_depth, privacy_tier)
    VALUES ('dsh', 'r11-session', 'r11-sess', ?, 'main', 0, 'project_shared')`).run(title);
  const now = new Date().toISOString();
  corpusDb.prepare(`INSERT INTO corpus_segment
    (host, session_id, loc, part, role, occurred_at, text, chars, raw_sha256, stored_sha256,
     byte_from, byte_to, offset_space, shadowed, ingested_at, fts_tokens, record_kind)
    VALUES ('dsh', 'r11-session', 'loc-1', 0, 'user', ?, ?, ?, ?, ?, 0, ?, 'utf8', 0, ?, ?, 'dialogue')`)
    .run(now, text, text.length, sha256Hex(text), sha256Hex(text), Buffer.byteLength(text), now, query);
  return { dir, store, corpusDb };
}

function searchCorpus(title: string, text: string, extraCorpusHits: FederatedSearchHit[] = []) {
  const { store, corpusDb } = seedCorpus(title, text);
  // Exercise the store directly: the engine's additional title filter must not conceal a store failure.
  const res = store.searchFederated({ query, caller: "human", includeCorpus: true, extraCorpusHits });
  if (!res.ok) throw new Error(res.code);
  expect(res.data.warnings ?? []).toEqual([]);
  expect(res.data.hits).toHaveLength(1 + extraCorpusHits.length);
  expect(corpusDb.prepare("SELECT text FROM corpus_segment").get()?.text).toBe(text);
  return res.data.hits;
}

describe("R11 · federated historical text", () => {
  it("masks the entire key before cutting the hot snippet, not just an intact key before the cut", () => {
    const [hit] = searchCorpus("热库", beforeCut + sampleKey + tail);
    expect(hit!.snippet).toBe(makeSnippet(beforeCut + marker + tail, 180));
    expect(hit!.snippet).not.toContain(sampleKey.slice(0, 8));
  });

  it("masks a historical session title at the store boundary", () => {
    const [hit] = searchCorpus(`记录 ${sampleKey} 结束`, query);
    expect(hit!.title).toBe(`记录 ${marker} 结束`);
  });

  it("keeps the session fallback and normalizes a short safe snippet", () => {
    const [hit] = searchCorpus("", `  ${query}\n 正文  `);
    expect(hit).toMatchObject({ title: "历史会话 r11-sess", snippet: `${query} 正文`, authoritative: false });
  });

  it("cleans the L2 title and limits the cleaned snippet without modifying the supplied hit", () => {
    const cold: FederatedSearchHit = {
      source: "corpus", id: "cold", title: `冷卷 ${sampleKey}`, snippet: beforeCut + sampleKey + tail,
      authoritative: false, scopeLabel: "参考", aiVisible: true, score: 1, provenanceKind: "corpus_segment",
      meta: { sessionId: "cold-session", privacyTier: "project_shared" },
    };
    const hit = searchCorpus("热库", query, [cold]).find((h) => h.id === "cold");
    expect(hit).toMatchObject({ title: `冷卷 ${marker}`, snippet: makeSnippet(beforeCut + marker + tail, 180) });
    expect(cold.title).toBe(`冷卷 ${sampleKey}`);
    expect(cold.snippet).toBe(beforeCut + sampleKey + tail);
  });

  it.each([162, 178])("redacts a sealed volume before either cut (key starts at offset %i)", (offset) => {
    const prefix = beforeCut.padEnd(offset, "乙");
    const raw = prefix + sampleKey + tail;
    const safe = prefix + marker + tail;
    const { dir, store, corpusDb } = seedCorpus(`归档 ${sampleKey}`, raw);
    const writer = new CorpusV3Store({ db: corpusDb, corpusRoot: dir });
    const rolled = writer.rollColdVolume(undefined, { force: true });
    expect(rolled).toMatchObject({ rolled: true, segmentsMoved: 1 });
    const cascade = writer.searchCascade({ query, includeHot: false });
    expect(cascade.warnings).toEqual([]);
    expect(cascade.hits).toHaveLength(1);
    expect(cascade.hits[0]).toMatchObject({
      volumeId: rolled.volume!.volumeId, sessionTitle: `归档 ${marker}`, text: safe, snippet: makeSnippet(safe, 200),
    });
    const cold = store.searchColdCorpusVolumes({ query });
    expect(cold.warnings).toEqual([]);
    expect(cold.hits[0]).toMatchObject({ title: `归档 ${marker}`, snippet: makeSnippet(safe, 200) });
    const res = store.searchFederated({ query, caller: "human", extraCorpusHits: cold.hits });
    if (!res.ok) throw new Error(res.code);
    expect(res.data.hits).toHaveLength(1);
    expect(res.data.hits[0]).toMatchObject({ title: `归档 ${marker}`, snippet: makeSnippet(safe, 180) });
    const archive = openSqlite(rolled.volume!.absPath, { readOnly: true });
    cleanups.push(() => archive.close());
    expect(archive.prepare("SELECT text FROM corpus_segment").get()?.text).toBe(raw);
  });
});

describe("R11 · explicit assignments", () => {
  it.each([
    "password: Password", "token: Token", "secret: Secret", "apiKey: ApiKey", "token: AccessToken",
    "secret: ClientSecret", "token: accessToken", "secret = clientSecret", "token = apiKey",
    "const token = cachedUserToken;", "interface Auth { password: Password; token: Token; }",
    "apiKey = applicationToken;",
  ])("keeps bare code names: %s", (text) => {
    expect(redactCorpusText(text, 0)).toMatchObject({ storedText: text, redactedCount: 0 });
    expect(containsUnredactedCredential(text)).toBe(false);
  });

  it.each([
    ["password = ", "mysecret"], ["token=", "supersecret"], ["password = ", "abc123"],
    ["token = ", "accessToken2"], ["password = ", "'accessToken'"], ["secret: ", '"Secret"'],
    ["token: ", "(accessToken)"], ["password is ", "accessToken"], ["password: ", "Randomword"],
    ["token=", sampleKey], ["apiKey: ", '"applicationToken"'],
  ])("still masks actual values and non-code contexts (#%#)", (prefix, value) => {
    const text = prefix + value;
    const { storedText } = redactCorpusText(text, 0);
    expect(storedText).toContain("已脱敏");
    expect(storedText).not.toContain(value.replace(/["'()]/g, ""));
    expect(containsUnredactedCredential(text)).toBe(true);
    expect(redactCorpusText(storedText, 0).storedText).toBe(storedText);
  });
});

async function callConfirm(selection: Record<string, unknown>) {
  const confirm = vi.fn(() => ({ status: "confirmed" }));
  const sendJson = vi.fn<RouteContext["sendJson"]>();
  const body = { runId: "run-r11", ...selection };
  const ctx = {
    method: "POST", subpath: "/ingest/runs/confirm", requireOwner: () => true, sendJson,
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
  };
  const handled = await tryHandleKbIngestRoute(
    { ingest: { confirm } } as unknown as Sample3Runtime, ctx as unknown as RouteContext,
  );
  expect(handled).toBe(true);
  expect(sendJson).toHaveBeenCalledTimes(1);
  return { confirm, sendJson };
}

describe("R11 · ingest confirmation input", () => {
  for (const field of ["selectedNoteIds", "selectedMemoryIds"]) {
    const invalid = ["id", 7, false, { id: "x" }, ["valid", 1], [null], [["x"]]].map((bad) => ({ bad }));
    it.each(invalid)(`rejects ${field} of the wrong shape before confirm (#%#)`, async ({ bad }) => {
      const { confirm, sendJson } = await callConfirm({ selectedNoteIds: ["n"], selectedMemoryIds: ["m"], [field]: bad });
      expect(confirm).not.toHaveBeenCalled();
      expect(sendJson).toHaveBeenCalledWith(400, false, null, {
        code: "INVALID_SELECTION", message: "勾选列表格式不正确，请检查后重试",
      });
    });
  }

  it.each([
    { input: {}, notes: [], memories: [] },
    { input: { selectedNoteIds: null, selectedMemoryIds: null }, notes: [], memories: [] },
    { input: { selectedNoteIds: [], selectedMemoryIds: [] }, notes: [], memories: [] },
    { input: { selectedNoteIds: null, selectedMemoryIds: ["m"] }, notes: [], memories: ["m"] },
    { input: { selectedNoteIds: ["n2", "n1"], selectedMemoryIds: ["m"] }, notes: ["n2", "n1"], memories: ["m"] },
  ])("preserves the original selection semantics (#%#)", async ({ input, notes, memories }) => {
    const { confirm, sendJson } = await callConfirm(input);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith("run-r11", notes, memories, expect.objectContaining({ delegationRef: "owner_panel:ingest_confirm" }));
    expect(sendJson).toHaveBeenCalledWith(200, true, { status: "confirmed" }, null);
  });
});

const request = {
  clientRequestId: "creq-r11-0001", projectKey: "proj_yanwen_ep3", name: "校对伙伴",
  responsibility: "校对标题", deviceId: "dev_win_studio_02", agentId: "agent_codex_cli", model: "gpt-5.2-codex",
};

function provisioning() {
  const db = openSqlite(":memory:");
  cleanups.push(() => db.close());
  ensureMigrations(db, "control");
  ensureSample2Schema(db);
  seedSample2Preview(db);
  return { db, service: new Sample2BotProvisioningService(db) };
}

const steps = {
  create_profile: ["sf_bots", "建伙伴档案"],
  bind_session: ["sf_sessions", "绑定/拉起会话"],
  join_roster: ["sf_project_memberships", "加入项目花名册"],
} as const;

function stepFailure(step: keyof typeof steps, raw: string, expected = `「${steps[step][1]}」这一步暂时没有完成，请再试一次`) {
  const { db, service } = provisioning();
  // Fail a real SQLite statement inside the corresponding saga step, not its test-only failAtStep branch.
  db.exec(`CREATE TEMP TABLE step_message (msg TEXT);
    CREATE TEMP TRIGGER fail_step BEFORE INSERT ON ${steps[step][0]}
    BEGIN SELECT RAISE(ABORT, (SELECT msg FROM step_message)); END;`);
  db.prepare("INSERT INTO step_message VALUES (?)").run(raw);
  const created = service.create(request);
  const polled = service.status(request.clientRequestId);
  for (const result of [created, polled]) {
    expect(result).toMatchObject({ ok: true, data: { status: "failed", error: expected } });
    if (!result.ok) throw new Error(result.code);
    expect(result.data.steps.find((s) => s.state === "failed")?.key).toBe(step);
    if (raw !== expected) expect(JSON.stringify(result)).not.toContain(JSON.stringify(raw).slice(1, -1));
  }
  expect(db.prepare("SELECT error FROM sf_bot_provision_sagas WHERE client_request_id = ?").get(request.clientRequestId)?.error).toBe(expected);
}

describe("R11 · quick-create safe error ledger and response", () => {
  it("maps database constraint details to the profile step", () => {
    stepFailure("create_profile", "SQLITE_CONSTRAINT: UNIQUE constraint failed: sf_bots.name");
  });
  it("maps a Windows path in an otherwise Chinese error to the session step", () => {
    stepFailure("bind_session", "无法读取 I:\\example\\private.sqlite");
  });
  it("maps an absolute POSIX path to the roster step", () => {
    stepFailure("join_roster", "打开文件失败：/tmp/example/private.sqlite");
  });
  it("rejects SQL fragments even with Chinese context", () => {
    stepFailure("create_profile", "读取失败：sElEcT name FROM sf_bots");
  });
  it("does not return sensitive strings embedded in Chinese exceptions", () => {
    stepFailure("bind_session", `请求失败 ${sampleKey}`);
  });
  it("preserves a plain Chinese business exception", () => {
    const reason = "该项目的伙伴席位已满，请先释放一个席位";
    stepFailure("join_roster", reason, reason);
  });
  it("keeps a normal Chinese runtime message containing Agent", () => {
    const reason = "该设备没有安装所选的 Agent，请重新选择";
    stepFailure("create_profile", reason, reason);
  });
  it("keeps the normal name conflict message", () => {
    const { service } = provisioning();
    expect(service.create(request)).toMatchObject({ ok: true, data: { status: "succeeded" } });
    expect(service.create({ ...request, clientRequestId: "creq-r11-0002" })).toMatchObject({
      ok: true, data: { status: "failed", error: "这个项目里已经有同名伙伴，请换个名字" },
    });
  });
  it("also protects status reads for historical ledger rows without updating them", () => {
    const { db, service } = provisioning();
    const failed = new Sample2BotProvisioningService(db, { failAtStep: "bind_session" }).create(request);
    const legacy = "no such table: sf_sessions";
    db.prepare("UPDATE sf_bot_provision_sagas SET error = ? WHERE client_request_id = ?").run(legacy, request.clientRequestId);
    expect(service.status(request.clientRequestId)).toEqual(failed);
    expect(db.prepare("SELECT error FROM sf_bot_provision_sagas WHERE client_request_id = ?").get(request.clientRequestId)?.error).toBe(legacy);
  });
});
