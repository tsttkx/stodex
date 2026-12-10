export * as ComputerScreenshots from "./computer-screenshots"

import { Message, type ToolContent } from "@stodex-ai/llm"

export const OMITTED_SCREENSHOT = "[Earlier computer-control screenshot omitted; newer observations follow.]"

export const isComputerControlTool = (name: string) => /^(?:computer-control_|mcp__computer[-_]control__)/.test(name)

/** Bound model-only visual history without changing stored receipts or their text.
 * A fixed replacement preserves old request prefixes after a screenshot expires.
 */
export function retain(messages: ReadonlyArray<Message>) {
  const screenshots = messages.flatMap((message, messageIndex) =>
    message.content.flatMap((part, partIndex) => {
      // Provider changes can flatten tool results into historical user media.
      // Only tagged desktop observations participate; user attachments do not.
      if (part.type === "media")
        return part.metadata?.computerControlScreenshot === true && part.mediaType.startsWith("image/")
          ? [`${messageIndex}/${partIndex}`] : []
      if (part.type !== "tool-result" || !isComputerControlTool(part.name) || part.result.type !== "content") return []
      return part.result.value.flatMap((item: ToolContent, itemIndex: number) =>
        item.type === "file" && item.mime.startsWith("image/") ? [`${messageIndex}/${partIndex}/${itemIndex}`] : [],
      )
    }),
  )
  if (screenshots.length <= 3) return messages
  const omitted = new Set(screenshots.slice(0, -3))
  return messages.map((message, messageIndex) => {
    const content = message.content.map((part, partIndex) => {
      if (omitted.has(`${messageIndex}/${partIndex}`)) return { type: "text" as const, text: OMITTED_SCREENSHOT }
      if (part.type !== "tool-result" || part.result.type !== "content") return part
      const result = part.result
      const value: ToolContent[] = result.value.map((item: ToolContent, itemIndex: number) =>
        omitted.has(`${messageIndex}/${partIndex}/${itemIndex}`)
          ? { type: "text" as const, text: OMITTED_SCREENSHOT }
          : item,
      )
      if (value.every((item, index) => item === result.value[index])) return part
      return { ...part, result: { type: "content" as const, value } }
    })
    return content.every((part, index) => part === message.content[index]) ? message : Message.make({ ...message, content })
  })
}
