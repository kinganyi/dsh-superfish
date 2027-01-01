export function errorMessage(reason: unknown, fallback = ""): string {
  return reason instanceof Error && reason.message ? reason.message : fallback;
}

/** Only show short Chinese business errors, never URLs, technical identifiers or stack traces. */
export function userFacingFailure(reason: unknown, fallback: string): string {
  const cleaned = errorMessage(reason).replace(/^请求失败：/, "").trim();
  return /[\u4e00-\u9fff]/.test(cleaned) && !/sessionUid|owner|\u60a8|https?:|[\r\n]/i.test(cleaned)
    ? `${fallback}：${cleaned.slice(0, 160)}` : fallback;
}
