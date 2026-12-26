/** Q13: source -> downstream, as exposed by getDirectEdges. Neighbours by
 * similarity, shared provenance, scope, or disagreement are not derivatives. */
export const DEPENDENCY_RELATIONS = ["derived_from", "caused_by", "part_of"] as const;

export function downstreamClosure(root: string, children: (id: string) => Iterable<string>): Set<string> {
  const seen = new Set([root]);
  // Set iteration includes later insertions. Each vertex is expanded once, even in cycles.
  for (const parent of seen) {
    for (const child of children(parent)) seen.add(child);
  }
  return seen;
}

const memoryKinds = new Set(["memory", "memory_entry", "mem_entry", "mem_entries", "mem"]);

/** Compare identities, not substrings of serialized JSON (e.g. mem_1 vs mem_10). */
export function memorySourceIds(refs: unknown): string[] {
  const ids: string[] = [];
  function add(value: unknown): void {
    if (typeof value !== "string") return;
    const raw = value.trim();
    const match = /^(?:memory|memory_entry|mem_entry|mem_entries|mem):(?:\/\/)?(.+)$/.exec(raw);
    if (raw) ids.push(match?.[1] ?? raw);
  }
  for (const item of Array.isArray(refs) ? refs : [refs]) {
    if (typeof item === "string") { add(item); continue; }
    if (!item || typeof item !== "object") continue;
    const ref = item as Record<string, unknown>;
    const kind = ref.kind ?? ref.type ?? ref.refKind ?? ref.ref_kind;
    if (kind != null && !memoryKinds.has(String(kind))) continue;
    for (const key of ["id", "entryId", "entry_id", "memoryId", "memory_id", "pointer", "ref", "refKey", "ref_key"]) {
      add(ref[key]);
    }
  }
  return ids;
}
