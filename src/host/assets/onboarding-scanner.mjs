/**
 * Cold-start A onboarding scanner — self-contained ESM worker asset.
 *
 * No relative imports: it is copied verbatim next to the built plugin and also imported by
 * vitest straight from the source tree. It reads candidate session files ONLY; it never
 * writes to the scanned directory and never acts on any text found inside a file.
 *
 * Usage as a worker_threads worker: workerData = { rootDir, batchSize? }.
 * Usage as a function: const r = await scanOnboardingSessions(rootDir, { onBatch }).
 */
import { createReadStream, readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { parentPort, workerData } from "node:worker_threads";
import { zstdDecompressSync } from "node:zlib";

const LOOP_MARKER = "sf-companion-tool-loop";
const SKIP_DIR_NAMES = new Set([".git", ".ssh", ".aws", ".gnupg", "node_modules", "__pycache__"]);
const SENSITIVE_FILE_RE = /(?:^\.|secret|credential|password|passwd|token)/i;

// Hard memory ceilings: this scanner can be called directly inside the host main process.
const MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_PLAIN_BYTES = 32 * 1024 * 1024;
const MAX_LINES_PER_FILE = 50000;
const MAX_WALK_FILES = 20000;
const KEYWORD_SAMPLE_LIMIT = 40;
const CREDENTIAL_KEY_PATTERN = String.raw`(?:api[ _-]?key|access[ _-]?(?:key|token)|refresh[ _-]?token|token|password|passwd|pwd|passphrase|secret(?:[ _-]?key)?|密码|口令|密钥|凭据|令牌|私钥)`;

function isSessionFile(name) {
  const lower = String(name).toLowerCase();
  return lower.endsWith(".jsonl") || lower.endsWith(".jsonl.zst") || lower.endsWith(".zst") ||
    lower.endsWith(".jsonl.zstd") || lower.endsWith(".zstd");
}

function isCompressedSessionFile(file) {
  const lower = String(file).toLowerCase();
  return lower.endsWith(".zst") || lower.endsWith(".zstd");
}

function stripSessionFileSuffix(file) {
  return basename(file).replace(/(?:\.jsonl)?\.(?:zstd|zst)$/i, "").replace(/\.jsonl$/i, "");
}

function listSessionFiles(rootDir, stats) {
  const out = [];
  const walk = (dir) => {
    if (out.length >= MAX_WALK_FILES) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { stats.failedDirectoryCount++; return; }
    for (const entry of entries) {
      if (out.length >= MAX_WALK_FILES) { stats.walkTruncated = true; break; }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || SKIP_DIR_NAMES.has(entry.name.toLowerCase())) continue;
        walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile() || !isSessionFile(entry.name) || SENSITIVE_FILE_RE.test(entry.name)) continue;
      out.push(join(dir, entry.name));
    }
  };
  walk(rootDir);
  out.sort();
  return out;
}

function safeJson(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function isSubagentRecord(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (obj.origin === "subagent") return true;
  if (obj.data && typeof obj.data === "object" && obj.data.origin === "subagent") return true;
  if (obj.message && typeof obj.message === "object" && obj.message.origin === "subagent") return true;
  return false;
}

/** Run before clipping excerpts. The standalone worker has no TypeScript runtime. */
export function redactSnippet(text) {
  let out = String(text ?? "");
  let count = 0;
  const mask = () => { count++; return "〔已脱敏:credential〕"; };
  out = out.replace(/-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ ){0,3}PRIVATE KEY-----|$)/g, mask);
  const assignment = new RegExp(String.raw`(["']?${CREDENTIAL_KEY_PATTERN}["']?\s*[=:：是为]\s*)("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|“[^”]*(?:”|$)|(?:Bearer\s+)?[^\s,，。;；}]+)`, "gi");
  out = out.replace(assignment, (m, prefix, value) => /^〔已脱敏:[a-z_]+〕$/i.test(value) ? m : prefix + mask());
  out = out.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, mask)
    .replace(/(?:gh[pousr]_|github_pat_|fsh_|sk-|[sr]k_(?:live|test)_)[A-Za-z0-9_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+/gi, mask)
    .replace(/(?:https?:\/\/)?open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]+/gi, mask)
    .replace(/([a-z][a-z0-9+.-]{1,15}:\/\/[^\s/@:]{1,64}:)(?!〔已脱敏:)[^\s/]+@/gi, (_, p) => p + mask() + "@")
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, v => /^[a-f\d]{32,}$/i.test(v) || new Set(v).size >= 12 ? mask() : v);
  return { text: out, count };
}

