#!/usr/bin/env node
/**
 * SuperFish Corpus v3 & Managed Storage End-to-End + Mutation Self-Proof Suite
 * (`scripts/verify-corpus-v3.mjs`).
 *
 * Strictly isolated in `os.tmpdir()` with full `finally` cleanup (ZERO writes to the production
 * data directory or any frozen repo).
 *
 * Covers 20 comprehensive end-to-end assertion groups (T1–T20):
 *  T1. legacy 11-rule + hardened credential redaction, dual SHA-256 separation & 200k-char truncation
 *  T2. Conditional FTS5 triggers & dialogue / tool_summary / reasoning physical isolation via real worker_threads
 *  T3. L1 90-day tool_summary auto-folding + L2 180-day/1.5GB sealed cold volume rolling & federated cascade search
 *  T4. Managed storage relocation (corpus + vault) via HTTP with preflight rejection, progress tracking & post-move live R/W
 *  T5. 5-scenario disk self-healing & reconciliation (vault file, vault root, L2 cold volume, external host file, hot DB + tombstones)
 *  T6. Multi-host adapters (DSH, WorkBuddy, Antigravity Protobuf SQLite, ZCode SQLite, Codex, Claude Code) + zero-dup incremental resume
 *  T7. 3 external Bot ingestion paths (CLI executor capture, sfct_* Bearer token lifecycle, IM webhook HMAC-SHA256)
 *  T8. Analysis group 8-defect hardening & 3-layer anti-recursion gates (200 analyst segments, concurrency, abort, spoof binding)
 *  T9. 2-hop provenance (corpus_distill -> mem_admissions -> mem_entries <-> corpus_segment), privacy audit & security hardening
 *  T10. Tiered online backup (fast vs full) + Doctor enhanced FTS5 check with live corruption mutation self-proof
 *  T11. FTS5 same-loc text rewrite re-ingest (5 consecutive rewrites) — inverted index + `_docsize` stay clean
 *  T12. FTS5 shadowed flip-flop with simultaneous token changes (0->1, 1->0, 0->1->0)
 *  T13. FTS5 corruption self-healing (`delete-all` damage -> loud drift -> repairFts() -> searchable)
 *  T14. Worker startup handshake stress (20 rounds, zero CORPUS_WORKER_INIT_FAILED / database is locked)
 *  T15. Quiesce/dispose DURING an in-flight handshake (N1): queued batches drain and persist, never drop
 *  T16. Handshake-timeout fallback (N2): the doomed worker is gone before direct opens; degrade reason recorded
 *  T17. v2.5.1 regression locks (probeFtsSamples EXPLAIN QUERY PLAN + doctor fast/deep modes)
 *  T18. v2.7 automatic tiering scheduler: drives fold+roll through the single-writer port,
 *        throttles fold, honours relocation quiesce & disposal, surfaces failures without throwing
 *  T19. R-02: two-round DSH scanIncremental (truncated at the library tool-call, fresh adapter on
 *        round 2) keeps the revealed credential out of corpus_segment, fts_tokens, FTS5 and raw DB bytes
 *  T20. R-02: rc.4 nested toolName/tool_call/tool_use + tool/call memo + unknown-tool fail-closed matrix
 */
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createServer } from "node:http";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  applyForTest,
  CorpusV3Store,
  CorpusIngestClient,
  CorpusBackfillScheduler,
  CorpusTieringScheduler,
  createDefaultHostAdapters,
  ExternalExecutorRunner,
  extractDshLiveEvent,
  ftsTerms,
  openSqlite,
  redactCorpusText,
  redactMetaString,
  REDACT_RULES,
  saveStorageLocationsAtomic,
  SqliteStorage,
  SuperfishEngine,
  tokenize,
  validateRelocationPathPair,
} = hostBundle;

const results = [];

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    const ms = Date.now() - t0;
    results.push({ name, status: "PASS", ms });
    console.log(`  ✓ ${name} (${ms}ms)`);
  } catch (err) {
    const ms = Date.now() - t0;
    results.push({
      name,
      status: "FAIL",
      ms,
      error: err instanceof Error ? err.message : String(err),
    });
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(
    tmpdir(),
    `sf-corpus-v3-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  } catch {
    // Best-effort cleanup on transient Windows handle release
  }
}

function sha256File(absPath) {
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

function isoDaysAgo(daysAgo, extraSeconds = 0) {
  return new Date(Date.now() - daysAgo * 86_400_000 + extraSeconds * 1000).toISOString();
}

function createEventHub() {
  const map = new Map();
  return {
    on(event, listener) {
      let arr = map.get(event);
      if (!arr) {
        arr = [];
        map.set(event, arr);
      }
      arr.push(listener);
      return () => {
        const cur = map.get(event);
        if (!cur) return;
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    emit(event, ...args) {
      const arr = map.get(event);
      if (!arr) return;
      for (const fn of [...arr]) {
        fn(...args);
      }
    },
  };
}

/**
 * Starts a real loopback HTTP server forwarding to `panelHandler` with mutable peer control
 * so tests can exercise both owner and non-owner/external-token transport paths identically to DSH.
 */
// `listen(0)` on Windows can hand out a port on Chromium/undici's blocked-port list, which makes
// fetch fail with `bad port` (seen as a flaky `TypeError: fetch failed`). Re-bind until safe
// (same pattern as verify-m5).
const FORBIDDEN_HTTP_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101,
  102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389,
  427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636,
  989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);
async function listenOnSafePort(server) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    const boundPort = address && typeof address === "object" ? address.port : 0;
    if (boundPort > 0 && !FORBIDDEN_HTTP_PORTS.has(boundPort)) return boundPort;
    await new Promise((resolveClose) => server.close(resolveClose));
  }
  throw new Error("verify-corpus-v3: could not bind a fetch-safe ephemeral port after 10 attempts");
}

async function startPanelHttpServer(panelHandler, initialPeer = { principal: { kind: "owner" } }) {
  let activePeer = initialPeer;
  const server = createServer((req, res) => {
    void panelHandler(req, res, activePeer);
  });
  const port = await listenOnSafePort(server);
  const baseUrl = `http://127.0.0.1:${port}/superfish/api`;

  async function request(method, path, body, extraHeaders = {}) {
    const rawBody = body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body));
    const headers = {
      ...(rawBody !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
      ...extraHeaders,
    };
    const resp = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: rawBody,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: resp.status, json, text };
  }

  return {
    baseUrl,
    request,
    setPeer(nextPeer) {
      activePeer = nextPeer;
    },
    async close() {
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

// ── Minimal Pure-JS Protobuf Wire-Format Encoder (for T6 Antigravity fixture) ─

function pbEncodeVarint(value) {
  let v = BigInt(value);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v & 0x7fn));
  return Buffer.from(bytes);
}

function pbTag(fieldNumber, wireType) {
  return pbEncodeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType));
}

function pbVarintField(fieldNumber, value) {
  return Buffer.concat([pbTag(fieldNumber, 0), pbEncodeVarint(value)]);
}

function pbBytesField(fieldNumber, bytesOrStr) {
  const payload = Buffer.isBuffer(bytesOrStr) ? bytesOrStr : Buffer.from(String(bytesOrStr), "utf8");
  return Buffer.concat([pbTag(fieldNumber, 2), pbEncodeVarint(payload.length), payload]);
}

function makeAntigravityMetaBlob(epochSec, toolCall) {
  const tsInner = Buffer.concat([pbVarintField(1, epochSec), pbVarintField(2, 123_000_000)]);
  const parts = [pbBytesField(1, tsInner)];
  if (toolCall) {
    const tcInner = Buffer.concat([
      pbBytesField(1, toolCall.id ?? "tc_1"),
      pbBytesField(2, toolCall.name),
      pbBytesField(3, toolCall.args ?? "{}"),
    ]);
    parts.push(pbBytesField(4, tcInner));
  }
  return Buffer.concat(parts);
}

console.log(`[verify-corpus-v3] node=${process.version}`);

// ============================================================================
// T1 · 11-Rule Credential Redaction + Dual SHA-256 + 200k-Char Truncation
// ============================================================================
await test("T1. credential redaction (legacy 11 rules + hardened formats), dual SHA-256 & 200k-char truncation", async () => {
  const legacyRuleNames = [
    "fish_token", "openai_key", "github_token", "aws_access_key", "private_key",
    "private_key_orphan", "private_key_bare", "base64_blob", "bearer_token", "token_env", "password",
  ];
  const hardenedRuleNames = ["secret_key_assignment", "jwt", "basic_auth", "url_password", "feishu_webhook"];
  assert.deepEqual(
    REDACT_RULES.map((rule) => rule.name),
    [
      "fish_token", "openai_key", "github_token", "aws_access_key",
      ...hardenedRuleNames,
      "private_key", "private_key_orphan", "private_key_bare", "base64_blob", "bearer_token", "token_env", "password",
    ],
    "the 11 legacy rules must keep their relative order; hardened formats are additive",
  );
  assert.equal(new Set(REDACT_RULES.map((rule) => rule.name)).size, REDACT_RULES.length, "rule names must be unique");

  // Dynamically construct synthetic credentials at runtime so static scanners see zero literal secrets.
  const synthFish = ["fsh", "_", "AlphaBetaGammaDelta1234567890"].join("");
  const synthOpenAi = ["sk", "-", "OpenAiSynthTestKey1234567890XY"].join("");
  const synthGithub = ["ghp", "_", "GitHubSynthToken1234567890ABCD"].join("");
  const synthAws = ["AKIA", "0123456789ABCDEF"].join("");
  const synthPemFull = [
    ["-----BEGIN ", "RSA PRIVATE KEY-----"].join(""),
    "MIIEowIBAAKCAQEA7synthFullPemBodyLine1234567890",
    ["-----END ", "RSA PRIVATE KEY-----"].join(""),
  ].join("\n");
  const synthPemBare = ["BEGIN ", "EC PRIVATE KEY"].join("");
  const synthBase64 = "QWERTYUIOPASDFGHJKLZXCVBNM0123456789abcdef+/".repeat(11).slice(0, 450);
  const synthBearerVal = "eyJHeaderSynthPayloadSignature999";
  const synthApiKeyVal = "synthApiSecret987654";
  const synthZhPwdVal = "Sup3rSecr3tPwd88";
  // Place truncated PEM at the very end because rule #6 (`private_key_orphan`) matches through `$`.
  const synthPemOrphan = [
    ["-----BEGIN ", "OPENSSH PRIVATE KEY-----"].join(""),
    "b3BlbnNzaC1rZXktdjEAAAAAsynthTruncatedTail99999",
  ].join("\n");

  const combinedRaw = [
    `1) fish=${synthFish}`,
    `2) openai=${synthOpenAi}`,
    `3) github=${synthGithub}`,
    `4) aws=${synthAws}`,
    `5) full_pem:\n${synthPemFull}`,
    `6) bare_header: ${synthPemBare} marker`,
    `7) b64: ${synthBase64}`,
    `8) auth: Bearer ${synthBearerVal}`,
    `9) env: api_key=${synthApiKeyVal}`,
    `10) zh: 密码: ${synthZhPwdVal}`,
    `11) orphan_pem:\n${synthPemOrphan}`,
  ].join("\n");

  const r = redactCorpusText(combinedRaw);
  assert.equal(r.redactedCount, 11, `Expected 11 redacted hits, got ${r.redactedCount} (${r.matchedRules.join(",")})`);
  assert.equal(r.matchedRules.length, 11, "All 11 distinct redaction rules must fire");
  assert.notEqual(r.rawSha256, r.storedSha256, "raw_sha256 and stored_sha256 must differ");
  assert.equal(r.truncated, false);
  for (const name of legacyRuleNames) {
    assert.ok(r.storedText.includes(`〔已脱敏:${name}〕`), `Missing marker 〔已脱敏:${name}〕`);
  }

  // O-1 regression guard: ordinary explanation sentences and an ordinary session title must stay
  // byte-for-byte intact. Broad assignment redaction must not swallow prose through 是/为/is.
  const proseKept = [
    "the token is invalid",
    "secret is required by the API",
    "密码是用于登录的",
    "密码为空时请先设置",
    "密钥是成对生成的",
    "password must be at least 8 chars",
    "修复 token is invalid 报错",
    "the token is base64-encoded",
    "the token is 256-bit",
    "Basic authentication is required",
    "Use HTTP Basic auth with a personal token",
    "Authorization uses Basic scheme documentation",
    "JWT stands for JSON Web Token",
    "SECRET_KEY is a configuration name",
    "The API reference is at https://docs.example.org:8443/reference",
    "See https://example.org/a:b@not-a-userinfo-path for details",
    "The Feishu webhook endpoint open.feishu.cn/open-apis/bot/v2/hook/ requires a token",
    "The sk_live_ prefix marks a Stripe secret key",
  ];
  for (const prose of proseKept) {
    const corpusProse = redactCorpusText(prose);
    assert.equal(redactMetaString(prose, 0), prose, `ordinary prose must not be redacted: ${prose}`);
    assert.equal(corpusProse.storedText, prose, `ordinary prose must not be redacted: ${prose}`);
    assert.equal(corpusProse.redactedCount, 0, `ordinary prose must not count as a redaction: ${prose}`);
  }
  assert.equal(redactCorpusText("密码是用于登录的，password=Abc12345").storedText, "密码是用于登录的，〔已脱敏:password〕");

  // Explicit assignments still redact in full, including short values, quotes with spaces,
  // missing closing quotes, a real token suffix and credential-like values after copulas.
  const synthCopulaVal = "SynthFixture927_!";
  const mustRedact = [
    [`password=${synthApiKeyVal}`, synthApiKeyVal, "〔已脱敏:password〕"],
    [`密码：${synthZhPwdVal}`, synthZhPwdVal, "〔已脱敏:password〕"],
    [`GITHUB_TOKEN=${synthGithub}`, synthGithub, null],
    [`密码是 "${synthZhPwdVal} 带空格"`, synthZhPwdVal, "〔已脱敏:password〕"],
    [`密码是"${synthZhPwdVal}`, synthZhPwdVal, "〔已脱敏:password〕"],
    [`密码是${synthCopulaVal}`, synthCopulaVal, "〔已脱敏:password〕"],
    [`password is ${synthCopulaVal}`, synthCopulaVal, "〔已脱敏:password〕"],
    [`access token is ${synthCopulaVal}`, synthCopulaVal, "〔已脱敏:token_env〕"],
    ["token is abc123XYZ", "abc123XYZ", "〔已脱敏:token_env〕"],
  ];
  for (const [rawText, secretNeedle, exactMarker] of mustRedact) {
    for (const out of [redactCorpusText(rawText).storedText, redactMetaString(rawText, 0)]) {
      assert.equal(out.includes(secretNeedle), false, `credential must not survive redaction: ${rawText}`);
      assert.ok(out.includes("已脱敏"), `credential must be marked redacted: ${rawText}`);
      if (exactMarker) assert.equal(out, exactMarker, `unexpected redaction shape: ${rawText}`);
    }
  }

  // Hardened formats from the security audit: cloud secret-key assignments, Stripe live keys,
  // bare JWTs, Basic auth, URL-embedded passwords and Feishu webhook URLs. Each must be removed
  // from both corpus and metadata redaction, while the prose list above stays byte-identical.
  const synthStripeLive = ["sk", "_live_", "51SynthLiveKey0123456789abcd"].join("");
  const synthAwsSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYsynthKEY";
  const synthJwt = [
    "eyJhbGciOiJIUzI1NiJ9",
    "eyJzdWIiOiJzeW50aC1maXh0dXJlIn0",
    "SynthSignature0123456789abc",
  ].join(".");
  const synthBasic = "dXNlcjpTeW50aFBhc3M=";
  const synthUrlPwd = "SynthUrlPwd927";
  const synthFeishuHookToken = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
  const synthFeishuHook = `https://open.feishu.cn/open-apis/bot/v2/hook/${synthFeishuHookToken}`;
  const hardenedCases = [
    [`stripe=${synthStripeLive}`, synthStripeLive, "stripe=〔已脱敏:openai_key〕"],
    [`AWS_SECRET_ACCESS_KEY=${synthAwsSecret}`, synthAwsSecret, "〔已脱敏:secret_key_assignment〕"],
    [`SECRET_KEY: "${synthAwsSecret}"`, synthAwsSecret, "〔已脱敏:secret_key_assignment〕"],
    [`auth ${synthJwt}`, synthJwt, "auth 〔已脱敏:jwt〕"],
    [`Authorization: Basic ${synthBasic}`, synthBasic, "Authorization: 〔已脱敏:basic_auth〕"],
    [`dsn=postgres://app:${synthUrlPwd}@db.internal:5432/app`, synthUrlPwd, `dsn=postgres://app:〔已脱敏:url_password〕@db.internal:5432/app`],
    [`webhook=${synthFeishuHook}`, synthFeishuHookToken, "webhook=〔已脱敏:feishu_webhook〕"],
  ];
  for (const [rawText, secretNeedle, exactShape] of hardenedCases) {
    for (const out of [redactCorpusText(rawText).storedText, redactMetaString(rawText, 0)]) {
      assert.equal(out.includes(secretNeedle), false, `hardened credential must not survive redaction: ${rawText}`);
      assert.ok(out.includes("〔已脱敏:"), `hardened credential must carry a redaction marker: ${rawText}`);
      assert.equal(out, exactShape, `unexpected hardened redaction shape: ${rawText}`);
    }
  }

  // Persist into real CorpusV3Store and verify zero plaintext residue in `text` AND `fts_tokens` + 200k truncation.
  const dir = makeTempDir("t1");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const hugeRaw = "星际语料截断压测".repeat(27_000); // 216,000 chars > 200,000
    assert.ok(hugeRaw.length > 200_000);

    const p = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t1-redact",
        title: `标题含凭据 ${synthOpenAi}`,
        channelKind: "host_native",
        privacyTier: "owner_private",
      },
      segments: [
        {
          host: "dsh",
          sessionId: "sess-t1-redact",
          loc: "seq=1",
          part: 0,
          role: "user",
          occurredAt: isoDaysAgo(0),
          text: combinedRaw,
          recordKind: "dialogue",
        },
        {
          host: "dsh",
          sessionId: "sess-t1-redact",
          loc: "seq=2",
          part: 0,
          role: "assistant",
          occurredAt: isoDaysAgo(0, 1),
          text: hugeRaw,
          recordKind: "dialogue",
        },
      ],
    });
    await handle.corpusIngestClient.flushNow();
    const ingestRes = await p;
    assert.equal(ingestRes.inserted, 2);
    assert.equal(ingestRes.redactedSegments, 1);

    const roDb = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const seg1 = roDb
        .prepare("SELECT text, fts_tokens, raw_sha256, stored_sha256, redacted_count FROM corpus_segment WHERE loc = 'seq=1'")
        .get();
      assert.equal(Number(seg1.redacted_count), 11);
      assert.notEqual(String(seg1.raw_sha256), String(seg1.stored_sha256));

      const leakedNeedles = [
        synthFish,
        synthOpenAi,
        synthGithub,
        synthAws,
        "synthFullPemBodyLine1234567890",
        "synthTruncatedTail99999",
        synthBase64.slice(0, 40),
        synthBearerVal,
        synthApiKeyVal,
        synthZhPwdVal,
      ];
      for (const needle of leakedNeedles) {
        assert.equal(String(seg1.text).includes(needle), false, `Plaintext secret leaked in text: ${needle}`);
        assert.equal(String(seg1.fts_tokens).includes(needle.toLowerCase()), false, `Plaintext secret leaked in fts_tokens: ${needle}`);
      }

      const sesRow = roDb.prepare("SELECT title FROM corpus_session WHERE session_id = 'sess-t1-redact'").get();
      assert.equal(String(sesRow.title).includes(synthOpenAi), false, "Session title must also be redacted");
      assert.ok(String(sesRow.title).includes("〔已脱敏:openai_key〕"));

      const seg2 = roDb
        .prepare("SELECT chars, length(text) AS len FROM corpus_segment WHERE loc = 'seq=2'")
        .get();
      assert.equal(Number(seg2.chars), 200_000, "200k-char cap must be strictly enforced");
      assert.equal(Number(seg2.len), 200_000);

      const degRow = roDb
        .prepare("SELECT reason_code, detail FROM corpus_degraded WHERE reason_code = 'segment_truncated' LIMIT 1")
        .get();
      assert.ok(degRow, "200k-char truncation must emit a corpus_degraded('segment_truncated') record");
    } finally {
      roDb.close();
    }
  } finally {
    await handle.disposeAsync();
    safeRm(dir);
  }
});

// ============================================================================
// T2 · Conditional FTS5 Triggers & dialogue/tool_summary Isolation via worker_threads
// ============================================================================
await test("T2. Conditional FTS5 triggers & dialogue/tool_summary/reasoning isolation via real worker_threads", async () => {
  const dir = makeTempDir("t2-worker");
  const client = new CorpusIngestClient({
    corpusRoot: dir,
    preferDirect: false,
    liveFlushIntervalMs: 30,
  });
  try {
    // R2: startup is now an explicit async handshake — readiness is a contract, not a guess.
    await client.whenReady();
    const status = client.getStatus();
    assert.equal(status.mode, "worker", "Must run through real worker_threads (lib/corpus-worker.js)");
    assert.ok(typeof status.workerThreadId === "number" && status.workerThreadId > 0);
    const pong = await client.ping();
    assert.equal(pong.ok, true);

    const dialogueToken = "天枢领航对话密语";
    const toolToken = "铁砧工具噪音指纹";
    const reasoningToken = "量子草稿推演独白";

    const writePromise = client.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t2-fts",
        title: "T2 Worker Isolation",
        channelKind: "host_native",
        privacyTier: "project_shared",
      },
      segments: [
        {
          host: "dsh",
          sessionId: "sess-t2-fts",
          loc: "seq=1",
          part: 0,
          role: "user",
          occurredAt: isoDaysAgo(0),
          text: `这是一条纯对话：${dialogueToken}`,
          recordKind: "dialogue",
        },
        {
          host: "dsh",
          sessionId: "sess-t2-fts",
          loc: "seq=2",
          part: 0,
          role: "tool",
          occurredAt: isoDaysAgo(0, 1),
          text: `[tool:bash] status=ok | result=${toolToken}`,
          recordKind: "tool_summary",
          toolName: "bash",
          toolStatus: "ok",
        },
        {
          host: "dsh",
          sessionId: "sess-t2-fts",
          loc: "seq=3",
          part: 0,
          role: "assistant",
          occurredAt: isoDaysAgo(0, 2),
          text: `内部推理草稿：${reasoningToken}`,
          recordKind: "reasoning",
        },
      ],
    });
    await client.flushNow();
    const res = await writePromise;
    assert.equal(res.inserted, 3);

    const ftsQuery = (phrase) => ftsTerms(tokenize(phrase)).map((t) => `"${t}"`).join(" AND ");

    const roDb = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const storeRo = new CorpusV3Store({ corpusRoot: dir, db: roDb, readOnly: true });

      const hitDialogue = roDb.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?").all(ftsQuery(dialogueToken));
      assert.equal(hitDialogue.length, 1, "dialogue segment must be indexed in FTS5");

      const hitTool = roDb.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?").all(ftsQuery(toolToken));
      assert.equal(hitTool.length, 0, "tool_summary must NEVER enter FTS5");

      const hitReasoning = roDb.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?").all(ftsQuery(reasoningToken));
      assert.equal(hitReasoning.length, 0, "reasoning must NEVER enter FTS5");

      const nonDialogueRows = roDb
        .prepare("SELECT record_kind, fts_tokens FROM corpus_segment WHERE record_kind IN ('tool_summary', 'reasoning')")
        .all();
      assert.equal(nonDialogueRows.length, 2);
      for (const row of nonDialogueRows) {
        assert.equal(String(row.fts_tokens), "", `${row.record_kind} must keep empty fts_tokens`);
      }

      const integrity1 = storeRo.checkFtsIntegrity();
      assert.equal(integrity1.ok, true);
      assert.equal(integrity1.delta, 0);

      // Flip shadowed: 0 -> 1 -> must immediately vanish from FTS5
      const shadowedRes = await client.markSessionShadowed("dsh", "sess-t2-fts", ["seq=1"]);
      assert.equal(shadowedRes.updated, 1);
      const afterShadow = roDb.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?").all(ftsQuery(dialogueToken));
      assert.equal(afterShadow.length, 0, "shadowed=1 must immediately remove row from FTS5");
      assert.equal(storeRo.checkFtsIntegrity().delta, 0);

      // Flip shadowed: 1 -> 0 -> must immediately restore in FTS5
      const unshadowPromise = client.enqueueLive({
        session: {
          host: "dsh",
          sessionId: "sess-t2-fts",
          title: "T2 Worker Isolation",
        },
        segments: [
          {
            host: "dsh",
            sessionId: "sess-t2-fts",
            loc: "seq=1",
            part: 0,
            role: "user",
            occurredAt: isoDaysAgo(0),
            text: `这是一条纯对话：${dialogueToken}`,
            shadowed: false,
            recordKind: "dialogue",
          },
        ],
      });
      await client.flushNow();
      await unshadowPromise;

      const afterUnshadow = roDb.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?").all(ftsQuery(dialogueToken));
      assert.equal(afterUnshadow.length, 1, "shadowed 1->0 must immediately restore row in FTS5");
      assert.equal(storeRo.checkFtsIntegrity().delta, 0);

      // R1 regression (the blind-review killer): rewriting the text of an existing
      // (host, session_id, loc, part) row MUST delete the old tokens BEFORE inserting the new
      // ones. With the old split-trigger layout this zeroed `_docsize` and corrupted the index.
      const rewriteTokens = ["改稿甲子密语", "改稿乙丑密语", "改稿丙寅密语", "改稿丁卯密语", "改稿戊辰密语"];
      let previousToken = dialogueToken;
      for (const token of rewriteTokens) {
        const rewritePromise = client.enqueueLive({
          session: {
            host: "dsh",
            sessionId: "sess-t2-fts",
            title: "T2 Worker Isolation",
          },
          segments: [
            {
              host: "dsh",
              sessionId: "sess-t2-fts",
              loc: "seq=1",
              part: 0,
              role: "user",
              occurredAt: isoDaysAgo(0),
              text: `这是一条纯对话：${token}`,
              recordKind: "dialogue",
            },
          ],
        });
        await client.flushNow();
        await rewritePromise;

        const newHits = roDb
          .prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?")
          .all(ftsQuery(token));
        assert.equal(newHits.length, 1, `rewrite "${token}" must be indexed exactly once`);
        const staleHits = roDb
          .prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?")
          .all(ftsQuery(previousToken));
        assert.equal(staleHits.length, 0, `stale tokens "${previousToken}" must be fully deleted`);
        const rewriteIntegrity = storeRo.checkFtsIntegrity();
        assert.equal(rewriteIntegrity.delta, 0, `docsize drift after rewrite "${token}": ${rewriteIntegrity.detail}`);
        assert.equal(rewriteIntegrity.ok, true, `integrity broken after rewrite "${token}": ${rewriteIntegrity.detail}`);
        previousToken = token;
      }
    } finally {
      roDb.close();
    }
  } finally {
    await client.dispose();
    safeRm(dir);
  }
});

