/**
 * 项目目录、分组与推进组协作管理（条目摘要 + 专用 SfDialog）。
 * 设置页只陈列条目与动作入口，所有输入、上传、确认在弹窗内完成；只在用户确认时调用真实接口，
 * 失败留在弹窗内如实报错，不假报成功。
 */
import { useState, type ReactElement } from "react";
import { SfButton, SfDialog, SfInput } from "../components/ui/index.ts";
import { fetchSuperfish, jsonRequestInit } from "../api.ts";

export interface FieldCollabToolsSectionProps {
  readonly projectKey: string;
  readonly rootCount?: number;
  readonly streamCount?: number;
}

type ToolDialogKind = "root" | "group" | "upload" | "resume" | "release";

interface ActionResult {
  readonly ok: boolean;
  readonly message?: string;
  readonly detail?: string;
}

export function FieldCollabToolsSection({ projectKey, rootCount, streamCount }: FieldCollabToolsSectionProps): ReactElement {
  const [activeDialog, setActiveDialog] = useState<ToolDialogKind | null>(null);
  const [rootPath, setRootPath] = useState("");
  const [groupName, setGroupName] = useState("");
  const [imageDrafts, setImageDrafts] = useState<Array<{ id: string; name: string; mime: string; dataUrl: string }>>([]);
  const [writerBotId, setWriterBotId] = useState("");
  const [writerSessionUid, setWriterSessionUid] = useState("");
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  function openDialog(kind: ToolDialogKind): void {
    setDialogError(null);
    setNotice("");
    setImageDrafts([]);
    if (kind === "root") setRootPath("");
    if (kind === "group") setGroupName("");
    if (kind === "release") {
      setWriterBotId("");
      setWriterSessionUid("");
    }
    setActiveDialog(kind);
  }

  function closeDialog(): void {
    if (busy) return;
    setActiveDialog(null);
    setDialogError(null);
    setImageDrafts([]);
  }

  async function runAction(label: string, fn: () => Promise<ActionResult>, doneMessage: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setDialogError(null);
    try {
      const r = await fn();
      if (!r.ok) {
        setDialogError(`${label}失败：${r.message || "请重试"}`);
        return;
      }
      setActiveDialog(null);
      setImageDrafts([]);
      setNotice(r.detail || doneMessage);
    } catch (err) {
      setDialogError(`${label}失败：${err instanceof Error ? err.message : "请重试"}`);
    } finally {
      setBusy(false);
    }
  }

  function bindRoot(): void {
    const p = rootPath.trim();
    if (!p) {
      setDialogError("请填写目录路径。");
      return;
    }
    void runAction("绑定目录", async () => {
      const res = await fetchSuperfish(`/projects/${encodeURIComponent(projectKey)}/roots`, jsonRequestInit({ path: p, purpose: "artifacts", label: "成果目录" }));
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    }, "已绑定成果目录。");
  }

  function createGroup(): void {
    const name = groupName.trim();
    if (!name) {
      setDialogError("请填写分组名称。");
      return;
    }
    void runAction("新建分组", async () => {
      const res = await fetchSuperfish(`/projects/${encodeURIComponent(projectKey)}/streams`, jsonRequestInit({ name }));
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    }, "已新建分组。");
  }

  function uploadImages(): void {
    if (!imageDrafts.length) {
      setDialogError("请先选择图片。");
      return;
    }
    const batch = imageDrafts.slice();
    void runAction("上传图片", async () => {
      const attachments = batch.map((img) => ({ id: img.id, name: img.name, mime: img.mime, dataUrl: img.dataUrl }));
      const res = await fetchSuperfish(`/projects/${encodeURIComponent(projectKey)}/steering/post`, jsonRequestInit({ body: "分享项目讨论图片", attachments }));
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    }, "图片已发到推进组。");
  }

  function resumeSteering(): void {
    void runAction("恢复放行", async () => {
      const res = await fetchSuperfish("/steering-panel/owner-resume", jsonRequestInit({}));
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    }, "已恢复推进放行。");
  }

  function releaseWriter(): void {
    const botId = writerBotId.trim();
    const fromSessionUid = writerSessionUid.trim();
    if (!botId || !fromSessionUid) {
      setDialogError("请填写伙伴与会话标识。");
      return;
    }
    void runAction("释放写面", async () => {
      const res = await fetchSuperfish(`/bots/${encodeURIComponent(botId)}/writer/release`, jsonRequestInit({ fromSessionUid, reason: "owner_release" }));
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    }, "已释放该会话写面。");
  }

  function pickImages(files: FileList | null): void {
    if (!files || !files.length) return;
    const list = Array.from(files).slice(0, 4);
    const out: Array<{ id: string; name: string; mime: string; dataUrl: string }> = [];
    let done = 0;
    for (const f of list) {
      const reader = new FileReader();
      reader.onload = () => {
        out.push({ id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: f.name, mime: f.type, dataUrl: String(reader.result || "") });
        done += 1;
        if (done === list.length) setImageDrafts(out.slice(0, 4));
      };
      reader.readAsDataURL(f);
    }
  }

  const cancelButton = (
    <SfButton size="sm" variant="ghost" disabled={busy} onClick={closeDialog}>
      取消
    </SfButton>
  );

  return (
    <div className="sf-field-entry-list" id="field-settings-collab-tools" aria-label="目录与协作工具">
      <div className="sf-field-entry-row">
        <div className="sf-field-entry-info">
          <span className="sf-field-entry-title">成果根目录</span>
          <span className="sf-field-entry-meta">
            {rootCount !== undefined ? `已绑定 ${rootCount} 个目录` : "成果保存目录"}
          </span>
        </div>
        <SfButton size="sm" variant="secondary" data-sf-cap="proj.root.manage" disabled={busy} onClick={() => openDialog("root")}>
          绑定目录
        </SfButton>
      </div>

      <div className="sf-field-entry-row">
        <div className="sf-field-entry-info">
          <span className="sf-field-entry-title">项目分组</span>
          <span className="sf-field-entry-meta">
            {streamCount !== undefined ? `${streamCount} 个活跃分组` : "管理项目分组"}
          </span>
        </div>
        <SfButton size="sm" variant="secondary" data-sf-cap="proj.stream.manage" disabled={busy} onClick={() => openDialog("group")}>
          新建分组
        </SfButton>
      </div>

      <div className="sf-field-entry-row">
        <div className="sf-field-entry-info">
          <span className="sf-field-entry-title">推进组图片</span>
          <span className="sf-field-entry-meta">发送图片到推进组讨论</span>
        </div>
        <SfButton size="sm" variant="secondary" data-sf-cap="steering.upload" disabled={busy} onClick={() => openDialog("upload")}>
          上传图片
        </SfButton>
      </div>

      <div className="sf-field-entry-row">
        <div className="sf-field-entry-info">
          <span className="sf-field-entry-title">推进放行</span>
          <span className="sf-field-entry-meta">恢复被暂停的推进放行</span>
        </div>
        <SfButton size="sm" variant="secondary" data-sf-cap="steering.hop.unblock" disabled={busy} onClick={() => openDialog("resume")}>
          恢复推进放行
        </SfButton>
      </div>

      <div className="sf-field-entry-row">
        <div className="sf-field-entry-info">
          <span className="sf-field-entry-title">写面占用</span>
          <span className="sf-field-entry-meta">释放指定会话的编辑占用</span>
        </div>
        <SfButton size="sm" variant="secondary" disabled={busy} onClick={() => openDialog("release")}>
          释放写面
        </SfButton>
      </div>

      {notice ? (
        <p className="sf-field-hint" role="status" data-testid="field-collab-notice">
          {notice}
        </p>
      ) : null}
      {dialogError && !activeDialog ? (
        <div className="sf-field-alert" role="alert">
          {dialogError}
        </div>
      ) : null}

      <SfDialog
        open={activeDialog === "root"}
        layoutKind="compose"
        title="绑定目录"
        width={560}
        panelClassName="sf-field-dialog-panel"
        dismissOnBackdrop={false}
        onClose={closeDialog}
        footer={
          <>
            {cancelButton}
            <SfButton id="field-collab-root-submit" size="sm" variant="primary" loading={busy} disabled={busy || !rootPath.trim()} onClick={bindRoot}>
              确认绑定
            </SfButton>
          </>
        }
      >
        <div className="sf-field-dialog-form">
          <label className="sf-field-form-field">
            <span className="sf-field-label">目录绝对路径</span>
            <SfInput aria-label="成果根目录路径" placeholder="填写本机目录绝对路径" value={rootPath} disabled={busy} onChange={(e) => setRootPath(e.target.value)} />
          </label>
          {dialogError ? <div className="sf-field-alert" role="alert">{dialogError}</div> : null}
        </div>
      </SfDialog>

      <SfDialog
        open={activeDialog === "group"}
        layoutKind="compose"
        title="新建分组"
        width={520}
        panelClassName="sf-field-dialog-panel"
        dismissOnBackdrop={false}
        onClose={closeDialog}
        footer={
          <>
            {cancelButton}
            <SfButton id="field-collab-group-submit" size="sm" variant="primary" loading={busy} disabled={busy || !groupName.trim()} onClick={createGroup}>
              确认创建
            </SfButton>
          </>
        }
      >
        <div className="sf-field-dialog-form">
          <label className="sf-field-form-field">
            <span className="sf-field-label">分组名称</span>
            <SfInput aria-label="新建分组名称" placeholder="填写分组名称" value={groupName} disabled={busy} onChange={(e) => setGroupName(e.target.value)} />
          </label>
          {dialogError ? <div className="sf-field-alert" role="alert">{dialogError}</div> : null}
        </div>
      </SfDialog>

      <SfDialog
        open={activeDialog === "upload"}
        layoutKind="compose"
        title="上传图片到推进组"
        width={560}
        panelClassName="sf-field-dialog-panel"
        dismissOnBackdrop={false}
        onClose={closeDialog}
        footer={
          <>
            {cancelButton}
            <SfButton id="field-collab-upload-submit" size="sm" variant="primary" loading={busy} disabled={busy || !imageDrafts.length} onClick={uploadImages}>
              确认上传
            </SfButton>
          </>
        }
      >
        <div className="sf-field-dialog-form">
          <label className="sf-field-form-field">
            <span className="sf-field-label">选择图片（最多 4 张）</span>
            <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple aria-label="选择推进组图片" disabled={busy} style={{ fontSize: 15, color: "var(--sf-ink)" }} onChange={(e) => pickImages(e.target.files)} />
          </label>
          {imageDrafts.length > 0 ? <span className="sf-field-hint">已选 {imageDrafts.length} 张图片</span> : null}
          {dialogError ? <div className="sf-field-alert" role="alert">{dialogError}</div> : null}
        </div>
      </SfDialog>

      <SfDialog
        open={activeDialog === "resume"}
        layoutKind="confirm"
        kind="confirm"
        title="恢复推进放行"
        width={480}
        panelClassName="sf-field-dialog-panel"
        dismissOnBackdrop={false}
        onClose={closeDialog}
        footer={
          <>
            {cancelButton}
            <SfButton id="field-collab-resume-submit" size="sm" variant="primary" loading={busy} disabled={busy} onClick={resumeSteering}>
              确认放行
            </SfButton>
          </>
        }
      >
        <div className="sf-field-dialog-form">
          <p>确认恢复推进组放行？恢复后将继续处理待推进事项。</p>
          {dialogError ? <div className="sf-field-alert" role="alert">{dialogError}</div> : null}
        </div>
      </SfDialog>

      <SfDialog
        open={activeDialog === "release"}
        layoutKind="compose"
        title="释放写面"
        width={560}
        panelClassName="sf-field-dialog-panel"
        dismissOnBackdrop={false}
        onClose={closeDialog}
        footer={
          <>
            {cancelButton}
            <SfButton id="field-collab-release-submit" size="sm" variant="danger" loading={busy} disabled={busy || !writerBotId.trim() || !writerSessionUid.trim()} onClick={releaseWriter}>
              确认释放
            </SfButton>
          </>
        }
      >
        <div className="sf-field-dialog-form">
          <label className="sf-field-form-field">
            <span className="sf-field-label">伙伴标识</span>
            <SfInput aria-label="伙伴标识" placeholder="填写伙伴 ID" value={writerBotId} disabled={busy} onChange={(e) => setWriterBotId(e.target.value)} />
          </label>
          <label className="sf-field-form-field">
            <span className="sf-field-label">持有写面的会话标识</span>
            <SfInput aria-label="持有写面的会话标识" placeholder="填写会话 ID" value={writerSessionUid} disabled={busy} onChange={(e) => setWriterSessionUid(e.target.value)} />
          </label>
          <p className="sf-field-hint">确认后立即释放该会话的写面占用。</p>
          {dialogError ? <div className="sf-field-alert" role="alert">{dialogError}</div> : null}
        </div>
      </SfDialog>
    </div>
  );
}
