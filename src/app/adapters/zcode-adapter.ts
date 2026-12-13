/**
 * ZCode SQLite Incremental Corpus Adapter (`src/app/adapters/zcode-adapter.ts`).
 *
 * Discovers `<zcodeHome>/cli/db/db.sqlite` and optional `<zcodeHome>/v2/tasks-index.sqlite`
 * (strictly ignoring `cli/rollout/model-io-*.jsonl` debug dumps).
 *
 * Reads `session`, `message` (incremental by `sequence`), and `part` strictly via
 * `openSqlite(path, { readOnly: true })` inside `try/finally`, gracefully skipping on
 * `SQLITE_BUSY`.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  formatToolSummaryText,
  type CorpusAdapterId,
  type CorpusChannelKind,
  type CorpusRole,
  type CorpusSegmentInput,
  type CorpusSessionInput,
} from "../../domain/corpus-v3.ts";
import { openSqlite, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import {
  DEFAULT_BATCH_SEGMENT_LIMIT,
  existingPathsOnly,
  extractErrorCode,
  isSqliteBusyError,
  isWithinMaxAge,
  normalizeTimestampIso,
  sameMtimeNs,
  statFileBigInt,
  summarizeToolArgs,
  type CorpusAdapter,
  type CorpusAdapterConfig,
  type CorpusAdapterContext,
  type CorpusAdapterScanResult,
} from "./types.ts";

interface ZCodeTaskMeta {
  readonly title: string | null;
  readonly cwd: string | null;
}

function readStr(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function resolveZCodeHome(config?: CorpusAdapterConfig): string {
  return (
    readStr(config?.zcodeHome)
    ?? readStr(process.env.ZCODE_HOME)
    ?? join(homedir(), ".zcode")
  );
}

function resolveZCodeDbPaths(config?: CorpusAdapterConfig): {
  readonly mainDbPath: string | null;
  readonly tasksIndexPath: string | null;
} {
  const custom = config?.customPaths?.zcode;
  if (custom && custom.length > 0) {
    let mainDbPath: string | null = null;
    let tasksIndexPath: string | null = null;
    for (const p of custom) {
      const clean = p.trim();
      if (!clean || !existsSync(clean)) continue;
      if (clean.toLowerCase().endsWith("tasks-index.sqlite")) {
        tasksIndexPath = clean;
      } else if (clean.toLowerCase().endsWith(".sqlite") || clean.toLowerCase().endsWith(".db")) {
        mainDbPath = clean;
      } else {
        const candidateMain = join(clean, "cli", "db", "db.sqlite");
        const candidateTasks = join(clean, "v2", "tasks-index.sqlite");
        if (existsSync(candidateMain)) mainDbPath = candidateMain;
        if (existsSync(candidateTasks)) tasksIndexPath = candidateTasks;
      }
    }
    return { mainDbPath, tasksIndexPath };
  }

  const base = resolveZCodeHome(config);
  const mainCandidate = join(base, "cli", "db", "db.sqlite");
  const tasksCandidate = join(base, "v2", "tasks-index.sqlite");
  return {
    mainDbPath: existsSync(mainCandidate) ? mainCandidate : null,
    tasksIndexPath: existsSync(tasksCandidate) ? tasksCandidate : null,
  };
}

function loadZCodeTasksMetadata(tasksIndexPath: string | null): Map<string, ZCodeTaskMeta> {
  const out = new Map<string, ZCodeTaskMeta>();
  if (!tasksIndexPath || !existsSync(tasksIndexPath)) return out;

  let db: SqlDatabase | null = null;
  try {
    db = openSqlite(tasksIndexPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT task_id, title, cli_title, workspace_path, root_path
         FROM tasks
         WHERE deleted = 0`,
      )
      .all();
    for (const row of rows) {
      const taskId = readStr(row.task_id);
      if (!taskId) continue;
      out.set(taskId, {
        title: readStr(row.title) ?? readStr(row.cli_title),
        cwd: readStr(row.root_path) ?? readStr(row.workspace_path),
      });
    }
  } catch {
    // Optional enrichment DB; ignore if busy or missing table
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
  return out;
}

function safeParseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalizeZCodeRole(raw: unknown): CorpusRole | null {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "user") return "user";
  if (s === "assistant") return "assistant";
  return null;
}

export class ZCodeAdapter implements CorpusAdapter {
  readonly id: CorpusAdapterId = "zcode";
  readonly displayName = "ZCode CLI Sessions";
  readonly channelKind: CorpusChannelKind = "host_native";

  detectPaths(config?: CorpusAdapterConfig): readonly string[] {
    const { mainDbPath, tasksIndexPath } = resolveZCodeDbPaths(config);
    return existingPathsOnly(
      [mainDbPath, tasksIndexPath].filter((p): p is string => p !== null),
    );
  }

  async scanIncremental(ctx: CorpusAdapterContext): Promise<CorpusAdapterScanResult> {
    const warnings: string[] = [];
    const { mainDbPath, tasksIndexPath } = resolveZCodeDbPaths(ctx.config);
    if (!mainDbPath) {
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

    const st = statFileBigInt(mainDbPath);
    if (!st) {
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

    const tasksMeta = loadZCodeTasksMetadata(tasksIndexPath);
    const batchLimit = Math.max(16, ctx.config.batchSegmentLimit ?? DEFAULT_BATCH_SEGMENT_LIMIT);
    const includeReasoning = ctx.config.includeReasoning === true;
    const includeToolSummaries = ctx.config.includeToolSummaries !== false;

    let filesScanned = 0;
    let filesSkipped = 0;
    let sessionsTouched = 0;
    let segmentsEmitted = 0;
    let aborted = false;

    let db: SqlDatabase | null = null;
    try {
      db = openSqlite(mainDbPath, { readOnly: true });
      const sessions = db
        .prepare(
          `SELECT id, parent_id, directory, owner_project_path, title,
                  time_created, time_updated, time_deleted
           FROM session
           WHERE time_deleted IS NULL
           ORDER BY time_updated DESC`,
        )
        .all();

      ctx.onProgress?.({
        adapterId: this.id,
        totalFiles: sessions.length,
        processedFiles: 0,
        currentFile: mainDbPath,
      });

      const stmtMessages = db.prepare(
        `SELECT id, time_created, sequence, data
         FROM message
         WHERE session_id = ? AND COALESCE(sequence, -1) > ?
         ORDER BY COALESCE(sequence, 0) ASC, time_created ASC`,
      );
      const stmtParts = db.prepare(
        `SELECT id, time_created, sequence, data
         FROM part
         WHERE message_id = ?
         ORDER BY COALESCE(sequence, 0) ASC, time_created ASC`,
      );

      for (let sIdx = 0; sIdx < sessions.length; sIdx += 1) {
        if (ctx.signal.aborted) {
          aborted = true;
          break;
        }

        const ses = sessions[sIdx]!;
        const sessionId = readStr(ses.id);
        if (!sessionId) {
          filesSkipped += 1;
          continue;
        }

        const parentSession = readStr(ses.parent_id);
        if (
          ctx.isTombstoned("zcode", sessionId)
          || ctx.isAnalystSession("zcode", sessionId, parentSession)
        ) {
          filesSkipped += 1;
          continue;
        }

        const watermark = ctx.getWatermark("zcode", sessionId);
        const updatedMs = Number(ses.time_updated ?? 0);
        if (!watermark && updatedMs > 0 && !isWithinMaxAge(updatedMs, ctx.config.maxAgeDays)) {
          filesSkipped += 1;
          continue;
        }
        if (
          watermark
          && watermark.bytesTotal === st.size
          && sameMtimeNs(watermark.mtimeNs, st.mtimeNs)
        ) {
          filesSkipped += 1;
          continue;
        }

        const afterSeq = watermark?.lastSeqSeen ?? -1;
        const msgRows = stmtMessages.all(sessionId, afterSeq);
        if (msgRows.length === 0) {
          filesSkipped += 1;
          ctx.onProgress?.({
            adapterId: this.id,
            totalFiles: sessions.length,
            processedFiles: sIdx + 1,
            currentFile: `${mainDbPath}#${sessionId}`,
          });
          continue;
        }

        filesScanned += 1;
        const taskHint = tasksMeta.get(sessionId);
        const cwd =
          readStr(ses.owner_project_path)
          ?? readStr(ses.directory)
          ?? taskHint?.cwd
          ?? null;
        const title = readStr(ses.title) ?? taskHint?.title ?? null;
        const startedAt = normalizeTimestampIso(ses.time_created);
        const lastEventAt = normalizeTimestampIso(ses.time_updated, startedAt);

        const sessionInput: CorpusSessionInput = {
          host: "zcode",
          sessionId,
          title,
          cwd,
          projectId: ctx.resolveProjectIdByCwd(cwd),
          origin: parentSession ? "subagent" : "main",
          parentSession,
          delegationDepth: parentSession ? 1 : 0,
          startedAt,
          lastEventAt,
          channelKind: "host_native",
          privacyTier: "owner_private",
          isAnalyst: false,
        };

        const pendingSegments: CorpusSegmentInput[] = [];
        let maxSeq = watermark?.lastSeqSeen ?? -1;
        let eventsSeen = watermark?.eventsSeen ?? 0;
        let sessionMutated = false;

        const flushChunk = async (force: boolean): Promise<void> => {
          if (!force && pendingSegments.length === 0) return;
          const slice = pendingSegments.splice(0, pendingSegments.length);
          const res = await ctx.emitBatch(
            {
              session: sessionInput,
              segments: slice,
              source: {
                path: mainDbPath,
                format: "zcode_sqlite",
                bytesTotal: st.size,
                mtimeNs: st.mtimeNs,
                eventsSeen,
                status: "ok",
                sourceKey: sessionId,
                lastSeqSeen: maxSeq >= 0 ? maxSeq : null,
              },
              ingestMode: "file_scan",
            },
            "backfill",
          );
          const added = res.inserted + res.updated;
          segmentsEmitted += added;
          if (added > 0 || slice.length > 0) sessionMutated = true;
          ctx.onProgress?.({
            adapterId: this.id,
            totalFiles: sessions.length,
            processedFiles: sIdx + 1,
            segmentsAdded: added,
            currentFile: `${mainDbPath}#${sessionId}`,
            sessionId,
          });
        };

        for (const msgRow of msgRows) {
          if (ctx.signal.aborted) {
            aborted = true;
            break;
          }
          const msgId = readStr(msgRow.id);
          if (!msgId) continue;

          const seqVal =
            typeof msgRow.sequence === "number" && Number.isFinite(msgRow.sequence)
              ? Math.trunc(msgRow.sequence)
              : null;
          if (seqVal !== null && seqVal > maxSeq) {
            maxSeq = seqVal;
          }
          eventsSeen += 1;

          const msgData = safeParseJsonObject(msgRow.data);
          if (!msgData) continue;
          const role = normalizeZCodeRole(msgData.role);
          if (!role) continue;

          const msgOccurredAt = normalizeTimestampIso(msgRow.time_created, lastEventAt);
          const partRows = stmtParts.all(msgId);

          let partIdx = 0;
          for (const partRow of partRows) {
            const partData = safeParseJsonObject(partRow.data);
            if (!partData) continue;

            const partType = String(partData.type ?? "").trim().toLowerCase();
            const partOccurredAt = normalizeTimestampIso(partRow.time_created, msgOccurredAt);
            const loc = `msg=${msgId}`;

            if (partType === "text") {
              if (partData.synthetic === true) continue;
              const text = readStr(partData.text);
              if (!text) continue;
              pendingSegments.push({
                host: "zcode",
                sessionId,
                loc,
                part: partIdx,
                role,
                msgId,
                turn: seqVal,
                occurredAt: partOccurredAt,
                text,
                recordKind: "dialogue",
                sourceKind: role,
                ingestMode: "file_scan",
              });
              partIdx += 1;
            } else if (partType === "tool") {
              if (!includeToolSummaries) continue;
              const toolName = readStr(partData.tool) ?? "unknown_tool";
              const state =
                partData.state && typeof partData.state === "object"
                  ? (partData.state as Record<string, unknown>)
                  : {};
              const rawStatus = readStr(state.status) ?? "ok";
              const isError =
                rawStatus.toLowerCase() === "error"
                || rawStatus.toLowerCase() === "failed"
                || state.error != null;
              const { target, argsSummary } = summarizeToolArgs(state.input, 120);
              const errorCode = isError ? extractErrorCode(state.error ?? state.output) : null;
              const stateTitle = readStr(state.title);
              const resultSummary = isError
                ? (readStr(state.error) ?? stateTitle ?? "tool_error").slice(0, 100)
                : stateTitle
                  ? stateTitle.slice(0, 100)
                  : null;
              const timeObj =
                state.time && typeof state.time === "object"
                  ? (state.time as Record<string, unknown>)
                  : null;
              const startMs = typeof timeObj?.start === "number" ? timeObj.start : null;
              const endMs = typeof timeObj?.end === "number" ? timeObj.end : null;
              const durationMs =
                startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : null;

              pendingSegments.push({
                host: "zcode",
                sessionId,
                loc,
                part: partIdx,
                role: "tool",
                msgId,
                turn: seqVal,
                occurredAt: partOccurredAt,
                text: formatToolSummaryText({
                  toolName,
                  status: rawStatus,
                  target,
                  argsSummary,
                  resultSummary,
                  durationMs,
                  errorCode,
                }),
                recordKind: "tool_summary",
                sourceKind: "zcode_tool",
                toolName,
                toolStatus: rawStatus,
                ingestMode: "file_scan",
              });
              partIdx += 1;
            } else if (partType === "reasoning") {
              if (!includeReasoning) continue;
              const text = readStr(partData.text);
              if (!text) continue;
              pendingSegments.push({
                host: "zcode",
                sessionId,
                loc,
                part: partIdx,
                role: "assistant",
                msgId,
                turn: seqVal,
                occurredAt: partOccurredAt,
                text,
                recordKind: "reasoning",
                sourceKind: "reasoning",
                ingestMode: "file_scan",
              });
              partIdx += 1;
            }
          }

          if (pendingSegments.length >= batchLimit) {
            await flushChunk(false);
          }
        }

        if (aborted) break;

        if (pendingSegments.length > 0 || maxSeq !== (watermark?.lastSeqSeen ?? -1)) {
          await flushChunk(true);
        }
        if (sessionMutated) {
          sessionsTouched += 1;
        }
      }
    } catch (err) {
      if (isSqliteBusyError(err)) {
        warnings.push(`ZCode DB busy (skipped cleanly): ${mainDbPath}`);
      } else {
        warnings.push(
          `ZCode DB ${mainDbPath} read failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close error
      }
    }

    return {
      adapterId: this.id,
      filesScanned,
      filesSkipped,
      sessionsTouched,
      segmentsEmitted,
      degradedCount: 0,
      warnings,
      aborted,
    };
  }
}
