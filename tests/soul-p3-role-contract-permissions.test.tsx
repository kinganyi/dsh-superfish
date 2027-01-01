// @vitest-environment jsdom
/**
 * Phase 3 (contract 05 #2 / #4):
 *  - PartnerEditorDialog advanced role-contract 3 fields really land in the saved payload.
 *  - PartnerDetail permission summary jumps to Settings → security via the real callback chain
 *    (LivePartnersPage onOpenSettings) and scope labels stay human (no forbidden wording).
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PartnerEditorDialog } from "../src/client/components/partners/PartnerEditorDialog.tsx";
import { LivePartnersPage } from "../src/client/components/partners/index.ts";
import { scopeLabel } from "../src/client/components/partners/livePartnersMapper.ts";
import { INITIAL_PARTNERS, type PartnerDef } from "../src/client/components/partners/model.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { createMockServer } from "./soul-s4-fixtures.ts";

class MemStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}

vi.stubGlobal("localStorage", new MemStorage());

const noop = (): void => undefined;

function editablePartner(): PartnerDef {
  const base = INITIAL_PARTNERS.find((p) => p.id === "engineer") ?? INITIAL_PARTNERS[0]!;
  return {
    ...base,
    id: "designer",
    botId: "bot_role_contract",
    name: "契约测试伙伴",
    bio: "旧简介",
    whenText: "旧场景",
    expectedText: "旧期望",
    avoidText: "旧底线",
    avoidFrozen: false,
  };
}

beforeEach(() => {
  localStorage.clear();
  clearSuperfishCache();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("localStorage", new MemStorage());
  document.querySelectorAll("[data-sf-portal-root]").forEach((el) => el.remove());
});

describe("Phase 3 · role contract 3 fields (PartnerEditorDialog)", () => {
  it("edit mode: advanced 3 fields are editable, expanded, and submitted as the real patch payload", async () => {
    const partner = editablePartner();
    const onUpdate = vi.fn(async () => undefined);
    const onCreate = vi.fn(async () => undefined);
    render(<PartnerEditorDialog mode="edit" partner={partner} onClose={vi.fn()} onCreate={onCreate} onUpdate={onUpdate} />);
    // Advanced section exists and can be expanded.
    const advanced = screen.getByTestId("role-contract-advanced") as HTMLDetailsElement;
    expect(advanced.open).toBe(false);
    fireEvent.click(screen.getByText("角色契约（高级）"));
    expect(advanced.open).toBe(true);
    const when = screen.getByTestId("when-text-input") as HTMLInputElement;
    const expected = screen.getByTestId("expected-text-input") as HTMLTextAreaElement;
    const avoid = screen.getByTestId("avoid-text-input") as HTMLTextAreaElement;
    expect(when.value).toBe("旧场景");
    expect(expected.value).toBe("旧期望");
    expect(avoid.value).toBe("旧底线");
    expect(avoid.disabled).toBe(false);
    fireEvent.change(when, { target: { value: "需要做视觉终审时" } });
    fireEvent.change(expected, { target: { value: "先出两稿再对照硬约束" } });
    fireEvent.change(avoid, { target: { value: "不得跳过人工确认直接发布" } });
    fireEvent.click(screen.getByTestId("partner-save-btn"));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    const [calledPartner, patch] = onUpdate.mock.calls[0]! as [PartnerDef, Record<string, unknown>];
    expect(calledPartner.botId).toBe("bot_role_contract");
    expect(patch).toMatchObject({
      whenText: "需要做视觉终审时",
      expectedText: "先出两稿再对照硬约束",
      avoidText: "不得跳过人工确认直接发布",
    });
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("create mode passes the 3 contract fields into onCreate payload", async () => {
    const onCreate = vi.fn(async () => undefined);
    render(<PartnerEditorDialog mode="create" partner={null} onClose={vi.fn()} onCreate={onCreate} onUpdate={vi.fn(async () => undefined)} />);
    fireEvent.click(screen.getByText("角色契约（高级）"));
    fireEvent.change(screen.getByTestId("partner-name-input"), { target: { value: "新伙伴契约" } });
    fireEvent.change(screen.getByTestId("when-text-input"), { target: { value: "写方案时" } });
    fireEvent.change(screen.getByTestId("expected-text-input"), { target: { value: "先列约束" } });
    fireEvent.change(screen.getByTestId("avoid-text-input"), { target: { value: "不编造数据" } });
    fireEvent.click(screen.getByTestId("partner-save-btn"));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0]![0]).toMatchObject({
      name: "新伙伴契约",
      whenText: "写方案时",
      expectedText: "先列约束",
      avoidText: "不编造数据",
    });
  });

  it("frozen contract keeps avoidText disabled and omitted from the patch", async () => {
    const partner = { ...editablePartner(), avoidFrozen: true };
    const onUpdate = vi.fn(async () => undefined);
    render(<PartnerEditorDialog mode="edit" partner={partner} onClose={vi.fn()} onCreate={vi.fn(async () => undefined)} onUpdate={onUpdate} />);
    fireEvent.click(screen.getByText("角色契约（高级）"));
    expect((screen.getByTestId("avoid-text-input") as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.getByTestId("avoid-frozen-note").textContent).toContain("锁定");
    fireEvent.change(screen.getByTestId("when-text-input"), { target: { value: "新的场景" } });
    fireEvent.change(screen.getByTestId("expected-text-input"), { target: { value: "新的期望" } });
    fireEvent.click(screen.getByTestId("partner-save-btn"));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    const patch = onUpdate.mock.calls[0]![1] as Record<string, unknown>;
    expect(patch.whenText).toBe("新的场景");
    expect(patch.expectedText).toBe("新的期望");
    expect("avoidText" in patch).toBe(false);
  });
});

describe("Phase 3 · permission summary → settings chain (#2)", () => {
  it("scopeLabel renders stream as a human role range with no forbidden wording", () => {
    expect(scopeLabel("stream")).toBe("岗位范围");
    expect(scopeLabel("role")).toBe("岗位范围");
    expect(scopeLabel("project")).toBe("项目范围");
    expect(scopeLabel("stream")).not.toContain("工作线");
  });

  it("clicking perm-go-settings calls the real onOpenSettings('security') chain and shows human scope", async () => {
    const { state, install } = createMockServer();
    state.policies.push({
      policyId: "pol_stream",
      subjectKind: "bot",
      subjectId: "bot_designer",
      capability: "library.write",
      scopeKind: "stream",
      scopeId: "stream_rd",
      effect: "approval",
      reason: "岗位内可写",
    });
    install();
    const onOpenSettings = vi.fn();
    render(<LivePartnersPage onOpenSheHome={noop} onOpenSettings={onOpenSettings} />);
    const card = await screen.findByTestId("partner-open-designer");
    fireEvent.click(card);
    await screen.findByTestId("lens-detail-view");
    fireEvent.click(screen.getByTestId("detail-tab-perm"));
    await screen.findByText("library.read");
    const perm = screen.getByTestId("detail-lens-perm");
    expect(perm.textContent).toContain("岗位范围");
    expect(perm.textContent).not.toContain("工作线");
    expect(onOpenSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("perm-go-settings"));
    expect(onOpenSettings).toHaveBeenCalledWith("security");
    expect(screen.getByTestId("perm-notice").textContent).toContain("设置");
  });
});
