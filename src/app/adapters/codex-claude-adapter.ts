/**
 * Codex CLI & Claude Code Streaming JSONL Corpus Adapters
 * (`src/app/adapters/codex-claude-adapter.ts`).
 *
 * Exports:
 *  - `CodexAdapter` (`host = "codex"`): discovers `$CODEX_HOME/sessions`,
 *    `$CODEX_HOME/archived_sessions`, and `~/.codex/sessions` / `archived_sessions`.
 *    Streams JSONL with BigInt mtime + byte/line watermarks, parsing `session_meta`,
 *    `response_item` (`message`, `custom_tool_call`, `function_call`,
 *    `custom_tool_call_output`, `function_call_output`).
 *  - `ClaudeCodeAdapter` (`host = "claude"`): discovers `$CLAUDE_HOME/projects` or
 *    `~/.claude/projects/**\/*.jsonl`. Streams JSONL with BigInt mtime + byte/line
 *    watermarks, parsing `user` / `assistant` messages, `text`, `tool_use`, `tool_result`.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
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

function readStr(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function walkJsonlFiles(roots: readonly string[], maxDepth: number = 6): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    if (!existsSync(root)) continue;
    const walk = (dir: string, depth: number): void => {
      if (depth > maxDepth) return;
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
        if (!lower.endsWith(".jsonl")) continue;
        if (!seen.has(full)) {
          seen.add(full);
          out.push(full);
        }
      }
    };
    walk(root, 0);
  }
  return out;
}

function extractTextParts(content: unknown): string[] {
  const parts: string[] = [];
  if (typeof content === "string") {
    const cleaned = stripSystemReminders(content);
    if (cleaned) parts.push(cleaned);
    return parts;
  }
  if (Array.isArray(content)) {
    for (const item of content) {
      if (typeof item === "string") {
        const cleaned = stripSystemReminders(item);
        if (cleaned) parts.push(cleaned);
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const type = String(rec.type ?? "text").trim().toLowerCase();
      if (type === "text" || type === "input_text" || type === "output_text" || type === "") {
        const rawText = readStr(rec.text) ?? readStr(rec.content);
        if (!rawText) continue;
        const cleaned = stripSystemReminders(rawText);
        if (cleaned) parts.push(cleaned);
      }
    }
  }
  return parts;
}

// ── 1. Codex CLI Adapter ─────────────────────────────────────────────────────

export class CodexAdapter implements CorpusAdapter {
  readonly id: CorpusAdapterId = "codex";
  readonly displayName = "Codex CLI Sessions";
  readonly channelKind: CorpusChannelKind = "host_native";

  detectPaths(config?: CorpusAdapterConfig): readonly string[] {
    const custom = config?.customPaths?.codex;
    if (custom && custom.length > 0) {
      return existingPathsOnly(custom);
    }

    const candidates: string[] = [];
    const envHome = readStr(config?.codexHome) ?? readStr(process.env.CODEX_HOME);
    if (envHome) {
      candidates.push(join(envHome, "sessions"));
      candidates.push(join(envHome, "archived_sessions"));
    }
    const defaultHome = join(homedir(), ".codex");
    candidates.push(join(defaultHome, "sessions"));
    candidates.push(join(defaultHome, "archived_sessions"));

    return existingPathsOnly(candidates);
  }

  async scanIncremental(ctx: CorpusAdapterContext): Promise<CorpusAdapterScanResult> {
    const warnings: string[] = [];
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

    const files = walkJsonlFiles(roots, 6);
    const batchLimit = Math.max(16, ctx.config.batchSegmentLimit ?? DEFAULT_BATCH_SEGMENT_LIMIT);
    const maxLineBytes = ctx.config.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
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

    for (let fIdx = 0; fIdx < files.length; fIdx += 1) {
      if (ctx.signal.aborted) {
        aborted = true;
        break;
      }

      const filePath = files[fIdx]!;
      const st = statFileBigInt(filePath);
      if (!st) {
        filesSkipped += 1;
        continue;
      }

      const fallbackSessionId = basename(filePath, ".jsonl");
      const initialWatermark = ctx.getWatermark("codex", fallbackSessionId);

      if (
        ctx.isTombstoned("codex", fallbackSessionId)
        || ctx.isAnalystSession("codex", fallbackSessionId)
      ) {
        filesSkipped += 1;
        continue;
      }

      if (
        initialWatermark
        && initialWatermark.bytesTotal === st.size
        && sameMtimeNs(initialWatermark.mtimeNs, st.mtimeNs)
      ) {
        filesSkipped += 1;
        ctx.onProgress?.({
          adapterId: this.id,
          totalFiles: files.length,
          processedFiles: fIdx + 1,
          currentFile: filePath,
        });
        continue;
      }

      if (!initialWatermark && !isWithinMaxAge(st.mtimeMs, ctx.config.maxAgeDays)) {
        filesSkipped += 1;
        continue;
      }

      filesScanned += 1;
      let sessionId = fallbackSessionId;
      let currentCwd: string | null = null;
      let startedAt: string | null = null;
      let fileEventsSeen = initialWatermark?.eventsSeen ?? 0;
      let lastCommittedOffset = initialWatermark?.bytesTotal ?? 0;
      let lastLineNoSeen = initialWatermark?.lastLineSeen ?? 0;
      let sessionMutated = false;

      const callMap = new Map<string, { readonly toolName: string; readonly args?: unknown }>();
      const pendingSegments: CorpusSegmentInput[] = [];
      const pendingDegraded: CorpusDegradedInput[] = [];

      const buildSessionInput = (): CorpusSessionInput => ({
        host: "codex",
        sessionId,
        cwd: currentCwd,
        projectId: ctx.resolveProjectIdByCwd(currentCwd),
        origin: "main",
        startedAt,
        channelKind: "host_native",
        privacyTier: "owner_private",
        isAnalyst: false,
      });

      const flushChunk = async (offset: number, lineNo: number, force: boolean): Promise<void> => {
        if (!force && pendingSegments.length === 0 && pendingDegraded.length === 0) return;
        const segs = pendingSegments.splice(0, pendingSegments.length);
        const degs = pendingDegraded.splice(0, pendingDegraded.length);
        const res = await ctx.emitBatch(
          {
            session: buildSessionInput(),
            segments: segs,
            degraded: degs.length > 0 ? degs : undefined,
            source: {
              path: filePath,
              format: "codex_jsonl",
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
          processedFiles: fIdx + 1,
          segmentsAdded: added,
          degradedDelta: degs.length,
          currentFile: filePath,
          sessionId,
        });
      };

      try {
        const streamRes = await streamJsonlLines(filePath, {
          startOffset: initialWatermark?.bytesTotal ?? 0,
          startLineNo: initialWatermark?.lastLineSeen ?? 0,
          maxLineBytes,
          signal: ctx.signal,
          onOversizeLine: async ({ lineNo, byteFrom, byteTo, byteLength }) => {
            lastLineNoSeen = lineNo;
            lastCommittedOffset = byteTo;
            pendingDegraded.push({
              host: "codex",
              path: filePath,
              reasonCode: "oversize_line",
              detail: `Line ${String(lineNo)} (${String(byteFrom)}..${String(byteTo)}, ${String(byteLength)} bytes) exceeded limit`,
            });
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
              if (byteTo === st.size) return false;
              pendingDegraded.push({
                host: "codex",
                path: filePath,
                reasonCode: "invalid_json_line",
                detail: `Malformed Codex JSONL at line ${String(lineNo)}`,
              });
              lastLineNoSeen = lineNo;
              lastCommittedOffset = byteTo;
              return true;
            }

            fileEventsSeen += 1;
            lastLineNoSeen = lineNo;
            lastCommittedOffset = byteTo;

            const occurredAt = normalizeTimestampIso(
              obj.timestamp ?? obj.created_at,
              new Date(st.mtimeMs).toISOString(),
            );
            if (!startedAt || occurredAt < startedAt) startedAt = occurredAt;

            const topType = String(obj.type ?? "").trim().toLowerCase();
            const payload =
              obj.payload && typeof obj.payload === "object"
                ? (obj.payload as Record<string, unknown>)
                : null;
            const loc = `line=${String(lineNo)}`;

            if (topType === "session_meta") {
              const metaId = readStr(payload?.id) ?? readStr(obj.id);
              const metaCwd = readStr(payload?.cwd) ?? readStr(obj.cwd);
              if (metaId && pendingSegments.length === 0) {
                sessionId = metaId;
              }
              if (metaCwd) currentCwd = metaCwd;
              if (payload?.timestamp != null) {
                const metaTs = normalizeTimestampIso(payload.timestamp, occurredAt);
                if (!startedAt || metaTs < startedAt) startedAt = metaTs;
              }
              return true;
            }

            if (topType === "response_item" && payload) {
              const pType = String(payload.type ?? "").trim().toLowerCase();
              if (pType === "message") {
                const rawRole = String(payload.role ?? "").trim().toLowerCase();
                if (rawRole === "user" || rawRole === "assistant") {
                  const role: CorpusRole = rawRole;
                  const texts = extractTextParts(payload.content);
                  for (let partIdx = 0; partIdx < texts.length; partIdx += 1) {
                    pendingSegments.push({
                      host: "codex",
                      sessionId,
                      loc,
                      part: partIdx,
                      role,
                      msgId: readStr(payload.id),
                      occurredAt,
                      text: texts[partIdx]!,
                      byteFrom,
                      byteTo,
                      offsetSpace: "utf8_bytes",
                      recordKind: "dialogue",
                      sourceKind: role,
                      ingestMode: "file_scan",
                    });
                  }
                }
              } else if (pType === "custom_tool_call" || pType === "function_call") {
                const callId = readStr(payload.call_id) ?? readStr(payload.id);
                const toolName = readStr(payload.name) ?? "unknown_tool";
                const rawArgs = payload.arguments ?? payload.input;
                if (callId) {
                  callMap.set(callId, { toolName, args: rawArgs });
                }
                if (includeToolSummaries) {
                  const { target, argsSummary } = summarizeToolArgs(rawArgs, 120);
                  pendingSegments.push({
                    host: "codex",
                    sessionId,
                    loc,
                    part: 0,
                    role: "tool",
                    msgId: callId,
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
                    sourceKind: pType,
                    toolName,
                    toolStatus: "invoked",
                    ingestMode: "file_scan",
                  });
                }
              } else if (pType === "custom_tool_call_output" || pType === "function_call_output") {
                if (includeToolSummaries) {
                  const callId = readStr(payload.call_id) ?? readStr(payload.id);
                  const cached = callId ? callMap.get(callId) : undefined;
                  const toolName = readStr(payload.name) ?? cached?.toolName ?? "unknown_tool";
                  const rawOutput = payload.output;
                  const errorCode = extractErrorCode(rawOutput);
                  const isError =
                    payload.is_error === true
                    || errorCode !== null
                    || (typeof rawOutput === "string" && /^\s*(?:error|failed|exception)[:\s]/i.test(rawOutput));
                  const toolStatus = isError ? "error" : "ok";
                  const { target } = summarizeToolArgs(cached?.args, 120);
                  pendingSegments.push({
                    host: "codex",
                    sessionId,
                    loc,
                    part: 0,
                    role: "tool",
                    msgId: callId,
                    occurredAt,
                    text: formatToolSummaryText({
                      toolName,
                      status: toolStatus,
                      target,
                      errorCode,
                    }),
                    byteFrom,
                    byteTo,
                    offsetSpace: "utf8_bytes",
                    recordKind: "tool_summary",
                    sourceKind: pType,
                    toolName,
                    toolStatus,
                    ingestMode: "file_scan",
                  });
                }
              }
            }

            if (pendingSegments.length >= batchLimit) {
              await flushChunk(lastCommittedOffset, lastLineNoSeen, false);
            }
            return true;
          },
        });

        if (streamRes.aborted) {
          aborted = true;
          if (pendingSegments.length > 0 || pendingDegraded.length > 0) {
            await flushChunk(streamRes.committedOffset, streamRes.lastLineNo, true);
          }
          break;
        }

        if (
          pendingSegments.length > 0
          || pendingDegraded.length > 0
          || streamRes.committedOffset !== (initialWatermark?.bytesTotal ?? 0)
          || !sameMtimeNs(st.mtimeNs, initialWatermark?.mtimeNs)
        ) {
          await flushChunk(streamRes.committedOffset, streamRes.lastLineNo, true);
        }

        if (sessionMutated) sessionsTouched += 1;
      } catch (err) {
        warnings.push(
          `Codex file ${filePath} scan failed: ${err instanceof Error ? err.message : String(err)}`,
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

// ── 2. Claude Code Adapter ───────────────────────────────────────────────────

export class ClaudeCodeAdapter implements CorpusAdapter {
  readonly id: CorpusAdapterId = "claude";
  readonly displayName = "Claude Code Sessions";
  readonly channelKind: CorpusChannelKind = "host_native";

  detectPaths(config?: CorpusAdapterConfig): readonly string[] {
    const custom = config?.customPaths?.claude;
    if (custom && custom.length > 0) {
      return existingPathsOnly(custom);
    }
    const base =
      readStr(config?.claudeHome)
      ?? readStr(process.env.CLAUDE_HOME)
      ?? join(homedir(), ".claude");
    return existingPathsOnly([join(base, "projects")]);
  }

  async scanIncremental(ctx: CorpusAdapterContext): Promise<CorpusAdapterScanResult> {
    const warnings: string[] = [];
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

    const files = walkJsonlFiles(roots, 5);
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

    for (let fIdx = 0; fIdx < files.length; fIdx += 1) {
      if (ctx.signal.aborted) {
        aborted = true;
        break;
      }

      const filePath = files[fIdx]!;
      const st = statFileBigInt(filePath);
      if (!st) {
        filesSkipped += 1;
        continue;
      }

      const fallbackSessionId = basename(filePath, ".jsonl");
      if (
        ctx.isTombstoned("claude", fallbackSessionId)
        || ctx.isAnalystSession("claude", fallbackSessionId)
      ) {
        filesSkipped += 1;
        continue;
      }

      const watermark = ctx.getWatermark("claude", fallbackSessionId);
      if (watermark && watermark.bytesTotal === st.size && sameMtimeNs(watermark.mtimeNs, st.mtimeNs)) {
        filesSkipped += 1;
        ctx.onProgress?.({
          adapterId: this.id,
          totalFiles: files.length,
          processedFiles: fIdx + 1,
          currentFile: filePath,
        });
        continue;
      }

      if (!watermark && !isWithinMaxAge(st.mtimeMs, ctx.config.maxAgeDays)) {
        filesSkipped += 1;
        continue;
      }

      filesScanned += 1;
      let sessionId = fallbackSessionId;
      let currentTitle: string | null = null;
      let currentCwd: string | null = null;
      let isSidechain = false;
      let parentSession: string | null = null;
      let startedAt: string | null = null;
      let fileEventsSeen = watermark?.eventsSeen ?? 0;
      let lastCommittedOffset = watermark?.bytesTotal ?? 0;
      let lastLineNoSeen = watermark?.lastLineSeen ?? 0;
      let sessionMutated = false;

      const toolUseMap = new Map<string, { readonly toolName: string; readonly args?: unknown }>();
      const pendingSegments: CorpusSegmentInput[] = [];
      const pendingDegraded: CorpusDegradedInput[] = [];

      const buildSessionInput = (): CorpusSessionInput => ({
        host: "claude",
        sessionId,
        title: currentTitle,
        cwd: currentCwd,
        projectId: ctx.resolveProjectIdByCwd(currentCwd),
        origin: isSidechain ? "subagent" : "main",
        parentSession,
        delegationDepth: isSidechain ? 1 : 0,
        startedAt,
        channelKind: "host_native",
        privacyTier: "owner_private",
        isAnalyst: false,
      });

      const flushChunk = async (offset: number, lineNo: number, force: boolean): Promise<void> => {
        if (!force && pendingSegments.length === 0 && pendingDegraded.length === 0) return;
        const segs = pendingSegments.splice(0, pendingSegments.length);
        const degs = pendingDegraded.splice(0, pendingDegraded.length);
        const res = await ctx.emitBatch(
          {
            session: buildSessionInput(),
            segments: segs,
            degraded: degs.length > 0 ? degs : undefined,
            source: {
              path: filePath,
              format: "claude_jsonl",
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
          processedFiles: fIdx + 1,
          segmentsAdded: added,
          degradedDelta: degs.length,
          currentFile: filePath,
          sessionId,
        });
      };

      try {
        const streamRes = await streamJsonlLines(filePath, {
          startOffset: watermark?.bytesTotal ?? 0,
          startLineNo: watermark?.lastLineSeen ?? 0,
          maxLineBytes,
          signal: ctx.signal,
          onOversizeLine: async ({ lineNo, byteFrom, byteTo, byteLength }) => {
            lastLineNoSeen = lineNo;
            lastCommittedOffset = byteTo;
            pendingDegraded.push({
              host: "claude",
              path: filePath,
              reasonCode: "oversize_line",
              detail: `Line ${String(lineNo)} (${String(byteFrom)}..${String(byteTo)}, ${String(byteLength)} bytes) exceeded limit`,
            });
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
              if (byteTo === st.size) return false;
              pendingDegraded.push({
                host: "claude",
                path: filePath,
                reasonCode: "invalid_json_line",
                detail: `Malformed Claude Code JSONL at line ${String(lineNo)}`,
              });
              lastLineNoSeen = lineNo;
              lastCommittedOffset = byteTo;
              return true;
            }

            fileEventsSeen += 1;
            lastLineNoSeen = lineNo;
            lastCommittedOffset = byteTo;

            const explicitSid = readStr(obj.sessionId);
            if (explicitSid && pendingSegments.length === 0) sessionId = explicitSid;
            const cwd = readStr(obj.cwd);
            if (cwd && !currentCwd) currentCwd = cwd;
            if (obj.isSidechain === true) isSidechain = true;
            const pUuid = readStr(obj.parentSessionId);
            if (pUuid && !parentSession) parentSession = pUuid;

            const occurredAt = normalizeTimestampIso(
              obj.timestamp ?? obj.createdAt,
              new Date(st.mtimeMs).toISOString(),
            );
            if (!startedAt || occurredAt < startedAt) startedAt = occurredAt;

            const topType = String(obj.type ?? "").trim().toLowerCase();
            if (topType === "summary") {
              const sum = readStr(obj.summary);
              if (sum) currentTitle = sum;
              return true;
            }

            if (topType !== "user" && topType !== "assistant") {
              return true;
            }
            if (obj.isMeta === true) {
              return true;
            }

            const role: CorpusRole = topType === "user" ? "user" : "assistant";
            const msgObj =
              obj.message && typeof obj.message === "object"
                ? (obj.message as Record<string, unknown>)
                : obj;
            const content = msgObj.content;
            const msgId = readStr(msgObj.id) ?? readStr(obj.uuid);
            const loc = `line=${String(lineNo)}`;

            let partIdx = 0;
            if (typeof content === "string") {
              const cleaned = stripSystemReminders(content);
              if (cleaned) {
                pendingSegments.push({
                  host: "claude",
                  sessionId,
                  loc,
                  part: partIdx,
                  role,
                  msgId,
                  occurredAt,
                  text: cleaned,
                  byteFrom,
                  byteTo,
                  offsetSpace: "utf8_bytes",
                  recordKind: "dialogue",
                  sourceKind: role,
                  ingestMode: "file_scan",
                });
              }
            } else if (Array.isArray(content)) {
              for (const item of content) {
                if (typeof item === "string") {
                  const cleaned = stripSystemReminders(item);
                  if (!cleaned) continue;
                  pendingSegments.push({
                    host: "claude",
                    sessionId,
                    loc,
                    part: partIdx,
                    role,
                    msgId,
                    occurredAt,
                    text: cleaned,
                    byteFrom,
                    byteTo,
                    offsetSpace: "utf8_bytes",
                    recordKind: "dialogue",
                    sourceKind: role,
                    ingestMode: "file_scan",
                  });
                  partIdx += 1;
                  continue;
                }
                if (!item || typeof item !== "object") continue;
                const block = item as Record<string, unknown>;
                const bType = String(block.type ?? "").trim().toLowerCase();

                if (bType === "text") {
                  const rawText = readStr(block.text);
                  if (!rawText) continue;
                  const cleaned = stripSystemReminders(rawText);
                  if (!cleaned) continue;
                  pendingSegments.push({
                    host: "claude",
                    sessionId,
                    loc,
                    part: partIdx,
                    role,
                    msgId,
                    occurredAt,
                    text: cleaned,
                    byteFrom,
                    byteTo,
                    offsetSpace: "utf8_bytes",
                    recordKind: "dialogue",
                    sourceKind: role,
                    ingestMode: "file_scan",
                  });
                  partIdx += 1;
                } else if (bType === "thinking") {
                  if (!includeReasoning) continue;
                  const rawText = readStr(block.thinking) ?? readStr(block.text);
                  if (!rawText) continue;
                  pendingSegments.push({
                    host: "claude",
                    sessionId,
                    loc,
                    part: partIdx,
                    role: "assistant",
                    msgId,
                    occurredAt,
                    text: rawText,
                    byteFrom,
                    byteTo,
                    offsetSpace: "utf8_bytes",
                    recordKind: "reasoning",
                    sourceKind: "thinking",
                    ingestMode: "file_scan",
                  });
                  partIdx += 1;
                } else if (bType === "tool_use") {
                  const toolUseId = readStr(block.id);
                  const toolName = readStr(block.name) ?? "unknown_tool";
                  const input = block.input;
                  if (toolUseId) {
                    toolUseMap.set(toolUseId, { toolName, args: input });
                  }
                  if (includeToolSummaries) {
                    const { target, argsSummary } = summarizeToolArgs(input, 120);
                    pendingSegments.push({
                      host: "claude",
                      sessionId,
                      loc,
                      part: partIdx,
                      role: "tool",
                      msgId: toolUseId ?? msgId,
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
                      sourceKind: "tool_use",
                      toolName,
                      toolStatus: "invoked",
                      ingestMode: "file_scan",
                    });
                    partIdx += 1;
                  }
                } else if (bType === "tool_result") {
                  if (includeToolSummaries) {
                    const toolUseId = readStr(block.tool_use_id);
                    const cached = toolUseId ? toolUseMap.get(toolUseId) : undefined;
                    const toolName = cached?.toolName ?? "unknown_tool";
                    const isError = block.is_error === true;
                    const toolStatus = isError ? "error" : "ok";
                    const errorCode = isError ? extractErrorCode(block.content) : null;
                    const { target } = summarizeToolArgs(cached?.args, 120);
                    const resultSummary = isError && typeof block.content === "string"
                      ? block.content.replace(/\s+/g, " ").trim().slice(0, 100)
                      : null;
                    pendingSegments.push({
                      host: "claude",
                      sessionId,
                      loc,
                      part: partIdx,
                      role: "tool",
                      msgId: toolUseId ?? msgId,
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
                      sourceKind: "tool_result",
                      toolName,
                      toolStatus,
                      ingestMode: "file_scan",
                    });
                    partIdx += 1;
                  }
                }
              }
            }

            if (pendingSegments.length >= batchLimit) {
              await flushChunk(lastCommittedOffset, lastLineNoSeen, false);
            }
            return true;
          },
        });

        if (streamRes.aborted) {
          aborted = true;
          if (pendingSegments.length > 0 || pendingDegraded.length > 0) {
            await flushChunk(streamRes.committedOffset, streamRes.lastLineNo, true);
          }
          break;
        }

        if (
          pendingSegments.length > 0
          || pendingDegraded.length > 0
          || streamRes.committedOffset !== (watermark?.bytesTotal ?? 0)
          || !sameMtimeNs(st.mtimeNs, watermark?.mtimeNs)
        ) {
          await flushChunk(streamRes.committedOffset, streamRes.lastLineNo, true);
        }

        if (sessionMutated) sessionsTouched += 1;
      } catch (err) {
        warnings.push(
          `Claude Code file ${filePath} scan failed: ${err instanceof Error ? err.message : String(err)}`,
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
