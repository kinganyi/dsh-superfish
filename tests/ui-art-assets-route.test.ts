/**
 * R2 统一重绘美术资产静态 HTTP 路由接入测试（`tests/ui-art-assets-route.test.ts`）。
 *
 * 覆盖：
 * - 7 个 `r2-*.webp` 发布文件真实存在、非空、sha256 与 `manifest.ts` 记录一致，
 *   且纯 Node 解析 WebP 头得到的宽高与 `width`/`height` 一致（VP8X / VP8 / VP8L 三种容器）；
 * - `sourceType` 字面量与类型均为 `'owner-created'`，新条目的 kind/pose/mood 与用途一致；
 * - `UI_RESHAPE_ART_URLS` 七个值均以 `/superfish/api/v3/final-assets/` 开头并命中白名单；
 * - 白名单精确查询拒绝空串、`..`、路径分隔符、反斜杠与未知文件名；
 * - 旧 5 个白名单资产与 `FINAL_PORTRAIT_ASSET_MAP` 原样未变（防误伤回归）；
 * - 真实 `/v3/final-assets/<file>` 路由对 7 个新文件返回 200 + image/webp + 原始字节，
 *   非白名单/穿越路径 404，非 GET/HEAD 405；
 * - `lib/portrait-assets/` 构建产物必须已构建（缺失直接判红，不静默 return/skip），含全部白名单资产
 *   且不含 `manifest.ts`，sha256 同时匹配 manifest 与 `lib/build-stamp.json` 的 artifacts 指纹；
 * - `scripts/build-artifact-check.mjs` 已列出全部白名单资产路径，其迁移/资产清单与磁盘逐文件一致，
 *   构建产物总数与迁移总数均由磁盘与真实清单动态推导（不锁易变魔法数）；
 * - 校验辅助函数变异自证：篡改 `sourceType`、`sha256` 或宽高即判 false，未篡改判 true。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  FINAL_PORTRAIT_ALLOWED_ASSETS,
  FINAL_PORTRAIT_ASSET_MAP,
  findAllowedFinalAsset,
  UI_RESHAPE_ART_URLS,
  type FinalPortraitAssetEntry,
} from "../src/client/agent/home/portrait/assets/manifest.ts";
import { handleSampleV3Request, type SampleV3Runtime } from "../src/host/routes/sample-v3-dispatch.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const ASSETS_DIR = resolve(REPO_ROOT, "src", "client", "agent", "home", "portrait", "assets");
const LIB_PORTRAIT_DIR = resolve(REPO_ROOT, "lib", "portrait-assets");
const BUILD_STAMP_PATH = resolve(REPO_ROOT, "lib", "build-stamp.json");
const BUILD_ARTIFACT_CHECK = resolve(REPO_ROOT, "scripts", "build-artifact-check.mjs");
const MIGRATIONS_SRC_DIR = resolve(REPO_ROOT, "src", "storage", "migrations");
const ASSERT_PREFIX = "/superfish/api/v3/final-assets/";

const sha256Hex = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

/** Parse a literal `const <name> = [ "..." ... ];` string array from build-artifact-check.mjs. */
function extractStringArrayConst(source: string, constName: string): string[] {
  const re = new RegExp(`const\\s+${constName}\\s*=\\s*\\[([\\s\\S]*?)\\n\\];`);
  const match = re.exec(source);
  if (!match) throw new Error(`build-artifact-check.mjs missing array literal const ${constName}`);
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
}

function readDiskSqlMigrationRelPaths(): string[] {
  const dbs = ["control", "memory", "corpus"] as const;
  const out: string[] = [];
  for (const db of dbs) {
    const dir = resolve(MIGRATIONS_SRC_DIR, db);
    expect(existsSync(dir), `migration dir must exist on disk: ${dir}`).toBe(true);
    const sqlFiles = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
    expect(sqlFiles.length, `migration dir ${db} must hold SQL files`).toBeGreaterThan(0);
    for (const name of sqlFiles) out.push(`migrations/${db}/${name}`);
  }
  return out.sort();
}

function readSourcePortraitRelPaths(): string[] {
  return readdirSync(ASSETS_DIR)
    .filter((name) => !name.endsWith(".ts"))
    .map((name) => `portrait-assets/${name}`)
    .sort();
}

