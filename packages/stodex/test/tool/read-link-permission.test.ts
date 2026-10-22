import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Cause, Effect, Exit, Fiber, Schema } from "effect"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { LocationServiceMap, locationServiceMapLayer } from "@stodex-ai/core/location-services"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import { PermissionV1 } from "@stodex-ai/core/v1/permission"
import { ToolRegistry } from "@/tool/registry"
import { Plugin } from "@/plugin"
import { Permission } from "@/permission"
import { MCP } from "@/mcp"
import { Truncate } from "@/tool/truncate"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { SessionTools } from "@/session/tools"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID } from "@/session/schema"
import { createCoordinatorExecution } from "@/tool/coordinator-state"
import { testEffect, pollWithTimeout } from "../lib/effect"
import { TestConfig } from "../fixture/config"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      ToolRegistry.node,
      Agent.node,
      Session.node,
      SessionProjector.node,
      Plugin.node,
      Provider.node,
      Permission.node,
      MCP.node,
      Truncate.node,
      RuntimeFlags.node,
      CrossSpawnSpawner.node,
    ]),
    [
      [
        Config.node,
        TestConfig.layer({
          directories: () => InstanceState.directory.pipe(Effect.map((directory) => [path.join(directory, ".stodex")])),
          get: () =>
            Effect.succeed({
              default_agent: "probe",
              agent: {
                probe: { mode: "primary" as const, model: "fixture/model", permission: { "*": "allow" as const } },
              },
            }),
        }),
      ],
      [RuntimeFlags.node, RuntimeFlags.layer({ disableDefaultPlugins: true, experimentalBackgroundSubagents: false })],
      [LocationServiceMap.node, locationServiceMapLayer],
    ],
  ),
)

// This change preserves the existing POSIX path policy. Windows junction behavior is the demonstrated regression.
const instanceTest = process.platform === "win32" ? it.instance : it.instance.skip
const media = [
  {
    name: "PNG",
    filename: "owned.png",
    mime: "image/png",
    bytes: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1WQAAAAASUVORK5CYII=",
      "base64",
    ),
  },
  {
    name: "PDF",
    filename: "owned.pdf",
    mime: "application/pdf",
    bytes: Buffer.from("%PDF-1.4\n% owned permission fixture\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n"),
  },
  { name: "text", filename: "owned.txt", mime: undefined, bytes: Buffer.from("owned text fixture") },
  { name: "directory", filename: "", mime: undefined, bytes: Buffer.from("owned directory fixture") },
]
const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    output: Schema.String,
    attachments: Schema.optional(Schema.Array(Schema.Struct({ mime: Schema.String, url: Schema.String }))),
  }),
)

