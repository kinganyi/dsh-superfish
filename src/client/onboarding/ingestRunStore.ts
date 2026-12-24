/**
 * Tiny module-level external store linking cold-start B entry points (`commandUi` action,
 * composer left button, commandview card, and input dock cards).
 * Pure browser/TS — zero host imports.
 */
import { useSyncExternalStore } from "react";

export interface IngestRunsSnapshot {
  readonly activeRunIds: readonly string[];
  readonly pickerRequestCount: number;
}

let snapshot: IngestRunsSnapshot = Object.freeze({ activeRunIds: Object.freeze([]), pickerRequestCount: 0 });
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of [...listeners]) {
    try {
      l();
    } catch {
      // Listener errors must not break store updates.
    }
  }
}

export function subscribeIngestRuns(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getIngestRunsSnapshot(): IngestRunsSnapshot {
  return snapshot;
}

export function addIngestRun(runId: string): void {
  if (!runId || snapshot.activeRunIds.includes(runId)) return;
  snapshot = Object.freeze({
    activeRunIds: Object.freeze([...snapshot.activeRunIds, runId]),
    pickerRequestCount: snapshot.pickerRequestCount,
  });
  emit();
}

export function removeIngestRun(runId: string): void {
  if (!snapshot.activeRunIds.includes(runId)) return;
  snapshot = Object.freeze({
    activeRunIds: Object.freeze(snapshot.activeRunIds.filter((id) => id !== runId)),
    pickerRequestCount: snapshot.pickerRequestCount,
  });
  emit();
}

export function requestIngestPicker(): void {
  snapshot = Object.freeze({
    activeRunIds: snapshot.activeRunIds,
    pickerRequestCount: snapshot.pickerRequestCount + 1,
  });
  emit();
}

export function useIngestRunsSnapshot(): IngestRunsSnapshot {
  return useSyncExternalStore(subscribeIngestRuns, getIngestRunsSnapshot, getIngestRunsSnapshot);
}
