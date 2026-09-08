# Stodex 与 Claude Code 运行时差异审计

> 审计日期：2026-08-21  
> Claude Code 参考源码：`D:\claude-code-src\claude-code-analysis-main\src`  
> 审计范围：会话执行、上下文装配、记忆、缓存、长任务、effort、工具加载与多模型传输

## 结论

差异仍然是“核心执行层”级别，不是再补几个记忆功能就能解决。

Stodex 已经移植了 Claude Code 的部分记忆机制和 UI，但当前 TUI 主会话仍走 OpenCode 的旧 `SessionPrompt + AI SDK` 链路。缓存、长任务、内部记忆、effort、压缩仍会各自分叉。

真正需要换掉的是 OpenCode 的“会话编排权”，不是只换 SDK。Stodex 的数据库、SessionV2 持久化和多供应商连接可以作为数据边界保留，但模型执行语义必须只有 Claude Code 那一套，不能让旧 `SessionPrompt`、新 Runner、fork loop 三套同时存在。

## 逐项差异

| 模块                | Stodex 当前状态                                                                                                                                                                      | 与 Claude Code 的关键差异                                                                                                                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主执行引擎          | TUI 仍调用旧会话接口，`packages/tui/src-ink/state.tsx:873` 最终进入 `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts` 中的 `SessionPrompt`                  | Claude Code 前台、fork、压缩都复用同一套 `query()`。Stodex V2 Runner 尚未接管 TUI，而且自身还有工具、恢复、压缩、后台维护等未完成项，见 `packages/core/src/session/runner/llm.ts:43`                                                                     |
| 上下文前缀          | 每轮重新加载环境、instructions、skills、MCP，见 `packages/opencode/src/session/prompt.ts:1927`；还注入自创的 `[session-agent]`，见 `packages/opencode/src/session/llm/request.ts:58` | Claude Code 在会话开始时固定 system/user/system context，见 `src/context.ts:113`、`src/QueryEngine.ts:273`。Stodex 的动态拼装会改变缓存前缀并造成上下文污染                                                                                              |
| Stodex 自有记忆边界 | `/memory` UI 已使用 `STODEX.md` 和项目 `MEMORY.md`                                                                                                                                   | 实际模型上下文仍默认读取 `~/.claude/CLAUDE.md`、项目 `CLAUDE.md`，见 `packages/opencode/src/session/instruction.ts:68`。也就是说 UI 数据边界改了，运行时边界还没完全改                                                                                   |
| 内部 fork/记忆任务  | `CacheSafeParams` 只有三个字段，见 `packages/opencode/src/session/forked-agent.ts:53`，并且 `querySource`、`skipCacheWrite`、transcript 等直接被忽略，见同文件 `:141`                | Claude 完整保存五段缓存前缀、克隆文件/权限/替换状态，并直接调用主 `query()`，见 `src/utils/forkedAgent.ts:57`、`:345`、`:545`                                                                                                                            |
| Prompt Cache        | OpenCode 通用规则给多个 system/末尾消息打缓存点，见 `packages/opencode/src/provider/transform.ts:323`                                                                                | Claude Code 精确控制唯一共享前缀、TTL、`skipCacheWrite`，并记录 system/tool/model/beta/effort 等哪个字段导致 cache break。Stodex 没有对应的 cache-break detector                                                                                         |
| 长上下文处理        | 完成响应后才判断 overflow；旧 prune 只清理较老工具输出，见 `packages/opencode/src/session/compaction.ts:285`                                                                         | Claude 每次 API 请求前依次执行工具结果预算、history snip、microcompact、context collapse、自动压缩，见 `src/query.ts:369`。413 后还会 collapse drain，再 reactive compact，见 `src/query.ts:1065`                                                        |
| 流式重试            | 重试前只重置当前 text/reasoning 状态，见 `packages/opencode/src/session/processor.ts:635`                                                                                            | Claude 会 tombstone 失败尝试的部分消息、丢弃旧工具执行器、重建 tool-use/result 配对，见 `src/query.ts:713`。这是长任务可靠性的明显差距                                                                                                                   |
| MCP/工具上下文      | 每轮物化全部 MCP 工具，见 `packages/opencode/src/session/tools.ts:520`；`/context` 把它们全部标成 loaded，见 `packages/tui/src-ink/context/data.ts:54`                               | Claude 支持 `defer_loading`，只有真正加载的工具进入缓存前缀；所以 Claude Code 的 `/context all` 中未加载 MCP 工具显示 0 tokens                                                                                                                           |
| `/context all`      | UI 外形已经移植，但主要靠本地估算、按最近 usage 缩放                                                                                                                                 | Claude 先生成与 API 完全一致的 context view，再应用 collapse 和 microcompact，然后统计，见 `src/commands/context/context.tsx:12`。目前 Stodex 显示的并不等于模型真正收到的内容                                                                           |
| effort/query 身份   | `StreamInput` 没有一等的 `querySource`、resolved effort 或 thinking snapshot，见 `packages/opencode/src/session/llm.ts:40`                                                           | Claude 主请求每次明确携带 effort，见 `src/query.ts:659`，并由唯一函数解析，见 `src/utils/effort.ts:152`。标题、记忆筛选等 side query 本来可以无 effort，但会以独立 `querySource` 记录。因此观测到的“掉 effort”有一部分其实是内部请求被错误混进主请求观测 |
| 记忆生命周期        | 自动提取、session memory、dream 已经有较多移植                                                                                                                                       | 仍受简化 fork 限制；没有 Claude 的进程退出 extraction drain；team memory 明确退回 auto-only，见 `packages/opencode/src/memory/extraction-prompt.ts:105`                                                                                                  |
| 多模型传输          | AI SDK 仍是默认运行时，见 `packages/opencode/src/session/llm.ts:377`；native 只是实验性回退路径                                                                                      | Claude Code 本身只解决 Anthropic。Stodex 必须保留一层模型数据边界，但这层只能负责把 Claude 的统一请求语义映射到 Grok、OpenAI、DeepSeek、Gemini 等，不能再拥有另一套上下文或循环逻辑                                                                      |

