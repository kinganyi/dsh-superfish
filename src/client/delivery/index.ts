/**
 * 样板 1 前端交付与审片组件统一出口（供 PM 在集成窗口按需导入）。
 */
export { DeliveryReader, DELIVERY_READER_CONTENT_KIND, type DeliveryReaderProps } from "./DeliveryReader.tsx";
export { DeliveryCard, type DeliveryCardProps } from "./DeliveryCard.tsx";
export { SafeMarkdownReader, type SafeMarkdownReaderProps } from "./SafeMarkdownReader.tsx";
export { ImageAnnotator, type ImageAnnotatorProps } from "./ImageAnnotator.tsx";
export { VideoAnnotator, type VideoAnnotatorProps, seekAndPauseVideo } from "./VideoAnnotator.tsx";
export { SpreadsheetPreview, type SpreadsheetPreviewProps } from "./SpreadsheetPreview.tsx";
export { ZipPdfPreview, type ZipPdfPreviewProps } from "./ZipPdfPreview.tsx";
export { AssetDirectoryView, type AssetDirectoryViewProps } from "./AssetDirectoryView.tsx";
export { DecisionControls, DEFAULT_REJECT_CHIPS, type DecisionControlsProps } from "./DecisionControls.tsx";
export { AnnotationList, type AnnotationListProps } from "./AnnotationList.tsx";
export { createDeliveryApi, API_PREFIX, DeliveryApiError, type DeliveryApi } from "./api.ts";
export { DELIVERY_THEME_PRESETS, DELIVERY_STYLES_TEXT, presetStyle } from "./styles.ts";
export {
  DEFAULT_SAMPLE1_API_BASE,
  DEFAULT_SAMPLE1_PROJECT_KEY,
} from "./types.ts";
export type {
  ProjectOverview,
  WorkStream,
  SessionRef,
  KrCard,
  KrVersion,
  KrKind,
  KrStatus,
  Annotation,
  AnnotationKind,
  DeliveryDetail,
  CompareSummary,
  CompareItem,
  AssetDirEntry,
  DeliveryDensity,
  DeliveryThemeMode,
  VisualPresetKey,
  RegionBox,
} from "./types.ts";
