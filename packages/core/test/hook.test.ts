import { describe, expect } from "bun:test"
import path from "node:path"
import { realpathSync } from "node:fs"
import { Config } from "@stodex-ai/core/config"
import { ConfigHook } from "@stodex-ai/core/config/hook"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { EventV2 } from "@stodex-ai/core/event"
import { Global } from "@stodex-ai/core/global"
import { Hook } from "@stodex-ai/core/hook"
import { HookHttp } from "@stodex-ai/core/hook/http"
import { isBlockedAddress, ssrfGuardedLookup } from "@stodex-ai/core/hook/ssrf-guard"
import { Location } from "@stodex-ai/core/location"
import { AppProcess } from "@stodex-ai/core/process"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionEnvironment } from "@stodex-ai/core/session/environment"
import { SessionCwd } from "@stodex-ai/core/session/cwd"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { Deferred, Duration, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { ChildProcess } from "effect/unstable/process"
import { testEffect } from "./lib/effect"
import { tmpdir } from "./fixture/tmpdir"

const sessionID = SessionV2.ID.make("ses_hook_test")
const calls: Array<{ readonly command: ChildProcess.Command; readonly options?: AppProcess.RunOptions }> = []
const commands = new Map<string, AppProcess.Interface["run"]>()
const lifecycleEvents: Array<{ readonly type: string; readonly data: unknown }> = []
let lifecycleObserver: ((event: { readonly type: string; readonly data: unknown }) => void) | undefined
const sessionEnvironmentInvalidations: SessionV2.ID[] = []
const sessionCwds = new Map<SessionV2.ID, string>()

const eventLayer = Layer.succeed(
  EventV2.Service,
  EventV2.Service.of({
    publishComputed: () => Effect.die("Computed durable events are unavailable in this hook fixture"),
    publish: (definition, data) =>
      Effect.sync(() => {
        const event = { id: EventV2.ID.create(), type: definition.type, data } as EventV2.Payload<typeof definition>
        const captured = { type: definition.type, data }
        lifecycleEvents.push(captured)
        lifecycleObserver?.(captured)
        return event
      }),
    subscribe: () => Stream.empty,
    all: () => Stream.empty,
    durable: () => Stream.empty,
    listen: () => Effect.succeed(Effect.void),
    project: () => Effect.void,
    replay: () => Effect.void,
    replayAll: () => Effect.succeed(undefined),
    remove: () => Effect.void,
    claim: () => Effect.void,
  }),
)

const processLayer = Layer.succeed(
  AppProcess.Service,
  AppProcess.Service.of({
    run: (command: ChildProcess.Command, options?: AppProcess.RunOptions) => {
      calls.push({ command, options })
      const name = command._tag === "StandardCommand" ? command.command : ""
      options?.onStart?.()
      return (commands.get(name) ?? (() => Effect.succeed(result())))(command, options).pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            if (value.stdout.length > 0) options?.onStdout?.(value.stdout)
            if (value.stderr.length > 0) options?.onStderr?.(value.stderr)
          }),
        ),
      )
    },
  } as unknown as AppProcess.Interface),
)
const sessionEnvironmentLayer = Layer.succeed(
  SessionEnvironment.Service,
  SessionEnvironment.Service.of({
    clearCwdFiles: () => Effect.die("unused"),
    hookFilePath: (input) =>
      Effect.succeed(`session-env/${input.sessionID}/${input.event.toLowerCase()}-hook-${input.hookIndex}.sh`),
    invalidate: (id) => Effect.sync(() => sessionEnvironmentInvalidations.push(id)),
    script: () => Effect.die("unused"),
  }),
)
const sessionCwdLayer = Layer.succeed(
  SessionCwd.Service,
  SessionCwd.Service.of({
    current: (id, fallback) => sessionCwds.get(id) ?? fallback,
    recover: (id, fallback) => Effect.succeed(sessionCwds.get(id) ?? fallback),
    set: (input) =>
      Effect.sync(() => {
        const value = realpathSync(path.resolve(input.relativeTo, input.path)).normalize("NFC")
        sessionCwds.set(input.sessionID, value)
        return value
      }),
  }),
)

const result = (
  input: { readonly exitCode?: number; readonly stdout?: string; readonly stderr?: string } = {},
): AppProcess.RunResult => ({
  command: "mock",
  exitCode: input.exitCode ?? 0,
  stdout: Buffer.from(input.stdout ?? ""),
  stderr: Buffer.from(input.stderr ?? ""),
  stdoutTruncated: false,
  stderrTruncated: false,
})

const command = (value: string, input: Partial<ConfigHook.Command> = {}) =>
  new ConfigHook.Command({ type: "command", command: value, ...input })

const prompt = (value: string, input: Partial<ConfigHook.Prompt> = {}) =>
  new ConfigHook.Prompt({ type: "prompt", prompt: value, ...input })

const agent = (value: string, input: Partial<ConfigHook.Agent> = {}) =>
  new ConfigHook.Agent({ type: "agent", prompt: value, ...input })

const http = (value: string, input: Partial<ConfigHook.Http> = {}) =>
  new ConfigHook.Http({ type: "http", url: value, ...input })

const withHooks = <A, E, R>(
  matchers: ReadonlyArray<ConfigHook.Matcher>,
  body: Effect.Effect<A, E, R | Hook.Service>,
  infos: ReadonlyArray<Partial<Config.Info>> = [{}],
  event: Hook.Event = "Stop",
  currentCwd = process.cwd(),
) => {
  const configLayer = Layer.succeed(
    Config.Service,
    Config.Service.of({
      entries: () =>
        Effect.succeed(
          infos.map(
            (info, index) =>
              new Config.Document({
                type: "document",
                info: new Config.Info({
                  ...info,
                  hooks: index === infos.length - 1 ? new ConfigHook.Info({ [event]: [...matchers] }) : info.hooks,
                }),
              }),
          ),
        ),
    }),
  )
  calls.length = 0
  lifecycleEvents.length = 0
  lifecycleObserver = undefined
  sessionEnvironmentInvalidations.length = 0
  sessionCwds.clear()
  sessionCwds.set(sessionID, currentCwd)
  return body.pipe(
    Effect.provide(
      AppNodeBuilder.build(Hook.node, [
        [Config.node, configLayer],
        [Location.node, Location.boundNode({ directory: AbsolutePath.make(process.cwd()) })],
        [AppProcess.node, processLayer],
        [EventV2.node, eventLayer],
        [SessionEnvironment.node, sessionEnvironmentLayer],
        [SessionCwd.node, sessionCwdLayer],
      ]),
    ),
  )
}

const stop = (input: Partial<Hook.StopInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.stop({
      sessionID,
      stopHookActive: false,
      lastAssistantMessage: "done",
      ...input,
    }),
  )

const preToolUse = (input: Partial<Hook.PreToolUseInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.preToolUse({
      sessionID,
      toolName: "Bash",
      toolInput: { command: "pwd" },
      toolUseID: "tool-1",
      ...input,
    }),
  )

const postToolUse = (input: Partial<Hook.PostToolUseInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.postToolUse({
      sessionID,
      toolName: "mcp__server__lookup",
      toolInput: { query: "value" },
      toolResponse: { content: "original" },
      toolUseID: "tool-2",
      ...input,
    }),
  )

const postToolUseFailure = (input: Partial<Hook.PostToolUseFailureInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.postToolUseFailure({
      sessionID,
      toolName: "Bash",
      toolInput: { command: "false" },
      toolUseID: "tool-3",
      error: "exit 1",
      ...input,
    }),
  )

const permissionDenied = (input: Partial<Hook.PermissionDeniedInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.permissionDenied({
      sessionID,
      toolName: "Bash",
      toolInput: { command: "rm file" },
      toolUseID: "tool-4",
      reason: "denied by policy",
      ...input,
    }),
  )

const notification = (input: Partial<Hook.NotificationInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.notification!({
      sessionID,
      message: "Background task completed",
      title: "Task",
      notificationType: "task",
      ...input,
    }),
  )

const setup = (input: Partial<Hook.SetupInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.setup!({
      sessionID,
      trigger: "init",
      ...input,
    }),
  )

const stopFailure = (input: Partial<Hook.StopFailureInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.stopFailure!({
      sessionID,
      error: "provider failed",
      errorDetails: "capacity exhausted",
      ...input,
    }),
  )

const sessionEnd = (input: Partial<Hook.SessionEndInput> = {}) =>
  Hook.Service.use((hooks) => hooks.sessionEnd!({ sessionID, reason: "clear", ...input }))

const configChange = (input: Partial<Hook.ConfigChangeInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.configChange!({
      sessionID,
      source: "project_settings",
      filePath: "/repo/.stodex/config.json",
      ...input,
    }),
  )

const instructionsLoaded = (input: Partial<Hook.InstructionsLoadedInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.instructionsLoaded!({
      sessionID,
      filePath: "/repo/CLAUDE.md",
      memoryType: "Project",
      loadReason: "session_start",
      parentFilePath: undefined,
      ...input,
    }),
  )

const cwdChanged = (input: Partial<Hook.CwdChangedInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.cwdChanged!({
      sessionID,
      oldCwd: "/repo/old",
      newCwd: "/repo/new",
      ...input,
    }),
  )

const elicitation = (input: Partial<Hook.ElicitationInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.elicitation!({
      sessionID,
      serverName: "example",
      message: "Authorize access",
      mode: "form",
      requestedSchema: { type: "object", properties: { code: { type: "string" } } },
      ...input,
    }),
  )

const elicitationResult = (input: Partial<Hook.ElicitationResultInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.elicitationResult!({
      sessionID,
      serverName: "example",
      action: "accept",
      content: { code: "ok" },
      ...input,
    }),
  )

const fileChanged = (input: Partial<Hook.FileChangedInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.fileChanged!({
      sessionID,
      filePath: "/repo/src/index.ts",
      event: "change",
      ...input,
    }),
  )

const teammateIdle = (input: Partial<Hook.TeammateIdleInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.teammateIdle!({
      sessionID,
      teammateName: "worker-1",
      teamName: "review",
      ...input,
    }),
  )

const worktreeCreate = (input: Partial<Hook.WorktreeCreateInput> = {}) =>
  Hook.Service.use((hooks) => hooks.worktreeCreate!({ sessionID, name: "feature-a", ...input }))

const worktreeRemove = (input: Partial<Hook.WorktreeRemoveInput> = {}) =>
  Hook.Service.use((hooks) => hooks.worktreeRemove!({ sessionID, worktreePath: "/tmp/feature-a", ...input }))

const subagentStart = (input: Partial<Hook.SubagentStartInput> = {}) =>
  Hook.Service.use((hooks) => hooks.subagentStart!({ sessionID, agentID: "agent-1", agentType: "explore", ...input }))

const subagentStop = (input: Partial<Hook.SubagentStopInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.subagentStop!({
      sessionID,
      agentID: "agent-1",
      agentTranscriptPath: "/tmp/agent.jsonl",
      agentType: "explore",
      stopHookActive: false,
      ...input,
    }),
  )

const permissionRequest = (input: Partial<Hook.PermissionRequestInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.permissionRequest({
      sessionID,
      toolName: "Bash",
      toolInput: { command: "git status" },
      ...input,
    }),
  )

const preCompact = (input: Partial<Hook.PreCompactInput> = {}) =>
  Hook.Service.use((hooks) => hooks.preCompact({ sessionID, trigger: "manual", ...input }))

const postCompact = (input: Partial<Hook.PostCompactInput> = {}) =>
  Hook.Service.use((hooks) => hooks.postCompact({ sessionID, trigger: "manual", compactSummary: "summary", ...input }))

const sessionStart = (input: Partial<Hook.SessionStartInput> = {}) =>
  Hook.Service.use((hooks) => hooks.sessionStart({ sessionID, source: "compact", ...input }))

const taskCreated = (input: Partial<Hook.TaskCreatedInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.taskCreated({
      sessionID,
      taskID: "1",
      taskSubject: "Inspect parser",
      taskDescription: "Find parser entry point",
      ...input,
    }),
  )

const taskCompleted = (input: Partial<Hook.TaskCompletedInput> = {}) =>
  Hook.Service.use((hooks) =>
    hooks.taskCompleted({
      sessionID,
      taskID: "1",
      taskSubject: "Inspect parser",
      taskDescription: "Find parser entry point",
      ...input,
    }),
  )

const it = testEffect(Layer.empty).effect
const live = testEffect(Layer.empty).live

