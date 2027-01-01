/**
 * Settings Group 3: Managed Storage & Corpus v3 Coordinator
 * (`src/client/pages/settings/StorageCorpusSection.tsx`).
 *
 * Composes 4 focused cards (`StorageRelocationCard`, `StorageTieringCard`,
 * `CorpusAdaptersCard`, `CorpusTokensAuditCard`) with shared loading and
 * serialized `usePolling` for active storage relocation jobs.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  superfishApi,
  type CorpusAccessLogDto,
  type CorpusIngestTokenDto,
  type CorpusStorageOverviewDto,
  type RelocationJobDto,
  type StorageLocationsOverviewDto,
  type StorageReconcileOverviewDto,
} from "../../api.ts";
import { usePolling } from "../../hooks/usePolling.ts";
import { SfTabs } from "../../components/ui/SfTabs.tsx";
import { CorpusAdaptersCard } from "./corpus-storage/CorpusAdaptersCard.tsx";
import { CorpusTokensAuditCard } from "./corpus-storage/CorpusTokensAuditCard.tsx";
import { StorageRelocationCard } from "./corpus-storage/StorageRelocationCard.tsx";
import { StorageTieringCard } from "./corpus-storage/StorageTieringCard.tsx";

export interface StorageCorpusSectionProps {
  /** Keep-Alive gate: a hidden settings group must not keep polling relocation jobs. */
  readonly isActive?: boolean;
  /** 受控的二级页签请求（0 目录与迁移 / 1 存储分层 / 2 接入来源 / 3 令牌与日志）。 */
  readonly requestedSection?: number | null;
  readonly onRequestedSectionHandled?: () => void;
  readonly onOverviewChanged?: () => void;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function StorageCorpusSection(props: StorageCorpusSectionProps): ReactNode {
  const { isActive = true, onOverviewChanged, onError, onNotice } = props;

  const [storageInfo, setStorageInfo] = useState<StorageLocationsOverviewDto | null>(null);
  const [corpusInfo, setCorpusInfo] = useState<CorpusStorageOverviewDto | null>(null);
  const [reconcileInfo, setReconcileInfo] = useState<StorageReconcileOverviewDto | null>(null);
  const [tokens, setTokens] = useState<readonly CorpusIngestTokenDto[]>([]);
  const [accessLogs, setAccessLogs] = useState<readonly CorpusAccessLogDto[]>([]);
  const [accessLogsLoading, setAccessLogsLoading] = useState(false);
  const [storageLoading, setStorageLoading] = useState(false);
  const [activeRelocationJob, setActiveRelocationJob] = useState<RelocationJobDto | null>(null);

  const loadStorageAndCorpus = useCallback(async () => {
    setStorageLoading(true);
    // `/corpus/access-logs` 不在这里按需读取：它位于折叠的访问日志里，避免首屏被拖慢。
    const [locRes, corpRes, tokRes] = await Promise.all([
      superfishApi.getStorageLocations(),
      superfishApi.getCorpusOverview(),
      superfishApi.listCorpusTokens(),
    ]);
    if (locRes.ok) {
      setStorageInfo(locRes.data);
      if (locRes.data.activeJob) {
        setActiveRelocationJob(locRes.data.activeJob);
      }
    }
    if (corpRes.ok) {
      setCorpusInfo(corpRes.data);
    }
    if (tokRes.ok) setTokens(tokRes.data);
    if (!locRes.ok && !corpRes.ok) {
      onError({ code: locRes.code, message: `存储与语料信息读取失败：${locRes.message}` });
    }
    setStorageLoading(false);
  }, [onError]);

  /** 按需读取访问日志（默认折叠）。 */
  const loadAccessLogs = useCallback(async (): Promise<void> => {
    setAccessLogsLoading(true);
    const res = await superfishApi.listCorpusAccessLogs(60);
    setAccessLogsLoading(false);
    if (!res.ok) {
      onError({ code: res.code, message: `访问日志读取失败：${res.message}` });
      return;
    }
    setAccessLogs(res.data);
  }, [onError]);

  useEffect(() => {
    void loadStorageAndCorpus();
  }, [loadStorageAndCorpus]);

  const activeRelocId = activeRelocationJob?.status === "running" ? activeRelocationJob.jobId : null;
  usePolling(
    async () => {
      if (!activeRelocId) return;
      const res = await superfishApi.getStorageRelocationJob(activeRelocId);
      if (!res.ok) return;
      setActiveRelocationJob(res.data);
      if (res.data.status !== "running") {
        if (res.data.status === "done") {
          onNotice(
            `${res.data.kind === "corpus" ? "语料库" : "知识库"}整体迁移已完成。`,
          );
        } else {
          onError({
            code: res.data.errorCode ?? "RELOCATION_FAILED",
            message: res.data.errorMessage ?? "整体迁移未完成，原目录未改动。",
          });
        }
        await loadStorageAndCorpus();
        onOverviewChanged?.();
      }
    },
    { enabled: isActive && Boolean(activeRelocId), intervalMs: 1000, pauseWhenHidden: false },
  );

  const [section,setSection] = useState(0);
  const { onRequestedSectionHandled, requestedSection } = props;
  useEffect(() => {
    if (typeof requestedSection !== "number") return;
    if (requestedSection < 0 || requestedSection > 3) return;
    setSection(requestedSection);
    onRequestedSectionHandled?.();
  }, [onRequestedSectionHandled, requestedSection]);
  return (
    <>
      <SfTabs
        ariaLabel="存储选项"
        variant="pill"
        activeId={String(section)}
        onChange={(id) => setSection(Number(id))}
        tabs={["目录与迁移", "存储分层", "接入来源", "令牌与日志"].map((title, i) => ({ id: String(i), label: title }))}
      />
      <div hidden={section!==0}>
      <StorageRelocationCard
        storageInfo={storageInfo}
        corpusInfo={corpusInfo}
        reconcileInfo={reconcileInfo}
        activeRelocationJob={activeRelocationJob}
        storageLoading={storageLoading}
        onActiveRelocationJobChange={setActiveRelocationJob}
        onReconcileInfoChange={setReconcileInfo}
        onRefreshStorage={loadStorageAndCorpus}
        onOverviewChanged={onOverviewChanged}
        onError={onError}
        onNotice={onNotice}
      />

      </div><div hidden={section!==1}>
      <StorageTieringCard
        corpusInfo={corpusInfo}
        onRefreshStorage={loadStorageAndCorpus}
        onError={onError}
        onNotice={onNotice}
      />

      </div><div hidden={section!==2}>
      <CorpusAdaptersCard
        corpusInfo={corpusInfo}
        onCorpusInfoChange={setCorpusInfo}
        onRefreshStorage={loadStorageAndCorpus}
        onError={onError}
        onNotice={onNotice}
      />

      </div><div hidden={section!==3}>
      <CorpusTokensAuditCard
        isActive={isActive && section === 3}
        tokens={tokens}
        accessLogs={accessLogs}
        accessLogsLoading={accessLogsLoading}
        onLoadAccessLogs={loadAccessLogs}
        onRefreshStorage={loadStorageAndCorpus}
        onError={onError}
        onNotice={onNotice}
      />
      </div>
    </>
  );
}
