# 首条只读能力与 owner 确认通道的隔离真实验收（2026-12-22 07:03）

结论：真实隔离 DSH + owner cookie + 克隆生产库 + 真实 host wiring 下 **41 PASS / 0 FAIL**（报告位于 fork `scratch/r1-boundary/R1-CAPABILITY-E2E.md`）。仅证明宿主只读 Gateway/owner 确认样例可用；**模型工具循环未接，她不能自行调用工具**。

- 构建：MIT clean `944eb5f`，build-stamp `2.11.0+944eb5f` dirty=false；新隔离 profile `r1-capability`，克隆生产库 schema30→33；无模型/外网调用。
- 初始/鉴权：owner GET 200 no-store 恰1条内置能力 `superfish:builtin.system_status.v1`（`cp_01MADD2EWQR39BYK374CT5KZ83`），read/idempotent/none_read/productionReady，ownerConfig null。POST 的真实 `capabilityId` 是宿主生成的 `cp_...`，不是 stableKey；stableKey 直传按设计400。无cookie/配对Bearer的GET/configure/invoke实际入站401，6次拒绝后DB/计数零变。
- 未配置 invoke：403 CAPABILITY_DENIED，审计 denied/DISABLED(cfg0)，无 started/executed，handler 0次、无配置写入。
- owner configure v1：enabled=true、allowAuto=false、allowedScopes=["global:read"]、expectedConfigVersion=0 → 200；GET configVersion=1、budget/expires null、configuredBy=owner；DB 1条owner config、2条policy audit(register+configure)。
- 无效门禁：缺confirm/confirm:false/通配global:*/伪造actor/伪造ownerId→400 CAPABILITY_INVALID、0新行；未知能力404；pairing Bearer入站401零写；错scope global:write→403 CAPABILITY_DENIED仅新增denied/SCOPE_DENIED(cfg1)；全部0 handler/0 started/0 executed。
- 正式invoke 两次：相同 `{capabilityId,scope:"global:read",confirm:true}` 均200 executed，output精确 `{service:"superfish",companion:"online",readOnly:true}`、`executedVia="owner_confirmed"`；每次新增started→executed两行均OWNER_CONFIRMED/cfg1；args_digest=sha256("{}")、result_digest=sha256(canonical output)、resultBytes=60；真实handler执行2次。
- 预算：owner配置v2 budget maxCallsPerWindow=1,windowSeconds=60；第三次invoke→429 CAPABILITY_BUDGET_EXCEEDED，只新增budget_exceeded行，0 started/executed、handler不再执行。最终invocations 7行、owner_configs 2、policy audit 3；无输出正文/scope/args/token秘密；history/audit newest-first正确。
- 真实Edge UI（1574×907）：工具能力卡片显示「仅宿主只读通道 · 对话未接入」、顶部对话未接入提示、按钮「测试只读读取」；点击打开inline二次确认（不会发送给模型，不自动调用；**未实际点击确认**，只点取消，0 POST/invoke，DB仍7行）。观察到Home「工具能力」按钮初始rect y=1287在首屏之外，需滚动；测试只读按钮在modal内也需滚动，属UX观察非功能阻断。
- 清理/生产零改：隔离DSH/Edge停，4394/4397关闭无残留；生产PID不变、生产DB 2threads/44messages/8attempts/8runs、capability registry/owner_configs/audit全0（旧schema30、无invocations表），config sha未改；token/cookie扫描0命中；MIT/fork clean未改tracked。
- 未做：真实模型工具声明/tool-call loop、工具结果回填、owner-confirm写/外发审批、真实载体、生产启用/点击验收。

## 追加：工具栏可见性修复与真实UI确认闭环（MIT 0166218，2026-12-22 07:14）

报告：fork `scratch/r1-boundary/R1-TOOLBAR-CAPABILITY-UI-E2E.md`；机器校验 **38 PASS / 0 FAIL**。全新隔离 `r1-toolbar-ui` + 生产备份克隆 + 真实DSH + headless Edge 1574×907；无模型/外网调用。

- 布局：主页面工具栏六按钮顺序 `历史对话 / 记录 / 主页对话设置 / 她的自我 / 核心记忆 / 工具能力`，全部 y=386.9、bottom=419.9 < 907，elementFromPoint命中自身；scrollY=0时依次 toolbar 386.9–419.9、composer 427.9–548.9、quick prompts 564.9–599.9、inbox 627.9–1155.7、desk 1179.7–1309.7，pairwise overlaps=[]；之前工具能力在y=1287的问题已消失。截图 `scratch/r1-boundary/toolbar-ui/evidence/home-1574x907.png`。
- 真实UI配置：打开「工具能力」仅一条卡片“SuperFish 运行状态（只读）”，顶部“当前版本尚未开放对话中的工具调用；以下配置用于未来受权 Gateway 的访问策略，不会让她自动调用工具。”、初始 `未配置 · 默认停用` / `仅宿主只读通道 · 对话未接入`；勾enabled、不勾allowAuto、scope填`global:read`，提交恰好1条 POST configure→200（body enabled:true,allowAuto:false,allowedScopes:["global:read"],budget:null,expiresAt:null,note:null,expectedConfigVersion:0；budget:null是合法空可选字段映射DB NULL，不是bug）；notice“已保存工具能力配置。”，card `已启用` v1，出现“测试只读读取”。DB owner_configs=1/budget_json NULL，capability_audit=2，invocations=0。
- 真实UI确认执行：点击“测试只读读取”→inline原文“仅由你在宿主 Gateway 执行一次只读读取，不会发送给对话模型，不自动调用；计一次预算。”、预填scope global:read；此刻 invocations=0。点击“确认执行一次只读读取”→真实busy“正在执行只读读取…”/disabled/aria-busy=true→约274ms成功：notice“已由主人确认执行一次只读读取。”、`只读读取结果`、`已执行一次`、`执行通道：主人确认（owner_confirmed）`、输出JSON `{service:"superfish",readOnly:true,companion:"online"}`、audit `ci_01MADDX1ZFYYKG0R2FZYYQKRRA`、耗时0ms。截图 `capability-confirm.png`/`capability-success-full.png`。
- 网络/审计：CDP恰1条 POST configure(200)+1条 POST invoke-readonly(200)，invoke body精确`{capabilityId,scope:"global:read",confirm:true}`；DB invocations恰2行：started+executed共享attempt `ci_01MADDX1ZDBKSKK8XCBDJPV0YB`，均OWNER_CONFIRMED/cfg1；executed id `ci_01MADDX1ZFYYKG0R2FZYYQKRRA`、result_bytes=60、result_digest=215190f6121dcd0479ad2949b983f8025fed5b8504012400c523af01b08b665d（sha256 canonical output）、args_digest=sha256("{}")；started无result；审计无output/scope/args/token列/明文；handler实际1次。owner_configs仍v1/budget NULL；records=4/self=0/core=0/messages=44/attempts=8/modelRuns=8不变。
- 无误导按钮：实际可操作按钮仅保存配置/加载历史/加载审计/测试只读读取/确认执行一次只读读取/取消；无“运行工具/运行/对话可调用”。测试harness原30断言有1条过严（要求configure body无budget键），独立校验按budget:null语义通过，非产品bug。
- 清理/生产零改：隔离DSH/Edge停、4394/4398关闭无残留；生产PID/DB/config未改，DB仍2/44/8/8、capability各表0、旧schema30无invocations表；token/cookie扫描0命中；MIT/fork未改tracked。
- 结论：工具发现→配置→二次确认→只读执行→审计的真实 UI 闭环成立；模型工具循环仍未接，她不能自行调用工具。
