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
  /** Keep-Alive gate: a hidden settings group must not keep polling relocation jobs. */
  readonly isActive?: boolean;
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
    // `/corpus/access-logs` is deliberately NOT here: it lives behind the folded
    // 「展开查看留痕」 button and used to block this whole group on first paint.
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

  /** On-demand load for the privacy audit trail (folded by default). */
  const loadAccessLogs = useCallback(async (): Promise<void> => {
    setAccessLogsLoading(true);
    const res = await superfishApi.listCorpusAccessLogs(60);
    setAccessLogsLoading(false);
    if (!res.ok) {
      onError({ code: res.code, message: `供数留痕读取失败：${res.message}` });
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
    { enabled: isActive && Boolean(activeRelocId), intervalMs: 1000, pauseWhenHidden: false },
  );

  const [section,setSection] = useState(0);
  return (
    <>
      <div className="sf-tabs" role="group" aria-label="存储选项">
        {["目录与迁移","语料分层","接入来源","令牌与审计"].map((title,i)=>
          <button key={title} className="sf-tab" aria-pressed={section===i} onClick={()=>setSection(i)}>{title}</button>)}
      </div>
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
