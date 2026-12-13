/**
 * Pluggable Multi-Host Corpus Adapters Registry & Barrel Exports
 * (`src/app/adapters/index.ts`).
 */
export * from "./types.ts";
export * from "./dsh-adapter.ts";
export * from "./workbuddy-adapter.ts";
export * from "./antigravity-adapter.ts";
export * from "./zcode-adapter.ts";
export * from "./codex-claude-adapter.ts";

import { AntigravityAdapter } from "./antigravity-adapter.ts";
import { ClaudeCodeAdapter, CodexAdapter } from "./codex-claude-adapter.ts";
import {
  DshBackfillAdapter,
  type DshBackfillAdapterOptions,
} from "./dsh-adapter.ts";
import type { CorpusAdapter } from "./types.ts";
import { WorkBuddyAdapter } from "./workbuddy-adapter.ts";
import { ZCodeAdapter } from "./zcode-adapter.ts";

export interface DefaultHostAdaptersOptions {
  readonly dsh?: DshBackfillAdapterOptions;
}

/**
 * Instantiates the complete default suite of 6 host-native adapters covering
 * all 5 active local hosts (DSH, WorkBuddy, Antigravity Desktop+CLI, ZCode, Codex, Claude Code).
 */
export function createDefaultHostAdapters(
  options: DefaultHostAdaptersOptions = {},
): readonly CorpusAdapter[] {
  return [
    new DshBackfillAdapter(options.dsh),
    new WorkBuddyAdapter(),
    new AntigravityAdapter(),
    new ZCodeAdapter(),
    new CodexAdapter(),
    new ClaudeCodeAdapter(),
  ];
}