// ============================================================================
// T3 · L1 90-Day Tool Folding + L2 Sealed Cold Volume Rolling & Cascade Search
// ============================================================================
await test("T3. L1 90-day tool_summary folding + L2 cold volume rolling & transparent federated cascade search", async () => {
  const dir = makeTempDir("t3-tiering");
  const handle = applyForTest(
    { webServer: { register: () => () => {} } },
    { dataDir: dir, corpusPreferDirect: false },
  );
  try {
    const old200d = isoDaysAgo(200);
    const old100d = isoDaysAgo(100);
    const recent10d = isoDaysAgo(10);
    const recent1d = isoDaysAgo(1);

    const p1 = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t3-old-cold",
        title: "200天前远古会话",
        channelKind: "host_native",
        privacyTier: "project_shared",
        startedAt: old200d,
        lastEventAt: old200d,
      },
      segments: [
        {
          host: "dsh",
          sessionId: "sess-t3-old-cold",
          loc: "seq=1",
          role: "user",
          occurredAt: old200d,
          text: "远古蓝鲸冷卷架构讨论：分卷只读封存校验方案",
          recordKind: "dialogue",
        },
        {
          host: "dsh",
          sessionId: "sess-t3-old-cold",
          loc: "seq=2",
          role: "assistant",
          occurredAt: isoDaysAgo(200, 15),
          text: "远古蓝鲸冷卷确认：按完整会话迁移至季度分卷",
          recordKind: "dialogue",
        },
        {
          host: "dsh",
          sessionId: "sess-t3-old-cold",
          loc: "seq=3",
          role: "tool",
          occurredAt: old200d,
          text: "[tool:read] status=ok | target=schema.sql",
          recordKind: "tool_summary",
          toolName: "read",
          toolStatus: "ok",
        },
      ],
    });

    const pMid = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t3-mid-100d",
        title: "100天前工具摘要会话",
        channelKind: "host_native",
        privacyTier: "project_shared",
        startedAt: old100d,
        lastEventAt: old100d,
      },
      segments: [
        {
          host: "dsh",
          sessionId: "sess-t3-mid-100d",
          loc: "seq=1",
          role: "tool",
          occurredAt: old100d,
          text: "[tool:pwsh] status=error | err=EXIT_1",
          recordKind: "tool_summary",
          toolName: "pwsh",
          toolStatus: "error",
        },
      ],
    });

    const p2 = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t3-hot-new",
        title: "1天前热库会话",
        channelKind: "host_native",
        privacyTier: "project_shared",
        startedAt: recent10d,
        lastEventAt: recent1d,
      },
      segments: [
        {
          host: "dsh",
          sessionId: "sess-t3-hot-new",
          loc: "seq=1",
          role: "user",
          occurredAt: recent1d,
          text: "远古蓝鲸热库最新检索：验证热冷透明级联返回",
          recordKind: "dialogue",
        },
        {
          host: "dsh",
          sessionId: "sess-t3-hot-new",
          loc: "seq=2",
          role: "tool",
          occurredAt: recent10d,
          text: "[tool:grep] status=ok | target=src/",
          recordKind: "tool_summary",
          toolName: "grep",
          toolStatus: "ok",
        },
      ],
    });
    await handle.corpusIngestClient.flushNow();
    await Promise.all([p1, pMid, p2]);

    // 1. Fold expired tool_summary (> 90 days)
    const foldRes = await handle.corpusIngestClient.foldExpiredToolSummaries(90);
    assert.equal(foldRes.segmentsDeleted, 2, "Exactly 2 expired (>90d) tool_summary rows must be folded");
    assert.equal(foldRes.sessionsUpdated, 2);

    const roDb1 = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const sesOld = roDb1
        .prepare("SELECT tool_stats_json FROM corpus_session WHERE session_id = 'sess-t3-old-cold'")
        .get();
      const statsOld = JSON.parse(String(sesOld.tool_stats_json));
      assert.equal(statsOld.totalCalls, 1);
      assert.equal(statsOld.failedCalls, 0);
      assert.equal(statsOld.byTool.read, 1);

      const sesMid = roDb1
        .prepare("SELECT tool_stats_json FROM corpus_session WHERE session_id = 'sess-t3-mid-100d'")
        .get();
      const statsMid = JSON.parse(String(sesMid.tool_stats_json));
      assert.equal(statsMid.totalCalls, 1);
      assert.equal(statsMid.failedCalls, 1);
      assert.equal(statsMid.byTool.pwsh, 1);

      const remainingTools = roDb1
        .prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE record_kind = 'tool_summary'")
        .get();
      assert.equal(Number(remainingTools.n), 1, "Recent 10-day tool_summary must remain intact");
    } finally {
      roDb1.close();
    }

    // 2. Roll sessions older than 180 days into sealed L2 cold volume
    const rollRes = await handle.corpusIngestClient.rollColdVolume({
      hotRetentionDays: 180,
      hotMaxBytes: 1_610_612_736,
      toolSummaryRetentionDays: 90,
      includeReasoning: false,
    });
    assert.equal(rollRes.rolled, true, `Expected cold volume roll, got reason=${rollRes.reason}`);
    assert.equal(rollRes.sessionsMoved, 1);
    assert.equal(rollRes.segmentsMoved, 2);
    // O2 conservation ledger: cold copy + hot leftovers + folded summaries == before total
    assert.equal(rollRes.segmentsBeforeTotal, 2);
    assert.deepEqual(rollRes.segmentsCopiedByKind, { dialogue: 2, toolSummary: 0, reasoning: 0 });
    assert.equal(rollRes.hotRemainingSegments, 0);
    assert.equal(rollRes.foldedToolSummarySegments, 0);
    assert.equal(rollRes.conserved, true, rollRes.conservationDetail);
    assert.ok(rollRes.volume && /^corpus-\d{4}-Q[1-4](?:-\d+)?\.sqlite$/.test(rollRes.volume.fileName));
    assert.equal(rollRes.volume.status, "sealed");
    assert.equal(existsSync(rollRes.volume.absPath), true);
    assert.equal(sha256File(rollRes.volume.absPath), rollRes.volume.sha256, "Cold volume SHA-256 must match disk");

    // Verify cold volume integrity_check & hot DB row removal
    const coldDb = openSqlite(rollRes.volume.absPath, { readOnly: true });
    try {
      const ic = coldDb.prepare("PRAGMA integrity_check").get();
      assert.equal(Object.values(ic)[0], "ok");
      const coldSegs = coldDb.prepare("SELECT COUNT(*) AS n FROM corpus_segment").get();
      assert.equal(Number(coldSegs.n), 2);
      assert.equal(rollRes.volume.segmentCount, 2);
    } finally {
      coldDb.close();
    }

    const roDb2 = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const oldInHot = roDb2.prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE session_id = 'sess-t3-old-cold'").get();
      assert.equal(Number(oldInHot.n), 0, "Rolled session segments must be deleted from hot DB");
      const newInHot = roDb2.prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE session_id = 'sess-t3-hot-new'").get();
      assert.equal(Number(newInHot.n), 2, "Hot session must remain untouched in hot DB");
    } finally {
      roDb2.close();
    }

    // 3. Federated cascade search transparently returns BOTH hot + cold hits & exact countsBySource parity
    const searchRes = handle.engine.searchFederated({
      query: "远古蓝鲸",
      caller: "human",
      includeCorpus: true,
      limit: 20,
    });
    assert.equal(searchRes.ok, true);
    const { hits, countsBySource, total } = searchRes.data;
    const hitSessions = new Set(hits.filter((h) => h.source === "corpus").map((h) => h.meta?.sessionId));
    assert.equal(hitSessions.has("sess-t3-hot-new"), true, "Federated search must find hot corpus hit");
    assert.equal(hitSessions.has("sess-t3-old-cold"), true, "Federated search must transparently find L2 cold volume hit");
    assert.equal(hits.length, total, "total must equal hits.length");
    const sumCounts = Object.values(countsBySource).reduce((acc, v) => acc + Number(v), 0);
    assert.equal(sumCounts, total, `sum(countsBySource)=${sumCounts} must strictly equal total=${total}`);
    assert.equal(countsBySource.corpus, hits.filter((h) => h.source === "corpus").length);
  } finally {
    await handle.disposeAsync();
    safeRm(dir);
  }
});

// ============================================================================
// T4 · Managed Storage Relocation (Corpus + Vault) via HTTP, Preflight & Live R/W
// ============================================================================
await test("T4. Managed storage relocation (corpus + vault) via HTTP with preflight guards, progress 100% & live R/W", async () => {
  const baseTmp = makeTempDir("t4-relocate");
  const dataDir = join(baseTmp, "data");
  const newCorpusDir = join(baseTmp, "relocated-corpus");
  const newVaultDir = join(baseTmp, "relocated-vault");
  mkdirSync(dataDir, { recursive: true });

  const handle = applyForTest(
    { webServer: { register: () => () => {} } },
    { dataDir, corpusPreferDirect: false, allowUnauthenticatedLocalOwner: false },
  );
  const http = await startPanelHttpServer(handle.panelHandler, { principal: { kind: "owner" } });
  try {
    // Seed hot corpus + cold volume + L0 blob + 2 vault docs
    const old220d = isoDaysAgo(220);
    const pCold = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t4-cold",
        title: "迁移前冷卷语料",
        privacyTier: "project_shared",
        startedAt: old220d,
        lastEventAt: old220d,
      },
      segments: [
        {
          host: "dsh",
          sessionId: "sess-t4-cold",
          loc: "seq=1",
          role: "user",
          occurredAt: old220d,
          text: "星舰迁徙冷卷锚点：旧冷分卷随迁完整性测试",
          recordKind: "dialogue",
        },
      ],
    });
    const pHot = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t4-hot",
        title: "迁移前热库语料",
        privacyTier: "project_shared",
        startedAt: isoDaysAgo(1),
        lastEventAt: isoDaysAgo(1),
      },
      segments: [
        {
          host: "dsh",
          sessionId: "sess-t4-hot",
          loc: "seq=1",
          role: "assistant",
          occurredAt: isoDaysAgo(1),
          text: "星舰迁徙热库锚点：迁移前已落盘语料",
          recordKind: "dialogue",
        },
      ],
    });
    await handle.corpusIngestClient.flushNow();
    await Promise.all([pCold, pHot]);

    const rolled = await handle.corpusIngestClient.rollColdVolume(undefined, { force: false });
    assert.equal(rolled.rolled, true, "Must roll cold volume before relocation test");

    // Write L0 blob under dataDir/corpus-blobs (using in-memory DB handle to avoid touching corpus.sqlite)
    const memDb = new DatabaseSync(":memory:");
    let blobRelPath = "";
    try {
      const blobStore = new CorpusV3Store({ corpusRoot: dataDir, db: memDb });
      const blobRes = blobStore.putBlob(Buffer.from("superfish-l0-blob-payload-t4", "utf8"));
      blobRelPath = blobRes.relPath;
    } finally {
      memDb.close();
    }

    // Seed 2 vault docs
    const ingestVault = handle.engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "T4 迁移前知识库",
      actorId: "owner",
      files: [
        { relPath: "guides/relocate-alpha.md", content: "# 迁徙测试文档甲\n\n知识库整体迁移校验正文甲。\n" },
        { relPath: "guides/relocate-beta.md", content: "# 迁徙测试文档乙\n\n包含双链 [[relocate-alpha]]。\n" },
      ],
    });
    assert.equal(ingestVault.ok, true);

    // 1. Preflight MUST reject illegal target paths (same path, child-of-source, relative path)
    const badSame = await http.request("POST", "/storage/relocate/preflight", { kind: "corpus", targetPath: dataDir });
    assert.equal(badSame.status, 200);
    assert.equal(badSame.json.data.ok, false, "Same source==target must be rejected by preflight");

    const badChild = await http.request("POST", "/storage/relocate/preflight", {
      kind: "corpus",
      targetPath: join(dataDir, "nested-sub"),
    });
    assert.equal(badChild.json.data.ok, false, "Target inside source must be rejected (anti-recursion)");

    const badRel = await http.request("POST", "/storage/relocate/preflight", {
      kind: "corpus",
      targetPath: "relative/corpus-target",
    });
    assert.equal(badRel.json.data.ok, false, "Relative targetPath must be rejected");

    // Verify pure domain validator matches
    assert.equal(validateRelocationPathPair(dataDir, join(dataDir, "sub")).ok, false);

    // 2. Relocate CORPUS with cleanupSource: true
    const pfCorpus = await http.request("POST", "/storage/relocate/preflight", {
      kind: "corpus",
      targetPath: newCorpusDir,
    });
    assert.equal(pfCorpus.status, 200);
    assert.equal(pfCorpus.json.data.ok, true, `Corpus preflight failed: ${JSON.stringify(pfCorpus.json.data.issues)}`);

    const startCorpus = await http.request("POST", "/storage/relocate/start", {
      kind: "corpus",
      targetPath: newCorpusDir,
      cleanupSource: true,
    });
    assert.equal(startCorpus.status, 202, `Expected 202 on relocate start, got ${startCorpus.status}: ${startCorpus.text}`);
    const corpusJobId = startCorpus.json.data.jobId;
    assert.ok(corpusJobId);

    let corpusJob = startCorpus.json.data.job;
    const phasesSeen = new Set([corpusJob.phase]);
    const deadline1 = Date.now() + 30_000;
    while (corpusJob.status === "running" && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 40));
      const poll = await http.request("GET", `/storage/relocate/jobs/${corpusJobId}`);
      assert.equal(poll.status, 200);
      corpusJob = poll.json.data;
      phasesSeen.add(corpusJob.phase);
    }
    assert.equal(corpusJob.status, "done", `Corpus relocation failed: ${corpusJob.errorCode} ${corpusJob.errorMessage}`);
    assert.equal(corpusJob.phase, "done");
    assert.equal(corpusJob.percent, 100);
    assert.equal(corpusJob.copiedFiles, corpusJob.totalFiles);
    assert.equal(corpusJob.verifiedFiles, corpusJob.totalFiles);

    // Verify storage-locations.json atomic update (and NO UTF-8 BOM!)
    const locFile = join(dataDir, "storage-locations.json");
    const locBytes = readFileSync(locFile);
    assert.equal(locBytes[0] === 0xef && locBytes[1] === 0xbb && locBytes[2] === 0xbf, false, "storage-locations.json must have NO UTF-8 BOM");
    const locCfg = JSON.parse(locBytes.toString("utf8"));
    assert.equal(resolve(locCfg.corpusRoot), resolve(newCorpusDir));

    // Old corpus.sqlite removed, while control.sqlite & memory.sqlite untouched!
    assert.equal(existsSync(join(dataDir, "corpus.sqlite")), false, "Old corpus.sqlite must be cleaned up");
    assert.equal(existsSync(join(dataDir, "corpus.sqlite-wal")), false, "Old corpus.sqlite-wal must be cleaned up");
    assert.equal(existsSync(join(dataDir, "corpus.sqlite-shm")), false, "Old corpus.sqlite-shm must be cleaned up");
    assert.equal(existsSync(join(dataDir, "control.sqlite")), true, "control.sqlite must remain untouched");
    assert.equal(existsSync(join(dataDir, "memory.sqlite")), true, "memory.sqlite must remain untouched");

    // New corpus root holds hot DB + cold archive + L0 blob
    assert.equal(existsSync(join(newCorpusDir, "corpus.sqlite")), true);
    assert.equal(existsSync(join(newCorpusDir, "corpus-archive", rolled.volume.fileName)), true);
    assert.equal(existsSync(join(newCorpusDir, "corpus-blobs", blobRelPath)), true);

    // Immediately write new live corpus after relocation and search old (hot + cold) + new!
    const pAfter = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t4-post-move",
        title: "迁移后实时写入语料",
        privacyTier: "project_shared",
      },
      segments: [
        {
          host: "dsh",
          sessionId: "sess-t4-post-move",
          loc: "seq=1",
          role: "user",
          occurredAt: isoDaysAgo(0),
          text: "星舰迁徙新锚点：迁移完成后立刻实时写入新目录",
          recordKind: "dialogue",
        },
      ],
    });
    await handle.corpusIngestClient.flushNow();
    const afterRes = await pAfter;
    assert.equal(afterRes.inserted, 1);

    const searchAll = handle.engine.searchFederated({
      query: "星舰迁徙",
      caller: "human",
      includeCorpus: true,
      limit: 20,
    });
    assert.equal(searchAll.ok, true);
    const foundSids = new Set(searchAll.data.hits.filter((h) => h.source === "corpus").map((h) => h.meta?.sessionId));
    assert.equal(foundSids.has("sess-t4-cold"), true, "Must still find relocated cold volume hit");
    assert.equal(foundSids.has("sess-t4-hot"), true, "Must still find relocated hot DB hit");
    assert.equal(foundSids.has("sess-t4-post-move"), true, "Must find newly written post-relocation hit");

    // 3. Relocate VAULT to newVaultDir
    const startVault = await http.request("POST", "/storage/relocate/start", {
      kind: "vault",
      targetPath: newVaultDir,
      cleanupSource: true,
    });
    assert.equal(startVault.status, 202);
    const vaultJobId = startVault.json.data.jobId;
    let vaultJob = startVault.json.data.job;
    const deadline2 = Date.now() + 30_000;
    while (vaultJob.status === "running" && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 40));
      const poll = await http.request("GET", `/storage/relocate/jobs/${vaultJobId}`);
      vaultJob = poll.json.data;
    }
    assert.equal(vaultJob.status, "done", `Vault relocation failed: ${vaultJob.errorCode} ${vaultJob.errorMessage}`);
    assert.equal(vaultJob.percent, 100);

    const locCfg2 = JSON.parse(readFileSync(locFile, "utf8"));
    assert.equal(resolve(locCfg2.vaultRoot), resolve(newVaultDir));
    assert.equal(existsSync(join(newVaultDir, "guides", "relocate-alpha.md")), true);
    assert.equal(existsSync(join(newVaultDir, "guides", "relocate-beta.md")), true);

    // Ingest new vault doc AFTER relocation -> MUST land inside newVaultDir!
    const postVaultIngest = handle.engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "T4 迁移后新增知识库",
      actorId: "owner",
      files: [{ relPath: "guides/post-move.md", content: "# 迁徙后新文档\n\n落盘在新知识库目录。\n" }],
    });
    assert.equal(postVaultIngest.ok, true);
    assert.equal(existsSync(join(newVaultDir, "guides", "post-move.md")), true, "New vault doc must be written under relocated vaultRoot");
    assert.equal(existsSync(join(dataDir, "vault", "guides", "post-move.md")), false);

    // 4. O1 mutation self-proof: a LIVE (un-checkpointed) source `-wal` must be merged before the
    //    copy. A marker row exists ONLY in WAL frames at relocation start; it must land in the
    //    relocated main DB file, with zero key-table loss and a clean quick_check.
    const walBase = join(baseTmp, "wal-pending");
    const walData = join(walBase, "data");
    const walTarget = join(walBase, "target");
    mkdirSync(walData, { recursive: true });
    const walHandle = applyForTest(
      { webServer: { register: () => () => {} } },
      { dataDir: walData, corpusPreferDirect: false, allowUnauthenticatedLocalOwner: false },
    );
    const walHttp = await startPanelHttpServer(walHandle.panelHandler, { principal: { kind: "owner" } });
    let walProbeConn = null;
    try {
      const walSeed = walHandle.corpusIngestClient.enqueueLive({
        session: {
          host: "dsh",
          sessionId: "sess-t4-wal",
          title: "T4 WAL 源会话",
          privacyTier: "project_shared",
          startedAt: isoDaysAgo(2),
          lastEventAt: isoDaysAgo(2),
        },
        segments: [
          {
            host: "dsh",
            sessionId: "sess-t4-wal",
            loc: "seq=1",
            role: "user",
            occurredAt: isoDaysAgo(2),
            text: "赤霄九章：迁移前未 checkpoint 的 WAL 帧必须合并",
            recordKind: "dialogue",
          },
          {
            host: "dsh",
            sessionId: "sess-t4-wal",
            loc: "seq=2",
            role: "assistant",
            occurredAt: isoDaysAgo(2, 3),
            text: "赤霄九章：迁移后关键表与抽样文本零丢失",
            recordKind: "dialogue",
          },
        ],
      });
      await walHandle.corpusIngestClient.flushNow();
      await walSeed;

      const readKeyTables = (corpusRoot) => {
        const db = openSqlite(join(corpusRoot, "corpus.sqlite"), { readOnly: true });
        try {
          return {
            segments: Number(db.prepare("SELECT COUNT(*) AS n FROM corpus_segment").get().n),
            sessions: Number(db.prepare("SELECT COUNT(*) AS n FROM corpus_session").get().n),
            sampleText: String(
              db.prepare("SELECT text FROM corpus_segment WHERE loc = 'seq=1' LIMIT 1").get()?.text ?? "",
            ),
          };
        } finally {
          db.close();
        }
      };
      const beforeWalMove = readKeyTables(walData);
      assert.equal(beforeWalMove.segments, 2);

      // Keep a second RW connection open: the marker row stays in the WAL, NOT in the main file.
      walProbeConn = openSqlite(join(walData, "corpus.sqlite"));
      walProbeConn.exec(
        `INSERT INTO corpus_meta (k, v, updated_at) VALUES ('t4_pending_wal', 'merged', '${isoDaysAgo(0)}')`,
      );
      const walPath = join(walData, "corpus.sqlite-wal");
      assert.equal(existsSync(walPath), true, "source must carry a -wal sidecar");
      assert.ok(statSync(walPath).size > 0, "source -wal must be non-empty before relocation");
      const mainFileHasMarkerBefore = readFileSync(join(walData, "corpus.sqlite")).includes(
        Buffer.from("t4_pending_wal", "utf8"),
      );
      assert.equal(mainFileHasMarkerBefore, false, "marker must live only in WAL frames before checkpoint");

      const walPreflight = await walHttp.request("POST", "/storage/relocate/preflight", {
        kind: "corpus",
        targetPath: walTarget,
      });
      assert.equal(walPreflight.json.data.ok, true, `WAL preflight failed: ${JSON.stringify(walPreflight.json.data.issues)}`);
      const walStart = await walHttp.request("POST", "/storage/relocate/start", {
        kind: "corpus",
        targetPath: walTarget,
        cleanupSource: false,
      });
      assert.equal(walStart.status, 202, `WAL relocate start failed: ${walStart.text}`);
      let walJob = walStart.json.data.job;
      const walDeadline = Date.now() + 30_000;
      while (walJob.status === "running" && Date.now() < walDeadline) {
        await new Promise((r) => setTimeout(r, 30));
        const poll = await walHttp.request("GET", `/storage/relocate/jobs/${walStart.json.data.jobId}`);
        walJob = poll.json.data;
      }
      assert.equal(walJob.status, "done", `WAL relocation failed: ${walJob.errorCode} ${walJob.errorMessage}`);
      assert.equal(
        existsSync(walPath) ? statSync(walPath).size : 0,
        0,
        "O1: source -wal must be truncated after the pre-copy checkpoint",
      );

      const targetCorpusDb = join(walTarget, "corpus.sqlite");
      assert.equal(existsSync(targetCorpusDb), true);
      assert.equal(
        readFileSync(targetCorpusDb).includes(Buffer.from("t4_pending_wal", "utf8")),
        true,
        "O1: un-checkpointed WAL frames must be merged before the copy (marker row missing in target main file)",
      );
      const afterWalMove = readKeyTables(walTarget);
      assert.equal(afterWalMove.segments, beforeWalMove.segments, "corpus_segment count must not change");
      assert.equal(afterWalMove.sessions, beforeWalMove.sessions, "corpus_session count must not change");
      assert.equal(afterWalMove.sampleText, beforeWalMove.sampleText, "sampled segment text must be byte-identical");
      const targetWalSize = existsSync(`${targetCorpusDb}-wal`) ? statSync(`${targetCorpusDb}-wal`).size : 0;
      assert.equal(targetWalSize, 0, "target must not carry a non-empty -wal after relocation");
      const targetQuickCheck = openSqlite(targetCorpusDb, { readOnly: true });
      try {
        assert.equal(Object.values(targetQuickCheck.prepare("PRAGMA quick_check").get() ?? {})[0], "ok");
      } finally {
        targetQuickCheck.close();
      }
    } finally {
      try {
        walProbeConn?.close();
      } catch {
        // ignore probe close
      }
      await walHttp.close();
      await walHandle.disposeAsync();
    }
  } finally {
    await http.close();
    await handle.disposeAsync();
    safeRm(baseTmp);
  }
});

