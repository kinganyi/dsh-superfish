import type { EngineForPanel } from '../../domain/engine.ts';
import { buildMatchPlan } from '../../domain/search-provenance.ts';
import { formatCorpusPointer } from '../../domain/corpus-v3.ts';
import { readCorpusTextSafe, redactMetaString } from '../../domain/redact.ts';
import type { N1CorpusExcerpt, N1CorpusFacets, N1CorpusGroup, N1CorpusPage, N1CorpusQuery,
  N1CorpusResource, N1CorpusSegmentRef, N1CorpusSession, N1CorpusWindow } from '../../shared/stage-n1-contracts.ts';
import { CORPUS_SEARCH_SCAN_MAX, CorpusSearchScanLimitError, corpusHostCounts, corpusSessionPage, searchCascadePage } from '../../storage/corpus-v3-store.ts';
import type { SqlDatabase } from '../../storage/sqlite-engine.ts';
import { N1KnowledgeError, type KnowledgeExtras, required, unwrap } from './knowledge-common.ts';
import { bad, compare, CorpusReads, cursor, encode, normalizeFilters, pageSize, session } from './corpus-reads.ts';
import { segmentDetail, transcript } from './corpus-transcript.ts';

// 仅显式打开筛选项时聚合；弱引用隔离不同实例，每库最多八种筛选组合。缓存最多 1 秒，保证筛选面板打开时项目/卷信息新鲜。
const cache = new WeakMap<SqlDatabase, Map<string, { at: number; data: N1CorpusFacets }>>();
function checkVerdict(db: SqlDatabase, verdict: N1CorpusQuery['verdict']) {
  if (!verdict || verdict === 'all') return;
  const fields = new Set(db.prepare('PRAGMA control.table_info(sf_corpus_triage)').all().map(row => row.name));
  if (!fields.has('segment_id') || !fields.has(verdict === 'high_value' ? 'verdict' : 'distilled_at')) {
    throw new N1KnowledgeError('TRIAGE_UNAVAILABLE', '当前资料没有提炼记录，请取消提炼状态筛选后重试', 503);
  }
}
const order = (a: N1CorpusSession, b: N1CorpusSession) =>
  (a.lastEventAt === null ? Number(b.lastEventAt !== null) : b.lastEventAt === null ? -1 : compare(b.lastEventAt, a.lastEventAt))
  || compare(a.host, b.host) || compare(a.sessionId, b.sessionId) || compare(a.volumeId, b.volumeId);

export class CorpusExplorerService {
  constructor(private engine: EngineForPanel, private control?: SqlDatabase, private extra: KnowledgeExtras = {}) {}
  private reads() { return new CorpusReads(this.engine, this.control, this.extra); }

  /** 旧语料只在 project 文本列存过归属：仅当它与唯一一个项目匹配时才采用。显式 project_id 永远优先。 */
  private legacyProject(raw: string): { projectId: string | null; ambiguous: boolean } {
    const value = raw.trim();
    if (!value || !this.control) return { projectId: null, ambiguous: false };
    try {
      const rows = this.control.prepare('SELECT project_id, key, name FROM sf_projects').all()
        .filter(r => [r.project_id, r.key, r.name].some(x => String(x ?? '').trim() === value));
      const ids = [...new Set(rows.map(r => String(r.project_id)))];
      if (ids.length === 1) return { projectId: ids[0]!, ambiguous: false };
      return { projectId: null, ambiguous: ids.length > 1 };
    } catch { return { projectId: null, ambiguous: false }; }
  }

  private async resolveSessionProject(s: N1CorpusSession, volumeId: string): Promise<{ session: N1CorpusSession; ambiguous: boolean }> {
    if (s.projectId) return { session: s, ambiguous: false };
    let raw = '';
    try {
      raw = await this.reads().one(volumeId, db => String((db.prepare(
        'SELECT project FROM corpus_session WHERE host=? AND session_id=?').get(s.host, s.sessionId) as Record<string, unknown> | undefined)?.project ?? ''));
    } catch { return { session: s, ambiguous: false }; }
    const hit = this.legacyProject(raw);
    if (hit.projectId) return { session: { ...s, projectId: hit.projectId }, ambiguous: false };
    return { session: s, ambiguous: hit.ambiguous };
  }

