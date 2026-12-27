import { dirname, join } from 'node:path';
import type { EngineForPanel } from '../../domain/engine.ts';
import { readCorpusTextSafe } from '../../domain/redact.ts';
import type { N1KnowledgeEntry, N1KnowledgeFilter, N1KnowledgeTree, N1KnowledgeTreeNode } from '../../shared/stage-n1-contracts.ts';
import { openSqlite, type SqlDatabase } from '../../storage/sqlite-engine.ts';
import { N1KnowledgeError, unwrap } from './knowledge-common.ts';

// 目录只投影元数据。引擎列表对文档/记忆各有 2000/200 条硬上限，且只返回现行记忆。
// 正式存储的两库始终同目录；只读打开同一份已迁移的记忆库，不创建库或业务表。
export function databaseFile(db?: SqlDatabase) {
  const file = db?.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  return typeof file === 'string' && file ? file : undefined;
}

function tags(raw: unknown): string[] {
  const values = JSON.parse(String(raw ?? '[]')) as unknown;
  return Array.isArray(values) ? values.filter((v): v is string => typeof v === 'string').map(v => readCorpusTextSafe(v)) : [];
}

function directory(relPath: string) {
  const parts = relPath.replaceAll('\\', '/').split('/');
  return parts.slice(0, -1).join('/') || '根目录';
}

function isFeishu(labels: readonly string[]) {
  return labels.some(label => /^(?:飞书(?:文档)?|feishu|lark)$/i.test(label.trim()));
}

function catalog(db: SqlDatabase, filter: N1KnowledgeFilter): N1KnowledgeEntry[] {
  const entries: N1KnowledgeEntry[] = [];
  if (!filter.scopeKind && !['memory', 'function'].includes(filter.category ?? '')) {
    // 覆盖快照还含旧正文，不能为了分类把快照全部传给面板。以最近一次未回滚批次为准。
    const sources = new Map<string, string>();
    for (const row of db.prepare(`SELECT b.source_kind, j.value AS doc_id, b.created_at FROM vault_import_batches b,
        json_each(b.doc_ids_json) j WHERE b.status='committed'
      UNION ALL SELECT b.source_kind, json_extract(j.value,'$.docId'), b.created_at FROM vault_import_batches b,
        json_each(b.overwritten_docs_json) j WHERE b.status='committed' ORDER BY created_at ASC`).all()) {
      sources.set(String(row.doc_id), String(row.source_kind));
    }
    const byDoc = new Map<string, string[]>();
    for (const row of db.prepare('SELECT doc_id, tag FROM vault_tag ORDER BY tag').all()) {
      const id = String(row.doc_id);
      if (!byDoc.has(id)) byDoc.set(id, []);
      byDoc.get(id)!.push(readCorpusTextSafe(String(row.tag)));
    }
    for (const row of db.prepare(`SELECT d.doc_id,d.rel_path,d.title,d.presence,d.ai_visible,d.updated_at,
        json_extract(v.frontmatter_json,'$.source') AS source,
        json_extract(v.frontmatter_json,'$.sourceKind') AS source_kind
      FROM vault_doc d LEFT JOIN vault_version v ON v.doc_id=d.doc_id AND v.version=d.current_version
      ORDER BY d.updated_at DESC,d.doc_id`).all()) {
      const id = String(row.doc_id), labels = byDoc.get(id) ?? [];
      const feishu = sources.get(id) === 'feishu' || isFeishu([...labels, String(row.source), String(row.source_kind)])
        || /^https:\/\/(?:[\w-]+\.)*(?:feishu\.cn|larksuite\.com)\//i.test(String(row.source));
      entries.push({ id: `doc:${id}`, title: readCorpusTextSafe(String(row.title)), directory: directory(String(row.rel_path)),
        tags: labels, category: feishu ? 'feishu' : 'vault', status: String(row.presence),
        aiVisible: !!row.ai_visible, updatedAt: String(row.updated_at) });
    }
  }
  if (!filter.category || ['all', 'memory'].includes(filter.category)) {
    const scopes = new Map([['project', '项目'], ['bot', '伙伴'], ['role', '角色'], ['session', '会话']]);
    for (const row of db.prepare(`SELECT entry_id,scope_kind,scope_id,title,tags_json,status,ai_visible,updated_at
        FROM mem_entries WHERE status <> 'forgotten' ORDER BY updated_at DESC,entry_id`).all()) {
      const scopeKind = String(row.scope_kind);
      entries.push({ id: `mem:${row.entry_id}`, category: 'memory', directory: `记忆/${scopes.get(scopeKind) ?? '其他'}`,
        scopeKind, scopeId: String(row.scope_id), title: readCorpusTextSafe(String(row.title)), tags: tags(row.tags_json),
        status: String(row.status), aiVisible: !!row.ai_visible, updatedAt: String(row.updated_at) });
    }
    for (const row of db.prepare(`SELECT proposal_id,scope_id,title,tags_json,status,proposed_at FROM mem_admissions
        WHERE status IN ('proposed','rejected') ORDER BY proposed_at DESC`).all()) {
      entries.push({ id: `proposal:${row.proposal_id}`, category: 'memory', scopeKind: 'role', scopeId: String(row.scope_id),
        title: readCorpusTextSafe(String(row.title)), tags: tags(row.tags_json), updatedAt: String(row.proposed_at),
        status: String(row.status), directory: row.status === 'rejected' ? '记忆/已拒绝' : '记忆/待核对' });
    }
  }
  return entries;
}

