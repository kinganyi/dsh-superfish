// @vitest-environment jsdom
/**
 * W3 self line — blind review M2 client follow-ups (O1 O9 O10 Y4) inside src/client/onboarding.
 * Uses a strict Cordis-like Proxy context: direct property reads of un-injected services throw.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { registerOnboardingEntries, IngestCommandView, IngestPickerOverlayHost } from "../src/client/onboarding/registerOnboarding.ts";
import { registerSfInitCommand } from "../src/client/onboarding/registerSfInitCommand.ts";
import { requestIngestPicker } from "../src/client/onboarding/ingestRunStore.ts";

afterEach(() => cleanup());

interface ProxyParts { readonly ctx: unknown; readonly slots: { injected: string[]; disposed: number; components: Map<string, unknown> }; readonly commandContributions: unknown[] }

function makeStrictCordisContext(behaviour: { registerThrows?: boolean; noRegister?: boolean } = {}): ProxyParts {
  const injected: string[] = [];
  let disposed = 0;
  const components = new Map<string, unknown>();
  const commandContributions: unknown[] = [];
  const commandUi = {
    ...(behaviour.noRegister ? {} : {
      register(contribution: unknown) {
        if (behaviour.registerThrows) throw new Error("duplicate command");
        commandContributions.push(contribution);
        return () => { disposed += 1; };
      },
      decorate() { throw new Error("decorate must not be used as a silent fallback"); },
    }),
  };
  const slots = {
    inject(name: string, factory: () => unknown) {
      injected.push(name);
      const inner = factory() as (() => void) | undefined;
      if (typeof inner === "function") inner();
      return () => { disposed += 1; };
    },
    register(options: Record<string, unknown>, component: unknown) {
      const key = String(options["key"] ?? options["id"] ?? "");
      components.set(key, component);
      return () => { disposed += 1; };
    },
  };
  const secretTarget: Record<string, unknown> = {};
  const ctx = new Proxy(secretTarget, {
    get(_t, prop) {
      if (prop === "slots") return slots;
      if (prop === "get") return (name: string) => (name === "commandUi" ? commandUi : undefined);
      if (prop === "effect") return (fn: () => void) => fn();
      if (typeof prop === "string") throw new Error(`cannot get property "${prop}" without inject`);
      return undefined;
    },
  });
  return { ctx, slots: { injected, get disposed() { return disposed; }, components }, commandContributions };
}

describe("W3-self blind O1 strict Cordis context", () => {
  it("registerOnboardingEntries + registerSfInitCommand use ctx.get and register commandUi without throwing", () => {
    const p1 = makeStrictCordisContext();
    const d1 = registerOnboardingEntries(p1.ctx as never);
    expect(d1.report.command).toBe("registered");
    expect(p1.commandContributions).toHaveLength(1);
    expect(d1.report.slots).toContain("conversation.chat.commandview");
    expect(d1.report.failedSlots).toEqual([]);
    expect(p1.slots.injected).toEqual(["conversation.chat.commandview", "conversation.input.dock", "conversation.input.dock"]);

    const p2 = makeStrictCordisContext();
    const d2 = registerSfInitCommand(p2.ctx);
    expect(d2.report.command).toBe("registered");
    expect(p2.commandContributions).toHaveLength(1);
    expect(d2.report.slots).toEqual(["conversation.chat.commandview", "conversation.input.dock"]);
    d1(); d2();
    expect(p1.slots.disposed).toBeGreaterThanOrEqual(3);
  });

  it("a failing sub-step never aborts later slot registration, keeps disposers reachable, and is reported (not silent)", () => {
    const p = makeStrictCordisContext({ registerThrows: true });
    const d = registerOnboardingEntries(p.ctx as never);
    expect(d.report.command).toBe("failed");
    expect(String(d.report.commandError)).toContain("duplicate");
    expect(d.report.slots.length).toBe(3);
    expect(p.slots.injected).toHaveLength(3);
    d();
    expect(p.slots.disposed).toBeGreaterThanOrEqual(3);

    const p2 = makeStrictCordisContext({ noRegister: true });
    const d2 = registerOnboardingEntries(p2.ctx as never);
    expect(d2.report.command).toBe("failed");
    expect(String(d2.report.commandError)).toContain("register");

    const p3 = makeStrictCordisContext();
    const d3 = registerSfInitCommand(p3.ctx);
    expect(d3.report.command).toBe("registered");
    expect(d3.report.failedSlots).toEqual([]);
  });
});

describe("W3-self blind O9 picker host remount and singleton", () => {
  it("after close → unmount → new host mount, old picker request does not auto-reopen", async () => {
    const first = render(createElement(IngestPickerOverlayHost, {}));
    act(() => { requestIngestPicker(); });
    await screen.findByTestId("directory-ingest-modal");
    const close = screen.getAllByRole("button", { name: "关闭" })[0]!;
    fireEvent.click(close);
    await waitFor(() => expect(screen.queryByTestId("directory-ingest-modal")).toBeNull());
    first.unmount();
    render(createElement(IngestPickerOverlayHost, {}));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId("directory-ingest-modal")).toBeNull();
  });

  it("two simultaneously mounted hosts show at most one picker portal", async () => {
    render(createElement("div", null, createElement(IngestPickerOverlayHost, {}), createElement(IngestPickerOverlayHost, {})));
    act(() => { requestIngestPicker(); });
    await waitFor(() => expect(screen.getAllByTestId("directory-ingest-modal").length).toBe(1));
    expect(screen.getAllByTestId("directory-ingest-modal").length).toBe(1);
  });
});

describe("W3-self blind O10 IngestCommandView font size", () => {
  it("the 目录初建 button has explicit inline fontSize >= 15px", () => {
    render(createElement(IngestCommandView, {}));
    const button = screen.getByText("目录初建 · 选择目录");
    expect(button.tagName).toBe("BUTTON");
    expect(parseFloat(button.style.fontSize)).toBeGreaterThanOrEqual(15);
  });
});
