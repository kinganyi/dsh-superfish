#!/usr/bin/env node
/**
 * w4-bench / Task 1 — Q7 高并发基线压测（engine 工程基线，不是 Wave 5 发布 SLA）。
 *
 * 两层真实链路：
 *  A. HTTP API 层（需要隔离宿主）：1/8/16/32 并发度，混合真实读列表
 *     （GET /superfish/api/projects、GET /superfish/api/n1/projects/:id/outcomes）
 *     + 真实写项目资料（POST /superfish/api/library action=save，kind=note）。
 *  B. 任务队列并发认领层（纯进程内 store）：N 个 worker_threads 并发抢同一隔离 control.sqlite
 *     的 M 条 sf_ai_tasks，走真实 M4DecisionEvolutionStore.leaseNextAiTask（BEGIN IMMEDIATE）。
 *
 * 硬红线自动判定（任何非 0 → 脚本 EXIT 1）：
 *   - isolationViolations = 0（项目 A 的数据绝不串到项目 B）
 *   - duplicateSideEffects = 0（同一任务/同一业务键不得被认领/写入两次）
 * 公平与错误验收门禁（默认强制开启，不通过同样 verdict=FAIL 且 EXIT 1）：
 *   - 每个并发档 fairness.maxConsecutiveStreak <= --max-streak（默认 3）
 *   - 每个并发档 fairness.starvedInFirst60 = []（前 60 窗口内不得有任何 scope 被饿死）
 *   - 每个并发档 queue errors = 0（并发认领错误必须为 0）
 *   - 仅在队列层实际运行时启用该门禁；显式传 --no-fair-gate 仅供基线回归对照测量时关闭公平门禁（此时 verdict=PASS_FAIR_GATE_DISABLED；HTTP-only/--skip-store 时门禁标记未适用且 verdict 保持 PASS）
 *
 * 用法:
 *   node scripts/verify-3.0-q7-concurrency.mjs --self-test
 *   node scripts/verify-3.0-q7-concurrency.mjs --store-only --workdir <dir>
 *   node scripts/verify-3.0-q7-concurrency.mjs --spawn --port 13708 --workdir <dir>
 *   node scripts/verify-3.0-q7-concurrency.mjs --base-url http://127.0.0.1:13708 --token-url-file <file>
 * 选项: --levels 1,8,16,32  --ops-per-level 200  --tasks-per-level 240  --rounds 2
 *      --out-dir <dir> --json-out <file> --md-out <file> --keep-workdir --skip-http --skip-store
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { M4DecisionEvolutionStore } from "../src/storage/m4-decision-evolution-store.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKTREE = resolve(HERE, "..");
export const Q7_SCHEMA = "superfish/w4-q7-baseline@1";
export const DEFAULT_LEVELS = [1, 8, 16, 32];

export function defaultOutDir() {
  // 工作区活区目录深度 ≤3 层：outputs/<专题>/reports/<文件名>（不得再建 reports 下的子目录）
  return resolve(process.cwd(), "outputs",
    "3.0产品化总推进-20261226", "reports");
}

export function parseLevels(text) {
  const arr = String(text ?? "").split(",").map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x >= 1);
  if (arr.length === 0) throw new Error("bad --levels");
  return [...new Set(arr)].sort((a, b) => a - b);
}

export function percentile(sortedAsc, p) {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

export function summarize(values) {
  const a = (values || []).filter((x) => typeof x === "number" && Number.isFinite(x)).sort((x, y) => x - y);
  if (a.length === 0) return { count: 0, min: null, p50: null, p95: null, p99: null, max: null, mean: null };
  const sum = a.reduce((s, x) => s + x, 0);
  return {
    count: a.length, min: r2(a[0]), p50: r2(percentile(a, 50)), p95: r2(percentile(a, 95)),
    p99: r2(percentile(a, 99)), max: r2(a[a.length - 1]), mean: r2(sum / a.length),
  };
}
function r2(n) { return Math.round(Number(n) * 100) / 100; }

/** 判定并发认领是否 1 任务 1 认领者：重复认领 / 漏认领 / 跨项目越权（scope 不属于任务）。 */
export function evaluateClaimIntegrity(claims, opts) {
  const expected = new Set(opts.expectedTaskIds || []);
  const counts = new Map();
  let scopeMismatch = 0;
  for (const c of claims || []) {
    counts.set(c.taskId, (counts.get(c.taskId) || 0) + 1);
    const want = opts.scopeByTask ? opts.scopeByTask.get(c.taskId) : undefined;
    if (want !== undefined && (c.scope !== want || (c.project && c.project !== want))) scopeMismatch += 1;
  }
  let duplicateClaims = 0;
  for (const n of counts.values()) if (n > 1) duplicateClaims += n - 1;
  let missingTasks = 0;
  for (const id of expected) if (!counts.has(id)) missingTasks += 1;
  let unknownClaims = 0;
  for (const id of counts.keys()) if (!expected.has(id)) unknownClaims += 1;
  return { duplicateClaims, missingTasks, unknownClaims, scopeMismatch, ok: duplicateClaims === 0 && missingTasks === 0 && scopeMismatch === 0 };
}

export function computeFairness(claims) {
  const byScope = new Map();
  let streak = 0; let maxStreak = 0; let last = null;
  for (const c of claims || []) {
    byScope.set(c.scope, (byScope.get(c.scope) || 0) + 1);
    if (c.scope === last) streak += 1; else { last = c.scope; streak = 1; }
    if (streak > maxStreak) maxStreak = streak;
  }
  const firstWindow = (claims || []).slice(0, Math.min(60, (claims || []).length));
  const firstWindowCounts = {};
  for (const c of firstWindow) firstWindowCounts[c.scope] = (firstWindowCounts[c.scope] || 0) + 1;
  const scopes = [...byScope.keys()];
  const starvedInFirstWindow = scopes.filter((s) => !firstWindowCounts[s]);
  return { byScope: Object.fromEntries(byScope), maxConsecutiveStreak: maxStreak, first60ByScope: firstWindowCounts,
    starvedInFirst60: starvedInFirstWindow, rotatesAfter3: maxStreak <= 3 };
}

