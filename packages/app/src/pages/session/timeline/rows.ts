import { parseCommentNote, readCommentMetadata } from "@/utils/comment-note"
import { AssistantMessage, Part, SessionStatus, SnapshotFileDiff, UserMessage } from "@stodex-ai/sdk/v2"
import { groupParts, renderable, type PartGroup } from "@stodex-ai/session-ui/message-part"
import { TimelineRow, type SummaryDiff } from "./timeline-row"
import { isWebCompactionContext, isWebMemoryNotification, webProcessRows } from "./web-process-rows"
import { webAgentNotification, webAgentPart, webTaskNotification } from "@/utils/web-task-notification"
import { webTurnDiffs } from "./web-turn-diffs"
import { webAgentActivity, webAgentNotice } from "@/utils/web-activity"
import { webReadImages } from "./web-tool-files"

export { TimelineRow, type SummaryDiff } from "./timeline-row"

export type TimelineRowMap = {
  TurnGap: { userMessageID: string }
  CommentStrip: {
    userMessageID: string
  }
  UserMessage: {
    userMessageID: string
    anchor: boolean
  }
  TurnDivider: {
    userMessageID: string
    label: "compaction" | "interrupted"
  }
  AssistantPart: {
    userMessageID: string
    group: PartGroup
    previousAssistantPart: boolean
    memoryPaths?: string[]
  }
  Thinking: { userMessageID: string; reasoningHeading?: string }
  Process: { userMessageID: string; groups: PartGroup[]; images?: boolean; previousAssistantPart: boolean }
  Retry: { userMessageID: string }
  DiffSummary: { userMessageID: string; diffs: SummaryDiff[] }
  Recap: { userMessageID: string; messageID: string; text: string }
  Footer: { userMessageID: string; messageID: string; partID: string; pending?: boolean; memoryPaths?: string[] }
  Error: { userMessageID: string; text: string }
}