describe.serial("Claude tool hooks", () => {
  for (const type of ["prompt", "agent", "callback", "function"] as const) {
    live(`interrupting a ${type} hook aborts its evaluator signal`, () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()
        const stopped = yield* Deferred.make<void>()
        const signals: AbortSignal[] = []
        const pending = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
        )
        const capture = (signal: AbortSignal | undefined) => {
          if (!signal) throw new Error("Hook evaluator did not receive a cancellation signal")
          signals.push(signal)
        }
        yield* withHooks(
          type === "prompt"
            ? [new ConfigHook.Matcher({ hooks: [prompt("pending")] })]
            : type === "agent"
              ? [new ConfigHook.Matcher({ hooks: [agent("pending")] })]
              : [],
          Effect.gen(function* () {
            const hooks = yield* Hook.Service
            if (type === "callback")
              yield* hooks.register({
                hooks: [
                  {
                    type: "callback",
                    callback: (_input, _id, signal) => {
                      capture(signal)
                      return pending
                    },
                  },
                ],
              })
            if (type === "function")
              yield* hooks.addFunction({
                sessionID,
                callback: (_messages, signal) => {
                  capture(signal)
                  return pending
                },
                errorMessage: "pending",
              })
            const worker = yield* stop({
              messages: [],
              evaluatePrompt: (input) => Effect.sync(() => capture(input.signal)).pipe(Effect.andThen(pending)),
              evaluateAgent: (input) => Effect.sync(() => capture(input.signal)).pipe(Effect.andThen(pending)),
            }).pipe(Effect.forkScoped)
            yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"))
            yield* Fiber.interrupt(worker)
            expect(signals).toHaveLength(1)
            expect(signals[0]?.aborted).toBeTrue()
            expect((yield* Deferred.await(stopped).pipe(Effect.timeoutOption("1 second")))._tag).toBe("Some")
          }),
        )
      }),
    )
  }

  live("interrupting an HTTP hook closes its pending network request", () =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.spawn(
            [
              "node",
              "-e",
              [
                "const server = require('node:http').createServer((request, response) => {",
                "  request.resume();",
                "  response.once('close', () => console.log('closed'));",
                "  console.log('entered');",
                "});",
                "server.listen(0, '127.0.0.1', () => console.log(server.address().port));",
              ].join("\n"),
            ],
            { stdout: "pipe", stderr: "pipe" },
          ),
        ),
        (server) =>
          Effect.promise(async () => {
            server.kill()
            await server.exited
          }),
      )
      const reader = server.stdout.getReader()
      const decoder = new TextDecoder()
      let buffered = ""
      const line = async () => {
        while (!buffered.includes("\n")) {
          const chunk = await reader.read()
          if (chunk.done) throw new Error("Local HTTP server closed before reporting an event")
          buffered += decoder.decode(chunk.value, { stream: true })
        }
        const end = buffered.indexOf("\n")
        const value = buffered.slice(0, end).trim()
        buffered = buffered.slice(end + 1)
        return value
      }
      const port = yield* Effect.promise(line).pipe(Effect.timeout("3 seconds"))
      yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [http(`http://127.0.0.1:${port}/pending`)] })],
        Effect.gen(function* () {
          const worker = yield* stop().pipe(Effect.forkScoped)
          expect(yield* Effect.promise(line).pipe(Effect.timeout("3 seconds"))).toBe("entered")
          yield* Fiber.interrupt(worker)
          const closure = yield* Effect.promise(line).pipe(Effect.timeoutOption("1 second"))
          expect(closure).toMatchObject({ _tag: "Some", value: "closed" })
        }),
      )
    }),
  )

  for (const [condition, input, expected] of [
    ["Bash(git *)", "FOO=bar git push", true],
    ["Bash(git *)", "npm test && git push", true],
    ["Bash(git:*)", "git", true],
    ["Bash(git:*)", "github status", false],
    ["Bash(rm *)", "echo $(rm -rf /)", true],
    ["Bash(rm *)", "echo $(date)", false],
    ["Bash(rm *)", "echo `date`", false],
    ["Bash(rm *)", "echo `rm -rf /`", true],
    ["Bash(rm *)", "echo $(date); eval 'rm file'", true],
    ["Bash(rm *)", "echo $(date); $COMMAND", true],
    ["Bash(git push *)", "echo $(date)", true],
    ["Bash(rm *)", "echo 'rm -rf /'", false],
    ["Bash(GIT *)", "git status", false],
    ["Bash(echo \\\\*)", "echo '*'", true],
    ["Bash(echo \\\\*)", "echo anything", false],
    ["Bash(echo \\(ok\\))", "echo '(ok)'", true],
    ["Bash()", "pwd", true],
    ["Bash(*)", "pwd", true],
    ["Bash(git *) trailing", "git status", false],
    ["Bash(* run *)", "npm run", false],
    ["Bash(echo ?)", "echo '?'", true],
    ["Bash(echo ?)", "echo a", false],
    ["Read", "git status", false],
  ] as const) {
    it(`filters hook if ${condition} for ${input}`, () =>
      withHooks(
        [new ConfigHook.Matcher({ matcher: "Bash", hooks: [command("conditional-command", { if: condition })] })],
        preToolUse({ toolName: "bash", toolInput: { command: input } }).pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              expect(value.executions).toHaveLength(expected ? 1 : 0)
            }),
          ),
        ),
        [{}],
        "PreToolUse",
      ))
  }

  for (const [condition, file, expected] of [
    ["Edit(*.ts)", "src/entry.ts", true],
    ["Edit(src/**)", "src/entry.ts", true],
    ["Edit(src/**)", "nested/src/entry.ts", false],
    ["Edit(**/src/**)", "nested/src/entry.ts", true],
    ["Edit(src/**)", "src-old/entry.ts", false],
    ["Edit(*.ts)", "src/entry.js", false],
  ] as const) {
    it(`filters hook file condition ${condition} for ${file}`, () =>
      withHooks(
        [new ConfigHook.Matcher({ hooks: [command("conditional-file", { if: condition })] })],
        preToolUse({ toolName: "edit", toolInput: { path: path.resolve(file) } }).pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              expect(value.executions).toHaveLength(expected ? 1 : 0)
            }),
          ),
        ),
        [{}],
        "PreToolUse",
      ))
  }

  for (const event of [
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PermissionRequest",
    "PermissionDenied",
  ] as const) {
    it(`evaluates hook if on ${event}`, () =>
      withHooks(
        [new ConfigHook.Matcher({ hooks: [command("tool-event-condition", { if: "Bash(pwd)" })] })],
        Effect.gen(function* () {
          const hooks = yield* Hook.Service
          const input = { sessionID, toolName: "Bash", toolInput: { command: "pwd" }, toolUseID: "condition-call" }
          const value =
            event === "PreToolUse"
              ? yield* hooks.preToolUse(input)
              : event === "PostToolUse"
                ? yield* hooks.postToolUse({ ...input, toolResponse: {} })
                : event === "PostToolUseFailure"
                  ? yield* hooks.postToolUseFailure({ ...input, error: "failed" })
                  : event === "PermissionRequest"
                    ? yield* hooks.permissionRequest(input)
                    : yield* hooks.permissionDenied({ ...input, reason: "denied" })
          expect(value.executions).toHaveLength(1)
        }),
        [{}],
        event,
      ))
  }

  it("keeps registered and session hook conditions separate during deduplication", () =>
    withHooks(
      [],
      Effect.gen(function* () {
        const hooks = yield* Hook.Service
        yield* hooks.register({
          event: "PreToolUse",
          hooks: [command("same-conditional", { if: "Bash(git *)", statusMessage: "git" })],
        })
        yield* hooks.addSession({
          sessionID,
          event: "PreToolUse",
          hook: command("same-conditional", { if: "Bash(npm *)", statusMessage: "npm" }),
        })
        const value = yield* preToolUse({ toolInput: { command: "npm test" } })
        expect(value.executions).toMatchObject([{ command: "same-conditional", statusMessage: "npm" }])
        const both = yield* preToolUse({ toolInput: { command: "git status && npm test" } })
        expect(both.executions).toHaveLength(2)
      }),
    ))

  it("uses current cwd and Claude file_path for conditional file hooks", () =>
    withHooks(
      [new ConfigHook.Matcher({ hooks: [command("cwd-condition", { if: "Read(src/**)" })] })],
      Effect.gen(function* () {
        const matching = yield* preToolUse({ toolName: "read", toolInput: { file_path: "src/读取.ts" } })
        expect(matching.executions).toHaveLength(1)
        const sibling = yield* preToolUse({ toolName: "read", toolInput: { file_path: "../src/读取.ts" } })
        expect(sibling.executions).toHaveLength(0)
      }),
      [{}],
      "PreToolUse",
      path.join(process.cwd(), "nested"),
    ))

  for (const tool of ["Glob", "Grep"]) {
    it(`matches ${tool} conditions against the search pattern`, () =>
      withHooks(
        [new ConfigHook.Matcher({ hooks: [command("search-condition", { if: `${tool}(*secret*)` })] })],
        Effect.gen(function* () {
          expect(
            (yield* preToolUse({ toolName: tool.toLowerCase(), toolInput: { pattern: "**/secret*" } })).executions,
          ).toHaveLength(1)
          expect(
            (yield* preToolUse({ toolName: tool.toLowerCase(), toolInput: { pattern: "public" } })).executions,
          ).toHaveLength(0)
        }),
        [{}],
        "PreToolUse",
      ))
  }

  live("applies if consistently to command, prompt, agent, and real HTTP hooks", () =>
    Effect.gen(function* () {
      const requests: string[] = []
      const evaluated: string[] = []
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(request) {
              requests.push(await request.text())
              return Response.json({})
            },
          }),
        ),
        (server) => Effect.sync(() => server.stop(true)),
      )
      yield* withHooks(
        [
          new ConfigHook.Matcher({
            hooks: [
              command("all-types", { if: "Bash(git *)" }),
              prompt("all-types", { if: "Bash(git *)" }),
              agent("all-types", { if: "Bash(git *)" }),
              http(`http://127.0.0.1:${server.port}/hook`, { if: "Bash(git *)" }),
            ],
          }),
        ],
        Effect.gen(function* () {
          const evaluatePrompt = () =>
            Effect.sync(() => {
              evaluated.push("prompt")
              return '{"ok":true}'
            })
          const evaluateAgent = () =>
            Effect.sync(() => {
              evaluated.push("agent")
              return { ok: true }
            })
          expect(
            (yield* preToolUse({ toolInput: { command: "pwd" }, evaluatePrompt, evaluateAgent })).executions,
          ).toHaveLength(0)
          expect(requests).toHaveLength(0)
          expect(evaluated).toHaveLength(0)
          const result = yield* preToolUse({ toolInput: { command: "git status" }, evaluatePrompt, evaluateAgent })
          expect(result.executions).toHaveLength(4)
          expect(result.executions.every((execution) => execution.outcome === "success")).toBeTrue()
          expect(requests).toHaveLength(1)
          expect(evaluated.toSorted()).toEqual(["agent", "prompt"])
        }),
        [{}],
        "PreToolUse",
      )
    }),
  )

  for (const settings of [[true], [false, true], [true, false]]) {
    it(`respects disableAllHooks precedence ${settings.join(" then ")}`, () => {
      const observed: string[] = []
      commands.set("disabled-config", () =>
        Effect.sync(() => {
          observed.push("command")
          return result()
        }),
      )
      return withHooks(
        [new ConfigHook.Matcher({ hooks: [command("disabled-config")] })],
        Effect.gen(function* () {
          const hooks = yield* Hook.Service
          yield* hooks.register({
            hooks: [
              {
                type: "callback",
                callback: () => {
                  observed.push("callback")
                  return {}
                },
              },
            ],
          })
          yield* hooks.addSession({
            sessionID,
            hook: {
              type: "callback",
              callback: () => {
                observed.push("session")
                return {}
              },
            },
          })
          const value = yield* stop()
          expect(value.executions).toHaveLength(settings.at(-1) ? 0 : 3)
          expect(observed.toSorted()).toEqual(settings.at(-1) ? [] : ["callback", "command", "session"])
          expect(hooks.hasStop).toBe(!settings.at(-1))
        }),
        settings.map((disableAllHooks) => ({ disableAllHooks })),
      )
    })
  }

  for (const [name, stdout] of [
    ["empty JSON", "{}"],
    [
      "allow JSON",
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }),
    ],
    ["invalid schema", JSON.stringify({ continue: "yes" })],
    [
      "wrong event",
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "wrong" } }),
    ],
  ]) {
    it(`exit 2 still blocks PreToolUse with ${name}`, () => {
      commands.set("exit-two", () => Effect.succeed(result({ exitCode: 2, stdout, stderr: "policy rejected" })))
      return withHooks(
        [new ConfigHook.Matcher({ hooks: [command("exit-two")] })],
        preToolUse().pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              expect(value.permissionDecision).toBe("deny")
              expect(value.blockingErrors).toEqual(["[exit-two]: policy rejected"])
              expect(value.executions).toMatchObject([{ exitCode: 2, outcome: "blocking" }])
            }),
          ),
        ),
        [{}],
        "PreToolUse",
      )
    })
  }

  it("keeps valid exit-2 JSON context and prefers its blocking reason", () => {
    commands.set("exit-two-fields", () =>
      Effect.succeed(
        result({
          exitCode: 2,
          stderr: "fallback reason",
          stdout: JSON.stringify({
            systemMessage: "review notice",
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: "JSON policy rejected",
              additionalContext: "specific context",
            },
          }),
        }),
      ),
    )
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("exit-two-fields")] })],
      preToolUse().pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            expect(value.permissionDecision).toBe("deny")
            expect(value.blockingErrors).toEqual(["JSON policy rejected"])
            expect(value.additionalContexts).toEqual(["specific context"])
            expect(value.executions[0]?.systemMessage).toBe("review notice")
          }),
        ),
      ),
      [{}],
      "PreToolUse",
    )
  })

  it("honors valid allow JSON on other nonzero exits", () => {
    commands.set("exit-seven", () =>
      Effect.succeed(
        result({
          exitCode: 7,
          stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }),
        }),
      ),
    )
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("exit-seven")] })],
      preToolUse().pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            expect(value.permissionDecision).toBe("allow")
            expect(value.blockingErrors).toEqual([])
            expect(value.executions[0]?.outcome).toBe("success")
          }),
        ),
      ),
      [{}],
      "PreToolUse",
    )
  })

  it("applies PreToolUse input changes, context, and deny-over-allow precedence", () => {
    commands.set("allow", () =>
      Effect.succeed(
        result({
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "allow",
              permissionDecisionReason: "wrapper approved",
              updatedInput: { command: "pwd -P" },
              additionalContext: "run from the canonical directory",
            },
          }),
        }),
      ),
    )
    commands.set("deny", () =>
      Effect.succeed(
        result({
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: "policy denied",
            },
          }),
        }),
      ),
    )
    return withHooks(
      [new ConfigHook.Matcher({ matcher: "Bash", hooks: [command("allow"), command("deny")] })],
      Effect.gen(function* () {
        const value = yield* preToolUse({
          transcriptPath: "C:/transcripts/session.jsonl",
          agentID: "agent-1",
          agentType: "general",
        })
        expect(value).toMatchObject({
          permissionDecision: "deny",
          permissionDecisionReason: "policy denied",
          updatedInput: { command: "pwd -P" },
          additionalContexts: ["run from the canonical directory"],
          blockingErrors: ["policy denied"],
        })
        const payload = JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())
        expect(payload).toMatchObject({
          session_id: sessionID,
          transcript_path: "C:/transcripts/session.jsonl",
          agent_id: "agent-1",
          agent_type: "general",
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "pwd" },
          tool_use_id: "tool-1",
        })
      }),
      [{}],
      "PreToolUse",
    )
  })

  it("returns PostToolUse MCP replacement and PostToolUseFailure context", () => {
    commands.set("replace", () =>
      Effect.succeed(
        result({
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PostToolUse",
              updatedMCPToolOutput: { content: "replacement" },
              additionalContext: "replacement audited",
            },
          }),
        }),
      ),
    )
    commands.set("failure-context", () =>
      Effect.succeed(
        result({
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PostToolUseFailure",
              additionalContext: "inspect the failed command",
            },
          }),
        }),
      ),
    )
    return Effect.gen(function* () {
      const success = yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "mcp__server__lookup", hooks: [command("replace")] })],
        postToolUse(),
        [{}],
        "PostToolUse",
      )
      expect(success).toMatchObject({
        updatedMCPToolOutput: { content: "replacement" },
        additionalContexts: ["replacement audited"],
      })
      const failure = yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "Bash", hooks: [command("failure-context")] })],
        postToolUseFailure({ isInterrupt: true }),
        [{}],
        "PostToolUseFailure",
      )
      expect(failure.additionalContexts).toEqual(["inspect the failed command"])
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "PostToolUseFailure",
        error: "exit 1",
        is_interrupt: true,
      })
    })
  })

  it("returns PermissionDenied retry and the exact PermissionRequest decision", () => {
    commands.set("retry", () =>
      Effect.succeed(
        result({
          stdout: JSON.stringify({
            hookSpecificOutput: { hookEventName: "PermissionDenied", retry: true },
          }),
        }),
      ),
    )
    commands.set("permission", () =>
      Effect.succeed(
        result({
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PermissionRequest",
              decision: {
                behavior: "allow",
                updatedInput: { command: "git status --short" },
                updatedPermissions: [
                  {
                    type: "addRules",
                    rules: [{ toolName: "Bash", ruleContent: "git status:*" }],
                    behavior: "allow",
                    destination: "session",
                  },
                ],
              },
            },
          }),
        }),
      ),
    )
    return Effect.gen(function* () {
      expect(
        yield* withHooks(
          [new ConfigHook.Matcher({ matcher: "Bash", hooks: [command("retry")] })],
          permissionDenied(),
          [{}],
          "PermissionDenied",
        ),
      ).toMatchObject({ retry: true })
      const requested = yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "Bash", hooks: [command("permission")] })],
        permissionRequest(),
        [{}],
        "PermissionRequest",
      )
      expect(requested.decision).toEqual({
        behavior: "allow",
        updatedInput: { command: "git status --short" },
        updatedPermissions: [
          {
            type: "addRules",
            rules: [{ toolName: "Bash", ruleContent: "git status:*" }],
            behavior: "allow",
            destination: "session",
          },
        ],
      })
    })
  })

  it("runs Notification hooks with Claude notification fields", () => {
    commands.set("notification", () =>
      Effect.succeed(
        result({
          stdout: JSON.stringify({
            hookSpecificOutput: { hookEventName: "Notification", additionalContext: "notification context" },
          }),
        }),
      ),
    )
    return Effect.gen(function* () {
      const output = yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "task", hooks: [command("notification")] })],
        notification(),
        [{}],
        "Notification",
      )
      expect(output.additionalContexts).toEqual(["notification context"])
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "Notification",
        message: "Background task completed",
        title: "Task",
        notification_type: "task",
      })
    })
  })

  for (const [event, invoke] of [
    ["Setup", setup],
    ["SessionStart", sessionStart],
    ["CwdChanged", cwdChanged],
    ["FileChanged", fileChanged],
  ] as const) {
    it(`invalidates ${event} environment after an asynchronous command completes`, () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>()
        const completed = yield* Deferred.make<Hook.AsyncCompletion>()
        commands.set("environment-async", () => Deferred.await(release).pipe(Effect.as(result())))
        yield* withHooks(
          [new ConfigHook.Matcher({ hooks: [command("environment-async", { async: true })] })],
          Effect.gen(function* () {
            yield* invoke({ onAsyncComplete: (completion) => Deferred.succeed(completed, completion) })
            expect(sessionEnvironmentInvalidations).toEqual([])
            yield* Deferred.succeed(release, undefined)
            yield* Deferred.await(completed)
            expect(sessionEnvironmentInvalidations).toEqual([sessionID])
          }),
          [{}],
          event,
        )
      }))
  }

  it("runs Setup hooks with the Claude init trigger", () => {
    commands.set("setup", () =>
      Effect.succeed(
        result({
          stdout: JSON.stringify({
            hookSpecificOutput: { hookEventName: "Setup", additionalContext: "setup context" },
          }),
        }),
      ),
    )
    return Effect.gen(function* () {
      const output = yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "init", hooks: [command("setup")] })],
        setup(),
        [{}],
        "Setup",
      )
      expect(output.additionalContexts).toEqual(["setup context"])
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "Setup",
        trigger: "init",
      })
      const setupCall = calls.find(
        (call) => call.command._tag === "StandardCommand" && call.command.command === "setup",
      )
      if (setupCall?.command._tag !== "StandardCommand") throw new Error("Setup hook was not spawned")
      expect(setupCall.command.options.env).toMatchObject({
        CLAUDE_ENV_FILE: `session-env/${sessionID}/setup-hook-0.sh`,
      })
    })
  })

  it("runs StopFailure hooks with the provider error payload", () => {
    commands.set("stop-failure", () => Effect.succeed(result()))
    return Effect.gen(function* () {
      yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "provider failed", hooks: [command("stop-failure")] })],
        stopFailure(),
        [{}],
        "StopFailure",
      )
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "StopFailure",
        error: "provider failed",
        error_details: "capacity exhausted",
      })
    })
  })

  it("runs SessionEnd hooks with the exit reason", () => {
    commands.set("session-end", () => Effect.succeed(result()))
    return Effect.gen(function* () {
      yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "clear", hooks: [command("session-end")] })],
        sessionEnd(),
        [{}],
        "SessionEnd",
      )
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "SessionEnd",
        reason: "clear",
      })
    })
  })

  it("runs ConfigChange hooks with the Claude source and file path", () => {
    commands.set("config-change", () => Effect.succeed(result()))
    return Effect.gen(function* () {
      yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "project_settings", hooks: [command("config-change")] })],
        configChange(),
        [{}],
        "ConfigChange",
      )
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "ConfigChange",
        source: "project_settings",
        file_path: "/repo/.stodex/config.json",
      })
    })
  })

  it("runs InstructionsLoaded hooks with Claude memory and load metadata", () => {
    commands.set("instructions-loaded", () => Effect.succeed(result()))
    return Effect.gen(function* () {
      yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "session_start", hooks: [command("instructions-loaded")] })],
        Effect.gen(function* () {
          const hooks = yield* Hook.Service
          expect(hooks.hasInstructionsLoaded?.(sessionID)).toBeTrue()
          yield* instructionsLoaded({ globs: ["src/**"], triggerFilePath: "/repo/src/index.ts" })
        }),
        [{}],
        "InstructionsLoaded",
      )
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "InstructionsLoaded",
        file_path: "/repo/CLAUDE.md",
        memory_type: "Project",
        load_reason: "session_start",
        globs: ["src/**"],
        trigger_file_path: "/repo/src/index.ts",
      })
    })
  })

  it("observes session InstructionsLoaded registration and removal without caching absence", () =>
    withHooks([], Effect.gen(function* () {
      const hooks = yield* Hook.Service
      const hook = command("instructions-loaded")
      expect(hooks.hasInstructionsLoaded?.(sessionID)).toBeFalse()
      yield* hooks.addSession({ sessionID, event: "InstructionsLoaded", hook, matcher: "include" })
      expect(hooks.hasInstructionsLoaded?.(sessionID)).toBeTrue()
      expect(hooks.hasInstructionsLoaded?.(SessionV2.ID.make("ses_hook_other"))).toBeFalse()
      yield* hooks.removeSession({ sessionID, hook })
      expect(hooks.hasInstructionsLoaded?.(sessionID)).toBeFalse()
    })),
  )

  it("runs CwdChanged and FileChanged hooks with Claude environment payloads", () => {
    commands.set("cwd-changed", () => Effect.succeed(result()))
    commands.set("file-changed", () => Effect.succeed(result()))
    return Effect.gen(function* () {
      yield* withHooks([new ConfigHook.Matcher({ hooks: [command("cwd-changed")] })], cwdChanged(), [{}], "CwdChanged")
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "CwdChanged",
        old_cwd: "/repo/old",
        new_cwd: "/repo/new",
      })
      const cwdChangedCall = calls.find(
        (call) => call.command._tag === "StandardCommand" && call.command.command === "cwd-changed",
      )
      if (cwdChangedCall?.command._tag !== "StandardCommand") throw new Error("CwdChanged hook was not spawned")
      expect(cwdChangedCall.command.options.env).toMatchObject({
        CLAUDE_ENV_FILE: `session-env/${sessionID}/cwdchanged-hook-0.sh`,
      })
      yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("file-changed")] })],
        fileChanged({ event: "add" }),
        [{}],
        "FileChanged",
      )
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "FileChanged",
        file_path: "/repo/src/index.ts",
        event: "add",
      })
      const fileChangedCall = calls.find(
        (call) => call.command._tag === "StandardCommand" && call.command.command === "file-changed",
      )
      if (fileChangedCall?.command._tag !== "StandardCommand") throw new Error("FileChanged hook was not spawned")
      expect(fileChangedCall.command.options.env).toMatchObject({
        CLAUDE_ENV_FILE: `session-env/${sessionID}/filechanged-hook-0.sh`,
      })
    })
  })

  it("runs CwdChanged hooks from the Session-owned physical cwd", () => {
    commands.set("cwd-session", () => Effect.succeed(result()))
    const expected = realpathSync(path.join(process.cwd(), ".."))
    return Effect.gen(function* () {
      yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("cwd-session")] })],
        Hook.Service.use((hooks) => hooks.cwdChanged!({ sessionID, oldCwd: process.cwd(), newCwd: expected })),
        [{}],
        "CwdChanged",
        expected,
      )
      const call = calls.find((item) => item.command._tag === "StandardCommand" && item.options?.stdin !== undefined)
      if (call?.command._tag !== "StandardCommand") throw new Error("missing command hook")
      expect(call.command.options.cwd).toBe(expected)
      expect(JSON.parse(String(call.options?.stdin).trim())).toMatchObject({
        cwd: expected,
        hook_event_name: "CwdChanged",
        old_cwd: process.cwd(),
        new_cwd: expected,
      })
    })
  })

  it("runs Elicitation and ElicitationResult hooks with MCP payloads", () => {
    commands.set("elicitation", () => Effect.succeed(result()))
    commands.set("elicitation-result", () => Effect.succeed(result()))
    return Effect.gen(function* () {
      yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "example", hooks: [command("elicitation")] })],
        elicitation(),
        [{}],
        "Elicitation",
      )
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "Elicitation",
        mcp_server_name: "example",
        message: "Authorize access",
        mode: "form",
        requested_schema: { type: "object" },
      })
      yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "example", hooks: [command("elicitation-result")] })],
        elicitationResult(),
        [{}],
        "ElicitationResult",
      )
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "ElicitationResult",
        mcp_server_name: "example",
        action: "accept",
        content: { code: "ok" },
      })
    })
  })

  it("runs TeammateIdle hooks with Claude team identity", () => {
    commands.set("teammate-idle", () => Effect.succeed(result()))
    return Effect.gen(function* () {
      yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("teammate-idle")] })],
        teammateIdle(),
        [{}],
        "TeammateIdle",
      )
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "TeammateIdle",
        teammate_name: "worker-1",
        team_name: "review",
      })
    })
  })

  it("preserves TeammateIdle continue:false and its reason for the execution owner", () => {
    commands.set("teammate-stop", () =>
      Effect.succeed(
        result({
          stdout: JSON.stringify({ continue: false, stopReason: "Stop this teammate" }),
        }),
      ),
    )
    return Effect.gen(function* () {
      const output = yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("teammate-stop")] })],
        teammateIdle(),
        [{}],
        "TeammateIdle",
      )
      expect(output.executions).toMatchObject([{ preventContinuation: true, stopReason: "Stop this teammate" }])
    })
  })

  it("runs WorktreeCreate and WorktreeRemove hooks with Claude worktree payloads", () => {
    commands.set("worktree-create", () =>
      Effect.succeed(
        result({
          stdout: JSON.stringify({
            hookSpecificOutput: { hookEventName: "WorktreeCreate", worktreePath: "/tmp/custom" },
          }),
        }),
      ),
    )
    commands.set("worktree-remove", () => Effect.succeed(result()))
    return Effect.gen(function* () {
      const created = yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("worktree-create")] })],
        worktreeCreate(),
        [{}],
        "WorktreeCreate",
      )
      expect(created.worktreePath).toBe("/tmp/custom")
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "WorktreeCreate",
        name: "feature-a",
      })
      yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("worktree-remove")] })],
        worktreeRemove(),
        [{}],
        "WorktreeRemove",
      )
      expect(JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())).toMatchObject({
        hook_event_name: "WorktreeRemove",
        worktree_path: "/tmp/feature-a",
      })
    })
  })

  it("rejects WorktreeCreate JSON paths when a command exits nonzero", () => {
    commands.set("worktree-nonzero", () =>
      Effect.succeed(
        result({
          exitCode: 7,
          stderr: "creation failed",
          stdout: JSON.stringify({
            hookSpecificOutput: { hookEventName: "WorktreeCreate", worktreePath: "/tmp/custom" },
          }),
        }),
      ),
    )
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("worktree-nonzero")] })],
      worktreeCreate().pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            expect(value.worktreePath).toBeUndefined()
            expect(value.executions[0]?.outcome).not.toBe("success")
          }),
        ),
      ),
      [{}],
      "WorktreeCreate",
    )
  })

  it("ignores elicitation acceptance from exit-2 hooks while retaining universal JSON fields", () => {
    commands.set("elicitation-exit-two", () =>
      Effect.succeed(
        result({
          exitCode: 2,
          stderr: "elicitation rejected",
          stdout: JSON.stringify({
            systemMessage: "notice",
            hookSpecificOutput: { hookEventName: "Elicitation", action: "accept", content: { answer: "yes" } },
          }),
        }),
      ),
    )
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("elicitation-exit-two")] })],
      elicitation().pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            expect(value.response).toBeUndefined()
            expect(value.blockingErrors).toEqual(["[elicitation-exit-two]: elicitation rejected"])
            expect(value.executions[0]?.systemMessage).toBe("notice")
          }),
        ),
      ),
      [{}],
      "Elicitation",
    )
  })

  it("runs SubagentStart and SubagentStop hooks with child agent identity", () => {
    commands.set("subagent-start", () => Effect.succeed(result()))
    commands.set("subagent-stop", () => Effect.succeed(result()))
    return Effect.gen(function* () {
      yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "explore", hooks: [command("subagent-start")] })],
        subagentStart(),
        [{}],
        "SubagentStart",
      )
      yield* withHooks(
        [new ConfigHook.Matcher({ matcher: "explore", hooks: [command("subagent-stop")] })],
        subagentStop(),
        [{}],
        "SubagentStop",
      )
      const input = JSON.parse(String(calls.find((call) => call.options?.stdin)?.options?.stdin).trim())
      expect(input).toMatchObject({ hook_event_name: "SubagentStop", agent_id: "agent-1", agent_type: "explore" })
    })
  })
})

