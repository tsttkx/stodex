import { For, Show, createMemo, createSignal } from "solid-js"
import type { CoordinatorTaskSnapshot } from "@opencode-ai/sdk/v2"
import { useTheme } from "../context/theme"
import { useCoordinator } from "../context/coordinator"
import { useDialog } from "../ui/dialog"
import { DialogAlert } from "../ui/dialog-alert"
import { DialogConfirm } from "../ui/dialog-confirm"
import { DialogPrompt } from "../ui/dialog-prompt"
import { useToast } from "../ui/toast"
import { blockedAction, blockedAnnotation, clarificationFeedback, retryFeedback } from "./coordinator-panel-state"

/**
 * 常驻流水线面板：钉在输入区上方、工作指示（✻）之下，随内容动态让位。
 * 折叠行（「✓ 已完成 N 项」「… 其余 N 项」）可点击展开/收起全量任务。
 *
 * Claude Code todo 风格（真实反馈：状态优先排序 + 完成即隐藏「谁看得懂」）：
 * - 任务按计划顺序（id 序）排，不按状态重排——看得出「走到哪一步」
 * - 完成的画 ✓ 留在列表里，不自动消失（自动消失的是 subagent 条，不是这里）
 * - 行内容是任务的简略介绍（标题），不再打印 id
 * - 超过 MAX_ROWS 时折叠**已完成的前缀**为一行「✓ 前 N 项已完成」，再放不下折叠尾部
 */
const MAX_ROWS = 6

const STATUS_GLYPH: Record<string, string> = {
  blocked: "⊘",
  awaiting_approval: "⚑",
  running: "▸",
  pending_review: "◇",
  pending: "·",
  completed: "✓",
  cancelled: "×",
}

const EXECUTION_LABEL: Record<string, string> = {
  active: "",
  pausing: "暂停中",
  paused: "已暂停",
  cancelling: "取消中",
  cancelled: "已取消",
  completed: "已完成",
}