  private async segmentPart(volumeId: string | undefined, segmentId: number): Promise<number> {
    try {
      return await this.reads().one(volumeId, db => Number(db.prepare('SELECT part FROM corpus_segment WHERE id=?').get(segmentId)?.part ?? 0));
    } catch { return 0; }
  }

  async getCorpusFacets(input: N1CorpusQuery = {}): Promise<N1CorpusFacets & { degradedLegacySchema?: boolean }> {
    const reads = this.reads();
    const filter = normalizeFilters({ includeCold: input.includeCold, includeAnalyst: input.includeAnalyst,
      includeSubagents: input.includeSubagents });
    const key = JSON.stringify([reads.hotPath, filter]);
    const byFilter = cache.get(this.control!) ?? new Map<string, { at: number; data: N1CorpusFacets }>();
    const prev = byFilter.get(key);
    if (prev && Date.now() - prev.at < 1000) return prev.data;
    const data: N1CorpusFacets & { degradedLegacySchema?: boolean } = { projects: [], bots: [], hosts: [], volumes: [], warnings: [] };
    const hosts = new Map<string, number>();
    let degradedLegacySchema = false;
    await reads.each(filter.includeCold, data.warnings, (db, id, schema) => {
      if (schema?.legacySchema) degradedLegacySchema = true;
      const counts = corpusHostCounts(db, id, filter, schema?.legacySchema === true);
      if (id === 'hot') {
        const options = (sql: string) => db.prepare(sql).all().map(r => ({ id: String(r.id), name: readCorpusTextSafe(String(r.name)) }));
        data.projects = options('SELECT project_id AS id,name FROM control.sf_projects ORDER BY name');
        data.bots = options('SELECT bot_id AS id,name FROM control.sf_bots ORDER BY name');
        data.volumes.push({ volumeId: 'hot', label: '近期语料', status: 'hot', sessionCount: counts.reduce((n, r) => n + Number(r.n), 0),
          availability: 'available' } as N1CorpusFacets['volumes'][number] & { availability: string });
      }
      for (const row of counts) hosts.set(String(row.host), (hosts.get(String(row.host)) ?? 0) + Number(row.n));
    }, volumes => {
      for (const v of volumes) data.volumes.push({
        volumeId: v.volumeId, label: readCorpusTextSafe(v.label), status: v.status,
        sessionCount: v.sessionCount, availability: v.availability,
      } as N1CorpusFacets['volumes'][number] & { availability: string });
    });
    data.hosts = Array.from(hosts, ([host, count]) => ({ host, count }));
    if (degradedLegacySchema) data.degradedLegacySchema = true;
    if (byFilter.size >= 8) byFilter.clear();
    byFilter.set(key, { at: Date.now(), data }); cache.set(this.control!, byFilter);
    return data;
  }

  async listCorpusSessions(input: N1CorpusQuery = {}): Promise<N1CorpusPage<N1CorpusSession> & { degradedLegacySchema?: boolean }> {
    const filter = normalizeFilters(input), key = cursor(input.cursor, 'list'), limit = pageSize(input.limit);
    const items: N1CorpusSession[] = [], warnings: string[] = [];
    let degradedLegacySchema = false;
    await this.reads().each(filter.includeCold, warnings, async (db, id, schema) => {
      if (schema?.legacySchema) degradedLegacySchema = true;
      if (id === 'hot') checkVerdict(db, filter.verdict);
      for (const row of corpusSessionPage(db, id, filter, key, limit + 1, schema?.legacySchema === true)) {
        items.push((await this.resolveSessionProject(session(row, id), id)).session);
      }
      items.sort(order).splice(limit + 1);
    });
    const last = items[limit - 1];
    const nextCursor = items.length > limit && last ? encode([last.lastEventAt, last.host, last.sessionId, last.volumeId]) : null;
    return { items: items.slice(0, limit), nextCursor, warnings, ...(degradedLegacySchema ? { degradedLegacySchema: true } : {}) };
  }

