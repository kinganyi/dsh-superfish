#!/usr/bin/env node
/**
 * SuperFish 静态文案门禁（`scripts/copy-lint.mjs`）— Wave 3 防回潮。
 *
 * 扫描范围（默认当前仓库）：
 *   - `src/client/**\/*.{ts,tsx}` 全部文件；
 *   - `src/` 下除 `src/client/` 外的全部后端 TS/TSX/JS/MJS/CJS/JSX 源文件（自动发现，不维护手工清单）。
 *
 * 实现：零依赖、仅 Node 内置模块的 TS/TSX 轻量词法器。
 *   - 跳过 `//`、`/* *\/`、JSX `{/* *\/}` 注释；
 *   - 跳过 import / export-from 模块路径、`type` / `interface` / `declare` 声明、
 *     正则字面量、对象字符串属性键、`obj["key"]` 计算成员访问；
 *   - 只收集字符串字面量、模板字符串静态文本、JSX 文本节点与 JSX 属性字符串；
 *   - 后端文件仅检查含汉字的展示字符串/模板（纯 ASCII 技术常量、协议字段、路径、
 *     错误码不参与，避免把内部键误当 UI 文案）；客户端文件跳过键与标识符本身，
 *     但 UI 显示字符串（JSX 文本 / 属性 / 字符串 / 模板）里出现同样词仍会命中。
 *
 * 规则：
 *   hard-word    硬禁词（含追加的「联合检索」「AI记忆库」）出现次数必须为 0；
 *   ghost-entry  幽灵入口（「关键成果管理」「重新呈批」「高风险区」）必须为 0；
 *   pronoun-nin  UI 展示文案中的「您」必须为 0；
 *   owner-copy   中文 UI 文案裸露英文「Owner」必须为 0；
 *   warning      中文括号内 >14 字 / 单条 UI 文案 >36 汉字的告警（不阻断，打印清单）。
 *
 * 退出码：0 = 通过（告警不阻断）；1 = 有违规 / 缺少目标文件 / 自测失败 / 参数错误。
 * 用法：
 *   node scripts/copy-lint.mjs [--json] [--root <dir>] [--files a.ts,b.tsx]
 *   node scripts/copy-lint.mjs --self-test
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const HERE = dirname(SCRIPT_PATH);
const REPO_ROOT = dirname(HERE);
const SOURCE_EXT_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i;

/**
 * 当前仓库后端扫描范围快照（`src/**` 除 `src/client/**` 外的全部 TS/TSX/JS/MJS/CJS/JSX）。
 * 实际扫描按给定 root 自动发现，新增后端文件无需登记即可被检查。
 */
export const BACKEND_FILES = Object.freeze(
  discoverBackendFiles(REPO_ROOT).map((abs) => toPosix(relative(REPO_ROOT, abs))),
);

/** 07 硬禁词表 + 本波追加词（全站 0）。 */
export const HARD_WORDS = [
  "墓碑",
  "防复活",
  "人类所有者",
  "仅人类可见",
  "仅人类",
  "UTF-8",
  "无 BOM",
  "realpath",
  "SHA-256",
  "MIN_SAMPLES_FOR_SCORE",
  "未虚报通过率",
  "非真实命令执行",
  "二阶深炼",
  "干跑",
  "深拷贝",
  "原子保存",
  "本地控制库",
  "单写者",
  "写权",
  "盘面对账",
  "自愈探针",
  "四格留痕",
  "供数留痕",
  "冷分卷",
  "热库",
  "前史",
  "诞生前",
  "履约",
  "呈批",
  "潜水服",
  "docId",
  "sessionUid",
  "rootFingerprint",
  "threadId",
  "onChanged",
  "主脑",
  "联合检索",
  "AI记忆库",
];

/** 幽灵入口（全站 0）。 */
export const GHOST_ENTRIES = ["关键成果管理", "重新呈批", "高风险区"];

const WORD_RULES = [
  ...HARD_WORDS.map((word) => ({ word, rule: "hard-word" })),
  ...GHOST_ENTRIES.map((word) => ({ word, rule: "ghost-entry" })),
].sort((a, b) => b.word.length - a.word.length);
const RULE_BY_WORD = new Map(WORD_RULES.map((entry) => [entry.word, entry.rule]));
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const WORD_RE = new RegExp(WORD_RULES.map((entry) => escapeRegExp(entry.word)).join("|"), "g");
const OWNER_RE = /\bOwner\b/g;
const NIN_RE = /您/g;
const HAN_TEST_RE = /\p{Script=Han}/u;
const HAN_ALL_RE = /\p{Script=Han}/gu;
const ID_START_RE = /[$_\p{ID_Start}]/u;
const ID_PART_RE = /[$_\u200C\u200D\p{ID_Continue}]/u;

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

const KEYWORDS = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else",
  "enum", "export", "extends", "false", "finally", "for", "function", "if", "import", "in", "instanceof",
  "let", "new", "null", "return", "super", "switch", "this", "throw", "true", "try", "typeof", "var",
  "void", "while", "with", "yield", "await", "static", "of", "as", "satisfies",
]);

const JSX_PUNCT_BEFORE = new Set([
  "(", "[", "{", ",", ";", "=", "=>", ":", "?", "!", "&&", "||", "??", "+", "-", "*", "/", "%", "~",
  "<", ">", "<=", ">=", "==", "===", "!=", "!==", "+=", "-=", "*=", "/=", "%=", "&", "|", "^", "<<", ">>", ">>>",
]);
const JSX_KW_BEFORE = new Set([
  "return", "yield", "await", "case", "else", "do", "throw", "of", "in", "default", "export", "typeof",
  "void", "delete", "new", "instanceof",
]);
const REGEX_END_KEYWORDS = new Set(["this", "true", "false", "null", "super"]);

const OPERATORS = [
  ">>>=", "...", "===", "!==", ">>>", "**=", "&&=", "||=", "??=", "<<=", ">>=", "=>", "==", "!=", "<=", ">=",
  "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**",
].sort((a, b) => b.length - a.length);

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", hellip: "…", mdash: "—",
  ndash: "–", rarr: "→", larr: "←", times: "×", copy: "©", reg: "®", deg: "°", plusmn: "±", laquo: "«",
  raquo: "»", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", check: "✓",
};

const EXCLUSION_POLICY = [
  "注释（//、/* */、JSX {/* */}）整段跳过，不计入违规或告警。",
  "import / export-from 模块路径、`import()`、`require()` 的模块名跳过。",
  "type 别名、interface、declare 声明整段跳过（纯类型里的字符串字面量不是 UI 文案）。",
  "正则字面量跳过；对象字面量中的字符串属性键（`\"key\": value`）、计算成员访问 `obj[\"key\"]` 跳过。",
  "标识符、变量名、属性名本身不是字符串，从不参与扫描（仅其显示值时才会检查）。",
  "后端文件只检查含汉字的字符串/模板静态文本；纯 ASCII 技术常量、协议字段、路径、错误码不参与检查。",
  "JSX 属性字符串、JSX 文本节点、JSX 表达式内的字符串、模板静态文本一律按展示文案检查。",
];

function isWs(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v" || ch === "\u00a0" || ch === "\ufeff";
}

function isDigit(ch) {
  return ch >= "0" && ch <= "9";
}

function toPosix(value) {
  return value.split(sep).join("/").split("\\").join("/");
}

function countNewlines(text) {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) count += 1;
  return count;
}

function hanCount(text) {
  const matches = text.match(HAN_ALL_RE);
  return matches ? matches.length : 0;
}

function decodeHtmlEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, body) => {
    if (body[0] === "#") {
      const codePoint = body[1] === "x" || body[1] === "X"
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return whole;
        }
      }
      return whole;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : whole;
  });
}

function jsxAllowedAfter(prev) {
  if (!prev) return true;
  if (prev.k === "punct") return JSX_PUNCT_BEFORE.has(prev.v);
  if (prev.k === "kw") return JSX_KW_BEFORE.has(prev.v);
  return false;
}

/**
 * TS/TSX 轻量词法器。只产出展示文案候选片段；结构性非展示内容在词法阶段跳过并计数。
 */
