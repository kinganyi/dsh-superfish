/**
 * W3 项目跟进深化 · 成果 8+2 真实预览与版内位置批注服务。
 *
 * Sources of truth:
 *  - Immutable snapshots and annotations are the W1-B ledger tables (`sf_artifact_snapshots`,
 *    `sf_artifact_annotations`, control 0079). This service is a read-only projection over the
 *    ledger plus an on-demand preview recomputed from the verified blob bytes — never from
 *    user-supplied metadata and never persisted in the control DB.
 *  - Preview kinds are the 8 native types (text/code/markdown, image, video, audio,
 *    spreadsheet, pdf, archive, link) + Office body text (docx/pptx) + the honest
 *    metadata fallback for unknown / oversize files. A fallback is *labelled* as such:
 *    `previewQuality: 'metadata_fallback'` and a visible `notice` (never passed off as a
 *    native rendering).
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ArtifactLedgerService, type ArtifactSnapshot } from '../artifacts/artifact-ledger-service.ts';
import { blobPath, openBlobFile } from '../artifacts/blob-files.ts';
import { parseArtifact } from '../artifacts/parsers/index.ts';
import { zipDirectory } from '../artifacts/parsers/zip.ts';
import type { SqlDatabase } from '../../storage/sqlite-engine.ts';

export class W3RequestError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'W3RequestError';
    this.code = code;
    this.status = status;
  }
}

export type W3PreviewKind =
  | 'text' | 'image' | 'video' | 'audio' | 'spreadsheet' | 'pdf' | 'archive' | 'link'
  | 'office' | 'fallback' | 'none';

export type W3PreviewQuality = 'native' | 'metadata_fallback' | 'none';

/** Ledger anchors plus W3 extensions kept in the same `anchor_json` column (validated here). */
export type W3ArtifactAnchor =
  | { kind: 'text' | 'range'; start: number; end: number }
  | { kind: 'point'; x: number; y: number }
  | { kind: 'time'; seconds: number; endSeconds?: number }
  | { kind: 'table_cell'; sheet: string; cell: string }
  | { kind: 'rect'; x: number; y: number; w: number; h: number }
  | { kind: 'page'; page: number };

export interface W3PreviewPayload {
  kind: W3PreviewKind;
  previewQuality: W3PreviewQuality;
  /** Visible honesty label required for every non-native (metadata fallback) preview. */
  notice: string | null;
  format?: string;
  text?: string;
  lineStarts?: number[];
  lineCount?: number;
  byteLength?: number;
  truncated?: boolean;
  language?: string | null;
  headings?: Array<{ depth: number; title: string }>;
  url?: string;
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  pageCount?: number | null;
  title?: string | null;
  sheets?: Array<{ name: string; cells: Array<{ ref: string; value: string | number | boolean | null }> }>;
  entryCount?: number;
  tree?: unknown[];
  host?: string;
  origin?: string;
  protocol?: string;
  paragraphs?: string[];
  note?: string;
  reason?: string;
  fileName?: string;
  sizeBytes?: number;
  sha256?: string;
  mime?: string | null;
}

export interface W3AnnotationView {
  annotationId: string;
  deliveryId: string;
  snapshotSha256: string;
  anchor: W3ArtifactAnchor;
  body: string;
  actor: string;
  createdAt: string;
  verdict: 'pending' | 'confirmed' | 'rejected' | 'iterate' | 'adopted';
  verdictNote: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  adoptedInDeliveryId: string | null;
  attribution: Record<string, unknown> | null;
  adoption: { state: 'open' | 'confirmed' | 'rejected' | 'iterate' | 'adopted'; label: string; adoptedVersionLabel: string | null };
}

export interface W3ArtifactVersionRow {
  deliveryId: string;
  groupId: string;
  versionLabel: string;
  kind: string;
  title: string;
  createdAt: string;
  byBotName: string | null;
  bySessionUid: string | null;
  ordinal: number;
  accepted: boolean;
  snapshot: { snapshotSha256: string; sizeBytes: number } | null;
  previewKind: W3PreviewKind | null;
}

export interface W3OutcomeVersions {
  outcomeId: string;
  outcomeName: string;
  acceptedVersionId: string | null;
  versions: W3ArtifactVersionRow[];
}

