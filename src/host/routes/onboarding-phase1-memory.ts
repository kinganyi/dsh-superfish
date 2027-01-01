/**
 * Onboarding phase-1 "memory intake" routes.
 *
 * Real mount: registered in `DOMAIN_ROUTES` of `src/host/panel-routes.ts` and served at
 * `/superfish/api/onboarding/phase1/memory/*` — that is OUTSIDE the `/v3` prefix (the `/v3`
 * sample dispatcher in panel-routes runs before DOMAIN_ROUTES and would swallow a `/v3` path).
 * Do NOT register these handlers under the `/v3` branch. The matcher below still tolerates a
 * `/v3`-prefixed subpath only for standalone direct invocation (`normalizeSubpath`).
 *
 * The handler is self-contained and takes the host directory grants by injection:
 *   const memoryRoute = createOnboardingPhase1MemoryRoute({ directoryGrants });
 * `panel-routes.ts` calls `tryHandleOnboardingPhase1MemoryRoute(rctx)` from DOMAIN_ROUTES.
 *
 * Directory authority:
 *  - `POST .../directory/pick` opens the official DSH native directory picker
 *    (`ctx.directoryPicker.capability()` with `kind === "native"`, or the controller's `pick`)
 *    and grants the opaque handle through the injected `directoryGrants.grant(path)`.
 *  - The absolute path is NEVER returned to the browser and raw-path fields in any request
 *    body/query are rejected (key presence alone, including `""` / `null`) on EVERY endpoint;
 *    preview/start only ever accept the opaque handle.
 *  - Non-native environments (browse-only / no picker) answer `DIRECTORY_PICKER_UNAVAILABLE`.
 */
import { basename, resolve } from "node:path";
import type { HostContextLike } from "../host-ctx.ts";
import {
  readVerifiedOwnerContext,
  type PanelRouteDeps,
  type RouteContext,
} from "../route-helpers.ts";
import type { DirectoryHandles } from "../../app/onboarding/ingest-directory.ts";
import { OnboardingError } from "../../app/onboarding/scan-service.ts";
import { FIRST_RUN_GATE_EXPLICIT_TRIGGERS } from "../../app/onboarding/first-run-gate/index.ts";
import {
  MemoryIntakeService,
  sanitizePublicErrorMessage,
  type MemoryIntakeModelPort,
  type MemoryIntakePickResult,
} from "../../app/onboarding/memory-intake/index.ts";
import { sample3Attribution } from "./sample3-attribution.ts";

const BASE = "/onboarding/phase1/memory";
const RAW_PATH_KEYS = ["path", "directoryPath", "absolutePath", "rootPath", "selectedPath", "localPath", "folderPath", "dir"] as const;

export interface DirectoryGrantsLike {
  readonly handles: DirectoryHandles;
  grant(selectedPath: string): string;
  revoke?(name: string): unknown;
  clear?(): unknown;
}

export interface OnboardingPhase1MemoryRouteOptions {
  /** Host-created `createDirectoryGrants()` instance. Falls back to `rctx.deps.directoryGrants` when omitted. */
  readonly directoryGrants?: DirectoryGrantsLike;
  readonly now?: () => string;
  readonly autoStart?: boolean;
  readonly pollMs?: number;
  readonly modelPort?: MemoryIntakeModelPort | null;
}

interface PickerCapabilityLike {
  readonly kind?: unknown;
  pick?(signal: AbortSignal): Promise<string | null>;
}

interface PanelDepsWithGrants extends PanelRouteDeps {
  readonly directoryGrants?: DirectoryGrantsLike;
}

function normalizeSubpath(raw: string): string {
  let p = (raw || "/").replace(/\/+$/, "") || "/";
  if (p === "/v3") p = "/";
  else if (p.startsWith("/v3/")) p = p.slice(3);
  return p;
}

function sendOk(rctx: RouteContext, data: unknown): void {
  rctx.sendJson(200, true, data, null);
}

function sendError(rctx: RouteContext, status: number, code: string, message: string): void {
  rctx.sendJson(status, false, null, { code, message });
}

function hasRawPathField(body: Record<string, unknown>): boolean {
  if (!body || typeof body !== "object") return false;
  // Reject by key presence alone: `{ path: "" }` / `{ directoryPath: null }` are still raw-path attempts.
  return RAW_PATH_KEYS.some((k) => k in body);
}

