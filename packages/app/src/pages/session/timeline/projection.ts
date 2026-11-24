import { Binary } from "@stodex-ai/core/util/binary"
import type { AssistantMessage, Message, Part, SessionStatus, UserMessage } from "@stodex-ai/sdk/v2"
import { createMemo, mapArray, type Accessor } from "solid-js"
import { reuseTimelineRows } from "./row-reconciliation"
import { Timeline, TimelineRow } from "./rows"
import { webReplyFinished } from "./web-process-rows"
import { webAgentNotification, webTaskNotification } from "@/utils/web-task-notification"
import { same } from "@/utils/same"

export { reuseTimelineRows } from "./row-reconciliation"

const emptyAssistantMessages: AssistantMessage[] = []

export function createTimelineProjection(input: {
  messages: Accessor<Message[]>
  userMessages: Accessor<UserMessage[]>
  parts: (messageID: string) => Part[]
  status: Accessor<SessionStatus>
  showReasoningSummaries: Accessor<boolean>
  savedRecap?: (messageID: string) => string | undefined
  groupProcess?: Accessor<boolean>
  compacting?: Accessor<boolean>
  canvasItems?: Accessor<readonly { id: string; at: number }[]>
}) {
  const messageByID = createMemo(() => new Map(input.messages().map((message) => [message.id, message] as const)))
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
  const messageRowMemos = createMemo(
    mapArray(input.userMessages, (userMessage, indexAccessor) => {
      const replies = createMemo(
        () => assistantMessagesByParent().get(userMessage.id) ?? emptyAssistantMessages,
        undefined,
        { equals: same },
      )
      const active = createMemo(() => activeMessageID() === userMessage.id)
      return createMemo((previous: TimelineRow.TimelineRow[] | undefined) => {
        const rows = Timeline.constructMessageRows(
          userMessage,
          input.parts,
          replies(),
          indexAccessor(),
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
  const continuedWebTurns = createMemo(
    () =>
      new Set(
        input.groupProcess?.()
          ? input
              .userMessages()
              .slice(0, -1)
              .filter((current, index) => {
                const next = input.userMessages()[index + 1]
                const notice = webTaskNotification(next, input.parts(next.id))
                return notice && (webAgentNotification(next.id, notice) ||
                  assistantMessagesByParent().get(current.id)?.at(-1)?.finish === "tool-calls")
              })
              .map((message) => message.id)
          : [],
      ),
  )
  const webTurnTail = createMemo(() => {
    const tails = new Map<string, string>()
    let owner: string | undefined
    const users = input.userMessages()
    for (const [index, user] of users.entries()) {
      if (index === 0 || !continuedWebTurns().has(users[index - 1].id)) owner = user.id
      if (owner) tails.set(owner, user.id)
    }
    return tails
  })
  const rows = createMemo((previous: TimelineRow.TimelineRow[] | undefined) => {
    const items = input.canvasItems?.()
    const groupRows = (memo: () => TimelineRow.TimelineRow[]) =>
      memo().filter((row) => row._tag !== "Footer" || !continuedWebTurns().has(row.userMessageID))
    if (!items?.length) return reuseTimelineRows(previous, messageRowMemos().flatMap(groupRows))
    const users = input.userMessages()
    const byTurn = new Map<string, TimelineRow.CanvasWorkflow[]>()
    for (const item of items) {
      const userMessageID = (users.findLast((user) => user.time.created <= item.at) ?? users[0])?.id ?? ""
      const group = byTurn.get(userMessageID) ?? []
      group.push(new TimelineRow.CanvasWorkflow({ userMessageID, itemID: item.id }))
      byTurn.set(userMessageID, group)
    }
    const next = messageRowMemos().flatMap((memo, index) => {
      const group = groupRows(memo)
      const cards = byTurn.get(users[index].id)
      if (!cards) return group
      const footer = group.findIndex((row) => row._tag === "DiffSummary" || row._tag === "Error" || row._tag === "Footer")
      group.splice(footer < 0 ? group.length : footer, 0, ...cards)
      return group
    })
    next.push(...(byTurn.get("") ?? []))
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
    continuedWebTurns,
    webTurnTail,
    activeMessageID,
    assistantMessagesByParent,
    lastAssistantGroupKey,
    lastProcessKey,
    messageByID,
    messageRowIndex,
    messageLastRowIndex,
    rowByKey,
    rows,
  }
}
