/**
 * 「超级肥鱼 · 她的进化」一级页签（`src/client/home/evolution/EvolutionHome.tsx`）。
 *
 * 合并后的唯一审批台：原「成长舞台」与「经验分诊」两个名字不再出现在 UI 中。
 * 主区直接挂 `EvolutionTriageDesk`（经验分诊布局 + 成长舞台独有的新旧对照与职能测试/试用折叠区）；
 * 右上保留「新建经验」真实表单（`POST /evolution/proposals`）、「成长记录」跨页入口与来源抽屉。
 */
import {
  useCallback,
  useState,
  type ReactElement,
} from "react";
import type { DecisionProposalDto } from "../../api.ts";
import { ProvenanceDrawer } from "../../components/ProvenanceDrawer.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { SfInput, SfTextarea } from "../../components/ui/index.ts";
import { SfPlusIcon } from "../../components/ui/icons.ts";
import { useSwrSuperfish } from "../../hooks/useSwrSuperfish.ts";
import type { EvolutionInboxDto } from "../../api.ts";
import { EvolutionTriageDesk } from "../../pages/evolution/EvolutionTriageDesk.tsx";
import { createProposal } from "../growth/growthApi.ts";

export interface EvolutionFocus {
  readonly proposalId: string;
  readonly seq: number;
}

export interface EvolutionHomeProps {
  readonly isActive: boolean;
  readonly focus?: EvolutionFocus | null;
  readonly onFocusResult?: (seq: number, found: boolean) => void;
  readonly onOpenRecords?: (signalId?: string) => void;
  readonly onOpenBatches?: () => void;
}

type ComposeKind = DecisionProposalDto["kind"];

const COMPOSE_KINDS: readonly { readonly id: ComposeKind; readonly label: string }[] = [
  { id: "rule", label: "经验规则" },
  { id: "lesson", label: "工作经验" },
  { id: "procedure", label: "工作流程" },
  { id: "preference", label: "偏好习惯" },
];

