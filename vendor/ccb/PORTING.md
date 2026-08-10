# ccb TUI → Stodex 移植路线图

## 目标与边界

**目标**：Stodex 的终端界面全量采用 ccb 的 UI —— 包括消息渲染、提示输入、权限对话框、
各类选择器、设置向导、快捷键与 vim 模式在内的**所有交互界面**。

**边界（不动的部分）**：Stodex 的业务一行不改。`packages/opencode`、`packages/core`、
`packages/server` 的流水线、coordinator、工具实现、session 逻辑保持原样。
改动只发生在 `packages/tui`（必要时 `packages/ink`）。

---

## 阶段 0：全量 vendor —— 已完成

ccb 源码 3325 文件 / 28.7 MB 落到 `vendor/ccb/`，隔离细节见 `README.md`。
`vendor/` 是**只读上游镜像**，不参与构建；接线时把文件复制进 `packages/tui` 再修改，
这样 vendor 始终能作为"上游原样"对照，便于日后同步 ccb 新版本。

---

## 阶段 1：地基 —— 已完成

**验收结果：ccb 的组件在 Stodex 里能加载、能渲染。** 24 个代表性组件（含 293 KB 的
`screens/REPL.tsx`）全部 `import` 成功；`Markdown` 与 `StructuredDiff` 通过
`test/ccb-render.test.tsx` 真实渲染出正确输出。`packages/tui` 的 typecheck 与
10 个既有测试全绿。

### 关键发现：闭包不收敛，只能整体搬

原路线图设想"按需拉取 + 逐块打桩"。实测否掉了这个思路：

- 任取一个纯展示组件（`Markdown.tsx`、`StructuredDiff.tsx`、`AssistantTextMessage.tsx`），
  import 闭包都是 **949 文件 / 8.5 MB** —— 几乎完全重合。
- 污染链荒谬到这个地步：
  `Markdown.tsx → utils/markdown.ts → constants/figures.ts（一张字符常量表）→ utils/env.ts
  → utils/fsOperations.ts → utils/slowOperations.ts → bootstrap/state.ts → …→ services/mcp`
- 用 `script/ccb-cut.ts` 做贪心最小割分析：14 轮切割只把闭包从 1420 压到 1109，
  每轮收益 8–12 个文件，**不存在小割集**。

因此改为整体搬运：`packages/tui/src-ccb/` = ccb `src/` 全量铺平（2955 文件 26.7 MB）。

### 工作副本布局

```
packages/tui/
  src-ink/          Stodex 现有 TUI（编排层，保留）
  src-ccb/          ccb src/ 全量工作副本
    _packages/      ccb 的 workspace 包（builtin-tools、@ant/*、color-diff-napi 等 12 个）
  test/ccb-render.test.tsx   阶段 1 验收测试
```

### 接线配置（三处，都不涉及 Stodex 业务）

1. `packages/tui/tsconfig.json` — `paths` 映射 `src/*` → `./src-ccb/*`，
   以及 `@claude-code-best/*`、`@ant/*` → `./src-ccb/_packages/*`。
   **必须走 paths 而不是 package.json exports**：ccb 一律写 `.js` 后缀指向 `.ts` 源文件，
   只有 paths 解析会做 `.js`→`.ts` 重写。注意新版 TS 已移除 `baseUrl`，paths 直接相对 tsconfig 目录。
2. 根 `package.json` — workspaces 加 `packages/tui/src-ccb/_packages/*` 及 `.../@ant/*`，
   让 vendored 包成为真实 workspace 包（包内自引用需要 node_modules 兜底）。
   这些包自带的 `tsconfig.json` 里 `extends` 是相对上游布局的，已就地修正。
3. `packages/tui/package.json` — 补了 **53 个 npm 依赖 + 13 个 workspace 包**。
   `test` 脚本收窄为 `bun test test/`，否则会跑起 ccb 自带的 4000+ 个测试
   （它们依赖未复制的 `tests/mocks`，必然失败）。

