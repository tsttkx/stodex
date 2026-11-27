import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import path from "path"
import { Effect, Layer, Context, Schema } from "effect"
import { NamedError } from "@stodex-ai/core/util/error"
import type { Agent } from "@/agent/agent"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceState } from "@/effect/instance-state"
import { Global } from "@stodex-ai/core/global"
import { onPersonalPluginEdit } from "@stodex-ai/core/plugin/marketplace"
import { SkillPlugin } from "@stodex-ai/core/plugin/skill"
import { SkillMarkdown } from "@stodex-ai/core/skill/markdown"
import { SkillSettings } from "@stodex-ai/core/skill/settings"
import { Mode } from "@stodex-ai/schema/skill"
import { Permission } from "@/permission"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Config } from "@/config/config"
import { ConfigDirectory } from "@stodex-ai/core/config/directory"
import { Filesystem } from "@/util/filesystem"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Glob } from "@stodex-ai/core/util/glob"
import { Discovery } from "./discovery"
import { isRecord } from "@/util/record"
import { escapeHtml } from "@/util/html"
const ULTRACODE_PROMPT = SkillPlugin.UltracodeContent

const AGENTS_EXTERNAL_DIR = ".agents"
const EXTERNAL_SKILL_PATTERN = "skills/**/SKILL.md"
const STODEX_SKILL_PATTERN = "{skill,skills}/**/SKILL.md"
const SKILL_PATTERN = "**/SKILL.md"

// Built-in skill that ships with stodex. The model's intuition for what an
// stodex.json should look like is often wrong, and Stodex hard-fails on
// invalid config, so users hit cryptic startup errors. Loading this skill
// when the model is asked to touch stodex's own config files gives it the
// actual schemas instead of guesses.
const CUSTOMIZE_STODEX_SKILL_NAME = "customize-stodex"
const CUSTOMIZE_STODEX_SKILL_DESCRIPTION =
  "Use ONLY when the user is editing or creating Stodex's own configuration: stodex.json, stodex.jsonc, files under .stodex/, or files under ~/.config/stodex/. Also use when creating or fixing Stodex agents, subagents, skills, plugins, MCP servers, or permission rules. Do not use for the user's own application code, or for any project that is not configuring Stodex itself."
const CUSTOMIZE_STODEX_SKILL_BODY = SkillPlugin.CustomizeStodexContent
const ULTRACODE_SKILL_NAME = "ultracode"
const ULTRACODE_SKILL_DESCRIPTION = SkillPlugin.UltracodeDescription

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  location: Schema.String,
  content: Schema.String,
  mode: Schema.optional(Mode),
  disableModelInvocation: Schema.optional(Schema.Boolean),
  userInvocable: Schema.optional(Schema.Boolean),
})
export type Info = Schema.Schema.Type<typeof Info>

const Issue = Schema.StructWithRest(
  Schema.Struct({
    message: Schema.String,
    path: Schema.Array(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)

function isSkillFrontmatter(data: unknown): data is {
  name?: string
  description?: string
  "disable-model-invocation"?: unknown
  "user-invocable"?: unknown
} {
  return (
    isRecord(data) &&
    (data.name === undefined || typeof data.name === "string") &&
    (data.description === undefined || typeof data.description === "string")
  )
}

export class InvalidError extends Schema.TaggedErrorClass<InvalidError>()("SkillInvalidError", {
  path: Schema.String,
  message: Schema.optional(Schema.String),
  issues: Schema.optional(Schema.Array(Issue)),
}) {}

export class NameMismatchError extends Schema.TaggedErrorClass<NameMismatchError>()("SkillNameMismatchError", {
  path: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
}) {}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Skill.NotFoundError", {
  name: Schema.String,
  available: Schema.Array(Schema.String),
}) {
  override get message() {
    return `Skill "${this.name}" not found. Available skills: ${this.available.join(", ") || "none"}`
  }
}

type State = {
  skills: Record<string, Info>
  dirs: Set<string>
}

type DiscoveryState = {
  matches: string[]
  dirs: string[]
}

type ScanState = {
  matches: Set<string>
  dirs: Set<string>
}

export interface Interface {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly require: (name: string) => Effect.Effect<Info, NotFoundError>
  readonly all: () => Effect.Effect<Info[]>
  readonly dirs: () => Effect.Effect<string[]>
  readonly available: (agent?: Agent.Info) => Effect.Effect<Info[]>
}

const load = Effect.fnUntraced(function* (match: string, events: EventV2Bridge.Service["Service"]) {
  const md = yield* Effect.tryPromise({
    try: () => Filesystem.readText(match).then(SkillMarkdown.parse),
    catch: (err) => err,
  }).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (err) {
        const message = `Failed to parse skill ${match}`
        const { Session } = yield* Effect.promise(() => import("@/session/session"))
        yield* events.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() })
        yield* Effect.logError("failed to load skill", { skill: match, error: err })
        return undefined
      }),
    ),
  )

  if (!md) return
  if (md.error) {
    yield* Effect.logDebug(md.skipped ? "skill skipped" : "skill frontmatter ignored", {
      skill: match,
      error: md.error,
    })
  }
  if (md.skipped) return

  if (!isSkillFrontmatter(md.data)) return

  return {
    name: md.data.name ?? path.basename(path.dirname(match)),
    description:
      md.data.description ??
      md.content
        .split(/\r?\n/)
        .find((line) => line.trim())
        ?.trim(),
    location: match,
    content: md.content,
    ...SkillSettings.invocationSettings(md.data),
  } satisfies Info
})

