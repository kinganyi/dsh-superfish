// @vitest-environment jsdom
/**
 * Capability conservation + mutation self-proof for the memory workspace manifest.
 * Active capabilities must carry a complete example selector and be observed on the real
 * rendered workspace; honestly retired ones (`retiredByDesign`) must explain the backend
 * truth and prove the old UI is absent. No hard-coded drive paths: the manifest is resolved
 * from `SOUL_S3_MANIFEST` or relative to the repository root.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryWorkspace } from "../src/client/components/memory/MemoryWorkspace.tsx";
import {
  buildUniqueRelPath,
  extractAdmissionEvidence,
  mapCorpusProvenance,
  mapCorpusSearch,
  mapInbox,
  mapKnowledgeGraph,
  mapMemoryDto,
  mapMemoryProvenance,
  memoryKindLabel,
  toConstellationBrainEdges,
  toConstellationBrainNodes,
} from "../src/client/components/memory/memoryLiveMappers.ts";
import { arrange, VIEW_H, VIEW_W } from "../src/client/pages/memory/graph/constellation.ts";
import { createFixtureServer, type MockApiServer } from "./soul-s3-mock-api.ts";

const ROOT = process.cwd();
const MEM_DIR = join(ROOT, "src", "client", "components", "memory");
const MANIFEST_REL = join("outputs", "ui-reshape-20261230", "capabilities", "memory-workspace.json");

function resolveManifestPath(rootDir = ROOT): string {
  const candidates: string[] = [];
  if (process.env.SOUL_S3_MANIFEST) candidates.push(process.env.SOUL_S3_MANIFEST);
  if (process.env.SUPERFISH_WORKSPACE_DIR) candidates.push(resolve(process.env.SUPERFISH_WORKSPACE_DIR, MANIFEST_REL));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `memory-workspace manifest not found. Set SOUL_S3_MANIFEST or SUPERFISH_WORKSPACE_DIR. Tried: ${candidates.join(" | ") || "(none)"}`,
  );
}

const ORIGINAL_ACTION_IDS = [
  "act-mem-visibility",
  "act-mem-visibility-doc",
  "act-mem-filter-category",
  "act-mem-filter-visibility",
  "act-mem-search",
  "act-mem-edit-text",
  "act-mem-save-edit",
  "act-mem-cancel-edit",
  "act-mem-archive",
  "act-mem-show-archived",
  "act-mem-unarchive",
  "act-mem-select-card",
  "act-proposal-evidence",
  "act-proposal-accept",
  "act-proposal-edit",
  "act-proposal-save-edit",
  "act-proposal-defer",
  "act-proposal-undo",
  "act-memory-context",
  "act-kb-tree-folder",
  "act-kb-tree-doc",
  "act-kb-new-doc",
  "act-kb-mode-read-edit",
  "act-kb-save-doc",
  "act-kb-cancel-doc",
  "act-leave-guard-continue",
  "act-leave-guard-save",
  "act-leave-guard-discard",
  "act-inline-guard-doc",
  "act-kb-version-open",
  "act-kb-version-read",
  "act-kb-version-restore",
  "act-kb-relink-check",
  "act-kb-relink-save",
  "act-kb-import-menu",
  "act-kb-import-feishu",
  "act-kb-import-md",
  "act-kb-import-ai",
  "act-kb-tools-open",
  "act-kb-preflight-feishu-add",
  "act-kb-preflight-md-files",
  "act-kb-preflight-ai-input",
  "act-kb-preflight-select",
  "act-kb-preflight-remove",
  "act-kb-preflight-confirm",
  "act-kb-tools-relink-check",
  "act-kb-tools-relink-save",
  "act-kb-quick-reconcile",
  "act-kb-tools-reconcile",
  "act-corpus-search",
  "act-corpus-facets",
  "act-corpus-clear-filter",
  "act-corpus-context",
  "act-corpus-to-memory",
  "act-graph-node-open",
  "act-graph-filter-all",
  "act-graph-filter-memory",
  "act-graph-filter-work",
  "act-graph-origin",
  "act-graph-open-memory",
  "act-graph-open-corpus",
  "act-graph-relations",
  "act-graph-zoom",
];

const ORIGINAL_FIELD_IDS = [
  "fld-ai-visible",
  "fld-mem-category",
  "fld-mem-body",
  "fld-mem-quote",
  "fld-mem-archived",
  "fld-doc-title",
  "fld-doc-content",
  "fld-doc-version",
  "fld-doc-source",
  "fld-import-source-kind",
  "fld-import-source-link",
  "fld-import-md-files",
  "fld-import-ai-content",
  "fld-preflight-selected",
  "fld-corpus-query",
  "fld-corpus-source",
  "fld-graph-filter",
  "fld-graph-zoom",
];

const REQUIRED_NEW_ACTION_IDS = [
  "act-kb-broken-links",
  "act-maint-trash-list",
  "act-maint-trash-restore",
  "act-maint-trash-purge",
  "act-kb-version-confirm",
  "act-kb-batch-rollback",
  "act-kb-ai-scribe",
  "act-kb-missing-restore",
  "act-memory-edit-supersede",
  "act-corpus-excerpt-proposal",
  "act-graph-open-proposal",
];

const RETIRED_IDS = ["act-mem-archive", "act-mem-show-archived", "act-mem-unarchive", "fld-mem-archived"];

const REQUIRED_API: readonly (readonly [string, string])[] = [
  ["GET", "/superfish/api/memories"],
  ["POST", "/superfish/api/memories"],
  ["PATCH", "/superfish/api/memories/:entryId/visibility"],
  ["GET", "/superfish/api/evolution/inbox"],
  ["POST", "/superfish/api/evolution/proposals/:proposalId/adopt"],
  ["POST", "/superfish/api/evolution/proposals/:proposalId/snooze"],
  ["POST", "/superfish/api/evolution/proposals/:proposalId/preflight"],
  ["GET", "/superfish/api/vault/docs"],
  ["GET", "/superfish/api/n1/knowledge/items/:id"],
  ["PUT", "/superfish/api/n1/knowledge/items/:id"],
  ["POST", "/superfish/api/n1/knowledge/docs"],
  ["GET", "/superfish/api/n1/knowledge/w3/study/versions"],
  ["GET", "/superfish/api/n1/knowledge/w3/study/versions/content"],
  ["POST", "/superfish/api/n1/knowledge/w3/study/versions/restore"],
  ["GET", "/superfish/api/vault/broken-links"],
  ["POST", "/superfish/api/n1/knowledge/w3/study/relink"],
  ["POST", "/superfish/api/n1/knowledge/w3/study/scribe-draft"],
  ["POST", "/superfish/api/vault/ingest"],
  ["GET", "/superfish/api/vault/batches"],
  ["POST", "/superfish/api/vault/batches/:batchId/rollback"],
  ["GET", "/superfish/api/storage/reconcile"],
  ["GET", "/superfish/api/n1/knowledge/w3/missing-docs"],
  ["POST", "/superfish/api/n1/knowledge/w3/missing-docs/:docId/restore"],
  ["GET", "/superfish/api/vault/trash"],
  ["POST", "/superfish/api/vault/trash/:trashId/restore"],
  ["POST", "/superfish/api/vault/trash/:trashId/purge"],
  ["GET", "/superfish/api/n1/knowledge/corpus/facets"],
  ["GET", "/superfish/api/n1/knowledge/corpus/search"],
  ["GET", "/superfish/api/n1/knowledge/corpus/segment"],
  ["GET", "/superfish/api/n1/knowledge/corpus/transcript"],
  ["POST", "/superfish/api/n1/knowledge/corpus/excerpt"],
  ["GET", "/superfish/api/n1/knowledge/graph"],
];

/* ---- exact selector helpers: active items may only name a complete testid or element id ---- */
const TESTID_SELECTOR = /^\[data-testid="([^"[\]]+)"\]$/;
const ID_SELECTOR = /^#([A-Za-z][A-Za-z0-9_-]*)$/;

