import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("IN-010 host auto-brewing runner wiring", () => {
  it("src/host/index.ts instantiates runner with outbox.flush and ctx.effect start/stop lifecycle", () => {
    const hi = readFileSync(fileURLToPath(new URL("../src/host/index.ts", import.meta.url)), "utf8");
    expect(hi).toContain('import { createEngineAutoBrewingRunner } from "../app/evolution/auto-brewing.ts";');
    expect(hi).toContain("createEngineAutoBrewingRunner(engine, { flushEffects: (effects) => outbox.flush(effects) })");
    expect(hi).toContain('autoBrewingRunner.start(); return () => autoBrewingRunner.stop();');
    expect(hi).toContain('"dsh-superfish:evolution-auto-brewing"');
  });
});
