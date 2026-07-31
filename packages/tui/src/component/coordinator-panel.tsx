import { For, Show, createMemo, createSignal } from "solid-js"
import { useRenderer } from "@opentui/solid"
import type { CoordinatorTaskSnapshot } from "@opencode-ai/sdk/v2"
import { useTheme } from "../context/theme"
import { useCoordinator } from "../context/coordinator"
import { usePromptRef } from "../context/prompt"
import { blockedAnnotation } from "./coordinator-panel-state"

/**
 * 常驻流水线面板：钉在输入区上方、工作指示（✻）之下，随内容动态让位。
 * 流水线面板只展示状态，不承载点击、批准、重试或澄清等控制动作。
 *
 * Claude Code todo 风格（真实反馈：状态优先排序 + 完成即隐藏「谁看得懂」）：
 * - 任务按计划顺序（id 序）排，不按状态重排——看得出「走到哪一步」
 * - 完成的画 ✓ 留在列表里，不自动消失（自动消失的是 subagent 条，不是这里）
 * - 行内容是任务的简略介绍（标题），不再打印 id
 * - 收起态只留标题行；展开后给**全量**任务，超出视口的用滚轮浏览。
 *   曾经在这里做「折叠已完成前缀 + … N more」的窗口裁剪：那是没有滚动能力时的替代品，
 *   与滚动视口叠加只会让展开后仍然看不全（用户实测：展开等于没展开）。
 */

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
  pausing: "pausing",
  paused: "paused",
  cancelling: "cancelling",
  cancelled: "cancelled",
  completed: "completed",
}

/** 展开后任务列表的视口行数；内容给全量，超出部分由 scrollbox 滚轮承接（不显示滚动条）。 */
const EXPANDED_VIEWPORT_ROWS = 6

export function CoordinatorPanel() {
  const { theme } = useTheme()
  const coordinator = useCoordinator()
  const renderer = useRenderer()
  const promptRef = usePromptRef()
  // 展开后列表进 scrollbox（滚轮可滚、滚动条隐藏）；收起态只留标题行。
  const [expanded, setExpanded] = createSignal(false)
  // `/`、`@` 补全弹层从输入区一路向上浮，会盖住本面板。弹层开着时整块让位，
  // 关闭后恢复原来的展开状态——不清 expanded，用户不用重新点开。
  const shown = createMemo(() => expanded() && !promptRef.current?.autocompleteVisible)
  const [hover, setHover] = createSignal(false)
  // 拖选文本时 mouseUp 不当作点击——否则复制标题会误触折叠（沿用 InlineTool 的做法）
  const toggle = () => {
    if (renderer.getSelection()?.getSelectedText()) return
    setExpanded((value) => !value)
  }

  const snapshot = createMemo(() => coordinator.snapshot())
  // 不排序：服务端按 graph.tasks 数组下发，那就是权威计划序（客户端 localeCompare
  // 会把 t-10 排到 t-2 前面，还销毁 DAG 计划顺序——审查工作流实锤）
  const tasks = createMemo(() => snapshot()?.tasks ?? [])
  const count = (status: string) => tasks().filter((task) => task.status === status).length
  // 视口取「任务数」与上限的较小值：写死 6 行时，任务不足 6 个会在列表下方留出空白行。
  const viewportRows = createMemo(() => Math.min(tasks().length || 1, EXPANDED_VIEWPORT_ROWS))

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
    if (task.status === "awaiting_approval") parts.push({ text: "等待用户批准", warn: true })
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
          <text
            fg={theme.textMuted}
            onMouseOver={() => setHover(true)}
            onMouseOut={() => setHover(false)}
            onMouseUp={toggle}
          >
            <span style={{ fg: execution().status === "active" ? theme.success : theme.warning }}>◆</span>{" "}
            <span style={{ fg: hover() ? theme.text : theme.textMuted }}>Pipeline</span> {count("completed")}/
            {tasks().length}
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
          <Show when={shown()}>
            <scrollbox
              paddingLeft={2}
              flexShrink={0}
              maxHeight={viewportRows()}
              verticalScrollbarOptions={{ visible: false }}
              onMouseUp={toggle}
            >
              <For each={tasks()}>
                {(task) => (
                  <box flexDirection="row" gap={1}>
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
                        {(item) => (
                          <span style={{ fg: item.warn ? theme.warning : theme.textMuted }}> {item.text}</span>
                        )}
                      </For>
                    </text>
                  </box>
                )}
              </For>
            </scrollbox>
          </Show>
        </box>
      )}
    </Show>
  )
}
