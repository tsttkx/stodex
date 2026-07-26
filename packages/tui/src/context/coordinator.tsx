import { createEffect, onCleanup } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import type { CoordinatorState } from "@opencode-ai/sdk/v2"
import { createSimpleContext } from "./helper"
import { useEvent } from "./event"
import { useRoute } from "./route"
import { useSDK } from "./sdk"

/**
 * 协调器流水线状态（阶段 2 数据面）：
 * - 快照按需拉取 GET /experimental/coordinator/state（SQLite 是权威，推全量只会重复造同步机制）
 * - 刷新时机 = 会话切换 + coordinator.updated 事件（300ms 合并去抖——Reactor 每处理一轮发一次，
 *   活跃流水线上事件成串，逐个响应只是重复拉同一份快照）
 * - 无执行实例 → snapshot() 为 undefined，UI 完全不出现（对非流水线会话零侵入）
 */
export const { use: useCoordinator, provider: CoordinatorProvider } = createSimpleContext({
  name: "Coordinator",
  init: () => {
    const sdk = useSDK()
    const event = useEvent()
    const route = useRoute()
    const [store, setStore] = createStore<{ snapshot?: CoordinatorState }>({})

    let timer: Timer | undefined
    let generation = 0

    const sessionID = () => (route.data.type === "session" ? route.data.sessionID : undefined)

    async function refresh() {
      const current = ++generation
      const session = sessionID()
      // 非会话路由（home 等）不拉取：无 sessionID 的查询在服务端回退「项目最新执行」，
      // 那是程序化调用的语义——UI 在 home 拉它只会把无关执行灌进 store，
      // 让之后进入任何未绑定会话都闪现别人的流水线（审查工作流实锤）
      if (!session) {
        setStore("snapshot", undefined)
        return
      }
      const result = await sdk.client.experimental.coordinator.state({ sessionID: session }).catch(() => undefined)
      if (current !== generation) return // 过期响应（期间又触发了新刷新）直接丢弃
      const data = result?.data
      if (!data?.execution) {
        setStore("snapshot", undefined)
        return
      }
      setStore("snapshot", reconcile(data))
    }

    createEffect(() => {
      void sessionID()
      // 切会话先同步清空：等响应回来才清，会让旧执行的面板在新会话闪现一个 RTT（审查工作流实锤）
      setStore("snapshot", undefined)
      void refresh()
    })

    const off = event.on("coordinator.updated", () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        void refresh()
      }, 300)
    })
    onCleanup(() => {
      off()
      if (timer) clearTimeout(timer)
    })

    /**
     * 控制动作直连状态机（阶段 4）：批准/澄清/重试/暂停由用户在 UI 上直接落库，
     * 不经任何代理转述。完成后立即刷新快照（另有事件驱动的刷新兜底）。
     */
    async function control(input: {
      action: "approve_task" | "retry_task" | "cancel_task" | "clarify_task" | "pause" | "resume" | "cancel_execution"
      taskID?: string
      clarification?: string
      reason?: string
    }) {
      const session = sessionID()
      const result = await sdk.client.experimental.coordinator
        .control({ coordinatorControlPayload: { ...(session ? { sessionID: session } : {}), ...input } })
        .catch(() => undefined)
      void refresh()
      return result?.data
    }

    return {
      snapshot: () => store.snapshot,
      refresh,
      control,
    }
  },
})
