/**
 * BOT 详情 · 该伙伴的能力策略（allow/deny）面板（v3.0 W4 cgap UI）
 *
 * 基于真实 `/superfish/api/policies` 规则引擎，仅过滤 subjectKind === "bot" 且
 * subjectId === 当前 BOT 的规则。添加 / 撤销走同一条 Owner 路由，成功后重新拉取列表；
 * 失败如实显示后端 error.message，绝不假成功。
 */
import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { fetchSuperfish, jsonRequestInit, type PolicyDto } from "../api.ts";

const LABEL: CSSProperties = { display: "flex", flexDirection: "column", gap: 4, fontSize: 15, fontWeight: 600, color: "var(--sf-ink-2)" };
const INPUT: CSSProperties = { fontSize: 15, boxSizing: "border-box" };
const CELL: CSSProperties = { fontSize: 15, minWidth: 0, overflowWrap: "anywhere" };
const ERROR: CSSProperties = { fontSize: 15, color: "var(--sf-danger)", lineHeight: 1.5 };
const OK: CSSProperties = { fontSize: 15, color: "var(--sf-ok)", lineHeight: 1.5 };
const BTN: CSSProperties = { fontSize: 15 };

const SCOPE_KINDS: readonly { readonly value: string; readonly label: string }[] = [
  { value: "global", label: "global（全局）" },
  { value: "project", label: "project（项目）" },
  { value: "session", label: "session（会话）" },
  { value: "stream", label: "stream（工作线）" },
  { value: "repo", label: "repo（仓库）" },
  { value: "worktree", label: "worktree（工作树）" },
  { value: "doc", label: "doc（文档）" },
  { value: "memory_scope", label: "memory_scope（记忆域）" },
  { value: "channel", label: "channel（渠道）" },
  { value: "host", label: "host（主机）" },
];

