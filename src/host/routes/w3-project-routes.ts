/**
 * W3 项目跟进深化：成果 8+2 真实预览 / 版内位置批注 / 一步建项目会话 的 HTTP 路由。
 *
 * PM 挂载（见回执）：在 `src/host/panel-routes.ts` 的 `DOMAIN_ROUTES` 中
 *   import { handleW3ProjectRoutes } from "./routes/w3-project-routes.ts";
 *   ... 在 handleN1ProjectRoutes 之后加入 handleW3ProjectRoutes
 * 全部路径均在 `/superfish/api/n1/...` 前缀下，由统一的 owner 门禁（rctx.requireOwner）保护。
 */
import type { RouteContext } from '../route-helpers.ts';
import { W3ArtifactReviewService, W3RequestError, type W3ArtifactAnchor } from '../../app/projects/w3-artifact-review-service.ts';
import { quickCreateProjectWithSession, quickCreateSession } from '../../app/projects/w3-quick-session-service.ts';
import type { CallAttributionOptions } from '../../domain/engine.ts';

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

function fail(rctx: RouteContext, error: W3RequestError): true {
  rctx.sendJson(error.status, false, null, { code: error.code, message: error.message });
  return true;
}

export async function handleW3ProjectRoutes(rctx: RouteContext): Promise<boolean> {
  const rawSeg = rctx.seg?.length ? rctx.seg : rctx.subpath.split('/').filter(Boolean);
  const seg = rawSeg.map(safeDecode);
  if (seg[0] !== 'n1' || seg[1] !== 'projects') return false;
  const method = rctx.method;
  const projectId = seg[2] ?? '';
  const action = seg[3] ?? '';
  const rest = seg.slice(4);
  const isProjectQuick = method === 'POST' && seg.length === 3 && projectId === 'quick-create';
  const isVersions = method === 'GET' && seg.length === 4 && action === 'artifact-versions' && rest.length === 0;
  const isView = method === 'GET' && seg.length === 5 && action === 'artifact-view' && rest.length === 1;
  const isSnapshots = method === 'POST' && seg.length === 4 && action === 'artifact-snapshots' && rest.length === 0;
  const isAddAnnotation = method === 'POST' && seg.length === 4 && action === 'artifact-annotations' && rest.length === 0;
  const isReview = method === 'POST' && seg.length === 6 && action === 'artifact-annotations' && rest.length === 2 && rest[1] === 'review';
  const isQuickSession = method === 'POST' && seg.length === 4 && action === 'session-quick-create' && rest.length === 0;
  if (!isProjectQuick && !isVersions && !isView && !isSnapshots && !isAddAnnotation && !isReview && !isQuickSession) return false;
  if (!rctx.requireOwner()) return true;

  try {
    if (isProjectQuick) {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const body = parsed.body;
      if (!rctx.deps.controlDb || !rctx.deps.dataDir) {
        return fail(rctx, new W3RequestError('CONTROL_UNAVAILABLE', '项目数据暂未就绪，请稍后重试', 503));
      }
      const result = await quickCreateProjectWithSession({
        engine: rctx.deps.engine as never,
        dispatcher: rctx.deps.steeringDispatcher,
        attribution: rctx.panelAttribution(rctx.isOwner, 'owner'),
        controlDb: rctx.deps.controlDb,
        ...(rctx.deps.library ? { library: rctx.deps.library } : {}),
      }, body as Record<string, unknown>);
      rctx.sendJson(200, true, result, null);
      return true;
    }

    if (!rctx.deps.controlDb || !rctx.deps.dataDir) {
      return fail(rctx, new W3RequestError('CONTROL_UNAVAILABLE', '项目数据暂未就绪，请稍后重试', 503));
    }
    const service = new W3ArtifactReviewService({ controlDb: rctx.deps.controlDb, dataRoot: rctx.deps.dataDir });

    if (isVersions) {
      rctx.sendJson(200, true, { outcomes: service.listVersions(projectId) }, null);
      return true;
    }
    if (isView) {
      rctx.sendJson(200, true, await service.getArtifactView(projectId, rest[0]!), null);
      return true;
    }
    if (isSnapshots) {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const deliveryId = typeof parsed.body.deliveryId === 'string' ? parsed.body.deliveryId.trim() : '';
      if (!deliveryId) throw new W3RequestError('INVALID_INPUT', '请指定要生成快照的成果版本', 400);
      rctx.sendJson(200, true, await service.ensureSnapshot(projectId, deliveryId), null);
      return true;
    }
    if (isAddAnnotation) {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const b = parsed.body;
      const deliveryId = typeof b.deliveryId === 'string' ? b.deliveryId.trim() : '';
      if (!deliveryId) throw new W3RequestError('INVALID_INPUT', '请指定要批注的成果版本', 400);
      const item = service.addAnnotation(projectId, deliveryId, b.anchor as W3ArtifactAnchor, typeof b.body === 'string' ? b.body : '');
      rctx.sendJson(201, true, { item }, null);
      return true;
    }
    if (isReview) {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const b = parsed.body;
      const item = service.reviewAnnotation(projectId, rest[0]!, {
        verdict: typeof b.verdict === 'string' ? b.verdict : '',
        note: typeof b.note === 'string' ? b.note : undefined,
        adoptedInDeliveryId: typeof b.adoptedInDeliveryId === 'string' ? b.adoptedInDeliveryId : undefined,
      });
      rctx.sendJson(200, true, { item }, null);
      return true;
    }
    if (isQuickSession) {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const attr: CallAttributionOptions = rctx.panelAttribution(rctx.isOwner, 'owner');
      const session = await quickCreateSession({
        engine: rctx.deps.engine as never, dispatcher: rctx.deps.steeringDispatcher, attribution: attr,
        controlDb: rctx.deps.controlDb,
        ...(rctx.deps.library ? { library: rctx.deps.library } : {}),
      }, projectId, parsed.body as Record<string, unknown>);
      rctx.sendJson(200, true, { session }, null);
      return true;
    }
    return false;
  } catch (error) {
    if (error instanceof W3RequestError) return fail(rctx, error);
    console.error('[w3-project-route-error]', method, rctx.subpath, error);
    rctx.sendJson(500, false, null, { code: 'W3_OPERATION_FAILED', message: '操作未完成，请稍后重试' });
    return true;
  }
}
