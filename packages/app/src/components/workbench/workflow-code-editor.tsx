import { For, Index, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { useTheme } from "@stodex-ai/ui/theme/context"
import { writeWebClipboard } from "@/utils/web-copy"
import { useWorkflowText } from "./workflow-copy"
import { WorkflowIcon } from "./workflow-nodes"
import "./workflow-code-editor.css"

const languages = ["javascript", "javascript-main", "python3"] as const
type CodeLanguage = (typeof languages)[number]

async function loadHighlighter() {
  const { getSingletonHighlighter } = await import("shiki")
  return getSingletonHighlighter({ langs: ["javascript", "python"], themes: ["light-plus", "dark-plus"] })
}

export function WorkflowCodeEditor(props: {
  value: string
  language: CodeLanguage
  disabled?: boolean
  onChange: (value: string) => void
  onLanguage: (language: CodeLanguage) => void
  onAssist?: (instructions: string) => void
}) {
  const w = useWorkflowText()
  const theme = useTheme()
  const [highlighter, setHighlighter] = createSignal<Awaited<ReturnType<typeof loadHighlighter>>>()
  const [height, setHeight] = createSignal(190)
  const [expanded, setExpanded] = createSignal(false)
  const [assisting, setAssisting] = createSignal(false)
  const [instruction, setInstruction] = createSignal("")
  const [copyState, setCopyState] = createSignal<"logCopy" | "copied" | "logCopyError">("logCopy")
  let dialog!: HTMLDialogElement
  let input!: HTMLTextAreaElement
  let ink!: HTMLDivElement
  let gutter!: HTMLDivElement
  let drag: { top: number; height: number; pointer: number } | undefined
  let feedback: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  onMount(() => {
    void loadHighlighter().then(value => { if (!disposed) setHighlighter(value) }, () => {})
  })
  onCleanup(() => {
    disposed = true
    clearTimeout(feedback)
  })
  const lines = createMemo(() => Array.from({ length: props.value.split("\n").length }, (_, n) => n + 1))
  const tokens = createMemo(() => highlighter()?.codeToTokensBase(props.value, {
    lang: props.language === "python3" ? "python" : "javascript",
    theme: theme.mode() === "dark" ? "dark-plus" : "light-plus",
  }))
  function syncScroll() {
    ink.style.transform = `translate(${-input.scrollLeft}px,${-input.scrollTop}px)`
    gutter.style.transform = `translateY(${-input.scrollTop}px)`
  }
  function toggleExpanded() {
    const next = !expanded()
    dialog.close()
    if (next) dialog.showModal()
    else dialog.show()
    setExpanded(next)
    input.focus({ preventScroll: true })
  }
  async function copy() {
    const result = await writeWebClipboard(props.value).then(() => "copied" as const, () => "logCopyError" as const)
    if (disposed) return
    setCopyState(result)
    clearTimeout(feedback)
    feedback = setTimeout(() => setCopyState("logCopy"), 1800)
  }
  function sendInstruction() {
    const text = instruction().trim()
    if (!text || props.disabled || !props.onAssist) return
    setAssisting(false)
    setInstruction("")
    if (expanded()) toggleExpanded()
    props.onAssist(text)
  }

  return <dialog ref={dialog} open class="wb-code-block" data-workflow-code-editor=""
    role={expanded() ? "dialog" : "group"} aria-label={w("code")}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || !expanded()) return
      event.preventDefault()
      event.stopPropagation()
      toggleExpanded()
    }}
    onCancel={event => { event.preventDefault(); if (expanded()) toggleExpanded() }}>
    <div class="wb-code-toolbar">
      <div class="wb-code-lang">
        <select class="wb-code-language" aria-label={w("language")} value={props.language} disabled={props.disabled}
          onChange={event => props.onLanguage(event.currentTarget.value as CodeLanguage)}>
          <For each={languages}>{language => <option value={language}>{w(language)}</option>}</For>
        </select><span aria-hidden="true">⌃<br/>⌄</span>
      </div>
      <div class="wb-code-actions">
        <Show when={props.onAssist && !props.disabled}>
          <button type="button" data-action="assist-code" aria-label={w("codeAssist")} title={w("codeAssist")}
            aria-expanded={assisting()} onClick={() => setAssisting(!assisting())}><WorkflowIcon name="llm"/></button>
        </Show>
        <button type="button" data-action="copy-code" title={w(copyState())} aria-label={w(copyState())} onClick={copy}>
          <WorkflowIcon name={copyState() === "copied" ? "check" : "copy"}/></button>
        <button type="button" data-action="expand-code" aria-expanded={expanded()} title={w(expanded() ? "logClose" : "logExpand")}
          aria-label={w(expanded() ? "logClose" : "logExpand")} onClick={toggleExpanded}><WorkflowIcon name={expanded() ? "close" : "fit"}/></button>
      </div>
    </div>
    <Show when={assisting()}><div class="wb-code-assist">
      <input aria-label={w("codeInstruction")} placeholder={w("codeInstruction")} value={instruction()} maxLength={2000}
        ref={field => queueMicrotask(() => field.focus())} onInput={event => setInstruction(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.isComposing) return
          if (event.key === "Enter") { event.preventDefault(); sendInstruction() }
          if (event.key === "Escape") { event.preventDefault(); setAssisting(false); input.focus() }
        }}/>
      <button type="button" disabled={!instruction().trim()} onClick={sendInstruction}>{w("codeSend")}</button>
    </div></Show>
    <div class="wb-code-body" style={{ height: `${height()}px` }}>
      <div class="wb-code-gutter" aria-hidden="true" data-slot="code-gutter" style={{ width: `${String(lines().length).length + 3}ch` }}>
        <div ref={gutter}><Index each={lines()}>{line => <div>{line()}</div>}</Index></div>
      </div>
      <div class="wb-code-surface">
        <div class="wb-code-overlay" data-slot="code-highlight" aria-hidden="true">
          <div ref={ink} class="wb-code-ink"><Show when={tokens()} fallback={props.value}>
            {rows => <Index each={rows()}>{(row, i) => <>{i ? "\n" : ""}<Index each={row()}>{token =>
              <span style={{ color: token().color }}>{token().content}</span>
            }</Index></>}</Index>}
          </Show></div>
        </div>
        <textarea ref={input} class="wb-code-input" aria-label={w("code")} maxLength={20_000} spellcheck={false} wrap="off"
          readOnly={props.disabled} value={props.value} placeholder={props.language === "python3" ? 'def main(arg1):\n    return {"result": arg1}' : "return inputs.input"}
          onInput={event => props.onChange(event.currentTarget.value)} onScroll={syncScroll}
          onKeyDown={event => {
            if (props.disabled || event.isComposing || event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
            const before = input.value.slice(0, input.selectionStart)
            const indent = before.slice(before.lastIndexOf("\n") + 1).match(/^[\t ]+/)?.[0]
            if (!indent) return
            event.preventDefault()
            document.execCommand("insertText", false, "\n" + indent)
          }}/>
      </div>
    </div>
    <Show when={!expanded()}>
      <div class="wb-code-resize" role="separator" tabIndex={0} data-slot="code-resize" aria-orientation="horizontal"
        aria-label={w("codeHeight")} aria-valuemin={100} aria-valuemax={680} aria-valuenow={height()}
        onKeyDown={event => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
          event.preventDefault()
          setHeight(Math.max(100, Math.min(680, height() + (event.key === "ArrowDown" ? 20 : -20))))
        }}
        onPointerDown={event => {
          if (event.button !== 0) return
          event.preventDefault()
          drag = { top: event.clientY, height: height(), pointer: event.pointerId }
          event.currentTarget.setPointerCapture(event.pointerId)
        }} onPointerMove={event => {
          if (drag?.pointer !== event.pointerId) return
          setHeight(Math.max(100, Math.min(680, drag.height + event.clientY - drag.top)))
        }} onLostPointerCapture={() => { drag = undefined }}><span/></div>
    </Show>
    <span class="wb-code-feedback" aria-live="polite" data-error={copyState() === "logCopyError"}>{copyState() === "logCopy" ? "" : w(copyState())}</span>
  </dialog>
}
