/**
 * Leave-guard registry for the soul shell's top-level tab switching.
 *
 * Contract: pages register `(proceed, reason?) => void` via a stable registerLeaveGuard prop.
 * Switching to a different top-level tab checks ONLY the guard of the tab being left; pending
 * navTarget state updates are placed inside `commit` so they never write state until `proceed()`
 * is actually invoked. Unregister handles are idempotent and never delete a newer guard.
 */

export type LeaveGuardFn = (proceed: () => void, reason?: string) => void;

export class LeaveGuardRegistry {
  private readonly guards = new Map<string, LeaveGuardFn>();

  /** Register `guard` for `id`; returns a stable, idempotent unregister function. */
  register(id: string, guard: LeaveGuardFn): () => void {
    this.guards.set(id, guard);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.guards.get(id) === guard) this.guards.delete(id);
    };
  }

  has(id: string): boolean {
    return this.guards.has(id);
  }

  get(id: string): LeaveGuardFn | undefined {
    return this.guards.get(id);
  }

  /**
   * Run a tab switch under `currentId`'s leave guard.
   * Returns true when `commit` executed synchronously, false when deferred or cancelled by the guard.
   */
  attemptSwitch(currentId: string, nextId: string, reason: string, commit: () => void): boolean {
    if (nextId === currentId) {
      commit();
      return true;
    }
    const guard = this.guards.get(currentId);
    if (!guard) {
      commit();
      return true;
    }
    let committed = false;
    const proceed = (): void => {
      if (committed) return;
      committed = true;
      commit();
    };
    guard(proceed, reason);
    return committed;
  }
}