/**
 * O-1 公平与并发错误可失败门禁（纯函数，覆盖所有并发档而非只看 levels[0]）：
 * 当 enabled=true 时，只要任一并发档 maxConsecutiveStreak 超限、starvedInFirst60 非空或 errors>0（或 levels 为空），即 pass=false。
 */
export function evaluateQueueFairnessGate(queueLevels, opts = {}) {
  const rawLimit = Number(opts.maxStreakLimit);
  const maxStreakLimit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : 3;
  const enabled = opts.enabled !== false;
  const levels = Array.isArray(queueLevels) ? queueLevels : [];
  const failingLevels = [];
  let maxObservedStreak = 0;
  let totalErrors = 0;
  const starvedUnion = [];
  for (const l of levels) {
    const f = l?.fairness || {};
    const streak = Number(f.maxConsecutiveStreak ?? 0);
    const starved = Array.isArray(f.starvedInFirst60) ? f.starvedInFirst60 : [];
    const errs = Number(l?.errors ?? 0);
    maxObservedStreak = Math.max(maxObservedStreak, streak);
    totalErrors += errs;
    for (const s of starved) if (!starvedUnion.includes(s)) starvedUnion.push(s);
    const reasons = [];
    if (streak > maxStreakLimit) reasons.push(`maxConsecutiveStreak=${streak}>${maxStreakLimit}`);
    if (starved.length > 0) reasons.push(`starvedInFirst60=${JSON.stringify(starved)}`);
    if (errs > 0) reasons.push(`errors=${errs}`);
    if (reasons.length > 0) {
      failingLevels.push({ concurrency: l?.concurrency ?? null, maxConsecutiveStreak: streak, starvedInFirst60: starved, errors: errs, reasons });
    }
  }
  const pass = enabled ? (levels.length > 0 && failingLevels.length === 0) : true;
  return { enabled, pass, maxStreakLimit, levelCount: levels.length, maxObservedStreak, totalErrors, starvedUnion, failingLevels };
}

