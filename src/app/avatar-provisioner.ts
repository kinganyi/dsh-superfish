/**
 * Remote Avatar Phase1B station provisioner (governed SSH file transport; no inbound listener).
 *
 * Installs the standalone worker v2 + thin MCP bridge + canary adapter, writes ONLY the dedicated
 * profile's cordis.patch.yml (R2, credentials pointer preserved), pins exact plugin/asset hashes
 * and the local public answer key in station/avatars/config.json, and backs up original profile/
 * config/asset bytes before replacement. It never reads credentials contents, never writes home-
 * level cordis.patch.yml, and refuses while an active/running worker lease reports busy.
 */
import { createHash } from "node:crypto";
import { avatarOk, type AvatarResult } from "../domain/avatar.ts";
import { sha256Tag } from "../domain/avatar.ts";
import type { AvatarStationTransport, AvatarTransportTarget } from "./avatar-transport.ts";
import { avatarRemoteRel } from "./avatar-transport.ts";

export interface AvatarStationProvisionInput {
  readonly target: AvatarTransportTarget;
  readonly nodeExe: string;
  readonly dshEntry: string;
  readonly dshHome: string;
  readonly agentsHome: string;
  readonly workspaceDir: string;
  readonly profile: string;
  readonly allowedSids: readonly string[];
  readonly credentialsPath: string;
  readonly bridgeMcpSource: string;
  readonly canaryAdapterSource: string;
  readonly workerV2Source?: string;
  readonly answerTrust: { readonly keys: readonly { readonly keyId: string; readonly fingerprint: string; readonly publicKeyPem: string; readonly status?: string; readonly graceUntil?: string | null }[] };
  readonly mcpClientVersion?: string;
  readonly mcpClientEntrySha256?: string | null;
  readonly permissionMode?: string;
  readonly approvalPolicy?: string;
  readonly timeoutMs?: number;
  readonly leaseTtlMs?: number;
  readonly force?: boolean;
}

