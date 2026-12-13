import type { SnapshotFileDiff } from "@stodex-ai/sdk/v2"
import type { PartGroup } from "@stodex-ai/session-ui/message-part"
import { Data } from "effect"
import { isDeepEqual } from "remeda"

export type SummaryDiff = SnapshotFileDiff & { file: string; edits?: SummaryDiff[]; pending?: boolean }

export namespace TimelineRow {
  export class TurnGap extends Data.TaggedClass("TurnGap")<{
    userMessageID: string
  }> {}
  export class CommentStrip extends Data.TaggedClass("CommentStrip")<{
    userMessageID: string
  }> {}
  export class UserMessage extends Data.TaggedClass("UserMessage")<{
    userMessageID: string
    anchor: boolean
  }> {}
  export class TurnDivider extends Data.TaggedClass("TurnDivider")<{
    userMessageID: string
    label: "compaction" | "interrupted"
  }> {}
  export class AssistantPart extends Data.TaggedClass("AssistantPart")<{
    userMessageID: string
    group: PartGroup
    previousAssistantPart: boolean
    memoryPaths?: string[]
  }> {}
  export class Thinking extends Data.TaggedClass("Thinking")<{
    userMessageID: string
    reasoningHeading?: string
  }> {}
  export class Process extends Data.TaggedClass("Process")<{
    userMessageID: string
    groups: PartGroup[]
    images?: boolean
    previousAssistantPart: boolean
  }> {}
  export class DiffSummary extends Data.TaggedClass("DiffSummary")<{
    userMessageID: string
    diffs: SummaryDiff[]
  }> {}
  export class Recap extends Data.TaggedClass("Recap")<{
    userMessageID: string
    messageID: string
    text: string
  }> {}
  export class Footer extends Data.TaggedClass("Footer")<{
    userMessageID: string
    messageID: string
    partID: string
    pending?: boolean
    afterChanges?: boolean
    memoryPaths?: string[]
  }> {}
  export class Error extends Data.TaggedClass("Error")<{
    userMessageID: string
    text: string
  }> {}
  export class Retry extends Data.TaggedClass("Retry")<{
    userMessageID: string
  }> {}
  export class CanvasWorkflow extends Data.TaggedClass("CanvasWorkflow")<{
    userMessageID: string
    itemID: string
  }> {}

  export type TimelineRow =
    | TurnGap
    | CommentStrip
    | UserMessage
    | TurnDivider
    | AssistantPart
    | Thinking
    | Process
    | DiffSummary
    | Recap
    | Footer
    | Error
    | Retry
    | CanvasWorkflow

  export const key = (row: TimelineRow) => {
    switch (row._tag) {
      case "TurnGap":
        return `turn-gap:${row.userMessageID}`
      case "CommentStrip":
        return `comment-strip:${row.userMessageID}`
      case "UserMessage":
        return `user-message:${row.userMessageID}`
      case "TurnDivider":
        return `turn-divider:${row.userMessageID}:${row.label}`
      case "AssistantPart":
        return `assistant-part:${row.userMessageID}:${row.group.key}`
      case "Thinking":
        return `thinking:${row.userMessageID}`
      case "Process":
        return `process:${row.userMessageID}:${row.groups[0].key}`
      case "DiffSummary":
        return `diff-summary:${row.userMessageID}`
      case "Recap":
        return `recap:${row.messageID}`
      case "Footer":
        return `footer:${row.userMessageID}`
      case "Error":
        return `error:${row.userMessageID}`
      case "Retry":
        return `retry:${row.userMessageID}`
      case "CanvasWorkflow":
        return `canvas-workflow:${row.itemID}`
    }
  }

  export function equals(a: TimelineRow, b: TimelineRow) {
    // A hash walk visits every character of an unchanged patch. Direct equality
    // can reuse identical strings and stop at the first changed field.
    return a === b || (a._tag === b._tag && isDeepEqual(a, b))
  }
}
