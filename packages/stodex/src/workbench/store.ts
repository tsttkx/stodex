import path from "node:path"
import { constants } from "node:fs"
import { copyFile, lstat, realpath, readdir, mkdir, rename, unlink, open } from "node:fs/promises"
import { Schema, type Types } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import { Flock } from "@stodex-ai/core/util/flock"
import { arrangeDraftNodes, checkCanvasWorkflow } from "./workflow"

export class WorkbenchConflict extends Error {}
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT"
const within = (root: string, target: string) => {
  const relative = path.relative(root, target)
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}
const name = (id: string) => `${Schema.decodeUnknownSync(Workbench.ID)(id)}.json`
const isLibraryItem = (kind: Workbench.Kind) => kind !== "workflow" && kind !== "experience"
const treeLock = (root: string) => path.join(root, ".stodex", "workspace", "library-tree")
const itemFile = (root: string, id: string) => path.join(root, ".stodex", "workspace", "items", name(id))

export async function listWorkbench(
  directory: string,
  cursor?: string,
  kind?: Workbench.Kind,
  trash = false,
  match?: (item: Workbench.Item) => boolean,
): Promise<Workbench.Listing> {
  const root = await projectRoot(directory)
  const folder = path.join(root, ".stodex", "workspace", "items")
  await checkPath(root, folder)
  const entries = await readdir(folder).catch((error: unknown) => {
    if (missing(error)) return []
    throw error
  })
  if (cursor) Schema.decodeUnknownSync(Workbench.ID)(cursor)
  const pageSize = 50
  const ordered = entries
    .filter((entry) => /^wsi_[a-f0-9]{12}_[a-f0-9-]{36}\.json$/.test(entry))
    .map((entry) => entry.slice(0, -5))
    .filter((id) => !cursor || id < cursor)
    .toSorted()
    .reverse()
  const ids = match ? ordered : ordered.slice(0, pageSize + 1)
  const scanEnd = match ? ids.length : Math.min(ids.length, pageSize)
  const items: Workbench.Summary[] = []
  const publications = kind === "workflow" && ids.length ? await publicationFiles(root) : []
  for (let offset = 0; offset < scanEnd; offset += 8) {
    const batch = await Promise.all(ids.slice(offset, Math.min(offset + 8, scanEnd)).map(async (id) => {
      const item = await readStoredWorkbench(root, id).catch((error: unknown) => {
        if (missing(error)) return undefined
        throw error
      })
      if (!item || (kind && item.data.kind !== kind) || (match && !match(item))) return
      if (trash) return isLibraryItem(item.data.kind) && item.deletedAt !== undefined ? item : undefined
      if (!(await inTrash(root, item))) return item
    }))
    const matched = batch.filter((item) => item !== undefined)
    const room = pageSize - items.length
    items.push(
      ...await Promise.all(matched.slice(0, room).map(async (item) => ({
        id: item.id,
        kind: item.data.kind,
        title: item.title,
        description: item.description,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        revision: item.revision,
        ...(item.parentID ? { parentID: item.parentID } : {}),
        ...(item.deletedAt === undefined ? {} : { deletedAt: item.deletedAt }),
        ...(item.sourceSessionID ? { sourceSessionID: item.sourceSessionID } : {}),
        ...(item.data.kind === "experience" ? { status: item.data.status } : {}),
        ...(item.data.kind === "file" ? { path: item.data.path } : {}),
        ...(item.image ? { image: item.image } : {}),
        ...(item.data.kind === "workflow" ? {
          nodes: item.data.nodes.length,
          ...(publications.length ? { publishedRevision: (await readPublished(root, item.id, publications, false))?.publication.revision } : {}),
        } : {}),
      }))),
    )
    if (match && items.length === pageSize) {
      const more = matched.length > room || offset + batch.length < scanEnd
      return { items, ...(more ? { cursor: items[pageSize - 1].id } : {}) }
    }
  }
  return { items, ...(!match && ids.length > pageSize ? { cursor: ids[pageSize - 1] } : {}) }
}

export async function readWorkbench(directory: string, id: string): Promise<Workbench.Item> {
  const root = await projectRoot(directory)
  const item = await readStoredWorkbench(root, id)
  if (item.data.kind === "workflow" && item.deletedAt !== undefined) throw new Error("This workflow has been deleted")
  if (await inTrash(root, item)) throw new Error("This item is in the library trash")
  return item
}

