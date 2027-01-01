/**
 * Barrel export for Sample 3「她与伙伴 / 职能修订」components.
 */
export { CraftArt, type CraftArtProps } from "./CraftArt.tsx";
export { CraftSeal, type CraftSealProps } from "./CraftSeal.tsx";
export {
  DraftToolsDialog,
  type DraftToolsDialogProps,
  type DraftToolsTab,
} from "./DraftToolsDialog.tsx";
export { collectFocusables, trapTabKey } from "./focusUtils.ts";
export { LeaveGuardDialog, type LeaveGuardDialogProps } from "./LeaveGuardDialog.tsx";
export {
  FunctionWorkshop,
  type FunctionWorkshopProps,
  type PublishApproval,
} from "./FunctionWorkshop.tsx";
export {
  PartnerDetail,
  type PartnerDetailProps,
} from "./PartnerDetail.tsx";
export { PartnerGallery, type PartnerGalleryProps } from "./PartnerGallery.tsx";
export { FunctionsDirectory, type FunctionsDirectoryProps } from "./FunctionsDirectory.tsx";
export { PartnerAvatar, avatarBotFor, effectiveAvatarFor, type PartnerAvatarProps } from "./PartnerAvatar.tsx";
export { PartnerAvatarEditor, type PartnerAvatarEditorProps } from "./PartnerAvatarEditor.tsx";
export {
  PartnersStudio,
  type LeaveGuardHandle,
  type PartnersStudioProps,
} from "./PartnersStudio.tsx";
export {
  LivePartnersPage,
  type LivePartnersPageProps,
} from "./LivePartnersPage.tsx";
export { PartnerEditorDialog, type PartnerEditorDialogProps } from "./PartnerEditorDialog.tsx";
export { PartnerBackdropDialog, type PartnerBackdropDialogProps } from "./PartnerBackdropDialog.tsx";
export {
  PARTNER_BACKDROP_PRESETS,
  ROLE_BACKDROP_FILE,
  FLAGSHIP_BACKDROP_FILE,
  readPartnerBackdrop,
  savePartnerBackdrop,
  usePartnerBackdrop,
  resolvePartnerBackdrop,
  defaultBackdropFileFor,
  prepareBackdropUpload,
  type PartnerBackdropChoice,
  type BackdropPreset,
} from "./partnerBackdrop.ts";
export {
  PartnersApiError,
  apiErrorCode,
  apiErrorMessage,
} from "./livePartnersApi.ts";
export {
  PREDICTION_FALLBACK,
  buildPredictionJson,
  mapBotToPartner,
  mapCasesToTests,
  mapFunctionBrief,
  mapFunctionDetail,
  mapPoliciesForBot,
  mapRevisionInfo,
  mapScorecard,
  readCriteriaSummary,
  readPredictionFields,
  readPredictionSummary,
  stepsToBackend,
  type MappedFunctionDetail,
} from "./livePartnersMapper.ts";
export type {
  AiTaskState,
  CaseInput,
  CreateFunctionInput,
  LongTermSaveInput,
  MemoryItemView,
  PartnerCreateInput,
  PartnerMemoryView,
  PartnerUpdateInput,
  PartnersNavTarget,
  PermissionRowWithMeta,
  ReceiptRow,
} from "./livePartnersTypes.ts";
export { ReceiptList, type ReceiptListProps } from "./ReceiptList.tsx";
export { SheHomeView, type SheHomeViewProps } from "./SheHomeView.tsx";
export {
  PARTNERS_STYLE_ATTR,
  PARTNERS_STYLE_SELECTOR,
  PARTNERS_STYLE_VERSION,
  PARTNERS_STYLES_CSS,
  acquirePartnersStyles,
  releasePartnersStyles,
  usePartnersStyles,
} from "./partnersStyles.ts";
export * from "./model.ts";
