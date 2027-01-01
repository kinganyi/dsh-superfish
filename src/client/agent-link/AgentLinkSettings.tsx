/**
 * Settings → 设备与 Agent → 智能体接续 discovery.
 *
 * Opening this section only GETs existing discovery state. `POST /probe` is sent only by the
 * explicit probe / location-validation buttons, always for deviceId "local". Probe results are
 * evidence only; they never save a binding and are never presented as authorization.
 *
 * A corrected location is reported as saved only after the returned catalog proves the submitted
 * candidate: exactly one entry for the selected app exists, is confirmed installed, carries a
 * complete verified scope for that app on the local device, and echoes the actual submitted
 * program/data path (same path, normalized only for case and slash style). An HTTP success alone
 * is never enough; on any unproven, contradictory or mismatched result the typed inputs stay and
 * only the reason is shown. Stale responses never overwrite a newer catalog or clear inputs.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  LINK_APP_DEFINITIONS,
  LINK_EVIDENCE_LABEL,
  LINK_EVIDENCE_REASON,
  LINK_LOCAL_DEVICE,
  LINK_TIER_LABEL,
  LINK_TIER_ORDER,
  buildLinkAppGroups,
  getLinkCatalog,
  linkAccountAssurance,
  linkCapabilityNotes,
  linkRecommended,
  linkTierEvidence,
  probeLinkDevice,
  shortLinkPath,
  type LinkApp,
  type LinkCatalog,
  type LinkEntry,
  type LinkScope,
} from "./api.ts";

const AGENT_LINK_SETTINGS_CSS = `
.sfals-root { display:flex; flex-direction:column; gap:16px; min-width:0; font-size:15px; }
.sfals-root .sfals-subblock { border-top:1px solid var(--sf-border); padding-top:8px; display:flex; flex-direction:column; gap:6px; min-width:0; }
.sfals-root .sfals-subblock:first-of-type { border-top:0; padding-top:0; }
.sfals-root .sfals-kicker { color:var(--sf-ink); font-weight:600; }
.sfals-root .sfals-tiers li { overflow-wrap:anywhere; }
.sfals-root .sfals-tier-name { font-weight:600; }
.sfals-root .sfals-field { display:flex; flex-direction:column; gap:4px; min-width:0; color:var(--sf-ink-2); }
.sfals-root .sfals-field .w3s-input { width:100%; }
.sfals-root .sfals-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(220px, 100%), 1fr)); gap:10px; }
.sfals-root .w3s-card { min-width:0; }
`;

export interface AgentLinkSettingsProps {
  readonly isActive?: boolean;
}

function topLevelAppLabel(app: LinkApp, fallback: string): string {
  return LINK_APP_DEFINITIONS.find((definition) => definition.app === app)?.label ?? fallback;
}

/**
 * Options for the location-correction select. Unlike the five application-level cards, this select
 * addresses backend app ids directly: codex has its own id and executable (codex.exe), so it must
 * stay separate from chatgpt.
 */
const LOCATION_APP_OPTIONS: ReadonlyArray<{ readonly app: LinkApp; readonly label: string }> = [
  { app: "dsh", label: topLevelAppLabel("dsh", "DeepSeek Harness") },
  { app: "chatgpt", label: topLevelAppLabel("chatgpt", "ChatGPT") },
  { app: "codex", label: "ChatGPT · 包内 Codex" },
  { app: "antigravity", label: topLevelAppLabel("antigravity", "Antigravity") },
  { app: "workbuddy", label: topLevelAppLabel("workbuddy", "WorkBuddy") },
  { app: "zcode", label: topLevelAppLabel("zcode", "ZCode") },
];

function installLabel(entry: LinkEntry | null): string {
  if (!entry) return "暂无探测结果";
  if (entry.installed === true) return "已发现";
  if (entry.installed === false) return "未发现";
  return "尚未确认";
}

interface LocationCandidate {
  readonly app: LinkApp;
  readonly label: string;
  readonly deviceId: string;
  readonly executable: string;
  readonly dataDir: string;
}

interface SavedLocationVerdict {
  readonly ok: boolean;
  /** The response is the server's own unverified report and may replace the catalog. */
  readonly applyResponseCatalog: boolean;
  readonly message: string;
}