export function knowledgeTree(
  engine: EngineForPanel,
  control: SqlDatabase | undefined,
  input: N1KnowledgeFilter,
  allowedIds?: ReadonlySet<string>,
): N1KnowledgeTree {
  const stats = { all: 0, vault: 0, feishu: 0, memory: 0, function: 0 };
  if (input.category && !Object.hasOwn(stats, input.category)) throw new N1KnowledgeError('INVALID_CATEGORY', '请选择有效分类');
  let rows: N1KnowledgeEntry[] = [];
  const file = databaseFile(control);
  if (file) {
    const db = openSqlite(join(dirname(file), 'memory.sqlite'), { readOnly: true });
    try { rows = catalog(db, input); } finally { db.close(); }
  } else {
    // 兼容只有领域端口的预览和测试环境。
    const imported = new Set(unwrap(engine.listVaultImportBatches()).filter(b => b.status === 'committed' && b.sourceKind === 'feishu').flatMap(b => b.docIds));
    for (const d of unwrap(engine.listVaultDocs({ limit: 2000 }))) rows.push({ id: `doc:${d.docId}`, title: readCorpusTextSafe(d.title),
      directory: directory(d.relPath), status: d.presence, aiVisible: d.aiVisible, tags: [...(d.tags ?? [])], updatedAt: d.updatedAt,
      category: imported.has(d.docId) || isFeishu(d.tags ?? []) ? 'feishu' : 'vault' });
    for (const m of unwrap(engine.listMemories({ limit: 200 }))) rows.push({ id: `mem:${m.entryId}`, title: readCorpusTextSafe(m.title),
      directory: m.scopeDisplayName, tags: [...m.tags], scopeKind: m.scopeKind, scopeId: m.scopeId, status: m.status,
      aiVisible: m.aiVisible, category: 'memory', updatedAt: m.updatedAt });
  }
  if (!input.category || ['all', 'function'].includes(input.category)) {
    // 职能没有 scope_kind 列；只映射真实的所属伙伴或来源角色。无归属的不推断为全局。
    const owners = new Map<string, Pick<N1KnowledgeEntry, 'scopeKind' | 'scopeId'>>();
    if (file && control) for (const row of control.prepare('SELECT function_id, owner_bot_id, origin_role_key FROM sf_functions').all()) {
      if (row.owner_bot_id) owners.set(String(row.function_id), { scopeKind: 'bot', scopeId: String(row.owner_bot_id) });
      else if (row.origin_role_key) owners.set(String(row.function_id), { scopeKind: 'role', scopeId: String(row.origin_role_key) });
    }
    for (const f of unwrap(engine.listFunctions())) rows.push({ id: `skill:${f.functionId}`, category: 'function',
      title: readCorpusTextSafe(f.name), directory: '职能', tags: [f.level, f.status], status: f.status, updatedAt: f.updatedAt,
      ...owners.get(f.functionId) });
  }
  const query = input.query?.trim().toLowerCase();
  const nodes: N1KnowledgeTreeNode[] = [], items: N1KnowledgeEntry[] = [];
  const paths = new Map<string, N1KnowledgeTreeNode>();
  const available = new Set<string>(), statuses = new Set<string>(), scopes = new Set<string>();
  for (const entry of rows) {
    if (input.category && input.category !== 'all' && entry.category !== input.category) continue;
    if (entry.scopeKind) scopes.add(entry.scopeKind);
    statuses.add(entry.status);
    if (input.scopeKind && entry.scopeKind !== input.scopeKind) continue;
    if (input.status && entry.status !== input.status) continue;
    if (query && ![entry.title, entry.directory, ...entry.tags].join(' ').toLowerCase().includes(query)) continue;
    if (allowedIds && !allowedIds.has(entry.id)) continue;
    for (const tag of entry.tags) available.add(tag);
    if (input.tag && !entry.tags.includes(input.tag)) continue;
    items.push(entry);
    stats.all++; stats[entry.category]++;
    let path = '', children = nodes;
    for (const name of entry.directory.split('/').filter(Boolean)) {
      path = path ? `${path}/${name}` : name;
      let node = paths.get(path);
      if (!node) {
        node = { name, path, children: [], docCount: 0, itemIds: [] };
        paths.set(path, node); children.push(node);
      }
      node.docCount++; children = node.children;
    }
    paths.get(path)?.itemIds.push(entry.id);
  }
  return { nodes, items, stats, tags: [...available].sort(), statuses: [...statuses].sort(), scopeKinds: [...scopes].sort() };
}