export interface W3ArtifactView {
  deliveryId: string;
  outcomeId: string;
  outcomeName: string;
  groupId: string;
  versionLabel: string;
  kind: string;
  title: string;
  summary: string;
  createdAt: string;
  byBotName: string | null;
  bySessionUid: string | null;
  accepted: boolean;
  acceptedVersionId: string | null;
  snapshot: ArtifactSnapshot | null;
  drift: 'current' | 'changed' | 'missing' | null;
  preview: W3PreviewPayload;
  annotations: W3AnnotationView[];
  adoptedFrom: W3AnnotationView[];
}

type Row = Record<string, unknown>;

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function parseSummaryJson(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' ? v as Record<string, unknown> : null;
  } catch { return null; }
}

export function extOfUri(uri: string): string {
  const clean = uri.split(/[?#]/)[0] ?? '';
  const m = /\.([A-Za-z0-9]{1,12})$/.exec(clean);
  return m ? m[1]!.toLowerCase() : '';
}

function fileNameOf(uri: string): string {
  const parts = uri.split(/[\\/]/);
  return parts[parts.length - 1] || uri.slice(0, 120) || '未命名文件';
}

const TEXT_EXT = new Set(['txt', 'log', 'csv', 'tsv', 'json', 'jsonl', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'css',
  'html', 'xml', 'yaml', 'yml', 'toml', 'ini', 'sql', 'sh', 'py', 'rs', 'java', 'go', 'c', 'cpp', 'h', 'cs', 'rb',
  'php', 'vue', 'swift', 'kt', 'ps1']);
const MD_EXT = new Set(['md', 'mdx', 'markdown']);
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif']);
const AUDIO_EXT = new Set(['wav', 'mp3', 'ogg', 'm4a', 'flac', 'aac']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'webm', 'm4v']);
const CODE_EXT = new Set([...TEXT_EXT].filter(e => !['txt', 'log', 'csv', 'tsv'].includes(e)));

export function previewKindFromName(deliveryKind: string, uri: string, summaryJson?: unknown): W3PreviewKind | null {
  if (deliveryKind === 'link') return 'link';
  if (deliveryKind === 'text') return 'text';
  if (deliveryKind === 'image') return 'image';
  if (deliveryKind === 'video') return 'video';
  if (deliveryKind === 'audio') return 'audio';
  const summary = parseSummaryJson(summaryJson);
  if (deliveryKind === 'file') {
    if (summary && summary.status === 'ok') {
      switch (summary.kind) {
        case 'text': case 'markdown': return 'text';
        case 'image': return 'image';
        case 'media': return AUDIO_EXT.has(extOfUri(uri)) ? 'audio' : 'video';
        case 'xlsx': return 'spreadsheet';
        case 'pdf': return 'pdf';
        case 'zip': return 'archive';
        case 'unknown': case 'oversize': return 'fallback';
        default: break;
      }
    }
    if (summary && summary.status === 'degraded') return 'fallback';
    const ext = extOfUri(uri);
    if (MD_EXT.has(ext) || TEXT_EXT.has(ext)) return 'text';
    if (IMAGE_EXT.has(ext)) return 'image';
    if (AUDIO_EXT.has(ext)) return 'audio';
    if (VIDEO_EXT.has(ext)) return 'video';
    if (ext === 'xlsx') return 'spreadsheet';
    if (ext === 'pdf') return 'pdf';
    if (ext === 'zip') return 'archive';
    if (ext === 'docx' || ext === 'pptx') return 'office';
    return 'fallback';
  }
  return null;
}

const MIME: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv', pdf: 'application/pdf',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
  zip: 'application/zip', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function mimeOf(uri: string): string | null { return MIME[extOfUri(uri)] ?? null; }

/** Reproduce the ledger's summary normaliser (only number/boolean metadata, sheet names hashed). */
export function summaryForW3(name: string, bytes: Buffer, size = bytes.length): Record<string, unknown> {
  const result = parseArtifact(name, bytes, size) as unknown as { status: string; kind: string; metadata?: Record<string, unknown>; reason?: string };
  if (result.status !== 'ok') return result as unknown as Record<string, unknown>;
  const metadata: Record<string, unknown> = {};
  const full = result.metadata ?? {};
  for (const [key, v] of Object.entries(full)) {
    if (typeof v === 'number' || typeof v === 'boolean') metadata[key] = v;
  }
  if (Array.isArray(full.headings)) metadata.headingCount = full.headings.length;
  if (Array.isArray(full.sheets)) {
    metadata.sheets = full.sheets.map(s => {
      const sh = s as { name?: unknown; cells?: unknown };
      return { nameHash: createHash('sha256').update(String(sh.name ?? '')).digest('hex'), cellCount: Array.isArray(sh.cells) ? sh.cells.length : 0 };
    });
  }
  return { ...result, metadata };
}

function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') lines += 1;
  return lines;
}

