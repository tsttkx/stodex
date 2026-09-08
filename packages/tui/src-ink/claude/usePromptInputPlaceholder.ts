import { useMemo } from "react"

type Props = {
  input: string
  mode: "prompt" | "bash"
  queuedCommands: readonly string[]
  viewingAgentName?: string
}

/** Claude's placeholder precedence adapted to the Stodex prompt boundary. */
export function usePromptInputPlaceholder({ input, mode, queuedCommands, viewingAgentName }: Props) {
  return useMemo(() => {
    if (input !== "") return undefined
    if (viewingAgentName) {
      const displayName = viewingAgentName.length > 20 ? `${viewingAgentName.slice(0, 17)}...` : viewingAgentName
      return `Message @${displayName}…`
    }
    if (queuedCommands.length > 0) return "Press up to edit queued messages"
    if (mode === "bash") return "Run a shell command..."
    return "Message Stodex"
  }, [input, mode, queuedCommands.length, viewingAgentName])
}
