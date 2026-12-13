import { webDirectoryStatus } from "@/utils/web-directory-status"
import { useQuery } from "@tanstack/solid-query"
import { loadPathQuery } from "./global-sync/bootstrap"
import { batch, createEffect, createMemo, onCleanup } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { createSimpleContext } from "@stodex-ai/ui/context"
import { showToast } from "@/utils/toast"
import { useBeforeLeave, useParams } from "@solidjs/router"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { getFilename } from "@stodex-ai/core/util/path"
import { useSDK } from "./sdk"
import { useSync } from "./sync"
import { useLanguage } from "@/context/language"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useLayout } from "@/context/layout"
import { createPathHelpers, isLibraryUploadPath } from "./file/path"
import { readLibraryUpload } from "./file/library-read"
import {
  approxBytes,
  evictContentLru,
  getFileContentBytesTotal,
  getFileContentEntryCount,
  hasFileContent,
  removeFileContentBytes,
  resetFileContentLru,
  setFileContentBytes,
  touchFileContent,
} from "./file/content-cache"
import { createFileViewCache } from "./file/view-cache"
import { useServerSDK } from "./server-sdk"
import { SessionRouteKey, SessionStateKey } from "@/utils/server-scope"
import { createFileTreeStore } from "./file/tree-store"
import { storeEntry } from "@/utils/store-entry"
import { invalidateFromWatcher } from "./file/watcher"
import { createLatestFileSearch } from "./file/search"
import fuzzysort from "fuzzysort"
import {
  selectionFromLines,
  type FileState,
  type FileSelection,
  type FileViewState,
  type SelectedLineRange,
} from "./file/types"

export type { FileSelection, SelectedLineRange, FileViewState, FileState }
export { selectionFromLines }
export {
  evictContentLru,
  getFileContentBytesTotal,
  getFileContentEntryCount,
  removeFileContentBytes,
  resetFileContentLru,
  setFileContentBytes,
  touchFileContent,
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  return fallback
}

