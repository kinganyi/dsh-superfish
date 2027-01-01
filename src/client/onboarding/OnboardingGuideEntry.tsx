/**
 * `<OnboardingGuideEntry>` — R-53 main-shell header "新手指引" entry (left of Star).
 *
 * Visual / content contract (m6 guide overhaul):
 * - One welcome hero (one value sentence + one truthful boundary line + the finalized
 *   `m4-onboarding.webp` illustration) replaces the duplicated top intro paragraphs and the old
 *   footer disclaimer. The footer holds real actions only.
 * - Three core cards (创建项目 / 录入记忆 / 录入语料) each carry a finalized watercolor asset from
 *   the static `/superfish/api/v3/final-assets/` route and open the real intake dialogs injected
 *   through `guide-defaults/production-dialogs.tsx`. No base64, no synthetic pictures.
 * - Legacy data-prep tasks live in the collapsed "更多数据准备（可选）" area. Its inner duplicate
 *   title is gone; every action is an `SfButton` (single button system, all text >= 15px).
 * - `layoutKind="editor"` keeps natural height: three cards in one row at 1500x900, the dialog
 *   body is the only scroll container and the footer stays fixed. Narrow viewports collapse to
 *   one column without clipping content.
 * - Opening a task always closes the guide first (single dialog invariant). Opening the guide
 *   broadcasts the guide-open event so the first-run float steps aside; "重看首次提示" closes the
 *   guide first and then asks the float to open again (the two surfaces never stack).
 * - The original props / exports / testids stay compatible; nothing runs before a click.
 */
import { useEffect, useMemo, useState, type ComponentType, type ReactElement } from "react";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { SfButton } from "../components/ui/SfButton.tsx";
import { OnboardingWizard } from "./OnboardingWizard.tsx";
import { DirectoryIngestModal } from "./IngestProgressCard.tsx";
import {
  FINAL_ONBOARDING_ILLUSTRATION_URL,
  UI_RESHAPE_ART_URLS,
} from "../agent/home/portrait/assets/manifest.ts";
import { assetUrl } from "../components/partners/model.ts";
import { Stamp } from "../atelier/Print.tsx";
import {
  GUIDE_CORE_CARDS,
  GUIDE_CORE_GROUP_TITLE,
  GUIDE_MORE_SUMMARY,
  GUIDE_TASK_GROUPS,
  type GuideCoreTaskAction,
  type GuideDialogComponentProps,
  type GuideTaskAction,
} from "./guide-defaults/contract.ts";
import { createProductionGuideDialogs } from "./guide-defaults/production-dialogs.tsx";
import {
  dispatchGuideIntroOpenEvent,
  dispatchGuideOpenEvent,
  subscribeGuideOpenEvent,
} from "./guide-defaults/preferences.ts";
import { ONBOARDING_GUIDE_CSS } from "./guide-defaults/styles.ts";
import { useSuperfishNavigator } from "../platform/navigator.ts";

export type { GuideTaskCardItem, GuideTaskGroupItem } from "./guide-defaults/contract.ts";
export { GUIDE_TASK_GROUPS };

const DEFAULT_GUIDE_API_BASE = "/superfish/api/v3";

/** Finalized, whitelisted watercolor assets (single source: static HTTP asset route). */
const GUIDE_CORE_CARD_ART: Readonly<Record<GuideCoreTaskAction, string>> = {
  project: assetUrl("c4-watercolor-workshop.webp"),
  memory: assetUrl("c4-watercolor-field-notes.webp"),
  corpus: UI_RESHAPE_ART_URLS.stillLife,
};

export interface OnboardingGuideEntryProps {
  readonly apiBase?: string;
  readonly onOpenProject?: (projectKey: string) => void;
  readonly onOpenSession?: (sessionId: string) => void;
}

export { ONBOARDING_GUIDE_CSS } from "./guide-defaults/styles.ts";