function setup(kind: (typeof media)[number]) {
  return Effect.gen(function* () {
    const instance = yield* TestInstance
    const outside = yield* tmpdirScoped()
    const linked = path.join(instance.directory, "linked media")
    const inside = path.join(instance.directory, "ordinary media")
    yield* Effect.promise(() => Bun.write(path.join(inside, kind.filename || "entry.txt"), kind.bytes))
    yield* Effect.promise(() => Bun.write(path.join(outside, kind.filename || "entry.txt"), kind.bytes))
    yield* Effect.acquireRelease(
      Effect.promise(() => fs.symlink(outside, linked, "junction")),
      () => Effect.promise(() => fs.unlink(linked)),
    )
    const agents = yield* Agent.Service
    const sessions = yield* Session.Service
    const registry = yield* ToolRegistry.Service
    const permission = yield* Permission.Service
    const agent = yield* agents.get("probe")
    const session = yield* sessions.create({ title: "Read requested and canonical permissions" })
    const modalities = { text: true, image: true, pdf: true, audio: false, video: false }
    const model: Provider.Model = {
      id: ModelV2.ID.make("model"),
      providerID: ProviderV2.ID.make("fixture"),
      api: { id: "model", npm: "@ai-sdk/openai-compatible", url: "http://127.0.0.1:1" },
      name: "Fixture",
      release_date: "2026-01-01",
      status: "active",
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: true,
        toolcall: true,
        input: modalities,
        output: modalities,
        interleaved: false,
      },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: 4096, output: 1024 },
      options: {},
      headers: {},
    }
    expect(Schema.is(Provider.Model)(model)).toBe(true)
    const message = {
      id: MessageID.ascending(),
      sessionID: session.id,
      role: "assistant" as const,
      time: { created: Date.now() },
      parentID: MessageID.ascending(),
      modelID: model.id,
      providerID: model.providerID,
      mode: agent.name,
      agent: agent.name,
      path: { cwd: instance.directory, root: instance.directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    yield* sessions.updateMessage(message)
    const requested = path.join(linked, kind.filename)
    const target = path.join(outside, kind.filename)
    const direct = path.join(inside, kind.filename)
    const patterns = [requested, target].map((value) => path.relative(instance.directory, value))
    const run = Effect.fnUntraced(function* (filepath: string, rules: PermissionV1.Ruleset = []) {
      const tools = yield* SessionTools.resolve({
        agent,
        model,
        session: { ...session, permission: rules.map((rule) => ({ ...rule })) },
        processor: {
          message,
          updateToolCall: () => Effect.die("unexpected metadata"),
          completeToolCall: () => Effect.die("unexpected interruption"),
        },
        bypassAgentCheck: false,
        messages: [],
        promptOps: {
          cancel: () => Effect.die("unexpected cancel"),
          prompt: () => Effect.die("unexpected prompt"),
          resolvePromptParts: () => Effect.die("unexpected prompt parts"),
        },
        hooks: { permissionDenied: () => Effect.die("unexpected auto classifier") },
      })
      if (!tools.read?.execute) throw new Error("Actual Read tool missing")
      return decode(
        yield* Effect.tryPromise({
          try: () =>
            Promise.resolve(
              tools.read.execute!(
                { filePath: filepath },
                { toolCallId: "owned-read", messages: [], abortSignal: AbortSignal.timeout(10_000) },
              ),
            ),
          catch: (error) => error,
        }),
      )
    })
    const pending = () =>
      pollWithTimeout(
        permission.list().pipe(Effect.map((requests) => requests.find((request) => request.sessionID === session.id))),
        "Read did not publish the required permission request",
        "5 seconds",
      )
    yield* Effect.addFinalizer(() =>
      permission.list().pipe(
        Effect.flatMap((requests) =>
          Effect.forEach(
            requests.filter((request) => request.sessionID === session.id),
            (request) => permission.reply({ requestID: request.id, reply: "reject" }).pipe(Effect.ignore),
          ),
        ),
      ),
    )
    return {
      instance,
      kind,
      registry,
      permission,
      session,
      agent,
      message,
      model,
      direct,
      requested,
      target,
      patterns,
      run,
      pending,
    }
  })
}

function verifyContent(input: Effect.Success<ReturnType<typeof setup>>, result: ReturnType<typeof decode>) {
  return Effect.gen(function* () {
    if (!input.kind.mime) {
      expect(result.attachments).toBeUndefined()
      expect(result.output).toContain(input.kind.filename ? "owned text fixture" : "entry.txt")
      return
    }
    expect(result.attachments).toEqual([
      { mime: input.kind.mime, url: `data:${input.kind.mime};base64,${input.kind.bytes.toString("base64")}` },
    ])
    const messages = yield* MessageV2.toModelMessagesEffect(
      [
        {
          info: input.message,
          parts: [
            {
              id: PartID.ascending(),
              sessionID: input.session.id,
              messageID: input.message.id,
              type: "tool",
              callID: "owned-read",
              tool: "read",
              state: {
                status: "completed",
                input: { filePath: input.requested },
                output: result.output,
                title: "owned media",
                metadata: {},
                time: { start: 1, end: 2 },
                attachments: result.attachments?.map((attachment) => ({
                  ...attachment,
                  id: PartID.ascending(),
                  sessionID: input.session.id,
                  messageID: input.message.id,
                  type: "file" as const,
                })),
              },
            },
          ],
        },
      ],
      input.model,
    )
    expect(JSON.stringify(messages)).toContain(input.kind.bytes.toString("base64"))
  })
}

