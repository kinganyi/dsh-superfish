# 桌宠提醒导出（开发预览，默认关闭）

> Owner：`src/host/desktop-presence.ts`、`src/host/index.ts` 的 `SUPERFISH_DESKTOP_PRESENCE` 启动分支。2026-12-19 本地开发版，尚未发布 npm 版本。

SuperFish 作为唯一权威，把**已形成的、给主人的展示提醒**通过回环 HTTP 提供给本地桌宠外壳。它不搬移记忆/语料数据库，不把模型 Key 暴露给外壳，不允许外壳批准待办或改写注意力状态。桌宠端的独立 AGPL 适配位于同机单独的桌宠适配仓库，核心实现见其 `core/superfish-presence` 目录（按本机检出位置放置）。

## 启动与配对

在运行 DSH / SuperFish 插件前设置：

```powershell
$env:SUPERFISH_DESKTOP_PRESENCE = "1"
# 可选，默认 4317
# $env:SUPERFISH_DESKTOP_PRESENCE_PORT = "4317"
```

插件启动后只绑定 `127.0.0.1`，日志会打印回环地址与配对文件路径，例如 `<dataDir>/desktop-presence/pairing.json`。该文件含 `baseUrl`、`clientId`（默认 `desktop-pet`）与随机 Bearer 令牌，仅本机当前用户可读；同目录 `presence-token` 在重启间复用，`receipts.json` 存展示回执。**不要把配对文件或令牌提交到仓库、发群或写入日志。** 不设置该环境变量时导出端完全不启动。

桌宠 fork 的 Core 用 `SUPERFISH_PRESENCE_PAIRING_FILE` 指向本导出端日志给出的 `pairing.json` 路径即可自动读取回环地址、令牌和默认设备 ID；不必把密钥写入命令或仓库。它的 `docs/superfish/PRESENCE_BRIDGE.md` 也保留显式 `SUPERFISH_PRESENCE_URL`/`SUPERFISH_PRESENCE_TOKEN` 方式（两者同时设置时优先）。`pairing.json` 只用于本机两个进程配对，不可放进共享目录或发给他人。

## 导出什么与不导出什么

- 关注项（attention）只取 **targetKind=`human`、targetId=`owner`、deliveryMode=`immediate`、状态仍为 `open`/`delivered`/`escalated`** 的行；`approval`、`review`、`ready`、`stuck`、`alert` 映射为“待确认/待评审/待查看/受阻/提醒”。静默、摘要投递、已确认、已关闭、过期、定向给 BOT/频道/面板的行不导出。标题是固定安全文案，正文只取规范化后的 `reason` 截断至 240 字符。
- **陈旧 admission 提醒过滤**：仅当 `source_kind="admission"` 且 `source_id` 能在权威 `mem_admissions` 明确读到终态（`status` ∈ `rejected`/`published`/`admitted`/`withdrawn`，或 `ready_state` ∈ `decided`/`archived`）时，导出投影才跳过该提醒；仍待人工确认的 `proposed`+`brewing`/`ready` 以及非 admission 来源原样保留。查询走 `SuperfishEngine.getAdmissionDecisionState` → `StoragePort` 现有 SQLite 连接的单行只读主键查询，不新开连接、不写 `sf_attention` 或 `mem_admissions`（只影响导出投影）。记录缺失、字段未知或读取失败（含抛错）一律保守保留，绝不把读失败当终态。
- 到期约定：只取 `CompanionStore.dueCommitments(30)` 中未完成且已到期的 `commitment`，摘要是规范化后的约定文本截断至240字符；未来约定当前不提前弹。它们只是提醒投影，不会把 `done` 写成真。
- 不导出语料原文、知识库全文、记忆正文、模型上下文、令牌、文件路径或工具调用参数。`openTarget` 目前为 `null`，尚无回跳 DSH 路由，不在气泡里伪造外链。
- 会话提醒（`sessionAlerts`）沿用同一 `PresenceExportItem` 投影，只取 active 条目；摘要来自固定标题与受控字段，不导出 `cwd`、会话标题或原始请求。所有摘要（feed / snapshot / SSE / 卡片）以及日志、错误响应统一复用 `src/domain/presence-redact.ts`（基于 `domain/redact.ts` 的增强规则）脱敏凭据与绝对路径，普通文案保留。
- 每条来源修订号只由可见字段（类别/标题/摘要/优先级/创建时间/截止/过期）哈希得出。来源改变摘要或到期时间会重新提醒；仅投递状态、去重次数等非展示变化不会重复打扰。同一修订的 `shown`/`dismissed` 回执跨重启去重；回执是独立账本，不调用 `ackAttentionItem`/`dismissAttentionItem`，不改 SuperFish 待办或审批状态，也不给桌宠任何批准工具。

