/**
 * Layer 4 Host External Executor Runner (`src/host/external-executor-runner.ts`).
 *
 * Security Invariants:
 *  - Uses `execFile` ONLY (NEVER `shell: true`, NEVER string-interpolated shell commands).
 *  - Validates command name before probing/dispatching (`validateExecutorCommand`).
 *  - Enforces 6-layer policy (`engine.evaluatePolicy`) + Layer 5/6 Outbound Human Gate
 *    for `channel_webhook` and `capabilityTier === 'remote'`!
 */
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { promisify } from "node:util";
import {
  validateExecutorCommand,
  type ExecutorProbeStatus,
  type ExecutorView,
} from "../domain/executors-policy.ts";
import type { EngineForPanel } from "../domain/engine.ts";

const execFileAsync = promisify(execFile);

export interface ExecutorProbeResult {
  readonly executorId: string;
  readonly status: ExecutorProbeStatus;
  readonly detail: string;
  readonly resolvedPath: string | null;
}

export interface ExecutorDispatchRequest {
  readonly executorId: string;
  readonly actorKind: "human" | "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";
  readonly actorId: string;
  readonly cwd?: string;
  readonly extraArgs?: readonly string[];
  readonly dryRun?: boolean;
  readonly humanApprovalId?: string;
  readonly humanConfirmed?: boolean;
  readonly summary?: string;
}

export interface ExecutorDispatchResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly approvalId?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly dryRun?: boolean;
}

async function resolveExecutable(cmd: string): Promise<{ readonly found: boolean; readonly path: string | null; readonly detail: string }> {
  const finder = process.platform === "win32" ? "where.exe" : "which";
  try {
    const { stdout } = await execFileAsync(finder, [cmd], {
      timeout: 3_000,
      windowsHide: true,
      maxBuffer: 32 * 1024,
    });
    const first = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s.length > 0);
    return first
      ? { found: true, path: first, detail: `已找到可执行文件：${first}` }
      : { found: false, path: null, detail: `PATH 中未找到命令 ${cmd}` };
  } catch {
    return { found: false, path: null, detail: `当前环境未安装或 PATH 未包含 ${cmd}` };
  }
}

export class ExternalExecutorRunner {
  private readonly engine: EngineForPanel;

  constructor(engine: EngineForPanel) {
    this.engine = engine;
  }

  async probe(executorId: string): Promise<ExecutorProbeResult> {
    const res = this.engine.getExecutor(executorId);
    if (!res.ok) {
      return { executorId, status: "unavailable", detail: res.message, resolvedPath: null };
    }
    const exec: ExecutorView = res.data;
    const valid = validateExecutorCommand(exec.kind, exec.command);
    if (!valid.ok) {
      this.engine.recordExecutorProbe(executorId, "unavailable", valid.reason ?? "invalid_command");
      return { executorId, status: "unavailable", detail: valid.reason ?? "invalid_command", resolvedPath: null };
    }

    if (exec.kind === "channel_webhook") {
      if (!exec.enabled || !exec.command.trim()) {
        const detail = "外发通道处于预留关闭状态（Layer 5/6 人门保护已就绪）";
        this.engine.recordExecutorProbe(executorId, "unavailable", detail);
        return { executorId, status: "unavailable", detail, resolvedPath: null };
      }
      const detail = `HTTPS 外发目标格式有效，受 Layer 5/6 人类审批门禁保护`;
      this.engine.recordExecutorProbe(executorId, "ready", detail);
      return { executorId, status: "ready", detail, resolvedPath: exec.command };
    }

    // CLI executor probe
    const located = await resolveExecutable(exec.command);
    if (!located.found) {
      this.engine.recordExecutorProbe(executorId, "unavailable", located.detail);
      return { executorId, status: "unavailable", detail: located.detail, resolvedPath: null };
    }

    // Attempt safe non-mutating `--version` probe (short timeout, no shell)
    let versionText = "";
    try {
      const { stdout, stderr } = await execFileAsync(located.path ?? exec.command, ["--version"], {
        timeout: 3_000,
        windowsHide: true,
        maxBuffer: 32 * 1024,
      });
      versionText = (stdout || stderr).trim().split(/\r?\n/)[0]?.slice(0, 120) ?? "";
    } catch {
      // Binary exists even if `--version` returns non-zero
    }
    const detail = versionText ? `${located.detail} (${versionText})` : located.detail;
    this.engine.recordExecutorProbe(executorId, "ready", detail);
    return { executorId, status: "ready", detail, resolvedPath: located.path };
  }

