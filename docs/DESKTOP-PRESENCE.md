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

`src/host/carrier-admin.ts` 的 `CarrierAdminService` 仅作为可信 owner 进程内可调用的库代码保留，未接到任何 HTTP 监听器；未来若提供受信管理界面需另行经主人批准接入。旧 `scripts/carrier-admin.mjs` 已改为停用桩：不读取配对文件、不发网络请求，任何参数（含 `--legacy-unavailable`、`--help`）都以退出码 1 输出 `{ "ok": false, "error": { "code": "LEGACY_ADMIN_UNAVAILABLE", ... } }`。普通 `/v1/snapshot`、`/v1/events`、`/v1/chat`、`/v1/receipts` 均保持不变；`/v1/chat/proposal` 已在 Gate1 P1-1b 停用（任意方法/凭据一律 410 `DESKTOP_PROPOSAL_WRITE_RETIRED`，见下）。负例回归见 `tests/carrier-admin.test.ts`。

## 对话桥（同一配对的第二能力；fork 已有实验性消费者）

`POST /v1/chat` 使用同一个回环地址与 Bearer 配对令牌，把一条桌宠对话交给 SuperFish 自己的 `HomeService.ask`（CompanionStore + 其 DSH 模型路由）。它不调用 `cortico-provider-coo`，不创建/读取 Coopanion 的 `PARTNER.md` 或 Git 记忆。宿主没有挂载 `home` 时返回503，绝不回退到别的模型。

请求 JSON：`{ "requestId": "稳定幂等键", "text": "1–4000字符", "threadId"?: "已有SuperFish对话", "previousId"?: "该对话最后一条assistant消息", "includeLocalHistory"?: false }`；正文上限64KiB。只有拥有配对令牌的本机客户端可调用，没有工具执行、审批或设置接口。

成功返回 `{ ok:true, turn:{ threadId, threadTitle, userId, assistantId, createdAt, text, model, localOnly, sources:[{kind,title,excerpt}], proposal, notice } }`。`model:null` 的确定性确认（如“记住：…”）不会调用模型；记忆/约定提案仍需主人另行确认，桥从不自动保存提案。续写同一对话时客户端带 `threadId`+`previousId`，过期 `previousId` 返回409；输入/请求幂等沿用 SuperFish 自己的 Companion 层，原请求重放不重复调用模型或写记录。`CompanionError` 映射为400/404/409，取消返回499；模型/内部失败只给通用502文案，不向桌宠泄露供应商异常内容。当前同一 SuperFish 实例仍一次只处理一个进行中的 Companion 回合，并发新回合返回409。

### 已停用：桌宠配对提案写路径 `POST /v1/chat/proposal`（Gate1 P1-1b）

`DesktopPresenceExporter` 不再提供 `/v1/chat/proposal` 写路由，`DesktopPresenceExportOptions` 已移除 `decideProposal` 选项，`host/index.ts` 也不再注入 `decideDesktopProposal` / `home` 决策依赖。该路径**任意方法、任意 Bearer（正确配对/错误/缺失）**都在鉴权前直接返回 `410` 固定安全响应 `{ "ok": false, "error": { "code": "DESKTOP_PROPOSAL_WRITE_RETIRED", "message": "桌宠配对桥已停用提案确认，请到 SuperFish 主页确认或忽略。" } }`：不读取或解析请求体、不调用任何 home/store 回调、不读写数据库、不产生记录。`/v1/carrier/*` 仍按 Gate0 在鉴权前一律 404。

