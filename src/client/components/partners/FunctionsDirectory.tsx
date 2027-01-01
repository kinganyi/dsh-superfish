/**
 * FunctionsDirectory — the standalone「全部职能」section.
 *
 * Data comes from the real GET /functions catalogue (details + briefs): all six
 * backend statuses, mounted and unmounted functions alike. Selection is keyed by
 * functionId only — never by a partner filter. Mounting/unmounting is NOT offered
 * here; the owner-partner entry only opens that partner's detail dialog.
 */
import { useMemo, useState, type ReactElement, type ReactNode } from "react";
import { SfButton, SfInput } from "../ui/index.ts";
import {
  BACKEND_FUNCTION_STATUS_LABEL,
  type FunctionDef,
  type PartnerDef,
} from "./model.ts";

export interface FunctionsDirectoryProps {
  readonly functions: readonly FunctionDef[];
  readonly partners: readonly PartnerDef[];
  readonly mountsByPartner?: Readonly<Record<string, readonly string[]>>;
  readonly mountedCountFor: (fn: FunctionDef) => number;
  readonly selectedFunctionId: string;
  readonly onSelectFunction: (functionId: string) => void;
  readonly onOpenOwnerPartner: () => void;
  readonly detail: ReactNode;
}

type StatusFilter = "all" | "published" | "review" | "draft" | "blocked" | "deprecated" | "retired";
type MountFilter = "all" | "mounted" | "unmounted";

const STATUS_FILTERS: readonly { readonly id: StatusFilter; readonly label: string }[] = [
  { id: "all", label: "全部" },
  { id: "published", label: "已发布" },
  { id: "review", label: "审阅中" },
  { id: "draft", label: "草稿" },
  { id: "blocked", label: "已阻塞" },
  { id: "deprecated", label: "已弃用" },
  { id: "retired", label: "已退役" },
];

const MOUNT_FILTERS: readonly { readonly id: MountFilter; readonly label: string }[] = [
  { id: "all", label: "全部挂载" },
  { id: "mounted", label: "已挂载" },
  { id: "unmounted", label: "未挂载" },
];

function backendOf(fn: FunctionDef): string {
  return fn.backendStatus ?? fn.status;
}

function statusLabelOf(fn: FunctionDef): string {
  return BACKEND_FUNCTION_STATUS_LABEL[backendOf(fn)] ?? backendOf(fn);
}

/** Version tags derived from real detail data; never flattens six backend states. */
function versionTags(fn: FunctionDef): readonly string[] {
  const tags: string[] = [];
  if (fn.status === "review" && fn.draftRevisionStatus !== "proposed") tags.push(`审阅中 v${fn.draftVersion}`);
  if (fn.publishedVersion > 0) tags.push(`线上 v${fn.publishedVersion}`);
  if (fn.draftRevisionStatus === "proposed") tags.push(`审阅中 v${fn.draftVersion}`);
  else if (fn.draftRevisionStatus === "draft") tags.push(`草稿 v${fn.draftVersion}`);
  else if (fn.publishedVersion === 0 && fn.status !== "review") tags.push(`草稿 v${fn.draftVersion}`);
  return [...new Set(tags)];
}

