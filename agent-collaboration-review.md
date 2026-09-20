# Agent 协作移植 Review

日期：2026-09-17。审查对象：当前工作区本任务的生产代码 diff，包括未跟踪的 `packages/opencode/src/dynamic-workflow/relaunch.ts`；结合相邻调用链及回归测试。分屏 Teams、远程／云端通信仍不在本次范围。

修复状态：R1–R6 已修复。用户要求先完成文档后，已补齐最后一项 R6 Dynamic Workflow Agent Worktree 隔离。下列失败记录保留为修复前证据；全仓 review 仍进行中。

## 本轮实际新增与补齐

| 范围 | 实际变化 |
|---|---|
| Workflow 规模 | 总 Agent 上限恢复为 1000；恢复缓存也计数，父子 Workflow 共享上限；保留并发默认 3、硬上限 16、集合上限 4096 |
| Workflow 恢复 | 保留脚本／哈希／状态文件，写回可复用结果前缀；失败项重新执行，成功／停止项复用；重试结果追加替换及累计用量 |
| Workflow 面板 | 历史终止运行的 `r resume`／`n rerun`，新增原生 HTTP／SDK 入口；保存 args、并发、描述；审批覆盖后返回原面板，防止重复启动 |
| Workflow 权限与反馈 | 旧会话无启动规则时也执行真实审批，保留会话授权和 deny 优先；每次恢复独立完成通知；验证限流等待、取消及继续 |
| Team 与执行边界 | Workflow 子会话不加入宿主 Team；关闭 Team 保留独立 Workflow；修复默认 LocationServiceMap 依赖和 Team 准备／取消／输入交接 |
| 本机宿主与 Worktree | 共享终端退出尊重其他连接和后台保留；连接／附着按宿主身份校验；Worktree 准备可取消，目录提交和后代迁移保持一致；修复保留工作树的来源校验 |
| 配套 | SDK 脚本生成、相关回归测试、章节进度；状态栏读取实时权限模式 |

普通 Agent、自定义定义、Agent View、本机消息、Worktree 和 `/batch` 还包含此前已落地的基线，不应把这些全部记作本轮新增代码。

## 已确认问题

### R1 · P1：恢复校验前的暂停事件可改写运行归属（已修复）

- 位置：`packages/opencode/src/dynamic-workflow/runtime.ts` 的 `launch` 注册／归属校验，以及进度总线写入 `hostSessionID` 的回调。
- 原因：先将新宿主放入 `bindings`，再 `await loaded` 检查旧归属。此时控制入口已经可用；早到的 pause/resume 事件会把旧运行的 `hostSessionID` 更新成新宿主，后续比较因而通过。
- 复现：种入归属 `ses_owner` 的已完成运行，用 `ses_other` 调用 `launch(...resumeFromRunId...)`，在返回的 Promise 完成前同步调用 `control(pause)`。实际启动成功，归属变成 `ses_other`；预期应拒绝并保留原归属。后续脚本／启动数据写入也会使用同一 run 目录。
- 验证层级：实际 runtime、文件状态和隔离脚本；通过运行时接口构造确定性的早期控制时序，未将其宣称为远程 HTTP 攻击验收。
- 复现文件：`packages/opencode/.tmp/collaboration-review.test.ts`。包目录命令：`bun test ./.tmp/collaboration-review.test.ts`；**0 pass / 1 fail**，预期拒绝的断言失败。
- 日志：`%TEMP%\stodex-collaboration-review-owner.log`。输出包含 `pause.ok=true`、`result.ok=true`、`owner=ses_other`。
- 修复要求：归属验证必须使用不可被启动期控制事件覆盖的旧记录，并在验证完成前禁止改变持久化归属；同时保留合法恢复后的立即暂停／停止行为。

### R2 · P1：执行分支变化后的连续恢复会丢失历史预算（已修复）

- 位置：`packages/workflow-engine/src/engine/hooks.ts` 的分歧日志截断，以及 `src/engine/context.ts` 从现存 journal 预扣预算的逻辑。
- 原因：首次分歧恢复会计入所有旧消耗，但随后删除分歧处以后的旧 journal。下次恢复只从剩余日志计算，已花费但不再可复用的结果不再计费。
- 复现：同一 run、同一脚本 `await agent(args.target, { maxTokens: 4 }); return budget.spent()`，总预算 10；连续用 first、second、third 参数运行／恢复。实际三次均完成，后端分别消耗 4、4、4，累计 12；报告的 spent 却为 4、8、8。后端遵守每次收到的 maxTokens，没有伪造超额用量。
- 复现文件：`packages/workflow-engine/.tmp/collaboration-review.test.ts`。包目录命令：`bun test ./.tmp/collaboration-review.test.ts`；**0 pass / 1 fail**，累计消耗不超过 10 的断言失败。
- 日志：`%TEMP%\stodex-collaboration-review-budget.log`。使用真实文件 journal 和隔离脚本，Agent 后端为可控测试适配器。
- 修复要求：同一 run 的累计消耗不能随可复用结果的截断而减少；保留分歧历史已经发生的花费，并覆盖连续多次恢复场景。

