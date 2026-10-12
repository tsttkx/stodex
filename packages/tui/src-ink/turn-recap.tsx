import { randomUUID } from "node:crypto"
import { Box, Text } from "@anthropic/ink"
import { useEffect, useRef } from "react"
import type { Dispatch, SetStateAction } from "react"
import { TEARDROP_ASTERISK, REFERENCE_MARK } from "../src-claude/constants/figures"
import { useSelectedMessageBg } from "../src-claude/components/messageActions"
import { formatDuration } from "../src-claude/utils/format"
import { useAppActions, useAppState } from "./state"
import type { TranscriptLocalOutput } from "./transcript"

// CCB commands/recap/generateRecap.ts: ephemeral, tool-free, cancellable fork.
const RECAP_PROMPT = "The user stepped away and is coming back. Recap in under 40 words, 1-2 plain sentences, no markdown. Lead with the overall goal and current task, then the one next action. Skip root-cause narrative, fix internals, secondary to-dos, and em-dash tangents. Use the user's language."

export function useTurnRecap(sessionID: string | undefined, busy: boolean, startedAt: number,
  setOutputs: Dispatch<SetStateAction<TranscriptLocalOutput[]>>, enabled: boolean, hasRunningAgents: boolean) {
  const actions = useAppActions()
  const showRecaps = useAppState(state => state.showRecaps)
  const messages = useAppState(state => state.messages[sessionID ?? ""])
  const previous = useRef({ sessionID, busy: false })
  const pending = useRef<{ startedAt: number; baseline?: string } | undefined>(undefined)
  const deferredForAgents = useRef(false)
  const postAgentBusy = useRef(false)
  const controllerRef = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    if (busy || !showRecaps || !enabled) controllerRef.current?.abort()
    return () => controllerRef.current?.abort()
  }, [busy, sessionID, showRecaps, enabled])
  useEffect(() => {
    if (previous.current.sessionID !== sessionID) {
      pending.current = undefined
      deferredForAgents.current = false
      postAgentBusy.current = false
    }
    if (enabled && hasRunningAgents) {
      deferredForAgents.current = true
      const last = messages?.at(-1)
      pending.current ??= {
        startedAt,
        baseline: last?.info.role === "assistant" && last.info.time.completed ? last.info.id : undefined,
      }
    }
    if (deferredForAgents.current && !hasRunningAgents && busy) postAgentBusy.current = true
    if (enabled && busy && !pending.current && (!previous.current.busy || previous.current.sessionID !== sessionID)) {
      const last = messages?.at(-1)
      pending.current = { startedAt, baseline: last?.info.role === "assistant" && last.info.time.completed ? last.info.id : undefined }
    }
    // A remote admission may precede its transcript/live timestamp. Follow the
    // current busy cycle's corrected UI timer, without resetting an Agent recap.
    if (pending.current && !deferredForAgents.current) pending.current.startedAt = startedAt
    previous.current = { sessionID, busy }
    if (!enabled || busy || hasRunningAgents || !pending.current || !sessionID) return
    if (deferredForAgents.current && !postAgentBusy.current) return
    const last = messages?.at(-1)
    if (last?.info.role !== "assistant" || last.info.id === pending.current.baseline || !last.info.time.completed) return
    const completedAt = last.info.time.completed
    const durationMs = Math.max(0, completedAt - pending.current.startedAt)
    pending.current = undefined
    deferredForAgents.current = false
    postAgentBusy.current = false
    if (last.info.error) return
    const id = Date.now()
    setOutputs(outputs => [...outputs, { id, afterMessageID: last.info.id, messages: [{
      type: "system", subtype: "completed_turn", uuid: randomUUID(), timestamp: new Date(completedAt).toISOString(),
      durationMs, completedAt,
    }] }])
    if (!showRecaps) return
    const controller = new AbortController()
    controllerRef.current = controller
    void actions.sideQuestion(RECAP_PROMPT, controller.signal).then(text => {
      if (controller.signal.aborted || !text?.trim() || text.startsWith("(The model tried to call")) return
      const message = { type: "system" as const, subtype: "turn_recap" as const, uuid: randomUUID(), content: text.trim(), timestamp: new Date().toISOString() }
      setOutputs(outputs => outputs.map(output => output.id === id ? { ...output, messages: [...(output.messages ?? []), message] } : output))
    }).catch(() => undefined)
  }, [actions.sideQuestion, sessionID, busy, startedAt, messages, showRecaps, enabled, hasRunningAgents, setOutputs])
}

// Claude's TurnDurationMessage and away_summary surfaces, with the requested labels.
export function TurnCompletionMessage({ durationMs, completedAt }: { durationMs: number; completedAt: number }) {
  const backgroundColor = useSelectedMessageBg()
  const visible = useAppState(state => state.showTurnDuration)
  if (!visible) return null
  const done = new Date(completedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
  return <Box marginTop={1} width="100%" backgroundColor={backgroundColor}>
    <Box minWidth={2}><Text dimColor>{TEARDROP_ASTERISK}</Text></Box>
    <Text dimColor>Worked for {formatDuration(durationMs)} · done {done}</Text>
  </Box>
}

export function TurnRecapMessage({ text }: { text: string }) {
  const backgroundColor = useSelectedMessageBg()
  const visible = useAppState(state => state.showRecaps)
  if (!visible) return null
  return <Box marginTop={1} width="100%" backgroundColor={backgroundColor}><Box minWidth={2}><Text dimColor>{REFERENCE_MARK}</Text></Box>
    <Text dimColor italic>recap: {text} (disable recaps in /config)</Text>
  </Box>
}
