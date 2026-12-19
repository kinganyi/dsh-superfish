/**
 * Official DSH Timeline Tree `measureAll()` faithful TypeScript port.
 *
 * Mirrors `packages/experimental/timeline/src/tasks.ts` rollup semantics:
 *  - Skips `retired` tasks from denominator & counts.
 *  - Leaf progress = `status === 'done' ? 1 : (done[0] / Math.max(1, done[1]))`.
 *  - Parent progress = `timeShare`-weighted average of non-retired children.
 *  - Computes segmented breakdown (`done | active | pending | blocked`) with leaf counts & titles.
 */

export type TimelineTaskStatus = "pending" | "active" | "done" | "blocked" | "paused" | "retired";

export interface TimelineTaskInput {
  readonly id: string;
  readonly parent?: string | null;
  readonly title: string;
  readonly status: TimelineTaskStatus;
  readonly done?: readonly [number, number];
  readonly timeShare?: number;
}

export interface TimelinePartSlice {
  readonly fraction: number;
  readonly leaves: number;
  readonly titles: readonly string[];
}

export interface TimelineParts {
  readonly done: TimelinePartSlice;
  readonly active: TimelinePartSlice;
  readonly pending: TimelinePartSlice;
  readonly blocked: TimelinePartSlice;
}

export interface TimelineMeasure {
  readonly progress: number;
  readonly status: TimelineTaskStatus;
  readonly totalLeaves: number;
  readonly parts: TimelineParts;
}

interface MutableParts {
  done: { fraction: number; leaves: number; titles: string[] };
  active: { fraction: number; leaves: number; titles: string[] };
  pending: { fraction: number; leaves: number; titles: string[] };
  blocked: { fraction: number; leaves: number; titles: string[] };
}

function emptyParts(): MutableParts {
  return {
    done: { fraction: 0, leaves: 0, titles: [] },
    active: { fraction: 0, leaves: 0, titles: [] },
    pending: { fraction: 0, leaves: 0, titles: [] },
    blocked: { fraction: 0, leaves: 0, titles: [] },
  };
}

function remainderBucket(status: TimelineTaskStatus): "active" | "pending" | "blocked" {
  if (status === "active") return "active";
  if (status === "blocked") return "blocked";
  return "pending";
}

function safeTimeShare(raw: number | undefined): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.max(0.001, raw)
    : 1;
}

function deriveCompositeStatus(children: readonly TimelineTaskStatus[]): TimelineTaskStatus {
  if (children.length === 0) return "pending";
  if (children.every((s) => s === "done")) return "done";
  if (children.some((s) => s === "blocked")) return "blocked";
  if (children.some((s) => s === "active") || children.some((s) => s === "done")) return "active";
  if (children.every((s) => s === "paused")) return "paused";
  return "pending";
}