function textPayload(buf: Buffer, opts: { format: string; totalSize: number; language?: string | null; headings?: Array<{ depth: number; title: string }> }): W3PreviewPayload {
  const limit = 256 * 1024;
  let slice = buf.length > limit ? buf.subarray(0, limit) : buf;
  if (buf.length > limit) {
    const nl = slice.lastIndexOf(0x0a);
    if (nl > 0) slice = slice.subarray(0, nl + 1);
  }
  const text = new TextDecoder('utf-8').decode(slice);
  const lineStarts: number[] = [0];
  for (let i = 0; i < slice.length; i++) if (slice[i] === 0x0a) lineStarts.push(i + 1);
  if (lineStarts.length > 1 && lineStarts[lineStarts.length - 1] === slice.length) lineStarts.pop();
  return {
    kind: 'text', previewQuality: 'native', notice: null,
    format: opts.format, text, lineStarts, lineCount: countLines(text), byteLength: opts.totalSize,
    truncated: buf.length > slice.length, language: opts.language ?? null, headings: opts.headings,
  };
}

function fallbackPayload(input: { reason: string; fileName: string; sizeBytes: number; sha256: string; uri: string }): W3PreviewPayload {
  return {
    kind: 'fallback', previewQuality: 'metadata_fallback',
    notice: '基础预览（元信息兜底）：该文件没有原生渲染，仅展示文件元信息，不是完整内容预览。',
    reason: input.reason, fileName: input.fileName, sizeBytes: input.sizeBytes, sha256: input.sha256,
    mime: mimeOf(input.uri),
  };
}

function nonePayload(): W3PreviewPayload {
  return { kind: 'none', previewQuality: 'none', notice: '该版本还没有不可变快照，请先生成快照再预览。' };
}

