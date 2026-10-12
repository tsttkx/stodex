import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Effect, Layer, Context, Schema, Scope } from "effect"
import { formatPatch, parsePatch, structuredPatch } from "diff"
import { InstanceState } from "@/effect/instance-state"
import { Watcher } from "@stodex-ai/core/filesystem/watcher"
import { Git } from "@/git"
import { EventV2Bridge } from "@/event-v2-bridge"
import { EventV2 } from "@stodex-ai/core/event"
import { VcsEvent } from "@stodex-ai/schema/vcs-event"
import path from "node:path"

const PATCH_CONTEXT_LINES = 2_147_483_647
const MAX_PATCH_BYTES = 10_000_000
const MAX_TOTAL_PATCH_BYTES = 10_000_000
type DiffOptions = {
  readonly context?: number
}

const emptyPatch = (file: string) => formatPatch(structuredPatch(file, file, "", "", "", "", { context: 0 }))

const nums = (list: Git.Stat[]) =>
  new Map(list.map((item) => [item.file, { additions: item.additions, deletions: item.deletions }] as const))

const merge = (...lists: Git.Item[][]) => {
  const out = new Map<string, Git.Item>()
  lists.flat().forEach((item) => {
    if (!out.has(item.file)) out.set(item.file, item)
  })
  return [...out.values()]
}

const emptyBatch = () => ({ patches: new Map<string, string>(), capped: false })

const parseQuotedPath = (value: string) => {
  let out = ""
  for (let idx = 1; idx < value.length; idx++) {
    const char = value[idx]
    if (char === '"') return { value: out, end: idx + 1 }
    if (char !== "\\") {
      out += char
      continue
    }

    const next = value[++idx]
    const octal = /^[0-3]$/.test(next ?? "") ? /^(?:\\[0-3][0-7]{2})+/.exec(value.slice(idx - 1))?.[0] : undefined
    if (octal) {
      out += Buffer.from([...octal.matchAll(/\\([0-3][0-7]{2})/g)].map((match) => parseInt(match[1], 8))).toString(
        "utf8",
      )
      idx += octal.length - 2
      continue
    }
    if (next === "a") out += "\x07"
    else if (next === "b") out += "\b"
    else if (next === "f") out += "\f"
    else if (next === "v") out += "\v"
    else if (next === "t") out += "\t"
    else if (next === "n") out += "\n"
    else if (next === "r") out += "\r"
    else if (next === '"' || next === "\\") out += next
    else out += next ?? ""
  }
}

const parsePathToken = (value: string) => {
  if (!value.startsWith('"')) return value.split("\t")[0]
  return parseQuotedPath(value)?.value ?? value
}

const fileFromDiffPath = (value: string | undefined) => {
  if (!value || value === "/dev/null") return
  const file = parsePathToken(value)
  if (file.startsWith("a/") || file.startsWith("b/")) return file.slice(2)
  return file
}

const fileFromGitHeader = (header: string) => {
  if (header.startsWith('"')) {
    const first = parseQuotedPath(header)
    const second = first ? header.slice(first.end).trimStart() : undefined
    if (!second) return
    return fileFromDiffPath(second)
  }

  // patchAll disables renames, so both tokens name the same file. A path
  // can itself contain " b/", which is not the separator between tokens.
  const separator = (header.length - 1) / 2
  if (
    !Number.isInteger(separator) ||
    header.slice(separator, separator + 3) !== " b/" ||
    header.slice(0, separator) !== `a/${header.slice(separator + 3)}`
  )
    return
  return fileFromDiffPath(header.slice(separator + 1))
}

const fileFromPatchChunk = (chunk: string) => {
  const next = /^\+\+\+ (.+)$/m.exec(chunk)?.[1]
  const before = /^--- (.+)$/m.exec(chunk)?.[1]
  const file = fileFromDiffPath(next) ?? fileFromDiffPath(before)
  if (file) return file

  const header = /^diff --git (.+)$/m.exec(chunk)?.[1]
  return fileFromGitHeader(header ?? "")
}

