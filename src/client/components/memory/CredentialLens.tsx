/**
 * CredentialLens — 记忆工作区第五镜头「密码与凭证」。
 *
 * Reuses the single real global `CredentialLibrary` (no copied business logic, no fixture data);
 * it owns create/edit/plaintext reveal/archive/project references. The lens is mounted only
 * while active (`MemoryWorkspace` renders it conditionally and unmounts it on lens or shell
 * deactivation), so plaintext view state and pending reveals never survive in a KeepAlive tree.
 */
import type { ReactElement } from "react";
import { CredentialLibrary } from "../../pages/projects/ProjectLibrary.tsx";
import { StarGlyph } from "./ArtFrame.tsx";
import { CREDENTIAL_STYLES_CSS } from "./credentialStyles.ts";

export function CredentialLens(): ReactElement {
  return (
    <section className="mem-cred" data-testid="credential-lens" aria-label="密码与凭证">
      <header className="mem-cred-head">
        <div className="mem-cred-head-main">
          <span className="mem-cred-kicker">
            <StarGlyph size={14} />
            安全边界
          </span>
          <h2 className="mem-cred-title">密码与凭证</h2>
          <p className="mem-cred-desc">全局凭据库 · 明文只在授权查看时于本机解密显示</p>
        </div>
        <div className="mem-cred-notes" aria-label="凭据展示边界">
          <span className="mem-cred-note">列表仅显示元信息</span>
          <span className="mem-cred-note">明文按需解密</span>
        </div>
      </header>
      <div className="mem-cred-surface" data-testid="credential-surface">
        <style>{CREDENTIAL_STYLES_CSS}</style>
        <CredentialLibrary />
      </div>
    </section>
  );
}
