import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import { AppStateProvider, useAppActions, useAppState, type AppActions, type AppState } from "../src-ink/state"
import { TuiConfig } from "../src-ink/config"
import type { TuiInput } from "../src-ink/types"
import type { GlobalEvent, Session } from "@stodex-ai/sdk/v2"
import type { MessageBundle } from "../src-ink/state"
import { visibleSessionMessages } from "../src-ink/session-revert"

test.each([false, true])(
  "conversation-only rewind preserves the selected session and requests no file changes (explicit target: %s)",
  async (explicit) => {
    using harness = mount()
    await harness.ready()
    await harness.actions().rewindSession("msg_first", explicit ? "ses_other" : undefined)
    const id = explicit ? "ses_other" : "ses_rewind"
    expect(harness.writes).toEqual([
      { path: `/api/session/${id}/revert/stage`, body: { messageID: "msg_first", boundary: "before", files: false } },
    ])
    expect(harness.state().sessionID).toBe("ses_rewind")
    expect(harness.reads).toContain(`/session/${id}/message`)
    expect(harness.reads).toContain("/session")
    await waitFor(() => !!harness.state().sessions.find((session) => session.id === id)?.revert)
    expect(harness.visible(id)).toEqual([])
    expect(harness.state().messages[id]).toHaveLength(3)
  },
)

test("a refused conversation rewind reports failure and does not refresh into false success", async () => {
  using harness = mount(true)
  await harness.ready()
  const previous = harness.reads.length
  await expect(harness.actions().rewindSession("msg_first")).rejects.toBeDefined()
  expect(harness.writes).toHaveLength(1)
  expect(harness.reads.slice(previous)).not.toContain("/session/ses_rewind")
  expect(harness.state().sessionID).toBe("ses_rewind")
})

test("shared Web stage and clear events hide and restore CLI history without deleting its cache", async () => {
  using harness = mount()
  await harness.ready()
  await waitFor(() => harness.state().messages.ses_rewind?.length === 3)
  const cached = harness.state().messages.ses_rewind
  harness.emit({
    directory: "D:/rewind-project",
    payload: {
      type: "session.next.revert.staged",
      properties: {
        sessionID: "ses_rewind",
        timestamp: 2,
        revert: {
          messageID: "msg_first",
          boundary: "before",
          messageIDs: ["msg_first", "msg_answer", "msg_later"],
          restoreFiles: false,
        },
      },
    },
  })
  await waitFor(() => harness.visible().length === 0)
  expect(harness.state().messages.ses_rewind).toBe(cached)
  harness.emit({
    directory: "D:/rewind-project",
    payload: { type: "session.next.revert.cleared", properties: { sessionID: "ses_rewind", timestamp: 3 } },
  })
  await waitFor(() => harness.visible().length === 3)
  expect(harness.state().messages.ses_rewind).toBe(cached)
  expect(harness.writes).toEqual([])
})

test("committing a staged boundary cannot resurrect its deleted cached tail", async () => {
  using harness = mount()
  await harness.ready()
  await waitFor(() => harness.state().messages.ses_rewind?.length === 3)
  harness.emit({
    directory: "D:/rewind-project",
    payload: {
      type: "session.next.revert.staged",
      properties: {
        sessionID: "ses_rewind",
        timestamp: 2,
        revert: { messageID: "msg_later", boundary: "before", messageIDs: ["msg_later"] },
      },
    },
  })
  await waitFor(() => harness.visible().length === 2)
  harness.emit({
    directory: "D:/rewind-project",
    payload: {
      type: "session.next.revert.committed",
      properties: { sessionID: "ses_rewind", timestamp: 3, messageID: "msg_later" },
    },
  })
  await waitFor(() => harness.state().sessions.find((session) => session.id === "ses_rewind")?.revert === undefined)
  expect(harness.state().messages.ses_rewind.map((message) => message.info.id)).toEqual(["msg_first", "msg_answer"])
  expect(harness.visible().map((message) => message.info.id)).toEqual(["msg_first", "msg_answer"])
})

