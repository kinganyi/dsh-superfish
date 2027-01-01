/**
 * Shared onboarding native-directory picker helper.
 *
 * Extracted from the memory-intake picker pattern (`onboarding-phase1-memory.ts`, left untouched):
 *  - official DSH `directoryPicker` / `directoryPickerController` native `pick(signal)` only;
 *  - opaque handle granted through the canonical host `directoryGrants` shared with memory;
 *  - returns only `{ handle, name }` (basename) or `{ cancelled: true }` — never an absolute path;
 *  - raw path keys in body or query are rejected on key presence (`path: ""` / `rootPath: null` too).
 */
import { basename } from "node:path";
import type { HostContextLike } from "../host-ctx.ts";
import type { RouteContext } from "../route-helpers.ts";
import {
  getOrCreateOnboardingPhase1DirectoryGrants,
  type DirectoryGrantsLike,
} from "./onboarding-phase1-memory.ts";

export type { DirectoryGrantsLike } from "./onboarding-phase1-memory.ts";

export const RAW_PATH_KEYS = [
  "path",
  "directoryPath",
  "absolutePath",
  "rootPath",
  "selectedPath",
  "localPath",
  "folderPath",
  "dir",
] as const;

export function hasRawPathField(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  return RAW_PATH_KEYS.some((key) => key in record);
}

export function hasRawPathQuery(sp: URLSearchParams | undefined): boolean {
  if (!sp) return false;
  return RAW_PATH_KEYS.some((key) => sp.get(key) !== null);
}

interface PickerCapabilityLike {
  readonly kind?: unknown;
  pick?(signal: AbortSignal): Promise<string | null>;
}

export function readHostPicker(ctx: HostContextLike | undefined): unknown {
  if (!ctx || typeof ctx !== "object") return null;
  let picker: unknown;
  try {
    if (typeof ctx.get === "function") picker = ctx.get("directoryPicker");
  } catch {
    picker = undefined;
  }
  if (picker === undefined || picker === null) picker = (ctx as Record<string, unknown>)["directoryPicker"];
  if (picker === undefined || picker === null) {
    try {
      if (typeof ctx.get === "function") picker = ctx.get("directoryPickerController");
    } catch {
      picker = undefined;
    }
    if (picker === undefined || picker === null) picker = (ctx as Record<string, unknown>)["directoryPickerController"];
  }
  return picker ?? null;
}

function capabilityOf(picker: unknown): PickerCapabilityLike | null {
  if (!picker || typeof picker !== "object") return null;
  const p = picker as { capability?: () => unknown; pick?: (signal: AbortSignal) => Promise<string | null> };
  if (typeof p.capability === "function") {
    try {
      const cap = p.capability();
      if (cap && typeof cap === "object") return cap as PickerCapabilityLike;
    } catch {
      return null;
    }
  }
  if (typeof p.pick === "function") {
    return { kind: "native", pick: (signal: AbortSignal) => p.pick!(signal) };
  }
  return null;
}

const PICK_LOCK_KEY = Symbol.for("superfish.onboarding.directoryPicker.sharedLock.v1");

function sharedPickLock(): { picking: boolean } {
  const holder = globalThis as unknown as Record<symbol, { picking: boolean } | undefined>;
  if (!holder[PICK_LOCK_KEY]) holder[PICK_LOCK_KEY] = { picking: false };
  return holder[PICK_LOCK_KEY]!;
}

export function resolveCanonicalDirectoryGrants(
  controlDb: object | null | undefined,
  dataDir: string | null | undefined,
  grants: DirectoryGrantsLike | null | undefined,
): DirectoryGrantsLike | null {
  if (!grants || typeof grants.grant !== "function" || !grants.handles) return null;
  return controlDb ? getOrCreateOnboardingPhase1DirectoryGrants(controlDb, grants, dataDir) : grants;
}

function sendError(rctx: RouteContext, status: number, code: string, message: string): true {
  rctx.sendJson(status, false, null, { code, message });
  return true;
}

export interface HandleDirectoryPickOptions {
  readonly directoryGrants?: DirectoryGrantsLike | null;
  readonly fallbackName?: string;
}