describe.serial("Claude Stop command hooks", () => {
  it("sends the Claude Stop JSON input with a trailing newline", () => {
    commands.set("echo hook", () => Effect.succeed(result({ stdout: "ok" })))
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("echo hook")] })],
      Effect.gen(function* () {
        const value = yield* stop()
        expect(value.executions).toMatchObject([{ command: "echo hook", outcome: "success", stdout: "ok" }])
        const call = calls.findLast(
          (item) => item.command._tag === "StandardCommand" && item.command.command === "echo hook",
        )
        expect(call).toBeDefined()
        expect(call!.options?.stdin).toEndWith("\n")
        expect(JSON.parse(String(call!.options?.stdin).trim())).toMatchObject({
          session_id: sessionID,
          cwd: process.cwd(),
          hook_event_name: "Stop",
          stop_hook_active: false,
          last_assistant_message: "done",
        })
      }),
    )
  })

  it("turns exit code 2 stderr into blocking feedback", () => {
    commands.set("check", () => Effect.succeed(result({ exitCode: 2, stderr: "keep working" })))
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("check")] })],
      stop().pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            expect(value.blockingErrors).toEqual(["[check]: keep working"])
            expect(value.preventContinuation).toBeFalse()
          }),
        ),
      ),
    )
  })

  it("honors JSON block and continue false independently of exit status", () => {
    const outputs = new Map([
      ["json-block", result({ stdout: JSON.stringify({ decision: "block", reason: "not finished" }) })],
      ["json-stop", result({ exitCode: 2, stdout: JSON.stringify({ continue: false, stopReason: "done enough" }) })],
    ])
    for (const [name, output] of outputs) commands.set(name, () => Effect.succeed(output))
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("json-block"), command("json-stop")] })],
      stop().pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            expect(value.preventContinuation).toBeTrue()
            expect(value.stopReason).toBe("done enough")
            expect(value.blockingErrors).toEqual([])
            expect(value.executions.map((execution) => execution.outcome)).toEqual(["blocking", "blocking"])
          }),
        ),
      ),
    )
  })

  it("treats invalid JSON schema and other non-zero exits as non-blocking errors", () => {
    const outputs = new Map([
      ["invalid", result({ stdout: JSON.stringify({ continue: "yes" }) })],
      ["failure", result({ exitCode: 7, stderr: "broken" })],
    ])
    for (const [name, output] of outputs) commands.set(name, () => Effect.succeed(output))
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("invalid"), command("failure")] })],
      stop().pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            expect(value.executions.map((execution) => execution.outcome)).toEqual([
              "non_blocking_error",
              "non_blocking_error",
            ])
            expect(value.blockingErrors).toEqual([])
          }),
        ),
      ),
    )
  })

  it("reports timeout and abort without creating blocking feedback", () => {
    const controller = new AbortController()
    commands.set("slow", () =>
      Effect.fail(new AppProcess.AppProcessError({ command: "slow", cause: new Error("Timed out") })),
    )
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("slow", { timeout: 0.01 })] })],
      Effect.gen(function* () {
        const timeout = yield* stop()
        expect(timeout.executions).toMatchObject([{ outcome: "non_blocking_error" }])
        controller.abort()
        const aborted = yield* stop({ signal: controller.signal })
        expect(aborted).toMatchObject({ executions: [], blockingErrors: [], preventContinuation: true, aborted: true })
      }),
    )
  })

  it("deduplicates with the last definition and skips if conditions for Stop", () => {
    commands.set("same", () => Effect.succeed(result()))
    commands.set("skip", () => Effect.succeed(result()))
    return withHooks(
      [
        new ConfigHook.Matcher({ hooks: [command("same", { statusMessage: "old" })] }),
        new ConfigHook.Matcher({
          hooks: [command("same", { statusMessage: "new" }), command("skip", { if: "Bash(*)" })],
        }),
      ],
      stop().pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            expect(value.executions).toMatchObject([{ command: "same", statusMessage: "new" }])
            expect(
              calls.filter((item) => item.command._tag === "StandardCommand" && item.command.command === "same"),
            ).toHaveLength(1)
            expect(
              calls.some((item) => item.command._tag === "StandardCommand" && item.command.command === "skip"),
            ).toBeFalse()
          }),
        ),
      ),
    )
  })

  it("decodes Claude mixed hook settings without dropping command hooks", () =>
    Effect.gen(function* () {
      const decoded = Schema.decodeUnknownSync(ConfigHook.Info)({
        Stop: [
          {
            hooks: [
              { type: "prompt", prompt: "review $ARGUMENTS", model: "claude-haiku" },
              { type: "agent", prompt: "verify the result", timeout: 60 },
              {
                type: "http",
                url: "https://example.com/hook",
                headers: { Authorization: "Bearer $TOKEN" },
                allowedEnvVars: ["TOKEN"],
              },
              { type: "command", command: "mixed-command" },
            ],
          },
        ],
      })
      expect(decoded.Stop?.[0]?.hooks.map((hook) => hook.type)).toEqual(["prompt", "agent", "http", "command"])
      commands.set("mixed-command", () => Effect.succeed(result()))
      const value = yield* withHooks(decoded.Stop ?? [], stop({ evaluatePrompt: () => Effect.succeed('{"ok":true}') }))
      expect(value.executions).toContainEqual(expect.objectContaining({ command: "mixed-command", outcome: "success" }))
      expect(value.executions).toContainEqual(
        expect.objectContaining({ command: "review $ARGUMENTS", outcome: "success" }),
      )
    }))

  it("preserves every Claude hook event from settings", () =>
    Effect.sync(() => {
      const decoded = Schema.decodeUnknownSync(ConfigHook.Info)(
        Object.fromEntries(Hook.Events.map((event) => [event, [{ hooks: [{ type: "command", command: event }] }]])),
      )
      expect(Object.keys(decoded)).toEqual([...Hook.Events])
      expect(
        Object.values(decoded).every((matchers) => matchers?.length === 1 && matchers[0]?.hooks[0]?.type === "command"),
      ).toBeTrue()
    }))

  it("executes matching hooks concurrently and collects completion order", () => {
    return Effect.gen(function* () {
      let active = 0
      let maxActive = 0
      const run: AppProcess.Interface["run"] = (value) =>
        Effect.gen(function* () {
          const name = value._tag === "StandardCommand" ? value.command : ""
          active++
          maxActive = Math.max(maxActive, active)
          yield* Effect.forEach(Array.from({ length: name === "first" ? 20 : 1 }), () => Effect.yieldNow, {
            discard: true,
          })
          return result({ stdout: name })
        }).pipe(Effect.ensuring(Effect.sync(() => active--)))
      commands.set("first", run)
      commands.set("second", run)
      const value = yield* withHooks([new ConfigHook.Matcher({ hooks: [command("first"), command("second")] })], stop())
      expect(maxActive).toBe(2)
      expect(value.executions.map((execution) => execution.command)).toEqual(["second", "first"])
    })
  })

  it("publishes every Claude progress record before starting hook execution", () => {
    const order: string[] = []
    commands.set("first", () =>
      Effect.sync(() => {
        order.push("execute:first")
        return result()
      }),
    )
    commands.set("second", () =>
      Effect.sync(() => {
        order.push("execute:second")
        return result()
      }),
    )
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("first", { statusMessage: "checking" }), command("second")] })],
      Effect.gen(function* () {
        yield* stop({
          onProgress: (progress) =>
            Effect.sync(() => order.push(`progress:${progress.command}:${progress.statusMessage ?? ""}`)),
        })
        expect(order.slice(0, 2)).toEqual(["progress:first:checking", "progress:second:"])
        expect(order.slice(2).toSorted()).toEqual(["execute:first", "execute:second"])
      }),
    )
  })

  it("publishes Claude command hook started and response lifecycle fields", () => {
    commands.set("lifecycle", () => Effect.succeed(result({ stdout: "out", stderr: "err" })))
    return withHooks(
      [new ConfigHook.Matcher({ matcher: "manual", hooks: [command("lifecycle")] })],
      Effect.gen(function* () {
        const value = yield* preCompact()
        expect(value.executions).toMatchObject([
          {
            hookName: "PreCompact:manual",
            hookEvent: "PreCompact",
            command: "lifecycle",
            outcome: "success",
          },
        ])
        expect(lifecycleEvents.map((event) => event.type)).toEqual([
          "session.next.hook.started",
          "session.next.hook.response",
        ])
        const started = lifecycleEvents[0]!
        const response = lifecycleEvents[1]!
        expect(started.data).toMatchObject({
          sessionID,
          hookName: "PreCompact:manual",
          hookEvent: "PreCompact",
        })
        expect(response.data).toMatchObject({
          sessionID,
          hookID: (started.data as { hookID: string }).hookID,
          hookName: "PreCompact:manual",
          hookEvent: "PreCompact",
          stdout: "out",
          stderr: "err",
          output: "outerr",
          exitCode: 0,
          outcome: "success",
        })
      }),
      [{}],
      "PreCompact",
    )
  })

  it("associates Claude tool hook lifecycle events with the tool use", () => {
    commands.set("tool-lifecycle", () => Effect.succeed(result()))
    return withHooks(
      [new ConfigHook.Matcher({ matcher: "Bash", hooks: [command("tool-lifecycle")] })],
      Effect.gen(function* () {
        const value = yield* preToolUse({ toolUseID: "tool-lifecycle-id" })
        expect(value.executions).toMatchObject([
          {
            hookName: "PreToolUse:Bash",
            hookEvent: "PreToolUse",
            toolUseID: "tool-lifecycle-id",
          },
        ])
        expect(lifecycleEvents.map((event) => event.type)).toEqual([
          "session.next.hook.started",
          "session.next.hook.response",
        ])
        expect(lifecycleEvents[0]?.data).toMatchObject({
          hookEvent: "PreToolUse",
          toolUseID: "tool-lifecycle-id",
        })
        expect(lifecycleEvents[1]?.data).toMatchObject({
          hookEvent: "PreToolUse",
          toolUseID: "tool-lifecycle-id",
        })
      }),
      [{}],
      "PreToolUse",
    )
  })

  it("publishes changed command hook output at Claude's one-second progress cadence", () =>
    Effect.gen(function* () {
      const running = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const progress = yield* Deferred.make<{ readonly type: string; readonly data: unknown }>()
      commands.set("streaming", (_command, options) =>
        Effect.sync(() => {
          options?.onStdout?.(Buffer.from("working\n"))
          return Deferred.doneUnsafe(running, Effect.void)
        }).pipe(Effect.andThen(Deferred.await(release)), Effect.as(result())),
      )
      yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("streaming")] })],
        Effect.gen(function* () {
          lifecycleObserver = (event) => {
            if (event.type === "session.next.hook.progress") Deferred.doneUnsafe(progress, Effect.succeed(event))
          }
          const fiber = yield* stop().pipe(Effect.forkChild)
          yield* Deferred.await(running)
          yield* TestClock.adjust(Duration.seconds(1))
          expect((yield* Deferred.await(progress)).data).toMatchObject({
            sessionID,
            hookName: "Stop",
            hookEvent: "Stop",
            stdout: "working\n",
            stderr: "",
            output: "working\n",
          })
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(fiber)
          lifecycleObserver = undefined
        }),
      )
    }))

  it("keeps background output inside its encoded session directory", () =>
    Effect.gen(function* () {
      const completed = yield* Deferred.make<Hook.AsyncCompletion>()
      const id = SessionV2.ID.make(`ses_review_${crypto.randomUUID()}/../ses_output_${crypto.randomUUID()}.`)
      commands.set("session-output", () => Effect.succeed(result({ stdout: "isolated output\n" })))
      yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("session-output", { async: true })] })],
        Effect.gen(function* () {
          yield* stop({ sessionID: id, onAsyncComplete: (completion) => Deferred.succeed(completed, completion) })
          const completion = yield* Deferred.await(completed)
          const file = completion.execution.stdout.split("Full output saved to: ")[1]!
          const relative = path.relative(path.join(Global.Path.tmp, "hook-output"), file)
          expect(path.isAbsolute(relative) || relative.split(path.sep).includes("..")).toBeFalse()
          const content = yield* Effect.promise(() => Bun.file(file).text())
          yield* Effect.promise(() => Bun.file(file).delete())
          expect(content).toBe("isolated output\n")
          expect(path.dirname(file)).toBe(
            path.join(Global.Path.tmp, "hook-output", encodeURIComponent(id).replace(/\./g, "%2E")),
          )
        }),
      )
    }))

  it("returns immediately for configured async hooks and reports their eventual completion", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const completed = yield* Deferred.make<Hook.AsyncCompletion>()
      commands.set("background", () =>
        Deferred.await(release).pipe(
          Effect.as(result({ stdout: `complete\n${JSON.stringify({ systemMessage: "background context" })}\n` })),
        ),
      )
      yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("background", { async: true })] })],
        Effect.gen(function* () {
          const value = yield* stop({ onAsyncComplete: (completion) => Deferred.succeed(completed, completion) })
          expect(value.executions).toMatchObject([
            { command: "background", outcome: "success", backgrounded: true, asyncRewake: false },
          ])
          expect(lifecycleEvents.map((event) => event.type)).toEqual(["session.next.hook.started"])
          yield* Deferred.succeed(release, undefined)
          expect(yield* Deferred.await(completed)).toMatchObject({
            asyncRewake: false,
            execution: {
              command: "background",
              outcome: "success",
              systemMessage: "background context",
            },
          })
          expect(lifecycleEvents.map((event) => event.type)).toEqual([
            "session.next.hook.started",
            "session.next.hook.response",
          ])
          expect(lifecycleEvents[1]?.data).toMatchObject({
            hookID: (lifecycleEvents[0]?.data as { hookID: string }).hookID,
            hookName: "Stop",
            hookEvent: "Stop",
            outcome: "success",
          })
        }),
      )
    }))

  it("rewakes only for asyncRewake exit code 2 and preserves Claude feedback text", () =>
    Effect.gen(function* () {
      const completed = yield* Deferred.make<Hook.AsyncCompletion>()
      commands.set("check-later", () => Effect.succeed(result({ exitCode: 2, stderr: "continue the task" })))
      yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("check-later", { asyncRewake: true })] })],
        Effect.gen(function* () {
          const value = yield* stop({ onAsyncComplete: (completion) => Deferred.succeed(completed, completion) })
          expect(value).toMatchObject({ blockingErrors: [], preventContinuation: false })
          expect(value.executions).toMatchObject([{ backgrounded: true, asyncRewake: true }])
          expect(yield* Deferred.await(completed)).toMatchObject({
            asyncRewake: true,
            rewake: 'Stop hook blocking error from command "check-later": continue the task',
            execution: { outcome: "non_blocking_error", exitCode: 2 },
          })
        }),
      )
    }))

  it("backgrounds after the Claude async response appears on the first stdout line", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const completed = yield* Deferred.make<Hook.AsyncCompletion>()
      commands.set("dynamic-background", (_command, options) =>
        Effect.sync(() => options?.onStdout?.(Buffer.from('{"async":true}\nstarted\n'))).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(
            result({
              stdout:
                'complete\n{"systemMessage":"dynamic context","hookSpecificOutput":{"hookEventName":"Notification","additionalContext":"dynamic additional context"}}\n',
            }),
          ),
        ),
      )
      yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("dynamic-background")] })],
        Effect.gen(function* () {
          const value = yield* stop({ onAsyncComplete: (completion) => Deferred.succeed(completed, completion) })
          expect(value.executions).toMatchObject([
            { command: "dynamic-background", outcome: "success", backgrounded: true, asyncRewake: false },
          ])
          expect(yield* Deferred.isDone(release)).toBeFalse()
          yield* Deferred.succeed(release, undefined)
          expect(yield* Deferred.await(completed)).toMatchObject({
            asyncRewake: false,
            execution: {
              command: "dynamic-background",
              systemMessage: "dynamic context",
              additionalContext: "dynamic additional context",
            },
          })
        }),
      )
    }))

  it("backgrounds a real process before it exits after the first-line async response", () =>
    Effect.gen(function* () {
      const completed = yield* Deferred.make<Hook.AsyncCompletion>()
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (directory) => Effect.promise(() => directory[Symbol.asyncDispose]()),
      )
      const release = path.join(directory.path, "release")
      const hook = command(
        `printf '%s\\n' '{"async":true}' 'started'; while [ ! -f '${release.replaceAll("\\", "/").replaceAll("'", "'\\''")}' ]; do sleep 0.05; done; printf '%s\\n' 'complete' '{"systemMessage":"real context"}'`,
      )
      const configLayer = Layer.succeed(
        Config.Service,
        Config.Service.of({
          entries: () =>
            Effect.succeed([
              new Config.Document({
                type: "document",
                info: new Config.Info({
                  hooks: new ConfigHook.Info({ Stop: [new ConfigHook.Matcher({ hooks: [hook] })] }),
                }),
              }),
            ]),
        }),
      )
      yield* Effect.gen(function* () {
        const hooks = yield* Hook.Service
        const value = yield* hooks.stop({
          sessionID,
          stopHookActive: false,
          onAsyncComplete: (completion) => Deferred.succeed(completed, completion),
        })
        expect(value.executions).toMatchObject([{ backgrounded: true }])
        expect(yield* Deferred.isDone(completed)).toBeFalse()
        yield* Effect.promise(() => Bun.write(release, "continue"))
        expect(yield* Deferred.await(completed)).toMatchObject({
          execution: { outcome: "success", systemMessage: "real context" },
        })
      }).pipe(
        Effect.ensuring(Effect.promise(() => Bun.write(release, "continue"))),
        Effect.provide(
          AppNodeBuilder.build(Hook.node, [
            [Config.node, configLayer],
            [Location.node, Location.boundNode({ directory: AbsolutePath.make(process.cwd()) })],
          ]),
        ),
      )
    }))
})

