import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { PermissionV1 } from "@stodex-ai/core/v1/permission"
import { Slug } from "@stodex-ai/core/util/slug"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { State } from "@stodex-ai/schema/revert"
import { serviceUse } from "@stodex-ai/core/effect/service-use"
import path from "path"
import { BackgroundJob } from "@/background/job"
import { Decimal } from "decimal.js"
import type { ProviderMetadata, Usage } from "@stodex-ai/llm"
import { InstallationVersion } from "@stodex-ai/core/installation/version"
import { Database } from "@stodex-ai/core/database/database"
import { EventV2Bridge } from "@/event-v2-bridge"
import { EventV2 } from "@stodex-ai/core/event"
import { Location } from "@stodex-ai/core/location"
import { SessionShareDeleteTable, SessionShareTable } from "@stodex-ai/core/share/sql"
import { SessionV2 } from "@stodex-ai/core/session"
import { RevertHistory } from "@stodex-ai/core/session/revert-history"
import * as SessionExecutionLocal from "@stodex-ai/core/session/execution/local"
import { LocationServiceMap, locationServiceMapLayer } from "@stodex-ai/core/location-services"
import { Hook } from "@stodex-ai/core/hook"
import { AbsolutePath } from "@stodex-ai/core/schema"

import { NotFoundError } from "@/storage/storage"
import { eq } from "drizzle-orm"
import { getTableColumns } from "drizzle-orm"
import { and } from "drizzle-orm"
import { gte } from "drizzle-orm"
import { isNull } from "drizzle-orm"
import { isNotNull } from "drizzle-orm"
import { desc } from "drizzle-orm"
import { like } from "drizzle-orm"
import { sql } from "drizzle-orm"
import { inArray } from "drizzle-orm"
import { lt } from "drizzle-orm"
import { or } from "drizzle-orm"
import type { SQL } from "drizzle-orm"
import {
  MessageTable,
  PartTable,
  SessionInputTable,
  SessionMessageTable,
  SessionTable,
} from "@stodex-ai/core/session/sql"
import { ProjectTable } from "@stodex-ai/core/project/sql"
import { MessageV2 } from "./message-v2"
import type { InstanceContext } from "../project/instance-context"
import { InstanceState } from "@/effect/instance-state"
import { Snapshot } from "@/snapshot"
import { ProjectV2 } from "@stodex-ai/core/project"
import { WorkspaceV2 } from "@stodex-ai/core/workspace"
import { SessionID, MessageID, PartID } from "./schema"

import type { Provider } from "@/provider/provider"
import { SessionPlan } from "@stodex-ai/core/session/plan"
import { Cause, Effect, Layer, Option, Context, Schema, Types } from "effect"
import { NonNegativeInt, optional } from "@stodex-ai/core/schema"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import { SessionMessage } from "@stodex-ai/schema/session-message"
import { isDefaultSessionTitle, taskTitle } from "@stodex-ai/core/util/session-title"

const parentTitlePrefix = "New session - "
const childTitlePrefix = "Child session - "

export function isDefaultTitle(title: string) {
  return new RegExp(
    `^(${parentTitlePrefix}|${childTitlePrefix})\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`,
  ).test(title)
}

type SessionRow = typeof SessionTable.$inferSelect

export function fromRow(row: SessionRow): Info {
  const summary =
    row.summary_additions !== null || row.summary_deletions !== null || row.summary_files !== null
      ? {
          additions: row.summary_additions ?? 0,
          deletions: row.summary_deletions ?? 0,
          files: row.summary_files ?? 0,
          diffs: row.summary_diffs ?? undefined,
        }
      : undefined
  const share = row.share_url ? { url: row.share_url } : undefined
  const revert = row.revert
    ? {
        ...row.revert,
        messageIDs: row.revert.messageIDs ? [...row.revert.messageIDs] : undefined,
        partIDs: row.revert.partIDs ? [...row.revert.partIDs] : undefined,
        restorePaths: row.revert.restorePaths ? [...row.revert.restorePaths] : undefined,
        files: row.revert.files?.map((file) => ({ ...file })),
        messageID: MessageID.make(row.revert.messageID),
        partID: row.revert.partID ? PartID.make(row.revert.partID) : undefined,
        snapshot: row.revert.snapshot,
        diff: row.revert.diff,
      }
    : undefined
  return {
    id: row.id,
    slug: row.slug,
    projectID: row.project_id,
    workspaceID: row.workspace_id ?? undefined,
    directory: row.directory,
    path: row.path ?? undefined,
    parentID: row.parent_id ?? undefined,
    title: row.title,
    agent: row.agent ?? undefined,
    model: row.model
      ? {
          id: ModelV2.ID.make(row.model.id),
          providerID: ProviderV2.ID.make(row.model.providerID),
          variant: row.model.variant,
        }
      : undefined,
    version: row.version,
    summary,
    cost: row.cost,
    tokens: {
      input: row.tokens_input,
      output: row.tokens_output,
      reasoning: row.tokens_reasoning,
      cache: {
        read: row.tokens_cache_read,
        write: row.tokens_cache_write,
      },
    },
    share,
    metadata: row.metadata ?? undefined,
    revert,
    permission: row.permission ? [...row.permission] : undefined,
    time: {
      created: row.time_created,
      updated: row.time_updated,
      compacting: row.time_compacting ?? undefined,
      archived: row.time_archived ?? undefined,
    },
  }
}

export function toRow(info: Info) {
  return {
    id: info.id,
    project_id: info.projectID,
    workspace_id: info.workspaceID,
    parent_id: info.parentID,
    slug: info.slug,
    directory: info.directory,
    path: info.path,
    title: info.title,
    agent: info.agent,
    model: info.model,
    version: info.version,
    share_url: info.share?.url,
    summary_additions: info.summary?.additions,
    summary_deletions: info.summary?.deletions,
    summary_files: info.summary?.files,
    summary_diffs: info.summary?.diffs,
    metadata: info.metadata,
    cost: info.cost ?? 0,
    tokens_input: (info.tokens ?? EmptyTokens).input,
    tokens_output: (info.tokens ?? EmptyTokens).output,
    tokens_reasoning: (info.tokens ?? EmptyTokens).reasoning,
    tokens_cache_read: (info.tokens ?? EmptyTokens).cache.read,
    tokens_cache_write: (info.tokens ?? EmptyTokens).cache.write,
    revert: info.revert
      ? {
          ...info.revert,
          messageID: SessionMessage.ID.make(info.revert.messageID),
          partID: info.revert.partID,
          snapshot: info.revert.snapshot,
          diff: info.revert.diff,
        }
      : null,
    permission: info.permission,
    time_created: info.time.created,
    time_updated: info.time.updated,
    time_compacting: info.time.compacting,
    time_archived: info.time.archived,
  }
}

