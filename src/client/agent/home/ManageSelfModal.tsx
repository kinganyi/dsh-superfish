/**
 * 「管理她」宽 Modal — houses the 7 legacy governance capabilities in one clean place.
 * Single-dialog contract (owner IN-2026-12-31-002): every sub-panel renders embedded inside this
 * one SfDialog (never opens a second nested modal). `embedded` lets the home-room SfDialog switch
 * between the One Self home view and this management view without stacking two modals.
 */
import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { Feedback, useFeedback } from "../../components/Feedback.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { CapabilityGrantRequestsView } from "../../companion/CapabilityGrantRequests.tsx";
import { CapabilityCenter } from "../../companion/CapabilityCenter.tsx";
import { CoreMemory } from "../../companion/CoreMemory.tsx";
import { CompanionSelf } from "../../companion/Self.tsx";
import { CompanionRuntimeConfigSection } from "../../companion/CompanionRuntimeConfigSection.tsx";
import { CompanionToolLoopConfigSection } from "../../companion/CompanionToolLoopConfigSection.tsx";
import { CompanionAuditCenter } from "../../companion/CompanionAuditCenter.tsx";
import { HOME_CSS } from "../styles.ts";

export type ManageSelfTabKey =
  | "core"
  | "revision"
  | "heartbeat"
  | "taste"
  | "capability"
  | "runtime"
  | "diagnostics";

type ManageSelfSubPanelKey = "core" | "revision" | "taste" | "capability" | "diagnostics";

const SUBPANEL_TITLES: Readonly<Record<ManageSelfSubPanelKey, string>> = {
  core: "核心记忆",
  revision: "自我修订",
  taste: "品味与偏好",
  capability: "能力配置",
  diagnostics: "高级诊断与日志",
};

export const MANAGE_SELF_TABS: ReadonlyArray<{ readonly key: ManageSelfTabKey; readonly label: string }> = [
  { key: "core", label: "核心记忆" },
  { key: "revision", label: "自我修订" },
  { key: "heartbeat", label: "自主心跳" },
  { key: "taste", label: "品味与偏好" },
  { key: "capability", label: "能力配置" },
  { key: "runtime", label: "模型与运行位置" },
  { key: "diagnostics", label: "高级诊断与日志" },
];

export interface ManageSelfModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly apiBase?: string;
  readonly initialTab?: ManageSelfTabKey;
  /** Render only the inner layout (the caller owns the single outer SfDialog). */
  readonly embedded?: boolean;
  /** Optional title sync so an embedding dialog can follow the active sub-panel name. */
  readonly onTitleChange?: (title: string) => void;
}