## 已经较为接近 Claude Code 的部分

- Stodex 自有的全局 `STODEX.md`、项目 `STODEX.md` 和自动记忆 `MEMORY.md` 路径已经存在。
- `/memory`、记忆文件展示、记忆保存提示以及 `/context all` 的主要 UI 形态已经移植。
- 自动记忆提取、session memory、auto dream、相关记忆筛选已经有对应实现。
- 已有手动/自动 compaction、recent-tail 保留和旧工具输出 prune。
- 已经开始建设 SessionV2、原生 LLM request 和多供应商 protocol 层。
- SessionV2 Runner 已直接移植 command Stop hooks 的同步与后台路径：配置层级与后定义覆盖、并行执行、execution 前 progress 顺序、stdin JSON、10 分钟默认 timeout、exit `0/2/其他`、JSON `decision:block` / `continue:false`、provider-error 门控、`stop_hook_active` continuation、配置型 `async`、stdout 首行 `{"async":true}` 动态后台化，以及 `asyncRewake` exit `2` 的 durable steer admission 和 SessionExecution advisory wake。同步与后台 hook outcome 均可 durable replay。
- Hook pipe mode 已直接移植 Claude 的 `TaskOutput` 性能边界：stdout/stderr 共用 8MB 内存预算、溢出转磁盘、5GB 磁盘上限、最近五行模型回传、平坦写队列和一次写失败重试。真实 shell 测试已证明动态 async 在子进程退出前返回，并在后台完成后持久化结果。
- SessionV2 Stop hook 已使用真实 append-only JSONL transcript 镜像：首次访问按 256 条 durable event 分页回填，后续按事件顺序增量追加；重启会截断陈旧或不完整镜像并从数据库重建，Runner 将真实路径传入 `transcript_path`。
- Prompt Stop hooks 已直接移植 Claude 的参数替换、默认 30 秒超时、并发执行和去重排序语义。请求使用当前 conversation history 与实际可用工具，固定 `querySource: "hook_prompt"`、禁用 thinking，并使用当前 provider 的 small fast model 或 hook 指定模型；`ok:false`、非法 JSON/schema、provider failure 和取消结果均按 Claude 边界处理。
- Agent Stop hooks 已直接移植 Claude 的独立多轮 query：只使用替换后的 Hook prompt 作为初始用户消息，system prompt 指向真实父 transcript，固定 `querySource: "hook_agent"`、禁用 thinking，使用 small fast/指定模型；从父工具清单移除全部 Agent 禁用工具并注入 `StructuredOutput`，以非交互 `dontAsk` 权限继承 allow/deny 并单独放行 transcript read，最多运行 50 个 assistant turns，正常停止但未输出时用 Claude 原文强制调用结构化工具。有效结构化输出立即停止，`ok:false` 只生成 blocking feedback 而不设置 `preventContinuation`，无输出/超时为静默 cancelled，一般执行错误为 non-blocking error。Agent child 使用同一个 durable `SessionFork.run` 和主 query loop，且不会递归运行父 Stop hooks。
- HTTP Stop hooks 已直接移植 Claude 的 POST、10 分钟默认 timeout、禁止 redirect、URL pattern allowlist、配置来源数组拼接去重、header 环境变量白名单交集与 CR/LF/NUL 清洗、环境代理与 `NO_PROXY`、绑定实际 socket lookup 的 SSRF guard、非 2xx/取消/错误边界，以及空 body、`{async:true}` 和 SyncOutput JSON 处理。HTTP hooks 按 command、prompt、agent、HTTP 的 Claude 分组顺序去重并与其余 hooks 并发执行。
- Skill、session、Agent frontmatter、registered 和 plugin Hook sources 已直接接入同一个 Session-scoped registry：`once` 只在成功后移除，Agent definition 的 Stop hooks 在 child 生命周期开始时注册并在 `finally` 清理，插件 callback hooks 随插件 Scope 卸载或显式 dispose 自动注销。
- Callback/function Hook 已移植 Claude 的参数、排序、隔离、超时、异常和取消边界；function Hook 使用真实 durable Session projection。普通 async completion 会按 Claude attachment 顺序持久化 `systemMessage` 和 `hookSpecificOutput.additionalContext`，但不会主动唤醒；`asyncRewake` 仍只在 exit `2` 时 admission durable steer。