function getForkedTitle(title: string): string {
  const match = title.match(/^(.+) \(fork #(\d+)\)$/)
  if (match) {
    const base = match[1]
    const num = parseInt(match[2], 10)
    return `${base} (fork #${num + 1})`
  }
  return `${title} (fork #1)`
}

function sessionPath(worktree: string, cwd: string) {
  return path.relative(path.resolve(worktree), cwd).replaceAll("\\", "/")
}

const Summary = Schema.Struct({
  additions: Schema.Finite,
  deletions: Schema.Finite,
  files: Schema.Finite,
  diffs: optional(Schema.Array(Snapshot.FileDiff)),
})

const Tokens = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  reasoning: Schema.Finite,
  cache: Schema.Struct({
    read: Schema.Finite,
    write: Schema.Finite,
  }),
})

const EmptyTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

const Share = Schema.Struct({
  url: Schema.String,
})

// Legacy HTTP accepted negative values here. Keep archive timestamps permissive
// while excluding non-finite values that cannot round-trip through JSON.
export const ArchivedTimestamp = Schema.Finite

const Time = Schema.Struct({
  created: NonNegativeInt,
  updated: NonNegativeInt,
  compacting: optional(NonNegativeInt),
  archived: optional(ArchivedTimestamp),
})

const Revert = Schema.Struct({
  ...State.fields,
  messageID: MessageID,
  partID: optional(PartID),
  snapshot: optional(Schema.String),
  diff: optional(Schema.String),
})

const Model = Schema.Struct({
  id: ModelV2.ID,
  providerID: ProviderV2.ID,
  variant: optional(Schema.String),
})

export const Metadata = Schema.Record(Schema.String, Schema.Any)

export const Info = Schema.Struct({
  id: SessionID,
  slug: Schema.String,
  projectID: ProjectV2.ID,
  workspaceID: optional(WorkspaceV2.ID),
  directory: Schema.String,
  path: optional(Schema.String),
  parentID: optional(SessionID),
  summary: optional(Summary),
  cost: optional(Schema.Finite),
  tokens: optional(Tokens),
  share: optional(Share),
  title: Schema.String,
  agent: optional(Schema.String),
  model: optional(Model),
  version: Schema.String,
  metadata: optional(Metadata),
  time: Time,
  permission: optional(PermissionV1.Ruleset),
  revert: optional(Revert),
}).annotate({ identifier: "Session" })
export type Info = Types.DeepMutable<Schema.Schema.Type<typeof Info>>

export const ProjectInfo = Schema.Struct({
  id: ProjectV2.ID,
  name: optional(Schema.String),
  worktree: Schema.String,
}).annotate({ identifier: "ProjectSummary" })
export type ProjectInfo = Types.DeepMutable<Schema.Schema.Type<typeof ProjectInfo>>

export const GlobalInfo = Schema.Struct({
  ...Info.fields,
  project: Schema.NullOr(ProjectInfo),
  fileSize: optional(NonNegativeInt).annotate({
    description: "Size in bytes of the existing session transcript file, when available.",
  }),
}).annotate({ identifier: "GlobalSession" })
export type GlobalInfo = Types.DeepMutable<Schema.Schema.Type<typeof GlobalInfo>>

export const CreateInput = Schema.optional(
  Schema.Struct({
    id: Schema.optional(SessionID),
    parentID: Schema.optional(SessionID),
    title: Schema.optional(Schema.String),
    agent: Schema.optional(Schema.String),
    model: Schema.optional(Model),
    metadata: Schema.optional(Metadata),
    permission: Schema.optional(PermissionV1.Ruleset),
    workspaceID: Schema.optional(WorkspaceV2.ID),
  }),
)
export type CreateInput = Types.DeepMutable<Schema.Schema.Type<typeof CreateInput>>

export const ForkInput = Schema.Struct({
  sessionID: SessionID,
  id: Schema.optional(SessionID),
  messageID: Schema.optional(MessageID),
})
export const GetInput = SessionID
export const ChildrenInput = SessionID
export const RemoveInput = SessionID
export const SetTitleInput = Schema.Struct({ sessionID: SessionID, title: Schema.String })
export const SetArchivedInput = Schema.Struct({
  sessionID: SessionID,
  time: Schema.optional(ArchivedTimestamp),
})
export const SetMetadataInput = Schema.Struct({
  sessionID: SessionID,
  metadata: Metadata,
})
export const SetPermissionInput = Schema.Struct({
  sessionID: SessionID,
  permission: PermissionV1.Ruleset,
})
export const SetRevertInput = Schema.Struct({
  sessionID: SessionID,
  revert: Schema.optional(Revert),
  summary: Schema.optional(Summary),
})
export const MessagesInput = Schema.Struct({
  sessionID: SessionID,
  limit: Schema.optional(NonNegativeInt),
})
export type ListInput = {
  directory?: string
  scope?: "project"
  path?: string
  workspaceID?: WorkspaceV2.ID
  roots?: boolean
  includeForkTranscript?: boolean
  start?: number
  search?: string
  limit?: number
}

export type GlobalListInput = {
  directory?: string
  roots?: boolean
  start?: number
  cursor?: number
  cursorID?: SessionID
  search?: string
  limit?: number
  archived?: boolean
  displayTitles?: boolean
  hasConversation?: boolean
}

export const Event = {
  Created: SessionV1.Event.Created,
  Updated: SessionV1.Event.Updated,
  Deleted: SessionV1.Event.Deleted,
  Diff: SessionV1.Event.Diff,
  Error: SessionV1.Event.Error,
}

export function plan(input: { slug: string; time: { created: number } }) {
  return SessionPlan.getPlanFilePath({ slug: input.slug, timeCreated: input.time.created })
}

