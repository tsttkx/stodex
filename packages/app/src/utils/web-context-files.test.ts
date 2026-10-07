import { fetch } from "bun"
import { describe, expect, test } from "bun:test"
import { createStodexClient, type Part, type Session, type SessionMessage } from "@stodex-ai/sdk/v2/client"
import { loadWebContextFiles, webContextFiles } from "./web-context-files"

const NativeResponse = (await fetch("data:,")).constructor as typeof Response

const tool = (name: string, input: Record<string, unknown>): Part => ({
  id: "prt_file",
  messageID: "msg_files",
  sessionID: "ses_files",
  type: "tool",
  callID: "call_files",
  tool: name,
  state: { status: "completed", input, title: name, output: "", metadata: {}, time: { start: 1, end: 2 } },
})

for (const nativeFirst of [true, false]) {
  test(`Files prefers native filenames across pages when the native duplicate arrives ${nativeFirst ? "first" : "last"}`, async () => {
    const session: Session = {
      id: "ses_files",
      slug: "files",
      projectID: "project",
      directory: "/project",
      title: "Files",
      version: "1",
      time: { created: 1, updated: 1 },
    }
    const native: SessionMessage = {
      id: "msg_files",
      type: "assistant",
      agent: "general",
      model: { providerID: "test", id: "test" },
      time: { created: 2, completed: 3 },
      finish: "stop",
      content: [
        {
          id: "native_read",
          type: "tool",
          name: "read",
          time: { created: 2, completed: 3 },
          state: { status: "completed", input: { path: "new.ts" }, content: [], structured: {} },
        },
      ],
    }
    const user: SessionMessage = { id: "msg_user", type: "user", text: "Read file", time: { created: 1 } }
    const paths: string[] = []
    const host = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const headers = {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "*",
          "access-control-expose-headers": "x-next-cursor",
        }
        if (request.method === "OPTIONS") return NativeResponse.json(null, { headers })
        const url = new URL(request.url)
        paths.push(`${url.pathname}${url.search}`)
        if (url.pathname === "/session/ses_files") return NativeResponse.json(session, { headers })
        if (url.pathname === "/session/ses_files/message") {
          const older = url.searchParams.has("before")
          return NativeResponse.json(
            nativeFirst && !older
              ? []
              : [
                  {
                    info: {
                      id: "msg_files",
                      sessionID: session.id,
                      role: "user",
                      time: { created: 2 },
                      agent: "general",
                      model: { providerID: "test", modelID: "test" },
                    },
                    parts: [{ ...attachment("file:/project/old.ts"), filename: "old.ts" }],
                  },
                ],
            { headers: { ...headers, ...(nativeFirst && !older ? { "x-next-cursor": "legacy-older" } : {}) } },
          )
        }
        if (nativeFirst || url.searchParams.has("cursor"))
          return NativeResponse.json({ data: [native, user], cursor: {} }, { headers })
        return NativeResponse.json(
          {
            data: Array.from(
              { length: 200 },
              (_, index): SessionMessage => ({
                type: "user",
                id: `msg_filler_${index}`,
                text: "Filler",
                time: { created: 1000 + index },
              }),
            ),
            cursor: { next: "native-older" },
          },
          { headers },
        )
      },
    })
    try {
      const client = createStodexClient({ baseUrl: host.url.href })
      expect(await loadWebContextFiles(client, session.id, new AbortController().signal)).toEqual(["new.ts"])
      expect(paths.some((path) => path.includes(nativeFirst ? "before=legacy-older" : "cursor=native-older"))).toBe(
        true,
      )
    } finally {
      host.stop(true)
    }
  })
}
const attachment = (url: string, filename?: string): Part => ({
  id: "prt_attachment",
  messageID: "msg_files",
  sessionID: "ses_files",
  type: "file",
  mime: "text/plain",
  url,
  ...(filename ? { filename } : {}),
})

describe("Web /files inventory matches the CLI sources", () => {
  test("collects attachment and tool aliases, deduplicates and excludes shell and patch input", () => {
    expect(
      webContextFiles(
        [
          tool("read", { filePath: "src/read.ts" }),
          tool("Read", { path: "src/read.ts" }),
          tool("NOTEBOOK_EDIT", { notebook_path: "analysis.ipynb" }),
          tool("edit", { file_path: "src/edited.ts" }),
          attachment("file:/project/attached.txt"),
          attachment("https://example.test/file", "named.txt"),
          attachment("https://example.test/ignored"),
          tool("bash", { path: "not-in-context.ts" }),
          tool("apply_patch", { path: "not-a-CLI-files-source.ts" }),
        ],
        "/project",
      ),
    ).toEqual(["analysis.ipynb", "attached.txt", "named.txt", "src/edited.ts", "src/read.ts"])
  })
  test("uses server directory path semantics for Windows and POSIX absolute paths", () => {
    expect(
      webContextFiles(
        [
          tool("read", { path: "c:\\Project\\src\\..\\demo.ts" }),
          tool("write", { filePath: "D:\\other\\result.ts" }),
          tool("edit", { path: "C:\\shared\\util.ts" }),
        ],
        "C:\\Project",
      ),
    ).toEqual(["..\\shared\\util.ts", "D:\\other\\result.ts", "demo.ts"].sort((a, b) => a.localeCompare(b)))
    expect(
      webContextFiles(
        [tool("read", { path: "/project/src/../demo.ts" }), tool("read", { path: "/shared/util.ts" })],
        "/project",
      ),
    ).toEqual(["../shared/util.ts", "demo.ts"])
    expect(
      webContextFiles([tool("read", { path: "\\\\server\\share\\project\\a.ts" })], "\\\\server\\share\\project"),
    ).toEqual(["a.ts"])
  })
  test("an empty transcript is empty and relative filenames are not rewritten", () => {
    expect(webContextFiles([], "/project")).toEqual([])
    expect(webContextFiles([tool("read", { path: "./src/file.ts" })], "/project")).toEqual(["./src/file.ts"])
  })
  test("file URLs decode spaces, drive letters and UNC hosts without duplicating tool paths", () => {
    expect(
      webContextFiles(
        [attachment("file:///C:/Project/space%20name.ts"), tool("read", { path: "C:\\Project\\space name.ts" })],
        "C:\\Project",
      ),
    ).toEqual(["space name.ts"])
    expect(
      webContextFiles([attachment("file://server/share/project/note%20one.md")], "\\\\server\\share\\project"),
    ).toEqual(["note one.md"])
    expect(
      webContextFiles(
        [attachment("file:///project/space%20name.ts"), tool("read", { path: "/project/space name.ts" })],
        "/project",
      ),
    ).toEqual(["space name.ts"])
  })
})