describe.serial("Claude Stop HTTP hooks", () => {
  live("posts exact Stop JSON and applies Claude URL, env-header, proxy-bypass, and SyncOutput semantics", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const requests: Array<{ readonly body: string; readonly headers: Headers }> = []
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          routes: {
            "/hook": {
              POST: async (request) => {
                requests.push({ body: await request.text(), headers: request.headers })
                return Response.json({ decision: "block", reason: "keep working", systemMessage: "policy checked" })
              },
            },
          },
          fetch: () => new Response("not found", { status: 404 }),
        })
        return { server, requests }
      }),
      ({ server, requests }) =>
        Effect.gen(function* () {
          const previous = {
            token: process.env.HTTP_HOOK_TOKEN,
            denied: process.env.HTTP_HOOK_DENIED,
            proxy: process.env.HTTP_PROXY,
            noProxy: process.env.NO_PROXY,
          }
          process.env.HTTP_HOOK_TOKEN = "secret\r\nX-Injected: yes\0"
          process.env.HTTP_HOOK_DENIED = "must-not-leak"
          process.env.HTTP_PROXY = "http://127.0.0.1:1"
          process.env.NO_PROXY = "127.0.0.1"
          const url = `http://127.0.0.1:${server.port}/hook`
          const value = yield* withHooks(
            [
              new ConfigHook.Matcher({
                hooks: [
                  http(url, {
                    headers: {
                      Authorization: "Bearer $HTTP_HOOK_TOKEN",
                      "X-Denied": "${HTTP_HOOK_DENIED}",
                    },
                    allowedEnvVars: ["HTTP_HOOK_TOKEN", "HTTP_HOOK_DENIED"],
                  }),
                ],
              }),
            ],
            stop({ transcriptPath: "C:/transcripts/session.jsonl" }),
            [
              { allowedHttpHookUrls: ["https://unused.example/*"], httpHookAllowedEnvVars: [] },
              {
                allowedHttpHookUrls: [`http://127.0.0.1:${server.port}/*`],
                httpHookAllowedEnvVars: ["HTTP_HOOK_TOKEN"],
              },
            ],
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                for (const [name, original] of Object.entries({
                  HTTP_HOOK_TOKEN: previous.token,
                  HTTP_HOOK_DENIED: previous.denied,
                  HTTP_PROXY: previous.proxy,
                  NO_PROXY: previous.noProxy,
                })) {
                  if (original === undefined) delete process.env[name]
                  else process.env[name] = original
                }
              }),
            ),
          )
          expect(value).toMatchObject({
            blockingErrors: ["keep working"],
            preventContinuation: false,
            aborted: false,
          })
          expect(value.executions).toMatchObject([
            {
              command: url,
              outcome: "blocking",
              stdout: JSON.stringify({
                decision: "block",
                reason: "keep working",
                systemMessage: "policy checked",
              }),
              systemMessage: "policy checked",
            },
          ])
          expect(requests).toHaveLength(1)
          expect(JSON.parse(requests[0].body)).toMatchObject({
            session_id: sessionID,
            transcript_path: "C:/transcripts/session.jsonl",
            hook_event_name: "Stop",
            stop_hook_active: false,
            last_assistant_message: "done",
          })
          expect(requests[0].headers.get("content-type")).toBe("application/json")
          expect(requests[0].headers.get("authorization")).toBe("Bearer secretX-Injected: yes")
          expect(requests[0].headers.get("x-denied")).toBe("")
          expect(lifecycleEvents.map((event) => event.type)).toEqual([
            "session.next.hook.started",
            "session.next.hook.response",
          ])
          expect(lifecycleEvents[1]?.data).toMatchObject({
            hookID: (lifecycleEvents[0]?.data as { hookID: string }).hookID,
            hookName: "Stop",
            hookEvent: "Stop",
            stdout: JSON.stringify({
              decision: "block",
              reason: "keep working",
              systemMessage: "policy checked",
            }),
            stderr: "",
            exitCode: 200,
            outcome: "error",
          })
        }),
      ({ server }) => Effect.promise(() => server.stop(true)),
    ),
  )

  live("handles empty, async, invalid, non-2xx, redirect, allowlist, and timeout responses", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          routes: {
            "/empty": { POST: () => new Response(null, { status: 204 }) },
            "/async": { POST: () => Response.json({ async: true }) },
            "/invalid": { POST: () => new Response("not json") },
            "/failure": { POST: () => new Response("failed", { status: 503 }) },
            "/redirect": {
              POST: (request) => Response.redirect(new URL("/empty", request.url).toString(), 302),
            },
            "/slow": {
              POST: async () => (await new Promise((resolve) => setTimeout(resolve, 100)), Response.json({})),
            },
          },
          fetch: () => new Response("not found", { status: 404 }),
        })
        return server
      }),
      (server) => {
        const base = `http://127.0.0.1:${server.port}`
        return withHooks(
          [
            new ConfigHook.Matcher({
              hooks: [
                http(`${base}/empty`),
                http(`${base}/async`),
                http(`${base}/invalid`),
                http(`${base}/failure`),
                http(`${base}/redirect`),
                http(`${base}/slow`, { timeout: 0.01 }),
                http(`${base}/blocked`),
              ],
            }),
          ],
          Effect.gen(function* () {
            const progress: string[] = []
            const value = yield* stop({ onProgress: ({ command }) => Effect.sync(() => progress.push(command)) })
            const byCommand = new Map(value.executions.map((execution) => [execution.command, execution]))
            expect(progress).toEqual([
              `${base}/empty`,
              `${base}/async`,
              `${base}/invalid`,
              `${base}/failure`,
              `${base}/redirect`,
              `${base}/slow`,
              `${base}/blocked`,
            ])
            expect(byCommand.get(`${base}/empty`)).toMatchObject({ outcome: "success", stdout: "" })
            expect(byCommand.get(`${base}/async`)).toMatchObject({ outcome: "success", stdout: '{"async":true}' })
            expect(byCommand.get(`${base}/invalid`)).toMatchObject({ outcome: "non_blocking_error" })
            expect(byCommand.get(`${base}/invalid`)?.stderr).toContain("HTTP hook must return JSON")
            expect(byCommand.get(`${base}/failure`)).toMatchObject({ outcome: "non_blocking_error", exitCode: 503 })
            expect(byCommand.get(`${base}/redirect`)).toMatchObject({ outcome: "non_blocking_error", exitCode: 302 })
            expect(byCommand.get(`${base}/slow`)).toMatchObject({ outcome: "cancelled" })
            expect(byCommand.get(`${base}/blocked`)).toMatchObject({ outcome: "non_blocking_error" })
            expect(byCommand.get(`${base}/blocked`)?.stderr).toContain("allowedHttpHookUrls")
          }),
          [
            {
              allowedHttpHookUrls: [
                `${base}/empty`,
                `${base}/async`,
                `${base}/invalid`,
                `${base}/failure`,
                `${base}/redirect`,
                `${base}/slow`,
              ],
            },
          ],
        )
      },
      (server) => Effect.promise(() => server.stop(true)),
    ),
  )

  it("deduplicates URL plus if and groups HTTP progress after command, prompt, and Agent hooks", () => {
    const progress: string[] = []
    commands.set("first", () => Effect.succeed(result()))
    return withHooks(
      [
        new ConfigHook.Matcher({ hooks: [http("http://127.0.0.1:1/hook", { statusMessage: "old" })] }),
        new ConfigHook.Matcher({
          hooks: [
            http("http://127.0.0.1:1/hook", { statusMessage: "new" }),
            agent("third"),
            prompt("second"),
            command("first"),
          ],
        }),
      ],
      Effect.gen(function* () {
        yield* stop({
          evaluatePrompt: () => Effect.succeed('{"ok":true}'),
          evaluateAgent: () => Effect.succeed({ ok: true }),
          onProgress: ({ command, statusMessage }) =>
            Effect.sync(() => progress.push(`${command}:${statusMessage ?? ""}`)),
        })
        expect(progress).toEqual(["first:", "second:", "third:", "http://127.0.0.1:1/hook:new"])
      }),
    )
  })

  it("ports Claude's private, link-local, CGNAT, loopback, and mapped IPv4 address policy", () =>
    Effect.sync(() => {
      for (const address of [
        "0.0.0.0",
        "10.0.0.1",
        "100.64.0.1",
        "100.100.100.200",
        "169.254.169.254",
        "172.16.0.1",
        "172.31.255.255",
        "192.168.1.1",
        "::",
        "0:0:0:0:0:0:0:0",
        "fc00::1",
        "fd00::1",
        "fe80::1",
        "::ffff:169.254.169.254",
        "::ffff:a9fe:a9fe",
      ])
        expect(isBlockedAddress(address)).toBeTrue()
      for (const address of [
        "127.0.0.1",
        "127.255.255.255",
        "8.8.8.8",
        "100.63.255.255",
        "172.15.0.1",
        "172.32.0.1",
        "::1",
        "0:0:0:0:0:0:0:1",
        "2001:4860:4860::8888",
      ])
        expect(isBlockedAddress(address)).toBeFalse()
    }))

  live("checks normalized IP literals before handing an HTTP hook to the transport", () =>
    Effect.gen(function* () {
      // Cancellation prevents any network access in the broken implementation.
      const controller = new AbortController()
      controller.abort()
      for (const url of [
        "http://169.254.169.254/hook",
        "http://0xa9fea9fe/hook",
        "http://2852039166/hook",
        "http://10.0.0.1/hook",
        "http://[::ffff:a9fe:a9fe]/hook",
        "http://[0:0:0:0:0:0:0:0]/hook",
      ]) {
        const value = yield* Effect.promise(() => HookHttp.execute(http(url), "{}", {}, controller.signal))
        expect(value.error).toContain("HTTP hook blocked")
        expect(value.aborted).toBeUndefined()
      }
      for (const url of ["http://127.0.0.1/hook", "http://[::1]/hook", "http://[::ffff:127.0.0.1]/hook"]) {
        const value = yield* Effect.promise(() => HookHttp.execute(http(url), "{}", {}, controller.signal))
        expect(value.aborted).toBeTrue()
      }
    }),
  )

  live("rejects a blocked IP literal through the socket lookup callback", () =>
    Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          ssrfGuardedLookup("169.254.169.254", {}, (error) => {
            try {
              expect(error).toMatchObject({ code: "ERR_HTTP_HOOK_BLOCKED_ADDRESS" })
              resolve()
            } catch (cause) {
              reject(cause)
            }
          })
        }),
    ),
  )
})

