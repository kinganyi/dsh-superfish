#!/usr/bin/env node
// Independent smoke test. No SuperFish database, models, or actual credentials.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const { createProjectSecretCodec } = await import(
  pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href
);

const { seal, open, supported, dispose } = createProjectSecretCodec();

const scope = "library";
const id = randomUUID();
const text = "\uFEFF\t  演示🪼\r\n'\"$(throw 42)\0" + randomUUID() + " \n";
const prefix = "dpapi-user-v1:";
const canUse = supported();

for (const invalid of ["", null, true, "\udc00", "密".repeat(5462), "x".repeat(16385)]) {
  await assert.rejects(seal(scope, id, invalid), /非空文本/);
}
for (const invalid of ["", " ", null, id.repeat(20), "\ud800"]) {
  await assert.rejects(seal(invalid, id, text), /归属标识/);
  await assert.rejects(seal(scope, invalid, text), /归属标识/);
}
for (const invalid of ["", null, text, "dpapi-user-v2:AA==", prefix, prefix + "AA", prefix + "AA==\n",
                       prefix + "AB==", prefix + "AAAA".repeat(12_000)]) {
  await assert.rejects(open(scope, id, invalid), /无法解密此凭据/);
}

// Simulate an unavailable OS service. There must be no plaintext fallback.
const root = process.env.SystemRoot;
try {
  delete process.env.SystemRoot;
  assert.equal(supported(), false);
  await assert.rejects(seal(scope, id, text), /无法使用 Windows 用户凭据保护/);
  await assert.rejects(open(scope, id, prefix + "AA=="), /无法使用 Windows 用户凭据保护/);
} finally {
  if (root !== undefined) process.env.SystemRoot = root;
}

if (canUse) {
  const start = performance.now();
  const envelope = await seal(scope, id, text);
  const firstMs = Math.round(performance.now() - start);
  assert.equal(envelope.startsWith(prefix), true);
  const blob = Buffer.from(envelope.slice(prefix.length), "base64");
  assert.equal(blob.includes(Buffer.from(text)), false);
  assert.notEqual(envelope, await seal(scope, id, text));
  assert.equal(await open(scope, id, envelope), text);

  // Scope and item are independently bound even for identical plaintext.
  const corrupt = Buffer.from(blob);
  corrupt[corrupt.length - 12] ^= 0x80;
  for (const args of [
    [scope + id[0], id.slice(1), envelope],
    [scope, randomUUID(), envelope],
    [scope, id, prefix + corrupt.toString("base64")],
    [scope, id, prefix + blob.subarray(0, 64).toString("base64")],
  ]) {
    await assert.rejects(open(...args), (err) => {
      assert.match(err.message, /^无法解密此凭据/);
      assert.equal(err.cause, undefined);
      assert.equal(err.stack.includes(envelope), false);
      assert.equal(err.stack.includes(text), false);
      return true;
    });
  }
  const maxSize = "🪼".repeat(4096);
  assert.equal(await open(scope, id, await seal(scope, id, maxSize)), maxSize);
  const warm = performance.now();
  const series = Array.from({ length: 12 }, () => randomUUID());
  const envelopes = await Promise.all(series.map(v => seal(scope, v, v)));
  const results = await Promise.all(envelopes.map((v, i) => open(scope, series[i], v)));
  assert.deepEqual(results, series);
  console.log({ firstMs, warm24Ms: Math.round(performance.now() - warm) });
  const pending = open(scope, id, envelope);
  dispose();
  await assert.rejects(pending, /无法使用/);
  await assert.rejects(seal(scope, id, text), /无法使用/);
}
dispose();

if (canUse) {
  // O-3.6: the helper has an injectable spawn seam and shortened deadlines for tests.
  // Fake children speak the same 4-byte length frame using XOR with the 32-byte binding.
  const echoHelper = [
    "let buf = Buffer.alloc(0); let need = -1; let header = 0;",
    "process.stdin.on('data', chunk => {",
    "  buf = Buffer.concat([buf, chunk]);",
    "  for (;;) {",
    "    if (need < 0) { if (buf.length < 4) return; header = buf.readInt32LE(0); buf = buf.subarray(4); need = Math.abs(header); }",
    "    if (buf.length < need) return;",
    "    const body = buf.subarray(0, need); buf = buf.subarray(need);",
    "    const out = Buffer.from(body.subarray(32));",
    "    for (let i = 0; i < out.length; i++) out[i] ^= body[i % 32];",
    "    const len = Buffer.alloc(4); len.writeUInt32LE(out.length);",
    "    process.stdout.write(Buffer.concat([len, out]));",
    "    need = -1;",
    "  }",
    "});",
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const spawnNode = (code) => () => spawn(process.execPath, ["-e", code], {
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });

  // (a) helper exits abnormally before answering: both operations reject (no plaintext fallback).
  const exited = createProjectSecretCodec({ spawnProcess: spawnNode("process.exit(7);"), jobTimeoutMs: 2000 });
  await assert.rejects(exited.seal(scope, id, text), /无法使用 Windows 用户凭据保护/);
  await assert.rejects(exited.open(scope, id, prefix + "AA=="), /无法使用 Windows 用户凭据保护/);
  exited.dispose();

  // (b) helper hangs past the per-job deadline: the in-flight job is rejected and the child killed.
  let hangChild;
  const hanging = createProjectSecretCodec({
    spawnProcess: () => (hangChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    })),
    jobTimeoutMs: 120,
    idleTimeoutMs: 5000,
  });
  const hangStart = performance.now();
  await assert.rejects(hanging.seal(scope, id, text), /无法使用 Windows 用户凭据保护/);
  const hangMs = performance.now() - hangStart;
  assert.ok(hangMs < 2000, `injected 120ms job deadline should reject quickly, took ${Math.round(hangMs)}ms`);
  await delay(50);
  assert.ok(hangChild && (hangChild.killed || hangChild.exitCode !== null), "timed-out helper should be killed");
  hanging.dispose();

  // (c) a working helper serves a round-trip, exits after the injected idle window, and the next call
  // starts a fresh helper. Without the idle timer the first child would remain alive and this fails.
  const spawned = [];
  const idling = createProjectSecretCodec({
    spawnProcess: () => {
      const child = spawn(process.execPath, ["-e", echoHelper], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      spawned.push(child);
      return child;
    },
    jobTimeoutMs: 3000,
    idleTimeoutMs: 80,
  });
  const env = await idling.seal(scope, id, text);
  assert.equal(spawned.length, 1, "first seal should start one helper");
  assert.equal(await idling.open(scope, id, env), text, "fake helper round-trip must decode");
  await delay(300);
  assert.ok(spawned[0].killed || spawned[0].exitCode !== null, "idle helper should exit after the injected idle timeout");
  await idling.seal(scope, id, text);
  assert.equal(spawned.length, 2, "a new helper starts after the idle exit");
  idling.dispose();
  for (const child of spawned) if (child.exitCode === null && !child.killed) child.kill();
  console.log({ fakeSpawn: "exit/timeout/idle-exit PASS", hangMs: Math.round(hangMs) });
}
console.log(JSON.stringify({
  status: "PASS",
  inputValidation: true,
  unavailablePlatform: "denied",
  currentUserRoundTripAndTamperChecks: canUse ? "PASS" : "SKIP (Windows PowerShell unavailable)",
  childFailurePaths: canUse ? "PASS (injected fake helper)" : "SKIP (Windows PowerShell unavailable)",
}));
