import { WebLoading } from "@/components/web-loading"
import { createEffect, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialogContext } from "@kobalte/core/dialog"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Button } from "@stodex-ai/ui/button"
import { Icon } from "@stodex-ai/ui/icon"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import type { ServerSDK } from "@/context/server-sdk"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { localWebDirectoryPicker, pickNativeWebDirectory } from "./directory-picker-native"

export function DialogWebCreateProject(props: {
  server: ServerSDK
  start: string
  current: () => boolean
  save: (directory: string, name: string) => Promise<void>
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const modal = useDialogContext()
  const [state, setState] = createStore({ name: "", directory: "", busy: false, error: "" })
  const lifetime = { active: true }
  onCleanup(() => {
    lifetime.active = false
  })
  createEffect(() => {
    if (!props.current()) modal.close()
  })
  const current = () => lifetime.active && props.current() && modal.isOpen()
  const accept = (value: string | string[] | null) => {
    const directory = Array.isArray(value) ? value[0] : value
    if (!current() || !directory) return
    setState({ directory, name: state.name || directory.split(/[\\/]/).filter(Boolean).at(-1) || directory, error: "" })
  }
  const choose = async () => {
    if (!current() || state.busy) return
    setState({ busy: true, error: "" })
    await (async () => {
      const result = localWebDirectoryPicker(props.server.server, window.location.href)
        ? await pickNativeWebDirectory(props.server.client, {
            title: language.t("web.project.choose"),
            start: state.directory || props.start,
          })
        : undefined
      if (!current()) return
      if (result !== undefined) return accept(result)
      const { DialogSelectDirectoryV2 } = await import("./dialog-select-directory-v2")
      if (current())
        dialog.push(() => (
          <DialogSelectDirectoryV2
            server={props.server.server}
            start={state.directory || props.start}
            title={language.t("web.project.choose")}
            onSelect={accept}
          />
        ))
    })()
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (current()) setState("busy", false)
      })
  }
  const save = async (event: SubmitEvent) => {
    event.preventDefault()
    if (!current() || state.busy || !state.directory || !state.name.trim()) return
    setState({ busy: true, error: "" })
    await props.server.client.file
      .list({ directory: state.directory, path: "" }, { throwOnError: true })
      .then(async () => {
        if (!current()) return
        await props.save(state.directory, state.name.trim())
        if (current()) modal.close()
      })
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (current()) setState("busy", false)
      })
  }
  return (
    <Dialog title={<span>{language.t("web.project.create")}</span>} class="web-create-project-dialog">
      <form data-component="web-create-project" class="flex flex-col gap-4 px-5 pb-5" onSubmit={save}>
        <label class="web-project-name">
          <Icon name="folder" size="small" />
          <input
            autofocus
            class="min-w-0 w-full outline-none bg-transparent text-14-regular"
            aria-label={language.t("web.project.name")}
            placeholder={language.t("web.project.name")}
            value={state.name}
            disabled={state.busy}
            onInput={(event) => setState("name", event.currentTarget.value)}
          />
        </label>
        <span class="web-project-folder-label">{language.t("web.project.folders")}</span>
        <div class="web-project-folder-picker">
          <Show
            when={state.directory}
            fallback={<span class="text-13-regular text-text-weak">{language.t("web.project.choose")}</span>}
          >
            <span data-slot="project-directory" class="text-13-regular break-all">
              {state.directory}
            </span>
          </Show>
          <Button
            type="button"
            class="web-project-add-folder"
            size="small"
            variant="secondary"
            disabled={state.busy}
            onClick={() => void choose()}
          >
            <Icon name={state.directory ? "folder" : "folder-add-left"} size="small" />
            {language.t(state.directory ? "web.project.change" : "web.project.add")}
          </Button>
        </div>
        <Show when={state.error}>
          <p role="alert" class="text-text-danger-base">
            {state.error}
          </p>
        </Show>
        <div class="web-project-dialog-actions">
          <Button type="button" variant="ghost" disabled={state.busy} onClick={() => modal.close()}>
            {language.t("common.cancel")}
          </Button>
          <Button
            type="submit"
            class="!rounded-lg !bg-[#191b1c] !text-white disabled:!opacity-40"
            disabled={state.busy || !state.directory || !state.name.trim()}
          >
            {state.busy ? <WebLoading /> : language.t("web.project.create")}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
