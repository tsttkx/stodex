export * as BashTool from "./bash"

import path from "path"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { ToolFailure } from "@opencode-ai/llm"
import { Duration, Effect, Layer, Schedule, Schema } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { Config } from "../config"
import { makeLocationNode } from "../effect/app-node"
import { FSUtil } from "../fs-util"
import { LocationMutation } from "../location-mutation"
import { AppProcess } from "../process"
import { PermissionV2 } from "../permission"
import { PositiveInt } from "../schema"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"
import { decodeProcessOutput } from "../util/process-output"
import { interpretBashCommandResult, reusableCommandPrefix } from "./bash-command-semantics"
import { interpretPowerShellCommandResult } from "../session/shell-powershell-command-semantics"
import { splitCommandWithOperators } from "../session/shell-command-parser"
import { SessionEnvironment } from "../session/environment"
import { SessionCwd } from "../session/cwd"
import { trackedCommand } from "../session/cwd-command"
import { tryParseShellCommand } from "../session/shell-quote"
import { parseImageDataUri } from "./bash-output"
import { BackgroundJob } from "../background-job"
import { ToolOutputStore, buildPersistedOutput } from "../tool-output-store"
import { bashSecurityIssueAsync } from "./bash-security"
import { Watcher } from "../filesystem/watcher"
import { Location } from "../location"
import { Shell } from "../shell"

export const name = "bash"
export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1_000
export const MAX_TIMEOUT_MS = 10 * 60 * 1_000
export const MAX_CAPTURE_BYTES = 1024 * 1024

export const Input = Schema.Struct({
  command: Schema.String.annotate({ description: "Shell command string to execute" }),
  description: Schema.String.pipe(Schema.optional).annotate({
    description: "Short description of what the command does",
  }),
  run_in_background: Schema.Boolean.pipe(Schema.optional).annotate({
    description: "Run the command in the background and retrieve it later with TaskOutput",
  }),
  workdir: Schema.String.pipe(Schema.optional).annotate({
    description: "Working directory. Defaults to the active Location; relative paths resolve from that Location.",
  }),
  timeout: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_TIMEOUT_MS))
    .pipe(Schema.optional)
    .annotate({
      description: `Timeout in milliseconds. Defaults to ${DEFAULT_TIMEOUT_MS} and may not exceed ${MAX_TIMEOUT_MS}.`,
    }),
})

const ResultStatus = Schema.Struct({
  exit: Schema.Number.pipe(Schema.optional),
  truncated: Schema.Boolean,
  timeout: Schema.Boolean.pipe(Schema.optional),
  task_id: Schema.String.pipe(Schema.optional),
})

const StructuredOutput = Schema.Struct({
  ...ResultStatus.fields,
  stdout: Schema.String,
  stderr: Schema.String,
  interrupted: Schema.Boolean,
  powershell: Schema.Boolean.pipe(Schema.optional),
})

const Output = Schema.Struct({
  ...ResultStatus.fields,
  output: Schema.String,
  stderr: Schema.String.pipe(Schema.optional),
  powershell: Schema.Boolean.pipe(Schema.optional),
  task_id: Schema.String.pipe(Schema.optional),
  warnings: Schema.Array(Schema.String).pipe(Schema.optional),
})

type Output = typeof Output.Type

const defaultShell = () =>
  Shell.preferred() ?? (process.platform === "win32" ? (process.env.COMSPEC ?? "cmd.exe") : "/bin/sh")

const modelOutput = (command: string, output: Output) => {
  const warnings = output.warnings?.length
    ? `\n\nWarnings:\n${output.warnings.map((warning) => `- ${warning}`).join("\n")}`
    : ""
  if (output.timeout) return `${warnings.trimStart()}${warnings ? "\n\n" : ""}Command timed out before completion.`
  const interpretation = output.powershell
    ? interpretPowerShellCommandResult(command, output.exit ?? 0, output.output, output.stderr ?? "")
    : interpretBashCommandResult(command, output.exit ?? 0, output.output, output.stderr ?? "")
  const status = interpretation.message ?? `Command exited with code ${output.exit}.`
  return `${warnings.trimStart()}${warnings ? "\n\n" : ""}${status}`
}

const isTimeout = (error: AppProcess.AppProcessError) =>
  error.cause instanceof Error && error.cause.message === "Timed out"

/**
 * V2 shell boundary. Bash AST validation and bounded producer capture are
 * implemented locally; platform-specific shells remain outside this boundary.
 */
// TODO: Add HTTP background-job observation only after durable status, restart recovery, and authorization are defined.
// TODO: Revisit process-group cleanup and platform coverage with shell-specific tests if current AppProcess semantics do not fully cover it.

