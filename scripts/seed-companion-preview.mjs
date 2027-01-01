#!/usr/bin/env node
/** Generate a fresh, synthetic preview. No path parameter, model, production copy or live host. */
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_DIR } from "./toolchain.mjs";
import { applyForTest } from "../lib/index.js";

const owner = "owner";
const root = join(PLUGIN_DIR, ".tmp");
mkdirSync(root, {recursive:true});
const dataDir = mkdtempSync(join(root, "project-library-"));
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
  const project = value(e.createProject({key:"example-project",name:"示例项目 · 资料管理",type:"mixed"},owner));
  value(e.saveProjectGoal("example-project","项目资料整理说明","把项目中的常用资料、环境说明和交付物整理成一份方便查阅的项目说明。\n\n1. 整理项目资料\n2. 核对引用来源\n3. 试读与校对",owner));
  const groups = [
    ["需求与验收","需求说明","验收标准","范围说明","交付清单","功能清单","边界条件","变更记录"],
    ["项目计划","里程碑","任务分工","进度跟踪","风险登记","周报模板","会议纪要","复盘记录"],
    ["架构设计","系统概览","模块划分","接口约定","数据模型","流程图","部署架构","设计评审"],
    ["开发指南","环境搭建","编码规范","分支管理","依赖说明","配置说明","调试方法","常见问题"],
    ["测试与发布","测试计划","测试用例","回归清单","版本说明","发布步骤","回滚预案","上线检查"],
    ["运维手册","部署说明","监控告警","日志排查","备份恢复","权限管理","巡检清单","故障处理"],
    ["用户文档","快速上手","功能说明","操作指南","使用示例","术语表","变更日志","反馈渠道"],
    ["设计资料","视觉规范","界面说明","原型索引","文案规范","素材清单","参考资料","交付目录"],
    ["团队协作","例会议程","决策记录","待办清单","评审记录","知识分享","交接说明","资料归档"],
  ];
  const files = groups.flatMap(([category,...rest],i)=>[category,...rest].map((title,j)=>{
    const neighbors = [category,rest[j%6],rest[(j+2)%6],groups[(i+1)%groups.length][j]];
    return {
      relPath: "项目文档/"+title+".md", aiVisible:true,
      content:"---\ntags: [示例项目, "+category+"]\n---\n# "+title+"\n\n示例项目 · 示例资料\n\n本页收录「"+category+"」的第 "+(j+1)+" 项。编辑时请核对数据日期、引用出处及插图版本。\n\n相关页面 "+neighbors.filter(n=>n!==title).map(n=>"[["+n+"]]").join("、"),
    };
  }));
  value(e.ingestVaultBatch({sourceKind:"markdown",sourceLabel:"示例项目 · 项目文档",files,actorId:owner}));
  const crew = ["示例项目经理","示例交互设计","示例工程","示例内容","示例测试"].map(name=>value(e.createBot({name,whenText:"示例项目团队"},owner)));
  const anchors = [];
  for (const [i,[name,...topics]] of groups.entries()) {
    const bot = crew[i%crew.length];
    const fn = value(e.createFunction({slug:"sample-library-"+i,name,summary:"负责"+name+"与项目文档维护",covers:["示例项目",name],status:"draft"},owner));
    const notes = topics.map((title,j)=>value(e.writeMemory({
      scopeKind:"bot",scopeId:bot.botId,kind:"lesson",title:name+" · "+title,
      body:"示例复盘 / "+name+"\n\n核对"+title+"时，同时检查"+topics[(j+1)%6]+"。如有变更，标出来源并更新相关项目文档。",aiVisible:true,
      createdByKind:"human",createdById:owner,
    })).entry.entryId);
    value(e.createFunctionRevisionDraft(fn.functionId,{body:"# "+name+"\n\n试读版操作流程",memEntryId:notes[0]},owner));
    const link = (fromEntryId,toEntryId)=>value(e.linkMemories({fromEntryId,toEntryId,rel:"related",createdBy:owner}));
    for (let j=1;j<6;j++) {link(notes[0],notes[j]);if (j>1) link(notes[j-1],notes[j]);}
    if (anchors.length) link(anchors.at(-1),notes[0]);
    anchors.push(notes[0]);
  }
  for (const [i,[name,...titles]] of [
    ["交互与视觉","页面布局与标注","深色模式体验","窄屏操作"],
    ["应用开发","离线检索","书签同步"],
    ["内容验收","资料核对","项目文档试读"],
  ].entries()) {
    const stream = value(e.createStream({projectKey:"example-project",name,weight:[40,35,25][i],actorId:owner}));
    for (const [j,title] of titles.entries()) {
      const sessionId = "library-sample-"+i+"-"+j;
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
      const s = value(e.getSessionByHostId("dsh", "library-sample-" + i + "-0"));
      value(await e.assignProjectRole({ projectKey: "example-project", streamId: s.streamId, botId: s.botId,
        sessionUid: s.sessionUid, sessionTitle: s.title, assignedBy: owner, role: "leader" }));
    }
    value(e.writeMemory({ scopeKind: "project", scopeId: projectId, kind: "rule", title: "测试服务器地址与端口规范",
      body: "测试服务器统一记录 IP 地址、端口、环境、用途与负责人；跨环境使用时须注明环境和测试日期。", aiVisible: true, createdByKind: "human", createdById: owner }));
    const { sources, supported } = await api();
    const link = async (source, note) => save({ kind: "document", title: source.title, location: source.location,
      ref: { kind: source.kind, id: source.id }, note });
    if (supported) {
      await save({ kind: "credential", title: "地图接口服务 · API Key", location: "https://maps.example.invalid", account: "map-api-client",
        environment: "试读", secret: "preview-only-map-key", note: "虚构凭据，仅用于本机体验。可用「指定会话」选择允许访问的成员。" });
      await save({ kind: "credential", title: "测试服务器 · 登录账号", location: "192.0.2.17", account: "test-server-user", secret: "preview-only",
        note: "演示用账号，不能用于登录。", environment: "测试" }, { shared: true });
    }
    await save({ kind: "artifact", title: "项目说明 · 试读稿导出", location: "D:\\Example\\deliveries\\project-guide.pdf", note: "交给校对组的 PDF 文件。" });
    await save({ kind: "dependency", title: "构建工具链", location: "/opt/example/tools-kit", environment: "构建机" });
    await save({ kind: "machine", title: "测试服务器", location: "192.0.2.17", note: "通过测试网络连接，登录账号见同名凭据。", environment: "测试" });
    await save({ kind: "workspace", title: "项目文档源文件", location: "D:\\Example\\documents", environment: "本机" });
    await link(sources.find(s => s.kind === "memory"), "用于核对测试服务器地址与端口规范。");
    await link(sources.find(s => s.kind === "project"), "引用项目目标，更新后在这里核对。");
    // A personal vault row is not a project reference until the owner links it.
    const checklist = { kind: "document", title: "回归清单", location: "项目文档/回归清单.md" };
    const entry = await save({ ...checklist, note: "项目文档发布前逐项核对。" });
    await save({ ...checklist, title: "试读版验收清单", note: "发布前请核对页面标注、深色模式体验与离线数据。" },
      { id: entry.id, version: 1 });
    // O-01 browser fixture: a legacy ordinary resource saved before 2922e2a (shared=false).
    const legacy = await save({ kind: "machine", title: "历史单独授权资料", location: "legacy.example.invalid", environment: "测试",
      note: "仅用于核对历史未共享普通资料的显示与恢复。" });
    const legacyRow = e.storage.controlDb.prepare("SELECT metadata FROM sf_library_items WHERE id=?").get(legacy.id);
    const legacyMeta = JSON.parse(String(legacyRow.metadata));
    for (const itemLink of legacyMeta.links) itemLink.shared = false;
    e.storage.controlDb.prepare("UPDATE sf_library_items SET metadata=? WHERE id=?").run(JSON.stringify(legacyMeta), legacy.id);
  }
  const note = await post("ask",{requestId:"example-memory",text:"请记住，示例项目的试读版需要保留离线检索。"});
  await post("save",{...note.assistant.proposal,messageId:note.assistant.id});
  await post("save",{kind:"commitment",text:"一起核对项目文档的试读反馈",dueAt:new Date(Date.now()-60000).toISOString()});
  await post("save",{kind:"commitment",text:"整理格式说明与离线检查清单",dueAt:new Date(Date.now()+86400000).toISOString()});
  await post("ask",{requestId:"example-search",text:"查一下知识库里的项目资料"});
  await post("ask",{requestId:"example-project",text:"示例项目的工作线进展如何？"});
  console.log("Synthetic preview only:", dataDir);
  console.log('node scripts/preview-server.mjs --port 41993 --data-dir "'+dataDir+'"');
} finally {await h.disposeAsync();}
