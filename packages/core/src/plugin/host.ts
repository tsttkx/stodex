export * as PluginHost from "./host"

import type { PluginContext as Interface } from "@opencode-ai/plugin/v2/effect"
import type { Definition } from "@opencode-ai/plugin/v2/effect/tool"
import type { SkillV2Source } from "@opencode-ai/sdk/v2/types"
import { ToolFailure } from "@opencode-ai/llm"
import { Effect, Exit, Option, Schema, Scope } from "effect"
import { AgentV2 } from "../agent"
import { AISDK } from "../aisdk"
import { Catalog } from "../catalog"
import { CommandV2 } from "../command"
import { Credential } from "../credential"
import { Integration } from "../integration"
import { Hook } from "../hook"
import { Location } from "../location"
import { ModelV2 } from "../model"
import { PluginV2 } from "../plugin"
import { SessionPlugin } from "./session"
import { ProviderV2 } from "../provider"
import { PermissionV2 } from "../permission"
import { Reference } from "../reference"
import type { DeepMutable } from "../schema"
import { SkillV2 } from "../skill"
import { Tool } from "../tool/tool"
import { Tools } from "../tool/tools"

const mutable = <T>(value: T) => value as DeepMutable<T>

export const make = Effect.fn("PluginHost.make")(function* (plugin: PluginV2.Interface) {
  const agents = yield* AgentV2.Service
  const aisdk = yield* AISDK.Service
  const catalog = yield* Catalog.Service
  const commands = yield* CommandV2.Service
  const integration = yield* Integration.Service
  const hooks = yield* Hook.Service
  const location = yield* Location.Service
  const permission = Option.getOrUndefined(yield* Effect.serviceOption(PermissionV2.Service))
  const reference = yield* Reference.Service
  const skill = yield* SkillV2.Service
  const session = (yield* SessionPlugin.Service).at(location)
  const tools = Option.getOrUndefined(yield* Effect.serviceOption(Tools.Service))

  return {
    options: {},
    agent: {
      reload: agents.reload,
      transform: (callback) =>
        agents.transform((draft) =>
          callback({
            list: () => mutable(draft.list()),
            get: (id) => mutable(draft.get(AgentV2.ID.make(id))),
            default: (id) => draft.default(id === undefined ? undefined : AgentV2.ID.make(id)),
            update: (id, update) => draft.update(AgentV2.ID.make(id), update),
            remove: (id) => draft.remove(AgentV2.ID.make(id)),
          }),
        ),
    },
    aisdk: {
      sdk: (callback) =>
        aisdk.hook.sdk((event) => {
          const output = {
            model: mutable(event.model),
            package: event.package,
            options: event.options,
            sdk: event.sdk,
          }
          const result = callback(output)
          return Effect.suspend(() => (Effect.isEffect(result) ? result : Effect.void)).pipe(
            Effect.tap(() => Effect.sync(() => (event.sdk = output.sdk))),
          )
        }),
      language: (callback) =>
        aisdk.hook.language((event) => {
          const output = {
            model: mutable(event.model),
            sdk: event.sdk,
            options: event.options,
            language: event.language,
          }
          const result = callback(output)
          return Effect.suspend(() => (Effect.isEffect(result) ? result : Effect.void)).pipe(
            Effect.tap(() => Effect.sync(() => (event.language = output.language))),
          )
        }),
    },
    catalog: {
      reload: catalog.reload,
      transform: (callback) =>
        catalog.transform((draft) =>
          callback({
            provider: {
              list: () => mutable(draft.provider.list()),
              get: (id) => mutable(draft.provider.get(ProviderV2.ID.make(id))),
              update: (id, update) => draft.provider.update(ProviderV2.ID.make(id), update),
              remove: (id) => draft.provider.remove(ProviderV2.ID.make(id)),
            },
            model: {
              get: (providerID, modelID) =>
                mutable(draft.model.get(ProviderV2.ID.make(providerID), ModelV2.ID.make(modelID))),
              update: (providerID, modelID, update) =>
                draft.model.update(ProviderV2.ID.make(providerID), ModelV2.ID.make(modelID), update),
              remove: (providerID, modelID) =>
                draft.model.remove(ProviderV2.ID.make(providerID), ModelV2.ID.make(modelID)),
              default: {
                get: draft.model.default.get,
                set: (providerID, modelID) =>
                  draft.model.default.set(ProviderV2.ID.make(providerID), ModelV2.ID.make(modelID)),
              },
            },
          }),
        ),
    },
    command: {
      reload: commands.reload,
      transform: commands.transform,
    },
    integration: {
      reload: integration.reload,
      connection: {
        active: (id) => integration.connection.active(Integration.ID.make(id)),
        resolve: (connection) =>
          integration.connection.resolve(
            connection.type === "credential" ? { ...connection, id: Credential.ID.make(connection.id) } : connection,
          ),
      },
      transform: (callback) =>
        integration.transform((draft) =>
          callback({
            list: () => mutable(draft.list()),
            get: (id) => mutable(draft.get(Integration.ID.make(id))),
            update: (id, update) => draft.update(Integration.ID.make(id), update),
            remove: (id) => draft.remove(Integration.ID.make(id)),
            method: {
              list: (id) => mutable(draft.method.list(Integration.ID.make(id))),
              update: (input) => {
                if ("authorize" in input) {
                  const methodID = Integration.MethodID.make(input.method.id)
                  const refresh = input.refresh
                  draft.method.update({
                    integrationID: Integration.ID.make(input.integrationID),
                    method: { ...input.method, id: methodID },
                    authorize: (inputs) =>
                      input.authorize(inputs).pipe(
                        Effect.map((authorization) => {
                          if (authorization.mode === "auto") {
                            return {
                              ...authorization,
                              callback: authorization.callback.pipe(
                                Effect.map((credential) =>
                                  Credential.OAuth.make({
                                    ...credential,
                                    methodID: Integration.MethodID.make(credential.methodID),
                                  }),
                                ),
                              ),
                            }
                          }
                          return {
                            ...authorization,
                            callback: (code: string) =>
                              authorization.callback(code).pipe(
                                Effect.map((credential) =>
                                  Credential.OAuth.make({
                                    ...credential,
                                    methodID: Integration.MethodID.make(credential.methodID),
                                  }),
                                ),
                              ),
                          }
                        }),
                      ),
                    ...(refresh
                      ? {
                          refresh: (value: Credential.OAuth) =>
                            refresh(value).pipe(
                              Effect.map((next) =>
                                Credential.OAuth.make({
                                  ...next,
                                  methodID: Integration.MethodID.make(next.methodID),
                                }),
                              ),
                            ),
                        }
                      : {}),
                    ...(input.label ? { label: input.label } : {}),
                  })
                  return
                }
                if (input.method.type === "env") {
                  draft.method.update({
                    integrationID: Integration.ID.make(input.integrationID),
                    method: { type: "env", names: input.method.names },
                  })
                  return
                }
                draft.method.update({
                  integrationID: Integration.ID.make(input.integrationID),
                  method: { type: "key", label: input.method.label },
                })
              },
              remove: (id, method) =>
                draft.method.remove(Integration.ID.make(id), Schema.decodeUnknownSync(Integration.Method)(method)),
            },
          }),
        ),
    },
    hook: {
      register: (input) =>
        Effect.gen(function* () {
          const scope = yield* Scope.Scope
          const ids = yield* Effect.forEach(
            (
              [
                "PreToolUse",
                "PostToolUse",
                "PostToolUseFailure",
                "PermissionDenied",
                "PermissionRequest",
                "UserPromptSubmit",
                "Stop",
                "PreCompact",
                "PostCompact",
                "SessionStart",
                "TaskCreated",
                "TaskCompleted",
              ] as const
            ).flatMap((event) => (input[event] ?? []).map((matcher) => ({ event, matcher }))),
            (entry) =>
              hooks.register({
                event: entry.event,
                matcher: entry.matcher.matcher,
                hooks: entry.matcher.hooks,
              }),
          )
          const dispose = Effect.forEach(ids, hooks.unregister, { discard: true })
          yield* Scope.addFinalizer(scope, dispose)
          return { dispose }
        }),
    },
    plugin: {
      add: (input) => plugin.add(PluginV2.ID.make(input.id), input.effect),
      remove: (id) => plugin.remove(PluginV2.ID.make(id)),
    },
    reference: {
      reload: reference.reload,
      transform: (callback) =>
        reference.transform((draft) =>
          callback({
            add: (name, source) => draft.add(name, Schema.decodeUnknownSync(Reference.Source)(source)),
            remove: draft.remove,
            list: draft.list,
          }),
        ),
    },
    session: session.hook,
    skill: {
      reload: skill.reload,
      transform: (callback) =>
        skill.transform((draft) =>
          callback({
            source: (source: SkillV2Source) =>
              draft.source(Schema.decodeUnknownSync(SkillV2.Source)(source)),
            list: () => mutable(draft.list().map((source) => pluginSkillSource(source))),
          }),
        ),
    },
    tool: {
      register: (definitions) =>
        Effect.gen(function* () {
          if (!tools) return yield* Effect.die("Tool registration is unavailable in this plugin host")
          const scope = yield* Scope.Scope
          const child = yield* Scope.fork(scope)
          yield* tools
            .register(
              Object.fromEntries(
                Object.entries(definitions).map(([name, definition]) => [
                  name,
                  canonicalTool(name, definition, location, permission),
                ]),
              ),
            )
            .pipe(Scope.provide(child), Effect.orDie)
          return { dispose: Scope.close(child, Exit.void) }
        }),
    },
  } satisfies Interface
})

