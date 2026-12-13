/**
 * Antigravity Desktop & CLI Dual-Source Corpus Adapter (`src/app/adapters/antigravity-adapter.ts`).
 *
 * Features:
 *  - Discovers both `<antigravityHome>/conversations/*.db` (`host = "antigravity"`) and
 *    `<antigravityCliHome>/conversations/*.db` (`host = "antigravity-cli"`).
 *  - Loads optional `conversation_summaries.db` (strictly read-only) to enrich `title`,
 *    `workspace_uris` -> `cwd`, `parent_conversation_id`, `nesting_depth`, `agent_name`.
 *  - Zero-dependency pure TypeScript Protobuf wire-format decoder (`decodeProtobufFields`)
 *    supporting wire types 0 (varint), 1 (fixed64), 2 (length-delimited), 5 (fixed32)
 *    with strict bounds checks and recursion depth limit (max 6).
 *  - Incremental step polling (`WHERE idx > lastStepIdx ORDER BY idx ASC LIMIT 200`),
 *    strictly using `openSqlite(path, { readOnly: true })` in `try/finally` with graceful
 *    `SQLITE_BUSY` skip-and-warn behavior.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatToolSummaryText,
  type CorpusAdapterId,
  type CorpusChannelKind,
  type CorpusSegmentInput,
  type CorpusSessionInput,
} from "../../domain/corpus-v3.ts";
import type { CorpusDegradedInput } from "../../storage/corpus-v3-store.ts";
import { openSqlite, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import {
  existingPathsOnly,
  isSqliteBusyError,
  isWithinMaxAge,
  normalizeTimestampIso,
  sameMtimeNs,
  statFileBigInt,
  type CorpusAdapter,
  type CorpusAdapterConfig,
  type CorpusAdapterContext,
  type CorpusAdapterScanResult,
} from "./types.ts";

// ── Pure TypeScript Zero-Dependency Protobuf Wire-Format Parser ──────────────

export type ProtobufWireType = 0 | 1 | 2 | 5;

export interface ProtobufField {
  readonly fieldNumber: number;
  readonly wireType: ProtobufWireType;
  readonly varint?: bigint;
  readonly bytes?: Uint8Array;
  readonly subfields?: readonly ProtobufField[];
}

export const MAX_PROTOBUF_DEPTH = 6;
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });
const UTF8_DECODER_LENIENT = new TextDecoder("utf-8", { fatal: false });

function readVarint(
  buf: Uint8Array,
  startOffset: number,
): { readonly value: bigint; readonly nextOffset: number } | null {
  let offset = startOffset;
  let result = 0n;
  let shift = 0n;

  while (offset < buf.length && shift <= 63n) {
    const byte = buf[offset]!;
    offset += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: offset };
    }
    shift += 7n;
  }
  return null;
}

/**
 * Decodes Protobuf wire-format fields from a raw `Uint8Array` without any external library.
 * Bounds-checked, varint-capped, and recursion-capped (`maxDepth <= 6`) so malformed or
 * truncated blobs never throw or hang.
 */