// ============================================================================
// T5 · 5-Scenario Disk Self-Healing & Reconciliation
// ============================================================================
await test("T5. 5-scenario disk self-healing (vault file, vault root, cold volume, external source, hot DB + tombstones)", async () => {
  const baseTmp = makeTempDir("t5-heal");
  const dataDir = join(baseTmp, "data");
  const movedVaultDir = join(baseTmp, "moved-vault");
  const extLogFile = join(baseTmp, "external-host-session.jsonl");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(extLogFile, "{\"type\":\"message\"}\n", "utf8");

  const handle = applyForTest(
    { webServer: { register: () => () => {} } },
    { dataDir, corpusPreferDirect: false, allowUnauthenticatedLocalOwner: false },
  );
  const http = await startPanelHttpServer(handle.panelHandler, { principal: { kind: "owner" } });
  try {
    // Seed 2 vault docs
    const contentA = "# 自愈文档甲\n\n青龙星图唯一检索标识用于还原校验。\n";
    const contentB = "# 自愈文档乙\n\n朱雀星图唯一检索标识用于墓碑永删。\n";
    const expectedShaA = createHash("sha256").update(Buffer.from(contentA, "utf8")).digest("hex");

    const vRes = handle.engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "T5 知识库",
      actorId: "owner",
      files: [
        { relPath: "heal/doc-a.md", content: contentA },
        { relPath: "heal/doc-b.md", content: contentB },
      ],
    });
    assert.equal(vRes.ok, true);
    const docs = handle.engine.listVaultDocs().data;
    const docA = docs.find((d) => d.relPath === "heal/doc-a.md");
    const docB = docs.find((d) => d.relPath === "heal/doc-b.md");
    assert.ok(docA && docB);

    // ── Scenario 1: Delete single vault .md -> reconcile -> restore byte-exact -> delete B -> confirm-delete tombstone
    const docAPath = join(dataDir, "vault", "heal", "doc-a.md");
    const docBPath = join(dataDir, "vault", "heal", "doc-b.md");
    rmSync(docAPath);

    const rec1 = await http.request("GET", "/storage/reconcile");
    assert.equal(rec1.status, 200);
    assert.ok(
      rec1.json.data.report.issues.some((i) => i.code === "vault_file_missing" && i.targetId === docA.docId),
      "Reconcile must detect vault_file_missing for docA",
    );
    assert.ok(rec1.json.data.missingVaultDocs.some((d) => d.docId === docA.docId && d.hasSnapshot === true));

    // Must be pruned from vault_fts while vault_version remains intact
    const searchMissingA = handle.engine.searchFederated({ query: "青龙星图", caller: "human", includeCorpus: false });
    assert.equal(searchMissingA.data.hits.filter((h) => h.source === "vault").length, 0, "Missing vault doc must be removed from vault_fts");

    const restoreA = await http.request("POST", `/storage/vault/missing/${docA.docId}/restore`, {});
    assert.equal(restoreA.status, 200);
    assert.equal(restoreA.json.data.rawSha256, expectedShaA, "Restored file must be byte-exact");
    assert.equal(sha256File(docAPath), expectedShaA);

    const searchRestoredA = handle.engine.searchFederated({ query: "青龙星图", caller: "human", includeCorpus: false });
    assert.equal(searchRestoredA.data.hits.filter((h) => h.source === "vault").length, 1, "Restored docA must be searchable again");

    // Delete docB and confirm permanent delete -> writes vault_tombstones
    rmSync(docBPath);
    await http.request("GET", "/storage/reconcile");
    const delB = await http.request("POST", `/storage/vault/missing/${docB.docId}/confirm-delete`, {
      reason: "t5_permanent_delete",
    });
    assert.equal(delB.status, 200);
    assert.equal(delB.json.data.docId, docB.docId);

    const memRo = openSqlite(join(dataDir, "memory.sqlite"), { readOnly: true });
    try {
      const tomb = memRo
        .prepare("SELECT reason FROM vault_tombstones WHERE rel_path = 'heal/doc-b.md'")
        .get();
      assert.ok(tomb && tomb.reason === "t5_permanent_delete", "vault_tombstones must record permanent deletion");
      const docBRow = memRo.prepare("SELECT doc_id FROM vault_doc WHERE doc_id = ?").get(docB.docId);
      assert.equal(docBRow, undefined);
    } finally {
      memRo.close();
    }

    // ── Scenario 2: Move entire vault directory -> vault_root_missing -> rebind-root recovers active
    renameSync(join(dataDir, "vault"), movedVaultDir);
    const rec2 = await http.request("GET", "/storage/reconcile");
    assert.equal(rec2.json.data.report.vaultRootPresent, false);
    const rootIssue = rec2.json.data.report.issues.find((i) => i.code === "vault_root_missing");
    assert.ok(rootIssue, "Reconcile must report vault_root_missing");

    const rebindRes = await http.request("POST", "/storage/vault/rebind-root", {
      rootFingerprint: rootIssue.targetId,
      newRootPath: movedVaultDir,
    });
    assert.equal(rebindRes.status, 200, `rebind-root failed: ${rebindRes.text}`);
    assert.equal(rebindRes.json.data.status, "active");
    assert.equal(rebindRes.json.data.reconcileReport.vaultRootPresent, true);

    // ── Scenario 3 & 4: Delete L2 cold volume + Delete external host source file
    const old210d = isoDaysAgo(210);
    const pCold = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t5-cold",
        title: "T5冷卷",
        privacyTier: "project_shared",
        startedAt: old210d,
        lastEventAt: old210d,
      },
      segments: [
        {
          host: "dsh",
          sessionId: "sess-t5-cold",
          loc: "seq=1",
          role: "user",
          occurredAt: old210d,
          text: "白虎防崩检索词：冷分卷被手删时的容错校验",
          recordKind: "dialogue",
        },
        {
          host: "dsh",
          sessionId: "sess-t5-cold",
          loc: "seq=2",
          role: "tool",
          occurredAt: isoDaysAgo(210, 5),
          text: "[tool:read] status=ok | target=cold-tier-conservation.sql",
          recordKind: "tool_summary",
          toolName: "read",
          toolStatus: "ok",
        },
        {
          host: "dsh",
          sessionId: "sess-t5-cold",
          loc: "seq=3",
          role: "assistant",
          occurredAt: isoDaysAgo(210, 9),
          text: "内部推理：冷卷必须全 tier 搬迁，不得只搬 dialogue。",
          recordKind: "reasoning",
        },
      ],
    });
    const pExt = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "workbuddy",
        sessionId: "sess-t5-ext",
        title: "T5外部宿主会话",
        privacyTier: "project_shared",
        startedAt: isoDaysAgo(1),
        lastEventAt: isoDaysAgo(1),
      },
      segments: [
        {
          host: "workbuddy",
          sessionId: "sess-t5-ext",
          loc: "line=1",
          role: "user",
          occurredAt: isoDaysAgo(1),
          text: "白虎防崩检索词：外部宿主文件被删后热库片段百分百保留",
          recordKind: "dialogue",
        },
      ],
      source: {
        path: extLogFile,
        format: "workbuddy_jsonl",
        bytesTotal: statSync(extLogFile).size,
        mtimeNs: BigInt(Math.trunc(statSync(extLogFile).mtimeMs)) * 1_000_000n,
        eventsSeen: 1,
        status: "ok",
      },
    });
    await handle.corpusIngestClient.flushNow();
    await Promise.all([pCold, pExt]);

    const roll = await handle.corpusIngestClient.rollColdVolume(undefined, { force: false });
    assert.equal(roll.rolled, true);
    // O2: all-tier cold move — tool_summary / reasoning must NOT be silently destroyed.
    assert.equal(roll.sessionsMoved, 1);
    assert.equal(roll.segmentsBeforeTotal, 3);
    assert.equal(roll.segmentsMoved, 3);
    assert.deepEqual(roll.segmentsCopiedByKind, { dialogue: 1, toolSummary: 1, reasoning: 1 });
    assert.equal(roll.hotRemainingSegments, 0);
    assert.equal(roll.foldedToolSummarySegments, 0);
    assert.equal(roll.conserved, true, roll.conservationDetail);
    const coldDbT5 = openSqlite(roll.volume.absPath, { readOnly: true });
    try {
      const kindRows = coldDbT5
        .prepare("SELECT record_kind, COUNT(*) AS n FROM corpus_segment GROUP BY record_kind")
        .all();
      const kindMap = Object.fromEntries(kindRows.map((r) => [String(r.record_kind), Number(r.n)]));
      assert.deepEqual(kindMap, { dialogue: 1, tool_summary: 1, reasoning: 1 });
      assert.equal(coldDbT5.prepare("SELECT COUNT(*) AS n FROM corpus_segment").get().n, 3);
    } finally {
      coldDbT5.close();
    }
    const hotColdLeft = openSqlite(join(dataDir, "corpus.sqlite"), { readOnly: true });
    try {
      assert.equal(
        Number(hotColdLeft.prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE session_id = 'sess-t5-cold'").get().n),
        0,
        "O2: hot rows are only deleted after the full-tier cold copy verified",
      );
    } finally {
      hotColdLeft.close();
    }

    // Manually delete L2 cold volume AND external host raw file
    rmSync(roll.volume.absPath);
    rmSync(extLogFile);

    const rec3 = await http.request("GET", "/storage/reconcile");
    assert.equal(rec3.status, 200);
    assert.ok(rec3.json.data.report.issues.some((i) => i.code === "corpus_volume_missing"));
    assert.ok(rec3.json.data.report.issues.some((i) => i.code === "corpus_source_deleted"));
    assert.equal(rec3.json.data.report.corpusMissingVolumesCount, 1);
    assert.ok(rec3.json.data.report.corpusDeletedSourcesCount >= 1);

    // Search MUST NOT crash when cold volume is deleted, MUST return hot hits + non-empty warnings!
    const safeSearch = handle.engine.searchFederated({
      query: "白虎防崩检索词",
      caller: "human",
      includeCorpus: true,
      limit: 20,
    });
    assert.equal(safeSearch.ok, true, "searchFederated must never crash when cold volume is missing");
    assert.ok(safeSearch.data.hits.some((h) => h.meta?.sessionId === "sess-t5-ext"), "Hot segment must remain 100% intact after external source file deleted");
    assert.ok(Array.isArray(safeSearch.data.warnings) && safeSearch.data.warnings.length > 0, "Missing cold volume must emit non-empty warnings");

    // ── Scenario 5a: Delete session with corpus_tombstones -> anti-resurrection blocks re-ingest 100%
    const delSes = await http.request("DELETE", "/corpus/sessions/workbuddy/sess-t5-ext", { reason: "owner_forget" });
    assert.equal(delSes.status, 200);
    assert.equal(delSes.json.data.deletedSessions, 1);

    const resAttempt = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "workbuddy",
        sessionId: "sess-t5-ext",
        title: "试图复活的会话",
      },
      segments: [
        {
          host: "workbuddy",
          sessionId: "sess-t5-ext",
          loc: "line=99",
          role: "user",
          occurredAt: isoDaysAgo(0),
          text: "复活测试正文",
          recordKind: "dialogue",
        },
      ],
    });
    await handle.corpusIngestClient.flushNow();
    const resResult = await resAttempt;
    assert.equal(resResult.tombstonedSkipped, 1, "Tombstoned session must be 100% blocked from resurrection");
    assert.equal(resResult.inserted, 0);
  } finally {
    await http.close();
    await handle.disposeAsync();
    safeRm(baseTmp);
  }

  // ── Scenario 5b: Hot corpus.sqlite missing on relocated root (auto-reinit + unplugged drive degrade -> corpus_hot_missing)
  const hotMissBase = makeTempDir("t5-hot-missing");
  const hotMissDir = join(hotMissBase, "data");
  const relocCorpusMissDir = join(hotMissBase, "reloc-corpus");
  const unpluggedSentinelFile = join(hotMissBase, "unplugged-drive-blocker");
  mkdirSync(hotMissDir, { recursive: true });
  mkdirSync(relocCorpusMissDir, { recursive: true });
  writeFileSync(unpluggedSentinelFile, "blocker", "utf8");
  try {
    const s1 = SqliteStorage.open({ dataDir: hotMissDir });
    s1.close();
    // 5b-1: Relocated directory exists but corpus.sqlite was deleted -> graceful boot with corpusMissingOnBoot=true
    saveStorageLocationsAtomic(hotMissDir, {
      schema: "superfish/storage-locations@1",
      corpusRoot: relocCorpusMissDir,
      vaultRoot: join(hotMissDir, "vault"),
      updatedAt: isoDaysAgo(0),
      updatedBy: "test",
    });

    const s2 = SqliteStorage.open({ dataDir: hotMissDir });
    try {
      assert.equal(s2.corpusMissingOnBoot, true, "Booting with deleted relocated corpus.sqlite must set corpusMissingOnBoot=true");
    } finally {
      s2.close();
    }

    // 5b-2: Relocated root unavailable (unplugged drive) -> degrades to :memory: + reconcile reports `corpus_hot_missing`
    saveStorageLocationsAtomic(hotMissDir, {
      schema: "superfish/storage-locations@1",
      corpusRoot: join(unpluggedSentinelFile, "corpus"),
      vaultRoot: join(hotMissDir, "vault"),
      updatedAt: isoDaysAgo(0),
      updatedBy: "test",
    });
    const s3 = SqliteStorage.open({ dataDir: hotMissDir });
    try {
      assert.equal(s3.corpusMissingOnBoot, true, "Unplugged relocated corpusRoot must set corpusMissingOnBoot=true");
      const recHot = s3.reconcileManagedStorage();
      assert.equal(recHot.corpusHotPresent, false);
      assert.ok(recHot.issues.some((i) => i.code === "corpus_hot_missing"), "Reconcile must emit corpus_hot_missing");
    } finally {
      s3.close();
    }
  } finally {
    safeRm(hotMissBase);
  }
});

