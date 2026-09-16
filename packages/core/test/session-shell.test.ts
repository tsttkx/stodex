import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Config } from "@opencode-ai/core/config"
import { EventV2 } from "@opencode-ai/core/event"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { AppProcess } from "@opencode-ai/core/process"
import { ProjectV2 } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionShell } from "@opencode-ai/core/session/shell"
import { Effect, Fiber, Layer, Stream } from "effect"
import { testEffect } from "./lib/effect"
import { tmpdir } from "./fixture/tmpdir"

const sessionID = SessionV2.ID.make("ses_shell_test")
const shell = process.platform === "win32" ? "powershell" : "/bin/sh"
const it = testEffect(Layer.empty)

type Published = {
  readonly id: EventV2.ID
  readonly type: string
  readonly data: unknown
}

const withShell = <A, E, R>(
  body: (service: SessionShell.Interface, published: Published[]) => Effect.Effect<A, E, R>,
  processLayer?: Layer.Layer<AppProcess.Service>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => {
      const published: Published[] = []
      const events = EventV2.Service.of({
        publishComputed: () => Effect.die("Computed durable events are unavailable in this shell fixture"),
        publish: (definition, data, options) =>
          Effect.sync(() => {
            const event = {
              id: options?.id ?? EventV2.ID.create(),
              type: definition.type,
              data,
            } as EventV2.Payload<typeof definition>
            published.push(event)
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
      })
      const directory = AbsolutePath.make(tmp.path)
      const replacements = [
        [EventV2.node, Layer.succeed(EventV2.Service, events)],
        [
          Config.node,
          Layer.succeed(
            Config.Service,
            Config.Service.of({
              entries: () =>
                Effect.succeed([
                  new Config.Document({ type: "document", info: new Config.Info({ shell }) }),
                ]),
            }),
          ),
        ],
        [
          Location.node,
          Layer.succeed(
            Location.Service,
            Location.Service.of({
              directory,
              project: { id: ProjectV2.ID.global, directory },
            }),
          ),
        ],
        [Global.node, Global.layerWith({ data: tmp.path })],
        ...(processLayer ? [[AppProcess.node, processLayer]] : []),
      ] as Parameters<typeof AppNodeBuilder.build>[1]
      const layer = AppNodeBuilder.build(SessionShell.node, replacements)
      return SessionShell.Service.use((service) => body(service, published)).pipe(Effect.provide(layer))
    },
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

const input = (command: string, callID: string): SessionShell.Input => ({
  sessionID,
  messageID: SessionMessage.ID.make(`msg_${callID}`),
  callID,
  command,
  resume: false,
})

const ended = (published: Published[]) => {
  const event = published.findLast((item) => item.type === SessionEvent.Shell.Ended.type)
  if (!event) throw new Error("missing Shell.Ended event")
  return event.data as {
    readonly output: string
    readonly stderr?: string
    readonly exitCode?: number
    readonly interrupted?: boolean
    readonly persisted?: boolean
  }
}

describe("SessionShell", () => {
  it.live("runs a real command and publishes durable boundaries", () =>
    withShell((service, published) =>
      Effect.gen(function* () {
        const command = process.platform === "win32" ? "Write-Output 'shell-ok'" : "printf shell-ok"
        yield* service.run(input(command, "success"))

        expect(published.map((event) => event.type)).toEqual([
          SessionEvent.Shell.Started.type,
          SessionEvent.Shell.Ended.type,
        ])
        expect(ended(published)).toMatchObject({
          output: "shell-ok",
          stderr: "",
          exitCode: 0,
          interrupted: false,
          persisted: false,
        })
      }),
    ),
  )

  it.live("uses Claude's non-interactive editor and active-shell environment", () =>
    withShell((service, published) =>
      Effect.gen(function* () {
        const command =
          process.platform === "win32"
            ? "[Console]::Out.Write($env:GIT_EDITOR)"
            : "printf '%s|%s' \"$GIT_EDITOR\" \"$SHELL\""
        yield* service.run(input(command, "environment"))
        const result = ended(published)

        if (process.platform === "win32") {
          expect(result.output).toBe("true")
          return
        }
        expect(result.output).toBe(`true|${shell}`)
      }),
    ),
  )

  it.live("persists Claude foreground cd state into the next bang command", () =>
    withShell((service, published) =>
      Effect.gen(function* () {
        const enter =
          process.platform === "win32"
            ? "New-Item -ItemType Directory -Force src | Out-Null; Set-Location src"
            : "mkdir -p src && cd src"
        yield* service.run(input(enter, "cd-enter"))
        yield* service.run(input(process.platform === "win32" ? "(Get-Location).Path" : "pwd", "cd-check"))

        expect(ended(published).output).toContain("src")
      }),
    ),
  )

  it.live("publishes Claude shell progress after the two-second threshold", () =>
    withShell((service, published) =>
      Effect.gen(function* () {
        const command =
          process.platform === "win32"
            ? "Write-Output 'first'; Start-Sleep -Milliseconds 2300; Write-Output 'last'"
            : "printf 'first\\n'; sleep 2.3; printf last"
        yield* service.run(input(command, "progress"))

        const progress = published.find((event) => event.type === SessionEvent.Shell.Progress.type)?.data as
          | {
              readonly callID: string
              readonly progress: SessionEvent.Shell.ProgressData
            }
          | undefined
        expect(progress?.callID).toBe("progress")
        expect(progress?.progress).toMatchObject({
          type: process.platform === "win32" ? "powershell_progress" : "bash_progress",
          elapsedTimeSeconds: 2,
          totalBytes: 0,
        })
        expect(progress?.progress.output).toContain("first")
        expect(progress?.progress.fullOutput).toContain("first")
        expect(published.at(-1)?.type).toBe(SessionEvent.Shell.Ended.type)
      }),
    ),
    15_000,
  )

  it.live("preserves Claude failure output routing for a real command", () =>
    withShell((service, published) =>
      Effect.gen(function* () {
        const command =
          process.platform === "win32"
            ? "Write-Output 'stdout-value'; [Console]::Error.WriteLine('stderr-value'); exit 9"
            : "printf stdout-value; printf stderr-value >&2; exit 9"
        yield* service.run(input(command, "failure"))
        const result = ended(published)

        expect(result.exitCode).toBe(9)
        expect(result.interrupted).toBe(false)
        if (process.platform === "win32") {
          expect(result.output).toBe("stdout-value")
          expect(result.stderr?.trim()).toBe("stderr-value")
          return
        }
        expect(result.output).toBe("")
        expect(result.stderr).toContain("stdout-value")
        expect(result.stderr).toContain("stderr-value")
      }),
    ),
  )

  it.live("records real process interruption without losing the ended boundary", () =>
    withShell((service, published) =>
      Effect.gen(function* () {
        const command =
          process.platform === "win32"
            ? "Write-Output 'started'; Start-Sleep -Seconds 30"
            : "printf started; sleep 30"
        const fiber = yield* service.run(input(command, "interrupt")).pipe(Effect.forkChild)
        yield* Effect.sleep("500 millis")
        yield* Fiber.interrupt(fiber)

        expect(ended(published)).toMatchObject({ output: "", stderr: "", interrupted: true, persisted: false })
      }),
    ),
    15_000,
  )

  it.live("publishes Claude's generic command failure for a spawn error", () =>
    withShell(
      (service, published) =>
        Effect.gen(function* () {
          yield* service.run(input("never-started", "spawn-failure"))
          const result = ended(published)

          expect(result.output).toBe("")
          expect(result.stderr).toContain("Command failed:")
          expect(result.stderr).toContain("spawn ENOENT")
          expect(result.exitCode).toBeUndefined()
          expect(result.interrupted).toBe(false)
        }),
      Layer.succeed(
        AppProcess.Service,
        AppProcess.Service.of({
          run: () =>
            Effect.fail(
              new AppProcess.AppProcessError({
                command: "missing-shell",
                cause: new Error("spawn ENOENT"),
              }),
            ),
        } as unknown as AppProcess.Interface),
      ),
    ),
  )

  it.live("persists complete real command output and publishes the Claude wrapper", () =>
    withShell((service, published) =>
      Effect.gen(function* () {
        const command =
          process.platform === "win32"
            ? "[Console]::Out.Write('x' * 60000)"
            : "head -c 60000 /dev/zero | tr '\\0' x"
        yield* service.run(input(command, "persist"))
        const result = ended(published)

        expect(result.persisted).toBe(true)
        expect(result.output).toStartWith("<persisted-output>")
        expect(result.output).toEndWith("</persisted-output>")
        const filepath = result.output.match(/Full output saved to: ([^\r\n]+)/)?.[1]
        expect(filepath).toBeDefined()
        expect(yield* Effect.promise(() => Bun.file(filepath!).text())).toBe("x".repeat(60_000))
      }),
    ),
    15_000,
  )

  it.live("preserves Claude's non-persisted failure-output boundary", () =>
    withShell((service, published) =>
      Effect.gen(function* () {
        const command =
          process.platform === "win32"
            ? "[Console]::Out.Write('x' * 60000); exit 9"
            : "head -c 60000 /dev/zero | tr '\\0' x; exit 9"
        yield* service.run(input(command, "failure-persist"))
        const result = ended(published)

        expect(result.exitCode).toBe(9)
        expect(result.persisted).toBe(false)
        if (process.platform === "win32") {
          expect(result.output).toHaveLength(60_000)
          return
        }
        expect(result.output).toBe("")
        expect(result.stderr).toHaveLength(60_000)
      }),
    ),
    15_000,
  )
})
