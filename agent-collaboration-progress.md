# Agent 协作全量引入进度

更新时间：2026-09-17。

**Review 修复状态：** 后续审查发现的两个 P1（恢复归属竞态、分歧恢复的累计消费遗漏）已按用户要求修复，原始复现测试和正式回归通过。用户随后明确要求启用本机 Team，开关已设置并验证。详见 [Review、修复与复现证据](./agent-collaboration-review.md)。

需求来源：[完整能力文档](./claude-code-agent-collaboration.md) 第 1–104 章。用户明确要求：**“全部引入，可以分批引入，然后记录进度。”** 随后明确调整顺序：**“分屏 Teams、远程／云端通信，这些先不用弄，先把其他弄好再说。”** 当前约定范围能力已接入，分批复核后发现的两项 review 缺陷已修复；分屏 Teams、远程／云端通信继续暂缓。不包含其他平台或外部商业服务验收。

## 实施约束与状态

- 直接评估、复用 `D:\ccb\claude-code-main` 的对应实现，只适配 Stodex 数据和执行边界；已知缺陷在本任务内修复并验证。
- 保持 Static Workflow 的权限、派发、证据门槛和角色隔离；Dynamic Workflow 继续执行已批准的权限及隔离设计。UI 命令统一 `/workflow`。
- 下表“完成”表示当前约定范围已有实现，并完成对应批次的验证。历史基线与本轮结果分开记录；首轮失败、修复、重跑及验证限制全部保留，不宣称全仓库测试零失败。
- 每批记录实现文件、验证命令及结果、仍未完成的边界；已有工作区改动保留，不清理历史工作。

## 全文章节覆盖表