/**
 * Handle `POST <prefix>/directory/pick`. Caller must have already verified owner and path match.
 * Reuses the exact same canonical grant table as memory intake so handles are interchangeable.
 */
export async function handleOnboardingDirectoryPick(
  rctx: RouteContext,
  options: HandleDirectoryPickOptions = {},
): Promise<boolean> {
  if (rctx.method !== "POST") {
    return sendError(rctx, 405, "METHOD_NOT_ALLOWED", "该接口只支持提交选择请求。");
  }
  if (hasRawPathQuery(rctx.sp)) {
    return sendError(rctx, 400, "RAW_PATH_NOT_ACCEPTED", "不接受直接提交本地路径，请先通过系统文件夹选择器授权。");
  }
  const parsed = await rctx.readJsonBodyOrReply();
  if (!parsed) return true;
  if (hasRawPathField(parsed.body)) {
    return sendError(rctx, 400, "RAW_PATH_NOT_ACCEPTED", "不接受直接提交本地路径，请使用系统文件夹选择器。");
  }

  const lock = sharedPickLock();
  if (lock.picking) {
    return sendError(rctx, 409, "DIRECTORY_PICK_IN_PROGRESS", "系统文件夹选择窗口已打开，请先完成或取消选择。");
  }

  const deps = rctx.deps;
  const picker = readHostPicker(deps.ctx);
  const cap = capabilityOf(picker);
  if (!cap || cap.kind !== "native" || typeof cap.pick !== "function") {
    return sendError(rctx, 503, "DIRECTORY_PICKER_UNAVAILABLE", "当前环境没有可用的系统文件夹选择器，无法选择本地文件夹。");
  }
  const candidateGrants = options.directoryGrants ?? deps.directoryGrants ?? null;
  const sharedGrants = resolveCanonicalDirectoryGrants(deps.controlDb, deps.dataDir, candidateGrants);
  if (!sharedGrants) {
    return sendError(rctx, 503, "DIRECTORY_GRANTS_UNAVAILABLE", "目录授权组件尚未接入，暂时无法选择文件夹。");
  }

  lock.picking = true;
  const controller = new AbortController();
  let clientGone = false;
  const onClose = (): void => {
    clientGone = true;
    try { controller.abort(); } catch { /* already aborted */ }
  };
  const res = (rctx.res ?? null) as unknown as {
    once?: (event: string, fn: () => void) => void;
    off?: (event: string, fn: () => void) => void;
    writableEnded?: boolean;
  } | null;

  try {
    if (res && typeof res.once === "function") res.once("close", onClose);
    let picked: unknown;
    try {
      picked = await cap.pick(controller.signal);
    } catch {
      if (clientGone || controller.signal.aborted) {
        try {
          if (res && !res.writableEnded && typeof (res as { end?: () => void }).end === "function") {
            (res as unknown as { end: () => void }).end();
          }
        } catch { /* connection already gone */ }
        return true;
      }
      return sendError(rctx, 502, "DIRECTORY_PICK_FAILED", "系统文件夹选择没有完成，请重试。");
    }
    if (picked === null || picked === undefined) {
      rctx.sendJson(200, true, { cancelled: true }, null);
      return true;
    }
    if (typeof picked !== "string" || !picked.trim()) {
      return sendError(rctx, 502, "DIRECTORY_PICK_FAILED", "系统文件夹选择没有返回有效结果，请重试。");
    }
    let handle = "";
    try {
      handle = sharedGrants.grant(picked);
    } catch {
      return sendError(rctx, 400, "DIRECTORY_NOT_AVAILABLE", "所选文件夹不可用，请重新选择。");
    }
    if (!handle) {
      return sendError(rctx, 400, "DIRECTORY_NOT_AVAILABLE", "所选文件夹不可用，请重新选择。");
    }
    rctx.sendJson(200, true, { handle, name: basename(picked) || options.fallbackName || "资料夹" }, null);
    return true;
  } finally {
    if (res && typeof res.off === "function") {
      try { res.off("close", onClose); } catch { /* ignore */ }
    }
    lock.picking = false;
  }
}
