export * as ConfigClaudeSettings from "./claude-settings"

type Behavior = "allow" | "ask" | "deny"

export function v1(input: unknown) {
  const settings = record(input)
  if (!settings)
    return input
  const permissions = permissionRules(settings.permissions)
  const mode = permissionMode(record(settings.permissions)?.defaultMode)
  return {
    model: string(settings.model),
    allowedMcpServers: settings.allowedMcpServers,
    deniedMcpServers: settings.deniedMcpServers,
    allowManagedMcpServersOnly: boolean(settings.allowManagedMcpServersOnly),
    default_agent: string(settings.agent),
    shell: shell(settings.defaultShell),
    permission: permissions.reduce<Record<string, Record<string, Behavior>>>((result, rule) => {
      Object.defineProperty(result, rule.action, {
        value: {
          ...(Object.hasOwn(result, rule.action) ? result[rule.action] : {}),
          [rule.resource]: rule.effect,
        },
        enumerable: true,
        configurable: true,
        writable: true,
      })
      return result
    }, {}),
    permission_mode: mode,
    autoMemoryEnabled: boolean(settings.autoMemoryEnabled),
    autoMemoryDirectory: string(settings.autoMemoryDirectory),
    autoDreamEnabled: boolean(settings.autoDreamEnabled),
    disableAllHooks: boolean(settings.disableAllHooks),
    statusLine: statusLine(settings.statusLine),
    instructions: stringArray(settings.instructions),
  }
}

export function v2(input: unknown) {
  const settings = record(input)
  if (!settings)
    return input
  return {
    crossSessionInbound: settings.crossSessionInbound,
    allowedMcpServers: settings.allowedMcpServers,
    deniedMcpServers: settings.deniedMcpServers,
    allowManagedMcpServersOnly: boolean(settings.allowManagedMcpServersOnly),
    dialogExpiry: string(settings.dialogExpiry),
    model: string(settings.model),
    default_agent: string(settings.agent),
    shell: shell(settings.defaultShell),
    permissions: permissionRules(settings.permissions),
    outputStyle: string(settings.outputStyle),
    disableAllHooks: boolean(settings.disableAllHooks),
    statusLine: statusLine(settings.statusLine),
    autoMemoryEnabled: boolean(settings.autoMemoryEnabled),
    autoMemoryDirectory: string(settings.autoMemoryDirectory),
    autoDreamEnabled: boolean(settings.autoDreamEnabled),
    hooks: settings.hooks,
    allowedHttpHookUrls: stringArray(settings.allowedHttpHookUrls),
    httpHookAllowedEnvVars: stringArray(settings.httpHookAllowedEnvVars),
    claudeMdExcludes: stringArray(settings.claudeMdExcludes),
    instructions: stringArray(settings.instructions),
  }
}

export function additionalDirectories(input: unknown) {
  return stringArray(record(record(input)?.permissions)?.additionalDirectories) ?? []
}

export function additionalDirectoriesFromEnvironment() {
  const value = process.env.STODEX_CLAUDE_ADD_DIRS
  if (!value) return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === "string")
  } catch {
    return []
  }
}

function permissionRules(input: unknown) {
  const permissions = record(input)
  if (!permissions) return []
  return (["allow", "ask", "deny"] as const).flatMap((effect) =>
    (stringArray(permissions[effect]) ?? []).flatMap((value) => {
      const match = /^([^()]+?)(?:\((.*)\))?$/.exec(value)
      if (!match) return []
      const action = tool(match[1].trim())
      const resource = match[2]
      if (resource === undefined) return [{ action, resource: "*", effect }]
      if (!resource.endsWith(":*")) return [{ action, resource, effect }]
      const prefix = resource.slice(0, -2)
      return [
        { action, resource: prefix, effect },
        { action, resource: `${prefix} *`, effect },
      ]
    }),
  )
}

function tool(value: string) {
  const aliases: Record<string, string> = {
    Agent: "task",
    AskUserQuestion: "question",
    Bash: "bash",
    Edit: "edit",
    ExitPlanMode: "plan_exit",
    Glob: "glob",
    Grep: "grep",
    KillShell: "task_stop",
    NotebookEdit: "notebook_edit",
    Read: "read",
    Skill: "skill",
    TodoWrite: "todowrite",
    WebFetch: "webfetch",
    WebSearch: "websearch",
    Write: "write",
  }
  return Object.hasOwn(aliases, value) ? aliases[value] : value
}

function permissionMode(input: unknown) {
  if (
    input === "acceptEdits" ||
    input === "bypassPermissions" ||
    input === "default" ||
    input === "dontAsk" ||
    input === "plan"
  )
    return input
}

function shell(input: unknown) {
  if (input === "bash") return "bash"
  if (input === "powershell") return "powershell"
}

function record(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return
  return input as Record<string, unknown>
}

function string(input: unknown) {
  return typeof input === "string" ? input : undefined
}

function boolean(input: unknown) {
  return typeof input === "boolean" ? input : undefined
}

function statusLine(input: unknown) {
  const value = record(input)
  if (value?.type !== "command" || typeof value.command !== "string") return
  return {
    type: "command" as const,
    command: value.command,
    padding: typeof value.padding === "number" ? value.padding : undefined,
  }
}

function stringArray(input: unknown) {
  if (!Array.isArray(input)) return undefined
  return input.filter((item): item is string => typeof item === "string")
}
