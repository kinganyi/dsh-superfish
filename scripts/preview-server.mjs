#!/usr/bin/env node
/**
 * Local Offline Preview & Visual QA Server (`scripts/preview-server.mjs`).
 *
 * Mounts the REAL bundled `lib/index.js` (`/superfish/api/*`) and `lib/client.js`
 * (via DSH's exact `window.__ModuleLoader__.load` envelope) using local React 19
 * from DSH's pnpm store (100% offline, zero external CDN).
 *
 * Safety model (fail-closed):
 *   - Only freshly seeded synthetic preview directories under `<plugin>/.tmp/project-library-*`
 *     are accepted, verified through realpath so junctions / 8.3 aliases cannot escape.
 *   - Production data is never opened; `--allow-live-write` was removed.
 *   - The host's unauthenticated-local-owner switch stays off. The preview layer bridges a
 *     per-process HttpOnly SameSite=Strict cookie, checks Host and same-origin Origin/Referer
 *     on writes, then passes a synthetic preview principal to the panel handler.
 *
 * Usage:
 *   node scripts/seed-companion-preview.mjs --library
 *   node scripts/preview-server.mjs [--port 41973] --data-dir <printed-project-library-dir>
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainModule, parseCliArgs } from "./lib/cli.mjs";
import { PLUGIN_DIR, resolveDshSourceRoot } from "./toolchain.mjs";

// Cookies on loopback share a host even when isolated previews use different ports.
const PREVIEW_COOKIE_PREFIX = "sf_preview_session_";
const SYNTHETIC_DIR_RE = /^project-library-[A-Za-z0-9_-]+$/i;
const PREVIEW_CLI = {
  port: { type: "string", default: "41973" },
  "data-dir": { type: "string", default: "" },
  "allow-live-write": { type: "boolean" },
};

function failUsage(message) {
  console.error(`preview-server: ${message}`);
  process.exit(2);
}

function parsePreviewArgs(argv) {
  const parsed = parseCliArgs(argv, PREVIEW_CLI);
  if (!parsed.ok) failUsage(parsed.error.message);
  const port = Number(parsed.values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    failUsage(`--port must be an integer between 0 and 65535 (got ${JSON.stringify(parsed.values.port)})`);
  }
  return { port, dataDir: parsed.values["data-dir"], allowLiveWrite: parsed.values["allow-live-write"] };
}

function stripLongPathPrefix(value) {
  return value.startsWith("\\\\?\\") ? value.slice(4) : value;
}

function lexicalKey(value) {
  const abs = resolve(value);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function realPathKey(value) {
  return lexicalKey(stripLongPathPrefix(realpathSync.native(value)));
}

function failClosed(message) {
  console.error(
    [
      "======================================================================",
      "【安全拦截】preview-server 只允许打开隔离的合成试读目录，已拒绝启动。",
      message,
      "请先运行：node scripts/seed-companion-preview.mjs --library",
      "然后仅使用其输出的 --data-dir 路径启动；生产目录与 --allow-live-write 不再受支持。",
      "======================================================================",
    ].join("\n"),
  );
  process.exit(2);
}

/**
 * Accept only a directly seeded directory under `<plugin>/.tmp/project-library-*`.
 * Realpath validation blocks Windows junctions / symlinks / 8.3 aliases escaping the sandbox.
 */
function resolveIsolatedSyntheticDataDir(rawDataDir) {
  if (!rawDataDir) failClosed("缺少 --data-dir：预览必须使用专门生成的隔离合成数据目录。");
  const allowedRoot = resolve(PLUGIN_DIR, ".tmp");
  if (!existsSync(allowedRoot) || !statSync(allowedRoot).isDirectory()) {
    failClosed("隔离预览根目录不存在（应先运行 seed-companion-preview.mjs）。");
  }
  if (lstatSync(allowedRoot).isSymbolicLink()) {
    failClosed("隔离预览根目录是符号链接或目录联接，拒绝跟随。");
  }
  const allowedRootReal = stripLongPathPrefix(realpathSync.native(allowedRoot));
  if (realPathKey(allowedRoot) !== lexicalKey(allowedRootReal)) {
    failClosed("隔离预览根目录的真实路径与其自身不一致（可能被目录联接或短路径重定向）。");
  }
  const candidate = resolve(rawDataDir);
  if (!existsSync(candidate)) {
    failClosed(`数据目录不存在，拒绝使用；仅接受已生成的合成试读目录：${candidate}`);
  }
  const candidateStat = lstatSync(candidate);
  if (candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) {
    failClosed("--data-dir 必须是真实目录，不能是符号链接、目录联接或普通文件。");
  }
  const realCandidate = stripLongPathPrefix(realpathSync.native(candidate));
  const realCandidateKey = lexicalKey(realCandidate);
  if (!realCandidateKey.startsWith(realPathKey(allowedRoot) + (process.platform === "win32" ? "\\" : "/"))) {
    failClosed("--data-dir 的真实路径不在隔离预览根目录下。");
  }
  if (lexicalKey(dirname(realCandidate)) !== realPathKey(allowedRoot)) {
    failClosed("--data-dir 必须直接位于隔离预览根目录下。");
  }
  if (!SYNTHETIC_DIR_RE.test(basename(realCandidate))) {
    failClosed("--data-dir 必须是 seed-companion-preview.mjs 生成的 project-library-* 合成目录。");
  }
  for (const entry of readdirSync(realCandidate)) {
    if (lstatSync(join(realCandidate, entry)).isSymbolicLink()) {
      failClosed(`合成数据目录内存在符号链接/目录联接：${entry}`);
    }
  }
  return realCandidate;
}

