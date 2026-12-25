import { describe, expect, it } from "vitest";
import {
  isExpectedMutationFailure,
  runSelfTest,
  summarizeMutationResults,
} from "../scripts/verify-3.0-p0-security.mjs";

const failure = (...failures: unknown[]) => ({ status: "fail", failures });
const digest = "Error: tamper digest check failed: {\"s\":\"succeeded\",\"e\":null,\"h\":1}";

describe("P0 self-test: only a target assertion is evidence", () => {
  it("imports the guarded CLI without running the mutation suite", () => {
    expect(runSelfTest).toBeTypeOf("function");
  });

  it.each([
    "AssertionError [ERR_ASSERTION]: expected an explicit rejection",
    "AssertionError: expected 0 to be 1",
    "Error: timeout close fields wrong: APPROVAL_TIMEOUT",
    "Error: abort close fields wrong: pending\n    at runSecT05 (file:///tmp/TypeError/test.mjs:886:13)\n    at ModuleJob.run (node:internal/modules/esm/module_job:1:1)",
    digest,
  ])("accepts assertion evidence, not the contents of stack-frame paths: %s", (text) => {
    expect(isExpectedMutationFailure(failure(text))).toBe(true);
  });

  it.each([
    [null], [undefined], [{}], [{ status: "pass", failures: [digest] }],
    [{ status: "fail" }], [{ status: "fail", failures: digest }],
    [failure()], [failure("  ")], [failure(null)], [failure({ message: digest })],
    [failure("Error\n    at Object.call (file:///test.mjs:1:1)")],
  ])("rejects missing or invalid failure evidence %#", (result) => {
    expect(isExpectedMutationFailure(result)).toBe(false);
  });

  it.each([
    "SyntaxError: Unexpected token '}'",
    "Error: Unexpected token in imported file",
    "Error: Cannot find module './missing.js'",
    "Error [ERR_MODULE_NOT_FOUND]: missing dependency",
    "Error: Cannot find package 'missing' imported from test.mjs",
    "TypeError: importModule is not a function",
    "TypeError: helper is not a function",
    "ReferenceError: missing is not defined",
    "Error: top-level execution failed",
    "Error: build-artifact-check exit null: ",
    "Error: Test timed out in 5000ms",
    "Error: spawnSync node ETIMEDOUT",
    "TimeoutError: deadline exceeded",
    "Error: timeout",
    "Error: Timeout of 5000ms exceeded",
    "Error: script exited with code 1",
    "Error: Command failed: node test.mjs",
    "Error: node:internal/modules/esm/resolve:123",
    "Error: Unhandled rejection",
    "Error: wrapper failed\nCaused by: SyntaxError: invalid syntax",
  ])("does not credit a runner or loader failure: %s", (text) => {
    expect(isExpectedMutationFailure(failure(text))).toBe(false);
    // A crash invalidates the evidence, even if an assertion was also reported first.
    expect(isExpectedMutationFailure(failure(digest, text))).toBe(false);
    expect(isExpectedMutationFailure(failure(text, digest))).toBe(false);
  });

  it("distinguishes the two assertions inside SEC-T13 and rejects unrelated setup errors", () => {
    const name = "action-digest-check-removed";
    expect(isExpectedMutationFailure(failure(digest), name)).toBe(true);
    expect(isExpectedMutationFailure(failure(digest), "ticket-status-cas-removed")).toBe(false);
    expect(isExpectedMutationFailure(failure("Error: submit concurrent ticket failed"), name)).toBe(false);
    expect(isExpectedMutationFailure(failure(digest, "SyntaxError: failed"), name)).toBe(false);
    expect(isExpectedMutationFailure(failure(digest), "unknown")).toBe(false);
  });

  it("never accepts a bare loopback Error as the owner-id rejection", () => {
    const name = "owner-principal-id-required-again";
    expect(isExpectedMutationFailure(failure("Error\n    at Object.call (file:///test.mjs:1:1)"), name)).toBe(false);
    expect(isExpectedMutationFailure(failure("Error: DSH built-in owner peer without principal.id was rejected: HTTP 403 OWNER_REQUIRED"), name)).toBe(true);
  });
});

// Keep the fixture independent of the production registry: deleting or renaming a member
// there must not silently change the expected set here as well.
const complete = [
  "flag-hook-readded", "sec-t15-join-obfuscated-flag", "weakmap-check-removed",
  "ticket-status-cas-removed", "action-digest-check-removed", "abort-reason-owner-cancelled",
  "owner-principal-id-required-again", "insert-guard-trigger-dropped", "cutover-guard-removed",
  "ai_task_guard_disabled", "action-card-caller-accepts-missing",
].map((name) => ({ name, caught: true }));
const baseline = { ok: true, passedCases: Array.from({ length: 15 }, (_, i) => `SEC-T${String(i + 1).padStart(2, "0")}`) };

describe("P0 self-test: exact mutation manifest and verdict", () => {
  it("requires all eleven distinct names, independent of reporting order", () => {
    expect(summarizeMutationResults(baseline, [...complete].reverse())).toMatchObject({ ok: true, manifestOk: true });
  });

  it.each([
    ["empty", []],
    ["missing", complete.slice(1)],
    ["duplicate replacing a member", [...complete.slice(1), complete[1]!]],
    ["renamed", [...complete.slice(1), { name: "other", caught: true }]],
    ["extra", [...complete, { name: "extra", caught: true }]],
  ] as const)("fails closed for an all-true but %s run", (_label, mutations) => {
    expect(summarizeMutationResults(baseline, mutations)).toMatchObject({ ok: false, manifestOk: false });
  });

  it("does not confuse manifest integrity with all-caught or a green baseline", () => {
    const missed = complete.map((m, i) => i === 0 ? { ...m, caught: false } : m);
    expect(summarizeMutationResults(baseline, missed)).toMatchObject({ ok: false, manifestOk: true });
    expect(summarizeMutationResults({ ...baseline, ok: false }, complete)).toMatchObject({ ok: false, manifestOk: true });
  });
});
