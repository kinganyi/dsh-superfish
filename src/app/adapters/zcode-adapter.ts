/**
 * ZCode SQLite Incremental Corpus Adapter (`src/app/adapters/zcode-adapter.ts`).
 *
 * Discovers the default CLI database (`~/.zcode/cli/db/db.sqlite`) and the active desktop
 * task index. The active index follows ZCode's documented bootstrap pointer
 * `~/.zcode/v2/setting.json` -> `dataBaseDir` -> `<dataBaseDir>/.zcode/v2/tasks-index.sqlite`
 * (strictly ignoring `cli/rollout/model-io-*.jsonl` debug dumps). When a migrated root is
 * configured, the legacy `~/.zcode/v2/tasks-index.sqlite` is never paired with the default
 * database; only the selected root's index is considered.
 *
 * Reads `session`, `message` (incremental by `sequence`), and `part` strictly via
 * `openSqlite(path, { readOnly: true })` inside `try/finally`, gracefully skipping on
 * `SQLITE_BUSY`.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix, win32 } from "node:path";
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
  createSliceBudget,
  emptyScanResult,
  existingPathsOnly,
  extractErrorCode,
  isSqliteBusyError,
  isWithinMaxAge,
  normalizeTimestampIso,
  readNonEmptyStr as readStr,
  sameMtimeNs,
  sliceTick,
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

const ZCODE_BOOTSTRAP_MAX_BYTES = 64 * 1024;
const ZCODE_CREDENTIAL_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".azure",
  "credentials",
  "secrets",
  "tokens",
  "cookies",
]);

type ZCodeBootstrap =
  | { readonly state: "valid"; readonly dataBaseDir: string }
  | { readonly state: "missing" }
  | { readonly state: "invalid" };

function normalizeZCodeDir(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (trimmed.split(/[\\/]/).includes("..")) return null;
  if (process.platform === "win32") {
    const slashed = trimmed.replace(/\//g, "\\");
    if (!/^[A-Za-z]:\\/.test(slashed) || /^[A-Za-z]:\\?$/.test(slashed)) return null;
    if (slashed.slice(2).includes(":") || /[<>:"|?*]/.test(slashed.slice(2))) return null;
    const normalized = win32.normalize(slashed);
    if (!/^[A-Za-z]:\\/.test(normalized) || /^[A-Za-z]:\\?$/.test(normalized)) return null;
    return normalized.replace(/\\+$/, "") || normalized;
  }
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  const normalized = posix.normalize(trimmed);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function looksLikeZCodeCredentialPath(path: string): boolean {
  return path
    .toLowerCase()
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((segment) => ZCODE_CREDENTIAL_SEGMENTS.has(segment));
}

function resolveZCodeUserHome(): string {
  const envHome = process.platform === "win32"
    ? readStr(process.env.USERPROFILE)
    : readStr(process.env.HOME);
  return normalizeZCodeDir(envHome) ?? homedir();
}

function sameZCodePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isZCodeFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readZCodeBootstrap(userHome: string): ZCodeBootstrap {
  const settingPath = join(userHome, ".zcode", "v2", "setting.json");
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(settingPath);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
    return code === "ENOENT" || code === "ENOTDIR" ? { state: "missing" } : { state: "invalid" };
  }
  if (!st.isFile() || st.size > ZCODE_BOOTSTRAP_MAX_BYTES) return { state: "invalid" };
  let raw: string;
  try {
    raw = readFileSync(settingPath, "utf8");
  } catch {
    return { state: "invalid" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { state: "invalid" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { state: "invalid" };
  // Only this one field is read; credentials/other settings are never touched.
  const value = (parsed as Record<string, unknown>).dataBaseDir;
  if (value === undefined || value === null || value === "") return { state: "missing" };
  const normalized = normalizeZCodeDir(value);
  if (!normalized || looksLikeZCodeCredentialPath(normalized)) return { state: "invalid" };
  return { state: "valid", dataBaseDir: normalized };
}

function zcodeHomeFromSelection(dir: string): string {
  if (basename(dir).toLowerCase() === ".zcode") return dir;
  const nested = normalizeZCodeDir(join(dir, ".zcode"));
  if (nested && existsSync(nested) && statSyncSafeIsDirectory(nested)) return nested;
  return dir;
}

function statSyncSafeIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function pathsInZCodeHome(home: string): {
  readonly mainDbPath: string | null;
  readonly tasksIndexPath: string | null;
} {
  const mainCandidate = join(home, "cli", "db", "db.sqlite");
  const tasksCandidate = join(home, "v2", "tasks-index.sqlite");
  return {
    mainDbPath: isZCodeFile(mainCandidate) ? mainCandidate : null,
    tasksIndexPath: isZCodeFile(tasksCandidate) ? tasksCandidate : null,
  };
}

function resolveAutoZCodePaths(userHome: string): {
  readonly mainDbPath: string | null;
  readonly tasksIndexPath: string | null;
  readonly defaultZcodeHome: string;
  readonly activeZcodeHome: string | null;
} {
  const defaultZcodeHome = normalizeZCodeDir(join(userHome, ".zcode")) ?? join(userHome, ".zcode");
  const bootstrap = readZCodeBootstrap(userHome);
  let activeZcodeHome: string | null = null;
  if (bootstrap.state === "valid") {
    activeZcodeHome = normalizeZCodeDir(join(bootstrap.dataBaseDir, ".zcode"));
  } else if (bootstrap.state === "missing") {
    const envBase = normalizeZCodeDir(process.env.ZCODE_DATA_BASE_DIR);
    activeZcodeHome = envBase && !looksLikeZCodeCredentialPath(envBase)
      ? normalizeZCodeDir(join(envBase, ".zcode"))
      : defaultZcodeHome;
  }
  const mainCandidates = [join(defaultZcodeHome, "cli", "db", "db.sqlite")];
  if (activeZcodeHome && !sameZCodePath(activeZcodeHome, defaultZcodeHome)) {
    mainCandidates.push(join(activeZcodeHome, "cli", "db", "db.sqlite"));
  }
  const mainDbPath = mainCandidates.find((candidate) => isZCodeFile(candidate)) ?? null;
  let tasksIndexPath: string | null = null;
  if (activeZcodeHome) {
    const activeTasks = join(activeZcodeHome, "v2", "tasks-index.sqlite");
    if (isZCodeFile(activeTasks)) tasksIndexPath = activeTasks;
  }
  return { mainDbPath, tasksIndexPath, defaultZcodeHome, activeZcodeHome };
}

function pickPreferredZCodeIndex(
  candidates: readonly string[],
  activeIndex: string | null,
  legacyIndex: string,
): string | null {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of candidates) {
    const key = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  if (unique.length === 0) return null;
  if (activeIndex) {
    const activeHit = unique.find((candidate) => sameZCodePath(candidate, activeIndex));
    if (activeHit) return activeHit;
  }
  const nonLegacy = unique.filter((candidate) => !sameZCodePath(candidate, legacyIndex));
  const pool = nonLegacy.length > 0 ? nonLegacy : unique;
  if (pool.length === 1) return pool[0]!;
  return pool.slice().sort((a, b) => {
    let aMtime = 0;
    let bMtime = 0;
    try {
      aMtime = statSync(a).mtimeMs;
    } catch {
      aMtime = 0;
    }
    try {
      bMtime = statSync(b).mtimeMs;
    } catch {
      bMtime = 0;
    }
    if (aMtime !== bMtime) return bMtime - aMtime;
    return a.localeCompare(b);
  })[0]!;
}

function resolveZCodeDbPaths(config?: CorpusAdapterConfig): {
  readonly mainDbPath: string | null;
  readonly tasksIndexPath: string | null;
} {
  const userHome = resolveZCodeUserHome();
  const custom = config?.customPaths?.zcode;
  if (!custom || custom.length === 0) {
    const explicitHome = readStr(config?.zcodeHome) ?? readStr(process.env.ZCODE_HOME);
    if (explicitHome) {
      const normalized = normalizeZCodeDir(explicitHome);
      if (!normalized) return { mainDbPath: null, tasksIndexPath: null };
      return pathsInZCodeHome(zcodeHomeFromSelection(normalized));
    }
  }
  const auto = resolveAutoZCodePaths(userHome);
  if (custom && custom.length > 0) {
    let explicitMain: string | null = null;
    const mainCandidates: string[] = [];
    const indexCandidates: string[] = [];
    for (const rawPath of custom) {
      const clean = rawPath.trim();
      if (!clean || !existsSync(clean)) continue;
      const lower = clean.toLowerCase();
      if (lower.endsWith("tasks-index.sqlite")) {
        if (isZCodeFile(clean)) indexCandidates.push(clean);
      } else if (lower.endsWith(".sqlite") || lower.endsWith(".db")) {
        if (isZCodeFile(clean)) explicitMain = clean;
      } else {
        const home = zcodeHomeFromSelection(normalizeZCodeDir(clean) ?? clean);
        const candidateMain = join(home, "cli", "db", "db.sqlite");
        if (isZCodeFile(candidateMain)) mainCandidates.push(candidateMain);
        const candidateTasks = join(home, "v2", "tasks-index.sqlite");
        if (isZCodeFile(candidateTasks)) indexCandidates.push(candidateTasks);
      }
    }
    const legacyIndex = join(auto.defaultZcodeHome, "v2", "tasks-index.sqlite");
    return {
      mainDbPath: explicitMain ?? mainCandidates[0] ?? null,
      tasksIndexPath: pickPreferredZCodeIndex(indexCandidates, auto.tasksIndexPath, legacyIndex),
    };
  }

  return { mainDbPath: auto.mainDbPath, tasksIndexPath: auto.tasksIndexPath };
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
      return emptyScanResult(this.id, warnings);
    }

    const st = statFileBigInt(mainDbPath);
    if (!st) {
      return emptyScanResult(this.id, warnings);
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

      // v2.6 cooperative slice: yields every 16 sessions / 16 messages or 8 ms.
      const sessionSlice = createSliceBudget();
      const messageSlice = createSliceBudget();

      for (let sIdx = 0; sIdx < sessions.length; sIdx += 1) {
        if (ctx.signal.aborted) {
          aborted = true;
          break;
        }
        await sliceTick(sessionSlice);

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
          await sliceTick(messageSlice);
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
