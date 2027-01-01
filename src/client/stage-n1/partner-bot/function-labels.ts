const FUNCTION_STATUS: Record<string, string> = {
  draft: "草稿",
  review: "待审",
  published: "已发布",
  blocked: "熔断受阻",
  deprecated: "已停用",
  retired: "已退役",
};

const REVISION_STATUS: Record<string, string> = {
  draft: "草稿",
  proposed: "待审",
  admitted: "已受理",
  published: "已发布",
  superseded: "已取代",
  rolled_back: "已回滚",
  rejected: "已驳回",
  withdrawn: "已撤回",
};

export function functionStatusLabel(status: string): string {
  return FUNCTION_STATUS[status] ?? (status || "状态未知");
}

export function revisionStatusLabel(status: string | null): string {
  return status ? (REVISION_STATUS[status] ?? status) : "版本状态未知";
}
