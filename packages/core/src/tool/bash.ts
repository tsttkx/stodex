export * as BashTool from "./bash"

import path from "path"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { Deferred, Duration, Effect, Layer, Schedule, Schema } from "effect"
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
import { MonitorTool } from "./monitor"
import { Identifier } from "../id/id"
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
import { getDefaultBashTimeoutMs, getMaxBashTimeoutMs } from "../util/shell-timeouts"

export const name = "bash"
export const DEFAULT_TIMEOUT_MS = getDefaultBashTimeoutMs()
export const MAX_TIMEOUT_MS = getMaxBashTimeoutMs()
export const MAX_CAPTURE_BYTES = 1024 * 1024

export const Input = Schema.Struct({
  command: Schema.String.annotate({ description: "Shell command string to execute" }),
  description: Schema.String.pipe(Schema.optional).annotate({
    description: "Short description of what the command does",
  }),
  run_in_background: Schema.Boolean.pipe(Schema.optional).annotate({
    description: "Run the command in the background and read its output file when needed",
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
  metadata: Schema.Struct({ sessionTurnBoundary: Schema.Boolean }).pipe(Schema.optional),
  exit: Schema.Number.pipe(Schema.optional),
  truncated: Schema.Boolean,
  timeout: Schema.Boolean.pipe(Schema.optional),
  task_id: Schema.String.pipe(Schema.optional),
  outputFile: Schema.String.pipe(Schema.optional),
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
    const runPromise = Effect.runPromiseWith(runtimeContext)

    const execute = (input: typeof Input.Type, context: Tool.Context, monitor?: typeof MonitorTool.Input.Type) =>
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
            ...(monitor ? { denyAliases: [MonitorTool.name, MonitorTool.name.toLowerCase()] } : {}),
            resources: [input.command],
            save: [],
            sessionID: context.sessionID,
            agent: context.agent,
            source,
            metadata: {
              securityCheck: true,
              check: security.check,
              reason: security.message,
              ...(monitor ? { monitor: true, command: input.command, description: monitor.description } : {}),
            },
          })
        else
          yield* permission.assert({
            action: name,
            ...(monitor ? { denyAliases: [MonitorTool.name, MonitorTool.name.toLowerCase()] } : {}),
            resources: permissionResources(input.command),
            save: [input.command, ...(reusablePrefix ? [`${reusablePrefix} *`] : [])],
            sessionID: context.sessionID,
            agent: context.agent,
            source,
            ...(monitor ? { metadata: { monitor: true, command: input.command, description: monitor.description } } : {}),
          })

        if ((yield* fs.stat(target.canonical)).type !== "Directory")
          return yield* Effect.fail(new Error(`Working directory is not a directory: ${target.canonical}`))

        const entries = yield* config.entries()
        const preferred = Shell.preferred(Config.latest(entries, "shell")) ?? defaultShell()
        const shell = monitor ? (Shell.posix(preferred) ? preferred : Shell.gitbash()) : preferred
        if (!shell) return yield* Effect.fail(new Error("Monitor requires Bash. Install Git for Windows or configure a POSIX shell."))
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
        const command = ChildProcess.make(shell, monitor ? ["-c", prepared] : Shell.args(shell, prepared, target.canonical), {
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
          onOutput?: (chunk: Uint8Array) => void | Promise<void>,
          onStart?: () => void,
          onErrorOutput?: (chunk: Uint8Array) => void | Promise<void>,
        ) =>
          appProcess.run(command, {
            combineOutput: !powershell && !monitor,
            ...(timeout === undefined ? {} : { timeout: Duration.millis(timeout) }),
            maxOutputBytes: MAX_CAPTURE_BYTES,
            maxErrorBytes: MAX_CAPTURE_BYTES,
            ...(onOutput ? { onStdout: onOutput } : {}),
            ...(onOutput && powershell ? { onStderr: onOutput } : {}),
            ...(onErrorOutput ? { onStderr: onErrorOutput } : {}),
            ...(onStart ? { onStart } : {}),
          })
        const timeout = input.timeout ?? DEFAULT_TIMEOUT_MS
        const taskID = Identifier.ascending("job")
        const capture = outputStore.capture?.({
          sessionID: context.sessionID,
          // Provider call IDs can repeat across turns; each monitor owns its live output.
          toolCallID: monitor ? `${context.toolCallID}_${taskID}` : context.toolCallID,
        })
        const backgroundDisabled = ["1", "true"].includes(
          process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS?.toLowerCase() ?? "",
        )
        if (monitor && backgroundDisabled)
          return yield* Effect.fail(new Error("Monitor is unavailable while background tasks are disabled."))
        const canBackground = !backgroundDisabled
        const canAutoBackground = input.run_in_background === true ||
          (yield* Effect.promise(() => isAutobackgroundingAllowed(input.command, powershell)))
        let background = !backgroundDisabled && input.run_in_background === true
        let automaticallyBackgrounded = false
        let manuallyBackgrounded = false
        if (background && capture) yield* capture.spill()
        const progress = bashProgress()
        const started = Promise.withResolvers<void>()
        let processStarted = false
        let startedAt = Date.now()
        let progressCounter = 0
        let outputBytes = 0
        let sequence = 0
        const notifyMonitor = (text: string) => context.onMonitorEvent?.({
          taskID, description: monitor!.description, sequence: sequence++, text,
        }) ?? Effect.void
        const monitorStream = monitor ? MonitorTool.stream({
          notify: (text) => runPromise(notifyMonitor(text)),
          stop: () => { runFork(backgroundJobs.cancel(taskID)) },
        }) : undefined
        const appendOutput = async (chunk: Uint8Array) => {
          outputBytes += chunk.byteLength
          if (background && outputBytes > 5 * 1024 * 1024 * 1024)
            throw new Error("Background command killed: output file exceeded 5GB")
          progress.append(chunk)
          await capture?.append(chunk)
        }
        const processRun = runProcess(
          canBackground ? undefined : timeout,
          async (chunk) => {
            await appendOutput(chunk)
            await monitorStream?.push(chunk)
          },
          () => {
            processStarted = true
            startedAt = Date.now()
            started.resolve()
          },
          monitor ? appendOutput : undefined,
        )
        const processWithEvents = monitorStream
          ? processRun.pipe(Effect.tap(() => Effect.tryPromise(() => monitorStream.finish())))
          : processRun
        const running = context.onProgress && !monitor
          ? processWithEvents.pipe(
              Effect.raceFirst(
                Effect.promise(() => started.promise).pipe(
                  Effect.andThen(Effect.sleep("2 seconds")),
                  Effect.andThen(
                    Effect.suspend(() => {
                      const snapshot = progress.snapshot(Math.floor((Date.now() - startedAt) / 1_000))
                      return background
                        ? Effect.void
                        : context.onProgress!({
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
          : processWithEvents
        const perform = Effect.gen(function* () {
          const result = yield* (monitor && !monitor.persistent
            ? running.pipe(Effect.timeoutOrElse({ duration: Duration.millis(monitor.timeout_ms ?? MonitorTool.DEFAULT_TIMEOUT_MS),
                orElse: () => notifyMonitor("[Monitor timed out — re-arm if needed.]").pipe(Effect.andThen(Effect.interrupt)),
              }))
            : running).pipe(
            Effect.ensuring(Effect.sync(() => monitorStream?.close())),
            Effect.ensuring(capture ? capture.flush().pipe(Effect.catch(() => Effect.void)) : Effect.void),
            Effect.onError(() =>
              cwdFile ? fs.remove(cwdFile, { force: true }).pipe(Effect.ignore) : Effect.void,
            ),
            Effect.catchTag("AppProcessError", (error) =>
              isTimeout(error) ? Effect.succeed(undefined) : Effect.fail(error),
            ),
          )
          if (cwdFile) {
            const newCwd = yield* fs.readFileString(cwdFile).pipe(
              Effect.map((value) => FSUtil.windowsPath(value.trim())),
              Effect.catch(() => Effect.succeed(undefined)),
              Effect.ensuring(fs.remove(cwdFile, { force: true }).pipe(Effect.ignore)),
            )
            if (!background && newCwd && newCwd.normalize("NFC") !== target.canonical.normalize("NFC")) {
              const physical = yield* sessionCwd.set({
                sessionID: context.sessionID,
                path: newCwd,
                relativeTo: target.canonical,
              })
              yield* sessionEnvironment.invalidate(context.sessionID)
              yield* Effect.sync(() =>
                runFork(
                  watcher.cwdChanged({
                    sessionID: context.sessionID,
                    oldCwd: target.canonical,
                    newCwd: physical,
                  }),
                ),
              )
            }
          }
          if (!result) {
            const partial = capture ? yield* capture.finalize({ persist: true }) : undefined
            return {
              output: [
                partial ? buildPersistedOutput(partial) : undefined,
                `Command exceeded timeout of ${timeout} ms. Retry with a larger timeout if the command is expected to take longer.`,
              ]
                .filter(Boolean)
                .join("\n\n"),
              truncated: false,
              timeout: true,
              powershell,
              ...(warnings.length ? { warnings } : {}),
            }
          }

          const stdout = powershell
            ? decodeProcessOutput(result.stdout).trimEnd()
            : decodeProcessOutput(result.output ?? result.stdout)
          const stderr = powershell || monitor ? decodeProcessOutput(result.stderr) : ""
          const truncated = result.outputTruncated === true || result.stdoutTruncated || result.stderrTruncated
          const output = stdout || (stderr ? "" : "(no output)")
          const persisted = capture ? yield* capture.finalize({ persist: background || truncated }) : undefined
          const notice = truncated ? "[output capture truncated at the in-memory safety limit]" : undefined
          return {
            exit: result.exitCode,
            output:
              persisted && truncated
                ? buildPersistedOutput(persisted)
                : notice
                  ? `${output}\n\n${notice}`
                  : output,
            stderr: stderr || undefined,
            powershell,
            truncated,
            ...(warnings.length ? { warnings } : {}),
          }
        })
        const captured = perform.pipe(
          Effect.tapError(() =>
            capture ? capture.finalize({ persist: true }).pipe(Effect.ignore) : Effect.void,
          ),
          Effect.onInterrupt(() =>
            capture ? capture.finalize({ persist: true }).pipe(Effect.ignore) : Effect.void,
          ),
        )
        if (!canBackground) return yield* captured
        const completed = yield* Deferred.make<Output, unknown>()
        const job = yield* backgroundJobs.start({
          id: taskID,
          type: monitor ? "monitor" : "bash",
          title: input.description ?? input.command,
          metadata: {
            sessionID: context.sessionID,
            command: input.command,
            background,
            outputFile: capture?.filepath,
          },
          onPromote: Effect.sync(() => {
            background = true
          }).pipe(Effect.andThen(capture ? capture.spill().pipe(Effect.orDie) : Effect.void)),
          onComplete: (info) =>
            info.metadata?.background === true && context.onBackgroundTask
              ? context.onBackgroundTask(info)
              : Effect.void,
          run: captured.pipe(
            Effect.onExit((exit) => Deferred.done(completed, exit)),
            Effect.map((output: Output) => ({
              output: [output.output, output.stderr].filter(Boolean).join("\n"),
              exitCode: output.exit,
              failed:
                output.timeout === true ||
                (monitor ? output.exit !== 0 : (powershell ? interpretPowerShellCommandResult : interpretBashCommandResult)(
                  input.command,
                  output.exit ?? 0,
                  output.output,
                  output.stderr ?? "",
                ).isError),
            })),
          ),
        })
        if (monitor) yield* Effect.promise(() => started.promise).pipe(
          Effect.raceFirst(backgroundJobs.wait({ id: job.id }).pipe(Effect.flatMap(({ info }) =>
            !processStarted
              ? Effect.fail(new Tool.Failure({ message: info?.error ?? "Monitor was stopped before its process started" }))
              : Effect.void))),
          Effect.onInterrupt(() => backgroundJobs.cancel(job.id).pipe(Effect.asVoid)),
        )
        if (!background) {
          const observed = yield* backgroundJobs.wait({ id: job.id, timeout }).pipe(
            Effect.raceFirst(
              backgroundJobs.waitForPromotion(job.id).pipe(Effect.map((info) => ({ info, timedOut: true }))),
            ),
            Effect.onInterrupt(() =>
              backgroundJobs.cancel(job.id).pipe(Effect.andThen(backgroundJobs.forget(job.id))),
            ),
          )
          if (!observed.timedOut)
            return yield* Deferred.await(completed).pipe(Effect.ensuring(backgroundJobs.forget(job.id)))
          if (observed.info?.metadata?.background !== true && !canAutoBackground) {
            yield* backgroundJobs.cancel(job.id)
            yield* backgroundJobs.forget(job.id)
            const partial = capture ? yield* capture.finalize({ persist: true }) : undefined
            return {
              output: [partial ? buildPersistedOutput(partial) : undefined,
                `Command exceeded timeout of ${timeout} ms. Retry with a larger timeout if the command is expected to take longer.`].filter(Boolean).join("\n\n"),
              truncated: false, timeout: true, powershell,
              ...(warnings.length ? { warnings } : {}),
            }
          }
          automaticallyBackgrounded = observed.info?.metadata?.background !== true
          manuallyBackgrounded = !automaticallyBackgrounded
          const promoted = yield* backgroundJobs.promote(job.id)
          if (!promoted)
            return yield* Deferred.await(completed).pipe(Effect.ensuring(backgroundJobs.forget(job.id)))
        }
        return {
          output: automaticallyBackgrounded
            ? `Command did not complete within its ${timeout / 1000}s timeout and was moved to the background.\nSession cwd remains ${target.canonical}; directory changes made by the backgrounded command do not apply to subsequent commands.`
            : "",
          truncated: false,
          task_id: job.id,
          ...(manuallyBackgrounded ? { metadata: { sessionTurnBoundary: true } } : {}),
          outputFile: capture?.filepath,
          powershell,
          ...(warnings.length ? { warnings } : {}),
        }
      }).pipe(
        Effect.mapError((error) => Tool.executionFailure(error, `Unable to execute command: ${input.command}`)),
      )

    yield* tools
      .register({
        [name]: Tool.make({
          description: `Execute one shell command string with the host user's filesystem, process, and network authority. The active Location is the default working directory. Relative workdir values resolve from that Location. External workdir values require external_directory approval; best-effort command-argument path warnings are advisory only. For read-only document or archive inspection, read entries directly. If extraction is necessary, create a fresh unique temporary directory and leave existing directories intact. Set run_in_background to true for local background execution and use Read on the returned output file when needed. Timeout values are milliseconds (default: ${DEFAULT_TIMEOUT_MS}; maximum: ${MAX_TIMEOUT_MS}) for foreground commands. Uses the configured shell when set; otherwise uses the preferred system shell (PowerShell on Windows when available, POSIX shell on Unix). Write commands in that shell's syntax. In PowerShell, run commands directly: do not nest powershell -Command with double-quoted $variables, which the outer shell expands. Bash heredocs, /dev/null and /c/... paths are not PowerShell syntax. For complex Python or PowerShell programs, write a script file and invoke it with arguments instead of nesting quoted inline programs.`,
          input: Input,
          output: Output,
          structured: StructuredOutput,
          toStructuredOutput: ({ output }) => ({
            ...(output.metadata ? { metadata: output.metadata } : {}),
            truncated: output.truncated,
            stdout: output.output === "(no output)" ? "" : output.output,
            stderr: output.stderr ?? "",
            interrupted: false,
            ...(output.exit === undefined ? {} : { exit: output.exit }),
            ...(output.timeout === undefined ? {} : { timeout: output.timeout }),
            ...(output.task_id === undefined ? {} : { task_id: output.task_id }),
            ...(output.outputFile === undefined ? {} : { outputFile: output.outputFile }),
            ...(output.powershell === undefined ? {} : { powershell: output.powershell }),
          }),
          toModelOutput: ({ input, output }) => {
            if (output.task_id) {
              return [
                {
                  type: "text" as const,
                  text: `${output.output ? `${output.output}\n` : ""}Command running in background with ID: ${output.task_id}${output.outputFile ? `. Output is being written to: ${output.outputFile}` : ""}\nYou will be notified when it completes. Continue other work while waiting.${output.outputFile ? ' Use Read on the output file when you need the command output.' : ''}`,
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
          execute: (input, context) => execute(input, context),
        }),
        [MonitorTool.name]: Tool.withPermission(Tool.make({
          description: "Run a Bash script as a background Monitor. Each stdout line is an event; exiting ends the stream, not proof that the watched condition succeeded. Filter for both success and failure. Events are delivered to this session automatically; keep working, do not poll or sleep waiting for them. An event is not the user's reply. Use TaskStop to stop the returned task ID.",
          searchHint: "monitor watch tail logs stream events background process",
          shouldDefer: true,
          input: MonitorTool.Input,
          output: MonitorTool.Output,
          execute: (input, context) => execute({ command: input.command, description: input.description, run_in_background: true }, context, input).pipe(
            Effect.flatMap((result) => "task_id" in result && result.task_id
              ? Effect.succeed({ taskId: result.task_id, timeoutMs: input.persistent ? 0 : input.timeout_ms ?? MonitorTool.DEFAULT_TIMEOUT_MS, persistent: input.persistent ?? false })
              : Effect.fail(new Tool.Failure({ message: "Monitor did not start a background task" }))),
          ),
          toModelOutput: ({ output }) => [{ type: "text", text: `Monitor started (task ${output.taskId}, ${output.persistent ? "persistent — runs until TaskStop or session end" : `timeout ${output.timeoutMs}ms`}). You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.` }],
        }), name),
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

/** BashTool auto-background exclusions from the official tools reference. */
export async function isAutobackgroundingAllowed(command: string, powershell = false) {
  if (/^sleep(?:\s|$)/.test(command.trim())) return false
  // PowerShell has its own parser; do not interpret it as Bash syntax.
  if (powershell) return true
  const { parseForSecurity } = await import("./bash-ast/ast")
  const parsed = await parseForSecurity(command)
  return (
    parsed.kind === "simple" &&
    !parsed.commands.some(
      (item) =>
        path
          .basename(item.argv[0] ?? "")
          .replace(/\.exe$/i, "")
          .toLowerCase() === "git",
    )
  )
}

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
