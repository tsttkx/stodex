import type { PermissionRequest, QuestionRequest, Session, StodexClient } from "@stodex-ai/sdk/v2/client"
import { adaptV2PermissionRequest, adaptV2QuestionRequest } from "./session-v2-messages"

export function createSessionRequests(input: {
  client: StodexClient
  v2: boolean
  apply: (event: { type: string; properties?: unknown }) => void
  permissions: () => Record<string, PermissionRequest[]>
  questions: () => Record<string, QuestionRequest[]>
  resolve: (id: string) => Promise<Session>
  setPermissions: (id: string, items: PermissionRequest[]) => void
  setQuestions: (id: string, items: QuestionRequest[]) => void
}) {
  const permissions = new Set<string>()
  const questions = new Set<string>()
  const loads = new Set<Map<string, PermissionRequest | QuestionRequest | null>>()
  const pending = new Map<string, Promise<void>>()
  const observe = (event: { type: string; properties?: unknown }) => {
    const value = event.properties
    if (!value || typeof value !== "object") return
    if (event.type === "permission.v2.asked" && "id" in value && typeof value.id === "string") permissions.add(value.id)
    if (event.type === "question.v2.asked" && "id" in value && typeof value.id === "string") questions.add(value.id)
    if (event.type === "permission.asked" || event.type === "question.asked") {
      const request = value as PermissionRequest | QuestionRequest
      loads.forEach((load) => load.set(request.id, request))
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
      loads.forEach((load) => load.set(value.requestID as string, null))
    }
  }
  const load = (directory: string) => {
    const active = pending.get(directory)
    if (active) return active
    const changes = new Map<string, PermissionRequest | QuestionRequest | null>()
    loads.add(changes)
    const request = Promise.all([
      input.client.permission.list({ directory }, { throwOnError: true }),
      input.client.question.list({ directory }, { throwOnError: true }),
      input.v2
        ? input.client.v2.permission.request.list({ location: { directory } }, { throwOnError: true })
        : undefined,
      input.v2 ? input.client.v2.question.request.list({ location: { directory } }, { throwOnError: true }) : undefined,
    ])
      .then(async ([legacyPermissions, legacyQuestions, v2Permissions, v2Questions]) => {
        const fetchedPermissions = v2Permissions?.data?.data?.map(adaptV2PermissionRequest) ?? []
        const fetchedQuestions = v2Questions?.data?.data?.map(adaptV2QuestionRequest) ?? []
        fetchedPermissions.forEach((item) => {
          if (changes.get(item.id) !== null) permissions.add(item.id)
        })
        fetchedQuestions.forEach((item) => {
          if (changes.get(item.id) !== null) questions.add(item.id)
        })
        const items = new Map<string, PermissionRequest | QuestionRequest>(
          [
            ...(legacyPermissions.data ?? []),
            ...(legacyQuestions.data ?? []),
            ...fetchedPermissions,
            ...fetchedQuestions,
          ].map((item) => [item.id, item]),
        )
        const sessions = new Map(
          await Promise.all(
            [
              ...new Set([
                ...[...items.values()].map((item) => item.sessionID),
                ...Object.keys(input.permissions()),
                ...Object.keys(input.questions()),
              ]),
            ].map(async (id) => [id, await input.resolve(id)] as const),
          ),
        )
        changes.forEach((item, id) => {
          if (item) {
            items.set(id, item)
            return
          }
          items.delete(id)
        })
        sessions.forEach((session, id) => {
          if (session.directory !== directory) return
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
      })
      .finally(() => {
        loads.delete(changes)
        pending.delete(directory)
      })
    pending.set(directory, request)
    return request
  }
  return {
    enabled: input.v2,
    observe,
    load,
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
