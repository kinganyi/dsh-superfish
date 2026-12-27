/** W3 知识页新增接口的轻量前端封装（不改共享 api-client，独立小文件）。 */
export interface W3MissingVaultDoc {
  docId: string; relPath: string; title: string; currentVersion: number;
  missingSince: string | null; hasSnapshot: boolean; lastCheckedAt: string | null;
  /** 当前历史快照数（确认永久删除前必须向用户明确告知并回传）。 */
  versionCount?: number;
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

export function confirmDeleteMissingVaultDoc(docId: string, confirm: { confirmVersionCount: number; reason: string }): Promise<unknown> {
  return call(`/missing-docs/${encodeURIComponent(docId)}/confirm-delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmPermanent: true, confirmVersionCount: confirm.confirmVersionCount, reason: confirm.reason }) });
}

export function moveKnowledgeDoc(docId: string, relPath: string, baseline?: { expectedRelPath?: string; baseVersion?: number }): Promise<unknown> {
  return call(`/docs/${encodeURIComponent(docId)}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ relPath,
      ...(baseline?.expectedRelPath !== undefined ? { expectedRelPath: baseline.expectedRelPath } : {}),
      ...(baseline?.baseVersion !== undefined ? { baseVersion: baseline.baseVersion } : {}) }) });
}

/** 批量录入走现有 /superfish/api/vault/ingest（memory-vault-routes 的 owner 门禁入口）。 */
export async function ingestVaultBatch(input: { sourceKind?: string; sourceLabel?: string; files: Array<{ relPath: string; content: string; aiVisible?: boolean }>; overwriteExisting?: boolean }): Promise<unknown> {
  const response = await fetch('/superfish/api/vault/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ strictConflictCheck: true, ...input }),
  });
  let body: { ok?: boolean; data?: unknown; error?: { code?: string; message?: string } } | null = null;
  try { body = await response.json(); } catch { /* status only */ }
  if (!response.ok || body?.ok !== true) {
    const err = new Error(body?.error?.message || `请求失败（HTTP ${response.status}）`) as Error & { code?: string; status?: number };
    if (body?.error?.code) err.code = body.error.code;
    else if (response.status === 409) err.code = 'VAULT_IMPORT_EXISTS_CONFIRM_REQUIRED';
    err.status = response.status;
    throw err;
  }
  return body.data;
}
