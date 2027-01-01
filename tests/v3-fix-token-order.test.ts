import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Detect outer var(--dsw-alias-label-*) wrapping inner var(--sf-ink*) (inverted priority)
export function findHostLabelFirstInversions(src: string): string[] {
  const hits: string[] = [];
  const re = /var\(\s*--dsw-alias-label-(?:secondary|primary)\s*,\s*var\(\s*--sf-ink/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) hits.push(m[0]);
  return hits;
}

const FILES = [
  "src/client/agent/home/roomStyle.ts",
  "src/client/components/managed-storage/CorpusBackfillBanner.tsx",
  "src/client/components/managed-storage/MissingVaultDocsPanel.tsx",
  "src/client/components/ModelPicker.tsx",
  "src/client/delivery/styles.ts",
  "src/client/onboarding/styles.ts",
  "src/client/runtime-picker/RuntimePicker.tsx",
  "src/client/pages/projects/libraryStyles.ts"
];

describe("SF surface token order (cross-theme contrast guard)", () => {
  it("mutation self-check: detector flags host-first pattern and passes SF-first pattern", () => {
    expect(findHostLabelFirstInversions("color: var(--dsw-alias-label-secondary, var(--sf-ink-2))")).toHaveLength(1);
    expect(findHostLabelFirstInversions("color: var(--sf-ink-2, var(--dsw-alias-label-secondary, #40515d))")).toHaveLength(0);
  });

  it("SF surface files never put host label tokens ahead of --sf-ink tokens", () => {
    const offenders: string[] = [];
    for (const rel of FILES) {
      const abs = fileURLToPath(new URL("../" + rel, import.meta.url));
      const src = readFileSync(abs, "utf8");
      if (findHostLabelFirstInversions(src).length > 0) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});
