import path from "node:path"
import { constants, type Stats } from "node:fs"
import { access, copyFile, lstat, realpath, readdir, mkdir, rename, unlink, open } from "node:fs/promises"
import { Schema, type Types } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import { Flock } from "@stodex-ai/core/util/flock"
import { arrangeDraftNodes, checkCanvasWorkflow } from "./workflow"
import { personalMaterialsRoot } from "@stodex-ai/core/personal-materials"
import { captionSuffix, isMediaType, LibraryIndex, type IndexFilter, type LibraryScope } from "./search-index"
import { librarySearch } from "./search"
import { resolvePersonalLibrary } from "./personal-library"

export class WorkbenchConflict extends Error {}
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT"
const contained = (relative: string) =>
  !relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
const within = (root: string, target: string) => contained(path.relative(root, target))
const name = (id: string) => `${Schema.decodeUnknownSync(Workbench.ID)(id)}.json`
const decodeCatalogItem = Schema.decodeUnknownSync(Schema.fromJsonString(Workbench.Item))
const isLibraryItem = (kind: Workbench.Kind) => kind !== "workflow" && kind !== "experience"
const treeLock = (root: string) => path.join(root, ".stodex", "workspace", "library-tree")
const itemFile = (root: string, id: string) => path.join(root, ".stodex", "workspace", "items", name(id))

const catalog = new Map<string, { signature: string; item: Workbench.Item; bytes: number }>()
const loading = new Map<string, { signature: string; item: Promise<Workbench.Item> }>()
let catalogBytes = 0
type CatalogDirectory = {
  root: string
  folder: string
  info: Stats | undefined
  filter?: IndexFilter
  pendingParent?: Promise<Stats>
}

let recentIndex: { path: string; root: string; current: Promise<LibraryIndex> } | undefined

async function personalIndex(root: string, storage: { data: string; cache: string }) {
  if (path.basename(root) !== "library" || path.relative(root, path.join(personalMaterialsRoot(storage.data), "library"))) return
  const file = path.join(storage.cache, "library-search-v1")
  if (recentIndex?.path !== file || recentIndex.root !== root) {
    const current = checkPath(storage.cache, file).then(async info => {
      if (!info?.isFile() || info.size > 5 * 1024 * 1024) return new LibraryIndex(root)
      return new LibraryIndex(root, await Bun.file(file).text())
    }).catch(() => new LibraryIndex(root))
    recentIndex = { path: file, root, current }
  }
  const data = await recentIndex.current
  return {
    data,
    save: async () => {
      const snapshot = data.snapshot()
      // A read-only drive, low disk space or a damaged index must never
      // prevent returning results from the actual documents.
      if (snapshot) await writeText(storage.cache, file, snapshot).catch(() => undefined)
    },
  }
}

// The items directory has already been checked for links. Revalidate every leaf,
// including on cache hits: another client can replace a document between searches.
function catalogItem(directory: CatalogDirectory, id: string): Promise<Workbench.Item>
function catalogItem(directory: CatalogDirectory, id: string, scan: true | "captions"): Promise<Workbench.Item | undefined>
async function catalogItem(directory: CatalogDirectory, id: string, scan: boolean | "captions" = false) {
  const file = path.join(directory.folder, name(id))
  const info = await lstat(file)
  if (info.isSymbolicLink()) throw new Error("Workspace storage cannot traverse a symbolic link or junction")
  if (!info.isFile() || info.size > 1_000_000) throw new Error("Workspace item is not a supported document")
  const signature = fileSignature(info)
  if (scan && directory.filter?.skipItem(id, signature, scan === "captions")) return
  const previous = catalog.get(file)
  if (previous) {
    catalog.delete(file)
    if (previous.signature === signature) {
      catalog.set(file, previous)
      directory.filter?.record(previous.item, signature)
      return previous.item
    }
    catalogBytes -= previous.bytes
  }
  // The space sidebar and the first results page open together. Only share
  // work when both requests observed the same revision on disk.
  const active = loading.get(file)
  if (active?.signature === signature) {
    const item = await active.item
    directory.filter?.record(item, signature)
    return item
  }
  const pending = loadCatalogItem(directory, file, id, signature, info)
  loading.set(file, { signature, item: pending })
  try {
    return await pending
  } finally {
    if (loading.get(file)?.item === pending) loading.delete(file)
  }
}

