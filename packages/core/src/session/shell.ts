export * as SessionShell from "./shell"

import { Cause, Context, DateTime, Effect, Exit, Fiber, Layer, Schedule } from "effect"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { ChildProcess } from "effect/unstable/process"
import { Config } from "../config"
import { makeLocationNode } from "../effect/app-node"
import { EventV2 } from "../event"
import { Location } from "../location"
import { AppProcess } from "../process"
import { Shell } from "../shell"
import { ToolOutputStore } from "../tool-output-store"
import { FSUtil } from "../fs-util"
import { Watcher } from "../filesystem/watcher"
import { decodeProcessOutput } from "../util/process-output"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { interpretBashCommandResult } from "./shell-bash-command-semantics"
import { interpretPowerShellCommandResult } from "./shell-powershell-command-semantics"
import { SessionCwd } from "./cwd"
import { trackedCommand } from "./cwd-command"
import { SessionEnvironment } from "./environment"

export type Input = {
  readonly id?: EventV2.ID
  readonly sessionID: SessionSchema.ID
  readonly messageID: SessionMessage.ID
  readonly callID: string
  readonly command: string
  readonly resume: boolean
}

export interface Interface {
  readonly run: (input: Input) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/SessionShell") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const appProcess = yield* AppProcess.Service
    const config = yield* Config.Service
    const events = yield* EventV2.Service
    const location = yield* Location.Service
    const outputStore = yield* ToolOutputStore.Service
    const fs = yield* FSUtil.Service
    const sessionCwd = yield* SessionCwd.Service
    const sessionEnvironment = yield* SessionEnvironment.Service
    const watcher = yield* Watcher.Service
    const runtimeContext = yield* Effect.context()
    const runFork = Effect.runForkWith(runtimeContext)

