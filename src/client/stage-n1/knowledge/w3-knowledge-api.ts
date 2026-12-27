/** W3 知识页新增接口的轻量前端封装（不改共享 api-client，独立小文件）。 */
export interface W3MissingVaultDoc {
  docId: string; relPath: string; title: string; currentVersion: number;
  missingSince: string | null; hasSnapshot: boolean; lastCheckedAt: string | null;
}

const BASE = '/superfish/api/n1/knowledge/w3';

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE}${path}`, init);
  let body: { ok?: boolean; data?: T; error?: { message?: string } } | null = null;
  try { body = await response.json(); } catch { /* fall through to status text */ }
  if (!response.ok || body?.ok !== true) {
    throw new Error(body?.error?.message || `请求失败（HTTP ${response.status}）`);
  }
  return body.data as T;
}

export function listMissingVaultDocs(): Promise<W3MissingVaultDoc[]> {
  return call<W3MissingVaultDoc[]>('/missing-docs');
}

export function restoreMissingVaultDoc(docId: string): Promise<unknown> {
  return call(`/missing-docs/${encodeURIComponent(docId)}/restore`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
}

export function confirmDeleteMissingVaultDoc(docId: string): Promise<unknown> {
  return call(`/missing-docs/${encodeURIComponent(docId)}/confirm-delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'owner_confirmed_delete' }) });
}

export function moveKnowledgeDoc(docId: string, relPath: string): Promise<unknown> {
  return call(`/docs/${encodeURIComponent(docId)}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ relPath }) });
}

/** 批量录入走现有 /superfish/api/vault/ingest（memory-vault-routes 的 owner 门禁入口）。 */
export async function ingestVaultBatch(input: { sourceKind?: string; sourceLabel?: string; files: Array<{ relPath: string; content: string; aiVisible?: boolean }> }): Promise<unknown> {
  const response = await fetch('/superfish/api/vault/ingest', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  let body: { ok?: boolean; data?: unknown; error?: { message?: string } } | null = null;
  try { body = await response.json(); } catch { /* status only */ }
  if (!response.ok || body?.ok !== true) throw new Error(body?.error?.message || `请求失败（HTTP ${response.status}）`);
  return body.data;
}
