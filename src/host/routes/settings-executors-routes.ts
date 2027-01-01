/**
 * LLM Models Catalog, Settings, Budgets, Deciders, Executors, 6-Layer Policies, Backups & Flagship Preset
 * HTTP Routes (`src/host/routes/settings-executors-routes.ts`).
 */
import {
  listNormalizedLlmCatalog,
  type DshAgentDefaultModelLike,
  type DshLlmRuntimeLike,
} from "../../app/llm-runtime-helper.ts";
import type { ActorKind } from "../../domain/executors-policy.ts";
import type { Effect } from "../../domain/types.ts";
import {
  DEFAULT_THEME_PALETTE,
  effectiveTheme,
  resolveThemePalette,
  type ThemeTokens,
} from "../../shared/theme-colors.ts";
import { safeService } from "../host-ctx.ts";
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";

interface OverviewThemeColors {
  readonly pref: typeof DEFAULT_THEME_PALETTE;
  readonly effective: { readonly light: ThemeTokens; readonly dark: ThemeTokens };
  readonly source: "saved" | "default" | "unavailable";
}

function defaultThemeColors(): OverviewThemeColors {
  return {
    pref: DEFAULT_THEME_PALETTE,
    effective: {
      light: effectiveTheme(DEFAULT_THEME_PALETTE, "light").tokens,
      dark: effectiveTheme(DEFAULT_THEME_PALETTE, "dark").tokens,
    },
    source: "default",
  };
}

function readOverviewThemeColors(rctx: RouteContext): OverviewThemeColors {
  try {
    const stored = rctx.deps.engine.getSetting("theme_colors");
    if (!stored.ok) return { ...defaultThemeColors(), source: "unavailable" };
    if (!stored.data) return defaultThemeColors();
    const pref = resolveThemePalette(stored.data);
    return {
      pref,
      effective: {
        light: effectiveTheme(pref, "light").tokens,
        dark: effectiveTheme(pref, "dark").tokens,
      },
      source: "saved",
    };
  } catch {
    return { ...defaultThemeColors(), source: "unavailable" };
  }
}

export async function tryHandleSettingsExecutorsRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath, seg, isOwner, deps } = rctx;

  if (method === "GET" && subpath === "/llm/models") {
    const llmSvc = deps.llm ?? safeService<DshLlmRuntimeLike>(deps.ctx, "llm");
    const defaultModelSvc =
      deps.agentDefaultModel ?? safeService<DshAgentDefaultModelLike>(deps.ctx, "agentDefaultModel");
    // v2.6: `?refresh=1` (settings "刷新模型" button) bypasses the SWR cache and re-probes now,
    // still capped by the 3 s per-provider timeout.
    const forceRefresh = rctx.sp.get("refresh") === "1";
    const catalog = await listNormalizedLlmCatalog(
      {
        llm: llmSvc,
        agentDefaultModel: defaultModelSvc,
      },
      forceRefresh ? { forceRefresh: true } : undefined,
    );
    rctx.sendJson(200, true, catalog, null);
    return true;
  }

  if (method === "GET" && subpath === "/settings/overview") {
    const quietSetting = deps.engine.getSetting("quiet_mode");
    const autoAnswerSetting = deps.engine.getSetting("auto_answer_questions");
    const themeSetting = deps.engine.getSetting("theme_mode");
    const budgets = deps.engine.listBudgets();
    const deciders = deps.engine.listDeciders();
    const executors = deps.engine.listExecutors();
    const policies = deps.engine.listPolicies();
    const audits = deps.engine.listAudits(50);
    const backups = deps.engine.listBackups();
    const themeColors = readOverviewThemeColors(rctx);
    rctx.sendJson(200, true, {
      prefs: {
        quietMode: Boolean(quietSetting.ok && quietSetting.data?.enabled === true),
        autoAnswerQuestions: Boolean(autoAnswerSetting.ok && autoAnswerSetting.data?.enabled === true),
        themeMode:
          themeSetting.ok && typeof themeSetting.data?.mode === "string"
            ? themeSetting.data.mode
            : "auto",
        themeColors,
      },
      budgets: budgets.ok ? budgets.data : [],
      deciders: deciders.ok ? deciders.data : [],
      executors: executors.ok ? executors.data : [],
      policies: policies.ok ? policies.data : [],
      audits: audits.ok ? audits.data : [],
      backups: backups.ok ? backups.data : [],
    }, null);
    return true;
  }

  if (method === "POST" && subpath === "/settings/prefs") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    const collectedEffects: Effect[] = [];

    if (typeof b.quietMode === "boolean") {
      const r = deps.engine.updateSettings("quiet_mode", { enabled: b.quietMode }, actor, attr);
      if (!r.ok) {
        await rctx.respondDomain(r);
        return true;
      }
      collectedEffects.push(...r.effects);
    }
    if (typeof b.autoAnswerQuestions === "boolean") {
      const r = deps.engine.updateSettings("auto_answer_questions", { enabled: b.autoAnswerQuestions }, actor, attr);
      if (!r.ok) {
        await rctx.respondDomain(r);
        return true;
      }
      collectedEffects.push(...r.effects);
    }
    if (b.themeMode === "auto" || b.themeMode === "light" || b.themeMode === "dark") {
      const r = deps.engine.updateSettings("theme_mode", { mode: b.themeMode }, actor, attr);
      if (!r.ok) {
        await rctx.respondDomain(r);
        return true;
      }
      collectedEffects.push(...r.effects);
    }

    if (collectedEffects.length > 0) {
      await deps.outbox.flush(collectedEffects);
    }
    rctx.sendJson(200, true, { saved: true }, null);
    return true;
  }

  if (method === "POST" && subpath === "/settings/budget") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.setBudgetLimit(
        String(b.scope ?? "global"),
        Number(b.limitUnits ?? 8),
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
    );
    return true;
  }

  if (method === "POST" && subpath === "/settings/deciders") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.upsertDecider(
        {
          deciderId: typeof b.deciderId === "string" ? b.deciderId : undefined,
          kind: String(b.kind ?? "review"),
          tierTag: String(b.tierTag ?? "standard"),
          targetKind: b.targetKind === "impl" ? "impl" : "model",
          targetRef: String(b.targetRef ?? ""),
          enabled: b.enabled !== false,
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
      201,
    );
    return true;
  }

  // v2.6: `DELETE /settings/deciders/:deciderId` — FK-safe decider removal.
  //   200 (deleted, historical AI tasks detached) / 404 (DECIDER_NOT_FOUND) / 409 (DECIDER_IN_USE:
  //   a `running` task still references it, so detaching the FK would violate `sf_ai_tasks`' CHECK).
  if (
    method === "DELETE"
    && seg.length === 3
    && seg[0] === "settings"
    && seg[1] === "deciders"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    // A DELETE may legitimately carry no body at all: `readJsonBody` resolves to `{}` for that case,
    // so this stays a single tolerant read and only a genuinely malformed body is rejected (400).
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    await rctx.respondDomain(
      deps.engine.deleteDecider(seg[2]!, actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  if (method === "GET" && subpath === "/executors") {
    await rctx.respondDomain(deps.engine.listExecutors());
    return true;
  }

  if (method === "POST" && subpath === "/executors") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const kind = ["cli_codex", "cli_kimi", "cli_claude", "cli_custom", "channel_webhook"].includes(String(b.kind))
      ? (String(b.kind) as "cli_codex" | "cli_kimi" | "cli_claude" | "cli_custom" | "channel_webhook")
      : "cli_custom";
    const cwdPolicy = ["project_root", "explicit", "readonly"].includes(String(b.cwdPolicy))
      ? (String(b.cwdPolicy) as "project_root" | "explicit" | "readonly")
      : "project_root";
    const capabilityTier = ["local", "remote", "restricted"].includes(String(b.capabilityTier))
      ? (String(b.capabilityTier) as "local" | "remote" | "restricted")
      : "local";
    await rctx.respondDomain(
      deps.engine.upsertExecutor(
        {
          executorId: typeof b.executorId === "string" ? b.executorId : undefined,
          kind,
          name: String(b.name ?? ""),
          command: String(b.command ?? ""),
          args: Array.isArray(b.args) ? b.args.map(String) : [],
          cwdPolicy,
          capabilityTier,
          enabled: b.enabled !== false,
          config: (b.config && typeof b.config === "object" ? b.config : {}) as Record<string, unknown>,
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
      201,
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "executors" && seg[2] === "probe" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    if (!deps.executorRunner) {
      rctx.sendJson(503, false, null, { code: "RUNNER_UNAVAILABLE", message: "Executor runner not attached" });
      return true;
    }
    const probe = await deps.executorRunner.probe(seg[1]!);
    rctx.sendJson(200, true, probe, null);
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "executors" && seg[2] === "dispatch" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    if (!deps.executorRunner) {
      rctx.sendJson(503, false, null, { code: "RUNNER_UNAVAILABLE", message: "Executor runner not attached" });
      return true;
    }
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actorKind = ["human", "principal", "citizen", "bot", "worker", "plugin", "panel"].includes(String(b.actorKind))
      ? (String(b.actorKind) as ActorKind)
      : "human";
    const actor = rctx.actorFromBody(b, isOwner);
    const out = await deps.executorRunner.dispatch({
      executorId: seg[1]!,
      actorKind,
      actorId: actor,
      cwd: typeof b.cwd === "string" ? b.cwd : undefined,
      extraArgs: Array.isArray(b.extraArgs) ? b.extraArgs.map(String) : undefined,
      dryRun: b.dryRun !== false,
      humanApprovalId: typeof b.humanApprovalId === "string" ? b.humanApprovalId : undefined,
      humanConfirmed: b.humanConfirmed === true,
      verifiedHumanOwner: isOwner,
      summary: typeof b.summary === "string" ? b.summary : undefined,
      attribution: {
        actorKind,
        actorId: actor,
        onBehalfOf: isOwner ? "human:owner" : null,
        recordedBy: "panel:http",
        delegationRef: typeof b.humanApprovalId === "string" ? b.humanApprovalId : null,
      },
    });
    rctx.sendJson(out.ok ? 200 : 403, out.ok, out, out.ok ? null : { code: out.code, message: out.message });
    return true;
  }

  if (method === "DELETE" && seg.length === 2 && seg[0] === "executors" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    await rctx.respondDomain(
      deps.engine.deleteExecutor(seg[1]!, "owner", rctx.panelAttribution(isOwner, "owner")),
    );
    return true;
  }

  if (method === "GET" && subpath === "/policies") {
    await rctx.respondDomain(deps.engine.listPolicies());
    return true;
  }

  if (method === "POST" && subpath === "/policies") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    const subjectKind = ["principal", "citizen", "bot", "worker", "plugin", "panel"].includes(String(b.subjectKind))
      ? (String(b.subjectKind) as "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel")
      : "bot";
    const scopeKind = ["project", "stream", "repo", "worktree", "doc", "session", "memory_scope", "channel", "host", "global"].includes(String(b.scopeKind))
      ? (String(b.scopeKind) as "project" | "stream" | "repo" | "worktree" | "doc" | "session" | "memory_scope" | "channel" | "host" | "global")
      : "global";
    await rctx.respondDomain(
      deps.engine.createPolicy({
        subjectKind,
        subjectId: String(b.subjectId ?? ""),
        capability: String(b.capability ?? ""),
        scopeKind,
        scopeId: typeof b.scopeId === "string" ? b.scopeId : "*",
        effect: b.effect === "deny" ? "deny" : "allow",
        grantedBy: actor,
        reason: typeof b.reason === "string" ? b.reason : "",
        actorKind: attr.actorKind,
        humanApprovalVerified: isOwner,
        attribution: attr.attribution,
      }),
      201,
    );
    return true;
  }

  // Support both `DELETE /policies/:id` and `POST /policies/:id/revoke` (owner-gated!)
  if (
    (method === "DELETE" && seg.length === 2 && seg[0] === "policies" && SAFE_ID_RE.test(seg[1]!))
    || (method === "POST" && seg.length === 3 && seg[0] === "policies" && seg[2] === "revoke" && SAFE_ID_RE.test(seg[1]!))
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    await rctx.respondDomain(
      deps.engine.revokePolicy(
        seg[1]!,
        actor,
        typeof parsedBody.body.reason === "string" ? parsedBody.body.reason : undefined,
        rctx.panelAttribution(isOwner, actor),
      ),
    );
    return true;
  }

  // Owner-gated policy evaluation; defaults to pure evaluation (writeAudit=false) unless owner explicitly opts in.
  if (method === "POST" && subpath === "/policies/evaluate") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actorKind = ["human", "principal", "citizen", "bot", "worker", "plugin", "panel"].includes(String(b.actorKind))
      ? (String(b.actorKind) as ActorKind)
      : "bot";
    const scopeKind = ["project", "stream", "repo", "worktree", "doc", "session", "memory_scope", "channel", "host", "global"].includes(String(b.scopeKind))
      ? (String(b.scopeKind) as "project" | "stream" | "repo" | "worktree" | "doc" | "session" | "memory_scope" | "channel" | "host" | "global")
      : "global";
    await rctx.respondDomain(
      deps.engine.evaluatePolicy({
        actorKind,
        actorId: String(b.actorId ?? ""),
        capability: String(b.capability ?? ""),
        scopeKind,
        scopeId: String(b.scopeId ?? "*"),
        humanApprovalVerified: isOwner && b.humanApprovalVerified === true,
        writeAudit: isOwner && b.writeAudit === true,
        attribution: {
          actorKind,
          actorId: String(b.actorId ?? "unknown"),
          onBehalfOf: isOwner ? "human:owner" : null,
          recordedBy: "panel:http",
          delegationRef: null,
        },
      }),
    );
    return true;
  }

  if (method === "POST" && subpath === "/backup/run") {
    if (!rctx.requireOwner()) return true;
    const bodyRes = await rctx.readJsonBodyOrReply();
    if (!bodyRes) return true;
    const actor = rctx.actorFromBody(bodyRes.body, isOwner);
    const { includeCorpus } = bodyRes.body;
    const backupRes = await deps.engine.runBackup(actor, {
      ...rctx.panelAttribution(isOwner, actor),
      ...(typeof includeCorpus === "boolean" ? { includeCorpus } : {}),
    });
    await rctx.respondDomain(backupRes, 201);
    return true;
  }

  if (method === "POST" && subpath === "/flagship/apply-preset") {
    if (!rctx.requireOwner()) return true;
    const bodyRes = await rctx.readJsonBodyOrReply();
    if (!bodyRes) return true;
    const actor = rctx.actorFromBody(bodyRes.body, isOwner);
    await rctx.respondDomain(
      deps.engine.applyFlagshipPreset(actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  return false;
}