const FILE_ARGUMENT_COMMANDS = new Set([
  "cat",
  "cp",
  "mv",
  "rm",
  "rmdir",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "ln",
  "head",
  "tail",
  "wc",
  "sed",
  "awk",
  "grep",
  "rg",
  "find",
  "diff",
])

const parsedShellTokens = (command: string, rawCommand = command) => {
  const parsed = tryParseShellCommand(command)
  const tokens = parsed.success
    ? parsed.tokens.flatMap((token) => {
        if (typeof token === "string") return [token]
        if ("op" in token && token.op === "glob") return [token.pattern]
        return []
      })
    : []
  // shell-quote treats backslashes as escapes. Preserve raw Windows absolute
  // paths as a fallback so `cat C:\\tmp\\file` remains visible on win32.
  const windowsPaths = rawCommand.match(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"'|;&]+/g) ?? []
  return [...new Set([...tokens, ...windowsPaths])]
}

const permissionResources = (command: string) =>
  Array.from(
    new Set(
      [command, ...splitCommandWithOperators(command).map((part) => part.trim())].filter(
        (part) => part.length > 0 && !/^(?:&&|\|\||[|;&])$/.test(part),
      ),
    ),
  )

const externalCommandDirectories = Effect.fn("BashTool.externalCommandDirectories")(function* (
  fs: FSUtil.Interface,
  command: string,
  cwd: string,
) {
  const directories = new Set<string>()
  for (const segment of splitCommandWithOperators(command)) {
    const tokens = parsedShellTokens(segment, command)
    const commandName = tokens[0]?.toLowerCase()
    if (!commandName || !FILE_ARGUMENT_COMMANDS.has(path.basename(commandName))) continue
    for (const value of tokens.slice(1)) {
      if (!path.isAbsolute(value) || value.startsWith("-")) continue
      const resolved = yield* fs.resolve(value)
      if (FSUtil.contains(cwd, resolved)) continue
      directories.add(yield* fs.resolve(path.dirname(resolved)))
    }
  }
  return [...directories]
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const mutation = yield* LocationMutation.Service
    const fs = yield* FSUtil.Service
    const appProcess = yield* AppProcess.Service
    const config = yield* Config.Service
    const permission = yield* PermissionV2.Service
    const backgroundJobs = yield* BackgroundJob.Service
    const outputStore = yield* ToolOutputStore.Service
    const sessionEnvironment = yield* SessionEnvironment.Service
    const sessionCwd = yield* SessionCwd.Service
    const watcher = yield* Watcher.Service
    const location = yield* Location.Service
    const runtimeContext = yield* Effect.context()
    const runFork = Effect.runForkWith(runtimeContext)

    yield* tools
      .register({
        [name]: Tool.make({
          description: `Execute one shell command string with the host user's filesystem, process, and network authority. The active Location is the default working directory. Relative workdir values resolve from that Location. External workdir values require external_directory approval; best-effort command-argument path warnings are advisory only. Set run_in_background to true for local background execution and use TaskOutput with the returned task ID. Timeout values are milliseconds (default: ${DEFAULT_TIMEOUT_MS}; maximum: ${MAX_TIMEOUT_MS}) for foreground commands. Uses the configured shell when set; otherwise uses the preferred system shell (PowerShell on Windows when available, POSIX shell on Unix).`,
          input: Input,
          output: Output,
          structured: StructuredOutput,
          toStructuredOutput: ({ output }) => ({
            truncated: output.truncated,
            stdout: output.output === "(no output)" ? "" : output.output,
            stderr: output.stderr ?? "",
            interrupted: false,
            ...(output.exit === undefined ? {} : { exit: output.exit }),
            ...(output.timeout === undefined ? {} : { timeout: output.timeout }),
            ...(output.task_id === undefined ? {} : { task_id: output.task_id }),
            ...(output.powershell === undefined ? {} : { powershell: output.powershell }),
          }),
          toModelOutput: ({ input, output }) => {
            if (output.task_id) {
              return [
                {
                  type: "text" as const,
                  text: `Command running in background with ID: ${output.task_id}\nUse TaskOutput with task_id '${output.task_id}' to check progress.`,
                },
              ]
            }
            const image = parseImageDataUri(output.output)
            if (image) return [{ type: "file" as const, data: image.data, mime: image.mediaType }]
            return [
              { type: "text" as const, text: [output.output, output.stderr].filter(Boolean).join("\n") },
              { type: "text" as const, text: modelOutput(input.command, output) },
            ]
          },
          execute: (input, context) =>
            Effect.gen(function* () {
              const source = {
                type: "tool" as const,
                messageID: context.assistantMessageID,
                callID: context.toolCallID,
              }
              const activeCwd =
                input.workdir === undefined
                  ? yield* sessionCwd.recover(context.sessionID, location.directory)
                  : undefined
              const target = yield* mutation.resolve({ path: input.workdir ?? activeCwd ?? ".", kind: "directory" })
              const external = target.externalDirectory
              if (external)
                yield* permission.assert({
                  ...LocationMutation.externalDirectoryPermission(external),
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source,
                })
              const warnings = (yield* externalCommandDirectories(fs, input.command, target.canonical)).map(
                (directory) =>
                  `Command argument references external directory ${path.join(directory, "*").replaceAll("\\", "/")}. Bash runs with host-user filesystem, process, and network authority; this scan is advisory only.`,
              )
              const reusablePrefix = reusableCommandPrefix(input.command)
              const security = yield* Effect.promise(() => bashSecurityIssueAsync(input.command))
              if (security)
                yield* permission.assert({
                  action: name,
                  resources: [input.command],
                  save: [],
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source,
                  metadata: { securityCheck: true, check: security.check, reason: security.message },
                })
              else
                yield* permission.assert({
                  action: name,
                  resources: permissionResources(input.command),
                  save: [input.command, ...(reusablePrefix ? [`${reusablePrefix} *`] : [])],
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source,
                })

              if ((yield* fs.stat(target.canonical)).type !== "Directory")
                return yield* Effect.fail(new Error(`Working directory is not a directory: ${target.canonical}`))

              const entries = yield* config.entries()
              const shell = Shell.preferred(Config.latest(entries, "shell")) ?? defaultShell()
              const powershell = Shell.ps(shell)
              const sessionEnvScript = yield* sessionEnvironment.script(context.sessionID)
              const cwdFile =
                input.workdir === undefined && input.run_in_background !== true
                  ? path.join(tmpdir(), `stodex-${randomUUID()}-cwd`)
                  : undefined
              const commandText = sessionEnvScript ? `${sessionEnvScript} && ${input.command}` : input.command
              const prepared = cwdFile
                ? trackedCommand(shell, input.command, cwdFile, sessionEnvScript ?? undefined)
                : commandText
              const command = ChildProcess.make(shell, Shell.args(shell, prepared, target.canonical), {
                cwd: target.canonical,
                extendEnv: true,
                env: {
                  TERM: "dumb",
                  GIT_EDITOR: "true",
                  SHELL: powershell ? undefined : shell,
                },
                stdin: "ignore",
                detached: process.platform !== "win32",
                forceKillAfter: Duration.seconds(3),
              })
              const runProcess = (
                timeout?: number,
                onOutput?: (chunk: Uint8Array) => void,
                onStart?: () => void,
              ) =>
                appProcess.run(command, {
                  combineOutput: !powershell,
                  ...(timeout === undefined ? {} : { timeout: Duration.millis(timeout) }),
                  maxOutputBytes: MAX_CAPTURE_BYTES,
                  maxErrorBytes: MAX_CAPTURE_BYTES,
                  ...(onOutput ? { onStdout: onOutput } : {}),
                  ...(onStart ? { onStart } : {}),
                })
              const persistBackgroundOutput = (result: AppProcess.RunResult) =>
                Effect.gen(function* () {
                  const stdout = powershell
                    ? decodeProcessOutput(result.stdout).trimEnd()
                    : decodeProcessOutput(result.output ?? result.stdout)
                  const stderr = powershell ? decodeProcessOutput(result.stderr) : ""
                  const output = [stdout, stderr].filter(Boolean).join("\n") || "(no output)"
                  const truncated = result.outputTruncated === true || result.stdoutTruncated || result.stderrTruncated
                  const limits = yield* outputStore.limits()
                  const exceedsLimits =
                    truncated ||
                    Buffer.byteLength(output, "utf8") > limits.maxBytes ||
                    output.split("\n").length > limits.maxLines
                  if (!exceedsLimits) return output
                  return buildPersistedOutput(
                    yield* outputStore.persist({
                      sessionID: context.sessionID,
                      toolCallID: context.toolCallID,
                      content: output,
                    }),
                  )
                })
              if (input.run_in_background === true) {
                const job = yield* backgroundJobs.start({
                  type: "bash",
                  title: input.description ?? input.command,
                  metadata: { sessionID: context.sessionID, command: input.command },
                  run: runProcess().pipe(Effect.flatMap(persistBackgroundOutput)),
                })
                return {
                  output: "",
                  truncated: false,
                  task_id: job.id,
                  powershell,
                  ...(warnings.length ? { warnings } : {}),
                }
              }
              const timeout = input.timeout ?? DEFAULT_TIMEOUT_MS
              const capture = outputStore.capture?.({ sessionID: context.sessionID, toolCallID: context.toolCallID })
              const progress = bashProgress()
              const started = Promise.withResolvers<void>()
              let startedAt = Date.now()
              let progressCounter = 0
              const execute = runProcess(
                timeout,
                (chunk) => {
                  capture?.append(chunk)
                  progress.append(chunk)
                },
                () => {
                  startedAt = Date.now()
                  started.resolve()
                },
              )
              const running = context.onProgress
                ? execute.pipe(
                    Effect.raceFirst(
                      Effect.promise(() => started.promise).pipe(
                        Effect.andThen(Effect.sleep("2 seconds")),
                        Effect.andThen(
                          Effect.suspend(() => {
                            const snapshot = progress.snapshot(Math.floor((Date.now() - startedAt) / 1_000))
                            return context.onProgress!({
                              structured: {
                                toolUseID: `bash-progress-${progressCounter++}`,
                                type: powershell ? "powershell_progress" : "bash_progress",
                                ...snapshot,
                                ...(input.timeout ? { timeoutMs: timeout } : {}),
                              },
                              content: [],
                            })
                          }).pipe(Effect.repeat(Schedule.spaced("1 second"))),
                        ),
                        Effect.andThen(Effect.never),
                      ),
                    ),
                  )
                : execute
              const result = yield* running
                .pipe(
                  Effect.ensuring(capture ? capture.flush().pipe(Effect.catch(() => Effect.void)) : Effect.void),
                  Effect.onError(() =>
                    cwdFile ? fs.remove(cwdFile, { force: true }).pipe(Effect.ignore) : Effect.void,
                  ),
                  Effect.catchTag("AppProcessError", (error) =>
                    isTimeout(error) ? Effect.succeed(undefined) : Effect.fail(error),
                  ),
                )
              if (cwdFile) {
                const newCwd = yield* fs
                  .readFileString(cwdFile)
                  .pipe(
                    Effect.map((value) => FSUtil.windowsPath(value.trim())),
                    Effect.catch(() => Effect.succeed(undefined)),
                    Effect.ensuring(fs.remove(cwdFile, { force: true }).pipe(Effect.ignore)),
                  )
                if (newCwd && newCwd.normalize("NFC") !== target.canonical.normalize("NFC")) {
                  const physical = yield* sessionCwd.set({
                    sessionID: context.sessionID,
                    path: newCwd,
                    relativeTo: target.canonical,
                  })
                  yield* sessionEnvironment.invalidate(context.sessionID)
                  yield* Effect.sync(() =>
                    runFork(
                      watcher.cwdChanged({ sessionID: context.sessionID, oldCwd: target.canonical, newCwd: physical }),
                    ),
                  )
                }
              }
              if (!result) {
                if (capture) yield* capture.finalize({ persist: false })
                return {
                  output: `Command exceeded timeout of ${timeout} ms. Retry with a larger timeout if the command is expected to take longer.`,
                  truncated: false,
                  timeout: true,
                  powershell,
                  ...(warnings.length ? { warnings } : {}),
                }
              }

              const stdout = powershell
                ? decodeProcessOutput(result.stdout).trimEnd()
                : decodeProcessOutput(result.output ?? result.stdout)
              const stderr = powershell ? decodeProcessOutput(result.stderr) : ""
              const truncated = result.outputTruncated === true || result.stdoutTruncated || result.stderrTruncated
              const output = stdout || (stderr ? "" : "(no output)")
              const persisted = capture
                ? yield* capture.finalize({ persist: truncated })
                : undefined
              const notice = truncated
                ? "[output capture truncated at the in-memory safety limit]"
                : undefined
              return {
                exit: result.exitCode,
                output: persisted ? buildPersistedOutput(persisted) : notice ? `${output}\n\n${notice}` : output,
                stderr: stderr || undefined,
                powershell,
                truncated,
                ...(warnings.length ? { warnings } : {}),
              }
            }).pipe(Effect.mapError(() => new ToolFailure({ message: `Unable to execute command: ${input.command}` }))),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/bash",
  layer,
  deps: [
    ToolRegistry.node,
    LocationMutation.node,
    FSUtil.node,
    AppProcess.node,
    Config.node,
    PermissionV2.node,
    BackgroundJob.node,
    ToolOutputStore.node,
    SessionEnvironment.node,
    SessionCwd.node,
    Watcher.node,
    Location.node,
  ],
})

function bashProgress() {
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
