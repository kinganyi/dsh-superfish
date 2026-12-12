/**
 * tsdown dual-bundle configuration for SuperFish v2.1 (`dsh-superfish`).
 *
 * - Host bundle (`lib/index.js` + `lib/index.d.ts`): ESM for Node >= 24.22.3,
 *   never bundles `@deepseek-ai/*` or `node:*` builtins.
 * - Client bundle (`lib/client.js`): CJS factory wrapped for DSH
 *   `window.__ModuleLoader__.load`, externalizing ONLY verified `PLATFORM_MODULES`
 *   (deliberately excluding `@deepseek-ai/dsh-client-ui-primitives`) + `dsh.client.inject`.
 *
 * Zero runtime imports from `tsdown` so this file works cleanly with zero local `node_modules`.
 */
import type { UserConfig } from "tsdown";

const ID = "dsh-superfish";

/**
 * Verified DSH 0.3.0-alpha.1 browser PLATFORM_MODULES (`packages/client/web/src/platform.ts`),
 * intentionally excluding `@deepseek-ai/dsh-client-ui-primitives` (forbidden for external plugins).
 */
const ALLOWED_PLATFORM_MODULES = [
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
  "@deepseek-ai/cordis",
  "zod",
  "@tanstack/react-virtual",
  "@deepseek-ai/dsh-client-store",
  "@deepseek-ai/dsh-client-ui-slots",
  "@deepseek-ai/dsh-client-ui-slots/client",
  "@deepseek-ai/dsh-client-ui-dockkit",
];

/** Matches `package.json` `dsh.client.inject` in exact order. */
const CLIENT_ROWS = [
  "@deepseek-ai/dsh-client-ui-layout",
  "@deepseek-ai/dsh-client-ui-sidebar",
  "@deepseek-ai/dsh-client-ui-conversation",
  "@deepseek-ai/dsh-client-ui-session-panel",
  "@deepseek-ai/dsh-client-ui-action-cards",
  "@deepseek-ai/dsh-client-ui-workspace",
];

const CLIENT_MODULE_TABLE = [...ALLOWED_PLATFORM_MODULES, ...CLIENT_ROWS];

const host: UserConfig = {
  name: ID,
  entry: { index: "src/host/index.ts" },
  outDir: "lib",
  format: ["esm"],
  platform: "node",
  target: "es2024",
  fixedExtension: false,
  dts: true,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: [/^@deepseek-ai\//, /^node:/],
  },
};

const client: UserConfig = {
  name: `${ID}/client`,
  entry: { client: "src/client/index.tsx" },
  outDir: "lib",
  format: "cjs",
  platform: "browser",
  target: "es2024",
  fixedExtension: false,
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: [...CLIENT_MODULE_TABLE],
    alwaysBundle: (specifier: string) => !CLIENT_MODULE_TABLE.includes(specifier),
  },
  outputOptions: {
    entryFileNames: "client.js",
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(ID)}, factory: (require) => {`,
    footer: "return module.exports; } });",
    intro: "var module = { exports: {} }; var exports = module.exports;",
  },
};

export default [host, client] satisfies UserConfig[];