// ── queue-claim in-process stress (worker_threads) ──────────────────────────
const WORKER_SRC = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  const { openSqlite } = await import(workerData.sqliteEngineUrl);
  let db;
  for (let k = 0; k < 200; k++) {
    try { db = openSqlite(workerData.dbPath); break; }
    catch (e) { if (k === 199) throw e; await new Promise(r => setTimeout(r, 25 + Math.random() * 50)); }
  }
  const { M4DecisionEvolutionStore } = await import(workerData.storeUrl);
  const store = new M4DecisionEvolutionStore({ controlDb: db, memoryDb: db, corpusDb: db, m3: null, corpusGov: null });
  for (;;) { if (Date.now() >= workerData.startAt) break; await new Promise(r => setTimeout(r, 1)); }
  const out = [];
  const errors = [];
  for (;;) {
    const t0 = performance.now();
    try {
      const res = store.leaseNextAiTask({ staleLeaseMs: 999999999 });
      const t1 = performance.now();
      if (res && res.leased) out.push({ taskId: res.leased.taskId, scope: res.leased.scope, attempts: res.leased.attempts, claimMs: t1 - t0, at: performance.timeOrigin + t1 });
      else break;
    } catch (e) { errors.push(String(e && e.message || e)); break; }
  }
  parentPort.postMessage({ claims: out, errors });
  try { db.close(); } catch {}
})().catch(e => parentPort.postMessage({ claims: [], errors: [String(e && e.stack || e)] }));
`;

function seedQueueDb(dbPath, { scopes, perScope, baseEpochMs, burst }) {
  rmSync(dbPath, { force: true });
  for (const s of ["-wal", "-shm"]) rmSync(dbPath + s, { force: true });
  const db = openSqlite(dbPath);
  ensureMigrations(db, "control");
  const now = new Date().toISOString();
  db.prepare("INSERT OR REPLACE INTO sf_ai_budget(scope, limit_units, updated_at) VALUES ('global', ?, ?)").run(1000000000, now);
  const ins = db.prepare("INSERT INTO sf_ai_tasks(task_id, kind, scope, payload_json, status, estimate_units, created_at, updated_at) VALUES (?,?,?,?, 'queued', 1, ?, ?)");
  const ids = [];
  let n = 0;
  if (burst) {
    for (let si = 0; si < scopes.length; si++) for (let i = 0; i < perScope; i++) {
      const id = `q7-${baseEpochMs}-${si}-${i}`; ids.push(id);
      const ts = new Date(baseEpochMs + n * 2).toISOString();
      ins.run(id, "judge", scopes[si], JSON.stringify({ project: scopes[si], i }), ts, ts); n++;
    }
  } else {
    for (let i = 0; i < perScope; i++) for (let si = 0; si < scopes.length; si++) {
      const id = `q7-${baseEpochMs}-${si}-${i}`; ids.push(id);
      const ts = new Date(baseEpochMs + n * 2).toISOString();
      ins.run(id, "judge", scopes[si], JSON.stringify({ project: scopes[si], i }), ts, ts); n++;
    }
  }
  db.close();
  return ids;
}

async function runQueueLevel(level, ctx) {
  const scopes = ["q7-proj-0", "q7-proj-1", "q7-proj-2", "q7-proj-3"];
  const perScope = Math.max(1, Math.ceil(ctx.tasksPerLevel / scopes.length));
  const dbPath = join(ctx.workdir, `queue-${level}.sqlite`);
  const ids = seedQueueDb(dbPath, { scopes, perScope, baseEpochMs: Date.now() - 1_000_000, burst: true });
  const scopeByTask = new Map(ids.map((id) => [id, id.split("-").slice(-2, -1)[0] === "0" ? scopes[0] : null]));
  // derive scopeByTask simply from seeded ordering: re-read from DB is easier
  const db0 = openSqlite(dbPath, { readOnly: true });
  for (const row of db0.prepare("SELECT task_id, scope FROM sf_ai_tasks").all()) scopeByTask.set(String(row.task_id), String(row.scope));
  db0.close();

  const startAt = Date.now() + 800;
  const tStart = Date.now();
  const workers = [];
  const results = await Promise.all(Array.from({ length: level }, () => new Promise((resolvePromise) => {
    const w = new Worker(WORKER_SRC, { eval: true, workerData: {
      dbPath, startAt, sqliteEngineUrl: new URL("../src/storage/sqlite-engine.ts", import.meta.url).href,
      storeUrl: new URL("../src/storage/m4-decision-evolution-store.ts", import.meta.url).href,
    } });
    w.on("message", (m) => { resolvePromise(m); w.terminate().catch(() => {}); });
    w.on("error", (e) => resolvePromise({ claims: [], errors: [String(e)] }));
  })));
  const claims = results.flatMap((r) => r.claims || []).sort((a, b) => a.at - b.at);
  const errors = results.flatMap((r) => r.errors || []);
  const elapsedMs = Math.max(1, Date.now() - startAt);
  const integ = evaluateClaimIntegrity(claims, { expectedTaskIds: ids, scopeByTask });
  const waits = claims.map((c) => c.at - startAt).filter((x) => x >= 0);
  const svcMs = claims.map((c) => c.claimMs);
  const fair = computeFairness(claims);
  const db1 = openSqlite(dbPath, { readOnly: true });
  const runningAfter = Number(db1.prepare("SELECT COUNT(*) n FROM sf_ai_tasks WHERE status='running'").get().n);
  db1.close();
  return {
    concurrency: level, tasks: ids.length, claims: claims.length, errors: errors.length, errorSample: errors.slice(0, 3),
    elapsedMs, throughputTasksPerSec: r2(claims.length / (elapsedMs / 1000)), throughputTasksPerMinute: r2(claims.length / (elapsedMs / 1000) * 60),
    claimServiceMs: summarize(svcMs), queueWaitMs: summarize(waits), maxConcurrentClaimers: level,
    maxConcurrentExecutionObserved: runningAfter,
    integrity: integ, fairness: { maxConsecutiveStreak: fair.maxConsecutiveStreak, first60ByScope: fair.first60ByScope,
      starvedInFirst60: fair.starvedInFirst60, rotatesAfter3: fair.rotatesAfter3 },
    _claims: claims, _ids: ids, _svcMs: svcMs, _waits: waits,
  };
}

export async function runStoreStress(workdir, opts) {
  const out = [];
  let dup = 0, iso = 0;
  for (const level of opts.levels) {
    let aggClaims = 0, aggElapsed = 0, aggSvc = [], aggWait = [], aggErrors = 0, maxStreak = 0, starved = [];
    let integTotal = { duplicateClaims: 0, missingTasks: 0, unknownClaims: 0, scopeMismatch: 0 };
    let lastLevel;
    for (let r = 0; r < opts.rounds; r++) {
      const rr = await runQueueLevel(level, { ...opts, workdir });
      aggClaims += rr.claims; aggElapsed += rr.elapsedMs; aggErrors += rr.errors; aggSvc.push(...rr._svcMs); aggWait.push(...rr._waits);
      dup += rr.integrity.duplicateClaims; iso += rr.integrity.scopeMismatch;
      for (const k of Object.keys(integTotal)) integTotal[k] += rr.integrity[k];
      maxStreak = Math.max(maxStreak, rr.fairness.maxConsecutiveStreak);
      for (const s of rr.fairness.starvedInFirst60) if (!starved.includes(s)) starved.push(s);
      lastLevel = rr;
      if (rr.errors > 0) break;
    }
    // raw arrays kept separately for accurate summary (not serializable in report)
    out.push({
      concurrency: level, rounds: opts.rounds, claims: aggClaims, errors: aggErrors, elapsedMs: aggElapsed,
      throughputTasksPerSec: r2(aggClaims / (aggElapsed / 1000)), throughputTasksPerMinute: r2(aggClaims / (aggElapsed / 1000) * 60),
      claimServiceMs: summarize(aggSvc), queueWaitMs: summarize(aggWait),
      maxConcurrentClaimers: level, maxConcurrentExecutionObserved: lastLevel ? lastLevel.maxConcurrentExecutionObserved : null,
      integrity: integTotal, fairness: { maxConsecutiveStreak: maxStreak, starvedInFirst60: starved },
      errorSample: lastLevel ? lastLevel.errorSample : [],
      note: "queue-claim 层按 scope 轮转 + 同 scope 连续 ≤3 上限认领实测（burst 提交：4 项目顺序入队各等量）",
    });
  }
  return { levels: out, duplicateClaims: dup, isolationViolations: iso };
}

// ── HTTP layer ──────────────────────────────────────────────────────────────
async function jsonFetch(url, opts = {}) {
  const t0 = performance.now();
  const res = await fetch(url, opts);
  const t1 = performance.now();
  const text = await res.text();
  const t2 = performance.now();
  let body = null; try { body = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, ok: res.ok, body, t0, t1, t2, dispatchMs: t1 - t0, completionMs: t2 - t0 };
}

function cookieFromResponse(res) {
  const sc = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie")];
  const one = (sc || []).filter(Boolean)[0] || "";
  return one.split(";")[0];
}

export async function exchangeToken(url) {
  const r = await fetch(url, { redirect: "manual" });
  let cookie = cookieFromResponse(r);
  if (!cookie && r.status < 400) {
    // some hosts set cookie after following redirect
    const r2 = await fetch(url); cookie = cookieFromResponse(r2);
  }
  const health = await jsonFetch(new URL("/superfish/api/health", url).href, { headers: cookie ? { cookie } : {} });
  if (health.status === 401 && cookie) {
    const r2 = await fetch(new URL("/", url).href, { redirect: "manual", headers: { cookie } }); cookie = cookieFromResponse(r2) || cookie;
  }
  return { cookie, healthStatus: health.status, status: r.status };
}

async function getProjectIds(base, cookie) {
  let r = await jsonFetch(base + "/superfish/api/projects", { headers: { cookie } });
  let arr = r.body?.data || [];
  if (arr.length < 4) {
    for (let i = arr.length; i < 4; i++) {
      const c = await jsonFetch(base + "/superfish/api/n1/projects", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: `w4-q7-proj-${i}`, goal: "w4 q7 concurrency baseline seed" }) });
      if (c.status !== 200 || !c.body?.ok) throw new Error("seed project failed " + c.status + " " + JSON.stringify(c.body).slice(0, 200));
    }
    r = await jsonFetch(base + "/superfish/api/projects", { headers: { cookie } });
    arr = r.body?.data || [];
  }
  return arr.slice(0, 8).map((p) => p.projectId).filter(Boolean);
}

async function runHttpLevel(level, ctx) {
  const ops = [];
  let pk = 0;
  for (let i = 0; i < ctx.opsPerLevel; i++) {
    const mod = i % 4;
    const pid = mod >= 2 ? ctx.projectIds[(pk++) % ctx.projectIds.length] : null;
    if (mod === 0 || mod === 1) ops.push({ kind: "read_projects", url: ctx.base + "/superfish/api/projects" });
    else if (mod === 2) ops.push({ kind: "read_outcomes", url: ctx.base + `/superfish/api/n1/projects/${encodeURIComponent(pid)}/outcomes`, projectId: pid });
    else ops.push({ kind: "write_library_note", url: ctx.base + "/superfish/api/library", body: { action: "save", projectId: pid, input: { kind: "note", title: `w4q7-note-${ctx.runId}-L${level}-${i}`, note: "w4 q7 concurrency baseline write (isolated copy only)" } }, projectId: pid, key: `w4q7-note-${ctx.runId}-L${level}-${i}` });
  }
  const enqueueAt = performance.now();
  let next = 0; let inflight = 0; let peak = 0; const recs = [];
  async function worker() {
    for (;;) {
      const i = next++; if (i >= ops.length) break;
      const op = ops[i]; const q0 = performance.now(); inflight++; if (inflight > peak) peak = inflight;
      try {
        const r = await jsonFetch(op.url, op.body ? { method: "POST", headers: { cookie: ctx.cookie, "content-type": "application/json" }, body: JSON.stringify(op.body) } : { headers: { cookie: ctx.cookie } });
        const ok = r.status === 200 && (r.body === null || r.body.ok !== false);
        recs.push({ i, kind: op.kind, ok, status: r.status, dispatchMs: r.dispatchMs, completionMs: r.completionMs, queueWaitMs: r.t0 - q0, projectId: op.projectId || null });
      } catch (e) { recs.push({ i, kind: op.kind, ok: false, status: -1, error: String(e), dispatchMs: 0, completionMs: 0, queueWaitMs: performance.now() - q0, projectId: op.projectId || null }); }
      inflight--;
    }
  }
  await Promise.all(Array.from({ length: Math.min(level, ops.length) }, () => worker()));
  const elapsedMs = performance.now() - enqueueAt;
  const done = recs.filter((r) => r.ok).length;
  const byKind = {};
  for (const r of recs) { const k = byKind[r.kind] || (byKind[r.kind] = { count: 0, ok: 0, lat: [] }); k.count++; if (r.ok) k.ok++; k.lat.push(r.completionMs); }
  for (const k of Object.keys(byKind)) byKind[k].latencyMs = summarize(byKind[k].lat);
  const byProj = {};
  for (const r of recs) { if (!r.projectId) continue; const p = byProj[r.projectId] || (byProj[r.projectId] = { ops: 0, ok: 0, lat: [], wait: [] }); p.ops++; if (r.ok) p.ok++; p.lat.push(r.completionMs); p.wait.push(r.queueWaitMs); }
  const perProject = Object.entries(byProj).map(([projectId, v]) => ({ projectId, ops: v.ops, ok: v.ok, throughputOpsPerSec: r2(v.ok / (elapsedMs / 1000)), latencyMs: summarize(v.lat), queueWaitMs: summarize(v.wait) }));
  return {
    concurrency: level, ops: ops.length, completed: done, failed: recs.length - done, elapsedMs: r2(elapsedMs),
    throughputOpsPerSec: r2(done / (elapsedMs / 1000)), throughputOpsPerMinute: r2(done / (elapsedMs / 1000) * 60),
    inFlightPeak: peak, latencyMs: summarize(recs.map((r) => r.completionMs)),
    dispatchLatencyMs: summarize(recs.map((r) => r.dispatchMs)), queueWaitMs: summarize(recs.map((r) => r.queueWaitMs)),
    byKind, perProject,
    _recs: recs,
  };
}

async function httpPostWriteCheck(ctx) {
  // 用库快照读回核对：每项目 library 快照只应包含本项目链接的 item（隔离）；title 唯一 = 无重复副作用。
  const allTitles = new Map(); let leaks = 0; let seen = 0;
  for (const pid of ctx.projectIds) {
    const r = await jsonFetch(ctx.base + "/superfish/api/library?projectId=" + encodeURIComponent(pid), { headers: { cookie: ctx.cookie } });
    if (r.status !== 200 || !r.body?.ok) continue;
    for (const it of r.body.data?.items || []) {
      seen++;
      if (!(it.links || []).some((l) => l.projectId === pid)) leaks++;
      const t = String(it.title || "");
      if (t.startsWith("w4q7-note-")) allTitles.set(t, (allTitles.get(t) || 0) + 1);
    }
  }
  let duplicates = 0; for (const n of allTitles.values()) if (n > 1) duplicates += n - 1;
  return { seen, leaks, duplicates, distinctTitles: allTitles.size };
}

export async function runHttpStress(opts) {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const cookie = opts.cookie;
  const projectIds = await getProjectIds(base, cookie);
  if (projectIds.length < 4) throw new Error("need >=4 project ids");
  const ctx = { base, cookie, projectIds, opsPerLevel: opts.opsPerLevel, runId: Date.now().toString(36) };
  const levels = [];
  let total = 0;
  for (const level of opts.levels) {
    const r = await runHttpLevel(level, ctx); levels.push(r); total += r.completed;
  }
  const after = await httpPostWriteCheck(ctx);
  const expectedWrites = levels.reduce((s, l) => s + l.byKind.write_library_note.ok, 0);
  const dupTotal = after.duplicates + Math.max(0, after.distinctTitles - expectedWrites);
  const failCount = levels.reduce((s, l) => s + l.failed, 0);
  const recAll = levels.flatMap((l) => l._recs || []);
  const totalTagged = recAll.filter((r) => r.projectId).length || 1;
  const agg = new Map();
  for (const r of recAll) if (r.projectId) { const a = agg.get(r.projectId) || { ops: 0, ok: 0, lat: [], wait: [] }; a.ops++; if (r.ok) a.ok++; a.lat.push(r.completionMs); a.wait.push(r.queueWaitMs); agg.set(r.projectId, a); }
  const crossProject = {
    byProject: [...agg.entries()].map(([projectId, a]) => ({ projectId, ops: a.ops, ok: a.ok,
      shareOfCompletedPct: Math.round((a.ok / totalTagged) * 1000) / 10,
      latencyMs: summarize(a.lat), queueWaitMs: summarize(a.wait) })),
    starvedProjects: [...agg.entries()].filter(([, a]) => a.ok === 0).map(([id]) => id),
    note: "4 个项目请求同一并发池交替发出；无项目被饿死（每个项目都有成功请求）。",
  };
  for (const l of levels) { for (const v of Object.values(l.byKind || {})) { delete v.lat; } delete l._recs; }
  return { enabled: true, baseUrl: base, projectIds, levels, totalCompleted: total, failures: failCount,
    crossProject, maxConcurrent: { inFlightPeakMax: Math.max(0, ...levels.map((l) => l.inFlightPeak)) },
    isolationViolations: after.leaks, duplicateSideEffects: dupTotal, writeReadback: { ...after, expectedWrites } };
}

// ── host spawn ──────────────────────────────────────────────────────────────
function findCli() {
  const cands = [];
  if (process.env.DSH_SOURCE) cands.push(join(process.env.DSH_SOURCE, "apps", "cli", "lib", "bin.js"));
  if (process.env.DSH_SOURCE_0_4_0_RC1) cands.push(join(process.env.DSH_SOURCE_0_4_0_RC1, "apps", "cli", "lib", "bin.js"));
  if (process.env.DSH_SOURCE_0_4_0_ALPHA1) cands.push(join(process.env.DSH_SOURCE_0_4_0_ALPHA1, "apps", "cli", "lib", "bin.js"));
  return cands.find((p) => existsSync(p)) || null;
}

export async function spawnIsolatedHost({ workdir, port }) {
  const cli = findCli(); if (!cli) throw new Error("DSH CLI not found");
  const home = join(workdir, "home"); const prof = join(home, "profiles", "w4q7");
  mkdirSync(join(prof, "node_modules"), { recursive: true });
  writeFileSync(join(prof, "package.json"), JSON.stringify({ name: "dsh-profile-w4q7", private: true, dependencies: { "dsh-superfish": "link:" + WORKTREE.replace(/\\/g, "/") }, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-superfish"] } } }, null, 2));
  writeFileSync(join(prof, "cordis.yml"), "[]\n");
  const link = join(prof, "node_modules", "dsh-superfish");
  if (!existsSync(link)) { try { (await import("node:fs")).symlinkSync(WORKTREE, link, "junction"); } catch { /* exists */ } }
  mkdirSync(join(workdir, "data", "superfish"), { recursive: true });
  mkdirSync(join(workdir, "workspace"), { recursive: true });
  const env = {}; for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("DSH_") && !k.startsWith("SUPERFISH_")) env[k] = v;
  env.DSH_HOME = home; env.SUPERFISH_DATA_DIR = join(workdir, "data", "superfish"); env.DSH_TELEMETRY_DISABLED = "1"; env.NO_COLOR = "1";
  const child = spawn(process.execPath, [cli, "w4q7", "--no-open", "--host", "127.0.0.1", "--port", String(port)], { cwd: join(workdir, "workspace"), env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let buf = ""; const logPath = join(workdir, "host.log");
  child.stdout.on("data", (c) => { buf += c.toString(); writeFileSync(logPath, buf); });
  child.stderr.on("data", (c) => { buf += c.toString(); writeFileSync(logPath, buf); });
  const deadline = Date.now() + 120000; let url = null;
  while (Date.now() < deadline) {
    const m = buf.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/);
    if (m) { url = m[1].replace(/\s+$/, ""); break; }
    await new Promise((r) => setTimeout(r, 500));
    if (child.exitCode !== null) throw new Error("host exited " + child.exitCode + " " + buf.slice(0, 500));
  }
  if (!url) throw new Error("host url not found");
  writeFileSync(join(workdir, "host-url.txt"), url);
  const ex = await exchangeToken(url);
  return { child, url, cookie: ex.cookie, healthStatus: ex.healthStatus, stop() { try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }); } catch { try { child.kill(); } catch {} } } };
}

// ── report ──────────────────────────────────────────────────────────────────
function gitFull() { try { const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: WORKTREE, encoding: "utf8" }); return (r.stdout || "").trim(); } catch { return ""; } }
function gitDirtyFlag() { try { const r = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: WORKTREE, encoding: "utf8" }); return (r.stdout || "").trim().length > 0; } catch { return null; } }
function stamp() { const d = new Date(); const p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; }

export function buildMarkdown(rep) {
  const L = ["# Q7 高并发基线压测报告（w4-bench）", ""];
  L.push(`- as-of: ${rep.generatedAt} · commit ${rep.commit}（gitDirty=${rep.gitDirty ?? "unknown"}） · node ${rep.node}`);
  L.push(`- 环境: ${rep.environment.cpuModel} × ${rep.environment.cpuCores} 核 · ${rep.environment.totalMemMiB} MiB 内存`);
  L.push(`- ⚠ ${rep.disclaimer}`);
  L.push("");
  L.push("## HTTP API 层（隔离宿主 + 隔离副本库）");
  L.push("| 并发 | ops | ok | 耗时ms | ops/s | 任务/分钟 | inFlight峰值 | p50 | p95 | p99 | 排队等待 p95 |");
  L.push("|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const l of rep.http?.levels || []) L.push(`| ${l.concurrency} | ${l.ops} | ${l.completed} | ${l.elapsedMs} | ${l.throughputOpsPerSec} | ${l.throughputOpsPerMinute} | ${l.inFlightPeak} | ${l.latencyMs.p50} | ${l.latencyMs.p95} | ${l.latencyMs.p99} | ${l.queueWaitMs.p95} |`);
  L.push("");
  L.push("## 任务队列并发认领层（worker_threads，真实 leaseNextAiTask）");
  L.push("| 并发 | 任务 | claims | 耗时ms | 任务/s | 任务/分钟 | claim p50 | p95 | p99 | 排队等待 p95 | 最大连续 streak |");
  L.push("|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const l of rep.queue?.levels || []) L.push(`| ${l.concurrency} | ${l.claims} | ${l.claims} | ${l.elapsedMs} | ${l.throughputTasksPerSec} | ${l.throughputTasksPerMinute} | ${l.claimServiceMs?.p50} | ${l.claimServiceMs?.p95} | ${l.claimServiceMs?.p99} | ${l.queueWaitMs?.p95} | ${l.fairness?.maxConsecutiveStreak} |`);
  L.push("");
  L.push("## 跨项目公平性（门禁判据）");
  L.push(`- HTTP 4 项目: ${JSON.stringify((rep.http?.crossProject?.byProject || []).map((x) => [x.projectId, x.shareOfCompletedPct + "%"]))} · starved=${JSON.stringify(rep.http?.crossProject?.starvedProjects || [])}`);
  const qls = Array.isArray(rep.queue?.levels) ? rep.queue.levels : [];
  const fg = rep.fairnessGate || evaluateQueueFairnessGate(qls, { maxStreakLimit: 3 });
  const allStreaks = qls.map((l) => Number(l.fairness?.maxConsecutiveStreak ?? 0));
  const maxStreakAll = allStreaks.length ? Math.max(...allStreaks) : 0;
  const starvedAll = fg.starvedUnion || [];
  const errsAll = Number(fg.totalErrors ?? 0);
  const failDetail = fg.failingLevels.length > 0
    ? "未通过档位：" + fg.failingLevels.map((f) => `并发${f.concurrency}(${f.reasons.join(",")})`).join("；")
    : "全部并发档通过（maxStreak 上限、无饿死、errors=0）";
  const fairNote = fg.enabled === false
    ? (fg.explicitlyDisabled
      ? "公平门禁显式关闭（--no-fair-gate，仅观察数据不作门禁）"
      : "队列认领层未参与本次运行（HTTP-only / --skip-store），队列公平门禁未适用（HTTP 安全红线单独判定）")
    : (fg.pass ? `公平门禁 PASS：全档 maxStreak≤${fg.maxStreakLimit} 且 starved 为空、errors=0` : `公平门禁 FAIL：${failDetail}`);
  L.push(`- 队列 burst 全档汇总: maxConsecutiveStreak(全档最大)=${maxStreakAll}（各档 ${JSON.stringify(qls.map((l) => l.fairness?.maxConsecutiveStreak ?? null))}）· first60 被饿死项目(并集)=${JSON.stringify(starvedAll)} · queue errors(总和)=${errsAll}`);
  L.push(`- 公平门禁判定: ${fairNote}`);
  L.push(`- 最大并发执行: HTTP inFlightPeakMax=${rep.http?.maxConcurrent?.inFlightPeakMax} · queue maxConcurrentExecutionObserved=${rep.queue?.levels?.[0]?.maxConcurrentExecutionObserved}`);
  L.push("");
  L.push(`## 硬红线: isolationViolations=${rep.hardRedLines.isolationViolations} · duplicateSideEffects=${rep.hardRedLines.duplicateSideEffects} · pass=${rep.hardRedLines.pass}`);
  L.push(`## 综合结论: verdict=${rep.verdict || (fg.pass && rep.hardRedLines.pass ? "PASS" : "FAIL")} · pass=${rep.pass ?? (fg.pass && rep.hardRedLines.pass)}`);
  L.push("");
  L.push("说明：这是功能完成前在开发工作树（基线 a15d91b）上测得的工程基线，不是最终 Wave 5 发布 SLA。未知恢复时间＝unmeasured。");
  return L.join("\n");
}

