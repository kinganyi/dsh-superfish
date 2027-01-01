// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { W3PartnerCreateDialog } from "../src/client/stage-n1/partner-bot/w3-partner-create-dialog.tsx";
import { PartnerBotPage } from "../src/client/stage-n1/partner-bot/index.tsx";
import { Avatar } from "../src/client/stage-n1/partner-bot/sections.tsx";
import { galleryStyle } from "../src/client/stage-n1/partner-bot/galleryStyle.ts";
import { partnerStyles } from "../src/client/stage-n1/partner-bot/styles.ts";
import { SUBNAV_STYLES, SUBNAV_TAB_ICON_SIZE } from "../src/client/styles/subnav.ts";
import { DiverPortrait } from "../src/client/pages/bots/Mariners.tsx";
import {
  ROBOT_AVATAR_STYLES,
  parseRobotAvatar,
  readAvatar,
  robotAvatarValue,
  saveAvatar,
} from "../src/client/pages/bots/avatar.ts";
import { decodeAvatar, cropAvatar } from "../src/client/pages/bots/AvatarPicker.tsx";
import type { BotPageApiClient, N1BotDetail } from "../src/shared/stage-n1-contracts.ts";
import type { BotEnhancementsClient } from "../src/shared/n1-bot-overview-contract.ts";
import type { W3PartnerClient } from "../src/client/stage-n1/partner-bot/w3-partner-client.ts";

vi.mock("../src/client/pages/bots/AvatarPicker.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/pages/bots/AvatarPicker.tsx")>();
  return { ...actual, decodeAvatar: vi.fn(), cropAvatar: vi.fn() };
});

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

function sampleBot(botId: string, name: string): N1BotDetail {
  return {
    botId, name, tagline: "文字编辑", bio: `${name}的简介`, avatarUrl: "/legacy-portrait.png",
    skills: [], longTermMemories: [], projectMemories: [], activeSessions: [],
  };
}

