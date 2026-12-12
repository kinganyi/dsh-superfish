/**
 * Strictly Read-Only One-Time ETL from Frozen `superfish` (`master @ a138d82`)
 * into Clean SuperFish v2.1 (`dsh-superfish`) data directory.
 *
 * Hard Guarantees:
 *  1. Opens frozen SQLite files ONLY with `{ readOnly: true }`; snapshots SHA-256 + size + mtime
 *     of all frozen `.sqlite` and `.sqlite-wal` files before & after ETL and asserts ZERO mutation.
 *  2. Uses `await backupSqlite()` for `corpus.sqlite` (hot, atomic, lossless).
 *  3. Zero-loss ontology convergence:
 *       - 8 team `sf_roles` + `sf_role_versions` -> `sf_bot_versions` (v1) of their 8 bots.
 *       - 2 standalone `sf_roles` (`ai-manju`, `ppt-master`) -> domain `sf_functions` + revisions.
 *       - 1 `sf_procedures` (`ai-video-production`, 9 steps) -> `sf_functions` + `sf_function_revisions` + 9 `sf_function_steps`.
 *       - Flagship bot `超级肥鱼` marked `is_flagship = 1`.
 *       - `sf_tokens` explicitly skipped (0 rows imported).
 *  4. Full mathematical closure:
 *       - 20/20 `sf_docs` copied atomically with SHA-256 verification.
 *       - 32,743/32,743 `sf_events` verified with pure-TS `verifyEventChain`.
 *       - `mem_meta` dual hash vectors verified against TS `verifyHashCaliber`.
 *  5. Writes `etl-receipt.json` atomically.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { verifyEventChain, type StoredEventRow } from "../domain/events-hashchain.ts";
import { bodyHash, sha256Hex, verifyHashCaliber } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import { ensureMigrations, verifyMigrations } from "./migrator.ts";
import {
  backupSqlite,
  inImmediateTx,
  openSqlite,
  type SqlDatabase,
} from "./sqlite-engine.ts";
import {
  atomicWriteFile,
  canonicalTargetDocRelPath,
  resolveFrozenDocSourcePath,
} from "./versioned-file-store.ts";

export interface FileSnapshot {
  readonly relPath: string;
  readonly exists: boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string | null;
}

export interface EtlOptions {
  readonly frozenRepoDir: string;
  readonly targetDataDir: string;
  readonly flagshipBotName?: string;
  /** Optional fast mode for unit dry-runs (skips copying 473MB corpus.sqlite; default false). */
  readonly skipCorpusBackup?: boolean;
}

export interface EtlReceipt {
  readonly schema: "dsh-superfish/etl-receipt@1";
  readonly completedAt: string;
  readonly frozenRepoDir: string;
  readonly targetDataDir: string;
  readonly frozenImmutabilityVerified: boolean;
  readonly frozenFilesBefore: readonly FileSnapshot[];
  readonly frozenFilesAfter: readonly FileSnapshot[];
  readonly controlCounts: Record<string, number>;
  readonly memoryCounts: Record<string, number>;
  readonly corpusCounts: Record<string, number>;
  readonly skippedTables: readonly string[];
  readonly docsVerification: {
    readonly total: number;
    readonly verified: number;
    readonly failed: readonly string[];
  };
  readonly eventChainVerification: {
    readonly ok: boolean;
    readonly total: number;
    readonly verified: number;
    readonly headSeq: number;
    readonly headHash: string;
  };
  readonly hashCaliberVerification: {
    readonly ok: boolean;
    readonly computedContentVector: string;
    readonly computedBodyVector: string;
  };
  readonly flagshipBot: { readonly botId: string; readonly name: string } | null;
}

const FROZEN_WATCH_FILES = [
  "data/superfish.sqlite",
  "data/superfish.sqlite-wal",
  "data/memory.sqlite",
  "data/memory.sqlite-wal",
  "data/corpus.sqlite",
  "data/corpus.sqlite-wal",
] as const;