async function loadCatalogItem(directory: CatalogDirectory, file: string, id: string, signature: string, info: Stats) {
  // Every catalog filename is a validated ID immediately inside the same
  // verified directory. Pin the handle, then check both identities before
  // reading. Fall back to full path validation on a rename or missing file IDs.
  if (!directory.info?.ino || !info.ino) return readStoredWorkbench(directory.root, id)
  await using handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  const [opened, parent] = await Promise.all([handle.stat(), verifyCatalogParent(directory)])
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
    parent.dev !== directory.info.dev || parent.ino !== directory.info.ino ||
    !opened.isFile() || fileSignature(opened) !== signature)
    return readStoredWorkbench(directory.root, id)
  const item = decodeCatalogItem((await handle.readFile("utf8")).trimStart())
  if (item.id !== id) throw new Error("Workspace item ID does not match its filename")
  if (!isLibraryItem(item.data.kind)) return item
  catalogBytes += info.size - (catalog.get(file)?.bytes ?? 0)
  directory.filter?.record(item, signature)
  catalog.set(file, { signature, item, bytes: info.size })
  while (catalog.size > 4096 || catalogBytes > 24 * 1024 * 1024) {
    const key = catalog.keys().next().value!
    catalogBytes -= catalog.get(key)!.bytes
    catalog.delete(key)
  }
  return item
}

// Share one check among handles already open in this turn. Clear the pending
// check before stat starts so later opens cannot rely on an earlier observation.
function verifyCatalogParent(directory: CatalogDirectory) {
  return directory.pendingParent ??= new Promise<Stats>((resolve, reject) => {
    setImmediate(() => {
      directory.pendingParent = undefined
      lstat(directory.folder).then(resolve, reject)
    })
  })
}

async function fileSummary(root: string, relative: string, checks: Map<string, Promise<Stats | undefined>>) {
  // Missing or inaccessible originals should not hide the rest of the library.
  const info = await checkPath(root, path.resolve(root, relative), checks).catch(() => undefined)
  return info?.isFile() ? { path: relative, size: info.size } : { path: relative }
}

export async function readExperienceFile(library: string, fileID: string) {
  const file = await readWorkbench(library, fileID)
  if (file.data.kind !== "file" || path.isAbsolute(file.data.path)) throw new Error("请选择资料空间中的文件")
  const absolute = path.resolve(library, file.data.path)
  const info = await checkPath(library, absolute)
  if (!info?.isFile()) throw new Error("关联文件不可用，请检查资料空间中的原文件")
  await access(absolute, constants.R_OK)
  return { id: file.id, title: file.title, path: file.data.path }
}

async function experienceLibrary(root: string, data: string) {
  const library = await resolvePersonalLibrary(data)
  if (path.relative(root, path.join(path.dirname(library), "workbench")))
    throw new Error("仅个人工作经验可关联资料空间文件")
  return library
}

