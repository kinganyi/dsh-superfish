/**
 * Onboarding copy cleanup guard (`tests/onboarding-copy/workline-copy.test.ts`).
 *
 * Owner asked to remove the user-visible over-specialised word (we assert the literal
 * string stored in the `BANNED` constant below) from every file under
 * `src/client/onboarding`, including comments. New labels use plain
 * "分组" / "项目分组" wording instead. Only display copy changed; underlying
 * worklines/streamCount fields and API names stay untouched.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
const ONBOARDING_CLIENT = join(ROOT, "src", "client", "onboarding");
const BANNED = "\u5de5\u4f5c\u7ebf"; // the retired display word

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(?:ts|tsx|js|jsx|css)$/i.test(entry.name)) out.push(full);
  }
  return out.sort();
}

describe("onboarding copy cleanup", () => {
  it("has zero banned display word occurrences in every src/client/onboarding source file (comments included)", () => {
    const files = listSourceFiles(ONBOARDING_CLIENT);
    expect(files.length).toBeGreaterThan(5);
    const hits: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const count = text.split(BANNED).length - 1;
      if (count > 0) hits.push(`${relative(ROOT, file).replace(/\\/g, "/")}: ${count}`);
    }
    expect(hits).toEqual([]);
  });

  it("OnboardingWizard.tsx and registerSfInitCommand.ts are individually clean and use the new wording", () => {
    const wizardPath = join(ONBOARDING_CLIENT, "OnboardingWizard.tsx");
    const commandPath = join(ONBOARDING_CLIENT, "registerSfInitCommand.ts");
    const wizard = readFileSync(wizardPath, "utf8");
    const command = readFileSync(commandPath, "utf8");
    expect(wizard.split(BANNED).length - 1).toBe(0);
    expect(command.split(BANNED).length - 1).toBe(0);
    // Display copy now uses plain wording; underlying fields/API names are unchanged.
    expect(wizard).toContain("推荐分组（");
    expect(wizard).toContain("分组名称 ${wl.name}");
    expect(wizard).toContain("删除分组 ${wl.name}");
    expect(wizard).toContain("个分组、{totalBots} 位已有伙伴匹配");
    expect(wizard).toContain("这批项目、分组和会话归属已按你的确认一次建好");
    expect(wizard).toContain("分组 ${String(p.streamCount)}");
    expect(wizard).toContain("本批创建的项目、分组或归属记录");
    expect(wizard).toContain("个分组）</li>");
    expect(command).toContain("整理成项目、分组和伙伴");
    expect(command).toContain("生成项目、分组和伙伴草稿");
    // Data fields and ids stay untouched.
    expect(wizard).toContain(".worklines.length");
    expect(wizard).toContain("p.streamCount");
    expect(command).toContain("createElement(OnboardingWizard, { apiBase: props.apiBase })");
  });
});