// Read only visible text parts, never tool arguments, reasoning or file attachments.
function visibleText(value, depth = 0) {
  if (depth > 6 || !value) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(v => visibleText(v, depth + 1)).filter(Boolean).join(" ");
  if (typeof value !== "object" || (value.type && !["text", "input_text", "output_text", "message"].includes(value.type))) return "";
  return visibleText(value.content ?? value.text ?? value.message ?? value.parts, depth + 1);
}

function unpack(record) {
  const event = record.event ?? record.data?.event ?? record;
  const data = event.data ?? event;
  const meta = data.session ?? data;
  const kind = event.type ?? event.kind;
  const message = ["user/message", "assistant/message", "message"].includes(kind)
    ? visibleText(data.message ?? data.content ?? data.text ?? data.parts) : "";
  const human = kind === "user/message" || data.role === "user" || data.message?.role === "user";
  const str = (...values) => values.find(x => typeof x === "string" && x.trim()) ?? "";
  return {
    title: str(record.title, event.title, meta.title),
    folder: str(record.folder, meta.folder, meta.cwd, record.cwd),
    id: str(record.sessionId, event.sessionId, meta.sessionId, meta.session_id, record.session_id, kind === "session" ? record.id : ""),
    sub: [record, event, meta].some(x => isSubagentRecord(x) || !!x.parentSessionId || !!x.parentSession),
    message, human,
  };
}

function keywordTokens(text) {
  const candidates = ["言纹", "漫剧", "分镜", "剧本", "海报", "配音", "剪辑", "插件", "路由", "引擎", "冷启动", "看板", "装修", "水电", "客厅", "主材", "预算", "报价", "Codex", "调研", "实验", "周报"];
  const lower = String(text).toLowerCase();
  const out = [];
  for (const word of candidates) if (lower.includes(word.toLowerCase())) out.push(word);
  return out.slice(0, 8);
}

function classifySession(session) {
  const hay = `${session.title} ${session.folder} ${(session.keywords || []).join(" ")} ${session.excerpt}`;
  if (/言纹|漫剧|分镜|剧本|第\s*3\s*集|海报|配音|剪辑/u.test(hay)) return { clusterId: "topic-yanwen", label: "漫剧《言纹》" };
  if (/superfish|插件|冷启动|路由|引擎|看板/iu.test(hay)) return { clusterId: "topic-superfish", label: "SuperFish 插件研发" };
  if (/装修|水电|客厅|主材|预算|报价/u.test(hay)) return { clusterId: "topic-renovation", label: "家庭装修" };
  if (/codex|调研|实验/iu.test(hay)) return { clusterId: "topic-codex", label: "Codex 外部协作" };
  return { clusterId: `topic-misc:${session.folder || "其他主题"}`, label: session.folder || "其他主题" };
}

function buildBubbles(sessions, synthetic) {
  const groups = new Map();
  for (const s of sessions) {
    const key = s.folder.trim() || s.title;
    const a = synthetic ? classifySession(s) : { clusterId: `folder:${createHash("sha256").update(key).digest("hex").slice(0, 20)}`,
      label: key.split(/[\\/]/).filter(Boolean).at(-1) || s.title };
    let g = groups.get(a.clusterId);
    if (!g) { g = { label: a.label, titles: [], folders: new Set() }; groups.set(a.clusterId, g); }
    g.titles.push(s.title);
    if (s.folder) g.folders.add(s.folder);
  }
  const bubbles = [];
  for (const [clusterId, g] of groups) {
    bubbles.push({ clusterId, label: g.label, conversationCount: g.titles.length, folderCount: g.folders.size, sampleSessionTitles: g.titles.slice(0, 5) });
  }
  bubbles.sort((a, b) => b.conversationCount - a.conversationCount || String(a.label).localeCompare(String(b.label), "zh-CN"));
  return bubbles;
}

