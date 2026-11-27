export * as ConfigAgentPlugin from "./agent"

import { define } from "../../plugin/internal"
import path from "path"
import { Effect, Option, Schema } from "effect"
import { AgentV2 } from "../../agent"
import { Config } from "../../config"
import { ConfigAgent } from "../agent"
import { ConfigHook } from "../hook"
import { ConfigMarkdown } from "../markdown"
import { FSUtil } from "../../fs-util"
import { ModelV2 } from "../../model"
import { ConfigAgentV1 } from "../../v1/config/agent"
import { ConfigMigrateV1 } from "../../v1/config/migrate"
import { Global } from "../../global"
import { personalPluginId } from "../../plugin/marketplace"
import { PermissionV2 } from "../../permission"
import type { LocationMutation } from "../../location-mutation"
import type { ReadTool } from "../../tool/read"
import type { EditTool } from "../../tool/edit"

const legacySources = [
  { pattern: "{agent,agents}/**/*.md", primary: false },
  { pattern: "{mode,modes}/*.md", primary: true },
] as const
const decodeAgent = Schema.decodeUnknownOption(ConfigAgent.Info)
const decodeLegacyAgent = Schema.decodeUnknownOption(ConfigAgentV1.Info)
const decodeConfig = Schema.decodeUnknownOption(Config.Info)
type PathAction =
  | LocationMutation.ExternalDirectoryAuthorization["action"]
  | typeof ReadTool.name
  | typeof EditTool.name
const pathActions = ["external_directory", "read", "edit"] as const satisfies readonly PathAction[]
const agentKeys = new Set([
  "name",
  "model",
  "permissionMode",
  "tools",
  "disallowedTools",
  "skills",
  "mcpServers",
  "variant",
  "request",
  "system",
  "description",
  "mode",
  "hidden",
  "color",
  "steps",
  "memory",
  "background",
  "isolation",
  "disabled",
  "permissions",
  "hooks",
])

export const Plugin = define({
  id: "config-agent",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    yield* ctx.agent.transform(
      Effect.fn(function* (draft) {
        const documents = yield* Effect.forEach(yield* config.entries(), (entry) => {
          if (entry.type === "document") return Effect.succeed([entry])
          return Effect.gen(function* () {
            const files = yield* discover(fs, entry.path)
            return yield* Effect.forEach(files, (file) =>
              fs.readFileStringSafe(file.filepath).pipe(
                Effect.map((content) => (content ? decode(file, content) : undefined)),
                Effect.catch(() => Effect.succeed(undefined)),
              ),
              { concurrency: 4 },
            ).pipe(
              Effect.map((documents) =>
                documents.filter((document): document is Config.Document => document !== undefined),
              ),
            )
          })
        }, { concurrency: 4 }).pipe(Effect.map((documents) => documents.flat()))
        const definitions = new Map(
          documents
            .filter((document) => document.path?.endsWith(".md"))
            .flatMap((document) => Object.keys(document.info.agents ?? {}).map((id) => [id, document] as const)),
        )
        const permissions = expandPermissions(
          documents.flatMap((document) => document.info.permissions ?? []),
          global.home,
        )
        const configuredDefault = Config.latest(documents, "default_agent")
        if (configuredDefault !== undefined) draft.default(AgentV2.ID.make(configuredDefault))
        for (const current of draft.list()) {
          draft.update(current.id, (agent) => agent.permissions.push(...permissions))
        }

        for (const document of documents) {
          for (const [id, item] of Object.entries(document.info.agents ?? {})) {
            if (document.path?.endsWith(".md") && definitions.get(id) !== document)
              continue
            const agentID = AgentV2.ID.make(id)
            if (item.disabled) {
              draft.remove(agentID)
              continue
            }

            const exists = draft.get(agentID) !== undefined
            draft.update(agentID, (agent) => {
              if (!exists) agent.permissions.push(...permissions)
              if (item.model !== undefined) {
                agent.modelSetting = item.model.includes("/") ? undefined : item.model
                const model = item.model.includes("/") ? ModelV2.parse(item.model) : undefined
                agent.model = model
                  ? { id: model.modelID, providerID: model.providerID, variant: agent.model?.variant }
                  : undefined
              }
              agent.definitionSource = document.path
                ? {
                    kind: personalPluginId(global.data, path.dirname(document.path)) ? "plugin" : [global.config, path.join(global.home, ".claude")].some((directory) => {
                      const relative = path.relative(directory, document.path!)
                      return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
                    })
                      ? "user"
                      : "project",
                    path: document.path,
                  }
                : { kind: "inline" }
              if (item.permissionMode !== undefined) agent.permissionMode = item.permissionMode
              if (item.tools !== undefined) agent.tools = [...item.tools]
              if (item.disallowedTools !== undefined) agent.disallowedTools = [...item.disallowedTools]
              if (item.skills !== undefined) agent.skills = [...item.skills]
              if (item.mcpServers !== undefined)
                agent.mcpServers = item.mcpServers.map((entry) =>
                  typeof entry === "string"
                    ? entry
                    : Object.fromEntries(
                        Object.entries(entry).map(([name, server]) => [
                          name,
                          "command" in server
                            ? { ...server, args: server.args && [...server.args], env: server.env && { ...server.env } }
                            : {
                                ...server,
                                headers: server.headers && { ...server.headers },
                                oauth: server.oauth && { ...server.oauth },
                              },
                        ]),
                      ),
                )
              if (item.variant !== undefined && agent.model !== undefined) {
                agent.model.variant = ModelV2.VariantID.make(item.variant)
              }
              if (item.request !== undefined) {
                Object.assign(agent.request.headers, item.request.headers ?? {})
                Object.assign(agent.request.body, item.request.body ?? {})
              }
              if (item.system !== undefined) agent.system = item.system
              if (item.description !== undefined) agent.description = item.description
              if (item.mode !== undefined) agent.mode = item.mode
              if (item.hidden !== undefined) agent.hidden = item.hidden
              if (item.color !== undefined) agent.color = item.color
              if (item.steps !== undefined) agent.steps = item.steps
              if (item.memory !== undefined) agent.memory = item.memory
              if (item.background !== undefined) agent.background = item.background
              if (item.isolation !== undefined) agent.isolation = item.isolation
              if (item.permissions !== undefined) {
                agent.permissions.push(...expandPermissions(item.permissions, global.home))
              }
              if (item.hooks !== undefined)
                agent.hooks = Object.fromEntries(
                  Object.entries(item.hooks).map(([event, matchers]) => [event, copyHookMatchers(matchers)]),
                )
            })
          }
        }
      }),
    )
  }),
})