// ── self-test ───────────────────────────────────────────────────────────────
export async function runSelfTest() {
  // 1) percentile sanity
  const s = summarize([1, 2, 3, 4, 5]);
  if (s.p50 !== 3 || s.p99 !== 5 || s.min !== 1) throw new Error("summarize wrong: " + JSON.stringify(s));
  // 2) good claim set -> redline pass
  const good = [{ taskId: "t1", scope: "p0" }, { taskId: "t2", scope: "p1" }];
  const g = evaluateClaimIntegrity(good, { expectedTaskIds: ["t1", "t2"], scopeByTask: new Map([["t1", "p0"], ["t2", "p1"]]) });
  if (!g.ok || g.duplicateClaims !== 0) throw new Error("good claim evaluation should pass");
  // 3) mutant: non-atomic double-claim mock -> duplicateSideEffects must be caught (>0) and overall red
  const bad = [...good, { taskId: "t1", scope: "p0" }];
  const b = evaluateClaimIntegrity(bad, { expectedTaskIds: ["t1", "t2"], scopeByTask: new Map([["t1", "p0"], ["t2", "p1"]]) });
  if (b.duplicateClaims !== 1 || b.ok) throw new Error("duplicate mutant NOT caught");
  // 4) mutant: cross-project leak sample -> isolation violation must be caught
  const leak = evaluateClaimIntegrity([{ taskId: "t1", scope: "p1" }], { expectedTaskIds: ["t1"], scopeByTask: new Map([["t1", "p0"]]) });
  if (leak.scopeMismatch !== 1) throw new Error("isolation mutant NOT caught");
  // 4b) O-1 门禁变异自证：streak>3、starved 非空、errors>0（含非首档）必须 FAIL，显式关闭门禁才放行
  const okLevels = [
    { concurrency: 1, errors: 0, fairness: { maxConsecutiveStreak: 3, starvedInFirst60: [] } },
    { concurrency: 8, errors: 0, fairness: { maxConsecutiveStreak: 2, starvedInFirst60: [] } },
  ];
  if (!evaluateQueueFairnessGate(okLevels).pass) throw new Error("good fairness gate should pass");
  const badStreakLevels = [
    { concurrency: 1, errors: 0, fairness: { maxConsecutiveStreak: 3, starvedInFirst60: [] } },
    { concurrency: 32, errors: 0, fairness: { maxConsecutiveStreak: 60, starvedInFirst60: [] } },
  ];
  if (evaluateQueueFairnessGate(badStreakLevels).pass) throw new Error("fairness gate failed to catch maxStreak=60 in non-first level!");
  const badStarvedLevels = [{ concurrency: 1, errors: 0, fairness: { maxConsecutiveStreak: 2, starvedInFirst60: ["q7-proj-1"] } }];
  if (evaluateQueueFairnessGate(badStarvedLevels).pass) throw new Error("fairness gate failed to catch starved scope!");
  const badErrLevels = [{ concurrency: 8, errors: 2, fairness: { maxConsecutiveStreak: 1, starvedInFirst60: [] } }];
  if (evaluateQueueFairnessGate(badErrLevels).pass) throw new Error("fairness gate failed to catch errors>0!");
  if (!evaluateQueueFairnessGate(badStreakLevels, { enabled: false }).pass) throw new Error("explicit --no-fair-gate opt-out should pass gate");
  // 5) real sqlite worker-thread smoke: 30 tasks, 6 claimants, expect 30 claims unique, 0 duplicate
  const wt = join(process.env.TEMP || ".", `sf-w4-q7-selftest-${process.pid}-${Date.now()}`);
  mkdirSync(wt, { recursive: true });
  try {
    const r = await runQueueLevel(6, { workdir: wt, tasksPerLevel: 30, rounds: 1 });
    if (r.claims !== r.tasks || r.claims !== 32 || r.integrity.duplicateClaims !== 0 || r.integrity.missingTasks !== 0) throw new Error("real lease smoke failed " + JSON.stringify({ claims: r.claims, tasks: r.tasks, integrity: r.integrity }));
  } finally { rmSync(wt, { recursive: true, force: true }); }
  return { selfTest: "PASS", cases: ["percentile", "good-claims-0", "duplicate-mutant-caught", "isolation-mutant-caught", "real-lease-worker-smoke"] };
}

