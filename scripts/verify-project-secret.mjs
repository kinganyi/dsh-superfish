#!/usr/bin/env node
// Independent smoke test. No SuperFish database, models, or actual credentials.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createProjectSecretCodec } from "../src/host/project-secret.ts";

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
console.log(JSON.stringify({
  status: "PASS",
  inputValidation: true,
  unavailablePlatform: "denied",
  currentUserRoundTripAndTamperChecks: canUse ? "PASS" : "SKIP (Windows PowerShell unavailable)",
}));
