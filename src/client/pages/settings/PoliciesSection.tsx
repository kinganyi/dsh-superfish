/**
 * 设置 · 权限模拟测试与授权规则
 * (`src/client/pages/settings/PoliciesSection.tsx`).
 */
import { useState, type ReactNode } from "react";
import { fetchSuperfish, jsonRequestInit, type PolicyDto } from "../../api.ts";
import { Badge } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/ui/SfSelect.tsx";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfInput } from "../../components/ui/SfInput.tsx";
import {
  CAPABILITY_ZH,
  EFFECT_ZH,
  labelAuditReason,
  labelCapability,
  labelScope,
  labelSubject,
  POLICY_LAYER_ZH,
  SUBJECT_KIND_ZH,
} from "../../i18n-labels.ts";

const ACTOR_KIND_OPTIONS: readonly SfSelectOption<"bot" | "worker" | "panel" | "human">[] = (
  ["bot", "worker", "panel", "human"] as const
).map((value) => ({ value, label: SUBJECT_KIND_ZH[value] ?? value }));

const SUBJECT_KIND_OPTIONS: readonly SfSelectOption<"bot" | "worker" | "panel" | "plugin">[] = (
  ["bot", "worker", "panel", "plugin"] as const
).map((value) => ({ value, label: SUBJECT_KIND_ZH[value] ?? value }));

const EFFECT_OPTIONS: readonly SfSelectOption<"allow" | "deny">[] = [
  { value: "allow", label: EFFECT_ZH.allow! },
  { value: "deny", label: EFFECT_ZH.deny!, hint: "优先级最高" },
];

const CAPABILITY_OPTIONS: readonly SfSelectOption[] = [
  { value: "project.root.bind", label: CAPABILITY_ZH["project.root.bind"]!, hint: "允许项目经理或负责人自动绑定项目目录" },
  { value: "project.write", label: CAPABILITY_ZH["project.write"]! },
  { value: "project.read", label: CAPABILITY_ZH["project.read"]! },
  { value: "executor.dispatch", label: CAPABILITY_ZH["executor.dispatch"]! },
  { value: "executor.outbound", label: CAPABILITY_ZH["executor.outbound"]! },
  { value: "channel.send", label: CAPABILITY_ZH["channel.send"]! },
  { value: "memory.forget", label: CAPABILITY_ZH["memory.forget"]! },
  { value: "outcome.read", label: CAPABILITY_ZH["outcome.read"]! },
];

const LIBRARY_OPTIONS = ["credential.read", "credential.write", "library.read", "library.write"]
  .map(value => ({ value, label: CAPABILITY_ZH[value]!, hint: "只在此处设置拒绝规则，授权在项目资料中管理。" }));