⚠ 那 53 个依赖里有 `@aws-sdk/client-bedrock-runtime`、`@sentry/node`、`@opentelemetry/*`、
`@langfuse/*`、`openai`、`google-auth-library` 等与 UI 无关的云/遥测 SDK。它们是被
ccb 的 services 层拖进来的，**阶段 2 打桩后应逐个移除** —— 曾尝试用 catch-all stub 顶替，
但 bun 对 CJS 做静态 export 分析，Proxy 拦不住；且不少包在模块顶层就被使用
（zod schema、lru-cache 实例化），桩会在加载期就崩。

### 工作副本相对上游的改动

移植改动一律在 `src-ccb/` 内做，`vendor/ccb/` 保持原样以便三方对比。当前仅一处：

| 文件 | 改动 | 原因 |
| --- | --- | --- |
| `src-ccb/context/voice.tsx` | `VoiceContext` 改为导出 | `state/AppState.tsx` 在 `feature('VOICE_MODE')` 为假时 `require` 它，但上游没导出 —— 那条分支在 ccb 自己的构建里被 DCE 掉了，从未暴露。跑未打包源码就会撞上。 |

### 新增工具（`script/`）

| 脚本 | 用途 |
| --- | --- |
| `ccb-pull.ts` | 从 vendor 按 import 闭包拉取文件；`--dry` 只报告，`--all` 不在边界停，`--why=<模块>` 打印引用链 |
| `ccb-cut.ts` | 贪心最小割分析 —— 就是它证明了闭包不可收敛 |
| `ccb-deps.ts` | 扫 `src-ccb` 的外部 npm 引用，对照 ccb 的 package.json 取版本；`--write` 写入 |

---

## 技术可行性 —— 已实证

阶段 0 期间实测了四个关键假设，结论决定了后续路线：

| 验证项 | 结论 |
| --- | --- |
| ink 渲染器兼容性 | ccb 的 `@ant/ink` 与 Stodex 的 `packages/ink` 共 163 个同名文件，仅 5 个有差异（`package.json`、`tsconfig.json`、`src/index.ts`、`src/core/screen.ts`、`src/theme/ListItem.tsx`）。**公开 API 完全一致：84 个 export，零差异。** |
| ccb 组件能否在 Stodex 上渲染 | 能。把 `components/ui/OrderedList` 复制进 `packages/tui` 后用 `renderSync` 渲染通过，输出正确。 |
| `.js` 后缀 import | ccb 一律写 `./Foo.js` 指向 `Foo.tsx`，bun 在 `packages/tui` 下能正确解析，**无需改写 import**。 |
| `bun:bundle` 的 `feature()`（148 处引用） | 模块在 bun 1.3.14 下可用。它有语法约束 —— 只能直接出现在 `if` 语句或三元条件中，而 ccb 正是这么写的，因此不构成障碍。**待确认**：flag 取值来源（ccb 的 `build.ts` / `bunfig.toml` 均无相关配置）。 |

**⚠ 安装布局约束**：本仓库是 isolated 安装 —— 依赖装在各包自己的 `node_modules`，
根目录没有 `react`。因此 ccb 代码**必须落在真正的 workspace 包内才能解析依赖**，
不能从 `vendor/` 原地编译。这是路线图把工作副本放进 `packages/tui/src-ccb/` 的原因。

---

## 核心难点

**ccb 的 UI 与业务没有切割面。** 从 `screens/REPL.tsx` + `components/App.tsx` 出发的
import 闭包是 1423 文件 / 12 MB，其中 UI 组件只占 1.7 MB，其余 10 MB 是被拖进来的业务层：

```
src/utils      546 文件  5.8 MB
src/services   151 文件  1.9 MB
src/components 270 文件  1.7 MB
src/hooks      109 文件  742 KB
src/commands   145 文件  293 KB
```

