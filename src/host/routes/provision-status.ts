/** Project creation and governance expose different contracts for two role errors. */
export function projectProvisionStatus(code: string): number {
  switch (code) {
    case "SESSION_CONTROLLER_UNAVAILABLE":
    case "DISPATCHER_UNAVAILABLE":
      return 503;
    case "SESSION_ALREADY_BOUND":
    case "ROLE_SLOT_CONFLICT":
      return 409;
    case "BOT_NOT_FOUND":
    case "SESSION_NOT_FOUND":
    case "STREAM_NOT_FOUND":
    case "PROJECT_NOT_FOUND":
      return 404;
    case "SESSION_CREATE_FAILED":
    case "ROLE_ASSIGN_FAILED":
      return 502;
    default:
      return 400;
  }
}

export function governanceProvisionStatus(code: string): number {
  if (code === "MEMBERSHIP_NOT_FOUND") return 404;
  if (code === "BIND_FAILED") return 502;
  return projectProvisionStatus(code);
}