export async function listWorkbench(
  directory: string,
  cursor?: string,
  kind?: Workbench.Kind,
  trash = false,
  match?: LibraryScope | ((item: Workbench.Item) => boolean),
  query?: string,
  signal?: AbortSignal,
  storage?: { data: string; cache: string },
): Promise<Workbench.Listing> {
  signal?.throwIfAborted()
  const root = await projectRoot(directory)
  const folder = path.join(root, ".stodex", "workspace", "items")
  const checks = new Map<string, Promise<Stats | undefined>>()
  const info = await checkPath(root, folder, checks)
  const entries = await readdir(folder).catch((error: unknown) => {
    if (missing(error)) return []
    throw error
  })
  if (cursor) Schema.decodeUnknownSync(Workbench.ID)(cursor)
  const pageSize = 50
  const scope = typeof match === "function" ? undefined : match
  // A media file and its captions have separate asset directories and can be
  // on either side of the cursor. Join only visible siblings from this listing.
  const companions = !!query?.trim() && !trash && typeof match !== "function" && (!kind || kind === "file")
    && (!scope?.fileType || isMediaType(scope.fileType))
  const ordered = entries
    .filter((entry) => /^wsi_[a-f0-9]{12}_[a-f0-9-]{36}\.json$/.test(entry))
    .map((entry) => entry.slice(0, -5))
    .filter((id) => companions || !cursor || id < cursor)
    .toSorted()
    .reverse()
  const scoped = !!scope?.parentID || !!scope?.fileType
  // Even a small personal library can contain expensive PDF or subtitle tracks.
  // Keep simple browsing free of disk index work until it grows to 100 entries.
  const index = storage && entries.length > 0 && (query?.trim() || (entries.length >= 100 && (kind === "space" || scoped)))
    ? await personalIndex(root, storage).catch(() => undefined) : undefined
  index?.data.prune(entries)
  const filter = index?.data.filter(query ?? "", kind, scope)
  const catalogDirectory = { root, folder, info, filter }
  const search = query?.trim() ? librarySearch(root, query, checks, filter, signal) : undefined
  // A page of 50 unrelated files should not require another round trip to
  // find the first space, folder or other requested resource.
  const filtered = typeof match === "function" || scoped || !!search || !!kind || trash
  const ids = filtered ? ordered : ordered.slice(0, pageSize + 1)
  const scanEnd = filtered ? ids.length : Math.min(ids.length, pageSize)
  const matches = new Map<string, NonNullable<Workbench.Summary["searchMatch"]>>()
  const found: Workbench.Item[] = []
  const captions = new Map<string, Workbench.Item[]>()
  const media: Workbench.Item[] = []
  const siblingKey = (item: Workbench.Item, stem: string) => (item.parentID ?? "") + "/" + stem.normalize("NFKC").toLowerCase()
  let more = !filtered && ids.length > pageSize
  // Siblings and concurrent batches share the same ancestor checks only for
  // this listing. A separate request always observes trash and restore changes.
  const parents = new Map<string, Promise<Workbench.Item>>()
  const current = new Map<string, Promise<Workbench.Item | undefined>>()
  const load = (id: string) => {
    const existing = parents.get(id)
    if (existing) return existing
    // A skipped page may itself be the parent of a hit. Validate it even
    // when its own text cannot match the query.
    const pending = current.get(id)?.then(item => item ?? catalogItem(catalogDirectory, id))
      ?? catalogItem(catalogDirectory, id)
    parents.set(id, pending)
    return pending
  }
  const publications = kind === "workflow" && ids.length ? await publicationFiles(root) : []
  const batchSize = 64
  for (let offset = 0; offset < scanEnd; offset += batchSize) {
    signal?.throwIfAborted()
    const selected = ids.slice(offset, Math.min(offset + batchSize, scanEnd))
    const batch = await Promise.all(selected.map(async (id) => {
      const captionsOnly = found.length === pageSize || (!!cursor && id >= cursor)
      const pending = parents.get(id) ?? catalogItem(catalogDirectory, id, captionsOnly ? "captions" : true)
      current.set(id, pending)
      const item = await pending.catch((error: unknown) => {
        if (missing(error)) return undefined
        throw error
      })
      if (!item) return
      if (item.data.kind === "folder" || item.data.kind === "space") parents.set(id, Promise.resolve(item))
      if (kind && item.data.kind !== kind) return
      if (scope?.parentID && scope.parentID !== item.parentID) return
      const caption = companions && item.data.kind === "file" && captionSuffix.test(item.data.path)
      const eligible = !captionsOnly && (!scope?.fileType || (item.data.kind === "file" && Workbench.libraryFileType(item.data.path) === scope.fileType))
      if (!eligible && !caption) return
      if (typeof match === "function" && !match(item)) return
      if (trash ? !isLibraryItem(item.data.kind) || item.deletedAt === undefined : await inTrash(root, item, load)) return
      if (caption && item.data.kind === "file") {
        const key = siblingKey(item, path.basename(item.data.path).replace(captionSuffix, ""))
        const list = captions.get(key) ?? []
        list.push(item)
        captions.set(key, list)
      }
      if (eligible) return item
    }))
    current.clear()
    signal?.throwIfAborted()
    const eligible = batch.filter((item) => item !== undefined)
    // Check small documents and cached signatures together. The search reader
    // bounds large files separately. Preserve catalog order as reads finish.
    if (search) {
      await Promise.all(eligible.map(async (item) => {
        const hit = await search(item)
        if (hit) matches.set(item.id, hit)
      }))
      signal?.throwIfAborted()
    }
    const matched = search ? eligible.filter(item => matches.has(item.id)) : eligible
    const room = pageSize - found.length
    found.push(...matched.slice(0, room))
    if (companions) media.push(...eligible.filter(item => !matches.has(item.id) &&
      item.data.kind === "file" && isMediaType(Workbench.libraryFileType(item.data.path))))
    if (filtered && found.length === pageSize) {
      more ||= matched.length > room || offset + batch.length < scanEnd
      if (!media.length || media[0].id < found[pageSize - 1].id) break
    }
  }
  if (search && captions.size && media.length) {
    const boundary = found[pageSize - 1]?.id
    const direct = found.length
    for (const item of media) {
      signal?.throwIfAborted()
      if (boundary && item.id < boundary) break
      if (found.length - direct > pageSize) break
      if (item.data.kind !== "file") continue
      const key = siblingKey(item, path.parse(item.data.path).name)
      for (const source of captions.get(key) ?? []) {
        const hit = await search(source, true)
        if (!hit || source.data.kind !== "file") continue
        matches.set(item.id, { ...hit, snippet: path.basename(source.data.path) + " · " + hit.snippet })
        found.push(item)
        break
      }
    }
    found.sort((a, b) => a.id === b.id ? 0 : a.id > b.id ? -1 : 1)
    more ||= found.length > pageSize
  }
  const library = storage && found.some(item => item.data.kind === "experience" && item.data.fileID)
    ? await experienceLibrary(root, storage.data).catch(() => undefined) : undefined
  const items = await Promise.all(found.slice(0, pageSize).map(async (item) => ({
    id: item.id,
    kind: item.data.kind,
    title: item.title,
    description: item.description,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    revision: item.revision,
    ...(item.parentID ? { parentID: item.parentID } : {}),
    // inTrash already loaded this parent, even when it is outside the result page.
    ...(!trash && item.parentID ? { parentTitle: (await load(item.parentID)).title } : {}),
    ...(item.deletedAt === undefined ? {} : { deletedAt: item.deletedAt }),
    ...(item.sourceSessionID ? { sourceSessionID: item.sourceSessionID } : {}),
    ...(item.data.kind === "experience" ? { status: item.data.status } : {}),
    ...(library && item.data.kind === "experience" && item.data.fileID
      ? await readExperienceFile(library, item.data.fileID).then(file => ({ path: file.path }), () => ({})) : {}),
    ...(item.data.kind === "file" ? await fileSummary(root, item.data.path, checks) : {}),
    ...(item.image ? { image: item.image } : {}),
    ...(matches.has(item.id) ? { searchMatch: matches.get(item.id) } : {}),
    ...(item.data.kind === "workflow" ? {
      nodes: item.data.nodes.length,
      ...(publications.length ? { publishedRevision: (await readPublished(root, item.id, publications, false))?.publication.revision } : {}),
    } : {}),
  })))
  signal?.throwIfAborted()
  await index?.save()
  return { items, ...(more ? { cursor: items[pageSize - 1].id } : {}) }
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
  try {
    const info = await checkPath(root, file)
    if (!info) throw Object.assign(new Error("Workspace item was not found"), { code: "ENOENT" })
    if (!info.isFile() || info.size > 1_000_000) throw new Error("Workspace item is not a supported document")
    return await decodeItem(file)
  } catch (error) {
    if (missing(error)) throw Object.assign(new Error("Workspace item was not found"), { code: "ENOENT" })
    throw error
  }
}

