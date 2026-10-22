import { randomUUID } from "node:crypto"
import { Box, Text, getTerminalFocusState, subscribeTerminalFocus } from "@anthropic/ink"
import { useCallback, useEffect, useMemo, useRef } from "react"
import type { Dispatch, SetStateAction } from "react"
import type { Session } from "@stodex-ai/sdk/v2"
import { TEARDROP_ASTERISK, REFERENCE_MARK } from "../src-claude/constants/figures"
import { useSelectedMessageBg } from "../src-claude/components/messageActions"
import { formatDuration } from "../src-claude/utils/format"
import { useAppActions, useAppState, useAppStateStore } from "./state"
import type { TranscriptLocalOutput } from "./transcript"
import type { MessageBundle } from "./state"
import { visibleSessionMessages } from "./session-revert"
import { taskNotificationSummary } from "../src-claude/stodex/message-text"

// CCB commands/recap/generateRecap.ts: ephemeral, tool-free, cancellable fork.
const RECAP_PROMPT = "The user stepped away and is coming back. Recap in under 40 words and at most 400 characters, 1-2 plain sentences, no markdown. Lead with the overall goal and current task, then the one next action. Skip root-cause narrative, fix internals, secondary to-dos, and em-dash tangents. Use the user's language."
const RECAP_DELAY_MS = 3 * 60_000

