export const aux = `
.sf-inline-edit-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  padding: 1px 4px;
  margin: -1px -4px;
  border-radius: var(--sf-r-micro);
  text-align: left;
  cursor: text;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border-bottom: 1px dashed transparent;
  transition: background var(--sf-dur-fast) var(--sf-ease), border-color var(--sf-dur-fast) var(--sf-ease);
}
.sf-inline-edit-btn:hover:not(:disabled) {
  background: var(--sf-surface-hover);
  border-bottom-color: rgba(var(--sf-zone-rgb), 0.48);
}

.sf-confirm-trigger[aria-expanded=true] {
  background: var(--sf-danger-soft);
  color: var(--sf-danger);
  border-color: var(--sf-danger-border);
}
.sf-confirm-wrap {
  position: fixed;
  inset: auto;
  z-index: 1200;
  margin: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px;
  width: max-content;
  overflow: auto;
  border-radius: 9px;
  background: var(--sf-surface);
  border: 1px solid var(--sf-border);
  box-shadow: var(--sf-shadow-md);
  color: var(--sf-ink);
  font: 13px/1.5 var(--sf-font-sans);
}
.sf-confirm-wrap .sf-btn { white-space: normal; overflow-wrap: anywhere; }
.sf-confirm-wrap .sf-btn:first-child { flex: none; }
.sf-confirm-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: var(--sf-danger);
  transform-origin: left center;
  animation: sf-confirm-countdown 4s linear forwards;
}
@keyframes sf-confirm-countdown { from { transform: scaleX(1); } to { transform: scaleX(0); } }

.sf-lane-row {
  padding: 9px 12px;
  border-top: 1px solid var(--sf-hairline);
  border-left: 2px solid transparent;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: background var(--sf-dur-fast) var(--sf-ease), border-left-color var(--sf-dur-fast) var(--sf-ease);
}
.sf-lane-row:first-child { border-top: 0; }
.sf-lane-row:hover {
  background: var(--sf-surface-hover);
  border-left-color: var(--sf-zone-accent);
}
.sf-lane-row[data-archived="true"] { opacity: 0.52; }

.sf-lane-head {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.sf-lane-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--sf-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sf-lane-sessions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.sf-session-chip {
  appearance: none;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-well);
  color: var(--sf-ink-2);
  font: inherit;
  font-size: 13px;
  padding: 2px 7px;
  border-radius: var(--sf-r-micro);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: border-color var(--sf-dur-fast) var(--sf-ease), color var(--sf-dur-fast) var(--sf-ease), background var(--sf-dur-fast) var(--sf-ease);
}
.sf-session-chip:hover {
  border-color: rgba(var(--sf-zone-rgb), 0.45);
  color: var(--sf-zone-accent);
  background: var(--sf-zone-soft);
}

/* Alert Strip inside Left Column (Crisp 2px–3px) */
.sf-alert-strip {
  border-left: 2.5px solid var(--sf-zone-accent);
  padding: 6px 10px;
  background: var(--sf-surface-subtle);
  border-radius: 0 var(--sf-r-ctrl) var(--sf-r-ctrl) 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: background var(--sf-dur-fast) var(--sf-ease);
}
.sf-alert-strip[data-tone="danger"] { border-left-color: var(--sf-danger); background: var(--sf-danger-soft); }
.sf-alert-strip[data-tone="warn"] { border-left-color: var(--sf-warn); background: var(--sf-warn-soft); }

.sf-section-band {
  padding: 10px 14px;
  border-bottom: 1px solid var(--sf-hairline);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.sf-section-band:last-child { border-bottom: 0; }
.sf-kpi-strip {
  display: flex;
  align-items: stretch;
  border-bottom: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  flex-shrink: 0;
  overflow-x: auto;
}
.sf-kpi-cell {
  flex: 1 0 110px;
  padding: 7px 12px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  border-right: 1px solid var(--sf-hairline);
}
.sf-kpi-cell:last-child { border-right: 0; }
.sf-kpi-label {
  font-size: 13px;
  color: var(--sf-ink-3);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.sf-kpi-val {
  font-family: var(--sf-font-mono);
  font-size: 22px;
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: -0.02em;
  color: var(--sf-ink);
}

/* Tactical Queue Row (Evolution Triage / Ledger / Audit / Session) */
.sf-queue-row {
  width: 100%;
  text-align: left;
  appearance: none;
  border: 0;
  border-bottom: 1px solid var(--sf-hairline);
  border-left: 2.5px solid transparent;
  background: transparent;
  color: var(--sf-ink);
  font: inherit;
  padding: 9px 12px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: background var(--sf-dur-fast) var(--sf-ease), border-left-color var(--sf-dur-fast) var(--sf-ease);
}
.sf-queue-row:hover {
  background: var(--sf-surface-hover);
  border-left-color: rgba(var(--sf-zone-rgb), 0.45);
}
.sf-queue-row[data-active="true"] {
  background: var(--sf-zone-soft);
  border-left-color: var(--sf-zone-accent);
}
.sf-queue-row[data-urgent="true"] {
  border-left-color: var(--sf-danger);
}

/* Chip Filter Bar */
.sf-chip-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.sf-chip {
  appearance: none;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-well);
  color: var(--sf-ink-2);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  padding: 3px 8px;
  border-radius: var(--sf-r-micro);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: all var(--sf-dur-fast) var(--sf-ease);
}
.sf-chip:hover { border-color: rgba(var(--sf-zone-rgb), 0.42); color: var(--sf-ink); }
.sf-chip[data-active="true"] {
  background: var(--sf-zone-soft);
  border-color: rgba(var(--sf-zone-rgb), 0.42);
  color: var(--sf-zone-accent);
  font-weight: 600;
}

/* Living BOT Entity Nameplate & Function Module Loadout Slot */
.sf-entity-row {
  width: 100%;
  text-align: left;
  appearance: none;
  border: 0;
  border-bottom: 1px solid var(--sf-hairline);
  border-left: 2.5px solid transparent;
  background: transparent;
  color: var(--sf-ink);
  font: inherit;
  padding: 10px 12px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: background var(--sf-dur-fast) var(--sf-ease), border-left-color var(--sf-dur-fast) var(--sf-ease);
}
.sf-entity-row:hover { background: var(--sf-surface-hover); }
.sf-entity-row[data-active="true"] {
  background: var(--sf-zone-soft);
  border-left-color: var(--sf-zone-accent);
}
.sf-rack-slot {
  padding: 9px 11px;
  border: 1px solid var(--sf-hairline);
  border-left: 2.5px solid var(--sf-border-strong);
  border-radius: var(--sf-r-ctrl);
  background: var(--sf-surface-subtle);
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: border-color var(--sf-dur-fast) var(--sf-ease), background var(--sf-dur-fast) var(--sf-ease);
}
.sf-rack-slot:hover {
  border-color: rgba(var(--sf-zone-rgb), 0.42);
  background: var(--sf-surface);
}
.sf-rack-slot[data-equipped="true"] {
  border-left-color: var(--sf-zone-accent);
  background: var(--sf-surface);
}
.sf-verdict-dock {
  flex-shrink: 0;
  padding: 10px 14px;
  border-top: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
/* ═══ 双层点阵虎鲸：背景底层 + 近顶前景覆盖层 ═══
   两层共享一份解码后的图集像素与同一条 rAF 时间轴（见 components/whale/renderer.ts）；
   这里只管光学：层级、混合、浓度、穿透。前景层绝不加 backdrop-filter —— 一旦自带滤镜，
   就会把下方内容整体重新采样成一块毛玻璃，把「水印」变成「挡板」。 */
.sf-ambient-foreground {
  position: absolute;
  inset: 0;
  z-index: 10;
  pointer-events: none;
  user-select: none;
  overflow: hidden;
  contain: paint;
}
.sf-whale-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  pointer-events: none;
  filter: grayscale(1);
  font-family: var(--sf-font-mono);
}

/* 背景底层：深海大轮廓，永远在玻璃卡片之下 */
.sf-whale-canvas--bg {
  z-index: 0;
  color: var(--sf-ink-2);
  --sf-whale-code-ink: var(--sf-ink);
  opacity: 0.24;
}
.sf-root[data-theme="dark"] .sf-whale-canvas--bg {
  color: var(--sf-ink-2);
  --sf-whale-code-ink: var(--sf-ink);
  opacity: 0.26;
}

/* 近顶前景层：亮色正片叠底压住抢字风险，深色屏幕混合只提亮不糊底 */
.sf-whale-canvas--fg {
  color: var(--sf-ink-2);
  --sf-whale-code-ink: var(--sf-ink);
  opacity: 0.07;
  mix-blend-mode: multiply;
}
.sf-root[data-theme="dark"] .sf-whale-canvas--fg {
  color: #c2d6ff;
  --sf-whale-code-ink: #eef4ff;
  opacity: 0.08;
  mix-blend-mode: screen;
}

/* prefers-reduced-motion: reduce 不隐藏容器，也不动透明度 ——
   renderer 在与其同一份 matchMedia 上静默不播，并监听 change 即时停绘，
   所以这里没有任何 display:none，布局不会在两套规则之间跳动。 */

/* Reduced motion */
@media (prefers-reduced-motion: reduce) {
  .sf-root *, .sf-root *::before, .sf-root *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
`;
