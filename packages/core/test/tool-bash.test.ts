import fs from "fs/promises"
import { realpathSync } from "node:fs"
import path from "path"
import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { BackgroundJob } from "@stodex-ai/core/background-job"
import { ChildProcess } from "effect/unstable/process"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Config } from "@stodex-ai/core/config"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Location } from "@stodex-ai/core/location"
import { LocationMutation } from "@stodex-ai/core/location-mutation"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { AppProcess } from "@stodex-ai/core/process"
import { Shell } from "@stodex-ai/core/shell"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionEnvironment } from "@stodex-ai/core/session/environment"
import { BashTool } from "@stodex-ai/core/tool/bash"
import { MonitorTool } from "@stodex-ai/core/tool/monitor"
import { Tool } from "@stodex-ai/core/tool/tool"
import { interpretBashCommandResult, reusableCommandPrefix } from "@stodex-ai/core/tool/bash-command-semantics"
import { parseImageDataUri } from "@stodex-ai/core/tool/bash-output"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import { ToolOutputStore } from "@stodex-ai/core/tool-output-store"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { toolIdentity, executeTool, settleTool, toolDefinitions } from "./lib/tool"

const sessionID = SessionV2.ID.make("ses_bash_tool_test")
const assertions: PermissionV2.AssertInput[] = []
const runs: Array<{
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd?: string
  readonly shell?: string | boolean
  readonly options?: AppProcess.RunOptions
}> = []
let denyAction: string | undefined
let result: AppProcess.RunResult = {
  command: "mock",
  exitCode: 0,
  output: Buffer.from("hello\n"),
  stdout: Buffer.from("hello\n"),
  stderr: Buffer.alloc(0),
  outputTruncated: false,
  stdoutTruncated: false,
  stderrTruncated: false,
}
let runFailure: AppProcess.AppProcessError | undefined
let afterPermission = (_input: PermissionV2.AssertInput): Effect.Effect<void> => Effect.void
let sessionEnvironmentScript: string | null = null
const sessionEnvironmentRequests: SessionV2.ID[] = []
const sessionEnvironmentInvalidations: SessionV2.ID[] = []

const permission = Layer.succeed(
  PermissionV2.Service,
  PermissionV2.Service.of({
    assert: (input) =>
      Effect.sync(() => assertions.push(input)).pipe(
        Effect.andThen(Effect.suspend(() => afterPermission(input))),
        Effect.andThen(
          input.action === denyAction ? Effect.fail(new PermissionV2.BlockedError({ rules: [] })) : Effect.void,
        ),
      ),
    ask: () => Effect.die("unused"),
    reply: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    forSession: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
  }),
)
const appProcess = Layer.succeed(
  AppProcess.Service,
  AppProcess.Service.of({
    run: (command: ChildProcess.Command, options?: AppProcess.RunOptions) =>
      Effect.suspend(() => {
        if (command._tag !== "StandardCommand") throw new Error("expected standard command")
        runs.push({ command: command.command, args: command.args, cwd: command.options.cwd, shell: command.options.shell, options })
        return runFailure ? Effect.fail(runFailure) : Effect.succeed(result)
      }),
  } as unknown as AppProcess.Interface),
)
const config = Layer.succeed(
  Config.Service,
  Config.Service.of({
    entries: () => Effect.succeed([]),
  }),
)
const sessionEnvironment = Layer.succeed(
  SessionEnvironment.Service,
  SessionEnvironment.Service.of({
    clearCwdFiles: () => Effect.die("unused"),
    hookFilePath: () => Effect.die("unused"),
    invalidate: (id) => Effect.sync(() => sessionEnvironmentInvalidations.push(id)),
    script: (id) =>
      Effect.sync(() => {
        sessionEnvironmentRequests.push(id)
        return sessionEnvironmentScript
      }),
  }),
)

const reset = () => {
  assertions.length = 0
  runs.length = 0
  denyAction = undefined
  runFailure = undefined
  afterPermission = () => Effect.void
  sessionEnvironmentScript = null
  sessionEnvironmentRequests.length = 0
  sessionEnvironmentInvalidations.length = 0
  result = {
    command: "mock",
    exitCode: 0,
    output: Buffer.from("hello\n"),
    stdout: Buffer.from("hello\n"),
    stderr: Buffer.alloc(0),
    outputTruncated: false,
    stdoutTruncated: false,
    stderrTruncated: false,
  }
}