async function readStoredWorkbench(root: string, id: string) {
  const item = await readItemDocument(root, itemFile(root, id))
  if (item.id !== id) throw new Error("Workspace item ID does not match its filename")
  return item
}

async function readItemDocument(root: string, file: string) {
  await checkPath(root, file)
  const info = await lstat(file).catch((error: unknown) => {
    if (missing(error)) throw new Error("Workspace item was not found")
    throw error
  })
  if (!info.isFile() || info.size > 1_000_000) throw new Error("Workspace item is not a supported document")
  return Schema.decodeUnknownSync(Workbench.Item)(await Bun.file(file).json())
}

async function inTrash(root: string, item: Workbench.Item) {
  if (item.deletedAt !== undefined) return true
  const visited = new Set([item.id])
  let parentID = item.parentID
  while (parentID) {
    if (visited.has(parentID)) throw new Error("The library contains a parent cycle")
    visited.add(parentID)
    const parent = await readStoredWorkbench(root, parentID)
    if (parent.deletedAt !== undefined) return true
    parentID = parent.parentID
  }
  return false
}

async function validateParent(root: string, id: string, kind: Workbench.Kind, parentID: string) {
  if (!isLibraryItem(kind) || kind === "space") throw new Error("This item must stay at the library root")
  const visited = new Set([id])
  let current: string | undefined | null = parentID
  while (current) {
    if (visited.has(current)) throw new Error("An item cannot be moved into itself or one of its descendants")
    visited.add(current)
    const parent = await readStoredWorkbench(root, current)
    if (parent.deletedAt !== undefined) throw new Error("Restore the parent before using this item")
    if (!["page", "folder", "space"].includes(parent.data.kind)) throw new Error("Choose a page, folder or space")
    current = parent.parentID
  }
}

export type WorkbenchDelivery = { id: string; sourceRun: NonNullable<Workbench.Item["sourceRun"]> }

export async function saveWorkbench(directory: string, payload: Workbench.Save, options?: {
  delivery?: WorkbenchDelivery
  image?: Workbench.Image
}) {
  const root = await projectRoot(directory)
  const input = Schema.decodeUnknownSync(Schema.toType(Workbench.Save))(payload)
  if (!input.title.trim() || input.title.length > 200 || input.description.length > 2_000)
    throw new Error("Give the item a title under 200 characters and a description under 2,000 characters")
  if (JSON.stringify(input).length > 200_000 || JSON.stringify(input).includes("\\u0000"))
    throw new Error("Workspace documents must be text under 200,000 characters")
  const delivery = options?.delivery
  const id = delivery?.id ?? input.id ?? `wsi_${Date.now().toString(16).padStart(12, "0")}_${crypto.randomUUID()}`
  const file = itemFile(root, id)
  await checkPath(root, file)
  await mkdir(path.dirname(file), { recursive: true })
  await checkPath(root, file)
  const save = () => Flock.withLock(file, async () => {
    await checkPath(root, file)
    const exists = await Bun.file(file).exists()
    const previous = exists ? await readWorkbench(root, id) : undefined
    if (delivery && previous) {
      if (previous.sourceRun?.runId !== delivery.sourceRun.runId || previous.sourceRun.itemID !== delivery.sourceRun.itemID ||
        previous.data.kind !== input.data.kind) throw new WorkbenchConflict("The delivery ID is already in use")
      return previous
    }
    if ((previous?.revision ?? undefined) !== input.expectedRevision || (!!input.id && !!input.expectedRevision && !previous))
      throw new WorkbenchConflict("This item changed. Reload it before saving; your edits are still available.")
    if (previous && previous.data.kind !== input.data.kind) throw new Error("An item's type cannot be changed")
    const parentID = input.parentID === undefined ? previous?.parentID : input.parentID
    if (parentID) await validateParent(root, id, input.data.kind, parentID)
    const data = await validateData(root, input.data)
    const sourceRun = previous?.sourceRun ?? delivery?.sourceRun
    const image = previous ? previous.image : options?.image
    const revision = crypto.randomUUID()
    const versionPath = data.kind === "file"
      ? previous?.data.kind === "file" && previous.data.path === data.path && previous.versionPath
        ? previous.versionPath
        : await copyLibraryFile(root, data.path, ["versions", id, revision])
      : undefined
    const item: Workbench.Item = {
      id,
      title: input.title.trim(),
      description: input.description,
      ...(sourceRun ? { sourceRun } : {}),
      ...(image ? { image } : {}),
      ...((previous?.sourceSessionID ?? input.sourceSessionID)
        ? { sourceSessionID: previous?.sourceSessionID ?? input.sourceSessionID }
        : {}),
      data: !previous && input.sourceSessionID && data.kind === "workflow" ? arrangeDraftNodes(data) : data,
      ...(parentID ? { parentID } : {}),
      ...(versionPath ? { versionPath } : {}),
      revision,
      createdAt: previous?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    }
    if (previous && isLibraryItem(item.data.kind)) await archiveLibraryItem(root, previous)
    await writeText(root, file, JSON.stringify(item, null, 2) + "\n")
    return item
  }, { timeoutMs: 15_000 })
  return isLibraryItem(input.data.kind) ? Flock.withLock(treeLock(root), save, { timeoutMs: 15_000 }) : save()
}