| 章节 | 能力 | 当前状态与验证依据 |
|---|---|---|
| 1–3 | 模式分层、主会话、直接工具 | 当前范围完成；3A／3B 验证路由、执行所有权与模式隔离 |
| 4–5 | Agent 工具与内置 Agent | 完成；3A 普通 Agent、3B Agent 管理与工具清单复核 |
| 6–12 | 自定义定义、来源、模型、工具、权限、Skills/Hooks/MCP | 完成；3A 定义和继承，3B 插件与真实 MCP 边界 |
| 13–18 | Fresh 上下文、委派、前后台、串并行 | 完成；3A 调度与前后台限制，3B 独立宿主进程 |
| 19–23 | 名称／ID、消息、兄弟名册、恢复 | 完成；3A 消息与恢复，3B 接收宿主执行与精确重试 |
| 24–27 | 嵌套、深度、并发、转录持久化 | 完成；3A 默认深度 3、并发 20 及持久化边界 |
| 28–30 | Fork 子 Agent、Fork Session、隔离 | 完成；3A／3B 历史复制、隔离、执行所有权和取消 |
| 31–37 | Agent View 状态、Dispatch、Peek/Reply、Attach/Detach、后台化 | Windows 本机完成；3B View 与真实 CLI 宿主验证 |
| 38–42 | View Fork、Supervisor、Worktree、定位及可用性 | Windows 本机完成；3B 历史保存、工作树与宿主退出／替换 |
| 43–47 | Team 开关、Lead、成员和启动条件 | In-process 完成；3A 路由及生命周期复核；本机已按用户最新要求启用 |
| 48 | In-process 与 tmux/iTerm2 split panes | In-process 完成（3A／3B）；分屏按用户要求暂缓 |
| 49 | Team 模型选择 | 完成；3A 覆盖优先级、3B 模型／权限界面复核 |
| 50–54 | 共享任务、依赖、指派、领取、任务工具 | 完成；3A Team 组合验证任务、锁及恢复 |
| 55–58 | Mailbox、成员互发、自动投递、用户直接交互 | 本机完成；批次 0、3A／3B 所有权交接、消息和界面；分屏交互暂缓 |
| 59–63 | Plan 审批、权限、消息信任、定义继承 | 完成；3A Team 审批及权限边界，3B 定义集成 |
| 64–67 | 关闭、Hooks、存储及 Team 限制 | 完成；3A 关闭不取消独立 Workflow、恢复不复活旧所有者；3B Hooks |
| 68–72 | 跨会话工具、发现、消息边界、同机传输 | 本机完成；3B 认证传输和真实接收宿主验证；远程对象发现暂缓 |
| 73 | 跨机器／云端传输与离线投递 | 按用户要求暂缓 |
| 74 | 入站 accept/hold/refuse 与出站权限 | 本机完成（3B）；远程收发权限暂缓 |
| 75 | 跨机器显式审批、isolatePeerMachines | 按用户要求暂缓 |
| 76 | 消息类型、长度及其他限制 | 本机完成（3B）；远程边界暂缓 |
| 77–80 | Dynamic Workflow、规模、脚本 | 完成；批次 1／2 引擎、宿主与脚本执行验证 |
| 81–85 | agent/parallel/pipeline/phase、脚本中间结果 | 完成；批次 2 全部 21 个引擎测试文件通过 |
| 86 | 脚本不直接产生文件／Shell 等副作用 | 完成；批次 2 隔离脚本、权限交集及禁止自行授权回归 |
| 87 | 总 Agent 1000、并发上限 16、单次 items 4096 | 批次 1 已完成；排队、恢复、子工作流共享计数及集合边界验证通过 |
| 88 | 后台无普通输入、权限及额度等待 | 完成；2B／2E／3C 验证实际审批、限流等待及继续 |
| 89 | 查看、暂停、恢复、重跑、额度恢复、结果复用 | 功能已接入，原批次回归见 1／2A／2C–2E；后续 review R1 归属竞态、R2 分歧后的累计预算已修复并补回归 |
| 90 | 保存及再次调用 Workflow | 完成；2A／2D 保存脚本与恢复数据，宿主七文件含保存／冲突回归 |
| 91–93 | 会话 Worktree、CLI -w、Enter/ExitWorktree | 完成；批次 0／3B 真实 Git、HTTP、CLI 与 Hook 验证 |
| 94–98 | 各模式隔离、锁及生命周期 Hooks | 本机完成；3A／3B 隔离、锁、取消和生命周期验证；远程及分屏暂缓 |
| 99 | /batch | 完成；3B 原生提示模板与参数／Git 校验回归 |
| 100–104 | 模式对比、整体结构、边界、完整移植清单 | 当前范围能力已接入；review 两项缺陷已修复，暂缓项和验收限制单独保留 |

## 批次记录

### 批次 0：此前 Windows 本机基线（历史结果）

详细历史记录见 [本机协作验收报告](./agent-collaboration-verification.md)。真实模型验收报告：`D:\stodex-tests\agent-collaboration-live-1789552257750\report.json`；主会话和两个子 Agent 均为 `tiaohe/gpt-5.6-luna`，结果 `ALPHA=81; BETA=77; TOTAL=158`。这不是 1000 Agent 或大型项目性能验收。

本会话此前还修复了共享宿主退出、Team 输入所有权交接、Worktree 准备取消及后台状态兼容。记录结果：Core 81 测试通过；共享宿主 10 个场景经过首轮及超时场景重跑验证；退出 5 测试通过。TUI 后续修复状态栏权限闭包和交互夹具，23 个交互测试加 46 个组件测试通过。Core、OpenCode、TUI 类型检查通过。对应日志保存在 Windows 临时目录的 `stodex-resume-*` 和 `stodex-six-*` 文件中。这些结果为历史验证，本批不冒记为重新运行。

### 批次 1：Workflow 执行规模与恢复边界（已完成）