async function readBoundedLines(file) {
  let st;
  try { st = statSync(file); } catch { return { status: "unreadable", lines: [] }; }
  if (isCompressedSessionFile(file)) {
    if (st.size > MAX_COMPRESSED_BYTES) return { status: "too_large", lines: [] };
    try {
      const buf = zstdDecompressSync(readFileSync(file), { maxOutputLength: MAX_DECOMPRESSED_BYTES });
      const all = String(buf).split(/\r?\n/, MAX_LINES_PER_FILE + 1);
      return { status: "ok", lines: all.slice(0, MAX_LINES_PER_FILE), truncated: all.length > MAX_LINES_PER_FILE };
    } catch (e) { return { status: e.code === "ERR_BUFFER_TOO_LARGE" ? "too_large" : "unreadable", lines: [] }; }
  }
  if (st.size > MAX_PLAIN_BYTES) return { status: "too_large", lines: [] };
  const input = createReadStream(file, { encoding: "utf8", highWaterMark: 64 * 1024 });
  const lines = [];
  try {
    const rl = createInterface({ input, crlfDelay: Infinity });
    let bytes = 0;
    for await (const line of rl) {
      bytes += Buffer.byteLength(line) + 1;
      if (lines.length >= MAX_LINES_PER_FILE || bytes > MAX_PLAIN_BYTES + 1) return { status: "ok", lines, truncated: true };
      lines.push(line);
    }
    return { status: "ok", lines };
  } catch {
    return { status: "unreadable", lines: [] };
  } finally {
    input.destroy();
  }
}

function fallbackSessionId(file, rootDir) {
  const rel = relative(rootDir, file).replace(/\\/g, "/");
  return `unverified-${createHash("sha256").update(rel).digest("hex").slice(0, 20)}`;
}

