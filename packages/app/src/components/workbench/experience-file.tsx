import { getFilename } from "@stodex-ai/core/util/path"
import { Workbench } from "@stodex-ai/schema/workbench"
import { Schema } from "effect"
import { batch, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { formatServerError, isConflictError } from "@/utils/server-errors"
import { WebLoading } from "../web-loading"
import { useWorkbenchText } from "./copy"
import type { LibraryAutosave } from "./library-autosave"
import LibraryFile from "./library-file"
import { exceedsLibraryLimit, libraryUploadLimit, uploadLibraryBlob } from "./personal-library"

type Props = {
  fileID: string
  statusControl: JSX.Element
  onBack: () => void
  onUse: () => void
  onSource?: () => void
  onAutosave: (handle: LibraryAutosave | undefined) => void
  onContentsDirtyChange: (dirty: boolean) => void
  confirmDiscard: () => Promise<boolean>
  onSaved: (item: Workbench.Item) => void
}

export default function ExperienceFile(props: Props) {
  return <Show when={props.fileID} keyed>{(id) => <LinkedFile {...props} fileID={id} />}</Show>
}

function LinkedFile(props: Props) {
  const sdk = useSDK()()
  const server = useServerSDK()().server
  const language = useLanguage()
  const t = useWorkbenchText()
  const controller = new AbortController()
  const signal = controller.signal
  onCleanup(() => controller.abort())
  const decode = (data: unknown) => {
    const item = Schema.decodeUnknownSync(Workbench.Item)(data)
    if (item.id !== props.fileID || item.data.kind !== "file" || item.deletedAt !== undefined)
      throw new Error(t("libraryReferenceUnavailable"))
    return { ...item, data: item.data }
  }
  const [state, set] = createStore({
    item: undefined as ReturnType<typeof decode> | undefined,
    loading: false, saving: false, dirty: false, error: "", editor: 0,
  })
  let autosave: LibraryAutosave | undefined
  const load = async () => {
    if (signal.aborted || state.loading || state.saving) return
    set("loading", true)
    try {
      if (state.dirty && !await props.confirmDiscard()) return
      if (signal.aborted) return
      const result = await sdk.client.workbench.read({ id: props.fileID }, { signal, throwOnError: true })
      if (signal.aborted) return
      // Only a successful explicit reload replaces the editor and its local draft.
      set({ item: decode(result.data), editor: state.editor + 1, dirty: false, error: "" })
    } catch (error) {
      if (!signal.aborted) set("error", formatServerError(error, language.t))
    } finally {
      if (!signal.aborted) set("loading", false)
    }
  }
  onMount(() => void load())
  const save = async (blob: Blob, path: string, acknowledged?: (path: string) => void) => {
    const item = state.item
    if (signal.aborted || state.loading || state.saving || !item || item.data.path !== path) return false
    const filename = getFilename(path)
    if (exceedsLibraryLimit(filename, blob.size)) {
      set("error", t("uploadTooLarge").replace("{size}", String(libraryUploadLimit(filename))))
      return false
    }
    set({ saving: true, error: "" })
    try {
      const result = await uploadLibraryBlob(server.http, sdk.directory, blob, {
        id: item.id, expectedRevision: item.revision, filename,
      }, signal)
      if (signal.aborted) return false
      const saved = decode(result.data)
      batch(() => {
        acknowledged?.(saved.data.path)
        set("item", saved)
        props.onSaved(saved)
      })
      return true
    } catch (error) {
      if (!signal.aborted) set("error", isConflictError(error) ? t("remoteChange") : formatServerError(error, language.t))
      return false
    } finally {
      if (!signal.aborted) set("saving", false)
    }
  }
  return <>
    <Show when={state.error}>
      <div class="wb-error" role="alert">
        <span>{state.error}</span>
        <Show when={!state.item}><button type="button" onClick={props.onBack}>{t("back")}</button></Show>
        <button type="button" disabled={state.saving || state.loading} onClick={() => void load()}>
          {state.item ? t("reloadSaved") : t("retry")}
        </button>
      </div>
    </Show>
    <Show when={state.editor} keyed fallback={<Show when={!state.error}><WebLoading fill /></Show>}>
      {(_editor) => <LibraryFile
        path={state.item!.data.path}
        title={state.item!.title}
        itemID={props.fileID}
        saved
        dirty={state.dirty}
        saving={state.saving}
        busy={state.loading}
        statusControl={props.statusControl}
        onBack={props.onBack}
        onUse={props.onUse}
        onSource={props.onSource}
        onAdd={() => void autosave?.flush()}
        onReload={() => void load()}
        onSaveContents={save}
        onAutosave={(handle) => { autosave = handle; props.onAutosave(handle) }}
        onContentsDirtyChange={(dirty) => { set("dirty", dirty); props.onContentsDirtyChange(dirty) }}
        confirmDiscard={props.confirmDiscard}
      />}
    </Show>
  </>
}