- 依据：第 87 章及 CCB `packages/workflow-engine/src/constants.ts`：总上限 1000、并发硬上限 16、单次集合 4096。CCB 当前默认并发也是 3，保留该默认值。
- 已实现：总上限由 128 恢复为 1000；journal 命中累加 Agent 计数，恢复与新派发共享额度。修改位于 `packages/workflow-engine/src/constants.ts`、`src/engine/hooks.ts`。
- 回归：并发 1/16 下排队 1012 次，仅派发 1000 次；复用 999 条记录后最多再派发 1 次；父子工作流共享总上限；4096 接受、4097 拒绝；隔离脚本实际执行 1000 次并使用文件 journal 恢复，恢复后新增派发 0 次。
- 验证：修复前新测试复现 4 处失败；修复后在 `packages/workflow-engine` 执行 `bun test`，**209 pass / 0 fail、517 断言、21 文件**；`bun typecheck` 通过。日志：`%TEMP%\stodex-collaboration-batch1-before.log`、`stodex-collaboration-batch1-tests.log`、`stodex-collaboration-batch1-typecheck.log`。
- 范围：使用真实调度器、隔离脚本及文件日志，Agent 后端为测试适配器；未调用 1000 次真实模型，也不是大项目性能验收。

### 批次 2：Workflow 生命周期、权限和 UI 全量核对（已完成）

对照第 77–90 章和已批准权限设计，逐项核对脚本 API、中间结果、后台输入限制、暂停／恢复／重跑、额度等待、保存、真实启动审批、权限传播及三层面板。记录并修复实际差异，保留 Static Workflow 行为。

#### 2A：恢复数据保留（已完成）

- `src/engine/journal.ts` 截断仅删除 `journal.jsonl`，保留 `script.js`、`source.sha256`、`state.json`。脚本内容变化后仍能保存、读取和再次恢复。
- `src/engine/hooks.ts` 将可复用的结果前缀写回；所有新派发等待这次日志重写，避免并发结果被截断覆盖。`src/engine/context.ts` 保存该运行内共享的等待状态。
- 新回归先复现文件丢失及分歧恢复问题；修复后验证保留 1 个旧结果并并发执行 32 个新分支，第三次恢复新增派发 0 次；另验证脚本变化后的连续恢复。
- 在 `packages/workflow-engine` 执行 `bun test`：**210 pass / 0 fail、525 断言、21 文件**。随后补充脚本及哈希保留断言，重跑 `bun test src/__tests__/journal.test.ts src/__tests__/runWorkflow.test.ts`：**30 pass / 0 fail、64 断言**；最终 `bun typecheck` 通过。两组有重叠，不累加成 240 个不同测试。
- 日志：`%TEMP%\stodex-collaboration-batch2a-before.log`、`stodex-collaboration-batch2a-tests.log`、`stodex-collaboration-batch2a-final-tests.log`、`stodex-collaboration-batch2a-typecheck.log`。

#### 2B：宿主、权限与 UI 核对（已完成）

