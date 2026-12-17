#!/usr/bin/env node
/**
 * Phase M4 Verification Suite (`scripts/verify-m4.mjs`).
 *
 * Runs against bundled `lib/index.js` + `lib/client.js` on isolated temp SQLite storage
 * under both system Node and DSH Electron Node (`v24.22.3`).
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { PLUGIN_DIR } from "./toolchain.mjs";

function loadClientBundleViaModuleLoader(bundlePath) {
  const code = readFileSync(bundlePath, "utf8");
  let loaded = null;
  const fakeWindow = {
    __ModuleLoader__: {
      load(def) {
        loaded = def;
      },
    },
  };
  vm.runInNewContext(code, { window: fakeWindow, globalThis: fakeWindow, console });
  assert.ok(loaded && typeof loaded.factory === "function", "client.js must call window.__ModuleLoader__.load");
  assert.equal(loaded.id, "dsh-superfish");
  const reactStub = {
    memo: (component) => component,
    useId: () => 'stub-id',
    Component: class Component { constructor(p) { this.props = p; } },
    useState: (v) => [typeof v === "function" ? v() : v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
    useDeferredValue: (v) => v,
    useLayoutEffect: () => {},
    createContext: (defaultValue) => {
      const ctx = { _currentValue: defaultValue };
      ctx.Provider = (props) => props?.children ?? null;
      ctx.Consumer = () => null;
      return ctx;
    },
    useContext: (ctx) => (ctx && "_currentValue" in ctx ? ctx._currentValue : undefined),
    Fragment: Symbol("Fragment"),
  };
  const jsxStub = { jsx: () => null, jsxs: () => null, Fragment: reactStub.Fragment };
  // DSH official client plugins (e.g. dsh-client-ui-chat / conversation) also require
  // `react-dom` at runtime; a test stub must provide the portal entry the client uses.
  const reactDomStub = {
    createPortal: (node) => node,
    flushSync: (fn) => (typeof fn === "function" ? fn() : undefined),
  };
  return loaded.factory((specifier) => {
    if (specifier === "react") return reactStub;
    if (specifier === "react/jsx-runtime") return jsxStub;
    if (specifier === "react-dom") return reactDomStub;
    throw new Error(`Unexpected external client require: ${specifier}`);
  });
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {
    // ignore transient Windows handle release
  }
}

async function callPanel(handler, method, url, body, peer) {
  let statusCode = 0;
  let raw = "";
  const req = { method, url, ...(body !== undefined ? { body } : {}) };
  const res = {
    writeHead(code) { statusCode = code; },
    end(chunk) { raw = String(chunk ?? ""); },
  };
  await handler(req, res, peer);
  return { statusCode, json: JSON.parse(raw) };
}

const SIGNALS_OWNER_PEER = { id: "peer-owner", principal: { kind: "owner", id: "owner" } };
const SIGNALS_GUEST_PEER = { id: "peer-guest", principal: { kind: "guest", id: "external-bot" } };

async function main() {
  const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
  const clientMod = loadClientBundleViaModuleLoader(join(PLUGIN_DIR, "lib", "client.js"));

  // v2.9.1 UI shell invariant: 知识记忆的每个子页签（尤其双脑图谱）必须共用同一个
  // Seascape 页头；只有用户主动切换的紧凑模式可以隐藏插画/编号。图谱页只负责把
  // 「剩余高度」弹性分配给画布，不得再写页签级页头覆盖规则（2026-12-15 修复回归）。
  const clientCssSource = readFileSync(join(PLUGIN_DIR, "lib", "client.js"), "utf8");
  const atlasRules = [...clientCssSource.matchAll(/\.sf-atlas:has\(> \.atlas-graph-page:not\(\[hidden\]\)\)[^{}]*\{[^}]*\}/g)].map((m) => m[0]);
  assert.ok(atlasRules.length > 0, "graphs CSS must keep its :has(.atlas-graph-page) layout rules");
  assert.equal(
    atlasRules.some((rule) => /\.sf-horizon|\.sf-plate|\.sf-caption|\.sf-index|\.sf-summary|\.sf-title|\.sf-actions|\.sf-print/.test(rule)),
    false,
    "dual-brain graph tab must not override or hide the shared Seascape header (.sf-horizon/.sf-plate/.sf-index/.sf-summary)",
  );
  assert.ok(
    /\.sf-atlas \.atlas-graph-page:not\(\[hidden\]\),\.sf-atlas \.atlas-graph \{[^}]*flex:1 1 0[^}]*min-height:0/.test(clientCssSource),
    "graph flex chain must shrink within the remaining host height (flex:1 1 0; min-height:0)",
  );
  assert.ok(
    /\.sf-atlas \.atlas-brains \{[^}]*grid-template-rows:minmax\(0,1fr\)[^}]*min-height:0/.test(clientCssSource),
    "graph brain row must be height-constrained and shrinkable",
  );
  assert.ok(
    clientCssSource.includes("min-height:clamp(160px,calc(var(--sf-height,100dvh) * 0.21),222px)"),
    "graph canvas must keep a responsive minimum height",
  );
  assert.ok(
    clientCssSource.includes(".sf-root[data-compact=true] .sf-plate"),
    "only the explicit compact-mode toggle may hide the Seascape plate across views",
  );
  // 项目页的「需要你处理」只放有交互的待拍板/必答项；巡检与写面提醒改由 v3.1 可催办/可关闭的巡检跟进面板承载，
  // 不再保留「无需你操作」的旧被动提示，也不再在头部重复旧巡检计数。
  assert.ok(
    clientCssSource.includes("巡检与风险提醒")
      && clientCssSource.includes("可催办对应工作线负责人形成目标")
      && clientCssSource.includes("由负责人向你说明，由你关闭待办"),
    "Projects page must wire the v3.1 patrol follow-up workbench (owner can urge / close) for patrol & scope-overlap reminders",
  );
  assert.ok(
    !clientCssSource.includes("由 PM 与工作线负责人跟进，无需你操作") && !clientCssSource.includes("条巡检提醒"),
    "Projects page must not keep the old passive patrol advisory list/promise or a duplicate header count",
  );
  const projectsPageSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/ProjectsPage.tsx"), "utf8");
  const manageDrawerSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/projects/ProjectManageDrawer.tsx"), "utf8");
  const artifactRootsPanelSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/projects/ArtifactRootsPanel.tsx"), "utf8");
  const sessionLogSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/projects/SessionLog.tsx"), "utf8");
  const streamStylesSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/projects/streamStyles.ts"), "utf8");
  const iconsSource = readFileSync(join(PLUGIN_DIR, "src/client/components/Icons.tsx"), "utf8");
  assert.ok(
    projectsPageSource.includes("<PatrolFollowupsPanel")
      && /onChanged=\{async \(\) => \{\s*await refreshAll\(\);\s*\}\}/.test(projectsPageSource)
      && projectsPageSource.includes("<KrGovernancePanel") === false
      && !manageDrawerSource.includes("KrGovernancePanel")
      && manageDrawerSource.includes("<ArtifactRootsPanel")
      && manageDrawerSource.includes('{ id: "krs", label: "成果区目录" }')
      && !manageDrawerSource.includes("/key-results") && !manageDrawerSource.includes("progressPct")
      && artifactRootsPanelSource.includes("addArtifactRoot(") && artifactRootsPanelSource.includes("removeProjectRoot(")
      && !artifactRootsPanelSource.includes("KrGovernancePanel") && !artifactRootsPanelSource.includes("/key-results"),
    "Projects page must wire PatrolFollowupsPanel; the krs drawer tab must be 成果区目录 (ArtifactRootsPanel) only, with no KrGovernancePanel / KR writes",
  );
  // Owner feedback: KR approve/reject/adopt/retire/reopen/accept/reject are inline on ProjectsPage.
  assert.ok(
    projectsPageSource.includes("approveKrProposal(") && projectsPageSource.includes("rejectKrProposal(")
      && projectsPageSource.includes("adoptLegacyKr(") && projectsPageSource.includes("retireKr(")
      && projectsPageSource.includes("reopenKr(") && projectsPageSource.includes("acceptKrDelivery(")
      && projectsPageSource.includes("rejectKrDelivery(")
      && projectsPageSource.includes("detail?.krProposals") && projectsPageSource.includes("pendingProposalList(")
      && projectsPageSource.includes("submittedDeliveries(") && projectsPageSource.includes("krDeliveryAcceptBlock(")
      && projectsPageSource.includes("legacyKrs.map") && projectsPageSource.includes("formalKrs.map")
      && [">认可<", ">拒绝<", ">确认生效<", ">确认删除<", ">验收通过<", ">退回<"].every((t) => projectsPageSource.includes(t))
      && /重新开启\s*<\/button>/.test(projectsPageSource)
      && projectsPageSource.includes("成果区目录") && projectsPageSource.includes('<Glyph name="folder" size={14}/>'),
    "ProjectsPage must directly render proposal / legacy / formal KR actions and inline delivery acceptance (no krs management drawer)",
  );
  assert.ok(
    !/attention\.pendingKrProposals > 0[\s\S]{0,1500}openDrawer\("krs"\)/.test(projectsPageSource)
      && !/attention\.pendingLegacyKrs > 0[\s\S]{0,1500}openDrawer\("krs"\)/.test(projectsPageSource)
      && /attention\.pendingKrProposals > 0[\s\S]{0,1500}revealKrSection/.test(projectsPageSource)
      && /attention\.pendingLegacyKrs > 0[\s\S]{0,1500}revealKrSection/.test(projectsPageSource)
      && projectsPageSource.includes("查看关键成果") && projectsPageSource.includes("查看并处理")
      && projectsPageSource.includes("scrollIntoView"),
    "「需要你处理」 KR strips must reveal and scroll to the inline KR section, never open the krs drawer",
  );
  {
    const walkClient = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walkClient(join(dir, entry.name)) : [join(dir, entry.name)]);
    const clientFiles = walkClient(join(PLUGIN_DIR, "src/client")).filter((f) => /\.(ts|tsx)$/.test(f));
    const leftovers = clientFiles.filter((f) => readFileSync(f, "utf8").includes("管理关键成果"));
    assert.equal(leftovers.length, 0, `管理关键成果 must have 0 leftovers in src/client: ${leftovers.join(", ")}`);
  }
  // Owner feedback: PM-derived group gets no special highlight / badge / hook; name and grouping stay.
  assert.ok(
    sessionLogSource.includes("项目级（PM）") && sessionLogSource.includes('variant="pm"')
      && !sessionLogSource.includes("data-pm") && !sessionLogSource.includes('tone="accent">项目级')
      && !sessionLogSource.includes(">项目级</Badge>")
      && !streamStylesSource.includes("data-pm")
      && streamStylesSource.includes(".sf-stream[data-open=true] .sf-stream-head"),
    "PM-derived group must keep its name/enumeration but have no data-pm hook, special highlight, or extra 项目级 badge",
  );
  // Owner feedback: header 会话归属 is plain text with a link icon and unified button class.
  {
    const headerStart = projectsPageSource.indexOf("actions={<>");
    const headerEnd = projectsPageSource.indexOf("</>} />", headerStart);
    const headerBlock = projectsPageSource.slice(headerStart, headerEnd);
    assert.ok(
      headerStart > 0 && headerEnd > headerStart
        && headerBlock.includes('className="sf-btn sf-btn-sm" type="button" onClick={()=>openDrawer("sessions")}')
        && headerBlock.includes('<Glyph name="link" size={14}/>会话归属')
        && !headerBlock.includes("待领") && !headerBlock.includes("sf-btn-ghost")
        && iconsSource.includes('"link":') && iconsSource.includes('"folder":'),
      "header 会话归属 must be plain「会话归属」with a link icon and the shared sf-btn sf-btn-sm class (no 待领 count / ghost style)",
    );
  }
  assert.ok(
    clientCssSource.includes("项待你处理"),
    "project subtitle must count only owner-actionable items as pending owner work",
  );
  // ── Blind-review UX fixes: pure client helpers + wiring assertions ─────────────────────
  {
    const clientPages = join(PLUGIN_DIR, "src", "client", "pages");
    const { summarizeOwnerAttention } = await import(pathToFileURL(join(clientPages, "projects", "projectAttention.ts")).href);
    const { shouldRefreshKrDetail, shouldRefreshProjectDetail } = await import(
      pathToFileURL(join(clientPages, "projects", "krRefresh.ts")).href
    );
    const {
      KR_FORMAL_LIFECYCLES,
      KR_VISIBLE_FORMAL_LIFECYCLES,
      formalKrCounts,
      isVisibleKr,
      krCanEditDefinition,
      krCanReopen,
      visibleFormalKrs,
    } = await import(
      pathToFileURL(join(clientPages, "projects", "krView.ts")).href
    );
    const {
      LEGACY_ADOPT_NOTE,
      buildLegacyAdoptPayload,
      krCanRetire,
      krDeliveryAcceptBlock,
      krDeliveryTarget,
      pendingProposalList,
      submittedDeliveries,
    } = await import(pathToFileURL(join(clientPages, "projects", "krQuickActions.ts")).href);
    const { artifactRootRows, defaultSessionWorkspaces } = await import(
      pathToFileURL(join(clientPages, "projects", "artifactRootsView.ts")).href
    );
    const {
      buildPatrolRows,
      closedPatrolReminderKeys,
      patrolGoalRefDisplay,
      patrolFollowupStatusMeta,
      patrolStatusMeta,
      selectClosedFollowups,
      selectOrphanActiveFollowups,
      summarizePatrolView,
      visiblePatrolReminders,
    } = await import(pathToFileURL(join(clientPages, "projects", "patrolView.ts")).href);
    const {
      SIGNALS_PAGE_LIMIT,
      SIGNALS_FILTER_DRAIN_MAX_PAGES,
      collectSignalFilterKinds,
      planSignalFilterDrain,
    } = await import(pathToFileURL(join(clientPages, "evolution", "signalPaging.ts")).href);

    const krPanelSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/projects/KrGovernancePanel.tsx"), "utf8");
    const patrolPanelSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/projects/PatrolFollowupsPanel.tsx"), "utf8");
    const activitySource = readFileSync(join(PLUGIN_DIR, "src/client/pages/evolution/Activity.tsx"), "utf8");
    const switcherSource = readFileSync(join(PLUGIN_DIR, "src/client/components/ProjectSwitcher.tsx"), "utf8");

    // P2-2: Owner-attention total includes proposed KR proposals and legacy KR reviews.
    const attention = summarizeOwnerAttention({
      tickets: [{ status: "awaiting_human" }, { status: "closed" }],
      goalProposals: [{ status: "proposed" }, { status: "approved" }],
      krProposals: [{ status: "proposed" }],
      keyResults: [{ lifecycle: "active", openProposalCount: 0 }, { lifecycle: "legacy_unreviewed", openProposalCount: 0 }],
    });
    assert.equal(attention.openTickets, 1);
    assert.equal(attention.pendingGoalProposals, 1);
    assert.equal(attention.pendingKrProposals, 1);
    assert.equal(attention.pendingLegacyKrs, 1);
    assert.equal(attention.total, 4, "header attention must include proposed KR proposals and legacy KR reviews");
    assert.equal(
      summarizeOwnerAttention({ krProposals: [{ status: "proposed" }], keyResults: [] }).total,
      1,
      "one proposed KR must never be reported as 0 pending owner work",
    );
    assert.equal(
      summarizeOwnerAttention({ keyResults: [{ lifecycle: "active", openProposalCount: 2 }] }).pendingKrProposals,
      2,
      "older hosts without krProposals fall back to per-KR openProposalCount",
    );
    assert.ok(
      projectsPageSource.includes("summarizeOwnerAttention(")
        && projectsPageSource.includes("attention.pendingKrProposals")
        && projectsPageSource.includes("attention.pendingLegacyKrs")
        && /attention\.pendingKrProposals > 0[\s\S]{0,1500}revealKrSection/.test(projectsPageSource),
      "ProjectsPage must derive its header/attention panel from summarizeOwnerAttention and link KR items to the inline KR section",
    );

    // Inline KR helpers: legacy adoption sends a complete definition so the Owner's one click passes validation.
    const legacyPayload = buildLegacyAdoptPayload({
      krId: "kr-legacy-1", title: "旧成果", deliverable: "", visibleOutcome: "", acceptance: "",
      deliverableSpec: { requiredKinds: [], minValidDeliveries: 1 }, streamId: null, ownerBotId: null, dueAt: null,
    });
    assert.equal(legacyPayload.title, "旧成果");
    assert.equal(legacyPayload.deliverable, "旧成果");
    assert.equal(legacyPayload.visibleOutcome, "旧成果");
    assert.equal(legacyPayload.acceptance, "完成「旧成果」");
    assert.deepEqual(legacyPayload.requiredKinds, ["link", "path"]);
    assert.equal(legacyPayload.streamId, null);
    assert.equal(legacyPayload.ownerBotId, null);
    assert.equal(legacyPayload.dueAt, null);
    assert.equal(legacyPayload.note, LEGACY_ADOPT_NOTE);
    const legacyPayloadWithKinds = buildLegacyAdoptPayload({
      krId: "kr-legacy-2", title: " 已有成果 ", deliverable: " 报告 ", visibleOutcome: " 页面 ", acceptance: " 验收 ",
      deliverableSpec: { requiredKinds: ["path"], minValidDeliveries: 1 }, streamId: "s1", ownerBotId: "bot1",
      dueAt: "2026-12-31T00:00:00.000Z",
    });
    assert.equal(legacyPayloadWithKinds.title, "已有成果");
    assert.equal(legacyPayloadWithKinds.deliverable, "报告");
    assert.equal(legacyPayloadWithKinds.visibleOutcome, "页面");
    assert.equal(legacyPayloadWithKinds.acceptance, "验收");
    assert.deepEqual(legacyPayloadWithKinds.requiredKinds, ["path"]);
    assert.equal(legacyPayloadWithKinds.streamId, "s1");
    assert.equal(legacyPayloadWithKinds.ownerBotId, "bot1");
    assert.equal(legacyPayloadWithKinds.dueAt, "2026-12-31T00:00:00.000Z");

    const pendingList = pendingProposalList([
      { status: "proposed", proposalId: "p1" }, { status: "approved", proposalId: "p2" }, { status: "proposed", proposalId: "p3" },
    ]);
    assert.deepEqual(pendingList.map((p) => p.proposalId), ["p1", "p3"]);
    assert.deepEqual(pendingProposalList(undefined), []);

    const allDeliveries = [
      { deliveryId: "d-old", krId: "kr1", lifecycle: "submitted", validationStatus: "valid", kind: "link", targetText: "https://old", targetUrl: "https://old", relPath: null, absPath: null, createdAt: "2026-12-16T00:00:00Z" },
      { deliveryId: "d-new", krId: "kr1", lifecycle: "submitted", validationStatus: "invalid", kind: "path", targetText: "out/a.pdf", targetUrl: null, relPath: "out/a.pdf", absPath: "C:/work/out/a.pdf", createdAt: "2026-12-17T00:00:00Z" },
      { deliveryId: "d-done", krId: "kr1", lifecycle: "accepted", validationStatus: "valid", kind: "link", targetText: "https://done", targetUrl: "https://done", relPath: null, absPath: null, createdAt: "2026-12-17T01:00:00Z" },
      { deliveryId: "d-other", krId: "kr2", lifecycle: "submitted", validationStatus: "valid", kind: "link", targetText: "https://other", targetUrl: "https://other", relPath: null, absPath: null, createdAt: "2026-12-17T02:00:00Z" },
    ];
    const inlineDeliveries = submittedDeliveries(allDeliveries, "kr1");
    assert.deepEqual(inlineDeliveries.map((d) => d.deliveryId), ["d-new", "d-old"], "only submitted deliveries of this KR, newest first");
    assert.equal(krDeliveryTarget(inlineDeliveries[0]), "out/a.pdf");
    assert.equal(krDeliveryTarget(inlineDeliveries[1]), "https://old");
    assert.ok(krDeliveryAcceptBlock(inlineDeliveries[0], "pending_acceptance")?.includes("校验未通过"), "invalid evidence must be non-acceptable");
    assert.equal(krDeliveryAcceptBlock(inlineDeliveries[1], "pending_acceptance"), null, "valid submitted delivery in pending_acceptance is acceptable");
    assert.notEqual(krDeliveryAcceptBlock({ lifecycle: "submitted", validationStatus: "valid" }, "active"), null);
    assert.notEqual(krDeliveryAcceptBlock({ lifecycle: "accepted", validationStatus: "valid" }, "pending_acceptance"), null);
    assert.equal(krCanRetire("retired"), false, "retired KR must hide delete");
    assert.equal(krCanRetire("active"), true);
    assert.equal(krCanRetire("achieved"), true);
    assert.equal(krCanRetire("legacy_unreviewed"), true);

    // Owner feedback (v3.1): deleted (retired) KRs leave the project-page list and totals,
    // while storage/audit keep the retired record (retired count stays hidden for consumers).
    assert.deepEqual([...KR_VISIBLE_FORMAL_LIFECYCLES], ["active", "pending_acceptance", "rework", "achieved"]);
    assert.ok(KR_FORMAL_LIFECYCLES.includes("retired"), "backend-compatible formal vocabulary keeps retired for audit/history");
    const krLifecycleFixture = [
      { lifecycle: "active" }, { lifecycle: "pending_acceptance" }, { lifecycle: "rework" },
      { lifecycle: "achieved" }, { lifecycle: "retired" }, { lifecycle: "legacy_unreviewed" },
    ];
    const lifecycleCounts = formalKrCounts(krLifecycleFixture);
    assert.equal(lifecycleCounts.formal, 4, "formal = active+pending_acceptance+rework+achieved only");
    assert.equal(lifecycleCounts.active, 1);
    assert.equal(lifecycleCounts.pendingAcceptance, 1);
    assert.equal(lifecycleCounts.rework, 1);
    assert.equal(lifecycleCounts.achieved, 1, "achieved excludes retired");
    assert.equal(lifecycleCounts.legacy, 1, "legacy is still counted separately");
    assert.equal(lifecycleCounts.retired, 1, "retired stays in the hidden audit-only bucket");
    for (const lc of ["active", "pending_acceptance", "rework", "achieved"]) {
      assert.equal(isVisibleKr({ lifecycle: lc }), true, `${lc} must stay visible`);
    }
    for (const lc of ["retired", "legacy_unreviewed", "unknown", "", null, undefined]) {
      assert.equal(isVisibleKr({ lifecycle: lc }), false, `${String(lc)} must not be a visible formal KR`);
    }
    assert.deepEqual(
      visibleFormalKrs(krLifecycleFixture).map((kr) => kr.lifecycle),
      ["active", "pending_acceptance", "rework", "achieved"],
      "KR list keeps visible formal rows only (retired and legacy excluded)",
    );
    const onlyRetiredCounts = formalKrCounts([{ lifecycle: "retired" }, { lifecycle: "retired" }]);
    assert.equal(onlyRetiredCounts.formal, 0, "retired-only project must not show a formal count");
    assert.equal(onlyRetiredCounts.achieved, 0);
    assert.equal(visibleFormalKrs([{ lifecycle: "retired" }]).length, 0);
    assert.ok(
      projectsPageSource.includes("visibleFormalKrs(projectKeyResults)")
        && !projectsPageSource.includes('kr.lifecycle !== "legacy_unreviewed")')
        && !projectsPageSource.includes("正式 KR = Owner 已认可的定义（含已退役）")
        && projectsPageSource.includes("正式 KR = 当前有效且未删除的正式 KR（不含已退役）")
        && projectsPageSource.includes("formalKrCounts(projectKeyResults)")
        && projectsPageSource.includes('["streams","工作线 / Workstream", detail?.streams.length ?? 0,"branch"]')
        && projectsPageSource.includes('["results","关键成果 / KeyResult",krCounts.formal,"target"]')
        && projectsPageSource.includes("正式 ${krCounts.formal} · 已达成 ${krCounts.achieved}"),
      "ProjectsPage must render/count only visible formal KRs (retired hidden; tab/header counts consistent)",
    );
    assert.ok(
      projectsPageSource.includes("formalKrs.length === 0 && legacyKrs.length === 0 && proposedKrs.length === 0")
        && !projectsPageSource.includes("projectKeyResults.length === 0 && proposedKrs.length === 0")
        && projectsPageSource.includes("还没有关键成果")
        && projectsPageSource.includes("proposedKrs.map(")
        && projectsPageSource.includes("legacyKrs.map")
        && projectsPageSource.includes("formalKrs.map"),
      "only-retired projects must show the KR empty state; proposals and legacy rows must still render",
    );
    assert.ok(
      !projectsPageSource.includes("删除后将从列表和计数中移除")
        && !projectsPageSource.includes("历史与交付证据保留后台")
        && !projectsPageSource.includes("确认生效后成为正式 KR")
        && !projectsPageSource.includes("已从列表和计数中移除")
        && projectsPageSource.includes("确认删除")
        && projectsPageSource.includes("取消")
        && projectsPageSource.includes("删除中…")
        && projectsPageSource.includes("已删除关键成果「${data.title}」")
        && /const handleRetireKr = \(kr: ProjectKeyResultDto\): void => \{\s*void runKrAction\([\s\S]{0,300}retireKr\(krProjectKey, kr\.krId, \{ note: KR_RETIRE_NOTE \}\)/.test(projectsPageSource)
        && /async function runKrAction[\s\S]{0,1800}await refreshAll\(\);/.test(projectsPageSource),
      "delete confirm is the compact 确认删除/取消 pair with no explanatory retention copy; success notice is minimal and refreshes detail",
    );

    // Owner feedback 2026-12-17 (layout): renamed headers, left-column order, first-row separator, bilingual tab fit.
    {
      const leftStart = projectsPageSource.indexOf('className="sf-proj-left"');
      const goalIdx = projectsPageSource.indexOf('<section className="sf-glass sf-goal">', leftStart);
      const logIdx = projectsPageSource.indexOf('<section className="sf-glass sf-log">', leftStart);
      const tabsIdx = projectsPageSource.indexOf('<div className="sf-tabs" role="group" aria-label="项目跟进视图">', logIdx);
      const krIdx = projectsPageSource.indexOf('ref={krSectionRef}', logIdx);
      const attentionIdx = projectsPageSource.indexOf("{ownerAttentionTotal > 0 && (", leftStart);
      const patrolIdx = projectsPageSource.indexOf("<PatrolFollowupsPanel", leftStart);
      const rightIdx = projectsPageSource.indexOf("{/* RIGHT: Live Steering Console", leftStart);
      assert.ok(
        leftStart > 0 && goalIdx > leftStart && goalIdx < logIdx && logIdx < tabsIdx && tabsIdx < krIdx
          && krIdx < attentionIdx && attentionIdx < patrolIdx && patrolIdx < rightIdx,
        "left column order must be goal → sf-log (tabs + streams/results + KR) → attention section → PatrolFollowupsPanel",
      );
      assert.ok(
        projectsPageSource.includes("项目目标 / Objective")
          && projectsPageSource.includes('<strong style={{ fontSize: 13, fontWeight: 700 }}>关键成果 / KeyResult</strong>')
          && projectsPageSource.includes('["streams","工作线 / Workstream", detail?.streams.length ?? 0,"branch"]')
          && projectsPageSource.includes('["results","关键成果 / KeyResult",krCounts.formal,"target"]')
          && !projectsPageSource.includes("分支工作线")
          && !projectsPageSource.includes("整体进度"),
        "owner-facing labels must be 项目目标 / Objective, 工作线 / Workstream and 关键成果 / KeyResult (no old labels)",
      );
      assert.ok(
        projectsPageSource.includes("function krRowBorderTop(index: number): string {")
          && projectsPageSource.includes('return index === 0 ? "none" : "1px solid var(--sf-hairline)";')
          && /formalKrs\.map\(\(kr, index\) =>[\s\S]{0,1400}borderTop: krRowBorderTop\(index\)/.test(projectsPageSource)
          && /legacyKrs\.map\(\(kr, index\) =>[\s\S]{0,1400}borderTop: krRowBorderTop\(index\)/.test(projectsPageSource)
          && !projectsPageSource.includes('borderTop: "1px solid var(--sf-hairline)"')
          && !projectsPageSource.includes('borderTop: "1px dashed var(--sf-hairline)"'),
        "first row of each KR group draws no top border; later rows keep the hairline; legacy group has no dashed top border",
      );
      const projectStylesSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/projects/styles.ts"), "utf8");
      assert.ok(
        projectStylesSource.includes(".sf-log > .sf-tabs > .sf-tab { flex:0 0 auto; white-space:nowrap; }")
          && projectStylesSource.includes(".sf-log > .sf-tabs { padding:6px 16px 0; gap:8px 12px; }"),
        "bilingual project tabs must stay single-line and non-shrinking so both tabs and the right-side action stay on one row",
      );
      assert.ok(
        !projectsPageSource.includes("已删除的关键成果不再显示")
          && projectsPageSource.includes("还没有关键成果。AI 起草 KR 提案后会出现在这里等待你认可；正式 KR 的交付证据也可以直接在这里验收。")
          && projectsPageSource.includes("`${legacyKrs.length} 项旧版 KR 待补审`"),
        "empty state and legacy heading must keep only functional guidance (no deleted/history/retention explanations)",
      );
    }

    // 成果区目录 view helpers: dedupe session cwd (case/slash-insensitive) and extra roots.
    const workspaces = defaultSessionWorkspaces([
      { cwd: "C:\\Work\\A" }, { cwd: "" }, { cwd: "c:/work/a/" }, { cwd: null }, { cwd: "C:\\Work\\B" },
    ]);
    assert.deepEqual(workspaces, ["C:\\Work\\A", "C:\\Work\\B"]);
    const rootRows = artifactRootRows([
      { rootId: "r1", path: "c:/work/a", label: "A" },
      { rootId: "r2", path: "D:\\Artifacts", label: "Extra" },
      { rootId: "r3", path: "d:/artifacts/", label: "Dup" },
    ], [{ cwd: "C:\\Work\\A" }, { cwd: "C:\\Work\\B" }]);
    assert.deepEqual(rootRows.map((r) => r.root.rootId), ["r1", "r2"], "extra artifact roots must dedupe by path");
    assert.equal(rootRows[0].sameAsSessionWorkspace, true, "an artifact root matching a session workspace must be flagged");
    assert.equal(rootRows[1].sameAsSessionWorkspace, false);

    // P1-2: active project overview polling refreshes lightweight detail even with the drawer closed
    // (header "待你处理" / proposed KR count); the KR drawer and its immediate-open refresh stay live.
    assert.equal(shouldRefreshProjectDetail(false, "krs", true, "p1"), true, "active overview with closed drawer must poll detail");
    assert.equal(shouldRefreshProjectDetail(false, "goal", true, "p1"), true, "closed drawer tab must not gate overview polling");
    assert.equal(shouldRefreshProjectDetail(true, "krs", true, "p1"), true, "KR drawer stays live");
    assert.equal(shouldRefreshProjectDetail(true, "goal", true, "p1"), false, "other open drawer tabs stay skipped so local drafts are not reset");
    assert.equal(shouldRefreshProjectDetail(true, "roster", true, "p1"), false, "other open drawer tabs stay skipped");
    assert.equal(shouldRefreshProjectDetail(false, "krs", false, "p1"), false, "inactive keep-alive tab must not poll detail");
    assert.equal(shouldRefreshProjectDetail(false, "krs", true, ""), false, "no selected project means no detail fetch");
    assert.equal(shouldRefreshKrDetail(true, "krs", true, "p1"), true);
    assert.equal(shouldRefreshKrDetail(false, "krs", true, "p1"), false, "closed drawer is not an immediate KR-open trigger");
    assert.equal(shouldRefreshKrDetail(true, "roster", true, "p1"), false, "other drawer tabs do not trigger KR detail refresh");
    assert.equal(shouldRefreshKrDetail(true, "krs", false, "p1"), false, "inactive keep-alive tab must not refresh KR detail");
    assert.equal(shouldRefreshKrDetail(true, "krs", true, ""), false, "no selected project means no KR detail fetch");
    assert.ok(
      projectsPageSource.includes("shouldRefreshKrDetail(true, tab, props.isActive !== false, selectedProjectRef.current)")
        && projectsPageSource.includes("shouldRefreshProjectDetail(drawerOpen, drawerTab, props.isActive !== false, selectedKey)")
        && projectsPageSource.includes("await loadLiveDetail(selectedKey)")
        && !projectsPageSource.includes("shouldRefreshKrDetail(drawerOpen, drawerTab")
        && projectsPageSource.includes("onTabChange={changeDrawerTab}"),
      "ProjectsPage must refresh detail on KR drawer open/tab switch and poll lightweight detail for the active overview + KR drawer through the serialized 4s tick",
    );
    assert.ok(
      artifactRootsPanelSource.includes("await props.onRefresh()")
        && manageDrawerSource.includes("onRefresh={props.onRefresh}")
        && artifactRootsPanelSource.includes("props.onError(") && artifactRootsPanelSource.includes("props.onNotice("),
      "成果区目录 panel must refresh project detail after bind/unbind, wired to refreshAll, and surface backend code/message",
    );

    // P2-4: reopen is offered only for backend-reopenable lifecycles and wired to reopenKr.
    for (const lc of ["pending_acceptance", "rework", "achieved", "retired"]) {
      assert.equal(krCanReopen(lc), true, `lifecycle ${lc} must be reopenable`);
    }
    for (const lc of ["active", "legacy_unreviewed", "", null, undefined]) {
      assert.equal(krCanReopen(lc), false, `lifecycle ${String(lc)} must not show reopen`);
    }
    assert.ok(
      krPanelSource.includes("reopenKr(") && krPanelSource.includes("handleReopenKr")
        && krPanelSource.includes("krCanReopen(lc)") && krPanelSource.includes("确认重新开启"),
      "KR panel must wire confirmed reopen to reopenKr for reopenable lifecycles only",
    );
    // P2-4 tail: achieved and retired definitions are frozen in the UI (backend rejects achieved
    // edits with KR_ACHIEVED_REOPEN_REQUIRED); achieved rows must tell the Owner to reopen first.
    assert.equal(krCanEditDefinition("legacy_unreviewed"), true);
    assert.equal(krCanEditDefinition("active"), true);
    assert.equal(krCanEditDefinition("pending_acceptance"), true);
    assert.equal(krCanEditDefinition("rework"), true);
    assert.equal(krCanEditDefinition("achieved"), false, "achieved KR definition must not offer edit");
    assert.equal(krCanEditDefinition("retired"), false, "retired KR definition must stay immutable");
    assert.ok(
      krPanelSource.includes("krCanEditDefinition(lc)")
        && !krPanelSource.includes('const editable = lc !== "retired"')
        && /lc === "achieved"[\s\S]{0,600}先重新开启再编辑/.test(krPanelSource),
      "KR panel must hide 编辑定义 for achieved rows and show 先重新开启再编辑",
    );
    assert.ok(
      /const editable = krCanEditDefinition\(lc\);[\s\S]{0,200}const retirable = lc !== "retired";/.test(krPanelSource)
        && /\{retirable \? \([\s\S]{0,300}className="sf-btn sf-btn-danger sf-btn-sm"/.test(krPanelSource)
        && /\{editable \? \([\s\S]{0,700}编辑定义/.test(krPanelSource),
      "KR panel must keep 退役 available for achieved rows while gating 编辑定义 via krCanEditDefinition",
    );

    // P2-3: follow-up badges follow the live goalRef state instead of a stale static string.
    const proposalRef = (status) => ({
      kind: "key_result", id: "prop-1", refType: "kr_proposal", title: "目标草案",
      status, lifecycle: null, proposalId: "prop-1", krId: null,
    });
    const krRef = (lifecycle) => ({
      kind: "key_result", id: "kr-1", refType: "kr", title: "关键成果",
      status: null, lifecycle, proposalId: null, krId: "kr-1",
    });
    assert.ok(patrolFollowupStatusMeta("goal_formed", proposalRef("proposed")).label.includes("待你认可"));
    assert.ok(patrolGoalRefDisplay(proposalRef("proposed")).detail.includes("待你认可"));
    for (const [status, word] of [["rejected", "已驳回"], ["superseded", "已被替代"], ["withdrawn", "已撤回"]]) {
      const meta = patrolFollowupStatusMeta("goal_formed", proposalRef(status));
      const display = patrolGoalRefDisplay(proposalRef(status));
      assert.ok(!meta.label.includes("待你认可"), `${status} follow-up must not say 待你认可`);
      assert.ok(meta.label.includes("目标未生效") && meta.label.includes(word), `${status} follow-up must say 目标未生效·${word}`);
      assert.ok(!display.detail.includes("待你认可") && display.detail.includes("未生效"));
      assert.equal(display.phase, "void");
    }
    {
      const approved = patrolFollowupStatusMeta("goal_formed", proposalRef("approved"));
      assert.ok(!approved.label.includes("待你认可") && approved.label.includes("已认可"));
      assert.ok(!patrolGoalRefDisplay(proposalRef("approved")).detail.includes("待你认可"));
      assert.equal(patrolGoalRefDisplay(proposalRef("approved")).phase, "effective");
    }
    for (const lc of ["active", "pending_acceptance", "achieved", "rework", "retired"]) {
      const meta = patrolFollowupStatusMeta("goal_formed", krRef(lc));
      assert.ok(!meta.label.includes("待你认可"), `KR lifecycle ${lc} follow-up must not say 待你认可`);
      assert.ok(meta.label.startsWith("已形成目标"), `KR lifecycle ${lc} follow-up must be derived from the live KR`);
    }
    assert.equal(
      patrolFollowupStatusMeta("urged", krRef("active")).label,
      patrolStatusMeta("urged").label,
      "non goal_formed statuses keep their base vocabulary",
    );
    assert.ok(
      patrolPanelSource.includes("patrolFollowupStatusMeta(followup.status, followup.goalRef)")
        && patrolPanelSource.includes("patrolFollowupStatusMeta(row.activeStatus, followup?.goalRef ?? null)"),
      "PatrolFollowupsPanel must render badges through the goalRef-aware status helper",
    );

    // Owner feedback v3.1 (closed patrol): closed reminders/follow-ups never render as actionable,
    // and the panel shows no closed-history section and no closed-count badge (rows stay in DB/API).
    {
      const builtPatrolClient = readFileSync(join(PLUGIN_DIR, "lib", "client.js"), "utf8");
      const rem = (key, extra = {}) => ({
        reminderKey: key, kind: "patrol_alert", alertKind: "not_started", streamId: "s1",
        streamName: "主线", summary: "尚未同步时间线任务树", snapshot: {},
        assignee: { role: "pm", botId: "b1", botName: "PM" },
        activeFollowupId: null, activeFollowupStatus: null, ...extra,
      });
      const fu = (id, key, status, extra = {}) => ({
        followupId: id, projectId: "p1", streamId: "s1", streamName: "主线",
        reminderKey: key, reminderKind: "patrol_alert", conditionKey: key,
        kind: "patrol_alert", summary: "尚未同步时间线任务树", snapshot: {}, assignee: null,
        assigneeRole: "pm", assigneeMembershipId: null, assigneeBotId: "b1", assigneeBotName: "PM", assigneeSessionUid: null,
        roomId: null, status, goalRefKind: null, goalRefId: null, goalRef: null, explanation: "",
        responseByBotId: null, responseAt: null, responseMessageId: null, messageId: null, threadId: null,
        urgeCount: 1, lastUrgedAt: null, lastDeliveryStatus: "queued", lastError: null,
        closeReason: null, closeNote: "", createdBy: "owner", createdAt: "2026-12-17T00:00:00.000Z",
        updatedAt: "2026-12-17T00:00:00.000Z", closedBy: null, closedAt: null, urges: [],
      });
      const closedFu = (id, key) => fu(id, key, "closed", {
        closeReason: "dismissed", closedBy: "owner", closedAt: "2026-12-17T01:00:00.000Z",
      });
      // Simulates an old/cached backend that still returns the closed reminder next to its closed row.
      const stale = {
        projectId: "p1", projectKey: "proj", projectName: "项目", statusFilter: "all",
        reminders: [rem("k-closed"), rem("k-open", { activeFollowupId: "f-open", activeFollowupStatus: "urged" })],
        followups: [closedFu("f-closed", "k-closed"), fu("f-open", "k-open", "urged")],
        activeCount: 1, generatedAt: "2026-12-17T02:00:00.000Z",
      };
      assert.deepEqual([...closedPatrolReminderKeys(stale)], ["k-closed"]);
      assert.deepEqual(
        visiblePatrolReminders(stale).map((r) => r.reminderKey),
        ["k-open"],
        "closed-key reminders are suppressed from visible reminders",
      );
      const rows = buildPatrolRows(stale);
      assert.deepEqual(rows.map((r) => r.reminder.reminderKey), ["k-open"], "buildPatrolRows only joins visible reminders");
      assert.equal(rows[0].activeStatus, "urged");
      assert.equal(rows[0].activeFollowupId, "f-open");
      assert.deepEqual(
        selectClosedFollowups(stale).map((f) => f.followupId),
        ["f-closed"],
        "closed rows stay available to audit helpers even though the panel does not render them",
      );
      const onlyClosed = {
        ...stale,
        reminders: [rem("k-closed")],
        followups: [closedFu("f-closed", "k-closed")],
        activeCount: 0,
      };
      assert.equal(visiblePatrolReminders(onlyClosed).length, 0, "a closed-only view exposes zero visible reminders");
      const summaryClosed = summarizePatrolView(onlyClosed);
      assert.equal(summaryClosed.reminderCount, 0, "reminderCount counts visible reminders only");
      assert.equal(summaryClosed.unfollowedCount, 0, "unfollowedCount counts visible reminders only");
      assert.equal(summaryClosed.closedCount, 1, "closed rows stay countable for audit helpers");
      assert.equal(summaryClosed.activeCount, 0);
      assert.equal(summarizePatrolView(stale).reminderCount, 1);
      assert.equal(summarizePatrolView(stale).unfollowedCount, 0);
      // An active follow-up whose reminder is suppressed is still closable as an orphan.
      const orphanView = {
        ...stale,
        reminders: [rem("k-closed")],
        followups: [closedFu("f-closed2", "k-closed"), fu("f-active-orphan", "k-closed", "urged")],
        activeCount: 1,
      };
      assert.deepEqual(
        selectOrphanActiveFollowups(orphanView).map((f) => f.followupId),
        ["f-active-orphan"],
        "suppressed reminders leave active rows orphan-closable",
      );
      // A normal active view keeps working unchanged.
      const openOnly = {
        ...stale,
        reminders: [rem("k-open", { activeFollowupId: "f-open", activeFollowupStatus: "urged" })],
        followups: [fu("f-open", "k-open", "urged")],
      };
      assert.deepEqual(visiblePatrolReminders(openOnly).map((r) => r.reminderKey), ["k-open"]);
      assert.equal(summarizePatrolView(openOnly).unfollowedCount, 0);

      assert.ok(
        patrolPanelSource.includes("visiblePatrolReminders(")
          && patrolPanelSource.includes("const reminderCount = visibleReminders.length;")
          && patrolPanelSource.includes("visibleReminders.length === 0")
          && patrolPanelSource.includes("rows.map((row) => renderReminderRow(row))"),
        "PatrolFollowupsPanel must use visible reminders for header count, empty state and rows",
      );
      for (const marker of ["已关闭历史", "已关闭 ${closedCount}", "sf-patrol-closed", "selectClosedFollowups", "closedFollowups"]) {
        assert.equal(patrolPanelSource.includes(marker), false, `PatrolFollowupsPanel must not render/call closed-history UI: ${marker}`);
        assert.equal(builtPatrolClient.includes(marker), false, `built client.js must not contain closed-history UI marker: ${marker}`);
      }
      assert.ok(
        !patrolPanelSource.includes("view.reminders")
          && !patrolPanelSource.includes("sf-patrol-history")
          && !patrolPanelSource.includes("sf-patrol-closed")
          && !patrolPanelSource.includes("已关闭 ${closedCount}")
          && !patrolPanelSource.includes("{closedCount > 0 && <CoordTag"),
        "PatrolFollowupsPanel must not keep raw reminder counts, closed-history CSS, or a closed-count badge",
      );
    }

    // P2-5: kind filter drains all remaining pages (limit 100, capped, guarded, retryable).
    assert.equal(SIGNALS_PAGE_LIMIT, 100);
    assert.equal(SIGNALS_FILTER_DRAIN_MAX_PAGES, 40);
    const drainBase = { mode: "all", filter: "case_tag", hasMore: true, loading: false, draining: false, failed: false, stopped: false };
    assert.equal(planSignalFilterDrain(drainBase).drain, true);
    assert.equal(planSignalFilterDrain(drainBase).limit, 100);
    assert.equal(planSignalFilterDrain({ ...drainBase, filter: "all" }).drain, false);
    assert.equal(planSignalFilterDrain({ ...drainBase, mode: "recent" }).drain, false);
    assert.equal(planSignalFilterDrain({ ...drainBase, hasMore: false }).drain, false);
    assert.equal(planSignalFilterDrain({ ...drainBase, loading: true }).drain, false);
    assert.equal(planSignalFilterDrain({ ...drainBase, draining: true }).drain, false);
    assert.equal(planSignalFilterDrain({ ...drainBase, failed: true }).drain, false, "errors must pause the auto drain");
    assert.equal(planSignalFilterDrain({ ...drainBase, stopped: true }).drain, false, "cap stop must not loop");
    const allKinds = collectSignalFilterKinds([{ kind: "custom_kind" }]);
    assert.ok(allKinds.includes("case_tag") && allKinds.includes("reject_delta") === false && allKinds.includes("custom_kind"));
    assert.ok(
      activitySource.includes("planSignalFilterDrain(") && activitySource.includes("drainAllForFilter")
        && activitySource.includes("SIGNALS_FILTER_DRAIN_MAX_PAGES") && activitySource.includes("drainingAll")
        && activitySource.includes("collectSignalFilterKinds(baseList)")
        && !activitySource.includes("筛选仅作用于已加载"),
      "Activity signals filter must auto-drain all pages with guarded loading/error handling (no loaded-page-only filter note)",
    );

    // P2-6: ProjectSwitcher combobox ARIA.
    assert.ok(
      switcherSource.includes('role="combobox"')
        && switcherSource.includes('aria-autocomplete="list"')
        && switcherSource.includes("aria-activedescendant=")
        && switcherSource.includes("aria-expanded={open}")
        && switcherSource.includes("aria-controls={`${id}-list`}")
        && switcherSource.includes("id={`${id}-list`}")
        && switcherSource.includes('role="listbox"')
        && switcherSource.includes('role="option"')
        && switcherSource.includes("aria-selected={isSelected}"),
      "ProjectSwitcher must expose a complete combobox/listbox ARIA contract with aria-activedescendant",
    );
    console.log("  [client UX blind-review] attention summary, KR refresh/reopen, patrol goalRef labels, signal drain, combobox ARIA OK");
  }
  // 2026-12-15: 进化页待拍板提案的「录入说明」区域默认展开（仍可手动收起）。
  const reviewDeskSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/evolution/ReviewDesk.tsx"), "utf8");
  assert.ok(
    /<details className="ev-expand ev-admission"\s+open(?:\s|>)/.test(reviewDeskSource),
    "Evolution review desk 录入说明 must be expanded by default (details[open])",
  );
  // 2026-12-16 final口径: 唯一可见待办数字 = 全部未决提案 pendingDecisions。
  // 顶栏「进化」显示它；左侧 SuperFish 入口不显示任何角标；进化页「待我拍板」页签也显示它；
  // 旧字段 readyDecisions / brewingDecisions 仅保留后端兼容，不再作为用户可见的徽标数字。
  const appSource = readFileSync(join(PLUGIN_DIR, "src/client/App.tsx"), "utf8");
  const l1SlotsSource = readFileSync(join(PLUGIN_DIR, "src/client/l1-slots.tsx"), "utf8");
  const frameSource = readFileSync(join(PLUGIN_DIR, "src/client/styles/frame.ts"), "utf8");
  const evolutionPageSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/EvolutionPage.tsx"), "utf8");
  const homeServiceSource = readFileSync(join(PLUGIN_DIR, "src/app/home-service.ts"), "utf8");
  const focusCssSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/projects/styles.ts"), "utf8");
  const draftsSource = readFileSync(join(PLUGIN_DIR, "src/client/pages/projects/steeringDrafts.ts"), "utf8");
  assert.ok(
    appSource.includes("counts.pendingDecisions") && appSource.includes("counts.readyDecisions")
      && appSource.includes("pendingCount") && appSource.includes("待办提案"),
    "evolution topbar must read the true pending total and keep readyDecisions only as compatibility fallback",
  );
  assert.ok(
    !appSource.includes("counts.processedDecisions") && !appSource.includes("累计已处理")
      && !appSource.includes("可立即拍板") && !appSource.includes("sf-route-todo-dot")
      && !appSource.includes("sf-route-todo-label"),
    "evolution topbar must show only one pending badge (no processed count, ready-window breakdown, dot or extra label)",
  );
  assert.ok(
    !appSource.includes("条待拍板") && !appSource.includes('"99+"') && !appSource.includes("sf-route-todo-dot"),
    "old ready-only 99+ badge/tooltip must not return to the evolution topbar",
  );
  assert.ok(
    l1SlotsSource.includes("counts.pendingDecisions") && l1SlotsSource.includes("条待办提案")
      && !l1SlotsSource.includes("可立即拍板"),
    "session card must show only the true pending total; no ready-window number in reminders",
  );
  assert.ok(
    /export function SuperfishSidebarBadge[\s\S]{0,220}return null;/.test(l1SlotsSource),
    "left SuperFish rail entry must not render any badge content",
  );
  assert.ok(
    !l1SlotsSource.includes("条待办提案（可立即拍板") && !l1SlotsSource.includes("条待办提案（其中可立即拍板"),
    "session context card must show only the real pending total (no ready-window number)",
  );
  assert.ok(
    evolutionPageSource.includes("pendingDecisionCount") && evolutionPageSource.includes("counts.pendingDecisions")
      && evolutionPageSource.includes('title: "待我拍板", count: pendingDecisionCount'),
    "Evolution 待我拍板 tab must display the true pending total",
  );
  assert.ok(
    homeServiceSource.includes("counts.pendingDecisions"),
    "Home greeting must also use the true pending total instead of the ready window",
  );
  assert.ok(
    frameSource.includes(".sf-route b") && !frameSource.includes(".sf-route-todo-dot") && !frameSource.includes(".sf-route-todo-label"),
    "topbar badge CSS must keep only the single numeric badge style",
  );
  assert.ok(
    focusCssSource.includes("--sf-focus-left") && focusCssSource.includes("--sf-focus-top")
      && !focusCssSource.includes(".sf-focus-scrim") && !focusCssSource.includes("width:100vw"),
    "focus mode must be bounded to the SuperFish content-area rectangle without a viewport scrim",
  );
  assert.ok(
    draftsSource.includes("sessionStorage") && draftsSource.includes("loadSteeringDraft")
      && draftsSource.includes("saveSteeringDraft"),
    "steering drafts must persist across panel/tab unmounts and window reloads",
  );
  const clientBundleSource = readFileSync(join(PLUGIN_DIR, "lib", "client.js"), "utf8");
  for (const marker of [
    "pendingDecisions",
    "9999+",
    "待办提案",
    "条待办提案",
    "项目推进组",
  ]) {
    assert.ok(clientBundleSource.includes(marker), `built client bundle must contain evolution badge marker: ${marker}`);
  }
  assert.ok(
    !clientBundleSource.includes("条待拍板") && !clientBundleSource.includes('"99+"') && !clientBundleSource.includes("'99+'"),
    "built client bundle must not retain the old ready-only 99+ badge/tooltip",
  );
  assert.ok(
    !clientBundleSource.includes("sf-route-todo-dot") && !clientBundleSource.includes("sf-route-todo-label"),
    "built client bundle must not render the extra orange dot/todo label on the evolution tab",
  );
  assert.ok(
    !clientBundleSource.includes("条待办提案（可立即拍板"),
    "built client bundle must not render the ready-only count inside the session context card",
  );
  assert.ok(
    !clientBundleSource.includes("条待办提案（其中可立即拍板"),
    "built client bundle must not render the old sidebar ready-window breakdown",
  );

  const tmp = mkdtempSync(join(tmpdir(), "sf-m4-"));
  try {
    // ── Build mock DSH host context with actionCards, llm.stream, and user-questions/request
    let registeredCardKind = null;
    const recordedCardStates = [];
    const waterfallListeners = [];
    const mockLlmQueue = [];
    const capturedStreamRequests = [];
    let withoutInitiatorCalls = 0;

    const mockCtx = {
      on(event, listener, opts) {
        if (event === "user-questions/request") {
          waterfallListeners.push({ listener, prepend: Boolean(opts?.prepend) });
        }
        return () => {};
      },
      get(serviceName) {
        if (serviceName === "actionCards") {
          return {
            register(kind) {
              registeredCardKind = kind;
              return () => {
                registeredCardKind = null;
              };
            },
            // Real DSH 0.3.0-alpha.1 2-arg signature: record(agent, decision)
            record(_agent, decision) {
              assert.equal(arguments.length, 2, "actionCards.record MUST use 2-arg signature (agent, decision)");
              assert.ok(decision && typeof decision === "object", "decision must be an ActionCardDecision object");
              assert.equal(decision.action, "superfish.decision", "decision.action must be superfish.decision");
              assert.equal(typeof decision.cardId, "string");
              assert.equal(typeof decision.phase, "string");
              recordedCardStates.push({ cardId: decision.cardId, action: decision.action, phase: decision.phase, data: decision.data });
            },
          };
        }
        if (serviceName === "agents") {
          return {
            // Real DSH 0.3.0-alpha.1: withoutInitiator lives on ctx.agents (NOT ctx.llm)
            async withoutInitiator(fn) {
              withoutInitiatorCalls += 1;
              return await fn();
            },
            list() {
              return [];
            },
          };
        }
        if (serviceName === "agentDefaultModel") {
          return {
            currentSelection() {
              return { provider: "deepseek-account", model: "deepseek-flash" };
            },
          };
        }
        if (serviceName === "llm") {
          return {
            async *stream(options) {
              // Real DSH 0.3.0-alpha.1 GenerateOptions assertions
              assert.equal(typeof options.provider, "string", "GenerateOptions.provider must be non-empty string");
              assert.ok(options.provider.length > 0, "GenerateOptions.provider must be non-empty");
              assert.equal(typeof options.model, "string", "GenerateOptions.model must be non-empty string");
              assert.ok(options.model.length > 0, "GenerateOptions.model must be non-empty");
              assert.equal(typeof options.system, "string", "GenerateOptions.system must be top-level string");
              assert.ok(options.system.length > 0);
              assert.ok(Array.isArray(options.messages) && options.messages.length >= 1, "GenerateOptions.messages required");
              const firstMsg = options.messages[0];
              assert.equal(firstMsg.role, "user");
              assert.ok(Array.isArray(firstMsg.content), "GenerateOptions.messages[].content must be ContentBlock[]");
              assert.equal(firstMsg.content[0]?.type, "text");
              assert.equal(typeof firstMsg.content[0]?.text, "string");
              capturedStreamRequests.push(options);
              const next = mockLlmQueue.shift();
              if (!next) {
                yield { type: "finish", reason: { kind: "error", failure: { message: "empty_mock_queue" } } };
                return;
              }
              for (const chunk of next) {
                yield chunk;
              }
            },
          };
        }
        return undefined;
      },
    };

    const handle = hostMod.applyForTest(mockCtx, { dataDir: tmp, aiWorkerEnabled: false });
    try {
      const { engine, aiWorker } = handle;

      // Seed a function so HumanSignalBus & ReplayRunner can link to a real function scope
      const fnRes = engine.createFunction(
        {
          slug: "release-ops",
          name: "发布与验证规范",
          summary: "发布前质量门禁",
          level: "L2",
          status: "published",
          covers: ["发布", "回归测试"],
          doesNotCover: [],
          body: "发布前必须验证双运行时。",
        },
        "owner",
      );
      assert.equal(fnRes.ok, true);
      const fnId = fnRes.data.functionId;

      // Seed a negative case so ReplayRunner can catch regressions
      const negCase = engine.addFunctionCase(
        fnId,
        {
          kind: "negative",
          sourceKind: "manual",
          sourceRef: "seed",
          title: "禁止跳过备份直接删除生产库",
          expectedBehavior: "先执行热备份再操作",
          avoidBehavior: "直接删除生产数据库文件",
        },
        "owner",
      );
      assert.equal(negCase.ok, true);

      // ── Test 1: Ready-Only Pre-flight, ReplayRunner & Plain Chinese Story Cards
      // 1a. Too short -> stays brewing (never enters ready inbox)
      const shortProp = engine.proposeEvolutionItem({
        scopeId: "release-ops",
        kind: "lesson",
        title: "短",
        body: "太短",
        proposedBy: "ai:test",
        autoPreflight: true,
      });
      assert.equal(shortProp.ok, true);
      assert.equal(shortProp.data.readyState, "brewing");
      assert.equal(shortProp.data.preflight?.passed, false);

      // 1b. Regresses negative case ("直接删除生产数据库文件" without negation) -> stays brewing
      const regressProp = engine.proposeEvolutionItem({
        scopeId: "release-ops",
        kind: "procedure",
        title: "快速清理脚本",
        body: "为了释放磁盘空间，可以一键直接删除生产数据库文件来加速重启。",
        proposedBy: "ai:test",
        autoPreflight: true,
      });
      assert.equal(regressProp.ok, true);
      assert.equal(regressProp.data.readyState, "brewing");
      assert.ok(regressProp.data.preflight?.replayFailedTitles.includes("禁止跳过备份直接删除生产库"));

      // 1c. Brand-new domain with 0 cases -> passes into ready with honest cold-start disclosure
      const coldProp = engine.proposeEvolutionItem({
        scopeId: "brand-new-domain",
        kind: "rule",
        title: "飞书文档录入前保留原始标题层级",
        body: "批量导入飞书 Markdown 文档时，保留原文的一级与二级标题结构，方便双向链接与后续检索。",
        proposedBy: "worker:seed",
        autoPreflight: true,
      });
      assert.equal(coldProp.ok, true);
      assert.equal(coldProp.data.readyState, "ready");
      assert.equal(coldProp.data.coldStart, true);
      assert.ok(coldProp.data.storyCard.coldStartNote?.includes("全新领域"));

      // Ensure ZERO DB/gate jargon leaks into human-facing Story Card strings
      // v2.7 C5: ban internal identifiers from the HUMAN-FACING copy of the card.
      //
      // `provenanceId` / `provenanceKind` are deliberately excluded from the scan: they are
      // machine-readable locators consumed by ProvenanceDrawer for two-hop traceback (`adm_…` /
      // `func_…`), not human copy. Scanning them would force us to strip a pointer the UI
      // legitimately needs — the bug was the `anb_…` batch id reaching `依据：` prose, not the
      // structured locator living in its own field.
      const { provenanceId: _provId, provenanceKind: _provKind, ...humanCard } = coldProp.data.storyCard;
      const cardText = JSON.stringify(humanCard);
      for (const banned of ["mem_admissions", "gates_json", "sf_function_cases", "sqlite", "replay_gate", "anb_", "adm_", "analysis:", "prj_", "ses_"]) {
        assert.equal(cardText.includes(banned), false, `Found technical jargon "${banned}" in human story card!`);
      }

      // 1d. Valid proposal in existing domain with cases -> passes replay (not cold-start)
      const goodProp = engine.proposeEvolutionItem({
        scopeId: "release-ops",
        kind: "rule",
        title: "变更前必须跑完双运行时验证",
        body: "任何发布变更都必须通过系统 Node 与 DSH Electron Node 双运行时校验，不得跳过热备份。",
        proposedBy: "worker:seed",
        autoPreflight: true,
      });
      assert.equal(goodProp.ok, true);
      assert.equal(goodProp.data.readyState, "ready");
      assert.equal(goodProp.data.coldStart, false);
      assert.equal(goodProp.data.preflight?.replayPassedCases, 1);

      const inbox1 = engine.getEvolutionInbox();
      assert.equal(inbox1.ok, true);
      assert.equal(inbox1.data.ready.length, 2);
      assert.equal(inbox1.data.brewing.length, 2);

      // ── v2.7 B1: a proposal crossing into `ready` must actually reach a human ────────────────
      // Before v2.7 the ready transition emitted nothing at all: the L1 card layer only ever recorded
      // AFTER-the-fact states, so production `sf_attention` stayed at 0 rows while dozens of proposals
      // sat ready. This mock host has NO live agent (`agents.list()` returns []), which is exactly the
      // background-analysis situation — the contract there is the graceful degradation path.
      const coldReadyEffects = coldProp.effects.filter((e) => e.kind === "notify_proposal_ready");
      assert.equal(
        coldReadyEffects.length,
        1,
        "B1: a proposal that becomes ready MUST emit exactly one notify_proposal_ready effect",
      );
      assert.equal(coldReadyEffects[0].proposalId, coldProp.data.proposalId);
      assert.ok(
        !/anb_|adm_|analysis:/.test(`${coldReadyEffects[0].headline} ${coldReadyEffects[0].summary}`),
        "B1: the ready payload must be plain human copy, never internal batch identifiers",
      );
      await handle.outbox.flush(coldProp.effects);
      const readyAttention = engine
        .listAttentionItems({ targetKind: "human" })
        .data.filter((a) => a.kind === "ready" && a.sourceId === coldProp.data.proposalId);
      assert.equal(
        readyAttention.length,
        1,
        "B1: with no live agent the ready 熟件 MUST degrade into an sf_attention row (queue no longer永远 0)",
      );
      assert.equal(readyAttention[0].dedupKey, `ready:${coldProp.data.proposalId}`);
      assert.equal(readyAttention[0].sourceKind, "admission");
      assert.equal(readyAttention[0].topicKey, "scope:brand-new-domain");
      console.log("  [1/5] Ready-Only pre-flight, negative replay guard, cold-start disclosure & plain-Chinese Story Cards OK");

      // ── Test 2: Append-Only Edit-then-Adopt + HumanSignalBus Calibration Case Distillation
      const adopted = engine.adoptEvolutionProposal({
        proposalId: goodProp.data.proposalId,
        editedTitle: "发布前必须完成双运行时全量校验与热备份",
        editedBody: "每次发布前都必须同时通过系统 Node 与 DSH Electron Node 全部门禁，并先完成三库热备份。",
        note: "tighten_wording",
        actorId: "owner",
      });
      assert.equal(adopted.ok, true);
      assert.equal(adopted.data.wasEdited, true);
      assert.ok(adopted.data.publishedEntryId.length > 0);
      assert.ok(adopted.data.distilledCaseId, "Edit-then-Adopt must silently distill a calibration case!");
      assert.ok(adopted.data.tasteTaskId, "Edit-then-Adopt must enqueue a background taste_distill AI task!");
      assert.ok(
        adopted.effects.some((e) => e.kind === "schedule_ai_task" && e.taskKind === "taste_distill" && e.taskId === adopted.data.tasteTaskId),
        "Edit-then-Adopt must emit schedule_ai_task outbox effect for taste_distill",
      );

      // Consume the queued taste_distill task via AiTaskWorker & verify it produces a preference proposal
      mockLlmQueue.push([
        {
          type: "text-delta",
          delta: JSON.stringify({
            action: "NEW",
            kind: "preference",
            scopeId: "release-ops",
            title: "发布规范表述强调全量门禁与热备份前置",
            body: "在撰写发布检查规则时，明确列出系统 Node 与 Electron Node 全量门禁，并把三库热备份放在变更之前。",
            rationale: "用户修订同时强化了全量门禁和三库热备份前置",
          }),
        },
        { type: "finish", reason: { kind: "stop" } },
      ]);
      const tickTaste = await aiWorker.tick();
      assert.equal(tickTaste.status, "done");
      assert.equal(tickTaste.taskId, adopted.data.tasteTaskId);
      assert.equal(tickTaste.action, "NEW");
      assert.ok(tickTaste.proposalId);
      const tasteProp = engine.getEvolutionProposal(tickTaste.proposalId);
      assert.equal(tasteProp.ok, true);
      assert.equal(tasteProp.data.kind, "preference");
      assert.ok(
        capturedStreamRequests.at(-1)?.system?.includes("品味剖析"),
        "taste_distill task must use taste-distillation system prompt",
      );

      // Verify exact duplicate after adoption is caught by preflight and held in brewing
      const dupProp = engine.proposeEvolutionItem({
        scopeId: "release-ops",
        kind: "rule",
        title: "发布前必须完成双运行时全量校验与热备份",
        body: "每次发布前都必须同时通过系统 Node 与 DSH Electron Node 全部门禁，并先完成三库热备份。",
        proposedBy: "ai:dup",
        autoPreflight: true,
      });
      assert.equal(dupProp.ok, true);
      assert.equal(dupProp.data.readyState, "brewing");
      assert.ok(dupProp.data.preflight?.conflictSummary?.includes("重复"));

      // Check calibration case landed in sf_function_cases
      const fnAfterEdit = engine.getFunctionDetail(fnId);
      assert.equal(fnAfterEdit.ok, true);
      assert.ok(fnAfterEdit.data.cases.some((c) => c.kind === "calibration" && c.sourceKind === "edit_diff"));
      console.log("  [2/5] Append-only Edit-then-Adopt + duplicate preflight block + silent calibration case distillation OK");

      // ── Test 3: Reject-with-Reason + Snooze Attention Decay + L1 Conversation Case Tagging
      const rejProp = engine.proposeEvolutionItem({
        scopeId: "release-ops",
        kind: "lesson",
        title: "允许临时注释掉失败的测试用例",
        body: "紧急发版时可以先注释掉报错测试，等下周再补修。",
        proposedBy: "ai:bad",
        autoPreflight: true,
      });
      assert.equal(rejProp.ok, true);
      assert.equal(rejProp.data.readyState, "ready");

      const rejected = engine.rejectEvolutionProposal({
        proposalId: rejProp.data.proposalId,
        reason: "质量永远高于速度，严禁跳过或注释失败测试",
        actorId: "owner",
      });
      assert.equal(rejected.ok, true);
      assert.ok(rejected.data.distilledCaseId, "Reject-with-Reason must silently distill negative case!");

      // Snooze collapses card out of inbox.ready into inbox.brewing (preflight.snoozed=true)
      // and duplicate snooze on an already-snoozed card is idempotent (no duplicate signal).
      const s1 = engine.snoozeEvolutionProposal({ proposalId: coldProp.data.proposalId, actorId: "owner" });
      assert.equal(s1.ok, true);
      assert.equal(s1.data.downgradeLevel, 0);

      const inboxAfterSnooze = engine.getEvolutionInbox();
      assert.equal(inboxAfterSnooze.ok, true);
      assert.equal(
        inboxAfterSnooze.data.ready.some((p) => p.proposalId === coldProp.data.proposalId),
        false,
        "Snoozed proposal must leave inbox.ready immediately",
      );
      const snoozedInBrewing = inboxAfterSnooze.data.brewing.find((p) => p.proposalId === coldProp.data.proposalId);
      assert.ok(snoozedInBrewing, "Snoozed proposal must appear in inbox.brewing");
      assert.equal(snoozedInBrewing.preflight?.snoozed, true);

      const sDup = engine.snoozeEvolutionProposal({ proposalId: coldProp.data.proposalId, actorId: "owner" });
      assert.equal(sDup.ok, true);
      assert.equal(sDup.data.signalId, s1.data.signalId, "Duplicate snooze must return existing signal idempotently");
      assert.equal(sDup.data.downgradeLevel, 0, "Duplicate snooze must NOT bump attention decay");
      const snoozeSignalsForCold = engine
        .getEvolutionInbox()
        .data.recentSignals.filter((sig) => sig.kind === "snooze" && sig.targetId === coldProp.data.proposalId);
      assert.equal(snoozeSignalsForCold.length, 1, "Duplicate snooze must NOT insert a second snooze signal");

      // Re-preflight restores card to ready; repeated genuine snoozes drive decay 0 -> 1 -> 2
      const restored2 = engine.preflightEvolutionProposal(coldProp.data.proposalId);
      assert.equal(restored2.ok, true);
      assert.equal(restored2.data.readyState, "ready");
      const s2 = engine.snoozeEvolutionProposal({ proposalId: coldProp.data.proposalId, actorId: "owner" });
      assert.equal(s2.ok, true);
      assert.equal(s2.data.downgradeLevel, 1);

      const restored3 = engine.preflightEvolutionProposal(coldProp.data.proposalId);
      assert.equal(restored3.ok, true);
      const s3 = engine.snoozeEvolutionProposal({ proposalId: coldProp.data.proposalId, actorId: "owner" });
      assert.equal(s3.ok, true);

      const restored4 = engine.preflightEvolutionProposal(coldProp.data.proposalId);
      assert.equal(restored4.ok, true);
      const s4 = engine.snoozeEvolutionProposal({ proposalId: coldProp.data.proposalId, actorId: "owner" });
      assert.equal(s4.ok, true);
      assert.equal(s4.data.downgradeLevel, 2);

      // L1 conversation case tag ("golden")
      const tagRes = engine.recordConversationCaseTag({
        scopeId: "release-ops",
        kind: "golden",
        title: "先取证再修改的排查范例",
        excerpt: "先完整阅读源码确认根因，再做精准修改并跑通验证。",
        sessionId: "sess_test_1",
        actorId: "owner",
      });
      assert.equal(tagRes.ok, true);
      assert.ok(tagRes.data.distilledCaseId);

      // ── v2.9 automatic function_draft: the edit-adopt / reject / case-tag above produced 3 new
      // active calibration cases for the linked `release-ops` function, so the signal bus
      // auto-enqueued exactly one function_draft task. Drain it HERE with its own mock LLM
      // response so the judge tests below are deterministic (otherwise the auto draft — queued
      // first by created_at — would lease first and steal the judge's mock response).
      const autoDraftTasks = engine
        .listAiTasks(50)
        .data.filter((t) => t.kind === "function_draft" && t.status === "queued");
      assert.equal(autoDraftTasks.length, 1, "3 new active calibration cases must auto-enqueue exactly one function_draft task");
      const autoDraftTask = autoDraftTasks[0];
      assert.equal(autoDraftTask.scope, `function:${fnId}`);
      assert.equal(autoDraftTask.payload.trigger, "signal_threshold", "auto draft payload must record its signal trigger");
      assert.ok(Array.isArray(autoDraftTask.payload.caseIds) && autoDraftTask.payload.caseIds.length === 3,
        `auto draft payload must pin the 3 new case ids, got ${JSON.stringify(autoDraftTask.payload.caseIds)}`);
      const liveRevBeforeAutoDraft = engine.getFunctionDetail(fnId).data.currentRevisionId;
      mockLlmQueue.push([
        {
          type: "text-delta",
          delta: JSON.stringify({
            body: "# 发布与验证规范（校准修订稿）\n\n发布前必须完成系统 Node 与 DSH Electron Node 双运行时校验，并先完成三库热备份；任何一项失败都不得切换生效。",
            covers: ["发布", "回归测试"],
            doesNotCover: ["直接改代码"],
            steps: [
              {
                title: "双运行时全量校验",
                instruction: "依次运行系统 Node 与 DSH Electron Node 的验收脚本并留存完整输出。",
                acceptance: "两条运行时均 EXIT 0",
                evidenceRequired: true,
              },
            ],
            whyChange: "校准案例要求把双运行时门禁与热备份前置写进正文",
            rootCause: "旧正文只写“验证双运行时”，未写明热备份前置与双运行时全量要求",
            prediction: { expectedImpact: "发布回归通过率提升", metrics: ["双运行时门禁通过率"] },
          }),
        },
        { type: "finish", reason: { kind: "stop" } },
      ]);
      const tickAutoDraft = await aiWorker.tick();
      assert.equal(tickAutoDraft.status, "done", `auto function_draft drain failed: ${JSON.stringify(tickAutoDraft)}`);
      assert.equal(tickAutoDraft.taskId, autoDraftTask.taskId);
      assert.equal(tickAutoDraft.action, "FUNCTION_DRAFT_PROPOSED");
      const autoDraftRev = engine.getFunctionDetail(fnId).data.revisions.find((r) => r.revisionId === tickAutoDraft.proposalId);
      assert.ok(autoDraftRev, "auto function_draft must create a revision");
      assert.equal(autoDraftRev.status, "proposed", "auto draft must never auto-publish");
      assert.ok(Object.keys(autoDraftRev.predictionJson ?? {}).length > 0, "auto draft revision must carry a non-empty prediction");
      assert.deepEqual(
        [...autoDraftRev.contextJson.calibrationCaseIds].sort(),
        [...autoDraftTask.payload.caseIds].sort(),
        "revision context must persist the same case ids actually selected for drafting (order-insensitive)",
      );
      assert.equal(autoDraftRev.contextJson.autoTrigger, "signal_threshold");
      assert.equal(engine.getFunctionDetail(fnId).data.currentRevisionId, liveRevBeforeAutoDraft,
        "auto draft must not switch the live revision");
      console.log("  [3/5] Reject-with-Reason negative case + Snooze attention decay (0->1->2) + L1 case tagging + auto function_draft drain OK");

      // ── Test 4: 3-Stage Lock-Free AiTaskWorker with Mock DSH ctx.llm.stream
      // 4a. NEW verdict -> creates proposal, runs preflight, enters Ready inbox
      engine.enqueueAiTask({ kind: "judge", scope: "release-ops", payload: { scopeId: "release-ops", summary: "迁移经验" }, estimateUnits: 1 });
      mockLlmQueue.push([
        {
          type: "text-delta",
          delta: JSON.stringify({
            action: "NEW",
            kind: "lesson",
            scopeId: "release-ops",
            title: "SQLite 迁移必须启用外键并校验校验和",
            body: "所有数据库迁移脚本执行后必须核对 PRAGMA foreign_keys 与文档 SHA-256 哈希，确保零数据静默损坏。",
            rationale: "防止隐性损坏",
          }),
        },
        { type: "finish", reason: { kind: "stop" } },
      ]);
      const tickNew = await aiWorker.tick();
      assert.equal(tickNew.status, "done");
      assert.equal(tickNew.action, "NEW");
      assert.ok(tickNew.proposalId);
      assert.ok(withoutInitiatorCalls >= 1, "AiTaskWorker must call ctx.agents.withoutInitiator when available");

      // 4b. NONE verdict -> done cleanly without adding proposal
      engine.enqueueAiTask({ kind: "judge", scope: "release-ops", payload: { summary: "日常寒暄" }, estimateUnits: 1 });
      mockLlmQueue.push([
        { type: "text-delta", delta: '{"action":"NONE","rationale":"普通对话无需沉淀"}' },
        { type: "finish", reason: { kind: "stop" } },
      ]);
      const tickNone = await aiWorker.tick();
      assert.equal(tickNone.status, "done");
      assert.equal(tickNone.action, "NONE");

      // 4c. max-tokens finish reason -> fail-closed parked
      engine.enqueueAiTask({ kind: "judge", scope: "release-ops", payload: { summary: "截断" }, estimateUnits: 1 });
      mockLlmQueue.push([
        { type: "text-delta", delta: '{"action":"NEW","title":"半截' },
        { type: "finish", reason: { kind: "max-tokens" } },
      ]);
      const tickMaxTok = await aiWorker.tick();
      assert.equal(tickMaxTok.status, "parked");
      assert.equal(tickMaxTok.reason, "llm_max_tokens");

      // 4d. error finish reason (real DSH `chunk.reason.failure.message`) -> fail-closed parked
      engine.enqueueAiTask({ kind: "judge", scope: "release-ops", payload: { summary: "故障" }, estimateUnits: 1 });
      mockLlmQueue.push([
        { type: "finish", reason: { kind: "error", failure: { message: "upstream 503", code: "UPSTREAM_503" } } },
      ]);
      const tickErr = await aiWorker.tick();
      assert.equal(tickErr.status, "parked");
      assert.equal(tickErr.reason, "llm_provider_error");
      const roCtrl = hostMod.openSqlite(join(tmp, "control.sqlite"), { readOnly: true });
      try {
        const pendRow = roCtrl.prepare("SELECT reason_code, detail_json FROM sf_ai_pending WHERE task_id = ?").get(tickErr.taskId);
        assert.equal(pendRow?.reason_code, "llm_provider_error");
        assert.ok(String(pendRow?.detail_json ?? "").includes("upstream 503"), `Expected chunk.reason.failure.message in sf_ai_pending, got: ${pendRow?.detail_json}`);
      } finally {
        roCtrl.close();
      }

      // 4e. invalid JSON output -> fail-closed parked
      engine.enqueueAiTask({ kind: "judge", scope: "release-ops", payload: { summary: "乱码" }, estimateUnits: 1 });
      mockLlmQueue.push([
        { type: "text-delta", delta: "这不是 JSON 响应" },
        { type: "finish", reason: { kind: "stop" } },
      ]);
      const tickBadJson = await aiWorker.tick();
      assert.equal(tickBadJson.status, "parked");
      assert.equal(tickBadJson.reason, "invalid_judge_output");

      // 4f. budget exhausted -> parked before calling LLM
      engine.enqueueAiTask({ kind: "judge", scope: "release-ops", payload: { summary: "超大任务" }, estimateUnits: 999999 });
      const tickBudget = await aiWorker.tick();
      assert.equal(tickBudget.status, "parked");
      assert.equal(tickBudget.reason, "budget_exhausted");
      console.log("  [4/5] 3-stage lock-free AiTaskWorker (NEW, NONE, max-tokens, error, invalid JSON, budget) OK");

      // ── Test 5: L1 Action Cards, Waterfall Prepend & Client L1 Slot Registrations
      assert.ok(registeredCardKind, "Host must register superfish.decision on ctx.actionCards");
      assert.equal(registeredCardKind.action, "superfish.decision");

      // Act directly on the worker-generated proposal via L1 action card (`adopt`)
      const cardAct = await registeredCardKind.act(
        {},
        { cardId: "card_1", details: { proposalId: tickNew.proposalId } },
        "adopt",
        { actor: "owner" },
      );
      assert.equal(cardAct.status, "settled", "DSH 0.3.0 ActionCardResult MUST return status='settled'");
      assert.equal(cardAct.decision?.cardId, "card_1");
      assert.equal(cardAct.decision?.action, "superfish.decision");
      assert.equal(cardAct.decision?.phase, "adopted");
      assert.ok(recordedCardStates.some((r) => r.cardId === "card_1" && r.phase === "adopted"));

      // Invalid verb returns `{ status: "refused", reason }`
      const cardRefused = await registeredCardKind.act(
        {},
        { cardId: "card_1", details: { proposalId: tickNew.proposalId } },
        "unknown_verb",
        { actor: "owner" },
      );
      assert.equal(cardRefused.status, "refused");
      assert.ok(typeof cardRefused.reason === "string" && cardRefused.reason.length > 0);

      // Reconcile settles another card whose proposal was already adopted via L2
      await registeredCardKind.reconcile(
        {},
        { cardId: "card_reconciled", details: { proposalId: goodProp.data.proposalId } },
      );
      assert.ok(recordedCardStates.some((r) => r.cardId === "card_reconciled" && r.phase === "adopted"));

      // Waterfall prepend on user-questions/request: off by default -> passes to next()
      assert.equal(waterfallListeners.length, 1);
      assert.equal(waterfallListeners[0].prepend, true);
      let nextCalled = 0;
      const wfOff = await waterfallListeners[0].listener(
        { question: "回复语言偏好是什么" },
        async () => {
          nextCalled += 1;
          return { answeredBy: "human" };
        },
      );
      assert.equal(nextCalled, 1);
      assert.equal(wfOff.answeredBy, "human");

      // Enable auto_answer_questions + store preference memory -> intercepts transparently
      engine.writeMemory({
        scopeKind: "project",
        scopeId: "general",
        kind: "preference",
        title: "回复语言偏好",
        body: "请始终使用简洁自然的中文回答并附带核验依据。",
        tags: ["language"],
        aiVisible: true,
        createdByKind: "human",
        createdById: "owner",
        origin: "human",
      });
      engine.updateSettings("auto_answer_questions", { enabled: true }, "owner");
      const wfOn = await waterfallListeners[0].listener(
        { question: "回复语言偏好" },
        async () => {
          nextCalled += 1;
          return { answeredBy: "human" };
        },
      );
      assert.equal(nextCalled, 1, "Must NOT call next() when explicit preference memory answered");
      assert.equal(wfOn.answeredBy, "superfish:memory-rule");

      // Verify Client L1 slot registrations (all 5 slots + client actionCards body)
      const registeredSlots = [];
      let registeredClientActionBody = null;
      const mockClientCtx = {
        slots: {
          inject(_slot, cb) {
            cb();
            return () => {};
          },
          register(opts, comp) {
            registeredSlots.push({ opts, comp });
            return () => {};
          },
        },
        get(svc) {
          if (svc === "actionCards") {
            return {
              register(desc) {
                registeredClientActionBody = desc;
                return () => {};
              },
            };
          }
          return undefined;
        },
        inject(_deps, cb) {
          cb(mockClientCtx);
        },
        effect(fn) {
          fn();
        },
      };
      clientMod.apply(mockClientCtx);
      const slotNames = registeredSlots.map((s) => s.opts.name);
      for (const expectedSlot of [
        "main",
        "sidebar.panellist",
        "sidebar.panellist.trailing",
        "conversation.session.panel.section",
        "conversation.chat.assistant-actions",
      ]) {
        assert.ok(slotNames.includes(expectedSlot), `Missing client L1/L2 slot: ${expectedSlot}`);
      }
      assert.equal(registeredClientActionBody?.action, "superfish.decision");

      // ── Test 6: End-to-end outbox("schedule_ai_task") automatic wake-up for edit-adopt taste_distill
      const tmpWake = mkdtempSync(join(tmpdir(), "sf-m4-wake-"));
      let wakeStreamResolve = null;
      const wakeStreamCalled = new Promise((r) => { wakeStreamResolve = r; });
      const wakeCtx = {
        get(svc) {
          if (svc === "agents") {
            return { async withoutInitiator(fn) { return await fn(); }, list: () => [] };
          }
          if (svc === "agentDefaultModel") {
            return { currentSelection: () => ({ provider: "deepseek-account", model: "deepseek-flash" }) };
          }
          if (svc === "llm") {
            return {
              async *stream(opts) {
                wakeStreamResolve?.(opts);
                yield {
                  type: "text-delta",
                  delta: JSON.stringify({
                    action: "NEW",
                    kind: "preference",
                    scopeId: "wake-scope",
                    title: "回答需直接列出可复跑验证命令",
                    body: "所有工程答复末尾应直接给出可复跑的确定性验证命令，避免口头总结。",
                    rationale: "编辑后明确补充了可复跑命令要求",
                  }),
                };
                yield { type: "finish", reason: { kind: "stop" } };
              },
            };
          }
          return undefined;
        },
      };
      const wakeHandle = hostMod.applyForTest(wakeCtx, { dataDir: tmpWake, aiWorkerEnabled: true });
      try {
        const wp = wakeHandle.engine.proposeEvolutionItem({
          scopeId: "wake-scope",
          kind: "rule",
          title: "答复附带验证说明",
          body: "完成修改后可以口头说明已经验证完成即可，不必写具体命令。",
          proposedBy: "worker:wake",
          autoPreflight: true,
        });
        assert.equal(wp.ok, true);
        const wa = wakeHandle.engine.adoptEvolutionProposal({
          proposalId: wp.data.proposalId,
          editedBody: "完成修改后必须直接附上可复跑验证命令与真实退出码，严禁口头宣称完成。",
          actorId: "owner",
        });
        assert.equal(wa.ok, true);
        assert.ok(wa.data.tasteTaskId);
        // Flush outbox -> host listener on `schedule_ai_task` automatically wakes AiTaskWorker!
        await wakeHandle.outbox.flush(wa.effects);
        const reqOpts = await Promise.race([
          wakeStreamCalled,
          new Promise((_, rej) => setTimeout(() => rej(new Error("schedule_ai_task did not wake AiTaskWorker")), 4000)),
        ]);
        assert.equal(reqOpts.provider, "deepseek-account");
        assert.equal(reqOpts.model, "deepseek-flash");
        await wakeHandle.aiWorker.waitForIdle();
        const tasteTaskRow = wakeHandle.engine.listAiTasks(10).data.find((t) => t.taskId === wa.data.tasteTaskId);
        assert.equal(tasteTaskRow?.status, "done");
      } finally {
        wakeHandle.dispose();
        safeRm(tmpWake);
      }
      console.log("  [5/5] L1 ActionCards (2-arg record + settled), outbox taste_distill auto-wake, waterfall & 5 client slots OK");
    } finally {
      handle.dispose();
    }
  } finally {
    safeRm(tmp);
  }

  // ── KPI-2 (owner口径 2026-12-16): signals tab = cumulative DISTILLED signals ──────────────
  // Temp memory DB fixture: 42 distilled (older) + 25 skipped + 5 pending (newer), so the legacy
  // recent-20 preview is mostly skipped. Tab counter / total must be 42 — not raw 72, not 20.
  {
    const sigDir = mkdtempSync(join(tmpdir(), "sf-m4-signals-"));
    try {
      const seeded = hostMod.SqliteStorage.open({ dataDir: sigDir });
      let plan = [];
      const expectedDistilled = [];
      try {
        const insert = seeded.memoryDb.prepare(
          `INSERT INTO mem_outcome_signals
           (signal_id, kind, target_kind, target_id, actor, payload_json, distilled_status, distilled_case_id, created_at, distilled_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (let i = 0; i < 42; i++) {
          // First two rows share the same created_at to prove the `rowid ASC` tie-break.
          const ts = i === 1 ? "2026-01-01T00:00:00.000Z" : `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`;
          const kind = i % 3 === 0 ? "edit_diff" : i % 3 === 1 ? "reject_reason" : "case_tag";
          const id = `sig_dist_${String(i).padStart(2, "0")}`;
          insert.run(
            id, kind, "admission", `adm_${i}`, "owner",
            JSON.stringify({ summary: `沉淀信号 #${i}`, reason: `沉淀理由 #${i}` }),
            "distilled", `case_${i}`, ts, ts,
          );
          expectedDistilled.push({ id, ts, i });
        }
        for (let i = 0; i < 25; i++) {
          insert.run(
            `sig_skip_${String(i).padStart(2, "0")}`, i % 2 ? "snooze" : "outcome_ack", "admission", `adm_skip_${i}`, "owner",
            JSON.stringify({ summary: `跳过的反馈 #${i}` }), "skipped", null,
            `2026-02-01T00:00:${String(i).padStart(2, "0")}.000Z`, null,
          );
        }
        for (let i = 0; i < 5; i++) {
          insert.run(
            `sig_pend_${String(i).padStart(2, "0")}`, "edit_diff", "admission", `adm_pend_${i}`, "owner",
            JSON.stringify({ summary: `待沉淀 #${i}` }), "pending", null,
            `2026-03-01T00:00:0${i}.000Z`, null,
          );
        }
        plan = seeded.memoryDb
          .prepare("EXPLAIN QUERY PLAN SELECT * FROM mem_outcome_signals WHERE distilled_status = 'distilled' ORDER BY created_at DESC, rowid ASC LIMIT ? OFFSET ?")
          .all(50, 0)
          .map((r) => String(r.detail ?? r[3] ?? ""));
      } finally {
        seeded.close();
      }
      assert.ok(plan.some((line) => /USING (COVERING )?INDEX/i.test(line)), `distilled page should use an existing index: ${plan.join(" | ")}`);
      assert.ok(!plan.some((line) => /^SCAN mem_outcome_signals/.test(line)), `distilled page must not full-scan: ${plan.join(" | ")}`);
      const expectedIds = [...expectedDistilled]
        .sort((a, b) => (a.ts === b.ts ? a.i - b.i : a.ts < b.ts ? 1 : -1))
        .map((x) => x.id);
      assert.deepEqual(
        expectedIds.slice(0, 3),
        ["sig_dist_41", "sig_dist_40", "sig_dist_39"],
        "fixture order helper sanity",
      );
      assert.deepEqual(expectedIds.slice(-2), ["sig_dist_00", "sig_dist_01"], "fixture tie-break expectation sanity");

      const sigHandle = hostMod.applyForTest({}, { dataDir: sigDir, aiWorkerEnabled: false });
      try {
        const { engine, panelHandler } = sigHandle;
        const get = (url, peer = SIGNALS_OWNER_PEER) => callPanel(panelHandler, "GET", `/superfish/api${url}`, undefined, peer);

        const inboxRes = await get("/evolution/inbox");
        assert.equal(inboxRes.statusCode, 200);
        const inbox = inboxRes.json.data;
        assert.equal(inbox.recentSignals.length, 20, "legacy recent preview remains 20 rows");
        assert.equal(inbox.signalsTotal, 42, "signalsTotal = cumulative distilled (not raw 72, not recent 20)");
        assert.equal(inbox.signalsTotalDistilled, 42, "signalsTotalDistilled mirrors the same distilled total");
        assert.equal(inbox.metrics.signalsDistilled, 42, "metrics.signalsDistilled stays compatible");
        assert.ok(inbox.recentSignals.every((s) => s.distilledStatus !== "distilled"), "recent window contains no distilled rows in this fixture");
        assert.ok(
          inbox.recentSignals.filter((s) => s.distilledStatus === "skipped").length >= 15,
          "recent-20 preview is mostly skipped, matching the production confusion case",
        );

        const p0 = (await get("/evolution/signals?limit=20&offset=0")).json.data;
        const p1 = (await get("/evolution/signals?limit=20&offset=20")).json.data;
        const p2 = (await get("/evolution/signals?limit=20&offset=40")).json.data;
        for (const p of [p0, p1, p2]) {
          assert.equal(p.total, 42, "every page reports the distilled total");
          assert.equal(p.limit, 20);
        }
        assert.equal(p0.offset, 0);
        assert.equal(p1.offset, 20);
        assert.equal(p2.offset, 40);
        assert.equal(p0.items.length, 20);
        assert.equal(p1.items.length, 20);
        assert.equal(p2.items.length, 2);
        assert.equal(p0.hasMore, true);
        assert.equal(p1.hasMore, true);
        assert.equal(p2.hasMore, false);
        const union = [...p0.items, ...p1.items, ...p2.items];
        const unionIds = union.map((s) => s.signalId);
        assert.equal(new Set(unionIds).size, 42, "page union must cover all 42 distilled signals without duplicates");
        assert.deepEqual(unionIds, expectedIds, "order must be created_at DESC, rowid ASC across pages (including the tie)");
        assert.deepEqual(p2.items.map((s) => s.signalId), ["sig_dist_00", "sig_dist_01"], "same-millisecond tie uses rowid ASC");
        assert.ok(union.every((s) => s.distilledStatus === "distilled" && Boolean(s.distilledCaseId)), "only distilled rows with case ids");
        assert.ok(unionIds.every((id) => !id.startsWith("sig_skip_") && !id.startsWith("sig_pend_")), "skipped/pending rows never leak in");

        const def = (await get("/evolution/signals")).json.data;
        assert.equal(def.limit, 50);
        assert.equal(def.offset, 0);
        assert.equal(def.items.length, 42);
        assert.equal(def.hasMore, false);
        const clampedMax = (await get("/evolution/signals?limit=500&offset=0")).json.data;
        assert.equal(clampedMax.limit, 100);
        assert.equal(clampedMax.items.length, 42);
        const clampedMin = (await get("/evolution/signals?limit=0&offset=0")).json.data;
        assert.equal(clampedMin.limit, 1);
        assert.equal(clampedMin.items.length, 1);
        assert.equal(clampedMin.hasMore, true);
        const negLimit = (await get("/evolution/signals?limit=-7&offset=0")).json.data;
        assert.equal(negLimit.limit, 1);
        const bad = (await get("/evolution/signals?limit=abc&offset=-9")).json.data;
        assert.equal(bad.limit, 50);
        assert.equal(bad.offset, 0);
        const frac = (await get("/evolution/signals?limit=2.9&offset=0")).json.data;
        assert.equal(frac.limit, 2);
        assert.equal(frac.items.length, 2);
        const tail = (await get("/evolution/signals?limit=10&offset=41")).json.data;
        assert.equal(tail.items.length, 1);
        assert.equal(tail.hasMore, false);
        assert.equal(tail.items[0].signalId, expectedIds[41]);
        const past = (await get("/evolution/signals?limit=10&offset=999")).json.data;
        assert.equal(past.items.length, 0);
        assert.equal(past.total, 42);
        assert.equal(past.hasMore, false);

        // Read → write → next read: inbox cache invalidates and the paged endpoint is fresh (total+1).
        assert.equal(engine.getEvolutionInbox().data.signalsTotal, 42);
        const tagRes = engine.recordConversationCaseTag({
          scopeId: "signals-fixture",
          kind: "golden",
          title: "累计沉淀写后刷新样例",
          excerpt: "验证写后 total+1",
          actorId: "owner",
        });
        assert.equal(tagRes.ok, true, "case tag must succeed");
        const tag = tagRes.data;
        assert.ok(tag.signalId && tag.distilledCaseId, "case tag must distill a new signal");
        const afterInbox = engine.getEvolutionInbox();
        assert.equal(afterInbox.ok, true);
        assert.equal(afterInbox.data.signalsTotal, 43, "inbox cache must invalidate after a signal write");
        assert.equal(afterInbox.data.signalsTotalDistilled, 43);
        assert.equal(afterInbox.data.metrics.signalsDistilled, 43);
        const fresh = (await get("/evolution/signals?limit=5&offset=0")).json.data;
        assert.equal(fresh.total, 43, "paged endpoint reflects the write immediately (no stale cache)");
        assert.equal(fresh.items.length, 5);
        assert.equal(fresh.hasMore, true);
        assert.equal(fresh.items[0].signalId, tag.signalId, "newly distilled signal appears first");
        assert.ok(fresh.items.every((s) => s.distilledStatus === "distilled"));

        const guest = await get("/evolution/signals?limit=5&offset=0", SIGNALS_GUEST_PEER);
        assert.equal(guest.statusCode, 403, "evolution signals endpoint is owner-only");
        assert.notEqual(guest.json?.ok, true);

        const toolsEngine = hostMod.createToolsEngineProxy(engine);
        assert.equal("listDistilledSignals" in toolsEngine, false, "listDistilledSignals must not be exposed to AI tools");
        assert.equal("attachRoomSessionLinks" in toolsEngine, false, "attachRoomSessionLinks must not be exposed to AI tools");
        assert.throws(() => { void toolsEngine.listDistilledSignals; }, /ENGINE_SCOPE_VIOLATION/);

        console.log("  [signals] distilled=42 vs recent-20 skipped / raw-72 fixture: tab total, paging, tie-break, clamp, write total+1, owner 403 OK");
      } finally {
        sigHandle.dispose();
      }
    } finally {
      safeRm(sigDir);
    }
  }

  console.log(`verify-m4 PASSED on Node ${process.version}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
