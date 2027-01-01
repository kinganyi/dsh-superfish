export function isAbortSignalLike(value: unknown): value is AbortSignal {
  if (typeof value !== "object" || value === null) return false;
  const signal = value as Partial<AbortSignal>;
  return typeof signal.aborted === "boolean"
    && typeof signal.addEventListener === "function"
    && typeof signal.removeEventListener === "function";
}

export function effectiveSignal(ambient: AbortSignal | undefined, call: AbortSignal | undefined): AbortSignal {
  if (ambient && call && ambient !== call) {
    // Runtimes without any() keep the call signal unless the ambient signal already aborted.
    return typeof AbortSignal.any === "function"
      ? AbortSignal.any([ambient, call])
      : ambient.aborted ? ambient : call;
  }
  return call ?? ambient ?? new AbortController().signal;
}