export async function mutateLibrary(directory: string, input: Workbench.LibraryMutation) {
  const root = await projectRoot(directory)
  const file = itemFile(root, input.id)
  return Flock.withLock(treeLock(root), () => Flock.withLock(file, async () => {
    const current = await readStoredWorkbench(root, input.id)
    if (!isLibraryItem(current.data.kind)) throw new Error("Choose a library item")
    if (current.revision !== input.expectedRevision) throw new WorkbenchConflict("The library item changed. Reload it and try again.")
    if (current.parentID) await validateParent(root, current.id, current.data.kind, current.parentID)
    if (input.action === "restore" && current.deletedAt === undefined) throw new Error("This item is already in the library")
    if (input.action !== "restore" && current.deletedAt !== undefined) throw new Error("Restore this item from the trash first")
    const revision = crypto.randomUUID()
    const updatedAt = Date.now()
    const next: Types.Mutable<Workbench.Item> = { ...current, revision, updatedAt }
    if (input.action === "trash") next.deletedAt = updatedAt
    if (input.action === "restore") delete next.deletedAt
    if (input.action === "record-version") {
      if (current.data.kind !== "file") throw new Error("Only files have a separate snapshot action")
      next.versionPath = await copyLibraryFile(root, current.data.path, ["versions", current.id, revision])
    }
    if (input.action === "restore-version") {
      if (!input.revision) throw new Error("Choose a revision to restore")
      const archived = await readLibraryRevision(root, current.id, input.revision)
      if (archived.data.kind !== current.data.kind) throw new Error("The revision belongs to a different item type")
      next.title = archived.title
      next.description = archived.description
      next.data = archived.data
      if (archived.data.kind === "file") {
        if (!archived.versionPath) throw new Error("The original file bytes were not captured for this revision")
        next.data = { kind: "file", path: await copyLibraryFile(root, archived.versionPath, ["assets", revision]) }
        next.versionPath = archived.versionPath
      }
    }
    await archiveLibraryItem(root, current)
    await writeText(root, file, JSON.stringify(next, null, 2) + "\n")
    return next
  }))
}

export async function deleteCanvasWorkflow(directory: string, id: string, expectedRevision: string) {
  const root = await projectRoot(directory)
  const file = itemFile(root, id)
  return Flock.withLock(file, async () => {
    const current = await readStoredWorkbench(root, id)
    if (current.data.kind !== "workflow") throw new Error("Choose a canvas workflow")
    if (current.deletedAt === undefined && current.revision !== expectedRevision)
      throw new WorkbenchConflict("The workflow changed. Reload it before deleting it.")
    const now = Date.now()
    const deleted = current.deletedAt === undefined
      ? { ...current, deletedAt: now, updatedAt: now, revision: crypto.randomUUID() }
      : current
    // Keep the ID occupied so an old project import or a delayed save cannot recreate this workflow.
    if (deleted !== current) await writeText(root, file, JSON.stringify(deleted, null, 2) + "\n")
    // A renamed workflow can have multiple published names. Match the full ID in each
    // script header. A retry also finishes removing publications after a partial failure.
    for (const entry of await publicationFiles(root)) {
      const owned = await readPublished(root, id, [entry], false)
      if (owned) await unlink(path.join(root, owned.publication.path))
    }
    return deleted
  }, { timeoutMs: 15_000 })
}

