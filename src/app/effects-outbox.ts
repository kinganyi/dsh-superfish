/**
 * Layer 3 — EffectsOutbox.
 * Dispatches declarative `Effect[]` produced by `SuperfishEngine` AFTER SQLite transactions commit,
 * guaranteeing that async I/O or host notifications never run while holding SQLite write locks.
 */
import type { Effect } from "../domain/types.ts";

export type EffectHandler<K extends Effect["kind"] = Effect["kind"]> = (
  effect: Extract<Effect, { readonly kind: K }>,
) => void | Promise<void>;

type ErasedEffectHandler = (effect: Effect) => void | Promise<void>;

const MAX_STORED_ERRORS = 100;

export class EffectsOutbox {
  private readonly handlers = new Map<Effect["kind"], Set<ErasedEffectHandler>>();
  private readonly errors: Array<{ readonly kind: Effect["kind"]; readonly message: string }> = [];

  on<K extends Effect["kind"]>(kind: K, handler: EffectHandler<K>): () => void {
    let bucket = this.handlers.get(kind);
    if (!bucket) {
      bucket = new Set();
      this.handlers.set(kind, bucket);
    }
    const wrapped: ErasedEffectHandler = (effect) =>
      handler(effect as Extract<Effect, { readonly kind: K }>);
    bucket.add(wrapped);
    return () => {
      bucket?.delete(wrapped);
    };
  }

  async flush(effects: readonly Effect[]): Promise<void> {
    for (const effect of effects) {
      const bucket = this.handlers.get(effect.kind);
      if (!bucket || bucket.size === 0) continue;
      for (const handler of bucket) {
        try {
          await handler(effect);
        } catch (err) {
          this.errors.push({
            kind: effect.kind,
            message: err instanceof Error ? err.message : String(err),
          });
          if (this.errors.length > MAX_STORED_ERRORS) {
            this.errors.splice(0, this.errors.length - MAX_STORED_ERRORS);
          }
        }
      }
    }
  }

  recentErrors(): ReadonlyArray<{ readonly kind: Effect["kind"]; readonly message: string }> {
    return this.errors.slice(-20);
  }

  clear(): void {
    this.handlers.clear();
  }
}