describe.serial("Claude session-derived Stop hooks", () => {
  it("scopes skill hooks to one Session, supplies CLAUDE_PLUGIN_ROOT, and removes once only after success", () => {
    const skillHook = command("skill-once", { once: true })
    const otherSessionID = SessionV2.ID.make("ses_hook_other")
    const skillRoot = process.platform === "win32" ? "D:\\skills\\review" : "/skills/review"
    const expectedRoot = process.platform === "win32" ? "/d/skills/review" : skillRoot
    let attempts = 0
    commands.set("skill-once", () =>
      Effect.sync(() => {
        attempts++
        return attempts === 1 ? result({ exitCode: 1, stderr: "retry" }) : result()
      }),
    )
    return withHooks(
      [],
      Effect.gen(function* () {
        const hooks = yield* Hook.Service
        yield* hooks.addSession({
          sessionID,
          hook: skillHook,
          skillRoot,
          onSuccess: () => hooks.removeSession({ sessionID, hook: skillHook }),
        })
        expect(hooks.hasStop).toBeTrue()
        expect(yield* stop({ sessionID: otherSessionID })).toMatchObject({ executions: [] })
        expect(yield* stop()).toMatchObject({ executions: [{ outcome: "non_blocking_error" }] })
        expect(hooks.hasStop).toBeTrue()
        expect(yield* stop()).toMatchObject({ executions: [{ outcome: "success" }] })
        expect(hooks.hasStop).toBeFalse()
        expect(yield* stop()).toMatchObject({ executions: [] })
        expect(attempts).toBe(2)
        expect(
          calls.filter((call) => call.command._tag === "StandardCommand" && call.command.command === "skill-once"),
        ).toHaveLength(2)
        expect(calls.findLast((call) => call.command._tag === "StandardCommand")?.command).toMatchObject({
          options: { env: { CLAUDE_PLUGIN_ROOT: expectedRoot } },
        })
      }),
    )
  })
})