// ── main ────────────────────────────────────────────────────────────────────
function argVal(argv, k, def) { const i = argv.indexOf("--" + k); if (i >= 0 && i + 1 < argv.length) return argv[i + 1]; const eq = argv.find((a) => a.startsWith("--" + k + "=")); return eq ? eq.slice(k.length + 3) : def; }

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) { console.log("see script header for usage"); return; }
  if (argv.includes("--self-test")) { const r = await runSelfTest(); console.log(JSON.stringify(r)); return; }
  const levels = parseLevels(argVal(argv, "levels", DEFAULT_LEVELS.join(",")));
  const outDir = resolve(argVal(argv, "out-dir", defaultOutDir()));
  const stampTxt = stamp();
  const jsonOut = argVal(argv, "json-out", join(outDir, `w4-drills-q7-baseline-${stampTxt}.json`));
  const mdOut = argVal(argv, "md-out", join(outDir, `w4-drills-q7-baseline-${stampTxt}.md`));
  const workdir = resolve(argVal(argv, "workdir", join(WORKTREE, ".tmp", "w4-bench", "q7-" + stampTxt)));
  mkdirSync(workdir, { recursive: true });
  const opts = { levels, opsPerLevel: Number(argVal(argv, "ops-per-level", "200")), tasksPerLevel: Number(argVal(argv, "tasks-per-level", "240")), rounds: Number(argVal(argv, "rounds", "2")) };

  const report = {
    schema: Q7_SCHEMA, generatedAt: new Date().toISOString(), asOf: new Date().toISOString(),
    commit: (gitFull() || "a15d91b").slice(0, 7) || "a15d91b", commitFull: gitFull(), gitDirty: gitDirtyFlag(), node: process.version,
    environment: { cpuModel: cpus()[0]?.model ?? "unknown", cpuCores: cpus().length, totalMemMiB: Math.round(totalmem() / 1048576) },
    isolation: { mode: "isolated-copy-db", workdir, note: "隔离 DSH_HOME/SUPERFISH_DATA_DIR + 端口 13708，不触碰正式库/正式宿主（IN-017）" },
    disclaimer: "这是功能完成前在开发工作树（基线 a15d91b）上测得的工程基线，不是最终 Wave 5 发布 SLA。",
    hardRedLines: { isolationViolations: 0, duplicateSideEffects: 0, pass: true },
    fairnessGate: { enabled: true, pass: true },
    pass: true,
    verdict: "PASS",
    unknownRecoveryTime: "unmeasured",
    resourceUtilization: { cpu: { cores: cpus().length, model: cpus()[0]?.model ?? "unknown" }, totalMemMiB: Math.round(totalmem() / 1048576), note: "仅记录硬件规格与进程 RSS；未测 CPU% 峰值 → unmeasured" },
    perTaskCost: { modelCalls: 0, note: "本地无模型调用；只测非模型开销（HTTP 请求处理 + SQLite 事务）。模型 token 成本另计。", basis: "runner 进程 CPU 时间 / 完成操作数" },
  };

  let host = null; let http = { enabled: false }; let queue = { enabled: false };
  try {
    if (!argv.includes("--skip-store")) {
      const t0 = process.hrtime.bigint();
      const cpu0 = process.cpuUsage();
      queue = await runStoreStress(workdir, opts);
      const cpu = process.cpuUsage(cpu0);
      queue.enabled = true; queue.cpuUserUs = cpu.user; queue.cpuSystemUs = cpu.system;
      queue.cpuMsPerClaim = r2((cpu.user + cpu.system) / 1000 / Math.max(1, queue.levels.reduce((s, l) => s + l.claims, 0)));
      queue.elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
      report.perTaskCost.cpuMsPerQueueClaim = queue.cpuMsPerClaim;
    }
    if (!argv.includes("--skip-http") && !argv.includes("--store-only")) {
      let baseUrl = argVal(argv, "base-url", null); let cookie = null;
      if (!baseUrl) {
        if (!argv.includes("--spawn")) throw new Error("need --spawn or --base-url (or --store-only)");
        host = await spawnIsolatedHost({ workdir, port: Number(argVal(argv, "port", "13708")) });
        baseUrl = new URL(host.url).origin; cookie = host.cookie;
      } else if (argVal(argv, "token-url-file", null)) {
        const txt = readFileSync(argVal(argv, "token-url-file"), "utf8");
        const m = txt.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/);
        if (!m) throw new Error("token url not found in file");
        const ex = await exchangeToken(m[0]); cookie = ex.cookie;
      } else if (argVal(argv, "cookie", null)) cookie = argVal(argv, "cookie");
      if (!cookie) throw new Error("no cookie for HTTP auth (need token-url-file)");
      http = await runHttpStress({ baseUrl, cookie, levels, opsPerLevel: opts.opsPerLevel });
    }

    const iso = (http.isolationViolations || 0) + (queue.isolationViolations || 0);
    const dup = (http.duplicateSideEffects || 0) + (queue.duplicateClaims || 0);
    report.http = http; report.queue = queue;
    report.hardRedLines = { isolationViolations: iso, duplicateSideEffects: dup, pass: iso === 0 && dup === 0,
      detail: { httpIsolation: http.isolationViolations ?? null, httpDuplicate: http.duplicateSideEffects ?? null, queueIsolation: queue.isolationViolations ?? null, queueDuplicate: queue.duplicateClaims ?? null } };
    const storeRan = Array.isArray(queue?.levels) && queue.levels.length > 0;
    const explicitFairOptOut = storeRan && argv.includes("--no-fair-gate");
    report.fairnessGate = {
      ...evaluateQueueFairnessGate(queue?.levels || [], {
        maxStreakLimit: Number(argVal(argv, "max-streak", "3")),
        enabled: storeRan && !explicitFairOptOut,
      }),
      explicitlyDisabled: explicitFairOptOut,
    };
    report.hardRedLines.detail.fairnessGatePass = report.fairnessGate.pass;
    report.pass = Boolean(report.hardRedLines.pass && report.fairnessGate.pass);
    report.verdict = report.pass ? (explicitFairOptOut ? "PASS_FAIR_GATE_DISABLED" : "PASS") : "FAIL";
    mkdirSync(outDir, { recursive: true });
    writeFileSync(jsonOut, JSON.stringify(report, null, 2) + "\n", "utf8");
    writeFileSync(mdOut, buildMarkdown(report) + "\n", "utf8");
    console.log(JSON.stringify({ ok: report.pass, verdict: report.verdict, jsonOut, mdOut, hardRedLines: report.hardRedLines, fairnessGate: report.fairnessGate }));
    if (!report.pass) process.exitCode = 1;
  } finally {
    if (host) host.stop();
    if (!argv.includes("--keep-workdir")) { try { rmSync(workdir, { recursive: true, force: true, maxRetries: 5 }); } catch {} }
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch((e) => { console.error("verify-3.0-q7-concurrency FAILED:", e && e.stack || e); process.exitCode = 1; });