export const getUsage = (input: { model: Provider.Model; usage: Usage; metadata?: ProviderMetadata }) => {
  const safe = (value: number) => {
    if (!Number.isFinite(value)) return 0
    return Math.max(0, value)
  }
  const inputTokens = safe(input.usage.inputTokens ?? 0)
  const outputTokens = safe(input.usage.outputTokens ?? 0)
  const reasoningTokens = safe(input.usage.reasoningTokens ?? 0)

  const cacheReadInputTokens = safe(input.usage.cacheReadInputTokens ?? 0)
  const cacheWriteInputTokens = safe(
    Number(
      input.usage.cacheWriteInputTokens ??
        input.metadata?.["anthropic"]?.["cacheCreationInputTokens"] ??
        // google-vertex-anthropic returns metadata under "vertex" key
        // (AnthropicMessagesLanguageModel custom provider key from 'vertex.anthropic.messages')
        input.metadata?.["vertex"]?.["cacheCreationInputTokens"] ??
        // @ts-expect-error
        input.metadata?.["bedrock"]?.["usage"]?.["cacheWriteInputTokens"] ??
        // @ts-expect-error
        input.metadata?.["venice"]?.["usage"]?.["cacheCreationInputTokens"] ??
        0,
    ),
  )

  // AI SDK v6 normalized inputTokens to include cached tokens across all providers
  // (including Anthropic/Bedrock which previously excluded them). Always subtract cache
  // tokens to get the non-cached input count for separate cost calculation.
  const adjustedInputTokens = safe(inputTokens - cacheReadInputTokens - cacheWriteInputTokens)

  const total = input.usage.totalTokens

  const tokens = {
    total,
    input: adjustedInputTokens,
    output: safe(outputTokens - reasoningTokens),
    reasoning: reasoningTokens,
    cache: {
      write: cacheWriteInputTokens,
      read: cacheReadInputTokens,
    },
  }

  const contextTokens = inputTokens
  const costInfo =
    input.model.cost?.tiers
      ?.filter((item) => item.tier.type === "context" && contextTokens > item.tier.size)
      .sort((a, b) => b.tier.size - a.tier.size)[0] ??
    (input.model.cost?.experimentalOver200K && contextTokens > 200_000
      ? input.model.cost.experimentalOver200K
      : input.model.cost)
  const totalNanoAiu = input.metadata?.["copilot"]?.["totalNanoAiu"]
  return {
    cost:
      typeof totalNanoAiu === "number" && Number.isFinite(totalNanoAiu) && totalNanoAiu >= 0
        ? new Decimal(totalNanoAiu).div(100_000_000_000).toNumber()
        : safe(
            new Decimal(0)
              .add(new Decimal(tokens.input).mul(costInfo?.input ?? 0).div(1_000_000))
              .add(new Decimal(tokens.output).mul(costInfo?.output ?? 0).div(1_000_000))
              .add(new Decimal(tokens.cache.read).mul(costInfo?.cache?.read ?? 0).div(1_000_000))
              .add(new Decimal(tokens.cache.write).mul(costInfo?.cache?.write ?? 0).div(1_000_000))
              // TODO: update models.dev to have better pricing model, for now:
              // charge reasoning tokens at the same rate as output tokens
              .add(new Decimal(tokens.reasoning).mul(costInfo?.output ?? 0).div(1_000_000))
              .toNumber(),
          ),
    tokens,
  }
}

export class BusyError extends Schema.TaggedErrorClass<BusyError>()("SessionBusyError", {
  sessionID: SessionID,
}) {}

export type NotFound = NotFoundError

type SetShareInput = {
  sessionID: SessionID
  share: Info["share"]
  expectedShare?: { id: string; secret: string; url: string } | null
}

export const RecentActivity = Schema.Struct({ sessionID: SessionID, prompt: Schema.String })

export interface Interface {
  readonly recentActivity: () => Effect.Effect<(typeof RecentActivity.Type)[]>
  readonly usage: (
    sessionIDs: readonly SessionID[],
    mode?: "context",
  ) => Effect.Effect<Record<string, { tokenCount: number; toolCount: number; usageKnown?: boolean }>>
  readonly list: (input?: ListInput) => Effect.Effect<Info[]>
  readonly listGlobal: (input?: GlobalListInput) => Effect.Effect<GlobalInfo[]>
  readonly create: (input?: {
    id?: SessionID
    parentID?: SessionID
    title?: string
    agent?: string
    model?: Schema.Schema.Type<typeof Model>
    metadata?: typeof Metadata.Type
    permission?: PermissionV1.Ruleset
    workspaceID?: WorkspaceV2.ID
  }) => Effect.Effect<Info>
  readonly fork: (input: {
    sessionID: SessionID
    id?: SessionID
    messageID?: MessageID
  }) => Effect.Effect<Info, NotFound>
  readonly touch: (sessionID: SessionID) => Effect.Effect<void>
  readonly get: (id: SessionID) => Effect.Effect<Info, NotFound>
  readonly setTitle: (input: { sessionID: SessionID; title: string; automatic?: boolean }) => Effect.Effect<void>
  readonly setArchived: (input: { sessionID: SessionID; time?: number }) => Effect.Effect<void>
  readonly setMetadata: (input: typeof SetMetadataInput.Type) => Effect.Effect<void>
  readonly setAgentModel: (input: {
    sessionID: SessionID
    agent: string
    model: NonNullable<Info["model"]>
    time: number
  }) => Effect.Effect<void>
  readonly setPermission: (input: { sessionID: SessionID; permission: PermissionV1.Ruleset }) => Effect.Effect<void>
  readonly setRevert: (input: {
    sessionID: SessionID
    revert: Info["revert"]
    summary: Info["summary"]
  }) => Effect.Effect<void>
  readonly clearRevert: (sessionID: SessionID) => Effect.Effect<void>
  readonly setSummary: (input: { sessionID: SessionID; summary: Info["summary"] }) => Effect.Effect<void>
  readonly setShare: (input: SetShareInput) => Effect.Effect<void>
  readonly setWorkspace: (input: { sessionID: SessionID; workspaceID: Info["workspaceID"] }) => Effect.Effect<void>
  readonly diff: (sessionID: SessionID) => Effect.Effect<Snapshot.FileDiff[]>
  readonly messages: (input: { sessionID: SessionID; limit?: number }) => Effect.Effect<SessionV1.WithParts[], NotFound>
  readonly children: (parentID: SessionID, input?: { includeForkTranscript?: boolean }) => Effect.Effect<Info[]>
  readonly remove: (sessionID: SessionID) => Effect.Effect<void, NotFound>
  readonly updateMessage: <T extends SessionV1.Info>(msg: T) => Effect.Effect<T>
  readonly removeMessage: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<MessageID>
  readonly removePart: (input: { sessionID: SessionID; messageID: MessageID; partID: PartID }) => Effect.Effect<PartID>
  readonly getPart: (input: {
    sessionID: SessionID
    messageID: MessageID
    partID: PartID
  }) => Effect.Effect<SessionV1.Part | undefined>
  readonly updatePart: <T extends SessionV1.Part>(part: T) => Effect.Effect<T>
  readonly updatePartDelta: (input: {
    sessionID: SessionID
    messageID: MessageID
    partID: PartID
    field: string
    delta: string
  }) => Effect.Effect<void>
  /** Finds the first message matching the predicate, searching newest-first. */
  readonly findMessage: (
    sessionID: SessionID,
    predicate: (msg: SessionV1.WithParts) => boolean,
  ) => Effect.Effect<Option.Option<SessionV1.WithParts>, NotFound>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/Session") {}

export const use = serviceUse(Service)

export type Patch = Omit<Partial<Info>, "time" | "share" | "summary" | "revert" | "permission"> & {
  time?: Partial<Info["time"]>
  share?: Partial<NonNullable<Info["share"]>> | null
  summary?: Info["summary"] | null
  revert?: Info["revert"] | null
  permission?: Info["permission"] | null
}

const layer: Layer.Layer<
  Service,
  never,
  BackgroundJob.Service | RuntimeFlags.Service | Database.Service | EventV2Bridge.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const database = yield* Database.Service
    const background = yield* BackgroundJob.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const locations = yield* LocationServiceMap.Service.pipe(Effect.provide(locationServiceMapLayer))