describe.serial("Claude Stop prompt hooks", () => {
  it("substitutes the Stop JSON input and passes the configured model", () => {
    const evaluations: Hook.PromptEvaluationInput[] = []
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [prompt("Review $ARGUMENTS", { model: "claude-haiku" })] })],
      Effect.gen(function* () {
        const value = yield* stop({
          transcriptPath: "/transcripts/session.jsonl",
          evaluatePrompt: (input) =>
            Effect.sync(() => {
              evaluations.push(input)
              return '{"ok":true}'
            }),
        })
        expect(value.executions).toMatchObject([{ command: "Review $ARGUMENTS", outcome: "success" }])
        expect(evaluations).toHaveLength(1)
        expect(evaluations[0]?.model).toBe("claude-haiku")
        expect(JSON.parse(evaluations[0].prompt.slice("Review ".length))).toMatchObject({
          session_id: sessionID,
          transcript_path: "/transcripts/session.jsonl",
          hook_event_name: "Stop",
          stop_hook_active: false,
        })
      }),
    )
  })

  it("blocks continuation when the model returns ok false", () =>
    withHooks(
      [new ConfigHook.Matcher({ hooks: [prompt("Verify completion")] })],
      Effect.gen(function* () {
        const value = yield* stop({ evaluatePrompt: () => Effect.succeed('{"ok":false,"reason":"tests failed"}') })
        expect(value).toMatchObject({
          blockingErrors: [],
          preventContinuation: true,
          stopReason: "tests failed",
          aborted: false,
        })
        expect(value.executions).toMatchObject([
          {
            outcome: "blocking",
            blockingError: "Prompt hook condition was not met: tests failed",
            preventContinuation: true,
          },
        ])
      }),
    ))

  it("treats invalid JSON and invalid schema as non-blocking errors", () =>
    withHooks(
      [new ConfigHook.Matcher({ hooks: [prompt("bad-json"), prompt("bad-schema")] })],
      Effect.gen(function* () {
        const value = yield* stop({
          evaluatePrompt: ({ prompt }) => Effect.succeed(prompt.startsWith("bad-json") ? "not json" : '{"ok":"yes"}'),
        })
        expect(value).toMatchObject({ blockingErrors: [], preventContinuation: false, aborted: false })
        expect(value.executions.map((execution) => execution.outcome)).toEqual([
          "non_blocking_error",
          "non_blocking_error",
        ])
        expect(value.executions.map((execution) => execution.stderr).toSorted()).toEqual([
          "JSON validation failed",
          "Schema validation failed",
        ])
      }),
    ))

  it("treats Prompt hook provider failures as non-blocking errors", () =>
    withHooks(
      [new ConfigHook.Matcher({ hooks: [prompt("provider-error")] })],
      Effect.gen(function* () {
        const value = yield* stop({ evaluatePrompt: () => Effect.fail(new Error("provider unavailable")) })
        expect(value).toMatchObject({ blockingErrors: [], preventContinuation: false, aborted: false })
        expect(value.executions).toMatchObject([
          { command: "provider-error", outcome: "non_blocking_error", exitCode: 1 },
        ])
        expect(value.executions[0]?.stderr).toContain("provider unavailable")
      }),
    ))

  it("deduplicates with the last prompt definition and groups command progress before prompt progress", () => {
    const progress: string[] = []
    commands.set("command-first", () => Effect.succeed(result()))
    return withHooks(
      [
        new ConfigHook.Matcher({ hooks: [prompt("same", { statusMessage: "old" })] }),
        new ConfigHook.Matcher({
          hooks: [prompt("same", { statusMessage: "new" }), command("command-first")],
        }),
      ],
      Effect.gen(function* () {
        const value = yield* stop({
          evaluatePrompt: () => Effect.succeed('{"ok":true}'),
          onProgress: ({ command, statusMessage }) =>
            Effect.sync(() => progress.push(`${command}:${statusMessage ?? ""}`)),
        })
        expect(progress).toEqual(["command-first:", "same:new"])
        expect(value.executions.filter((execution) => execution.command === "same")).toHaveLength(1)
      }),
    )
  })

  it("executes command and prompt hooks concurrently", () =>
    Effect.gen(function* () {
      const commandStarted = yield* Deferred.make<void>()
      const promptStarted = yield* Deferred.make<void>()
      commands.set("concurrent-command", () =>
        Deferred.succeed(commandStarted, undefined).pipe(
          Effect.andThen(Deferred.await(promptStarted)),
          Effect.as(result()),
        ),
      )
      yield* withHooks(
        [new ConfigHook.Matcher({ hooks: [command("concurrent-command"), prompt("concurrent-prompt")] })],
        Effect.gen(function* () {
          const value = yield* stop({
            evaluatePrompt: () =>
              Deferred.succeed(promptStarted, undefined).pipe(
                Effect.andThen(Deferred.await(commandStarted)),
                Effect.as('{"ok":true}'),
              ),
          })
          expect(value.executions).toHaveLength(2)
          expect(yield* Deferred.isDone(commandStarted)).toBeTrue()
          expect(yield* Deferred.isDone(promptStarted)).toBeTrue()
        }),
      )
    }))

  live("cancels a prompt hook at its Claude default-compatible timeout boundary", () =>
    withHooks(
      [new ConfigHook.Matcher({ hooks: [prompt("slow", { timeout: 0.01 })] })],
      Effect.gen(function* () {
        const value = yield* stop({ evaluatePrompt: () => Effect.never })
        expect(value).toMatchObject({ preventContinuation: false, aborted: false })
        expect(value.executions).toMatchObject([{ command: "slow", outcome: "cancelled" }])
      }),
    ),
  )
})

