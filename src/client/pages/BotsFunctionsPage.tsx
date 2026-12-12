/**
 * Redesigned `BOT 与职能` (BOT × Function Binary Ontology) Console Page.
 *
 * Views:
 *   1. `BOT 编队` — BOT cards + right assembly drawer (when/expected/avoid, irreversible freeze,
 *      1-click mount/unmount functions, single-writer indicator, set flagship).
 *   2. `职能模块` — 3-state view (已上线 / 审阅中 / 草稿与熔断) + sffunction@1 / SKILL.md import/export
 *      + ordered steps + evaluation cases + circuit-breaker recovery.
 *   3. `动态委派试算` — live dynamic BOT × Function matching planner (zero hardcoded 8 roles).
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type BotDetailDto,
  type DelegationPlanDto,
  type FunctionBriefDto,
  type FunctionDetailDto,
} from "../api.ts";
import { Badge, ErrorBanner, StatusDot } from "../components/Primitives.tsx";

type SubView = "bots" | "functions" | "delegation";

const STATUS_META: Readonly<Record<string, { label: string; tone: "ok" | "warn" | "danger" | "neutral" }>> = {
  published: { label: "已上线 · DSH Skill", tone: "ok" },
  review: { label: "审阅中", tone: "warn" },
  draft: { label: "草稿", tone: "neutral" },
  blocked: { label: "已熔断", tone: "danger" },
  deprecated: { label: "已弃用", tone: "neutral" },
  retired: { label: "已退役", tone: "neutral" },
};

export function BotsFunctionsPage(props: { readonly onOverviewChanged?: () => void }): ReactNode {
  const [subView, setSubView] = useState<SubView>("bots");
  const [bots, setBots] = useState<readonly BotDetailDto[]>([]);
  const [functions, setFunctions] = useState<readonly FunctionBriefDto[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string>("");
  const [selectedFnId, setSelectedFnId] = useState<string>("");
  const [fnDetail, setFnDetail] = useState<FunctionDetailDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Create BOT form
  const [creatingBot, setCreatingBot] = useState<boolean>(false);
  const [newBotName, setNewBotName] = useState<string>("");
  const [newBotWhen, setNewBotWhen] = useState<string>("");
  const [newBotExpected, setNewBotExpected] = useState<string>("");
  const [newBotAvoid, setNewBotAvoid] = useState<string>("");

  // Edit BOT version form
  const [whenDraft, setWhenDraft] = useState<string>("");
  const [expectedDraft, setExpectedDraft] = useState<string>("");
  const [avoidDraft, setAvoidDraft] = useState<string>("");
  const [confirmFreeze, setConfirmFreeze] = useState<boolean>(false);

  // Import / Export function package
  const [importingFn, setImportingFn] = useState<boolean>(false);
  const [importRaw, setImportRaw] = useState<string>("");
  const [importPublish, setImportPublish] = useState<boolean>(false);
  const [exportedMd, setExportedMd] = useState<string | null>(null);

  // Add case form
  const [addingCase, setAddingCase] = useState<boolean>(false);
  const [caseKind, setCaseKind] = useState<"golden" | "negative">("golden");
  const [caseTitle, setCaseTitle] = useState<string>("");
  const [caseExpected, setCaseExpected] = useState<string>("");
  const [caseAvoid, setCaseAvoid] = useState<string>("");

  // Dynamic delegation planner
  const [delegationTask, setDelegationTask] = useState<string>("");
  const [delegationPlan, setDelegationPlan] = useState<DelegationPlanDto | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    const [bRes, fRes] = await Promise.all([
      fetchSuperfish<readonly BotDetailDto[]>("/bots"),
      fetchSuperfish<readonly FunctionBriefDto[]>("/functions"),
    ]);
    if (!bRes.ok) {
      setError({ code: bRes.code, message: bRes.message });
      setLoading(false);
      return;
    }
    setError(null);
    setBots(bRes.data);
    if (fRes.ok) setFunctions(fRes.data);
    setSelectedBotId((prev) =>
      prev && bRes.data.some((b) => b.botId === prev) ? prev : (bRes.data[0]?.botId ?? ""),
    );
    if (fRes.ok) {
      setSelectedFnId((prev) =>
        prev && fRes.data.some((f) => f.functionId === prev)
          ? prev
          : (fRes.data.find((f) => f.stepCount > 0)?.functionId ?? fRes.data[0]?.functionId ?? ""),
      );
    }
    setLoading(false);
  }, []);

  const loadFnDetail = useCallback(async (id: string) => {
    if (!id) {
      setFnDetail(null);
      return;
    }
    const res = await fetchSuperfish<FunctionDetailDto>(`/functions/${encodeURIComponent(id)}`);
    if (res.ok) {
      setFnDetail(res.data);
      setExportedMd(null);
      setAddingCase(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const selectedBot = useMemo(
    () => bots.find((b) => b.botId === selectedBotId) ?? null,
    [bots, selectedBotId],
  );

  useEffect(() => {
    if (!selectedBot) return;
    setWhenDraft(selectedBot.currentVersion?.whenText ?? "");
    setExpectedDraft(selectedBot.currentVersion?.expectedText ?? "");
    setAvoidDraft(selectedBot.currentVersion?.avoidText ?? "");
    setConfirmFreeze(false);
  }, [selectedBot]);

  useEffect(() => {
    if (selectedFnId) void loadFnDetail(selectedFnId);
  }, [selectedFnId, loadFnDetail]);

  const handleCreateBot = async (): Promise<void> => {
    const res = await fetchSuperfish<BotDetailDto>("/bots", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: newBotName.trim(),
        whenText: newBotWhen.trim(),
        expectedText: newBotExpected.trim(),
        avoidText: newBotAvoid.trim(),
      }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setCreatingBot(false);
    setNewBotName("");
    setNewBotWhen("");
    setNewBotExpected("");
    setNewBotAvoid("");
    setNotice(`已创建 BOT「${res.data.name}」`);
    await loadAll();
    setSelectedBotId(res.data.botId);
    props.onOverviewChanged?.();
  };

  const handleSaveBotVersion = async (): Promise<void> => {
    if (!selectedBot) return;
    const res = await fetchSuperfish<BotDetailDto>(
      `/bots/${encodeURIComponent(selectedBot.botId)}/version`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          whenText: whenDraft,
          expectedText: expectedDraft,
          avoidText: selectedBot.avoidFrozen ? undefined : avoidDraft,
        }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(`已保存 ${res.data.name} v${res.data.activeVersion}`);
    await loadAll();
  };

  const handleFreezeAvoid = async (): Promise<void> => {
    if (!selectedBot) return;
    const res = await fetchSuperfish<BotDetailDto>(
      `/bots/${encodeURIComponent(selectedBot.botId)}/freeze-avoid`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setConfirmFreeze(false);
    setNotice(`已永久冻结「${res.data.name}」的红线（avoid）`);
    await loadAll();
  };

  const handleSetFlagship = async (): Promise<void> => {
    if (!selectedBot) return;
    const res = await fetchSuperfish<BotDetailDto>(
      `/bots/${encodeURIComponent(selectedBot.botId)}/flagship`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    if (res.ok) {
      setNotice(`已将「${res.data.name}」设为默认旗舰主脑`);
      await loadAll();
      props.onOverviewChanged?.();
    }
  };

  const handleToggleMount = async (fnId: string, mounted: boolean): Promise<void> => {
    if (!selectedBot) return;
    const res = await fetchSuperfish(
      `/bots/${encodeURIComponent(selectedBot.botId)}/functions/${encodeURIComponent(fnId)}/mount`,
      {
        method: mounted ? "DELETE" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ note: "panel_toggle" }),
      },
    );
    if (res.ok) {
      await loadAll();
      if (selectedFnId === fnId) await loadFnDetail(fnId);
    }
  };

  const handleImportPackage = async (): Promise<void> => {
    const res = await fetchSuperfish<FunctionDetailDto>("/functions/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ raw: importRaw, publish: importPublish }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setImportingFn(false);
    setImportRaw("");
    setNotice(`已导入职能「${res.data.name}」（skill:${res.data.slug}，v${res.data.revision}）`);
    await loadAll();
    setSelectedFnId(res.data.functionId);
    await loadFnDetail(res.data.functionId);
    props.onOverviewChanged?.();
  };

  const handleExportPackage = async (): Promise<void> => {
    if (!fnDetail) return;
    const res = await fetchSuperfish<{ readonly markdown: string }>(
      `/functions/${encodeURIComponent(fnDetail.functionId)}/export`,
    );
    if (res.ok) setExportedMd(res.data.markdown);
  };

  const handleFnStatus = async (status: "draft" | "review" | "published"): Promise<void> => {
    if (!fnDetail) return;
    const res = await fetchSuperfish<FunctionDetailDto>(
      `/functions/${encodeURIComponent(fnDetail.functionId)}/status`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status, reason: "owner_console_transition" }),
      },
    );
    if (res.ok) {
      setNotice(`职能「${res.data.name}」状态已更新为 ${STATUS_META[status]?.label ?? status}`);
      await loadAll();
      await loadFnDetail(fnDetail.functionId);
    }
  };

  const handleAddCase = async (): Promise<void> => {
    if (!fnDetail || !caseTitle.trim()) return;
    const res = await fetchSuperfish(
      `/functions/${encodeURIComponent(fnDetail.functionId)}/cases`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: caseKind,
          sourceKind: "manual",
          title: caseTitle.trim(),
          expectedBehavior: caseExpected.trim(),
          avoidBehavior: caseAvoid.trim(),
        }),
      },
    );
    if (res.ok) {
      setAddingCase(false);
      setCaseTitle("");
      setCaseExpected("");
      setCaseAvoid("");
      await loadAll();
      await loadFnDetail(fnDetail.functionId);
    }
  };

  const handlePlanDelegation = async (): Promise<void> => {
    if (!delegationTask.trim()) return;
    const res = await fetchSuperfish<DelegationPlanDto>("/delegation/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskSummary: delegationTask.trim() }),
    });
    if (res.ok) setDelegationPlan(res.data);
  };

  const fnGroups = useMemo(() => {
    const published = functions.filter((f) => f.status === "published");
    const review = functions.filter((f) => f.status === "review");
    const other = functions.filter((f) => f.status !== "published" && f.status !== "review");
    return { published, review, other };
  }, [functions]);

  const mountedSet = useMemo(
    () => new Set((selectedBot?.mountedFunctions ?? []).map((f) => f.functionId)),
    [selectedBot],
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void loadAll()} />}
      {notice && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: 8,
            background: "var(--sf-ok-soft)",
            border: "1px solid var(--sf-ok-border)",
            color: "var(--sf-ok)",
            fontSize: 12.5,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>{notice}</span>
          <button type="button" className="sf-btn" onClick={() => setNotice(null)}>关闭</button>
        </div>
      )}

      {/* Top sub-view switcher */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div className="sf-tabs">
          <button type="button" className="sf-tab" aria-selected={subView === "bots"} onClick={() => setSubView("bots")}>
            BOT 编队 ({bots.length})
          </button>
          <button type="button" className="sf-tab" aria-selected={subView === "functions"} onClick={() => setSubView("functions")}>
            职能模块 ({functions.length})
          </button>
          <button type="button" className="sf-tab" aria-selected={subView === "delegation"} onClick={() => setSubView("delegation")}>
            动态委派试算
          </button>
        </div>

        <div style={{ display: "flex", gap: 8 }}>
          {subView === "bots" && (
            <button type="button" className="sf-btn sf-btn-primary" onClick={() => setCreatingBot((v) => !v)}>
              {creatingBot ? "取消新建" : "+ 新建 BOT"}
            </button>
          )}
          {subView === "functions" && (
            <button type="button" className="sf-btn sf-btn-primary" onClick={() => setImportingFn((v) => !v)}>
              {importingFn ? "取消导入" : "导入 sffunction@1 / SKILL.md"}
            </button>
          )}
        </div>
      </div>

      {/* ── SubView 1: BOTs & Assembly Drawer ──────────────────────────────── */}
      {subView === "bots" && (
        <>
          {creatingBot && (
            <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <strong>创建新 BOT</strong>
              <div className="sf-grid-2">
                <input className="sf-input" placeholder="BOT 名称（如 架构审阅官）" value={newBotName} onChange={(e) => setNewBotName(e.target.value)} />
                <input className="sf-input" placeholder="何时启用（when）" value={newBotWhen} onChange={(e) => setNewBotWhen(e.target.value)} />
                <input className="sf-input" placeholder="期望表现（expected）" value={newBotExpected} onChange={(e) => setNewBotExpected(e.target.value)} />
                <input className="sf-input" placeholder="红线禁忌（avoid）" value={newBotAvoid} onChange={(e) => setNewBotAvoid(e.target.value)} />
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="button" className="sf-btn sf-btn-primary" disabled={!newBotName.trim()} onClick={() => void handleCreateBot()}>
                  确认创建
                </button>
              </div>
            </div>
          )}

          <div className="sf-split">
            <aside className="sf-card" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 4 }}>
              {loading ? (
                <div style={{ padding: 12, color: "var(--sf-ink-3)" }}>加载 BOT 列表…</div>
              ) : (
                bots.map((b) => (
                  <button
                    key={b.botId}
                    type="button"
                    className="sf-list-item"
                    data-active={b.botId === selectedBotId}
                    onClick={() => setSelectedBotId(b.botId)}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <strong style={{ fontSize: 13.5 }}>{b.name}</strong>
                      <div style={{ display: "flex", gap: 4 }}>
                        {b.isFlagship && <Badge tone="accent">默认主脑</Badge>}
                        {b.avoidFrozen && <Badge tone="warn">红线冻结</Badge>}
                      </div>
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)", display: "flex", justifyContent: "space-between" }}>
                      <span>已挂 {b.mountedFunctions.length} 项职能</span>
                      <span>{b.activeWriter ? "单写者占用" : `v${b.activeVersion}`}</span>
                    </div>
                  </button>
                ))
              )}
            </aside>

            {selectedBot && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <h3 style={{ margin: 0, fontSize: 17 }}>{selectedBot.name}</h3>
                        <Badge tone="neutral">v{selectedBot.activeVersion}</Badge>
                        {selectedBot.isFlagship && <Badge tone="accent">默认旗舰主脑</Badge>}
                        {selectedBot.avoidFrozen && <Badge tone="warn">红线已永久冻结</Badge>}
                      </div>
                      <div className="sf-mono" style={{ color: "var(--sf-ink-3)", marginTop: 2 }}>
                        {selectedBot.botId} {selectedBot.memoryScope ? `· 隔离域 ${selectedBot.memoryScope}` : ""}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      {!selectedBot.isFlagship && (
                        <button type="button" className="sf-btn" onClick={() => void handleSetFlagship()}>
                          设为默认主脑
                        </button>
                      )}
                      <button type="button" className="sf-btn sf-btn-primary" onClick={() => void handleSaveBotVersion()}>
                        保存新版本
                      </button>
                    </div>
                  </div>

                  {selectedBot.activeWriter && (
                    <div
                      style={{
                        padding: "8px 11px",
                        borderRadius: 8,
                        background: "var(--sf-accent-soft)",
                        border: "1px solid var(--sf-accent-border)",
                        fontSize: 12.5,
                      }}
                    >
                      当前活跃单写者会话：<span className="sf-mono">{selectedBot.activeWriter.hostSessionId || selectedBot.activeWriter.sessionUid}</span>
                    </div>
                  )}

                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--sf-ink-2)" }}>何时启用（when）</span>
                      <textarea className="sf-textarea" rows={2} value={whenDraft} onChange={(e) => setWhenDraft(e.target.value)} />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--sf-ink-2)" }}>期望产出与风格（expected）</span>
                      <textarea className="sf-textarea" rows={2} value={expectedDraft} onChange={(e) => setExpectedDraft(e.target.value)} />
                    </label>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                          绝不能做（avoid 红线）{selectedBot.avoidFrozen ? " · 已数据库级锁定" : ""}
                        </span>
                        {!selectedBot.avoidFrozen && (
                          confirmFreeze ? (
                            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                              <span style={{ fontSize: 12, color: "var(--sf-danger)" }}>冻结后不可逆，确认？</span>
                              <button type="button" className="sf-btn" onClick={() => void handleFreezeAvoid()}>确认永久冻结</button>
                              <button type="button" className="sf-btn" onClick={() => setConfirmFreeze(false)}>取消</button>
                            </div>
                          ) : (
                            <button type="button" className="sf-btn" onClick={() => setConfirmFreeze(true)}>
                              冻结红线（不可逆）
                            </button>
                          )
                        )}
                      </div>
                      <textarea
                        className="sf-textarea"
                        rows={2}
                        disabled={selectedBot.avoidFrozen}
                        value={avoidDraft}
                        onChange={(e) => setAvoidDraft(e.target.value)}
                      />
                    </div>
                  </div>
                </section>

                {/* Function Mounting Matrix */}
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong style={{ fontSize: 14 }}>装配职能（BOT × 职能）</strong>
                    <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>挂载变更会实时同步至 DSH Skills 目录</span>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {functions.map((f) => {
                      const mounted = mountedSet.has(f.functionId);
                      const meta = STATUS_META[f.status] ?? { label: f.status, tone: "neutral" as const };
                      return (
                        <div
                          key={f.functionId}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: 10,
                            padding: "8px 11px",
                            borderRadius: 8,
                            background: mounted ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
                            border: `1px solid ${mounted ? "var(--sf-accent-border)" : "var(--sf-border)"}`,
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <strong style={{ fontSize: 13 }}>{f.name}</strong>
                              <span className="sf-mono" style={{ color: "var(--sf-ink-3)" }}>{f.slug}</span>
                              <Badge tone={meta.tone}>{meta.label}</Badge>
                            </div>
                            <div style={{ fontSize: 12, color: "var(--sf-ink-2)", marginTop: 2 }}>{f.summary}</div>
                          </div>
                          <button
                            type="button"
                            className={`sf-btn ${mounted ? "" : "sf-btn-primary"}`}
                            onClick={() => void handleToggleMount(f.functionId, mounted)}
                          >
                            {mounted ? "卸载" : "挂载"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>
              </div>
            )}
          </div>
        </>
      )}

      {/* ── SubView 2: Functions 3-State View & sffunction@1 ───────────────── */}
      {subView === "functions" && (
        <>
          {importingFn && (
            <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <strong>导入 `sffunction@1` 或标准 DSH `SKILL.md`</strong>
              <textarea
                className="sf-textarea"
                rows={7}
                placeholder={"---\nname: dsh-super-pm\ndescription: 超级产品经理职能\n---\n\n# 工作规范\n..."}
                value={importRaw}
                onChange={(e) => setImportRaw(e.target.value)}
              />
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                  <input type="checkbox" checked={importPublish} onChange={(e) => setImportPublish(e.target.checked)} />
                  导入后立即上线并注册为 DSH Skill
                </label>
                <button type="button" className="sf-btn sf-btn-primary" disabled={!importRaw.trim()} onClick={() => void handleImportPackage()}>
                  执行导入
                </button>
              </div>
            </div>
          )}

          <div className="sf-split">
            <aside className="sf-card" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 10 }}>
              {[
                { label: `已上线 (${fnGroups.published.length})`, items: fnGroups.published },
                { label: `审阅中 (${fnGroups.review.length})`, items: fnGroups.review },
                { label: `草稿与熔断 (${fnGroups.other.length})`, items: fnGroups.other },
              ].map((g) => (
                <div key={g.label} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 650, color: "var(--sf-ink-3)", padding: "2px 6px" }}>
                    {g.label}
                  </div>
                  {g.items.map((f) => (
                    <button
                      key={f.functionId}
                      type="button"
                      className="sf-list-item"
                      data-active={f.functionId === selectedFnId}
                      onClick={() => setSelectedFnId(f.functionId)}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                        <strong style={{ fontSize: 13 }}>{f.name}</strong>
                        <Badge tone="neutral">{f.level}</Badge>
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)", display: "flex", justifyContent: "space-between" }}>
                        <span className="sf-mono">{f.slug}</span>
                        <span>{f.stepCount > 0 ? `${f.stepCount} 步` : `v${f.revision}`}</span>
                      </div>
                    </button>
                  ))}
                </div>
              ))}
            </aside>

            {fnDetail && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, flexWrap: "wrap" }}>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <h3 style={{ margin: 0, fontSize: 17 }}>{fnDetail.name}</h3>
                        <Badge tone={(STATUS_META[fnDetail.status]?.tone ?? "neutral")}>
                          {STATUS_META[fnDetail.status]?.label ?? fnDetail.status}
                        </Badge>
                        <Badge tone="neutral">{fnDetail.level} · v{fnDetail.revision}</Badge>
                      </div>
                      <div className="sf-mono" style={{ color: "var(--sf-ink-3)", marginTop: 2 }}>
                        skill:{fnDetail.slug} · {fnDetail.functionId}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {fnDetail.status !== "published" && (
                        <button type="button" className="sf-btn sf-btn-primary" onClick={() => void handleFnStatus("published")}>
                          {fnDetail.status === "blocked" ? "解除熔断并上线" : "发布上线"}
                        </button>
                      )}
                      {fnDetail.status === "published" && (
                        <button type="button" className="sf-btn" onClick={() => void handleFnStatus("review")}>
                          退回审阅
                        </button>
                      )}
                      <button type="button" className="sf-btn" onClick={() => void handleExportPackage()}>
                        导出 sffunction@1
                      </button>
                    </div>
                  </div>

                  <p style={{ margin: 0, fontSize: 13.5, color: "var(--sf-ink-2)" }}>{fnDetail.summary}</p>

                  {fnDetail.blockedReason && (
                    <div
                      role="alert"
                      style={{
                        padding: "9px 12px",
                        borderRadius: 8,
                        background: "var(--sf-danger-soft)",
                        border: "1px solid var(--sf-danger-border)",
                        color: "var(--sf-danger)",
                        fontSize: 12.5,
                      }}
                    >
                      熔断原因：{fnDetail.blockedReason}
                    </div>
                  )}

                  {(fnDetail.covers.length > 0 || fnDetail.doesNotCover.length > 0) && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {fnDetail.covers.map((c) => <Badge key={c} tone="ok">覆盖：{c}</Badge>)}
                      {fnDetail.doesNotCover.map((c) => <Badge key={c} tone="neutral">不管：{c}</Badge>)}
                    </div>
                  )}

                  {exportedMd && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <strong style={{ fontSize: 12.5 }}>导出包（`sffunction@1` Markdown）</strong>
                      <pre className="sf-pre sf-mono" style={{ maxHeight: 240 }}>{exportedMd}</pre>
                    </div>
                  )}
                </section>

                {/* Structured Executable Steps */}
                {fnDetail.steps.length > 0 && (
                  <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <strong style={{ fontSize: 14 }}>标准执行步骤与验收口径 ({fnDetail.steps.length})</strong>
                    {fnDetail.steps.map((st) => (
                      <div
                        key={st.stepId}
                        style={{
                          padding: "10px 12px",
                          borderRadius: 8,
                          background: "var(--sf-surface-subtle)",
                          border: "1px solid var(--sf-border)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 4,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <Badge tone="accent">Step {st.ordinal}</Badge>
                          <strong style={{ fontSize: 13.5 }}>{st.title}</strong>
                        </div>
                        <div style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>{st.instruction}</div>
                        <div style={{ fontSize: 12, color: "var(--sf-ok)" }}>验收：{st.acceptance}</div>
                      </div>
                    ))}
                  </section>
                )}

                {/* Evaluation Cases */}
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong style={{ fontSize: 14 }}>评测与校准用例 ({fnDetail.cases.length})</strong>
                    <button type="button" className="sf-btn" onClick={() => setAddingCase((v) => !v)}>
                      {addingCase ? "取消" : "+ 添加用例"}
                    </button>
                  </div>
                  {addingCase && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 7, padding: 10, borderRadius: 8, background: "var(--sf-bg)" }}>
                      <div style={{ display: "flex", gap: 8 }}>
                        <select className="sf-select" value={caseKind} onChange={(e) => setCaseKind(e.target.value as "golden" | "negative")}>
                          <option value="golden">正例 (golden)</option>
                          <option value="negative">反例 (negative)</option>
                        </select>
                        <input className="sf-input" style={{ flex: 1 }} placeholder="用例标题" value={caseTitle} onChange={(e) => setCaseTitle(e.target.value)} />
                      </div>
                      <input className="sf-input" placeholder="期望表现" value={caseExpected} onChange={(e) => setCaseExpected(e.target.value)} />
                      <input className="sf-input" placeholder="禁止表现（可选）" value={caseAvoid} onChange={(e) => setCaseAvoid(e.target.value)} />
                      <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <button type="button" className="sf-btn sf-btn-primary" disabled={!caseTitle.trim()} onClick={() => void handleAddCase()}>
                          保存用例
                        </button>
                      </div>
                    </div>
                  )}
                  {fnDetail.cases.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                      尚无历史用例（全新领域将自动触发冷启动诚实提示；您在进化流中的每次编辑与拒绝也会自动沉淀用例）。
                    </div>
                  ) : (
                    fnDetail.cases.map((c) => (
                      <div key={c.caseId} style={{ padding: "8px 11px", borderRadius: 8, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <Badge tone={c.kind === "negative" ? "danger" : "ok"}>{c.kind}</Badge>
                          <strong style={{ fontSize: 13 }}>{c.title}</strong>
                          <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>来源：{c.sourceKind}</span>
                        </div>
                        {c.expectedBehavior && <div style={{ fontSize: 12.5, marginTop: 3 }}>期望：{c.expectedBehavior}</div>}
                        {c.avoidBehavior && <div style={{ fontSize: 12.5, color: "var(--sf-danger)", marginTop: 2 }}>避免：{c.avoidBehavior}</div>}
                      </div>
                    ))
                  )}
                </section>
              </div>
            )}
          </div>
        </>
      )}

      {/* ── SubView 3: Dynamic BOT × Function Delegation Planner ───────────── */}
      {subView === "delegation" && (
        <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div>
            <strong style={{ fontSize: 15 }}>动态 `BOT × 职能` 委派试算</strong>
            <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", marginTop: 2 }}>
              完全替代旧硬编码 8 角色：实时按活跃 BOT、已上线挂载职能与 `when/expected` 语义匹配最佳执行者并生成交接指令。
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              className="sf-input"
              style={{ flex: 1 }}
              placeholder="输入一个真实任务（如：对新增的鉴权接口做安全审计和威胁建模）…"
              value={delegationTask}
              onChange={(e) => setDelegationTask(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void handlePlanDelegation(); }}
            />
            <button type="button" className="sf-btn sf-btn-primary" disabled={!delegationTask.trim()} onClick={() => void handlePlanDelegation()}>
              匹配最佳 BOT
            </button>
          </div>

          {delegationPlan && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {delegationPlan.recommendedBot ? (
                <>
                  <div style={{ padding: "12px 14px", borderRadius: 9, background: "var(--sf-accent-soft)", border: "1px solid var(--sf-accent-border)" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <StatusDot tone="ok" />
                      <strong>推荐执行者：{delegationPlan.recommendedBot.name}</strong>
                      <Badge tone="accent">匹配分 {delegationPlan.recommendedBot.score}</Badge>
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", marginTop: 4 }}>
                      依据：{delegationPlan.recommendedBot.matchReasons.join(" · ")}
                    </div>
                  </div>
                  <pre className="sf-pre">{delegationPlan.handoffPrompt}</pre>
                </>
              ) : (
                <div style={{ color: "var(--sf-ink-3)", fontSize: 13 }}>未找到符合条件的活跃 BOT。</div>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
