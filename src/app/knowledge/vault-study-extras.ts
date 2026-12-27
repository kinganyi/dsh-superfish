/**
 * W4 `--strict` 知识库能力补齐：版本历史 / 版本内容 / 版本恢复 / 断链修复 /
 * Scribe 起草 / 修订提案 / 记忆关联 / 引用到推进组 的纯业务函数。
 *
 * 约定：
 * - 所有写操作只走 engine 的正式事务接口（updateVaultDocContent / setVaultDocAiVisible /
 *   createVaultDoc / proposeEvolutionItem / linkMemories / postRoomMessage），绝不裸 SQL 写业务表。
 * - 只读查询（vault_version、mem_entries、sf_events）走注入的 memoryDb / controlDb。
 * - 统一结果 { ok:true, data, effects } | { ok:false, status, code, message }，由路由转 HTTP 信封。
 */
import { dirname, join } from 'node:path';
import type { CallAttributionOptions, EngineForPanel } from '../../domain/engine.ts';
import type { Effect } from '../../domain/types.ts';
import { isValidMemoryLinkRel } from '../../domain/cognitive-graph.ts';
import { openSqlite, type SqlDatabase } from '../../storage/sqlite-engine.ts';
import {
  resolveLlmRoute,
  streamLlmText,
  type DshAgentDefaultModelLike,
  type DshLlmRuntimeLike,
} from '../llm-runtime-helper.ts';
import { databaseFile } from './knowledge-tree.ts';

export type VaultStudyResult<T> =
  | { readonly ok: true; readonly data: T; readonly effects: readonly Effect[] }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

export interface VaultStudyDbRefs {
  readonly memoryDb?: SqlDatabase | null;
  readonly controlDb?: SqlDatabase | null;
}

function studyOk<T>(data: T, effects: readonly Effect[] = []): VaultStudyResult<T> {
  return { ok: true, data, effects };
}

function studyFail<T = never>(status: number, code: string, message: string): VaultStudyResult<T> {
  return { ok: false, status, code, message };
}

/** 只读打开同目录 memory.sqlite（仅当未注入 memoryDb 时）；调用方绝不改业务表。 */
function withVaultStudyDb<T>(refs: VaultStudyDbRefs, run: (db: SqlDatabase) => T): VaultStudyResult<T> {
  let owned: SqlDatabase | null = null;
  try {
    if (refs.memoryDb) return studyOk(run(refs.memoryDb));
    const file = databaseFile(refs.controlDb ?? undefined);
    if (!file) return studyFail(503, 'VAULT_STUDY_DB_UNAVAILABLE', '知识库存储连接不可用，请稍后重试');
    owned = openSqlite(join(dirname(file), 'memory.sqlite'), { readOnly: true });
    return studyOk(run(owned));
  } catch (err) {
    return studyFail(500, 'VAULT_STUDY_DB_FAILED', err instanceof Error ? err.message : String(err));
  } finally {
    try { owned?.close(); } catch { /* best effort */ }
  }
}

export interface VaultStudyVersionItem {
  readonly version: number;
  readonly versionId: string;
  /** 快照原始字节哈希（source_sha256），与 getVaultDocDetail().contentSha256 同源，可直接当乐观锁 baseSha256。 */
  readonly sha256: string;
  readonly bodySha256: string;
  readonly aiVisible: boolean;
  readonly createdAt: string;
}

export interface VaultStudyVersionsView {
  readonly docId: string;
  readonly currentVersion: number;
  readonly currentSha256: string;
  readonly aiVisible: boolean;
  readonly versions: readonly VaultStudyVersionItem[];
}

