// @vitest-environment node
// W4 corpus 复审修复 O7/R6 HTTP 入口：全拒非 2xx、混合批 partial:true、拒绝明细安全、不回显原文。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { CorpusIngestClient } from '../src/app/corpus-ingest-client.ts';
import { tryHandleCorpusIngestRoutes } from '../src/host/routes/corpus-ingest-routes.ts';

let root: string, storage: SqliteStorage, client: CorpusIngestClient;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'sf-w4-routes-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  client = new CorpusIngestClient({ corpusRoot: storage.corpusV3.corpusRoot, preferDirect: true });
  await client.whenReady();
});
afterAll(async () => {
  try { await client?.dispose(); } catch { /* ignore */ }
  try { storage?.close(); } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

type Sent = { status: number; ok: boolean; data: unknown; error: unknown };
function makeCtx(subpath: string, body: Record<string, unknown>, seg?: string[]) {
  const sent: Sent[] = [];
  const rctx: Record<string, unknown> = {
    req: { headers: {} }, method: 'POST', subpath, seg: seg ?? subpath.split('/').filter(Boolean),
    isOwner: true,
    deps: {
      corpusIngestClient: client,
      engine: { resolveProjectIdByCwd: () => null, recordCorpusAccess: () => undefined },
    },
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => { sent.push({ status, ok, data, error }); },
    actorFromBody: () => 'owner',
  };
  return { rctx, sent };
}

const sg = (loc: string, text: string, occurredAt: string) => ({ loc, role: 'user', text, occurredAt });

it('O7 HTTP /corpus/ingest：混合批 201 + partial:true + 准确 rejectedCount；全坏批 400 不谎报成功', async () => {
  const marker = 'MARKER-SECRET-XYZ-999';
  {
    const { rctx, sent } = makeCtx('/corpus/ingest', { sessionId: 'rt-mix', segments: [
      sg('a', 'good', '2026-01-01T00:00:00Z'), sg('b', 'bad', marker),
    ] });
    await tryHandleCorpusIngestRoutes(rctx as never);
    const out = sent.at(-1)!;
    expect(out.status).toBe(201); expect(out.ok).toBe(true);
    const d = out.data as Record<string, unknown>;
    expect(d.partial).toBe(true); expect(d.accepted).toBe(1); expect(d.rejectedCount).toBe(1); expect(d.received).toBe(2);
    expect((d.errors as string[]).some((e) => e.includes('INVALID_OCCURRED_AT'))).toBe(true);
    expect(JSON.stringify(out)).not.toContain(marker);
  }
  {
    const { rctx, sent } = makeCtx('/corpus/ingest', { sessionId: 'rt-allbad', segments: [
      sg('a', 'bad', marker), sg('b', 'bad2', '2026-02-30T00:00:00Z'),
    ] });
    await tryHandleCorpusIngestRoutes(rctx as never);
    const out = sent.at(-1)!;
    expect(out.status).toBe(400); expect(out.ok).toBe(false);
    expect((out.error as { code: string }).code).toBe('ALL_SEGMENTS_REJECTED');
    const d = out.data as Record<string, unknown>;
    expect(d.accepted).toBe(0); expect(d.rejectedCount).toBe(2);
    expect(JSON.stringify(out)).not.toContain(marker);
  }
  {
    const { rctx, sent } = makeCtx('/corpus/ingest', { sessionId: 'rt-ok', segments: [
      sg('a', 'good', '2026-01-01T00:00:00Z'), sg('b', 'good2', '2026-01-01T00:01:00Z'),
    ] });
    await tryHandleCorpusIngestRoutes(rctx as never);
    const out = sent.at(-1)!;
    expect(out.status).toBe(201); expect(out.ok).toBe(true);
    const d = out.data as Record<string, unknown>;
    expect(d.rejectedCount).toBe(0); expect(d.partial).toBeUndefined(); expect(d.accepted).toBe(2); expect(d.received).toBe(2);
  }
  expect(Number(storage.corpusDb.prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE session_id IN ('rt-mix','rt-ok')").get()?.n)).toBe(3);
});

it('O7 HTTP /corpus/im-webhook：坏时间全拒 400 不谎报成功，好时间 201', async () => {
  const marker = 'MARKER-SECRET-XYZ-999';
  const sub = '/corpus/im-webhook/feishu';
  {
    const { rctx, sent } = makeCtx(sub, { externalThreadId: 'rt-im-bad', text: 'hi', occurredAt: marker }, ['corpus', 'im-webhook', 'feishu']);
    await tryHandleCorpusIngestRoutes(rctx as never);
    const out = sent.at(-1)!;
    expect(out.status).toBe(400); expect(out.ok).toBe(false);
    expect((out.error as { code: string }).code).toBe('ALL_SEGMENTS_REJECTED');
    expect(JSON.stringify(out)).not.toContain(marker);
  }
  {
    const { rctx, sent } = makeCtx(sub, { externalThreadId: 'rt-im-ok', text: 'hi', occurredAt: '2026-01-01T00:00:00Z' }, ['corpus', 'im-webhook', 'feishu']);
    await tryHandleCorpusIngestRoutes(rctx as never);
    const out = sent.at(-1)!;
    expect(out.status).toBe(201); expect(out.ok).toBe(true);
  }
});
