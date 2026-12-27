/**
 * 一键冷启动 A/B 的主壳内可见入口（不依赖斜杠命令）。
 *
 * `<OnboardingProductionEntry>` = 两个按钮：
 *  - 「一键初始化」→ 打开 `<OnboardingWizard>`（冷启动 A：历史会话扫描 → 草案确认/撤销）
 *  - 「目录初建」→ 打开 `<DirectoryIngestModal>`（冷启动 B：指定目录知识记忆初建）
 *
 * 所有请求走生产 `/superfish/api/v3/onboarding/*` 与 `/superfish/api/v3/ingest/*` 路由；
 * 无任何本地演示兜底（空目录 0 草案，不补模板）。
 */
import { useState, type ReactElement } from "react";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { OnboardingWizard } from "./OnboardingWizard.tsx";
import { DirectoryIngestModal } from "./IngestProgressCard.tsx";
import { FINAL_ONBOARDING_ILLUSTRATION_URL } from "../agent/home/portrait/assets/manifest.ts";

export interface OnboardingProductionEntryProps {
  readonly apiBase?: string;
  readonly onOpenProject?: (projectKey: string) => void;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly onOpenLibrary?: (url?: string) => void;
}

export function OnboardingProductionEntry(props: OnboardingProductionEntryProps): ReactElement {
  const [wizardOpen, setWizardOpen] = useState(false);
  const [ingestOpen, setIngestOpen] = useState(false);
  return (
    <div
      data-testid="onboarding-production-entry"
      role="group"
      aria-label="一键初始化入口"
      style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 15 }}
    >
      <button
        type="button"
        className="sf-btn sf-btn-primary sf-btn-sm"
        data-testid="onboarding-production-open"
        style={{ fontSize: 15 }}
        onClick={() => setWizardOpen(true)}
      >
        一键初始化
      </button>
      <button
        type="button"
        className="sf-btn sf-btn-ghost sf-btn-sm"
        data-testid="onboarding-production-ingest-open"
        style={{ fontSize: 15 }}
        onClick={() => setIngestOpen(true)}
      >
        目录初建
      </button>
      {wizardOpen ? (
        <SfDialog
          open
          title="新用户初始化向导"
          width={980}
          onClose={() => setWizardOpen(false)}
        >
          <OnboardingWizard
            apiBase={props.apiBase}
            onOpenProject={props.onOpenProject}
            onOpenSession={props.onOpenSession}
            illustrationUrl={FINAL_ONBOARDING_ILLUSTRATION_URL}
          />
        </SfDialog>
      ) : null}
      {ingestOpen ? (
        <DirectoryIngestModal
          open
          apiBase={props.apiBase}
          onClose={() => setIngestOpen(false)}
          onOpenLibrary={props.onOpenLibrary}
        />
      ) : null}
    </div>
  );
}
