/**
 * Canonical Host Session Identity, Subagent Detection & Archive Helpers (`src/app/host-session-identity.ts`).
 *
 * Layer 3 shared primitives used by both `src/app/*` and `src/host/*` (strict unidirectional layering):
 *  - `detectSubagentFromHostRecord`: exhaustive 4-source `origin` (`subagent` | `side`, case-insensitive)
 *    + 4-source `delegationDepth > 0` check (also inspects wrapped `agent` objects).
 *  - `isSubagentExecContext`: tool execution context guard delegating directly to `detectSubagentFromHostRecord`.
 *  - `extractHostSessionId`: unified host session ID extraction across AssembleContext, tool exec,
 *    session lifecycle records, agent records, and disposed payloads.
 *  - `hostRecordMatchesSessionId`: checks whether any session ID slot on a host record matches `hostSessionId`.
 *  - `readArchivedSessionSet`: safely reads archived session IDs from a `workspaceRegistry`-like object.
 */

export interface SubagentDetectionResult {
  readonly isSubagent: boolean;
  readonly origin: string | null;
}

export interface WorkspaceRegistryArchivedLike {
  readonly archivedSessionIds?: readonly unknown[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function readTrimmedNonEmpty(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

/**
 * Detects whether a DSH host record (session, session list item, live agent, or tool exec context)
 * represents a delegated subagent or side session.
 *
 * Inspects all four canonical origin/depth slots (`obj`, `obj.header`, `obj.session`, `obj.session.header`)
 * with case-insensitive `subagent | side` matching and `delegationDepth > 0`, and recurses into
 * wrapped `obj.agent` records when present.
 */
export function detectSubagentFromHostRecord(rec: unknown): SubagentDetectionResult {
  const obj = asRecord(rec);
  if (!obj) {
    return { isSubagent: false, origin: null };
  }

  const session = asRecord(obj.session);
  const header = asRecord(obj.header);
  const sessionHeader = session ? asRecord(session.header) : null;

  let resolvedOrigin: string | null = null;
  const originCandidates = [
    obj.origin,
    header?.origin,
    session?.origin,
    sessionHeader?.origin,
  ];
  for (const cand of originCandidates) {
    const clean = readTrimmedNonEmpty(cand);
    if (clean) {
      const norm = clean.toLowerCase();
      if (resolvedOrigin === null) resolvedOrigin = norm;
      if (norm === "subagent" || norm === "side") {
        return { isSubagent: true, origin: norm };
      }
    }
  }

  const depthCandidates = [
    obj.delegationDepth,
    header?.delegationDepth,
    session?.delegationDepth,
    sessionHeader?.delegationDepth,
  ];
  for (const depth of depthCandidates) {
    if (typeof depth === "number" && Number.isFinite(depth) && depth > 0) {
      return { isSubagent: true, origin: resolvedOrigin ?? "subagent" };
    }
  }

  const agent = asRecord(obj.agent);
  if (agent && agent !== obj) {
    const nested = detectSubagentFromHostRecord(agent);
    if (nested.isSubagent) return nested;
    if (resolvedOrigin === null && nested.origin !== null) {
      resolvedOrigin = nested.origin;
    }
  }

  return { isSubagent: false, origin: resolvedOrigin };
}

/**
 * Returns true if a tool execution context belongs to a subagent or side session.
 */
export function isSubagentExecContext(exec: unknown): boolean {
  return detectSubagentFromHostRecord(exec).isSubagent;
}

/**
 * Extracts a canonical trimmed host session ID from any DSH host wrapper:
 * raw string, `AssembleContext`, `AgentLike`, `DshSessionLike`, `UserQuestionRequestLike`,
 * `DshToolExecContextLike`, or `agent/disposed` / `session/disposed` payload.
 */
export function extractHostSessionId(input: unknown): string | null {
  const directStr = readTrimmedNonEmpty(input);
  if (directStr) return directStr;

  const obj = asRecord(input);
  if (!obj) return null;

  const ownId = readTrimmedNonEmpty(obj.id);
  const ownSessionId = readTrimmedNonEmpty(obj.sessionId);

  // Preserve `AssembleContext` priority (`session.id` before `agent.id`) when there is no own id/sessionId
  if (!ownId && !ownSessionId && obj.session !== undefined && obj.session !== null && obj.session !== obj) {
    const fromSession = extractHostSessionId(obj.session);
    if (fromSession) return fromSession;
  }

  // Wrapper payloads carrying an `agent` (e.g., user-questions/request, agent/disposed, tool exec)
  if (obj.agent !== undefined && obj.agent !== null && obj.agent !== obj) {
    const fromAgent = extractHostSessionId(obj.agent);
    if (fromAgent) return fromAgent;
  }

  if (ownId) return ownId;
  if (ownSessionId) return ownSessionId;

  const header = asRecord(obj.header);
  const headerId = readTrimmedNonEmpty(header?.id);
  if (headerId) return headerId;

  if (obj.session !== undefined && obj.session !== null && obj.session !== obj) {
    const fromSession = extractHostSessionId(obj.session);
    if (fromSession) return fromSession;
  }

  return null;
}

/**
 * Returns true if any canonical session identifier slot on `rec` matches `hostSessionId`.
 */
export function hostRecordMatchesSessionId(rec: unknown, hostSessionId: string): boolean {
  const obj = asRecord(rec);
  if (!obj) return false;
  const session = asRecord(obj.session);
  const header = asRecord(obj.header);
  const sessionHeader = session ? asRecord(session.header) : null;
  const ids = [
    obj.sessionId,
    obj.id,
    header?.id,
    session?.sessionId,
    session?.id,
    sessionHeader?.id,
  ];
  return ids.some((id) => typeof id === "string" && id.trim() === hostSessionId);
}

/**
 * Safely snapshots `workspaceRegistry.archivedSessionIds` into a `ReadonlySet<string>`.
 */
export function readArchivedSessionSet(
  workspaceRegistry: WorkspaceRegistryArchivedLike | null | undefined,
): ReadonlySet<string> {
  try {
    if (!workspaceRegistry || !Array.isArray(workspaceRegistry.archivedSessionIds)) {
      return new Set();
    }
    return new Set(workspaceRegistry.archivedSessionIds.map((id) => String(id)));
  } catch {
    return new Set();
  }
}
