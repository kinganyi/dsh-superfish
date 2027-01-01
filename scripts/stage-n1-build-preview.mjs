#!/usr/bin/env node
// Standalone browser bundle only. Never invoke the plugin build or clean an output directory.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { PLUGIN_DIR, resolveTsdown } from "./toolchain.mjs";

const help = `用法：node scripts/stage-n1-build-preview.mjs [--entry <入口.tsx>] [--outdir <输出目录>]
默认入口：.tmp/n1-preview-entry.tsx（集成时提供，将页面挂载到 #root）
默认输出：.tmp/n1-preview/preview.html 和 preview.js；不清空目录，不写入插件 lib。`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>SuperFish Stage N1 样板预览</title>
  <style>html,body,#root{height:100%;margin:0}html{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif}</style>
  <script defer src="./preview.js"></script>
</head>
<body><div id="root"></div></body>
</html>
`;

function checkOutput(outdir) {
  // Check the closest existing ancestor too, before creating any nested directories via a junction.
  let existing = outdir;
  while (!existsSync(existing)) {
    if (dirname(existing) === existing) throw new Error("无法访问输出目录");
    existing = dirname(existing);
  }
  const physical = resolve(realpathSync(existing), relative(existing, outdir));
  const lib = join(PLUGIN_DIR, "lib");
  const libRoot = existsSync(lib) ? realpathSync(lib) : join(realpathSync(PLUGIN_DIR), "lib");
  const path = relative(libRoot, physical);
  if (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)) {
    throw new Error("预览不能写入插件 lib 目录，请指定独立输出目录");
  }
  for (const name of ["preview.html", "preview.js"]) {
    const info = lstatSync(join(outdir, name), { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error(`不能覆盖链接或目录：${name}`);
  }
}

async function bundle(entry) {
  // Resolve pnpm dependencies relative to their consumers, not the plugin's node_modules.
  const tool = resolveTsdown();
  const fromTsdown = createRequire(realpathSync(tool.entry));
  const fromWeb = createRequire(join(tool.root, "apps/web/package.json"));
  const { build } = await import(pathToFileURL(fromTsdown.resolve("rolldown")).href);
  const { output } = await build({
    input: entry,
    platform: "browser",
    write: false,
    resolve: { alias: {
      react: dirname(fromWeb.resolve("react/package.json")),
      "react-dom": dirname(fromWeb.resolve("react-dom/package.json")),
    } },
    transform: { jsx: "react-jsx", define: { "process.env.NODE_ENV": '"production"' } },
    moduleTypes: { ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl", ".jpg": "dataurl" },
    // Rolldown 1 no longer bundles CSS. Keep plain stylesheet imports inside the IIFE.
    plugins: [{
      name: "preview-inline-style",
      load(id) {
        if (!id.endsWith(".css")) return;
        const css = readFileSync(id, "utf8");
        return {
          moduleType: "js",
          moduleSideEffects: true,
          code: `document.head.appendChild(document.createElement("style")).textContent=${JSON.stringify(css)};`,
        };
      },
    }],
    output: { format: "iife", name: "StageN1Preview", codeSplitting: false, entryFileNames: "preview.js" },
    onLog(level, log, forward) {
      if (log.code === "UNRESOLVED_IMPORT") throw new Error(log.message);
      forward(level, log);
    },
  });
  if (output.length !== 1 || output[0].type !== "chunk" || output[0].imports.length) {
    throw new Error("无法生成独立脚本，请检查入口依赖与未内联的资源");
  }
  return output[0].code;
}

async function main() {
  const { values } = parseArgs({ options: {
    entry: { type: "string", default: join(PLUGIN_DIR, ".tmp/n1-preview-entry.tsx") },
    outdir: { type: "string", default: join(PLUGIN_DIR, ".tmp/n1-preview") },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) return console.log(help);
  const entry = resolve(values.entry);
  if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) {
    console.error(`找不到预览入口：${entry}。请用 --entry 指定现有的 TSX 文件。`);
    process.exitCode = 2;
    return;
  }
  const outdir = resolve(values.outdir);
  checkOutput(outdir);
  const script = await bundle(entry);
  mkdirSync(outdir, { recursive: true });
  writeFileSync(join(outdir, "preview.js"), script, "utf8");
  writeFileSync(join(outdir, "preview.html"), html, "utf8");
  console.log(`预览已生成：${join(outdir, "preview.html")}`);
}

main().catch(error => {
  console.error(`预览构建失败：${error.message}`);
  process.exitCode = 1;
});