export function measureAll(tasks: readonly TimelineTaskInput[]): Map<string | null, TimelineMeasure> {
  const byParent = new Map<string | null, TimelineTaskInput[]>();
  for (const task of tasks) {
    if (task.status === "retired") continue;
    const key = task.parent ?? null;
    const list = byParent.get(key) ?? [];
    list.push(task);
    byParent.set(key, list);
  }

  const out = new Map<string | null, TimelineMeasure>();
  const visiting = new Set<string>();

  function measureNode(nodeId: string | null, selfTask?: TimelineTaskInput): TimelineMeasure {
    const children = byParent.get(nodeId) ?? [];
    if (children.length === 0) {
      const parts = emptyParts();
      if (!selfTask) {
        return { progress: 0, status: "pending", totalLeaves: 0, parts };
      }
      const doneTuple = selfTask.done ?? [selfTask.status === "done" ? 1 : 0, 1];
      const rawNum = Number(doneTuple[0]);
      const rawDen = Number(doneTuple[1]);
      const safeNum = Number.isFinite(rawNum) ? Math.max(0, rawNum) : 0;
      const denom = Number.isFinite(rawDen) && rawDen > 0 ? rawDen : 1;
      const progress =
        selfTask.status === "done"
          ? 1
          : Math.max(0, Math.min(1, safeNum / denom));
      const rem = Math.max(0, 1 - progress);
      if (progress > 0) {
        parts.done.fraction = progress;
        if (progress >= 1) {
          parts.done.leaves = 1;
          parts.done.titles.push(selfTask.title);
        }
      }
      if (rem > 0) {
        const bucket = remainderBucket(selfTask.status);
        parts[bucket].fraction = rem;
        parts[bucket].leaves = 1;
        parts[bucket].titles.push(selfTask.title);
      }
      return {
        progress,
        status: selfTask.status,
        totalLeaves: 1,
        parts,
      };
    }

    const totalShare = children.reduce((acc, c) => acc + safeTimeShare(c.timeShare), 0);
    const parts = emptyParts();
    let progress = 0;
    let totalLeaves = 0;
    const childStatuses: TimelineTaskStatus[] = [];

    for (const child of children) {
      if (visiting.has(child.id)) continue; // cycle guard
      visiting.add(child.id);
      const childMeasure = measureNode(child.id, child);
      visiting.delete(child.id);
      out.set(child.id, childMeasure);

      const weight = safeTimeShare(child.timeShare) / totalShare;
      progress += childMeasure.progress * weight;
      totalLeaves += childMeasure.totalLeaves;
      childStatuses.push(childMeasure.status);

      for (const k of ["done", "active", "pending", "blocked"] as const) {
        parts[k].fraction += childMeasure.parts[k].fraction * weight;
        parts[k].leaves += childMeasure.parts[k].leaves;
        parts[k].titles.push(...childMeasure.parts[k].titles);
      }
    }

    return {
      progress: Math.max(0, Math.min(1, progress)),
      status: deriveCompositeStatus(childStatuses),
      totalLeaves,
      parts,
    };
  }

  const root = measureNode(null);
  out.set(null, root);
  return out;
}

/**
 * Combine multiple independent root measures (for example, several DSH timeline trees
 * attached to one session) into the single `TimelineMeasure` shape stored on
 * `sf_sessions.timeline_summary_json`. Leaf counts and titles are summed; progress and
 * bucket fractions are weighted by each tree's leaf count so summaries stay compatible
 * with `computeHonestProgress`.
 */
export function aggregateTimelineMeasures(
  measures: ReadonlyArray<TimelineMeasure | null | undefined>,
): TimelineMeasure {
  const valid = measures.filter(
    (m): m is TimelineMeasure =>
      m !== null
      && m !== undefined
      && Number.isFinite(m.totalLeaves)
      && m.totalLeaves > 0
      && typeof m.progress === "number"
      && m.parts !== null
      && typeof m.parts === "object",
  );
  const parts: Record<"done" | "active" | "pending" | "blocked", { fraction: number; leaves: number; titles: string[] }> = {
    done: { fraction: 0, leaves: 0, titles: [] },
    active: { fraction: 0, leaves: 0, titles: [] },
    pending: { fraction: 0, leaves: 0, titles: [] },
    blocked: { fraction: 0, leaves: 0, titles: [] },
  };
  if (valid.length === 0) {
    return { progress: 0, status: "pending", totalLeaves: 0, parts };
  }

  const totalLeaves = valid.reduce((sum, m) => sum + m.totalLeaves, 0);
  let progress = 0;
  for (const m of valid) {
    const weight = m.totalLeaves / totalLeaves;
    progress += Math.max(0, Math.min(1, m.progress)) * weight;
    for (const key of ["done", "active", "pending", "blocked"] as const) {
      const slice = m.parts[key];
      if (!slice || typeof slice !== "object") continue;
      parts[key].fraction += Math.max(0, Number.isFinite(slice.fraction) ? slice.fraction : 0) * weight;
      parts[key].leaves += Number.isFinite(slice.leaves) ? Math.max(0, slice.leaves) : 0;
      if (Array.isArray(slice.titles)) parts[key].titles.push(...slice.titles);
    }
  }

  const statuses = valid.map((m) => m.status);
  const status: TimelineTaskStatus = statuses.every((s) => s === "done")
    ? "done"
    : statuses.some((s) => s === "blocked")
      ? "blocked"
      : statuses.some((s) => s === "active" || s === "done")
        ? "active"
        : statuses.every((s) => s === "paused")
          ? "paused"
          : "pending";
  return {
    progress: Math.max(0, Math.min(1, progress)),
    status,
    totalLeaves,
    parts,
  };
}