export function listVaultStudyVersions(
  refs: VaultStudyDbRefs & { readonly engine: Pick<EngineForPanel, 'getVaultDocDetail'> },
  docIdRaw: unknown,
): VaultStudyResult<VaultStudyVersionsView> {
  const docId = typeof docIdRaw === 'string' ? docIdRaw.trim() : '';
  if (!docId) return studyFail(400, 'INVALID_DOC_ID', '缺少文档编号参数');
  const detailRes = refs.engine.getVaultDocDetail(docId);
  if (!detailRes.ok) {
    return studyFail(detailRes.code === 'VAULT_DOC_NOT_FOUND' ? 404 : 400, detailRes.code, detailRes.message);
  }
  const detail = detailRes.data;
  const rowsRes = withVaultStudyDb(refs, (db) =>
    db.prepare(
      `SELECT version, version_id, source_sha256, body_sha256, captured_at
       FROM vault_version WHERE doc_id = ? ORDER BY version DESC`,
    ).all(docId),
  );
  if (!rowsRes.ok) return rowsRes;
  const versions: VaultStudyVersionItem[] = rowsRes.data.map((row) => ({
    version: Number(row.version),
    versionId: String(row.version_id ?? ''),
    sha256: String(row.source_sha256 ?? ''),
    bodySha256: String(row.body_sha256 ?? ''),
    // vault_version 没有 ai_visible 列：如实取当前 doc 的 aiVisible，并在每条版本上保持一致。
    aiVisible: detail.aiVisible === true,
    createdAt: String(row.captured_at ?? ''),
  }));
  return studyOk({
    docId: detail.docId || docId,
    currentVersion: detail.currentVersion,
    currentSha256: detail.contentSha256,
    aiVisible: detail.aiVisible === true,
    versions,
  });
}

export interface VaultStudyVersionContentView {
  readonly docId: string;
  readonly version: number;
  readonly content: string;
  readonly aiVisible: boolean;
  readonly sha256: string;
  readonly bodySha256: string;
}

export function readVaultStudyVersionContent(
  refs: VaultStudyDbRefs & { readonly engine: Pick<EngineForPanel, 'getVaultDocDetail'> },
  docIdRaw: unknown,
  versionRaw: unknown,
): VaultStudyResult<VaultStudyVersionContentView> {
  const docId = typeof docIdRaw === 'string' ? docIdRaw.trim() : '';
  if (!docId) return studyFail(400, 'INVALID_DOC_ID', '缺少文档编号参数');
  const version = typeof versionRaw === 'number' ? versionRaw : Number(String(versionRaw ?? '').trim());
  if (!Number.isInteger(version) || version < 1) {
    return studyFail(400, 'INVALID_VERSION', 'version 必须是正整数');
  }
  const detailRes = refs.engine.getVaultDocDetail(docId);
  if (!detailRes.ok) {
    return studyFail(detailRes.code === 'VAULT_DOC_NOT_FOUND' ? 404 : 400, detailRes.code, detailRes.message);
  }
  const rowRes = withVaultStudyDb(refs, (db) =>
    db.prepare(
      'SELECT version, body, source_sha256, body_sha256 FROM vault_version WHERE doc_id = ? AND version = ?',
    ).get(docId, version) as Record<string, unknown> | undefined,
  );
  if (!rowRes.ok) return rowRes;
  const row = rowRes.data;
  if (!row) return studyFail(404, 'VAULT_VERSION_NOT_FOUND', `未找到该文档的指定历史版本：${docId} v${version}`);
  return studyOk({
    docId,
    version,
    content: String(row.body ?? ''),
    aiVisible: detailRes.data.aiVisible === true,
    sha256: String(row.source_sha256 ?? ''),
    bodySha256: String(row.body_sha256 ?? ''),
  });
}

/**
 * 按 sf_events.seq 顺序回放该文档的创建/编辑/可见性事件，还原 targetVersion 时代的真实 aiVisible。
 * 关键点（盲审实测修复）：初建 aiVisible=false 只写 vault.doc_created（payload 带 aiVisible），
 * 不写 vault.doc_visibility_changed；若只查后者并回退到「当前」aiVisible，会把初建私密文档误放宽为可见。
 * 因此在版本号推进到 > targetVersion 的 doc_created / doc_edited 事件处截断回放，之后的开放可见不影响目标版本。
 */
export function resolveVaultVersionAiVisibleAtCapture(
  controlDb: SqlDatabase | null | undefined,
  docId: string,
  targetVersion: number,
  fallback: boolean,
): boolean {
  if (!controlDb || !Number.isInteger(targetVersion) || targetVersion < 1) return fallback;
  try {
    const rows = controlDb
      .prepare(
        `SELECT type, payload FROM sf_events
         WHERE type IN ('vault.doc_created', 'vault.doc_edited', 'vault.doc_visibility_changed')
           AND json_extract(subject, '$.id') = ?
         ORDER BY seq ASC`,
      )
      .all(docId) as Array<Record<string, unknown>>;
    let state: boolean | null = null;
    for (const row of rows) {
      const type = String(row.type ?? '');
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(String(row.payload ?? '{}')) as Record<string, unknown>;
      } catch { continue; }
      if (type === 'vault.doc_created') {
        const ver = Number(payload.version ?? 1);
        if (Number.isFinite(ver) && ver >= targetVersion) {
          if (typeof payload.aiVisible === 'boolean') state = payload.aiVisible;
          break;
        }
        if (typeof payload.aiVisible === 'boolean') state = payload.aiVisible;
      } else if (type === 'vault.doc_edited') {
        const ver = Number(payload.version ?? 0);
        if (Number.isFinite(ver) && ver >= targetVersion) break;
      } else if (type === 'vault.doc_visibility_changed') {
        if (typeof payload.aiVisible === 'boolean') state = payload.aiVisible;
      }
    }
    return state === null ? fallback : state;
  } catch {
    return fallback;
  }
}