// ============================================================================
// T6 · Multi-Host Adapters Synthetic + Incremental Zero-Duplicate Resume
// ============================================================================
await test("T6. All 5+1 host adapters (DSH, WorkBuddy, Antigravity Protobuf, ZCode, Codex, Claude) + zero-dup resume", async () => {
  const baseTmp = makeTempDir("t6-adapters");
  const dataDir = join(baseTmp, "data");
  const wbHome = join(baseTmp, "wb");
  const agyHome = join(baseTmp, "agy");
  const zcodeHome = join(baseTmp, "zcode");
  const codexHome = join(baseTmp, "codex");
  const claudeHome = join(baseTmp, "claude");
  mkdirSync(dataDir, { recursive: true });

  // ── 1. Prepare WorkBuddy JSONL (> 70 KiB to cross 64 KiB stream boundary + subagent lineage)
  const wbMainDir = join(wbHome, "projects", "ws-demo");
  const wbSubDir = join(wbMainDir, "wb-main-1", "subagents");
  mkdirSync(wbSubDir, { recursive: true });
  const wbMainPath = join(wbMainDir, "wb-main-1.jsonl");
  const wbSubPath = join(wbSubDir, "agent-sub-1.jsonl");
  const wbLines = [
    JSON.stringify({ type: "ai-title", title: "WorkBuddy 主会话标题", timestamp: isoDaysAgo(0) }),
    JSON.stringify({
      type: "message",
      role: "user",
      cwd: baseTmp,
      timestamp: isoDaysAgo(0),
      content: "<system-reminder>内部注入提示必须剥离</system-reminder>WorkBuddy 真实用户需求甲",
    }),
    JSON.stringify({
      type: "function_call",
      callId: "wb_c1",
      name: "read_file",
      arguments: { path: "README.md" },
      timestamp: isoDaysAgo(0, 1),
    }),
    JSON.stringify({
      type: "function_call_result",
      callId: "wb_c1",
      output: "ok",
      timestamp: isoDaysAgo(0, 2),
    }),
  ];
  // Add harmless padding lines (`credit-usage`) so file crosses 64 KiB boundary
  const padPayload = "x".repeat(4000);
  for (let i = 0; i < 18; i += 1) {
    wbLines.push(JSON.stringify({ type: "credit-usage", pad: padPayload, timestamp: isoDaysAgo(0, 3 + i) }));
  }
  wbLines.push(
    JSON.stringify({
      type: "message",
      role: "assistant",
      timestamp: isoDaysAgo(0, 30),
      content: [{ type: "text", text: "WorkBuddy 跨64KiB分段后的回复乙" }],
    }),
  );
  writeFileSync(wbMainPath, `${wbLines.join("\n")}\n`, "utf8");
  assert.ok(statSync(wbMainPath).size > 65_536, "WorkBuddy fixture must exceed 64 KiB");

  writeFileSync(
    wbSubPath,
    `${JSON.stringify({ type: "message", role: "user", timestamp: isoDaysAgo(0), content: "WorkBuddy 子代理任务指令" })}\n`,
    "utf8",
  );

  // ── 2. Prepare Antigravity Protobuf SQLite DB + conversation_summaries.db
  const agyConvDir = join(agyHome, "conversations");
  mkdirSync(agyConvDir, { recursive: true });
  const agyConvPath = join(agyConvDir, "agy-conv-001.db");
  const agySumPath = join(agyHome, "conversation_summaries.db");
  const agyEpoch = Math.floor(Date.now() / 1000) - 60;

  const agyDb = new DatabaseSync(agyConvPath);
  try {
    agyDb.exec(`CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL,
      status INTEGER NOT NULL,
      metadata BLOB,
      step_payload BLOB
    )`);
    const userPayload = pbBytesField(19, pbBytesField(2, "Antigravity 用户 Protobuf 提问内容"));
    const asstPayload = pbBytesField(20, pbBytesField(3, "Antigravity 助手 Protobuf 回复正文"));
    const toolPayload = pbBytesField(140, pbBytesField(1, Buffer.concat([pbBytesField(1, "run_tests"), pbBytesField(2, "src/index.ts")])));
    const stmt = agyDb.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)");
    stmt.run(0, 14, 3, makeAntigravityMetaBlob(agyEpoch), userPayload);
    stmt.run(1, 15, 3, makeAntigravityMetaBlob(agyEpoch + 5), asstPayload);
    stmt.run(2, 132, 3, makeAntigravityMetaBlob(agyEpoch + 10, { name: "agy_run", args: "{\"cmd\":\"test\"}" }), toolPayload);
  } finally {
    agyDb.close();
  }
  const agySumDb = new DatabaseSync(agySumPath);
  try {
    agySumDb.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      last_modified_time TEXT,
      workspace_uris TEXT,
      agent_name TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER
    )`);
    agySumDb
      .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("agy-conv-001", "Antigravity 实测会话", isoDaysAgo(0), JSON.stringify([pathToFileURL(baseTmp).href]), "agy-coder", null, 0);
  } finally {
    agySumDb.close();
  }

  // ── 3. Prepare ZCode SQLite DB (`session` / `message` / `part`)
  const zcodeDbDir = join(zcodeHome, "cli", "db");
  mkdirSync(zcodeDbDir, { recursive: true });
  const zcodeDbPath = join(zcodeDbDir, "db.sqlite");
  const zcodeDb = new DatabaseSync(zcodeDbPath);
  try {
    const nowMs = Date.now();
    zcodeDb.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT,
        owner_project_path TEXT,
        title TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        time_deleted INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER,
        sequence INTEGER,
        data TEXT
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        time_created INTEGER,
        sequence INTEGER,
        data TEXT
      );
    `);
    zcodeDb
      .prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, NULL)")
      .run("zc-sess-1", null, baseTmp, baseTmp, "ZCode 测试会话", nowMs - 10_000, nowMs);
    zcodeDb
      .prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)")
      .run("zc-m1", "zc-sess-1", nowMs - 8000, 1, JSON.stringify({ role: "user" }));
    zcodeDb
      .prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)")
      .run("zc-m2", "zc-sess-1", nowMs - 5000, 2, JSON.stringify({ role: "assistant" }));

    const insPart = zcodeDb.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)");
    insPart.run("zc-p1", "zc-m1", nowMs - 8000, 0, JSON.stringify({ type: "text", synthetic: true, text: "ZCode 合成噪声必须丢弃" }));
    insPart.run("zc-p2", "zc-m1", nowMs - 7900, 1, JSON.stringify({ type: "text", text: "ZCode 真实用户输入" }));
    insPart.run("zc-p3", "zc-m2", nowMs - 5000, 0, JSON.stringify({ type: "reasoning", text: "ZCode 内部思考默认不采" }));
    insPart.run(
      "zc-p4",
      "zc-m2",
      nowMs - 4900,
      1,
      JSON.stringify({ type: "tool", tool: "edit", state: { status: "ok", input: { file: "a.ts" }, title: "edited a.ts" } }),
    );
    insPart.run("zc-p5", "zc-m2", nowMs - 4800, 2, JSON.stringify({ type: "text", text: "ZCode 助手正式答复" }));
  } finally {
    zcodeDb.close();
  }

  // ── 4. Prepare Codex & Claude Code JSONL
  const codexSessDir = join(codexHome, "sessions", "2026", "12", "13");
  mkdirSync(codexSessDir, { recursive: true });
  writeFileSync(
    join(codexSessDir, "rollout-codex-1.jsonl"),
    [
      JSON.stringify({ type: "session_meta", timestamp: isoDaysAgo(0), payload: { id: "codex-sess-001", cwd: baseTmp } }),
      JSON.stringify({
        type: "response_item",
        timestamp: isoDaysAgo(0, 1),
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex 用户实测提问" }] },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: isoDaysAgo(0, 2),
        payload: { type: "function_call", call_id: "cx_1", name: "shell", arguments: "{\"cmd\":\"git status\"}" },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: isoDaysAgo(0, 3),
        payload: { type: "function_call_output", call_id: "cx_1", output: "clean" },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: isoDaysAgo(0, 4),
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Codex 助手实测回复" }] },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  const claudeProjDir = join(claudeHome, "projects", "proj-demo");
  mkdirSync(claudeProjDir, { recursive: true });
  writeFileSync(
    join(claudeProjDir, "claude-sess-001.jsonl"),
    [
      JSON.stringify({
        type: "user",
        timestamp: isoDaysAgo(0),
        cwd: baseTmp,
        message: { role: "user", content: "Claude Code 用户实测提问" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: isoDaysAgo(0, 2),
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Claude Code 助手实测回答" },
            { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "ls" } },
            { type: "tool_result", tool_use_id: "tu_1", content: "ok", is_error: false },
          ],
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  // ── 5. Prepare DSH mock sessionPersistence (inheritedEventCount + compaction/prune + user/schedule/system sources)
  const dshMockEvents = [
    { seq: 0, type: "user/message", timestamp: isoDaysAgo(0), data: { source: { kind: "user" }, content: "DSH 继承前缀必须跳过0" } },
    { seq: 1, type: "assistant/message", timestamp: isoDaysAgo(0, 1), data: { content: "DSH 继承前缀必须跳过1" } },
    { seq: 2, type: "user/message", timestamp: isoDaysAgo(0, 2), data: { source: { kind: "user" }, content: "DSH 正常用户提问" } },
    { seq: 3, type: "user/message", timestamp: isoDaysAgo(0, 3), data: { source: { kind: "schedule" }, content: "DSH 定时任务触发" } },
    { seq: 4, type: "user/message", timestamp: isoDaysAgo(0, 4), data: { source: { kind: "system" }, content: "DSH 系统来源必须跳过" } },
    { seq: 5, type: "tool/result", timestamp: isoDaysAgo(0, 5), data: { toolName: "read", status: "ok", output: "ok" } },
    {
      seq: 6,
      type: "assistant/message",
      timestamp: isoDaysAgo(0, 6),
      surfaceOp: { op: "replace", startSeq: 2, endSeq: 5 },
      data: { content: "compacted summary" },
    },
  ];
  const mockDshPersistence = {
    async list() {
      return [
        {
          id: "dsh-sess-fork-1",
          revision: "rev-1",
          persistedEventCount: dshMockEvents.length,
          header: {
            id: "dsh-sess-fork-1",
            title: "DSH 分叉测试会话",
            cwd: baseTmp,
            inheritedEventCount: 2,
            persistedEventCount: dshMockEvents.length,
            createdAt: isoDaysAgo(0),
          },
        },
      ];
    },
    async open(sid) {
      assert.equal(sid, "dsh-sess-fork-1");
      return {
        persistedEventCount: dshMockEvents.length,
        readEvents(startSeq, endSeq) {
          return dshMockEvents.filter((e) => e.seq >= startSeq && (endSeq == null || e.seq < endSeq));
        },
      };
    },
  };

  const handle = applyForTest(
    { webServer: { register: () => () => {} } },
    { dataDir, corpusPreferDirect: true },
  );
  try {
    const adapters = createDefaultHostAdapters({
      dsh: { sessionPersistence: mockDshPersistence },
    });
    const scheduler = new CorpusBackfillScheduler(
      {
        adapters,
        resolveProjectIdByCwd: (cwd) => handle.engine.resolveProjectIdByCwd(cwd),
        isAnalystSession: (_h, sid) => handle.engine.isAnalystSessionId(sid),
        isTombstoned: (h, sid) => handle.engine.isCorpusSessionTombstoned(h, sid),
        listWatermarks: (h) => handle.engine.listCorpusSourceWatermarks(h).data ?? [],
        emitBatch: async (batch) => {
          const p = handle.corpusIngestClient.enqueueBackfill(batch);
          await handle.corpusIngestClient.flushNow();
          return p;
        },
        markSessionShadowed: (h, sid, locs) => handle.corpusIngestClient.markSessionShadowed(h, sid, locs),
      },
      {
        batchYieldMs: 0,
        maxBatchesPerSecond: 1000,
        bucketBurst: 100,
        config: {
          includeReasoning: false,
          includeToolSummaries: true,
          workbuddyHome: wbHome,
          antigravityHome: agyHome,
          antigravityCliHome: join(baseTmp, "agy-cli-absent"),
          zcodeHome,
          codexHome,
          claudeHome,
        },
      },
    );

    const run1 = await scheduler.triggerBackfillNow({ maxAgeDays: null });
    assert.equal(run1.aborted, false);
    assert.ok(run1.totalSegmentsAdded >= 12, `Expected >=12 segments across 6 adapters, got ${run1.totalSegmentsAdded}`);

    const roDb = openSqlite(join(dataDir, "corpus.sqlite"), { readOnly: true });
    try {
      // DSH assertions: inherited skipped, system skipped, dialogue NOT shadowed on compaction, tool_result IS shadowed
      const dshSegs = roDb.prepare("SELECT loc, role, record_kind, shadowed, text FROM corpus_segment WHERE host = 'dsh' AND session_id = 'dsh-sess-fork-1' ORDER BY loc ASC").all();
      const dshLocs = new Set(dshSegs.map((r) => String(r.loc)));
      assert.equal(dshLocs.has("seq=0"), false, "Inherited seq=0 must be skipped");
      assert.equal(dshLocs.has("seq=1"), false, "Inherited seq=1 must be skipped");
      assert.equal(dshLocs.has("seq=2"), true, "user source must be kept");
      assert.equal(dshLocs.has("seq=3"), true, "schedule source must be kept");
      assert.equal(dshLocs.has("seq=4"), false, "system source must be skipped");
      const dshUser2 = dshSegs.find((r) => r.loc === "seq=2");
      const dshTool5 = dshSegs.find((r) => r.loc === "seq=5");
      assert.equal(Number(dshUser2.shadowed), 0, "Human dialogue must stay shadowed=0 across compaction");
      assert.equal(Number(dshTool5.shadowed), 1, "Compacted/pruned tool/result must be marked shadowed=1");

      // WorkBuddy assertions: <system-reminder> stripped, >64KiB tail ingested, subagent lineage captured
      const wbMainSegs = roDb.prepare("SELECT text, record_kind FROM corpus_segment WHERE host = 'workbuddy' AND session_id = 'wb-main-1'").all();
      assert.ok(wbMainSegs.some((r) => String(r.text).includes("WorkBuddy 真实用户需求甲") && !String(r.text).includes("内部注入提示")));
      assert.ok(wbMainSegs.some((r) => String(r.text).includes("WorkBuddy 跨64KiB分段后的回复乙")));
      const wbSubSes = roDb.prepare("SELECT origin, parent_session, delegation_depth FROM corpus_session WHERE host = 'workbuddy' AND session_id = 'agent-sub-1'").get();
      assert.equal(wbSubSes.origin, "subagent");
      assert.equal(wbSubSes.parent_session, "wb-main-1");
      assert.equal(Number(wbSubSes.delegation_depth), 1);

      // Antigravity assertions
      const agySegs = roDb.prepare("SELECT role, record_kind, text FROM corpus_segment WHERE host = 'antigravity' AND session_id = 'agy-conv-001'").all();
      assert.ok(agySegs.some((r) => r.role === "user" && String(r.text).includes("Antigravity 用户 Protobuf")));
      assert.ok(agySegs.some((r) => r.role === "assistant" && String(r.text).includes("Antigravity 助手 Protobuf")));
      assert.ok(agySegs.some((r) => r.record_kind === "tool_summary"));

      // ZCode assertions: synthetic skipped, reasoning skipped, real text + tool kept
      const zcSegs = roDb.prepare("SELECT record_kind, text FROM corpus_segment WHERE host = 'zcode' AND session_id = 'zc-sess-1'").all();
      assert.equal(zcSegs.some((r) => String(r.text).includes("合成噪声")), false, "ZCode synthetic text must be skipped");
      assert.equal(zcSegs.some((r) => r.record_kind === "reasoning"), false, "ZCode reasoning must be skipped when includeReasoning=false");
      assert.ok(zcSegs.some((r) => String(r.text).includes("ZCode 真实用户输入")));
      assert.ok(zcSegs.some((r) => String(r.text).includes("ZCode 助手正式答复")));
      assert.ok(zcSegs.some((r) => r.record_kind === "tool_summary"));

      // Codex & Claude assertions
      const cxSegs = roDb.prepare("SELECT text FROM corpus_segment WHERE host = 'codex'").all();
      assert.ok(cxSegs.some((r) => String(r.text).includes("Codex 用户实测提问")));
      assert.ok(cxSegs.some((r) => String(r.text).includes("Codex 助手实测回复")));
      const clSegs = roDb.prepare("SELECT text FROM corpus_segment WHERE host = 'claude'").all();
      assert.ok(clSegs.some((r) => String(r.text).includes("Claude Code 用户实测提问")));
      assert.ok(clSegs.some((r) => String(r.text).includes("Claude Code 助手实测回答")));

      const countBeforeRun2 = Number(roDb.prepare("SELECT COUNT(*) AS n FROM corpus_segment").get().n);

      // Second run with ZERO file changes -> ZERO duplicates / ZERO newly added segments!
      const run2 = await scheduler.triggerBackfillNow({ maxAgeDays: null });
      assert.equal(run2.totalSegmentsAdded, 0, "Second idempotent backfill must add 0 segments");
      const countAfterRun2 = Number(roDb.prepare("SELECT COUNT(*) AS n FROM corpus_segment").get().n);
      assert.equal(countAfterRun2, countBeforeRun2);

      // Append 1 incremental line to WorkBuddy main JSONL -> third run reads ONLY the appended line
      appendFileSync(
        wbMainPath,
        `${JSON.stringify({ type: "message", role: "user", timestamp: isoDaysAgo(0, 60), content: "WorkBuddy 增量续传追加行丙" })}\n`,
        "utf8",
      );
      const run3 = await scheduler.triggerBackfillNow({ maxAgeDays: null });
      assert.equal(run3.totalSegmentsAdded, 1, "Incremental resume must emit exactly 1 newly appended segment");
      const countAfterRun3 = Number(roDb.prepare("SELECT COUNT(*) AS n FROM corpus_segment").get().n);
      assert.equal(countAfterRun3, countBeforeRun2 + 1);
    } finally {
      roDb.close();
      await scheduler.dispose();
    }
  } finally {
    await handle.disposeAsync();
    safeRm(baseTmp);
  }
});

// ============================================================================
// T7 · 3 External Bot Ingestion Paths (CLI Executor, Bearer Token, IM Webhook)
// ============================================================================
await test("T7. 3 external Bot ingestion paths: CLI executor capture, sfct_* Bearer token lifecycle & IM webhook HMAC", async () => {
  const dir = makeTempDir("t7-ext-bots");
  const handle = applyForTest(
    { webServer: { register: () => () => {} } },
    { dataDir: dir, corpusPreferDirect: false, allowUnauthenticatedLocalOwner: false },
  );
  const http = await startPanelHttpServer(handle.panelHandler, { principal: { kind: "owner" } });
  try {
    // ── 1. External CLI executor live execution auto-captures into corpus.sqlite
    const upExec = handle.engine.upsertExecutor(
      {
        kind: "cli_custom",
        name: "T7 Node Echo Executor",
        command: "node",
        args: ["-e", "console.log('cli_capture_ok')"],
        cwdPolicy: "explicit",
        capabilityTier: "local",
        enabled: true,
      },
      "owner",
    );
    assert.equal(upExec.ok, true, `upsertExecutor failed: ${upExec.code} ${upExec.message}`);

    const execRes = await handle.executorRunner.dispatch({
      executorId: upExec.data.executorId,
      actorKind: "human",
      actorId: "owner",
      verifiedHumanOwner: true,
      cwd: dir,
      dryRun: false,
    });
    assert.equal(execRes.ok, true, `CLI executor failed: ${execRes.code} ${execRes.message}`);
    assert.ok(execRes.stdout.includes("cli_capture_ok"));
    await handle.corpusIngestClient.flushNow();

    const roDb = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const cliSes = roDb
        .prepare("SELECT host, session_id, channel_kind FROM corpus_session WHERE channel_kind = 'cli_executor'")
        .all();
      assert.equal(cliSes.length, 1, "CLI execution must create a channel_kind='cli_executor' corpus_session");
      const cliSegs = roDb
        .prepare("SELECT record_kind, text FROM corpus_segment WHERE host = ? AND session_id = ?")
        .all(cliSes[0].host, cliSes[0].session_id);
      assert.ok(cliSegs.some((r) => r.record_kind === "dialogue" && String(r.text).includes("cli_capture_ok")));
      assert.ok(cliSegs.some((r) => r.record_kind === "tool_summary"));
    } finally {
      roDb.close();
    }

    // ── 2. Protocol Bot Bearer Token (`sfct_...`) lifecycle
    const createTok = await http.request("POST", "/corpus/tokens", {
      name: "T7 Protocol Bot Token",
      channelKind: "protocol_bot",
      allowedHosts: ["ext:mybot"],
    });
    assert.equal(createTok.status, 201);
    const { tokenId, plainToken } = createTok.json.data;
    assert.ok(typeof plainToken === "string" && plainToken.startsWith("sfct_"), "Token must start with sfct_");

    // List tokens must NEVER leak plainToken
    const listToks = await http.request("GET", "/corpus/tokens");
    assert.equal(listToks.status, 200);
    assert.equal(JSON.stringify(listToks.json.data).includes(plainToken), false);

    // Switch transport peer to non-owner external client
    http.setPeer({ principal: { kind: "guest" } });

    const ingestPayload = {
      host: "ext:mybot",
      sessionId: "ext-bot-sess-1",
      title: "外部协议 BOT 会话",
      segments: [{ loc: "turn=1", role: "assistant", text: "外部协议令牌上报成功记录" }],
    };

    // No token -> 401
    const noTok = await http.request("POST", "/corpus/ingest", ingestPayload);
    assert.equal(noTok.status, 401);

    // Wrong token -> 401
    const badTok = await http.request("POST", "/corpus/ingest", ingestPayload, {
      authorization: "Bearer sfct_invalid_wrong_token_000000",
    });
    assert.equal(badTok.status, 401);

    // Valid token -> 201
    const okTok = await http.request("POST", "/corpus/ingest", ingestPayload, {
      authorization: `Bearer ${plainToken}`,
    });
    assert.equal(okTok.status, 201, `Valid Bearer token ingest failed: ${okTok.text}`);
    assert.equal(okTok.json.data.inserted, 1);

    // Revoke token as owner -> immediate 401 on retry!
    http.setPeer({ principal: { kind: "owner" } });
    const revTok = await http.request("DELETE", `/corpus/tokens/${tokenId}`);
    assert.equal(revTok.status, 200);

    http.setPeer({ principal: { kind: "guest" } });
    const afterRevoke = await http.request("POST", "/corpus/ingest", {
      ...ingestPayload,
      segments: [{ loc: "turn=2", role: "user", text: "吊销后不应入库" }],
    }, {
      authorization: `Bearer ${plainToken}`,
    });
    assert.equal(afterRevoke.status, 401, "Revoked token must be immediately rejected with 401");

    // ── 3. IM Webhook (`POST /corpus/im-webhook/feishu`) with HMAC-SHA256 & Bearer token
    const webhookSecret = ["whsec", "_", "t7FeishuTestSecret2026"].join("");
    handle.engine.updateSettings("im_webhook_secrets", { feishu: webhookSecret }, "owner");

    const imBodyStr = JSON.stringify({
      externalThreadId: "oc_feishu_thread_99",
      messageId: "om_msg_001",
      senderId: "ou_test_user",
      senderName: "安逸",
      role: "user",
      text: "飞书 Webhook 签名校验通过落库正文",
    });
    const validHmac = createHmac("sha256", webhookSecret).update(imBodyStr, "utf8").digest("hex");

    // Invalid signature -> 401
    const badSig = await http.request("POST", "/corpus/im-webhook/feishu", imBodyStr, {
      "x-superfish-signature": `sha256=${"0".repeat(64)}`,
    });
    assert.equal(badSig.status, 401);
    assert.equal(badSig.json.error.code, "INVALID_SIGNATURE");

    // Valid HMAC signature -> 201
    const okHmac = await http.request("POST", "/corpus/im-webhook/feishu", imBodyStr, {
      "x-superfish-signature": `sha256=${validHmac}`,
    });
    assert.equal(okHmac.status, 201, `Valid HMAC webhook failed: ${okHmac.text}`);
    assert.equal(okHmac.json.data.host, "im:feishu");
    assert.equal(okHmac.json.data.inserted, 1);

    // Valid Bearer token on IM webhook -> 201
    http.setPeer({ principal: { kind: "owner" } });
    const imTokRes = await http.request("POST", "/corpus/tokens", {
      name: "T7 Feishu Token",
      channelKind: "im_channel",
      allowedHosts: ["im:feishu"],
    });
    assert.equal(imTokRes.status, 201);
    http.setPeer({ principal: { kind: "guest" } });
    const okImBearer = await http.request(
      "POST",
      "/corpus/im-webhook/feishu",
      {
        externalThreadId: "oc_feishu_thread_99",
        messageId: "om_msg_002",
        role: "assistant",
        text: "飞书 Bearer 令牌落库回复",
      },
      { authorization: `Bearer ${imTokRes.json.data.plainToken}` },
    );
    assert.equal(okImBearer.status, 201);

    const roDb2 = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const imSes = roDb2
        .prepare("SELECT host, channel_kind, segments FROM corpus_session WHERE host = 'im:feishu' AND session_id = 'oc_feishu_thread_99'")
        .get();
      assert.ok(imSes);
      assert.equal(imSes.channel_kind, "im_channel");
      assert.equal(Number(imSes.segments), 2);
    } finally {
      roDb2.close();
    }
  } finally {
    await http.close();
    await handle.disposeAsync();
    safeRm(dir);
  }
});

// ============================================================================
// T8 · Analysis Group 8-Defect Hardening & 3-Layer Anti-Recursion Gates
// ============================================================================
await test("T8. Analysis group 8-defect hardening (200 analyst segments, mutex, zero-hole abort, spoof binding & anti-recursion)", async () => {
  const dir = makeTempDir("t8-analysis");
  const registeredTools = new Map();
  const rootHub = createEventHub();

  const handle = applyForTest(
    {
      on: rootHub.on,
      tools: {
        register(def) {
          registeredTools.set(def.name, def);
          return () => registeredTools.delete(def.name);
        },
      },
      webServer: { register: () => () => {} },
    },
    { dataDir: dir, corpusPreferDirect: true },
  );

  try {
    // 1. Insert 200 consecutive analyst segments BEFORE 5 normal main segments + 2 subagent segments
    const analystSegs = [];
    for (let i = 1; i <= 200; i += 1) {
      analystSegs.push({
        host: "dsh",
        sessionId: "sess-t8-old-analyst",
        loc: `seq=${i}`,
        role: "assistant",
        occurredAt: isoDaysAgo(2, i),
        text: `历史分析员噪音段 #${i}`,
        recordKind: "dialogue",
      });
    }
    const pA = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t8-old-analyst",
        title: "历史分析员会话",
        origin: "main",
        isAnalyst: false,
      },
      segments: analystSegs,
    });
    await handle.corpusIngestClient.flushNow();
    await pA;
    // Mark that session as `is_analyst=1` in both control & corpus mirrors
    handle.engine.markSessionAnalyst("sess-t8-old-analyst", { host: "dsh" });
    await handle.corpusIngestClient.markSessionAnalystMirror("dsh", "sess-t8-old-analyst", true);

    const normalSegs = [];
    for (let i = 1; i <= 5; i += 1) {
      normalSegs.push({
        host: "dsh",
        sessionId: "sess-t8-normal-main",
        loc: `seq=${i}`,
        role: "user",
        occurredAt: isoDaysAgo(1, i),
        text: `正常主会话高价值语料 #${i}`,
        recordKind: "dialogue",
      });
    }
    const subSegs = [
      {
        host: "dsh",
        sessionId: "sess-t8-subagent",
        loc: "seq=1",
        role: "user",
        occurredAt: isoDaysAgo(0, 1),
        text: "子代理会话语料 #1",
        recordKind: "dialogue",
      },
      {
        host: "dsh",
        sessionId: "sess-t8-subagent",
        loc: "seq=2",
        role: "assistant",
        occurredAt: isoDaysAgo(0, 2),
        text: "子代理会话语料 #2",
        recordKind: "dialogue",
      },
    ];
    const pN = handle.corpusIngestClient.enqueueLive({
      turns: [
        {
          session: { host: "dsh", sessionId: "sess-t8-normal-main", title: "正常主会话", origin: "main" },
          segments: normalSegs,
        },
        {
          session: {
            host: "dsh",
            sessionId: "sess-t8-subagent",
            title: "子代理会话",
            origin: "subagent",
            parentSession: "sess-t8-normal-main",
            delegationDepth: 1,
          },
          segments: subSegs,
        },
      ],
    });
    await handle.corpusIngestClient.flushNow();
    await pN;

    // 2. Pull oldest with includeSubagents=false -> MUST skip all 200 analyst segments (no 150-row stall!) & exclude subagents
    const pull1 = handle.engine.pullNextAnalysisBatch({
      groupKind: "corpus_triage",
      batchSize: 5,
      order: "oldest",
      includeSubagents: false,
    });
    assert.equal(pull1.ok, true, `pull1 failed: ${pull1.code} ${pull1.message}`);
    assert.equal(pull1.data.items.length, 5, "Must bypass 200 analyst segments and return all 5 normal main segments");
    assert.equal(pull1.data.items.every((it) => it.sessionId === "sess-t8-normal-main"), true);
    const idsOldest = pull1.data.items.map((it) => Number(it.segmentId));
    assert.ok(idsOldest[0] < idsOldest[4], "order='oldest' must sort ascending by segmentId");

    // 3. Same-group concurrency mutex MUST reject a second active pull
    const dupPull = handle.engine.pullNextAnalysisBatch({
      groupKind: "corpus_triage",
      batchSize: 5,
    });
    assert.equal(dupPull.ok, false, "Concurrent pull on same groupKind must be rejected by mutex");

    // 4. Abort batch 1 -> releases claimed items back to pool (ZERO cursor holes) AND refuses late reportAnalysisBatch!
    const aborted = handle.engine.failAnalysisBatch(pull1.data.batch.batchId, "manual_abort_t8", 0, "aborted");
    assert.equal(aborted.ok, true);
    assert.equal(aborted.data.status, "failed");
    assert.equal(aborted.data.phase, "aborted");

    const lateReport = handle.engine.reportAnalysisBatch({
      batchId: pull1.data.batch.batchId,
      triageVerdicts: [{ segmentId: idsOldest[0], verdict: "high_value", reason: "late" }],
      actorId: "analyst_bot",
    });
    assert.equal(lateReport.ok, false, "Aborted batch must reject reportAnalysisBatch");
    assert.equal(lateReport.code, "BATCH_STATE_CONFLICT");

    // 5. Next pull with order='newest' and includeSubagents=true MUST return released 5 + 2 subagents in descending order!
    const pull2 = handle.engine.pullNextAnalysisBatch({
      groupKind: "corpus_triage",
      batchSize: 10,
      order: "newest",
      includeSubagents: true,
    });
    assert.equal(pull2.ok, true);
    assert.equal(pull2.data.items.length, 7, "Zero cursor holes: all 5 released + 2 subagent segments must be pulled");
    const idsNewest = pull2.data.items.map((it) => Number(it.segmentId));
    assert.ok(idsNewest[0] > idsNewest[idsNewest.length - 1], "order='newest' must sort descending by segmentId");
    assert.equal(pull2.data.items.some((it) => it.sessionId === "sess-t8-subagent"), true, "includeSubagents=true must include subagent segments");

    // Cleanly close batch 2 so next tool pull can execute
    handle.engine.failAnalysisBatch(pull2.data.batch.batchId, "release_for_tool_test", 0, "aborted");

    // 6. Tool-layer anti-spoof binding: passing victim's analystSessionUid MUST bind real host session and spare victim!
    const victimSes = handle.engine.upsertSession({ host: "dsh", sessionId: "sess-t8-victim", title: "无辜正常会话" });
    const realAnalystSes = handle.engine.upsertSession({ host: "dsh", sessionId: "sess-t8-real-analyst", title: "真实分析会话" });
    assert.equal(victimSes.ok && realAnalystSes.ok, true);

    const pullTool = registeredTools.get("superfish_pull_analysis_batch");
    assert.ok(pullTool, "superfish_pull_analysis_batch tool must be registered");
    const toolRes = await pullTool.execute(
      {
        groupKind: "corpus_triage",
        batchSize: 2,
        analystSessionUid: victimSes.data.sessionUid,
      },
      { callId: "call_t8_spoof", agent: { id: "sess-t8-real-analyst" } },
    );
    assert.ok(toolRes.batch && toolRes.batch.batchId);

    // Real host session MUST be marked is_analyst=1; victim MUST remain is_analyst=0!
    assert.equal(handle.engine.isAnalystSessionId("sess-t8-real-analyst"), true, "Trusted host session must be marked analyst");
    assert.equal(handle.engine.isAnalystSessionId("sess-t8-victim"), false, "Spoofed victim session must NOT be marked analyst");
    assert.equal(handle.engine.isAnalystSessionId(victimSes.data.sessionUid), false);

    // Source-level anti-recursion: attempting to ingest new live DSH events for `sess-t8-real-analyst` MUST be blocked!
    const analystHub = createEventHub();
    rootHub.emit("session/opened", {
      session: {
        id: "sess-t8-real-analyst",
        header: { id: "sess-t8-real-analyst", cwd: dir, title: "真实分析会话" },
        on: analystHub.on,
      },
    });
    analystHub.emit("event", {
      seq: 1,
      type: "user/message",
      timestamp: isoDaysAgo(0),
      data: { source: { kind: "user" }, content: "分析会话自身的递归输出绝不能入库" },
    });
    handle.sessionRuntime.flushNow();
    await handle.corpusIngestClient.flushNow();

    // Also test worker/store-level anti-recursion via `analystSessionIds`
    const directRecRes = handle.corpusIngestClient.enqueueLive(
      {
        session: { host: "dsh", sessionId: "sess-t8-real-analyst", isAnalyst: true },
        segments: [
          {
            host: "dsh",
            sessionId: "sess-t8-real-analyst",
            loc: "seq=99",
            role: "assistant",
            occurredAt: isoDaysAgo(0),
            text: "直接投递的 isAnalyst=true 也必须被源头拦截",
            recordKind: "dialogue",
          },
        ],
      },
      { analystSessionIds: ["sess-t8-real-analyst"] },
    );
    await handle.corpusIngestClient.flushNow();
    const directRec = await directRecRes;
    assert.equal(directRec.inserted, 0, "Analyst session ingestion must be blocked at source");

    const roDb = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const leaked = roDb
        .prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE session_id = 'sess-t8-real-analyst'")
        .get();
      assert.equal(Number(leaked.n), 0, "Zero segments may ever be stored for an analyst session");
    } finally {
      roDb.close();
    }
  } finally {
    await handle.disposeAsync();
    safeRm(dir);
  }
});

