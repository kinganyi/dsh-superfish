/**
 * Phase-1 onboarding guide card configuration (`tests/onboarding-guide/guide-config.test.ts`).
 * Locks the three core cards, the folded legacy group, and the visual/copy constraints.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GUIDE_CORE_CARDS,
  GUIDE_CORE_GROUP_TITLE,
  GUIDE_MORE_SUMMARY,
  GUIDE_TASK_GROUPS,
} from "../../src/client/onboarding/guide-defaults/contract.ts";
import { ONBOARDING_GUIDE_CSS } from "../../src/client/onboarding/guide-defaults/styles.ts";

const ROOT = join(import.meta.dirname, "..", "..");

describe("OnboardingGuideEntry card configuration", () => {
  it("declares exactly three core phase-1 cards in order: project, memory, corpus", () => {
    expect(GUIDE_CORE_CARDS.map((card) => card.action)).toEqual(["project", "memory", "corpus"]);
    expect(GUIDE_CORE_CARDS.map((card) => card.title)).toEqual(["创建项目", "录入记忆", "录入语料"]);
    expect(GUIDE_CORE_CARDS.map((card) => card.id)).toEqual(["project-intake", "memory-intake", "corpus-triage"]);
    for (const card of GUIDE_CORE_CARDS) {
      expect(card.description.trim().length).toBeGreaterThan(8);
      expect(card.buttonLabel.trim().length).toBeGreaterThan(0);
    }
    expect(GUIDE_CORE_CARDS.filter((card) => card.primary === true).length).toBe(1);
    expect(GUIDE_CORE_CARDS[0]!.primary).toBe(true);
    expect(GUIDE_CORE_GROUP_TITLE).toBe("从这里开始");
    expect(GUIDE_MORE_SUMMARY).toBe("更多数据准备（可选）");
  });

  it("keeps the legacy data-prep group exported with the two old tasks", () => {
    expect(GUIDE_TASK_GROUPS.length).toBe(1);
    expect(GUIDE_TASK_GROUPS[0]!.key).toBe("data-prep");
    expect(GUIDE_TASK_GROUPS[0]!.title).toBe("数据准备（可选）");
    expect(GUIDE_TASK_GROUPS[0]!.cards.map((card) => card.action)).toEqual(["wizard", "ingest"]);
    expect(GUIDE_TASK_GROUPS[0]!.cards.map((card) => card.title)).toEqual(["一键初始化", "目录初建"]);
    expect(GUIDE_TASK_GROUPS[0]!.cards[0]!.description).toContain("扫描已有会话，提炼记忆、偏好与项目草案");
    expect(GUIDE_TASK_GROUPS[0]!.cards[1]!.description).toContain("按批次整理进海底书房知识库");
  });

  it("keeps guide copy and CSS compliant: >=15px, var(--sf-*), no color-mix, no banned words", () => {
    const sourceFiles = [
      "src/client/onboarding/OnboardingGuideEntry.tsx",
      "src/client/onboarding/guide-defaults/contract.ts",
      "src/client/onboarding/guide-defaults/styles.ts",
    ];
    for (const rel of sourceFiles) {
      const text = readFileSync(join(ROOT, rel), "utf8");
      expect(text.includes("工作线"), `${rel} must not contain the banned copy word`).toBe(false);
      expect(text.includes("您"), `${rel} must not contain the banned pronoun`).toBe(false);
    }
    const texts = [
      ...GUIDE_CORE_CARDS.flatMap((card) => [card.title, card.description, card.buttonLabel]),
      GUIDE_CORE_GROUP_TITLE,
      GUIDE_MORE_SUMMARY,
      ...GUIDE_TASK_GROUPS.flatMap((group) => [
        group.title,
        ...group.cards.flatMap((card) => [card.title, card.description, card.buttonLabel]),
      ]),
    ];
    for (const text of texts) {
      expect(text).not.toContain("您");
      expect(text).not.toContain("工作线");
      expect(text).not.toMatch(/[✓✗]/);
    }
    expect(ONBOARDING_GUIDE_CSS).not.toMatch(/color-mix\s*\(/i);
    expect(ONBOARDING_GUIDE_CSS).toContain("var(--sf-");
    expect(ONBOARDING_GUIDE_CSS).toContain("@media (prefers-reduced-motion:reduce)");
    const sizes = [...ONBOARDING_GUIDE_CSS.matchAll(/font-size\s*:\s*([0-9.]+)px/g)].map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) expect(size).toBeGreaterThanOrEqual(15);
    // Original trigger contract stays intact.
    expect(ONBOARDING_GUIDE_CSS).toContain(".sfg-guide-trigger{");
    expect(ONBOARDING_GUIDE_CSS).toContain("height:32px");
    expect(ONBOARDING_GUIDE_CSS).toContain("font-size:15px");
    expect(ONBOARDING_GUIDE_CSS).toContain("border-radius:16px");
  });
});
