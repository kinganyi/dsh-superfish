/**
 * KR delivery evidence verifier (`src/app/kr-delivery-verifier.ts`).
 *
 * Deterministic server-side evidence checks (NOT acceptance — only Owner accepts):
 *  - `link`: pure http/https syntax validation (never fetched; no SSRF).
 *  - `path`: the engine resolves the evidence roots and hands them in as `roots` with
 *    purpose='artifacts': Owner-configured artifacts directories plus each project session's own
 *    workspace (materialized `sf_project_roots` rows). The target must resolve inside one of those
 *    roots after realpath() on BOTH root and target (defeats symlink / junction escapes), must be
 *    a regular non-empty file under the size cap; SHA-256 is streamed in 1 MiB chunks (the file is
 *    never copied or loaded whole). A root that disappears / is unreadable never grants access.
 *
 * Returns structured codes: ARTIFACT_AREA_NOT_BOUND / OUTSIDE_ARTIFACT_AREA / NOT_A_FILE /
 * EMPTY_FILE / TOO_LARGE / HASH_FAILED / INVALID_LINK_TARGET / INVALID_ARTIFACT_PATH.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  DEFAULT_KR_ARTIFACT_MAX_BYTES,
  validateArtifactTargetSyntax,
  validateLinkTarget,
  type KrDeliveryVerifierPort,
  type KrDeliveryVerifyInput,
  type KrDeliveryVerifyResult,
} from "../domain/kr-governance.ts";

const HASH_CHUNK_BYTES = 1024 * 1024;

function insideRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel);
}

function normalizeMaxBytes(raw: unknown): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (Number.isFinite(num) && num >= 1) return Math.floor(num);
  return DEFAULT_KR_ARTIFACT_MAX_BYTES;
}

export function resolveKrArtifactMaxBytes(configured?: number): number {
  if (typeof configured === "number" && Number.isFinite(configured) && configured >= 1) {
    return Math.floor(configured);
  }
  const env = process.env.SUPERFISH_KR_ARTIFACT_MAX_BYTES;
  if (typeof env === "string" && env.trim().length > 0) {
    const parsed = Number(env);
    if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed);
  }
  return DEFAULT_KR_ARTIFACT_MAX_BYTES;
}

function hashFileStreaming(
  filePath: string,
  maxBytes: number,
): { readonly ok: true; readonly sha256: string; readonly sizeBytes: number; readonly mtimeMs: number }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return { ok: false, code: "NOT_A_FILE", message: "成果文件不存在或无法打开（请检查是否已被删除/移动）" };
  }
  try {
    let before;
    try {
      before = fstatSync(fd);
    } catch {
      return { ok: false, code: "HASH_FAILED", message: "无法读取成果文件元数据" };
    }
    if (!before.isFile()) {
      return { ok: false, code: "NOT_A_FILE", message: "成果路径必须是普通文件，不接受目录或特殊文件" };
    }
    if (before.size <= 0) {
      return { ok: false, code: "EMPTY_FILE", message: "成果文件为 0 字节，不能作为有效交付证据" };
    }
    if (before.size > maxBytes) {
      return {
        ok: false,
        code: "TOO_LARGE",
        message: `成果文件大小 ${before.size} 字节超过上限 ${maxBytes} 字节`,
      };
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(1, before.size)));
    let total = 0;
    try {
      for (;;) {
        const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
        if (bytesRead <= 0) break;
        total += bytesRead;
        if (total > maxBytes) {
          return { ok: false, code: "TOO_LARGE", message: `成果文件超过上限 ${maxBytes} 字节` };
        }
        hash.update(buffer.subarray(0, bytesRead));
      }
      const after = fstatSync(fd);
      if (total !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        return { ok: false, code: "HASH_FAILED", message: "成果文件在计算 SHA-256 期间发生变化，请重试" };
      }
      return {
        ok: true,
        sha256: hash.digest("hex"),
        sizeBytes: before.size,
        mtimeMs: Math.round(before.mtimeMs),
      };
    } catch {
      return { ok: false, code: "HASH_FAILED", message: "流式计算成果文件 SHA-256 失败" };
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Verifies one delivery target against the project's artifact roots (never copies the file).
 */
