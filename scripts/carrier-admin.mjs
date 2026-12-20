#!/usr/bin/env node
/**
 * Minimal loopback CLI for the DesktopPresence carrier admin channel.
 *
 * The pairing file is the only credential source: pass `--pairing <file>` or set
 * SUPERFISH_PRESENCE_PAIRING_FILE. The Bearer token is never printed and is sent only to a
 * loopback http baseUrl from that file. All results are printed as JSON.
 *
 * Usage:
 *   node scripts/carrier-admin.mjs status [--pairing <file>]
 *   node scripts/carrier-admin.mjs provision [--pairing <file>]
 *   node scripts/carrier-admin.mjs grant --tools project.summary,system.health
 *        [--scopes project:read,system:read] [--expires-ms 86400000] [--grant-id <id>]
 *   node scripts/carrier-admin.mjs revoke --grant-id <id> [--version <n>]
 *   node scripts/carrier-admin.mjs invoke --tool project.summary
 *        --conversation <id> --turn <id> --request <id> [--args '{"limit":5}'] [--purpose <text>]
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ENV_PAIRING_FILE = "SUPERFISH_PRESENCE_PAIRING_FILE";
const REQUEST_TIMEOUT_MS = 20_000;

const USAGE = [
  "用法: node scripts/carrier-admin.mjs <command> [options]",
  "  status | provision",
  "  grant --tools project.summary,system.health [--scopes project:read,system:read] [--expires-ms 86400000] [--grant-id <id>]",
  "  revoke --grant-id <id> [--version <n>]",
  "  invoke --tool <tool> --conversation <id> --turn <id> --request <id> [--args '<JSON object>'] [--purpose <text>]",
  "全局选项: --pairing <pairing.json> 或环境变量 " + ENV_PAIRING_FILE,
].join("\n");

class CliError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CliError";
    this.code = code;
  }
}

function cliError(code, message) {
  return new CliError(code, message);
}

function parseArgv(argv) {
  const flags = new Map();
  const positionals = [];
  let help = false;
  let index = 0;
  while (index < argv.length) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      help = true;
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      let name;
      let value;
      if (equals > 2) {
        name = arg.slice(2, equals);
        value = arg.slice(equals + 1);
      } else {
        name = arg.slice(2);
        if (index + 1 >= argv.length || argv[index + 1].startsWith("--")) {
          throw cliError("INVALID_ARGUMENT", `选项 --${name} 缺少值`);
        }
        value = argv[index + 1];
        index += 1;
      }
      if (flags.has(name)) throw cliError("INVALID_ARGUMENT", `选项 --${name} 重复`);
      flags.set(name, value);
      index += 1;
      continue;
    }
    positionals.push(arg);
    index += 1;
  }
  return { flags, positionals, help };
}

function rejectUnknownFlags(flags, allowed) {
  for (const name of flags.keys()) {
    if (!allowed.includes(name)) throw cliError("INVALID_ARGUMENT", `不支持的选项 --${name}`);
  }
}

function commaList(value, label) {
  const items = value.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
  if (items.length === 0) throw cliError("INVALID_ARGUMENT", `${label} 不能为空`);
  return items;
}

function positiveInteger(value, label) {
  if (!/^\d+$/.test(value)) throw cliError("INVALID_ARGUMENT", `${label} 必须是正整数`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw cliError("INVALID_ARGUMENT", `${label} 超出范围`);
  return parsed;
}

function isLoopbackHostname(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

function loadPairing(explicitPath) {
  const filePath = explicitPath ?? process.env[ENV_PAIRING_FILE];
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    throw cliError("PAIRING_REQUIRED", `需要 --pairing <path> 或环境变量 ${ENV_PAIRING_FILE}`);
  }
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    throw cliError("PAIRING_UNREADABLE", "无法读取 pairing 文件");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw cliError("PAIRING_INVALID", "pairing 文件不是有效 JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw cliError("PAIRING_INVALID", "pairing 文件格式无效");
  }
  const { baseUrl, token } = parsed;
  if (typeof baseUrl !== "string" || typeof token !== "string" || token.length < 32) {
    throw cliError("PAIRING_INVALID", "pairing 文件缺少有效的 baseUrl/token");
  }
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw cliError("PAIRING_INVALID", "pairing baseUrl 无效");
  }
  if (url.protocol !== "http:" || !isLoopbackHostname(url.hostname) || url.username !== "" || url.password !== "") {
    throw cliError("PAIRING_NOT_LOOPBACK", "pairing baseUrl 必须是本机回环地址");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw cliError("PAIRING_INVALID", "pairing baseUrl 不能包含路径");
  }
  return { baseUrl: url.origin, token };
}

function jsonBody(value) {
  return `${JSON.stringify(value)}\n`;
}

async function callApi(pairing, method, path, body) {
  const headers = { Accept: "application/json", Authorization: `Bearer ${pairing.token}` };
  const init = { method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(`${pairing.baseUrl}${path}`, init);
  } catch {
    throw cliError("REQUEST_FAILED", "无法连接本机载体管理服务");
  }
  let text;
  try {
    text = await response.text();
  } catch {
    throw cliError("REQUEST_FAILED", "读取本机载体管理服务响应失败");
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw cliError("INVALID_RESPONSE", `服务返回了无法解析的响应 (HTTP ${response.status})`);
  }
  if (json === null || typeof json !== "object") {
    throw cliError("INVALID_RESPONSE", `服务返回了无效的响应 (HTTP ${response.status})`);
  }
  return { ok: response.ok, status: response.status, json };
}

function buildRequest(command, flags) {
  switch (command) {
    case "status": {
      rejectUnknownFlags(flags, ["pairing"]);
      return { method: "GET", path: "/v1/carrier/status" };
    }
    case "provision": {
      rejectUnknownFlags(flags, ["pairing"]);
      return { method: "POST", path: "/v1/carrier/provision", body: {} };
    }
    case "grant": {
      rejectUnknownFlags(flags, ["pairing", "tools", "scopes", "expires-ms", "grant-id"]);
      const tools = flags.get("tools");
      if (tools === undefined) throw cliError("INVALID_ARGUMENT", "grant 需要 --tools");
      const body = { tools: commaList(tools, "--tools") };
      const scopes = flags.get("scopes");
      if (scopes !== undefined) body.scopes = commaList(scopes, "--scopes");
      const expires = flags.get("expires-ms");
      if (expires !== undefined) body.expiresInMs = positiveInteger(expires, "--expires-ms");
      const grantId = flags.get("grant-id");
      if (grantId !== undefined) {
        if (grantId.length === 0) throw cliError("INVALID_ARGUMENT", "--grant-id 不能为空");
        body.grantId = grantId;
      }
      return { method: "POST", path: "/v1/carrier/grant", body };
    }
    case "revoke": {
      rejectUnknownFlags(flags, ["pairing", "grant-id", "version"]);
      const grantId = flags.get("grant-id");
      if (grantId === undefined || grantId.length === 0) throw cliError("INVALID_ARGUMENT", "revoke 需要 --grant-id");
      const body = { grantId };
      const version = flags.get("version");
      if (version !== undefined) body.version = positiveInteger(version, "--version");
      return { method: "POST", path: "/v1/carrier/revoke", body };
    }
    case "invoke": {
      rejectUnknownFlags(flags, ["pairing", "tool", "conversation", "turn", "request", "args", "purpose"]);
      const required = ["tool", "conversation", "turn", "request"];
      for (const name of required) {
        if (flags.get(name) === undefined) throw cliError("INVALID_ARGUMENT", `invoke 需要 --${name}`);
      }
      const body = {
        tool: flags.get("tool"),
        conversationId: flags.get("conversation"),
        turnId: flags.get("turn"),
        requestId: flags.get("request"),
      };
      const rawArgs = flags.get("args");
      if (rawArgs !== undefined) {
        let args;
        try {
          args = JSON.parse(rawArgs);
        } catch {
          throw cliError("INVALID_ARGUMENT", "--args 必须是 JSON 对象");
        }
        if (args === null || typeof args !== "object" || Array.isArray(args)) {
          throw cliError("INVALID_ARGUMENT", "--args 必须是 JSON 对象");
        }
        body.args = args;
      }
      const purpose = flags.get("purpose");
      if (purpose !== undefined) body.purpose = purpose;
      return { method: "POST", path: "/v1/carrier/invoke", body };
    }
    default:
      throw cliError("UNKNOWN_COMMAND", `未知命令；可用命令: status, provision, grant, revoke, invoke`);
  }
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgv(argv);
  } catch (error) {
    const message = error instanceof CliError ? error.message : "参数无效";
    process.stdout.write(jsonBody({ ok: false, error: { code: "INVALID_ARGUMENT", message } }));
    process.exitCode = 1;
    return;
  }
  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (parsed.positionals.length !== 1) {
    process.stdout.write(jsonBody({ ok: false, error: { code: "INVALID_ARGUMENT", message: "需要一个命令（status/provision/grant/revoke/invoke）" } }));
    process.exitCode = 1;
    return;
  }
  const command = parsed.positionals[0];
  try {
    const request = buildRequest(command, parsed.flags);
    const pairing = loadPairing(parsed.flags.get("pairing"));
    const result = await callApi(pairing, request.method, request.path, request.body);
    process.stdout.write(`${JSON.stringify(result.json, null, 2)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    const code = error instanceof CliError ? error.code : "CLI_ERROR";
    const message = error instanceof CliError ? error.message : "命令执行失败";
    process.stdout.write(jsonBody({ ok: false, error: { code, message } }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