export const { use: useFile, provider: FileProvider } = createSimpleContext({
  name: "File",
  gate: false,
  init: (props: { library?: boolean } = {}) => {
    const sdk = useSDK()
    // The managed library needs its path status, not a project session, VCS and MCP bootstrap.
    const library = props.library ? useQuery(() => loadPathQuery(sdk().scope, sdk().directory, sdk().client)) : undefined
    const sync = library ? undefined : useSync()
    const params = useParams()
    const serverSDK = useServerSDK()
    const language = useLanguage()
    const platform = usePlatform()
    const layout = useLayout()

    const scope = createMemo(() => sdk().directory)
    const directoryReady = () => {
      if (!isWebInterface(platform)) return true
      const status = library?.data ?? sync?.().data.path
      return !!status && webDirectoryStatus(status, scope()) === "available"
    }
    const path = createPathHelpers(scope)
    const tabs = layout.tabs(() =>
      SessionStateKey.from(serverSDK().scope, SessionRouteKey.fromRoute(base64Encode(sdk().directory), params.id)),
    )

    const inflight = new Map<string, Promise<void>>()
    const searches = createLatestFileSearch()
    const saving = new Map<string, Promise<boolean>>()
    const [store, setStore] = createStore<{
      file: Record<string, FileState>
    }>({
      file: Object.create(null),
    })

    const tree = createFileTreeStore({
      scope,
      normalizeDir: path.normalizeDir,
      list: (dir) =>
        !directoryReady()
          ? Promise.resolve([])
          : sdk()
              .client.file.list({ path: dir })
              .then((x) => (x.data ?? []).map((node) => ({ ...node, path: path.normalizeDir(node.path) }))),
      onError: (message) => {
        showToast({
          variant: "error",
          title: language.t("toast.file.listFailed.title"),
          description: message,
        })
      },
    })

    const evictContent = (keep?: Set<string>) => {
      const protectedFiles = new Set([
        ...(keep ?? []),
        ...Object.keys(store.file).filter((key) => store.file[key]?.draft !== undefined || store.file[key]?.saving),
      ])
      evictContentLru(protectedFiles, (target) => {
        if (!store.file[target]) return
        setStore(
          "file",
          target,
          produce((draft) => {
            draft.content = undefined
            draft.loaded = false
          }),
        )
      })
    }

    // Child previews can start before the provider's first effect. Reset only
    // on a real directory switch, never discard the first in-flight read.
    let activeDirectory = scope()
    createEffect(() => {
      const next = scope()
      if (activeDirectory === next) return
      activeDirectory = next
      searches.cancel()
      inflight.clear()
      resetFileContentLru()
      batch(() => {
        setStore("file", reconcile(Object.create(null)))
        tree.reset()
      })
    })

    const viewCache = createFileViewCache(serverSDK().scope)
    const view = createMemo(() => viewCache.load(scope(), params.id))

    const ensure = (file: string) => {
      if (!file) return
      if (store.file[file]) return
      setStore("file", file, { path: file, name: getFilename(file) })
    }

    const setLoading = (file: string) => {
      setStore(
        "file",
        file,
        produce((draft) => {
          draft.loading = true
          draft.error = undefined
        }),
      )
    }

    const setLoaded = (file: string, content: FileState["content"]) => {
      setStore(
        "file",
        file,
        produce((draft) => {
          draft.loaded = true
          draft.loading = false
          draft.content = content
          draft.error = undefined
        }),
      )
    }

    const setLoadError = (file: string, message: string) => {
      setStore(
        "file",
        file,
        produce((draft) => {
          draft.loading = false
          draft.error = message
        }),
      )
      // The active preview owns a retryable alert. A second, unrelated toast
      // would outlive a successful retry or a switch to another document.
      if (!library && (store.file[file]?.preview || view().preview(file))) return
      showToast({
        variant: "error",
        title: language.t("toast.file.loadFailed.title"),
        description: message,
      })
    }

    const load = (input: string, options?: { force?: boolean }) => {
      if (!directoryReady()) return Promise.resolve()
      const file = path.normalize(input)
      if (!file) return Promise.resolve()

      const directory = scope()
      const key = `${directory}\n${file}`
      ensure(file)

      const pending = inflight.get(key)
      if (pending) return pending
      // Viewer mounts and tab activation can request the same failed file again.
      // Only an explicit retry or a filesystem change should restart that request.
      if (!options?.force && (store.file[file]?.loaded || store.file[file]?.error)) return Promise.resolve()

      setLoading(file)

      const client = sdk().client
      const server = serverSDK()
      const managed = isLibraryUploadPath(file)
      const read = async () => {
        const parent = file.slice(0, file.lastIndexOf("/"))
        const result = await client.file.list({ path: parent }, { throwOnError: false })
        if (result.error || !result.data) throw new Error(language.t("web.fileCard.folderUnavailable"))
        const name = getFilename(file)
        const windows = /^[a-z]:/i.test(directory)
        if (!result.data?.some(node => node.type === "file" &&
          (windows ? node.name.toLowerCase() === name.toLowerCase() : node.name === name)))
          throw new Error(language.t("web.fileCard.notFound"))
        return client.file.read({ path: file }, { throwOnError: true })
      }
      const promise = Promise.resolve()
        .then(async () => {
          if (managed && (store.file[file]?.preview || view().preview(file)))
            return options?.force ? read() : readLibraryUpload(server, key, read)
          // The legacy content endpoint returns empty text for a missing file. Preview must distinguish that from an empty document.
          if (store.file[file]?.preview || view().preview(file)) {
            const parent = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "."
            // A session can reference a document outside its working directory.
            // Read it through that document's directory scope, retaining the
            // filesystem API's containment and real-path checks.
            const external = /^(?:[a-z]:\/|\/)/i.test(file)
            const target = external ? file.slice(file.lastIndexOf("/") + 1) : file
            const location = external ? { directory: /^[a-z]:$/i.test(parent) ? parent + "/" : parent || "/" } : {}
            const windows = /^[a-z]:/i.test(directory)
            // Listing a deleted directory also fails in older servers. Walk from
            // the workspace root so stale historical links never request it.
            const segments = external ? [target] : file.split("/")
            for (let index = 0; index < segments.length; index++) {
              const result = await client.file.list(
                { ...location, path: segments.slice(0, index).join("/") || "." },
                { throwOnError: false },
              )
              if (result.error || !result.data) throw new Error(language.t("web.fileCard.folderUnavailable"))
              const name = segments[index]!
              if (
                !result.data?.some(
                  (node) =>
                    node.type === (index === segments.length - 1 ? "file" : "directory") &&
                    (windows ? node.name.toLowerCase() === name.toLowerCase() : node.name === name),
                )
              )
                throw new Error(language.t(index === segments.length - 1 ? "web.fileCard.notFound" : "web.fileCard.parentMissing"))
            }
            return client.file.read({ ...location, path: target }, { throwOnError: true })
          }
          return client.file.read({ path: file }, { throwOnError: true })
        })
        .then((x) => {
          if (scope() !== directory || inflight.get(key) !== promise) return
          const content = x.data
          setLoaded(file, content)

          if (!content) return
          touchFileContent(file, approxBytes(content))
          evictContent(new Set([file]))
        })
        .catch((e) => {
          if (scope() !== directory || inflight.get(key) !== promise) return
          setLoadError(file, errorMessage(e, language.t("error.chain.unknown")))
        })
        .finally(() => {
          if (inflight.get(key) === promise) inflight.delete(key)
        })

      inflight.set(key, promise)
      return promise
    }

    const search = (
      query: string,
      dirs: "true" | "false",
      options?: { limit?: number; signal?: AbortSignal; throwOnError?: boolean },
    ) => {
      if (!directoryReady()) return Promise.resolve([])
      const client = sdk().client
      const fresh = isWebInterface(platform)
      const request = (signal?: AbortSignal) =>
        client.find
          .files(
            { query, dirs, limit: options?.limit, fresh: fresh ? "true" : undefined },
            { signal, throwOnError: true },
          )
          .then(
            (x) => (x.data ?? []).map(path.normalize),
            (error) => {
              if (signal?.aborted || options?.throwOnError) throw error
              return []
            },
          )
      return fresh ? searches.run(dirs, request, options?.signal) : request(options?.signal)
    }

    const stop = sdk().event.listen((e) => {
      invalidateFromWatcher(e.details, {
        normalize: path.normalize,
        hasFile: (file) => Boolean(store.file[file]),
        isOpen: (file) => tabs.all().some((tab) => path.pathFromTab(tab) === file),
        loadFile: (file) => {
          void load(file, { force: true })
        },
        node: tree.node,
        isDirLoaded: tree.isLoaded,
        refreshDir: (dir) => {
          void tree.listDir(dir, { force: true })
        },
      })
    })

    const get = (input: string) => {
      const file = path.normalize(input)
      const state = storeEntry(store.file, file)
      const content = state?.content
      if (!content) return state
      if (hasFileContent(file)) {
        touchFileContent(file)
        return state
      }
      touchFileContent(file, approxBytes(content))
      return state
    }

    const edit = (input: string, text: string) => {
      const key = path.normalize(input)
      const current = store.file[key]
      if (!current?.loaded || current.content?.type !== "text") return
      const base = current.baseContent ?? current.content.content
      setStore("file", key, { draft: text === base ? undefined : text, baseContent: text === base ? undefined : base })
    }

    // CodeBuddy saveTab: coalesce saves and drain edits made while the request is in flight.
    const save = (input: string): Promise<boolean> => {
      if (!directoryReady()) return Promise.resolve(false)
      const key = path.normalize(input)
      const pending = saving.get(key)
      if (pending) return pending
      const client = sdk().client
      const directory = scope()
      const run = async () => {
        for (;;) {
          const current = store.file[key]
          if (!directoryReady() || !current || scope() !== directory) return false
          if (current.draft === undefined) return true
          const text = current.draft
          const base = current.baseContent ?? current.content?.content ?? ""
          inflight.delete(`${directory}\n${key}`)
          setStore("file", key, { saving: true, loading: false, saveError: undefined })
          const result = await client.file
            .save({ path: key, content: text, expectedContent: base }, { throwOnError: true })
            .then(
              (response) => ({ content: response.data }),
              (error: unknown) => ({ error }),
            )
          if (scope() !== directory) return false
          if ("error" in result) {
            const detail = result.error
            const message =
              typeof detail === "object" && detail && "message" in detail && typeof detail.message === "string"
                ? detail.message
                : errorMessage(detail, language.t("web.editor.saveFailed"))
            setStore("file", key, { saving: false, saveError: message })
            return false
          }
          const next = store.file[key]?.draft ?? base
          // A watcher read started before this save must not replace its acknowledged content.
          inflight.delete(`${directory}\n${key}`)
          setStore("file", key, {
            loaded: true,
            loading: false,
            content: result.content,
            draft: next === text ? undefined : next,
            baseContent: next === text ? undefined : text,
            saving: false,
            saveError: undefined,
          })
          if (result.content) touchFileContent(key, approxBytes(result.content))
        }
      }
      const promise = run().finally(() => saving.delete(key))
      saving.set(key, promise)
      return promise
    }

    const dirty = () =>
      Object.keys(store.file).filter((key) => store.file[key]?.draft !== undefined || store.file[key]?.saving)
    useBeforeLeave((event) => {
      if (!isWebInterface(platform) || dirty().length === 0) return
      event.preventDefault()
      void Promise.all(dirty().map(save)).then((results) => {
        if (results.every(Boolean)) event.retry(true)
        else showToast({ variant: "error", title: language.t("web.editor.saveFailed") })
      })
    })
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirty().length) return
      event.preventDefault()
      event.returnValue = ""
    }
    if (isWebInterface(platform)) window.addEventListener("beforeunload", beforeUnload)

    function withPath(input: string, action: (file: string) => unknown) {
      return action(path.normalize(input))
    }
    const scrollTop = (input: string) => withPath(input, (file) => view().scrollTop(file))
    const scrollLeft = (input: string) => withPath(input, (file) => view().scrollLeft(file))
    const selectedLines = (input: string) => withPath(input, (file) => view().selectedLines(file))
    const setScrollTop = (input: string, top: number) => withPath(input, (file) => view().setScrollTop(file, top))
    const setScrollLeft = (input: string, left: number) => withPath(input, (file) => view().setScrollLeft(file, left))
    const setSelectedLines = (input: string, range: SelectedLineRange | null) =>
      withPath(input, (file) => view().setSelectedLines(file, range))

    onCleanup(() => {
      window.removeEventListener("beforeunload", beforeUnload)
      stop()
      searches.cancel()
      inflight.clear()
      viewCache.clear()
    })

    return {
      ready: () => view().ready(),
      normalize: path.normalize,
      tab: path.tab,
      pathFromTab: path.pathFromTab,
      tree: {
        list: (...args: Parameters<typeof tree.listDir>) =>
          directoryReady() ? tree.listDir(...args) : Promise.resolve(),
        refresh: (input: string) => (directoryReady() ? tree.listDir(input, { force: true }) : Promise.resolve()),
        state: tree.dirState,
        children: tree.children,
        expand: (...args: Parameters<typeof tree.expandDir>) => {
          if (directoryReady()) tree.expandDir(...args)
        },
        collapse: tree.collapseDir,
        toggle(input: string) {
          if (!directoryReady()) return
          if (tree.dirState(input)?.expanded) {
            tree.collapseDir(input)
            return
          }
          tree.expandDir(input)
        },
      },
      get,
      load,
      async preview(input: string, content?: FileState["content"]) {
        const key = path.normalize(input)
        ensure(key)
        setStore("file", key, "preview", true)
        view().setPreview(key)
        if (content) {
          inflight.delete(`${scope()}\n${key}`)
          setLoaded(key, content)
          touchFileContent(key, approxBytes(content))
          evictContent(new Set([key]))
        }
        return load(key, { force: !!store.file[key]?.error })
      },
      edit,
      save,
      discard(input: string) {
        const key = path.normalize(input)
        if (store.file[key]?.saving) return
        setStore("file", key, { draft: undefined, baseContent: undefined, saveError: undefined })
        return load(key, { force: true })
      },
      scrollTop,
      isPreview: (input: string) =>
        !!store.file[path.normalize(input)]?.preview || !!view().preview(path.normalize(input)),
      pdf: (input: string) => view().pdf(path.normalize(input)),
      setPdf: (input: string, pdf: NonNullable<FileViewState["pdf"]>) => view().setPdf(path.normalize(input), pdf),
      scrollLeft,
      setScrollTop,
      setScrollLeft,
      selectedLines,
      setSelectedLines,
      searchFiles: (query: string, options?: { limit?: number; signal?: AbortSignal }) =>
        search(query, "false", options),
      async searchFilesAndDirectories(query: string) {
        if (!directoryReady()) return []
        const client = sdk().client
        const value = query.replaceAll("\\", "/")
        const parent = value.slice(0, value.lastIndexOf("/") + 1)
        const browsing = !value || value.endsWith("/")
        const listing = client.file.list({ path: parent || "." }, { throwOnError: true }).then((result) =>
          (result.data ?? []).map((node) => ({
            type: node.type,
            path: path.normalize(node.path).replace(/\/$/, "") + (node.type === "directory" ? "/" : ""),
          })),
        )
        if (browsing) {
          return (await listing)
            .sort(
              (a, b) => Number(b.type === "directory") - Number(a.type === "directory") || a.path.localeCompare(b.path),
            )
            .map((node) => node.path)
        }
        const [nodes, matches] = await Promise.all([
          listing.catch(() => []),
          search(value, "true", { limit: 40, throwOnError: true }),
        ])
        const directories = fuzzysort
          .go(
            value,
            nodes.filter((node) => node.type === "directory"),
            { key: "path" },
          )
          .map((result) => result.obj.path)
        return [...new Set([...directories, ...matches])]
      },
    }
  },
})
