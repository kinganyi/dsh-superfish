/**
 * 「超级肥鱼 · 她的成长」受控子视图包装（`src/client/pages/evolution/liveSubViews.tsx`）。
 *
 * 把原 `EvolutionPage` 的三块真实能力（经验分诊 / 后台批次(AnalysisLab) / 成长记录）以
 * **无自身页签条** 的形态暴露给 `src/client/home/growth/`，避免出现「成长舞台/经验分诊/
 * 后台批次/成长记录」下面又叠一层「待拍板/分析引擎」的双层页签。
 *
 * 数据、人门与接口零删减：内部仍是同一份 `EvolutionPage`（SWR 共享缓存、真实
 * `/evolution/inbox`、`/analysis/*`、`/evolution/tasks*` 与 `/evolution/proposals/:id/*`）。
 * 原 `EvolutionPage` 默认导出与默认行为保持不变。
 */
import type { ReactNode } from "react";
import { EvolutionPage } from "../EvolutionPage.tsx";

export type EvolutionLiveSection = "triage" | "engine" | "records";

export interface EvolutionLiveSubviewProps {
  readonly section: EvolutionLiveSection;
  readonly isActive?: boolean;
  readonly hasOpenOverlay?: boolean;
  readonly onInspectProvenance: (kind: string, id: string) => void;
  readonly onOverviewChanged?: () => void;
  readonly requestedProposalId?: string | null;
  readonly proposalNavSeq?: number;
  readonly onProposalNavResult?: (seq: number, found: boolean) => void;
  /** Optional bookmark so 「成长记录」 opens with the chosen feedback signal expanded. */
  readonly recordSignalId?: string | null;
  /** Analysis deep link: source group (e.g. `corpus_triage`) + monotonic seq. */
  readonly requestedGroupKind?: string | null;
  readonly groupKindSeq?: number | null;
  /** Switch the parent's four real sub-tabs (never opens a legacy inner tab). */
  readonly onNavigate?: (target: EvolutionLiveSection, signalId?: string) => void;
}

export function EvolutionLiveSubview(props: EvolutionLiveSubviewProps): ReactNode {
  return (
    <EvolutionPage
      isActive={props.isActive}
      hasOpenOverlay={props.hasOpenOverlay}
      onInspectProvenance={props.onInspectProvenance}
      onOverviewChanged={props.onOverviewChanged}
      requestedProposalId={props.requestedProposalId ?? null}
      proposalNavSeq={props.proposalNavSeq}
      onProposalNavResult={props.onProposalNavResult}
      embeddedSection={props.section}
      recordSignalId={props.recordSignalId ?? null}
      requestedGroupKind={props.requestedGroupKind ?? null}
      groupKindSeq={props.groupKindSeq ?? null}
      onEmbeddedNavigate={props.onNavigate}
    />
  );
}
