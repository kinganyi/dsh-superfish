/**
 * Phase 1 onboarding guide card configuration and injected dialog contracts.
 *
 * The three core cards open the real project / memory / corpus dialogs (loaded in
 * `production-dialogs.tsx`). Each description states the user benefit in one short line
 * (<= 30 chars) and keeps the real "confirm before write" boundary. Legacy data-prep tasks stay
 * exported through `GUIDE_TASK_GROUPS` and render inside the collapsed "more data preparation"
 * secondary area of the guide dialog (its cards are rendered without the duplicate inner title).
 */
import type { ComponentType } from "react";

export type GuideCoreTaskAction = "project" | "memory" | "corpus";
export type GuideLegacyTaskAction = "wizard" | "ingest";
export type GuideTaskAction = GuideCoreTaskAction | GuideLegacyTaskAction;

/** Props every phase-1 intake/triage dialog accepts (frozen contract). */
export interface GuideDialogComponentProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly apiBase?: string;
  readonly onOpenProject?: (key: string) => void;
  readonly onOpenSession?: (hostSessionId: string) => void;
}

export type GuideDialogComponent = ComponentType<GuideDialogComponentProps>;

export interface GuideDialogs {
  readonly project: GuideDialogComponent;
  readonly memory: GuideDialogComponent;
  readonly corpus: GuideDialogComponent;
}

export type GuideDialogsFactory = () => GuideDialogs;

export interface GuideCoreTaskCardItem {
  readonly id: string;
  readonly action: GuideCoreTaskAction;
  readonly title: string;
  readonly description: string;
  readonly buttonLabel: string;
  readonly primary?: boolean;
}

/** The three first-phase tasks — nothing here runs until the user clicks. */
export const GUIDE_CORE_CARDS: readonly GuideCoreTaskCardItem[] = [
  {
    id: "project-intake",
    action: "project",
    title: "创建项目",
    description: "把工作区或会话整理成项目和目标，确认后才写入。",
    buttonLabel: "创建项目",
    primary: true,
  },
  {
    id: "memory-intake",
    action: "memory",
    title: "录入记忆",
    description: "把值得长期记住的内容收进记忆库，保留原文出处。",
    buttonLabel: "录入记忆",
  },
  {
    id: "corpus-triage",
    action: "corpus",
    title: "录入语料",
    description: "把历史资料收进语料库，后台粗筛，结果随时可看。",
    buttonLabel: "录入语料",
  },
];

export interface GuideTaskCardItem {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly buttonLabel: string;
  readonly action: GuideLegacyTaskAction;
  readonly primary?: boolean;
}

export interface GuideTaskGroupItem {
  readonly key: string;
  readonly title: string;
  readonly cards: readonly GuideTaskCardItem[];
}

/**
 * Legacy optional data-prep group, kept exported for backwards compatibility.
 * `title` stays on the contract for existing consumers/tests; the guide dialog deliberately does
 * not render it as an inner heading because the <summary> already says "更多数据准备（可选）".
 */
export const GUIDE_TASK_GROUPS: readonly GuideTaskGroupItem[] = [
  {
    key: "data-prep",
    title: "数据准备（可选）",
    cards: [
      {
        id: "init-wizard",
        title: "一键初始化",
        description: "扫描已有会话，提炼记忆、偏好与项目草案；草案会先展示给你确认，确认后才会写入，不满意可以撤销。",
        buttonLabel: "一键初始化",
        action: "wizard",
        primary: true,
      },
      {
        id: "dir-ingest",
        title: "目录初建",
        description: "选择一个本地文件夹，按批次整理进海底书房知识库，开始前可以先预览清单。",
        buttonLabel: "目录初建",
        action: "ingest",
      },
    ],
  },
];

export const GUIDE_CORE_GROUP_TITLE = "从这里开始";
export const GUIDE_MORE_SUMMARY = "更多数据准备（可选）";