    const createNext = Effect.fn("Session.createNext")(function* (input: {
      id?: SessionID
      title?: string
      agent?: string
      model?: Schema.Schema.Type<typeof Model>
      parentID?: SessionID
      workspaceID?: WorkspaceV2.ID
      directory: string
      path?: string
      metadata?: typeof Metadata.Type
      permission?: PermissionV1.Ruleset
    }) {
      const ctx = yield* InstanceState.context
      const result: Info = {
        id: SessionID.descending(input.id),
        slug: Slug.create(),
        version: InstallationVersion,
        projectID: ctx.project.id,
        directory: input.directory,
        path: input.path,
        workspaceID: input.workspaceID,
        parentID: input.parentID,
        title: input.title ?? (input.parentID ? childTitlePrefix : parentTitlePrefix) + new Date().toISOString(),
        agent: input.agent,
        model: input.model,
        metadata: input.metadata,
        permission: input.permission ? [...input.permission] : undefined,
        cost: 0,
        tokens: EmptyTokens,
        time: {
          created: Date.now(),
          updated: Date.now(),
        },
      }
      yield* Effect.logInfo("created", result)

      yield* events.publish(SessionV1.Event.Created, { sessionID: result.id, info: result })

      return result
    })

    const get = Effect.fn("Session.get")(function* (id: SessionID) {
      const row = yield* db.select().from(SessionTable).where(eq(SessionTable.id, id)).get().pipe(Effect.orDie)
      if (!row) return yield* Effect.fail(new NotFoundError({ message: `Session not found: ${id}` }))
      return fromRow({ ...row, revert: yield* RevertHistory.project(db, id, row.revert) })
    })

    const list = Effect.fn("Session.list")(function* (input?: ListInput) {
      const ctx = yield* InstanceState.context
      return yield* listByProject(db, {
        projectID: ctx.project.id,
        experimentalWorkspaces: flags.experimentalWorkspaces,
        ...input,
      })
    })

    const recentActivity = Effect.fn("Session.recentActivity")(function* () {
      const ctx = yield* InstanceState.context
      // Select only the first visible user text from each store. Tool output and
      // fork transcripts must not be loaded just to paint the welcome screen.
      const candidates = db
        .select({
          sessionID: SessionTable.id,
          updated: SessionTable.time_updated,
          prompt: sql<string | null>`(select text from (
          select * from (select substr(json_extract(${SessionMessageTable}."data", '$.text'), 1, 256) as text,
            ${SessionMessageTable}."time_created" as created, ${SessionMessageTable}."id" as id, 0 as priority
            from ${SessionMessageTable}
            where ${SessionMessageTable}."session_id" = ${SessionTable}."id"
              and ${SessionMessageTable}."type" = 'user'
              and trim(json_extract(${SessionMessageTable}."data", '$.text'), char(9, 10, 13, 32)) != ''
            order by ${SessionMessageTable}."time_created", ${SessionMessageTable}."id" limit 1)
          union all
          select * from (select substr(json_extract(${PartTable}."data", '$.text'), 1, 256) as text,
            ${MessageTable}."time_created" as created, ${MessageTable}."id" as id, 1 as priority
            from ${MessageTable} join ${PartTable} on ${PartTable}."message_id" = ${MessageTable}."id"
            where ${MessageTable}."session_id" = ${SessionTable}."id"
              and json_extract(${MessageTable}."data", '$.role') = 'user'
              and json_extract(${PartTable}."data", '$.type') = 'text'
              and coalesce(json_extract(${PartTable}."data", '$.synthetic'), 0) != 1
              and coalesce(json_extract(${PartTable}."data", '$.ignored'), 0) != 1
              and coalesce(json_extract(${PartTable}."data", '$.metadata.taskNotification'), 0) != 1
              and coalesce(json_extract(${PartTable}."data", '$.metadata.memoryCommandOutput'), 0) != 1
              and trim(json_extract(${PartTable}."data", '$.text'), char(9, 10, 13, 32)) != ''
              and not exists (select 1 from ${SessionMessageTable}
                where ${SessionMessageTable}."session_id" = ${SessionTable}."id"
                  and ${SessionMessageTable}."id" = ${MessageTable}."id")
            order by ${MessageTable}."time_created", ${MessageTable}."id", ${PartTable}."id" limit 1)
        ) order by created, id, priority limit 1)`.as("prompt"),
        })
        .from(SessionTable)
        .where(
          and(
            eq(SessionTable.project_id, ctx.project.id),
            eq(SessionTable.directory, ctx.directory),
            isNull(SessionTable.parent_id),
            isNull(SessionTable.time_archived),
            sql`json_extract(${SessionTable.metadata}, '$.memoryInternal') is null`,
          ),
        )
        .as("recent_activity")
      const rows = yield* db
        .select({ sessionID: candidates.sessionID, prompt: candidates.prompt })
        .from(candidates)
        .where(isNotNull(candidates.prompt))
        .orderBy(desc(candidates.updated), desc(candidates.sessionID))
        .limit(3)
        .all()
        .pipe(Effect.orDie)
      return rows.flatMap((row) => (row.prompt === null ? [] : [{ sessionID: row.sessionID, prompt: row.prompt }]))
    })

