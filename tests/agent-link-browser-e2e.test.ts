/**
 * Agent Link browser E2E (isolated, synthetic).
 *
 * Runs real React components (AgentLinkPanel, AgentLinkSettings, SessionForwardDialog, ProjectFollowPage's
 * basic/advanced session surfaces and the real applySpectate/shell.overlay bridge) in a headless Edge
 * browser against a local HTTP server that calls the real agent-link routes, real host assembly
 * (createAgentLinkHostAssembly with synthetic LinkDrivers), real ForwardService + w24-forward route and
 * real SQLite migrations. No real account, no ~/.codex, no desktop window, no external network.
 *
 * One command:
 *   node "$env:DSH_SOURCE\node_modules\vitest\vitest.mjs" run --no-cache --configLoader native --maxWorkers=1 tests/agent-link-browser-e2e.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { createRequire } from "node:module";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import {
  createAgentLinkHostAssembly,
  type AcpClientPoolLike,
  type AcpLaunchResolver,
  type AgentLinkHostAssembly,
  type AgentLinkHostEngine,
} from "../src/host/agent-link-host.ts";
import { ForwardService, type AgentLinkForwardSendInput } from "../src/app/forward-service.ts";
import { tryHandleAgentLinkRoutes } from "../src/host/routes/agent-link-routes.ts";
import { tryHandleSessionsRoomsRoutes } from "../src/host/routes/sessions-rooms-routes.ts";
import { createW24ForwardRouteHandler } from "../src/host/routes/w24-forward-routes.ts";
import { panelAttribution, type RouteContext } from "../src/host/route-helpers.ts";
import type { LinkApp, LinkDiscovery, LinkDriver, LinkScope, LinkTurn } from "../src/shared/agent-link.ts";
import type { SessionView } from "../src/domain/projects.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";

const LF = String.fromCharCode(10);
const FORWARD_TEXT = "  首部空格保留" + LF + "第二行 emoji 😀  " + LF + LF;
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const OUTPUT_DIR = process.env.AGENT_LINK_BROWSER_OUT?.trim() || join(tmpdir(), "agent-link-browser-e2e-out");
const REPORT_PATH = join(OUTPUT_DIR, "browser-report.json");
const TS = "2026-12-28T00:00:00.000Z";
const OWNER = "owner";
/** Host-environment knobs that could wire a real remote bridge or bridge RPC into this synthetic scene. */
const ISOLATED_ENV_KEYS = [
  "AGENT_LINK_REMOTE_BRIDGES_JSON",
  "SUPERFISH_AGENT_LINK_BRIDGE_TOKEN",
  "SUPERFISH_AGENT_LINK_BRIDGE_PROFILE_ID",
] as const;
const savedEnv = new Map<string, string | undefined>();

/* --------------------------------------------------------------------------------------------- */
/* Pure judgement functions (also mutation-tested below)                                         */
/* --------------------------------------------------------------------------------------------- */

export interface TextBox {
  readonly text: string;
  readonly fontSize: number;
  readonly tag?: string;
}

export function fontSizeViolations(items: readonly TextBox[], minimum = 15): readonly TextBox[] {
  return items.filter((item) => !(item.fontSize >= minimum));
}

export interface ControlHit {
  readonly label: string;
  readonly hitInside: boolean;
  readonly hit?: string;
}

export function controlsNotExposed(controls: readonly ControlHit[]): readonly ControlHit[] {
  return controls.filter((control) => control.hitInside !== true);
}

export interface OverflowBox {
  readonly what: string;
  readonly scrollWidth: number;
  readonly clientWidth: number;
}

export function horizontalOverflowItems(items: readonly OverflowBox[], tolerance = 2): readonly OverflowBox[] {
  return items.filter((item) => item.scrollWidth > item.clientWidth + tolerance && item.clientWidth > 0);
}

export interface ClickRect {
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export function overlappingPairs(rects: readonly ClickRect[], tolerance = 1): ReadonlyArray<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i]!;
      const b = rects[j]!;
      const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (w > tolerance && h > tolerance) pairs.push([a.label, b.label]);
    }
  }
  return pairs;
}

export type Rgba = readonly [number, number, number, number];

export function parseColor(raw: string): Rgba {
  const match = /rgba?\(([^)]+)\)/i.exec(raw || "");
  if (!match) return [0, 0, 0, 1];
  const parts = match[1]!.split(/[,\s/]+/).filter((part) => part.length > 0).map(Number);
  const r = Number.isFinite(parts[0]) ? parts[0]! : 0;
  const g = Number.isFinite(parts[1]) ? parts[1]! : 0;
  const b = Number.isFinite(parts[2]) ? parts[2]! : 0;
  const a = parts.length > 3 && Number.isFinite(parts[3]) ? parts[3]! : 1;
  return [r, g, b, a];
}

function over(foreground: readonly number[], background: readonly number[]): [number, number, number] {
  const alpha = foreground[3] ?? 1;
  return [
    foreground[0]! * alpha + background[0]! * (1 - alpha),
    foreground[1]! * alpha + background[1]! * (1 - alpha),
    foreground[2]! * alpha + background[2]! * (1 - alpha),
  ];
}

function relativeLuminance(rgb: readonly number[]): number {
  const channel = (value: number): number => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb[0]!) + 0.7152 * channel(rgb[1]!) + 0.0722 * channel(rgb[2]!);
}