桌宠对话 `/v1/chat` 的 `final` 回复仍可携带 `proposal`（内容与来源不变，只读提示）；桌宠端只能展示/跳转，不得再调用已停用的写端点。普通 `memory / commitment / reflection` 建议的确认与忽略只在**主页受信 owner 会话**完成：`Home.tsx` / `Conversation.tsx` 的“核对并保存”经 Journal 的“确认保存”调用 owner-gated `POST /superfish/api/companion/save` → `CompanionStore.saveRecord`；新增的“忽略”按钮调用 owner-gated `POST /superfish/api/companion/proposal`（`{ messageId, decision: "dismiss" }`，由 `decideDesktopProposal` 校验已存 proposal）——与旧语义一致，不写记录、不设 tombstone，消息仍保持待确认，之后仍可点“查看建议”再保存。`quiet / theme` 设置建议仍走主页对应的偏好确认入口。非 owner（含桌宠 principal 或无 peer 的未认证本机请求）在面板路由被 403 `OWNER_REQUIRED` 拒绝。

`src/host/desktop-proposal.ts` 的 `decideDesktopProposal` / `parseDesktopProposalRequest` 仅保留为受信进程内纯函数（供主页 owner 路由与单测使用），不再被配对网络桥引用。

验证：`node scripts/verify-desktop-chat.mjs`（需先 `node scripts/build.mjs`）真实宿主 bundle → HTTP `/v1/chat` → 自己的 HomeService/CompanionStore → 测试脚本模型。实测：本地记忆提案0次模型调用并保持待确认；正确配对 Bearer、错误 Bearer、无 Bearer、非法 JSON 和伪造 `kind/text` 的 `POST /v1/chat/proposal` 一律 410 `DESKTOP_PROPOSAL_WRITE_RETIRED`，store 消息仍带原 `proposal`、`savedRecordId` 为空、`records` 零新增；随后 owner 主页会话经 `/companion/save` 保存原提案（重复确认幂等），并经 `/companion/proposal` 忽略另一条建议（不新增记录、原消息仍待确认）。随后模型回合收到确认的记忆证据并引用；再下一回合同一线程带上了前序模型对话；自动重放没有重复模型调用；6条自有消息；旧 `previousId` 409。`node scripts/verify-desktop-presence.mjs` 的提案端点 410 断言通过。`tests/desktop-proposal-retired.test.ts` 覆盖 410 负例与纯函数；`tests/home-proposal-owner.test.ts` / `tests/home-proposal-ui.test.ts` 覆盖主页 owner 确认、忽略与拒绝非 owner。仅测试脚本替代模型，未调用任何真实模型/服务。fork 的本地实验性 `SUPERFISH_BRAIN=1` 已接上旧确认/放弃按钮的历史记录见其 `docs/superfish/BRAIN_MODE.md`（Gate1 P1-1b 后该桌宠写端点已停用，fork UI 待改为主页确认）；旧 Cormini 配置/磁盘记忆/UI 与 CUA 尚未完整移除，不能把接口或实验模式说成完整换脑完成。

## 流式对话传输层（可选宿主回调；Gate1 P1-4c）

`DesktopPresenceExporter` 新增三条**同一回环地址 + 同一 Bearer 配对令牌**的窄路由；只有宿主主动注入回调时才可用。默认（未注入 `streamChat` / `resumeChatStream`）旧 `/v1/chat`、快照、SSE 与回执行为完全不变，`/v1/chat/proposal` 仍按 Gate1 P1-1b 在鉴权前一律 410 `DESKTOP_PROPOSAL_WRITE_RETIRED`：`POST /v1/chat/stream` → 501 `STREAM_UNAVAILABLE`（不调用任何回调/模型）；`GET /v1/chat/stream/:attemptId` → 404 `STREAM_NOT_FOUND`；`POST /v1/chat/cancel` → 404 `CANCEL_NOT_FOUND`。本层只做传输：**不接 `HomeService` wiring、不连 sqlite、不读写 attempt 账本、不启 UI/fork**；模型、持久化、缓冲 TTL 与终态权威仍由宿主自有。`/v1/carrier/*` 仍按 Gate0 在鉴权前一律 404。

### 宿主回调合同（`src/host/desktop-presence.ts` 导出）

