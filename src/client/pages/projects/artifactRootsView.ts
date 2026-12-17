/**
 * Pure view helpers for the「成果区目录」drawer tab.
 * Default evidence workspaces are each project session's own cwd (deduped);
 * `artifactRoots` are optional extra Owner-bound directories.
 */
import type { ProjectRootDto } from "../../api.ts";

export interface ArtifactRootRow {
  readonly root: ProjectRootDto;
  /** True when the same directory is already a project session workspace. */
  readonly sameAsSessionWorkspace: boolean;
}

function pathKey(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/\/+$/g, "").toLowerCase();
}

/** Distinct non-empty session cwd values, preserving first-seen order. */
export function defaultSessionWorkspaces(
  sessions: readonly { readonly cwd?: string | null }[] | undefined | null,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const session of sessions ?? []) {
    const cwd = (session.cwd ?? "").trim();
    if (!cwd) continue;
    const key = pathKey(cwd);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(cwd);
  }
  return out;
}

/** Deduped extra artifact roots, flagging ones that point at a session workspace. */
export function artifactRootRows(
  roots: readonly ProjectRootDto[] | undefined | null,
  sessions: readonly { readonly cwd?: string | null }[] | undefined | null,
): ArtifactRootRow[] {
  const workspaceKeys = new Set(defaultSessionWorkspaces(sessions).map(pathKey));
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  const rows: ArtifactRootRow[] = [];
  for (const root of roots ?? []) {
    const key = pathKey(root.path);
    if (seenIds.has(root.rootId) || (key && seenPaths.has(key))) continue;
    seenIds.add(root.rootId);
    if (key) seenPaths.add(key);
    rows.push({ root, sameAsSessionWorkspace: key !== "" && workspaceKeys.has(key) });
  }
  return rows;
}
