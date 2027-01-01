/**
 * 「超级肥鱼」真实主页统一出口（壳层总装按此 import）。
 *
 * 导出：
 * - `SheHomePage` / `SheHomePageProps` / `HomeNavTarget`：三平级页签（「日常总控」｜「系统进化」｜「经验学习」）主页组件；
 * - `SheHomeStage` / `SheHomeStageProps`：可互动立绘舞台组件；
 * - `homeModel.ts` 的纯函数状态机、视觉解析与真实待办映射；
 * - `growthModel.ts` 纯函数（步骤对照 / 记分卡 / 修订挑选）便于单测与复用。
 */
export { SheHomePage, type SheHomePageProps, type SheHomeTab, type HomeNavTarget } from "./SheHomePage.tsx";
export { SheHomeStage, type SheHomeStageProps } from "./SheHomeStage.tsx";
export { EvolutionHome, type EvolutionHomeProps, type EvolutionFocus } from "./evolution/EvolutionHome.tsx";
export { LearningHome, type LearningHomeProps, type LearningView } from "./learning/LearningHome.tsx";
export * from "./homeModel.ts";
export {
  buildScorecard,
  computeStepDiff,
  summarizeStepDiff,
  pickLiveRevision,
  pickCandidateRevision,
  readObserved,
  readUtility,
  readSuccessRatePercent,
  formatMetricValue,
  formatCaseInput,
  type StepDiffEntry,
  type ScorecardRow,
  type ScorecardResult,
  type HandledResult,
} from "./growth/growthModel.ts";
