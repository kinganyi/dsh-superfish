/**
 * Dynamic toolchain discovery for `dsh-superfish` (zero local `node_modules`).
 *
 * Locates `tsdown`, `tsc`, `@types/*`, and the DSH 0.3.0-alpha.1 source root without
 * hardcoding machine-specific drive letters inside repo config.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_DIR = dirname(HERE);

export function dshHomeDir() {
  const configured = process.env.DSH_HOME;
  if (typeof configured === "string" && configured.length > 0) return resolve(configured);
  // Check sibling DSH-Home convention next to plugin parent before ~/.dsh
  const parent = dirname(PLUGIN_DIR);
  const siblingDshHome = join(parent, "DSH-Home", "home");
  if (existsSync(join(siblingDshHome, "profiles"))) return siblingDshHome;
  return join(homedir(), ".dsh");
}

/**
 * Candidate DSH source roots (containing `packages/` and `node_modules/`), ordered by priority.
 */
export function dshRootCandidates() {
  const raw = [];
  if (process.env.DSH_SOURCE) {
    raw.push({ root: resolve(process.env.DSH_SOURCE), how: "DSH_SOURCE env" });
  }
  const home = dshHomeDir();
  const profilePkg = join(home, "profiles", "node_modules", "@deepseek-ai", "dsh", "package.json");
  if (existsSync(profilePkg)) {
    try {
      raw.push({
        root: dirname(dirname(realpathSync(dirname(profilePkg)))),
        how: "DSH_HOME profile @deepseek-ai/dsh junction",
      });
    } catch {
      // broken junction; fall through
    }
  }
  // Sibling dsh-build/src-* (sorted descending so 0.3.0-alpha.1 precedes older versions)
  const parent = dirname(PLUGIN_DIR);
  const dshBuildDir = join(parent, "dsh-build");
  if (existsSync(dshBuildDir)) {
    try {
      const entries = readdirSync(dshBuildDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name.startsWith("src-"))
        .map((e) => e.name)
        .sort()
        .reverse();
      for (const name of entries) {
        raw.push({ root: join(dshBuildDir, name), how: `sibling dsh-build/${name}` });
      }
    } catch {
      // ignore
    }
  }
  const checkoutDir = join(parent, "DSH-Home", "checkout");
  if (existsSync(checkoutDir)) {
    raw.push({ root: checkoutDir, how: "sibling DSH-Home/checkout" });
  }

  const seen = new Set();
  return raw.filter((item) => {
    const norm = item.root.toLowerCase();
    if (seen.has(norm)) return false;
    seen.add(norm);
    return existsSync(join(item.root, "packages")) || existsSync(join(item.root, "vendor"));
  });
}

export function resolveDshSourceRoot(explicit) {
  if (typeof explicit === "string" && explicit.length > 0) {
    const r = resolve(explicit);
    return existsSync(r) ? { root: r, how: "--root flag" } : null;
  }
  return dshRootCandidates()[0] ?? null;
}

export function resolveTsdown() {
  for (const { root, how } of dshRootCandidates()) {
    const pkgPath = join(root, "node_modules", "tsdown", "package.json");
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const binRel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.tsdown;
    if (!binRel) continue;
    const entry = resolve(dirname(pkgPath), binRel);
    if (existsSync(entry)) {
      return { entry, version: pkg.version ?? "unknown", root, how };
    }
  }
  throw new Error(
    "toolchain: tsdown not found in any DSH source tree. Set DSH_SOURCE to a DSH checkout with node_modules installed.",
  );
}

export function resolveTsc() {
  for (const { root, how } of dshRootCandidates()) {
    const entry = join(root, "node_modules", "typescript", "bin", "tsc");
    if (existsSync(entry)) {
      const pkgPath = join(root, "node_modules", "typescript", "package.json");
      const version = existsSync(pkgPath)
        ? JSON.parse(readFileSync(pkgPath, "utf8")).version ?? "unknown"
        : "unknown";
      return { entry, version, root, how };
    }
  }
  return null;
}

/**
 * Locates the Vitest CLI bundled with a DSH checkout (`node_modules/vitest/vitest.mjs`)
 * so `tests/*.test.ts` can run without adding dependencies to the plugin repo.
 * `DSH_VITEST` may point directly at a vitest entry point.
 */
export function resolveVitest() {
  const explicit = process.env.DSH_VITEST;
  if (typeof explicit === "string" && explicit.trim()) {
    const entry = resolve(explicit);
    if (!existsSync(entry)) throw new Error(`Invalid DSH_VITEST path: ${entry}`);
    let version = "unknown";
    try {
      const pkgPath = join(dirname(entry), "package.json");
      if (existsSync(pkgPath)) version = JSON.parse(readFileSync(pkgPath, "utf8")).version ?? "unknown";
    } catch { /* version is informational only */ }
    return { entry, version, root: dirname(entry), how: "DSH_VITEST env" };
  }
  for (const { root, how } of dshRootCandidates()) {
    const entry = join(root, "node_modules", "vitest", "vitest.mjs");
    if (!existsSync(entry)) continue;
    let version = "unknown";
    try {
      version = JSON.parse(readFileSync(join(dirname(entry), "package.json"), "utf8")).version ?? "unknown";
    } catch { /* version is informational only */ }
    return { entry, version, root, how };
  }
  return null;
}