async function decodeItem(file: string) {
  return Schema.decodeUnknownSync(Workbench.Item)(await Bun.file(file).json())
}

async function inTrash(root: string, item: Workbench.Item, load = (id: string) => readStoredWorkbench(root, id)) {
  if (item.deletedAt !== undefined) return true
  const visited = new Set([item.id])
  let parentID = item.parentID
  while (parentID) {
    if (visited.has(parentID)) throw new Error("The library contains a parent cycle")
    visited.add(parentID)
    const parent = await load(parentID)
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
  creationRevision?: string
  preserveLayout?: boolean
  personalData?: string
  preserveExperienceFile?: boolean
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
    const data = options?.preserveExperienceFile && previous?.data.kind === "experience" && previous.data.fileID &&
        input.data.kind === "experience" && !input.data.fileID
      ? { ...input.data, fileID: previous.data.fileID } : await validateData(root, input.data)
    const fileID = data.kind === "experience" ? data.fileID : undefined
    if (fileID && (!options?.personalData || fileID === id)) throw new Error("请选择资料空间中的文件")
    const library = fileID && options?.personalData ? await experienceLibrary(root, options.personalData) : undefined
    // Serialize against moving the file or any of its ancestors to the trash.
    await using lease = library ? await Flock.acquire(treeLock(library), { timeoutMs: 15_000 }) : undefined
    if (library && fileID) await readExperienceFile(library, fileID)
    const sourceRun = previous?.sourceRun ?? delivery?.sourceRun
    const image = previous ? previous.image : options?.image
    const revision = (!previous && options?.creationRevision) || crypto.randomUUID()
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
      data: !previous && !options?.preserveLayout && input.sourceSessionID && data.kind === "workflow" ? arrangeDraftNodes(data) : data,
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

export function libraryFileByteLimit(filename: string) {
  return Workbench.LibraryMediaTypes[path.extname(filename).slice(1).toLowerCase()] ? Workbench.LibraryMediaMaxBytes : Workbench.LibraryDocumentMaxBytes
}

export function checkLibrarySize(filename: string, size: number) {
  const limit = libraryFileByteLimit(filename)
  if (size > limit) throw new Error(`Choose a file no larger than ${limit / 1024 / 1024} MB`)
}

// The upload endpoint already holds a JSON string. Keep decoding and canonical
// validation bounded instead of allocating two more movie-sized copies.
async function* libraryChunks(encoded: string) {
  const size = 1024 * 1024
  for (let start = 0; start < encoded.length; start += size) {
    const chunk = encoded.slice(start, start + size)
    const bytes = Buffer.from(chunk, "base64")
    if ((start + size < encoded.length && chunk.includes("=")) || bytes.toString("base64") !== chunk)
      throw new Error("Invalid library file data")
    yield bytes
  }
}

export async function uploadLibraryFile(directory: string, input: Workbench.LibraryUpload) {
  if (input.base64.length % 4) throw new Error("Invalid library file data")
  const padding = input.base64.endsWith("==") ? 2 : input.base64.endsWith("=") ? 1 : 0
  checkLibrarySize(input.filename, input.base64.length / 4 * 3 - padding)
  const isNewImage = !input.id && /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(input.filename)
  if (input.referencePhoto && !isNewImage) throw new Error("Choose a new supported image to use as a reference photo")
  return saveLibraryBytes(directory, { ...input, bytes: libraryChunks(input.base64) }, isNewImage
    ? { source: "uploaded", ...(input.referencePhoto ? { reference: true } : {}) }
    : undefined)
}

export async function streamLibraryFile(directory: string, input: Omit<Workbench.LibraryUpload, "base64">,
  body: ReadableStream<Uint8Array> | null, length: number) {
  if (!body) throw new Error("Missing file contents")
  if (Number.isFinite(length) && length >= 0) checkLibrarySize(input.filename, length)
  const isNewImage = !input.id && /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(input.filename)
  if (input.referencePhoto && !isNewImage) throw new Error("Choose a new supported reference image")
  async function* bytes() {
    const reader = body!.getReader()
    let total = 0
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        total += chunk.value.byteLength
        yield chunk.value
      }
      if (Number.isFinite(length) && length >= 0 && total !== length) throw new Error("File upload was interrupted")
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }
  return saveLibraryBytes(directory, { ...input, bytes: bytes() }, isNewImage ? { source: "uploaded", ...(input.referencePhoto ? { reference: true } : {}) } : undefined)
}

export async function saveLibraryBytes(
  directory: string,
  input: Omit<Workbench.LibraryUpload, "base64" | "referencePhoto"> & { bytes: AsyncIterable<Uint8Array>; title?: string; description?: string },
  image?: Workbench.Image,
  delivery?: WorkbenchDelivery,
) {
  const root = await projectRoot(directory)
  if (delivery && await Bun.file(itemFile(root, delivery.id)).exists()) {
    const previous = await readWorkbench(root, delivery.id)
    if (previous.sourceRun?.runId !== delivery.sourceRun.runId || previous.sourceRun.itemID !== delivery.sourceRun.itemID || previous.data.kind !== "file")
      throw new WorkbenchConflict("The delivery ID is already in use")
    return previous
  }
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
  const file = path.join(root, ".stodex", "workspace", "assets", crypto.randomUUID(), input.filename)
  await checkPath(root, file)
  await mkdir(path.dirname(file), { recursive: true })
  await checkPath(root, file)
  const handle = await open(file, "wx", 0o600)
  const write = async () => {
    let total = 0
    for await (const chunk of input.bytes) {
      total += chunk.byteLength
      checkLibrarySize(input.filename, total)
      await handle.writeFile(chunk)
    }
  }
  return write().finally(() => handle.close()).then(() => saveWorkbench(root, {
    id: previous?.id,
    expectedRevision: input.expectedRevision,
    title: previous?.title ?? input.title ?? input.filename,
    description: previous?.description ?? input.description ?? "",
    sourceSessionID: input.sourceSessionID,
    parentID: previous ? undefined : input.parentID,
    data: { kind: "file", path: path.relative(root, file).split(path.sep).join("/") },
  }, { image, delivery })).catch(async (error: unknown) => {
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

export function fileSignature(info: Stats) {
  return `${info.dev}:${info.ino}:${info.ctimeMs}:${info.mtimeMs}:${info.size}`
}

export function checkPath(root: string, target: string, checks?: Map<string, Promise<Stats | undefined>>) {
  return inspectPath(root, target, true, checks)
}

// An unchanged index entry needs no filesystem read beyond lstat. Check every
// ancestor for links, but never reuse these probes to authorize a file open.
export async function currentIndexEntry(
  root: string, target: string, signature: string, checks: Map<string, Promise<Stats | undefined>>,
) {
  const info = await inspectPath(root, target, false, checks)
  return info?.isFile() && fileSignature(info) === signature
}

async function inspectPath(root: string, target: string, resolve: boolean, checks?: Map<string, Promise<Stats | undefined>>) {
  const relative = path.relative(root, target)
  if (!contained(relative)) throw new Error("Workspace item escapes the project")
  const parts = relative.split(path.sep)
  for (let index = 0; index < parts.length; index++) {
    const selected = path.join(root, ...parts.slice(0, index + 1))
    // Only readers of one listing share these promises. Writes must check every
    // path component again, even if the same name was validated before a rename.
    const key = resolve ? selected : `index\0${selected}`
    const pending = checks?.get(key) ?? checkComponent(root, selected, resolve)
    checks?.set(key, pending)
    const info = await pending
    if (index === parts.length - 1) return info
  }
}

async function checkComponent(root: string, selected: string, resolve: boolean) {
  const info = await lstat(selected).catch((error: unknown) => {
    if (missing(error)) return undefined
    throw error
  })
  if (!info) return
  if (info.isSymbolicLink()) throw new Error("Workspace storage cannot traverse a symbolic link or junction")
  if (resolve) {
    const actual = await realpath(selected)
    if (actual !== selected && !within(root, actual)) throw new Error("Workspace storage escapes the project")
  }
  return info
}

export async function writeText(root: string, file: string, content: string) {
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