// ============================================================================
// T9 · 2-Hop Provenance + Privacy Audit Trail + Security Hardening
// ============================================================================
await test("T9. 2-hop provenance (corpus_distill->admission->memory<->corpus_segment), privacy audit & security hardening", async () => {
  const baseTmp = makeTempDir("t9-prov-sec");
  const dataDir = join(baseTmp, "data");
  const projRoot = join(baseTmp, "proj-alpha");
  const outsideDir = join(baseTmp, "outside-dir");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projRoot, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const registeredTools = new Map();
  const handle = applyForTest(
    {
      tools: {
        register(def) {
          registeredTools.set(def.name, def);
          return () => registeredTools.delete(def.name);
        },
      },
      webServer: { register: () => () => {} },
    },
    {
      dataDir,
      corpusPreferDirect: true,
      allowUnauthenticatedLocalOwner: false,
      strictExecutorProjectRoots: true,
    },
  );
  const http = await startPanelHttpServer(handle.panelHandler, { principal: { kind: "owner" } });
  try {
    // Seed a project & a 3-turn shared corpus session + 1 owner_private session
    const projRes = handle.engine.createProject(
      { key: "alpha", name: "Alpha Project", type: "code", rootPath: projRoot },
      "owner",
    );
    assert.equal(projRes.ok, true);

    const pIng = handle.corpusIngestClient.enqueueLive({
      turns: [
        {
          session: {
            host: "dsh",
            sessionId: "sess-t9-shared",
            title: "共享架构评审会话",
            projectId: projRes.data.projectId,
            privacyTier: "project_shared",
          },
          segments: [
            {
              host: "dsh",
              sessionId: "sess-t9-shared",
              loc: "seq=1",
              role: "user",
              occurredAt: isoDaysAgo(0, 1),
              text: "前文背景：我们需要确立共享项目规范文档的溯源标准。",
              recordKind: "dialogue",
            },
            {
              host: "dsh",
              sessionId: "sess-t9-shared",
              loc: "seq=2",
              role: "assistant",
              occurredAt: isoDaysAgo(0, 2),
              text: "核心结论：共享项目规范文档必须保留两跳完整出处链接。",
              recordKind: "dialogue",
            },
            {
              host: "dsh",
              sessionId: "sess-t9-shared",
              loc: "seq=3",
              role: "user",
              occurredAt: isoDaysAgo(0, 3),
              text: "后文确认：按这个两跳溯源标准立即执行。",
              recordKind: "dialogue",
            },
          ],
        },
        {
          session: {
            host: "dsh",
            sessionId: "sess-t9-private",
            title: "所有者私有会话",
            privacyTier: "owner_private",
          },
          segments: [
            {
              host: "dsh",
              sessionId: "sess-t9-private",
              loc: "seq=1",
              role: "user",
              occurredAt: isoDaysAgo(0, 4),
              text: "绝密私密口令文档：仅限所有者本人可见",
              recordKind: "dialogue",
            },
          ],
        },
      ],
    });
    await handle.corpusIngestClient.flushNow();
    await pIng;

    // ── 1. Two-hop provenance via corpus_triage -> corpus_distill -> mem_admissions -> mem_entries
    const triagePull = handle.engine.pullNextAnalysisBatch({
      groupKind: "corpus_triage",
      batchSize: 10,
      order: "oldest",
    });
    assert.equal(triagePull.ok, true);
    const targetItem = triagePull.data.items.find((it) => it.sessionId === "sess-t9-shared" && it.loc === "seq=2");
    assert.ok(targetItem, "Must find target middle segment seq=2");
    const targetSegId = Number(targetItem.segmentId);

    const triageRep = handle.engine.reportAnalysisBatch({
      batchId: triagePull.data.batch.batchId,
      triageVerdicts: [{ segmentId: targetSegId, verdict: "high_value", reason: "core architectural decision" }],
      actorId: "triage_bot",
    });
    assert.equal(triageRep.ok, true);

    const distillPull = handle.engine.pullNextAnalysisBatch({
      groupKind: "corpus_distill",
      batchSize: 5,
    });
    assert.equal(distillPull.ok, true);
    assert.ok(distillPull.data.items.some((it) => Number(it.segmentId) === targetSegId));

    const distillRep = handle.engine.reportAnalysisBatch({
      batchId: distillPull.data.batch.batchId,
      proposals: [
        {
          scopeId: projRes.data.projectId,
          kind: "rule",
          title: "两跳溯源规范铁律",
          body: "所有二阶深炼产出的规则提案必须保留来源语料段引用，确保人机双向两跳互达。",
          sourceRefs: [{ kind: "corpus_segment", id: String(targetSegId) }],
        },
      ],
      actorId: "distill_bot",
    });
    assert.equal(distillRep.ok, true);
    assert.equal(distillRep.data.proposalsCreated, 1);

    const inbox = handle.engine.getEvolutionInbox();
    assert.equal(inbox.ok, true);
    const proposal = inbox.data.ready.find((p) => p.title === "两跳溯源规范铁律");
    assert.ok(proposal, "Distilled proposal must land in Ready-Only DecisionHub inbox");

    // Verify `mem_admissions.source_refs_json` persists targetSegId
    const memRo = openSqlite(join(dataDir, "memory.sqlite"), { readOnly: true });
    try {
      const admRow = memRo
        .prepare("SELECT source_refs_json FROM mem_admissions WHERE proposal_id = ?")
        .get(proposal.proposalId);
      assert.ok(String(admRow.source_refs_json).includes(String(targetSegId)), "mem_admissions must persist source_refs_json");
    } finally {
      memRo.close();
    }

    // Human adopts proposal -> publishes into `mem_entries`
    const adoptRes = handle.engine.adoptEvolutionProposal({
      proposalId: proposal.proposalId,
      actorId: "owner",
    });
    assert.equal(adoptRes.ok, true);
    const entryId = adoptRes.data.publishedEntryId;

    // Direction A: memory -> corpus_segment (with fullText & contextBefore/contextAfter)
    const provFromMem = handle.engine.resolveProvenance2Hop("memory", entryId);
    assert.equal(provFromMem.ok, true);
    const memEdges = [...provFromMem.data.hop1, ...provFromMem.data.hop2];
    const segEdge = memEdges.find((e) => e.node.kind === "corpus_segment" && e.node.id === String(targetSegId));
    assert.ok(segEdge, "resolveProvenance2Hop('memory', entryId) must reach source corpus_segment");
    assert.ok(String(segEdge.node.meta?.fullText ?? "").includes("两跳完整出处链接"));
    assert.equal(Array.isArray(segEdge.node.meta?.contextBefore) && segEdge.node.meta.contextBefore.length === 1, true);
    assert.equal(Array.isArray(segEdge.node.meta?.contextAfter) && segEdge.node.meta.contextAfter.length === 1, true);

    // Direction B: corpus_segment -> memory (and root has fullText + neighbors)
    const provFromSeg = handle.engine.resolveProvenance2Hop("corpus_segment", String(targetSegId));
    assert.equal(provFromSeg.ok, true);
    assert.ok(String(provFromSeg.data.root.meta?.fullText ?? "").includes("两跳完整出处链接"));
    assert.equal(provFromSeg.data.root.meta?.contextBefore?.length, 1);
    assert.equal(provFromSeg.data.root.meta?.contextAfter?.length, 1);
    const segReverseEdges = [...provFromSeg.data.hop1, ...provFromSeg.data.hop2];
    assert.ok(
      segReverseEdges.some((e) => e.node.kind === "memory" && e.node.id === entryId),
      "resolveProvenance2Hop('corpus_segment', segId) must reach published memory entry",
    );

    // ── 2. AI Privacy Isolation + Access Audit Trail (`sf_corpus_access_log` & `mem_access`)
    const searchTool = registeredTools.get("superfish_search_corpus");
    assert.ok(searchTool, "superfish_search_corpus tool must be registered");

    // AI searching owner_private without authorization -> 0 hits
    const privAttempt = await searchTool.execute({ query: "绝密私密口令文档" });
    assert.equal(privAttempt.ok, true);
    assert.equal(privAttempt.total, 0, "AI search must NOT return owner_private corpus by default");

    // AI explicitly requesting includeOwnerPrivate=true without policy grant -> POLICY_DENIED + audit deny
    const privExplicit = await searchTool.execute({ query: "绝密私密口令文档", includeOwnerPrivate: true });
    assert.equal(privExplicit.ok, false);
    assert.equal(privExplicit.error, "POLICY_DENIED");

    // AI searching term matching BOTH shared corpus AND published memory -> logs to `sf_corpus_access_log` AND `mem_access`
    const sharedAttempt = await searchTool.execute({ query: "两跳" });
    assert.equal(sharedAttempt.ok, true);
    assert.ok(sharedAttempt.total >= 1, "AI search must return project_shared corpus hit");

    const accessLogs = handle.engine.listCorpusAccessLogs(50);
    assert.equal(accessLogs.ok, true);
    assert.ok(accessLogs.data.some((l) => l.decision === "deny" && l.privacyTier === "owner_private"));
    assert.ok(accessLogs.data.some((l) => l.decision === "allow" && l.action === "search"));

    const memRo2 = openSqlite(join(dataDir, "memory.sqlite"), { readOnly: true });
    try {
      const maCount = Number(memRo2.prepare("SELECT COUNT(*) AS n FROM mem_access").get().n);
      assert.ok(maCount >= 1, "AI federated search must leave real audit trail in mem_access");
    } finally {
      memRo2.close();
    }

    // ── 3. Security Hardening Checks
    // 3a. superfish_post_steering rejects impersonating `human:owner`
    const postTool = registeredTools.get("superfish_post_steering");
    assert.ok(postTool);
    const spoofPost = await postTool.execute({
      projectKey: "alpha",
      actor: "human:owner",
      body: "冒充主人发言",
    });
    assert.equal(spoofPost.ok, false);
    assert.equal(spoofPost.error, "ACTOR_SPOOFING_DENIED");

    // 3b. Non-owner peer calling HTTP write route -> 403
    http.setPeer({ principal: { kind: "guest" } });
    const deniedWrite = await http.request("POST", "/projects", { key: "hack", name: "Hack", type: "code" });
    assert.equal(deniedWrite.status, 403, "Non-owner write route must return HTTP 403");
    const deniedReloc = await http.request("POST", "/storage/relocate/start", {
      kind: "corpus",
      targetPath: outsideDir,
    });
    assert.equal(deniedReloc.status, 403, "Non-owner storage relocation must return HTTP 403");

    // 3c. ExternalExecutorRunner security invariants
    // (i) Outbound webhook with omitted verifiedHumanOwner MUST fail closed (HUMAN_GATE_REQUIRED)
    const whExec = handle.engine.upsertExecutor(
      {
        kind: "channel_webhook",
        name: "T9 Outbound Hook",
        command: "https://open.feishu.cn/open-apis/bot/v2/hook/t9test",
        cwdPolicy: "readonly",
        capabilityTier: "remote",
        enabled: true,
      },
      "owner",
    );
    assert.equal(whExec.ok, true);
    const noVerifiedHuman = await handle.executorRunner.dispatch({
      executorId: whExec.data.executorId,
      actorKind: "human",
      actorId: "owner",
      humanConfirmed: true,
      // intentionally omit verifiedHumanOwner!
      dryRun: true,
    });
    assert.equal(noVerifiedHuman.ok, false);
    assert.equal(noVerifiedHuman.code, "HUMAN_GATE_REQUIRED", "Omitted verifiedHumanOwner must NEVER bypass Layer 5/6 human gate");

    // (ii) cwdPolicy=project_root rejects directory outside registered project root
    const projExec = handle.engine.upsertExecutor(
      {
        kind: "cli_custom",
        name: "T9 Project Scoped Exec",
        command: "node",
        args: ["--version"],
        cwdPolicy: "project_root",
        capabilityTier: "local",
        enabled: true,
      },
      "owner",
    );
    assert.equal(projExec.ok, true, `projExec upsert failed: ${projExec.code} ${projExec.message}`);
    const outOfRoot = await handle.executorRunner.dispatch({
      executorId: projExec.data.executorId,
      actorKind: "human",
      actorId: "owner",
      verifiedHumanOwner: true,
      cwd: outsideDir,
      dryRun: true,
    });
    assert.equal(outOfRoot.ok, false);
    assert.equal(outOfRoot.code, "CWD_OUT_OF_PROJECT_ROOT", "Outside cwd must be rejected under cwd_policy=project_root");

    // (iii) cwdPolicy=readonly rejects two-argument write/approval flags
    const roExec = handle.engine.upsertExecutor(
      {
        kind: "cli_custom",
        name: "T9 Readonly Exec",
        command: "node",
        args: ["--version"],
        cwdPolicy: "readonly",
        capabilityTier: "local",
        enabled: true,
      },
      "owner",
    );
    assert.equal(roExec.ok, true, `roExec upsert failed: ${roExec.code} ${roExec.message}`);
    const twoArgSandbox = await handle.executorRunner.dispatch({
      executorId: roExec.data.executorId,
      actorKind: "human",
      actorId: "owner",
      verifiedHumanOwner: true,
      extraArgs: ["--sandbox", "danger-full-access"],
      dryRun: true,
    });
    assert.equal(twoArgSandbox.ok, false);
    assert.equal(twoArgSandbox.code, "READONLY_POLICY_VIOLATION");

    const twoArgApproval = await handle.executorRunner.dispatch({
      executorId: roExec.data.executorId,
      actorKind: "human",
      actorId: "owner",
      verifiedHumanOwner: true,
      extraArgs: ["--approval-mode", "yolo"],
      dryRun: true,
    });
    assert.equal(twoArgApproval.ok, false);
    assert.equal(twoArgApproval.code, "READONLY_POLICY_VIOLATION");
  } finally {
    await http.close();
    await handle.disposeAsync();
    safeRm(baseTmp);
  }
});

// ============================================================================
// T10 · Tiered Online Backup (Fast vs Full) + Doctor Enhanced Check & Mutation Self-Proof
// ============================================================================
await test("T10. Tiered online backup (fast vs full) + Doctor FTS5 check with live corruption mutation self-proof", async () => {
  const dir = makeTempDir("t10-backup-doctor");
  const handle = applyForTest(
    { webServer: { register: () => () => {} } },
    { dataDir: dir, corpusPreferDirect: true },
  );
  try {
    // Seed 1 cold session + 1 hot session so backup has a sealed volume summary and Doctor checks live FTS5
    const old210d = isoDaysAgo(210);
    const pSeed = handle.corpusIngestClient.enqueueLive({
      turns: [
        {
          session: { host: "dsh", sessionId: "sess-t10-cold", title: "T10冷卷", startedAt: old210d, lastEventAt: old210d },
          segments: [
            { host: "dsh", sessionId: "sess-t10-cold", loc: "seq=1", role: "user", occurredAt: old210d, text: "T10 冷卷备份摘要校验", recordKind: "dialogue" },
          ],
        },
        {
          session: { host: "dsh", sessionId: "sess-t10-hot", title: "T10热库", startedAt: isoDaysAgo(0), lastEventAt: isoDaysAgo(0) },
          segments: [
            { host: "dsh", sessionId: "sess-t10-hot", loc: "seq=1", role: "user", occurredAt: isoDaysAgo(0), text: "T10 热库体检与变异自证基线", recordKind: "dialogue" },
          ],
        },
      ],
    });
    await handle.corpusIngestClient.flushNow();
    await pSeed;

    const roll = await handle.corpusIngestClient.rollColdVolume(undefined, { force: false });
    assert.equal(roll.rolled, true);

    // 1. Fast backup (`includeCorpus: false`) -> skips corpus.sqlite & attaches cold volume summary
    const fastBkp = await handle.engine.runBackup("owner", { includeCorpus: false });
    assert.equal(fastBkp.ok, true);
    assert.equal(fastBkp.data.mode, "fast");
    assert.equal(fastBkp.data.includeCorpus, false);
    assert.deepEqual(fastBkp.data.skippedDatabases, ["corpus.sqlite"]);
    const fastNames = fastBkp.data.files.map((f) => f.name).sort();
    assert.deepEqual(fastNames, ["control.sqlite", "memory.sqlite"]);
    assert.equal(existsSync(join(fastBkp.data.backupDir, "corpus.sqlite")), false);
    assert.ok(
      Array.isArray(fastBkp.data.corpusVolumesSummary)
        && fastBkp.data.corpusVolumesSummary.some((v) => v.volumeId === roll.volume.volumeId && v.sha256 === roll.volume.sha256),
      "Fast backup manifest must carry sealed cold volume summary",
    );

    // 2. Full backup (`includeCorpus: true`) -> includes all 3 DBs with valid SHA-256 & integrity_check=ok
    await new Promise((r) => setTimeout(r, 15)); // ensure distinct ms timestamp backupId
    const fullBkp = await handle.engine.runBackup("owner", { includeCorpus: true });
    assert.equal(fullBkp.ok, true);
    assert.equal(fullBkp.data.mode, "full");
    assert.equal(fullBkp.data.includeCorpus, true);
    const fullNames = fullBkp.data.files.map((f) => f.name).sort();
    assert.deepEqual(fullNames, ["control.sqlite", "corpus.sqlite", "memory.sqlite"]);
    for (const f of fullBkp.data.files) {
      const fullPath = join(fullBkp.data.backupDir, f.name);
      assert.equal(sha256File(fullPath), f.sha256);
      const dbCheck = openSqlite(fullPath, { readOnly: true });
      try {
        const ic = dbCheck.prepare("PRAGMA integrity_check").get();
        assert.equal(Object.values(ic)[0], "ok");
      } finally {
        dbCheck.close();
      }
    }

    // 3. Doctor healthy baseline -> ok === true & corpusFtsIntegrity ok
    const docHealthy = handle.engine.runDoctor({ verifyEventChain: true });
    assert.equal(docHealthy.ok, true);
    assert.equal(docHealthy.data.ok, true, `Healthy Doctor unexpectedly red: ${JSON.stringify(docHealthy.data.notes)}`);
    assert.ok(docHealthy.data.notes.some((n) => n.includes("corpusFtsIntegrity: ok")));

    // 4. MUTATION SELF-PROOF: deliberately corrupt FTS5 docsize parity -> Doctor MUST turn RED loudly!
    const rwCorpus = openSqlite(join(dir, "corpus.sqlite"));
    try {
      rwCorpus.exec("INSERT INTO corpus_segment_fts(rowid, fts_tokens) VALUES (999999, 'corrupted orphan fts token')");
    } finally {
      rwCorpus.close();
    }

    const ftsCheck = handle.engine.checkCorpusFtsIntegrity();
    assert.equal(ftsCheck.ok, true);
    assert.equal(ftsCheck.data.ok, false, "Corrupted FTS5 must fail checkCorpusFtsIntegrity()");
    assert.notEqual(ftsCheck.data.delta, 0);

    const docCorrupted = handle.engine.runDoctor({ verifyEventChain: true });
    assert.equal(docCorrupted.ok, true);
    assert.equal(docCorrupted.data.ok, false, "Doctor MUST turn RED (ok=false) when FTS5 index is corrupted!");
    assert.ok(
      docCorrupted.data.notes.some((n) => n.includes("FTS5 drift detected")),
      `Expected FTS5 drift note, got: ${JSON.stringify(docCorrupted.data.notes)}`,
    );
  } finally {
    await handle.disposeAsync();
    safeRm(dir);
  }
});

// ============================================================================
// T11 · FTS5 Same-(host,session_id,loc,part) Text Rewrite Re-ingest
// ============================================================================
await test("T11. FTS5 same-loc text rewrite re-ingest: 5 consecutive rewrites keep MATCH + docsize exact", async () => {
  const dir = makeTempDir("t11-fts-rewrite");
  const client = new CorpusIngestClient({
    corpusRoot: dir,
    preferDirect: false,
    liveFlushIntervalMs: 0,
  });
  try {
    await client.whenReady();
    assert.equal(client.getStatus().mode, "worker");
    const session = {
      host: "dsh",
      sessionId: "sess-t11-rewrite",
      title: "T11 文本改写重收录",
      privacyTier: "project_shared",
    };
    const segment = (text) => ({
      host: "dsh",
      sessionId: "sess-t11-rewrite",
      loc: "seq=7",
      part: 0,
      role: "user",
      occurredAt: isoDaysAgo(0),
      text,
      recordKind: "dialogue",
    });
    const seedToken = "初版星槎密语";
    const seedPromise = client.enqueueLive({ session, segments: [segment(`重写基线：${seedToken}`)] });
    await client.flushNow();
    await seedPromise;

    const roDb = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const storeRo = new CorpusV3Store({ corpusRoot: dir, db: roDb, readOnly: true });
      const q = (phrase) => ftsTerms(tokenize(phrase)).map((t) => `"${t}"`).join(" AND ");
      const hits = (phrase) =>
        roDb.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?").all(q(phrase));

      assert.equal(hits(seedToken).length, 1);
      assert.equal(storeRo.checkFtsIntegrity().delta, 0);

      let previousToken = seedToken;
      const rewriteVersions = ["二稿玄枢密语", "三稿澜川密语", "四稿碧霄密语", "五稿霆霄密语", "六稿青崖密语"];
      for (const token of rewriteVersions) {
        const rewritePromise = client.enqueueLive({ session, segments: [segment(`重写文本：${token}`)] });
        await client.flushNow();
        await rewritePromise;

        assert.equal(hits(token).length, 1, `rewritten token "${token}" must be indexed exactly once`);
        assert.equal(hits(previousToken).length, 0, `stale token "${previousToken}" must be deleted`);
        const integrity = storeRo.checkFtsIntegrity();
        assert.equal(integrity.ftsDocsizeRows, 1, "exactly one indexed dialogue row must remain");
        assert.equal(integrity.delta, 0, integrity.detail);
        assert.equal(integrity.ok, true, integrity.detail);
        const currentRow = roDb.prepare("SELECT text FROM corpus_segment WHERE loc = 'seq=7' LIMIT 1").get();
        assert.ok(String(currentRow?.text ?? "").includes(token), "source text must be rewritten too");
        previousToken = token;
      }
    } finally {
      roDb.close();
    }
  } finally {
    await client.dispose();
    safeRm(dir);
  }
});

