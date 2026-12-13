#!/usr/bin/env node
/**
 * Local Offline Preview & Visual QA Server (`scripts/preview-server.mjs`).
 *
 * Mounts the REAL bundled `lib/index.js` (`/superfish/api/*`) and `lib/client.js`
 * (via DSH's exact `window.__ModuleLoader__.load` envelope) using local React 19
 * from DSH's pnpm store (100% offline, zero external CDN).
 *
 * Usage:
 *   node scripts/preview-server.mjs [--port 41973] --data-dir <isolated-dir>
 *   node scripts/preview-server.mjs --allow-live-write   # explicit opt-in for live prod dir
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { dshHomeDir, PLUGIN_DIR, resolveDshSourceRoot } from "./toolchain.mjs";

function parseArgs(argv) {
  let port = 41973;
  let dataDir = "";
  let allowLiveWrite = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--port" && argv[i + 1]) port = Number(argv[++i]);
    else if (argv[i] === "--data-dir" && argv[i + 1]) dataDir = resolve(argv[++i]);
    else if (argv[i] === "--allow-live-write") allowLiveWrite = true;
  }
  return { port, dataDir, allowLiveWrite };
}

function normalizePathKey(p) {
  const resolved = resolve(p).replace(/\\/g, "/");
  const trimmed = resolved.length > 3 ? resolved.replace(/\/+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function collectProductionDataDirKeys(hostDefaultDataDir) {
  const keys = new Set();
  if (typeof hostDefaultDataDir === "string" && hostDefaultDataDir.length > 0) {
    keys.add(normalizePathKey(hostDefaultDataDir));
  }
  const home = dshHomeDir();
  const dshSiblingProd = join(dirname(home), ".dsh-data", "superfish");
  keys.add(normalizePathKey(dshSiblingProd));
  const explicitProd = join(dirname(PLUGIN_DIR), "DSH-Home", ".dsh-data", "superfish");
  keys.add(normalizePathKey(explicitProd));
  return keys;
}

function findPnpmPkg(pnpmDir, prefix) {
  const entries = readdirSync(pnpmDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith(prefix))
    .map((d) => d.name)
    .sort()
    .reverse();
  return entries[0] ? join(pnpmDir, entries[0], "node_modules") : null;
}

function wrapCjsModule(id, code) {
  return `(function(){ var module = { exports: {} }; var exports = module.exports; var process = { env: { NODE_ENV: "production" } }; var require = window.__sfRequire; ${code}\n window.__sfModules[${JSON.stringify(id)}] = module.exports; })();`;
}

async function main() {
  const { port, dataDir, allowLiveWrite } = parseArgs(process.argv.slice(2));
  const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
  const defaultProdDir = hostMod.resolveDefaultDataDir();
  const resolvedDataDir = dataDir || defaultProdDir;
  const prodKeys = collectProductionDataDirKeys(defaultProdDir);

  if (prodKeys.has(normalizePathKey(resolvedDataDir)) && !allowLiveWrite) {
    console.error(
      [
        "======================================================================",
        "【安全拦截】preview-server 默认拒绝直接打开 SuperFish 生产数据目录！",
        `目标目录：${resolvedDataDir}`,
        "原因：预览服务会持有 .superfish.lock 目录锁并可能向 SQLite 写入数据，",
        "      与运行中的 DSH 桌面端冲突或导致生产库锁死。",
        "安全用法：请先拷贝一份隔离目录，或指定临时目录启动预览：",
        "  node scripts/preview-server.mjs --data-dir <隔离副本目录>",
        "如确需在停止 DSH 后直连生产库，请显式追加 --allow-live-write 参数。",
        "======================================================================",
      ].join("\n"),
    );
    process.exit(2);
  }

  const dshRoot = resolveDshSourceRoot();
  if (!dshRoot) throw new Error("Cannot locate DSH source root for offline React 19 modules");
  const pnpmDir = join(dshRoot.root, "node_modules", ".pnpm");

  const reactBase = findPnpmPkg(pnpmDir, "react@19.");
  const reactDomBase = findPnpmPkg(pnpmDir, "react-dom@19.");
  const schedulerBase = findPnpmPkg(pnpmDir, "scheduler@");
  if (!reactBase || !reactDomBase || !schedulerBase) {
    throw new Error(`Missing local React 19 / ReactDOM / scheduler under ${pnpmDir}`);
  }

  const vendorFiles = {
    "scheduler": join(schedulerBase, "scheduler", "cjs", "scheduler.production.js"),
    "react": join(reactBase, "react", "cjs", "react.production.js"),
    "react/jsx-runtime": join(reactBase, "react", "cjs", "react-jsx-runtime.production.js"),
    "react-dom": join(reactDomBase, "react-dom", "cjs", "react-dom.production.js"),
    "react-dom/client": join(reactDomBase, "react-dom", "cjs", "react-dom-client.production.js"),
  };
  for (const [k, p] of Object.entries(vendorFiles)) {
    if (!existsSync(p)) throw new Error(`Missing vendor file for ${k}: ${p}`);
  }

  const handle = hostMod.applyForTest({}, {
    dataDir: resolvedDataDir,
    aiWorkerEnabled: false,
    allowUnauthenticatedLocalOwner: true,
  });

  const vendorBundle = Object.entries(vendorFiles)
    .map(([id, filePath]) => wrapCjsModule(id, readFileSync(filePath, "utf8")))
    .join("\n;\n");

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SuperFish v2.3 — Live Console Preview</title>
  <style>
    html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
    if (new URLSearchParams(window.location.search).get("theme") === "dark") {
      document.body.setAttribute("data-ds-dark-theme", "");
    }
    window.__sfModules = Object.create(null);
    window.__sfRequire = function(id) {
      if (id in window.__sfModules) return window.__sfModules[id];
      if (id.endsWith("scheduler.production.js") || id === "scheduler") return window.__sfModules["scheduler"];
      if (id.endsWith("react-dom.production.js") || id === "react-dom") return window.__sfModules["react-dom"];
      throw new Error("Unsupported preview require: " + id);
    };
    window.__ModuleLoader__ = {
      loaded: null,
      load: function(def) { window.__ModuleLoader__.loaded = def; }
    };
  </script>
  <script src="/__preview/vendor.js"></script>
  <script src="/__preview/client.js"></script>
  <script>
    (function boot() {
      var React = window.__sfRequire("react");
      var ReactDOMClient = window.__sfRequire("react-dom/client");
      var def = window.__ModuleLoader__.loaded;
      if (!def) throw new Error("lib/client.js did not register with __ModuleLoader__");
      var exports = def.factory(window.__sfRequire);
      var registered = [];
      var ctx = {
        slots: {
          inject: function(_slot, cb) { cb(); return function(){}; },
          register: function(opts, comp) { registered.push({ opts: opts, comp: comp }); return function(){}; }
        },
        get: function() { return undefined; }
      };
      exports.apply(ctx);
      var mainEntry = registered.find(function(r) { return r.opts && r.opts.name === "main" && r.opts.key === "superfish"; });
      if (!mainEntry) throw new Error("SuperFish main slot not registered");
      window.__sfRegisteredSlots = registered.map(function(r) { return r.opts.name; });
      var root = ReactDOMClient.createRoot(document.getElementById("root"));
      root.render(React.createElement(mainEntry.comp, {}));
    })();
  </script>
</body>
</html>`;

  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url.startsWith("/superfish/api")) {
      void handle.panelHandler(req, res);
      return;
    }
    if (url === "/__preview/vendor.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(vendorBundle);
      return;
    }
    if (url === "/__preview/client.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(readFileSync(join(PLUGIN_DIR, "lib", "client.js"), "utf8"));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(JSON.stringify({ ready: true, url: `http://127.0.0.1:${port}/`, dataDir: resolvedDataDir }));
  });

  const shutdown = () => {
    server.close(() => {
      handle.dispose();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