export function EvolutionHome(props: EvolutionHomeProps): ReactElement {
  const [composeOpen, setComposeOpen] = useState(false);
  const [newKind, setNewKind] = useState<ComposeKind>("lesson");
  const [newScope, setNewScope] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createNotice, setCreateNotice] = useState<string | null>(null);
  const [provTarget, setProvTarget] = useState<{ readonly kind: string; readonly id: string } | null>(null);

  const inboxQuery = useSwrSuperfish<EvolutionInboxDto>("/evolution/inbox", {
    enabled: props.isActive,
    staleTimeMs: 10_000,
    timeoutMs: 12_000,
  });

  const openComposer = (): void => {
    setCreateError(null);
    setCreateNotice(null);
    setNewKind("lesson");
    setNewScope("");
    setNewTitle("");
    setNewBody("");
    setComposeOpen(true);
  };

  const submitCreate = useCallback(async (): Promise<void> => {
    const title = newTitle.trim();
    const body = newBody.trim();
    if (creating) return;
    if (!title || !body) {
      setCreateError("请填写经验标题和正文。");
      return;
    }
    setCreating(true);
    setCreateError(null);
    const res = await createProposal({ kind: newKind, title, body, scopeId: newScope });
    setCreating(false);
    if (!res.ok) {
      setCreateError(res.message || "提交失败，请稍后重试");
      return;
    }
    setComposeOpen(false);
    setNewTitle("");
    setNewBody("");
    setNewScope("");
    const ready = res.data?.readyState === "ready";
    setCreateNotice(
      ready
        ? "已提交经验，已通过预检并进入「她的进化」，等你拍板"
        : "已提交经验，等待整理确认",
    );
    await inboxQuery.refresh();
  }, [creating, inboxQuery, newBody, newKind, newScope, newTitle]);

  return (
    <div className="she-evolution-panel" data-testid="she-evolution-home">
      <div className="she-subhead">
        <div className="she-subhead-copy">
          <strong>她的进化</strong>
          <span>详细看、逐条批：新旧对照、修订、录入说明与授权都在这一页；测试题与试用登记收在详情底部。</span>
        </div>
        <div className="she-subhead-actions">
          {createNotice ? (
            <span className="she-subhead-notice" role="status" data-testid="sf-growth-create-notice">
              {createNotice}
            </span>
          ) : null}
          <button
            type="button"
            className="she-btn she-btn-sm"
            data-testid="sf-growth-open-records"
            onClick={() => props.onOpenRecords?.()}
          >
            成长记录
          </button>
          <button
            type="button"
            className="she-btn she-btn-sm she-btn-primary"
            data-testid="sf-growth-new-experience"
            onClick={openComposer}
          >
            <SfPlusIcon size={16} />
            新建经验
          </button>
        </div>
      </div>

      <EvolutionTriageDesk
        isActive={props.isActive}
        hasOpenOverlay={composeOpen || provTarget !== null}
        onInspectProvenance={(kind, id) => setProvTarget({ kind, id })}
        onOverviewChanged={() => void inboxQuery.refresh()}
        requestedProposalId={props.focus?.proposalId ?? null}
        proposalNavSeq={props.focus?.seq}
        onProposalNavResult={props.onFocusResult}
        onOpenLearning={(target, signalId) => {
          if (target === "records") props.onOpenRecords?.(signalId);
          else props.onOpenBatches?.();
        }}
      />

      <SfDialog
        open={composeOpen}
        onClose={() => {
          if (!creating) setComposeOpen(false);
        }}
        title="新建经验"
        subtitle="写下来的是你的经验判断；提交后先自动检查，通过后进「她的进化」等你拍板。"
        width={620}
        layoutKind="editor"
        dismissOnBackdrop={false}
        data-testid="sf-growth-compose-dialog"
        footer={
          <div className="ev-row">
            <button
              type="button"
              className="sf-btn"
              disabled={creating}
              onClick={() => {
                if (!creating) setComposeOpen(false);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              data-testid="sf-growth-compose-submit"
              disabled={creating || !newTitle.trim() || !newBody.trim()}
              onClick={() => void submitCreate()}
            >
              {creating ? "提交中…" : "提交"}
            </button>
          </div>
        }
      >
        <div className="ev-stack ev-form compose-form">
          <strong>经验类型</strong>
          <div className="ev-row" role="group" aria-label="经验类型">
            {COMPOSE_KINDS.map((kind) => (
              <button
                key={kind.id}
                type="button"
                className="sf-chip"
                data-active={newKind === kind.id}
                aria-pressed={newKind === kind.id}
                disabled={creating}
                onClick={() => setNewKind(kind.id)}
              >
                {kind.label}
              </button>
            ))}
          </div>
          <label className="ev-stack">
            <span>适用领域（选填）</span>
            <SfInput
              value={newScope}
              onChange={(event) => setNewScope(event.target.value)}
              placeholder="不填则归入通用经验"
              disabled={creating}
              data-testid="sf-growth-compose-scope"
            />
          </label>
          <label className="ev-stack">
            <span>标题</span>
            <SfInput
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
              placeholder="用一句话概括这条经验"
              disabled={creating}
              data-testid="sf-growth-compose-title"
            />
          </label>
          <label className="ev-stack">
            <span>正文</span>
            <SfTextarea
              rows={5}
              maxAutoHeight={220}
              value={newBody}
              onChange={(event) => setNewBody(event.target.value)}
              placeholder="写清适用场景、判断依据与边界。"
              disabled={creating}
              data-testid="sf-growth-compose-body"
            />
          </label>
          {createError ? (
            <p className="ev-warning" role="alert" data-testid="sf-growth-compose-error">
              {createError}
            </p>
          ) : null}
        </div>
      </SfDialog>

      <ProvenanceDrawer
        target={provTarget}
        onNavigate={(kind, id) => setProvTarget({ kind, id })}
        onClose={() => setProvTarget(null)}
      />
    </div>
  );
}