const withTool = <A, E, R>(
  directory: string,
  body: (registry: ToolRegistry.Interface) => Effect.Effect<A, E, R>,
  processLayer: Layer.Layer<AppProcess.Service> = appProcess,
) => {
  const activeLocation = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
  )
  return Effect.gen(function* () {
    return yield* body(yield* ToolRegistry.Service)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(
        LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, LocationMutation.node, BashTool.node, BackgroundJob.node]),
        [
          [Location.node, activeLocation],
          [PermissionV2.node, permission],
          [AppProcess.node, processLayer],
          [Config.node, config],
          [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
          [SessionEnvironment.node, sessionEnvironment],
        ],
      ),
    ),
  )
}

const call = (input: typeof BashTool.Input.Type, id = "call-bash") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "bash", input },
})

const it = testEffect(Layer.empty)

it.live("Ctrl+B releases a real foreground shell without rerunning it and notifies once", () =>
  Effect.acquireUseRelease(Effect.promise(() => tmpdir()), (tmp) => Effect.gen(function* () {
    reset()
    const progress = yield* Deferred.make<void>()
    const notified = yield* Deferred.make<BackgroundJob.Info>()
    const notifications: BackgroundJob.Info[] = []
    const code = "process.stdout.write('started\\n'); while (!await Bun.file('release').exists()) await Bun.sleep(20); process.stdout.write('finished\\n')"
    // Commands excluded from automatic backgrounding must still accept Ctrl+B.
    const command = process.platform === "win32"
      ? `sleep 0; & '${process.execPath.replaceAll("'", "''")}' -e "${code}"`
      : `sleep 0.001; '${process.execPath}' -e "${code}"`
    yield* withTool(tmp.path, (registry) => Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const fiber = yield* settleTool(registry, { ...call({ command, timeout: 15000 }),
        onProgress: () => Deferred.succeed(progress, undefined).pipe(Effect.asVoid),
        onBackgroundTask: info => Effect.sync(() => { notifications.push(info) }).pipe(
          Effect.andThen(Deferred.succeed(notified, info)), Effect.asVoid),
      }).pipe(Effect.forkScoped)
      yield* Deferred.await(progress).pipe(Effect.timeout("10 seconds"))
      const job = (yield* jobs.list()).find(item => item.type === "bash")!
      expect(job.metadata?.background).toBe(false)
      yield* jobs.promote(job.id)
      yield* jobs.promote(job.id)
      const output = yield* Fiber.join(fiber).pipe(Effect.timeout("2 seconds"))
      expect(output.output?.structured).toMatchObject({ task_id: job.id, metadata: { sessionTurnBoundary: true } })
      expect((yield* jobs.get(job.id))?.status).toBe("running")
      expect(notifications).toHaveLength(0)
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), "go"))
      expect((yield* Deferred.await(notified).pipe(Effect.timeout("5 seconds"))).output?.trim()).toBe("started\nfinished")
      expect(notifications).toHaveLength(1)
    }), LayerNode.compile(AppProcess.node))
  }), (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]())), 20000)

it.live("manual background support preserves timeout and partial output for excluded commands", () =>
  Effect.acquireUseRelease(Effect.promise(() => tmpdir()), (tmp) => Effect.gen(function* () {
    reset()
    yield* withTool(tmp.path, (registry) => Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const output = yield* settleTool(registry, call({
        command: process.platform === "win32" ? "sleep 0; Write-Output partial-before-timeout; Start-Sleep -Seconds 30" : "sleep 0; printf partial-before-timeout; sleep 30",
        timeout: 1500,
      }))
      expect(output.output?.structured).toMatchObject({ timeout: true })
      expect(output.output?.structured).not.toHaveProperty("task_id")
      expect(output.output?.structured).not.toHaveProperty("metadata")
      expect(output.output?.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("partial-before-timeout") })]))
      expect(yield* jobs.list()).toEqual([])
    }), LayerNode.compile(AppProcess.node))
  }), (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]())), 15000)

