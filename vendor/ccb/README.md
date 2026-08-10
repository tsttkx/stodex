# ccb（claude-code-best）UI vendored 源码

这是 **原样复制** 的第三方源码，用作把 ccb 的 TUI 全量移植到 Stodex 的素材库。
**这里的代码不参与 Stodex 的构建、typecheck 和 lint**，也不是 workspace 包。

## 来源

| 项 | 值 |
| --- | --- |
| 包名 / 版本 | `claude-code-best` 2.8.4 |
| 源路径 | `D:\ccb\claude-code-main` |
| 复制日期 | 2026-08-05 |
| 上游 git | 源目录不是 git 仓库，无 commit 可记录 |

## 复制内容

| 目录 | 文件数 | 体积 |
| --- | --- | --- |
| `src/` | 2393 | 23.6 MB |
| `packages/` | 926 | 5.1 MB |
| **合计** | **3325** | **28.7 MB** |

根配置一并带上，供后续重建路径别名参考：`tsconfig.json`、`tsconfig.base.json`、
`package.json`、`biome.json`。

ccb 的 `AGENTS.md` / `CLAUDE.md` 已改名为 `AGENTS.ccb-reference.md` / `CLAUDE.ccb-reference.md`
—— 原名会被编码代理当成**本仓库**的项目指令加载，那是 ccb 的规范（biome、precheck、feature flag
约定），套到 Stodex 上是错的。改名后它们只是参考资料，仍值得一读：ccb 的架构说明、
feature flag 清单和工具体系都在里面。

**排除项**：`node_modules`、`dist`、`target`、`.turbo`、`build`；以及与 UI 无关的
`docs/`、`tests/`、`spec/`、`teach-me/`、`scripts/`、`vendor/`（audio-capture 原生库）。

## 完整性

以 `src/screens/REPL.tsx` + `src/components/App.tsx` 为入口做 import 闭包分析，
vendored 副本与源仓库结果**逐字节一致**：1423 文件 / 12,568,812 字节，无未解析 import。
即 UI 运行所需的传递依赖全部就位。

## 隔离方式

- 落在 `vendor/`，不匹配根 `package.json` 的 workspaces glob（`packages/*` 等），
  因此 `bun install` 不会把 `vendor/ccb/packages/*` 当作 workspace 包解析。
- `.oxlintrc.json` 的 `ignorePatterns` 已加入 `vendor/**`。
- 各 workspace 包的 `tsgo --noEmit` 只扫自己包内文件，扫不到这里。
- 回退方式：直接删除 `vendor/` 目录，对仓库其余部分零影响。

## 路径别名（后续接线时需要在 Stodex 侧重建）

来自 `tsconfig.json`：

```
src/*                              → ./src/*
@claude-code-best/builtin-tools    → ./packages/builtin-tools/src/index.ts
@claude-code-best/mcp-client       → ./packages/mcp-client/src/index.ts
@claude-code-best/agent-tools      → ./packages/agent-tools/src/index.ts
@claude-code-best/weixin           → ./packages/weixin/src/index.ts
@claude-code-best/workflow-engine  → ./packages/workflow-engine/src/index.ts
```

注意 ccb 的相对 import 一律写成 `.js` 后缀指向 `.ts` / `.tsx` 源文件。

## 与 Stodex 现有代码的关系

- `@anthropic/ink` 渲染器 Stodex 已有一份（`packages/ink/`，149 文件 925 KB），
  与 ccb 的 `packages/@ant/ink`（148 文件 925 KB）几乎逐字节相同 —— **不要重复引入**。
- `packages/tui/src-ink/ccb/` 下已有先前搬过来的少量组件（`BaseTextInput`、`Cursor`、
  `useTextInput`、`usePasteHandler` 等 11 个文件），接线时应与这里的上游版本对齐，避免分叉。

接线路线图见 `PORTING.md`。
