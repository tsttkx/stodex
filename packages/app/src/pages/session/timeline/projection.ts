import { Binary } from "@stodex-ai/core/util/binary"
import type { AssistantMessage, Message, Part, SessionStatus, UserMessage } from "@stodex-ai/sdk/v2"
import { createMemo, mapArray, type Accessor } from "solid-js"
import { reuseTimelineRows } from "./row-reconciliation"
import { Timeline, TimelineRow } from "./rows"
import { webReplyFinished } from "./web-process-rows"
import { webTurnSummaryRows } from "./web-turn-summary"
import { webTaskNotification } from "@/utils/web-task-notification"
import { same } from "@/utils/same"

export { reuseTimelineRows } from "./row-reconciliation"

const emptyAssistantMessages: AssistantMessage[] = []

export function createTimelineProjection(input: {
  messages: Accessor<Message[]>
  userMessages: Accessor<UserMessage[]>
  steers?: Accessor<readonly { message: UserMessage; parts: Part[]; sent: boolean }[]>
  parts: (messageID: string) => Part[]
  status: Accessor<SessionStatus>
  showReasoningSummaries: Accessor<boolean>
  savedRecap?: (messageID: string) => string | undefined
  directory?: Accessor<string>
  groupProcess?: Accessor<boolean>
  compacting?: Accessor<boolean>
  canvasItems?: Accessor<readonly { id: string; at: number }[]>
}) {
  const messageByID = createMemo(() => new Map(input.messages().map((message) => [message.id, message] as const)))
  const steers = createMemo(() => new Map((input.steers?.() ?? [])
    .filter(item => !messageByID().has(item.message.id))
    .map(item => [item.message.id, item] as const)))
  const lastSteer = createMemo(() => Array.from(steers().keys()).at(-1))
  const assistantMessagesByParent = createMemo(() => {
    const result = new Map<string, AssistantMessage[]>()
    input.messages().forEach((message) => {
      if (message.role !== "assistant") return
      const messages = result.get(message.parentID)
      if (messages) {
        messages.push(message)
        return
      }
      result.set(message.parentID, [message])
    })
    // The synchronization store is ID-sorted for binary lookup. Workflow
    // notification IDs contain hashes, so that order is not chronological.
    result.forEach((messages) =>
      messages.sort((left, right) => left.time.created - right.time.created || left.id.localeCompare(right.id)),
    )
    return result
  })
  const activeMessageID = createMemo(() => {
    // A stopped/command assistant can lack a completion timestamp permanently.
    // Web activity belongs to the latest visible user turn, not an unfinished
    // assistant found by searching back through historical turns.
    if (input.groupProcess?.()) {
      const status = input.status().type
      const id = input.userMessages().at(-1)?.id
      if (!id || status === "idle") return
      // The final assistant event and the following idle event arrive separately.
      if (status === "busy" && webReplyFinished(assistantMessagesByParent().get(id)?.at(-1))) return
      return id
    }
    const parentID = input
      .messages()
      .findLast(
        (message): message is AssistantMessage =>
          message.role === "assistant" && typeof message.time.completed !== "number",
      )?.parentID
    if (parentID) {
      const messages = input.messages()
      const result = Binary.search(messages, parentID, (message) => message.id)
      const message = result.found ? messages[result.index] : messages.find((item) => item.id === parentID)
      if (message?.role === "user") return message.id
    }

    if (input.status().type === "idle") return
    return input.messages().findLast((message) => message.role === "user")?.id
  })
  // Lay out the change summary and waiting row at insertion, not when the
  // server catches up. Running tools still belong to the actual active turn.
  const activeRowID = createMemo(() => lastSteer() ?? activeMessageID())
  const messageRowMemos = createMemo(
    mapArray(input.userMessages, (userMessage, indexAccessor) => {
      // Prepending a history page changes every index, but only the former
      // first turn gains a gap. Keep the other turn projections intact.
      const hasPrevious = createMemo(() => indexAccessor() > 0)
      const replies = createMemo(
        () => assistantMessagesByParent().get(userMessage.id) ?? emptyAssistantMessages,
        undefined,
        { equals: same },
      )
      const active = createMemo(() => activeRowID() === userMessage.id)
      return createMemo((previous: TimelineRow.TimelineRow[] | undefined) => {
        const rows = Timeline.constructMessageRows(
          userMessage,
          input.parts,
          replies(),
          hasPrevious(),
          input.showReasoningSummaries(),
          active() ? input.status().type : "idle",
          active(),
          input.groupProcess?.(),
        )
        // Manual compaction can start while the provider is idle. Give it the
        // same measured, virtualized row as thinking, without changing run status.
        if (input.compacting?.() && userMessage.id === input.userMessages().at(-1)?.id &&
          !rows.some(row => row._tag === "Thinking")) {
          const footer = rows.findIndex(row => row._tag === "DiffSummary" || row._tag === "Error" || row._tag === "Footer")
          rows.splice(footer < 0 ? rows.length : footer, 0, new TimelineRow.Thinking({ userMessageID: userMessage.id }))
        }
        if (input.savedRecap) {
          for (const message of [userMessage, ...replies()]) {
            const text = input.savedRecap(message.id)
            if (text) rows.push(new TimelineRow.Recap({ userMessageID: userMessage.id, messageID: message.id, text }))
          }
        }
        return reuseTimelineRows(previous, rows)
      })
    }),
  )
  const notifications = createMemo(() => new Set(input.groupProcess?.()
    ? input.userMessages().filter(user => webTaskNotification(user, input.parts(user.id))).map(user => user.id)
    : []))
  const lastHumanID = createMemo(() => lastSteer() ?? input.userMessages().findLast(user => !notifications().has(user.id))?.id)
  const webTurnTail = createMemo(() => {
    const tails = new Map<string, string>()
    const users = input.userMessages()
    let tail: string | undefined
    for (let index = users.length - 1; index >= 0; index--) {
      const id = users[index].id
      if (!tail || !notifications().has(users[index + 1]?.id)) tail = id
      tails.set(id, tail)
    }
    return tails
  })
  const rows = createMemo((previous: TimelineRow.TimelineRow[] | undefined) => {
    const items = input.canvasItems?.()
    const users = input.userMessages()
    const byTurn = new Map<string, TimelineRow.CanvasWorkflow[]>()
    for (const item of items ?? []) {
      const userMessageID = (users.findLast((user) => user.time.created <= item.at) ?? users[0])?.id ?? ""
      // An automatic notification can own the final reply to the same human turn.
      // Keep the card below that reply during both streaming and history hydration.
      const tail = webTurnTail().get(userMessageID) ?? userMessageID
      const group = byTurn.get(tail) ?? []
      group.push(new TimelineRow.CanvasWorkflow({ userMessageID, itemID: item.id }))
      byTurn.set(tail, group)
    }
    const chunks = messageRowMemos().map((memo, index) => {
      const group = memo()
      const cards = byTurn.get(users[index].id)
      if (!cards) return group
      const footer = group.findIndex((row) =>
        row._tag === "Thinking" || row._tag === "Retry" || row._tag === "DiffSummary" ||
        row._tag === "Error" || row._tag === "Footer",
      )
      const indexOfCards = footer < 0 ? group.length : footer
      return [...group.slice(0, indexOfCards), ...cards, ...group.slice(indexOfCards)]
    })
    const next = input.groupProcess?.()
      ? webTurnSummaryRows(chunks.map((rows, index) => ({
          id: users[index].id, notification: notifications().has(users[index].id), rows,
        })), input.status().type === "idle" ? undefined : activeRowID(), input.directory?.() ?? "")
      : chunks.flat()
    next.push(...(byTurn.get("") ?? []))
    for (const item of steers().values()) {
      const waiting = item.message.id === lastSteer() && input.status().type === "busy"
      next.push(...Timeline.constructMessageRows(
        item.message, () => item.parts, [], next.length > 0, false, waiting ? "busy" : "idle", waiting, input.groupProcess?.(),
      ))
    }
    return reuseTimelineRows(previous, next)
  })
  const rowByKey = createMemo(() => new Map(rows().map((row) => [TimelineRow.key(row), row] as const)))
  const messageRowIndex = createMemo(() => {
    const result = new Map<string, number>()
    rows().forEach((row, index) => {
      if (!("userMessageID" in row) || result.has(row.userMessageID)) return
      result.set(row.userMessageID, index)
    })
    return result
  })
  const messageLastRowIndex = createMemo(() => {
    const result = new Map<string, number>()
    rows().forEach((row, index) => {
      if ("userMessageID" in row) result.set(row.userMessageID, index)
    })
    return result
  })
  const lastAssistantGroupKey = createMemo(() => {
    const result = new Map<string, string>()
    rows().forEach((row) => {
      if (row._tag === "AssistantPart") result.set(row.userMessageID, row.group.key)
      if (row._tag === "Process") result.set(row.userMessageID, row.groups.at(-1)!.key)
    })
    return result
  })
  const lastProcessKey = createMemo(() => {
    const result = new Map<string, string>()
    rows().forEach((row) => {
      if (row._tag === "Process") result.set(row.userMessageID, TimelineRow.key(row))
      if (row._tag === "AssistantPart" || row._tag === "TurnDivider" || row._tag === "Thinking")
        result.delete(row.userMessageID)
    })
    return result
  })

  return {
    webTurnTail,
    activeMessageID,
    assistantMessagesByParent,
    lastHumanID,
    lastAssistantGroupKey,
    lastProcessKey,
    messageByID,
    steers,
    lastSteer,
    messageRowIndex,
    messageLastRowIndex,
    rowByKey,
    rows,
  }
}