    const usage = Effect.fn("Session.usage")(function* (sessionIDs: readonly SessionID[], mode?: "context") {
      if (sessionIDs.length === 0) return {}
      const ctx = yield* InstanceState.context
      // Aggregate in SQLite: the panel must never transfer every child's tool output
      // just to restore counters. Prefer the V2 projection when both stores exist.
      // Context mode skips unfinished zero-usage stubs; it never uses cumulative
      // Session ledger counters, which remain the default accounting response.
      // Qualify correlated columns explicitly: Drizzle strips column prefixes in
      // select expressions, which would bind them to the inner table/json_each.
      const rows = yield* db
        .select({
          id: SessionTable.id,
          tokenCount:
            mode === "context"
              ? sql<number | null>`(select
          coalesce(json_extract(recent.data, '$.tokens.input'), 0)
          + coalesce(json_extract(recent.data, '$.tokens.output'), 0)
          + coalesce(json_extract(recent.data, '$.tokens.reasoning'), 0)
          + coalesce(json_extract(recent.data, '$.tokens.cache.read'), 0)
          + coalesce(json_extract(recent.data, '$.tokens.cache.write'), 0)
          from (
            select ${SessionMessageTable}."data" as data, ${SessionMessageTable}."seq" as ordinal
            from ${SessionMessageTable} where ${SessionMessageTable}."session_id" = ${SessionTable}."id"
              and ${SessionMessageTable}."type" = 'assistant'
            union all
            select ${MessageTable}."data" as data, ${MessageTable}."time_created" as ordinal
            from ${MessageTable} where ${MessageTable}."session_id" = ${SessionTable}."id"
              and json_extract(${MessageTable}."data", '$.role') = 'assistant'
              and not exists (select 1 from ${SessionMessageTable}
                where ${SessionMessageTable}."session_id" = ${SessionTable}."id")
          ) as recent
          where json_extract(recent.data, '$.usageKnown') = 1 or (
            json_type(recent.data, '$.usageKnown') is null and
            coalesce(json_extract(recent.data, '$.tokens.input'), 0)
              + coalesce(json_extract(recent.data, '$.tokens.output'), 0)
              + coalesce(json_extract(recent.data, '$.tokens.reasoning'), 0)
              + coalesce(json_extract(recent.data, '$.tokens.cache.read'), 0)
              + coalesce(json_extract(recent.data, '$.tokens.cache.write'), 0) > 0
          )
          order by recent.ordinal desc limit 1)`
              : sql<number>`case when exists (
          select 1 from ${SessionMessageTable} where ${SessionMessageTable}."session_id" = ${SessionTable}."id"
        ) then ${SessionTable}."tokens_input" + ${SessionTable}."tokens_output" + ${SessionTable}."tokens_reasoning"
          + ${SessionTable}."tokens_cache_read" + ${SessionTable}."tokens_cache_write"
        else coalesce((select sum(
          coalesce(json_extract(${MessageTable}."data", '$.tokens.input'), 0)
          + coalesce(json_extract(${MessageTable}."data", '$.tokens.output'), 0)
          + coalesce(json_extract(${MessageTable}."data", '$.tokens.reasoning'), 0)
          + coalesce(json_extract(${MessageTable}."data", '$.tokens.cache.read'), 0)
          + coalesce(json_extract(${MessageTable}."data", '$.tokens.cache.write'), 0)
        ) from ${MessageTable} where ${MessageTable}."session_id" = ${SessionTable}."id"
          and json_extract(${MessageTable}."data", '$.role') = 'assistant'), 0) end`,
          toolCount: sql<number>`case when exists (
          select 1 from ${SessionMessageTable} where ${SessionMessageTable}."session_id" = ${SessionTable}."id"
        ) then (select count(*) from ${SessionMessageTable}, json_each(${SessionMessageTable}."data", '$.content') as content
          where ${SessionMessageTable}."session_id" = ${SessionTable}."id" and ${SessionMessageTable}."type" = 'assistant'
          and json_extract(content.value, '$.type') = 'tool' and json_extract(content.value, '$.name') != 'todowrite')
        else (select count(*) from ${PartTable} where ${PartTable}."session_id" = ${SessionTable}."id"
          and json_extract(${PartTable}."data", '$.type') = 'tool' and json_extract(${PartTable}."data", '$.tool') != 'todowrite') end`,
        })
        .from(SessionTable)
        .where(and(inArray(SessionTable.id, [...sessionIDs]), eq(SessionTable.project_id, ctx.project.id)))
        .pipe(Effect.orDie)
      return Object.fromEntries(rows.map((row) => [row.id, {
        tokenCount: row.tokenCount ?? 0,
        toolCount: row.toolCount,
        ...(row.tokenCount === null ? { usageKnown: false } : {}),
      }]))
    })

    const listGlobal = Effect.fn("Session.listGlobal")(function* (input?: GlobalListInput) {
      const conditions: SQL[] = []
      if (input?.directory) conditions.push(eq(SessionTable.directory, input.directory))
      if (input?.roots) conditions.push(isNull(SessionTable.parent_id))
      if (input?.hasConversation)
        conditions.push(sql`(
        exists (select 1 from ${SessionMessageTable} m
          where m.session_id = ${SessionTable}.id and m.type not in ('agent-switched', 'model-switched'))
        or exists (select 1 from ${MessageTable} m where m.session_id = ${SessionTable}.id)
        or exists (select 1 from ${SessionInputTable} i where i.session_id = ${SessionTable}.id
          and i.promoted_seq is null and i.cancelled_seq is null)
      )`)
      if (input?.start) conditions.push(gte(SessionTable.time_updated, input.start))
      if (input?.cursor !== undefined) {
        conditions.push(
          input.cursorID
            ? or(
                lt(SessionTable.time_updated, input.cursor),
                and(eq(SessionTable.time_updated, input.cursor), lt(SessionTable.id, input.cursorID)),
              )!
            : lt(SessionTable.time_updated, input.cursor),
        )
      }
      if (input?.search && !input.displayTitles) conditions.push(like(SessionTable.title, `%${input.search}%`))
      if (!input?.archived) conditions.push(isNull(SessionTable.time_archived))

      const query =
        conditions.length > 0
          ? db
              .select()
              .from(SessionTable)
              .where(and(...conditions))
          : db.select().from(SessionTable)
      const rows = input?.displayTitles
        ? yield* listWithDisplayTitles(db, conditions, input)
        : yield* query
            .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
            .limit(input?.limit ?? 100)
            .all()
            .pipe(Effect.orDie)
      const ids = [...new Set(rows.map((row) => row.project_id))]
      const projects = new Map<string, ProjectInfo>()
      if (ids.length > 0) {
        const items = yield* db
          .select({ id: ProjectTable.id, name: ProjectTable.name, worktree: ProjectTable.worktree })
          .from(ProjectTable)
          .where(inArray(ProjectTable.id, ids))
          .all()
          .pipe(Effect.orDie)
        for (const item of items) {
          projects.set(item.id, {
            id: item.id,
            name: item.name ?? undefined,
            worktree: item.worktree,
          })
        }
      }
      return rows.map((row) => ({ ...fromRow(row), project: projects.get(row.project_id) ?? null }))
    })

    const children = Effect.fn("Session.children")(function* (
      parentID: SessionID,
      input?: { includeForkTranscript?: boolean },
    ) {
      const rows = yield* db
        .select({
          ...getTableColumns(SessionTable),
          metadata: selectedSessionMetadata(input?.includeForkTranscript),
        })
        .from(SessionTable)
        .where(and(eq(SessionTable.parent_id, parentID)))
        .all()
        .pipe(Effect.orDie)
      return rows.map(fromRow)
    })