test.each(["revision-live", ""])(
  "Web continuation commits the matching CLI boundary without removing new prompt or notification (%s)",
  async (revision) => {
    using harness = mount()
    await harness.ready()
    await waitFor(() => harness.state().messages.ses_rewind?.length === 3)
    harness.emit({
      directory: "D:/rewind-project",
      payload: {
        type: "session.next.revert.staged",
        properties: {
          sessionID: "ses_rewind",
          timestamp: 5,
          revert: {
            messageID: "msg_later",
            boundary: "before",
            revision: revision || undefined,
            messageIDs: ["msg_later"],
          },
        },
      },
    })
    await waitFor(() => harness.visible().length === 2)
    for (const [index, id] of ["msg_new_prompt", "msg_internal_notification"].entries()) {
      harness.emit({
        directory: "D:/rewind-project",
        payload: {
          type: "message.updated",
          properties: { info: { ...history("ses_rewind")[0].info, id, time: { created: 6 + index } } },
        },
      })
    }
    await waitFor(() => harness.state().messages.ses_rewind.length === 5)
    harness.emit({
      directory: "D:/rewind-project",
      payload: {
        type: "session.next.prompted",
        properties: {
          sessionID: "ses_rewind",
          messageID: "msg_new_prompt",
          timestamp: 7,
          prompt: { text: "Continue after rewind" },
          delivery: "steer",
          revertRevision: revision,
        },
      },
    })
    await waitFor(() => harness.state().sessions.find((session) => session.id === "ses_rewind")?.revert === undefined)
    expect(harness.visible().map((message) => message.info.id)).toEqual([
      "msg_first",
      "msg_answer",
      "msg_new_prompt",
      "msg_internal_notification",
    ])
    expect(harness.state().messages.ses_rewind.some((message) => message.info.id === "msg_later")).toBe(false)
    expect(harness.writes).toEqual([])
  },
)

test.each([undefined, "outdated-revision"])(
  "an unrelated or stale Prompted event does not commit the current boundary (%s)",
  async (revision) => {
    using harness = mount()
    await harness.ready()
    await waitFor(() => harness.state().messages.ses_rewind?.length === 3)
    harness.emit({
      directory: "D:/rewind-project",
      payload: {
        type: "session.next.revert.staged",
        properties: {
          sessionID: "ses_rewind",
          timestamp: 5,
          revert: {
            messageID: "msg_later",
            boundary: "before",
            revision: "current-revision",
            messageIDs: ["msg_later"],
          },
        },
      },
    })
    await waitFor(() => harness.visible().length === 2)
    harness.emit({
      directory: "D:/rewind-project",
      payload: {
        type: "session.next.prompted",
        properties: {
          sessionID: "ses_rewind",
          messageID: "msg_notification",
          timestamp: 6,
          prompt: { text: "Internal update" },
          delivery: "steer",
          revertRevision: revision,
        },
      },
    })
    await waitFor(() => !!harness.state().liveActivity.ses_rewind)
    expect(harness.state().sessions.find((session) => session.id === "ses_rewind")?.revert?.revision).toBe(
      "current-revision",
    )
    expect(harness.state().messages.ses_rewind).toHaveLength(3)
    expect(harness.visible()).toHaveLength(2)
  },
)