export async function libraryHistory(directory: string, id: string) {
  const root = await projectRoot(directory)
  const current = await readWorkbench(root, id)
  if (!isLibraryItem(current.data.kind)) throw new Error("Choose a library item")
  const folder = revisionFolder(root, id)
  await checkPath(root, folder)
  const entries = await readdir(folder).catch((error: unknown) => {
    if (missing(error)) return []
    throw error
  })
  const revisions = entries.filter((entry) => /^\d{13}_[0-9a-f-]{36}\.json$/.test(entry)).toSorted().reverse().slice(0, 50)
  const prior = await Promise.all(revisions.map((entry) => readItemDocument(root, path.join(folder, entry))))
  return [current, ...prior.filter((entry) => entry.id === id && entry.revision !== current.revision)]
}

export async function importProjectLibrary(sourceDirectory: string, directory: string) {
  const source = await projectRoot(sourceDirectory)
  if (path.relative(source, directory) === "") return
  const targets = path.join(directory, ".stodex", "workspace", "items")
  const originals = path.join(source, ".stodex", "workspace", "items")
  await checkPath(source, originals)
  await Flock.withLock(treeLock(directory), () => Flock.withLock(treeLock(source), async () => {
    const items = (await readdir(originals).catch((error: unknown) => {
      if (missing(error)) return []
      throw error
    })).filter((entry) => /^wsi_[a-f0-9]{12}_[a-f0-9-]{36}\.json$/.test(entry))
    if (!items.length) return
    await checkPath(directory, targets)
    await mkdir(targets, { recursive: true })
    const imported = new Set<string>()
    const importItem = async (id: string, ancestors: Set<string>) => {
      if (ancestors.has(id)) throw new Error("The original library contains a parent cycle")
      if (imported.has(id)) return
      const target = itemFile(directory, id)
      await checkPath(directory, target)
      if (await Bun.file(target).exists()) {
        imported.add(id)
        return
      }
      const item = await readStoredWorkbench(source, id)
      if (!isLibraryItem(item.data.kind)) return
      if (item.parentID) {
        await importItem(item.parentID, new Set([...ancestors, id]))
        const parent = await readStoredWorkbench(directory, item.parentID)
        if (!["page", "folder", "space"].includes(parent.data.kind))
          throw new Error("An original library item has an invalid parent")
      }

      const history = revisionFolder(source, id)
      await checkPath(source, history)
      const revisions = await readdir(history).catch((error: unknown) => {
        if (missing(error)) return []
        throw error
      })
      for (const entry of revisions.filter((filename) => /^\d{13}_[0-9a-f-]{36}\.json$/.test(filename))) {
        const revision = await readItemDocument(source, path.join(history, entry))
        if (revision.id !== id || revision.data.kind !== item.data.kind || !entry.endsWith(`_${revision.revision}.json`))
          throw new Error("Invalid original library revision")
        await archiveLibraryItem(directory, await relocateLibraryFile(source, directory, revision, true))
      }
      await writeText(directory, target, JSON.stringify(await relocateLibraryFile(source, directory, item, false)) + "\n")
      imported.add(id)
    }
    for (const entry of items) await importItem(entry.slice(0, -5), new Set())
  }))
}

/** Adopt legacy definitions without editing their source or replacing a newer shared revision. */
export async function importProjectDefinitions(sourceDirectory: string, target: string) {
  const source = await projectRoot(sourceDirectory)
  if (path.relative(source, target) === "") return
  const originals = path.join(source, ".stodex", "workspace", "items")
  await checkPath(source, originals)
  const entries = await readdir(originals).catch((error: unknown) => {
    if (missing(error)) return []
    throw error
  })
  for (const entry of entries.filter(file => /^wsi_[a-f0-9]{12}_[a-f0-9-]{36}\.json$/.test(file))) {
    const id = entry.slice(0, -5)
    const file = itemFile(target, id)
    await checkPath(target, file)
    if (await Bun.file(file).exists()) continue
    const item = await readStoredWorkbench(source, id)
    if (isLibraryItem(item.data.kind)) continue
    await mkdir(path.dirname(file), { recursive: true })
    await Flock.withLock(file, async () => {
      if (await Bun.file(file).exists()) return
      if (item.data.kind === "workflow" && item.deletedAt === undefined) {
        const published = await readPublished(source, id, await publicationFiles(source))
        if (published) {
          const script = path.join(target, published.publication.path)
          await checkPath(target, script)
          await mkdir(path.dirname(script), { recursive: true })
          if (!await Bun.file(script).exists()) await writeText(target, script, published.source)
        }
      }
      await writeText(target, file, JSON.stringify(item, null, 2) + "\n")
    })
  }
}

