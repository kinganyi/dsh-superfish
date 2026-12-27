/**
 * 查阅编辑区的自动保存状态机与离开守卫类型（W3 知识记忆页）。
 * 状态：clean（无改动）/ dirty（有未保存更改）/ saving（保存中）/ saved（已自动保存）/
 *       error（保存失败可重试）/ conflict（外部版本冲突，暂停自动保存）。
 */
export type EditStatus = 'clean' | 'dirty' | 'saving' | 'saved' | 'error' | 'conflict';

/** 自动保存防抖：停顿 900ms 后触发（800～1500ms 区间）。 */
export const AUTOSAVE_DEBOUNCE_MS = 900;

export interface DocumentLeaveGuard {
  /** 是否有未保存的编辑（dirty / saving / error / conflict）。 */
  hasUnsaved(): boolean;
  /** 离开前调用：能自动保存成功则 true；失败时弹拦截确认并返回用户选择。 */
  requestLeave(): Promise<boolean>;
}

export interface ReaderLeaveGuard {
  hasUnsaved(): boolean;
  /** 切换三平级视图或内部导航前调用；true = 可以离开。 */
  requestLeave(): Promise<boolean>;
}

/** 400/409 的服务端冲突文案与本页阅读器判断（api-client 只抛 Error(message)）。 */
export function isConflictFailure(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? '');
  return /VAULT_CONFLICT|文档已被其他地方修改|已被外部(?:修改|更新)|版本冲突|哈希冲突/.test(text);
}

export function textCount(text: string): number {
  return text ? text.replace(/\s/g, '').length : 0;
}

export function diffSummary(local: string, latest: string): string {
  const a = textCount(local), b = textCount(latest);
  if (a === b) return `字数相同（${a} 字）`;
  return `你的草稿 ${a} 字，最新版本 ${b} 字（${a > b ? '多' : '少'} ${Math.abs(a - b)} 字）`;
}

export function previewText(text: string, max = 120): string {
  const flat = (text || '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

export function savedTimeLabel(now: Date = new Date()): string {
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}
