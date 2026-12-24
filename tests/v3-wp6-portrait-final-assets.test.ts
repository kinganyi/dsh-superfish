// @vitest-environment jsdom
/**
 * WP6 final art assets integration suite (`v3-wp6-portrait-final-assets.test.ts`).
 *
 * Covers:
 * - `FINAL_PORTRAIT_ALLOWED_ASSETS` whitelist integrity, uniform owner-created sourceType,
 *   absence of license-review patch fields, and sha256 match against real files on disk;
 * - `<SelfPortrait>` fallback from non-calm moods to `full:calm` / `chibi:calm` final WebP URLs;
 * - `<OnboardingWizard illustrationUrl>` optional step-1 illustration (single `<h1>` preserved);
 * - real `handleSampleV3Request` `/v3/final-assets/*` streaming route (200 / 404 / 405 / HEAD)
 *   and `/v3/home/portrait-manifest` returning only the two calm final portrait keys;
 * - `<SamplePreviewWorkbench>` mounting final URLs, finalized copy and no auto-POST before click.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelfPortrait } from "../src/client/agent/home/portrait/SelfPortrait.tsx";
import { OnboardingWizard } from "../src/client/onboarding/OnboardingWizard.tsx";
import { SamplePreviewWorkbench } from "../src/client/sample-preview/SamplePreviewWorkbench.tsx";
import { handleSampleV3Request, type SampleV3Runtime } from "../src/host/routes/sample-v3-dispatch.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";
import {
  FINAL_HOME_BG_URL,
  FINAL_LOGO_URL,
  FINAL_ONBOARDING_ILLUSTRATION_URL,
  FINAL_PORTRAIT_ALLOWED_ASSETS,
  FINAL_PORTRAIT_ASSET_MAP,
  findAllowedFinalAsset,
} from "../src/client/agent/home/portrait/assets/manifest.ts";

const sha256Hex = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

const EXPECTED_FILES = [
  "m1-full-calm.webp",
  "m1-chibi-calm.webp",
  "m3-home-bg.webp",
  "m4-onboarding.webp",
  "logo-golden-whale.svg",
] as const;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("final portrait asset whitelist & provenance", () => {
  it("lists exactly the 5 published files, all owner-created, with no review patch fields or traversal names", () => {
    expect(FINAL_PORTRAIT_ALLOWED_ASSETS.map((e) => e.file).sort()).toEqual([...EXPECTED_FILES].sort());
    for (const entry of FINAL_PORTRAIT_ALLOWED_ASSETS) {
      expect(entry.sourceType).toBe("owner-created");
      expect(Object.prototype.hasOwnProperty.call(entry, "redistributionReviewRequired")).toBe(false);
      expect(entry.file).not.toContain("..");
      expect(entry.file).not.toContain("/");
      expect(entry.file).not.toContain("\\");
      expect(entry.width).toBeGreaterThan(0);
      expect(entry.height).toBeGreaterThan(0);
    }
    const kinds = FINAL_PORTRAIT_ALLOWED_ASSETS.map((e) => e.kind).sort();
    expect(kinds).toEqual([
      "home-background",
      "logo",
      "onboarding-illustration",
      "portrait",
      "portrait",
    ]);
    const full = findAllowedFinalAsset("m1-full-calm.webp");
    expect(full).toBeDefined();
    expect(full?.pose).toBe("full");
    expect(full?.mood).toBe("calm");
  });

  it("findAllowedFinalAsset rejects unknown names, traversal and path separators", () => {
    expect(findAllowedFinalAsset("m1-chibi-calm.webp")?.file).toBe("m1-chibi-calm.webp");
    expect(findAllowedFinalAsset("logo-golden-whale.png")).toBeUndefined();
    expect(findAllowedFinalAsset("manifest.ts")).toBeUndefined();
    expect(findAllowedFinalAsset("not-whitelisted.webp")).toBeUndefined();
    expect(findAllowedFinalAsset("")).toBeUndefined();
    expect(findAllowedFinalAsset("../m1-full-calm.webp")).toBeUndefined();
    expect(findAllowedFinalAsset("..%2Fm1-full-calm.webp")).toBeUndefined();
    expect(findAllowedFinalAsset("/m1-full-calm.webp")).toBeUndefined();
    expect(findAllowedFinalAsset("sub/m1-full-calm.webp")).toBeUndefined();
    expect(findAllowedFinalAsset("..\\m1-full-calm.webp")).toBeUndefined();
  });

  it("every whitelisted file exists non-empty on disk and matches its recorded sha256", () => {
    for (const entry of FINAL_PORTRAIT_ALLOWED_ASSETS) {
      const filePath = resolve(
        dirname(fileURLToPath(import.meta.url)),
        "..",
        "src",
        "client",
        "agent",
        "home",
        "portrait",
        "assets",
        entry.file,
      );
      expect(existsSync(filePath), entry.file).toBe(true);
      expect(statSync(filePath).size, entry.file).toBeGreaterThan(0);
      const buf = readFileSync(filePath);
      expect(sha256Hex(buf), `${entry.file} sha256`).toBe(entry.sha256);
      if (entry.file.endsWith(".webp")) {
        expect(buf.subarray(0, 4).toString("ascii")).toBe("RIFF");
        expect(buf.subarray(8, 12).toString("ascii")).toBe("WEBP");
        expect(entry.masterSha256).toMatch(/^[0-9a-f]{64}$/);
      } else {
        expect(buf.subarray(0, 4).toString("utf8")).toContain("<svg");
        expect(entry.sha256).toBe(entry.masterSha256);
      }
    }
  });

  it("FINAL_PORTRAIT_ASSET_MAP maps only portrait calm keys and never mixes in logo or background", () => {
    expect(Object.keys(FINAL_PORTRAIT_ASSET_MAP).sort()).toEqual(["chibi:calm", "full:calm"]);
    expect(FINAL_PORTRAIT_ASSET_MAP["full:calm"]).toBe("/superfish/api/v3/final-assets/m1-full-calm.webp");
    expect(FINAL_PORTRAIT_ASSET_MAP["chibi:calm"]).toBe("/superfish/api/v3/final-assets/m1-chibi-calm.webp");
    expect(FINAL_HOME_BG_URL).toBe("/superfish/api/v3/final-assets/m3-home-bg.webp");
    expect(FINAL_ONBOARDING_ILLUSTRATION_URL).toBe("/superfish/api/v3/final-assets/m4-onboarding.webp");
    expect(FINAL_LOGO_URL).toBe("/superfish/api/v3/final-assets/logo-golden-whale.svg");
  });
});

describe("<SelfPortrait> with FINAL_PORTRAIT_ASSET_MAP", () => {
  it("falls back from full/happy to full:calm final WebP URL (asset source, not placeholder)", () => {
    const view = render(createElement(SelfPortrait, { assetMap: FINAL_PORTRAIT_ASSET_MAP, pose: "full", mood: "happy" }));
    const root = within(view.container).getByTestId("self-portrait");
    expect(root.getAttribute("data-portrait-source")).toBe("asset");
    expect(root.getAttribute("data-portrait-source")).not.toBe("placeholder");
    expect(root.getAttribute("data-asset-key")).toBe("full:calm");
    const img = within(view.container).getByAltText("超级肥鱼立绘");
    expect(img.getAttribute("src")).toBe("/superfish/api/v3/final-assets/m1-full-calm.webp");
  });

  it("falls back bust/proud to full:calm and chibi/thinking to chibi:calm", () => {
    const b = render(createElement(SelfPortrait, { assetMap: FINAL_PORTRAIT_ASSET_MAP, pose: "bust", mood: "proud" }));
    expect(within(b.container).getByAltText("超级肥鱼立绘").getAttribute("src")).toBe(FINAL_PORTRAIT_ASSET_MAP["full:calm"]);
    b.unmount();
    const c = render(createElement(SelfPortrait, { assetMap: FINAL_PORTRAIT_ASSET_MAP, pose: "chibi", mood: "thinking" }));
    expect(within(c.container).getByAltText("超级肥鱼立绘").getAttribute("src")).toBe(FINAL_PORTRAIT_ASSET_MAP["chibi:calm"]);
    c.unmount();
  });

  it("loads the live portrait-manifest endpoint and renders the final full:calm URL", async () => {
    const manifestUrl = "/superfish/api/v3/home/portrait-manifest?case=final-assets-test";
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          assets: [
            { key: "full:calm", url: FINAL_PORTRAIT_ASSET_MAP["full:calm"], sourceType: "owner-created", alt: "超级肥鱼正比立绘（定稿）" },
            { key: "chibi:calm", url: FINAL_PORTRAIT_ASSET_MAP["chibi:calm"], sourceType: "owner-created", alt: "超级肥鱼Q版立绘（定稿）" },
          ],
        },
        error: null,
      }),
    })));
    const view = render(createElement(SelfPortrait, { manifestUrl, pose: "full", mood: "happy" }));
    await waitFor(() => {
      expect(within(view.container).getByAltText("超级肥鱼立绘").getAttribute("src")).toBe(FINAL_PORTRAIT_ASSET_MAP["full:calm"]);
    });
    expect(within(view.container).getByTestId("self-portrait").getAttribute("data-portrait-source")).toBe("asset");
  });
});

describe("<OnboardingWizard illustrationUrl>", () => {
  it("renders the step-1 illustration when illustrationUrl is passed and keeps exactly one h1", () => {
    const view = render(createElement(OnboardingWizard, { illustrationUrl: FINAL_ONBOARDING_ILLUSTRATION_URL }));
    const img = screen.getByAltText("新用户冷启动引导插图");
    expect(img.getAttribute("src")).toBe(FINAL_ONBOARDING_ILLUSTRATION_URL);
    expect(img.getAttribute("width")).toBe("96");
    expect(img.getAttribute("height")).toBe("96");
    expect(view.container.querySelectorAll("h1").length).toBe(1);
  });

  it("renders no illustration image when illustrationUrl is omitted or empty", () => {
    const a = render(createElement(OnboardingWizard));
    expect(a.container.querySelector('img[alt="新用户冷启动引导插图"]')).toBeNull();
    expect(a.container.querySelectorAll("h1").length).toBe(1);
    a.unmount();
    const b = render(createElement(OnboardingWizard, { illustrationUrl: "" }));
    expect(b.container.querySelector('img[alt="新用户冷启动引导插图"]')).toBeNull();
    expect(b.container.querySelectorAll("h1").length).toBe(1);
  });
});

interface MockCaptured {
  readonly status: number;
  readonly headers: Record<string, unknown>;
  readonly body: () => Buffer;
}

function makeMockRouteContext(method: string, subpath: string): { rctx: RouteContext; captured: MockCaptured } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  const state = { status: 0, headers: {} as Record<string, unknown> };
  stream.on("data", (c: Buffer | string) => chunks.push(Buffer.from(c)));
  const res = stream as unknown as RouteContext["res"];
  (res as unknown as { writeHead: (code: number, headers?: Record<string, unknown>) => unknown }).writeHead = (
    code: number,
    headers?: Record<string, unknown>,
  ) => {
    state.status = code;
    if (headers) for (const [k, v] of Object.entries(headers)) state.headers[k.toLowerCase()] = v;
    return res;
  };
  const rctx = {
    req: { method, url: `/superfish/api${subpath}`, headers: {} },
    res,
    peer: undefined,
    method,
    subpath,
    seg: subpath.split("/").filter((s) => s.length > 0),
    sp: new URLSearchParams(),
    isOwner: true,
    sendJson: (statusCode: number, ok: boolean, data: unknown, error: { code: string; message: string } | null) => {
      state.status = statusCode;
      state.headers["content-type"] = "application/json";
      stream.end(JSON.stringify({ ok, data, error }));
    },
  } as unknown as RouteContext;
  return {
    rctx,
    captured: {
      get status() { return state.status; },
      get headers() { return state.headers; },
      body: () => Buffer.concat(chunks),
    },
  };
}

async function callFinalRoute(method: string, subpath: string): Promise<{ handled: boolean; captured: MockCaptured }> {
  const { rctx, captured } = makeMockRouteContext(method, subpath);
  const handled = await handleSampleV3Request({} as SampleV3Runtime, rctx);
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { handled, captured };
}

describe("GET /superfish/api/v3/final-assets/<file> whitelist route", () => {
  it("serves every whitelisted asset with exact bytes, content-type and cache header", async () => {
    for (const entry of FINAL_PORTRAIT_ALLOWED_ASSETS) {
      const { handled, captured } = await callFinalRoute("GET", `/v3/final-assets/${entry.file}`);
      expect(handled, entry.file).toBe(true);
      expect(captured.status, entry.file).toBe(200);
      const expectedType = entry.file.endsWith(".svg") ? "image/svg+xml" : "image/webp";
      expect(captured.headers["content-type"], entry.file).toBe(expectedType);
      expect(captured.headers["cache-control"], entry.file).toBe("public, max-age=300");
      expect(Number(captured.headers["content-length"]), entry.file).toBeGreaterThan(0);
      expect(sha256Hex(captured.body()), entry.file).toBe(entry.sha256);
    }
  });

  it("supports HEAD with content-length and empty body", async () => {
    const { captured } = await callFinalRoute("HEAD", "/v3/final-assets/m1-full-calm.webp");
    expect(captured.status).toBe(200);
    expect(captured.headers["content-type"]).toBe("image/webp");
    expect(Number(captured.headers["content-length"])).toBeGreaterThan(0);
    expect(captured.body().length).toBe(0);
  });

  it("rejects non-whitelisted names and path traversal with 404 and non-GET on whitelisted with 405", async () => {
    const badPaths = [
      "/v3/final-assets/not-whitelisted.webp",
      "/v3/final-assets/logo-golden-whale.png",
      "/v3/final-assets/manifest.ts",
      "/v3/final-assets/../secret.txt",
      "/v3/final-assets/..%2Fsecret.txt",
      "/v3/final-assets/sub/m1-full-calm.webp",
      "/v3/final-assets",
    ];
    for (const p of badPaths) {
      const { handled, captured } = await callFinalRoute("GET", p);
      expect(handled, p).toBe(true);
      expect(captured.status, p).toBe(404);
      const json = JSON.parse(captured.body().toString("utf8")) as { ok: boolean; error: { code: string } };
      expect(json.ok, p).toBe(false);
      expect(json.error.code, p).toBe("FINAL_ASSET_NOT_FOUND");
    }
    const post = await callFinalRoute("POST", "/v3/final-assets/m1-full-calm.webp");
    expect(post.captured.status).toBe(405);
  });

  it("serves /v3/home/portrait-manifest with exactly the two final calm portrait entries", async () => {
    const { handled, captured } = await callFinalRoute("GET", "/v3/home/portrait-manifest");
    expect(handled).toBe(true);
    expect(captured.status).toBe(200);
    const json = JSON.parse(captured.body().toString("utf8")) as {
      ok: boolean;
      data: { assets: Array<{ key: string; url: string; sourceType: string; alt: string }> };
    };
    expect(json.ok).toBe(true);
    expect(json.data.assets).toHaveLength(2);
    expect(json.data.assets.map((a) => a.key).sort()).toEqual(["chibi:calm", "full:calm"]);
    expect(json.data.assets.find((a) => a.key === "full:calm")).toEqual({
      key: "full:calm",
      url: "/superfish/api/v3/final-assets/m1-full-calm.webp",
      sourceType: "owner-created",
      alt: "超级肥鱼正比立绘（定稿）",
    });
    expect(json.data.assets.find((a) => a.key === "chibi:calm")).toEqual({
      key: "chibi:calm",
      url: "/superfish/api/v3/final-assets/m1-chibi-calm.webp",
      sourceType: "owner-created",
      alt: "超级肥鱼Q版立绘（定稿）",
    });
  });
});

describe("<SamplePreviewWorkbench> final art integration", () => {
  it("uses final URLs in home/topbar/onboarding and never auto-posts feedback before user click", async () => {
    const feedbackPosts: string[] = [];
    const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const respond = (data: unknown) => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, data, error: null }),
        text: async () => JSON.stringify({ ok: true, data, error: null }),
      } as unknown as Response);
      if (url.includes("/preview-feedback")) {
        if (method === "POST") {
          feedbackPosts.push(String(init?.body ?? ""));
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
          return respond({ saved: true, feedback: { [body.choiceKey]: body.optionValue } });
        }
        return respond({});
      }
      if (url.includes("/home/inbox")) return respond({ items: [] });
      if (url.includes("/home/overview")) {
        return respond({
          personaVersion: "v3",
          onlineLabel: "在线",
          capabilitySummary: { mounted: 3, needConfirm: 1 },
          bodies: [],
          greeting: "我是超级肥鱼。今天想先看成果，还是跟我聊聊？",
          inboxCounts: { artifact: 0, grant: 0, memory: 0, question: 0 },
          pinnedProjects: [],
          portraitAssetMap: {},
        });
      }
      return respond({});
    });
    vi.stubGlobal("fetch", mock);

    render(createElement(SamplePreviewWorkbench));
    expect(screen.getByText("立绘与插图已定稿")).toBeTruthy();
    expect(screen.queryByText("立绘与插图初稿预览（未定稿）")).toBeNull();
    expect(screen.getByTestId("home-hero-bg").getAttribute("src")).toBe(FINAL_HOME_BG_URL);
    const logoImg = screen.getByTestId("sample-preview-workbench").querySelector("header img");
    expect(logoImg?.getAttribute("src")).toBe(FINAL_LOGO_URL);
    const heroOverlay = screen.getByTestId("home-hero-portrait-overlay");
    expect(within(heroOverlay).getByAltText("超级肥鱼立绘").getAttribute("src")).toBe(FINAL_PORTRAIT_ASSET_MAP["full:calm"]);

    fireEvent.click(screen.getByTestId("workbench-tab-onboarding"));
    await waitFor(() => expect(screen.getByTestId("art-feedback-card")).toBeTruthy());
    const card = screen.getByTestId("art-feedback-card");
    expect(within(card).getByText("美术定稿确认与偏好回看")).toBeTruthy();
    expect(within(card).getByText("① 正比立绘定稿确认：日常就用这张开心主立绘")).toBeTruthy();
    expect(within(card).getByText("已定稿 · 透明抠底版")).toBeTruthy();
    expect(within(card).getByText("备选未选 · 底部羽化版")).toBeTruthy();
    expect(within(card).getByAltText("M4 冷启动插图 · 已定稿 · 透明抠底版").getAttribute("src")).toBe(FINAL_ONBOARDING_ILLUSTRATION_URL);
    expect(within(card).getByAltText("M4 冷启动插图 · 备选未选 · 底部羽化版").getAttribute("src")).toBe(
      "/superfish/api/v3/preview-assets/m4-onboarding-fade.png",
    );
    expect(screen.getByAltText("新用户冷启动引导插图").getAttribute("src")).toBe(FINAL_ONBOARDING_ILLUSTRATION_URL);

    expect(screen.getByTestId("feedback-portrait-calm").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("feedback-portrait-happy").getAttribute("aria-pressed")).toBe("false");
    expect(feedbackPosts.length).toBe(0);

    fireEvent.click(screen.getByTestId("feedback-portrait-calm"));
    await waitFor(() => expect(feedbackPosts.length).toBe(1));
    await waitFor(() => expect(screen.getByTestId("feedback-portrait-calm").getAttribute("aria-pressed")).toBe("true"));
  });
});