组件直接 import `@claude-code-best/builtin-tools`（**478 次**）、`@anthropic-ai/sdk`（117 次）、
`src/query.ts`、`src/Tool.ts`、`src/services/analytics`。

具体到单个组件的耦合程度 —— `components/Spinner.tsx` 这种看似纯展示的组件，
就依赖 `services/analytics/growthbook`、`state/AppState`、`bootstrap/state`、
`hooks/useTasksV2`、`hooks/useSettings`、`utils/activityManager`。

**结论**：移植不是复制文件，而是"复制文件 + 把每个组件的业务依赖换成 Stodex 数据源"。

**`screens/REPL.tsx`（293 KB 单文件）是 UI 与业务的缝合点，必须由 Stodex 侧重写，不能照搬。**
它编排的是 ccb 的 query 引擎、工具执行、session 生命周期 —— 这些 Stodex 已有自己的实现
（`packages/tui/src-ink/state.tsx`，496 行）。保留 Stodex 的编排层，替换其渲染层。

---

## 分阶段路线

### 阶段 1：地基 —— ✅ 已完成，实际做法见上面的「阶段 1」章节

原计划是"建 src-ccb + 逐个打桩"，实测后改为整体搬运（闭包不可收敛）。
打桩推迟到阶段 2 做，届时的目标清单（按 `components` + `hooks` + `screens` 内引用次数）：

| 模块 | 引用次数 | 打桩方式 |
| --- | --- | --- |
| `services/analytics/*` | 38 | no-op（Stodex 不做遥测），同时可移除 langfuse / growthbook / sentry / otel 依赖 |
| `state/AppState` | 17 | 桥接到 `src-ink/state.tsx` 的 store（目前渲染时直接用 ccb 自带的 `AppStateProvider`，它只有 154 行，是纯 UI 状态容器） |
| `context/notifications` | 13 | 轻量实现 |
| `utils/log`、`utils/debug` | 14 | 接 Stodex logger |
| `utils/config`、`utils/settings/constants` | 14 | 接 Stodex config |
| `utils/theme` | 7 | 接 ink 的 ThemeProvider |

注意 `components/design-system/*` 全是 `@anthropic/ink` 的 re-export（Dialog、ListItem、
ThemedText 等本体已在 ink 包里），Stodex 已有，**不要重复引入**。

### 阶段 2：数据模型适配层 —— 🚧 进行中（约一半）

**已接入运行路径**（`packages/tui/src-ink` 现在真的在用 ccb 的组件，不是仿写）：

| 部位 | 用的 ccb 原件 | 替换掉的自研代码 |
| --- | --- | --- |
| `@` / `/` 补全引擎 | `hooks/useTypeahead.tsx`（63 KB：文件、命令、agent、MCP 资源、shell 补全、ghost text） | `src-ink/typeahead.ts`（190 行，已删） |
| 补全菜单渲染 | `components/PromptInput/PromptInputFooterSuggestions.tsx` | `src-ink/prompt-suggestions.tsx`（已删） |
| 用户消息 | `components/messages/UserTextMessage.tsx` | transcript.tsx 里手写的底色 Box |
| 助手消息 | `components/messages/AssistantTextMessage.tsx`（含 ● 点与内部 Markdown） | 手写的 `<Text>` |
| 思考过程 | `components/messages/AssistantThinkingMessage.tsx`（ctrl+o 展开） | 手写的 `∴ Thinking…` |
| 忙碌状态行 | `components/Spinner.tsx` 的 `SpinnerWithVerb`（动词轮换、shimmer、停滞变红、`(1m 39s · ↓ 4.3k tokens)`） | 原本**没有**状态行 |

适配层在 `src-ink/ccb-bridge.ts`：Stodex 的命令/agent → ccb 的 `Command` / `AgentDefinition`。
ccb 的 `Command` 是带执行函数的联合类型，但补全只读展示字段，所以造 `type:'local'` 的壳即可 ——
Stodex 自己执行斜杠命令，不走 ccb 的执行路径。

