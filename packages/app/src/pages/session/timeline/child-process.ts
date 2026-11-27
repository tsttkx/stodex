import type { AssistantMessage, Message, Part } from "@stodex-ai/sdk/v2"
import { partTextKey, readPartText } from "@stodex-ai/session-ui/message-part-text"
import { Timeline, TimelineRow } from "./rows"
import { webProcessRows } from "./web-process-rows"

// The side panel mounts messages separately. Index the main timeline's disclosure
// at its first part so a single group can span several assistant messages.
export function childProcessGroups(messages: Message[], parts: (message: Message) => Part[], deltas: Record<string, string>) {
  const owners = new Map(messages.map(message => [message.id, message]))
  const entries = new Map<string, Part>()
  const anchors = new Map<string, TimelineRow.Process>()
  const latest = new Map<string, TimelineRow.Process>()
  const batches: AssistantMessage[][] = []
  let batch: AssistantMessage[] | undefined
  for (const message of messages) {
    if (message.role === "user") {
      batch = undefined
      continue
    }
    if (batch?.[0].parentID !== message.parentID) {
      batch = []
      batches.push(batch)
    }
    batch!.push(message)
  }
  for (const replies of batches) {
    const parentID = replies[0].parentID
    const parent = owners.get(parentID)
    const content = Timeline.assistantContentRows(parentID, replies, id =>
      parts(owners.get(id)!).filter(part => part.type !== "text" || !part.ignored).map(part => {
        if ((part.type === "text" || part.type === "reasoning") && !part.text.trim()) {
          const text = readPartText(deltas, part)
          if (text) return { ...part, text }
        }
        return part
      }), true, true, !!parent && parts(parent).some(part => part.type === "compaction"))
    for (const { part } of content.refs) entries.set(partTextKey(part), part)
    for (const row of webProcessRows(content.rows, content.refs, content.imageReads)) {
      if (row._tag !== "Process") {
        latest.delete(parentID)
        continue
      }
      const group = row.groups[0]
      const first = group.type === "context" ? group.refs[0] : group.ref
      anchors.set(partTextKey({ messageID: first.messageID, id: first.partID }), row)
      latest.set(parentID, row)
    }
  }
  return { owners, entries, anchors, latest }
}