## 接口

仅回环、除配对令牌外无其他鉴权；除下文已移除的 `/v1/carrier/*` 外，缺少/错误 Bearer 返回401。所有响应 `no-store`。

| 方法与路径 | 作用 |
|---|---|
| `GET /v1/snapshot` | 当前投影、单调序号、实例 ID、生成时间 |
| `GET /v1/events?since=N&instance=ID` | SSE：`snapshot`、`upsert`、`remove`；同实例保留环可重放，旧于环/实例变了/首次连接给新快照；心跳注释 |
| `POST /v1/receipts` | 幂等记录 `{receiptId,clientId,itemId,itemRevision,action:"shown"|"dismissed"}`；相同请求返回 `duplicate:true`，同 ID 改内容拒绝；过期修订/不存在项目拒绝 |
| `GET /v1/receipts?clientId=<id>` | 读取该桌宠自己的展示回执账本 |

### 已移除：工具载体管理 HTTP 通道（Gate0）

配对监听器不再承载任何工具载体管理能力：`/v1/carrier` 及其下全部子路径（包括旧的 `status`、`provision`、`grant`、`revoke`、`invoke`）对任意 HTTP 方法都直接返回 `404 NOT_FOUND`，无论携带正确、错误还是缺失的 Bearer。该拒绝发生在鉴权与读取请求体之前，不调用任何管理回调，不读写数据库，也不产生授权、BOT、审计或任何其它状态变化。`DesktopPresenceExportOptions` 已移除 `carrierAdmin` 选项，`index.ts` 启动桌宠导出时也不再构造或注入 `createCarrierAdminService`。

`src/host/carrier-admin.ts` 的 `CarrierAdminService` 仅作为可信 owner 进程内可调用的库代码保留，未接到任何 HTTP 监听器；未来若提供受信管理界面需另行经主人批准接入。旧 `scripts/carrier-admin.mjs` 已改为停用桩：不读取配对文件、不发网络请求，任何参数（含 `--legacy-unavailable`、`--help`）都以退出码 1 输出 `{ "ok": false, "error": { "code": "LEGACY_ADMIN_UNAVAILABLE", ... } }`。普通 `/v1/snapshot`、`/v1/events`、`/v1/chat`、`/v1/chat/proposal`、`/v1/receipts` 均保持不变。负例回归见 `tests/carrier-admin.test.ts`。

## 对话桥（同一配对的第二能力；fork 已有实验性消费者）

`POST /v1/chat` 使用同一个回环地址与 Bearer 配对令牌，把一条桌宠对话交给 SuperFish 自己的 `HomeService.ask`（CompanionStore + 其 DSH 模型路由）。它不调用 `cortico-provider-coo`，不创建/读取 Coopanion 的 `PARTNER.md` 或 Git 记忆。宿主没有挂载 `home` 时返回503，绝不回退到别的模型。

请求 JSON：`{ "requestId": "稳定幂等键", "text": "1–4000字符", "threadId"?: "已有SuperFish对话", "previousId"?: "该对话最后一条assistant消息", "includeLocalHistory"?: false }`；正文上限64KiB。只有拥有配对令牌的本机客户端可调用，没有工具执行、审批或设置接口。

