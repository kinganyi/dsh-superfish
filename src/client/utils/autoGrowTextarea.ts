/**
 * 让 `.sf-textarea` 随内容自动增高、超过上限后内部滚动（`src/client/utils/autoGrowTextarea.ts`）。
 *
 * 增高本身由 CSS `field-sizing: content` + `max-height` 完成：内容一变（包括 React 程序化
 * 清空 value）浏览器自动重算高度，无需逐块绑 onInput。这里只补一件事——`field-sizing: content`
 * 会忽略 `rows`，空 textarea 会被压成一行，所以按 `rows × 行高 + 上下 padding` 给每块补
 * `min-height`，维持它原本的初始高度。
 */
export function installTextareaAutoGrow(root: HTMLElement): () => void {
  const sync = (ta: HTMLTextAreaElement): void => {
    if (!ta.classList.contains("sf-textarea") || ta.closest(".sf-chat")) return;
    const rows = Number(ta.getAttribute("rows"));
    if (!Number.isFinite(rows) || rows <= 0) return;
    const cs = getComputedStyle(ta);
    const lh = parseFloat(cs.lineHeight) || 24;
    const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const min = Math.round(rows * lh + pad + 2);
    if (Math.abs((parseFloat(ta.style.minHeight) || 0) - min) > 1) {
      ta.style.minHeight = `${min}px`;
    }
  };
  const scan = (): void => {
    for (const ta of root.querySelectorAll("textarea.sf-textarea")) {
      sync(ta as HTMLTextAreaElement);
    }
  };
  scan();
  const mo = new MutationObserver(records => {
    for (const change of records) {
      if (change.type === "attributes" && change.target instanceof HTMLTextAreaElement) sync(change.target);
      for (const node of change.addedNodes) {
        if (node instanceof HTMLTextAreaElement) sync(node);
        else if (node instanceof HTMLElement) node.querySelectorAll<HTMLTextAreaElement>("textarea.sf-textarea").forEach(sync);
      }
    }
  });
  mo.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["rows", "class"],
  });
  window.addEventListener("resize", scan);
  return () => {
    mo.disconnect();
    window.removeEventListener("resize", scan);
  };
}
