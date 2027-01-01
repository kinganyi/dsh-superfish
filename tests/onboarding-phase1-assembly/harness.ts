/**
 * Shared harness for the onboarding phase-1 assembly tests: drives the real
 * `createPanelRequestHandler` dispatch chain over `/superfish/api/...` URLs with real
 * SQLite fixtures and host-service fakes from the existing intake suites.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type PanelRouteDeps,
  type WebServerPeerLike,
} from "../../src/host/panel-routes.ts";
import { EffectsOutbox } from "../../src/app/effects-outbox.ts";
import type { IntakeFixture } from "../onboarding-project-intake/fixture.ts";
import type { Fixture as MemoryFixture } from "../onboarding-memory-intake/helpers.ts";

export const OWNER: WebServerPeerLike = {
  id: "owner-peer",
  principal: { kind: "owner", id: "human-owner-1" },
};
export const PET: WebServerPeerLike = {
  id: "pet-peer",
  principal: { kind: "pet", id: "pet-1" },
};

export type GatePort = NonNullable<PanelRouteDeps["firstRunGate"]>;

export interface PanelResponse {
  readonly status: number;
  readonly body: any;
  readonly text: string;
}

export async function callPanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<PanelResponse> {
  let status = 0;
  let text = "";
  const req = {
    method,
    url: `${DEFAULT_PANEL_API_PREFIX}${path}`,
    headers: {},
    ...(body !== undefined ? { body } : {}),
  } as unknown as IncomingMessage;
  const res = {
    destroyed: false,
    writeHead(code: number) {
      status = code;
      return this;
    },
    setHeader() {
      return this;
    },
    end(payload?: unknown) {
      text = typeof payload === "string" ? payload : String(payload ?? "");
      return this;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    off() {
      return this;
    },
  } as unknown as ServerResponse;
  await handler(req, res, peer);
  let parsedBody: any = null;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    parsedBody = null;
  }
  return { status, body: parsedBody, text };
}

export function makePanelHandler(
  overrides: Partial<PanelRouteDeps> & Pick<PanelRouteDeps, "engine" | "ctx">,
): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    outbox: new EffectsOutbox(),
    ...overrides,
  } as PanelRouteDeps);
}

export function projectCtxOf(f: IntakeFixture): Record<string, unknown> {
  const systemPrompt = f.hostContext.systemPrompt;
  const ctx: Record<string, unknown> = {
    workspaceRegistry: f.host.workspaceRegistry,
    sessionController: f.host.sessionController,
    sessionPersistence: f.host.sessionPersistence,
    sessionQuery: f.host.sessionQuery,
    llm: f.host.llm,
    agentDefaultModel: f.host.agentDefaultModel,
    systemPrompt,
    get(name: string) {
      return ctx[name] ?? null;
    },
  };
  return ctx;
}

export function projectPanel(
  f: IntakeFixture,
  extra: Partial<PanelRouteDeps> = {},
): PanelRequestHandler {
  return makePanelHandler({
    engine: f.intakeEngine,
    ctx: projectCtxOf(f) as never,
    controlDb: f.storage.controlDb,
    memoryDb: f.storage.memoryDb,
    dataDir: f.dir,
    library: f.library as never,
    ...extra,
  });
}

export function memoryPanel(
  f: MemoryFixture,
  extra: Partial<PanelRouteDeps> = {},
): PanelRequestHandler {
  const ctx = { get: () => undefined };
  return makePanelHandler({
    engine: f.engine,
    ctx: ctx as never,
    controlDb: f.storage.controlDb,
    memoryDb: f.storage.memoryDb,
    dataDir: f.dataDir,
    directoryGrants: f.grants,
    ...extra,
  });
}