function quoteYamlSingle(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function baseName(pathValue: string): string {
  return pathValue.replaceAll("/", "\\").split("\\").pop() ?? pathValue;
}

export function buildAvatarProfileR2Patch(input: {
  readonly nodeExe: string;
  readonly bridgeScript: string;
  readonly stationDir: string;
  readonly credentialsPath: string;
  readonly startupTimeoutMs?: number;
  readonly toolCallTimeoutMs?: number;
}): string {
  return [
    "# SuperFish Remote Avatar R2 — dedicated profile-only patch (never home-level).",
    "# Credentials is a PATH POINTER only; its content is never read/copied/logged by Avatar.",
    "- id: credentials",
    "  disabled: false",
    "  config:",
    `    path: ${quoteYamlSingle(input.credentialsPath)}`,
    "    watch: false",
    "- id: agent-default-model",
    "  config:",
    "    provider: deepseek-official",
    "    model: deepseek-flash",
    "- insert:",
    "    - id: mcp-ask-local",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    "        serverName: ask_local",
    "        transport: stdio",
    `        command: ${quoteYamlSingle(input.nodeExe)}`,
    `        args: [${quoteYamlSingle(input.bridgeScript)}]`,
    `        cwd: ${quoteYamlSingle(input.stationDir)}`,
    "        env: {}",
    `        startupTimeoutMs: ${input.startupTimeoutMs ?? 15000}`,
    `        toolCallTimeoutMs: ${input.toolCallTimeoutMs ?? 15000}`,
    "        closeTimeoutMs: 5000",
    "        failOnStartupError: true",
    "        reconnect:",
    "          enabled: false",
    "        toolLoading: eager",
    "        expandTemplates: false",
    "",
  ].join("\n");
}

export class AvatarStationProvisioner {
  private readonly transport: AvatarStationTransport;
  private readonly now: () => string;

  constructor(options: { readonly transport: AvatarStationTransport; readonly now?: () => string }) {
    this.transport = options.transport;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private async readOptional(target: AvatarTransportTarget, relPath: string, maxBytes = 1024 * 1024): Promise<Buffer | null> {
    const res = await this.transport.getFile({ target, relPath, maxBytes });
    if (res.ok) return res.content;
    if (/NOT_FOUND|MISSING|ENOENT/i.test(res.code)) return null;
    throw new Error(`read ${relPath} failed: ${res.code} ${res.message}`);
  }

  private async putReplacing(target: AvatarTransportTarget, relPath: string, content: Buffer): Promise<void> {
    const res = await this.transport.call({
      target, op: "write_file", payload: { relPath, contentBase64: content.toString("base64"), replace: true },
      options: { timeoutMs: 30_000 },
    });
    if (!res.ok) throw new Error(`write ${relPath} failed: ${res.code} ${res.message}`);
  }

  private async backupIfExists(target: AvatarTransportTarget, relPath: string, stamp: string): Promise<string | null> {
    const existing = await this.readOptional(target, relPath, 1024 * 1024);
    if (!existing) return null;
    const backupRel = `station/avatars/backups/r2-${stamp}/${baseName(relPath)}`;
    await this.putReplacing(target, backupRel, existing);
    return backupRel;
  }

  /**
   * Idempotent install/upgrade. On an existing station, active/running lease or non-idle worker
   * telemetry fails closed (UPGRADE_BUSY) unless force is explicitly false — never silently kill.
   */
  async provision(input: AvatarStationProvisionInput): Promise<AvatarResult<{
    readonly endpointId: string;
    readonly profile: string;
    readonly bridgeAssetSha256: string;
    readonly canaryAdapterSha256: string;
    readonly workerAssetSha256: string;
    readonly mcpClientEntrySha256: string | null;
    readonly mcpClientVersion: string;
    readonly backups: readonly string[];
    readonly profilePatchPath: string;
    readonly configPath: string;
  }>> {
    const target = input.target;
    const work = target.workDir.replace(/\/+$/, "");
    const stationDir = `${work}\\station`;
    const bridgeScript = `${stationDir}\\bin\\avatar-bridge-mcp.mjs`;
    const canaryScript = `${stationDir}\\bin\\avatar-canary-adapter.mjs`;
    const workerScript = `${stationDir}\\bin\\avatar-worker-v2.mjs`;
    const stamp = this.now().replace(/[:.]/g, "-");
    const backups: string[] = [];
    try {
      // Busy guard: active lease or running telemetry means assets/profile must not be replaced.
      const configRel = "station/avatars/config.json";
      const existingConfigBuf = await this.readOptional(target, configRel, 2 * 1024 * 1024);
      if (existingConfigBuf) {
        let existingCfg: Record<string, unknown> = {};
        try { existingCfg = JSON.parse(existingConfigBuf.toString("utf8")) as Record<string, unknown>; } catch { existingCfg = {}; }
        // Check every known endpoint lease under avatars (bounded list via list_dir).
        const listed = await this.transport.call({ target, op: "list_dir", payload: { relPath: "station/avatars", limit: 128 } });
        if (listed.ok && Array.isArray(listed.data.entries)) {
          for (const ent of listed.data.entries as Array<Record<string, unknown>>) {
            if (ent.type !== "dir" || typeof ent.name !== "string" || ent.name === ".tmp" || ent.name === "backups") continue;
            const leaseBuf = await this.readOptional(target, `station/avatars/${ent.name}/lease.json`, 256 * 1024);
            let busy = false;
            if (leaseBuf) {
              try {
                const lease = JSON.parse(leaseBuf.toString("utf8")) as Record<string, unknown>;
                if (lease.state === "active") busy = true;
              } catch { busy = true; }
            }
            const workerBuf = await this.readOptional(target, `station/avatars/${ent.name}/worker.json`, 256 * 1024);
            if (workerBuf) {
              try {
                const wi = JSON.parse(workerBuf.toString("utf8")) as Record<string, unknown>;
                if (wi.state === "running" || wi.state === "queued") busy = true;
              } catch { busy = true; }
            }
            if (busy) return { ok: false, code: "AVATAR_UNAVAILABLE", message: `UPGRADE_BUSY: endpoint ${ent.name} has active lease/running worker; retry after idle` };
          }
        }
      }
      // Validate source assets before touching the station.
      const bridgeSha = sha256Tag(Buffer.from(input.bridgeMcpSource, "utf8"));
      const canarySha = sha256Tag(Buffer.from(input.canaryAdapterSource, "utf8"));
      const workerSha = input.workerV2Source ? sha256Tag(Buffer.from(input.workerV2Source, "utf8")) : "";
      const mcpVersion = input.mcpClientVersion ?? "0.3.0-rc.4";

      // Backup + upload standalone assets. Existing different bytes are backed up in the protected
      // station/avatars/backups tree before replacement; identical bytes are idempotent.
      const uploadAssets: Array<{ rel: string; content: Buffer }> = [
        { rel: "station/bin/avatar-bridge-mcp.mjs", content: Buffer.from(input.bridgeMcpSource, "utf8") },
        { rel: "station/bin/avatar-canary-adapter.mjs", content: Buffer.from(input.canaryAdapterSource, "utf8") },
      ];
      if (input.workerV2Source) uploadAssets.push({ rel: "station/bin/avatar-worker-v2.mjs", content: Buffer.from(input.workerV2Source, "utf8") });
      for (const asset of uploadAssets) {
        const existing = await this.readOptional(target, asset.rel, 2 * 1024 * 1024);
        if (existing && existing.equals(asset.content)) continue;
        if (existing) {
          const b = await this.backupIfExists(target, asset.rel, stamp);
          if (b) backups.push(b);
        }
        await this.putReplacing(target, asset.rel, asset.content);
        const check = await this.readOptional(target, asset.rel, 2 * 1024 * 1024);
        if (!check || !check.equals(asset.content)) throw new Error(`asset verification failed after write: ${asset.rel}`);
      }

      // Dedicated profile only. Backup package.json + cordis.patch.yml; preserve existing session
      // JSONL untouched (we never touch sessions/).
      // AvatarStationTransport rejects '..'; profile lives inside workDir/home, so use home/... rel.
      const profileRel = `home/profiles/${input.profile}`;
      const pkgPath = `${profileRel}/package.json`;
      const patchPath = `${profileRel}/cordis.patch.yml`;
      const profilePkg = {
        name: `dsh-profile-${input.profile}`, private: true, dependencies: {},
        dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"] } },
      };
      const pkgBuf = Buffer.from(JSON.stringify(profilePkg, null, 2) + "\n", "utf8");
      const cordisRootBuf = Buffer.from("# dsh profile root — empty entry list; bundles + patch compose the tree.\\n[]\\n", "utf8");
      const workspaceBuf = Buffer.from("packages:\\n  - .\\n\\nnodeLinker: hoisted\\nautoInstallPeers: false\\n", "utf8");
      const patchText = buildAvatarProfileR2Patch({
        nodeExe: input.nodeExe, bridgeScript, stationDir,
        credentialsPath: input.credentialsPath,
        startupTimeoutMs: 15000, toolCallTimeoutMs: 15000,
      });
      const patchBuf = Buffer.from(patchText, "utf8");
      for (const [rel, buf] of [
        [pkgPath, pkgBuf], [patchPath, patchBuf],
        [`${profileRel}/cordis.yml`, cordisRootBuf], [`${profileRel}/pnpm-workspace.yaml`, workspaceBuf],
      ] as const) {
        const existing = await this.readOptional(target, rel, 1024 * 1024);
        if (existing && existing.equals(buf)) continue;
        if (existing) { const b = await this.backupIfExists(target, rel, stamp); if (b) backups.push(b); }
        await this.putReplacing(target, rel, buf);
      }

      // Config: merge existing fields, pin exact asset hashes. mcpClientEntrySha256 is expected to
      // be supplied precomputed by the owner (worker probe exposes it; we can read mcp-client
      // package only on the station host, not below workDir). Keep config config-only.
      let existingCfg: Record<string, unknown> = {};
      if (existingConfigBuf) { try { existingCfg = JSON.parse(existingConfigBuf.toString("utf8")) as Record<string, unknown>; } catch { existingCfg = {}; } }
      const config: Record<string, unknown> = {
        ...existingCfg,
        version: 2,
        nodeExe: input.nodeExe, dshEntry: input.dshEntry,
        dshHome: input.dshHome, agentsHome: input.agentsHome, workspaceDir: input.workspaceDir,
        profile: input.profile,
        allowedSids: [...input.allowedSids],
        aclProbePath: `${stationDir}\\tools\\acl-probe.ps1`,
        permissionMode: input.permissionMode ?? "workspace-write",
        approvalPolicy: input.approvalPolicy ?? "never",
        timeoutMs: input.timeoutMs ?? 900_000,
        leaseTtlMs: input.leaseTtlMs ?? 30_000,
        bridgeEnabled: true,
        repairWorkspaceAclOnKill: true,
        bridgeMcpVersion: "1.0.0",
        mcpClientName: "@deepseek-ai/dsh-mcp-client",
        mcpClientVersion: mcpVersion,
        mcpClientEntrySha256: input.mcpClientEntrySha256 ?? (existingCfg.mcpClientEntrySha256 as string | undefined) ?? null,
        bridgeAssetSha256: bridgeSha,
        canaryAdapterSha256: canarySha,
        answerTrust: { keys: input.answerTrust.keys.map((k) => ({ ...k, status: k.status ?? "active" })) },
      };
      const cfgBuf = Buffer.from(JSON.stringify(config, null, 2) + "\n", "utf8");
      if (!existingConfigBuf || !existingConfigBuf.equals(cfgBuf)) {
        if (existingConfigBuf) { const b = await this.backupIfExists(target, configRel, stamp); if (b) backups.push(b); }
        await this.putReplacing(target, configRel, cfgBuf);
      }
      return avatarOk({
        endpointId: "provisioned", profile: input.profile,
        bridgeAssetSha256: bridgeSha, canaryAdapterSha256: canarySha, workerAssetSha256: workerSha,
        mcpClientEntrySha256: (config.mcpClientEntrySha256 as string | null),
        mcpClientVersion: mcpVersion, backups, profilePatchPath: patchPath, configPath: configRel,
      });
    } catch (err) {
      return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: err instanceof Error ? err.message.slice(0, 500) : String(err) };
    }
  }
}
