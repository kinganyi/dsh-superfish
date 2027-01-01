/**
 * Settings credential-library wrapper (`CredentialSettingsPanel`).
 *
 * Wraps the repository's single `CredentialLibrary` implementation
 * (`pages/projects/ProjectLibrary.tsx`) inside the `#credential-library` anchor used by
 * the settings deep link. The library only shows names and metadata; plaintext secrets
 * never enter the list payload.
 */
import { useContext, type ReactNode } from "react";
import { StudioContext } from "../../atelier/studioContext.ts";
import { CredentialLibrary } from "../../pages/projects/ProjectLibrary.tsx";
import { GOVERNANCE_STYLES } from "./styles.ts";

export interface CredentialSettingsPanelProps {
  readonly className?: string;
}

export function CredentialSettingsPanel(props: CredentialSettingsPanelProps): ReactNode {
  const rootClass = ["sf-gov-credential", props.className ?? ""].filter(Boolean).join(" ");
  const inheritedStudio = useContext(StudioContext);
  // Only LibraryDetails reads StudioContext.tab (`active: !studio || studio.tab === "knowledge"`).
  // Override it locally so the credential reveal path works under any host tab, preserving the rest.
  const scopedStudio = inheritedStudio
    ? { ...inheritedStudio, tab: "knowledge" }
    : { tab: "knowledge", meet: () => {} };
  return (
    <div
      id="credential-library"
      data-setting-anchor="credential-library"
      className={rootClass}
      data-sf-governance="credential"
    >
      <style>{GOVERNANCE_STYLES}</style>
      <StudioContext.Provider value={scopedStudio}>
        <CredentialLibrary />
      </StudioContext.Provider>
    </div>
  );
}
