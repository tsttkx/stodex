import { mkdir } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Flock } from "@stodex-ai/core/util/flock"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { sharedWorkbench } from "./shared"
import { checkPath, readWorkbench, saveWorkbench, WorkbenchConflict, writeText } from "./store"

export async function saveAutoExperience(data: string, input: {
  directory: string
  sessionID: string
  memoryKey?: string
  title: string
  when: string
  steps: readonly string[]
  exceptions: string
}) {
  if (!path.isAbsolute(input.directory) || !input.sessionID.trim()) return
  const directory = path.resolve(input.directory)
  const title = input.title.trim()
  const file = input.memoryKey?.trim()
  if (!title || !input.steps.length || input.steps.some(step => !step.trim())) return
  if (file && /[\\/]/.test(file)) return

  const project = normalizePath(directory)
  const titleKey = digest(["auto-experience", project, "title", title.normalize("NFC")])
  const hash = file ? digest(["auto-experience", project, "memory", normalizePath(file)]) : titleKey
  const uuid = [hash.slice(12, 20), hash.slice(20, 24), hash.slice(24, 28), hash.slice(28, 32), hash.slice(32, 44)]
  const id = `wsi_${hash.slice(0, 12)}_${uuid.join("-")}`
  const root = await sharedWorkbench(data)
  const folder = path.join(root, ".stodex", "workspace", "auto-experiences")
  // A later turn may omit the feedback file. Reserve each title for its
  // original source, including after renames/deletions, without guessing which
  // draft should be edited when the incoming source differs.
  const owner = path.join(folder, `title-${titleKey}`)
  await using lock = await Flock.acquire(owner, { timeoutMs: 15_000 })
  const claim = await checkPath(root, owner)
  if (claim && (!claim.isFile() || claim.size !== 64 || await Bun.file(owner).text() !== hash)) return
  const marker = path.join(folder, id)
  const info = await checkPath(root, marker)
  if (info && (!info.isFile() || info.size !== 64)) return
  const previous = info ? await readWorkbench(root, id).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  }) : undefined
  // Only our last saved revision is eligible. A manual edit (even a revert),
  // a deleted draft or a crash between writes must never allow an overwrite.
  if (info && !previous) return
  if (previous && (previous.data.kind !== "experience" || previous.data.status !== "draft" ||
    await Bun.file(marker).text() !== signature(previous))) return
  const draft: Workbench.Experience = {
    kind: "experience",
    status: "draft",
    when: input.when,
    steps: input.steps,
    exceptions: input.exceptions,
    source: previous?.data.kind === "experience"
      ? previous.data.source
      : `项目记忆 · ${path.basename(directory) || "本地项目"}`,
  }
  if (previous?.title === title && isDeepStrictEqual(previous.data, draft)) return
  if (!claim) {
    await mkdir(folder, { recursive: true })
    await writeText(root, owner, hash)
  }
  const saved = await saveWorkbench(root, {
    id,
    expectedRevision: previous?.revision,
    sourceSessionID: input.sessionID,
    title,
    description: input.when.trim() ? input.when : experiencePreview(input.steps[0]!),
    data: draft,
  }).catch((error: unknown) => {
    if (!(error instanceof WorkbenchConflict)) throw error
  })
  if (!saved) return
  await writeText(root, marker, signature(saved))
  return saved
}

export function experiencePreview(content: string) {
  return content.trimStart().split(/[\r\n]/, 1)[0]!.trim().slice(0, 100)
}

function normalizePath(value: string) {
  return process.platform === "win32" ? value.toLowerCase() : value
}

function digest(value: unknown) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex")
}

function signature(item: Workbench.Item) {
  return digest([item.id, item.revision, item.sourceSessionID, item.title, item.description, item.data])
}

export * as AutoExperience from "./auto-experience"
