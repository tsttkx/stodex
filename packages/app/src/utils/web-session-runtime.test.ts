import { describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import {
  createStodexClient,
  type AgentPartInput,
  type FilePartInput,
  type TextPartInput,
} from "@stodex-ai/sdk/v2/client"
import { observeWebSessionInput, prepareWebPrompt, transferWebSessionInput, webPromptInput, webSessionRuntime } from "./web-session-runtime"
import type { ServerScope } from "./server-scope"
import { permissionModeSystemPrompt } from "./web-permission-prompts"
import { buildRequestParts } from "../components/prompt-input/build-request-parts"

type Request = { path: string; query: URLSearchParams; headers: Headers; body: Record<string, unknown> }

async function fixture(reply?: (request: Request) => Promise<Response | undefined> | Response | undefined) {
  const requests: Request[] = []
  const server = createServer(async (incoming, outgoing) => {
    outgoing.setHeader("access-control-allow-origin", "*")
    outgoing.setHeader("access-control-allow-headers", "*")
    if (incoming.method === "OPTIONS") {
      outgoing.writeHead(204).end()
      return
    }
    const chunks: Uint8Array[] = []
    for await (const chunk of incoming) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    const url = new URL(incoming.url ?? "/", "http://127.0.0.1")
    const request: Request = {
      path: url.pathname,
      query: url.searchParams,
      headers: new Headers(
        Object.fromEntries(
          Object.entries(incoming.headers).flatMap(([key, value]) =>
            value === undefined ? [] : [[key, Array.isArray(value) ? value.join(",") : value]],
          ),
        ),
      ),
      body: raw ? JSON.parse(raw) : {},
    }
    requests.push(request)
    const response =
      (await reply?.(request)) ?? Response.json(request.path.endsWith("/interrupt") ? { cancelled: [] } : {})
    const body = await response.text()
    if (outgoing.destroyed) return
    outgoing.writeHead(response.status, { "content-type": "application/json" }).end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("missing loopback address")
  const baseUrl = `http://127.0.0.1:${address.port}`
  const scope = `${baseUrl}-${crypto.randomUUID()}` as ServerScope
  const client = createStodexClient({ baseUrl, directory: "D:/project", throwOnError: true })
  return {
    client,
    scope,
    requests,
    runtime: webSessionRuntime(client, scope),
    reconnect: () => webSessionRuntime(createStodexClient({ baseUrl, directory: "D:/project" }), scope),
    [Symbol.dispose]() {
      server.closeAllConnections()
      server.close()
    },
  }
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 3_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Runtime did not reach the expected boundary")
    await Bun.sleep(5)
  }
}

const prompt = (id: string, modelID = "luna") => ({
  sessionID: "ses_cli_existing",
  id,
  agent: "general",
  model: { providerID: "test", modelID },
  variant: "high",
  prompt: { text: `Continue ${id}`, execution: { interactive: true } },
})

describe("Web V2 runtime", () => {
  test("new prompt admission is one request and never waits for host or runtime setup", async () => {
    using server = await fixture(request => request.path.endsWith("/submit") ? Response.json({ data: { id: request.body.id } }) : undefined)
    expect(await server.runtime.submit(prompt("msg_early"))).toBe(true)
    expect(server.requests.map(request => request.path)).toEqual(["/web/session/ses_cli_existing/submit"])
    expect(server.requests[0].body).toMatchObject({ id: "msg_early", model: { providerID: "test", id: "luna", variant: "high" }, agent: "general", delivery: "steer" })
    await server.runtime.interrupt("ses_cli_existing")
    expect(server.requests.at(-1)?.path).toBe("/web/session/ses_cli_existing/interrupt")
    expect(server.requests.at(-1)?.body).toEqual({ inputIDs: ["msg_early"] })
  })

  test("a promoted input still forwards stop while the browser is connecting", async () => {
    using server = await fixture(request => request.path.endsWith("/submit") ? Response.json({ data: { id: request.body.id } }) : undefined)
    await server.runtime.submit(prompt("msg_promoted"))
    observeWebSessionInput(server.scope, "ses_cli_existing", "msg_promoted", true)
    await server.runtime.interrupt("ses_cli_existing")
    expect(server.requests.at(-1)?.path).toBe("/web/session/ses_cli_existing/interrupt")
    expect(server.requests.at(-1)?.body).toEqual({ inputIDs: [] })
  })

  test("handoff transfers the saved input to the connected host for cancellation", async () => {
    using source = await fixture(request => request.path.endsWith("/submit") ? Response.json({ data: { id: request.body.id } }) : undefined)
    using target = await fixture()
    await source.runtime.submit(prompt("msg_transfer"))
    transferWebSessionInput(source.scope, target.scope, "ses_cli_existing", "msg_transfer")
    await target.runtime.interrupt("ses_cli_existing")
    expect(target.requests.at(-1)?.path).toBe("/web/session/ses_cli_existing/interrupt")
    expect(target.requests.at(-1)?.body).toEqual({ inputIDs: ["msg_transfer"] })
    expect(source.requests).toHaveLength(1)
  })

  test("only a missing submit endpoint allows the legacy submission path", async () => {
    for (const status of [404, 405, 409, 500]) {
      using server = await fixture(request => request.path.endsWith("/submit") ? Response.json({ message: "Unavailable" }, { status }) : undefined)
      const result = server.runtime.submit(prompt("msg_fallback"))
      if (status === 404 || status === 405) {
        expect(await result).toBeUndefined()
        await server.runtime.interrupt("ses_cli_existing")
        expect(server.requests.at(-1)?.path).toBe("/api/session/ses_cli_existing/interrupt")
      } else await expect(result).rejects.toBeDefined()
      expect(server.requests.some(request => request.path.endsWith("/prompt"))).toBe(false)
    }
  })

  test("stop while admission is pending cancels the exact saved ID before handoff", async () => {
    const gate = Promise.withResolvers<Response>()
    using server = await fixture(request => request.path.endsWith("/submit") ? gate.promise : undefined)
    const sending = server.runtime.submit(prompt("msg_cancel_early"))
    await until(() => server.requests.length === 1)
    const stopping = server.runtime.interrupt("ses_cli_existing")
    gate.resolve(Response.json({ data: { id: "msg_cancel_early" } }))
    expect(await sending).toBe(false)
    await stopping
    expect(server.requests.at(-1)?.body).toEqual({ inputIDs: ["msg_cancel_early"] })
    expect(server.runtime.stopped("ses_cli_existing")).toBe(1)
  })

  test("a delayed admission remains cancellable after an earlier stop timeout", async () => {
    const gate = Promise.withResolvers<Response>()
    using server = await fixture(request => request.path.endsWith("/submit") ? gate.promise : undefined)
    const sending = server.runtime.submit(prompt("msg_delayed_handoff"))
    await until(() => server.requests.length === 1)
    await expect(server.runtime.interrupt("ses_cli_existing")).rejects.toThrow("5 seconds")
    gate.resolve(Response.json({ data: { id: "msg_delayed_handoff" } }))
    expect(await sending).toBe(false)
    await server.runtime.interrupt("ses_cli_existing")
    expect(server.requests.at(-1)?.body).toEqual({ inputIDs: ["msg_delayed_handoff"] })
  }, 10_000)

  test("rewind confirms interruption and history before admitting the next prompt", async () => {
    const interrupted = Promise.withResolvers<Response>()
    const staged = Promise.withResolvers<Response>()
    using server = await fixture((request) =>
      request.path.endsWith("/interrupt")
        ? interrupted.promise
        : request.path.endsWith("/revert/stage")
          ? staged.promise
          : undefined,
    )
    const rewind = server.runtime.revert({ sessionID: "ses_cli_existing", messageID: "msg_z_first", files: false })
    const next = server.reconnect().prompt(prompt("msg_next"))
    await until(() => server.requests.some((request) => request.path.endsWith("/interrupt")))
    expect(server.requests.map((request) => request.path)).toEqual(["/api/session/ses_cli_existing/interrupt"])
    interrupted.resolve(Response.json({ cancelled: [] }))
    await until(() => server.requests.some((request) => request.path.endsWith("/revert/stage")))
    expect(server.requests.some((request) => request.path.endsWith("/prompt"))).toBe(false)
    const state = {
      messageID: "msg_z_first",
      boundary: "before" as const,
      messageIDs: ["msg_z_first", "msg_a_last"],
      restoreFiles: false,
      files: [],
    }
    staged.resolve(Response.json({ data: state }))
    expect(await rewind).toEqual(state)
    expect(await next).toBe(true)
    expect(server.requests.map((request) => request.path)).toEqual([
      "/api/session/ses_cli_existing/interrupt",
      "/api/session/ses_cli_existing/runtime/open",
      "/api/session/ses_cli_existing/revert/stage",
      "/api/session/ses_cli_existing/model",
      "/api/session/ses_cli_existing/agent",
      "/api/session/ses_cli_existing/prompt",
    ])
    expect(server.requests[2].body).toEqual({ messageID: "msg_z_first", boundary: "before", files: false })
    expect(decodeURIComponent(server.requests[2].headers.get("x-stodex-directory") ?? "")).toBe("D:/project")
    expect(server.requests.some((request) => request.path.endsWith("/revert/commit"))).toBe(false)
  })

  test("a staged rewind is isolated by server and Session and clear uses the shared undo boundary", async () => {
    const staged = Promise.withResolvers<Response>()
    using first = await fixture((request) => (request.path.endsWith("/revert/stage") ? staged.promise : undefined))
    using second = await fixture()
    const rewind = first.runtime.revert({ sessionID: "ses_cli_existing", messageID: "msg_old" })
    await until(() => first.requests.some((request) => request.path.endsWith("/revert/stage")))
    expect(await second.runtime.prompt(prompt("msg_other_server"))).toBe(true)
    expect(await first.runtime.prompt({ ...prompt("msg_other_session"), sessionID: "ses_other" })).toBe(true)
    expect(first.requests.some((request) => request.path === "/api/session/ses_cli_existing/prompt")).toBe(false)
    staged.resolve(
      Response.json({ data: { messageID: "msg_old", boundary: "before", messageIDs: ["msg_old"], files: [] } }),
    )
    await rewind
    await first.runtime.revert({ sessionID: "ses_cli_existing" })
    expect(first.requests.at(-1)?.path).toBe("/api/session/ses_cli_existing/revert/clear")
    expect(
      first.requests.filter((request) => request.path.endsWith("/revert/stage")).map((request) => request.body),
    ).toEqual([{ messageID: "msg_old", boundary: "before", files: true }])
    expect(second.requests.some((request) => request.path.includes("/revert/"))).toBe(false)
  })

  test("a refused interruption never changes history and a failed stage remains retryable", async () => {
    using refused = await fixture((request) =>
      request.path.endsWith("/interrupt") ? Response.json({ message: "Cannot stop" }, { status: 409 }) : undefined,
    )
    await expect(refused.runtime.revert({ sessionID: "ses_cli_existing", messageID: "msg_old" })).rejects.toBeDefined()
    expect(refused.requests.some((request) => request.path.includes("/revert/"))).toBe(false)
    const stages: string[] = []
    using server = await fixture((request) => {
      if (!request.path.endsWith("/revert/stage")) return
      stages.push(String(request.body.messageID))
      return stages.length === 1
        ? Response.json({ message: "History changed" }, { status: 409 })
        : Response.json({ data: { messageID: request.body.messageID } })
    })
    await expect(server.runtime.revert({ sessionID: "ses_cli_existing", messageID: "msg_old" })).rejects.toBeDefined()
    expect(await server.reconnect().revert({ sessionID: "ses_cli_existing", messageID: "msg_old" })).toEqual({
      messageID: "msg_old",
    })
    expect(stages).toEqual(["msg_old", "msg_old"])
    expect(server.requests.some((request) => /\/(prompt|model|agent)$/.test(request.path))).toBe(false)
  })

  test("model commands serialize confirmation and the next prompt sees the confirmed choice", async () => {
    const first = Promise.withResolvers<Response>()
    const confirmed: string[] = []
    using server = await fixture((request) =>
      request.path.endsWith("/model") && confirmed.length === 0 ? first.promise : undefined,
    )
    const change = server.runtime.switchModel(
      { sessionID: "ses_cli_existing", model: { providerID: "test", id: "new" } },
      async () => {
        confirmed.push("new")
      },
    )
    await until(() => server.requests.some((request) => request.path.endsWith("/model")))
    expect(server.reconnect().waitForModel("ses_cli_existing")).toBe(change)
    expect(confirmed).toEqual([])
    expect(server.requests.some((request) => /\/(prompt|interrupt)$/.test(request.path))).toBe(false)
    first.resolve(Response.json({}))
    await server.reconnect().waitForModel("ses_cli_existing")
    await server.runtime.prompt(prompt("msg_after_switch", confirmed[0]))
    expect(
      server.requests.filter((request) => request.path.endsWith("/model")).map((request) => request.body.model),
    ).toEqual([
      { providerID: "test", id: "new" },
      { providerID: "test", id: "new", variant: "high" },
    ])
    expect(server.runtime.waitForModel("ses_cli_existing")).toBeUndefined()
  })

  test("failed model writes do not confirm UI state and do not block another session", async () => {
    using server = await fixture((request) =>
      request.path === "/api/session/ses_fail/model"
        ? Response.json({ message: "Model unavailable" }, { status: 409 })
        : undefined,
    )
    const confirmed: string[] = []
    await expect(
      server.runtime.switchModel({ sessionID: "ses_fail", model: { providerID: "test", id: "bad" } }, async () => {
        confirmed.push("bad")
      }),
    ).rejects.toBeDefined()
    await server.runtime.switchModel(
      { sessionID: "ses_other", model: { providerID: "test", id: "good" } },
      async () => {
        confirmed.push("good")
      },
    )
    expect(confirmed).toEqual(["good"])
    expect(server.requests.some((request) => /\/(prompt|interrupt|config)$/.test(request.path))).toBe(false)
  })

  test("continues the existing CLI Session and keeps runtime open across client recreation", async () => {
    using server = await fixture()
    expect(await server.runtime.prompt(prompt("msg_first"))).toBe(true)
    expect(await server.reconnect().prompt({ ...prompt("msg_second"), delivery: "queue" })).toBe(true)
    expect(server.requests.map((request) => request.path)).toEqual([
      "/api/session/ses_cli_existing/runtime/open",
      "/api/session/ses_cli_existing/model",
      "/api/session/ses_cli_existing/agent",
      "/api/session/ses_cli_existing/prompt",
      "/api/session/ses_cli_existing/model",
      "/api/session/ses_cli_existing/agent",
      "/api/session/ses_cli_existing/prompt",
    ])
    expect(server.requests[3].body).toEqual({
      id: "msg_first",
      prompt: prompt("msg_first").prompt,
      delivery: "steer",
    })
    expect(server.requests[6].body.delivery).toBe("queue")
    expect(server.requests[1].body).toEqual({ model: { providerID: "test", id: "luna", variant: "high" } })
  })

  test("serializes model selection and prompt admission while allowing different Sessions to proceed", async () => {
    const model = Promise.withResolvers<Response>()
    using server = await fixture((request) =>
      request.path.endsWith("/model") && (request.body.model as { id: string }).id === "first"
        ? model.promise
        : undefined,
    )
    const first = server.runtime.prompt(prompt("msg_first", "first"))
    await until(() => server.requests.some((request) => request.path.endsWith("/model")))
    const second = server.runtime.prompt(prompt("msg_second", "second"))
    expect(await server.runtime.prompt({ ...prompt("msg_other"), sessionID: "ses_other" })).toBe(true)
    expect(
      server.requests.filter((request) => request.path.endsWith("/prompt")).map((request) => request.body.id),
    ).toEqual(["msg_other"])
    model.resolve(Response.json({}))
    await Promise.all([first, second])
    expect(
      server.requests.filter((request) => request.path.endsWith("/prompt")).map((request) => request.body.id),
    ).toEqual(["msg_other", "msg_first", "msg_second"])
  })

  test("a failed runtime open can retry and does not poison the Session queue", async () => {
    const opens = { count: 0 }
    using server = await fixture((request) => {
      if (!request.path.endsWith("/runtime/open")) return
      opens.count += 1
      if (opens.count === 1) return Response.json({ message: "unavailable" }, { status: 503 })
    })
    await expect(server.runtime.prompt(prompt("msg_failed"))).rejects.toBeDefined()
    expect(await server.runtime.prompt(prompt("msg_retry"))).toBe(true)
    expect(opens.count).toBe(2)
    expect(server.requests.filter((request) => request.path.endsWith("/prompt"))).toHaveLength(1)
  })

  test("stop cancels an unsent prompt and fences the next send until interruption is acknowledged", async () => {
    const model = Promise.withResolvers<Response>()
    const interruption = Promise.withResolvers<Response>()
    using server = await fixture((request) => {
      if (request.path.endsWith("/model") && (request.body.model as { id: string }).id === "blocked")
        return model.promise
      if (request.path.endsWith("/interrupt")) return interruption.promise
    })
    const first = server.runtime.prompt(prompt("msg_cancelled", "blocked"))
    await until(() => server.requests.some((request) => request.path.endsWith("/model")))
    const stopping = server.runtime.interrupt("ses_cli_existing")
    const next = server.runtime.prompt(prompt("msg_next"))
    model.resolve(Response.json({}))
    expect(await first).toBe(false)
    await until(() => server.requests.some((request) => request.path.endsWith("/interrupt")))
    expect(server.requests.some((request) => request.path.endsWith("/prompt"))).toBe(false)
    interruption.resolve(Response.json({ cancelled: [] }))
    await stopping
    expect(await next).toBe(true)
    expect(
      server.requests.filter((request) => request.path.endsWith("/prompt")).map((request) => request.body.id),
    ).toEqual(["msg_next"])
  })

  test("durable admission releases a stalled response and stop targets the admitted input", async () => {
    const admission = Promise.withResolvers<Response>()
    using server = await fixture((request) =>
      request.path.endsWith("/prompt") && request.body.id === "msg_admitted" ? admission.promise : undefined,
    )
    const send = server.runtime.prompt(prompt("msg_admitted"))
    await until(() => server.requests.some((request) => request.path.endsWith("/prompt")))
    const stopping = server.reconnect().interrupt("ses_cli_existing")
    observeWebSessionInput(server.scope, "ses_cli_existing", "msg_admitted")
    expect(await send).toBe(false)
    await stopping
    const interrupted = server.requests.find((request) => request.path.endsWith("/interrupt"))!
    expect(interrupted.query.getAll("inputIDs")).toEqual(["msg_admitted"])
    admission.resolve(Response.json({}))
    await server.runtime.prompt(prompt("msg_after_stop"))
  })

  test("promoted input is not cancelled again and failed interruption is surfaced", async () => {
    using server = await fixture((request) =>
      request.path.endsWith("/interrupt") ? Response.json({ message: "not confirmed" }, { status: 503 }) : undefined,
    )
    await server.runtime.prompt(prompt("msg_promoted"))
    observeWebSessionInput(server.scope, "ses_cli_existing", "msg_promoted", true)
    await expect(server.runtime.interrupt("ses_cli_existing")).rejects.toBeDefined()
    expect(server.requests.at(-1)?.query.has("inputIDs")).toBe(false)
  })

  test("stalled admission has a bounded stop failure and its input remains cancellable on retry", async () => {
    const admission = Promise.withResolvers<Response>()
    using server = await fixture((request) => (request.path.endsWith("/prompt") ? admission.promise : undefined))
    const send = server.runtime.prompt(prompt("msg_stalled"))
    await until(() => server.requests.some((request) => request.path.endsWith("/prompt")))
    const started = Date.now()
    await expect(server.runtime.interrupt("ses_cli_existing")).rejects.toThrow("Interruption was not confirmed")
    expect(Date.now() - started).toBeLessThan(7_000)
    expect(server.requests.some((request) => request.path.endsWith("/interrupt"))).toBe(false)
    admission.resolve(Response.json({}))
    expect(await send).toBe(false)
    await server.runtime.interrupt("ses_cli_existing")
    expect(server.requests.at(-1)?.query.getAll("inputIDs")).toEqual(["msg_stalled"])
  }, 10_000)

  test("commands without an admission event also report stop timeout instead of hanging", async () => {
    const completion = Promise.withResolvers<Response>()
    using server = await fixture((request) => (request.path.endsWith("/command") ? completion.promise : undefined))
    const running = server.runtime.command({
      ...prompt("msg_command_stalled"),
      command: "review",
      arguments: "",
      parts: [],
    })
    await until(() => server.requests.some((request) => request.path.endsWith("/command")))
    await expect(server.runtime.interrupt("ses_cli_existing")).rejects.toThrow("Interruption was not confirmed")
    expect(server.requests.some((request) => request.path.endsWith("/interrupt"))).toBe(false)
    completion.resolve(Response.json({}))
    expect(await running).toBe(false)
  }, 10_000)

  test("commands use the existing V2 dispatch and permit steering during execution", async () => {
    const command = Promise.withResolvers<Response>()
    using server = await fixture((request) => (request.path.endsWith("/command") ? command.promise : undefined))
    const running = server.runtime.command({
      ...prompt("msg_command"),
      command: "review",
      arguments: "src --strict",
      parts: [{ type: "file", mime: "image/png", url: "data:image/png;base64,AA==", filename: "screen.png" }],
    })
    await until(() => server.requests.some((request) => request.path.endsWith("/command")))
    expect(await server.runtime.prompt(prompt("msg_steer"))).toBe(true)
    const request = server.requests.find((request) => request.path.endsWith("/command"))!
    expect(request.body.runtime).toBe("v2")
    expect(request.body.messageID).toBe("msg_command")
    expect(request.body.arguments).toBe("src --strict")
    expect(request.headers.get("x-stodex-interactive")).toBe("true")
    command.resolve(Response.json({}))
    expect(await running).toBe(true)
  })

  test("active compaction can be interrupted without waiting for its HTTP result", async () => {
    const compact = Promise.withResolvers<Response>()
    using server = await fixture((request) => (request.path.endsWith("/compact") ? compact.promise : undefined))
    const running = server.runtime.compact({ ...prompt("unused"), requestID: "msg_compact" })
    await until(() => server.requests.some((request) => request.path.endsWith("/compact")))
    await server.runtime.interrupt("ses_cli_existing")
    expect(server.requests.at(-1)?.path).toEndWith("/interrupt")
    expect(server.requests.find((request) => request.path.endsWith("/compact"))?.query.get("requestID")).toBe(
      "msg_compact",
    )
    compact.resolve(Response.json({}))
    expect(await running).toBe(false)
  })

  test("compaction carries exact focus instructions and preserves Grok 4.7 high selection", async () => {
    using server = await fixture()
    const customInstructions = "保留约束 & source references\nDo not change model or effort"
    expect(await server.runtime.compact({ ...prompt("unused", "grok-4.7"), requestID: "msg_focus", customInstructions })).toBe(true)
    const compact = server.requests.find(request => request.path.endsWith("/compact"))!
    expect(compact.query.get("customInstructions")).toBe(customInstructions)
    expect(compact.query.get("requestID")).toBe("msg_focus")
    expect(server.requests.find(request => request.path.endsWith("/model"))?.body).toMatchObject({ model: { id: "grok-4.7", variant: "high" } })
    expect(server.requests.some(request => request.path.endsWith("/prompt") || request.path.endsWith("/submit"))).toBe(false)
  })

  test("failed compaction releases the runtime queue so a later retry can run", async () => {
    let attempts = 0
    using server = await fixture(request => request.path.endsWith("/compact") && ++attempts === 1
      ? Response.json({ message: "Not enough messages to compact." }, { status: 503 }) : undefined)
    await expect(server.runtime.compact({ ...prompt("unused"), requestID: "first" })).rejects.toBeDefined()
    expect(await server.runtime.compact({ ...prompt("unused"), requestID: "second" })).toBe(true)
    expect(attempts).toBe(2)
  })

  test("manual shell keeps its existing API and can still be stopped from Web", async () => {
    const shell = Promise.withResolvers<Response>()
    using server = await fixture((request) => {
      if (request.path.endsWith("/shell")) return shell.promise
      if (request.path.endsWith("/abort")) return Response.json(true)
    })
    const running = server.runtime.shell({ ...prompt("msg_shell"), command: "bun test" })
    await until(() => server.requests.some((request) => request.path.endsWith("/shell")))
    await server.runtime.interrupt("ses_cli_existing")
    expect(server.requests.filter((request) => request.path.endsWith("/abort"))).toHaveLength(1)
    expect(server.requests.filter((request) => request.path.endsWith("/interrupt"))).toHaveLength(1)
    shell.resolve(Response.json({}))
    expect(await running).toBe(false)
  })
})

test("V2 prompt boundary retains text, comments, selected file URIs, images, and agent source spans", () => {
  const parts: (TextPartInput | FilePartInput | AgentPartInput)[] = [
    { type: "text", text: "检查 @src/a.ts @explore" },
    {
      type: "text",
      text: "The user made the following comment regarding lines 2 through 4 of src/a.ts: 保留边界检查",
      synthetic: true,
    },
    {
      type: "file",
      mime: "text/plain",
      filename: "a.ts",
      url: "file:///D:/中文%20project/src/a.ts?start=2&end=4",
      source: {
        type: "file",
        path: "D:/中文 project/src/a.ts",
        text: { value: "@src/a.ts", start: 3, end: 12 },
      },
    },
    { type: "file", mime: "image/png", filename: "屏幕.png", url: "data:image/png;base64,AA==" },
    { type: "agent", name: "explore", source: { value: "@explore", start: 13, end: 21 } },
  ]
  const result = webPromptInput(parts, "permission instructions")
  expect(result.text).toBe(
    "检查 @src/a.ts @explore\nThe user made the following comment regarding lines 2 through 4 of src/a.ts: 保留边界检查",
  )
  expect(result.files).toEqual([
    {
      uri: "file:///D:/中文%20project/src/a.ts?start=2&end=4",
      name: "a.ts",
      source: { text: "@src/a.ts", start: 3, end: 12 },
    },
    { uri: "data:image/png;base64,AA==", name: "屏幕.png", source: undefined },
  ])
  expect(result.agents).toEqual([{ name: "explore", source: { text: "@explore", start: 13, end: 21 } }])
  expect(result.execution?.interactive).toBe(true)
  expect(result.system).toBe("permission instructions")
})

test("Web carries the CLI permission-mode system instructions", () => {
  expect(permissionModeSystemPrompt("plan")).toContain("Plan Mode Active")
  expect(permissionModeSystemPrompt("auto")).toContain("Auto Mode Active")
  expect(permissionModeSystemPrompt("default")).toBe(permissionModeSystemPrompt("acceptEdits"))
  expect(permissionModeSystemPrompt("dontAsk")).toBeUndefined()
  expect(permissionModeSystemPrompt("bypassPermissions")).toBeUndefined()
})

test("workspace references reach V2 outside the visible user message and retain the permission instructions", () => {
  const reference = 'Read selected workspace item {"id":"wsi_a"} using workspace_read.'
  const result = webPromptInput([
    { type: "text", text: "请阅读选中的交付备注。" },
    { type: "text", text: reference, synthetic: true, metadata: { workspaceReference: true } },
  ], "permission instructions")

  expect(result.text).toBe("请阅读选中的交付备注。")
  expect(result.system).toBe(`permission instructions\n\n${reference}`)
})

test("selected UTF-8 lines are materialized through the existing file API without sending unselected content", async () => {
  using server = await fixture((request) =>
    request.path === "/file/content"
      ? Response.json({ type: "text", content: "excluded first\r\n第二行\r\n第三行\r\nexcluded last" })
      : undefined,
  )
  const result = await prepareWebPrompt(server.client, [
    {
      type: "file",
      mime: "text/plain",
      filename: "文件.ts",
      url: "file:///D:/%E4%B8%AD%E6%96%87%20project/%E6%96%87%E4%BB%B6.ts?start=2&end=3",
      source: { type: "file", path: "D:/中文 project/文件.ts", text: { value: "@文件.ts", start: 1, end: 7 } },
    },
  ])
  expect(server.requests[0].query.get("path")).toBe("D:/中文 project/文件.ts")
  const file = result.files![0]
  expect(
    new TextDecoder().decode(Uint8Array.from(atob(file.uri.split(",")[1]), (character) => character.charCodeAt(0))),
  ).toBe("2: 第二行\n3: 第三行")
  expect(file.name).toBe("D:/中文 project/文件.ts")
  expect(file.source).toEqual({ text: "@文件.ts", start: 1, end: 7 })
  expect(file.description).toBe("lines 2-3 of D:/中文 project/文件.ts")
})

test("whole file mentions use CLI-style data attachments and preserve UTF-8 content and source spans", async () => {
  const content = "第一行\r\n完整文件内容 🧪\n"
  using server = await fixture((request) =>
    request.path === "/file/content" ? Response.json({ type: "text", content }) : undefined,
  )
  const result = await prepareWebPrompt(server.client, [
    {
      type: "file",
      mime: "text/plain",
      filename: "文件.ts",
      url: "file:///D:/%E4%B8%AD%E6%96%87%20project/%E6%96%87%E4%BB%B6.ts",
      source: { type: "file", path: "D:/中文 project/文件.ts", text: { value: "@文件.ts", start: 1, end: 7 } },
    },
  ])
  expect(server.requests[0].query.get("path")).toBe("D:/中文 project/文件.ts")
  expect(result.files![0]).toEqual({
    uri: `data:text/plain;base64,${Buffer.from(content).toString("base64")}`,
    name: "文件.ts",
    source: { text: "@文件.ts", start: 1, end: 7 },
  })
  const typed = await prepareWebPrompt(server.client, [
    {
      type: "file",
      mime: "application/json",
      filename: "data.json",
      url: "file:///D:/data.json",
    },
  ])
  expect(typed.files![0].uri).toBe(`data:application/json;base64,${Buffer.from(content).toString("base64")}`)
})

test("binary file attachments retain encoded bytes and fail visibly when the file API has no bytes", async () => {
  using server = await fixture((request) =>
    request.path === "/file/content"
      ? Response.json(
          request.query.get("path")?.endsWith("screen.png")
            ? { type: "binary", encoding: "base64", mimeType: "image/png", content: "AAECA/7/" }
            : { type: "binary", content: "" },
        )
      : undefined,
  )
  const result = await prepareWebPrompt(server.client, [
    {
      type: "file",
      mime: "image/png",
      filename: "screen.png",
      url: "file:///D:/screen.png",
    },
  ])
  expect(result.files![0]).toMatchObject({ uri: "data:image/png;base64,AAECA/7/", name: "screen.png" })
  await expect(
    prepareWebPrompt(server.client, [
      {
        type: "file",
        mime: "application/octet-stream",
        filename: "empty.bin",
        url: "file:///D:/empty.bin",
      },
    ]),
  ).rejects.toThrow("Cannot read attached file bytes")
})

test("directory mentions use the existing file list and the CLI's bounded directory attachment format", async () => {
  using server = await fixture((request) =>
    request.path === "/file"
      ? Response.json(
          Array.from({ length: 1002 }, (_, index) => ({
            name: `entry-${index}`,
            path: `src/entry-${index}`,
            absolute: `D:/src/entry-${index}`,
            type: "file",
            ignored: false,
          })),
        )
      : undefined,
  )
  const result = await prepareWebPrompt(server.client, [
    {
      type: "file",
      mime: "application/x-directory",
      filename: "src",
      url: "file:///D:/src",
    },
  ])
  expect(server.requests[0].query.get("path")).toBe("D:/src")
  expect(result.files![0].uri).toStartWith("data:application/x-directory;base64,")
  const content = Buffer.from(result.files![0].uri.split(",")[1], "base64").toString()
  expect(content).toStartWith("entry-0\nentry-1\n")
  expect(content).toEndWith("entry-999\n… and 2 more entries")
  expect(content).not.toContain("entry-1000")
})

test.each(["folder/", "folder\\"])(
  "the actual @%s composer part is resolved through the directory API",
  async (path) => {
    using server = await fixture((request) =>
      request.path === "/file"
        ? Response.json([
            {
              name: "readme.txt",
              path: "folder/readme.txt",
              absolute: "D:/project/folder/readme.txt",
              type: "file",
              ignored: false,
            },
          ])
        : Response.json({ type: "text", content: "" }),
    )
    const parts = buildRequestParts({
      prompt: [{ type: "file", path, content: `@${path}`, start: 0, end: 8 }],
      images: [],
      context: [],
      text: `@${path}`,
      messageID: "msg_folder_test",
      sessionID: "ses_folder_test",
      sessionDirectory: "D:/project",
    }).requestParts
    const result = await prepareWebPrompt(server.client, parts)
    expect(server.requests.map((request) => request.path)).toEqual(["/file"])
    expect(server.requests[0].query.get("path")).toBe("D:/project/folder/")
    expect(result.files).toEqual([
      {
        uri: `data:application/x-directory;base64,${btoa("readme.txt")}`,
        name: "folder",
        source: { text: `@${path}`, start: 0, end: 8 },
      },
    ])
  },
)

test("symbol selection retains its name and range, and unreadable selections fail instead of dropping the attachment", async () => {
  using server = await fixture((request) =>
    request.path === "/file/content"
      ? Response.json({ type: "text", encoding: "base64", content: btoa("outside\nfunction add() {}\nend") })
      : undefined,
  )
  const result = await prepareWebPrompt(server.client, [
    {
      type: "file",
      mime: "text/plain",
      filename: "sum.ts",
      url: "file:///D:/src/sum.ts",
      source: {
        type: "symbol",
        path: "D:/src/sum.ts",
        name: "add",
        kind: 12,
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 17 } },
        text: { value: "@add", start: 0, end: 4 },
      },
    },
  ])
  expect(atob(result.files![0].uri.split(",")[1])).toBe("2: function add() {}")
  expect(result.files![0].description).toBe("Symbol add; lines 2-2 of D:/src/sum.ts")
  await expect(
    prepareWebPrompt(server.client, [
      {
        type: "file",
        mime: "text/plain",
        filename: "sum.ts",
        url: "file:///D:/src/sum.ts?start=10&end=11",
      },
    ]),
  ).rejects.toThrow("File selection is no longer available")
})

test("stop during attachment loading never admits that prompt", async () => {
  const attachment = Promise.withResolvers<ReturnType<typeof webPromptInput>>()
  const loading = { started: false }
  using server = await fixture()
  const send = server.runtime.prompt({
    ...prompt("msg_file"),
    prompt: () => {
      loading.started = true
      return attachment.promise
    },
  })
  await until(() => loading.started)
  await server.runtime.interrupt("ses_cli_existing")
  attachment.resolve({ text: "file loaded" })
  expect(await send).toBe(false)
  expect(server.requests.some((request) => request.path.endsWith("/prompt"))).toBe(false)
})