    const remove: Interface["remove"] = Effect.fnUntraced(function* (sessionID: SessionID) {
      const session = yield* get(sessionID)
      try {
        // `remove` needs to work in all cases, such as broken sessions that
        // run cleanup without instance state.
        const hasInstance = yield* InstanceState.directory.pipe(
          Effect.as(true),
          Effect.catchCause(() => Effect.succeed(false)),
        )

        if (hasInstance) yield* cancelBackgroundJobs(background, sessionID)
        const kids = yield* children(sessionID)
        for (const child of kids) {
          yield* remove(child.id)
        }

        const location = locations.get({
          directory: AbsolutePath.make(session.directory),
          workspaceID: session.workspaceID,
        })
        yield* Hook.Service.pipe(
          Effect.flatMap((hooks) => hooks.sessionEnd?.({ sessionID, reason: "other" }) ?? Effect.void),
          Effect.provide(location),
          Effect.catchCause((cause) =>
            Effect.logError("SessionEnd hook failed during session removal", {
              sessionID,
              cause: Cause.pretty(cause),
            }),
          ),
        )

        const deletedID = EventV2.ID.create()
        const project = yield* db
          .select({ worktree: ProjectTable.worktree })
          .from(ProjectTable)
          .where(eq(ProjectTable.id, session.projectID))
          .get()
          .pipe(Effect.orDie)
        yield* events.publishComputed(
          SessionV1.Event.Deleted,
          Effect.gen(function* () {
            const share = yield* db
              .select({
                share_id: SessionShareTable.id,
                secret: SessionShareTable.secret,
                url: SessionShareTable.url,
                destination: SessionShareTable.destination,
                project_id: SessionTable.project_id,
                directory: SessionTable.directory,
                workspace_id: SessionTable.workspace_id,
              })
              .from(SessionShareTable)
              .innerJoin(SessionTable, eq(SessionShareTable.session_id, SessionTable.id))
              .where(eq(SessionShareTable.session_id, sessionID))
              .get()
              .pipe(Effect.orDie)
            if (share)
              yield* db
                .insert(SessionShareDeleteTable)
                .values({ id: deletedID, session_id: sessionID, ...share })
                .run()
                .pipe(Effect.orDie)
            return { sessionID, info: session }
          }),
          {
            id: deletedID,
            location: project
              ? new Location.Info({
                  directory: AbsolutePath.make(session.directory),
                  workspaceID: session.workspaceID,
                  project: { id: session.projectID, directory: AbsolutePath.make(project.worktree) },
                })
              : { directory: AbsolutePath.make(session.directory), workspaceID: session.workspaceID },
          },
        )
        yield* events.remove(sessionID)
      } catch (error) {
        yield* Effect.logError("failed to remove session", { sessionID, error })
      }
    })

