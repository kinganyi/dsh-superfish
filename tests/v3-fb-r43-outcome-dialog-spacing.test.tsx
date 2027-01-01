// @vitest-environment jsdom
/**
 * R-43（IN-2026-12-29-005）：右侧栏「项目成果 → + 提出成果需求」弹窗留白修复。
 *
 * 根因：OutcomeRequestDialog 用 SfDialog + `pf-root pf-pop`，而 `projectStyles` 里为左右分栏
 * sheet（`.pf-sheet` 自带内边距）设计的 `.pf-pop` 规则把 `.sf-dialog-body` 与
 * `.pf-dialog-body` 的 padding 都清零了；表单直接贴弹窗左右边框，标题下的分隔线顶着第一个字段。
 *
 * 锁定验收点：
 *  1. 弹窗面板挂专属类 `pf-outcome-request`（保留 pf-root / pf-pop / SfDialog 结构）；
 *  2. 留白规则只追加在 projectStyles 末尾、全部限定 `.pf-outcome-request`，旧 `.pf-pop` 零内边距
 *     规则原样保留（不伤项目主页 `.pf-compose` 共用表单与目标弹窗）；
 *  3. 主滚动体 `.sf-dialog-body` 的 padding 胜出值为 `20px 24px 20px`（水平 24 / 上 20 / 下 20），
 *     胜出规则特异性高于且位置晚于旧 `.sf-root.sf-dialog-portal-root .sf-dialog-panel.pf-pop > .sf-dialog-body`；
 *  4. 内层 `.pf-dialog-body` 保持 0 内边距（只让外层承担一次缩进，避免双倍留白），表单垂直 gap 用
 *     `var(--flow, 16px)`，底部按钮行额外呼吸；
 *  5. 窄屏（≤600px 宽或 ≤620px 高）水平收敛 16px（与 windowStyles 的 `--inset` 行为一致），
 *     顶部仍保留 ≥20px，分隔线到首个字段不因窄屏重新贴回去。
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OutcomeRequestDialog } from "../src/client/sidebar-rail/OutcomeRequestDialog.tsx";
import { projectStyles } from "../src/client/stage-n1/project-follow/styles.ts";
import { windowStyles } from "../src/client/atelier/windowStyles.ts";

afterEach(() => {
  cleanup();
});

interface CssRule {
  /** Enclosing `@media` prelude (empty for top-level rules). */
  readonly media: string;
  readonly selector: string;
  readonly body: string;
  /** Source order in the expanded rule list (media inner rules keep their position). */
  readonly order: number;
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function splitSelectorList(prelude: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < prelude.length; i += 1) {
    const ch = prelude[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(prelude.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = prelude.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/** Tiny brace-aware CSS rule reader: top-level rules + one level of `@media` nesting. */
function parseRules(input: string, media = ""): CssRule[] {
  const css = stripComments(input);
  const rules: CssRule[] = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf("{", i);
    if (open === -1) break;
    const prelude = css.slice(i, open).trim();
    if (prelude.startsWith("@")) {
      let depth = 0;
      let j = open;
      for (; j < css.length; j += 1) {
        if (css[j] === "{") depth += 1;
        else if (css[j] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      if (prelude.startsWith("@media")) {
        const base = rules.length;
        rules.push(...parseRules(css.slice(open + 1, j), prelude).map(rule => ({ ...rule, order: base + rule.order })));
      }
      i = j + 1;
      continue;
    }
    const close = css.indexOf("}", open);
    if (close === -1) break;
    const body = css.slice(open + 1, close).trim();
    for (const selector of splitSelectorList(prelude)) {
      rules.push({ media, selector, body, order: rules.length });
    }
    i = close + 1;
  }
  return rules;
}

/** Class/attribute/pseudo-class count (enough for the simple compound selectors compared here). */
function classSpecificity(selector: string): number {
  const classes = selector.match(/\.[A-Za-z_][\w-]*/g) ?? [];
  const attrs = selector.match(/\[[^\]]+\]/g) ?? [];
  const pseudos = selector.match(/:(?!:)[A-Za-z-]+/g) ?? [];
  return classes.length + attrs.length + pseudos.length;
}

function declaration(body: string, property: string): string | undefined {
  const match = body.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, "i"));
  return match?.[1]?.trim();
}

/** Expand a 1/2/3/4-value padding shorthand to [top, right, bottom, left]. */
function expandPadding(value: string): [number, number, number, number] {
  const parts = value.trim().split(/\s+/).map(part => Number.parseFloat(part));
  if (parts.length === 1) return [parts[0]!, parts[0]!, parts[0]!, parts[0]!];
  if (parts.length === 2) return [parts[0]!, parts[1]!, parts[0]!, parts[1]!];
  if (parts.length === 3) return [parts[0]!, parts[1]!, parts[2]!, parts[1]!];
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

/** The declaration that wins for a set of candidate rules: highest specificity, then later source order. */
function winner(rules: readonly CssRule[]): CssRule | undefined {
  return [...rules].sort((a, b) =>
    classSpecificity(b.selector) - classSpecificity(a.selector) || b.order - a.order)[0];
}

const RULES = parseRules(projectStyles);
const SCOPED = RULES.filter(rule => rule.selector.includes(".pf-outcome-request"));

describe("R-43 右侧栏「提出成果需求」弹窗留白", () => {
  it("1) 弹窗面板挂专属类 pf-outcome-request，保留 pf-root / pf-pop 与 SfDialog 既有结构", () => {
    render(<OutcomeRequestDialog projectId={null} onClose={() => {}} onSaved={() => {}} />);
    const dialog = screen.getByRole("dialog");
    for (const cls of ["sf-dialog-panel", "pf-root", "pf-pop", "pf-outcome-request"]) {
      expect(dialog.classList.contains(cls), `dialog 缺少 ${cls}`).toBe(true);
    }
    expect(dialog.getAttribute("data-sf-layout")).toBe("editor");
    // SfDialog 的 portal 根同时带 sf-dialog-portal-root 与 sf-root（新规则按此二者覆盖 .pf-pop 旧规则）。
    expect(dialog.closest(".sf-dialog-portal-root.sf-root")).toBeTruthy();
    expect(dialog.querySelector(".sf-dialog-head h2")?.textContent).toBe("提出成果需求");
    const outerBody = dialog.querySelector(".sf-dialog-body");
    expect(outerBody?.parentElement).toBe(dialog);
    const innerBody = Array.from(outerBody?.children ?? []).find(el => el.classList.contains("pf-dialog-body"));
    expect(innerBody, "SfDialog 的 .sf-dialog-body 内应仍是 .pf-dialog-body").toBeTruthy();
    expect(dialog.querySelector(".sf-dialog-head .sf-dialog-subtitle")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("当前会话尚未关联项目");
  });

  it("2) 留白规则只追加在 projectStyles 末尾且全部限定 .pf-outcome-request，旧 .pf-pop 规则原样保留", () => {
    // 旧规则字节级保持（未改写既有规则）：零内边距的 .pf-pop 规则是给自带内边距的 .pf-sheet 用的。
    expect(projectStyles).toContain(
      ".sf-root.sf-dialog-portal-root .sf-dialog-panel.pf-pop > .sf-dialog-body{padding:0;gap:0;overflow:auto;scrollbar-gutter:auto}");
    expect(projectStyles).toContain(".sf-dialog-panel.pf-pop .sf-dialog-body{padding:0;overflow:auto;scrollbar-gutter:auto}");
    expect(projectStyles).toContain(".pf-pop .pf-dialog-body{max-height:none;min-height:0;overflow:visible;padding:0}");
    // 共用表单的 .pf-compose 规则未被动过（项目主页不受影响）。
    expect(projectStyles).toContain(".pf-compose {padding:var(--pf-gap); gap:24px}");
    expect(projectStyles).toContain(".pf-compose .pf-requirement {width:min(100%,760px); gap:20px}");

    expect(SCOPED.length).toBeGreaterThan(0);
    const legacy = RULES.filter(rule => !rule.selector.includes(".pf-outcome-request"));
    const firstScoped = Math.min(...SCOPED.map(rule => rule.order));
    const lastLegacy = Math.max(...legacy.map(rule => rule.order));
    expect(firstScoped, "专属规则必须全部出现在既有规则之后（仅追加）").toBeGreaterThan(lastLegacy);
    for (const rule of SCOPED) {
      expect(rule.selector).toContain(".sf-dialog-panel.pf-pop.pf-outcome-request");
      expect(rule.selector.startsWith(".pf-requirement")).toBe(false);
    }
  });

  it("3) 主滚动体 .sf-dialog-body 的 padding 胜出值为 20px 24px 20px，特异性高于且晚于旧零内边距规则", () => {
    const scrollerRules = RULES.filter(rule =>
      rule.media === ""
      && /(^|[\s>])\.sf-dialog-body$/.test(rule.selector.trim())
      && rule.selector.includes(".sf-dialog-panel")
      && !rule.selector.includes(".pf-dialog-body")
      && declaration(rule.body, "padding") !== undefined);
    expect(scrollerRules.length).toBeGreaterThanOrEqual(3);

    const legacyOuter = scrollerRules.find(rule =>
      rule.selector === ".sf-root.sf-dialog-portal-root .sf-dialog-panel.pf-pop > .sf-dialog-body");
    expect(legacyOuter, "既有 portal 级 .pf-pop 规则应原样保留").toBeTruthy();
    expect(declaration(legacyOuter!.body, "padding")).toBe("0");

    const portalScoped = scrollerRules.find(rule =>
      rule.selector === ".sf-root.sf-dialog-portal-root .sf-dialog-panel.pf-pop.pf-outcome-request > .sf-dialog-body");
    const plainScoped = scrollerRules.find(rule =>
      rule.selector === ".sf-dialog-panel.pf-pop.pf-outcome-request > .sf-dialog-body");
    expect(portalScoped, "需有带 .sf-root.sf-dialog-portal-root 前缀的专属规则").toBeTruthy();
    expect(plainScoped, "需有不依赖 portal 根 .sf-root 的专属规则兜底").toBeTruthy();

    // 无论 portal 根是否带 .sf-root，专属规则的特异性都严格高于旧规则。
    expect(classSpecificity(portalScoped!.selector)).toBeGreaterThan(classSpecificity(legacyOuter!.selector));
    const legacyPlain = scrollerRules.find(rule => rule.selector === ".sf-dialog-panel.pf-pop .sf-dialog-body");
    expect(legacyPlain).toBeTruthy();
    expect(classSpecificity(plainScoped!.selector)).toBeGreaterThan(classSpecificity(legacyPlain!.selector));

    // 胜出规则（特异性 + 源码顺序）必须落在专属规则上，不能被旧的 padding:0 盖回去。
    const outerWinner = winner(scrollerRules);
    expect(outerWinner?.selector).toBe(portalScoped!.selector);
    expect(outerWinner!.order).toBeGreaterThan(legacyOuter!.order);
    const padding = expandPadding(declaration(outerWinner!.body, "padding")!);
    expect(padding[0]).toBeGreaterThanOrEqual(20); // 顶：分隔线到首个字段 ≥20px
    expect(padding[1]).toBe(24); // 右：24px
    expect(padding[2]).toBeGreaterThanOrEqual(18); // 底：≥18px
    expect(padding[3]).toBe(24); // 左：24px
    expect(declaration(outerWinner!.body, "padding")).toBe("20px 24px 20px");
    // 滚动条槽与滚动定位：稳定留槽且不贴内容。
    expect(declaration(outerWinner!.body, "scrollbar-gutter")).toBe("stable");
    expect(declaration(outerWinner!.body, "overflow")).toBe("auto");
    expect(declaration(outerWinner!.body, "scroll-padding-block")).toBe("20px");
  });

  it("4) 内层 .pf-dialog-body 保持 0 内边距（单层缩进不翻倍），表单 gap 用 --flow，底部按钮行额外留白", () => {
    const innerRules = RULES.filter(rule =>
      rule.selector.includes(".pf-outcome-request")
      && rule.selector.endsWith(".pf-dialog-body")
      && declaration(rule.body, "padding") !== undefined);
    expect(innerRules.length).toBeGreaterThan(0);
    const innerWinner = winner(innerRules);
    expect(innerWinner?.selector).toContain(".pf-outcome-request");
    expect(declaration(innerWinner!.body, "padding")).toBe("0");
    expect(declaration(innerWinner!.body, "overflow")).toBe("visible");
    expect(declaration(innerWinner!.body, "min-height")).toBe("0");
    // 旧 .pf-pop .pf-dialog-body 的 padding:0 特异性低于专属规则，专属规则是唯一胜出者。
    const legacyInner = RULES.find(rule => rule.selector === ".pf-pop .pf-dialog-body");
    expect(legacyInner).toBeTruthy();
    expect(classSpecificity(innerWinner!.selector)).toBeGreaterThan(classSpecificity(legacyInner!.selector));
    expect(innerWinner!.order).toBeGreaterThan(legacyInner!.order);

    const formRule = SCOPED.find(rule => rule.selector.trim().endsWith(".pf-requirement"));
    expect(formRule, "专属表单节奏规则应存在").toBeTruthy();
    expect(declaration(formRule!.body, "gap")).toBe("var(--flow,16px)");

    const actionRule = SCOPED.find(rule => rule.selector.includes(".pf-requirement > .pf-row:last-child"));
    expect(actionRule, "专属底部按钮行规则应存在").toBeTruthy();
    const padTop = Number.parseFloat(declaration(actionRule!.body, "padding-top") ?? "0");
    expect(padTop).toBeGreaterThanOrEqual(4);
  });

  it("5) 窄屏（≤600px 宽或 ≤620px 高）水平收敛 16px 对齐 windowStyles --inset，顶部仍保留 ≥20px", () => {
    const narrowRules = SCOPED.filter(rule => {
      const media = rule.media.replace(/\s+/g, "");
      return media.includes("max-width:600px") && media.includes("max-height:620px")
        && /\.sf-dialog-body$/.test(rule.selector.trim())
        && !rule.selector.includes(".pf-dialog-body");
    });
    expect(narrowRules.length).toBeGreaterThan(0);
    for (const rule of narrowRules) {
      const padding = expandPadding(declaration(rule.body, "padding")!);
      expect(padding[0]).toBeGreaterThanOrEqual(20); // 窄屏下分隔线到首字段仍不贴回
      expect(padding[1]).toBe(16);
      expect(padding[2]).toBeGreaterThanOrEqual(18);
      expect(padding[3]).toBe(16);
    }
    // 与 windowStyles 的 --inset/--flow 窄屏断点保持一致（宽 ≤600 或高 ≤620 时 16px / 12px）。
    expect(windowStyles).toContain("@media(max-width:600px),(max-height:620px){");
    expect(windowStyles).toContain("--inset:16px;--flow:12px");
    expect(windowStyles).toContain("--inset:24px;--flow:16px");
    // 窄屏专属规则的特异性同样高于旧规则，不会被旧 .pf-pop 的 padding:0 盖回。
    const narrowPlain = narrowRules.find(rule =>
      rule.selector.trim() === ".sf-dialog-panel.pf-pop.pf-outcome-request > .sf-dialog-body");
    expect(narrowPlain).toBeTruthy();
    expect(classSpecificity(narrowPlain!.selector)).toBeGreaterThan(
      classSpecificity(".sf-dialog-panel.pf-pop .sf-dialog-body"));
  });
});