export function CoordinatorPanel() {
  const { theme } = useTheme()
  const coordinator = useCoordinator()
  const dialog = useDialog()
  const toast = useToast()

  const report = (outcome?: { ok: boolean; reason?: string }, success = "已执行") => {
    if (outcome?.ok) toast.show({ message: success, variant: "success" })
    else toast.show({ message: outcome?.reason ?? "操作失败", variant: "error" })
  }

  const blockedDescription = (task: CoordinatorTaskSnapshot) => () => (
    <box gap={1}>
      <text fg={theme.warning}>当前阻塞原因</text>
      <text fg={theme.text} wrapMode="word">
        {task.blockedReason ?? "协调器没有记录具体原因。请先查看 coordinator_status，避免盲目重试。"}
      </text>
    </box>
  )

  const handleBlocked = async (task: CoordinatorTaskSnapshot) => {
    const action = blockedAction(task)
    if (action === "inspect") {
      await DialogAlert.show(
        dialog,
        `${task.id} — ${task.title}`,
        task.blockedReason ?? "协调器没有记录具体原因。请查看 coordinator_status。",
      )
      return
    }
    const retry = action === "retry"
    const specRepair = action === "repair_spec"
    const answer = await DialogPrompt.show(
      dialog,
      `${retry ? "重试" : specRepair ? "补充规格说明" : "补充信息"} ${task.id} — ${task.title}`,
      {
        description: blockedDescription(task),
        placeholder: retry
          ? "可选：给下一轮 worker/reviewer 的补充说明（留空直接重试）"
          : specRepair
            ? "可选：供 Architect 修订任务图参考的说明"
            : "请补充协调器所问的信息（将注入下一轮生产提示词）",
      },
    )
    if (answer === null) return
    if (!retry && !answer.trim()) return
    if (retry) {
      toast.show(
        retryFeedback(
          task,
          await coordinator.control({
            action: "retry_task",
            taskID: task.id,
            clarification: answer.trim() || undefined,
          }),
        ),
      )
      return
    }
    toast.show(
      clarificationFeedback(
        task,
        await coordinator.control({ action: "clarify_task", taskID: task.id, clarification: answer }),
      ),
    )
  }

  /** awaiting_approval → 批准：确认即记录人工批准，任务转 completed，下游开始调度。 */
  const approve = async (task: CoordinatorTaskSnapshot) => {
    const excerpt = (task.reviewReport ?? "（无审查报告）").slice(0, 600)
    const confirmed = await DialogConfirm.show(
      dialog,
      `批准 ${task.id} — ${task.title}？`,
      `审查结论：\n${excerpt}\n\n确认即记录你的人工批准，任务转 completed，下游开始调度。`,
      "批准",
    )
    if (!confirmed) return
    report(
      await coordinator.control({ action: "approve_task", taskID: task.id, reason: "TUI 人工批准" }),
      `${task.id} 已批准`,
    )
  }

  /** 只有等人的两种状态可点；其余行保持惰性，避免误触。 */
  const actionable = (status: string) => status === "blocked" || status === "awaiting_approval"
  const act = (task: CoordinatorTaskSnapshot) => {
    if (task.status === "blocked") {
      void handleBlocked(task)
      return
    }
    if (task.status === "awaiting_approval") void approve(task)
  }

  const snapshot = createMemo(() => coordinator.snapshot())
  // 不排序：服务端按 graph.tasks 数组下发，那就是权威计划序（客户端 localeCompare
  // 会把 t-10 排到 t-2 前面，还销毁 DAG 计划顺序——审查工作流实锤）
  const tasks = createMemo(() => snapshot()?.tasks ?? [])
  const count = (status: string) => tasks().filter((task) => task.status === status).length

  const isDone = (status: string) => status === "completed" || status === "cancelled"

  /**
   * 窗口策略：未终态任务（running/awaiting/blocked/…）优先永不被挤掉——DAG 并行下
   * 完成任务夹在中间是常态，按位置折叠会把「等待你批准」挤进不可见（审查工作流实锤）。
   * 剩余空间给**最近完成**的任务留 ✓ 行，更早的折叠成汇总行（完成与取消分开计数，不谎报）。
   */
  const [expanded, setExpanded] = createSignal(false)

  const collapsed = createMemo(() => {
    const all = tasks()
    if (all.length <= MAX_ROWS) return undefined
    const active = all.filter((task) => !isDone(task.status))
    const done = all.filter((task) => isDone(task.status))
    const activeVisible = new Set(active.slice(0, MAX_ROWS).map((task) => task.id))
    const doneBudget = Math.max(0, MAX_ROWS - activeVisible.size)
    const doneVisible = new Set(done.slice(done.length - doneBudget).map((task) => task.id))
    const hiddenDone = done.slice(0, done.length - doneBudget)
    return {
      rows: all.filter((task) => activeVisible.has(task.id) || doneVisible.has(task.id)),
      doneHidden: hiddenDone.filter((task) => task.status === "completed").length,
      cancelledHidden: hiddenDone.filter((task) => task.status === "cancelled").length,
      tail: active.length - activeVisible.size,
    }
  })

  // 展开态直接铺全量；overflow 判定留在 collapsed() 里，与 expanded 解耦——
  // 否则展开后折叠行消失，收起入口跟着没了，展开就成了单向操作
  const view = createMemo(() => {
    const packed = collapsed()
    if (!packed || expanded()) return { rows: tasks(), doneHidden: 0, cancelledHidden: 0, tail: 0 }
    return packed
  })
  const toggle = () => setExpanded((prev) => !prev)

  const statusColor = (status: string) => {
    if (status === "blocked") return theme.error
    if (status === "awaiting_approval") return theme.warning
    if (status === "running" || status === "pending_review") return theme.success
    return theme.textMuted
  }

  const annotations = (task: CoordinatorTaskSnapshot) => {
    const parts: Array<{ text: string; warn?: boolean }> = []
    const retry = typeof task.retryCount === "number" ? task.retryCount : 0
    if (retry > 0) parts.push({ text: `返工${retry}`, warn: true })
    if (task.reviewEscalated) parts.push({ text: "审查↑full", warn: true })
    // 标注必须自带真实出路；invalid_spec 不能伪装成可用澄清解冻的普通 blocked。
    if (task.status === "awaiting_approval") parts.push({ text: "等待你批准 · 点击批准", warn: true })
    const blocked = blockedAnnotation(task)
    if (blocked) parts.push({ text: blocked, warn: true })
    return parts
  }

  // 只在流水线**真的需要**时出现：执行未结束且**已有任务**才显示——
  // 快照 API 会兜底返回项目里最新一个执行（含已完成的历史执行）；而 intake/规划阶段
  // 执行已建但图未发布（0 个任务），显示「0/0 已暂停」纯属噪音（真实反馈：用户截图）
  const needed = createMemo(() => {
    const execution = snapshot()?.execution
    if (!execution) return undefined
    if (!["active", "pausing", "paused", "cancelling"].includes(execution.status)) return undefined
    return (snapshot()?.tasks.length ?? 0) > 0 ? execution : undefined
  })

  return (
    <Show when={needed()}>
      {(execution) => (
        <box flexShrink={0} paddingTop={1}>
          <text fg={theme.textMuted}>
            <span style={{ fg: execution().status === "active" ? theme.success : theme.warning }}>◆</span> 流水线{" "}
            {count("completed")}/{tasks().length}
            <span style={{ fg: theme.warning }}>
              {EXECUTION_LABEL[execution().status] ? ` ${EXECUTION_LABEL[execution().status]}` : ""}
            </span>
            {count("running") > 0 ? <span style={{ fg: theme.success }}> ▸{count("running")}</span> : ""}
            {count("pending_review") > 0 ? (
              <span style={{ fg: theme.textMuted }}> ◇{count("pending_review")}</span>
            ) : (
              ""
            )}
            {count("blocked") > 0 ? <span style={{ fg: theme.error }}> ⊘{count("blocked")}</span> : ""}
            {count("awaiting_approval") > 0 ? (
              <span style={{ fg: theme.warning }}> ⚑{count("awaiting_approval")}</span>
            ) : (
              ""
            )}
          </text>
          <box paddingLeft={2}>
            <Show when={view().doneHidden + view().cancelledHidden > 0}>
              <box onMouseUp={toggle}>
                <text fg={theme.textMuted} wrapMode="none">
                  ✓ 已完成 {view().doneHidden} 项
                  {view().cancelledHidden > 0 ? ` · × 取消 ${view().cancelledHidden} 项` : ""} · 点击展开
                </text>
              </box>
            </Show>
            <For each={view().rows}>
              {(task) => (
                <box flexDirection="row" gap={1} onMouseUp={actionable(task.status) ? () => act(task) : undefined}>
                  <text flexShrink={0} fg={statusColor(task.status)}>
                    {STATUS_GLYPH[task.status] ?? "?"}
                  </text>
                  {/* wrapMode=none：长标题换行会撑破面板限高、挤压聊天区（审查工作流实锤），
                      超宽由布局裁掉，行高恒为 1 */}
                  <text
                    flexGrow={1}
                    wrapMode="none"
                    fg={task.status === "completed" || task.status === "cancelled" ? theme.textMuted : theme.text}
                  >
                    {task.title}
                    <For each={annotations(task)}>
                      {(item) => <span style={{ fg: item.warn ? theme.warning : theme.textMuted }}> {item.text}</span>}
                    </For>
                  </text>
                </box>
              )}
            </For>
            <Show when={view().tail > 0}>
              <box onMouseUp={toggle}>
                <text fg={theme.textMuted}>… 其余 {view().tail} 项 · 点击展开</text>
              </box>
            </Show>
            <Show when={expanded() && collapsed()}>
              <box onMouseUp={toggle}>
                <text fg={theme.textMuted}>收起</text>
              </box>
            </Show>
          </box>
        </box>
      )}
    </Show>
  )
}
