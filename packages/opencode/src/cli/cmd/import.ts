import type { Session as SDKSession, Message, Part } from "@opencode-ai/sdk/v2"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Session } from "@/session/session"
import { CliError, effectCmd } from "../effect-cmd"
import { Database } from "@opencode-ai/core/database/database"
import { SessionTable, MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { InstanceRef } from "@/effect/instance-ref"
import { ShareNext } from "@/share/share-next"
import { EOL } from "os"
import path from "path"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Effect, Option, Schema } from "effect"
import { eq } from "drizzle-orm"
import type { InstanceContext } from "@/project/instance-context"

const decodeMessageInfo = Schema.decodeUnknownSync(SessionV1.Info)
const decodePart = Schema.decodeUnknownSync(SessionV1.Part)
const decodeShareData = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("session"), data: Session.Info }),
      Schema.Struct({ type: Schema.Literal("message"), data: SessionV1.Info }),
      Schema.Struct({ type: Schema.Literal("part"), data: SessionV1.Part }),
      Schema.Struct({ type: Schema.Literal("session_diff"), data: Schema.Unknown }),
      Schema.Struct({ type: Schema.Literal("model"), data: Schema.Unknown }),
    ]),
  ),
)

/** Discriminated union returned by the ShareNext API (GET /api/shares/:id/data) */
export type ShareData =
  | { type: "session"; data: SDKSession }
  | { type: "message"; data: Message }
  | { type: "part"; data: Part }
  | { type: "session_diff"; data: unknown }
  | { type: "model"; data: unknown }

/** Extract share ID from a share URL like https://opncd.ai/share/abc123 */
export function parseShareUrl(url: string): string | null {
  const match = url.match(/^https?:\/\/[^/]+\/share\/([a-zA-Z0-9_-]+)$/)
  return match ? match[1] : null
}

export function shouldAttachShareAuthHeaders(shareUrl: string, accountBaseUrl: string): boolean {
  try {
    return new URL(shareUrl).origin === new URL(accountBaseUrl).origin
  } catch {
    return false
  }
}

/**
 * Transform ShareNext API response (flat array) into the nested structure for local file storage.
 *
 * The API returns a flat array: [session, message, message, part, part, ...]
 * Local storage expects: { info: session, messages: [{ info: message, parts: [part, ...] }, ...] }
 *
 * This groups parts by their messageID to reconstruct the hierarchy before writing to disk.
 */
export function transformShareData(input: unknown): {
  info: SDKSession
  messages: Array<{ info: Message; parts: Part[] }>
} | null {
  const decoded = decodeShareData(input)
  if (Option.isNone(decoded)) return null
  const shareData = decoded.value as readonly ShareData[]
  const sessions = shareData.filter((item) => item.type === "session")
  if (sessions.length !== 1) return null
  const sessionItem = sessions[0]!

  const messageMap = new Map<string, Message>()
  const partMap = new Map<string, Part[]>()
  const partIDs = new Set<string>()

  for (const item of shareData) {
    if (item.type === "message") {
      if (item.data.sessionID !== sessionItem.data.id || messageMap.has(item.data.id)) return null
      messageMap.set(item.data.id, item.data)
    }
    if (item.type === "part") {
      if (item.data.sessionID !== sessionItem.data.id || partIDs.has(item.data.id)) return null
      partIDs.add(item.data.id)
      if (!partMap.has(item.data.messageID)) {
        partMap.set(item.data.messageID, [])
      }
      partMap.get(item.data.messageID)!.push(item.data)
    }
  }

  if (messageMap.size === 0) return null
  if ([...partMap.keys()].some((id) => !messageMap.has(id))) return null

  return {
    info: sessionItem.data,
    messages: Array.from(messageMap.values()).map((msg) => ({
      info: msg,
      parts: partMap.get(msg.id) ?? [],
    })),
  }
}

type ExportData = { info: SDKSession; messages: Array<{ info: Message; parts: Part[] }> }

export const ImportCommand = effectCmd({
  command: "import <file>",
  describe: "import session data from JSON file or URL",
  builder: (yargs) =>
    yargs.positional("file", {
      describe: "path to JSON file or share URL",
      type: "string",
      demandOption: true,
    }),
  handler: Effect.fn("Cli.import")(function* (args) {
    const ctx = yield* InstanceRef
    if (!ctx) return yield* Effect.die("InstanceRef not provided")
    return yield* runImport(args.file, ctx)
  }),
})

