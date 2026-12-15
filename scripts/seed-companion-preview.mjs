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
  const note = await post("ask",{requestId:"example-memory",text:"请记住，潮汐计划的试读版需要保留离线地图。"});
  await post("save",{...note.assistant.proposal,messageId:note.assistant.id});
  await post("save",{kind:"commitment",text:"一起核对潮汐手册的试读反馈",dueAt:new Date(Date.now()-60000).toISOString()});
  await post("save",{kind:"commitment",text:"整理地图图例与离线清单",dueAt:new Date(Date.now()+86400000).toISOString()});
  await post("ask",{requestId:"example-search",text:"查一下知识库里的潮汐观测"});
  await post("ask",{requestId:"example-project",text:"潮汐计划的工作线进展如何？"});
  console.log("Synthetic preview only:", dataDir);
  console.log('node scripts/preview-server.mjs --port 41993 --data-dir "'+dataDir+'"');
} finally {await h.disposeAsync();}
