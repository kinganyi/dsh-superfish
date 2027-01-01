// @vitest-environment jsdom
/**
 * R-46 (IN-2026-12-29-008): credential reveal performance.
 *
 * Covers the frontend half of `LibraryDetails` → `ProtectedValue`:
 *  - opening a supported credential warms `/library/warm` once (silent on failure, state-free);
 *  - clicking 查看明文 shows the compact `SfLoading` ("正在解密…") while keeping 取消查看 clickable;
 *  - 取消查看 aborts the request and never reveals late plaintext;
 *  - resolving shows the plaintext only in the uncontrolled `<code>` node and restores 隐藏 / 复制明文;
 *  - failures keep their existing message and `supported=false` stays disabled with its hint.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryDetails } from "../src/client/pages/projects/LibraryDetails.tsx";
import {
  fetchSuperfish,
  type FetchResult,
  type FetchSuperfishInit,
} from "../src/client/api.ts";
import type { LibraryItem } from "../src/domain/library.ts";

vi.mock("../src/client/api.ts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/client/api.ts")>();
  return { ...mod, fetchSuperfish: vi.fn() };
});

type MockResult = FetchResult<unknown>;
type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const okResult = <T,>(data: T): FetchResult<T> => ({
  ok: true, data, durationMs: 1, ts: "2026-12-29T00:00:00.000Z",
});
const failResult = (code: string, message: string): FetchResult<never> => ({ ok: false, code, message });
const TS = "2026-12-29T00:00:00.000Z";
const SECRET_PLACEHOLDER = "占位演示口令-R46";

function credential(over: Partial<LibraryItem> = {}): LibraryItem {
  return {
    id: "cred-r46", kind: "credential", title: "生产数据库口令", location: "db.internal:5432",
    account: "app_svc", note: "", environment: "生产", version: 3, state: "active",
    source: "owner", sessionId: null, botId: null, updatedAt: TS, links: [], ...over,
  };
}

function renderDetails(item: LibraryItem = credential(), supported = true) {
  const props: ComponentProps<typeof LibraryDetails> = {
    item, members: [], projects: [], busy: false, supported,
    edit: vi.fn(), notice: vi.fn(), submit: vi.fn(), back: vi.fn(),
  };
  const view = render(<LibraryDetails {...props} />);
  return { ...view, props };
}

function mockSuperfish(handler: (path: string, init?: FetchSuperfishInit) => Promise<MockResult> | undefined) {
  vi.mocked(fetchSuperfish).mockImplementation(((path: string, init?: FetchSuperfishInit) => {
    const result = handler(path, init);
    return result ?? Promise.resolve(failResult("HTTP_404", `not stubbed: ${path}`));
  }) as unknown as typeof fetchSuperfish);
}

beforeEach(() => {
  vi.mocked(fetchSuperfish).mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("R-46 ProtectedValue warm-up and loading presentation", () => {
  it("warms once on mount for a supported credential, silently and without changing the idle UI", async () => {
    const calls: Array<{ path: string; init?: FetchSuperfishInit }> = [];
    mockSuperfish((path, init) => {
      calls.push({ path, init });
      if (path === "/library/warm") return Promise.resolve(okResult({ warmed: true }));
      return undefined;
    });

    const view = renderDetails(credential(), true);
    await waitFor(() => expect(calls.filter(c => c.path === "/library/warm")).toHaveLength(1));
    const warmCall = calls.find(c => c.path === "/library/warm")!;
    expect(warmCall.init).toEqual({ method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

    // Warm-up is invisible: no loader, no alert, reveal button still enabled.
    expect(document.querySelector('[data-sf-loading="compact"]')).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    const button = screen.getByRole("button", { name: "查看明文" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(document.querySelector(".sfl-protected code")?.textContent ?? "").toBe("");

    // Re-rendering the same credential/support does not re-warm; another credential does.
    view.rerender(<LibraryDetails {...view.props} />);
    await act(async () => { await Promise.resolve(); });
    expect(calls.filter(c => c.path === "/library/warm")).toHaveLength(1);
    view.rerender(<LibraryDetails {...view.props} item={credential({ id: "cred-r46-other" })} />);
    await waitFor(() => expect(calls.filter(c => c.path === "/library/warm")).toHaveLength(2));
  });

  it("shows compact SfLoading + clickable 取消查看 while revealing, then shows plaintext and hides the loader", async () => {
    const reveal = deferred<MockResult>();
    const calls: Array<{ path: string; init?: FetchSuperfishInit }> = [];
    mockSuperfish((path, init) => {
      calls.push({ path, init });
      if (path === "/library/warm") return Promise.resolve(okResult({ warmed: true }));
      if (path === "/library/reveal") return reveal.promise;
      return undefined;
    });

    renderDetails();
    const hiddenButton = screen.getByRole("button", { name: "查看明文" }) as HTMLButtonElement;
    expect(hiddenButton.disabled).toBe(false);
    expect(document.querySelector('[data-sf-loading="compact"]')).toBeNull();
    expect(document.querySelector('[data-sf-loading="inline"]')).toBeNull();

    fireEvent.click(hiddenButton);

    const loader = document.querySelector('[data-sf-loading="compact"]') as HTMLElement;
    expect(loader).not.toBeNull();
    expect(loader.getAttribute("role")).toBe("status");
    expect(loader.getAttribute("aria-busy")).toBe("true");
    expect(loader.getAttribute("aria-live")).toBe("polite");
    expect(loader.textContent).toContain("正在解密…");
    // Compact variant: no tip line, just the whale + honest label.
    expect(loader.querySelector(".sf-loading-label")?.textContent).toBe("正在解密…");
    expect(loader.querySelector(".sf-loading-tip")).toBeNull();

    const cancel = screen.getByRole("button", { name: "取消查看" }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "查看明文" })).toBeNull();
    expect(screen.queryByText("••••••••")).toBeNull();
    // No fake progress percentage.
    expect(loader.textContent).not.toMatch(/%/);

    // Existing request contract: same endpoint, id+version body, 35s timeout, abortable signal.
    const revealCall = calls.find(c => c.path === "/library/reveal")!;
    expect(revealCall.init?.method).toBe("POST");
    expect(JSON.parse(String(revealCall.init?.body))).toEqual({ id: "cred-r46", version: 3 });
    expect(revealCall.init?.timeoutMs).toBe(35000);
    expect(revealCall.init?.signal).toBeInstanceOf(AbortSignal);
    // Loading never leaks plaintext anywhere in the DOM.
    expect(document.body.textContent).not.toContain(SECRET_PLACEHOLDER);
    expect(document.querySelector(".sfl-protected code")?.textContent ?? "").toBe("");

    await act(async () => { reveal.resolve(okResult({ secret: SECRET_PLACEHOLDER })); });
    await waitFor(() => expect(document.querySelector('[data-sf-loading="compact"]')).toBeNull());

    expect(screen.getByRole("button", { name: "隐藏" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制明文" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "取消查看" })).toBeNull();
    const code = document.querySelector(".sfl-protected code") as HTMLElement;
    expect(code.hidden).toBe(false);
    expect(code.textContent).toBe(SECRET_PLACEHOLDER);
    // Plaintext lives only in the uncontrolled <code> text node (not in any other DOM text holder).
    const holders = [...document.querySelectorAll("*")]
      .filter(el => el.textContent === SECRET_PLACEHOLDER && el.children.length === 0);
    expect(holders).toEqual([code]);
    expect(document.querySelectorAll(`[value="${SECRET_PLACEHOLDER}"]`)).toHaveLength(0);
  });

  it("取消查看 aborts the pending reveal, returns to hidden and ignores a late resolution", async () => {
    const reveal = deferred<MockResult>();
    let revealSignal: AbortSignal | undefined;
    mockSuperfish((path, init) => {
      if (path === "/library/warm") return Promise.resolve(okResult({ warmed: true }));
      if (path === "/library/reveal") {
        revealSignal = init?.signal ?? undefined;
        return reveal.promise;
      }
      return undefined;
    });

    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "查看明文" }));
    expect(document.querySelector('[data-sf-loading="compact"]')).not.toBeNull();
    expect(revealSignal?.aborted).toBe(false);

    const cancel = screen.getByRole("button", { name: "取消查看" }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    fireEvent.click(cancel);
    expect(revealSignal?.aborted).toBe(true);
    expect(document.querySelector('[data-sf-loading="compact"]')).toBeNull();
    expect(screen.getByRole("button", { name: "查看明文" })).toBeTruthy();
    expect(document.querySelector(".sfl-protected code")?.textContent ?? "").toBe("");

    // A late server answer after cancellation must never write plaintext or raise an error.
    await act(async () => { reveal.resolve(okResult({ secret: SECRET_PLACEHOLDER })); });
    await waitFor(() => expect(screen.getByRole("button", { name: "查看明文" })).toBeTruthy());
    expect(document.querySelector(".sfl-protected code")?.textContent ?? "").toBe("");
    expect(document.body.textContent).not.toContain(SECRET_PLACEHOLDER);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the existing failure message and returns to hidden when reveal fails", async () => {
    mockSuperfish((path) => {
      if (path === "/library/warm") return Promise.resolve(okResult({ warmed: true }));
      if (path === "/library/reveal") {
        return Promise.resolve(failResult("LIBRARY_INVALID", "无法解密此凭据，请检查 Windows 用户、设备和条目完整性。"));
      }
      return undefined;
    });

    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "查看明文" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("无法解密此凭据");
    expect(document.querySelector('[data-sf-loading="compact"]')).toBeNull();
    expect(screen.getByRole("button", { name: "查看明文" })).toBeTruthy();
    expect(document.querySelector(".sfl-protected code")?.textContent ?? "").toBe("");
  });

  it("does not warm or enable reveal when unsupported; a failing warm stays silent and reveals still work", async () => {
    const calls: string[] = [];
    mockSuperfish((path) => {
      calls.push(path);
      if (path === "/library/warm") return Promise.reject(new Error("warm endpoint down"));
      if (path === "/library/reveal") return Promise.resolve(okResult({ secret: SECRET_PLACEHOLDER }));
      return undefined;
    });

    const view = renderDetails(credential(), false);
    await act(async () => { await Promise.resolve(); });
    expect(calls.filter(p => p === "/library/warm")).toHaveLength(0);
    const disabled = screen.getByRole("button", { name: "查看明文" }) as HTMLButtonElement;
    expect(disabled.disabled).toBe(true);
    expect(screen.getByText("此设备暂无法查看凭据。")).toBeTruthy();
    fireEvent.click(disabled);
    expect(calls).toHaveLength(0);
    expect(document.querySelector('[data-sf-loading="compact"]')).toBeNull();

    // Enabling support fires exactly one warm; its rejection is swallowed (no alert, no unhandled rejection).
    view.rerender(<LibraryDetails {...view.props} supported />);
    await waitFor(() => expect(calls.filter(p => p === "/library/warm")).toHaveLength(1));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByRole("alert")).toBeNull();
    const enabled = screen.getByRole("button", { name: "查看明文" }) as HTMLButtonElement;
    expect(enabled.disabled).toBe(false);

    // Reveal still works when warm failed.
    await act(async () => { fireEvent.click(enabled); });
    await waitFor(() => expect(document.querySelector(".sfl-protected code")?.textContent).toBe(SECRET_PLACEHOLDER));
    expect(screen.getByRole("button", { name: "隐藏" })).toBeTruthy();
  });
});