export function decodeProtobufFields(
  buf: Uint8Array,
  maxDepth: number = MAX_PROTOBUF_DEPTH,
  currentDepth: number = 0,
): ProtobufField[] {
  if (!(buf instanceof Uint8Array) || buf.byteLength === 0) return [];
  const depthCap = Math.max(0, Math.min(MAX_PROTOBUF_DEPTH, Math.trunc(maxDepth)));
  if (currentDepth > depthCap) return [];

  const fields: ProtobufField[] = [];
  let offset = 0;

  while (offset < buf.byteLength) {
    const tagRes = readVarint(buf, offset);
    if (!tagRes) break;
    offset = tagRes.nextOffset;

    const tag = tagRes.value;
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (!Number.isSafeInteger(fieldNumber) || fieldNumber <= 0) {
      break;
    }

    if (wireType === 0) {
      const valRes = readVarint(buf, offset);
      if (!valRes) break;
      offset = valRes.nextOffset;
      fields.push({ fieldNumber, wireType: 0, varint: valRes.value });
      continue;
    }

    if (wireType === 1) {
      if (offset + 8 > buf.byteLength) break;
      const slice = buf.subarray(offset, offset + 8);
      offset += 8;
      fields.push({ fieldNumber, wireType: 1, bytes: slice });
      continue;
    }

    if (wireType === 2) {
      const lenRes = readVarint(buf, offset);
      if (!lenRes) break;
      offset = lenRes.nextOffset;
      const byteLen = Number(lenRes.value);
      if (!Number.isSafeInteger(byteLen) || byteLen < 0 || offset + byteLen > buf.byteLength) {
        break;
      }
      const slice = buf.subarray(offset, offset + byteLen);
      offset += byteLen;

      let subfields: ProtobufField[] | undefined;
      if (currentDepth < depthCap && byteLen >= 2 && !isLikelyPlainTextBytes(slice)) {
        const candidate = decodeProtobufFields(slice, depthCap, currentDepth + 1);
        if (candidate.length > 0 && isPlausibleSubmessage(slice, candidate)) {
          subfields = candidate;
        }
      }
      fields.push({ fieldNumber, wireType: 2, bytes: slice, subfields });
      continue;
    }

    if (wireType === 5) {
      if (offset + 4 > buf.byteLength) break;
      const slice = buf.subarray(offset, offset + 4);
      offset += 4;
      fields.push({ fieldNumber, wireType: 5, bytes: slice });
      continue;
    }

    // Unsupported/invalid wire types (3, 4, 6, 7) signal non-protobuf payload
    break;
  }

  return fields;
}

function isLikelyPlainTextBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;
  let ctrlCount = 0;
  const sampleLen = Math.min(bytes.byteLength, 256);
  for (let i = 0; i < sampleLen; i += 1) {
    const b = bytes[i]!;
    if (b === 0) return false;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      ctrlCount += 1;
    }
  }
  if (ctrlCount > 0) return false;
  try {
    UTF8_DECODER_FATAL.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function isPlausibleSubmessage(raw: Uint8Array, fields: readonly ProtobufField[]): boolean {
  if (fields.length === 0) return false;
  // Reject wildly huge bogus field numbers typical of random binary/UTF-8 text
  for (const f of fields) {
    if (f.fieldNumber > 10_000) return false;
  }
  // Ensure at least one field consumes meaningful bytes relative to payload size
  let accounted = 0;
  for (const f of fields) {
    if (f.wireType === 0) accounted += 2;
    else if (f.wireType === 1) accounted += 9;
    else if (f.wireType === 5) accounted += 5;
    else if (f.wireType === 2) accounted += 2 + (f.bytes?.byteLength ?? 0);
  }
  return accounted >= Math.min(raw.byteLength, 2);
}

function decodeUtf8Strict(bytes: Uint8Array | undefined): string | null {
  if (!bytes || bytes.byteLength === 0) return null;
  try {
    const text = UTF8_DECODER_FATAL.decode(bytes);
    // Reject strings containing NUL or excessive non-printable control chars
    let badCtrl = 0;
    const sample = Math.min(text.length, 256);
    for (let i = 0; i < sample; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 0 || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
        badCtrl += 1;
      }
    }
    if (badCtrl > 0) return null;
    const trimmed = text.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function getFieldsByNumber(
  fields: readonly ProtobufField[],
  fieldNumber: number,
): ProtobufField[] {
  return fields.filter((f) => f.fieldNumber === fieldNumber);
}

function getNestedFields(field: ProtobufField | undefined): readonly ProtobufField[] {
  if (!field || field.wireType !== 2 || !field.bytes) return [];
  if (field.subfields && field.subfields.length > 0) return field.subfields;
  return decodeProtobufFields(field.bytes, 3, 0);
}

function collectReadableTextCandidates(
  fields: readonly ProtobufField[],
  minLen: number = 4,
  out: string[] = [],
  depth: number = 0,
): string[] {
  if (depth > 4) return out;
  for (const f of fields) {
    if (f.wireType !== 2 || !f.bytes) continue;
    const text = decodeUtf8Strict(f.bytes);
    if (text && text.length >= minLen && !/^[0-9a-f-]{32,36}$/i.test(text)) {
      out.push(text);
    } else if (f.subfields && f.subfields.length > 0) {
      collectReadableTextCandidates(f.subfields, minLen, out, depth + 1);
    }
  }
  return out;
}

// ── Antigravity Step Decoding Helpers ────────────────────────────────────────

interface AntigravitySummaryRow {
  readonly conversationId: string;
  readonly title: string | null;
  readonly lastModifiedTime: string | null;
  readonly workspaceUris: string | null;
  readonly agentName: string | null;
  readonly parentConversationId: string | null;
  readonly nestingDepth: number;
}

interface AntigravitySourceSpec {
  readonly host: "antigravity" | "antigravity-cli";
  readonly baseDir: string;
  readonly conversationsDir: string;
}

const STEP_TYPE_USER_INPUT = 14;
const STEP_TYPE_ASSISTANT_REPLY = 15;
const STEP_TYPE_TOOL_SET = new Set<number>([132, 101, 17, 23]);
const STEP_PAGE_SIZE = 200;

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return null;
}

function extractOccurredAtFromMetadata(
  metaBlob: Uint8Array | null,
  fallbackIso: string,
): string {
  if (!metaBlob || metaBlob.byteLength === 0) return fallbackIso;
  const fields = decodeProtobufFields(metaBlob, 3);
  const tsWrapper = getFieldsByNumber(fields, 1)[0];
  if (tsWrapper && tsWrapper.wireType === 2) {
    const inner = getNestedFields(tsWrapper);
    const secField = getFieldsByNumber(inner, 1)[0];
    if (secField?.wireType === 0 && secField.varint != null) {
      const secs = Number(secField.varint);
      // Reasonable Unix seconds bounds: 2015-01-01 to 2100-01-01
      if (Number.isFinite(secs) && secs >= 1_420_070_400 && secs <= 4_102_444_800) {
        const nanosField = getFieldsByNumber(inner, 2)[0];
        const nanos = nanosField?.wireType === 0 && nanosField.varint != null
          ? Number(nanosField.varint)
          : 0;
        const ms = secs * 1000 + (Number.isFinite(nanos) ? Math.floor(nanos / 1_000_000) : 0);
        const d = new Date(ms);
        if (!Number.isNaN(d.getTime())) return d.toISOString();
      }
    }
  }
  return fallbackIso;
}

function extractUserStepText(payloadFields: readonly ProtobufField[]): string | null {
  const outer19 = getFieldsByNumber(payloadFields, 19)[0];
  if (outer19 && outer19.wireType === 2) {
    const inner19 = getNestedFields(outer19);
    // Primary: field 19.2
    const f2 = getFieldsByNumber(inner19, 2)[0];
    const t2 = decodeUtf8Strict(f2?.bytes);
    if (t2) return t2;

    // Secondary: field 19.3.1
    for (const f3 of getFieldsByNumber(inner19, 3)) {
      const inner3 = getNestedFields(f3);
      const f31 = getFieldsByNumber(inner3, 1)[0];
      const t31 = decodeUtf8Strict(f31?.bytes);
      if (t31) return t31;
      const direct3 = decodeUtf8Strict(f3.bytes);
      if (direct3) return direct3;
    }

    const fallback = collectReadableTextCandidates(inner19, 2);
    if (fallback.length > 0) {
      fallback.sort((a, b) => b.length - a.length);
      return fallback[0]!;
    }
  }
  return null;
}

function extractAssistantStepText(payloadFields: readonly ProtobufField[]): string | null {
  const outer20 = getFieldsByNumber(payloadFields, 20)[0];
  if (outer20 && outer20.wireType === 2) {
    const inner20 = getNestedFields(outer20);
    // Primary: field 20.3 (concatenating repeated field 3 blocks if multiple)
    const primaryParts: string[] = [];
    for (const f3 of getFieldsByNumber(inner20, 3)) {
      const text = decodeUtf8Strict(f3.bytes);
      if (text) primaryParts.push(text);
    }
    if (primaryParts.length > 0) {
      return primaryParts.join("\n").trim();
    }

    // Fallback: collect readable text blocks inside field 20 (excluding tool-call field 7 & short model tags)
    const fallbackParts: string[] = [];
    for (const f of inner20) {
      if (f.fieldNumber === 7 || f.fieldNumber === 6 || f.fieldNumber === 15) continue;
      if (f.wireType === 2 && f.bytes) {
        const text = decodeUtf8Strict(f.bytes);
        if (text && text.length >= 4 && !/^[0-9a-f-]{32,36}$/i.test(text)) {
          fallbackParts.push(text);
        }
      }
    }
    if (fallbackParts.length > 0) {
      return fallbackParts.join("\n").trim();
    }
  }
  return null;
}

function mapAntigravityStepStatus(status: number): string {
  switch (status) {
    case 0:
      return "pending";
    case 1:
      return "running";
    case 2:
      return "waiting";
    case 3:
      return "ok";
    case 4:
      return "error";
    case 5:
      return "cancelled";
    default:
      return `status_${String(status)}`;
  }
}

function extractToolStepSummary(
  stepType: number,
  status: number,
  metaBlob: Uint8Array | null,
  payloadFields: readonly ProtobufField[],
): { readonly toolName: string; readonly toolStatus: string; readonly text: string } {
  const defaultToolName =
    stepType === 132
      ? "agy_tool_exec"
      : stepType === 101
        ? "agy_checkpoint"
        : stepType === 17
          ? "agy_plan_step"
          : "agy_action";

  let toolName = defaultToolName;
  let target: string | null = null;
  let argsSummary: string | null = null;

  // Try metadata.4 (tool call descriptor: field 1=id, field 2=toolName, field 3=args)
  if (metaBlob && metaBlob.byteLength > 0) {
    const metaFields = decodeProtobufFields(metaBlob, 3);
    const f4 = getFieldsByNumber(metaFields, 4)[0];
    if (f4 && f4.wireType === 2) {
      const inner4 = getNestedFields(f4);
      const maybeName = decodeUtf8Strict(getFieldsByNumber(inner4, 2)[0]?.bytes);
      const maybeArgs = decodeUtf8Strict(getFieldsByNumber(inner4, 3)[0]?.bytes);
      if (maybeName && maybeName.length <= 64) {
        toolName = maybeName;
      }
      if (maybeArgs) {
        argsSummary = maybeArgs.slice(0, 90);
      }
    }
  }

  // Try step_payload specific fields (e.g. 140 for step_type=132, 24 for step_type=17)
  if (stepType === 132) {
    const f140 = getFieldsByNumber(payloadFields, 140)[0];
    if (f140 && f140.wireType === 2) {
      const inner140 = getNestedFields(f140);
      const req = getFieldsByNumber(inner140, 1)[0];
      if (req && req.wireType === 2) {
        const innerReq = getNestedFields(req);
        const cmdOrAction = decodeUtf8Strict(getFieldsByNumber(innerReq, 1)[0]?.bytes);
        const pathOrTarget = decodeUtf8Strict(getFieldsByNumber(innerReq, 2)[0]?.bytes);
        if (cmdOrAction && toolName === defaultToolName) {
          toolName = cmdOrAction.slice(0, 48);
        }
        if (pathOrTarget) {
          target = pathOrTarget.slice(0, 80);
        }
      }
    }
  } else if (stepType === 17) {
    const f24 = getFieldsByNumber(payloadFields, 24)[0];
    if (f24 && f24.wireType === 2) {
      const inner24 = getNestedFields(f24);
      const planText = decodeUtf8Strict(getFieldsByNumber(inner24, 3)[0]?.bytes);
      if (planText) {
        argsSummary = planText.replace(/\s+/g, " ").trim().slice(0, 90);
      }
    }
  }

  const toolStatus = mapAntigravityStepStatus(status);
  const text = formatToolSummaryText({
    toolName,
    status: toolStatus,
    target,
    argsSummary,
  });
  return { toolName, toolStatus, text };
}

function parseWorkspaceUriToCwd(rawWorkspaceUris: string | null): string | null {
  if (!rawWorkspaceUris) return null;
  const trimmed = rawWorkspaceUris.trim();
  if (!trimmed) return null;

  let firstUri: string | null = null;
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === "string") {
        firstUri = parsed[0];
      }
    } catch {
      firstUri = trimmed;
    }
  } else {
    firstUri = trimmed.split(/[\r\n,]/)[0]?.trim() ?? null;
  }
  if (!firstUri) return null;

  if (firstUri.startsWith("file://")) {
    try {
      return fileURLToPath(firstUri);
    } catch {
      return firstUri;
    }
  }
  return firstUri;
}