## 结论

审查时确认了两个未修复问题，因此当时收回了“全部完成”的表述。用户随后要求修复；以下是修复结果，不用此前通过记录替代新边界验证。

## 修复与验证

- R1：同步注册控制句柄保持不变。运行真正开始前，暂停／继续仅保存控制状态，不发布会创建或改写进度记录的事件；归属验证仍读取原记录。合法运行开始时再投影保存的暂停状态。正式测试覆盖内存已加载／仅磁盘保存两种记录的 pause、resume、kill 共六种早期控制，校验归属、脚本内容及通知均不被非法恢复修改。运行时完整文件 **27 pass / 0 fail、139 断言**，包括合法启动时暂停／停止，日志 `%TEMP%\stodex-collaboration-review-fix-runtime.log`。
- R2：沿用文件 journal，截断时以原子替换写入保留结果及已丢弃结果的累计消费；追加和截断按 run 串行，避免覆盖并发完成的重试结果。`readOutputTokens` 返回包括不可复用结果在内的实际记账总数，参数分歧和脚本变更均不能重置预算。旧 journal 无需迁移即可读取；损坏的记账信息明确失败，不退回零预算。
- 正式引擎回归覆盖连续分歧、有／无缓存前缀、每次重新创建文件存储、脚本变更、达到预算后重放成功结果及拒绝新派发、并发重试／截断、重复截断和损坏记账的失败事件。完整 **224 pass / 0 fail、604 断言／21 文件**，日志 `%TEMP%\stodex-collaboration-review-fix-engine-final.log`。
- 两个原始复现文件均单独转绿，日志 `stodex-collaboration-review-owner-fixed.log`、`stodex-collaboration-review-budget-fixed.log`；前者拒绝其他宿主并保留 `ses_owner`，后者实际消耗由 `[4,4,4]` 修正为 `[4,4,2]`，累计 10。
- 最终宿主七文件 **58 pass / 0 fail、248 断言**（`stodex-collaboration-review-fix-host-final.log`）；Workflow Engine 与 OpenCode 的包内 `bun typecheck` 均通过（`stodex-collaboration-review-fix-engine-types-final.log`、`stodex-collaboration-review-fix-opencode-types.log`）。最终 worker 构建日志为 `stodex-collaboration-review-fix-worker-final.log`。
- 验证限制：旧版本已删除且没有保存的消费无法凭空还原；新版本从现存 journal 继续记账，并保留此后每次截断的消费。这里只修复本次 review 的两个缺陷，不宣称任意崩溃窗口或全仓库所有行为都已穷尽验证。

## 用户要求启用本机 Team

- 已将 Windows 用户环境变量 `STODEX_EXPERIMENTAL_AGENT_TEAMS` 设为 `1`；并在实际命令入口 `C:\Users\PC\.bun\bin\stodex.cmd` 中补充未设置时启用该变量，保证从尚未刷新的旧终端执行该命令也可启用。原入口备份在 `%TEMP%\stodex-before-teams-enabled.cmd`。
- 使用真实 `SubagentPolicy.resolve(true)` 验证结果：`teamsEnabled=true`；带名称的普通 Team 派发条件验证 `teammate=true`。未创建无关 Team 任务，也未终止用户现有进程；已运行进程需重启才读取新环境。分屏不在此次启用范围。
- 依据用户明确要求启用，不以 CCB 的默认行为决定 Stodex 是否开启；CCB 是参考，其默认值不覆盖用户指令。

## 协作专项复核（2026-09-17，接续审查）

本次只审查主文档对应的协作实现，结合此前批次 3A–3C、R1/R2 及截图问题的验证记录；不把这些历史测试重复累计为本轮测试。下表是审查分组，不是逐行代码覆盖率。分屏 Teams、跨机器／云端通信排除。

