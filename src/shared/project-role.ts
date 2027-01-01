/**
 * Single source of truth for the three project roles (`pm` / `leader` / `worker`),
 * their runtime validation and the standard Chinese labels.
 *
 * Pure TypeScript with zero Node / framework dependencies: safe for the browser
 * bundle as well as the domain, app, host and storage layers.
 */

export const PROJECT_ROLES = ["pm", "leader", "worker"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];
/** Back-compat name for the same authoritative tuple. */
export const PROJECT_MEMBER_ROLES = PROJECT_ROLES;

/** Back-compat alias for the same union (kept for existing importers). */
export type ProjectMemberRole = ProjectRole;

export type ProjectRolePreset = "super-agent-pm" | "standard";

/** Standard short Chinese labels. */
export const PROJECT_ROLE_LABELS: Readonly<Record<ProjectRole, string>> = Object.freeze({
  pm: "项目经理",
  leader: "工作线负责人",
  worker: "执行成员",
});

export const PROJECT_ROLE_PRESETS: Readonly<Record<ProjectRole, ProjectRolePreset>> = Object.freeze({
  pm: "super-agent-pm",
  leader: "super-agent-pm",
  worker: "standard",
});

/** Strict three-value membership test (exact string match, no trimming/coercion). */
export function isProjectRole(value: unknown): value is ProjectRole {
  return value === "pm" || value === "leader" || value === "worker";
}

/** Alias kept for call sites that used the longer historical name. */
export function isProjectMemberRole(value: unknown): value is ProjectRole {
  return isProjectRole(value);
}

export function defaultPresetForProjectRole(role: ProjectRole): ProjectRolePreset {
  // Preserve the historical runtime fallback: anything that is not `worker` maps to the PM preset.
  return role === "worker" ? "standard" : "super-agent-pm";
}

/** Standard short Chinese label; unknown roles return the given fallback (default ""). */
export function roleLabelZh(role: unknown, fallback = ""): string {
  return isProjectRole(role) ? PROJECT_ROLE_LABELS[role] : fallback;
}

/** `项目经理（pm）` style label used by prompts; unknown roles return the given fallback. */
export function roleLabelWithCodeZh(role: unknown, fallback = ""): string {
  return isProjectRole(role) ? `${PROJECT_ROLE_LABELS[role]}（${role}）` : fallback;
}