function pluginSkillSource(source: SkillV2.Source): SkillV2Source {
  return mutable(source) as SkillV2Source
}

function canonicalTool(
  name: string,
  definition: Definition,
  location: Location.Interface,
  permission: PermissionV2.Interface | undefined,
) {
  return Tool.make({
    description: definition.description,
    searchHint: definition.searchHint,
    shouldDefer: definition.shouldDefer,
    alwaysLoad: definition.alwaysLoad,
    input: definition.input,
    output: definition.output,
    toModelOutput: definition.toModelOutput,
    execute: (input, context) =>
      Effect.gen(function* () {
        if (!permission) return yield* Effect.die("Permission service is unavailable in this plugin host")
        yield* permission.assert({
          action: name,
          resources: ["*"],
          save: ["*"],
          metadata: { input },
          sessionID: context.sessionID,
          agent: context.agent,
          source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
        })
        return yield* definition.execute(input, {
          sessionID: context.sessionID,
          messageID: context.assistantMessageID,
          agent: context.agent,
          directory: location.directory,
          worktree: location.project.directory,
        })
      }).pipe(
        Effect.mapError((error) =>
          error instanceof ToolFailure
            ? error
            : new ToolFailure({ message: error instanceof Error ? error.message : String(error) }),
        ),
      ),
  })
}