几个接线时才知道的事实：

- `useTypeahead` **内部自己用 `useInput` 订阅键盘**（上下选择 / Tab / Esc 都在里面），
  消费方只要把 hook 放进树、把返回的 suggestions 渲染出来即可，不用接 `handleKeyDown`。
- ccb 的文件补全**直接扫本地文件系统**，不像 Stodex 自研版走 server 的 `/find/file`。
- `SpinnerWithVerb` 显示的 token 数是 `responseLength / 4` 估算的，不读 ccb 的全局 counter，
  所以只要喂"当前回复已产出多少字符"就能显示正确。
- ccb 的消息组件契约极简（`param: TextBlockParam` 就是 `{type:'text', text}`），
  **不需要完整的消息模型适配就能用** —— 这是能跳过大段适配层直接见效的原因。
- 类型检查：`packages/tui` 的 typecheck 改为 `script/typecheck-tui.ts`，
  Stodex 自己的代码严格检查，`src-ccb/` 的 69 个错误只统计不阻塞（它们源于 Stodex 用不到的
  `@aws-sdk` / `sharp` / OTel exporters，甚至有装不到的私有包 `doubaoime-asr`，
  为让 vendored 代码类型干净而装这些包不值得）。

**尚未接入**：

1. **工具渲染器** — transcript 里的工具调用/输出仍是 `src-ink/transcript.tsx` 手写的
   `●` + `⎿` 版式。要换成 ccb 的 `AssistantToolUseMessage` / `UserToolResultMessage`，
   需要 ccb 的 `Tools`（渲染器绑在 Tool 对象上）和 Stodex 工具名 → ccb 工具名的映射表。
2. **权限对话框** — `components/permissions/`（53 文件，按工具细分 16 类）尚未接。
3. **完整 PromptInput** — 现在只用了它的补全引擎与菜单，输入框外框、模式指示、
   队列命令、粘贴处理仍是 Stodex 的。接完整版要喂它 60+ 个 props。

### 阶段 2 原始设计（供参考）

这是整个移植的**主要工作量**，三个模型要对接：

1. **消息模型** — ccb 的 `types/message.ts`（`NormalizedUserMessage` / `AssistantMessage` /
   `ProgressMessage` / `AttachmentMessage` / `GroupedToolUseMessage`）↔ Stodex 的
   opencode SDK `Message` + `Part`。
2. **工具模型** — ccb 组件按工具名分派渲染（`messages/UserToolResultMessage/` 下每个工具
   一套渲染器），依赖 `builtin-tools`（478 次引用）。需要建立 **Stodex 工具名 → ccb 渲染器**
   的映射表；Stodex 没有的工具裁掉，多出的工具走 `FallbackToolUseErrorMessage` 兜底。
3. **权限模型** — ccb 按工具细分权限请求组件（见下方清单）↔ Stodex 的 permission 事件。

### 阶段 3：静态渲染（第一个可见成果）

先让 transcript 长成 ccb 的样子，不涉及交互：

`design-system`(5) · `ui`(4) · `LogoV2`(17) · `Spinner`(13) · `HighlightedCode`(1) ·
`Markdown.tsx` · `MarkdownTable.tsx` · `StructuredDiff`(2) · `diff`(3) · `messages`(45)

验收：用真实 Stodex session 渲染出完整对话流。

### 阶段 4：交互 UI

**输入**：`PromptInput`(21，含 typeahead / 粘贴 / 模式指示 / 队列命令 / 历史搜索 / 占位符) ·
`BaseTextInput` · `TextInput` · `VimTextInput` · `keybindings`(12) · `vim`(5)

