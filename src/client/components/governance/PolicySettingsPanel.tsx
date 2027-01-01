/**
 * Settings permission-policy panel (`PolicySettingsPanel`).
 *
 * `BotPolicyPanel` requires a concrete `botId` and is fully writable, so it is never
 * mounted bare here. This wrapper has two honest modes:
 * - no `botId`: the global policy view, reusing the single-source `PoliciesSection`
 *   (`pages/settings/PoliciesSection.tsx`) fed by real `GET /policies` data;
 * - with `botId`: a read-only summary of that partner's effective bot policies, with a
 *   "去设置修改权限" shortcut to `settings → security`.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { fetchSuperfish, type PolicyDto } from "../../api.ts";
import { EFFECT_ZH, labelAuditReason, labelCapability, labelScope } from "../../i18n-labels.ts";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import { PoliciesSection } from "../../pages/settings/PoliciesSection.tsx";
import { Feedback, useFeedback } from "../Feedback.tsx";
import { Badge, ErrorBanner } from "../Primitives.tsx";
import { GOVERNANCE_STYLES } from "./styles.ts";

export interface PolicySettingsPanelProps {
  readonly className?: string;
  readonly botId?: string;
}

type PolicyRow = PolicyDto & { readonly expiresAt?: string | null };

function isPolicyUnexpired(policy: PolicyRow, nowMs: number): boolean {
  if (policy.expiresAt === undefined || policy.expiresAt === null) return true;
  const expiresMs = typeof policy.expiresAt === "string" ? Date.parse(policy.expiresAt) : Number.NaN;
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

export function PolicySettingsPanel(props: PolicySettingsPanelProps): ReactNode {
  const botId = typeof props.botId === "string" && props.botId.trim() !== "" ? props.botId.trim() : null;
  const navigator = useSuperfishNavigator();
  const [policies, setPolicies] = useState<readonly PolicyRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const { notice, setNotice, error, setError } = useFeedback();
  const [showTechIds, setShowTechIds] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const res = await fetchSuperfish<readonly PolicyRow[]>("/policies");
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setPolicies(Array.isArray(res.data) ? res.data : []);
      setError(null);
    } catch (err) {
      setError({
        code: "POLICY_LOAD_FAILED",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setPolicies(null);
    setNotice(null);
    setError(null);
    void load();
  }, [load, botId, reloadNonce]);

  const retry = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const rootClass = ["sf-gov-policy", props.className ?? ""].filter(Boolean).join(" ");

  if (botId !== null) {
    const nowMs = Date.now();
    const mine = (policies ?? []).filter(
      (policy) =>
        policy.subjectKind === "bot"
        && policy.subjectId === botId
        && !policy.revokedAt
        && isPolicyUnexpired(policy, nowMs),
    );
    return (
      <div
        id="bot-policy-panel"
        data-setting-anchor="bot-policy-panel"
        className={rootClass}
        data-sf-governance="policy"
        data-mode="bot-summary"
      >
        <style>{GOVERNANCE_STYLES}</style>
        <header className="sf-gov-head">
          <h3>权限摘要（只读）</h3>
          <p>这里只展示这位伙伴当前生效的授权规则；修改请前往设置。</p>
        </header>
        {error && (
          <ErrorBanner
            code={error.code}
            message={`${error.message}（${error.code}）`}
            onRetry={retry}
            onDismiss={() => setError(null)}
          />
        )}
        {loading && policies === null && !error && (
          <div className="sf-gov-status" role="status">正在读取权限规则…</div>
        )}
        {policies !== null && !error && (
          mine.length === 0 ? (
            <p className="sf-gov-empty">这位伙伴当前没有生效的权限规则。</p>
          ) : (
            <div className="sf-gov-summary" role="list" aria-label="伙伴权限规则">
              {mine.map((policy) => (
                <div className="sf-gov-row" role="listitem" key={policy.policyId}>
                  <Badge tone={policy.effect === "allow" ? "ok" : "danger"}>
                    {EFFECT_ZH[policy.effect] ?? policy.effect}
                  </Badge>
                  <div className="sf-gov-row-main">
                    <span className="sf-gov-row-title">{labelCapability(policy.capability)}</span>
                    <span className="sf-gov-row-meta">范围：{labelScope(policy.scopeKind, policy.scopeId)}</span>
                    {policy.reason ? (
                      <span className="sf-gov-row-meta">说明：{labelAuditReason(policy.reason)}</span>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )
        )}
        <div className="sf-gov-actions">
          <button
            type="button"
            className="sf-gov-btn"
            onClick={() => navigator.navigate({ type: "settings", section: "security", anchor: "bot-policy-panel" })}
          >
            去设置修改权限
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      id="bot-policy-panel"
      data-setting-anchor="bot-policy-panel"
      className={rootClass}
      data-sf-governance="policy"
      data-mode="global"
    >
      <style>{GOVERNANCE_STYLES}</style>
      <header className="sf-gov-head">
        <h3>权限策略与授权规则</h3>
        <p>管理全站授权规则，并可模拟一次权限判定。规则修改会直接写入本机策略表。</p>
      </header>
      {notice && (
        <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />
      )}
      {error && (
        <ErrorBanner
          code={error.code}
          message={`${error.message}${error.code ? `（${error.code}）` : ""}`}
          onRetry={() => {
            setError(null);
            void load();
          }}
          onDismiss={() => setError(null)}
        />
      )}
      {loading && policies === null && !error && (
        <div className="sf-gov-status" role="status">正在读取权限策略…</div>
      )}
      {policies !== null && (
        <PoliciesSection
          policies={policies}
          showTechIds={showTechIds}
          onShowTechIdsChange={setShowTechIds}
          onReload={load}
          onError={setError}
          onNotice={setNotice}
        />
      )}
    </div>
  );
}
