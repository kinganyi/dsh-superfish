import type { DomainResult } from '../../domain/types.ts';
import type { SqlDatabase } from '../../storage/sqlite-engine.ts';
import type { LibraryService } from '../library-service.ts';

export interface KnowledgeExtras {
  corpusDb?: SqlDatabase;
  storage?: unknown;
  library?: Pick<LibraryService, 'forSession' | 'propose'>;
}

export class N1KnowledgeError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
    this.name = 'N1KnowledgeError';
  }
}

export function conflict(): never {
  throw new N1KnowledgeError('VAULT_CONFLICT', '文档已被其他地方修改，请刷新后重新编辑', 409);
}

export function unwrap<T>(result: DomainResult<T>): T {
  if (result.ok) return result.data;
  const { code } = result;
  if (code === 'VAULT_CONFLICT') conflict();
  const status = code.endsWith('NOT_FOUND') ? 404
    : /^VAULT_(DOC_EXISTS|DOC_NOT_PRESENT|DOC_NOT_MISSING|FILE_MISSING|FILE_UNSAFE|TRASH_OCCUPIED|TRASH_FILE_CORRUPT|TRASH_FILE_UNSAFE|TRASH_PATH_UNSAFE)$/.test(code) ? 409
    : ['INVALID_UTF8', 'VAULT_MIXED_EOL', 'BINARY_CONTENT'].includes(code) ? 422 : 400;
  const message = status === 404 ? '没有找到这条记录，请刷新后重试'
    : code === 'VAULT_DOC_EXISTS' ? '这个位置已有文档，请换个文件名'
    : /[\u4e00-\u9fa5]/.test(result.message) ? result.message : '操作未完成，请检查输入和记录状态';
  throw new N1KnowledgeError(code, message, status);
}

export function required(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new N1KnowledgeError('INVALID_INPUT', `请填写${label}`);
  return value.trim();
}
