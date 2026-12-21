/**
 * Safe incremental projection of the Context V2 single-turn reply protocol.
 *
 * Context V2 asks the model for exactly one JSON object: {"text":"..."} (optionally with a
 * `proposal`, `lookup` or other fields). The wrapper, keys, JSON escapes, proposal text,
 * lookup arguments, thinking/reasoning and every other field are control material and must never
 * be forwarded as visible text. This projector scans raw provider chunks and forwards only the
 * decoded characters of the top-level `text` string value after applying the same visible rules
 * as the existing v2 parser: trim, then drop citations whose number is outside the evidence
 * range. `modelAnswer` in companion-inquiry.ts stays the only authority on the final text.
 *
 * Nothing is guessed: if the root is not a JSON object (plain text / fenced JSON / leading
 * non-space text) no incremental output happens. `complete(finalVisibleText)` then emits the
 * already validated final answer in one delayed delta — explicitly NOT incremental streaming.
 * If an incremental run cannot be reconciled with the final validated answer (e.g. duplicated
 * top-level `text` keys that JSON.parse resolves to the last value), `complete` reports
 * "mismatch" so the caller can fail closed instead of displaying text that is not what is saved.
 */
export type CompanionVisibleTextOutcome =
  | "incremental"
  | "buffered"
  | "unchanged"
  | "emit-failed"
  | "mismatch";

export interface CompanionVisibleTextProjectorOptions {
  /** Number of assembled evidence sources; citations outside 1..sourceCount are dropped. */
  readonly sourceCount: number;
  /** Receives visible answer fragments only. Throwing marks the stream failed; never rethrown. */
  readonly emit: (delta: string) => void;
}

export interface CompanionVisibleTextProjector {
  /** Visible text successfully handed to `emit` so far (never includes dropped/control chars). */
  readonly emitted: string;
  readonly emitFailed: boolean;
  /** True once the raw output was recognised as a JSON object (incremental scanner active). */
  readonly incremental: boolean;
  /** Feed one raw provider text chunk. Safe to call across arbitrary chunk boundaries. */
  push(chunk: string): void;
  /**
   * Reconcile with the final validated visible answer and emit only what is still missing.
   * Never throws for `emit` failures; returns "mismatch" when already-emitted text is not a
   * prefix of the final answer.
   */
  complete(finalVisibleText: string): CompanionVisibleTextOutcome;
}

const TRIM_WS = /^\s$/u;
const HEX = /^[0-9a-fA-F]$/;

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
});