const runImport = Effect.fn("Cli.import.body")(function* (file: string, ctx: InstanceContext) {
  const share = yield* ShareNext.Service
  const fs = yield* FSUtil.Service
  const { db } = yield* Database.Service

  let exportData: ExportData | undefined

  const isUrl = file.startsWith("http://") || file.startsWith("https://")

  if (isUrl) {
    const slug = parseShareUrl(file)
    if (!slug) {
      const baseUrl = yield* Effect.orDie(share.url())
      return yield* new CliError({ message: `Invalid URL format. Expected: ${baseUrl}/share/<slug>` })
    }

    const baseUrl = new URL(file).origin
    const req = yield* Effect.orDie(share.request())
    const headers = shouldAttachShareAuthHeaders(file, req.baseUrl) ? req.headers : {}

    const dataPath = req.api.data(slug)
    const shareData = yield* Effect.acquireUseRelease(
      Effect.sync(() => new AbortController()),
      (controller) =>
        Effect.gen(function* () {
          const tryFetch = (url: string) =>
            Effect.tryPromise({
              try: () => fetch(url, { headers, signal: controller.signal }),
              catch: (error) =>
                new CliError({
                  message: `Failed to fetch share data: ${error instanceof Error ? error.message : String(error)}`,
                }),
            })
          let response = yield* tryFetch(`${baseUrl}${dataPath}`)
          if (!response.ok && dataPath !== `/api/share/${slug}/data`) {
            yield* Effect.promise(async () => {
              await response.body?.cancel()
            })
            response = yield* tryFetch(`${baseUrl}/api/share/${slug}/data`)
          }
          if (!response.ok)
            return yield* new CliError({
              message: `Failed to fetch share data: ${response.status} ${response.statusText}`,
            })
          return yield* Effect.tryPromise({
            try: () => response.json() as Promise<unknown>,
            catch: () => new CliError({ message: "Share data was not valid JSON" }),
          })
        }).pipe(
          Effect.timeoutOrElse({
            duration: "30 seconds",
            orElse: () => Effect.fail(new CliError({ message: "Timed out fetching share data after 30 seconds" })),
          }),
        ),
      (controller) => Effect.sync(() => controller.abort()),
    )
    const transformed = transformShareData(shareData)

    if (!transformed) {
      return yield* new CliError({ message: `Share data is invalid or empty: ${slug}` })
    }

    exportData = transformed
  } else {
    exportData = (yield* fs
      .readJson(file)
      .pipe(
        Effect.mapError(
          (error) => new CliError({ message: `Failed to read session data from ${file}: ${error.message}` }),
        ),
      )) as NonNullable<typeof exportData> | undefined
  }

  if (!exportData) {
    return yield* new CliError({ message: "Failed to read session data" })
  }

  const info = Schema.decodeUnknownSync(Session.Info)({
    ...exportData.info,
    projectID: ctx.project.id,
    directory: ctx.directory,
    path: path.relative(path.resolve(ctx.worktree), ctx.directory).replaceAll("\\", "/"),
  }) as Session.Info
  const row = Session.toRow(info)
  const messages = exportData.messages
  yield* db
    .transaction((tx) =>
      Effect.gen(function* () {
        yield* tx
          .insert(SessionTable)
          .values(row)
          .onConflictDoUpdate({
            target: SessionTable.id,
            set: { project_id: row.project_id, directory: row.directory, path: row.path },
          })
          .run()

        for (const msg of messages) {
          const msgInfo = decodeMessageInfo(msg.info) as SessionV1.Info
          if (msgInfo.sessionID !== info.id)
            return yield* new CliError({ message: "Message belongs to a different imported session" })
          const { id, sessionID: _, ...msgData } = msgInfo
          const existingMessage = yield* tx
            .select({ sessionID: MessageTable.session_id })
            .from(MessageTable)
            .where(eq(MessageTable.id, id))
            .get()
          if (existingMessage && existingMessage.sessionID !== row.id)
            return yield* new CliError({ message: "Message ID already belongs to another session" })
          yield* tx
            .insert(MessageTable)
            .values({
              id,
              session_id: row.id,
              time_created: msgInfo.time.created,
              data: msgData as never,
            })
            .onConflictDoNothing()
            .run()

          for (const part of msg.parts) {
            const partInfo = decodePart(part) as SessionV1.Part
            if (partInfo.sessionID !== info.id || partInfo.messageID !== id)
              return yield* new CliError({ message: "Part belongs to a different imported message or session" })
            const { id: partId, sessionID: _s, messageID, ...partData } = partInfo
            const existingPart = yield* tx
              .select({ sessionID: PartTable.session_id, messageID: PartTable.message_id })
              .from(PartTable)
              .where(eq(PartTable.id, partId))
              .get()
            if (existingPart && (existingPart.sessionID !== row.id || existingPart.messageID !== messageID))
              return yield* new CliError({ message: "Part ID already belongs to another message or session" })
            yield* tx
              .insert(PartTable)
              .values({
                id: partId,
                message_id: messageID,
                session_id: row.id,
                data: partData,
              })
              .onConflictDoNothing()
              .run()
          }
        }
      }),
    )
    .pipe(Effect.orDie)

  process.stdout.write(`Imported session: ${exportData.info.id}`)
  process.stdout.write(EOL)
})
