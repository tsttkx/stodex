import path from "node:path"
import { execFile } from "node:child_process"
import { pathToFileURL } from "node:url"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { ConfigV1 } from "@stodex-ai/core/v1/config/config"
import { serviceUse } from "@stodex-ai/core/effect/service-use"
import type { Client, ClientOptions } from "@modelcontextprotocol/sdk/client/index.js"
import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type {
  CallToolResult,
  ElicitRequestFormParams,
  ElicitRequestParams,
  ElicitResult,
  LoggingMessageNotification,
  Tool as MCPToolDef,
} from "@modelcontextprotocol/sdk/types.js"
import { Config } from "@/config/config"
import { ConfigMcpProject } from "@/config/mcp-project"
import { ConfigMCPV1 } from "@stodex-ai/core/v1/config/mcp"
import { NamedError } from "@stodex-ai/core/util/error"
import { InstallationVersion } from "@stodex-ai/core/installation/version"
import { withTimeout } from "@/util/timeout"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Global } from "@stodex-ai/core/global"
import { EffectFlock } from "@stodex-ai/core/util/effect-flock"
import { KeyedMutex } from "@stodex-ai/core/effect/keyed-mutex"
import { McpOAuthPendingProvider, McpOAuthProvider, OAUTH_CALLBACK_PATH } from "./oauth-provider"
import { McpOAuthCallback } from "./oauth-callback"
import { McpAuth } from "./auth"
import { EventV2Bridge } from "@/event-v2-bridge"
import { TuiEvent } from "@/server/tui-event"
import { Cause, Deferred, Effect, Exit, Layer, Context, Option, Schedule, Schema, Stream } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { McpCatalog } from "./catalog"
import { McpRuntime } from "./runtime"
import { McpPolicy } from "./policy"
import { McpEvent } from "@stodex-ai/schema/mcp-event"
import { SessionStatusEvent } from "@stodex-ai/schema/session-status-event"
import { desktopFeedbackCapability, desktopFeedbackEnded, desktopJianyingExportCapability } from "./computer-feedback-protocol"
import { McpBrowser } from "./browser"
import type { WebSocketTransport } from "./websocket-transport"
import { Question } from "@/question"
import { SessionID } from "@/session/schema"
import { AppProcess } from "@stodex-ai/core/process"

const DEFAULT_TIMEOUT = 30_000
const HEADERS_HELPER_TIMEOUT = 10_000
const decodeHeaders = Schema.decodeUnknownOption(
  Schema.UnknownFromJsonString.pipe(Schema.decodeTo(Schema.Record(Schema.String, Schema.String))),
)
const CLIENT_OPTIONS = {
  capabilities: {
    // https://github.com/tsttkx/tech/issues/11948
    // sampling: {},
    // https://github.com/tsttkx/tech/issues/23066
    elicitation: { form: {}, url: {} },
    // https://github.com/tsttkx/tech/issues/2308
    roots: {},
    // https://github.com/tsttkx/tech/issues/28567
    // tasks: {},
  },
} satisfies ClientOptions

export const Resource = Schema.Struct({
  name: Schema.String,
  uri: Schema.String,
  description: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
  client: Schema.String,
}).annotate({ identifier: "McpResource" })
export type Resource = Schema.Schema.Type<typeof Resource>

export const ToolsChanged = McpEvent.ToolsChanged

export const BrowserOpenFailed = McpEvent.BrowserOpenFailed

export const Failed = NamedError.create("MCPFailed", {
  name: Schema.String,
})

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("MCP.NotFoundError", {
  name: Schema.String,
}) {}

export class ToolNotFoundError extends Schema.TaggedErrorClass<ToolNotFoundError>()("MCP.ToolNotFoundError", {
  name: Schema.String,
  available: Schema.Array(Schema.String),
}) {}

type MCPClient = Client

type ElicitationHandler = (
  params: ElicitRequestParams,
  signal: AbortSignal,
  requestID: string | number,
  client: MCPClient,
) => Promise<ElicitResult>

export interface ElicitationContext {
  readonly sessionID: SessionID
  readonly jianyingExport?: boolean
  readonly ask: (
    questions: ReadonlyArray<{
      readonly header: string
      readonly question: string
      readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
      readonly multiple?: boolean
      readonly custom?: boolean
    }>,
    signal?: AbortSignal,
  ) => Promise<ReadonlyArray<ReadonlyArray<string>>>
  readonly onRequest?: (input: {
    readonly serverName: string
    readonly params: ElicitRequestParams
    readonly signal: AbortSignal
  }) => Promise<ElicitResult | undefined>
  readonly onResult?: (input: {
    readonly serverName: string
    readonly params: ElicitRequestParams
    readonly result: ElicitResult
    readonly signal: AbortSignal
  }) => Promise<ElicitResult | undefined>
  readonly onComplete?: (input: { readonly serverName: string; readonly elicitationID: string }) => void
}

type ClientSchemas = Pick<typeof import("@modelcontextprotocol/sdk/types.js"),
  | "ListRootsRequestSchema"
  | "ElicitRequestSchema"
  | "ElicitationCompleteNotificationSchema"
  | "LoggingMessageNotificationSchema"
  | "ToolListChangedNotificationSchema"
>

// Keep handler registration synchronous after the owned transport's imports finish.
const clientSchemas = new WeakMap<MCPClient, ClientSchemas>()

function createClient(
  Client: typeof import("@modelcontextprotocol/sdk/client/index.js").Client,
  schemas: ClientSchemas,
  directory: string,
  onElicitation?: ElicitationHandler,
  onComplete?: (elicitationID: string, client: MCPClient) => void,
) {
  const client = new Client({ name: "stodex", version: InstallationVersion }, CLIENT_OPTIONS)
  client.setRequestHandler(schemas.ListRootsRequestSchema, () =>
    Promise.resolve({ roots: [{ uri: pathToFileURL(directory).href }] }),
  )
  if (onElicitation) {
    client.setRequestHandler(schemas.ElicitRequestSchema, (request, extra) =>
      onElicitation(request.params, extra.signal, extra.requestId, client),
    )
    client.setNotificationHandler(schemas.ElicitationCompleteNotificationSchema, (notification) => {
      onComplete?.(notification.params.elicitationId, client)
    })
  }
  clientSchemas.set(client, schemas)
  return client
}

const StatusConnected = Schema.Struct({ status: Schema.Literal("connected") }).annotate({
  identifier: "MCPStatusConnected",
})
const StatusDisabled = Schema.Struct({ status: Schema.Literal("disabled") }).annotate({
  identifier: "MCPStatusDisabled",
})
const StatusFailed = Schema.Struct({ status: Schema.Literal("failed"), error: Schema.String }).annotate({
  identifier: "MCPStatusFailed",
})
const StatusNeedsAuth = Schema.Struct({ status: Schema.Literal("needs_auth") }).annotate({
  identifier: "MCPStatusNeedsAuth",
})
const StatusNeedsClientRegistration = Schema.Struct({
  status: Schema.Literal("needs_client_registration"),
  error: Schema.String,
}).annotate({ identifier: "MCPStatusNeedsClientRegistration" })

export const Status = Schema.Union([
  StatusConnected,
  StatusDisabled,
  StatusFailed,
  StatusNeedsAuth,
  StatusNeedsClientRegistration,
]).annotate({ identifier: "MCPStatus", discriminator: "status" })
export type Status = Schema.Schema.Type<typeof Status>

export const ServerDetails = Schema.Struct({
  status: Schema.String,
  error: Schema.optional(Schema.String),
  scope: Schema.Literals(["project", "local", "user", "dynamic"]),
  configPath: Schema.optional(Schema.String),
  command: Schema.optional(Schema.Array(Schema.String)),
  url: Schema.optional(Schema.String),
  capabilities: Schema.Array(Schema.String),
  tools: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      fullName: Schema.String,
      description: Schema.String,
      inputSchema: Schema.Struct({
        type: Schema.Literal("object"),
        properties: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
        required: Schema.optional(Schema.Array(Schema.String)),
      }),
      annotations: Schema.optional(
        Schema.Struct({
          readOnlyHint: Schema.optional(Schema.Boolean),
          destructiveHint: Schema.optional(Schema.Boolean),
          openWorldHint: Schema.optional(Schema.Boolean),
        }),
      ),
    }),
  ),
}).annotate({ identifier: "MCPServerDetails" })

// Store transports for OAuth servers to allow finishing auth
type TransportWithAuth = StreamableHTTPClientTransport | SSEClientTransport
type PendingOAuthTransport = { transport: TransportWithAuth; provider?: McpOAuthPendingProvider }

const closeOAuthTransport = (pending: PendingOAuthTransport) =>
  Effect.gen(function* () {
    const provider = pending.provider
    if (provider) {
      const oauthState = yield* Effect.promise(() => provider.state())
      McpOAuthCallback.cancelPending(oauthState)
    }
    yield* Effect.tryPromise(() => pending.transport.close()).pipe(Effect.ignore)
  })

// Prompt cache types
type PromptInfo = Awaited<ReturnType<MCPClient["listPrompts"]>>["prompts"][number]
type ResourceInfo = Awaited<ReturnType<MCPClient["listResources"]>>["resources"][number]
type ResourceTemplateInfo = Awaited<ReturnType<MCPClient["listResourceTemplates"]>>["resourceTemplates"][number]
type McpEntry = NonNullable<ConfigV1.Info["mcp"]>[string]

function isMcpConfigured(entry: McpEntry): entry is ConfigMCPV1.Info {
  return typeof entry === "object" && entry !== null && "type" in entry
}

function remoteURL(value: string) {
  if (URL.canParse(value)) return new URL(value)
}

interface CreateResult {
  mcpClient?: MCPClient
  status: Status
  defs?: MCPToolDef[]
  instructions?: string
}

interface AuthResult {
  authorizationUrl: string
  oauthState: string
  client?: MCPClient
}

// --- Effect Service ---

interface State {
  config: Record<string, ConfigMCPV1.Info>
  status: Record<string, Status>
  clients: Record<string, MCPClient>
  defs: Record<string, MCPToolDef[]>
  instructions: Record<string, string>
  sessions: Map<
    string,
    {
      strict: boolean
      state: SessionState
      parentID?: string
      parentScoped?: boolean
      parentStrict?: boolean
      fingerprint?: string
    }
  >
}