const scan = Effect.fnUntraced(function* (
  state: ScanState,
  root: string,
  pattern: string,
  opts?: { dot?: boolean; scope?: string },
) {
  const matches = yield* Effect.tryPromise({
    try: () =>
      Glob.scan(pattern, {
        cwd: root,
        absolute: true,
        include: "file",
        symlink: true,
        dot: opts?.dot,
      }),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) => {
      if (!opts?.scope) return Effect.die(error)
      return Effect.logError(`failed to scan ${opts.scope} skills`, { dir: root, error: error }).pipe(
        Effect.as([] as string[]),
      )
    }),
  )

  for (const match of matches) {
    state.matches.add(match)
    state.dirs.add(path.dirname(match))
  }
})

const discoverSkills = Effect.fnUntraced(function* (
  config: Config.Interface,
  discovery: Discovery.Interface,
  fsys: FSUtil.Interface,
  global: Global.Interface,
  disableExternalSkills: boolean,
  directory: string,
  worktree: string,
) {
  const state: ScanState = { matches: new Set(), dirs: new Set() }
  const personal: ScanState = { matches: new Set(), dirs: new Set() }

  const externalDirs: string[] = []
  if (!disableExternalSkills) {
    externalDirs.push(AGENTS_EXTERNAL_DIR)

    for (const dir of externalDirs) {
      const root = path.join(global.home, dir)
      if (!(yield* fsys.isDir(root))) continue
      yield* scan(personal, root, EXTERNAL_SKILL_PATTERN, { dot: true, scope: "global" })
    }

    const upDirs = yield* fsys
      .up({ targets: externalDirs, start: directory, stop: worktree })
      .pipe(Effect.catch(() => Effect.succeed([] as string[])))

    for (const root of upDirs) {
      yield* scan(state, root, EXTERNAL_SKILL_PATTERN, { dot: true, scope: "project" })
    }
  }

  const configDirs = yield* config.directories()
  const personalDirs = new Set(
    [global.config, ...ConfigDirectory.names.map((name) => path.join(global.home, name))].map((dir) =>
      path.resolve(dir),
    ),
  )
  for (const dir of configDirs) {
    yield* scan(personalDirs.has(path.resolve(dir)) ? personal : state, dir, STODEX_SKILL_PATTERN)
  }

  const cfg = yield* config.get()
  for (const item of cfg.skills?.paths ?? []) {
    const expanded = item.startsWith("~/") ? path.join(global.home, item.slice(2)) : item
    const dir = path.isAbsolute(expanded) ? expanded : path.join(directory, expanded)
    if (!(yield* fsys.isDir(dir))) {
      yield* Effect.logWarning("skill path not found", { path: dir })
      continue
    }

    yield* scan(state, dir, SKILL_PATTERN)
  }

  for (const url of cfg.skills?.urls ?? []) {
    const pulledDirs = yield* discovery.pull(url)
    for (const dir of pulledDirs) {
      yield* scan(state, dir, SKILL_PATTERN)
    }
  }

  return {
    // Personal definitions override project/additional-directory skills, regardless of scan or read timing.
    matches: [...Array.from(state.matches).filter((match) => !personal.matches.has(match)), ...personal.matches],
    dirs: [...new Set([...state.dirs, ...personal.dirs])],
  }
})

const loadSkills = Effect.fnUntraced(function* (
  state: State,
  discovered: DiscoveryState,
  events: EventV2Bridge.Service["Service"],
) {
  const loaded = yield* Effect.forEach(discovered.matches, (match) => load(match, events), {
    concurrency: "unbounded",
  })

  // Apply parallel reads in discovery order so their completion timing cannot pick the winner.
  for (const skill of loaded) {
    if (!skill) continue
    if (state.skills[skill.name]) {
      yield* Effect.logWarning("duplicate skill name", {
        name: skill.name,
        existing: state.skills[skill.name].location,
        duplicate: skill.location,
      })
    }
    state.dirs.add(path.dirname(skill.location))
    state.skills[skill.name] = skill
  }

  yield* Effect.logInfo("init", { count: Object.keys(state.skills).length })
})

