import { useTerminalNotification } from "@anthropic/ink"
import type { TerminalNotification } from "@anthropic/ink"
import { useEffect } from "react"
import stripAnsi from "strip-ansi"
import { getLastInteractionTime, updateLastInteractionTime } from "./interaction"

export const DEFAULT_INTERACTION_THRESHOLD_MS = 6_000

export function useNotifyAfterTimeout(message: string, enabled: boolean) {
  const terminal = useTerminalNotification()

  useEffect(() => {
    updateLastInteractionTime()
  }, [])

  useEffect(() => {
    if (!enabled || process.env.NODE_ENV === "test") return
    let notified = false
    const timer = setInterval(() => {
      if (notified || Date.now() - getLastInteractionTime() < DEFAULT_INTERACTION_THRESHOLD_MS) return
      notified = true
      clearInterval(timer)
      sendNotification({ message }, terminal)
    }, DEFAULT_INTERACTION_THRESHOLD_MS)
    return () => clearInterval(timer)
  }, [enabled, message, terminal])
}

export function sendNotification(
  input: { message: string; title?: string; notification?: boolean; sound?: boolean },
  terminal: TerminalNotification,
) {
  try {
    const message = normalizeText(input.message, 240)
    if (!message) return false
    const title = normalizeText(input.title ?? "Stodex", 80) || "Stodex"
    if (input.notification === false) {
      if (!input.sound) return false
      terminal.notifyBell()
      return true
    }
    const program = process.env.TERM_PROGRAM?.toLowerCase()
    const term = process.env.TERM?.toLowerCase()
    if (program === "ghostty" || term === "xterm-ghostty") {
      terminal.notifyGhostty({ message, title })
      if (input.sound) terminal.notifyBell()
      return true
    }
    if (program === "kitty" || term?.includes("kitty") || process.env.KITTY_WINDOW_ID) {
      terminal.notifyKitty({ message, title, id: Math.floor(Math.random() * 10_000) })
      if (input.sound) terminal.notifyBell()
      return true
    }
    if (program === "iterm.app" || process.env.WT_SESSION) {
      terminal.notifyITerm2({ message, title })
      if (input.sound) terminal.notifyBell()
      return true
    }
    if (input.sound) {
      terminal.notifyBell()
      return true
    }
    return false
  } catch {
    return false
  }
}

function normalizeText(value: string, limit: number) {
  return Array.from(
    stripAnsi(value)
      .replace(/[ \t]*[\r\n]+[ \t]*/g, " ")
      .replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
      .trim(),
  ).slice(0, limit).join("")
}
