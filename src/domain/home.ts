import type { CompanionPendingProposal, CompanionProfile, CompanionRecord, CompanionThread } from "./companion.ts";

/** The dashboard is a read model. An observation never triggers a job or a model request. */
export interface HomeSnapshot {
  readonly profile: CompanionProfile;
  readonly defaultRef: string | null;
  readonly hasRuntime: boolean;
  readonly quietMode: boolean;
  readonly recent: readonly CompanionThread[];
  readonly upcoming: readonly CompanionRecord[];
  readonly due: readonly CompanionRecord[];
  /** Ordinary (non-setting) proposals still awaiting an owner decision, newest first (max 10). */
  readonly pendingProposals: readonly CompanionPendingProposal[];
  readonly projects: readonly {
    readonly id: string;
    readonly key: string;
    readonly name: string;
    readonly status: "active" | "paused" | "archived";
    readonly blocked: number;
    readonly questions: number;
    readonly progress: string;
  }[];
  readonly ready: number | null;
}