/** Case-insensitive, slash-normalized local path key for comparing trusted location echoes. */
function normalizedLocalPath(raw: string): string {
  let value = raw.trim().replace(/\//g, "\\").replace(/\\+/g, "\\");
  if (!/^[A-Za-z]:\\$/.test(value)) value = value.replace(/\\+$/, "");
  return value.toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Only an object whose entries array holds plain app-bearing records is a catalog this view may
 * store as trusted state; malformed arrays are rejected instead of reaching rendering.
 */
function returnedCatalog(value: unknown): LinkCatalog | null {
  if (!isRecord(value)) return null;
  const entries = (value as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return null;
  if (!entries.every((item) => isRecord(item) && typeof item.app === "string")) return null;
  return value as unknown as LinkCatalog;
}

/**
 * The returned program path must be the actual submitted candidate: a missing/empty path, a
 * different program in the same directory, a non-null scope alone or another directory never
 * confirms that the submitted program was the one verified and saved.
 */
function executableEchoMatches(returned: string | null, candidate: string): boolean {
  return typeof returned === "string"
    && returned.length > 0
    && normalizedLocalPath(returned) === normalizedLocalPath(candidate);
}

/** The returned data directory must be the actual submitted candidate, not a resolved sibling. */
function dataDirectoryEchoMatches(returned: string | null, candidate: string): boolean {
  return typeof returned === "string"
    && returned.length > 0
    && normalizedLocalPath(returned) === normalizedLocalPath(candidate);
}

/**
 * Decide whether a successful HTTP probe response actually proves that "candidate" was verified
 * and saved. Missing or duplicate entries, an unconfirmed install state, an empty scope, an
 * app/device mismatch, an incomplete scope or a location echo that still points at another path
 * all reject the success claim.
 */
function checkSavedLocation(candidate: LocationCandidate, value: unknown): SavedLocationVerdict {
  const catalog = returnedCatalog(value);
  if (!catalog) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的探测结果格式无效，未确认已保存。" };
  }
  const matches = catalog.entries.filter((item) => item.app === candidate.app);
  if (matches.length === 0) {
    return {
      ok: false,
      applyResponseCatalog: false,
      message: `本机位置校验未通过：返回的探测结果缺少「${candidate.label}」的条目，未确认已保存。`,
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      applyResponseCatalog: false,
      message: `本机位置校验未通过：返回的探测结果包含多个「${candidate.label}」条目，无法确认已保存。`,
    };
  }
  const entry = matches[0]!;
  const scopeRaw = (entry as { scope?: unknown }).scope;
  if (scopeRaw === null || scopeRaw === undefined) {
    const detail = typeof entry.detail === "string" ? entry.detail.trim() : "";
    return {
      ok: false,
      applyResponseCatalog: true,
      message: detail
        ? `本机位置校验未通过：${detail}`
        : `本机位置校验未通过：服务端未核实「${candidate.label}」的候选位置，未确认已保存。`,
    };
  }
  if (typeof scopeRaw !== "object" || Array.isArray(scopeRaw)) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的核验范围无效，未确认已保存。" };
  }
  const scope = scopeRaw as Partial<LinkScope>;
  if (typeof scope.app !== "string" || scope.app !== candidate.app) {
    return {
      ok: false,
      applyResponseCatalog: false,
      message: `本机位置校验未通过：返回的核验结果属于其他应用，与所选「${candidate.label}」不一致，未确认已保存。`,
    };
  }
  if (typeof scope.deviceId !== "string" || scope.deviceId !== candidate.deviceId) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的核验结果不属于本机设备，未确认已保存。" };
  }
  if (
    typeof scope.profileId !== "string" || scope.profileId.trim().length === 0
    || typeof scope.workspace !== "string" || scope.workspace.trim().length === 0
  ) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的核验范围不完整，未确认已保存。" };
  }
  if (entry.installed !== true) {
    return {
      ok: false,
      applyResponseCatalog: false,
      message: `本机位置校验未通过：返回的「${candidate.label}」条目未确认已安装，未确认已保存。`,
    };
  }
  if (candidate.executable.length > 0 && !executableEchoMatches(entry.executable, candidate.executable)) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的程序位置与提交的候选不一致，未确认已保存。" };
  }
  if (candidate.dataDir.length > 0 && !dataDirectoryEchoMatches(entry.dataDir, candidate.dataDir)) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的数据目录与提交的候选不一致，未确认已保存。" };
  }
  return { ok: true, applyResponseCatalog: true, message: "" };
}

