import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import type { Session } from "@opencode-ai/sdk/v2"

type Client = ReturnType<typeof createOpencodeClient>

export function loadBootstrapCore(client: Client, onStatusRequest?: () => void, signal?: AbortSignal, target?: Session | Promise<Session>) {
  const sessions = target
    ? Promise.resolve(target).then(session =>
      client.session.children({ sessionID: session.id, includeForkTranscript: "false" }, { throwOnError: true, signal })
        .then(result => ({ ...result, data: [session, ...result.data] })))
    : client.session.list({ start: Date.now() - 30 * 24 * 60 * 60 * 1000, limit: 200, includeForkTranscript: "false" }, { throwOnError: true, signal })
  const permissionSources = "permissionSource" in client.config && client.config.permissionSource
    ? Promise.all(
        (["userSettings", "projectSettings", "localSettings"] as const).map((source) =>
          client.config.permissionSource.get({ source }, { throwOnError: true, signal }),
        ),
      )
    : Promise.resolve([])
  return Promise.all([
    client.config.providers({}, { throwOnError: true, signal }),
    client.app.agents({}, { throwOnError: true, signal }),
    sessions,
    // Only a later owner snapshot can invalidate these restored child Tasks.
    sessions.then(() => {
      onStatusRequest?.()
      return client.session.status({}, { throwOnError: true, signal })
    }),
    client.permission.list({}, { throwOnError: true, signal }),
    client.question.list({}, { throwOnError: true, signal }),
    permissionSources,
  ])
}

export function bootstrap(client: Client, onStatusRequest?: () => void, prepared?: Awaited<ReturnType<typeof loadBootstrapCore>>, options?: { sessionID?: string; target?: Promise<Session>; signal?: AbortSignal }) {
  if (prepared) onStatusRequest?.()
  const core = prepared ? Promise.resolve(prepared) : loadBootstrapCore(client, onStatusRequest, options?.signal,
    options?.target ?? (options?.sessionID ? client.session.get({ sessionID: options.sessionID }, { throwOnError: true, signal: options.signal }).then(result => result.data) : undefined))
  return {
    core,
    recentActivity: core.then(() => client.session.recentActivity({}, { throwOnError: true, signal: options?.signal })),
    // MCP prompts and skill discovery must not compete with initial model and
    // permission loading in the worker. They remain independent of each other.
    commands: core.then(() => client.command.list({}, { throwOnError: true, signal: options?.signal })),
    skills: core.then(() => client.v2.skill.list({}, { throwOnError: true, signal: options?.signal })),
  }
}
