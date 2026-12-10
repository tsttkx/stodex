import { WebLoading } from "@/components/web-loading"
import { createEffect, onCleanup, Show } from "solid-js"
import { useDialogContext } from "@kobalte/core/dialog"
import { createStore } from "solid-js/store"
import { WebCommandDialog } from "./web-command-dialog"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSDK } from "@/context/server-sdk"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { editWebPermission, workspacePermissionPattern } from "@/utils/web-permission-rules"
import { localWebDirectoryPicker, pickNativeWebDirectory } from "./directory-picker-native"
import { pickerAbsoluteInput } from "./directory-picker-domain"

export function DialogWebAddDirectory(props: {
  sdk: DirectorySDK
  server: ServerSDK
  initial?: string
  current: () => boolean
  grant: (directory: string) => Promise<void>
}) {
  const sdk = props.sdk
  const server = props.server
  const language = useLanguage()
  const dialog = useDialog()
  const modal = useDialogContext()
  const [state, setState] = createStore({
    directory: props.initial ? pickerAbsoluteInput(props.initial, "", sdk.directory) : "",
    remember: false,
    busy: false,
    error: "",
    granted: false,
  })
  const lifetime = { active: true }
  onCleanup(() => {
    lifetime.active = false
  })
  createEffect(() => {
    if (!props.current()) modal.close()
  })
  const current = () => lifetime.active && props.current() && modal.isOpen()
  const accept = (value: string | string[] | null) => {
    if (current() && typeof value === "string" && value) setState({ directory: value, granted: false, error: "" })
  }
  const choose = async () => {
    if (!current() || state.busy) return
    setState({ busy: true, error: "" })
    await (async () => {
      const result = localWebDirectoryPicker(server.server, window.location.href)
        ? await pickNativeWebDirectory(server.client, {
            title: language.t("web.addDirectory.title"),
            start: state.directory || sdk.directory,
          })
        : undefined
      if (!current()) return
      if (result !== undefined) return accept(result?.[0] ?? null)
      const { DialogSelectDirectoryV2 } = await import("./dialog-select-directory-v2")
      if (current())
        dialog.push(() => (
          <DialogSelectDirectoryV2
            server={server.server}
            start={sdk.directory}
            onSelect={accept}
            title={language.t("web.addDirectory.title")}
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
  const save = async () => {
    if (!current() || state.busy || !state.directory) return
    setState({ busy: true, error: "" })
    await (async () => {
      await server.client.file.list({ directory: state.directory, path: "" }, { throwOnError: true })
      if (!current()) return
      if (!state.granted) {
        await props.grant(state.directory)
        if (!current()) return
        setState("granted", true)
      }
      if (state.remember) {
        const source = await sdk.client.config.permissionSource.get(
          { source: "projectSettings" },
          { throwOnError: true },
        )
        if (!current()) return
        await sdk.client.config.permissionSource.update(
          {
            source: "projectSettings",
            permission: editWebPermission(source.data.permission, {
              tool: "external_directory",
              pattern: workspacePermissionPattern(state.directory),
              action: "allow",
            }),
            ...(source.data.permissionMode ? { permissionMode: source.data.permissionMode } : {}),
          },
          { throwOnError: true },
        )
      }
      if (current()) modal.close()
    })()
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (current()) setState("busy", false)
      })
  }
  return (
    <WebCommandDialog title={language.t("web.addDirectory.title")}>
      <div data-component="web-add-directory" class="flex flex-col gap-4">
        <p>{language.t("web.addDirectory.description")}</p>
        <Show when={state.directory}>
          <p class="break-all rounded-md bg-surface-inset-base p-3">{state.directory}</p>
        </Show>
        <ButtonV2 variant="outline" disabled={state.busy} onClick={() => void choose()}>
          {language.t("web.addDirectory.choose")}
        </ButtonV2>
        <label class="flex items-center gap-2">
          <input
            type="checkbox"
            checked={state.remember}
            disabled={state.busy}
            onChange={(event) => setState("remember", event.currentTarget.checked)}
          />
          {language.t("web.addDirectory.remember")}
        </label>
        <Show when={state.granted}>
          <p role="status">{language.t("web.addDirectory.granted")}</p>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <div class="flex gap-2">
          <ButtonV2 disabled={state.busy || !state.directory} onClick={() => void save()}>
            {state.busy ? <WebLoading /> : language.t("web.addDirectory.allow")}
          </ButtonV2>
          <ButtonV2 variant="ghost" disabled={state.busy} onClick={() => modal.close()}>
            {language.t("common.cancel")}
          </ButtonV2>
        </div>
      </div>
    </WebCommandDialog>
  )
}