export interface RestoreVaultStudyVersionInput {
  readonly docId?: unknown;
  readonly targetVersion?: unknown;
  readonly baseSha256?: unknown;
}

export interface VaultStudyRestoreView {
  readonly docId: string;
  readonly newVersion: number;
  readonly restoredFromVersion: number;
  readonly aiVisible: boolean;
  readonly versionCreated: boolean;
  readonly visibilityTightened: boolean;
}

export function restoreVaultStudyVersion(
  refs: VaultStudyDbRefs & {
    readonly engine: Pick<EngineForPanel, 'getVaultDocDetail' | 'updateVaultDocContent' | 'setVaultDocAiVisible'>;
  },
  input: RestoreVaultStudyVersionInput,
  actor: string,
  attribution: CallAttributionOptions,
): VaultStudyResult<VaultStudyRestoreView> {
  const docId = typeof input.docId === 'string' ? input.docId.trim() : '';
  if (!docId) return studyFail(400, 'INVALID_DOC_ID', '缺少文档编号参数');
  const targetVersion = typeof input.targetVersion === 'number'
    ? input.targetVersion
    : Number(String(input.targetVersion ?? '').trim());
  if (!Number.isInteger(targetVersion) || targetVersion < 1) {
    return studyFail(400, 'INVALID_TARGET_VERSION', 'targetVersion 必须是正整数');
  }
  const detailRes = refs.engine.getVaultDocDetail(docId);
  if (!detailRes.ok) {
    return studyFail(detailRes.code === 'VAULT_DOC_NOT_FOUND' ? 404 : 400, detailRes.code, detailRes.message);
  }
  const detail = detailRes.data;
  const currentSha = String(detail.contentSha256 ?? '');
  const base = typeof input.baseSha256 === 'string' ? input.baseSha256.trim().toLowerCase() : '';
  if (!base) {
    return studyFail(400, 'BASE_SHA256_REQUIRED', '缺少当前文档版本指纹参数，请刷新文档后重试');
  }
  if (base !== currentSha.toLowerCase()) {
    return studyFail(409, 'VAULT_VERSION_CONFLICT', '文档已被修改，请刷新后重试');
  }
  const rowRes = withVaultStudyDb(refs, (db) =>
    db.prepare(
      'SELECT version, body, source_sha256, captured_at FROM vault_version WHERE doc_id = ? AND version = ?',
    ).get(docId, targetVersion) as Record<string, unknown> | undefined,
  );
  if (!rowRes.ok) return rowRes;
  const row = rowRes.data;
  if (!row) return studyFail(404, 'VAULT_VERSION_NOT_FOUND', `未找到该文档的指定历史版本：${docId} v${targetVersion}`);

  const maxBeforeRow = withVaultStudyDb(refs, (db) =>
    db.prepare('SELECT MAX(version) AS mv FROM vault_version WHERE doc_id = ?').get(docId) as Record<string, unknown> | undefined,
  );
  if (!maxBeforeRow.ok) return maxBeforeRow;
  const beforeMaxVersion = Number(maxBeforeRow.data?.mv ?? 0) || 0;

  // vault_version.body 就是完整源文本（含 frontmatter，EOL 与写盘一致）→ 用 source 模式原样恢复。
  const updateRes = refs.engine.updateVaultDocContent(
    docId,
    { baseSha256: currentSha, content: String(row.body ?? ''), mode: 'source' },
    actor,
    attribution,
  );
  if (!updateRes.ok) {
    if (updateRes.code === 'VAULT_CONFLICT') {
      return studyFail(409, 'VAULT_VERSION_CONFLICT', '文档已被修改，请刷新后重试');
    }
    return studyFail(updateRes.code.endsWith('NOT_FOUND') ? 404 : 400, updateRes.code, updateRes.message);
  }
  let finalAiVisible = updateRes.data.aiVisible === true;
  const effects: Effect[] = [...updateRes.effects];
  const targetAiVisible = resolveVaultVersionAiVisibleAtCapture(
    refs.controlDb,
    docId,
    targetVersion,
    detail.aiVisible === true,
  );
  // 可见性取严交集：只有历史版本当时不可见、当前可见时才收紧为不可见；绝不放宽。
  let visibilityTightened = false;
  if (targetAiVisible === false && finalAiVisible === true) {
    const visRes = refs.engine.setVaultDocAiVisible(docId, false, actor, attribution);
    if (!visRes.ok) {
      return studyFail(500, visRes.code, `正文已恢复，但收紧 AI 可见性失败（${visRes.message}），请立即在文档详情手动关闭 AI 可见`);
    }
    finalAiVisible = visRes.data.aiVisible === true;
    visibilityTightened = finalAiVisible === false;
    effects.push(...visRes.effects);
  }
  return studyOk(
    {
      docId,
      newVersion: updateRes.data.currentVersion,
      restoredFromVersion: targetVersion,
      aiVisible: finalAiVisible,
      versionCreated: updateRes.data.currentVersion > beforeMaxVersion,
      visibilityTightened,
    },
    effects,
  );
}

