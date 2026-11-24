import { createEffect, For, lazy, on, onCleanup, Show, Suspense, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { sanitizeMarkdown } from "@stodex-ai/session-ui/markdown-cache"
import { renderEditableMarkdown } from "@stodex-ai/ui/context/marked"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { LibraryMarkdownToolbar } from "./library-markdown-toolbar"
import { WorkflowIcon } from "./workflow-nodes"
import type { WebEditorFile } from "../web-file-editor"
import { WebLoading } from "../web-loading"
import type { MarkdownEditorAttributes } from "../web-markdown-preview"
import { libraryAutosave, type LibraryAutosave } from "./library-autosave"
import { useWorkbenchText } from "./copy"
import { markdownAlignment, renderedMarkdownText, retainMarkdownLineEndings, updateRenderedMarkdown } from "./library-markdown-edit"

const WebFileEditor = lazy(() => import("../web-file-editor"))
const editableHTML = (source: string) => sanitizeMarkdown(renderEditableMarkdown(source.replace(/^\uFEFF/, "")))

export type MarkdownFileCommands = { menu: () => JSX.Element; text: () => string | undefined }

export default function LibraryMarkdownEditor(props: {
  path: string
  filename: string
  disabled: boolean
  saveToolbar?: HTMLElement
  onFileCommands: (commands?: MarkdownFileCommands) => void
  preview: (editor: MarkdownEditorAttributes, text?: string) => JSX.Element
  onSave: (blob: Blob, path: string) => Promise<boolean>
  onAutosave?: (handle?: LibraryAutosave) => void
  onDirtyChange?: (dirty: boolean) => void
  confirmDiscard: () => Promise<boolean>
}) {
  const file = useFile()
  const t = useWorkbenchText()
  const language = useLanguage()
  const [state, set] = createStore<{
    mode: "rendered" | "source"
    previewRevision: number
    savedText?: string
    previewText?: string
    base: string
    draft?: string
    pending?: string
    saving: boolean
    error?: string
  }>({ mode: "rendered", previewRevision: 1, base: "", saving: false })
  let baseline: { text: string; ranges: ReturnType<typeof markdownAlignment> } | undefined
  const [history, setHistory] = createStore({ undo: false, redo: false })
  const syncHistory = () => setHistory({
    undo: document.queryCommandEnabled("undo"),
    redo: document.queryCommandEnabled("redo"),
  })
  createEffect(on([() => state.mode, () => state.previewRevision], () => setHistory({ undo: false, redo: false })))

  const dirty = () => (state.draft ?? state.base) !== (state.savedText ?? state.base) || state.pending !== undefined
  const reset = () => {
    baseline = undefined
    set({ base: state.savedText ?? state.base, previewText: state.savedText, mode: "rendered", previewRevision: state.previewRevision + 1, draft: undefined, pending: undefined, error: undefined })
  }
  createEffect(on(() => props.path, () => { set({ base: "", savedText: undefined }); reset() }, { defer: true }))
  createEffect(() => props.onDirtyChange?.(dirty()))
  onCleanup(() => props.onDirtyChange?.(false))

  const editRendered = (element: HTMLDivElement) => {
    if (!baseline) return
    const text = renderedMarkdownText(element)
    const updated = updateRenderedMarkdown(state.base, baseline.text, text, baseline.ranges)
    if (updated === undefined) return set("pending", element.innerText || text)
    set({ draft: updated, pending: undefined, error: undefined })
    autosave.schedule()
  }

  const loadBaseline = (element: HTMLDivElement) => {
    if (props.disabled) return false
    if (baseline) return true
    const content = file.get(props.path)?.content
    if (content?.type !== "text" || element.getAttribute("aria-busy") === "true") return false
    const text = renderedMarkdownText(element)
    const source = state.previewText ?? content.content
    baseline = { text, ranges: markdownAlignment(source, text) }
    set("base", source)
    return true
  }

  const editor: MarkdownEditorAttributes = {
    role: "textbox",
    "aria-multiline": "true",
    get "aria-label"() { return t("content") },
    class: "min-h-16 cursor-text outline-none",
    get contentEditable() { return !props.disabled },
    onBeforeInput(event) {
      if (event.inputType.startsWith("format") || !loadBaseline(event.currentTarget)) event.preventDefault()
    },
    onInput(event) {
      if (!event.isComposing) editRendered(event.currentTarget)
      syncHistory()
    },
    onCompositionEnd(event) {
      editRendered(event.currentTarget)
    },
    onPaste(event) {
      event.preventDefault()
      if (loadBaseline(event.currentTarget)) document.execCommand("insertText", false, event.clipboardData?.getData("text/plain") ?? "")
    },
    onDrop(event) {
      event.preventDefault()
    },
    onKeyDown(event) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault()
        void save()
      }
    },
  }

  const openSource = () => {
    if (!baseline) {
      const content = file.get(props.path)?.content
      if (content?.type !== "text") return
      set("base", state.previewText ?? content.content)
    }
    set("mode", "source")
  }

  const autosave = libraryAutosave(dirty, async () => {
    const draft = state.draft ?? state.base
    if (props.disabled || (state.mode === "rendered" && state.pending !== undefined)) return false
    const path = props.path
    if (state.mode === "rendered" && baseline) {
      const candidate = document.createElement("template")
      candidate.innerHTML = editableHTML(draft)
      const original = document.createElement("template")
      original.innerHTML = editableHTML(state.base)
      const rendered = body?.querySelector('[data-component="markdown"]')
      if (rendered) {
        const before = renderedMarkdownText(original.content)
        const after = renderedMarkdownText(rendered)
        const expected = before === baseline.text
          ? after
          : updateRenderedMarkdown(before, baseline.text, after, markdownAlignment(before, baseline.text))?.replace(/ +\n/g, "\n")
        if (expected === undefined || renderedMarkdownText(candidate.content) !== expected) {
          set("pending", after)
          return false
        }
      }
    }
    set({ saving: true, error: undefined })
    try {
      if (await props.onSave(new Blob([draft], { type: "text/markdown;charset=utf-8" }), path)) {
        set({ savedText: draft, pending: undefined })
        return true
      }
      set("error", language.t("web.editor.saveFailed"))
      return false
    } finally {
      set("saving", false)
    }
  })
  props.onAutosave?.(autosave)
  onCleanup(() => { autosave.cancel(); props.onAutosave?.(undefined) })
  const save = async () => { if (await autosave.flush()) reset() }

  const editorText = (value: string) => value.replace(/\r\n|\n|\r/g, state.base.includes("\r\n") ? "\r\n" : "\n")
  const source: WebEditorFile = {
    get: () => ({
      draft: !dirty() ? undefined : editorText(state.draft ?? state.base),
      content: { type: "text", content: editorText(state.savedText ?? state.base) },
      saving: state.saving,
      saveError: state.error,
    }),
    edit: (_path, value) => {
      const next = retainMarkdownLineEndings(state.draft ?? state.base, value)
      set({ draft: next, error: undefined })
      autosave.schedule()
    },
    save,
    discard: reset,
    setSelectedLines: () => undefined,
  }
  let body: HTMLDivElement | undefined
  props.onFileCommands({
    text: () => {
      if (state.pending !== undefined) return
      return state.draft ?? state.savedText ?? file.get(props.path)?.content?.content
    },
    menu: () => <>
      <Show when={state.mode === "rendered"}>
        <MenuV2.Item disabled={props.disabled || state.saving} onSelect={openSource}>{language.t("web.file.source")}</MenuV2.Item>
      </Show>
      <MenuV2.Item disabled={props.disabled || state.saving || !dirty() || state.pending !== undefined}
        onSelect={() => void save()}>{t("save")}</MenuV2.Item>
      <Show when={dirty() || state.mode === "source"}>
        <MenuV2.Item disabled={state.saving} onSelect={async () => {
          if (!dirty() || await props.confirmDiscard()) reset()
        }}>{t("cancel")}</MenuV2.Item>
      </Show>
    </>,
  })
  onCleanup(() => props.onFileCommands())

  return (
    <>
      <Show when={props.saveToolbar}>
        {(mount) => (
          <Portal mount={mount()}>
            <Show when={state.mode === "rendered"}>
              <div class="wb-markdown-history">
                <For each={["undo", "redo"] as const}>{(command) =>
                  <button type="button" disabled={props.disabled || !history[command]}
                    aria-label={language.t(`desktop.menu.${command}`)} title={language.t(`desktop.menu.${command}`)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      const root = body?.querySelector<HTMLElement>('[contenteditable="true"]')
                      if (!root) return
                      root.focus({ preventScroll: true })
                      document.execCommand(command)
                      syncHistory()
                    }}><WorkflowIcon name={command} /></button>
                }</For>
              </div>
            </Show>
          </Portal>
        )}
      </Show>
      <Show when={state.mode === "rendered"} fallback={
          <div class="web-markdown-file wb-markdown-writing">
            <Show when={state.pending !== undefined}>
              <label class="flex flex-col gap-1 px-4 py-2">
                {t("libraryMarkdownPending")}
                <textarea readOnly value={state.pending} rows={3} />
              </label>
            </Show>
            <Suspense fallback={<WebLoading fill />}>
              <WebFileEditor path={props.filename} active file={source} readOnly={props.disabled}
                confirmDiscard={props.confirmDiscard} />
            </Suspense>
          </div>
      }>
        <Show when={state.pending !== undefined || state.error}>
          <p class="wb-error mx-4 my-1" role="alert">{state.error ?? t("libraryMarkdownUnmapped")}</p>
        </Show>
        <LibraryMarkdownToolbar disabled={props.disabled || state.pending !== undefined}
          root={() => body?.querySelector<HTMLElement>('[data-component="markdown"][contenteditable="true"]')}
          source={(element) => loadBaseline(element) ? state.draft ?? state.base : undefined}
          apply={(next) => {
            baseline = undefined
            set({ savedText: state.savedText ?? state.base, base: next, draft: next, previewText: next, previewRevision: state.previewRevision + 1, pending: undefined, error: undefined })
            autosave.schedule()
          }} />
        <div class="wb-markdown-writing flex min-h-0 flex-1 flex-col" ref={body}>
          <Show when={state.previewRevision} keyed>{(_revision) => props.preview(editor, state.previewText)}</Show>
        </div>
      </Show>
    </>
  )
}