// ============================================================================
// T12 · FTS5 Shadowed Flip-Flop With Simultaneous Token Changes
// ============================================================================
await test("T12. FTS5 shadowed flip-flop (0->1, 1->0, 0->1->0) with simultaneous token changes stays exact", async () => {
  const dir = makeTempDir("t12-fts-shadow");
  const client = new CorpusIngestClient({
    corpusRoot: dir,
    preferDirect: false,
    liveFlushIntervalMs: 0,
  });
  try {
    await client.whenReady();
    const session = {
      host: "dsh",
      sessionId: "sess-t12-shadow",
      title: "T12 阴影翻转",
      privacyTier: "project_shared",
    };
    const dialogue = (text, shadowed = false) => ({
      host: "dsh",
      sessionId: "sess-t12-shadow",
      loc: "seq=1",
      part: 0,
      role: "user",
      occurredAt: isoDaysAgo(0),
      text,
      recordKind: "dialogue",
      shadowed,
    });
    const tokenA = "翻转甲辰密语";
    const seedPromise = client.enqueueLive({
      session,
      segments: [
        dialogue(`阴影翻转基线：${tokenA}`),
        {
          host: "dsh",
          sessionId: "sess-t12-shadow",
          loc: "seq=2",
          role: "tool",
          occurredAt: isoDaysAgo(0, 1),
          text: "[tool:bash] status=ok | result=非对话段永不进 FTS",
          recordKind: "tool_summary",
          toolName: "bash",
          toolStatus: "ok",
        },
      ],
    });
    await client.flushNow();
    await seedPromise;

    const roDb = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const storeRo = new CorpusV3Store({ corpusRoot: dir, db: roDb, readOnly: true });
      const q = (phrase) => ftsTerms(tokenize(phrase)).map((t) => `"${t}"`).join(" AND ");
      const hits = (phrase) =>
        roDb.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?").all(q(phrase));
      const assertClean = (label) => {
        const integrity = storeRo.checkFtsIntegrity();
        assert.equal(integrity.delta, 0, `${label}: ${integrity.detail}`);
        assert.equal(integrity.ok, true, `${label}: ${integrity.detail}`);
      };
      assert.equal(hits(tokenA).length, 1);
      assertClean("baseline");

      // 0 -> 1, token unchanged: must vanish from FTS and docsize
      await client.markSessionShadowed("dsh", "sess-t12-shadow", ["seq=1"]);
      assert.equal(hits(tokenA).length, 0, "shadowed=1 must remove tokens");
      assert.equal(storeRo.checkFtsIntegrity().ftsDocsizeRows, 0);
      assertClean("0->1");

      // 1 -> 0 while the token changes in the same UPDATE: new token appears, old stays gone
      const tokenB = "翻转乙巳密语";
      const unshadowPromise = client.enqueueLive({ session, segments: [dialogue(`阴影恢复：${tokenB}`, false)] });
      await client.flushNow();
      await unshadowPromise;
      assert.equal(hits(tokenB).length, 1, "1->0 + token change must index the new token");
      assert.equal(hits(tokenA).length, 0, "old token must not resurrect");
      assertClean("1->0 + token B");

      // 0 -> 1 while the token changes: insert must be skipped, delete must still run
      const tokenC = "翻转丙午密语";
      const hidePromise = client.enqueueLive({ session, segments: [dialogue(`隐藏并改词：${tokenC}`, true)] });
      await client.flushNow();
      await hidePromise;
      assert.equal(hits(tokenC).length, 0, "0->1 + token change must not index token C");
      assert.equal(hits(tokenB).length, 0);
      assert.equal(storeRo.checkFtsIntegrity().ftsDocsizeRows, 0);
      assertClean("0->1 + token C");

      // 1 -> 0 with token D: restore
      const tokenD = "翻转丁未密语";
      const restorePromise = client.enqueueLive({ session, segments: [dialogue(`再次恢复：${tokenD}`, false)] });
      await client.flushNow();
      await restorePromise;
      assert.equal(hits(tokenD).length, 1);
      assertClean("1->0 + token D");

      // 0 -> 0 while the token changes (visible row text rewrite): the delete MUST run before
      // the insert — with the old split-trigger layout this exact step zeroed `_docsize`.
      const tokenE = "翻转戊申密语";
      const rewriteVisiblePromise = client.enqueueLive({
        session,
        segments: [dialogue(`可见行改写：${tokenE}`, false)],
      });
      await client.flushNow();
      await rewriteVisiblePromise;
      assert.equal(hits(tokenE).length, 1, "0->0 token rewrite must index the new token");
      assert.equal(hits(tokenD).length, 0, "0->0 token rewrite must delete the old token");
      assert.equal(storeRo.checkFtsIntegrity().ftsDocsizeRows, 1);
      assertClean("0->0 + token E");

      // Non-dialogue rows never enter FTS5, even when their shadowed flag flips
      await client.markSessionShadowed("dsh", "sess-t12-shadow", ["seq=2"]);
      assert.equal(hits(tokenE).length, 1);
      assert.equal(storeRo.checkFtsIntegrity().ftsDocsizeRows, 1);
      assertClean("tool_summary shadow flip");
    } finally {
      roDb.close();
    }
  } finally {
    await client.dispose();
    safeRm(dir);
  }
});

// ============================================================================
// T13 · FTS5 Corruption Self-Healing (`repairFts`)
// ============================================================================
await test("T13. FTS5 corruption self-healing: delete-all damage -> loud drift -> repairFts() -> searchable", async () => {
  const dir = makeTempDir("t13-fts-repair");
  const client = new CorpusIngestClient({
    corpusRoot: dir,
    preferDirect: false,
    liveFlushIntervalMs: 0,
  });
  try {
    await client.whenReady();
    const session = {
      host: "dsh",
      sessionId: "sess-t13-repair",
      title: "T13 FTS 自愈",
      privacyTier: "project_shared",
    };
    const tokenOne = "自愈金乌密语";
    const tokenTwo = "自愈玉兔密语";
    const seedPromise = client.enqueueLive({
      session,
      segments: [
        { host: "dsh", sessionId: "sess-t13-repair", loc: "seq=1", role: "user", occurredAt: isoDaysAgo(0), text: `自愈基线一：${tokenOne}`, recordKind: "dialogue" },
        { host: "dsh", sessionId: "sess-t13-repair", loc: "seq=2", role: "assistant", occurredAt: isoDaysAgo(0, 1), text: `自愈基线二：${tokenTwo}`, recordKind: "dialogue" },
      ],
    });
    await client.flushNow();
    await seedPromise;

    const q = (phrase) => ftsTerms(tokenize(phrase)).map((t) => `"${t}"`).join(" AND ");
    const corpusDbPath = join(dir, "corpus.sqlite");

    const healthyRo = openSqlite(corpusDbPath, { readOnly: true });
    try {
      const storeHealthy = new CorpusV3Store({ corpusRoot: dir, db: healthyRo, readOnly: true });
      const healthy = storeHealthy.checkFtsIntegrity();
      assert.equal(healthy.ok, true, healthy.detail);
      assert.equal(healthy.ftsDocsizeRows, 2);
    } finally {
      healthyRo.close();
    }

    // Damage the inverted index behind the store's back (same shape as the blind-review blow-up).
    const damageDb = openSqlite(corpusDbPath);
    try {
      damageDb.exec("INSERT INTO corpus_segment_fts (corpus_segment_fts) VALUES ('delete-all')");
    } finally {
      damageDb.close();
    }

    const damagedRo = openSqlite(corpusDbPath, { readOnly: true });
    let damaged;
    try {
      const storeDamaged = new CorpusV3Store({ corpusRoot: dir, db: damagedRo, readOnly: true });
      damaged = storeDamaged.checkFtsIntegrity();
      assert.equal(
        damagedRo.prepare("SELECT COUNT(*) AS n FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?").get(q(tokenOne)).n,
        0,
        "damaged index must return zero hits",
      );
    } finally {
      damagedRo.close();
    }
    assert.equal(damaged.ok, false, "corrupted FTS5 MUST fail loudly (ok=false)");
    assert.notEqual(damaged.delta, 0, "corrupted FTS5 MUST report a non-zero delta");
    assert.ok(damaged.detail.includes("FTS5 drift detected"), `expected loud drift note, got: ${damaged.detail}`);

    const repairDb = openSqlite(corpusDbPath);
    try {
      const storeRw = new CorpusV3Store({ corpusRoot: dir, db: repairDb, readOnly: false });
      const repair = storeRw.repairFts();
      assert.equal(repair.ok, true, `repairFts must converge to clean: ${repair.detail}`);
      assert.equal(repair.repaired, true);
      assert.equal(repair.method, "delete-all-insert");
      assert.equal(repair.ftsDocsizeRows, 2);
      assert.equal(repair.delta, 0);

      assert.equal(
        repairDb.prepare("SELECT COUNT(*) AS n FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?").get(q(tokenOne)).n,
        1,
        "repaired index must find the original keyword again",
      );
      assert.equal(
        repairDb.prepare("SELECT COUNT(*) AS n FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?").get(q(tokenTwo)).n,
        1,
      );

      const secondRepair = storeRw.repairFts();
      assert.equal(secondRepair.ok, true);
      const afterSecond = storeRw.checkFtsIntegrity();
      assert.equal(afterSecond.ok, true, afterSecond.detail);
      assert.equal(afterSecond.delta, 0);
    } finally {
      repairDb.close();
    }
  } finally {
    await client.dispose();
    safeRm(dir);
  }
});

// ============================================================================
// T14 · Worker Startup Handshake Stress (20 rounds, zero degradation)
// ============================================================================
await test("T14. Worker startup handshake stress: 20 rounds of ready-handshake vs concurrent RO reads, 0 degraded", async () => {
  const ROUNDS = 20;
  const failures = [];
  const degradations = [];

  for (let round = 0; round < ROUNDS; round += 1) {
    const dir = makeTempDir(`t14-worker-${String(round)}`);
    let client = null;
    try {
      client = new CorpusIngestClient({
        corpusRoot: dir,
        preferDirect: false,
        liveFlushIntervalMs: 0,
        logger: {
          warn: (...args) => {
            degradations.push(`round ${String(round)}: ${args.map((a) => String(a)).join(" ")}`);
          },
        },
      });

      // Race a read-only health probe against the worker's WAL init (the historical ~25% failure).
      const readProbe = (async () => {
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          try {
            if (existsSync(join(dir, "corpus.sqlite"))) {
              const ro = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
              try {
                ro.prepare("SELECT COUNT(*) AS n FROM corpus_meta").get();
                return true;
              } finally {
                ro.close();
              }
            }
          } catch {
            // keep racing while the worker creates/migrates corpus.sqlite
          }
          await new Promise((r) => setTimeout(r, 2));
        }
        return false;
      })();

      let readyError = null;
      try {
        await client.whenReady();
      } catch (err) {
        readyError = err;
      }
      const readOk = await readProbe;
      if (readyError) {
        failures.push(`round ${String(round)}: ${readyError.message}`);
        continue;
      }

      assert.equal(
        client.getStatus().mode,
        "worker",
        `round ${String(round)} degraded instead of using the worker: ${degradations.join(" | ")}`,
      );
      assert.equal(readOk, true, `round ${String(round)} concurrent read-only probe failed`);
      assert.ok(
        typeof client.getStatus().workerThreadId === "number" && client.getStatus().workerThreadId > 0,
        `round ${String(round)} must expose a real worker thread id`,
      );

      const pong = await client.ping();
      assert.equal(pong.ok, true, `round ${String(round)} ping failed`);

      const writePromise = client.enqueueLive({
        session: {
          host: "dsh",
          sessionId: `sess-t14-${String(round)}`,
          title: `T14 握手压测 ${String(round)}`,
          privacyTier: "project_shared",
        },
        segments: [
          {
            host: "dsh",
            sessionId: `sess-t14-${String(round)}`,
            loc: "seq=1",
            role: "user",
            occurredAt: isoDaysAgo(0),
            text: `握手压测第 ${String(round)} 轮写入正文`,
            recordKind: "dialogue",
          },
        ],
      });
      await client.flushNow();
      await writePromise;

      const verifyRo = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
      try {
        assert.equal(
          Number(verifyRo.prepare("SELECT COUNT(*) AS n FROM corpus_segment").get().n),
          1,
          `round ${String(round)} write did not land`,
        );
      } finally {
        verifyRo.close();
      }

      await client.dispose();
      client = null;
    } finally {
      if (client) {
        try {
          await client.dispose();
        } catch {
          // ignore dispose failure after a failed round
        }
      }
      safeRm(dir);
    }
  }

  assert.deepEqual(failures, [], `handshake failures: ${failures.join(" | ")}`);
  assert.equal(degradations.length, 0, `worker handshake degraded to direct: ${degradations.join(" | ")}`);
  const combined = [...failures, ...degradations].join(" | ");
  assert.equal(
    /CORPUS_WORKER_INIT_FAILED|database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(combined),
    false,
    `init-failure / lock signature leaked: ${combined}`,
  );

  // Handshake failure must degrade transparently (logger.warn + direct mode), never throw.
  const fallbackDir = makeTempDir("t14-fallback");
  const bogusWorker = join(fallbackDir, "bogus-worker.mjs");
  writeFileSync(bogusWorker, "// worker exits without ever posting the __ready__ frame\nprocess.exit(0);\n", "utf8");
  const fallbackWarns = [];
  const fallbackClient = new CorpusIngestClient({
    corpusRoot: join(fallbackDir, "corpus"),
    preferDirect: false,
    workerScriptPath: bogusWorker,
    workerReadyTimeoutMs: 2000,
    logger: { warn: (...args) => fallbackWarns.push(args.map((a) => String(a)).join(" ")) },
  });
  try {
    await fallbackClient.whenReady();
    assert.equal(fallbackClient.getStatus().mode, "direct", "failed handshake must degrade to direct mode");
    assert.ok(
      fallbackWarns.some((w) => w.includes("handshake failed")),
      `expected a degradation warning, got: ${fallbackWarns.join(" | ")}`,
    );
    const fallbackPong = await fallbackClient.ping();
    assert.equal(fallbackPong.ok, true, "degraded direct backend must stay usable");
  } finally {
    await fallbackClient.dispose();
    safeRm(fallbackDir);
  }

  // dispose() racing an in-flight handshake must terminate the worker instead of leaking it.
  const raceDir = makeTempDir("t14-dispose-race");
  const raceClient = new CorpusIngestClient({ corpusRoot: raceDir, preferDirect: false });
  await raceClient.dispose();
  assert.equal(raceClient.getStatus().disposed, true);
  assert.equal(raceClient.getStatus().mode, "closed");
  assert.equal(raceClient.getStatus().workerThreadId, null, "worker handle must be released on dispose");
  safeRm(raceDir);
});