function readBuildStamp(): { packageVersion: string; artifacts: Record<string, string> } {
  expect(existsSync(BUILD_STAMP_PATH), "lib/build-stamp.json must exist (run build before route asset tests)").toBe(true);
  const stamp = JSON.parse(readFileSync(BUILD_STAMP_PATH, "utf8")) as {
    packageVersion?: unknown;
    artifacts?: unknown;
  };
  expect(typeof stamp.packageVersion === "string" && stamp.packageVersion.length > 0).toBe(true);
  expect(stamp.artifacts !== null && typeof stamp.artifacts === "object" && !Array.isArray(stamp.artifacts)).toBe(true);
  return stamp as { packageVersion: string; artifacts: Record<string, string> };
}

/** Fail-closed verification of built lib/portrait-assets against manifest + build-stamp fingerprints. */
function verifyBuiltPortraitAssets(expected: readonly { file: string; sha256: string }[]): void {
  expect(
    existsSync(LIB_PORTRAIT_DIR) && statSync(LIB_PORTRAIT_DIR).isDirectory(),
    `lib/portrait-assets must be built at ${LIB_PORTRAIT_DIR} — refusing to silently pass without build artifacts`,
  ).toBe(true);
  const entries = readdirSync(LIB_PORTRAIT_DIR);
  expect(entries).not.toContain("manifest.ts");
  expect(entries).not.toContain("manifest.js");
  const stamp = readBuildStamp();
  for (const item of expected) {
    const shipped = resolve(LIB_PORTRAIT_DIR, item.file);
    expect(existsSync(shipped), item.file).toBe(true);
    expect(statSync(shipped).size, item.file).toBeGreaterThan(0);
    expect(sha256Hex(readFileSync(shipped)), `${item.file} built sha256`).toBe(item.sha256);
    expect(stamp.artifacts[`portrait-assets/${item.file}`], `${item.file} build-stamp sha256`).toBe(item.sha256);
  }
}

interface ExpectedNewAsset {
  readonly file: string;
  readonly urlKey: keyof typeof UI_RESHAPE_ART_URLS;
  readonly kind: "ui-portrait" | "ui-scene" | "ui-illustration";
  readonly mood: string | null;
  readonly width: number;
  readonly height: number;
  readonly masterFile: string;
}

/** 7 个新资产的静态预期（对应授权令映射表；sha256 动态从文件与 manifest 双核对）。 */
const NEW_ASSETS: readonly ExpectedNewAsset[] = [
  {
    file: "r2-she-golden-master.webp",
    urlKey: "sheMaster",
    kind: "ui-portrait",
    mood: "golden-master",
    width: 1067,
    height: 1600,
    masterFile: "she-golden-maid-master-v1.webp",
  },
  {
    file: "r2-she-golden-smile.webp",
    urlKey: "sheSmile",
    kind: "ui-portrait",
    mood: "golden-smile",
    width: 1067,
    height: 1600,
    masterFile: "she-golden-smile-v1.webp",
  },
  {
    file: "r2-she-golden-cutout.webp",
    urlKey: "sheCutout",
    kind: "ui-portrait",
    mood: "golden-cutout",
    width: 1105,
    height: 1600,
    masterFile: "she-golden-maid-cutout-v1.webp",
  },
  {
    file: "r2-studio-seaside-bg.webp",
    urlKey: "studioBg",
    kind: "ui-scene",
    mood: null,
    width: 1920,
    height: 1080,
    masterFile: "studio-seaside-bg.webp",
  },
  {
    file: "r2-artwork-whale-v1.webp",
    urlKey: "artworkV1",
    kind: "ui-illustration",
    mood: null,
    width: 1920,
    height: 1080,
    masterFile: "artwork-whale-cottage-v1.webp",
  },
  {
    file: "r2-artwork-whale-v2.webp",
    urlKey: "artworkV2",
    kind: "ui-illustration",
    mood: null,
    width: 1920,
    height: 1080,
    masterFile: "artwork-whale-cottage-v2.webp",
  },
  {
    file: "r2-still-life-artbook.webp",
    urlKey: "stillLife",
    kind: "ui-illustration",
    mood: null,
    width: 960,
    height: 960,
    masterFile: "still-life-artbook-v1.webp",
  },
];

