export * as SkillV2 from "./skill"

import { makeLocationNode } from "./effect/app-node"
import path from "path"
import { Context, Effect, Layer, Schema, Types } from "effect"
import { Skill } from "@opencode-ai/schema/skill"
import { ConfigHook } from "./config/hook"
import { ConfigDirectory } from "./config/directory"
import { FSUtil } from "./fs-util"
import { Global } from "./global"
import { AbsolutePath } from "./schema"
import { SkillDiscovery } from "./skill/discovery"
import { SkillMarkdown } from "./skill/markdown"
import { SkillSettings } from "./skill/settings"
import { State } from "./state"
import { PathContainment } from "./util/path-containment"

export const DirectorySource = Skill.DirectorySource
export type DirectorySource = Skill.DirectorySource

export const UrlSource = Skill.UrlSource
export type UrlSource = Skill.UrlSource

export const EmbeddedSource = Skill.EmbeddedSource
export type EmbeddedSource = Skill.EmbeddedSource

export const Source = Skill.Source
export type Source = typeof Source.Type

export const Info = Skill.Info
export type Info = typeof Info.Type

const Frontmatter = Schema.Struct({
  name: Schema.String.pipe(Schema.optional),
  description: Schema.String.pipe(Schema.optional),
  slash: Schema.Boolean.pipe(Schema.optional),
  "disable-model-invocation": Schema.Unknown.pipe(Schema.optional),
  "user-invocable": Schema.Unknown.pipe(Schema.optional),
  hooks: ConfigHook.Info.pipe(Schema.optional),
})
const decodeFrontmatter = Schema.decodeUnknownOption(Frontmatter)

export type Data = {
  sources: Types.DeepMutable<Source>[]
}

export type Draft = {
  source: (source: Source) => void
  list: () => readonly Source[]
}

export interface Interface extends State.Transformable<Draft> {
  readonly sources: () => Effect.Effect<Source[]>
  readonly list: () => Effect.Effect<Info[]>
  readonly listAdditional: (directories: ReadonlyArray<string>) => Effect.Effect<Info[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/Skill") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const discovery = yield* SkillDiscovery.Service
    const fs = yield* FSUtil.Service
    const settings = yield* SkillSettings.Service
    const global = yield* Global.Service
    const personalDirectories = [global.config, ...ConfigDirectory.names.map((name) => path.join(global.home, name))]
      .flatMap((directory) => [path.join(directory, "skill"), path.join(directory, "skills")])
      .concat(path.join(global.home, ".agents", "skills"))
    const isPersonal = (skill: Info | undefined) =>
      skill !== undefined && personalDirectories.some((directory) => PathContainment.contains(directory, skill.location))
    let cache = new Map<string, Info[]>()

    const state = State.create<Data, Draft>({
      initial: () => ({ sources: [] }),
      draft: (draft) => ({
        source: (source) => {
          if (draft.sources.some((item) => Source.equals(item, source))) return
          draft.sources.push(source as Types.DeepMutable<Source>)
        },
        list: () => draft.sources as Source[],
      }),
      finalize: () =>
        Effect.sync(() => {
          cache = new Map()
        }),
    })

    const load = Effect.fn("SkillV2.load")(function* (source: Source) {
      const skills: Info[] = []
      if (source.type === "embedded") return [source.skill]
      const directories = source.type === "directory" ? [source.path] : yield* discovery.pull(source.url)
      for (const directory of directories) {
        const files = yield* fs
          .glob("{*.md,**/SKILL.md}", { cwd: directory, absolute: true, include: "file", symlink: true, dot: true })
          .pipe(Effect.catch(() => Effect.succeed([] as string[])))
        for (const filepath of files.toSorted()) {
          const content = yield* fs.readFileStringSafe(filepath).pipe(Effect.catch(() => Effect.succeed(undefined)))
          if (!content) continue
          const markdown = SkillMarkdown.parse(content)
          if (markdown.error) {
            yield* Effect.logDebug(markdown.skipped ? "skill skipped" : "skill frontmatter ignored", {
              skill: filepath,
              error: markdown.error,
            })
          }
          if (markdown.skipped) continue
          const frontmatter = decodeFrontmatter(markdown.data).valueOrUndefined
          if (!frontmatter) continue
          const name =
            frontmatter.name ??
            (path.basename(filepath) === "SKILL.md"
              ? path.basename(path.dirname(filepath))
              : path.basename(filepath, ".md"))
          if (!name) continue
          skills.push({
            name,
            description: frontmatter.description ?? markdown.content.split(/\r?\n/).find((line) => line.trim())?.trim(),
            slash: frontmatter.slash,
            ...SkillSettings.invocationSettings(frontmatter),
            hooks: frontmatter.hooks,
            location: AbsolutePath.make(filepath),
            content: markdown.content,
          })
        }
      }
      return skills
    })

    // QUESTION(Dax): Should local skill sources invalidate on filesystem watch
    // events, following the reload policy chosen for other context sources?
    const listSources = Effect.fn("SkillV2.listSources")(function* (sources: ReadonlyArray<Source>) {
      // An in-flight load may finish after reload; keep its writes in the old cache.
      const current = cache
      const skills = new Map<string, Info>()
      for (const source of sources) {
        const key = Source.key(source)
        const loaded = current.get(key) ?? (yield* load(source))
        current.set(key, loaded)
        for (const skill of loaded) {
          // Source registration order must not let a project replace a personal definition.
          if (isPersonal(skills.get(skill.name)) && !isPersonal(skill)) continue
          skills.set(skill.name, skill)
        }
      }
      return yield* settings.apply(Array.from(skills.values()))
    })
    const list = Effect.fn("SkillV2.list")(function* () {
      return yield* listSources(state.get().sources)
    })

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      sources: Effect.fn("SkillV2.sources")(function* () {
        return state.get().sources
      }),
      list,
      listAdditional: Effect.fn("SkillV2.listAdditional")(function* (directories) {
        const additional = yield* listSources(
          directories.map((directory) =>
            DirectorySource.make({
              type: "directory",
              path: AbsolutePath.make(path.join(directory, ".stodex", "skills")),
            }),
          ),
        )
        if (!additional.length) return additional
        const personalNames = new Set((yield* list()).filter(isPersonal).map((skill) => skill.name))
        return additional.filter((skill) => !personalNames.has(skill.name))
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [SkillDiscovery.node, FSUtil.node, SkillSettings.node, Global.node],
})
