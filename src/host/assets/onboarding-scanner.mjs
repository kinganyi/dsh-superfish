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
const CREDENTIAL_KEY_PATTERN = String.raw`(?:api[ _-]?key|access[ _-]?token|refresh[ _-]?token|token|password|passwd|secret)`;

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

function listSessionFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    if (out.length >= MAX_WALK_FILES) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= MAX_WALK_FILES) break;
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

/** Inline minimal redaction fallback (the worker cannot import the TS domain module). */
export function redactSnippet(text) {
  let out = String(text ?? "");
  let count = 0;
  // 1) Quoted values (including spaces inside quotes): replace whole quoted body, idempotent on already-masked value.
  out = out.replace(new RegExp(`((?:["']?${CREDENTIAL_KEY_PATTERN}["']?\\s*[=:：]\\s*))(?:"[^"]*"|'[^']*')`, "gi"), (m, prefix) => {
    const inner = String(m).slice(String(prefix).length);
    if (inner === '"〔已脱敏:credential〕"') return m;
    count += 1;
    return `${prefix}"〔已脱敏:credential〕"`;
  });
  // 2) Unquoted values: skip values already masked so repeated passes never double-count or wrap twice.
  out = out.replace(new RegExp(`((?:["']?${CREDENTIAL_KEY_PATTERN}["']?\\s*[=:：]\\s*))(?!["'])([^\\s，。;；}]+)`, "gi"), (m, prefix) => {
    const val = String(m).slice(String(prefix).length);
    if (val.startsWith("〔已脱敏")) return m;
    count += 1;
    return `${prefix}〔已脱敏:credential〕`;
  });
  out = out.replace(/(Authorization\s*:\s*Bearer\s+)([^\s，。;；]+)/gi, (_m, a, val) => {
    if (String(val).startsWith("〔已脱敏")) return _m;
    count += 1;
    return `${a}〔已脱敏:bearer〕`;
  });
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
    id: str(record.id, record.sessionId, event.sessionId, meta.sessionId, meta.session_id, record.session_id),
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

function buildBubbles(sessions) {
  const groups = new Map();
  for (const s of sessions) {
    const a = classifySession(s);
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
      const all = String(buf).split(/\r?\n/);
      return { status: "ok", lines: all.slice(0, MAX_LINES_PER_FILE) };
    } catch { return { status: "unreadable", lines: [] }; }
  }
  const input = createReadStream(file, { encoding: "utf8", highWaterMark: 64 * 1024 });
  const lines = [];
  try {
    const rl = createInterface({ input, crlfDelay: Infinity });
    let bytes = 0;
    for await (const line of rl) {
      bytes += line.length + 1;
      lines.push(line);
      if (bytes >= MAX_PLAIN_BYTES || lines.length >= MAX_LINES_PER_FILE) {
        rl.close();
        break;
      }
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
  const clean = rel.replace(/(?:\.jsonl)?\.(?:zstd|zst)$/i, "").replace(/\.jsonl$/i, "")
    .replace(/[^a-zA-Z0-9一-龥_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return clean || stripSessionFileSuffix(file);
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
      if (sampleTexts.length < KEYWORD_SAMPLE_LIMIT) sampleTexts.push(item.message.slice(0, 1500));
      textRedacted += redactSnippet(item.message).count;
    }
  }
  const p = file.replace(/\\/g, "/");
  const parts = p.split("/");
  const folder = metaFolder || (parts.length >= 2 ? parts[parts.length - 2] : "");
  const loopFile = basename(file).includes(LOOP_MARKER);
  if (sub) return { kind: "subagent", file, lineLength, redactedCount: 0, session: null };
  if (loopFile || title.includes(LOOP_MARKER)) return { kind: "loop", file, lineLength, redactedCount: 0, session: null };
  if (!firstAnyText && !title && !metaSessionId) return { kind: "empty", file, lineLength, redactedCount: 0, session: null };
  const excerpt = firstUser || firstAnyText || "";
  const safeExcerpt = redactSnippet(excerpt);
  const safeTitle = redactSnippet(title || stripSessionFileSuffix(file));
  const safeFolder = redactSnippet(folder);
  const redactedCount = textRedacted + safeTitle.count + safeFolder.count;
  const keywords = keywordTokens(`${safeTitle.text} ${sampleTexts.join(" ")}`);
  return {
    kind: "main", file, lineLength, redactedCount,
    session: {
      sessionId: metaSessionId || fallbackSessionId(file, rootDir),
      title: safeTitle.text,
      folder: safeFolder.text,
      keywords,
      excerpt: safeExcerpt.text.slice(0, 240),
    },
  };
}

/**
 * Stream all session files under rootDir with bounded per-file memory and return the scan snapshot.
 * @param {string} rootDir
 * @param {{ batchSize?: number, batchDelayMs?: number, onBatch?: (snapshot: object) => void }} [options]
 */
export async function scanOnboardingSessions(rootDir, options = {}) {
  const files = listSessionFiles(rootDir);
  const batchSize = Number(options.batchSize) > 0 ? Number(options.batchSize) : 4;
  const summaries = [];
  for (const file of files) summaries.push(await summarizeFile(file, rootDir));

  const totalMainCount = summaries.filter((s) => s.kind === "main").length;
  const skippedSubagentCount = summaries.filter((s) => s.kind === "subagent").length;
  const skippedLoopCount = summaries.filter((s) => s.kind === "loop").length;
  const skippedUnreadableCount = summaries.filter((s) => s.kind === "unreadable").length;
  const skippedTooLargeCount = summaries.filter((s) => s.kind === "too_large").length;

  const sessions = [];
  let scannedMainCount = 0;
  let redactedCount = 0;
  let totalRecordCount = 0;
  let filteredRecordCount = 0;

  for (const s of summaries) {
    if (s.kind !== "subagent" && s.kind !== "loop" && s.kind !== "main") continue;
    totalRecordCount += s.lineLength;
    if (s.kind === "subagent" || s.kind === "loop") { filteredRecordCount += s.lineLength; continue; }
    scannedMainCount += 1;
    redactedCount += s.redactedCount;
    sessions.push(s.session);
    if (scannedMainCount % batchSize === 0 || scannedMainCount === totalMainCount) {
      const snapshot = {
        scannedMainCount,
        totalMainCount,
        skippedSubagentCount,
        skippedLoopCount,
        redactedCount,
        bubbles: buildBubbles(sessions),
        sessions,
      };
      if (typeof options.onBatch === "function") options.onBatch(snapshot);
      if (parentPort) parentPort.postMessage({ type: "batch", payload: snapshot });
      if (Number(options.batchDelayMs) > 0) await new Promise((r) => setTimeout(r, Number(options.batchDelayMs)));
    }
  }

  const ratio = totalRecordCount > 0 ? Math.round((filteredRecordCount / totalRecordCount) * 100) : 0;
  return {
    totalFiles: files.length,
    totalMainCount,
    scannedMainCount,
    skippedSubagentCount,
    skippedLoopCount,
    redactedCount,
    bubbles: buildBubbles(sessions),
    sessions,
    totalRecordCount,
    filteredRecordCount,
    filteredPercentText: `${ratio}%`,
    filterBasis: "records",
    skippedUnreadableCount,
    skippedTooLargeCount,
  };
}

if (parentPort && workerData && typeof workerData.rootDir === "string") {
  scanOnboardingSessions(workerData.rootDir, { batchSize: workerData.batchSize, batchDelayMs: workerData.batchDelayMs })
    .then((result) => parentPort.postMessage({ type: "done", payload: result }))
    .catch((err) => parentPort.postMessage({ type: "error", message: String(err && err.message ? err.message : err) }));
}