```ts
// DesktopPresenceExportOptions 的可选新增字段（旧字段不变）：
streamChat?: (input: DesktopChatRequest, signal: AbortSignal) => Promise<DesktopChatStreamHandle>;
resumeChatStream?: (attemptId: string, afterSeq: number) => DesktopChatStreamHandle | null;
streamPollIntervalMs?: number;   // 默认 20ms，最小 1
streamWriteTimeoutMs?: number;   // 默认 5000ms，最小 1

interface DesktopChatStreamHandle {
  readonly attemptId: string; // ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$，与 CompanionTurnStreamBroker 一致
  readSince(afterSeq: number, maxEvents?: number): DesktopChatStreamReadResult | Promise<DesktopChatStreamReadResult>;
  cancel?(reasonCode?: string): unknown | Promise<unknown>;
  done?: Promise<unknown>;
  close?(): void;
}
interface DesktopChatStreamReadResult {
  readonly events: readonly unknown[];
  readonly nextSeq?: number;
  readonly terminal?: boolean | null;   // 同 Broker：流已终态，不代表本页已读完；也接受 terminal info 对象
  readonly gap?: string | { readonly code: string } | null;
}
```

- `streamChat`：`POST /v1/chat/stream` 先用原 `parseDesktopChatRequest` 校验同一请求体（`delivery` 恒为 `"desktop-pet"`）再调用。`signal` 仅在**尚未交接出 handle** 时因客户端断开而 abort；一旦 handle 返回并校验成功，客户端断开不再 abort，也不调用 `cancel`，后台回合继续，可经 GET 续读。
- `readSince(cursor, maxEvents)`：传输层每次请求最多 128 个事件。返回事件的 `seq` 必须严格等于 `cursor+1`（不得重复/回跳/跳号）；`nextSeq` 仅作参考，游标只按已校验的 `event.seq` 推进。`terminal` 是“流已产生终态”的粘性语义（适配 Broker 可直接映射 terminal info 是否存在）；传输层会持续排空直到一次空事件页才结束，所以多页终态历史不会被截断。`gap` 支持 `"STREAM_GAP"`、`"STREAM_EXPIRED"` 或 `{ code }`。
- 事件仅按可见白名单重新序列化：`started`、`text-delta`、`tool-status`、`usage`、`final`、`error`、`cancelled`；未知字段（如 `token`、`authorization`、`reasoning`）全部丢弃，嵌套 `sources`/`proposals`/`usage`/`actionCapabilities` 也只复制白名单字段。缺失必需字段、错误类型或非白名单事件视为协议错误，不输出伪 final。宿主仍须保证投影内容本身是安全可见层（本层不重写正文）。
- `close()`：只释放**本连接**的读取资源，不得取消回合或清除宿主回放缓冲；每个连接使用独立 reader handle。`done`：传输层仅监听它以把该句柄从 active-cancel registry 移除（成功/拒绝均移除），HTTP writer 不 await 它。
- 将来桥接 `CompanionTurnStreamBroker` 时由宿主做薄适配：`readSince` 调 `broker.readSince(attemptId, afterSeq, { max: maxEvents ?? 128 })` 并附带 `terminal`（由 `info(attemptId)?.terminal` 或返回的 terminal 字段得出）；`cancel` 包装该 attempt 的取消原语；`close` 只清本 reader；`done` 可省或接宿主回合结束信号。本模块不 import Broker/sqlite。

### 路由与错误码

