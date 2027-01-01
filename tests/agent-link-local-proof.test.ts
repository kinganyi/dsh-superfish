/**
 * Offline synthetic tests for `scripts/agent-link-local-proof.mjs`.
 *
 * Everything here is local and synthetic:
 *   - no real Codex / Antigravity / ACP process is started;
 *   - no real account, credential, session, network or user profile is read;
 *   - fixtures live only in a dedicated directory under the OS temp directory
 *     and are removed after the suite;
 *   - "production" components are replaced through the module's explicit test
 *     seams (`driverFactory`, `poolFactory`, `resolveAgy`).
 *
 * Covered behaviours:
 *   codex:       3-round short-word protocol, close+reopen with same nativeId,
 *                item-by-item observe comparison, write-ahead ledger before
 *                every send, exclusive state directory, cross-run budget,
 *                wrong reply, quota/auth rejection, uncertain outcome,
 *                accepted-not-completed, observe mismatch, identity/account
 *                drift, codex-home mismatch, guard refusals, zero-send cleanup,
 *                desensitized evidence.
 *   antigravity: model query only (session/new + readModel), zero prompt,
 *                zero model switch, zero existing-session reads, isolated
 *                launch (--gemini-dir, scrubbed env, reject policy), blocked
 *                auth, models unavailable/empty/inconsistent, default-profile
 *                refusal, resolver refusal, cleanup, repeat runs.
 *   CLI:         no-arg invocation has no side effects, --help, missing
 *                CODEX_HOME refusal without fallback, --executable rejected.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  MAX_SENDS_PER_ENTRY,
  ProofUsageError,
  parseProofArgs,
  runAntigravityModelProof,
  runCodexProof,
  verifyIsolatedCodexHome,
} from "../scripts/agent-link-local-proof.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(PROJECT_ROOT, "scripts", "agent-link-local-proof.mjs");
const LEDGER_SCHEMA = "sf-agent-link/local-proof-ledger@1";

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const pathKey = (value: string): string => {
  let real = path.resolve(value);
  try { real = fs.realpathSync.native(value); } catch { /* lexical fallback */ }
  return process.platform === "win32" ? real.toLowerCase() : real;
};

let suiteRoot = "";

beforeAll(() => {
  suiteRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sf-agent-link-local-proof-test-"));
});

