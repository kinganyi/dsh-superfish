import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep, extname } from 'node:path';
import type { RouteContext } from '../route-helpers.ts';

const ALLOWED_EXT = new Map<string, string>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.m4a', 'audio/mp4'],
  ['.pdf', 'application/pdf'],
]);

function isInside(parentReal: string, childReal: string): boolean {
  const p = parentReal.endsWith(sep) ? parentReal.slice(0, -1) : parentReal;
  return childReal === p || childReal.startsWith(p + sep);
}

/** Only files registered as outcome deliveries or inside registered project roots may stream. */
export function isN1PathAllowed(db: { prepare(sql: string): { all(...args: unknown[]): unknown[] } }, realPath: string): boolean {
  try {
    const rows = db.prepare('SELECT uri FROM sf_outcome_deliveries WHERE uri IS NOT NULL').all() as { uri?: unknown }[];
    for (const r of rows) {
      if (typeof r.uri !== 'string' || !r.uri.trim()) continue;
      try {
        if (existsSync(r.uri) && realpathSync(r.uri) === realPath) return true;
      } catch { /* skip invalid legacy row */ }
    }
    const roots = db.prepare('SELECT path FROM sf_project_roots WHERE path IS NOT NULL').all() as { path?: unknown }[];
    for (const r of roots) {
      if (typeof r.path !== 'string' || !r.path.trim()) continue;
      try {
        if (existsSync(r.path) && isInside(realpathSync(r.path), realPath)) return true;
      } catch { /* skip unreadable root */ }
    }
  } catch {
    return false;
  }
  return false;
}

export async function handleN1FileStream(rctx: RouteContext): Promise<boolean> {
  if (rctx.method !== 'GET' || rctx.subpath !== '/n1/file') return false;
  if (!rctx.requireOwner()) return true;

  const raw = (rctx.sp.get('path') ?? '').trim();
  if (!raw || raw.length > 1024) {
    rctx.res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    rctx.res.end('路径参数无效');
    return true;
  }
  const ext = extname(raw).toLowerCase();
  const mime = ALLOWED_EXT.get(ext);
  if (!mime || !existsSync(raw)) {
    rctx.res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    rctx.res.end('文件不存在或类型不支持预览');
    return true;
  }
  let real = '';
  let st: ReturnType<typeof statSync> | null = null;
  try {
    real = realpathSync(resolve(raw));
    st = statSync(real);
  } catch {
    rctx.res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    rctx.res.end('无法读取该文件');
    return true;
  }
  if (!st.isFile() || !isN1PathAllowed(rctx.deps.controlDb as never, real)) {
    rctx.res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    rctx.res.end('该文件不在已登记的项目或成果范围内');
    return true;
  }

  const total = st.size;
  const range = rctx.req.headers.range;
  rctx.res.setHeader('Accept-Ranges', 'bytes');
  rctx.res.setHeader('Cache-Control', 'private, no-store');
  if (typeof range === 'string' && range.startsWith('bytes=')) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : total - 1;
      if (!m[1] && m[2]) { start = Math.max(0, total - Number(m[2])); end = total - 1; }
      if (start >= 0 && end >= start && start < total) {
        end = Math.min(end, total - 1);
        rctx.res.writeHead(206, {
          'Content-Type': mime,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(end - start + 1),
        });
        createReadStream(real, { start, end }).pipe(rctx.res);
        return true;
      }
    }
    rctx.res.writeHead(416, { 'Content-Range': `bytes */${total}` });
    rctx.res.end();
    return true;
  }
  rctx.res.writeHead(200, { 'Content-Type': mime, 'Content-Length': String(total) });
  createReadStream(real).pipe(rctx.res);
  return true;
}
