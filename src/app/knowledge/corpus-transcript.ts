import { readCorpusTextSafe } from '../../domain/redact.ts';
import { truncateCodePoints } from '../../domain/text-codepoint.ts';
import type { N1CorpusSegment, N1CorpusSegmentRef, N1CorpusTranscript, N1CorpusWindow } from '../../shared/stage-n1-contracts.ts';
import { corpusSessionById } from '../../storage/corpus-v3-store.ts';
import type { SqlDatabase } from '../../storage/sqlite-engine.ts';
import { N1KnowledgeError, required } from './knowledge-common.ts';
import { bad, type CorpusReads, pageSize, positive, type Row, session } from './corpus-reads.ts';

const visible = "record_kind IN ('dialogue','tool_summary')";
const missing = (): never => { throw new N1KnowledgeError('SEGMENT_NOT_FOUND', '没有找到这段对话，请检查会话和工具显示设置', 404); };

export type CorpusSegmentView = N1CorpusSegment & {
  /** 入库来源文本是否被截断（true/false）；历史未记录为 null（未知）。 */
  sourceTruncated: boolean | null;
  sourceOriginalChars: number | null;
  /** 本次窗口预览是否截断（与既有 truncated 同义，两者始终一致）。 */
  previewTruncated: boolean;
  /** 工具摘要等为纯文本，不可能当作可解析 JSON 使用。 */
  textFormat: 'plain_text' | 'plain_text_summary';
};

/** 旧冷卷未跑 0006 时没有 source_* 列：读作 NULL（未知），不误报 false。 */
function segmentFields(db: SqlDatabase): string {
  const base = 'id,loc,role,record_kind,occurred_at,tool_name,tool_status';
  let hasSource = false;
  try {
    const cols = db.prepare("SELECT name FROM pragma_table_info('corpus_segment')").all();
    hasSource = cols.some(c => String(c.name ?? '') === 'source_truncated')
      && cols.some(c => String(c.name ?? '') === 'source_original_chars');
  } catch { hasSource = false; }
  return hasSource
    ? `${base},source_truncated,source_original_chars`
    : `${base},NULL AS source_truncated,NULL AS source_original_chars`;
}

function mapSegment(row: Row, max = 12000): CorpusSegmentView {
  const tool = row.record_kind === 'tool_summary' || row.role === 'tool';
  const label = (value: unknown) => truncateCodePoints(readCorpusTextSafe(String(value ?? '')).replace(/\s+/g, ' ').trim(), 80);
  const toolName = label(row.tool_name) || '工具调用', toolStatus = label(row.tool_status);
  const collapsed = tool && row.text == null;
  const text = collapsed ? [toolName, toolStatus].filter(Boolean).join(' · ') : readCorpusTextSafe(String(row.text));
  const previewTruncated = Number.isFinite(max) && text.length > max;
  const limited = previewTruncated ? truncateCodePoints(text, max) : text;
  const sourceTruncated = row.source_truncated == null ? null : Number(row.source_truncated) === 1;
  const sourceOriginalChars = row.source_original_chars == null ? null : Number(row.source_original_chars);
  return { id: Number(row.id), role: String(row.role), loc: readCorpusTextSafe(String(row.loc)),
    occurredAt: String(row.occurred_at), recordKind: row.record_kind === 'tool_summary' ? 'tool_summary' : 'dialogue',
    sourceTruncated, sourceOriginalChars, previewTruncated,
    textFormat: tool ? 'plain_text_summary' : 'plain_text',
    ...(tool ? { toolName, toolStatus, collapsed } : {}),
    text: limited, truncated: previewTruncated };
}

function lookupSession(db: SqlDatabase, volume: string, host: string, id: string) {
  const row = corpusSessionById(db, volume, host, id);
  if (!row) throw new N1KnowledgeError('SESSION_NOT_FOUND', '会话不存在或已移除', 404);
  return session(row, volume);
}

export function segmentDetail(reads: CorpusReads, input: N1CorpusSegmentRef, source = false) {
  return reads.one(input.volumeId, (db, volume) => {
    const row = db.prepare(`SELECT host,session_id,${segmentFields(db)},text FROM corpus_segment
      WHERE id=? AND shadowed=0 AND ${visible}`).get(positive(input.segmentId)) ?? missing();
    const meta = lookupSession(db, volume, String(row.host), String(row.session_id));
    const path = source && db.prepare(`SELECT path FROM corpus_source WHERE host=? AND session_id=?
      ORDER BY last_ingested_at DESC LIMIT 1`).get(meta.host, meta.sessionId)?.path;
    return { session: meta, segment: mapSegment(row, Infinity), source: typeof path === 'string' ? path : '' };
  });
}

/** 所有锚点必须属于当前可见窗口的同一会话，时间相同以段号打破平局。 */
export function transcript(reads: CorpusReads, input: N1CorpusWindow): Promise<N1CorpusTranscript> {
  const host = required(input.host, '来源'), sid = required(input.sessionId, '会话');
  const limit = pageSize(input.limit, 60);
  const anchors = [input.before, input.after, input.anchorSegmentId].filter((n): n is number => n !== undefined);
  if (anchors.length > 1) bad('只能指定一个翻页或定位位置');
  return reads.one(input.volumeId, (db, volume) => {
    const meta = lookupSession(db, volume, host, sid);
    const where = `host=? AND session_id=? AND shadowed=0 AND ${visible}`;
    const projection = `${segmentFields(db)},` + (input.includeTools === true ? 'text'
      : "CASE WHEN record_kind <> 'tool_summary' AND role <> 'tool' THEN text END AS text");
    const anchor = anchors.length ? db.prepare(`SELECT ${projection} FROM corpus_segment WHERE id=? AND ${where}`)
      .get(positive(anchors[0]!), host, sid) ?? missing() : undefined;
    function slice(direction: 'before' | 'after', size: number) {
      if (size <= 0) return [];
      const before = direction === 'before', sort = before ? 'DESC' : 'ASC';
      const bound = anchor ? `AND (occurred_at,id) ${before ? '<' : '>'} (?,?)` : '';
      const rows = db.prepare(`SELECT ${projection} FROM corpus_segment INDEXED BY ix_cseg_live WHERE ${where} ${bound}
        ORDER BY occurred_at ${sort},id ${sort} LIMIT ?`).all(host, sid, ...(anchor ? [anchor.occurred_at, anchor.id] : []), size);
      return before ? rows.reverse() : rows;
    }
    let rows: Row[];
    if (anchor && input.anchorSegmentId !== undefined) {
      const left = slice('before', Math.floor(limit / 2));
      const right = slice('after', limit - left.length - 1);
      rows = [...(left.length + right.length + 1 === limit ? left : slice('before', limit - right.length - 1)), anchor, ...right];
    } else rows = slice(input.after === undefined ? 'before' : 'after', limit);
    const more = (edge: Row | undefined, op: '<' | '>') => !!edge && !!db.prepare(`SELECT 1 FROM corpus_segment INDEXED BY ix_cseg_live
      WHERE ${where} AND (occurred_at,id) ${op} (?,?) LIMIT 1`).get(host, sid, edge.occurred_at, edge.id);
    const hasMoreBefore = more(rows[0], '<') || (!rows.length && input.after !== undefined);
    const hasMoreAfter = more(rows.at(-1), '>') || (!rows.length && input.before !== undefined);
    return { session: meta, segments: rows.map((r, i) => ({ ...mapSegment(r),
      hasMoreBefore: i > 0 || hasMoreBefore, hasMoreAfter: i + 1 < rows.length || hasMoreAfter })), hasMoreBefore, hasMoreAfter };
  });
}
