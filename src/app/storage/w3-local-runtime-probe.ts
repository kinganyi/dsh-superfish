/**
 * W3 设置与备份中心 · 本机运行环境探测（只读，不写库）。
 *
 * 只在用户点击「探测本机运行环境」时调用；通过短超时的 `--version` 子进程读取真实版本，
 * 找不到的项如实返回 available=false（界面显示「未检测到」），绝不填假版本号。
 * 探测只读：不安装、不修改 PATH、不写任何配置。
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export interface LocalRuntimeItem {
  readonly id: string;
  readonly name: string;
  readonly kind: "runtime" | "toolchain";
  readonly available: boolean;
  readonly version: string | null;
  readonly path: string | null;
  readonly detail: string;
}

export interface LocalRuntimeSuggestion {
  readonly id: string;
  readonly tone: "ok" | "warn" | "info";
  readonly text: string;
}

export interface LocalRuntimeProbeResult {
  readonly probedAt: string;
  readonly platform: string;
  readonly arch: string;
  readonly items: readonly LocalRuntimeItem[];
  readonly missingCount: number;
  readonly suggestions: readonly LocalRuntimeSuggestion[];
}

export interface LocalRuntimeProbeOptions {
  readonly now?: () => Date;
  readonly timeoutMs?: number;
  /** Test hook: switch off real child process probing. */
  readonly probe?: (command: string, args: readonly string[]) => { ok: boolean; output: string };
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Pure PATH scan (no `where.exe` spawn): return the first regular candidate file. */
export function findExecutableOnPath(command: string): string | null {
  const raw = process.env.PATH ?? "";
  const dirs = raw.split(process.platform === "win32" ? ";" : delimiter).filter((entry) => entry && isAbsolute(entry));
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter((ext) => ext.trim().length > 0)
          .map((ext) => ext.trim().toLowerCase())
      : [""];
  const names = process.platform === "win32" ? exts.map((ext) => `${command}${ext}`) : [command];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function defaultProbe(command: string, args: readonly string[]): { ok: boolean; output: string } {
  try {
    const result = spawnSync(command, args as string[], {
      timeout: 1500,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split(/\r?\n/)[0] ?? "";
    return { ok: result.status === 0 || output.length > 0, output: output.slice(0, 200) };
  } catch {
    return { ok: false, output: "" };
  }
}

function versionOfPython(output: string): string | null {
  const match = /Python\s+([0-9][0-9A-Za-z.+_-]*)/i.exec(output);
  return match ? match[1]! : output ? output.slice(0, 60) : null;
}

function probeOne(
  id: string,
  name: string,
  kind: "runtime" | "toolchain",
  command: string,
  args: readonly string[],
  probe: (command: string, args: readonly string[]) => { ok: boolean; output: string },
  parse: (output: string) => string | null,
): LocalRuntimeItem {
  const located = findExecutableOnPath(command);
  if (!located) {
    return { id, name, kind, available: false, version: null, path: null, detail: "未检测到" };
  }
  const result = probe(located, args);
  if (!result.ok) {
    return { id, name, kind, available: false, version: null, path: located, detail: "已找到命令但版本探测未成功" };
  }
  const version = parse(result.output);
  return {
    id,
    name,
    kind,
    available: true,
    version,
    path: located,
    detail: version ? `已检测到：${version}` : "已检测到",
  };
}

/**
 * Probe Node.js (always available — it is the host process), Python, Git and npm.
 * Results are honest: missing candidates stay `available:false` with detail 「未检测到」.
 */
export function probeLocalRuntime(options: LocalRuntimeProbeOptions = {}): LocalRuntimeProbeResult {
  const probe = options.probe ?? defaultProbe;
  const now = options.now ?? (() => new Date());

  const nodeItem: LocalRuntimeItem = {
    id: "node",
    name: "Node.js",
    kind: "runtime",
    available: true,
    version: process.version,
    path: process.execPath,
    detail: `当前宿主进程：${process.version}`,
  };

  const pythonCandidates: LocalRuntimeItem[] = [];
  for (const command of ["python", "python3", "py"]) {
    const item = probeOne(
      `python:${command}`,
      "Python",
      "runtime",
      command,
      ["--version"],
      probe,
      versionOfPython,
    );
    if (item.available) {
      pythonCandidates.push(item);
      break;
    }
    pythonCandidates.push(item);
  }
  const pythonItem =
    pythonCandidates.find((item) => item.available) ??
    ({ ...pythonCandidates[0]!, id: "python", detail: "未检测到" } as LocalRuntimeItem);

  const gitItem = probeOne(
    "git",
    "Git",
    "toolchain",
    "git",
    ["--version"],
    probe,
    (output) => (/git version\s+([0-9][0-9A-Za-z.+_-]*)/i.exec(output)?.[1] ?? output.slice(0, 60)) || null,
  );

  const npmItem = probeOne(
    "npm",
    "npm",
    "toolchain",
    "npm",
    ["--version"],
    probe,
    (output) => output.trim().split(/\r?\n/)[0]?.slice(0, 40) || null,
  );

  const items: LocalRuntimeItem[] = [nodeItem, pythonItem, gitItem, npmItem];
  const missingCount = items.filter((item) => !item.available).length;

  const suggestions: LocalRuntimeSuggestion[] = [];
  suggestions.push({
    id: "node-ok",
    tone: "ok",
    text: `Node.js ${nodeItem.version} 可用，本机 CLI 执行器可直接使用。`,
  });
  if (!pythonItem.available) {
    suggestions.push({
      id: "python-missing",
      tone: "warn",
      text: "未检测到 Python：依赖 Python 的工具暂不可用。需要时请安装 Python 3.10 及以上版本并加入 PATH 后重新探测。",
    });
  }
  if (!gitItem.available) {
    suggestions.push({
      id: "git-missing",
      tone: "warn",
      text: "未检测到 Git：依赖 Git 的代码执行器不可用。请安装 Git 并确认 git --version 可用。",
    });
  }
  if (!npmItem.available) {
    suggestions.push({
      id: "npm-missing",
      tone: "info",
      text: "未检测到 npm：仅影响需要 Node 包管理器的命令，不影响已有 Node 运行时。",
    });
  }
  if (missingCount === 0) {
    suggestions.push({ id: "all-ok", tone: "ok", text: "常用运行环境齐全，可继续到「执行器与外发」配置执行器。" });
  }

  return {
    probedAt: now().toISOString(),
    platform: process.platform,
    arch: process.arch,
    items,
    missingCount,
    suggestions,
  };
}
