import { createMemo } from "solid-js"
import { useQuery } from "@tanstack/solid-query"
import type { Message, Part, Session, SnapshotFileDiff } from "@stodex-ai/sdk/v2"
import type { DirectorySDK } from "@/context/sdk"
import { webSessionDeliverables } from "@/utils/web-session-deliverables"
import { mergeWebDiffs, resolvedWebTurnDiffs, webTurnDiffs } from "./timeline/web-turn-diffs"

export function createWebSessionChanges(input: {
  sdk: () => DirectorySDK
  id: () => string | undefined
  info: () => Session | undefined
  enabled: () => boolean
  loadArchive: () => boolean
  messages: () => Message[]
  parts: (id: string) => Part[]
  snapshot: () => SnapshotFileDiff[]
}) {
  const archive = createWebSessionArchive({ ...input, enabled: input.loadArchive })
  const files = createMemo(() => {
    if (!input.enabled()) return []
    const snapshot = input.snapshot()
    if (snapshot.length) return snapshot
    const local = input.messages()
    const loaded = new Set(local.map((message) => message.id))
    const summarized = new Set(
      local.flatMap((message) => (message.role === "user" && message.summary?.diffs?.length ? [message.id] : [])),
    )
    return mergeWebDiffs([
      ...(archive.isSuccess ? archive.data.rows.filter((row) => !loaded.has(row.id)).flatMap((row) => row.files) : []),
      ...local.flatMap((message) =>
        message.role === "user"
          ? (message.summary?.diffs ?? [])
          : summarized.has(message.parentID)
            ? []
            : webTurnDiffs(input.parts(message.id)),
      ),
    ])
  })
  return { files, archive }
}

export function createWebSessionArchive(input: {
  sdk: () => DirectorySDK
  id: () => string | undefined
  info: () => Session | undefined
  enabled: () => boolean
}) {
  return useQuery(() => ({
    queryKey: [input.sdk().scope, input.sdk().directory, input.id(), "web-session-archive"],
    enabled: !!input.id() && input.enabled(),
    staleTime: 30000,
    retry: false,
    queryFn: async ({ signal }) => {
      const { client, directory } = input.sdk()
      const session = input.info()
      const sessionID = input.id()!
      const { adaptSessionMessages } = await import("@/context/session-v2-messages")
      const rows = []
      const sources: { url: string; mime: string; filename?: string }[] = []
      const outputs = new Map<string, ReturnType<typeof webSessionDeliverables>["files"][number]>()
      const tools = new Set<string>()
      const cursors = new Set<string>()
      let cursor: string | undefined
      do {
        const result = await client.v2.session.messages(
          { sessionID, limit: 100, ...(cursor ? { cursor } : { order: "desc" as const }) },
          { signal, throwOnError: true },
        )
        for (const msg of result.data.data) {
          if (msg.type === "user") {
            for (const file of msg.files ?? []) sources.push({ url: file.uri, filename: file.name, mime: file.mime })
          }
          if (msg.type !== "assistant") continue
          const content = msg.content.filter((part) =>
            part.type === "text"
              ? part.text.includes("](")
              : part.type === "tool" &&
                (["edit", "write", "apply_patch"].includes(part.name) || /^(web[_-]?search$|mcp__)/i.test(part.name)),
          )
          if (!content.length) continue
          const parts = adaptSessionMessages([{ ...msg, content }], session).flatMap((row) => row.parts)
          const deliverables = webSessionDeliverables(parts, directory)
          for (const file of deliverables.files) if (!outputs.has(file.path)) outputs.set(file.path, file)
          for (const tool of deliverables.tools) tools.add(tool)
          const files = await resolvedWebTurnDiffs(parts)
          if (files.length) rows.push({ id: msg.id, files })
        }
        cursor = result.data.cursor.next
        if (cursor && cursors.has(cursor)) throw new Error("Repeated session history cursor")
        if (cursor) cursors.add(cursor)
      } while (cursor)
      return { rows: rows.reverse(), sources, outputs: [...outputs.values()], tools: [...tools] }
    },
  }))
}