export namespace Timeline {
  export function constructMessageRows(
    userMessage: UserMessage,
    getMessageParts: (messageID: string) => Part[],
    assistantMessages: AssistantMessage[],
    previousUserMessage: boolean,
    showReasoning: boolean,
    status: SessionStatus["type"],
    isActive: boolean,
    groupProcess = false,
  ) {
    const rows: TimelineRow.TimelineRow[] = []

    const userParts = getMessageParts(userMessage.id)
    const comments = userParts.flatMap((p) => MessageComment.fromPart(p) ?? [])
    const compaction = userParts.some((p) => p.type === "compaction")
    const error = assistantMessages.find((m) => m.error && m.error.name !== "MessageAbortedError")?.error

    const content = assistantContentRows(userMessage.id, assistantMessages, getMessageParts, showReasoning, groupProcess, compaction)
    const assistantPartRefs = content.refs
    const notification = groupProcess ? webTaskNotification(userMessage, userParts) : undefined
    const agentNotice = webAgentNotification(userMessage.id, notification)
    if (previousUserMessage && !notification) rows.push(new TimelineRow.TurnGap({ userMessageID: userMessage.id }))

    if (comments.length > 0)
      rows.push(
        new TimelineRow.CommentStrip({
          userMessageID: userMessage.id,
        }),
      )

    if (!agentNotice || webAgentNotice(notification))
      rows.push(
        new TimelineRow.UserMessage({
          userMessageID: userMessage.id,
          anchor: comments.length === 0,
        }),
      )

    if (compaction) {
      rows.push(
        new TimelineRow.TurnDivider({
          userMessageID: userMessage.id,
          label: "compaction",
        }),
      )
    }

    rows.push(...content.rows)

    if (isActive && status === "busy" && (groupProcess || (!error && (!showReasoning || assistantPartRefs.length === 0)))) {
      const latest = groupProcess
        ? assistantMessages.reduce<AssistantMessage | undefined>(
            (previous, message) => (previous && previous.time.created > message.time.created ? previous : message),
            undefined,
          )
        : undefined
      const reasoning =
        latest && typeof latest.time.completed !== "number" && !latest.error
          ? getMessageParts(latest.id).reduce<Extract<Part, { type: "reasoning" }> | undefined>(
              (previous, part) =>
                part.type !== "reasoning" || typeof part.time.end === "number"
                  ? previous
                  : previous && previous.time.start > part.time.start
                    ? previous
                    : part,
              undefined,
            )
          : undefined
      // A busy turn may be executing tools or waiting for another provider step.
      // Completed reasoning belongs to the transcript, not its current activity label.
      const heading = groupProcess
        ? reasoning && currentReasoningHeading(reasoning.text)
        : assistantMessages
            .flatMap((message) => getMessageParts(message.id))
            .map((part) => (part.type === "reasoning" && part.text ? reasoningHeading(part.text) : undefined))
            .find((value): value is string => !!value)

      const tail = assistantPartRefs.at(-1)
      // Streamed answer text already indicates activity. A new provider step
      // with no visible parts still needs its own waiting indicator.
      const answering = latest && latest.time.completed === undefined && latest.id === tail?.messageID &&
        tail.part.type === "text" && !tail.part.synthetic
      if (!answering)
        rows.push(new TimelineRow.Thinking({ userMessageID: userMessage.id, reasoningHeading: heading }))
    }

    if (isActive && status === "retry") rows.push(new TimelineRow.Retry({ userMessageID: userMessage.id }))

    const seenFiles = new Set<string>()
    const diffs = (
      userMessage.summary?.diffs?.length ? userMessage.summary.diffs : (groupProcess ? webTurnDiffs(assistantPartRefs.map((ref) => ref.part), { showPending: true }) : [])
    )
      .reduceRight<SummaryDiff[]>((result, diff) => {
        if (!isSummaryDiff(diff)) return result
        if (seenFiles.has(diff.file)) return result
        seenFiles.add(diff.file)
        // Snapshot the fields here. A store update can change the same diff
        // object in place; the completed turn cache must see its new revision.
        result.push({ ...diff })
        return result
      }, [])
      .reverse()
    if (diffs.length > 0 && (status === "idle" || !isActive)) {
      rows.push(
        new TimelineRow.DiffSummary({
          userMessageID: userMessage.id,
          diffs,
        }),
      )
    }

    if (error) {
      const data = error.data?.message
      rows.push(
        new TimelineRow.Error({
          userMessageID: userMessage.id,
          text: unwrapErrorMessage(
            typeof data === "string" ? data : data === undefined || data === null ? "" : String(data),
          ),
        }),
      )
    }

    if (!groupProcess) return rows
    const answer = assistantPartRefs.findLast(
      ({ part }) => part.type === "text" && !!part.text.trim() && !isWebMemoryNotification(part),
    )
    // A provider turn may end with tools after its final text. The response
    // actions belong after the whole user turn, including its change summary.
    if (answer)
      rows.push(
        new TimelineRow.Footer({
          userMessageID: userMessage.id, messageID: answer.messageID, partID: answer.part.id,
          // Reveal actions in the same space the reply occupied while streaming.
          pending: isActive && status !== "idle",
        }),
      )
    return webProcessRows(rows, assistantPartRefs, content.imageReads)
  }

  export function assistantContentRows(
    userMessageID: string,
    assistantMessages: AssistantMessage[],
    getMessageParts: (messageID: string) => Part[],
    showReasoning: boolean,
    groupProcess: boolean,
    compaction: boolean,
  ) {
    const rows: (TimelineRow.AssistantPart | TimelineRow.TurnDivider)[] = []
    const interruptedMessageIndex = assistantMessages.findIndex((message) => message.error?.name === "MessageAbortedError")
    const assistantPartRefs = assistantMessages.flatMap((message, messageIndex) =>
      getMessageParts(message.id)
        .filter((part) => renderable(part, showReasoning))
        .filter(
          (part) => !groupProcess || ((!webAgentPart(part) || webAgentActivity(part)) && !isWebCompactionContext(part)),
        )
        .map((part) => ({ messageID: message.id, messageIndex, part })),
    )
    const imageReads = new Set(
      groupProcess ? assistantPartRefs.filter(({ part }) => webReadImages(part).length).map(({ part }) => part) : [],
    )
    const group = (refs: typeof assistantPartRefs) => groupParts(refs, (part) => imageReads.has(part))
    const assistantItems =
      interruptedMessageIndex !== -1 && !compaction
        ? [
            ...group(assistantPartRefs.filter((ref) => ref.messageIndex <= interruptedMessageIndex)).map(
              (group) => ({
                type: "part" as const,
                group,
              }),
            ),
            { type: "interrupted" as const },
            ...group(assistantPartRefs.filter((ref) => ref.messageIndex > interruptedMessageIndex)).map(
              (group) => ({
                type: "part" as const,
                group,
              }),
            ),
          ]
        : group(assistantPartRefs).map((group) => ({ type: "part" as const, group }))
    let assistantGroupIndex = 0
    assistantItems.forEach((item) => {
      if (item.type === "interrupted") {
        rows.push(
          new TimelineRow.TurnDivider({
            userMessageID,
            label: "interrupted",
          }),
        )
        return
      }

      rows.push(
        new TimelineRow.AssistantPart({
          userMessageID,
          group: item.group,
          previousAssistantPart: assistantGroupIndex > 0,
        }),
      )
      assistantGroupIndex += 1
    })

    return { rows, refs: assistantPartRefs, imageReads }
  }