成功返回 `{ ok:true, turn:{ threadId, threadTitle, userId, assistantId, createdAt, text, model, localOnly, sources:[{kind,title,excerpt}], proposal, notice } }`。`model:null` 的确定性确认（如“记住：…”）不会调用模型；记忆/约定提案仍需主人另行确认，桥从不自动保存提案。续写同一对话时客户端带 `threadId`+`previousId`，过期 `previousId` 返回409；输入/请求幂等沿用 SuperFish 自己的 Companion 层，原请求重放不重复调用模型或写记录。`CompanionError` 映射为400/404/409，取消返回499；模型/内部失败只给通用502文案，不向桌宠泄露供应商异常内容。当前同一 SuperFish 实例仍一次只处理一个进行中的 Companion 回合，并发新回合返回409。

### 主人确认待处理建议：`POST /v1/chat/proposal`

同一回环地址与 Bearer 配对令牌。请求只接受 `{ "messageId": "SuperFish 自己回复的 assistantId", "decision": "save" | "dismiss" }`；不接收 `kind`/`text`/`dueAt` 或任意记忆写入。宿主从自己已经存储的那条 assistant 回复读取待确认建议，所以调用方无法偷换保存内容。仅支持记录类建议 `memory / commitment / reflection`；会改变 SuperFish 全局状态的 `quiet / theme` 建议返回400，仍需到主页确认。

成功 `{ ok:true, result }`：`save` 返回 `{decision:"saved", record:{id,kind,text,dueAt,done,createdAt,updatedAt,messageId,version}}`；`dismiss` 返回 `{decision:"dismissed",messageId}` 且不写记录。重复确认幂等返回同一记录/版本；已保存的建议再放弃返回409；未知/伪造 messageId 返回404；无待确认建议返回404；绑定失败401，宿主未接提案处理器503，超限413。`dismiss` 是明确不保存，不创建删除墓碑（原消息/提案仍留在聊天历史），主人之后在主页仍可决定保存。无鉴权写入与任意文本写入不开放。

验证：`node scripts/verify-desktop-chat.mjs`（需先 `node scripts/build.mjs`）真实宿主 bundle → HTTP `/v1/chat` → 自己的 HomeService/CompanionStore → 测试脚本模型。实测4回合：本地记忆提案0次模型调用并保持待确认；免鉴权401/虚构messageId404/非法decision400；通过 `/v1/chat/proposal` 确认时，即使调用方附加伪造 `kind/text` 也只保存 SuperFish 自己原提案的内容；重复确认幂等不新增记录或版本；已保存后再放弃409；另一条建议放弃不写记录。随后模型回合收到确认的记忆证据并引用；再下一回合同一线程带上了前序模型对话；自动重放没有重复模型调用；6条自有消息；旧 `previousId` 409。`verify:presence` 新增提案端点401/503/400断言通过。仅测试脚本替代模型，未调用任何真实模型/服务。fork 的本地实验性 `SUPERFISH_BRAIN=1` 已接上确认/放弃按钮并通过跨仓脚本模型测试（见其 `docs/superfish/BRAIN_MODE.md`），但旧 Cormini 配置/磁盘记忆/UI 与 CUA 尚未完整移除，不能把接口或实验模式说成完整换脑完成。

## 实测与未完成

