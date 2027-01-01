/**
 * Soul scene containers barrel (`src/client/components/scenes/index.ts`).
 *
 * A2 `CommissionSheet` · A3 `InspectionPanel` · A6 `StageLens` · `FocusCorners`
 * plus unified ref-counted scene stylesheet injection.
 */
export { FocusCorners, type FocusCornersProps } from "./FocusCorners.tsx";
export {
  CommissionSheet,
  type CommissionSheetProps,
  type CommissionTarget,
  type CommissionSubmitInput,
  type CommissionDraftSnapshot,
} from "./CommissionSheet.tsx";
export {
  InspectionPanel,
  type InspectionPanelProps,
  type InspectionTab,
} from "./InspectionPanel.tsx";
export { StageLens, type StageLensProps, type StageVersion } from "./StageLens.tsx";
export {
  SCENE_STYLE_ATTR,
  SCENE_STYLE_VERSION,
  SCENE_STYLE_SELECTOR,
  SCENE_STYLES_CSS,
  acquireSceneStyles,
  releaseSceneStyles,
  useSceneStyles,
} from "./sceneStyles.ts";
