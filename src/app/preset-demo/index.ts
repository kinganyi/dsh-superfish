/** Public entry for first-run preset demo (content, media builders, idempotent seeder). */

export {
  PRESET_DEMO_SETTING_KEY,
  PRESET_DEMO_MARKER_VERSION,
  shouldSeedPresetDemo,
  seedPresetDemoOnFirstRun,
  readPresetArtAssetBytes,
  type PresetDemoStorage,
  type PresetDemoEngine,
  type PresetProvisionResult,
  type PresetSessionProvisioner,
  type PresetDemoLogger,
  type PresetDemoPorts,
  type PresetDemoCounts,
  type PresetSeedStatus,
  type PresetSeedReceipt,
} from "./seeder.ts";

export {
  PRESET_BLANK_PROJECT_KEY,
  PRESET_BLANK_PROJECT_NAME,
  PRESET_DEMO_PROJECT_KEY,
  PRESET_DEMO_PROJECT_NAME,
  PRESET_GOAL_TITLE,
  PRESET_GOAL_V1,
  PRESET_GOAL_V2,
  PRESET_STREAMS,
  PRESET_ART_ASSETS,
  PRESET_ROLE_SESSIONS,
  PRESET_LIBRARY_ITEMS,
  PRESET_KR_PROPOSALS,
  PRESET_OUTCOME_PLAN,
  PRESET_SCHEDULE_HEADERS,
  PRESET_SCHEDULE_ROWS,
  PRESET_MILESTONE_HEADERS,
  PRESET_MILESTONE_ROWS,
  getPresetDemoSeedPlanSummary,
  type PresetArtAsset,
  type PresetStreamSpec,
  type PresetLibraryTemplate,
  type PresetKrProposalSpec,
  type PresetDeliveryFormat,
  type PresetDeliverySpec,
  type PresetOutcomeSpec,
} from "./content.ts";

export {
  PRESET_PROMPT_NOTES,
  PROMPT_NOTES,
  PRESET_PROMPT_NOTE_TAGS,
  type PresetPromptNote,
  type PresetPromptNoteColor,
} from "./prompt-notes.ts";

export {
  crc32,
  makePng,
  makeTrendChartPng,
  makePdf,
  makeWav,
  makeZip,
  makeXlsx,
  type PdfSwatch,
  type PdfPageSpec,
  type ZipEntryInput,
  type XlsxSheetInput,
} from "./media.ts";
