import { WebLoading } from "@/components/web-loading"
import { createEffect, onCleanup, onMount, Show, useContext } from "solid-js"
import { Portal } from "solid-js/web"
import { createStore } from "solid-js/store"
import type { editor } from "monaco-editor"
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker"
import JsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker"
import CssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker"
import HtmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker"
import TypeScriptWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker"
import { useTheme } from "@stodex-ai/ui/theme/context"
import { Button } from "@stodex-ai/ui/button"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { Icon } from "@stodex-ai/ui/icon"
import { useFile, type FileState, type SelectedLineRange } from "@/context/file"
import { useLanguage } from "@/context/language"
import { WebFileEditorToolbar } from "./web-file-editor-toolbar"
import { WebCommandDialog } from "./web-command-dialog"
import "./web-file-editor.css"

// CodeBuddy EditorView 2.155: Monaco options, Ctrl+S and persistent per-file drafts.
export type WebEditorFile = {
  get: (path: string) => Pick<FileState, "draft" | "content" | "saving" | "saveError"> | undefined
  edit: (path: string, content: string) => void
  save: (path: string) => unknown
  discard: (path: string) => unknown
  setSelectedLines: (path: string, range: SelectedLineRange | null) => unknown
}

export default function WebFileEditor(props: {
  path: string
  active: boolean
  file?: WebEditorFile
  readOnly?: boolean
  saveDisabled?: boolean
  confirmDiscard?: () => Promise<boolean>
}) {
  const workspace = useFile()
  const file = props.file ?? workspace
  const theme = useTheme()
  const language = useLanguage()
  const toolbar = useContext(WebFileEditorToolbar)
  const dialog = useDialog()
  const [state, setState] = createStore({ ready: false, error: "", line: 1, column: 1 })
  const current = () => file.get(props.path)
  const text = () => current()?.draft ?? current()?.content?.content ?? ""
  let host: HTMLDivElement | undefined
  let instance: editor.IStandaloneCodeEditor | undefined
  let model: editor.ITextModel | undefined
  let disposed = false
  let updating = false

  onMount(() => {
    void import("monaco-editor")
      .then(({ editor, Uri, KeyMod, KeyCode }) => {
        if (disposed || !host) return
        self.MonacoEnvironment = {
          getWorker: (_module, label) => {
            if (label === "json") return new JsonWorker()
            if (["css", "scss", "less"].includes(label)) return new CssWorker()
            if (["html", "handlebars", "razor"].includes(label)) return new HtmlWorker()
            if (["typescript", "javascript"].includes(label)) return new TypeScriptWorker()
            return new EditorWorker()
          },
        }
        editor.defineTheme("stodex-light", {
          base: "vs",
          inherit: true,
          rules: [],
          colors: { "editor.background": "#ffffff" },
        })
        editor.defineTheme("stodex-dark", {
          base: "vs-dark",
          inherit: true,
          rules: [],
          colors: { "editor.background": "#121314" },
        })
        model = editor.createModel(
          text(),
          undefined,
          Uri.from({ scheme: "inmemory", authority: "stodex", path: `/${crypto.randomUUID()}/${props.path}` }),
        )
        model.setEOL(text().includes("\r\n") ? editor.EndOfLineSequence.CRLF : editor.EndOfLineSequence.LF)
        instance = editor.create(host, {
          model,
          theme: `stodex-${theme.mode()}`,
          fontSize: 13,
          fontFamily: "'Menlo', 'Monaco', 'Consolas', 'Courier New', monospace",
          lineHeight: 20,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          automaticLayout: true,
          wordWrap: "off",
          tabSize: 4,
          insertSpaces: true,
          renderWhitespace: "selection",
          bracketPairColorization: { enabled: true },
          padding: { top: 8 },
          smoothScrolling: !matchMedia("(prefers-reduced-motion: reduce)").matches,
          fixedOverflowWidgets: true,
          contextmenu: false,
          ariaLabel: language.t("web.editor.label"),
        })
        instance.addCommand(KeyMod.CtrlCmd | KeyCode.KeyS, () => {
          if (!props.readOnly && !props.saveDisabled) void file.save(props.path)
        })
        instance.onDidChangeModelContent(() => {
          if (!updating && model) file.edit(props.path, model.getValue(undefined, true))
        })
        instance.onDidChangeCursorPosition((event) =>
          setState({ line: event.position.lineNumber, column: event.position.column }),
        )
        instance.onDidChangeCursorSelection((event) => {
          file.setSelectedLines(
            props.path,
            event.selection.isEmpty()
              ? null
              : {
                  start: event.selection.startLineNumber,
                  end: event.selection.endLineNumber,
                },
          )
        })
        setState("ready", true)
      })
      .catch((error: unknown) => {
        if (!disposed) setState("error", error instanceof Error ? error.message : String(error))
      })
  })

  createEffect(() => {
    const value = text()
    if (!state.ready || !model || model.getValue(undefined, true) === value) return
    updating = true
    model.setValue(value)
    updating = false
  })
  createEffect(() => {
    const mode = theme.mode()
    if (state.ready) instance?.updateOptions({ theme: `stodex-${mode}` })
  })
  createEffect(() => {
    if (props.active && state.ready) instance?.layout()
  })
  createEffect(() => {
    if (state.ready) instance?.updateOptions({ readOnly: props.readOnly ?? false })
  })
  onCleanup(() => {
    disposed = true
    instance?.dispose()
    model?.dispose()
  })

  const controls = () => (
    <>
      <span data-slot="editor-save-state" role="status">
        {current()?.saving
          ? language.t("web.editor.saving")
          : current()?.draft !== undefined
            ? language.t("web.editor.unsaved")
            : ""}
      </span>
      <Show when={!toolbar}>
        <Button
          size="small"
          variant="secondary"
          disabled={props.readOnly || props.saveDisabled || current()?.draft === undefined || current()?.saving}
          onClick={() => void file.save(props.path)}
        >
          {language.t("common.save")}
        </Button>
      </Show>
      <Show when={current()?.draft !== undefined || current()?.saveError}>
        <Button
          size="small"
          variant="ghost"
          aria-label={language.t("web.editor.discard")}
          disabled={props.readOnly || current()?.saving}
          onClick={async () => {
            const path = props.path
            const draft = current()?.draft
            const discard = () => {
              if (!disposed && props.path === path && !props.readOnly && !current()?.saving && current()?.draft === draft)
                void file.discard(path)
            }
            if (props.confirmDiscard) {
              if (await props.confirmDiscard()) discard()
              return
            }
            void dialog.push(() => (
              <WebCommandDialog title={language.t("web.editor.discard")}>
                <p class="text-text-weak mb-4">{language.t("web.editor.discardConfirm")}</p>
                <div class="flex justify-end gap-2">
                  <ButtonV2 variant="neutral" autofocus onClick={() => dialog.close()}>{language.t("common.cancel")}</ButtonV2>
                  <ButtonV2 variant="contrast" onClick={() => { dialog.close(); discard() }}>{language.t("web.editor.discard")}</ButtonV2>
                </div>
              </WebCommandDialog>
            ))
          }}
        >
          <Show when={toolbar}>
            <Icon name="reset" size="small" />
          </Show>
          <span data-slot="editor-discard-label">{language.t("web.editor.discard")}</span>
        </Button>
      </Show>
    </>
  )

  return (
    <div data-component="web-file-editor">
      <Show
        when={toolbar?.()}
        fallback={
          !toolbar && (
            <div data-slot="editor-toolbar">
              <span data-slot="editor-path" class="min-w-0 truncate" title={props.path}>
                {props.path}
              </span>
              {controls()}
            </div>
          )
        }
      >
        {(mount) => (
          <Show when={current()?.saving || current()?.draft !== undefined || current()?.saveError}>
            <Portal mount={mount()}>
              <div class="web-file-toolbar-group">{controls()}</div>
            </Portal>
          </Show>
        )}
      </Show>
      <Show when={current()?.saveError}>
        <div data-slot="editor-error" role="alert">
          {current()?.saveError}
        </div>
      </Show>
      <Show when={state.error}>
        <div data-slot="editor-error" role="alert">
          {state.error}
        </div>
      </Show>
      <Show when={!state.ready && !state.error}>
        <WebLoading fill />
      </Show>
      <div ref={host} data-slot="editor-host" />
      <div data-slot="editor-statusbar">
        Ln {state.line}, Col {state.column}
        <span>UTF-8</span>
      </div>
    </div>
  )
}
