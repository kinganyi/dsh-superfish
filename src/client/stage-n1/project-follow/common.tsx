import { Diver } from '../../pages/bots/Mariners.tsx';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { SfLoading } from '../../components/SfLoading.tsx';
import { userFacingFailure } from '../../utils/errorText.ts';
import {
  N1_OUTCOME_STATUS_LABELS,
  type N1BotOption, type N1OutcomeItem, type N1OutcomeStatus, type N1OutcomeVersion, type N1RoleKey,
  type N1ProjectDetail, type N1ProjectSettings, type N1SessionBinding, type StageN1ProjectApiClient,
} from '../../../shared/stage-n1-contracts.ts';

/**
 * m6 · 现场前台岗位大白话：底层枚举保持 pm / leader / worker 不变，界面只用
 * 「项目经理 / 负责人 / 执行成员」三选一。
 */
export const FIELD_ROLE_TEXT: Readonly<Record<N1RoleKey, string>> = Object.freeze({
  pm: '项目经理',
  leader: '负责人',
  worker: '执行成员',
});

export function fieldRoleText(roleKey: N1RoleKey | null | undefined, fallback?: string | null): string {
  if (roleKey && FIELD_ROLE_TEXT[roleKey]) return FIELD_ROLE_TEXT[roleKey];
  const text = typeof fallback === 'string' ? fallback.trim() : '';
  return text ? text : '执行成员';
}

export interface ProjectData {
  project: N1ProjectDetail;
  sessions: N1SessionBinding[];
  settings: N1ProjectSettings;
  outcomes: N1OutcomeItem[];
}

export interface Workspace {
  client: StageN1ProjectApiClient;
  data: ProjectData;
  patch: (next: Partial<ProjectData>) => void;
  busy: boolean;
  run: (work: () => Promise<void>) => void;
  openSession?: (hostSessionId: string) => void;
  /** W3: open the artifact review dialog for one delivery/version (8+2 preview + annotations). */
  openArtifactReview?: (deliveryId?: string) => void;
  /** E3: leave the project panel and open the one-step session creator (index.tsx wires this). */
  openQuickCreate?: () => void;
  /** PM O-7: mount point inside SfDialog footer for portaling stateful panel actions. */
  footerMount?: HTMLDivElement | null;
  /** PM O-7: close hosting panel dialog from footer cancel button. */
  closeDialog?: () => void;
}

export interface UseLoadOptions {
  readonly presentation?: 'inline' | 'stage';
}

/** Load on mount within the keyed project/drawer. Ignore results after unmount or retry. */
export function useLoad<T>(load: () => Promise<T>, subject: string, options?: UseLoadOptions) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    let current = true;
    Promise.resolve().then(() => latest.current()).then(
      result => { if (current) setValue(result); },
      reason => { if (current) setError(userFacingFailure(reason, `${subject}加载失败`)); },
    );
    return () => { current = false; };
  }, [subject, attempt]);
  const onStage = options?.presentation === 'stage';
  const pending = error
    ? (onStage
      ? <div className="pf-stage-loading pf-stage-error" data-testid="pf-stage-error"><div className="pf-stage-error-card" role="alert"><p>{error}</p><button type="button" className="sf-btn sf-btn-primary" onClick={() => { setError(''); setAttempt(a => a + 1); }}>重试</button></div></div>
      : <div className="pf-alert" role="alert">{error}<button onClick={() => { setError(''); setAttempt(a => a + 1); }}>重试</button></div>)
    : (onStage
      ? <div className="pf-stage-loading" data-testid="pf-stage-loading"><SfLoading variant="block" label={`正在读取${subject}…`} /></div>
      : <p className="pf-hint"><SfLoading variant="inline" label={`正在读取${subject}…`} /></p>);
  return { value, setValue, pending };
}

/** Serialize writes. Never replay an ambiguous delivery automatically. */
export function useCommand() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try { await work(); }
    catch (reason) { setError(userFacingFailure(reason, '未能确认操作结果，请核对后重试')); }
    finally { setBusy(false); lock.current = false; }
  }
  const alert = error && <div className="pf-alert" role="alert">{error}<button onClick={() => setError('')}>知道了</button></div>;
  return { busy, run, alert };
}

const paths = {
  pencil: 'M15 5l4 4M4 20l5-1L21 7l-4-4L5 15z',
  back: 'M20 12H4m7-7-7 7 7 7',
  down: 'M6 9l6 6 6-6',
  close: 'M6 6l12 12M6 18 18 6',
  plus: 'M5 12h14M12 5v14',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
  play: 'M6 4l13 8-13 8z',
  wait: 'M3 14h5l2 3h4l2-3h5M3 14l4-9h10l4 9v6H3z',
  audio: 'M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4',
  file: 'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4',
  link: 'M10 6H4v14h14v-6M14 4h6v6M20 4 9 15',
  zoom: 'M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0ZM15 15l6 6M7 10h6m-3-3v6',
  goal: 'M5 21V3m0 2c6-5 8 4 15-1v10c-7 5-9-4-15 1',
  folder: 'M3 5h7l2 2h9v12H3zM3 10h18',
  settings: 'M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z',
  refresh: 'M20 5v6h-6M4 19v-6h6M20 11a8 8 0 0 0-15-3m-1 5a8 8 0 0 0 15 3',
  compare: 'M3 5h7v14H3zM14 5h7v14h-7z',
  send: 'M3 4l18 8-18 8 3-8zM6 12h15',
};
export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

