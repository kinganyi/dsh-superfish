# 参与贡献

感谢你愿意改进 SuperFish。这是一个聚焦的 DSH 插件：改动先看边界，再谈实现。

## 环境

- DeepSeek Harness（DSH）`>=0.3.0-rc.2 <0.4.0`（桌面端或 CLI profile 均可，跑完整测试需要宿主 Node）。
- Node `>=24.22.3`（需内置 `node:sqlite` 与 FTS5）。
- 仓库无第三方运行时依赖，`git clone` 后不需要 `npm install`。

> 注意：不要在 DSH 的 profile 目录（如 `~/.dsh/profiles/*`）里跑 `pnpm install`，那会破坏宿主包的解析锚点。所有命令都在本仓库目录执行。

## 本地开发

```sh
node scripts/typecheck.mjs            # 类型检查
node scripts/build.mjs                # 构建 lib/ 并写 build-stamp
node scripts/build-artifact-check.mjs # 校验产物指纹
node scripts/boundary-check.mjs       # 架构硬边界
node scripts/verify-all.mjs           # 全量门禁（46 组验证脚本 × 2 运行时 + Vitest 套件 × 2 运行时 + 9 项共享门禁 = 103 项，双运行时）
```

单套验证可单独跑，如 `node scripts/verify-v31-kr-governance.mjs`、`node scripts/verify-v24-steering.mjs`。

## 提交前请确认

- [ ] `typecheck`、`build-artifact-check`、`boundary-check`、`privacy-check` 通过；改动涉及行为时跑过对应的 `verify-*.mjs`。
- [ ] 不提交 `lib/`、`.tmp/`、`.selftest-tmp/`、日志与本地数据库（`.gitignore` 已排除）。
- [ ] 没有把本机绝对路径、个人邮箱、内部项目名、令牌等写进源码、注释或测试夹具。
- [ ] 没有绕过人的最终裁决权（职能发布、记忆准入、KR 认可/验收等），没有让 AI 工具能触达程序独占区。
- [ ] 涉及用户可见界面时说明验证方式（截图/隔离预览/手工步骤）。

## 架构约定

详见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。最低限度的几条：

1. `src/domain/**` 保持零宿主依赖、零 `node:sqlite`、零 `node:http`；纯函数与状态机优先。
2. 状态变更走 `SuperfishEngine` 的同步短事务；副作用用 `Effect[]` 返回，不在事务内 `await`。
3. 新 SQL 迁移一律追加在 `src/storage/migrations/{control,memory,corpus}/`，按序号递增，不改已发布迁移。
4. 新增工具以 `superfish_` 前缀注册；不占用官方独占槽位与工具名；工具层拿的是经 Proxy 白名单的引擎实例。
5. 面向人的文案用平实中文，不暴露表名与报错栈；需要呈批的卡片遵循「熟件呈批」。

## 提交信息与 PR 规范

- 提交信息用 Conventional Commits 风格：`feat(scope): …`、`fix(scope): …`、`docs: …`、`test: …`、`chore: …`。
- 一个 PR 只说一件事；在描述里写清：动机、改动点、验证命令与结果（`EXIT 0`）、已知残余。
- 发现缺陷请附可复现步骤；若涉及数据，请使用脱敏的临时库，不要上传真实生产库。

## 报告问题

用 GitHub Issue 提交（<https://github.com/kinganyi/dsh-superfish/issues>）。安全问题请走 [`SECURITY.md`](./SECURITY.md)。
