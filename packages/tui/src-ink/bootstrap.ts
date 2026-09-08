import { createOpencodeClient } from "@opencode-ai/sdk/v2"

type Client = ReturnType<typeof createOpencodeClient>

export function bootstrap(client: Client) {
  const permissionSources = "permissionSource" in client.config && client.config.permissionSource
    ? Promise.all(
        (["userSettings", "projectSettings", "localSettings"] as const).map((source) =>
          client.config.permissionSource.get({ source }, { throwOnError: true }),
        ),
      )
    : Promise.resolve([])
  return {
    commands: client.command.list({}, { throwOnError: true }),
    skills: client.v2.skill.list({}, { throwOnError: true }),
    core: Promise.all([
      client.config.providers({}, { throwOnError: true }),
      client.app.agents({}, { throwOnError: true }),
      client.session.list({ start: Date.now() - 30 * 24 * 60 * 60 * 1000, limit: 200 }),
      client.session.status(),
      client.permission.list(),
      client.question.list(),
      permissionSources,
    ]),
  }
}