Stop Hook 子系统的当前源码迁移范围已经完成。验证包括 Hook `44/44`、完整 Session Runner `110/110`、Plugin Hook/Promise adapter `4/4`、Skill/Config `22/22`、ToolRegistry `18/18`，以及 core/plugin typecheck。当前仍没有同环境 benchmark，而且 Stodex 的 SessionV2 durable persistence 与多供应商 lowering 会增加 Claude 原运行时没有的固定开销，因此不能宣称端到端延迟、内存占用或吞吐与 Claude Code 相同。

这些部分并不等于运行语义已经一致。它们目前仍然依赖旧主循环、简化 fork 或 OpenCode 请求装配，因此会继承相同的缓存和长任务问题。

## 必须完整替换的顺序

### 1. 统一主执行入口

让当前 TUI 只进入一个 Session Core，并把 Claude Code 的 `query()` 完整移植为唯一 provider-turn 引擎。

禁止继续保留三套拥有会话编排权的实现：

- 旧 `SessionPrompt` 主循环；
- 尚未接管 TUI 的 SessionV2 Runner；
- 独立实现的 fork loop。

SessionV2 可以保留数据库、durable prompt admission、Session ID 和消息持久化，但执行顺序必须由 Claude Code 的 query 语义决定。

### 2. 完整移植 fork 上下文

逐项直接移植：

- 完整 `CacheSafeParams`；
- `systemPrompt`、`userContext`、`systemContext`；
- thinking、effort、model 和工具前缀继承；
- `contentReplacementState` 克隆；
- 文件读取状态、权限状态、denial tracking 和 query tracking 隔离；
- `querySource`；
- `skipTranscript`；
- `skipCacheWrite`；
- sidechain transcript 与恢复语义。

前台、压缩、session memory、memory extraction、auto dream 必须调用同一个 query loop。

