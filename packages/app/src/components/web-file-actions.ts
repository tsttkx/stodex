import type { Accessor } from "solid-js"
import { useSDK } from "@/context/sdk"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { showToast } from "@/utils/toast"
import { writeWebClipboard } from "@/utils/web-copy"
import { filePreviewBlob } from "./web-file-card"
import { previewMediaMime } from "@/utils/web-file-link"
import { workflowPreviewURL } from "./workbench/workflow-media"

type SaveFileWindow = Window & {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{
    createWritable: () => Promise<{
      write: (data: Blob) => Promise<void>
      close: () => Promise<void>
      abort: () => Promise<void>
    }>
  }>
}

export function downloadWebFile(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

export function useWebFileActions(filePath: Accessor<string>) {
  const sdk = useSDK()
  const file = useFile()
  const language = useLanguage()
  const platform = usePlatform()
  const absolute = () =>
    /^[a-z]:[\\/]|^[/\\]{1,2}/i.test(filePath())
      ? filePath().replaceAll("\\", "/")
      : `${sdk().directory.replace(/[\\/]$/, "")}/${filePath()}`.replaceAll("\\", "/")
  const nativeOpen = () => {
    const native = sdk().client.native
    if (!("file" in native) || !native.file || typeof native.file !== "object") return
    if ("open" in native.file && typeof native.file.open === "function") return native.file.open.bind(native.file)
  }
  const loopback = (input: string) => /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(new URL(input).hostname)
  const local = () =>
    !!nativeOpen() &&
    loopback(sdk().url) &&
    (platform.platform === "desktop" || loopback(window.location.href)) &&
    !filePath().startsWith("__attachments__/")
  const failure = (error: unknown) =>
    showToast({
      variant: "error",
      title: language.t("web.fileCard.unavailable"),
      description: error instanceof Error ? error.message : String(error),
    })
  const download = async (saveAs: boolean) => {
    const path = filePath()
    const directory = sdk().directory
    const name = absolute().split("/").filter(Boolean).at(-1) ?? "file"
    if (previewMediaMime(path)) {
      const { data } = await sdk().client.workbench.libraryPreview({ path, name }, { throwOnError: true })
      if (sdk().directory !== directory) return
      const href = workflowPreviewURL(sdk().url, data)
      if (!href) throw new Error("Invalid media download URL")
      const url = new URL(href)
      url.searchParams.set("download", "1")
      if (platform.downloadLibraryMedia) return platform.downloadLibraryMedia(url.href)
      const link = document.createElement("a")
      link.href = url.href
      link.download = name
      link.click()
      return
    }
    // Request the native picker in the original click activation.
    const handle = saveAs ? await (window as SaveFileWindow).showSaveFilePicker?.({ suggestedName: name }) : undefined
    if (sdk().directory !== directory) return
    await file.load(path)
    if (sdk().directory !== directory) return
    const selected = file.get(path)
    if (selected?.error) throw new Error(selected.error)
    const content = selected?.content
    if (!content) throw new Error(language.t("web.fileCard.unavailable"))
    const blob = filePreviewBlob(path, {
      ...content,
      content: content.type === "text" ? (selected?.draft ?? content.content) : content.content,
    })
    if (handle) {
      const writer = await handle.createWritable()
      await writer.write(blob).then(() => writer.close()).catch(async (error: unknown) => {
        await writer.abort().catch(() => undefined)
        throw error
      })
      return
    }
    downloadWebFile(blob, name)
  }
  return {
    absolute,
    local,
    open: (action: "open" | "reveal") =>
      Promise.resolve(nativeOpen()?.({ path: absolute(), action }, { throwOnError: true })).catch(failure),
    copy: (value: string) => writeWebClipboard(value).catch(failure),
    download: (saveAs = false) => download(saveAs).catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "AbortError") return
      failure(error)
    }),
  }
}
