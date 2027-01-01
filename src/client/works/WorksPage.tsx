/**
 * 真实「作品」一级页面（S2）：跨现场作品库画廊画框墙 + 原地看来路 A3 侧舱 + 拉回现场 + 多形态分型审片。
 *
 * 数据全部来自真实接口（见 `worksApi.ts`）：
 *  - 现场列表 `GET /superfish/api/projects`；
 *  - 各现场成果版本 `GET /superfish/api/n1/projects/:id/artifact-versions`（按 `outcomeId` 聚合成作品卡）；
 *  - 封面与审片预览 `GET /superfish/api/n1/projects/:id/artifact-view/:deliveryId`（限流并发 4、缓存复用）；
 *  - 来路原话 `GET /superfish/api/n1/projects/:id/outcomes`（`events[]` 真实要求/追问文本）；
 *  - 生成快照、批注、收下这一版分别走真实 POST 接口，失败一律如实展示、不更新成功状态。
 *
 * 视图：
 *  - 默认「画廊画框墙」：跨现场成果混排，类型/来源材质签筛选，每张卡「原地看来路」与「拉回现场」；
 *  - 主审片视图：从画廊点进某件作品原地切换（不离开一级「作品」），内嵌 `WorksStage` 多形态交互；
 *  - 「原地看来路」：右侧滑出 `InspectionPanel` 侧舱（不切路由、不遮窗控），底层画廊保持原位；
 *  - `isActive === false` 时不卸载子树、只暂停拉取与媒体播放，草稿原样保留。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import {
  SfAlertIcon,
  SfArrowLeftIcon,
  SfArrowRightIcon,
  SfChatIcon,
  SfLayersIcon,
  SfRefreshIcon,
} from '../components/ui/icons.ts';
import { SfSelect } from '../components/ui/SfSelect.tsx';
import { SfLoading } from '../components/SfLoading.tsx';
import { InspectionPanel } from '../components/scenes/index.ts';
import { useSuperfishNavigator } from '../platform/navigator.ts';
import {
  createWorksApi,
  isWorksApiError,
  worksErrorMessage,
  type WorksApi,
  type WorksOutcomeRecord,
  type WorksProject,
} from './worksApi.ts';
import { WorksButton, ICON_PROPS, ICON_STYLE } from './worksUi.tsx';
import { WorksGallery } from './WorksGallery.tsx';
import { WorksOriginPanel, type WorksOriginTabId } from './WorksOriginPanel.tsx';
import { WorksStage, type WorksAnnotationDraft } from './WorksStage.tsx';
import { useWorksStyles } from './worksStyles.ts';
import {
  WORK_TYPE_FILTERS,
  annotationStatusLabel,
  buildWorkItem,
  describeAnnotationAnchor,
  formatDateTime,
  resolveActiveWorkVersion,
  resolveWorkPresentation,
  workPresentationInputFromView,
  workTypeCategoryFromMode,
  workTypeCategoryFromPreviewKind,
  type W3AnnotationView,
  type W3ArtifactAnchor,
  type W3ArtifactVersionRow,
  type W3ArtifactView,
  type W3OutcomeVersions,
  type WorkCoverEntry,
  type WorkItem,
  type WorkTypeCategory,
  type WorkTypeFilter,
} from './worksModel.ts';

const EMPTY_ART_URL = '/superfish/api/v3/final-assets/r2-artwork-whale-v1.webp';
const COVER_CONCURRENCY = 4;

export interface WorksNavTarget {
  readonly artifactId?: string;
  readonly versionId?: string;
  readonly originPanel?: boolean;
  readonly seq: number;
}

export interface WorksPageProps {
  readonly isActive?: boolean;
  readonly openSession?: (sessionIdOrUid: string) => void;
  readonly onGoField?: () => void;
  /** 拉回现场：壳转成 `{ type: "project", key: projectKey, view: "results", workId, versionId }`。 */
  readonly onPullToField?: (input: {
    readonly projectKey: string;
    readonly artifactId: string;
    readonly versionId?: string;
  }) => void;
  readonly navTarget?: WorksNavTarget | null;
  readonly onNavTargetHandled?: (seq: number) => void;
}

/** 来路侧舱「成果往来记录」按现场缓存的状态。 */
export type WorksOutcomeState =
  | { readonly phase: 'loading'; readonly records?: readonly WorksOutcomeRecord[] }
  | { readonly phase: 'ready'; readonly records: readonly WorksOutcomeRecord[] }
  | { readonly phase: 'error'; readonly message: string; readonly records?: readonly WorksOutcomeRecord[] };

interface ProjectFailure {
  readonly projectName: string;
  readonly message: string;
}