function selectorToken(selector: unknown): string | null {
  if (typeof selector !== "string") return null;
  const testId = TESTID_SELECTOR.exec(selector);
  if (testId) return `testid:${testId[1]}`;
  const id = ID_SELECTOR.exec(selector);
  if (id) return `id:${id[1]}`;
  return null;
}

function isConcreteSelector(selector: unknown): boolean {
  if (selectorToken(selector) === null) return false;
  const testId = TESTID_SELECTOR.exec(String(selector));
  if (testId && (testId[1]!.endsWith("-") || testId[1]!.includes("${") || testId[1]!.includes("*"))) return false;
  return true;
}

function allItems(manifest: any): any[] {
  return [...(manifest.actions ?? []), ...(manifest.fields ?? [])];
}

function missingActiveSelectors(manifest: any, seen: ReadonlySet<string>): string[] {
  const missing: string[] = [];
  for (const item of allItems(manifest)) {
    if (item.status !== "active") continue;
    const token = selectorToken(item.preservedIn?.selector);
    if (!token || !seen.has(token)) missing.push(`${item.id} → ${item.preservedIn?.selector}`);
  }
  return missing;
}

function uiSourceFiles(): { name: string; text: string }[] {
  return readdirSync(MEM_DIR)
    .filter((f) => /\.(?:ts|tsx)$/.test(f))
    .map((name) => ({ name, text: readFileSync(join(MEM_DIR, name), "utf8") }));
}

export function validateManifest(manifest: any, rootDir: string): string[] {
  const errors: string[] = [];
  if (!manifest || typeof manifest !== "object") return ["manifest is not an object"];
  if (manifest.moduleKey !== "memory-workspace") errors.push("moduleKey must be memory-workspace");
  if (!Array.isArray(manifest.sourceFiles) || manifest.sourceFiles.length === 0) {
    errors.push("sourceFiles missing");
  } else {
    for (const sf of manifest.sourceFiles) {
      if (!sf?.path || !existsSync(join(rootDir, sf.path))) errors.push(`sourceFile missing: ${sf?.path}`);
    }
  }
  const uiFiles = uiSourceFiles();
  const idSets: Record<string, Set<string>> = {};
  for (const group of ["actions", "fields"] as const) {
    const items = manifest[group];
    if (!Array.isArray(items)) {
      errors.push(`${group} missing`);
      idSets[group] = new Set();
      continue;
    }
    const seen = new Set<string>();
    for (const item of items) {
      const id = item?.id;
      if (!id || typeof id !== "string") {
        errors.push(`${group} item without id`);
        continue;
      }
      if (seen.has(id)) errors.push(`duplicate ${group} id: ${id}`);
      seen.add(id);
      const pi = item.preservedIn;
      if (!pi?.file) {
        errors.push(`${id}: preservedIn.file missing`);
        continue;
      }
      const fp = join(rootDir, pi.file);
      if (!existsSync(fp)) {
        errors.push(`${id}: file not found ${pi.file}`);
        continue;
      }
      const text = readFileSync(fp, "utf8");
      if (item.status === "retiredByDesign") {
        if (typeof item.truthMapping !== "string" || !item.truthMapping.trim()) {
          errors.push(`${id}: retiredByDesign requires truthMapping`);
        }
        if (!Array.isArray(item.absenceAnchors) || item.absenceAnchors.length === 0) {
          errors.push(`${id}: retiredByDesign requires absenceAnchors`);
        } else {
          for (const anchor of item.absenceAnchors) {
            if (typeof anchor !== "string" || !anchor) {
              errors.push(`${id}: invalid absenceAnchor`);
              continue;
            }
            for (const file of uiFiles) {
              if (file.text.includes(anchor)) {
                errors.push(`${id}: retired absence anchor still present in ${file.name}: ${anchor}`);
              }
            }
          }
        }
        if (typeof pi.selector === "string" && TESTID_SELECTOR.test(pi.selector)) {
          errors.push(`${id}: retiredByDesign must not point at an active UI testid selector`);
        }
        const anchors = Array.isArray(pi.anchors) && pi.anchors.length > 0 ? pi.anchors : [];
        if (anchors.length === 0) errors.push(`${id}: retired implementation note has no anchors`);
        for (const anchor of anchors) {
          if (typeof anchor !== "string" || !anchor || !text.includes(anchor)) {
            errors.push(`${id}: retired note anchor missing in ${pi.file}: ${String(anchor)}`);
          }
        }
        continue;
      }
      if (item.status !== "active") {
        errors.push(`${id}: status must be active | retiredByDesign (got ${String(item.status)})`);
      }
      if (!isConcreteSelector(pi.selector)) {
        errors.push(`${id}: active selector must be a complete testid/id selector (got ${String(pi.selector)})`);
      }
      const anchors =
        Array.isArray(pi.anchors) && pi.anchors.length > 0 ? pi.anchors : [];
      if (anchors.length === 0) errors.push(`${id}: no anchors`);
      for (const anchor of anchors) {
        if (typeof anchor !== "string" || !anchor || !text.includes(anchor)) {
          errors.push(`${id}: anchor missing in ${pi.file}: ${String(anchor)}`);
        }
      }
    }
    idSets[group] = seen;
  }
  for (const id of ORIGINAL_ACTION_IDS) {
    if (!idSets.actions?.has(id)) errors.push(`missing original action: ${id}`);
  }
  for (const id of ORIGINAL_FIELD_IDS) {
    if (!idSets.fields?.has(id)) errors.push(`missing original field: ${id}`);
  }
  for (const id of REQUIRED_NEW_ACTION_IDS) {
    if (!idSets.actions?.has(id)) errors.push(`missing required new action: ${id}`);
  }
  for (const id of RETIRED_IDS) {
    const retired = allItems(manifest).find((x) => x.id === id);
    if (!retired || retired.status !== "retiredByDesign") {
      errors.push(`retiredByDesign item missing or mislabeled: ${id}`);
    }
  }
  if ((manifest.actions?.length ?? 0) < ORIGINAL_ACTION_IDS.length) {
    errors.push("actions count shrank below original 63");
  }
  if ((manifest.actions?.length ?? 0) < 65) {
    errors.push("new recycle-bin / broken-link actions were not registered");
  }
  const apiFile = manifest.liveApiWiring?.apiFile;
  const apiText = apiFile && existsSync(join(rootDir, apiFile)) ? readFileSync(join(rootDir, apiFile), "utf8") : "";
  if (!apiText) errors.push("liveMemoryApi.ts missing");
  if (!Array.isArray(manifest.apiCalls) || manifest.apiCalls.length < REQUIRED_API.length) {
    errors.push("apiCalls missing");
  } else {
    const pairs = new Set<string>();
    for (const call of manifest.apiCalls) {
      if (!call?.method || !call?.path) {
        errors.push("apiCall without method/path");
        continue;
      }
      if (!String(call.path).startsWith("/superfish/api/")) {
        errors.push(`apiCall path must start with /superfish/api/: ${call.path}`);
      }
      if (call.path.includes("/api/v3/kr-")) errors.push(`sample service path forbidden: ${call.path}`);
      if (!call.anchor || !apiText.includes(call.anchor)) {
        errors.push(`apiCall anchor missing in liveMemoryApi.ts: ${call.method} ${call.path}`);
      }
      pairs.add(`${call.method} ${call.path}`);
    }
    for (const [method, path] of REQUIRED_API) {
      if (!pairs.has(`${method} ${path}`)) errors.push(`missing real API mapping: ${method} ${path}`);
    }
  }
  const permText = JSON.stringify(manifest.permissions ?? []);
  if (!permText.includes("credential-tab")) errors.push("credential removal policy missing");
  if (!permText.includes("moved_to_settings_per_Q2")) errors.push("credentialsEntryPolicy missing");
  if (!manifest.truthMapping || !String(manifest.truthMapping["归档"] ?? "").includes("后端无归档")) {
    errors.push("truthMapping for archive missing");
  }
  return errors;
}

