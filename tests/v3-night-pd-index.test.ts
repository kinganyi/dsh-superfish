import { describe, expect, it } from "vitest";
import {
  SETTING_GROUP_LABEL,
  SETTING_SEARCH_ITEMS,
  findSettingItemByAnchor,
  isPartnerGuideQuery,
  queryTerms,
  searchSettingItems,
} from "../src/client/pages/settings/settingsItemIndex.ts";

describe("S09 settingsItemIndex · 真实设置子项关键词索引", () => {
  it("索引 40 条（≥39），id 唯一，每条都有真实分区、标题、关键词与 kebab-case anchor", () => {
    expect(SETTING_SEARCH_ITEMS.length).toBeGreaterThanOrEqual(39);
    const ids = SETTING_SEARCH_ITEMS.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of SETTING_SEARCH_ITEMS) {
      expect(item.group in SETTING_GROUP_LABEL, item.id).toBe(true);
      expect(item.title.trim().length).toBeGreaterThan(1);
      expect(item.keywords.trim().length).toBeGreaterThan(1);
      expect(item.anchor).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    }
  });

  it("关键词「备份」命中真备份（w3center）与旧版备份（health）两条不同子项", () => {
    const hits = searchSettingItems("备份");
    expect(hits.some((item) => item.id === "center-true-backup" && item.group === "w3center" && item.anchor === "center-true-backup")).toBe(true);
    expect(hits.some((item) => item.id === "health-backup-legacy" && item.group === "health" && item.anchor === "health-backup-legacy")).toBe(true);
  });

  it("关键词「L0」命中 w3cap 的 L0 只读快速开关，带 tierTab=L0 与 anchor cap-l0", () => {
    const hits = searchSettingItems("L0");
    const cap = hits.find((item) => item.id === "cap-l0");
    expect(cap).toBeTruthy();
    expect(cap?.group).toBe("w3cap");
    expect(cap?.tierTab).toBe("L0");
    expect(cap?.anchor).toBe("cap-l0");
  });

  it("关键词「探测」命中 w3probe 的本机工具链探测结果（anchor probe-runtime）", () => {
    const hits = searchSettingItems("探测");
    expect(hits.some((item) => item.group === "w3probe" && item.anchor === "probe-runtime")).toBe(true);
    expect(hits.some((item) => item.id === "probe-agents" && item.anchor === "probe-agents")).toBe(true);
  });

  it("「立绘」不伪造设置项：索引 0 命中，并触发伙伴详情诚实引导；绝不得指向「远端执行」", () => {
    expect(searchSettingItems("立绘")).toEqual([]);
    expect(searchSettingItems("头像")).toEqual([]);
    expect(isPartnerGuideQuery("立绘")).toBe(true);
    expect(isPartnerGuideQuery("伙伴头像")).toBe(true);
    expect(isPartnerGuideQuery("备份")).toBe(false);
    const remote = searchSettingItems("远端执行").find((item) => item.id === "avatar-remote");
    expect(remote).toBeTruthy();
    expect(remote?.keywords).not.toContain("立绘");
    expect(remote?.keywords).not.toContain("头像");
  });

  it("Webhook / 令牌 / 接入来源 命中 storage-tokens（storageSection=3）", () => {
    for (const q of ["Webhook", "令牌", "访问日志"]) {
      const hit = searchSettingItems(q).find((item) => item.id === "storage-tokens");
      expect(hit, q).toBeTruthy();
      expect(hit?.group).toBe("storage");
      expect(hit?.storageSection).toBe(3);
    }
  });

  it("「统一真相」命中 w24gov 的 truth 子页签项；「巡检」命中 patrol 子页签项", () => {
    const truth = searchSettingItems("统一真相").find((item) => item.id === "gov-truth-search");
    expect(truth?.group).toBe("w24gov");
    expect(truth?.govTab).toBe("truth");
    const path = searchSettingItems("路径根").find((item) => item.id === "gov-path-roots");
    expect(path?.govTab).toBe("truth");
    const patrol = searchSettingItems("巡检").find((item) => item.id === "gov-patrol");
    expect(patrol?.govTab).toBe("patrol");
  });

  it("多词查询按 AND 语义；「权限 模拟」命中权限模拟测试（security）", () => {
    expect(queryTerms("  权限   模拟 ")).toEqual(["权限", "模拟"]);
    const hits = searchSettingItems("权限 模拟");
    expect(hits.some((item) => item.id === "sec-simulate" && item.group === "security")).toBe(true);
  });

  it("findSettingItemByAnchor 可反查深链锚点；未知锚点返回 undefined", () => {
    expect(findSettingItemByAnchor("storage-tiering")?.storageSection).toBe(1);
    expect(findSettingItemByAnchor("gov-cold-migration")?.govTab).toBe("truth");
    expect(findSettingItemByAnchor("cap-l2")?.tierTab).toBe("L2");
    expect(findSettingItemByAnchor("no-such-anchor")).toBeUndefined();
  });

  it("includeSelf=false（没有本体伴侣块）时不返回 self 分区子项", () => {
    expect(searchSettingItems("唤醒", { includeSelf: false })).toEqual([]);
    expect(searchSettingItems("唤醒", { includeSelf: true }).some((item) => item.id === "self-wake")).toBe(true);
  });

  it("Y3：self 三条索引各有独立锚点；exec-permission 标题与真实内容一致", () => {
    expect(findSettingItemByAnchor("self-wake")?.id).toBe("self-wake");
    expect(findSettingItemByAnchor("self-batch-auth")?.id).toBe("self-batch-auth");
    expect(findSettingItemByAnchor("self-more")?.id).toBe("self-more");
    // 经典壳退役：不再存在「经典高级设置面板」入口或锚点。
    expect(findSettingItemByAnchor("self-classic")).toBeUndefined();
    expect(SETTING_SEARCH_ITEMS.some((item) => item.title.includes("经典") || item.keywords.includes("经典"))).toBe(false);
    expect(findSettingItemByAnchor("self-config")).toBeUndefined();
    expect(SETTING_SEARCH_ITEMS.find((item) => item.id === "exec-permission")?.title).toBe("执行器连接测试与权限模拟");
  });
});