export function ManageSelfModal(props: ManageSelfModalProps): ReactElement | null {
  const [active, setActive] = useState<ManageSelfTabKey>(props.initialTab ?? "core");
  const [expandedLegacy, setExpandedLegacy] = useState<string | null>(null);
  const [subPanel, setSubPanel] = useState<ManageSelfSubPanelKey | null>(null);
  const { notice, setNotice } = useFeedback();

  const current = MANAGE_SELF_TABS.find((t) => t.key === active) ?? MANAGE_SELF_TABS[0]!;
  const dialogTitle = subPanel ? SUBPANEL_TITLES[subPanel] : "管理她";

  useEffect(() => {
    props.onTitleChange?.(dialogTitle);
  }, [dialogTitle, props.onTitleChange]);

  useEffect(() => {
    if (!props.open) setSubPanel(null);
  }, [props.open]);

  // A result belongs to the workbench view where it happened; leaving the tab or closing clears it.
  useEffect(() => {
    setNotice(null);
  }, [active, subPanel, props.open, setNotice]);

  const closePanel = (): void => setSubPanel(null);
  const toggleLegacy = (key: string): void => {
    setExpandedLegacy((prev) => (prev === key ? null : key));
  };

  let body: ReactNode = null;
  if (active === "core") {
    body = (
      <>
        <div className="sf-entry-box">
          <strong>核心记忆</strong>
          <span>保存关于你的长期稳定事实与约定。她的提议先进入候选，只有你确认后才会生效；你可以在这里查看、修改或停用某一条。</span>
          <div>
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" onClick={() => setSubPanel("core")}>
              打开核心记忆完整面板
            </button>
          </div>
        </div>
      </>
    );
  } else if (active === "revision") {
    body = (
      <>
        <div className="sf-entry-box">
          <strong>自我修订</strong>
          <span>她对自己的性格与做事原则提出的修订草稿按版本保存，每一次启用或回退都需要你亲自确认，历史版本可回看。品味与偏好也维护在同一份自我档案里。</span>
          <div>
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" onClick={() => setSubPanel("revision")}>
              打开自我修订档案
            </button>
          </div>
        </div>
      </>
    );
  } else if (active === "heartbeat") {
    body = (
      <>
        <div className="sf-entry-box">
          <strong>自主心跳</strong>
          <span>她在空闲时整理线索、反思经验与发起轻量检查所用的工具循环和运行参数，都在下方调整；保存前均会要求确认。</span>
          <div>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => toggleLegacy("heartbeat")}>
              {expandedLegacy === "heartbeat" ? "收起运行配置" : "查看对话工具循环与运行配置"}
            </button>
          </div>
        </div>
        {expandedLegacy === "heartbeat" ? (
          <>
            <CompanionToolLoopConfigSection onNotice={setNotice} />
            <CompanionRuntimeConfigSection onNotice={setNotice} />
          </>
        ) : null}
      </>
    );
  } else if (active === "taste") {
    body = (
      <>
        <div className="sf-entry-box">
          <strong>品味与偏好</strong>
          <span>她如何表达、性格倾向、做事原则与关系边界都在同一份自我档案里；你在对话里纠正她的地方也会沉淀为候选偏好。点开后会定位到「品味与偏好」视图并说明归属。</span>
          <div>
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" onClick={() => setSubPanel("taste")}>
              编辑她的表达与性格偏好
            </button>
          </div>
        </div>
      </>
    );
  } else if (active === "capability") {
    body = (
      <>
        <div className="sf-entry-box">
          <strong>能力配置</strong>
          <span>下方直接列出等她授权的一次性工具申请；每条只允许这一次或明确会话范围，处理完即从列表消失。工具开关与场景策略可进入完整能力中心调整。</span>
          <div>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => setSubPanel("capability")}>
              打开完整工具能力中心
            </button>
          </div>
        </div>
        <CapabilityGrantRequestsView density="compact" onNotice={setNotice} />
      </>
    );
  } else if (active === "runtime") {
    body = (
      <>
        <div className="sf-entry-box">
          <strong>模型与运行位置</strong>
          <span>管理她的模型上下文窗口、工具循环开关与运行参数；伙伴各自在哪个设备、哪个 Agent 上运行可在项目伙伴卡中批量调整。保存前均会要求确认。</span>
        </div>
        <CompanionRuntimeConfigSection onNotice={setNotice} />
        <CompanionToolLoopConfigSection onNotice={setNotice} />
      </>
    );
  } else {
    body = (
      <>
        <div className="sf-entry-box">
          <strong>高级诊断与日志</strong>
          <span>查看她调用模型的来源与结果、记忆遗忘记录、系统审计摘要与会话异常提醒。诊断只读，不会改动业务数据。</span>
          <div>
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" onClick={() => setSubPanel("diagnostics")}>
              加载高级诊断与日志
            </button>
          </div>
        </div>
      </>
    );
  }

  let subPanelContent: ReactNode = null;
  if (subPanel === "core") {
    subPanelContent = <CoreMemory embedded onClose={closePanel} />;
  } else if (subPanel === "revision") {
    subPanelContent = <CompanionSelf embedded section="revision" onClose={closePanel} />;
  } else if (subPanel === "taste") {
    subPanelContent = <CompanionSelf embedded section="taste" onClose={closePanel} />;
  } else if (subPanel === "capability") {
    subPanelContent = <CapabilityCenter embedded onClose={closePanel} />;
  } else if (subPanel === "diagnostics") {
    subPanelContent = <CompanionAuditCenter embedded onClose={closePanel} />;
  }

  const layout = (
    <div className="sf-manage-layout">
      <nav className="sf-manage-nav" aria-label="管理她功能导航" data-testid="manage-self-nav">
        {MANAGE_SELF_TABS.map((tab) => (
          <button
            key={tab.key}
            type="button"
            className="sf-manage-nav-btn"
            aria-current={active === tab.key && subPanel === null ? "true" : undefined}
            data-testid={`manage-nav-${tab.key}`}
            onClick={() => {
              setActive(tab.key);
              setSubPanel(null);
            }}
          >
            {tab.label}
          </button>
        ))}
      </nav>
      <div className="sf-manage-panel" data-testid="manage-self-panel" data-active-tab={active} data-subpanel={subPanel ?? ""}>
        <h3 data-testid="manage-self-active-title">{subPanel ? SUBPANEL_TITLES[subPanel] : current.label}</h3>
        {subPanel ? (
          <div data-testid={`manage-subpanel-${subPanel}`}>
            <div className="sf-manage-subpanel-bar" style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
              <button
                type="button"
                className="sf-btn sf-btn-sm"
                data-testid="manage-self-back"
                onClick={closePanel}
              >
                ← 返回管理
              </button>
              <span className="sf-muted">在同一个「管理她」弹窗内切换视图；关闭按钮或 Esc 会关闭整个管理面板。</span>
            </div>
            {subPanelContent}
          </div>
        ) : (
          <div data-testid={`manage-content-${active}`}>
            {body}
            {notice ? (
              <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />
            ) : null}
          </div>
        )}
      </div>
    </div>
  );

  if (props.embedded) {
    return (
      <>
        <style>{HOME_CSS}</style>
        {layout}
      </>
    );
  }

  return (
    <SfDialog layoutKind="workspace"
      open={props.open}
      title={dialogTitle}
      description="治理功能都收在这里，需要时逐项调整即可。"
      width="min(1080px, 94vw)"
      panelStyle={{ width: "min(1080px, 94vw)" }}
      onClose={() => {
        props.onClose();
      }}
      className="sf-manage-dialog"
    >
      <style>{HOME_CSS}</style>
      {layout}
    </SfDialog>
  );
}
