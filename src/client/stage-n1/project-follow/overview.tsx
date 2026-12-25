import { useState } from 'react';
import { N1_OUTCOME_STATUS_LABELS, type N1BotOption, type N1OutcomeItem, type N1OutcomeStatus } from '../../../shared/stage-n1-contracts.ts';
import { Avatars, Badge, currentVersion, groupVersions, Icon, SessionChoices, versionName, When, type Workspace } from './common.tsx';
import { Thumbnail } from './preview.tsx';

export function RequirementForm({ workspace, item, cancel, saved }: {
  workspace: Workspace; item?: N1OutcomeItem; cancel: () => void; saved: (item: N1OutcomeItem) => void;
}) {
  const { client, data: { project, sessions }, busy, run } = workspace;
  const [name, setName] = useState(item?.name ?? '');
  const [spec, setSpec] = useState(item?.spec ?? '');
  const [team, setTeam] = useState(item?.teamSessionUids ?? []);
  const assigned = team.filter(id => sessions.some(s => s.sessionUid === id));
  return <form className="pf-stack pf-requirement" aria-label={item ? '编辑需求' : '提出成果需求'} onSubmit={e => {
    e.preventDefault();
    const input = { name: name.trim(), spec: spec.trim(), teamSessionUids: assigned };
    run(async () => saved(item ? await client.updateOutcomeRequirement(item.id, input) : await client.createOutcome(project.id, input)));
  }}>
    <label>成果名称<input autoFocus value={name} disabled={busy} required onChange={e => setName(e.target.value)} placeholder="希望收到什么？" /></label>
    <label>交付要求与验收约定<textarea value={spec} rows={3} disabled={busy} onChange={e => setSpec(e.target.value)} placeholder="格式、用途，或你特别在意的细节" /></label>
    <SessionChoices label="负责会话" sessions={sessions} selected={assigned} change={setTeam} disabled={busy}
      empty={<p className="pf-hint">暂无绑定会话，可以先保存需求。</p>} />
    {!item && assigned.length > 0 && <p className="pf-hint">创建时会将需求推给选中的 {assigned.length} 个会话。</p>}
    <div className="pf-row"><button className="pf-primary" disabled={busy || !name.trim()}>{item ? '保存需求' : '创建需求'}</button>
      <button type="button" disabled={busy} onClick={cancel}>取消</button></div>
  </form>;
}

const filters = ['all', 'review', 'running', 'blocked', 'pending', 'done'] as const;
export function Overview({ workspace, bots, open, refresh }: {
  workspace: Workspace; bots?: N1BotOption[]; open: (item: N1OutcomeItem) => void; refresh: () => void;
}) {
  const { data: { outcomes, sessions }, patch, busy } = workspace;
  const [filter, setFilter] = useState<N1OutcomeStatus | 'all'>('all');
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const term = search.trim().toLowerCase();
  const rank: Record<N1OutcomeStatus, number> = { review: 0, blocked: 1, running: 2, pending: 3, done: 4 };
  const visible = outcomes.filter(o => (filter === 'all' || o.status === filter)
    && [o.name, o.spec, o.blockReason, ...o.versions.map(v => v.title)].some(s => s?.toLowerCase().includes(term)))
    .sort((a, b) => (filter === 'all' ? rank[a.status] - rank[b.status] : 0));
  function clearFilters() { setFilter('all'); setSearch(''); }
  return <section className="pf-overview" aria-label="项目成果总览台">
    <div className="pf-toolbar">
      <div className="pf-row pf-filters" role="group" aria-label="成果状态">
        {filters.map(status => {
          const count = status === 'all' ? outcomes.length : outcomes.filter(o => o.status === status).length;
          const text = status === 'all' ? '全部' : N1_OUTCOME_STATUS_LABELS[status];
          return <button key={status} aria-label={`${text} ${count}`} aria-pressed={filter === status} onClick={() => setFilter(status)}>
            {text}<span className={status === 'review' && count > 0 ? 'pf-attention' : 'pf-count'}>{count}</span>
          </button>;
        })}
      </div>
      <div className="pf-row pf-actions">
        <label className="pf-search"><Icon name="search" /><input type="search" aria-label="搜索成果" placeholder="搜索成果" value={search} onChange={e => setSearch(e.target.value)} /></label>
        <button className="pf-quiet" aria-label="刷新成果" title="刷新成果" disabled={busy} onClick={refresh}><Icon name="refresh" /></button>
        <button className="pf-primary" aria-expanded={creating} disabled={busy} onClick={() => setCreating(!creating)}><Icon name="plus" />提出成果需求</button>
      </div>
    </div>
    <div className="pf-scroll">
      {creating && <RequirementForm workspace={workspace} cancel={() => setCreating(false)} saved={result => {
        patch({ outcomes: [result, ...outcomes] }); setCreating(false); clearFilters();
      }} />}
      {!visible.length && !creating && <div className="pf-empty"><Icon name={outcomes.length ? 'search' : 'wait'} size={32} />
        {outcomes.length ? <><strong>没有符合条件的成果</strong><button onClick={clearFilters}>清除筛选</button></>
          : <><strong>还没有成果需求</strong><span>点「提出成果需求」，写下想收到的作品。</span></>}
      </div>}
      <div className="pf-grid" data-dense={visible.length > 6}>{visible.map(o => {
        const current = currentVersion(o);
        const groups = groupVersions(o.versions);
        const count = current ? groups.find(g => g.includes(current))!.length : 0;
        const team = sessions.filter(s => o.teamSessionUids.includes(s.sessionUid));
        return <button className="pf-card" key={o.id} aria-label={`跟进 ${o.name} · ${N1_OUTCOME_STATUS_LABELS[o.status]}`} disabled={busy} onClick={() => open(o)}>
          <Thumbnail key={current?.id} version={current} />
          {!current && o.progressNote ? <span className="pf-progress-banner" title={o.progressNote}>进展（非交付）：{o.progressNote}</span> : null}
          <span className="pf-card-body">
            <span className="pf-row"><strong className="pf-clip pf-grow" title={o.name}>{o.name}</strong><Badge status={o.status} /></span>
            {o.status === 'blocked' && o.blockReason && <span className="pf-clip pf-reason" title={o.blockReason}>{o.blockReason}</span>}
            <span className="pf-meta">
              <Avatars team={team} bots={bots} />
              <span className="pf-clip pf-grow">{current ? versionName(groups, current) + (count > 1 ? ` · 共${count}案` : '') : o.progressNote ? '已有进展 · 非正式交付' : team.length ? `${team.length} 个负责会话` : '未指定会话'}</span>
              <When date={o.updatedAt} />
            </span>
          </span>
        </button>;
      })}</div>
    </div>
  </section>;
}
