import { useState } from "react";
import type { BotEnhancementsClient, N1BotFunctionDraft } from "../../../shared/n1-bot-overview-contract.ts";
import { functionStatusLabel, revisionStatusLabel } from "./function-labels.ts";

function draftKey(draft: N1BotFunctionDraft): string {
  return `${draft.functionId}:${draft.revision}`;
}

/**
 * 导入职能（只建未发布草稿）+ 人门确认发布。
 * 未勾选「我已核对验收口径与等级，确认发布此版本」时「确认发布」按钮 disabled。
 */
export function FunctionImportPanel({
  client,
  onPublished,
}: {
  client: BotEnhancementsClient;
  onPublished?: () => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [drafts, setDrafts] = useState<N1BotFunctionDraft[]>([]);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function importDraft() {
    if (!text.trim()) { setError("请粘贴 SKILL.md 或 sffunction@1 JSON 内容"); return; }
    setBusy(true); setError(""); setNotice("");
    try {
      const draft = await client.importFunctionDraft(text);
      setDrafts((prev) => [...prev.filter((item) => draftKey(item) !== draftKey(draft)), draft]);
      setChecked((prev) => { const next = { ...prev }; delete next[draftKey(draft)]; return next; });
      setNotice("已导入为未发布草稿，请核对验收口径与等级后人工确认发布");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导入失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  }

  async function publishDraft(draft: N1BotFunctionDraft) {
    setBusy(true); setError(""); setNotice("");
    try {
      await client.publishFunctionRevision({ functionId: draft.functionId, revision: draft.revision, confirmed: true });
      setNotice(`已发布：${draft.name}`);
      setDrafts((prev) => prev.filter((item) => draftKey(item) !== draftKey(draft)));
      await onPublished?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "发布失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  }

  return <div className="n1e-import">
    <button type="button" className="n1e-btn" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      {open ? "收起导入职能" : "导入职能"}
    </button>
    {open && <div className="n1e-import-panel">
      <label className="n1e-label">粘贴 SKILL.md 或 sffunction@1 JSON
        <textarea className="n1e-textarea" aria-label="粘贴 SKILL.md 或 sffunction@1 JSON" rows={8}
          value={text} onChange={(event) => setText(event.currentTarget.value)} />
      </label>
      <label className="n1e-label">选择 SKILL.md 或 JSON 文件
        <input type="file" accept=".md,.json" aria-label="选择 SKILL.md 或 JSON 文件"
          onChange={async (event) => {
            const file = event.currentTarget.files?.[0];
            if (!file) return;
            try { setText(await file.text()); } catch { setError("文件读取失败，请重试"); }
          }} />
      </label>
      <div className="n1e-actions">
        <button type="button" className="n1e-primary" disabled={busy} onClick={() => void importDraft()}>导入为草稿</button>
      </div>
      {notice && <p role="status" className="n1e-notice">{notice}</p>}
      {error && <p role="alert" className="n1e-error">{error}</p>}
      {drafts.map((draft) => {
        const key = draftKey(draft);
        const isChecked = checked[key] === true;
        return <article className="n1e-draft" key={key}>
          <h4 className="n1e-draft-title">{draft.name} <span className="n1e-level">{draft.level}</span>
            <span className="n1e-status">{functionStatusLabel(draft.status)}</span></h4>
          <p className="n1e-draft-line">当前生效：{draft.liveRevision !== null ? `v${draft.liveRevision}` : "无"} · 本次新草稿：v{draft.revision}（未发布）</p>
          <p className="n1e-draft-line">状态：{functionStatusLabel(draft.status)}（版本：{revisionStatusLabel(draft.revisionStatus)}）</p>
          <p className="n1e-draft-line">验收口径：</p>
          <ul className="n1e-acceptance">
            {draft.acceptance.map((item, index) => <li key={index}>{item}</li>)}
          </ul>
          <label className="n1e-check" style={{ fontSize: 15 }}>
            <input type="checkbox" checked={isChecked}
              onChange={(event) => { const value = event.currentTarget.checked; setChecked((prev) => ({ ...prev, [key]: value })); }} />
            我已核对验收口径与等级，确认发布此版本
          </label>
          <div className="n1e-actions">
            <button type="button" className="n1e-primary" disabled={!isChecked || busy}
              onClick={() => void publishDraft(draft)}>确认发布</button>
          </div>
        </article>;
      })}
    </div>}
  </div>;
}