- `node scripts/verify-desktop-presence.mjs`：投影过滤/截断/修订稳定性、admission 终态/待决/读取失败保守过滤、真实 HTTP 鉴权、回执幂等与不改源、原始 SSE 更新/移除、重启保留令牌与账本。当前 PASS。对应单测：`tests/desktop-presence-admission-freshness.test.ts`。
- 跨仓实测（本地临时脚本）：MIT SuperFish 导出端 → AGPL fork `SuperfishPresenceClient`/`SuperfishPresenceRuntime` 真实 HTTP/SSE，收到关注项与到期约定、分别回写3条 `shown`、来源修订重新提醒、来源处理后消失、最终投影0项。PASS。
- 已完成一次受主人费用授权的真实模型最小试跑（2026-12-19，隔离数据）：经当前 DSH 的 `magpie/group/deepseek-v4.1-flash` 子代理读取实际 SuperFish 提示，真实答复正确引用已保留的长期记忆 `[1]`、没有编造其它记录；但经子代理/文件代理往返约 101.9 秒，超过测试代理 50 秒等待，宿主按设计回退本地兜底。把同一完成文本在不再调用模型的情况下回放给真实宿主/Electron，宿主记为模型归属并绑定长期记忆来源，验证了解析与显示契约，**不等于实时真实模型验收通过**。该试跑只用文字，未进行语音/TTS/音效测试；主人不在电脑旁时已停止所有桌宠窗口与测试宿主。仍未做人工视觉/截图验收。fork 的实验性 `SUPERFISH_BRAIN=1`／粘性模式已消费本模块的提醒、对话与提案确认，真实 Electron 程序化打字、按钮确认和无环境变量重启已通过（限隔离端点）；旧磁盘 Key/旧记忆/旧 UI/CUA 源文件未移除，仍不是完整生产换脑或公开发行，见 fork 的 `docs/superfish/MVP_ACCEPTANCE.md`。
- 随后完成**真实 DSH Host 受支持直连追测 PASS（2026-12-19，headless 无界面无语音）**：重新构建当前 MIT `main` 后，在全新 scratch `DSH_HOME`/profile 中通过官方 `--patch` 叠加加载本地 `lib/index.js`，隔离数据库与后台 worker 全关。零付费探针确认真实 `ctx.llm.stream`、`magpie` provider、managed 凭据与原目录切换生效；真实 `/v1/chat` 经此真实 LLM 服务（非子代理/文件代理）1051ms 返回“收到”、`localOnly:false`、模型正确。真实 Host 内本地提案保存一条 memory（提案109ms model:null；确认15ms）后，开启隔离 profile `allowContext` 再问，真模型 **2652ms** 返回已保存的“潮汐航标在海岸东侧 [1]”，`sources` 为真实 `长期记忆` record，数据库记模型归属。中途两次无证据回答测试证明不合理的 allowContext=false 初始夹具会导致模型诚实说不知道，修正仅作用于 scratch profile；本轮共4个真实模型请求，计费金额本地无凭据、无生产数据/密钥输出。**本项证明当前 MIT `main` 经真实 DSH Host→真实 provider→自有长期记忆→带来源引用回答实时通过（headless HTTP）；仍未在真实 Electron 中重测实时真模型，也未做人工视觉/截图/发声验收。**证据在 fork `scratch/gui-live-direct-host-evidence.json`；实验 Host、临时数据库、令牌日志均已停止清理。
- **真实 Electron 实窗实时真模型追测 PASS（2026-12-19 11:00，明确静音）**：真实隔离 Electron 以 `--mute-audio` 启动，scratch config `sound=false`、各音效 false、volume0、speech=false、asr=false；程序化本机宠物页文字协议首问触发真实按钮确认并通知，真实 Host 自有 store 记 memory。第二问经真实 Host 真实 `magpie/group/deepseek-v4.1-flash` 返回自然答复并引用刚保存的“潮汐航标在海岸东侧 [1]”，Host DB 持久 `model` 与 `sources:[长期记忆 record]`；真实 Core 日志 `superfish-brain-reply-shown` 与 Host assistantId `cm_01MA63WAQAWVY5CQQN671F693T` 一致。旧运行继续尝试被 legacy-resume-blocked 拦截。证据 fork `scratch/gui-live-electron-real-model-evidence.json`；Electron/Host 与临时数据库、令牌日志均停/清。证明文本程序化协议的真实 Electron→真实 provider→自有长期记忆→带来源答复实时链路；**不是人工键鼠/截图/视觉验收，不声称实测实窗总延迟或音频硬件静音测量；全程无语音/TTS/音效测试。**
