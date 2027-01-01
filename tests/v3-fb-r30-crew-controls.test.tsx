// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PartnerBotPage } from "../src/client/stage-n1/partner-bot/index.tsx";
import { galleryStyle } from "../src/client/stage-n1/partner-bot/galleryStyle.ts";
import type { BotPageApiClient, N1BotDetail, N1BotSummary } from "../src/shared/stage-n1-contracts.ts";
import type { BotEnhancementsClient } from "../src/shared/n1-bot-overview-contract.ts";
import type { W3PartnerClient } from "../src/client/stage-n1/partner-bot/w3-partner-client.ts";

class MemStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(key: string) { return this.map.has(key) ? this.map.get(key)! : null; }
  key(index: number) { return Array.from(this.map.keys())[index] ?? null; }
  removeItem(key: string) { this.map.delete(key); }
  setItem(key: string, value: string) { this.map.set(key, String(value)); }
}

beforeEach(() => {
  // Node 26's experimental localStorage getter shadows jsdom's and is undefined
  // without --localstorage-file, so avatar persistence needs a real Storage stub.
  vi.stubGlobal("localStorage", new MemStorage());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function summary(botId: string, name: string, skillCount: number, memoryCount: number): N1BotSummary {
  return { botId, name, tagline: `${name}的定位`, avatarUrl: null, skillCount, memoryCount };
}

function detail(item: N1BotSummary): N1BotDetail {
  return {
    botId: item.botId, name: item.name, tagline: item.tagline, bio: `${item.name}的简介`, avatarUrl: null,
    skills: [], longTermMemories: [], projectMemories: [], activeSessions: [],
  };
}

function pageClient(summaries: N1BotSummary[]): BotPageApiClient {
  return {
    listBotSummaries: vi.fn(async () => summaries.map(item => ({ ...item }))),
    getBotDetail: vi.fn(async (botId: string) => {
      const item = summaries.find(entry => entry.botId === botId);
      if (!item) throw new Error("missing partner");
      return detail(item);
    }),
    updateBotProfile: vi.fn(async (botId: string, changes: { name?: string; bio?: string }) => {
      const item = summaries.find(entry => entry.botId === botId);
      if (!item) throw new Error("missing partner");
      return { ...detail(item), name: changes.name ?? item.name, bio: changes.bio ?? item.bio };
    }),
    forgetBotMemory: vi.fn(async () => undefined),
  };
}

function enhancements(): BotEnhancementsClient {
  return {
    getBotMemoryBuckets: vi.fn(async (botId: string) => ({
      botId, longTerm: [], projectShared: [], projectPersonal: [], personalMemoryModelSupported: false,
      personalMemoryModelNote: "", truncated: false, countNote: "",
    })),
    listBotFunctions: vi.fn(async (botId: string) => ({ botId, avoidText: "", functions: [] })),
    listAvailableFunctions: vi.fn(async () => []),
    mountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    unmountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    exportFunctionMarkdown: vi.fn(async (functionId: string) => ({ functionId, name: "", markdown: "" })),
    importFunctionDraft: vi.fn(async () => ({
      functionId: "", revisionId: "", name: "", slug: "", summary: "", level: "", status: "draft",
      revision: 1, revisionStatus: null, acceptance: [], liveRevision: null, liveRevisionId: null, functionStatus: "draft",
    })),
    publishFunctionRevision: vi.fn(async (input: { functionId: string; revision: number; confirmed: boolean }) => ({
      functionId: input.functionId, name: "", level: "", status: "published", revision: input.revision,
      revisionId: "", revisionStatus: "published", acceptance: [], verified: true,
    })),
  };
}

function w3Client(): W3PartnerClient {
  return {
    getMemoryBuckets: vi.fn(async () => { throw new Error("not used"); }),
    getMemoryCounts: vi.fn(async () => []),
    addPersonalMemory: vi.fn(),
    removePersonalMemory: vi.fn(),
    setMemoryAiVisible: vi.fn(),
    getInjectionReceipt: vi.fn(),
    getMemoryProvenance: vi.fn(),
    createPartner: vi.fn(async (input: { name: string; responsibility: string }) => ({
      botId: "new-bot", name: input.name, tagline: input.responsibility, avatarUrl: null,
    })),
  } as unknown as W3PartnerClient;
}

describe("R-30 伙伴名录卡片四宫格稳定控件", () => {
  it("四个快捷入口在同一组内按职能、会话、记忆、资料排列，使用专用格子类而非独立药丸按钮", async () => {
    render(<PartnerBotPage client={pageClient([summary("ink", "云杉", 2, 6)])} openSession={vi.fn()} enhancementsClient={enhancements()} w3Client={w3Client()} />);
    await screen.findByText("云杉");
    const group = screen.getByRole("group", { name: "云杉 快捷入口" });
    expect(group.classList.contains("crew-options")).toBe(true);
    const buttons = within(group).getAllByRole("button") as HTMLButtonElement[];
    expect(buttons).toHaveLength(4);
    expect(buttons.map(button => (button.textContent ?? "").replace(/\s+/g, " ").trim()))
      .toEqual(["职能 2", "会话", "记忆 6", "资料"]);
    expect(buttons.map(button => button.getAttribute("aria-label")))
      .toEqual(["云杉 · 已挂载职能", "云杉 · 项目会话", "云杉 · 记忆", "云杉 · 伙伴资料"]);
    for (const button of buttons) {
      expect(button.className).toBe("crew-cell-btn");
      expect(button.className).not.toContain("sf-btn");
      expect(button.className).not.toContain("sf-btn-sm");
      expect(button.getAttribute("type")).toBe("button");
    }
  });

  it("点击记忆格子仍打开该伙伴的记忆房间，其他伙伴不受影响", async () => {
    const client = pageClient([summary("ink", "云杉", 2, 6), summary("lens", "小岚", 0, 0)]);
    render(<PartnerBotPage client={client} openSession={vi.fn()} enhancementsClient={enhancements()} w3Client={w3Client()} />);
    await screen.findByText("云杉");
    const memoryButton = screen.getByRole("button", { name: "云杉 · 记忆" });
    expect(memoryButton.textContent?.trim()).toBe("记忆 6");
    fireEvent.click(memoryButton);
    const region = await screen.findByRole("region", { name: "伙伴记忆" });
    expect(region).toBeTruthy();
    expect(client.getBotDetail).toHaveBeenCalledWith("ink");
    expect(client.getBotDetail).not.toHaveBeenCalledWith("lens");
    expect(screen.getByRole("button", { name: "记忆" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("样式固定为 2×2 等高网格、15px 字号与 36px 行高，旧的 flex-wrap 折行已移除", () => {
    const optionsRule = /\.crew-options\{([^}]*)\}/.exec(galleryStyle)?.[1] ?? "";
    expect(optionsRule).toContain("display:grid");
    expect(optionsRule).toContain("grid-template-columns:repeat(2,minmax(0,1fr))");
    expect(optionsRule).toContain("grid-auto-rows:36px");
    expect(optionsRule).toContain("gap:0");
    expect(optionsRule).toContain("width:100%");
    expect(optionsRule).toContain("max-width:176px");
    expect(optionsRule).toContain("overflow:hidden");
    expect(optionsRule).not.toContain("flex-wrap");
    expect(optionsRule).not.toContain("display:flex");

    const cellRule = /\.crew-line\s+\.crew-options\s*>\s*button\.crew-cell-btn\{([^}]*)\}/.exec(galleryStyle)?.[1] ?? "";
    expect(cellRule).toContain("font-size:15px");
    expect(cellRule).toContain("height:36px");
    expect(cellRule).toContain("min-height:36px");
    expect(cellRule).toContain("min-width:0");
    expect(cellRule).toContain("width:100%");
    expect(cellRule).toContain("justify-content:center");
    expect(cellRule).toContain("white-space:nowrap");
    expect(cellRule).toContain("text-overflow:ellipsis");
    expect(cellRule).toContain("font-variant-numeric:tabular-nums");
    expect(galleryStyle).toMatch(/\.crew-options\s*>\s*button\.crew-cell-btn:nth-child\(odd\)\{border-right:1px solid /);
    expect(galleryStyle).toMatch(/\.crew-options\s*>\s*button\.crew-cell-btn:nth-child\(-n\+2\)\{border-bottom:1px solid /);
    expect(galleryStyle).toMatch(/\.crew-cell-btn:focus-visible\{outline:2px solid /);
    expect(galleryStyle).toMatch(/\.crew-cell-btn:disabled\{opacity:\.45;cursor:not-allowed/);
    expect(galleryStyle).toMatch(/@media \(prefers-reduced-motion:reduce\)\{\.crew-line \.crew-options > button\.crew-cell-btn\{transition:none\}\}/);
  });

  it("记忆数为 0 与 207 时按钮数量、分组结构与类名一致，且无动态行内宽度", async () => {
    const client = pageClient([summary("zero", "零记", 0, 0), summary("many", "多记", 3, 207)]);
    render(<PartnerBotPage client={client} openSession={vi.fn()} enhancementsClient={enhancements()} w3Client={w3Client()} />);
    await screen.findByText("零记");
    const zeroGroup = screen.getByRole("group", { name: "零记 快捷入口" });
    const manyGroup = screen.getByRole("group", { name: "多记 快捷入口" });
    const zeroButtons = within(zeroGroup).getAllByRole("button");
    const manyButtons = within(manyGroup).getAllByRole("button");
    expect(zeroButtons).toHaveLength(4);
    expect(manyButtons).toHaveLength(4);
    expect(zeroButtons.map(button => button.textContent?.trim())).toEqual(["职能 0", "会话", "记忆 0", "资料"]);
    expect(manyButtons.map(button => button.textContent?.trim())).toEqual(["职能 3", "会话", "记忆 207", "资料"]);
    expect(zeroGroup.className).toBe("crew-options");
    expect(manyGroup.className).toBe("crew-options");
    expect(zeroButtons.map(button => button.className)).toEqual(manyButtons.map(button => button.className));
    for (const button of [...zeroButtons, ...manyButtons]) {
      expect(button.hasAttribute("style")).toBe(false);
      expect((button as HTMLElement).style.width).toBe("");
      expect((button as HTMLElement).style.minWidth).toBe("");
    }
  });
});