function CapabilityBlock({ title, appLabel, entry }: { readonly title: string; readonly appLabel: string; readonly entry: LinkEntry | null }): ReactNode {
  const recommendation = entry ? linkRecommended(entry) : null;
  const account = entry ? linkAccountAssurance(entry.app) : null;
  const officialAccount = entry && account
    ? account.level === "verified" && !entry.scope
      ? "待核（程序/配置域尚未核验）"
      : `${account.label}${account.detail ? `（${account.detail}）` : ""}`
    : "";
  return (
    <div className="sfals-subblock">
      {title && <strong className="sfals-kicker">{title}</strong>}
      {!entry ? (
        <p className="w3s-sub">尚无这项能力的探测结果；点击「探测本机应用」后再查看。</p>
      ) : (
        <>
          <p className="w3s-sub">
            安装：{installLabel(entry)}
            {entry.version ? ` · 版本 ${entry.version}` : ""}
            {entry.detail ? ` · ${entry.detail}` : ""}
          </p>
          {entry.executable && <div className="w3s-mono">程序：{shortLinkPath(entry.executable)}</div>}
          {entry.dataDir && <div className="w3s-mono">数据：{shortLinkPath(entry.dataDir)}</div>}
          <ul className="w3s-list sfals-tiers" aria-label={`${title || appLabel} 四档能力`}>
            {LINK_TIER_ORDER.map((tier) => {
              const evidence = linkTierEvidence(entry, tier);
              return (
                <li key={tier}>
                  <span className="sfals-tier-name">{LINK_TIER_LABEL[tier]}：</span>
                  <span className={evidence === "available" ? "w3s-ok" : "w3s-bad"}>{LINK_EVIDENCE_LABEL[evidence]}</span>
                  {evidence !== "available" ? <span>（{LINK_EVIDENCE_REASON[evidence]}）</span> : null}
                </li>
              );
            })}
          </ul>
          <p className="w3s-sub">能力标记：{linkCapabilityNotes(entry).join(" · ")}</p>
          <p className="w3s-sub">
            程序/配置域：{entry.scope ? "已核实（可绑定；profileId 是配置域标识，不是账号）" : "未核实（不可绑定）"}
          </p>
          <p className="w3s-sub">
            官方账号：{officialAccount}
            {recommendation?.note ? ` · ${recommendation.note}` : " · 没有建议档位"}
          </p>
        </>
      )}
    </div>
  );
}

