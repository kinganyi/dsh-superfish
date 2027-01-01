import { useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { ShellActiveTabContext } from './index.tsx';
import { useAppearance } from './Appearance.tsx';
import { seascapeAtlas } from '../../components/seascapeAtlas.ts';
import { EvolutionPage } from '../../pages/EvolutionPage.tsx';
import { SettingsPage, type SettingsGroupId } from '../../pages/SettingsPage.tsx';
import { ProvenanceDrawer } from '../../components/ProvenanceDrawer.tsx';
import { fetchSuperfish, type DoctorDto, type HealthDto } from '../../api.ts';
import { SfButton } from '../../components/ui/SfButton.tsx';
import { ManageSelfModal } from '../../agent/home/ManageSelfModal.tsx';

type ThemeMode = 'auto' | 'light' | 'dark';

export function FiveShellEvolutionPage(props: {
  isActive: boolean;
  /** 壳层进化深链：目标提案 id 与递增序号（只消费一次的受控透传）。 */
  requestedProposalId?: string | null;
  proposalNavSeq?: number;
  /** 深链消费结果（找到并选中 / 未找到）回报给壳层。 */
  onProposalNavResult?: (seq: number, found: boolean) => void;
}): ReactNode {
  const ctxTab = useContext(ShellActiveTabContext);
  const realActive = ctxTab === null ? props.isActive : ctxTab === 'evolution';
  const [provTarget, setProvTarget] = useState<{ kind: string; id: string } | null>(null);
  return (
    <div style={{ position: 'relative', minHeight: '100%', display: 'flex', flexDirection: 'column', fontSize: 'var(--sf-font-body, 15px)' }}>
      <EvolutionPage
        isActive={realActive}
        requestedProposalId={props.requestedProposalId ?? null}
        proposalNavSeq={props.proposalNavSeq}
        onProposalNavResult={props.onProposalNavResult}
        onInspectProvenance={(kind, id) => setProvTarget({ kind, id })}
      />
      <ProvenanceDrawer
        target={provTarget}
        onNavigate={(kind, id) => setProvTarget({ kind, id })}
        onClose={() => setProvTarget(null)}
      />
    </div>
  );
}

interface LayerItem { id?: string; capabilityId?: string; key?: string }

export function FiveShellSettingsPage(props: {
  isActive: boolean;
  onOpenSelfHome?: () => void;
  themeMode?: ThemeMode;
  onThemeModeChange?: (mode: ThemeMode) => void;
  /** S01 壳层设置深链：分区与页内锚点（右栏设置域消费；此处只做类型与透传声明）。 */
  requestedSection?: string | null;
  requestedAnchor?: string | null;
  /** 壳层递增序号：同一分区/锚点连续派发时也保证下游 effect 能识别为新意图。 */
  navSeq?: number;
}): ReactNode {
  const ctxTab = useContext(ShellActiveTabContext);
  const realIsActive = ctxTab === null ? props.isActive : ctxTab === 'settings';
  const [health, setHealth] = useState<HealthDto | null>(null);
  const [doctor, setDoctor] = useState<DoctorDto | null>(null);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const appearance = useAppearance();
  const [localThemeMode, setLocalThemeMode] = useState<ThemeMode>('auto');
  const themeMode = props.themeMode ?? appearance?.mode ?? localThemeMode;
  // O-4：三者都调用，绝不短路——本地兜底、内壳 Appearance、外层 App 单源同时更新。
  const onThemeModeChange = (mode: ThemeMode) => {
    setLocalThemeMode(mode);
    appearance?.setMode(mode);
    props.onThemeModeChange?.(mode);
  };
  const [verifyingChain, setVerifyingChain] = useState(false);
  const [requestedGroup, setRequestedGroup] = useState<SettingsGroupId | null>(null);
  const [manageSelfOpen, setManageSelfOpen] = useState(false);

  const [authBusy, setAuthBusy] = useState(false);
  const [authNote, setAuthNote] = useState('');
  const [authError, setAuthError] = useState('');

  const loadCore = useCallback(async () => {
    const h = await fetchSuperfish<HealthDto>('/health');
    if (h.ok) setHealth(h.data);
    const d = await fetchSuperfish<DoctorDto>('/doctor?verifyChain=0&fast=1');
    if (d.ok) { setDoctor(d.data); setDoctorError(null); }
    else setDoctorError(d.message);
  }, []);

  useEffect(() => {
    if (realIsActive) void loadCore();
  }, [realIsActive, loadCore]);

  const runVerify = async () => {
    if (verifyingChain) return;
    setVerifyingChain(true); setDoctorError(null);
    try {
      const r = await fetchSuperfish<DoctorDto>('/doctor?verifyChain=1');
      if (r.ok) setDoctor(r.data);
      else setDoctorError(r.message);
    } finally {
      setVerifyingChain(false);
    }
  };

  const runCapabilityBatch = async (enable: boolean) => {
    if (authBusy) return;
    setAuthBusy(true); setAuthNote(''); setAuthError('');
    try {
      const res = await fetch('/superfish/api/w3/storage/capabilities/layers');
      const j = await res.json();
      if (!res.ok || j?.ok !== true) throw new Error(j?.error?.message || `读取能力清单失败（HTTP ${res.status}）`);
      const layers = j.data?.layers ?? {};
      const layerKeys = enable ? ['L0', 'L1'] : ['L0'];
      const ids: string[] = [];
      for (const lk of layerKeys) {
        const items: LayerItem[] = Array.isArray(layers[lk]?.items) ? layers[lk].items : [];
        for (const it of items) {
          const id = String(it?.id ?? it?.capabilityId ?? it?.key ?? '').trim();
          if (id) ids.push(id);
        }
      }
      if (!ids.length) throw new Error('当前未读取到可切换的能力条目（或全部属于不可直接切换层级），未做任何修改');
      const br = await fetch('/superfish/api/w3/storage/capabilities/batch-toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capabilityIds: ids, enabled: enable }),
      });
      const bj = await br.json();
      if (!br.ok || bj?.ok !== true) throw new Error(bj?.error?.message || `批量授权失败（HTTP ${br.status}）`);
      const d = bj.data ?? {};
      setAuthNote(
        enable
          ? `成功开启 ${d.updated ?? 0}/${d.total ?? ids.length} 项 L0/L1 能力${Array.isArray(d.failed) && d.failed.length ? `（${d.failed.length} 项未能切换已保留原状态）` : ''}。`
          : `已关闭 ${d.updated ?? 0}/${d.total ?? ids.length} 项 L0 快速开关。`,
      );
    } catch (e) {
      setAuthError(e instanceof Error && e.message ? e.message : '能力授权操作失败，请稍后重试');
    } finally {
      setAuthBusy(false);
    }
  };

  return (
    <>
    <SettingsPage
      companion={<section className="sf-self-config" aria-label="本体与能力授权收纳" style={{ background: 'var(--sf-surface)', color: 'var(--sf-ink)' }}>
          <div className="sf-self-station" style={{backgroundImage: `url(${seascapeAtlas})`}} aria-hidden="true"/>
          <section data-setting-anchor="self-wake" aria-label="与超级肥鱼对话">
            <h3>与超级肥鱼对话</h3>
            <p>在任何页面点击左上角的 SuperFish 标志，都可以找到她。</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {props.onOpenSelfHome && <SfButton variant="primary" onClick={props.onOpenSelfHome}>唤醒超级肥鱼</SfButton>}
              <SfButton variant="secondary" onClick={() => setManageSelfOpen(true)}>管理她</SfButton>
            </div>
          </section>
          <section data-setting-anchor="self-batch-auth" aria-label="批量授权">
            <h3>批量授权</h3>
            <p>开启全部只读（L0）与可撤销的本地写入（L1）能力开关。具体操作仍受权限策略约束，外发和高风险操作保留原审批规则。</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <SfButton variant="secondary" loading={authBusy} onClick={() => void runCapabilityBatch(true)}>
                一键全能力授权（L0 / L1）
              </SfButton>
              <SfButton variant="secondary" disabled={authBusy} onClick={() => void runCapabilityBatch(false)}>仅关闭全部只读开关（L0）</SfButton>
            </div>
            {authNote && <p role="status">{authNote}</p>}
            {authError && <p role="alert">{authError}</p>}
          </section>
          <section data-setting-anchor="self-more" aria-label="更多设置">
            <h3>更多设置</h3>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <SfButton variant="secondary" onClick={() => setRequestedGroup('storage' as SettingsGroupId)}>存储与语料</SfButton>
            </div>
          </section>
        </section>}
      isActive={realIsActive}
        requestedGroup={requestedGroup}
        onRequestedGroupHandled={() => setRequestedGroup(null)}
        requestedSection={props.requestedSection ?? null}
        requestedAnchor={props.requestedAnchor ?? null}
        navSeq={props.navSeq}
        health={health}
        doctor={doctor}
        doctorError={doctorError}
        themeMode={themeMode}
        onThemeModeChange={onThemeModeChange}
        verifyingChain={verifyingChain}
        onVerifyChain={() => void runVerify()}
      />
    {manageSelfOpen && (
      <ManageSelfModal open onClose={() => setManageSelfOpen(false)} apiBase="/superfish/api/v3" />
    )}
    </>
  );
}