class CopyLexer {
  constructor(source, { tsx = false } = {}) {
    this.src = source;
    this.n = source.length;
    this.i = 0;
    this.line = 1;
    this.col = 1;
    this.isTsx = tsx;
    this.segments = [];
    this.exclusions = {
      comments: 0,
      regexLiterals: 0,
      typeDeclarations: 0,
      importStatements: 0,
      propertyKeys: 0,
      computedMemberKeys: 0,
      moduleSpecifiers: 0,
      backendNonDisplay: 0,
    };
    this.prev = null;
    this.brackets = [];
  }

  advance(count = 1) {
    for (let step = 0; step < count && this.i < this.n; step += 1) {
      if (this.src.charCodeAt(this.i) === 10) {
        this.line += 1;
        this.col = 1;
      } else {
        this.col += 1;
      }
      this.i += 1;
    }
  }

  nextNonSpaceIndex(from = this.i) {
    let j = from;
    while (j < this.n && isWs(this.src[j])) j += 1;
    return j;
  }

  emit(kind, text, line, column, extra = null) {
    if (typeof text !== "string" || text.trim().length === 0) return;
    const segment = { kind, text, line, column };
    if (extra) Object.assign(segment, extra);
    this.segments.push(segment);
  }

  isExprEndPrev() {
    const p = this.prev;
    if (!p) return false;
    if (p.k === "ident" || p.k === "lit") return true;
    if (p.k === "punct") return p.v === ")" || p.v === "]" || p.v === "}" || p.v === "++" || p.v === "--";
    if (p.k === "kw") return REGEX_END_KEYWORDS.has(p.v);
    return false;
  }

  isStatementStartContext() {
    const p = this.prev;
    if (!p) return true;
    if (p.k === "punct" && (p.v === ";" || p.v === "{" || p.v === "}")) return true;
    if (p.k === "kw" && p.v === "export") return true;
    return false;
  }

  run() {
    this.lexCode(false);
    return this.segments;
  }