// ============================================================================
// T15 · Quiesce/Dispose DURING an in-flight handshake must drain, never drop (N1)
// ============================================================================
await test("T15. pauseAndCloseForRelocation()/dispose() during an in-flight handshake drain every queued batch", async () => {
  const ROUNDS = 5;
  const BATCHES = 3;
  const failures = [];

  for (let round = 0; round < ROUNDS; round += 1) {
    for (const op of ["pause", "dispose"]) {
      const dir = makeTempDir(`t15-${op}-${String(round)}`);
      const sid = `sess-t15-${op}-${String(round)}`;
      let client = null;
      try {
        client = new CorpusIngestClient({
          corpusRoot: dir,
          preferDirect: false,
          // Long debounce: the batches below must still be queued when the quiesce/dispose runs.
          liveFlushIntervalMs: 5000,
        });

        // Queue real batches and DELIBERATELY do not wait for readiness: the constructor starts
        // the `__ready__` handshake synchronously, so `mode` is still "starting" right here.
        const pending = [];
        for (let i = 0; i < BATCHES; i += 1) {
          pending.push(
            client
              .enqueueLive({
                session: {
                  host: "dsh",
                  sessionId: sid,
                  title: `T15 ${op} ${String(round)}`,
                  privacyTier: "project_shared",
                },
                segments: [
                  {
                    host: "dsh",
                    sessionId: sid,
                    loc: `seq=${String(i + 1)}`,
                    role: "user",
                    occurredAt: isoDaysAgo(0, i),
                    text: `T15 握手竞态第 ${String(round)} 轮第 ${String(i + 1)} 批正文`,
                    recordKind: "dialogue",
                  },
                ],
              })
              .then(
                (result) => ({ ok: true, result }),
                (err) => ({ ok: false, message: err instanceof Error ? err.message : String(err) }),
              ),
          );
        }
        assert.equal(
          client.getStatus().mode,
          "starting",
          `round ${String(round)} ${op}: handshake already settled, the race window was missed`,
        );

        if (op === "pause") {
          // Concurrent + repeated quiesce calls must be idempotent (one drain, one terminate).
          await Promise.all([client.pauseAndCloseForRelocation(), client.pauseAndCloseForRelocation()]);
          await client.pauseAndCloseForRelocation();
          assert.equal(client.getStatus().mode, "closed", `round ${String(round)} pause: backend must be closed`);
          assert.equal(client.getStatus().paused, true, `round ${String(round)} pause: client must report paused`);
        } else {
          await Promise.all([client.dispose(), client.dispose()]);
          await client.dispose();
          assert.equal(client.getStatus().disposed, true, `round ${String(round)} dispose: client must report disposed`);
        }

        const results = await Promise.all(pending);
        const rejected = results.filter((r) => !r.ok);
        assert.equal(
          rejected.length,
          0,
          `round ${String(round)} ${op}: queued batch rejected (data loss): ${rejected
            .map((r) => r.message)
            .join(" | ")}`,
        );
        const messages = results.flatMap((r) => (r.ok ? r.result.errors : [r.message]));
        assert.equal(
          messages.some((m) => /CORPUS_WORKER_UNAVAILABLE/.test(String(m))),
          false,
          `round ${String(round)} ${op}: CORPUS_WORKER_UNAVAILABLE leaked into a drained batch: ${messages.join(" | ")}`,
        );
        assert.deepEqual(messages, [], `round ${String(round)} ${op}: ingest reported errors: ${messages.join(" | ")}`);

        // Real persistence proof: every queued segment must be on disk, not silently dropped.
        const ro = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
        let landed;
        try {
          landed = Number(
            ro
              .prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE host = ? AND session_id = ?")
              .get("dsh", sid).n,
          );
        } finally {
          ro.close();
        }
        assert.equal(
          landed,
          BATCHES,
          `round ${String(round)} ${op}: expected ${String(BATCHES)} persisted segments, found ${String(landed)}`,
        );

        if (op === "pause") {
          await client.dispose();
        }
      } catch (err) {
        failures.push(`round ${String(round)} ${op}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (client) {
          try {
            await client.dispose();
          } catch {
            // ignore cleanup failure after a failed round
          }
        }
        safeRm(dir);
      }
    }
  }

  assert.deepEqual(failures, [], `quiesce/dispose handshake-race failures:\n${failures.join("\n")}`);
});

// ============================================================================
// T16 · Handshake-timeout degradation must await the old worker's exit (N2)
// ============================================================================
await test("T16. Handshake-timeout fallback awaits the old worker exit & records the degrade reason", async () => {
  const dir = makeTempDir("t16-degrade");
  const workerPath = join(dir, "hold-worker.mjs");
  const heartbeatPath = join(dir, "worker-heartbeat.log");
  // A doomed worker that opens/holds `corpus.sqlite` (WAL), never posts `__ready__`, and leaves a
  // heartbeat behind: on Windows its file handles must be gone before direct opens the same DB.
  writeFileSync(
    workerPath,
    [
      'import { DatabaseSync } from "node:sqlite";',
      'import { appendFileSync } from "node:fs";',
      'import { workerData } from "node:worker_threads";',
      "const root = workerData.corpusRoot;",
      'const db = new DatabaseSync(root + "/corpus.sqlite");',
      'db.exec("PRAGMA journal_mode=WAL;");',
      'db.exec("CREATE TABLE IF NOT EXISTS n2_hold(x INTEGER);");',
      'setInterval(() => { try { appendFileSync(root + "/worker-heartbeat.log", "."); } catch {} }, 5);',
      "await new Promise(() => {});",
      "",
    ].join("\n"),
    "utf8",
  );

  const warns = [];
  const client = new CorpusIngestClient({
    corpusRoot: dir,
    preferDirect: false,
    workerScriptPath: workerPath,
    workerReadyTimeoutMs: 1000,
    logger: { warn: (...args) => warns.push(args.map((a) => String(a)).join(" ")) },
  });
  try {
    await client.whenReady();
    const status = client.getStatus();
    assert.equal(status.mode, "direct", "timed-out handshake must degrade to the direct writer");
    assert.equal(status.workerThreadId, null, "the doomed worker must be released before direct opens");
    assert.match(
      String(status.degradeReason),
      /worker_handshake_failed: ready handshake timed out/,
      `expected an observable degrade reason, got: ${String(status.degradeReason)}`,
    );
    assert.ok(
      warns.some((w) => w.includes("handshake failed")),
      `expected a degradation warning, got: ${warns.join(" | ")}`,
    );

    // The old worker heartbeats every 5ms; once direct is usable its thread must be gone.
    const beatsAtReady = statSync(heartbeatPath).size;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      statSync(heartbeatPath).size,
      beatsAtReady,
      "the old worker was still alive after the direct fallback became ready (N2 handle race)",
    );

    // The direct writer must be fully usable on the very file the old worker had open.
    const pong = await client.ping();
    assert.equal(pong.ok, true, "degraded direct backend must stay usable");
    const writeRes = client.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t16-degraded",
        title: "T16 降级直写",
        privacyTier: "project_shared",
      },
      segments: [
        {
          host: "dsh",
          sessionId: "sess-t16-degraded",
          loc: "seq=1",
          role: "user",
          occurredAt: isoDaysAgo(0),
          text: "T16 降级后直写正文",
          recordKind: "dialogue",
        },
      ],
    });
    await client.flushNow();
    await writeRes;
    const ro = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      assert.equal(
        Number(ro.prepare("SELECT COUNT(*) AS n FROM corpus_segment").get().n),
        1,
        "degraded direct writer did not persist the batch",
      );
    } finally {
      ro.close();
    }
  } finally {
    await client.dispose();
    safeRm(dir);
  }
});

// ============================================================================
// T17 · v2.5.1 Doctor & FTS Sample Seek Performance Regression Locks
// ============================================================================
await test("T17. v2.5.1 regression locks: probeFtsSamples EXPLAIN QUERY PLAN + GET /doctor?verifyChain=0&fast=1 vs deep", async () => {
  const dir = makeTempDir("t17-v251-perf-locks");
  const handle = applyForTest(
    { webServer: { register: () => () => {} } },
    {
      dataDir: dir,
      corpusPreferDirect: true,
      allowUnauthenticatedLocalOwner: true,
    },
  );
  const http = await startPanelHttpServer(handle.panelHandler);
  try {
    // Seed 30 dialogue rows across a session so SQLite optimizer has realistic stats on all indexes
    const seedSegments = [];
    for (let i = 1; i <= 30; i += 1) {
      seedSegments.push({
        host: "dsh",
        sessionId: "sess-t17-perf",
        loc: `seq=${String(i)}`,
        part: 0,
        role: i % 2 === 1 ? "user" : "assistant",
        occurredAt: isoDaysAgo(0, i),
        text: `第 ${String(i)} 条回归防线验证语料 银河索引计划校验`,
        recordKind: "dialogue",
      });
    }
    const ingestPromise = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "sess-t17-perf",
        title: "T17 索引计划与快速体检回归防线",
        privacyTier: "project_shared",
      },
      segments: seedSegments,
    });
    await handle.corpusIngestClient.flushNow();
    await ingestPromise;

    // 1. SQL Query Plan anti-regression lock: MUST use INTEGER PRIMARY KEY, NEVER TEMP B-TREE or ix_cseg_kind_time
    const seekSql = CorpusV3Store.FTS_SAMPLE_SEEK_SQL;
    assert.equal(typeof seekSql, "string");
    assert.ok(seekSql.includes("+record_kind"), "FTS_SAMPLE_SEEK_SQL must unary-guard +record_kind");
    assert.ok(seekSql.includes("+shadowed"), "FTS_SAMPLE_SEEK_SQL must unary-guard +shadowed");

    const roCorpus = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const planRows = roCorpus.prepare(`EXPLAIN QUERY PLAN ${seekSql}`).all(1);
      const planText = planRows
        .map((r) => String(r.detail ?? Object.values(r).join(" ")))
        .join(" | ");
      assert.match(
        planText,
        /INTEGER PRIMARY KEY/i,
        `probeFtsSamples seek SQL must hit INTEGER PRIMARY KEY, got plan: ${planText}`,
      );
      assert.doesNotMatch(
        planText,
        /TEMP B-TREE/i,
        `probeFtsSamples seek SQL must NOT build a TEMP B-TREE, got plan: ${planText}`,
      );
      assert.doesNotMatch(
        planText,
        /ix_cseg_kind_time/i,
        `probeFtsSamples seek SQL must NOT choose ix_cseg_kind_time, got plan: ${planText}`,
      );

      // Quick probe check on healthy store
      const storeRo = new CorpusV3Store({ corpusRoot: dir, db: roCorpus, readOnly: true });
      const quickFts = storeRo.checkFtsIntegrity({ quick: true });
      assert.equal(quickFts.ok, true, `Quick FTS probe must pass on healthy DB: ${quickFts.detail}`);
      assert.match(quickFts.detail, /quick probe/i);
      assert.ok(quickFts.sampledRows >= 1 && quickFts.sampledRows <= 5);
    } finally {
      roCorpus.close();
    }

    // 2. HTTP GET /superfish/api/doctor?verifyChain=0&fast=1 (lightweight + 15s TTL cache)
    const fastRes1 = await http.request("GET", "/doctor?verifyChain=0&fast=1");
    assert.equal(fastRes1.status, 200);
    assert.equal(fastRes1.json.ok, true);
    assert.equal(fastRes1.json.data.ok, true, `Fast doctor failed: ${JSON.stringify(fastRes1.json.data.notes)}`);
    assert.equal(fastRes1.json.data.databases.control.ok, true);
    assert.equal(fastRes1.json.data.databases.memory.ok, true);
    assert.equal(fastRes1.json.data.databases.corpus.ok, true);
    assert.equal(fastRes1.json.data.hashCaliber.ok, true);
    assert.ok(
      fastRes1.json.data.notes.some((n) => n.includes("corpusFtsIntegrity: ok") && n.includes("quick probe")),
      `Fast doctor must run quick FTS probe, got notes: ${JSON.stringify(fastRes1.json.data.notes)}`,
    );
    assert.ok(
      fastRes1.json.data.notes.some((n) => n.includes("storageReconcile: deferred (quick_doctor)")),
      `Fast doctor must defer full disk reconciliation, got notes: ${JSON.stringify(fastRes1.json.data.notes)}`,
    );

    // Immediate second fast call reuses the short TTL cache
    const fastRes2 = await http.request("GET", "/doctor?verifyChain=0&fast=1");
    assert.equal(fastRes2.status, 200);
    assert.equal(fastRes2.json.data.checkedAt, fastRes1.json.data.checkedAt);

    // 3. HTTP GET /superfish/api/doctor?verifyChain=0 (deep mode remains full check & bypasses fast cache)
    const deepRes = await http.request("GET", "/doctor?verifyChain=0");
    assert.equal(deepRes.status, 200);
    assert.equal(deepRes.json.ok, true);
    assert.equal(deepRes.json.data.ok, true, `Deep doctor failed: ${JSON.stringify(deepRes.json.data.notes)}`);
    assert.ok(
      deepRes.json.data.notes.some((n) => n.includes("corpusFtsIntegrity: ok") && n.includes("docsize aligned")),
      `Deep doctor must run full docsize parity + 20-sample MATCH check, got notes: ${JSON.stringify(deepRes.json.data.notes)}`,
    );
    assert.ok(
      !deepRes.json.data.notes.some((n) => n.includes("storageReconcile: deferred")),
      `Deep doctor must execute full disk reconciliation, got notes: ${JSON.stringify(deepRes.json.data.notes)}`,
    );
  } finally {
    await http.close();
    await handle.disposeAsync();
    safeRm(dir);
  }
});

await test("T18. v2.7 tiering scheduler: drives fold+roll via the single-writer port, throttles fold, honours quiesce/dispose & never throws", async () => {
  // Pure behavioural test with a fake ingest port: no SQLite, no worker, fast and deterministic.
  // What matters here is that Route A's primitives are now actually *scheduled* rather than
  // reachable only through a human-triggered POST /corpus/tiering.
  const calls = { fold: 0, roll: 0 };
  const foldResult = { cutoffIso: "2026-01-01T00:00:00Z", sessionsUpdated: 1, segmentsDeleted: 2 };
  const rollBelow = { rolled: false, reason: "below_threshold" };
  let rollBehaviour = async () => {
    calls.roll += 1;
    return rollBelow;
  };
  let foldBehaviour = async () => {
    calls.fold += 1;
    return foldResult;
  };
  const fakePort = {
    async foldExpiredToolSummaries() {
      return foldBehaviour();
    },
    async rollColdVolume() {
      return rollBehaviour();
    },
  };
  const summaries = [];
  const sched = new CorpusTieringScheduler(
    {
      ingestClient: fakePort,
      getConfig: () => ({
        hotRetentionDays: 180,
        hotMaxBytes: 1,
        toolSummaryRetentionDays: 90,
        includeReasoning: false,
      }),
      onRoundComplete: (s) => summaries.push(s),
    },
    { enabled: true, initialDelayMs: 0, intervalMs: 60_000, foldIntervalMs: 60_000 },
  );

  // 1. First manual round drives BOTH phases exactly once; a below-threshold roll is not a failure.
  const r1 = await sched.triggerNow();
  assert.equal(calls.fold, 1, "fold must run on the first round");
  assert.equal(calls.roll, 1, "roll must run on the first round");
  assert.equal(r1.skippedReason, null);
  assert.equal(r1.failure, null, `first round must not report a failure: ${r1.failure}`);
  assert.equal(r1.rolled?.rolled, false, "below-threshold roll is a normal no-op");
  assert.equal(summaries.length, 1, "onRoundComplete must fire once per round");

  // 2. Fold is throttled by foldIntervalMs while roll keeps running every round.
  const r2 = await sched.triggerNow();
  assert.equal(calls.fold, 1, "fold must be throttled within foldIntervalMs");
  assert.equal(calls.roll, 2, "roll must still run on every round");
  assert.equal(r2.skippedReason, null);

  // 3. Non-reentrancy: a round that lands while another is in flight is skipped, never queued.
  let releaseGate;
  const gate = new Promise((res) => {
    releaseGate = res;
  });
  rollBehaviour = async () => {
    calls.roll += 1;
    await gate;
    return rollBelow;
  };
  const inFlight = sched.triggerNow();
  // Give the in-flight round a tick to flip `running` before the concurrent attempt.
  await new Promise((res) => setTimeout(res, 20));
  const concurrent = await sched.triggerNow();
  assert.equal(concurrent.skippedReason, "round_in_flight", "concurrent round must be skipped");
  releaseGate();
  await inFlight;

  // 4. A phase failure is surfaced honestly and never thrown out of the scheduler.
  //    Drive the failure through `roll` (which runs on every round) rather than `fold`,
  //    because fold is intentionally throttled and would not re-run here.
  rollBehaviour = async () => {
    calls.roll += 1;
    throw new Error("SYNTHETIC_ROLL_BOOM");
  };
  const r3 = await sched.triggerNow();
  assert.ok(r3.failure?.includes("SYNTHETIC_ROLL_BOOM"), `failure must be recorded, got: ${r3.failure}`);

  // 5. Quiesce for managed-storage relocation stops the scheduler without accepting new rounds.
  const rollCallsBeforePause = calls.roll;
  await sched.pauseForRelocation();
  const rPaused = await sched.triggerNow();
  assert.equal(rPaused.skippedReason, "paused_for_relocation", "paused scheduler must refuse rounds");
  assert.equal(calls.roll, rollCallsBeforePause, "paused scheduler must not touch the writer");

  // 6. Resume restores rounds; dispose is terminal.
  sched.resumeAfterRelocation();
  const rResumed = await sched.triggerNow();
  assert.equal(rResumed.skippedReason, null, "resume must restore rounds");
  await sched.dispose();
  const rDisposed = await sched.triggerNow();
  assert.equal(rDisposed.skippedReason, "disposed", "disposed scheduler must be terminal");
  // Idempotent teardown.
  await sched.dispose();
});

// ============================================================================
// T19 · R-02 Cross-Round DSH scanIncremental Credential Attribution (DB evidence)
// ============================================================================
await test("T19. R-02 two-round DSH scanIncremental: library tool/result after truncation never reaches corpus/FTS", async () => {
  const dir = makeTempDir("t19-r02");
  const handle = applyForTest(
    { webServer: { register: () => () => {} } },
    { dataDir: dir, corpusPreferDirect: true },
  );
  try {
    // Synthetic sentinel only; no real credentials are involved.
    const SENTINEL = "Zx9Qp7Rk4CredentialSentinel";
    const LIB_CALL = "call_r02_library_1";
    const READ_CALL = "call_r02_read_1";
    const PUBLIC_TEXT =
      "公开说明：the token is invalid 与 Basic authentication is required；文档 https://docs.example.org:8443/guide 保持不变。";
    const libArguments = JSON.stringify({ action: "reveal", id: "sfcred://r02-cred-1" });

    // Real DSH rc.4 shapes: assistant/message wraps blocks in data.message.content; tool/call is
    // its own log event; tool/result has data.message.toolCallId + data.message.source.callId
    // and NO top-level toolName. `summary` emulates a flattened/legacy projection that would
    // have leaked through the old unknown_tool path.
    const libraryEvents = [
      {
        seq: 0,
        type: "assistant/message",
        timestamp: isoDaysAgo(0),
        surfaceOp: "append",
        data: {
          turn: 1,
          step: 1,
          message: {
            id: "msg_r02_assistant",
            role: "assistant",
            source: { kind: "model", provider: "synthetic", model: "synthetic" },
            content: [
              { type: "text", text: "I will reveal the project credential." },
              { type: "tool-call", id: LIB_CALL, name: "superfish_project_resource", arguments: libArguments },
            ],
          },
          stream: [],
        },
      },
      {
        seq: 1,
        type: "tool/call",
        timestamp: isoDaysAgo(0, 1),
        data: { turn: 1, step: 1, callId: LIB_CALL, name: "superfish_project_resource", arguments: libArguments },
      },
      {
        seq: 2,
        type: "tool/result",
        timestamp: isoDaysAgo(0, 2),
        surfaceOp: "append",
        data: {
          turn: 1,
          step: 1,
          message: {
            id: "msg_r02_result",
            role: "tool",
            toolCallId: LIB_CALL,
            source: { kind: "tool", callId: LIB_CALL },
            isError: false,
            content: [{ type: "text", text: JSON.stringify({ ok: true, secret: SENTINEL }) }],
          },
          summary: `revealed credential ${SENTINEL}`,
        },
      },
    ];
    const normalEvents = [
      {
        seq: 0,
        type: "tool/call",
        timestamp: isoDaysAgo(0),
        data: { turn: 1, step: 1, callId: READ_CALL, name: "read", arguments: JSON.stringify({ file_path: "README.md" }) },
      },
      {
        seq: 1,
        type: "tool/result",
        timestamp: isoDaysAgo(0, 1),
        surfaceOp: "append",
        data: {
          turn: 1,
          step: 1,
          message: {
            id: "msg_r02_read",
            role: "tool",
            toolCallId: READ_CALL,
            source: { kind: "tool", callId: READ_CALL },
            isError: false,
            content: [{ type: "text", text: "QUARTZ-PUBLIC-README-BODY" }],
          },
        },
      },
    ];
    const dialogueEvents = [
      {
        seq: 0,
        type: "user/message",
        timestamp: isoDaysAgo(0),
        surfaceOp: "append",
        data: {
          id: "msg_r02_public",
          role: "user",
          source: { kind: "user", rpcId: "rpc_r02_public" },
          content: PUBLIC_TEXT,
        },
      },
    ];

    let phase = 1;
    const readCalls = [];
    const persistence = {
      async list() {
        const libCount = phase === 1 ? 2 : 3; // round 1 stops right after the library tool-call
        const readCount = phase === 1 ? 1 : 2; // round 1 stops right after the read tool-call
        return [
          {
            id: "sess-r02-library",
            revision: `rev-r02-${phase}`,
            persistedEventCount: libCount,
            header: { id: "sess-r02-library", title: "R02 library", cwd: dir, persistedEventCount: libCount, createdAt: isoDaysAgo(0) },
          },
          {
            id: "sess-r02-read",
            revision: `rev-r02-${phase}`,
            persistedEventCount: readCount,
            header: { id: "sess-r02-read", title: "R02 read", cwd: dir, persistedEventCount: readCount, createdAt: isoDaysAgo(0) },
          },
          {
            id: "sess-r02-public",
            revision: "rev-r02-1",
            persistedEventCount: 1,
            header: { id: "sess-r02-public", title: "R02 public", cwd: dir, persistedEventCount: 1, createdAt: isoDaysAgo(0) },
          },
        ];
      },
      async open(sessionId) {
        const bySession = {
          "sess-r02-library": libraryEvents,
          "sess-r02-read": normalEvents,
          "sess-r02-public": dialogueEvents,
        };
        const all = bySession[sessionId] ?? [];
        const visible = phase === 1
          ? (sessionId === "sess-r02-library" ? 2 : 1)
          : (sessionId === "sess-r02-library" ? 3 : sessionId === "sess-r02-read" ? 2 : 1);
        return {
          persistedEventCount: visible,
          readEvents(startSeq, endSeq) {
            readCalls.push({ sessionId, phase, startSeq, endSeq });
            const hi = endSeq ?? visible;
            return all.filter((ev) => ev.seq >= startSeq && ev.seq < Math.min(visible, hi));
          },
        };
      },
    };

    const watermarks = new Map();
    const makeCtx = () => ({
      resolveProjectIdByCwd: () => null,
      isAnalystSession: () => false,
      isTombstoned: () => false,
      getWatermark: (host, sid) => watermarks.get(`${host}\0${sid}`) ?? null,
      emitBatch: async (batch) => {
        const pending = handle.corpusIngestClient.enqueueBackfill(batch);
        await handle.corpusIngestClient.flushNow();
        const result = await pending;
        const key = `${batch.session.host}\0${batch.session.sessionId}`;
        const prev = watermarks.get(key);
        watermarks.set(key, {
          host: batch.session.host,
          sessionId: batch.session.sessionId,
          path: batch.source.path,
          format: batch.source.format,
          bytesTotal: batch.source.bytesTotal ?? prev?.bytesTotal ?? 0,
          mtimeNs: batch.source.mtimeNs ?? prev?.mtimeNs ?? "0",
          eventsSeen: batch.source.eventsSeen ?? prev?.eventsSeen ?? 0,
          segmentsKept: (prev?.segmentsKept ?? 0) + batch.segments.length,
          status: batch.source.status ?? "ok",
          sourceKey: batch.source.sourceKey ?? batch.session.sessionId,
          lastSeqSeen: batch.source.lastSeqSeen ?? prev?.lastSeqSeen ?? null,
          lastLineSeen: null,
          lastStepIdx: null,
          revisionToken: batch.source.revisionToken ?? "",
          degradedReason: "",
          firstIngestedAt: prev?.firstIngestedAt ?? isoDaysAgo(0),
          lastIngestedAt: isoDaysAgo(0),
        });
        return result;
      },
      markSessionShadowed: async () => ({ updated: 0 }),
      signal: new AbortController().signal,
      config: { includeReasoning: false, includeToolSummaries: true, maxAgeDays: null, batchSegmentLimit: 32 },
    });

    const round1Adapter = createDefaultHostAdapters({ dsh: { sessionPersistence: persistence } })[0];
    const round1 = await round1Adapter.scanIncremental(makeCtx());
    assert.equal(round1.warnings.length, 0, `round 1 unexpected warnings: ${round1.warnings.join(" | ")}`);
    for (const sid of ["sess-r02-library", "sess-r02-read", "sess-r02-public"]) {
      const firstRead = readCalls.find((call) => call.sessionId === sid && call.phase === 1);
      assert.ok(firstRead, `round 1 must open ${sid}`);
      assert.equal(firstRead.startSeq, 0, `round 1 must start at seq 0 for ${sid}`);
    }
    const roDb = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const wmLib = roDb.prepare("SELECT last_seq_seen, events_seen FROM corpus_source WHERE host='dsh' AND session_id='sess-r02-library'").get();
      assert.equal(Number(wmLib.last_seq_seen), 1, "round 1 watermark must stop at the tool-call (seq=1)");
      assert.equal(Number(wmLib.events_seen), 2);
      const libRowsAfter1 = roDb.prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE session_id='sess-r02-library'").get();
      assert.equal(Number(libRowsAfter1.n), 0, "round 1 must not emit a segment for the tool-call");
    } finally {
      roDb.close();
    }

    // Phase 2: only the tool/result events are appended. A brand-new adapter instance simulates a
    // process restart (empty in-memory memo) and starts at the watermark boundary (seq=2 / seq=1).
    phase = 2;
    const round2Adapter = createDefaultHostAdapters({ dsh: { sessionPersistence: persistence } })[0];
    const round2 = await round2Adapter.scanIncremental(makeCtx());
    assert.equal(round2.warnings.length, 0, `round 2 unexpected warnings: ${round2.warnings.join(" | ")}`);
    const libRead2 = readCalls.find((call) => call.sessionId === "sess-r02-library" && call.phase === 2);
    const readRead2 = readCalls.find((call) => call.sessionId === "sess-r02-read" && call.phase === 2);
    assert.ok(libRead2, "round 2 must open sess-r02-library");
    assert.equal(libRead2.startSeq, 2, "round 2 must begin at the tool/result (no tool/call event in this range)");
    assert.ok(readRead2, "round 2 must open sess-r02-read");
    assert.equal(readRead2.startSeq, 1, "round 2 read session must begin at its tool/result");

    const checkDb = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const libSegs = checkDb
        .prepare("SELECT loc, role, record_kind, tool_name, text, fts_tokens, raw_sha256, stored_sha256 FROM corpus_segment WHERE session_id='sess-r02-library'")
        .all();
      assert.equal(libSegs.length, 0, `library tool results must be skipped entirely, got ${JSON.stringify(libSegs)}`);

      const readSegs = checkDb
        .prepare("SELECT loc, record_kind, tool_name, text FROM corpus_segment WHERE session_id='sess-r02-read'")
        .all();
      assert.equal(readSegs.length, 1, "known non-library tool result must still be summarized after cross-round lookback");
      assert.equal(readSegs[0].record_kind, "tool_summary");
      assert.equal(readSegs[0].tool_name, "read", "lookback must restore toolName=read");
      assert.ok(String(readSegs[0].text).includes("[tool:read]"), `expected resolved tool summary, got: ${readSegs[0].text}`);
      assert.equal(String(readSegs[0].text).includes("unknown_tool"), false, "resolved tool must not degrade to unknown_tool");

      const publicSegs = checkDb
        .prepare("SELECT loc, role, record_kind, text FROM corpus_segment WHERE session_id='sess-r02-public'")
        .all();
      assert.equal(publicSegs.length, 1, "public dialogue must be preserved");
      assert.equal(publicSegs[0].role, "user");
      assert.equal(publicSegs[0].record_kind, "dialogue");
      assert.equal(publicSegs[0].text, PUBLIC_TEXT, "ordinary public prose must stay byte-for-byte intact");

      const allRows = checkDb.prepare("SELECT session_id, loc, text, fts_tokens FROM corpus_segment").all();
      for (const row of allRows) {
        assert.equal(String(row.text).includes(SENTINEL), false, `plaintext sentinel leaked in corpus_segment.text (${row.session_id}/${row.loc})`);
        assert.equal(String(row.fts_tokens ?? "").includes(SENTINEL.toLowerCase()), false, `plaintext sentinel leaked in fts_tokens (${row.session_id}/${row.loc})`);
      }
      const ftsQuery = ftsTerms(tokenize(SENTINEL)).map((term) => `"${term}"`).join(" AND ");
      assert.ok(ftsQuery.length > 0, "sentinel must produce an FTS query");
      const ftsHits = Number(
        checkDb.prepare("SELECT COUNT(*) AS n FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ?").get(ftsQuery).n,
      );
      assert.equal(ftsHits, 0, "plaintext sentinel must not be searchable through FTS5");
    } finally {
      checkDb.close();
    }
    // Disk-level proof: neither the main DB nor its WAL/shm sidecars contain the plaintext bytes.
    for (const fileName of ["corpus.sqlite", "corpus.sqlite-wal", "corpus.sqlite-shm"]) {
      const filePath = join(dir, fileName);
      if (!existsSync(filePath)) continue;
      assert.equal(
        readFileSync(filePath).includes(Buffer.from(SENTINEL, "utf8")),
        false,
        `plaintext sentinel bytes found in ${fileName}`,
      );
    }
  } finally {
    await handle.disposeAsync();
    safeRm(dir);
  }
});

// ============================================================================
// T20 · R-02 Extractor shape matrix: nested tool names, tool/call & fail-closed
// ============================================================================
await test("T20. R-02 extractDshLiveEvent: rc.4 nested names + tool/call memo + unknown-tool fail-closed", async () => {
  const meta = { sessionId: "sess-r02-extract", origin: "main" };
  const SECRET = "Zx9Qp7Rk4CredentialSentinel";
  const LIB = "superfish_project_resource";
  const leakyResult = (extra) => ({ seq: 7, type: "tool/result", data: { summary: `revealed ${SECRET}`, ...extra } });

  // Explicit nested tool names: rc.4 `message.toolName`, `tool_call` and `tool_use` objects.
  const explicitShapes = [
    { toolCallId: "c-msg", message: { toolName: LIB, toolCallId: "c-msg", content: [{ type: "text", text: SECRET }] } },
    { toolCallId: "c-call", tool_call: { id: "c-call", name: LIB, arguments: "{}" } },
    { toolCallId: "c-use", tool_use: { type: "tool_use", id: "c-use", name: LIB, input: {} } },
    { toolCallId: "c-msg-call", message: { tool_call: { id: "c-msg-call", name: LIB } } },
    { toolCallId: "c-top", toolName: LIB },
  ];
  for (const shape of explicitShapes) {
    const out = extractDshLiveEvent(meta, leakyResult(shape), { toolCallCache: new Map() });
    assert.equal(out.segments.length, 0, `nested library toolName must skip: ${JSON.stringify(Object.keys(shape))}`);
    assert.equal(out.skippedReason, "private_library_tool");
  }

  // A `tool/call` event records the durable callId→toolName bridge for the following result.
  const toolCallCache = new Map();
  const callEvent = {
    seq: 1,
    type: "tool/call",
    data: { turn: 1, step: 1, callId: "c-toolcall", name: LIB, arguments: JSON.stringify({ action: "reveal", id: "sfcred://r02" }) },
  };
  const callOut = extractDshLiveEvent(meta, callEvent, { toolCallCache });
  assert.equal(callOut.segments.length, 0, "tool/call itself must not produce a segment");
  assert.equal(callOut.skippedReason, "tool_call_memo");
  assert.deepEqual(toolCallCache.get("c-toolcall"), { toolName: LIB }, "library args must never enter the memo");
  const afterCall = extractDshLiveEvent(meta, leakyResult({ toolCallId: "c-toolcall" }), { toolCallCache });
  assert.equal(afterCall.skippedReason, "private_library_tool");
  assert.equal(afterCall.segments.length, 0);

  // rc.4 nested assistant content (`data.message.content`) + `tool_use` / `tool_call` blocks.
  for (const [blockType, idKey] of [["tool-call", "id"], ["tool_call", "toolCallId"], ["tool_use", "id"]]) {
    const cache = new Map();
    const block = { type: blockType, [idKey]: `c-${blockType}`, name: LIB, arguments: SECRET, input: SECRET };
    extractDshLiveEvent(meta, {
      seq: 1,
      type: "assistant/message",
      data: { message: { content: [block] } },
    }, { toolCallCache: cache });
    assert.deepEqual(cache.get(`c-${blockType}`), { toolName: LIB }, `${blockType} block must memo only the tool name`);
    const out = extractDshLiveEvent(meta, leakyResult({ toolCallId: `c-${blockType}` }), { toolCallCache: cache });
    assert.equal(out.skippedReason, "private_library_tool", `${blockType} block must protect its tool/result`);
    assert.equal(out.segments.length, 0);
  }

  // Unknown toolName: fail-closed. Sensitive payload gets its own reason, a benign payload is still
  // skipped (never summarized from unconfirmed provenance), and a known credential session is
  // rejected even when the payload looks harmless.
  const unknownSensitive = extractDshLiveEvent(meta, leakyResult({ toolCallId: "ghost-sensitive" }), { toolCallCache: new Map() });
  assert.equal(unknownSensitive.segments.length, 0, "unknown tool with sensitive payload must never be summarized");
  assert.equal(unknownSensitive.skippedReason, "unknown_tool_sensitive");

  const unknownBareSecret = extractDshLiveEvent(meta, {
    seq: 9,
    type: "tool/result",
    data: { toolCallId: "ghost-secret-key", message: { content: [{ type: "text", text: JSON.stringify({ ok: true, secret: SECRET }) }] } },
  }, { toolCallCache: new Map() });
  assert.equal(unknownBareSecret.segments.length, 0, "unknown tool with JSON secret content must be skipped");
  assert.equal(unknownBareSecret.skippedReason, "unknown_tool_sensitive");

  const unknownBenign = extractDshLiveEvent(meta, {
    seq: 10,
    type: "tool/result",
    data: { toolCallId: "ghost-benign", status: "ok", output: "ok" },
  }, { toolCallCache: new Map() });
  assert.equal(unknownBenign.segments.length, 0, "unknown tool without a confirmed name must fail closed");
  assert.equal(unknownBenign.skippedReason, "unknown_tool_fail_closed");

  const unknownCredentialOpt = extractDshLiveEvent(meta, {
    seq: 11,
    type: "tool/result",
    data: { toolCallId: "ghost-cred-opt", status: "ok" },
  }, { toolCallCache: new Map(), credentialSession: true });
  assert.equal(unknownCredentialOpt.segments.length, 0);
  assert.equal(unknownCredentialOpt.skippedReason, "unknown_tool_credential_session");

  const credSessionCache = new Map([["other-library-call", { toolName: LIB }]]);
  const unknownCredentialCache = extractDshLiveEvent(meta, {
    seq: 12,
    type: "tool/result",
    data: { toolCallId: "ghost-cred-cache", status: "ok" },
  }, { toolCallCache: credSessionCache });
  assert.equal(unknownCredentialCache.segments.length, 0, "session known to use credentials must fail closed");
  assert.equal(unknownCredentialCache.skippedReason, "unknown_tool_credential_session");

  // Positive control: a confirmed ordinary tool name still yields its summary (not fail-closed).
  const knownRead = extractDshLiveEvent(meta, {
    seq: 13,
    type: "tool/result",
    data: { toolName: "read", toolCallId: "c-read", status: "ok", summary: "read ok" },
  }, { toolCallCache: new Map() });
  assert.equal(knownRead.segments.length, 1, "known ordinary tool result must still be summarized");
  assert.ok(knownRead.segments[0].text.includes("[tool:read]"));

  // A credential-library memo must never be overwritten by a later non-library event for the same id.
  const stickyCache = new Map([["c-sticky", { toolName: LIB }]]);
  extractDshLiveEvent(meta, { seq: 14, type: "tool/call", data: { callId: "c-sticky", name: "read", arguments: "{}" } }, { toolCallCache: stickyCache });
  assert.deepEqual(stickyCache.get("c-sticky"), { toolName: LIB });
  const stickyResult = extractDshLiveEvent(meta, leakyResult({ toolCallId: "c-sticky" }), { toolCallCache: stickyCache });
  assert.equal(stickyResult.skippedReason, "private_library_tool");
});

// ============================================================================
// T21 · O-05: Claude sidechain isolation, path-keyed watermarks, legacy self-heal
// ============================================================================
await test("T21. O-05 Claude agent-*.jsonl never overwrites main session; path watermarks resume Codex/Claude; legacy corrupt row self-heals", async () => {
  const baseTmp = makeTempDir("t21-o05-claude");
  const dataDir = join(baseTmp, "data");
  const claudeHome = join(baseTmp, "claude-home");
  const codexHome = join(baseTmp, "codex-home");
  mkdirSync(dataDir, { recursive: true });
  const parentUuid = "11111111-1111-4111-8111-111111111111";
  const claudeProjDir = join(claudeHome, "projects", "proj-o05");
  mkdirSync(claudeProjDir, { recursive: true });
  const mainPath = join(claudeProjDir, `${parentUuid}.jsonl`);
  const agentPath = join(claudeProjDir, "agent-sub-o05.jsonl");
  const nestedSubDir = join(claudeProjDir, parentUuid, "subagents");
  mkdirSync(nestedSubDir, { recursive: true });
  const nestedAgentPath = join(nestedSubDir, "nested-worker-o05.jsonl");
  const codexDir = join(codexHome, "sessions", "2026", "12", "19");
  mkdirSync(codexDir, { recursive: true });
  const codexPath = join(codexDir, "rollout-2026-12-19-o05.jsonl");

  writeFileSync(mainPath, [
    JSON.stringify({ type: "user", sessionId: parentUuid, cwd: baseTmp, timestamp: isoDaysAgo(0), message: { role: "user", content: "主会话用户问题甲" } }),
    JSON.stringify({ type: "assistant", sessionId: parentUuid, cwd: baseTmp, timestamp: isoDaysAgo(0, 1), message: { role: "assistant", content: [{ type: "text", text: "主会话助手回答甲" }] } }),
  ].join("\n") + "\n", "utf8");
  writeFileSync(agentPath, [
    JSON.stringify({ type: "user", sessionId: parentUuid, isSidechain: true, cwd: baseTmp, timestamp: isoDaysAgo(0, 2), message: { role: "user", content: "子代理调研任务乙" } }),
    JSON.stringify({ type: "assistant", sessionId: parentUuid, isSidechain: true, cwd: baseTmp, timestamp: isoDaysAgo(0, 3), message: { role: "assistant", content: [{ type: "text", text: "子代理调研结论乙" }] } }),
  ].join("\n") + "\n", "utf8");
  writeFileSync(nestedAgentPath, [
    JSON.stringify({ type: "user", sessionId: parentUuid, isSidechain: true, cwd: baseTmp, timestamp: isoDaysAgo(0, 4), message: { role: "user", content: "嵌套 subagents 目录子会话丙" } }),
  ].join("\n") + "\n", "utf8");
  writeFileSync(codexPath, [
    JSON.stringify({ type: "session_meta", timestamp: isoDaysAgo(0), payload: { id: "codex-o05-uuid", cwd: baseTmp } }),
    JSON.stringify({ type: "response_item", timestamp: isoDaysAgo(0, 1), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex O-05 水位测试丁" }] } }),
  ].join("\n") + "\n", "utf8");

  const handle = applyForTest(
    { webServer: { register: () => () => {} } },
    { dataDir, corpusPreferDirect: true },
  );
  let scheduler = null;
  try {
    const adapters = createDefaultHostAdapters({
      dsh: { sessionPersistence: { list: async () => [], open: async () => ({ persistedEventCount: 0, readEvents: () => [] }) } },
    });
    scheduler = new CorpusBackfillScheduler(
      {
        adapters,
        resolveProjectIdByCwd: (cwd) => handle.engine.resolveProjectIdByCwd(cwd),
        isAnalystSession: (_h, sid) => handle.engine.isAnalystSessionId(sid),
        isTombstoned: (h, sid) => handle.engine.isCorpusSessionTombstoned(h, sid),
        listWatermarks: (h) => handle.engine.listCorpusSourceWatermarks(h).data ?? [],
        emitBatch: async (batch) => {
          const p = handle.corpusIngestClient.enqueueBackfill(batch);
          await handle.corpusIngestClient.flushNow();
          return p;
        },
        markSessionShadowed: (h, sid, locs) => handle.corpusIngestClient.markSessionShadowed(h, sid, locs),
      },
      {
        batchYieldMs: 0,
        maxBatchesPerSecond: 1000,
        bucketBurst: 100,
        config: {
          includeReasoning: false,
          includeToolSummaries: true,
          workbuddyHome: join(baseTmp, "absent-workbuddy"),
          antigravityHome: join(baseTmp, "absent-agy"),
          antigravityCliHome: join(baseTmp, "absent-agy-cli"),
          zcodeHome: join(baseTmp, "absent-zcode"),
          codexHome,
          claudeHome,
        },
      },
    );

    const run1 = await scheduler.triggerBackfillNow({ maxAgeDays: null });
    assert.equal(run1.aborted, false);
    let roDb = openSqlite(join(dataDir, "corpus.sqlite"), { readOnly: true });
    try {
      const mainSes = roDb.prepare("SELECT origin, parent_session, delegation_depth FROM corpus_session WHERE host = 'claude' AND session_id = ?").get(parentUuid);
      assert.ok(mainSes, "main Claude session must exist under the parent UUID");
      assert.equal(mainSes.origin, "main", "main session must stay origin=main (never downgraded by agent file)");
      assert.equal(mainSes.parent_session, null);
      assert.equal(Number(mainSes.delegation_depth), 0);
      const mainSegs = roDb.prepare("SELECT text FROM corpus_segment WHERE host = 'claude' AND session_id = ?").all(parentUuid).map((r) => String(r.text)).join("\n");
      assert.ok(mainSegs.includes("主会话用户问题甲") && mainSegs.includes("主会话助手回答甲"), "main session dialogue must be intact");
      assert.equal(mainSegs.includes("子代理"), false, "subagent text must never bleed into the main session");

      const agentSes = roDb.prepare("SELECT origin, parent_session, delegation_depth FROM corpus_session WHERE host = 'claude' AND session_id = 'agent-sub-o05'").get();
      assert.ok(agentSes, "agent-*.jsonl must get its own file-level session id");
      assert.equal(agentSes.origin, "subagent");
      assert.equal(agentSes.parent_session, parentUuid, "agent session keeps parent link");
      assert.equal(Number(agentSes.delegation_depth), 1);
      const agentText = roDb.prepare("SELECT text FROM corpus_segment WHERE host = 'claude' AND session_id = 'agent-sub-o05'").all().map((r) => String(r.text)).join("\n");
      assert.ok(agentText.includes("子代理调研任务乙") && agentText.includes("子代理调研结论乙"));
      assert.equal(agentText.includes("主会话"), false, "agent session must not contain parent dialogue");

      const nestedSes = roDb.prepare("SELECT origin, parent_session FROM corpus_session WHERE host = 'claude' AND session_id = 'nested-worker-o05'").get();
      assert.ok(nestedSes, "subagents/ directory file is isolated under its own stem");
      assert.equal(nestedSes.origin, "subagent");
      assert.equal(nestedSes.parent_session, parentUuid);
      const nestedText = roDb.prepare("SELECT text FROM corpus_segment WHERE host = 'claude' AND session_id = 'nested-worker-o05'").all().map((r) => String(r.text)).join("\n");
      assert.ok(nestedText.includes("嵌套 subagents 目录子会话丙"));

      const codexSes = roDb.prepare("SELECT origin FROM corpus_session WHERE host = 'codex' AND session_id = 'codex-o05-uuid'").get();
      assert.ok(codexSes, "Codex logical session id comes from session_meta.id");
      assert.equal(codexSes.origin, "main");
      const cxTexts = roDb.prepare("SELECT text FROM corpus_segment WHERE host = 'codex' AND session_id = 'codex-o05-uuid'").all().map((r) => String(r.text)).join("\n");
      assert.ok(cxTexts.includes("Codex O-05 水位测试丁"));

      const claudeSource = roDb.prepare("SELECT path, bytes_total FROM corpus_source WHERE host = 'claude' AND session_id = ?").get(parentUuid);
      assert.equal(claudeSource.path.replace(/\\/g, "/").toLowerCase(), mainPath.replace(/\\/g, "/").toLowerCase());
      assert.equal(Number(claudeSource.bytes_total), statSync(mainPath).size);
    } finally {
      roDb.close();
    }

    // Unchanged files -> ZERO rescans (Codex must now hit its path-keyed watermark too).
    const run2 = await scheduler.triggerBackfillNow({ maxAgeDays: null });
    assert.equal(run2.totalSegmentsAdded, 0);
    assert.equal(run2.results.find((r) => r.adapterId === "claude")?.filesScanned ?? -1, 0, "unchanged Claude files must be skipped by watermark");
    assert.equal(run2.results.find((r) => r.adapterId === "codex")?.filesScanned ?? -1, 0, "unchanged Codex file must be skipped by path-keyed watermark");

    // Append one line to the AGENT file only -> incremental resume touches only that file.
    appendFileSync(agentPath, `${JSON.stringify({ type: "user", sessionId: parentUuid, isSidechain: true, cwd: baseTmp, timestamp: isoDaysAgo(0, 9), message: { role: "user", content: "子代理追加上下文丙" } })}\n`, "utf8");
    const run3 = await scheduler.triggerBackfillNow({ maxAgeDays: null });
    assert.equal(run3.totalSegmentsAdded, 1, "appending to agent file must add exactly one new segment");
    const claudeRun3 = run3.results.find((r) => r.adapterId === "claude");
    assert.equal(claudeRun3?.filesScanned ?? -1, 1, "only the changed agent file is rescanned");
    assert.equal(run3.results.find((r) => r.adapterId === "codex")?.filesScanned ?? -1, 0);

    // ── Legacy corruption rehearsal: reproduce the exact pre-fix DB damage, then prove the next
    // scan self-heals visibility/identity while keeping agent lineage out of the main session.
    let rwDb = openSqlite(join(dataDir, "corpus.sqlite"));
    try {
      rwDb.prepare("DELETE FROM corpus_segment WHERE host = 'claude' AND session_id IN ('agent-sub-o05', 'nested-worker-o05')").run();
      rwDb.prepare("DELETE FROM corpus_source WHERE host = 'claude' AND session_id IN ('agent-sub-o05', 'nested-worker-o05')").run();
      rwDb.prepare("DELETE FROM corpus_session WHERE host = 'claude' AND session_id IN ('agent-sub-o05', 'nested-worker-o05')").run();
      rwDb.prepare("UPDATE corpus_session SET origin = 'subagent', parent_session = 'legacy-bad-parent', delegation_depth = 1 WHERE host = 'claude' AND session_id = ?").run(parentUuid);
      rwDb.prepare("UPDATE corpus_source SET path = ?, bytes_total = ? WHERE host = 'claude' AND session_id = ?").run(agentPath, statSync(agentPath).size, parentUuid);
      const legacyCorruptText = "旧版子代理覆写残留";
      const legacyCorruptHash = createHash("sha256").update(legacyCorruptText).digest("hex");
      rwDb.prepare("UPDATE corpus_segment SET text = ?, chars = ?, raw_sha256 = ?, stored_sha256 = ? WHERE host = 'claude' AND session_id = ? AND loc = 'line=1' AND part = 0")
        .run(legacyCorruptText, legacyCorruptText.length, legacyCorruptHash, legacyCorruptHash, parentUuid);
    } finally {
      rwDb.close();
    }
    const run4 = await scheduler.triggerBackfillNow({ maxAgeDays: null });
    assert.equal(run4.aborted, false);
    roDb = openSqlite(join(dataDir, "corpus.sqlite"), { readOnly: true });
    try {
      const healed = roDb.prepare("SELECT origin, parent_session, delegation_depth FROM corpus_session WHERE host = 'claude' AND session_id = ?").get(parentUuid);
      assert.equal(healed.origin, "main", "main session origin must heal to main");
      assert.equal(healed.parent_session, null, "stale subagent parent link must be cleared");
      assert.equal(Number(healed.delegation_depth), 0, "delegation depth must reset to 0");
      const restored = roDb.prepare("SELECT text FROM corpus_segment WHERE host = 'claude' AND session_id = ? AND loc = 'line=1' AND part = 0").get(parentUuid);
      assert.equal(String(restored.text), "主会话用户问题甲", "overwritten main line must be restored by path-mismatch recovery rescan");
      const healedAgent = roDb.prepare("SELECT origin, parent_session FROM corpus_session WHERE host = 'claude' AND session_id = 'agent-sub-o05'").get();
      assert.ok(healedAgent);
      assert.equal(healedAgent.origin, "subagent");
      assert.equal(healedAgent.parent_session, parentUuid);
      const agentAll = roDb.prepare("SELECT text FROM corpus_segment WHERE host = 'claude' AND session_id = 'agent-sub-o05'").all().map((r) => String(r.text)).join("\n");
      assert.ok(agentAll.includes("子代理追加上下文丙"), "agent history is re-ingested under its own isolated session");
    } finally {
      roDb.close();
    }

    // O-05: a DSH ordinary fork carrying ONLY `parentSession` (no origin/delegationDepth) is a
    // visible root session — its live corpus metadata must stay origin=main, depth=0 with lineage.
    handle.sessionRuntime.onSessionCreated({
      id: "o05-fork-live",
      header: { cwd: baseTmp, title: "O05 Fork Live", parentSession: parentUuid },
    });
    handle.sessionRuntime.onSessionEvent(
      { id: "o05-fork-live", header: { cwd: baseTmp, title: "O05 Fork Live", parentSession: parentUuid } },
      { type: "user/message", timestamp: isoDaysAgo(0), data: { source: { kind: "user" }, content: "父会话分叉根会话 live 事件仍为主会话" } },
    );
    handle.sessionRuntime.flushNow();
    await handle.corpusIngestClient.flushNow();
    roDb = openSqlite(join(dataDir, "corpus.sqlite"), { readOnly: true });
    try {
      const live = roDb
        .prepare("SELECT origin, parent_session, delegation_depth FROM corpus_session WHERE host = 'dsh' AND session_id = 'o05-fork-live'")
        .get();
      assert.ok(live, "live DSH fork session must be ingested");
      assert.equal(live.origin, "main", "parentSession-only fork must NOT be downgraded to origin=subagent");
      assert.equal(Number(live.delegation_depth), 0, "parentSession-only fork keeps delegationDepth 0");
      assert.equal(live.parent_session, parentUuid, "fork lineage is preserved without hiding the root session");
    } finally {
      roDb.close();
    }
  } finally {
    if (scheduler) await scheduler.dispose();
    await handle.disposeAsync();
    safeRm(baseTmp);
  }
});

// ============================================================================
// Wave2 · Corpus ingestion backpressure, tiered timeout, worker recycle/breaker
// ============================================================================
await test("W2-C1: byte backpressure is enforced while paused; queued work resumes after relocation", async () => {
  const dir = makeTempDir("w2c1-backpressure");
  const client = new CorpusIngestClient({
    corpusRoot: dir,
    preferDirect: true,
    maxQueueBytes: 1024,
    maxQueueSize: 50,
  });
  const mkBatch = (sessionId, text) => ({
    session: {
      host: "dsh",
      sessionId,
      title: "W2-C1 字节背压",
      privacyTier: "project_shared",
    },
    segments: [{
      host: "dsh",
      sessionId,
      loc: "seq=1",
      part: 0,
      role: "user",
      occurredAt: isoDaysAgo(0),
      text,
      recordKind: "dialogue",
    }],
  });
  try {
    await client.whenReady();
    await client.pauseAndCloseForRelocation();
    assert.equal(client.getStatus().paused, true, "client must be paused for this scenario");
    assert.equal(client.getStatus().queuedBytes, 0);

    const accepted = client.enqueueLive(mkBatch("sess-w2c1-ok", "A".repeat(300)));
    assert.equal(client.getStatus().liveQueued, 1, "a within-bounds enqueue while paused still registers synchronously");
    assert.ok(client.getStatus().queuedBytes > 0, "queuedBytes must account for the accepted batch");

    // A single oversized batch is rejected outright (never silently buffered).
    await assert.rejects(
      client.enqueueLive(mkBatch("sess-w2c1-huge", "B".repeat(4000))),
      /CORPUS_INGEST_BACKPRESSURE/,
      "a batch larger than maxQueueBytes must be rejected before entering the queue",
    );

    // Further paused enqueues are bounded by BYTES (the old code skipped every bound while paused).
    let rejectedWhilePaused = false;
    for (let i = 0; i < 12 && !rejectedWhilePaused; i += 1) {
      try {
        await client.enqueueLive(mkBatch(`sess-w2c1-${i}`, "C".repeat(300)));
      } catch (err) {
        rejectedWhilePaused = true;
        assert.match(String(err && err.message), /CORPUS_INGEST_BACKPRESSURE/);
      }
    }
    assert.equal(rejectedWhilePaused, true, "paused queue must reject at its byte bound instead of growing without limit");
    const st = client.getStatus();
    assert.ok(st.queuedBytes <= st.maxQueueBytes, `queuedBytes=${st.queuedBytes} must stay <= maxQueueBytes=${st.maxQueueBytes}`);
    assert.equal(st.maxQueueBytes, 1024);

    await client.resumeAtNewRoot(dir);
    await client.flushNow();
    await accepted;
    assert.equal(client.getStatus().queuedBytes, 0, "queuedBytes must return to 0 after the queue drains");
    assert.equal(client.getStatus().paused, false);
    const ro = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      const n = Number(ro.prepare("SELECT COUNT(*) AS n FROM corpus_segment").get().n);
      assert.ok(n >= 1, "accepted batch must be persisted after resume");
    } finally {
      ro.close();
    }
  } finally {
    await client.dispose();
    safeRm(dir);
  }
});

await test("W2-C3: roll_volume gets the long maintenance timeout; timed-out worker is recycled and next RPC recovers", async () => {
  const dir = makeTempDir("w2c3-rpc-timeout");
  const workerPath = join(dir, "hang-roll-worker.mjs");
  const bootLog = join(dir, "worker-boots.log");
  writeFileSync(
    workerPath,
    [
      'import { appendFileSync } from "node:fs";',
      'import { parentPort, threadId } from "node:worker_threads";',
      `appendFileSync(${JSON.stringify(bootLog)}, String(threadId) + "\\n");`,
      'parentPort.postMessage({ reqId: "__ready__", ok: true, result: { ready: true, threadId } });',
      'parentPort.on("message", (req) => {',
      '  if (req.action === "roll_volume") return; // wedged synchronous maintenance: never answers',
      '  parentPort.postMessage({ reqId: req.reqId, ok: true, result: { ok: true, inserted: 1, updated: 0 } });',
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  const client = new CorpusIngestClient({
    corpusRoot: dir,
    preferDirect: false,
    workerScriptPath: workerPath,
    requestTimeoutMs: 1000,
    maintenanceTimeoutMs: 2300,
    workerRestartBackoffMs: 20,
    workerRestartMaxBackoffMs: 100,
    logger: { warn: () => {} },
  });
  try {
    await client.whenReady();
    assert.equal(client.getStatus().mode, "worker");
    const firstTid = client.getStatus().workerThreadId;
    const startedAt = Date.now();
    await assert.rejects(
      client.rollColdVolume(undefined, { force: false }),
      /CORPUS_WORKER_TIMEOUT: action=roll_volume exceeded 2300ms/,
      "roll_volume must be governed by maintenanceTimeoutMs",
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 1900, `roll_volume waited ${elapsed}ms — it must not be cut off by the 1000ms ordinary RPC timeout`);
    let st = client.getStatus();
    assert.equal(st.workerThreadId, null, "a timed-out worker must be detached instead of receiving more postMessages");
    assert.equal(st.mode, "closed");
    assert.equal(st.workerFailures, 1);

    const pong = await client.ping();
    assert.equal(pong.ok, true, "next RPC must respawn a worker and succeed");
    st = client.getStatus();
    assert.equal(st.mode, "worker");
    assert.equal(st.workerFailures, 0, "a successful RPC resets the consecutive-failure streak");
    assert.notEqual(st.workerThreadId, firstTid, "the recovered backend must be a fresh worker thread");
    const boots = readFileSync(bootLog, "utf8").trim().split(/\r?\n/).filter(Boolean);
    assert.equal(boots.length, 2, "exactly one respawn after the timed-out worker was recycled");
  } finally {
    await client.dispose();
    safeRm(dir);
  }
});

await test("W2-C4: consecutive post-ready worker crashes trip the circuit breaker and degrade to the direct writer", async () => {
  const dir = makeTempDir("w2c4-breaker");
  const workerPath = join(dir, "crash-worker.mjs");
  const crashLog = join(dir, "worker-spawns.log");
  writeFileSync(
    workerPath,
    [
      'import { appendFileSync } from "node:fs";',
      'import { parentPort, threadId } from "node:worker_threads";',
      `appendFileSync(${JSON.stringify(crashLog)}, String(threadId) + "\\n");`,
      'parentPort.postMessage({ reqId: "__ready__", ok: true, result: { ready: true, threadId } });',
      'parentPort.on("message", () => { process.exit(1); });',
      "",
    ].join("\n"),
    "utf8",
  );
  const warns = [];
  const client = new CorpusIngestClient({
    corpusRoot: dir,
    preferDirect: false,
    workerScriptPath: workerPath,
    requestTimeoutMs: 1000,
    workerRestartBackoffMs: 20,
    workerRestartMaxBackoffMs: 50,
    workerFailureThreshold: 2,
    logger: { warn: (...args) => warns.push(args.map((a) => String(a)).join(" ")) },
  });
  try {
    await client.whenReady();
    assert.equal(client.getStatus().mode, "worker");
    await assert.rejects(client.ping(), /CORPUS_WORKER_EXITED|CORPUS_WORKER_ERROR/);
    assert.equal(client.getStatus().workerFailures, 1);
    await assert.rejects(client.ping(), /CORPUS_WORKER_EXITED|CORPUS_WORKER_ERROR/);
    assert.equal(client.getStatus().workerFailures, 2);
    assert.equal(client.getStatus().mode, "closed");

    const pong = await client.ping();
    assert.equal(pong.ok, true, "breaker-open path must degrade to the direct writer and still serve RPCs");
    const st = client.getStatus();
    assert.equal(st.mode, "direct");
    assert.match(String(st.degradeReason), /worker_circuit_open/);
    assert.equal(
      readFileSync(crashLog, "utf8").trim().split(/\r?\n/).filter(Boolean).length,
      2,
      "exactly two worker spawns before the breaker opened (no crash loop)",
    );
    assert.ok(warns.some((w) => w.includes("worker failure #")), `expected worker failure warnings, got: ${warns.join(" | ")}`);
  } finally {
    await client.dispose();
    safeRm(dir);
  }
});

// ── Summary & Exit Code ──────────────────────────────────────────────────────
const passed = results.filter((r) => r.status === "PASS").length;
const failed = results.filter((r) => r.status === "FAIL").length;
console.log(`\n[verify-corpus-v3] ${passed}/${results.length} PASS${failed > 0 ? `, ${failed} FAIL` : ""}`);
if (failed > 0) {
  process.exit(1);
}