/** 旧 5 个白名单发布文件与其定稿 sha256（防误伤回归基线）。 */
const LEGACY_ASSETS: Readonly<Record<string, string>> = {
  "m1-full-calm.webp": "7fc5b963d6a39209d8b0565d4294b1a202cc7dc8186f1f7e153fdb2d98438875",
  "m1-chibi-calm.webp": "9acb3b4cacd036569e014b0d9692f3cb4f78c746032fcf1ede7e0aa022b9b3ce",
  "m3-home-bg.webp": "b1e4abc4187068c0ad3d15ccbbe09399717f95bb07387af45f0c84563fc9a236",
  "m4-onboarding.webp": "bd72debcb99ffeec147c1ac64186f939dd1dd4d0f1dbe89a2a1cb8c74d5f68b2",
  "logo-golden-whale.svg": "ea107f1e20fe40290473937a11a9a68d3740c2bba2d2a2438a791e4c2aaac8ab",
};

interface WebpDimensions {
  readonly width: number;
  readonly height: number;
  readonly container: "VP8X" | "VP8" | "VP8L";
}

/**
 * 纯 Node 解析 WebP 头宽高（不依赖任何图像库）：
 * - VP8X：扩展格式，字节 24–26 为画布宽减一（24 位小端），27–29 为高减一；
 * - VP8 ：有损简单格式，起始码 0x9d 0x01 0x2a 之后 2 字节小端各取低 14 位为宽高；
 * - VP8L：无损格式，签名 0x2f 后 4 字节小端位打包，低 14 位宽减一、次 14 位高减一。
 */
function readWebpDimensions(buf: Buffer): WebpDimensions {
  if (buf.length < 30) throw new Error("WebP buffer too short");
  if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WEBP") {
    throw new Error("not a RIFF/WEBP container");
  }
  const fourcc = buf.subarray(12, 16).toString("ascii");
  if (fourcc === "VP8X") {
    return {
      width: 1 + buf.readUIntLE(24, 3),
      height: 1 + buf.readUIntLE(27, 3),
      container: "VP8X",
    };
  }
  if (fourcc === "VP8 ") {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) throw new Error("bad VP8 start code");
    return {
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
      container: "VP8",
    };
  }
  if (fourcc === "VP8L") {
    if (buf[20] !== 0x2f) throw new Error("bad VP8L signature");
    const bits = buf.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
      container: "VP8L",
    };
  }
  throw new Error(`unsupported WebP chunk fourcc: ${fourcc}`);
}

/** 白名单条目完整校验：来源标签、哈希真实性、文件存在非空、WebP 头宽高与记录一致。 */
function validateAssetEntry(entry: FinalPortraitAssetEntry, dir: string = ASSETS_DIR): boolean {
  if (entry.sourceType !== "owner-created") return false;
  if (!/^[0-9a-f]{64}$/.test(entry.sha256) || !/^[0-9a-f]{64}$/.test(entry.masterSha256)) return false;
  // 本轮 7 个 R2 资产的归档母版（.webp）与发布文件逐字节同源，母版哈希必须等于发布哈希。
  if (entry.masterFile.endsWith(".webp") && entry.masterSha256 !== entry.sha256) return false;
  if (typeof entry.file !== "string" || entry.file.length === 0) return false;
  if (entry.file.includes("..") || entry.file.includes("/") || entry.file.includes("\\") || entry.file.includes("\0")) {
    return false;
  }
  if (!entry.masterFile || entry.masterFile.includes("..") || entry.masterFile.includes("/") || entry.masterFile.includes("\\")) {
    return false;
  }
  if (!Number.isInteger(entry.width) || !Number.isInteger(entry.height) || entry.width <= 0 || entry.height <= 0) {
    return false;
  }
  const abs = resolve(dir, entry.file);
  if (dirname(abs) !== resolve(dir)) return false;
  if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size <= 0) return false;
  const buf = readFileSync(abs);
  if (sha256Hex(buf) !== entry.sha256) return false;
  if (entry.file.endsWith(".webp")) {
    try {
      const dims = readWebpDimensions(buf);
      if (dims.width !== entry.width || dims.height !== entry.height) return false;
    } catch {
      return false;
    }
  }
  return true;
}

interface MockCaptured {
  readonly status: number;
  readonly headers: Record<string, unknown>;
  readonly body: () => Buffer;
}

const PRESENCE_VIDEOS = [
  {
    file: "she-loop-5s-seedance25-v1.mp4",
    mood: "idle-loop",
    bytes: 2441215,
    sha256: "b686c706824a5c429b986dbca91d051c35a331daea7fb1f265a4f44ff429ed5c",
  },
  {
    file: "she-react-smile-v1.mp4",
    mood: "smile",
    bytes: 2537433,
    sha256: "46b4b993cdd16574c433b31448395b6026a1a0f9d8143657e7afcdf3dd3c5262",
  },
  {
    file: "she-react-listen-v1.mp4",
    mood: "listen",
    bytes: 1535539,
    sha256: "00eb7f59d7ab9ce448b00e2ad432d1acee4fd60dd64ed61103a94808ae8c7fe5",
  },
] as const;