const splitGitPatch = (patch: Git.Patch) => {
  const starts = [...patch.text.matchAll(/(?:^|\n)diff --git /g)].map((match) =>
    match[0].startsWith("\n") ? match.index + 1 : match.index,
  )
  const chunks = starts.map((start, index) => patch.text.slice(start, starts[index + 1] ?? patch.text.length))
  if (!patch.truncated) return chunks
  return chunks.slice(0, -1)
}

const batchPatches = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string,
  list: Git.Item[],
  options?: DiffOptions,
) {
  if (list.length === 0) return { patches: new Map<string, string>(), capped: false }

  const result = yield* git.patchAll(cwd, ref, {
    context: options?.context ?? PATCH_CONTEXT_LINES,
    maxOutputBytes: MAX_TOTAL_PATCH_BYTES,
  })

  return {
    patches: splitGitPatch(result).reduce((acc, patch, index) => {
      const file = fileFromPatchChunk(patch) ?? list[index]?.file
      if (!file) return acc
      acc.set(file, (acc.get(file) ?? "") + patch)
      return acc
    }, new Map<string, string>()),
    capped: result.truncated,
  }
})

const nativePatch = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string | undefined,
  item: Git.Item,
  options?: DiffOptions,
) {
  const result =
    item.code === "??" || !ref
      ? yield* git.patchUntracked(cwd, item.file, {
          context: options?.context ?? PATCH_CONTEXT_LINES,
          maxOutputBytes: MAX_PATCH_BYTES,
        })
      : yield* git.patch(cwd, ref, item.file, {
          context: options?.context ?? PATCH_CONTEXT_LINES,
          maxOutputBytes: MAX_PATCH_BYTES,
        })
  if (!result.truncated && result.text) return result.text

  return emptyPatch(item.file)
})

const totalPatch = (file: string, patch: string, total: number) => {
  if (total + Buffer.byteLength(patch) <= MAX_TOTAL_PATCH_BYTES) return { patch, capped: false }
  return { patch: emptyPatch(file), capped: true }
}

const patchForItem = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string | undefined,
  item: Git.Item,
  batch: { patches: Map<string, string>; capped: boolean },
  capped: boolean,
  options?: DiffOptions,
) {
  if (capped) return emptyPatch(item.file)

  const batched = batch.patches.get(item.file)
  if (batched !== undefined) return batched
  if (item.code !== "??" && batch.capped) return emptyPatch(item.file)
  return yield* nativePatch(git, cwd, ref, item, options)
})

const files = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  ref: string | undefined,
  list: Git.Item[],
  map: Map<string, { additions: number; deletions: number }>,
  batch: { patches: Map<string, string>; capped: boolean },
  options?: DiffOptions,
) {
  const next: FileDiff[] = []
  let total = 0
  let capped = false

  for (const item of list.toSorted((a, b) => a.file.localeCompare(b.file))) {
    const stat = map.get(item.file) ?? (item.status === "added" ? yield* git.statUntracked(cwd, item.file) : undefined)
    const patch = yield* patchForItem(git, cwd, ref, item, batch, capped, options)
    const result: { patch: string; capped: boolean } = capped
      ? { patch, capped: true }
      : totalPatch(item.file, patch, total)
    capped = capped || result.capped
    if (!capped) {
      total += Buffer.byteLength(result.patch)
      capped = total >= MAX_TOTAL_PATCH_BYTES
    }
    next.push({
      file: item.file,
      patch: result.patch,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      status: item.status,
    })
  }

  return next
})

const diffAgainstRef = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  worktree: string,
  ref: string,
  options?: DiffOptions,
) {
  const [list, stats, extra] = yield* Effect.all([git.diff(cwd, ref), git.stats(cwd, ref), git.status(cwd)], {
    concurrency: 3,
  })
  return yield* files(
    git,
    worktree,
    ref,
    merge(
      list,
      extra.filter((item) => item.code === "??"),
    ),
    nums(stats),
    yield* batchPatches(git, cwd, ref, list, options),
    options,
  )
})