  lexCode(stopAtBrace = false) {
    let braceDepth = 0;
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (isWs(c)) {
        this.advance(1);
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "/") {
        this.exclusions.comments += 1;
        this.skipLineComment();
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "*") {
        this.exclusions.comments += 1;
        this.skipBlockComment();
        continue;
      }
      if (c === '"' || c === "'") {
        this.lexStringToken(c);
        continue;
      }
      if (c === "`") {
        this.lexTemplate();
        continue;
      }
      if (c === "/") {
        if (!this.isExprEndPrev()) {
          this.exclusions.regexLiterals += 1;
          this.skipRegex();
          this.prev = { k: "lit" };
          continue;
        }
        this.advance(1);
        this.prev = { k: "punct", v: "/" };
        continue;
      }
      if (c === "<" && this.isTsx && jsxAllowedAfter(this.prev) && this.looksLikeJsx()) {
        this.parseJsxElement();
        this.prev = { k: "lit" };
        continue;
      }
      if (c === "{") {
        braceDepth += 1;
        this.advance(1);
        this.prev = { k: "punct", v: "{" };
        continue;
      }
      if (c === "}") {
        if (braceDepth === 0 && stopAtBrace) {
          this.advance(1);
          this.prev = { k: "punct", v: "}" };
          return;
        }
        if (braceDepth > 0) braceDepth -= 1;
        this.advance(1);
        this.prev = { k: "punct", v: "}" };
        continue;
      }
      if (c === "[") {
        const computed = this.isExprEndPrev();
        this.brackets.push({ computed });
        this.advance(1);
        this.prev = { k: "punct", v: "[" };
        continue;
      }
      if (c === "]") {
        this.brackets.pop();
        this.advance(1);
        this.prev = { k: "punct", v: "]" };
        continue;
      }
      if (c === "(") {
        this.advance(1);
        this.prev = { k: "punct", v: "(" };
        continue;
      }
      if (c === ")") {
        this.advance(1);
        this.prev = { k: "punct", v: ")" };
        continue;
      }
      if (isDigit(c) || (c === "." && isDigit(this.src[this.i + 1] ?? ""))) {
        this.lexNumber();
        continue;
      }
      if (ID_START_RE.test(c)) {
        this.lexWord();
        continue;
      }
      const op = this.readOperator();
      this.prev = { k: "punct", v: op };
    }
  }

  readOperator() {
    for (const op of OPERATORS) {
      if (this.src.startsWith(op, this.i)) {
        this.advance(op.length);
        return op;
      }
    }
    const c = this.src[this.i];
    this.advance(1);
    return c;
  }

  lexNumber() {
    if (this.src[this.i] === "0" && /[xXbBoO]/.test(this.src[this.i + 1] ?? "")) {
      this.advance(2);
      while (this.i < this.n && /[0-9a-fA-F_]/.test(this.src[this.i])) this.advance(1);
    } else {
      while (this.i < this.n && /[0-9_]/.test(this.src[this.i])) this.advance(1);
      if (this.src[this.i] === ".") {
        this.advance(1);
        while (this.i < this.n && /[0-9_]/.test(this.src[this.i])) this.advance(1);
      }
      if (this.src[this.i] === "e" || this.src[this.i] === "E") {
        this.advance(1);
        if (this.src[this.i] === "+" || this.src[this.i] === "-") this.advance(1);
        while (this.i < this.n && /[0-9_]/.test(this.src[this.i])) this.advance(1);
      }
    }
    if (this.src[this.i] === "n") this.advance(1);
    this.prev = { k: "lit" };
  }

  lexWord() {
    const start = this.i;
    while (this.i < this.n && ID_PART_RE.test(this.src[this.i])) this.advance(1);
    const word = this.src.slice(start, this.i);

    if (word === "import") {
      const j = this.nextNonSpaceIndex(this.i);
      const nextChar = this.src[j] ?? "";
      if (nextChar === "(" || nextChar === ".") {
        if (nextChar === "(") {
          const k = this.nextNonSpaceIndex(j + 1);
          const q = this.src[k] ?? "";
          if (q === '"' || q === "'") {
            this.advance(k - this.i);
            this.skipRawString(this.src[this.i]);
            this.exclusions.moduleSpecifiers += 1;
            this.prev = { k: "lit" };
            return;
          }
        }
        this.prev = { k: "kw", v: word };
        return;
      }
      this.skipImportStatement();
      this.exclusions.importStatements += 1;
      this.prev = { k: "punct", v: ";" };
      return;
    }

    if (word === "require" || word === "from") {
      const j = this.nextNonSpaceIndex(this.i);
      if (word === "from" && (this.src[j] === '"' || this.src[j] === "'")) {
        this.advance(j - this.i);
        this.skipRawString(this.src[this.i]);
        this.exclusions.moduleSpecifiers += 1;
        this.prev = { k: "lit" };
        return;
      }
      if (word === "require" && this.src[j] === "(") {
        const k = this.nextNonSpaceIndex(j + 1);
        if (this.src[k] === '"' || this.src[k] === "'") {
          this.advance(k - this.i);
          this.skipRawString(this.src[this.i]);
          this.exclusions.moduleSpecifiers += 1;
          this.prev = { k: "lit" };
          return;
        }
      }
      this.prev = { k: "ident", v: word };
      return;
    }

    if ((word === "type" || word === "interface") && this.isStatementStartContext()) {
      const j = this.nextNonSpaceIndex(this.i);
      const nc = this.src[j] ?? "";
      if (nc && ID_START_RE.test(nc)) {
        if (word === "interface") this.skipInterfaceDeclaration();
        else this.skipTypeAlias();
        this.exclusions.typeDeclarations += 1;
        this.prev = { k: "punct", v: ";" };
        return;
      }
    }

    if (word === "declare" && this.isStatementStartContext()) {
      this.skipDeclareDeclaration();
      this.exclusions.typeDeclarations += 1;
      this.prev = { k: "punct", v: ";" };
      return;
    }

    if (KEYWORDS.has(word)) this.prev = { k: "kw", v: word };
    else this.prev = { k: "ident", v: word };
  }

  lexStringToken(quote) {
    const startLine = this.line;
    const startCol = this.col;
    this.advance(1);
    let value = "";
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === "\\") {
        value += this.readEscape();
        continue;
      }
      if (c === quote) {
        this.advance(1);
        break;
      }
      if (c === "\n") break;
      value += c;
      this.advance(1);
    }

    const top = this.brackets[this.brackets.length - 1];
    const prev = this.prev;
    const nextChar = this.src[this.nextNonSpaceIndex()] ?? "";
    const isComputedKey = Boolean(top && top.computed && prev && prev.k === "punct" && prev.v === "[");
    if (isComputedKey) {
      this.exclusions.computedMemberKeys += 1;
      this.prev = { k: "lit" };
      return;
    }
    const isPropKey = (nextChar === ":" || nextChar === "(")
      && prev && prev.k === "punct" && (prev.v === "{" || prev.v === ",");
    if (isPropKey) {
      this.exclusions.propertyKeys += 1;
      this.prev = { k: "lit" };
      return;
    }
    this.emit("string", value, startLine, startCol);
    this.prev = { k: "lit" };
  }

  readEscape() {
    this.advance(1); // backslash
    if (this.i >= this.n) return "";
    const c = this.src[this.i];
    if (c === "\n") {
      this.advance(1);
      return "";
    }
    if (c === "\r") {
      this.advance(1);
      if (this.src[this.i] === "\n") this.advance(1);
      return "";
    }
    const simple = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };
    if (Object.prototype.hasOwnProperty.call(simple, c)) {
      this.advance(1);
      return simple[c];
    }
    if (c === "x") {
      this.advance(1);
      let hex = "";
      while (hex.length < 2 && /[0-9a-fA-F]/.test(this.src[this.i] ?? "")) {
        hex += this.src[this.i];
        this.advance(1);
      }
      return hex ? String.fromCharCode(parseInt(hex, 16)) : "x";
    }
    if (c === "u") {
      this.advance(1);
      if (this.src[this.i] === "{") {
        this.advance(1);
        let hex = "";
        while (this.i < this.n && this.src[this.i] !== "}") {
          hex += this.src[this.i];
          this.advance(1);
        }
        if (this.src[this.i] === "}") this.advance(1);
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      }
      let hex = "";
      while (hex.length < 4 && /[0-9a-fA-F]/.test(this.src[this.i] ?? "")) {
        hex += this.src[this.i];
        this.advance(1);
      }
      return hex ? String.fromCharCode(parseInt(hex, 16)) : "u";
    }
    this.advance(1);
    return c;
  }

  lexTemplate() {
    const startLine = this.line;
    const startCol = this.col;
    this.advance(1);
    let buffer = "";
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === "\\") {
        buffer += this.readEscape();
        continue;
      }
      if (c === "`") {
        this.advance(1);
        break;
      }
      if (c === "$" && this.src[this.i + 1] === "{") {
        this.advance(2);
        buffer += "…";
        this.prev = { k: "punct", v: "{" };
        this.lexCode(true);
        continue;
      }
      buffer += c;
      this.advance(1);
    }
    this.emit("template", buffer, startLine, startCol);
    this.prev = { k: "lit" };
  }

  looksLikeJsx() {
    const c1 = this.src[this.i + 1];
    if (c1 === ">") return true;
    if (!c1 || !ID_START_RE.test(c1)) return false;
    const head = this.src.slice(this.i, this.i + 320);
    // TSX 泛型箭头函数 / 泛型函数类型：<T,>(…)、<T extends X>(…)、<T = X>(…) => …
    if (/^<\s*(?:const\s+)?[A-Za-z_$][\w$]*\s*(?:,|extends\b)/.test(head)) return false;
    if (/^<\s*[A-Za-z_$][\w$]*\s*(?:=[^>]*)?>\s*\([^()]*\)\s*=>/.test(head)) return false;
    return true;
  }

  skipJsxTypeArgs() {
    this.advance(1); // <
    let depth = 1;
    while (this.i < this.n && depth > 0) {
      const c = this.src[this.i];
      if (c === "<") {
        depth += 1;
        this.advance(1);
      } else if (c === "=" && this.src[this.i + 1] === ">") {
        this.advance(2);
      } else if (c === ">") {
        depth -= 1;
        this.advance(1);
      } else if (c === '"' || c === "'") {
        this.skipRawString(c);
      } else if (c === "`") {
        this.skipRawTemplate();
      } else if (c === "/" && this.src[this.i + 1] === "/") {
        this.skipLineComment();
      } else if (c === "/" && this.src[this.i + 1] === "*") {
        this.skipBlockComment();
      } else {
        this.advance(1);
      }
    }
  }

  parseJsxAttrString(quote, attrName) {
    const startLine = this.line;
    const startCol = this.col;
    this.advance(1);
    let raw = "";
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === quote) {
        this.advance(1);
        break;
      }
      raw += c;
      this.advance(1);
    }
    const decoded = decodeHtmlEntities(raw).replace(/\r\n?/g, "\n");
    let k = 0;
    while (k < decoded.length && /\s/.test(decoded[k])) k += 1;
    if (k >= decoded.length) return;
    const line = startLine + countNewlines(decoded.slice(0, k));
    const text = decoded.slice(k)
      .replace(/[ \t\f\v\u00a0]+/g, " ")
      .replace(/ *\n */g, "\n")
      .replace(/\s+$/, "");
    this.emit("jsx-attr", text, line, k === 0 ? startCol : 1, { attr: attrName || "" });
  }

  parseJsxElement() {
    this.advance(1); // <
    if (this.src[this.i] === ">") {
      this.advance(1);
      this.parseJsxChildren();
      return;
    }
    let tag = "";
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (ID_START_RE.test(c) || ID_PART_RE.test(c) || c === "." || c === "-" || c === ":") {
        tag += c;
        this.advance(1);
      } else {
        break;
      }
    }
    if (!tag) {
      this.prev = { k: "punct", v: "<" };
      return;
    }
    if (this.src[this.i] === "<") this.skipJsxTypeArgs();

    let selfClosing = false;
    let attrName = "";
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (isWs(c)) {
        this.advance(1);
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === ">") {
        this.advance(2);
        selfClosing = true;
        break;
      }
      if (c === ">") {
        this.advance(1);
        break;
      }
      if (c === "{") {
        attrName = "";
        this.advance(1);
        this.prev = { k: "punct", v: "{" };
        this.lexCode(true);
        continue;
      }
      if (c === '"' || c === "'") {
        this.parseJsxAttrString(c, attrName);
        attrName = "";
        continue;
      }
      if (ID_START_RE.test(c) || c === "-" || c === ":") {
        let name = "";
        while (this.i < this.n) {
          const d = this.src[this.i];
          if (ID_PART_RE.test(d) || d === "-" || d === ":" || d === ".") {
            name += d;
            this.advance(1);
          } else {
            break;
          }
        }
        attrName = name;
        continue;
      }
      this.advance(1);
    }
    if (selfClosing) return;
    if (VOID_TAGS.has(tag.toLowerCase())) return;
    this.parseJsxChildren();
  }

  parseJsxChildren() {
    let started = false;
    let text = "";
    let textLine = 1;
    let textCol = 1;
    const flush = () => {
      if (text) {
        const decoded = decodeHtmlEntities(text).replace(/\r\n?/g, "\n");
        const normalized = decoded
          .replace(/[ \t\f\v\u00a0]+/g, " ")
          .replace(/ *\n */g, "\n")
          .replace(/\s+$/, "");
        if (normalized.trim().length > 0) this.emit("jsx-text", normalized, textLine, textCol);
      }
      started = false;
      text = "";
    };

    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === "<") {
        flush();
        if (this.src[this.i + 1] === "/") {
          this.advance(2);
          while (this.i < this.n && this.src[this.i] !== ">") this.advance(1);
          if (this.src[this.i] === ">") this.advance(1);
          return;
        }
        this.parseJsxElement();
        this.prev = { k: "lit" };
        continue;
      }
      if (c === "{") {
        flush();
        this.advance(1);
        this.prev = { k: "punct", v: "{" };
        this.lexCode(true);
        continue;
      }
      if (!started) {
        if (/\s/.test(c)) {
          this.advance(1);
          continue;
        }
        started = true;
        textLine = this.line;
        textCol = this.col;
      }
      text += c;
      this.advance(1);
    }
    flush();
  }

  skipLineComment() {
    while (this.i < this.n && this.src[this.i] !== "\n") this.advance(1);
  }

  skipBlockComment() {
    this.advance(2);
    while (this.i < this.n) {
      if (this.src[this.i] === "*" && this.src[this.i + 1] === "/") {
        this.advance(2);
        return;
      }
      this.advance(1);
    }
  }

  skipRegex() {
    this.advance(1);
    let inClass = false;
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === "\\") {
        this.advance(1);
        if (this.i < this.n) this.advance(1);
        continue;
      }
      if (c === "\n") return;
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) {
        this.advance(1);
        while (this.i < this.n && /[a-z]/i.test(this.src[this.i])) this.advance(1);
        return;
      }
      this.advance(1);
    }
  }

  skipRawString(quote) {
    this.advance(1);
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === "\\") {
        this.advance(1);
        if (this.i < this.n) this.advance(1);
        continue;
      }
      if (c === quote) {
        this.advance(1);
        return;
      }
      if (c === "\n") return;
      this.advance(1);
    }
  }

  skipRawTemplate() {
    this.advance(1); // `
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === "\\") {
        this.advance(1);
        if (this.i < this.n) this.advance(1);
        continue;
      }
      if (c === "`") {
        this.advance(1);
        return;
      }
      if (c === "$" && this.src[this.i + 1] === "{") {
        this.advance(2);
        this.skipRawTemplateExpr();
        continue;
      }
      this.advance(1);
    }
  }

  skipRawTemplateExpr() {
    let depth = 1;
    while (this.i < this.n && depth > 0) {
      const c = this.src[this.i];
      if (c === "{") {
        depth += 1;
        this.advance(1);
      } else if (c === "}") {
        depth -= 1;
        this.advance(1);
      } else if (c === '"' || c === "'") {
        this.skipRawString(c);
      } else if (c === "`") {
        this.skipRawTemplate();
      } else if (c === "/" && this.src[this.i + 1] === "/") {
        this.skipLineComment();
      } else if (c === "/" && this.src[this.i + 1] === "*") {
        this.skipBlockComment();
      } else {
        this.advance(1);
      }
    }
  }

  skipImportStatement() {
    let depth = 0;
    let sawTopString = false;
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === '"' || c === "'") {
        if (depth === 0) sawTopString = true;
        this.skipRawString(c);
        continue;
      }
      if (c === "`") {
        this.skipRawTemplate();
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "/") {
        this.skipLineComment();
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "*") {
        this.skipBlockComment();
        continue;
      }
      if (c === "{" || c === "(" || c === "[") {
        depth += 1;
        this.advance(1);
        continue;
      }
      if (c === "}" || c === ")" || c === "]") {
        depth = Math.max(0, depth - 1);
        this.advance(1);
        continue;
      }
      if (depth === 0 && c === ";") {
        this.advance(1);
        return;
      }
      if (depth === 0 && c === "\n" && sawTopString) return;
      this.advance(1);
    }
  }

  skipTypeAlias() {
    let depth = 0;
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === '"' || c === "'") {
        this.skipRawString(c);
        continue;
      }
      if (c === "`") {
        this.skipRawTemplate();
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "/") {
        this.skipLineComment();
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "*") {
        this.skipBlockComment();
        continue;
      }
      if (c === "{" || c === "(" || c === "[") {
        depth += 1;
        this.advance(1);
        continue;
      }
      if (c === "}" || c === ")" || c === "]") {
        depth = Math.max(0, depth - 1);
        this.advance(1);
        continue;
      }
      if (c === ";" && depth === 0) {
        this.advance(1);
        return;
      }
      if (c === "\n" && depth === 0 && this.typeAliasEndsAtNewline()) return;
      this.advance(1);
    }
  }

  typeAliasEndsAtNewline() {
    let p = this.i - 1;
    while (p >= 0 && isWs(this.src[p])) p -= 1;
    if (p < 0) return true;
    const last = this.src[p];
    if ("=|&,<([{:.?".includes(last)) return false;
    let w = p;
    while (w >= 0 && /[A-Za-z_$]/.test(this.src[w])) w -= 1;
    const lastWord = this.src.slice(w + 1, p + 1);
    if (["extends", "keyof", "typeof", "readonly", "infer", "is"].includes(lastWord)) return false;
    let q = this.i + 1;
    while (q < this.n && isWs(this.src[q])) q += 1;
    if (q >= this.n) return true;
    const next = this.src[q];
    if ("|&,=>.?:)".includes(next)) return false;
    let r = q;
    while (r < this.n && /[A-Za-z_$]/.test(this.src[r])) r += 1;
    const nextWord = this.src.slice(q, r);
    if (["extends", "keyof", "typeof", "readonly", "infer", "is"].includes(nextWord)) return false;
    return true;
  }

  skipInterfaceDeclaration() {
    let angle = 0;
    let paren = 0;
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === '"' || c === "'") {
        this.skipRawString(c);
        continue;
      }
      if (c === "`") {
        this.skipRawTemplate();
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "/") {
        this.skipLineComment();
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "*") {
        this.skipBlockComment();
        continue;
      }
      if (c === "=" && this.src[this.i + 1] === ">") {
        this.advance(2);
        continue;
      }
      if (c === "<") {
        angle += 1;
        this.advance(1);
        continue;
      }
      if (c === ">" && angle > 0) {
        angle -= 1;
        this.advance(1);
        continue;
      }
      if (c === "(") {
        paren += 1;
        this.advance(1);
        continue;
      }
      if (c === ")" && paren > 0) {
        paren -= 1;
        this.advance(1);
        continue;
      }
      if (c === "{" && angle === 0 && paren === 0) break;
      if (c === ";") return;
      this.advance(1);
    }
    if (this.src[this.i] !== "{") return;
    let depth = 0;
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === '"' || c === "'") {
        this.skipRawString(c);
        continue;
      }
      if (c === "`") {
        this.skipRawTemplate();
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "/") {
        this.skipLineComment();
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "*") {
        this.skipBlockComment();
        continue;
      }
      if (c === "{") {
        depth += 1;
        this.advance(1);
        continue;
      }
      if (c === "}") {
        depth -= 1;
        this.advance(1);
        if (depth === 0) {
          const j = this.nextNonSpaceIndex();
          if (this.src[j] === ";") this.advance(j - this.i + 1);
          return;
        }
        continue;
      }
      this.advance(1);
    }
  }

  skipDeclareDeclaration() {
    while (this.i < this.n) {
      const c = this.src[this.i];
      if (c === '"' || c === "'") {
        this.skipRawString(c);
        continue;
      }
      if (c === "`") {
        this.skipRawTemplate();
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "/") {
        this.skipLineComment();
        continue;
      }
      if (c === "/" && this.src[this.i + 1] === "*") {
        this.skipBlockComment();
        continue;
      }
      if (c === "{") {
        let depth = 0;
        while (this.i < this.n) {
          const d = this.src[this.i];
          if (d === '"' || d === "'") {
            this.skipRawString(d);
            continue;
          }
          if (d === "`") {
            this.skipRawTemplate();
            continue;
          }
          if (d === "{") depth += 1;
          if (d === "}") depth -= 1;
          this.advance(1);
          if (depth === 0) break;
        }
        const j = this.nextNonSpaceIndex();
        if (this.src[j] === ";") this.advance(j - this.i + 1);
        return;
      }
      if (c === ";") {
        this.advance(1);
        return;
      }
      this.advance(1);
    }
  }
}