async function relocateLibraryFile(source: string, directory: string, item: Workbench.Item, archive: boolean) {
  if (item.data.kind !== "file") return item
  const snapshot = item.versionPath
    ? await importLibraryAsset(source, directory, item.id, item.versionPath, "versions")
    : undefined
  const current = archive && snapshot?.file
    ? snapshot
    : await importLibraryAsset(source, directory, item.id, item.data.path, "assets", archive ? undefined : snapshot?.file)
  const relocated: Types.Mutable<Workbench.Item> = { ...item, data: { kind: "file", path: current.path } }
  delete relocated.versionPath
  if (snapshot?.file) relocated.versionPath = snapshot.path
  return relocated
}

async function importLibraryAsset(
  source: string,
  directory: string,
  id: string,
  from: string,
  kind: "assets" | "versions",
  fallback?: string,
) {
  const original = path.resolve(source, from)
  if (!from.trim() || from.includes("\0") || original === source || !within(source, original))
    throw new Error("An original library file escapes its project")
  const relative = path.relative(source, original).split(path.sep).join("/")
  const hash = new Bun.CryptoHasher("sha256").update(relative).digest("hex")
  const target = path.join(directory, ".stodex", "workspace", kind, id, hash, path.basename(original))
  const destination = path.relative(directory, target).split(path.sep).join("/")
  const resolved = await realpath(original).catch((error: unknown) => {
    if (missing(error)) return undefined
    throw error
  })
  if (resolved) await checkPath(source, resolved)
  const file = resolved && (await lstat(resolved)).isFile() ? resolved : fallback
  if (!file) return { path: destination, file: undefined }
  await checkPath(directory, target)
  if (await Bun.file(target).exists()) return { path: destination, file: target }
  await mkdir(path.dirname(target), { recursive: true })
  await checkPath(directory, target)
  const temporary = `${target}.${crypto.randomUUID()}.tmp`
  await copyFile(file, temporary, constants.COPYFILE_EXCL)
    .then(() => rename(temporary, target))
    .finally(() => unlink(temporary).catch(() => undefined))
  return { path: destination, file: target }
}

const revisionFolder = (root: string, id: string) => path.join(root, ".stodex", "workspace", "history", name(id).slice(0, -5))

async function readLibraryRevision(root: string, id: string, revision: string) {
  if (!/^[0-9a-f-]{36}$/.test(revision)) throw new Error("Invalid library revision")
  const folder = revisionFolder(root, id)
  await checkPath(root, folder)
  const file = (await readdir(folder)).find((entry) => /^\d{13}_/.test(entry) && entry.endsWith(`_${revision}.json`))
  if (!file) throw new Error("This revision is no longer available")
  const item = await readItemDocument(root, path.join(folder, file))
  if (item.id !== id || item.revision !== revision) throw new Error("Invalid library revision document")
  return item
}

async function archiveLibraryItem(root: string, item: Workbench.Item) {
  if (!/^[0-9a-f-]{36}$/.test(item.revision)) throw new Error("Invalid library revision")
  const directory = revisionFolder(root, item.id)
  await checkPath(root, directory)
  await mkdir(directory, { recursive: true })
  await writeText(root, path.join(directory, `${String(item.updatedAt).padStart(13, "0")}_${item.revision}.json`), JSON.stringify(item) + "\n")
}

async function copyLibraryFile(root: string, source: string, storage: string[]) {
  const original = await realpath(path.resolve(root, source))
  if (!within(root, original) || !(await lstat(original)).isFile()) throw new Error("Choose a file in the current project")
  const saved = path.join(root, ".stodex", "workspace", ...storage, path.basename(source))
  await checkPath(root, saved)
  await mkdir(path.dirname(saved), { recursive: true })
  await checkPath(root, saved)
  await copyFile(original, saved, constants.COPYFILE_EXCL)
  return path.relative(root, saved).split(path.sep).join("/")
}

export const libraryFileByteLimit = 20 * 1024 * 1024

