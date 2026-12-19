/**
 * Vitest configuration for `dsh-superfish` (`vitest.config.mjs`).
 *
 * The plugin repo intentionally carries zero local `node_modules`; host-side
 * suites only import `node:*` + `vitest`. Client regression suites additionally
 * need React and Testing Library, which live in the DSH checkout's pnpm store
 * (the same toolchain `scripts/verify-vitest.mjs` already resolves Vitest
 * from). These aliases point bare `react` / `react-dom` imports at that store
 * without installing anything into the plugin or the DSH profile.
 */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { dshRootCandidates } from "./scripts/toolchain.mjs";

function findPnpmNodeModules(predicate) {
  for (const { root } of dshRootCandidates()) {
    const pnpm = join(root, "node_modules", ".pnpm");
    if (!existsSync(pnpm)) continue;
    for (const entry of readdirSync(pnpm).sort().reverse()) {
      if (!predicate(entry)) continue;
      const candidate = join(pnpm, entry, "node_modules");
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function findRootPackage(name) {
  for (const { root } of dshRootCandidates()) {
    const candidate = join(root, "node_modules", ...name.split("/"));
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const reactNodeModules = findPnpmNodeModules((name) => /^react@19\./.test(name));
const reactDomNodeModules = findPnpmNodeModules((name) => /^react-dom@19\./.test(name));
const reactDir = reactNodeModules ? join(reactNodeModules, "react") : null;
const reactDomDir = reactDomNodeModules ? join(reactDomNodeModules, "react-dom") : null;
const testingLibraryReact = findRootPackage("@testing-library/react");

const alias = [
  ...(reactDir
    ? [
        { find: /^react$/, replacement: join(reactDir, "index.js") },
        { find: /^react\/jsx-runtime$/, replacement: join(reactDir, "jsx-runtime.js") },
        { find: /^react\/jsx-dev-runtime$/, replacement: join(reactDir, "jsx-dev-runtime.js") },
      ]
    : []),
  ...(reactDomDir
    ? [
        { find: /^react-dom$/, replacement: join(reactDomDir, "index.js") },
        { find: /^react-dom\/client$/, replacement: join(reactDomDir, "client.js") },
      ]
    : []),
  ...(testingLibraryReact
    ? [{ find: /^@testing-library\/react$/, replacement: realpathSync(testingLibraryReact) }]
    : []),
];

export default {
  resolve: { alias },
  test: {
    environment: "node",
    // Client DOM suites mount large real components in jsdom; the first test
    // pays the cold-start transform cost on slower Windows hosts.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
};
