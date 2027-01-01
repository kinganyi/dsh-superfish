/**
 * Sample 3 runtime bundle: One Self home + cold-start A scan/drafts + cold-start B ingest.
 */
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { OneSelfService, type HomePorts } from "./service.ts";
import { OnboardingScanService } from "../onboarding/scan-service.ts";
import { OnboardingDraftService } from "../onboarding/drafts-service.ts";
import type { OnboardingProjectPort } from "../onboarding/project-port.ts";
import { IngestService, type IngestServiceOptions } from "../onboarding/ingest-runner.ts";
import type { EvolutionPort } from "./growth.ts";
import type { ModelPort, ToolExecutePort } from "./service.ts";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SYNTHETIC_ONBOARDING_DIR } from "../onboarding/seed-preview.ts";

function previewPorts(dataDir: string): { modelPort: ModelPort; toolExecutePort: ToolExecutePort; evolutionPort: EvolutionPort } {
  const proposals = new Map<string, { status: string; body: string }>();
  const evolutionPort: EvolutionPort = {
    scopeId: "preview:one-self",
    propose(evidence) {
      const proposalId = `preview_proposal_${randomUUID()}`;
      proposals.set(proposalId, { status: "proposed", body: "派活前先给 3 行摘要" });
      return { status: "proposed", proposalId };
    },
    decide(id, action, _owner, edit) {
      const p = proposals.get(id);
      if (!p || p.status !== "proposed") return false;
      p.status = action === "reject" ? "rejected" : "published";
      if (edit) p.body = edit;
      return true;
    },
    read(id) {
      const p = proposals.get(id);
      return p ? { status: p.status, body: p.body, effective: p.status === "published" } : null;
    },
  };
  const modelPort: ModelPort = async function* (input) {
    if (/新建文件/u.test(input.message)) {
      yield { type: "text", text: "我先把这项操作列出来，等你确认。" };
      yield { type: "tool", request: { tool: "workspace.file.create", target: "海报文案.md",
        reason: "给第 3 集写宣传文案", args: { content: "# 第 3 集宣传海报文案\n" } } };
      return;
    }
    yield { type: "text", text: `收到：${input.message}` };
  };
  const toolExecutePort: ToolExecutePort = ({ cardId, request }) => {
    if (request.tool !== "workspace.file.create" || request.target !== "海报文案.md") return { ok: false };
    writeFileSync(join(dataDir, SYNTHETIC_ONBOARDING_DIR, "海报文案.md"), String(request.args.content), { flag: "wx" });
    return { ok: true, receiptId: `preview-receipt:${cardId}` };
  };
  return { modelPort, toolExecutePort, evolutionPort };
}

export interface Sample3RuntimeOptions extends HomePorts {
  readonly db: SqlDatabase;
  readonly dataDir: string;
  readonly now?: () => string;
  readonly autoStart?: boolean;
  readonly realSessionsRoot?: string;
  readonly projectPort?: OnboardingProjectPort;
  readonly directoryHandles?: IngestServiceOptions["directoryHandles"];
  readonly ingestPorts?: IngestServiceOptions["ingestPorts"];
  /** Set only for an explicitly seeded, isolated preview. Never infer preview from autoStart. */
  readonly preview?: boolean;
}

export interface Sample3Runtime {
  readonly db: SqlDatabase;
  readonly dataDir: string;
  readonly oneSelf: OneSelfService;
  readonly scans: OnboardingScanService;
  readonly drafts: OnboardingDraftService;
  readonly ingest: IngestService;
  readonly preview: boolean;
  dispose(): void;
}

export function createSample3Runtime(options: Sample3RuntimeOptions): Sample3Runtime {
  const preview = options.preview === true && !options.modelPort && !options.toolExecutePort && !options.evolutionPort && !options.growthSources;
  const oneSelf = new OneSelfService({ ...options, preview, ...(preview ? previewPorts(options.dataDir) : {}) });
  const scans = new OnboardingScanService({
    db: options.db, dataDir: options.dataDir,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(!preview && options.realSessionsRoot !== undefined ? { realSessionsRoot: options.realSessionsRoot } : {}),
  });
  // Preview runtimes never receive formal write ports; real-run commit without projectPort fails closed (503).
  const drafts = new OnboardingDraftService({
    db: options.db,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(!preview && options.projectPort !== undefined ? { projectPort: options.projectPort } : {}),
  });
  const ingest = new IngestService({
    db: options.db, dataDir: options.dataDir,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.autoStart !== undefined ? { autoStart: options.autoStart } : {}),
    syntheticPreview: preview,
    ...(!preview && options.directoryHandles !== undefined ? { directoryHandles: options.directoryHandles } : {}),
    ...(!preview && options.ingestPorts !== undefined ? { ingestPorts: options.ingestPorts } : {}),
  });
  return {
    db: options.db,
    dataDir: options.dataDir,
    oneSelf,
    scans,
    drafts,
    ingest,
    preview,
    dispose() { oneSelf.dispose(); scans.dispose(); ingest.dispose(); },
  };
}
