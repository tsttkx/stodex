import { useTerminalFocus, useTerminalNotification } from "@anthropic/ink"
import type { Session, SessionStatus } from "@opencode-ai/sdk/v2"
import { useEffect, useRef } from "react"
import type { TuiConfig } from "./config"
import { sendNotification } from "./permission-notification"
import { useAppState } from "./state"

export function useAttentionNotifications(config: TuiConfig.Resolved["attention"]) {
  const terminal = useTerminalNotification()
  const focused = useTerminalFocus()
  const sessions = useAppState((state) => state.sessions)
  const statuses = useAppState((state) => state.status)
  const active = useRef(new Set<string>())

  useEffect(() => {
    collectAttentionNotifications({ active: active.current, config, focused, sessions, statuses })
      .forEach((notification) => sendNotification(notification, terminal))
  }, [config.enabled, config.notifications, config.sound, focused, sessions, statuses, terminal])
}

export function collectAttentionNotifications(input: {
  active: Set<string>
  config: Pick<TuiConfig.Resolved["attention"], "enabled" | "notifications" | "sound">
  focused: boolean
  sessions: Session[]
  statuses: Record<string, SessionStatus>
}) {
  return Object.entries(input.statuses).flatMap(([sessionID, status]) => {
    if (status.type === "busy" || status.type === "retry") {
      input.active.add(sessionID)
      return []
    }
    if (status.type !== "idle" || !input.active.delete(sessionID) || !input.config.enabled) return []
    const session = input.sessions.find((item) => item.id === sessionID)
    if (session?.parentID !== undefined) {
      return input.config.sound
        ? [{ title: session.title, message: "Session done", notification: false, sound: true }]
        : []
    }
    if (!input.focused && input.config.notifications) {
      return [{ title: session?.title, message: "Session done", sound: input.config.sound }]
    }
    return input.config.sound
      ? [{ title: session?.title, message: "Session done", notification: false, sound: true }]
      : []
  })
}