export async function uploadLibraryFile(directory: string, input: Workbench.LibraryUpload) {
  if (input.base64.length > Math.ceil(libraryFileByteLimit / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.base64))
    throw new Error("Choose a file no larger than 20 MB")
  const data = Buffer.from(input.base64, "base64")
  if (data.toString("base64") !== input.base64) throw new Error("Invalid library file data")
  const isNewImage = !input.id && /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(input.filename)
  if (input.referencePhoto && !isNewImage) throw new Error("Choose a new supported image to use as a reference photo")
  return saveLibraryBytes(directory, { ...input, bytes: data }, isNewImage
    ? { source: "uploaded", ...(input.referencePhoto ? { reference: true } : {}) }
    : undefined)
}

export async function saveLibraryBytes(
  directory: string,
  input: Omit<Workbench.LibraryUpload, "base64" | "referencePhoto"> & { bytes: Uint8Array; title?: string; description?: string },
  image?: Workbench.Image,
) {
  const root = await projectRoot(directory)
  if (!!input.id !== !!input.expectedRevision) throw new Error("Choose a library item and its current revision")
  const previous = input.id ? await readWorkbench(root, input.id) : undefined
  if (previous) {
    if (previous.data.kind !== "file" || path.basename(previous.data.path) !== input.filename)
      throw new Error("Save the file using its original filename")
    if (previous.revision !== input.expectedRevision)
      throw new WorkbenchConflict("The library item changed. Reload it before saving.")
  }
  if (!input.filename.trim() || input.filename.length > 200 || /[\x00-\x1f<>:"/\\|?*]|[. ]$/.test(input.filename) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(input.filename))
    throw new Error("Choose a file with a valid filename")
  if (input.bytes.byteLength > libraryFileByteLimit) throw new Error("Choose a file no larger than 20 MB")
  const file = path.join(root, ".stodex", "workspace", "assets", crypto.randomUUID(), input.filename)
  await checkPath(root, file)
  await mkdir(path.dirname(file), { recursive: true })
  await checkPath(root, file)
  const handle = await open(file, "wx", 0o600)
  return handle.writeFile(input.bytes).finally(() => handle.close()).then(() => saveWorkbench(root, {
    id: previous?.id,
    expectedRevision: input.expectedRevision,
    title: previous?.title ?? input.title ?? input.filename,
    description: previous?.description ?? input.description ?? "",
    sourceSessionID: input.sourceSessionID,
    parentID: previous ? undefined : input.parentID,
    data: { kind: "file", path: path.relative(root, file).split(path.sep).join("/") },
  }, { image })).catch(async (error: unknown) => {
    await unlink(file).catch(() => undefined)
    throw error
  })
}

export async function publishWorkbench(directory: string, id: string, revision: string) {
  const root = await projectRoot(directory)
  const item = await readWorkbench(root, id)
  if (item.revision !== revision) throw new WorkbenchConflict("The workflow changed. Reload it before using it.")
  const compiled = await checkCanvasWorkflow(item)
  const target = path.join(root, ".stodex", "workflows", `${compiled.name}.js`)
  await checkPath(root, target)
  await mkdir(path.dirname(target), { recursive: true })
  await checkPath(root, target)
  return Flock.withLock(path.join(root, ".stodex", "workspace", "items", name(id)), () =>
    Flock.withLock(target, async () => {
      const current = await readWorkbench(root, id)
      if (current.revision !== revision) throw new WorkbenchConflict("The workflow changed. Reload it before using it.")
      await checkPath(root, target)
      if (await Bun.file(target).exists()) {
        const info = await lstat(target)
        if (
          !info.isFile() ||
          info.size > 1_000_000 ||
          !(await Bun.file(target).text()).startsWith(`// Stodex visual workflow ${id}\n`)
        )
          throw new Error("An unrelated workflow already uses this filename")
      }
      const { parseScript } = await import("@stodex-ai/workflow-engine")
      parseScript(compiled.source)
      await writeText(root, target, compiled.source)
      return {
        name: compiled.name,
        path: path.relative(root, target).split(path.sep).join("/"),
        revision,
        publishedAt: Date.now(),
      }
    }),
  )
}

export async function readPublication(directory: string, id: string) {
  const root = await projectRoot(directory)
  const item = await readWorkbench(root, id)
  if (item.data.kind !== "workflow") throw new Error("This item is not a workflow")
  return readPublished(root, id, await publicationFiles(root))
}

async function publicationFiles(root: string) {
  const folder = path.join(root, ".stodex", "workflows")
  await checkPath(root, folder)
  const entries = await readdir(folder).catch((error: unknown) => {
    if (missing(error)) return []
    throw error
  })
  return entries.filter((file) => /^studio-[a-z0-9-]{1,78}\.js$/.test(file))
}

async function readPublished(root: string, id: string, entries: string[], full = true) {
  const suffix = `-${id.slice(-8)}.js`
  const candidates = await Promise.all(entries.filter((file) => file.endsWith(suffix)).map(async (file) => {
    const absolute = path.join(root, ".stodex", "workflows", file)
    await checkPath(root, absolute)
    const info = await lstat(absolute)
    if (!info.isFile() || info.size > 1_000_000) return
    const fileData = Bun.file(absolute)
    const source = await (full ? fileData : fileData.slice(0, 512)).text()
    if (!source.startsWith(`// Stodex visual workflow ${id}\n`)) return
    const revision = /^\/\/ Revision: ([a-f0-9-]+)$/m.exec(source)?.[1]
    const publication: Workbench.Publication = {
      name: file.slice(0, -3),
      path: `.stodex/workflows/${file}`,
      publishedAt: Math.floor(info.mtimeMs),
      ...(revision ? { revision } : {}),
    }
    const maxConcurrency = Number(/^\/\/ Max concurrency: (\d+)$/m.exec(source)?.[1])
    return { source, publication, maxConcurrency: maxConcurrency >= 1 && maxConcurrency <= 16 ? maxConcurrency : undefined }
  }))
  return candidates.filter((item) => item !== undefined)
    .sort((a, b) => (b.publication.publishedAt ?? 0) - (a.publication.publishedAt ?? 0))[0]
}

async function validateData(root: string, data: Workbench.Data): Promise<Workbench.Data> {
  if (data.kind === "workflow") {
    const graphs = [data, ...Object.values(data.scopes ?? {})]
    if (
      graphs.reduce((total, graph) => total + graph.nodes.length, 0) > 64 ||
      graphs.reduce((total, graph) => total + graph.edges.length, 0) > 256 ||
      data.name.length > 60 ||
      graphs.some((graph) => graph.nodes.some((node) => node.prompt.length > 20_000))
    )
      throw new Error("Keep workflows under 64 nodes, 256 connections and 20,000 characters per prompt")
    return data
  }
  if (data.kind !== "file") return data
  if (data.path.includes("\0") || !data.path.trim() || data.path.length > 4096) throw new Error("Choose a project file")
  const absolute = path.resolve(root, data.path)
  if (!within(root, absolute)) throw new Error("The file must belong to the current project")
  const resolved = await realpath(absolute)
  if (!within(root, resolved) || !(await lstat(resolved)).isFile())
    throw new Error("The file must belong to the current project")
  return { kind: "file", path: path.relative(root, absolute).split(path.sep).join("/") }
}

async function projectRoot(directory: string) {
  const root = await realpath(directory)
  // Bun's Windows realpath can return a drive root without its trailing separator.
  return /^[a-z]:$/i.test(root) ? `${root}${path.sep}` : root
}

export async function checkPath(root: string, target: string) {
  if (!within(root, target)) throw new Error("Workspace item escapes the project")
  const parts = path.relative(root, target).split(path.sep)
  for (let index = 0; index < parts.length; index++) {
    const selected = path.join(root, ...parts.slice(0, index + 1))
    const info = await lstat(selected).catch((error: unknown) => {
      if (missing(error)) return undefined
      throw error
    })
    if (!info) continue
    if (info.isSymbolicLink()) throw new Error("Workspace storage cannot traverse a symbolic link or junction")
    if (!within(root, await realpath(selected))) throw new Error("Workspace storage escapes the project")
  }
}

async function writeText(root: string, file: string, content: string) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`
  await checkPath(root, file)
  await open(temporary, "wx", 0o600)
    .then((file) => file.writeFile(content, "utf8").finally(() => file.close()))
    .then(async () => {
      const waits = process.platform === "win32" ? [0, 20, 60, 120, 240, 480] : [0]
      for (const delay of waits) {
        if (delay) await Bun.sleep(delay)
        await checkPath(root, file)
        // A Windows reader can temporarily prevent replace-by-rename.
        // Retrying preserves the last saved file if the reader does not release it.
        const replaced = await rename(temporary, file).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (delay !== waits.at(-1) && ["EPERM", "EBUSY", "EACCES"].includes(error.code ?? "")) return false
            throw error
          },
        )
        if (replaced) return
      }
    })
    .finally(() => unlink(temporary).catch(() => undefined))
}
