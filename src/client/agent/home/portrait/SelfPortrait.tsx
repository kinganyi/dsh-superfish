/**
 * `<SelfPortrait>` bitmap-first portrait with geometric placeholder fallback
 * and `<PortraitDirectionShowcase>` interactive preview switcher.
 *
 * Owner persona anchor: ocean-blue hair, golden eyes, golden whale tail (owner-drawn final
 * portrait approved by owner: `full:calm` is the everyday main frame and other moods reuse it
 * until owner adds dedicated frames). Fallback order: `${pose}:${mood}` -> `${pose}:calm` -> `full:calm`
 * -> built-in lightweight geometric SVG emblem. Zero external image URLs or base64 payloads.
 */
import { useEffect, useId, useState, type CSSProperties, type ReactElement } from "react";
import { apiGet } from "../../api.ts";
import { PORTRAIT_CSS } from "../../styles.ts";
import { readHostDarkFromDom } from "../../../platform/surface-scope.tsx";
import type { PortraitMood, PortraitPalette, PortraitPose } from "../../types.ts";

export interface SelfPortraitProps {
  readonly pose?: PortraitPose;
  readonly mood?: PortraitMood;
  readonly palette?: PortraitPalette;
  readonly className?: string;
  readonly assetMap?: Record<string, string>;
  readonly manifestUrl?: string;
  readonly apiBase?: string;
  /** Base box width in px (height derives from pose unless `height` is given). */
  readonly size?: number;
  readonly height?: number;
}

const POSES: readonly PortraitPose[] = ["full", "bust", "chibi"];
const MOODS: readonly PortraitMood[] = ["calm", "thinking", "happy", "alert", "proud"];

const manifestCache = new Map<string, Promise<Record<string, string>>>();

function normalizeManifestMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object") return {};
  const rec = raw as Record<string, unknown>;
  if (rec["assets"] && Array.isArray(rec["assets"])) {
    const out: Record<string, string> = {};
    for (const item of rec["assets"] as Array<Record<string, unknown>>) {
      if (!item || typeof item !== "object") continue;
      const key = typeof item["key"] === "string" ? item["key"] : "";
      const url = typeof item["url"] === "string" ? item["url"].trim() : "";
      const sourceType = typeof item["sourceType"] === "string" ? item["sourceType"] : "";
      if (key && url && sourceType !== "placeholder") out[key] = url;
    }
    return out;
  }
  if (rec["assets"] && typeof rec["assets"] === "object") {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec["assets"] as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) out[k] = v.trim();
    }
    return out;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return out;
}

function loadManifestMap(url: string): Promise<Record<string, string>> {
  const cached = manifestCache.get(url);
  if (cached) return cached;
  const p = (async (): Promise<Record<string, string>> => {
    try {
      const full = url.startsWith("/") || /^https?:\/\//.test(url)
        ? url
        : `/${url}`;
      const data = await fetch(full, { cache: "no-store", credentials: "same-origin" }).then(async (res) => {
        if (!res.ok) return null;
        const body = (await res.json().catch(() => null)) as unknown;
        if (body && typeof body === "object" && "data" in body && "ok" in body) {
          return (body as { data: unknown }).data;
        }
        return body;
      });
      return normalizeManifestMap(data);
    } catch {
      return {};
    }
  })();
  manifestCache.set(url, p);
  return p;
}

interface Candidate {
  readonly key: string;
  readonly url: string;
  readonly resolvedPose: PortraitPose;
  readonly resolvedMood: PortraitMood;
}

function buildCandidates(map: Record<string, string>, pose: PortraitPose, mood: PortraitMood): Candidate[] {
  const keys = [`${pose}:${mood}`, `${pose}:calm`, `full:calm`];
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const rawUrl = map[key];
    const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
    if (!url) continue;
    const parts = key.split(":");
    const rPose = (POSES.includes(parts[0] as PortraitPose) ? parts[0] : "full") as PortraitPose;
    const rMood = (MOODS.includes(parts[1] as PortraitMood) ? parts[1] : "calm") as PortraitMood;
    out.push({ key, url, resolvedPose: rPose, resolvedMood: rMood });
  }
  return out;
}

