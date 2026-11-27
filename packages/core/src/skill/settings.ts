export * as SkillSettings from "./settings"

import path from "node:path"
import { Context, Effect, Layer, Schema } from "effect"
import { Skill } from "@stodex-ai/schema/skill"
import { makeLocationNode } from "../effect/app-node"
import { FSUtil } from "../fs-util"
import { Location } from "../location"
import { GlobalPaths } from "../global-paths"
import { EffectFlock } from "../util/effect-flock"

const Settings = Schema.Record(Schema.String, Skill.Mode)
type Settings = typeof Settings.Type
type Configurable = { name: string; mode?: Skill.Mode; disableModelInvocation?: boolean; userInvocable?: boolean }

export class SettingsError extends Schema.TaggedErrorClass<SettingsError>()("SkillSettingsError", {
  message: Schema.String,
}) {}

// A name addresses the effective skill after source precedence has been resolved.
// Keep this shared by the current runtime and the legacy slash-command boundary.
const readFile = Effect.fn("SkillSettings.readFile")(function* (fs: FSUtil.Interface, file: string) {
  const content = yield* fs.readFileString(file).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")),
    Effect.mapError(() => new SettingsError({ message: `Unable to read skill settings: ${file}` })),
  )
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Settings))(content).pipe(
    Effect.mapError(() => new SettingsError({ message: `Invalid skill settings: ${file}` })),
  )
})

export const read = Effect.fn("SkillSettings.read")(function* (fs: FSUtil.Interface, directory: string) {
  const user = GlobalPaths.make().config
  const defaults = yield* readFile(fs, path.join(user, "skill-settings.json"))
  if (!path.relative(user, directory)) return defaults
  return { ...defaults, ...yield* readFile(fs, path.join(directory, ".stodex", "skill-settings.json")) }
})

export function mode(skill: Configurable, settings: Settings = {}): Skill.Mode {
  const selected = Object.hasOwn(settings, skill.name) ? settings[skill.name]! : (skill.mode ?? "on")
  if (selected === "off") return "off"
  if (skill.disableModelInvocation) return skill.userInvocable === false ? "off" : "user-only"
  if (selected === "user-only" && skill.userInvocable === false) return "off"
  return selected
}

export function modelInvocable(skill: Configurable) {
  return mode(skill) === "on" || mode(skill) === "name-only"
}

export function userInvocable(skill: Configurable) {
  return mode(skill) !== "off" && skill.userInvocable !== false
}

export function invocationSettings(frontmatter: { "disable-model-invocation"?: unknown; "user-invocable"?: unknown }) {
  return {
    ...(frontmatter["disable-model-invocation"] === undefined ? {} : {
      disableModelInvocation: booleanFrontmatter(frontmatter["disable-model-invocation"]),
    }),
    ...(frontmatter["user-invocable"] === undefined ? {} : {
      userInvocable: booleanFrontmatter(frontmatter["user-invocable"]),
    }),
  }
}

function booleanFrontmatter(value: unknown) {
  // YAML can retain these documented boolean spellings as strings or numbers.
  return value === true || value === 1 || (typeof value === "string" && /^(true|yes|on|1)$/i.test(value))
}

export interface Interface {
  readonly apply: <T extends Configurable>(skills: readonly T[]) => Effect.Effect<T[]>
  readonly update: (name: string, mode: Skill.Mode, scope?: "global" | "project") => Effect.Effect<void, SettingsError>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/SkillSettings") {}

const layer = Layer.effect(Service, Effect.gen(function* () {
  const fs = yield* FSUtil.Service
  const location = yield* Location.Service
  const flock = yield* EffectFlock.Service

  return Service.of({
    apply: Effect.fn("SkillSettings.apply")(function* (skills) {
      const settings = yield* read(fs, location.directory).pipe(Effect.orDie)
      return skills.map((skill) => {
        const effective = mode(skill, settings)
        return effective === "on" && skill.mode === undefined && !Object.hasOwn(settings, skill.name)
          ? skill
          : { ...skill, mode: effective }
      })
    }),
    update: Effect.fn("SkillSettings.update")(function* (name, selected, scope) {
      const file = scope === "global" ? path.join(GlobalPaths.make().config, "skill-settings.json")
        : path.join(location.directory, ".stodex", "skill-settings.json")
      yield* flock.withLock(Effect.gen(function* () {
        const current = yield* readFile(fs, file)
        const temporary = `${file}.${crypto.randomUUID()}.tmp`
        // Publish complete settings atomically; readers never see a partially written JSON file.
        yield* Effect.gen(function* () {
          yield* fs.writeWithDirs(temporary, JSON.stringify({ ...current, [name]: selected }, null, 2) + "\n")
          yield* fs.rename(temporary, file)
        }).pipe(Effect.ensuring(fs.remove(temporary).pipe(Effect.ignore)))
      }), `skill-settings:${path.normalize(file).toLocaleLowerCase()}`).pipe(
        Effect.mapError((error) => error instanceof SettingsError
          ? error
          : new SettingsError({ message: `Unable to save skill settings: ${file}` })),
      )
    }),
  })
}))

export const node = makeLocationNode({ service: Service, layer, deps: [FSUtil.node, EffectFlock.node, Location.node] })