- 在 `packages/opencode` 执行 `bun test test/dynamic-workflow test/tool/workflow.test.ts test/command/workflow-save.test.ts`：**50 pass / 0 fail、195 断言、7 文件**。覆盖暂停／恢复、单 Agent 停止与重启、预算、角色隔离、权限交集、保存冲突及完成通知。日志：`%TEMP%\stodex-collaboration-workflow-host-tests.log`。
- 真实共享 daemon 审批回归：`bun test test/tool/task.test.ts --test-name-pattern 'shared daemon publishes a real Dynamic Workflow permission'`。审批请求和启动均正常；原断言遗漏现有启动提示中的 Workflow 名称，已修正测试，重跑 **1 pass / 0 fail、4 断言**。日志：`%TEMP%\stodex-collaboration-workflow-launch-permission-final.log`；初次失败另保留，未计作成功。
- 权限边界保持：Static Workflow 原权限不变；Dynamic 启动走宿主审批与会话授权；子 Agent 能力由定义和继承规则交集决定，deny 优先，脚本声明不能自行授权；副作用通过 Agent 工具执行。测试覆盖不代替全部真实服务验收。
- 在 `packages/tui` 执行 `bun test test/workflows.test.ts test/workflow-retention.test.ts test/workflow-activity.test.ts test/workflow-dialog-regressions.test.tsx`：初轮 **83 pass / 1 timeout**。唯一超时为 Static 页面列对齐（默认 5 秒，实际约 6.2 秒）。随后保留默认时限，单独复核两种页面对齐并补验审批弹窗：`bun test test/workflow-dialog-regressions.test.tsx test/app-render.test.tsx --test-name-pattern 'pages share aligned frames|workflow.start renders|child permissions and questions preempt|a permission already resolved elsewhere'`，**5 pass / 0 fail、728 断言**；Static 对齐约 1.86 秒。未放宽断言或超时；这证明独立重跑通过，不能声称首轮零失败，也不能单凭重跑确定超时根因。日志：`%TEMP%\stodex-collaboration-workflow-ui-tests.log`、`stodex-collaboration-workflow-ui-recheck.log`。
- 本批最终 `git diff --check` 通过。未改 Protocol/HttpApi、Static Workflow 权限或用户配置，未提交或推送；本批以外的原有工作区修改已保留。
- 本阶段发现的后续缺口已在 2C–2E 补齐，最终交叉边界与审批复核见批次 3。

#### 2C：失败后的选择性恢复（2026-09-17，已实现）

- 依据：第 88–89 章要求额度恢复后可继续并复用结果。CCB 和原 Stodex journal 命中都会直接返回旧失败，实际无法恢复。本次在现有引擎修复这一缺陷，没有引入其他执行系统或改变 Static Workflow。
- 显式恢复时，仅重新执行失败的 Agent；成功结果、用户停止及跳过结果直接复用。并发成功的其他 Agent 不会因一个失败而重跑。普通运行仍沿用原重试次数，不新增无限自动重试。
- 同一个 Agent 的重试结果以相同 seq 追加替换，累计此前失败尝试的 token 消耗；读取日志时选择最新记录。旧版无 seq 的日志按原文件顺序赋予序号，避免恢复后仍命中旧失败。
- 恢复前计入所有已有结果的预算，包括脚本后面才会读到的缓存结果；失败重试只能使用剩余额度。连续失败恢复到预算上限后不再派发，1000 Agent 上限仍有效。
- 宿主验证覆盖从保存的 `scriptPath` 恢复同一个 run：首次失败，第二次只重试失败项并继续后续任务，第三次全部复用，源码哈希保持一致。
- 引擎验证：新增测试先复现旧失败无法恢复；`packages/workflow-engine` 的 `bun test` **217 pass / 0 fail、568 断言、21 文件**。之后补旧版日志兼容测试，先复现失败再修复；`bun test src/__tests__/journal.test.ts src/__tests__/integration.test.ts` **21 pass / 0 fail、76 断言**。这些测试有重叠，不累加。日志：`%TEMP%\stodex-collaboration-resume-engine-final.log`、`stodex-collaboration-resume-journal-final.log`。
- 宿主验证：在 `packages/opencode` 执行 `bun test test/dynamic-workflow/runtime.test.ts`，**20 pass / 0 fail、94 断言**；`bun typecheck` 通过。Workflow 引擎最终 `bun typecheck` 也通过。日志：`%TEMP%\stodex-collaboration-resume-host-tests.log`、`stodex-collaboration-resume-host-typecheck.log`、`stodex-collaboration-resume-engine-typecheck-final.log`。最终 `git diff --check` 通过。
- 验证边界：使用真实隔离脚本、文件日志和 Stodex 宿主适配器，额度错误由测试后端返回；未使用真实供应商账号制造额度耗尽或等待配额重置，不将其记为线上验收。
- 此时发现的终止运行面板恢复／重跑缺口已在 2D 补齐，额度等待和实际交互在 2E 另行验证，不用本批选择性恢复测试替代。

