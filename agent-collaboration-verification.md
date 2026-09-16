# Stodex 本机 Agent 协作验收

日期：2026-09-16。实现分支：`team-launch-rules`。设计依据：[claude-code-agent-collaboration.md](./claude-code-agent-collaboration.md)。

## 范围

本次实现 Windows 本机的普通 Subagent、Fork、Agent Teams、Agent View 独立后台会话、本机跨会话消息，以及配套 Worktree 与 `/batch`。不接入云端会话、跨机器通信，不改 Static/Dynamic Workflow。

团队功能默认关闭。需要使用时，在启动 Stodex 的 PowerShell 中设置 `$env:STODEX_EXPERIMENTAL_AGENT_TEAMS='1'`。兼容 Claude 的同名实验标记，但 Stodex 标记优先。本次没有改用户配置。

## 真实模型验收

报告：[Tiaohe Luna 原始记录](D:/stodex-tests/agent-collaboration-live-1789552257750/report.json)。

| 项目 | 结果 |
| --- | --- |
| 模型 | 主会话与两个子会话均为 `tiaohe/gpt-5.6-luna` |
| 执行 | 主会话创建两个普通子 Agent，每个子 Agent 执行一次真实 Read |
| 最终结果 | `ALPHA=81; BETA=77; TOTAL=158`，与输入文件一致 |
| 完成时间 | 219.897 秒 |
| 清理 | 492 毫秒，残留测试宿主 0 |
| 测试位置 | 独立的 `D:\stodex-tests` 目录，未使用或中断 ts4 会话 |

前一次请求返回上游“无可用账号”，单独记录为失败，没有计入成功验收。以上证明真实委派、执行和汇总链路可用，不是大型项目质量或性能基准。

## 定向回归

以下记录对应实际实现；不同测试组存在交叉覆盖，不累加为一个总数。

| 测试组 | 已验证内容 | 结果 |
| --- | --- | --- |
| CLI 宿主生命周期 | 独立进程、后台运行、停止、附着租约及维护任务收尾 | 6 项、46 个断言通过 |
| CLI Worktree 与回收 | 首次模型执行前进入命名工作树；真实 Write 隔离；附着不回收；连续空闲一小时回收宿主并保留脏文件 | 1 项、127 个断言通过 |
| CLI resume 与权限 | 原 PID 复用；auto/acceptEdits/default 替换旧模式规则；显式 deny 保留；恢复不重跑；副本独立执行 | 1 项、26 个断言通过 |
| 本机 HTTP | Dispatch 精确重试、真实问题审批、复制后的会话独立 | 1 项、15 个断言通过 |
| Agent View 交互标记 | 实际 HTTP 入站到 SessionV2 保留 interactive，后台权限与问题可见 | 1 项、68 个断言通过 |
| 启动错误与新输入 | Provider 运行前的模型错误可见，新输入不继承旧错误 | 1 项、77 个断言通过 |
| Team 输入交接 | steer/queue、空闲用户输入、准备取消；失败或取消后的清理窗口不会丢消息；通知不能启动失去所有者的成员 | 9 项、93 个断言通过 |
| Worktree 会话复制 | 根目录、子目录、手动 linked worktree、无主工作树的 bare 仓库；源目录清理后副本仍可读取并执行 | 4 项、107 个断言通过 |
| Worktree 目录切换交接 | 清理前迁移共享目录的空闲子会话；Moved 事件之后取消仍保留完整绑定 | 2 项、12 个断言通过，并补强子会话迁移断言 |
| Worktree 关闭与取消 | 匿名干净工作树清理、脏工作树保留、不误迁移原目录子会话；长 Hook 可取消 | 3 项、21 个断言通过，另验证 Hook PID 已退出 |
| MCP 真实连接 | 定义来源、父会话边界、局部 inline 连接、关闭释放与插件限制 | 9 项、73 个断言通过 |
| Team 交互 | 成员输入、权限目标隔离、普通子 Agent 权限入口 | 3 项、34 个断言通过 |
| Agent View 停止交互 | 慢停止完成后才开启移除确认窗口，失败不误删 | 3 项、17 个断言通过 |
| 实际 `/batch` 入口 | 使用共享原生模板；参数只解释一次，不重复追加 | 2 项、12 个断言通过 |

此外已运行定义解析、生命周期 Hooks、任务路由、Team Plan 审批、普通 Plan 和权限边界的相关回归。测试代码位于 `packages/core/test`、`packages/opencode/test`、`packages/server/test` 与 `packages/tui/test`。

Schema、Protocol、Client、Core、OpenCode、Server、TUI 七个包的 `bun typecheck` 均已通过，命令从对应包目录执行。公共接口已通过 `packages/client` 的生成脚本及 legacy JavaScript SDK 构建脚本重新生成，没有手工修改生成代码。

最终代码冻结后，`packages/opencode` 的 `bun run build:worker` 成功构建并验证 3690 个输入文件；随后实际 CLI Worktree 启动与宿主回收测试再次通过（1 项、127 个断言、64.53 秒）。当前运行中的旧 Stodex 进程需要重启后才能使用这次实现。

## 实际边界

- Windows Terminal 使用 in-process 团队显示；不宣称支持 Unix/macOS 的 tmux 或 iTerm2 分屏后端。
- 命名工作树关闭时保留；匿名且干净的工作树可以清理；存在修改的工作树始终保留。没有新增强制删除脏工作树的交互。
- Worktree 的 PowerShell 隔离检查以工作目录为边界；不能将其描述成任意脚本内容的操作系统沙箱。
- 崩溃后保留历史及任务记录；磁盘中的旧 `running` 状态不等于活跃执行者，不会因通知而自动重跑旧请求。
- 本报告列出定向回归及一次真实模型验收，没有声称全仓库测试或大型项目压测全部通过。
