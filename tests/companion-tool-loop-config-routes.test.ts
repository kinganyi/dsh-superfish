/**
 * Owner-only GET/POST routes for the default-off companion-v2.json `toolLoop.enabled` switch.
 * Real temporary filesystem + real panel handler with fake owner/pet peers; no DB, no model.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPANION_V2_CONFIG_FILENAME, loadCompanionV2Config } from "../src/host/companion-v2-config.ts";
import { CompanionToolLoopConfigService } from "../src/host/companion-tool-loop-config.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
} from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";

const P = "/superfish/api/companion/tool-capabilities/tool-loop-config";
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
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
  const dir = mkdtempSync(join(tmpdir(), `sf-tool-loop-cfg-${tag}-`));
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
    },
    attempt: false,
    ...extra,
  };
}

function writeDoc(dir: string, doc: unknown): string {
  const path = join(dir, COMPANION_V2_CONFIG_FILENAME);
  writeFileSync(path, typeof doc === "string" ? doc : JSON.stringify(doc, null, 2), "utf8");
  return path;
}

function panelFor(service: CompanionToolLoopConfigService | undefined): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    ...(service ? { companionToolLoopConfigService: service } : {}),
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
  body?: unknown,
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) } as never;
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
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function api(
  handler: PanelRequestHandler,
  method: string,
  body?: unknown,
  peer: WebServerPeerLike | undefined = OWNER_PEER,
): Promise<PanelResponse> {
  return invokePanel(handler, peer, method, P, body);
}

describe("Companion tool-loop config owner route — snapshot (GET)", () => {
  it("TLC01: missing companion-v2.json is the default-off state and GET never creates a file", async () => {
    const dir = tempDir("missing");
    const handler = panelFor(new CompanionToolLoopConfigService(dir));
    const res = await api(handler, "GET");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toEqual({
      enabled: false, editable: false, companionV2: "missing", code: null, reloadRequired: false,
    });
    expect(existsSync(join(dir, COMPANION_V2_CONFIG_FILENAME))).toBe(false);
  });

  it("TLC02: non-owner and anonymous GET are 403 OWNER_REQUIRED and expose no snapshot", async () => {
    const dir = tempDir("nonowner");
    writeDoc(dir, validDoc());
    const handler = panelFor(new CompanionToolLoopConfigService(dir));
    for (const peer of [PET_PEER, undefined]) {
      const res = await invokePanel(handler, peer, "GET", P);
      expect(res.status).toBe(403);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("OWNER_REQUIRED");
      expect(res.body.data).toBeNull();
    }
  });

  it("TLC03: an enabled doc without toolLoop is a valid editable snapshot with enabled:false (default off)", async () => {
    const dir = tempDir("enabled-default");
    writeDoc(dir, validDoc());
    const res = await api(panelFor(new CompanionToolLoopConfigService(dir)), "GET");
    expect(res.body.data).toEqual({
      enabled: false, editable: true, companionV2: "enabled", code: null, reloadRequired: false,
    });
  });

  it("TLC04: an enabled doc with literal toolLoop.enabled:true reports enabled:true", async () => {
    const dir = tempDir("enabled-true");
    writeDoc(dir, validDoc({ toolLoop: { enabled: true } }));
    const res = await api(panelFor(new CompanionToolLoopConfigService(dir)), "GET");
    expect(res.body.data.enabled).toBe(true);
    expect(res.body.data.editable).toBe(true);
    expect(res.body.data.reloadRequired).toBe(false);
  });

  it("TLC05: an invalid document is reported as invalid with a content-free code and is editable:false", async () => {
    const dir = tempDir("invalid");
    writeDoc(dir, validDoc({ toolLoop: { enabled: "yes" } }));
    const res = await api(panelFor(new CompanionToolLoopConfigService(dir)), "GET");
    expect(res.status).toBe(200);
    expect(res.body.data.enabled).toBe(false);
    expect(res.body.data.editable).toBe(false);
    expect(res.body.data.companionV2).toBe("invalid");
    expect(res.body.data.code).toBe("invalid_type");
    expect(JSON.stringify(res.body)).not.toContain("yes");
  });

  it("TLC06: GET sets no-store and nosniff and never writes companion-v2.json", async () => {
    const dir = tempDir("headers");
    const before = writeDoc(dir, validDoc());
    const beforeText = readFileSync(before, "utf8");
    const res = await api(panelFor(new CompanionToolLoopConfigService(dir)), "GET");
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(readFileSync(before, "utf8")).toBe(beforeText);
  });
});

describe("Companion tool-loop config owner route — POST guards", () => {
  it("TLC07: enabling without confirm:true is 400 TOOL_LOOP_CONFIG_CONFIRM_REQUIRED and writes nothing", async () => {
    const dir = tempDir("confirm");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const res = await api(panelFor(new CompanionToolLoopConfigService(dir)), "POST", { enabled: true });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("TOOL_LOOP_CONFIG_CONFIRM_REQUIRED");
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("TLC08: confirm must be the boolean true; a false/string confirm and unknown keys are rejected as invalid", async () => {
    const dir = tempDir("body-invalid");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionToolLoopConfigService(dir));
    for (const body of [
      { enabled: true, confirm: false },
      { enabled: true, confirm: "true" },
      { enabled: true, confirm: true, actor: "attacker" },
      { enabled: true, confirm: true, ownerId: "owner" },
      { enabled: true },
    ]) {
      const res = await api(handler, "POST", body);
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
    }
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("TLC09: enabled must be a literal boolean; strings, numbers and missing values are invalid", async () => {
    const dir = tempDir("enabled-type");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionToolLoopConfigService(dir));
    for (const body of [{ enabled: "true", confirm: true }, { enabled: 1, confirm: true }, { confirm: true }]) {
      const res = await api(handler, "POST", body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("TOOL_LOOP_CONFIG_INVALID");
    }
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("TLC10: a non-owner or anonymous POST is 403 OWNER_REQUIRED and leaves the file byte-identical", async () => {
    const dir = tempDir("post-nonowner");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionToolLoopConfigService(dir));
    for (const peer of [PET_PEER, undefined]) {
      const res = await invokePanel(handler, peer, "POST", P, { enabled: true, confirm: true });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("OWNER_REQUIRED");
    }
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("TLC11: a missing service dep returns 404 COMPANION_CAPABILITY_DISABLED without touching the disk", async () => {
    const res = await api(panelFor(undefined), "GET");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("COMPANION_CAPABILITY_DISABLED");
  });
});

describe("Companion tool-loop config owner route — persistence round trip", () => {
  it("TLC12: owner POST enabled:true+confirm:true persists toolLoop.enabled:true; the host loader reads it and reloadRequired is true", async () => {
    const dir = tempDir("enable");
    const path = writeDoc(dir, validDoc());
    const beforeDoc = JSON.parse(readFileSync(path, "utf8"));
    const res = await api(panelFor(new CompanionToolLoopConfigService(dir)), "POST", { enabled: true, confirm: true });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toEqual({
      enabled: true, editable: true, companionV2: "enabled", code: null, reloadRequired: true,
    });
    const after = loadCompanionV2Config(dir);
    expect(after.enabled).toBe(true);
    if (after.enabled) expect(after.config.toolLoop.enabled).toBe(true);
    const afterDoc = JSON.parse(readFileSync(path, "utf8"));
    expect(afterDoc.context).toEqual(beforeDoc.context);
    expect(afterDoc.attempt).toBe(false);
    expect(afterDoc.toolLoop).toEqual({ enabled: true });
  });

  it("TLC13: owner POST enabled:false turns a true switch back off (no confirm required) and the loader reads false", async () => {
    const dir = tempDir("disable");
    const path = writeDoc(dir, validDoc({ toolLoop: { enabled: true } }));
    const res = await api(panelFor(new CompanionToolLoopConfigService(dir)), "POST", { enabled: false });
    expect(res.status).toBe(200);
    expect(res.body.data.enabled).toBe(false);
    expect(JSON.parse(readFileSync(path, "utf8")).toolLoop).toEqual({ enabled: false });
    const after = loadCompanionV2Config(dir);
    if (after.enabled) expect(after.config.toolLoop.enabled).toBe(false);
  });

  it("TLC14: a fresh service (host reload) reports reloadRequired:false for the saved value", async () => {
    const dir = tempDir("reloaded");
    writeDoc(dir, validDoc());
    const first = new CompanionToolLoopConfigService(dir);
    expect(first.setEnabled(true).ok).toBe(true);
    expect(first.snapshot().reloadRequired).toBe(true);
    const second = new CompanionToolLoopConfigService(dir);
    expect(second.snapshot()).toEqual({
      enabled: true, editable: true, companionV2: "enabled", code: null, reloadRequired: false,
    });
  });

  it("TLC15: enabling a missing document is refused with 409 TOOL_LOOP_CONFIG_UNAVAILABLE and never creates a file", async () => {
    const dir = tempDir("enable-missing");
    const res = await api(panelFor(new CompanionToolLoopConfigService(dir)), "POST", { enabled: true, confirm: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("TOOL_LOOP_CONFIG_UNAVAILABLE");
    expect(existsSync(join(dir, COMPANION_V2_CONFIG_FILENAME))).toBe(false);
  });

  it("TLC16: enabling via a disabled or invalid document is refused fail-closed and its bytes are unchanged", async () => {
    const dir = tempDir("enable-bad");
    const path = writeDoc(dir, { enabled: false, context: {}, extra: true });
    const text = readFileSync(path, "utf8");
    const res = await api(panelFor(new CompanionToolLoopConfigService(dir)), "POST", { enabled: true, confirm: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("TOOL_LOOP_CONFIG_UNAVAILABLE");
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("TLC17: a no-op save (same value) succeeds without rewriting the document", async () => {
    const dir = tempDir("noop");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const res = await api(panelFor(new CompanionToolLoopConfigService(dir)), "POST", { enabled: false });
    expect(res.status).toBe(200);
    expect(res.body.data.enabled).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("TLC18: POST response also sets no-store/nosniff and malformed JSON is a 400 without a write", async () => {
    const dir = tempDir("post-headers");
    const path = writeDoc(dir, validDoc());
    const text = readFileSync(path, "utf8");
    const handler = panelFor(new CompanionToolLoopConfigService(dir));
    const bad = await invokePanel(handler, OWNER_PEER, "POST", P, "{not-json");
    expect(bad.status).toBe(400);
    expect(readFileSync(path, "utf8")).toBe(text);
    const good = await api(handler, "POST", { enabled: true, confirm: true });
    expect(good.headers["cache-control"]).toContain("no-store");
    expect(good.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("TLC19: an unrelated unknown root key in the document makes every write fail-closed", async () => {
    const dir = tempDir("unknown-root");
    const path = writeDoc(dir, validDoc({ apiKey: "secret-value" }));
    const text = readFileSync(path, "utf8");
    const res = await api(panelFor(new CompanionToolLoopConfigService(dir)), "POST", { enabled: true, confirm: true });
    expect(res.status).toBe(409);
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(JSON.stringify(res.body)).not.toContain("secret-value");
  });
});
