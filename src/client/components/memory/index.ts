/**
 * Barrel export for the reusable「记忆与原话」scene components.
 */
export { MemoryWorkspace, type MemoryWorkspaceProps, type MemoryNavTarget } from "./MemoryWorkspace.tsx";
export { MemoryLens, type MemoryLensProps } from "./MemoryLens.tsx";
export { KnowledgeLens, type KnowledgeLensProps } from "./KnowledgeLens.tsx";
export { KnowledgeGuardDialog, type KnowledgeGuardDialogProps } from "./KnowledgeGuardDialog.tsx";
export { KnowledgeToolsDialog, type KnowledgeToolsDialogProps, type ToolsImportKind } from "./KnowledgeToolsDialog.tsx";
export {
  useKnowledgeVault,
  type KnowledgeVault,
  type PendingKnowledgeAction,
  type GuardChoice,
} from "./useKnowledgeVault.ts";
export { CorpusLens, type CorpusLensProps, type CorpusJumpTarget } from "./CorpusLens.tsx";
export { RelationGraphLens, type RelationGraphLensProps } from "./RelationGraphLens.tsx";
export { ArtFrame, StarGlyph, PaperGrain, type ArtFrameProps } from "./ArtFrame.tsx";
export { useMemoryCollection, type MemoryCollection, type MemoryCategoryFilter } from "./useMemoryCollection.ts";
export { VaultMaintenancePanel, TrashSection, BrokenLinksSection } from "./VaultMaintenancePanel.tsx";
export { memoryThemeVars, MEMORY_PALETTE_PREF } from "./palette.ts";
export {
  MEMORY_STYLES_CSS,
  acquireMemoryStyles,
  releaseMemoryStyles,
  useMemoryStyles,
} from "./styles.ts";
export {
  MEMORY_LENS_TABS,
  MEMORY_CATEGORY_FILTERS,
  CORPUS_SOURCE_FILTERS,
} from "./types.ts";
export type {
  MemoryLensId,
  MemoryCategory,
  MemoryItem,
  MemoryProposal,
  KnowledgeDoc,
  CorpusSegment,
  GraphRelationFilter,
} from "./types.ts";
export * from "./liveMemoryApi.ts";
export * from "./memoryLiveMappers.ts";