function makeSnippet(text, index, wordLength) {
  const collapsedBefore = text.slice(0, index).replace(/\s+/g, " ");
  const collapsedAfter = text.slice(index + wordLength).replace(/\s+/g, " ");
  const before = collapsedBefore.length > 26 ? `…${collapsedBefore.slice(-26)}` : collapsedBefore;
  const after = collapsedAfter.length > 34 ? `${collapsedAfter.slice(0, 34)}…` : collapsedAfter;
  return `${before}${text.slice(index, index + wordLength).replace(/\s+/g, " ")}${after}`.trim();
}

function locate(text, baseLine, baseColumn, index) {
  let line = baseLine;
  let lastNewline = -1;
  for (let k = 0; k < index; k += 1) {
    if (text.charCodeAt(k) === 10) {
      line += 1;
      lastNewline = k;
    }
  }
  const column = lastNewline >= 0 ? index - lastNewline : baseColumn + index;
  return { line, column };
}

function scanParentheticals(text) {
  const out = [];
  const stack = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "（") {
      stack.push({ open: "（", index: i });
    } else if (ch === "(") {
      stack.push({ open: "(", index: i });
    } else if (ch === "）" || ch === ")") {
      const want = ch === "）" ? "（" : "(";
      if (stack.length > 0 && stack[stack.length - 1].open === want) {
        const top = stack.pop();
        const inner = text.slice(top.index + 1, i);
        const fullWidth = want === "（";
        if (!fullWidth && !HAN_TEST_RE.test(inner)) continue;
        const chars = [...inner.replace(/\s+/g, "")].length;
        if (chars > 14) out.push({ index: top.index, inner: inner.replace(/\s+/g, " ").trim(), chars });
      }
    }
  }
  return out;
}

