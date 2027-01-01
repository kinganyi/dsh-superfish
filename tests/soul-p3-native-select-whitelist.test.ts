/**
 * Phase 3 (contract 05 §4 + owner IN-2026-12-31-002): native <select> whitelist gate.
 * Runs the real script as a child process against the repository (green baseline) and against
 * isolated temp sandboxes with bad inputs (loud red: unregistered select, bad reason, stale entry,
 * malformed JSON), then verifies --prune restores a deterministic sorted whitelist.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(process.cwd(), "scripts/check-native-select-whitelist.mjs");
const tempDirs: string[] = [];

function makeSandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-native-select-wl-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src", "client"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  return dir;
}

function run(root: string, extra: string[] = []): { code: number; out: string } {
  try {
    const out = execFileSync(process.execPath, [SCRIPT, "--root", root, ...extra], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, out };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { code: typeof e.status === "number" ? e.status : 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

function writeWhitelist(root: string, entries: unknown): void {
  writeFileSync(join(root, "scripts", "native-select-whitelist.json"), JSON.stringify({ version: 1, entries }, null, 2), "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
  }
});

describe("Phase 3 · native <select> whitelist gate", () => {
  it("repository baseline passes check mode (exit 0, zero unregistered)", () => {
    const result = run(resolve(process.cwd()));
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain("PASS");
    expect(result.out).toContain("0 unregistered");
    // Real repo whitelist entries are all under src/client with real reasons.
    const json = JSON.parse(readFileSync(resolve(process.cwd(), "scripts/native-select-whitelist.json"), "utf8"));
    expect(json.version).toBe(1);
    expect(json.entries.length).toBeGreaterThan(0);
    for (const entry of json.entries) {
      expect(entry.file.startsWith("src/client/")).toBe(true);
      expect(entry.reason.trim().length).toBeGreaterThanOrEqual(8);
    }
    // Every whitelist file is sorted for deterministic merges.
    const files = json.entries.map((e: { file: string }) => e.file);
    expect(files).toEqual([...files].sort());
  });

  it("unregistered <select> fails loudly; registering it turns green; comments/strings do not false-positive", () => {
    const dir = makeSandbox();
    writeFileSync(join(dir, "src", "client", "Bad.tsx"), "export function Bad(){ return <div><select aria-label=\"a\"><option>1</option></select></div>; }\n", "utf8");
    writeFileSync(join(dir, "src", "client", "Commented.tsx"), "// <select> in a line comment\nexport const x = '<select>';\n/* <select> */\n", "utf8");
    writeWhitelist(dir, []);
    const bad = run(dir);
    expect(bad.code).not.toBe(0);
    expect(bad.out).toContain("src/client/Bad.tsx");
    expect(bad.out).not.toContain("src/client/Commented.tsx");

    writeWhitelist(dir, [{ file: "src/client/Bad.tsx", reason: "隔离沙箱测试假组件，登记原生 select 以便验证白名单校验。" }]);
    const good = run(dir);
    expect(good.code, good.out).toBe(0);
    // Commented.tsx has no real <select>, so it needs no entry.
    expect(good.out).toContain("1 whitelisted file");
  });

  it("bad reasons (too short / file outside src/client) and malformed JSON fail", () => {
    const dir = makeSandbox();
    writeFileSync(join(dir, "src", "client", "Bad.tsx"), "export const Bad = () => <select />;\n", "utf8");
    writeWhitelist(dir, [{ file: "src/client/Bad.tsx", reason: "短" }]);
    expect(run(dir).code).not.toBe(0);

    writeWhitelist(dir, [{ file: "src/host/Bad.tsx", reason: "合法长度理由但路径不在 src/client 下" }]);
    expect(run(dir).code).not.toBe(0);

    writeFileSync(join(dir, "scripts", "native-select-whitelist.json"), "{ not json", "utf8");
    expect(run(dir).code).not.toBe(0);
  });

  it("stale whitelist entry fails check; --prune removes it, sorts entries and keeps check green", () => {
    const dir = makeSandbox();
    writeFileSync(join(dir, "src", "client", "Zed.tsx"), "export const Zed = () => <select />;\n", "utf8");
    writeFileSync(join(dir, "src", "client", "Alpha.tsx"), "export const Alpha = () => <select />;\n", "utf8");
    writeFileSync(join(dir, "src", "client", "NoSelect.tsx"), "export const NoSelect = () => <div />;\n", "utf8");
    writeWhitelist(dir, [
      { file: "src/client/Zed.tsx", reason: "沙箱测试组件 Z，登记原生 select 保留键盘交互。" },
      { file: "src/client/Alpha.tsx", reason: "沙箱测试组件 A，登记原生 select 保留键盘交互。" },
      { file: "src/client/NoSelect.tsx", reason: "已无原生 select 的陈旧白名单条目，应由 --prune 移除。" },
      { file: "src/client/Missing.tsx", reason: "文件已不存在的陈旧白名单条目，应由 --prune 移除。" },
    ]);
    const stale = run(dir);
    expect(stale.code).not.toBe(0);
    expect(stale.out).toContain("NoSelect.tsx");
    expect(stale.out).toContain("Missing.tsx");

    const pruned = run(dir, ["--prune"]);
    expect(pruned.code, pruned.out).toBe(0);
    expect(pruned.out).toContain("pruned 2 stale entries");
    const saved = JSON.parse(readFileSync(join(dir, "scripts", "native-select-whitelist.json"), "utf8"));
    expect(saved.entries.map((e: { file: string }) => e.file)).toEqual(["src/client/Alpha.tsx", "src/client/Zed.tsx"]);
    const retry = run(dir);
    expect(retry.code, retry.out).toBe(0);

    // After the no-select component actually loses its <select> (or file disappears), check fails until pruned.
    writeFileSync(join(dir, "src", "client", "Alpha.tsx"), "export const Alpha = () => <div />;\n", "utf8");
    expect(run(dir).code).not.toBe(0);
    expect(run(dir, ["--prune"]).code).toBe(0);
    const after = JSON.parse(readFileSync(join(dir, "scripts", "native-select-whitelist.json"), "utf8"));
    expect(after.entries.map((e: { file: string }) => e.file)).toEqual(["src/client/Zed.tsx"]);
  });

  it("adversarial quote/regex/nested-template samples (A/B/D) never hide a real <select>; normal strings/templates stay clean", () => {
    const samples: Array<{ file: string; source: string; selectTags: number }> = [
      {
        file: "src/client/A.tsx",
        source: `export const A = () => (<div>don't stop<select aria-label="x"><option>1</option></select></div>);\n`,
        selectTags: 1,
      },
      {
        file: "src/client/B.tsx",
        source: `const re = /['"]/g; export const B = () => <select aria-label="y"><option>2</option></select>;\n`,
        selectTags: 1,
      },
      {
        file: "src/client/D.tsx",
        source:
          "export const D = ({ flag }: { flag: boolean }) => (\n" +
          "  <div>{`outer ${flag ? `inner ${flag}` : \"plain\"} ${flag ? <select aria-label=\"z\"><option>3</option></select> : null}`}</div>\n" +
          ");\n",
        selectTags: 1,
      },
      {
        file: "src/client/Normal.tsx",
        source: [
          "// <select> comment",
          "const s = '<select>';",
          'const s2 = "<select>";',
          "const tpl = `<select>`;",
          'export const Normal = () => <div>{s}{s2}{tpl}don\'t</div>;',
          "",
        ].join("\n"),
        selectTags: 0,
      },
    ];
    for (const sample of samples) {
      const dir = makeSandbox();
      writeFileSync(join(dir, sample.file), sample.source, "utf8");
      writeWhitelist(dir, []);
      const result = run(dir);
      if (sample.selectTags > 0) {
        expect(result.code, `${sample.file} must be detected, got ${result.out}`).not.toBe(0);
        expect(result.out).toContain(sample.file);
        expect(result.out).toContain(`(${sample.selectTags} tag${sample.selectTags === 1 ? "" : "s"})`);
        // Once registered it must turn green.
        writeWhitelist(dir, [{ file: sample.file, reason: "对抗样例验证通过后的白名单登记条目理由（测试用）" }]);
        expect(run(dir).code).toBe(0);
      } else {
        expect(result.code, `${sample.file} must not false-positive: ${result.out}`).toBe(0);
        expect(result.out).toContain("0 native <select> tags");
      }
    }
  });
});
