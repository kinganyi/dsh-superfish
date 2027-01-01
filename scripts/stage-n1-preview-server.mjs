#!/usr/bin/env node
// PM mounts panel-routes with an isolated data directory. This server never opens a DB,
// fabricates an identity or connects to any API unless --api-proxy is explicit.
import { createReadStream, realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

const prefix = "/superfish/api";
const help = `用法：node scripts/stage-n1-preview-server.mjs --root <静态目录> [--port <端口>] [--api-proxy <隔离后端地址>]
仅监听 127.0.0.1；默认端口 0（自动分配），首页为 preview.html。请仅提供独立的预览输出目录。
--api-proxy 接受隔离服务的 HTTP(S) 源地址或完整接口根地址，例如 http://127.0.0.1:8800/superfish/api。
由集成环境在隔离数据目录上挂载 panel-routes；未指定代理时只托管静态文件，接口返回 503。
不要连接正式服务或生产数据。`;

const types = new Map(Object.entries({
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2",
}));

function fail(res, status, code, message) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ ok: false, data: null, error: { code, message } }));
}

function parseBackend(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("请提供不含凭据、查询参数或片段的 HTTP(S) 接口根地址");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") || prefix;
  return url;
}

// The proxy relays end-to-end headers and raw bytes, not hop-by-hop connection metadata.
function relayHeaders(headers) {
  const result = { ...headers };
  for (const key of ["host", "connection", "keep-alive", "proxy-connection", "proxy-authenticate",
    "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", ...(headers.connection ?? "").split(",")]) {
    delete result[key.trim().toLowerCase()];
  }
  return result;
}

function proxy(req, res, backend) {
  const request = backend.protocol === "https:" ? httpsRequest : httpRequest;
  const unavailable = () => fail(res, 502, "BACKEND_UNAVAILABLE", "无法连接隔离后端，请检查预览服务配置");
  const upstream = request(backend, {
    method: req.method,
    path: backend.pathname + req.url.slice(prefix.length),
    headers: relayHeaders(req.headers),
  }, reply => {
    res.writeHead(reply.statusCode, relayHeaders(reply.headers));
    pipeline(reply, res).catch(unavailable);
  });
  upstream.setTimeout(60_000, () => upstream.destroy(new Error("预览接口超时")));
  upstream.on("error", unavailable);
  req.on("error", () => upstream.destroy());
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}

async function serveFile(root, path, req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return fail(res, 405, "METHOD_NOT_ALLOWED", "静态资源只接受读取请求");
  }
  if (path.includes(":")) return fail(res, 403, "INVALID_PATH", "无效的文件路径");
  try {
    const file = await realpath(resolve(root, path === "/" ? "preview.html" : `.${path}`));
    const rel = relative(root, file);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
      return fail(res, 403, "INVALID_PATH", "只能读取预览目录内的文件");
    }
    const info = await stat(file);
    if (!info.isFile()) return fail(res, 404, "NOT_FOUND", "找不到预览文件");
    res.writeHead(200, {
      "Content-Type": types.get(extname(file).toLowerCase()) ?? "application/octet-stream",
      "Content-Length": info.size,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
    if (req.method === "HEAD") return res.end();
    await pipeline(createReadStream(file), res);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return fail(res, 404, "NOT_FOUND", "找不到预览文件");
    fail(res, 500, "READ_ERROR", "无法读取预览文件");
  }
}

export function createPreviewServer({ root, apiProxy }) {
  const dir = realpathSync(root);
  if (!statSync(dir).isDirectory()) throw new Error("--root 必须是预览静态目录");
  const backend = apiProxy ? parseBackend(apiProxy) : null;
  return createServer((req, res) => {
    const { host, origin } = req.headers;
    const port = req.socket.localPort === 80 ? "" : `:${req.socket.localPort}`;
    if (!["127.0.0.1" + port, "localhost" + port].includes(host) || (origin && origin !== `http://${host}`)) {
      return fail(res, 403, "INVALID_ORIGIN", "仅接受本机预览页面的请求");
    }
    const rawPath = req.url.split("?", 1)[0];
    let path;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      return fail(res, 400, "INVALID_ENCODING", "文件路径编码不正确");
    }
    if (!path.startsWith("/") || path.startsWith("//") || /[\\\0]/.test(path) || path.split("/").includes("..")) {
      return fail(res, 403, "INVALID_PATH", "无效的请求路径");
    }
    if (rawPath === prefix || rawPath.startsWith(`${prefix}/`)) {
      if (!backend) return fail(res, 503, "NO_BACKEND", "未配置隔离后端，请指定 --api-proxy");
      return proxy(req, res, backend);
    }
    return serveFile(dir, path, req, res);
  });
}

function main() {
  const { values } = parseArgs({ options: {
    root: { type: "string" }, port: { type: "string", default: "0" },
    "api-proxy": { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) return console.log(help);
  if (!values.root) throw new Error(`缺少 --root。${help}`);
  if (!/^\d+$/.test(values.port) || Number(values.port) > 65535) throw new Error("端口应为 0 到 65535 的整数");
  const server = createPreviewServer({ root: values.root, apiProxy: values["api-proxy"] });
  server.once("error", reportError);
  server.listen(Number(values.port), "127.0.0.1", () => {
    console.log(`SuperFish Stage N1 预览：http://127.0.0.1:${server.address().port}/preview.html`);
  });
}

function reportError(error) {
  console.error(`预览服务启动失败：${error.message}`);
  process.exitCode = 1;
}

if (import.meta.main) {
  try { main(); } catch (error) { reportError(error); }
}