function makeMockRouteContext(
  method: string,
  subpath: string,
  headers: Record<string, string> = {},
): { rctx: RouteContext; captured: MockCaptured } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  const state = { status: 0, headers: {} as Record<string, unknown> };
  stream.on("data", (c: Buffer | string) => chunks.push(Buffer.from(c)));
  const res = stream as unknown as RouteContext["res"];
  (res as unknown as { writeHead: (code: number, headers?: Record<string, unknown>) => unknown }).writeHead = (
    code: number,
    headers?: Record<string, unknown>,
  ) => {
    state.status = code;
    if (headers) for (const [k, v] of Object.entries(headers)) state.headers[k.toLowerCase()] = v;
    return res;
  };
  const rctx = {
    req: { method, url: `/superfish/api${subpath}`, headers },
    res,
    peer: undefined,
    method,
    subpath,
    seg: subpath.split("/").filter((s) => s.length > 0),
    sp: new URLSearchParams(),
    isOwner: true,
    sendJson: (statusCode: number, ok: boolean, data: unknown, error: { code: string; message: string } | null) => {
      state.status = statusCode;
      state.headers["content-type"] = "application/json";
      stream.end(JSON.stringify({ ok, data, error }));
    },
  } as unknown as RouteContext;
  return {
    rctx,
    captured: {
      get status() { return state.status; },
      get headers() { return state.headers; },
      body: () => Buffer.concat(chunks),
    },
  };
}

async function callFinalRoute(
  method: string,
  subpath: string,
  headers: Record<string, string> = {},
): Promise<{ handled: boolean; captured: MockCaptured }> {
  const { rctx, captured } = makeMockRouteContext(method, subpath, headers);
  const handled = await handleSampleV3Request({} as SampleV3Runtime, rctx);
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { handled, captured };
}

