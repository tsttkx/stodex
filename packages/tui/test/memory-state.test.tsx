import { expect, test } from "bun:test"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import React from "react"
import { TuiConfig } from "../src-ink/config"
import { AppStateProvider, useAppActions, useAppState } from "../src-ink/state"
import type { TuiInput } from "../src-ink/types"

test("memory panel cache follows CCB refresh, settings, and compaction invalidation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "stodex-memory-state-"))
  const config = path.join(root, "config")
  const project = path.join(root, "project")
  const autoMemory = path.join(root, "auto-memory")
  const entrypoint = path.join(autoMemory, "MEMORY.md")
  await Promise.all([mkdir(config), mkdir(project), mkdir(autoMemory)])
  await writeFile(entrypoint, "first")

  let actions: ReturnType<typeof useAppActions> | undefined
  let loading = true
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}

  function Probe() {
    actions = useAppActions()
    loading = useAppState((state) => state.loading)
    return null
  }

  const input: TuiInput = {
    url: "http://stodex.test",
    directory: project,
    args: {},
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      if (url.pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (url.pathname === "/agent" || url.pathname === "/session" || url.pathname === "/permission") {
        return Response.json([])
      }
      if (url.pathname === "/question" || url.pathname === "/command") return Response.json([])
      if (url.pathname === "/skill") return Response.json([])
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      if (url.pathname === "/path") {
        return Response.json({
          home: root,
          state: path.join(root, "state"),
          config,
          worktree: project,
          directory: project,
        })
      }
      if (url.pathname === "/project/current") {
        return Response.json({ id: "project", worktree: project, vcs: "git", time: { created: 1, updated: 1 } })
      }
      if (url.pathname === "/global/config") return Response.json({ autoMemoryDirectory: autoMemory })
      if (url.pathname === "/config") return Response.json({})
      return Response.json({})
    },
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <AppStateProvider input={input}>
        <Probe />
      </AppStateProvider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )

  try {
    await waitFor(() => !loading && subscribed && actions !== undefined)
    const current = actions!

    expect(memoryContent(await current.getMemoryPanelData())).toBe("first")
    await writeFile(entrypoint, "second")
    expect(memoryContent(await current.getMemoryPanelData())).toBe("first")
    expect(memoryContent(await current.refreshMemoryPanelData())).toBe("second")

    await writeFile(entrypoint, "third")
    await current.updateMemorySettings({ autoDreamEnabled: false })
    expect(memoryContent(await current.getMemoryPanelData())).toBe("third")

    await writeFile(entrypoint, "fourth")
    expect(memoryContent(await current.getMemoryPanelData())).toBe("third")
    emit({
      directory: project,
      payload: {
        id: "event-compaction",
        type: "message.part.updated",
        properties: {
          sessionID: "session",
          time: Date.now(),
          part: {
            id: "part-compaction",
            sessionID: "session",
            messageID: "message",
            type: "compaction",
            auto: true,
          },
        },
      },
    })
    expect(memoryContent(await current.getMemoryPanelData())).toBe("fourth")

    const userMemory = path.join(config, "STODEX.md")
    await writeFile(userMemory, "")
    expect((await current.getMemoryPanelData()).files.find((file) => file.path === userMemory)?.exists).toBe(false)
    const context = await current.getContextData({})
    expect(context.memoryFiles.find((file) => file.path === userMemory)?.tokens).toBe(0)
    expect((await current.getMemoryPanelData()).files.find((file) => file.path === userMemory)?.exists).toBe(true)
  } finally {
    instance.unmount()
    instance.cleanup()
    await rm(root, { recursive: true, force: true })
  }
})

function memoryContent(data: Awaited<ReturnType<ReturnType<typeof useAppActions>["getMemoryPanelData"]>>) {
  return data.files.find((file) => file.type === "AutoMem")?.content
}

async function waitFor(check: () => boolean) {
  for (let waited = 0; waited < 4000; waited += 50) {
    if (check()) return
    await Bun.sleep(50)
  }
  throw new Error("Timed out waiting for the app state")
}