| 文档章节 | 审查边界 | 结果 |
|---|---|---|
| 1–27 | 普通／自定义 Agent、定义来源、模型／工具／权限继承、派发限额、持久化任务身份、精确重试、消息与通知 | 完成该组审查；续跑显示问题见 R3 |
| 28–30 | fresh/fork、父子关系、上下文复制与独立执行所有权 | 完成该组审查；内部维护 fork 与 Team 注册边界沿用已验证修复 |
| 31–42 | Agent View 的独立宿主、归属校验、真实待审批请求、复制／回复／停止及后台工作树 | 完成该组审查；历史本机进程与工作树测试见批次 3B |
| 43–67 | Team 生命周期、共享任务锁／依赖／领取、消息持久化、计划批准、停止／续跑、成员面板 | 完成该组审查；面板历史污染见 R4 |
| 68–76（排除 73、75 的远程部分） | 本机消息来源与载荷校验、接收策略、审批、去重、限量及持久化决定 | 完成该组审查；保留接收端权限边界，不把消息当作用户授权 |
| 77–90 | Dynamic Workflow 启动权限、脚本隔离、预算、暂停／停止、结果复用、恢复归属与保存 | 完成该组审查；R1/R2 保留，新增脚本链接越界见 R5 |
| 91–98 | Session／普通子 Agent／后台会话的 Worktree、锁、Hook、取消、清理和保留来源 | 完成该组审查；Dynamic Workflow 与 Worktree 的组合缺口见 R6 |
| 99–104 | `/batch` 的参数／Git 前置条件及共享模板；模式汇总与完成声明 | 完成该组审查；收回“除暂缓项全部能力接入”的无条件结论 |

### R3 · P2：停止后明确续跑仍显示已停止（已修复）

- `packages/tui/src-ink/app.tsx` 的本地 stopped/dismissed 集合未在服务端确认续跑后解除，真实子会话恢复运行后仍显示 `x to clear`。
- `state.tsx` 的普通 prompt 路径增加接收成功回调；只有 durable admission 成功才解除旧标记，失败保留停止状态。`send()` 保持原有立即返回约定，不等待模型执行或 HTTP 完成。
- 修前确定性 HTTP gate 测试 **1 pass / 1 fail**：`stodex-collaboration-review-resume-before-confirmed.log`。新增成功／拒绝两项按键回归，查看的是实际 TuiApp。
- 首版修改曾让 `send()` 等待 HTTP，完整回归发现 9 项延迟错误场景超时，已纠正该调用约定。旧全套运行中止，原日志 `stodex-collaboration-review-tui-final.log` 保留，不能记为通过。
- 续跑、Team 面板和延迟 prompt／command／compact 错误的专项复核 **12 pass / 0 fail、65 断言**：`stodex-collaboration-review-admission-compatibility.log`。

### R4 · P2：`/teams` 仍暴露历史内部 fork 和 Session 名称（已修复）

- 底部列表的过滤未覆盖 `ClaudeTeamsPanel`；旧 roster 中的记忆／维护会话仍可在此入口显示并被选中。
- 新增轻量 `team-member.ts`，底部 model 和 Team 面板共用成员识别及角色名称回退规则。过滤内部维护 fork 与 Workflow；不使用底部 30 秒保留窗口过滤成员面板，因此真实空闲成员仍可访问。
- 实际面板回归加入 `side_question`、`extract_memories`、`session_memory`、`auto_dream` 旧记录及 60 秒前的空闲成员，断言只剩正常成员、显示角色、不显示 `ses_`，并继续验证转录／输入／中断路由。

### R5 · P1：子 Workflow 可通过目录链接执行项目外脚本（已修复）

- `runWorkflow.ts` 的 `resolveSubScript` 和 `namedWorkflows.ts` 原先只检查字面路径。项目内 `.stodex/workflows` 指向项目外目录时，`workflow({ scriptPath })` 和 `workflow(name)` 均实际执行了外部脚本。
- Windows junction 真实文件复现 **0 pass / 2 fail**：`stodex-collaboration-review-workflow-link-repro.log`。最初夹具漏建父目录的日志单独保留，不用它作为产品缺陷证据。
- 现在读取前校验真实项目根与真实脚本路径，并读取校验后的路径；按名称调用也传递项目边界。每项同时验证项目内目录链接仍能正常返回结果。
- 引擎完整回归 **226 pass / 0 fail、612 断言／21 文件**：`stodex-collaboration-review-engine-final.log`；宿主完整七文件 **58 pass / 0 fail、248 断言**：`stodex-collaboration-review-host-final.log`。

### R6 · P2：Dynamic Workflow Agent 的 Worktree 隔离未接入（已修复）

