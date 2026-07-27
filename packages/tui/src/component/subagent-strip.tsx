import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import type { AssistantMessage } from "@opencode-ai/sdk/v2"
import { useSync } from "../context/sync"
import { useTheme } from "../context/theme"
import { useRoute } from "../context/route"
import { usePromptRef } from "../context/prompt"
import { usePromptHistory } from "../prompt/history"
import { useCoordinator } from "../context/coordinator"
import { Spinner } from "./spinner"
import { useDialog } from "../ui/dialog"
import { OPENCODE_BASE_MODE, useBindings } from "../keymap"

/**
 * Claude Code 式 subagent 呼出条：输入栏下方列出**运行中的**子代理，
 * 名字用角色名（intake/worker/reviewer），每行带 token 累计与运行时长；
 * 完成自动消失。
 *
 * 光标互斥（真实反馈：两个光标不能同时亮、上下选择要真的能用）：
 * 焦点**始终留在输入框**——blur 会让打字掉进虚空，还会跟 prompt 的自动 refocus
 * 打架（选择态闪现即退）。取而代之：
 * - 未接管：不显示 ❯；输入为空且没在翻历史时按 ↓ 进入选择态，同时 setCursorHidden 隐藏输入光标
 * - 选择态：↑↓ 移动（不循环）、回车进入、↑ 到顶退回输入框；一旦开始打字自动退出并恢复光标
 * - 绑定 priority=1：稳压 textarea 默认层与 prompt 历史层，不再依赖挂载顺序
 */