export function verifyKrDeliveryTarget(
  input: KrDeliveryVerifyInput,
  options?: { readonly maxFileSizeBytes?: number },
): KrDeliveryVerifyResult {
  const maxBytes = normalizeMaxBytes(options?.maxFileSizeBytes);
  if (input.kind === "link") {
    const res = validateLinkTarget(input.target);
    if (!res.ok) return res;
    return { ok: true, kind: "link", targetUrl: res.targetUrl };
  }
  if (input.kind !== "path") {
    return { ok: false, code: "INVALID_DELIVERY_KIND", message: "交付类型仅支持 link / path" };
  }
  const syntax = validateArtifactTargetSyntax(input.target);
  if (!syntax.ok) return syntax;
  const artifactRoots = input.roots.filter((r) => r.purpose === "artifacts");
  if (artifactRoots.length === 0) {
    return {
      ok: false,
      code: "ARTIFACT_AREA_NOT_BOUND",
      message: "项目尚无可用会话工作区且未配置成果区目录，无法提交文件路径证据",
    };
  }

  let accessibleRoots = 0;
  let sawOutside = false;
  let sawNotAFile = false;
  let lastOutsideMessage = "";
  let lastNotAFileMessage = "";

  for (const root of artifactRoots) {
    let realRoot: string;
    try {
      realRoot = realpathSync(root.path);
      if (!statSync(realRoot).isDirectory()) continue;
    } catch {
      continue;
    }
    accessibleRoots += 1;

    let candidate: string;
    if (syntax.absolute) {
      candidate = resolve(syntax.target);
      if (!insideRoot(realRoot, candidate)) continue;
    } else {
      candidate = resolve(realRoot, syntax.target);
      if (!insideRoot(realRoot, candidate)) {
        sawOutside = true;
        if (!lastOutsideMessage) {
          lastOutsideMessage = "成果文件不在本项目会话工作区或已配置成果区目录内（不能把根目录本身当作成果文件）";
        }
        continue;
      }
    }

    let realTarget: string;
    try {
      realTarget = realpathSync(candidate);
    } catch {
      sawNotAFile = true;
      lastNotAFileMessage = "成果文件不存在（或无法解析其真实路径）";
      continue;
    }
    if (!insideRoot(realRoot, realTarget)) {
      sawOutside = true;
      lastOutsideMessage = "成果文件的真实路径（realpath）不在本项目会话工作区或已配置成果区目录内（symlink/junction 逃逸被拒绝）";
      continue;
    }
    let st;
    try {
      st = statSync(realTarget);
    } catch {
      sawNotAFile = true;
      continue;
    }
    if (!st.isFile()) {
      sawNotAFile = true;
      lastNotAFileMessage = "成果路径必须是普通文件，不能是目录";
      continue;
    }
    if (st.size <= 0) {
      return { ok: false, code: "EMPTY_FILE", message: "成果文件为 0 字节，不能作为有效交付证据" };
    }
    if (st.size > maxBytes) {
      return {
        ok: false,
        code: "TOO_LARGE",
        message: `成果文件大小 ${st.size} 字节超过上限 ${maxBytes} 字节`,
      };
    }
    const hashed = hashFileStreaming(realTarget, maxBytes);
    if (!hashed.ok) return hashed;
    const rel = relative(realRoot, realTarget);
    return {
      ok: true,
      kind: "path",
      rootId: root.rootId,
      relPath: rel.split(sep).join("/"),
      absPath: realTarget,
      sha256: hashed.sha256,
      sizeBytes: hashed.sizeBytes,
      mtimeMs: hashed.mtimeMs,
    };
  }

  if (accessibleRoots === 0) {
    return {
      ok: false,
      code: "ARTIFACT_AREA_NOT_BOUND",
      message: "项目的会话工作区与已配置成果区目录当前均不存在或不可访问，无法核验文件路径证据",
    };
  }
  if (sawOutside) {
    return {
      ok: false,
      code: "OUTSIDE_ARTIFACT_AREA",
      message: lastOutsideMessage || "成果文件不在本项目会话工作区或已配置成果区目录内（允许相对路径或范围内的绝对路径）",
    };
  }
  if (sawNotAFile) {
    return { ok: false, code: "NOT_A_FILE", message: lastNotAFileMessage || "成果路径不存在或不是普通文件" };
  }
  return {
    ok: false,
    code: "OUTSIDE_ARTIFACT_AREA",
    message: "成果文件不在本项目会话工作区或已配置成果区目录内（允许相对路径或范围内的绝对路径）",
  };
}

/** Validates that an Owner-configured extra artifacts root is an existing real directory; returns realpath. */
export function verifyKrArtifactRoot(path: string): { readonly ok: true; readonly realPath: string } | { readonly ok: false; readonly code: string; readonly message: string } {
  if (typeof path !== "string" || path.trim().length === 0) {
    return { ok: false, code: "ARTIFACT_ROOT_NOT_FOUND", message: "成果区目录路径不能为空" };
  }
  if (path.includes("\0")) {
    return { ok: false, code: "ARTIFACT_ROOT_NOT_DIRECTORY", message: "成果区目录路径包含非法字符" };
  }
  let real: string;
  try {
    real = realpathSync(path.trim());
  } catch {
    return { ok: false, code: "ARTIFACT_ROOT_NOT_FOUND", message: `成果区目录不存在：${path.trim()}` };
  }
  let st;
  try {
    st = statSync(real);
  } catch {
    return { ok: false, code: "ARTIFACT_ROOT_NOT_FOUND", message: `成果区目录不可访问：${path.trim()}` };
  }
  if (!st.isDirectory()) {
    return { ok: false, code: "ARTIFACT_ROOT_NOT_DIRECTORY", message: "artifacts 成果区必须是真实存在的目录，不能是文件" };
  }
  return { ok: true, realPath: real };
}

export function createKrDeliveryVerifier(options?: { readonly maxFileSizeBytes?: number }): KrDeliveryVerifierPort {
  const maxFileSizeBytes = normalizeMaxBytes(options?.maxFileSizeBytes);
  return {
    maxFileSizeBytes,
    verifyDelivery(input: KrDeliveryVerifyInput): KrDeliveryVerifyResult {
      return verifyKrDeliveryTarget(input, { maxFileSizeBytes });
    },
    verifyArtifactRoot: verifyKrArtifactRoot,
  };
}
