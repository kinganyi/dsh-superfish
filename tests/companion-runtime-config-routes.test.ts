/**
 * Owner-only GET/POST routes for the complete default-off companion-v2.json runtime configuration
 * (enabled / attempt / context numeric fields / stream / windowSource; counterId fixed).
 * Real temporary filesystem + real panel handler with fake owner/pet peers; no DB, no model.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { COMPANION_V2_CONFIG_FILENAME, loadCompanionV2Config } from "../src/host/companion-v2-config.ts";
import { CompanionRuntimeConfigService } from "../src/host/companion-runtime-config.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
} from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";

const P = "/superfish/api/companion/tool-capabilities/runtime-config";
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
const COUNTER = "estimate:utf-16-code-units-v1";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-runtime-cfg-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function validDoc(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    context: {
      inputWindowTokens: 4096,
      outputReserveTokens: 512,
      safetyMarginTokens: 128,
      toolSchemaReserveTokens: 256,
      stream: false,
      windowSource: "owner-config:runtime-test.json",
    },
    attempt: false,
    ...extra,
  };
}

function validContext(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    inputWindowTokens: 8192,
    outputReserveTokens: 1024,
    safetyMarginTokens: 256,
    toolSchemaReserveTokens: 512,
    stream: false,
    windowSource: "ui:runtime-config-test",
    ...extra,
  };
}

function body(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { enabled: false, attempt: false, context: validContext(), ...extra };
}

function enabledBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { enabled: true, attempt: false, context: validContext(), confirm: true, ...extra };
}

function writeDoc(dir: string, doc: unknown): string {
  const path = join(dir, COMPANION_V2_CONFIG_FILENAME);
  writeFileSync(path, typeof doc === "string" ? doc : JSON.stringify(doc, null, 2), "utf8");
  return path;
}

function panelFor(service: CompanionRuntimeConfigService | undefined): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    ...(service ? { companionRuntimeConfigService: service } : {}),
    allowUnauthenticatedLocalOwner: false,
  } as never);
}

interface PanelResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
  text: string;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  payload?: unknown,
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = { method, url, headers: {}, ...(payload !== undefined ? { body: payload } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
      return this;
    },
    setHeader(key: string, value: unknown) { result.headers[key.toLowerCase()] = String(value); },
    end(payloadText: unknown) {
      result.text = typeof payloadText === "string" ? payloadText : String(payloadText ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function api(
  handler: PanelRequestHandler,
  method: string,
  payload?: unknown,
  peer: WebServerPeerLike | undefined = OWNER_PEER,
): Promise<PanelResponse> {
  return invokePanel(handler, peer, method, P, payload);
}

describe("Companion runtime config owner route — snapshot (GET)", () => {
  it("RTC01: missing companion-v2.json is default-off: state missing, editable, null values, fixed counter — GET never creates a file", async () => {
    const dir = tempDir("missing");
    const res = await api(panelFor(new CompanionRuntimeConfigService(dir)), "GET");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const snap = res.body.data;
    expect(snap.state).toBe("missing");
    expect(snap.editable).toBe(true);
    expect(snap.code).toBeNull();
    expect(snap.reloadRequired).toBe(false);
    expect(snap.enabled).toBe(false);
    expect(snap.attempt).toBe(false);
    expect(snap.toolLoopEnabled).toBe(false);
    expect(snap.context).toEqual({
      inputWindowTokens: null,
      outputReserveTokens: null,
      safetyMarginTokens: null,
      toolSchemaReserveTokens: null,
      counterId: COUNTER,
      stream: false,
      windowSource: null,
    });
    expect(snap.limits).toMatchObject({
      inputWindowTokensMin: 512, outputReserveTokensMin: 1, safetyMarginTokensMin: 0,
      toolSchemaReserveTokensMin: 0, maxWindowSourceChars: 256, maxConfigBytes: 65536,
      defaultWindowSource: "owner-config:companion-v2.json", counterId: COUNTER,
    });
    expect(existsSync(join(dir, COMPANION_V2_CONFIG_FILENAME))).toBe(false);
  });

  it("RTC02: a valid enabled document returns the full normalized config incl. attempt, stream, windowSource, toolLoop fact", async () => {
    const dir = tempDir("enabled");
    writeDoc(dir, validDoc({ attempt: true, toolLoop: { enabled: true } }));
    const res = await api(panelFor(new CompanionRuntimeConfigService(dir)), "GET");
    expect(res.status).toBe(200);
    const snap = res.body.data;
    expect(snap.state).toBe("enabled");
    expect(snap.editable).toBe(true);
    expect(snap.code).toBeNull();
    expect(snap.reloadRequired).toBe(false);
    expect(snap.enabled).toBe(true);
    expect(snap.attempt).toBe(true);
    expect(snap.toolLoopEnabled).toBe(true);
    expect(snap.context).toEqual({
      inputWindowTokens: 4096,
      outputReserveTokens: 512,
      safetyMarginTokens: 128,
      toolSchemaReserveTokens: 256,
      counterId: COUNTER,
      stream: false,
      windowSource: "owner-config:runtime-test.json",
    });
  });

  it("RTC03: non-owner and anonymous GET and POST are 403 OWNER_REQUIRED and expose nothing", async () => {
    const dir = tempDir("nonowner");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    for (const peer of [PET_PEER, undefined]) {
      const got = await invokePanel(handler, peer, "GET", P);
      expect(got.status).toBe(403);
      expect(got.body.error.code).toBe("OWNER_REQUIRED");
      expect(got.body.data).toBeNull();
      const posted = await invokePanel(handler, peer, "POST", P, enabledBody());
      expect(posted.status).toBe(403);
      expect(posted.body.error.code).toBe("OWNER_REQUIRED");
    }
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("RTC04: invalid enabled documents are invalid + editable:false with content-free codes and never echo raw values", async () => {
    const dir = tempDir("invalid");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    for (const [doc, code] of [
      [validDoc({ context: { ...validContext(), inputWindowTokens: 1000, outputReserveTokens: 500, safetyMarginTokens: 300, toolSchemaReserveTokens: 200 } }), "reserves_exhaust_window"],
      [validDoc({ context: { ...validContext(), inputWindowTokens: 300 } }), "invalid_range"],
      [validDoc({ toolLoop: { enabled: "yes" } }), "invalid_type"],
      [validDoc({ apiKey: "secret-value" }), "unknown_key"],
      [{ enabled: "true" }, "invalid_enabled"],
    ] as const) {
      writeDoc(dir, doc);
      const res = await api(handler, "GET");
      expect(res.status).toBe(200);
      expect(res.body.data.state).toBe("invalid");
      expect(res.body.data.editable).toBe(false);
      expect(res.body.data.enabled).toBe(false);
      expect(res.body.data.code).toBe(code);
      expect(JSON.stringify(res.body)).not.toContain("secret-value");
    }
  });

  it("RTC05: a disabled document is editable and shows best-effort readable values; missing/nullable parts stay null", async () => {
    const dir = tempDir("disabled");
    writeDoc(dir, {
      enabled: false,
      attempt: true,
      context: {
        inputWindowTokens: 3000, outputReserveTokens: 400, safetyMarginTokens: 50,
        toolSchemaReserveTokens: 100, stream: false, windowSource: "  legacy:label  ",
      },
      toolLoop: { enabled: true },
      legacyExtra: "kept-out-of-snapshot",
    });
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    const res = await api(handler, "GET");
    const snap = res.body.data;
    expect(snap.state).toBe("disabled");
    expect(snap.editable).toBe(true);
    expect(snap.enabled).toBe(false);
    expect(snap.attempt).toBe(true);
    expect(snap.toolLoopEnabled).toBe(true);
    expect(snap.context.inputWindowTokens).toBe(3000);
    expect(snap.context.windowSource).toBe("legacy:label");
    expect(JSON.stringify(res.body)).not.toContain("legacyExtra");

    writeDoc(dir, { enabled: false });
    const bare = await api(handler, "GET");
    expect(bare.body.data.state).toBe("disabled");
    expect(bare.body.data.context.inputWindowTokens).toBeNull();
    expect(bare.body.data.context.windowSource).toBeNull();
    expect(bare.body.data.attempt).toBe(false);
    expect(bare.body.data.toolLoopEnabled).toBe(false);
  });

  it("RTC06: GET sets no-store/nosniff and leaves the document byte-identical", async () => {
    const dir = tempDir("headers");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const res = await api(panelFor(new CompanionRuntimeConfigService(dir)), "GET");
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("RTC07: a missing service dependency is 404 COMPANION_CAPABILITY_DISABLED without touching disk", async () => {
    const res = await api(panelFor(undefined), "GET");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("COMPANION_CAPABILITY_DISABLED");
  });
});

describe("Companion runtime config owner route — POST guards", () => {
  it("RTC08: enabled:true without confirm:true is 400 RUNTIME_CONFIG_CONFIRM_REQUIRED and writes nothing; non-true confirm is INVALID", async () => {
    const dir = tempDir("confirm");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    const missing = await api(handler, "POST", { enabled: true, attempt: true, context: validContext() });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe("RUNTIME_CONFIG_CONFIRM_REQUIRED");
    for (const confirm of [false, "true", 1] as const) {
      const bad = await api(handler, "POST", { enabled: true, attempt: false, context: validContext(), confirm });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe("RUNTIME_CONFIG_INVALID");
    }
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("RTC09: strict body whitelist rejects unknown root/context keys, actor/owner/approval fields and wrong types before any write", async () => {
    const dir = tempDir("whitelist");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    const badBodies: unknown[] = [
      { ...body(), actor: "attacker" },
      { ...body(), ownerId: "owner" },
      { ...body(enabledBody()), approvedBy: "human" },
      { ...body(), toolLoop: { enabled: true } },
      { ...body(), context: { ...validContext(), extra: 1 } },
      { enabled: false, attempt: false },
      { enabled: false, attempt: false, context: [] },
      { enabled: "false", attempt: false, context: validContext() },
      { enabled: false, attempt: 1, context: validContext() },
      { enabled: false, attempt: false, context: { ...validContext(), stream: "false" } },
      { enabled: false, attempt: false, context: { ...validContext(), inputWindowTokens: "4096" } },
      { enabled: false, attempt: false, context: { ...validContext(), windowSource: 7 } },
      { enabled: false, attempt: false, context: { ...validContext(), counterId: 7 } },
    ];
    for (const bad of badBodies) {
      const res = await api(handler, "POST", bad);
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("RUNTIME_CONFIG_INVALID");
    }
    for (const nonObject of [null, [], "not-an-object"]) {
      const res = await api(handler, "POST", nonObject);
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("INVALID_JSON");
    }
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("RTC10: malformed JSON is 400 WITHOUT writing; a successful POST sets no-store/nosniff", async () => {
    const dir = tempDir("malformed");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    const bad = await api(handler, "POST", "{not-json");
    expect(bad.status).toBe(400);
    expect(readFileSync(path, "utf8")).toBe(text);
    const good = await api(handler, "POST", body());
    expect(good.status).toBe(200);
    expect(good.headers["cache-control"]).toContain("no-store");
    expect(good.headers["x-content-type-options"]).toBe("nosniff");
    expect(readFileSync(path, "utf8")).not.toBe(text);
  });

  it("RTC11: numeric range validation rejects sub-minimum, negative and non-integer values with no write", async () => {
    const dir = tempDir("range");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    const badContexts: Array<Record<string, unknown>> = [
      { inputWindowTokens: 511 },
      { outputReserveTokens: 0 },
      { safetyMarginTokens: -1 },
      { toolSchemaReserveTokens: -1 },
      { inputWindowTokens: 4096.5 },
      { safetyMarginTokens: 1e15 },
    ];
    for (const patch of badContexts) {
      for (const enabled of [false, true]) {
        const res = await api(handler, "POST", {
          enabled, attempt: false, context: validContext(patch), ...(enabled ? { confirm: true } : {}),
        });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe("RUNTIME_CONFIG_INVALID");
      }
    }
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("RTC12: reserves must leave at least 1 token — equal/exceeding sums are 400 even when enabled:false (shadow validation)", async () => {
    const dir = tempDir("reserves");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    for (const context of [
      validContext({ inputWindowTokens: 1000, outputReserveTokens: 500, safetyMarginTokens: 300, toolSchemaReserveTokens: 200 }),
      validContext({ inputWindowTokens: 1000, outputReserveTokens: 600, safetyMarginTokens: 300, toolSchemaReserveTokens: 200 }),
    ]) {
      for (const payload of [body({ context }), enabledBody({ context })]) {
        const res = await api(handler, "POST", payload);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe("RUNTIME_CONFIG_INVALID");
      }
    }
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("RTC13: stream:true requires attempt:true — 400 with no write regardless of root enabled", async () => {
    const dir = tempDir("stream");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    for (const payload of [
      body({ attempt: false, context: validContext({ stream: true }) }),
      enabledBody({ attempt: false, context: validContext({ stream: true }) }),
    ]) {
      const res = await api(handler, "POST", payload);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("RUNTIME_CONFIG_INVALID");
    }
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("RTC14: windowSource is validated (1–256 chars, no controls) and stored trimmed; omitted uses the default label", async () => {
    const dir = tempDir("window-source");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    for (const windowSource of ["", "   ", "x".repeat(257), "bad\u0007label", "line\nbreak"]) {
      const res = await api(handler, "POST", body({ context: validContext({ windowSource }) }));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("RUNTIME_CONFIG_INVALID");
    }
    expect(readFileSync(path, "utf8")).toBe(text);

    const saved = await api(handler, "POST", body({ context: validContext({ windowSource: "  padded label  " }) }));
    expect(saved.status).toBe(200);
    expect(saved.body.data.context.windowSource).toBe("padded label");
    expect(JSON.parse(readFileSync(path, "utf8")).context.windowSource).toBe("padded label");

    const { windowSource: _omit, ...withoutSource } = validContext();
    const defaulted = await api(handler, "POST", body({ context: withoutSource }));
    expect(defaulted.status).toBe(200);
    expect(defaulted.body.data.context.windowSource).toBe("owner-config:companion-v2.json");
  });

  it("RTC15: counterId is fixed/read-only — a different value is 400 with no write; the fixed id is accepted", async () => {
    const dir = tempDir("counter");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    const wrong = await api(handler, "POST", body({ context: validContext({ counterId: "provider-exact:v9" }) }));
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe("RUNTIME_CONFIG_INVALID");
    expect(readFileSync(path, "utf8")).toBe(text);
    const fixed = await api(handler, "POST", body({ context: validContext({ counterId: COUNTER }) }));
    expect(fixed.status).toBe(200);
    expect(fixed.body.data.context.counterId).toBe(COUNTER);
  });

  it("RTC16: an existing invalid document is never overwritten — a valid POST is 409 RUNTIME_CONFIG_UNAVAILABLE and bytes are unchanged", async () => {
    const dir = tempDir("no-overwrite");
    const path = writeDoc(dir, validDoc({ context: validContext({ inputWindowTokens: 600, outputReserveTokens: 500, safetyMarginTokens: 50, toolSchemaReserveTokens: 50 }) }));
    const text = readFileSync(path, "utf8");
    const res = await api(panelFor(new CompanionRuntimeConfigService(dir)), "POST", enabledBody());
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("RUNTIME_CONFIG_UNAVAILABLE");
    expect(readFileSync(path, "utf8")).toBe(text);
  });
});

describe("Companion runtime config owner route — persistence round trip", () => {
  it("RTC17: a missing file can be created disabled (no confirm) with a canonical context; loader reads disabled; reloadRequired stays false", async () => {
    const dir = tempDir("create-disabled");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    const res = await api(handler, "POST", body({ attempt: true }));
    expect(res.status).toBe(200);
    expect(res.body.data.state).toBe("disabled");
    expect(res.body.data.reloadRequired).toBe(false);
    const path = join(dir, COMPANION_V2_CONFIG_FILENAME);
    const doc = JSON.parse(readFileSync(path, "utf8"));
    expect(doc).toEqual({
      enabled: false,
      context: {
        inputWindowTokens: 8192,
        outputReserveTokens: 1024,
        safetyMarginTokens: 256,
        toolSchemaReserveTokens: 512,
        counterId: COUNTER,
        stream: false,
        windowSource: "ui:runtime-config-test",
      },
      attempt: true,
      toolLoop: { enabled: false },
      autonomy: { enabled: false },
    });
    expect(loadCompanionV2Config(dir).enabled).toBe(false);
    const again = await api(handler, "GET");
    expect(again.body.data.state).toBe("disabled");
    expect(again.body.data.attempt).toBe(true);
    expect(again.body.data.context.inputWindowTokens).toBe(8192);
  });

  it("RTC18: a missing file created with enabled:true+confirm:true is read by the loader with all values; reloadRequired is true", async () => {
    const dir = tempDir("create-enabled");
    const bodyInput = enabledBody({ attempt: true, context: validContext({ stream: true, windowSource: "ui:enabled-window" }) });
    const res = await api(panelFor(new CompanionRuntimeConfigService(dir)), "POST", bodyInput);
    expect(res.status).toBe(200);
    expect(res.body.data.state).toBe("enabled");
    expect(res.body.data.enabled).toBe(true);
    expect(res.body.data.attempt).toBe(true);
    expect(res.body.data.context.stream).toBe(true);
    expect(res.body.data.reloadRequired).toBe(true);
    expect(res.body.data.toolLoopEnabled).toBe(false);
    const loaded = loadCompanionV2Config(dir);
    expect(loaded.enabled).toBe(true);
    if (loaded.enabled) {
      expect(loaded.config.attempt).toBe(true);
      expect(loaded.config.context).toMatchObject({
        inputWindowTokens: 8192, outputReserveTokens: 1024, safetyMarginTokens: 256,
        toolSchemaReserveTokens: 512, stream: true, windowSource: "ui:enabled-window", counterId: COUNTER,
      });
      expect(loaded.config.toolLoop.enabled).toBe(false);
    }
  });

  it("RTC19: editing an enabled document persists numeric/attempt/stream/windowSource changes and PRESERVES toolLoop.enabled:true", async () => {
    const dir = tempDir("edit");
    const path = writeDoc(dir, validDoc({ attempt: false, toolLoop: { enabled: true } }));
    const service = new CompanionRuntimeConfigService(dir);
    const res = await api(panelFor(service), "POST", enabledBody({
      attempt: true,
      context: validContext({ stream: true, inputWindowTokens: 16384, windowSource: "ui:edited" }),
    }));
    expect(res.status).toBe(200);
    expect(res.body.data.reloadRequired).toBe(true);
    expect(res.body.data.toolLoopEnabled).toBe(true);
    expect(res.body.data.context).toMatchObject({
      inputWindowTokens: 16384, stream: true, windowSource: "ui:edited",
    });
    const doc = JSON.parse(readFileSync(path, "utf8"));
    expect(doc.toolLoop).toEqual({ enabled: true });
    expect(doc.attempt).toBe(true);
    const loaded = loadCompanionV2Config(dir);
    if (loaded.enabled) {
      expect(loaded.config.toolLoop.enabled).toBe(true);
      expect(loaded.config.context.inputWindowTokens).toBe(16384);
    }
  });

  it("RTC20: disabling an enabled document via enabled:false needs no confirm and the loader reads disabled", async () => {
    const dir = tempDir("disable");
    const path = writeDoc(dir, validDoc({ toolLoop: { enabled: true } }));
    const res = await api(panelFor(new CompanionRuntimeConfigService(dir)), "POST", body());
    expect(res.status).toBe(200);
    expect(res.body.data.state).toBe("disabled");
    expect(res.body.data.enabled).toBe(false);
    expect(res.body.data.reloadRequired).toBe(true);
    const doc = JSON.parse(readFileSync(path, "utf8"));
    expect(doc.enabled).toBe(false);
    expect(doc.toolLoop).toEqual({ enabled: true });
    expect(loadCompanionV2Config(dir).enabled).toBe(false);
  });

  it("RTC21: a no-op save (identical values) succeeds without rewriting the file", async () => {
    const dir = tempDir("noop");
    const path = writeDoc(dir, validDoc({
      attempt: true,
      toolLoop: { enabled: true },
      context: validContext({ stream: true, windowSource: "same:window" }),
    }));
    const text = readFileSync(path, "utf8");
    const res = await api(panelFor(new CompanionRuntimeConfigService(dir)), "POST", {
      enabled: true, attempt: true, confirm: true,
      context: validContext({ stream: true, windowSource: "same:window" }),
    });
    expect(res.status).toBe(200);
    expect(res.body.data.reloadRequired).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("RTC22: a fresh service (host reload) reports reloadRequired:false for the saved values", async () => {
    const dir = tempDir("reloaded");
    writeDoc(dir, validDoc());
    const first = new CompanionRuntimeConfigService(dir);
    expect((await api(panelFor(first), "POST", enabledBody({ attempt: true }))).body.data.reloadRequired).toBe(true);
    expect(first.snapshot().reloadRequired).toBe(true);
    const second = new CompanionRuntimeConfigService(dir);
    expect(second.snapshot().reloadRequired).toBe(false);
  });

  it("RTC23: a request body over 4 KiB is 413 BODY_TOO_LARGE and writes nothing", async () => {
    const dir = tempDir("too-large");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionRuntimeConfigService(dir));
    const raw = JSON.stringify(body({ context: validContext({ windowSource: "x".repeat(5000) }) }));
    const req = Object.assign(Readable.from([Buffer.from(raw)]), { method: "POST", url: P, headers: {} }) as never;
    let status = 0;
    let parsed: any = null;
    const res: any = {
      destroyed: false, writableEnded: false,
      writeHead(code: number) { status = code; return this; },
      setHeader() { return this; },
      end(payload: unknown) { try { parsed = JSON.parse(String(payload)); } catch { parsed = null; } return this; },
      on() { return this; }, once() { return this; }, off() { return this; },
    };
    await handler(req, res, OWNER_PEER);
    expect(status).toBe(413);
    expect(parsed.error.code).toBe("BODY_TOO_LARGE");
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("RTC24: saving a disabled legacy document drops unknown keys; the response echoes none of them", async () => {
    const dir = tempDir("legacy-junk");
    const path = writeDoc(dir, {
      enabled: false, apiKey: "sk-secret-runtime", context: { ...validContext(), junk: "junk-secret" },
    });
    const res = await api(panelFor(new CompanionRuntimeConfigService(dir)), "POST",
      body({ context: validContext({ inputWindowTokens: 9000 }) }));
    expect(res.status).toBe(200);
    expect(res.text).not.toContain("sk-secret-runtime");
    expect(res.text).not.toContain("junk-secret");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    expect(saved.apiKey).toBeUndefined();
    expect(saved.context.junk).toBeUndefined();
    expect(saved.enabled).toBe(false);
    expect(saved.context.counterId).toBe(COUNTER);
  });
});
