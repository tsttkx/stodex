import { cmd } from "@/cli/cmd/cmd"
import { Rpc } from "@/util/rpc"
import { type rpc } from "../tui/worker"
import path from "path"
import { writeFileSync } from "node:fs"
import { fileURLToPath } from "url"
import { UI } from "@/cli/ui-output"
import { errorMessage } from "@stodex-ai/tui/util/error"
import { withTimeout } from "@/util/timeout"
import { withNetworkOptions, resolveNetworkOptionsNoConfig, hasArg } from "@/cli/network-options"
import { Filesystem } from "@/util/filesystem"
import type { GlobalEvent } from "@stodex-ai/sdk/v2"
import type { EventSource } from "@stodex-ai/tui/context/sdk"
import { writeHeapSnapshot } from "v8"
import { cachedWorker } from "../tui/worker-cache"
import { win32InstallCtrlCGuard } from "@stodex-ai/tui/terminal-win32"
import { GlobalPaths } from "@stodex-ai/core/global-paths"
import { InstallationLocal, InstallationVersion } from "@stodex-ai/core/installation/version"

declare global {
  const STODEX_WORKER_PATH: string
}

type RpcClient = ReturnType<typeof createWorkerClient>

const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const RECONNECT_GIVE_UP_MS = 600_000

export function createWorkerClient(file: string | URL, restartOnError = true) {
  let worker: Worker
  let client: ReturnType<typeof Rpc.client<typeof rpc>>
  let stopped = false
  let restartTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectAttempts = 0
  let reconnectStartTime: number | undefined
  const eventListeners = new Set<(event: GlobalEvent) => void>()
  const errorListeners = new Set<(error: Error) => void>()
  const reconnectListeners = new Set<() => void>()
  const connected = () => {
    reconnectAttempts = 0
    reconnectStartTime = undefined
  }
  const connect = (reconnected = false) => {
    const nextWorker = new Worker(file, { smol: process.platform === "win32" })
    const nextClient = Rpc.client<typeof rpc>(nextWorker)
    worker = nextWorker
    client = nextClient
    nextClient.on<GlobalEvent>("global.event", (event) => {
      connected()
      for (const handler of [...eventListeners]) {
        try {
          handler(event)
        } catch {
          // Event observers are isolated by Rpc.client; keep the transport alive.
        }
      }
    })
    nextClient.onError((error) => {
      for (const handler of [...errorListeners]) {
        try {
          handler(error)
        } catch {
          // Error observers are advisory and must not break reconnection.
        }
      }
      if (!restartOnError || stopped || restartTimer || worker !== nextWorker) return
      const now = Date.now()
      reconnectStartTime ??= now
      if (now - reconnectStartTime >= RECONNECT_GIVE_UP_MS) return
      reconnectAttempts++
      const baseDelay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** (reconnectAttempts - 1), RECONNECT_MAX_DELAY_MS)
      const delay = Math.max(0, baseDelay + baseDelay * 0.25 * (2 * Math.random() - 1))
      restartTimer = setTimeout(() => {
        restartTimer = undefined
        if (stopped || worker !== nextWorker) return
        const previous = worker
        connect(true)
        previous.terminate()
      }, delay)
    })
    if (!reconnected) return
    for (const handler of [...reconnectListeners]) {
      try {
        handler()
      } catch {
        // Reconnect observers are isolated from the transport.
      }
    }
  }
  connect()
  return {
    call<Method extends keyof typeof rpc>(
      method: Method,
      input: Parameters<(typeof rpc)[Method]>[0],
      signal?: AbortSignal,
    ) {
      const request = client.call(method, input, signal)
      void request.then(connected, () => {})
      return request
    },
    on<Data>(event: string, handler: (data: Data) => void) {
      if (event !== "global.event") return client.on(event, handler)
      const listener = handler as (event: GlobalEvent) => void
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },
    onError(handler: (error: Error) => void) {
      errorListeners.add(handler)
      return () => errorListeners.delete(handler)
    },
    onReconnect(handler: () => void) {
      reconnectListeners.add(handler)
      return () => reconnectListeners.delete(handler)
    },
    stop() {
      stopped = true
      if (restartTimer) clearTimeout(restartTimer)
      worker.terminate()
    },
  }
}