interface CoverJob {
  readonly projectId: string;
  readonly deliveryId: string;
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

function findWorkForTarget(
  list: readonly WorkItem[],
  artifactId: string,
  versionId: string,
): WorkItem | null {
  if (artifactId) {
    const byArtifact = list.find(
      (work) =>
        work.outcomeId === artifactId ||
        work.key === artifactId ||
        work.versions.some((version) => version.deliveryId === artifactId),
    );
    if (byArtifact) return byArtifact;
  }
  if (versionId) {
    return list.find((work) => work.versions.some((version) => version.deliveryId === versionId)) ?? null;
  }
  return null;
}

function AnnotationsAside(props: { readonly annotations: readonly W3AnnotationView[] }): ReactElement {
  const { annotations } = props;
  return (
    <section className="sfw-ann-list sfw-ann-aside" aria-label="这一版的批注" data-testid="sfw-annotations">
      <h3 className="sfw-section-title">这一版的批注（{annotations.length}）</h3>
      {annotations.length === 0 ? (
        <p className="sfw-ann-empty" data-testid="sfw-annotations-empty">
          这一版还没有批注
        </p>
      ) : (
        <ul className="sfw-ann-items">
          {annotations.map((annotation) => (
            <li key={annotation.annotationId} className="sfw-ann-item" data-testid="sfw-annotation-item">
              <div className="sfw-ann-head">
                <span className="sfw-ann-anchor" data-testid="sfw-ann-anchor">
                  {describeAnnotationAnchor(annotation.anchor)}
                </span>
                <span
                  className={`sfw-ann-status sfw-ann-${annotation.verdict}`}
                  data-testid="sfw-ann-status"
                  data-verdict={annotation.verdict}
                >
                  {annotationStatusLabel(annotation)}
                </span>
              </div>
              <p className="sfw-ann-body">{annotation.body}</p>
              <div className="sfw-ann-meta">
                {annotation.actor}
                {annotation.createdAt ? ` · ${formatDateTime(annotation.createdAt)}` : ''}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function WorksPage(props: WorksPageProps): ReactElement {
  useWorksStyles();
  const navigator = useSuperfishNavigator();
  const api = useMemo<WorksApi>(() => createWorksApi(), []);

  const active = props.isActive !== false;
  const activeRef = useRef(active);
  activeRef.current = active;
  const aliveRef = useRef(true);
  const focusSeqRef = useRef(0);

  /* ------------------------------ 列表状态 ------------------------------ */
  const [phase, setPhase] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [loadingStage, setLoadingStage] = useState<'projects' | 'works'>('projects');
  const [error, setError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [projects, setProjects] = useState<readonly WorksProject[]>([]);
  const [works, setWorks] = useState<readonly WorkItem[]>([]);
  const [failures, setFailures] = useState<readonly ProjectFailure[]>([]);
  const [reloadToken, setReloadToken] = useState(0);
  const loadSeqRef = useRef(0);
  const hasLoadedRef = useRef(false);

  /* ------------------------------ 筛选与视图状态 ------------------------------ */
  const [typeFilter, setTypeFilter] = useState<WorkTypeFilter>('all');
  const [originFilter, setOriginFilter] = useState('all');
  const [reviewKey, setReviewKey] = useState<string | null>(null);
  const [originWorkKey, setOriginWorkKey] = useState<string | null>(null);
  const [originOpen, setOriginOpen] = useState(false);
  const [originTab, setOriginTab] = useState<WorksOriginTabId>('origin');
  const [selectedByWork, setSelectedByWork] = useState<Record<string, string>>({});
  const [navNotice, setNavNotice] = useState('');
  const pendingNavRef = useRef<{
    artifactId: string;
    versionId: string;
    originPanel: boolean;
  } | null>(null);
  const lastSeqRef = useRef<number | null>(null);
  const galleryScrollRef = useRef<HTMLDivElement | null>(null);
  const savedGalleryScrollRef = useRef(0);

  /* ------------------------------ 封面缓存 ------------------------------ */
  const [coverViews, setCoverViews] = useState<Record<string, WorkCoverEntry>>({});
  const coverViewsRef = useRef<Record<string, WorkCoverEntry>>({});
  const coverQueueRef = useRef<CoverJob[]>([]);
  const coverQueuedRef = useRef<Set<string>>(new Set());
  const coverActiveRef = useRef(0);
  const pumpRef = useRef<() => void>(() => {});

  const updateCover = useCallback((deliveryId: string, entry: WorkCoverEntry): void => {
    coverViewsRef.current = { ...coverViewsRef.current, [deliveryId]: entry };
    setCoverViews(coverViewsRef.current);
  }, []);

  const pumpCovers = useCallback((): void => {
    if (!aliveRef.current || !activeRef.current) return;
    while (coverActiveRef.current < COVER_CONCURRENCY && coverQueueRef.current.length > 0) {
      const job = coverQueueRef.current.shift()!;
      coverActiveRef.current += 1;
      api
        .getArtifactView(job.projectId, job.deliveryId)
        .then((nextView) => {
          if (!aliveRef.current) return;
          updateCover(job.deliveryId, { phase: 'ready', view: nextView });
        })
        .catch((cause: unknown) => {
          if (!aliveRef.current) return;
          updateCover(job.deliveryId, {
            phase: 'error',
            message: worksErrorMessage(cause, '封面没有读取出来'),
          });
        })
        .finally(() => {
          coverActiveRef.current = Math.max(0, coverActiveRef.current - 1);
          coverQueuedRef.current.delete(job.deliveryId);
          pumpRef.current();
        });
    }
  }, [api, updateCover]);
  pumpRef.current = pumpCovers;

  const enqueueCovers = useCallback(
    (items: readonly WorkItem[]): void => {
      for (const work of items) {
        const deliveryId = work.displayVersion.deliveryId;
        const existing = coverViewsRef.current[deliveryId];
        if (existing && existing.phase !== 'error') continue;
        if (coverQueuedRef.current.has(deliveryId)) continue;
        coverQueuedRef.current.add(deliveryId);
        updateCover(deliveryId, { phase: 'loading' });
        coverQueueRef.current.push({ projectId: work.projectId, deliveryId });
      }
      pumpCovers();
    },
    [pumpCovers, updateCover],
  );

  /* ------------------------------ 真实数据拉取 ------------------------------ */
  const loadAll = useCallback(
    async (opts?: { readonly silent?: boolean }): Promise<void> => {
      const seq = ++loadSeqRef.current;
      const silent = opts?.silent === true;
      if (silent) {
        setRefreshing(true);
      } else {
        setPhase('loading');
        setLoadingStage('projects');
        setError('');
        setFailures([]);
        setRefreshError('');
      }
      const projectsResult = await api.listProjects();
      if (seq !== loadSeqRef.current || !aliveRef.current) return;
      if (!projectsResult.ok) {
        const message = projectsResult.message || '读取现场列表失败，请稍后重试';
        if (silent && hasLoadedRef.current) {
          setRefreshError(message);
        } else {
          setPhase('error');
          setError(message);
        }
        setRefreshing(false);
        return;
      }
      const nextProjects = projectsResult.data;
      setProjects(nextProjects);
      if (!silent) setLoadingStage('works');
      if (nextProjects.length === 0) {
        setWorks([]);
        setFailures([]);
        setPhase('ready');
        setError('');
        setRefreshError('');
        setRefreshing(false);
        hasLoadedRef.current = true;
        return;
      }
      const results = await Promise.all(
        nextProjects.map(async (project) => {
          try {
            const outcomes = await api.listArtifactVersions(project.projectId);
            return { project, outcomes, error: '' };
          } catch (cause) {
            return {
              project,
              outcomes: [] as W3OutcomeVersions[],
              error: messageOf(cause, '读取成果版本失败'),
            };
          }
        }),
      );
      if (seq !== loadSeqRef.current || !aliveRef.current) return;
      const nextWorks: WorkItem[] = [];
      const nextFailures: ProjectFailure[] = [];
      for (const result of results) {
        if (result.error) {
          nextFailures.push({ projectName: result.project.name, message: result.error });
          continue;
        }
        for (const outcome of result.outcomes) {
          const item = buildWorkItem({
            projectId: result.project.projectId,
            projectKey: result.project.key || result.project.projectId,
            projectName: result.project.name,
            outcomeId: outcome.outcomeId,
            outcomeName: outcome.outcomeName,
            acceptedVersionId: outcome.acceptedVersionId ?? null,
            versions: Array.isArray(outcome.versions) ? outcome.versions : [],
          });
          if (item) nextWorks.push(item);
        }
      }
      nextWorks.sort((a, b) => {
        const byDate = (b.displayVersion.createdAt || '').localeCompare(
          a.displayVersion.createdAt || '',
        );
        return byDate !== 0 ? byDate : a.key.localeCompare(b.key);
      });
      if (nextWorks.length === 0 && nextFailures.length > 0) {
        const message = `读取成果作品失败：${nextFailures
          .map((failure) => `${failure.projectName}：${failure.message}`)
          .join('；')}`;
        if (silent && hasLoadedRef.current) {
          setRefreshError(message);
        } else {
          setPhase('error');
          setError(message);
        }
        setRefreshing(false);
        return;
      }
      setWorks(nextWorks);
      setFailures(nextFailures);
      setPhase('ready');
      setError('');
      setRefreshError('');
      setRefreshing(false);
      hasLoadedRef.current = true;
      enqueueCovers(nextWorks);
    },
    [api, enqueueCovers],
  );

  useEffect(() => {
    if (!active) return;
    if (hasLoadedRef.current) {
      void loadAll({ silent: true });
    } else {
      void loadAll();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, reloadToken, loadAll]);

  useEffect(() => {
    if (active) pumpRef.current();
  }, [active]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      loadSeqRef.current += 1;
      focusSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ------------------------------ 当前聚焦 / 审片预览 ------------------------------ */
  const inspectKey = reviewKey ?? originWorkKey;
  const inspectWork = useMemo<WorkItem | null>(
    () => works.find((item) => item.key === inspectKey) ?? null,
    [works, inspectKey],
  );
  const inspectVersion = useMemo<W3ArtifactVersionRow | null>(
    () => (inspectWork ? resolveActiveWorkVersion(inspectWork, selectedByWork[inspectWork.key]) : null),
    [inspectWork, selectedByWork],
  );
  const inspectDeliveryId = inspectVersion?.deliveryId ?? null;

  const [view, setView] = useState<W3ArtifactView | null>(null);
  const [viewPhase, setViewPhase] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [viewError, setViewError] = useState('');
  /** 当前 `view` / `viewPhase` / `viewError` 归属的 deliveryId（失败时 view 为 null，仍必须按归属展示错误态）。 */
  const [viewTargetId, setViewTargetId] = useState<string | null>(null);
  const [viewRefreshError, setViewRefreshError] = useState('');
  const [viewReloadToken, setViewReloadToken] = useState(0);
  const viewRef = useRef<W3ArtifactView | null>(null);
  viewRef.current = view;

  const fetchFocus = useCallback(
    async (
      work: WorkItem,
      version: W3ArtifactVersionRow,
      opts?: { readonly silent?: boolean },
    ): Promise<void> => {
      const seq = ++focusSeqRef.current;
      const silent = opts?.silent === true;
      if (!silent) {
        setViewTargetId(version.deliveryId);
        setViewPhase('loading');
        setView(null);
        setViewError('');
      }
      setViewRefreshError('');
      try {
        const nextView = await api.getArtifactView(work.projectId, version.deliveryId);
        if (seq !== focusSeqRef.current || !aliveRef.current) return;
        viewRef.current = nextView;
        setViewTargetId(version.deliveryId);
        setView(nextView);
        setViewPhase('ready');
        setViewError('');
        setViewRefreshError('');
        updateCover(version.deliveryId, { phase: 'ready', view: nextView });
      } catch (cause) {
        if (seq !== focusSeqRef.current || !aliveRef.current) return;
        const message = worksErrorMessage(cause, '读取作品预览失败，请稍后重试');
        if (silent && viewRef.current) {
          setViewRefreshError(message);
        } else {
          viewRef.current = null;
          setViewTargetId(version.deliveryId);
          setView(null);
          setViewError(message);
          setViewPhase('error');
        }
      }
    },
    [api, updateCover],
  );

  useEffect(() => {
    if (!active) return;
    if (!inspectWork || !inspectVersion) {
      focusSeqRef.current += 1;
      viewRef.current = null;
      setViewTargetId(null);
      setView(null);
      setViewPhase('idle');
      setViewError('');
      setViewRefreshError('');
      return;
    }
    const cachedEntry = coverViewsRef.current[inspectVersion.deliveryId];
    const cached = cachedEntry?.phase === 'ready' ? cachedEntry.view : undefined;
    if (cached) {
      viewRef.current = cached;
      setViewTargetId(inspectVersion.deliveryId);
      setView(cached);
      setViewPhase('ready');
      setViewError('');
      setViewRefreshError('');
      void fetchFocus(inspectWork, inspectVersion, { silent: true });
    } else {
      viewRef.current = null;
      setViewTargetId(inspectVersion.deliveryId);
      void fetchFocus(inspectWork, inspectVersion);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, inspectWork?.key, inspectDeliveryId, viewReloadToken, fetchFocus]);

  /* ------------------------------ 来路往来记录 ------------------------------ */
  const [outcomeState, setOutcomeState] = useState<Record<string, WorksOutcomeState>>({});
  /** 仅记录「正在途中的请求」序号；请求结束（成功或失败）即释放，重开侧舱时才能重新拉取最新原话。 */
  const outcomeInFlightRef = useRef<Map<string, number>>(new Map());
  const outcomeSeqRef = useRef(0);
  const [outcomeRetryToken, setOutcomeRetryToken] = useState(0);

  const originWork = useMemo<WorkItem | null>(
    () => (originWorkKey ? works.find((item) => item.key === originWorkKey) ?? null : null),
    [works, originWorkKey],
  );
  const originVersion = useMemo<W3ArtifactVersionRow | null>(
    () => (originWork ? resolveActiveWorkVersion(originWork, selectedByWork[originWork.key]) : null),
    [originWork, selectedByWork],
  );

  const loadOutcomes = useCallback(
    async (projectId: string): Promise<void> => {
      if (!activeRef.current) return;
      if (outcomeInFlightRef.current.has(projectId)) return;
      const seq = ++outcomeSeqRef.current;
      outcomeInFlightRef.current.set(projectId, seq);
      setOutcomeState((prev) => ({
        ...prev,
        [projectId]: {
          phase: 'loading',
          ...(prev[projectId]?.records ? { records: prev[projectId]!.records } : {}),
        },
      }));
      try {
        const records = await api.listOutcomes(projectId);
        if (!aliveRef.current || outcomeInFlightRef.current.get(projectId) !== seq) return;
        setOutcomeState((prev) => ({ ...prev, [projectId]: { phase: 'ready', records } }));
      } catch (cause) {
        if (!aliveRef.current || outcomeInFlightRef.current.get(projectId) !== seq) return;
        setOutcomeState((prev) => ({
          ...prev,
          [projectId]: {
            phase: 'error',
            message: worksErrorMessage(cause, '读取成果往来记录失败'),
            ...(prev[projectId]?.records ? { records: prev[projectId]!.records } : {}),
          },
        }));
      } finally {
        if (outcomeInFlightRef.current.get(projectId) === seq) {
          outcomeInFlightRef.current.delete(projectId);
        }
      }
    },
    [api],
  );

  useEffect(() => {
    if (!active || !originOpen || !originWork) return;
    void loadOutcomes(originWork.projectId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, originOpen, originWork?.projectId, outcomeRetryToken, loadOutcomes]);

  /** 手动「刷新原话」或错误后重试：触发一次新的真实拉取（在途去重仍生效，不会并发双发）。 */
  const requestOutcomesRefresh = useCallback((projectId: string): void => {
    setOutcomeState((prev) => ({
      ...prev,
      [projectId]: {
        phase: 'loading',
        ...(prev[projectId]?.records ? { records: prev[projectId]!.records } : {}),
      },
    }));
    setOutcomeRetryToken((value) => value + 1);
  }, []);

  /* ------------------------------ 筛选 ------------------------------ */
  const typeTabs = useMemo(() => {
    const present = new Set<WorkTypeCategory>();
    for (const work of works) {
      const entry = coverViews[work.displayVersion.deliveryId];
      if (entry?.phase === 'ready' && entry.view) {
        present.add(
          workTypeCategoryFromMode(
            resolveWorkPresentation(workPresentationInputFromView(entry.view)).mode,
          ),
        );
      } else {
        present.add(workTypeCategoryFromPreviewKind(work.displayVersion.previewKind));
      }
    }
    return WORK_TYPE_FILTERS.filter((item) => present.has(item.id));
  }, [works, coverViews]);

  const originTabs = useMemo(() => {
    const map = new Map<string, string>();
    for (const work of works) {
      if (!map.has(work.projectId)) map.set(work.projectId, work.projectName);
    }
    return Array.from(map, ([id, name]) => ({ id, name }));
  }, [works]);

  const originSelectOptions = useMemo(
    () => [
      { value: 'all', label: '全部现场' },
      ...originTabs.map((tab) => ({ value: tab.id, label: tab.name })),
    ],
    [originTabs],
  );

  useEffect(() => {
    if (typeFilter !== 'all' && !typeTabs.some((tab) => tab.id === typeFilter)) {
      setTypeFilter('all');
    }
  }, [typeFilter, typeTabs]);

  useEffect(() => {
    if (originFilter !== 'all' && !originTabs.some((tab) => tab.id === originFilter)) {
      setOriginFilter('all');
    }
  }, [originFilter, originTabs]);

  const categoryFor = useCallback(
    (work: WorkItem): WorkTypeCategory => {
      const entry = coverViews[work.displayVersion.deliveryId];
      if (entry?.phase === 'ready' && entry.view) {
        return workTypeCategoryFromMode(
          resolveWorkPresentation(workPresentationInputFromView(entry.view)).mode,
        );
      }
      return workTypeCategoryFromPreviewKind(work.displayVersion.previewKind);
    },
    [coverViews],
  );

  const visibleWorks = useMemo(
    () =>
      works.filter((work) => {
        if (originFilter !== 'all' && work.projectId !== originFilter) return false;
        if (typeFilter !== 'all' && categoryFor(work) !== typeFilter) return false;
        return true;
      }),
    [works, originFilter, typeFilter, categoryFor],
  );

  /* ------------------------------ 派生工作 / 审片对象 ------------------------------ */
  const reviewWork = useMemo<WorkItem | null>(
    () => (reviewKey ? works.find((item) => item.key === reviewKey) ?? null : null),
    [works, reviewKey],
  );
  const reviewVersion = useMemo<W3ArtifactVersionRow | null>(
    () => (reviewWork ? resolveActiveWorkVersion(reviewWork, selectedByWork[reviewWork.key]) : null),
    [reviewWork, selectedByWork],
  );
  const reviewDeliveryId = reviewVersion?.deliveryId ?? null;
  const viewMatchesReview =
    view !== null && reviewDeliveryId !== null && view.deliveryId === reviewDeliveryId;
  const activeReviewView = viewMatchesReview ? view : null;
  const originDeliveryId = originVersion?.deliveryId ?? null;
  // 状态归属看 viewTargetId（失败时 view 恒为 null），不再要求 view 非空。
  const originStatusBelongs =
    viewTargetId !== null && originDeliveryId !== null && viewTargetId === originDeliveryId;
  const originViewMatches =
    originStatusBelongs && view !== null && view.deliveryId === originDeliveryId;
  const originViewPhase: 'idle' | 'loading' | 'ready' | 'error' = originStatusBelongs
    ? viewPhase
    : originOpen && originVersion
      ? 'loading'
      : 'idle';
  const originViewError =
    originStatusBelongs && viewPhase === 'error' ? viewError : '';

  /* ------------------------------ 选择与导航 ------------------------------ */
  const openReview = useCallback((workKey: string): void => {
    savedGalleryScrollRef.current = galleryScrollRef.current?.scrollTop ?? 0;
    setNavNotice('');
    setOriginOpen(false);
    setOriginTab('origin');
    setReviewKey(workKey);
  }, []);

  const backToGallery = useCallback((): void => {
    setReviewKey(null);
    setOriginOpen(false);
    setOriginWorkKey(null);
  }, []);

  useEffect(() => {
    if (reviewKey === null && galleryScrollRef.current) {
      galleryScrollRef.current.scrollTop = savedGalleryScrollRef.current;
    }
  }, [reviewKey]);

  const openOrigin = useCallback((workKey: string): void => {
    setNavNotice('');
    setOriginWorkKey(workKey);
    setOriginTab('origin');
    setOriginOpen(true);
  }, []);

  /** 画廊态下关闭侧舱时清掉只属于侧舱的临时选版，不把旧版本留给卡片之后的操作。 */
  const clearGallerySelectedVersion = useCallback(
    (workKey: string | null): void => {
      if (!workKey || reviewKey !== null) return;
      setSelectedByWork((prev) => {
        if (!(workKey in prev)) return prev;
        const next = { ...prev };
        delete next[workKey];
        return next;
      });
    },
    [reviewKey],
  );

  const closeOrigin = useCallback((): void => {
    clearGallerySelectedVersion(originWorkKey);
    setOriginOpen(false);
  }, [clearGallerySelectedVersion, originWorkKey]);

  const selectVersion = useCallback((workKey: string, deliveryId: string): void => {
    setSelectedByWork((prev) => (prev[workKey] === deliveryId ? prev : { ...prev, [workKey]: deliveryId }));
  }, []);

  const pullToField = useCallback(
    (work: WorkItem, overrideDeliveryId?: string): void => {
      const version = resolveActiveWorkVersion(work, overrideDeliveryId ?? selectedByWork[work.key]);
      const projectKey = work.projectKey || work.projectId;
      const versionId = version.deliveryId;
      setOriginOpen(false);
      // 画廊态的拉回（卡片/侧舱）都按刚才确定的版本发出；随后清掉侧舱临时选版，避免留下陈旧选择。
      clearGallerySelectedVersion(work.key);
      if (props.onPullToField) {
        props.onPullToField({
          projectKey,
          artifactId: work.outcomeId,
          versionId,
        });
        return;
      }
      navigator.navigate({
        type: 'project',
        key: projectKey,
        view: 'results',
        workId: work.outcomeId,
        versionId,
      });
    },
    [clearGallerySelectedVersion, navigator, props.onPullToField, selectedByWork],
  );

  const handleGoField = useCallback((): void => {
    if (props.onGoField) {
      props.onGoField();
      return;
    }
    navigator.navigate({ type: 'project', key: '', view: 'results' });
  }, [navigator, props.onGoField]);

  /* ------------------------------ 深链 navTarget ------------------------------ */
  useEffect(() => {
    const target = props.navTarget ?? null;
    if (!target) return;
    if (lastSeqRef.current === target.seq) return;
    if (!active || phase !== 'ready') return;
    lastSeqRef.current = target.seq;
    const artifactId = target.artifactId?.trim() ?? '';
    const versionId = target.versionId?.trim() ?? '';
    const done = (): void => {
      props.onNavTargetHandled?.(target.seq);
    };
    if (!artifactId && !versionId) {
      done();
      return;
    }
    // 深链是明确的「打开这个对象」意图：先在全量 works 里查找，被筛选挡住时自动清筛选再打开。
    const found = findWorkForTarget(works, artifactId, versionId);
    if (!found) {
      pendingNavRef.current = { artifactId, versionId, originPanel: target.originPanel === true };
      setNavNotice('未找到该作品，可能不在当前筛选范围');
      done();
      return;
    }
    const hiddenByFilter = !visibleWorks.some((item) => item.key === found.key);
    if (hiddenByFilter) {
      setTypeFilter('all');
      setOriginFilter('all');
    }
    pendingNavRef.current = null;
    const requestedVersionId =
      versionId && found.versions.some((version) => version.deliveryId === versionId)
        ? versionId
        : found.displayVersion.deliveryId;
    setSelectedByWork((prev) => ({ ...prev, [found.key]: requestedVersionId }));
    setNavNotice('');
    if (target.originPanel === true) {
      setReviewKey(null);
      setOriginWorkKey(found.key);
      setOriginTab('origin');
      setOriginOpen(true);
    } else {
      setOriginOpen(false);
      setReviewKey(found.key);
    }
    done();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.navTarget, active, phase, visibleWorks, works]);

  const handleClearFiltersAndReselect = useCallback((): void => {
    setTypeFilter('all');
    setOriginFilter('all');
    setNavNotice('');
    const pending = pendingNavRef.current;
    if (!pending) return;
    const found = findWorkForTarget(works, pending.artifactId, pending.versionId);
    if (!found) {
      setNavNotice('未找到该作品，可能不在当前筛选范围');
      return;
    }
    pendingNavRef.current = null;
    const requestedVersionId =
      pending.versionId && found.versions.some((version) => version.deliveryId === pending.versionId)
        ? pending.versionId
        : found.displayVersion.deliveryId;
    setSelectedByWork((prev) => ({ ...prev, [found.key]: requestedVersionId }));
    if (pending.originPanel) {
      setReviewKey(null);
      setOriginWorkKey(found.key);
      setOriginTab('origin');
      setOriginOpen(true);
    } else {
      setOriginOpen(false);
      setReviewKey(found.key);
    }
  }, [works]);

  useEffect(() => {
    if (phase !== 'ready') return;
    if (reviewKey && !works.some((item) => item.key === reviewKey)) setReviewKey(null);
    if (originWorkKey && !works.some((item) => item.key === originWorkKey)) {
      setOriginWorkKey(null);
      setOriginOpen(false);
    }
  }, [phase, works, reviewKey, originWorkKey]);

  /* ------------------------------ 真实写操作：批注 / 快照 / 收下 ------------------------------ */
  const handleSubmitAnnotation = useCallback(
    async (draft: WorksAnnotationDraft): Promise<void> => {
      const work = inspectWork;
      const version = inspectVersion;
      if (!work || !version) throw new Error('当前没有选中可批注的作品版本');
      const projectId = work.projectId;
      const deliveryId = version.deliveryId;
      const currentView = viewRef.current;
      const anchor = draft.anchor as W3ArtifactAnchor;
      const body = draft.body;
      const snapshotMissing =
        currentView !== null &&
        currentView.deliveryId === deliveryId &&
        currentView.snapshot === null;
      let snapshotIssue = false;
      try {
        if (snapshotMissing) {
          try {
            await api.captureSnapshot(projectId, deliveryId);
          } catch (cause) {
            snapshotIssue = true;
            throw cause;
          }
        }
        let item: W3AnnotationView;
        try {
          item = await api.addAnnotation(projectId, deliveryId, anchor, body);
        } catch (error) {
          if (isWorksApiError(error) && error.code === 'SNAPSHOT_REQUIRED') {
            try {
              await api.captureSnapshot(projectId, deliveryId);
            } catch (cause) {
              snapshotIssue = true;
              throw cause;
            }
            item = await api.addAnnotation(projectId, deliveryId, anchor, body);
          } else {
            throw error;
          }
        }
        const latest = viewRef.current;
        if (latest && latest.deliveryId === deliveryId) {
          const merged: W3ArtifactView = {
            ...latest,
            annotations: [
              ...latest.annotations.filter((entry) => entry.annotationId !== item.annotationId),
              item,
            ],
          };
          viewRef.current = merged;
          setView(merged);
        }
        await fetchFocus(work, version, { silent: true });
      } catch (error) {
        const message = worksErrorMessage(error, '提交失败，请稍后重试');
        if (snapshotIssue) {
          throw new Error(`${message}（快照没有生成成功）`);
        }
        throw new Error(message);
      }
    },
    [api, inspectWork, inspectVersion, fetchFocus],
  );

  const handleGenerateSnapshot = useCallback(async (): Promise<void> => {
    const work = inspectWork;
    const version = inspectVersion;
    if (!work || !version) throw new Error('当前没有选中作品版本');
    await api.captureSnapshot(work.projectId, version.deliveryId);
    await fetchFocus(work, version, { silent: true });
    void loadAll({ silent: true });
  }, [api, inspectWork, inspectVersion, fetchFocus, loadAll]);

  const handleAcceptVersion = useCallback(async (): Promise<void> => {
    const work = inspectWork;
    const version = inspectVersion;
    const currentView = viewRef.current;
    if (!work || !version) throw new Error('当前没有选中可收下的作品版本');
    if (!currentView || currentView.deliveryId !== version.deliveryId) {
      throw new Error('这一版的预览还没读好，请稍后再收下');
    }
    const outcomeId = currentView.outcomeId || work.outcomeId;
    const versionId = currentView.deliveryId;
    await api.acceptVersion(outcomeId, versionId);
    // 只有真实接口成功后才更新已收下状态
    const acceptedView: W3ArtifactView = {
      ...currentView,
      accepted: true,
      acceptedVersionId: versionId,
    };
    viewRef.current = acceptedView;
    setView(acceptedView);
    updateCover(versionId, { phase: 'ready', view: acceptedView });
    setWorks((prev) =>
      prev.map((item) => {
        if (item.projectId !== work.projectId || item.outcomeId !== work.outcomeId) return item;
        return {
          ...item,
          acceptedVersionId: versionId,
          displayVersion:
            item.versions.find((entry) => entry.deliveryId === versionId) ?? item.displayVersion,
          versions: item.versions.map((entry) => ({
            ...entry,
            accepted: entry.deliveryId === versionId,
          })),
        };
      }),
    );
    await fetchFocus(work, version, { silent: true });
    void loadAll({ silent: true });
  }, [api, inspectWork, inspectVersion, fetchFocus, loadAll, updateCover]);

  const handleRetryView = useCallback((): void => {
    setViewReloadToken((value) => value + 1);
  }, []);

  const retryFocusRefresh = useCallback((): void => {
    if (!inspectWork || !inspectVersion) return;
    void fetchFocus(inspectWork, inspectVersion, { silent: true });
  }, [fetchFocus, inspectWork, inspectVersion]);

  const handleRefresh = useCallback((): void => {
    setNavNotice('');
    setReloadToken((value) => value + 1);
  }, []);

  /* ------------------------------ 渲染派生 ------------------------------ */
  const stageInput = useMemo(
    () =>
      activeReviewView
        ? workPresentationInputFromView(activeReviewView, (deliveryId) => api.streamUrl(deliveryId))
        : null,
    [activeReviewView, api],
  );

  const countLabel = `${works.length} 件`;

  const originSubtitle =
    originWork && originVersion
      ? `${originVersion.title.trim() || originWork.outcomeName || '未命名作品'} · 来自：${originWork.projectName}`
      : '';

  return (
    <div
      className="sfw-root"
      data-testid="sfw-root"
      data-inactive={active ? undefined : 'true'}
      data-view={reviewWork ? 'review' : 'gallery'}
    >
      <div className="sfw-body">
        {phase === 'idle' || phase === 'loading' ? (
          <div className="sfw-center">
            <SfLoading
              variant="block"
              scene="works"
              label={
                loadingStage === 'projects'
                  ? '加载现场…'
                  : '加载作品…'
              }
              rotateTips
              delayMs={120}
              testId="sfw-loading"
              className="sfw-loading-card"
            />
          </div>
        ) : phase === 'error' ? (
          <div className="sfw-center">
            <div className="sfw-error-panel" role="alert" data-testid="sfw-error">
              <SfAlertIcon size={22} style={ICON_STYLE} />
              <div className="sfw-error-body">
                <span className="sfw-error-title">作品库没有读取成功</span>
                <p className="sfw-error-text" data-testid="sfw-error-message">
                  {error}
                </p>
              </div>
              <div className="sfw-error-actions">
                <WorksButton
                  variant="primary"
                  icon={<SfRefreshIcon {...ICON_PROPS} />}
                  onClick={handleRefresh}
                  testId="sfw-retry"
                >
                  重试
                </WorksButton>
              </div>
            </div>
          </div>
        ) : (
          <div className="sfw-hub">
            {refreshError ? (
              <div className="sfw-notice sfw-notice-error sfw-banner" role="alert" data-testid="sfw-refresh-error">
                <SfAlertIcon {...ICON_PROPS} />
                <span>刷新作品库没有成功：{refreshError}</span>
                <button type="button" className="sfw-inline-link" onClick={handleRefresh}>
                  重试
                </button>
              </div>
            ) : null}
            {failures.length > 0 ? (
              <div className="sfw-notice sfw-notice-warn sfw-banner" role="status" data-testid="sfw-partial-error">
                <SfAlertIcon {...ICON_PROPS} />
                <span>
                  部分现场的作品暂未取到：
                  {failures.map((failure) => `${failure.projectName}（${failure.message}）`).join('；')}
                </span>
                <button type="button" className="sfw-inline-link" onClick={handleRefresh}>
                  重试
                </button>
              </div>
            ) : null}
            {navNotice ? (
              <div className="sfw-notice sfw-notice-warn sfw-banner" role="status" data-testid="sfw-nav-notice">
                <SfAlertIcon {...ICON_PROPS} />
                <span>{navNotice}</span>
                <WorksButton
                  variant="secondary"
                  size="sm"
                  onClick={handleClearFiltersAndReselect}
                  testId="sfw-nav-clear-filters"
                >
                  清除筛选查看全部
                </WorksButton>
              </div>
            ) : null}

            {works.length === 0 ? (
              <div className="sfw-gallery-scroll" data-testid="sfw-gallery-scroll">
                <div className="sfw-empty-wall" data-testid="sfw-empty">
                  <div className="sfw-empty-art-frame">
                    <img
                      className="sfw-empty-art"
                      data-testid="sfw-empty-art"
                      src={EMPTY_ART_URL}
                      alt="晨光里的鲸鱼水彩插画"
                    />
                  </div>
                  <h2>这里还没有成果作品</h2>
                  <p>已完成的作品会陈列在这里。</p>
                  <WorksButton
                    variant="primary"
                    size="md"
                    icon={<SfArrowRightIcon {...ICON_PROPS} />}
                    onClick={handleGoField}
                    testId="sfw-go-field"
                  >
                    去现场看看
                  </WorksButton>
                </div>
              </div>
            ) : (
              <>
                <div
                  className="sfw-gallery-scroll"
                  data-testid="sfw-gallery-scroll"
                  ref={galleryScrollRef}
                  style={reviewWork ? { display: 'none' } : undefined}
                >
                  <div className="sfw-filters" data-testid="sfw-filters">
                    <div className="sfw-filter-main">
                      <div className="sfw-filter-row" role="group" aria-label="按成果类型筛选">
                        <span className="sfw-filter-label">类型</span>
                        <div className="sfw-filter-chips">
                          <button
                            type="button"
                            className="sfw-filter-chip"
                            data-testid="sfw-type-chip"
                            data-type="all"
                            aria-pressed={typeFilter === 'all'}
                            onClick={() => setTypeFilter('all')}
                          >
                            全部
                          </button>
                          {typeTabs.map((tab) => (
                            <button
                              key={tab.id}
                              type="button"
                              className="sfw-filter-chip"
                              data-testid="sfw-type-chip"
                              data-type={tab.id}
                              aria-pressed={typeFilter === tab.id}
                              onClick={() => setTypeFilter(tab.id)}
                            >
                              {tab.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="sfw-filter-row" role="group" aria-label="按来源现场筛选">
                        <span className="sfw-filter-label">来源</span>
                        {originTabs.length <= 5 ? (
                          <div className="sfw-filter-chips sfw-origin-chips">
                            <button
                              type="button"
                              className="sfw-filter-chip"
                              data-testid="sfw-origin-chip"
                              data-origin="all"
                              aria-pressed={originFilter === 'all'}
                              onClick={() => setOriginFilter('all')}
                            >
                              全部现场
                            </button>
                            {originTabs.map((tab) => (
                              <button
                                key={tab.id}
                                type="button"
                                className="sfw-filter-chip"
                                data-testid="sfw-origin-chip"
                                data-origin={tab.id}
                                aria-pressed={originFilter === tab.id}
                                onClick={() => setOriginFilter(tab.id)}
                              >
                                {tab.name}
                              </button>
                            ))}
                          </div>
                        ) : null}
                        <div
                          className="sfw-origin-select-wrap"
                          data-always={originTabs.length > 5 ? 'true' : undefined}
                          data-testid="sfw-origin-select"
                        >
                          <SfSelect
                            value={originFilter}
                            options={originSelectOptions}
                            onChange={setOriginFilter}
                            ariaLabel="来源现场筛选"
                            className="sfw-origin-select"
                          />
                        </div>
                      </div>
                    </div>
                    <div className="sfw-filter-tools">
                      <span
                        className="sfw-count-pill"
                        data-testid={reviewWork ? undefined : 'sfw-count'}
                      >
                        {countLabel}
                      </span>
                      <WorksButton
                        variant="secondary"
                        size="sm"
                        icon={<SfRefreshIcon {...ICON_PROPS} />}
                        loading={refreshing}
                        onClick={handleRefresh}
                        testId={reviewWork ? undefined : 'sfw-refresh'}
                      >
                        刷新
                      </WorksButton>
                    </div>
                  </div>
                  {visibleWorks.length === 0 ? (
                    <div className="sfw-center">
                      <div className="sfw-empty-card" data-testid="sfw-empty-filter">
                        <h2>当前筛选下没有作品</h2>
                        <p>换个筛选条件</p>
                        <div className="sfw-empty-actions">
                          <WorksButton
                            variant="secondary"
                            icon={<SfRefreshIcon {...ICON_PROPS} />}
                            onClick={() => {
                              setTypeFilter('all');
                              setOriginFilter('all');
                            }}
                            testId="sfw-clear-filters"
                          >
                            清除筛选查看全部
                          </WorksButton>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <WorksGallery
                      works={visibleWorks}
                      coverViews={coverViews}
                      onOpenReview={openReview}
                      onOpenOrigin={openOrigin}
                      onPull={(work) => {
                        clearGallerySelectedVersion(work.key);
                        pullToField(work, work.displayVersion.deliveryId);
                      }}
                    />
                  )}
                </div>

                {reviewWork ? (
                  <div className="sfw-review-scroll" data-testid="sfw-review-scroll">
                    <div className="sfw-review" data-testid="sfw-review">
                      <div className="sfw-review-bar">
                        <div className="sfw-review-bar-info">
                          <WorksButton
                            variant="secondary"
                            size="sm"
                            icon={<SfArrowLeftIcon {...ICON_PROPS} />}
                            onClick={backToGallery}
                            testId="sfw-back-to-gallery"
                          >
                            返回作品库
                          </WorksButton>
                          <span
                            className="sfw-review-origin"
                            data-testid="sfw-review-origin"
                            title={reviewWork.projectName}
                          >
                            来自：{reviewWork.projectName}
                          </span>
                          {activeReviewView?.byBotName ? (
                            <span className="sfw-review-sub" title={activeReviewView.byBotName}>
                              提交者：{activeReviewView.byBotName}
                            </span>
                          ) : null}
                          {activeReviewView?.bySessionUid && props.openSession ? (
                            <WorksButton
                              variant="ghost"
                              size="sm"
                              icon={<SfChatIcon {...ICON_PROPS} />}
                              className="sfw-review-open-session"
                              onClick={() => props.openSession?.(activeReviewView.bySessionUid!)}
                              testId="sfw-open-session"
                            >
                              打开来源会话
                            </WorksButton>
                          ) : null}
                        </div>
                        <div className="sfw-review-bar-tools">
                          <span className="sfw-count-pill" data-testid="sfw-count">
                            {countLabel}
                          </span>
                          <WorksButton
                            variant="secondary"
                            size="sm"
                            icon={<SfRefreshIcon {...ICON_PROPS} />}
                            loading={refreshing}
                            onClick={handleRefresh}
                            testId="sfw-refresh"
                          >
                            刷新
                          </WorksButton>
                          <WorksButton
                            variant="secondary"
                            size="sm"
                            icon={<SfLayersIcon {...ICON_PROPS} />}
                            onClick={() => openOrigin(reviewWork.key)}
                            testId="sfw-review-origin-btn"
                          >
                            原地看来路
                          </WorksButton>
                          <WorksButton
                            variant="soft"
                            size="sm"
                            icon={<SfArrowRightIcon {...ICON_PROPS} />}
                            onClick={() => pullToField(reviewWork)}
                            testId="sfw-review-pull"
                          >
                            拉回现场
                          </WorksButton>
                        </div>
                      </div>

                      <div className="sfw-review-grid">
                        <div className="sfw-review-main">
                          {viewPhase === 'error' ? (
                            <div className="sfw-error-panel" role="alert" data-testid="sfw-view-error">
                              <SfAlertIcon size={22} style={ICON_STYLE} />
                              <div className="sfw-error-body">
                                <span className="sfw-error-title">作品预览没有读取成功</span>
                                <p className="sfw-error-text" data-testid="sfw-view-error-message">
                                  {viewError}
                                </p>
                              </div>
                              <div className="sfw-error-actions">
                                <WorksButton
                                  variant="primary"
                                  icon={<SfRefreshIcon {...ICON_PROPS} />}
                                  onClick={handleRetryView}
                                  testId="sfw-view-retry"
                                >
                                  重试
                                </WorksButton>
                              </div>
                            </div>
                          ) : viewPhase === 'ready' && activeReviewView && stageInput ? (
                            <>
                              {viewRefreshError ? (
                                <div className="sfw-notice sfw-notice-error" role="alert" data-testid="sfw-view-refresh-error">
                                  <SfAlertIcon {...ICON_PROPS} />
                                  <span>
                                    最新预览刷新失败：{viewRefreshError}
                                    {' '}
                                    <button type="button" className="sfw-inline-link" onClick={retryFocusRefresh}>
                                      重试
                                    </button>
                                  </span>
                                </div>
                              ) : null}
                              <WorksStage
                                input={stageInput}
                                versions={reviewWork.versions}
                                activeDeliveryId={activeReviewView.deliveryId}
                                onSelectVersion={(deliveryId) => selectVersion(reviewWork.key, deliveryId)}
                                isAccepted={activeReviewView.accepted}
                                hasSnapshot={activeReviewView.snapshot !== null}
                                active={active}
                                onSubmitAnnotation={handleSubmitAnnotation}
                                onGenerateSnapshot={handleGenerateSnapshot}
                                onAcceptVersion={handleAcceptVersion}
                                onGoField={props.onGoField}
                                onOpenSourceSession={
                                  activeReviewView.bySessionUid && props.openSession
                                    ? () => props.openSession?.(activeReviewView.bySessionUid!)
                                    : undefined
                                }
                              />
                            </>
                          ) : (
                            <SfLoading
                              variant="block"
                              scene="works"
                              label="加载预览…"
                              rotateTips
                              delayMs={120}
                              testId="sfw-view-loading"
                              className="sfw-loading-card"
                            />
                          )}
                        </div>
                        <aside className="sfw-review-aside" aria-label="这一版的批注">
                          {activeReviewView ? (
                            <AnnotationsAside annotations={activeReviewView.annotations} />
                          ) : (
                            <p className="sfw-ann-empty">暂无批注</p>
                          )}
                        </aside>
                      </div>
                    </div>
                  </div>
                ) : null}
              </>
            )}
          </div>
        )}
      </div>

      {/* 侧舱常驻挂载（默认 open=false）：首次打开才能记住触发按钮并在关闭动画后归还焦点。 */}
      <InspectionPanel
        open={originOpen && originWork !== null && originVersion !== null}
        onClose={closeOrigin}
        title="这件作品的来路"
        subtitle={originSubtitle || undefined}
        tabs={[
          { id: 'origin', label: '原话与来路' },
          { id: 'versions', label: '版本记录' },
        ]}
        activeTab={originTab}
        onTabChange={(id) => setOriginTab(id === 'versions' ? 'versions' : 'origin')}
        footer={
          originWork && originVersion ? (
            <WorksButton
              variant="soft"
              icon={<SfArrowRightIcon {...ICON_PROPS} />}
              onClick={() => pullToField(originWork)}
              testId="sfw-origin-pull"
            >
              拉回现场
            </WorksButton>
          ) : undefined
        }
      >
        {originWork && originVersion ? (
          <WorksOriginPanel
            work={originWork}
            activeVersion={originVersion}
            activeView={originViewMatches ? view : null}
            viewPhase={originViewPhase}
            viewError={originViewError}
            outcomeState={outcomeState[originWork.projectId]}
            tab={originTab}
            openSession={props.openSession}
            onSelectVersion={(deliveryId) => selectVersion(originWork.key, deliveryId)}
            onRetryOutcomes={() => requestOutcomesRefresh(originWork.projectId)}
            onRefreshOutcomes={() => requestOutcomesRefresh(originWork.projectId)}
            onRetryView={handleRetryView}
          />
        ) : null}
      </InspectionPanel>
    </div>
  );
}
