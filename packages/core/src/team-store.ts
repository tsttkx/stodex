export * as TeamStore from "./team-store"

import path from "node:path"
import { randomUUID } from "node:crypto"
import { Context, Effect, Layer, Option, Schedule, Schema } from "effect"
import { TaskList } from "@stodex-ai/schema/task-list"
import { eq } from "drizzle-orm"
import { Database } from "./database/database"
import { EventV2 } from "./event"
import { Global } from "./global"
import { FSUtil } from "./fs-util"
import { EffectFlock } from "./util/effect-flock"
import { Slug } from "./util/slug"
import { makeGlobalNode } from "./effect/app-node"
import { SessionSchema } from "./session/schema"
import { SessionTable } from "./session/sql"
import { SessionProjector } from "./session/projector"
import { updateMetadata } from "./session/info"
import { KeyedMutex } from "./effect/keyed-mutex"

export const TaskBinding = Schema.Struct({
  teamName: Schema.String,
  listID: Schema.String,
  leadSessionID: Schema.String,
})
export type TaskBinding = typeof TaskBinding.Type

export function taskBinding(metadata: Readonly<Record<string, unknown>> | null | undefined) {
  return Option.getOrUndefined(Schema.decodeUnknownOption(TaskBinding)(metadata?.teamTaskBinding))
}

const initializedSessions = new Set<string>()
const closedSessions = new Set<string>()
const runtimeMutex = KeyedMutex.makeUnsafe<string>()

export const MemberStatus = Schema.Literals(["active", "idle", "stopped"])
export type MemberStatus = typeof MemberStatus.Type

export const Member = Schema.Struct({
  agentId: Schema.String,
  name: Schema.String,
  agentType: Schema.String,
  model: Schema.String.pipe(Schema.optional),
  sessionID: Schema.String.pipe(Schema.optional),
  cwd: Schema.String,
  joinedAt: Schema.Number,
  status: MemberStatus,
})
export type Member = typeof Member.Type

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.String.pipe(Schema.optional),
  createdAt: Schema.Number,
  leadAgentId: Schema.String,
  leadSessionID: Schema.String,
  members: Schema.Array(Member),
})
export type Info = typeof Info.Type

export const Message = Schema.Struct({
  id: Schema.String,
  teamName: Schema.String,
  from: Schema.String,
  to: Schema.String,
  text: Schema.String,
  summary: Schema.String.pipe(Schema.optional),
  timestamp: Schema.String,
  type: Schema.Literals([
    "message",
    "shutdown_request",
    "shutdown_response",
    "plan_approval_request",
    "plan_approval_response",
  ]),
})
export type Message = typeof Message.Type

export class MembershipConflict extends Schema.TaggedErrorClass<MembershipConflict>()("TeamStore.MembershipConflict", {
  message: Schema.String,
}) {}

export class MessageConflict extends Schema.TaggedErrorClass<MessageConflict>()("TeamStore.MessageConflict", {
  message: Schema.String,
}) {}