function pageClient(bots: N1BotDetail[]) {
  return {
    listBotSummaries: vi.fn(async () => bots.map((bot) => ({
      botId: bot.botId, name: bot.name, tagline: bot.tagline, avatarUrl: bot.avatarUrl,
      skillCount: bot.skills.length, memoryCount: bot.longTermMemories.length + bot.projectMemories.length,
    }))),
    getBotDetail: vi.fn(async (id: string) => {
      const bot = bots.find((item) => item.botId === id);
      if (!bot) throw new Error("missing partner");
      return structuredClone(bot);
    }),
    updateBotProfile: vi.fn(async (id: string, changes: { name?: string; bio?: string }) => {
      const bot = bots.find((item) => item.botId === id)!;
      Object.assign(bot, changes);
      return structuredClone(bot);
    }),
    forgetBotMemory: vi.fn(async () => undefined),
  } satisfies BotPageApiClient;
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

function w3Client(create?: W3PartnerClient["createPartner"]): W3PartnerClient {
  return {
    getMemoryBuckets: vi.fn(async () => { throw new Error("not used"); }),
    getMemoryCounts: vi.fn(async () => []),
    addPersonalMemory: vi.fn(),
    removePersonalMemory: vi.fn(),
    setMemoryAiVisible: vi.fn(),
    getInjectionReceipt: vi.fn(),
    getMemoryProvenance: vi.fn(),
    createPartner: create ?? vi.fn(async (input) => ({
      botId: "new-bot", name: input.name, tagline: input.responsibility, avatarUrl: null,
    })),
  } as unknown as W3PartnerClient;
}

describe("R-14 默认机器人头像与造型编码", () => {
  it("avatar === null 渲染带眼睛的机器人 SVG，不落 Plate 插画", () => {
    const { container } = render(<DiverPortrait bot={{ botId: "ink", name: "云杉" }} avatar={null} size={64} />);
    const robot = container.querySelector("svg.sf-crew-diver");
    expect(robot).toBeTruthy();
    expect(robot?.querySelector(".sf-crew-gaze")).toBeTruthy();
    expect(robot?.querySelector(".sf-crew-dive")).toBeTruthy();
    expect(container.querySelector(".folio-actor")).toBeNull();
  });

  it("旗舰默认与 avatar 0 戴皇冠；非旗舰默认不戴；数字皮肤与图片兼容", () => {
    const flagship = render(<DiverPortrait bot={{ botId: "boss", name: "超级肥鱼", isFlagship: true }} avatar={null} size={64} />);
    expect(flagship.container.querySelector('svg.sf-crew-diver path[fill="#ffd262"]')).toBeTruthy();
    const zero = render(<DiverPortrait bot={{ botId: "lead", name: "小岚" }} avatar={0} size={64} />);
    expect(zero.container.querySelector('svg.sf-crew-diver path[fill="#ffd262"]')).toBeTruthy();
    const ordinary = render(<DiverPortrait bot={{ botId: "lead", name: "小岚" }} avatar={null} size={64} />);
    expect(ordinary.container.querySelector('svg.sf-crew-diver path[fill="#ffd262"]')).toBeNull();
    const plate = render(<DiverPortrait bot={{ botId: "plate", name: "小岚" }} avatar={9} size={64} />);
    expect(plate.container.querySelector("svg.sf-crew-diver")).toBeNull();
    expect(plate.container.querySelector(".folio-actor")).toBeTruthy();
    const image = render(<DiverPortrait bot={{ botId: "img", name: "小岚" }} avatar="data:image/webp;base64,AAAA" size={64} />);
    expect(image.container.querySelector("img.sf-crew-diver")?.getAttribute("src")).toBe("data:image/webp;base64,AAAA");
  });

  it("suit 造型编码可解析，渲染为机器人而不是图片；不同名字得到稳定且不同的自动造型", () => {
    const value = robotAvatarValue(2, 3, 1);
    expect(value).toBe("suit:2:3:1");
    expect(parseRobotAvatar(value)).toEqual({ index: 2, fin: 3, eyes: 1 });
    expect(parseRobotAvatar("data:image/webp;base64,AAAA")).toBeNull();
    localStorage.setItem("dsh-superfish:avatar:v1:bad", "suit:9:9:9");
    expect(readAvatar("bad")).toBeNull();
    const { container } = render(<DiverPortrait bot={{ botId: "x", name: "小岚" }} avatar={value} size={64} />);
    expect(container.querySelector("img.sf-crew-diver")).toBeNull();
    expect(container.querySelector("svg.sf-crew-diver")).toBeTruthy();
    const a = render(<DiverPortrait bot={{ botId: "a", name: "云杉" }} avatar={null} size={64} />);
    const b = render(<DiverPortrait bot={{ botId: "b", name: "小岚" }} avatar={null} size={64} />);
    expect(a.container.innerHTML).not.toBe(b.container.innerHTML);
  });

  it("保存的编码机器人或上传图片在头像组件中生效，旧地址不再覆盖", () => {
    localStorage.clear();
    expect(readAvatar("ink")).toBeNull();
    saveAvatar("ink", robotAvatarValue(3, 2, 1));
    expect(readAvatar("ink")).toBe("suit:3:2:1");
    const robotView = render(<Avatar bot={{ botId: "ink", name: "云杉" }} />);
    expect(robotView.container.querySelector("svg.sf-crew-diver")).toBeTruthy();
    expect(robotView.container.querySelector("img")).toBeNull();
    robotView.unmount();
    saveAvatar("ink", "data:image/webp;base64,AAAA");
    const imageView = render(<Avatar bot={{ botId: "ink", name: "云杉" }} />);
    expect(imageView.container.querySelector("img.sf-crew-diver")?.getAttribute("src")).toBe("data:image/webp;base64,AAAA");
    imageView.unmount();
    saveAvatar("ink", null);
  });
});

describe("R-18 / R-14 列表紧凑网格与公共二级导航", () => {
  it("列宽缩小到 176px、头像 84px、弱动效内包含眨眼与悬浮", () => {
    expect(galleryStyle).toContain("minmax(min(176px,100%),1fr)");
    expect(galleryStyle).toContain("column-gap:14px;row-gap:18px");
    expect(galleryStyle).toContain("width:84px;height:84px");
    expect(galleryStyle).toContain("max-height:84px");
    expect(galleryStyle).toContain(".crew-options{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-auto-rows:36px;gap:0;width:100%;max-width:176px;margin:10px auto 0");
    const reduced = galleryStyle.slice(galleryStyle.indexOf("@media (prefers-reduced-motion:no-preference)"));
    expect(reduced).toContain(".sf-crew-gaze");
    expect(reduced).toContain("animation:sf-crew-blink");
    expect(reduced).toContain(".sf-crew-diver");
    expect(reduced).toContain("sf-robot-float");
    expect(galleryStyle).not.toContain(".crew-bar button[aria-pressed]");
  });

  it("页签命中 sf-subnav-tab、图标 20、顶栏 52px 公共类；卡片头像错开相位且默认机器人", async () => {
    localStorage.clear();
    const client = pageClient([sampleBot("ink", "云杉"), sampleBot("lens", "小岚")]);
    render(<PartnerBotPage client={client} openSession={vi.fn()} enhancementsClient={enhancements()} w3Client={w3Client()} />);
    await screen.findByText("云杉");
    const header = document.querySelector("header.crew-bar");
    expect(header?.classList.contains("sf-subnav-bar")).toBe(true);
    const tabs = Array.from(header?.querySelectorAll("button.sf-subnav-tab") ?? []) as HTMLButtonElement[];
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(["伙伴", "职能库"]);
    for (const tab of tabs) {
      expect(tab.classList.contains("sf-btn")).toBe(false);
      expect(tab.querySelector("svg")?.getAttribute("width")).toBe(String(SUBNAV_TAB_ICON_SIZE));
      expect(tab.querySelector("svg")?.getAttribute("height")).toBe(String(SUBNAV_TAB_ICON_SIZE));
    }
    expect(tabs[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(tabs[1]?.getAttribute("aria-pressed")).toBe("false");
    expect(Array.from(document.querySelectorAll("style")).map((style) => style.textContent).join("\n")).toContain(SUBNAV_STYLES);
    expect(galleryStyle).toContain(".crew-bar{display:flex;align-items:center;gap:4px;flex-wrap:nowrap;min-height:52px");
    expect(galleryStyle).toContain(".crew-room nav button[aria-pressed=true]{box-shadow:inset 0 -3px var(--brass)");
    expect(partnerStyles).toContain("button:not(.sf-btn):not(.sf-subnav-tab)");
    expect(SUBNAV_TAB_ICON_SIZE).toBe(20);

    const cards = Array.from(document.querySelectorAll(".crew-line .crew-print")) as HTMLElement[];
    expect(cards).toHaveLength(2);
    expect(cards[0]?.querySelector("svg.sf-crew-diver .sf-crew-gaze")).toBeTruthy();
    expect(cards[0]?.querySelector("img")).toBeNull();
    expect(cards[1]?.style.getPropertyValue("--crew-phase")).toBe("-0.4s");
    expect(cards[1]?.style.animationDelay).toBe("70ms");

    fireEvent.click(screen.getByRole("button", { name: "云杉 · 伙伴资料" }));
    const portraitGroup = await screen.findByRole("group", { name: "伙伴头像" });
    expect(portraitGroup.querySelector("svg.sf-crew-diver .sf-crew-gaze")).toBeTruthy();
    expect(portraitGroup.querySelector("img")).toBeNull();
  });
});

describe("R-20 新建伙伴头像选择与上传", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(decodeAvatar).mockReset();
    vi.mocked(cropAvatar).mockReset();
  });

  it("没有头像地址输入框；网格含自动推荐与 18 款机器人；点选后创建并保存一致的造型", async () => {
    const createPartner = vi.fn(async (input: { name: string; responsibility: string }) => ({
      botId: "bot_new_1", name: input.name, tagline: input.responsibility, avatarUrl: null,
    }));
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(
      <W3PartnerCreateDialog open client={{ createPartner } as unknown as W3PartnerClient} onClose={onClose} onCreated={onCreated} />,
    );
    expect(screen.queryByText(/头像地址/)).toBeNull();
    expect(document.querySelector('input[placeholder*="https://"]')).toBeNull();
    expect(document.querySelector('input[placeholder*="data:image"]')).toBeNull();
    const textInputs = Array.from(document.querySelectorAll<HTMLInputElement>(".sf-dialog-body input"))
      .filter((input) => !input.hidden && input.type !== "file");
    expect(textInputs.map((input) => input.getAttribute("aria-label"))).toEqual(["伙伴名字", "一句话职责"]);
    expect(screen.getByRole("button", { name: "上传头像" })).toBeTruthy();
    const grid = screen.getByRole("group", { name: "头像款式" });
    const options = within(grid).getAllByRole("button");
    expect(options).toHaveLength(19);
    expect(within(grid).getByRole("button", { name: "自动推荐（默认）" }).getAttribute("aria-pressed")).toBe("true");
    const robotButtons = options.filter((option) => /^机器人头像 \d+/.test(option.getAttribute("aria-label") ?? ""));
    expect(robotButtons).toHaveLength(18);
    expect(robotButtons.every((option) => option.querySelector("svg.sf-crew-diver"))).toBe(true);
    expect(screen.getByRole("img", { name: "当前头像预览" }).querySelector("svg.sf-crew-diver")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("伙伴名字"), { target: { value: "新伙伴" } });
    fireEvent.change(screen.getByLabelText("一句话职责"), { target: { value: "负责新建验证" } });
    const chosen = within(grid).getByRole("button", { name: /^机器人头像 1（/ });
    fireEvent.click(chosen);
    expect(chosen.getAttribute("aria-pressed")).toBe("true");
    expect(within(grid).getByRole("button", { name: "自动推荐（默认）" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("img", { name: "当前头像预览" }).querySelector("svg.sf-crew-diver")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "创建伙伴" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(createPartner).toHaveBeenCalledWith({ name: "新伙伴", responsibility: "负责新建验证" });
    expect(createPartner.mock.calls[0]?.[0]).not.toHaveProperty("avatarUrl");
    const style = ROBOT_AVATAR_STYLES[0]!;
    const expected = robotAvatarValue(style.index, style.fin, style.eyes);
    expect(localStorage.getItem("dsh-superfish:avatar:v1:bot_new_1")).toBe(expected);
    expect(readAvatar("bot_new_1")).toBe(expected);
    expect(onClose).toHaveBeenCalled();

    const persisted = render(<Avatar bot={{ botId: "bot_new_1", name: "新伙伴" }} />);
    const reference = render(<DiverPortrait bot={{ botId: "", name: "新伙伴" }} avatar={expected} size={148} />);
    expect(persisted.container.querySelector("svg.sf-crew-diver")?.innerHTML)
      .toBe(reference.container.querySelector("svg.sf-crew-diver")?.innerHTML);
  });

  it("本地上传：解码裁剪成 webp data URL 后保存；解码失败给出友好提示", async () => {
    const bitmap = { width: 120, height: 80, close: vi.fn() };
    vi.mocked(decodeAvatar).mockResolvedValueOnce(bitmap as unknown as ImageBitmap);
    vi.mocked(cropAvatar).mockReturnValueOnce("data:image/webp;base64,AAAA");
    const createPartner = vi.fn(async (input: { name: string; responsibility: string }) => ({
      botId: "bot_new_2", name: input.name, tagline: input.responsibility, avatarUrl: null,
    }));
    const onCreated = vi.fn();
    render(
      <W3PartnerCreateDialog open client={{ createPartner } as unknown as W3PartnerClient} onClose={vi.fn()} onCreated={onCreated} />,
    );
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput.hidden).toBe(true);
    expect(fileInput.getAttribute("accept")).toBe("image/png,image/jpeg,image/webp");
    const file = new File(["png"], "portrait.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByRole("img", { name: "当前头像预览" }).querySelector("img.sf-crew-diver")?.getAttribute("src"))
      .toBe("data:image/webp;base64,AAAA"));
    expect(decodeAvatar).toHaveBeenCalledWith(file);
    expect(cropAvatar).toHaveBeenCalledWith(bitmap, 50);
    expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("group", { name: "头像款式" }).querySelector('button[aria-pressed="true"]')).toBeNull();
    fireEvent.change(screen.getByLabelText("伙伴名字"), { target: { value: "上传伙伴" } });
    fireEvent.change(screen.getByLabelText("一句话职责"), { target: { value: "负责上传验证" } });
    fireEvent.click(screen.getByRole("button", { name: "创建伙伴" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(createPartner).toHaveBeenCalledWith({ name: "上传伙伴", responsibility: "负责上传验证" });
    expect(localStorage.getItem("dsh-superfish:avatar:v1:bot_new_2")).toBe("data:image/webp;base64,AAAA");

    vi.mocked(decodeAvatar).mockRejectedValueOnce(new Error("请选择 PNG、JPG 或 WebP 图片。"));
    fireEvent.change(fileInput, { target: { files: [new File(["gif"], "bad.gif", { type: "image/gif" })] } });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("请选择 PNG、JPG 或 WebP 图片。");
    expect(screen.getByRole("group", { name: "头像款式" }).querySelector('button[aria-pressed="true"]')?.getAttribute("aria-label"))
      .toBe("自动推荐（默认）");
  });

  it("不选头像时创建不写本地头像存储", async () => {
    const createPartner = vi.fn(async (input: { name: string; responsibility: string }) => ({
      botId: "bot_new_3", name: input.name, tagline: input.responsibility, avatarUrl: null,
    }));
    const onCreated = vi.fn();
    render(<W3PartnerCreateDialog open client={{ createPartner } as unknown as W3PartnerClient} onClose={vi.fn()} onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText("伙伴名字"), { target: { value: "默认伙伴" } });
    fireEvent.change(screen.getByLabelText("一句话职责"), { target: { value: "使用自动推荐" } });
    fireEvent.click(screen.getByRole("button", { name: "创建伙伴" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(createPartner).toHaveBeenCalledWith({ name: "默认伙伴", responsibility: "使用自动推荐" });
    expect(localStorage.getItem("dsh-superfish:avatar:v1:bot_new_3")).toBeNull();
  });
});

describe("R-48 伙伴/职能页主题令牌收口", () => {
  it("n1b 别名首取 --sf-*，强调/危险/焦点/浅淡底由主题令牌派生，不再写死或回绑 atelier", () => {
    expect(partnerStyles).toContain("--n1b-canvas:var(--sf-bg,");
    expect(partnerStyles).toContain("--n1b-rail:var(--sf-surface,");
    expect(partnerStyles).toContain("--n1b-line:var(--sf-border,");
    expect(partnerStyles).toContain("--n1b-ink:var(--sf-ink,");
    expect(partnerStyles).toContain("--n1b-muted:var(--sf-ink-2,");
    expect(partnerStyles).toContain("--n1b-accent:var(--sf-accent,");
    expect(partnerStyles).toContain("--n1b-tint:var(--sf-accent-soft,");
    expect(partnerStyles).toContain("--n1b-danger:var(--sf-danger,");
    expect(partnerStyles).toContain("--n1b-caution:var(--sf-warn-soft,var(--sf-warn,");
    expect(partnerStyles).toContain("box-shadow:0 0 0 2px var(--sf-focus-halo");
    expect(partnerStyles).not.toContain("--n1b-accent:light-dark(");
    expect(partnerStyles).not.toContain("--n1b-canvas:var(--atelier-");
    expect(partnerStyles).not.toContain("var(--folio-fibre)");
    expect(galleryStyle).not.toContain("ATELIER_PALETTE");
    expect(galleryStyle).not.toContain("lightDark(");
    expect(galleryStyle).not.toContain("light-dark(");
    expect(galleryStyle).not.toContain("--dsw-alias-");
    expect(galleryStyle).not.toContain("var(--folio-fibre)");
    expect(galleryStyle).not.toContain("--atelier-paper");
    expect(galleryStyle).not.toContain("--atelier-line");
    expect(galleryStyle).not.toContain("--atelier-base");
    expect(galleryStyle).not.toContain("--atelier-accent");
    const optionsRule = /\.crew-options\{([^}]*)\}/.exec(galleryStyle)?.[1] ?? "";
    expect(optionsRule).toContain("border:1px solid var(--sf-border,");
    expect(optionsRule).toContain("background:var(--sf-surface,");
    const stageRule = /\.crew-stage\{([^}]*)\}/.exec(galleryStyle)?.[1] ?? "";
    expect(stageRule).toContain("var(--sf-surface,");
    expect(stageRule).toContain("var(--sf-bg,");
    expect(stageRule).toContain("var(--sf-surface-subtle,");
  });
});
