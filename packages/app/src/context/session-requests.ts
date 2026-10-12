import type { PermissionRequest, QuestionRequest, Session, StodexClient } from "@stodex-ai/sdk/v2/client"
import { retry } from "@stodex-ai/core/util/retry"
import { pathKey } from "@/utils/path-key"
import { adaptV2PermissionRequest, adaptV2QuestionRequest } from "./session-v2-messages"

export function createSessionRequests(input: {
  client: StodexClient
  v2: boolean
  apply: (event: { type: string; properties?: unknown }) => void
  permissions: () => Record<string, PermissionRequest[]>
  questions: () => Record<string, QuestionRequest[]>
  peek: (id: string) => Session | undefined
  remember: (session: Session) => void
  resolve: (id: string) => Promise<Session>
  setPermissions: (id: string, items: PermissionRequest[]) => void
  setQuestions: (id: string, items: QuestionRequest[]) => void
}) {
  const permissions = new Set<string>()
  const questions = new Set<string>()
  const loads = new Set<{
    changes: Map<string, PermissionRequest | QuestionRequest | null>
    deleted: Set<string>
  }>()
  const pending = new Map<string, { abort: AbortController; promise: Promise<void> }>()
  const lifetime = { alive: true }
  const observe = (event: { type: string; properties?: unknown }) => {
    const value = event.properties
    if (!value || typeof value !== "object") return
    if (
      event.type === "session.deleted" &&
      "info" in value &&
      value.info &&
      typeof value.info === "object" &&
      "id" in value.info &&
      typeof value.info.id === "string"
    ) {
      const id = value.info.id
      loads.forEach((load) => load.deleted.add(id))
    }
    if (event.type === "permission.v2.asked" && "id" in value && typeof value.id === "string") permissions.add(value.id)
    if (event.type === "question.v2.asked" && "id" in value && typeof value.id === "string") questions.add(value.id)
    if (event.type === "permission.asked" || event.type === "question.asked") {
      const request = value as PermissionRequest | QuestionRequest
      loads.forEach((load) => load.changes.set(request.id, request))
    }
    if (
      (event.type === "permission.replied" ||
        event.type === "permission.v2.replied" ||
        event.type === "question.replied" ||
        event.type === "question.rejected" ||
        event.type === "question.v2.replied" ||
        event.type === "question.v2.rejected") &&
      "requestID" in value &&
      typeof value.requestID === "string"
    ) {
      permissions.delete(value.requestID)
      questions.delete(value.requestID)
      loads.forEach((load) => load.changes.set(value.requestID as string, null))
    }
  }
  const load = (directory: string) => {
    if (!lifetime.alive) return Promise.resolve()
    const key = pathKey(directory)
    const active = pending.get(key)
    if (active) return active.promise
    const owner = { abort: new AbortController(), promise: Promise.resolve() }
    const changes = new Map<string, PermissionRequest | QuestionRequest | null>()
    const snapshot = { changes, deleted: new Set<string>() }
    loads.add(snapshot)
    const options = { throwOnError: false as const, signal: owner.abort.signal }
    const read = <T extends { response?: Response; error?: unknown }>(request: () => Promise<T>) => {
      const attempt = { status: 0 }
      return retry(
        async () => {
          owner.abort.signal.throwIfAborted()
          attempt.status = 0
          const result = await request()
          attempt.status = result.response?.status ?? 0
          if (result.error) throw result.error
          return result
        },
        {
          attempts: 3,
          retryIf: () =>
            !owner.abort.signal.aborted &&
            (attempt.status === 0 || attempt.status === 408 || attempt.status === 429 || attempt.status >= 500),
        },
      )
    }
    owner.promise = Promise.all([
      read(() => input.client.permission.list({ directory }, options)),
      read(() => input.client.question.list({ directory }, options)),
      input.v2 ? read(() => input.client.v2.permission.request.list({ location: { directory } }, options)) : undefined,
      input.v2 ? read(() => input.client.v2.question.request.list({ location: { directory } }, options)) : undefined,
    ])
      .then(async ([legacyPermissions, legacyQuestions, v2Permissions, v2Questions]) => {
        if (owner.abort.signal.aborted) return
        const fetchedPermissions = v2Permissions?.data?.data?.map(adaptV2PermissionRequest) ?? []
        const fetchedQuestions = v2Questions?.data?.data?.map(adaptV2QuestionRequest) ?? []
        const items = new Map<string, PermissionRequest | QuestionRequest>(
          [
            ...(legacyPermissions.data ?? []),
            ...(legacyQuestions.data ?? []),
            ...fetchedPermissions,
            ...fetchedQuestions,
          ].map((item) => [item.id, item]),
        )
        const sessions = new Map<string, Session>()
        const lookups = new Map<string, Promise<Session>>()
        const lookup = (id: string) => {
          const cached = input.peek(id)
          if (cached) return Promise.resolve(cached)
          const pending = lookups.get(id)
          if (pending) return pending
          // Preserve HTTP errors and owner cancellation, unlike the resolver's
          // not-found fallback. Publish metadata only after the snapshot is ready.
          const request = read(() => input.client.session.get({ sessionID: id }, options)).then((result) => {
            if (!result.data) throw new Error(`Session response is missing data: ${id}`)
            return input.peek(id) ?? result.data
          })
          lookups.set(id, request)
          return request
        }
        const hydrate = async (id: string) => {
          const seen = new Set<string>()
          let next: string | undefined = id
          while (next && !snapshot.deleted.has(next)) {
            if (seen.has(next)) throw new Error(`Session parent cycle: ${next}`)
            seen.add(next)
            const session = await lookup(next)
            sessions.set(next, session)
            next = session.parentID
          }
        }
        await Promise.all(
          [
            ...new Set([
              ...[...items.values()].map((item) => item.sessionID),
              ...Object.keys(input.permissions()),
              ...Object.keys(input.questions()),
            ]),
          ].map(hydrate),
        )
        // Live metadata can change a child's parent while an ancestor GET is
        // pending. Complete that newer chain before publishing the snapshot.
        for (;;) {
          owner.abort.signal.throwIfAborted()
          const missing = [...sessions].flatMap(([id, session]) => {
            const parent = (input.peek(id) ?? session).parentID
            return parent && !sessions.has(parent) && !snapshot.deleted.has(parent) ? [parent] : []
          })
          if (!missing.length) break
          await Promise.all([...new Set(missing)].map(hydrate))
        }
        if (owner.abort.signal.aborted) return
        // A deleted request owner or ancestor cannot be revived by this older
        // snapshot, even if its metadata response arrived after the deletion.
        const visible = (id: string) => {
          const seen = new Set<string>()
          let next: string | undefined = id
          while (next && !seen.has(next)) {
            if (snapshot.deleted.has(next)) return false
            seen.add(next)
            next = (input.peek(next) ?? sessions.get(next))?.parentID
          }
          return true
        }
        fetchedPermissions.forEach((item) => {
          if (changes.get(item.id) !== null && visible(item.sessionID)) permissions.add(item.id)
        })
        fetchedQuestions.forEach((item) => {
          if (changes.get(item.id) !== null && visible(item.sessionID)) questions.add(item.id)
        })
        changes.forEach((item, id) => {
          if (item) {
            items.set(id, item)
            return
          }
          items.delete(id)
        })
        sessions.forEach((session, id) => {
          if (pathKey((input.peek(id) ?? session).directory) !== key || !visible(id)) return
          const values = [...items.values()]
            .filter((item) => item.sessionID === id)
            .sort((a, b) => a.id.localeCompare(b.id))
          input.setPermissions(
            id,
            values.filter((item): item is PermissionRequest => "permission" in item),
          )
          input.setQuestions(
            id,
            values.filter((item): item is QuestionRequest => "questions" in item),
          )
        })
        // A request alone cannot connect a cold child to the host dock. Seed
        // its ancestry without replacing newer live session updates.
        sessions.forEach((session, id) => {
          if (!input.peek(id) && visible(id)) input.remember(session)
        })
      })
      .catch((error: unknown) => {
        if (!owner.abort.signal.aborted) throw error
      })
      .finally(() => {
        owner.abort.abort()
        loads.delete(snapshot)
        if (pending.get(key) === owner) pending.delete(key)
      })
    pending.set(key, owner)
    return owner.promise
  }
  return {
    enabled: input.v2,
    observe,
    load,
    clear(directory: string) {
      const key = pathKey(directory)
      pending.get(key)?.abort.abort()
      pending.delete(key)
    },
    dispose() {
      lifetime.alive = false
      pending.forEach((owner) => owner.abort.abort())
      pending.clear()
    },
    async permission(sessionID: string, requestID: string, reply: "once" | "always" | "reject") {
      await (permissions.has(requestID)
        ? input.client.v2.session.permission.reply({ sessionID, requestID, reply }, { throwOnError: true })
        : input.client.permission.respond(
            {
              sessionID,
              permissionID: requestID,
              response: reply,
              directory: (await input.resolve(sessionID)).directory,
            },
            { throwOnError: true },
          ))
      input.apply({ type: "permission.replied", properties: { sessionID, requestID } })
    },
    async question(sessionID: string, requestID: string, answers?: string[][]) {
      const directory = questions.has(requestID) ? undefined : (await input.resolve(sessionID)).directory
      await (questions.has(requestID)
        ? answers
          ? input.client.v2.session.question.reply(
              { sessionID, requestID, questionV2Reply: { answers } },
              { throwOnError: true },
            )
          : input.client.v2.session.question.reject({ sessionID, requestID }, { throwOnError: true })
        : answers
          ? input.client.question.reply({ requestID, answers, directory }, { throwOnError: true })
          : input.client.question.reject({ requestID, directory }, { throwOnError: true }))
      input.apply({ type: answers ? "question.replied" : "question.rejected", properties: { sessionID, requestID } })
    },
  }
}