afterAll(() => {
  if (suiteRoot && fs.existsSync(suiteRoot)) {
    fs.rmSync(suiteRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

interface CaseDirs {
  base: string;
  stateDir: string;
  tempRoot: string;
  codexHome: string;
  fakeHome: string;
  localAppData: string;
  out: string;
}

function caseDirs(label: string): CaseDirs {
  const base = fs.mkdtempSync(path.join(suiteRoot, `${label}-`));
  const dirs: CaseDirs = {
    base,
    stateDir: path.join(base, "state"),
    tempRoot: path.join(base, "temp"),
    codexHome: path.join(base, "codex-home"),
    fakeHome: path.join(base, "fake-home"),
    localAppData: path.join(base, "fake-localappdata"),
    out: path.join(base, "evidence.json"),
  };
  fs.mkdirSync(dirs.codexHome, { recursive: true });
  fs.mkdirSync(dirs.fakeHome, { recursive: true });
  fs.mkdirSync(dirs.localAppData, { recursive: true });
  // Synthetic placeholders only; the tool never reads these files.
  fs.writeFileSync(path.join(dirs.codexHome, "auth.json"), "{\"synthetic\":true}");
  fs.writeFileSync(path.join(dirs.codexHome, "config.toml"), "synthetic = true\n");
  return dirs;
}

function codexEnv(dirs: CaseDirs): Record<string, string> {
  return {
    USERPROFILE: dirs.fakeHome,
    HOME: dirs.fakeHome,
    LOCALAPPDATA: dirs.localAppData,
    TEMP: dirs.base,
    TMP: dirs.base,
    CODEX_HOME: dirs.codexHome,
    PATH: "",
  };
}

function readLedger(stateDir: string): any {
  return JSON.parse(fs.readFileSync(path.join(stateDir, "ledger.json"), "utf8"));
}

/* ========================================================================== */
/* Synthetic Codex driver                                                     */
/* ========================================================================== */

interface FakeTurn { role: "user" | "assistant"; text: string; eventId: string }

interface FakeCodexBehavior {
  codexHome: string;
  fingerprintSeq?: string[];
  /** When set, identity().codexHome returns this instead of `codexHome`. */
  codexHomeOverride?: string;
  readyErrorAt?: number;
  sendOverride?: (ctx: {
    round: number; text: string; requestId: string; word: string | null; sendIndex: number;
  }) => { status: string; reply?: string; reason?: string } | undefined | Promise<{ status: string; reply?: string; reason?: string } | undefined>;
  observeTamper?: (turns: FakeTurn[], round: number) => FakeTurn[];
  ledgerProbe?: () => any;
}

function extractWordFromPrompt(text: string): string | null {
  const match = /：([A-Z0-9]{4,16})\s*$/.exec(text);
  return match ? match[1] : null;
}

function makeFakeCodex(behavior: FakeCodexBehavior) {
  const calls = {
    factory: [] as any[],
    create: 0,
    send: [] as any[],
    observe: [] as string[],
    close: 0,
    list: 0,
    inspect: 0,
  };
  const native = {
    nativeId: `native-${Math.random().toString(16).slice(2)}-${Date.now().toString(36)}`,
    turns: [] as FakeTurn[],
    word: null as string | null,
    userMessages: 0,
  };
  let driverIndex = 0;

  const factory = (options: any) => {
    driverIndex += 1;
    const myIndex = driverIndex;
    calls.factory.push(options);
    const scope = options.scope;
    let closed = false;
    const store = native;

    const identity = () => {
      if (closed) return null;
      const fp = behavior.fingerprintSeq
        ? (behavior.fingerprintSeq[myIndex - 1] ?? behavior.fingerprintSeq[behavior.fingerprintSeq.length - 1])
        : "fp-synthetic-1";
      return {
        fingerprint: fp,
        codexHome: behavior.codexHomeOverride ?? behavior.codexHome,
        userAgent: "synthetic-codex/0.0.0",
        platformFamily: "windows",
        platformOs: "Windows",
        workspace: scope.workspace,
        accountKind: "synthetic",
        accountPresent: true,
        requiresOpenaiAuth: false,
      };
    };

    const driver: any = {
      scope,
      get capabilities() {
        return {
          tiers: { sidebar: "unknown", background: "available", task: "available", connector: "unsupported" },
          create: true, resume: true, context: true, observe: true,
        };
      },
      get codexHome() { return behavior.codexHome; },
      get identity() { return identity(); },
      async ready() {
        if (behavior.readyErrorAt === myIndex) {
          const error: any = new Error("synthetic ready failure");
          error.code = "offline";
          throw error;
        }
      },
      async create(input: any) {
        calls.create += 1;
        return { ...scope, nativeId: store.nativeId, title: input.title };
      },
      async send(input: any) {
        if (closed) throw new Error("synthetic driver is closed");
        const ledgerAtSend = behavior.ledgerProbe ? behavior.ledgerProbe() : null;
        const round = store.userMessages + 1;
        calls.send.push({
          round,
          requestId: input.requestId,
          text: input.text,
          targetNativeId: input.target?.nativeId,
          history: input.history,
          notes: input.notes,
          driverIndex: myIndex,
          ledgerAtSend,
        });
        const custom = behavior.sendOverride
          ? await behavior.sendOverride({
            round, text: input.text, requestId: input.requestId, word: store.word, sendIndex: calls.send.length,
          })
          : undefined;
        if (custom) {
          if (custom.status === "completed") {
            const reply = typeof custom.reply === "string" ? custom.reply : "";
            store.userMessages += 1;
            store.turns.push({ role: "user", text: input.text, eventId: `u-${store.userMessages}` });
            store.turns.push({ role: "assistant", text: reply, eventId: `a-${store.userMessages}` });
            if (store.word === null) store.word = extractWordFromPrompt(input.text);
          }
          return { ...custom };
        }
        let reply: string;
        if (store.word === null) {
          const extracted = extractWordFromPrompt(input.text);
          if (!extracted) throw new Error("synthetic prompt did not contain a short word");
          store.word = extracted;
          reply = extracted;
        } else {
          reply = store.word;
        }
        store.userMessages += 1;
        store.turns.push({ role: "user", text: input.text, eventId: `u-${store.userMessages}` });
        store.turns.push({ role: "assistant", text: reply, eventId: `a-${store.userMessages}` });
        return { status: "completed", reply, eventId: `a-${store.userMessages}` };
      },
      async observe(nativeId: string) {
        if (closed) throw new Error("synthetic driver is closed");
        calls.observe.push(nativeId);
        let turns = store.turns.map((turn) => ({ ...turn }));
        if (behavior.observeTamper) turns = behavior.observeTamper(turns, store.userMessages);
        return turns;
      },
      async list() {
        calls.list += 1;
        return { targets: [], complete: true };
      },
      async inspect() {
        calls.inspect += 1;
        return { status: "unknown" };
      },
      async close() {
        if (!closed) {
          closed = true;
          calls.close += 1;
        }
      },
    };
    return driver;
  };

  return { factory, calls, native };
}

function codexRunOptions(dirs: CaseDirs, fake: ReturnType<typeof makeFakeCodex>, extra: any = {}) {
  return {
    stateDir: dirs.stateDir,
    tempRoot: dirs.tempRoot,
    codexHome: dirs.codexHome,
    env: codexEnv(dirs),
    driverFactory: fake.factory,
    ...extra,
  };
}

/* ========================================================================== */
/* Synthetic ACP pool / client                                                */
/* ========================================================================== */

interface FakeAcpBehavior {
  modelState?: any;
  sessionId?: string;
  acquireError?: Error;
  closeError?: Error;
  readModelError?: Error;
  acquireHook?: (launch: any) => void;
}

function makeFakeAcp(behavior: FakeAcpBehavior = {}) {
  const calls = {
    acquire: 0, close: 0, shutdown: 0, newSession: 0, readModel: 0,
    prompt: 0, enqueuePrompt: 0, setModel: 0, loadSession: 0, refreshSession: 0,
    listSessions: 0, cancel: 0,
  };
  const seen: Record<string, any> = { launches: [], poolOptions: null, configEmptyAtAcquire: null, workspaceEmptyAtAcquire: null };
  let size = 0;

  const client: any = {
    key: "fake-client-key",
    initialized: {
      protocolVersion: 1,
      agentInfo: { name: "Synthetic ACP Server", version: "9.9.9" },
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
    },
    permissions: { allow_once: 0, reject_once: 0, cancelled: 0 },
    async newSession(cwd: string, opts?: any) {
      calls.newSession += 1;
      if (opts && typeof opts.authorizeCreate === "function" && opts.authorizeCreate() !== true) {
        throw new Error("synthetic authorizeCreate refused");
      }
      seen.sessionCwd = cwd;
      return behavior.sessionId ?? "sess-synthetic-0001";
    },
    readModel(_sessionId: string) {
      calls.readModel += 1;
      if (behavior.readModelError) throw behavior.readModelError;
      if (behavior.modelState !== undefined) return behavior.modelState;
      return { configId: "model", current: "magpie-current-x", available: ["magpie-current-x", "magpie-alt-y"] };
    },
    async prompt() { calls.prompt += 1; throw new Error("prompt must never be called"); },
    async enqueuePrompt() { calls.enqueuePrompt += 1; throw new Error("enqueuePrompt must never be called"); },
    async setModel() { calls.setModel += 1; throw new Error("setModel must never be called"); },
    async loadSession() { calls.loadSession += 1; throw new Error("loadSession must never be called"); },
    async refreshSession() { calls.refreshSession += 1; throw new Error("refreshSession must never be called"); },
    async listSessions() { calls.listSessions += 1; throw new Error("listSessions must never be called"); },
    async cancel() { calls.cancel += 1; throw new Error("cancel must never be called"); },
    releaseSession() { return false; },
  };

  const poolFactory = (poolOptions: any) => {
    seen.poolOptions = poolOptions;
    return {
      get size() { return size; },
      async acquire(launch: any) {
        calls.acquire += 1;
        seen.launches.push(launch);
        if (seen.launches.length === 1) {
          const configDir = Array.isArray(launch.args) ? launch.args[2] : null;
          seen.configEmptyAtAcquire = typeof configDir === "string" && fs.existsSync(configDir)
            ? fs.readdirSync(configDir).length : null;
          seen.workspaceEmptyAtAcquire = typeof launch.cwd === "string" && fs.existsSync(launch.cwd)
            ? fs.readdirSync(launch.cwd).length : null;
        }
        if (behavior.acquireHook) behavior.acquireHook(launch);
        if (behavior.acquireError) throw behavior.acquireError;
        size = 1;
        return client;
      },
      async close(key: string) {
        calls.close += 1;
        seen.closedKey = key;
        if (behavior.closeError) throw behavior.closeError;
        size = 0;
        return { exitCode: 0, signal: null, forced: false, treeExited: true };
      },
      async shutdown() {
        calls.shutdown += 1;
        size = 0;
      },
    };
  };

  return { poolFactory, calls, seen, client };
}

function agyFixture(label: string, options: { configCopy?: boolean } = {}) {
  const dirs = caseDirs(label);
  const agyBinDir = path.join(dirs.base, "agy-bin");
  fs.mkdirSync(agyBinDir, { recursive: true });
  const agyExe = path.join(agyBinDir, process.platform === "win32" ? "agy.exe" : "agy");
  fs.writeFileSync(agyExe, "synthetic-executable-placeholder");
  const env: Record<string, any> = {
    USERPROFILE: dirs.fakeHome,
    HOME: dirs.fakeHome,
    LOCALAPPDATA: dirs.localAppData,
    TEMP: dirs.base,
    TMP: dirs.base,
    PATH: "",
    DSH_SOURCE: "I:/synthetic-dsh-source-must-not-leak",
    HTTP_PROXY: "http://127.0.0.1:9",
  };
  let configDir: string | null = null;
  if (options.configCopy) {
    configDir = path.join(dirs.base, "agy-config-copy");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "synthetic-marker.json"), "{}");
  }
  return { dirs, env, agyExe, configDir };
}

function agyRunOptions(fixture: ReturnType<typeof agyFixture>, fake: ReturnType<typeof makeFakeAcp>, extra: any = {}) {
  return {
    stateDir: fixture.dirs.stateDir,
    tempRoot: fixture.dirs.tempRoot,
    agyConfigDir: fixture.configDir,
    resolveAgy: () => fixture.agyExe,
    poolFactory: fake.poolFactory,
    env: fixture.env,
    ...extra,
  };
}

/* ========================================================================== */
/* Codex proof                                                                */
/* ========================================================================== */

describe("codex multi-round isolated proof", () => {
  it("verifies three rounds across close/reopen with the same nativeId and a write-ahead ledger", async () => {
    const dirs = caseDirs("codex-positive");
    const fake = makeFakeCodex({
      codexHome: fs.realpathSync.native(dirs.codexHome),
      ledgerProbe: () => readLedger(dirs.stateDir),
    });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));

    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.status).toBe("verified");
    expect(res.sendsAttempted).toBe(3);
    expect(res.sendsConfirmed).toBe(3);
    expect(res.createCalls).toBe(1);
    expect(res.driversCreated).toBe(2);
    expect(res.rounds).toHaveLength(3);
    expect(res.rounds.map((round: any) => round.kind)).toEqual([
      "first-answer", "context-question", "reopen-context-question",
    ]);
    expect(res.rounds.every((round: any) => round.status === "verified")).toBe(true);
    expect(res.rounds.every((round: any) => round.replyMatchesExpected === true)).toBe(true);
    expect(res.rounds[0].questionContainsWord).toBe(true);
    expect(res.rounds[1].questionContainsWord).toBe(false);
    expect(res.rounds[2].questionContainsWord).toBe(false);
    expect(res.rounds.map((round: any) => round.observe.turnCount)).toEqual([2, 4, 6]);
    expect(res.rounds.every((round: any) => round.observe.ok === true)).toBe(true);
    expect(res.rounds.every((round: any) => round.observe.expectedTurnCount === round.observe.turnCount)).toBe(true);
    expect(res.reopen).toMatchObject({
      attempted: true,
      driverCloseOk: true,
      expectedFingerprintPinned: true,
      identityFingerprintMatches: true,
      driversCreatedBefore: 1,
      driversCreatedAfter: 2,
    });
    expect(res.checks.threeSendsAttempted).toBe(true);
    expect(res.checks.singleSessionCreated).toBe(true);
    expect(res.checks.reopenSameNativeId).toBe(true);
    expect(res.checks.sameNativeIdAcrossRounds).toBe(true);
    expect(res.checks.round2QuestionDidNotLeakWord).toBe(true);
    expect(res.checks.round3QuestionDidNotLeakWord).toBe(true);
    expect(res.checks.observationMatchedItemByItem).toBe(true);
    expect(res.checks.noListOrInspectOnExistingSessions).toBe(true);
    expect(res.identity.stable).toBe(true);
    expect(res.cleanupOk).toBe(true);
    expect(res.close.finalDriverClosed).toBe(true);
    expect(res.close.closedDrivers).toBe(2);
    expect(res.close.closeErrors).toBe(0);

    // Fresh temp root was tool-owned and removed; the provided fake home/codex home were not touched.
    expect(fs.existsSync(dirs.tempRoot)).toBe(false);
    expect(fs.existsSync(dirs.codexHome)).toBe(true);

    // Driver call shape: one create, three sends on the same nativeId, observe once per round, two drivers.
    expect(fake.calls.create).toBe(1);
    expect(fake.calls.send).toHaveLength(3);
    expect(fake.calls.observe).toHaveLength(3);
    expect(fake.calls.close).toBe(2);
    expect(fake.calls.list).toBe(0);
    expect(fake.calls.inspect).toBe(0);
    expect(fake.calls.factory).toHaveLength(2);
    expect(fake.calls.factory[0].expectedFingerprint).toBeUndefined();
    expect(fake.calls.factory[1].expectedFingerprint).toBe("fp-synthetic-1");
    expect(fake.calls.factory[0].timeouts).toEqual({ requestMs: 60_000, completionMs: 150_000, closeMs: 5_000 });
    const nativeId = fake.native.nativeId;
    for (const send of fake.calls.send) {
      expect(send.targetNativeId).toBe(nativeId);
      expect(send.history).toEqual([]);
      expect(send.notes).toEqual([]);
    }
    expect(new Set(fake.calls.send.map((send: any) => send.requestId)).size).toBe(3);
    // Round 2/3 questions never contain the word; round 1 does.
    const word = fake.native.word as string;
    expect(typeof word).toBe("string");
    expect(fake.calls.send[0].text).toContain(word);
    expect(fake.calls.send[1].text).not.toContain(word);
    expect(fake.calls.send[2].text).not.toContain(word);

    // Write-ahead: the journal entry was already on disk, in `sending` state, before each send call.
    for (const send of fake.calls.send) {
      expect(send.ledgerAtSend.history).toHaveLength(send.round);
      const last = send.ledgerAtSend.history[send.round - 1];
      expect(last.round).toBe(send.round);
      expect(last.state).toBe("sending");
      expect(last.nativeIdSha256).toBe(sha256(nativeId));
    }

    // Final ledger: 3 settled completed sends, counts persisted, run recorded.
    const ledger = readLedger(dirs.stateDir);
    expect(ledger.schema).toBe(LEDGER_SCHEMA);
    expect(ledger.app).toBe("codex");
    expect(ledger.history).toHaveLength(3);
    expect(ledger.history.every((entry: any) => entry.state === "completed")).toBe(true);
    expect(ledger.history.every((entry: any) => entry.replyTrimmedMatchesExpected === true)).toBe(true);
    expect(ledger.sendsAttempted).toBe(3);
    expect(ledger.sendsConfirmed).toBe(3);
    expect(ledger.runs).toHaveLength(1);
    expect(ledger.runs[0]).toMatchObject({ app: "codex", ok: true, exitCode: 0, status: "verified", sendsAttempted: 3 });
    expect(fs.existsSync(path.join(dirs.stateDir, "ledger.lock"))).toBe(false);

    // Desensitized evidence and ledger: no prompt, reply, short word, session id or model text.
    const evidenceText = JSON.stringify(res);
    const ledgerText = fs.readFileSync(path.join(dirs.stateDir, "ledger.json"), "utf8");
    for (const sensitive of [
      word,
      ...fake.calls.send.map((send: any) => send.text),
      ...fake.native.turns.map((turn: FakeTurn) => turn.text),
      nativeId,
      dirs.codexHome,
      dirs.tempRoot,
    ]) {
      expect(evidenceText).not.toContain(sensitive);
      expect(ledgerText).not.toContain(sensitive);
    }
    // Hashes of expected/reply are present instead.
    expect(typeof res.wordSha256).toBe("string");
    expect(res.rounds[0].observe.items).toHaveLength(2);
    expect(res.rounds[0].observe.items[0].matched).toBe(true);
    expect(res.rounds[0].observe.items[1].matched).toBe(true);
  });

  it("refuses a missing CODEX_HOME without falling back to HOME and writes nothing", async () => {
    const dirs = caseDirs("codex-no-home");
    const fake = makeFakeCodex({ codexHome: dirs.codexHome });
    const res: any = await runCodexProof({
      stateDir: dirs.stateDir,
      tempRoot: dirs.tempRoot,
      env: { USERPROFILE: dirs.fakeHome, HOME: dirs.fakeHome, TEMP: dirs.base, TMP: dirs.base },
      driverFactory: fake.factory,
    });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.status).toBe("refused:codex-home-required");
    expect(res.sendsAttempted).toBe(0);
    expect(fake.calls.factory).toHaveLength(0);
    expect(fs.existsSync(dirs.stateDir)).toBe(false);
    expect(fs.existsSync(dirs.tempRoot)).toBe(false);
  });

  it("refuses the real default codex home path derived from USERPROFILE", async () => {
    const dirs = caseDirs("codex-real-home");
    const realDefault = path.join(dirs.fakeHome, ".codex");
    fs.mkdirSync(realDefault, { recursive: true });
    const fake = makeFakeCodex({ codexHome: realDefault });
    const res: any = await runCodexProof({
      stateDir: dirs.stateDir,
      tempRoot: dirs.tempRoot,
      codexHome: realDefault,
      env: { USERPROFILE: dirs.fakeHome, HOME: dirs.fakeHome, TEMP: dirs.base, TMP: dirs.base, CODEX_HOME: realDefault },
      driverFactory: fake.factory,
    });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.status).toBe("refused:codex-home-not-isolated");
    expect(fake.calls.factory).toHaveLength(0);
    expect(fs.existsSync(dirs.stateDir)).toBe(false);
    expect(() => verifyIsolatedCodexHome(realDefault, { USERPROFILE: dirs.fakeHome })).toThrow();
    expect(() => verifyIsolatedCodexHome("", { USERPROFILE: dirs.fakeHome })).toThrow();
  });

  it("refuses a non-empty dedicated temp root before creating any workspace or driver", async () => {
    const dirs = caseDirs("codex-nonempty-temp");
    fs.mkdirSync(dirs.tempRoot, { recursive: true });
    fs.writeFileSync(path.join(dirs.tempRoot, "stray.txt"), "x");
    const fake = makeFakeCodex({ codexHome: fs.realpathSync.native(dirs.codexHome) });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.status).toBe("refused:temp-root-not-empty");
    expect(fake.calls.factory).toHaveLength(0);
    expect(fs.readdirSync(dirs.tempRoot)).toEqual(["stray.txt"]);
  });

  it("refuses a state directory containing foreign files and a held lock", async () => {
    const dirs = caseDirs("codex-state-dir");
    fs.mkdirSync(dirs.stateDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.stateDir, "foreign.txt"), "x");
    const fake = makeFakeCodex({ codexHome: fs.realpathSync.native(dirs.codexHome) });
    const first: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(first.exitCode).toBe(2);
    expect(first.status).toBe("refused:state-dir-not-dedicated");
    expect(fake.calls.factory).toHaveLength(0);

    const dirs2 = caseDirs("codex-state-lock");
    fs.mkdirSync(dirs2.stateDir, { recursive: true });
    fs.writeFileSync(path.join(dirs2.stateDir, "ledger.lock"), "held");
    const fake2 = makeFakeCodex({ codexHome: fs.realpathSync.native(dirs2.codexHome) });
    const second: any = await runCodexProof(codexRunOptions(dirs2, fake2));
    expect(second.exitCode).toBe(2);
    expect(second.status).toBe("refused:state-lock-held");
    expect(fake2.calls.factory).toHaveLength(0);
    // The foreign lock must not be deleted by the refused run.
    expect(fs.existsSync(path.join(dirs2.stateDir, "ledger.lock"))).toBe(true);
  });

  it("stops immediately on a wrong reply: only one send, no retry, observe still compared", async () => {
    const dirs = caseDirs("codex-wrong-reply");
    const fake = makeFakeCodex({
      codexHome: fs.realpathSync.native(dirs.codexHome),
      sendOverride: ({ round }) => (round === 1 ? { status: "completed", reply: "NOT_THE_WORD" } : undefined),
      ledgerProbe: () => readLedger(dirs.stateDir),
    });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("reply-mismatch");
    expect(res.sendsAttempted).toBe(1);
    expect(res.sendsConfirmed).toBe(1);
    expect(res.rounds).toHaveLength(1);
    expect(res.rounds[0].status).toBe("reply-mismatch");
    expect(res.rounds[0].replyMatchesExpected).toBe(false);
    expect(res.rounds[0].replyPresent).toBe(true);
    // The observation matches what the driver actually returned (the wrong
    // reply); the mismatch is reply-vs-expected-word, recorded above.
    expect(res.rounds[0].observe.ok).toBe(true);
    expect(res.rounds[0].observe.textsMatch).toBe(true);
    expect(res.rounds[0].observe.items[1].matched).toBe(true);
    expect(fake.calls.send).toHaveLength(1);
    expect(fake.calls.factory).toHaveLength(1);
    expect(fake.calls.close).toBe(1);
    expect(res.close.finalDriverClosed).toBe(true);
    expect(res.cleanupOk).toBe(true);
    const ledger = readLedger(dirs.stateDir);
    expect(ledger.history).toHaveLength(1);
    expect(ledger.history[0].state).toBe("completed");
    expect(ledger.history[0].replyTrimmedMatchesExpected).toBe(false);
    expect(ledger.sendsAttempted).toBe(1);
    const text = JSON.stringify(res);
    expect(text).not.toContain("NOT_THE_WORD");
    expect(text).not.toContain(fake.native.word as string);
    // No automatic retry: the same entry now refuses another run.
    const fake2 = makeFakeCodex({ codexHome: fs.realpathSync.native(dirs.codexHome) });
    const second: any = await runCodexProof(codexRunOptions(dirs, fake2, { tempRoot: path.join(dirs.base, "temp2") }));
    expect(second.exitCode).toBe(2);
    expect(second.status).toBe("refused:prior-attempts-exist");
    expect(fake2.calls.factory).toHaveLength(0);
  });

  it("stops immediately on a quota/auth rejection and records the reason class", async () => {
    const dirs = caseDirs("codex-auth");
    const fake = makeFakeCodex({
      codexHome: fs.realpathSync.native(dirs.codexHome),
      sendOverride: () => ({ status: "rejected", reason: "auth" }),
    });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("send-rejected");
    expect(res.sendsAttempted).toBe(1);
    expect(res.rounds[0].status).toBe("send-rejected");
    expect(res.rounds[0].reasonClass).toBe("auth");
    expect(fake.calls.send).toHaveLength(1);
    expect(res.cleanupOk).toBe(true);
    const ledger = readLedger(dirs.stateDir);
    expect(ledger.history[0].state).toBe("rejected");
    expect(ledger.history[0].reasonClass).toBe("auth");
    expect(ledger.history[0].replySha256).toBeNull();
  });

  it("stops on an uncertain send outcome and the entry refuses any re-run (no auto-repeat)", async () => {
    const dirs = caseDirs("codex-uncertain");
    const fake = makeFakeCodex({
      codexHome: fs.realpathSync.native(dirs.codexHome),
      sendOverride: () => ({ status: "uncertain", reason: "send-timeout" }),
    });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("send-uncertain");
    expect(res.sendsAttempted).toBe(1);
    expect(res.rounds[0].status).toBe("send-uncertain");
    expect(res.rounds[0].reasonClass).toBe("send-timeout");
    expect(res.ledger.unsettledRemaining).toBe(true);
    expect(fake.calls.send).toHaveLength(1);
    const ledger = readLedger(dirs.stateDir);
    expect(ledger.history).toHaveLength(1);
    expect(ledger.history[0].state).toBe("uncertain");

    const fake2 = makeFakeCodex({ codexHome: fs.realpathSync.native(dirs.codexHome) });
    const second: any = await runCodexProof(codexRunOptions(dirs, fake2, { tempRoot: path.join(dirs.base, "temp2") }));
    expect(second.ok).toBe(false);
    expect(second.exitCode).toBe(2);
    expect(second.status).toBe("refused:unsettled-prior-send");
    expect(second.sendsAttempted).toBe(0);
    expect(fake2.calls.factory).toHaveLength(0);
    expect(readLedger(dirs.stateDir).history).toHaveLength(1);
  });

  it("stops when a send is merely accepted (completion timeout) and never treats it as completed", async () => {
    const dirs = caseDirs("codex-accepted");
    const fake = makeFakeCodex({
      codexHome: fs.realpathSync.native(dirs.codexHome),
      sendOverride: () => ({ status: "accepted", reason: "completion-timeout" }),
    });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("send-not-completed");
    expect(res.sendsAttempted).toBe(1);
    expect(res.sendsConfirmed).toBe(0);
    expect(res.rounds[0].status).toBe("send-accepted");
    expect(res.rounds[0].replyMatchesExpected).toBe(false);
    expect(res.rounds[0].observe).toBeNull();
    expect(res.ledger.unsettledRemaining).toBe(true);
    expect(fake.calls.send).toHaveLength(1);
  });

  it("detects an observe mismatch item by item and stops immediately", async () => {
    const dirs = caseDirs("codex-observe-tamper");
    const fake = makeFakeCodex({
      codexHome: fs.realpathSync.native(dirs.codexHome),
      observeTamper: (turns) => turns.map((turn, index) => (index === 1 ? { ...turn, text: "TAMPERED_HISTORY" } : turn)),
    });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("observe-mismatch");
    expect(res.sendsAttempted).toBe(1);
    expect(res.rounds).toHaveLength(1);
    expect(res.rounds[0].replyMatchesExpected).toBe(true);
    expect(res.rounds[0].observe.ok).toBe(false);
    expect(res.rounds[0].observe.textsMatch).toBe(false);
    expect(res.rounds[0].observe.countMatches).toBe(true);
    expect(res.rounds[0].observe.items.map((item: any) => item.matched)).toEqual([true, false]);
    expect(fake.calls.send).toHaveLength(1);
    expect(JSON.stringify(res)).not.toContain("TAMPERED_HISTORY");
  });

  it("detects account/identity drift when the driver is reopened and sends no round 3", async () => {
    const dirs = caseDirs("codex-drift");
    const fake = makeFakeCodex({
      codexHome: fs.realpathSync.native(dirs.codexHome),
      fingerprintSeq: ["fp-account-A", "fp-account-B"],
    });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("identity-drift");
    expect(res.sendsAttempted).toBe(2);
    expect(res.rounds).toHaveLength(2);
    expect(res.reopen.driverCloseOk).toBe(true);
    expect(res.reopen.identityFingerprintMatches).toBeNull();
    expect(res.driversCreated).toBe(2);
    expect(fake.calls.send).toHaveLength(2);
    expect(fake.calls.factory).toHaveLength(2);
    expect(fake.calls.factory[1].expectedFingerprint).toBe("fp-account-A");
    expect(res.cleanupOk).toBe(true);
    expect(JSON.stringify(res)).not.toContain("fp-account-A");
    expect(JSON.stringify(res)).not.toContain("fp-account-B");
  });

  it("detects a codex-home mismatch at driver-ready and sends nothing", async () => {
    const dirs = caseDirs("codex-home-mismatch");
    const otherHome = path.join(dirs.base, "other-home");
    fs.mkdirSync(otherHome, { recursive: true });
    const fake = makeFakeCodex({
      codexHome: fs.realpathSync.native(dirs.codexHome),
      codexHomeOverride: otherHome,
    });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("codex-home-mismatch");
    expect(res.sendsAttempted).toBe(0);
    expect(res.createCalls).toBe(0);
    expect(fake.calls.send).toHaveLength(0);
    expect(fake.calls.create).toBe(0);
    expect(res.cleanupOk).toBe(true);
    expect(readLedger(dirs.stateDir).history).toHaveLength(0);
  });

  it("refuses to reuse a successful entry: three sends across runs are the hard cap", async () => {
    const dirs = caseDirs("codex-budget");
    const fake = makeFakeCodex({ codexHome: fs.realpathSync.native(dirs.codexHome) });
    const first: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(first.ok).toBe(true);
    expect(first.sendsAttempted).toBe(MAX_SENDS_PER_ENTRY);

    const fake2 = makeFakeCodex({ codexHome: fs.realpathSync.native(dirs.codexHome) });
    const second: any = await runCodexProof(codexRunOptions(dirs, fake2, { tempRoot: path.join(dirs.base, "temp2") }));
    expect(second.ok).toBe(false);
    expect(second.exitCode).toBe(2);
    expect(second.status).toBe("refused:send-budget-exhausted");
    expect(second.sendsAttempted).toBe(0);
    expect(fake2.calls.factory).toHaveLength(0);
    const ledger = readLedger(dirs.stateDir);
    expect(ledger.history).toHaveLength(3);
    expect(ledger.sendsAttempted).toBe(3);
    expect(ledger.runs).toHaveLength(2);
    expect(ledger.runs[1].status).toBe("refused:send-budget-exhausted");
    // Temp root 2 was never created because the refusal happened before temp preparation.
    expect(fs.existsSync(path.join(dirs.base, "temp2"))).toBe(false);
  });

  it("refuses a ledger that already holds a partial (1-2) attempt from a prior run", async () => {
    const dirs = caseDirs("codex-partial-ledger");
    fs.mkdirSync(dirs.stateDir, { recursive: true });
    const ledger = {
      schema: LEDGER_SCHEMA,
      app: "codex",
      maxSendsPerEntry: 3,
      sendsAttempted: 2,
      sendsConfirmed: 2,
      wordHashes: [],
      history: [
        { runId: "prior", round: 1, state: "completed" },
        { runId: "prior", round: 2, state: "completed" },
      ],
      runs: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(dirs.stateDir, "ledger.json"), JSON.stringify(ledger));
    const fake = makeFakeCodex({ codexHome: fs.realpathSync.native(dirs.codexHome) });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(res.exitCode).toBe(2);
    expect(res.status).toBe("refused:prior-attempts-exist");
    expect(fake.calls.factory).toHaveLength(0);
    expect(readLedger(dirs.stateDir).history).toHaveLength(2);
  });

  it("zero sends and full cleanup when the driver cannot become ready", async () => {
    const dirs = caseDirs("codex-ready-fail");
    const fake = makeFakeCodex({
      codexHome: fs.realpathSync.native(dirs.codexHome),
      readyErrorAt: 1,
    });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("driver-ready-failed");
    expect(res.sendsAttempted).toBe(0);
    expect(res.createCalls).toBe(0);
    expect(fake.calls.send).toHaveLength(0);
    // The driver whose ready() failed must still be closed (child process cleanup).
    expect(fake.calls.close).toBe(1);
    expect(res.close.closedDrivers).toBe(1);
    expect(res.close.readyFailureCloses).toBe(1);
    expect(res.close.finalDriverClosed).toBe(false);
    expect(res.cleanupOk).toBe(true);
    expect(fs.existsSync(dirs.tempRoot)).toBe(false);
    expect(fs.existsSync(path.join(dirs.stateDir, "ledger.lock"))).toBe(false);
    const ledger = readLedger(dirs.stateDir);
    expect(ledger.history).toHaveLength(0);
    expect(ledger.runs).toHaveLength(1);
    expect(ledger.runs[0].ok).toBe(false);
  });

  it("closes the first driver and the failed reopened driver when reopen ready() throws; no round 3", async () => {
    const dirs = caseDirs("codex-reopen-ready-fail");
    const fake = makeFakeCodex({
      codexHome: fs.realpathSync.native(dirs.codexHome),
      readyErrorAt: 2,
    });
    const res: any = await runCodexProof(codexRunOptions(dirs, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("reopen-failed");
    expect(res.sendsAttempted).toBe(2);
    expect(res.rounds).toHaveLength(2);
    expect(res.reopen.driverCloseOk).toBe(true);
    expect(res.reopen.identityFingerprintMatches).toBeNull();
    expect(res.driversCreated).toBe(2);
    expect(fake.calls.factory).toHaveLength(2);
    expect(fake.calls.send).toHaveLength(2);
    // Driver 1 closed before reopen; driver 2 closed even though ready() threw.
    expect(fake.calls.close).toBe(2);
    expect(res.close.closedDrivers).toBe(2);
    expect(res.close.readyFailureCloses).toBe(1);
    expect(res.close.closeErrors).toBe(0);
    expect(res.cleanupOk).toBe(true);
    expect(fs.existsSync(dirs.tempRoot)).toBe(false);
  });

  it("refuses a non-dedicated CODEX_HOME: extra files, old session dirs, missing config.toml", async () => {
    const fake = makeFakeCodex({ codexHome: "" });

    // Extra file next to auth.json/config.toml
    const extra = caseDirs("codex-home-extra");
    fs.writeFileSync(path.join(extra.codexHome, "notes.txt"), "x");
    const r1: any = await runCodexProof({
      stateDir: extra.stateDir, tempRoot: extra.tempRoot, codexHome: extra.codexHome,
      env: codexEnv(extra), driverFactory: fake.factory,
    });
    expect(r1.exitCode).toBe(2);
    expect(r1.status).toBe("refused:codex-home-not-dedicated");
    expect(fake.calls.factory).toHaveLength(0);

    // Old sessions directory (previous conversations) must never be accepted.
    const sessions = caseDirs("codex-home-sessions");
    fs.mkdirSync(path.join(sessions.codexHome, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(sessions.codexHome, "sessions", "old-thread.jsonl"), "{}");
    const r2: any = await runCodexProof({
      stateDir: sessions.stateDir, tempRoot: sessions.tempRoot, codexHome: sessions.codexHome,
      env: codexEnv(sessions), driverFactory: fake.factory,
    });
    expect(r2.exitCode).toBe(2);
    expect(r2.status).toBe("refused:codex-home-not-dedicated");

    // Missing config.toml (only one file)
    const partial = caseDirs("codex-home-partial");
    fs.rmSync(path.join(partial.codexHome, "config.toml"));
    const r3: any = await runCodexProof({
      stateDir: partial.stateDir, tempRoot: partial.tempRoot, codexHome: partial.codexHome,
      env: codexEnv(partial), driverFactory: fake.factory,
    });
    expect(r3.exitCode).toBe(2);
    expect(r3.status).toBe("refused:codex-home-not-dedicated");

    // A non-regular entry (directory named config.toml) is refused.
    const dirEntry = caseDirs("codex-home-dir-entry");
    fs.rmSync(path.join(dirEntry.codexHome, "config.toml"));
    fs.mkdirSync(path.join(dirEntry.codexHome, "config.toml"));
    const r4: any = await runCodexProof({
      stateDir: dirEntry.stateDir, tempRoot: dirEntry.tempRoot, codexHome: dirEntry.codexHome,
      env: codexEnv(dirEntry), driverFactory: fake.factory,
    });
    expect(r4.exitCode).toBe(2);
    expect(r4.status).toBe("refused:codex-home-not-dedicated");
    expect(fake.calls.factory).toHaveLength(0);
    for (const d of [extra, sessions, partial, dirEntry]) {
      expect(fs.existsSync(d.stateDir)).toBe(false);
    }
  });

  it("refuses a CODEX_HOME that is itself a junction/link to the dedicated copy", async () => {
    const dirs = caseDirs("codex-home-link");
    const linkPath = path.join(dirs.base, "codex-home-link");
    let linkTarget: string | null = null;
    try {
      fs.symlinkSync(dirs.codexHome, linkPath, "junction");
      linkTarget = linkPath;
    } catch {
      linkTarget = null;
    }
    if (linkTarget === null) {
      // Some Windows hosts forbid links without elevation; fall back to a
      // linked parent directory component (still proves canonical != lexical).
      const parentLink = path.join(dirs.base, "parent-link");
      try {
        fs.symlinkSync(dirs.base, parentLink, "junction");
        linkTarget = path.join(parentLink, "codex-home");
      } catch {
        linkTarget = null;
      }
    }
    // The host must support at least one link form for this refusal to be tested for real.
    expect(linkTarget).not.toBeNull();
    const fake = makeFakeCodex({ codexHome: "" });
    const res: any = await runCodexProof({
      stateDir: dirs.stateDir, tempRoot: dirs.tempRoot, codexHome: linkTarget,
      env: codexEnv(dirs), driverFactory: fake.factory,
    });
    expect(res.exitCode).toBe(2);
    expect(res.status).toBe("refused:codex-home-link");
    expect(fake.calls.factory).toHaveLength(0);
    expect(fs.existsSync(dirs.stateDir)).toBe(false);
  });
});

/* ========================================================================== */
/* Antigravity model query only                                               */
/* ========================================================================== */

describe("antigravity models-only isolated proof", () => {
  it("queries backend model state in a fresh workspace session with zero prompts and isolated launch", async () => {
    const fixture = agyFixture("agy-positive", { configCopy: true });
    const fake = makeFakeAcp();
    const res: any = await runAntigravityModelProof(agyRunOptions(fixture, fake));

    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.status).toBe("models-verified");
    expect(res.sendsAttempted).toBe(0);
    expect(res.mode).toBe("antigravity-models-only");
    expect(res.models).toMatchObject({
      supported: true,
      hashAlgorithm: "sha256-utf8",
      currentPresent: true,
      availableCount: 2,
      availableUnique: true,
      currentInAvailable: true,
    });
    expect(res.models.currentSha256).toBe(sha256("magpie-current-x"));
    expect(res.models.availableSha256).toEqual([sha256("magpie-current-x"), sha256("magpie-alt-y")]);
    expect(res.models.configIdSha256).toBe(sha256("model"));
    expect(res.session).toMatchObject({ created: true, sessionIdLength: "sess-synthetic-0001".length });
    expect(res.session.sessionIdSha256).toBe(sha256("sess-synthetic-0001"));
    expect(res.handshake.agentName).toBe("Synthetic ACP Server");
    expect(res.handshake.permissions.allow_once).toBe(0);

    // Only the two allowed session operations were invoked, exactly once each.
    expect(res.calls.newSession).toBe(1);
    expect(res.calls.readModel).toBe(1);
    for (const forbidden of ["prompt", "enqueuePrompt", "setModel", "loadSession", "refreshSession", "listSessions", "cancel"]) {
      expect(res.calls[forbidden]).toBe(0);
      expect(fake.calls[forbidden]).toBe(0);
    }
    expect(fake.calls.acquire).toBe(1);
    expect(fake.calls.close).toBe(1);
    expect(fake.calls.shutdown).toBe(1);
    expect(fake.calls.prompt).toBe(0);
    expect(fake.client.initialized.agentCapabilities.loadSession).toBe(true);
    expect(res.checks).toMatchObject({
      handshakeOk: true,
      freshWorkspaceSessionCreated: true,
      modelsReported: true,
      currentModelReported: true,
      zeroPrompts: true,
      zeroModelChanges: true,
      zeroExistingSessionReads: true,
      permissiveActionsZero: true,
      poolClosedAndEmpty: true,
    });
    expect(res.close.poolCloseOk).toBe(true);
    expect(res.close.poolExit).toMatchObject({ exitCode: 0, forced: false, treeExited: true });
    expect(res.close.shutdownOk).toBe(true);
    expect(res.close.poolSizeAfter).toBe(0);
    expect(res.cleanupOk).toBe(true);
    expect(fs.existsSync(fixture.dirs.tempRoot)).toBe(false);

    // Launch isolation: trusted resolver result only, --gemini-dir, reject policy, scrubbed env.
    expect(fake.seen.launches).toHaveLength(1);
    const launch = fake.seen.launches[0];
    expect(launch.command).toBe(fs.realpathSync.native(fixture.agyExe));
    expect(launch.args).toEqual(["acp", "--gemini-dir", fs.realpathSync.native(fixture.configDir as string)]);
    expect(launch.permissionPolicy).toBe("reject");
    expect(launch.cwd).toBe(launch.cwd); // canonical absolute path
    expect(path.isAbsolute(launch.cwd)).toBe(true);
    expect(fake.seen.sessionCwd).toBe(launch.cwd);
    expect(fake.seen.workspaceEmptyAtAcquire).toBe(0);
    expect(fake.seen.configEmptyAtAcquire).toBe(1); // the config copy fixture has one synthetic marker file (never read by the tool)
    expect(launch.env.ANTIGRAVITY_HOME).toBe(fs.realpathSync.native(fixture.configDir as string));
    expect(launch.env.USERPROFILE).toBe(fixture.dirs.fakeHome);
    expect(launch.env.DSH_SOURCE).toBeUndefined(); // tombstoned, never passed to the child
    expect(launch.env.HTTP_PROXY).toBeUndefined();
    expect(res.isolation.configMode).toBe("isolated-copy");
    expect(res.isolation.workspaceFreshEmpty).toBe(true);
    expect(res.isolation.envTombstones).toBeGreaterThan(0);

    // Evidence and ledger never contain raw model ids, session ids or config paths.
    const evidenceText = JSON.stringify(res);
    const ledgerText = fs.readFileSync(path.join(fixture.dirs.stateDir, "ledger.json"), "utf8");
    for (const sensitive of [
      "magpie-current-x", "magpie-alt-y", "sess-synthetic-0001", fixture.configDir as string,
      fixture.agyExe, fixture.dirs.codexHome,
    ]) {
      expect(evidenceText).not.toContain(sensitive);
      expect(ledgerText).not.toContain(sensitive);
    }
    const ledger = readLedger(fixture.dirs.stateDir);
    expect(ledger.app).toBe("antigravity");
    expect(ledger.schema).toBe(LEDGER_SCHEMA);
    expect(ledger.history).toHaveLength(0);
    expect(ledger.sendsAttempted).toBe(0);
    expect(ledger.runs).toHaveLength(1);
    expect(ledger.runs[0]).toMatchObject({ app: "antigravity", ok: true, exitCode: 0, status: "models-verified", sendsAttempted: 0 });
    expect(fs.existsSync(path.join(fixture.dirs.stateDir, "ledger.lock"))).toBe(false);
  });

  it("uses a fresh empty config directory when no isolated copy is provided, and repeats cleanly across runs", async () => {
    const fixture = agyFixture("agy-fresh-config");
    const fake1 = makeFakeAcp();
    const first: any = await runAntigravityModelProof(agyRunOptions(fixture, fake1));
    expect(first.ok).toBe(true);
    expect(first.exitCode).toBe(0);
    expect(first.isolation.configMode).toBe("fresh-empty");
    const launch = fake1.seen.launches[0];
    expect(launch.args[0]).toBe("acp");
    expect(launch.args[1]).toBe("--gemini-dir");
    expect(fake1.seen.configEmptyAtAcquire).toBe(0);
    expect(fs.existsSync(fixture.dirs.tempRoot)).toBe(false);

    // Read-only query entry: a second run on a fresh temp root is allowed and counted.
    const fake2 = makeFakeAcp();
    const second: any = await runAntigravityModelProof(agyRunOptions(fixture, fake2));
    expect(second.ok).toBe(true);
    expect(second.exitCode).toBe(0);
    const ledger = readLedger(fixture.dirs.stateDir);
    expect(ledger.runs).toHaveLength(2);
    expect(ledger.history).toHaveLength(0);
    expect(ledger.sendsAttempted).toBe(0);
    expect(ledger.sendsConfirmed).toBe(0);
  });

  it("blocks with an auth reason class when the server requires authentication; zero sessions and clean shutdown", async () => {
    const fixture = agyFixture("agy-auth-blocked", { configCopy: true });
    const fake = makeFakeAcp({
      acquireError: Object.assign(new Error("Authentication required (-32000)"), { name: "Error" }),
    });
    const res: any = await runAntigravityModelProof(agyRunOptions(fixture, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("blocked");
    expect(res.failure).toMatchObject({ code: "blocked", step: "acquire", errorClass: "auth-required" });
    expect(res.sendsAttempted).toBe(0);
    expect(res.session).toBeUndefined();
    expect(res.calls.newSession).toBe(0);
    expect(res.calls.prompt).toBe(0);
    expect(fake.calls.acquire).toBe(1);
    expect(fake.calls.newSession).toBe(0);
    expect(fake.calls.prompt).toBe(0);
    expect(res.close.shutdownOk).toBe(true);
    expect(res.close.poolSizeAfter).toBe(0);
    expect(res.cleanupOk).toBe(true);
    expect(fs.existsSync(fixture.dirs.tempRoot)).toBe(false);
    // Raw message (which could carry account hints or paths) never reaches evidence.
    expect(JSON.stringify(res)).not.toContain("Authentication required");
    expect(JSON.stringify(res)).not.toContain("-32000");
  });

  it("reports models-unavailable without sending when the server exposes no model state", async () => {
    const fixture = agyFixture("agy-models-null", { configCopy: true });
    const fake = makeFakeAcp({ modelState: null });
    const res: any = await runAntigravityModelProof(agyRunOptions(fixture, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("models-unavailable");
    expect(res.models).toMatchObject({ supported: false, currentPresent: false, currentInAvailable: false, availableCount: 0 });
    expect(res.calls.newSession).toBe(1);
    expect(res.calls.readModel).toBe(1);
    expect(res.calls.prompt).toBe(0);
    expect(fake.calls.prompt).toBe(0);
    expect(res.close.poolCloseOk).toBe(true);
    expect(res.close.shutdownOk).toBe(true);
    expect(res.cleanupOk).toBe(true);
    expect(fixture.calls ?? true).toBe(true);
  });

  it("fails honestly for empty or inconsistent model state and still closes/cleans", async () => {
    const emptyFixture = agyFixture("agy-models-empty", { configCopy: true });
    const emptyFake = makeFakeAcp({ modelState: { configId: "model", current: "only", available: [] } });
    const empty: any = await runAntigravityModelProof(agyRunOptions(emptyFixture, emptyFake));
    expect(empty.ok).toBe(false);
    expect(empty.exitCode).toBe(1);
    expect(empty.status).toBe("models-empty");
    expect(empty.cleanupOk).toBe(true);
    expect(empty.calls.prompt).toBe(0);

    const oddFixture = agyFixture("agy-models-odd", { configCopy: true });
    const oddFake = makeFakeAcp({ modelState: { configId: "model", current: "missing-current", available: ["other-a", "other-b"] } });
    const odd: any = await runAntigravityModelProof(agyRunOptions(oddFixture, oddFake));
    expect(odd.ok).toBe(false);
    expect(odd.exitCode).toBe(1);
    expect(odd.status).toBe("current-model-not-listed");
    expect(odd.models.currentInAvailable).toBe(false);
    expect(odd.cleanupOk).toBe(true);
    expect(oddFake.calls.prompt).toBe(0);
    expect(odd.close.poolCloseOk).toBe(true);
    expect(odd.close.shutdownOk).toBe(true);
  });

  it("refuses the real default antigravity profile directory before acquiring any pool", async () => {
    const fixture = agyFixture("agy-real-profile", { configCopy: true });
    const realUnderFakeHome = path.join(fixture.dirs.fakeHome, ".gemini", "antigravity");
    fs.mkdirSync(realUnderFakeHome, { recursive: true });
    const fake = makeFakeAcp();
    const res: any = await runAntigravityModelProof(agyRunOptions(fixture, fake, { agyConfigDir: realUnderFakeHome }));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.status).toBe("refused:agy-config-not-isolated");
    expect(res.refusedReason).toBe("agy-config-not-isolated");
    expect(fake.calls.acquire).toBe(0);
    expect(fake.calls.prompt).toBe(0);
    expect(res.cleanupOk).toBe(true);

    // Also refuse ~/.gemini itself and ANTIGRAVITY_HOME pointing at the real profile.
    const fake2 = makeFakeAcp();
    const geminiRoot = path.join(fixture.dirs.fakeHome, ".gemini");
    const res2: any = await runAntigravityModelProof(agyRunOptions(fixture, fake2, { agyConfigDir: geminiRoot }));
    expect(res2.status).toBe("refused:agy-config-not-isolated");
    const fake3 = makeFakeAcp();
    const envWithHome = { ...fixture.env, ANTIGRAVITY_HOME: fixture.configDir as string };
    const res3: any = await runAntigravityModelProof(agyRunOptions(fixture, fake3, { env: envWithHome }));
    expect(res3.status).toBe("refused:agy-config-not-isolated");
    expect(fake2.calls.acquire + fake3.calls.acquire).toBe(0);
  });

  it("refuses when the trusted agy executable cannot be resolved and never accepts an external path option", async () => {
    const fixture = agyFixture("agy-not-found", { configCopy: true });
    const fake = makeFakeAcp();
    const res: any = await runAntigravityModelProof(agyRunOptions(fixture, fake, { resolveAgy: () => null }));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.status).toBe("refused:agy-not-found");
    expect(fake.calls.acquire).toBe(0);
    expect(fs.existsSync(fixture.dirs.stateDir)).toBe(false);

    expect(() => parseProofArgs(["antigravity", "--state-dir", "s", "--executable", "C:/x/agy.exe"])).toThrowError(ProofUsageError);
    try {
      parseProofArgs(["antigravity", "--state-dir", "s", "--executable", "C:/x/agy.exe"]);
      throw new Error("should not reach");
    } catch (error: any) {
      expect(error.code).toBe("option-not-allowed");
    }
    expect(() => parseProofArgs(["codex", "--state-dir", "s", "--agy-config-dir", "d"])).toThrowError(ProofUsageError);
    expect(() => parseProofArgs(["codex"])).toThrowError(ProofUsageError);
    expect(() => parseProofArgs(["chatgpt", "--state-dir", "s"])).toThrowError(ProofUsageError);
    const parsed: any = parseProofArgs(["codex", "--state-dir", "s", "--temp-root", "t", "--completion-ms", "1234"]);
    expect(parsed).toMatchObject({ app: "codex", stateDir: "s", tempRoot: "t", completionMs: 1234 });
    const parsedAgy: any = parseProofArgs(["antigravity", "--state-dir", "s", "--timeout-ms", "900"]);
    expect(parsedAgy).toMatchObject({ app: "antigravity", stateDir: "s", timeoutMs: 900 });
    expect(parseProofArgs(["--help"]).help).toBe(true);
  });

  it("reports a pool close failure as failed verification while still shutting down and cleaning up", async () => {
    const fixture = agyFixture("agy-close-fail", { configCopy: true });
    const fake = makeFakeAcp({ closeError: new Error("synthetic close failure") });
    const res: any = await runAntigravityModelProof(agyRunOptions(fixture, fake));
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.status).toBe("pool-close-failed");
    expect(res.close.poolCloseOk).toBe(false);
    expect(res.close.shutdownOk).toBe(true);
    expect(res.calls.prompt).toBe(0);
    expect(res.cleanupOk).toBe(true);
    expect(fake.calls.prompt).toBe(0);
  });
});

/* ========================================================================== */
/* CLI default safety                                                         */
/* ========================================================================== */

describe("CLI default safety (no real application is started)", () => {
  const runCli = (args: string[], cwd: string, env: Record<string, string>) => spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });

  function cliEnv(dirs: CaseDirs): Record<string, string> {
    return {
      SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
      TEMP: dirs.base,
      TMP: dirs.base,
      PATH: "",
      USERPROFILE: dirs.fakeHome,
      LOCALAPPDATA: dirs.localAppData,
    };
  }

  it("prints usage and returns 2 on a bare invocation without creating anything", () => {
    const dirs = caseDirs("cli-bare");
    const before = fs.readdirSync(dirs.base).sort();
    const res = runCli([], dirs.base, cliEnv(dirs));
    expect(res.status).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("usage-error");
    expect(res.stderr).toContain("codex");
    expect(fs.readdirSync(dirs.base).sort()).toEqual(before);
  });

  it("prints usage and returns 0 for --help", () => {
    const dirs = caseDirs("cli-help");
    const res = runCli(["--help"], dirs.base, cliEnv(dirs));
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("codex");
    expect(res.stdout).toContain("antigravity");
    expect(res.stdout).toContain("--state-dir");
  });

  it("refuses codex without CODEX_HOME, does not create the state dir and never falls back to HOME", () => {
    const dirs = caseDirs("cli-codex-no-home");
    const res = runCli(["codex", "--state-dir", dirs.stateDir], dirs.base, cliEnv(dirs));
    expect(res.status).toBe(2);
    const parsed = JSON.parse(res.stdout.trim());
    expect(parsed).toMatchObject({ ok: false, exitCode: 2, status: "refused:codex-home-required", sendsAttempted: 0 });
    expect(parsed.failure).toBeUndefined();
    expect(fs.existsSync(dirs.stateDir)).toBe(false);
    expect(fs.existsSync(path.join(dirs.fakeHome, ".codex"))).toBe(false);
  });

  it("refuses antigravity when no trusted agy exists and rejects --executable as usage error", () => {
    const dirs = caseDirs("cli-agy-missing");
    const res = runCli(["antigravity", "--state-dir", dirs.stateDir], dirs.base, cliEnv(dirs));
    expect(res.status).toBe(2);
    const parsed = JSON.parse(res.stdout.trim());
    expect(parsed).toMatchObject({ ok: false, exitCode: 2, status: "refused:agy-not-found", sendsAttempted: 0 });
    expect(fs.existsSync(dirs.stateDir)).toBe(false);

    const dirs2 = caseDirs("cli-executable-option");
    const res2 = runCli(["codex", "--state-dir", dirs2.stateDir, "--executable", "C:/fake/codex.exe"], dirs2.base, cliEnv(dirs2));
    expect(res2.status).toBe(2);
    expect(res2.stderr).toContain("usage-error");
    expect(fs.existsSync(dirs2.stateDir)).toBe(false);
  });
});

/* ========================================================================== */
/* Production module loaders (offline import only, nothing executed)          */
/* ========================================================================== */

describe("production module loaders (offline import only)", () => {
  it("plain Node can load the real Codex driver factory and the real ACP pool class via the script's loaders", () => {
    const dshSource = process.env.DSH_SOURCE;
    expect(typeof dshSource).toBe("string");
    const code = [
      `const m = await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});`,
      "const codex = await m.loadProductionCodexFactory();",
      "const pool = await m.loadProductionAcpPool(process.env);",
      "console.log('LOADERS', typeof codex, typeof pool);",
    ].join(" ");
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, DSH_SOURCE: dshSource as string },
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("LOADERS function function");
  });
});
