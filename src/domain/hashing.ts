/**
 * Single Source of Truth for SuperFish content hashing & normalization.
 *
 * Caliber v1 (exact parity with frozen `superfish.core.hashing`):
 * - `normalizeText(text)`: Unicode NFKC + trim leading/trailing whitespace.
 * - `contentHash(title, body)`: sha256(UTF-8(`${normalizeText(title)}\n${normalizeText(body)}`)).
 * - `bodyHash(body)`: sha256(UTF-8(normalizeText(body))).
 * - Calibration vectors stored in `mem_meta`:
 *     contentHash("标题", "正文") === "7f31287e6d43045a63156ecf43892dbf4f0fc5927b9d6c329ddfddd6ef30e075"
 *     bodyHash("正文")            === "d661c3d96d53ebc0ca8a55aae24b5df4a4d1bf28d37337b982fe8ebf54846eeb"
 */
import { createHash } from "node:crypto";

export const CALIBER_VERSION = "v1";

export const EXPECTED_CONTENT_HASH_VECTOR =
  "7f31287e6d43045a63156ecf43892dbf4f0fc5927b9d6c329ddfddd6ef30e075";
export const EXPECTED_BODY_HASH_VECTOR =
  "d661c3d96d53ebc0ca8a55aae24b5df4a4d1bf28d37337b982fe8ebf54846eeb";

export function normalizeText(text: string): string {
  return text.normalize("NFKC").trim();
}

export function sha256Hex(material: string | Uint8Array): string {
  return createHash("sha256").update(material).digest("hex");
}

export function lfSha256Hex(raw: Buffer): string {
  // Normalize CRLF -> LF on raw UTF-8 text (matching Python text-mode read for role prompts).
  const text = raw.toString("utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return sha256Hex(Buffer.from(text, "utf8"));
}

export function contentHash(title: string, body: string): string {
  return sha256Hex(`${normalizeText(title)}\n${normalizeText(body)}`);
}

export function bodyHash(body: string): string {
  return sha256Hex(normalizeText(body));
}

export function caliberStamp(kind: "content_hash" | "body_hash"): string {
  if (kind === "content_hash") {
    return `${CALIBER_VERSION}:sha256(nfkc-strip(title) || LF || nfkc-strip(body))`;
  }
  return `${CALIBER_VERSION}:sha256(nfkc-strip(body))`;
}

export interface HashCaliberVerification {
  readonly ok: boolean;
  readonly computedContentVector: string;
  readonly expectedContentVector: string;
  readonly computedBodyVector: string;
  readonly expectedBodyVector: string;
}

export function verifyHashCaliber(
  storedContentVector?: string,
  storedBodyVector?: string,
): HashCaliberVerification {
  const expectedContentVector = storedContentVector ?? EXPECTED_CONTENT_HASH_VECTOR;
  const expectedBodyVector = storedBodyVector ?? EXPECTED_BODY_HASH_VECTOR;
  const computedContentVector = contentHash("标题", "正文");
  const computedBodyVector = bodyHash("正文");
  return {
    ok:
      computedContentVector === expectedContentVector
      && computedBodyVector === expectedBodyVector,
    computedContentVector,
    expectedContentVector,
    computedBodyVector,
    expectedBodyVector,
  };
}
