import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCliVersion } from "../../scripts/onboarding-release/verify-install.mjs";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

describe("P2-7 runCliVersion isolates and removes its --version scratch inside base", () => {
  it("keeps DSH_HOME and SUPERFISH_DATA_DIR inside base, removes even files created by --version, and leaves no scratch residue", () => {
    const base = mkdtempSync(join(tmpdir(), "sf-version-scratch-test-"));
    cleanups.push(() => rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }));
    const observedFile = join(base, "observed-env.json");
    const cliScript = join(base, "fake-dsh-cli.mjs");
    writeFileSync(cliScript, [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      `const observedFile = ${JSON.stringify(observedFile)};`,
      'const dataDir = process.env.SUPERFISH_DATA_DIR;',
      'mkdirSync(dataDir, { recursive: true });',
      'writeFileSync(join(dataDir, "created-by-version.txt"), "residue", "utf8");',
      'writeFileSync(observedFile, JSON.stringify({ dataDir, home: process.env.DSH_HOME }), "utf8");',
      'process.stdout.write("0.4.1-alpha.1\\n");',
    ].join("\n"), "utf8");

    const scratch = join(base, "version-check");
    expect(existsSync(scratch)).toBe(false);
    const result = runCliVersion(cliScript, base) as { exitCode: number | null; version: string | null; scratchWithinBase: boolean };
    const observed = JSON.parse(readFileSync(observedFile, "utf8")) as { dataDir: string; home: string };

    expect(result.exitCode).toBe(0);
    expect(result.version).toBe("0.4.1-alpha.1");
    expect(result.scratchWithinBase).toBe(true);
    expect(resolve(observed.dataDir).startsWith(`${resolve(scratch)}${sep}`)).toBe(true);
    expect(resolve(observed.home).startsWith(`${resolve(scratch)}${sep}`)).toBe(true);
    expect(existsSync(observed.dataDir)).toBe(false);
    expect(existsSync(scratch)).toBe(false);
    expect(existsSync(base)).toBe(true);
  });
});
