import { TextAttributes } from "@opentui/core"
import { For, Show, createMemo } from "solid-js"
import type { CoordinatorTaskSnapshot } from "@opencode-ai/sdk/v2"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { DialogConfirm } from "../ui/dialog-confirm"
import { DialogPrompt } from "../ui/dialog-prompt"
import { useToast } from "../ui/toast"
import { useCoordinator } from "../context/coordinator"

/** 需要人的排最前，其余按"活跃 → 待命 → 终态"。 */
const STATUS_ORDER: Record<string, number> = {
  blocked: 0,
  awaiting_approval: 1,
  running: 2,
  pending_review: 3,
  pending: 4,
  completed: 5,
  cancelled: 6,
}

const STATUS_GLYPH: Record<string, string> = {
  blocked: "⊘",
  awaiting_approval: "✋",
  running: "▶",
  pending_review: "◇",
  pending: "·",
  completed: "✓",
  cancelled: "×",
}

const EXECUTION_LABEL: Record<string, string> = {
  active: "运行中",
  pausing: "暂停中",
  paused: "已暂停",
  cancelling: "取消中",
  cancelled: "已取消",
  completed: "已完成",
}

function elapsed(since?: number) {
  if (since === undefined || typeof since !== "number" || since <= 0) return undefined
  const minutes = Math.floor((Date.now() - since) / 60_000)
  if (minutes < 1) return "<1m"
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`
}

export function DialogCoordinator() {
  const { theme } = useTheme()
  const dialog = useDialog()
  const toast = useToast()
  const coordinator = useCoordinator()

  const report = (outcome?: { ok: boolean; status?: string; reason?: string }, success = "已执行") => {
    if (outcome?.ok) toast.show({ message: success, variant: "success" })
    else toast.show({ message: outcome?.reason ?? "操作失败", variant: "error" })
  }

  /** 待批准 → 审批卡：确认=批准完成；取消不动。否决走行内「否决返工」按钮。 */
  const approve = async (task: CoordinatorTaskSnapshot) => {
    const excerpt = (task.reviewReport ?? "（无审查报告）").slice(0, 600)
    const confirmed = await DialogConfirm.show(
      dialog,
      `批准 ${task.id} — ${task.title}？`,
      `审查结论：\n${excerpt}\n\n确认即记录你的人工批准，任务转 completed，下游开始调度。`,
      "批准",
    )
    if (!confirmed) return
    report(await coordinator.control({ action: "approve_task", taskID: task.id, reason: "TUI 人工批准" }), `${task.id} 已批准`)
  }

  const rejectToRework = async (task: CoordinatorTaskSnapshot) => {
    const note = await DialogPrompt.show(dialog, `否决 ${task.id}：说明修改要求`, {
      placeholder: "写清要改什么（会连同审查报告进入返工提示词）",
    })
    if (note === null) return
    if (note.trim()) await coordinator.control({ action: "clarify_task", taskID: task.id, clarification: note })
    report(await coordinator.control({ action: "retry_task", taskID: task.id }), `${task.id} 已退回返工`)
  }

  /** blocked → 澄清卡：答复直接落状态机（解冻 + 清零重试预算），Reactor 自动重派。 */
  const clarify = async (task: CoordinatorTaskSnapshot) => {
    const answer = await DialogPrompt.show(dialog, `澄清 ${task.id} — ${task.title}`, {
      placeholder: "你的答复原文（将注入下一轮生产提示词）",
    })
    if (answer === null || !answer.trim()) return
    report(await coordinator.control({ action: "clarify_task", taskID: task.id, clarification: answer }), `${task.id} 已解冻`)
  }

  const toggleExecution = async (status: string) => {
    if (status === "active") {
      const confirmed = await DialogConfirm.show(dialog, "暂停执行？", "在途任务将被终止（未提交工作作废、已提交产物保留），可随时恢复。", "暂停")
      if (!confirmed) return
      report(await coordinator.control({ action: "pause" }), "已暂停")
      return
    }
    if (status === "paused" || status === "pausing") {
      report(await coordinator.control({ action: "resume" }), "已恢复调度")
    }
  }

  const snapshot = createMemo(() => coordinator.snapshot())
  const tasks = createMemo(() =>
    (snapshot()?.tasks ?? [])
      .slice()
      .toSorted(
        (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || a.id.localeCompare(b.id),
      ),
  )

  const statusColor = (status: string) => {
    if (status === "blocked") return theme.error
    if (status === "awaiting_approval") return theme.warning
    if (status === "running" || status === "pending_review") return theme.success
    if (status === "completed") return theme.textMuted
    return theme.textMuted
  }

  const annotations = (task: CoordinatorTaskSnapshot) => {
    const parts: Array<{ text: string; warn?: boolean }> = []
    const retry = typeof task.retryCount === "number" ? task.retryCount : 0
    if (retry > 0) parts.push({ text: `返工${retry}`, warn: true })
    if (task.reviewEscalated) parts.push({ text: "审查↑full", warn: true })
    else if (task.reviewMode && task.reviewMode !== "light") parts.push({ text: task.reviewMode })
    if (task.status === "running" || task.status === "pending_review") {
      const time = elapsed(typeof task.dispatchSince === "number" ? task.dispatchSince : undefined)
      const role = task.dispatchRole === "reviewer" ? "审查" : "生产"
      if (time) parts.push({ text: `${role} ${time}` })
    }
    if (task.status === "awaiting_approval") parts.push({ text: "等待你批准", warn: true })
    return parts
  }

  return (
    <box paddingLeft={2} paddingRight={2} gap={1} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.text} attributes={TextAttributes.BOLD}>
          流水线任务
        </text>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <Show when={snapshot()} fallback={<text fg={theme.textMuted}>当前项目没有协调器执行实例。</text>}>
        {(snap) => (
          <>
            <box flexDirection="row" gap={1}>
              <text fg={theme.textMuted}>
                {snap().execution!.id}
                {snap().execution!.label ? ` · ${snap().execution!.label}` : ""}
              </text>
              <text
                fg={snap().execution!.status === "active" ? theme.success : theme.warning}
                onMouseUp={() => void toggleExecution(snap().execution!.status)}
              >
                {EXECUTION_LABEL[snap().execution!.status] ?? snap().execution!.status}
                <span style={{ fg: theme.textMuted }}>
                  {snap().execution!.status === "active"
                    ? "（点击暂停）"
                    : snap().execution!.status === "paused"
                      ? "（点击恢复）"
                      : ""}
                </span>
              </text>
              <text fg={theme.textMuted}>
                {tasks().filter((task) => task.status === "completed").length}/{tasks().length}
              </text>
            </box>
            <box>
              <For each={tasks()}>
                {(task) => (
                  <box flexDirection="column">
                    <box flexDirection="row" gap={1}>
                      <text flexShrink={0} fg={statusColor(task.status)}>
                        {STATUS_GLYPH[task.status] ?? "?"}
                      </text>
                      <text
                        fg={task.status === "completed" || task.status === "cancelled" ? theme.textMuted : theme.text}
                        onMouseUp={() => {
                          if (task.status === "awaiting_approval") void approve(task)
                          else if (task.status === "blocked") void clarify(task)
                        }}
                      >
                        <b>{task.id}</b> {task.title}
                        <For each={annotations(task)}>
                          {(item) => <span style={{ fg: item.warn ? theme.warning : theme.textMuted }}> {item.text}</span>}
                        </For>
                      </text>
                    </box>
                    <Show when={task.status === "awaiting_approval"}>
                      <box flexDirection="row" paddingLeft={2} gap={2}>
                        <text fg={theme.success} onMouseUp={() => void approve(task)}>
                          [批准]
                        </text>
                        <text fg={theme.warning} onMouseUp={() => void rejectToRework(task)}>
                          [否决返工]
                        </text>
                      </box>
                    </Show>
                    <Show when={task.status === "blocked" && task.blockedReason}>
                      {(reason) => (
                        <box paddingLeft={2}>
                          <text fg={theme.textMuted} wrapMode="word" onMouseUp={() => void clarify(task)}>
                            {reason().split("\n")[0]?.slice(0, 160)}
                          </text>
                          <text fg={theme.warning} onMouseUp={() => void clarify(task)}>
                            [答复澄清]
                          </text>
                        </box>
                      )}
                    </Show>
                  </box>
                )}
              </For>
            </box>
            <Show when={tasks().some((task) => task.status === "awaiting_approval" || task.status === "blocked")}>
              <text fg={theme.textMuted} wrapMode="word">
                批准/否决/澄清直接写入状态机（不经代理转述），Reactor 会自动接续调度。
              </text>
            </Show>
          </>
        )}
      </Show>
    </box>
  )
}