- `POST /v1/chat/stream`
  - 顺序：Bearer 鉴权 → JSON ≤64KiB → `parseDesktopChatRequest` →（未注入 `streamChat` → 501 `STREAM_UNAVAILABLE`）→ `await streamChat(input, signal)` → 校验 handle（`attemptId` 合法、`readSince` 为函数、可选 `cancel`/`close`/`done` 类型正确；否则 502 `STREAM_UNAVAILABLE`）→ 写 200 前先做首读 `readSince(0, 128)`。
  - 200 响应头：`Content-Type: application/x-ndjson; charset=utf-8`、`Cache-Control: no-store`、`X-Accel-Buffering: no`（沿用原安全头）。每行一帧：`{"type":"event","attemptId":"…","event":{"seq":N,"type":"…",…白名单字段}}`，无其它字段，UTF-8 JSON 转义换行，末尾 `\n`。
  - 首读 `gap`：`STREAM_GAP`→409 `STREAM_GAP`；`STREAM_EXPIRED`→409 `STREAM_EXPIRED`；其它→404 `STREAM_NOT_FOUND`；均为原 `{ok:false,error:{code,message}}` JSON 形状，不输出 NDJSON/伪 final。首读抛错按 `STREAM_*` code 映射（`STREAM_EXPIRED`/`STREAM_GAP`/`STREAM_CONFLICT`/`STREAM_TERMINAL`→409、`STREAM_NOT_FOUND`→404、`STREAM_INVALID`→400、`STREAM_CAPACITY`/`STREAM_SLOW_CONSUMER`→503、`STREAM_EVENT_TOO_LARGE`/`STREAM_LISTENER_FAILED`→502）。
  - `streamChat` 抛出带 `code` 的已知错误按上表映射；其它任何异常→502 `STREAM_UNAVAILABLE`。响应只给固定安全文案，绝不回显 `error.message`；日志经原 `logErrorText`（`redactPresenceText`）脱敏，不记录 token/Authorization。
  - 200 之后的读错误或 gap 输出**终态帧** `{"type":"stream-error","attemptId":"…","code":"STREAM_GAP"|"STREAM_EXPIRED"|"STREAM_NOT_FOUND"|"STREAM_INVALID"|"STREAM_UNAVAILABLE"}` 后 end；绝不追加 `final`。重复/回跳/跳号 seq → `stream-error` `STREAM_INVALID`（首读即发现则 502，无事件行输出）。
  - 背压：`res.write` 返回 false 时等 `drain`，超过 `streamWriteTimeoutMs` 或连接关闭则销毁本连接、清 timer、`handle.close()`；**不 `handle.cancel()`**。只在无新事件时按 `streamPollIntervalMs` 等待，有事件时立即继续读；不另建无限事件队列。
- `GET /v1/chat/stream/:attemptId?afterSeq=N`
  - 校验 attemptId（不合法 400 `INVALID_ATTEMPT_ID`）与 `afterSeq`（省略=0；仅十进制数字、≤16 位、非负安全整数；否则 400 `INVALID_SEQUENCE`）。未注入 `resumeChatStream` 或返回 null → 404 `STREAM_NOT_FOUND`；回调抛错按上表安全映射。
  - 以 `afterSeq` 调 `resumeChatStream` 取 handle（`attemptId` 必须等于 URL，否则 502 `STREAM_UNAVAILABLE`）；**不调用 `streamChat`/模型**。首读与 gap 映射同 POST（409 `STREAM_GAP`/`STREAM_EXPIRED`；未知 gap→404 `STREAM_NOT_FOUND`）；成功后同 NDJSON 只推 `seq > afterSeq` 的事件。连接后 gap → 终态 `stream-error` 帧后 end。
  - active registry 已有该 attempt 的句柄时 GET 不覆盖（取消仍作用于原 streamChat 句柄）；不存在且 resume 句柄合法时会登记（若提供 `cancel` 即可取消）。