function decodeXmlText(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, k: string) => {
    const lower = k.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    const code = lower.startsWith('#x') ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

/** Office body text (docx paragraphs / pptx slide text) from the OOXML zip — no external libs. */
export function officeText(buf: Buffer, ext: string): { paragraphs: string[]; truncated: boolean } | null {
  try {
    const { entries, xml } = zipDirectory(buf);
    const paragraphs: string[] = [];
    if (ext === 'docx') {
      if (!entries.has('word/document.xml')) return null;
      const doc = xml('word/document.xml');
      const pRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
      let m: RegExpExecArray | null;
      while ((m = pRe.exec(doc)) && paragraphs.length < 2000) {
        const parts = [...m[1]!.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map(x => decodeXmlText(x[1]!)).join('');
        if (parts.trim()) paragraphs.push(parts.slice(0, 20000));
      }
      return { paragraphs, truncated: paragraphs.length >= 2000 };
    }
    if (ext === 'pptx') {
      const slides = [...entries.keys()].filter(k => /^ppt\/slides\/slide\d+\.xml$/.test(k))
        .sort((a, b) => Number(a.match(/slide(\d+)/)?.[1] ?? 0) - Number(b.match(/slide(\d+)/)?.[1] ?? 0));
      for (const slide of slides.slice(0, 200)) {
        const body = xml(slide);
        const text = [...body.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map(x => decodeXmlText(x[1]!)).join(' ');
        if (text.trim()) paragraphs.push(`第 ${paragraphs.length + 1} 页：${text.slice(0, 20000)}`);
      }
      return { paragraphs, truncated: slides.length > 200 };
    }
  } catch { return null; }
  return null;
}

async function readBlobBytes(dataRoot: string, snapshot: ArtifactSnapshot): Promise<Buffer> {
  const handle = await openBlobFile(dataRoot, snapshot.snapshotSha256, snapshot.sizeBytes);
  try { return await handle.readFile(); } finally { await handle.close(); }
}

function fallbackFromSummary(sm: Record<string, unknown> | null, snapshot: ArtifactSnapshot, uri: string): W3PreviewPayload {
  const reason = str(sm?.reason) || (sm?.status === 'degraded' ? 'invalid' : 'unknown');
  return fallbackPayload({ reason, fileName: fileNameOf(uri), sizeBytes: snapshot.sizeBytes, sha256: snapshot.snapshotSha256, uri });
}

export class W3ArtifactReviewService {
  private readonly db: SqlDatabase;
  private readonly dataRoot: string;

  constructor(options: { controlDb: SqlDatabase; dataRoot: string }) {
    this.db = options.controlDb;
    this.dataRoot = options.dataRoot;
  }

  private ledger(): ArtifactLedgerService {
    return new ArtifactLedgerService({ controlDb: this.db, dataRoot: this.dataRoot });
  }

  private delivery(projectId: string, deliveryId: string): Row | undefined {
    return this.db.prepare(`SELECT d.delivery_id, d.outcome_id, d.group_id, d.version_label, d.kind, d.title,
        d.uri, d.summary, d.created_at, d.by_session_uid, d.by_bot_name,
        r.name AS outcome_name, r.accepted_version_id AS accepted_version_id
      FROM sf_outcome_deliveries d JOIN sf_outcome_requests r ON r.outcome_id = d.outcome_id
      WHERE d.delivery_id = ? AND r.project_id = ?`).get(deliveryId, projectId);
  }

  listVersions(projectId: string): W3OutcomeVersions[] {
    const rows = this.db.prepare(`SELECT r.outcome_id, r.name AS outcome_name, r.accepted_version_id,
        d.delivery_id, d.group_id, d.version_label, d.kind, d.title, d.created_at,
        d.by_bot_name, d.by_session_uid, s.snapshot_sha256, s.size_bytes, s.summary_json
      FROM sf_outcome_requests r
      LEFT JOIN sf_outcome_deliveries d ON d.outcome_id = r.outcome_id
      LEFT JOIN sf_artifact_snapshots s ON s.delivery_id = d.delivery_id
      WHERE r.project_id = ?
      ORDER BY r.updated_at DESC, r.rowid DESC, d.created_at ASC, d.rowid ASC`).all(projectId);
    const byOutcome = new Map<string, W3OutcomeVersions>();
    for (const r of rows) {
      const outcomeId = String(r.outcome_id);
      let item = byOutcome.get(outcomeId);
      if (!item) {
        item = { outcomeId, outcomeName: str(r.outcome_name), acceptedVersionId: (r.accepted_version_id as string | null) ?? null, versions: [] };
        byOutcome.set(outcomeId, item);
      }
      if (r.delivery_id == null) continue;
      const snapshot = r.snapshot_sha256 == null ? null : { snapshotSha256: String(r.snapshot_sha256), sizeBytes: Number(r.size_bytes) };
      item.versions.push({
        deliveryId: String(r.delivery_id), groupId: str(r.group_id), versionLabel: str(r.version_label),
        kind: str(r.kind), title: str(r.title), createdAt: str(r.created_at),
        byBotName: (r.by_bot_name as string | null) ?? null, bySessionUid: (r.by_session_uid as string | null) ?? null,
        ordinal: item.versions.length + 1, accepted: String(r.delivery_id) === String(r.accepted_version_id ?? ''),
        snapshot,
        previewKind: previewKindFromName(str(r.kind), str(r.uri), r.summary_json),
      });
    }
    return [...byOutcome.values()];
  }

  private labels(outcomeId: string): Map<string, string> {
    const rows = this.db.prepare('SELECT delivery_id, version_label FROM sf_outcome_deliveries WHERE outcome_id = ?').all(outcomeId);
    return new Map(rows.map(r => [String(r.delivery_id), str(r.version_label)]));
  }

  private enrich(annotation: Record<string, unknown>, labels: Map<string, string>): W3AnnotationView {
    const verdict = str(annotation.verdict, 'pending') as W3AnnotationView['verdict'];
    const adoptedInDeliveryId = annotation.adoptedInDeliveryId == null ? null : String(annotation.adoptedInDeliveryId);
    const adoptedVersionLabel = adoptedInDeliveryId ? labels.get(adoptedInDeliveryId) ?? null : null;
    const state: W3AnnotationView['adoption']['state'] = verdict === 'pending' ? 'open'
      : verdict === 'confirmed' ? 'confirmed' : verdict === 'rejected' ? 'rejected'
        : verdict === 'iterate' ? 'iterate' : 'adopted';
    const label = verdict === 'pending' ? '待处理'
      : verdict === 'confirmed' ? '已确认'
        : verdict === 'rejected' ? '已驳回'
          : verdict === 'iterate' ? '要修改'
            : `已采纳进 ${adoptedVersionLabel ?? adoptedInDeliveryId ?? '下一版'}`;
    return {
      annotationId: str(annotation.annotationId), deliveryId: str(annotation.deliveryId),
      snapshotSha256: str(annotation.snapshotSha256), anchor: annotation.anchor as W3ArtifactAnchor,
      body: str(annotation.body), actor: str(annotation.actor), createdAt: str(annotation.createdAt),
      verdict, verdictNote: annotation.verdictNote == null ? null : String(annotation.verdictNote),
      reviewedBy: annotation.reviewedBy == null ? null : String(annotation.reviewedBy),
      reviewedAt: annotation.reviewedAt == null ? null : String(annotation.reviewedAt),
      adoptedInDeliveryId,
      attribution: annotation.attribution && typeof annotation.attribution === 'object' ? annotation.attribution as Record<string, unknown> : null,
      adoption: { state, label, adoptedVersionLabel },
    };
  }

  private annotationViews(deliveryId: string, labels: Map<string, string>): W3AnnotationView[] {
    const rows = this.ledger().listAnnotations(deliveryId) as unknown as Array<Record<string, unknown>>;
    return rows.map(a => this.enrich(a, labels));
  }

  async getArtifactView(projectId: string, deliveryId: string): Promise<W3ArtifactView> {
    const d = this.delivery(projectId, deliveryId);
    if (!d) throw new W3RequestError('DELIVERY_NOT_FOUND', '没有找到该成果版本', 404);
    const outcomeId = String(d.outcome_id);
    const labels = this.labels(outcomeId);
    const ledger = this.ledger();
    const snapshot = ledger.getSnapshot(deliveryId);
    let drift: 'current' | 'changed' | 'missing' | null = null;
    if (snapshot && d.kind !== 'text' && d.kind !== 'link') drift = await ledger.checkDrift(deliveryId);
    const preview = await this.previewFor(d, snapshot);
    const annotations = this.annotationViews(deliveryId, labels);
    const adoptedRows = this.db.prepare(`SELECT a.* FROM sf_artifact_annotations a
        JOIN sf_outcome_deliveries d ON d.delivery_id = a.delivery_id
        WHERE a.adopted_in_delivery_id = ? ORDER BY a.created_at, a.rowid`).all(deliveryId);
    const adoptedFrom = adoptedRows.map(r => this.enrich(annotationFromDb(r), labels));
    return {
      deliveryId, outcomeId, outcomeName: str(d.outcome_name), groupId: str(d.group_id), versionLabel: str(d.version_label),
      kind: str(d.kind), title: str(d.title), summary: str(d.summary), createdAt: str(d.created_at),
      byBotName: (d.by_bot_name as string | null) ?? null, bySessionUid: (d.by_session_uid as string | null) ?? null,
      accepted: String(d.accepted_version_id ?? '') === deliveryId,
      acceptedVersionId: (d.accepted_version_id as string | null) ?? null,
      snapshot, drift, preview, annotations, adoptedFrom,
    };
  }

  private async previewFor(d: Row, snapshot: ArtifactSnapshot | null): Promise<W3PreviewPayload> {
    const kind = str(d.kind);
    const uri = str(d.uri);
    if (kind === 'link') {
      if (!/^https?:\/\//i.test(uri)) return fallbackPayload({ reason: 'invalid', fileName: fileNameOf(uri), sizeBytes: Buffer.byteLength(uri), sha256: '', uri });
      try {
        const url = new URL(uri);
        return { kind: 'link', previewQuality: 'native', notice: null, url: uri, host: url.hostname, origin: url.origin, protocol: url.protocol };
      } catch { return fallbackPayload({ reason: 'invalid', fileName: fileNameOf(uri), sizeBytes: Buffer.byteLength(uri), sha256: '', uri }); }
    }
    if (kind === 'text') {
      const buf = Buffer.from(uri, 'utf8');
      return textPayload(buf, { format: 'text', totalSize: buf.length });
    }
    if (!snapshot) return nonePayload();
    const ext = extOfUri(uri);
    let bytes: Buffer;
    try { bytes = await readBlobBytes(this.dataRoot, snapshot); } catch { return fallbackPayload({ reason: 'invalid', fileName: fileNameOf(uri), sizeBytes: snapshot.sizeBytes, sha256: snapshot.snapshotSha256, uri }); }
    if (ext === 'docx' || ext === 'pptx') {
      const office = officeText(bytes, ext);
      if (office) return { kind: 'office', previewQuality: 'native', notice: null, format: ext, paragraphs: office.paragraphs, truncated: office.truncated, note: '正文预览（排版以 Office 打开为准）' };
      return fallbackPayload({ reason: 'invalid', fileName: fileNameOf(uri), sizeBytes: snapshot.sizeBytes, sha256: snapshot.snapshotSha256, uri });
    }
    const sm = parseSummaryJson(snapshot.summary);
    if (!sm || sm.status !== 'ok') return fallbackFromSummary(sm, snapshot, uri);
    try {
      const fresh = parseArtifact(fileNameOf(uri), bytes, snapshot.sizeBytes) as unknown as { status: string; kind: string; metadata?: Record<string, unknown>; reason?: string };
      if (fresh.status !== 'ok') return fallbackPayload({ reason: fresh.reason ?? 'invalid', fileName: fileNameOf(uri), sizeBytes: snapshot.sizeBytes, sha256: snapshot.snapshotSha256, uri });
      const m = fresh.metadata ?? {};
      if (fresh.kind === 'text' || fresh.kind === 'markdown') {
        const headings = Array.isArray(m.headings) ? (m.headings as Array<{ depth: number; title: string }>) : undefined;
        return textPayload(bytes, { format: fresh.kind === 'markdown' ? 'markdown' : (CODE_EXT.has(ext) ? 'code' : 'text'), totalSize: snapshot.sizeBytes, language: ext || null, headings });
      }
      if (fresh.kind === 'image') return { kind: 'image', previewQuality: 'native', notice: null, url: this.streamUrl(deliveryIdOf(snapshot)), width: num(m.width), height: num(m.height), format: str(m.format) || ext };
      if (fresh.kind === 'media') return { kind: AUDIO_EXT.has(ext) ? 'audio' : 'video', previewQuality: 'native', notice: null, url: this.streamUrl(deliveryIdOf(snapshot)), durationSeconds: num(m.durationSeconds), format: str(m.format) || ext };
      if (fresh.kind === 'xlsx') return { kind: 'spreadsheet', previewQuality: 'native', notice: null, sheets: (m.sheets as W3PreviewPayload['sheets']) ?? [] };
      if (fresh.kind === 'pdf') return { kind: 'pdf', previewQuality: 'native', notice: null, url: this.streamUrl(deliveryIdOf(snapshot)), pageCount: num(m.pageCount), title: (m.title as string | null) ?? null };
      if (fresh.kind === 'zip') return { kind: 'archive', previewQuality: 'native', notice: null, entryCount: num(m.entryCount) ?? 0, tree: (m.tree as unknown[]) ?? [] };
      return fallbackPayload({ reason: 'unsupported', fileName: fileNameOf(uri), sizeBytes: snapshot.sizeBytes, sha256: snapshot.snapshotSha256, uri });
    } catch {
      return fallbackPayload({ reason: 'invalid', fileName: fileNameOf(uri), sizeBytes: snapshot.sizeBytes, sha256: snapshot.snapshotSha256, uri });
    }
  }

  private streamUrl(_deliveryId: string): string {
    return `/superfish/api/n1/file?deliveryId=${encodeURIComponent(_deliveryId)}`;
  }

  async ensureSnapshot(projectId: string, deliveryId: string): Promise<{ created: boolean; snapshot: ArtifactSnapshot }> {
    const d = this.delivery(projectId, deliveryId);
    if (!d) throw new W3RequestError('DELIVERY_NOT_FOUND', '没有找到该成果版本', 404);
    const ledger = this.ledger();
    const prior = ledger.getSnapshot(deliveryId);
    if (prior) return { created: false, snapshot: prior };
    const kind = str(d.kind);
    if (kind === 'text' || kind === 'link') return { created: true, snapshot: this.captureInline(d) };
    try {
      return { created: true, snapshot: await ledger.captureDelivery(deliveryId) };
    } catch {
      throw new W3RequestError('SNAPSHOT_SOURCE_UNAVAILABLE', '该版本的原件无法读取，未能生成不可变快照', 409);
    }
  }

  private captureInline(d: Row): ArtifactSnapshot {
    const deliveryId = str(d.delivery_id);
    const uri = str(d.uri);
    const buf = Buffer.from(uri, 'utf8');
    const sha = createHash('sha256').update(buf).digest('hex');
    const rel = blobPath(sha);
    const abs = join(this.dataRoot, rel);
    if (!existsSync(abs)) {
      mkdirSync(dirname(abs), { recursive: true });
      try { writeFileSync(abs, buf, { flag: 'wx', mode: 0o600 }); } catch { /* race: same digest = same bytes */ }
    }
    const summary = d.kind === 'link'
      ? JSON.parse(JSON.stringify(parseArtifact(uri))) as Record<string, unknown>
      : summaryForW3('内容.txt', buf, buf.length);
    this.db.prepare(`INSERT INTO sf_artifact_snapshots
      (delivery_id, blob_path, original_sha256, snapshot_sha256, size_bytes, mtime_ms, summary_json)
      SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM sf_artifact_snapshots WHERE delivery_id=?)`)
      .run(deliveryId, rel, sha, sha, buf.length, Date.now(), JSON.stringify(summary), deliveryId);
    const snap = this.ledger().getSnapshot(deliveryId);
    if (!snap) throw new W3RequestError('SNAPSHOT_CAPTURE_FAILED', '快照没有生成，请稍后重试', 500);
    return snap;
  }

  addAnnotation(projectId: string, deliveryId: string, anchor: W3ArtifactAnchor, body: string): W3AnnotationView {
    if (typeof body !== 'string' || !body.trim() || body.length > 4000) throw new W3RequestError('INVALID_ANNOTATION_INPUT', '批注内容必填且不超过 4000 字', 400);
    const d = this.delivery(projectId, deliveryId);
    if (!d) throw new W3RequestError('DELIVERY_NOT_FOUND', '没有找到该成果版本', 404);
    const snapshot = this.ledger().getSnapshot(deliveryId);
    if (!snapshot) throw new W3RequestError('SNAPSHOT_REQUIRED', '请先生成该版本的不可变快照，再添加批注', 409);
    validateAnchor(anchor, snapshot);
    const id = randomUUID();
    this.db.prepare(`INSERT INTO sf_artifact_annotations
      (annotation_id, delivery_id, snapshot_sha256, anchor_json, body, actor, created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(id, deliveryId, snapshot.snapshotSha256, JSON.stringify(anchor), body.trim(), 'owner', new Date().toISOString());
    const item = this.annotationViews(deliveryId, this.labels(String(d.outcome_id))).find(a => a.annotationId === id);
    if (!item) throw new W3RequestError('ANNOTATION_WRITE_FAILED', '批注没有保存成功，请稍后重试', 500);
    return item;
  }

  reviewAnnotation(projectId: string, annotationId: string, input: { verdict: string; note?: string; adoptedInDeliveryId?: string }): W3AnnotationView {
    const row = this.db.prepare(`SELECT a.delivery_id AS delivery_id, a.annotation_id AS annotation_id
        FROM sf_artifact_annotations a JOIN sf_outcome_deliveries d ON d.delivery_id = a.delivery_id
        JOIN sf_outcome_requests r ON r.outcome_id = d.outcome_id
        WHERE a.annotation_id = ? AND r.project_id = ?`).get(annotationId, projectId);
    if (!row) throw new W3RequestError('ANNOTATION_NOT_FOUND', '没有找到这条批注', 404);
    const verdicts = ['confirmed', 'rejected', 'iterate', 'adopted'] as const;
    if (!verdicts.includes(input.verdict as typeof verdicts[number])) throw new W3RequestError('INVALID_ANNOTATION_INPUT', '批注裁决无效', 400);
    const item = this.ledger().reviewAnnotation({
      annotationId, verdict: input.verdict as typeof verdicts[number], note: input.note,
      adoptedInDeliveryId: input.adoptedInDeliveryId, isOwner: true, actor: 'owner', onBehalfOf: 'owner',
      delegationRef: 'panel:w3-artifact-review',
    });
    const d = this.delivery(projectId, String(row.delivery_id));
    const labels = this.labels(String(d?.outcome_id ?? ''));
    return this.enrich(item as unknown as Record<string, unknown>, labels);
  }
}

function deliveryIdOf(snapshot: ArtifactSnapshot): string { return snapshot.deliveryId; }

/** ledger's annotationFromRow output is already camelCase; re-read from the ledger list shape. */
function annotationFromDb(r: Record<string, unknown>): Record<string, unknown> {
  return {
    annotationId: String(r.annotation_id), deliveryId: String(r.delivery_id), snapshotSha256: String(r.snapshot_sha256),
    anchor: JSON.parse(String(r.anchor_json)), body: String(r.body), actor: String(r.actor), createdAt: String(r.created_at),
    verdict: String(r.verdict), verdictNote: r.verdict_note == null ? null : String(r.verdict_note),
    reviewedBy: r.reviewed_by == null ? null : String(r.reviewed_by), reviewedAt: r.reviewed_at == null ? null : String(r.reviewed_at),
    adoptedInDeliveryId: r.adopted_in_delivery_id == null ? null : String(r.adopted_in_delivery_id),
    attribution: r.attribution_json == null ? null : JSON.parse(String(r.attribution_json)),
  };
}

function validateAnchor(anchor: W3ArtifactAnchor, snapshot: ArtifactSnapshot): void {
  if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) throw new W3RequestError('INVALID_ANNOTATION_INPUT', '批注锚点无效', 400);
  const meta = (parseSummaryJson(snapshot.summary)?.metadata ?? {}) as Record<string, unknown>;
  switch (anchor.kind) {
    case 'text': case 'range': {
      if (!Number.isSafeInteger(anchor.start) || !Number.isSafeInteger(anchor.end)
        || anchor.start < 0 || anchor.end < anchor.start || anchor.end > snapshot.sizeBytes) {
        throw new W3RequestError('INVALID_ANNOTATION_INPUT', '批注位置超出该版本的范围', 400);
      }
      return;
    }
    case 'point': {
      if (![anchor.x, anchor.y].every(v => Number.isFinite(v) && v >= 0 && v <= 1)) throw new W3RequestError('INVALID_ANNOTATION_INPUT', '图片坐标必须在 0 到 1 之间', 400);
      return;
    }
    case 'rect': {
      if (![anchor.x, anchor.y, anchor.w, anchor.h].every(v => Number.isFinite(v))
        || anchor.x < 0 || anchor.y < 0 || anchor.w <= 0 || anchor.h <= 0 || anchor.x + anchor.w > 1 || anchor.y + anchor.h > 1) {
        throw new W3RequestError('INVALID_ANNOTATION_INPUT', '框选区域必须在图片范围内', 400);
      }
      return;
    }
    case 'time': {
      const duration = typeof meta.durationSeconds === 'number' ? meta.durationSeconds : null;
      if (duration === null) throw new W3RequestError('INVALID_ANNOTATION_INPUT', '该版本没有时间轴，不能添加时间批注', 400);
      if (!Number.isFinite(anchor.seconds) || anchor.seconds < 0 || anchor.seconds > duration) {
        throw new W3RequestError('INVALID_ANNOTATION_INPUT', '时间点超出该版本的时长', 400);
      }
      if (anchor.endSeconds !== undefined && (!Number.isFinite(anchor.endSeconds) || anchor.endSeconds < anchor.seconds || (duration !== null && anchor.endSeconds > duration))) {
        throw new W3RequestError('INVALID_ANNOTATION_INPUT', '时间段超出该版本的时长', 400);
      }
      return;
    }
    case 'table_cell': {
      if (typeof anchor.sheet !== 'string' || !anchor.sheet.trim() || anchor.sheet.length > 128 || typeof anchor.cell !== 'string' || !/^[A-Z]{1,3}[1-9]\d{0,6}$/.test(anchor.cell)) {
        throw new W3RequestError('INVALID_ANNOTATION_INPUT', '表格批注须指明工作表和单元格（如 B2）', 400);
      }
      const sheets = Array.isArray(meta.sheets) ? meta.sheets as Array<{ nameHash?: string; name?: string }> : [];
      const hash = createHash('sha256').update(anchor.sheet).digest('hex');
      if (!sheets.some(s => s.nameHash === hash || s.name === anchor.sheet)) throw new W3RequestError('INVALID_ANNOTATION_INPUT', '该工作表不在当前版本中', 400);
      return;
    }
    case 'page': {
      const pages = typeof meta.pageCount === 'number' ? meta.pageCount : null;
      if (!Number.isSafeInteger(anchor.page) || anchor.page < 1 || (pages !== null && anchor.page > pages)) throw new W3RequestError('INVALID_ANNOTATION_INPUT', '页码超出该 PDF 的页数', 400);
      return;
    }
    default:
      throw new W3RequestError('INVALID_ANNOTATION_INPUT', '批注锚点类型无效', 400);
  }
}