    const updateMessage = <T extends SessionV1.Info>(msg: T): Effect.Effect<T> =>
      Effect.gen(function* () {
        yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID: msg.sessionID, info: msg })
        return msg
      }).pipe(Effect.withSpan("Session.updateMessage"))

    const updatePart = <T extends SessionV1.Part>(part: T): Effect.Effect<T> =>
      Effect.gen(function* () {
        yield* events.publish(SessionV1.Event.PartUpdated, {
          sessionID: part.sessionID,
          part: structuredClone(part),
          time: Date.now(),
        })
        return part
      }).pipe(Effect.withSpan("Session.updatePart"))

    const getPart: Interface["getPart"] = Effect.fn("Session.getPart")(function* (input) {
      const row = yield* db
        .select()
        .from(PartTable)
        .where(
          and(
            eq(PartTable.session_id, input.sessionID),
            eq(PartTable.message_id, input.messageID),
            eq(PartTable.id, input.partID),
          ),
        )
        .get()
        .pipe(Effect.orDie)
      if (!row) return
      return {
        ...row.data,
        id: row.id,
        sessionID: row.session_id,
        messageID: row.message_id,
      } as SessionV1.Part
    })

    const create = Effect.fn("Session.create")(function* (input?: {
      id?: SessionID
      parentID?: SessionID
      title?: string
      agent?: string
      model?: Schema.Schema.Type<typeof Model>
      metadata?: typeof Metadata.Type
      permission?: PermissionV1.Ruleset
      workspaceID?: WorkspaceV2.ID
    }) {
      const ctx = yield* InstanceState.context
      const workspace = yield* InstanceState.workspaceID
      return yield* createNext({
        id: input?.id,
        parentID: input?.parentID,
        directory: ctx.directory,
        path: sessionPath(ctx.worktree, ctx.directory),
        title: input?.title,
        agent: input?.agent,
        model: input?.model,
        metadata: input?.metadata,
        permission: input?.permission,
        workspaceID: input?.workspaceID ?? workspace,
      })
    })

    const fork = Effect.fn("Session.fork")(function* (input: {
      sessionID: SessionID
      id?: SessionID
      messageID?: MessageID
    }) {
      const ctx = yield* InstanceState.context
      const original = yield* get(input.sessionID)
      const title = getForkedTitle(original.title)
      const session = yield* createNext({
        id: input.id,
        directory: ctx.directory,
        path: sessionPath(ctx.worktree, ctx.directory),
        workspaceID: original.workspaceID,
        title,
        metadata: structuredClone(original.metadata),
      })
      const msgs = yield* messages({ sessionID: input.sessionID })
      const idMap = new Map<string, MessageID>()

      for (const msg of msgs) {
        if (input.messageID && msg.info.id >= input.messageID) break
        const newID = MessageID.ascending()
        idMap.set(msg.info.id, newID)

        const parentID = msg.info.role === "assistant" && msg.info.parentID ? idMap.get(msg.info.parentID) : undefined
        const cloned = yield* updateMessage({
          ...msg.info,
          sessionID: session.id,
          id: newID,
          ...(parentID && { parentID }),
        })

        for (const part of msg.parts) {
          const p: SessionV1.Part = {
            ...part,
            id: PartID.ascending(),
            messageID: cloned.id,
            sessionID: session.id,
          }
          if (p.type === "compaction" && p.tail_start_id) {
            p.tail_start_id = idMap.get(p.tail_start_id)
          }
          yield* updatePart(p)
        }
      }
      return session
    })

    const patch = (sessionID: SessionID, info: Patch) =>
      Effect.gen(function* () {
        const current = yield* get(sessionID)
        const next = {
          ...current,
          ...info,
          time: info.time ? { ...current.time, ...info.time } : current.time,
          share: info.share === null ? undefined : info.share ? { ...current.share, ...info.share } : current.share,
          summary: info.summary === null ? undefined : (info.summary ?? current.summary),
          revert: info.revert === null ? undefined : (info.revert ?? current.revert),
          permission: info.permission === null ? undefined : (info.permission ?? current.permission),
        } as Info
        yield* events.publish(SessionV1.Event.Updated, { sessionID, info: next })
      })

    const touch = Effect.fn("Session.touch")(function* (sessionID: SessionID) {
      yield* patch(sessionID, { time: { updated: Date.now() } }).pipe(Effect.orDie)
    })

    const setTitle = Effect.fn("Session.setTitle")(function* (input: {
      sessionID: SessionID
      title: string
      automatic?: boolean
    }) {
      const current = yield* get(input.sessionID).pipe(Effect.orDie)
      yield* patch(input.sessionID, {
        title: input.title,
        ...(!input.automatic ? { metadata: { ...current.metadata, manualTitle: input.title } } : {}),
      }).pipe(Effect.orDie)
    })

    const setArchived = Effect.fn("Session.setArchived")(function* (input: { sessionID: SessionID; time?: number }) {
      yield* patch(input.sessionID, { time: { archived: input.time } }).pipe(Effect.orDie)
    })

    const setMetadata = Effect.fn("Session.setMetadata")(function* (input: typeof SetMetadataInput.Type) {
      yield* patch(input.sessionID, { metadata: input.metadata, time: { updated: Date.now() } }).pipe(Effect.orDie)
    })

    const setAgentModel = Effect.fn("Session.setAgentModel")(function* (input: {
      sessionID: SessionID
      agent: string
      model: NonNullable<Info["model"]>
      time: number
    }) {
      yield* patch(input.sessionID, {
        agent: input.agent,
        model: input.model,
        time: { updated: input.time },
      }).pipe(Effect.orDie)
    })

    const setPermission = Effect.fn("Session.setPermission")(function* (input: {
      sessionID: SessionID
      permission: PermissionV1.Ruleset
    }) {
      yield* patch(input.sessionID, { permission: [...input.permission], time: { updated: Date.now() } }).pipe(
        Effect.orDie,
      )
    })

    const setRevert = Effect.fn("Session.setRevert")(function* (input: {
      sessionID: SessionID
      revert: Info["revert"]
      summary: Info["summary"]
    }) {
      yield* patch(input.sessionID, {
        summary: input.summary,
        time: { updated: Date.now() },
        revert: input.revert,
      }).pipe(Effect.orDie)
    })

    const clearRevert = Effect.fn("Session.clearRevert")(function* (sessionID: SessionID) {
      yield* patch(sessionID, { time: { updated: Date.now() }, revert: null }).pipe(Effect.orDie)
    })

    const setSummary = Effect.fn("Session.setSummary")(function* (input: {
      sessionID: SessionID
      summary: Info["summary"]
    }) {
      yield* patch(input.sessionID, { time: { updated: Date.now() }, summary: input.summary }).pipe(Effect.orDie)
    })

    const setShare = Effect.fn("Session.setShare")(function* (input: SetShareInput) {
      if (input.expectedShare === undefined) {
        yield* patch(input.sessionID, { share: input.share ?? null, time: { updated: Date.now() } }).pipe(Effect.orDie)
        return
      }
      // Ownership and its public URL must be observed in the same durable transaction.
      yield* events.publishComputed(
        SessionV1.Event.Updated,
        Effect.gen(function* () {
          const active = yield* db
            .select()
            .from(SessionShareTable)
            .where(eq(SessionShareTable.session_id, input.sessionID))
            .get()
            .pipe(Effect.orDie)
          if (input.expectedShare === null && active) return
          if (
            input.expectedShare &&
            (active?.id !== input.expectedShare.id ||
              active.secret !== input.expectedShare.secret ||
              active.url !== input.expectedShare.url)
          )
            return
          const current = yield* get(input.sessionID).pipe(Effect.orDie)
          return {
            sessionID: input.sessionID,
            info: { ...current, share: input.share, time: { ...current.time, updated: Date.now() } },
          }
        }),
      )
    })

    const setWorkspace = Effect.fn("Session.setWorkspace")(function* (input: {
      sessionID: SessionID
      workspaceID: Info["workspaceID"]
    }) {
      yield* patch(input.sessionID, { workspaceID: input.workspaceID, time: { updated: Date.now() } }).pipe(
        Effect.orDie,
      )
    })

    const diff = Effect.fn("Session.diff")(function* (sessionID: SessionID) {
      void sessionID
      return [] as Snapshot.FileDiff[]
    })

    const messages: Interface["messages"] = Effect.fn("Session.messages")(function* (input) {
      if (input.limit) {
        return (yield* MessageV2.page({ sessionID: input.sessionID, limit: input.limit }).pipe(
          Effect.provideService(Database.Service, database),
        )).items
      }

      const size = 50
      const result = [] as SessionV1.WithParts[]
      let before: string | undefined
      while (true) {
        const page = yield* MessageV2.page({ sessionID: input.sessionID, limit: size, before }).pipe(
          Effect.provideService(Database.Service, database),
        )
        if (page.items.length === 0) break
        for (let i = page.items.length - 1; i >= 0; i--) {
          const item = page.items[i]
          if (item) result.push(item)
        }
        if (!page.more || !page.cursor) break
        before = page.cursor
      }
      return result.reverse()
    })

    const removeMessage = Effect.fn("Session.removeMessage")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      yield* events.publish(SessionV1.Event.MessageRemoved, {
        sessionID: input.sessionID,
        messageID: input.messageID,
      })
      return input.messageID
    })

    const removePart = Effect.fn("Session.removePart")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
      partID: PartID
    }) {
      yield* events.publish(SessionV1.Event.PartRemoved, {
        sessionID: input.sessionID,
        messageID: input.messageID,
        partID: input.partID,
      })
      return input.partID
    })

    const updatePartDelta = Effect.fnUntraced(function* (input: {
      sessionID: SessionID
      messageID: MessageID
      partID: PartID
      field: string
      delta: string
    }) {
      yield* events.publish(MessageV2.Event.PartDelta, input)
    })

    /** Finds the first message matching the predicate, searching newest-first. */
    const findMessage: Interface["findMessage"] = Effect.fn("Session.findMessage")(function* (sessionID, predicate) {
      const size = 50
      let before: string | undefined
      while (true) {
        const page = yield* MessageV2.page({ sessionID, limit: size, before }).pipe(
          Effect.provideService(Database.Service, database),
        )
        if (page.items.length === 0) break
        for (let i = page.items.length - 1; i >= 0; i--) {
          const item = page.items[i]
          if (item && predicate(item)) return Option.some(item)
        }
        if (!page.more || !page.cursor) break
        before = page.cursor
      }
      return Option.none<SessionV1.WithParts>()
    })

    return Service.of({
      recentActivity,
      usage,
      list,
      listGlobal,
      create,
      fork,
      touch,
      get,
      setTitle,
      setArchived,
      setMetadata,
      setAgentModel,
      setPermission,
      setRevert,
      clearRevert,
      setSummary,
      setShare,
      setWorkspace,
      diff,
      messages,
      children,
      remove,
      updateMessage,
      removeMessage,
      removePart,
      updatePart,
      getPart,
      updatePartDelta,
      findMessage,
    })
  }),
)

