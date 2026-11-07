import { marked } from "marked"
import type { Part } from "@stodex-ai/sdk/v2"
import { localFileLink } from "./web-file-link"

export function webSessionDeliverables(parts: Part[], directory: string) {
  const files = new Map<string, { name: string; path: string; data?: string; mime?: string }>()
  const tools = new Set<string>()
  for (const part of parts) {
    if (part.type === "tool" && part.state.status === "completed") {
      if (/^web[_-]?search$/i.test(part.tool)) tools.add("websearch")
      const server = /^mcp__([^_].*?)__/.exec(part.tool)?.[1]
      if (server) tools.add(server)
    }
    if (part.type === "file" && part.filename && part.url.startsWith("data:") && part.url.includes(";base64,")) {
      const name = part.filename.replace(/^.*[\\/]/, "")
      const path = `__attachments__/${part.id}/${name}`
      files.set(path, { path, name, data: part.url, mime: part.mime })
    }
    if (part.type !== "text" || part.synthetic || !part.text.includes("](")) continue
    marked.walkTokens(marked.lexer(part.text), (token) => {
      if (token.type !== "link") return
      const path = localFileLink(token.href, directory)
      if (path) files.set(path, { path, name: path.split("/").at(-1)! })
    })
  }
  return { files: [...files.values()], tools: [...tools] }
}