test.each(["canonical", "old-empty", "different-scope"] as const)(
  "GET-projected legacy scope handles live continuation marker without losing new messages (%s)",
  async (marker) => {
    // The stored historical state contained only messageID; GET now projects this stable scope.
    const scope = '["msg_later",null,null,null]'
    const projected: NonNullable<Session["revert"]> = {
      messageID: "msg_later",
      boundary: "before",
      messageIDs: ["msg_later"],
      revision: scope,
    }
    using harness = mount(false, projected)
    await harness.ready()
    await waitFor(
      () => harness.state().sessions.find((session) => session.id === "ses_rewind")?.revert?.revision === scope,
    )
    expect(harness.visible().map((message) => message.info.id)).toEqual(["msg_first", "msg_answer"])
    expect(harness.state().messages.ses_rewind).toHaveLength(3)
    for (const [index, id] of ["msg_new_prompt", "msg_internal_notification"].entries()) {
      harness.emit({
        directory: "D:/rewind-project",
        payload: {
          type: "message.updated",
          properties: { info: { ...history("ses_rewind")[0].info, id, time: { created: 6 + index } } },
        },
      })
    }
    await waitFor(() => harness.state().messages.ses_rewind.length === 5)
    harness.emit({
      directory: "D:/rewind-project",
      payload: {
        type: "session.next.prompted",
        properties: {
          sessionID: "ses_rewind",
          messageID: "msg_new_prompt",
          timestamp: 8,
          prompt: { text: "Continue after the old rollback" },
          delivery: "steer",
          revertRevision: marker === "canonical" ? scope : marker === "old-empty" ? "" : '["msg_other",null,null,null]',
        },
      },
    })
    await waitFor(() => !!harness.state().liveActivity.ses_rewind)
    expect(harness.state().sessions.find((session) => session.id === "ses_rewind")?.revert).toEqual(
      marker === "canonical" ? undefined : projected,
    )
    expect(harness.state().messages.ses_rewind.some((message) => message.info.id === "msg_later")).toBe(
      marker !== "canonical",
    )
    expect(harness.visible().map((message) => message.info.id)).toEqual([
      "msg_first",
      "msg_answer",
      "msg_new_prompt",
      "msg_internal_notification",
    ])
    expect(harness.writes).toEqual([])
  },
)

test("legacy empty revision without frozen IDs preserves a continuation already projected into the CLI cache", async () => {
  using harness = mount()
  await harness.ready()
  await waitFor(() => harness.state().messages.ses_rewind?.length === 3)
  harness.emit({
    directory: "D:/rewind-project",
    payload: {
      type: "session.next.revert.staged",
      properties: { sessionID: "ses_rewind", timestamp: 5, revert: { messageID: "msg_later" } },
    },
  })
  await waitFor(() => harness.visible().length === 2)
  harness.emit({
    directory: "D:/rewind-project",
    payload: {
      type: "message.updated",
      properties: { info: { ...history("ses_rewind")[0].info, id: "msg_new_prompt", time: { created: 6 } } },
    },
  })
  await waitFor(() => harness.state().messages.ses_rewind.length === 4)
  harness.emit({
    directory: "D:/rewind-project",
    payload: {
      type: "session.next.prompted",
      properties: {
        sessionID: "ses_rewind",
        messageID: "msg_new_prompt",
        timestamp: 7,
        prompt: { text: "Continue after rewind" },
        delivery: "steer",
        revertRevision: "",
      },
    },
  })
  await waitFor(() => harness.state().sessions.find((session) => session.id === "ses_rewind")?.revert === undefined)
  expect(harness.visible().map((message) => message.info.id)).toEqual(["msg_first", "msg_answer", "msg_new_prompt"])
})

test.each([false, true])(
  "partial CLI presentation preserves the target prefix and complete restorable cache (frozen: %s)",
  (frozen) => {
    const messages = history("ses_rewind")
    messages[1].parts.push({
      id: "prt_cut",
      messageID: "msg_answer",
      sessionID: "ses_rewind",
      type: "text",
      text: "removed answer tail",
    })
    const revert = {
      messageID: "msg_answer",
      partID: "prt_cut",
      ...(frozen ? { messageIDs: ["msg_later"], partIDs: ["prt_cut"] } : {}),
    }
    expect(visibleSessionMessages(messages, revert).map((message) => message.parts.map((part) => part.id))).toEqual([
      ["prt_first"],
      ["prt_answer"],
    ])
    expect(messages).toHaveLength(3)
    expect(messages[1].parts).toHaveLength(2)
    expect(visibleSessionMessages(messages, undefined)).toBe(messages)
  },
)

