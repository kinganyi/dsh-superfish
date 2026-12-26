import { extname } from "node:path";
import { parseImage } from "./image.ts";
import { parseMedia } from "./media.ts";
import { parseXlsx } from "./xlsx.ts";
import { parseZip, PreviewLimit, verify } from "./zip.ts";

export const MAX_PARSE_BYTES = 16 * 1024 * 1024;

function parseText(b: Buffer) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(b);
  verify(!/[\x00-\x08\x0e-\x1f]/.test(text));
  let lines = text ? 1 : 0;
  for (let i = 0; i < text.length; i++) if (text[i] === "\r" || (text[i] === "\n" && text[i - 1] !== "\r")) lines++;
  return { encoding: "utf-8", lines, preview: text.slice(0, 4096), truncated: text.length > 4096 };
}

function markdown(b: Buffer) {
  const text = parseText(b);
  return { ...text, headings: Array.from(text.preview.matchAll(/^(#{1,6})[ \t]+(.+)$/gm),
    m => ({ depth: m[1].length, title: m[2].trim() })).slice(0, 32) };
}

function pdf(b: Buffer) {
  const text = b.toString("latin1");
  const header = /^%PDF-(1\.[0-7]|2\.0)\b/.exec(text);
  verify(header && /%%EOF\s*$/.test(text.slice(-1024)));
  // Header-level preview only: object streams may hide page dictionaries. Do not
  // report a misleading zero or sum nested /Pages counts for such documents.
  const streams = /\bstream\r?\n/g;
  const pieces: string[] = [];
  let pos = 0;
  for (let m; (m = streams.exec(text));) {
    const stop = text.indexOf("endstream", streams.lastIndex);
    verify(stop >= 0 && pieces.length < 65536);
    pieces.push(text.slice(pos, m.index));
    pos = streams.lastIndex = stop + 9;
  }
  pieces.push(text.slice(pos));
  const objects = pieces.join(" ");
  const pages = objects.match(/\/Type\s*\/Page\b/g)?.length;
  const counts = objects.matchAll(/\/Type\s*\/Pages\b[^<>]{0,512}?\/Count\s+(\d+)/g);
  let count = pages ?? 0;
  for (const match of counts) count = Math.max(count, Number(match[1]));
  verify(Number.isSafeInteger(count) && (count || /\/ObjStm\b/.test(objects)));
  return { version: header[1], pageCount: count || null, title: /\/Title\s*\(([^()]{1,256})\)/.exec(objects)?.[1] ?? null };
}

function link(_: Buffer, __: string, target: string) {
  verify(/^https?:\/\//i.test(target) && !/[\x00-\x20\\]/.test(target) && target.length <= 4096);
  const url = new URL(target);
  verify(!url.username && !url.password && url.hostname);
  // Never fetch an external destination or persist its query, fragment or path.
  return { protocol: url.protocol, host: url.host, origin: url.origin };
}

export const artifactParsers = {
  text: { extensions: "txt log csv tsv json jsonl js jsx mjs cjs ts tsx css html xml yaml yml toml ini sql sh py rs java go c cpp h cs rb php vue swift kt ps1", parse: parseText },
  markdown: { extensions: "md mdx markdown", parse: markdown },
  image: { extensions: "png jpg jpeg gif webp", parse: parseImage },
  media: { extensions: "wav mp3 ogg mp4 m4a mov webm", parse: parseMedia },
  zip: { extensions: "zip", parse: parseZip },
  xlsx: { extensions: "xlsx", parse: parseXlsx },
  pdf: { extensions: "pdf", parse: pdf },
  link: { extensions: "", parse: link },
} as const;

type Kind = keyof typeof artifactParsers;
export type ArtifactSummary =
  | { status: "ok"; kind: Kind; metadata: Record<string, unknown> }
  | { status: "degraded"; kind: Kind | "unknown" | "oversize"; reason: "invalid" | "unsupported" | "too_large" | "preview_limit" };

/** Pass a name and exact bytes for files, a URL alone for a link. No I/O. */
export function parseArtifact(name: string, bytes?: Buffer, size = bytes?.length ?? 0): ArtifactSummary {
  if (size > MAX_PARSE_BYTES || (bytes?.length ?? 0) > MAX_PARSE_BYTES) {
    return { kind: "oversize", status: "degraded", reason: "too_large" };
  }
  const ext = extname(name).slice(1).toLowerCase();
  const kind = !bytes ? "link" : ext && (Object.keys(artifactParsers) as Kind[])
    .find(k => artifactParsers[k].extensions.split(" ").includes(ext));
  if (!kind) return { kind: "unknown", status: "degraded", reason: "unsupported" };
  try {
    verify(!bytes || bytes.length === size);
    const metadata = artifactParsers[kind].parse(bytes ?? Buffer.alloc(0), ext, name);
    return { kind, status: "ok", metadata };
  } catch (e) {
    return { kind, status: "degraded", reason: e instanceof PreviewLimit ? "preview_limit" : "invalid" };
  }
}