  async searchCorpus(input: N1CorpusQuery & { q: string }): Promise<N1CorpusPage<N1CorpusGroup> & { degradedLegacySchema?: boolean }> {
    const q = required(input.q, '搜索词'), filter = normalizeFilters(input), limit = pageSize(input.limit);
    const asked = Number((input as N1CorpusQuery & { searchScanLimit?: unknown }).searchScanLimit);
    const scanLimit = Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, CORPUS_SEARCH_SCAN_MAX) : CORPUS_SEARCH_SCAN_MAX;
    const plan = buildMatchPlan(q);
    if (!plan.ok) throw new N1KnowledgeError(plan.code, plan.message);
    if (plan.empty) bad('请填写有效的搜索词');
    const key = cursor(input.cursor, 'search'), warnings: string[] = [];
    const groups: N1CorpusGroup[] = [];
    let degradedLegacySchema = false;
    await this.reads().each(filter.includeCold, warnings, async (db, id, schema) => {
      if (schema?.legacySchema) degradedLegacySchema = true;
      if (id === 'hot') checkVerdict(db, filter.verdict);
      let page: Awaited<ReturnType<typeof searchCascadePage>>;
      try {
        page = await searchCascadePage(db, id, filter, q, key, limit + 1, { maxScan: scanLimit }, schema?.legacySchema === true);
      } catch (error) {
        if (error instanceof CorpusSearchScanLimitError) {
          throw new N1KnowledgeError('CORPUS_SEARCH_SCAN_LIMIT', '搜索范围过大，已停止扫描；请缩小搜索词或增加筛选条件后重试', 422);
        }
        throw error;
      }
      for (const { meta, hitCount, hits } of page) {
        const resolved = (await this.resolveSessionProject(session(meta, id), id)).session;
        groups.push({ ...resolved, hitCount, hits: hits.map(r => ({ segmentId: Number(r.id), volumeId: id,
          loc: readCorpusTextSafe(String(r.loc)), role: String(r.role), occurredAt: String(r.occurred_at), snippet: String(r.snippet) })) });
      }
      groups.sort((a, b) => b.hits[0]!.segmentId - a.hits[0]!.segmentId || compare(a.volumeId, b.volumeId)).splice(limit + 1);
    });
    const last = groups[limit - 1]?.hits[0];
    const nextCursor = groups.length > limit && last ? encode([last.segmentId, last.volumeId]) : null;
    return { items: groups.slice(0, limit), nextCursor, warnings, ...(degradedLegacySchema ? { degradedLegacySchema: true } : {}) };
  }

  async getCorpusTranscript(input: N1CorpusWindow) {
    const reads = this.reads();
    const t = await transcript(reads, input);
    const out = { ...t, session: (await this.resolveSessionProject(t.session, input.volumeId ?? 'hot')).session };
    return reads.sawLegacySchema ? { ...out, degradedLegacySchema: true } : out;
  }
  async getCorpusSegment(input: N1CorpusSegmentRef) {
    const reads = this.reads();
    const seg = (await segmentDetail(reads, input)).segment;
    return reads.sawLegacySchema ? { ...seg, degradedLegacySchema: true } : seg;
  }

  async excerptCorpusToMemory(input: N1CorpusExcerpt) {
    const detail = await segmentDetail(this.reads(), input);
    const s = (await this.resolveSessionProject(detail.session, detail.session.volumeId)).session;
    const { segment } = detail;
    const text = required(input.text ?? segment.text, '摘录内容');
    if (!segment.text.includes(text)) bad('摘录必须来自选中的原话');
    const ref = `corpus:${s.volumeId}:${segment.id}`;
    const part = await this.segmentPart(s.volumeId, segment.id);
    const pointer = formatCorpusPointer(s.host, s.sessionId, segment.loc, part, 'corpus');
    const sourceRef = { kind: 'corpus_segment', id: String(segment.id), volumeId: s.volumeId, pointer,
      host: s.host, sessionId: s.sessionId, sessionUid: s.sessionUid ?? null, loc: segment.loc, part,
      projectId: s.projectId ?? null, scopeKind: 'role', scopeId: 'role:knowledge' };
    const proposal = unwrap(this.engine.proposeEvolutionItem({
      scopeId: 'role:knowledge', kind: 'lesson', title: required(input.title ?? `摘录：${s.title}`, '标题').slice(0, 120),
      body: `${text}\n\n出处：${pointer} · ${s.host}/${s.sessionId} · ${segment.loc} · ${ref}`,
      proposedBy: 'panel:knowledge', proposerKind: 'panel', autoPreflight: true,
      sourceRefs: [sourceRef, ...(s.sessionUid ? [{ kind: 'session', id: s.sessionUid, host: s.host, sessionId: s.sessionId }] : [])],
    }));
    if (proposal.status !== 'proposed') throw new N1KnowledgeError('ALREADY_REVIEWED', '这条摘录已有处理结果', 409);
    return { memoryId: proposal.proposalId, status: 'pending' as const };
  }

  async proposeCorpusResource(input: N1CorpusResource) {
    const library = this.extra.library;
    if (!library) throw new N1KnowledgeError('LIBRARY_UNAVAILABLE', '项目资料服务暂不可用', 503);
    const detail = await segmentDetail(this.reads(), input, true);
    const resolved = await this.resolveSessionProject(detail.session, detail.session.volumeId);
    if (resolved.ambiguous) throw new N1KnowledgeError('PROJECT_AMBIGUOUS', '该会话的旧项目归属不唯一，无法确认', 403);
    const s = resolved.session;
    const { segment, source } = detail;
    const who = s.host === 'dsh' && library.forSession(s.sessionId);
    if (!who || !s.projectId || s.projectId !== who.projectId || (s.sessionUid && s.sessionUid !== who.uid)
      || (s.botId && who.botId !== s.botId)) throw new N1KnowledgeError('NO_MEMBERSHIP', '会话没有有效的项目成员身份', 403);
    const location = required(input.location ?? source, '原话中提到的固定文档位置');
    if (location !== source && !segment.text.includes(location)) bad('文档位置必须来自选中的原话');
    const title = required(input.title ?? s.title, '标题');
    if ([title, location].some(v => redactMetaString(v, 0) !== v || /[\w+.-]+:\/\/[^/\s]*@|[?&#]|〔已脱敏/.test(v))) {
      bad('请使用不含敏感信息的标题和固定位置');
    }
    // 资料库只接收可验证的固定位置；不能用逻辑指针冒充文档，也不能直接生效。
    const part = await this.segmentPart(s.volumeId, segment.id);
    const pointer = formatCorpusPointer(s.host, s.sessionId, segment.loc, part, 'corpus');
    const trace = JSON.stringify({ volumeId: s.volumeId, host: s.host, sessionId: s.sessionId,
      sessionUid: s.sessionUid ?? null, loc: segment.loc, part, projectId: s.projectId ?? null });
    const res = await library.propose(s.sessionId, { kind: 'document', title, location,
      note: `语料出处：${pointer}\n出处信息：${trace}` }, false, s.projectId ?? undefined)
      .catch(() => { throw new N1KnowledgeError('PROPOSAL_DENIED', '请检查项目权限和文档位置', 403); });
    if (res.status !== 'pending' || !res.id) throw new N1KnowledgeError('NOT_PENDING',
      res.status === 'duplicate' ? '项目中已经有这份资料' : '未新增提议，请确认是固定位置且不在待确认列表中', 409);
    return { status: 'pending' as const, id: res.id };
  }
}