function readSummariesMap(baseDir: string, convDir: string): Map<string, AntigravitySummaryRow> {
  const map = new Map<string, AntigravitySummaryRow>();
  const candidates = [
    join(baseDir, "conversation_summaries.db"),
    join(convDir, "conversation_summaries.db"),
  ];
  const summaryPath = candidates.find((p) => existsSync(p));
  if (!summaryPath) return map;

  let db: SqlDatabase | null = null;
  try {
    db = openSqlite(summaryPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, last_modified_time, workspace_uris,
                agent_name, parent_conversation_id, nesting_depth
         FROM conversation_summaries`,
      )
      .all();
    for (const row of rows) {
      const conversationId = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
      if (!conversationId) continue;
      map.set(conversationId, {
        conversationId,
        title: typeof row.title === "string" && row.title.trim().length > 0 ? row.title.trim() : null,
        lastModifiedTime:
          row.last_modified_time != null && String(row.last_modified_time).trim().length > 0
            ? String(row.last_modified_time).trim()
            : null,
        workspaceUris:
          typeof row.workspace_uris === "string" && row.workspace_uris.trim().length > 0
            ? row.workspace_uris.trim()
            : null,
        agentName:
          typeof row.agent_name === "string" && row.agent_name.trim().length > 0
            ? row.agent_name.trim()
            : null,
        parentConversationId:
          typeof row.parent_conversation_id === "string" && row.parent_conversation_id.trim().length > 0
            ? row.parent_conversation_id.trim()
            : null,
        nestingDepth:
          typeof row.nesting_depth === "number" && Number.isFinite(row.nesting_depth)
            ? Math.max(0, Math.trunc(row.nesting_depth))
            : 0,
      });
    }
  } catch {
    // Summaries DB is optional metadata; never fail scan if busy or schema differs
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
  return map;
}

function resolveAntigravitySources(config?: CorpusAdapterConfig): AntigravitySourceSpec[] {
  const home = homedir();
  const desktopBase =
    (config?.antigravityHome && config.antigravityHome.trim())
    || (process.env.ANTIGRAVITY_HOME && process.env.ANTIGRAVITY_HOME.trim())
    || join(home, ".gemini", "antigravity");
  const cliBase =
    (config?.antigravityCliHome && config.antigravityCliHome.trim())
    || (process.env.ANTIGRAVITY_CLI_HOME && process.env.ANTIGRAVITY_CLI_HOME.trim())
    || join(home, ".gemini", "antigravity-cli");

  const specs: AntigravitySourceSpec[] = [];
  const custom = config?.customPaths?.antigravity;
  if (custom && custom.length > 0) {
    for (const p of custom) {
      const clean = p.trim();
      if (!clean || !existsSync(clean)) continue;
      const isCli = /antigravity-cli/i.test(clean);
      const convDir = existsSync(join(clean, "conversations")) ? join(clean, "conversations") : clean;
      specs.push({
        host: isCli ? "antigravity-cli" : "antigravity",
        baseDir: clean,
        conversationsDir: convDir,
      });
    }
    return specs;
  }

  for (const [host, baseDir] of [
    ["antigravity", desktopBase] as const,
    ["antigravity-cli", cliBase] as const,
  ]) {
    const convDir = join(baseDir, "conversations");
    if (existsSync(convDir)) {
      specs.push({ host, baseDir, conversationsDir: convDir });
    }
  }
  return specs;
}

// Keep lenient decoder referenced for diagnostic fallback utility
export function decodeProtobufUtf8Lossy(bytes: Uint8Array): string {
  return UTF8_DECODER_LENIENT.decode(bytes);
}

// ── Main Adapter ─────────────────────────────────────────────────────────────

export class AntigravityAdapter implements CorpusAdapter {
  readonly id: CorpusAdapterId = "antigravity";
  readonly displayName = "Antigravity (Desktop & CLI)";
  readonly channelKind: CorpusChannelKind = "host_native";

  detectPaths(config?: CorpusAdapterConfig): readonly string[] {
    const specs = resolveAntigravitySources(config);
    return existingPathsOnly(specs.map((s) => s.conversationsDir));
  }

  async scanIncremental(ctx: CorpusAdapterContext): Promise<CorpusAdapterScanResult> {
    const warnings: string[] = [];
    const specs = resolveAntigravitySources(ctx.config);
    if (specs.length === 0) {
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

    const workItems: Array<{
      readonly host: "antigravity" | "antigravity-cli";
      readonly dbPath: string;
      readonly sessionId: string;
      readonly summary: AntigravitySummaryRow | null;
    }> = [];

    for (const spec of specs) {
      const summaries = readSummariesMap(spec.baseDir, spec.conversationsDir);
      let entries;
      try {
        entries = readdirSync(spec.conversationsDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith(".db") || lower.includes("summaries")) continue;
        const dbPath = join(spec.conversationsDir, entry.name);
        const sessionId = basename(entry.name, ".db");
        workItems.push({
          host: spec.host,
          dbPath,
          sessionId,
          summary: summaries.get(sessionId) ?? null,
        });
      }
    }

    const includeToolSummaries = ctx.config.includeToolSummaries !== false;
    let filesScanned = 0;
    let filesSkipped = 0;
    let sessionsTouched = 0;
    let segmentsEmitted = 0;
    let degradedCount = 0;
    let aborted = false;

    ctx.onProgress?.({
      adapterId: this.id,
      totalFiles: workItems.length,
      processedFiles: 0,
      currentFile: null,
    });

    for (let i = 0; i < workItems.length; i += 1) {
      if (ctx.signal.aborted) {
        aborted = true;
        break;
      }
      const item = workItems[i]!;
      const st = statFileBigInt(item.dbPath);
      if (!st) {
        filesSkipped += 1;
        continue;
      }

      if (
        ctx.isTombstoned(item.host, item.sessionId)
        || ctx.isAnalystSession(item.host, item.sessionId, item.summary?.parentConversationId)
      ) {
        filesSkipped += 1;
        ctx.onProgress?.({
          adapterId: this.id,
          totalFiles: workItems.length,
          processedFiles: i + 1,
          currentFile: item.dbPath,
        });
        continue;
      }

      const watermark = ctx.getWatermark(item.host, item.sessionId);
      if (watermark && watermark.bytesTotal === st.size && sameMtimeNs(watermark.mtimeNs, st.mtimeNs)) {
        filesSkipped += 1;
        ctx.onProgress?.({
          adapterId: this.id,
          totalFiles: workItems.length,
          processedFiles: i + 1,
          currentFile: item.dbPath,
        });
        continue;
      }

      if (!watermark && !isWithinMaxAge(st.mtimeMs, ctx.config.maxAgeDays)) {
        filesSkipped += 1;
        continue;
      }

      filesScanned += 1;
      const fallbackIso = normalizeTimestampIso(
        item.summary?.lastModifiedTime ?? st.mtimeMs,
        new Date(st.mtimeMs).toISOString(),
      );
      const cwd = parseWorkspaceUriToCwd(item.summary?.workspaceUris ?? null);
      const parentSession = item.summary?.parentConversationId ?? null;
      const delegationDepth = item.summary?.nestingDepth ?? (parentSession ? 1 : 0);

      const sessionInput: CorpusSessionInput = {
        host: item.host,
        sessionId: item.sessionId,
        title: item.summary?.title ?? null,
        cwd,
        projectId: ctx.resolveProjectIdByCwd(cwd),
        origin: parentSession || delegationDepth > 0 ? "subagent" : "main",
        parentSession,
        delegationDepth,
        lastEventAt: fallbackIso,
        channelKind: "host_native",
        privacyTier: "owner_private",
        isAnalyst: false,
        extra: item.summary?.agentName ? { agentName: item.summary.agentName } : null,
      };

      let db: SqlDatabase | null = null;
      let cursorIdx = watermark?.lastStepIdx ?? -1;
      let eventsSeen = watermark?.eventsSeen ?? 0;
      let sessionMutated = false;
      const unknownStepTypesSeen = new Set<number>();

      try {
        db = openSqlite(item.dbPath, { readOnly: true });
        const stmtSteps = db.prepare(
          `SELECT idx, step_type, status, metadata, step_payload
           FROM steps
           WHERE idx > ?
           ORDER BY idx ASC
           LIMIT ?`,
        );

        while (!ctx.signal.aborted) {
          const rows = stmtSteps.all(cursorIdx, STEP_PAGE_SIZE);
          if (rows.length === 0) break;

          const segments: CorpusSegmentInput[] = [];
          const degraded: CorpusDegradedInput[] = [];
          let pageMaxIdx = cursorIdx;

          for (const row of rows) {
            const idx = Number(row.idx ?? 0);
            const stepType = Number(row.step_type ?? 0);
            const status = Number(row.status ?? 0);
            if (idx > pageMaxIdx) pageMaxIdx = idx;
            eventsSeen += 1;

            const metaBlob = toUint8Array(row.metadata);
            const payloadBlob = toUint8Array(row.step_payload);
            const occurredAt = extractOccurredAtFromMetadata(metaBlob, fallbackIso);
            const loc = `step=${String(idx)}`;

            if (stepType === STEP_TYPE_USER_INPUT) {
              if (payloadBlob) {
                const payloadFields = decodeProtobufFields(payloadBlob, MAX_PROTOBUF_DEPTH);
                const text = extractUserStepText(payloadFields);
                if (text) {
                  segments.push({
                    host: item.host,
                    sessionId: item.sessionId,
                    loc,
                    part: 0,
                    role: "user",
                    step: idx,
                    occurredAt,
                    text,
                    recordKind: "dialogue",
                    sourceKind: "user_input",
                    ingestMode: "file_scan",
                  });
                }
              }
            } else if (stepType === STEP_TYPE_ASSISTANT_REPLY) {
              if (payloadBlob) {
                const payloadFields = decodeProtobufFields(payloadBlob, MAX_PROTOBUF_DEPTH);
                const text = extractAssistantStepText(payloadFields);
                if (text) {
                  segments.push({
                    host: item.host,
                    sessionId: item.sessionId,
                    loc,
                    part: 0,
                    role: "assistant",
                    step: idx,
                    occurredAt,
                    text,
                    recordKind: "dialogue",
                    sourceKind: "assistant_reply",
                    ingestMode: "file_scan",
                  });
                }
              }
            } else if (STEP_TYPE_TOOL_SET.has(stepType)) {
              if (includeToolSummaries) {
                const payloadFields = payloadBlob
                  ? decodeProtobufFields(payloadBlob, MAX_PROTOBUF_DEPTH)
                  : [];
                const summary = extractToolStepSummary(stepType, status, metaBlob, payloadFields);
                segments.push({
                  host: item.host,
                  sessionId: item.sessionId,
                  loc,
                  part: 0,
                  role: "tool",
                  step: idx,
                  occurredAt,
                  text: summary.text,
                  recordKind: "tool_summary",
                  sourceKind: `step_type_${String(stepType)}`,
                  toolName: summary.toolName,
                  toolStatus: summary.toolStatus,
                  ingestMode: "file_scan",
                });
              }
            } else if (!unknownStepTypesSeen.has(stepType)) {
              unknownStepTypesSeen.add(stepType);
              degraded.push({
                host: item.host,
                path: item.dbPath,
                reasonCode: "unknown_step_type",
                detail: `Unmapped Antigravity step_type=${String(stepType)} at step=${String(idx)}`,
                occurredAt,
              });
            }
          }

          cursorIdx = pageMaxIdx;

          // Flush this page (<= 200 rows) with updated `lastStepIdx`
          const res = await ctx.emitBatch(
            {
              session: sessionInput,
              segments,
              degraded: degraded.length > 0 ? degraded : undefined,
              source: {
                path: item.dbPath,
                format: "antigravity_sqlite_protobuf",
                bytesTotal: st.size,
                mtimeNs: st.mtimeNs,
                eventsSeen,
                status: degraded.length > 0 ? "degraded" : "ok",
                sourceKey: item.sessionId,
                lastStepIdx: cursorIdx,
                degradedReason: degraded.length > 0 ? degraded[0]!.reasonCode : "",
              },
              ingestMode: "file_scan",
            },
            "backfill",
          );
          const added = res.inserted + res.updated;
          segmentsEmitted += added;
          degradedCount += degraded.length;
          if (added > 0 || segments.length > 0) sessionMutated = true;

          ctx.onProgress?.({
            adapterId: this.id,
            totalFiles: workItems.length,
            processedFiles: i + 1,
            segmentsAdded: added,
            degradedDelta: degraded.length,
            currentFile: item.dbPath,
            sessionId: item.sessionId,
          });

          if (rows.length < STEP_PAGE_SIZE) break;
        }

        if (ctx.signal.aborted) {
          aborted = true;
          break;
        }

        // If DB file mtime/size changed without new steps, still refresh watermark
        if (!sessionMutated && (watermark === null || !sameMtimeNs(st.mtimeNs, watermark.mtimeNs))) {
          await ctx.emitBatch(
            {
              session: sessionInput,
              segments: [],
              source: {
                path: item.dbPath,
                format: "antigravity_sqlite_protobuf",
                bytesTotal: st.size,
                mtimeNs: st.mtimeNs,
                eventsSeen,
                status: "ok",
                sourceKey: item.sessionId,
                lastStepIdx: cursorIdx >= 0 ? cursorIdx : null,
              },
              ingestMode: "file_scan",
            },
            "backfill",
          );
        }

        if (sessionMutated) {
          sessionsTouched += 1;
        }
      } catch (err) {
        if (isSqliteBusyError(err)) {
          warnings.push(`Antigravity DB busy (skipped cleanly): ${item.dbPath}`);
        } else {
          warnings.push(
            `Antigravity DB ${item.dbPath} read failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } finally {
        try {
          db?.close();
        } catch {
          // ignore close errors
        }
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