export interface PoliciesSectionProps {
  readonly policies: readonly PolicyDto[];
  readonly showTechIds: boolean;
  readonly onShowTechIdsChange: (next: boolean) => void;
  readonly onReload: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function PoliciesSection(props: PoliciesSectionProps): ReactNode {
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [testActorKind, setTestActorKind] = useState<"human" | "bot" | "worker" | "panel">("bot");
  const [testActorId, setTestActorId] = useState("示例成员");
  const [testCap, setTestCap] = useState("executor.outbound");
  const [testResult, setTestResult] = useState<{
    readonly allowed: boolean;
    readonly layer: string;
    readonly reason: string;
  } | null>(null);

  const [polSubjectKind, setPolSubjectKind] = useState<"bot" | "worker" | "panel" | "plugin">("bot");
  const [polSubjectId, setPolSubjectId] = useState("*");
  const [polCap, setPolCap] = useState("project.root.bind");
  const [polEffect, setPolEffect] = useState<"allow" | "deny">("allow");
  const libraryRule = LIBRARY_OPTIONS.some(option => option.value === polCap);
  const [polReason, setPolReason] = useState("");

  const evaluatePolicyTest = async (): Promise<void> => {
    setBusyKey("evalPol");
    props.onError(null);
    const res = await fetchSuperfish<{ readonly allowed: boolean; readonly layer: string; readonly reason: string }>(
      "/policies/evaluate",
      jsonRequestInit({
        actorKind: testActorKind,
        actorId: testActorId,
        capability: testCap,
        scopeKind: "global",
        scopeId: "*",
        writeAudit: true,
      }),
    );
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    setTestResult(res.data);
    await props.onReload();
  };

  const addPolicy = async (): Promise<void> => {
    if (!polSubjectId.trim() || !polCap.trim()) return;
    setBusyKey("addPol");
    props.onError(null);
    const res = await fetchSuperfish(
      "/policies",
      jsonRequestInit({
        subjectKind: polSubjectKind,
        subjectId: polSubjectId.trim(),
        capability: polCap.trim(),
        scopeKind: "global",
        scopeId: "*",
        effect: libraryRule ? "deny" : polEffect,
        reason: polReason.trim() || "设置页手动授权",
        actor: "owner",
      }),
    );
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    setPolReason("");
    props.onNotice("授权规则已添加。");
    await props.onReload();
  };

  const revokePolicy = async (policyId: string): Promise<void> => {
    setBusyKey(`rev:${policyId}`);
    props.onError(null);
    const res = await fetchSuperfish(
      `/policies/${encodeURIComponent(policyId)}/revoke`,
      jsonRequestInit({ reason: "owner_revoked_from_settings", actor: "owner" }),
    );
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    props.onNotice("规则已吊销。");
    await props.onReload();
  };

  return (
    <>
      <div data-setting-anchor="sec-simulate" className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <div>
            <strong style={{ fontSize: "var(--sf-font-title, 18px)" }}>权限模拟测试</strong>
            <div style={{ fontSize: "var(--sf-font-body, 15px)", lineHeight: "var(--sf-leading-body, 22px)", color: "var(--sf-ink-2)" }}>
              模拟指定对象执行某项操作时，当前规则是否放行。
            </div>
          </div>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={props.showTechIds}
              onChange={(e) => props.onShowTechIdsChange(e.target.checked)}
            />
            显示技术 ID
          </label>
        </div>

        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
          <SfSelect
            ariaLabel="发起方身份类型"
            value={testActorKind}
            options={ACTOR_KIND_OPTIONS}
            onChange={setTestActorKind}
            style={{ minWidth: 145 }}
          />
          <SfInput
            style={{ width: 150 }}
            value={testActorId}
            onChange={(e) => setTestActorId(e.target.value)}
            placeholder="成员名称或标识"
          />
          <SfSelect
            ariaLabel="要校验的操作权限"
            value={testCap}
            options={CAPABILITY_OPTIONS}
            onChange={setTestCap}
            style={{ flex: 1, minWidth: 210 }}
          />
          <SfButton
            variant="primary"
            loading={busyKey === "evalPol"}
            disabled={busyKey === "evalPol"}
            onClick={() => void evaluatePolicyTest()}
          >
            开始测试
          </SfButton>
        </div>
        {testResult && (
          <div
            style={{
              padding: "8px 12px",
              borderRadius: 8,
              background: testResult.allowed ? "var(--sf-ok-soft)" : "var(--sf-danger-soft)",
              border: `1px solid ${testResult.allowed ? "var(--sf-ok-border)" : "var(--sf-danger-border)"}`,
              fontSize: "var(--sf-font-body, 15px)",
              lineHeight: "var(--sf-leading-body, 22px)",
            }}
          >
            <strong>{testResult.allowed ? "允许" : "拒绝"}</strong> ·{" "}
            {POLICY_LAYER_ZH[testResult.layer] ?? testResult.layer}：{testResult.reason}
          </div>
        )}
      </div>

      <div data-sf-cap="bot.policy.edit" data-setting-anchor="sec-policies" className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <strong style={{ fontSize: "var(--sf-font-title, 18px)" }}>授权规则（{props.policies.length} 条）</strong>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <SfSelect
            ariaLabel="授权对象类型"
            value={polSubjectKind}
            options={SUBJECT_KIND_OPTIONS}
            onChange={value => {
              setPolSubjectKind(value);
              if (value !== "bot" && libraryRule) setPolCap("project.read");
            }}
            style={{ minWidth: 138 }}
          />
          <SfInput
            style={{ width: 115 }}
            value={polSubjectId}
            onChange={(e) => setPolSubjectId(e.target.value)}
            placeholder="授权对象或 *"
          />
          <SfSelect
            ariaLabel="操作权限"
            value={polCap}
            options={polSubjectKind === "bot" ? [...CAPABILITY_OPTIONS, ...LIBRARY_OPTIONS] : CAPABILITY_OPTIONS}
            onChange={setPolCap}
            style={{ minWidth: 195 }}
          />
          <SfSelect
            ariaLabel="允许或拒绝"
            value={libraryRule ? "deny" : polEffect}
            options={libraryRule ? EFFECT_OPTIONS.filter(o => o.value === "deny") : EFFECT_OPTIONS}
            onChange={setPolEffect}
            style={{ minWidth: 110 }}
          />
          <SfInput
            style={{ flex: 1, minWidth: 120 }}
            value={polReason}
            onChange={(e) => setPolReason(e.target.value)}
            placeholder="备注原因（选填）"
          />
          <SfButton data-sf-cap="policies.manage"
            variant="primary"
            loading={busyKey === "addPol"}
            disabled={busyKey === "addPol"}
            onClick={() => void addPolicy()}
          >
            添加规则
          </SfButton>
        </div>

        {libraryRule && <p>拒绝规则优先于项目授权；指定会话或共享请在项目资料中设置。</p>}
        <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 240 }}>
          {props.policies.map((p) => (
            <div
              key={p.policyId}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8,
                padding: "8px 12px",
                borderRadius: 8,
                background: "var(--sf-surface-subtle)",
                border: "1px solid var(--sf-border)",
                opacity: p.revokedAt ? 0.55 : 1,
                fontSize: "var(--sf-font-body, 15px)",
                lineHeight: "var(--sf-leading-body, 22px)",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <Badge tone={p.effect === "allow" ? "ok" : "danger"}>{EFFECT_ZH[p.effect] ?? p.effect}</Badge>
                  <span>{labelSubject(p.subjectKind, p.subjectId)}</span>
                  <span style={{ color: "var(--sf-ink-2)" }}>执行</span>
                  <strong>{labelCapability(p.capability)}</strong>
                  <span style={{ color: "var(--sf-ink-2)" }}>（{labelScope(p.scopeKind, p.scopeId)}）</span>
                </div>
                {p.reason && (
                  <span style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
                    说明：{labelAuditReason(p.reason)}
                  </span>
                )}
                {props.showTechIds && (
                  <span className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
                    {p.subjectKind}:{p.subjectId} → {p.capability} ({p.scopeKind}/{p.scopeId})
                  </span>
                )}
              </div>
              {p.revokedAt ? (
                <Badge tone="neutral">已吊销</Badge>
              ) : (
                <SfButton
                  size="sm"
                  loading={busyKey === `rev:${p.policyId}`}
                  disabled={busyKey === `rev:${p.policyId}`}
                  onClick={() => void revokePolicy(p.policyId)}
                >
                  吊销
                </SfButton>
              )}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
