/**
 * Compatibility shell for the legacy `SfSelect` import path (`src/client/components/SfSelect.tsx`).
 *
 * The single implementation now lives in `./ui/SfSelect.tsx` (portal + OverlayManager popup +
 * shared floating geometry). Existing callers keep importing this path unchanged; new code
 * should import from `./ui/SfSelect.tsx` directly.
 */
export { SfSelect, SfListbox } from "./ui/SfSelect.tsx";
export type { SfSelectOption, SfSelectProps } from "./ui/SfSelect.tsx";
