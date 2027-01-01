/**
 * DSH 0.3.0-alpha.1 AI Memory Write Native Tool (`src/host/memory-tools.ts`).
 *
 * Encapsulates:
 *  - `superfish_remember` (Phase C1 · Decision B: 1+3)
 *
 * Hard security & cognitive invariants:
 *  - Strict DSH `assertSupportedJsonSchema` whitelist (only `type`, `properties`, `required`,
 *    `additionalProperties`, `items`, `enum`, `const`, `description`).
 *  - NEVER exposes `aiVisible`, `status`, or `scopeKind="session"`.
 *  - NEVER allows `kind="episode"` (session work logs remain in host text layer).
 *  - Authoritative actor binding via `resolveTrustedToolActor(..., { sensitive: true })`.
 *  - Unresolved scope (e.g. caller not bound to a real BOT without explicit project/role scope)
 *    fails loudly with `MEMORY_SCOPE_UNRESOLVED` and writes zero rows.
 */
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import {
  evaluateSizeGate,
  evaluateStructureGate,
} from "../domain/admission-gates.ts";
import { isEvolutionProposalKind, uniqueProposalTags } from "../domain/decision-evolution.ts";
import type { EngineForTools } from "../domain/engine.ts";
import { isToolCarrier } from "../domain/bots-functions.ts";
import { isPrivateKeyRedactionRule, redactCorpusText } from "../domain/redact.ts";
import {
  AI_REMEMBER_ALLOWED_KINDS,
  defaultDecayClassForMemoryKind,
  isAiRememberAllowedKind,
  resolveMemoryScope,
  type MemoryScopeKind,
} from "../domain/memory-scope.ts";
import {
  DEFAULT_TOOL_OUTPUT,
  resolveTrustedToolActor,
  toLosslessJsonObject,
  toolErrorResponse,
  type DshToolDefinitionLike,
  type DshToolExecContextLike,
} from "./tool-primitives.ts";

export interface MemoryToolsDeps {
  readonly engine: EngineForTools;
  readonly outbox?: EffectsOutbox;
}