export interface RelinkVaultStudyInput {
  readonly docId?: unknown;
  readonly oldTarget?: unknown;
  readonly newTarget?: unknown;
  readonly baseSha256?: unknown;
  readonly action?: unknown;
  readonly baseRelPath?: unknown;
}

function escapeRegExpLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 精确替换 [[oldTarget]] / [[oldTarget|任意别名]] / [[oldTarget#锚点]]，返回总命中数。 */
export function replaceVaultWikilinkTarget(
  text: string,
  oldTarget: string,
  newTarget: string,
): { readonly text: string; readonly count: number } {
  const escaped = escapeRegExpLiteral(oldTarget);
  const re = new RegExp(`\\[\\[${escaped}(?:\\|([^\\]]+)|(#[^\\]]*))?\\]\\]`, 'g');
  let count = 0;
  const next = text.replace(re, (_whole: string, alias: string | undefined, anchor: string | undefined) => {
    count += 1;
    if (alias !== undefined) return `[[${newTarget}|${alias}]]`;
    return `[[${newTarget}${anchor ?? ''}]]`;
  });
  return { text: next, count };
}

function sanitizeVaultTargetName(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .trim();
  return cleaned.replace(/\.md$/i, '').trim();
}

function safeDirFromBaseRelPath(raw: unknown): string {
  const normalized = String(raw ?? '').replace(/\\/g, '/').trim();
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) return '';
  return normalized
    .slice(0, idx)
    .split('/')
    .filter((part) => part.length > 0 && part !== '.' && part !== '..')
    .join('/');
}

export function relinkVaultStudyDoc(
  refs: VaultStudyDbRefs & {
    readonly engine: Pick<EngineForPanel, 'getVaultDocDetail' | 'updateVaultDocContent' | 'createVaultDoc'>;
  },
  input: RelinkVaultStudyInput,
  actor: string,
  attribution: CallAttributionOptions,
): VaultStudyResult<Record<string, unknown>> {
  const action = input.action === 'write-target' || input.action === 'relink' ? input.action : null;
  if (!action) return studyFail(400, 'INVALID_RELINK_ACTION', "action 必须是 'relink' 或 'write-target'");

  if (action === 'write-target') {
    const titleName = sanitizeVaultTargetName(
      typeof input.newTarget === 'string' && input.newTarget.trim() ? input.newTarget : input.oldTarget,
    );
    if (!titleName) return studyFail(400, 'INVALID_RELINK_TARGET', '缺少要创建的目标文档名');
    const dir = safeDirFromBaseRelPath(input.baseRelPath);
    const relPath = dir ? `${dir}/${titleName}.md` : `${titleName}.md`;
    const created = refs.engine.createVaultDoc(
      { relPath, content: `# ${titleName}\n\n`, aiVisible: true, actorId: actor },
      attribution,
    );
    if (!created.ok) {
      return studyFail(created.code === 'VAULT_DOC_EXISTS' ? 409 : 400, created.code, created.message);
    }
    return studyOk({ docId: created.data.docId, relPath, created: true }, created.effects);
  }

  const docId = typeof input.docId === 'string' ? input.docId.trim() : '';
  if (!docId) return studyFail(400, 'INVALID_DOC_ID', '缺少文档编号参数');
  const oldTarget = typeof input.oldTarget === 'string' ? input.oldTarget.trim() : '';
  const newTarget = typeof input.newTarget === 'string' ? input.newTarget.trim() : '';
  if (!oldTarget || !newTarget) return studyFail(400, 'INVALID_RELINK_TARGET', 'oldTarget 与 newTarget 不能为空');
  if (oldTarget === newTarget) return studyFail(400, 'RELINK_TARGET_UNCHANGED', '新旧链接目标相同，内容未变化，未生成新版本');
  const detailRes = refs.engine.getVaultDocDetail(docId);
  if (!detailRes.ok) {
    return studyFail(detailRes.code === 'VAULT_DOC_NOT_FOUND' ? 404 : 400, detailRes.code, detailRes.message);
  }
  const detail = detailRes.data;
  const currentSha = String(detail.contentSha256 ?? '');
  const base = typeof input.baseSha256 === 'string' ? input.baseSha256.trim().toLowerCase() : '';
  if (!base) {
    return studyFail(400, 'BASE_SHA256_REQUIRED', '缺少当前文档版本指纹参数，请刷新文档后重试');
  }
  if (base !== currentSha.toLowerCase()) {
    return studyFail(409, 'VAULT_VERSION_CONFLICT', '文档已被修改，请刷新后重试');
  }
  const maxBeforeRow = withVaultStudyDb(refs, (db) =>
    db.prepare('SELECT MAX(version) AS mv FROM vault_version WHERE doc_id = ?').get(docId) as Record<string, unknown> | undefined,
  );
  if (!maxBeforeRow.ok) return maxBeforeRow;
  const beforeMaxVersion = Number(maxBeforeRow.data?.mv ?? 0) || 0;
  // 完整源文本：sourceContent 是磁盘原文（BOM 已剥离、原 EOL），无则回退 body（vault_version 全量文本）。
  const sourceText = typeof detail.sourceContent === 'string' ? detail.sourceContent : String(detail.body ?? '');
  const replaced = replaceVaultWikilinkTarget(sourceText, oldTarget, newTarget);
  if (replaced.count === 0) return studyFail(400, 'RELINK_TARGET_NOT_FOUND', `正文中没有找到 [[${oldTarget}]] 链接`);
  const updateRes = refs.engine.updateVaultDocContent(
    docId,
    { baseSha256: currentSha, content: replaced.text, mode: 'source' },
    actor,
    attribution,
  );
  if (!updateRes.ok) {
    if (updateRes.code === 'VAULT_CONFLICT') {
      return studyFail(409, 'VAULT_VERSION_CONFLICT', '文档已被修改，请刷新后重试');
    }
    return studyFail(updateRes.code.endsWith('NOT_FOUND') ? 404 : 400, updateRes.code, updateRes.message);
  }
  return studyOk(
    {
      docId,
      replacedCount: replaced.count,
      newVersion: updateRes.data.currentVersion,
      versionCreated: updateRes.data.currentVersion > beforeMaxVersion,
    },
    updateRes.effects,
  );
}

export interface VaultScribeDraftInput {
  readonly instruction?: unknown;
  readonly currentText?: unknown;
  readonly mode?: unknown;
}

export interface VaultScribeDraftView {
  readonly draft: string;
  readonly model: string;
}

const SCRIBE_LLM_UNAVAILABLE_MESSAGE = '当前宿主未向知识路由提供可用模型通道，无法执行 AI 起草';

export function isVaultScribeLlmAvailable(llm: unknown): boolean {
  return typeof llm === 'object' && llm !== null && typeof (llm as { stream?: unknown }).stream === 'function';
}

/**
 * Scribe 笔记起草：走宿主真实 DSH LLM runtime（deps.llm.stream），超时 60s 安全包装。
 * 拿不到模型通道时如实 503 SCRIBE_LLM_UNAVAILABLE——绝不返回任何模板文本冒充模型输出。
 */
export async function generateVaultScribeDraft(
  deps: {
    readonly engine: EngineForPanel;
    readonly llm?: DshLlmRuntimeLike | null;
    readonly agentDefaultModel?: DshAgentDefaultModelLike | null;
  },
  input: VaultScribeDraftInput,
): Promise<VaultStudyResult<VaultScribeDraftView>> {
  const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : '';
  if (!instruction) return studyFail(400, 'INVALID_SCRIBE_INSTRUCTION', '请填写起草要求（instruction 不能为空）');
  const modeRaw = input.mode === undefined || input.mode === null || input.mode === '' ? 'draft' : input.mode;
  if (modeRaw !== 'draft' && modeRaw !== 'polish') {
    return studyFail(400, 'INVALID_SCRIBE_MODE', "mode 必须是 'draft' 或 'polish'");
  }
  const mode = modeRaw === 'polish' ? 'polish' : 'draft';
  const currentText = typeof input.currentText === 'string' ? input.currentText : '';

  if (!isVaultScribeLlmAvailable(deps.llm)) {
    return studyFail(503, 'SCRIBE_LLM_UNAVAILABLE', SCRIBE_LLM_UNAVAILABLE_MESSAGE);
  }
  const llm = deps.llm as DshLlmRuntimeLike;
  try {
    const route = await resolveLlmRoute({
      // 宿主 runtime 的 engine 是 SuperfishEngine 全量对象；EngineForPanel 类型面故意不含 decider 方法，
      // 这里按 resolveLlmRoute 的入参结构做只读适配（缺 listDeciders 时其自身会安全跳过）。
      engine: deps.engine as unknown as Parameters<typeof resolveLlmRoute>[0]['engine'],
      llm,
      agentDefaultModel: deps.agentDefaultModel ?? null,
      preferredKinds: ['chat', 'default', 'analysis'],
    });
    if (!route) return studyFail(503, 'SCRIBE_LLM_UNAVAILABLE', SCRIBE_LLM_UNAVAILABLE_MESSAGE);

    const system = [
      '你是 SuperFish 知识库的笔记起草助手。请严格按用户要求生成 Markdown 笔记正文。',
      '只输出 Markdown 正文本身：不要解释、不要前后缀、不要代码围栏。',
    ].join('\n');
    const prompt = [
      `任务模式：${mode === 'polish' ? '润色' : '起草'}`,
      `用户要求：${instruction}`,
      ...(currentText.trim().length > 0 ? ['', '当前正文：', currentText] : []),
    ].join('\n');

    const controller = new AbortController();
    const result = await streamLlmText(
      { llm },
      {
        provider: route.provider,
        model: route.model,
        system,
        prompt,
        signal: controller.signal,
        timeoutMs: 60_000,
        maxTokens: 4096,
        defaultFinishErrorMsg: '模型生成未完成',
        defaultStreamErrorMsg: '模型生成失败',
      },
    );
    if (!result.ok) {
      return studyFail(
        result.timedOut ? 504 : 502,
        'SCRIBE_LLM_FAILED',
        result.errorMsg || '模型生成失败，请稍后重试',
      );
    }
    const draft = result.text.trim();
    if (!draft) return studyFail(502, 'SCRIBE_LLM_EMPTY', '模型未返回草稿内容');
    return studyOk({ draft, model: `${route.provider}/${route.model}` });
  } catch (err) {
    return studyFail(502, 'SCRIBE_LLM_FAILED', err instanceof Error ? err.message : String(err));
  }
}

export interface VaultStudyRevisionProposalInput {
  readonly targetKind?: unknown;
  readonly targetId?: unknown;
  readonly title?: unknown;
  readonly body?: unknown;
  readonly scopeId?: unknown;
  readonly kind?: unknown;
  readonly supersedesEntryId?: unknown;
  readonly tags?: unknown;
}

export interface VaultStudyRevisionProposalView {
  readonly proposalId: string;
  readonly status: 'proposed';
  readonly readyState: string;
}

function readMemoryScopeId(
  refs: VaultStudyDbRefs & { readonly engine: Pick<EngineForPanel, 'getMemoryDetail'> },
  targetId: string,
): string | null {
  const entryId = targetId.replace(/^(?:mem|memory):/i, '').trim();
  if (!entryId) return null;
  try {
    const detail = refs.engine.getMemoryDetail(entryId);
    if (detail.ok && detail.data && typeof detail.data.scopeId === 'string' && detail.data.scopeId.trim()) {
      return detail.data.scopeId.trim();
    }
  } catch { /* fall through to read-only SQL */ }
  const db = refs.memoryDb;
  if (db) {
    try {
      const row = db.prepare('SELECT scope_id FROM mem_entries WHERE entry_id = ?').get(entryId) as
        | { scope_id?: unknown }
        | undefined;
      if (row && typeof row.scope_id === 'string' && row.scope_id.trim()) return row.scope_id.trim();
    } catch { /* ignore */ }
  }
  return null;
}

export function createVaultStudyRevisionProposal(
  refs: VaultStudyDbRefs & { readonly engine: Pick<EngineForPanel, 'proposeEvolutionItem' | 'getMemoryDetail'> },
  input: VaultStudyRevisionProposalInput,
  actor: string,
  attribution: CallAttributionOptions,
): VaultStudyResult<VaultStudyRevisionProposalView> {
  const targetKind = typeof input.targetKind === 'string' ? input.targetKind.trim() : '';
  if (targetKind !== 'memory' && targetKind !== 'skill') {
    return studyFail(400, 'INVALID_PROPOSAL_TARGET_KIND', "targetKind 必须是 'memory' 或 'skill'");
  }
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) return studyFail(400, 'INVALID_PROPOSAL_TITLE', '请填写修订提案标题');
  const proposalBody = typeof input.body === 'string' ? input.body : '';
  if (!proposalBody.trim()) return studyFail(400, 'INVALID_PROPOSAL_BODY', '请填写修订提案正文');
  const kind = input.kind === undefined || input.kind === null || input.kind === ''
    ? 'lesson'
    : String(input.kind).trim();
  if (kind !== 'rule' && kind !== 'lesson' && kind !== 'procedure' && kind !== 'preference') {
    return studyFail(400, 'INVALID_PROPOSAL_KIND', 'kind 必须是 rule / lesson / procedure / preference');
  }

  let scopeId = typeof input.scopeId === 'string' ? input.scopeId.trim() : '';
  const targetId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  if (!scopeId && targetKind === 'memory' && targetId) {
    scopeId = readMemoryScopeId(refs, targetId) ?? '';
  }
  if (!scopeId) {
    return studyFail(400, 'INVALID_PROPOSAL_SCOPE', '缺少提案范围 scopeId，且无法从目标记忆条目推断 scopeId');
  }

  const supersedesEntryId = typeof input.supersedesEntryId === 'string' && input.supersedesEntryId.trim()
    ? input.supersedesEntryId.trim()
    : undefined;
  const tags = Array.isArray(input.tags)
    ? input.tags.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;

  const res = refs.engine.proposeEvolutionItem({
    scopeId,
    kind,
    title,
    body: proposalBody,
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(supersedesEntryId ? { supersedesEntryId } : {}),
    proposedBy: 'human:owner',
    proposerKind: 'human',
    ...(attribution.attribution ? { attribution: attribution.attribution } : {}),
  });
  if (!res.ok) {
    return studyFail(res.code.endsWith('NOT_FOUND') ? 404 : 400, res.code, res.message);
  }
  return studyOk(
    { proposalId: res.data.proposalId, status: 'proposed', readyState: res.data.readyState },
    res.effects,
  );
}