function hasRawPathQuery(sp: URLSearchParams): boolean {
  return RAW_PATH_KEYS.some((k) => sp.get(k) !== null);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const FIRST_RUN_GATE_RESUME_FAILED_MESSAGE = "首启后台恢复未完成，请稍后重试。";

/**
 * Only the explicit `/runs/start` action may release a pending first-run gate before the
 * service starts a new run. Preview / picker / pause / resume / confirm / GET never call it,
 * and a false reading (legacy / already released) never calls `allowExplicit`.
 */
async function releaseFirstRunGateIfPending(rctx: RouteContext): Promise<void> {
  const gate = rctx.deps.firstRunGate;
  if (!gate || typeof gate.readPending !== "function" || typeof gate.allowExplicit !== "function") return;
  let pending: unknown;
  try {
    pending = gate.readPending();
  } catch {
    throw new OnboardingError("FIRST_RUN_GATE_RESUME_FAILED", FIRST_RUN_GATE_RESUME_FAILED_MESSAGE, 500);
  }
  if (pending !== true) return;
  let outcome: unknown;
  try {
    outcome = await gate.allowExplicit(FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask);
  } catch {
    throw new OnboardingError("FIRST_RUN_GATE_RESUME_FAILED", FIRST_RUN_GATE_RESUME_FAILED_MESSAGE, 500);
  }
  if (
    outcome === null
    || typeof outcome !== "object"
    || (outcome as { readonly pending?: unknown }).pending !== false
    || typeof (outcome as { readonly changed?: unknown }).changed !== "boolean"
  ) {
    throw new OnboardingError("FIRST_RUN_GATE_RESUME_FAILED", FIRST_RUN_GATE_RESUME_FAILED_MESSAGE, 500);
  }
}

/**
 * Lazily resolve the official DSH directory picker from the host context.
 * `ctx.get("directoryPicker")` is the Cordis service accessor; the property fallback
 * covers lightweight hosts/tests. Never throws.
 */
function readHostPicker(ctx: HostContextLike | undefined): unknown {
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
    // DSH `directoryPickerController.pick(signal)` — the controller only serves the native capability.
    return { kind: "native", pick: (signal: AbortSignal) => p.pick!(signal) };
  }
  return null;
}

const MEMORY_SERVICE_REGISTRY_KEY = Symbol.for("superfish.onboarding.phase1.memory.services.v1");
type MemoryServiceRegistry = WeakMap<object, Map<DirectoryHandles, MemoryIntakeService>>;
const MEMORY_DIRECTORY_GRANTS_REGISTRY_KEY = Symbol.for("superfish.onboarding.phase1.memory.directoryGrants.v1");
type MemoryDirectoryGrantsRegistry = WeakMap<object, DirectoryGrantsLike>;
const MEMORY_DIRECTORY_GRANTS_BY_DATA_DIR_KEY = Symbol.for("superfish.onboarding.phase1.memory.directoryGrants.byDataDir.v1");
type MemoryDirectoryGrantsByDataDir = Map<string, DirectoryGrantsLike>;

/**
 * Process-global registry of MemoryIntakeService instances keyed by (controlDb, handles).
 * A module HMR / re-import creates a new route factory closure; keeping the cache on a
 * `Symbol.for(...)` global lets the new handler reuse the live instance instead of building a
 * second service that would re-scan running `mi_*` rows and double-run the same run.
 */
function memoryServiceRegistry(): MemoryServiceRegistry {
  const holder = globalThis as unknown as Record<symbol, MemoryServiceRegistry | undefined>;
  let registry = holder[MEMORY_SERVICE_REGISTRY_KEY];
  if (!registry) {
    registry = new WeakMap<object, Map<DirectoryHandles, MemoryIntakeService>>();
    holder[MEMORY_SERVICE_REGISTRY_KEY] = registry;
  }
  return registry;
}

function memoryDirectoryGrantsRegistry(): MemoryDirectoryGrantsRegistry {
  const holder = globalThis as unknown as Record<symbol, MemoryDirectoryGrantsRegistry | undefined>;
  let registry = holder[MEMORY_DIRECTORY_GRANTS_REGISTRY_KEY];
  if (!registry) {
    registry = new WeakMap<object, DirectoryGrantsLike>();
    holder[MEMORY_DIRECTORY_GRANTS_REGISTRY_KEY] = registry;
  }
  return registry;
}

