/**
 * WorkBuddy Streaming Incremental Corpus Adapter (`src/app/adapters/workbuddy-adapter.ts`).
 *
 * Scans `<workbuddyHome>/projects/**\/*.jsonl` (strictly excluding `.zstd`) with
 * bounded-memory 64 KiB streaming I/O and byte+line watermark resume:
 *  - Detects main sessions (`<ws>/<sid>.jsonl`) and subagent lineage
 *    (`<ws>/<parent>/subagents/agent-*.jsonl`) with optional `teams/*\/runtime.json` role map.
 *  - Zero-cost stat skip when `size === bytesTotal && mtimeNs === watermark.mtimeNs`.
 *  - Line-boundary validation (`offset - 1 === '\n'`) before seeking to resume offset.
 *  - Skips single lines exceeding 8 MiB (`oversize_line` degraded record) while advancing offset.
 *  - Strips `<system-reminder>...</system-reminder>` blocks (including unclosed tails).
 *  - Compacts `function_call` / `function_call_result` into <=300-char `tool_summary` records.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import {
  formatToolSummaryText,
  type CorpusAdapterId,
  type CorpusChannelKind,
  type CorpusRole,
  type CorpusSegmentInput,
  type CorpusSessionInput,
} from "../../domain/corpus-v3.ts";
import type { CorpusDegradedInput } from "../../storage/corpus-v3-store.ts";
import {
  DEFAULT_BATCH_SEGMENT_LIMIT,
  DEFAULT_MAX_LINE_BYTES,
  existingPathsOnly,
  extractErrorCode,
  isWithinMaxAge,
  normalizeTimestampIso,
  sameMtimeNs,
  statFileBigInt,
  streamJsonlLines,
  stripSystemReminders,
  summarizeToolArgs,
  type CorpusAdapter,
  type CorpusAdapterConfig,
  type CorpusAdapterContext,
  type CorpusAdapterScanResult,
} from "./types.ts";

interface TeamRoleMemo {
  readonly teamName: string;
  readonly roleName: string;
  readonly agentType: string | null;
}

interface DiscoveredWorkBuddyFile {
  readonly filePath: string;
  readonly workspaceKey: string;
  readonly sessionId: string;
  readonly origin: "main" | "subagent";
  readonly parentSession: string | null;
  readonly delegationDepth: number;
}

function readStr(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function resolveWorkBuddyBase(config?: CorpusAdapterConfig): string {
  return (
    readStr(config?.workbuddyHome)
    ?? readStr(process.env.WORKBUDDY_HOME)
    ?? join(homedir(), ".workbuddy")
  );
}

function loadTeamRoles(baseDir: string): Map<string, TeamRoleMemo> {
  const out = new Map<string, TeamRoleMemo>();
  const teamsDir = join(baseDir, "teams");
  if (!existsSync(teamsDir)) return out;

  try {
    for (const entry of readdirSync(teamsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const runtimePath = join(teamsDir, entry.name, "runtime.json");
      if (!existsSync(runtimePath)) continue;
      try {
        const raw = JSON.parse(readFileSync(runtimePath, "utf8")) as Record<string, unknown>;
        const teamName = readStr(raw.teamName) ?? entry.name;
        const leadSessionId = readStr(raw.leadSessionId);
        if (leadSessionId) {
          out.set(leadSessionId, { teamName, roleName: "lead", agentType: "lead" });
        }
        const leadAgentId = readStr(raw.leadAgentId);
        if (leadAgentId) {
          out.set(leadAgentId, { teamName, roleName: "lead", agentType: "lead" });
        }
        if (Array.isArray(raw.members)) {
          for (const member of raw.members) {
            if (!member || typeof member !== "object") continue;
            const m = member as Record<string, unknown>;
            const agentId = readStr(m.agentId) ?? readStr(m.sessionId);
            const name = readStr(m.name) ?? readStr(m.agentType) ?? "member";
            const agentType = readStr(m.agentType);
            if (agentId) {
              out.set(agentId, { teamName, roleName: name, agentType });
            }
          }
        }
      } catch {
        // Ignore malformed runtime.json
      }
    }
  } catch {
    // Ignore unreadable teams directory
  }
  return out;
}

function discoverWorkBuddyJsonlFiles(roots: readonly string[]): DiscoveredWorkBuddyFile[] {
  const results: DiscoveredWorkBuddyFile[] = [];

  for (const root of roots) {
    if (!existsSync(root)) continue;
    const walk = (dir: string, depth: number): void => {
      if (depth > 6) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith(".jsonl") || lower.endsWith(".zstd")) continue;

        const rel = relative(root, full).split(sep);
        const fileStem = basename(entry.name, ".jsonl");
        let workspaceKey = rel.length > 1 ? rel[0]! : "";
        let origin: "main" | "subagent" = "main";
        let parentSession: string | null = null;
        let delegationDepth = 0;

        // Detect `<ws>/<parent>/subagents/agent-*.jsonl`
        const subIdx = rel.findIndex((seg) => seg.toLowerCase() === "subagents");
        if (subIdx >= 1) {
          origin = "subagent";
          parentSession = rel[subIdx - 1] ?? null;
          delegationDepth = 1;
          workspaceKey = subIdx >= 2 ? rel[0]! : workspaceKey;
        }

        results.push({
          filePath: full,
          workspaceKey,
          sessionId: fileStem,
          origin,
          parentSession,
          delegationDepth,
        });
      }
    };
    walk(root, 0);
  }

  return results;
}

function normalizeWorkBuddyRole(raw: unknown): CorpusRole | null {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "user" || s === "human") return "user";
  if (s === "assistant" || s === "ai") return "assistant";
  return null;
}

function extractMessageTextBlocks(content: unknown): string[] {
  const blocks: string[] = [];
  if (typeof content === "string") {
    const cleaned = stripSystemReminders(content);
    if (cleaned) blocks.push(cleaned);
    return blocks;
  }
  if (Array.isArray(content)) {
    for (const item of content) {
      if (typeof item === "string") {
        const cleaned = stripSystemReminders(item);
        if (cleaned) blocks.push(cleaned);
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const type = String(rec.type ?? "text").trim().toLowerCase();
      if (type === "text" || type === "input_text" || type === "output_text" || type === "") {
        const rawText = readStr(rec.text) ?? readStr(rec.content);
        if (!rawText) continue;
        const cleaned = stripSystemReminders(rawText);
        if (cleaned) blocks.push(cleaned);
      }
    }
  }
  return blocks;
}

export class WorkBuddyAdapter implements CorpusAdapter {
  readonly id: CorpusAdapterId = "workbuddy";
  readonly displayName = "WorkBuddy Sessions";
  readonly channelKind: CorpusChannelKind = "host_native";

  detectPaths(config?: CorpusAdapterConfig): readonly string[] {
    const custom = config?.customPaths?.workbuddy;
    if (custom && custom.length > 0) {
      return existingPathsOnly(custom);
    }
    const base = resolveWorkBuddyBase(config);
    return existingPathsOnly([join(base, "projects")]);
  }

  async scanIncremental(ctx: CorpusAdapterContext): Promise<CorpusAdapterScanResult> {
    const warnings: string[] = [];
    const baseDir = resolveWorkBuddyBase(ctx.config);
    const roots = this.detectPaths(ctx.config);
    if (roots.length === 0) {
      return {
        adapterId: this.id,
        filesScanned: 0,
        filesSkipped: 0,
        sessionsTouched: 0,
        segmentsEmitted: 0,
        degradedCount: 0,
        warnings,
        aborted: false,
      };
    }

    const teamRoles = loadTeamRoles(baseDir);
    const files = discoverWorkBuddyJsonlFiles(roots);
    const batchLimit = Math.max(16, ctx.config.batchSegmentLimit ?? DEFAULT_BATCH_SEGMENT_LIMIT);
    const maxLineBytes = ctx.config.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    const includeReasoning = ctx.config.includeReasoning === true;
    const includeToolSummaries = ctx.config.includeToolSummaries !== false;

    let filesScanned = 0;
    let filesSkipped = 0;
    let sessionsTouched = 0;
    let segmentsEmitted = 0;
    let degradedCount = 0;
    let aborted = false;

    ctx.onProgress?.({
      adapterId: this.id,
      totalFiles: files.length,
      processedFiles: 0,
      currentFile: null,
    });

    for (let fileIdx = 0; fileIdx < files.length; fileIdx += 1) {
      if (ctx.signal.aborted) {
        aborted = true;
        break;
      }

      const item = files[fileIdx]!;
      const st = statFileBigInt(item.filePath);
      if (!st) {
        filesSkipped += 1;
        continue;
      }

      const sessionId = item.sessionId;
      if (
        ctx.isTombstoned("workbuddy", sessionId)
        || ctx.isAnalystSession("workbuddy", sessionId, item.parentSession)
      ) {
        filesSkipped += 1;
        ctx.onProgress?.({
          adapterId: this.id,
          totalFiles: files.length,
          processedFiles: fileIdx + 1,
          currentFile: item.filePath,
        });
        continue;
      }

      const watermark = ctx.getWatermark("workbuddy", sessionId);

      // Zero-cost skip when size + BigInt mtimeNs match persisted watermark
      if (watermark && watermark.bytesTotal === st.size && sameMtimeNs(watermark.mtimeNs, st.mtimeNs)) {
        filesSkipped += 1;
        ctx.onProgress?.({
          adapterId: this.id,
          totalFiles: files.length,
          processedFiles: fileIdx + 1,
          currentFile: item.filePath,
        });
        continue;
      }

      // Skip untouched ancient files during windowed gap backfill
      if (!watermark && !isWithinMaxAge(st.mtimeMs, ctx.config.maxAgeDays)) {
        filesSkipped += 1;
        continue;
      }

      filesScanned += 1;
      let currentTitle: string | null = null;
      let currentCwd: string | null = null;
      let startedAt: string | null = null;
      const callMap = new Map<string, { readonly toolName: string; readonly args?: unknown }>();
      const pendingSegments: CorpusSegmentInput[] = [];
      const pendingDegraded: CorpusDegradedInput[] = [];
      let lastCommittedOffset = watermark?.bytesTotal ?? 0;
      let lastLineNoSeen = watermark?.lastLineSeen ?? 0;
      let fileEventsSeen = watermark?.eventsSeen ?? 0;
      let sessionMutated = false;

      const roleInfo =
        teamRoles.get(sessionId)
        ?? (item.parentSession ? teamRoles.get(item.parentSession) : undefined);

      const buildSessionInput = (): CorpusSessionInput => ({
        host: "workbuddy",
        sessionId,
        title: currentTitle,
        cwd: currentCwd,
        workspace: item.workspaceKey,
        projectId: ctx.resolveProjectIdByCwd(currentCwd),
        origin: item.origin,
        parentSession: item.parentSession,
        delegationDepth: item.delegationDepth,
        startedAt,
        channelKind: "host_native",
        privacyTier: "owner_private",
        isAnalyst: false,
        extra: roleInfo
          ? { teamName: roleInfo.teamName, teamRole: roleInfo.roleName, agentType: roleInfo.agentType }
          : null,
      });

      const flushChunk = async (
        offset: number,
        lineNo: number,
        force: boolean,
      ): Promise<void> => {
        if (!force && pendingSegments.length === 0 && pendingDegraded.length === 0) return;
        const segs = pendingSegments.splice(0, pendingSegments.length);
        const degs = pendingDegraded.splice(0, pendingDegraded.length);
        const res = await ctx.emitBatch(
          {
            session: buildSessionInput(),
            segments: segs,
            degraded: degs.length > 0 ? degs : undefined,
            source: {
              path: item.filePath,
              format: "workbuddy_jsonl",
              bytesTotal: offset,
              mtimeNs: st.mtimeNs,
              eventsSeen: fileEventsSeen,
              status: degs.length > 0 ? "degraded" : "ok",
              sourceKey: sessionId,
              lastLineSeen: lineNo,
              degradedReason: degs.length > 0 ? degs[0]!.reasonCode : "",
            },
            ingestMode: "file_scan",
          },
          "backfill",
        );
        const added = res.inserted + res.updated;
        segmentsEmitted += added;
        degradedCount += degs.length;
        if (added > 0 || segs.length > 0) sessionMutated = true;
        ctx.onProgress?.({
          adapterId: this.id,
          totalFiles: files.length,
          processedFiles: fileIdx + 1,
          segmentsAdded: added,
          degradedDelta: degs.length,
          currentFile: item.filePath,
          sessionId,
        });
      };

      try {
        const streamResult = await streamJsonlLines(item.filePath, {
          startOffset: watermark?.bytesTotal ?? 0,
          startLineNo: watermark?.lastLineSeen ?? 0,
          maxLineBytes,
          signal: ctx.signal,
          onOversizeLine: async ({ lineNo, byteFrom, byteTo, byteLength }) => {
            lastLineNoSeen = lineNo;
            lastCommittedOffset = byteTo;
            pendingDegraded.push({
              host: "workbuddy",
              path: item.filePath,
              reasonCode: "oversize_line",
              detail: `Line ${String(lineNo)} (${String(byteFrom)}..${String(byteTo)}, ${String(byteLength)} bytes) exceeded ${String(maxLineBytes)} bytes limit`,
            });
            if (pendingDegraded.length >= 16) {
              await flushChunk(lastCommittedOffset, lastLineNoSeen, false);
            }
          },
          onLine: async ({ lineNo, byteFrom, byteTo, text }) => {
            const trimmed = text.trim();
            if (!trimmed) {
              lastLineNoSeen = lineNo;
              lastCommittedOffset = byteTo;
              return true;
            }

            let obj: Record<string, unknown>;
            try {
              const parsed = JSON.parse(trimmed) as unknown;
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                lastLineNoSeen = lineNo;
                lastCommittedOffset = byteTo;
                return true;
              }
              obj = parsed as Record<string, unknown>;
            } catch {
              // If this is an unterminated trailing line at EOF, leave offset at previous '\n'
              if (byteTo === st.size) {
                return false;
              }
              pendingDegraded.push({
                host: "workbuddy",
                path: item.filePath,
                reasonCode: "invalid_json_line",
                detail: `Malformed JSON at line ${String(lineNo)}`,
              });
              lastLineNoSeen = lineNo;
              lastCommittedOffset = byteTo;
              return true;
            }

            fileEventsSeen += 1;
            lastLineNoSeen = lineNo;
            lastCommittedOffset = byteTo;

            const cwd = readStr(obj.cwd);
            if (cwd && !currentCwd) currentCwd = cwd;

            const occurredAt = normalizeTimestampIso(obj.timestamp ?? obj.createdAt, new Date(st.mtimeMs).toISOString());
            if (!startedAt || occurredAt < startedAt) {
              startedAt = occurredAt;
            }

            const type = String(obj.type ?? "").trim().toLowerCase();
            const msgId = readStr(obj.id);
            const loc = `line=${String(lineNo)}`;

            if (type === "ai-title") {
              const title = readStr(obj.title) ?? readStr(obj.text);
              if (title) currentTitle = title;
              return true;
            }

            if (type === "file-history-snapshot" || type === "credit-usage") {
              return true;
            }

            if (type === "reasoning") {
              if (!includeReasoning) return true;
              const rawText = readStr(obj.content) ?? readStr(obj.rawContent) ?? readStr(obj.text);
              if (rawText) {
                pendingSegments.push({
                  host: "workbuddy",
                  sessionId,
                  loc,
                  part: 0,
                  role: "assistant",
                  msgId,
                  occurredAt,
                  text: rawText,
                  byteFrom,
                  byteTo,
                  offsetSpace: "utf8_bytes",
                  recordKind: "reasoning",
                  sourceKind: "reasoning",
                  ingestMode: "file_scan",
                });
              }
            } else if (type === "message") {
              const msgObj =
                obj.message && typeof obj.message === "object"
                  ? (obj.message as Record<string, unknown>)
                  : obj;
              const role = normalizeWorkBuddyRole(obj.role ?? msgObj.role);
              if (role) {
                const blocks = extractMessageTextBlocks(obj.content ?? msgObj.content);
                for (let partIdx = 0; partIdx < blocks.length; partIdx += 1) {
                  pendingSegments.push({
                    host: "workbuddy",
                    sessionId,
                    loc,
                    part: partIdx,
                    role,
                    msgId,
                    occurredAt,
                    text: blocks[partIdx]!,
                    byteFrom,
                    byteTo,
                    offsetSpace: "utf8_bytes",
                    recordKind: "dialogue",
                    sourceKind: role,
                    ingestMode: "file_scan",
                  });
                }
              }
            } else if (type === "function_call") {
              const callId = readStr(obj.callId) ?? readStr(obj.id);
              const toolName = readStr(obj.name) ?? "unknown_tool";
              const rawArgs = obj.arguments ?? obj.input ?? obj.args;
              if (callId) {
                callMap.set(callId, { toolName, args: rawArgs });
              }
              if (includeToolSummaries) {
                const { target, argsSummary } = summarizeToolArgs(rawArgs, 120);
                pendingSegments.push({
                  host: "workbuddy",
                  sessionId,
                  loc,
                  part: 0,
                  role: "tool",
                  msgId,
                  occurredAt,
                  text: formatToolSummaryText({
                    toolName,
                    status: "invoked",
                    target,
                    argsSummary,
                  }),
                  byteFrom,
                  byteTo,
                  offsetSpace: "utf8_bytes",
                  recordKind: "tool_summary",
                  sourceKind: "function_call",
                  toolName,
                  toolStatus: "invoked",
                  ingestMode: "file_scan",
                });
              }
            } else if (type === "function_call_result") {
              if (includeToolSummaries) {
                const callId = readStr(obj.callId) ?? readStr(obj.id);
                const cached = callId ? callMap.get(callId) : undefined;
                const toolName = readStr(obj.name) ?? cached?.toolName ?? "unknown_tool";
                const isError =
                  obj.isError === true
                  || obj.is_error === true
                  || obj.error != null
                  || readStr(obj.status)?.toLowerCase() === "error";
                const toolStatus = readStr(obj.status) ?? (isError ? "error" : "ok");
                const errorCode = isError ? extractErrorCode(obj.error ?? obj.output ?? obj.result) : null;
                const { target } = summarizeToolArgs(cached?.args, 120);
                const resultSummary = isError
                  ? (readStr(obj.error) ?? "tool_error").slice(0, 100)
                  : null;
                pendingSegments.push({
                  host: "workbuddy",
                  sessionId,
                  loc,
                  part: 0,
                  role: "tool",
                  msgId,
                  occurredAt,
                  text: formatToolSummaryText({
                    toolName,
                    status: toolStatus,
                    target,
                    resultSummary,
                    errorCode,
                  }),
                  byteFrom,
                  byteTo,
                  offsetSpace: "utf8_bytes",
                  recordKind: "tool_summary",
                  sourceKind: "function_call_result",
                  toolName,
                  toolStatus,
                  ingestMode: "file_scan",
                });
              }
            }

            if (pendingSegments.length >= batchLimit) {
              await flushChunk(lastCommittedOffset, lastLineNoSeen, false);
            }
            return true;
          },
        });

        if (streamResult.aborted) {
          aborted = true;
          if (pendingSegments.length > 0 || pendingDegraded.length > 0) {
            await flushChunk(streamResult.committedOffset, streamResult.lastLineNo, true);
          }
          break;
        }

        // Flush tail & advance watermark even when trailing lines were skipped types (e.g. credit-usage)
        if (
          pendingSegments.length > 0
          || pendingDegraded.length > 0
          || streamResult.committedOffset !== (watermark?.bytesTotal ?? 0)
          || !sameMtimeNs(st.mtimeNs, watermark?.mtimeNs)
        ) {
          await flushChunk(streamResult.committedOffset, streamResult.lastLineNo, true);
        }

        if (sessionMutated) {
          sessionsTouched += 1;
        }
      } catch (err) {
        warnings.push(
          `WorkBuddy file ${item.filePath} scan failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      adapterId: this.id,
      filesScanned,
      filesSkipped,
      sessionsTouched,
      segmentsEmitted,
      degradedCount,
      warnings,
      aborted,
    };
  }
}