export interface VaultStudyMemoryLinkInput {
  readonly fromEntryId?: unknown;
  readonly toEntryId?: unknown;
  readonly rel?: unknown;
}

export function createVaultStudyMemoryLink(
  refs: { readonly engine: Pick<EngineForPanel, 'linkMemories'> },
  input: VaultStudyMemoryLinkInput,
  actor: string,
): VaultStudyResult<Record<string, unknown>> {
  const fromEntryId = typeof input.fromEntryId === 'string' ? input.fromEntryId.trim() : '';
  const toEntryId = typeof input.toEntryId === 'string' ? input.toEntryId.trim() : '';
  if (!fromEntryId || !toEntryId) {
    return studyFail(400, 'INVALID_MEMORY_LINK', 'fromEntryId 与 toEntryId 不能为空');
  }
  const rel = typeof input.rel === 'string' ? input.rel.trim() : '';
  if (!rel || !isValidMemoryLinkRel(rel)) {
    return studyFail(400, 'INVALID_MEMORY_LINK_REL', 'rel 不是合法的记忆关联类型');
  }
  const res = refs.engine.linkMemories({
    fromEntryId: fromEntryId.replace(/^(?:mem|memory):/i, ''),
    toEntryId: toEntryId.replace(/^(?:mem|memory):/i, ''),
    rel,
    createdBy: actor,
  });
  if (!res.ok) return studyFail(res.code.endsWith('NOT_FOUND') ? 404 : 400, res.code, res.message);
  return studyOk(res.data as unknown as Record<string, unknown>, res.effects);
}

