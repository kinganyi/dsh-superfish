#!/usr/bin/env node
/**
 * Phase M6 (v2.2) Verification Suite (`scripts/verify-m6.mjs`).
 *
 * Verifies every v2.2 architectural upgrade & all 7 confirmed archival governance mechanisms:
 *  1. Schema v2.2 migration, auto-derived project key, Multi-Directory `sf_project_roots`
 *     longest-prefix matching (project + stream), and policy-gated BOT root binding.
 *  2. Two-Level Stream -> Project weighted Timeline progress rollup, Key Results CRUD,
 *     and PM Patrol report (`superfish_patrol_project`).
 *  3. Real DSH 0.3.0-alpha.1 `user-questions/request` (`{ prepend: true, global: true }`)
 *     tiered interception:
 *       - Execution BOT physically suspends -> Team Leader answers via tool -> unblocked!
 *       - Team Leader escalates to Human (`awaiting_human`) -> stays blocked -> Human HTTP answer unblocks!
 *       - `intent.kind === 'approval'` bypasses straight to human (`next()`)!
 *  4. All 7 archival mechanisms:
 *       (1) Pure factual Edit-then-Adopt diff capture (zero fabricated abstract rules)
 *       (2) Soft rate-limiting (`<= 3` ready/scope) + auto-promotion on decide
 *       (3) 3 Risk Tiers + standalone High-Risk Approval decision (`/approvals/:id/decide`)
 *       (4) Function maturity stats + Unmount strongest negative feedback on `HumanSignalBus`
 *       (5) Controlled `DECIDER_KINDS` enum enforcement
 *       (6) Explicit `evidenceBasis` on every Story Card
 *       (7) Resumable Externalized Vault & Corpus Analysis Groups (`is_analyst=1` recursion guard,
 *           archive-beside `sf_corpus_triage` never mutating `corpus.sqlite`, category write-back,
 *           proposals strictly gated via `mem_admissions`)
 *  5. Dynamic `scopeDisplayName` on memories (ZERO raw `prj_...` IDs exposed).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {
    // ignore transient Windows handle release
  }
}

async function main() {
  const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
  const tmp = mkdtempSync(join(tmpdir(), "sf-m6-"));

  // Mock DSH 0.3.0 host ctx capturing waterfall hooks & registered tools
  const registeredTools = new Map();
  let capturedQuestionHook = null;
  let capturedQuestionOpts = null;
  const eventListeners = new Map();
  const liveAgents = new Map();

  // Real DSH 0.3.0-alpha.1 assertToolDefinition + supported JSON Schema verifier
  const SUPPORTED_SCHEMA_KEYS = new Set([
    "type", "oneOf", "properties", "required", "additionalProperties",
    "items", "enum", "const", "description", "title", "default",
  ]);
  function assertSupportedJsonSchema(node, path = "$") {
    assert.ok(node && typeof node === "object" && !Array.isArray(node), `${path}: schema must be object`);
    for (const key of Object.keys(node)) {
      assert.ok(SUPPORTED_SCHEMA_KEYS.has(key), `${path}: unsupported JSON Schema keyword "${key}"`);
    }
    if (node.properties) {
      for (const [k, v] of Object.entries(node.properties)) {
        assertSupportedJsonSchema(v, `${path}.properties.${k}`);
      }
    }
    if (node.items) assertSupportedJsonSchema(node.items, `${path}.items`);
    if (Array.isArray(node.oneOf)) {
      node.oneOf.forEach((branch, idx) => assertSupportedJsonSchema(branch, `${path}.oneOf[${idx}]`));
    }
  }
  function assertRealDshToolDefinition(def) {
    assert.equal(typeof def.name, "string");
    assert.ok(def.name.length > 0 && def.name !== "run_code");
    assert.equal(typeof def.description, "string");
    assert.ok(def.description.length > 0);
    assert.equal(def.parameters?.type, "object", `tool ${def.name} parameters must be JSON Schema object`);
    assertSupportedJsonSchema(def.parameters, `${def.name}.parameters`);
    assert.ok(def.output && typeof def.output === "object", `tool ${def.name} must declare output`);
    assert.equal(typeof def.output.render, "function", `tool ${def.name} must declare output.render`);
    assertSupportedJsonSchema(def.output.schema, `${def.name}.output.schema`);
    assert.equal(typeof def.execute, "function");
  }
  async function invokeToolReal(toolName, args) {
    const def = registeredTools.get(toolName);
    assert.ok(def, `Tool ${toolName} not registered`);
    const value = await def.execute(args);
    assert.ok(value && typeof value === "object" && !Array.isArray(value), `tool ${toolName} execute() must return plain JSON object`);
    assert.equal("content" in value && Array.isArray(value.content), false, `tool ${toolName} must NOT return legacy { content: [...] } wrapper`);
    const blocks = def.output.render(args, value);
    assert.ok(Array.isArray(blocks) && blocks.length > 0 && blocks[0].type === "text");
    assert.deepEqual(JSON.parse(blocks[0].text), value, `tool ${toolName} output.render must round-trip execute() value`);
    return value;
  }

  const mockCtx = {
    get(name) {
      if (name === "tools") {
        return {
          register(def) {
            assertRealDshToolDefinition(def);
            registeredTools.set(def.name, def);
            return () => registeredTools.delete(def.name);
          },
        };
      }
      if (name === "agents") {
        // Real DSH 0.3.0 AgentRegistry surface: ONLY get() and list() (NO .values())
        return {
          get(id) {
            return liveAgents.get(id);
          },
          list() {
            return [...liveAgents.values()];
          },
        };
      }
      return undefined;
    },
    on(eventName, handler, opts) {
      if (eventName === "user-questions/request") {
        capturedQuestionHook = handler;
        capturedQuestionOpts = opts;
      }
      let set = eventListeners.get(eventName);
      if (!set) { set = new Set(); eventListeners.set(eventName, set); }
      set.add(handler);
      return () => { set.delete(handler); };
    },
  };
  function emitHostEvent(eventName, payload) {
    const set = eventListeners.get(eventName);
    if (!set) return;
    for (const fn of [...set]) fn(payload);
  }

  try {
    const handle = hostMod.applyForTest(mockCtx, { dataDir: tmp, aiWorkerEnabled: false });
    let server = null;
    const memDb = new DatabaseSync(join(tmp, "memory.sqlite"));
    const corpusDb = new DatabaseSync(join(tmp, "corpus.sqlite"));
    try {
      const { engine, panelHandler } = handle;

      // Verify all 7 steering + analysis tools passed real assertToolDefinition with 0 registration errors
      assert.equal(handle.toolRegistrationErrors.length, 0, `Tool registration errors: ${handle.toolRegistrationErrors.join("; ")}`);
      for (const toolName of [
        "superfish_patrol_project",
        "superfish_bind_project_root",
        "superfish_answer_question",
        "superfish_escalate_question",
        "superfish_post_steering",
        "superfish_pull_analysis_batch",
        "superfish_report_analysis_batch",
      ]) {
        assert.ok(registeredTools.has(toolName), `Expected tool ${toolName} to be registered`);
      }
      assert.equal(capturedQuestionOpts?.prepend, true, "user-questions/request hook must set prepend: true");
      assert.equal(capturedQuestionOpts?.global, true, "user-questions/request hook must set global: true");

      // Verify runtime EngineForTools Proxy physically blocks privileged methods
      const toolsProxy = hostMod.createToolsEngineProxy(engine);
      for (const forbidden of [
        "adoptEvolutionProposal",
        "rejectEvolutionProposal",
        "freezeAvoid",
        "updateSettings",
        "createPolicy",
        "revokePolicy",
        "rollbackVaultImportBatch",
        "runHotBackup",
      ]) {
        assert.throws(() => toolsProxy[forbidden], /ENGINE_SCOPE_VIOLATION/, `EngineForTools proxy must block ${forbidden}`);
      }
      assert.throws(() => { toolsProxy.patrolProject = () => {}; }, /ENGINE_SCOPE_VIOLATION/);

      // ── Test 1: Schema v2.3 (control v3 / memory v2) + Auto-Derived Key + Multi-Directory Roots + Policy-Gated BOT Binding
      const health = engine.getHealth();
      assert.equal(health.ok, true);
      assert.ok(health.data.databases.control.version >= 6);
      assert.ok(health.data.databases.memory.version >= 5);

      const pmBot = engine.createBot({ name: "超级项目经理", whenText: "统筹总目标" }, "owner").data;
      const leaderA = engine.createBot({ name: "内容线负责人", whenText: "推进漫剧内容" }, "owner").data;
      const leaderB = engine.createBot({ name: "研发线负责人", whenText: "推进工程代码" }, "owner").data;
      const execBot = engine.createBot({ name: "分镜执行成员", whenText: "生成分镜提示词" }, "owner").data;

      // Create project WITHOUT raw key
      const proj = engine.createProject(
        { name: "AI 漫剧第一季", type: "content" },
        "owner",
      );
      assert.equal(proj.ok, true);
      assert.ok(/^[a-z0-9][a-z0-9_-]{1,63}$/.test(proj.data.key), `Auto-derived key invalid: ${proj.data.key}`);

      const detail0 = engine.getProjectDetail(proj.data.key);
      assert.equal(detail0.ok, true);
      assert.ok(detail0.data.steeringRoom, "Project creation must auto-create a Steering Room");

      // Create 2 streams with Team Leaders and display weights (70 / 30)
      const stA = engine.createStream({
        projectKey: proj.data.key,
        name: "内容线",
        weight: 70,
        actorId: "owner",
      }).data;
      const stB = engine.createStream({
        projectKey: proj.data.key,
        name: "开发线",
        weight: 30,
        actorId: "owner",
      }).data;

      // v3.1 — roles are provisioned through the unified three-factor gate (Bot + session title + role).
      const pmSess = engine.upsertSession({
        host: "dsh",
        sessionId: "dsh_pm_m6",
        botId: pmBot.botId,
        projectId: proj.data.projectId,
        title: "漫剧项目经理会话",
      }).data;
      const leaderSessA = engine.upsertSession({
        host: "dsh",
        sessionId: "dsh_leader_a",
        botId: leaderA.botId,
        projectId: proj.data.projectId,
        streamId: stA.streamId,
        title: "内容线负责人会话",
      }).data;
      const leaderSessB = engine.upsertSession({
        host: "dsh",
        sessionId: "dsh_leader_b",
        botId: leaderB.botId,
        projectId: proj.data.projectId,
        streamId: stB.streamId,
        title: "开发线负责人会话",
      }).data;
      assert.equal(
        engine.assignProjectRole({
          projectKey: proj.data.key,
          botId: pmBot.botId,
          role: "pm",
          sessionTitle: pmSess.title,
          sessionUid: pmSess.sessionUid,
          assignedBy: "owner",
        }).ok,
        true,
      );
      assert.equal(
        engine.assignProjectRole({
          projectKey: proj.data.key,
          botId: leaderA.botId,
          role: "leader",
          streamId: stA.streamId,
          sessionTitle: leaderSessA.title,
          sessionUid: leaderSessA.sessionUid,
          assignedBy: "owner",
        }).ok,
        true,
      );
      assert.equal(
        engine.assignProjectRole({
          projectKey: proj.data.key,
          botId: leaderB.botId,
          role: "leader",
          streamId: stB.streamId,
          sessionTitle: leaderSessB.title,
          sessionUid: leaderSessB.sessionUid,
          assignedBy: "owner",
        }).ok,
        true,
      );

      // Bind project-level root + stream-level sub-root
      // Hardening check: omitting actorKind (even with actorId="owner") defaults to "bot" and fails closed!
      const spoofedRootBind = engine.addProjectRoot({
        projectKey: proj.data.key,
        path: "I:/work/manju-spoof",
        label: "未声明身份尝试",
        actorId: "owner",
      });
      assert.equal(spoofedRootBind.ok, false, "Omitting actorKind must default-deny (never infer human from actorId='owner')");
      assert.equal(spoofedRootBind.code, "POLICY_DENIED");

      assert.equal(
        engine.addProjectRoot({
          projectKey: proj.data.key,
          path: "I:/work/manju",
          label: "主仓库",
          actorKind: "human",
          actorId: "owner",
        }).ok,
        true,
      );
      assert.equal(
        engine.addProjectRoot({
          projectKey: proj.data.key,
          path: "I:/work/manju/render-pipeline",
          label: "渲染工具目录",
          streamId: stB.streamId,
          actorKind: "human",
          actorId: "owner",
        }).ok,
        true,
      );

      // Longest-prefix matching: session under render-pipeline auto-binds to project AND stB!
      const autoSess = engine.upsertSession({
        host: "dsh",
        sessionId: "dsh_auto_prefix",
        botId: execBot.botId,
        cwd: "I:\\work\\manju\\render-pipeline\\ep01",
        title: "渲染管线调试",
      }).data;
      assert.equal(autoSess.projectId, proj.data.projectId);
      assert.equal(autoSess.streamId, stB.streamId);

      // Policy-gated BOT root binding via tool: DENIED before grant, ALLOWED after grant
      const deniedBind = await invokeToolReal("superfish_bind_project_root", {
        projectKey: proj.data.key,
        path: "I:/work/manju-assets",
        label: "素材库",
        botId: pmBot.botId,
      });
      assert.equal(deniedBind.error, "POLICY_DENIED");

      engine.createPolicy({
        subjectKind: "bot",
        subjectId: pmBot.botId,
        capability: "project.root.bind",
        scopeKind: "project",
        scopeId: proj.data.projectId,
        effect: "allow",
        grantedBy: "owner",
        humanApprovalVerified: true,
        reason: "授权项目经理自动挂载目录",
      });
      const okBind = await invokeToolReal("superfish_bind_project_root", {
        projectKey: proj.data.key,
        path: "I:/work/manju-assets",
        label: "素材库",
        botId: pmBot.botId,
      });
      assert.equal(okBind.path.toLowerCase(), "i:/work/manju-assets");
      console.log("  [1/5] Schema v2.3, EngineForTools proxy, assertToolDefinition, auto-key, multi-dir & policy-gated root bind OK");

      // ── Test 2: Two-Level Weighted Timeline Rollup + Key Results + PM Patrol
      const execSessA = engine.upsertSession({
        host: "dsh",
        sessionId: "dsh_exec_a",
        botId: execBot.botId,
        projectId: proj.data.projectId,
        streamId: stA.streamId,
        title: "第一集分镜执行",
      }).data;
      const execSessB = engine.upsertSession({
        host: "dsh",
        sessionId: "dsh_exec_b",
        botId: execBot.botId,
        projectId: proj.data.projectId,
        streamId: stB.streamId,
        title: "渲染脚本开发",
      }).data;

      // Stream A (weight 70): 2 done, 1 active, 1 blocked -> 0.50
      engine.syncTimelineTree({
        dshSessionId: execSessA.sessionId,
        dshTreeId: "tree_a",
        treeTitle: "内容线任务树",
        tasks: [
          { id: "a1", title: "剧本定稿", status: "done" },
          { id: "a2", title: "分镜草稿", status: "done" },
          { id: "a3", title: "提示词生成", status: "in_progress" },
          { id: "a4", title: "违禁词核查", status: "blocked" },
        ],
      });
      // Stream B (weight 30): 2 done -> 1.00
      engine.syncTimelineTree({
        dshSessionId: execSessB.sessionId,
        dshTreeId: "tree_b",
        treeTitle: "开发线任务树",
        tasks: [
          { id: "b1", title: "批量出图脚本", status: "done" },
          { id: "b2", title: "音画合成管线", status: "done" },
        ],
      });

      // Key Results (v3.1: Owner creates definitions; achieved only via Owner accepting delivery)
      const krA = engine.createKeyResult({
        projectKey: proj.data.key,
        streamId: stA.streamId,
        title: "第一集样片定稿",
        deliverable: "第一集样片成片",
        visibleOutcome: "可播放的样片链接",
        acceptance: "画面无穿帮且节奏达标",
        requiredKinds: ["link"],
        ownerBotId: leaderA.botId,
        actorId: "owner", humanApprovalVerified: true,
      });
      assert.equal(krA.ok, true, `create KR A failed: ${krA.code ?? ""} ${krA.message ?? ""}`);
      const krB = engine.createKeyResult({
        projectKey: proj.data.key,
        streamId: stB.streamId,
        title: "自动化渲染管线上线",
        deliverable: "自动化渲染管线",
        visibleOutcome: "渲染任务产出链接",
        acceptance: "连续 3 次渲染成功",
        requiredKinds: ["link"],
        ownerBotId: leaderB.botId,
        actorId: "owner", humanApprovalVerified: true,
      });
      assert.equal(krB.ok, true, `create KR B failed: ${krB.code ?? ""} ${krB.message ?? ""}`);
      const subA = engine.submitKeyResultDelivery({
        projectKey: proj.data.key,
        krId: krA.data.krId,
        kind: "link",
        target: "https://example.com/episode-1-sample",
        note: "样片链接",
        actorId: "owner", humanApprovalVerified: true,
      });
      assert.equal(subA.ok, true, `submit KR A delivery failed: ${subA.code ?? ""} ${subA.message ?? ""}`);
      const accA = engine.acceptKeyResultDelivery({
        projectKey: proj.data.key,
        krId: krA.data.krId,
        deliveryId: subA.data.delivery.deliveryId,
        actorId: "owner", humanApprovalVerified: true,
        note: "Owner 已验收样片",
      });
      assert.equal(accA.ok, true, `accept KR A delivery failed: ${accA.code ?? ""} ${accA.message ?? ""}`);
      assert.equal(accA.data.achieved, true);
      assert.equal(accA.data.keyResult.lifecycle, "achieved");
      const subB = engine.submitKeyResultDelivery({
        projectKey: proj.data.key,
        krId: krB.data.krId,
        kind: "link",
        target: "https://example.com/render-pipeline-demo",
        note: "管线演示链接",
        actorId: "owner", humanApprovalVerified: true,
      });
      assert.equal(subB.ok, true, `submit KR B delivery failed: ${subB.code ?? ""} ${subB.message ?? ""}`);
      const rejB = engine.rejectKeyResultDelivery({
        projectKey: proj.data.key,
        krId: krB.data.krId,
        deliveryId: subB.data.delivery.deliveryId,
        actorId: "owner", humanApprovalVerified: true,
        note: "需重新交付可核验的运行记录",
      });
      assert.equal(rejB.ok, true, `reject KR B delivery failed: ${rejB.code ?? ""} ${rejB.message ?? ""}`);
      assert.equal(rejB.data.keyResult.lifecycle, "rework");

      const detail1 = engine.getProjectDetail(proj.data.key).data;
      const stAView = detail1.streams.find((s) => s.streamId === stA.streamId);
      const stBView = detail1.streams.find((s) => s.streamId === stB.streamId);
      assert.equal(Math.round((stAView.progress.fraction ?? 0) * 100), 50);
      assert.equal(Math.round((stBView.progress.fraction ?? 0) * 100), 100);
      // Two-level weighted rollup: (0.5 * 70 + 1.0 * 30) / 100 = 0.65 (65%)!
      assert.equal(Math.round((detail1.project.progress.fraction ?? 0) * 100), 65);

      const patrol = await invokeToolReal("superfish_patrol_project", { projectKey: proj.data.key });
      assert.equal(patrol.keyResultsSummary.total, 2);
      assert.equal(patrol.keyResultsSummary.achieved, 1);
      assert.equal(patrol.keyResultsSummary.atRisk, 1);
      assert.ok(patrol.streams.some((s) => s.streamId === stA.streamId && s.alert?.includes("阻塞")));
      console.log("  [2/5] Two-level weighted timeline rollup (65%), Key Results & PM patrol OK");

      // ── Test 3: Real DSH 0.3.0 Tiered Question Interception & Blocking Promise
      // Start HTTP server to test human answer unblocking over real HTTP route too
      server = createServer((req, res) => void panelHandler(req, res));
      // `listen(0)` can hand out a Chromium/undici blocked port (bad port -> fetch failed); re-bind.
      {
        const FORBIDDEN_HTTP_PORTS = new Set([
          1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101,
          102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389,
          427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636,
          989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
          6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
        ]);
        let boundPort = 0;
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await new Promise((r) => server.listen(0, "127.0.0.1", r));
          const address = server.address();
          boundPort = address && typeof address === "object" ? address.port : 0;
          if (boundPort > 0 && !FORBIDDEN_HTTP_PORTS.has(boundPort)) break;
          await new Promise((r) => server.close(r));
          boundPort = 0;
        }
        if (boundPort === 0) throw new Error("verify-m6: could not bind a fetch-safe ephemeral port after 10 attempts");
      }
      const baseUrl = `http://127.0.0.1:${server.address().port}/superfish/api`;

      // Register an unrelated online session -> MUST NEVER receive misdirected steer when leader has no bound session!
      const unrelatedSteers = [];
      liveAgents.set("dsh_unrelated_99", {
        id: "dsh_unrelated_99",
        steer(msg) { unrelatedSteers.push(msg); },
      });

      // 3a. Execution BOT asks -> Promise suspends -> Team Leader answers -> Promise resolves!
      let nextCalled3a = false;
      const p3a = capturedQuestionHook(
        {
          agent: { id: execSessA.sessionId },
          callId: "call_3a",
          questions: [
            {
              id: "q_stack",
              header: "渲染格式",
              question: "分镜导出选 PNG 还是 WebP？",
              options: [{ label: "PNG 无损" }, { label: "WebP 轻量" }],
            },
          ],
        },
        async () => {
          nextCalled3a = true;
          return { answers: [] };
        },
      );

      // Give microtask a tick; verify Promise is still pending and ticket is `routed_to_leader`
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(nextCalled3a, false, "Intercepted execution question must NOT fall through to human immediately");
      assert.equal(unrelatedSteers.length, 0, "MUST NEVER steer an unrelated online session when leaderSessionUid is unset!");
      const openTickets3a = engine.listQuestionTickets({ projectId: proj.data.projectId, status: "routed_to_leader" }).data;
      assert.equal(openTickets3a.length, 1);
      const t3a = openTickets3a[0];

      await invokeToolReal("superfish_answer_question", {
        ticketId: t3a.ticketId,
        botId: leaderA.botId,
        answers: [{ id: "q_stack", selected: ["PNG 无损"], custom: "保持后期调色精度" }],
      });
      const resolved3a = await p3a;
      assert.deepEqual(resolved3a.answers[0].selected, ["PNG 无损"]);
      assert.equal(resolved3a.answers[0].custom, "保持后期调色精度");

      // Bind real leader session to stA & mount live agent -> verify exact leader match + valid DSH UserMessage
      assert.equal(
        engine.updateStreamLeader(proj.data.key, stA.streamId, leaderA.botId, "owner", leaderSessA.sessionUid, undefined, leaderSessA.title).ok,
        true,
      );
      const leaderSteers = [];
      liveAgents.set("dsh_leader_a", {
        id: "dsh_leader_a",
        steer(msg) { leaderSteers.push(msg); },
      });

      // 3b. Leader escalates to Human (`awaiting_human`) -> stays blocked -> Human HTTP answers -> unblocks!
      let settled3b = false;
      const p3b = capturedQuestionHook(
        {
          agent: { id: execSessA.sessionId },
          callId: "call_3b",
          questions: [
            {
              id: "q_style",
              header: "美术方向",
              question: "主角服装改成国潮赛博风还是延续古风？",
              options: [{ label: "国潮赛博" }, { label: "延续古风" }],
            },
          ],
        },
        async () => ({ answers: [] }),
      ).then((res) => {
        settled3b = true;
        return res;
      });

      await new Promise((r) => setTimeout(r, 25));
      assert.equal(unrelatedSteers.length, 0, "Unrelated session must STILL receive 0 steers");
      assert.equal(leaderSteers.length, 1, "Exact matched leader agent must receive steer via agents.get()/list()");
      assert.ok(leaderSteers[0].id?.startsWith("msg_sf_"), "Steer UserMessage must have valid msg_sf_ id");
      assert.equal(leaderSteers[0].role, "user");
      assert.equal(leaderSteers[0].source?.kind, "user");
      assert.equal(leaderSteers[0].content?.[0]?.type, "text");

      const t3b = engine.listQuestionTickets({ projectId: proj.data.projectId, status: "routed_to_leader" }).data[0];
      assert.ok(t3b);

      await invokeToolReal("superfish_escalate_question", {
        ticketId: t3b.ticketId,
        target: "human",
        leaderContext: "这会影响整季 IP 视觉调性，需要您亲自定调",
        recommendation: "建议延续古风以保持已有素材一致性",
        botId: leaderA.botId,
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(settled3b, false, "Escalated ticket MUST keep execution BOT physically blocked until human answers");
      assert.equal(engine.getQuestionTicket(t3b.ticketId).data.status, "awaiting_human");

      // Human answers via panel HTTP API
      const httpAnsRes = await fetch(`${baseUrl}/questions/${encodeURIComponent(t3b.ticketId)}/answer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          actorKind: "human",
          answers: [{ id: "q_style", selected: ["延续古风"] }],
        }),
      });
      assert.equal(httpAnsRes.status, 200);
      const resolved3b = await p3b;
      assert.equal(settled3b, true);
      assert.deepEqual(resolved3b.answers[0].selected, ["延续古风"]);

      // 3c. High-risk approval carve-out (`intent.kind === 'approval'`) bypasses straight to next()!
      let nextCalled3c = false;
      const res3c = await capturedQuestionHook(
        {
          agent: { id: execSessA.sessionId },
          callId: "call_3c",
          questions: [
            { id: "q_apr", question: "是否允许执行 rm -rf？", intent: { kind: "approval" } },
          ],
        },
        async () => {
          nextCalled3c = true;
          return { answers: [{ id: "q_apr", selected: ["拒绝"] }] };
        },
      );
      assert.equal(nextCalled3c, true, "High-risk approval questions MUST bypass leader interception straight to human");
      assert.deepEqual(res3c.answers[0].selected, ["拒绝"]);

      // 3d. agent/disposed cleanup prevents pending map leak!
      const p3d = capturedQuestionHook(
        {
          agent: { id: execSessA.sessionId },
          wait: { callId: "call_3d" },
          questions: [{ id: "q_disp", question: "会话被销毁时挂起清理测试？" }],
        },
        async () => ({ answers: [] }),
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(handle.questionRouter.getPendingCount(), 1);
      emitHostEvent("agent/disposed", { agent: { id: execSessA.sessionId } });
      await assert.rejects(() => p3d, (err) => err?.code === "ASK_ABORTED");
      assert.equal(handle.questionRouter.getPendingCount(), 0, "agent/disposed must clean up pending map");

      // 3e. Short pendingTimeoutMs auto-escalates to awaiting_human, falls through to human, and cleans pending map!
      let timeoutHook = null;
      const shortRouter = hostMod.installQuestionWaterfall({
        ctx: {
          on(ev, fn) {
            if (ev === "user-questions/request") timeoutHook = fn;
            return () => {};
          },
        },
        engine,
        pendingTimeoutMs: 60,
      });
      try {
        let fallbackCalled = false;
        const res3e = await timeoutHook(
          {
            agent: { id: execSessA.sessionId },
            wait: { callId: "call_3e" },
            questions: [{ id: "q_to", question: "超时释放防泄漏测试？" }],
          },
          async () => {
            fallbackCalled = true;
            return { answers: [{ id: "q_to", selected: ["人类超时兜底"] }] };
          },
        );
        assert.equal(fallbackCalled, true, "Timeout must release suspension and fall back to human next()");
        assert.deepEqual(res3e.answers[0].selected, ["人类超时兜底"]);
        assert.equal(shortRouter.getPendingCount(), 0, "Timeout must clean up pending map");
      } finally {
        shortRouter.dispose();
      }
      console.log("  [3/5] DSH 0.3.0 tiered question interception (exact leader / no missteer / dispose & timeout cleanup) OK");

      // ── Test 4: All 7 Archival Governance Mechanisms
      // 4a + 4f: Pure factual Edit-then-Adopt + explicit evidenceBasis
      const editProp = engine.proposeEvolutionItem({
        scopeId: "rate-test",
        kind: "procedure",
        title: "分镜出图核对流程",
        body: "第一行：核对角色脸型。\n第二行：随便出图即可。",
        proposedBy: "worker:review",
        autoPreflight: true,
      }).data;
      assert.equal(editProp.riskTier, "medium");
      assert.ok(editProp.storyCard.evidenceBasis.length > 5, "Story card must include evidenceBasis");

      const adoptedEdit = engine.adoptEvolutionProposal({
        proposalId: editProp.proposalId,
        editedBody: "第一行：核对角色脸型。\n第二行：必须检查手部细节与光影一致性。",
        actorId: "owner",
      });
      assert.equal(adoptedEdit.ok, true);
      const editSigRow = memDb
        .prepare("SELECT payload_json FROM mem_outcome_signals WHERE signal_id = ?")
        .get(adoptedEdit.data.signalId);
      const editSigPayload = JSON.parse(String(editSigRow.payload_json));
      assert.equal(editSigPayload.changedLines, 1);
      assert.ok(editSigPayload.originalExcerpt.includes("随便出图即可"));
      assert.ok(editSigPayload.editedExcerpt.includes("必须检查手部细节"));

      // 4b: Soft rate-limiting (`<= 3` ready per scope) + auto-promotion
      const p1 = engine.proposeEvolutionItem({ scopeId: "rate-scope", kind: "lesson", title: "限流条目一", body: "这是第一条合法的实战教训说明文本。", proposedBy: "worker:a" }).data;
      const p2 = engine.proposeEvolutionItem({ scopeId: "rate-scope", kind: "lesson", title: "限流条目二", body: "这是第二条合法的实战教训说明文本。", proposedBy: "worker:a" }).data;
      const p3 = engine.proposeEvolutionItem({ scopeId: "rate-scope", kind: "preference", title: "限流条目三", body: "这是第三条合法的个人偏好说明文本。", proposedBy: "worker:a" }).data;
      const p4 = engine.proposeEvolutionItem({ scopeId: "rate-scope", kind: "lesson", title: "限流条目四", body: "这是第四条合法的实战教训应被软限流。", proposedBy: "worker:a" }).data;
      assert.equal(p1.readyState, "ready");
      assert.equal(p2.readyState, "ready");
      assert.equal(p3.readyState, "ready");
      assert.equal(p4.readyState, "brewing", "4th proposal in same scope must be soft rate-limited!");
      assert.equal(p4.preflight?.rateLimited, true);
      assert.equal(p1.riskTier, "low");

      // Adopt p1 -> p4 auto-promotes into ready!
      engine.adoptEvolutionProposal({ proposalId: p1.proposalId, actorId: "owner" });
      assert.equal(engine.getEvolutionProposal(p4.proposalId).data.readyState, "ready", "Rate-limited 4th item must auto-promote after adopting 1st!");

      // 4c: Standalone High-Risk Approval in Evolution Inbox + HTTP decide
      const outApr = engine.requestOutboundApproval({
        executorId: "exe_webhook_1",
        summary: "向飞书群发送周报（高风险外发）",
        requestedBy: pmBot.botId,
      }).data;
      const inboxBefore = engine.getEvolutionInbox().data;
      assert.ok(inboxBefore.highRiskApprovals.some((a) => a.approvalId === outApr.approvalId));
      const decideRes = await fetch(`${baseUrl}/approvals/${encodeURIComponent(outApr.approvalId)}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approved", actor: "owner" }),
      });
      assert.equal(decideRes.status, 200);
      assert.equal(engine.getEvolutionInbox().data.highRiskApprovals.some((a) => a.approvalId === outApr.approvalId), false);

      // 4d: Function maturity stats + Unmount is a normal operation (NO negative feedback or auto-case)
      const fnCreated = engine.createFunction({
        slug: "storyboard-qc",
        name: "分镜质检",
        summary: "检查画面连贯性与违禁词",
        doesNotCover: ["商业合同法务审核"],
        status: "published",
      }, "owner").data;
      engine.mountBotFunction(execBot.botId, fnCreated.functionId, "mount", "owner");
      engine.recordFunctionOutcome(fnCreated.functionId, true, "首集通过", "owner");
      const unmountRes = engine.unmountBotFunction(execBot.botId, fnCreated.functionId, "owner");
      assert.equal(unmountRes.ok, true);
      assert.equal(unmountRes.data.signalId, null, "Unmount must NOT emit a negative feedback signal");
      const fnBrief = engine.listFunctions().data.find((f) => f.functionId === fnCreated.functionId);
      assert.equal(fnBrief.totalMountedEver, 1);
      assert.equal(fnBrief.unmountCount, 1);
      assert.equal(fnBrief.executionCount, 1);
      assert.equal(fnBrief.successCount, 1);
      const unmountSigCount = Number(
        memDb
          .prepare("SELECT count(*) AS n FROM mem_outcome_signals WHERE target_kind = 'bot_function_unmount'")
          .get()?.n ?? 0,
      );
      assert.equal(unmountSigCount, 0, "Unmount must NOT write bot_function_unmount rows to mem_outcome_signals");
      const fnDetailAfterUnmount = engine.getFunctionDetail(fnCreated.functionId).data;
      assert.equal(fnDetailAfterUnmount.cases.length, 0, "Unmount must NOT auto-create negative cases in sf_function_cases");

      // 4e: Controlled DECIDER_KINDS validation
      const badDec = engine.upsertDecider(
        { kind: "arbitrary_kind", tierTag: "standard", targetKind: "model", targetRef: "model:test" },
        "owner",
      );
      assert.equal(badDec.ok, false);
      assert.equal(badDec.code, "INVALID_DECIDER_KIND");
      const goodDec = engine.upsertDecider(
        { kind: "distill", tierTag: "standard", targetKind: "model", targetRef: "model:deepseek-chat" },
        "owner",
      );
      assert.equal(goodDec.ok, true);

      // 4g: Externalized Resumable Vault & Corpus Analysis Groups + Recursion Guard
      engine.ingestVaultBatch({
        sourceKind: "markdown",
        sourceLabel: "测试知识库",
        files: [
          { relPath: "10-漫剧/镜头语言.md", content: "# 镜头语言\n推拉摇移与微表情指导。" },
          { relPath: "80-资料库/系统脚本.md", content: "# 系统脚本\n硬盘检查修复指南。" },
        ],
        actorId: "owner",
      });
      const pulledVault = await invokeToolReal("superfish_pull_analysis_batch", { groupKind: "vault_analysis", batchSize: 10 });
      assert.equal(pulledVault.items.length, 2);

      const memCountBeforeAnalysis = engine.listMemories().data.length;
      const reportedVault = await invokeToolReal("superfish_report_analysis_batch", {
        batchId: pulledVault.batch.batchId,
        classifications: [
          { docId: pulledVault.items[0].docId, category: "漫剧方法论", summary: "分镜与镜头运动规范" },
        ],
        proposals: [
          {
            scopeId: "storyboard-qc",
            kind: "lesson",
            title: "漫剧微表情先定情绪曲线",
            body: "写分镜提示词前先标明角色情绪转折点，避免面部僵硬。",
          },
        ],
        actorId: "vault_analyst_bot",
      });
      assert.equal(reportedVault.classificationsSaved, 1);
      assert.equal(reportedVault.proposalsCreated, 1);
      // Verify category wrote back cleanly AND proposal did NOT bypass DecisionHub into mem_entries!
      assert.equal(engine.listMemories().data.length, memCountBeforeAnalysis, "Analysis proposals must NEVER bypass mem_admissions into mem_entries!");
      const vaultDocsAfter = engine.listVaultDocs().data;
      assert.ok(vaultDocsAfter.some((d) => d.category === "漫剧方法论"));

      // Seed corpus.sqlite with 2 normal segments + 2 analyst session segments (verify recursion exclusion & zero corpus mutation!)
      const analystSess = engine.upsertSession({
        host: "dsh",
        sessionId: "host_analyst_01",
        botId: pmBot.botId,
        title: "语料分析会话",
      }).data;
      corpusDb
        .prepare("INSERT INTO corpus_session (host, session_id, sid8, title) VALUES ('dsh', 'host_normal_01', 'norm0001', '日常会话')")
        .run();
      corpusDb
        .prepare("INSERT INTO corpus_session (host, session_id, sid8, title) VALUES ('dsh', 'host_analyst_01', 'anly0001', '分析会话')")
        .run();
      const insSeg = corpusDb.prepare(
        `INSERT INTO corpus_segment
         (host, session_id, loc, part, role, occurred_at, text, chars, raw_sha256, stored_sha256, byte_from, byte_to, offset_space, ingested_at, fts_tokens)
         VALUES (?, ?, ?, 0, 'user', '2026-12-12T00:00:00.000Z', ?, 10, '0000', '0000', 0, 10, 'utf8', '2026-12-12T00:00:00.000Z', '')`,
      );
      insSeg.run("dsh", "host_normal_01", "L1", "这是一段高价值历史复盘记录");
      insSeg.run("dsh", "host_normal_01", "L2", "嗯嗯好的知道了");
      insSeg.run("dsh", "host_analyst_01", "L1", "分析会话自己的内部对话绝不能被再次分析");
      insSeg.run("dsh", "host_analyst_01", "L2", "分析会话递归测试第二段");

      const pulledCorpus = await invokeToolReal("superfish_pull_analysis_batch", {
        groupKind: "corpus_triage",
        batchSize: 50,
        analystSessionUid: analystSess.sessionUid,
      });
      // MUST exclude both segments from host_analyst_01!
      assert.equal(pulledCorpus.items.length, 2, "Recursion guard must exclude analyst session segments!");
      assert.ok(pulledCorpus.items.every((it) => it.sessionId === "host_normal_01"));

      const repCorpus = await invokeToolReal("superfish_report_analysis_batch", {
        batchId: pulledCorpus.batch.batchId,
        triageVerdicts: [
          { segmentId: pulledCorpus.items[0].segmentId, verdict: "high_value", reason: "有方法论沉淀" },
          { segmentId: pulledCorpus.items[1].segmentId, verdict: "junk", reason: "寒暄噪音" },
        ],
        actorId: "corpus_analyst_bot",
      });
      assert.equal(repCorpus.triageSaved, 2);
      // corpus.sqlite still untouched (4 original segments)
      assert.equal(Number(corpusDb.prepare("SELECT count(*) AS n FROM corpus_segment").get().n), 4);

      // Stage 2 deep distill pulls ONLY high_value (1 segment)
      const pulledDistill = await invokeToolReal("superfish_pull_analysis_batch", { groupKind: "corpus_distill", batchSize: 20 });
      assert.equal(pulledDistill.items.length, 1);
      assert.equal(pulledDistill.items[0].segmentId, pulledCorpus.items[0].segmentId);
      console.log("  [4/5] All 7 archival governance mechanisms & resumable analysis groups OK");

      // ── Test 5: Dynamic Human-Readable `scopeDisplayName` (Zero Raw `prj_...`)
      const memRes = engine.writeMemory({
        scopeKind: "project",
        scopeId: proj.data.projectId,
        kind: "rule",
        title: "测试动态项目名展示",
        body: "前端展示记忆归属范围时必须动态解析真实项目名称，绝不裸露 prj_ 编码。",
        createdByKind: "human",
        createdById: "owner",
      });
      assert.equal(memRes.ok, true);
      assert.equal(memRes.data.entry.scopeDisplayName, "项目 · AI 漫剧第一季");
      assert.equal(memRes.data.entry.scopeDisplayName.includes("prj_"), false);
      console.log("  [5/5] Dynamic human-readable scopeDisplayName (zero raw machine IDs) OK");

      console.log(`verify-m6 PASS (Node ${process.version})`);
    } finally {
      try { memDb.close(); } catch { /* ignore */ }
      try { corpusDb.close(); } catch { /* ignore */ }
      if (server) await new Promise((r) => server.close(r));
      handle.dispose();
    }
  } finally {
    safeRm(tmp);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
