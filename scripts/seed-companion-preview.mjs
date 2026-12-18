#!/usr/bin/env node
/** Generate a fresh, synthetic preview. No path parameter, model, production copy or live host. */
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_DIR } from "./toolchain.mjs";
import { applyForTest } from "../lib/index.js";

const owner = "owner";
const root = join(PLUGIN_DIR, ".tmp");
mkdirSync(root, {recursive:true});
const dataDir = mkdtempSync(join(root, "tide-"));
const h = applyForTest({}, {dataDir, aiWorkerEnabled:false, allowUnauthenticatedLocalOwner:false});
const e = h.engine;
function value(result) {
  if (!result.ok) throw Error(result.code + " " + result.message);
  return result.data;
}
const post = async (path, body) => {
  let raw;
  await h.panelHandler({method:"POST", url:"/superfish/api/companion/"+path, body}, {
    writeHead() {}, end(chunk) { raw = JSON.parse(String(chunk)); },
  }, {principal:{kind:"owner"}});
  if (!raw?.ok) throw Error(JSON.stringify(raw?.error));
  return raw.data;
};
try {
  const project = value(e.createProject({key:"tide",name:"潮汐计划 · 示例项目",type:"mixed"},owner));
  value(e.saveProjectGoal("tide","潮汐观测手册","把零散的观察整理成一本能随身查阅的海岸手册。\n\n1. 走访观测站\n2. 制作交互图\n3. 试读与校对",owner));
  const groups = [
    ["潮汐观测","月相记录","观测站","风向标","潮高曲线","潮间带","样本清单"],
    ["手册编写","读者访谈","术语表","章节索引","现场笔记","地图图例","版式规范"],
    ["地图设计","海湾全景","等深线","地标图标","日出时间","比例尺","航道索引"],
    ["交互原型","图层切换","节点聚焦","手势缩放","键盘操作","夜读模式","颜色对比"],
    ["离线阅读","资源压缩","书签同步","离线地图","版本校验","更新提示","异常恢复"],
    ["内容校对","单位换算","术语检查","来源核对","交叉引用","日期格式","图表标注"],
    ["体验测试","试读记录","阅读速度","窄屏适配","动效偏好","测试矩阵","回归清单"],
    ["版本发布","发布说明","版本号","发布清单","变更记录","归档目录","回退演练"],
    ["复盘整理","观测总结","体验反馈","问题分类","协作流程","后续计划","资料移交"],
  ];
  const files = groups.flatMap(([category,...rest],i)=>[category,...rest].map((title,j)=>{
    const neighbors = [category,rest[j%6],rest[(j+2)%6],groups[(i+1)%groups.length][j]];
    return {
      relPath: "手册/"+title+".md", aiVisible:true,
      content:"---\ntags: [潮汐计划, "+category+"]\n---\n# "+title+"\n\n潮汐计划 · 示例资料\n\n本页收录「"+category+"」的第 "+(j+1)+" 项。编辑时请核对数据日期、引用出处及插图版本。\n\n相关页面 "+neighbors.filter(n=>n!==title).map(n=>"[["+n+"]]").join("、"),
    };
  }));
  value(e.ingestVaultBatch({sourceKind:"markdown",sourceLabel:"潮汐计划 · 示例手册",files,actorId:owner}));
  const crew = ["沈青 · 项目经理","时屿 · 交互设计","南星 · 工程","林澈 · 内容","白帆 · 测试"].map(name=>value(e.createBot({name,whenText:"潮汐计划示例团队"},owner)));
  const anchors = [];
  for (const [i,[name,...topics]] of groups.entries()) {
    const bot = crew[i%crew.length];
    const fn = value(e.createFunction({slug:"sample-tide-"+i,name,summary:"负责"+name+"与手册维护",covers:["潮汐计划",name],status:"draft"},owner));
    const notes = topics.map((title,j)=>value(e.writeMemory({
      scopeKind:"bot",scopeId:bot.botId,kind:"lesson",title:name+" · "+title,
      body:"示例复盘 / "+name+"\n\n核对"+title+"时，同时检查"+topics[(j+1)%6]+"。如有变更，标出来源并更新相关手册。",aiVisible:true,
      createdByKind:"human",createdById:owner,
    })).entry.entryId);
    value(e.createFunctionRevisionDraft(fn.functionId,{body:"# "+name+"\n\n试读版操作流程",memEntryId:notes[0]},owner));
    const link = (fromEntryId,toEntryId)=>value(e.linkMemories({fromEntryId,toEntryId,rel:"related",createdBy:owner}));
    for (let j=1;j<6;j++) {link(notes[0],notes[j]);if (j>1) link(notes[j-1],notes[j]);}
    if (anchors.length) link(anchors.at(-1),notes[0]);
    anchors.push(notes[0]);
  }
  for (const [i,[name,...titles]] of [
    ["交互与视觉","地图图层与标注","夜间阅读体验","窄屏操作"],
    ["应用开发","离线索引","书签同步"],
    ["内容验收","资料核对","海岸手册试读"],
  ].entries()) {
    const stream = value(e.createStream({projectKey:"tide",name,weight:[40,35,25][i],actorId:owner}));
    for (const [j,title] of titles.entries()) {
      const sessionId = "tide-sample-"+i+"-"+j;
      const session = value(e.upsertSession({host:"dsh",sessionId,botId:crew[(i+j+1)%5].botId,
        projectId:project.projectId,streamId:stream.streamId,title,status:"active"}));
      value(e.syncTimelineTree({dshSessionId:sessionId,dshTreeId:sessionId+"-tree",treeTitle:title,
        tasks:["调研","设计","执行","验收"].map((step,k)=>({id:sessionId+"-"+k,title:step+" · "+title,status:k<3-i?"done":k===3-i?"active":"pending"}))}));
      value(e.upsertPresence({sessionUid:session.sessionUid,status:"active"}));
    }
  }
  if (process.argv.includes("--library")) {
    const projectId = project.projectId;
    const api = async (body) => {
      let result;
      await h.panelHandler({ method: body ? "POST" : "GET", url: "/superfish/api/library?projectId=" + projectId, body },
        { writeHead() {}, end(data) { result = JSON.parse(String(data)); } }, { principal: { kind: "owner" } });
      if (!result.ok) throw new Error(result.error.message);
      return result.data;
    };
    const save = (input, opts = {}) => api({ action: "save", projectId, input, ...opts });
    for (let i = 0; i < 3; i++) {
      const s = value(e.getSessionByHostId("dsh", "tide-sample-" + i + "-0"));
      value(await e.assignProjectRole({ projectKey: "tide", streamId: s.streamId, botId: s.botId,
        sessionUid: s.sessionUid, sessionTitle: s.title, assignedBy: owner, role: "leader" }));
    }
    value(e.writeMemory({ scopeKind: "project", scopeId: projectId, kind: "rule", title: "观测站时间与潮高单位",
      body: "潮位按米记录，现场日志统一标注 UTC+8。跨日观测需写明观测日期。", aiVisible: true, createdByKind: "human", createdById: owner }));
    const { sources, supported } = await api();
    const link = async (source, note) => save({ kind: "document", title: source.title, location: source.location,
      ref: { kind: source.kind, id: source.id }, note });
    if (supported) {
      await save({ kind: "credential", title: "海图服务 · API Key", location: "https://maps.tide.invalid", account: "coast-reader",
        environment: "试读", secret: "preview-only-map-key", note: "虚构凭据，仅用于本机体验。可用「指定会话」选择允许访问的成员。" });
      await save({ kind: "credential", title: "观测站 · 登录账号", location: "192.0.2.17", account: "tide-viewer", secret: "preview-only",
        note: "演示用账号，不能用于登录。", environment: "测试" }, { shared: true });
    }
    await save({ kind: "artifact", title: "手册 · 试读版导出", location: "D:\\Tide\\deliveries\\handbook.pdf", note: "交给校对组的 PDF 文件。" });
    await save({ kind: "dependency", title: "离线地图工具链", location: "/opt/tide/map-kit", environment: "构建机" });
    await save({ kind: "machine", title: "海湾观测站", location: "192.0.2.17", note: "通过测试网络连接，登录账号见同名凭据。", environment: "测试" });
    await save({ kind: "workspace", title: "潮汐手册源文件", location: "D:\\Tide\\handbook", environment: "本机" });
    await link(sources.find(s => s.kind === "memory"), "用于核对图例与时间格式。");
    await link(sources.find(s => s.kind === "project"), "引用项目目标，更新后在这里核对。");
    const doc = sources.find(s => s.kind === "vault" && s.location.endsWith("回归清单.md"));
    const entry = await link(doc, "手册发布前逐项核对。");
    await save({ kind: "document", title: "试读版验收清单", location: doc.location,
      note: "发布前请核对地图标注、夜间阅读体验与离线数据。", ref: { kind: doc.kind, id: doc.id } }, { id: entry.id, version: 1 });
  }
  const note = await post("ask",{requestId:"example-memory",text:"请记住，潮汐计划的试读版需要保留离线地图。"});
  await post("save",{...note.assistant.proposal,messageId:note.assistant.id});
  await post("save",{kind:"commitment",text:"一起核对潮汐手册的试读反馈",dueAt:new Date(Date.now()-60000).toISOString()});
  await post("save",{kind:"commitment",text:"整理地图图例与离线清单",dueAt:new Date(Date.now()+86400000).toISOString()});
  await post("ask",{requestId:"example-search",text:"查一下知识库里的潮汐观测"});
  await post("ask",{requestId:"example-project",text:"潮汐计划的工作线进展如何？"});
  console.log("Synthetic preview only:", dataDir);
  console.log('node scripts/preview-server.mjs --port 41993 --data-dir "'+dataDir+'"');
} finally {await h.disposeAsync();}
