import { useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { ShellActiveTabContext } from './index.tsx';
import { EvolutionPage } from '../../pages/EvolutionPage.tsx';
import { SettingsPage, type SettingsGroupId } from '../../pages/SettingsPage.tsx';
import { ProvenanceDrawer } from '../../components/ProvenanceDrawer.tsx';
import { fetchSuperfish, type DoctorDto, type HealthDto } from '../../api.ts';

type ThemeMode = 'auto' | 'light' | 'dark';

const cardBtnStyle = {
  fontSize: 15,
  minHeight: 36,
  padding: '6px 12px',
  borderRadius: 8,
  border: '1px solid var(--sf-border, #d8dee9)',
  background: 'var(--sf-surface-subtle, var(--sf-bg, #f4f5ef))',
  color: 'var(--sf-ink, #162e38)',
  cursor: 'pointer',
} as const;

export function FiveShellEvolutionPage(props: { isActive: boolean }): ReactNode {
  const ctxTab = useContext(ShellActiveTabContext);
  const realActive = ctxTab === null ? props.isActive : ctxTab === 'evolution';
  const [provTarget, setProvTarget] = useState<{ kind: string; id: string } | null>(null);
  return (
    <div style={{ position: 'relative', minHeight: '100%', fontSize: 15 }}>
      <EvolutionPage
        isActive={realActive}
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
  onOpenClassic?: () => void;
  themeMode?: ThemeMode;
  onThemeModeChange?: (mode: ThemeMode) => void;
}): ReactNode {
  const ctxTab = useContext(ShellActiveTabContext);
  const realIsActive = ctxTab === null ? props.isActive : ctxTab === 'settings';
  const [health, setHealth] = useState<HealthDto | null>(null);
  const [doctor, setDoctor] = useState<DoctorDto | null>(null);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const [localThemeMode, setLocalThemeMode] = useState<ThemeMode>('auto');
  const themeMode = props.themeMode ?? localThemeMode;
  const onThemeModeChange = props.onThemeModeChange ?? setLocalThemeMode;
  const [verifyingChain, setVerifyingChain] = useState(false);
  const [requestedGroup, setRequestedGroup] = useState<SettingsGroupId | null>(null);

  const [authBusy, setAuthBusy] = useState(false);
  const [authNote, setAuthNote] = useState('');
  const [authError, setAuthError] = useState('');

  const loadCore = useCallback(async () => {
    const h = await fetchSuperfish<HealthDto>('/health');
    if (h.ok) setHealth(h.data);
    const d = await fetchSuperfish<DoctorDto>('/doctor?verifyChain=0&fast=1');
    if (d.ok) setDoctor(d.data);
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
          ? `已完成一键全能力授权：成功开启 ${d.updated ?? 0}/${d.total ?? ids.length} 项 L0/L1 能力${Array.isArray(d.failed) && d.failed.length ? `（${d.failed.length} 项未能切换已保留原状态）` : ''}。`
          : `已撤回批量开启：已关闭 ${d.updated ?? 0}/${d.total ?? ids.length} 项 L0 快速开关。`,
      );
    } catch (e) {
      setAuthError(e instanceof Error && e.message ? e.message : '能力授权操作失败，请稍后重试');
    } finally {
      setAuthBusy(false);
    }
  };

  return (
    <div style={{ padding: 16, fontSize: 15 }}>
      <section aria-label="本体与能力授权收纳" style={{
        marginBottom: 16, padding: 16, borderRadius: 12, border: '1px solid var(--sf-border, #d8dee9)',
        background: 'var(--sf-surface, #ffffff)', color: 'var(--sf-ink, #162e38)', fontSize: 15,
      }}>
        <h2 style={{ fontSize: 18, margin: '0 0 8px', color: 'var(--sf-ink, #162e38)' }}>超级肥鱼本体与能力授权（原主页设置收纳）</h2>
        <p style={{ fontSize: 15, margin: '0 0 12px', color: 'var(--sf-ink-2, #4a5568)' }}>
          本体主页常规入口已暂时搁置（点击左上角 SuperFish 品牌标识可唤醒彩蛋主页）；她的后台与随身球照常工作。
          一键全能力授权仅开启 L0 只读快速开关与 L1 常规能力，外发与人门动作仍按规则需你拍板；可随时点击「撤回批量开启」还原 L0 开关。
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          <button type="button" style={cardBtnStyle} disabled={authBusy} onClick={() => void runCapabilityBatch(true)}>
            {authBusy ? '正在处理…' : '一键全能力授权（开启 L0/L1）'}
          </button>
          <button type="button" style={cardBtnStyle} disabled={authBusy} onClick={() => void runCapabilityBatch(false)}>撤回批量开启（关 L0）</button>
          {props.onOpenSelfHome && <button type="button" style={cardBtnStyle} onClick={props.onOpenSelfHome}>打开本体主页</button>}
          <button type="button" style={cardBtnStyle} onClick={() => setRequestedGroup('storage' as SettingsGroupId)}>存储与语料归档/备份</button>
          {props.onOpenClassic && <button type="button" style={cardBtnStyle} onClick={props.onOpenClassic}>经典高级设置面板</button>}
        </div>
        {authNote && <p role="status" style={{ fontSize: 15, marginTop: 10, color: 'var(--sf-ok, #0f7350)' }}>{authNote}</p>}
        {authError && <p role="alert" style={{ fontSize: 15, marginTop: 10, color: 'var(--sf-danger, #b42318)' }}>{authError}</p>}
      </section>
      <SettingsPage
        isActive={realIsActive}
        requestedGroup={requestedGroup}
        onRequestedGroupHandled={() => setRequestedGroup(null)}
        health={health}
        doctor={doctor}
        doctorError={doctorError}
        themeMode={themeMode}
        onThemeModeChange={onThemeModeChange}
        verifyingChain={verifyingChain}
        onVerifyChain={() => void runVerify()}
      />
    </div>
  );
}