#### 2D：历史运行的原生恢复／重跑（已完成）

- CCB 面板保留 `r resume`，接通 `n rerun`；仅已终止 Dynamic Workflow 显示入口。恢复成功后进入对应 Phases 页，审批覆盖面板再返回仍保留待启动操作，重复按键不重复启动。修复通用 Dialog 将 `n` 当作取消而吞掉重跑的问题。
- 新增 `/experimental/dynamic-workflow/relaunch`，使用宿主的 Location 服务、已注册 workflow 工具和原有 V2 SessionFork 执行边界；执行真实 `workflow.start` 审批。校验项目目录、宿主会话归属和运行状态，审批等待期间阻止同一来源的重复启动；拒绝后释放占用，可再次申请。未改变 Static Workflow 权限。
- 每次执行保存 `launch.json` 中的参数、并发和描述；恢复使用同一 run 的脚本和 journal，重跑创建新 run。兼容此前没有启动元数据的历史运行：使用保存的脚本和原有默认参数。此类旧记录无法恢复此前未保存的自定义 args。
- 同一 run 的新执行重置显示起始时间；每次结束生成独立 durable 完成通知，避免恢复后的通知被旧消息 ID 去重。恢复启动仍先注册可控句柄，避免紧接着的暂停／停止因异步归属校验而丢失。
- 实际 HTTP/V2 回归通过：恢复命中缓存不创建重复子会话，重跑创建真实新子会话并获得新结果；不同宿主拒绝；真实审批拒绝／允许；重复派发拒绝；两次完成通知均持久化。`stodex-relaunch-approval.log`：**1 pass / 0 fail、14 断言**。
- 面板恢复／重跑、Static 隔离和权限覆盖后返回共 **4 pass / 0 fail、8 断言**（`stodex-relaunch-ui3.log`）。运行引擎完整回归 **218 pass / 0 fail、571 断言、21 文件**（`stodex-collaboration-final-engine.log`）。
- 宿主综合回归初轮暴露新增异步检查导致的两处暂停／停止时序失败及一个保存测试超时；修复时序后，保留原时限重跑完整七文件：**52 pass / 0 fail、212 断言**（`stodex-collaboration-final-workflow-host2.log`）。初轮未记作通过。
- 已通过脚本重新生成 legacy JS SDK；`packages/client` 的 `bun run generate` 通过，无手工编辑生成文件。最终类型、构建和审批回归结果见 3C。

#### 2E：供应商限流等待与继续（已验证）

- 使用真实 HTTP 测试供应商返回 429，真实 V2 子 Agent 进入有限重试，`session.next.retried` 事件持久化；解除限流后同一子会话继续得到结果；等待期间停止能够取消整个运行。**2 pass / 0 fail、11 断言**（`stodex-workflow-limit-wait.log`）。
- 从真实 TUI 事件入口注入同形重试事件，Workflow 的子 Agent 页显示原因和倒计时；模型开始输出后清除等待。交互测试 **1 pass / 0 fail**（`stodex-workflow-limit-ui3.log`）。测试先后暴露夹具未等待页面就发送下一按键，已按真实页面切换时机同步；未修改产品重试策略。
- 仍保留普通有限 Provider 重试；不可自动重试的计费／额度错误最终失败后，可通过 2C／2D 的显式恢复重试失败项并复用成功项。没有为 Dynamic 或 Static 引入无限重试或绕过权限。
- 这是可控 HTTP 服务和实际执行链路验收，不是商业供应商真实账号额度耗尽／重置验收。

### 暂缓项：Team 分屏模式（按用户要求暂缓）

当前不开展。后续如恢复此项，再对照 CCB tmux/iTerm2 后端适配。Windows in-process 验证不能代替 Unix/macOS 分屏验收。

### 暂缓项：跨机器／云端消息（按用户要求暂缓）

