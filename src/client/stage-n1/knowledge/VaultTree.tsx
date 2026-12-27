import type { N1KnowledgeTree, N1KnowledgeTreeNode } from '../../../shared/stage-n1-contracts.ts';
import { ReadState } from './ui.tsx';

export type VaultCategory = 'all' | 'vault' | 'feishu' | 'memory' | 'function';
export type VaultFilter = { category: VaultCategory; scopeKind: string; status: string; tag: string };
export const emptyVaultFilter: VaultFilter = { category: 'all', scopeKind: '', status: '', tag: '' };

export const vaultCategories: readonly [VaultCategory, string][] = [
  ['all', '全部'], ['vault', '知识库'], ['feishu', '飞书'], ['memory', '记忆'], ['function', '职能'],
];

const scopeLabel = (v: string) => ({ bot: '伙伴自身', project: '项目', role: '项目旧称', session: '单会话' } as Record<string, string>)[v] ?? v;
const statusLabel = (v: string) => ({ active: '使用中/生效', archived: '已归档' } as Record<string, string>)[v] ?? v;

type Props = {
  tree?: N1KnowledgeTree;
  failed: boolean;
  retry: () => void;
  filter: VaultFilter;
  onFilter: (next: VaultFilter) => void;
  directory: string;
  onDirectory: (path: string) => void;
  expanded: Set<string>;
  onToggle: (path: string) => void;
  onCreateDoc: () => void;
  onCreateMemory: () => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
};

type BranchProps = {
  nodes: N1KnowledgeTreeNode[];
  directory: string;
  onDirectory: (path: string) => void;
  expanded: Set<string>;
  onToggle: (path: string) => void;
};

function Branch({ nodes, directory, onDirectory, expanded, onToggle }: BranchProps) {
  return <ul className="n1k-vtree">
    {nodes.map(node => {
      const hasChildren = node.children.length > 0;
      const open = expanded.has(node.path);
      return <li key={node.path}>
        <div className="n1k-trow">
          {hasChildren
            ? <button type="button" className="n1k-twist" aria-label={`${open ? '收起' : '展开'} ${node.name}`}
                aria-expanded={open} onClick={() => onToggle(node.path)}>{open ? '▾' : '▸'}</button>
            : <span className="n1k-twist" aria-hidden="true" />}
          <button type="button" className="n1k-tname" aria-pressed={directory === node.path}
            data-tree-path={node.path} onClick={() => onDirectory(node.path)}>
            <span className="n1k-cut">{node.name}</span><span className="n1k-tcount">{node.docCount}</span>
          </button>
        </div>
        {hasChildren && open && <div className="n1k-tchildren">
          <Branch nodes={node.children} directory={directory} onDirectory={onDirectory} expanded={expanded} onToggle={onToggle} />
        </div>}
      </li>;
    })}
  </ul>;
}

export function VaultTree(props: Props) {
  const { tree, failed, retry, filter, onFilter, directory, onDirectory, expanded, onToggle, onCreateDoc, onCreateMemory, onExpandAll, onCollapseAll } = props;
  const scopeOptions = Array.from(new Set([...(tree?.scopeKinds ?? []), ...(filter.scopeKind ? [filter.scopeKind] : [])]));
  const statusOptions = Array.from(new Set([...(tree?.statuses ?? []), ...(filter.status ? [filter.status] : [])]));
  const tagOptions = Array.from(new Set([...(tree?.tags ?? []), ...(filter.tag ? [filter.tag] : [])]));
  return <aside className="n1k-vault" aria-label="知识目录">
    <div className="n1k-vault-head">
      <div className="n1k-vault-actions">
        <button type="button" onClick={onCreateDoc}>新建文档</button>
        <button type="button" onClick={onCreateMemory}>新建记忆</button>
      </div>
      <div className="n1k-treeactions">
        <button type="button" onClick={onExpandAll}>展开全部</button>
        <button type="button" onClick={onCollapseAll}>收起全部</button>
      </div>
      <div className="n1k-vcats" role="group" aria-label="内容分类">
        {vaultCategories.map(([value, label]) => <button type="button" key={value} aria-pressed={filter.category === value}
          onClick={() => onFilter({ ...filter, category: value })}>{label}{tree ? ` ${tree.stats[value] ?? 0}` : ''}</button>)}
      </div>
      <div className="n1k-vfilters">
        <label>作用域<select aria-label="作用域筛选" value={filter.scopeKind}
          onChange={e => onFilter({ ...filter, scopeKind: e.target.value })}>
          <option value="">全部作用域</option>
          {scopeOptions.map(v => <option key={v} value={v}>{scopeLabel(v)}</option>)}
        </select></label>
        <label>状态<select aria-label="状态筛选" value={filter.status}
          onChange={e => onFilter({ ...filter, status: e.target.value })}>
          <option value="">全部状态</option>
          {statusOptions.map(v => <option key={v} value={v}>{statusLabel(v)}</option>)}
        </select></label>
        <label>标签<select aria-label="标签筛选" value={filter.tag}
          onChange={e => onFilter({ ...filter, tag: e.target.value })}>
          <option value="">全部标签</option>
          {tagOptions.map(v => <option key={v} value={v}>{v}</option>)}
        </select></label>
      </div>
    </div>
    <div className="n1k-vault-scroll">
      <button type="button" className="n1k-vroot" aria-pressed={directory === ''} onClick={() => onDirectory('')}>全部目录</button>
      {tree ? <Branch nodes={tree.nodes} directory={directory} onDirectory={onDirectory} expanded={expanded} onToggle={onToggle} />
        : <ReadState label="知识目录" failed={failed} retry={retry} />}
    </div>
  </aside>;
}