- `POST /v1/chat/cancel`
  - 鉴权 + JSON ≤8KiB；正文**只接受** `{ "attemptId": "<合法 attemptId>" }`；多余键/其它类型/非法 ID→400 `INVALID_CANCEL`，坏 JSON→400 `INVALID_JSON`，超限→413 `BODY_TOO_LARGE`。
  - 在 active registry 找到该 attempt 且 handle 有 `cancel` → `await handle.cancel("owner_cancelled")` → 200 `{ok:true}`。不调用该 handle 的其它方法，不接受客户端 `reasonCode` 或任何其它控制/管理动作。
  - 未知/已终态/无 `cancel` 方法→404 `CANCEL_NOT_FOUND`；抛 `CANCEL_CONFLICT`→409、`CANCEL_NOT_FOUND`→404（并移除该句柄）、`CANCEL_INVALID`→400、`CANCEL_CAPACITY`→503，其它→502 `CANCEL_UNAVAILABLE`（固定文案、日志脱敏）。成功不立即移除句柄，因此重复取消会再次调用句柄的幂等 `cancel()`；`done` settle 或观察到终态后移除，之后取消→404。

### Active registry 与生命周期

- `streamChat` 返回且校验通过的 handle 按 `attemptId` 存入 exporter 的有界小 registry（最多 128 条；超出淘汰最旧，仅用于显式取消）。终态被观察到并排空后、`done` settle 后（按句柄身份比较，避免误删新句柄）或同 attempt 新句柄替换时移除。
- 客户端断开只会停止本连接 writer、清 timer、调 `close()`；不调用 `cancel`，不 abort 已交接的 signal；registry 保留该 handle，所以显式取消仍可作用于它，GET 仍可经宿主的 `resumeChatStream` 从 `afterSeq` 续读。后台回合由宿主继续推进，TTL/淘汰与终态由宿主/Broker 拥有；恢复时过期或缺口返回 409/404 安全错误，不伪造 final。
- 观察到终态后 active registry 移除（之后 cancel→404）；缓冲中的终态事件是否还能经 GET 重放完全取决于宿主的 `resumeChatStream`，与 cancel registry 解耦。`stop()` 会唤醒并停止所有活跃 writer、清空 registry（不 cancel 回合），原 SSE 清理不变。

### 传输层验证（不调真实模型，不接 HomeService）

`tests/desktop-chat-stream-http.test.ts`（真实回环监听 + fake handle + Node `fetch`，26 例）：401、未注入 501/404、非法/超大 body 400/413 且不调 `streamChat`、NDJSON 顺序/响应头/字段白名单、实时增量、跨 300+ 事件多读页终态排空且 seq 不重不漏、非粘性 terminal 兼容、错误安全映射、POST/GET 初始 gap（409/409/404）与连接后 `stream-error`（不伪 final）、afterSeq 续读/默认 0/越界非法值 400/未知 404、重复/跳号 seq 拒绝、显式取消仅目标/重复幂等/CANCEL_* 映射/非法请求、断开不 cancel 且 signal 不 abort、断开后 registry 仍可取消及 GET 续读、并发 attempt 隔离、carrier 仍 404 且旧 `/v1/chat` JSON 不变、慢客户端背压超时销毁连接且可续读、`stop()` 清 reader 不 cancel、交接前断开 abort signal、token 不入帧/错误/日志。仅测试 fake，不调用任何真实模型/服务。

## 实测与未完成