const listWithDisplayTitles = Effect.fn("Session.listWithDisplayTitles")(function* (
  db: Database.Interface["db"],
  conditions: SQL[],
  input: GlobalListInput,
) {
  const result: SessionRow[] = []
  const limit = input.limit ?? 100
  const search = input.search?.toLowerCase()
  let boundary: SessionRow | undefined
  while (result.length < limit) {
    const batch = yield* db
      .select()
      .from(SessionTable)
      .where(
        and(
          ...conditions,
          boundary
            ? or(
                lt(SessionTable.time_updated, boundary.time_updated),
                and(eq(SessionTable.time_updated, boundary.time_updated), lt(SessionTable.id, boundary.id)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
      .limit(search ? 128 : Math.min(128, limit - result.length))
      .all()
      .pipe(Effect.orDie)
    if (!batch.length) break
    const unnamed = batch
      .filter((row) => isDefaultSessionTitle(row.title, row.metadata?.manualTitle))
      .map((row) => row.id)
    // Read one visible user scalar per unnamed session, never whole transcripts
    // or assistant/tool payloads. Native order matches the public asc history API.
    const prompts = unnamed.length
      ? yield* db
          .select({
            id: SessionTable.id,
            text: sql<string | null>`coalesce(
        (select case when coalesce(json_extract(m.data, '$.text'), '') != ''
          then json_extract(m.data, '$.text') else coalesce(json_extract(m.data, '$.files[0].name'), '') end
          from ${SessionMessageTable} m where m.session_id = ${SessionTable}.id
          and m.type = 'user' and coalesce(json_extract(m.data, '$.metadata.taskNotification'), 0) != 1
          order by m.seq limit 1),
        (select json_extract(p.data, '$.text') from ${MessageTable} m
          join ${PartTable} p on p.message_id = m.id
          where m.session_id = ${SessionTable}.id and json_extract(m.data, '$.role') = 'user'
          and json_extract(p.data, '$.type') = 'text'
          and coalesce(json_extract(p.data, '$.synthetic'), 0) != 1
          and coalesce(json_extract(p.data, '$.ignored'), 0) != 1
          and coalesce(json_extract(p.data, '$.metadata.taskNotification'), 0) != 1
          and coalesce(json_extract(p.data, '$.metadata.memoryCommandOutput'), 0) != 1
          order by m.time_created, m.id, p.id limit 1),
        (select case when coalesce(json_extract(i.prompt, '$.text'), '') != ''
          then json_extract(i.prompt, '$.text') else coalesce(json_extract(i.prompt, '$.files[0].name'), '') end
          from ${SessionInputTable} i where i.session_id = ${SessionTable}.id
          and i.promoted_seq is null and i.cancelled_seq is null
          order by i.admitted_seq, i.id limit 1)
      )`,
          })
          .from(SessionTable)
          .where(inArray(SessionTable.id, unnamed))
          .all()
          .pipe(Effect.orDie)
      : []
    const titles = new Map(prompts.map((row) => [row.id, row.text ? taskTitle(row.text) : ""]))
    for (const row of batch) {
      const title = titles.get(row.id) || row.title
      if (search && !title.toLowerCase().includes(search)) continue
      result.push(title === row.title ? row : { ...row, title })
      if (result.length === limit) break
    }
    boundary = batch.at(-1)
  }
  return result
})

const cancelBackgroundJobs = Effect.fn("Session.cancelBackgroundJobs")(function* (
  background: BackgroundJob.Interface,
  sessionID: SessionID,
) {
  const jobs = yield* background.list()
  yield* Effect.forEach(
    jobs.filter((job) => {
      if (job.status !== "running") return false
      if (job.id === sessionID) return true
      if (job.metadata?.sessionId === sessionID) return true
      return job.metadata?.parentSessionId === sessionID
    }),
    (job) => background.cancel(job.id),
    { concurrency: "unbounded", discard: true },
  )
})

function listByProject(
  db: Database.Interface["db"],
  input: ListInput & {
    projectID: ProjectV2.ID
    experimentalWorkspaces: boolean
  },
) {
  const conditions = [eq(SessionTable.project_id, input.projectID)]

  if (input.workspaceID) {
    conditions.push(eq(SessionTable.workspace_id, input.workspaceID))
  }
  if (input.path === "") {
    if (input.directory) conditions.push(eq(SessionTable.directory, input.directory))
  } else if (input.path !== undefined) {
    const conds = [
      eq(SessionTable.path, input.path),
      sql`${SessionTable.path} like ${sql.param(
        `${input.path.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_")}/%`,
        SessionTable.path,
      )} escape '!'`,
    ]

    conditions.push(
      input.directory
        ? or(...conds, and(isNull(SessionTable.path), eq(SessionTable.directory, input.directory))!)!
        : or(...conds)!,
    )
  } else if (input.scope !== "project") {
    if (input.directory) {
      conditions.push(eq(SessionTable.directory, input.directory))
    }
  }
  if (input.roots) {
    conditions.push(isNull(SessionTable.parent_id))
  }
  if (input.start) {
    conditions.push(gte(SessionTable.time_updated, input.start))
  }
  if (input.search) {
    conditions.push(like(SessionTable.title, `%${input.search}%`))
  }

  const limit = input.limit ?? 100

  return db
    .select({
      ...getTableColumns(SessionTable),
      metadata: selectedSessionMetadata(input.includeForkTranscript),
    })
    .from(SessionTable)
    .where(and(...conditions))
    .orderBy(desc(SessionTable.time_updated))
    .limit(limit)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map(fromRow)),
    )
}

function selectedSessionMetadata(includeForkTranscript?: boolean) {
  if (includeForkTranscript !== false) return SessionTable.metadata
  // Keep the discriminator used by Task/Team ownership without decoding or
  // transferring the large inherited transcript, system prompt, and tool data.
  return sql`case
    when json_type(${SessionTable.metadata}, '$.forkTranscript.querySource') = 'text'
    then json_set(json_remove(${SessionTable.metadata}, '$.forkTranscript'), '$.forkTranscript',
      json_object('querySource', json_extract(${SessionTable.metadata}, '$.forkTranscript.querySource')))
    else json_remove(${SessionTable.metadata}, '$.forkTranscript')
  end`.mapWith(SessionTable.metadata)
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [BackgroundJob.node, RuntimeFlags.node, Database.node, EventV2Bridge.node, LocationServiceMap.node],
})

export * as Session from "./session"
