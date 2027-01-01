/**
 * Stylesheet & mount hook for the memory sample components.
 * Pure CSS variables from theme tokens / deterministic precomputed vars — no CSS mixing
 * functions, no raw hex, no data URLs, every font-size >= 15px, reduced-motion clean.
 */
import { useEffect } from "react";
import { useSceneStyles } from "../scenes/index.ts";
import { acquireSurfaceStyles, releaseSurfaceStyles } from "../../platform/surface-styles.ts";

export const MEMORY_STYLE_ATTR = "data-sf-memory-styles";
export const MEMORY_STYLE_SELECTOR = 'style[data-sf-memory-styles="v1"]';

interface StyleRecord {
  count: number;
  el: HTMLStyleElement;
  owned: boolean;
}

const styleRecords = new Map<Document, StyleRecord>();

export function acquireMemoryStyles(doc: Document): void {
  const found = styleRecords.get(doc);
  if (found) {
    found.count += 1;
    if (!found.el.isConnected) (doc.head ?? doc.documentElement).appendChild(found.el);
    return;
  }
  const pre = doc.querySelector<HTMLStyleElement>(MEMORY_STYLE_SELECTOR);
  const el = pre ?? doc.createElement("style");
  el.setAttribute(MEMORY_STYLE_ATTR, "v1");
  el.textContent = MEMORY_STYLES_CSS;
  if (!pre) (doc.head ?? doc.documentElement).appendChild(el);
  styleRecords.set(doc, { count: 1, el, owned: !pre });
}

export function releaseMemoryStyles(doc: Document): void {
  const rec = styleRecords.get(doc);
  if (!rec) return;
  rec.count -= 1;
  if (rec.count <= 0) {
    styleRecords.delete(doc);
    if (rec.owned && rec.el.isConnected) rec.el.remove();
  }
}

export function useMemoryStyles(): void {
  useSceneStyles();
  useEffect(() => {
    if (typeof document === "undefined") return;
    acquireSurfaceStyles(document);
    acquireMemoryStyles(document);
    return () => {
      releaseMemoryStyles(document);
      releaseSurfaceStyles(document);
    };
  }, []);
}

