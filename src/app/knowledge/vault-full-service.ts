import { statSync } from 'node:fs';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import type { CallAttributionOptions, EngineForPanel } from '../../domain/engine.ts';
import type { N1KnowledgeFilter, N1KnowledgeMemoryInput, N1ReaderItem } from '../../shared/stage-n1-contracts.ts';
import { openSqlite, type SqlDatabase } from '../../storage/sqlite-engine.ts';
import { databaseFile, knowledgeTree } from './knowledge-tree.ts';
import { N1KnowledgeError, required, unwrap, type KnowledgeExtras } from './knowledge-common.ts';

/** 仅封装现有领域写入口。权限与执行者由路由提供，绝不从请求里接收签批四格。 */
export abstract class VaultFullService {
  constructor(protected readonly engine: EngineForPanel, protected readonly controlDb?: SqlDatabase,
    protected readonly extras: KnowledgeExtras = {}) {}

  abstract getReaderItem(id: string): Promise<N1ReaderItem>;

  protected mtime(relPath: string): number | null {
    if (typeof this.engine.getStorageLocations !== 'function') return null;
    const locations = this.engine.getStorageLocations();
    if (!locations.ok || !locations.data.vaultRoot) return null;
    const { vaultRoot } = locations.data, file = resolve(vaultRoot, relPath);
    const rel = relative(vaultRoot, file);
    if (isAbsolute(rel) || rel.startsWith('..')) return null;
    try { return statSync(file).mtimeMs; } catch { return null; }
  }

  async getKnowledgeTree(input: N1KnowledgeFilter = {}) {
    return knowledgeTree(this.engine, this.controlDb, input);
  }
  async listKnowledgeTags() { return (await this.getKnowledgeTree()).tags; }

  async createKnowledgeDoc(input: { title: string; relPath: string; bodyMarkdown: string; sourceDocId?: string; aiVisible?: boolean },
    actorId = 'human:owner', attr?: CallAttributionOptions) {
    const title = required(input.title, '标题');
    if (/[\r\n]/.test(title) || typeof input.bodyMarkdown !== 'string') throw new N1KnowledgeError('INVALID_DOC', '请检查标题和正文');
    // R4：冲突另存由服务端按源文档的真实 ai_visible 强制继承（绝不信任前端自报的布尔值）。
    let aiVisible: boolean | undefined = typeof input.aiVisible === 'boolean' ? input.aiVisible : undefined;
    const sourceDocId = typeof input.sourceDocId === 'string' ? input.sourceDocId.trim().replace(/^doc:/, '') : '';
    if (sourceDocId) {
      const inherited = this.sourceDocAiVisible(sourceDocId);
      if (inherited === null) throw new N1KnowledgeError('VAULT_DOC_NOT_FOUND', '源文档不存在，无法另存副本', 404);
      aiVisible = inherited;
    }
    // 标题写到元数据，正文编辑时由引擎保留，不给用户额外插入一级标题。
    const content = `---\ntitle: ${JSON.stringify(title)}\n---\n${input.bodyMarkdown}`;
    const doc = unwrap(this.engine.createVaultDoc({
      relPath: required(input.relPath, '相对路径'), content, actorId,
      ...(aiVisible !== undefined ? { aiVisible } : {}),
    }, attr));
    return this.getReaderItem(`doc:${doc.docId}`);
  }

  /** 只读查询源文档库内真实 ai_visible；找不到返回 null（不回退任何前端声明）。 */
  private sourceDocAiVisible(sourceDocId: string): boolean | null {
    const file = databaseFile(this.controlDb);
    if (file) {
      let db: SqlDatabase | undefined;
      try {
        db = openSqlite(join(dirname(file), 'memory.sqlite'), { readOnly: true });
        const row = db.prepare('SELECT ai_visible FROM vault_doc WHERE doc_id = ?').get(sourceDocId) as { ai_visible?: unknown } | undefined;
        if (row) return Number(row.ai_visible) === 1;
        return null;
      } catch { /* fall through to engine detail */ }
      finally { try { db?.close(); } catch { /* best effort */ } }
    }
    const detail = this.engine.getVaultDocDetail(sourceDocId);
    return detail.ok ? detail.data.aiVisible === true : null;
  }

