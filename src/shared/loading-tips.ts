/**
 * Loading tips pure model (`src/shared/loading-tips.ts`).
 *
 * Single source of truth shared by the host settings routes (`/loading-tips`)
 * and the browser store / settings editor. No Node or DOM access here.
 *
 * Two validation levels on purpose ("write strict, read wide, filter on display"):
 *  - `normalizeLoadingTips` is the strict write/update gate: 2–20 visible chars per tip.
 *  - `sanitizeStoredLoadingTips` is the tolerant read gate for already-stored legacy
 *    lists (which may still hold old 21–80 char sentences from before the 20-char cap):
 *    it keeps those rows so the settings editor can show and slim them instead of
 *    silently replacing the user's custom list with defaults. Display code must
 *    filter with `countTipVisibleChars` and never render an over-long sentence.
 */

export const LOADING_TIPS_MAX_ITEMS = 60;
/** Maximum length of one tip, counted in visible characters (whitespace ignored, punctuation counts). */
export const LOADING_TIPS_MAX_LENGTH = 20;
export const LOADING_TIPS_MIN_LENGTH = 2;
/** Legacy stored rows are kept up to this raw code-point cap to protect the editor from corrupt data. */
export const LOADING_TIPS_STORED_ITEM_MAX_LENGTH = 80;

/**
 * Built-in tips. Every sentence was verified against the shipped UI copy in
 * `src/client`; each has 11–14 visible characters so it fits one line even in
 * the narrowest spectate window (≈254 CSS px content width at 15px).
 */
export const BUILTIN_LOADING_TIPS: readonly string[] = Object.freeze([
  "右栏分资料便签成果与模式四页",
  "成果页可原地提出成果需求",
  "旁观只留最后点开的那个窗",
  "旁观窗按 Esc 或点外部关闭",
  "旁观窗拖边改尺寸会被记住",
  "目标正文修改前可看排版预览",
  "伙伴详情里可搜索挂载职能",
  "项目资料可直接登记本地路径",
  "顶栏星标可打开仓库主页",
  "凭据条目默认只显示元信息",
  "主题可跟随 DSH 或手动明暗",
  "免打扰模式只留导航角标",
  "自动代答不代回工作线问题",
  "悬浮球可在交互偏好开启",
  "转发可先放草稿核对再发",
  "划选文字可直接转发文本",
  "便签支持标签筛选与搜索",
  "知识库回收站可恢复误删",
  "知识图谱可切层深与缩放",
  "文档自动保存未保存会提醒",
  "审计账本只读点击才读取",
  "关键成果页可提交交付证据",
  "右栏可一键绑定当前会话",
  "输入法选字时 Esc 不误关弹窗",
  "文件转发可选草稿或直接发",
  "项目目标页可直接讨论目标",
  "加载提示可在偏好里修改",
  "加载提示可一键恢复默认",
]);

/**
 * Invisible format characters that never produce a visible glyph and therefore are
 * ignored by `countTipVisibleChars`. Both write and read cleaning strip them so they
 * cannot be persisted as invisible padding.
 */
const INVISIBLE_TIP_CHARS = /[\u200B\u2060\uFEFF]+/g;

/** Strip invisible format characters, then NFC-normalize (the counting form). */
function stripInvisibleTipChars(raw: string): string {
  return raw.replace(INVISIBLE_TIP_CHARS, "").normalize("NFC");
}

/**
 * The single text cleaning shared by the strict write gate and the tolerant read
 * gate, so anything the write gate accepts can be read back unchanged:
 *  - strip invisible format characters (ZWSP U+200B, word joiner U+2060, BOM U+FEFF);
 *  - NFC-normalize (same form `countTipVisibleChars` counts);
 *  - collapse every whitespace run to one ASCII space and trim both ends.
 * After cleaning, raw code points = visible code points + at most (visible - 1)
 * single spaces ≤ 39 for a 20-visible-char tip — far below the legacy 80-code-point
 * storage cap, so a saved tip can never be dropped on the next read/refresh.
 */
function cleanTipText(raw: string): string {
  return stripInvisibleTipChars(raw).replace(/\s+/g, " ").trim();
}

/**
 * Visible character count for loading tips — the single counting rule shared by
 * the host write gate, the browser store picker, `SfLoading` and the tests:
 * strip invisible format characters (ZWSP, word joiner, BOM), NFC-normalize,
 * drop all Unicode whitespace, then count Unicode code points. Punctuation counts as 1.
 */