describe("Monitor shared shell runtime", () => {
  it.live("Monitor never reports started when cancelled before process launch", () =>
    Effect.acquireUseRelease(Effect.promise(() => tmpdir()), (tmp) => Effect.gen(function* () {
      reset()
      const launching = yield* Deferred.make<void>()
      const processLayer = Layer.effect(AppProcess.Service, Effect.gen(function* () {
        const service = yield* AppProcess.Service
        return { ...service, run: (...args: Parameters<AppProcess.Interface["run"]>) =>
          Deferred.succeed(launching, undefined).pipe(Effect.andThen(Effect.never), Effect.andThen(service.run(...args))) }
      })).pipe(Layer.provide(LayerNode.compile(AppProcess.node)))
      yield* withTool(tmp.path, (registry) => Effect.gen(function* () {
        const jobs = yield* BackgroundJob.Service
        const fiber = yield* settleTool(registry, { sessionID, ...toolIdentity,
          call: { type: "tool-call", id: "cancel-starting-monitor", name: MonitorTool.name,
            input: { command: "printf unexpected", description: "cancel before launch", persistent: true } } }).pipe(Effect.forkScoped)
        yield* Deferred.await(launching).pipe(Effect.timeout("5 seconds"))
        const job = (yield* jobs.list()).find((item) => item.type === "monitor")!
        yield* jobs.cancel(job.id)
        const settled = yield* Fiber.join(fiber).pipe(Effect.timeout("5 seconds"))
        expect(settled.result.type).toBe("error")
        expect(settled.result).not.toMatchObject({ value: expect.stringContaining("Monitor started") })
      }), processLayer)
    }), (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]())), 15_000)

  it.live("Monitor retains distinct output files when a provider reuses a tool call ID", () =>
    Effect.acquireUseRelease(Effect.promise(() => tmpdir()), (tmp) => {
      reset()
      return withTool(tmp.path, (registry) => Effect.gen(function* () {
        const jobs = yield* BackgroundJob.Service
        const completed: BackgroundJob.Info[] = []
        for (const label of ["FIRST", "SECOND"]) {
          const settled = yield* settleTool(registry, { sessionID, ...toolIdentity,
            call: { type: "tool-call", id: "reused-monitor-id", name: MonitorTool.name,
              input: { command: `printf '${label}\\n'`, description: label } } })
          expect(settled.result.type).toBe("text")
          const output = settled.output!.structured as typeof MonitorTool.Output.Type
          const result = yield* jobs.wait({ id: output.taskId, timeout: 5000 })
          expect(result.info?.status).toBe("completed")
          completed.push(result.info!)
        }
        expect(completed[0]!.metadata!.outputFile).not.toBe(completed[1]!.metadata!.outputFile)
        expect(yield* Effect.promise(() => Bun.file(completed[0]!.metadata!.outputFile as string).text())).toBe("FIRST\n")
        expect(yield* Effect.promise(() => Bun.file(completed[1]!.metadata!.outputFile as string).text())).toBe("SECOND\n")
      }), LayerNode.compile(AppProcess.node))
    }, (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]())), 15_000)

  for (const [label, command, expected] of [
    ["completion", "printf 'MONITOR_UI_TEST started\\n'; sleep 0.3; printf 'heartbeat\\n'", "completed"],
    ["failure", "printf 'MONITOR_UI_TEST started\\n'; sleep 0.3; printf 'intentional failure\\n' >&2; exit 2", "error"],
    ["timeout", "printf 'MONITOR_UI_TEST started\\n'; sleep 30", "cancelled"],
    ["manual stop", "printf 'MONITOR_UI_TEST started\\n'; while true; do sleep 0.3; printf 'heartbeat\\n'; done", "cancelled"],
  ] as const) {
    it.live(`Monitor ${label}: actual process, stdout notifications and terminal state`, () =>
      Effect.acquireUseRelease(Effect.promise(() => tmpdir()), (tmp) => {
        reset()
        return withTool(tmp.path, (registry) => Effect.gen(function* () {
          const jobs = yield* BackgroundJob.Service
          const first = yield* Deferred.make<void>()
          const completed = yield* Deferred.make<BackgroundJob.Info>()
          const notifications: Tool.MonitorEvent[] = []
          const settled = yield* settleTool(registry, {
            sessionID, ...toolIdentity,
            call: { type: "tool-call", id: `monitor-${label}`, name: MonitorTool.name,
              input: { command, description: `MONITOR_UI_TEST ${label}`, timeout_ms: label === "timeout" ? 1000 : 10_000, persistent: label === "manual stop" } },
            onMonitorEvent: (event) => Effect.sync(() => { notifications.push(event) }).pipe(Effect.andThen(Deferred.succeed(first, undefined)), Effect.asVoid),
            onBackgroundTask: (info) => Deferred.succeed(completed, info).pipe(Effect.asVoid),
          })
          expect(settled.result.type).toBe("text")
          const output = settled.output?.structured as typeof MonitorTool.Output.Type
          expect(output.taskId).toBeString()
          expect(output.timeoutMs).toBe(label === "manual stop" ? 0 : label === "timeout" ? 1000 : 10_000)
          yield* Deferred.await(first).pipe(Effect.timeout("10 seconds"))
          if (label === "manual stop") {
            expect((yield* jobs.get(output.taskId))?.status).toBe("running")
            yield* jobs.cancel(output.taskId)
          }
          const final = yield* Deferred.await(completed).pipe(Effect.timeout("15 seconds"))
          expect(final.status).toBe(expected)
          expect(final.type).toBe("monitor")
          expect(final.metadata).toMatchObject({ sessionID, command, background: true })
          expect(notifications[0]?.text).toContain("MONITOR_UI_TEST started")
          expect(notifications.every((event) => event.taskID === output.taskId)).toBe(true)
          expect(notifications.map((event) => event.sequence)).toEqual(notifications.map((_, index) => index))
          const text = yield* Effect.promise(() => Bun.file(final.metadata!.outputFile as string).text())
          if (label === "failure") {
            expect(final.exitCode).toBe(2)
            expect(final.output).toContain("intentional failure")
            expect(text).toContain("intentional failure")
            expect(notifications.some((event) => event.text.includes("intentional failure"))).toBe(false)
          }
          if (label === "timeout") expect(notifications.at(-1)?.text).toContain("Monitor timed out")
          const count = notifications.length
          yield* Effect.sleep("500 millis")
          expect(notifications).toHaveLength(count)
          expect(yield* Effect.promise(() => Bun.file(final.metadata!.outputFile as string).text())).toBe(text)
          expect(assertions[0]?.action).toBe("bash")
        }), LayerNode.compile(AppProcess.node))
      }, (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]())), 30_000)
  }

  it.live("Monitor denial runs no process and uses the Bash permission boundary", () =>
    Effect.acquireUseRelease(Effect.promise(() => tmpdir()), (tmp) => {
      reset()
      denyAction = "bash"
      return withTool(tmp.path, (registry) => Effect.gen(function* () {
        const settled = yield* settleTool(registry, { sessionID, ...toolIdentity,
          call: { type: "tool-call", id: "denied-monitor", name: MonitorTool.name, input: { command: "printf denied", description: "denied" } } })
        expect(settled.result.type).toBe("error")
        expect(runs).toHaveLength(0)
        expect(assertions[0]?.metadata).toMatchObject({ monitor: true, description: "denied" })
        expect(assertions[0]?.denyAliases).toContain("Monitor")
      }))
    }, (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]())) )
})