describe("R2 art assets: published files, provenance and WebP dimensions", () => {
  it("lists exactly the 7 new r2-*.webp entries with the expected kind/pose/mood and URL key", () => {
    for (const expected of NEW_ASSETS) {
      const entry = findAllowedFinalAsset(expected.file);
      expect(entry, expected.file).toBeDefined();
      expect(entry?.file).toBe(expected.file);
      expect(entry?.kind, expected.file).toBe(expected.kind);
      expect(entry?.pose, expected.file).toBeNull();
      expect(entry?.mood, expected.file).toBe(expected.mood);
      expect(entry?.sourceType, expected.file).toBe("owner-created");
      expect(entry?.width, expected.file).toBe(expected.width);
      expect(entry?.height, expected.file).toBe(expected.height);
      expect(entry?.masterFile, expected.file).toBe(expected.masterFile);
      expect(entry?.sha256, expected.file).toMatch(/^[0-9a-f]{64}$/);
      expect(entry?.masterSha256, expected.file).toMatch(/^[0-9a-f]{64}$/);
      // 归档源文件与本轮发布文件同源同字节，母版哈希如实等于发布哈希。
      expect(entry?.masterSha256, expected.file).toBe(entry?.sha256);
    }
    expect(FINAL_PORTRAIT_ALLOWED_ASSETS).toHaveLength(21);
    const counts = new Map<string, number>();
    for (const entry of FINAL_PORTRAIT_ALLOWED_ASSETS) counts.set(entry.file, (counts.get(entry.file) ?? 0) + 1);
    for (const [file, count] of counts) expect(count, file).toBe(1);
  });

  it("every new file exists non-empty, its real sha256 matches manifest and WebP header dimensions match", () => {
    for (const expected of NEW_ASSETS) {
      const entry = findAllowedFinalAsset(expected.file);
      expect(entry, expected.file).toBeDefined();
      if (!entry) continue;
      const abs = resolve(ASSETS_DIR, expected.file);
      expect(existsSync(abs), expected.file).toBe(true);
      expect(statSync(abs).size, expected.file).toBeGreaterThan(0);
      const buf = readFileSync(abs);
      expect(sha256Hex(buf), `${expected.file} sha256`).toBe(entry.sha256);
      const dims = readWebpDimensions(buf);
      expect(dims.width, `${expected.file} width`).toBe(entry.width);
      expect(dims.height, `${expected.file} height`).toBe(entry.height);
      expect(["VP8X", "VP8", "VP8L"]).toContain(dims.container);
      expect(validateAssetEntry(entry), expected.file).toBe(true);
    }
  });

  it("UI_RESHAPE_ART_URLS has exactly the 7 single-source URL paths resolving to whitelisted files", () => {
    const expectedUrls: Record<keyof typeof UI_RESHAPE_ART_URLS, string> = Object.fromEntries(
      NEW_ASSETS.map((item) => [item.urlKey, `${ASSERT_PREFIX}${item.file}`]),
    ) as Record<keyof typeof UI_RESHAPE_ART_URLS, string>;
    expect(UI_RESHAPE_ART_URLS).toEqual(expectedUrls);
    expect(Object.keys(UI_RESHAPE_ART_URLS).sort()).toEqual(NEW_ASSETS.map((item) => item.urlKey).sort());
    for (const [key, url] of Object.entries(UI_RESHAPE_ART_URLS)) {
      expect(url.startsWith(ASSERT_PREFIX), key).toBe(true);
      const fileName = url.slice(ASSERT_PREFIX.length);
      expect(fileName.includes("/"), key).toBe(false);
      expect(fileName.includes("\\"), key).toBe(false);
      expect(findAllowedFinalAsset(fileName)?.file, key).toBe(fileName);
    }
  });

  it("findAllowedFinalAsset rejects empty, traversal, separators and unknown names", () => {
    expect(findAllowedFinalAsset("")).toBeUndefined();
    expect(findAllowedFinalAsset("../manifest.ts")).toBeUndefined();
    expect(findAllowedFinalAsset("r2-she-golden-master.webp/extra")).toBeUndefined();
    expect(findAllowedFinalAsset("..\\foo")).toBeUndefined();
    expect(findAllowedFinalAsset("not-exists.webp")).toBeUndefined();
    expect(findAllowedFinalAsset("r2-not-in-list.webp")).toBeUndefined();
    expect(findAllowedFinalAsset("..%2Fr2-she-golden-master.webp")).toBeUndefined();
    expect(findAllowedFinalAsset("r2-she-golden-master.webp\0")).toBeUndefined();
  });

  it("keeps the legacy 5 whitelisted assets and FINAL_PORTRAIT_ASSET_MAP untouched", () => {
    for (const [file, expectedSha] of Object.entries(LEGACY_ASSETS)) {
      const entry = findAllowedFinalAsset(file);
      expect(entry, file).toBeDefined();
      expect(entry?.sha256, file).toBe(expectedSha);
      expect(entry?.sourceType, file).toBe("owner-created");
      const abs = resolve(ASSETS_DIR, file);
      expect(existsSync(abs), file).toBe(true);
      expect(sha256Hex(readFileSync(abs)), file).toBe(expectedSha);
    }
    expect(FINAL_PORTRAIT_ASSET_MAP).toEqual({
      "full:calm": "/superfish/api/v3/final-assets/m1-full-calm.webp",
      "chibi:calm": "/superfish/api/v3/final-assets/m1-chibi-calm.webp",
    });
    expect(Object.keys(FINAL_PORTRAIT_ASSET_MAP).sort()).toEqual(["chibi:calm", "full:calm"]);
  });
});

describe("R2 art assets: validation helper mutation self-proof", () => {
  it("accepts an untampered entry but rejects a tampered sourceType, sha256 or dimension", () => {
    const base = findAllowedFinalAsset("r2-she-golden-master.webp");
    expect(base).toBeDefined();
    if (!base) return;
    expect(validateAssetEntry(base)).toBe(true);

    const badSourceType = { ...base, sourceType: "generated" as unknown as FinalPortraitAssetEntry["sourceType"] };
    expect(validateAssetEntry(badSourceType)).toBe(false);

    const flipped = base.sha256.endsWith("0") ? "1" : "0";
    const badSha = { ...base, sha256: `${base.sha256.slice(0, -1)}${flipped}` };
    expect(badSha.sha256).not.toBe(base.sha256);
    expect(validateAssetEntry(badSha)).toBe(false);

    const badWidth = { ...base, width: base.width + 1 };
    expect(validateAssetEntry(badWidth)).toBe(false);

    const badMasterSha = { ...base, masterSha256: "0".repeat(64) };
    expect(validateAssetEntry(badMasterSha)).toBe(false);
  });
});