function isJsonWhitespaceChar(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isDigitChar(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

/** Same transformation as `answer.trim().replace(/\[(\d+)\]/g, keep only valid n)`, streaming. */
class VisibleFieldFilter {
  private rawStarted = false;
  private pendingWhitespace = "";
  private citation: string | null = null;

  constructor(
    private readonly sourceCount: number,
    private readonly output: (text: string) => void,
  ) {}

  /** Feed one decoded, well-formed code point from the top-level `text` string. */
  feed(ch: string): void {
    if (TRIM_WS.test(ch)) {
      if (!this.rawStarted) return; // leading whitespace is trimmed away
      if (this.citation !== null) this.flushCitationLiteral();
      this.pendingWhitespace += ch;
      return;
    }
    if (!this.rawStarted) {
      this.rawStarted = true;
      this.pendingWhitespace = "";
    } else if (this.pendingWhitespace.length > 0) {
      const whitespace = this.pendingWhitespace;
      this.pendingWhitespace = "";
      this.output(whitespace);
    }
    this.feedNonWhitespace(ch);
  }

  /** End of the field: trailing raw whitespace is trimmed, an unfinished '[' stays literal. */
  end(): void {
    if (this.citation !== null) this.flushCitationLiteral();
    this.pendingWhitespace = "";
    this.rawStarted = false;
  }

  private feedNonWhitespace(ch: string): void {
    if (this.citation !== null) {
      if (isDigitChar(ch)) {
        this.citation += ch;
        return;
      }
      const digits = this.citation.slice(1);
      if (ch === "]" && digits.length > 0) {
        if (this.isValidCitation(digits)) this.output(this.citation + "]");
        this.citation = null;
        return;
      }
      this.flushCitationLiteral();
    }
    if (ch === "[") {
      this.citation = "[";
      return;
    }
    this.output(ch);
  }

  private isValidCitation(digits: string): boolean {
    const n = Number(digits);
    return Number.isFinite(n) && n > 0 && n <= this.sourceCount;
  }

  private flushCitationLiteral(): void {
    if (this.citation === null) return;
    const literal = this.citation;
    this.citation = null;
    this.output(literal);
  }
}

type ParserPhase =
  | "root-key-or-end"
  | "key"
  | "colon"
  | "value-start"
  | "capture-string"
  | "skip-string"
  | "skip-structured"
  | "skip-primitive"
  | "after-root-value"
  | "done"
  | "failed";

type EscapePhase = "none" | "slash" | "unicode";

/**
 * Single-pass scanner for the root JSON object. It tracks depth so nested objects (for example
 * `proposal.text`, any `tool_calls[].arguments` or a `lookup` object) are skipped and never
 * mistaken for the top-level `text` field.
 */
class IncrementalAnswerJsonParser {
  private phase: ParserPhase = "root-key-or-end";

  private keyDecoded = "";
  private keyEscape: EscapePhase = "none";
  private keyHex = "";
  private currentKeyIsText = false;
  private capturedTextValue = false;

  private capEscape: EscapePhase = "none";
  private capHex = "";
  private pendingHigh: number | null = null;

  private skipEscaped = false;
  private skipInString = false;
  private skipDepth = 0;

  private readonly filter: VisibleFieldFilter;

  constructor(
    sourceCount: number,
    private readonly onVisible: (text: string) => void,
  ) {
    this.filter = new VisibleFieldFilter(sourceCount, onVisible);
  }

  get failed(): boolean {
    return this.phase === "failed";
  }

  feed(chunk: string): void {
    for (let i = 0; i < chunk.length; i += 1) {
      if (this.phase === "failed") return;
      if (!this.consume(chunk[i]!)) return;
    }
  }

  private fail(): false {
    this.phase = "failed";
    return false;
  }

  private consume(ch: string): boolean {
    switch (this.phase) {
      case "root-key-or-end":
        if (isJsonWhitespaceChar(ch)) return true;
        if (ch === "}") {
          this.phase = "done";
          return true;
        }
        if (ch === '"') {
          this.phase = "key";
          this.keyDecoded = "";
          this.keyEscape = "none";
          this.keyHex = "";
          return true;
        }
        return this.fail();
      case "key":
        return this.consumeKeyChar(ch);
      case "colon":
        if (isJsonWhitespaceChar(ch)) return true;
        if (ch === ":") {
          this.phase = "value-start";
          return true;
        }
        return this.fail();
      case "value-start":
        return this.startValue(ch);
      case "capture-string":
        return this.consumeCaptureChar(ch);
      case "skip-string":
        if (this.skipEscaped) {
          this.skipEscaped = false;
          return true;
        }
        if (ch === "\\") {
          this.skipEscaped = true;
          return true;
        }
        if (ch === '"') {
          this.phase = "after-root-value";
          return true;
        }
        if (ch < " ") return this.fail();
        return true;
      case "skip-structured":
        if (this.skipInString) {
          if (this.skipEscaped) {
            this.skipEscaped = false;
            return true;
          }
          if (ch === "\\") {
            this.skipEscaped = true;
            return true;
          }
          if (ch === '"') {
            this.skipInString = false;
            return true;
          }
          if (ch < " ") return this.fail();
          return true;
        }
        if (ch === '"') {
          this.skipInString = true;
          this.skipEscaped = false;
          return true;
        }
        if (ch === "{" || ch === "[") {
          this.skipDepth += 1;
          return true;
        }
        if (ch === "}" || ch === "]") {
          this.skipDepth -= 1;
          if (this.skipDepth === 0) this.phase = "after-root-value";
          return true;
        }
        return true;
      case "skip-primitive":
        if (ch === ",") {
          this.phase = "root-key-or-end";
          return true;
        }
        if (ch === "}") {
          this.phase = "done";
          return true;
        }
        if (isJsonWhitespaceChar(ch)) {
          this.phase = "after-root-value";
          return true;
        }
        if (ch === "{" || ch === "[" || ch === '"') return this.fail();
        return true;
      case "after-root-value":
        if (isJsonWhitespaceChar(ch)) return true;
        if (ch === ",") {
          this.phase = "root-key-or-end";
          return true;
        }
        if (ch === "}") {
          this.phase = "done";
          return true;
        }
        return this.fail();
      case "done":
        return isJsonWhitespaceChar(ch) ? true : this.fail();
      case "failed":
        return false;
    }
  }

  private consumeKeyChar(ch: string): boolean {
    if (this.keyEscape === "slash") {
      if (ch === "u") {
        this.keyEscape = "unicode";
        this.keyHex = "";
        return true;
      }
      const simple = SIMPLE_ESCAPES[ch];
      if (simple === undefined) return this.fail();
      this.keyDecoded += simple;
      this.keyEscape = "none";
      return true;
    }
    if (this.keyEscape === "unicode") {
      if (!HEX.test(ch)) return this.fail();
      this.keyHex += ch;
      if (this.keyHex.length === 4) {
        this.keyDecoded += String.fromCharCode(Number.parseInt(this.keyHex, 16));
        this.keyEscape = "none";
        this.keyHex = "";
      }
      return true;
    }
    if (ch === "\\") {
      this.keyEscape = "slash";
      return true;
    }
    if (ch === '"') {
      this.currentKeyIsText = this.keyDecoded === "text";
      this.keyDecoded = "";
      this.phase = "colon";
      return true;
    }
    if (ch < " ") return this.fail();
    this.keyDecoded += ch;
    return true;
  }

  private startValue(ch: string): boolean {
    if (isJsonWhitespaceChar(ch)) return true;
    const isTextKey = this.currentKeyIsText;
    this.currentKeyIsText = false;
    if (ch === '"') {
      if (isTextKey) {
        if (this.capturedTextValue) {
          // A second top-level "text" string value: JSON.parse keeps the last. Already emitted
          // characters cannot be retracted, so stop emitting here; `complete` fails closed when
          // the last value differs from what was shown.
          this.phase = "skip-string";
          this.skipEscaped = false;
          return true;
        }
        this.capturedTextValue = true;
        this.phase = "capture-string";
        this.capEscape = "none";
        this.capHex = "";
        this.pendingHigh = null;
        return true;
      }
      this.phase = "skip-string";
      this.skipEscaped = false;
      return true;
    }
    if (ch === "{" || ch === "[") {
      this.phase = "skip-structured";
      this.skipDepth = 1;
      this.skipInString = false;
      this.skipEscaped = false;
      return true;
    }
    if (ch === "-" || isDigitChar(ch) || ch === "t" || ch === "f" || ch === "n") {
      this.phase = "skip-primitive";
      return true;
    }
    return this.fail();
  }

  private consumeCaptureChar(ch: string): boolean {
    if (this.capEscape === "slash") {
      if (ch === "u") {
        this.capEscape = "unicode";
        this.capHex = "";
        return true;
      }
      const simple = SIMPLE_ESCAPES[ch];
      if (simple === undefined) return this.fail();
      this.capEscape = "none";
      return this.acceptDecodedUnit(simple.charCodeAt(0));
    }
    if (this.capEscape === "unicode") {
      if (!HEX.test(ch)) return this.fail();
      this.capHex += ch;
      if (this.capHex.length === 4) {
        const unit = Number.parseInt(this.capHex, 16);
        this.capEscape = "none";
        this.capHex = "";
        return this.acceptDecodedUnit(unit);
      }
      return true;
    }
    if (ch === "\\") {
      this.capEscape = "slash";
      return true;
    }
    if (ch === '"') {
      if (this.pendingHigh !== null) return this.fail();
      this.filter.end();
      this.phase = "after-root-value";
      return true;
    }
    if (ch < " ") return this.fail();
    return this.acceptDecodedUnit(ch.charCodeAt(0));
  }

  private acceptDecodedUnit(unit: number): boolean {
    if (this.pendingHigh !== null) {
      if (unit >= 0xdc00 && unit <= 0xdfff) {
        const pair = String.fromCharCode(this.pendingHigh, unit);
        this.pendingHigh = null;
        return this.feedDecoded(pair);
      }
      return this.fail();
    }
    if (unit >= 0xd800 && unit <= 0xdbff) {
      this.pendingHigh = unit;
      return true;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return this.fail();
    return this.feedDecoded(String.fromCharCode(unit));
  }

  private feedDecoded(piece: string): boolean {
    for (const ch of piece) {
      const cp = ch.codePointAt(0)!;
      if (cp < 0x20) {
        if (cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) return this.fail();
      } else if (cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
        return this.fail();
      }
      this.filter.feed(ch);
      if (this.phase === "failed") return false;
    }
    return true;
  }
}

class CompanionVisibleTextProjectorImpl implements CompanionVisibleTextProjector {
  emitted = "";
  emitFailed = false;
  private mode: "undecided" | "incremental" | "buffered" = "undecided";
  private parser: IncrementalAnswerJsonParser | null = null;
  /** Visible text decoded during the current push() call; flushed as at most one delta. */
  private outBuffer = "";

  constructor(private readonly options: CompanionVisibleTextProjectorOptions) {}

  get incremental(): boolean {
    return this.mode === "incremental";
  }

  push(chunk: string): void {
    if (typeof chunk !== "string" || chunk.length === 0 || this.emitFailed) return;
    if (this.mode === "buffered") return;
    if (this.mode === "undecided") {
      let start = -1;
      for (let i = 0; i < chunk.length; i += 1) {
        const ch = chunk[i]!;
        if (TRIM_WS.test(ch)) continue;
        if (ch === "{") {
          this.mode = "incremental";
          start = i;
          this.parser = new IncrementalAnswerJsonParser(
            Math.max(0, Math.floor(this.options.sourceCount)),
            (text) => { this.outBuffer += text; },
          );
        } else {
          this.mode = "buffered";
        }
        break;
      }
      if (start < 0) return;
      this.outBuffer = "";
      // The parser starts inside the root object: the deciding "{" is already consumed.
      this.parser!.feed(chunk.slice(start + 1));
      this.flushOutput();
      return;
    }
    this.outBuffer = "";
    this.parser?.feed(chunk);
    this.flushOutput();
  }

  complete(finalVisibleText: string): CompanionVisibleTextOutcome {
    if (this.emitFailed) return "emit-failed";
    if (this.mode !== "incremental") {
      if (finalVisibleText.length > 0) this.emitNow(finalVisibleText);
      this.mode = "buffered";
      return this.emitFailed ? "emit-failed" : "buffered";
    }
    if (finalVisibleText === this.emitted) return "unchanged";
    if (finalVisibleText.startsWith(this.emitted)) {
      const rest = finalVisibleText.slice(this.emitted.length);
      if (rest.length > 0) this.emitNow(rest);
      if (this.emitFailed) return "emit-failed";
      return "incremental";
    }
    return "mismatch";
  }

  /** At most one broker delta per provider chunk: bounded event count, still true incremental. */
  private flushOutput(): void {
    if (this.outBuffer.length === 0) return;
    const text = this.outBuffer;
    this.outBuffer = "";
    this.emitNow(text);
  }

  private emitNow(text: string): void {
    if (text.length === 0 || this.emitFailed) return;
    try {
      this.options.emit(text);
      this.emitted += text;
    } catch {
      this.emitFailed = true;
    }
  }
}

export function createCompanionVisibleTextProjector(
  options: CompanionVisibleTextProjectorOptions,
): CompanionVisibleTextProjector {
  return new CompanionVisibleTextProjectorImpl(options);
}