export function countTipVisibleChars(raw: string): number {
  if (typeof raw !== "string") return 0;
  const normalized = stripInvisibleTipChars(raw).replace(/\s+/gu, "");
  return Array.from(normalized).length;
}

export type LoadingTipsNormalizeResult =
  | { readonly ok: true; readonly tips: string[] }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type StoredLoadingTipsSanitizeResult =
  | { readonly ok: true; readonly tips: string[] }
  | { readonly ok: false };

export interface LoadingTipsPayload {
  tips: string[];
  defaults: string[];
  isCustom: boolean;
  updatedAt: string | null;
}

export interface LoadingTipsSaveResult {
  saved: boolean;
  tips: string[];
  updatedAt: string;
}

/**
 * Normalize a candidate tip list (strict — used on save/update):
 *  - must be an array of strings;
 *  - strip invisible format characters (ZWSP / word joiner / BOM), NFC-normalize,
 *    trim each item and collapse internal whitespace/newlines to one space;
 *  - drop blank items and duplicates (first occurrence wins) — duplicates are
 *    detected on the cleaned text, so zero-width variants collapse to one row;
 *  - reject empty, over-quota, or any tip whose visible length is outside 2–20.
 * Every accepted tip is bounded to ≤ 39 code points, so it always survives the
 * tolerant 80-code-point stored cap on the next read.
 */
export function normalizeLoadingTips(raw: unknown): LoadingTipsNormalizeResult {
  if (!Array.isArray(raw)) {
    return { ok: false, code: "INVALID_TIPS", message: "提示文案格式不正确。" };
  }
  const seen = new Set<string>();
  const tips: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return { ok: false, code: "INVALID_TIPS", message: "提示文案格式不正确。" };
    }
    const cleaned = cleanTipText(item);
    if (cleaned.length === 0) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    tips.push(cleaned);
  }
  if (tips.length === 0) {
    return { ok: false, code: "EMPTY_TIPS", message: "至少保留一条加载提示文案。" };
  }
  for (const tip of tips) {
    const length = countTipVisibleChars(tip);
    if (length < LOADING_TIPS_MIN_LENGTH || length > LOADING_TIPS_MAX_LENGTH) {
      return {
        ok: false,
        code: "TIP_LENGTH",
        message: `每条提示文案需要 ${LOADING_TIPS_MIN_LENGTH}–${LOADING_TIPS_MAX_LENGTH} 个字（不计空格）。`,
      };
    }
  }
  if (tips.length > LOADING_TIPS_MAX_ITEMS) {
    return { ok: false, code: "TOO_MANY_TIPS", message: "最多保存 60 条加载提示文案。" };
  }
  return { ok: true, tips };
}

/**
 * Tolerant read cleaner for already-stored lists (GET route + browser store):
 *  - must be an array whose items are all strings (otherwise `ok:false`, caller
 *    keeps defaults / its previous list — never writes anything);
 *  - apply the SAME cleaning as the write gate (strip invisible format characters,
 *    NFC, trim + collapse whitespace) so rows saved by either the old 80-char scheme
 *    or the current 20-visible-char scheme round-trip consistently;
 *  - drop blanks, duplicates (first occurrence wins) and corrupt items whose cleaned
 *    text exceeds the legacy 80 code-point cap;
 *  - keep at most 60 rows; do NOT reject for being outside 2–20 visible chars, so
 *    legacy 1-char rows and 21–80 visible-char sentences remain available for the
 *    settings editor to slim.
 * Returns `ok:false` when nothing usable remains, so callers can fall back to defaults.
 */
export function sanitizeStoredLoadingTips(raw: unknown): StoredLoadingTipsSanitizeResult {
  if (!Array.isArray(raw)) return { ok: false };
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false };
  }
  const seen = new Set<string>();
  const tips: string[] = [];
  for (const item of raw as string[]) {
    const cleaned = cleanTipText(item);
    if (cleaned.length === 0) continue;
    if (Array.from(cleaned).length > LOADING_TIPS_STORED_ITEM_MAX_LENGTH) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    tips.push(cleaned);
    if (tips.length >= LOADING_TIPS_MAX_ITEMS) break;
  }
  if (tips.length === 0) return { ok: false };
  return { ok: true, tips };
}