interface PaletteTone {
  readonly from: string;
  readonly to: string;
  readonly arc: string;
  readonly arcSoft: string;
  readonly gold: string;
}

const PALETTE_TONES: Record<PortraitPalette, PaletteTone> = {
  ocean: { from: "#2f86d6", to: "#0f315e", arc: "#8fd3ff", arcSoft: "#bfe8ff", gold: "#f6c945" },
  coral: { from: "#cf6a50", to: "#5e241c", arc: "#ffc2ad", arcSoft: "#ffd9cc", gold: "#f6c945" },
  moonlight: { from: "#5b6fa8", to: "#222c4f", arc: "#c2d1ff", arcSoft: "#dde5ff", gold: "#f7d56b" },
};

export function SelfPortrait(props: SelfPortraitProps): ReactElement {
  const pose: PortraitPose = props.pose ?? "full";
  const mood: PortraitMood = props.mood ?? "calm";
  const palette: PortraitPalette = props.palette ?? "ocean";
  const size = props.size ?? 168;
  const boxHeight = props.height ?? (pose === "bust" ? size : pose === "chibi" ? size : Math.round(size * 1.18));
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");

  const [fetchedMap, setFetchedMap] = useState<Record<string, string> | null>(null);
  const [failedUrls, setFailedUrls] = useState<ReadonlySet<string>>(() => new Set<string>());

  const manifestEndpoint = props.manifestUrl
    ?? (props.apiBase ? `${props.apiBase.replace(/\/+$/, "")}/home/portrait-manifest` : undefined);
  const shouldFetchManifest = props.assetMap === undefined;

  useEffect(() => {
    if (!shouldFetchManifest) return;
    let cancelled = false;
    void (async () => {
      try {
        if (manifestEndpoint) {
          const m = await loadManifestMap(manifestEndpoint);
          if (!cancelled) setFetchedMap(m);
        } else {
          const data = await apiGet<unknown>(props.apiBase, "/home/portrait-manifest");
          if (!cancelled) setFetchedMap(normalizeManifestMap(data));
        }
      } catch {
        if (!cancelled) setFetchedMap({});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [shouldFetchManifest, manifestEndpoint, props.apiBase]);

  const effectiveMap = props.assetMap !== undefined ? props.assetMap : (fetchedMap ?? {});
  const candidates = buildCandidates(effectiveMap, pose, mood);
  const active = candidates.find((c) => !failedUrls.has(c.url)) ?? null;
  const tone = PALETTE_TONES[palette] ?? PALETTE_TONES.ocean;

  const rootClass = ["sf-portrait-root", props.className ?? ""].filter(Boolean).join(" ");
  const style: CSSProperties = { width: size, maxWidth: "100%", height: boxHeight };
  const gradId = `sf-p-grad-${reactId}`;

  return (
    <div
      className={rootClass}
      style={style}
      data-testid="self-portrait"
      data-portrait-source={active ? "asset" : "placeholder"}
      data-pose={active ? active.resolvedPose : pose}
      data-mood={active ? active.resolvedMood : mood}
      data-requested-pose={pose}
      data-requested-mood={mood}
      data-resolved-pose={active ? active.resolvedPose : pose}
      data-resolved-mood={active ? active.resolvedMood : mood}
      data-asset-key={active ? active.key : ""}
      data-palette={palette}
    >
      <style>{PORTRAIT_CSS}</style>
      {mood === "alert" ? (
        <span className="sf-portrait-alert-badge" data-testid="self-portrait-alert-badge" aria-label="需要留意">
          !
        </span>
      ) : null}
      <div className="sf-portrait-stage" data-testid="self-portrait-stage">
        {active ? (
          <img
            className="sf-portrait-img"
            src={active.url}
            alt="超级肥鱼立绘"
            onError={() => {
              setFailedUrls((prev) => {
                const next = new Set(prev);
                next.add(active.url);
                return next;
              });
            }}
          />
        ) : (
          <svg
            className="sf-portrait-placeholder-svg"
            viewBox="0 0 200 220"
            width={size}
            height={boxHeight}
            aria-hidden="true"
            focusable="false"
            data-testid="self-portrait-placeholder-svg"
          >
            <defs>
              <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor={tone.from} />
                <stop offset="100%" stopColor={tone.to} />
              </linearGradient>
            </defs>
            <rect x="6" y="6" width="188" height="208" rx="24" fill={`url(#${gradId})`} />
            <circle cx="100" cy="92" r="64" fill="none" stroke={tone.arc} strokeOpacity="0.28" strokeWidth="2" />
            <path
              d="M36 108 C44 52, 156 52, 164 108 C150 82, 128 72, 100 74 C72 72, 50 82, 36 108 Z"
              fill={tone.arc}
              fillOpacity="0.24"
            />
            <circle cx="78" cy="96" r="11" fill={tone.gold} />
            <circle cx="122" cy="96" r="11" fill={tone.gold} />
            <circle cx="81" cy="93" r="3.2" fill="#ffffff" />
            <circle cx="125" cy="93" r="3.2" fill="#ffffff" />
            <circle cx="42" cy="152" r="4" fill={tone.arcSoft} fillOpacity="0.5" />
            <circle cx="160" cy="146" r="6" fill={tone.arcSoft} fillOpacity="0.35" />
            <circle cx="152" cy="48" r="3" fill={tone.arcSoft} fillOpacity="0.6" />
            <path
              d="M100 166 C84 162 66 150 62 136 C76 136 90 142 100 152 C110 142 124 136 138 136 C134 150 116 162 100 166 Z"
              fill={tone.gold}
              fillOpacity="0.95"
            />
            <path
              d="M100 152 C98 166 98 178 102 188"
              fill="none"
              stroke={tone.gold}
              strokeWidth="4"
              strokeLinecap="round"
            />
            <text
              x="100"
              y="202"
              textAnchor="middle"
              fill="#eef6ff"
              fontSize="11"
              fontWeight="500"
            >
              超级肥鱼 · 立绘占位
            </text>
          </svg>
        )}
      </div>
    </div>
  );
}

export interface PortraitDirectionShowcaseProps {
  readonly assetMap?: Record<string, string>;
  readonly manifestUrl?: string;
  readonly apiBase?: string;
  readonly initialPose?: PortraitPose;
  readonly initialMood?: PortraitMood;
  readonly initialPalette?: PortraitPalette;
}

type ShowcaseBg = "paper" | "dark" | "theme";

const POSE_LABELS: Readonly<Record<PortraitPose, string>> = {
  full: "全身",
  bust: "胸像",
  chibi: "Q 版",
};

const MOOD_LABELS: Readonly<Record<PortraitMood, string>> = {
  calm: "平静",
  happy: "开心",
  thinking: "思考",
  alert: "提醒",
  proud: "得意",
};

const PALETTE_LABELS: Readonly<Record<PortraitPalette, string>> = {
  ocean: "海洋蓝",
  coral: "珊瑚暖",
  moonlight: "月光银",
};

export function PortraitDirectionShowcase(props: PortraitDirectionShowcaseProps): ReactElement {
  const [pose, setPose] = useState<PortraitPose>(props.initialPose ?? "full");
  const [mood, setMood] = useState<PortraitMood>(props.initialMood ?? "calm");
  const [palette, setPalette] = useState<PortraitPalette>(props.initialPalette ?? "ocean");
  const [bg, setBg] = useState<ShowcaseBg>("theme");
  const [hostDark, setHostDark] = useState<boolean>(() => readHostDarkFromDom());

  useEffect(() => {
    if (bg !== "theme" || typeof window === "undefined") return;
    setHostDark(readHostDarkFromDom());
  }, [bg]);

  const isDarkBg = bg === "dark" || (bg === "theme" && hostDark);
  const stageBgStyle: CSSProperties = bg === "paper"
    ? { backgroundColor: "#f6f1e7", color: "#1f2a33", borderColor: "#e5dccb" }
    : isDarkBg
      ? { backgroundColor: "#182233", color: "#e8eef8", borderColor: "#2b3950" }
      : { backgroundColor: "var(--sf-surface-subtle, #f4f8fa)", color: "var(--sf-ink, #17262f)", borderColor: "transparent" };

  return (
    <div className="sf-portrait-showcase" data-testid="portrait-direction-showcase">
      <style>{PORTRAIT_CSS}</style>
      <div>
        <strong style={{ fontSize: 16 }}>立绘预览台</strong>
        <p style={{ margin: "8px 0 0", fontSize: 14, opacity: 0.85 }}>
          立绘由你亲绘定稿后自动接入，当前为占位预览
        </p>
        <p style={{ margin: "4px 0 0", fontSize: 12, opacity: 0.75 }}>
          人设锚点：海洋蓝发 · 金瞳 · 金色鲸鱼尾。等待你的原创立绘（蓝发·金瞳·金尾）。
        </p>
      </div>

      <div className="sf-portrait-showcase-controls">
        <div className="sf-portrait-btn-group">
          <span className="sf-portrait-btn-group-label">构图</span>
          <div className="sf-portrait-chip-row" role="group" aria-label="构图切换">
            {POSES.map((p) => (
              <button
                key={p}
                type="button"
                className="sf-btn sf-btn-sm"
                aria-pressed={pose === p}
                data-testid={`showcase-pose-${p}`}
                onClick={() => setPose(p)}
              >
                {POSE_LABELS[p]}
              </button>
            ))}
          </div>
        </div>

        <div className="sf-portrait-btn-group">
          <span className="sf-portrait-btn-group-label">情绪</span>
          <div className="sf-portrait-chip-row" role="group" aria-label="情绪切换">
            {MOODS.map((m) => (
              <button
                key={m}
                type="button"
                className="sf-btn sf-btn-sm"
                aria-pressed={mood === m}
                data-testid={`showcase-mood-${m}`}
                onClick={() => setMood(m)}
              >
                {MOOD_LABELS[m]}
              </button>
            ))}
          </div>
        </div>

        <div className="sf-portrait-btn-group">
          <span className="sf-portrait-btn-group-label">背景</span>
          <div className="sf-portrait-chip-row" role="group" aria-label="背景切换">
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              aria-pressed={bg === "paper"}
              onClick={() => setBg("paper")}
            >
              浅色纸质
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              aria-pressed={bg === "dark"}
              onClick={() => setBg("dark")}
            >
              深色书房
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              aria-pressed={bg === "theme"}
              onClick={() => setBg("theme")}
            >
              跟随主题
            </button>
          </div>
        </div>

        <div className="sf-portrait-btn-group">
          <span className="sf-portrait-btn-group-label">色调徽章</span>
          <div className="sf-portrait-chip-row" role="group" aria-label="色调切换">
            {(["ocean", "coral", "moonlight"] as const).map((p) => (
              <button
                key={p}
                type="button"
                className="sf-btn sf-btn-sm"
                aria-pressed={palette === p}
                onClick={() => setPalette(p)}
              >
                {PALETTE_LABELS[p]}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div
        data-testid="showcase-stage"
        data-bg-mode={bg}
        style={{
          ...stageBgStyle,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          borderRadius: 12,
          borderWidth: 1,
          borderStyle: "solid",
          padding: 32,
          minHeight: 320,
          transition: "background-color 0.2s ease",
        }}
      >
        <SelfPortrait
          pose={pose}
          mood={mood}
          palette={palette}
          assetMap={props.assetMap}
          manifestUrl={props.manifestUrl}
          apiBase={props.apiBase}
          size={220}
        />
      </div>
    </div>
  );
}