async function summarizeFile(file, rootDir) {
  const r = await readBoundedLines(file);
  const lineLength = r.lines.length;
  if (r.status !== "ok") {
    return { kind: r.status, file, lineLength: 0, redactedCount: 0, session: null };
  }
  let title = "";
  let metaSessionId = "";
  let metaFolder = "";
  let sub = false;
  let firstUser = "";
  let firstAnyText = "";
  const sampleTexts = [];
  let textRedacted = 0;
  for (const line of r.lines) {
    if (!line || !line.trim()) continue;
    const o = safeJson(line);
    if (!o) continue;
    const item = unpack(o);
    title ||= item.title;
    metaSessionId ||= item.id;
    metaFolder ||= item.folder;
    if (item.sub) sub = true;
    if (item.message) {
      if (!firstAnyText) firstAnyText = item.message;
      if (item.human && !firstUser) firstUser = item.message;
      const safe = redactSnippet(item.message);
      if (sampleTexts.length < KEYWORD_SAMPLE_LIMIT) sampleTexts.push(safe.text.slice(0, 1500));
      textRedacted += safe.count;
    }
  }
  const p = file.replace(/\\/g, "/");
  const parts = p.split("/");
  const folder = metaFolder || (parts.length >= 2 ? parts[parts.length - 2] : "");
  const loopFile = basename(file).includes(LOOP_MARKER);
  if (sub) return { kind: "subagent", file, lineLength, redactedCount: 0, session: null };
  if (loopFile || title.includes(LOOP_MARKER)) return { kind: "loop", file, lineLength, redactedCount: 0, session: null };
  if (!firstAnyText && !title && !metaSessionId) return { kind: "empty", file, lineLength, redactedCount: 0, session: null };
  const uuid = /^(?:session-)?[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
  if (metaSessionId && (!/^[\p{L}\d][\p{L}\d_.-]{0,127}$/u.test(metaSessionId) ||
      (!uuid.test(metaSessionId) && redactSnippet(metaSessionId).count))) return { kind: "invalidId" };
  const excerpt = firstUser || firstAnyText || "";
  const safeExcerpt = redactSnippet(excerpt);
  const safeTitle = redactSnippet(title || stripSessionFileSuffix(file));
  const safeFolder = redactSnippet(folder);
  const redactedCount = textRedacted + safeTitle.count + safeFolder.count;
  const keywords = keywordTokens(`${safeTitle.text} ${sampleTexts.join(" ")}`);
  return {
    kind: "main", file, lineLength, redactedCount, truncated: r.truncated,
    session: {
      sessionId: metaSessionId || fallbackSessionId(file, rootDir),
      title: safeTitle.text.slice(0, 512),
      folder: safeFolder.text.slice(0, 1024),
      keywords,
      excerpt: safeExcerpt.text.slice(0, 240),
    },
  };
}

/**
 * Stream all session files under rootDir with bounded per-file memory and return the scan snapshot.
 * @param {string} rootDir
 * @param {{ mode?: string, batchSize?: number, batchDelayMs?: number, onBatch?: (snapshot: object) => void }} [options]
 */
export async function scanOnboardingSessions(rootDir, options = {}) {
  const synthetic = options.mode === "synthetic";
  const stats = { skippedSubagentCount: 0, skippedLoopCount: 0, skippedUnreadableCount: 0, skippedTooLargeCount: 0,
    failedDirectoryCount: 0, truncatedFileCount: 0, walkTruncated: false, invalidIdCount: 0, redactedCount: 0 };
  const files = listSessionFiles(rootDir, stats);
  const batchSize = Number(options.batchSize) > 0 ? Math.ceil(options.batchSize) : 32;
  const sessions = [];
  const seenIds = new Set();
  let totalRecordCount = 0;
  let filteredRecordCount = 0;
  let sent = 0;
  function emit(end) {
    const delta = sessions.slice(sent, end);
    const snapshot = { ...stats, scannedMainCount: end, totalMainCount: synthetic ? sessions.length : 0,
      bubbles: buildBubbles(delta, synthetic), sessions: delta };
    sent = end;
    options.onBatch?.(snapshot);
    parentPort?.postMessage({ type: "batch", payload: snapshot });
  }
  for (const file of files) {
    const s = await summarizeFile(file, rootDir);
    if (s.kind === "unreadable") { stats.skippedUnreadableCount++; continue; }
    if (s.kind === "too_large") { stats.skippedTooLargeCount++; continue; }
    if (s.kind === "invalidId" || (options.mode === "real_local_free" && s.session?.sessionId.startsWith("unverified-"))) {
      stats.invalidIdCount++; continue;
    }
    if (s.kind === "empty") continue;
    totalRecordCount += s.lineLength;
    if (s.kind === "subagent") { stats.skippedSubagentCount++; filteredRecordCount += s.lineLength; continue; }
    if (s.kind === "loop") { stats.skippedLoopCount++; filteredRecordCount += s.lineLength; continue; }
    if (seenIds.has(s.session.sessionId)) { stats.invalidIdCount++; continue; }
    seenIds.add(s.session.sessionId);
    if (s.truncated) stats.truncatedFileCount++;
    stats.redactedCount += s.redactedCount;
    sessions.push(s.session);
    if (!synthetic && sessions.length - sent >= batchSize) emit(sessions.length);
  }
  if (synthetic) parentPort?.postMessage({ type: "header", payload: { ...stats, totalMainCount: sessions.length } });
  while (sent < sessions.length) {
    emit(Math.min(sent + batchSize, sessions.length));
    if (synthetic && options.batchDelayMs > 0) await new Promise(r => setTimeout(r, options.batchDelayMs));
  }

  const ratio = totalRecordCount > 0 ? Math.round((filteredRecordCount / totalRecordCount) * 100) : 0;
  return {
    totalFiles: files.length,
    ...stats,
    totalMainCount: sessions.length,
    scannedMainCount: sessions.length,
    bubbles: buildBubbles(sessions, synthetic),
    sessions,
    totalRecordCount,
    filteredRecordCount,
    filteredPercentText: `${ratio}%`,
    filterBasis: "records",
  };
}

if (parentPort && workerData && typeof workerData.rootDir === "string") {
  scanOnboardingSessions(workerData.rootDir, workerData)
    .then((result) => parentPort.postMessage({ type: "done", payload: result }))
    .catch(() => parentPort.postMessage({ type: "error", message: "扫描未完成" }));
}
