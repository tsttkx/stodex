# Claude Code Agent / Parallel Work / Collaboration 完整架构

> 文件名：`claude-code-agent-collaboration.md`
>
> 目标：按 Claude Code 官方文档中的原生行为，完整梳理 Agent、并行执行、协作、通信、工作流与 Worktree 隔离能力。
>
> 最近核查：2026-09-16；本文描述官方行为，不代表 Stodex 已全部实现。
>
> 注意：Claude Code 的这些功能迭代较快，实际可用性仍以当前版本和官方文档为准。

## Stodex 实现进度（2026-09-17）

原有修改已提交并推送：`efa5fcd9`（`subagent-contexts`）。后续实现位于 `team-launch-rules`。此前验收范围为 **Windows 本机 Agent 协作**。用户于 2026-09-16 要求“全部引入，可以分批引入，然后记录进度”，随后明确暂缓分屏 Teams、远程／云端通信；当前范围包含其余协作能力及 Dynamic Workflow。采用 Stodex 数据边界适配，遵守 AGENTS.md 中 Static Workflow 权限保持不变等明确要求。本轮后续修改尚未提交或推送。

**协作专项 review 的 R1–R6 均已修复。最后一项 Dynamic Workflow Agent 的 `isolation: "worktree"` 已接入真实 Git Worktree；首次启动、并发、取消、恢复和面板重跑均有实际 HTTP／文件系统回归。当前文档中约定实施的能力已补齐，分屏 Teams、远程／云端通信仍暂缓；这不代表全仓 review 已完成。** 详见 [Review 与修复证据](./agent-collaboration-review.md)，回归结果和验证限制见 [全量引入进度](./agent-collaboration-progress.md)。

**最新范围调整（2026-09-16）：** 用户随后明确要求分屏 Teams、远程／云端通信先不做，先完成其余能力。以上三项暂缓，不属于当前实施批次；下文仍保留完整能力参考。

| 本地能力 | 实现与验证 | 对应章节 |
|---|---|---|
| 普通 Subagent、Fork、Teammate 路由 | 按交互状态、命名、Teams 开关、Fork/隔离条件分流；Lead 可用普通 Subagent/Fork；成员的子 Agent 前台运行 | 4–30、47、67 |
| 自定义 Agent | 定义来源、模型覆盖、工具限制、权限模式、Skills、生命周期 Hooks；实际 scoped MCP 连接与父会话限制；插件不能借定义扩展权限/Hook/MCP | 6–12、60–63、65 |
| Team 任务与通信 | 共享任务、依赖、领取锁、成员间消息、完成与空闲通知、Plan 请求及 Lead 收件审批、关闭协议、恢复后不复活旧成员 | 43–67 |
| Team 交互 | `/teams`、真实成员转录与输入、成员切换及取消；成员权限模式独立修改；空闲列表折叠。仅 Windows in-process 模式 | 48、58、60 |
| Team 输入交接 | 运行中 steer/queue、空闲后用户续跑、取消后明确继续、prepare 失败/取消；清理期间的新输入保留并交给下一执行者，通知不会误启动已失去所有者的成员 | 57–58、64 |
| Agent View | 独立本机宿主进程、Dispatch、Peek、Reply、Attach/Detach、置顶/改名/停止/移除；真实待审批请求；交互标记贯穿 HTTP 入站 | 31–42 |
| 独立会话复制 | 完整历史及旧压缩边界保留，不复制执行所有权；源 Worktree 清理后副本仍可继续；初始化失败可见且不污染后续消息 | 29、38–40 |
| 本机跨会话消息 | 同机进程发现与认证 IPC；accept/hold/refuse、入站限制、审批、限量、取消和精确重试；消息不能替代用户授权 | 68–72、74、76 |
| Worktree 隔离 | 普通子 Agent、Team 成员的子 Agent、后台会话首次修改及 Dynamic Workflow Agent 隔离；来源配置保留；真实锁、清理、取消、后台命令和 Hook 生命周期已验证 | 30、40、94–100 |
| 显式会话 Worktree | CLI `-w` / `--worktree`、EnterWorktree/ExitWorktree、真实 HTTP 入口；目录切换提交可恢复，清理前迁移共享目录的空闲子会话，长 Hook 可取消 | 91–93 |
| `/batch` | Core 与实际 CLI 使用同一个原生提示模板；检查 Git 与参数，避免重复追加及二次解释用户文本 | 99 |
| Dynamic Workflow | 总上限 1000、并发上限 16、集合上限 4096；隔离脚本、有限预算、结果复用及失败选择性恢复；历史运行面板原生恢复／重跑、限流等待／继续、保存与再次调用；真实启动审批、会话授权、deny 优先及共享 daemon 交互已复核 | 77–90 |

本机 Teams 已按用户最新要求启用：用户环境变量及实际 `stodex.cmd` 入口设置 `STODEX_EXPERIMENTAL_AGENT_TEAMS=1`，运行时检查为 `teamsEnabled=true`；现有进程需重启以加载。兼容 `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`，Stodex 变量优先。当前仅启用／验证 Windows in-process 模式；tmux/iTerm2 分屏后端仍按用户要求暂缓。CCB 仅作参考，其默认值不覆盖用户指令。

实现沿用 Stodex 的 durable inbox、SessionExecution 单所有者、原有 Runner 与权限边界。正常退出会结算所属工作；进程崩溃后保留任务与转录，但不会把磁盘上的旧 running 状态视作真实执行所有者。后台进程的空闲回收不删除会话历史。

已完成的真实 Tiaohe Luna 验收：在独立测试目录创建两个普通子 Agent，各执行一次真实 Read；主 Agent 收齐结果输出 `ALPHA=81; BETA=77; TOTAL=158`。主、子会话模型均为 `tiaohe/gpt-5.6-luna`，耗时 219.897 秒，清理耗时 492 毫秒，残留测试宿主为 0。报告位于 `D:\stodex-tests\agent-collaboration-live-1789552257750\report.json`。前一次真实请求收到上游“无可用账号”，单独记作未通过，没有混入成功统计。

回归还包含真实 Git、Hook 命令、独立 CLI 进程、HTTP、组件键盘交互，以及可控 Provider 下的竞争条件。一次实际模型验收不代表大型项目交付质量或性能基准，也不代表全仓库测试全部通过。最新验收见 [全量引入进度](./agent-collaboration-progress.md)；此前真实模型结果见 [本机协作验收报告](./agent-collaboration-verification.md)。1000 Agent 使用测试适配器验证，商业供应商真实额度耗尽／重置和其他平台未计作通过。

---

# 1. Claude Code 并不只有一种 Agent 模式

Claude Code 当前的 Agent 协作不是一个单一系统，而是多个层级共同组成：

```text
Claude Code
│
├── Direct Tools
├── Subagents
├── Agent View
├── Agent Teams
├── Cross-session Messaging
├── Dynamic Workflows
└── Worktrees
```

它们分别解决不同问题：

| 能力 | 主要用途 |
|---|---|
| Direct Tools | 当前 Claude 直接读写文件、运行命令 |
| Subagents | 在一个 Main Session 内委派局部任务 |
| Agent View | 用户同时管理多个独立 Background Sessions |
| Agent Teams | Team Lead 协调多个长期协作 Teammates |
| Cross-session Messaging | 独立 Session 之间发送消息 |
| Dynamic Workflows | 使用 JavaScript Runtime 大规模程序化编排 |
| Worktrees | 为并行编辑提供 Repository / Filesystem 隔离 |