    const run = Effect.fn("SessionShell.run")((input: Input) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* events.publish(
            SessionEvent.Shell.Started,
            {
              sessionID: input.sessionID,
              messageID: input.messageID,
              timestamp: yield* DateTime.now,
              callID: input.callID,
              command: input.command,
              resume: input.resume,
            },
            { id: input.id },
          )

          const shell = Shell.preferred(Config.latest(yield* config.entries(), "shell"))
          const powershell = Shell.ps(shell)
          const cwd = yield* sessionCwd.recover(input.sessionID, location.directory).pipe(Effect.orDie)
          const cwdFile = path.join(tmpdir(), `stodex-${randomUUID()}-cwd`)
          const progress = shellProgress()
          const started = Promise.withResolvers<void>()
          let startedAt = Date.now()
          const command = ChildProcess.make(shell, Shell.args(shell, trackedCommand(shell, input.command, cwdFile), cwd), {
            cwd,
            extendEnv: true,
            env: {
              TERM: "dumb",
              GIT_EDITOR: "true",
              SHELL: powershell ? undefined : shell,
            },
            stdin: "ignore",
            detached: process.platform !== "win32",
            forceKillAfter: "3 seconds",
          })
          const progressFiber = yield* Effect.promise(() => started.promise)
            .pipe(
              Effect.andThen(Effect.sleep("2 seconds")),
              Effect.andThen(
                Effect.gen(function* () {
                  yield* events.publish(SessionEvent.Shell.Progress, {
                    sessionID: input.sessionID,
                    timestamp: yield* DateTime.now,
                    callID: input.callID,
                    progress: {
                      type: powershell ? "powershell_progress" : "bash_progress",
                      ...progress.snapshot(Math.floor((Date.now() - startedAt) / 1_000)),
                    },
                  })
                }).pipe(Effect.repeat(Schedule.spaced("1 second"))),
              ),
              Effect.forkChild,
            )
          const executed = yield* restore(
            appProcess.run(command, {
              combineOutput: !powershell,
              onStart: () => {
                startedAt = Date.now()
                started.resolve()
              },
              onStdout: progress.append,
            }),
          ).pipe(Effect.exit)
          yield* Fiber.interrupt(progressFiber)
          const newCwd = yield* fs
            .readFileString(cwdFile)
            .pipe(
              Effect.map((value) => FSUtil.windowsPath(value.trim())),
              Effect.catch(() => Effect.succeed(undefined)),
              Effect.ensuring(fs.remove(cwdFile, { force: true }).pipe(Effect.ignore)),
            )
          if (newCwd && newCwd.normalize("NFC") !== cwd) {
            const physical = yield* sessionCwd
              .set({ sessionID: input.sessionID, path: newCwd, relativeTo: cwd })
              .pipe(Effect.orDie)
            yield* sessionEnvironment.invalidate(input.sessionID)
            yield* Effect.sync(() =>
              runFork(watcher.cwdChanged({ sessionID: input.sessionID, oldCwd: cwd, newCwd: physical })),
            )
          }
          const interrupted = Exit.isFailure(executed) && Cause.hasInterrupts(executed.cause)
          const failed = Exit.isFailure(executed) && !interrupted
          const result = Exit.isSuccess(executed) ? executed.value : undefined
          const stdout = result
            ? stripEmptyLines(
                powershell
                  ? decodeProcessOutput(result.output ?? result.stdout).trimEnd()
                  : decodeProcessOutput(result.output ?? result.stdout),
              )
            : ""
          const stderr = result
            ? powershell
              ? decodeProcessOutput(result.stderr)
              : stripEmptyLines(decodeProcessOutput(result.stderr))
            : ""
          const interpretation = result
            ? powershell
              ? interpretPowerShellCommandResult(input.command, result.exitCode, stdout, stderr)
              : interpretBashCommandResult(input.command, result.exitCode, stdout, stderr)
            : undefined
          const commandFailed = interpretation?.isError === true
          const output = commandFailed && !powershell ? "" : stdout
          const error = failed
            ? `Command failed: ${String(Cause.squash(executed.cause))}`
            : commandFailed && !powershell
              ? stdout
              : stderr
          const bounded =
            !interrupted && !failed && !commandFailed && output
              ? yield* outputStore
                  .bound({
                    sessionID: input.sessionID,
                    toolCallID: input.callID,
                    toolName: "bash",
                    output: { structured: {}, content: [{ type: "text", text: output }] },
                  })
                  .pipe(Effect.orDie)
              : undefined
          const persisted = bounded?.output.content.find((item) => item.type === "text")?.text

          yield* events.publish(SessionEvent.Shell.Ended, {
            sessionID: input.sessionID,
            timestamp: yield* DateTime.now,
            callID: input.callID,
            output: persisted ?? output,
            stderr: error,
            interrupted,
            persisted: bounded !== undefined && bounded.outputPaths.length > 0,
            ...(result ? { exitCode: result.exitCode } : {}),
          })
        }),
      ),
    )

    return Service.of({ run })
  }),
)

function stripEmptyLines(content: string) {
  const lines = content.split("\n")
  const start = lines.findIndex((line) => line.trim() !== "")
  if (start < 0) return ""
  const end = lines.findLastIndex((line) => line.trim() !== "")
  return lines.slice(start, end + 1).join("\n")
}

function shellProgress() {
  const maxTailBytes = 4_096
  let tail = Buffer.alloc(0)
  let totalBytes = 0
  let totalLines = 0
  const append = (chunk: Uint8Array) => {
    if (chunk.length === 0) return
    totalBytes += chunk.length
    if (totalLines === 0) totalLines = 1
    for (const byte of chunk) if (byte === 0x0a) totalLines++
    tail = Buffer.concat([tail, chunk]).subarray(-maxTailBytes)
  }
  const snapshot = (elapsedTimeSeconds: number) => {
    const content = decodeProcessOutput(tail)
    let position = content.length
    let lastFive = 0
    let lastHundred = 0
    let lines = 0
    while (position > 0) {
      position = content.lastIndexOf("\n", position - 1)
      lines++
      if (lines === 5) lastFive = position <= 0 ? 0 : position + 1
      if (lines === 100) lastHundred = position <= 0 ? 0 : position + 1
    }
    return {
      output: content.slice(lastFive),
      fullOutput: content.slice(lastHundred),
      elapsedTimeSeconds,
      totalLines,
      totalBytes: tail.length < totalBytes ? totalBytes : 0,
    }
  }
  return { append, snapshot }
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    AppProcess.node,
    Config.node,
    EventV2.node,
    Location.node,
    ToolOutputStore.node,
    FSUtil.node,
    SessionCwd.node,
    SessionEnvironment.node,
    Watcher.node,
  ],
})