当前不开展发现、Remote Control、认证、连接、离线投递及远程审批的实现。外部账号／服务尚未验证，不能用本机或模拟测试称为云端验收通过。

### 批次 3：当前范围交叉验收（已完成）

复核第 1–104 章中非暂缓项；验证普通子 Agent、View、in-process Team、本机消息、Workflow、Worktree 间权限与上下文边界、并发取消、失败恢复、性能及真实交互。最终明确区分当前范围完成与暂缓能力，不能宣称全部能力已经引入。

#### 3A：普通子 Agent 与 Team／Workflow 边界（已完成）

- 普通 Agent、定义／插件来源、模型／工具／权限继承、fresh／fork、后台派发、深度／并发、消息／恢复和 Hooks 的 15 文件组合初轮 **219 pass / 7 fail**。7 个失败来自两处旧测试夹具：未绑定现有 Catalog 所需 Location，以及 Team 场景未设置交互／实验开关／名称启动条件。补齐真实 Location 和明确启动条件，不改变产品路由或降低断言；两文件复核 **7 pass / 0 fail、90 断言**（`stodex-collaboration-task-fixtures-final.log`）。组合结果与复核有重叠，不累加成额外测试数量。
- Team 组合发现实际隔离缺陷：Workflow 宿主已登记为 Team Lead 时，`SessionFork` 会误把 Workflow 子会话加入 Team。修正 `packages/core/src/session/fork.ts`，宿主或子会话带 Static／Dynamic 元数据时不继承 Team 成员身份；原有 Workflow 权限保持不变。修复前现有 Static／Dynamic 两个场景稳定失败，修复后连同正常 Team 和 Workflow 路由共 **5 pass / 0 fail、67 断言**（`stodex-collaboration-workflow-team-isolation.log`）。
- Team、TUI 和 HTTP 组合结果及发现问题的复核记录如下；首轮失败与超时保留，不合并成全绿结果。
- Team 组合初轮 **102 pass / 5 fail、107 测试／12 文件**：其中两项是上面的成员归属缺陷；另外三项暴露默认 LocationServiceMap 内部依赖未绑定自身。`packages/core/src/location-services.ts` 补齐同一 map 的依赖绑定，尊重显式注入的 map；不新建会话执行所有者。
- 依赖补齐后，Team 关闭回归进一步复现同宿主独立 Workflow Job 被过宽 `Session.interrupt` 取消。`packages/core/src/session.ts` 的 Team 清理改为中断宿主执行、等待结束并仅清理自己的成员任务；保留独立 Workflow 和其他会话任务。完整 `team-session-lifecycle.test.ts` **13 pass / 0 fail、91 断言**（`stodex-collaboration-team-location-final.log`），覆盖关闭等待、并发启动拒绝、显式重开、事件重放及转录写锁。
- Workflow HTTP 五场景最终组合 **5 pass / 0 fail、42 断言**（`stodex-collaboration-final-workflow-http.log`）：限流继续／取消、面板恢复／重跑／重跑后停止、单 Agent 重启、V2 子会话及通知。
- Workflow TUI 四文件初轮 **88 pass / 1 timeout、89 测试**。Static 四页面截图案例耗时约 6.5 秒，超过其默认 5 秒整例期限；其余场景通过。该多页面／键盘／磁盘截图整例期限改为 15 秒，每次页面等待和全部几何／内容断言保持原样。独立重跑两种列对齐加审批覆盖共 **5 pass / 0 fail、728 断言**（`stodex-collaboration-final-ui-alignment.log`）；不宣称初轮零失败或已经测得超时的唯一根因。

#### 3B：本机模式、执行所有权与最终界面（已复核）