for (const kind of media) {
  instanceTest(
    `${kind.name}: ordinary and linked allow retain real content`,
    () =>
      Effect.gen(function* () {
        const input = yield* setup(kind)
        yield* verifyContent(input, yield* input.run(input.direct))
        yield* verifyContent(input, yield* input.run(input.requested))
      }),
    { git: true },
    30000,
  )

  for (const position of [0, 1]) {
    instanceTest(
      `${kind.name}: deny on ${position === 0 ? "requested" : "target"} defeats the other allowed path`,
      () =>
        Effect.gen(function* () {
          const input = yield* setup(kind)
          const rules: PermissionV1.Ruleset = [
            { permission: "read", pattern: input.patterns[position], action: "deny" },
            { permission: "read", pattern: input.patterns[1 - position], action: "allow" },
          ]
          const exit = yield* input.run(input.requested, rules).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) expect(String(Cause.squash(exit.cause))).toContain("Denied")
          expect(yield* input.permission.list()).toEqual([])
        }),
      { git: true },
      30000,
    )

    instanceTest(
      `${kind.name}: ask on ${position === 0 ? "requested" : "target"} waits for actual approval`,
      () =>
        Effect.gen(function* () {
          const input = yield* setup(kind)
          const fiber = yield* input
            .run(input.requested, [{ permission: "read", pattern: input.patterns[position], action: "ask" }])
            .pipe(Effect.forkChild)
          const request = yield* input.pending()
          expect(request.permission).toBe("read")
          expect(request.patterns).toEqual(input.patterns)
          expect(fiber.pollUnsafe()).toBeUndefined()
          yield* input.permission.reply({ requestID: request.id, reply: "once" })
          yield* verifyContent(input, yield* Fiber.join(fiber))
          expect(yield* input.permission.list()).toEqual([])
        }),
      { git: true },
      30000,
    )
  }

  instanceTest(
    `${kind.name}: ordinary same-path permission is asked once with one pattern`,
    () =>
      Effect.gen(function* () {
        const input = yield* setup(kind)
        const fiber = yield* input
          .run(input.direct, [{ permission: "read", pattern: "*", action: "ask" }])
          .pipe(Effect.forkChild)
        const request = yield* input.pending()
        expect(request.patterns).toEqual([path.relative(input.instance.directory, input.direct)])
        yield* input.permission.reply({ requestID: request.id, reply: "once" })
        yield* verifyContent(input, yield* Fiber.join(fiber))
      }),
    { git: true },
    30000,
  )
}

instanceTest(
  "external directory approval still precedes the read request",
  () =>
    Effect.gen(function* () {
      const input = yield* setup(media[2])
      const fiber = yield* input
        .run(input.requested, [
          { permission: "external_directory", pattern: "*", action: "ask" },
          { permission: "read", pattern: "*", action: "ask" },
        ])
        .pipe(Effect.forkChild)
      const outside = yield* input.pending()
      expect(outside.permission).toBe("external_directory")
      yield* input.permission.reply({ requestID: outside.id, reply: "once" })
      const read = yield* input.pending()
      expect(read.permission).toBe("read")
      expect(read.patterns).toEqual(input.patterns)
      yield* input.permission.reply({ requestID: read.id, reply: "once" })
      yield* verifyContent(input, yield* Fiber.join(fiber))
    }),
  { git: true },
  30000,
)

for (const bypass of [false, true]) {
  instanceTest(
    `explicit existing bypassCwdCheck=${bypass} preserves the external checkpoint contract`,
    () =>
      Effect.gen(function* () {
        const input = yield* setup(media[2])
        const named = yield* input.registry.named()
        const requests: string[] = []
        const exit = yield* named.read
          .execute(
            { filePath: input.requested },
            {
              sessionID: input.session.id,
              messageID: input.message.id,
              agent: input.agent.name,
              abort: new AbortController().signal,
              extra: { bypassCwdCheck: bypass },
              messages: [],
              metadata: () => Effect.void,
              ask: (request) =>
                Effect.gen(function* () {
                  requests.push(request.permission)
                  yield* input.permission.ask({
                    ...request,
                    sessionID: input.session.id,
                    ruleset: [
                      { permission: "*", pattern: "*", action: "allow" },
                      { permission: "external_directory", pattern: "*", action: "deny" },
                    ],
                  })
                }).pipe(Effect.orDie),
            },
          )
          .pipe(Effect.exit)
        expect(Exit.isSuccess(exit)).toBe(bypass)
        expect(requests).toEqual(bypass ? ["read"] : ["external_directory"])
        if (Exit.isSuccess(exit)) expect(exit.value.output).toContain("owned text fixture")
      }),
    { git: true },
    30000,
  )
}

instanceTest(
  "Read retains the coordinator execution guard before permissions",
  () =>
    Effect.gen(function* () {
      const input = yield* setup(media[2])
      const own = createCoordinatorExecution({
        project_directory: input.instance.directory,
        session_id: input.session.id,
        mode: "ensure",
      })
      const foreign = createCoordinatorExecution({
        project_directory: input.instance.directory,
        session_id: "owned-foreign-session",
        mode: "ensure",
      })
      yield* Effect.promise(() => Bun.write(path.join(own.directory, "owned.txt"), "owned text fixture"))
      yield* Effect.promise(() => Bun.write(path.join(foreign.directory, "owned.txt"), "owned foreign marker"))
      expect((yield* input.run(path.join(own.directory, "owned.txt"))).output).toContain("owned text fixture")
      const exit = yield* input
        .run(path.join(foreign.directory, "owned.txt"), [{ permission: "read", pattern: "*", action: "ask" }])
        .pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(String(Cause.squash(exit.cause))).toContain("boundary denied")
      expect(yield* input.permission.list()).toEqual([])
    }),
  { git: true },
  30000,
)
