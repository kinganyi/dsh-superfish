import { useState } from "react";
import type { HomeSnapshot } from "../../domain/home.ts";
import type { LlmModelsCatalogDto } from "../api.ts";
import { ModelPicker } from "../components/ModelPicker.tsx";
import { SfGlassModal, SfConfirmAction } from "../components/Primitives.tsx";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import { localTime, personal } from "./client.ts";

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
      setError("请选择目录中的模型或提供 供应商/模型 标识。"); return;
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
  return <SfGlassModal open title="身份与模型" onClose={onClose}
    subtitle={"本地身份创建于 " + localTime(profile.createdAt)}
    footer={<>
      {error && <span className="sf-hm-error" role="alert">{error}</span>}
      <button className="sf-btn" onClick={onClose}>取消</button>
      <button className="sf-btn sf-btn-primary" disabled={busy} onClick={()=>void save()}>保存设置</button>
    </>}>
    <section className="sf-hm-block">
      <strong>SuperFish <span className="sf-mono">{profile.id}</span></strong>
      <p>模型、项目或旗舰 BOT 变更时，这份身份、对话和已确认的记录仍由本机保管。</p>
    </section>
    <section className="sf-hm-block">
      <strong>对话模型</strong>
      <ModelPicker ariaLabel="选择对话模型" catalog={models.data} loading={models.isLoading}
        value={model==="local"?"impl:builtin":model||"model:dsh-default"} onChange={v=>setModel(v==="impl:builtin"?"local":v==="model:dsh-default"?"":v)} />
      <p>{model==="local"?"只在本机查找和生成操作建议。":!snapshot.hasRuntime?"当前环境没有 DSH 模型服务，将使用本地查询。":"换模型后接着聊，自动带上本段最近 7 轮可用内容。你主动选择的本地问答可以单独勾选。模型临时不可用时自动回到本地，不换供应商。"}</p>
    </section>
    <section className="sf-hm-block">
      <label><input type="checkbox" checked={allow} onChange={e=>setAllow(e.target.checked)}/> 允许模型按需查阅共同记录与系统资料</label>
      <p>包含已确认的共同记忆、约定、自我观察，以及项目与工作线进度、BOT 名单、进化指标和允许 AI 阅读的共享知识。资料只读。私人文档、原始语料与前史不自动提供。</p>
      <label><input type="checkbox" checked={quiet} onChange={e=>setQuiet(e.target.checked)}/> 暂停主页的主动提醒</label>
      <p>{snapshot.quietMode?"系统已开启全局免打扰。":"约定到期、项目遇阻或进化待确认时，会在面板内安静提示。"}</p>
    </section>
    <section className="sf-hm-block">
      <strong>保存一份个人档案</strong>
      <p>导出明文 JSON，含完整对话、引用、个人记录及修订。请妥善保存。需要整库恢复时，请使用「设置」中的热备份。</p>
      <SfConfirmAction busy={busy} label="导出档案" confirmLabel="下载明文 JSON" onConfirm={download}/>
    </section>
  </SfGlassModal>;
}