export function createWorkerFetch(client: Pick<RpcClient, "call">): typeof fetch {
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const body = request.body ? await request.text() : undefined
    const timeout = resolveTuiRequestTimeout(request)
    const controller = new AbortController()
    const timer = timeout === undefined
      ? undefined
      : setTimeout(() => controller.abort(
          new Error(`TUI request timed out: ${request.method} ${new URL(request.url).pathname}`),
        ), timeout)
    const result = await client.call(
      "fetch",
      {
        url: request.url,
        method: request.method,
        headers: Object.fromEntries(request.headers.entries()),
        body,
      },
      AbortSignal.any([request.signal, controller.signal]),
    ).finally(() => clearTimeout(timer))
    return new Response(result.body, {
      status: result.status,
      headers: result.headers,
    })
  }
  return fn as typeof fetch
}

export function resolveTuiRequestTimeout(request: Request) {
  const pathname = new URL(request.url).pathname
  if (request.method === "POST" && /\/session\/[^/]+\/message$/.test(pathname)) return undefined
  if (request.method === "POST" && /\/session\/[^/]+\/command$/.test(pathname)) return undefined
  if (request.method === "POST" && /^\/api\/session\/[^/]+\/compact$/.test(pathname)) return undefined
  return 60_000
}

function createEventSource(client: RpcClient): EventSource {
  return {
    subscribe: async (handler, onReconnect) => {
      const unsubscribeEvent = client.on<GlobalEvent>("global.event", (e) => {
        handler(e)
      })
      const unsubscribeReconnect = onReconnect ? client.onReconnect(onReconnect) : undefined
      return () => {
        unsubscribeEvent()
        unsubscribeReconnect?.()
      }
    },
  }
}

async function target() {
  if (typeof STODEX_WORKER_PATH !== "undefined") return STODEX_WORKER_PATH
  const dist = new URL("./cli/tui/worker.js", import.meta.url)
  if (await Filesystem.exists(fileURLToPath(dist))) return dist
  return (await cachedWorker()) ?? new URL("../tui/worker.ts", import.meta.url)
}

async function input(value?: string) {
  const piped = process.stdin.isTTY ? undefined : await Bun.stdin.text()
  if (!value) return piped
  if (!piped) return value
  return piped + "\n" + value
}

export async function saveTuiSetting(update: Record<string, unknown>, directory = GlobalPaths.make().config) {
  const { Flock } = await import("@stodex-ai/core/util/flock")
  const { ConfigParse } = await import("@/config/parse")
  const { applyEdits, modify } = await import("jsonc-parser")
  await using lock = await Flock.acquire(`tui-settings:${Filesystem.resolve(directory)}`, { timeoutMs: 10_000 })
  // JSONC loads after JSON, so edit it when both files exist.
  const file = path.join(directory, await Filesystem.exists(path.join(directory, "tui.jsonc")) ? "tui.jsonc" : "tui.json")
  const text = await Filesystem.readText(file).catch((error: unknown) => {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return "{}"
    throw error
  })
  const content = text.trim() ? text : "{}"
  const value = ConfigParse.jsonc(content, file)
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`TUI configuration must be an object: ${file}`)
  await Filesystem.write(file, Object.entries(update).reduce((current, [key, value]) => applyEdits(
    current,
    modify(current, [key], value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }),
  ), content))
}

export function resolveThreadDirectory(project?: string, envPWD = process.env.PWD, cwd = process.cwd()) {
  const root = Filesystem.resolve(envPWD ?? cwd)
  if (project) return Filesystem.resolve(path.isAbsolute(project) ? project : path.join(root, project))
  return Filesystem.resolve(cwd)
}