- Agent View、本机消息、会话／子 Agent Worktree、复制、锁、取消和 Hooks 共 10 文件初轮 **104 pass / 1 timeout、105 测试／1069 断言**（`stodex-collaboration-final-local.log`）。唯一超时是 Team 成员隔离子任务的 15 秒完成等待；没有放宽时限，独立重跑显式／定义隔离两项 **2 pass / 0 fail、28 断言**（`stodex-collaboration-final-isolation-recheck.log`）。真实 Git、文件和 Hook 进程均走实际实现。
- 独立 CLI 进程和 TUI 宿主验收 **6 pass / 0 fail、35 断言**（`stodex-collaboration-final-host-processes.log`）：共享终端退出、后台保留、启动器退出后继续／重连不重跑、SendMessage 由接收宿主执行、并发附着租约及宿主替换。
- 插件 Agent、真实定义 MCP 连接／工作树／取消／父权限拒绝与 `/batch`：**16 pass / 0 fail、115 断言**（`stodex-collaboration-final-integrations.log`）。Agent 管理／详情／结果、Team 边界、权限模式和会话退出等 TUI：**116 pass / 0 fail、350 断言**（`stodex-collaboration-final-agent-ui.log`）。
- Fork、Location 缓存和 SessionExecution 四文件初轮 **30 pass / 4 fail**；失败的旧 Location-only 夹具没有明确提供执行服务，并遗漏了已经迁入的五个工具名称。夹具明确使用只记录会话的 `SessionExecution.noopLayer`，保持生产执行服务必须由宿主提供；工具精确清单补齐。相关四项复核 **4 pass / 0 fail、11 断言**（`stodex-collaboration-location-fixture-final.log`）。
- 旧会话未保存权限模式规则时，原生面板恢复曾不弹启动审批，新增 HTTP 回归已复现。面板现在传递现有交互上下文；V2 适配器在缺少明确启动规则时使用单次调用内的 ask，显式规则、deny 和已有会话授权仍优先。没有写入用户配置或全局授权。授权只属于同一宿主会话；恢复、重跑和拒绝仍通过原有 workflow 工具。

#### 3C：最终审批、生成与构建验收（已完成）

- 原生面板真实 HTTP／V2 回归增加旧会话无权限规则场景：拒绝后可以再次申请；选择本会话授权后恢复复用成功结果，后续重跑不重复询问；新运行可停止；追加显式 deny 后旧授权不能绕过。最终 **1 pass / 0 fail、18 断言**，日志 `%TEMP%\stodex-collaboration-panel-grants-final.log`。这与 3A 的 HTTP 组合有重叠，不累加成不同场景总数。
- 共享 daemon 的真实审批请求／批准／后台启动回归：最终代码首轮四项断言执行后整例超时（默认 5 秒，实际约 9.4 秒），日志 `stodex-collaboration-final-shared-approval.log`。没有放宽该测试时限，独立复核 **1 pass / 0 fail、4 断言**，案例约 3.19 秒，日志 `stodex-collaboration-final-shared-approval2.log`。首轮超时保留，不据此推定唯一根因。
- 包目录内类型检查通过：Workflow Engine（`stodex-collaboration-resume-engine-typecheck-final.log`）、Core（`stodex-collaboration-final-core-typecheck.log`）、TUI（`stodex-collaboration-final-tui-typecheck.log`）、OpenCode 最终审批修改后（`stodex-collaboration-final-opencode-typecheck2.log`）、legacy JS SDK（`stodex-collaboration-final-sdk-typecheck.log`）。均使用 `bun typecheck`，没有直接运行 `tsc`。
- 新 HTTP API 后执行 `bun packages/sdk/js/script/build.ts` 和 `packages/client` 内 `bun run generate`，分别见 `stodex-relaunch-sdk.log`、`stodex-relaunch-client.log`。没有手改生成文件。最终 `packages/opencode` 内 `bun run build:worker` 通过，**3691 verified files**，日志 `stodex-collaboration-final-worker2.log`。
- 最终 diff 审阅覆盖恢复归属与同步注册顺序、启动参数／journal 复用、审批覆盖后的面板返回、Team 关闭边界和 LocationServiceMap 共用所有者；`git diff --check` 通过。修改保留在当前工作区，未提交、推送或修改用户开关。

