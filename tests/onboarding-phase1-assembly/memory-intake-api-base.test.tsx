// @vitest-environment jsdom
/**
 * `<MemoryIntakeDialog>` API-base normalization: the shell may hand over the sample-3 base
 * `/superfish/api/v3`, but memory routes live outside `/v3`. Every transport call must hit
 * `/superfish/api/onboarding/phase1/memory/...` with `credentials: "same-origin"`.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MemoryIntakeDialog,
  normalizeMemoryIntakeApiBase,
} from "../../src/client/onboarding/memory-intake/MemoryIntakeDialog.tsx";
import { NavigatorProvider } from "../../src/client/platform/navigator.ts";

const MEMORY_DIR = "/superfish/api/onboarding/phase1/memory/";

afterEach(() => {
  cleanup();
  try {
    vi.unstubAllGlobals();
  } catch {
    /* ignore */
  }
});

function okResponse(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, data, error: null, meta: { ts: "2026-12-30T00:00:00.000Z", durationMs: 1 } }),
  } as unknown as Response;
}

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly credentials: RequestCredentials | undefined;
  readonly body: unknown;
}

function installFetch(): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ url, method, credentials: init?.credentials, body });
    if (url.includes("/runs/latest")) return okResponse(null);
    if (url.includes("/directory/pick")) return okResponse({ handle: "dir_opaque_1", name: "整理资料" });
    if (url.includes("/preview")) {
      return okResponse({ totalFiles: 1, candidates: 1, skipped: 0, duplicate: 0, skipSummary: [] });
    }
    return okResponse(null);
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

function renderDialog(apiBase?: string): void {
  const nav = { navigate: () => {}, onNavigate: () => () => {} };
  const props: Record<string, unknown> = { open: true, onClose: () => {} };
  if (apiBase !== undefined) props.apiBase = apiBase;
  render(createElement(
    NavigatorProvider,
    { value: nav },
    createElement(MemoryIntakeDialog, props as never),
  ));
}

describe("normalizeMemoryIntakeApiBase", () => {
  it("trims, strips trailing slashes and a trailing /v3 (case-insensitive), and falls back to /superfish/api", () => {
    expect(normalizeMemoryIntakeApiBase()).toBe("/superfish/api");
    expect(normalizeMemoryIntakeApiBase("")).toBe("/superfish/api");
    expect(normalizeMemoryIntakeApiBase("   ")).toBe("/superfish/api");
    expect(normalizeMemoryIntakeApiBase("/superfish/api")).toBe("/superfish/api");
    expect(normalizeMemoryIntakeApiBase("/superfish/api/")).toBe("/superfish/api");
    expect(normalizeMemoryIntakeApiBase("/superfish/api///")).toBe("/superfish/api");
    expect(normalizeMemoryIntakeApiBase("/superfish/api/v3")).toBe("/superfish/api");
    expect(normalizeMemoryIntakeApiBase("/superfish/api/v3/")).toBe("/superfish/api");
    expect(normalizeMemoryIntakeApiBase("/superfish/api/V3")).toBe("/superfish/api");
    expect(normalizeMemoryIntakeApiBase("  /superfish/api/v3/  ")).toBe("/superfish/api");
    expect(normalizeMemoryIntakeApiBase("/v3")).toBe("/superfish/api");
    expect(normalizeMemoryIntakeApiBase("http://127.0.0.1:5204/superfish/api/v3")).toBe(
      "http://127.0.0.1:5204/superfish/api",
    );
    expect(normalizeMemoryIntakeApiBase("/superfish/v3/api")).toBe("/superfish/v3/api");
  });
});

describe("MemoryIntakeDialog apiBase normalization", () => {
  it("with apiBase /superfish/api/v3 every request hits /superfish/api/onboarding/phase1/memory/... and never /api/v3", async () => {
    const calls = installFetch();
    renderDialog("/superfish/api/v3");
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(1));
    expect(calls[0]?.url).toBe(`${MEMORY_DIR}runs/latest`);

    fireEvent.click(await screen.findByTestId("mi-pick"));
    await screen.findByTestId("mi-picked");
    fireEvent.click(screen.getByTestId("mi-preview"));
    await waitFor(() => expect(calls.some((call) => call.url.endsWith("/preview"))).toBe(true));

    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const call of calls) {
      expect(call.url.startsWith(MEMORY_DIR)).toBe(true);
      expect(call.url).not.toContain("/api/v3");
      expect(call.url).not.toContain("/v3/");
      expect(call.credentials).toBe("same-origin");
    }
    const preview = calls.find((call) => call.url.endsWith("/preview"));
    expect(preview?.method).toBe("POST");
    expect(preview?.body).toEqual({ directoryName: "dir_opaque_1" });
  });

  it("with apiBase omitted every request still hits /superfish/api/onboarding/phase1/memory/...", async () => {
    const calls = installFetch();
    renderDialog();
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(1));
    expect(calls[0]?.url).toBe(`${MEMORY_DIR}runs/latest`);
    for (const call of calls) {
      expect(call.url.startsWith(MEMORY_DIR)).toBe(true);
      expect(call.url).not.toContain("/api/v3");
      expect(call.url).not.toContain("undefined");
      expect(call.credentials).toBe("same-origin");
    }
  });
});
