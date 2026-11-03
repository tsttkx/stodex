import { MCP } from "@/mcp"
import { Config } from "@/config/config"
import { Effect, Schema } from "effect"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../runtime-api"
import { McpServerNotFoundError } from "../errors"
import {
  AddPayload,
  AuthCallbackPayload,
  McpToolCallError,
  McpToolNotFoundError,
  SessionPayload,
  StatusMap,
  ToolCallPayload,
  UnsupportedOAuthError,
} from "../groups/mcp"
import type { SessionID } from "@/session/schema"

export const mcpHandlers = HttpApiBuilder.group(InstanceHttpApi, "mcp", (handlers) =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    const config = yield* Config.Service

    const status = Effect.fn("McpHttpApi.status")(function* () {
      return yield* mcp.status()
    })

    const add = Effect.fn("McpHttpApi.add")(function* (ctx: { payload: typeof AddPayload.Type }) {
      const result = (yield* mcp.add(ctx.payload.name, ctx.payload.config)).status
      return yield* Schema.decodeUnknownEffect(StatusMap)(
        "status" in result ? { [ctx.payload.name]: result } : result,
      ).pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
    })

    const sessionConfigure = Effect.fn("McpHttpApi.sessionConfigure")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SessionPayload.Type
    }) {
      return yield* mcp.configureSession(ctx.params.sessionID, ctx.payload.servers, ctx.payload.strict)
    })

    const sessionRelease = Effect.fn("McpHttpApi.sessionRelease")(function* (ctx: {
      params: { sessionID: SessionID }
    }) {
      yield* mcp.releaseSession(ctx.params.sessionID)
      return true
    })

    const sessionToolCall = Effect.fn("McpHttpApi.sessionToolCall")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ToolCallPayload.Type
    }) {
      return yield* mcp.callTool(ctx.params.sessionID, ctx.payload.name, ctx.payload.input).pipe(
        Effect.mapError((error) =>
          error instanceof MCP.ToolNotFoundError
            ? new McpToolNotFoundError({ name: error.name, available: [...error.available] })
            : new McpToolCallError({ error: error.message }),
        ),
      )
    })

    const authStart = Effect.fn("McpHttpApi.authStart")(function* (ctx: { params: { name: string } }) {
      return yield* Effect.gen(function* () {
        if (!(yield* mcp.supportsOAuth(ctx.params.name))) {
          return yield* new UnsupportedOAuthError({ error: `MCP server ${ctx.params.name} does not support OAuth` })
        }
        return yield* mcp.startAuth(ctx.params.name)
      }).pipe(
        Effect.catchTag("MCP.NotFoundError", (error) =>
          Effect.fail(new McpServerNotFoundError({ name: error.name, message: `MCP server not found: ${error.name}` })),
        ),
      )
    })

    const authCallback = Effect.fn("McpHttpApi.authCallback")(function* (ctx: {
      params: { name: string }
      payload: typeof AuthCallbackPayload.Type
    }) {
      return yield* mcp
        .finishAuth(ctx.params.name, ctx.payload.code)
        .pipe(
          Effect.catchTag("MCP.NotFoundError", (error) =>
            Effect.fail(
              new McpServerNotFoundError({ name: error.name, message: `MCP server not found: ${error.name}` }),
            ),
          ),
        )
    })

    const authAuthenticate = Effect.fn("McpHttpApi.authAuthenticate")(function* (ctx: { params: { name: string } }) {
      return yield* Effect.gen(function* () {
        if (!(yield* mcp.supportsOAuth(ctx.params.name))) {
          return yield* new UnsupportedOAuthError({ error: `MCP server ${ctx.params.name} does not support OAuth` })
        }
        return yield* mcp.authenticate(ctx.params.name)
      }).pipe(
        Effect.catchTag("MCP.NotFoundError", (error) =>
          Effect.fail(new McpServerNotFoundError({ name: error.name, message: `MCP server not found: ${error.name}` })),
        ),
      )
    })

    const authRemove = Effect.fn("McpHttpApi.authRemove")(function* (ctx: { params: { name: string } }) {
      const status = yield* mcp.status()
      if (!(ctx.params.name in status))
        return yield* new McpServerNotFoundError({
          name: ctx.params.name,
          message: `MCP server not found: ${ctx.params.name}`,
        })
      yield* mcp.removeAuth(ctx.params.name)
      return { success: true as const }
    })

    const connect = Effect.fn("McpHttpApi.connect")(function* (ctx: { params: { name: string } }) {
      yield* mcp
        .connect(ctx.params.name)
        .pipe(
          Effect.catchTag("MCP.NotFoundError", (error) =>
            Effect.fail(
              new McpServerNotFoundError({ name: error.name, message: `MCP server not found: ${error.name}` }),
            ),
          ),
        )
      return true
    })

    const disconnect = Effect.fn("McpHttpApi.disconnect")(function* (ctx: { params: { name: string } }) {
      yield* mcp
        .disconnect(ctx.params.name)
        .pipe(
          Effect.catchTag("MCP.NotFoundError", (error) =>
            Effect.fail(
              new McpServerNotFoundError({ name: error.name, message: `MCP server not found: ${error.name}` }),
            ),
          ),
        )
      return true
    })

    return handlers
      .handle("project", () => Effect.gen(function* () {
        const project = yield* mcp.project()
        // The TUI requests project metadata at startup. Approved connections warm
        // in the background; approvals never wait for another server's timeout.
        yield* mcp.status().pipe(
          Effect.catchCause((cause) => Effect.logWarning("MCP startup failed", { cause })),
          Effect.forkDetach,
        )
        return project
      }))
      .handle("approveProject", (ctx) => mcp.approveProject(ctx.payload.name, ctx.payload.choice).pipe(
        Effect.as(true),
        Effect.catchTag("MCP.NotFoundError", (error) => Effect.fail(new McpServerNotFoundError({
          name: error.name, message: `MCP server not found: ${error.name}`,
        }))),
      ))
      .handle("inspect", () => mcp.inspect())
      .handle("setEnabled", (ctx) => mcp.setEnabled(ctx.params.name, ctx.payload.enabled).pipe(
        // Refresh configuration readers without disposing active sessions or other MCP clients.
        Effect.andThen(config.invalidate("project")),
        Effect.as(true),
        Effect.catchTag("MCP.NotFoundError", (error) => Effect.fail(new McpServerNotFoundError({
          name: error.name, message: `MCP server not found: ${error.name}`,
        }))),
      ))
      .handle("status", status)
      .handle("add", add)
      .handle("sessionConfigure", sessionConfigure)
      .handle("sessionRelease", sessionRelease)
      .handle("sessionToolCall", sessionToolCall)
      .handle("authStart", authStart)
      .handle("authCallback", authCallback)
      .handle("authAuthenticate", authAuthenticate)
      .handle("authRemove", authRemove)
      .handle("connect", connect)
      .handle("disconnect", disconnect)
  }),
)