function streamFileSha256(absPath: string): string {
  const hash = createHash("sha256");
  const fd = openSync(absPath, "r");
  const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
  try {
    let bytesRead = 0;
    do {
      bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead > 0) hash.update(chunk.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function snapshotFrozenFiles(frozenRoot: string, includeCorpusSha: boolean): FileSnapshot[] {
  return FROZEN_WATCH_FILES.map((rel) => {
    const abs = join(frozenRoot, rel);
    if (!existsSync(abs)) {
      return { relPath: rel, exists: false, size: 0, mtimeMs: 0, sha256: null };
    }
    const st = statSync(abs);
    const shouldHash = includeCorpusSha || !rel.includes("corpus.sqlite");
    const sha = shouldHash ? streamFileSha256(abs) : `stat:${st.size}:${st.mtimeMs}`;
    return {
      relPath: rel,
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256: sha,
    };
  });
}

function assertFrozenUnchanged(before: readonly FileSnapshot[], after: readonly FileSnapshot[]): void {
  for (let i = 0; i < before.length; i += 1) {
    const b = before[i]!;
    const a = after[i]!;
    if (b.exists !== a.exists || b.size !== a.size || b.mtimeMs !== a.mtimeMs || b.sha256 !== a.sha256) {
      throw new Error(
        `FROZEN_REPO_MUTATED: ${b.relPath} changed during read-only ETL! `
          + `before=(size=${b.size},sha=${String(b.sha256).slice(0, 12)}) `
          + `after=(size=${a.size},sha=${String(a.sha256).slice(0, 12)})`,
      );
    }
  }
}

function makeUniqueSlug(preferred: string, used: Set<string>, fallbackId: string): string {
  const base = preferred
    .toLowerCase()
    .replace(/^skill:/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  let candidate = base.length >= 2 ? base : `fn-${fallbackId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(-8)}`;
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  let n = 2;
  while (used.has(`${candidate}-${n}`)) n += 1;
  candidate = `${candidate}-${n}`;
  used.add(candidate);
  return candidate;
}

function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function numOrNull(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function int64OrNull(v: unknown): bigint | number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return v;
  return Number(v);
}

function int64OrZero(v: unknown): bigint | number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "bigint") return v;
  return Number(v);
}

export async function runEtlFromFrozen(options: EtlOptions): Promise<EtlReceipt> {
  const frozenRoot = resolve(options.frozenRepoDir);
  const targetDir = resolve(options.targetDataDir);
  const flagshipName = options.flagshipBotName ?? "超级肥鱼";

  const skipCorpus = options.skipCorpusBackup === true;
  const frozenControlPath = join(frozenRoot, "data", "superfish.sqlite");
  if (!existsSync(frozenControlPath)) {
    throw new Error(`Frozen superfish.sqlite not found under ${frozenRoot}`);
  }
  if (!existsSync(join(frozenRoot, "data", "memory.sqlite"))) {
    throw new Error(`Frozen memory.sqlite not found under ${frozenRoot}`);
  }
  if (existsSync(join(targetDir, "etl-receipt.json")) || existsSync(join(targetDir, "control.sqlite"))) {
    throw new Error(
      `ETL_TARGET_EXISTS: Target directory already initialized (${targetDir}). Refusing to overwrite.`,
    );
  }

  mkdirSync(targetDir, { recursive: true });
  const frozenFilesBefore = snapshotFrozenFiles(frozenRoot, !skipCorpus);

  let srcControl: SqlDatabase | null = null;
  let srcMemory: SqlDatabase | null = null;
  let srcCorpus: SqlDatabase | null = null;
  let dstControl: SqlDatabase | null = null;
  let dstMemory: SqlDatabase | null = null;
  let dstCorpus: SqlDatabase | null = null;

  try {
    // 1. Open frozen sources STRICTLY read-only
    srcControl = openSqlite(frozenControlPath, { readOnly: true });
    srcMemory = openSqlite(join(frozenRoot, "data", "memory.sqlite"), { readOnly: true });
    const hasSrcCorpus = !skipCorpus && existsSync(join(frozenRoot, "data", "corpus.sqlite"));
    if (hasSrcCorpus) {
      srcCorpus = openSqlite(join(frozenRoot, "data", "corpus.sqlite"), { readOnly: true });
    }

    // 2. Corpus hot backup via awaited node:sqlite backup()
    const corpusCounts: Record<string, number> = { sessions: 0, segments: 0, sources: 0 };
    const dstCorpusPath = join(targetDir, "corpus.sqlite");
    if (srcCorpus) {
      await backupSqlite(srcCorpus, dstCorpusPath);
      srcCorpus.close();
      srcCorpus = null;
    }
    dstCorpus = openSqlite(dstCorpusPath);
    ensureMigrations(dstCorpus, "corpus");
    corpusCounts.sessions = Number(dstCorpus.prepare("SELECT count(*) AS n FROM corpus_session").get()?.n ?? 0);
    corpusCounts.segments = Number(dstCorpus.prepare("SELECT count(*) AS n FROM corpus_segment").get()?.n ?? 0);
    corpusCounts.sources = Number(dstCorpus.prepare("SELECT count(*) AS n FROM corpus_source").get()?.n ?? 0);

    // 3. Open clean v2.1 target control & memory DBs
    dstControl = openSqlite(join(targetDir, "control.sqlite"));
    ensureMigrations(dstControl, "control");

    dstMemory = openSqlite(join(targetDir, "memory.sqlite"));
    ensureMigrations(dstMemory, "memory");

    // 4. Copy & verify all sf_docs files before DB insert
    const frozenDocs = srcControl.prepare("SELECT * FROM sf_docs ORDER BY created_at ASC").all();
    const docsFailed: string[] = [];
    let docsVerified = 0;
    const docTargetInfo = new Map<string, { targetRel: string; sizeBytes: number }>();

    for (const doc of frozenDocs) {
      const docId = String(doc.doc_id);
      const frozenPath = String(doc.path);
      const expectedSha = String(doc.sha256);
      const srcAbs = resolveFrozenDocSourcePath(frozenRoot, frozenPath);
      if (!existsSync(srcAbs)) {
        docsFailed.push(`${docId}: source file missing at ${srcAbs}`);
        continue;
      }
      const rawBuf = readFileSync(srcAbs);
      const targetRel = canonicalTargetDocRelPath(frozenPath);
      const written = atomicWriteFile(join(targetDir, targetRel), rawBuf);
      // Frozen role prompts used LF-normalized sha256; decisions/goals used raw byte sha256.
      const matched = written.rawSha256 === expectedSha || written.lfSha256 === expectedSha;
      if (!matched) {
        docsFailed.push(
          `${docId} (${frozenPath}): sha mismatch expected=${expectedSha.slice(0, 12)} raw=${written.rawSha256.slice(0, 12)} lf=${written.lfSha256.slice(0, 12)}`,
        );
      } else {
        docsVerified += 1;
      }
      docTargetInfo.set(docId, { targetRel, sizeBytes: written.sizeBytes });
    }

    if (docsFailed.length > 0) {
      throw new Error(`ETL_DOCS_SHA_FAILED (${docsFailed.length}): ${docsFailed.join("; ")}`);
    }

    // 5. Migrate control.sqlite inside one atomic transaction
    const controlCounts: Record<string, number> = {};
    let flagshipBot: { readonly botId: string; readonly name: string } | null = null;
    const now = nowIso();

    inImmediateTx(dstControl, () => {
      // sf_principals
      const principals = srcControl!.prepare("SELECT * FROM sf_principals").all();
      const insPrincipal = dstControl!.prepare(
        "INSERT INTO sf_principals (principal_id, kind, display_name, status, created_at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const r of principals) {
        insPrincipal.run(r.principal_id, r.kind, r.display_name, r.status, r.created_at);
      }
      controlCounts.sf_principals = principals.length;

      // sf_projects
      const projects = srcControl!.prepare("SELECT * FROM sf_projects").all();
      const insProject = dstControl!.prepare(
        `INSERT INTO sf_projects
         (project_id, key, name, type, content_kind, status, root_path, default_bot_id, memory_scope, board_scope, owner_principal_id, created_at, updated_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of projects) {
        insProject.run(
          r.project_id, r.key, r.name, r.type, strOrNull(r.content_kind), r.status,
          strOrNull(r.root_path), strOrNull(r.memory_scope), strOrNull(r.board_scope),
          strOrNull(r.owner_principal_id), r.created_at, r.updated_at, strOrNull(r.archived_at),
        );
      }
      controlCounts.sf_projects = projects.length;

      // sf_streams & weights
      const streams = srcControl!.prepare("SELECT * FROM sf_streams").all();
      const insStream = dstControl!.prepare(
        "INSERT INTO sf_streams (stream_id, project_id, key, name, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const r of streams) {
        insStream.run(r.stream_id, r.project_id, r.key, r.name, r.status, r.created_at);
      }
      controlCounts.sf_streams = streams.length;

      const weights = srcControl!.prepare("SELECT * FROM sf_stream_progress_weights").all();
      const insWeight = dstControl!.prepare(
        "INSERT INTO sf_stream_progress_weights (project_id, stream_id, progress_weight, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)",
      );
      for (const r of weights) {
        insWeight.run(r.project_id, r.stream_id, Number(r.progress_weight), r.updated_at, r.updated_by);
      }
      controlCounts.sf_stream_progress_weights = weights.length;

      // sf_docs + sf_content_versions
      const insDoc = dstControl!.prepare(
        `INSERT INTO sf_docs
         (doc_id, project_id, scope_kind, scope_id, path, title, kind, version, sha256, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insDocVer = dstControl!.prepare(
        `INSERT INTO sf_content_versions
         (version_id, doc_id, version, path, sha256, size_bytes, author, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'etl', 'migrated from frozen v1', ?)`,
      );
      for (const r of frozenDocs) {
        const docId = String(r.doc_id);
        const info = docTargetInfo.get(docId)!;
        insDoc.run(
          docId, strOrNull(r.project_id), r.scope_kind, r.scope_id, info.targetRel,
          r.title, r.kind, Number(r.version), r.sha256, r.status, r.created_at, r.updated_at,
        );
        insDocVer.run(
          nextId("contentVersion"), docId, Number(r.version), info.targetRel,
          r.sha256, info.sizeBytes, r.created_at,
        );
      }
      controlCounts.sf_docs = frozenDocs.length;

      // Read frozen sf_roles & sf_role_versions for zero-loss ontology fold
      const frozenRoles = srcControl!.prepare("SELECT * FROM sf_roles").all();
      const frozenRoleVersions = srcControl!.prepare("SELECT * FROM sf_role_versions ORDER BY version DESC").all();
      const latestRoleVer = new Map<string, Record<string, unknown>>();
      for (const rv of frozenRoleVersions) {
        const key = String(rv.role_key);
        if (!latestRoleVer.has(key)) latestRoleVer.set(key, rv);
      }
      const foldedRoleKeys = new Set<string>();

      // sf_bots + sf_bot_versions
      const bots = srcControl!.prepare("SELECT * FROM sf_bots ORDER BY created_at ASC").all();
      const insBot = dstControl!.prepare(
        `INSERT INTO sf_bots
         (bot_id, name, role_key, scope_kind, scope_id, persona_ref, model_policy_json, memory_scope, status,
          is_flagship, active_version, avoid_frozen, avoid_frozen_at, avoid_frozen_by, created_by, created_at, retired_at, owner, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insBotVer = dstControl!.prepare(
        `INSERT INTO sf_bot_versions
         (version_id, bot_id, version, prompt_doc_id, spec_json, when_text, expected_text, avoid_text, avoid_frozen, created_by, created_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 'etl', ?)`,
      );

      for (const b of bots) {
        const botId = String(b.bot_id);
        const name = String(b.name);
        const roleKey = strOrNull(b.role_key);
        const isFlagship = flagshipBot === null && name === flagshipName ? 1 : 0;
        if (isFlagship === 1) flagshipBot = { botId, name };

        const rv = roleKey ? latestRoleVer.get(roleKey) : undefined;
        if (roleKey && rv) foldedRoleKeys.add(roleKey);
        const avoidFrozen = rv && Number(rv.avoid_frozen) === 1 ? 1 : 0;

        insBot.run(
          botId, name, roleKey, b.scope_kind, b.scope_id, strOrNull(b.persona_ref),
          String(b.model_policy_json ?? "{}"), strOrNull(b.memory_scope), b.status,
          isFlagship, avoidFrozen, avoidFrozen === 1 ? String(rv!.created_at) : null,
          avoidFrozen === 1 ? "etl" : null, strOrNull(b.created_by), b.created_at,
          strOrNull(b.retired_at), strOrNull(b.owner), strOrNull(b.last_seen_at),
        );
        insBotVer.run(
          nextId("botVersion"),
          botId,
          rv ? strOrNull(rv.prompt_doc_id) : null,
          rv ? String(rv.spec_json ?? "{}") : "{}",
          rv ? String(rv.when_text ?? "") : "",
          rv ? String(rv.expected_text ?? "") : "",
          rv ? String(rv.avoid_text ?? "") : "",
          avoidFrozen,
          rv ? String(rv.created_at) : String(b.created_at),
        );
      }
      controlCounts.sf_bots = bots.length;
      controlCounts.sf_bot_versions = bots.length;
      controlCounts.folded_team_roles = foldedRoleKeys.size;

      // sf_functions (14 original + 2 standalone roles + 1 folded procedure)
      const usedSlugs = new Set<string>();
      const insFn = dstControl!.prepare(
        `INSERT INTO sf_functions
         (function_id, slug, name, summary, level, status, revision, current_revision_id,
          covers_json, does_not_cover_json, skill_ref, origin_role_key, owner_bot_id,
          failure_streak, blocked_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?)`,
      );
      const insFnRev = dstControl!.prepare(
        `INSERT INTO sf_function_revisions
         (revision_id, function_id, revision, body, body_hash, steps_hash, status, gates_json,
          root_cause, why_change, prediction_json, observed_json, context_json, utility_json,
          admission_id, approval_id, mem_entry_id, proposed_by, proposed_at, decided_by, decided_at, published_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insFnStep = dstControl!.prepare(
        `INSERT INTO sf_function_steps
         (step_id, revision_id, ordinal, title, instruction, acceptance, evidence_required)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      const frozenFns = srcControl!.prepare("SELECT * FROM sf_functions ORDER BY created_at ASC").all();
      const emptyStepsHash = sha256Hex("[]");
      for (const f of frozenFns) {
        const fnId = String(f.function_id);
        const revId = nextId("funcRevision");
        const slug = makeUniqueSlug(strOrNull(f.skill_ref) ?? String(f.name), usedSlugs, fnId);
        const body = `# ${String(f.name)}\n\n${String(f.summary)}`;
        const revStatus = f.status === "published" ? "published" : "draft";
        insFn.run(
          fnId, slug, f.name, f.summary, f.level, f.status, Number(f.revision), revId,
          String(f.covers_json ?? "[]"), String(f.does_not_cover_json ?? "[]"),
          strOrNull(f.skill_ref), null, f.created_at, f.updated_at,
        );
        insFnRev.run(
          revId, fnId, Number(f.revision), body, bodyHash(body), emptyStepsHash, revStatus,
          "{}", "", "", "{}", "{}", "{}", "{}", null, null, null,
          "etl", f.created_at, null, null, revStatus === "published" ? f.updated_at : null,
        );
      }

      // Fold remaining standalone frozen roles (`ai-manju`, `ppt-master`) into sf_functions so 0 bytes lost
      let standaloneRolesFolded = 0;
      for (const role of frozenRoles) {
        const roleKey = String(role.role_key);
        if (foldedRoleKeys.has(roleKey)) continue;
        const rv = latestRoleVer.get(roleKey);
        const fnId = `fn_role_${roleKey.replace(/[^a-zA-Z0-9]/g, "_")}`;
        const revId = nextId("funcRevision");
        const slug = makeUniqueSlug(roleKey, usedSlugs, fnId);
        const whenText = rv ? String(rv.when_text ?? "") : "";
        const expectedText = rv ? String(rv.expected_text ?? "") : "";
        const avoidText = rv ? String(rv.avoid_text ?? "") : "";
        const body = [
          `# ${String(role.name)}`,
          whenText ? `\n## 适用场景\n${whenText}` : "",
          expectedText ? `\n## 期望标准\n${expectedText}` : "",
          avoidText ? `\n## 红线禁忌\n${avoidText}` : "",
        ].join("\n").trim();
        const summary = whenText || `${String(role.name)}（自旧职能角色无损收敛）`;
        insFn.run(
          fnId, slug, String(role.name), summary, "L2", "published", 1, revId,
          "[]", "[]", `skill:${slug}`, roleKey, role.created_at, role.created_at,
        );
        insFnRev.run(
          revId, fnId, 1, body, bodyHash(body), emptyStepsHash, "published",
          "{}", "", "folded standalone role from frozen v1", "{}", "{}",
          JSON.stringify({
            origin_table: "sf_roles",
            role_key: roleKey,
            when_text: whenText,
            expected_text: expectedText,
            avoid_text: avoidText,
            spec: rv ? JSON.parse(String(rv.spec_json ?? "{}")) : {},
          }),
          "{}", null, null, null, "etl", role.created_at, "etl", role.created_at, role.created_at,
        );
        standaloneRolesFolded += 1;
      }

      // Fold frozen memory.sqlite `sf_procedures` + `sf_procedure_versions` + `sf_procedure_steps`
      const frozenProcs = srcMemory!.prepare("SELECT * FROM sf_procedures").all();
      let foldedProcedures = 0;
      let foldedSteps = 0;
      for (const proc of frozenProcs) {
        const procId = String(proc.procedure_id);
        const fnId = `fn_proc_${String(proc.name).replace(/[^a-zA-Z0-9]/g, "_")}`;
        const slug = makeUniqueSlug(String(proc.name), usedSlugs, fnId);
        const pvers = srcMemory!
          .prepare("SELECT * FROM sf_procedure_versions WHERE procedure_id = ? ORDER BY version ASC")
          .all(procId);

        const latestPver = pvers[pvers.length - 1];
        const fnStatus = proc.status === "blocked" ? "blocked" : latestPver?.status === "published" ? "published" : "review";
        const latestRevId = latestPver ? `fvr_${String(latestPver.version_id).replace(/^pvr_/, "")}` : nextId("funcRevision");

        insFn.run(
          fnId, slug, String(proc.title).slice(0, 64), String(proc.title), "L2", fnStatus,
          Math.max(1, pvers.length), latestRevId,
          JSON.stringify([String(proc.name)]), "[]", `skill:${slug}`,
          strOrNull(proc.scope_id), proc.created_at, proc.updated_at,
        );

        for (const pv of pvers) {
          const revId = `fvr_${String(pv.version_id).replace(/^pvr_/, "")}`;
          insFnRev.run(
            revId, fnId, Number(pv.version), String(pv.body), String(pv.body_hash), String(pv.steps_hash),
            String(pv.status), String(pv.gates_json ?? "{}"), String(pv.root_cause ?? ""), String(pv.why_change ?? ""),
            String(pv.prediction_json ?? "{}"), String(pv.observed_json ?? "{}"),
            JSON.stringify({
              origin_table: "sf_procedures",
              origin_procedure_id: procId,
              origin_version_id: pv.version_id,
              ...(JSON.parse(String(pv.context_json ?? "{}")) as Record<string, unknown>),
            }),
            String(pv.utility_json ?? "{}"),
            strOrNull(pv.admission_id), strOrNull(pv.approval_id), strOrNull(pv.mem_entry_id),
            String(pv.proposed_by), String(pv.proposed_at),
            strOrNull(pv.decided_by), strOrNull(pv.decided_at), strOrNull(pv.published_at),
          );
          const steps = srcMemory!
            .prepare("SELECT * FROM sf_procedure_steps WHERE version_id = ? ORDER BY ordinal ASC")
            .all(pv.version_id);
          for (const st of steps) {
            insFnStep.run(
              String(st.step_id), revId, Number(st.ordinal), String(st.title),
              String(st.instruction), String(st.acceptance), Number(st.evidence_required),
            );
            foldedSteps += 1;
          }
        }
        foldedProcedures += 1;
      }

      controlCounts.sf_functions = frozenFns.length + standaloneRolesFolded + foldedProcedures;
      controlCounts.folded_standalone_roles = standaloneRolesFolded;
      controlCounts.folded_procedures = foldedProcedures;
      controlCounts.sf_function_steps = foldedSteps;

      // sf_function_ops
      const fnOps = srcControl!.prepare("SELECT * FROM sf_function_ops").all();
      const insFnOp = dstControl!.prepare(
        "INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const r of fnOps) {
        insFnOp.run(r.op_id, r.function_id, r.op, r.actor, Number(r.revision), r.payload_json, r.at);
      }
      controlCounts.sf_function_ops = fnOps.length;

      // sf_bot_functions
      const botFns = srcControl!.prepare("SELECT * FROM sf_bot_functions").all();
      const insBotFn = dstControl!.prepare(
        `INSERT INTO sf_bot_functions (bot_id, function_id, mounted_at, mounted_by, unmounted_at, unmounted_by, note)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of botFns) {
        insBotFn.run(
          r.bot_id, r.function_id, r.mounted_at, r.mounted_by,
          strOrNull(r.unmounted_at), strOrNull(r.unmounted_by), String(r.note ?? ""),
        );
      }
      controlCounts.sf_bot_functions = botFns.length;

      // sf_policies, sf_host_capabilities, sf_idempotency, sf_memory_refs
      const policies = srcControl!.prepare("SELECT * FROM sf_policies").all();
      const insPolicy = dstControl!.prepare(
        `INSERT INTO sf_policies
         (policy_id, subject_kind, subject_id, capability, scope_kind, scope_id, effect, constraints_json, granted_by, granted_at, expires_at, revoked_at, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of policies) {
        insPolicy.run(
          r.policy_id, r.subject_kind, r.subject_id, r.capability, r.scope_kind, r.scope_id,
          r.effect, r.constraints_json, strOrNull(r.granted_by), r.granted_at,
          strOrNull(r.expires_at), strOrNull(r.revoked_at), strOrNull(r.reason),
        );
      }
      controlCounts.sf_policies = policies.length;

      const hostCaps = srcControl!.prepare("SELECT * FROM sf_host_capabilities").all();
      const insHostCap = dstControl!.prepare(
        "INSERT INTO sf_host_capabilities (host, capability, support, evidence_json, probe_version, probed_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const r of hostCaps) {
        insHostCap.run(r.host, r.capability, r.support, r.evidence_json, r.probe_version, r.probed_at);
      }
      controlCounts.sf_host_capabilities = hostCaps.length;

      const idems = srcControl!.prepare("SELECT * FROM sf_idempotency").all();
      const insIdem = dstControl!.prepare(
        "INSERT INTO sf_idempotency (key, endpoint, request_hash, response_digest, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const r of idems) {
        insIdem.run(r.key, r.endpoint, r.request_hash, r.response_digest, r.created_at, strOrNull(r.expires_at));
      }
      controlCounts.sf_idempotency = idems.length;

      const memRefs = srcControl!.prepare("SELECT * FROM sf_memory_refs").all();
      const insMemRef = dstControl!.prepare(
        "INSERT INTO sf_memory_refs (memory_id, scope_kind, scope_id, kind, content_hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const r of memRefs) {
        insMemRef.run(r.memory_id, r.scope_kind, r.scope_id, r.kind, r.content_hash, r.status, r.created_at);
      }
      controlCounts.sf_memory_refs = memRefs.length;

      // sf_events (32,743 rows) — preserve exact seq & fields verbatim
      const insEvent = dstControl!.prepare(
        `INSERT INTO sf_events
         (seq, event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let eventCount = 0;
      for (const r of srcControl!.prepare(
        "SELECT seq, event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject FROM sf_events ORDER BY seq ASC",
      ).iterate()) {
        insEvent.run(
          Number(r.seq), r.event_id, r.ts, r.type, r.payload, strOrNull(r.cause_event_id),
          r.refs, r.schema, r.trace, r.prev_hash, r.hash, r.actor, r.subject,
        );
        eventCount += 1;
      }
      controlCounts.sf_events = eventCount;

      // sf_event_refs (33,344 rows)
      const insEventRef = dstControl!.prepare(
        "INSERT INTO sf_event_refs (event_seq, ref_kind, ref_id) VALUES (?, ?, ?)",
      );
      let refCount = 0;
      for (const r of srcControl!.prepare("SELECT event_seq, ref_kind, ref_id FROM sf_event_refs").iterate()) {
        insEventRef.run(Number(r.event_seq), r.ref_kind, r.ref_id);
        refCount += 1;
      }
      controlCounts.sf_event_refs = refCount;

      // sf_audit (32,078 rows)
      const insAudit = dstControl!.prepare(
        `INSERT INTO sf_audit
         (audit_id, ts, actor_kind, actor_id, action, target_kind, target_id, decision, reason, trace_id, event_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let auditCount = 0;
      for (const r of srcControl!.prepare("SELECT * FROM sf_audit").iterate()) {
        insAudit.run(
          r.audit_id, r.ts, r.actor_kind, r.actor_id, r.action,
          r.target_kind, r.target_id, r.decision, r.reason, r.trace_id, strOrNull(r.event_id),
        );
        auditCount += 1;
      }
      controlCounts.sf_audit = auditCount;

      // Default AI budget & settings seed
      dstControl!.prepare(
        "INSERT OR IGNORE INTO sf_ai_budget (scope, limit_units, updated_at) VALUES ('global', 8, ?)",
      ).run(now);
      if (flagshipBot) {
        dstControl!.prepare(
          "INSERT OR REPLACE INTO sf_settings_kv (key, value_json, updated_at, updated_by) VALUES ('default_bot', ?, ?, 'etl')",
        ).run(JSON.stringify(flagshipBot), now);
      }
    });

    // 6. Verify 100% of migrated sf_events hash chain in pure TS
    const chainCheck = verifyEventChain(
      (function* (): Iterable<StoredEventRow> {
        for (const r of dstControl!.prepare(
          "SELECT seq, event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject FROM sf_events ORDER BY seq ASC",
        ).iterate()) {
          yield {
            seq: Number(r.seq),
            event_id: String(r.event_id),
            ts: String(r.ts),
            type: String(r.type),
            payload: String(r.payload),
            cause_event_id: strOrNull(r.cause_event_id),
            refs: String(r.refs),
            schema: String(r.schema),
            trace: String(r.trace),
            prev_hash: String(r.prev_hash),
            hash: String(r.hash),
            actor: String(r.actor),
            subject: String(r.subject),
          };
        }
      })(),
    );
    if (!chainCheck.ok) {
      throw new Error(`ETL_EVENT_CHAIN_BROKEN: ${chainCheck.reason ?? "unknown"}`);
    }

    // 7. Migrate memory.sqlite inside one atomic transaction
    const memoryCounts: Record<string, number> = {};
    inImmediateTx(dstMemory, () => {
      // mem_meta (preserve instance_id and verify vectors)
      const srcMeta = srcMemory!.prepare("SELECT key, value, updated_at FROM mem_meta").all();
      const upsertMeta = dstMemory!.prepare(
        "INSERT OR REPLACE INTO mem_meta (key, value, updated_at) VALUES (?, ?, ?)",
      );
      for (const m of srcMeta) {
        if (String(m.key) !== "schema_version") {
          upsertMeta.run(m.key, m.value, m.updated_at);
        }
      }
      memoryCounts.mem_meta = srcMeta.length;

      // mem_entries (572)
      const insEntry = dstMemory!.prepare(
        `INSERT INTO mem_entries
         (entry_id, scope_kind, scope_id, kind, title, body, body_format, tags_json, source_refs_json,
          trust, visibility, ai_visible, status, supersedes_entry_id, content_hash, confidence, decay_class,
          created_by_kind, created_by_id, created_at, updated_at, last_accessed_at, access_count, expires_at,
          origin, trace_id, import_batch)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let entryCount = 0;
      for (const r of srcMemory!.prepare("SELECT * FROM mem_entries").iterate()) {
        insEntry.run(
          r.entry_id, r.scope_kind, r.scope_id, r.kind, r.title, r.body, r.body_format,
          r.tags_json, r.source_refs_json, r.trust, r.visibility, r.status,
          strOrNull(r.supersedes_entry_id), r.content_hash, Number(r.confidence), r.decay_class,
          r.created_by_kind, r.created_by_id, r.created_at, r.updated_at,
          strOrNull(r.last_accessed_at), Number(r.access_count), strOrNull(r.expires_at),
          r.origin, r.trace_id, strOrNull(r.import_batch),
        );
        entryCount += 1;
      }
      memoryCounts.mem_entries = entryCount;

      // mem_utility (572)
      const insUtil = dstMemory!.prepare(
        `INSERT INTO mem_utility
         (entry_id, uses, successes, failures, failure_streak, last_used_at, blocked_at, block_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let utilCount = 0;
      for (const r of srcMemory!.prepare("SELECT * FROM mem_utility").iterate()) {
        insUtil.run(
          r.entry_id, Number(r.uses), Number(r.successes), Number(r.failures), Number(r.failure_streak),
          strOrNull(r.last_used_at), strOrNull(r.blocked_at), strOrNull(r.block_reason),
        );
        utilCount += 1;
      }
      memoryCounts.mem_utility = utilCount;

      // mem_fts (572) & mem_chunk_fts (1,544)
      const insFts = dstMemory!.prepare("INSERT INTO mem_fts (entry_id, tokens) VALUES (?, ?)");
      let ftsCount = 0;
      for (const r of srcMemory!.prepare("SELECT entry_id, tokens FROM mem_fts").iterate()) {
        insFts.run(r.entry_id, r.tokens);
        ftsCount += 1;
      }
      memoryCounts.mem_fts = ftsCount;

      const insChunkFts = dstMemory!.prepare(
        "INSERT INTO mem_chunk_fts (entry_id, chunk_no, token_count, tokens_title, tokens_body) VALUES (?, ?, ?, ?, ?)",
      );
      let chunkFtsCount = 0;
      for (const r of srcMemory!.prepare("SELECT entry_id, chunk_no, token_count, tokens_title, tokens_body FROM mem_chunk_fts").iterate()) {
        insChunkFts.run(r.entry_id, Number(r.chunk_no), Number(r.token_count), r.tokens_title, r.tokens_body);
        chunkFtsCount += 1;
      }
      memoryCounts.mem_chunk_fts = chunkFtsCount;

      // mem_admissions (1)
      const insAdm = dstMemory!.prepare(
        `INSERT INTO mem_admissions
         (proposal_id, scope_id, kind, title, body, content_hash, status, ready_state, gates_json,
          story_card_json, cold_start_flag, preflight_json, approval_id, adopted_edit_id,
          proposed_by, proposed_at, decided_by, decided_at, published_entry_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, '{}', ?, NULL, ?, ?, ?, ?, ?)`,
      );
      let admCount = 0;
      for (const r of srcMemory!.prepare("SELECT * FROM mem_admissions").iterate()) {
        const readyState = r.status === "proposed" ? "brewing" : "decided";
        insAdm.run(
          r.proposal_id, r.scope_id, r.kind, r.title, r.body, r.content_hash, r.status, readyState,
          r.gates_json, strOrNull(r.approval_id), r.proposed_by, r.proposed_at,
          strOrNull(r.decided_by), strOrNull(r.decided_at), strOrNull(r.published_entry_id),
        );
        admCount += 1;
      }
      memoryCounts.mem_admissions = admCount;

      // Vault tables (root, scan, doc, version, fts, link, asset, asset_ref)
      const insVRoot = dstMemory!.prepare(
        `INSERT INTO vault_root
         (root_fingerprint, display_name, kind, materialize_policy, ignore_globs_json, status, last_scan_id, last_seen_at, consecutive_failures, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let vRootCount = 0;
      for (const r of srcMemory!.prepare("SELECT * FROM vault_root").iterate()) {
        insVRoot.run(
          r.root_fingerprint, r.display_name, r.kind, r.materialize_policy, r.ignore_globs_json,
          r.status, strOrNull(r.last_scan_id), strOrNull(r.last_seen_at), Number(r.consecutive_failures),
          r.created_at, r.updated_at,
        );
        vRootCount += 1;
      }
      memoryCounts.vault_root = vRootCount;

      const insVScan = dstMemory!.prepare(
        `INSERT INTO vault_scan
         (scan_id, mode, dry_run, root_fingerprint, started_at, finished_at, exit_reason,
          docs_total, docs_ok, docs_changed, docs_missing, docs_unknown,
          assets_total, assets_ok_stat, assets_changed, assets_missing, assets_unknown,
          actor, detail_json, docs_skipped_sensitive, docs_skipped_binary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let vScanCount = 0;
      for (const r of srcMemory!.prepare("SELECT * FROM vault_scan").iterate()) {
        insVScan.run(
          r.scan_id, r.mode, Number(r.dry_run), r.root_fingerprint, r.started_at, strOrNull(r.finished_at),
          r.exit_reason, Number(r.docs_total), Number(r.docs_ok), Number(r.docs_changed),
          Number(r.docs_missing), Number(r.docs_unknown), Number(r.assets_total),
          Number(r.assets_ok_stat), Number(r.assets_changed), Number(r.assets_missing),
          Number(r.assets_unknown), r.actor, r.detail_json,
          Number(r.docs_skipped_sensitive ?? 0), Number(r.docs_skipped_binary ?? 0),
        );
        vScanCount += 1;
      }
      memoryCounts.vault_scan = vScanCount;

      const insVDoc = dstMemory!.prepare(
        `INSERT INTO vault_doc
         (doc_id, root_fingerprint, rel_path, title, current_version, presence, ai_visible,
          observed_sha256, observed_size, observed_mtime_ns, health_reason, last_scan_id, last_checked_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let vDocCount = 0;
      const selVDoc = srcMemory!.prepare("SELECT * FROM vault_doc");
      selVDoc.setReadBigInts?.(true);
      for (const r of selVDoc.iterate()) {
        insVDoc.run(
          r.doc_id, r.root_fingerprint, r.rel_path, r.title, Number(r.current_version), r.presence,
          strOrNull(r.observed_sha256), numOrNull(r.observed_size), int64OrNull(r.observed_mtime_ns),
          r.health_reason, strOrNull(r.last_scan_id), strOrNull(r.last_checked_at), r.created_at, r.updated_at,
        );
        vDocCount += 1;
      }
      memoryCounts.vault_doc = vDocCount;

      const insVVer = dstMemory!.prepare(
        `INSERT INTO vault_version
         (version_id, doc_id, version, body, source_sha256, body_sha256, size_bytes, mtime_ns, frontmatter_json, captured_at, captured_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let vVerCount = 0;
      const selVVer = srcMemory!.prepare("SELECT * FROM vault_version");
      selVVer.setReadBigInts?.(true);
      for (const r of selVVer.iterate()) {
        insVVer.run(
          r.version_id, r.doc_id, Number(r.version), r.body, r.source_sha256, r.body_sha256,
          Number(r.size_bytes), int64OrZero(r.mtime_ns), r.frontmatter_json, r.captured_at, r.captured_by,
        );
        vVerCount += 1;
      }
      memoryCounts.vault_version = vVerCount;

      const insVFts = dstMemory!.prepare(
        "INSERT INTO vault_fts (doc_id, version, tokens_title, tokens_body) VALUES (?, ?, ?, ?)",
      );
      let vFtsCount = 0;
      for (const r of srcMemory!.prepare("SELECT doc_id, version, tokens_title, tokens_body FROM vault_fts").iterate()) {
        insVFts.run(r.doc_id, Number(r.version), r.tokens_title, r.tokens_body);
        vFtsCount += 1;
      }
      memoryCounts.vault_fts = vFtsCount;

      const insVLink = dstMemory!.prepare(
        `INSERT INTO vault_link
         (link_id, version_id, doc_id, line_no, target_raw, target_norm, resolution, resolved_doc_id, candidates_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let vLinkCount = 0;
      for (const r of srcMemory!.prepare("SELECT * FROM vault_link").iterate()) {
        insVLink.run(
          r.link_id, r.version_id, r.doc_id, Number(r.line_no), r.target_raw, r.target_norm,
          r.resolution, strOrNull(r.resolved_doc_id), r.candidates_json,
        );
        vLinkCount += 1;
      }
      memoryCounts.vault_link = vLinkCount;

      const insVAsset = dstMemory!.prepare(
        `INSERT INTO vault_asset
         (asset_id, root_fingerprint, rel_path, ext, kind, mime, size_bytes, mtime_ns,
          baseline_sha256, baseline_source, presence, health_reason, blob_state, last_scan_id, last_checked_at, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let vAssetCount = 0;
      const selVAsset = srcMemory!.prepare("SELECT * FROM vault_asset");
      selVAsset.setReadBigInts?.(true);
      for (const r of selVAsset.iterate()) {
        insVAsset.run(
          r.asset_id, r.root_fingerprint, r.rel_path, r.ext, r.kind, r.mime,
          Number(r.size_bytes), int64OrZero(r.mtime_ns), strOrNull(r.baseline_sha256),
          r.baseline_source, r.presence, r.health_reason, r.blob_state,
          strOrNull(r.last_scan_id), strOrNull(r.last_checked_at), r.first_seen_at, r.updated_at,
        );
        vAssetCount += 1;
      }
      memoryCounts.vault_asset = vAssetCount;

      const insVAssetRef = dstMemory!.prepare(
        `INSERT INTO vault_asset_ref (ref_id, version_id, asset_id, target_raw, form, line_no, resolution)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      let vAssetRefCount = 0;
      for (const r of srcMemory!.prepare("SELECT * FROM vault_asset_ref").iterate()) {
        insVAssetRef.run(
          r.ref_id, r.version_id, strOrNull(r.asset_id), r.target_raw, r.form, Number(r.line_no), r.resolution,
        );
        vAssetRefCount += 1;
      }
      memoryCounts.vault_asset_ref = vAssetRefCount;
    });

    // 8. Dual calibration vector check on migrated memory.sqlite
    const storedContentVec = dstMemory.prepare("SELECT value FROM mem_meta WHERE key = 'content_hash_vector'").get();
    const storedBodyVec = dstMemory.prepare("SELECT value FROM mem_meta WHERE key = 'body_hash_vector'").get();
    const caliber = verifyHashCaliber(
      storedContentVec ? String(storedContentVec.value) : undefined,
      storedBodyVec ? String(storedBodyVec.value) : undefined,
    );
    if (!caliber.ok) {
      throw new Error(`ETL_HASH_CALIBER_DRIFT: ${JSON.stringify(caliber)}`);
    }

    // 9. Verify target migrations healthy across all 3 DBs
    const cHealth = verifyMigrations(dstControl, "control");
    const mHealth = verifyMigrations(dstMemory, "memory");
    const kHealth = verifyMigrations(dstCorpus, "corpus");
    if (!cHealth.ok || !mHealth.ok || !kHealth.ok) {
      throw new Error(`ETL_TARGET_HEALTH_FAILED: ${JSON.stringify({ cHealth, mHealth, kHealth })}`);
    }

    // 10. Close sources & verify frozen repo zero mutation!
    srcControl.close(); srcControl = null;
    srcMemory.close(); srcMemory = null;
    dstControl.close(); dstControl = null;
    dstMemory.close(); dstMemory = null;
    dstCorpus.close(); dstCorpus = null;

    const frozenFilesAfter = snapshotFrozenFiles(frozenRoot, !skipCorpus);
    assertFrozenUnchanged(frozenFilesBefore, frozenFilesAfter);

    const receipt: EtlReceipt = {
      schema: "dsh-superfish/etl-receipt@1",
      completedAt: nowIso(),
      frozenRepoDir: frozenRoot,
      targetDataDir: targetDir,
      frozenImmutabilityVerified: true,
      frozenFilesBefore,
      frozenFilesAfter,
      controlCounts,
      memoryCounts,
      corpusCounts,
      skippedTables: ["sf_tokens (explicitly excluded by security policy)"],
      docsVerification: {
        total: frozenDocs.length,
        verified: docsVerified,
        failed: docsFailed,
      },
      eventChainVerification: {
        ok: chainCheck.ok,
        total: chainCheck.total,
        verified: chainCheck.verified,
        headSeq: chainCheck.headSeq,
        headHash: chainCheck.headHash,
      },
      hashCaliberVerification: {
        ok: caliber.ok,
        computedContentVector: caliber.computedContentVector,
        computedBodyVector: caliber.computedBodyVector,
      },
      flagshipBot,
    };

    atomicWriteFile(join(targetDir, "etl-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
    return receipt;
  } finally {
    try { srcControl?.close(); } catch { /* ignore */ }
    try { srcMemory?.close(); } catch { /* ignore */ }
    try { srcCorpus?.close(); } catch { /* ignore */ }
    try { dstControl?.close(); } catch { /* ignore */ }
    try { dstMemory?.close(); } catch { /* ignore */ }
    try { dstCorpus?.close(); } catch { /* ignore */ }
  }
}