/**
 * Process-global canonical directory grants keyed by resolved `dataDir`. A complete Cordis HMR
 * `bootRuntime` rebuild creates a new `controlDb` object AND a new empty `createDirectoryGrants()`;
 * keeping the canonical grants under the dataDir lets the next runtime keep using native handles
 * that were already authorized in this process (never by trusting the stored path string).
 */
function memoryDirectoryGrantsByDataDirRegistry(): MemoryDirectoryGrantsByDataDir {
  const holder = globalThis as unknown as Record<symbol, MemoryDirectoryGrantsByDataDir | undefined>;
  let registry = holder[MEMORY_DIRECTORY_GRANTS_BY_DATA_DIR_KEY];
  if (!registry) {
    registry = new Map<string, DirectoryGrantsLike>();
    holder[MEMORY_DIRECTORY_GRANTS_BY_DATA_DIR_KEY] = registry;
  }
  return registry;
}

/**
 * Keep the first host directory-grant object for each live control DB. Cordis HMR constructs a
 * fresh `createDirectoryGrants()` on every apply; canonicalizing it here preserves both the
 * authorized handles and the service-cache key without changing the shared host assembly.
 * When `dataDir` is supplied, the canonical grants are keyed by resolved dataDir so they survive
 * a full `bootRuntime` rebuild (new controlDb object); without it the legacy controlDb WeakMap
 * behavior is unchanged.
 */
export function getOrCreateOnboardingPhase1DirectoryGrants(
  controlDb: object,
  candidate: DirectoryGrantsLike,
  dataDir?: string | null,
): DirectoryGrantsLike {
  const scopeKey = typeof dataDir === "string" && dataDir.trim().length > 0 ? resolve(dataDir) : null;
  if (scopeKey !== null) {
    const byDataDir = memoryDirectoryGrantsByDataDirRegistry();
    const existing = byDataDir.get(scopeKey);
    if (existing) {
      memoryDirectoryGrantsRegistry().set(controlDb, existing);
      return existing;
    }
    byDataDir.set(scopeKey, candidate);
    memoryDirectoryGrantsRegistry().set(controlDb, candidate);
    return candidate;
  }
  const registry = memoryDirectoryGrantsRegistry();
  const existing = registry.get(controlDb);
  if (existing) return existing;
  registry.set(controlDb, candidate);
  return candidate;
}

/** Host lifecycle entry: stop every service for this DB before SQLite is closed or HMR reapplies. */
export function disposeOnboardingPhase1MemoryServices(controlDb: object, dataDir?: string | null): void {
  const services = memoryServiceRegistry();
  const grants = memoryDirectoryGrantsRegistry();
  // `dataDir` is accepted so host teardown can pass its scope explicitly; the canonical grants
  // in the dataDir registry are intentionally NOT deleted here: the next bootRuntime for the
  // same dataDir must still see the in-process native handle authorization.
  void dataDir;
  try {
    const byHandles = services.get(controlDb);
    if (byHandles) {
      for (const service of new Set(byHandles.values())) {
        try { service.dispose(); } catch { /* continue disposing sibling instances */ }
      }
    }
  } finally {
    services.delete(controlDb);
    grants.delete(controlDb);
  }
}