export function resolveTypeRoots() {
  const roots = [];
  const seen = new Set();
  let reactAdded = false;
  for (const { root } of dshRootCandidates()) {
    const direct = join(root, "node_modules", "@types");
    if (existsSync(direct) && !seen.has(direct.toLowerCase())) {
      seen.add(direct.toLowerCase());
      roots.push(direct);
    }
    // Also check client packages for @types/react if hoisted under pnpm
    const pnpmDir = join(root, "node_modules", ".pnpm");
    if (existsSync(pnpmDir)) {
      try {
        const entries = readdirSync(pnpmDir).sort().reverse();
        const react19 = entries.filter((e) => e.startsWith("@types+react@19."));
        const reactOther = entries.filter((e) => e.startsWith("@types+react@") && !e.startsWith("@types+react@19."));
        const nodeTypes = entries.filter((e) => e.startsWith("@types+node@"));
        // Prefer @types/react@19.x exclusively; once React 19 types are registered, never mix React 18 from older roots
        const reactPicked = reactAdded ? [] : (react19.length > 0 ? react19 : reactOther);
        if (react19.length > 0) reactAdded = true;
        const selected = [...reactPicked, ...nodeTypes];
        for (const entry of selected) {
          const candidate = join(pnpmDir, entry, "node_modules", "@types");
          if (existsSync(candidate) && !seen.has(candidate.toLowerCase())) {
            seen.add(candidate.toLowerCase());
            roots.push(candidate);
          }
        }
      } catch {
        // ignore
      }
    }
  }
  return roots;
}

export function resolveReactTypePaths() {
  for (const { root } of dshRootCandidates()) {
    const pnpmDir = join(root, "node_modules", ".pnpm");
    if (!existsSync(pnpmDir)) continue;
    try {
      const entries = readdirSync(pnpmDir).sort().reverse();
      const reactDir =
        entries.find((e) => e.startsWith("@types+react@19."))
        ?? entries.find((e) => e.startsWith("@types+react@"));
      if (reactDir) {
        const idx = join(pnpmDir, reactDir, "node_modules", "@types", "react", "index.d.ts");
        const jsx = join(pnpmDir, reactDir, "node_modules", "@types", "react", "jsx-runtime.d.ts");
        if (existsSync(idx)) {
          return {
            version: reactDir,
            react: idx,
            jsxRuntime: existsSync(jsx) ? jsx : idx,
          };
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Pure compiler overlay shared by the type-check gate (and, in a later phase, the build).
 *
 * Accepts already-resolved discovery results so it stays a pure function:
 *   - typeRoots: string[] from resolveTypeRoots()
 *   - reactTypes: { react, jsxRuntime } | null from resolveReactTypePaths()
 * Returns the derived tsconfig document plus diagnostics; never throws and never mutates input.
 */
export function resolveCompilerOverlay(input = {}) {
  const { typeRoots, reactTypes = null } =
    input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const issues = [];
  const roots = Array.isArray(typeRoots)
    ? typeRoots.filter((root) => typeof root === "string" && root.trim().length > 0)
    : [];
  if (!Array.isArray(typeRoots) || roots.length !== typeRoots.length || roots.length === 0) {
    issues.push({
      code: "type_roots_not_found",
      message: "resolveCompilerOverlay: typeRoots must be a non-empty array of directory paths",
    });
  }
  let paths;
  if (reactTypes !== null && reactTypes !== undefined) {
    const react = typeof reactTypes.react === "string" && reactTypes.react.length > 0 ? reactTypes.react : null;
    const jsxRuntime =
      typeof reactTypes.jsxRuntime === "string" && reactTypes.jsxRuntime.length > 0 ? reactTypes.jsxRuntime : null;
    if (!react || !jsxRuntime) {
      issues.push({
        code: "react_types_invalid",
        message: "resolveCompilerOverlay: reactTypes must provide non-empty react and jsxRuntime paths",
      });
    } else {
      paths = { react: [react], "react/jsx-runtime": [jsxRuntime] };
    }
  }
  if (issues.length > 0) {
    return { ok: false, issues, compilerOptions: null, config: null };
  }
  const compilerOptions = { typeRoots: [...roots], types: ["node"] };
  if (paths) compilerOptions.paths = paths;
  const config = {
    extends: "../tsconfig.json",
    compilerOptions,
    include: ["../src/**/*.ts", "../src/**/*.tsx"],
  };
  return { ok: true, issues: [], compilerOptions, config };
}

export function resolveDshElectronNode() {
  const explicit = process.env.DSH_ELECTRON;
  if (explicit) {
    if (!existsSync(explicit)) throw new Error("Invalid DSH_ELECTRON path");
    return explicit;
  }
  const candidates = [];
  const configuredHome = process.env.DSH_HOME;
  if (typeof configuredHome === "string" && configuredHome.trim()) {
    candidates.push(join(dirname(resolve(configuredHome)), "app", "DeepSeek Harness.exe"));
  }
  // Worktrees live below the installation root; walk ancestors looking for the sibling
  // DSH-Home/app executable so `node scripts/verify-all.mjs` still finds the second runtime.
  let current = dirname(PLUGIN_DIR);
  for (let i = 0; i < 12; i += 1) {
    candidates.push(join(current, "DSH-Home", "app", "DeepSeek Harness.exe"));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  candidates.push(join(homedir(), ".dsh", "..", "app", "DeepSeek Harness.exe"));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