export function contrastRatio(foreground: string | readonly number[], background: string | readonly number[]): number {
  const fg = typeof foreground === "string" ? parseColor(foreground) : foreground;
  const bg = typeof background === "string" ? parseColor(background) : background;
  const bgRgb: [number, number, number] = [bg[0]!, bg[1]!, bg[2]!];
  const fgRgb = over(fg, bgRgb);
  const l1 = relativeLuminance(fgRgb);
  const l2 = relativeLuminance(bgRgb);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export interface ContrastPair {
  readonly selector: string;
  readonly text: string;
  readonly color: string;
  readonly background: string;
  readonly fontSize: number;
  readonly fontWeight: number;
  readonly disabled?: boolean;
}

export function contrastIssues(pairs: readonly ContrastPair[]): ReadonlyArray<ContrastPair & { ratio: number }> {
  const issue: Array<ContrastPair & { ratio: number }> = [];
  for (const pair of pairs) {
    if (pair.disabled) continue;
    const ratio = contrastRatio(pair.color, pair.background);
    const large = pair.fontSize >= 24 || (pair.fontSize >= 18.66 && pair.fontWeight >= 700);
    const threshold = large ? 3 : 4.5;
    if (ratio < threshold) issue.push({ ...pair, ratio });
  }
  return issue;
}

/* --------------------------------------------------------------------------------------------- */
/* Harness entry (bundled with React from the DSH pnpm store)                                    */
/* --------------------------------------------------------------------------------------------- */

/* HARNESS_ENTRY_BEGIN */
const HARNESS_ENTRY = `import { useMemo, useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { AgentLinkPanel } from "../../src/client/agent-link/AgentLinkPanel.tsx";
import { AgentLinkSettings } from "../../src/client/agent-link/AgentLinkSettings.tsx";
import { SessionForwardDialog } from "../../src/client/forward/SessionForwardDialog.tsx";
import { applySpectate } from "../../src/client/spectate/index.tsx";
import { resolvePalette, tokensToCssVars } from "../../src/client/theme.ts";
import { W3_STORAGE_CSS } from "../../src/client/pages/settings/w3-storage/styles.ts";
import ProjectFollowPage from "../../src/client/stage-n1/project-follow/index.tsx";

const LF = String.fromCharCode(10);
const FORWARD_TEXT = "  首部空格保留" + LF + "第二行 emoji 😀  " + LF + LF;

const params = new URLSearchParams(location.search);
const view = params.get("view") ?? "panel";
const theme = params.get("theme") === "dark" ? "dark" : "light";
const width = Number(params.get("width") ?? (view === "panel" ? "380" : "1040"));
const projectSessions = params.get("sessions") === "1";

type AnyRecord = Record<string, any>;
const H: AnyRecord = {
  draftCalls: [],
  forwardClosed: 0,
  forwardDone: 0,
  submitEvents: [],
  basic: { bindCalls: [], listProjectCalls: [], bound: null, candidateCalls: 0, quickCreated: false },
  errors: [],
};
(window as AnyRecord).__h = H;

window.addEventListener("error", (event) => H.errors.push(String((event as ErrorEvent).message ?? "error")));
window.addEventListener("unhandledrejection", (event) => H.errors.push(String((event as PromiseRejectionEvent).reason ?? "rejection")));
window.addEventListener("submit", (event) => {
  H.submitEvents.push((event.target as HTMLElement | null)?.getAttribute?.("data-testid") ?? "form");
}, true);

document.documentElement.dataset.theme = theme;
document.documentElement.style.colorScheme = theme;

const baseCss = [
  "html,body{margin:0;padding:0;}",
  "body{font-family:system-ui,'Segoe UI','Microsoft YaHei UI',sans-serif;min-height:100vh;}",
  "button,input,select,textarea{font-family:inherit;}",
  "[data-harness-topbar]{position:fixed;left:0;top:0;height:36px;right:0;z-index:2147483600;display:flex;align-items:center;padding:0 12px;box-sizing:border-box;font-size:15px;background:var(--sf-surface);border-bottom:1px solid var(--sf-border);color:var(--sf-ink-2);pointer-events:none;}",
  "[data-window-controls]{position:fixed;right:0;top:0;height:36px;width:138px;z-index:2147483647;display:flex;gap:4px;justify-content:flex-end;align-items:stretch;background:var(--sf-surface);font-size:15px;}",
  "[data-window-controls] button{width:42px;min-height:36px;font-size:15px;border:0;background:var(--sf-surface);color:var(--sf-ink);cursor:default;}",
  ".sf-dialog-close{font-size:15px;}",
  ".harness-page{min-height:100vh;box-sizing:border-box;padding:60px 24px 24px 24px;background:var(--sf-bg);color:var(--sf-ink);}",
  ".harness-rail{box-sizing:border-box;padding:14px;background:var(--sf-surface);border:1px solid var(--sf-border);border-radius:12px;}",
  ".harness-card{box-sizing:border-box;background:var(--sf-surface);border:1px solid var(--sf-border);border-radius:12px;padding:18px;}",
  ".harness-muted{font-size:15px;color:var(--sf-ink-2);}",
].join(LF);

const palette = resolvePalette(theme, theme === "dark");
const themeVars = tokensToCssVars(palette, "warroom") as CSSProperties;

const styleCss = [
  ":root{",
  "--dsw-font-family: system-ui, 'Segoe UI', 'Microsoft YaHei UI', sans-serif;",
  "--dsw-alias-label-primary: var(--sf-ink);",
  "--dsw-alias-label-secondary: var(--sf-ink-2);",
  "--dsw-alias-label-tertiary: var(--sf-ink-3);",
  "--dsw-alias-bg-layer-1: var(--sf-surface);",
  "--dsw-alias-bg-layer-2: var(--sf-surface-subtle);",
  "--dsw-alias-bg-base: var(--sf-bg);",
  "--dsw-alias-border-l1: var(--sf-border);",
  "--dsw-alias-border-l2: var(--sf-border-strong);",
  "--dsw-alias-border-l3: var(--sf-border-strong);",
  "--dsw-alias-interactive-bg-hover: var(--sf-surface-hover);",
  "--dsw-alias-interactive-bg-active: var(--sf-surface-well);",
  "--dsw-alias-button-primary-fill: var(--sf-btn-primary-bg, #075c63);",
  "--dsw-alias-state-error-primary: var(--sf-danger);",
  "--dsw-alias-state-warn-primary: var(--sf-warn);",
  "--dsw-alias-state-success-primary: var(--sf-ok);",
  "--dsw-elevation-prominent: 0 12px 32px rgba(0,0,0,.22);",
  "--dsw-radius-panel: 12px;",
  "--dsw-radius-sm: 6px;",
  "--sf-btn-primary-bg: #075c63;",
  "--sf-btn-primary-fg: #ffffff;",
  "--sf-btn-primary-hover-bg: #04474c;",
  "}",
  "html[data-theme='dark']{",
  "--sf-btn-primary-bg: #14767c;",
  "--sf-btn-primary-fg: #ffffff;",
  "--sf-btn-primary-hover-bg: #0f6267;",
  "}",
  ".sf-dialog-portal-root{",
  "--dsw-alias-label-primary: var(--sf-ink);",
  "--dsw-alias-label-secondary: var(--sf-ink-2);",
  "--dsw-alias-label-tertiary: var(--sf-ink-3);",
  "--dsw-alias-bg-layer-1: var(--sf-surface);",
  "--dsw-alias-bg-layer-2: var(--sf-surface-subtle);",
  "--dsw-alias-bg-base: var(--sf-bg);",
  "--dsw-alias-border-l1: var(--sf-border);",
  "--dsw-alias-border-l2: var(--sf-border-strong);",
  "--dsw-alias-border-l3: var(--sf-border-strong);",
  "--dsw-alias-interactive-bg-hover: var(--sf-surface-hover);",
  "--dsw-alias-interactive-bg-active: var(--sf-surface-well);",
  "--dsw-alias-button-primary-fill: var(--sf-btn-primary-bg, #075c63);",
  "--dsw-alias-state-error-primary: var(--sf-danger);",
  "--dsw-alias-state-warn-primary: var(--sf-warn);",
  "--dsw-alias-state-success-primary: var(--sf-ok);",
  "}",
  baseCss,
  W3_STORAGE_CSS.replace(/!important/g, ""),
].join(LF);

// ---------- Spectate host wiring (real applySpectate + real window event bridge) ----------
const registeredSlots: AnyRecord = {};
try {
  applySpectate({
    slots: {
      inject(_name: string, factory: () => unknown) {
        return factory();
      },
      register(options: { name: string }, component: unknown) {
        registeredSlots[options.name] = component;
        return () => {
          delete registeredSlots[options.name];
        };
      },
    },
  } as never, { openSession: () => {} });
} catch (error) {
  H.errors.push("applySpectate: " + String(error));
}

function SpectateHost() {
  const Overlay = registeredSlots["shell.overlay"] as (() => unknown) | undefined;
  return (
    <div data-harness-overlay="" style={{ position: "fixed", inset: 0, pointerEvents: "none", zIndex: 950 }}>
      {Overlay ? <Overlay /> : null}
    </div>
  );
}

// ---------- Basic / Project harness client ----------
const NOW = "2026-12-28T00:00:00.000Z";
const PROJECT = {
  id: "p", name: "合成项目", description: "", rootPaths: [], archived: false, updatedAt: NOW, sessionCount: 0,
  outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, goalContent: null, goalVersion: null,
  streams: [{ streamId: "s1", name: "合成工作线", status: "active" }],
};
const BOTS = [
  { botId: "b1", name: "合成伙伴一", description: null, avatarUrl: null },
  { botId: "b2", name: "合成伙伴二", description: null, avatarUrl: null },
];
const CATALOG = [{
  group: "local", label: "本设备", deviceId: null, online: true,
  executors: [{ kind: "dsh", label: "DSH 原生", models: ["对话一号", "deepseek-chat"], available: true }],
}];
const CANDIDATES = [
  { hostSessionId: "h1", title: "已有甲", cwd: "D:/work/a", updatedAt: null },
  { hostSessionId: "h2", title: "已有乙", cwd: "D:/work/b", updatedAt: null },
];
function binding(sessionUid: string, hostSessionId: string, name: string) {
  return {
    sessionUid, hostSessionId, name, status: "idle", botId: "b1", botName: "合成伙伴一",
    roleKey: "worker", roleLabel: "执行成员", roleTitle: "执行成员", streamId: null, streamName: null,
    locationGroup: "local", deviceId: null, executorKind: "dsh", executorModel: "对话一号", shareRule: "confirm_each",
    membershipId: "m-" + sessionUid,
  };
}

const projectClient: AnyRecord = {
  async listProjects() { return [PROJECT]; },
  async getProject() { return PROJECT; },
  async listProjectSessions() {
    H.basic.listProjectCalls.push("listProjectSessions");
    if (H.basic.quickCreated) return [binding("su-new", "host-new", "全新的会话")];
    if (projectSessions) return [binding("sess-1", "host-1", "合成项目会话")];
    return H.basic.bound ?? [];
  },
  async listOutcomes() { return []; },
  async listBots() { return BOTS; },
  async listCandidateSessions() { H.basic.candidateCalls += 1; return CANDIDATES; },
  async getProjectSettings() { return { managerSessionUid: null, maxNudgeRounds: 2 }; },
  async getExecutorCatalog() { return CATALOG; },
  async bindProjectSessions(projectId: string, body: AnyRecord) {
    H.basic.bindCalls.push({ projectId, body });
    H.basic.bound = [binding("u1", "h1", "已有甲"), binding("u2", "h2", "已有乙")];
    return H.basic.bound;
  },
  async updateProjectSession() { return binding("sess-1", "host-1", "合成项目会话"); },
  async unbindProjectSession() { return true; },
  async saveProjectSettings() { return { managerSessionUid: null, maxNudgeRounds: 2 }; },
  async listProjectMembers() { return []; },
  async listProjectStreams() { return [{ streamId: "s1", name: "合成工作线", status: "active" }]; },
};

function App() {
  const [forwardOpen] = useState(true);
  const writer = async (targetHostSessionId: string, text: string) => {
    H.draftCalls.push({ targetHostSessionId, text });
    return { ok: true as const, via: "host" as const, message: "已写入草稿（合成）" };
  };
  const content = useMemo(() => {
    if (view === "settings") {
      return (
        <div className="harness-page" style={{ maxWidth: 1120 }}>
          <section className="w3s-root" data-testid="settings-root">
            <AgentLinkSettings />
          </section>
        </div>
      );
    }
    if (view === "forward") {
      return (
        <div className="harness-page" data-testid="forward-scene">
          <div className="harness-card" style={{ maxWidth: 640, margin: "80px auto" }}>
            <p className="harness-muted">合成验收页：下方为真实的「转到会话」弹窗（SessionForwardDialog）。</p>
          </div>
          <SessionForwardDialog
            open={forwardOpen}
            selectedText={FORWARD_TEXT}
            sourceLabel="当前会话选段"
            currentHostSessionId="sess-source"
            apiBase="/superfish/api"
            hostDraftWriter={writer}
            onClose={() => { H.forwardClosed += 1; }}
            onDone={() => { H.forwardDone += 1; }}
          />
        </div>
      );
    }
    if (view === "project") {
      return (
        <div style={{ minHeight: "100vh", background: "var(--sf-bg)", color: "var(--sf-ink)" }}>
          <ProjectFollowPage client={projectClient as never} />
        </div>
      );
    }
    return (
      <div className="harness-page" style={{ display: "flex", justifyContent: "flex-end" }}>
        <div className="harness-rail" style={{ width }} data-testid="rail">
          <AgentLinkPanel sessionUid="sess-1" />
        </div>
      </div>
    );
  }, [forwardOpen]);

  return (
    <div style={{ ...themeVars, minHeight: "100vh", background: "var(--sf-bg)", color: "var(--sf-ink)" }}>
      <style>{styleCss}</style>
      <div data-harness-topbar="">SuperFish 合成验收页 · 真实组件 + 隔离本地服务</div>
      <div data-window-controls="">
        <button type="button" aria-label="最小化">—</button>
        <button type="button" aria-label="最大化">▢</button>
        <button type="button" aria-label="关闭">×</button>
      </div>
      {content}
      <SpectateHost />
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) createRoot(rootEl).render(<App />);
`;
/* HARNESS_ENTRY_END */

/* --------------------------------------------------------------------------------------------- */
/* Shared state                                                                                   */
/* --------------------------------------------------------------------------------------------- */

let tmpRoot = "";
let harnessJs = "";
let harnessHtml = "";
let esbuildTool: { build: (options: Record<string, unknown>) => Promise<unknown> } | null = null;
const report: Record<string, any> = {
  kind: "agent-link-browser-e2e",
  generatedAt: new Date().toISOString(),
  node: process.version,
  branch: null,
  head: null,
  screenshots: [] as Array<Record<string, unknown>>,
  audits: {} as Record<string, any>,
  scenes: {} as Record<string, any>,
  notIndependentlyMounted: [
    "真实 DSH 桌面宿主中的 shell.overlay 注册与真实窗口控制按钮（本页以固定 [data-window-controls] 模拟；合成嵌套不进真实桌面）",
    "真实账号的 Codex/ChatGPT/Antigravity/WorkBuddy/ZCode 进程与账号域（本测试全部为注入的合成 LinkDriver）",
    "基本模式的创建/绑定/备注写入真实后端服务（浏览器内用 harness 注入客户端与受控 HTTP stub；真实服务侧由既有 jsdom agent-link-basic 测试覆盖）",
  ],
};

function flushReport(): void {
  try {
    mkdirSync(OUTPUT_DIR, { recursive: true });
    writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");
  } catch {
    /* best effort; assertions in the scene are primary */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(fn: () => Promise<T> | T, timeoutMs = 15000, label = "condition", intervalMs = 90): Promise<T> {
  const started = Date.now();
  let lastError: unknown = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待超时：${label}（${timeoutMs}ms）${lastError ? `；最后错误：${String(lastError)}` : ""}`);
}

/* --------------------------------------------------------------------------------------------- */
/* Bundle                                                                                         */
/* --------------------------------------------------------------------------------------------- */

function findDshRoot(): string {
  const dshSource = process.env.DSH_SOURCE?.trim();
  if (!dshSource) throw new Error("DSH_SOURCE is required");
  const candidates: string[] = [dshSource];
  // Fall back to sibling src-* checkouts only under the parent of the required DSH_SOURCE root.
  const buildDir = dirname(dshSource);
  if (existsSync(buildDir)) {
    for (const name of readdirSync(buildDir).filter((item) => item.startsWith("src-")).sort().reverse()) {
      candidates.push(join(buildDir, name));
    }
  }
  for (const root of candidates) {
    if (existsSync(join(root, "node_modules", ".pnpm"))) return root;
  }
  throw new Error("找不到含 node_modules/.pnpm 的 DSH_SOURCE");
}

async function buildHarness(): Promise<void> {
  const dshRoot = findDshRoot();
  const pnpm = join(dshRoot, "node_modules", ".pnpm");
  const entries = readdirSync(pnpm).sort().reverse();
  const pick = (pattern: RegExp, inner: string[]): string | null => {
    for (const entry of entries) {
      if (!pattern.test(entry)) continue;
      const dir = join(pnpm, entry, "node_modules", ...inner);
      if (existsSync(dir)) return dir;
    }
    return null;
  };
  const reactDir = pick(/^react@19\./, ["react"]);
  const reactDomDir = pick(/^react-dom@19\./, ["react-dom"]);
  const esbuildDir = pick(/^esbuild@/, ["esbuild", "lib", "main.js"]);
  if (!reactDir || !reactDomDir || !esbuildDir) throw new Error("DSH pnpm store 缺少 react/react-dom/esbuild");
  const require = createRequire(import.meta.url);
  esbuildTool = require(esbuildDir) as typeof esbuildTool;
  if (!esbuildTool || typeof esbuildTool.build !== "function") throw new Error("esbuild 加载失败");

  const entryPath = join(tmpRoot, "harness-entry.tsx");
  writeFileSync(entryPath, HARNESS_ENTRY, "utf8");
  const outfile = join(tmpRoot, "harness.js");
  await esbuildTool.build({
    entryPoints: [entryPath],
    outfile,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    minify: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
    alias: {
      react: join(reactDir, "index.js"),
      "react/jsx-runtime": join(reactDir, "jsx-runtime.js"),
      "react/jsx-dev-runtime": join(reactDir, "jsx-dev-runtime.js"),
      "react-dom": join(reactDomDir, "index.js"),
      "react-dom/client": join(reactDomDir, "client.js"),
    },
    loader: { ".css": "empty" },
    metafile: true,
  });
  harnessJs = readFileSync(outfile, "utf8");
  if (/require\(["'](?:react|react-dom)/.test(harnessJs)) throw new Error("浏览器 bundle 残留外部 React require");
  if (!/createRoot/.test(harnessJs) || harnessJs.length < 500_000) throw new Error("浏览器 bundle 不符合预期");
  harnessHtml = [
    "<!DOCTYPE html>",
    "<html lang=\"zh-CN\" data-theme=\"light\">",
    "<head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>SuperFish AgentLink Harness</title></head>",
    "<body><div id=\"root\"></div><script src=\"/harness.js\"></script></body>",
    "</html>",
  ].join(LF);
}

/* --------------------------------------------------------------------------------------------- */
/* Minimal CDP client (Node 26 global WebSocket)                                                  */
/* --------------------------------------------------------------------------------------------- */

class CdpClient {
  private sequence = 0;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: any }>();
  private readonly listeners = new Map<string, Array<(params: any) => void>>();
  private closed = false;

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (event: MessageEvent) => {
      let message: any;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (typeof message.id === "number") {
        const waiter = this.pending.get(message.id);
        if (!waiter) return;
        this.pending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.error) waiter.reject(new Error(`CDP error: ${JSON.stringify(message.error)}`));
        else waiter.resolve(message.result);
        return;
      }
      if (typeof message.method === "string") {
        for (const listener of this.listeners.get(message.method) ?? []) {
          try { listener(message.params); } catch { /* listener must not break the client */ }
        }
      }
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("CDP connection closed"));
      }
      this.pending.clear();
    });
    ws.addEventListener("error", () => {
      /* close event follows; pending waits are rejected by the timeout or close handler */
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP websocket open timeout")), 10000);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener("error", (event) => { clearTimeout(timer); reject(new Error(`CDP websocket error: ${String(event)}`)); }, { once: true });
    });
    return new CdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 20000): Promise<any> {
    if (this.closed) return Promise.reject(new Error("CDP connection closed"));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  on(method: string, listener: (params: any) => void): void {
    const list = this.listeners.get(method) ?? [];
    list.push(listener);
    this.listeners.set(method, list);
  }

  close(): void {
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

/* --------------------------------------------------------------------------------------------- */
/* Scene: temporary SQLite + real assembly/routes + HTTP server + headless Edge                  */
/* --------------------------------------------------------------------------------------------- */

interface SyntheticSessionDef {
  sessionUid: string;
  hostSessionId: string;
  title: string;
}

interface DriverState {
  calls: string[];
  sends: Array<{ app: string; nativeId: string; text: string; requestId: string; sessionUid: string }>;
  creates: Array<{ app: string; title: string; requestId: string }>;
  observeCalls: number;
  sendMode: "completed" | "uncertain" | "accepted";
}

/** Counting evidence for the in-memory ACP seams: a device-wide probe must really walk ACP verification. */
interface AcpSceneState {
  resolverCalls: Array<{ app: string; workspace: string; command: string }>;
  unexpectedApps: string[];
  poolAcquires: Array<{ key: string; command: string; cwd: string; permissionPolicy: string; args: string[] }>;
  poolCloses: string[];
  shutdownCalls: number;
  driverCreates: string[];
  driverCloses: string[];
}

interface Scene {
  api: string;
  db: SqlDatabase;
  assembly: AgentLinkHostAssembly;
  driverState: DriverState;
  requests: Array<{ method: string; path: string; body: any; isOwner: boolean; status: number; response: any; at: number; startedAt: number; durationMs: number }>;
  probes: Array<{ startedAt: number; finishedAt: number | null; status: number | null }>;
  acp: AcpSceneState;
  acpPlaceholderExe: string;
  probeUnknownAcpResolver: (app: string) => { launch: ReturnType<AcpLaunchResolver>; recorded: boolean };
  prompts: Array<{ sessionUid: string; text: string; requestId: string }>;
  appsDir: string;
  dshExecutable: string;
  dshHome: string;
  ws: string;
  control: { delayNextCatalogMs: number; bumpBeforeForward: boolean };
  edge: ChildProcess | null;
  cdp: CdpClient | null;
  close: () => Promise<void>;
}

function sessionView(session: SyntheticSessionDef, ws: string): SessionView {
  return {
    sessionUid: session.sessionUid,
    host: "dsh",
    sessionId: session.hostSessionId,
    botId: "bot-synth",
    botName: "合成伙伴",
    projectId: null,
    projectKey: null,
    streamId: null,
    parentSessionUid: null,
    cwd: ws,
    title: session.title,
    status: "idle",
    timelineSummary: null,
    openedAt: TS,
    lastSeenAt: null,
    closedAt: null,
  };
}

function makeHostContext(): HostContextLike {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const services = new Map<string, unknown>([
    ["tools", { include: () => () => {} }],
    ["systemPrompt", { context: () => () => {} }],
    ["agents", { list: () => [], get: () => undefined, turnBoundaryOf: () => null }],
  ]);
  return {
    on(event: string, listener: (...args: unknown[]) => unknown): () => void {
      const list = handlers.get(event) ?? [];
      list.push(listener);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(listener);
        if (index >= 0) current.splice(index, 1);
      };
    },
    get(name: string): unknown {
      return services.get(name);
    },
    logger: { info() {}, warn() {}, error() {} },
    effect() { return () => {}; },
  } as unknown as HostContextLike;
}

async function createScene(): Promise<Scene> {
  const leakedBridgeEnv = [
    process.env.AGENT_LINK_REMOTE_BRIDGES_JSON,
    process.env.SUPERFISH_AGENT_LINK_BRIDGE_TOKEN,
    process.env.SUPERFISH_AGENT_LINK_BRIDGE_PROFILE_ID,
  ].filter((value) => typeof value === "string" && value.trim().length > 0);
  if (leakedBridgeEnv.length > 0) throw new Error("测试隔离失败：远端桥接环境变量未被清空");
  const sceneRoot = mkdtempSync(join(tmpRoot, "scene-"));
  const ws = join(sceneRoot, "ws-src");
  mkdirSync(ws, { recursive: true });
  const wsReal = realpathSync(ws);
  const appsDir = join(sceneRoot, "apps");
  mkdirSync(appsDir, { recursive: true });
  writeFileSync(join(appsDir, "DeepSeek Harness.exe"), "MZ synthetic executable placeholder", "utf8");
  const dshHome = join(sceneRoot, "dsh-home");
  const codexHome = join(sceneRoot, "codex-home");
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  const originalExecPath = process.execPath;
  const originalDshHome = process.env.DSH_HOME;
  const originalCodexHome = process.env.CODEX_HOME;
  const dshExecutable = realpathSync(join(appsDir, "DeepSeek Harness.exe"));
  const restoreHostEnv = (): void => {
    process.execPath = originalExecPath;
    if (originalDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = originalDshHome;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
  };
  // Synthetic desktop host facts: candidate program/data proofs compare against these real
  // host inputs instead of a fake factory or a test-only bypass flag.
  process.execPath = dshExecutable;
  process.env.DSH_HOME = dshHome;
  process.env.CODEX_HOME = codexHome;
  // Explicit synthetic ACP world for the apps that are not under test: a placeholder launch file
  // (never executed because the pool is in-memory), per-app synthetic account domains, and a
  // counting resolver/pool/driver so no host ACP binary or real account directory is touched.
  const ACP_SCENE_APPS = ["antigravity", "workbuddy", "zcode"] as const;
  const acpHomesDir = join(sceneRoot, "acp-homes");
  for (const app of ACP_SCENE_APPS) mkdirSync(join(acpHomesDir, app), { recursive: true });
  const acpPlaceholderPath = join(appsDir, "agy.exe");
  writeFileSync(acpPlaceholderPath, "MZ synthetic acp placeholder (never executed)", "utf8");
  const acpPlaceholderExe = realpathSync(acpPlaceholderPath);
  const acpState: AcpSceneState = {
    resolverCalls: [],
    unexpectedApps: [],
    poolAcquires: [],
    poolCloses: [],
    shutdownCalls: 0,
    driverCreates: [],
    driverCloses: [],
  };
  const db = openSqlite(join(sceneRoot, "control.sqlite"));
  ensureMigrations(db, "control");
  db.prepare("INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("bot-synth", "合成伙伴", "org", "synthetic", "active", TS);

  const defs: SyntheticSessionDef[] = [
    { sessionUid: "sess-1", hostSessionId: "host-1", title: "会话 已绑定直传" },
    { sessionUid: "sess-plain", hostSessionId: "host-plain", title: "会话 普通未绑定" },
  ];
  const views = defs.map((def) => sessionView(def, wsReal));
  for (const view of views) {
    db.prepare(
      "INSERT INTO sf_sessions (session_uid, host, session_id, bot_id, cwd, title, status, opened_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(view.sessionUid, view.host, view.sessionId, view.botId, view.cwd ?? null, view.title, view.status, view.openedAt);
  }

  const driverState: DriverState = { calls: [], sends: [], creates: [], observeCalls: 0, sendMode: "completed" };
  const codexIdentity = {
    fingerprint: "synthetic-fp",
    codexHome: "C:\\Synthetic\\codex-home",
    userAgent: "synthetic",
    platformFamily: "windows",
    platformOs: "windows",
    workspace: wsReal,
    accountKind: "synthetic",
    accountPresent: true,
    requiresOpenaiAuth: false,
  };
  const turns: LinkTurn[] = [
    { role: "user", text: "外部目标里的用户消息", eventId: "evt-1" },
    { role: "assistant", text: "外部目标里的助手回复", eventId: "evt-2" },
  ];
  const fakeDriver = (scope: LinkScope, codex = false): any => {
    const driver: any = {
      scope,
      executable: "C:\\Synthetic\\Codex\\codex.exe",
      codexHome: "C:\\Synthetic\\codex-home",
      capabilities: {
        tiers: { sidebar: "available", background: "available", task: "available", connector: "unsupported" },
        create: true, resume: true, context: true, observe: true, models: ["gpt-5.4-codex"],
      },
      async ready() {},
      async list(query: string) {
        driverState.calls.push(`list:${scope.app}:${query}`);
        return {
          targets: [
            { ...scope, nativeId: "native-A", title: "外部合成目标甲" },
            { ...scope, nativeId: "native-B", title: "外部合成目标乙" },
          ],
          complete: true,
        };
      },
      async inspect(nativeId: string) {
        driverState.calls.push(`inspect:${scope.app}:${nativeId}`);
        return { status: "ready" as const, target: { ...scope, nativeId, title: nativeId === "native-A" ? "外部合成目标甲" : "外部合成目标乙" } };
      },
      async create(input: { title: string; requestId: string }) {
        driverState.creates.push({ app: scope.app, title: input.title, requestId: input.requestId });
        return { ...scope, nativeId: "native-created", title: input.title };
      },
      async send(input: { target: { nativeId: string }; requestId: string; text: string }) {
        driverState.sends.push({ app: scope.app, nativeId: input.target?.nativeId ?? "", text: input.text, requestId: input.requestId, sessionUid: "" });
        if (driverState.sendMode === "uncertain") return { status: "uncertain" as const, reason: "synthetic-uncertain" };
        if (driverState.sendMode === "accepted") return { status: "accepted" as const, reply: "合成已接收" };
        return { status: "completed" as const, reply: "合成回复" };
      },
      async observe() {
        driverState.observeCalls += 1;
        driverState.calls.push(`observe:${scope.app}`);
        return turns;
      },
      async close() {},
    };
    if (codex) {
      Object.defineProperty(driver, "identity", { get: () => codexIdentity, configurable: true });
    }
    return driver;
  };

  const APP_ORDER: LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
  const discovery = (selections: Record<string, { installDir?: string; dataDir?: string } | undefined> = {}): LinkDiscovery[] =>
    APP_ORDER.map((app) => {
      const installed = app === "dsh" || app === "codex";
      const sel = selections[app];
      let executable: string | null = app === "codex" ? "C:\\Synthetic\\Codex\\codex.exe" : null;
      if (app === "dsh" && sel?.installDir) executable = join(sel.installDir, "DeepSeek Harness.exe");
      const acpDataDir = (ACP_SCENE_APPS as readonly string[]).includes(app) ? join(acpHomesDir, app) : null;
      return {
        app,
        installed,
        executable,
        dataDir: app === "codex" ? "C:\\Synthetic\\codex-home" : (sel?.dataDir ?? acpDataDir),
        detail: `合成发现：${app}`,
      };
    });

  const engine: AgentLinkHostEngine & { listSessions: (input: { projectId?: string | null; unassignedOnly?: boolean }) => unknown } = {
    getSessionByUid(sessionUid: string) {
      const found = views.find((view) => view.sessionUid === sessionUid) ?? null;
      return { ok: true as const, data: found, effects: [] };
    },
    getSessionByHostId(host: string, hostSessionId: string) {
      const found = views.find((view) => view.host === host && view.sessionId === hostSessionId) ?? null;
      return { ok: true as const, data: found, effects: [] };
    },
    listRuntimeNodes() {
      return {
        ok: true as const,
        data: [{ nodeId: "node-remote", name: "远端合成节点", enabled: true, lastProbeStatus: "ready" }],
        effects: [],
      };
    },
    listSessions() {
      const rows = views.map((view) => ({
        sessionUid: view.sessionUid,
        sessionId: view.sessionId,
        host: view.host,
        title: view.title,
        botId: view.botId,
        botName: view.botName,
        cwd: view.cwd,
        status: "idle",
        openedAt: view.openedAt,
        closedAt: null,
        lastSeenAt: null,
      }));
      return { ok: true as const, data: rows, effects: [] };
    },
  };

  const syntheticAcpPool: AcpClientPoolLike = {
    async acquire(launch) {
      const key = typeof launch.key === "string" ? launch.key : "";
      acpState.poolAcquires.push({
        key,
        command: launch.command,
        cwd: launch.cwd,
        permissionPolicy: launch.permissionPolicy,
        args: Array.isArray(launch.args) ? [...launch.args] : [],
      });
      return {
        key: key || "synthetic-acp",
        initialized: { protocolVersion: 1, agentInfo: { name: "synthetic-acp", version: "1.0.0" } },
        permissions: { allow_once: 0, reject_once: 0, cancelled: 0 },
      } as unknown as Awaited<ReturnType<AcpClientPoolLike["acquire"]>>;
    },
    async close(key) {
      acpState.poolCloses.push(String(key));
    },
    async shutdown() {
      acpState.shutdownCalls += 1;
    },
  };
  const syntheticAcpLaunchResolver: AcpLaunchResolver = (app, context) => {
    if (!(ACP_SCENE_APPS as readonly string[]).includes(app)) {
      // Never silently fall back to the production resolver / a host binary for an unknown app.
      acpState.unexpectedApps.push(String(app));
      return null;
    }
    let command = acpPlaceholderExe;
    let key = `synthetic-acp:${app}`;
    const selectedDir = context.selection?.installDir;
    if (selectedDir !== undefined) {
      const candidateName = app === "antigravity" ? "agy.exe" : app === "workbuddy" ? "WorkBuddy.exe" : "ZCode.exe";
      const candidate = join(selectedDir, candidateName);
      if (existsSync(candidate)) command = realpathSync(candidate);
      key = `synthetic-acp:${app}:candidate`;
    }
    acpState.resolverCalls.push({ app, workspace: context.workspace, command });
    return {
      key,
      command,
      args: ["acp"],
      cwd: context.workspace,
      permissionPolicy: "reject",
    };
  };
  // Direct probe of the unknown-app fallback guard used by the synthetic resolver. Successful
  // paths never mutate state; the recorded sentinel is popped so unexpectedApps stays empty.
  const probeUnknownAcpResolver = (
    app: string,
  ): { launch: ReturnType<AcpLaunchResolver>; recorded: boolean } => {
    const before = acpState.unexpectedApps.length;
    const launch = syntheticAcpLaunchResolver(app as never, { workspace: wsReal, discovery: null });
    const recorded = acpState.unexpectedApps.length === before + 1 && acpState.unexpectedApps[before] === app;
    if (recorded) acpState.unexpectedApps.pop();
    return { launch, recorded };
  };

  const assembly = createAgentLinkHostAssembly({
    ctx: makeHostContext(),
    controlDb: db,
    engine,
    getSessionController: () => ({
      async list() { return { items: [] }; },
      async create() { return { sessionId: "synthetic-created-dsh" }; },
      async rename(request: { title: string }) { return { title: request.title }; },
      async prompt() { return { accepted: true }; },
      async state() { return { running: false, queue: [] }; },
      async events() { return { records: [], hasMore: false }; },
    }) as never,
    drivers: {
      createDshDriver: (options) => fakeDriver(options.scope) as LinkDriver,
      createCodexDriver: (options) => fakeDriver(options.scope, true),
      discoverMetadata: async (selections) => discovery(selections as Record<string, { installDir?: string; dataDir?: string } | undefined>),
      acpPool: syntheticAcpPool,
      acpLaunchResolver: syntheticAcpLaunchResolver,
      createAcpDriver: async (options) => {
        acpState.driverCreates.push(options.scope.app);
        const driver: any = {
          scope: options.scope,
          capabilities: {
            tiers: { sidebar: "unsupported", background: "available", task: "unsupported", connector: "unsupported" },
            create: true, resume: true, context: true, observe: true, models: ["synthetic-acp"],
          },
          async ready() {},
          async list() { return { targets: [], complete: true }; },
          async inspect(nativeId: string) {
            return { status: "ready" as const, target: { ...options.scope, nativeId, title: "合成 ACP 目标" } };
          },
          async create(input: { title: string; requestId: string }) {
            return { ...options.scope, nativeId: "acp-native-created", title: input.title };
          },
          async send(_input: { target: { nativeId: string }; requestId: string; text: string }) {
            return { status: "completed" as const, reply: "合成 ACP 回复" };
          },
          async observe() { return []; },
          async close() { acpState.driverCloses.push(options.scope.app); },
        };
        return driver as LinkDriver;
      },
    },
    remoteBridges: [],
    bridgeToken: "",
  });

  const prompts: Array<{ sessionUid: string; text: string; requestId: string }> = [];
  const forwardService = new ForwardService({
    db,
    agentLinkForward: assembly.agentLinkForward,
    promptSession: (input) => { prompts.push({ ...input }); },
  });
  const w24Handler = createW24ForwardRouteHandler({ forwardService });

  const requests: Scene["requests"] = [];
  const probes: Scene["probes"] = [];
  const control: Scene["control"] = { delayNextCatalogMs: 0, bumpBeforeForward: false };

  const send = (res: http.ServerResponse, status: number, payload: unknown): void => {
    const text = JSON.stringify(payload);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const startedAt = Date.now();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let raw = "";
    try {
      for await (const chunk of req) raw += String(chunk);
    } catch {
      /* client aborted */
    }
    let body: any = undefined;
    if (raw.length > 0) {
      try { body = JSON.parse(raw); } catch { body = undefined; }
    }

    /* ---- harness-only control endpoints (never served under /superfish/api) ---- */
    if (url.pathname === "/__harness/mutate" && method === "POST") {
      const action = body?.action;
      try {
        if (action === "bump-generation") {
          db.prepare("UPDATE sf_agent_link_bindings SET generation = generation + 1 WHERE session_uid = ?").run(String(body.sessionUid ?? "sess-1"));
        } else if (action === "set-status") {
          db.prepare("UPDATE sf_agent_link_bindings SET status = ? WHERE session_uid = ?").run(String(body.status), String(body.sessionUid ?? "sess-1"));
        } else if (action === "delay-next-catalog") {
          control.delayNextCatalogMs = Number(body.ms ?? 0);
        } else if (action === "send-mode") {
          driverState.sendMode = body.mode === "uncertain" || body.mode === "accepted" ? body.mode : "completed";
        } else if (action === "bump-before-forward") {
          control.bumpBeforeForward = true;
        }
        send(res, 200, { ok: true, data: { action }, error: null });
      } catch (error) {
        send(res, 500, { ok: false, data: null, error: { code: "HARNESS_ERROR", message: String(error) } });
      }
      return;
    }

    const path = url.pathname;
    const probeEntry = method === "POST" && path === "/superfish/api/agent-links/probe"
      ? { startedAt, finishedAt: null, status: null as number | null }
      : null;
    if (probeEntry) probes.push(probeEntry);
    const isApi = path.startsWith("/superfish/api");
    if (!isApi) {
      if (path === "/" || path === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(harnessHtml);
        return;
      }
      if (path === "/harness.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        res.end(harnessJs);
        return;
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }

    const isOwner = req.headers["x-harness-owner"] !== "0";
    let reply: { status: number; body: any } | null = null;

    const makeRctx = (subpath: string, search: string): RouteContext => {
      const rctx: any = {
        req,
        res,
        peer: undefined,
        method,
        subpath,
        seg: subpath.split("/").filter((part) => part.length > 0),
        sp: new URLSearchParams(search),
        isOwner,
        deps: { engine, agentLinkForward: assembly.agentLinkForward },
        readJsonBodyOrReply: async () => {
          if (body === undefined || body === null || typeof body !== "object" || Array.isArray(body)) {
            reply = { status: 400, body: { ok: false, data: null, error: { code: "INVALID_BODY", message: "请求内容格式不对" } } };
            return null;
          }
          return { body, rawText: JSON.stringify(body) };
        },
        envelope: (ok: boolean, data: unknown, error: unknown) => ({ ok, data, error }),
        sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => {
          reply = { status, body: { ok, data, error } };
        },
        respondDomain: async (result: any, okStatus = 200) => {
          if (result && result.ok === true) {
            reply = { status: okStatus, body: { ok: true, data: result.data, error: null } };
          } else {
            reply = {
              status: 400,
              body: { ok: false, data: null, error: { code: String(result?.code ?? "DOMAIN_ERROR"), message: String(result?.message ?? "操作未完成") } },
            };
          }
        },
        denyOwnerRequired: () => {
          reply = { status: 403, body: { ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "该请求需要宿主所有者授权" } } };
        },
        requireOwner: () => {
          if (!isOwner) {
            reply = { status: 403, body: { ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "该接口仅限宿主所有者（owner）访问与操作" } } };
            return false;
          }
          return true;
        },
        panelAttribution: (owner: boolean, actorId: string, delegationRef?: string | null) => panelAttribution(owner, actorId, delegationRef),
      };
      return rctx as RouteContext;
    };

    try {
      if (path.startsWith("/superfish/api/agent-links/")) {
        const subpath = path.slice("/superfish/api".length);
        if (method === "GET" && subpath === "/agent-links/catalog") {
          const deviceId = url.searchParams.get("deviceId");
          if (deviceId !== "local" && control.delayNextCatalogMs > 0) {
            const delay = control.delayNextCatalogMs;
            control.delayNextCatalogMs = 0;
            await sleep(delay);
          }
        }
        const before = reply;
        void before;
        const rctx = makeRctx(subpath, url.search);
        await tryHandleAgentLinkRoutes(rctx, assembly.routePorts);
        if (!reply) reply = { status: 404, body: { ok: false, data: null, error: { code: "NOT_FOUND", message: "没有找到对应的接续路由" } } };
      } else if (path === "/superfish/api/sessions" && method === "GET") {
        const rctx = makeRctx("/sessions", url.search);
        await tryHandleSessionsRoomsRoutes(rctx);
        if (!reply) reply = { status: 404, body: { ok: false, data: null, error: { code: "NOT_FOUND", message: "没有找到会话列表" } } };
      } else if (path.includes("/w24-forward/")) {
        if (control.bumpBeforeForward && method === "POST" && path.endsWith("/deliver") && typeof body?.agentLinkGeneration === "number") {
          control.bumpBeforeForward = false;
          db.prepare("UPDATE sf_agent_link_bindings SET generation = generation + 1 WHERE session_uid = ?").run(String(body.targetSessionUid ?? "sess-1"));
        }
        const tail = path.slice(path.indexOf("w24-forward") + "w24-forward".length);
        const rctx = makeRctx(`/w24-forward${tail}`, url.search);
        await w24Handler(rctx);
        if (!reply) reply = { status: 404, body: { ok: false, data: null, error: { code: "NOT_FOUND", message: "没有找到转发路由" } } };
      } else if (path === "/superfish/api/n1/rail/notes" && method === "POST") {
        reply = { status: 200, body: { ok: true, data: { note: { noteId: "note-" + String(requests.length + 1) } }, error: null } };
      } else if (path.endsWith("/session-quick-create") && method === "POST") {
        reply = {
          status: 200,
          body: {
            ok: true,
            data: {
              session: {
                sessionUid: "su-new", hostSessionId: "host-new", title: body?.title ?? "",
                role: body?.role ?? "worker", streamId: body?.streamId ?? null, membershipId: "m-new", presetId: null,
                model: body?.model ?? null, noteSaved: body?.note ? false : null,
                initialPrompt: body?.initialPrompt ? "queued" : null,
                warnings: body?.note
                  ? ["会话已创建，但给智能体的备注未保存（合成写入失败）。", "初始任务已入队，但模型预设未确认（合成写入失败）。"]
                  : ["初始任务已入队，但初始任务投递回执未确认。"],
              },
            },
            error: null,
          },
        };
      } else if (path === "/superfish/api/n1/projects/quick-create" && method === "POST") {
        reply = {
          status: 200,
          body: {
            ok: true,
            data: {
              project: { id: "p-new", name: body?.name ?? "新项目" },
              session: {
                sessionUid: "su-proj", hostSessionId: "host-proj", title: body?.title ?? "",
                role: body?.role ?? "worker", streamId: null, membershipId: "m-proj", presetId: null,
                model: body?.model ?? null, noteSaved: body?.note ? true : null,
                initialPrompt: body?.initialPrompt ? "queued" : null,
              },
              sessionError: null,
            },
            error: null,
          },
        };
      } else {
        reply = { status: 404, body: { ok: false, data: null, error: { code: "NOT_FOUND", message: "合成验收服务没有这个接口" } } };
      }
    } catch (error) {
      reply = {
        status: 500,
        body: { ok: false, data: null, error: { code: "HARNESS_ROUTE_ERROR", message: error instanceof Error ? error.message : String(error) } },
      };
    }

    if (reply) {
      const at = Date.now();
      requests.push({ method, path: path + url.search, body, isOwner, status: reply.status, response: reply.body, at, startedAt, durationMs: at - startedAt });
      if (probeEntry) {
        probeEntry.finishedAt = at;
        probeEntry.status = reply.status;
      }
      send(res, reply.status, reply.body);
    } else {
      send(res, 500, { ok: false, data: null, error: { code: "HARNESS_NO_REPLY", message: "no reply" } });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP server 未取得端口");
  const api = `http://127.0.0.1:${address.port}`;

  const profileDir = mkdtempSync(join(tmpRoot, "edge-profile-"));
  const edge = spawn(EDGE, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "about:blank",
  ], { stdio: "ignore", windowsHide: true });

  let cdp: CdpClient | null = null;
  try {
    const portFile = join(profileDir, "DevToolsActivePort");
    await waitFor(() => existsSync(portFile), 15000, "Edge DevToolsActivePort");
    const [portText] = readFileSync(portFile, "utf8").split(/\r?\n/);
    const debugPort = Number(portText);
    if (!Number.isFinite(debugPort) || debugPort <= 0) throw new Error("无效的 Edge 调试端口");
    const target = await waitFor(async () => {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json() as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
      return list.find((item) => item.type === "page" && typeof item.webSocketDebuggerUrl === "string") ?? null;
    }, 15000, "Edge page target");
    cdp = await CdpClient.connect(target.webSocketDebuggerUrl!);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
  } catch (error) {
    try { cdp?.close(); } catch { /* ignore */ }
    try {
      if (edge.pid) spawnSync("taskkill.exe", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore", timeout: 15000 });
    } catch { /* ignore */ }
    try { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } catch { /* ignore */ }
    try { await assembly.dispose(); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    restoreHostEnv();
    try { rmSync(sceneRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    throw error;
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try { cdp?.close(); } catch { /* ignore */ }
    try {
      if (edge.pid) spawnSync("taskkill.exe", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore", timeout: 15000 });
    } catch { /* ignore */ }
    try { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } catch { /* ignore */ }
    try { await assembly.dispose(); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    restoreHostEnv();
    try { rmSync(sceneRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }); } catch { /* ignore */ }
  };

  return {
    api, db, assembly, driverState, requests, probes, acp: acpState, acpPlaceholderExe, probeUnknownAcpResolver, prompts, appsDir,
    dshExecutable, dshHome, ws: wsReal, control, edge, cdp, close,
  };
}

/* --------------------------------------------------------------------------------------------- */
/* CDP page helpers                                                                               */
/* --------------------------------------------------------------------------------------------- */

async function evalJson<T = any>(cdp: CdpClient, expression: string): Promise<T> {
  const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) {
    throw new Error(`page evaluate failed: ${JSON.stringify(result.exceptionDetails).slice(0, 400)}`);
  }
  return result.result?.value as T;
}

async function waitExpr(cdp: CdpClient, expression: string, label: string, timeoutMs = 15000): Promise<void> {
  await waitFor(async () => (await evalJson<boolean>(cdp, `Boolean(${expression})`)) === true, timeoutMs, label);
}

async function setViewport(cdp: CdpClient, width: number, height: number): Promise<void> {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
}

async function navigate(cdp: CdpClient, url: string): Promise<void> {
  await cdp.send("Page.navigate", { url });
  await waitFor(async () => {
    try {
      return (await evalJson<boolean>(cdp, "document.readyState === 'complete'")) === true;
    } catch {
      return false;
    }
  }, 20000, "page load");
  await waitFor(async () => {
    try { return (await evalJson<number>(cdp, "document.getElementById('root')?.children.length ?? 0")) > 0; } catch { return false; }
  }, 15000, "React root mounted");
}

async function clickText(cdp: CdpClient, text: string, options: { tag?: string; exact?: boolean } = {}): Promise<void> {
  const tag = options.tag ?? "button";
  const result = await evalJson<{ found: boolean; disabled?: boolean; candidates: string[] }>(cdp, `(() => {
    const els = [...document.querySelectorAll(${JSON.stringify(tag)})];
    const text = ${JSON.stringify(text)};
    const exact = ${options.exact === true ? "true" : "false"};
    const norm = (e) => (e.innerText || e.textContent || "").replace(/\\s+/g, " ").trim();
    const el = els.find((e) => exact ? norm(e) === text : norm(e).includes(text));
    if (!el) return { found: false, candidates: els.map(norm).filter(Boolean).slice(0, 60) };
    if (el.disabled) return { found: true, disabled: true, candidates: [] };
    el.click();
    return { found: true, disabled: false, candidates: [] };
  })()`);
  if (!result.found) throw new Error(`找不到${tag}「${text}」，当前候选：${JSON.stringify(result.candidates)}`);
  if (result.disabled) throw new Error(`${tag}「${text}」处于 disabled`);
}

async function waitButtonEnabled(cdp: CdpClient, text: string, opts: { exact?: boolean; timeoutMs?: number } = {}): Promise<void> {
  const exact = opts.exact === true;
  const timeoutMs = opts.timeoutMs ?? 10000;
  // 与 clickText 相同的查找规则与选择器范围：默认 button，规范化空白后按 exact/includes 匹配。
  const state: { last: { found: boolean; disabled?: boolean; candidates: string[] } | null } = { last: null };
  try {
    await waitFor(async () => {
      const result = await evalJson<{ found: boolean; disabled?: boolean; candidates: string[] }>(cdp, `(() => {
        const els = [...document.querySelectorAll("button")];
        const text = ${JSON.stringify(text)};
        const exact = ${exact ? "true" : "false"};
        const norm = (e) => (e.innerText || e.textContent || "").replace(/\\s+/g, " ").trim();
        const el = els.find((e) => exact ? norm(e) === text : norm(e).includes(text));
        if (!el) return { found: false, candidates: els.map(norm).filter(Boolean).slice(0, 60) };
        return { found: true, disabled: !!el.disabled, candidates: [] };
      })()`);
      state.last = result;
      return result.found && !result.disabled;
    }, timeoutMs, `button「${text}」存在且非 disabled`);
  } catch (error) {
    const last = state.last;
    if (last?.found && last.disabled) throw new Error(`等待超时（${timeoutMs}ms）：button「${text}」仍处于 disabled`);
    if (last && !last.found) throw new Error(`找不到button「${text}」，当前候选：${JSON.stringify(last.candidates)}`);
    throw error;
  }
}

async function setField(cdp: CdpClient, label: string, value: string): Promise<void> {
  const result = await evalJson<{ ok: boolean; tag?: string }>(cdp, `(() => {
    const label = ${JSON.stringify(label)};
    const el = document.querySelector('input[aria-label=' + JSON.stringify(label) + '], textarea[aria-label=' + JSON.stringify(label) + '], select[aria-label=' + JSON.stringify(label) + ']');
    if (!el) return { ok: false };
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    desc.set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    if (el.tagName !== "SELECT") el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, tag: el.tagName };
  })()`);
  if (!result.ok) throw new Error(`找不到带 aria-label「${label}」的输入控件`);
}

async function setFieldByTestId(cdp: CdpClient, testId: string, value: string): Promise<void> {
  const result = await evalJson<{ ok: boolean }>(cdp, `(() => {
    const el = document.querySelector('[data-testid=' + JSON.stringify(${JSON.stringify(testId)}) + ']');
    if (!el) return { ok: false };
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    desc.set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    if (el.tagName !== "SELECT") el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  })()`);
  if (!result.ok) throw new Error(`找不到 data-testid「${testId}」的输入控件`);
}

async function factValue(cdp: CdpClient, label: string): Promise<string | null> {
  return evalJson<string | null>(cdp, `(() => {
    const rows = [...document.querySelectorAll('.sfal-facts > div')];
    const row = rows.find((item) => (item.querySelector('dt')?.innerText || '').trim() === ${JSON.stringify(label)});
    return row ? (row.querySelector('dd')?.innerText || '').trim() : null;
  })()`);
}

async function clickInputLabel(cdp: CdpClient, label: string): Promise<void> {
  const ok = await evalJson<boolean>(cdp, `(() => {
    const el = document.querySelector('input[aria-label=' + JSON.stringify(${JSON.stringify(label)}) + ']');
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!ok) throw new Error(`找不到输入控件 aria-label「${label}」`);
}

async function clickCheckboxByLabelText(cdp: CdpClient, text: string): Promise<void> {
  const ok = await evalJson<boolean>(cdp, `(() => {
    const labels = [...document.querySelectorAll("label")];
    const lab = labels.find((l) => (l.innerText || "").includes(${JSON.stringify(text)}) && l.querySelector('input[type="checkbox"]'));
    if (!lab) return false;
    lab.querySelector('input[type="checkbox"]').click();
    return true;
  })()`);
  if (!ok) throw new Error(`找不到复选框「${text}」`);
}

async function pressKey(cdp: CdpClient, key: string, code: string, windowsVirtualKeyCode: number): Promise<void> {
  const text = key === "Enter" ? "\r" : key === " " ? " " : undefined;
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown", key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode,
    ...(text !== undefined ? { text, unmodifiedText: text } : {}),
  });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode });
}

async function pressEscape(cdp: CdpClient): Promise<void> {
  await pressKey(cdp, "Escape", "Escape", 27);
}

async function clickSelector(cdp: CdpClient, selector: string): Promise<void> {
  const ok = await evalJson<boolean>(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (!ok) throw new Error(`找不到元素 ${selector}`);
}

async function waitText(cdp: CdpClient, text: string, label = `文字「${text}」`, timeoutMs = 15000): Promise<void> {
  // Some portal roots live outside the laid-out body flow in headless Edge; include portal innerText too.
  const expression = `(() => {
    const bodyText = (document.body && document.body.innerText) || "";
    const portalText = [...document.querySelectorAll("[data-sf-portal-root]")].map((el) => el.innerText || "").join(" ");
    return (bodyText + " " + portalText).includes(${JSON.stringify(text)});
  })()`;
  await waitExpr(cdp, expression, label, timeoutMs);
}

/**
 * Sanitized digest for a stuck probe: the panel's own alert/status lines (never cookies, headers or
 * request bodies) plus how long the synthetic server has been busy with each `/probe` request and
 * whether it has answered yet. Used only in timeout error messages; it never changes a wait.
 */
async function probeFailureDigest(cdp: CdpClient, scene: Scene): Promise<string> {
  const digest = await evalJson<Record<string, unknown>>(cdp, `(() => {
    const pick = (selector) => [...document.querySelectorAll(selector)].map((el) => (el.innerText || "").trim().slice(0, 160));
    const panel = document.querySelector(".sfal-panel");
    const probeButton = [...document.querySelectorAll(".sfal-panel button")].find((el) => {
      const t = (el.innerText || "").trim();
      return t.includes("探测当前设备") || t.includes("正在探测");
    });
    return {
      alerts: pick(".sfal-panel [role=alert]"),
      status: pick(".sfal-panel [role=status]"),
      busy: panel ? panel.getAttribute("aria-busy") : null,
      probeButton: probeButton ? { text: (probeButton.innerText || "").trim().slice(0, 40), disabled: !!probeButton.disabled } : null,
    };
  })()`).catch(() => ({ panelUnavailable: true }));
  const now = Date.now();
  const probeTimings = scene.probes.map((probe) => ({
    elapsedMs: (probe.finishedAt ?? now) - probe.startedAt,
    finished: probe.finishedAt !== null,
    status: probe.status,
  }));
  return JSON.stringify({ ...digest, probeTimings });
}

/** Wait for a probe-completion text; on timeout keep the original error and append the digest. */
async function waitProbeText(cdp: CdpClient, scene: Scene, text: string, label: string): Promise<void> {
  try {
    await waitText(cdp, text, label);
  } catch (error) {
    throw new Error(`${(error as Error).message}；失败诊断(脱敏)：${await probeFailureDigest(cdp, scene)}`);
  }
}

async function apiCall(scene: Scene, method: string, path: string, body?: unknown, owner = true): Promise<{ status: number; body: any }> {
  const response = await fetch(scene.api + "/superfish/api" + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      "x-harness-owner": owner ? "1" : "0",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, body: payload };
}

async function controlCall(scene: Scene, payload: Record<string, unknown>): Promise<void> {
  const response = await fetch(scene.api + "/__harness/mutate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`harness control failed: ${response.status}`);
}

/* --------------------------------------------------------------------------------------------- */
/* Screenshots & visual audit                                                                     */
/* --------------------------------------------------------------------------------------------- */

function pngSize(buffer: Buffer): { width: number; height: number } {
  if (buffer.length >= 24 && buffer.toString("ascii", 1, 4) === "PNG") {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  return { width: 0, height: 0 };
}

async function screenshot(cdp: CdpClient, name: string, options: { fullPage?: boolean } = {}): Promise<Record<string, unknown>> {
  let params: Record<string, unknown> = { format: "png", captureBeyondViewport: false };
  if (options.fullPage) {
    // Fixed harness chrome (topbar + window controls) belongs at the top of a full-page capture.
    await evalJson(cdp, "window.scrollTo(0, 0); true");
    await sleep(60);
    const metrics = await cdp.send("Page.getLayoutMetrics");
    const size = metrics.cssContentSize ?? metrics.contentSize ?? { width: 1200, height: 900 };
    const width = Math.max(1, Math.ceil(size.width));
    const height = Math.min(5000, Math.max(1, Math.ceil(size.height)));
    params = { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } };
  }
  const shot = await cdp.send("Page.captureScreenshot", params, 30000);
  const buffer = Buffer.from(shot.data, "base64");
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const file = join(OUTPUT_DIR, name);
  writeFileSync(file, buffer);
  const size = pngSize(buffer);
  const entry = { file, name, bytes: buffer.length, width: size.width, height: size.height, fullPage: options.fullPage === true };
  (report.screenshots as Array<Record<string, unknown>>).push(entry);
  return entry;
}

function auditExpression(scopeSelector: string, contrastSelectors: readonly string[]): string {
  return `(() => {
    const scope = document.querySelector(${JSON.stringify(scopeSelector)}) || document.body;
    const vis = (el) => {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && el.getClientRects().length > 0;
    };
    const texts = [];
    const seen = new Set();
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const t = (node.textContent || "").trim();
      if (!t) continue;
      const el = node.parentElement;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      if (el.closest("svg") || el.closest("style") || el.closest("script")) continue;
      if (!vis(el)) continue;
      const cs = getComputedStyle(el);
      texts.push({ text: t.slice(0, 40), fontSize: parseFloat(cs.fontSize), tag: el.tagName });
    }
    const controls = [...document.querySelectorAll("[data-window-controls] button")].map((b) => {
      const r = b.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        label: b.getAttribute("aria-label") || "(control)",
        hitInside: !!(hit && hit.closest("[data-window-controls]")),
        hit: hit ? hit.tagName + "." + String(hit.className || "").slice(0, 40) : "(none)",
      };
    });
    const overflow = [];
    for (const el of [scope, ...scope.querySelectorAll("*")]) {
      if (!vis(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.overflowX === "auto" || cs.overflowX === "scroll" || cs.overflowX === "hidden") continue;
      if (el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0) {
        overflow.push({ what: el.tagName + "." + String(el.className || "").slice(0, 50), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
        if (overflow.length >= 12) break;
      }
    }
    const sr = scope.getBoundingClientRect();
    if (sr.right > innerWidth + 2 || sr.left < -2) {
      overflow.push({ what: "SCOPE_RECT", scrollWidth: Math.round(sr.right), clientWidth: innerWidth });
    }
    const clickables = [...scope.querySelectorAll('button, a[href], input, select, textarea, [role="button"]')].filter(vis);
    const rects = [];
    for (const el of clickables) {
      const r = el.getBoundingClientRect();
      // Controls scrolled under a sticky footer are clipped (not visible); only controls whose centre is
      // actually hit-testable count for the "adjacent clickable overlap" check.
      const cx = Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2));
      const cy = Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2));
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || !(hit === el || el.contains(hit))) continue;
      const label = (el.getAttribute("aria-label") || el.getAttribute("data-testid") || el.innerText || el.value || el.tagName).replace(/\\s+/g, " ").trim().slice(0, 30);
      rects.push({ label, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
    }
    const bgOf = (el) => {
      let node = el;
      while (node && node !== document.documentElement) {
        const cs = getComputedStyle(node);
        const bg = cs.backgroundColor || "";
        const m = bg.match(/rgba?\\(([^)]+)\\)/);
        if (m) {
          const parts = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number);
          const a = parts.length > 3 ? parts[3] : 1;
          if (a > 0.5) return bg;
        }
        node = node.parentElement;
      }
      return getComputedStyle(document.body).backgroundColor || "rgb(255,255,255)";
    };
    const contrast = [];
    for (const selector of ${JSON.stringify(contrastSelectors)}) {
      const el = [...document.querySelectorAll(selector)].find(vis);
      if (!el) continue;
      const cs = getComputedStyle(el);
      contrast.push({
        selector,
        text: (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 30),
        color: cs.color,
        background: bgOf(el),
        fontSize: parseFloat(cs.fontSize),
        fontWeight: Number(cs.fontWeight) || 400,
        disabled: el.matches(":disabled") || !!el.closest("[aria-disabled='true']"),
      });
    }
    const overlay = document.querySelector("[data-harness-overlay]");
    const spectate = document.querySelector("[data-spectate-window]");
    return {
      texts,
      controls,
      overflow,
      rects,
      contrast,
      bodyScrollWidth: document.documentElement.scrollWidth,
      bodyClientWidth: document.documentElement.clientWidth,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      harnessErrors: (window.__h && window.__h.errors) || [],
      overlayPointerEvents: overlay ? getComputedStyle(overlay).pointerEvents : null,
      spectatePointerEvents: spectate ? getComputedStyle(spectate).pointerEvents : null,
      activeTag: document.activeElement ? document.activeElement.tagName : null,
    };
  })()`;
}

async function auditScene(
  cdp: CdpClient,
  label: string,
  scopeSelector: string,
  contrastSelectors: readonly string[],
): Promise<Record<string, any>> {
  const raw = await evalJson<any>(cdp, auditExpression(scopeSelector, contrastSelectors));
  const fontIssues = fontSizeViolations(raw.texts);
  const controlIssues = controlsNotExposed(raw.controls);
  const overflowIssues = horizontalOverflowItems(raw.overflow);
  const overlap = overlappingPairs(raw.rects);
  const contrastBad = contrastIssues(raw.contrast as ContrastPair[]);
  const result = {
    label,
    viewport: { width: raw.viewportWidth, height: raw.viewportHeight },
    textCount: raw.texts.length,
    minFontSize: raw.texts.length ? Math.min(...raw.texts.map((t: TextBox) => t.fontSize)) : null,
    fontIssues,
    controlIssues,
    overflowIssues,
    overlap,
    contrast: (raw.contrast as ContrastPair[]).map((pair) => ({
      ...pair,
      ratio: Number(contrastRatio(pair.color, pair.background).toFixed(2)),
    })),
    contrastBad,
    overlayPointerEvents: raw.overlayPointerEvents,
    spectatePointerEvents: raw.spectatePointerEvents,
    harnessErrors: raw.harnessErrors,
  };
  report.audits[label] = result;
  flushReport();
  expect(fontIssues, `${label}: 可见文字存在 <15px`).toEqual([]);
  expect(controlIssues, `${label}: 右上角窗控被遮挡`).toEqual([]);
  expect(overflowIssues, `${label}: 横向溢出`).toEqual([]);
  expect(overlap, `${label}: 可点击控件矩形重叠`).toEqual([]);
  expect(contrastBad, `${label}: 对比度不足`).toEqual([]);
  expect(result.harnessErrors, `${label}: 页面脚本错误`).toEqual([]);
  return result;
}

async function focusVisibilityAudit(cdp: CdpClient, scopeSelector: string): Promise<{ ok: boolean; samples: any[] }> {
  const samples: any[] = [];
  for (let i = 0; i < 16; i += 1) {
    await pressKey(cdp, "Tab", "Tab", 9);
    const info = await evalJson<any>(cdp, `(() => {
      const el = document.activeElement;
      if (!el) return null;
      const scope = document.querySelector(${JSON.stringify(scopeSelector)});
      const cs = getComputedStyle(el);
      return {
        inside: !!(scope && scope.contains(el)),
        tag: el.tagName,
        label: (el.getAttribute("aria-label") || el.innerText || "").trim().slice(0, 24),
        outlineWidth: parseFloat(cs.outlineWidth) || 0,
        outlineStyle: cs.outlineStyle,
        boxShadow: cs.boxShadow,
        focusVisible: el.matches(":focus-visible"),
      };
    })()`);
    samples.push(info);
    if (info && info.inside && info.focusVisible && (info.outlineWidth > 0 || (info.boxShadow && info.boxShadow !== "none"))) {
      return { ok: true, samples };
    }
  }
  return { ok: false, samples };
}

/* --------------------------------------------------------------------------------------------- */
/* Setup / teardown                                                                              */
/* --------------------------------------------------------------------------------------------- */

beforeAll(async () => {
  // The synthetic host assembly must never inherit a real remote bridge or RPC token from the host shell.
  for (const key of ISOLATED_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  // The generated harness entry imports real components with relative paths; keep the build workspace
  // under the repo's git-ignored .tmp so those imports resolve to this worktree and leave no tracked files.
  mkdirSync(join(process.cwd(), ".tmp"), { recursive: true });
  tmpRoot = mkdtempSync(join(process.cwd(), ".tmp", "agent-link-browser-e2e-"));
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const git = (args: string[]): string => {
    try {
      return spawnSync("git", args, { cwd: process.cwd(), encoding: "utf8", timeout: 8000 }).stdout.trim();
    } catch {
      return "";
    }
  };
  report.branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  report.head = git(["rev-parse", "--short", "HEAD"]);
  await buildHarness();
  report.harnessBundleBytes = Buffer.byteLength(harnessJs);
}, 120_000);

afterAll(() => {
  for (const key of ISOLATED_ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  flushReport();
  try {
    if (tmpRoot && dirname(tmpRoot) === join(process.cwd(), ".tmp") && basename(tmpRoot).startsWith("agent-link-browser-e2e-")) {
      rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    }
  } catch { /* best effort */ }
});

/* --------------------------------------------------------------------------------------------- */
/* 1. Mutation self-proof for the pure judgement functions                                        */
/* --------------------------------------------------------------------------------------------- */

describe("AgentLink 浏览器验收 · 纯函数判据变异自证", () => {
  it("字号 / 窗控命中 / 横向溢出 / 控件重叠 / 对比度判据对已知坏输入响亮失败、对基线通过", () => {
    expect(fontSizeViolations([{ text: "标题", fontSize: 17 }, { text: "按钮", fontSize: 15 }])).toEqual([]);
    const small = fontSizeViolations([{ text: "被压小的提示", fontSize: 12 }, { text: "正文", fontSize: 15 }]);
    expect(small).toHaveLength(1);
    expect(small[0]!.text).toBe("被压小的提示");

    expect(controlsNotExposed([{ label: "关闭", hitInside: true }])).toEqual([]);
    expect(controlsNotExposed([
      { label: "关闭", hitInside: false, hit: "DIV.sf-dialog-backdrop" },
      { label: "最小化", hitInside: true },
    ])).toHaveLength(1);

    expect(horizontalOverflowItems([{ what: "panel", scrollWidth: 380, clientWidth: 380 }, { what: "margin", scrollWidth: 382, clientWidth: 380 }])).toEqual([]);
    expect(horizontalOverflowItems([{ what: "窄栏按钮", scrollWidth: 352, clientWidth: 320 }])).toEqual([
      { what: "窄栏按钮", scrollWidth: 352, clientWidth: 320 },
    ]);

    const baseline: ClickRect[] = [
      { label: "甲", x: 0, y: 0, w: 80, h: 36 },
      { label: "乙", x: 90, y: 0, w: 80, h: 36 },
    ];
    expect(overlappingPairs(baseline)).toEqual([]);
    expect(overlappingPairs([...baseline, { label: "遮挡按钮", x: 40, y: 10, w: 120, h: 36 }])).toEqual([["甲", "遮挡按钮"], ["乙", "遮挡按钮"]]);

    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeGreaterThan(20);
    expect(contrastIssues([
      { selector: "正文", text: "可读正文", color: "rgb(20, 30, 40)", background: "rgb(255, 255, 255)", fontSize: 15, fontWeight: 400 },
      { selector: "大字", text: "大标题", color: "rgb(120, 120, 120)", background: "rgb(255, 255, 255)", fontSize: 30, fontWeight: 700 },
    ])).toEqual([]);
    const lower = contrastIssues([
      { selector: "低对比正文", text: "对比度不足", color: "rgb(160, 160, 160)", background: "rgb(255, 255, 255)", fontSize: 15, fontWeight: 400 },
    ]);
    expect(lower).toHaveLength(1);
    expect(lower[0]!.ratio).toBeLessThan(4.5);
    expect(contrastIssues([
      { selector: "禁用按钮", text: "禁用", color: "rgb(160, 160, 160)", background: "rgb(255, 255, 255)", fontSize: 15, fontWeight: 400, disabled: true },
    ])).toEqual([]);
  });
});

/* --------------------------------------------------------------------------------------------- */
/* 2. Panel: binding / clear / unbind / spectate / narrow / dark / remote race                    */
/* --------------------------------------------------------------------------------------------- */

describe("AgentLink 浏览器验收 · 右栏面板与旁观浮窗", () => {
  it("A. 真实组件+真实路由：初始零 POST、显式探测、绑定、409、清除、解绑、旁观、窄宽、暗色、远端竞态", async () => {
    const scene = await createScene();
    const cdp = scene.cdp!;
    try {
      const count = (method: string, fragment: string, from = 0) =>
        scene.requests.slice(from).filter((r) => r.method === method && r.path.includes(fragment)).length;
      const panels: Record<string, any> = {};
      report.scenes.panel = panels;

      await setViewport(cdp, 480, 1000);
      await navigate(cdp, scene.api + "/?view=panel&width=380&theme=light");
      await waitExpr(cdp, "!!document.querySelector('.sfal-panel')", "panel mounted");
      await waitText(cdp, "当前为本机本体：尚未绑定外部智能体");
      panels.initialRequests = scene.requests.map((r) => ({ method: r.method, path: r.path, status: r.status }));
      expect(scene.requests.every((r) => r.method === "GET"), "初始加载只允许 GET").toBe(true);
      expect(scene.requests.some((r) => r.method === "POST"), "初始加载零 POST").toBe(false);
      expect(scene.requests.some((r) => r.path.includes("/agent-links/catalog"))).toBe(true);
      expect(scene.requests.some((r) => r.path.includes("/agent-links/binding"))).toBe(true);
      await auditScene(cdp, "panel-initial-light", ".sfal-panel", [".sfal-panel h3", ".sfal-panel .sfal-hint", ".sfal-panel h4", ".sfal-panel button"]);
      await screenshot(cdp, "panel-initial-light.png", { fullPage: true });

      // Explicit probe only: switching app never POSTs and never invents a trusted scope.
      const beforeSelect = scene.requests.length;
      await setField(cdp, "目标应用", "chatgpt");
      await waitText(cdp, "ChatGPT 能力");
      await clickInputLabel(cdp, "包内 Codex");
      await waitText(cdp, "ChatGPT · 包内 Codex");
      await waitText(cdp, "尚未完成程序/配置域核验，暂时不能绑定");
      expect(scene.requests.length).toBe(beforeSelect);
      expect(count("POST", "/probe", beforeSelect)).toBe(0);
      expect(scene.acp.resolverCalls, "选择应用不得触发 ACP 解析").toHaveLength(0);
      expect(scene.acp.poolAcquires, "选择应用不得触发合成池握手").toHaveLength(0);

      await clickText(cdp, "探测当前设备应用");
      try {
        await waitFor(async () => count("POST", "/agent-links/probe") === 1 && scene.requests.some((r) => r.path.includes("/probe") && r.status === 200), 15000, "probe POST 200");
      } catch (error) {
        throw new Error(`${(error as Error).message}；失败诊断(脱敏)：${await probeFailureDigest(cdp, scene)}`);
      }
      await waitProbeText(cdp, scene, "当前设备探测已完成", "文字「当前设备探测已完成」");
      await waitProbeText(cdp, scene, "程序/配置域：已核实", "文字「程序/配置域：已核实」");
      panels.probeTiming = scene.probes.map((probe) => ({
        durationMs: probe.finishedAt !== null ? probe.finishedAt - probe.startedAt : null,
        status: probe.status,
      }));
      // Hard evidence that the explicit device-wide probe ran generic ACP verification ONLY for
      // antigravity through the synthetic resolver/pool/driver, never a host binary.
      // WorkBuddy/ZCode are exclusively owned by the host-trusted local connector registry
      // (task-27); with no local connector registered they must not touch the generic seams.
      expect(scene.acp.unexpectedApps, "未知 ACP 应用不得回退到主机默认解析").toEqual([]);
      expect(scene.acp.resolverCalls.map((call) => call.app)).toEqual(["antigravity"]);
      expect(scene.acp.resolverCalls.every((call) => call.command === scene.acpPlaceholderExe && call.workspace === scene.ws)).toBe(true);
      expect(scene.acp.poolAcquires.map((call) => call.key)).toEqual(["synthetic-acp:antigravity"]);
      expect(scene.acp.poolAcquires.every((call) => call.command === scene.acpPlaceholderExe
        && call.cwd === scene.ws && call.permissionPolicy === "reject" && call.args.join(" ") === "acp")).toBe(true);
      expect(scene.acp.driverCreates).toEqual(["antigravity"]);
      expect(scene.acp.driverCloses).toEqual(["antigravity"]);
      // Strengthened unknown-app fallback guard: an unknown ACP app is refused and recorded by
      // the synthetic resolver (no silent fallback to production resolver / host binary).
      const unknownGuard = scene.probeUnknownAcpResolver("unknown-acp-sentinel");
      expect(unknownGuard.launch, "未知 ACP 应用不得获得合成解析入口").toBeNull();
      expect(unknownGuard.recorded, "未知 ACP 应用必须记入 unexpectedApps 守卫").toBe(true);
      expect(scene.acp.unexpectedApps, "守卫探针后仍不得残留未知应用回退记录").toEqual([]);
      const probeReq = scene.requests.find((r) => r.path.includes("/agent-links/probe"))!;
      expect(probeReq.body).toMatchObject({ deviceId: "local", sessionUid: "sess-1" });
      expect(probeReq.isOwner).toBe(true);
      // Unconfigured local connectors: workbuddy/zcode keep conservative, non-available results
      // and never enter the generic synthetic resolver/pool/driver seams.
      const probeEntries: any[] = Array.isArray(probeReq.response?.data?.entries)
        ? probeReq.response.data.entries
        : [];
      for (const app of ["workbuddy", "zcode"] as const) {
        expect(scene.acp.resolverCalls.some((call) => call.app === app), `${app} 不得进入合成 resolverCalls`).toBe(false);
        expect(scene.acp.poolAcquires.some((call) => call.key.includes(app)), `${app} 不得进入合成 poolAcquires`).toBe(false);
        expect(scene.acp.driverCreates, `${app} 不得创建合成驱动`).not.toContain(app);
        expect(scene.acp.driverCloses, `${app} 不得关闭合成驱动`).not.toContain(app);
        const entry = probeEntries.find((item) => item?.app === app);
        expect(entry, `${app} 探测结果必须存在`).toBeTruthy();
        expect(entry.scope, `${app} 未配置本地连接器不得建立可信范围`).toBeNull();
        expect(entry.capabilities?.tiers?.background, `${app} 不得假报后台可用`).not.toBe("available");
        expect(entry.capabilities?.create, `${app} create 保守为 false`).toBe(false);
        expect(entry.capabilities?.resume, `${app} resume 保守为 false`).toBe(false);
        expect(entry.capabilities?.context, `${app} context 保守为 false`).toBe(false);
        expect(entry.capabilities?.observe, `${app} observe 保守为 false`).toBe(false);
        // Conservative reason from the actual route response (verified against the live probe
        // payload), never a success claim or an invented exact copy string.
        const detail = String(entry.detail ?? "");
        expect(detail, `${app} 应给出未配置/不可用的保守原因`).toMatch(/未配置|未登记|未经证实|不可用/);
        expect(detail, `${app} 原因应指明对应应用`).toMatch(app === "workbuddy" ? /WorkBuddy|workbuddy/ : /ZCode|zcode/);
        expect(detail, `${app} 不得声称已核验可用`).not.toMatch(/已核实（可绑定）|已核验可用|程序\/配置域：已核实/);
      }
      panels.connectorProbe = Object.fromEntries(
        probeEntries
          .filter((entry) => entry?.app === "workbuddy" || entry?.app === "zcode")
          .map((entry) => [entry.app, {
            scope: entry.scope,
            installed: entry.installed,
            executable: entry.executable,
            dataDir: entry.dataDir,
            detail: entry.detail,
            tiers: entry.capabilities?.tiers,
          }]),
      );
      // Selecting a mode + explicit target lookup.
      await clickInputLabel(cdp, "程序直传");
      await clickText(cdp, "查找目标");
      await waitFor(async () => scene.requests.some((r) => r.path.includes("/agent-links/targets") && r.status === 200), 15000, "targets 200");
      await waitText(cdp, "外部合成目标甲");
      await waitText(cdp, "外部合成目标乙");
      const targetsReq = scene.requests.find((r) => r.path.includes("/agent-links/targets"))!;
      expect(targetsReq.body).toMatchObject({ sessionUid: "sess-1", deviceId: "local", app: "codex" });
      await clickText(cdp, "外部合成目标甲", { exact: false });
      await waitText(cdp, "会话标题");
      await auditScene(cdp, "panel-codex-probed", ".sfal-panel", [".sfal-panel h3", ".sfal-panel .sfal-hint", ".sfal-panel button.sfal-primary", ".sfal-panel .sfal-warn"]);
      await screenshot(cdp, "panel-codex-probed.png", { fullPage: true });

      await clickText(cdp, "确认绑定");
      await waitFor(async () => scene.requests.some((r) => r.method === "POST" && r.path.endsWith("/agent-links/bind") && r.status === 200), 15000, "bind 200");
      await waitText(cdp, "已保存绑定（代次 1）");
      await waitText(cdp, "在原会话继续");
      const bindReq = scene.requests.find((r) => r.method === "POST" && r.path.endsWith("/agent-links/bind"))!;
      expect(bindReq.body).toMatchObject({
        sessionUid: "sess-1", expectedGeneration: null, deviceId: "local", app: "codex",
        nativeId: "native-A", title: "外部合成目标甲", tier: "sidebar", mode: "direct", keepContext: true,
      });
      expect(typeof bindReq.body.profileId).toBe("string");
      expect(bindReq.body.workspace).toBe(scene.ws);
      expect(scene.driverState.creates).toHaveLength(0);
      expect(scene.driverState.sends).toHaveLength(0);
      await auditScene(cdp, "panel-bound-ready", ".sfal-panel", [".sfal-panel h3", ".sfal-panel .sfal-hint", ".sfal-panel h4", ".sfal-panel .sfal-badge", ".sfal-panel button.sfal-primary"]);
      await screenshot(cdp, "panel-bound-ready.png", { fullPage: true });

      // Keyboard focus visibility + Enter/Space on a real type=button control.
      const focusResult = await focusVisibilityAudit(cdp, ".sfal-panel");
      panels.focus = focusResult;
      expect(focusResult.ok, "Tab 焦点应进入面板并显示可见焦点样式").toBe(true);
      const bindingGetsBeforeEnter = count("GET", "/agent-links/binding");
      await evalJson(cdp, `(() => { const b=[...document.querySelectorAll('.sfal-panel button')].find((e)=>(e.innerText||'').trim()==='刷新绑定'); b.focus(); return true; })()`);
      await pressKey(cdp, "Enter", "Enter", 13);
      await waitFor(async () => count("GET", "/agent-links/binding") > bindingGetsBeforeEnter, 8000, "Enter 触发刷新绑定");
      await waitText(cdp, "在原会话继续");
      await waitFor(async () => evalJson<boolean>(cdp, `(() => {
        const b = [...document.querySelectorAll('.sfal-panel button')].find((e) => (e.innerText || '').trim() === '在旁观窗打开');
        return !!b && !b.disabled;
      })()`), 10000, "spectate button enabled after refresh");

      // "在旁观窗打开": real window event bridge -> real SpectateOverlayHost -> real observe POST.
      const beforeSpectate = scene.requests.length;
      await clickText(cdp, "在旁观窗打开");
      await waitExpr(cdp, "!!document.querySelector('[data-spectate-window]')", "spectate window appears");
      await waitText(cdp, "外部目标里的用户消息");
      await waitText(cdp, "外部目标里的助手回复");
      await waitText(cdp, "外部目标 · 只读");
      await waitFor(async () => count("POST", "/agent-links/observe", beforeSpectate) >= 1, 15000, "spectate observe POST");
      expect(scene.driverState.sends, "旁观不得触发发送").toHaveLength(0);
      expect(scene.driverState.creates, "旁观不得创建目标").toHaveLength(0);
      expect(count("POST", "/w24-forward/deliver", beforeSpectate), "旁观不得触发转发投递").toBe(0);
      const postPaths = scene.requests.slice(beforeSpectate).filter((r) => r.method === "POST").map((r) => r.path);
      expect(postPaths.every((p) => p.includes("/agent-links/observe")), `旁观只允许 observe POST，实际：${JSON.stringify(postPaths)}`).toBe(true);
      const pointer = await evalJson<{ overlay: string; window: string }>(cdp, `(() => ({
        overlay: getComputedStyle(document.querySelector('[data-harness-overlay]')).pointerEvents,
        window: getComputedStyle(document.querySelector('[data-spectate-window]')).pointerEvents,
      }))()`);
      expect(pointer.overlay).toBe("none");
      expect(pointer.window).toBe("auto");
      const spectateAudit = await auditScene(cdp, "spectate-external-target", "[data-spectate-window]", [
        "[data-spectate-window] [data-spectate-window-title]", "[data-spectate-window] p", "[data-spectate-window] span",
      ]);
      expect(["none"]).toContain(spectateAudit.overlayPointerEvents);
      expect(["auto"]).toContain(spectateAudit.spectatePointerEvents);
      await screenshot(cdp, "spectate-external-target.png");

      // Reload clean UI for the stale-generation / clear / unbind flows.
      await setViewport(cdp, 480, 1000);
      await navigate(cdp, scene.api + "/?view=panel&width=380&theme=light");
      await waitText(cdp, "在原会话继续");
      await waitExpr(cdp, "!!document.querySelector('.sfal-badge')", "bound badge after reload");

      // Stale generation: backend moves ahead; the old page must show the honest 409 error.
      await controlCall(scene, { action: "bump-generation", sessionUid: "sess-1" });
      const beforeClear = scene.requests.length;
      await clickText(cdp, "清除留存内容");
      await waitExpr(cdp, "!!document.querySelector('.sfal-confirm')", "clear confirmation visible");
      const confirmText = await evalJson<string>(cdp, "document.querySelector('.sfal-confirm').innerText");
      expect(confirmText).toContain("目标绑定保留");
      expect(confirmText).toContain("不会删除原会话");
      expect(count("POST", "/agent-links/clear", beforeClear), "确认出现时尚未 POST").toBe(0);
      await auditScene(cdp, "panel-clear-confirm", ".sfal-panel", [".sfal-panel h3", ".sfal-panel .sfal-hint", ".sfal-panel .sfal-confirm span", ".sfal-panel button.sfal-danger"]);
      await screenshot(cdp, "panel-clear-confirm.png", { fullPage: true });
      await pressEscape(cdp);
      await waitExpr(cdp, "!document.querySelector('.sfal-confirm')", "Esc 关闭最内层清除确认");
      expect(count("POST", "/agent-links/clear", beforeClear), "Esc 取消后仍为零 POST").toBe(0);
      expect(await evalJson<boolean>(cdp, "document.body.innerText.includes('在原会话继续')"), "Esc 不应误关外层绑定面板").toBe(true);

      await clickText(cdp, "清除留存内容");
      await waitExpr(cdp, "!!document.querySelector('.sfal-confirm')", "clear confirmation again");
      await clickText(cdp, "确认清除");
      await waitFor(async () => scene.requests.some((r) => r.path.includes("/agent-links/clear") && r.status === 409), 15000, "stale clear 409");
      await waitText(cdp, "绑定已发生变化，请刷新后重试。");
      const staleReq = scene.requests.find((r) => r.path.includes("/agent-links/clear") && r.status === 409)!;
      expect(staleReq.body.expectedGeneration).toBe(1);
      expect(staleReq.response.error.code).toBe("AGENT_LINK_STALE_BINDING");
      await auditScene(cdp, "panel-stale-409", ".sfal-panel", [".sfal-panel h3", ".sfal-panel .sfal-hint", ".sfal-panel .sfal-alert p"]);
      await screenshot(cdp, "panel-stale-409.png", { fullPage: true });

      // Refresh to generation 2, then a real clear succeeds and keeps the target.
      await clickText(cdp, "刷新绑定");
      await waitFor(async () => (await factValue(cdp, "代次")) === "2", 10000, "fresh generation 2 visible");
      const beforeClearOk = scene.requests.length;
      await clickText(cdp, "清除留存内容");
      await clickText(cdp, "确认清除");
      await waitFor(async () => scene.requests.some((r) => r.path.includes("/agent-links/clear") && r.status === 200), 15000, "clear 200");
      await waitText(cdp, "已清除 SuperFish 留存内容并关闭留存，目标配置保留。原会话未被删除。");
      const clearReq = scene.requests.slice(beforeClearOk).find((r) => r.path.includes("/agent-links/clear"))!;
      expect(clearReq.body.expectedGeneration).toBe(2);
      expect(await factValue(cdp, "保留上下文")).toBe("否");
      expect(await factValue(cdp, "会话标题")).toBe("外部合成目标甲");
      expect(await factValue(cdp, "代次")).toBe("3");
      expect(scene.driverState.creates).toHaveLength(0);
      expect(scene.driverState.sends).toHaveLength(0);

      // Deleted state: badge + next-send wording, and no create is attempted now.
      await controlCall(scene, { action: "set-status", sessionUid: "sess-1", status: "deleted" });
      const beforeDeletedRefresh = scene.requests.length;
      await clickText(cdp, "刷新绑定");
      await waitText(cdp, "原会话已删除，下次发送时新建并接续");
      await waitText(cdp, "发送状态：原会话已删除，下次发送时新建并接续");
      expect(scene.requests.slice(beforeDeletedRefresh).every((r) => r.method === "GET"), "读取 deleted 状态不应 POST").toBe(true);
      expect(scene.driverState.creates, "显示 deleted 提示时不得立即 create").toHaveLength(0);
      await auditScene(cdp, "panel-deleted-next-send", ".sfal-panel", [".sfal-panel h3", ".sfal-panel .sfal-hint", ".sfal-panel .sfal-badge", ".sfal-panel button"]);
      await screenshot(cdp, "panel-deleted-next-send.png", { fullPage: true });

      // Narrow 320 rail.
      await setViewport(cdp, 420, 1100);
      await navigate(cdp, scene.api + "/?view=panel&width=320&theme=light");
      await waitText(cdp, "原会话已删除，下次发送时新建并接续");
      const narrow = await auditScene(cdp, "panel-narrow-320", ".sfal-panel", [".sfal-panel h3", ".sfal-panel .sfal-hint", ".sfal-panel .sfal-badge", ".sfal-panel button"]);
      expect(narrow.textCount).toBeGreaterThan(10);
      await screenshot(cdp, "panel-narrow-320.png", { fullPage: true });

      // Dark theme.
      await setViewport(cdp, 480, 1100);
      await navigate(cdp, scene.api + "/?view=panel&width=380&theme=dark");
      await waitText(cdp, "原会话已删除，下次发送时新建并接续");
      const dark = await auditScene(cdp, "panel-dark", ".sfal-panel", [".sfal-panel h3", ".sfal-panel .sfal-hint", ".sfal-panel h4", ".sfal-panel .sfal-badge", ".sfal-panel button"]);
      expect(dark.textCount).toBeGreaterThan(10);
      await screenshot(cdp, "panel-dark.png", { fullPage: true });

      // Remote device: switch local -> remote (delayed catalog) -> local quickly; late remote result must be discarded.
      await setViewport(cdp, 480, 1000);
      await navigate(cdp, scene.api + "/?view=panel&width=380&theme=light");
      await waitText(cdp, "原会话已删除，下次发送时新建并接续");
      const remoteCatalog = await apiCall(scene, "GET", "/agent-links/catalog?deviceId=node-remote&sessionUid=sess-1");
      expect(remoteCatalog.status).toBe(200);
      const remoteEntry = remoteCatalog.body.data.entries.find((entry: any) => entry.app === "dsh");
      expect(remoteCatalog.body.data.devices.map((device: any) => device.deviceId), "环境继承不得注入真实远端设备").toEqual(["local", "node-remote"]);
      expect(remoteEntry.scope).toBeNull();
      expect(remoteEntry.detail).not.toBe("合成发现：dsh");
      expect(remoteEntry.detail, "node-remote 必须保持未接通驱动，不得被环境桥接配置接管").toBe("未接通跨设备驱动，暂时无法核验此设备上的应用。");
      const raceStart = scene.requests.length;
      await controlCall(scene, { action: "delay-next-catalog", ms: 900 });
      await setField(cdp, "目标设备", "node-remote");
      await sleep(80);
      await setField(cdp, "目标设备", "local");
      await sleep(1400);
      const deviceValue = await evalJson<string>(cdp, "document.querySelector('select[aria-label=\"目标设备\"]').value");
      expect(deviceValue).toBe("local");
      const panelText = await evalJson<string>(cdp, "document.querySelector('.sfal-panel').innerText");
      expect(panelText, "旧远端响应晚到不得覆盖本机视图").not.toContain(remoteEntry.detail);
      expect(panelText, "切回本机后应显示本机发现与已核验的本机程序/配置域").toContain("合成发现：dsh");
      expect(panelText).toContain("程序/配置域：已核实");
      const raceReqs = scene.requests.slice(raceStart).filter((r) => r.path.includes("/agent-links/catalog"));
      expect(raceReqs.some((r) => r.body == null && r.path.includes("deviceId=node-remote"))).toBe(true);
      expect(raceReqs.some((r) => r.path.includes("deviceId=local"))).toBe(true);
      expect(count("POST", "/agent-links/probe", raceStart), "切换设备不得自动探测").toBe(0);
      await auditScene(cdp, "panel-remote-local-after-race", ".sfal-panel", [".sfal-panel h3", ".sfal-panel .sfal-hint"]);
      await screenshot(cdp, "panel-remote-local-after-race.png", { fullPage: true });

      // Unbind: explicit inline confirmation, cancel does nothing, confirm returns to self.
      const beforeUnbind = scene.requests.length;
      await clickText(cdp, "解除绑定", { exact: true });
      await waitExpr(cdp, "!!document.querySelector('.sfal-confirm')", "unbind confirmation visible");
      const unbindConfirmText = await evalJson<string>(cdp, "document.querySelector('.sfal-confirm').innerText");
      expect(unbindConfirmText).toContain("不会删除原会话");
      expect(count("POST", "/agent-links/unbind", beforeUnbind)).toBe(0);
      await clickText(cdp, "取消", { exact: true });
      await waitExpr(cdp, "!document.querySelector('.sfal-confirm')", "cancel closes confirmation");
      expect(count("POST", "/agent-links/unbind", beforeUnbind)).toBe(0);
      await clickText(cdp, "解除绑定", { exact: true });
      await clickText(cdp, "确认解除", { exact: true });
      await waitFor(async () => scene.requests.some((r) => r.path.includes("/agent-links/unbind") && r.status === 200), 15000, "unbind 200");
      await waitText(cdp, "已返回本体，外部绑定已解除。");
      await waitText(cdp, "当前为本机本体：尚未绑定外部智能体");
      const unbindReq = scene.requests.find((r) => r.path.includes("/agent-links/unbind") && r.status === 200)!;
      expect(unbindReq.body.expectedGeneration).toBe(3);
      expect(scene.driverState.creates).toHaveLength(0);
      expect(scene.driverState.sends).toHaveLength(0);
      await auditScene(cdp, "panel-unbound", ".sfal-panel", [".sfal-panel h3", ".sfal-panel .sfal-hint", ".sfal-panel h4"]);
      await screenshot(cdp, "panel-unbound.png", { fullPage: true });

      // Non-owner requests are always rejected, even on read routes.
      const denied = await apiCall(scene, "GET", "/agent-links/binding?sessionUid=sess-1", undefined, false);
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe("OWNER_REQUIRED");
      const deniedWrite = await apiCall(scene, "POST", "/agent-links/clear", { sessionUid: "sess-1", expectedGeneration: 1 }, false);
      expect(deniedWrite.status).toBe(403);
      expect(deniedWrite.body.error.code).toBe("OWNER_REQUIRED");
      panels.nonOwner = { read: denied.status, write: deniedWrite.status };
      expect(await evalJson<any>(cdp, "window.__h.errors")).toEqual([]);
    } finally {
      await scene.close();
    }
  }, 240_000);
});

/* --------------------------------------------------------------------------------------------- */
/* 3. Settings: discovery + location validation (frozen component visual/interaction checks)      */
/* --------------------------------------------------------------------------------------------- */

describe("AgentLink 浏览器验收 · 设置页本机发现", () => {
  it("B. 初始仅 GET；非法位置真实 400 错误且不假成功；有效位置保存成功且不自动绑定；字号/窗控/对比通过", async () => {
    const scene = await createScene();
    const cdp = scene.cdp!;
    try {
      const settings: Record<string, any> = {};
      report.scenes.settings = settings;
      await setViewport(cdp, 1120, 1100);
      await navigate(cdp, scene.api + "/?view=settings&theme=light");
      await waitText(cdp, "智能体接续（本机发现）");
      await waitText(cdp, "本机发现（deviceId: local）");
      await waitText(cdp, "合成发现：codex");
      expect(scene.requests.every((r) => r.method === "GET"), "设置页初始只允许 GET").toBe(true);
      expect(scene.requests.some((r) => r.method === "POST")).toBe(false);
      settings.initial = { requests: scene.requests.map((r) => ({ method: r.method, path: r.path, status: r.status })) };
      await auditScene(cdp, "settings-initial", "[data-testid='settings-root']", [
        "[data-testid='settings-root'] .w3s-title", "[data-testid='settings-root'] .w3s-sub",
        "[data-testid='settings-root'] .w3s-btn-primary", "[data-testid='settings-root'] .w3s-chip",
      ]);
      await screenshot(cdp, "settings-initial.png", { fullPage: true });

      await setField(cdp, "程序位置（本机）", "relative/bad.exe");
      await clickText(cdp, "校验并保存位置", { exact: true });
      await waitFor(async () => scene.requests.some((r) => r.path.includes("/agent-links/probe") && r.status === 400), 15000, "invalid location 400");
      await waitText(cdp, "本机位置校验未通过：");
      const errorText = await evalJson<string>(cdp, "document.querySelector('[data-testid=\\'settings-root\\'] [role=alert]')?.innerText || ''");
      expect(errorText).toContain("本机位置校验未通过");
      expect(errorText).toContain("executable");
      expect(await evalJson<boolean>(cdp, "document.body.innerText.includes('本机位置已通过校验并保存')"), "失败不得显示成功").toBe(false);
      const badReq = scene.requests.find((r) => r.path.includes("/agent-links/probe") && r.status === 400)!;
      expect(badReq.body).toMatchObject({ deviceId: "local", app: "dsh", executable: "relative/bad.exe" });
      settings.invalidLocation = { status: badReq.status, error: badReq.response.error.message, body: badReq.body };
      await auditScene(cdp, "settings-location-error", "[data-testid='settings-root']", [
        "[data-testid='settings-root'] .w3s-title", "[data-testid='settings-root'] .w3s-sub",
        "[data-testid='settings-root'] [role=alert]", "[data-testid='settings-root'] .w3s-input",
      ]);
      await screenshot(cdp, "settings-location-error.png", { fullPage: true });

      const validExe = join(scene.appsDir, "DeepSeek Harness.exe");
      await setField(cdp, "程序位置（本机）", validExe);
      await clickText(cdp, "校验并保存位置", { exact: true });
      await waitFor(async () => scene.requests.some((r) => r.path.includes("/agent-links/probe") && r.status === 200), 15000, "valid location 200");
      await waitText(cdp, "本机位置已通过校验并保存，探测结果已更新；不会因此自动保存绑定。");
      const okReq = scene.requests.find((r) => r.path.includes("/agent-links/probe") && r.status === 200)!;
      expect(okReq.body).toMatchObject({ deviceId: "local", app: "dsh", executable: validExe });
      expect(scene.requests.some((r) => r.method === "POST" && r.path.endsWith("/agent-links/bind")), "位置校正不得自动绑定").toBe(false);
      await waitText(cdp, "DeepSeek Harness.exe");
      const binding = await apiCall(scene, "GET", "/agent-links/binding?sessionUid=sess-1");
      expect(binding.status).toBe(200);
      expect(binding.body.data.binding).toBeNull();
      settings.validLocation = { status: okReq.status, exe: validExe };

      // ACP CLI candidate: the submitted agy.exe must be verified against the trusted resolver
      // and echoed verbatim; a missing path or the sibling desktop program cannot pass.
      const probe200Before = scene.requests.filter((r) => r.path.includes("/agent-links/probe") && r.status === 200).length;
      const agyExe = scene.acpPlaceholderExe;
      await setField(cdp, "本机应用", "antigravity");
      await setField(cdp, "程序位置（本机）", agyExe);
      await clickText(cdp, "校验并保存位置", { exact: true });
      await waitFor(
        async () => scene.requests.filter((r) => r.path.includes("/agent-links/probe") && r.status === 200).length > probe200Before,
        15000,
        "antigravity candidate probe 200",
      );
      const agyReq = scene.requests.filter((r) => r.path.includes("/agent-links/probe") && r.status === 200).at(-1)!;
      expect(agyReq.body).toMatchObject({ deviceId: "local", app: "antigravity", executable: agyExe });
      const agyEntry = agyReq.response.data.entries.find((entry: any) => entry.app === "antigravity");
      expect(agyEntry?.scope).not.toBeNull();
      expect(agyEntry?.installed).toBe(true);
      expect(agyEntry?.executable).toBe(agyExe);
      const savedAfterAgy = JSON.parse(String(
        (scene.db.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'agent_link_selections:v1'").get() as { value_json?: string } | undefined)?.value_json ?? "{}",
      )) as { antigravity?: { installDir?: string } };
      expect(savedAfterAgy.antigravity?.installDir).toBe(realpathSync(scene.appsDir));
      expect(scene.acp.resolverCalls.map((call) => call.app)).toEqual(["antigravity"]);
      expect(scene.acp.resolverCalls.every((call) => call.command === agyExe)).toBe(true);
      expect(scene.acp.poolAcquires.at(-1)?.command).toBe(agyExe);
      await waitFor(async () => {
        const card = await evalJson<string>(cdp, "document.querySelector('[aria-label=\\'Antigravity 探测结果\\']')?.innerText || ''");
        return card.includes("agy.exe");
      }, 15000, "antigravity candidate echo displayed");
      await waitText(cdp, "本机位置已通过校验并保存");

      await auditScene(cdp, "settings-location-ok", "[data-testid='settings-root']", [
        "[data-testid='settings-root'] .w3s-title", "[data-testid='settings-root'] .w3s-sub",
        "[data-testid='settings-root'] .w3s-ok", "[data-testid='settings-root'] .w3s-btn",
      ]);
      await screenshot(cdp, "settings-location-ok.png", { fullPage: true });
      expect(await evalJson<any>(cdp, "window.__h.errors")).toEqual([]);
    } finally {
      await scene.close();
    }
  }, 240_000);
});

/* --------------------------------------------------------------------------------------------- */
/* 4. SessionForwardDialog: draft vs direct, verbatim, 409, uncertain                            */
/* --------------------------------------------------------------------------------------------- */

describe("AgentLink 浏览器验收 · 框选转发弹窗", () => {
  it("D. 草稿只走 writer；direct 逐字直传并带 agentLinkGeneration；409 报错不假成功；uncertain 锁定不重发", async () => {
    const scene = await createScene();
    const cdp = scene.cdp!;
    try {
      const forward: Record<string, any> = {};
      report.scenes.forward = forward;

      // Pre-bind sess-1 -> codex/native-A in direct mode through the real routes.
      const probe = await apiCall(scene, "POST", "/agent-links/probe", { deviceId: "local", app: "codex", sessionUid: "sess-1" });
      expect(probe.status).toBe(200);
      const scope = probe.body.data.entries.find((entry: any) => entry.app === "codex")?.scope;
      expect(scope).toBeTruthy();
      const bound = await apiCall(scene, "POST", "/agent-links/bind", {
        sessionUid: "sess-1", expectedGeneration: null, deviceId: "local", app: "codex",
        profileId: scope.profileId, workspace: scope.workspace, nativeId: "native-A", title: "外部合成目标甲",
        tier: "sidebar", mode: "direct", keepContext: true,
      });
      expect(bound.status).toBe(200);
      expect(bound.body.data.binding.generation).toBe(1);
      const sessions = await apiCall(scene, "GET", "/sessions");
      expect(sessions.status).toBe(200);
      expect(sessions.body.data).toHaveLength(2);
      expect(sessions.body.data[0].agentLink).toEqual({ app: "codex", mode: "direct", generation: 1, title: "外部合成目标甲", deviceId: "local" });
      forward.sessionsSummary = sessions.body.data.map((row: any) => ({ sessionUid: row.sessionUid, title: row.title, agentLink: row.agentLink ?? null }));

      await setViewport(cdp, 1280, 960);
      await navigate(cdp, scene.api + "/?view=forward&theme=light");
      await waitExpr(cdp, "!!document.querySelector('[data-testid=\"session-forward-dialog\"]')", "forward dialog mounted");
      // PA-P0: the dialog no longer preselects a target — explicitly pick sess-1 first.
      await waitExpr(cdp, "!!document.querySelector('[data-testid=\"session-forward-item\"][data-session-uid=\\'sess-1\\']')", "forward targets ready");
      await clickSelector(cdp, "[data-testid='session-forward-trigger']");
      await clickSelector(cdp, "[data-testid='session-forward-item'][data-session-uid='sess-1']");
      await waitExpr(cdp, "document.querySelector('[data-testid=\"session-forward-trigger\"]')?.getAttribute('data-session-uid') === 'sess-1'", "direct session selected");
      await waitText(cdp, "绑定第 1 代");
      await waitText(cdp, "直传：只发送选区原文和你填写的附言，不添加来源，也不裁剪首尾。");
      await auditScene(cdp, "forward-direct-confirm", "[data-testid='session-forward-dialog']", [
        "[data-testid='session-forward-dialog'] h2", ".sf-dialog-subtitle", ".sf-native-fwd-trigger-text",
        ".sf-native-fwd-input", "[data-testid='session-forward-agent-link'] span", ".sf-btn-primary", ".sf-btn",
      ]);
      await screenshot(cdp, "forward-direct-confirm.png");
      // Dropdown open: portal content must be readable and keep the dialog layout unbroken.
      await clickSelector(cdp, "[data-testid='session-forward-trigger']");
      await waitExpr(cdp, "!document.querySelector('[data-testid=\"session-forward-dropdown\"]')?.hasAttribute('hidden')", "dropdown open");
      await waitText(cdp, "会话 普通未绑定");
      await auditScene(cdp, "forward-dropdown-open", "[data-testid='session-forward-dialog']", [
        "[data-testid='session-forward-dialog'] h2", ".sf-native-fwd-trigger-text", ".sf-native-fwd-input",
      ]);
      await screenshot(cdp, "forward-dropdown-open.png");

      // Select the plain (unbound) session: draft button writes only the host draft writer.
      await clickSelector(cdp, "[data-testid='session-forward-item'][data-session-uid='sess-plain']");
      await waitExpr(cdp, "document.querySelector('[data-testid=\"session-forward-trigger\"]')?.getAttribute('data-session-uid') === 'sess-plain'", "plain selected");
      expect(await evalJson<number>(cdp, "document.querySelectorAll('[data-testid=\"session-forward-agent-link\"]').length")).toBe(0);
      const deliverBeforeDraft = scene.requests.filter((r) => r.path.includes("/w24-forward/deliver")).length;
      await clickText(cdp, "发送到对话框", { exact: true });
      await waitFor(async () => (await evalJson<number>(cdp, "window.__h.draftCalls.length")) === 1, 8000, "draft writer called");
      const draft = await evalJson<any>(cdp, "window.__h.draftCalls[0]");
      expect(draft.targetHostSessionId).toBe("host-plain");
      expect(draft.text).toContain("当前会话选段");
      expect(draft.text).toContain("首部空格保留");
      expect(scene.requests.filter((r) => r.path.includes("/w24-forward/deliver")).length, "草稿不得调用 deliver").toBe(deliverBeforeDraft);
      expect(scene.driverState.sends).toHaveLength(0);
      forward.draft = draft;
      await screenshot(cdp, "forward-unbound-draft.png");

      // Direct pass-through on the bound session: exact selectedText + note preserved verbatim.
      await clickSelector(cdp, "[data-testid='session-forward-trigger']");
      await waitExpr(cdp, "!document.querySelector('[data-testid=\"session-forward-dropdown\"]')?.hasAttribute('hidden')", "dropdown open again");
      await clickSelector(cdp, "[data-testid='session-forward-item'][data-session-uid='sess-1']");
      await waitText(cdp, "绑定第 1 代");
      const directInfoText = await evalJson<string>(cdp, "document.querySelector('[data-testid=\"session-forward-agent-link\"]')?.innerText || ''");
      expect(directInfoText).toContain("外部合成目标甲");
      expect(directInfoText).toContain("直传");
      expect(directInfoText).toContain("第 1 代");
      const note = "  补充说明  ";
      await setFieldByTestId(cdp, "session-forward-note", note);
      const expectedText = FORWARD_TEXT + LF + LF + note;
      const beforeDirect = scene.requests.length;
      await clickText(cdp, "直接发送", { exact: true });
      await waitFor(async () => scene.requests.some((r) => r.path.includes("/w24-forward/deliver") && r.status === 200), 15000, "direct deliver 200");
      await waitText(cdp, "已发送到目标（目标已确认处理完成）");
      const deliverReq = scene.requests.slice(beforeDirect).find((r) => r.path.includes("/w24-forward/deliver"))!;
      expect(deliverReq.body.kind).toBe("to_session");
      expect(deliverReq.body.targetSessionUid).toBe("sess-1");
      expect(deliverReq.body.text).toBe(expectedText);
      expect(deliverReq.body.agentLinkGeneration).toBe(1);
      expect(deliverReq.body.agentLinkMode).toBe("direct");
      expect(deliverReq.body.immediateSend).toBe(true);
      expect(typeof deliverReq.body.requestId).toBe("string");
      expect(scene.prompts, "direct 不得走 promptSession").toHaveLength(0);
      expect(scene.driverState.sends).toHaveLength(1);
      expect(scene.driverState.sends[0]!.text).toBe(expectedText);
      expect(scene.driverState.sends[0]!.text.startsWith("  首部空格保留")).toBe(true);
      expect(scene.driverState.sends[0]!.text.endsWith("  ")).toBe(true);
      expect(scene.driverState.creates).toHaveLength(0);
      const disabledAfterSend = await evalJson<boolean>(cdp, "document.querySelector('[data-testid=\"session-forward-send\"]').disabled && document.querySelector('[data-testid=\"session-forward-draft\"]').disabled");
      expect(disabledAfterSend).toBe(true);
      forward.direct = { body: deliverReq.body, status: deliverReq.response.data.status };
      await auditScene(cdp, "forward-direct-success", "[data-testid='session-forward-dialog']", [
        "[data-testid='session-forward-dialog'] h2", "[data-testid='session-forward-success']", ".sf-btn-primary", ".sf-btn",
      ]);
      await screenshot(cdp, "forward-direct-success.png");

      // 409 generation mismatch: server moves ahead between confirmation and delivery.
      await navigate(cdp, scene.api + "/?view=forward&theme=light");
      await waitExpr(cdp, "!!document.querySelector('[data-testid=\"session-forward-dialog\"]')", "forward dialog mounted for 409");
      await waitExpr(cdp, "!!document.querySelector('[data-testid=\"session-forward-item\"][data-session-uid=\\'sess-1\\']')", "forward targets ready for 409");
      await clickSelector(cdp, "[data-testid='session-forward-trigger']");
      await clickSelector(cdp, "[data-testid='session-forward-item'][data-session-uid='sess-1']");
      await waitText(cdp, "绑定第 1 代");
      await controlCall(scene, { action: "bump-before-forward" });
      const sendsBefore409 = scene.driverState.sends.length;
      const before409 = scene.requests.length;
      await clickText(cdp, "直接发送", { exact: true });
      await waitFor(async () => scene.requests.some((r) => r.path.includes("/w24-forward/deliver") && r.status === 409), 15000, "409 deliver");
      await waitText(cdp, "目标绑定已更新或已换绑，未发送，请重新确认");
      const conflict = scene.requests.slice(before409).find((r) => r.path.includes("/w24-forward/deliver"))!;
      expect(conflict.status).toBe(409);
      expect(conflict.response.error.code).toBe("AGENT_LINK_GENERATION_MISMATCH");
      expect(conflict.body.agentLinkGeneration).toBe(1);
      expect(scene.driverState.sends.length, "409 不得改投").toBe(sendsBefore409);
      expect(scene.driverState.creates).toHaveLength(0);
      expect(await evalJson<number>(cdp, "document.querySelectorAll('[data-testid=\"session-forward-success\"]').length"), "409 不得显示成功").toBe(0);
      forward.conflict = { status: conflict.status, error: conflict.response.error, body: conflict.body };
      await auditScene(cdp, "forward-409", "[data-testid='session-forward-dialog']", [
        "[data-testid='session-forward-dialog'] h2", "[data-testid='session-forward-error']", ".sf-btn", ".sf-btn-primary",
      ]);
      await screenshot(cdp, "forward-409.png");

      // Uncertain outcome: real ForwardService receipt uncertain -> honest wording + locked buttons.
      await navigate(cdp, scene.api + "/?view=forward&theme=light");
      await waitExpr(cdp, "!!document.querySelector('[data-testid=\"session-forward-dialog\"]')", "forward dialog mounted for uncertain");
      await waitExpr(cdp, "!!document.querySelector('[data-testid=\"session-forward-item\"][data-session-uid=\\'sess-1\\']')", "forward targets ready for uncertain");
      await clickSelector(cdp, "[data-testid='session-forward-trigger']");
      await clickSelector(cdp, "[data-testid='session-forward-item'][data-session-uid='sess-1']");
      await waitText(cdp, "绑定第 2 代");
      await controlCall(scene, { action: "send-mode", mode: "uncertain" });
      const sendsBeforeUncertain = scene.driverState.sends.length;
      await setFieldByTestId(cdp, "session-forward-note", "结果不明场景");
      await clickText(cdp, "直接发送", { exact: true });
      await waitFor(async () => (await evalJson<boolean>(cdp, "!!document.querySelector('[data-testid=\"session-forward-uncertain\"]')")) === true, 15000, "uncertain message");
      const uncertainText = await evalJson<string>(cdp, "document.querySelector('[data-testid=\"session-forward-uncertain\"]').innerText");
      expect(uncertainText).toContain("未自动重试");
      expect(uncertainText).not.toMatch(/成功|已读/);
      expect(await evalJson<number>(cdp, "document.querySelectorAll('[data-testid=\"session-forward-success\"]').length")).toBe(0);
      expect(await evalJson<boolean>(cdp, "document.querySelector('[data-testid=\"session-forward-send\"]').disabled && document.querySelector('[data-testid=\"session-forward-draft\"]').disabled")).toBe(true);
      expect(scene.driverState.sends.length).toBe(sendsBeforeUncertain + 1);
      expect(scene.prompts).toHaveLength(0);
      // Clicking the locked button must not produce another send request.
      const beforeLockedClick = scene.requests.length;
      await evalJson(cdp, "document.querySelector('[data-testid=\"session-forward-send\"]').click()");
      await sleep(400);
      expect(scene.requests.length).toBe(beforeLockedClick);
      forward.uncertain = { message: uncertainText };
      await auditScene(cdp, "forward-uncertain", "[data-testid='session-forward-dialog']", [
        "[data-testid='session-forward-dialog'] h2", "[data-testid='session-forward-uncertain']", ".sf-btn", ".sf-btn-primary",
      ]);
      await screenshot(cdp, "forward-uncertain.png");

      // Plain unbound session: legacy w24-forward flow goes through real ForwardService.promptSession.
      await navigate(cdp, scene.api + "/?view=forward&theme=light");
      await waitExpr(cdp, "!!document.querySelector('[data-testid=\"session-forward-dialog\"]')", "forward dialog mounted for plain");
      await waitExpr(cdp, "!!document.querySelector('[data-testid=\"session-forward-item\"][data-session-uid=\\'sess-plain\\']')", "forward targets ready for plain");
      await clickSelector(cdp, "[data-testid='session-forward-trigger']");
      await waitExpr(cdp, "!document.querySelector('[data-testid=\"session-forward-dropdown\"]')?.hasAttribute('hidden')", "dropdown open for plain");
      await clickSelector(cdp, "[data-testid='session-forward-item'][data-session-uid='sess-plain']");
      await waitExpr(cdp, "document.querySelector('[data-testid=\"session-forward-trigger\"]')?.getAttribute('data-session-uid') === 'sess-plain'", "plain selected again");
      const beforeLegacy = scene.requests.length;
      await clickText(cdp, "直接发送", { exact: true });
      await waitFor(async () => scene.prompts.length === 1, 15000, "legacy promptSession invoked");
      await waitText(cdp, "已发送到目标会话");
      const legacyReq = scene.requests.slice(beforeLegacy).find((r) => r.path.includes("/w24-forward/deliver"))!;
      expect(legacyReq.status).toBe(200);
      expect(legacyReq.body.targetSessionUid).toBe("sess-plain");
      expect(legacyReq.body.agentLinkGeneration).toBeUndefined();
      expect(scene.prompts[0]!.sessionUid).toBe("sess-plain");
      expect(scene.prompts[0]!.text).toContain("首部空格保留");
      expect(scene.prompts[0]!.text).toContain("当前会话选段");
      forward.legacy = { body: legacyReq.body, prompt: scene.prompts[0], receiptStatus: legacyReq.response.data.status };

      // Non-owner direct deliver is rejected before touching the service.
      const denied = await apiCall(scene, "POST", "/w24-forward/deliver", { ...legacyReq.body, requestId: "fwd-denied-1" }, false);
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe("OWNER_REQUIRED");
      forward.nonOwner = denied.status;
      expect(await evalJson<any>(cdp, "window.__h.errors")).toEqual([]);
    } finally {
      await scene.close();
    }
  }, 240_000);
});

/* --------------------------------------------------------------------------------------------- */
/* 5. Basic mode (ProjectFollowPage -> BindSessions / QuickSessionDialog / advanced AgentLinkPanel) */
/* --------------------------------------------------------------------------------------------- */

describe("AgentLink 浏览器验收 · 基本模式与高级模式入口", () => {
  it("C. 多选两会话确认前零写入、确认后绑定+备注；查不到名称进入新建且确认前零创建；部分失败 warnings 不重复提交；高级模式真实面板不触发表单 submit", async () => {
    // C1: binding panel inside the real ProjectFollowPage (project with no sessions -> BindSessions).
    const scene = await createScene();
    const cdp = scene.cdp!;
    try {
      const basic: Record<string, any> = {};
      report.scenes.basic = basic;
      await setViewport(cdp, 1280, 1000);
      await navigate(cdp, scene.api + "/?view=project&sessions=0&theme=light");
      await waitExpr(cdp, "!!document.querySelector('.pf-root')", "ProjectFollowPage mounted");
      await clickText(cdp, "项目会话", { exact: true });
      await waitText(cdp, "已有甲");
      await waitText(cdp, "已有乙");
      expect(scene.requests.filter((r) => r.method === "POST"), "基本模式初始不得写").toHaveLength(0);
      await clickCheckboxByLabelText(cdp, "已有甲");
      await clickCheckboxByLabelText(cdp, "已有乙");
      await setField(cdp, "执行模型（可选）", "对话一号");
      await setField(cdp, "给智能体的备注", "绑定后备注");
      expect(scene.requests.filter((r) => r.method === "POST"), "点击确认前零 POST").toHaveLength(0);
      expect(await evalJson<number>(cdp, "window.__h.basic.bindCalls.length")).toBe(0);
      await auditScene(cdp, "basic-bind-sessions", ".pf-root", [".pf-hint", ".pf-crew h2", ".pf-sheet label", ".sf-btn-primary"]);
      await screenshot(cdp, "basic-bind-sessions.png", { fullPage: true });

      await clickText(cdp, "绑定所选会话", { exact: true });
      await waitFor(async () => (await evalJson<number>(cdp, "window.__h.basic.bindCalls.length")) === 1, 10000, "bindProjectSessions once");
      const bindCall = await evalJson<any>(cdp, "window.__h.basic.bindCalls[0]");
      expect(bindCall.projectId).toBe("p");
      expect(bindCall.body).toMatchObject({ hostSessionIds: ["h1", "h2"], executorModel: "对话一号" });
      expect(bindCall.body.botId).toBeUndefined();
      await waitFor(async () => scene.requests.filter((r) => r.method === "POST" && r.path === "/superfish/api/n1/rail/notes").length === 2, 10000, "two notes POSTs");
      const noteBodies = scene.requests.filter((r) => r.method === "POST" && r.path === "/superfish/api/n1/rail/notes").map((r) => r.body);
      expect(noteBodies).toEqual([
        { sessionUid: "u1", title: "给智能体的备注", body: "绑定后备注", shareWithBot: true, syncToLibrary: false },
        { sessionUid: "u2", title: "给智能体的备注", body: "绑定后备注", shareWithBot: true, syncToLibrary: false },
      ]);
      basic.bind = { call: bindCall, notes: noteBodies };

      // Re-open the binding panel after the previous run() cleared busy; waiting for the enabled button avoids the race where the server records the second notes POST before the browser finishes its response handling.
      await waitButtonEnabled(cdp, "绑定会话", { exact: true });
      await clickText(cdp, "绑定会话", { exact: true });
      await waitExpr(cdp, "!!document.querySelector('input[aria-label=\"搜索可绑定会话\"]')", "binding search visible again");
      await setField(cdp, "搜索可绑定会话", "全新的会话");
      await waitText(cdp, "用「全新的会话」新建并绑定会话");
      const quickPostsBefore = scene.requests.filter((r) => r.method === "POST" && r.path.includes("quick-create")).length;
      await clickText(cdp, "用「全新的会话」新建并绑定会话", { exact: false });
      await waitText(cdp, "一步新建并绑定项目会话");
      expect(await evalJson<string>(cdp, "document.querySelector('input[aria-label=\"会话名称\"]')?.value")).toBe("全新的会话");
      expect(scene.requests.filter((r) => r.method === "POST" && r.path.includes("quick-create")).length, "打开新建对话框不得创建").toBe(quickPostsBefore);
      await setField(cdp, "给智能体的备注", "新会话备注");
      await setField(cdp, "初始任务", "开始工作");
      // Model remains the default option; workspace remains empty (follow project default); partner remains empty (default).
      expect(await evalJson<string>(cdp, "document.querySelector('select[aria-label=\"模型预设\"]')?.value")).toBe("");
      expect(await evalJson<string>(cdp, "document.querySelector('input[aria-label=\"工作区\"]')?.value")).toBe("");
      expect(await evalJson<string>(cdp, "document.querySelector('select[aria-label=\"伙伴 BOT\"]')?.value")).toBe("");
      await auditScene(cdp, "basic-quick-before-confirm", ".pf-quick", [".pf-quick h2", ".pf-quick .pf-hint", ".pf-quick label", ".pf-quick .sf-btn-primary"]);
      await clickText(cdp, "一键建会话", { exact: true });
      await waitFor(async () => scene.requests.some((r) => r.method === "POST" && r.path.includes("/session-quick-create") && r.status === 200), 15000, "quick-create POST 200");
      await waitText(cdp, "会话已创建：全新的会话");
      await waitText(cdp, "会话已创建，但给智能体的备注未保存（合成写入失败）。");
      await waitText(cdp, "初始任务已入队，但模型预设未确认（合成写入失败）。");
      const quickReq = scene.requests.find((r) => r.method === "POST" && r.path.includes("/session-quick-create"))!;
      expect(quickReq.body).toMatchObject({
        title: "全新的会话", role: "worker", streamId: null, cwd: null, initialPrompt: "开始工作", note: "新会话备注",
      });
      expect(quickReq.body).not.toHaveProperty("botId");
      expect(quickReq.body).not.toHaveProperty("model");
      expect(quickReq.body.note).not.toBe("初始任务");
      const blocked = await evalJson<{ disabled: boolean; text: string }>(cdp, "(() => { const b=[...document.querySelectorAll('button')].find((e)=>(e.innerText||'').includes('已创建，请勿重复提交')); return b ? { disabled: b.disabled, text: b.innerText.trim() } : { disabled: false, text: '' }; })()");
      expect(blocked.disabled).toBe(true);
      expect(blocked.text).toContain("已创建，请勿重复提交");
      const quickCount = scene.requests.filter((r) => r.method === "POST" && r.path.includes("quick-create")).length;
      await evalJson(cdp, "(() => { const b=[...document.querySelectorAll('button')].find((e)=>(e.innerText||'').includes('已创建，请勿重复提交')); b && b.click(); return true; })()");
      await sleep(400);
      expect(scene.requests.filter((r) => r.method === "POST" && r.path.includes("quick-create")).length, "不可重复提交").toBe(quickCount);
      basic.quick = { body: quickReq.body, blockedButton: blocked };
      await evalJson(cdp, "(() => { const body = document.querySelector('.pf-quick .sf-dialog-body'); if (body) body.scrollTop = body.scrollHeight; return true; })()");
      await sleep(200);
      await auditScene(cdp, "quick-partial-warning", ".pf-quick", [".pf-quick h2", ".pf-quick .qs-warn p", ".pf-quick .qs-ok p", ".pf-quick .qs-hint", ".pf-quick .sf-btn-primary"]);
      await screenshot(cdp, "quick-partial-warning.png", { fullPage: true });
      expect(await evalJson<any>(cdp, "window.__h.errors")).toEqual([]);
    } finally {
      await scene.close();
    }

    // C2: advanced-mode entry inside the real ProjectFollowPage's SessionEditor.
    const scene2 = await createScene();
    const cdp2 = scene2.cdp!;
    try {
      await setViewport(cdp2, 1280, 1000);
      await navigate(cdp2, scene2.api + "/?view=project&sessions=1&theme=light");
      await waitExpr(cdp2, "!!document.querySelector('.pf-root')", "ProjectFollowPage mounted (advanced)");
      await clickText(cdp2, "项目会话", { exact: true });
      await waitText(cdp2, "高级模式");
      await waitExpr(cdp2, "!document.querySelector('.sfal-panel')", "panel not mounted before toggle");
      await clickText(cdp2, "高级模式", { exact: true });
      await waitExpr(cdp2, "!!document.querySelector('[data-testid=\"agent-link-advanced\"] .sfal-panel')", "real AgentLinkPanel mounted in advanced mode");
      const placement = await evalJson<{ inForm: boolean; inRegion: boolean }>(cdp2, `(() => {
        const region = document.querySelector('[aria-label="高级模式"]');
        const panel = document.querySelector('[data-testid="agent-link-advanced"] .sfal-panel');
        return { inForm: !!(region && region.closest('form')), inRegion: !!(region && panel && region.contains(panel)) };
      })()`);
      expect(placement.inForm).toBe(false);
      expect(placement.inRegion).toBe(true);
      await waitText(cdp2, "当前为本机本体");
      await waitText(cdp2, "选择接续目标");
      await evalJson(cdp2, "(() => { const el = document.querySelector('[data-testid=\"agent-link-advanced\"] .sfal-panel'); if (el) el.scrollIntoView({ block: 'start' }); return true; })()");
      await sleep(250);
      await auditScene(cdp2, "basic-advanced-panel", ".pf-root", [".pf-root h2", ".sfal-panel h3", ".sfal-panel .sfal-hint", ".sf-btn-primary"]);
      await screenshot(cdp2, "basic-advanced-panel.png", { fullPage: true });
      // Clicking a panel button / pressing Enter in a panel input must not submit any surrounding form.
      const submitBefore = await evalJson<number>(cdp2, "window.__h.submitEvents.length");
      await evalJson(cdp2, "(() => { const b=[...document.querySelectorAll('.sfal-panel button')].find((e)=>(e.innerText||'').trim()==='刷新绑定'); b.click(); return true; })()");
      await waitFor(async () => scene2.requests.some((r) => r.path.includes("/agent-links/binding") && r.status === 200), 10000, "advanced panel refresh binding");
      await sleep(300);
      expect(await evalJson<number>(cdp2, "window.__h.submitEvents.length"), "面板按钮不得触发表单 submit").toBe(submitBefore);
      const advancedPanel = await evalJson<boolean>(cdp2, "!!document.querySelector('[data-testid=\"agent-link-advanced\"] .sfal-panel')");
      expect(advancedPanel).toBe(true);
      report.scenes.basicAdvanced = { placement, submitEvents: submitBefore };
      expect(await evalJson<any>(cdp2, "window.__h.errors")).toEqual([]);
    } finally {
      await scene2.close();
    }
  }, 240_000);
});
