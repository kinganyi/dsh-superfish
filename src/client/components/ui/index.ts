/**
 * Barrel export for shared shell UI primitives (`src/client/components/ui/`).
 */
export {
  SfDialog,
  type SfDialogProps,
  type SfDialogArchetype,
  type SfDialogFormDensity,
  type DialogLayoutKind,
} from "./SfDialog.tsx";
export { SfSelect, SfListbox, type SfSelectProps, type SfSelectOption } from "./SfSelect.tsx";
export {
  NarrowStack,
  NarrowStackList,
  NarrowStackContext,
  useNarrowStack,
  type NarrowStackProps,
  type NarrowStackItem,
  type NarrowStackHandle,
  type NarrowStackContextValue,
  type NarrowStackRenderContext,
} from "./NarrowStack.tsx";
export {
  SfField,
  SfFieldContext,
  useSfField,
  type SfFieldProps,
  type SfFieldContextValue,
} from "./SfField.tsx";
export { SfInput, type SfInputProps } from "./SfInput.tsx";
export { SfTextarea, type SfTextareaProps } from "./SfTextarea.tsx";
export {
  SfButton,
  type SfButtonProps,
  type SfButtonVariant,
  type SfButtonSize,
} from "./SfButton.tsx";
export { SfSwitch, type SfSwitchProps } from "./SfSwitch.tsx";
export { SfTabs, type SfTabsProps, type SfTabItem } from "./SfTabs.tsx";
export { HelpTip, type HelpTipProps } from "./HelpTip.tsx";
export {
  SfPresence,
  SfFocusCorners,
  usePrefersReducedMotion,
  useFirstEnter,
  type SfPresenceProps,
  type SfFocusCornersProps,
} from "./motion.tsx";
export * from "./icons.ts";
