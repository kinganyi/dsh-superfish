// @vitest-environment jsdom
/**
 * S4 capability conservation (25 actions / 20 fields) — source binding,
 * mutation self-proof AND real jsdom interaction reachability of every
 * preservedIn selector through the live LivePartnersPage.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LivePartnersPage } from "../src/client/components/partners/index.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { createMockServer, createSample3State } from "./soul-s4-fixtures.ts";

const REPO_ROOT = process.cwd();
const CAP_FIXTURE_PATH = path.resolve(REPO_ROOT, "tests", "fixtures", "partners-function-workshop.json");

interface PreservedRef {
  readonly ref?: string;
  readonly component: string;
  readonly selector: string;
  readonly label?: string;
  readonly reachableAt?: string;
}
interface CapItem {
  readonly id: string;
  readonly preservedIn: PreservedRef;
}
interface CapabilityDoc {
  readonly actions: CapItem[];
  readonly fields: CapItem[];
  readonly preservedIn: PreservedRef[];
  readonly sandboxMode?: string;
}

function selectorExists(source: string, selector: string): boolean {
  const exact = /^\[data-testid="([^"]+)"\]$/.exec(selector);
  if (exact) {
    const name = exact[1]!;
    return (
      source.includes(`data-testid="${name}"`) ||
      source.includes(`data-testid={\`${name}`) ||
      new RegExp(`data-testid=\\{[^}]*["']${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`).test(source)
    );
  }
  const prefix = /^\[data-testid\^="([^"]+)"\]$/.exec(selector);
  if (prefix) {
    const name = prefix[1]!;
    return (
      source.includes(`data-testid="${name}`) ||
      source.includes(`data-testid={\`${name}`) ||
      new RegExp(`data-testid=\\{[^}]*["']${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`).test(source)
    );
  }
  return false;
}

interface ValidationResult {
  readonly missingFiles: string[];
  readonly missingSelectors: string[];
  readonly countErrors: string[];
  readonly brokenRefs: string[];
}
function validateCapability(
  cap: CapabilityDoc,
  readSource: (component: string) => string = (component) => readFileSync(path.resolve(REPO_ROOT, component), "utf8"),
  exists: (component: string) => boolean = (component) => existsSync(path.resolve(REPO_ROOT, component)),
): ValidationResult {
  const missingFiles: string[] = [];
  const missingSelectors: string[] = [];
  const countErrors: string[] = [];
  const brokenRefs: string[] = [];
  if (cap.actions.length !== 25) countErrors.push(`actions=${cap.actions.length} expected 25`);
  if (cap.fields.length !== 20) countErrors.push(`fields=${cap.fields.length} expected 20`);
  const actionIds = new Set(cap.actions.map((item) => item.id));
  const fieldIds = new Set(cap.fields.map((item) => item.id));
  if (actionIds.size !== cap.actions.length) countErrors.push("duplicate action ids");
  if (fieldIds.size !== cap.fields.length) countErrors.push("duplicate field ids");
  const cache = new Map<string, string>();
  const read = (component: string): string => {
    if (!cache.has(component)) cache.set(component, readSource(component));
    return cache.get(component)!;
  };
  const items = [
    ...cap.actions.map((item) => ({ ...item, group: "action" })),
    ...cap.fields.map((item) => ({ ...item, group: "field" })),
  ];
  for (const item of items) {
    const target = item.preservedIn;
    if (!target || !target.component || !target.selector) {
      brokenRefs.push(`${item.group}:${item.id} missing preservedIn`);
      continue;
    }
    if (!exists(target.component)) {
      missingFiles.push(`${item.group}:${item.id} -> ${target.component}`);
      continue;
    }
    if (!selectorExists(read(target.component), target.selector)) {
      missingSelectors.push(`${item.group}:${item.id} -> ${target.component} ${target.selector}`);
    }
  }
  for (const ref of cap.preservedIn) {
    if (!ref.ref) {
      brokenRefs.push("preservedIn entry missing ref");
      continue;
    }
    const [group, ...rest] = ref.ref.split(":");
    const id = rest.join(":");
    if (group === "action" && !actionIds.has(id)) brokenRefs.push(`unknown action ref ${ref.ref}`);
    else if (group === "field" && !fieldIds.has(id)) brokenRefs.push(`unknown field ref ${ref.ref}`);
    if (!exists(ref.component)) {
      missingFiles.push(`preservedIn:${ref.ref} -> ${ref.component}`);
      continue;
    }
    if (!selectorExists(read(ref.component), ref.selector)) {
      missingSelectors.push(`preservedIn:${ref.ref} -> ${ref.component} ${ref.selector}`);
    }
  }
  return { missingFiles, missingSelectors, countErrors, brokenRefs };
}
function allClear(result: ValidationResult): boolean {
  return (
    result.missingFiles.length === 0 &&
    result.missingSelectors.length === 0 &&
    result.countErrors.length === 0 &&
    result.brokenRefs.length === 0
  );
}

class MemStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}
vi.stubGlobal("localStorage", new MemStorage());
const noop = (): void => undefined;

beforeEach(() => {
  localStorage.clear();
  clearSuperfishCache();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("localStorage", new MemStorage());
});

function isUsableElement(el: HTMLElement): boolean {
  if (el.getAttribute("aria-hidden") === "true") return false;
  if (
    (el instanceof HTMLButtonElement ||
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement) &&
    el.disabled
  ) {
    return false;
  }
  const style = window.getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
}

/** Real DOM reachability probe: connected + usable element matching the selector. */
function queryReachable(selector: string, root: ParentNode = document): HTMLElement | null {
  const matches = [...root.querySelectorAll<HTMLElement>(selector)].filter(
    (el) => el.isConnected && isUsableElement(el),
  );
  return matches[0] ?? null;
}

