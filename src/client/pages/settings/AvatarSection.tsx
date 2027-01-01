/**
 * 设置 · 执行器与外发 · 远端分身最小状态面板（复用既有设置页、无新控制台）。
 * 只读展示 endpoint/job/待本地协作/待汇报；所有变更走既有 owner 鉴权 + Human Gate API。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { fetchSuperfish, jsonRequestInit } from "../../api.ts";
import { Badge } from "../../components/Primitives.tsx";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfTextarea } from "../../components/ui/SfTextarea.tsx";

interface AvatarEndpointDisplayDto {
  readonly projectName: string;
  readonly botName: string;
  readonly membershipTitle: string;
  readonly membershipRole: string;
  readonly nodeName: string;
}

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
    readonly display?: AvatarEndpointDisplayDto;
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
  idle: "空闲", running: "正在处理", waiting_local: "等你协助", paused: "已暂停",
  offline: "离线", error: "需要处理", retired: "已退役", disabled: "未启用",
};

const ROLE_LABEL: Readonly<Record<string, string>> = {
  pm: "项目经理", leader: "负责人", worker: "执行成员", reviewer: "评审", observer: "观察员",
};

const JOB_STATUS_LABEL: Readonly<Record<string, string>> = {
  queued: "排队中", dispatched: "正在派出", running: "正在处理", finalizing: "正在整理结果",
  needs_local: "等你补充信息", completed: "已完成", failed: "未完成", cancelled: "已取消",
  indeterminate: "结果待确认",
};

type AvatarDisplayLabels = AvatarEndpointDisplayDto;

function endpointDisplay(ep: AvatarEndpointSummaryDto, display?: AvatarEndpointDisplayDto): AvatarDisplayLabels {
  return display ?? {
    projectName: "", botName: "", membershipTitle: "",
    membershipRole: "", nodeName: "",
  };
}

function endpointHeading(display: AvatarDisplayLabels): string {
  const project = display.projectName.trim();
  const bot = display.botName.trim();
  const role = (display.membershipTitle || ROLE_LABEL[display.membershipRole] || display.membershipRole || "").trim();
  const parts = [project, bot && role ? `${bot}（${role}）` : (bot || role)].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "未命名岗位";
}

function formatLocalTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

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

  // For a member the owner already placed on a remote station, turning on "continuous remote
  // conversation" is just an upgrade of that existing execution seat — never a new member/node
  // binding or an extra avatar-use authorization step.
  const enablePersistentFor = async (membershipId: string, nodeId: string): Promise<void> => {
    setBusyKey(`persist:${membershipId}`);
    props.onError(null);
    props.onNotice(null);
    const res = await fetchSuperfish<{ readonly endpoint: AvatarEndpointSummaryDto }>("/avatars/endpoints", {
      ...jsonRequestInit({ membershipId, nodeId, provision: true }),
      timeoutMs: 180_000,
    });
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    props.onNotice("已为这个远端驻点岗位开启持续对话，它会记住之前的上下文。");
    await load();
    props.onOverviewChanged?.();
  };

  if (!data || !data.enabled) {
    return (
      <div className="sf-card" data-setting-anchor="avatar-remote" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>远端执行</strong>
        <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
          尚未启用远端持续对话。旧的本地执行器和远程一次性任务照常运行。
        </div>
      </div>
    );
  }

  const retryable = data.bridges.filter((b) => b.status === "answered" && b.resolutionKind === "deferred_resume");
  // Only seats the owner already assigned to a remote station matter here. No member/node picker:
  // the runtime location setting is the single place where that decision belongs.
  const pendingRemoteMembers = (bindOptions?.memberships ?? []).filter((m) => Boolean(m.runtimeNodeId) && !m.endpointId);
  const displayByEndpoint = new Map(data.endpoints.map((e) => [e.endpoint.endpointId, endpointDisplay(e.endpoint, e.display)] as const));
  const visibleEndpoints = data.endpoints.filter((e) => e.displayState !== "retired");
  const retiredEndpoints = data.endpoints.filter((e) => e.displayState === "retired");
  const displayForEndpoint = (ep: AvatarEndpointSummaryDto): AvatarDisplayLabels => {
    const direct = displayByEndpoint.get(ep.endpointId);
    if (direct && (direct.projectName || direct.botName || direct.nodeName)) return direct;
    // Fallback for a host process that predates enriched overview labels: the bind-options
    // payload already carries the same friendly project/bot/role/device names.
    const member = bindOptions?.memberships.find((m) => m.membershipId === ep.membershipId);
    const node = bindOptions?.nodes.find((n) => n.nodeId === ep.nodeId);
    return {
      projectName: member?.projectName ?? "",
      botName: member?.botName ?? "",
      membershipTitle: member?.title ?? "",
      membershipRole: member?.role ?? "",
      nodeName: node?.name ?? member?.runtimeNodeName ?? "",
    };
  };
  const bridgeSource = (endpointId: string): string => {
    const entry = data.endpoints.find((e) => e.endpoint.endpointId === endpointId);
    if (!entry) return "远端岗位";
    const heading = endpointHeading(displayForEndpoint(entry.endpoint));
    return heading === "未命名岗位" ? "远端岗位" : heading;
  };

  return (
    <div className="sf-card" data-setting-anchor="avatar-remote" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div>
          <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>远端执行</strong>
          <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", marginTop: 4 }}>
            这个岗位在远程电脑上继续干活，会记住之前的对话。需要你提供信息或确认结果时，会出现在下面。
            已启用 {visibleEndpoints.length} 个岗位 · 等你协助 {data.pendingBridges.length} 项 · 待你查看的结果 {data.pendingInboxCount} 项
          </div>
        </div>
        <SfButton type="button"  onClick={() => void load()}>刷新状态</SfButton>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 12, borderRadius: 8, border: "1px dashed var(--sf-border)" }}>
        <div>
          <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>设为远端驻点后，会自动沿用这里的对话</strong>
          <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", marginTop: 4 }}>
            你已经把这个岗位的运行位置设为远端驻点，它就会在那台电脑上继续工作并记住之前的上下文，不需要再在这里选择成员、绑定或额外授权。需要你提供信息或确认结果时，会出现在下面。
          </div>
        </div>
        {pendingRemoteMembers.length > 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>检测到这些岗位已设为远端驻点，但还没有开启持续对话：</div>
            {pendingRemoteMembers.map((m) => (
              <div key={m.membershipId} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", padding: "8px 12px", borderRadius: 8, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)" }}>
                <span style={{ fontSize: "var(--sf-font-body, 15px)" }}>{m.projectName} · {m.botName}（{m.title || ROLE_LABEL[m.role] || m.role}） · {m.runtimeNodeName || "远程电脑"}</span>
                <SfButton variant="primary" type="button"  disabled={busyKey !== null}
                  onClick={() => void enablePersistentFor(m.membershipId, m.runtimeNodeId!)}>
                  {busyKey === `persist:${m.membershipId}` ? "正在准备，大约需要半分钟…" : "开启持续对话"}
                </SfButton>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {visibleEndpoints.length === 0 && retiredEndpoints.length === 0 ? (
        <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>还没有在远端驻点运行的岗位。把某个岗位的运行位置设为远端驻点后，它会自动出现在这里。</div>
      ) : visibleEndpoints.length === 0 ? (
        <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>当前没有正在使用的远端执行岗位。已退役的记录收在下面的折叠区里。</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {visibleEndpoints.map(({ endpoint: ep, displayState, activeJob, pendingBridgeCount, pendingInboxCount }) => {
            const label = displayForEndpoint(ep);
            const heading = endpointHeading(label);
            return (
              <div key={ep.endpointId} style={{ padding: 12, borderRadius: 8, border: "1px solid var(--sf-border)", background: "var(--sf-surface-subtle)", display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>{heading}</strong>
                  <Badge tone={badgeTone(displayState)}>{STATE_LABEL[displayState] ?? "状态未知"}</Badge>
                </div>
                <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
                  所在远程电脑：{label.nodeName || "未知远程电脑"}
                  {displayState === "waiting_local" ? " · 有事情等你补充信息" : ""}
                  {pendingBridgeCount > 0 ? ` · 等你回答 ${pendingBridgeCount} 个问题` : ""}
                  {pendingInboxCount > 0 ? ` · 有 ${pendingInboxCount} 条结果待你查看` : ""}
                </div>
                <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
                  {activeJob
                    ? `${JOB_STATUS_LABEL[activeJob.status] ?? "正在处理"}：${activeJob.objectivePreview || "（没有任务摘要）"}`
                    : "现在没有在跑的任务，可以随时派活。"}
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {displayState === "paused" || displayState === "disabled" ? (
                    <SfButton variant="primary" type="button"  disabled={busyKey !== null}
                      onClick={() => void call(`enable:${ep.endpointId}`, `/avatars/endpoints/${encodeURIComponent(ep.endpointId)}/enable`, { actor: "owner" }, "检查通过，这个岗位已恢复接活。")}>
                      {busyKey === `enable:${ep.endpointId}` ? "正在检查…" : "恢复接活"}
                    </SfButton>
                  ) : null}
                  {!["retired", "paused", "disabled"].includes(displayState) ? (
                    <SfButton type="button"  disabled={busyKey !== null}
                      onClick={() => void call(`pause:${ep.endpointId}`, `/avatars/endpoints/${encodeURIComponent(ep.endpointId)}/pause`, { actor: "owner" }, "已暂停，暂时不会在远端接新任务。")}>
                      暂停
                    </SfButton>
                  ) : null}
                  {displayState !== "retired" ? (
                    <SfButton type="button"  disabled={busyKey !== null}
                      onClick={() => void call(`retire:${ep.endpointId}`, `/avatars/endpoints/${encodeURIComponent(ep.endpointId)}/retire`, { actor: "owner" }, "已关闭，这个岗位不再使用远端持续对话。")}>
                      退役
                    </SfButton>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {retiredEndpoints.length > 0 ? (
        <details style={{ padding: "8px 12px", borderRadius: 8, border: "1px solid var(--sf-border)", background: "var(--sf-surface-subtle)" }}>
          <summary style={{ cursor: "pointer", fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
            已退役记录（{retiredEndpoints.length}），点开查看
          </summary>
          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
            {retiredEndpoints.map(({ endpoint: ep }) => {
              const label = displayForEndpoint(ep);
              return (
                <div key={ep.endpointId} style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ color: "var(--sf-ink-2)" }}>{endpointHeading(label)}</span>
                  <span>已退役</span>
                  <span>原所在远程电脑：{label.nodeName || "未知远程电脑"}</span>
                </div>
              );
            })}
          </div>
        </details>
      ) : null}

      {data.pendingBridges.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>需要你协助的问题</strong>
          {data.pendingBridges.map((b) => (
            <div key={b.bridgeRequestId} style={{ padding: 12, borderRadius: 8, border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
                来自：{bridgeSource(b.endpointId)}
                {b.expiresAt ? ` · 请在 ${formatLocalTime(b.expiresAt)} 前回答` : ""}
              </div>
              <div style={{ fontSize: "var(--sf-font-body, 15px)" }}>{b.questionPreview || "（远端分身提了一个问题）"}</div>
              <SfTextarea minRows={2} maxAutoHeight={220} maxLength={4000} placeholder="把你的回答写在这里（不要填写密码等重要凭据）。提交后会接着刚才的进度继续完成。"
                value={answerText[b.bridgeRequestId] ?? ""} onChange={(e) => setAnswerText((prev) => ({ ...prev, [b.bridgeRequestId]: e.target.value }))} />
              <div>
                <SfButton variant="primary" type="button"  disabled={busyKey !== null || !(answerText[b.bridgeRequestId] ?? "").trim()}
                  onClick={() => void answer(b.bridgeRequestId)}>
                  {busyKey === `answer:${b.bridgeRequestId}` ? "正在提交…" : "提交回答并继续"}
                </SfButton>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {retryable.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>已经回答过的问题（可以让你确认后重新发送）</strong>
          {retryable.map((b) => {
            const preview = retryPreviews[b.bridgeRequestId];
            return (
              <div key={b.bridgeRequestId} style={{ padding: 12, borderRadius: 8, border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>来自：{bridgeSource(b.endpointId)}</div>
                <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>之前的回答：{b.answerPreview || "（空）"}</div>
                {!preview ? (
                  <div>
                    <SfButton type="button"  disabled={busyKey !== null}
                      onClick={() => void previewRetry(b.bridgeRequestId)}>
                      {busyKey === `retryPreview:${b.bridgeRequestId}` ? "正在检查…" : "重新发送（先检查是否仍然有效）"}
                    </SfButton>
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
                      系统已核对：当前授权和任务仍然有效，可以安全地重新发送。重新发送的回答只代表这次回答的内容，不会被当作新的授权。你可以改写回答；留空则沿用之前的回答。
                    </div>
                    <SfTextarea minRows={2} maxAutoHeight={220} maxLength={4000} placeholder="可选：修改回答内容（留空沿用之前的回答）"
                      value={retryAnswer[b.bridgeRequestId] ?? ""} onChange={(e) => setRetryAnswer((prev) => ({ ...prev, [b.bridgeRequestId]: e.target.value }))} />
                    <div style={{ display: "flex", gap: 8 }}>
                      <SfButton variant="primary" type="button"  disabled={busyKey !== null}
                        onClick={() => void confirmRetry(b.bridgeRequestId)}>
                        {busyKey === `retry:${b.bridgeRequestId}` ? "正在提交…" : "确认重新发送"}
                      </SfButton>
                      <SfButton type="button"  onClick={() => setRetryPreviews((prev) => { const next = { ...prev }; delete next[b.bridgeRequestId]; return next; })}>取消</SfButton>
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