### 3. 固定上下文与缓存前缀

完整移植 Claude Code 的 system/user/system context 装配和会话级快照：

- 会话开始时构建一次稳定前缀；
- 移除每轮自创的 `[session-agent]` 注入；
- 不允许插件任意改变缓存前缀；
- 将 Claude 的记忆文件数据边界适配为 Stodex 自己的 `STODEX.md` 和 `MEMORY.md`；
- 不再默认读取 `.claude/CLAUDE.md`；
- 移植 prompt cache break detection，明确记录到底是 system、tools、model、beta、effort 还是 cache strategy 发生变化。

### 4. 完整移植上下文压缩顺序

每次 provider 请求前必须按 Claude Code 的顺序执行：

1. compact boundary；
2. tool-result budget/content replacement；
3. history snip；
4. microcompact；
5. context collapse；
6. proactive autocompact；
7. provider 请求；
8. prompt-too-long 时 collapse drain；
9. reactive compact；
10. post-compact cleanup。

不能用当前“响应后判断 overflow + prune”近似替代。

### 5. 完整移植失败恢复

需要复用 Claude Code 的：

- 部分流式响应 tombstone；
- 失败尝试的 tool executor discard；
- fresh executor 重建；
- tool-use/tool-result pairing repair；
- prompt-too-long 和媒体过大恢复；
- compaction retry/circuit breaker；
- stop hook 与失败恢复的正确边界。

### 6. 移植 deferred tools 与真实 `/context all`

- MCP 和大型工具支持 `defer_loading`；
- 延迟工具不能进入当前请求缓存前缀；
- `/context all` 使用与实际 provider 请求完全相同的 API view；
- 统计前应用 compact boundary、context collapse 和 microcompact；
- 区分已加载工具和 deferred tools；
- token 统计不再依赖简单本地估算和比例缩放。

### 7. 统一多模型数据边界

Claude Code 的 query engine 负责唯一的语义请求，包括：

- messages；
- system/user/system context；
- tools；
- thinking；
- effort；
- querySource；
- cache plan；
- skipCacheWrite；
- tool choice；
- output format。

供应商 adapter 只能负责把这份统一请求转换为：

- Anthropic Messages；
- OpenAI Responses/Chat；
- Grok/xAI；
- DeepSeek；
- Gemini；
- Bedrock；
- OpenRouter 或其他兼容协议。

AI SDK 可以暂时作为传输实现保留，但不能继续拥有 system prompt 装配、effort 决策、缓存策略或会话循环。

## DeepSeek `thinking + tool_choice` 问题

当前 JSON Schema 输出路径在 `packages/opencode/src/session/prompt.ts:2028` 强制设置：

```ts
toolChoice: format.type === "json_schema" ? "required" : undefined
```

当 DeepSeek thinking mode 同时启用时，API 会拒绝该组合：

```text
Thinking mode does not support this tool_choice
```

这不是 Claude query loop 本身的问题，而是多供应商 capability lowering 问题。它必须只在 provider adapter 数据边界中统一处理，不能继续在 auto mode、model transform 和具体调用点散落型号字符串特判。

具体采用原生 structured output、关闭该次 thinking，还是选择供应商支持的其他输出约束，需要以对应供应商的真实协议能力为准；不能改变 Claude 主执行引擎的语义和缓存前缀管理。

## 最终目标形态

```text
TUI / SDK / HTTP
        │
        ▼
SessionV2 durable admission and persistence
        │
        ▼
Claude Code query engine
        ├── stable context prefix
        ├── one tool loop
        ├── forked agents
        ├── memory extraction / dream
        ├── microcompact / collapse / compact
        ├── retry / recovery
        └── cache-break diagnostics
        │
        ▼
Unified semantic LLM request
        │
        ├── Anthropic adapter
        ├── OpenAI adapter
        ├── Grok adapter
        ├── DeepSeek adapter
        ├── Gemini adapter
        └── other provider adapters
```

核心约束：Claude Code 的运行时语义只有一份；Stodex 只在持久化、路径、权限和供应商协议的数据边界做适配，不再另写替代主循环或近似实现。
