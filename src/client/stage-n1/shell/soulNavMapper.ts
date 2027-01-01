/**
 * Pure SfNavTarget → soul-shell landing mapper (contract 17 §4.3 + PM 19:38 / 22:xx patches).
 *
 * Zero React / zero side effects: produces which top-level tab to attempt switching to and which
 * per-page navTarget payload to commit only after any leave guard approves the switch.
 */
import type { SfNavTarget } from "../../platform/navigator.ts";
import type { FieldNavTarget } from "../../field/index.ts";
import type { WorksNavTarget } from "../../works/index.ts";
import type { MemoryNavTarget } from "../../components/memory/index.ts";
import type { LivePartnersPageProps } from "../../components/partners/index.ts";
import type { HomeNavTarget } from "../../home/index.ts";

export type PartnersNavTarget = NonNullable<LivePartnersPageProps["navTarget"]>;

export const SOUL_TABS = ["project", "works", "knowledge", "bot", "evolution", "settings"] as const;
export const ALL_TABS = SOUL_TABS;
export type SoulTabId = (typeof SOUL_TABS)[number];

export interface SoulTabMeta {
  readonly id: SoulTabId;
  readonly label: string;
}

export const SOUL_TAB_META: readonly SoulTabMeta[] = [
  { id: "project", label: "现场" },
  { id: "works", label: "作品" },
  { id: "knowledge", label: "记忆" },
  { id: "bot", label: "伙伴" },
  { id: "evolution", label: "超级肥鱼" },
  { id: "settings", label: "设置" },
];

export const TABLIST_ARIA_OWNS = SOUL_TABS.map((id) => `sf-soul-tab-${id}`).join(" ");

export function isSoulTabId(value: unknown): value is SoulTabId {
  return typeof value === "string" && (SOUL_TABS as readonly string[]).includes(value);
}

export interface SettingsNavState {
  readonly section: string;
  readonly anchor?: string;
  readonly seq: number;
}

export interface SoulNavDispatch {
  /** Target top-level tab to attempt switching to; null means stay on the current tab. */
  readonly tab: SoulTabId | null;
  /** Present only when this target writes (or clears with null) the page's navTarget state. */
  readonly fieldNav?: FieldNavTarget | null;
  readonly worksNav?: WorksNavTarget | null;
  readonly memoryNav?: MemoryNavTarget | null;
  readonly partnersNav?: PartnersNavTarget | null;
  readonly homeNav?: HomeNavTarget | null;
  readonly settingsNav?: SettingsNavState | null;
  /** Non-blocking shell notice (role=status). */
  readonly notice?: string;
  /** Non-blocking shell alert (role=alert). */
  readonly alert?: string;
  /** Side action to perform after guard approval (never switches top-level tab by itself). */
  readonly action?: "open-ingest";
  readonly runId?: string;
}

export const PROPOSAL_NOT_FOUND_MESSAGE = "未能找到对应进化/记忆提案：可能已处理或已撤回";

/**
 * Corner-badge landing: open 「她的进化」's pending queue (the legacy `triage`
 * view is the compatible request understood by the three-tab home as the merged
 * approval desk). No proposalId is attached: the queue itself selects its first
 * real row, so the visible list always equals the badge's pending count
 * (ready proposals + high-risk approvals) even when the first row is an approval.
 */
export function mapPendingResponsesDispatch(seq: number): SoulNavDispatch {
  return {
    tab: "evolution",
    homeNav: { subTab: "growth", growthView: "triage", seq },
  };
}

/**
 * IN-029: the single home of credentials is 「记忆」→「密码与凭证」.
 * Shared by the field page's `onOpenCredentials` bridge and the legacy
 * `settings/storage/credential-library` deep link, so both land on the same
 * memory lens with a fresh seq and the normal top-level leave guard.
 */
export function mapCredentialsDispatch(seq: number): SoulNavDispatch {
  return {
    tab: "knowledge",
    memoryNav: { lens: "credentials", seq },
  };
}

