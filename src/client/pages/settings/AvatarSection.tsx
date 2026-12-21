/**
 * 设置 · 执行器与外发 · 远端分身最小状态面板（复用既有设置页、无新控制台）。
 * 只读展示 endpoint/job/待本地协作/待汇报；所有变更走既有 owner 鉴权 + Human Gate API。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { fetchSuperfish, jsonRequestInit } from "../../api.ts";
import { Badge } from "../../components/Primitives.tsx";
import { SfSelect } from "../../components/SfSelect.tsx";

interface AvatarEndpointSummaryDto {
  readonly endpointId: string;
  readonly membershipId: string;
  readonly projectId: string;
  readonly nodeId: string;
  readonly avatarState: string;
  readonly enabled: boolean;
  readonly protocolVersion: number;
  readonly remoteSessionId: string | null;
  readonly fencingToken: number;
}

interface AvatarJobSummaryDto {
  readonly jobId: string;
  readonly endpointId: string;
  readonly status: string;
  readonly triggerKind: string;
  readonly taskOrdinal: number;
  readonly objectivePreview: string;
  readonly parentJobId: string | null;
  readonly errorCode: string;
  readonly resultPreview: string;
}

interface AvatarBridgeViewDto {
  readonly bridgeRequestId: string;
  readonly jobId: string;
  readonly endpointId: string;
  readonly requestKind: string;
  readonly questionPreview: string;
  readonly status: string;
  readonly resolutionKind: string | null;
  readonly resumeJobId: string | null;
  readonly answerPreview: string;
  readonly expiresAt: string;
  readonly retryOfRequestId: string | null;
  readonly confirmationRef: string | null;
}

interface AvatarOverviewDto {
  readonly enabled: boolean;
  readonly endpoints: readonly {
    readonly endpoint: AvatarEndpointSummaryDto;
    readonly displayState: string;
    readonly enabled: boolean;
    readonly activeJob: AvatarJobSummaryDto | null;
    readonly pendingBridgeCount: number;
    readonly pendingInboxCount: number;
  }[];
  readonly bridges: readonly AvatarBridgeViewDto[];
  readonly pendingBridges: readonly AvatarBridgeViewDto[];
  readonly pendingInboxCount: number;
}

interface RetryPreviewDto {
  readonly oldRequestId: string;
  readonly targetVersion: string;
  readonly grantVersion: number;
  readonly confirmationHash: string;
  readonly oldAnswerVersion: number;
  readonly answerHash: string;
  readonly oldChildJobId: string;
}

interface AvatarBindMembershipDto {
  readonly membershipId: string;
  readonly projectId: string;
  readonly projectKey: string;
  readonly projectName: string;
  readonly botId: string;
  readonly botName: string;
  readonly title: string;
  readonly role: string;
  readonly sessionUid: string;
  readonly sessionTitle: string;
  readonly runtimeNodeId: string | null;
  readonly runtimeNodeName: string | null;
  readonly endpointId: string | null;
  readonly endpointState: string | null;
}

interface AvatarBindNodeDto {
  readonly nodeId: string;
  readonly name: string;
  readonly host: string;
  readonly sshUser: string;
  readonly port: number;
  readonly workDir: string;
  readonly profile: string;
  readonly enabled: boolean;
}

interface AvatarBindOptionsDto {
  readonly enabled: boolean;
  readonly memberships: readonly AvatarBindMembershipDto[];
  readonly nodes: readonly AvatarBindNodeDto[];
}

const STATE_LABEL: Readonly<Record<string, string>> = {
  idle: "空闲", running: "运行中", waiting_local: "等待本地协作", paused: "已暂停",
  offline: "离线", error: "错误", retired: "已退役", disabled: "未启用",
};

function badgeTone(state: string): "ok" | "warn" | "danger" | "neutral" {
  if (state === "idle") return "ok";
  if (state === "running") return "warn";
  if (state === "waiting_local") return "warn";
  if (state === "error" || state === "offline") return "danger";
  return "neutral";
}

export interface AvatarSectionProps {
  readonly isActive: boolean;
  readonly onOverviewChanged?: () => void;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function AvatarSection(props: AvatarSectionProps): ReactNode {
  const [data, setData] = useState<AvatarOverviewDto | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [answerText, setAnswerText] = useState<Record<string, string>>({});
  const [retryPreviews, setRetryPreviews] = useState<Record<string, RetryPreviewDto>>({});
  const [retryAnswer, setRetryAnswer] = useState<Record<string, string>>({});
  const [bindOptions, setBindOptions] = useState<AvatarBindOptionsDto | null>(null);
  const [selectedMembershipId, setSelectedMembershipId] = useState("");
  const [selectedNodeId, setSelectedNodeId] = useState("");
  const [provisionComponents, setProvisionComponents] = useState(true);

  const load = useCallback(async (): Promise<void> => {
    const res = await fetchSuperfish<AvatarOverviewDto>("/avatars/overview");
    if (!res.ok) {
      if (res.code !== "AVATAR_UNAVAILABLE") props.onError({ code: res.code, message: res.message });
      setData(null);
      setBindOptions(null);
      return;
    }
    setData(res.data);
    if (!res.data.enabled) {
      setBindOptions(null);
      return;
    }
    const optionsRes = await fetchSuperfish<AvatarBindOptionsDto>("/avatars/bind-options");
    setBindOptions(optionsRes.ok ? optionsRes.data : null);
  }, [props]);

  useEffect(() => {
    if (props.isActive) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.isActive]);

  useEffect(() => {
    if (!bindOptions) return;
    const memberCandidates = bindOptions.memberships.filter((m) => !m.endpointId);
    const nodeCandidates = bindOptions.nodes.filter((n) => n.enabled);
    setSelectedMembershipId((prev) => (prev && memberCandidates.some((m) => m.membershipId === prev)
      ? prev : (memberCandidates[0]?.membershipId ?? "")));
    setSelectedNodeId((prev) => (prev && nodeCandidates.some((n) => n.nodeId === prev)
      ? prev : (nodeCandidates[0]?.nodeId ?? "")));
  }, [bindOptions]);

  const call = async (key: string, path: string, body: unknown, okMessage: string): Promise<boolean> => {
    setBusyKey(key);
    props.onError(null);
    props.onNotice(null);
    const res = await fetchSuperfish(path, jsonRequestInit(body));
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return false;
    }
    props.onNotice(okMessage);
    await load();
    props.onOverviewChanged?.();
    return true;
  };

  const answer = async (bridgeRequestId: string): Promise<void> => {
    const text = (answerText[bridgeRequestId] ?? "").trim();
    if (!text) return;
    const ok = await call(`answer:${bridgeRequestId}`, `/avatars/bridges/${encodeURIComponent(bridgeRequestId)}/respond`, {
      actor: "owner", answer: text,
    }, "回答已保存，并已创建同一远端会话的唯一续聊任务。");
    if (ok) setAnswerText((prev) => ({ ...prev, [bridgeRequestId]: "" }));
  };

  const previewRetry = async (bridgeRequestId: string): Promise<void> => {
    setBusyKey(`retryPreview:${bridgeRequestId}`);
    props.onError(null);
    const res = await fetchSuperfish<{ readonly preview: RetryPreviewDto }>(`/avatars/bridges/${encodeURIComponent(bridgeRequestId)}/retry-preview`);
    setBusyKey(null);
    if (!res.ok) { props.onError({ code: res.code, message: res.message }); return; }
    setRetryPreviews((prev) => ({ ...prev, [bridgeRequestId]: res.data.preview }));
    setRetryAnswer((prev) => ({ ...prev, [bridgeRequestId]: (prev[bridgeRequestId] ?? "") }));
  };

  const confirmRetry = async (bridgeRequestId: string): Promise<void> => {
    const preview = retryPreviews[bridgeRequestId];
    if (!preview) return;
    const text = (retryAnswer[bridgeRequestId] ?? "").trim();
    const ok = await call(`retry:${bridgeRequestId}`, `/avatars/bridges/${encodeURIComponent(bridgeRequestId)}/retry`, {
      actor: "owner", confirmationHash: preview.confirmationHash,
      ...(text ? { answer: text } : {}),
    }, "已按当前授权与目标版本重验并创建新的重试任务。");
    if (ok) {
      setRetryPreviews((prev) => { const next = { ...prev }; delete next[bridgeRequestId]; return next; });
      setRetryAnswer((prev) => ({ ...prev, [bridgeRequestId]: "" }));
    }
  };

  const bindEndpoint = async (): Promise<void> => {
    if (!selectedMembershipId || !selectedNodeId) return;
    setBusyKey("bind");
    props.onError(null);
    props.onNotice(null);
    const res = await fetchSuperfish<{ readonly endpoint: AvatarEndpointSummaryDto }>("/avatars/endpoints", jsonRequestInit({
      membershipId: selectedMembershipId, nodeId: selectedNodeId, provision: provisionComponents,
    }));
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    props.onNotice(provisionComponents
      ? "驻点组件已安装或更新，真实探测通过并完成端点绑定。"
      : "已按现有驻点完成真实探测并绑定端点。");
    setSelectedMembershipId("");
    setSelectedNodeId("");
    await load();
    props.onOverviewChanged?.();
  };

  if (!data || !data.enabled) {
    return (
      <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <strong style={{ fontSize: 15 }}>远端分身</strong>
        <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
          未启用（avatarEnabled=false，默认关闭）。旧本地执行器与远程驻点任务保持不变。
        </div>
      </div>
    );
  }

  const retryable = data.bridges.filter((b) => b.status === "answered" && b.resolutionKind === "deferred_resume");
  const memberships = bindOptions ? bindOptions.memberships.filter((m) => !m.endpointId) : [];
  const nodes = bindOptions ? bindOptions.nodes.filter((n) => n.enabled) : [];
  const memberOptions = memberships.map((m) => ({
    value: m.membershipId,
    label: `${m.projectName} · ${m.botName} · ${m.title || m.role}（${m.sessionTitle || m.sessionUid}）`,
  }));
  const nodeOptions = nodes.map((n) => ({
    value: n.nodeId,
    label: `${n.name} · ${n.host} · ${n.sshUser} · ${n.profile}`,
  }));

  return (
    <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div>
          <strong style={{ fontSize: 15 }}>远端分身</strong>
          <div style={{ fontSize: 13, color: "var(--sf-ink-2)", marginTop: 2 }}>
            持久远端会话 · 只读协作桥 · 等待本地协作 {data.pendingBridges.length} 项 · 待汇报收件箱 {data.pendingInboxCount} 项
          </div>
        </div>
        <button type="button" className="sf-btn" onClick={() => void load()}>刷新状态</button>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "10px 12px", borderRadius: 9, border: "1px dashed var(--sf-border)" }}>
        <div>
          <strong style={{ fontSize: 13 }}>准备驻点并绑定端点</strong>
          <div style={{ fontSize: 12, color: "var(--sf-ink-3)", marginTop: 2 }}>
            选择 active 成员与已启用的 SSH 驻点。勾选后将安装或更新驻点组件并写入当前 answer 公钥信任，真实探测通过后才绑定。
          </div>
        </div>
        {!bindOptions ? (
          <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>正在读取可用成员与驻点…</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {memberships.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>暂无可用成员（需要已绑定本地会话且未绑定端点的 active 成员席位）。</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--sf-ink-2)" }}>
                <span>成员</span>
                <SfSelect
                  ariaLabel="选择要绑定的成员"
                  value={selectedMembershipId}
                  options={memberOptions}
                  onChange={setSelectedMembershipId}
                  style={{ minWidth: 240, width: "100%" }}
                />
              </div>
            )}
            {nodes.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>暂无可用驻点（需要先启用 SSH 驻点节点）。</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--sf-ink-2)" }}>
                <span>驻点</span>
                <SfSelect
                  ariaLabel="选择要绑定的驻点"
                  value={selectedNodeId}
                  options={nodeOptions}
                  onChange={setSelectedNodeId}
                  style={{ minWidth: 240, width: "100%" }}
                />
              </div>
            )}
            <label style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12, color: "var(--sf-ink-2)" }}>
              <input type="checkbox" checked={provisionComponents}
                onChange={(e) => setProvisionComponents(e.target.checked)} />
              <span>安装/更新驻点组件（R2 / MCP 桥 / ACL 探针 / 公钥信任）</span>
            </label>
            <div>
              <button type="button" className="sf-btn sf-btn-primary"
                disabled={busyKey !== null || !selectedMembershipId || !selectedNodeId}
                onClick={() => void bindEndpoint()}>
                {busyKey === "bind" ? "安装并探测中…" : (provisionComponents ? "准备驻点并绑定端点" : "仅探测并绑定端点")}
              </button>
            </div>
            <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
              已有端点的成员不在候选列表；切换驻点请使用现有端点操作。
            </div>
          </div>
        )}
      </div>

      {data.endpoints.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>尚未绑定远端分身 endpoint。可在上方选择成员与驻点，准备驻点并绑定端点。</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {data.endpoints.map(({ endpoint: ep, displayState, activeJob, pendingBridgeCount, pendingInboxCount }) => (
            <div key={ep.endpointId} style={{ padding: "10px 12px", borderRadius: 9, border: "1px solid var(--sf-border)", background: "var(--sf-surface-subtle)", display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <strong style={{ fontSize: 13 }}>{ep.nodeId}</strong>
                <Badge tone={badgeTone(displayState)}>{STATE_LABEL[displayState] ?? displayState}</Badge>
                <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>endpoint {ep.endpointId}</span>
                {ep.remoteSessionId ? <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>会话已绑定</span> : <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>尚无已采纳会话</span>}
                <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>待本地协作 {pendingBridgeCount} · 待汇报 {pendingInboxCount}</span>
              </div>
              <div style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
                {activeJob ? `${activeJob.status} · 第 ${activeJob.taskOrdinal} 项 · ${activeJob.objectivePreview || "（无摘要）"}` : "当前无执行中的任务"}
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {displayState === "paused" || displayState === "disabled" ? (
                  <button type="button" className="sf-btn sf-btn-primary" disabled={busyKey !== null}
                    onClick={() => void call(`enable:${ep.endpointId}`, `/avatars/endpoints/${encodeURIComponent(ep.endpointId)}/enable`, { actor: "owner" }, "已重新探测并恢复远端分身。")}>
                    {busyKey === `enable:${ep.endpointId}` ? "探测中…" : "启用 / 恢复"}
                  </button>
                ) : null}
                {!["retired", "paused", "disabled"].includes(displayState) ? (
                  <button type="button" className="sf-btn" disabled={busyKey !== null}
                    onClick={() => void call(`pause:${ep.endpointId}`, `/avatars/endpoints/${encodeURIComponent(ep.endpointId)}/pause`, { actor: "owner" }, "已暂停远端分身。")}>
                    暂停
                  </button>
                ) : null}
                {displayState !== "retired" ? (
                  <button type="button" className="sf-btn" disabled={busyKey !== null}
                    onClick={() => void call(`retire:${ep.endpointId}`, `/avatars/endpoints/${encodeURIComponent(ep.endpointId)}/retire`, { actor: "owner" }, "已退役该 endpoint。")}>
                    退役
                  </button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}

      {data.pendingBridges.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <strong style={{ fontSize: 13 }}>待本地协作（pending）</strong>
          {data.pendingBridges.map((b) => (
            <div key={b.bridgeRequestId} style={{ padding: "10px 12px", borderRadius: 9, border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                {b.requestKind} · job {b.jobId} · 到期 {b.expiresAt} · {b.bridgeRequestId}
              </div>
              <div style={{ fontSize: 13 }}>{b.questionPreview || "（无问题摘要）"}</div>
              <textarea className="sf-input" rows={2} maxLength={4000} placeholder="给远端分身的本地回答（不得含凭据；将作为同一远端会话的新 child 续聊）"
                value={answerText[b.bridgeRequestId] ?? ""} onChange={(e) => setAnswerText((prev) => ({ ...prev, [b.bridgeRequestId]: e.target.value }))} />
              <div>
                <button type="button" className="sf-btn sf-btn-primary" disabled={busyKey !== null || !(answerText[b.bridgeRequestId] ?? "").trim()}
                  onClick={() => void answer(b.bridgeRequestId)}>
                  {busyKey === `answer:${b.bridgeRequestId}` ? "提交中…" : "回答并续聊"}
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {retryable.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <strong style={{ fontSize: 13 }}>已回答请求（显式重试需重新核验授权与目标版本）</strong>
          {retryable.map((b) => {
            const preview = retryPreviews[b.bridgeRequestId];
            return (
              <div key={b.bridgeRequestId} style={{ padding: "10px 12px", borderRadius: 9, border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>{b.requestKind} · job {b.jobId} · {b.bridgeRequestId}</div>
                <div style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>回答快照：{b.answerPreview || "（空）"}</div>
                {!preview ? (
                  <div>
                    <button type="button" className="sf-btn" disabled={busyKey !== null}
                      onClick={() => void previewRetry(b.bridgeRequestId)}>
                      {busyKey === `retryPreview:${b.bridgeRequestId}` ? "核验版本中…" : "显式重试：先核验当前授权与目标"}
                    </button>
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ fontSize: 12, color: "var(--sf-ink-2)", overflowWrap: "anywhere" }}>
                      已确认目标版本 {preview.targetVersion.slice(0, 22)}… / 授权版本 {preview.grantVersion} / 旧回答版本 {preview.oldAnswerVersion}。
                      仅所有者可确认；旧回答仅作为待重送文本快照，不是新授权。可填写新回答，留空则重送旧快照。
                    </div>
                    <textarea className="sf-input" rows={2} maxLength={4000} placeholder="可选：新的回答文本（留空使用旧回答快照）"
                      value={retryAnswer[b.bridgeRequestId] ?? ""} onChange={(e) => setRetryAnswer((prev) => ({ ...prev, [b.bridgeRequestId]: e.target.value }))} />
                    <div style={{ display: "flex", gap: 6 }}>
                      <button type="button" className="sf-btn sf-btn-primary" disabled={busyKey !== null}
                        onClick={() => void confirmRetry(b.bridgeRequestId)}>
                        {busyKey === `retry:${b.bridgeRequestId}` ? "提交中…" : "确认重试（Human Gate）"}
                      </button>
                      <button type="button" className="sf-btn" onClick={() => setRetryPreviews((prev) => { const next = { ...prev }; delete next[b.bridgeRequestId]; return next; })}>取消</button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