function formatTokens(total: number): string {
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}m`
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k`
  return `${total}`
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`
}

export function SubagentStrip(props: { sessionID: string }) {
  const sync = useSync()
  const { theme } = useTheme()
  const route = useRoute()
  const promptRef = usePromptRef()
  const history = usePromptHistory()
  const coordinator = useCoordinator()
  const [selected, setSelected] = createSignal(0)
  const [engaged, setEngaged] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  onMount(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })

  const roleFromTitle = (title: string) => title.match(/@(\w+) subagent/)?.[1] ?? "agent"

  const children = createMemo(() => {
    const rows = new Map<string, { id: string; role: string; created: number }>()
    for (const item of sync.data.session) {
      if (item.parentID !== props.sessionID) continue
      const status = sync.data.session_status[item.id]
      if (status?.type !== "busy" && status?.type !== "retry") continue
      rows.set(item.id, { id: item.id, role: roleFromTitle(item.title), created: item.time.created })
    }
    // 协调器派发的 worker/reviewer：job id 就是子会话 id（task.ts 以 nextSession.id 注册 job）。
    // 它们挂在**控制会话**下，仅靠 parentID 过滤会漏（真实反馈：输入栏下看不到子 agent）。
    // 在子会话里查看时排除自己——自己不是自己的 subagent。
    for (const job of coordinator.snapshot()?.jobs ?? []) {
      if (job.status !== "claimed" && job.status !== "running") continue
      if (job.id === props.sessionID) continue
      const existing = rows.get(job.id)
      if (existing) {
        existing.role = job.role
        continue
      }
      const session = sync.data.session.find((item) => item.id === job.id)
      const started = typeof job.startedAt === "number" ? job.startedAt : undefined
      rows.set(job.id, { id: job.id, role: job.role, created: session?.time.created ?? started ?? now() })
    }
    return [...rows.values()].toSorted((a, b) => a.created - b.created)
  })

  const dialog = useDialog()

  // 权限/提问卡待答时 strip 必须整体让路——回车永远是「答复卡片」，绝不能变成「跳进 worker」
  // （审查工作流实锤 critical）。范围与会话路由的卡片聚合口径一致：当前会话 + 直接子会话。
  const interactivePending = createMemo(() => {
    const ids = [props.sessionID, ...sync.data.session.filter((s) => s.parentID === props.sessionID).map((s) => s.id)]
    return ids.some(
      (id) => (sync.data.permission[id] ?? []).length > 0 || (sync.data.question[id] ?? []).length > 0,
    )
  })

  const disengage = () => {
    if (!engaged()) return
    setEngaged(false)
    promptRef.current?.setCursorHidden?.(false)
  }

  const engage = () => {
    setSelected(0)
    setEngaged(true)
    promptRef.current?.setCursorHidden?.(true)
  }

  // 打字即退出选择态（输入框始终聚焦，按键直接进 textarea——没有丢键窗口）
  createEffect(() => {
    if (engaged() && (promptRef.current?.current.input ?? "") !== "") disengage()
  })

  // 卡片/对话框出现即退出选择态——否则它们关闭后的一瞬间残留的 engaged 会把回车抢去导航（审查实锤）
  createEffect(() => {
    if (interactivePending() || dialog.stack.length > 0) disengage()
  })

  // agent 全部完成时退出选择态；选中项越界回收
  createEffect(() => {
    if (children().length === 0) {
      disengage()
      return
    }
    if (selected() >= children().length) setSelected(children().length - 1)
  })

  onCleanup(() => {
    if (engaged()) promptRef.current?.setCursorHidden?.(false)
  })

  // 纵轴：历史消息（上）→ 输入栏 → 子代理列表（下）。
  // ↓ 逐条往下翻历史，翻回输入栏（index 0）后再按 ↓ 才进入子代理选择——所以这一层挂
  // history.atCurrent()：还在翻历史时整层不启用，↓ 归历史层；回到输入栏才接管。
  // priority=1 压过 textarea 默认层。
  useBindings(() => ({
    mode: OPENCODE_BASE_MODE,
    priority: 1,
    enabled:
      !engaged() &&
      !interactivePending() &&
      children().length > 0 &&
      !(promptRef.current?.current.input ?? "") &&
      history.atCurrent(),
    commands: [],
    bindings: [
      {
        key: "down",
        desc: "选择子代理",
        group: "Subagent",
        cmd: () => engage(),
      },
    ],
  }))

  // 选择态：↑↓ 移动、回车进入。priority=2 高于 prompt 的同键绑定。
  // esc 已不再被本层占用——它直接落回 session.interrupt / 子会话返回，行为不再分层。
  // 命中即停（分发语义：非 false 返回值终止链）。
  useBindings(() => ({
    mode: OPENCODE_BASE_MODE,
    priority: 2,
    enabled: engaged() && !interactivePending() && children().length > 0,
    commands: [],
    bindings: [
      // 不循环：strip 紧贴输入框下方，第一行的上方就是输入框——↑ 到第一个再按 ↑ 退回输入栏，
      // 从那里 ↑ 继续进历史，纵轴是连贯的一条。这也是唯一退出路径（esc 已移除）。
      // ↓ 到最后一个止住，不绕回第一行。
      {
        key: "up",
        desc: "上一个子代理（到顶返回输入框）",
        group: "Subagent",
        cmd: () => {
          if (selected() === 0) {
            disengage()
            return
          }
          setSelected((prev) => prev - 1)
        },
      },
      {
        key: "down",
        desc: "选择下一个子代理",
        group: "Subagent",
        cmd: () => setSelected((prev) => Math.min(prev + 1, children().length - 1)),
      },
      {
        key: "return",
        desc: "进入选中的子代理",
        group: "Subagent",
        cmd: () => {
          const child = children()[selected()]
          if (!child) return
          disengage()
          route.navigate({ type: "session", sessionID: child.id })
        },
      },
    ],
  }))

  /**
   * 上下文占用（与主状态行 component/prompt/index.tsx 同源语义）：取最后一条有输出的
   * assistant 消息的整段 prompt 体积 = input + cache.read + cache.write（+ 本轮 output）。
   *
   * 不能逐条累加：单条消息的 tokens 就是**当轮完整 prompt 的快照**，而上下文单调增长，
   * 累加等于把同一段历史重复计 N 遍（近平方级虚高，开缓存后 cache.read 更是大头）。
   * 累计消耗也拿不到——processor.ts 里 message.tokens 是覆盖赋值只留最后一个 step，
   * 逐步用量从没同步到客户端（真要累计维度得用 message.cost）。
   */
  const tokensFor = (id: string) => {
    const last = (sync.data.message[id] ?? []).findLast(
      (item): item is AssistantMessage => item.role === "assistant" && item.tokens?.output > 0,
    )
    if (!last) return 0
    const tokens = last.tokens
    return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
  }

  return (
    <Show when={children().length > 0}>
      <box flexShrink={0} paddingTop={1}>
        <For each={children()}>
          {(child, index) => {
            // thunk 而非取值：留在响应式读取路径上，store 更新才会重渲染
            const tokens = () => tokensFor(child.id)
            return (
              <box flexDirection="row" gap={1}>
                <text flexShrink={0} fg={engaged() && index() === selected() ? theme.secondary : theme.textMuted}>
                  {engaged() && index() === selected() ? "❯" : " "}
                </text>
                <Spinner color={theme.success} />
                <text wrapMode="none" fg={engaged() && index() === selected() ? theme.secondary : theme.text}>
                  {child.role}
                  <span style={{ fg: theme.textMuted }}>
                    {tokens() > 0 ? ` · ${formatTokens(tokens())} tok` : ""} ·{" "}
                    {formatElapsed(now() - child.created)}
                  </span>
                </text>
              </box>
            )
          }}
        </For>
        <text fg={theme.textMuted} wrapMode="none">
          {engaged() ? "↑↓ 选择 · 回车进入 · ↑ 到顶返回输入栏" : "↓ 选择子代理 · 完成自动消失"}
        </text>
      </box>
    </Show>
  )
}
