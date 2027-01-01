// @vitest-environment jsdom
/**
 * SAMPLE-2 deliverable action slot regression (forward dialog UI retired in Phase 3).
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerSample2DeliverableActions,
  DELIVERABLES_FILE_ACTIONS_SLOT,
} from "../src/client/forward/index.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("registerSample2DeliverableActions", () => {
  it("F05: injects deliverables.file.actions, returns an idempotent disposer, and never throws when inject throws", async () => {
    let disposed = 0;
    let slotName = "";
    let contribution: unknown;
    const ctx = {
      slots: {
        inject(name: string, factory: () => unknown) {
          slotName = name;
          contribution = factory();
          return () => {
            disposed += 1;
          };
        },
      },
    };
    const onCollect = vi.fn();
    const onSubmit = vi.fn();
    const dispose = registerSample2DeliverableActions(ctx, {
      onCollectToStudy: onCollect,
      onSubmitAsArtifact: onSubmit,
    });
    expect(slotName).toBe(DELIVERABLES_FILE_ACTIONS_SLOT);
    expect(typeof contribution).toBe("function");
    expect(() => dispose()).not.toThrow();
    expect(() => dispose()).not.toThrow();
    expect(disposed).toBe(1);

    render(createElement(contribution as never));
    expect(screen.getByText("收进书房")).toBeTruthy();
    expect(screen.getByText("提交为项目成果")).toBeTruthy();
    fireEvent.click(screen.getByText("收进书房"));
    await waitFor(() => expect(screen.getByText("已收进书房")).toBeTruthy());
    expect(onCollect).toHaveBeenCalledTimes(1);

    const throwingCtx = {
      slots: {
        inject: () => {
          throw new Error("host refused");
        },
      },
    };
    expect(() => registerSample2DeliverableActions(throwingCtx)).not.toThrow();
    const throwingRegisterCtx = {
      slots: {
        inject: (_name: string, factory: () => unknown) => factory(),
        register: () => {
          throw new Error("register failed");
        },
      },
    };
    expect(() => registerSample2DeliverableActions(throwingRegisterCtx)).not.toThrow();
  });
});
