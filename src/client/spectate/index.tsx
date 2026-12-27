/**
 * 「旁观」窗前端模块的总出口：applySpectate(ctx, options?)。
 *
 * PM 在 src/client/index.tsx 的 apply(ctx) 内任一处（在本地 openSession 闭包声明之后）加：
 *   applySpectate(ctx, { openSession });
 * 即可。它自己用 ctx.effect（若存在）挂清理；也 returns () => void 清理函数。
 *
 * 本模块只注册两个官方槽位：
 *  - sidebar.workspaces.session.row.action / superfish-spectate / order 150
 *  - shell.overlay / superfish-spectate-windows
 * 绝不修改 src/client/index.tsx。
 */
import { createSpectateManager, SpectateManager } from './manager.ts';
import { SpectateRowButton, type SpectateRowOwnerProps } from './RowAction.tsx';
import { SpectateOverlayHost } from './SpectateWindows.tsx';
import type {
  SpectateApplyOptions,
  SpectateClientContext,
  SpectatePassiveEventsFn,
  SpectateSessionsLike,
} from './types.ts';

/**
 * 读最新会话服务：优先 ctx.get('sessions')（Cordis 的 ReflectService.get 不需要 inject 声明），
 * 兼容 ctx.sessions 直接属性作为后备。两条路径各自独立的 try/catch：
 * Cordis 的 Context Proxy 对未声明 inject 的 ctx.sessions 属性访问会同步抛
 * `cannot get property "sessions" without inject`，绝不能让它挡住 ctx.get('sessions')。
 * 不得缓存旧值。
 */
export function resolveSessions(ctx: SpectateClientContext): SpectateSessionsLike | undefined {
  if (typeof ctx.get === 'function') {
    try {
      const candidate = ctx.get('sessions');
      if (candidate && typeof (candidate as { retain?: unknown }).retain === 'function') {
        return candidate as SpectateSessionsLike;
      }
    } catch {
      // ctx.get may throw when the host has no such service; fall through to the direct property.
    }
  }
  try {
    const direct = ctx.sessions;
    if (direct && typeof (direct as { retain?: unknown }).retain === 'function') return direct;
  } catch {
    // Optional service lookup must never block slot registration.
  }
  return undefined;
}

/**
 * 运行时能力检查：ctx.remote.session.events（宿主被动小页读口）。
 * 拿不到（旧宿主 / 未注入）就返回 undefined —— 静默跳过预热，直接走点击主链。
 */
export function resolvePassiveEvents(ctx: SpectateClientContext): SpectatePassiveEventsFn | undefined {
  const pick = (value: unknown): SpectatePassiveEventsFn | undefined => {
    if (!value || typeof value !== 'object') return undefined;
    const session = (value as { session?: unknown }).session;
    if (!session || typeof session !== 'object') return undefined;
    const events = (session as { events?: unknown }).events;
    return typeof events === 'function' ? (events as SpectatePassiveEventsFn).bind(session) : undefined;
  };
  if (typeof ctx.get === 'function') {
    try {
      const found = pick(ctx.get('remote'));
      if (found) return found;
    } catch {
      // fall through to direct property
    }
  }
  try {
    const found = pick(ctx.remote);
    if (found) return found;
  } catch {
    // Cordis Context proxies throw for un-injected service reads; capability is optional.
  }
  return undefined;
}

/** 被动预览的 address：普通会话 {kind:'session', sessionId}；能确认的子会话用 subagentAddress。 */
export function resolvePassiveAddress(ctx: SpectateClientContext, sessionId: string): unknown {
  try {
    const sessions = resolveSessions(ctx);
    if (sessions && typeof sessions.subagentAddress === 'function') {
      const sub = sessions.subagentAddress(sessionId);
      if (sub !== undefined && sub !== null) return sub;
    }
  } catch {
    // A subagent lookup failure falls back to the plain session address.
  }
  return { kind: 'session', sessionId };
}

/**
 * 把「旁观」模块挂进宿主客户端：两个槽位注册 + 窗口管理器。
 * @param ctx 最小 ClientContext（与 src/client/index.tsx 的 ClientContext 结构兼容）
 * @param options.openSession 打开完整会话的既有回调；不传则小窗不显示「打开完整会话」按钮
 * @returns cleanup：取消全部槽位注册并释放所有会话引用
 */
export function applySpectate(ctx: SpectateClientContext, options: SpectateApplyOptions = {}): () => void {
  // Resolve lazily on every open/retry: the sessions service can arrive after applySpectate.
  const manager: SpectateManager = createSpectateManager({
    resolveSessions: () => resolveSessions(ctx),
    resolvePassiveEvents: () => resolvePassiveEvents(ctx),
    resolvePassiveAddress: (sessionId: string) => resolvePassiveAddress(ctx, sessionId),
    ...(options.keepAlive === undefined ? {} : { keepAlive: options.keepAlive }),
  });
  const disposers: Array<() => void> = [];
  let disposed = false;

  const wire = (slot: string, registration: Record<string, unknown>, component: unknown): void => {
    try {
      let registered: (() => void) | undefined;
      const returned = ctx.slots.inject(slot, () => {
        registered = ctx.slots.register(registration, component);
        return registered;
      });
      // 只保留 inject 的返回这一层清理：它已经覆盖 register 的注销。只有它缺席才用 register 的。
      if (typeof returned === 'function') disposers.push(returned);
      else if (typeof registered === 'function') disposers.push(registered);
    } catch {
      // A missing optional slot must not break the rest of the SuperFish client.
    }
  };

  const SpectateRowSlot = (props: SpectateRowOwnerProps) => (
    <SpectateRowButton manager={manager} sessionId={props.sessionId} displayTitle={props.displayTitle} />
  );

  wire(
    'sidebar.workspaces.session.row.action',
    { name: 'sidebar.workspaces.session.row.action', id: 'superfish-spectate', order: 150, label: '旁观此会话' },
    SpectateRowSlot,
  );
  wire(
    'shell.overlay',
    { name: 'shell.overlay', id: 'superfish-spectate-windows', label: '旁观窗口' },
    () => <SpectateOverlayHost manager={manager} openSession={options.openSession} />,
  );

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose();
      } catch {
        // ignore a slot already torn down by its host
      }
    }
    manager.disposeAll();
  };

  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => cleanup, 'dsh-superfish: spectate');
    } catch {
      // If the host cannot register an effect, the returned cleanup remains the caller's handle.
    }
  }
  return cleanup;
}

export { SpectateManager, createSpectateManager } from './manager.ts';
export { groupSemanticUnits, initialSpectateRevealStart, projectEntries, projectSpectateWindow } from './reducer.ts';
export { SpectateRowButton } from './RowAction.tsx';
export { SpectateOverlayHost, SpectateWindow } from './SpectateWindows.tsx';
export type {
  SpectateApplyOptions,
  SpectateBlock,
  SpectateBindingLike,
  SpectateClientContext,
  SpectateEntryLike,
  SpectateEventSourceLike,
  SpectateManagerSnapshot,
  SpectateReferenceLike,
  SpectateSessionsLike,
  SpectateStatus,
  SpectateWindowState,
} from './types.ts';