describe("BashTool", () => {
  test("does not auto-background sleep, git or Bash commands it cannot fully parse", async () => {
    expect(await BashTool.isAutobackgroundingAllowed("sleep 10; echo ready")).toBe(false)
    expect(await BashTool.isAutobackgroundingAllowed("echo ready && git fetch")).toBe(false)
    expect(await BashTool.isAutobackgroundingAllowed("echo ${VALUE}")).toBe(false)
    expect(await BashTool.isAutobackgroundingAllowed("printf ready; node build.js")).toBe(true)
    expect(await BashTool.isAutobackgroundingAllowed("Write-Output $value", true)).toBe(true)
  })

  it.live("auto-backgrounds the same process and reports a real nonzero exit once", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        const script = path.join(tmp.path, "background.mjs")
        return Effect.promise(() => Bun.write(script, "console.log('before-wait'); await Bun.sleep(300); console.error('stderr-kept'); process.exit(7)")).pipe(
          Effect.andThen(withTool(tmp.path, (registry) => Effect.gen(function* () {
            const jobs = yield* BackgroundJob.Service
            const notified = yield* Deferred.make<BackgroundJob.Info>()
            const command = process.platform === "win32"
              ? `& '${process.execPath.replaceAll("'", "''")}' '${script.replaceAll("'", "''")}'`
              : `'${process.execPath}' '${script}'`
            const settled = yield* settleTool(registry, {
              ...call({ command, timeout: 50 }, "call-auto-background"),
              onBackgroundTask: (info) => Deferred.succeed(notified, info).pipe(Effect.asVoid),
            })
            const task = settled.output?.structured as { task_id: string; outputFile: string }
            expect(task.task_id).toEqual(expect.any(String))
            const result = yield* jobs.wait({ id: task.task_id, timeout: 10_000 })
            expect(result.info).toMatchObject({ status: "error", exitCode: 7 })
            expect(result.info?.output).toContain("before-wait")
            expect(result.info?.output).toContain("stderr-kept")
            expect(yield* Deferred.await(notified)).toMatchObject({ id: task.task_id, status: "error", exitCode: 7 })
            const output = yield* Effect.promise(() => Bun.file(task.outputFile).text())
            expect(output).toContain("before-wait")
            expect(output).toContain("stderr-kept")
          }), LayerNode.compile(AppProcess.node))),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
    15000,
  )

  it.live("publishes background output before the real shell exits", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return withTool(tmp.path, (registry) => Effect.gen(function* () {
          const jobs = yield* BackgroundJob.Service
          const command = process.platform === "win32"
            ? "[Console]::WriteLine('shell-ready'); while ($true) { Start-Sleep -Seconds 1 }"
            : "printf 'shell-ready\\n'; while true; do sleep 1; done"
          const settled = yield* settleTool(registry, {
            ...call({ command, run_in_background: true }, "call-live-output"),
            onProgress: () => Effect.void,
          })
          const task = settled.output?.structured as { task_id: string; outputFile: string }
          const notice = settled.output?.content[0]
          expect(notice?.type === "text" && notice.text).toContain(task.outputFile)
          expect(notice?.type === "text" && notice.text).toContain("Use Read")
          yield* Effect.gen(function* () {
            while (true) {
              const output = yield* Effect.promise(async () => {
                const file = Bun.file(task.outputFile)
                return await file.exists() ? file.text() : ""
              })
              if (output.includes("shell-ready")) return
              yield* Effect.sleep("25 millis")
            }
          }).pipe(Effect.timeout("15 seconds"))
          expect((yield* jobs.get(task.task_id))?.status).toBe("running")
          expect((yield* jobs.cancel(task.task_id))?.status).toBe("cancelled")
        }), LayerNode.compile(AppProcess.node))
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
    30_000,
  )

  test("uses Claude command exit semantics for ordinary non-error results", () => {
    expect(interpretBashCommandResult("rg missing src", 1, "", "")).toEqual({
      isError: false,
      message: "No matches found",
    })
    expect(interpretBashCommandResult("printf x | diff a b", 1, "", "")).toEqual({
      isError: false,
      message: "Files differ",
    })
    expect(interpretBashCommandResult("test -f missing", 1, "", "")).toEqual({
      isError: false,
      message: "Condition is false",
    })
    expect(interpretBashCommandResult("rg missing src", 2, "", "").isError).toBe(true)
  })

  test("derives Claude-safe reusable command prefixes", () => {
    expect(reusableCommandPrefix("git commit -m fix")).toBe("git commit")
    expect(reusableCommandPrefix("NODE_ENV=test npm run build")).toBe("npm run")
    expect(reusableCommandPrefix("MY_VAR=value npm run build")).toBeUndefined()
    expect(reusableCommandPrefix("bash -c 'rm -rf /'")).toBeUndefined()
    expect(reusableCommandPrefix("cat README.md")).toBeUndefined()
  })

  test("recognizes Claude image data-URI shell output", () => {
    expect(parseImageDataUri("  data:image/png;base64,AAAA  ")).toEqual({
      mediaType: "image/png",
      data: "AAAA",
    })
    expect(parseImageDataUri("text/plain;base64,AAAA")).toBeUndefined()
  })

  it.live("registers and returns structured successful output from the active Location", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return withTool(tmp.path, (registry) =>
          Effect.gen(function* () {
            const definitions = yield* toolDefinitions(registry)
            expect(definitions.map((tool) => tool.name)).toEqual(["bash", "Monitor"])
            expect(definitions[0]?.inputSchema).toHaveProperty("properties.description")
            expect(definitions[0]?.inputSchema).toHaveProperty("properties.run_in_background")
            expect(definitions[0]?.outputSchema).not.toHaveProperty("properties.output")
            expect(definitions[0]?.outputSchema).not.toHaveProperty("properties.command")
            expect(definitions[0]?.outputSchema).not.toHaveProperty("properties.cwd")
            expect(yield* toolDefinitions(registry, [{ action: "bash", resource: "*", effect: "deny" }])).toEqual([])
            expect(yield* settleTool(registry, call({ command: "pwd" }))).toEqual({
              result: {
                type: "content",
                value: [
                  { type: "text", text: process.platform === "win32" ? "hello" : "hello\n" },
                  { type: "text", text: "Command exited with code 0." },
                ],
              },
              output: {
                structured: {
                  exit: 0,
                  truncated: false,
                  stdout: process.platform === "win32" ? "hello" : "hello\n",
                  stderr: "",
                  interrupted: false,
                  powershell: process.platform === "win32",
                },
                content: [
                  { type: "text", text: process.platform === "win32" ? "hello" : "hello\n" },
                  { type: "text", text: "Command exited with code 0." },
                ],
              },
            })
            expect(runs).toMatchObject([{ cwd: realpathSync(tmp.path) }])
            expect([runs[0]?.command, ...(runs[0]?.args ?? [])].join(" ")).toContain("pwd")
            expect([runs[0]?.command, ...(runs[0]?.args ?? [])].join(" ")).toContain("stodex-")
            expect(runs[0]?.options).toMatchObject({
              combineOutput: process.platform !== "win32",
              maxOutputBytes: BashTool.MAX_CAPTURE_BYTES,
            })
            expect(assertions).toMatchObject([{ sessionID, action: "bash", resources: ["pwd"], save: ["pwd"] }])
          }),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("resolves a relative workdir from the active Location", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return Effect.promise(() => fs.mkdir(path.join(tmp.path, "src"))).pipe(
          Effect.andThen(
            withTool(tmp.path, (registry) => executeTool(registry, call({ command: "pwd", workdir: "src" }))),
          ),
          Effect.andThen(
            Effect.sync(() => expect(runs).toMatchObject([{ cwd: realpathSync(path.join(tmp.path, "src")) }])),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("rejects a workdir that stops being a directory during approval", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        const workdir = path.join(tmp.path, "src")
        afterPermission = (input) =>
          input.action === "bash"
            ? Effect.promise(async () => {
                await fs.rm(workdir, { recursive: true })
                await fs.writeFile(workdir, "not a directory")
              }).pipe(Effect.orDie)
            : Effect.void
        return Effect.promise(() => fs.mkdir(workdir)).pipe(
          Effect.andThen(
            withTool(tmp.path, (registry) => executeTool(registry, call({ command: "pwd", workdir: "src" }))),
          ),
          Effect.andThen(
            Effect.sync(() => {
              expect(runs).toEqual([])
              expect(assertions.map((input) => input.action)).toEqual(["bash"])
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  if (process.platform !== "win32") {
    it.live("executes a real shell command through AppProcess", () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withTool(
            tmp.path,
            (registry) => settleTool(registry, call({ command: "printf core-bash" })),
            LayerNode.compile(AppProcess.node),
          ).pipe(
            Effect.andThen((settled) =>
              Effect.sync(() => {
                expect(settled.result).toEqual({
                  type: "content",
                  value: [
                    { type: "text", text: "core-bash" },
                    { type: "text", text: "Command exited with code 0." },
                  ],
                })
                expect(settled.output?.structured).toMatchObject({
                  exit: 0,
                })
                expect(settled.output?.structured).not.toHaveProperty("output")
              }),
            ),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      ),
    )
  }

  it.live("persists Claude foreground cd state for only the current Session", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.promise(() => fs.mkdir(path.join(tmp.path, "src"))).pipe(
          Effect.andThen(
            withTool(
              tmp.path,
              (registry) =>
                Effect.gen(function* () {
                  reset()
                  const otherSessionID = SessionV2.ID.make("ses_bash_tool_other")
                  const first = yield* settleTool(registry, call({ command: "cd src" }, "call-cd"))
                  expect(first.result.type).not.toBe("error")

                  const current = yield* settleTool(
                    registry,
                    call(
                      { command: process.platform === "win32" ? "(Get-Location).Path" : "pwd" },
                      "call-current",
                    ),
                  )
                  if (current.result.type !== "content") throw new Error("expected content")
                  const currentText = current.result.value[0]
                  if (currentText?.type !== "text") throw new Error("expected text")
                  expect(currentText.text).toContain(realpathSync(path.join(tmp.path, "src")))
                  expect(sessionEnvironmentInvalidations).toEqual([sessionID])

                  const other = yield* settleTool(registry, {
                    ...call(
                      { command: process.platform === "win32" ? "(Get-Location).Path" : "pwd" },
                      "call-other",
                    ),
                    sessionID: otherSessionID,
                  })
                  if (other.result.type !== "content") throw new Error("expected content")
                  const otherText = other.result.value[0]
                  if (otherText?.type !== "text") throw new Error("expected text")
                  expect(otherText.text).toContain(realpathSync(tmp.path))
                }),
              LayerNode.compile(AppProcess.node),
            ),
          ),
        ),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("does not persist Claude background or explicit-workdir cwd changes", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.promise(() => fs.mkdir(path.join(tmp.path, "src"))).pipe(
          Effect.andThen(
            withTool(
              tmp.path,
              (registry) =>
                Effect.gen(function* () {
                  reset()
                  yield* settleTool(registry, call({ command: "cd src", run_in_background: true }, "call-bg"))
                  yield* settleTool(registry, call({ command: "cd ..", workdir: "src" }, "call-workdir"))
                  const current = yield* settleTool(
                    registry,
                    call(
                      { command: process.platform === "win32" ? "(Get-Location).Path" : "pwd" },
                      "call-root",
                    ),
                  )
                  if (current.result.type !== "content") throw new Error("expected content")
                  const currentText = current.result.value[0]
                  if (currentText?.type !== "text") throw new Error("expected text")
                  expect(currentText.text).toContain(realpathSync(tmp.path))
                  expect(sessionEnvironmentInvalidations).toEqual([])
                }),
              LayerNode.compile(AppProcess.node),
            ),
          ),
        ),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("streams Claude foreground progress from a real shell command", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        const progress: Tool.Progress[] = []
        const command =
          process.platform === "win32"
            ? `& '${process.execPath.replaceAll("'", "''")}' -e "process.stdout.write('progress-start\\n'); await Bun.sleep(2300); process.stdout.write('progress-end\\n')"`
            : `"${process.execPath}" -e "process.stdout.write('progress-start\\n'); await Bun.sleep(2300); process.stdout.write('progress-end\\n')"`
        return withTool(
          tmp.path,
          (registry) =>
            settleTool(registry, {
              ...call({ command, timeout: 10_000 }, "call-progress"),
              onProgress: (event) => Effect.sync(() => progress.push(event)),
            }),
          LayerNode.compile(AppProcess.node),
        ).pipe(
          Effect.andThen((settled) =>
            Effect.sync(() => {
              expect(settled.result.type).not.toBe("error")
              expect(progress.length).toBeGreaterThanOrEqual(1)
              expect(progress[0]).toMatchObject({
                structured: {
                  toolUseID: "bash-progress-0",
                  type: process.platform === "win32" ? "powershell_progress" : "bash_progress",
                  output: expect.stringContaining("progress-start"),
                  fullOutput: expect.stringContaining("progress-start"),
                  elapsedTimeSeconds: 2,
                  totalLines: 2,
                  totalBytes: 0,
                  timeoutMs: 10_000,
                },
                content: [],
              })
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("prepends Claude SessionStart environment scripts to Bash execution", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        const script =
          process.platform === "win32"
            ? "$env:CLAUDE_SESSION_VALUE='ready'"
            : "export CLAUDE_SESSION_VALUE=ready"
        sessionEnvironmentScript = script
        const command =
          process.platform === "win32"
            ? "Write-Output $env:CLAUDE_SESSION_VALUE"
            : "printf $CLAUDE_SESSION_VALUE"
        return withTool(tmp.path, (registry) => executeTool(registry, call({ command }))).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              expect(sessionEnvironmentRequests).toEqual([sessionID])
              const invocation = [runs[0]?.command, ...(runs[0]?.args ?? [])].join(" ")
              expect(invocation).toContain(script)
              expect(invocation).toContain(command)
              expect(invocation).toContain("stodex-")
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("approves an explicit external workdir before bash execution", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
      ([active, outside]) => {
        reset()
        return withTool(active.path, (registry) =>
          executeTool(registry, call({ command: "pwd", workdir: outside.path })),
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              expect(assertions.map((item) => item.action)).toEqual(["external_directory", "bash"])
              expect(assertions[0]).toMatchObject({
                resources: [path.join(realpathSync(outside.path), "*").replaceAll("\\", "/")],
              })
              expect(runs).toHaveLength(1)
            }),
          ),
        )
      },
      ([active, outside]) =>
        Effect.promise(() =>
          Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
        ),
    ),
  )

  it.live("does not execute after external-directory or bash denial", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
      ([active, outside]) =>
        Effect.gen(function* () {
          reset()
          denyAction = "external_directory"
          yield* withTool(active.path, (registry) =>
            executeTool(registry, call({ command: "pwd", workdir: outside.path })),
          )
          expect(assertions.map((item) => item.action)).toEqual(["external_directory"])
          expect(runs).toEqual([])

          reset()
          denyAction = "bash"
          yield* withTool(active.path, (registry) => executeTool(registry, call({ command: "pwd" })))
          expect(assertions.map((item) => item.action)).toEqual(["bash"])
          expect(runs).toEqual([])
        }),
      ([active, outside]) =>
        Effect.promise(() =>
          Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
        ),
    ),
  )

  it.live("starts Claude-compatible local background Bash jobs", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        const progress: Tool.Progress[] = []
        return withTool(tmp.path, (registry) =>
          settleTool(
            registry,
            {
              ...call({ command: "printf background", description: "background probe", run_in_background: true }),
              onProgress: (event) => Effect.sync(() => progress.push(event)),
            },
          ),
        ).pipe(
          Effect.andThen((settled) =>
            Effect.sync(() => {
              const taskID = (settled.output?.structured as { task_id?: string } | undefined)?.task_id
              expect(taskID).toEqual(expect.any(String))
              expect(settled.output?.content[0]).toMatchObject({
                type: "text",
                text: expect.stringContaining("You will be notified when it completes"),
              })
              expect(progress).toEqual([])
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("checks compound commands by their Claude subcommand resources", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return withTool(tmp.path, (registry) => executeTool(registry, call({ command: "printf one && printf two" }))).pipe(
          Effect.andThen(
            Effect.sync(() => {
              expect(assertions).toMatchObject([
                {
                  action: "bash",
                  resources: ["printf one && printf two", "printf one", "printf two"],
                },
              ])
              expect(runs).toHaveLength(1)
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("uses one Claude security permission decision without a second ordinary prompt", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return withTool(tmp.path, (registry) => executeTool(registry, call({ command: "echo $(id)" }))).pipe(
          Effect.andThen(
            Effect.sync(() => {
              expect(assertions).toHaveLength(1)
              expect(assertions[0]).toMatchObject({
                action: "bash",
                resources: ["echo $(id)"],
                save: [],
                metadata: { securityCheck: true, check: "ast-too-complex" },
              })
              expect(runs).toHaveLength(1)
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("reports external command arguments as advisory warnings without enforcing approval", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
      ([active, outside]) => {
        reset()
        denyAction = "external_directory"
        const target = path.join(outside.path, "secret.txt")
        return withTool(active.path, (registry) => settleTool(registry, call({ command: `cat ${target}` }))).pipe(
          Effect.andThen((settled) =>
            Effect.sync(() => {
              expect(assertions.map((item) => item.action)).toEqual(["bash"])
              expect(runs).toHaveLength(1)
              expect(settled.output?.structured).toMatchObject({
                truncated: false,
              })
              expect(settled.output?.structured).not.toHaveProperty("warnings")
              expect(settled.output?.content[1]).toMatchObject({
                type: "text",
                text: expect.stringContaining("Warnings:"),
              })
            }),
          ),
        )
      },
      ([active, outside]) =>
        Effect.promise(() =>
          Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
        ),
    ),
  )

  it.live("keeps non-zero exits useful", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        result = {
          ...result,
          exitCode: 7,
          output: Buffer.from("HEAD full output TAIL"),
          stdout: Buffer.from("HEAD full output TAIL"),
        }
        return withTool(tmp.path, (registry) => settleTool(registry, call({ command: "false" }, "call-overflow"))).pipe(
          Effect.andThen((settled) =>
            Effect.sync(() => {
              expect(settled.output?.content[1]).toMatchObject({
                type: "text",
                text: expect.stringContaining("Command failed with exit code 7"),
              })
              expect(settled.output?.structured).toMatchObject({
                exit: 7,
                truncated: false,
              })
              expect(settled.output?.content[0]).toEqual({ type: "text", text: "HEAD full output TAIL" })
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("surfaces bounded process-capture truncation", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        result = { ...result, outputTruncated: true }
        return withTool(tmp.path, (registry) => settleTool(registry, call({ command: "verbose" }))).pipe(
          Effect.andThen((settled) =>
            Effect.sync(() => {
              expect(settled.output?.structured).toMatchObject({ truncated: true })
              expect(settled.output?.content[0]).toMatchObject({
                type: "text",
                text: expect.stringContaining("output capture truncated"),
              })
              expect(settled.output?.structured).not.toHaveProperty("resource")
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("returns a useful timeout settlement", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        runFailure = new AppProcess.AppProcessError({ command: "sleep", cause: new Error("Timed out") })
        return withTool(tmp.path, (registry) => settleTool(registry, call({ command: "sleep 60", timeout: 10 }))).pipe(
          Effect.andThen((settled) =>
            Effect.sync(() => {
              expect(settled.output?.content[1]).toMatchObject({
                type: "text",
                text: expect.stringContaining("Command timed out"),
              })
              expect(settled.output?.structured).toMatchObject({
                timeout: true,
                truncated: false,
              })
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )
})

test("keeps locked deferred parity TODOs visible", async () => {
  const source = await fs.readFile(new URL("../src/tool/bash.ts", import.meta.url), "utf8")
  for (const todo of [
    "Add HTTP background-job observation only after durable status, restart recovery, and authorization are defined.",
    "Revisit process-group cleanup and platform coverage with shell-specific tests if current AppProcess semantics do not fully cover it.",
  ]) {
    expect(source).toContain(`TODO: ${todo}`)
  }
  expect(source).toContain('from "./bash-security"')
  expect(source).toContain("parseImageDataUri")
})