  async dispatch(req: ExecutorDispatchRequest): Promise<ExecutorDispatchResult> {
    const execRes = this.engine.getExecutor(req.executorId);
    if (!execRes.ok) return { ok: false, code: execRes.code, message: execRes.message };
    const exec = execRes.data;

    if (!exec.enabled) {
      return { ok: false, code: "EXECUTOR_DISABLED", message: `执行器「${exec.name}」当前未启用` };
    }

    const validCmd = validateExecutorCommand(exec.kind, exec.command);
    if (!validCmd.ok) {
      return { ok: false, code: "INVALID_COMMAND", message: validCmd.reason ?? "非法命令" };
    }

    const isOutbound = exec.kind === "channel_webhook" || exec.capabilityTier === "remote";
    const capability = isOutbound ? "executor.outbound" : "executor.dispatch";

    // Check explicit Layer 5/6 approval record or verified owner confirmation
    let humanApprovalVerified = false;
    if (isOutbound) {
      if (req.humanApprovalId && this.engine.verifyOutboundApproval(req.humanApprovalId, exec.executorId)) {
        humanApprovalVerified = true;
      } else if (req.actorKind === "human" && req.humanConfirmed === true) {
        humanApprovalVerified = true;
      }
    }

    const policyRes = this.engine.evaluatePolicy({
      actorKind: req.actorKind,
      actorId: req.actorId,
      capability,
      scopeKind: isOutbound ? "channel" : "host",
      scopeId: exec.executorId,
      capabilityTier: exec.capabilityTier,
      humanApprovalVerified,
      auditAction: isOutbound ? "executor.outbound" : "executor.dispatch",
      auditTargetKind: "executor",
      auditTargetId: exec.executorId,
    });

    if (!policyRes.ok || !policyRes.data.allowed) {
      const verdict = policyRes.ok ? policyRes.data : null;
      if (verdict?.requiresHumanGate) {
        const created = this.engine.requestOutboundApproval({
          executorId: exec.executorId,
          summary: req.summary ?? `请求通过「${exec.name}」执行外发动作`,
          requestedBy: `${req.actorKind}:${req.actorId}`,
        });
        return {
          ok: false,
          code: "HUMAN_GATE_REQUIRED",
          message: verdict.reason,
          approvalId: created.ok ? created.data.approvalId : undefined,
        };
      }
      return {
        ok: false,
        code: "POLICY_DENIED",
        message: verdict?.reason ?? (policyRes.ok ? "策略拒绝" : policyRes.message),
      };
    }

    // Validate cwd_policy
    let resolvedCwd: string | undefined;
    if (req.cwd && req.cwd.trim().length > 0) {
      if (!existsSync(req.cwd) || !statSync(req.cwd).isDirectory()) {
        return { ok: false, code: "INVALID_CWD", message: `工作目录不存在：${req.cwd}` };
      }
      resolvedCwd = req.cwd;
    } else if (exec.cwdPolicy === "explicit") {
      return { ok: false, code: "CWD_REQUIRED", message: "该执行器要求显式指定工作目录（cwd_policy=explicit）" };
    }

    if (req.dryRun !== false || exec.kind === "channel_webhook") {
      return {
        ok: true,
        code: "DRY_RUN_OK",
        message:
          exec.kind === "channel_webhook"
            ? "已通过 6 层策略与 Layer 5/6 人门校验（外发通道按安全策略完成预演记录）"
            : `已通过 6 层策略校验（预演模式，命令：${exec.command}）`,
        dryRun: true,
      };
    }

    // Controlled CLI execution (`execFile`, zero shell interpolation, bounded args & timeout)
    const args = [...exec.args, ...(req.extraArgs ?? [])];
    try {
      const { stdout, stderr } = await execFileAsync(exec.command, args, {
        cwd: resolvedCwd,
        timeout: 15_000,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      });
      return {
        ok: true,
        code: "EXECUTED",
        message: `执行器「${exec.name}」运行完成`,
        stdout: stdout.slice(0, 8192),
        stderr: stderr.slice(0, 4096),
        dryRun: false,
      };
    } catch (err) {
      return {
        ok: false,
        code: "EXECUTION_FAILED",
        message: err instanceof Error ? err.message : String(err),
        dryRun: false,
      };
    }
  }
}