export const MEMORY_STYLES_CSS = `
.mem-workspace.sf-root.sf-surface-scope {
  --sf-dialog-safe-top: 124px;
  position: relative;
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  width: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--sf-bg);
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  font-size: 15px;
  line-height: 22px;
  color-scheme: light;
}

.mem-workspace[data-theme="dark"] {
  color-scheme: dark;
}

.mem-workspace button {
  font-family: inherit;
  -webkit-tap-highlight-color: transparent;
}

.mem-workspace .sf-ui-btn {
  white-space: nowrap;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  line-height: 1.2;
  vertical-align: middle;
}

.mem-workspace .sf-ui-btn svg,
.mem-workspace .sf-ui-btn-icon svg {
  display: block;
  flex: none;
}

.mem-workspace .sf-ui-btn-label,
.mem-workspace .sf-ui-btn-icon {
  display: inline-flex;
  align-items: center;
  line-height: 1.2;
}

.mem-workspace button:focus-visible,
.mem-workspace input:focus-visible,
.mem-workspace textarea:focus-visible,
.mem-workspace [role="button"]:focus-visible {
  outline: 2px solid var(--sf-focus-ring);
  outline-offset: 2px;
}

/* Ambient paper wash & fine gold ticks */
.mem-wash {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  z-index: 0;
}

.mem-wash-ring {
  position: absolute;
  right: -110px;
  top: -150px;
  width: 460px;
  height: 460px;
  border-radius: 50%;
  border: 1px solid var(--mem-gold-line);
  opacity: 0.32;
}

.mem-wash-ring::after {
  content: "";
  position: absolute;
  inset: 38px;
  border-radius: 50%;
  border: 1px dashed var(--mem-gold-line);
  opacity: 0.6;
}

/* Lens toolbar */
.mem-lens-toolbar {
  position: relative;
  z-index: 2;
  flex: none;
  min-height: 58px;
  padding: 8px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  border-bottom: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
}

.mem-lens-tabs .sf-ui-tabs-track {
  background: var(--sf-surface-subtle);
  border-radius: 11px;
  padding: 3px;
}

.mem-lens-tabs .sf-ui-tab {
  font-size: 16px;
  min-height: 36px;
  padding: 4px 24px;
  font-weight: 500;
  letter-spacing: 0.01em;
}

.mem-lens-tabs .sf-ui-tab[aria-selected="true"] {
  font-weight: 600;
  color: var(--sf-accent);
}

/* Main lens body — shifts right padding so the fixed InspectionPanel never covers content */
.mem-lens-body {
  position: relative;
  z-index: 1;
  flex: 1 1 0;
  min-height: 0;
  padding: 14px 24px 12px;
  transition: padding-right 200ms cubic-bezier(0.22, 1, 0.36, 1);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.mem-lens-body[data-side-panel="open"] {
  padding-right: 512px;
}

@media (max-width: 1240px) {
  .mem-lens-body[data-side-panel="open"] {
    padding-right: 24px;
  }
}

.mem-status-line {
  flex: none;
  min-height: 34px;
  padding: 0 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  border-top: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  color: var(--sf-ink-3);
  font-size: 15px;
  line-height: 22px;
  white-space: nowrap;
  overflow: hidden;
}

.mem-status-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Framed art */
.mem-art-frame {
  display: inline-block;
  padding: 5px;
  border-radius: 12px;
  background: var(--mem-frame-mat);
  border: 1px solid var(--mem-frame-mat-line);
  box-shadow: 0 1px 0 var(--mem-gold-line);
  position: relative;
}

.mem-art-mat {
  display: block;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--sf-hairline);
  position: relative;
  width: 100%;
  height: 100%;
}

.mem-art-mat::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: 8px;
  box-shadow: inset 0 0 0 1px var(--mem-gold-line);
  pointer-events: none;
}

.mem-art-frame img {
  display: block;
  width: 100%;
  height: 100%;
}

.mem-art-fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  color: var(--mem-gold);
  background: linear-gradient(135deg, var(--sf-surface-subtle), var(--mem-gold-soft, var(--sf-surface-subtle)));
}

/* Shared surface / section */
.mem-section-card {
  position: relative;
  background: var(--sf-surface);
  border: 1px solid var(--sf-hairline);
  border-radius: 14px;
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.mem-chip-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.mem-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 32px;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 20px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
}

.mem-chip:hover {
  background: var(--sf-surface-hover);
  color: var(--sf-ink);
}

.mem-chip[data-active="true"],
.mem-chip[aria-pressed="true"] {
  background: var(--sf-accent-soft);
  border-color: var(--sf-accent-border);
  color: var(--sf-accent);
  font-weight: 600;
}

.mem-category-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  min-height: 26px;
  border-radius: 999px;
  font-size: 15px;
  font-weight: 500;
  background: var(--sf-accent-soft);
  color: var(--sf-accent);
  border: 1px solid var(--sf-accent-border);
}

.mem-paper-grain {
  position: absolute;
  inset: 0;
  pointer-events: none;
  color: var(--sf-ink);
  opacity: 0.5;
  z-index: 0;
}

.mem-tag-badges {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.mem-tag-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 10px;
  border-radius: 6px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-hairline);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
}

.mem-neighbor-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--sf-hairline);
}

.mem-neighbor-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.mem-neighbor-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
  border-radius: 8px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 20px;
  cursor: pointer;
}

.mem-neighbor-chip:hover {
  border-color: var(--sf-accent);
  background: var(--sf-accent-soft);
}

.mem-neighbor-kind {
  color: var(--sf-accent);
  font-size: 15px;
}

.mem-neighbor-hidden {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 6px;
  border: 1px dashed var(--sf-border);
  color: var(--sf-ink-3);
  font-size: 15px;
  line-height: 20px;
}

.mem-proposal-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 2px;
}

.mem-tag-meta {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 15px;
  color: var(--sf-ink-3);
  line-height: 20px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Context side panel inner pieces */
.mem-ctx-session {
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--sf-surface-subtle);
  font-size: 15px;
  color: var(--sf-ink-2);
}

.mem-timeline {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.mem-timeline-item {
  padding: 8px 12px;
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
}

.mem-timeline-item[data-current="true"] {
  background: var(--sf-accent-soft);
  border-color: var(--sf-accent);
}

.mem-timeline-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
  font-size: 15px;
}

.mem-speaker-tag {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  color: var(--sf-accent);
}

.mem-speaker-tag[data-speaker="你"] {
  color: var(--mem-gold);
}

.mem-timeline-time {
  color: var(--sf-ink-3);
  font-size: 15px;
}

.mem-timeline-text {
  font-size: 16px;
  line-height: 1.6;
  color: var(--sf-ink);
}

.mem-panel-subhead {
  font-size: 15px;
  font-weight: 600;
  color: var(--sf-ink-2);
}

.mem-origin-card {
  padding: 12px;
  border-radius: 10px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-hairline);
  font-size: 15px;
  line-height: 1.6;
  color: var(--sf-ink-2);
}

/* ---------------- 知识记忆（知识文档 / AI 记忆） ---------------- */
.mem-kb-layout {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  gap: 18px;
}

.mem-kb-rail {
  flex: 0 0 280px;
  width: 280px;
  padding: 12px;
  gap: 10px;
  min-height: 0;
  overflow: hidden;
}

.mem-kb-rail-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.mem-import-anchor {
  position: relative;
  flex: none;
}

.mem-import-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 15;
  min-width: 164px;
  padding: 6px;
  border-radius: 10px;
  background: var(--sf-surface);
  border: 1px solid var(--sf-border);
  box-shadow: var(--sf-shadow-md);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.mem-import-item {
  appearance: none;
  border: 0;
  background: transparent;
  text-align: left;
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 15px;
  color: var(--sf-ink);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.mem-import-item:hover {
  background: var(--sf-surface-subtle);
}

.mem-kb-note {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-hairline);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 1.45;
}

.mem-kb-tree {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px 0;
}

.mem-tree-folder {
  width: 100%;
  appearance: none;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 8px;
  border-radius: 8px;
  color: var(--sf-ink);
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
  text-align: left;
  min-width: 0;
  white-space: nowrap;
  box-sizing: border-box;
}

.mem-tree-folder svg {
  flex: none;
}

.mem-tree-folder:hover {
  background: var(--sf-surface-subtle);
}

.mem-tree-children {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.mem-tree-doc {
  position: relative;
  width: 100%;
  appearance: none;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px 8px 28px;
  border-radius: 8px;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  cursor: pointer;
  text-align: left;
}

.mem-tree-doc:hover {
  background: var(--sf-surface-subtle);
  color: var(--sf-ink);
}

.mem-tree-doc[data-active="true"] {
  background: var(--sf-accent-soft);
  color: var(--sf-accent);
  font-weight: 600;
}

.mem-tree-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mem-tree-count {
  flex: none;
  font-size: 15px;
  font-weight: 400;
  line-height: 20px;
  color: var(--sf-ink-3);
}

.mem-kb-rail-foot {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--sf-hairline);
}

.mem-kb-reconcile {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--sf-ok-soft);
  border: 1px solid var(--sf-ok-border);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 1.45;
}

.mem-kb-doc-card {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  background: var(--mem-paper);
  border: 1px solid var(--sf-hairline);
  border-radius: 14px;
  overflow: hidden;
}

.mem-kb-doc-head {
  flex: none;
  padding: 12px 22px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  border-bottom: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
}

.mem-kb-title-group {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 auto;
}

.mem-kb-title {
  margin: 0;
  font-size: 23px;
  line-height: 32px;
  font-weight: 650;
  color: var(--sf-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mem-kb-title-input {
  max-width: 280px;
}

.mem-ver-chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 9px;
  border-radius: 6px;
  background: var(--mem-gold-soft);
  color: var(--mem-gold);
  border: 1px solid var(--mem-gold-line);
  font-size: 15px;
  font-weight: 600;
}

.mem-save-status {
  flex: none;
  font-size: 15px;
  color: var(--sf-ink-3);
}

.mem-save-status[data-dirty="true"] {
  color: var(--sf-warn);
  font-weight: 600;
}

.mem-kb-head-actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
}

.mem-guard-bar {
  flex: none;
  margin: 12px 22px 0;
  padding: 10px 14px;
  border-radius: 10px;
  background: var(--sf-warn-soft);
  border: 1px solid var(--sf-warn-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 15px;
}

.mem-guard-text {
  font-weight: 600;
  color: var(--sf-ink);
}

.mem-guard-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.mem-kb-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 20px 28px 24px;
}

.mem-reader-col {
  max-width: 760px;
  margin: 0 auto;
  font-size: 16px;
  line-height: 1.75;
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  overflow-wrap: anywhere;
}

.mem-reader-col .sf-dl-markdown-wrap,
.mem-reader-col .mem-markdown-doc {
  max-width: 100%;
  min-width: 0;
  gap: 0 !important;
}

.mem-reader-col .sf-dl-md {
  font-size: 16px;
  line-height: 1.75;
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
}

.mem-reader-col .sf-dl-md h1,
.mem-reader-col .sf-dl-md h2,
.mem-reader-col .sf-dl-md h3,
.mem-reader-col .sf-dl-md h4 {
  color: var(--sf-ink);
  font-weight: 650;
  line-height: 1.35;
  font-family: var(--sf-font-sans);
  scroll-margin-top: 16px;
}

.mem-reader-col .sf-dl-md h1 {
  margin: 0 0 18px;
  font-size: 28px;
  line-height: 1.3;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--sf-hairline);
}

.mem-reader-col .sf-dl-md h2 {
  margin: 30px 0 12px;
  font-size: 23px;
  line-height: 1.35;
}

.mem-reader-col .sf-dl-md h3 {
  margin: 24px 0 10px;
  font-size: 19px;
  line-height: 1.4;
}

.mem-reader-col .sf-dl-md h4 {
  margin: 20px 0 8px;
  font-size: 16px;
  line-height: 1.45;
}

.mem-reader-col .sf-dl-md h1:first-child,
.mem-reader-col .sf-dl-md h2:first-child,
.mem-reader-col .sf-dl-md h3:first-child,
.mem-reader-col .sf-dl-md h4:first-child {
  margin-top: 0;
}

.mem-reader-col .sf-dl-md p {
  margin: 0 0 16px;
  font-size: 16px;
  line-height: 1.78;
  color: var(--sf-ink);
}

.mem-reader-col .sf-dl-md ul,
.mem-reader-col .sf-dl-md ol {
  margin: 10px 0 18px !important;
  font-size: 16px;
  line-height: 1.72;
  color: var(--sf-ink);
}

.mem-reader-col .sf-dl-md ul {
  padding-left: 26px !important;
  list-style-type: disc;
}

.mem-reader-col .sf-dl-md ol {
  padding-left: 28px !important;
  list-style-type: decimal;
}

.mem-reader-col .sf-dl-md li {
  margin: 5px 0;
  padding-left: 2px;
}

.mem-reader-col .sf-dl-md li > ul,
.mem-reader-col .sf-dl-md li > ol {
  margin: 6px 0 !important;
}

.mem-reader-col .sf-dl-md li::marker {
  color: var(--sf-accent);
}

.mem-reader-col .sf-dl-md input[type="checkbox"] {
  accent-color: var(--sf-accent) !important;
  flex: none;
}

.mem-reader-col .sf-dl-md strong {
  font-weight: 650;
  color: var(--sf-ink);
}

.mem-reader-col .sf-dl-md em {
  font-style: italic;
}

.mem-reader-col .sf-dl-md del {
  color: var(--sf-ink-3);
}

.mem-reader-col .sf-dl-md code {
  font-family: var(--sf-font-mono, monospace);
  font-size: 15px;
  line-height: 1.55;
  background: var(--sf-accent-soft);
  border: 1px solid var(--sf-hairline);
  border-radius: 5px;
  padding: 1px 6px;
  color: var(--sf-ink);
}

.mem-reader-col .sf-dl-md pre {
  margin: 16px 0 22px;
  padding: 14px 16px;
  border-radius: 10px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-border);
  overflow-x: auto;
  font-size: 15px;
  line-height: 1.65;
}

.mem-reader-col .sf-dl-md pre code {
  background: transparent;
  border: 0;
  padding: 0;
  color: var(--sf-ink);
  font-size: 15px;
  white-space: pre;
}

.mem-reader-col .sf-dl-md blockquote {
  margin: 18px 0;
  padding: 12px 18px;
  border-left: 3px solid var(--sf-accent);
  background: var(--sf-surface-subtle);
  border-radius: 0 10px 10px 0;
  font-size: 16px;
  line-height: 1.72;
  color: var(--sf-ink-2);
}

.mem-reader-col .sf-dl-md table {
  display: block;
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
  margin: 16px 0 22px;
  font-size: 15px;
  line-height: 1.6;
}

.mem-reader-col .sf-dl-md th,
.mem-reader-col .sf-dl-md td {
  border: 1px solid var(--sf-border);
  padding: 9px 12px;
  text-align: left;
  vertical-align: top;
  font-size: 15px;
  color: var(--sf-ink);
}

.mem-reader-col .sf-dl-md th {
  background: var(--sf-surface-subtle);
  color: var(--sf-ink);
  font-weight: 600;
}

.mem-reader-col .sf-dl-md tbody tr:nth-child(even) td {
  background: var(--sf-surface-subtle);
}

.mem-reader-col .sf-dl-md a {
  color: var(--sf-accent) !important;
  text-decoration: underline;
  text-underline-offset: 3px;
  text-decoration-color: var(--sf-accent-border);
}

.mem-reader-col .sf-dl-md a:hover {
  text-decoration-color: var(--sf-accent);
}

.mem-reader-col .sf-dl-md img {
  max-width: 100%;
  height: auto;
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  margin: 6px 0;
}

.mem-reader-col .sf-dl-md hr {
  border: none !important;
  border-top: 1px solid var(--sf-hairline) !important;
  margin: 26px 0 !important;
}

/* Reused reader appends a duplicate delivery gallery strip; inline images + lightbox stay live. */
.mem-reader-col [data-testid="md-image-group"] {
  display: none;
}

.mem-reader-frontmatter {
  margin: 0 0 22px;
  border: 1px solid var(--sf-hairline);
  border-radius: 10px;
  background: var(--sf-surface-subtle);
  font-size: 15px;
}

.mem-reader-frontmatter summary {
  cursor: pointer;
  padding: 10px 14px;
  font-size: 15px;
  font-weight: 600;
  line-height: 22px;
  color: var(--sf-ink-2);
}

.mem-reader-fm-list {
  display: grid;
  gap: 6px;
  padding: 2px 14px 12px;
  margin: 0;
  font-size: 15px;
}

.mem-reader-fm-row {
  display: grid;
  grid-template-columns: minmax(88px, auto) minmax(0, 1fr);
  gap: 12px;
  font-size: 15px;
  line-height: 1.55;
}

.mem-reader-fm-row dt {
  color: var(--sf-ink-3);
  font-weight: 600;
  font-size: 15px;
}

.mem-reader-fm-row dd {
  margin: 0;
  color: var(--sf-ink);
  font-size: 15px;
  overflow-wrap: anywhere;
}

.mem-doc-figure {
  margin: 18px 0 22px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.mem-doc-figure-frame {
  width: 100%;
  max-width: 560px;
  height: auto;
  aspect-ratio: 16/9;
}

.mem-doc-caption {
  font-size: 15px;
  color: var(--sf-ink-3);
}

.mem-kb-edit-wrap {
  max-width: 760px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mem-workspace .mem-kb-body-textarea {
  font-size: 16px;
  line-height: 1.75;
}

.mem-kb-edit-bar {
  flex: none;
  padding: 10px 22px;
  border-top: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.mem-kb-edit-hint {
  font-size: 15px;
  color: var(--sf-ink-3);
}

.mem-kb-edit-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.mem-kb-read-foot {
  flex: none;
  padding: 8px 22px;
  border-top: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 15px;
  color: var(--sf-ink-3);
}

.mem-ver-item {
  padding: 10px 12px;
  border: 1px solid var(--sf-hairline);
  border-radius: 10px;
  background: var(--sf-surface);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mem-ver-item[data-current="true"] {
  border-color: var(--sf-accent);
  background: var(--sf-accent-soft);
}

.mem-ver-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.mem-ver-label {
  font-size: 16px;
  font-weight: 600;
  color: var(--sf-ink);
}

.mem-ver-note {
  font-size: 15px;
  color: var(--sf-ink-2);
}

.mem-field-label {
  font-size: 15px;
  font-weight: 600;
  color: var(--sf-ink-2);
}

/* ---------------- 语料 ---------------- */
.mem-corpus-wrap {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mem-corpus-searchbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border-radius: 12px;
  background: var(--sf-surface);
  border: 1px solid var(--sf-hairline);
}

.mem-corpus-input {
  width: 240px;
  flex: none;
}

.mem-corpus-hitcount {
  margin-left: auto;
  font-size: 15px;
  font-weight: 600;
  color: var(--sf-accent);
  white-space: nowrap;
}

.mem-corpus-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-right: 4px;
}

.mem-corpus-strip {
  position: relative;
  flex: none;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--sf-surface);
  border: 1px solid var(--sf-hairline);
  box-shadow: inset 3px 0 0 transparent;
  transition: border-color 140ms ease, background-color 140ms ease, box-shadow 140ms ease;
}

.mem-corpus-strip[data-selected="true"] {
  border: 2px solid var(--sf-accent);
  padding: 11px 13px;
  background: var(--sf-surface);
  box-shadow: inset 3px 0 0 var(--sf-accent);
}

.mem-corpus-left-tag {
  flex: 0 0 112px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.mem-source-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 15px;
  font-weight: 600;
  color: var(--sf-accent);
}

.mem-source-pill[data-source="本体对话"] {
  color: var(--mem-gold);
}

.mem-source-pill[data-source="导入记录"] {
  color: var(--mem-blue-node);
}

.mem-corpus-time {
  font-size: 15px;
  color: var(--sf-ink-3);
}

.mem-corpus-main {
  flex: 1 1 auto;
  min-width: 0;
  appearance: none;
  border: 0;
  background: transparent;
  text-align: left;
  padding: 0;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.mem-corpus-speaker {
  font-size: 15px;
  font-weight: 600;
  color: var(--sf-ink-2);
}

.mem-corpus-text {
  font-size: 16px;
  line-height: 1.55;
  color: var(--sf-ink);
}

.mem-workspace mark {
  background: var(--mem-highlight-bg);
  color: var(--sf-ink);
  border-bottom: 2px solid var(--sf-warn-border);
  border-radius: 4px;
  padding: 0 3px;
  font-size: inherit;
}

.mem-corpus-empty {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 32px;
  padding: 24px;
  border-radius: 14px;
  background: var(--sf-surface);
  border: 1px solid var(--sf-hairline);
}

.mem-corpus-empty-frame {
  width: 260px;
  height: 220px;
}

.mem-empty-copy {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 360px;
}

.mem-empty-copy h3 {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  color: var(--sf-ink);
}

.mem-empty-copy p {
  margin: 0;
  font-size: 16px;
  line-height: 1.6;
  color: var(--sf-ink-2);
}

.mem-sediment-card {
  appearance: none;
  width: 100%;
  text-align: left;
  border: 1px solid var(--sf-accent-border);
  background: var(--sf-accent-soft);
  border-radius: 12px;
  padding: 12px 14px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  color: var(--sf-ink);
}

.mem-sediment-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.mem-sediment-kind {
  font-size: 15px;
  color: var(--sf-accent);
  font-weight: 600;
}

.mem-sediment-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--sf-ink);
}

/* ---------------- 关系图谱 ---------------- */
.mem-graph-card {
  flex: 1 1 auto;
  min-height: 0;
  background: var(--sf-surface);
  border: 1px solid var(--sf-hairline);
  border-radius: 14px;
  overflow: hidden;
}

.mem-graph-toolbar {
  flex: none;
  min-height: 52px;
  padding: 8px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  border-bottom: 1px solid var(--sf-hairline);
}

.mem-graph-stage {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  gap: 14px;
  padding: 10px 14px;
  background: var(--sf-bg);
}

.mem-graph-info {
  flex: 0 0 304px;
  width: 304px;
  min-height: 0;
  overflow-y: auto;
  position: relative;
  border-radius: 14px;
  border: 1px solid var(--mem-gold-line);
  background: var(--sf-surface);
  box-shadow: var(--sf-shadow-sm);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mem-graph-info-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.mem-graph-info-title {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  font-weight: 650;
  color: var(--sf-ink);
}

.mem-graph-degree {
  font-size: 15px;
  color: var(--sf-ink-2);
}

.mem-graph-info-actions {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}

.mem-graph-info-actions .sf-ui-btn {
  width: 100%;
}

.mem-graph-legend {
  flex: none;
  min-height: 42px;
  padding: 6px 16px;
  border-top: 1px solid var(--sf-hairline);
  display: flex;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
  font-size: 15px;
  color: var(--sf-ink-2);
  background: var(--sf-surface);
}

.mem-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.mem-inline-error {
  padding: 7px 11px;
  border-radius: 8px;
  background: var(--sf-danger-soft);
  border: 1px solid var(--sf-danger-border);
  color: var(--sf-danger);
  font-size: 15px;
  line-height: 21px;
}

.mem-tree-draft-tag {
  margin-left: auto;
  padding: 0 6px;
  border-radius: 4px;
  background: var(--sf-warn-soft);
  color: var(--sf-warn);
  font-size: 15px;
}

.mem-kb-doc-head {
  flex-wrap: wrap;
  row-gap: 8px;
}

/* One-layer tools dialog inner layout */
.mem-tools-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: 15px;
  color: var(--sf-ink);
}

.mem-tools-pane {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.mem-tools-form {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.mem-preflight-action-row {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.mem-tools-muted {
  font-size: 15px;
  line-height: 1.5;
  color: var(--sf-ink-3);
}

.mem-tools-note {
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--sf-accent-soft);
  border: 1px solid var(--sf-accent-border);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 1.5;
}

.mem-file-input {
  font-size: 15px;
  line-height: 24px;
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
}

.mem-preflight-honest {
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--sf-warn-soft);
  border: 1px solid var(--sf-warn-border);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 1.45;
}

.mem-preflight-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.mem-tools-empty {
  padding: 12px;
  border-radius: 10px;
  background: var(--sf-surface-subtle);
  font-size: 15px;
  color: var(--sf-ink-2);
}

.mem-tools-foot {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.mem-tools-foot-note {
  font-size: 15px;
  color: var(--sf-ink-2);
}

.mem-check-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 11px;
  border-radius: 8px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
  font-size: 15px;
}

.mem-check-badge {
  padding: 1px 8px;
  border-radius: 5px;
  background: var(--sf-ok-soft);
  color: var(--sf-ok);
  font-size: 15px;
}

.mem-check-row[data-ok="false"] .mem-check-badge {
  background: var(--sf-warn-soft);
  color: var(--sf-warn);
}

.mem-check-title {
  font-weight: 600;
  color: var(--sf-ink);
}

.mem-check-detail {
  color: var(--sf-ink-2);
}

/* ---- live data states: alerts, loaders, empty states, live tool panes ---- */
.mem-workspace .mem-alert,
.mem-tools-body .mem-alert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 12px;
  border: 1px solid var(--sf-danger-border, var(--sf-border));
  background: var(--sf-danger-soft, var(--sf-surface-subtle));
  color: var(--sf-danger, var(--sf-ink));
  font-size: 15px;
  line-height: 1.5;
}

.mem-workspace .mem-kb-rail-search {
  margin: 2px 0 8px;
}

.mem-kb-search-input {
  width: 100%;
  min-width: 0;
}

.mem-workspace .mem-kb-folder-empty {
  padding: 6px 10px;
  background: transparent;
  border: 0;
}

.mem-workspace .mem-kb-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 18px;
  padding: 28px;
  text-align: center;
}

.mem-workspace .mem-kb-empty-art {
  width: min(100%, 420px);
  aspect-ratio: 16 / 10;
}

.mem-workspace .mem-kb-empty-art .mem-art-frame,
.mem-workspace .mem-kb-empty-art .mem-art-mat {
  width: 100%;
  height: 100%;
}

.mem-workspace .mem-kb-empty-art img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.mem-workspace .mem-kb-error-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
}

.mem-workspace .mem-kb-confirm-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--sf-warn-border, var(--sf-border));
  background: var(--sf-warn-soft, var(--sf-surface-subtle));
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 1.5;
}

.mem-workspace .mem-version-preview {
  max-height: 320px;
  overflow-y: auto;
  font-size: 15px;
  line-height: 1.6;
  max-width: 100%;
  padding: 10px 12px;
}

.mem-workspace .mem-reveal-hit {
  background: var(--mem-highlight-bg);
  box-shadow: 0 0 0 6px var(--mem-highlight-bg);
  color: var(--mem-highlight-ink);
}

.mem-workspace .mem-corpus-error {
  margin-bottom: 12px;
}

.mem-workspace .mem-corpus-group {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-bottom: 18px;
}

.mem-workspace .mem-corpus-group-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 12px;
  background: var(--sf-surface-subtle);
  border: 1px solid var(--sf-hairline);
}

.mem-workspace .mem-corpus-group-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
  color: var(--sf-ink);
}

.mem-workspace .mem-corpus-group-meta {
  font-size: 15px;
  color: var(--sf-ink-3);
}

.mem-workspace .mem-corpus-sediment {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}

.mem-workspace .mem-graph-count {
  margin: 4px 0 8px;
  font-size: 15px;
  color: var(--sf-ink-2);
}

.mem-tools-body .mem-tools-dialog-panel,
.mem-tools-body {
  font-size: 15px;
}

.mem-tools-body .mem-inline-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 10px;
  border: 1px solid var(--sf-danger-border, var(--sf-border));
  background: var(--sf-danger-soft, var(--sf-surface-subtle));
  color: var(--sf-danger, var(--sf-ink));
  font-size: 15px;
  line-height: 1.5;
}

.mem-tools-body .mem-maint-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 14px;
}

.mem-tools-body .mem-maint-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.mem-tools-body .mem-maint-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.mem-tools-body .mem-maint-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  border-radius: 12px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
}

.mem-tools-body .mem-maint-item-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.mem-tools-body .mem-maint-title {
  font-size: 16px;
  color: var(--sf-ink);
}

.mem-tools-body .mem-maint-meta {
  font-size: 15px;
  color: var(--sf-ink-2);
  line-height: 1.5;
  word-break: break-word;
}

.mem-tools-body .mem-maint-confirm {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: 10px;
  border: 1px solid var(--sf-danger-border, var(--sf-border));
  background: var(--sf-danger-soft, var(--sf-surface-subtle));
}

.mem-tools-body .mem-ai-result {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: 12px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
}

.mem-tools-body .mem-ai-draft-text {
  white-space: pre-wrap;
  max-height: 220px;
  overflow-y: auto;
  font-size: 15px;
  line-height: 1.6;
  color: var(--sf-ink);
}

/* ---- IN-046: reused constellation drawing engine inside the memory graph lens ---- */
.mem-workspace .mem-cgraph {
  position: relative;
  isolation: isolate;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.mem-workspace .mem-cgraph-ambient {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  overflow: hidden;
}

.mem-workspace .mem-cgraph-ambient .n1k-ambient {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}

.mem-workspace .mem-cgraph[data-cgraph-theme="abyss"] .mem-cgraph-ambient .n1k-ambient {
  filter: saturate(0.8) brightness(0.61) hue-rotate(10deg);
}

.mem-workspace .mem-cgraph > .mem-graph-toolbar,
.mem-workspace .mem-cgraph > .mem-graph-count,
.mem-workspace .mem-cgraph > .mem-cgraph-stage,
.mem-workspace .mem-cgraph > .mem-graph-more,
.mem-workspace .mem-cgraph > .mem-graph-legend,
.mem-workspace .mem-cgraph > .mem-inline-error,
.mem-workspace .mem-cgraph > .mem-corpus-empty,
.mem-workspace .mem-cgraph > .mem-origin-card {
  position: relative;
  z-index: 1;
}

.mem-workspace .mem-cgraph .mem-graph-toolbar {
  background: transparent;
  border-bottom-color: var(--n1k-g-line);
  color: var(--n1k-g-ink);
}

.mem-workspace .mem-cgraph .mem-tag-meta,
.mem-workspace .mem-cgraph .mem-graph-count {
  color: var(--n1k-g-sub);
}

.mem-workspace .mem-cgraph .mem-graph-stage {
  background: transparent;
}

.mem-workspace .mem-cgraph .mem-graph-svg-wrap {
  background: transparent;
  border: none;
  border-radius: 0;
  min-height: 420px;
}

.mem-workspace .mem-cgraph .mem-cgraph-svg {
  display: block;
  width: 100%;
  height: 100%;
  min-height: 420px;
  overflow: hidden;
}

.mem-workspace .mem-cgraph .mem-cgraph-node {
  outline: none;
  transition: opacity 0.23s ease;
}

.mem-workspace .mem-cgraph .mem-cgraph-node:hover,
.mem-workspace .mem-cgraph .mem-cgraph-node:focus-visible {
  filter: drop-shadow(0 0 5px currentColor) brightness(1.08);
}

.mem-workspace .mem-cgraph .mem-cgraph-node:focus-visible {
  outline: 2px solid var(--n1k-g-active);
  outline-offset: 2px;
}

.mem-workspace .mem-cgraph .mem-cgraph-caption rect {
  fill: var(--n1k-g-label-bg);
  stroke-opacity: 0.8;
}

.mem-workspace .mem-cgraph .mem-cgraph-caption:hover rect {
  stroke-opacity: 1;
}

.mem-workspace .mem-cgraph .mem-cgraph-caption text {
  paint-order: stroke;
  stroke: var(--n1k-g-label-bg);
  stroke-width: 3px;
  fill: var(--n1k-g-label-fg);
  pointer-events: none;
}

.mem-workspace .mem-cgraph .mem-cgraph-pulse {
  animation: mem-cgraph-flow 5s linear infinite;
  pointer-events: none;
}

@keyframes mem-cgraph-flow {
  to { stroke-dashoffset: -90; }
}

.mem-workspace .mem-cgraph .n1k-contours {
  opacity: 0.42;
}

.mem-workspace .mem-cgraph .mem-graph-legend {
  background: transparent;
  border-top-color: var(--n1k-g-line);
  color: var(--n1k-g-ink);
}

.mem-workspace .mem-cgraph .mem-graph-info {
  background: var(--sf-surface);
  color: var(--sf-ink);
}

.mem-workspace .mem-cgraph-state {
  position: relative;
  z-index: 1;
  margin: 16px;
}

/* ---- dual constellation panes (reuses GraphCanvas markup / tokens) ---- */
.mem-workspace .mem-cgraph > .mem-cgraph-count-row {
  position: relative;
  z-index: 1;
  padding: 0 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.mem-workspace .mem-cgraph .mem-cgraph-count-row .mem-graph-count {
  margin: 4px 0 2px;
  font-size: 15px;
  line-height: 1.5;
}

.mem-workspace .mem-cgraph .mem-cgraph-cap {
  font-size: 15px;
  line-height: 1.5;
  color: var(--n1k-g-sub);
}

.mem-workspace .mem-cgraph .mem-cgraph-hint {
  color: var(--n1k-g-sub);
  font-size: 15px;
}

.mem-workspace .mem-cgraph .mem-cgraph-mobile {
  /* Above the opaque ambient canvas (z-index 0) so narrow switch buttons stay visible. */
  position: relative;
  z-index: 1;
  display: none;
}

.mem-workspace .mem-cgraph .mem-graph-stage {
  display: flex;
  gap: 12px;
  flex: 1 1 0;
  min-height: 0;
  padding: 4px 14px 6px;
  background: transparent;
}

.mem-workspace .mem-cgraph .mem-cgraph-sea {
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  display: flex;
  border-radius: 12px;
}

.mem-workspace .mem-cgraph .mem-g2grid {
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 8px;
}

.mem-workspace .mem-cgraph .mem-g2pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  padding: 8px 10px;
  position: relative;
}

.mem-workspace .mem-cgraph .mem-g2head {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  flex: none;
}

.mem-workspace .mem-cgraph .mem-g2pane[data-side="memory"] .mem-g2head {
  align-items: flex-end;
  text-align: right;
}

.mem-workspace .mem-cgraph .mem-g2-title {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  max-width: 100%;
}

.mem-workspace .mem-cgraph .mem-g2-name {
  font-size: 18px;
  line-height: 1.3;
  font-weight: 650;
  color: var(--n1k-g-strong);
}

.mem-workspace .mem-cgraph .mem-g2-count {
  font-size: 15px;
  line-height: 22px;
  color: var(--n1k-g-sub);
  overflow-wrap: anywhere;
}

.mem-workspace .mem-cgraph .mem-g2-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.mem-workspace .mem-cgraph .mem-g2pane[data-side="memory"] .mem-g2-tools {
  justify-content: flex-end;
}

.mem-workspace .mem-cgraph .mem-g2-zoom {
  font-size: 15px;
  min-width: 46px;
  text-align: center;
  color: var(--n1k-g-tool-ink);
}

.mem-workspace .mem-cgraph .mem-g2-focus-note {
  font-size: 15px;
  line-height: 1.45;
  color: var(--n1k-g-sub);
}

.mem-workspace .mem-cgraph .mem-g2-viewport {
  position: relative;
  flex: 1 1 0;
  min-height: 0;
}

.mem-workspace .mem-cgraph .mem-g2-viewport .n1k-gsvg {
  display: block;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

.mem-workspace .mem-cgraph .mem-g2-viewport .n1k-gnode {
  cursor: pointer;
  outline: none;
}

.mem-workspace .mem-cgraph .mem-g2-viewport .n1k-gnode:focus-visible {
  outline: 2px solid var(--n1k-g-active);
  outline-offset: 2px;
}

.mem-workspace .mem-cgraph .mem-g2-viewport .n1k-gpulse {
  animation: mem-cgraph-flow 5s linear infinite;
  pointer-events: none;
}

.mem-workspace .mem-cgraph .mem-g2-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: 100%;
  height: 100%;
  text-align: center;
  padding: 12px;
}

.mem-workspace .mem-cgraph .mem-g2-empty span {
  font-size: 15px;
  color: var(--n1k-g-strong);
  background: var(--n1k-g-note-bg);
  padding: 8px 12px;
  border-radius: 8px;
}

.mem-workspace .mem-cgraph .mem-g2-empty-actions button {
  font-size: 15px;
  min-height: 32px;
  padding: 4px 12px;
  border-radius: 6px;
  border: 1px solid var(--n1k-g-tool-border);
  background: var(--n1k-g-tool-bg);
  color: var(--n1k-g-tool-ink);
  cursor: pointer;
}

.mem-workspace .mem-cgraph .mem-g2-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 6px;
  padding: 4px 10px;
  border-radius: 8px;
  background: var(--n1k-g-foot-bg);
  color: var(--n1k-g-foot-ink);
  font-size: 15px;
}

.mem-workspace .mem-cgraph .mem-g2pane[data-side="memory"] .mem-g2-foot {
  flex-direction: row-reverse;
}

.mem-workspace .mem-cgraph .mem-g2-foot .n1k-g2count,
.mem-workspace .mem-cgraph .mem-g2-limit {
  font-size: 15px;
  color: inherit;
}

.mem-workspace .mem-cgraph .mem-graph-legend {
  flex-wrap: wrap;
  gap: 10px 16px;
}

.mem-workspace .mem-cgraph .mem-legend-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 3px 10px;
  border: 1px solid var(--n1k-g-line);
  border-radius: 999px;
}

.mem-workspace .mem-cgraph .mem-legend-group strong {
  font-size: 15px;
  font-weight: 650;
}

.mem-workspace .mem-cgraph .mem-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 15px;
}

.mem-workspace .mem-cgraph .mem-graph-info {
  flex: 0 0 304px;
  width: 304px;
  min-height: 0;
  overflow-y: auto;
}

@media (max-width: 900px) {
  .mem-workspace .mem-cgraph .mem-graph-stage {
    flex-direction: column;
  }
  .mem-workspace .mem-cgraph .mem-cgraph-mobile {
    display: flex;
    gap: 8px;
    padding: 4px 16px;
  }
  .mem-workspace .mem-cgraph .mem-cgraph-mobile button {
    flex: 1;
    min-height: 32px;
    font-size: 15px;
    border: 1px solid var(--n1k-g-tool-border);
    border-radius: 8px;
    background: var(--n1k-g-tool-bg);
    color: var(--n1k-g-tool-ink);
  }
  .mem-workspace .mem-cgraph .mem-cgraph-mobile button[aria-pressed="true"] {
    border-color: var(--n1k-g-accent);
    font-weight: 700;
  }
  .mem-workspace .mem-cgraph[data-mobile="knowledge"] .mem-g2pane[data-side="memory"],
  .mem-workspace .mem-cgraph[data-mobile="memory"] .mem-g2pane[data-side="knowledge"] {
    display: none;
  }
  .mem-workspace .mem-cgraph .mem-g2grid {
    grid-template-columns: minmax(0, 1fr);
  }
  /* Keep a real star-canvas viewport when the detail card takes vertical room:
     head (~85px) + foot/padding (~62px) + >=120px viewport fits inside this floor. */
  .mem-workspace .mem-cgraph .mem-cgraph-sea {
    min-height: 280px;
  }
  .mem-workspace .mem-cgraph .mem-g2-viewport {
    min-height: 120px;
  }
  /* The detail card may shrink and scrolls internally instead of crushing the canvas to 0px. */
  .mem-workspace .mem-cgraph .mem-graph-info {
    flex: 0 1 auto;
    width: 100%;
    max-height: 176px;
  }
}

/* Knowledge-memory dual-library switch & AI memory list/editor */
.mem-lib-switch {
  flex: none;
  min-width: 0;
}

.mem-lib-switch .sf-ui-tabs-track {
  width: 100%;
  display: flex;
}

.mem-lib-switch .sf-ui-tab {
  flex: 1 1 0;
  justify-content: center;
  font-size: 15px;
  white-space: nowrap;
}

.mem-aimem-filters {
  flex: none;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 6px;
  min-width: 0;
}

.mem-aimem-filters .sf-select-trigger {
  font-size: 15px;
  min-width: 0;
  padding-inline: 8px;
}

.mem-aimem-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 0 4px;
}

.mem-aimem-group {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.mem-aimem-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--sf-ink-2);
  line-height: 22px;
}

.mem-aimem-item {
  appearance: none;
  width: 100%;
  border: 1px solid transparent;
  background: transparent;
  border-radius: 8px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  text-align: left;
  cursor: pointer;
  color: var(--sf-ink);
  min-width: 0;
}

.mem-aimem-item:hover {
  background: var(--sf-surface-subtle);
}

.mem-aimem-item[data-active="true"] {
  background: var(--sf-accent-soft);
  border-color: var(--sf-accent-border);
}

.mem-aimem-item-title {
  width: 100%;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--sf-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mem-aimem-item[data-active="true"] .mem-aimem-item-title {
  color: var(--sf-accent);
}

.mem-aimem-item-sub {
  font-size: 15px;
  line-height: 20px;
  color: var(--sf-ink-3);
}

.mem-aimem-item[data-ai-visible="false"] .mem-aimem-item-sub {
  color: var(--sf-warn);
}

.mem-aimem-foot-note {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-3);
}

.mem-aimem-meta {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
  padding: 8px 22px;
  border-bottom: 1px solid var(--sf-hairline);
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  background: var(--sf-surface);
}

.mem-aimem-switch-wrap {
  display: inline-flex;
  align-items: center;
}

.mem-aimem-switch-wrap .sf-ui-switch-control {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
}

.mem-aimem-switch-wrap .sf-ui-switch-label {
  font-size: 15px;
  line-height: 22px;
}

.mem-aimem-form-meta {
  flex: none;
  display: grid;
  grid-template-columns: minmax(130px, 0.8fr) minmax(130px, 0.8fr) minmax(160px, 1.4fr);
  gap: 10px;
  align-items: end;
  padding: 10px 22px;
  border-bottom: 1px solid var(--sf-hairline);
  background: var(--sf-surface);
}

.mem-aimem-form-field {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.mem-aimem-form-label {
  font-size: 15px;
  line-height: 20px;
  color: var(--sf-ink-2);
}

.mem-aimem-form-field .sf-select-trigger {
  font-size: 15px;
}

.mem-aimem-empty-inner {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  padding: 28px;
  text-align: center;
}

.mem-reveal-hit {
  background: var(--mem-highlight-bg, var(--sf-accent-soft));
  border-radius: 8px;
  transition: background 200ms ease;
}

@media (max-width: 1100px) {
  .mem-aimem-form-meta {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .mem-aimem-tags-field {
    grid-column: 1 / -1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .mem-workspace *,
  .mem-workspace *::before,
  .mem-workspace *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
`;
