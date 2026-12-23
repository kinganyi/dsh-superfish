import { useState } from "react";
import type { HomeSnapshot } from "../../domain/home.ts";
import type { LlmModelsCatalogDto } from "../api.ts";
import { ModelPicker } from "../components/ModelPicker.tsx";
import { SfGlassModal, SfConfirmAction } from "../components/Primitives.tsx";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import { personal } from "./client.ts";

export function Identity({snapshot, onClose, saved}: {
  snapshot: HomeSnapshot; onClose: () => void; saved: () => void;
}) {
  const {profile} = snapshot;
  const models = useSwrSuperfish<LlmModelsCatalogDto>("/llm/models");
  const [model,setModel] = useState(profile.modelRef);
  const [allow,setAllow] = useState(profile.allowContext);
  const [quiet,setQuiet] = useState(profile.quiet);
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const save = async () => {
    if (model && model !== "local" && !/^[^/\s]+\/.+/.test(model.replace(/^model:/,""))) {
      setError("请选择可用的模型。"); return;
    }
    setBusy(true);
    const result=await personal.preferences({modelRef:model,allowContext:allow,quiet});
    setBusy(false);
    if (!result.ok) return setError(result.message);
    saved();
  };
  const download = async () => {
    setBusy(true);
    try {
      const result = await personal.export();
      if (!result.ok) return setError(result.message);
      const url = URL.createObjectURL(new Blob([JSON.stringify(result.data,null,2)],{type:"application/json"}));
      const a = document.createElement("a");
      a.download = "SuperFish-" + profile.id + ".json"; a.href=url; a.click();
      window.setTimeout(()=>URL.revokeObjectURL(url),30000);
    } catch { setError("导出失败，请重试。"); }
    finally { setBusy(false); }
  };
  return <SfGlassModal open title="主页对话设置" onClose={onClose}
    footer={<>
      {error && <span className="sf-hm-error" role="alert">{error}</span>}
      <button className="sf-btn" onClick={onClose}>取消</button>
      <button className="sf-btn sf-btn-primary" disabled={busy} onClick={()=>void save()}>保存设置</button>
    </>}>
    <section className="sf-hm-block">
      <strong>对话模型</strong>
      <ModelPicker ariaLabel="选择对话模型" catalog={models.data} loading={models.isLoading}
        value={model==="local"?"impl:builtin":model||"model:dsh-default"} onChange={v=>setModel(v==="impl:builtin"?"local":v==="model:dsh-default"?"":v)} />
      <p>{model==="local"?"只在本机查找和生成操作建议。":!snapshot.hasRuntime?"当前没有可用的 DSH 模型，将使用本地查询。":"模型不可用时将自动降级为本地查询。"}</p>
    </section>
    <section className="sf-hm-block">
      <label><input type="checkbox" checked={allow} onChange={e=>setAllow(e.target.checked)}/> 允许模型读取上下文</label>
      <p>仅提供项目进度、已保存记录和允许 AI 读取的知识，私人文档不会发送。</p>
      <label><input type="checkbox" checked={quiet} onChange={e=>setQuiet(e.target.checked)}/> 暂停主页的主动提醒</label>
      <p>{snapshot.quietMode?"已开启免打扰。":"关闭后将不再显示主页顶部的待办提醒。"}</p>
    </section>
    <section className="sf-hm-block">
      <strong>导出对话数据</strong>
      <p>导出为 JSON 文件（含对话与记录）。完整数据备份请前往「设置」。</p>
      <SfConfirmAction busy={busy} label="导出数据" confirmLabel="下载 JSON" onConfirm={download}/>
    </section>
  </SfGlassModal>;
}
