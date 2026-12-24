/**
 * 「管理她」宽 Modal — houses the 7 legacy governance capabilities in one clean place.
 * Only imports already-exported `src/client/**` views (never modifies them).
 */
import { useState, type ReactElement, type ReactNode } from "react";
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
}

export function ManageSelfModal(props: ManageSelfModalProps): ReactElement | null {
  const [active, setActive] = useState<ManageSelfTabKey>(props.initialTab ?? "core");
  const [expandedLegacy, setExpandedLegacy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [heartbeatPaused, setHeartbeatPaused] = useState(false);

  const current = MANAGE_SELF_TABS.find((t) => t.key === active) ?? MANAGE_SELF_TABS[0]!;

  const closePanel = (): void => setExpandedLegacy(null);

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
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" onClick={() => toggleLegacy("core")}>
              {expandedLegacy === "core" ? "收起完整面板" : "打开核心记忆完整面板"}
            </button>
          </div>
        </div>
        {expandedLegacy === "core" ? <CoreMemory onClose={closePanel} /> : null}
      </>
    );
  } else if (active === "revision") {
    body = (
      <>
        <div className="sf-entry-box">
          <strong>自我修订</strong>
          <span>她对自己的性格与做事原则提出的修订草稿按版本保存，每一次启用或回退都需要你亲自确认，历史版本可回看。</span>
          <div>
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" onClick={() => toggleLegacy("revision")}>
              {expandedLegacy === "revision" ? "收起自我档案" : "打开自我修订档案"}
            </button>
          </div>
        </div>
        {expandedLegacy === "revision" ? <CompanionSelf onClose={closePanel} /> : null}
      </>
    );
  } else if (active === "heartbeat") {
    body = (
      <>
        <div className="sf-entry-box">
          <strong>自主心跳</strong>
          <span>控制她在空闲时是否主动整理线索、反思经验与发起轻量检查。关闭后她只响应你的直接对话，不停止伙伴各自的正常工作。</span>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={heartbeatPaused}
              data-testid="heartbeat-pause-toggle"
              onChange={(e) => setHeartbeatPaused(e.target.checked)}
            />
            暂停她主动发起的后台心跳任务
          </label>
          <span className="sf-muted">
            当前状态：{heartbeatPaused ? "已暂停主动心跳（仍正常回复你的消息）" : "按授权策略运行，提案仍需你拍板"}
          </span>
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
          <span>她如何表达、性格倾向、做事原则与关系边界都在自我档案里；你在对话里纠正她的地方也会沉淀为候选偏好。</span>
          <div>
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" onClick={() => toggleLegacy("taste")}>
              {expandedLegacy === "taste" ? "收起品味与偏好档案" : "编辑她的表达与性格偏好"}
            </button>
          </div>
        </div>
        {expandedLegacy === "taste" ? <CompanionSelf onClose={closePanel} /> : null}
      </>
    );
  } else if (active === "capability") {
    body = (
      <>
        <div className="sf-entry-box">
          <strong>能力配置</strong>
          <span>下方直接列出等她授权的一次性工具申请；每条只允许这一次或明确会话范围，处理完即从列表消失。工具开关与场景策略可进入完整能力中心调整。</span>
          <div>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => toggleLegacy("capability")}>
              {expandedLegacy === "capability" ? "收起完整能力中心" : "打开完整工具能力中心"}
            </button>
          </div>
        </div>
        <CapabilityGrantRequestsView density="compact" onNotice={setNotice} />
        {expandedLegacy === "capability" ? <CapabilityCenter onClose={closePanel} /> : null}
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
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" onClick={() => toggleLegacy("diagnostics")}>
              {expandedLegacy === "diagnostics" ? "收起诊断日志" : "加载高级诊断与日志"}
            </button>
          </div>
        </div>
        {expandedLegacy === "diagnostics" ? <CompanionAuditCenter onClose={closePanel} /> : null}
      </>
    );
  }

  return (
    <SfDialog
      open={props.open}
      title="管理她"
      description="旧版七项治理功能都收在这里，需要时逐项调整即可。"
      width="min(1080px, 94vw)"
      panelStyle={{ width: "min(1080px, 94vw)" }}
      onClose={() => {
        props.onClose();
      }}
      className="sf-manage-dialog"
    >
      <style>{HOME_CSS}</style>
      <div className="sf-manage-layout">
        <nav className="sf-manage-nav" aria-label="管理她功能导航" data-testid="manage-self-nav">
          {MANAGE_SELF_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              className="sf-manage-nav-btn"
              aria-current={active === tab.key ? "true" : undefined}
              data-testid={`manage-nav-${tab.key}`}
              onClick={() => {
                setActive(tab.key);
              }}
            >
              {tab.label}
            </button>
          ))}
        </nav>
        <div className="sf-manage-panel" data-testid="manage-self-panel" data-active-tab={active}>
          <h3 data-testid="manage-self-active-title">{current.label}</h3>
          <div data-testid={`manage-content-${active}`}>
            {body}
            {notice ? <p className="sf-muted" role="status">{notice}</p> : null}
          </div>
        </div>
      </div>
    </SfDialog>
  );
}
