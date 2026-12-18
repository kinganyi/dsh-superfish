# 桌宠提醒导出（开发预览，默认关闭）

> Owner：`src/host/desktop-presence.ts`、`src/host/index.ts` 的 `SUPERFISH_DESKTOP_PRESENCE` 启动分支。2026-12-19 本地开发版，尚未发布 npm 版本。

SuperFish 作为唯一权威，把**已形成的、给主人的展示提醒**通过回环 HTTP 提供给本地桌宠外壳。它不搬移记忆/语料数据库，不把模型 Key 暴露给外壳，不允许外壳批准待办或改写注意力状态。桌宠端的独立 AGPL 适配在本地 `I:\app\superfish-desktop-lab\core\superfish-presence`。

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
- 到期约定：只取 `CompanionStore.dueCommitments(30)` 中未完成且已到期的 `commitment`，摘要是规范化后的约定文本截断至240字符；未来约定当前不提前弹。它们只是提醒投影，不会把 `done` 写成真。
- 不导出语料原文、知识库全文、记忆正文、模型上下文、令牌、文件路径或工具调用参数。`openTarget` 目前为 `null`，尚无回跳 DSH 路由，不在气泡里伪造外链。
- 每条来源修订号只由可见字段（类别/标题/摘要/优先级/创建时间/截止/过期）哈希得出。来源改变摘要或到期时间会重新提醒；仅投递状态、去重次数等非展示变化不会重复打扰。同一修订的 `shown`/`dismissed` 回执跨重启去重；回执是独立账本，不调用 `ackAttentionItem`/`dismissAttentionItem`，不改 SuperFish 待办或审批状态，也不给桌宠任何批准工具。

## 接口

仅回环、除配对令牌外无其他鉴权；缺少/错误 Bearer 返回401。所有响应 `no-store`。

| 方法与路径 | 作用 |
|---|---|
| `GET /v1/snapshot` | 当前投影、单调序号、实例 ID、生成时间 |
| `GET /v1/events?since=N&instance=ID` | SSE：`snapshot`、`upsert`、`remove`；同实例保留环可重放，旧于环/实例变了/首次连接给新快照；心跳注释 |
| `POST /v1/receipts` | 幂等记录 `{receiptId,clientId,itemId,itemRevision,action:"shown"|"dismissed"}`；相同请求返回 `duplicate:true`，同 ID 改内容拒绝；过期修订/不存在项目拒绝 |
| `GET /v1/receipts?clientId=<id>` | 读取该桌宠自己的展示回执账本 |

## 实测与未完成

- `node scripts/verify-desktop-presence.mjs`：投影过滤/截断/修订稳定性、真实 HTTP 鉴权、回执幂等与不改源、原始 SSE 更新/移除、重启保留令牌与账本。当前 PASS。
- 跨仓实测（本地临时脚本）：MIT SuperFish 导出端 → AGPL fork `SuperfishPresenceClient`/`SuperfishPresenceRuntime` 真实 HTTP/SSE，收到关注项与到期约定、分别回写3条 `shown`、来源修订重新提醒、来源处理后消失、最终投影0项。PASS。
- 未做真实 Electron 窗口目视验收；Core 的 `dialog` 映射由假呈现器测试。当前仅“提醒直推”通车，**记忆/对话大脑仍是 Coopanion 原状**；真实换脑仍需停用其自有模型/记忆/CUA并接入 SuperFish 唯一上下文，不在本模块范围内，不得把本功能宣传为已换脑。