export function useTurnRecap(sessionID: string | undefined, busy: boolean, startedAt: number,
  setOutputs: Dispatch<SetStateAction<TranscriptLocalOutput[]>>, enabled: boolean, hasRunningAgents: boolean,
  hasDraft: boolean, hasRunningAgentsNow: () => boolean, recapAttempts?: Map<string, Set<string>>) {
  const actions = useAppActions()
  const store = useAppStateStore()
  const showRecaps = useAppState(state => state.showRecaps)
  const messages = useAppState(state => state.messages[sessionID ?? ""])
  const revert = useAppState(state => state.sessions.find(session => session.id === sessionID)?.revert)
  const revertKey = useMemo(() => recapRevertKey(revert), [revert])
  const visible = useMemo(() => visibleSessionMessages(messages ?? [], revert), [messages, revert])
  const runningAgents = useRef(hasRunningAgentsNow)
  runningAgents.current = hasRunningAgentsNow
  const previous = useRef({ sessionID, busy: false })
  const pending = useRef<{ startedAt: number; baseline?: string } | undefined>(undefined)
  const deferredForAgents = useRef(false)
  const postAgentBusy = useRef(false)
  const controllerRef = useRef<AbortController | undefined>(undefined)
  // Keep completed and failed attempts across navigation. An unfinished request
  // cancelled by interaction releases its turn so a later absence can retry.
  const localAttempts = useRef(new Map<string, Set<string>>())
  const attempted = recapAttempts ?? localAttempts.current
  const turns = useMemo(() => {
    const ids: string[] = []
    // Streaming updates need only the latest three user turns, not a full history scan.
    for (let index = visible.length - 1; index >= 0 && ids.length < 3; index--) {
      const message = visible[index]!
      if (message.info.role === "user" && message.parts.some(part => {
        if (part.type === "file") return true
        if (part.type !== "text" || part.synthetic || part.ignored || !part.text.trim() ||
          part.text.startsWith("<goal-steering ")) return false
        // Display compatibility intentionally makes some Agent notifications
        // nonsynthetic. Their provenance still distinguishes them from user turns.
        if (part.metadata?.taskNotification === true || part.metadata?.ordinaryTaskProgress === true ||
          part.metadata?.teamMessage) return false
        const origin = part.metadata?.origin
        return !(origin && typeof origin === "object" && "kind" in origin &&
          ["task-notification", "agent-message", "team-message", "team-task", "team-plan-approval",
            "cross-session-message", "cross-session-status"].includes(String(origin.kind)))
      })) ids.push(message.info.id)
    }
    return ids
  }, [visible])
  const workflow = useMemo(() => {
    for (let index = visible.length - 1; index >= 0; index--) {
      const message = visible[index]!
      if (message.info.id === turns[0]) return
      const notification = message.parts.find(part => part.type === "text" &&
        part.metadata?.taskNotification === true &&
        (part.metadata.workflowNotification === true || part.text.includes("<task-type>local_workflow</task-type>")) &&
        /<status>(completed|failed|cancelled|killed)<\/status>/.test(part.text))
      if (notification?.type === "text")
        return { id: message.info.id, summary: taskNotificationSummary(notification.text)
          ?.replace(/ completed successfully$/, " 执行完成；质量结论与遗留问题请查看交付报告。") ??
          "Workflow 执行已结束，请查看交付报告及遗留问题。" }
    }
  }, [visible, turns])
  // A workflow may run for hours after one user request. Its terminal event is
  // its own recap boundary, independent of the ordinary three-turn away recap.
  const workflowID = workflow?.id
  const workflowSummary = workflow?.summary
  const turnID = workflowID ?? turns[0]
  const last = recapLastMessage(visible)?.info
  const completedAt = last?.role === "assistant" && (!last.error || workflowID) && !last.summary &&
    last.finish !== "tool-calls" ? last.time.completed : undefined
  const messageID = last?.id
  const enoughTurns = Boolean(workflowID) || turns.length >= 3
  const pendingInput = useAppState(state => Boolean(state.pendingInputs[sessionID ?? ""]?.length))
  const loading = useAppState(state => state.loading)
  // Reset the prior session's completion state before scheduling its successor's recap.
  useEffect(() => {
    if (previous.current.sessionID !== sessionID) {
      pending.current = undefined
      deferredForAgents.current = false
      postAgentBusy.current = false
    }
    if (enabled && hasRunningAgents) {
      deferredForAgents.current = true
      const last = recapLastMessage(visible)
      pending.current ??= {
        startedAt,
        baseline: last?.info.role === "assistant" && last.info.time.completed ? last.info.id : undefined,
      }
    }
    if (deferredForAgents.current && !hasRunningAgents && busy) postAgentBusy.current = true
    if (enabled && busy && !pending.current && (!previous.current.busy || previous.current.sessionID !== sessionID)) {
      const last = recapLastMessage(visible)
      pending.current = { startedAt, baseline: last?.info.role === "assistant" && last.info.time.completed ? last.info.id : undefined }
    }
    // A remote admission may precede its transcript/live timestamp. Follow the
    // current busy cycle's corrected UI timer, without resetting an Agent recap.
    if (pending.current && !deferredForAgents.current) pending.current.startedAt = startedAt
    previous.current = { sessionID, busy }
    if (!enabled || busy || hasRunningAgents || !pending.current || !sessionID) return
    if (deferredForAgents.current && !postAgentBusy.current && !workflowID) return
    const last = recapLastMessage(visible)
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
  }, [sessionID, busy, startedAt, visible, enabled, hasRunningAgents, setOutputs, workflowID])
  useEffect(() => {
    if (!sessionID || !turnID || !messageID || !completedAt || !Number.isFinite(completedAt) ||
      !enabled || !showRecaps || !enoughTurns || busy || hasRunningAgents || hasDraft || pendingInput || loading) return
    if (deferredForAgents.current && !postAgentBusy.current && !workflowID) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let focus: ReturnType<typeof getTerminalFocusState> | undefined
    const cancel = () => {
      clearTimeout(timer)
      controllerRef.current?.abort()
    }
    const isCurrent = () => {
      const current = store.getState()
      const currentRevert = current.sessions.find(session => session.id === sessionID)?.revert
      return current.sessionID === sessionID && recapRevertKey(currentRevert) === revertKey &&
        recapLastMessage(visibleSessionMessages(current.messages[sessionID] ?? [], currentRevert))?.info.id === messageID &&
        current.status[sessionID]?.type !== "busy" && current.status[sessionID]?.type !== "retry" &&
        !current.pendingInputs[sessionID]?.length && !current.liveActivity[sessionID] &&
        !current.compactionProgress?.[sessionID] && current.showRecaps &&
        // A child status event can precede React's effect cleanup and the recap response.
        !runningAgents.current()
    }
    const generate = () => {
      if ((!workflowID && getTerminalFocusState() !== "blurred") || !isCurrent() ||
        attempted.get(sessionID)?.has(turnID)) return
      const attempts = attempted.get(sessionID) ?? new Set<string>()
      attempts.add(turnID)
      attempted.set(sessionID, attempts)
      const controller = new AbortController()
      let settled = false
      let fallback: ReturnType<typeof setTimeout> | undefined
      controller.signal.addEventListener("abort", () => {
        clearTimeout(fallback)
        if (!settled) attempts.delete(turnID)
      }, { once: true })
      controllerRef.current = controller
      const publish = (text?: string | null) => {
        if (controller.signal.aborted || settled) return
        if (!isCurrent()) {
          controller.abort()
          return
        }
        settled = true
        clearTimeout(fallback)
        const result = text?.trim() && !text.startsWith("(The model tried to call") && !/[|｜]DSML[|｜]/.test(text)
          ? text.trim() : workflowSummary
        if (!result) return
        setOutputs(outputs => [...outputs, { id: Date.now(), afterMessageID: messageID, messages: [{
          type: "system", subtype: "turn_recap", uuid: randomUUID(),
          content: Array.from(result).slice(0, 400).join(""), timestamp: new Date().toISOString(),
        }] }])
      }
      if (workflowID && last?.role === "assistant" && last.error) {
        publish(undefined)
        return
      }
      // A slow recap provider must not leave an ended workflow without a recap.
      if (workflowID) fallback = setTimeout(() => { publish(undefined); controller.abort() }, 15_000)
      void actions.sideQuestion(workflowID
        ? `${RECAP_PROMPT} This workflow has ended. Distinguish execution completion from quality acceptance; include unresolved review failures. Terminal summary: ${workflowSummary}`
        : RECAP_PROMPT, controller.signal).then(publish).catch(() => { publish(undefined) })
    }
    const onFocusChange = () => {
      if (focus === getTerminalFocusState()) return
      focus = getTerminalFocusState()
      cancel()
      // Unknown focus is not evidence that the user is away.
      if (getTerminalFocusState() !== "blurred" || attempted.get(sessionID)?.has(turnID)) return
      timer = setTimeout(generate, Math.max(0, completedAt + RECAP_DELAY_MS - Date.now()))
    }
    if (workflowID) {
      generate()
      return cancel
    }
    const unsubscribe = subscribeTerminalFocus(onFocusChange)
    onFocusChange()
    return () => { unsubscribe(); cancel() }
  }, [actions.sideQuestion, store, sessionID, turnID, messageID, completedAt, enabled, showRecaps,
    enoughTurns, busy, hasRunningAgents, hasDraft, pendingInput, loading, revertKey, setOutputs, attempted, workflowID, workflowSummary])
  return useCallback(() => {
    controllerRef.current?.abort()
    if (!sessionID || !turnID) return
    const attempts = attempted.get(sessionID) ?? new Set<string>()
    attempts.add(turnID)
    attempted.set(sessionID, attempts)
  }, [sessionID, turnID, attempted])
}

function recapLastMessage(messages: MessageBundle[]) {
  // Memory maintenance can append a visible receipt after the final response.
  // It has no provider completion time and must neither hide nor cancel a recap.
  return messages.findLast(message => !message.parts.length || !message.parts.every(part =>
    part.type === "text" && part.synthetic === true &&
    (part.metadata?.modelVisible === false || Array.isArray(part.metadata?.memorySavedPaths))))
}

function recapRevertKey(revert: Session["revert"]) {
  // Session metadata events rebuild objects. Only visible-history boundaries
  // invalidate a recap; ID lists are sets in visibleSessionMessages.
  return revert && JSON.stringify([
    revert.messageID, revert.partID, revert.boundary ?? "before",
    revert.messageIDs && [...new Set(revert.messageIDs)].sort(),
    revert.partIDs && [...new Set(revert.partIDs)].sort(),
  ])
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