export function OnboardingGuideEntry(props: OnboardingGuideEntryProps): ReactElement {
  const apiBase = props.apiBase ?? DEFAULT_GUIDE_API_BASE;
  const [guideOpen, setGuideOpen] = useState(false);
  const [activeTask, setActiveTask] = useState<GuideTaskAction | null>(null);
  const dialogs = useMemo(() => createProductionGuideDialogs(), []);
  const navigator = useSuperfishNavigator();

  // Private guide-open event (help entry / first-run card): close any task first, then show the
  // guide. The first-run float listens to the same event and hides itself, so they never stack.
  useEffect(
    () =>
      subscribeGuideOpenEvent(() => {
        setActiveTask(null);
        setGuideOpen(true);
      }),
    [],
  );

  const openGuide = (): void => {
    setActiveTask(null);
    setGuideOpen(true);
    dispatchGuideOpenEvent();
  };

  const openTask = (action: GuideTaskAction): void => {
    setGuideOpen(false);
    setActiveTask(action);
  };
  const closeTask = (): void => setActiveTask(null);

  // Manual "重看首次提示": close the guide FIRST, then reopen the float in this mount only.
  const reopenFirstRun = (): void => {
    setActiveTask(null);
    setGuideOpen(false);
    dispatchGuideIntroOpenEvent();
  };

  // Never drop a navigation: without a shell callback, fall back to the shared `sf:navigate`
  // navigator (the dialog's own fallback stays for direct mounts). Callback OR navigator, never both.
  const handleOpenProject = (projectKey: string): void => {
    setActiveTask(null);
    if (props.onOpenProject) props.onOpenProject(projectKey);
    else navigator.navigate({ type: "project", key: projectKey, view: "goal" });
  };
  const handleOpenSession = (hostSessionId: string): void => {
    setActiveTask(null);
    if (props.onOpenSession) props.onOpenSession(hostSessionId);
    else navigator.navigate({ type: "session", sessionId: hostSessionId });
  };

  const coreDialogs: Readonly<Record<"project" | "memory" | "corpus", ComponentType<GuideDialogComponentProps>>> = {
    project: dialogs.project,
    memory: dialogs.memory,
    corpus: dialogs.corpus,
  };
  const ActiveCoreDialog = activeTask === "project" || activeTask === "memory" || activeTask === "corpus"
    ? coreDialogs[activeTask]
    : null;

  return (
    <div className="sfg-guide-entry">
      <style>{ONBOARDING_GUIDE_CSS}</style>
      <button
        type="button"
        className="sfg-guide-trigger"
        data-testid="onboarding-guide-trigger"
        aria-haspopup="dialog"
        aria-expanded={guideOpen}
        onClick={openGuide}
      >
        <Stamp name="compass" size={16} />
        <span>新手指引</span>
      </button>
      {guideOpen ? (
        <SfDialog
          layoutKind="editor"
          open
          title="新手指引"
          width={960}
          panelClassName="sfg-guide-dialog"
          data-testid="onboarding-guide-dialog"
          onClose={() => setGuideOpen(false)}
          footer={
            <div className="sfg-guide-foot">
              <SfButton variant="ghost" onClick={reopenFirstRun}>
                重看首次提示
              </SfButton>
              <SfButton variant="secondary" onClick={() => setGuideOpen(false)}>
                关闭
              </SfButton>
            </div>
          }
        >
          <div className="sfg-guide-root">
            <header className="sfg-guide-hero" data-guide-hero>
              <div className="sfg-guide-hero-copy">
                <h3 className="sfg-guide-hero-title">把项目、记忆和语料交给超级肥鱼</h3>
                <p className="sfg-guide-hero-sub">按需开始；未确认前不会扫描目录或调用模型。</p>
              </div>
              <img
                className="sfg-guide-hero-art"
                src={FINAL_ONBOARDING_ILLUSTRATION_URL}
                alt=""
                width={150}
                height={112}
                decoding="async"
              />
            </header>
            <section className="sfg-guide-group" data-guide-group="core">
              <h3 className="sfg-guide-section-title">{GUIDE_CORE_GROUP_TITLE}</h3>
              <div className="sfg-guide-grid" data-guide-core-grid>
                {GUIDE_CORE_CARDS.map((card, index) => (
                  <article
                    key={card.id}
                    className="sfg-guide-card"
                    data-guide-card={card.id}
                    data-guide-core-card={card.action}
                  >
                    <div className="sfg-guide-card-art">
                      <img
                        src={GUIDE_CORE_CARD_ART[card.action]}
                        alt=""
                        width={320}
                        height={180}
                        decoding="async"
                      />
                      <span className="sfg-guide-step" aria-hidden="true">{index + 1}</span>
                    </div>
                    <div className="sfg-guide-card-body">
                      <h4>{card.title}</h4>
                      <p>{card.description}</p>
                    </div>
                    <SfButton
                      variant={card.primary ? "primary" : "secondary"}
                      className="sfg-guide-card-btn"
                      data-guide-core-task={card.action}
                      onClick={() => openTask(card.action)}
                    >
                      {card.buttonLabel}
                    </SfButton>
                  </article>
                ))}
              </div>
            </section>
            <details className="sfg-guide-more" data-guide-more>
              <summary className="sfg-guide-more-summary">{GUIDE_MORE_SUMMARY}</summary>
              <div className="sfg-guide-more-body">
                {GUIDE_TASK_GROUPS.map((group) => (
                  <div key={group.key} className="sfg-guide-more-grid" data-guide-group={group.key}>
                    {group.cards.map((card) => (
                      <div key={card.id} className="sfg-guide-card sfg-guide-card-compact" data-guide-card={card.id}>
                        <div className="sfg-guide-card-body">
                          <h4>{card.title}</h4>
                          <p>{card.description}</p>
                        </div>
                        <SfButton
                          variant="secondary"
                          className="sfg-guide-card-btn"
                          data-guide-task={card.action}
                          data-testid={card.action === "wizard" ? "onboarding-production-open" : "onboarding-production-ingest-open"}
                          onClick={() => openTask(card.action)}
                        >
                          {card.buttonLabel}
                        </SfButton>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </details>
          </div>
        </SfDialog>
      ) : null}
      {ActiveCoreDialog ? (
        <ActiveCoreDialog
          open
          apiBase={apiBase}
          onClose={closeTask}
          onOpenProject={handleOpenProject}
          onOpenSession={handleOpenSession}
        />
      ) : null}
      {activeTask === "wizard" ? (
        <SfDialog
          layoutKind="editor"
          open
          title="新用户初始化向导"
          width={980}
          onClose={() => setActiveTask(null)}
        >
          <OnboardingWizard
            apiBase={apiBase}
            onOpenProject={props.onOpenProject}
            onOpenSession={props.onOpenSession}
            illustrationUrl={FINAL_ONBOARDING_ILLUSTRATION_URL}
          />
        </SfDialog>
      ) : null}
      {activeTask === "ingest" ? (
        <DirectoryIngestModal
          open
          apiBase={apiBase}
          onClose={() => setActiveTask(null)}
        />
      ) : null}
    </div>
  );
}
