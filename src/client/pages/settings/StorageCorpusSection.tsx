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
import { CorpusAdaptersCard } from "./corpus-storage/CorpusAdaptersCard.tsx";
import { CorpusTokensAuditCard } from "./corpus-storage/CorpusTokensAuditCard.tsx";
import { StorageRelocationCard } from "./corpus-storage/StorageRelocationCard.tsx";
import { StorageTieringCard } from "./corpus-storage/StorageTieringCard.tsx";

export interface StorageCorpusSectionProps {
  readonly onOverviewChanged?: () => void;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function StorageCorpusSection(props: StorageCorpusSectionProps): ReactNode {
  const { onOverviewChanged, onError, onNotice } = props;

  const [storageInfo, setStorageInfo] = useState<StorageLocationsOverviewDto | null>(null);
  const [corpusInfo, setCorpusInfo] = useState<CorpusStorageOverviewDto | null>(null);
  const [reconcileInfo, setReconcileInfo] = useState<StorageReconcileOverviewDto | null>(null);
  const [tokens, setTokens] = useState<readonly CorpusIngestTokenDto[]>([]);
  const [accessLogs, setAccessLogs] = useState<readonly CorpusAccessLogDto[]>([]);
  const [storageLoading, setStorageLoading] = useState(false);
  const [activeRelocationJob, setActiveRelocationJob] = useState<RelocationJobDto | null>(null);

  const loadStorageAndCorpus = useCallback(async () => {
    setStorageLoading(true);
    const [locRes, corpRes, tokRes, logRes] = await Promise.all([
      superfishApi.getStorageLocations(),
      superfishApi.getCorpusOverview(),
      superfishApi.listCorpusTokens(),
      superfishApi.listCorpusAccessLogs(60),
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
    if (logRes.ok) setAccessLogs(logRes.data);
    if (!locRes.ok && !corpRes.ok) {
      onError({ code: locRes.code, message: `存储与语料信息读取失败：${locRes.message}` });
    }
    setStorageLoading(false);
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
            `${res.data.kind === "corpus" ? "全域语料库" : "个人知识库"}整体迁移已完成并切换至新目录：${res.data.targetPath}`,
          );
        } else {
          onError({
            code: res.data.errorCode ?? "RELOCATION_FAILED",
            message: res.data.errorMessage ?? "整体迁移未完成，原有目录已安全保持不变。",
          });
        }
        await loadStorageAndCorpus();
        onOverviewChanged?.();
      }
    },
    { enabled: Boolean(activeRelocId), intervalMs: 1000, pauseWhenHidden: false },
  );

  return (
    <>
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

      <StorageTieringCard
        corpusInfo={corpusInfo}
        onRefreshStorage={loadStorageAndCorpus}
        onError={onError}
        onNotice={onNotice}
      />

      <CorpusAdaptersCard
        corpusInfo={corpusInfo}
        onCorpusInfoChange={setCorpusInfo}
        onRefreshStorage={loadStorageAndCorpus}
        onError={onError}
        onNotice={onNotice}
      />

      <CorpusTokensAuditCard
        tokens={tokens}
        accessLogs={accessLogs}
        onRefreshStorage={loadStorageAndCorpus}
        onError={onError}
        onNotice={onNotice}
      />
    </>
  );
}