describe.serial("Claude Stop agent hooks", () => {
  it("substitutes the Stop JSON input and passes the configured model and transcript", () => {
    const evaluations: Hook.AgentEvaluationInput[] = []
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [agent("Verify $ARGUMENTS", { model: "claude-haiku" })] })],
      Effect.gen(function* () {
        const value = yield* stop({
          transcriptPath: "/transcripts/session.jsonl",
          evaluateAgent: (input) =>
            Effect.sync(() => {
              evaluations.push(input)
              return { ok: true }
            }),
        })
        expect(value.executions).toMatchObject([{ command: "Verify $ARGUMENTS", outcome: "success" }])
        expect(evaluations).toHaveLength(1)
        expect(evaluations[0]?.model).toBe("claude-haiku")
        expect(evaluations[0]?.transcriptPath).toBe("/transcripts/session.jsonl")
        expect(JSON.parse(evaluations[0].prompt.slice("Verify ".length))).toMatchObject({
          session_id: sessionID,
          transcript_path: "/transcripts/session.jsonl",
          hook_event_name: "Stop",
          stop_hook_active: false,
        })
      }),
    )
  })

  it("returns blocking feedback without preventing continuation when the condition is false", () =>
    withHooks(
      [new ConfigHook.Matcher({ hooks: [agent("Verify completion")] })],
      Effect.gen(function* () {
        const value = yield* stop({ evaluateAgent: () => Effect.succeed({ ok: false, reason: "tests failed" }) })
        expect(value).toMatchObject({
          blockingErrors: ["Agent hook condition was not met: tests failed"],
          preventContinuation: false,
          aborted: false,
        })
        expect(value.executions).toMatchObject([
          {
            outcome: "blocking",
            blockingError: "Agent hook condition was not met: tests failed",
          },
        ])
      }),
    ))

  it("silently cancels when no valid StructuredOutput result is returned", () =>
    withHooks(
      [new ConfigHook.Matcher({ hooks: [agent("no-output"), agent("invalid-output")] })],
      Effect.gen(function* () {
        const value = yield* stop({
          evaluateAgent: ({ prompt }) => Effect.succeed(prompt.startsWith("no-output") ? undefined : { ok: "yes" }),
        })
        expect(value).toMatchObject({ blockingErrors: [], preventContinuation: false, aborted: false })
        expect(value.executions.map((execution) => execution.outcome)).toEqual(["cancelled", "cancelled"])
      }),
    ))

  it("treats Agent hook query failures as non-blocking errors", () =>
    withHooks(
      [new ConfigHook.Matcher({ hooks: [agent("provider-error")] })],
      Effect.gen(function* () {
        const value = yield* stop({ evaluateAgent: () => Effect.fail(new Error("provider unavailable")) })
        expect(value).toMatchObject({ blockingErrors: [], preventContinuation: false, aborted: false })
        expect(value.executions).toMatchObject([
          { command: "provider-error", outcome: "non_blocking_error", exitCode: 1 },
        ])
        expect(value.executions[0]?.stderr).toContain("provider unavailable")
      }),
    ))

  it("deduplicates Agent hooks and groups progress after command and prompt hooks", () => {
    const progress: string[] = []
    commands.set("command-first", () => Effect.succeed(result()))
    return withHooks(
      [
        new ConfigHook.Matcher({ hooks: [agent("same", { statusMessage: "old" })] }),
        new ConfigHook.Matcher({
          hooks: [agent("same", { statusMessage: "new" }), prompt("prompt-second"), command("command-first")],
        }),
      ],
      Effect.gen(function* () {
        const value = yield* stop({
          evaluatePrompt: () => Effect.succeed('{"ok":true}'),
          evaluateAgent: () => Effect.succeed({ ok: true }),
          onProgress: ({ command, statusMessage }) =>
            Effect.sync(() => progress.push(`${command}:${statusMessage ?? ""}`)),
        })
        expect(progress).toEqual(["command-first:", "prompt-second:", "same:new"])
        expect(value.executions.filter((execution) => execution.command === "same")).toHaveLength(1)
      }),
    )
  })

  it("executes command, prompt, and Agent hooks concurrently", () =>
    Effect.gen(function* () {
      const commandStarted = yield* Deferred.make<void>()
      const promptStarted = yield* Deferred.make<void>()
      const agentStarted = yield* Deferred.make<void>()
      commands.set("concurrent-command", () =>
        Deferred.succeed(commandStarted, undefined).pipe(
          Effect.andThen(Deferred.await(promptStarted)),
          Effect.andThen(Deferred.await(agentStarted)),
          Effect.as(result()),
        ),
      )
      yield* withHooks(
        [
          new ConfigHook.Matcher({
            hooks: [command("concurrent-command"), prompt("concurrent-prompt"), agent("concurrent-agent")],
          }),
        ],
        Effect.gen(function* () {
          const value = yield* stop({
            evaluatePrompt: () =>
              Deferred.succeed(promptStarted, undefined).pipe(
                Effect.andThen(Deferred.await(commandStarted)),
                Effect.as('{"ok":true}'),
              ),
            evaluateAgent: () =>
              Deferred.succeed(agentStarted, undefined).pipe(
                Effect.andThen(Deferred.await(commandStarted)),
                Effect.as({ ok: true }),
              ),
          })
          expect(value.executions).toHaveLength(3)
          expect(yield* Deferred.isDone(commandStarted)).toBeTrue()
          expect(yield* Deferred.isDone(promptStarted)).toBeTrue()
          expect(yield* Deferred.isDone(agentStarted)).toBeTrue()
        }),
      )
    }))

  live("cancels an Agent hook at its configured timeout without stopping the parent", () =>
    withHooks(
      [new ConfigHook.Matcher({ hooks: [agent("slow", { timeout: 0.01 })] })],
      Effect.gen(function* () {
        const value = yield* stop({ evaluateAgent: () => Effect.never })
        expect(value).toMatchObject({ preventContinuation: false, aborted: false })
        expect(value.executions).toMatchObject([{ command: "slow", outcome: "cancelled" }])
      }),
    ),
  )
})

describe.serial("Claude compact lifecycle hooks", () => {
  it("keeps directly registered callbacks isolated by lifecycle event", () =>
    withHooks(
      [],
      Effect.gen(function* () {
        const hooks = yield* Hook.Service
        const seen: string[] = []
        yield* hooks.register({
          event: "PreCompact",
          matcher: "auto",
          hooks: [
            {
              type: "callback",
              callback: (input) => {
                seen.push(input.hook_event_name)
                return { systemMessage: "registered instructions" }
              },
            },
          ],
        })
        yield* stop()
        expect(seen).toEqual([])
        expect(yield* preCompact({ trigger: "manual" })).toMatchObject({ executions: [] })
        expect(yield* preCompact({ trigger: "auto" })).toMatchObject({
          newCustomInstructions: "registered instructions",
        })
        expect(seen).toEqual(["PreCompact"])
      }),
    ))

  it("removes one-shot session hooks only from the event that succeeded", () => {
    commands.set("shared-session-hook", () => Effect.succeed(result({ stdout: "session instructions" })))
    return withHooks(
      [],
      Effect.gen(function* () {
        const hooks = yield* Hook.Service
        const shared = command("shared-session-hook")
        yield* hooks.addSession({ sessionID, event: "Stop", hook: shared })
        yield* hooks.addSession({ sessionID, event: "PreCompact", matcher: "auto", hook: shared })
        yield* hooks.removeSession({ sessionID, event: "Stop", hook: shared })
        expect(yield* preCompact({ trigger: "auto" })).toMatchObject({
          newCustomInstructions: "session instructions",
        })
      }),
    )
  })

  it("matches PreCompact by trigger, sends Claude input, and returns only successful stdout as instructions", () => {
    commands.set("pre-success", () => Effect.succeed(result({ stdout: "hook instructions\n" })))
    commands.set("pre-failure", () => Effect.succeed(result({ exitCode: 1, stderr: "hook failed\n" })))
    commands.set("pre-auto-only", () => Effect.succeed(result({ stdout: "wrong trigger" })))
    return withHooks(
      [
        new ConfigHook.Matcher({ matcher: "manual", hooks: [command("pre-success")] }),
        new ConfigHook.Matcher({ matcher: "manual|auto", hooks: [command("pre-failure")] }),
        new ConfigHook.Matcher({ matcher: "auto", hooks: [command("pre-auto-only")] }),
      ],
      Effect.gen(function* () {
        const value = yield* preCompact({
          customInstructions: "user instructions",
          transcriptPath: "/transcripts/session.jsonl",
        })
        expect(value.newCustomInstructions).toBe("hook instructions")
        expect(value.executions).toHaveLength(2)
        expect(value.userDisplayMessage).toContain("PreCompact [pre-success] completed successfully: hook instructions")
        expect(value.userDisplayMessage).toContain("PreCompact [pre-failure] failed")
        expect(
          calls.some((call) => call.command._tag === "StandardCommand" && call.command.command === "pre-auto-only"),
        ).toBeFalse()
        expect(
          calls
            .filter((call) => call.options?.stdin !== undefined)
            .map((call) => JSON.parse(String(call.options?.stdin).trim())),
        ).toEqual([
          {
            session_id: sessionID,
            transcript_path: "/transcripts/session.jsonl",
            cwd: process.cwd(),
            hook_event_name: "PreCompact",
            trigger: "manual",
            custom_instructions: "user instructions",
          },
          {
            session_id: sessionID,
            transcript_path: "/transcripts/session.jsonl",
            cwd: process.cwd(),
            hook_event_name: "PreCompact",
            trigger: "manual",
            custom_instructions: "user instructions",
          },
        ])
      }),
      [{}],
      "PreCompact",
    )
  })

  it("collects SessionStart additionalContext and exposes only plain success stdout to the model", () => {
    commands.set("session-json", () =>
      Effect.succeed(
        result({
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "SessionStart",
              additionalContext: "durable hook context",
              initialUserMessage: "hook-provided prompt",
              watchPaths: ["/workspace/.env"],
            },
          }),
        }),
      ),
    )
    commands.set("session-plain", () => Effect.succeed(result({ stdout: "plain startup context\n" })))
    commands.set("session-resume", () => Effect.succeed(result({ stdout: "wrong source" })))
    return withHooks(
      [
        new ConfigHook.Matcher({ matcher: "compact", hooks: [command("session-json"), command("session-plain")] }),
        new ConfigHook.Matcher({ matcher: "resume", hooks: [command("session-resume")] }),
      ],
      Effect.gen(function* () {
        const value = yield* sessionStart({
          agentType: "build",
          model: "anthropic/claude-sonnet",
          transcriptPath: "/transcripts/session.jsonl",
        })
        expect(value.additionalContexts).toEqual(["durable hook context"])
        expect(value.initialUserMessage).toBe("hook-provided prompt")
        expect(value.watchPaths).toEqual(["/workspace/.env"])
        expect(value.executions).toMatchObject([
          { command: "session-json", outcome: "success", additionalContext: "durable hook context" },
          { command: "session-plain", outcome: "success", modelVisibleOutput: "plain startup context" },
        ])
        const sessionJson = calls.find(
          (call) => call.command._tag === "StandardCommand" && call.command.command === "session-json",
        )
        const sessionPlain = calls.find(
          (call) => call.command._tag === "StandardCommand" && call.command.command === "session-plain",
        )
        if (sessionJson?.command._tag !== "StandardCommand") throw new Error("SessionStart JSON hook was not spawned")
        if (sessionPlain?.command._tag !== "StandardCommand") throw new Error("SessionStart plain hook was not spawned")
        expect(sessionJson.command.options.env).toMatchObject({
          CLAUDE_ENV_FILE: `session-env/${sessionID}/sessionstart-hook-0.sh`,
        })
        expect(sessionPlain.command.options.env).toMatchObject({
          CLAUDE_ENV_FILE: `session-env/${sessionID}/sessionstart-hook-1.sh`,
        })
        expect(sessionEnvironmentInvalidations).toHaveLength(2)
        expect(sessionEnvironmentInvalidations.every((id) => id === sessionID)).toBeTrue()
        expect(
          JSON.parse(String(calls.find((call) => call.options?.stdin !== undefined)?.options?.stdin).trim()),
        ).toEqual({
          session_id: sessionID,
          transcript_path: "/transcripts/session.jsonl",
          cwd: process.cwd(),
          hook_event_name: "SessionStart",
          source: "compact",
          agent_type: "build",
          model: "anthropic/claude-sonnet",
        })
      }),
      [{}],
      "SessionStart",
    )
  })

  it("runs PostCompact after summary production with Claude summary input and non-blocking failures", () => {
    commands.set("post-success", () => Effect.succeed(result({ stdout: "recorded\n" })))
    commands.set("post-failure", () => Effect.succeed(result({ exitCode: 2, stderr: "cannot record\n" })))
    return withHooks(
      [new ConfigHook.Matcher({ matcher: "manual", hooks: [command("post-success"), command("post-failure")] })],
      Effect.gen(function* () {
        const value = yield* postCompact({ compactSummary: "durable summary" })
        expect(value.executions).toMatchObject([
          { command: "post-success", outcome: "success" },
          { command: "post-failure", outcome: "blocking" },
        ])
        expect(value.userDisplayMessage).toContain("PostCompact [post-failure] failed")
        expect(
          JSON.parse(String(calls.find((call) => call.options?.stdin !== undefined)?.options?.stdin).trim()),
        ).toMatchObject({
          hook_event_name: "PostCompact",
          trigger: "manual",
          compact_summary: "durable summary",
        })
      }),
      [{}],
      "PostCompact",
    )
  })
})