export interface VaultStudyCiteInput {
  readonly projectKey?: unknown;
  readonly text?: unknown;
  readonly docTitle?: unknown;
  readonly version?: unknown;
  readonly sourceId?: unknown;
  readonly allowPrivateExcerpt?: unknown;
}

function lookupVaultDocAiVisible(
  deps: { readonly engine: Pick<EngineForPanel, 'getVaultDocDetail'>; readonly memoryDb?: SqlDatabase | null },
  sourceId: string,
): boolean | null {
  const raw = sourceId.trim();
  if (!raw) return null;
  const docId = raw.replace(/^doc:/i, '').trim();
  if (!docId) return null;
  try {
    const detail = deps.engine.getVaultDocDetail(docId);
    if (detail.ok) return detail.data.aiVisible === true;
  } catch { /* fall through to read-only SQL */ }
  if (deps.memoryDb) {
    try {
      const row = deps.memoryDb.prepare('SELECT ai_visible FROM vault_doc WHERE doc_id = ?').get(docId) as
        | { ai_visible?: unknown }
        | undefined;
      if (row) return Number(row.ai_visible) === 1;
    } catch { /* ignore */ }
  }
  return null;
}

export function citeVaultTextToSteering(
  deps: {
    readonly engine: Pick<EngineForPanel, 'getVaultDocDetail' | 'getProjectDetail' | 'postRoomMessage'>;
    readonly memoryDb?: SqlDatabase | null;
  },
  input: VaultStudyCiteInput,
  actor: string,
  attribution: CallAttributionOptions,
): VaultStudyResult<{ readonly messageId: string; readonly roomId: string; readonly deliveryStatus?: string }> {
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (text.length < 1 || text.length > 4000) {
    return studyFail(400, 'INVALID_CITE_TEXT', '引用文本不能为空，且长度不能超过 4000 字');
  }
  const projectKey = typeof input.projectKey === 'string' ? input.projectKey.trim() : '';
  if (!projectKey) return studyFail(400, 'INVALID_PROJECT_KEY', '缺少项目标识 projectKey');
  const sourceId = typeof input.sourceId === 'string' ? input.sourceId.trim() : '';

  // 隐私门：源文档为私密（AI 不可见）时，未显式确认只引用可公开片段就拦截；查不到源文档不强行拦截。
  const aiVisible = sourceId ? lookupVaultDocAiVisible(deps, sourceId) : null;
  if (aiVisible === false && input.allowPrivateExcerpt !== true) {
    return studyFail(
      400,
      'PRIVATE_DOC_CITE_BLOCKED',
      '该文档为私密（AI 不可见）内容，引用到共享推进组前请勾选确认仅引用可公开片段',
    );
  }

  const detailRes = deps.engine.getProjectDetail(projectKey);
  if (!detailRes.ok) {
    return studyFail(detailRes.code.endsWith('NOT_FOUND') ? 404 : 400, detailRes.code, detailRes.message);
  }
  const room = detailRes.data.steeringRoom;
  if (!room) return studyFail(404, 'STEERING_ROOM_NOT_FOUND', '项目推进组尚未创建');

  const docTitle = typeof input.docTitle === 'string' ? input.docTitle.trim() : '';
  const versionText = input.version === undefined || input.version === null ? '' : String(input.version).trim();
  const quote = `> ${text}\n\n—— 引自《${docTitle}》 v${versionText}（出处：${sourceId}）`;
  const posted = deps.engine.postRoomMessage({
    roomId: room.roomId,
    sessionUid: null,
    botId: null,
    actor,
    kind: 'broadcast',
    body: quote,
    refs: sourceId ? [sourceId] : [],
    threadId: null,
    hopCount: 0,
    deliveryStatus: 'pending',
    deliveryDetail: { senderOrigin: 'human_owner', attribution: attribution.attribution },
    dispatch: true,
  });
  if (!posted.ok) return studyFail(posted.code.endsWith('NOT_FOUND') ? 404 : 400, posted.code, posted.message);
  return studyOk(
    { messageId: posted.data.messageId, roomId: posted.data.roomId || room.roomId, deliveryStatus: posted.data.deliveryStatus },
    posted.effects,
  );
}
