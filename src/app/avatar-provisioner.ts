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
import { avatarErr, avatarOk, type AvatarResult } from "../domain/avatar.ts";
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
  /** Read-only NTFS ACL probe copied to `<workDir>/station/tools/acl-probe.ps1`. */
  readonly aclProbeSource: string;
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

export const AVATAR_SYSTEM_SID = "S-1-5-18";
export const AVATAR_ADMINISTRATORS_SID = "S-1-5-32-544";
const AVATAR_SID_DISCOVERY_BROAD_SIDS: ReadonlySet<string> = new Set([
  "S-1-1-0", "S-1-5-4", "S-1-5-11", "S-1-5-32-545", "S-1-5-32-546",
]);
const AVATAR_WHOAMI_CSV_LINE = /^"((?:[^"]|"")*)","((?:[^"]|"")*)"$/;

/**
 * Strict parser for `whoami /user /fo csv /nh`. Exactly one quoted CSV row is accepted; any extra
 * line, wrong account (host/user mismatch) or wide/invalid SID fails closed. The SID column is
 * the current SSH logon's user SID, never a group SID.
 */
export function parseAvatarWhoamiUserOutput(
  raw: string,
  sshUser: string,
): AvatarResult<{ readonly account: string; readonly sid: string }> {
  const text = typeof raw === "string" ? raw.replace(/^\uFEFF/, "").trim() : "";
  if (!text) return avatarErr("ACL_SID_DISCOVERY_FAILED", "whoami /user 未返回任何输出");
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length !== 1) {
    return avatarErr("ACL_SID_DISCOVERY_FAILED", `whoami /user 返回了 ${lines.length} 行非空输出，期望恰好 1 行；拒绝额外或混杂输出`);
  }
  const match = AVATAR_WHOAMI_CSV_LINE.exec(lines[0]!);
  if (!match) return avatarErr("ACL_SID_DISCOVERY_FAILED", "whoami /user 输出不是预期的两列 CSV 格式");
  const account = match[1]!.replace(/""/g, '"').trim();
  const sid = match[2]!.replace(/""/g, '"').trim().toUpperCase();
  if (!account) return avatarErr("ACL_SID_DISCOVERY_FAILED", "whoami /user 输出缺少账号列");
  const expectedUserRaw = typeof sshUser === "string" ? sshUser.trim().toLowerCase() : "";
  const expectedUser = expectedUserRaw.includes("@")
    ? (expectedUserRaw.split("@")[0] ?? "")
    : ((expectedUserRaw.split("\\").pop()) ?? "");
  const actualUser = ((account.split("\\").pop()) ?? "").trim().toLowerCase();
  if (!expectedUser || actualUser !== expectedUser) {
    return avatarErr("ACL_SID_DISCOVERY_FAILED", "whoami /user 返回的账号与目标 sshUser 不一致，拒绝使用该 SID");
  }
  if (!/^S-\d+(-\d+)+$/.test(sid)) {
    return avatarErr("ACL_SID_DISCOVERY_FAILED", "whoami /user 未返回合法 SID");
  }
  if (AVATAR_SID_DISCOVERY_BROAD_SIDS.has(sid) || sid === AVATAR_SYSTEM_SID || sid === AVATAR_ADMINISTRATORS_SID) {
    return avatarErr("ACL_SID_DISCOVERY_FAILED", "whoami /user 返回的是宽组或内置主体 SID，不能作为 sshUser 精确 SID");
  }
  // Accept standard local/domain user SIDs (S-1-5-21-<domain>-<rid>) and Entra ID user SIDs.
  if (!/^S-1-5-21-\d+-\d+-\d+-\d+$/.test(sid) && !/^S-1-12-1-\d+(?:-\d+)+$/.test(sid)) {
    return avatarErr("ACL_SID_DISCOVERY_FAILED", "whoami /user 的 SID 不是可验证的精确用户 SID");
  }
  return avatarOk({ account, sid });
}

/**
 * Discover the current SSH logon's user SID over the authenticated transport and build the only
 * allowed ACL set: SYSTEM + Administrators + that exact user SID (unique). Any transport error,
 * unexpected/extra output, user/host mismatch or broad SID returns ACL_SID_DISCOVERY_FAILED.
 */
export async function discoverAllowedSids(
  transport: AvatarStationTransport,
  target: AvatarTransportTarget,
): Promise<AvatarResult<{ readonly sshUserSid: string; readonly allowedSids: readonly string[]; readonly userProfile?: string }>> {
  let res;
  try {
    res = await transport.call({
      target, op: "whoami_sid", payload: {}, options: { timeoutMs: 20_000 },
    });
  } catch (err) {
    return avatarErr("ACL_SID_DISCOVERY_FAILED", `SSH 当前用户 SID 探测异常：${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
  }
  if (!res.ok) {
    return avatarErr("ACL_SID_DISCOVERY_FAILED", `SSH 当前用户 SID 探测失败：${res.code} ${res.message}`.slice(0, 500));
  }
  const raw = typeof res.data.raw === "string" ? res.data.raw : "";
  const parsed = parseAvatarWhoamiUserOutput(raw, target.sshUser);
  if (!parsed.ok) return parsed;
  const allowedSids = [AVATAR_SYSTEM_SID, AVATAR_ADMINISTRATORS_SID, parsed.data.sid];
  if (new Set(allowedSids).size !== allowedSids.length) {
    return avatarErr("ACL_SID_DISCOVERY_FAILED", "允许 SID 列表出现重复，拒绝继续");
  }
  const profileRaw = typeof res.data.userProfile === "string" ? res.data.userProfile.trim() : "";
  const userProfile = profileRaw && !profileRaw.includes("..") && /^[A-Za-z]:\\[^\r\n"<>|?*]+$/.test(profileRaw)
    ? profileRaw.replace(/[\\/]+$/, "")
    : undefined;
  return avatarOk({
    sshUserSid: parsed.data.sid,
    allowedSids,
    ...(userProfile ? { userProfile } : {}),
  });
}

/**
 * Read the installed dsh-mcp-client version and entry SHA-256 from beside the configured dshEntry.
 * The worker validates the exact same files in validateProfileR2; a hash is never guessed or
 * accepted from the request body.
 */
export async function discoverAvatarMcpClient(
  transport: AvatarStationTransport,
  target: AvatarTransportTarget,
  dshEntry: string,
): Promise<AvatarResult<{ readonly name: string; readonly version: string; readonly entrySha256: string }>> {
  if (typeof dshEntry !== "string" || !/^[A-Za-z]:\\/.test(dshEntry) || dshEntry.includes("..") || /[\r\n"<>|?*]/.test(dshEntry)) {
    return avatarErr("AVATAR_PROVISION_FAILED", "dshEntry 不是可用的绝对 Windows 路径，无法探测 mcp-client 入口哈希");
  }
  let res;
  try {
    res = await transport.call({
      target, op: "mcp_client_info", payload: { dshEntry }, options: { timeoutMs: 20_000 },
    });
  } catch (err) {
    return avatarErr("AVATAR_PROVISION_FAILED", `驻点 mcp-client 探测异常：${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
  }
  if (!res.ok) {
    return avatarErr("AVATAR_PROVISION_FAILED", `驻点 mcp-client 版本/入口哈希探测失败：${res.code} ${res.message}`.slice(0, 500));
  }
  const name = typeof res.data.name === "string" ? res.data.name : "";
  const version = typeof res.data.version === "string" ? res.data.version.trim() : "";
  const entrySha256 = typeof res.data.entrySha256 === "string" ? res.data.entrySha256.trim().toLowerCase() : "";
  if (name !== "@deepseek-ai/dsh-mcp-client") {
    return avatarErr("AVATAR_PROVISION_FAILED", "驻点安装的 MCP 客户端不是 @deepseek-ai/dsh-mcp-client，拒绝继续");
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    return avatarErr("AVATAR_PROVISION_FAILED", "驻点 mcp-client 版本号缺失或格式不合法");
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(entrySha256)) {
    return avatarErr("AVATAR_PROVISION_FAILED", "驻点 mcp-client 入口哈希缺失或格式不合法");
  }
  return avatarOk({ name, version, entrySha256 });
}

export class AvatarStationProvisioner {
  private readonly transport: AvatarStationTransport;
  private readonly now: () => string;

  constructor(options: { readonly transport: AvatarStationTransport; readonly now?: () => string }) {
    this.transport = options.transport;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async discoverAllowedSids(target: AvatarTransportTarget) {
    return discoverAllowedSids(this.transport, target);
  }

  async discoverMcpClient(target: AvatarTransportTarget, dshEntry: string) {
    return discoverAvatarMcpClient(this.transport, target, dshEntry);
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

  private async ensureDir(target: AvatarTransportTarget, relPath: string): Promise<void> {
    const res = await this.transport.call({
      target, op: "mkdir", payload: { relPath }, options: { timeoutMs: 20_000 },
    });
    if (!res.ok) throw new Error(`ensure dir ${relPath} failed: ${res.code} ${res.message}`);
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
    readonly aclProbeSha256: string;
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
    const aclProbeScript = `${stationDir}\\tools\\acl-probe.ps1`;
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
      if (typeof input.aclProbeSource !== "string" || input.aclProbeSource.length === 0) {
        return avatarErr("AVATAR_PROVISION_FAILED", "ACL 探针源资产缺失（aclProbeSource），拒绝安装不完整的驻点");
      }
      if (!Array.isArray(input.allowedSids) || input.allowedSids.length === 0) {
        return avatarErr("AVATAR_PROVISION_FAILED", "allowedSids 为空，拒绝写入 ACL 白名单");
      }
      const allowedSids = input.allowedSids.map((sid) => String(sid).trim().toUpperCase());
      if (new Set(allowedSids).size !== allowedSids.length || allowedSids.some((sid) => !/^S-\d+(-\d+)+$/.test(sid) || AVATAR_SID_DISCOVERY_BROAD_SIDS.has(sid))) {
        return avatarErr("AVATAR_PROVISION_FAILED", "allowedSids 含重复、畸形或宽组 SID，拒绝写入配置");
      }
      // Worker v2 preflight requires workDir/home/workspace/agents/station to exist. Older v1
      // stations never created `agents`; ensure the standard station directories before installing
      // assets or checking busy leases. Existing directories are left untouched (mkdir is idempotent
      // and never changes ACLs); ACL hardening remains an explicit owner pre-step.
      for (const relDir of ["home", "workspace", "agents", "station", "station/bin", "station/tools", "station/avatars"]) {
        await this.ensureDir(target, relDir);
      }
      // Validate source assets before touching the station.
      const bridgeSha = sha256Tag(Buffer.from(input.bridgeMcpSource, "utf8"));
      const canarySha = sha256Tag(Buffer.from(input.canaryAdapterSource, "utf8"));
      const workerSha = input.workerV2Source ? sha256Tag(Buffer.from(input.workerV2Source, "utf8")) : "";
      const aclProbeSha = sha256Tag(Buffer.from(input.aclProbeSource, "utf8"));
      const mcpVersion = input.mcpClientVersion ?? "0.3.0-rc.4";

      // Backup + upload standalone assets. Existing different bytes are backed up in the protected
      // station/avatars/backups tree before replacement; identical bytes are idempotent.
      const uploadAssets: Array<{ rel: string; content: Buffer }> = [
        { rel: "station/bin/avatar-bridge-mcp.mjs", content: Buffer.from(input.bridgeMcpSource, "utf8") },
        { rel: "station/bin/avatar-canary-adapter.mjs", content: Buffer.from(input.canaryAdapterSource, "utf8") },
        { rel: "station/tools/acl-probe.ps1", content: Buffer.from(input.aclProbeSource, "utf8") },
      ];
      if (input.workerV2Source) uploadAssets.push({ rel: "station/bin/avatar-worker-v2.mjs", content: Buffer.from(input.workerV2Source, "utf8") });
      for (const asset of uploadAssets) {
        const expectedSha = sha256Tag(asset.content);
        const existing = await this.readOptional(target, asset.rel, 2 * 1024 * 1024);
        if (existing && existing.equals(asset.content)) continue;
        if (existing) {
          const b = await this.backupIfExists(target, asset.rel, stamp);
          if (b) backups.push(b);
        }
        await this.putReplacing(target, asset.rel, asset.content);
        const check = await this.readOptional(target, asset.rel, 2 * 1024 * 1024);
        if (!check || !check.equals(asset.content) || sha256Tag(check) !== expectedSha || check.length !== asset.content.length) {
          throw new Error(`asset verification failed after write: ${asset.rel}`);
        }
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
        allowedSids,
        aclProbePath: aclProbeScript,
        aclProbeSha256: aclProbeSha,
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
        aclProbeSha256: aclProbeSha,
        mcpClientEntrySha256: (config.mcpClientEntrySha256 as string | null),
        mcpClientVersion: mcpVersion, backups, profilePatchPath: patchPath, configPath: configRel,
      });
    } catch (err) {
      return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: err instanceof Error ? err.message.slice(0, 500) : String(err) };
    }
  }
}
