# SuperFish 架构梳理与归并记录

2026-12-16 · 源码基线 `38b600e` · 候选实现 `0c2a9a9`

## 结论

最危险的重复出现在同一事实的多个定义和同一路径的多套缝合逻辑。一个字段在服务端新增可空值，面板的手写声明可能仍然承诺必填。工具和面板分别解码同一批分析结果，可能把不同的作用域写进同一张表。本轮优先归并这些路径，同时把「谁发起、谁可读、谁可写、何时打开数据库」留给原本负责它们的模块。

检查覆盖客户端、主机适配、应用服务、领域、SQLite 存储和验证脚本。方法包括 TypeScript 语法树比对、双向类型检查、实际调用路径复核、数据库回归、两套运行时加载和浏览器交互。构建检查扫描源码 233 份，分层检查覆盖 211 份文件。两者口径不同。一次静态扫描不能保证语义相近的实现已全部找到。

## 变更与保留边界

| 责任 | 统一定义或实现 | 已依赖的调用方 | 保留差异的原因 |
| --- | --- | --- | --- |
| 面板数据结构 | `src/domain/*` 的视图及结果类型 | `src/client/api.ts` 保持 38 个原有 DTO 导出名，改用类型引用 | 不在浏览器引入服务端运行时代码。不改变 HTTP 序列化。 |
| 导航、偏好与请求 | `client/navigation.ts`、`preferences.ts`、`utils/requestId.ts` | 应用框架、缓存、设置、项目讨论和主页 | 私人接口跳过通用 GET 缓存，原有页面仍可使用缓存。 |
| 消息列表与输入 | `client/hooks/useConversationScroll.ts`、现有键盘和输入控件 | 项目推进小组、主页及其快捷入口 | 共用贴底、未读与尺寸观察。历史分页位置、讨论组、成员唤醒、图片、个人档案各归所属界面。 |
| 项目附件 | `domain/room-attachments.ts` | 客户端 ChatComposer 和主机 room-attachment-validation | 数量、允许格式和长度统一。真实字节、签名与请求边界继续在主机校验。 |
| 原生工具 | `host/steering-tools.ts` 的 buildBaseToolDefinitions 和角色检查，`host/tool-registry.ts` 组合完整清单 | 旧注册入口、统一注册、可注入的记忆工具 | 兼容入口保持原有工具集，完整入口再加职能工具。授权始终用实际调用者身份，保留跨项目、串话与递归上限防护。 |
| 分析结果 | `host/analysis-report.ts`、`domain/decision-evolution.ts` | 原生分析工具、HTTP 分析报告、AnalysisRunner、M2/M4 | 共享字段筛选、候选种类、标签和任务映射。批次、发起者、会话、默认 scope 由各适配器绑定。严格写入与宽容解析分别处理。 |
| 文件采集 | `app/adapters/jsonl-backfill.ts` 的 scanJsonlFile | Codex、Claude Code、WorkBuddy | 共享字节和行检查点、批次进度、异常行、未写完的尾行、取消与重新扫描。各自保留目录发现、事件解码、会话归属、子链和删除语义。其他格式继续单独实现。 |
| 语料检索 | `storage/corpus-v3-store.ts` 的 appendSearchFilters、mapSearchHit 等 | 热库和冷卷检索 | 过滤和行映射一致。数据库打开方式、缺卷降级、读写隔离与并发仍独立。 |
| 工作线与磁盘 | `storage/m1-projects-store.ts` 的 STREAM_SELECT、mapStreamRow，`storage/store-helpers.ts` 的库大小计算 | 工作线列表、单条创建或修改后的回读、存储迁移和体积统计 | 单条回读仅查询目标线及其会话和时间线。进度仍由会话任务和时间线汇总，项目、工作线、会话的包含关系不变。 |
| 验证入口 | `scripts/verify-all.mjs` 一份有序套件清单 | 系统 Node 与 DSH Electron Node | 编译和构建执行一次。动态用例在实际运行时分别跑，避免两份清单漂移。 |

### 类型审计的可复核范围