export function createOnboardingPhase1MemoryRoute(options: OnboardingPhase1MemoryRouteOptions = {}): (rctx: RouteContext) => Promise<boolean> {
  const pickLock = { picking: false };

  const resolveService = (grants: DirectoryGrantsLike, deps: PanelDepsWithGrants): MemoryIntakeService => {
    const controlDb = deps.controlDb!;
    const sharedGrants = getOrCreateOnboardingPhase1DirectoryGrants(controlDb, grants, deps.dataDir);
    const servicesByDb = memoryServiceRegistry();
    let byHandles = servicesByDb.get(controlDb);
    if (!byHandles) {
      byHandles = new Map();
      servicesByDb.set(controlDb, byHandles);
    }
    let service = byHandles.get(sharedGrants.handles);
    if (!service) {
      service = new MemoryIntakeService({
        controlDb,
        memoryDb: deps.memoryDb ?? null,
        dataDir: deps.dataDir!,
        engine: deps.engine,
        directoryHandles: sharedGrants.handles,
        llm: deps.llm ?? null,
        agentDefaultModel: deps.agentDefaultModel ?? null,
        analysisRunner: deps.analysisRunner ?? null,
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.autoStart !== undefined ? { autoStart: options.autoStart } : {}),
        ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
        ...(options.modelPort !== undefined ? { modelPort: options.modelPort } : {}),
      });
      byHandles.set(sharedGrants.handles, service);
    }
    return service;
  };

  return async (rctx: RouteContext): Promise<boolean> => {
    const path = normalizeSubpath(rctx.subpath);
    if (!(path === BASE || path.startsWith(`${BASE}/`))) return false;
    if (!rctx.requireOwner()) return true;
    // Uniform raw-path query rejection for every method/endpoint under BASE (before dispatch).
    // Normal query parameters such as `?runId=` are unaffected.
    if (hasRawPathQuery(rctx.sp)) {
      sendError(rctx, 400, "RAW_PATH_NOT_ACCEPTED", "不接受直接提交本地路径，请先通过系统文件夹选择器授权。");
      return true;
    }
    try {
      const deps = rctx.deps as PanelDepsWithGrants;

      // ── Native folder pick -> opaque grant (never accepts or returns a raw path) ──
      if (path === `${BASE}/directory/pick`) {
        if (rctx.method !== "POST") { sendError(rctx, 405, "METHOD_NOT_ALLOWED", "该接口只支持提交选择请求。"); return true; }
        const parsed = await rctx.readJsonBodyOrReply();
        if (!parsed) return true;
        if (hasRawPathField(parsed.body)) {
          sendError(rctx, 400, "RAW_PATH_NOT_ACCEPTED", "不接受直接提交本地路径，请使用系统文件夹选择器。");
          return true;
        }
        if (pickLock.picking) {
          sendError(rctx, 409, "DIRECTORY_PICK_IN_PROGRESS", "系统文件夹选择窗口已打开，请先完成或取消选择。");
          return true;
        }
        const picker = readHostPicker(deps.ctx);
        const cap = capabilityOf(picker);
        if (!cap || cap.kind !== "native" || typeof cap.pick !== "function") {
          sendError(rctx, 503, "DIRECTORY_PICKER_UNAVAILABLE", "当前环境没有可用的系统文件夹选择器，无法选择本地文件夹。");
          return true;
        }
        const grants = options.directoryGrants ?? deps.directoryGrants;
        if (!grants || typeof grants.grant !== "function") {
          sendError(rctx, 503, "DIRECTORY_GRANTS_UNAVAILABLE", "目录授权组件尚未接入，暂时无法选择资料夹。");
          return true;
        }
        pickLock.picking = true;
        const controller = new AbortController();
        let clientGone = false;
        const onClose = (): void => {
          clientGone = true;
          try { controller.abort(); } catch { /* already aborted */ }
        };
        try {
          const res = rctx.res as unknown as { once?: (event: string, fn: () => void) => void; writableEnded?: boolean };
          if (typeof res.once === "function") res.once("close", onClose);
          let picked: unknown;
          try {
            // No handler-side timeout: the operator may browse as long as needed. The chooser is
            // only aborted when the HTTP connection goes away.
            picked = await cap.pick(controller.signal);
          } catch {
            if (clientGone || controller.signal.aborted) {
              try {
                if (!res.writableEnded && typeof rctx.res.end === "function") rctx.res.end();
              } catch { /* connection already gone */ }
              return true;
            }
            sendError(rctx, 502, "DIRECTORY_PICK_FAILED", "系统文件夹选择没有完成，请重试。");
            return true;
          }
          if (picked === null || picked === undefined) {
            sendOk(rctx, { cancelled: true });
            return true;
          }
          if (typeof picked !== "string" || !picked.trim()) {
            sendError(rctx, 502, "DIRECTORY_PICK_FAILED", "系统文件夹选择没有返回有效结果，请重试。");
            return true;
          }
          const sharedGrants = deps.controlDb
            ? getOrCreateOnboardingPhase1DirectoryGrants(deps.controlDb, grants, deps.dataDir)
            : grants;
          let handle = "";
          try {
            handle = sharedGrants.grant(picked);
          } catch {
            sendError(rctx, 400, "DIRECTORY_NOT_AVAILABLE", "所选文件夹不可用，请重新选择。");
            return true;
          }
          if (!handle) {
            sendError(rctx, 400, "DIRECTORY_NOT_AVAILABLE", "所选文件夹不可用，请重新选择。");
            return true;
          }
          const result: MemoryIntakePickResult = { handle, name: basename(picked) || "资料夹" };
          sendOk(rctx, result);
          return true;
        } finally {
          pickLock.picking = false;
        }
      }

      if (!deps.controlDb || !deps.dataDir || !deps.engine) {
        sendError(rctx, 503, "MEMORY_INTAKE_UNAVAILABLE", "录入记忆服务尚未就绪，请稍后再试。");
        return true;
      }
      const grants = options.directoryGrants ?? deps.directoryGrants;
      if (!grants || !grants.handles || typeof grants.grant !== "function") {
        sendError(rctx, 503, "DIRECTORY_GRANTS_UNAVAILABLE", "目录授权组件尚未接入，暂时无法读取本地资料夹。");
        return true;
      }
      const service = resolveService(grants, deps);

      if (rctx.method === "GET") {
        if (path === `${BASE}/runs/status`) {
          sendOk(rctx, service.getStatus(str(rctx.sp.get("runId"))));
          return true;
        }
        if (path === `${BASE}/runs/latest`) {
          sendOk(rctx, service.latestRun());
          return true;
        }
        sendError(rctx, 404, "MEMORY_INTAKE_NOT_FOUND", "没有这个录入记忆接口。");
        return true;
      }
      if (rctx.method !== "POST") {
        sendError(rctx, 405, "METHOD_NOT_ALLOWED", "该接口不支持这种请求方式。");
        return true;
      }
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const body = parsed.body;
      if (hasRawPathField(body)) {
        sendError(rctx, 400, "RAW_PATH_NOT_ACCEPTED", "不接受直接提交本地路径，请先通过系统文件夹选择器授权。");
        return true;
      }
      switch (path) {
        case `${BASE}/preview`: {
          sendOk(rctx, service.preview(str(body.directoryName)));
          return true;
        }
        case `${BASE}/runs/start`: {
          await releaseFirstRunGateIfPending(rctx);
          sendOk(rctx, await service.startRun({
            directoryName: str(body.directoryName),
            allowAiAnalysis: body.allowAiAnalysis === true,
            ...(typeof body.clientRequestId === "string" ? { clientRequestId: body.clientRequestId } : {}),
            ...(typeof body.maxTokens === "number" ? { maxTokens: body.maxTokens } : {}),
          }));
          return true;
        }
        case `${BASE}/runs/pause`: {
          sendOk(rctx, service.pause(str(body.runId)));
          return true;
        }
        case `${BASE}/runs/resume`: {
          sendOk(rctx, service.resume(str(body.runId)));
          return true;
        }
        case `${BASE}/runs/confirm`: {
          sendOk(rctx, await service.confirm(str(body.runId), sample3Attribution(rctx, "memory_intake_confirm")));
          return true;
        }
        case `${BASE}/runs/rollback`: {
          const verified = readVerifiedOwnerContext(rctx);
          if (!verified) {
            sendError(rctx, 403, "VERIFIED_OWNER_REQUIRED", "撤回需要当前本人登录确认。");
            return true;
          }
          const base = sample3Attribution(rctx, "memory_intake_rollback");
          const actor = { ...base, actor: verified.principalId.trim() || "owner" };
          sendOk(rctx, service.rollback(str(body.runId), {
            actor, verifiedOwner: true, confirmed: body.confirmed === true,
          }));
          return true;
        }
        default:
          sendError(rctx, 404, "MEMORY_INTAKE_NOT_FOUND", "没有这个录入记忆接口。");
          return true;
      }
    } catch (err) {
      if (err instanceof OnboardingError) {
        rctx.sendJson(err.status, false, null, {
          code: err.code,
          message: sanitizePublicErrorMessage(err.message, "这次操作没有完成，请稍后重试。"),
        });
        return true;
      }
      rctx.sendJson(500, false, null, { code: "MEMORY_INTAKE_INTERNAL", message: "录入记忆服务暂时没有完成这次操作。" });
      return true;
    }
  };
}

const defaultRoute = createOnboardingPhase1MemoryRoute();

/** Default-injected handler (reads `directoryGrants` from `rctx.deps` when the host exposes it). */
export async function tryHandleOnboardingPhase1MemoryRoute(rctx: RouteContext): Promise<boolean> {
  return defaultRoute(rctx);
}

export const handleOnboardingPhase1MemoryRoutes = tryHandleOnboardingPhase1MemoryRoute;
