export * as SessionStore from "./store"

import { eq } from "drizzle-orm"
import { EffortValue, Message, QuerySource, SystemPart, ThinkingConfig, ToolDefinition } from "@stodex-ai/llm"
import { Context, Effect, Layer, Schema } from "effect"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { SessionHistory } from "./history"
import { RevertHistory } from "./revert-history"
import { ContextSnapshotDecodeError, MessageDecodeError } from "./error"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { SessionMessageTable, SessionTable } from "./sql"
import { fromRow } from "./info"
import type { PermissionV2 } from "../permission"
import { PermissionModeRules } from "@stodex-ai/schema/permission-mode"

export interface Interface {
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<SessionSchema.Info | undefined>
  readonly permissions: (sessionID: SessionSchema.ID) => Effect.Effect<PermissionV2.Ruleset>
  readonly setPermissions?: (sessionID: SessionSchema.ID, permissions: PermissionV2.Ruleset) => Effect.Effect<void>
  readonly context: (sessionID: SessionSchema.ID) => Effect.Effect<SessionMessage.Message[], MessageDecodeError>
  readonly awaitingToolResults?: (sessionID: SessionSchema.ID) => Effect.Effect<boolean, MessageDecodeError>
  readonly runnerContext: (
    sessionID: SessionSchema.ID,
    baselineSeq: number,
  ) => Effect.Effect<SessionMessage.Message[], MessageDecodeError>
  readonly message: (
    messageID: SessionMessage.ID,
  ) => Effect.Effect<{ readonly sessionID: SessionSchema.ID; readonly message: SessionMessage.Message } | undefined>
  readonly forkTranscript: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<ForkTranscript | undefined, ContextSnapshotDecodeError>
}

export const ForkTranscript = Schema.Struct({
  /** Older transcripts and internal forks retain inherited context. */
  contextMode: Schema.Literals(["fresh", "fork"]).pipe(Schema.optional),
  messages: Schema.Array(Message),
  systemPrompt: Schema.Array(SystemPart),
  userContext: Schema.Record(Schema.String, Schema.String),
  systemContext: Schema.Record(Schema.String, Schema.String),
  additionalDirectoryContext: Schema.Struct({
    additionalDirectories: Schema.Array(Schema.String),
    additionalDirectoryInstructions: Schema.Boolean,
  }).pipe(Schema.optional),
  agent: Schema.String,
  promptCacheKey: Schema.String,
  querySource: QuerySource,
  useExactTools: Schema.optional(Schema.Boolean),
  toolNames: Schema.Array(Schema.String).pipe(Schema.optional),
  toolDefinitions: Schema.Array(ToolDefinition).pipe(Schema.optional),
  background: Schema.Boolean.pipe(Schema.optional),
  runtimeOptions: Schema.optional(
    Schema.Struct({
      thinking: Schema.optional(ThinkingConfig),
      effort: Schema.optional(EffortValue),
    }),
  ),
  contentReplacementState: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        seenIds: Schema.Array(Schema.String),
        replacements: Schema.Array(Schema.Struct({ toolUseID: Schema.String, replacement: Schema.String })),
      }),
    ),
  ),
  contentReplacements: Schema.Array(
    Schema.Struct({
      toolUseID: Schema.String,
      replacement: Schema.String,
    }),
  ),
}).annotate({ identifier: "Session.ForkTranscript" })
export type ForkTranscript = typeof ForkTranscript.Type

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/SessionStore") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const decodeMessage = Schema.decodeUnknownEffect(SessionMessage.Message)
    const decodeForkTranscript = Schema.decodeUnknownOption(
      ForkTranscript as unknown as Schema.Decoder<ForkTranscript, never>,
    )

    return Service.of({
      get: Effect.fn("SessionStore.get")(function* (sessionID) {
        const row = yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get().pipe(Effect.orDie)
        return row ? fromRow({ ...row, revert: yield* RevertHistory.project(db, sessionID, row.revert) }) : undefined
      }),
      permissions: Effect.fn("SessionStore.permissions")(function* (sessionID) {
        const row = yield* db
          .select({ permission: SessionTable.permission, metadata: SessionTable.metadata })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie)
        const rules = (row?.permission ?? []).map((rule) => ({
          action: rule.permission,
          resource: rule.pattern,
          effect: rule.action,
          ...(rule.origin ? { origin: rule.origin } : {}),
        }))
        return row?.metadata?.permissionMode === "auto" &&
          row.metadata.staticWorkflow === undefined &&
          row.metadata.dynamicWorkflow === undefined
          ? PermissionModeRules.restoreAutoOrigins(rules)
          : rules
      }),
      setPermissions: Effect.fn("SessionStore.setPermissions")(function* (sessionID, permissions) {
        yield* db
          .update(SessionTable)
          .set({
            permission: permissions.map((rule) => ({
              permission: rule.action,
              pattern: rule.resource,
              action: rule.effect,
              ...(rule.origin ? { origin: rule.origin } : {}),
            })),
          })
          .where(eq(SessionTable.id, sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
      context: Effect.fn("SessionStore.context")(function* (sessionID) {
        return yield* SessionHistory.load(db, sessionID)
      }),
      awaitingToolResults: (sessionID) => SessionHistory.awaitingToolResults(db, sessionID),
      runnerContext: Effect.fn("SessionStore.runnerContext")(function* (sessionID, baselineSeq) {
        return yield* SessionHistory.loadForRunner(db, sessionID, baselineSeq)
      }),
      message: Effect.fn("SessionStore.message")(function* (messageID) {
        const row = yield* db
          .select()
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.id, messageID))
          .get()
          .pipe(Effect.orDie)
        return row
          ? {
              sessionID: SessionSchema.ID.make(row.session_id),
              message: yield* decodeMessage({ ...row.data, id: row.id, type: row.type }).pipe(Effect.orDie),
            }
          : undefined
      }),
      forkTranscript: Effect.fn("SessionStore.forkTranscript")(function* (sessionID) {
        const row = yield* db
          .select({ metadata: SessionTable.metadata })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie)
        const encoded = row?.metadata?.forkTranscript
        if (encoded === undefined) return
        const transcript = decodeForkTranscript(encoded).valueOrUndefined
        if (!transcript)
          return yield* new ContextSnapshotDecodeError({
            sessionID,
            details: "Fork transcript: invalid durable data",
          })
        return transcript
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
