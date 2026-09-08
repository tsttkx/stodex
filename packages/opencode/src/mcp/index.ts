import path from "node:path"
import { execFile } from "node:child_process"
import { pathToFileURL } from "node:url"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { Client, type ClientOptions } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import {
  CallToolResultSchema,
  ElicitRequestSchema,
  ElicitationCompleteNotificationSchema,
  type ElicitRequestFormParams,
  type ElicitRequestParams,
  type ElicitResult,
  type PrimitiveSchemaDefinition,
  ListRootsRequestSchema,
  type LoggingMessageNotification,
  LoggingMessageNotificationSchema,
  type Tool as MCPToolDef,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { Config } from "@/config/config"
import { ConfigMCPV1 } from "@opencode-ai/core/v1/config/mcp"
import { NamedError } from "@opencode-ai/core/util/error"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { withTimeout } from "@/util/timeout"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { McpOAuthPendingProvider, McpOAuthProvider, OAUTH_CALLBACK_PATH } from "./oauth-provider"
import { McpOAuthCallback } from "./oauth-callback"
import { McpAuth } from "./auth"
import { EventV2Bridge } from "@/event-v2-bridge"
import { TuiEvent } from "@/server/tui-event"
import { Cause, Deferred, Effect, Exit, Layer, Context, Option, Schema, Stream } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { McpCatalog } from "./catalog"
import { McpEvent } from "@opencode-ai/schema/mcp-event"
import { McpBrowser } from "./browser"
import { WebSocketTransport } from "./websocket-transport"
import { Question } from "@/question"
import { SessionID } from "@/session/schema"
import { AppProcess } from "@opencode-ai/core/process"
import {
  getEnumLabels,
  getEnumValues,
  getMultiSelectLabels,
  getMultiSelectValues,
  isEnumSchema,
  isMultiSelectEnumSchema,
  validateElicitationInput,
} from "./elicitation-validation"

const DEFAULT_TIMEOUT = 30_000
const HEADERS_HELPER_TIMEOUT = 10_000
const decodeHeaders = Schema.decodeUnknownOption(
  Schema.UnknownFromJsonString.pipe(Schema.decodeTo(Schema.Record(Schema.String, Schema.String))),
)
const CLIENT_OPTIONS = {
  capabilities: {
    // https://github.com/anomalyco/opencode/issues/11948
    // sampling: {},
    // https://github.com/anomalyco/opencode/issues/23066
    elicitation: { form: {}, url: {} },
    // https://github.com/anomalyco/opencode/issues/2308
    roots: {},
    // https://github.com/anomalyco/opencode/issues/28567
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

type ElicitationHandler = (params: ElicitRequestParams, signal: AbortSignal, requestID: string | number) => Promise<ElicitResult>

export interface ElicitationContext {
  readonly sessionID: SessionID
  readonly ask: (questions: ReadonlyArray<{
    readonly header: string
    readonly question: string
    readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
    readonly multiple?: boolean
    readonly custom?: boolean
  }>, signal?: AbortSignal) => Promise<ReadonlyArray<ReadonlyArray<string>>>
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

function createClient(directory: string, onElicitation?: ElicitationHandler, onComplete?: (elicitationID: string) => void) {
  const client = new Client({ name: "opencode", version: InstallationVersion }, CLIENT_OPTIONS)
  client.setRequestHandler(ListRootsRequestSchema, () =>
    Promise.resolve({ roots: [{ uri: pathToFileURL(directory).href }] }),
  )
  if (onElicitation) {
    client.setRequestHandler(ElicitRequestSchema, (request, extra) => onElicitation(request.params, extra.signal, extra.requestId))
    client.setNotificationHandler(ElicitationCompleteNotificationSchema, (notification) => {
      onComplete?.(notification.params.elicitationId)
    })
  }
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

// Store transports for OAuth servers to allow finishing auth
type TransportWithAuth = StreamableHTTPClientTransport | SSEClientTransport
const pendingOAuthTransports = new Map<string, { transport: TransportWithAuth; provider?: McpOAuthPendingProvider }>()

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
  sessions: Map<string, { strict: boolean; state: SessionState }>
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
  readonly timeout?: number
}

export interface Interface {
  readonly status: (sessionID?: string) => Effect.Effect<Record<string, Status>>
  readonly clients: (sessionID?: string) => Effect.Effect<Record<string, MCPClient>>
  readonly instructions: (sessionID?: string) => Effect.Effect<ServerInstructions[]>
  readonly tools: (sessionID?: string) => Effect.Effect<Record<string, McpTool>>
  readonly callTool: (
    sessionID: string,
    name: string,
    input: Record<string, unknown>,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["callTool"]>>, ToolNotFoundError | Error>
  readonly setElicitationContext?: (serverName: string, context: ElicitationContext) => Effect.Effect<void>
  readonly clearElicitationContext?: (serverName: string, context: ElicitationContext) => Effect.Effect<void>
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

export class Service extends Context.Service<Service, Interface>()("@opencode/MCP") {}

export const use = serviceUse(Service)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const auth = yield* McpAuth.Service
    const events = yield* EventV2Bridge.Service
    const browser = yield* McpBrowser.Service
    const question = yield* Question.Service
    const elicitationContexts = new Map<string, ElicitationContext[]>()
    const completions = new Map<string, Deferred.Deferred<void>>()
    const activeElicitations = new Set<string>()
    const completedElicitations = new Set<string>()

    const completeElicitation = (serverName: string, elicitationID: string) => {
      const key = `${serverName}:${elicitationID}`
      const context = elicitationContexts.get(serverName)?.at(-1)
      context?.onComplete?.({ serverName, elicitationID })
      const completion = completions.get(key)
      if (completion) Deferred.doneUnsafe(completion, Effect.void)
      if (!completion && activeElicitations.has(key)) completedElicitations.add(key)
      void events.publish(TuiEvent.ToastShow, {
        title: "MCP Elicitation Complete",
        message: `Server \"${serverName}\" confirmed ${elicitationID}`,
        variant: "success",
        duration: 3000,
      }).pipe(Effect.ignore, Effect.runPromise)
    }

    const elicit = (serverName: string, params: ElicitRequestParams, signal: AbortSignal, requestID: string | number) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const context = elicitationContexts.get(serverName)?.at(-1)
          if (!context) return { action: "cancel" as const }
          const requestData = params as ElicitationRequestData
          const mode = requestData.mode === "url" ? "url" as const : "form" as const
          const elicitationID = requestData.elicitationId
          const requestedSchema = requestData.requestedSchema
          const hookResponse = context?.onRequest
            ? yield* Effect.promise(() => context.onRequest!({ serverName, params, signal }))
            : undefined
          if (hookResponse) return hookResponse
          const result = yield* Effect.gen(function* () {
            const completionKey = mode === "url" && elicitationID ? `${serverName}:${elicitationID}` : undefined
            if (completionKey) activeElicitations.add(completionKey)
            const prompts = mode === "url"
              ? [{
                  header: serverName,
                  question: `${requestData.message}\n\n${requestData.url ?? ""}`,
                  options: [{ label: "Open/continue", description: "Continue the MCP authorization flow" }],
                  multiple: false,
                }]
              : formPrompts(requestData.message, requestedSchema)
            const answers = yield* Effect.raceFirst(
              Effect.tryPromise({
                try: () => context.ask(prompts, signal),
                catch: (error) => error instanceof Error ? error : new Error(String(error)),
              }),
              AppProcess.waitForAbort(signal),
            )
            if (mode === "url" && requestData.url) {
              yield* browser.open(requestData.url).pipe(
                Effect.catch(() =>
                  events.publish(BrowserOpenFailed, { mcpName: serverName, url: requestData.url! }).pipe(Effect.ignore),
                ),
              )
            }
            if (mode === "url" && elicitationID) {
              const key = `${serverName}:${elicitationID}`
              if (!completedElicitations.delete(key)) {
                const completion = yield* Deferred.make<void>()
                completions.set(key, completion)
                yield* Effect.raceFirst(
                  Deferred.await(completion),
                  Effect.raceFirst(
                    Effect.tryPromise({
                      try: () => context.ask([{
                          header: serverName,
                          question: `Waiting for ${serverName} to confirm completion.`,
                          options: [{ label: "Skip confirmation", description: "Continue without waiting for server confirmation" }],
                          multiple: false,
                        }], signal),
                      catch: (error) => error instanceof Error ? error : new Error(String(error)),
                    }),
                    AppProcess.waitForAbort(signal),
                  ).pipe(Effect.asVoid),
                ).pipe(Effect.ensuring(Effect.sync(() => completions.delete(key))))
              }
            }
            const content = mode === "url" ? undefined : formContent(requestedSchema, answers)
            return { action: "accept" as const, ...(mode === "url" ? {} : { content }) }
          }).pipe(
            Effect.catch(() => Effect.succeed({ action: "cancel" as const })),
            Effect.ensuring(
              Effect.sync(() => {
                if (mode !== "url" || !elicitationID) return
                const key = `${serverName}:${elicitationID}`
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
        }).pipe(Effect.catch(() => Effect.succeed({ action: "cancel" as const }))),
      )

    type ElicitationRequestData = {
      readonly mode?: "form" | "url"
      readonly message: string
      readonly url?: string
      readonly elicitationId?: string
      readonly requestedSchema?: ElicitRequestFormParams["requestedSchema"]
    }

    const formPrompts = (message: string, schema: ElicitationRequestData["requestedSchema"]) => {
      const entries = Object.entries(schema?.properties ?? {})
      if (entries.length === 0) return [{ header: "MCP", question: message, options: [{ label: "Continue", description: "Continue" }], multiple: false }]
      return entries.map(([name, property]) => {
        const enumValues = isEnumSchema(property) ? getEnumValues(property) : []
        const enumLabels = isEnumSchema(property) ? getEnumLabels(property) : []
        const multiValues = isMultiSelectEnumSchema(property) ? getMultiSelectValues(property) : []
        const multiLabels = isMultiSelectEnumSchema(property) ? getMultiSelectLabels(property) : []
        const options = property.type === "boolean"
          ? [
              { label: "Yes", description: "true" },
              { label: "No", description: "false" },
            ]
          : enumValues.map((value, index) => ({ label: enumLabels[index] ?? value, description: value }))
              .concat(multiValues.map((value, index) => ({ label: multiLabels[index] ?? value, description: value })))
        return {
          header: name,
          question: typeof property.description === "string" ? property.description : `${message}\n\n${name}`,
          options,
          multiple: isMultiSelectEnumSchema(property),
          custom: options.length === 0,
        }
      })
    }

    const formContent = (schema: ElicitationRequestData["requestedSchema"], answers: ReadonlyArray<ReadonlyArray<string>>) => {
      const required = new Set(schema?.required ?? [])
      return Object.fromEntries(Object.entries(schema?.properties ?? {}).flatMap<
        [string, string | number | boolean | string[]]
      >(([name, property], index) => {
        const answer = answers[index] ?? []
        if (isMultiSelectEnumSchema(property)) {
          const values = getMultiSelectValues(property)
          const labels = getMultiSelectLabels(property)
          const selected = answer.flatMap((item) => {
            const labelIndex = labels.indexOf(item)
            if (labelIndex >= 0 && values[labelIndex] !== undefined) return [values[labelIndex]]
            return values.includes(item) ? [item] : []
          })
          if (selected.length === 0 && property.default !== undefined) return [[name, property.default]]
          if (selected.length === 0 && !required.has(name)) return []
          if (selected.length === 0) throw new Error(`Missing required elicitation field: ${name}`)
          if (property.minItems !== undefined && selected.length < property.minItems)
            throw new Error(`Select at least ${property.minItems} ${property.minItems === 1 ? "item" : "items"}`)
          if (property.maxItems !== undefined && selected.length > property.maxItems)
            throw new Error(`Select at most ${property.maxItems} ${property.maxItems === 1 ? "item" : "items"}`)
          return [[name, selected]]
        }
        const raw = answer[0]
        if (raw === undefined || raw === "") {
          if (property.default !== undefined) return [[name, property.default]]
          if (!required.has(name)) return []
          throw new Error(`Missing required elicitation field: ${name}`)
        }
        if (property.type === "boolean") return [[name, raw === "Yes" || raw === "true"]]
        if (isEnumSchema(property)) {
          const values = getEnumValues(property)
          const labels = getEnumLabels(property)
          const labelIndex = labels.indexOf(raw)
          const value = labelIndex >= 0 ? values[labelIndex] : raw
          if (value !== undefined && values.includes(value)) return [[name, value]]
          throw new Error(`Invalid elicitation value for ${name}`)
        }
        const validation = validateElicitationInput(raw, property as PrimitiveSchemaDefinition)
        if (!validation.isValid) throw new Error(validation.error ?? `Invalid elicitation value for ${name}`)
        return validation.value === undefined ? [] : [[name, validation.value]]
      }))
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
    const connectTransport = Effect.fn("MCP.connectTransport")(function* (serverName: string, transport: Transport, timeout: number) {
      const directory = yield* InstanceState.directory
      return yield* Effect.acquireUseRelease(
        Effect.succeed(transport),
        (t) =>
          Effect.tryPromise({
            try: () => {
              const client = createClient(
                directory,
                (params, signal, requestID) => elicit(serverName, params, signal, requestID),
                (elicitationID) => completeElicitation(serverName, elicitationID),
              )
              return withTimeout(client.connect(t), timeout).then(() => client)
            },
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          }),
        (t, exit) => (Exit.isFailure(exit) ? Effect.tryPromise(() => t.close()).pipe(Effect.ignore) : Effect.void),
      )
    })

    const DISABLED_RESULT: CreateResult = { status: { status: "disabled" } }

    const connectRemote = Effect.fn("MCP.connectRemote")(function* (
      key: string,
      mcp: ConfigMCPV1.Info & { type: "remote" },
    ) {
      const oauthDisabled = mcp.oauth === false
      const oauthConfig = typeof mcp.oauth === "object" ? mcp.oauth : undefined
      const url = remoteURL(mcp.url)
      if (!url) {
        return {
          client: undefined as MCPClient | undefined,
          status: { status: "failed" as const, error: `Invalid MCP URL for "${key}"` },
        }
      }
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

      const transports: Array<{ name: string; transport: TransportWithAuth }> = [
        {
          name: "StreamableHTTP",
          transport: new StreamableHTTPClientTransport(url, {
            authProvider,
            requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
          }),
        },
        {
          name: "SSE",
          transport: new SSEClientTransport(url, {
            authProvider,
            requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
          }),
        },
      ].filter(
        ({ name }) => mcp.transport === undefined || name === (mcp.transport === "http" ? "StreamableHTTP" : "SSE"),
      )

      const connectTimeout = mcp.timeout ?? DEFAULT_TIMEOUT
      let lastStatus: Status | undefined

      for (const { name, transport } of transports) {
        const result = yield* connectTransport(key, transport, connectTimeout).pipe(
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
                    message: `Server "${key}" requires authentication. Run: opencode mcp auth ${key}`,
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
      const transport = new StdioClientTransport({
        stderr: "pipe",
        command: cmd,
        args,
        cwd,
        env: {
          ...process.env,
          ...(cmd === "opencode" ? { BUN_BE_BUN: "1" } : {}),
          ...mcp.environment,
        },
      })

      const connectTimeout = mcp.timeout ?? DEFAULT_TIMEOUT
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
      const socket = new globalThis.WebSocket(mcp.url, {
        protocols: ["mcp"],
        headers: {
          "User-Agent": `opencode/${InstallationVersion}`,
          ...headers,
        },
      } as unknown as string[])
      return yield* connectTransport(key, new WebSocketTransport(socket), mcp.timeout ?? DEFAULT_TIMEOUT).pipe(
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
      client.onclose = () => {
        if (s.clients[name] !== client) return
        delete s.clients[name]
        delete s.defs[name]
        delete s.instructions[name]
        s.status[name] = { status: "failed", error: "Connection closed" }
        bridge.fork(
          Effect.logWarning("MCP connection closed", { server: name }).pipe(
            Effect.andThen(events.publish(ToolsChanged, { server: name })),
            Effect.ignore,
          ),
        )
      }

      client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) =>
        bridge.promise(serverLog(name, notification.params)),
      )

      if (!client.getServerCapabilities()?.tools) return
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        if (s.clients[name] !== client || s.status[name]?.status !== "connected") return

        const listed = await bridge.promise(McpCatalog.defs(client, timeout))
        if (!listed) return
        if (s.clients[name] !== client || s.status[name]?.status !== "connected") return

        s.defs[name] = listed
        await bridge.promise(events.publish(ToolsChanged, { server: name }).pipe(Effect.ignore))
      })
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

    const state = yield* InstanceState.make<State>(
      Effect.fn("MCP.state")(function* () {
        const cfgExit = yield* Effect.exit(cfgSvc.get())
        const cfg = Exit.isSuccess(cfgExit) ? cfgExit.value : ({} as ConfigV1.Info)
        if (Exit.isFailure(cfgExit))
          yield* Effect.logWarning(
            "Unable to load legacy MCP configuration; continuing without configured MCP servers",
            {
              error: cfgExit.cause,
            },
          )
        const bridge = yield* EffectBridge.make()
        const config = cfg.mcp ?? {}
        const s: State = {
          config: {},
          status: {},
          clients: {},
          defs: {},
          instructions: {},
          sessions: new Map(),
        }

        yield* Effect.forEach(
          Object.entries(config),
          ([key, mcp]) =>
            Effect.gen(function* () {
              if (!isMcpConfigured(mcp)) {
                yield* Effect.logError("Ignoring MCP config entry without type", { key })
                return
              }

              if (mcp.enabled === false) {
                s.status[key] = { status: "disabled" }
                return
              }

              const result = yield* create(key, mcp)
              s.status[key] = result.status
              if (result.mcpClient) {
                s.clients[key] = result.mcpClient
                s.defs[key] = result.defs!
                if (result.instructions) s.instructions[key] = result.instructions
                watch(s, key, result.mcpClient, bridge, mcp.timeout)
              }
            }),
          { concurrency: "unbounded" },
        )

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const clients = [
              ...Object.values(s.clients),
              ...Array.from(s.sessions.values()).flatMap((session) => Object.values(session.state.clients)),
            ]
            s.clients = {}
            s.defs = {}
            s.instructions = {}
            s.sessions.clear()
            yield* Effect.forEach(
              clients,
              (client) =>
                Effect.gen(function* () {
                  const pid = client.transport instanceof StdioClientTransport ? client.transport.pid : null
                  if (typeof pid === "number") {
                    const pids = yield* descendants(pid)
                    for (const dpid of pids) {
                      try {
                        process.kill(dpid, "SIGTERM")
                      } catch {}
                    }
                  }
                  yield* Effect.tryPromise(() => client.close()).pipe(Effect.ignore)
                }),
              { concurrency: "unbounded" },
            )
            pendingOAuthTransports.clear()
          }),
        )

        return s
      }),
    )

    function closeClient(s: SessionState, name: string) {
      const client = s.clients[name]
      delete s.clients[name]
      delete s.defs[name]
      delete s.instructions[name]
      if (!client) return Effect.void
      return Effect.tryPromise(() => client.close()).pipe(Effect.ignore)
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
      if (previous) yield* Effect.tryPromise(() => previous.close()).pipe(Effect.ignore)
      return s.status[name]
    })

    function sessionView(s: State, sessionID?: string): { state: SessionState; strict: boolean } {
      const session = sessionID ? s.sessions.get(sessionID) : undefined
      if (!session) return { state: s, strict: false }
      if (session.strict) return session
      return {
        strict: false,
        state: {
          config: { ...s.config, ...session.state.config },
          status: { ...s.status, ...session.state.status },
          clients: { ...s.clients, ...session.state.clients },
          defs: { ...s.defs, ...session.state.defs },
          instructions: { ...s.instructions, ...session.state.instructions },
        },
      }
    }

    const status = Effect.fn("MCP.status")(function* (sessionID?: string) {
      const s = yield* InstanceState.get(state)
      const view = sessionView(s, sessionID)

      const cfg = yield* cfgSvc.get()
      const config = cfg.mcp ?? {}
      const result: Record<string, Status> = {}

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
      return sessionView(yield* InstanceState.get(state), sessionID).state.clients
    })

    const instructions = Effect.fn("MCP.instructions")(function* (sessionID?: string) {
      const view = sessionView(yield* InstanceState.get(state), sessionID).state
      return Object.entries(view.instructions)
        .filter(([name]) => view.status[name]?.status === "connected")
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, item]) => ({
          name,
          instructions: item,
          tools: (view.defs[name] ?? []).map((tool) => McpCatalog.toolName(name, tool.name)),
        }))
    })

    const releaseSession = Effect.fn("MCP.releaseSession")(function* (sessionID: string) {
      const s = yield* InstanceState.get(state)
      const session = s.sessions.get(sessionID)
      if (!session) return
      s.sessions.delete(sessionID)
      yield* Effect.forEach(Object.keys(session.state.clients), (name) => closeClient(session.state, name), {
        discard: true,
        concurrency: "unbounded",
      })
    })

    const configureSession = Effect.fn("MCP.configureSession")(function* (
      sessionID: string,
      config: Record<string, ConfigMCPV1.Info>,
      strict: boolean,
    ) {
      yield* releaseSession(sessionID)
      const s = yield* InstanceState.get(state)
      const configured: SessionState = {
        config: { ...config },
        status: {},
        clients: {},
        defs: {},
        instructions: {},
      }
      s.sessions.set(sessionID, { strict, state: configured })
      yield* Effect.forEach(
        Object.entries(config),
        ([name, mcp]) =>
          Effect.gen(function* () {
            const result = yield* create(name, mcp)
            configured.status[name] = result.status
            if (!result.mcpClient) return
            yield* storeClient(configured, name, result.mcpClient, result.defs!, result.instructions, mcp.timeout)
          }),
        { discard: true, concurrency: "unbounded" },
      )
      return yield* status(sessionID)
    })

    const createAndStore = Effect.fn("MCP.createAndStore")(function* (name: string, mcp: ConfigMCPV1.Info) {
      const s = yield* InstanceState.get(state)
      const result = yield* create(name, mcp)

      s.status[name] = result.status
      if (!result.mcpClient) {
        yield* closeClient(s, name)
        delete s.clients[name]
        return result.status
      }

      return yield* storeClient(s, name, result.mcpClient, result.defs!, result.instructions, mcp.timeout)
    })

    const add = Effect.fn("MCP.add")(function* (name: string, mcp: ConfigMCPV1.Info) {
      const s = yield* InstanceState.get(state)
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
      const s = yield* InstanceState.get(state)
      yield* closeClient(s, name)
      delete s.clients[name]
      s.status[name] = { status: "disabled" }
    })

    function requestTimeout(s: SessionState, name: string, configured: McpEntry | undefined, fallback?: number) {
      const staticTimeout = configured && isMcpConfigured(configured) ? configured.timeout : undefined
      return s.config[name]?.timeout ?? staticTimeout ?? fallback
    }

    const tools = Effect.fn("MCP.tools")(function* (sessionID?: string) {
      const result: Record<string, McpTool> = {}
      const view = sessionView(yield* InstanceState.get(state), sessionID)

      const cfg = yield* cfgSvc.get()
      const config = view.strict ? view.state.config : { ...(cfg.mcp ?? {}), ...view.state.config }
      const defaultTimeout = cfg.experimental?.mcp_timeout

      for (const [clientName, client] of Object.entries(view.state.clients)) {
        if (view.state.status[clientName]?.status !== "connected") continue
        const mcpConfig = config[clientName]
        const listed = view.state.defs[clientName]
        if (!listed) {
          yield* Effect.logWarning("missing cached tools for connected server", { clientName })
          continue
        }
        const timeout = requestTimeout(view.state, clientName, mcpConfig, defaultTimeout)
        for (const def of listed) {
          result[McpCatalog.toolName(clientName, def.name)] = { def, client, server: clientName, timeout }
        }
      }
      return result
    })

    const callTool = Effect.fn("MCP.callTool")(function* (
      sessionID: string,
      name: string,
      input: Record<string, unknown>,
    ) {
      const available = yield* tools(sessionID)
      const requested = available[name]
        ? name
        : Object.entries(available).find(([, tool]) => {
            const claude = `mcp__${tool.server}__${tool.def.name}`
            const sanitized = `mcp__${McpCatalog.sanitize(tool.server ?? "")}__${McpCatalog.sanitize(tool.def.name)}`
            return name === claude || name === sanitized
          })?.[0]
      const tool = requested ? available[requested] : undefined
      if (!tool) return yield* new ToolNotFoundError({ name, available: Object.keys(available) })
      const effectContext = yield* Effect.context()
      const serverName = tool.server ?? ""
      const elicitationContext = {
        sessionID: SessionID.make(sessionID),
        ask: (questions: Parameters<ElicitationContext["ask"]>[0], signal?: AbortSignal) =>
          Effect.runPromiseWith(effectContext)(question.ask({ sessionID: SessionID.make(sessionID), questions }), { signal }),
      } satisfies ElicitationContext
      yield* setElicitationContext(serverName, elicitationContext)
      return yield* Effect.tryPromise({
        try: (signal) =>
          tool.client.callTool(
            { name: tool.def.name, arguments: input },
            CallToolResultSchema,
            {
              signal,
              timeout: tool.timeout,
              resetTimeoutOnProgress: true,
              onprogress: () => {},
            },
          ),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }).pipe(Effect.ensuring(clearElicitationContext(serverName, elicitationContext)))
    })

    const setElicitationContext = Effect.fn("MCP.setElicitationContext")(
      (serverName: string, context: ElicitationContext) =>
        Effect.sync(() => elicitationContexts.set(serverName, [...(elicitationContexts.get(serverName) ?? []), context])),
    )
    const clearElicitationContext = Effect.fn("MCP.clearElicitationContext")(
      (serverName: string, context: ElicitationContext) =>
        Effect.sync(() => {
          const remaining = (elicitationContexts.get(serverName) ?? []).filter((item) => item !== context)
          if (remaining.length === 0) {
            elicitationContexts.delete(serverName)
            return
          }
          elicitationContexts.set(serverName, remaining)
        }),
    )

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
            ([name]) => s.status[name]?.status === "connected" && (!targetClientName || name === targetClientName),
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
        sessionView(yield* InstanceState.get(state), sessionID).state,
        McpCatalog.prompts,
        "prompts",
      )
    })

    const resources = Effect.fn("MCP.resources")(function* (clientName?: string, sessionID?: string) {
      return yield* collectFromConnected(
        sessionView(yield* InstanceState.get(state), sessionID).state,
        McpCatalog.resources,
        "resources",
        (resource) => resource.uri,
        clientName,
      )
    })

    const resourceTemplates = Effect.fn("MCP.resourceTemplates")(function* (clientName?: string, sessionID?: string) {
      return yield* collectFromConnected(
        sessionView(yield* InstanceState.get(state), sessionID).state,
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
      const view = sessionView(yield* InstanceState.get(state), sessionID)
      const client = view.state.clients[clientName]
      if (!client) {
        yield* Effect.logWarning(`client not found for ${label}`, { clientName })
        return undefined
      }
      const cfg = yield* cfgSvc.get()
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
      const s = yield* InstanceState.get(state)
      if (s.config[mcpName]) return s.config[mcpName]

      const cfg = yield* cfgSvc.get()
      const mcpConfig = cfg.mcp?.[mcpName]
      if (!mcpConfig || !isMcpConfigured(mcpConfig)) return undefined
      return mcpConfig
    })

    const requireMcpConfig = Effect.fnUntraced(function* (mcpName: string) {
      const mcpConfig = yield* getMcpConfig(mcpName)
      if (!mcpConfig) return yield* new NotFoundError({ name: mcpName })
      return mcpConfig
    })

    const startAuth = Effect.fn("MCP.startAuth")(function* (mcpName: string) {
      const mcpConfig = yield* requireMcpConfig(mcpName)
      if (mcpConfig.type !== "remote") throw new Error(`MCP server ${mcpName} is not a remote server`)
      if (mcpConfig.oauth === false) throw new Error(`MCP server ${mcpName} has OAuth explicitly disabled`)
      const url = remoteURL(mcpConfig.url)
      if (!url) throw new Error(`Invalid MCP URL for "${mcpName}"`)

      // OAuth config is optional - if not provided, we'll use auto-discovery
      const oauthConfig = typeof mcpConfig.oauth === "object" ? mcpConfig.oauth : undefined

      // Resolve effective redirect URI: explicit redirectUri > callbackPort shorthand > default
      const effectiveRedirectUri =
        oauthConfig?.redirectUri ??
        (oauthConfig?.callbackPort ? `http://127.0.0.1:${oauthConfig.callbackPort}${OAUTH_CALLBACK_PATH}` : undefined)

      // Start the callback server with custom redirectUri if configured
      yield* Effect.promise(() => McpOAuthCallback.ensureRunning(effectiveRedirectUri))

      const oauthState = Array.from(crypto.getRandomValues(new Uint8Array(32)))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
      yield* auth.updateOAuthState(mcpName, oauthState)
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

      const headers = yield* getMcpServerHeaders(mcpName, mcpConfig)
      const transport = new StreamableHTTPClientTransport(url, {
        authProvider,
        requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      })
      const directory = yield* InstanceState.directory

      return yield* Effect.tryPromise({
        try: () => {
          const client = createClient(
            directory,
            (params, signal, requestID) => elicit(mcpName, params, signal, requestID),
            (elicitationID) => completeElicitation(mcpName, elicitationID),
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

        const s = yield* InstanceState.get(state)
        yield* auth.clearOAuthState(mcpName)
        return yield* storeClient(s, mcpName, client, listed, client.getInstructions()?.trim(), mcpConfig.timeout)
      }

      const callbackPromise = McpOAuthCallback.waitForCallback(result.oauthState, mcpName)
      onAuthorization?.(result.authorizationUrl)

      yield* browser.open(result.authorizationUrl).pipe(
        Effect.catch(() => {
          return events.publish(BrowserOpenFailed, { mcpName, url: result.authorizationUrl }).pipe(Effect.ignore)
        }),
      )

      const code = yield* Effect.promise(() => callbackPromise)

      const storedState = yield* auth.getOAuthState(mcpName)
      if (storedState !== result.oauthState) {
        yield* auth.clearOAuthState(mcpName)
        throw new Error("OAuth state mismatch - potential CSRF attack")
      }
      yield* auth.clearOAuthState(mcpName)
      return yield* finishAuth(mcpName, code)
    })

    const finishAuth = Effect.fn("MCP.finishAuth")(function* (mcpName: string, authorizationCode: string) {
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

      yield* Effect.promise(() => pending.provider?.commit() ?? Promise.resolve())
      yield* auth.clearCodeVerifier(mcpName)
      pendingOAuthTransports.delete(mcpName)

      const mcpConfig = yield* requireMcpConfig(mcpName)

      return yield* createAndStore(mcpName, { ...mcpConfig, enabled: true })
    })

    const removeAuth = Effect.fn("MCP.removeAuth")(function* (mcpName: string) {
      yield* auth.remove(mcpName)
      McpOAuthCallback.cancelPending(mcpName)
      pendingOAuthTransports.delete(mcpName)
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
        ? (yield* InstanceState.get(state)).config[mcpName]
        : undefined
      const mcpConfig = runtimeConfig ?? (yield* cfgSvc.get()).mcp?.[mcpName]
      if (!mcpConfig || !isMcpConfigured(mcpConfig) || mcpConfig.type !== "remote") return "not_authenticated"
      const entry = yield* auth.getForUrl(mcpName, mcpConfig.url)
      if (!entry?.tokens) return "not_authenticated"
      if (entry.tokens.expiresAt && entry.tokens.expiresAt < Date.now() / 1000) return "expired"
      return "authenticated"
    })

    return Service.of({
      status,
      clients,
      instructions,
      tools,
      callTool,
      setElicitationContext,
      clearElicitationContext,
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
  deps: [CrossSpawnSpawner.node, McpAuth.node, EventV2Bridge.node, Config.node, McpBrowser.node, Question.node],
})

export * as MCP from "."