describe("R2 art assets: real /v3/final-assets route serving and build artifact list", () => {
  it("serves every new r2 file with 200, image/webp headers and exact bytes; HEAD works", async () => {
    for (const expected of NEW_ASSETS) {
      const entry = findAllowedFinalAsset(expected.file);
      expect(entry, expected.file).toBeDefined();
      if (!entry) continue;
      const abs = resolve(ASSETS_DIR, expected.file);
      const diskBuf = readFileSync(abs);

      const { handled, captured } = await callFinalRoute("GET", `/v3/final-assets/${expected.file}`);
      expect(handled, expected.file).toBe(true);
      expect(captured.status, expected.file).toBe(200);
      expect(captured.headers["content-type"], expected.file).toBe("image/webp");
      expect(captured.headers["cache-control"], expected.file).toBe("public, max-age=300");
      expect(captured.headers["x-content-type-options"], expected.file).toBe("nosniff");
      expect(Number(captured.headers["content-length"]), expected.file).toBe(diskBuf.length);
      const body = captured.body();
      expect(body.length, expected.file).toBe(diskBuf.length);
      expect(body.equals(diskBuf), expected.file).toBe(true);
      expect(sha256Hex(body), expected.file).toBe(entry.sha256);

      const head = await callFinalRoute("HEAD", `/v3/final-assets/${expected.file}`);
      expect(head.captured.status, expected.file).toBe(200);
      expect(head.captured.headers["content-type"], expected.file).toBe("image/webp");
      expect(Number(head.captured.headers["content-length"]), expected.file).toBe(diskBuf.length);
      expect(head.captured.body().length, expected.file).toBe(0);
    }
  });

  it("returns 404 for non-whitelisted and traversal paths, 405 for non-read methods", async () => {
    const badPaths = [
      "/v3/final-assets/r2-not-in-list.webp",
      "/v3/final-assets/manifest.ts",
      "/v3/final-assets/../manifest.ts",
      "/v3/final-assets/..%2Fmanifest.ts",
      "/v3/final-assets/r2-she-golden-master.webp/extra",
      "/v3/final-assets",
    ];
    for (const p of badPaths) {
      const { handled, captured } = await callFinalRoute("GET", p);
      expect(handled, p).toBe(true);
      expect(captured.status, p).toBe(404);
      const json = JSON.parse(captured.body().toString("utf8")) as { ok: boolean; error: { code: string } };
      expect(json.ok, p).toBe(false);
      expect(json.error.code, p).toBe("FINAL_ASSET_NOT_FOUND");
    }
    const post = await callFinalRoute("POST", "/v3/final-assets/r2-she-golden-master.webp");
    expect(post.captured.status).toBe(405);
  });

  it("build-artifact-check lists every source portrait asset and disk SQL migration, and lib ships them with matching fingerprints", () => {
    const checkText = readFileSync(BUILD_ARTIFACT_CHECK, "utf8");
    for (const expected of NEW_ASSETS) {
      expect(checkText, expected.file).toContain(`"portrait-assets/${expected.file}"`);
    }
    const requiredBuildArtifacts = extractStringArrayConst(checkText, "requiredBuildArtifacts");
    const requiredMigrations = extractStringArrayConst(checkText, "requiredMigrations");
    expect(requiredBuildArtifacts.length).toBeGreaterThan(0);
    expect(requiredMigrations.length).toBeGreaterThan(0);
    expect(new Set(requiredBuildArtifacts).size).toBe(requiredBuildArtifacts.length);
    expect(new Set(requiredMigrations).size).toBe(requiredMigrations.length);

    // Dynamic totals derived from disk & real manifests (never hardcoded magic totals).
    const diskMigrations = readDiskSqlMigrationRelPaths();
    expect([...requiredMigrations].sort()).toEqual(diskMigrations);

    const sourcePortrait = readSourcePortraitRelPaths();
    const whitelistPortrait = FINAL_PORTRAIT_ALLOWED_ASSETS.map((entry) => `portrait-assets/${entry.file}`).sort();
    expect(sourcePortrait.length).toBeGreaterThan(0);
    expect(whitelistPortrait).toEqual(sourcePortrait);
    const scriptPortrait = requiredBuildArtifacts.filter((rel) => rel.startsWith("portrait-assets/")).sort();
    expect(scriptPortrait).toEqual(sourcePortrait);

    // Script composes its full manifest dynamically from the two lists and checks build-stamp keys against it.
    expect(checkText).toContain("const requiredArtifacts = [...requiredBuildArtifacts, ...requiredMigrations];");
    expect(checkText).toContain("stampedKeys.length === requiredArtifacts.length");
    const expectedArtifactTotal = requiredBuildArtifacts.length + requiredMigrations.length;
    const stamp = readBuildStamp();
    expect(Object.keys(stamp.artifacts).length).toBe(expectedArtifactTotal);
    expect(Object.keys(stamp.artifacts).sort()).toEqual(
      [...requiredBuildArtifacts, ...requiredMigrations].sort(),
    );
    const nonPortraitNonMigrationStampKeys = Object.keys(stamp.artifacts).filter(
      (key) => !key.startsWith("portrait-assets/") && !key.startsWith("migrations/"),
    );
    expect(nonPortraitNonMigrationStampKeys.length + sourcePortrait.length + diskMigrations.length).toBe(expectedArtifactTotal);
    const pkgVersion = (JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as { version: string }).version;
    expect(stamp.packageVersion).toBe(pkgVersion);

    // Fail-closed build artifact presence + sha256 + build-stamp fingerprint verification (no silent return).
    verifyBuiltPortraitAssets(FINAL_PORTRAIT_ALLOWED_ASSETS.map((entry) => ({ file: entry.file, sha256: entry.sha256 })));
    for (const expected of NEW_ASSETS) {
      expect(requiredBuildArtifacts).toContain(`portrait-assets/${expected.file}`);
    }
  });
});