function hasValidCookie(req, expectedToken, cookieName) {
  const header = req.headers.cookie;
  if (typeof header !== "string" || header.length === 0) return false;
  const expected = Buffer.from(expectedToken, "utf8");
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== cookieName) continue;
    const supplied = Buffer.from(part.slice(eq + 1).trim(), "utf8");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }
  return false;
}

function sendSecurityDeny(res, code, message, asJson) {
  if (asJson) {
    res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, data: null, error: { code, message }, meta: { ts: new Date().toISOString(), durationMs: 0 } }));
  } else {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(message);
  }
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
  const { port, dataDir, allowLiveWrite } = parsePreviewArgs(process.argv.slice(2));
  const previewCookie = `${PREVIEW_COOKIE_PREFIX}${port}`;
  if (allowLiveWrite) {
    failClosed("--allow-live-write 已移除：预览服务不再允许连接生产数据目录。");
  }
  const resolvedDataDir = resolveIsolatedSyntheticDataDir(dataDir);
  const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);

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
    allowUnauthenticatedLocalOwner: false,
  });
  const previewSessionToken = randomBytes(32).toString("hex");

  const vendorBundle = Object.entries(vendorFiles)
    .map(([id, filePath]) => wrapCjsModule(id, readFileSync(filePath, "utf8")))
    .join("\n;\n");

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SuperFish · 本机隔离预览</title>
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
      var surface = new URLSearchParams(location.search).get('surface');
      var rail = registered.find(function(r) {return r.opts.name === 'sidebar.right.pane.tab' && r.opts.key === 'superfish-rail';});
      if (rail && (surface === 'rail' || surface === 'split')) {
        var pane = React.createElement(rail.comp, {});
        var layout = surface === 'split';
        root.render(React.createElement('div',{style:{display:'flex',height:'100%',background:'var(--bg,#16313b)'}},
          layout && React.createElement('div',{style:{flex:1,minWidth:0}},React.createElement(mainEntry.comp, {})),
          React.createElement('aside',{style:{width:layout?'min(372px,45vw)':'min(406px,100vw)',marginInline:'auto',borderInline:'1px solid #95815a70'}},pane)));
      } else {
        root.render(React.createElement(mainEntry.comp, {}));
      }
    })();
  </script>
</body>
</html>`;

  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    const method = (req.method ?? "GET").toUpperCase();
    const expectedHost = `127.0.0.1:${boundPort}`;
    const expectedOrigin = `http://127.0.0.1:${boundPort}`;
    const isApi = url.startsWith("/superfish/api");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "no-referrer");

    if (req.headers.host !== expectedHost) {
      sendSecurityDeny(res, "PREVIEW_HOST_REJECTED", "preview-server: Host 校验失败", isApi);
      return;
    }
    if (isApi) {
      const fetchSite = req.headers["sec-fetch-site"];
      if (
        !hasValidCookie(req, previewSessionToken, previewCookie)
        || (typeof fetchSite === "string" && fetchSite !== "same-origin" && fetchSite !== "none")
      ) {
        sendSecurityDeny(res, "PREVIEW_UNAUTHORIZED", "preview-server: 需要本页预览会话", true);
        return;
      }
      if (method !== "GET" && method !== "HEAD") {
        const origin = req.headers.origin;
        let sameOrigin = typeof origin === "string" && origin === expectedOrigin;
        if (!sameOrigin && typeof origin !== "string" && typeof req.headers.referer === "string") {
          try {
            sameOrigin = new URL(req.headers.referer).origin === expectedOrigin;
          } catch {
            sameOrigin = false;
          }
        }
        if (!sameOrigin) {
          sendSecurityDeny(res, "PREVIEW_CSRF_BLOCKED", "preview-server: 仅接受来自本页的同源写入", true);
          return;
        }
      }
      void handle.panelHandler(req, res, {
        id: "preview-local",
        principal: { kind: "owner", id: "preview-local" },
      });
      return;
    }
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Method Not Allowed");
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
    if (!hasValidCookie(req, previewSessionToken, previewCookie)) {
      res.setHeader("set-cookie", `${previewCookie}=${previewSessionToken}; Path=/; HttpOnly; SameSite=Strict`);
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
  });

  let boundPort = port;
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    boundPort = address && typeof address === "object" ? address.port : port;
    console.log(JSON.stringify({ ready: true, url: `http://127.0.0.1:${boundPort}/`, dataDir: resolvedDataDir }));
  });

  const shutdown = () => {
    server.close(async () => {
      try {
        if (typeof handle.disposeAsync === "function") await handle.disposeAsync();
        else handle.dispose();
      } finally {
        process.exit(0);
      }
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
