#!/usr/bin/env node
/**
 * Retired legacy carrier-admin CLI (Gate0).
 *
 * The desktop-presence pairing server no longer exposes any tool-carrier administration
 * route, so this script must not read pairing credentials or attempt any network request.
 * Trusted in-process carrier administration has no user-facing surface yet. Every invocation
 * exits non-zero with a fixed JSON explanation (including --help / --legacy-unavailable).
 */
const NOTICE = Object.freeze({
  ok: false,
  error: {
    code: "LEGACY_ADMIN_UNAVAILABLE",
    message: "旧 carrier-admin HTTP CLI 已停用（--legacy-unavailable）：桌宠配对服务不再提供工具载体管理入口，受信管理界面尚未实现。",
  },
});

process.stdout.write(`${JSON.stringify(NOTICE, null, 2)}\n`);
process.exitCode = 1;