export function mapSoulNavTarget(target: SfNavTarget, seq: number): SoulNavDispatch {
  switch (target.type) {
    case "home": {
      if (target.focus === "projects") {
        return { tab: "project", fieldNav: null };
      }
      return {
        tab: "evolution",
        homeNav: {
          subTab: "home",
          ...(target.focus === "chat" || target.focus === "inbox" ? { focus: target.focus } : {}),
          seq,
        },
      };
    }

    case "project": {
      const key = target.key;
      const libraryItemId = target.libraryItemId?.trim() ?? "";
      const libraryItemTitle = target.libraryItemTitle ?? "";
      if (key.trim() === "") {
        if (libraryItemId || target.view === "materials") {
          return {
            tab: "project",
            fieldNav: {
              key: "",
              view: "materials",
              ...(libraryItemId ? { libraryItemId } : {}),
              ...(libraryItemTitle ? { libraryItemTitle } : {}),
              seq,
            },
          };
        }
        const botId = target.botId?.trim() ?? "";
        if (botId) {
          return {
            tab: "project",
            fieldNav: {
              key: "",
              view: target.view ?? "sessions",
              botId,
              ...(target.krId !== undefined ? { krId: target.krId } : {}),
              seq,
            },
          };
        }
        return { tab: "project", fieldNav: null, notice: "请先选择要打开的项目" };
      }
      return {
        tab: "project",
        fieldNav: {
          key,
          ...(target.view !== undefined ? { view: target.view } : {}),
          ...(target.krId !== undefined ? { krId: target.krId } : {}),
          ...(target.botId !== undefined ? { botId: target.botId } : {}),
          ...(target.workId !== undefined ? { workId: target.workId } : {}),
          ...(target.versionId !== undefined ? { versionId: target.versionId } : {}),
          ...(libraryItemId ? { libraryItemId } : {}),
          ...(libraryItemTitle ? { libraryItemTitle } : {}),
          seq,
        },
      };
    }

    case "artifact": {
      const artifactId = target.artifactId.trim();
      if (!artifactId) {
        return { tab: null, alert: "未能打开对应交付物：交付物标识为空" };
      }
      return {
        tab: "works",
        worksNav: {
          artifactId: target.artifactId,
          ...(target.versionId !== undefined ? { versionId: target.versionId } : {}),
          seq,
        },
      };
    }

    case "delivery":
      // Contract 17 §4.3 L153: delivery lands on project (现场) with key=projectKey, view="results", krId, workId=deliveryId.
      return {
        tab: "project",
        fieldNav: {
          key: target.projectKey,
          view: "results",
          krId: target.krId,
          ...(target.deliveryId !== undefined ? { workId: target.deliveryId } : {}),
          seq,
        },
      };

    case "vault-doc":
      return {
        tab: "knowledge",
        memoryNav: {
          lens: "knowledge",
          docId: target.docId,
          ...(target.version !== undefined ? { version: target.version } : {}),
          ...(target.line !== undefined ? { line: target.line } : {}),
          seq,
        },
      };

    case "memory":
      // Memory entries live in 「知识记忆」→「AI 记忆」; never attach `query` here.
      return {
        tab: "knowledge",
        memoryNav: { lens: "knowledge", library: "memories", memoryId: target.entryId, seq },
      };

    case "library-shelf":
      return {
        tab: "knowledge",
        memoryNav: target.segment === "docs"
          ? { lens: "knowledge", library: "docs", query: target.q ?? "", seq }
          : { lens: "knowledge", library: "memories", query: target.q ?? "", seq },
      };

    case "bot": {
      const botId = target.botId.trim();
      if (!botId) {
        return { tab: "bot", partnersNav: null };
      }
      const functionId = (target as SfNavTarget & { readonly functionId?: string }).functionId?.trim();
      return {
        tab: "bot",
        partnersNav: {
          botId,
          ...(target.tab !== undefined ? { tab: target.tab } : {}),
          ...(functionId ? { functionId } : {}),
          seq,
        },
      };
    }

    case "proposal": {
      if (target.tab === "self") {
        return { tab: null, alert: "未能定位到对应本体提案：该提案可能已处理或入口已调整" };
      }
      return {
        tab: "evolution",
        homeNav: {
          subTab: "growth",
          growthView: "stage",
          proposalId: target.proposalId,
          seq,
        },
      };
    }

    case "settings":
      // Legacy credential address compatibility only: the settings credential panel is retired,
      // so the old triple lands on 记忆 → 密码与凭证. Every other settings location is unchanged.
      if (target.section === "storage" && target.anchor === "credential-library") {
        return mapCredentialsDispatch(seq);
      }
      return {
        tab: "settings",
        settingsNav: {
          section: target.section,
          ...(target.anchor !== undefined ? { anchor: target.anchor } : {}),
          seq,
        },
      };

    case "onboarding-run": {
      const runId = target.runId.trim();
      if (!runId) {
        return { tab: null, alert: "未能打开入库任务进度：任务标识为空" };
      }
      return { tab: null, action: "open-ingest", runId };
    }

    case "analysis":
      return {
        tab: "evolution",
        homeNav: {
          subTab: "growth",
          growthView: "batches",
          groupKind: target.groupKind ?? "corpus_triage",
          seq,
        },
      };

    case "session":
      // Consumed by the shell itself via handleOpenHostSessionSafe with 500ms dedup; never switches tab.
      return { tab: null };

    default: {
      const _exhaustive: never = target;
      void _exhaustive;
      // Unknown / future target types are still acked by the single-channel consumer so they never poison the queue.
      return { tab: null };
    }
  }
}
