import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPANION_V2_CONFIG_FILENAME,
  COMPANION_V2_DEFAULT_WINDOW_SOURCE,
  COMPANION_V2_ESTIMATE_COUNTER_ID,
  loadCompanionV2Config,
} from "../src/host/companion-v2-config.ts";
import { CONTEXT_CHAR_ESTIMATE_COUNTER_ID } from "../src/app/companion-context.ts";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best effort */
    }
  }
});

function configDir(content?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-companion-v2-config-"));
  dirs.push(dir);
  if (content !== undefined) {
    const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
    writeFileSync(join(dir, COMPANION_V2_CONFIG_FILENAME), text, "utf8");
  }
  return dir;
}

function enabled(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    context: {
      inputWindowTokens: 4096,
      outputReserveTokens: 512,
      safetyMarginTokens: 128,
      toolSchemaReserveTokens: 256,
      stream: true,
    },
    attempt: true,
    ...overrides,
  };
}

describe("Companion V2 local config — default off and strict validation", () => {
  it("C01: a missing file is disabled and allocates no budget object", () => {
    const result = loadCompanionV2Config(configDir());
    expect(result).toEqual({ enabled: false, reason: "missing" });
    expect("tokenBudget" in result).toBe(false);
  });

  it("C02: explicit disabled (and absent enabled) ignore unrelated fields and stay disabled", () => {
    const explicit = loadCompanionV2Config(configDir({
      enabled: false,
      context: { inputWindowTokens: -1 },
      attempt: "yes",
      apiKey: "totally-not-read",
      extra: true,
    }));
    expect(explicit).toEqual({ enabled: false, reason: "disabled" });
    const absent = loadCompanionV2Config(configDir({ context: {}, attempt: true }));
    expect(absent).toEqual({ enabled: false, reason: "disabled" });
  });

  it("C03: enabled must be boolean true; a string or number is rejected without enabling", () => {
    expect(loadCompanionV2Config(configDir({ enabled: "true" }))).toMatchObject({
      enabled: false, reason: "invalid", code: "invalid_enabled",
    });
    expect(loadCompanionV2Config(configDir({ enabled: 1 }))).toMatchObject({
      enabled: false, reason: "invalid", code: "invalid_enabled",
    });
  });

  it("C04: malformed JSON is disabled with a content-free code and never echoes secrets", () => {
    const result = loadCompanionV2Config(configDir('{ "enabled": true, "apiKey": "sk-secret-123" THIS_IS_BROKEN'));
    expect(result).toEqual({ enabled: false, reason: "invalid", code: "invalid_json" });
    expect(JSON.stringify(result)).not.toContain("sk-secret-123");
  });

  it("C05: non-object JSON roots are rejected", () => {
    for (const raw of ["[]", "null", '"hello"', "42"]) {
      expect(loadCompanionV2Config(configDir(raw))).toEqual({
        enabled: false, reason: "invalid", code: "invalid_root",
      });
    }
  });

  it("C06: unknown keys at the root or inside context reject the whole document, including apiKey", () => {
    const root = loadCompanionV2Config(configDir({ ...enabled(), apiKey: "sk-do-not-echo" }));
    expect(root).toEqual({ enabled: false, reason: "invalid", code: "unknown_key" });
    expect(JSON.stringify(root)).not.toContain("sk-do-not-echo");
    const nested = enabled();
    (nested.context as Record<string, unknown>).tokenizer = "guess";
    expect(loadCompanionV2Config(configDir(nested))).toEqual({
      enabled: false, reason: "invalid", code: "unknown_key",
    });
  });

  it("C07: context must be a plain object and is required whenever enabled is true", () => {
    for (const context of [undefined, null, [], "context"]) {
      expect(loadCompanionV2Config(configDir({ enabled: true, context, attempt: true }))).toEqual({
        enabled: false, reason: "invalid", code: "invalid_context",
      });
    }
  });

  it("C08: every token field rejects wrong types, non-integers, NaN/Infinity and below-minimum values", () => {
    const base = enabled();
    const cases: Array<[string, unknown]> = [
      ["inputWindowTokens", 511],
      ["inputWindowTokens", 512.5],
      ["inputWindowTokens", "4096"],
      ["outputReserveTokens", 0],
      ["outputReserveTokens", -1],
      ["safetyMarginTokens", -1],
      ["safetyMarginTokens", 1.5],
      ["toolSchemaReserveTokens", -1],
      ["toolSchemaReserveTokens", null],
    ];
    for (const [key, value] of cases) {
      const candidate = { ...base, context: { ...(base.context as Record<string, unknown>), [key]: value } };
      expect(loadCompanionV2Config(configDir(candidate)), `${key}=${String(value)}`).toMatchObject({
        enabled: false, reason: "invalid", code: "invalid_range",
      });
    }
  });

  it("C09: reserves that exhaust or exceed the explicitly configured window are rejected", () => {
    const context = {
      inputWindowTokens: 512,
      outputReserveTokens: 500,
      safetyMarginTokens: 12,
      toolSchemaReserveTokens: 0,
    };
    expect(loadCompanionV2Config(configDir({ enabled: true, context, attempt: true }))).toEqual({
      enabled: false, reason: "invalid", code: "reserves_exhaust_window",
    });
    const over = { ...context, outputReserveTokens: 900 };
    expect(loadCompanionV2Config(configDir({ enabled: true, context: over, attempt: true }))).toEqual({
      enabled: false, reason: "invalid", code: "reserves_exhaust_window",
    });
  });

  it("C10: only the exported deterministic estimate counter id is accepted", () => {
    expect(COMPANION_V2_ESTIMATE_COUNTER_ID).toBe(CONTEXT_CHAR_ESTIMATE_COUNTER_ID);
    expect(COMPANION_V2_ESTIMATE_COUNTER_ID).toBe("estimate:utf-16-code-units-v1");
    const base = enabled();
    for (const counterId of ["estimate:utf-16-code-units-v2", "tiktoken:o200k", 123, null]) {
      const candidate = { ...base, context: { ...(base.context as Record<string, unknown>), counterId } };
      expect(loadCompanionV2Config(configDir(candidate))).toEqual({
        enabled: false, reason: "invalid", code: "unsupported_counter_id",
      });
    }
  });

  it("C11: attempt/stream must be booleans and stream requires attempt:true", () => {
    expect(loadCompanionV2Config(configDir({ ...enabled(), attempt: "true" }))).toMatchObject({
      enabled: false, reason: "invalid", code: "invalid_type",
    });
    const base = enabled();
    const badStream = { ...base, context: { ...(base.context as Record<string, unknown>), stream: "yes" } };
    expect(loadCompanionV2Config(configDir(badStream))).toMatchObject({
      enabled: false, reason: "invalid", code: "invalid_type",
    });
    for (const attempt of [undefined, false]) {
      const candidate = enabled({ attempt });
      expect(loadCompanionV2Config(configDir(candidate))).toEqual({
        enabled: false, reason: "invalid", code: "stream_requires_attempt",
      });
    }
  });

  it("C12: valid enabled config normalizes defaults and builds an explicit estimate-not-provider-exact budget", () => {
    const result = loadCompanionV2Config(configDir({
      enabled: true,
      context: {
        inputWindowTokens: 8192,
        outputReserveTokens: 1000,
        safetyMarginTokens: 32,
        toolSchemaReserveTokens: 0,
      },
    }));
    expect(result.enabled).toBe(true);
    if (!result.enabled) throw new Error("expected enabled result");
    expect(result.providerExact).toBe(false);
    expect(result.config.attempt).toBe(false);
    expect(result.config.context).toEqual({
      inputWindowTokens: 8192,
      outputReserveTokens: 1000,
      safetyMarginTokens: 32,
      toolSchemaReserveTokens: 0,
      counterId: "estimate:utf-16-code-units-v1",
      stream: false,
      windowSource: COMPANION_V2_DEFAULT_WINDOW_SOURCE,
    });
    expect(result.tokenBudget).toMatchObject({
      contextWindowSource: COMPANION_V2_DEFAULT_WINDOW_SOURCE,
      inputWindowTokens: 8192,
      outputReserveTokens: 1000,
      safetyMarginTokens: 32,
      toolSchemaReserveTokens: 0,
      counterId: "estimate:utf-16-code-units-v1",
    });
    expect(result.tokenBudget.countTokens("a😀")).toBe(3); // UTF-16 code units, not provider tokens
  });

  it("C13: valid owner windowSource is preserved, stream/attempt flags round-trip, and BOM JSON works", () => {
    const candidate = enabled();
    (candidate.context as Record<string, unknown>).windowSource = "owner-declared:lab-window-2026-12";
    const dir = mkdtempSync(join(tmpdir(), "sf-companion-v2-config-"));
    dirs.push(dir);
    writeFileSync(join(dir, COMPANION_V2_CONFIG_FILENAME), `\ufeff${JSON.stringify(candidate)}`, "utf8");
    const result = loadCompanionV2Config(dir);
    expect(result.enabled).toBe(true);
    if (!result.enabled) throw new Error("expected enabled result");
    expect(result.config.attempt).toBe(true);
    expect(result.config.context.stream).toBe(true);
    expect(result.config.context.windowSource).toBe("owner-declared:lab-window-2026-12");
    expect(result.tokenBudget.contextWindowSource).toBe("owner-declared:lab-window-2026-12");
  });

  it("C14: free-text windowSource is still bounded and refuses empty/control-character values", () => {
    const base = enabled();
    for (const windowSource of ["", "   ", "x".repeat(257), "line1\nline2", 42]) {
      const candidate = { ...base, context: { ...(base.context as Record<string, unknown>), windowSource } };
      expect(loadCompanionV2Config(configDir(candidate))).toEqual({
        enabled: false, reason: "invalid", code: "invalid_window_source",
      });
    }
  });

  it("C15: an unreadable path kind / oversized file fails closed, and a test filename override is local", () => {
    const dir = configDir();
    writeFileSync(join(dir, "not-json.json"), "x".repeat(70 * 1024), "utf8");
    expect(loadCompanionV2Config({ stateDirectory: dir, fileName: "not-json.json" })).toEqual({
      enabled: false, reason: "invalid", code: "file_too_large",
    });
    expect(loadCompanionV2Config({ stateDirectory: dir, fileName: "missing.json" })).toEqual({
      enabled: false, reason: "missing",
    });
    // A directory named like the config file is not a readable file.
    const sub = mkdtempSync(join(dir, "sub-"));
    expect(loadCompanionV2Config({ stateDirectory: dir, fileName: sub.slice(dir.length + 1) })).toEqual({
      enabled: false, reason: "invalid", code: "not_a_file",
    });
  });

  it("C16: toolLoop is optional and normalizes to disabled when absent", () => {
    const result = loadCompanionV2Config(configDir(enabled()));
    expect(result.enabled).toBe(true);
    if (!result.enabled) throw new Error("expected enabled result");
    expect(result.config.toolLoop).toEqual({ enabled: false });
  });

  it("C17: toolLoop.enabled true round-trips; false and empty object normalize to disabled", () => {
    const cases: Array<[Record<string, unknown>, boolean]> = [
      [{ enabled: true }, true],
      [{ enabled: false }, false],
      [{}, false],
    ];
    for (const [toolLoop, expected] of cases) {
      const result = loadCompanionV2Config(configDir({ ...enabled(), toolLoop }));
      expect(result.enabled).toBe(true);
      if (!result.enabled) throw new Error("expected enabled result");
      expect(result.config.toolLoop.enabled).toBe(expected);
    }
  });

  it("C18: non-object toolLoop values reject the whole document with invalid_tool_loop", () => {
    for (const toolLoop of [null, [], "true", 1, true]) {
      expect(loadCompanionV2Config(configDir({ ...enabled(), toolLoop }))).toEqual({
        enabled: false, reason: "invalid", code: "invalid_tool_loop",
      });
    }
  });

  it("C19: toolLoop only accepts the enabled key and never accepts a non-boolean enabled", () => {
    expect(loadCompanionV2Config(configDir({
      ...enabled(), toolLoop: { enabled: true, model: "x" },
    }))).toEqual({ enabled: false, reason: "invalid", code: "unknown_key" });
    for (const value of ["true", 1, null]) {
      expect(loadCompanionV2Config(configDir({ ...enabled(), toolLoop: { enabled: value } }))).toEqual({
        enabled: false, reason: "invalid", code: "invalid_type",
      });
    }
  });

  it("C20: a disabled document ignores an arbitrary toolLoop value (never parsed or enabled)", () => {
    expect(loadCompanionV2Config(configDir({ enabled: false, toolLoop: "whatever" }))).toEqual({
      enabled: false, reason: "disabled",
    });
  });

  it("C21: a toolLoop-enabled document still requires the full valid enabled context", () => {
    expect(loadCompanionV2Config(configDir({ enabled: true, toolLoop: { enabled: true } }))).toEqual({
      enabled: false, reason: "invalid", code: "invalid_context",
    });
  });
});