([Claude Code agents](https://code.claude.com/docs/en/agents))

---

# 2. Main Claude Session

用户平时启动的 Claude Code 会话可以看成：

```text
User
  │
  ▼
Main Claude Session
```

Main Session 拥有：

- 当前 Conversation；
- 当前 Context Window；
- Project Context；
- `CLAUDE.md`；
- Skills；
- MCP Servers；
- Tool Permission State；
- Session State。

它既可以自己调用工具，也可以创建 Subagent、Agent Team 或 Workflow。

---

# 3. Direct Tools

最普通的执行方式是 Main Claude 自己使用工具：

```text
User Request
     │
     ▼
Main Claude
     │
     ├── Read
     ├── Edit
     ├── Bash / PowerShell
     ├── Search
     └── MCP Tools
```

此时：

- 没有额外 Agent；
- Tool Result 直接进入 Main Context；
- 下一步继续由 Main Claude 判断；
- 适合规模较小、上下文连续性要求高的任务。

---

# 4. Agent Tool

Claude Code 使用 Agent Tool 创建 Subagent。

概念上：

```text
Main Claude
    │
    │ Agent(...)
    ▼
Subagent
```

Subagent 是 Main Session 委派出去的 Worker。

它通常：

- 接收一个明确任务；
- 在自己的 Context 中执行；
- 调用被允许的 Tools；
- 完成后把 Result 返回给 Parent；
- 不等于一个完全独立、由用户长期管理的 Session。

([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 5. Built-in Agents

Claude Code 自带若干内置 Agent 类型。

常见概念包括：

```text
Explore
Plan
General-purpose
```

不同内置 Agent 的目标不同：

- `Explore`：偏向只读搜索、理解代码库；
- `Plan`：偏向分析和制定实现计划；
- `General-purpose`：可执行较完整的通用任务。

Claude 会根据任务选择合适的 Agent 类型，也可以由用户在 Prompt 中明确要求。

([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 6. Custom Subagents

用户可以定义自己的 Custom Subagent。

例如：

```text
security-reviewer
test-writer
migration-worker
documentation-agent
```

Custom Subagent Definition 可以描述：

- Agent 名称；
- Description；
- Prompt Body；
- Model；
- Tools；
- Permission Mode；
- Skills；
- Hooks；
- MCP Servers；
- Worktree Isolation。

这样，同一个专业 Agent 可以在多个任务中重复使用。

([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 7. Subagent Definition 的位置

Custom Subagent 通常通过 Markdown Definition 保存。

常见作用域包括：

```text
Project-level
User-level
Plugin-provided
```

项目级 Definition 可以跟随 Repository 共享；用户级 Definition 可以跨项目复用。

Claude Code 会按照当前支持的作用域和优先级加载这些 Definitions。

([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 8. Subagent Definition 的基本结构

一个概念化 Definition 可以写成：

```yaml
---
name: security-reviewer
description: Review authentication and authorization changes
model: inherit
tools:
  - Read
  - Grep
  - Glob
---

Inspect the requested code carefully.
Return concrete findings with file references.
```

其中：

- Frontmatter 控制 Agent 配置；
- Markdown Body 构成 Agent 的主要 Prompt；
- `description` 帮助 Claude 判断何时适合使用它。

具体字段以当前 Claude Code 版本为准。

([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 9. Subagent Model

Subagent 可以：

```text
inherit parent model
```

也可以在 Definition 或调用时选择特定模型。

未启用 FORCE 时，按首个适用来源选择：

| 优先级 | 来源 |
| --- | --- |
| 1 | 调用显式指定的 model |
| 2 | Subagent Definition 的 model；`inherit` 直接取父模型 |
| 3 | `CLAUDE_CODE_SUBAGENT_MODEL`，且值不是 `inherit` |
| 4 | 父模型 |

`CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` 跳过前两级。Fork 始终使用父模型；内置 Explore 的模型上限等例外见[官方模型规则](https://code.claude.com/docs/en/sub-agents#run-every-subagent-on-one-model)。

不同 Agent 使用不同模型时，可以在成本、速度和能力之间做分工。

---

# 10. Subagent Tools

Custom Subagent 可以限制可用 Tools。

例如只允许：

```yaml
tools:
  - Read
  - Grep
  - Glob
```

这意味着 Agent 可以检查代码，但不能直接修改文件或运行任意命令。

Tool 限制可以用于：

- Read-only Review；
- 安全边界；
- 角色分工；
- 降低误操作风险；
- 缩小 Agent 的行动空间。

([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 11. Subagent Permission Mode

Subagent 的 Tool Call 仍然受 Permission System 约束。

需要区分：

```text
Agent capability
        ≠
User authorization
```

即使 Agent 的 Tool List 中存在某个 Tool，也不代表它可以绕过用户权限。

Permission Mode、Tool Allow / Deny Rule 和 Runtime Approval 共同决定具体操作能否执行。

| 主会话模式 | 子 Agent 生效模式 |
| --- | --- |
| `bypassPermissions` / `acceptEdits` / `auto` | 继承主模式，忽略定义中的模式 |
| `default` / `dontAsk` / `plan` | 使用定义中的模式；未设置则继承主模式 |

后者若定义为 `bypassPermissions`，仍保留主模式；这项防止自行提升权限的规则自 v2.1.267 起生效。插件 Agent 的 `permissionMode` 不参与覆盖。[官方权限规则](https://code.claude.com/docs/en/sub-agents#permission-modes)

---

# 12. Skills、Hooks 与 MCP

Custom Subagent 还可以结合：

```text
Skills
Hooks
MCP Servers
```

用途分别包括：

- Skills：加载特定任务方法与约束；
- Hooks：在 Agent 生命周期或 Tool 事件前后执行规则；
- MCP Servers：提供外部工具与数据源。

这些能力使 Subagent 不只是一个 Prompt，而是可配置的专业 Worker。

([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 13. Fresh Subagent Context

非 Fork 的 Subagent 使用独立 Context。

```text
Main Context
    │
    │ task prompt
    ▼
Fresh Subagent Context
```

非 Fork 的 Subagent 不复制 Parent 的完整 Conversation；Fork 才继承父上下文。

Fork mode 交互默认开启，`-p` / SDK 默认关闭；`CLAUDE_CODE_FORK_SUBAGENT=1/0` 可覆盖。交互默认值自 v2.1.232 起生效。开启使模型可以选择 Fork，不会把所有子 Agent 变为 Fork。[官方说明](https://code.claude.com/docs/en/sub-agents#turn-fork-mode-on-or-off)

它通常获得：

- Parent 提供的 Task Prompt；
- 必要的 Project Context；
- `CLAUDE.md`；
- Agent Definition；
- 可用 Skills / Tools / MCP；
- 自己执行过程中产生的 Tool Results。

因此，Spawn Prompt 必须包含足够的任务背景。

([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 14. Automatic Delegation

Claude Code 可以自动判断是否需要委派。

```text
User Task
   │
   ▼
Main Claude
   │
   ├── solve directly
   └── delegate to Subagent
```

是否委派通常取决于：

- 任务是否可以独立拆分；
- 是否需要并行搜索；
- 是否需要隔离大量中间上下文；
- 是否存在合适的 Custom Subagent；
- 当前权限与并发条件。

用户也可以明确要求 Main Claude 使用某个 Agent。

---

# 15. Foreground Subagent

Foreground Subagent 会阻塞 Parent 当前流程，直到返回结果。

Agent Tool 调用按首个匹配条件决定前后台：

| 条件 | 执行方式 |
| --- | --- |
| In-process Teammate 发起 | 前台；定义 `background: true` 会报错 |
| `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` | 前台 |
| Fork mode 开启 | 后台，移除 `run_in_background` 参数 |
| Fork mode 关闭 | Claude 默认选择后台，需要先取得结果时可选择前台；定义 `background: true` 强制后台 |

Teammate 在 fork mode 关闭且后台未禁用时，显式传 `run_in_background: true` 也会报错。`context: fork` Skill 使用其独立执行规则。[官方说明](https://code.claude.com/docs/en/sub-agents#run-subagents-in-foreground-or-background)

```text
Main
 │
 │ spawn
 ▼
Subagent
 │
 │ work
 ▼
Result
 │
 ▼
Main continues
```

适合：

- 下一步依赖 Agent 结果；
- 单个审查或研究任务；
- 严格的顺序执行；
- Parent 需要立即综合结果。

---

# 16. Background Subagent

Background Subagent 可以在 Parent 继续工作的同时运行。

```text
Main ───────────────► continues
  │
  └── Background Subagent ──► result
```

它适合：

- 独立的长时间搜索；
- 测试运行；
- 大文件检查；
- 与主任务并行的 Review。

Background 不等于脱离当前 Session 的永久服务；其生命周期仍受 Claude Code 当前运行模型约束。

([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 17. Parallel Subagents

Main Claude 可以同时启动多个彼此独立的 Subagents。

```text
                 ┌── Agent A
Main Claude ─────┼── Agent B
                 └── Agent C
```

常见拆分方式：

- Backend / Frontend / Tests；
- 不同目录；
- 不同方案；
- 多个独立 Review 维度；
- 多源 Research。

并行的前提是任务间没有必须先后满足的依赖，或者依赖已被明确隔离。

---

# 18. Sequential Subagents

Subagent 也可以按顺序执行：

```text
Agent A
   │ result
   ▼
Agent B
   │ result
   ▼
Agent C
```

例如：

```text
Explore architecture
        ↓
Implement change
        ↓
Review implementation
```

后一个 Agent 的 Prompt 可以包含前一个 Agent 的结果。

但这类编排仍主要由 Main Claude 逐步判断，不是独立 Script Runtime。

---

# 19. Named Agents

Agent 可以具有可识别的 Name。

例如：

```text
backend
frontend
reviewer
```

Named Agent 让 Parent 或其他允许通信的 Agent 能够：

- 指定消息接收者；
- 区分并行 Worker；
- 跟踪任务归属；
- 恢复或继续特定 Agent。

Name 是协作标识，不等于完整 Session State。

---

# 20. Agent IDs

运行时还可以使用 Agent ID 标识具体实例。

```text
Agent Definition
      │
      ├── instance A → agent id A
      └── instance B → agent id B
```

同一个 Definition 可以产生多个实例，因此：

```text
Agent type/name
      ≠
Agent instance id
```

Resume、状态查询和定向通信需要使用运行时返回的准确标识。

---

# 21. SendMessage

支持通信的 Agent 可以使用消息机制：

```text
Agent A
   │
   │ SendMessage
   ▼
Agent B
```

消息主要传递文本内容。

它不会自动复制：

- 完整 Conversation；
- 全部 Tool Results；
- 文件内容；
- 整个 Context Window；
- 权限授权。

因此 Agent Message 应包含接收方完成下一步所需的关键信息。

---

# 22. Sibling Roster

在支持 Agent Discovery 的环境中，Agent 可以看到可通信对象的 Roster。

概念上：

```text
Current Agent
    │
    └── roster
         ├── Agent A
         ├── Agent B
         └── Agent C
```

Roster 用于发现：

- Agent Name；
- Agent ID；
- 当前状态；
- 可通信目标。

具体可见范围取决于 Subagent、Team 或 Cross-session 环境。

---

# 23. Resume Subagent

已创建的 Subagent 可以在支持的生命周期内被 Resume。

```text
Subagent Run 1
    │
    │ saved agent state / transcript reference
    ▼
Resume
    │
    ▼
Subagent Run 2
```

Resume 与重新创建 Fresh Agent 不同：

- Fresh Agent 从新的 Context 开始；
- Resume 尝试继续已有 Agent 的执行上下文或会话状态。

具体可恢复内容和持续时间取决于当前 Claude Code 实现。

---

# 24. Nested Subagents

Subagent 可以在允许的环境中继续创建子 Agent。

```text
Main
 └── Agent A
      └── Agent B
           └── Agent C
```

这可以用于分层分工，例如：

```text
Main
 └── Audit Coordinator
      ├── Dependency Reviewer
      ├── Security Reviewer
      └── Test Reviewer
```

但 Nested Subagent 受深度、并发和生命周期限制。

交互会话中，发起者等待下级后台结果再汇总；非交互 / SDK 不等待，发起者结束后的迟到结果交给主会话。[官方嵌套规则](https://code.claude.com/docs/en/sub-agents#let-subagents-spawn-their-own-subagents)

([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 25. Depth Limit

Nested Agent 不能无限递归。

当前默认最多主会话以下 3 层，可用 `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` 修改，设为 `1` 即关闭嵌套。到达上限时移除普通子 Agent 的 Agent Tool；Fork 保留工具定义，但调用拒绝新建。[官方说明](https://code.claude.com/docs/en/sub-agents#let-subagents-spawn-their-own-subagents)

```text
Parent
  └── Child
       └── Grandchild
            └── ...
```

Claude Code 会限制嵌套深度，以避免：

- 无限 Spawn；
- 失控成本；
- 难以追踪的权限链；
- 复杂生命周期；
- 过多并发进程。

因此 Nested Agent 应作为有限层级的任务拆分，而不是递归无限扩张。

---

# 26. Concurrency Limit

普通 Subagent 默认并发上限为 20，由 `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` 配置。

```text
Requested parallelism
          │
          ▼
Runtime concurrency limit
```

超限的新建 Agent 调用直接报 `Concurrent subagent limit reached`，不自动排队；活动数下降后才可新建。

续跑和用户 `/subtask` 不受新建检查阻止，但占槽；Workflow / Team 使用各自限制，ultracode 豁免此限制。[官方说明](https://code.claude.com/docs/en/sub-agents#concurrent-subagent-limit)

---

# 27. Subagent Transcript Persistence

Subagent 的执行过程可以保存 Transcript 或关联状态。

概念上：

```text
Agent Prompt
Tool Calls
Tool Results
Final Result
     │
     ▼
Agent Transcript
```

Transcript 用于：

- 调试；
- 查看 Agent 做过什么；
- Resume；
- 审核 Tool Calls；
- 理解最终结果来源。

Subagent Result 返回 Parent 时，通常是整理后的输出，不代表整个 Transcript 都自动进入 Parent Context。

---

# 28. Forked Subagent

Forked Subagent 与普通 Fresh Subagent 不同。

```text
Parent Context
      │
      │ fork
      ▼
Forked Subagent Context
```

Forked Subagent 可以继承 Parent 当前 Conversation Context，再在独立分支中继续执行。

这适合：

- 任务高度依赖当前长对话；
- 不希望手工重写背景；
- 需要从同一个推理状态探索不同方向。

它仍然属于 Parent 的 Subagent 体系，并不是一个独立 Background Session。

---

# 29. Forked Subagent 与 Forked Session

Claude Code 中“Fork”至少可能指两种不同对象。

## Forked Subagent

```text
Parent Session
    │
    └── Forked Subagent
```

特点：

- 继承 Parent Context；
- 仍属于 Parent 的 Delegated Worker；
- 结果回到 Parent；
- 生命周期受 Parent Agent 结构管理。

## Forked Session

```text
Original Session
      │
      ├── Original Conversation
      └── Forked Conversation
```

这是复制整个 Conversation，形成新的独立 Background Session。

| Agent View 状态 | `/fork` | `/subtask` |
| --- | --- | --- |
| 开启 | 复制为独立 Background Session，结果不自动返回原会话 | 创建 Forked Subagent |
| 关闭 | 创建 Forked Subagent，结果返回调用方 | 不可用 |

独立会话的 `/fork` 行为自 v2.1.212 起生效；v2.1.161～v2.1.211 的 `/fork` 创建 Forked Subagent。[官方命令说明](https://code.claude.com/docs/en/agent-view#copy-the-session-with-fork)

所以必须区分：

```text
Forked Subagent
```

和：

```text
Forked Session
```

它们不是同一个东西。

---

# 30. Subagent Worktree Isolation

Custom Subagent 可以设置：

```yaml
isolation: worktree
```

使它运行在独立 Git Worktree 中。

```text
Main checkout

├── Subagent A worktree
├── Subagent B worktree
└── Subagent C worktree
```

Subagent 的 Bash / PowerShell 等操作在对应 Worktree 中执行。([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 31. Agent View

Agent View 是另一类并行模型。

入口：

```bash
claude agents
```

Agent View 不是 Main Claude 自动 Spawn 一堆 Worker，而是：

> 用户同时管理多个独立 Claude Code Background Sessions。

([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

结构：

```text
                    User
                     │
              Claude Agent View
        ┌────────────┼────────────┐
        ▼            ▼            ▼
    Session A    Session B    Session C
      Task A       Task B       Task C
```

---

# 32. Agent View 中的 Session

每一个 Agent View Worker 都是：

```text
完整 Claude Code Conversation
```

不是 Subagent。

拥有自己的：

- Context；
- Conversation；
- Process；
- Tool Calls；
- Permission State；
- Session State。

Background Session 可以在用户离开 Terminal 以后继续运行。([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

---

# 33. Dispatch

在 Agent View 输入：

```text
Fix the authentication bug
```

就会创建一个新的 Background Session。

再输入另一条：

```text
Review PR #123
```

不会作为上一个 Session 的 Follow-up。

而是：

```text
Session A → Fix bug

Session B → Review PR
```

两个独立运行。([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

---

# 34. Agent View 基本状态

Agent View 会把多个 Session 按当前状态展示，例如：

```text
Needs input

Working

Completed
```

用户可以同时观察多个 Agent。([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

---

# 35. Peek / Reply

用户可以选择 Agent Row：

```text
Space
```

查看最近输出。

还可以直接发送 Reply，而不进入完整 Conversation。

```text
Agent View
    │
    │ reply
    ▼
Session A
```

([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

---

# 36. Attach / Detach

用户也可以：

```text
Agent View
    │
    ▼
Attach
    │
    ▼
Full Claude Session
```

进入完整 Agent Conversation。

之后再 Detach 回 Agent View。

Attach 后，该 Session 的行为与普通 Interactive Claude Code Session 基本一致。([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

---

# 37. 将现有 Session Background

已有 Claude Code Session 可以通过：

```text
/background
/bg
```

或对应快捷操作变成 Background Session。

Session 会继续运行，并出现在 Agent View。([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

---

# 38. Agent View `/fork`

在一个正常 Session 中执行：

```text
/fork
```

可以复制整个 Conversation：

```text
Original Session
       │
       ├──────────────┐
       ▼              ▼
   Original       Background Copy
```

Fork 以后两个 Conversation 相互独立。

一个 Session 后续产生的 Tool Results 不会自动出现在另一个 Session 中。([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

---

# 39. Agent View Supervisor

Background Sessions 并不是依赖当前前台 Terminal 一直运行。

Claude Code 使用 Background Supervisor Service 管理它们。

```text
Supervisor
 │
 ├── Background Session A Process
 ├── Background Session B Process
 └── Background Session C Process
```

因此关闭 Agent View 后，Background Session 仍可继续运行。

Agent View 后续可以重新连接这些 Session。([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

---

# 40. Agent View 与 Worktree

在 Git Repository 中，Background Session 默认会在需要修改代码前移动到独立 Worktree，以减少多个 Session 编辑同一 Checkout 的冲突。

可以通过配置关闭这种行为：

```json
{
  "worktree": {
    "bgIsolation": "none"
  }
}
```

([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

---

# 41. Agent View 的定位

Agent View 的 Coordinator 是：

```text
User
```

而不是一个 Team Lead。

所以：

```text
Agent View

User
 ├── Session A
 ├── Session B
 └── Session C
```

本身没有 Agent Team 那种 Shared Task List 或自动 Lead Coordination。

如果这些独立 Session 需要交流，可以结合：

```text
Cross-session Messaging
```

使用。([Claude Code agents](https://code.claude.com/docs/en/agents))

---

# 42. Agent View 当前状态

Agent View 当前属于：

```text
Research Preview
```

后台 Session：

- 消耗独立 Usage；
- 运行在本机；
- 机器关机后不继续运行；
- 可以在 Agent View 中恢复和管理。

([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

---

# 43. Agent Teams

Agent Teams 是 Claude Code 的协作式多 Agent 模式。

```text
                    Team Lead
                       │
            ┌──────────┼──────────┐
            ▼          ▼          ▼
        Teammate A Teammate B Teammate C
            │          │          │
            └──────────┼──────────┘
                       │
                Shared Task List
                       │
                    Mailbox
```

Teammates 是独立 Claude Code instances，而不是普通 Parent 内部的一次临时推理。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 44. Agent Teams 当前状态

Agent Teams 当前仍然是：

```text
Experimental
```

并且：

```text
Disabled by default
```

需要：

```text
CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1
```

开启。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 45. Team Lead

Main Claude Code Session 成为：

```text
Team Lead
```

Lead 负责：

- Spawn Teammates；
- Coordinate；
- Assign Tasks；
- 接收 Agent 消息；
- 综合 Team Results。

Lead 自己仍然是一个完整 Claude Code Session。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 46. Teammates

Teammate 是：

```text
独立 Claude Code instance
+
独立 Context Window
```

Teammate 不会继承 Team Lead 的完整 Conversation History。

启动时通常获得：

- Regular Project Context；
- `CLAUDE.md`；
- MCP Servers；
- Skills；
- Lead 的 Spawn Prompt。

([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 47. Team 创建触发

交互会话启用 `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` 后，Lead 的命名调用满足以下条件才创建 Teammate：调用不是 Fork，且调用参数未传 `isolation`。

```text
Lead
 │
 │ Agent(name="backend")
 ▼
Teammate backend
```

因此，带 `name` 并非无条件转换为 Teammate：`-p` / Agent SDK 中仍为普通 Subagent；定义文件中的 `isolation` 与调用参数中的 `isolation` 也应区分。只有 Lead 能创建 Teammate，成员不能创建嵌套 Team。[官方启动条件](https://code.claude.com/docs/en/agent-teams#how-claude-starts-agent-teams)

不需要旧版本中的：

```text
TeamCreate
TeamDelete
```

当前这两个 Tool 已不存在。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 48. Team Display Modes

Agent Teams 当前支持两种主要 UI 运行方式。

## In-process

所有 Teammate 在 Main Terminal 中运行。

通过 Agent Panel 切换和查看。

```text
Lead Terminal
├── Agent A
├── Agent B
└── Agent C
```

这是当前默认模式。

## Split Panes

每个 Teammate 一个 Pane。

```text
┌─────────┬─────────┐
│ Lead    │ Agent A │
├─────────┼─────────┤
│ Agent B │ Agent C │
└─────────┴─────────┘
```

需要 tmux 或 iTerm2 等支持。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 49. Team Model Selection

Claude 可以自己决定 Spawn 多少 Teammates。

用户也可以明确要求：

```text
Spawn 4 teammates
```

Teammate 模型按首个适用来源选择：

| 优先级 | 来源 |
| --- | --- |
| 1 | Spawn prompt 指定的模型 |
| 2 | Subagent Definition 的 model；`inherit` 直接选择 Lead 模型 |
| 3 | `CLAUDE_CODE_SUBAGENT_MODEL`，且值不是 `inherit` |
| 4 | Lead 当前模型 |

`CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` 跳过前两级，从第 3、4 级选择，不再使用调用或定义中的模型。该规则自 v2.1.257 起生效；组织的模型 allowlist 仍会约束最终选择。[官方模型规则](https://code.claude.com/docs/en/agent-teams#specify-teammates-and-models)

---

# 50. Shared Task List

Agent Team 的核心组件之一：

```text
Shared Task List
```

Task 当前核心状态只有：

```text
pending

in progress

completed
```

([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 51. Task Dependencies

Task 可以具有依赖。

```text
Task A

Task B depends on A
```

那么：

```text
A incomplete
→ B blocked

A completed
→ B becomes available
```

Claude Code 自动管理 Dependency Unblocking。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 52. Lead Assignment

Lead 可以明确分配：

```text
Task 1 → Agent A

Task 2 → Agent B
```

---

# 53. Self-claim

Teammate 完成一个 Task 后，也可以：

```text
inspect task list
       │
       ▼
find unassigned + unblocked task
       │
       ▼
claim
```

不要求所有 Task 都由 Lead 一个一个发下去。

Task Claim 使用 File Locking 防止两个 Agent 同时 Claim 同一个 Task。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 54. Task Tools

在支持 Task Tools 的 Team 中会存在类似：

```text
TaskCreate

TaskGet

TaskList

TaskUpdate
```

用于维护 Shared Task List。

如果当前 Environment 没有 Task Tools，则 Teammates 主要依靠 Message 协作，而不是 Shared Task List。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 55. Mailbox

Agent Team 的另一个核心组件：

```text
Mailbox
```

每个 Agent 都有 Inbox。

结构类似：

```text
Team
 │
 ├── Lead Inbox
 ├── Agent A Inbox
 ├── Agent B Inbox
 └── Agent C Inbox
```

当前实现会把 Mailbox 数据存储到对应 Team Runtime Directory 中。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 56. Peer-to-peer Messaging

Teammate 可以直接：

```text
Agent A
   │
   │ SendMessage
   ▼
Agent B
```

不要求：

```text
Agent A
   ↓
Lead
   ↓
Agent B
```

这是 Agent Teams 相比传统 Parent / Worker Subagent 模型非常重要的区别。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 57. Automatic Message Delivery

Teammate 消息会自动投递。

Lead 不需要：

```text
poll Agent A
poll Agent B
poll Agent C
```

Agent 完成时还会自动产生 Idle / Completion Notification。

API Error 也可以通知 Lead。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 58. User Direct Interaction

用户可以直接进入某个 Teammate 的 Session。

```text
User
 │
 ├── Lead
 ├── Backend
 ├── Frontend
 └── Reviewer
```

可以直接：

- 给 Agent 新要求；
- Redirect；
- Ask follow-up；
- Stop Agent。

不需要所有 User Interaction 都经过 Lead。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 59. Team Plan Mode

如果 Lead 在 Plan Mode 中 Spawn Teammate：

```text
Lead plan mode
      │
      ▼
Teammate
      │
  read-only plan
      │
      ▼
Plan ready
```

Teammate 会发送：

```text
Plan Approval Request
```

给 Lead。

当前 Claude Code 会在 Lead Session 收到后自动批准这类 Plan Approval，然后 Teammate 退出 Plan Mode 开始 Implementation。

普通 Edit / Command Permission 仍然走 Permission System。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 60. Teammate Permission

Teammate 默认从 Lead 开始时继承 Permission Mode。

例外：

```text
dontAsk
```

不会按普通规则继承。

如果 Lead 使用：

```text
--dangerously-skip-permissions
```

则 Teammates 同样继承。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

Spawn 后可以修改单独 Teammate Permission Mode。

但当前不能在 Spawn 时直接给每个 Teammate 设置不同 Permission Mode。

---

# 61. Agent Message 不能替代 User Permission

Agent A 发送：

```text
“用户已经批准了”
```

不会被当作用户授权。

Agent Message：

- 不能代替 User Permission；
- 不能绕过 Permission System；
- 不能借另一个 Agent 间接完成已经被拒绝的操作。

([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 62. Subagent Definition 复用于 Teammate

已有 Custom Subagent Definition 可以用于 Agent Team Teammate。

例如：

```text
security-reviewer
```

既可以：

```text
Main
 └── security-reviewer Subagent
```

也可以：

```text
Lead
 └── security-reviewer Teammate
```

([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 63. Definition 并非完整原样继承

Subagent Definition 用作 Teammate 时，不是所有字段都完全原样套用。

例如：

## `tools`

可以限制 Teammate Tools。

In-process Teammate 会额外加入 Team Communication / Task Tools。

## `model`

可以应用。

## Prompt Body

In-process 与 Split-pane 模式处理不同。

## `skills`

Definition 中的 `skills` 不直接作为 Teammate 的同等预加载机制使用。

## `mcpServers`

Split-pane 与 In-process 行为也不同。

([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 64. Team Shutdown Protocol

Lead 可以发送结构化：

```text
shutdown request
```

给 Teammate。

Teammate 可以：

```text
approve
→ graceful exit
```

或者：

```text
reject
→ explanation
```

([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 65. Team Hooks

Agent Teams 支持几个重要 Hook：

```text
TeammateIdle

TaskCreated

TaskCompleted
```

例如：

```text
TaskCompleted Hook
     │
     │ exit code 2
     ▼
prevent completion
+
send feedback
```

因此 Hook 可以阻止一个 Agent 把质量不达标的 Task 标记为完成。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 66. Team Runtime Storage

当前 Team 使用 Session-derived Name。

主要 Runtime State 包括：

```text
~/.claude/teams/{team-name}/config.json

~/.claude/tasks/{team-name}/
```

Team Config 保存 Members、Session IDs、Pane 等 Runtime 信息。

Task List 则可以跨对应 Session 恢复存在一段时间。([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 67. Agent Team 限制

当前 Agent Teams 有几个重要限制。

## One Team Per Session

一个 Session：

```text
只能有一个 Team
```

不能在同一个 Session 同时创建多个 Named Team。

## No Nested Teams

不支持：

```text
Lead
 └── Teammate
      └── Team
```

只有原来的 Lead 管理 Team。

## Lead Fixed

不能：

```text
promote teammate → lead
```

也不能转移 Leadership。

## In-process Teammate Background Subagent 限制

In-process Teammate 自己 Spawn 的 Subagent 必须遵守特殊 Foreground 限制，不能让 Background Child 脱离 Lead Process 生命周期。

## Resume 限制

`/resume` 和 `/rewind` 当前不会完整恢复 In-process Teammate。

## Task State 可能滞后

Teammate 有时没有及时标 Task Complete，可能造成后续 Dependency Block。

([Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams))

---

# 68. Cross-session Messaging

Claude Code 可以让独立 Claude Code Sessions 互相通信。

结构：

```text
Independent Session A
          │
          │ SendMessage
          ▼
Independent Session B
```

这不要求两个 Session 在一个 Agent Team 中。([Claude Code Cross-session Messaging](https://code.claude.com/docs/en/cross-session-messaging))

---

# 69. Cross-session Messaging Tools

核心 Tools：

```text
ListAgents

SendMessage
```

`ListAgents`：

寻找当前可以通信的 Claude Sessions。

`SendMessage`：

向指定 Agent / Session 发送消息。([Claude Code Cross-session Messaging](https://code.claude.com/docs/en/cross-session-messaging))

---

# 70. 可发现对象

当前 Listing 可以包含：

```text
Subagents

Agent Team Teammates

Other local sessions

Cloud sessions

Remote Control sessions on other machines
```

([Claude Code Cross-session Messaging](https://code.claude.com/docs/en/cross-session-messaging))

---

# 71. Message ≠ Context Transfer

Cross-session Message 只传递：

```text
text message
```

不会自动传递：

- Sender Conversation History；
- Sender Context Window；
- 文件；
- 整个 Session State。

因此：

```text
SendMessage
```

和：

```text
Resume / Fork Conversation
```

是不同机制。([Claude Code Cross-session Messaging](https://code.claude.com/docs/en/cross-session-messaging))

---

# 72. Same-machine Messaging

同一台机器上 Session 间消息通过本地机制传递。

例如：

```text
Unix domain socket
```

或 Windows 对应的 Named Pipe。

Same-machine Communication 不需要把消息经过 Anthropic Server。([Claude Code Cross-session Messaging](https://code.claude.com/docs/en/cross-session-messaging))

---

# 73. Cross-machine / Cloud Messaging

Claude Code 还可以向：

```text
另一台机器上的 Claude Code Session

Cloud Session
```

发送消息。

这类能力与 Remote Control / Account Session Discovery 等机制结合。

同机通信走本地 Session socket；发现云端或其他机器的会话需连接 Remote Control，且当前认证为 claude.ai 登录。仅有 API Key 或第三方网关不提供这项跨机器发现能力。[官方可用条件](https://code.claude.com/docs/en/cross-session-messaging#availability)

离线 Remote Session 可以出现：

```text
offline
```

消息可以等待目标机器重新连接后到达。([Claude Code Cross-session Messaging](https://code.claude.com/docs/en/cross-session-messaging))

---

# 74. Cross-session Permission

可以分别控制：

```text
Inbound

Outbound
```

`crossSessionInbound` 按设置优先级取生效值：

| 值 | 接收行为 |
| --- | --- |
| `accept` | 交给模型 |
| `hold` | 显示通知但暂不交给模型；后续 `accept` 生效时释放 |
| `refuse` | 丢弃 |

未设置时，每条消息按双方权限分类判断：

| 接收方 | 发送方为普通权限类 | 发送方明确为绕过权限类 |
| --- | --- | --- |
| 普通权限类 | 投递 | 等待批准 |
| 绕过权限类 | 等待批准 | 投递 |

`auto`、`acceptEdits`、`dontAsk` 属于普通类；交互终端中，允许绕过权限时的 Plan 归入绕过类。发送成功不等于模型已收到，接收方仍可能暂存或丢弃。[官方接收规则](https://code.claude.com/docs/en/cross-session-messaging#control-inbound-messages)

出站可通过 Permission Deny 限制：

```text
SendMessage
ListAgents
```

阻止 Claude 主动查询或发送。([Claude Code Cross-session Messaging](https://code.claude.com/docs/en/cross-session-messaging))

---

# 75. Cross-machine Approval

可以设置：

```json
{
  "isolatePeerMachines": true
}
```

要求发送到其他机器前显式获得用户批准。

即使处于一些普通 Permission Prompt 会被跳过的模式，也可以对跨机器消息保持额外保护。([Claude Code Cross-session Messaging](https://code.claude.com/docs/en/cross-session-messaging))

---

# 76. Cross-session Messaging 限制

当前 Messaging Channel：

```text
Plain text only
```

Agent Team 内部的一些 Structured Protocol Message 不会作为普通 Cross-session Message 跨 Team 使用。

同机 Message 也存在大小上限。([Claude Code Cross-session Messaging](https://code.claude.com/docs/en/cross-session-messaging))

---

# 77. Dynamic Workflows

Dynamic Workflow 是 Claude Code 第四种主要 Agent 编排方式。

```text
Claude
 │
 │ writes workflow
 ▼
JavaScript Workflow
 │
 ├── Agent A
 ├── Agent B
 ├── Agent C
 └── ...
```

Claude 负责根据任务编写 Workflow Script。

真正的 Agent 调度则交给 Workflow Runtime。([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 78. Dynamic Workflow 的核心区别

普通 Subagent：

```text
Claude decides
→ Agent
→ Result
→ Claude decides again
```

Agent Team：

```text
Lead decides
→ Teammates
→ Shared Tasks / Messages
→ Lead decides again
```

Workflow：

```text
Claude writes orchestration code
            │
            ▼
        Runtime runs
            │
      script decides next
```

官方的核心区分就是：

> Workflow 把“Plan / Orchestration”从 Claude Conversation 移到了代码。

([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 79. Workflow Scale

官方定位大致为：

```text
Subagents
→ few delegated tasks per turn

Agent Teams
→ handful of long-running peers

Dynamic Workflow
→ dozens to hundreds of agents
```

([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

所以 Dynamic Workflow 用于：

- Codebase-wide Audit；
- 大规模 Migration；
- 数百文件处理；
- Cross-checked Research；
- 多阶段验证；
- 多轮搜索 / 修复循环。

---

# 80. Workflow Script

Workflow 是：

```text
JavaScript
```

并支持 Top-level `await`。

核心 Primitive 包括：

```text
agent()

pipeline()

parallel()

phase()

log()
```

([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 81. `agent()`

启动一个 Subagent。

概念上：

```javascript
const result = await agent("Inspect authentication code")
```

一个 Agent 完成后返回 Result。

---

# 82. `parallel()`

同时运行多个 Agent Task，并等待全部完成。

```text
              parallel
       ┌────────┼────────┐
       ▼        ▼        ▼
    Agent A  Agent B  Agent C
       │        │        │
       └────────┼────────┘
                ▼
              results
```

---

# 83. `pipeline()`

针对一个 Collection 为每个 Item 启动处理。

例如：

```text
files = 500

pipeline(files)
      │
      ├── Agent(file1)
      ├── Agent(file2)
      ├── Agent(file3)
      └── ...
```

适合 Migration / Audit 等任务。([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 84. `phase()`

Workflow 可以定义阶段。

```text
Phase 1
 ├── Agent
 ├── Agent
 └── Agent

Phase 2
 ├── Agent
 └── Agent
```

`phase()` 主要用于组织运行进度与 UI 展示。([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 85. Workflow Intermediate State

Workflow 最关键的架构区别之一：

中间结果主要保存于：

```text
Script Variables
```

而不是不断进入 Main Claude Context。

```text
Agents
  │
  ▼
Script variables
  │
  ▼
more agents
  │
  ▼
final result
  │
  ▼
Claude
```

Runtime 在与 Conversation 隔离的执行环境中执行脚本。([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 86. Workflow 不直接操作文件

Workflow Script 本身不能直接：

```text
read filesystem

write filesystem

run shell command
```

这些实际操作交给：

```text
Agents
```

Script 只负责：

```text
Orchestration
```

([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 87. Workflow Runtime 限制

当前官方 Runtime 的重要限制包括：

```text
最高约 16 个 Concurrent Agents
```

具体并发数可能根据 CPU Resource 降低。

单个：

```text
parallel()
或
pipeline()
```

最多接受：

```text
4096 items
```

整个 Workflow Run 最大：

```text
1000 agents
```

([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 88. Workflow 无普通 Mid-run User Input

Workflow Run 中不能随意：

```text
Stage 1
→ Ask User
→ Stage 2
```

普通 Run 不支持任意 Mid-run User Interaction。

主要自动 Pause 情形包括：

- Agent Permission Prompt；
- Usage Limit Wait。

如果需要人工阶段审核，官方建议拆成多个 Workflow Stage / Run。([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 89. Workflow Resume

Workflow 可以在 `/workflows` 中管理。

可以：

- 查看 Running / Completed；
- Pause / Resume；
- 重新运行；
- 在 Usage Limit Reset 后继续。

Workflow Runtime 会记录 Agent Results，并在恢复时决定复用已有结果还是重新执行对应 Agent。([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 90. Saved Workflows

Workflow 可以保存到：

```text
.claude/workflows/
```

供后续重复执行。

因此 Workflow 可复用的是：

```text
整个 orchestration
```

而不是仅仅某一个 Agent Prompt。([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 91. Worktrees

Worktree 是 Claude Code 并行 Agent / Session 的重要隔离机制。

它本身不是新的 Agent Coordination Mode。

作用是：

```text
相同 Repository
       │
       ├── Worktree A
       ├── Worktree B
       └── Worktree C
```

让多个 Claude Code Instance 不直接修改同一份 Checkout。([Claude Code Worktrees](https://code.claude.com/docs/en/worktrees))

---

# 92. Session Worktree

可以：

```bash
claude --worktree feature-auth
```

启动一个独立 Worktree Session。

默认类似：

```text
.claude/worktrees/feature-auth/
```

并建立对应 Branch。([Claude Code Worktrees](https://code.claude.com/docs/en/worktrees))

---

# 93. EnterWorktree

Claude 自己也可以调用：

```text
EnterWorktree
```

让当前 Session 进入 Worktree。

之后可以通过对应机制退出或切换。([Claude Code Worktrees](https://code.claude.com/docs/en/worktrees))

---

# 94. Subagent Worktree

Subagent Definition 可以：

```yaml
isolation: worktree
```

给单独 Subagent 创建隔离 Checkout。([Claude Code subagents](https://code.claude.com/docs/en/sub-agents))

---

# 95. Agent View Worktree

Background Session 在 Git Repository 中通常会在实际 Edit 前进入自己的 Worktree。

因此：

```text
Agent View

Session A → Worktree A
Session B → Worktree B
Session C → Worktree C
```

是一种官方支持的并行代码编辑方式。([Claude Code Agent View](https://code.claude.com/docs/en/agent-view))

---

# 96. Agent Teams 与 Worktree

Agent Teams 当前本身**不会自动给每个 Teammate 建立独立 Worktree**。

官方因此建议 Team Task 尽量避免多个 Teammate 同时修改相同文件。([Claude Code agents](https://code.claude.com/docs/en/agents))

这点需要和：

```text
Subagent isolation: worktree

Agent View background worktree
```

区分。

---

# 97. Worktree Lock

Claude Code 在相关 Agent / Background Session 使用 Worktree 时，会使用 Git Worktree Lock 防止 Cleanup 过程把正在执行任务的 Worktree 删除。

Agent 结束后再释放相关 Lock。([Claude Code Worktrees](https://code.claude.com/docs/en/worktrees))

---

# 98. Worktree Hooks

默认使用 Git Worktree。

但可以使用：

```text
WorktreeCreate

WorktreeRemove
```

Hook 替代默认实现。

因此也能适配：

- SVN；
- Perforce；
- Mercurial；
- 其他 VCS / 自定义 Workspace。

([Claude Code Worktrees](https://code.claude.com/docs/en/worktrees))

---

# 99. `/batch`

Claude Code 还提供：

```text
/batch
```

这是一个高层 Skill。

它会把一个大型 Change 拆分为约：

```text
5 ～ 30
```

个 Worktree-isolated Subagents，并让各 Agent 独立完成工作和相关 PR 流程。

但官方明确：

> `/batch` 是 Subagents + Worktrees 的 packaged use，而不是新的 Agent Coordination Style。

([Claude Code agents](https://code.claude.com/docs/en/agents))

---

# 100. 四种模式最终对比

| 维度 | Subagents | Agent View | Agent Teams | Dynamic Workflows |
|---|---|---|---|---|
| Coordinator | Claude Main | User | Claude Team Lead | Script Runtime |
| Worker | Subagent | Full Session | Full Teammate Session | Workflow Subagent |
| Context | 独立 Subagent Context | 独立 Session Context | 独立 Teammate Context | 独立 Agent Context |
| Main Context 隔离 | 是 | 完全独立 | 完全独立 | 很强，中间结果在 Script |
| 自动任务分派 | 是 | 否，主要用户 Dispatch | 是 | Script 控制 |
| Agent 间通信 | Named Agent 可通信 | 可配合 Cross-session Messaging | 原生 Peer Messaging | 主要由 Script 传 Result |
| Shared Task List | 取决于工具池，非默认 Team 共享 | 独立会话可显式共享 | 有，成员需具备 Task Tools | Script State |
| Task Dependencies | Claude 自己管理 | 用户自己管理 | 原生支持 | Script 控制 |
| Self-claim | 无原生 Team Queue | 无 | 有 | 不适用 |
| Nested Agents | 支持 | Session 可再用 Subagent | Teammate 可有限使用 Subagent，但不能 Nested Team | Script 可大规模 Spawn |
| Worktree | 可选 | Background 常自动隔离 | Team 本身不自动隔离 | Agent 可按 Workflow 设计隔离 |
| 规模定位 | 少量局部任务 | 多个独立 Session | 少量长期协作 Peer | 数十～数百 Agent |
| 谁决定下一步 | Claude | User | Lead / Team | Script |

独立会话设置同一个 `CLAUDE_CODE_TASK_LIST_ID` 可共享任务列表，这不是 Team 独有能力；也不意味着所有普通 Subagent 默认获得共享 Task Tools。[官方任务列表说明](https://code.claude.com/docs/en/interactive-mode#task-list)

([Claude Code Workflows](https://code.claude.com/docs/en/workflows))

---

# 101. Claude Code 当前完整协作结构

综合以后，可以把 Claude Code 当前 Agent Collaboration 画成：

```text
                              USER
                               │
        ┌──────────────────────┼──────────────────────────┐
        │                      │                          │
        ▼                      ▼                          ▼
 Main Claude Session       Agent View                 Existing Sessions
        │                      │                          │
        │                      │                     Cross-session
        │                      │                      Messaging
        │                      │                          │
        │                ┌─────┴─────┐                    │
        │                ▼           ▼                    │
        │            Session A   Session B ◄──────────────┘
        │
        ├──────────────── Direct Tools
        │
        ├──────────────── Subagent
        │                    │
        │                    ├── Fresh Context
        │                    ├── Foreground
        │                    ├── Background
        │                    ├── Named
        │                    ├── Resume
        │                    ├── SendMessage
        │                    ├── Worktree
        │                    │
        │                    └── Nested Subagent
        │                           │
        │                           └── Nested Subagent
        │
        ├──────────────── Forked Subagent
        │                    │
        │                    └── Parent Context Inherited
        │
        ├──────────────── Agent Team
        │                    │
        │                    ▼
        │                 Team Lead
        │                    │
        │            ┌───────┼───────┐
        │            ▼       ▼       ▼
        │          Agent A Agent B Agent C
        │            ↕       ↕       ↕
        │            └─── Mailbox ───┘
        │                    │
        │              Shared Task List
        │                    │
        │             dependency / claim
        │
        └──────────────── Dynamic Workflow
                             │
                             ▼
                        JS Runtime
                             │
                  ┌──────────┼──────────┐
                  ▼          ▼          ▼
              agent()    pipeline()  parallel()
                  │          │          │
                  └──────────┼──────────┘
                             ▼
                       Script Variables
                             │
                          phases
                             │
                             ▼
                       Final Result
```

---

# 102. 最重要的边界

理解 Claude Code Agent 协作时，必须区分下面几个概念。

## Subagent ≠ Teammate

Subagent：

```text
属于一个 Main Session 的 Delegated Worker
```

Teammate：

```text
Agent Team 中的独立 Claude Code Session
```

---

## Forked Subagent ≠ `/fork` Background Session

Forked Subagent：

```text
继承 Parent Context
但仍然属于 Subagent
```

Background Fork Session：

```text
复制整个 Conversation
成为独立 Claude Code Session
```

---

## Agent View ≠ Agent Teams

Agent View：

```text
User coordinates sessions
```

Agent Teams：

```text
Claude Lead coordinates sessions
```

---

## Worktree ≠ Agent

Worktree：

```text
Filesystem / Repository Isolation
```

并不是新的 Agent 类型。

---

## Cross-session Messaging ≠ Agent Team

Independent Sessions 也可以：

```text
ListAgents
+
SendMessage
```

进行通信。

不需要加入同一个 Team。

---

## Dynamic Workflow ≠ 普通 Claude Workflow Prompt

Dynamic Workflow：

```text
真正的 JavaScript Orchestration Runtime
```

Plan、Loop、Parallel 和 Intermediate Results 主要存在 Script 中。

---

## `/batch` ≠ 第五种 Agent 模式

`/batch` 是：

```text
Subagents
+
Worktrees
+
Skill Packaging
```

不是独立 Coordination Architecture。

---

# 103. 如果目标是“完整移植 Claude Code Agent 协作能力”

需要复现的 Claude Code 原生能力集合可以归纳为：

```text
Agent Tool

Built-in Agents
Custom Agent Definitions

Fresh Subagent Context
Fork Context

Automatic Delegation

Foreground Subagent
Background Subagent

Parallel Subagents
Sequential Subagents

Named Agents
Agent IDs

SendMessage
Sibling Roster
Resume

Nested Subagents
Depth Limit
Concurrency Limit

Subagent Transcript Persistence

Subagent Worktree Isolation

Agent View
Background Sessions
Dispatch
Peek
Reply
Attach
Detach
Background Supervisor
Session Fork

Agent Teams
Team Lead
Teammates
In-process Mode
Split-pane Mode
Shared Task List
Task Dependencies
Task Assignment
Self-claim
Task Locking
Mailbox
Peer-to-peer Messaging
Idle Notification
Plan Approval
Shutdown Protocol
Team Hooks
Team Permissions
Team Runtime State

Cross-session Messaging
ListAgents
Local Messaging
Cross-machine Messaging
Cloud Session Messaging
Inbound / Outbound Controls

Dynamic Workflows
Workflow Tool
JavaScript Runtime
agent()
pipeline()
parallel()
phase()
log()
Workflow State
Workflow Resume
Workflow Limits

Worktrees
Session Worktree
EnterWorktree
Subagent Worktree
Background Session Worktree
Worktree Lock
Worktree Hooks

/batch
```

这才构成目前 Claude Code 官方文档中完整的 **Agent / Parallel Work / Collaboration 能力版图**。([Claude Code agents](https://code.claude.com/docs/en/agents))

---

# 104. 一句话抽象 Claude Code 当前 Agent 协作设计

Claude Code 并不是只有一种 Multi-Agent Architecture。

它实际上同时提供四个层级：

```text
局部 Delegation
      ↓
Subagents

独立并行 Session
      ↓
Agent View

协作式 Multi-Agent
      ↓
Agent Teams

大规模程序化编排
      ↓
Dynamic Workflows
```

然后通过：

```text
SendMessage
+
Cross-session Messaging
+
Worktrees
```

把通信和执行隔离补齐。

因此如果后续要“移植 Claude Code Agent 协作机制”，不能只复制：

```text
Main Agent → Subagents
```

而应先明确 Claude Code 当前实际上存在：

```text
Subagent Layer

Session Layer

Team Layer

Workflow Runtime Layer

Messaging Layer

Worktree Isolation Layer
```

这六部分。

---

# 官方文档索引

- [Agents](https://code.claude.com/docs/en/agents)
- [Subagents](https://code.claude.com/docs/en/sub-agents)
- [Agent View](https://code.claude.com/docs/en/agent-view)
- [Agent Teams](https://code.claude.com/docs/en/agent-teams)
- [Cross-session Messaging](https://code.claude.com/docs/en/cross-session-messaging)
- [Dynamic Workflows](https://code.claude.com/docs/en/workflows)
- [Worktrees](https://code.claude.com/docs/en/worktrees)
