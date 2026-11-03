import path from "node:path"
import type { TuiInput } from "@stodex-ai/tui"
import { TuiSessionHost } from "./session-host"

type Connection = Awaited<ReturnType<NonNullable<TuiInput["startup"]>["connect"]>>

export function createTuiStartup<Configuration>(input: {
  directory: string
  sessionID?: string
  continue?: boolean
  agent?: string
  configuration: () => Promise<Configuration>
  onSpawn?: () => void
}) {
  const state: {
    local?: Awaited<ReturnType<typeof TuiSessionHost.prepare>>
    connecting?: Promise<Connection>
    controller?: AbortController
    runtime?: Promise<void>
    catalog?: TuiInput["startupCatalog"]
    stopping?: Promise<void>
    configuration?: Promise<Configuration>
    connected: boolean
  } = { connected: false }

  const connect = (): Promise<Connection> => {
    if (state.stopping) return Promise.reject(new Error("The terminal connection is closing"))
    if (state.connecting) return state.connecting
    const controller = new AbortController()
    state.controller = controller
    // Configuration can parse a large graph synchronously while host admission
    // yields for its lock and files. Start it after spawn; an existing host or
    // failed admission also settles this gate so neither path can deadlock.
    const launched = Promise.withResolvers<void>()
    const configuration = launched.promise.then(input.configuration)
    state.configuration = configuration
    const preparing = state.local ? Promise.resolve(state.local) : TuiSessionHost.prepare({
      directory: input.directory,
      sessionID: input.sessionID,
      continue: input.continue,
      agent: input.agent,
      onSpawn: () => {
        launched.resolve()
        input.onSpawn?.()
      },
      signal: controller.signal,
    }).then((local) => { state.local = local; return local })
    void preparing.then(() => launched.resolve(), () => launched.resolve())
    const pending = (async () => {
      try {
        // The authenticated metadata read only observes the durable Session.
        // Keep runtime opening and mutations behind successful TUI configuration.
        const [{ local, session, createStodexClient }] = await Promise.all([preparing.then(async (local) => {
          controller.signal.throwIfAborted()
          const { createStodexClient } = await import("@stodex-ai/sdk/v2/client")
          controller.signal.throwIfAborted()
          // Creation and lookup return the same authenticated Session record.
          // Resume, worktree moves and later attempts must read current metadata.
          const session = local.takeCreatedSession() ?? (await createStodexClient({
            baseUrl: local.url, headers: local.headers,
          }).v2.session.get({ sessionID: local.sessionID }, { throwOnError: true, signal: controller.signal })).data.data
          return { local, session, createStodexClient }
        }), configuration])
        controller.signal.throwIfAborted()
        const isolated = session.metadata?.sessionWorktree !== undefined || session.metadata?.taskIsolation !== undefined
        const directory = isolated ? input.directory : session.location.directory
        const target = createStodexClient({ baseUrl: local.url, headers: local.headers, directory })
        const ordinary = !session.parentID && !isolated &&
          session.metadata?.staticWorkflow === undefined && session.metadata?.dynamicWorkflow === undefined &&
          path.resolve(directory) === path.resolve(input.directory)
        if (ordinary && !session.revert && !session.location.workspaceID && !process.env.STODEX_WORKSPACE_ID) {
          // Only hand the initial catalog to this attachment. The TUI still
          // reconciles after subscribing, on catalog changes and on reconnect.
          let request: ReturnType<NonNullable<TuiInput["startupCatalog"]>["take"]> =
            target.config.providers({}, { throwOnError: true, signal: controller.signal })
          void request.catch(() => undefined)
          state.catalog = { sessionID: session.id, directory, take() {
            const pending = request
            request = undefined
            return pending
          } }
        } else if (!local.createdHost) {
          void target.config.providers({}, { throwOnError: true, signal: controller.signal }).catch(() => undefined)
        }
        if (ordinary) {
          // Opening owns durable interactive runtime. Preserve this exact promise
          // for the UI and wait for it before retiring the terminal's host lease.
          state.runtime ??= target.v2.session.openRuntime({ sessionID: local.sessionID }, { throwOnError: true })
            .then(() => undefined)
          void state.runtime.catch(() => undefined)
        }
        state.connected = true
        return {
          url: local.url,
          headers: local.headers,
          directory,
          sessionID: local.sessionID,
          host: local.host,
          ...(ordinary ? { startupSession: session } : {}),
          ...(state.catalog ? { startupCatalog: state.catalog } : {}),
          ...(state.runtime ? { runtime: { sessionID: local.sessionID, pending: state.runtime } } : {}),
        }
      } catch (error) {
        controller.abort()
        await preparing.catch(() => undefined)
        throw error
      }
    })()
    state.connecting = pending
    void pending.catch(() => {
      if (state.connecting === pending) state.connecting = undefined
    })
    return pending
  }

  return {
    connect,
    configuration() {
      const pending = connect()
      void pending.catch(() => undefined)
      return state.configuration ?? pending.then(input.configuration)
    },
    cancel() {
      state.controller?.abort()
    },
    reload() {
      state.catalog?.take()
      if (state.local) void fetch(`${state.local.url}/global/dispose`, {
        method: "POST", headers: state.local.headers,
      }).catch(() => undefined)
    },
    stop() {
      if (state.stopping) return state.stopping
      state.controller?.abort()
      state.stopping = (async () => {
        await state.connecting?.catch(() => undefined)
        await state.runtime?.catch(() => undefined)
        if (!state.local) return
        // An unsuccessful attachment may have reused someone else's host. Its
        // cancellation releases only our lease; established UI exits keep the
        // existing last-attachment retirement rules.
        if (!state.connected && !state.local.createdHost) return state.local.host.release(state.local.sessionID)
        await state.local.stop()
      })()
      return state.stopping
    },
  }
}
