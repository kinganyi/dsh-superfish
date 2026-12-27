/**
 * Phase 0 frozen modal size constants for SuperFish 3.0 W2~W4 campaign (M1).
 * Parallel writers MUST pass numeric widths or strings to SfDialog's existing `width` prop
 * so branches compile independently before integration. Do not depend on new props.
 */
export const MODAL_SIZE_WIDTHS = {
  sm: 420,
  md: 640,
  lg: 860,
  xl: 1180,
} as const;

export type ModalSizeKey = keyof typeof MODAL_SIZE_WIDTHS;

export const MODAL_PANEL_MAX_HEIGHT = "min(860px, 88vh)";

export const MODAL_MIN_READING_FONT_PX = 15;
