import { marked } from "marked"
import type { FileNode, Part } from "@stodex-ai/sdk/v2"
import { localFileLink, sourceFile } from "./web-file-link"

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
      files.delete(path)
      files.set(path, { path, name, data: part.url, mime: part.mime })
    }
    if (part.type !== "text" || part.synthetic || !part.text.includes("](")) continue
    marked.walkTokens(marked.lexer(part.text), (token) => {
      // Match the main message area's standalone file cards. Inline references,
      // source-code links, tables and code examples are project context.
      if (token.type !== "paragraph" && token.type !== "text") return
      if (
        !token.tokens?.length ||
        !token.tokens.every(
          (item) => item.type === "link" || (item.type === "text" && /^[\s·•、,，;；|｜/／]*$/.test(item.text)),
        )
      )
        return
      for (const link of token.tokens) {
        if (link.type !== "link" || link.tokens?.some((item) => item.type === "codespan" || item.type === "image"))
          continue
        const path = localFileLink(link.href, directory)
        if (!path || (sourceFile(path) && !/\.(json|svg|tex)$/i.test(path))) continue
        files.delete(path)
        files.set(path, { path, name: path.split("/").at(-1)! })
      }
    })
  }
  return { files: [...files.values()].reverse(), tools: [...tools] }
}

export async function availableWebSessionDeliverables(
  files: ReturnType<typeof webSessionDeliverables>["files"],
  directory: string,
  list: (path: string) => Promise<FileNode[]>,
) {
  const directories = new Map<string, Promise<FileNode[]>>()
  const windows = /^[a-z]:/i.test(directory)
  const available: boolean[] = []
  for (let offset = 0; offset < files.length; offset += 4)
    available.push(
      ...(await Promise.all(
        files.slice(offset, offset + 4).map(async (file) => {
          if (file.data) return true
          const segments = file.path.split("/")
          for (let index = 0; index < segments.length; index++) {
            const parent = segments.slice(0, index).join("/") || "."
            if (!directories.has(parent)) directories.set(parent, list(parent))
            const nodes = await directories.get(parent)!
            if (
              !nodes.some(
                (node) =>
                  node.type === (index === segments.length - 1 ? "file" : "directory") &&
                  (windows
                    ? node.name.toLowerCase() === segments[index]!.toLowerCase()
                    : node.name === segments[index]),
              )
            )
              return false
          }
          return true
        }),
      )),
    )
  return files.filter((_, index) => available[index])
}