export function AgentLinkSettings(props: AgentLinkSettingsProps): ReactNode {
  const isActive = props.isActive !== false;
  const aliveRef = useRef(true);
  const lockRef = useRef(false);
  const loadEpochRef = useRef(0);
  const reqRef = useRef(0);
  const activeRef = useRef(isActive);
  const pendingReloadRef = useRef(false);

  const [catalog, setCatalog] = useState<LinkCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<"probe" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [locApp, setLocApp] = useState<LinkApp>("dsh");
  const [executableInput, setExecutableInput] = useState("");
  const [dataDirInput, setDataDirInput] = useState("");

  const load = useCallback(async (): Promise<void> => {
    if (!aliveRef.current) return;
    if (lockRef.current) {
      // A save/probe is in flight; reload after it settles instead of racing its response.
      pendingReloadRef.current = true;
      return;
    }
    pendingReloadRef.current = false;
    const epoch = ++loadEpochRef.current;
    const req = ++reqRef.current;
    setLoading(true);
    setError(null);
    setNotice(null);
    const res = await getLinkCatalog({ deviceId: LINK_LOCAL_DEVICE });
    if (!aliveRef.current || epoch !== loadEpochRef.current || req !== reqRef.current) return;
    setLoading(false);
    if (!res.ok) {
      setError(`读取本机探测结果失败：${res.message}`);
      return;
    }
    const nextCatalog = returnedCatalog(res.data);
    if (!nextCatalog) {
      setError("读取本机探测结果失败：返回的探测结果格式无效。");
      return;
    }
    setCatalog(nextCatalog);
  }, []);

  const finishOperation = useCallback((epoch: number, req: number): boolean => {
    lockRef.current = false;
    if (!aliveRef.current) return false;
    setBusy(null);
    if (epoch === loadEpochRef.current && req === reqRef.current) return true;
    if (pendingReloadRef.current && activeRef.current) void load();
    return false;
  }, [load]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      activeRef.current = false;
      loadEpochRef.current++;
    };
  }, []);

  useEffect(() => {
    activeRef.current = isActive;
    if (!isActive) return;
    void load();
    return () => {
      activeRef.current = false;
      loadEpochRef.current++;
    };
  }, [isActive, load]);

  const probeAll = async (): Promise<void> => {
    if (lockRef.current || !aliveRef.current) return;
    lockRef.current = true;
    setBusy("probe");
    setError(null);
    setNotice(null);
    const epoch = loadEpochRef.current;
    const req = ++reqRef.current;
    const res = await probeLinkDevice({ deviceId: LINK_LOCAL_DEVICE });
    if (!finishOperation(epoch, req)) return;
    if (!res.ok) {
      setError(`探测本机应用失败：${res.message}`);
      return;
    }
    const nextCatalog = returnedCatalog(res.data);
    if (!nextCatalog) {
      setError("探测本机应用失败：返回的探测结果格式无效。");
      return;
    }
    setCatalog(nextCatalog);
    setNotice("本机探测已完成，结果已更新；探测结果不会自动保存绑定。");
  };

  const saveLocation = async (): Promise<void> => {
    const executable = executableInput.trim();
    const dataDir = dataDirInput.trim();
    if (!executable && !dataDir) return;
    if (lockRef.current || !aliveRef.current) return;
    const candidate: LocationCandidate = {
      app: locApp,
      label: LOCATION_APP_OPTIONS.find((option) => option.app === locApp)?.label ?? locApp,
      deviceId: LINK_LOCAL_DEVICE,
      executable,
      dataDir,
    };
    lockRef.current = true;
    setBusy("save");
    setError(null);
    setNotice(null);
    const epoch = loadEpochRef.current;
    const req = ++reqRef.current;
    const res = await probeLinkDevice({
      deviceId: candidate.deviceId,
      app: candidate.app,
      ...(executable ? { executable } : {}),
      ...(dataDir ? { dataDir } : {}),
    });
    if (!finishOperation(epoch, req)) return;
    if (!res.ok) {
      setError(`本机位置校验未通过：${res.message}`);
      return;
    }
    const verdict = checkSavedLocation(candidate, res.data);
    if (!verdict.ok) {
      if (verdict.applyResponseCatalog) {
        const reportedCatalog = returnedCatalog(res.data);
        if (reportedCatalog) setCatalog(reportedCatalog);
      }
      setError(verdict.message);
      return;
    }
    const nextCatalog = returnedCatalog(res.data);
    if (!nextCatalog) {
      setError("本机位置校验未通过：返回的探测结果格式无效，未确认已保存。");
      return;
    }
    setCatalog(nextCatalog);
    // Clear only the submitted fields that were verified; a sibling left blank/untouched stays as typed.
    if (executable) setExecutableInput((current) => (current.trim() === executable ? "" : current));
    if (dataDir) setDataDirInput((current) => (current.trim() === dataDir ? "" : current));
    setNotice("本机位置已通过校验并保存，探测结果已更新；不会因此自动保存绑定。");
  };

  const groups = buildLinkAppGroups(catalog?.entries);
  const canSaveLocation = busy === null && loading === false && (executableInput.trim().length > 0 || dataDirInput.trim().length > 0);

  return (
    <section className="w3s-link sfals-root" aria-label="智能体接续">
      <style>{AGENT_LINK_SETTINGS_CSS}</style>

      <div className="w3s-card" aria-busy={busy !== null || loading}>
        <strong className="w3s-title">智能体接续（本机发现）</strong>
        <p className="w3s-sub">
          查看 DeepSeek Harness、ChatGPT、Antigravity、WorkBuddy、ZCode 这 5 款在本机的发现情况和四档接续能力。
          打开这里只读取已有结果，不会启动应用；只有点击按钮才会探测本机。
        </p>
        <p className="w3s-sub">探测结果只说明本机发现与能力证据，不会自动保存绑定；具体接续请在会话右栏的「会话接续」里确认。</p>
        <div className="w3s-row">
          <button
            type="button"
            className="w3s-btn w3s-btn-primary"
            disabled={busy !== null || loading}
            onClick={() => void probeAll()}
          >
            {busy === "probe" ? "正在探测本机应用…" : "探测本机应用"}
          </button>
          <button
            type="button"
            className="w3s-btn"
            disabled={busy !== null || loading}
            onClick={() => void load()}
          >
            {loading ? "正在读取…" : "重新读取已有结果"}
          </button>
        </div>
        {error && <div role="alert" className="w3s-alert">{error}</div>}
        {notice && <p role="status" className="w3s-sub"><span className="w3s-ok">{notice}</span></p>}
      </div>

      {!catalog ? (
        <div className="w3s-card" aria-label="应用发现结果">
          <strong className="w3s-title">应用发现结果</strong>
          <p className="w3s-sub">
            {loading ? "正在读取本机探测结果…" : "尚未读取本机探测结果。点击「重新读取已有结果」或「探测本机应用」。"}
          </p>
        </div>
      ) : (
        <>
          <div className="w3s-card" aria-label="本机发现说明">
            <strong className="w3s-title">本机发现（deviceId: local）</strong>
            <p className="w3s-sub">
              应用按 5 款展示；ChatGPT 的「普通聊天」与「包内 Codex」分列能力。
              四档能力只按可信探测证据显示，待验证或需安装的能力不会被当作可用。
            </p>
          </div>
          {groups.map((group) => (
            <div className="w3s-card" key={group.app} aria-label={`${group.label} 探测结果`}>
              <div className="w3s-row" style={{ justifyContent: "space-between" }}>
                <strong className="w3s-title">{group.label}</strong>
                <span className="w3s-chip">
                  {group.subs.every((sub) => !sub.entry)
                    ? "暂无探测结果"
                    : group.subs.some((sub) => sub.entry?.installed === true)
                      ? "已发现"
                      : group.subs.every((sub) => sub.entry?.installed === false)
                        ? "未发现"
                        : "尚未确认"}
                </span>
              </div>
              {group.subs.map((sub) => (
                <CapabilityBlock key={sub.app} title={sub.label} appLabel={group.label} entry={sub.entry} />
              ))}
            </div>
          ))}
        </>
      )}

      <div className="w3s-card" aria-label="校正本机程序位置">
        <strong className="w3s-title">校正本机程序位置（仅本机）</strong>
        <p className="w3s-sub">
          只提交给本机可信驱动校验，校验通过才会保存；不会用这里填写的字符串直接启动程序。
          程序位置或数据目录至少填写一项，留空的项不会提交。
        </p>
        <div className="sfals-grid">
          <label className="sfals-field">本机应用
            <select
              aria-label="本机应用"
              className="w3s-input"
              value={locApp}
              onChange={(event) => setLocApp(event.target.value as LinkApp)}
              disabled={busy !== null}
            >
              {LOCATION_APP_OPTIONS.map((option) => (
                <option key={option.app} value={option.app}>{option.label}</option>
              ))}
            </select>
          </label>
          <label className="sfals-field">程序位置（本机）
            <input
              type="text"
              aria-label="程序位置（本机）"
              className="w3s-input"
              placeholder="例如 C:\\Apps\\App\\app.exe"
              value={executableInput}
              onChange={(event) => setExecutableInput(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
              disabled={busy !== null}
            />
          </label>
          <label className="sfals-field">数据目录（本机）
            <input
              type="text"
              aria-label="数据目录（本机）"
              className="w3s-input"
              placeholder="例如 C:\\Users\\you\\AppData\\App"
              value={dataDirInput}
              onChange={(event) => setDataDirInput(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
              disabled={busy !== null}
            />
          </label>
        </div>
        <div className="w3s-row">
          <button
            type="button"
            className="w3s-btn"
            disabled={!canSaveLocation}
            onClick={() => void saveLocation()}
          >
            {busy === "save" ? "正在校验并保存…" : "校验并保存位置"}
          </button>
          {busy === "save" && <span className="w3s-sub">正在由本机可信驱动校验…</span>}
        </div>
      </div>
    </section>
  );
}

export default AgentLinkSettings;