describe.serial("Claude registered callback and function Stop hooks", () => {
  it("keeps callback hooks distinct, orders them after HTTP, and supplies Claude callback arguments", () => {
    const inputs: Hook.StopCallbackInput[] = []
    const toolUseIDs: Array<string | null> = []
    const hookIndexes: Array<number | undefined> = []
    const callback: Hook.Callback = {
      type: "callback",
      statusMessage: "SDK callback",
      callback: (input: Hook.StopCallbackInput, toolUseID, _signal, hookIndex) => {
        inputs.push(input)
        toolUseIDs.push(toolUseID)
        hookIndexes.push(hookIndex)
        return { decision: "block", reason: "callback blocked", systemMessage: "callback checked" }
      },
    }
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [http("http://127.0.0.1:1/hook")] })],
      Effect.gen(function* () {
        const hooks = yield* Hook.Service
        const registration = yield* hooks.register({ hooks: [callback, callback] })
        const progress: string[] = []
        const value = yield* stop({
          transcriptPath: "/transcripts/session.jsonl",
          permissionMode: "default",
          onProgress: ({ command, statusMessage }) =>
            Effect.sync(() => progress.push(`${command}:${statusMessage ?? ""}`)),
        })
        expect(progress).toEqual(["http://127.0.0.1:1/hook:", "callback:SDK callback", "callback:SDK callback"])
        expect(inputs).toEqual([
          expect.objectContaining({
            session_id: sessionID,
            transcript_path: "/transcripts/session.jsonl",
            permission_mode: "default",
            hook_event_name: "Stop",
          }),
          expect.objectContaining({
            session_id: sessionID,
            transcript_path: "/transcripts/session.jsonl",
            permission_mode: "default",
            hook_event_name: "Stop",
          }),
        ])
        expect(toolUseIDs.every((id) => typeof id === "string" && id.length > 0)).toBeTrue()
        expect(new Set(toolUseIDs).size).toBe(2)
        expect(hookIndexes).toEqual([1, 2])
        expect(value.executions.filter((execution) => execution.command === "callback")).toMatchObject([
          { outcome: "blocking", blockingError: "callback blocked", systemMessage: "callback checked" },
          { outcome: "blocking", blockingError: "callback blocked", systemMessage: "callback checked" },
        ])
        expect(value.blockingErrors).toEqual(["callback blocked", "callback blocked"])
        yield* hooks.unregister(registration)
        expect((yield* stop()).executions.filter((execution) => execution.command === "callback")).toEqual([])
      }),
      [{ allowedHttpHookUrls: [] }],
    )
  })

  it("namespaces registered command deduplication by plugin root and unregisters each source", () => {
    const template = "${CLAUDE_PLUGIN_ROOT}/hook.sh"
    const firstRoot = process.platform === "win32" ? "D:\\plugins\\first" : "/plugins/first"
    const secondRoot = process.platform === "win32" ? "D:\\plugins\\second" : "/plugins/second"
    const expectedRoots =
      process.platform === "win32" ? ["/d/plugins/first", "/d/plugins/second"] : [firstRoot, secondRoot]
    return withHooks(
      [],
      Effect.gen(function* () {
        const hooks = yield* Hook.Service
        expect(hooks.hasStop).toBeFalse()
        const first = yield* hooks.register({ hooks: [command(template)], pluginRoot: firstRoot })
        const second = yield* hooks.register({ hooks: [command(template)], pluginRoot: secondRoot })
        expect(hooks.hasStop).toBeTrue()
        expect((yield* stop()).executions).toHaveLength(2)
        expect(
          calls
            .flatMap((call) =>
              call.command._tag === "StandardCommand" && "env" in call.command.options
                ? [call.command.options.env?.CLAUDE_PLUGIN_ROOT]
                : [],
            )
            .toSorted(),
        ).toEqual(expectedRoots.toSorted())
        yield* hooks.unregister(first)
        calls.length = 0
        expect((yield* stop()).executions).toHaveLength(1)
        expect(calls.find((call) => call.command._tag === "StandardCommand")?.command).toMatchObject({
          options: { env: { CLAUDE_PLUGIN_ROOT: expectedRoots[1] } },
        })
        yield* hooks.unregister(second)
        expect(hooks.hasStop).toBeFalse()
      }),
    )
  })

  live("ports callback async, exception, timeout, and parent cancellation behavior", () =>
    withHooks(
      [],
      Effect.gen(function* () {
        const hooks = yield* Hook.Service
        yield* hooks.register({
          hooks: [
            {
              type: "callback",
              statusMessage: "async",
              callback: () => ({ async: true }),
            },
            {
              type: "callback",
              statusMessage: "exception",
              callback: () => {
                throw new Error("callback exploded")
              },
            },
            {
              type: "callback",
              statusMessage: "timeout",
              timeout: 0.01,
              callback: () => Effect.never,
            },
          ],
        })
        const value = yield* stop()
        const byStatus = new Map(value.executions.map((execution) => [execution.statusMessage, execution]))
        expect(byStatus.get("async")).toMatchObject({ outcome: "success" })
        expect(byStatus.get("exception")).toMatchObject({ outcome: "non_blocking_error" })
        expect(byStatus.get("exception")?.stderr).toContain("callback exploded")
        expect(byStatus.get("timeout")).toMatchObject({ outcome: "cancelled", stderr: "Hook cancelled" })

        const started = yield* Deferred.make<void>()
        const controller = new AbortController()
        const cancellation = yield* hooks.register({
          hooks: [
            {
              type: "callback",
              statusMessage: "parent-cancelled",
              callback: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
            },
          ],
        })
        const fiber = yield* stop({ signal: controller.signal }).pipe(Effect.forkChild)
        yield* Deferred.await(started)
        controller.abort()
        const cancelled = yield* Fiber.join(fiber)
        expect(cancelled).toMatchObject({ preventContinuation: true, aborted: true })
        expect(cancelled.executions.find((execution) => execution.statusMessage === "parent-cancelled")).toMatchObject({
          outcome: "cancelled",
        })
        yield* hooks.unregister(cancellation)
      }),
    ),
  )

  it("reads prompt history once only for a matched function hook in this Session", () =>
    withHooks([], Effect.gen(function* () {
      const hooks = yield* Hook.Service
      const input = { sessionID, prompt: "inspect history" }
      const messages = [Schema.decodeUnknownSync(SessionMessage.Message)({
        id: "msg_prompt_history", type: "system", text: "durable context", time: { created: 0 },
      })]
      const observed: ReadonlyArray<SessionMessage.Message>[] = []
      const reads: string[] = []
      const history = Effect.sync(() => { reads.push("read"); return messages })
      expect((yield* hooks.userPromptSubmitWithHistory!(input, history)).executions).toEqual([])
      const other = SessionV2.ID.make("ses_other_prompt")
      yield* hooks.addSession({
        sessionID: other, event: "UserPromptSubmit",
        hook: { type: "function", callback: () => false, errorMessage: "other Session" },
      })
      const callback = yield* hooks.register({
        event: "UserPromptSubmit", hooks: [{ type: "callback", callback: () => ({}) }],
      })
      expect((yield* hooks.userPromptSubmitWithHistory!(input, history)).executions).toHaveLength(1)
      expect(reads).toEqual([])
      for (const id of ["allow", "block"]) {
        yield* hooks.addSession({ sessionID, event: "UserPromptSubmit", hook: {
          type: "function", id, errorMessage: "blocked",
          callback: (current) => { observed.push(current); return id === "allow" } },
        })
      }
      const result = yield* hooks.userPromptSubmitWithHistory!(input, history)
      expect(result.blockingErrors).toContain("blocked")
      expect(observed).toEqual([messages, messages])
      expect(reads).toEqual(["read"])
      yield* hooks.unregister(callback)
      yield* hooks.clearSession(sessionID)
      expect((yield* hooks.userPromptSubmitWithHistory!(input, history)).executions).toEqual([])
      expect(reads).toEqual(["read"])
      yield* hooks.clearSession(other)
    })))

  it("scopes function hooks by Session, passes messages, and removes them by ID", () => {
    const messages = [
      Schema.decodeUnknownSync(SessionMessage.Message)({
        id: "msg_hook_context",
        type: "system",
        text: "durable context",
        time: { created: Date.now() },
      }),
    ]
    const otherSessionID = SessionV2.ID.make("ses_function_other")
    const observed: ReadonlyArray<SessionMessage.Message>[] = []
    return withHooks(
      [],
      Effect.gen(function* () {
        const hooks = yield* Hook.Service
        const blocking = yield* hooks.addFunction({
          sessionID,
          id: "require-output",
          callback: (current) => {
            observed.push(current)
            return false
          },
          errorMessage: "structured output required",
          statusMessage: "require-output",
        })
        const passing = yield* hooks.addFunction({
          sessionID,
          id: "mark-idle",
          callback: () => true,
          errorMessage: "unused",
          statusMessage: "mark-idle",
        })
        expect(blocking).toBe("require-output")
        expect(passing).toBe("mark-idle")
        expect(yield* stop({ sessionID: otherSessionID, messages })).toMatchObject({ executions: [] })
        const value = yield* stop({ messages })
        const byStatus = new Map(value.executions.map((execution) => [execution.statusMessage, execution]))
        expect(byStatus.get("require-output")).toMatchObject({
          outcome: "blocking",
          blockingError: "structured output required",
        })
        expect(byStatus.get("mark-idle")).toMatchObject({ outcome: "success" })
        expect(value.blockingErrors).toEqual(["structured output required"])
        expect(observed).toEqual([messages])
        yield* hooks.removeFunction({ sessionID, id: blocking })
        expect((yield* stop({ messages })).executions).toMatchObject([
          { statusMessage: "mark-idle", outcome: "success" },
        ])
        yield* hooks.removeFunction({ sessionID, id: passing })
        expect(hooks.hasStop).toBeFalse()
      }),
    )
  })

  live("ports missing-message, exception, and timeout outcomes for function hooks", () =>
    withHooks(
      [],
      Effect.gen(function* () {
        const hooks = yield* Hook.Service
        const missing = yield* hooks.addFunction({
          sessionID,
          id: "missing",
          callback: () => true,
          errorMessage: "unused",
          statusMessage: "missing",
        })
        expect(yield* stop()).toMatchObject({
          executions: [{ outcome: "non_blocking_error", stderr: "Messages not provided for function hook" }],
        })
        yield* hooks.removeFunction({ sessionID, id: missing })

        const messages = [
          Schema.decodeUnknownSync(SessionMessage.Message)({
            id: "msg_hook_function_errors",
            type: "system",
            text: "context",
            time: { created: Date.now() },
          }),
        ]
        const exception = yield* hooks.addFunction({
          sessionID,
          id: "exception",
          callback: () => {
            throw new Error("function exploded")
          },
          errorMessage: "unused",
          statusMessage: "exception",
        })
        const timeout = yield* hooks.addFunction({
          sessionID,
          id: "timeout",
          timeout: 10,
          callback: () => Effect.never,
          errorMessage: "unused",
          statusMessage: "timeout",
        })
        const value = yield* stop({ messages })
        const byStatus = new Map(value.executions.map((execution) => [execution.statusMessage, execution]))
        expect(byStatus.get("exception")).toMatchObject({ outcome: "non_blocking_error" })
        expect(byStatus.get("exception")?.stderr).toContain("function exploded")
        expect(byStatus.get("timeout")).toMatchObject({ outcome: "cancelled", stderr: "Hook cancelled" })
        yield* hooks.removeFunction({ sessionID, id: exception })
        yield* hooks.removeFunction({ sessionID, id: timeout })
      }),
    ),
  )

  it("runs TaskCreated hooks with Claude task payload", () => {
    commands.set("task-created", () => Effect.succeed(result({ stdout: "ok" })))
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("task-created")] })],
      Effect.gen(function* () {
        const value = yield* taskCreated()
        expect(value.blockingErrors).toEqual([])
        const call = calls.findLast(
          (item) => item.command._tag === "StandardCommand" && item.command.command === "task-created",
        )
        expect(JSON.parse(String(call?.options?.stdin).trim())).toMatchObject({
          hook_event_name: "TaskCreated",
          task_id: "1",
          task_subject: "Inspect parser",
          task_description: "Find parser entry point",
        })
      }),
      [{}],
      "TaskCreated",
    )
  })

  it("returns blocking errors from TaskCompleted hooks", () => {
    commands.set("task-completed", () =>
      Effect.succeed(result({ stdout: JSON.stringify({ decision: "block", reason: "tests are required" }) })),
    )
    return withHooks(
      [new ConfigHook.Matcher({ hooks: [command("task-completed")] })],
      Effect.gen(function* () {
        const value = yield* taskCompleted()
        expect(value.blockingErrors).toEqual(["tests are required"])
      }),
      [{}],
      "TaskCompleted",
    )
  })
})
