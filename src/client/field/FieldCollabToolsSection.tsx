/**
 * 项目目录、分组与推进组协作管理（契约 05 能力守恒补齐）。
 * 原 Bot/项目管理弹窗物理退役后，成果根目录绑定、分组创建、推进组图片附件、hop 恢复放行与写面释放
 * 在新壳项目设置内提供真实入口，全部只在用户点击时调用后端真实接口，失败如实报错不假成功。
 */
import { useState, type ReactElement } from "react";
import { SfButton, SfInput } from "../components/ui/index.ts";
import { fetchSuperfish, jsonRequestInit } from "../api.ts";

export interface FieldCollabToolsSectionProps {
  readonly projectKey: string;
}

interface ActionState {
  readonly kind: "idle" | "busy" | "ok" | "error";
  readonly message: string;
}

const IDLE: ActionState = { kind: "idle", message: "" };

export function FieldCollabToolsSection({ projectKey }: FieldCollabToolsSectionProps): ReactElement {
  const [rootPath, setRootPath] = useState("");
  const [groupName, setGroupName] = useState("");
  const [imageDrafts, setImageDrafts] = useState<Array<{ id: string; name: string; mime: string; dataUrl: string }>>([]);
  const [writerBotId, setWriterBotId] = useState("");
  const [writerSessionUid, setWriterSessionUid] = useState("");
  const [state, setState] = useState<ActionState>(IDLE);

  async function runAction(key: string, fn: () => Promise<{ ok: boolean; message?: string; detail?: string }>) {
    if (state.kind === "busy") return;
    setState({ kind: "busy", message: `${key}处理中…` });
    try {
      const r = await fn();
      if (!r.ok) {
        setState({ kind: "error", message: `${key}失败：${r.message || "后端返回失败"}` });
        return;
      }
      setState({ kind: "ok", message: r.detail || `${key}已完成` });
    } catch (err) {
      setState({ kind: "error", message: `${key}失败：${err instanceof Error ? err.message : String(err)}` });
    }
  }

  function bindRoot() {
    const p = rootPath.trim();
    if (!p) { setState({ kind: "error", message: "请先填写要绑定的目录路径" }); return; }
    void runAction("绑定目录", async () => {
      const res = await fetchSuperfish(`/projects/${encodeURIComponent(projectKey)}/roots`, jsonRequestInit({ path: p, purpose: "artifacts", label: "成果目录" }));
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    });
  }

  function createGroup() {
    const name = groupName.trim();
    if (!name) { setState({ kind: "error", message: "请先填写分组名称" }); return; }
    void runAction("新建分组", async () => {
      const res = await fetchSuperfish(`/projects/${encodeURIComponent(projectKey)}/streams`, jsonRequestInit({ name }));
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    });
  }

  function uploadImages() {
    if (!imageDrafts.length) { setState({ kind: "error", message: "请先选择要上传的图片" }); return; }
    const batch = imageDrafts.slice();
    void runAction("上传推进组图片", async () => {
      const attachments = batch.map((img) => ({ id: img.id, name: img.name, mime: img.mime, dataUrl: img.dataUrl }));
      const res = await fetchSuperfish(`/projects/${encodeURIComponent(projectKey)}/steering/post`, jsonRequestInit({ body: "分享项目讨论图片", attachments }));
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    });
  }

  function resumeSteering() {
    void runAction("恢复推进放行", async () => {
      const res = await fetchSuperfish("/steering-panel/owner-resume", jsonRequestInit({}));
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    });
  }

  function releaseWriter() {
    const botId = writerBotId.trim();
    const fromSessionUid = writerSessionUid.trim();
    if (!botId || !fromSessionUid) { setState({ kind: "error", message: "请填写伙伴 ID 与当前持有写面的会话 ID" }); return; }
    void runAction("释放写面", async () => {
      const res = await fetchSuperfish(`/bots/${encodeURIComponent(botId)}/writer/release`, jsonRequestInit({ fromSessionUid, reason: "owner_release" }));
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    });
  }

  function pickImages(files: FileList | null) {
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

  const labelStyle = { fontSize: 15, lineHeight: "22px" } as const;

  return (
    <section className="sf-field-block" id="field-settings-collab-tools" aria-label="目录与协作管理">
      <div className="sf-field-block-head">
        <h2 className="sf-field-block-title">目录与协作管理</h2>
      </div>
      <div className="sf-field-soft-card">
        <span className="sf-field-label">成果根目录</span>
        <div className="sf-field-row">
          <SfInput aria-label="成果根目录路径" placeholder="填写本机目录绝对路径" value={rootPath} onChange={(e) => setRootPath(e.target.value)} style={{ flex: "1 1 220px" }} />
          <SfButton size="sm" variant="secondary" data-sf-cap="proj.root.manage" disabled={state.kind === "busy"} onClick={bindRoot}>绑定目录</SfButton>
        </div>
      </div>
      <div className="sf-field-soft-card">
        <span className="sf-field-label">分组管理</span>
        <div className="sf-field-row">
          <SfInput aria-label="新建分组名称" placeholder="填写新分组名称" value={groupName} onChange={(e) => setGroupName(e.target.value)} style={{ flex: "1 1 180px" }} />
          <SfButton size="sm" variant="secondary" data-sf-cap="proj.stream.manage" disabled={state.kind === "busy"} onClick={createGroup}>新建分组</SfButton>
        </div>
      </div>
      <div className="sf-field-soft-card">
        <span className="sf-field-label">推进组图片与放行恢复</span>
        <div className="sf-field-row" style={{ flexWrap: "wrap", gap: 12, alignItems: "center" }}>
          <label style={{ cursor: "pointer" }}>
            <span style={labelStyle}>选择图片</span>
            <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple aria-label="选择推进组图片" style={{ fontSize: 15 }} onChange={(e) => pickImages(e.target.files)} />
          </label>
          <SfButton size="sm" variant="secondary" data-sf-cap="steering.upload" disabled={state.kind === "busy"} onClick={uploadImages}>上传图片到推进组</SfButton>
          <SfButton size="sm" variant="ghost" data-sf-cap="steering.hop.unblock" disabled={state.kind === "busy"} onClick={resumeSteering}>恢复推进放行</SfButton>
        </div>
      </div>
      <div className="sf-field-soft-card">
        <span className="sf-field-label">写面会话释放</span>
        <p className="sf-field-muted">填写持有写面的真实会话标识后释放编辑写面；释放只针对该会话，不会伪造会话。</p>
        <div className="sf-field-row" style={{ flexWrap: "wrap", gap: 8 }}>
          <SfInput aria-label="伙伴标识 botId" placeholder="伙伴 ID" value={writerBotId} onChange={(e) => setWriterBotId(e.target.value)} />
          <SfInput aria-label="持有写面的会话标识 fromSessionUid" placeholder="当前持有写面的会话 ID" value={writerSessionUid} onChange={(e) => setWriterSessionUid(e.target.value)} style={{ flex: "1 1 220px" }} />
          <SfButton size="sm" variant="secondary" disabled={state.kind === "busy"} onClick={releaseWriter}>释放写面</SfButton>
        </div>
      </div>
      {state.message ? (
        <p role={state.kind === "error" ? "alert" : "status"} style={{ fontSize: 15, margin: "8px 0 0", color: state.kind === "error" ? "var(--sf-danger)" : "var(--sf-ink-2)" }}>{state.message}</p>
      ) : null}
    </section>
  );
}
