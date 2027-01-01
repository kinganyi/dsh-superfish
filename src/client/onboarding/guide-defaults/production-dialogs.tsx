/**
 * Production dialog factory for the three phase-1 onboarding tasks.
 *
 * This is the only module that binds the frozen dialog contract to the real components from
 * the parallel project / memory / corpus workstreams. Unit tests replace this module with a
 * fake factory (see tests/onboarding-guide/*); production always loads the real dialogs here.
 */
import { ProjectIntakeDialog } from "../project-intake/ProjectIntakeDialog.tsx";
import { MemoryIntakeDialog } from "../memory-intake/MemoryIntakeDialog.tsx";
import { CorpusTriageDialog } from "../corpus-triage/CorpusTriageDialog.tsx";
import type { GuideDialogs } from "./contract.ts";

export function createProductionGuideDialogs(): GuideDialogs {
  return {
    project: ProjectIntakeDialog,
    memory: MemoryIntakeDialog,
    corpus: CorpusTriageDialog,
  };
}