  async createKnowledgeMemory(input: N1KnowledgeMemoryInput, actor = 'human:owner', attr?: CallAttributionOptions) {
    const scopeKind = input.scopeKind ?? 'project';
    if (scopeKind !== 'project' && scopeKind !== 'role' && scopeKind !== 'bot' && scopeKind !== 'session') {
      throw new N1KnowledgeError('INVALID_MEMORY_SCOPE', '请选择有效的记忆范围');
    }
    if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.some(t => typeof t !== 'string'))) {
      throw new N1KnowledgeError('INVALID_MEMORY_TAGS', '请检查记忆标签');
    }
    const { entry } = unwrap(this.engine.writeMemory({ title: required(input.title, '标题'), body: required(input.body, '正文'),
      scopeKind, scopeId: required(input.scopeId ?? 'default', '记忆归属'), kind: scopeKind === 'role' ? 'lesson' : 'fact',
      tags: input.tags ?? [], origin: 'human', createdByKind: 'human', createdById: actor, aiVisible: true,
      attribution: { recordedBy: attr?.attribution?.recordedBy ?? 'panel:http',
        delegationRef: attr?.attribution?.delegationRef ?? 'human_gate:memory.write', onBehalfOf: attr?.attribution?.onBehalfOf ?? actor } }));
    return this.getReaderItem(`mem:${entry.entryId}`);
  }

  async setDocumentAiVisible(id: string, visible: boolean, actor = 'human:owner', attr?: CallAttributionOptions) {
    if (typeof visible !== 'boolean') throw new N1KnowledgeError('INVALID_VISIBILITY', '请选择是否对伙伴开放');
    if (id.startsWith('mem:')) unwrap(this.engine.setMemoryAiVisible(id.slice(4), visible, actor, attr));
    else if (id.startsWith('doc:')) unwrap(this.engine.setVaultDocAiVisible(id.slice(4), visible, actor, attr));
    else throw new N1KnowledgeError('INVALID_TARGET', '只能调整文档或记忆的可见性');
  }

  async listTrashDocs() { return unwrap(this.engine.listVaultTrash()); }
  async restoreTrashedDoc(id: string, actor = 'human:owner', attr?: CallAttributionOptions) {
    const doc = unwrap(this.engine.restoreVaultTrash(id, actor, attr));
    return this.getReaderItem(`doc:${doc.docId}`);
  }
  async purgeTrashedDoc(id: string, actor = 'human:owner', attr?: CallAttributionOptions) {
    unwrap(this.engine.purgeVaultTrash(id, { confirm: true }, actor, attr));
  }
  async checkKnowledgeBrokenLinks() { return unwrap(this.engine.listVaultBrokenLinks()); }
  async listKnowledgeBatches() { return unwrap(this.engine.listVaultImportBatches()); }
  async rollbackKnowledgeBatch(id: string, actor = 'human:owner', attr?: CallAttributionOptions) {
    return unwrap(this.engine.rollbackImportBatch(id, '知识页整批回滚', actor, attr));
  }
  /**
   * 重建知识图谱中的记忆关联（对应现行 /graph/build-links，刷新 mem_links 关系）。
   * 文档 [[双链]] 与断链由新建/编辑/导入/恢复等写事务自动刷新（rebuildVaultLinksInTx），无需手动调用。
   */
  async rebuildGraphLinks(actor = 'human:owner', attr?: CallAttributionOptions) {
    return unwrap(this.engine.buildMemoryLinksBatch({}, actor, attr));
  }
  async backfillKnowledgeTags(actor = 'human:owner', attr?: CallAttributionOptions) {
    return unwrap(this.engine.backfillVaultTags(actor, attr));
  }
}