const track = Effect.fnUntraced(function* (
  git: Git.Interface,
  cwd: string,
  worktree: string,
  ref: string | undefined,
  options?: DiffOptions,
) {
  // Git lists worktree-relative paths even when discovery is scoped to a nested directory.
  if (!ref) return yield* files(git, worktree, ref, yield* git.status(cwd), new Map(), emptyBatch(), options)
  return yield* diffAgainstRef(git, cwd, worktree, ref, options)
})

export const Mode = Schema.Literals(["git", "branch"])
export type Mode = Schema.Schema.Type<typeof Mode>

export const Event = VcsEvent

export const Info = Schema.Struct({
  branch: Schema.optional(Schema.String),
  default_branch: Schema.optional(Schema.String),
}).annotate({ identifier: "VcsInfo" })
export type Info = Schema.Schema.Type<typeof Info>

export const FileDiff = Schema.Struct({
  file: Schema.String,
  // Mirrors Snapshot.FileDiff (see #26574). The current producer always
  // populates patch, but loosening matches the sibling schema so a
  // future code path that omits it can't crash /instance/vcs/diff.
  patch: Schema.optional(Schema.String),
  additions: Schema.Finite,
  deletions: Schema.Finite,
  status: Schema.optional(Schema.Literals(["added", "deleted", "modified"])),
}).annotate({ identifier: "VcsFileDiff" })
export type FileDiff = Schema.Schema.Type<typeof FileDiff>

export const ReviewQueryFields = {
  mode: Schema.Literals(["unstaged", "staged", "commit", "history"]),
  commit: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/i))),
  offset: Schema.optional(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 100000 })),
  ),
}
export const ReviewQuery = Schema.Struct(ReviewQueryFields)
export type ReviewQuery = Schema.Schema.Type<typeof ReviewQuery>
export const ReviewResult = Schema.Struct({
  diffs: Schema.Array(FileDiff),
  commits: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, timestamp: Schema.Number })),
  more: Schema.Boolean,
}).annotate({ identifier: "VcsReviewResult" })
export type ReviewResult = Schema.Schema.Type<typeof ReviewResult>

export const FileStatus = Schema.Struct({
  file: Schema.String,
  additions: Schema.Finite,
  deletions: Schema.Finite,
  status: Schema.Literals(["added", "deleted", "modified"]),
}).annotate({ identifier: "VcsFileStatus" })
export type FileStatus = Schema.Schema.Type<typeof FileStatus>

export const ApplyInput = Schema.Struct({
  patch: Schema.String,
})
export type ApplyInput = Schema.Schema.Type<typeof ApplyInput>

export const ApplyResult = Schema.Struct({
  applied: Schema.Boolean,
})
export type ApplyResult = Schema.Schema.Type<typeof ApplyResult>

export class PatchApplyError extends Schema.TaggedErrorClass<PatchApplyError>()("VcsPatchApplyError", {
  message: Schema.String,
  reason: Schema.Literals(["non-git", "not-clean"]),
}) {}

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly branch: () => Effect.Effect<string | undefined>
  readonly defaultBranch: () => Effect.Effect<string | undefined>
  readonly status: () => Effect.Effect<FileStatus[]>
  readonly diff: (mode: Mode, options?: DiffOptions) => Effect.Effect<FileDiff[]>
  readonly diffRaw: () => Effect.Effect<string>
  readonly review: (query: ReviewQuery) => Effect.Effect<ReviewResult>
  readonly apply: (input: ApplyInput) => Effect.Effect<ApplyResult, PatchApplyError>
}

interface State {
  current: string | undefined
  root: Effect.Effect<Git.Base | undefined>
}

const defaultRoot = Effect.fnUntraced(function* (state: State) {
  while (true) {
    const generation = state.root
    const root = yield* generation
    // A metadata change during a lookup replaces the cache generation. Readers
    // converge on the new generation rather than returning the superseded base.
    if (state.root === generation) return root
  }
})

export class Service extends Context.Service<Service, Interface>()("@stodex/Vcs") {}

