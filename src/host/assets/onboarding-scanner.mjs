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
import { createReadStream, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { parentPort, workerData } from "node:worker_threads";
import { zstdDecompressSync } from "node:zlib";

const LOOP_MARKER = "sf-companion-tool-loop";

function isSessionFile(name) {
  return name.endsWith(".jsonl") || name.endsWith(".jsonl.zst") || name.endsWith(".zst");
}

function listSessionFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (entry.isFile() && isSessionFile(entry.name)) out.push(full);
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
  out = out.replace(/((?:api[ _-]?key|token|password|passwd|secret)\s*[=:：]\s*)([^\s，。;；]+)/gi, (_m, a) => {
    count += 1;
    return `${a}〔已脱敏:credential〕`;
  });
  out = out.replace(/(Authorization\s*:\s*Bearer\s+)([^\s，。;；]+)/gi, (_m, a) => {
    count += 1;
    return `${a}〔已脱敏:bearer〕`;
  });
  return { text: out, count };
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

async function readLines(file) {
  if (file.toLowerCase().endsWith(".zst")) {
    try {
      const buf = zstdDecompressSync(readFileSync(file));
      return String(buf).split(/\r?\n/);
    } catch { return []; }
  }
  const input = createReadStream(file, { encoding: "utf8", highWaterMark: 64 * 1024 });
  const rl = createInterface({ input, crlfDelay: Infinity });
  const lines = [];
  for await (const line of rl) lines.push(line);
  return lines;
}

async function quickTotalMain(files) {
  let total = 0;
  for (const file of files) {
    if (basename(file).includes(LOOP_MARKER)) continue;
    let lines;
    try { lines = await readLines(file); } catch { continue; }
    let sub = false;
    let title = "";
    for (const line of lines.slice(0, 30)) {
      const o = safeJson(line);
      if (!o) continue;
      if (typeof o.title === "string" && !title) title = o.title;
      if (isSubagentRecord(o)) { sub = true; break; }
    }
    if (!sub && title.includes(LOOP_MARKER)) continue;
    if (!sub) total += 1;
  }
  return total;
}

/**
 * Stream all .jsonl session files under rootDir and return the scan snapshot.
 * @param {string} rootDir
 * @param {{ batchSize?: number, batchDelayMs?: number, onBatch?: (snapshot: object) => void }} [options]
 */
export async function scanOnboardingSessions(rootDir, options = {}) {
  const files = listSessionFiles(rootDir);
  const totalMainCount = await quickTotalMain(files);
  const batchSize = Number(options.batchSize) > 0 ? Number(options.batchSize) : 4;
  const sessions = [];
  let scannedMainCount = 0;
  let skippedSubagentCount = 0;
  let skippedLoopCount = 0;
  let redactedCount = 0;
  let totalRecordCount = 0;
  let filteredRecordCount = 0;

  for (const file of files) {
    let lines;
    try { lines = await readLines(file); } catch { continue; }
    totalRecordCount += lines.length;
    let title = "";
    let metaSessionId = "";
    let metaFolder = "";
    let sub = false;
    const texts = [];
    for (const line of lines) {
      if (!line || !line.trim()) continue;
      const o = safeJson(line);
      if (!o) continue;
      if (typeof o.title === "string" && !title) title = o.title;
      if (typeof o.sessionId === "string" && !metaSessionId) metaSessionId = o.sessionId;
      if (typeof o.folder === "string" && !metaFolder) metaFolder = o.folder;
      if (isSubagentRecord(o)) sub = true;
      if (o.type === "message" && typeof o.text === "string") texts.push(String(o.text));
    }
    const p = file.replace(/\\/g, "/");
    const parts = p.split("/");
    const folder = metaFolder || (parts.length >= 2 ? parts[parts.length - 2] : "");
    const loopFile = basename(file).includes(LOOP_MARKER);
    if (sub) { skippedSubagentCount += 1; filteredRecordCount += lines.length; continue; }
    if (loopFile || title.includes(LOOP_MARKER)) { skippedLoopCount += 1; filteredRecordCount += lines.length; continue; }
    scannedMainCount += 1;
    let excerpt = "";
    for (const t of texts) { if (t.includes("user") || t.length > 0) { excerpt = t; break; } }
    for (const t of texts) redactedCount += redactSnippet(t).count;
    const red = redactSnippet(excerpt.slice(0, 240));
    const keywords = keywordTokens(`${title} ${texts.join(" ")}`);
    sessions.push({
      sessionId: metaSessionId || basename(file),
      title: title || basename(file),
      folder,
      keywords,
      excerpt: red.text,
    });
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
  const result = {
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
  };
  return result;
}

if (parentPort && workerData && typeof workerData.rootDir === "string") {
  scanOnboardingSessions(workerData.rootDir, { batchSize: workerData.batchSize, batchDelayMs: workerData.batchDelayMs })
    .then((result) => parentPort.postMessage({ type: "done", payload: result }))
    .catch((err) => parentPort.postMessage({ type: "error", message: String(err && err.message ? err.message : err) }));
}