export function buildMemoryToolDefinitions(
  deps: MemoryToolsDeps,
): readonly DshToolDefinitionLike[] {
  return [
    {
      name: "superfish_remember",
      description:
        "向 SuperFish 记忆库写入一条结构化长期记忆（支持修订/取代既有条目并自动建立 supersedes 关系）。" +
        "bot（当前会话绑定 BOT）与 project 域可直接写入并记录安全审计日志；role（共享职能域）不会直写生效，而是提交给你确认准入的提案（返回提案编号，可在「待拍板」处理）。" +
        "role 共享域提案仅支持 rule/lesson/procedure/preference；identity/fact/artifact 请写入 bot 或 project 作用域（role 传入将返回 MEMORY_KIND_UNSUPPORTED_FOR_ROLE 且不落库）。" +
        "所有写入先经结构/体量/凭证硬检查（ADMISSION_STRUCTURE_FAILED / ADMISSION_SIZE_FAILED）；" +
        "禁止写入 episode（工作日志保留在对话记录中）与 session 级记忆；fact 会随环境变化失效，仅用于已验证的稳定结论。",
      parameters: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "一句话清晰标题（建议 ≤ 80 字）",
          },
          body: {
            type: "string",
            description: "具体、可执行、可复核的记忆正文内容",
          },
          kind: {
            type: "string",
            enum: [...AI_REMEMBER_ALLOWED_KINDS],
            description:
              "记忆类型（默认 lesson）。禁止写入 episode（工作日志保留在对话记录中）；fact 会随环境变化失效，仅用于已验证的稳定结论",
          },
          scopeKind: {
            type: "string",
            enum: ["bot", "project", "role"],
            description: "归属域类型：bot（默认，当前会话绑定 BOT，可直写）| project（可直写）| role（共享职能域，仅提交待拍板准入提案，不直接生效；提案仅支持 rule/lesson/procedure/preference，identity/fact/artifact 请用 bot/project；严禁写入 session 级）",
          },
          scopeId: {
            type: "string",
            description: "可选：归属域标识（默认当前会话绑定 BOT；scopeKind 为 project/role 时必填）",
          },
          tags: {
            type: "array",
            description: "可选：标签数组（用于图谱聚合与语义检索）",
            items: { type: "string" },
          },
          supersedesEntryId: {
            type: "string",
            description: "可选：待修订/取代的既有记忆 entryId（bot/project 直写时自动标记旧条目 superseded 并提示关联职能复审；role 域随提案携带，确认采纳后生效）",
          },
          botId: {
            type: "string",
            description: "可选：发起写入的 BOT ID（系统自动校对身份）",
          },
        },
        required: ["title", "body"],
      },
      output: DEFAULT_TOOL_OUTPUT,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_remember",
          { sensitive: true, defaultFallback: "" },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_remember", actor.error, actor.message);
        }

        const rawScopeKind =
          typeof args.scopeKind === "string" && args.scopeKind.trim().length > 0
            ? args.scopeKind.trim().toLowerCase()
            : undefined;
        if (rawScopeKind === "session") {
          return toolErrorResponse(
            "superfish_remember",
            "SESSION_SCOPE_FORBIDDEN",
            "AI 工具禁止写入 session 级记忆",
          );
        }
        if (
          rawScopeKind !== undefined
          && rawScopeKind !== "bot"
          && rawScopeKind !== "project"
          && rawScopeKind !== "role"
        ) {
          return toolErrorResponse(
            "superfish_remember",
            "MEMORY_SCOPE_UNRESOLVED",
            `不支持的记忆归属域 scopeKind='${rawScopeKind}'（仅允许 bot / project / role）`,
          );
        }

        const rawKind =
          typeof args.kind === "string" && args.kind.trim().length > 0
            ? args.kind.trim().toLowerCase()
            : "lesson";
        if (!isAiRememberAllowedKind(rawKind)) {
          const msg =
            rawKind === "episode"
              ? "episode 属会话工作日志，保留在宿主文本层，禁止写入 AI 知识库"
              : `不允许通过 AI 工具写入类型为 "${rawKind}" 的记忆（仅允许 ${AI_REMEMBER_ALLOWED_KINDS.join(" / ")}）`;
          return toolErrorResponse("superfish_remember", "MEMORY_KIND_FORBIDDEN", msg);
        }

        // Only treat real BOT identities (not fallback `session:<hostSessionId>` placeholders)
        // as valid default `botId` so unbound sessions fail loudly with `MEMORY_SCOPE_UNRESOLVED`.
        const hasExplicitClaimedBot =
          typeof args.botId === "string" && args.botId.trim().length > 0;
        const boundBotId =
          actor.actorId
          && !/^session:/i.test(actor.actorId)
          && (actor.hostSessionId !== null || hasExplicitClaimedBot)
            ? actor.actorId
            : null;
        if (boundBotId) {
          const boundBot = deps.engine.getBotDetail(boundBotId);
          if (boundBot.ok && isToolCarrier(boundBot.data)) {
            return toolErrorResponse(
              "superfish_remember",
              "TOOL_CARRIER_MEMORY_FORBIDDEN",
              `工具载体 BOT「${boundBot.data.name}」不拥有记忆域，禁止写入长期记忆或提交记忆提案`,
            );
          }
        }
        const rawScopeId =
          typeof args.scopeId === "string" && args.scopeId.trim().length > 0
            ? args.scopeId.trim()
            : null;

        // Enforce strict BOT scope binding before domain resolution:
        // 1. Unbound sessions MUST NOT write to any `bot` scope (explicit or default).
        // 2. Bound sessions MUST ONLY write to their own `boundBotId` (no `session:...` or cross-BOT spoofing).
        const effectiveTargetKind = rawScopeKind ?? "bot";
        if (effectiveTargetKind === "bot") {
          if (!boundBotId) {
            return toolErrorResponse(
              "superfish_remember",
              "MEMORY_SCOPE_UNRESOLVED",
              "当前会话未绑定真实 BOT，无法写入 bot 作用域记忆（严禁使用 session: 或伪造 BOT ID 绕过）",
            );
          }
          if (rawScopeId && (/^session:/i.test(rawScopeId) || rawScopeId !== boundBotId)) {
            return toolErrorResponse(
              "superfish_remember",
              "MEMORY_SCOPE_FORBIDDEN",
              `禁止跨 BOT 或伪造作用域写入：仅允许写入当前绑定 BOT（${boundBotId}）的记忆域，拒绝 scopeId='${rawScopeId}'`,
            );
          }
        }
        if (effectiveTargetKind === "role") {
          if (!boundBotId) {
            return toolErrorResponse(
              "superfish_remember",
              "MEMORY_SCOPE_UNRESOLVED",
              "当前会话未绑定真实 BOT，无法写入 role 作用域记忆",
            );
          }
          if (!rawScopeId || /^session:/i.test(rawScopeId)) {
            return toolErrorResponse(
              "superfish_remember",
              "MEMORY_SCOPE_UNRESOLVED",
              "写入 role 作用域记忆必须提供有效的已登记职能 ID，且严禁使用 session: 占位前缀",
            );
          }
        }

        const scopeRes = resolveMemoryScope({
          scopeKind: rawScopeKind as MemoryScopeKind | undefined,
          scopeId: rawScopeId,
          botId: boundBotId,
          sessionUid: null,
          allowExplicitBotScope: false,
        });
        if (!scopeRes.ok) {
          return toolErrorResponse("superfish_remember", "MEMORY_SCOPE_UNRESOLVED", scopeRes.message);
        }
        if (scopeRes.scopeKind === "session") {
          return toolErrorResponse(
            "superfish_remember",
            "SESSION_SCOPE_FORBIDDEN",
            "AI 工具禁止写入 session 级记忆",
          );
        }
        let normalizedScopeId = scopeRes.scopeId;
        if (scopeRes.scopeKind === "project") {
          const projectCheck = deps.engine.getProjectDetail(scopeRes.scopeId);
          if (!projectCheck.ok) {
            return toolErrorResponse(
              "superfish_remember",
              "MEMORY_SCOPE_UNRESOLVED",
              `指定的项目作用域 '${scopeRes.scopeId}' 不存在或未登记，禁止凭空写入伪造项目 ID`,
            );
          }
          // Normalize caller-supplied project key to canonical `prj_...` internal ID so
          // downstream queries grouping by `scope_id` never split key vs internal ID.
          normalizedScopeId = projectCheck.data.project.projectId;
        }
        if (scopeRes.scopeKind === "role") {
          const fnCheck = deps.engine.getFunctionDetail(scopeRes.scopeId);
          if (!fnCheck.ok) {
            return toolErrorResponse(
              "superfish_remember",
              "MEMORY_SCOPE_UNRESOLVED",
              `指定的职能作用域 '${scopeRes.scopeId}' 不存在或未登记，禁止凭空写入幻影角色 ID`,
            );
          }
        }

        const rawTitle = typeof args.title === "string" ? args.title.trim() : "";
        const rawBody = typeof args.body === "string" ? args.body.trim() : "";
        if (!rawTitle) {
          return toolErrorResponse("superfish_remember", "INVALID_MEMORY_TITLE", "记忆标题不能为空");
        }
        if (!rawBody) {
          return toolErrorResponse("superfish_remember", "INVALID_MEMORY_BODY", "记忆正文不能为空");
        }

        // P0-08 dual-gate policy: AI memory notes may casually quote a password or token from
        // chat, so the tool auto-redacts title/body/tags BEFORE size/structure gates and before
        // persistence. Structure/size gates then validate the clean text (byte ceilings use
        // cleanBody bytes), keeping plaintext credentials out of `mem_entries`.
        const titleRedaction = redactCorpusText(rawTitle, 0);
        const bodyRedaction = redactCorpusText(rawBody, 0);
        const title = titleRedaction.storedText.trim();
        const body = bodyRedaction.storedText.trim();

        const sizeGate = evaluateSizeGate({ kind: rawKind, body });
        if (sizeGate.status !== "pass") {
          return toolErrorResponse(
            "superfish_remember",
            "ADMISSION_SIZE_FAILED",
            sizeGate.detail ?? "记忆体量超过上限，拒绝写入",
          );
        }
        const structureGate = evaluateStructureGate({ kind: rawKind, title, body });
        if (structureGate.status !== "pass") {
          return toolErrorResponse(
            "superfish_remember",
            "ADMISSION_STRUCTURE_FAILED",
            structureGate.detail ?? "记忆结构检查未通过，拒绝写入",
          );
        }

        let tagsRedactedCount = 0;
        const tagsMatchedRules: string[] = [];
        const tagsInput = Array.isArray(args.tags)
          ? args.tags.map((tag) => {
              if (typeof tag !== "string") return tag;
              const r = redactCorpusText(tag, 0);
              tagsRedactedCount += r.redactedCount;
              tagsMatchedRules.push(...r.matchedRules);
              return r.storedText;
            })
          : args.tags;
        const tags = uniqueProposalTags(tagsInput, 20);
        const redactedCount =
          titleRedaction.redactedCount + bodyRedaction.redactedCount + tagsRedactedCount;
        const privateKeyDetected =
          titleRedaction.matchedRules.some(isPrivateKeyRedactionRule)
          || bodyRedaction.matchedRules.some(isPrivateKeyRedactionRule)
          || tagsMatchedRules.some(isPrivateKeyRedactionRule);
        const securityNotice = privateKeyDetected
          ? "私钥不宜存入记忆，请改用密码与凭证库加密保管"
          : undefined;
        const supersedesEntryId =
          typeof args.supersedesEntryId === "string" && args.supersedesEntryId.trim().length > 0
            ? args.supersedesEntryId.trim()
            : null;

        // v2.9 shared-domain boundary: a bot may not directly publish into a role scope. The write
        // becomes a mem_admissions proposal proposedBy `bot:<boundBotId>` and waits for the human
        // owner's decision; no mem_entries row is created here.
        if (scopeRes.scopeKind === "role") {
          if (!boundBotId) {
            return toolErrorResponse(
              "superfish_remember",
              "MEMORY_SCOPE_UNRESOLVED",
              "当前会话未绑定真实 BOT，无法提交 role 作用域记忆提案",
            );
          }
          if (!isEvolutionProposalKind(rawKind)) {
            return toolErrorResponse(
              "superfish_remember",
              "MEMORY_KIND_UNSUPPORTED_FOR_ROLE",
              `role 共享域记忆提案仅支持 rule/lesson/procedure/preference（收到 ${rawKind}）；请改用上述类型，或写入 bot/project 作用域`,
            );
          }
          const proposed = deps.engine.proposeEvolutionItem({
            scopeId: scopeRes.scopeId,
            kind: rawKind,
            title,
            body,
            tags,
            proposedBy: `bot:${boundBotId}`,
            proposerKind: "bot",
            autoPreflight: true,
            ...(supersedesEntryId ? { supersedesEntryId } : {}),
          });
          if (!proposed.ok) {
            return toolErrorResponse("superfish_remember", proposed.code, proposed.message);
          }
          if (deps.outbox && proposed.effects.length > 0) {
            void deps.outbox.flush(proposed.effects).catch(() => {});
          }
          return toLosslessJsonObject({
            ok: true,
            status: "proposed",
            proposalId: proposed.data.proposalId,
            scopeKind: "role",
            scopeId: scopeRes.scopeId,
            readyState: proposed.data.readyState,
            title,
            redactedCount,
            ...(securityNotice ? { notice: securityNotice } : {}),
            recordedBy: "tool:superfish_remember",
            delegationRef: actor.delegationRef,
            message: "共享 role 域记忆已提交确认准入，尚未生效；你可在「待拍板」处理。",
          });
        }

        const decayClass = defaultDecayClassForMemoryKind(rawKind);
        const createdById = boundBotId ?? actor.actorId;

        const writeRes = deps.engine.writeMemory({
          scopeKind: scopeRes.scopeKind,
          scopeId: normalizedScopeId,
          botId: boundBotId,
          sessionUid: actor.sessionUid,
          kind: rawKind,
          title,
          body,
          tags,
          supersedesEntryId,
          decayClass,
          createdByKind: "bot",
          createdById,
          origin: "bot",
          aiVisible: true,
          traceId: actor.delegationRef,
          attribution: {
            onBehalfOf: null,
            recordedBy: "tool:superfish_remember",
            delegationRef: actor.delegationRef,
          },
        });

        if (!writeRes.ok) {
          if (writeRes.code === "MEM_TOMBSTONED" || writeRes.code === "MEMORY_TOMBSTONED") {
            return toLosslessJsonObject({
              ok: false,
              error: "MEMORY_TOMBSTONED",
              message: writeRes.message,
              tombstoned: true,
              recordedBy: "tool:superfish_remember",
              delegationRef: actor.delegationRef,
            });
          }
          return toolErrorResponse("superfish_remember", writeRes.code, writeRes.message);
        }

        if (deps.outbox && writeRes.effects.length > 0) {
          void deps.outbox.flush(writeRes.effects).catch(() => {});
        }

        return toLosslessJsonObject({
          ok: true,
          entryId: writeRes.data.entry.entryId,
          deduplicated: writeRes.data.deduplicated,
          tombstoned: false,
          scopeKind: writeRes.data.entry.scopeKind,
          scopeId: writeRes.data.entry.scopeId,
          kind: writeRes.data.entry.kind,
          redactedCount,
          ...(securityNotice ? { notice: securityNotice } : {}),
          affectedFunctionIds: writeRes.data.affectedFunctionIds ?? [],
          recordedBy: "tool:superfish_remember",
          delegationRef: actor.delegationRef,
        });
      },
    },
  ];
}