export function Badge({ status }: { status: N1OutcomeStatus }) {
  return <span className={`pf-badge pf-${status}`}>{N1_OUTCOME_STATUS_LABELS[status]}</span>;
}

export function When({ date }: { date: string }) {
  const time = new Date(date);
  return <time dateTime={date} title={date}>{Number.isNaN(time.getTime()) ? date : time.toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })}</time>;
}

export function sessionLabel(s: N1SessionBinding) {
  return [s.botName, s.name].filter(Boolean).join(' · ');
}

export function Avatars({ team, bots }: { team: N1SessionBinding[]; bots?: N1BotOption[] }) {
  if (!team.length) return null;
  return <span className="pf-avatars" aria-hidden="true" title={team.map(sessionLabel).join('、')}>
    {team.slice(0, 3).map(s => {
      const url = bots?.find(b => b.botId === s.botId)?.avatarUrl;
      return <span key={s.sessionUid} className="pf-avatar">{s.botId ? <Diver bot={{botId:s.botId, name:s.botName || s.name}} size={32}/> : Array.from(s.name)[0]}
        {url && mediaUrl(url) && <img alt="" src={url} onError={e => { e.currentTarget.hidden = true; }} />}
      </span>;
    })}{team.length > 3 && <span className="pf-more">+{team.length - 3}</span>}
  </span>;
}

export function SessionChoices({ sessions, selected, change, label, empty, disabled }: {
  sessions: N1SessionBinding[]; selected: string[]; change: (ids: string[]) => void;
  label: string; empty: ReactNode; disabled: boolean;
}) {
  const all = sessions.length > 0 && sessions.every(s => selected.includes(s.sessionUid));
  return <fieldset className="pf-choices" disabled={disabled}>
    <legend>{label}</legend>
    {sessions.length ? <div className="pf-row">
      {sessions.map(s => <label key={s.sessionUid} className="pf-choice">
        <input type="checkbox" checked={selected.includes(s.sessionUid)} onChange={e => change(e.target.checked
          ? [...selected, s.sessionUid] : selected.filter(id => id !== s.sessionUid))} />
        <Avatars team={[s]}/><span>{sessionLabel(s)} · {fieldRoleText(s.roleKey, s.roleTitle)}</span>
      </label>)}
      <button type="button" className="pf-quiet" onClick={() => change(all ? [] : sessions.map(s => s.sessionUid))}>{all ? '清空' : '全选'}</button>
    </div> : empty}
  </fieldset>;
}

/** Only real web links are navigable. A local path is not a URL on the panel server. */
export function webUrl(uri: string) {
  if (!/^(https?:\/\/|\/(?![\/\\]))/i.test(uri)) return undefined;
  try {
    const url = new URL(uri, document.baseURI);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return uri;
  } catch { /* Represent a malformed address as text. */ }
}
export function mediaUrl(uri: string) {
  if (/^(blob:|data:(image|video|audio)\/[\w.+-]+;base64,)/i.test(uri)) return uri;
  if (/^([A-Za-z]:[\\/]|\\\\)/.test(uri.trim())) return `/superfish/api/n1/file?path=${encodeURIComponent(uri.trim())}`;
  return webUrl(uri);
}

export function groupVersions(versions: N1OutcomeVersion[]) {
  const groups = new Map<string, N1OutcomeVersion[]>();
  for (const v of versions) {
    if (!groups.has(v.groupId)) groups.set(v.groupId, []);
    groups.get(v.groupId)!.push(v);
  }
  return Array.from(groups.values());
}

export function currentVersion(item: N1OutcomeItem) {
  const accepted = item.status === 'done' ? item.events.findLast(e => e.kind === 'accept')?.deliveryId : null;
  return item.versions.find(v => v.id === accepted) ?? item.versions.at(-1);
}

export function planName(index: number): string {
  return `方案 ${index >= 26 ? index + 1 : String.fromCharCode(65 + index)}`;
}

export function versionName(groups: N1OutcomeVersion[][], version: N1OutcomeVersion) {
  const index = groups.findIndex(g => g[0].groupId === version.groupId);
  const group = groups[index];
  return `第 ${index + 1} 版` + (group.length > 1 ? ` · ${planName(group.indexOf(version))}` : '');
}