- 修复前，适配器遇到 `params.isolation === "worktree"` 直接返回不支持。真实 HTTP 回归复现 **0 pass / 1 fail**：`stodex-workflow-worktree-before.log`。
- 参考 CCB backend 的独立 checkout、创建失败拒绝执行、干净删除／有修改保留行为，复用 Stodex `TaskIsolation`，将参数贯通 runtime → WorkflowV2 → SessionFork。普通模型启动和面板 relaunch 复用宿主 Runner 捕获的隔离服务，不进入普通 Task ledger，不改变 Static Workflow 的权限或执行方式。
- 真实子会话 Location 指向新 Worktree；Config 根据持久化隔离元数据继承宿主配置，工具继续受原权限和 Dynamic capability 交集约束。隔离子会话及后代使用现有原目录防写检查。创建失败保持 `worktree-failed`，不回退共享目录。
- Worktree 清理在 placement commit 中注册，取消／失败先停止相关后台命令，仍保证执行清理；干净 checkout 删除，有修改或仍有后台命令则保留，保留路径写入子会话元数据。来源和目标 Runner 的缓存均释放。恢复复用已完成结果；重跑／重启使用新的子会话与 Worktree。
- 新增 **10 个真实 HTTP／Git 场景全部通过**：隔离恢复／重跑与审批、运行中取消、单 Agent 重启、提前取消、写入后取消保留、真实写入与解锁、原目录防写、权限过滤、非 Git 拒绝、创建 Hook 失败、并发独立目录与真实锁。部分场景在同一用例内组合验证。日志：`stodex-workflow-worktree-lifecycle.log`（2／30 断言）、`stodex-workflow-worktree-files-final.log`（6／47）、`stodex-workflow-worktree-cancel.log`（2／34）。
- 原共享目录入口 **2 pass／25 断言**、Static Coordinator **2 pass／10 断言**；Workflow 宿主七文件 **58 pass／248 断言**。对应日志 `stodex-workflow-worktree-adjacent-http.log`、`stodex-workflow-worktree-static.log`、`stodex-workflow-worktree-host.log`。
- 调试期间的服务捕获、配置继承、类型错误和夹具失败保留在 `after*.log` 等日志中。取消夹具增加宿主 idle 同步，避免把用于子 Agent 的挂起回复误交给主会话；提前取消另有独立场景，没有以等待 provider 启动掩盖取消边界。权限拒绝时工具从列表移除，断言改为实际的 `Unknown tool: write`，没有放宽权限。
- Core 相邻 7 文件首轮 **115 pass / 4 fail／1054 断言**（`stodex-workflow-worktree-core-tests.log`）。4 项均为普通调度夹具受本机 Teams 已启用影响，实际走了 teammate 路由；在独立测试进程设置 `STODEX_EXPERIMENTAL_AGENT_TEAMS=0` 后，普通调度整文件 **41 pass / 0 fail／321 断言**（`stodex-workflow-worktree-ordinary.log`）。其余 6 文件共 78 项首次即通过，覆盖 Session Worktree、Agent View、Team 子 Agent、Hook 生命周期、Fork 与 Config。保留首轮失败，不将两轮断言重复累加，也不修改用户开关。
- 最终包内 `bun typecheck`：Core、OpenCode 通过（`stodex-workflow-worktree-core-types-final.log`、`stodex-workflow-worktree-opencode-types-final.log`）；worker 构建 **3693 verified files**（`stodex-workflow-worktree-worker.log`），`git diff --check` 通过。本轮没有修改公共 Protocol／HttpApi，也没有修改 TUI；没有重复宣称运行过 TUI 全套。以上日志均在 `%TEMP%`。

### 最终验证状态

- 最新 TUI 全套 **1627 pass / 0 fail、8766 断言／140 文件**（768.06 秒）：`stodex-collaboration-review-tui-final2.log`。包括续跑成功／拒绝、历史成员过滤、按键中断及延迟错误回归。
- TUI、Workflow Engine、OpenCode 包内 `bun typecheck` 均通过：`stodex-collaboration-review-tui-types-final2.log`、`stodex-collaboration-review-engine-types-final.log`、`stodex-collaboration-review-opencode-types-final.log`。worker 构建通过 **3693 verified files**：`stodex-collaboration-review-worker-final.log`。`git diff --check` 通过。
- 指定的 `C:\Users\PC\Downloads\workflow-ui-design-v2-permissions.md` 当前缺失，未声称本轮重新读过它；Workflow 复核依据现有 AGENTS.md 的已批准边界和实际实现。
- 本文档对应的 8 组审查已收尾；后续按用户要求补齐 R6，当前约定实施范围不再有已知未接入项。全仓 Stodex review 仍进行中。改动留在工作区，未提交、推送或重启用户应用。
