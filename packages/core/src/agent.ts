export * as AgentV2 from "./agent"

import { makeLocationNode } from "./effect/app-node"
import { Array, Context, Effect, Layer, Types } from "effect"
import { Agent } from "@opencode-ai/schema/agent"
import { State } from "./state"
import { ModelV2 } from "./model"

export const ID = Agent.ID
export type ID = typeof ID.Type
export const defaultID = ID.make("build")

export const Color = Agent.Color

export const Info = Agent.Info
export type Info = Agent.Info

export function subagentModelForced(env: Record<string, string | undefined> = process.env) {
  return ["1", "true"].includes(
    (env.STODEX_SUBAGENT_MODEL_FORCE ?? env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE ?? "").toLowerCase(),
  )
}

export function subagentModel(input: {
  parent?: ModelV2.Ref
  explicit?: ModelV2.Ref | string
  definition?: Info
  available?: ReadonlyArray<ModelV2.Info>
  fork?: boolean
  skillInherit?: boolean
  env?: Record<string, string | undefined>
}): ModelV2.Ref | undefined {
  if (input.fork || input.skillInherit) return input.parent
  const env = input.env ?? process.env
  const configured = env.STODEX_SUBAGENT_MODEL ?? env.CLAUDE_CODE_SUBAGENT_MODEL
  const fallback = configured && configured !== "inherit" ? configured : undefined
  const builtin =
    input.definition?.definitionSource === undefined &&
    ["explore", "plan"].includes(input.definition?.id.toLowerCase() ?? "")
  const inherited =
    builtin &&
    input.definition?.id.toLowerCase() === "explore" &&
    input.parent?.providerID === "anthropic" &&
    /(?:^|[-/])fable(?:[-/]|$)/i.test(input.parent.id)
      ? (resolveSubagentModel("opus", input.parent, input.available) ?? input.parent)
      : input.parent
  const requested = subagentModelForced(env)
    ? (fallback ?? inherited)
    : (input.explicit ??
      input.definition?.modelSetting ??
      input.definition?.model ??
      (builtin ? "inherit" : fallback) ??
      inherited)
  if (requested === "inherit") return inherited
  return (
    resolveSubagentModel(requested, input.parent, input.available) ??
    resolveSubagentModel(fallback, input.parent, input.available) ??
    inherited
  )
}

function resolveSubagentModel(
  value: ModelV2.Ref | string | undefined,
  parent: ModelV2.Ref | undefined,
  available: ReadonlyArray<ModelV2.Info> | undefined,
): ModelV2.Ref | undefined {
  if (value === undefined || value === "inherit") return parent
  const qualified = typeof value === "string" && value.includes("/") ? ModelV2.parse(value) : undefined
  const reference =
    typeof value !== "string"
      ? value
      : qualified?.modelID
        ? { providerID: qualified.providerID, id: qualified.modelID }
        : undefined
  if (reference)
    return available === undefined ||
      available.some((model) => model.providerID === reference.providerID && model.id === reference.id)
      ? reference
      : undefined
  if (typeof value !== "string") return undefined
  const family = ["sonnet", "opus", "haiku", "fable"].includes(value)
  const selected = available
    ?.filter(
      (model) =>
        (parent === undefined || model.providerID === parent.providerID) &&
        (model.id === value ||
          (family &&
            (model.family?.toLowerCase().includes(value) || model.id.toLowerCase().split(/[-/]/).includes(value)))),
    )
    .toSorted(
      (left, right) =>
        right.time.released - left.time.released || right.id.localeCompare(left.id, undefined, { numeric: true }),
    )[0]
  return selected ? { providerID: selected.providerID, id: selected.id } : undefined
}

export function subagentPermissionMode(input: {
  parent?: string
  definition?: Info
  teammate?: boolean
}): Agent.PermissionMode | undefined {
  const parent = input.parent === "manual" ? "default" : input.parent
  const current =
    parent === undefined
      ? undefined
      : ["default", "acceptEdits", "auto", "dontAsk", "bypassPermissions", "plan"].includes(parent)
        ? (parent as Agent.PermissionMode)
        : undefined
  if (input.teammate) return current === "dontAsk" ? "default" : current
  if (current && ["bypassPermissions", "acceptEdits", "auto"].includes(current)) return current
  const configured =
    input.definition?.definitionSource?.kind === "plugin" ? undefined : input.definition?.permissionMode
  return configured === "bypassPermissions" ? current : (configured ?? current)
}

export interface Selection {
  readonly id: ID
  readonly info: Info | undefined
}

type Data = {
  agents: Map<ID, Types.DeepMutable<Info>>
  default?: ID
}

export type Draft = {
  list: () => readonly Info[]
  get: (id: ID) => Info | undefined
  default: (id: ID | undefined) => void
  update: (id: ID, fn: (agent: Types.DeepMutable<Info>) => void) => void
  remove: (id: ID) => void
}

export interface Interface extends State.Transformable<Draft> {
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  readonly default: () => Effect.Effect<Info | undefined>
  readonly resolve: (id?: ID | string) => Effect.Effect<Info | undefined>
  readonly select: (id?: ID | string) => Effect.Effect<Selection>
  readonly all: () => Effect.Effect<Info[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/Agent") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const state = State.create<Data, Draft>({
      initial: () => ({ agents: new Map() }),
      draft: (draft) => ({
        list: () => Array.fromIterable(draft.agents.values()) as Info[],
        get: (id) => draft.agents.get(id),
        default: (id) => {
          draft.default = id
        },
        update: (id, fn) => {
          const current = draft.agents.get(id) ?? (Info.empty(id) as Types.DeepMutable<Info>)
          if (!draft.agents.has(id)) draft.agents.set(id, current)
          fn(current)
          current.id = id
        },
        remove: (id) => {
          draft.agents.delete(id)
        },
      }),
    })
    const selectable = (agent: Info | undefined) =>
      agent && agent.mode !== "subagent" && !agent.hidden ? agent : undefined
    const selectedDefault = () => {
      const data = state.get()
      const configured = data.default ? selectable(data.agents.get(data.default)) : undefined
      if (configured) return configured
      const build = selectable(data.agents.get(ID.make("build")))
      if (build) return build
      for (const agent of data.agents.values()) {
        const fallback = selectable(agent)
        if (fallback) return fallback
      }
    }

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      get: Effect.fn("AgentV2.get")(function* (id) {
        return state.get().agents.get(id)
      }),
      default: Effect.fn("AgentV2.default")(function* () {
        return selectedDefault()
      }),
      resolve: Effect.fn("AgentV2.resolve")(function* (id) {
        if (id !== undefined) return state.get().agents.get(ID.make(id))
        return selectedDefault()
      }),
      select: Effect.fn("AgentV2.select")(function* (id) {
        if (id !== undefined) {
          const selected = ID.make(id)
          return { id: selected, info: state.get().agents.get(selected) }
        }
        const info = selectedDefault()
        return { id: info?.id ?? defaultID, info }
      }),
      all: Effect.fn("AgentV2.all")(function* () {
        return Array.fromIterable(state.get().agents.values())
      }),
    })
  }),
)

export const locationLayer = layer

export const node = makeLocationNode({ service: Service, layer, deps: [] })
