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

export function resolveDshElectronNode() {
  const parent = dirname(PLUGIN_DIR);
  const exe = process.env.DSH_ELECTRON || join(parent, "DSH-Home", "app", "DeepSeek Harness.exe");
  if (process.env.DSH_ELECTRON && !existsSync(exe)) throw new Error("Invalid DSH_ELECTRON path");
  return existsSync(exe) ? exe : null;
}