export const TuiThreadCommand = cmd({
  command: "$0 [project]",
  describe: "start stodex tui",
  builder: (yargs) =>
    withNetworkOptions(yargs)
      .positional("project", {
        type: "string",
        describe: "path to start stodex in",
      })
      .option("model", {
        type: "string",
        alias: ["m"],
        describe: "model to use in the format of provider/model",
      })
      .option("worktree", { type: "string", alias: "w", describe: "start the session in an isolated Git worktree" })
      .option("continue", {
        alias: ["c"],
        describe: "continue the last session",
        type: "boolean",
      })
      .option("session", {
        alias: ["s"],
        type: "string",
        describe: "session id to continue",
      })
      .option("fork", {
        type: "boolean",
        describe: "fork the session when continuing (use with --continue or --session)",
      })
      .option("prompt", {
        type: "string",
        describe: "prompt to use",
      })
      .option("agent", {
        type: "string",
        describe: "agent to use",
      })
      .option("auto", {
        type: "boolean",
        describe: "start in Auto mode and review tool permissions automatically",
        default: false,
      })
      .option("yolo", {
        type: "boolean",
        hidden: true,
        default: false,
      })
      .option("dangerously-skip-permissions", {
        type: "boolean",
        hidden: true,
        default: false,
      })
      .option("permission-mode", {
        type: "string",
        choices: ["default", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk"] as const,
        describe: "Claude Code permission mode for the interactive TUI",
      })
      .option("mini", {
        type: "boolean",
        describe: "alias for the Ink interactive interface",
        default: false,
      })
      .option("full", {
        type: "boolean",
        describe: "start the full-screen Ink TUI (default)",
        default: false,
      })
      .option("replay", {
        type: "boolean",
        hidden: true,
      })
      .option("no-replay", {
        type: "boolean",
        describe: "disable mini session history replay on resume and after resize",
      })
      .option("replay-limit", {
        type: "number",
        describe: "cap visible mini replay to the newest N messages",
      })
      .option("demo", {
        type: "boolean",
        hidden: true,
      })
      .option("agent-view", {
        type: "boolean",
        hidden: true,
      }),
  handler: async (args) => {
    if (!args.mini && (args.replay === false || args.noReplay === true || args.replayLimit !== undefined)) {
      UI.error("--replay-limit requires --mini")
      process.exitCode = 1
      return
    }
    if (args.mini && (hasArg("--port") || hasArg("--hostname") || hasArg("--mdns"))) {
      UI.error("--port cannot be used with --mini")
      process.exitCode = 1
      return
    }
    if (args.replay === true) {
      UI.error("--replay is not supported; replay is enabled by default")
      process.exitCode = 1
      return
    }
    const noReplay = args.replay === false || args.noReplay === true

    void noReplay

    const unguard = win32InstallCtrlCGuard()
    try {
      if (args.fork && !args.continue && !args.session) {
        UI.error("--fork requires --continue or --session")
        process.exitCode = 1
        return
      }

      // Resolve relative --project paths from PWD, then use the real cwd after
      // chdir so the thread and worker share the same directory key.
      const next = resolveThreadDirectory(args.project)
      try {
        process.chdir(next)
      } catch {
        UI.error("Failed to change directory to " + next)
        return
      }
      const cwd = Filesystem.resolve(process.cwd())

      process.env.STODEX_CLIENT = "tui"
      const preload = async () => {
        const { preload } = await import("../tui/preload")
        return preload()
      }
      let configuration: Promise<import("@/config/tui").Resolved> | undefined
      const loadConfiguration = () => configuration ??= (async () => {
        const { TuiConfig } = await import("@/config/tui")
        return TuiConfig.get()
      })().catch((error: unknown) => { configuration = undefined; throw error })
      const network = resolveNetworkOptionsNoConfig(args)
      const external = hasArg("--port") || hasArg("--hostname") || network.mdns === true
      // Worktree entry reads location configuration during prepare. Finish its
      // migration first; ordinary startup can overlap it with host startup.
      if (!external && args.worktree !== undefined) await loadConfiguration()
      const client = external ? createWorkerClient(await target(), false) : undefined
      const startup = !external && args.worktree === undefined && !args.fork
        ? await (async () => {
            const { createTuiStartup } = await import("../tui/startup")
            return createTuiStartup({
              directory: cwd,
              sessionID: args.session,
              continue: args.continue,
              agent: args.agent,
              configuration: loadConfiguration,
              onSpawn: () => { void preload().catch(() => undefined) },
            })
          })()
        : undefined
      if (startup) void startup.connect().catch(() => undefined)
      const local = external || startup
        ? undefined
        : await (async () => {
            const { TuiSessionHost } = await import("../tui/session-host")
            return TuiSessionHost.prepare({
              directory: cwd,
              sessionID: args.session,
              continue: args.continue,
              agent: args.agent,
              worktree: args.worktree,
              onSpawn: () => {
                void loadConfiguration().catch(() => undefined)
                void preload().catch(() => undefined)
              },
            })
          })()
      const reload = () => {
        if (client) void client.call("reload", undefined).catch(() => {})
        if (local) void fetch(`${local.url}/global/dispose`, { method: "POST", headers: local.headers }).catch(() => {})
        startup?.reload()
      }
      process.on("SIGUSR2", reload)

      const preparing = new AbortController()
      const settings = { pending: Promise.resolve(), errors: [] as unknown[] }
      const saveSetting = (update: Record<string, unknown>) => {
        settings.pending = settings.pending
          .then(() => saveTuiSetting(update))
          .catch((error: unknown) => { settings.errors.push(error) })
      }
      let stopped = false
      const stop = async () => {
        if (stopped) return
        stopped = true
        preparing.abort()
        process.off("SIGUSR2", reload)
        if (startup) await startup.stop()
        if (local) await local.stop()
        if (client) {
        await withTimeout(client.call("shutdown", undefined), 5000).catch(() => {})
        client.stop()
        }
      }

      try {

      const prompt = await input(args.prompt)
      const config = await (startup ? startup.configuration() : loadConfiguration())

        const headers = external ? await (async () => {
          const { ServerAuth } = await import("@/server/auth")
          return ServerAuth.headers()
        })() : local?.headers

        const transport = external
          ? {
              url: (await client!.call("server", network)).url,
              fetch: undefined,
              events: undefined,
              headers,
            }
          : {
              url: local?.url ?? "",
              fetch: undefined,
              events: undefined,
              headers,
            }

        // The real bootstrap request below will read the current model list.
        // Initialize its shared backend services while validation and Ink start.
        if (local) {
          const { createStodexClient } = await import("@stodex-ai/sdk/v2/client")
          void createStodexClient({
            baseUrl: transport.url,
            directory: cwd,
            headers,
          }).config.providers({}, { throwOnError: true, signal: preparing.signal }).catch(() => undefined)
        }

        // Importing the UI blocks this thread. Start backend preparation first
        // so host readiness and model initialization can overlap that import.
        void preload().catch(() => undefined)

        try {
          if (!startup) {
            const { validateSession } = await import("../tui/validate-session")
            await validateSession({
              url: transport.url,
              sessionID: local?.sessionID ?? args.session,
              directory: cwd,
              fetch: transport.fetch,
              headers,
            })
          }
        } catch (error) {
        UI.error(errorMessage(error))
          process.exitCode = 1
        await stop()
          return
        }

        if (!InstallationLocal && client) {
        setTimeout(() => {
          client.call("checkUpgrade", { directory: cwd }).catch(() => {})
        }, 1000).unref?.()
      }
        const { run } = await import("../tui/layer")
        const { Effect } = await import("effect")
        const { createLegacyTuiPluginHost } = await import("@/plugin/tui/runtime")
        const pluginHost = createLegacyTuiPluginHost()
        await Effect.runPromise(
          run({
            url: transport.url,
            version: InstallationVersion,
            async onSnapshot() {
              const tui = writeHeapSnapshot("tui.heapsnapshot")
              const server = client ? await client.call("snapshot", undefined) : undefined
              return server ? [tui, server] : [tui]
            },
            config,
            pluginHost,
            directory: cwd,
            fetch: transport.fetch,
            headers: transport.headers,
            events: transport.events,
            host: local?.host,
            startup,
            claimAutoModeNotice: () => {
              try {
                writeFileSync(path.join(GlobalPaths.Path.state, "auto-mode-notice-seen"), "", { flag: "wx", mode: 0o600 })
                return true
              } catch {
                // Concurrent terminals share the notice. Read-only state still permits startup.
                return false
              }
            },
            saveTheme: (theme) => saveSetting({ theme }),
            saveSyntaxHighlightingDisabled: (disabled) => saveSetting({ syntax_highlighting_disabled: disabled }),
            args: {
              continue: local ? false : args.continue,
              sessionID: local?.sessionID ?? args.session,
              agent: args.agent,
              model: args.model,
              prompt,
              fork: args.fork,
              agentView: args.agentView,
              auto: args.auto,
              permissionMode:
                args["permission-mode"] ??
                (args["dangerously-skip-permissions"] || args.yolo
                  ? "bypassPermissions"
                  : args.auto
                    ? "auto"
                    : undefined),
            },
          }),
        )
      } finally {
        await settings.pending
        for (const error of settings.errors) UI.error(`Failed to save TUI settings: ${errorMessage(error)}`)
        await stop()
      }
    } finally {
      try {
        unguard?.()
      } catch {}
    }
    process.exit(0)
  },
})