> `packages/tui/src-ink/ccb/` 下已有先前搬来的 11 个文件（`BaseTextInput`、`Cursor`、
> `useTextInput`、`usePasteHandler`、`truncate`、`intl` 等），本阶段需与上游版本对齐去重，
> 避免两份分叉。

**权限**：`permissions`(53) —— 按工具细分的完整体系：
Bash · PowerShell · FileEdit · FileWrite · SedEdit · NotebookEdit · Filesystem · WebFetch ·
Skill · Monitor · ComputerUse · EnterPlanMode / ExitPlanMode · AskUserQuestion(6 文件) ·
ReviewArtifact · Sandbox · Fallback，外加 `rules/`(8) 权限规则管理与工作区目录增删。

**选择器与对话框**：`CustomSelect`(10) · `ui/TreeSelect` · ModelPicker · ThemePicker ·
OutputStylePicker · LanguagePicker · `Settings`(4) · `HelpV2`(3) · `wizard`(6) · Onboarding ·
QuickOpenDialog · GlobalSearchDialog · HistorySearchDialog · ExportDialog · ExitFlow ·
以及 `components/` 根目录约 40 个 `*Dialog.tsx`，配合 `src/dialogLaunchers.tsx` 的 7 个启动器。

### 阶段 5：外围屏幕与状态

`StatusLine` · `BuiltinStatusLine` · `ContextVisualization` · `TokenWarning` · `Stats` ·
`agents`(28) · `tasks`(14) · `mcp`(14) · `skills`(2) · `memory`(2) · `sandbox`(5) ·
`screens/Doctor.tsx` · `screens/ResumeConversation.tsx`

⚠ Stodex 特有的 `pipeline.tsx` / `subagents.tsx`（coordinator 流水线视图）没有 ccb 对应物，
**必须保留现有功能**，用 ccb 的视觉语言重绘即可。

### 阶段 6：收尾

移除 `src-ink` 中被取代的旧组件，统一 `src-ink/ccb/` 与 `src-ccb/` 两份副本。

---

## 建议裁剪

以下 ccb 功能在 Stodex 没有对应业务，建议**不移植**（移植时遇到相关 import 直接摘除）：

teleport（传送/仓库不匹配对话框）· grove · teams · buddy · bridge · remote / ssh ·
voice（语音输入）· Passes · DesktopUpsell / DesktopHandoff · FeedbackSurvey(11) ·
SkillImprovementSurvey · weixin · proactive · memdir · upstreamproxy · moreright ·
AwsAuthStatusBox / ConsoleOAuthFlow（ccb 自己的登录流）· AutoUpdater 系列 ·
IDE 集成系列（IdeAutoConnect / IdeOnboarding / IdeStatusIndicator / ShowInIDEPrompt）

---

## 风险

1. **工作量**。阶段 2 + 4 是主体，涉及数千个组件与几十个工具渲染器的逐一对接，
   跨多次会话是必然的。建议每阶段单独开分支验证后再合并。
2. **上游同步**。移植后 ccb 若更新，工作副本与 `vendor/` 会分叉。保留 vendor 原样镜像
   就是为了能做三方对比（上游旧版 / 上游新版 / Stodex 改版）。
3. **工具语义差异**。ccb 的工具渲染器假设 ccb 的工具入参结构，Stodex 同名工具的
   入参未必一致，逐个核对是阶段 2 的主要成本。
4. **feature flag 语义**。据 `CLAUDE.ccb-reference.md`：`feature()` 默认全部返回 `false`，
   靠环境变量 `FEATURE_<NAME>=1` 打开，ccb 的 dev/build 各有默认启用列表（build 默认开 65+ 个）。
   这解释了 `voice.tsx` 那个缺陷 —— ccb 构建时 `VOICE_MODE` 为真，false 分支被 DCE 从未执行。
   **同类地雷还会有**：凡是 ccb 构建默认开启、而我们跑源码时为关的 flag，其 false 分支都可能从未被验证过。
