/**
 * Sample 3 runtime bundle: One Self home + cold-start A scan/drafts + cold-start B ingest.
 */
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { OneSelfService } from "./service.ts";
import { OnboardingScanService } from "../onboarding/scan-service.ts";
import { OnboardingDraftService } from "../onboarding/drafts-service.ts";
import type { OnboardingProjectPort } from "../onboarding/project-port.ts";
import { IngestService } from "../onboarding/ingest-runner.ts";

export interface Sample3RuntimeOptions {
  readonly db: SqlDatabase;
  readonly dataDir: string;
  readonly now?: () => string;
  readonly autoStart?: boolean;
  readonly realSessionsRoot?: string;
  readonly projectPort?: OnboardingProjectPort;
}

export interface Sample3Runtime {
  readonly db: SqlDatabase;
  readonly dataDir: string;
  readonly oneSelf: OneSelfService;
  readonly scans: OnboardingScanService;
  readonly drafts: OnboardingDraftService;
  readonly ingest: IngestService;
  dispose(): void;
}

export function createSample3Runtime(options: Sample3RuntimeOptions): Sample3Runtime {
  const oneSelf = new OneSelfService({ db: options.db, now: options.now });
  const scans = new OnboardingScanService({
    db: options.db, dataDir: options.dataDir, now: options.now, realSessionsRoot: options.realSessionsRoot,
  });
  const drafts = new OnboardingDraftService({ db: options.db, now: options.now, projectPort: options.projectPort });
  const ingest = new IngestService({ db: options.db, dataDir: options.dataDir, now: options.now, autoStart: options.autoStart === true });
  return {
    db: options.db,
    dataDir: options.dataDir,
    oneSelf,
    scans,
    drafts,
    ingest,
    dispose() { scans.dispose(); ingest.dispose(); },
  };
}