function loadManifest(): any {
  return JSON.parse(readFileSync(resolveManifestPath(), "utf8"));
}

function waitForUi(fn: () => unknown): Promise<unknown> {
  return waitFor(fn, { timeout: 6000 });
}
function byId(root: ParentNode, testId: string): HTMLElement {
  const el = root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`testid not found: ${testId}`);
  return el;
}
function maybeById(root: ParentNode, testId: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}
function clickTab(root: ParentNode, containerTestId: string, label: string): void {
  const wrap = byId(root, containerTestId);
  const tab = Array.from(wrap.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!tab) throw new Error(`tab not found: ${label}`);
  fireEvent.click(tab);
}

let activeServer: MockApiServer | null = null;
afterEach(() => {
  cleanup();
  if (activeServer) activeServer.uninstall();
  activeServer = null;
  vi.unstubAllGlobals();
});

describe("soul-s3 capability conservation", () => {
  it("manifest is valid JSON and passes every status-aware source-anchor, original-id and real-route check", () => {
    const manifest = loadManifest();
    expect(validateManifest(manifest, ROOT)).toEqual([]);
    expect(manifest.actions.length).toBeGreaterThanOrEqual(73);
    expect(manifest.fields.length).toBeGreaterThanOrEqual(18);
    expect(manifest.apiCalls.length).toBeGreaterThanOrEqual(30);
    const retiredActions = manifest.actions.filter((a: any) => a.status === "retiredByDesign");
    expect(retiredActions.map((a: any) => a.id).sort()).toEqual(
      ["act-mem-archive", "act-mem-show-archived", "act-mem-unarchive"].sort(),
    );
    const archivedField = manifest.fields.find((f: any) => f.id === "fld-mem-archived");
    expect(archivedField.status).toBe("retiredByDesign");
    expect(archivedField.absenceAnchors.length).toBeGreaterThan(0);
    // no active item may rely on a prefix pseudo selector
    for (const item of allItems(manifest)) {
      if (item.status !== "active") continue;
      expect(isConcreteSelector(item.preservedIn.selector), `${item.id}: ${item.preservedIn.selector}`).toBe(true);
    }
  });

  it("mutation self-proof: deleting an action / corrupting anchors / pseudo selectors / retired misuse fail loudly", () => {
    const manifest = loadManifest();
    expect(validateManifest(manifest, ROOT)).toEqual([]);

    // 1. delete a brand-new recycle-bin action
    const deletedAction = JSON.parse(JSON.stringify(manifest));
    deletedAction.actions = deletedAction.actions.filter((a: any) => a.id !== "act-maint-trash-purge");
    const e1 = validateManifest(deletedAction, ROOT);
    expect(e1.some((e) => e.includes("act-maint-trash-purge") || e.includes("new recycle-bin"))).toBe(true);

    // 2. delete an original action
    const deletedOriginal = JSON.parse(JSON.stringify(manifest));
    deletedOriginal.actions = deletedOriginal.actions.filter((a: any) => a.id !== "act-kb-save-doc");
    const e2 = validateManifest(deletedOriginal, ROOT);
    expect(e2.some((e) => e.includes("missing original action: act-kb-save-doc"))).toBe(true);

    // 3. corrupt a source anchor
    const badAnchor = JSON.parse(JSON.stringify(manifest));
    badAnchor.actions.find((a: any) => a.id === "act-kb-save-doc").preservedIn.anchors[0] = "definitely-missing-anchor-xyz";
    const e3 = validateManifest(badAnchor, ROOT);
    expect(e3.some((e) => e.includes("definitely-missing-anchor-xyz"))).toBe(true);

    // 4. corrupt an API anchor
    const badApi = JSON.parse(JSON.stringify(manifest));
    badApi.apiCalls[0].anchor = "not-a-real-route-literal";
    const e4 = validateManifest(badApi, ROOT);
    expect(e4.some((e) => e.includes("apiCall anchor missing"))).toBe(true);

    // 5. inject the retired sample service route
    const sampleRoute = JSON.parse(JSON.stringify(manifest));
    sampleRoute.apiCalls.push({ method: "GET", path: "/superfish/api/v3/kr-versions", anchor: "kr-versions" });
    const e5 = validateManifest(sampleRoute, ROOT);
    expect(e5.some((e) => e.includes("sample service path forbidden"))).toBe(true);

    // 6. missing original field
    const missingField = JSON.parse(JSON.stringify(manifest));
    missingField.fields = missingField.fields.filter((f: any) => f.id !== "fld-doc-content");
    const e6 = validateManifest(missingField, ROOT);
    expect(e6.some((e) => e.includes("missing original field: fld-doc-content"))).toBe(true);

    // 7. active item with the old prefix pseudo selector is rejected
    const pseudoSelector = JSON.parse(JSON.stringify(manifest));
    pseudoSelector.actions.find((a: any) => a.id === "act-mem-filter-category").preservedIn.selector =
      '[data-testid="memory-cat-"]';
    const e7 = validateManifest(pseudoSelector, ROOT);
    expect(e7.some((e) => e.includes("act-mem-filter-category") && e.includes("complete testid/id selector"))).toBe(true);

    // 8. retired item without absenceAnchors is rejected
    const retiredNoAbsence = JSON.parse(JSON.stringify(manifest));
    delete retiredNoAbsence.actions.find((a: any) => a.id === "act-mem-archive").absenceAnchors;
    const e8 = validateManifest(retiredNoAbsence, ROOT);
    expect(e8.some((e) => e.includes("act-mem-archive") && e.includes("requires absenceAnchors"))).toBe(true);

    // 9. an absence anchor that actually exists in production UI is rejected
    const retiredLeak = JSON.parse(JSON.stringify(manifest));
    retiredLeak.actions.find((a: any) => a.id === "act-mem-archive").absenceAnchors.push("memory-ai-switch");
    const e9 = validateManifest(retiredLeak, ROOT);
    expect(e9.some((e) => e.includes("absence anchor still present in MemoryLens.tsx: memory-ai-switch"))).toBe(true);

    // 10. retiring an item by attaching it to an unrelated active selector is rejected
    const retiredActiveSelector = JSON.parse(JSON.stringify(manifest));
    retiredActiveSelector.actions.find((a: any) => a.id === "act-mem-show-archived").preservedIn.selector =
      '[data-testid="memory-ai-switch"]';
    const e10 = validateManifest(retiredActiveSelector, ROOT);
    expect(e10.some((e) => e.includes("retiredByDesign must not point at an active UI testid selector"))).toBe(true);

    // 11. deleting a retired original id still breaks original-id conservation
    const deletedRetired = JSON.parse(JSON.stringify(manifest));
    deletedRetired.actions = deletedRetired.actions.filter((a: any) => a.id !== "act-mem-archive");
    const e11 = validateManifest(deletedRetired, ROOT);
    expect(e11.some((e) => e.includes("missing original action: act-mem-archive"))).toBe(true);

    // baseline control group stays green after mutations were made on copies only
    expect(validateManifest(manifest, ROOT)).toEqual([]);
  });

  it("every active manifest selector is a real DOM testid/id in the live fixture workspace", async () => {
    const manifest = loadManifest();
    const server = createFixtureServer().install();
    activeServer = server;
    // Existing doc used to drive a real 409 overwrite-confirm prompt in the import dialog.
    const now = "2026-12-20T00:00:00.000Z";
    server.docs.push({
      docId: "doc-probe-existing",
      relPath: "imports/既有.md",
      title: "既有",
      currentVersion: 1,
      body: "# 既有\n\n旧正文。",
      aiVisible: true,
      updatedAt: now,
      versions: [{ version: 1, content: "# 既有\n\n旧正文。", sha256: "probe-existing-sha", createdAt: now }],
    });

    const seen = new Set<string>();
    const mark = (): void => {
      document.querySelectorAll<HTMLElement>("[data-testid]").forEach((el) => {
        seen.add(`testid:${el.getAttribute("data-testid")}`);
      });
      document.querySelectorAll<HTMLElement>("[id]").forEach((el) => {
        seen.add(`id:${el.id}`);
      });
    };
    const need = (id: string): HTMLElement => byId(document, id);
    const fire = (id: string): void => {
      fireEvent.click(need(id));
    };

    // ---- Stage A: 记忆 lens ----
    let view = render(createElement(MemoryWorkspace));
    await waitForUi(() => expect(maybeById(document, "memory-exhibit-title")?.textContent).toBe("封面的冷暖落点"));
    mark();
    fire("memory-open-context");
    await waitForUi(() => expect(maybeById(document, "memory-exhibit-quote")).not.toBeNull());
    mark();
    fire("memory-edit-btn");
    await waitForUi(() => expect(maybeById(document, "memory-edit-textarea")).not.toBeNull());
    mark();
    fire("memory-edit-cancel");
    await waitForUi(() => expect(maybeById(document, "memory-edit-textarea")).toBeNull());
    fire("proposal-edit-prop-1");
    await waitForUi(() => expect(maybeById(document, "proposal-save-edit-prop-1")).not.toBeNull());
    mark();
    fire("proposal-cancel-edit-prop-1");
    await waitForUi(() => expect(maybeById(document, "proposal-save-edit-prop-1")).toBeNull());
    view.unmount();
    cleanup();

    // ---- Stage B: 知识库 lens, tools dialog, version panel ----
    view = render(createElement(MemoryWorkspace, { initialLens: "knowledge" }));
    await waitForUi(() => expect(maybeById(document, "kb-doc-title")?.textContent).toBe("调色手记"));
    await waitForUi(() => expect(maybeById(document, "kb-reader-body")?.textContent).toContain("海雾蓝要偏青灰半度。"));
    mark();
    fire("kb-import-btn");
    await waitForUi(() => expect(maybeById(document, "kb-import-menu")).not.toBeNull());
    mark();
    fire("kb-import-md");
    await waitForUi(() => expect(maybeById(document, "kb-tools-body")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "kb-preflight-file-input")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "kb-batch-rollback-batch-1")).not.toBeNull());
    mark();
    // AI kind → textarea + scribe action
    fire("kb-preflight-kind-ai");
    await waitForUi(() => expect(maybeById(document, "kb-preflight-ai-text")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "kb-ai-scribe-btn")).not.toBeNull());
    mark();
    // Feishu kind → paste fields (no auto fetching)
    fire("kb-preflight-kind-feishu");
    await waitForUi(() => expect(maybeById(document, "kb-preflight-feishu-text")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "kb-preflight-feishu-title")).not.toBeNull());
    mark();
    // Markdown kind with a real 409 conflict → overwrite confirm
    fire("kb-preflight-kind-md");
    await waitForUi(() => expect(maybeById(document, "kb-preflight-file-input")).not.toBeNull());
    fireEvent.change(need("kb-preflight-file-input"), {
      target: { files: [new File(["# 既有\n\n试图覆盖。"], "既有.md", { type: "text/markdown" })] },
    });
    fire("kb-preflight-add");
    await waitForUi(() => expect(maybeById(document, "kb-import-overwrite")).not.toBeNull());
    mark();
    fire("kb-import-cancel-overwrite");
    // Batch rollback inline confirm
    fire("kb-batch-rollback-batch-1");
    await waitForUi(() => expect(maybeById(document, "kb-batch-rollback-confirm-batch-1")).not.toBeNull());
    mark();
    fire("kb-batch-rollback-cancel-batch-1");
    await waitForUi(() => expect(maybeById(document, "kb-batch-rollback-confirm-batch-1")).toBeNull());
    // Broken links tab
    clickTab(document, "kb-tools-tabs", "修复断链");
    await waitForUi(() => expect(maybeById(document, "broken-relink-bl1")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "vault-broken-links-list")).not.toBeNull());
    mark();
    // Reconcile tab → real missing-doc rows
    clickTab(document, "kb-tools-tabs", "检查本地文件");
    await waitForUi(() => expect(maybeById(document, "kb-tools-run-check")).not.toBeNull());
    fire("kb-tools-run-check");
    await waitForUi(() => expect(maybeById(document, "kb-restore-missing-doc-missing")).not.toBeNull());
    mark();
    // Maintenance tab → trash list + purge inline confirm
    clickTab(document, "kb-tools-tabs", "回收站与断链");
    await waitForUi(() => expect(maybeById(document, "vault-trash-list")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "trash-restore-tr1")).not.toBeNull());
    mark();
    fire("trash-purge-tr1");
    await waitForUi(() => expect(maybeById(document, "trash-purge-confirm-tr1")).not.toBeNull());
    mark();
    fire("trash-purge-cancel-tr1");
    fire("kb-tools-close");
    await waitForUi(() => expect(maybeById(document, "kb-tools-body")).toBeNull());
    // Version panel → versions / preview / restore / confirm
    fire("kb-version-panel-btn");
    await waitForUi(() => expect(maybeById(document, "kb-version-item-3")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "kb-preview-ver-2")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "kb-restore-ver-2")).not.toBeNull());
    mark();
    fire("kb-restore-ver-2");
    await waitForUi(() => expect(maybeById(document, "kb-restore-confirm-2")).not.toBeNull());
    mark();
    fire("kb-restore-cancel-2");
    // Source tab of the inspection side panel
    const sourceTab = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => (b.textContent ?? "").trim() === "来源与核对",
    );
    expect(sourceTab).toBeTruthy();
    fireEvent.click(sourceTab!);
    await waitForUi(() => expect(maybeById(document, "kb-current-source")).not.toBeNull());
    mark();
    view.unmount();
    cleanup();

    // ---- Stage C: 知识库 edit mode, top-level guard dialog, inline guard ----
    view = render(createElement(MemoryWorkspace, { initialLens: "knowledge" }));
    await waitForUi(() => expect(maybeById(document, "kb-reader-body")?.textContent).toContain("海雾蓝要偏青灰半度。"));
    clickTab(document, "kb-mode-tabs", "编辑");
    await waitForUi(() => expect(maybeById(document, "kb-body-textarea")).not.toBeNull());
    mark();
    fireEvent.change(need("kb-body-textarea"), { target: { value: "probe 未保存草稿（顶层守卫）。" } });
    view.rerender(
      createElement(MemoryWorkspace, {
        navTarget: { lens: "knowledge", docId: "doc-banben", seq: 1 },
        onNavTargetHandled: () => undefined,
      }),
    );
    await waitForUi(() => expect(maybeById(document, "kb-leave-guard")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "kb-leave-guard-save")).not.toBeNull());
    mark();
    fire("kb-leave-guard-continue");
    await waitForUi(() => expect(maybeById(document, "kb-leave-guard")).toBeNull());
    view.unmount();
    cleanup();

    view = render(createElement(MemoryWorkspace, { initialLens: "knowledge" }));
    await waitForUi(() => expect(maybeById(document, "kb-reader-body")?.textContent).toContain("海雾蓝要偏青灰半度。"));
    clickTab(document, "kb-mode-tabs", "编辑");
    await waitForUi(() => expect(maybeById(document, "kb-body-textarea")).not.toBeNull());
    fireEvent.change(need("kb-body-textarea"), { target: { value: "probe 未保存草稿（内联守卫）。" } });
    fire("kb-doc-doc-banben");
    await waitForUi(() => expect(maybeById(document, "kb-guard-save")).not.toBeNull());
    mark();
    fire("kb-guard-stay");
    await waitForUi(() => expect(maybeById(document, "kb-guard-save")).toBeNull());
    view.unmount();
    cleanup();

    // ---- Stage D: 语料 lens ----
    view = render(createElement(MemoryWorkspace, { initialLens: "corpus" }));
    await waitForUi(() => expect(maybeById(document, "corpus-source-dsh")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "corpus-source-feishu")).not.toBeNull());
    mark();
    fireEvent.change(need("corpus-search-input"), { target: { value: "绝对不会命中的检索词" } });
    await waitForUi(() => expect(maybeById(document, "corpus-clear-filter")).not.toBeNull());
    mark();
    fire("corpus-clear-filter");
    await waitForUi(() => expect((need("corpus-search-input") as HTMLInputElement).value).toBe(""));
    fireEvent.change(need("corpus-search-input"), { target: { value: "光" } });
    await waitForUi(() => expect(maybeById(document, "corpus-context-btn-101")).not.toBeNull());
    mark();
    fire("corpus-context-btn-101");
    await waitForUi(() => expect(maybeById(document, "corpus-context-timeline")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "corpus-jump-memory")).not.toBeNull());
    mark();
    fire("corpus-excerpt-btn");
    await waitForUi(() => expect(maybeById(document, "corpus-excerpt-notice")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "corpus-goto-proposal")).not.toBeNull());
    mark();
    view.unmount();
    cleanup();

    // ---- Stage E: 关系图谱 lens ----
    view = render(createElement(MemoryWorkspace, { initialLens: "graph" }));
    await waitForUi(() => expect(maybeById(document, "graph-node-memory:m1")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "graph-node-proposal:prop-2")).not.toBeNull());
    mark();
    fireEvent.click(need("graph-node-memory:m1"));
    await waitForUi(() => expect(maybeById(document, "graph-card-origin-btn")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "graph-card-open-memory")).not.toBeNull());
    await waitForUi(() => expect(maybeById(document, "graph-neighbor-memory:m2")).not.toBeNull());
    expect(maybeById(document, "graph-neighbor-doc:doc-tiaose")).toBeNull();
    mark();
    fireEvent.click(need("graph-node-doc:doc-tiaose"));
    await waitForUi(() => expect(maybeById(document, "graph-card-open-doc")).not.toBeNull());
    mark();
    fireEvent.click(need("graph-node-proposal:prop-2"));
    await waitForUi(() => expect(maybeById(document, "graph-card-open-proposal")).not.toBeNull());
    mark();
    view.unmount();
    cleanup();

    const missing = missingActiveSelectors(manifest, seen);
    expect(missing, `active manifest selectors never observed in the live DOM: ${missing.join(", ")}`).toEqual([]);

    // Mutation self-proof for the DOM coverage helper: dropping one observed testid must be detected.
    const mutatedSeen = new Set(seen);
    mutatedSeen.delete("testid:proposal-accept-prop-1");
    expect(missingActiveSelectors(manifest, mutatedSeen)).toContain("act-proposal-accept → [data-testid=\"proposal-accept-prop-1\"]");
  });

  it("production memory directory has zero data.ts / INITIAL_* seed fallback and no sandbox view-mode branch", () => {
    expect(existsSync(join(MEM_DIR, "data.ts"))).toBe(false);
    expect(existsSync(join(MEM_DIR, "EmptyStudioState.tsx"))).toBe(false);
    const files = [
      "useMemoryCollection.ts",
      "useKnowledgeVault.ts",
      "MemoryLens.tsx",
      "KnowledgeLens.tsx",
      "MemoryWorkspace.tsx",
      "CorpusLens.tsx",
      "RelationGraphLens.tsx",
    ];
    for (const f of files) {
      const text = readFileSync(join(MEM_DIR, f), "utf8");
      expect(text).not.toContain("INITIAL_");
      expect(text).not.toMatch(/from\s+["']\.\/data(?:\.ts)?["']/);
    }
    const workspace = readFileSync(join(MEM_DIR, "MemoryWorkspace.tsx"), "utf8");
    const lens = readFileSync(join(MEM_DIR, "MemoryLens.tsx"), "utf8");
    expect(workspace).not.toContain("initialViewMode");
    expect(workspace).not.toContain("requestedViewMode");
    expect(workspace).not.toContain("data-view-mode");
    expect(lens).not.toContain("EmptyStudioState");
    expect(lens).not.toContain("restore-sample-btn");
  });
});

