/**
 * 「现场」 public entry (`src/client/field/index.ts`) — contract 17 §五.1.
 *
 * The shell (Phase 2) imports `FieldSpacePage` + `FieldSpacePageProps` + `FieldNavTarget`
 * from here. The page renders only the in-space body (no global 56px top bar).
 */
export { FieldSpacePage } from "./FieldSpacePage.tsx";
export type { FieldNavTarget, FieldSpacePageProps } from "./types.ts";