type SessionState = Omit<State, "sessions">

export interface ServerInstructions {
  name: string
  instructions: string
  tools: string[]
}

/** An MCP tool in its native shape; consumers adapt it to their own tool format. */
export interface McpTool {
  /** Shared cached definition; consumers must copy rather than mutate it. */
  readonly def: MCPToolDef
  readonly client: MCPClient
  readonly server?: string
  readonly transport?: "local" | "remote" | "websocket"
  readonly timeout?: number
  readonly permissionAliases?: readonly string[]
  readonly invoke?: (
    args: Record<string, unknown>,
    context: ElicitationContext | SessionID,
    options?: Parameters<MCPClient["callTool"]>[2],
    querySignal?: AbortSignal,
  ) => Promise<CallToolResult>
}

export interface Interface {
  readonly inspect: () => Effect.Effect<Record<string, typeof ServerDetails.Type>>
  readonly project: () => Effect.Effect<ConfigMcpProject.ProjectInfo>
  readonly approveProject: (name: string, choice: ConfigMcpProject.Choice) => Effect.Effect<void, NotFoundError>
  readonly setEnabled: (name: string, enabled: boolean) => Effect.Effect<void, NotFoundError>
  readonly status: (sessionID?: string, background?: boolean) => Effect.Effect<Record<string, Status>>
  readonly clients: (sessionID?: string) => Effect.Effect<Record<string, MCPClient>>
  readonly instructions: (sessionID?: string, background?: boolean) => Effect.Effect<ServerInstructions[]>
  readonly tools: (sessionID?: string, background?: boolean) => Effect.Effect<Record<string, McpTool>>
  readonly pending?: () => Effect.Effect<readonly string[]>
  readonly waitForServers?: (names: readonly string[]) => Effect.Effect<void>
  readonly callTool: (
    sessionID: string,
    name: string,
    input: Record<string, unknown>,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["callTool"]>>, ToolNotFoundError | Error>
  readonly prompts: (sessionID?: string) => Effect.Effect<Record<string, PromptInfo & { client: string }>>
  readonly resources: (
    clientName?: string,
    sessionID?: string,
  ) => Effect.Effect<Record<string, ResourceInfo & { client: string }>>
  readonly resourceTemplates: (
    clientName?: string,
    sessionID?: string,
  ) => Effect.Effect<Record<string, ResourceTemplateInfo & { client: string }>>
  readonly configureSession: (
    sessionID: string,
    config: Record<string, ConfigMCPV1.Info>,
    strict: boolean,
    definition?: { readonly parentID?: string; readonly source?: "project" | "user" | "plugin" | "inline" | "managed" },
  ) => Effect.Effect<Record<string, Status>>
  readonly releaseSession: (sessionID: string) => Effect.Effect<void>
  readonly add: (name: string, mcp: ConfigMCPV1.Info) => Effect.Effect<{ status: Record<string, Status> | Status }>
  readonly connect: (name: string) => Effect.Effect<void, NotFoundError>
  readonly disconnect: (name: string) => Effect.Effect<void, NotFoundError>
  readonly getPrompt: (
    clientName: string,
    name: string,
    args?: Record<string, string>,
    sessionID?: string,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["getPrompt"]>> | undefined>
  readonly readResource: (
    clientName: string,
    resourceUri: string,
    sessionID?: string,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["readResource"]>> | undefined>
  readonly startAuth: (
    mcpName: string,
  ) => Effect.Effect<{ authorizationUrl: string; oauthState: string }, NotFoundError>
  readonly authenticate: (
    mcpName: string,
    onAuthorization?: (authorizationUrl: string) => void,
  ) => Effect.Effect<Status, NotFoundError>
  readonly finishAuth: (mcpName: string, authorizationCode: string) => Effect.Effect<Status, NotFoundError>
  readonly removeAuth: (mcpName: string) => Effect.Effect<void>
  readonly supportsOAuth: (mcpName: string) => Effect.Effect<boolean, NotFoundError>
  readonly hasStoredTokens: (mcpName: string) => Effect.Effect<boolean>
  readonly getAuthStatus: (mcpName: string) => Effect.Effect<AuthStatus>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/MCP") {}

export const use = serviceUse(Service)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const auth = yield* McpAuth.Service
    const events = yield* EventV2Bridge.Service
    const browser = yield* McpBrowser.Service
    const question = yield* Question.Service
    const flock = yield* EffectFlock.Service
    const filesystem = yield* FSUtil.Service
    const oauthTransports = yield* InstanceState.make(() =>
      Effect.acquireRelease(
        Effect.sync(() => new Map<string, PendingOAuthTransport>()),
        (pending) => {
          const entries = [...pending.values()]
          pending.clear()
          return Effect.forEach(entries, closeOAuthTransport, { concurrency: "unbounded", discard: true })
        },
      ),
    )
    const elicitationContexts = new WeakMap<MCPClient, ElicitationContext>()
    const activeClients = new WeakSet<MCPClient>()
    const isolatedClients = new Map<MCPClient, Set<MCPClient>>()
    const retiredClients = new WeakSet<MCPClient>()
    // A second overlapping call can own a separate transport (for reverse requests).
    // Each transport that displayed this turn must receive its own end notification.
    const desktopTurns = new Map<string, {
      turn: string
      signal: AbortSignal
      cancel: AbortController
      clients: Map<MCPClient, (() => Promise<void>) | undefined>
      end: () => void
    }>()
    const stopDesktopFeedback = async (sessionID: string, turn?: string) => {
      const owner = desktopTurns.get(sessionID)
      if (!owner || (turn && owner.turn !== turn)) return
      desktopTurns.delete(sessionID)
      owner.signal.removeEventListener("abort", owner.end)
      owner.cancel.abort()
      await Promise.allSettled(Array.from(owner.clients, async ([client, release]) => {
        try {
          await client.notification({ method: desktopFeedbackEnded, params: { turn: owner.turn } })
        } finally {
          await release?.()
        }
      }))
    }
    const unsubscribeDesktop = yield* events.listen(event => {
      if (!desktopTurns.size) return Effect.void
      if (event.type === SessionStatusEvent.Status.type && Schema.is(SessionStatusEvent.Status)(event) &&
          event.data.status.type === "idle") return Effect.promise(() => stopDesktopFeedback(event.data.sessionID))
      return Effect.void
    })
    yield* Effect.addFinalizer(() => unsubscribeDesktop.pipe(Effect.andThen(
      Effect.promise(() => Promise.all(Array.from(desktopTurns.keys(), id => stopDesktopFeedback(id)))),
    )))
    const connectionAttempts = new WeakMap<SessionState, Map<string, object>>()
    const clientKeys = new WeakMap<MCPClient, string>()
    const elicitationKey = (client: MCPClient, elicitationID: string) => {
      if (!clientKeys.has(client)) clientKeys.set(client, crypto.randomUUID())
      return `${clientKeys.get(client)}:${elicitationID}`
    }
    const closeOwnedClients = (client: MCPClient) =>
      Effect.promise(async () => {
        retiredClients.add(client)
        const owned = [client, ...(isolatedClients.get(client) ?? [])]
        await Promise.all(Array.from(desktopTurns, ([sessionID, owner]) =>
          owned.some(item => owner.clients.has(item)) ? stopDesktopFeedback(sessionID, owner.turn) : undefined,
        ))
        isolatedClients.delete(client)
        await Promise.allSettled(
          owned.map(async (item) => {
            elicitationContexts.delete(item)
            await item.close()
          }),
        )
      })
    const completions = new Map<string, Deferred.Deferred<void>>()
    const activeElicitations = new Set<string>()
    const completedElicitations = new Set<string>()

    const completeElicitation = (serverName: string, elicitationID: string, client: MCPClient) => {
      const key = elicitationKey(client, elicitationID)
      const context = elicitationContexts.get(client)
      context?.onComplete?.({ serverName, elicitationID })
      const completion = completions.get(key)
      if (completion) Deferred.doneUnsafe(completion, Effect.void)
      if (!completion && activeElicitations.has(key)) completedElicitations.add(key)
      void events
        .publish(TuiEvent.ToastShow, {
          title: "MCP Elicitation Complete",
          message: `Server \"${serverName}\" confirmed ${elicitationID}`,
          variant: "success",
          duration: 3000,
        })
        .pipe(Effect.ignore, Effect.runPromise)
    }

    const elicit = (
      serverName: string,
      params: ElicitRequestParams,
      signal: AbortSignal,
      requestID: string | number,
      client: MCPClient,
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const context = elicitationContexts.get(client)
          if (!context) return { action: "cancel" as const }
          const requestData = params as ElicitationRequestData
          const mode = requestData.mode === "url" ? ("url" as const) : ("form" as const)
          const elicitationID = requestData.elicitationId
          const requestedSchema = requestData.requestedSchema
          // A hook can release the server's completion notification before it returns.
          if (mode === "url" && elicitationID) activeElicitations.add(elicitationKey(client, elicitationID))
          const hookResponse = context?.onRequest
            ? yield* Effect.promise(() => context.onRequest!({ serverName, params, signal }))
            : undefined
          if (hookResponse) return hookResponse
          const result = yield* Effect.gen(function* () {
            const form = mode === "form"
              ? (require("./elicitation-form") as typeof import("./elicitation-form"))
              : undefined
            const prompts = form
              ? form.prompts(requestData.message, requestedSchema)
              : [
                  {
                    header: serverName,
                    question: `${requestData.message}\n\n${requestData.url ?? ""}`,
                    options: [{ label: "Open/continue", description: "Continue the MCP authorization flow" }],
                    multiple: false,
                  },
                ]
            const answers = yield* Effect.raceFirst(
              Effect.tryPromise({
                try: () => context.ask(prompts, signal),
                catch: (error) => (error instanceof Error ? error : new Error(String(error))),
              }),
              AppProcess.waitForAbort(signal),
            )
            if (mode === "url" && requestData.url) {
              yield* browser
                .open(requestData.url)
                .pipe(
                  Effect.catch(() =>
                    events
                      .publish(BrowserOpenFailed, { mcpName: serverName, url: requestData.url! })
                      .pipe(Effect.ignore),
                  ),
                )
            }
            if (mode === "url" && elicitationID) {
              const key = elicitationKey(client, elicitationID)
              if (!completedElicitations.delete(key)) {
                const completion = yield* Deferred.make<void>()
                completions.set(key, completion)
                yield* Effect.raceFirst(
                  Deferred.await(completion),
                  Effect.raceFirst(
                    Effect.tryPromise({
                      try: () =>
                        context.ask(
                          [
                            {
                              header: serverName,
                              question: `Waiting for ${serverName} to confirm completion.`,
                              options: [
                                {
                                  label: "Skip confirmation",
                                  description: "Continue without waiting for server confirmation",
                                },
                              ],
                              multiple: false,
                            },
                          ],
                          signal,
                        ),
                      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
                    }),
                    AppProcess.waitForAbort(signal),
                  ).pipe(Effect.asVoid),
                ).pipe(Effect.ensuring(Effect.sync(() => completions.delete(key))))
              }
            }
            const content = form?.content(requestedSchema, answers)
            return { action: "accept" as const, ...(mode === "url" ? {} : { content }) }
          }).pipe(
            Effect.catch(() => Effect.succeed({ action: "cancel" as const })),
            Effect.ensuring(
              Effect.sync(() => {
                if (mode !== "url" || !elicitationID) return
                const key = elicitationKey(client, elicitationID)
                activeElicitations.delete(key)
                completedElicitations.delete(key)
                completions.delete(key)
              }),
            ),
          )
          const resultHook = context?.onResult
            ? yield* Effect.promise(() => context.onResult!({ serverName, params, result, signal }))
            : undefined
          if (resultHook) {
            const content = resultHook.content ?? ("content" in result ? result.content : undefined)
            return { action: resultHook.action, ...(content === undefined ? {} : { content }) }
          }
          return result
        }).pipe(
          Effect.catch(() => Effect.succeed({ action: "cancel" as const })),
          Effect.ensuring(
            Effect.sync(() => {
              const id = (params as ElicitationRequestData).elicitationId
              if (!id) return
              const key = elicitationKey(client, id)
              activeElicitations.delete(key)
              completedElicitations.delete(key)
              completions.delete(key)
            }),
          ),
        ),
      )

    type ElicitationRequestData = {
      readonly mode?: "form" | "url"
      readonly message: string
      readonly url?: string
      readonly elicitationId?: string
      readonly requestedSchema?: ElicitRequestFormParams["requestedSchema"]
    }

    type Transport = StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport | WebSocketTransport

    const getMcpServerHeaders = Effect.fn("MCP.getMcpServerHeaders")(function* (
      key: string,
      mcp: (ConfigMCPV1.Info & { type: "remote" }) | (ConfigMCPV1.Info & { type: "websocket" }),
    ) {
      if (!mcp.headersHelper) return mcp.headers ?? {}
      const directory = yield* InstanceState.directory
      const output = yield* Effect.promise(
        () =>
          new Promise<{ stdout?: string; error?: string }>((resolve) => {
            execFile(
              mcp.headersHelper!,
              [],
              {
                cwd: directory,
                encoding: "utf8",
                env: {
                  ...process.env,
                  CLAUDE_CODE_MCP_SERVER_NAME: key,
                  CLAUDE_CODE_MCP_SERVER_URL: mcp.url,
                },
                shell: true,
                timeout: HEADERS_HELPER_TIMEOUT,
                windowsHide: true,
              },
              (error, stdout) =>
                resolve(
                  error || !stdout
                    ? { error: `headersHelper for MCP server '${key}' did not return a valid value` }
                    : { stdout: stdout.trim() },
                ),
            )
          }),
      )
      const dynamic = output.stdout ? Option.getOrUndefined(decodeHeaders(output.stdout)) : undefined
      if (!dynamic) {
        yield* Effect.logWarning(
          output.error ?? `headersHelper for MCP server '${key}' must return a JSON object with string key-value pairs`,
        )
        return mcp.headers ?? {}
      }
      return { ...mcp.headers, ...dynamic }
    })

    /**
     * Connect a client via the given transport with resource safety:
     * on failure the transport is closed; on success the caller owns it.
     */
    const connectTransport = Effect.fn("MCP.connectTransport")(function* (
      serverName: string,
      transport: Transport,
      timeout: number,
    ) {
      const directory = yield* InstanceState.directory
      return yield* Effect.acquireUseRelease(
        Effect.succeed(transport),
        (t) => Effect.gen(function* () {
          // Keep import cancellation inside transport ownership. A late module
          // load must never start connecting after this transport was closed.
          const { Client } = yield* Effect.promise(() => import("@modelcontextprotocol/sdk/client/index.js"))
          const schemas = yield* Effect.promise(() => import("@modelcontextprotocol/sdk/types.js"))
          return yield* Effect.tryPromise({
            try: () => {
              const client = createClient(
                Client,
                schemas,
                directory,
                (params, signal, requestID, client) => elicit(serverName, params, signal, requestID, client),
                (elicitationID, client) => completeElicitation(serverName, elicitationID, client),
              )
              return withTimeout(client.connect(t), timeout).then(() => client)
            },
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          })
        }),
        (t, exit) => (Exit.isFailure(exit) ? Effect.tryPromise(() => t.close()).pipe(Effect.ignore) : Effect.void),
      )
    })

    const DISABLED_RESULT: CreateResult = { status: { status: "disabled" } }
    const connectionConfigs = new WeakMap<MCPClient, ConfigMCPV1.Info>()
    const recoveries = new WeakMap<SessionState, Map<string, AbortController>>()

    const connectRemote = Effect.fn("MCP.connectRemote")(function* (
      key: string,
      mcp: ConfigMCPV1.Info & { type: "remote" },
    ) {
      const pendingOAuthTransports = yield* InstanceState.get(oauthTransports)
      const oauthDisabled = mcp.oauth === false
      const oauthConfig = typeof mcp.oauth === "object" ? mcp.oauth : undefined
      const url = remoteURL(mcp.url)
      if (!url) {
        return {
          client: undefined as MCPClient | undefined,
          status: { status: "failed" as const, error: `Invalid MCP URL for "${key}"` },
        }
      }
      const { StreamableHTTPClientTransport } = yield* Effect.promise(() => import("@modelcontextprotocol/sdk/client/streamableHttp.js"))
      const { SSEClientTransport } = yield* Effect.promise(() => import("@modelcontextprotocol/sdk/client/sse.js"))
      const { UnauthorizedError } = yield* Effect.promise(() => import("@modelcontextprotocol/sdk/client/auth.js"))
      let authProvider: McpOAuthProvider | undefined

      if (!oauthDisabled) {
        authProvider = new McpOAuthProvider(
          key,
          mcp.url,
          {
            clientId: oauthConfig?.clientId,
            clientSecret: oauthConfig?.clientSecret,
            scope: oauthConfig?.scope,
            callbackPort: oauthConfig?.callbackPort,
            redirectUri: oauthConfig?.redirectUri,
            authServerMetadataUrl: oauthConfig?.authServerMetadataUrl,
          },
          {
            onRedirect: async () => {},
          },
          auth,
        )
      }

      const headers = yield* getMcpServerHeaders(key, mcp)

      const transports: Array<{ name: string; make: () => TransportWithAuth }> = [
        {
          name: "StreamableHTTP",
          make: () => new StreamableHTTPClientTransport(url, {
            authProvider,
            fetch: McpRuntime.fetchWithTimeout(McpRuntime.timeouts(mcp.timeout).network),
            requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
          }),
        },
        {
          name: "SSE",
          make: () => new SSEClientTransport(url, {
            authProvider,
            fetch: McpRuntime.fetchWithTimeout(McpRuntime.timeouts(mcp.timeout).network),
            requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
          }),
        },
      ].filter(
        ({ name }) => mcp.transport === undefined || name === (mcp.transport === "http" ? "StreamableHTTP" : "SSE"),
      )

      const connectTimeout = mcp.timeout ?? McpRuntime.numberSetting("MCP_TIMEOUT", DEFAULT_TIMEOUT)
      let lastStatus: Status | undefined

      for (const { name, make } of transports) {
        let transport = make()
        const result = yield* Effect.suspend(() => {
          transport = make()
          return connectTransport(key, transport, connectTimeout)
        }).pipe(
          Effect.retry({ times: 2, while: McpRuntime.transient, schedule: Schedule.exponential(1000) }),
          Effect.map((client) => ({ client, transportName: name })),
          Effect.catch((error) => {
            const lastError = error instanceof Error ? error : new Error(String(error))
            const isAuthError =
              error instanceof UnauthorizedError || (authProvider && lastError.message.includes("OAuth"))

            if (isAuthError) {
              if (lastError.message.includes("registration") || lastError.message.includes("client_id")) {
                lastStatus = {
                  status: "needs_client_registration" as const,
                  error: "Server does not support dynamic client registration. Please provide clientId in config.",
                }
                return events
                  .publish(TuiEvent.ToastShow, {
                    title: "MCP Authentication Required",
                    message: `Server "${key}" requires a pre-registered client ID. Add clientId to your config.`,
                    variant: "warning",
                    duration: 8000,
                  })
                  .pipe(Effect.ignore, Effect.as(undefined))
              } else {
                pendingOAuthTransports.set(key, { transport })
                lastStatus = { status: "needs_auth" as const }
                return events
                  .publish(TuiEvent.ToastShow, {
                    title: "MCP Authentication Required",
                    message: `Server "${key}" requires authentication. Run: stodex mcp auth ${key}`,
                    variant: "warning",
                    duration: 8000,
                  })
                  .pipe(Effect.ignore, Effect.as(undefined))
              }
            }

            lastStatus = { status: "failed" as const, error: lastError.message }
            return Effect.void
          }),
        )
        if (result) return { client: result.client, status: { status: "connected" } as Status }
        // If this was an auth error, stop trying other transports
        if (lastStatus?.status === "needs_auth" || lastStatus?.status === "needs_client_registration") break
      }

      return {
        client: undefined as MCPClient | undefined,
        status: (lastStatus ?? { status: "failed", error: "Unknown error" }) as Status,
      }
    })

    const connectLocal = Effect.fn("MCP.connectLocal")(function* (
      key: string,
      mcp: ConfigMCPV1.Info & { type: "local" },
    ) {
      const [cmd, ...args] = mcp.command
      const baseDir = yield* InstanceState.directory
      const cwd = mcp.cwd ? path.resolve(baseDir, mcp.cwd) : baseDir
      const { StdioClientTransport } = yield* Effect.promise(() => import("@modelcontextprotocol/sdk/client/stdio.js"))
      const env: Record<string, string> = { ...process.env, ...(cmd === "stodex" ? { BUN_BE_BUN: "1" } : {}), ...mcp.environment }
      if (process.platform === "win32" && mcp.environment?.STODEX_MEDIA_MODELS) {
        yield* Effect.promise(async () => {
          const { MediaModels } = await import("@/config/media-models")
          const paths = Global.make()
          if (mcp.environment?.STODEX_MEDIA_MODELS !== MediaModels.file(paths.data)) return
          const speech = await MediaModels.localTranscription(paths, args.at(-1) ?? "").catch(() => undefined)
          if (speech) MediaModels.configureTranscription(env, speech)
        })
      }
      const transport = new StdioClientTransport({
        stderr: "pipe",
        command: cmd,
        args,
        cwd,
        env,
      })

      const connectTimeout = mcp.timeout ?? McpRuntime.numberSetting("MCP_TIMEOUT", DEFAULT_TIMEOUT)
      return yield* connectTransport(key, transport, connectTimeout).pipe(
        Effect.map((client): { client: MCPClient | undefined; status: Status } => ({
          client,
          status: { status: "connected" },
        })),
        Effect.catch((error): Effect.Effect<{ client: MCPClient | undefined; status: Status }> => {
          const msg = error instanceof Error ? error.message : String(error)
          return Effect.succeed({ client: undefined, status: { status: "failed", error: msg } })
        }),
      )
    })

    const connectWebSocket = Effect.fn("MCP.connectWebSocket")(function* (
      key: string,
      mcp: ConfigMCPV1.Info & { type: "websocket" },
    ) {
      const url = remoteURL(mcp.url)
      if (!url)
        return {
          client: undefined as MCPClient | undefined,
          status: { status: "failed" as const, error: `Invalid MCP URL for "${key}"` },
        }
      const headers = yield* getMcpServerHeaders(key, mcp)
      const { WebSocketTransport } = yield* Effect.promise(() => import("./websocket-transport"))
      const socket = new globalThis.WebSocket(mcp.url, {
        protocols: ["mcp"],
        headers: {
          "User-Agent": `stodex/${InstallationVersion}`,
          ...headers,
        },
      } as unknown as string[])
      return yield* connectTransport(
        key,
        new WebSocketTransport(socket),
        mcp.timeout ?? McpRuntime.numberSetting("MCP_TIMEOUT", DEFAULT_TIMEOUT),
      ).pipe(
        Effect.map((client): { client: MCPClient | undefined; status: Status } => ({
          client,
          status: { status: "connected" },
        })),
        Effect.catch(
          (error): Effect.Effect<{ client: MCPClient | undefined; status: Status }> =>
            Effect.succeed({
              client: undefined,
              status: { status: "failed", error: error instanceof Error ? error.message : String(error) },
            }),
        ),
      )
    })

    const create = Effect.fn("MCP.create")(
      function* (key: string, mcp: ConfigMCPV1.Info) {
        const blocked = McpPolicy.blocked(key, mcp, yield* cfgSvc.get())
        if (blocked) {
          yield* Effect.logWarning(blocked)
          return { status: { status: "failed" as const, error: blocked } }
        }
        if (mcp.enabled === false) {
          return DISABLED_RESULT
        }

        const { client: mcpClient, status } =
          mcp.type === "remote"
            ? yield* connectRemote(key, mcp as ConfigMCPV1.Info & { type: "remote" })
            : mcp.type === "websocket"
              ? yield* connectWebSocket(key, mcp as ConfigMCPV1.Info & { type: "websocket" })
              : yield* connectLocal(key, mcp as ConfigMCPV1.Info & { type: "local" })

        if (!mcpClient) {
          if (status.status !== "connected" && status.status !== "disabled") {
            yield* Effect.logWarning("server unavailable", { key, type: mcp.type, status: status.status })
          }
          return { status } satisfies CreateResult
        }
        connectionConfigs.set(mcpClient, mcp)

        return yield* Effect.gen(function* () {
          const listed = mcpClient.getServerCapabilities()?.tools ? yield* McpCatalog.defs(mcpClient, mcp.timeout) : []
          if (!listed) {
            return yield* Effect.fail(new Error("Failed to get tools"))
          }
          return {
            mcpClient,
            status,
            defs: listed,
            instructions: mcpClient.getInstructions()?.trim(),
          } satisfies CreateResult
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.tryPromise(() => mcpClient.close()).pipe(Effect.ignore, Effect.andThen(Effect.failCause(cause))),
          ),
        )
      },
      Effect.map((result): CreateResult => result),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
        const error = Cause.squash(cause)
        return Effect.succeed<CreateResult>({
          status: { status: "failed", error: error instanceof Error ? error.message : String(error) },
        })
      }),
    )
    const cfgSvc = yield* Config.Service

    const descendants = Effect.fnUntraced(
      function* (pid: number) {
        if (process.platform === "win32") return [] as number[]
        const pids: number[] = []
        const queue = [pid]
        for (let index = 0; index < queue.length; index++) {
          const current = queue[index]
          const handle = yield* spawner.spawn(ChildProcess.make("pgrep", ["-P", String(current)], { stdin: "ignore" }))
          const text = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          yield* handle.exitCode
          for (const tok of text.split("\n")) {
            const cpid = parseInt(tok, 10)
            if (!isNaN(cpid) && !pids.includes(cpid)) {
              pids.push(cpid)
              queue.push(cpid)
            }
          }
        }
        return pids
      },
      Effect.scoped,
      Effect.catch(() => Effect.succeed([] as number[])),
    )

    function watch(s: SessionState, name: string, client: MCPClient, bridge: EffectBridge.Shape, timeout?: number) {
      const schemas = clientSchemas.get(client)!
      client.onclose = () => {
        if (s.clients[name] !== client) return
        delete s.clients[name]
        delete s.defs[name]
        delete s.instructions[name]
        s.status[name] = { status: "failed", error: "Connection closed" }
        const disconnected = s.status[name]
        const config = connectionConfigs.get(client)
        if (config && (config.type === "remote" || config.type === "websocket")) {
          stopRecovery(s, name)
          const controller = new AbortController()
          const pending = recoveries.get(s) ?? new Map<string, AbortController>()
          pending.set(name, controller)
          recoveries.set(s, pending)
          bridge.fork(
            Effect.gen(function* () {
            for (let attempt = 0; attempt < 5; attempt++) {
              yield* Effect.sleep(Math.min(30_000, 1000 * 2 ** attempt))
              if (s.status[name] !== disconnected || s.clients[name]) return
              const result = yield* create(name, config)
              if (s.status[name] !== disconnected || s.clients[name]) {
                if (result.mcpClient) yield* closeOwnedClients(result.mcpClient)
                return
              }
              if (result.mcpClient) {
                yield* storeClient(s, name, result.mcpClient, result.defs!, result.instructions, config.timeout)
                yield* events.publish(ToolsChanged, { server: name })
                return
              }
              if (result.status.status === "needs_auth" || result.status.status === "needs_client_registration" || attempt === 4) {
                s.status[name] = result.status
                yield* events.publish(ToolsChanged, { server: name })
                return
              }
            }
            }).pipe(
              Effect.raceFirst(AppProcess.waitForAbort(controller.signal).pipe(Effect.catch(() => Effect.interrupt))),
              Effect.ensuring(
                Effect.sync(() => {
              if (pending.get(name) === controller) pending.delete(name)
                }),
              ),
            ),
          )
        }
        bridge.fork(
          Effect.logWarning("MCP connection closed", { server: name }).pipe(
            Effect.andThen(events.publish(ToolsChanged, { server: name })),
            Effect.ignore,
          ),
        )
      }

      client.setNotificationHandler(schemas.LoggingMessageNotificationSchema, (notification) =>
        bridge.promise(serverLog(name, notification.params)),
      )

      if (!client.getServerCapabilities()?.tools) return
      client.setNotificationHandler(schemas.ToolListChangedNotificationSchema, async () => {
        if (s.clients[name] !== client || s.status[name]?.status !== "connected") return

        const listed = await bridge.promise(McpCatalog.defs(client, timeout))
        if (!listed) return
        if (s.clients[name] !== client || s.status[name]?.status !== "connected") return

        s.defs[name] = listed
        await bridge.promise(events.publish(ToolsChanged, { server: name }).pipe(Effect.ignore))
      })
    }

    function stopRecovery(s: SessionState, name?: string) {
      const pending = recoveries.get(s)
      if (!pending) return
      if (name !== undefined) {
        pending.get(name)?.abort()
        pending.delete(name)
        return
      }
      for (const controller of pending.values()) controller.abort()
      pending.clear()
    }

    function serverLog(name: string, params: LoggingMessageNotification["params"]) {
      const fields = { server: name, logger: params.logger, level: params.level, data: params.data }
      switch (params.level) {
        case "debug":
          return Effect.logDebug("MCP server log", fields)
        case "info":
        case "notice":
          return Effect.logInfo("MCP server log", fields)
        case "warning":
          return Effect.logWarning("MCP server log", fields)
        case "error":
        case "critical":
        case "alert":
        case "emergency":
          return Effect.logError("MCP server log", fields)
      }
    }

    const startup = new WeakMap<State, Map<string, Deferred.Deferred<void>>>()
    const state = yield* InstanceState.make<State>(
      Effect.fn("MCP.state")(function* () {
        const cfgExit = yield* Effect.exit(cfgSvc.get())
        const cfg: Effect.Success<ReturnType<typeof cfgSvc.get>> = Exit.isSuccess(cfgExit) ? cfgExit.value : {}
        if (Exit.isFailure(cfgExit))
          yield* Effect.logWarning(
            "Unable to load legacy MCP configuration; continuing without configured MCP servers",
            {
              error: cfgExit.cause,
            },
          )
        const bridge = yield* EffectBridge.make()
        const config = cfg.mcp ?? {}
        const directory = yield* InstanceState.directory
        const projectSettings = Object.values(cfg.mcp_origins ?? {}).some((source) => source.endsWith(".mcp.json"))
          ? yield* ConfigMcpProject.settings(directory).pipe(Effect.provideService(FSUtil.Service, filesystem)) : {}
        const s: State = {
          config: Object.create(null),
          status: Object.create(null),
          clients: Object.create(null),
          defs: Object.create(null),
          instructions: Object.create(null),
          sessions: new Map(),
        }

        const pending = new Map<string, Deferred.Deferred<void>>()
        startup.set(s, pending)
        yield* Effect.forEach(
          Object.entries(config),
          ([key, mcp]) =>
            Effect.gen(function* () {
              if (!isMcpConfigured(mcp)) {
                yield* Effect.logError("Ignoring MCP config entry without type", { key })
                return
              }

              if (mcp.enabled === false || (cfg.mcp_origins?.[key]?.endsWith(".mcp.json") && ConfigMcpProject.status(key, mcp, projectSettings) !== "approved")) {
                s.status[key] = { status: "disabled" }
                return
              }

              const done = yield* Deferred.make<void>()
              pending.set(key, done)
              const attempt = {}
              const attempts = connectionAttempts.get(s) ?? new Map<string, object>()
              attempts.set(key, attempt)
              connectionAttempts.set(s, attempts)
              yield* Effect.gen(function* () {
                const result = yield* create(key, mcp)
                if (connectionAttempts.get(s)?.get(key) !== attempt) {
                  if (result.mcpClient) yield* closeOwnedClients(result.mcpClient)
                  return
                }
                attempts.delete(key)
                s.status[key] = result.status
                if (result.mcpClient) {
                  s.clients[key] = result.mcpClient
                  s.defs[key] = result.defs!
                  if (result.instructions) s.instructions[key] = result.instructions
                  watch(s, key, result.mcpClient, bridge, mcp.timeout)
                }
              }).pipe(
                Effect.ensuring(Effect.gen(function* () {
                  pending.delete(key)
                  yield* Deferred.succeed(done, undefined)
                })),
                Effect.forkScoped,
              )
            }),
          { concurrency: "unbounded" },
        )

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            connectionAttempts.delete(s)
            stopRecovery(s)
            for (const session of s.sessions.values()) stopRecovery(session.state)
            const clients = [
              ...Object.values(s.clients),
              ...Array.from(s.sessions.values()).flatMap((session) => Object.values(session.state.clients)),
            ]
            s.clients = Object.create(null)
            s.defs = Object.create(null)
            s.instructions = Object.create(null)
            s.sessions.clear()
            yield* Effect.forEach(
              clients,
              (client) =>
                Effect.gen(function* () {
                  const { StdioClientTransport } = yield* Effect.promise(() => import("@modelcontextprotocol/sdk/client/stdio.js"))
                  const pid = client.transport instanceof StdioClientTransport ? client.transport.pid : null
                  if (typeof pid === "number") {
                    const pids = yield* descendants(pid)
                    for (const dpid of pids) {
                      try {
                        process.kill(dpid, "SIGTERM")
                      } catch {}
                    }
                  }
                  yield* closeOwnedClients(client)
                }),
              { concurrency: "unbounded" },
            )
          }),
        )

        return s
      }),
    )

    const getState = Effect.fn("MCP.getState")(function* (background = false) {
      const current = yield* InstanceState.get(state)
      if (!background)
        yield* Effect.forEach(startup.get(current)?.values() ?? [], Deferred.await, { discard: true, concurrency: "unbounded" })
      return current
    })

    const pending = Effect.fn("MCP.pending")(function* () {
      return [...(startup.get(yield* getState(true))?.keys() ?? [])]
    })
    const waitForServers = Effect.fn("MCP.waitForServers")(function* (names: readonly string[]) {
      const current = yield* getState(true)
      yield* Effect.forEach(names, (name) => {
        const done = startup.get(current)?.get(name)
        return done ? Deferred.await(done) : Effect.void
      }, { discard: true, concurrency: "unbounded" })
    })

    function closeClient(s: SessionState, name: string) {
      connectionAttempts.get(s)?.delete(name)
      stopRecovery(s, name)
      const client = s.clients[name]
      delete s.clients[name]
      delete s.defs[name]
      delete s.instructions[name]
      if (!client) return Effect.void
      return closeOwnedClients(client)
    }

    const storeClient = Effect.fnUntraced(function* (
      s: SessionState,
      name: string,
      client: MCPClient,
      listed: MCPToolDef[],
      instructions: string | undefined,
      timeout?: number,
    ) {
      const bridge = yield* EffectBridge.make()
      const previous = s.clients[name]
      s.status[name] = { status: "connected" }
      s.clients[name] = client
      s.defs[name] = listed
      if (instructions) s.instructions[name] = instructions
      else delete s.instructions[name]
      watch(s, name, client, bridge, timeout)
      if (previous) yield* closeOwnedClients(previous)
      return s.status[name]
    })

    function sessionView(s: State, sessionID?: string): { state: SessionState; strict: boolean } {
      const session = sessionID ? s.sessions.get(sessionID) : undefined
      if (!session) return { state: s, strict: false }
      const parent =
        session.parentID && session.parentScoped && !s.sessions.has(session.parentID)
          ? {
              strict: session.parentStrict === true,
              state: { config: {}, status: {}, clients: {}, defs: {}, instructions: {} },
            }
          : session.parentID
            ? sessionView(s, session.parentID)
            : { state: s, strict: false }
      if (session.strict) return session
      return {
        strict: parent.strict,
        state: {
          config: { ...parent.state.config, ...session.state.config },
          status: { ...parent.state.status, ...session.state.status },
          clients: { ...parent.state.clients, ...session.state.clients },
          defs: { ...parent.state.defs, ...session.state.defs },
          instructions: { ...parent.state.instructions, ...session.state.instructions },
        },
      }
    }

    const status = Effect.fn("MCP.status")(function* (sessionID?: string, background = false) {
      const s = yield* getState(background)
      const view = sessionView(s, sessionID)

      const cfg = yield* cfgSvc.get()
      const config = cfg.mcp ?? {}
      const result: Record<string, Status> = Object.create(null)

      if (!view.strict) {
        for (const [key, mcp] of Object.entries(config)) {
          if (!isMcpConfigured(mcp)) continue
          result[key] = view.state.status[key] ?? { status: "disabled" }
        }
      }

      for (const key of Object.keys(view.state.config)) {
        result[key] = view.state.status[key] ?? { status: "disabled" }
      }

      return result
    })

    const clients = Effect.fn("MCP.clients")(function* (sessionID?: string) {
      return sessionView(yield* getState(), sessionID).state.clients
    })

    const project = Effect.fn("MCP.project")(function* () {
      const cfg = yield* cfgSvc.get()
      if (!Object.values(cfg.mcp_origins ?? {}).some((source) => source.endsWith(".mcp.json"))) return { pending: [], errors: cfg.mcp_errors ?? [] }
      const directory = yield* InstanceState.directory
      const settings = yield* ConfigMcpProject.settings(directory).pipe(
        Effect.provideService(FSUtil.Service, filesystem),
      )
      return {
        pending: Object.entries(cfg.mcp ?? {}).flatMap(([name, config]) => {
          const source = cfg.mcp_origins?.[name]
          if (!source?.endsWith(".mcp.json") || ConfigMcpProject.status(name, config, settings) !== "pending") return []
          return [{ name, configPath: source }]
        }),
        errors: cfg.mcp_errors ?? [],
      }
    })

    const approveProject = Effect.fn("MCP.approveProject")(function* (name: string, choice: ConfigMcpProject.Choice) {
      const cfg = yield* cfgSvc.get()
      const config = cfg.mcp?.[name]
      if (!config || !isMcpConfigured(config) || !cfg.mcp_origins?.[name]?.endsWith(".mcp.json")) return yield* new NotFoundError({ name })
      const pending = yield* project()
      const directory = yield* InstanceState.directory
      yield* ConfigMcpProject.save(directory, name, choice).pipe(
        Effect.provideService(FSUtil.Service, filesystem), Effect.provideService(EffectFlock.Service, flock),
      )
      if (choice === "no") {
        yield* disconnect(name)
        return
      }
      const names = choice === "yes_all" ? pending.pending.map((server) => server.name) : [name]
      const initialized = yield* getState()
      yield* Effect.forEach(
        names,
        (name) => {
        if (initialized.status[name]?.status === "connected") return Effect.void
        const config = cfg.mcp![name]!
        return isMcpConfigured(config) ? createAndStore(name, { ...config, enabled: true }) : Effect.void
        },
        { concurrency: 4, discard: true },
      )
    })

    const inspect = Effect.fn("MCP.inspect")(function* () {
      const s = yield* getState()
      const cfg = yield* cfgSvc.get()
      const statuses = yield* status()
      const available = Object.entries(yield* tools())
      return Object.fromEntries(
        Object.entries(statuses).map(([name, state]) => {
        const config = s.config[name] ?? cfg.mcp?.[name]
          const source = cfg.mcp_origins?.[name]
          const scope =
            s.config[name] || !source || !path.isAbsolute(source)
              ? ("dynamic" as const)
              : path.dirname(source) === Global.make().config
                ? ("user" as const)
                : path.basename(path.dirname(source)) === ".stodex"
                  ? ("local" as const)
                  : ("project" as const)
        const capabilities = s.clients[name]?.getServerCapabilities()
          return [
            name,
            {
              ...state,
              scope,
              ...(source && scope !== "dynamic" ? { configPath: source } : {}),
              ...(config && "type" in config && config.type === "local" ? { command: config.command } : {}),
              ...(config && "type" in config && config.type !== "local" ? { url: config.url } : {}),
              capabilities: Object.keys(capabilities ?? {}),
              tools: available
                .filter(([, tool]) => tool.server === name)
                .map(([fullName, tool]) => ({
                  name: tool.def.name,
                  fullName,
                  description: tool.def.description ?? "",
                  inputSchema: tool.def.inputSchema,
                  ...(tool.def.annotations ? { annotations: tool.def.annotations } : {}),
                })),
            },
          ]
        }),
      )
    })

    const instructions = Effect.fn("MCP.instructions")(function* (sessionID?: string, background = false) {
      const view = sessionView(yield* getState(background), sessionID).state
      const available = Object.entries(yield* tools(sessionID, background))
      return Object.entries(view.instructions)
        .filter(([name]) => view.status[name]?.status === "connected")
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, item]) => ({
          name,
          instructions: item,
          tools: available.filter(([, tool]) => tool.server === name).map(([name]) => name),
        }))
    })

    const sessionMutex = KeyedMutex.makeUnsafe<string>()
    const releaseSessionUnlocked = Effect.fn("MCP.releaseSessionUnlocked")(function* (sessionID: string) {
      if (desktopTurns.has(sessionID)) yield* Effect.promise(() => stopDesktopFeedback(sessionID))
      const s = yield* getState()
      const session = s.sessions.get(sessionID)
      if (!session) return
      stopRecovery(session.state)
      s.sessions.delete(sessionID)
      yield* Effect.forEach(Object.keys(session.state.clients), (name) => closeClient(session.state, name), {
        discard: true,
        concurrency: "unbounded",
      })
    })
    const releaseSession = (sessionID: string) => sessionMutex.withLock(sessionID)(releaseSessionUnlocked(sessionID))

    const configureSession: Interface["configureSession"] = (
      sessionID: string,
      config: Record<string, ConfigMCPV1.Info>,
      strict: boolean,
      definition,
    ) =>
      sessionMutex.withLock(sessionID)(
        Effect.gen(function* () {
          const s = yield* getState()
          const previous = s.sessions.get(sessionID)
          const fingerprint = JSON.stringify([config, strict, definition])
          const unchanged = definition && previous?.fingerprint === fingerprint
          if (unchanged && !Object.values(previous.state.status).some((status) => status.status === "failed"))
      return yield* status(sessionID)
          const ancestors = new Set([sessionID])
          let ancestor = definition?.parentID
          while (ancestor) {
            if (ancestors.has(ancestor)) return yield* Effect.die(new Error("MCP session inheritance contains a cycle"))
            ancestors.add(ancestor)
            ancestor = s.sessions.get(ancestor)?.parentID
          }
          const parent = definition?.parentID ? sessionView(s, definition.parentID) : undefined
          const restricted = definition && (parent?.strict || previous?.strict) && definition.source !== "inline"
          // A strict root CLI configuration remains authoritative over file-loaded definitions.
          if (restricted && !definition.parentID)
      return yield* status(sessionID)
          const allowed = restricted || definition?.source === "plugin" ? {} : config
          const base = unchanged || (definition && !definition.parentID) ? previous?.state : undefined
          if (!base) yield* releaseSessionUnlocked(sessionID)
          const configured: SessionState = base ?? {
            config: Object.create(null),
            status: Object.create(null),
            clients: Object.create(null),
            defs: Object.create(null),
            instructions: Object.create(null),
          }
          s.sessions.set(sessionID, {
            strict: base ? previous!.strict : strict,
            state: configured,
            parentID: definition?.parentID,
            parentScoped: definition?.parentID ? s.sessions.has(definition.parentID) : undefined,
            parentStrict: parent?.strict,
            fingerprint: definition ? fingerprint : undefined,
          })
          yield* Effect.forEach(
            Object.entries(allowed),
            ([name, mcp]) =>
              Effect.gen(function* () {
                if (JSON.stringify(configured.config[name]) === JSON.stringify(mcp) && configured.clients[name]) return
                yield* closeClient(configured, name)
                configured.config[name] = mcp
                if (mcp.enabled === false) {
                  configured.status[name] = { status: "disabled" }
                  return
                }
                const result = yield* create(name, mcp)
            configured.status[name] = result.status
            if (!result.mcpClient) return
            yield* storeClient(configured, name, result.mcpClient, result.defs!, result.instructions, mcp.timeout)
              }),
            { discard: true, concurrency: "unbounded" },
          )
      return yield* status(sessionID)
        }).pipe(Effect.onError(() => releaseSessionUnlocked(sessionID))),
      )

    const createAndStore = Effect.fn("MCP.createAndStore")(function* (name: string, mcp: ConfigMCPV1.Info) {
      const s = yield* getState()
      const pending = connectionAttempts.get(s) ?? new Map<string, object>()
      const attempt = {}
      pending.set(name, attempt)
      connectionAttempts.set(s, pending)
      stopRecovery(s, name)
      const result = yield* create(name, mcp)

      // A later disconnect or reconfiguration owns this server's final state.
      if (connectionAttempts.get(s)?.get(name) !== attempt) {
        if (result.mcpClient) yield* closeOwnedClients(result.mcpClient)
        return s.status[name] ?? { status: "disabled" as const }
      }
      pending.delete(name)
      s.status[name] = result.status
      if (!result.mcpClient) {
        yield* closeClient(s, name)
        delete s.clients[name]
        return result.status
      }

      return yield* storeClient(s, name, result.mcpClient, result.defs!, result.instructions, mcp.timeout)
    })

    const add = Effect.fn("MCP.add")(function* (name: string, mcp: ConfigMCPV1.Info) {
      const s = yield* getState()
      s.config[name] = mcp
      yield* createAndStore(name, mcp)
      return { status: s.status }
    })

    const connect = Effect.fn("MCP.connect")(function* (name: string) {
      const mcp = yield* requireMcpConfig(name)
      yield* createAndStore(name, { ...mcp, enabled: true })
    })

    const disconnect = Effect.fn("MCP.disconnect")(function* (name: string) {
      yield* requireMcpConfig(name)
      const s = yield* getState()
      yield* closeClient(s, name)
      delete s.clients[name]
      s.status[name] = { status: "disabled" }
    })

    const setEnabled = Effect.fn("MCP.setEnabled")(function* (name: string, enabled: boolean) {
      const config = yield* requireMcpConfig(name)
      const s = yield* getState()
      const directory = yield* InstanceState.directory
      // Match Claude's save-before-disconnect order without disposing unrelated sessions or MCP clients.
      if ((yield* cfgSvc.get()).mcp_origins?.[name]?.endsWith(".mcp.json")) {
        yield* ConfigMcpProject.save(directory, name, enabled ? "yes" : "no").pipe(
          Effect.provideService(FSUtil.Service, filesystem), Effect.provideService(EffectFlock.Service, flock),
        )
      }
      yield* flock
        .withLock(
          cfgSvc.update({
            mcp: { [name]: s.config[name] ? { ...config, enabled } : { enabled } },
          }),
          "mcp-settings:" + path.resolve(directory).toLowerCase(),
        )
        .pipe(Effect.orDie)
      if (s.config[name]) s.config[name] = { ...config, enabled }
      if (enabled) {
        yield* createAndStore(name, { ...config, enabled: true })
        return
      }
      yield* disconnect(name)
    })

    function requestTimeout(s: SessionState, name: string, configured: McpEntry | undefined, fallback?: number) {
      const staticTimeout = configured && isMcpConfigured(configured) ? configured.timeout : undefined
      return s.config[name]?.timeout ?? staticTimeout ?? fallback
    }

    function blockedByPolicy(s: SessionState, name: string, config: ConfigV1.Info) {
      const server = s.config[name] ?? config.mcp?.[name]
      return server && isMcpConfigured(server) ? McpPolicy.blocked(name, server, config) : undefined
    }

    const tools: Interface["tools"] = Effect.fn("MCP.tools")(function* (sessionID?: string, background = false) {
      const result: Record<string, McpTool> = Object.create(null)
      const entries: Array<{ server: string; name: string; tool: McpTool }> = []
      const current = yield* getState(background)
      const view = sessionView(current, sessionID)
      const effectContext = yield* Effect.context()

      const cfg = yield* cfgSvc.get()
      const config = view.strict ? view.state.config : { ...(cfg.mcp ?? {}), ...view.state.config }
      const defaultTimeout = cfg.experimental?.mcp_timeout

      for (const [clientName, client] of Object.entries(view.state.clients)) {
        if (view.state.status[clientName]?.status !== "connected") continue
        const mcpConfig = config[clientName]
        if (mcpConfig && isMcpConfigured(mcpConfig) && McpPolicy.blocked(clientName, mcpConfig, cfg))
          continue
        const listed = view.state.defs[clientName]
        if (!listed) {
          yield* Effect.logWarning("missing cached tools for connected server", { clientName })
          continue
        }
        const timeout = requestTimeout(view.state, clientName, mcpConfig, defaultTimeout)
        for (const def of listed) {
          const invoke: NonNullable<McpTool["invoke"]> = async (args, context, callOptions, querySignal) => {
            const sessionID = typeof context === "string" ? context : context.sessionID
            const signal = clientName === "computer-control" ? querySignal : undefined
            const options = signal ? { ...callOptions, signal: callOptions?.signal
              ? AbortSignal.any([callOptions.signal, signal]) : signal } : callOptions
            options?.signal?.throwIfAborted()
            const requireClient = async () => {
              const currentPolicy = await Effect.runPromiseWith(effectContext)(cfgSvc.get(), { signal: options?.signal })
              const available = sessionView(current, typeof context === "string" ? context : context.sessionID).state
              if (
                retiredClients.has(client) ||
                available.status[clientName]?.status !== "connected" ||
                available.clients[clientName] !== client
              )
                throw new Error(`MCP server ${clientName} is disconnected or disabled for this session`)
              const blocked = blockedByPolicy(available, clientName, currentPolicy)
              if (blocked) throw new Error(blocked)
            }
            await requireClient()
            const isolated = activeClients.has(client)
            // Reverse requests on stdio do not identify their originating tools/call.
            // Lease one client per active call; overlapping calls keep their own connection.
            if (!isolated) activeClients.add(client)
            let selected = client
            let retained = false
            let cancelledFeedback: (() => void) | undefined
            const releaseIsolated = async () => {
              if (!isolated || selected === client) return
              const owned = isolatedClients.get(client)
              if (!owned?.delete(selected)) return
              if (owned.size === 0) isolatedClients.delete(client)
              await selected.close().catch(() => {})
            }
            try {
              if (isolated) {
                if (!mcpConfig || !isMcpConfigured(mcpConfig))
                  throw new Error(`Cannot isolate MCP server ${clientName}`)
                const connection = await Effect.runPromiseWith(effectContext)(create(clientName, mcpConfig), {
                  signal: options?.signal,
                })
                if (!connection.mcpClient)
                  throw new Error(`Cannot isolate MCP server ${clientName}: ${connection.status.status}`)
                selected = connection.mcpClient
                const owned = isolatedClients.get(client) ?? new Set<MCPClient>()
                owned.add(selected)
                isolatedClients.set(client, owned)
              }
              options?.signal?.throwIfAborted()
              await requireClient()
              elicitationContexts.set(
                selected,
                typeof context === "string"
                  ? {
                      sessionID: context,
                      ask: (questions, signal) =>
                        Effect.runPromiseWith(effectContext)(question.ask({ sessionID: context, questions }), {
                          signal,
                        }),
                    }
                  : context,
              )
              const { CallToolResultSchema } = await import("@modelcontextprotocol/sdk/types.js")
              options?.signal?.throwIfAborted()
              const editor = typeof context !== "string" && context.jianyingExport === true
              const bound = connectionConfigs.get(selected)
              if (editor && (clientName !== "computer-control" || !bound || bound.type !== "local" ||
                bound.cwd !== undefined || Object.keys(bound.environment ?? {}).length > 0 ||
                JSON.stringify(bound.command) !== JSON.stringify(Config.builtinComputerControlCommand()) ||
                !selected.getServerCapabilities()?.experimental?.[desktopJianyingExportCapability])) {
                throw new Error("This workflow requires the built-in Windows computer-control server with Jianying export support.")
              }
              const meta: Record<string, string> = editor ? { [desktopJianyingExportCapability]: "jianying-export" } : {}
              let cancel: AbortSignal | undefined
              if (signal && selected.getServerCapabilities()?.experimental?.[desktopFeedbackCapability]) {
                signal.throwIfAborted()
                let owner = desktopTurns.get(sessionID)
                if (owner?.signal !== signal) {
                  if (owner) void stopDesktopFeedback(sessionID, owner.turn)
                  const turn = crypto.randomUUID()
                  const end = () => { void stopDesktopFeedback(sessionID, turn) }
                  owner = { clients: new Map(), cancel: new AbortController(), turn, signal, end }
                  desktopTurns.set(sessionID, owner)
                  signal.addEventListener("abort", end, { once: true })
                }
                cancel = owner.cancel.signal
                retained = isolated
                owner.clients.set(selected, isolated ? releaseIsolated : undefined)
                meta[desktopFeedbackCapability] = owner.turn
                // A cancelled action may settle before its enclosing query.
                // Retire this turn now so the native overlay cannot remain held
                // while the runner unwinds or prepares a subsequent retry.
                const turn = owner.turn
                cancelledFeedback = () => { void stopDesktopFeedback(sessionID, turn) }
                options?.signal?.addEventListener("abort", cancelledFeedback, { once: true })
                if (options?.signal?.aborted) cancelledFeedback()
              }
              const response = await selected.callTool({
                name: def.name, arguments: args, ...(Object.keys(meta).length && { _meta: meta }),
              }, CallToolResultSchema, cancel ? { ...options, signal: options?.signal
                ? AbortSignal.any([options.signal, cancel]) : cancel } : options)
              if (editor && !response.isError && response._meta?.[desktopJianyingExportCapability] !== "jianying-export")
                throw new Error("The computer tool did not confirm the Jianying-only execution scope.")
              return response
            } finally {
              if (cancelledFeedback) options?.signal?.removeEventListener("abort", cancelledFeedback)
              if (!isolated || selected !== client) elicitationContexts.delete(selected)
              if (!isolated) activeClients.delete(client)
              if (!retained) await releaseIsolated()
            }
          }
          entries.push({
            server: clientName,
            name: def.name,
            tool: {
              def,
              client,
              server: clientName,
              transport: mcpConfig && isMcpConfigured(mcpConfig) ? mcpConfig.type : undefined,
              timeout,
              invoke,
            },
          })
        }
      }
      const names = McpCatalog.toolNames(entries)
      const parentID = sessionID ? current.sessions.get(sessionID)?.parentID : undefined
      const inherited = parentID ? Object.entries(yield* tools(parentID)) : []
      entries.forEach((entry, index) => {
        // Adding a child-only server must not rename an inherited tool and make
        // the parent's already-authorized tool snapshot drop that capability.
        const name =
          inherited.find(
            ([, parent]) =>
              parent.server === entry.server && parent.def.name === entry.name && parent.client === entry.tool.client,
          )?.[0] ?? names[index]!
        const legacy = McpCatalog.toolName(entry.server, entry.name)
        result[name] = {
          ...entry.tool,
          permissionAliases: [legacy, McpCatalog.disambiguatedToolName(entry.server, entry.name)].filter(
            (alias) => alias !== name,
          ),
        }
      })
      return result
    })

    const callTool = Effect.fn("MCP.callTool")(function* (
      sessionID: string,
      name: string,
      input: Record<string, unknown>,
    ) {
      const available = yield* tools(sessionID)
      const aliases = Object.entries(available).filter(([, tool]) => {
        const claude = `mcp__${tool.server}__${tool.def.name}`
        const sanitized = `mcp__${McpCatalog.sanitize(tool.server ?? "")}__${McpCatalog.sanitize(tool.def.name)}`
        return name === claude || name === sanitized
      })
      const requested = available[name] ? name : aliases.length === 1 ? aliases[0]?.[0] : undefined
      const tool = requested ? available[requested] : undefined
      if (!tool) return yield* new ToolNotFoundError({ name, available: Object.keys(available) })
      const effectContext = yield* Effect.context()
      const elicitationContext = {
        sessionID: SessionID.make(sessionID),
        ask: (questions: Parameters<ElicitationContext["ask"]>[0], signal?: AbortSignal) =>
          Effect.runPromiseWith(effectContext)(question.ask({ sessionID: SessionID.make(sessionID), questions }), {
            signal,
          }),
      } satisfies ElicitationContext
      return yield* Effect.tryPromise({
        try: (signal) =>
          tool.invoke!(input, elicitationContext, {
            signal,
            timeout: McpRuntime.timeouts(tool.timeout, tool.transport).idle,
            maxTotalTimeout: McpRuntime.timeouts(tool.timeout, tool.transport).overall,
            resetTimeoutOnProgress: true,
            onprogress: () => {},
          }),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
    })

    function collectFromConnected<T extends { name: string }>(
      s: SessionState,
      listFn: (c: Client, timeout?: number) => Promise<T[]>,
      label: string,
      key?: (item: T) => string,
      targetClientName?: string,
    ) {
      return Effect.gen(function* () {
        const cfg = yield* cfgSvc.get()
        return yield* Effect.forEach(
          Object.entries(s.clients).filter(
            ([name]) =>
              s.status[name]?.status === "connected" &&
              (!targetClientName || name === targetClientName) &&
              !blockedByPolicy(s, name, cfg),
          ),
          ([clientName, client]) =>
            McpCatalog.fetch(
              clientName,
              client,
              (c) => listFn(c, requestTimeout(s, clientName, cfg.mcp?.[clientName], cfg.experimental?.mcp_timeout)),
              label,
              key,
            ).pipe(Effect.map((items) => Object.entries(items ?? {}))),
          { concurrency: "unbounded" },
        ).pipe(Effect.map((results) => Object.fromEntries<T & { client: string }>(results.flat())))
      })
    }

    const prompts = Effect.fn("MCP.prompts")(function* (sessionID?: string) {
      return yield* collectFromConnected(
        sessionView(yield* getState(), sessionID).state,
        McpCatalog.prompts,
        "prompts",
      )
    })

    const resources = Effect.fn("MCP.resources")(function* (clientName?: string, sessionID?: string) {
      return yield* collectFromConnected(
        sessionView(yield* getState(), sessionID).state,
        McpCatalog.resources,
        "resources",
        (resource) => resource.uri,
        clientName,
      )
    })

    const resourceTemplates = Effect.fn("MCP.resourceTemplates")(function* (clientName?: string, sessionID?: string) {
      return yield* collectFromConnected(
        sessionView(yield* getState(), sessionID).state,
        McpCatalog.resourceTemplates,
        "resource templates",
        (template) => template.uriTemplate,
        clientName,
      )
    })

    const withClient = Effect.fnUntraced(function* <A>(
      clientName: string,
      fn: (client: MCPClient, timeout?: number) => Promise<A>,
      label: string,
      meta?: Record<string, unknown>,
      sessionID?: string,
    ) {
      const view = sessionView(yield* getState(), sessionID)
      const client = Object.hasOwn(view.state.clients, clientName) ? view.state.clients[clientName] : undefined
      if (!client || view.state.status[clientName]?.status !== "connected") {
        yield* Effect.logWarning(`client not found for ${label}`, { clientName })
        return undefined
      }
      const cfg = yield* cfgSvc.get()
      const blocked = blockedByPolicy(view.state, clientName, cfg)
      if (blocked) {
        yield* Effect.logWarning(blocked)
        return undefined
      }
      return yield* Effect.tryPromise({
        try: () =>
          fn(client, requestTimeout(view.state, clientName, cfg.mcp?.[clientName], cfg.experimental?.mcp_timeout)),
        catch: (error) => error,
      }).pipe(
        Effect.tapError((error) =>
          Effect.logError(`failed to ${label}`, {
            clientName,
            ...meta,
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
        Effect.orElseSucceed(() => undefined),
      )
    })

    const getPrompt = Effect.fn("MCP.getPrompt")(function* (
      clientName: string,
      name: string,
      args?: Record<string, string>,
      sessionID?: string,
    ) {
      return yield* withClient(
        clientName,
        (client, timeout) => client.getPrompt({ name, arguments: args }, { timeout }),
        "getPrompt",
        { promptName: name },
        sessionID,
      )
    })

    const readResource = Effect.fn("MCP.readResource")(function* (
      clientName: string,
      resourceUri: string,
      sessionID?: string,
    ) {
      return yield* withClient(
        clientName,
        (client, timeout) => client.readResource({ uri: resourceUri }, { timeout }),
        "readResource",
        { resourceUri },
        sessionID,
      )
    })

    const getMcpConfig = Effect.fnUntraced(function* (mcpName: string) {
      const s = yield* getState()
      if (s.config[mcpName]) return s.config[mcpName]

      const cfg = yield* cfgSvc.get()
      const mcpConfig = cfg.mcp && Object.hasOwn(cfg.mcp, mcpName) ? cfg.mcp[mcpName] : undefined
      if (!mcpConfig || !isMcpConfigured(mcpConfig)) return undefined
      return mcpConfig
    })

    const requireMcpConfig = Effect.fnUntraced(function* (mcpName: string) {
      const mcpConfig = yield* getMcpConfig(mcpName)
      if (!mcpConfig) return yield* new NotFoundError({ name: mcpName })
      return mcpConfig
    })

    const startAuth = Effect.fn("MCP.startAuth")(function* (mcpName: string) {
      const { Client } = yield* Effect.promise(() => import("@modelcontextprotocol/sdk/client/index.js"))
      const schemas = yield* Effect.promise(() => import("@modelcontextprotocol/sdk/types.js"))
      const { StreamableHTTPClientTransport } = yield* Effect.promise(() => import("@modelcontextprotocol/sdk/client/streamableHttp.js"))
      const { UnauthorizedError } = yield* Effect.promise(() => import("@modelcontextprotocol/sdk/client/auth.js"))
      const pendingOAuthTransports = yield* InstanceState.get(oauthTransports)
      const mcpConfig = yield* requireMcpConfig(mcpName)
      if (mcpConfig.type !== "remote") throw new Error(`MCP server ${mcpName} is not a remote server`)
      if (mcpConfig.oauth === false) throw new Error(`MCP server ${mcpName} has OAuth explicitly disabled`)
      const url = remoteURL(mcpConfig.url)
      if (!url) throw new Error(`Invalid MCP URL for "${mcpName}"`)
      const previous = pendingOAuthTransports.get(mcpName)
      pendingOAuthTransports.delete(mcpName)
      if (previous) yield* closeOAuthTransport(previous)

      // OAuth config is optional - if not provided, we'll use auto-discovery
      const oauthConfig = typeof mcpConfig.oauth === "object" ? mcpConfig.oauth : undefined

      // Resolve effective redirect URI: explicit redirectUri > callbackPort shorthand > default
      const effectiveRedirectUri =
        oauthConfig?.redirectUri ??
        (oauthConfig?.callbackPort ? `http://127.0.0.1:${oauthConfig.callbackPort}${OAUTH_CALLBACK_PATH}` : undefined)

      // Start the callback server with custom redirectUri if configured
      yield* Effect.promise(() => McpOAuthCallback.ensureRunning(effectiveRedirectUri))

      let capturedUrl: URL | undefined
      const authProvider = new McpOAuthPendingProvider(
        mcpName,
        mcpConfig.url,
        {
          clientId: oauthConfig?.clientId,
          clientSecret: oauthConfig?.clientSecret,
          scope: oauthConfig?.scope,
          redirectUri: effectiveRedirectUri,
          authServerMetadataUrl: oauthConfig?.authServerMetadataUrl,
        },
        {
          onRedirect: async (url) => {
            capturedUrl = url
          },
        },
        auth,
      )
      const oauthState = yield* Effect.promise(() => authProvider.state())

      const headers = yield* getMcpServerHeaders(mcpName, mcpConfig)
      const transport = new StreamableHTTPClientTransport(url, {
        authProvider,
        requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      })
      const directory = yield* InstanceState.directory

      return yield* Effect.tryPromise({
        try: () => {
          const client = createClient(
            Client,
            schemas,
            directory,
            (params, signal, requestID, client) => elicit(mcpName, params, signal, requestID, client),
            (elicitationID, client) => completeElicitation(mcpName, elicitationID, client),
          )
          return client.connect(transport).then(async () => {
            await authProvider.commit()
            return { authorizationUrl: "", oauthState, client } satisfies AuthResult
          })
        },
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) => {
          if (error instanceof UnauthorizedError && capturedUrl) {
            pendingOAuthTransports.set(mcpName, { transport, provider: authProvider })
            return Effect.succeed({ authorizationUrl: capturedUrl.toString(), oauthState } satisfies AuthResult)
          }
          return Effect.die(error)
        }),
      )
    })

    const authenticate = Effect.fn("MCP.authenticate")(function* (
      mcpName: string,
      onAuthorization?: (authorizationUrl: string) => void,
    ) {
      const result = yield* startAuth(mcpName)
      if (!result.authorizationUrl) {
        const client = "client" in result ? result.client : undefined
        const mcpConfig = yield* requireMcpConfig(mcpName).pipe(
          Effect.tapError(() => Effect.tryPromise(() => client?.close() ?? Promise.resolve()).pipe(Effect.ignore)),
        )

        const listed = client
          ? client.getServerCapabilities()?.tools
            ? yield* McpCatalog.defs(client, mcpConfig.timeout)
            : []
          : undefined
        if (!client || !listed) {
          yield* Effect.tryPromise(() => client?.close() ?? Promise.resolve()).pipe(Effect.ignore)
          return { status: "failed", error: "Failed to get tools" } satisfies Status
        }

        const s = yield* getState()
        return yield* storeClient(s, mcpName, client, listed, client.getInstructions()?.trim(), mcpConfig.timeout)
      }

      const pendingOAuthTransports = yield* InstanceState.get(oauthTransports)
      const pending = pendingOAuthTransports.get(mcpName)
      if (!pending) throw new Error("OAuth authorization was cancelled or replaced")
      return yield* Effect.acquireUseRelease(
        Effect.promise(() => McpOAuthCallback.prepareCallback(result.oauthState, pending.provider?.redirectUrl)),
        (callback) => Effect.gen(function* () {
          if (pendingOAuthTransports.get(mcpName) !== pending) {
            throw new Error("OAuth authorization was cancelled or replaced")
          }
          onAuthorization?.(result.authorizationUrl)

          yield* browser.open(result.authorizationUrl).pipe(
            Effect.catch(() => {
              return events.publish(BrowserOpenFailed, { mcpName, url: result.authorizationUrl }).pipe(Effect.ignore)
            }),
          )

          const code = yield* Effect.promise(() => callback.code)
          const storedState = yield* Effect.promise(() => pending.provider?.state() ?? Promise.resolve(undefined))
          if (pendingOAuthTransports.get(mcpName) !== pending || storedState !== result.oauthState) {
            throw new Error("OAuth state mismatch - potential CSRF attack")
          }
          return yield* finishAuth(mcpName, code)
        }),
        () => Effect.sync(() => McpOAuthCallback.cancelPending(result.oauthState)),
      )
    })

    const finishAuth = Effect.fn("MCP.finishAuth")(function* (mcpName: string, authorizationCode: string) {
      const pendingOAuthTransports = yield* InstanceState.get(oauthTransports)
      yield* requireMcpConfig(mcpName)
      const pending = pendingOAuthTransports.get(mcpName)
      if (!pending) throw new Error(`No pending OAuth flow for MCP server: ${mcpName}`)

      const error = yield* Effect.tryPromise({
        try: () => pending.transport.finishAuth(authorizationCode),
        catch: (error) => error,
      }).pipe(
        Effect.match({
          onFailure: (error) => (error instanceof Error ? error.message : String(error)),
          onSuccess: () => undefined,
        }),
      )

      if (error) return { status: "failed", error: `OAuth completion failed: ${error}` } satisfies Status
      if (pendingOAuthTransports.get(mcpName) !== pending) {
        return { status: "failed", error: "OAuth authorization was cancelled or replaced" } satisfies Status
      }

      yield* Effect.promise(() => pending.provider?.commit() ?? Promise.resolve())
      if (pendingOAuthTransports.get(mcpName) !== pending) {
        return { status: "failed", error: "OAuth authorization was cancelled or replaced" } satisfies Status
      }
      pendingOAuthTransports.delete(mcpName)

      const mcpConfig = yield* requireMcpConfig(mcpName)

      return yield* createAndStore(mcpName, { ...mcpConfig, enabled: true })
    })

    const removeAuth = Effect.fn("MCP.removeAuth")(function* (mcpName: string) {
      const pendingOAuthTransports = yield* InstanceState.get(oauthTransports)
      const pending = pendingOAuthTransports.get(mcpName)
      pendingOAuthTransports.delete(mcpName)
      yield* auth.remove(mcpName)
      if (pending) yield* closeOAuthTransport(pending)
    })

    const supportsOAuth = Effect.fn("MCP.supportsOAuth")(function* (mcpName: string) {
      const mcpConfig = yield* requireMcpConfig(mcpName)
      return mcpConfig.type === "remote" && mcpConfig.oauth !== false
    })

    const hasStoredTokens = Effect.fn("MCP.hasStoredTokens")(function* (mcpName: string) {
      const entry = yield* auth.get(mcpName)
      return !!entry?.tokens
    })

    const getAuthStatus = Effect.fn("MCP.getAuthStatus")(function* (mcpName: string) {
      const runtimeConfig = (yield* InstanceState.has(state))
        ? (yield* getState()).config[mcpName]
        : undefined
      const mcpConfig = runtimeConfig ?? (yield* cfgSvc.get()).mcp?.[mcpName]
      if (!mcpConfig || !isMcpConfigured(mcpConfig) || mcpConfig.type !== "remote") return "not_authenticated"
      const entry = yield* auth.getForUrl(mcpName, mcpConfig.url)
      if (!entry?.tokens) return "not_authenticated"
      if (entry.tokens.expiresAt !== undefined && entry.tokens.expiresAt <= Date.now() / 1000) return "expired"
      return "authenticated"
    })

    return Service.of({
      inspect,
      project,
      approveProject,
      setEnabled,
      status,
      pending,
      waitForServers,
      clients,
      instructions,
      tools,
      callTool,
      prompts,
      resources,
      resourceTemplates,
      configureSession,
      releaseSession,
      add,
      connect,
      disconnect,
      getPrompt,
      readResource,
      startAuth,
      authenticate,
      finishAuth,
      removeAuth,
      supportsOAuth,
      hasStoredTokens,
      getAuthStatus,
    })
  }),
)

export type AuthStatus = "authenticated" | "expired" | "not_authenticated"

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    CrossSpawnSpawner.node,
    McpAuth.node,
    EventV2Bridge.node,
    Config.node,
    McpBrowser.node,
    Question.node,
    EffectFlock.node,
    FSUtil.node,
  ],
})

export * as MCP from "."