describe("soul-s3 live mapper purity", () => {
  it("memory kind labels come from MEMORY_KIND_LONG_ZH and Memory dto maps entryId/body/aiVisible/kind label", () => {
    expect(memoryKindLabel("preference")).toBe("个人偏好");
    expect(memoryKindLabel("procedure")).toBe("标准流程");
    expect(memoryKindLabel("lesson")).toBe("实战教训");
    expect(memoryKindLabel("rule")).toBe("长期规则");
    expect(memoryKindLabel("unknown_kind")).toBe("unknown_kind");

    const item = mapMemoryDto({
      entryId: "e1",
      scopeKind: "project",
      scopeId: "p1",
      scopeDisplayName: "海光现场",
      kind: "lesson",
      title: "",
      body: "第一行正文标题很长很长很长很长的\n第二行",
      tags: ["a"],
      aiVisible: false,
      status: "active",
      createdAt: "2026-12-29T10:00:00.000Z",
    });
    expect(item.id).toBe("e1");
    expect(item.title.startsWith("第一行正文标题很长")).toBe(true);
    expect(item.category).toBe("实战教训");
    expect(item.kind).toBe("lesson");
    expect(item.aiVisible).toBe(false);
    expect(item.archived).toBe(false);
    expect(item.quote).toBe("");
    expect(item.tags).toEqual(["a"]);
    expect(item.sourceLabel).toContain("海光现场");
  });

  it("mapInbox keeps every memory admission proposal (including function-linked) and splits ready→pending / brewing→deferred", () => {
    const buckets = mapInbox({
      ready: [
        {
          proposalId: "p1",
          kind: "preference",
          title: "标题一",
          body: "正文一",
          storyCard: { proposedTitle: "标题一", proposedBody: "正文一", provenanceKind: "admission" },
        },
        {
          proposalId: "p-fn",
          kind: "procedure",
          title: "职能提案",
          body: "x",
          storyCard: { provenanceKind: "function" },
        },
      ],
      brewing: [
        {
          proposalId: "p2",
          kind: "lesson",
          title: "标题二",
          body: "正文二",
          preflight: { snoozed: true, blockingReason: null },
          storyCard: { proposedTitle: "标题二", proposedBody: "正文二", provenanceKind: "admission" },
        },
      ],
    });
    expect(buckets.pending.map((p) => p.id)).toEqual(["p1", "p-fn"]);
    expect(buckets.pending[0]).toMatchObject({ title: "标题一", summary: "正文一", status: "pending" });
    const fnProp = buckets.pending.find((p) => p.id === "p-fn")!;
    expect(fnProp).toMatchObject({ status: "pending", linkedFunction: true });
    expect(fnProp.sourceLabel).toContain("关联职能");
    expect(buckets.pending[0]!.linkedFunction).toBe(false);
    expect(buckets.deferred.map((p) => p.id)).toEqual(["p2"]);
    expect(buckets.deferred[0]).toMatchObject({ status: "deferred", snoozed: true });
  });

  it("provenance mappers extract real evidence quotes, before/after 2 turns and direct hop1 source_ref (no hop2 patch)", () => {
    const segNode = (id: string, excerpt: string, timestamp: string) => ({
      rel: "source_ref",
      direction: "upstream",
      node: { kind: "corpus_segment", id, title: "会话", excerpt, timestamp },
    });
    const ev = extractAdmissionEvidence({
      hop1: [
        segNode("s1", "第一段原话", "2026-12-28T09:12:00.000Z"),
        segNode("s1", "第一段原话重复", "2026-12-28T09:12:00.000Z"),
        segNode("s2", "第二段原话", ""),
        { rel: "belongs_to_project", node: { kind: "project", id: "prj", title: "现场", excerpt: "略" } },
      ],
      hop2: [],
    });
    expect(ev.count).toBe(2);
    expect(ev.quotes.length).toBe(2);
    expect(ev.quotes[0]).toContain("第一段原话");
    expect(ev.quotes[0]).toContain("2026-12-28");

    const ctx = mapMemoryProvenance({
      // Real backend memory node meta only has { scope, kind, aiVisible } — never sourceRefs.
      root: { kind: "memory", id: "m1", title: "记忆", excerpt: "", meta: { scope: "project:p1", kind: "preference", aiVisible: true } },
      hop1: [
        {
          rel: "source_ref",
          node: {
            kind: "corpus_segment",
            id: "s1",
            title: "会话",
            excerpt: "excerpt",
            timestamp: "2026-12-28T09:12:00.000Z",
            meta: {
              host: "dsh",
              sessionId: "sess-1",
              title: "海光现场",
              role: "user",
              fullText: "完整原话",
              contextBefore: [
                { role: "assistant", text: "前一段" },
                { role: "user", text: "前二段" },
                { role: "user", text: "前三段不该出现" },
              ],
              contextAfter: [
                { role: "assistant", text: "后一段" },
                { role: "user", text: "后二段" },
              ],
            },
          },
        },
      ],
    });
    expect(ctx.quotes.length).toBe(1);
    expect(ctx.quotes[0]!.text).toBe("完整原话");
    expect(ctx.quotes[0]!.speaker).toBe("你");
    expect(ctx.before.length).toBe(2);
    expect(ctx.after.length).toBe(2);
    expect(ctx.sessionName).toBe("海光现场");
    expect(ctx.sessionId).toBe("sess-1");
    expect(ctx.host).toBe("dsh");
    expect(ctx.originLabel).toBe("来源引用 1 条 · 来自「海光现场」");

    // Edited memory version: the new row inherited sourceRefs_json, so the quote is a direct
    // hop1 `source_ref` edge on the new memory; the count comes from direct hop1 source_ref edges.
    const inheritedCtx = mapMemoryProvenance({
      root: {
        kind: "memory",
        id: "m-new",
        title: "新版记忆",
        excerpt: "",
        meta: { scope: "project:p1", kind: "preference", aiVisible: true },
      },
      hop1: [
        {
          rel: "supersedes",
          node: { kind: "memory", id: "m1", title: "旧版记忆", excerpt: "旧正文", timestamp: "2026-12-28T09:12:00.000Z" },
        },
        {
          rel: "source_ref",
          node: {
            kind: "corpus_segment",
            id: "s1",
            title: "会话",
            excerpt: "原话",
            timestamp: "2026-12-28T09:12:00.000Z",
            meta: { host: "dsh", sessionId: "sess-1", title: "海光现场", role: "user", fullText: "新版记忆直接继承的原话" },
          },
        },
      ],
      hop2: [],
    });
    expect(inheritedCtx.quotes.map((q) => q.text)).toEqual(["新版记忆直接继承的原话"]);
    expect(inheritedCtx.sessionName).toBe("海光现场");
    expect(inheritedCtx.originLabel).toBe("来源引用 1 条 · 来自「海光现场」");
    expect((inheritedCtx.originLabel.match(/来源引用 \d+ 条/g) ?? []).length).toBe(1);

    // 3 real inherited sourceRefs: one corpus_segment + two vault_doc direct hop1 source_ref edges.
    // Count must come from those real edges (not from quotes.length and not from a fake root meta).
    const threeSourcesCtx = mapMemoryProvenance({
      root: {
        kind: "memory",
        id: "m-three",
        title: "三条来源的新版记忆",
        excerpt: "",
        meta: { scope: "project:p1", kind: "preference", aiVisible: true },
      },
      hop1: [
        { rel: "supersedes", node: { kind: "memory", id: "m0", title: "旧版", excerpt: "旧", timestamp: "2026-12-28T09:12:00.000Z" } },
        {
          rel: "source_ref",
          node: {
            kind: "corpus_segment",
            id: "s1",
            title: "会话",
            excerpt: "原话",
            timestamp: "2026-12-28T09:12:00.000Z",
            meta: { host: "dsh", sessionId: "sess-1", title: "海光现场", role: "user", fullText: "真实原话" },
          },
        },
        { rel: "source_ref", node: { kind: "vault_doc", id: "doc_a", title: "来源文档 A", excerpt: "摘要 A" } },
        { rel: "source_ref", node: { kind: "vault_doc", id: "doc_b", title: "来源文档 B", excerpt: "摘要 B" } },
      ],
      hop2: [],
    });
    expect(threeSourcesCtx.quotes.map((q) => q.text)).toEqual(["真实原话"]);
    expect(threeSourcesCtx.originLabel).toBe("来源引用 3 条 · 来自「海光现场」");
    expect((threeSourcesCtx.originLabel.match(/来源引用 \d+ 条/g) ?? []).length).toBe(1);

    // The old hop2 "supersedes → old memory → source_ref" shortcut is gone: a corpus segment
    // that only appears in hop2 must not be patched into the quote list.
    const hop2Only = mapMemoryProvenance({
      root: { kind: "memory", id: "m-old", title: "旧版", excerpt: "", meta: { scope: "project:p1", kind: "preference", aiVisible: true } },
      hop1: [
        {
          rel: "supersedes",
          node: { kind: "memory", id: "m0", title: "更旧版记忆", excerpt: "旧正文", timestamp: "2026-12-28T09:12:00.000Z" },
        },
      ],
      hop2: [
        {
          rel: "source_ref",
          node: {
            kind: "corpus_segment",
            id: "s2",
            title: "会话",
            excerpt: "原话",
            timestamp: "2026-12-28T09:12:00.000Z",
            meta: { host: "dsh", sessionId: "sess-1", title: "海光现场", role: "user", fullText: "不该从 hop2 补回的原话" },
          },
        },
      ],
    });
    expect(hop2Only.quotes).toEqual([]);
    expect(hop2Only.originLabel).toBe("来源引用 0 条 · 未检索到逐字原话记录");

    const noQuote = mapMemoryProvenance({ root: { kind: "memory", id: "m", title: "x", excerpt: "", meta: {} }, hop1: [] });
    expect(noQuote.quotes).toEqual([]);
    expect(noQuote.originLabel).toContain("未检索到逐字原话记录");
  });

  it("corpus search/provenance mappers keep session grouping, real host labels and derived memories", () => {
    const view = mapCorpusSearch({
      items: [
        {
          sessionId: "sess-1",
          host: "dsh",
          volumeId: "hot",
          title: "海光诗集·封面讨论",
          hitCount: 3,
          lastEventAt: "2026-12-28T09:20:00.000Z",
          hits: [
            { segmentId: 101, volumeId: "hot", loc: "L12", role: "user", occurredAt: "2026-12-28T09:12:00.000Z", snippet: "海雾原话" },
            { segmentId: 102, role: "assistant", occurredAt: "2026-12-28T09:15:00.000Z", snippet: "第二段" },
          ],
        },
      ],
      warnings: ["提示A"],
    });
    expect(view.warnings).toEqual(["提示A"]);
    expect(view.groups.length).toBe(1);
    const g = view.groups[0]!;
    expect(g.hitCount).toBe(3);
    expect(g.sourceLabel).toBe("桌面会话");
    expect(g.hits.length).toBe(2);
    expect(g.hits[0]).toMatchObject({ id: "101", segmentId: 101, speaker: "你", sessionId: "sess-1", host: "dsh", sessionName: "海光诗集·封面讨论" });

    const ctx = mapCorpusProvenance(101, {
      root: {
        kind: "corpus_segment",
        id: "101",
        title: "海光诗集·封面讨论",
        excerpt: "海雾原话",
        meta: {
          host: "dsh",
          sessionId: "sess-1",
          volumeId: "hot",
          title: "海光诗集·封面讨论",
          role: "user",
          occurredAt: "2026-12-28T09:12:00.000Z",
          fullText: "完整段落",
          contextBefore: [{ role: "assistant", text: "前" }],
          contextAfter: [{ role: "user", text: "后" }],
        },
      },
      hop1: [
        { rel: "derived_memory", node: { kind: "memory", id: "m1", title: "沉淀记忆", excerpt: "摘要" } },
        { rel: "belongs_to_session", node: { kind: "session", id: "sess-1", title: "会话", excerpt: "" } },
      ],
      hop2: [{ rel: "derived_memory", node: { kind: "memory", id: "m1", title: "重复", excerpt: "" } }],
    });
    expect(ctx.text).toBe("完整段落");
    expect(ctx.before.length).toBe(1);
    expect(ctx.after.length).toBe(1);
    expect(ctx.relatedMemories).toEqual([{ id: "m1", title: "沉淀记忆", excerpt: "摘要" }]);
    const empty = mapCorpusProvenance(999, { root: { kind: "corpus_segment", id: "999", title: "", excerpt: "", meta: {} }, hop1: [] });
    expect(empty.relatedMemories).toEqual([]);
    expect(empty.text).toBe("");
  });

  it("buildUniqueRelPath avoids silent overwrite and sanitizes titles", () => {
    expect(buildUniqueRelPath("vault/海光", "海雾笔记", [])).toBe("vault/海光/海雾笔记.md");
    expect(buildUniqueRelPath("vault/海光", "海雾笔记", ["vault/海光/海雾笔记.md"])).toBe("vault/海光/海雾笔记-2.md");
    expect(buildUniqueRelPath("", "a/b:c*d", [])).toBe("a-b-c-d.md");
    expect(buildUniqueRelPath("", "   ", [])).toBe("未命名文档.md");
  });

  it("knowledge graph mapper produces real kinds (pending proposal separate from memory) and deterministic engine layout", () => {
    const graph = mapKnowledgeGraph({
      nodes: [
        { id: "memory:m1", kind: "memory", title: "记忆一", degree: 1 },
        { id: "doc:d1", kind: "doc", title: "文档一", degree: 1 },
        { id: "folder:f1", kind: "folder", title: "目录一", degree: 1 },
        { id: "skill:s1", kind: "skill", title: "职能一", degree: 1 },
        // real backend pending proposal shape: kind "memory" + pendingCheck true + id proposal:*
        { id: "proposal:p1", kind: "memory", title: "待核对提案", degree: 0, pendingCheck: true, layer: 1 },
        { id: "mystery:x1", kind: "mystery", title: "其它节点", degree: 0 },
      ],
      edges: [
        { id: "e1", from: "memory:m1", to: "doc:d1", rel: "provenance" },
        { id: "e2", from: "doc:d1", to: "folder:f1", rel: "contains", dashed: true },
        { id: "e3", from: "memory:m1", to: "skill:s1", rel: "same_scope" },
        { id: "e4", from: "memory:m1", to: "missing:node", rel: "semantic" },
      ],
    });
    expect(graph.nodes.map((n) => n.kind)).toEqual(["memory", "doc", "folder", "skill", "pending", "other"]);
    expect(graph.nodes.some((n) => (n.kind as string) === "work" || (n.kind as string) === "quote")).toBe(false);
    expect(graph.edges.length).toBe(3);
    expect(graph.edges.find((e) => e.id === "e2")).toMatchObject({ dashed: true, rel: "contains" });
    expect(graph.edges.find((e) => e.id === "e1")).toMatchObject({ dashed: false, rel: "provenance" });
    expect(graph.nodes.find((n) => n.id === "memory:m1")!.memoryId).toBe("m1");
    expect(graph.nodes.find((n) => n.id === "doc:d1")!.docId).toBe("d1");
    const pending = graph.nodes.find((n) => n.id === "proposal:p1")!;
    expect(pending).toMatchObject({ kind: "pending", proposalId: "p1", pendingCheck: true });
    expect(pending.memoryId).toBeUndefined();
    expect(pending.docId).toBeUndefined();

    const brainNodes = toConstellationBrainNodes(graph.nodes);
    const brainEdges = toConstellationBrainEdges(graph.edges);
    expect(brainNodes.find((n) => n.id === "memory:m1")!.kind).toBe("memory");
    expect(brainNodes.find((n) => n.id === "skill:s1")!.kind).toBe("function");
    expect(brainNodes.find((n) => n.id === "proposal:p1")!.meta).toMatchObject({ nodeKind: "pending", pendingCheck: true });

    const a = arrange(brainNodes, brainEdges, null);
    const b = arrange(brainNodes, brainEdges, null);
    const reversed = arrange([...brainNodes].reverse(), [...brainEdges].reverse(), null);
    expect(b.positioned.map((p) => [p.node.id, p.x, p.y])).toEqual(a.positioned.map((p) => [p.node.id, p.x, p.y]));
    expect(reversed.positioned.map((p) => p.node.id)).toEqual(a.positioned.map((p) => p.node.id));
    a.positioned.forEach((pa, idx) => {
      const pb = reversed.positioned[idx]!;
      expect(pa.x).toBeCloseTo(pb.x, 6);
      expect(pa.y).toBeCloseTo(pb.y, 6);
      expect(pa.x).toBeGreaterThanOrEqual(0);
      expect(pa.x).toBeLessThanOrEqual(VIEW_W);
      expect(pa.y).toBeGreaterThanOrEqual(0);
      expect(pa.y).toBeLessThanOrEqual(VIEW_H);
    });
    // no Math.random in production mapper or graph component
    const mappers = readFileSync(join(MEM_DIR, "memoryLiveMappers.ts"), "utf8");
    const graphComp = readFileSync(join(MEM_DIR, "RelationGraphLens.tsx"), "utf8");
    expect(mappers).not.toContain("Math.random");
    expect(graphComp).not.toContain("Math.random");
  });
});