export function BotPolicyPanel(props: { readonly botId: string; readonly botName?: string }): ReactNode {
  const { botId } = props;
  const [policies, setPolicies] = useState<readonly PolicyDto[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [capability, setCapability] = useState("");
  const [effect, setEffect] = useState<"allow" | "deny">("allow");
  const [scopeKind, setScopeKind] = useState("global");
  const [scopeId, setScopeId] = useState("*");
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    const res = await fetchSuperfish<readonly PolicyDto[]>("/policies");
    setLoading(false);
    if (!res.ok) {
      setLoadError(res.message);
      return;
    }
    setPolicies(res.data);
  }, []);

  useEffect(() => {
    setPolicies(null);
    setConfirmRevokeId(null);
    setFormError(null);
    setNotice(null);
    void load();
  }, [botId, load]);

  const mine = (policies ?? []).filter((p) => p.subjectKind === "bot" && p.subjectId === botId);

  const addRule = async (): Promise<void> => {
    if (busyKey !== null) return;
    const cap = capability.trim();
    if (!cap) {
      setFormError("请填写能力标识，例如 memory.write 或 file.*");
      return;
    }
    setBusyKey("add");
    setFormError(null);
    setNotice(null);
    try {
      const res = await fetchSuperfish<unknown>(
        "/policies",
        jsonRequestInit({
          subjectKind: "bot",
          subjectId: botId,
          capability: cap,
          scopeKind,
          scopeId: scopeId.trim() || "*",
          effect,
          reason: reason.trim() || "伙伴详情页手动授权",
          actor: "owner",
        }),
      );
      if (!res.ok) {
        setFormError(res.message);
        return;
      }
      setNotice("策略规则已添加。");
      setCapability("");
      setReason("");
      await load();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const revokeRule = async (policyId: string): Promise<void> => {
    if (busyKey !== null) return;
    setBusyKey(`revoke:${policyId}`);
    setFormError(null);
    setNotice(null);
    try {
      const res = await fetchSuperfish<unknown>(
        `/policies/${encodeURIComponent(policyId)}/revoke`,
        jsonRequestInit({ reason: "owner_revoke", actor: "owner" }),
      );
      if (!res.ok) {
        setFormError(res.message);
        return;
      }
      setConfirmRevokeId(null);
      setNotice("规则已撤销。");
      await load();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section
      aria-label="该伙伴的能力策略"
      style={{
        margin: "0 var(--crew-pad) 12px",
        border: "1px solid var(--sf-border)",
        borderRadius: 8,
        padding: "10px 12px",
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <strong style={{ fontSize: 15 }}>该伙伴的能力策略（allow/deny）</strong>
        {props.botName ? <span style={{ fontSize: 15, color: "var(--sf-ink-3)" }}>{props.botName}</span> : null}
        <span style={{ fontSize: 15, color: "var(--sf-ink-3)" }}>{`${mine.length} 条`}</span>
      </div>

      {loading && policies === null ? (
        <div style={{ fontSize: 15 }}>正在读取策略规则…</div>
      ) : loadError ? (
        <div role="alert" style={ERROR}>
          读取策略规则失败：{loadError}
          <button type="button" className="sf-btn sf-btn-sm" style={{ fontSize: 15, marginLeft: 8 }} onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : mine.length === 0 ? (
        <div style={{ fontSize: 15, color: "var(--sf-ink-3)" }}>该 BOT 暂无单独的策略规则。</div>
      ) : (
        <div role="table" aria-label="该伙伴的现有能力策略" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <div role="row" style={{ display: "grid", gridTemplateColumns: "1.1fr 0.8fr 1fr 1.2fr auto", gap: 6, fontSize: 15, fontWeight: 600 }}>
            <span role="columnheader">能力</span>
            <span role="columnheader">效果</span>
            <span role="columnheader">范围</span>
            <span role="columnheader">原因</span>
            <span role="columnheader">操作</span>
          </div>
          {mine.map((p) => (
            <div
              role="row"
              key={p.policyId}
              style={{
                display: "grid",
                gridTemplateColumns: "1.1fr 0.8fr 1fr 1.2fr auto",
                gap: 6,
                alignItems: "center",
                padding: "5px 0",
                borderTop: "1px solid var(--sf-hairline)",
                opacity: p.revokedAt ? 0.6 : 1,
              }}
            >
              <span style={CELL}>{p.capability}</span>
              <span style={{ ...CELL, color: p.effect === "allow" ? "var(--sf-ok)" : "var(--sf-danger)", fontWeight: 600 }}>
                {p.effect === "allow" ? "允许 allow" : "拒绝 deny"}
              </span>
              <span style={CELL}>{`${p.scopeKind} / ${p.scopeId}`}</span>
              <span style={CELL}>{p.reason || "—"}</span>
              <span style={{ ...CELL, display: "inline-flex", gap: 5, alignItems: "center", flexWrap: "wrap" }}>
                {p.revokedAt ? (
                  <span style={{ fontSize: 15, color: "var(--sf-ink-3)" }}>已吊销</span>
                ) : confirmRevokeId === p.policyId ? (
                  <>
                    <span style={{ fontSize: 15 }}>确认撤销该规则？</span>
                    <button
                      type="button"
                      className="sf-btn sf-btn-danger sf-btn-sm"
                      style={BTN}
                      disabled={busyKey !== null}
                      onClick={() => void revokeRule(p.policyId)}
                    >
                      {busyKey === `revoke:${p.policyId}` ? "处理中…" : "确认撤销"}
                    </button>
                    <button type="button" className="sf-btn sf-btn-sm" style={BTN} onClick={() => setConfirmRevokeId(null)}>
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="sf-btn sf-btn-sm"
                    style={BTN}
                    disabled={busyKey !== null}
                    onClick={() => setConfirmRevokeId(p.policyId)}
                  >
                    撤销
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
      )}

      {formError && <div role="alert" style={ERROR}>{formError}</div>}
      {notice && <div role="status" style={OK}>{notice}</div>}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
        <label style={{ ...LABEL, flex: "1 1 160px" }}>
          能力标识
          <input
            aria-label="能力标识"
            className="sf-input"
            style={{ ...INPUT, width: "100%" }}
            value={capability}
            placeholder="如 memory.write / file.*"
            onChange={(e) => setCapability(e.target.value)}
          />
        </label>
        <label style={{ ...LABEL, flex: "0 0 110px" }}>
          效果
          <select aria-label="效果" className="sf-input" style={{ ...INPUT, width: "100%" }} value={effect} onChange={(e) => setEffect(e.target.value === "deny" ? "deny" : "allow")}>
            <option value="allow">allow 允许</option>
            <option value="deny">deny 拒绝</option>
          </select>
        </label>
        <label style={{ ...LABEL, flex: "0 0 150px" }}>
          范围类型
          <select aria-label="范围类型" className="sf-input" style={{ ...INPUT, width: "100%" }} value={scopeKind} onChange={(e) => setScopeKind(e.target.value)}>
            {SCOPE_KINDS.map((s) => (
              <option key={s.value} value={s.value}>{s.label}</option>
            ))}
          </select>
        </label>
        <label style={{ ...LABEL, flex: "0 1 110px" }}>
          范围 ID
          <input aria-label="范围 ID" className="sf-input" style={{ ...INPUT, width: "100%" }} value={scopeId} onChange={(e) => setScopeId(e.target.value)} />
        </label>
        <label style={{ ...LABEL, flex: "1 1 140px" }}>
          原因
          <input aria-label="原因" className="sf-input" style={{ ...INPUT, width: "100%" }} value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
        <button
          type="button"
          className="sf-btn sf-btn-primary"
          style={BTN}
          data-sf-cap="bot.policy.edit"
          disabled={busyKey !== null}
          onClick={() => void addRule()}
        >
          {busyKey === "add" ? "处理中…" : "添加策略规则"}
        </button>
      </div>
      {loading && policies !== null ? <div style={{ fontSize: 15 }}>正在刷新策略规则…</div> : null}
    </section>
  );
}