function history(sessionID: string): MessageBundle[] {
  return [
    {
      info: {
        id: "msg_first",
        sessionID,
        role: "user",
        time: { created: 1 },
        agent: "general",
        model: { providerID: "test", modelID: "luna" },
      },
      parts: [{ id: "prt_first", sessionID, messageID: "msg_first", type: "text", text: "Original request" }],
    },
    {
      info: {
        id: "msg_answer",
        sessionID,
        role: "assistant",
        time: { created: 2, completed: 3 },
        parentID: "msg_first",
        modelID: "luna",
        providerID: "test",
        mode: "general",
        agent: "general",
        path: { cwd: "D:/rewind-project", root: "D:/rewind-project" },
        cost: 0,
        tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "stop",
      },
      parts: [{ id: "prt_answer", sessionID, messageID: "msg_answer", type: "text", text: "Original response" }],
    },
    {
      info: {
        id: "msg_later",
        sessionID,
        role: "user",
        time: { created: 4 },
        agent: "general",
        model: { providerID: "test", modelID: "luna" },
      },
      parts: [{ id: "prt_later", sessionID, messageID: "msg_later", type: "text", text: "Later request" }],
    },
  ]
}

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Rewind state did not reach the expected boundary")
    await Bun.sleep(5)
  }
}

function mount(reject = false, initialRevert?: Session["revert"]) {
  const reverted = new Map<string, Session["revert"]>()
  if (initialRevert) reverted.set("ses_rewind", initialRevert)
  const session = (id: string) => ({
    id,
    slug: id,
    projectID: "project",
    directory: "D:/rewind-project",
    title: "Rewind test",
    version: "1",
    agent: "general",
    time: { created: 1, updated: 1 },
    revert: reverted.get(id),
  })
  const writes: { path: string; body: unknown }[] = []
  const reads: string[] = []
  let actions: AppActions
  let state: AppState
  let handle = (_event: GlobalEvent) => {}
  let subscribed = false
  const input: TuiInput = {
    url: "http://stodex.test",
    directory: "D:/rewind-project",
    args: { sessionID: "ses_rewind" },
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: {
      subscribe: async (callback) => {
        handle = callback
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const path = new URL(value.url).pathname
      if (value.method !== "GET") {
        writes.push({ path, body: await value.json() })
        if (path.endsWith("/revert/stage")) {
          if (reject) return Response.json({ message: "History changed" }, { status: 409 })
          const value = {
            messageID: "msg_first",
            boundary: "before" as const,
            messageIDs: ["msg_first", "msg_answer", "msg_later"],
            restoreFiles: false,
          }
          reverted.set(path.split("/")[3], value)
          return Response.json({ data: value })
        }
        throw new Error(`Unexpected mutation ${path}`)
      }
      reads.push(path)
      if (path === "/config/providers") return Response.json({ providers: [], default: {} })
      if (path === "/agent")
        return Response.json([{ name: "general", mode: "all", hidden: false, permission: [], options: {} }])
      if (path === "/session") return Response.json([session("ses_rewind"), session("ses_other")])
      if (/^\/session\/[^/]+$/.test(path) && path !== "/session/status")
        return Response.json(session(path.split("/")[2]))
      if (path === "/session/status") return Response.json({})
      if (path === "/api/skill") return Response.json({ location: {}, data: [] })
      if (/^\/session\/[^/]+\/message$/.test(path)) return Response.json(history(path.split("/")[2]))
      if (/\/(message|todo|children)$/.test(path) || ["/permission", "/question", "/command"].includes(path))
        return Response.json([])
      return Response.json({})
    },
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  stdout.on("data", () => {})
  function Probe() {
    actions = useAppActions()
    state = useAppState((value) => value)
    return null
  }
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <AppStateProvider input={input}>
        <Probe />
      </AppStateProvider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )
  return {
    writes,
    reads,
    actions: () => actions,
    state: () => state,
    emit: (event: GlobalEvent) => handle(event),
    visible: (id = "ses_rewind") =>
      visibleSessionMessages(state.messages[id] ?? [], state.sessions.find((session) => session.id === id)?.revert),
    ready: async () => {
      const deadline = Date.now() + 3000
      while (state?.loading !== false) {
        if (Date.now() > deadline) throw new Error("Rewind action did not finish bootstrapping")
        await Bun.sleep(5)
      }
      await actions.loadSession("ses_rewind")
      await waitFor(() => subscribed && state.messages.ses_rewind?.length === 3)
      writes.length = 0
    },
    [Symbol.dispose]() {
      instance.unmount()
      instance.cleanup()
      stdout.destroy()
    },
  }
}