function copyHookMatchers(matchers: ReadonlyArray<ConfigHook.Matcher> | undefined) {
  return matchers?.map((matcher) => ({
    ...matcher,
    hooks: matcher.hooks.map((hook) =>
      hook.type === "http"
        ? {
            ...hook,
            headers: hook.headers && { ...hook.headers },
            allowedEnvVars: hook.allowedEnvVars && [...hook.allowedEnvVars],
          }
        : { ...hook },
    ),
  }))
}

function expandPermissions(rules: PermissionV2.Ruleset, home: string): PermissionV2.Ruleset {
  // Expand only resources tools resolve as filesystem paths. Bash resources are raw shell text:
  // rewriting `$HOME/private/**` would miss `$HOME/private/key`, and safe expansion needs shell-aware parsing.
  return rules.map((rule) =>
    isPathAction(rule.action) ? { ...rule, resource: expandHome(rule.resource, home) } : rule,
  )
}

function isPathAction(action: string): action is PathAction {
  return pathActions.some((item) => item === action)
}

function expandHome(resource: string, home: string) {
  if (resource.startsWith("~/")) return home + resource.slice(1)
  if (resource === "~") return home
  if (resource === "$HOME") return home
  if (resource.startsWith("$HOME/")) return home + resource.slice(5)
  if (resource.startsWith("$HOME\\")) return home + resource.slice(5)
  return resource
}

function discover(fs: FSUtil.Interface, directory: string) {
  return Effect.forEach(legacySources, (source) =>
    fs
      .glob(source.pattern, { cwd: directory, absolute: true, dot: true, symlink: true })
      .pipe(
        Effect.map((files) => files.toSorted().map((filepath) => ({ directory, filepath, primary: source.primary }))),
      ),
    { concurrency: 4 },
  ).pipe(
    Effect.map((files) => files.flat()),
    Effect.catch(() => Effect.succeed([])),
  )
}

function decode(file: { directory: string; filepath: string; primary: boolean }, content: string) {
  const markdown = ConfigMarkdown.parseOption(content)
  if (!markdown) return
  const filename = path
    .relative(file.directory, file.filepath)
    .replaceAll("\\", "/")
    .replace(/^(agent|agents|mode|modes)\//, "")
    .replace(/\.md$/, "")
  const name =
    typeof markdown.data.name === "string" && markdown.data.name.trim() ? markdown.data.name.trim() : filename
  const body = markdown.content.trim()
  const data = Object.fromEntries(
    Object.entries(markdown.data).filter(([key]) => key !== "definitionSource" && key !== "modelSetting"),
  )
  const legacy =
    (data.tools !== undefined && typeof data.tools === "object" && !Array.isArray(data.tools)) ||
    Object.keys(data).some((key) => !agentKeys.has(key))
  const agent = Option.getOrUndefined(
    legacy
      ? Option.map(
          decodeLegacyAgent({ name, ...data, prompt: body }, { errors: "all", propertyOrder: "original" }),
          ConfigMigrateV1.migrateAgent,
        )
      : decodeAgent({ ...data, system: body }, { errors: "all", propertyOrder: "original" }),
  )
  if (!agent) return
  const info = Option.getOrUndefined(
    decodeConfig({
      agents: { [name]: file.primary ? { ...agent, mode: "primary" } : agent },
    }),
  )
  if (!info) return
  return new Config.Document({ type: "document", path: file.filepath, info })
}