在基线客户端 API 中筛选至少两个字段、无继承的导出接口，得到 110 个。对字段排序，并忽略类型名称里的 DTO / View 后缀寻找唯一匹配，得到 46 对候选。在独立的 TypeScript 检查里分别断言 A 可赋值给 B、B 可赋值给 A，43 对通过。再按边界审查后归并 38 对。

- `MergeFunctionsResultDto`、`ProvenanceEdgeDto`、`ProvenanceGraphDto` 未通过双向约束。保留独立声明以免错误扩大可接受的值域。
- `DelegationPlanDto`、`AiDelegationDto`、`PendingApprovalCardDto`、`CorpusIngestTokenDto`、`CorpusAccessLogDto` 位于权限、委托或敏感展示边界。当前字段相同也不意味着应该自动向客户端公开未来新增字段。
- 后续变更若引入日期类、枚举收窄、只读性、可空性、字段裁剪或单位换算，应重审线上的实际 JSON 数据形状。编译器不能替代契约测试。

## 个人身份的依赖关系

```text
Home / Journal / Identity / Conversation
  → client/companion/client.ts
  → host/routes/home-routes.ts     本人校验，限制请求体，断连取消
  → app/home-service.ts           当前请求、上下文、界面摘要
      → app/companion-local.ts    本机查询与明确指令
      → app/companion-inquiry.ts  DSH 已选模型，至多一次补查
      → app/companion-evidence.ts → 现有引擎的只读视图
      → storage/companion-store.ts → control.sqlite 的独立扩展表
```

- **身份**由控制库生成。个人对话不注册为 BOT、DSH 会话、项目房间或公开原生工具。个人记录不会进入通用的共享记忆搜索。投递和审计继续走原有路径。
- **数据库**使用控制库已有连接，事务建立扩展 v1。独立于控制库迁移号。没有新增进程、数据库锁、外部服务或安装依赖。扩展版本异常会让个人接口返回不可用，已有项目和记忆功能可继续运行。
- **模型调用**沿用 llm-runtime-helper 的流式接口和取消机制。只使用显式指定模型或 DSH 当前默认模型。分析任务可以采用自己的路由回退策略，私人对话不跨供应商自动重试。使用模型时先收集完一条答复，校验后再入库和显示。
- **读取范围**由本人开关和来源状态共同决定。联查使用 caller=ai、includeCorpus=false、sharedPreview=true，仅允许在库且 AI 可见的文档和明确共享的有效记忆。预查不增加命中计数，不把私人问题写入常规访问日志。该模式拒绝夹带会话、BOT 或外部语料结果。旧调用方的正常访问审计保留。
- **上下文**与长期召回分开。前者沿同一线程向前读取，换模型不清空。后者使用 SQLite FTS5 检索本人确认的当前版本，再结合到期项和相关性排序。旧修订、前史和未确认建议不进入该索引。本人本地查询不受模型查阅开关限制。
- **写入与竞争**由主机序列化单个活动回合。网络等待不占写事务。请求 ID 和内容校验避免重复提交，前序消息校验防止接错对话，记录版本校验防止旧编辑覆盖新内容。保存、修订与索引同步提交。删除原始对话会解除记录的来源关联，保留独立记录。
- **持久化边界**导出格式为 `superfish-companion/1`。含当前记录、历史修订、消息、对话和配置。明文导出没有独立导入器。完整恢复使用现有一致性备份。删除个人记录不会递归清除历史对话引用和既有备份。

## 已验证和后续检查

`verify-companion-store.mjs` 验证了并发写入、事务回滚、重试、分页以外的召回、版本修订、删除、旧库及备份重开。另一个套件 `verify-companion-inquiry.mjs` 使用真实打包主机和本机 HTTP，模拟 DSH 模型，覆盖非本人访问、跨模型续聊、明确本地问答的选择、自动回退、单次资料、限次补查、不可见内容、撤回开关、模型异常和取消。

还需在目标 DSH 实例核对其实际装载路径、登录模型、长上下文预算和权限回执。长期数据增长后，应测量档案导出峰值内存、全文检索耗时、会话列表查询与大文档可见性复核开销，再决定是否需要增量导出或更轻量的权限查询。不要仅凭名称把引擎方法、模型工具和页面操作合成一个万能入口。