/**
 * 对单个源文件执行词法提取 + 规则判定（纯函数，自测与主流程共用）。
 * @returns {{file:string, mode:string, segments:number, checkedSegments:number, violations:object[], warnings:object[], exclusions:object}}
 */
export function lintSourceText(file, source, mode) {
  const client = mode === "client";
  const lexer = new CopyLexer(source, { tsx: client && /\.tsx$/i.test(file) });
  lexer.run();
  const violations = [];
  const warnings = [];
  let checkedSegments = 0;

  for (const segment of lexer.segments) {
    const text = segment.text;
    if (!client && !HAN_TEST_RE.test(text)) {
      lexer.exclusions.backendNonDisplay += 1;
      continue;
    }
    checkedSegments += 1;

    for (const match of text.matchAll(WORD_RE)) {
      const word = match[0];
      const rule = RULE_BY_WORD.get(word);
      const pos = locate(text, segment.line, segment.column, match.index ?? 0);
      violations.push({
        file,
        line: pos.line,
        column: pos.column,
        rule,
        word,
        kind: segment.kind,
        snippet: makeSnippet(text, match.index ?? 0, word.length),
      });
    }

    for (const match of text.matchAll(NIN_RE)) {
      const pos = locate(text, segment.line, segment.column, match.index ?? 0);
      violations.push({
        file,
        line: pos.line,
        column: pos.column,
        rule: "pronoun-nin",
        word: "您",
        kind: segment.kind,
        snippet: makeSnippet(text, match.index ?? 0, 1),
      });
    }

    for (const match of text.matchAll(OWNER_RE)) {
      const pos = locate(text, segment.line, segment.column, match.index ?? 0);
      violations.push({
        file,
        line: pos.line,
        column: pos.column,
        rule: "owner-copy",
        word: "Owner",
        kind: segment.kind,
        snippet: makeSnippet(text, match.index ?? 0, 5),
      });
    }

    for (const group of scanParentheticals(text)) {
      const pos = locate(text, segment.line, segment.column, group.index);
      warnings.push({
        file,
        line: pos.line,
        column: pos.column,
        rule: "long-parenthetical",
        chars: group.chars,
        inner: group.inner.length > 60 ? `${group.inner.slice(0, 60)}…` : group.inner,
        kind: segment.kind,
        snippet: makeSnippet(text, group.index, Math.min(text.length - group.index, group.inner.length + 2)),
      });
    }

    const han = hanCount(text);
    if (han > 36) {
      const snippet = text.replace(/\s+/g, " ").trim();
      warnings.push({
        file,
        line: segment.line,
        column: segment.column,
        rule: "long-copy",
        han,
        kind: segment.kind,
        snippet: snippet.length > 72 ? `${snippet.slice(0, 72)}…` : snippet,
      });
    }
  }

  return {
    file,
    mode,
    extractedSegments: lexer.segments,
    segments: lexer.segments.length,
    checkedSegments,
    violations,
    warnings,
    exclusions: lexer.exclusions,
  };
}

function walkSourceFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".tmp" || entry.name === ".git") continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (SOURCE_EXT_RE.test(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

/** `src/` 下除 `src/client/` 外的全部脚本源（Windows 大小写不敏感）。 */
function discoverBackendFiles(root) {
  const srcDir = join(root, "src");
  if (!existsSync(srcDir)) return [];
  const clientKey = normalizeDirKey(join(srcDir, "client"));
  return walkSourceFiles(srcDir).filter((abs) => {
    const key = normalizeDirKey(abs);
    return key !== clientKey && !key.startsWith(clientKey + sep);
  });
}

function normalizeDirKey(value) {
  const abs = resolve(value);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function collectTargets(root, explicitFiles) {
  const list = [];
  if (explicitFiles && explicitFiles.length > 0) {
    for (const raw of explicitFiles) {
      const abs = resolve(root, raw);
      const rel = toPosix(relative(root, abs));
      const inClientTree = rel.startsWith("src/client/") || toPosix(abs).includes("/src/client/");
      list.push({ abs, rel, mode: inClientTree || /\.tsx$/i.test(abs) ? "client" : "backend" });
    }
    return list;
  }
  const clientDir = join(root, "src", "client");
  if (existsSync(clientDir)) {
    for (const abs of walkSourceFiles(clientDir)) {
      const rel = toPosix(relative(root, abs));
      list.push({ abs, rel, mode: "client" });
    }
  }
  for (const abs of discoverBackendFiles(root)) {
    const rel = toPosix(relative(root, abs));
    list.push({ abs, rel, mode: "backend" });
  }
  const seen = new Set();
  return list.filter((item) => {
    const key = item.rel.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/**
 * 扫描 root 并汇总报告。explicitFiles 为空时使用默认范围。
 */
export function runCopyLint(root, explicitFiles = null) {
  const targets = collectTargets(root, explicitFiles);
  const missingFiles = [];
  const results = [];
  const exclusions = {
    comments: 0,
    regexLiterals: 0,
    typeDeclarations: 0,
    importStatements: 0,
    propertyKeys: 0,
    computedMemberKeys: 0,
    moduleSpecifiers: 0,
    backendNonDisplay: 0,
  };

  for (const target of targets) {
    if (!existsSync(target.abs) || !statSync(target.abs).isFile()) {
      missingFiles.push(target.rel);
      continue;
    }
    const source = readFileSync(target.abs, "utf8");
    const result = lintSourceText(target.rel, source, target.mode);
    results.push(result);
    for (const key of Object.keys(exclusions)) exclusions[key] += result.exclusions[key] ?? 0;
  }

  const violations = results.flatMap((r) => r.violations);
  const warnings = results.flatMap((r) => r.warnings);
  const byWord = {};
  const countByRule = { "hard-word": 0, "ghost-entry": 0, "pronoun-nin": 0, "owner-copy": 0 };
  for (const v of violations) {
    countByRule[v.rule] = (countByRule[v.rule] ?? 0) + 1;
    if (v.rule === "hard-word" || v.rule === "ghost-entry") byWord[v.word] = (byWord[v.word] ?? 0) + 1;
  }
  const warningByRule = { "long-parenthetical": 0, "long-copy": 0 };
  for (const w of warnings) warningByRule[w.rule] = (warningByRule[w.rule] ?? 0) + 1;

  const scannedResults = results;
  const pass = violations.length === 0 && missingFiles.length === 0;
  return {
    tool: "copy-lint",
    version: 1,
    root,
    asOf: new Date().toISOString(),
    pass,
    files: {
      scanned: scannedResults.length,
      client: scannedResults.filter((r) => r.mode === "client").length,
      backend: scannedResults.filter((r) => r.mode === "backend").length,
      missing: missingFiles,
    },
    segments: {
      extracted: results.reduce((sum, r) => sum + r.segments, 0),
      checked: results.reduce((sum, r) => sum + r.checkedSegments, 0),
    },
    counts: {
      violations: violations.length,
      hardWords: countByRule["hard-word"],
      ghostEntries: countByRule["ghost-entry"],
      pronounNin: countByRule["pronoun-nin"],
      ownerCopy: countByRule["owner-copy"],
      warnings: warnings.length,
      warningsByRule: warningByRule,
      byWord: Object.fromEntries(Object.entries(byWord).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
    },
    violations,
    warnings,
    exclusions,
    exclusionPolicy: EXCLUSION_POLICY,
  };
}

function formatHumanReport(report) {
  const lines = [];
  lines.push("SuperFish copy-lint · 静态文案门禁");
  lines.push(`根目录: ${report.root}`);
  lines.push(`扫描: ${report.files.scanned} 个文件（src/client ${report.files.client} + 后端直吐 ${report.files.backend}）；提取片段 ${report.segments.extracted}，参与检查 ${report.segments.checked}`);
  if (report.files.missing.length > 0) {
    lines.push(`缺失目标文件 (${report.files.missing.length}): ${report.files.missing.join(", ")}`);
  }
  lines.push("");
  const c = report.counts;
  if (c.violations > 0) {
    lines.push(`阻断违规: ${c.violations} 项（hard-word ${c.hardWords} / ghost-entry ${c.ghostEntries} / 您 ${c.pronounNin} / Owner ${c.ownerCopy}）`);
    lines.push("违规清单 (file:line:column [rule] 「禁词」 上下文):");
    for (const v of report.violations) {
      lines.push(`  ${v.file}:${v.line}:${v.column} [${v.rule}] 「${v.word}」  ${v.snippet}`);
    }
  } else {
    lines.push("阻断违规: 0 项（hard-word 0 / ghost-entry 0 / 您 0 / Owner 0）");
  }
  lines.push("");
  lines.push(`告警（不阻断）: ${c.warnings} 项（long-parenthetical ${c.warningsByRule["long-parenthetical"] ?? 0} / long-copy ${c.warningsByRule["long-copy"] ?? 0}）`);
  for (const w of report.warnings) {
    if (w.rule === "long-parenthetical") {
      lines.push(`  ${w.file}:${w.line}:${w.column} [warning:long-parenthetical] ${w.chars} 字括号「${w.inner}」  ${w.snippet}`);
    } else {
      lines.push(`  ${w.file}:${w.line}:${w.column} [warning:long-copy] ${w.han} 汉字  ${w.snippet}`);
    }
  }
  lines.push("");
  lines.push("排除口径（结构性非展示内容不计入）:");
  for (const item of EXCLUSION_POLICY) lines.push(`  - ${item}`);
  const e = report.exclusions;
  lines.push(`  本次跳过计数: 注释 ${e.comments} 处 / 正则 ${e.regexLiterals} 个 / 类型声明 ${e.typeDeclarations} 段 / import ${e.importStatements} 条 / 模块路径 ${e.moduleSpecifiers} 个 / 字符串属性键 ${e.propertyKeys} 个 / 计算成员键 ${e.computedMemberKeys} 个 / 后端非中文纯 ASCII 技术常量 ${e.backendNonDisplay} 个`);
  lines.push("");
  if (report.pass) {
    lines.push(`PASS · ${report.files.scanned} 个文件，硬禁词 0，幽灵入口 0，「您」0，Owner 0；告警 ${c.warnings} 条（不阻断）`);
  } else {
    lines.push(`FAIL · 阻断违规 ${c.violations} 项，缺失文件 ${report.files.missing.length} 个`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Self-test（内存夹具 + os.tmpdir 临时目录，不触碰仓库文件）
// ---------------------------------------------------------------------------

function runSelfTest(opts = {}) {
  const results = [];
  const check = (name, fn) => {
    try {
      fn();
      results.push({ name, pass: true });
    } catch (error) {
      results.push({ name, pass: false, error: String(error && error.message ? error.message : error) });
    }
  };
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };

  const GOOD_CLIENT = [
    'import { helper } from "./threadId-helper";',
    'import type { Owner as OwnerRole } from "./owner-types";',
    'const lazyHelper = () => import("./threadId-helper");',
    'const legacyHelper = require("./threadId-helper");',
    "// 墓碑 防复活 人类所有者 仅人类可见 仅人类 UTF-8 无 BOM realpath SHA-256 MIN_SAMPLES_FOR_SCORE 未虚报通过率 非真实命令执行 二阶深炼 干跑 深拷贝 原子保存 本地控制库 单写者 写权 盘面对账 自愈探针 四格留痕 供数留痕 冷分卷 热库 前史 诞生前 履约 呈批 潜水服 docId sessionUid rootFingerprint threadId onChanged 主脑 联合检索 AI记忆库 关键成果管理 重新呈批 高风险区 您 Owner",
    "/* 同样在块注释里：墓碑 主脑 您 Owner */",
    'export type CopyFixture = "墓碑" | "您" | "Owner" | "threadId";',
    'interface ShapeFixture { onChanged: string; threadId: string; label: "您"; }',
    'declare const ambientFixture: "SHA-256";',
    'const threadId = "t-1";',
    "const onChanged = (value: string) => value;",
    'const meta = { threadId: "t-1", onChanged: true, label: "安全提示" };',
    'const picked = meta["label"];',
    'const re = /"墓碑"|Owner|您|主脑/g;',
    'const greeting = "你好，欢迎回来。";',
    "const badge = `共 ${count} 条记录`;",
    "export function View({ count, name }: { count: number; name: string }) {",
    "  return (",
    '    <section title="欢迎使用" data-testid="home">',
    "      {/* JSX 注释：墓碑 主脑 您 Owner 关键成果管理 */}",
    "      <p>今天也要好好工作。</p>",
    '      <button type="button" onClick={() => { const label = "保存成功"; void label; }}>保存</button>',
    "      {count > 0 ? <span>共 {count} 条</span> : null}",
    '      <input placeholder="输入名称" value={name} onChange={(e) => onChanged(e.target.value)} />',
    "      <SfSelect<Kind> ariaLabel=\"记录类别\" value={name} />",
    "    </section>",
    "  );",
    "}",
  ].join("\n");

  const GOOD_BACKEND = [
    'import { type Meta } from "./threadId-contract";',
    'export type Meta = { threadId: "threadId"; onChanged: "onChanged"; owner: "Owner" };',
    "interface Row { threadId: string }",
    'const TABLE = "threadId";',
    'const route = "/api/threadId";',
    'const SQL = "SELECT threadId, onChanged FROM rows";',
    'const legacy = require("./threadId-contract");',
    "// 墓碑 主脑 您 Owner",
    "export function handle(input: { threadId?: string }) {",
    '  const key = { threadId: input.threadId ?? "" };',
    "  const re = /主脑|Owner|您/;",
    '  return { ok: true, message: "已保存", detail: `共 ${Object.keys(key).length} 条` };',
    "}",
  ].join("\n");

  check("正常对照：客户端夹具（注释/类型/键/正则/JSX 注释全部跳过）零违规零告警", () => {
    const r = lintSourceText("src/client/FixtureGood.tsx", GOOD_CLIENT, "client");
    assert(r.violations.length === 0, `unexpected violations: ${JSON.stringify(r.violations.slice(0, 3))}`);
    assert(r.warnings.length === 0, `unexpected warnings: ${JSON.stringify(r.warnings.slice(0, 3))}`);
    assert(r.checkedSegments > 5, `expected multiple checked segments, got ${r.checkedSegments}`);
  });

  check("正常对照：后端夹具（纯 ASCII 技术常量/类型/键/正则跳过）零违规", () => {
    const r = lintSourceText("src/app/FixtureGoodBackend.ts", GOOD_BACKEND, "backend");
    assert(r.violations.length === 0, `unexpected violations: ${JSON.stringify(r.violations.slice(0, 3))}`);
    assert(r.exclusions.backendNonDisplay >= 3, `expected backend ASCII exclusions, got ${r.exclusions.backendNonDisplay}`);
  });

  check("词法提取：JSX 文本 / JSX 属性 / JSX 表达式字符串 / 模板静态文本都能被抓到", () => {
    const code = [
      'const a = <div title="标题属性">文本节点{"表达式值"}</div>;',
      "const b = `模板前缀${flag ? \"表达式内\" : ''}模板后缀`;",
    ].join("\n");
    const r = lintSourceText("src/client/Lex.tsx", code, "client");
    const texts = r.extractedSegments.map((s) => s.text);
    assert(texts.includes("标题属性"), "missing jsx-attr");
    assert(texts.includes("文本节点"), "missing jsx-text");
    assert(texts.includes("表达式值"), "missing jsx expression string");
    assert(texts.includes("表达式内"), "missing string inside template expression");
    assert(texts.some((t) => t.includes("模板前缀") && t.includes("模板后缀")), "missing template static text");
  });

  check("词法提取：JSX 实体与嵌套模板/标签内容", () => {
    const code = "const a = <p>你好&nbsp;世界 <b>加粗</b> {`内嵌${x}`}</p>;";
    const r = lintSourceText("src/client/Entity.tsx", code, "client");
    const texts = r.extractedSegments.map((s) => s.text);
    assert(texts.includes("你好 世界"), `entity decode failed: ${JSON.stringify(texts)}`);
    assert(texts.includes("加粗"), "nested jsx text missing");
    assert(texts.some((t) => t.includes("内嵌")), "nested template missing");
  });

  const clientMutations = [
    ["JSX 文本命中硬禁词", 'export const A = () => <p>这是墓碑文本</p>;', "hard-word", "墓碑"],
    ["JSX 表达式字符串命中硬禁词", 'export const A = () => <p>{"人类所有者"}</p>;', "hard-word", "人类所有者"],
    ["JSX 属性字符串命中硬禁词", 'export const A = () => <button title="确认永久删除（防复活）">删除</button>;', "hard-word", "防复活"],
    ["普通字符串命中硬禁词", 'const msg = "已写入本地控制库";', "hard-word", "本地控制库"],
    ["模板静态文本命中硬禁词", "const msg = `结果：${n} 条二阶深炼`;", "hard-word", "二阶深炼"],
    ["模板表达式内字符串命中敬语", 'const msg = `${ok ? "您" : ""}好`;', "pronoun-nin", "您"],
    ["对象值字符串命中敬语", 'const meta = { label: "您好" };', "pronoun-nin", "您"],
    ["对象值字符串命中 Owner", 'const meta = { label: "Owner 验收" };', "owner-copy", "Owner"],
    ["幽灵入口 关键成果管理", 'const tip = "请到「关键成果管理」补审";', "ghost-entry", "关键成果管理"],
    ["幽灵入口 重新呈批（只记幽灵入口，不重复计划呈批）", 'const tip = "请重新呈批";', "ghost-entry", "重新呈批"],
    ["幽灵入口 高风险区", 'const tip = "前往「进化」页高风险区";', "ghost-entry", "高风险区"],
    ["追加硬禁词 联合检索", 'const tip = "打开联合检索";', "hard-word", "联合检索"],
    ["追加硬禁词 AI记忆库", 'const tip = "打开AI记忆库";', "hard-word", "AI记忆库"],
    ["UI 字符串暴露 threadId 值", 'const label = "threadId";', "hard-word", "threadId"],
    ["JSX 文本暴露标识符词", "export const A = () => <span>threadId</span>;", "hard-word", "threadId"],
    ["模板静态文本暴露 onChanged", "const msg = `刷新失败（onChanged）`;", "hard-word", "onChanged"],
    ["硬禁词 呈批（独立出现）", 'const tip = "等待呈批";', "hard-word", "呈批"],
    ["硬禁词 仅人类（非 仅人类可见）", 'const tip = "仅人类可操作";', "hard-word", "仅人类"],
    ["JSX 属性表达式字符串命中硬禁词", 'export const A = () => <B title={"主脑已重置"} />;', "hard-word", "主脑"],
    ["模板静态文本命中 您", "const t = `请确认您的选择`;", "pronoun-nin", "您"],
  ];

  for (const [name, code, rule, word] of clientMutations) {
    check(`变异必红：${name}`, () => {
      const r = lintSourceText("src/client/Mut.tsx", code, "client");
      const hit = r.violations.find((v) => v.rule === rule && v.word === word);
      assert(Boolean(hit), `expected ${rule}/${word}, got ${JSON.stringify(r.violations)}`);
      assert(r.violations.length >= 1, "expected at least one violation");
    });
  }

  check("变异必红：幽灵入口「重新呈批」不重复产生硬禁词「呈批」", () => {
    const r = lintSourceText("src/client/Mut.tsx", 'const tip = "请重新呈批";', "client");
    assert(r.violations.length === 1 && r.violations[0].word === "重新呈批", JSON.stringify(r.violations));
  });

  const backendMutations = [
    ["后端中文报错命中硬禁词", 'export function f(){ return { message: "已写入本地控制库" }; }', "hard-word", "本地控制库"],
    ["后端中文报错命中敬语", 'export function f(){ return { message: "请确认您要执行的操作" }; }', "pronoun-nin", "您"],
    ["后端中文报错命中 Owner", 'export function f(){ return { message: "请等待 Owner 确认" }; }', "owner-copy", "Owner"],
    ["后端中文报错命中幽灵入口", 'export const tip = "请到「关键成果管理」";', "ghost-entry", "关键成果管理"],
    ["后端模板静态文本命中幽灵入口", "export const tpl = `结果：${n} 条，等待重新呈批`;", "ghost-entry", "重新呈批"],
    ["后端 JSX 之外的模板命中硬禁词", "export const tpl = `已写入本地控制库`;", "hard-word", "本地控制库"],
  ];
  for (const [name, code, rule, word] of backendMutations) {
    check(`变异必红：${name}`, () => {
      const r = lintSourceText("src/app/MutBackend.ts", code, "backend");
      const hit = r.violations.find((v) => v.rule === rule && v.word === word);
      assert(Boolean(hit), `expected ${rule}/${word}, got ${JSON.stringify(r.violations)}`);
    });
  }

  check("后端只查展示文案：纯 ASCII 技术常量/协议字段/路径不误报", () => {
    const code = [
      'export const KEYS = ["threadId", "onChanged", "docId", "sessionUid", "rootFingerprint"];',
      'export const HASH = "SHA-256";',
      'export const CODEC = "UTF-8";',
      'export const re = /主脑|Owner|您/;',
      "// 主脑 墓碑 您 Owner",
      'export const raw = { threadId: "threadId", onChanged: "onChanged" };',
    ].join("\n");
    const r = lintSourceText("src/app/Technical.ts", code, "backend");
    assert(r.violations.length === 0, JSON.stringify(r.violations));
  });

  check("客户端键/标识符不误报，但显示值仍会命中", () => {
    const clean = lintSourceText(
      "src/client/Keys.tsx",
      'const threadId = "t"; const meta = { threadId: "t", onChanged: true }; const v = meta["threadId"]; export const X = () => <div onChanged={undefined}>{threadId}</div>;',
      "client",
    );
    assert(clean.violations.length === 0, JSON.stringify(clean.violations));
    const dirty = lintSourceText("src/client/Keys.tsx", 'const meta = { label: "threadId" };', "client");
    assert(dirty.violations.length === 1 && dirty.violations[0].word === "threadId", JSON.stringify(dirty.violations));
  });

  check("告警不阻断：中文括号 >14 字触发 long-parenthetical", () => {
    const r = lintSourceText("src/client/Warn.tsx", 'const tip = "提示（这段括号里的补充说明明显超过了十四个字需要人工复核）";', "client");
    assert(r.violations.length === 0, JSON.stringify(r.violations));
    const w = r.warnings.find((x) => x.rule === "long-parenthetical");
    assert(Boolean(w) && w.chars > 14, JSON.stringify(r.warnings));
  });

  check("告警不阻断：单条 UI 文案 >36 汉字触发 long-copy", () => {
    const long = "景".repeat(37);
    const r = lintSourceText("src/client/Warn.tsx", `const tip = "${long}";`, "client");
    assert(r.violations.length === 0, JSON.stringify(r.violations));
    const w = r.warnings.find((x) => x.rule === "long-copy" && x.han === 37);
    assert(Boolean(w), JSON.stringify(r.warnings));
  });

  check("告警边界：14 字括号与 36 汉字不告警", () => {
    const r = lintSourceText("src/client/WarnBoundary.tsx", `const a = "提示（${"补".repeat(14)}）"; const b = "${"景".repeat(36)}";`, "client");
    assert(r.warnings.length === 0, JSON.stringify(r.warnings));
  });

  // 端到端 CLI：临时目录 + --root/--files/--json，验证退出码与报告结构。
  const tmpRoot = mkdtempSync(join(tmpdir(), "copy-lint-selftest-"));
  try {
    mkdirSync(join(tmpRoot, "src", "client"), { recursive: true });
    mkdirSync(join(tmpRoot, "src", "app"), { recursive: true });
    mkdirSync(join(tmpRoot, "src", "domain"), { recursive: true });
    writeFileSync(join(tmpRoot, "src", "client", "Good.tsx"), GOOD_CLIENT, "utf8");
    writeFileSync(join(tmpRoot, "src", "app", "GoodBackend.ts"), GOOD_BACKEND, "utf8");
    writeFileSync(join(tmpRoot, "src", "domain", "AutoDiscoveredNew.ts"), 'export const message = "请确认您的选择";\n', "utf8");
    writeFileSync(join(tmpRoot, "src", "domain", "AutoDiscoveredWorker.mjs"), 'export const message = "请确认您的选择";\n', "utf8");
    writeFileSync(join(tmpRoot, "src", "client", "Bad.tsx"), 'export const Bad = () => <p>这是主脑文本，请您确认 Owner 的墓碑。</p>;\n', "utf8");
    writeFileSync(join(tmpRoot, "src", "client", "WarnOnly.tsx"), `export const W = () => <p>${"景".repeat(37)}</p>;\n`, "utf8");

    const runCli = (files) => spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--root", tmpRoot, "--files", files, "--json"],
      { encoding: "utf8", env: { ...process.env } },
    );

    check("CLI 端到端：正常夹具 exit 0 / --json PASS", () => {
      const res = runCli("src/client/Good.tsx,src/app/GoodBackend.ts");
      assert(res.status === 0, `exit=${res.status} stderr=${res.stderr}\nstdout=${res.stdout}`);
      const report = JSON.parse(res.stdout);
      assert(report.pass === true, "pass should be true");
      assert(report.files.scanned === 2, `scanned=${report.files.scanned}`);
      assert(report.counts.violations === 0, `violations=${report.counts.violations}`);
      assert(report.violations.length === 0 && report.warnings.length === 0, "clean fixture should have no findings");
    });

    check("CLI 端到端：变异夹具 exit 1 / 输出 file:line 报告", () => {
      const res = runCli("src/client/Bad.tsx");
      assert(res.status === 1, `expected exit 1, got ${res.status}`);
      const report = JSON.parse(res.stdout);
      assert(report.pass === false, "pass should be false");
      assert(report.files.scanned === 1 && report.files.missing.length === 0, "one scanned file expected");
      const words = new Set(report.violations.map((v) => v.word));
      for (const expected of ["主脑", "您", "Owner", "墓碑"]) assert(words.has(expected), `missing ${expected}: ${[...words].join(",")}`);
      for (const v of report.violations) {
        assert(v.file === "src/client/Bad.tsx" && v.line === 1 && typeof v.column === "number" && typeof v.snippet === "string", JSON.stringify(v));
      }
      const human = spawnSync(process.execPath, [SCRIPT_PATH, "--root", tmpRoot, "--files", "src/client/Bad.tsx"], { encoding: "utf8", env: { ...process.env } });
      assert(human.status === 1 && /Bad\.tsx:1:\d+/.test(human.stdout) && human.stdout.includes("FAIL"), human.stdout);
    });

    check("CLI 端到端：仅告警 exit 0 且报告 warnings", () => {
      const res = runCli("src/client/WarnOnly.tsx");
      assert(res.status === 0, `expected exit 0 for warning-only, got ${res.status}: ${res.stderr}`);
      const report = JSON.parse(res.stdout);
      assert(report.pass === true && report.counts.violations === 0, "warning-only should pass");
      assert(report.warnings.some((w) => w.rule === "long-copy" && w.han === 37), JSON.stringify(report.warnings));
    });

    check("CLI 端到端：缺失显式目标文件 exit 1", () => {
      const res = runCli("src/client/NoSuchFile.tsx");
      assert(res.status === 1, `expected exit 1, got ${res.status}`);
      const report = JSON.parse(res.stdout);
      assert(report.pass === false && report.files.missing.includes("src/client/NoSuchFile.tsx"), JSON.stringify(report.files));
    });

    check("默认范围自动发现新增后端文件：无需登记清单也会检查并拦截", () => {
      const report = runCopyLint(tmpRoot);
      const hit = report.violations.find((v) => v.file === "src/domain/AutoDiscoveredNew.ts" && v.word === "您");
      assert(Boolean(hit), `new backend file was not discovered/checked: ${JSON.stringify(report.violations)}`);
      const mjsHit = report.violations.find((v) => v.file === "src/domain/AutoDiscoveredWorker.mjs" && v.word === "您");
      assert(Boolean(mjsHit), `new .mjs backend file was not discovered/checked: ${JSON.stringify(report.violations)}`);
      assert(report.files.backend === 3, `expected all backend files discovered, got ${report.files.backend}`);
      assert(report.files.missing.length === 0, JSON.stringify(report.files.missing));
    });
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.pass);
  if (opts.json) {
    return { pass: failed.length === 0, total: results.length, failed: failed.length, cases: results };
  }
  for (const result of results) {
    console.log(`${result.pass ? "PASS" : "FAIL"}  ${result.name}${result.pass ? "" : `\n      ${result.error}`}`);
  }
  console.log(`\nSELF-TEST ${failed.length === 0 ? "PASS" : "FAIL"}: ${results.length - failed.length}/${results.length} cases`);
  return { pass: failed.length === 0, total: results.length, failed: failed.length, cases: results };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage() {
  return [
    "用法: node scripts/copy-lint.mjs [options]",
    "  --json                输出机器可读 JSON 报告",
    "  --root <dir>          扫描根目录（默认：仓库根）",
    "  --files a,b           只扫描指定文件（相对 root，可用逗号分隔或重复传）",
    "  --self-test           运行内置自测（内存夹具 + os.tmpdir 临时目录）",
    "  --help                显示本帮助",
  ].join("\n");
}

function parseArgs(argv) {
  const options = { json: false, selfTest: false, root: REPO_ROOT, files: [], help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--self-test") options.selfTest = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--root") {
      const value = argv[i + 1];
      if (!value) throw new Error("--root 需要目录参数");
      options.root = resolve(value);
      i += 1;
    } else if (arg.startsWith("--root=")) {
      options.root = resolve(arg.slice("--root=".length));
    } else if (arg === "--files") {
      const value = argv[i + 1];
      if (!value) throw new Error("--files 需要文件列表");
      options.files.push(...value.split(",").map((s) => s.trim()).filter(Boolean));
      i += 1;
    } else if (arg.startsWith("--files=")) {
      options.files.push(...arg.slice("--files=".length).split(",").map((s) => s.trim()).filter(Boolean));
    } else {
      throw new Error(`未知参数: ${arg}\n${usage()}`);
    }
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(String(error && error.message ? error.message : error));
    process.exit(1);
  }
  if (options.help) {
    console.log(usage());
    process.exit(0);
  }
  if (options.selfTest) {
    const result = runSelfTest({ json: options.json });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    process.exit(result.pass ? 0 : 1);
  }
  let report;
  try {
    report = runCopyLint(options.root, options.files.length ? options.files : null);
  } catch (error) {
    console.error(`copy-lint 执行失败: ${error && error.stack ? error.stack : error}`);
    process.exit(1);
  }
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatHumanReport(report));
  process.exit(report.pass ? 0 : 1);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]).toLowerCase() === resolve(SCRIPT_PATH).toLowerCase();
if (invokedDirectly) main();
