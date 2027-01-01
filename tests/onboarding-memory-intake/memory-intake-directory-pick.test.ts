import { afterEach, describe, expect, it, vi } from "vitest";
import { basename } from "node:path";
import { realpathSync } from "node:fs";
import {
  callRoute,
  createFixture,
  dataOf,
  errorCodeOf,
  runCleanups,
  type Fixture,
} from "./helpers.ts";
import type { MemoryIntakePickResult, MemoryIntakePreview } from "../../src/app/onboarding/memory-intake/index.ts";

afterEach(() => runCleanups());

type PickFn = (signal: AbortSignal) => Promise<string | null>;

function nativeCtx(pick: PickFn): Record<string, unknown> {
  return {
    get: (name: string) => (name === "directoryPicker"
      ? { capability: () => ({ kind: "native", pick }) }
      : undefined),
  };
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("onboarding memory intake — native directory pick", () => {
  it("grants an opaque handle from the native picker result and never leaks the absolute path", async () => {
    let pickImpl: PickFn = async () => null;
    const pick = vi.fn((signal: AbortSignal) => pickImpl(signal));
    const f: Fixture = createFixture({ files: { "a.md": "# 标题\n\n正文内容。\n" }, ctx: nativeCtx(pick) });
    pickImpl = async () => f.root;
    const handlesBefore = f.grants.handles.size;

    const res = await callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", {});
    expect(res.status).toBe(200);
    const data = dataOf<MemoryIntakePickResult>(res);
    expect(typeof data.handle).toBe("string");
    expect(data.handle).toMatch(/^dir_/);
    expect(data.name).toBe(basename(f.root));
    expect(pick).toHaveBeenCalledTimes(1);
    expect(pick.mock.calls[0]![0]).toBeInstanceOf(AbortSignal);

    // The opaque handle maps to the real directory; the absolute path never appears in the HTTP body.
    expect(f.grants.handles.size).toBe(handlesBefore + 1);
    expect(f.grants.handles.get(data.handle)).toBe(realpathSync(f.root));
    expect(res.text).not.toContain(f.root);
    expect(res.text).not.toContain(f.dir);
    expect(res.text).not.toContain(f.dataDir);

    // The freshly granted handle is immediately usable for local preview.
    const preview = await callRoute(f, "POST", "/onboarding/phase1/memory/preview", { directoryName: data.handle });
    expect(preview.status).toBe(200);
    expect(dataOf<MemoryIntakePreview>(preview).candidates).toBe(1);
  });

  it("supports the host controller fallback `directoryPickerController.pick(signal)`", async () => {
    let pickImpl: PickFn = async () => null;
    const pick = vi.fn((signal: AbortSignal) => pickImpl(signal));
    const f = createFixture({
      files: { "a.md": "# 标题\n\n正文内容。\n" },
      ctx: { get: (name: string) => (name === "directoryPickerController" ? { pick } : undefined) },
    });
    pickImpl = async () => f.root;
    const res = await callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", {});
    expect(res.status).toBe(200);
    expect(dataOf<MemoryIntakePickResult>(res).name).toBe(basename(f.root));
    expect(pick).toHaveBeenCalledTimes(1);
  });

  it("reports DIRECTORY_PICKER_UNAVAILABLE for missing or non-native (browse-only) environments", async () => {
    const f1 = createFixture({ files: { "a.md": "hello" }, ctx: {} });
    const before1 = f1.grants.handles.size;
    const none = await callRoute(f1, "POST", "/onboarding/phase1/memory/directory/pick", {});
    expect(none.status).toBe(503);
    expect(errorCodeOf(none)).toBe("DIRECTORY_PICKER_UNAVAILABLE");
    expect(f1.grants.handles.size).toBe(before1);

    const list = vi.fn(async () => ({ path: "/", home: "/", crumbs: [], entries: [], truncated: false }));
    const f2 = createFixture({
      files: { "a.md": "hello" },
      ctx: { get: (name: string) => (name === "directoryPicker" ? { capability: () => ({ kind: "browse", list }) } : undefined) },
    });
    const before2 = f2.grants.handles.size;
    const browse = await callRoute(f2, "POST", "/onboarding/phase1/memory/directory/pick", {});
    expect(browse.status).toBe(503);
    expect(errorCodeOf(browse)).toBe("DIRECTORY_PICKER_UNAVAILABLE");
    expect(list).not.toHaveBeenCalled();
    expect(f2.grants.handles.size).toBe(before2);
  });

  it("rejects raw-path fields in body or query before touching the picker or grants", async () => {
    const pick = vi.fn(async () => "unused");
    const f = createFixture({ files: { "a.md": "hello" }, ctx: nativeCtx(pick) });
    const before = f.grants.handles.size;
    const byBody = await callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", { path: f.root });
    expect(byBody.status).toBe(400);
    expect(errorCodeOf(byBody)).toBe("RAW_PATH_NOT_ACCEPTED");
    const byAbs = await callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", { directoryName: f.root, absolutePath: f.root });
    expect(byAbs.status).toBe(400);
    expect(errorCodeOf(byAbs)).toBe("RAW_PATH_NOT_ACCEPTED");
    const byQuery = await callRoute(f, "POST", `/onboarding/phase1/memory/directory/pick?path=${encodeURIComponent(f.root)}`, {});
    expect(byQuery.status).toBe(400);
    expect(errorCodeOf(byQuery)).toBe("RAW_PATH_NOT_ACCEPTED");
    expect(pick).not.toHaveBeenCalled();
    expect(f.grants.handles.size).toBe(before);
  });

  it("maps user cancel to {cancelled:true}, picker errors to DIRECTORY_PICK_FAILED, and never leaks paths in errors", async () => {
    let pickImpl: PickFn = async () => null;
    const pick = vi.fn((signal: AbortSignal) => pickImpl(signal));
    const f = createFixture({ files: { "a.md": "hello" }, ctx: nativeCtx(pick) });
    const before = f.grants.handles.size;

    const cancelled = await callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", {});
    expect(cancelled.status).toBe(200);
    expect(dataOf<{ cancelled?: boolean }>(cancelled).cancelled).toBe(true);
    expect(f.grants.handles.size).toBe(before);

    pickImpl = async () => { throw new Error(`chooser crashed near ${f.root}`); };
    const failed = await callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", {});
    expect(failed.status).toBe(502);
    expect(errorCodeOf(failed)).toBe("DIRECTORY_PICK_FAILED");
    expect(failed.text).not.toContain(f.root);
    expect(f.grants.handles.size).toBe(before);
  });

  it("single-flights concurrent pick requests and releases the lock after completion", async () => {
    let release: (value: string | null) => void = () => {};
    let pickImpl: PickFn = () => new Promise<string | null>((resolve) => { release = resolve; });
    const pick = vi.fn((signal: AbortSignal) => pickImpl(signal));
    const f = createFixture({ files: { "a.md": "hello" }, ctx: nativeCtx(pick) });

    const first = callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", {});
    await waitFor(() => pick.mock.calls.length >= 1);
    const second = await callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", {});
    expect(second.status).toBe(409);
    expect(errorCodeOf(second)).toBe("DIRECTORY_PICK_IN_PROGRESS");
    expect(pick).toHaveBeenCalledTimes(1);

    release(f.root);
    const firstRes = await first;
    expect(firstRes.status).toBe(200);
    expect(dataOf<MemoryIntakePickResult>(firstRes).handle).toMatch(/^dir_/);

    pickImpl = async () => f.root;
    const third = await callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", {});
    expect(third.status).toBe(200);
    expect(dataOf<MemoryIntakePickResult>(third).handle).toMatch(/^dir_/);
  });

  it("requires an owner before opening any picker", async () => {
    const pick = vi.fn(async () => "unused");
    const f = createFixture({ files: { "a.md": "hello" }, ctx: nativeCtx(pick) });
    const denied = await callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", {}, false);
    expect(denied.status).toBe(403);
    expect(errorCodeOf(denied)).toBe("OWNER_REQUIRED");
    expect(pick).not.toHaveBeenCalled();
  });
});
