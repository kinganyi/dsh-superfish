#!/usr/bin/env node
/**
 * Gate-Sample 3.0 隔离预览种子脚本。
 *
 * Usage:
 *   node scripts/seed-3.0-preview.mjs --tag s3-gate-sample --art-dir <美术初稿目录>
 *
 * 只在 <repo>/.tmp/project-library-<tag>/ 这个隔离目录里造三库（control user_version = 54）
 * 与三个样板的合成种子；绝不接触生产数据目录。--art-dir 必须由调用方显式传入，
 * 本脚本不含任何本机绝对路径。
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { isMainModule, parseCliArgs } from "./lib/cli.mjs";
import { PLUGIN_DIR } from "./toolchain.mjs";
import {
  applyForTest,
  ensureArtifactSampleSchema,
  seedSample1Preview,
  ensureSample2Schema,
  seedSample2Preview,
  ensureSelfAndOnboardingSchema,
  seedSample3Preview,
} from "../lib/index.js";

const SYNTHETIC_DIR_RE = /^project-library-[A-Za-z0-9_-]+$/i;

const ART_COPY_MAP = [
  ["m1-full-calm-v1-pad1080x1920.png", "m1-full.png"],
  ["m1-chibi-calm-v1-sq800.png", "m1-chibi.png"],
  ["m3-home-bg-pure-sunburst-v1-1600x900.png", "m3-home-bg.png"],
  ["m4-onboarding-seedream-v1-alpha-800.png", "m4-onboarding.png"],
  ["m4-onboarding-seedream-v1-fade-800.png", "m4-onboarding-fade.png"],
  ["logo-golden-whale.svg", "logo-golden-whale.svg"],
  ["logo-golden-whale.png", "logo-golden-whale.png"],
];

const SEED_CLI = {
  tag: { type: "string", default: "s3-gate-sample" },
  "art-dir": { type: "string", default: "" },
};

function fail(message) {
  console.error(`seed-3.0-preview: ${message}`);
  process.exit(1);
}

function countRows(db, table) {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
    return Number(row?.n ?? 0);
  } catch {
    return -1;
  }
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2), SEED_CLI);
  if (!parsed.ok) fail(parsed.error.message);
  const tag = parsed.values.tag;
  const artDir = parsed.values["art-dir"];
  if (!artDir) fail("missing --art-dir <美术初稿目录>");
  const absArtDir = resolve(artDir);
  if (!existsSync(absArtDir) || !statSync(absArtDir).isDirectory()) fail(`--art-dir not found: ${absArtDir}`);

  const dirName = `project-library-${tag}`;
  if (!SYNTHETIC_DIR_RE.test(dirName)) fail(`bad --tag: directory name must match project-library-[A-Za-z0-9_-]+ (${dirName})`);
  const tmpRoot = join(PLUGIN_DIR, ".tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const dataDir = join(tmpRoot, dirName);
  if (existsSync(dataDir)) {
    const st = lstatSync(dataDir);
    if (st.isSymbolicLink() || !st.isDirectory()) fail(`refusing to replace non-directory: ${dataDir}`);
    rmSync(dataDir, { recursive: true, force: true });
  }
  mkdirSync(dataDir, { recursive: true });
  const previewAssetsDir = join(dataDir, "preview-assets");
  mkdirSync(previewAssetsDir, { recursive: true });
  for (const [srcName, dstName] of ART_COPY_MAP) {
    const src = join(absArtDir, srcName);
    const dst = join(previewAssetsDir, dstName);
    if (!existsSync(src)) fail(`missing art source: ${src}`);
    copyFileSync(src, dst);
    if (!existsSync(dst) || statSync(dst).size === 0) fail(`copied art is empty: ${dst}`);
  }

  const ffmpegProbe = spawnSync("ffmpeg", ["-version"], { encoding: "utf8", timeout: 8000 });
  const ffmpegAvailable = ffmpegProbe.status === 0;

  const h = applyForTest({}, { dataDir, aiWorkerEnabled: false, allowUnauthenticatedLocalOwner: false });
  try {
    const db = h.engine.storage.controlDb;
    const controlUserVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
    if (controlUserVersion !== 54) {
      throw new Error(`control user_version expected 54 after formal migrations, got ${controlUserVersion}`);
    }

    ensureArtifactSampleSchema(db);
    const s1 = seedSample1Preview(db, { mediaDir: join(dataDir, "seed-media") });
    ensureSample2Schema(db);
    seedSample2Preview(db);
    ensureSelfAndOnboardingSchema(db);
    const s3 = seedSample3Preview(db, dataDir);

    const counts = {
      artProjects: countRows(db, "sf_art_v3_projects"),
      artKrs: countRows(db, "sf_art_v3_krs"),
      artAnnotations: countRows(db, "sf_art_v3_annotations"),
      s2Bots: countRows(db, "sf_s2_bot_runtime"),
      s2SteeringMessages: countRows(db, "sf_s2_steering_messages"),
      s3HomeInbox: countRows(db, "sf_os_home_inbox"),
      s3ScanRuns: countRows(db, "sf_ob3_scan_runs"),
      s3IngestRuns: countRows(db, "sf_ingest_runs"),
      syntheticSessionFiles: s3.sessionFileCount,
      syntheticWorkspaceDirs: s3.workspaceDirCount,
      mediaMode: s1.mediaMode,
    };
    const out = {
      ok: true,
      dataDir,
      controlUserVersion,
      counts,
      ffmpeg: ffmpegAvailable,
      artFiles: readdirSync(previewAssetsDir).length,
    };
    console.log(JSON.stringify(out));
  } finally {
    await h.disposeAsync();
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
  });
}
