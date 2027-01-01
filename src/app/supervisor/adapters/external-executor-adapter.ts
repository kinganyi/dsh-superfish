import { ProcessAdapter, type SpawnFn } from "./headless-adapter";

/** External tools must opt into a local directory policy. The supervisor may narrow it further. */
export class ExternalExecutorAdapter extends ProcessAdapter {
  readonly kind = "external_cli" as const;

  constructor(spawnFn: SpawnFn | undefined, validateCwd: (cwd: string) => boolean, now?: () => number) {
    if (typeof validateCwd !== "function") throw new Error("CWD_POLICY_REQUIRED");
    super(spawnFn, now, validateCwd);
  }
}