  function isSummaryDiff(value: SnapshotFileDiff): value is SummaryDiff {
    return typeof value.file === "string"
  }

  export function currentReasoningHeading(text: string) {
    const title = reasoningHeading(text)
    if (title) return title
    const first = text.match(/[^\s][^\r\n]*/)?.[0]
    // A plain heading can contain file names and versions. Once a sentence
    // ends, keep the prose in the transcript instead of streaming it as a title.
    if (!first || /[。！？!?]|\.(?:\s|$)/.test(first)) return
    return cleanHeading(first) || undefined
  }

  export function reasoningHeading(text: string) {
    const markdown = text.replace(/\r\n?/g, "\n")
    const html = markdown.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i)
    if (html?.[1]) {
      const value = cleanHeading(html[1].replace(/<[^>]+>/g, " "))
      if (value) return value
    }

    const atx = markdown.match(/^\s{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/m)
    if (atx?.[1]) {
      const value = cleanHeading(atx[1])
      if (value) return value
    }

    const setext = markdown.match(/^([^\n]+)\n(?:=+|-+)\s*$/m)
    if (setext?.[1]) {
      const value = cleanHeading(setext[1])
      if (value) return value
    }

    const strong = markdown.match(/^\s*(?:\*\*|__)(.+?)(?:\*\*|__)\s*$/m)
    if (strong?.[1]) {
      const value = cleanHeading(strong[1])
      if (value) return value
    }
  }

  function cleanHeading(value: string) {
    return value
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[*_~]+/g, "")
      .trim()
  }

  export function unwrapErrorMessage(message: string) {
    const text = message.replace(/^Error:\s*/, "").trim()

    const parse = (value: string) => {
      try {
        return JSON.parse(value) as unknown
      } catch {
        return undefined
      }
    }

    const read = (value: string) => {
      const first = parse(value)
      if (typeof first !== "string") return first
      return parse(first.trim())
    }

    let json = read(text)

    if (json === undefined) {
      const start = text.indexOf("{")
      const end = text.lastIndexOf("}")
      if (start !== -1 && end > start) json = read(text.slice(start, end + 1))
    }

    if (!record(json)) return message

    const err = record(json.error) ? json.error : undefined
    if (err) {
      const type = typeof err.type === "string" ? err.type : undefined
      const msg = typeof err.message === "string" ? err.message : undefined
      if (type && msg) return `${type}: ${msg}`
      if (msg) return msg
      if (type) return type
      const code = typeof err.code === "string" ? err.code : undefined
      if (code) return code
    }

    const msg = typeof json.message === "string" ? json.message : undefined
    if (msg) return msg

    const reason = typeof json.error === "string" ? json.error : undefined
    if (reason) return reason

    return message
  }

  function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value)
  }
}

export namespace MessageComment {
  export type MessageComment = {
    path: string
    comment: string
    selection?: {
      startLine: number
      endLine: number
    }
  }

  export const fromPart = (part: Part): MessageComment | undefined => {
    if (part.type !== "text" || !part.synthetic) return
    const next = readCommentMetadata(part.metadata) ?? parseCommentNote(part.text)
    if (!next) return
    return {
      path: next.path,
      comment: next.comment,
      selection: next.selection
        ? {
            startLine: next.selection.startLine,
            endLine: next.selection.endLine,
          }
        : undefined,
    }
  }
}