export function FunctionsDirectory(props: FunctionsDirectoryProps): ReactElement {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [mountFilter, setMountFilter] = useState<MountFilter>("all");

  const counts = useMemo(() => {
    const byStatus: Record<string, number> = { all: props.functions.length };
    let mounted = 0;
    for (const fn of props.functions) {
      const key = backendOf(fn);
      byStatus[key] = (byStatus[key] ?? 0) + 1;
      if (props.mountedCountFor(fn) > 0) mounted += 1;
    }
    return { byStatus, mounted, unmounted: props.functions.length - mounted };
  }, [props.functions, props.mountedCountFor]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return props.functions.filter((fn) => {
      if (statusFilter !== "all" && backendOf(fn) !== statusFilter) return false;
      const mounted = props.mountedCountFor(fn) > 0;
      if (mountFilter === "mounted" && !mounted) return false;
      if (mountFilter === "unmounted" && mounted) return false;
      if (!q) return true;
      return (
        fn.name.toLowerCase().includes(q)
        || (fn.summary ?? "").toLowerCase().includes(q)
        || (fn.slug ?? "").toLowerCase().includes(q)
        || fn.id.toLowerCase().includes(q)
      );
    });
  }, [props.functions, props.mountedCountFor, query, statusFilter, mountFilter]);

  const selected = props.selectedFunctionId
    ? props.functions.find((fn) => fn.id === props.selectedFunctionId) ?? null
    : null;

  const selectedMountedPartners = useMemo(() => {
    if (!selected) return [] as PartnerDef[];
    if (!props.mountsByPartner) return [] as PartnerDef[];
    return props.partners.filter((p) => props.mountsByPartner?.[p.id]?.includes(selected.id));
  }, [props.mountsByPartner, props.partners, selected]);

  const activeFilter = query.trim() !== "" || statusFilter !== "all" || mountFilter !== "all";

  return (
    <div className="sfp-dir" data-testid="lens-functions-view">
      <aside className="sfp-dir-list sfp-panel" aria-label="全部职能目录">
        <div className="sfp-dir-list-head">
          <SfInput
            className="sfp-dir-search"
            data-testid="fn-search-input"
            aria-label="搜索职能"
            placeholder="搜索名称、说明或标识"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="sfp-dir-chips" role="group" aria-label="按职能状态筛选">
            {STATUS_FILTERS.map((item) => (
              <button
                key={item.id}
                type="button"
                className="sfp-dir-chip"
                data-active={statusFilter === item.id ? "true" : "false"}
                aria-pressed={statusFilter === item.id}
                data-testid={`dir-status-${item.id}`}
                onClick={() => setStatusFilter(item.id)}
              >
                {item.label}
                <span className="sfp-chip-count">{item.id === "all" ? counts.byStatus.all ?? 0 : counts.byStatus[item.id] ?? 0}</span>
              </button>
            ))}
          </div>
          <div className="sfp-dir-chips" role="group" aria-label="按挂载状态筛选">
            {MOUNT_FILTERS.map((item) => (
              <button
                key={item.id}
                type="button"
                className="sfp-dir-chip"
                data-active={mountFilter === item.id ? "true" : "false"}
                aria-pressed={mountFilter === item.id}
                data-testid={`dir-mount-${item.id}`}
                onClick={() => setMountFilter(item.id)}
              >
                {item.label}
                <span className="sfp-chip-count">
                  {item.id === "all" ? props.functions.length : item.id === "mounted" ? counts.mounted : counts.unmounted}
                </span>
              </button>
            ))}
          </div>
        </div>
        <div className="sfp-dir-rows" role="list" aria-label="职能列表">
          {filtered.map((fn) => {
            const mountedCount = props.mountedCountFor(fn);
            const active = fn.id === props.selectedFunctionId;
            return (
              <div key={fn.id} role="listitem">
                <button
                  type="button"
                  className="sfp-dir-row"
                  data-active={active ? "true" : "false"}
                  aria-current={active ? "true" : undefined}
                  data-testid={`function-row-${fn.id}`}
                  data-status={backendOf(fn)}
                  onClick={() => props.onSelectFunction(fn.id)}
                >
                  <span className="sfp-dir-row-head">
                    <span className="sfp-dir-row-name">{fn.name}</span>
                    <span className="sfp-dir-badge" data-status={backendOf(fn)}>
                      {statusLabelOf(fn)}
                    </span>
                  </span>
                  <span className="sfp-dir-row-meta">
                    {versionTags(fn).map((tag) => (
                      <span key={tag} className="sfp-dir-tag">
                        {tag}
                      </span>
                    ))}
                    <span className="sfp-dir-tag" data-mount={mountedCount > 0 ? "mounted" : "unmounted"}>
                      {mountedCount > 0 ? `挂载于 ${mountedCount} 位伙伴` : "未挂载"}
                    </span>
                  </span>
                  {fn.summary ? <span className="sfp-dir-row-summary">{fn.summary}</span> : null}
                </button>
              </div>
            );
          })}
          {filtered.length === 0 ? (
            <div className="sfp-empty sfp-empty-compact" data-testid="functions-dir-empty">
              <span>{props.functions.length === 0 ? "还没有任何职能。可在伙伴详情中新建或导入。" : "没有符合条件的职能。"}</span>
              {activeFilter ? (
                <SfButton
                  size="sm"
                  variant="secondary"
                  data-testid="functions-clear-filters"
                  onClick={() => {
                    setQuery("");
                    setStatusFilter("all");
                    setMountFilter("all");
                  }}
                >
                  清除筛选
                </SfButton>
              ) : null}
            </div>
          ) : null}
        </div>
      </aside>

      <section className="sfp-dir-main sfp-panel" aria-label="职能详情与处理">
        {selected ? (
          <div className="sfp-dir-detail-head">
            <div className="sfp-dir-detail-title-row">
              <h2 className="sfp-dir-detail-title">{selected.name}</h2>
              <span className="sfp-dir-badge" data-status={backendOf(selected)} data-testid="function-detail-status">
                {statusLabelOf(selected)}
              </span>
              {selected.level ? <span className="sfp-dir-tag">{selected.level}</span> : null}
            </div>
            {selected.summary ? <p className="sfp-dir-detail-summary">{selected.summary}</p> : null}
            <div className="sfp-dir-detail-mounts">
              <span className="sfp-dir-detail-mounts-label">挂载</span>
              {selectedMountedPartners.length > 0 ? (
                selectedMountedPartners.map((p) => (
                  <span key={p.id} className="sfp-dir-tag" data-mount="mounted">
                    {p.name}
                  </span>
                ))
              ) : props.mountedCountFor(selected) > 0 ? (
                <span className="sfp-dir-tag" data-mount="mounted">
                  挂载于 {props.mountedCountFor(selected)} 位伙伴
                </span>
              ) : (
                <span className="sfp-dir-tag" data-mount="unmounted">
                  未挂载
                </span>
              )}
              <SfButton
                size="sm"
                variant="ghost"
                className="sfp-dir-mount-link"
                data-testid="fn-manage-mount-btn"
                onClick={props.onOpenOwnerPartner}
              >
                去伙伴详情管理挂载
              </SfButton>
            </div>
          </div>
        ) : null}
        <div className="sfp-dir-detail">{props.detail}</div>
      </section>
    </div>
  );
}