export class Service extends Context.Service<Service, Interface>()("@stodex/Skill") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const discovery = yield* Discovery.Service
    const config = yield* Config.Service
    const events = yield* EventV2Bridge.Service
    const fsys = yield* FSUtil.Service
    const global = yield* Global.Service
    const flags = yield* RuntimeFlags.Service
    const discovered = yield* InstanceState.make(
      Effect.fn("Skill.discovery")(function* (ctx) {
        return yield* discoverSkills(
          config,
          discovery,
          fsys,
          global,
          flags.disableExternalSkills,
          ctx.directory,
          ctx.worktree,
        )
      }),
    )
    const state = yield* InstanceState.make(
      Effect.fn("Skill.state")(function* () {
        const s: State = { skills: Object.create(null), dirs: new Set() }
        // Register the built-in skill BEFORE disk discovery so a user-disk
        // skill with the same name can override it.
        s.skills[CUSTOMIZE_STODEX_SKILL_NAME] = {
          name: CUSTOMIZE_STODEX_SKILL_NAME,
          description: CUSTOMIZE_STODEX_SKILL_DESCRIPTION,
          location: "<built-in>",
          content: CUSTOMIZE_STODEX_SKILL_BODY,
        }
        if (["win32", "darwin"].includes(process.platform)) s.skills[SkillPlugin.ComputerControl.name] = { ...SkillPlugin.ComputerControl, location: "<built-in>" }
        s.skills[ULTRACODE_SKILL_NAME] = {
          name: ULTRACODE_SKILL_NAME,
          description: ULTRACODE_SKILL_DESCRIPTION,
          location: "<built-in>",
          content: ULTRACODE_PROMPT,
        }
        yield* loadSkills(s, yield* InstanceState.get(discovered), events)
        return s
      }),
    )

    const get = Effect.fn("Skill.get")(function* (name: string) {
      const s = yield* InstanceState.get(state)
      const skill = s.skills[name]
      if (!skill) return
      const settings = yield* SkillSettings.read(fsys, yield* InstanceState.directory).pipe(Effect.orDie)
      return { ...skill, mode: SkillSettings.mode(skill, settings) }
    })

    const require = Effect.fn("Skill.require")(function* (name: string) {
      const s = yield* InstanceState.get(state)
      const info = yield* get(name)
      if (info) return info
      return yield* new NotFoundError({ name, available: Object.keys(s.skills).toSorted() })
    })

    const all = Effect.fn("Skill.all")(function* () {
      const s = yield* InstanceState.get(state)
      const settings = yield* SkillSettings.read(fsys, yield* InstanceState.directory).pipe(Effect.orDie)
      return Object.values(s.skills).map((skill) => ({ ...skill, mode: SkillSettings.mode(skill, settings) }))
    })

    const dirs = Effect.fn("Skill.dirs")(function* () {
      return (yield* InstanceState.get(discovered)).dirs
    })

    const available = Effect.fn("Skill.available")(function* (agent?: Agent.Info) {
      const list = (yield* all()).filter(SkillSettings.modelInvocable).toSorted((a, b) => a.name.localeCompare(b.name))
      if (!agent) return list
      return list.filter((skill) => Permission.evaluate("skill", skill.name, agent.permission).action !== "deny")
    })

    yield* onPersonalPluginEdit(global.data, () => Effect.all([InstanceState.invalidateAll(discovered), InstanceState.invalidateAll(state)], { discard: true }))
    return Service.of({ get, require, all, dirs, available })
  }),
)

export function fmt(list: Info[], opts: { verbose: boolean }) {
  const described = list.filter(
    (skill) => SkillSettings.modelInvocable(skill) && (skill.description !== undefined || skill.mode === "name-only"),
  )
  if (described.length === 0) return "No skills are currently available."
  if (opts.verbose) {
    return [
      "<available_skills>",
      ...described
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .flatMap((skill) => [
          "  <skill>",
          `    <name>${escapeHtml(skill.name)}</name>`,
          ...(skill.mode === "name-only"
            ? []
            : [
                `    <description>${escapeHtml(skill.description ?? "")}</description>`,
                `    <location>${escapeHtml(skill.location)}</location>`,
              ]),
          "  </skill>",
        ]),
      "</available_skills>",
    ].join("\n")
  }

  return [
    "## Available Skills",
    ...described
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map((skill) =>
        skill.mode === "name-only" ? `- **${skill.name}**` : `- **${skill.name}**: ${skill.description}`,
      ),
  ].join("\n")
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Discovery.node, Config.node, EventV2Bridge.node, FSUtil.node, Global.node, RuntimeFlags.node],
})

export * as Skill from "."