- `node scripts/verify-desktop-presence.mjs`：投影过滤/截断/修订稳定性、admission 终态/待决/读取失败保守过滤、真实 HTTP 鉴权、回执幂等与不改源、原始 SSE 更新/移除、重启保留令牌与账本。当前 PASS。对应单测：`tests/desktop-presence-admission-freshness.test.ts`。
- 跨仓实测（本地临时脚本）：MIT SuperFish 导出端 → AGPL fork `SuperfishPresenceClient`/`SuperfishPresenceRuntime` 真实 HTTP/SSE，收到关注项与到期约定、分别回写3条 `shown`、来源修订重新提醒、来源处理后消失、最终投影0项。PASS。
- 已完成一次受主人费用授权的真实模型最小试跑（2026-12-19，隔离数据）：经当前 DSH 的 `magpie/group/deepseek-v4.1-flash` 子代理读取实际 SuperFish 提示，真实答复正确引用已保留的长期记忆 `[1]`、没有编造其它记录；但经子代理/文件代理往返约 101.9 秒，超过测试代理 50 秒等待，宿主按设计回退本地兜底。把同一完成文本在不再调用模型的情况下回放给真实宿主/Electron，宿主记为模型归属并绑定长期记忆来源，验证了解析与显示契约，**不等于实时真实模型验收通过**。该试跑只用文字，未进行语音/TTS/音效测试；主人不在电脑旁时已停止所有桌宠窗口与测试宿主。仍未做人工视觉/截图验收。fork 的实验性 `SUPERFISH_BRAIN=1`／粘性模式已消费本模块的提醒、对话与提案确认（历史记录；Gate1 P1-1b 后桌宠配对提案写端点已停用，旧 fork 按钮需改走主页确认），真实 Electron 程序化打字、按钮确认和无环境变量重启已通过（限隔离端点）；旧磁盘 Key/旧记忆/旧 UI/CUA 源文件未移除，仍不是完整生产换脑或公开发行，见 fork 的 `docs/superfish/MVP_ACCEPTANCE.md`。
- 随后完成**真实 DSH Host 受支持直连追测 PASS（2026-12-19，headless 无界面无语音）**：重新构建当前 MIT `main` 后，在全新 scratch `DSH_HOME`/profile 中通过官方 `--patch` 叠加加载本地 `lib/index.js`，隔离数据库与后台 worker 全关。零付费探针确认真实 `ctx.llm.stream`、`magpie` provider、managed 凭据与原目录切换生效；真实 `/v1/chat` 经此真实 LLM 服务（非子代理/文件代理）1051ms 返回“收到”、`localOnly:false`、模型正确。真实 Host 内本地提案保存一条 memory（提案109ms model:null；确认15ms）后，开启隔离 profile `allowContext` 再问，真模型 **2652ms** 返回已保存的“潮汐航标在海岸东侧 [1]”，`sources` 为真实 `长期记忆` record，数据库记模型归属。中途两次无证据回答测试证明不合理的 allowContext=false 初始夹具会导致模型诚实说不知道，修正仅作用于 scratch profile；本轮共4个真实模型请求，计费金额本地无凭据、无生产数据/密钥输出。**本项证明当前 MIT `main` 经真实 DSH Host→真实 provider→自有长期记忆→带来源引用回答实时通过（headless HTTP）；仍未在真实 Electron 中重测实时真模型，也未做人工视觉/截图/发声验收。**证据在 fork `scratch/gui-live-direct-host-evidence.json`；实验 Host、临时数据库、令牌日志均已停止清理。
- **真实 Electron 实窗实时真模型追测 PASS（2026-12-19 11:00，明确静音）**：真实隔离 Electron 以 `--mute-audio` 启动，scratch config `sound=false`、各音效 false、volume0、speech=false、asr=false；程序化本机宠物页文字协议首问触发真实按钮确认并通知，真实 Host 自有 store 记 memory。第二问经真实 Host 真实 `magpie/group/deepseek-v4.1-flash` 返回自然答复并引用刚保存的“潮汐航标在海岸东侧 [1]”，Host DB 持久 `model` 与 `sources:[长期记忆 record]`；真实 Core 日志 `superfish-brain-reply-shown` 与 Host assistantId `cm_01MA63WAQAWVY5CQQN671F693T` 一致。旧运行继续尝试被 legacy-resume-blocked 拦截。证据 fork `scratch/gui-live-electron-real-model-evidence.json`；Electron/Host 与临时数据库、令牌日志均停/清。证明文本程序化协议的真实 Electron→真实 provider→自有长期记忆→带来源答复实时链路；**不是人工键鼠/截图/视觉验收，不声称实测实窗总延迟或音频硬件静音测量；全程无语音/TTS/音效测试。**
