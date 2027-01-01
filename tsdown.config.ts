/**
 * tsdown dual-bundle configuration for SuperFish v2.3 (`dsh-superfish`).
 *
 * - Host bundle (`lib/index.js` + `lib/index.d.ts`): ESM for Node >= 24.22.3,
 *   never bundles `@deepseek-ai/*`, `node:*` builtins or `react` (external type-only imports).
 * - Client bundle (`lib/client.js`): CJS factory wrapped for DSH
 *   `window.__ModuleLoader__.load`, externalizing ONLY verified core React
 *   `PLATFORM_MODULES` (never non-module-table UI rows or private primitives).
 *
 * Zero runtime imports from `tsdown` so this file works cleanly with zero local `node_modules`.
 */
import type { UserConfig } from "tsdown";

const ID = "dsh-superfish";

/**
 * Verified DSH 0.3.0-alpha.1 browser `PLATFORM_MODULES` required by `src/client/**`.
 * Non-module-table `CLIENT_ROWS` are deliberately excluded so nothing non-provided
 * can ever be externalized into a broken `require(...)` at runtime.
 */
const CLIENT_MODULE_TABLE = [
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
];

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
    // React is never bundled into host runtime or .d.ts (type-only imports like ComponentType stay external `react`).
    neverBundle: [/^@deepseek-ai\//, /^node:/, "react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"],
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

const corpusWorker: UserConfig = {
  name: `${ID}/corpus-worker`,
  entry: { "corpus-worker": "src/storage/corpus-worker.ts" },
  outDir: "lib",
  format: ["esm"],
  platform: "node",
  target: "es2024",
  fixedExtension: false,
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: [/^@deepseek-ai\//, /^node:/],
  },
};

/**
 * Non-shipped test-only artifact (`lib/test-exports.js`, absent from package.json#files).
 * Exposes pure client view helpers to verification suites without testing `src/*.ts` directly
 * and without pulling React/client `.d.ts` files into the shipped host bundle.
 */
const testExports: UserConfig = {
  name: `${ID}/test-exports`,
  entry: { "test-exports": "src/host/test-exports.ts" },
  outDir: "lib",
  format: ["esm"],
  platform: "node",
  target: "es2024",
  fixedExtension: false,
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: [/^@deepseek-ai\//, /^node:/],
  },
};

export default [host, client, corpusWorker, testExports] satisfies UserConfig[];