describe("presence video assets: whitelist, real bytes and MP4 headers", () => {
  it("registers exactly 3 owner-created presence-video entries with real sha256 and 786x1178", () => {
    for (const expected of PRESENCE_VIDEOS) {
      const entry = findAllowedFinalAsset(expected.file);
      expect(entry, expected.file).toBeDefined();
      expect(entry?.kind, expected.file).toBe("presence-video");
      expect(entry?.pose, expected.file).toBe("full");
      expect(entry?.mood, expected.file).toBe(expected.mood);
      expect(entry?.sourceType, expected.file).toBe("owner-created");
      expect(entry?.width, expected.file).toBe(786);
      expect(entry?.height, expected.file).toBe(1178);
      expect(entry?.sha256, expected.file).toBe(expected.sha256);
      expect(entry?.masterFile, expected.file).toBe(expected.file);
      expect(entry?.masterSha256, expected.file).toBe(expected.sha256);
      const abs = resolve(ASSETS_DIR, expected.file);
      expect(existsSync(abs), expected.file).toBe(true);
      const buf = readFileSync(abs);
      expect(buf.length, expected.file).toBe(expected.bytes);
      expect(sha256Hex(buf), expected.file).toBe(expected.sha256);
      expect(buf.subarray(4, 8).toString("ascii"), expected.file).toBe("ftyp");
      expect(validateAssetEntry(entry as FinalPortraitAssetEntry), expected.file).toBe(true);
    }
  });

  it("serves mp4 as video/mp4 with 200 full bytes and accept-ranges, and HEAD without a body", async () => {
    for (const expected of PRESENCE_VIDEOS) {
      const diskBuf = readFileSync(resolve(ASSETS_DIR, expected.file));
      const full = await callFinalRoute("GET", `/v3/final-assets/${expected.file}`);
      expect(full.handled, expected.file).toBe(true);
      expect(full.captured.status, expected.file).toBe(200);
      expect(full.captured.headers["content-type"], expected.file).toBe("video/mp4");
      expect(full.captured.headers["accept-ranges"], expected.file).toBe("bytes");
      expect(Number(full.captured.headers["content-length"]), expected.file).toBe(diskBuf.length);
      expect(full.captured.headers["content-range"], expected.file).toBeUndefined();
      const body = full.captured.body();
      expect(body.length, expected.file).toBe(diskBuf.length);
      expect(body.equals(diskBuf), expected.file).toBe(true);
      expect(sha256Hex(body), expected.file).toBe(expected.sha256);

      const head = await callFinalRoute("HEAD", `/v3/final-assets/${expected.file}`);
      expect(head.captured.status, expected.file).toBe(200);
      expect(head.captured.headers["content-type"], expected.file).toBe("video/mp4");
      expect(Number(head.captured.headers["content-length"]), expected.file).toBe(diskBuf.length);
      expect(head.captured.body().length, expected.file).toBe(0);
    }
  });

  it("returns 206 with exact bytes for Range bytes=0-1023 and open-ended ranges", async () => {
    const file = "she-loop-5s-seedance25-v1.mp4";
    const diskBuf = readFileSync(resolve(ASSETS_DIR, file));
    const first = await callFinalRoute("GET", `/v3/final-assets/${file}`, { range: "bytes=0-1023" });
    expect(first.captured.status).toBe(206);
    expect(first.captured.headers["content-type"]).toBe("video/mp4");
    expect(first.captured.headers["accept-ranges"]).toBe("bytes");
    expect(first.captured.headers["content-range"]).toBe(`bytes 0-1023/${diskBuf.length}`);
    expect(Number(first.captured.headers["content-length"])).toBe(1024);
    const firstBody = first.captured.body();
    expect(firstBody.length).toBe(1024);
    expect(firstBody.equals(diskBuf.subarray(0, 1024))).toBe(true);

    const tailStart = 4096;
    const tail = await callFinalRoute("GET", `/v3/final-assets/${file}`, { range: `bytes=${tailStart}-` });
    expect(tail.captured.status).toBe(206);
    expect(tail.captured.headers["content-range"]).toBe(`bytes ${tailStart}-${diskBuf.length - 1}/${diskBuf.length}`);
    expect(Number(tail.captured.headers["content-length"])).toBe(diskBuf.length - tailStart);
    expect(tail.captured.body().equals(diskBuf.subarray(tailStart))).toBe(true);

    // HTTP 允许 end 超出文件末尾时收窄到最后一字节。
    const clamped = await callFinalRoute("GET", `/v3/final-assets/${file}`, {
      range: `bytes=${diskBuf.length - 10}-${diskBuf.length + 500}`,
    });
    expect(clamped.captured.status).toBe(206);
    expect(clamped.captured.headers["content-range"]).toBe(`bytes ${diskBuf.length - 10}-${diskBuf.length - 1}/${diskBuf.length}`);
    expect(clamped.captured.body().length).toBe(10);
  });

  it("returns 416 with content-range bytes */size for out-of-range or malformed Range headers", async () => {
    const file = "she-react-smile-v1.mp4";
    const size = statSync(resolve(ASSETS_DIR, file)).size;
    const badRanges = [
      `bytes=${size}-`,
      `bytes=${size + 10}-${size + 20}`,
      "bytes=200-100",
      "bytes=-0",
      "bytes=abc-def",
      "items=0-10",
      "bytes=0-1, 4-5",
    ];
    for (const range of badRanges) {
      const res = await callFinalRoute("GET", `/v3/final-assets/${file}`, { range });
      expect(res.captured.status, range).toBe(416);
      expect(res.captured.headers["content-range"], range).toBe(`bytes */${size}`);
      expect(res.captured.headers["accept-ranges"], range).toBe("bytes");
      const json = JSON.parse(res.captured.body().toString("utf8")) as {
        ok: boolean;
        data: unknown;
        error: { code: string; message: string };
      };
      expect(json.ok, range).toBe(false);
      expect(json.data, range).toBeNull();
      expect(json.error.code, range).toBe("RANGE_NOT_SATISFIABLE");
      expect(json.error.message, range).toBe("请求的字节范围无效");
    }
  });

  it("keeps 404/405 security checks intact when a Range header is present", async () => {
    const post = await callFinalRoute("POST", "/v3/final-assets/she-loop-5s-seedance25-v1.mp4", { range: "bytes=0-10" });
    expect(post.captured.status).toBe(405);
    const traversal = await callFinalRoute("GET", "/v3/final-assets/../manifest.ts", { range: "bytes=0-10" });
    expect(traversal.captured.status).toBe(404);
    const unknown = await callFinalRoute("GET", "/v3/final-assets/not-in-list.mp4", { range: "bytes=0-10" });
    expect(unknown.captured.status).toBe(404);
  });

  it("build-artifact-check lists all 3 mp4 paths and lib/portrait-assets ships them with matching fingerprints", () => {
    const checkText = readFileSync(BUILD_ARTIFACT_CHECK, "utf8");
    const requiredBuildArtifacts = extractStringArrayConst(checkText, "requiredBuildArtifacts");
    for (const expected of PRESENCE_VIDEOS) {
      expect(checkText, expected.file).toContain(`"portrait-assets/${expected.file}"`);
      expect(requiredBuildArtifacts).toContain(`portrait-assets/${expected.file}`);
    }
    verifyBuiltPortraitAssets(PRESENCE_VIDEOS.map((v) => ({ file: v.file, sha256: v.sha256 })));
  });
});