describe("S4 capability conservation (25 actions / 20 fields)", () => {
  const rawCapFixture = readFileSync(CAP_FIXTURE_PATH, "utf8");
  const cap = JSON.parse(rawCapFixture) as CapabilityDoc;

  it("01. 台账保持 25 actions / 20 fields、无重复标识，且全部 preservedIn selector 真实存在于源文件", () => {
    expect(cap.actions).toHaveLength(25);
    expect(cap.fields).toHaveLength(20);
    expect(cap.sandboxMode).toBe("live-backend-real-api-http");
    const result = validateCapability(cap);
    expect(result).toEqual({ missingFiles: [], missingSelectors: [], countErrors: [], brokenRefs: [] });
    expect(allClear(result)).toBe(true);
    // In-repo fixture portability: relative repo component paths and no machine-local absolute paths.
    expect(rawCapFixture).not.toMatch(/\b[A-Za-z]:[\\/]/);
    expect(rawCapFixture).not.toMatch(/\\\\[A-Za-z0-9]/);
    const preservedRefs = [
      ...cap.actions.map((item) => item.preservedIn),
      ...cap.fields.map((item) => item.preservedIn),
      ...cap.preservedIn,
    ];
    for (const ref of preservedRefs) {
      expect(path.isAbsolute(ref.component)).toBe(false);
      expect(ref.component).not.toContain("..");
    }
  });

  it("02. 变异自证：删除 action、篡改 selector、篡改源码 testid 判据均响亮失败；恢复后变绿", () => {
    expect(allClear(validateCapability(cap))).toBe(true);
    const fewerActions = structuredClone(cap);
    fewerActions.actions.splice(0, 1);
    const resultA = validateCapability(fewerActions);
    expect(allClear(resultA)).toBe(false);
    expect(resultA.countErrors.some((message) => message.includes("actions=24"))).toBe(true);

    const tamperedCap = structuredClone(cap);
    const targetItem = tamperedCap.actions.find((item) => item.id === "draft.save")!;
    (targetItem.preservedIn as { selector: string }).selector = '[data-testid="save-draft-btn-tampered"]';
    const resultB = validateCapability(tamperedCap);
    expect(allClear(resultB)).toBe(false);
    expect(resultB.missingSelectors.some((line) => line.includes("draft.save"))).toBe(true);

    const resultC = validateCapability(cap, (component) => {
      const source = readFileSync(path.resolve(REPO_ROOT, component), "utf8");
      if (component.endsWith("FunctionWorkshop.tsx")) {
        return source.replace('data-testid="save-draft-btn"', 'data-testid="save-draft-btn-mutated"');
      }
      return source;
    });
    expect(allClear(resultC)).toBe(false);
    expect(resultC.missingSelectors.some((line) => line.includes("draft.save"))).toBe(true);
    expect(allClear(validateCapability(cap))).toBe(true);

    // DOM-layer mutation self-proof: the reachability probe used by test 03
    // must fail when the testid changes or the real button becomes disabled.
    const probe = document.createElement("div");
    probe.innerHTML = '<button type="button" data-testid="save-draft-btn">保存草稿</button>';
    document.body.appendChild(probe);
    try {
      const button = probe.querySelector("button")!;
      expect(queryReachable('[data-testid="save-draft-btn"]', probe)).toBe(button);
      button.setAttribute("data-testid", "save-draft-btn-mutated");
      expect(queryReachable('[data-testid="save-draft-btn"]', probe)).toBeNull();
      button.setAttribute("data-testid", "save-draft-btn");
      button.disabled = true;
      expect(queryReachable('[data-testid="save-draft-btn"]', probe)).toBeNull();
      button.disabled = false;
      expect(queryReachable('[data-testid="save-draft-btn"]', probe)).toBe(button);
    } finally {
      probe.remove();
    }
  });

  it("03. 真实 DOM 可达性：渲染 LivePartnersPage 逐项交互，45 个 selector 全部出现在真实可操作分支", async () => {
    const state = createSample3State();
    const server = createMockServer({ state });
    server.install();
    const allSelectors = [
      ...new Set([
        ...cap.actions.map((item) => item.preservedIn.selector),
        ...cap.fields.map((item) => item.preservedIn.selector),
        ...cap.preservedIn.map((ref) => ref.selector),
      ]),
    ];
    const reachable = new Map<string, HTMLElement>();
    const snap = (): void => {
      for (const selector of allSelectors) {
        if (reachable.has(selector)) continue;
        const el = queryReachable(selector, document);
        if (el) {
          expect(el.matches(selector), `${selector} 必须在捕获当下匹配真实 DOM 元素`).toBe(true);
          reachable.set(selector, el);
        }
      }
    };
    render(createElement(LivePartnersPage, { onOpenSheHome: noop }));
    await screen.findByTestId("partner-card-wrap-designer");
    fireEvent.click(screen.getByTestId("partner-open-designer"));
    await screen.findByTestId("lens-detail-view");
    // legacy.import_function reachable & opens real panel
    const importBtn = screen.getByTestId("import-function-btn") as HTMLButtonElement;
    expect(importBtn.disabled).toBe(false);
    fireEvent.click(importBtn);
    await screen.findByTestId("import-panel");
    snap();
    fireEvent.click(await screen.findByTestId("fn-open-rev-fn-experience-design"));
    await screen.findByTestId("revision-workshop");
    snap();

    // Fields & toolbar actions are enabled inputs/buttons.
    for (const id of [
      "step-name-input",
      "step-prompt-input",
      "criteria-input",
      "step-add",
      "evidence-required-checkbox",
      "new-revision-btn",
      "ai-draft-btn",
      "merge-fn-btn",
      "save-draft-btn",
      "discard-btn",
      "submit-publish-btn",
    ]) {
      const el = screen.getByTestId(id) as HTMLInputElement | HTMLButtonElement;
      expect(el.disabled, `${id} should be enabled`).toBe(false);
    }
    // Step rail actions really work (and exist for dynamic prefixes).
    const countBefore = screen.getByTestId("steps-count").textContent;
    fireEvent.click(screen.getByTestId("step-add"));
    expect(screen.getByTestId("steps-count").textContent).not.toBe(countBefore);
    fireEvent.click(screen.getByTestId("step-up-2"));
    fireEvent.click(screen.getByTestId("step-remove-2"));
    expect(screen.getByTestId("undo-bar")).toBeTruthy();
    snap();

    // Evidence panel & test tools (outcome + case forms).
    fireEvent.click(screen.getByTestId("main-tab-tests"));
    await screen.findByTestId("evidence-column");
    expect((screen.getByTestId("open-evidence-btn") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("submit-test-btn"));
    await screen.findByTestId("outcome-form");
    snap();
    fireEvent.click(screen.getByTestId("add-case-btn"));
    await screen.findByTestId("add-case-form");
    snap();
    fireEvent.click(screen.getByTestId("open-evidence-btn"));
    await screen.findByTestId("evidence-records");
    snap();
    const closeBtn = document.querySelector<HTMLButtonElement>(".sf-inspection-close")!;
    fireEvent.click(closeBtn);
    // jsdom does not dispatch CSS transition events: complete the leaving
    // animation explicitly (the real browser fires animationend on its own).
    const leavingPanel = document.querySelector<HTMLElement>(".sf-inspection-panel.is-leaving")!;
    expect(leavingPanel).toBeTruthy();
    // React's vendored event name in jsdom may be webkitAnimationEnd; fire both
    // standard and prefixed animation-end events as a real browser would.
    fireEvent.animationEnd(leavingPanel);
    fireEvent(leavingPanel, new Event("webkitAnimationEnd", { bubbles: true }));
    await waitFor(() => expect(document.querySelector(".sf-inspection-close")).toBeNull());

    // Rollback inline strip (existing superseded revision).
    fireEvent.click(screen.getByTestId("rollback-btn"));
    await screen.findByTestId("rollback-strip");
    snap();
    fireEvent.click(screen.getByTestId("rollback-cancel"));

    // Body fields.
    fireEvent.click(screen.getByTestId("main-tab-content"));
    fireEvent.click(screen.getByTestId("mid-tab-body"));
    for (const id of ["body-input", "covers-input", "does-not-cover-input"]) {
      expect((screen.getByTestId(id) as HTMLTextAreaElement).disabled).toBe(false);
    }
    snap();

    // Reasons fields + source memory + revision history selection.
    fireEvent.click(screen.getByTestId("mid-tab-reasons"));
    for (const id of ["why-change-input", "prediction-input", "function-criteria-input"]) {
      expect((screen.getByTestId(id) as HTMLInputElement | HTMLTextAreaElement).disabled).toBe(false);
    }
    expect((screen.getByTestId("view-source-memory-btn") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("revision-history-published"));
    expect(screen.getByTestId("revision-workshop").getAttribute("data-version")).toBe("online");
    fireEvent.click(screen.getByTestId("revision-history-draft"));
    expect(screen.getByTestId("revision-workshop").getAttribute("data-version")).toBe("draft");
    snap();

    // Criteria gate: change overall criteria, open preflight/gate, close; then save draft.
    fireEvent.change(screen.getByTestId("function-criteria-input"), { target: { value: "总体新标准_可达性" } });
    fireEvent.click(screen.getByTestId("main-tab-review"));
    await screen.findByTestId("preflight-panel");
    snap();
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    expect(screen.getByTestId("criteria-compare")).toBeTruthy();
    expect((screen.getByTestId("gate-approve") as HTMLButtonElement).disabled).toBe(false);
    snap();
    fireEvent.click(screen.getByTestId("gate-edit-more"));
    await waitFor(() => expect(screen.queryByTestId("publish-gate")).toBeNull());
    fireEvent.click(screen.getByTestId("main-tab-content"));
    fireEvent.click(screen.getByTestId("mid-tab-steps"));
    fireEvent.click(screen.getByTestId("save-draft-btn"));
    await waitFor(() => expect(screen.getByTestId("workshop-feedback").textContent).toContain("草稿已保存"));
    expect(state.calls.some((call) => call.method === "PATCH" && call.path.includes("/functions/revisions/"))).toBe(true);

    // Merge dialog: candidate prefix + status note + confirm.
    fireEvent.click(screen.getByTestId("merge-fn-btn"));
    await screen.findByTestId("draft-tools-dialog");
    expect(document.querySelector('[data-testid^="merge-candidate-"]')).toBeTruthy();
    expect(screen.getByTestId("merge-status-note")).toBeTruthy();
    expect((screen.getByTestId("merge-confirm-btn") as HTMLButtonElement).disabled).toBe(true);
    const mergeCandidate = document.querySelector<HTMLButtonElement>('[data-testid^="merge-candidate-"]')!;
    expect(mergeCandidate).toBeTruthy();
    expect(mergeCandidate.disabled).toBe(false);
    fireEvent.click(mergeCandidate);
    expect((screen.getByTestId("merge-confirm-btn") as HTMLButtonElement).disabled).toBe(false);
    snap();
    fireEvent.click(screen.getByTestId("merge-cancel-btn"));

    // AI dialog: kinds, start (real task), proposal card buttons; ignore closes.
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    await screen.findByTestId("draft-tools-dialog");
    for (const kind of ["improve", "merge", "deprecate", "create"]) {
      expect(screen.getByTestId(`ai-kind-${kind}`)).toBeTruthy();
    }
    fireEvent.change(screen.getByTestId("ai-why-input"), { target: { value: "可达性检查" } });
    fireEvent.click(screen.getByTestId("ai-start-btn"));
    await screen.findByTestId("ai-proposal-card");
    await waitFor(() => expect((screen.getByTestId("ai-adopt-btn") as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByTestId("ai-ignore-btn") as HTMLButtonElement).disabled).toBe(false);
    snap();
    fireEvent.click(screen.getByTestId("ai-ignore-btn"));

    const notReachable = allSelectors.filter((selector) => !reachable.has(selector));
    expect(notReachable).toEqual([]);
    expect(reachable.size).toBe(allSelectors.length);
  });
});