## 当前范围结论与验证限制

- 普通子 Agent、自定义定义与继承、Fork、Agent View、Windows in-process Team、本机跨会话消息、Dynamic Workflow、普通 Agent／会话 Worktree 与 `/batch` 已接入。专项 review 曾确认 R6 Dynamic Workflow Agent Worktree 未接入，现已补齐并完成专门回归；当前文档约定实施范围已完成，Static Workflow 执行与权限保持原约定。全仓 review 仍未完成。
- 暂缓项仍为 Team 分屏、远程／云端通信；没有将 Windows 本机结果当作 tmux/iTerm2、跨机器或云端验收。
- 1000 Agent 验证使用真实引擎和测试后端，不是 1000 次商业模型调用或大型项目性能基准。限流验证使用可控 HTTP 429，不是商业账号真实额度耗尽／重置。此前真实模型主会话加两个子 Agent 的报告仅作为历史证据。
- 旧运行若从未保存自定义 args，无法恢复未知参数；兼容路径使用已有脚本及原默认参数，新运行已持久化启动参数。
- 首轮失败、超时和对应修复／独立复核均保留在批次记录中；没有将交叉测试组重复累加，也没有宣称全仓库测试全部通过。使用新实现需要重新启动加载当前源码和 worker 的 Stodex 进程。

## 协作专项 Review 收尾（2026-09-17）

- 按用户要求优先核对本主文档，按 8 组记录章节／源码边界；审查结果见 `agent-collaboration-review.md` 的“协作专项复核”。该分组数不是全仓源码审查百分比。
- 新确认并修复：R3 停止后用户续跑仍显示 `x to clear`；R4 `/teams` 历史内部维护 fork／Session 名称污染；R5 子 Workflow 经目录链接越过项目脚本边界。
- R3 初版改变发送等待约定导致延迟错误回归超时，已恢复原约定；12 项相关交互回归通过。引擎 226 项、Workflow 宿主 58 项通过；最终 TUI 全套／构建结果统一见 review 报告，不重复累计历史测试。
- 此前 TUI 全套 **1627 pass / 0 fail**，三包类型检查及 worker **3693 verified files** 构建通过；8 组专项审查已收尾，当时尚未实现的 R6 后续已补齐。
- **当时未完成、现已修复：R6 Dynamic Workflow Agent Worktree 隔离**。此项不是用户排除项，后续按用户要求优先补齐，见下一批次。

## R6 收尾：Dynamic Workflow Agent Worktree（2026-09-17）

- 已贯通 runtime、WorkflowV2、SessionFork 和面板 relaunch，复用既有 TaskIsolation 的 Git／Hook／锁与清理实现；继承宿主配置与权限，保护原目录，释放目标 Runner 缓存。
- 新增 10 个真实 HTTP／Git 用例通过，验证并发独立 checkout、清理／脏目录保留、创建失败拒绝、取消、重启、恢复／重跑及审批。另验证共享目录旧入口 2 项、Static Coordinator 2 项、Workflow 宿主 58 项。详细命令、首轮失败及日志见 `agent-collaboration-review.md` 的 R6。
- 普通 Agent 调度定向复核 41 项／321 断言通过，测试进程显式设置 `STODEX_EXPERIMENTAL_AGENT_TEAMS=0`；本机用户 Teams 开关仍保持启用。混合回归首轮受本机开关影响的 4 项失败记录保留，不以它们修改产品行为。
- Core 其余 6 文件共 78 项首轮通过；Core／OpenCode 最终类型检查与 worker **3693 verified files** 构建通过，`git diff --check` 通过。本批未改变公共 API 或 TUI；没有重复累计先前测试结果。
- 当前文档约定范围已补齐；分屏 Teams、远程／云端通信继续暂缓，全仓 review 继续保持未完成状态。未提交、推送或重启用户应用。
