import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialogContext } from "@kobalte/core/dialog"
import { DialogV2, DialogHeader, DialogTitleGroup, DialogBody } from "@stodex-ai/ui/v2/dialog-v2"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { CheckboxV2 } from "@stodex-ai/ui/v2/checkbox-v2"
import { getFilename } from "@stodex-ai/core/util/path"
import type { Config } from "@stodex-ai/sdk/v2/client"
import type { WebMemory } from "@stodex-ai/schema/web-memory"
import type { DirectorySDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import WebFileEditor, { type WebEditorFile } from "./web-file-editor"
import "./management-dialog.css"
import "./dialog-web-memory.css"

type MemoryDraft = { path: string; exists: boolean; content: string; draft?: string; saving: boolean; error: string }
const drafts = new Map<string, ReturnType<typeof memoryDraft>>()
const memoryDraft = (content: WebMemory.Content) => createStore<MemoryDraft>({ ...content, saving: false, error: "" })

export function DialogWebMemory(props: { sdk: DirectorySDK; current: () => boolean }) {
  const sdk = props.sdk
  const language = useLanguage()
  const modal = useDialogContext()
  const controller = new AbortController()
  const lifetime = { alive: true, selection: 0 }
  let backButton: HTMLButtonElement | undefined
  const [state, setState] = createStore({
    panel: undefined as WebMemory.Panel | undefined,
    folders: [] as string[],
    listing: undefined as WebMemory.Listing | undefined,
    selected: "",
    loading: true,
    busy: false,
    error: "",
    retry: { kind: "panel" as "panel" | "browse" | "open", path: "", back: false },
  })
  const localized = new Map([
    ["User", "用户"], ["Project", "项目"], ["Local", "本地"], ["Managed", "组织管理"],
    ["AutoMem", "自动记忆"], ["Auto-memory", "自动记忆"], ["dynamically loaded", "按需加载"],
    ["configured instruction", "已配置的指令"], ["user's auto-memory, persists across conversations", "自动记忆，跨会话保留"],
    ["user's private project instructions, not checked in", "项目私有指令，不提交至版本库"],
  ])
  const label = (value?: string) => {
    if (!value || !language.locale().startsWith("zh")) return value
    return localized.get(value) ?? value.replace(/^Saved in /, "保存在 ").replace(/^Checked in at /, "纳入版本管理的文件 ")
  }
  const current = () => lifetime.alive && props.current() && modal.isOpen()
  const key = (path: string) => JSON.stringify([sdk.scope, sdk.directory, path])
  const active = createMemo(() => (state.selected ? drafts.get(key(state.selected)) : undefined))
  const read = async () => {
    setState({ loading: true, error: "", retry: { kind: "panel", path: "", back: false } })
    await sdk.client.webMemory.list({}, { signal: controller.signal, throwOnError: true }).then(
      (result) => {
        if (current()) setState("panel", result.data)
      },
      (error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      },
    )
    if (current()) setState("loading", false)
  }
  const browse = async (path: string, back = false) => {
    const selection = ++lifetime.selection
    setState({ loading: true, error: "", retry: { kind: "browse", path, back } })
    await sdk.client.webMemory.browse({ path }, { signal: controller.signal, throwOnError: true }).then(
      (result) => {
        if (!current() || selection !== lifetime.selection) return
        setState({ listing: result.data, folders: back ? state.folders.slice(0, -1) : [...state.folders, path] })
        if (document.activeElement === document.body) backButton?.focus({ preventScroll: true })
      },
      (error: unknown) => {
        if (current() && selection === lifetime.selection) setState("error", formatServerError(error, language.t))
      },
    )
    if (current() && selection === lifetime.selection) setState("loading", false)
  }
  const open = async (path: string) => {
    const selection = ++lifetime.selection
    setState({ loading: true, error: "", retry: { kind: "open", path, back: false } })
    await sdk.client.webMemory
      .read({ path }, { signal: controller.signal, throwOnError: true })
      .then(
        async (result) => {
          if (!current() || selection !== lifetime.selection) return
          const value = result.data.exists
            ? result.data
            : (
                await sdk.client.webMemory.save(
                  {
                    webMemorySave: { path: result.data.path, content: "", expectedContent: "", expectedExists: false },
                  },
                  { throwOnError: true },
                )
              ).data
          if (!current() || selection !== lifetime.selection) return
          const entry = drafts.get(key(path))
          if (!entry) drafts.set(key(path), memoryDraft(value))
          if (entry && entry[0].draft === undefined && !entry[0].saving) entry[1]({ ...value, error: "" })
          if (state.panel)
            setState("panel", {
              ...state.panel,
              files: state.panel.files.map((file) =>
                file.path === value.path ? { ...file, exists: value.exists } : file,
              ),
            })
          setState("selected", path)
          // Disabling and replacing the selected row can drop focus onto the
          // document. Keep Escape inside the active memory navigation layer.
          if (document.activeElement === document.body) backButton?.focus({ preventScroll: true })
        },
        (error: unknown) => {
          if (current() && selection === lifetime.selection) setState("error", formatServerError(error, language.t))
        },
      )
      .catch((error: unknown) => {
        if (current() && selection === lifetime.selection) setState("error", formatServerError(error, language.t))
      })
    if (current() && selection === lifetime.selection) setState("loading", false)
  }
  const back = () => {
    lifetime.selection++
    if (state.selected) return setState({ selected: "", error: "", loading: false })
    if (state.folders.length > 1) return void browse(state.folders.at(-2)!, true)
    if (state.folders.length) return setState({ folders: [], listing: undefined, error: "", loading: false })
    modal.close()
  }
  const update = async (name: "autoMemoryEnabled" | "autoDreamEnabled", value: boolean) => {
    if (!current() || state.busy || (name === "autoMemoryEnabled" && state.panel?.autoMemoryLocked)) return
    setState({ busy: true, error: "", retry: { kind: "panel", path: "", back: false } })
    await (async () => {
      const config: Config = Object.assign({}, { [name]: value })
      await sdk.client.global.config.update({ config }, { throwOnError: true })
      if (!current()) return
      // Follow the CLI: a project override must reflect the chosen effective setting.
      const effective = await sdk.client.config.get({}, { throwOnError: true })
      if (!current()) return
      const saved = Reflect.get(effective.data, name)
      if (saved !== undefined && saved !== value) await sdk.client.config.update({ config }, { throwOnError: true })
      if (current()) await read()
    })()
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (current()) setState("busy", false)
      })
  }
  const editor: WebEditorFile = {
    get: () => {
      const entry = active()?.[0]
      return entry
        ? {
            content: { type: "text", content: entry.content },
            draft: entry.draft,
            saving: entry.saving,
            saveError: entry.error,
          }
        : undefined
    },
    edit: (_, content) => {
      const entry = active()
      if (entry && current()) entry[1]("draft", content === entry[0].content ? undefined : content)
    },
    save: async () => {
      const entry = active()
      if (!entry || !current() || entry[0].saving || entry[0].draft === undefined) return
      const content = entry[0].draft
      entry[1]({ saving: true, error: "" })
      await sdk.client.webMemory
        .save(
          {
            webMemorySave: {
              path: entry[0].path,
              content,
              expectedContent: entry[0].content,
              expectedExists: entry[0].exists,
            },
          },
          { throwOnError: true },
        )
        .then(
          (result) => {
            const pending = entry[0].draft ?? entry[0].content
            entry[1]({ ...result.data, draft: pending === content ? undefined : pending, saving: false })
          },
          (error: unknown) => entry[1]({ saving: false, error: formatServerError(error, language.t) }),
        )
    },
    discard: async () => {
      const entry = active()
      if (!entry || !current() || entry[0].saving) return
      const pending = entry[0].draft
      await sdk.client.webMemory.read({ path: entry[0].path }, { signal: controller.signal, throwOnError: true }).then(
        (result) => {
          if (current() && entry[0].draft === pending) entry[1]({ ...result.data, draft: undefined, error: "" })
        },
        (error: unknown) => {
          if (current()) entry[1]("error", formatServerError(error, language.t))
        },
      )
    },
    setSelectedLines: () => undefined,
  }
  onMount(() => void read())
  onCleanup(() => {
    lifetime.alive = false
    controller.abort()
  })
  createEffect(() => {
    if (!props.current()) {
      controller.abort()
      modal.close()
    }
  })
  // Header focus must stay in the nested memory navigation layer: the dialog
  // provider handles Escape during window capture, before body handlers run.
  return (
    <div
      style={{ display: "contents" }}
      data-kb-top-layer={state.selected || state.folders.length ? "" : undefined}
      on:keydown={(event) => {
        if (
          event.key !== "Escape" ||
          event.isComposing ||
          event.defaultPrevented ||
          (!state.selected && !state.folders.length)
        )
          return
        event.preventDefault()
        event.stopPropagation()
        back()
      }}
    >
      <DialogV2 class="management-dialog-v2 web-memory-dialog" size={state.selected ? "x-large" : "large"}>
        <DialogHeader closeLabel={language.t("common.close")}>
          <DialogTitleGroup
            title={state.selected ? getFilename(state.selected) : language.t("web.memory.title")}
            description={undefined}
          />
        </DialogHeader>
        <DialogBody>
          <div class="web-memory" data-component="web-memory">
            <Show when={state.error}>
              <p role="alert">{state.error}</p>
              <ButtonV2
                variant="outline"
                onClick={() => {
                  if (state.retry.kind === "open") return void open(state.retry.path)
                  if (state.retry.kind === "browse") return void browse(state.retry.path, state.retry.back)
                  void read()
                }}
              >
                {language.t("web.settings.retry")}
              </ButtonV2>
            </Show>
            <Show when={state.loading}>
              <p>
                <WebLoading fill />
              </p>
            </Show>
            <Show
              when={state.selected && active()}
              fallback={
                <Show
                  when={state.listing}
                  fallback={
                    <Show when={state.panel}>
                      {(panel) => (
                        <>
                          <For each={["autoMemoryEnabled", "autoDreamEnabled"] as const}>
                            {(name) => (
                              <CheckboxV2
                                label={language.t(`web.memory.${name}`)}
                                checked={panel()[name]}
                                disabled={state.busy || (name === "autoMemoryEnabled" && panel().autoMemoryLocked)}
                                onChange={(next) => void update(name, next)}
                              />
                            )}
                          </For>
                          <Show when={panel().autoMemoryLocked}>
                            <p class="text-text-weak">{language.t("web.memory.locked")}</p>
                          </Show>
                          <Show when={panel().dreamRunning}>
                            <p role="status">{language.t("web.memory.organizing")}</p>
                          </Show>
                          <Show when={panel().lastDreamAt > 0}>
                            <p class="text-text-weak">
                              {language.t("web.memory.lastOrganized")}: {new Date(panel().lastDreamAt).toLocaleString()}
                            </p>
                          </Show>
                          <div class="web-memory-list">
                            <For each={panel().files}>
                              {(file) => (
                                <ButtonV2
                                  variant="outline"
                                  class="web-memory-row"
                                  disabled={state.loading}
                                  onClick={() => void open(file.path)}
                                >
                                  <strong>
                                    {label(file.type)}
                                    {file.exists ? "" : ` · ${language.t("web.memory.new")}`}
                                  </strong>
                                  <span class="break-all" title={file.path}>{file.path}</span>
                                  <span>{label(file.description)}</span>
                                </ButtonV2>
                              )}
                            </For>
                          </div>
                          <For each={panel().folders}>
                            {(folder) => (
                              <ButtonV2
                                variant="outline"
                                class="web-memory-row"
                                disabled={state.loading}
                                onClick={() => void browse(folder.path)}
                              >
                                <strong>{label(folder.label)}</strong>
                                <span class="break-all" title={folder.path}>{folder.path}</span>
                              </ButtonV2>
                            )}
                          </For>
                        </>
                      )}
                    </Show>
                  }
                >
                  {(listing) => (
                    <>
                      <p class="break-all text-text-weak">{listing().path}</p>
                      <Show when={!listing().entries.length}>
                        <p>{language.t("web.memory.empty")}</p>
                      </Show>
                      <For each={listing().entries}>
                        {(entry) => (
                          <ButtonV2
                            variant="outline"
                            class="web-memory-row"
                            disabled={state.loading}
                            onClick={() => void (entry.type === "directory" ? browse(entry.path) : open(entry.path))}
                          >
                            <span>
                              {entry.name}
                              {entry.type === "directory" ? "/" : ""}
                            </span>
                          </ButtonV2>
                        )}
                      </For>
                    </>
                  )}
                </Show>
              }
            >
              <Show when={state.selected} keyed>
                {(path) => (
                  <div class="web-memory-editor">
                    <WebFileEditor path={path} active={current()} file={editor} readOnly={!current()} />
                  </div>
                )}
              </Show>
            </Show>
            <ButtonV2 ref={backButton} variant="outline" data-action="memory-back" onClick={back}>
              {language.t("common.goBack")}
            </ButtonV2>
          </div>
        </DialogBody>
      </DialogV2>
    </div>
  )
}