export interface Interface {
  readonly runtimeClosed: (sessionID: string) => Effect.Effect<boolean>
  readonly activateSessionRuntime: (sessionID: string) => Effect.Effect<void>
  readonly ensureSession: (input: {
    readonly sessionID: string
    readonly agent: string
    readonly model?: string
    readonly cwd: string
    /** Only an explicit user open may reactivate a closed runtime. */
    readonly activate?: boolean
  }) => Effect.Effect<{ readonly info: Info; readonly path: string }, MembershipConflict>
  readonly withRuntimeAdmission: <A, E, R>(
    sessionID: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | MembershipConflict, R>
  /** The caller stops member execution first. Clears runtime config/mailboxes, retaining task bindings and data. */
  readonly clearSessionRuntime: (
    sessionID: string,
    stop?: (team: Info) => Effect.Effect<boolean>,
  ) => Effect.Effect<boolean>
  readonly create: (input: {
    readonly name: string
    readonly description?: string
    readonly leadAgentId: string
    readonly leadSessionID: string
    readonly leadAgentType: string
    readonly model?: string
    readonly cwd: string
  }) => Effect.Effect<{ readonly info: Info; readonly path: string }, MembershipConflict>
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly findByLeadSession: (sessionID: string) => Effect.Effect<Info | undefined>
  readonly findBySession: (sessionID: string) => Effect.Effect<Info | undefined>
  readonly list: () => Effect.Effect<ReadonlyArray<Info>>
  readonly delete: (
    name: string,
  ) => Effect.Effect<{ readonly deleted: boolean; readonly activeMembers: ReadonlyArray<string> }>
  readonly addMember: (input: {
    readonly teamName: string
    readonly member: Member
    /** Allocate and register the requested identity atomically instead of replacing a named member. */
    readonly requestedName?: string
  }) => Effect.Effect<Info | undefined>
  readonly allocateMemberName: (input: {
    readonly teamName: string
    readonly requested: string
  }) => Effect.Effect<string>
  readonly setMemberStatus: (input: {
    readonly teamName: string
    readonly agentId: string
    readonly status: MemberStatus
  }) => Effect.Effect<Info | undefined>
  readonly send: (input: {
    readonly teamName: string
    readonly id?: string
    readonly to: string
    readonly from: string
    readonly text: string
    readonly summary?: string
    readonly type?: Message["type"]
  }) => Effect.Effect<Message, MessageConflict>
  readonly listMessages: (input: {
    readonly teamName: string
    readonly recipient: string
  }) => Effect.Effect<ReadonlyArray<Message>>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/TeamStore") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const flock = yield* EffectFlock.Service
    const events = yield* EventV2.Service
    const database = yield* Database.Service
    const root = path.join(global.data, "teams")
    const sessionKey = (sessionID: string) => `${root}:${sessionID}`
    const teamDirectory = (name: string) => path.join(root, sanitize(name))
    const teamFile = (name: string) => path.join(teamDirectory(name), "team.json")
    const mailboxDirectory = (name: string, recipient: string) =>
      path.join(teamDirectory(name), "inbox", sanitize(recipient))
    const withLock = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
      flock.withLock(effect, `team:${sanitize(name)}`).pipe(Effect.orDie)
    const invalidateTaskLists = (listIDs: readonly string[]) =>
      Effect.forEach([...new Set(listIDs)], (listID) => events.publish(TaskList.Updated, { listID }), { discard: true })
    const sessionRecord = (sessionID: string) =>
      database.db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, SessionSchema.ID.make(sessionID)))
        .get()
        .pipe(Effect.orDie)
    const bindSession = (sessionID: string, binding: TaskBinding) =>
      updateMetadata(database, events, SessionSchema.ID.make(sessionID), (metadata) =>
        metadata.staticWorkflow !== undefined || metadata.dynamicWorkflow !== undefined
          ? metadata
          : { ...metadata, teamTaskBinding: binding },
      )
    const withRuntimeAdmission: Interface["withRuntimeAdmission"] = (sessionID, effect) =>
      runtimeMutex.withLock(sessionKey(sessionID))(
        Effect.gen(function* () {
          if (closedSessions.has(sessionKey(sessionID)))
            return yield* new MembershipConflict({ message: "Team runtime is closed" })
          return yield* effect
        }),
      )

    const read = Effect.fn("TeamStore.read")(function* (name: string) {
      const raw = yield* fs.readJson(teamFile(name)).pipe(Effect.option)
      if (Option.isNone(raw)) return
      return Option.getOrUndefined(Schema.decodeUnknownOption(Info)(raw.value))
    })

    // Readers do not hold the writer lock, so only publish complete JSON files.
    const write = (file: string, value: Info | Message) =>
      Effect.acquireUseRelease(
        Effect.sync(() => `${file}.${randomUUID()}.tmp`),
        (temporary) =>
          fs.writeWithDirs(temporary, JSON.stringify(value, null, 2)).pipe(
            Effect.andThen(
              fs.rename(temporary, file).pipe(
                // Windows readers can briefly prevent replacement of the destination.
                Effect.retry({
                  times: 5,
                  schedule: Schedule.exponential("20 millis"),
                  while: (error) => {
                    const cause = error.reason.cause
                    return process.platform === "win32" && typeof cause === "object" && cause !== null &&
                      "code" in cause && ["EPERM", "EACCES", "EBUSY"].includes(String(cause.code))
                  },
                }),
              ),
            ),
          ),
        (temporary) => fs.remove(temporary, { force: true }).pipe(Effect.orDie),
      ).pipe(Effect.orDie)

    const list = Effect.fn("TeamStore.list")(function* () {
      const entries = yield* fs.readDirectoryEntries(root).pipe(Effect.catch(() => Effect.succeed([])))
      const teams = yield* Effect.forEach(
        entries.filter((entry) => entry.type === "directory"),
        (entry) => read(entry.name),
        { concurrency: 8 },
      )
      return teams.flatMap((team) => (team ? [team] : [])).toSorted((left, right) => left.createdAt - right.createdAt)
    })

    const ensureSession: Interface["ensureSession"] = Effect.fn("TeamStore.ensureSession")(function* (input) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          yield* flock.acquire(`team-session:${input.sessionID}`).pipe(Effect.orDie)
          const session = yield* sessionRecord(input.sessionID)
          if (!session) return yield* new MembershipConflict({ message: "Session not found" })
          if (session.metadata?.staticWorkflow !== undefined || session.metadata?.dynamicWorkflow !== undefined)
            return yield* new MembershipConflict({ message: "Workflow sessions cannot initialize automatic Teams" })
          const saved = taskBinding(session.metadata)
          const membership = (yield* list()).find((team) =>
            team.members.some((member) => member.sessionID === input.sessionID),
          )
          if (
            (membership && membership.leadSessionID !== input.sessionID) ||
            (saved && saved.leadSessionID !== input.sessionID) ||
            session.parent_id
          )
            return yield* new MembershipConflict({ message: "Only a main Session can initialize its Team" })
          if (input.activate) closedSessions.delete(sessionKey(input.sessionID))
          if (closedSessions.has(sessionKey(input.sessionID)))
            return yield* new MembershipConflict({ message: "Team runtime is closed" })
          const name = membership?.name ?? saved?.teamName ?? `session-${input.sessionID}`
          yield* flock.acquire(`team:${sanitize(name)}`).pipe(Effect.orDie)
          const existing = yield* read(name)
          if (existing && existing.leadSessionID !== input.sessionID)
            return yield* new MembershipConflict({ message: `Team "${name}" already belongs to another Session` })
          const binding: TaskBinding = {
            teamName: name,
            leadSessionID: input.sessionID,
            listID:
              saved?.teamName === name
                ? saved.listID
                : (process.env.CLAUDE_CODE_TASK_LIST_ID ??
                  (existing
                    ? name
                    : (yield* fs.exists(path.join(global.data, "tasks", sanitize(input.sessionID))).pipe(Effect.orDie))
                      ? input.sessionID
                      : name)),
          }
              const now = Date.now()
          const retained = existing && initializedSessions.has(sessionKey(input.sessionID))
          const info: Info = retained
            ? existing
            : {
                name,
                createdAt: now,
                leadAgentId: existing?.leadAgentId ?? `team-lead@${name}`,
                leadSessionID: input.sessionID,
                members: [
                  {
                    agentId: existing?.leadAgentId ?? `team-lead@${name}`,
                    name: "team-lead",
                    agentType: input.agent,
                    ...(input.model ? { model: input.model } : {}),
                    sessionID: input.sessionID,
                    cwd: input.cwd,
                    joinedAt: now,
                    status: "active",
                  },
                ],
              }
          yield* Effect.forEach(
            existing?.members ?? info.members,
            (member) => (member.sessionID ? bindSession(member.sessionID, binding) : Effect.void),
            { discard: true },
          )
          yield* fs.ensureDir(path.join(global.data, "tasks", sanitize(binding.listID))).pipe(Effect.orDie)
          if (existing && !retained)
          yield* fs.remove(teamDirectory(name), { recursive: true }).pipe(Effect.orDie)
          if (!retained) yield* write(teamFile(name), info)
          initializedSessions.add(sessionKey(input.sessionID))
          yield* invalidateTaskLists([input.sessionID, binding.listID, name])
              return { info, path: teamFile(name) }
        }),
      )
    })

    const clearSessionRuntime: Interface["clearSessionRuntime"] = Effect.fn("TeamStore.clearSessionRuntime")(
      function* (sessionID, stop) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const session = yield* sessionRecord(sessionID)
            if (session?.metadata?.staticWorkflow !== undefined || session?.metadata?.dynamicWorkflow !== undefined)
              return false
            if (stop) closedSessions.add(sessionKey(sessionID))
            // Let an already admitted ensure finish, then release this file lock
            // before interrupting runners that may themselves be waiting for it.
            const found = yield* Effect.scoped(
              Effect.gen(function* () {
                yield* flock.acquire(`team-session:${sessionID}`).pipe(Effect.orDie)
      return (yield* list()).find((team) => team.leadSessionID === sessionID)
              }),
            )
            if (!found) return false
            if (stop && !(yield* stop(found))) return false
            yield* flock.acquire(`team-session:${sessionID}`).pipe(Effect.orDie)
            yield* flock.acquire(`team:${sanitize(found.name)}`).pipe(Effect.orDie)
            const current = yield* read(found.name)
            if (!current || current.leadSessionID !== sessionID) return false
            if (current.members.some((member) => member.name !== "team-lead" && member.status === "active"))
              return false
            const saved = taskBinding((yield* sessionRecord(sessionID))?.metadata)
            const binding: TaskBinding =
              saved?.teamName === current.name
                ? saved
                : {
                    teamName: current.name,
                    leadSessionID: sessionID,
                    listID: process.env.CLAUDE_CODE_TASK_LIST_ID ?? current.name,
                  }
            yield* Effect.forEach(
              current.members,
              (member) => (member.sessionID ? bindSession(member.sessionID, binding) : Effect.void),
              { discard: true },
            )
            yield* fs.remove(teamDirectory(current.name), { recursive: true }).pipe(Effect.orDie)
            initializedSessions.delete(sessionKey(sessionID))
            yield* invalidateTaskLists([
              current.name,
              binding.listID,
              ...current.members.flatMap((member) => (member.sessionID ? [member.sessionID] : [])),
            ])
            return true
          }),
        ).pipe(runtimeMutex.withLock(sessionKey(sessionID)))
      },
    )

    const create: Interface["create"] = Effect.fn("TeamStore.create")(function* (input) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          // Different requested names must still serialize creation for the same Session.
          yield* flock.acquire(`team-session:${input.leadSessionID}`).pipe(Effect.orDie)
          const membership = (yield* list()).find((team) =>
            team.members.some((member) => member.sessionID === input.leadSessionID),
          )
          if (membership)
            return yield* new MembershipConflict({
              message: `Session already belongs to team "${membership.name}" and cannot create another team`,
            })
          return yield* withLock(
            input.name,
            Effect.gen(function* () {
              const requested = sanitize(input.name)
              const existing = yield* read(requested)
              const name = existing ? Slug.create() : requested
              if (!name) return yield* Effect.die(new Error("Team name must not be empty"))
              const now = Date.now()
              const info: Info = {
                name,
                ...(input.description ? { description: input.description } : {}),
                createdAt: now,
                leadAgentId: input.leadAgentId,
                leadSessionID: input.leadSessionID,
                members: [
                  {
                    agentId: input.leadAgentId,
                    name: "team-lead",
                    agentType: input.leadAgentType,
                    ...(input.model ? { model: input.model } : {}),
                    sessionID: input.leadSessionID,
                    cwd: input.cwd,
                    joinedAt: now,
                    status: "active",
                  },
                ],
              }
              yield* fs.ensureDir(teamDirectory(name)).pipe(Effect.orDie)
              yield* write(teamFile(name), info)
              initializedSessions.add(sessionKey(input.leadSessionID))
              // Cached task lists still use the pre-membership Session identity.
              yield* invalidateTaskLists([input.leadSessionID, name])
              return { info, path: teamFile(name) }
            }),
          )
        }),
      )
    })

    const findByLeadSession = Effect.fn("TeamStore.findByLeadSession")(function* (sessionID: string) {
      return (yield* list()).find((team) => team.leadSessionID === sessionID)
    })

    const findBySession = Effect.fn("TeamStore.findBySession")(function* (sessionID: string) {
      return (yield* list()).find((team) => team.members.some((member) => member.sessionID === sessionID))
    })

    const update = Effect.fn("TeamStore.update")(function* (name: string, update: (info: Info) => Info) {
      return yield* withLock(
        name,
        Effect.gen(function* () {
          const current = yield* read(name)
          if (!current) return
          const next = update(current)
          yield* write(teamFile(name), next)
          return next
        }),
      )
    })

    const addMember = Effect.fn("TeamStore.addMember")(function* (input: Parameters<Interface["addMember"]>[0]) {
      const team = yield* update(input.teamName, (current) => {
        if (closedSessions.has(sessionKey(current.leadSessionID))) throw new Error("Team runtime is closed")
        const previous = current.members.find((member) =>
          input.requestedName === undefined
            ? member.agentId === input.member.agentId
            : input.member.sessionID !== undefined && member.sessionID === input.member.sessionID,
        )
        if (previous && previous.sessionID !== input.member.sessionID)
          throw new Error(`Teammate "${previous.name}" already belongs to another session`)
        const name =
          previous?.name ??
          (input.requestedName === undefined ? input.member.name : availableMemberName(current, input.requestedName))
        const agentId =
          previous?.agentId ?? (input.requestedName === undefined ? input.member.agentId : `${name}@${current.name}`)
        if (
          current.members.some(
            (member) => member.agentId !== agentId && sanitize(member.name).toLowerCase() === sanitize(name).toLowerCase(),
          )
        )
          throw new Error(`Teammate name "${name}" is already registered`)
        return {
          ...current,
          members: [
            ...current.members.filter((member) => member.agentId !== agentId),
            { ...input.member, name, agentId },
          ],
        }
      })
      if (team) {
        const binding = taskBinding((yield* sessionRecord(team.leadSessionID))?.metadata)
        if (binding?.teamName === team.name && input.member.sessionID)
          yield* bindSession(input.member.sessionID, binding)
        yield* invalidateTaskLists([
          ...(input.member.sessionID ? [input.member.sessionID] : []),
          team.name,
          ...(binding?.teamName === team.name ? [binding.listID] : []),
        ])
      }
      return team
    })

    const allocateMemberName = Effect.fn("TeamStore.allocateMemberName")(function* (input) {
      const team = yield* read(input.teamName)
      if (!team) return yield* Effect.die(new Error(`Team "${input.teamName}" does not exist`))
      return availableMemberName(team, input.requested)
    })

    const setMemberStatus = Effect.fn("TeamStore.setMemberStatus")(function* (
      input: Parameters<Interface["setMemberStatus"]>[0],
    ) {
      return yield* update(input.teamName, (current) => ({
        ...current,
        members: current.members.map((member) =>
          member.agentId === input.agentId ? { ...member, status: input.status } : member,
        ),
      }))
    })

    const remove: Interface["delete"] = Effect.fn("TeamStore.delete")(function* (name) {
      return yield* withLock(
        name,
        Effect.gen(function* () {
          const current = yield* read(name)
          if (!current) return { deleted: false, activeMembers: [] }
          const activeMembers = current.members
            .filter((member) => member.name !== "team-lead" && member.status === "active")
            .map((member) => member.name)
          if (activeMembers.length > 0) return { deleted: false, activeMembers }
          yield* fs.remove(teamDirectory(name), { recursive: true }).pipe(Effect.orDie)
          initializedSessions.delete(sessionKey(current.leadSessionID))
          yield* invalidateTaskLists([
            current.name,
            ...current.members.flatMap((member) => (member.sessionID ? [member.sessionID] : [])),
          ])
          return { deleted: true, activeMembers: [] }
        }),
      )
    })

    const send: Interface["send"] = Effect.fn("TeamStore.send")(function* (input) {
      const id = input.id ?? randomUUID()
      if (!/^[A-Za-z0-9_-]+$/.test(id)) return yield* new MessageConflict({ message: "Invalid Team message ID" })
      return yield* Effect.scoped(
        Effect.gen(function* () {
          yield* flock.acquire(`team:${sanitize(input.teamName)}`).pipe(Effect.orDie)
          const team = yield* read(input.teamName)
          if (!team) return yield* Effect.die(new Error(`Team "${input.teamName}" does not exist`))
          if (closedSessions.has(sessionKey(team.leadSessionID)))
            return yield* new MessageConflict({ message: "Team runtime is closed" })
          const message: Message = {
            id,
            teamName: team.name,
            from: input.from,
            to: input.to,
            text: input.text,
            ...(input.summary ? { summary: input.summary } : {}),
            timestamp: new Date().toISOString(),
            type: input.type ?? "message",
          }
          const file = path.join(mailboxDirectory(team.name, input.to), `${id}.json`)
          const saved = yield* fs.readJson(file).pipe(Effect.option)
          if (Option.isSome(saved)) {
            const previous = Option.getOrUndefined(Schema.decodeUnknownOption(Message)(saved.value))
            if (
              !previous ||
              previous.id !== id ||
              previous.teamName !== message.teamName ||
              previous.from !== message.from ||
              previous.to !== message.to ||
              previous.text !== message.text ||
              previous.summary !== message.summary ||
              previous.type !== message.type
            )
              return yield* new MessageConflict({
                message: `Team message "${id}" was already sent with different content`,
              })
            return previous
          }
          yield* write(file, message)
          return message
        }),
      )
    })

    const listMessages: Interface["listMessages"] = Effect.fn("TeamStore.listMessages")(function* (input) {
      const team = yield* read(input.teamName)
      if (!team) return []
      const entries = yield* fs
        .readDirectoryEntries(mailboxDirectory(team.name, input.recipient))
        .pipe(Effect.catch(() => Effect.succeed([])))
      const messages = yield* Effect.forEach(
        entries.filter((entry) => entry.type === "file" && entry.name.endsWith(".json")),
        (entry) =>
          fs.readJson(path.join(mailboxDirectory(team.name, input.recipient), entry.name)).pipe(
            Effect.map((value) => Option.getOrUndefined(Schema.decodeUnknownOption(Message)(value))),
            Effect.catch(() => Effect.succeed(undefined)),
          ),
      )
      return messages
        .flatMap((message) => (message?.teamName === team.name && message.to === input.recipient ? [message] : []))
        .toSorted((left, right) => left.timestamp.localeCompare(right.timestamp))
    })

    return {
      runtimeClosed: (sessionID) => Effect.sync(() => closedSessions.has(sessionKey(sessionID))),
      activateSessionRuntime: (sessionID) =>
        runtimeMutex.withLock(sessionKey(sessionID))(
          Effect.sync(() => {
            closedSessions.delete(sessionKey(sessionID))
          }),
        ),
      withRuntimeAdmission,
      ensureSession,
      clearSessionRuntime,
      create,
      get: read,
      findByLeadSession,
      findBySession,
      list,
      delete: remove,
      addMember,
      allocateMemberName,
      setMemberStatus,
      send,
      listMessages,
    }
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Global.node, FSUtil.node, EffectFlock.node, EventV2.node, Database.node, SessionProjector.node],
})

function availableMemberName(team: Info, requested: string) {
  const base = requested.trim().replaceAll("@", "-")
  if (!base) throw new Error("Teammate name must not be empty")
  const existing = new Set(team.members.map((member) => sanitize(member.name).toLowerCase()))
  if (!existing.has(sanitize(base).toLowerCase())) return base
  const next = Array.from({ length: team.members.length + 1 }, (_, index) => `${base}-${index + 2}`).find(
    (candidate) => !existing.has(sanitize(candidate).toLowerCase()),
  )
  if (!next) throw new Error("Unable to allocate teammate name")
  return next
}

function sanitize(value: string) {
  return value.trim().replace(/[^A-Za-z0-9_-]/g, "-")
}
