import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { asc, eq } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi"
import { HttpServerRequest } from "effect/unstable/http"
import { Database } from "@stodex-ai/core/database/database"
import { KeyedMutex } from "@stodex-ai/core/effect/keyed-mutex"
import { Global } from "@stodex-ai/core/global"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { SessionMessageTable, SessionTable } from "@stodex-ai/core/session/sql"
import { fromRow } from "@stodex-ai/core/session/info"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { SessionMessageCompat } from "@/session/message-compat"
import { InstanceState } from "@/effect/instance-state"
import { InstanceHttpApi } from "../runtime-api"
import { InvalidRequestError } from "../errors"

const queries = KeyedMutex.makeUnsafe<string>()

export const webInsightsHandlers = HttpApiBuilder.group(InstanceHttpApi, "webInsights", (handlers) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const native = yield* SessionV2.Service
    const database = yield* Database.Service
    const global = yield* Global.Service
    const reportDirectory = (sessionID: string) =>
      path.join(global.config, "usage-data", "web-reports", createHash("sha256").update(sessionID).digest("hex"))
    const requireSession = Effect.fn("WebInsights.requireSession")(function* (sessionID: SessionID) {
      const instance = yield* InstanceState.context
      const session = yield* sessions.get(sessionID).pipe(Effect.mapError(() => new HttpApiError.NotFound({})))
      // Workspace routing adopts the session's directory before invoking this
      // handler. Validate the original explicit selection, not that adopted scope.
      const request = yield* HttpServerRequest.HttpServerRequest
      const query = new URL(request.url, "http://localhost").searchParams.get("directory")
      const header = request.headers["x-stodex-directory"]
      const directory =
        query ||
        (header
          ? yield* Effect.try({ try: () => decodeURIComponent(header), catch: () => header }).pipe(
              Effect.orElseSucceed(() => header),
            )
          : instance.directory)
      const normalized = (directory: string) =>
        process.platform === "win32" ? path.resolve(directory).toLowerCase() : path.resolve(directory)
      if (normalized(session.directory) !== normalized(directory))
        return yield* new InvalidRequestError({ message: "Session does not belong to the selected working directory" })
      return session
    })

    const generate = Effect.fn("WebInsights.generate")(function* (ctx: { params: { sessionID: SessionID } }) {
      const target = yield* requireSession(ctx.params.sessionID)
      // Resolve the requested session before analysis. Never select a default server/session or model.
      yield* native.get(SessionV2.ID.make(target.id)).pipe(Effect.mapError(() => new HttpApiError.NotFound({})))
      const all = yield* sessions.listGlobal({ roots: true, archived: true, limit: 2_147_483_647 })
      const id = randomUUID()
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const { generateInsightsUsageReport } = await import("@stodex-ai/core/session/insights")
          await mkdir(reportDirectory(target.id), { recursive: true })
          const report = await generateInsightsUsageReport({
            sessions: all,
            dataDirectory: path.join(global.config, "usage-data"),
            reportPath: path.join(reportDirectory(target.id), `${id}.html`),
            query: (question, maxOutputTokens) =>
              Effect.runPromise(
                // Serialize only this target, including concurrent reports, so
                // cold side questions cannot race shared context initialization.
                queries.withLock(target.id)(
                  native.sideQuestion({ sessionID: SessionV2.ID.make(target.id), question, maxOutputTokens }),
                ),
                { signal },
              ),
            loadMessages: (session) =>
              Effect.runPromise(
                Effect.gen(function* () {
                  const legacy = yield* sessions.messages({ sessionID: SessionID.make(session.id) })
                  const current = yield* database.db
                    .select()
                    .from(SessionTable)
                    .where(eq(SessionTable.id, SessionV2.ID.make(session.id)))
                    .get()
                    .pipe(Effect.orDie)
                  if (!current) return legacy.map((message) => Schema.encodeSync(SessionV1.WithParts)(message))
                  const rows = yield* database.db
                    .select()
                    .from(SessionMessageTable)
                    .where(eq(SessionMessageTable.session_id, SessionV2.ID.make(session.id)))
                    .orderBy(asc(SessionMessageTable.seq))
                    .all()
                    .pipe(Effect.orDie)
                  const projected = yield* Effect.forEach(rows, (row) =>
                    Schema.decodeUnknownEffect(SessionMessage.Message)({ ...row.data, id: row.id, type: row.type }),
                  )
                  const ids = new Set(projected.map((message) => String(message.id)))
                  return [
                    ...legacy.filter((message) => !ids.has(message.info.id)),
                    ...SessionMessageCompat.messages(projected, fromRow(current), { display: true }),
                  ]
                    .sort((a, b) => a.info.time.created - b.info.time.created)
                    .map((message) => Schema.encodeSync(SessionV1.WithParts)(message))
                }),
                { signal },
              ),
          })
          signal.throwIfAborted()
          return { id, sessionID: target.id, html: await readFile(report.htmlPath, "utf8") }
        },
        catch: (error) => new InvalidRequestError({ message: error instanceof Error ? error.message : String(error) }),
      })
    })

    const report = Effect.fn("WebInsights.report")(function* (ctx: {
      params: { sessionID: SessionID; reportID: string }
    }) {
      yield* requireSession(ctx.params.sessionID)
      const html = yield* Effect.tryPromise({
        try: () => readFile(path.join(reportDirectory(ctx.params.sessionID), `${ctx.params.reportID}.html`), "utf8"),
        catch: () => new HttpApiError.NotFound({}),
      })
      return { id: ctx.params.reportID, sessionID: ctx.params.sessionID, html }
    })
    return handlers.handle("generate", generate).handle("report", report)
  }),
)
