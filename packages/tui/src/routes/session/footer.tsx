import { createMemo, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import { useTheme } from "../../context/theme"
import { useSync } from "../../context/sync"
import { useDirectory } from "../../context/directory"
import { useConnected } from "../../component/use-connected"
import { createStore } from "solid-js/store"
import { useRoute } from "../../context/route"
import { useCoordinator } from "../../context/coordinator"

export function Footer() {
  const { theme } = useTheme()
  const sync = useSync()
  const route = useRoute()
  const mcp = createMemo(() => Object.values(sync.data.mcp).filter((x) => x.status === "connected").length)
  const mcpError = createMemo(() => Object.values(sync.data.mcp).some((x) => x.status === "failed"))
  const lsp = createMemo(() => Object.keys(sync.data.lsp))
  const permissions = createMemo(() => {
    if (route.data.type !== "session") return []
    return sync.data.permission[route.data.sessionID] ?? []
  })
  const directory = useDirectory()
  const connected = useConnected()
  const coordinator = useCoordinator()
  // 流水线段：仅当项目存在协调器执行实例时出现（非流水线会话零侵入），点击展开任务面板
  const pipeline = createMemo(() => {
    // 子 agent 界面不显示流水线（真实反馈：只有主界面才承担流水线视图）
    if (route.data.type === "session" && sync.session.get(route.data.sessionID)?.parentID) return undefined
    const snapshot = coordinator.snapshot()
    if (!snapshot?.execution) return undefined
    // 只在执行未结束且已有任务时显示（与常驻面板同规则）：历史执行与 0 任务的规划期不占 footer
    if (!["active", "pausing", "paused", "cancelling"].includes(snapshot.execution.status)) return undefined
    if (snapshot.tasks.length === 0) return undefined
    const count = (status: string) => snapshot.tasks.filter((task) => task.status === status).length
    return {
      status: snapshot.execution.status,
      total: snapshot.tasks.length,
      completed: count("completed"),
      running: count("running"),
      review: count("pending_review"),
      blocked: count("blocked"),
      awaiting: count("awaiting_approval"),
    }
  })
  const pipelineGlyph = (status: string) => {
    if (status === "active") return { glyph: "◆", color: theme.success }
    if (status === "completed") return { glyph: "✓", color: theme.textMuted }
    if (status === "cancelling" || status === "cancelled") return { glyph: "⊘", color: theme.textMuted }
    return { glyph: "⏸", color: theme.warning }
  }

  const [store, setStore] = createStore({
    welcome: false,
  })

  onMount(() => {
    // Track all timeouts to ensure proper cleanup
    const timeouts: ReturnType<typeof setTimeout>[] = []

    function tick() {
      if (connected()) return
      if (!store.welcome) {
        setStore("welcome", true)
        timeouts.push(setTimeout(() => tick(), 5000))
        return
      }

      if (store.welcome) {
        setStore("welcome", false)
        timeouts.push(setTimeout(() => tick(), 10_000))
        return
      }
    }
    timeouts.push(setTimeout(() => tick(), 10_000))

    onCleanup(() => {
      timeouts.forEach(clearTimeout)
    })
  })

  return (
    <box flexDirection="row" justifyContent="space-between" gap={1} flexShrink={0}>
      <text fg={theme.textMuted}>{directory()}</text>
      <box gap={2} flexDirection="row" flexShrink={0}>
        <Switch>
          <Match when={store.welcome}>
            <text fg={theme.text}>
              Get started <span style={{ fg: theme.textMuted }}>/connect</span>
            </text>
          </Match>
          <Match when={connected()}>
            <Show when={pipeline()}>
              {(item) => (
                <text fg={theme.text}>
                  <span style={{ fg: pipelineGlyph(item().status).color }}>{pipelineGlyph(item().status).glyph}</span>{" "}
                  {item().completed}/{item().total}
                  {item().running > 0 ? <span style={{ fg: theme.success }}> ▶{item().running}</span> : ""}
                  {item().review > 0 ? <span style={{ fg: theme.textMuted }}> ◇{item().review}</span> : ""}
                  {item().blocked > 0 ? <span style={{ fg: theme.error }}> ⊘{item().blocked}</span> : ""}
                  {item().awaiting > 0 ? <span style={{ fg: theme.warning }}> ✋{item().awaiting}</span> : ""}
                </text>
              )}
            </Show>
            <Show when={permissions().length > 0}>
              <text fg={theme.warning}>
                <span style={{ fg: theme.warning }}>△</span> {permissions().length} Permission
                {permissions().length > 1 ? "s" : ""}
              </text>
            </Show>
            <text fg={theme.text}>
              <span style={{ fg: lsp().length > 0 ? theme.success : theme.textMuted }}>•</span> {lsp().length} LSP
            </text>
            <Show when={mcp()}>
              <text fg={theme.text}>
                <Switch>
                  <Match when={mcpError()}>
                    <span style={{ fg: theme.error }}>⊙ </span>
                  </Match>
                  <Match when={true}>
                    <span style={{ fg: theme.success }}>⊙ </span>
                  </Match>
                </Switch>
                {mcp()} MCP
              </text>
            </Show>
            <text fg={theme.textMuted}>/status</text>
          </Match>
        </Switch>
      </box>
    </box>
  )
}
