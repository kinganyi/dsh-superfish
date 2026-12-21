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