const layer: Layer.Layer<Service, never, Git.Service | EventV2Bridge.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const git = yield* Git.Service
    const events = yield* EventV2Bridge.Service
    const scope = yield* Scope.Scope

    const state = yield* InstanceState.make<State>(
      Effect.fn("Vcs.state")(function* (ctx) {
        if (ctx.project.vcs !== "git") {
          return { current: undefined, root: Effect.succeed(undefined) }
        }

        const [current, repository] = yield* Effect.all([git.branch(ctx.directory), git.repository(ctx.directory)], {
          concurrency: 2,
        })
        const root = yield* Effect.cached(git.defaultBranch(ctx.directory))
        const value = { current, root }
        const directories = repository ? [...new Set([repository.gitDirectory, repository.commonDirectory])] : []

        const unsubscribe = yield* events.listen((event) => {
          if (event.type !== Watcher.Event.Updated.type || event.location?.directory !== ctx.directory)
            return Effect.void
          const data = event.data as EventV2.Data<typeof Watcher.Event.Updated>
          const head = repository && path.relative(repository.gitDirectory, data.file) === "HEAD"
          const metadata = directories.some((directory) => {
            const file = path.relative(directory, data.file).split(path.sep).join("/")
            if (file.endsWith(".lock")) return false
            return (
              file === "config" ||
              file === "config.worktree" ||
              file === "packed-refs" ||
              file === "refs" ||
              file === "refs/heads" ||
              file === "refs/remotes" ||
              file.startsWith("refs/heads/") ||
              file.startsWith("refs/remotes/")
            )
          })
          if (!head && !metadata) return Effect.void
          return Effect.gen(function* () {
            // Invalidation does not run Git. Concurrent readers share the next
            // lazy lookup, and a burst of file events only replaces that lookup.
            value.root = yield* Effect.cached(git.defaultBranch(ctx.directory))
            if (!head) return
            const next = yield* git.branch(ctx.directory)
            if (next !== value.current) {
              value.current = next
              yield* events.publish(Event.BranchUpdated, { branch: next })
            }
          })
        })
        yield* Effect.addFinalizer(() => unsubscribe)

        return value
      }),
    )

    return Service.of({
      init: Effect.fn("Vcs.init")(function* () {
        yield* InstanceState.get(state).pipe(Effect.forkIn(scope))
      }),
      branch: Effect.fn("Vcs.branch")(function* () {
        return yield* InstanceState.use(state, (x) => x.current)
      }),
      defaultBranch: Effect.fn("Vcs.defaultBranch")(function* () {
        const value = yield* InstanceState.get(state)
        return (yield* defaultRoot(value))?.name
      }),
      status: Effect.fn("Vcs.status")(function* () {
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") return []
        const ref = (yield* git.hasHead(ctx.directory)) ? "HEAD" : undefined
        const [list, stats] = yield* Effect.all(
          [git.status(ctx.directory), ref ? git.stats(ctx.directory, ref) : Effect.succeed([])],
          { concurrency: 2 },
        )
        const map = nums(stats)
        return yield* Effect.forEach(
          list.toSorted((a, b) => a.file.localeCompare(b.file)),
          (item) =>
            Effect.gen(function* () {
              const stat =
                map.get(item.file) ??
                (item.status === "added" ? yield* git.statUntracked(ctx.worktree, item.file) : undefined)
              return {
                file: item.file,
                additions: stat?.additions ?? 0,
                deletions: stat?.deletions ?? 0,
                status: item.status,
              } satisfies FileStatus
            }),
        )
      }),
      diff: Effect.fn("Vcs.diff")(function* (mode: Mode, options?: DiffOptions) {
        const value = yield* InstanceState.get(state)
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") return []
        if (mode === "git") {
          return yield* track(
            git,
            ctx.directory,
            ctx.worktree,
            (yield* git.hasHead(ctx.directory)) ? "HEAD" : undefined,
            options,
          )
        }

        const root = yield* defaultRoot(value)
        if (!root) return []
        if (value.current && value.current === root.name) return []
        const ref = yield* git.mergeBase(ctx.directory, root.ref)
        if (!ref) return []
        return yield* diffAgainstRef(git, ctx.directory, ctx.worktree, ref, options)
      }),
      review: Effect.fn("Vcs.review")(function* (query: ReviewQuery) {
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") return { diffs: [], commits: [], more: false }
        const hasHead = yield* git.hasHead(ctx.directory)
        if (query.mode === "history") {
          if (!hasHead) return { diffs: [], commits: [], more: false }
          const result = yield* git.run(
            ["log", "-51", `--skip=${query.offset ?? 0}`, "--format=%H%x00%s%x00%ct", "-z", "--", "."],
            { cwd: ctx.directory, maxOutputBytes: 1_000_000 },
          )
          if (result.exitCode !== 0) return yield* Effect.die(new Error(result.stderr.toString("utf8")))
          const fields = result.text().split("\0")
          const commits = Array.from({ length: Math.floor(fields.length / 3) }, (_, index) => ({
            id: fields[index * 3].trim(),
            title: fields[index * 3 + 1],
            timestamp: Number(fields[index * 3 + 2]) * 1000,
          }))
          return { diffs: [], commits: commits.slice(0, 50), more: commits.length > 50 }
        }
        if (query.mode === "commit" && !query.commit) return yield* Effect.die(new Error("Select a commit to review"))
        const args =
          query.mode === "commit"
            ? ["show", "--format=", "--root", "--first-parent", query.commit!]
            : ["diff", ...(query.mode === "staged" ? ["--cached"] : [])]
        // These queries read the index/commit directly; they never stage, revert,
        // create a model turn, or change the existing CLI diff modes.
        const result = yield* git.run(
          [
            ...args,
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-renames",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--unified=3",
            "--",
            ".",
          ],
          { cwd: ctx.directory, maxOutputBytes: MAX_TOTAL_PATCH_BYTES },
        )
        if (result.exitCode !== 0 || result.truncated)
          return yield* Effect.die(
            new Error(result.truncated ? "Diff is too large to display" : result.stderr.toString("utf8")),
          )
        const diffs: FileDiff[] = splitGitPatch({ text: result.text(), truncated: false }).flatMap((chunk) => {
          const file = fileFromPatchChunk(chunk)
          if (!file) return []
          const lines = parsePatch(chunk).flatMap((patch) => patch.hunks.flatMap((hunk) => hunk.lines))
          return [
            {
              file,
              patch: chunk,
              additions: lines.filter((line) => line.startsWith("+")).length,
              deletions: lines.filter((line) => line.startsWith("-")).length,
              status: /^new file mode /m.test(chunk)
                ? "added"
                : /^deleted file mode /m.test(chunk)
                  ? "deleted"
                  : "modified",
            },
          ]
        })
        if (query.mode === "unstaged") {
          const untracked = (yield* git.status(ctx.directory)).filter((item) => item.code === "??")
          diffs.push(...(yield* files(git, ctx.worktree, undefined, untracked, new Map(), emptyBatch())))
        }
        return { diffs: diffs.toSorted((a, b) => a.file.localeCompare(b.file)), commits: [], more: false }
      }),
      diffRaw: Effect.fn("Vcs.diffRaw")(function* () {
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") return ""
        const [hasHead, status] = yield* Effect.all([git.hasHead(ctx.directory), git.status(ctx.directory)], {
          concurrency: 2,
        })
        const tracked = hasHead ? (yield* git.patchAll(ctx.directory, "HEAD")).text : ""
        const untracked = yield* Effect.forEach(
          status.filter((item) => item.code === "??"),
          (item) => git.patchUntracked(ctx.worktree, item.file).pipe(Effect.map((patch) => patch.text)),
        )
        return [tracked, ...untracked].filter(Boolean).join("\n")
      }),
      apply: Effect.fn("Vcs.apply")(function* (input: ApplyInput) {
        const ctx = yield* InstanceState.context
        if (ctx.project.vcs !== "git") {
          return yield* new PatchApplyError({
            message: "Patch can't be applied because the project is not git-based",
            reason: "non-git",
          })
        }
        const applied = yield* git.applyPatch(ctx.directory, input.patch)
        if (applied.exitCode !== 0) {
          return yield* new PatchApplyError({
            message: "Patch can't be applied",
            reason: "not-clean",
          })
        }
        return { applied: true }
      }),
    })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [Git.node, EventV2Bridge.node] })

export * as Vcs from "./vcs"
