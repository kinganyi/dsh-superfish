/**
 * CredentialLens — 记忆工作区「密码与凭证」页签。
 *
 * Reuses the single real global `CredentialLibrary` (no copied business logic, no fixture data).
 * Mounted only while active (`MemoryWorkspace` renders it conditionally and unmounts it on lens
 * switch or shell deactivation), so plaintext view state never survives in a KeepAlive tree.
 */
import type { ReactElement } from "react";
import { CredentialLibrary } from "../../pages/projects/ProjectLibrary.tsx";
import { CREDENTIAL_STYLES_CSS } from "./credentialStyles.ts";

export function CredentialLens(): ReactElement {
  return (
    <section className="mem-cred" data-testid="credential-lens" aria-label="密码与凭证">
      <div className="mem-cred-surface" data-testid="credential-surface">
        <style>{CREDENTIAL_STYLES_CSS}</style>
        <CredentialLibrary />
      </div>
    </section>
  );
}
