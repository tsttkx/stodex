import { createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import { Dynamic, render } from "solid-js/web"
import { Markdown } from "@opencode-ai/session-ui/markdown"
import { createFileFind } from "@opencode-ai/session-ui/pierre/file-find"
import { MarkedProvider } from "@opencode-ai/ui/context/marked"
import { ToolErrorCard } from "@opencode-ai/session-ui/tool-error-card"
import { SessionReview } from "@opencode-ai/session-ui/session-review"
import { File } from "@opencode-ai/session-ui/file"
import { FileComponentProvider } from "@opencode-ai/ui/context/file"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import { List } from "@opencode-ai/ui/list"
import { ResizeHandle } from "@opencode-ai/ui/resize-handle"
import { ProjectAvatar } from "@opencode-ai/ui/v2/project-avatar-v2"
import { Typewriter } from "@opencode-ai/ui/typewriter"
import { ScrollView } from "@opencode-ai/ui/scroll-view"
import { SegmentedControlV2, SegmentedControlItemV2 } from "@opencode-ai/ui/v2/segmented-control-v2"
import { TabsV2 } from "@opencode-ai/ui/v2/tabs-v2"
import { RadioGroup } from "@opencode-ai/ui/radio-group"
import { Select } from "@opencode-ai/ui/select"
import { SelectV2 } from "@opencode-ai/ui/v2/select-v2"
import { TextField } from "@opencode-ai/ui/text-field"
import { DialogProvider, useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"

export function dialogChoices(kind: "select" | "select-v2") {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const [state, setState] = createStore({ current: "English" })
  function Content() {
    const dialog = useDialog()
    return (
      <>
        <style>{'[data-slot="dialog-content"] { pointer-events: auto; background: white }'}</style>
        <button
          onClick={() =>
            dialog.show(() => (
              <Dialog title="Language settings">
                <Dynamic
                  component={kind === "select" ? Select<string> : SelectV2<string>}
                  options={["English", "Русский"]}
                  current={state.current}
                  onSelect={(value) => {
                    if (value) setState("current", value)
                  }}
                />
                <button
                  onClick={() =>
                    dialog.push(() => (
                      <Dialog title="Nested settings">
                        <button>Nested action</button>
                      </Dialog>
                    ))
                  }
                >
                  Open nested
                </button>
              </Dialog>
            ))
          }
        >
          Open settings
        </button>
        <output data-selected-language>{state.current}</output>
      </>
    )
  }
  const dispose = render(
    () => (
      <DialogProvider>
        <Content />
      </DialogProvider>
    ),
    container,
  )
  return {
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export async function counts() {
  const { ContextToolGroup } = await import("@opencode-ai/session-ui/message-part")
  const { I18nProvider, useI18n } = await import("@opencode-ai/ui/context/i18n")
  const { LanguageProvider, useLanguage } = await import("../../../src/context/language")
  const { PlatformProvider } = await import("../../../src/context/platform")
  const container = document.createElement("div")
  document.body.appendChild(container)
  const [state, setState] = createStore({ count: 1 })
  let language: ReturnType<typeof useLanguage> | undefined
  function Labels() {
    const i18n = useI18n()
    return (
      <>
        <output data-count-files>{i18n.plural("ui.common.file", state.count)}</output>
        <output data-count-changed>{i18n.plural("ui.sessionTurn.diffs.changed", state.count)}</output>
        <ContextToolGroup
          parts={Array.from({ length: state.count }, (_, index) => ({
            id: `prt_counts_${index}`,
            messageID: "msg_counts",
            sessionID: "ses_counts",
            type: "tool" as const,
            callID: `call_counts_${index}`,
            tool: "read",
            state: {
              status: "completed" as const,
              input: { filePath: `file-${index}.ts` },
              output: "file contents",
              title: "Read file",
              metadata: {},
              time: { start: 1, end: 2 },
            },
          }))}
        />
      </>
    )
  }
  function Bridge() {
    const value = useLanguage()
    language = value
    return (
      <I18nProvider value={{ locale: value.intl, t: value.t }}>
        <Labels />
      </I18nProvider>
    )
  }
  const dispose = render(
    () => (
      <PlatformProvider
        value={{
          platform: "web",
          openLink() {},
          async restart() {
            throw new Error("Unexpected fixture restart")
          },
          back() {},
          forward() {},
          async notify() {},
        }}
      >
        <LanguageProvider locale="en">
          <Bridge />
        </LanguageProvider>
      </PlatformProvider>
    ),
    container,
  )
  if (!language) throw new Error("Language provider did not mount")
  return {
    language,
    setState,
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export async function errorPage(kind: "null-data" | "self-cycle" | "parent-cycle" | "ordinary") {
  const { ErrorPage } = await import("../../../src/pages/error")
  const { LanguageProvider } = await import("../../../src/context/language")
  const { PlatformProvider } = await import("../../../src/context/platform")
  const container = document.createElement("div")
  document.body.appendChild(container)
  const error = new Error("visible error")
  if (kind === "self-cycle") error.cause = error
  if (kind === "parent-cycle") error.cause = new Error("parent error", { cause: error })
  const dispose = render(
    () => (
      <PlatformProvider
        value={{
          platform: "web",
          openLink() {},
          async restart() {
            throw new Error("Unexpected fixture restart")
          },
          back() {},
          forward() {},
          async notify() {},
        }}
      >
        <LanguageProvider locale="en">
          <ErrorPage error={kind === "null-data" ? { name: "APIError", data: null } : error} />
        </LanguageProvider>
      </PlatformProvider>
    ),
    container,
  )
  return () => {
    dispose()
    container.remove()
  }
}

export async function settings() {
  const { SettingsProvider, useSettings } = await import("../../../src/context/settings")
  const { PlatformProvider } = await import("../../../src/context/platform")
  const container = document.createElement("div")
  document.body.appendChild(container)
  let api: ReturnType<typeof useSettings> | undefined
  function Controls() {
    const settings = useSettings()
    api = settings
    return (
      <>
        <output data-settings-ready>{String(settings.ready())}</output>
        <output data-shortcut>{settings.keybinds.get("terminal.toggle") ?? "default"}</output>
      </>
    )
  }
  const dispose = render(
    () => (
      <PlatformProvider
        value={{
          platform: "web",
          openLink() {},
          async restart() {
            throw new Error("Unexpected fixture restart")
          },
          back() {},
          forward() {},
          async notify() {},
        }}
      >
        <SettingsProvider>
          <Controls />
        </SettingsProvider>
      </PlatformProvider>
    ),
    container,
  )
  if (!api) throw new Error("Settings provider did not mount")
  return {
    api,
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export async function sound(id: string) {
  const { soundSrc } = await import("../../../src/utils/sound")
  return soundSrc(id)
}

export function choices(kind: "radio" | "radio-default" | "select" | "select-v2", initial: number | boolean | string) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const [state, setState] = createStore({ current: initial })
  const highlighted: (number | boolean | string)[] = []
  const cleaned: (number | boolean | string)[] = []
  const options = [1, 0, false, ""]
  const label = (value: number | boolean | string) => `Choice ${JSON.stringify(value)}`
  const value = (value: number | boolean | string) => `option-${JSON.stringify(value)}`
  const onHighlight = (value: number | boolean | string | undefined) => {
    if (value === undefined) return
    highlighted.push(value)
    return () => {
      cleaned.push(value)
    }
  }
  const dispose = render(() => {
    if (kind === "radio") return <RadioGroup options={options} current={state.current} label={label} value={value} />
    if (kind === "radio-default")
      return <RadioGroup options={options} defaultValue={initial} label={label} value={value} />
    if (kind === "select")
      return (
        <Select
          options={options}
          current={state.current}
          label={label}
          value={value}
          onHighlight={onHighlight}
          placeholder="Choose"
        />
      )
    return (
      <SelectV2
        options={options}
        current={state.current}
        label={label}
        value={value}
        onHighlight={onHighlight}
        placeholder="Choose"
      />
    )
  }, container)
  return {
    setState,
    highlighted,
    cleaned,
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export function textField(multiline: boolean) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(
    () => <TextField defaultValue="before" label="Copy field" copyable multiline={multiline} />,
    container,
  )
  return {
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export function controls(bound = true, cancel = false) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const calls: string[] = []
  const [state, setState] = createStore({ cancel })
  const record = (name: string) => {
    calls.push(name)
  }
  const key = (_name: string, event: KeyboardEvent) => {
    if (state.cancel) event.preventDefault()
  }
  const select = (name: string, event: MouseEvent) => {
    record(name)
    if (state.cancel) event.preventDefault()
  }
  const dispose = render(
    () => (
      <>
        <ScrollView
          onScroll={bound ? [record, "scroll"] : () => record("scroll")}
          onKeyDown={bound ? [record, "scroll-key"] : () => record("scroll-key")}
        >
          <div>Content</div>
        </ScrollView>
        <SegmentedControlV2>
          <SegmentedControlItemV2
            value="item"
            onClick={bound ? [select, "segment"] : (event) => select("segment", event)}
            onKeyDown={bound ? [record, "segment-key"] : () => record("segment-key")}
          >
            Segment
          </SegmentedControlItemV2>
        </SegmentedControlV2>
        <div onClick={() => record("parent-click")} onKeyDown={() => record("parent-key")}>
          <TabsV2.CloseButton
            onClick={bound ? [record, "close"] : () => record("close")}
            onKeyDown={bound ? [key, "close-key"] : (event) => key("close-key", event)}
          />
        </div>
      </>
    ),
    container,
  )
  return {
    calls,
    setState,
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export async function icon() {
  const { Icon } = await import("@opencode-ai/ui/v2/icon")
  const container = document.createElement("div")
  container.dataset.fixture = "icon"
  document.body.appendChild(container)
  const [state, setState] = createStore<{ name: string; size: "small" | "normal" | "large" }>({
    name: "plus",
    size: "small",
  })
  const dispose = render(() => <Icon name={state.name} size={state.size} />, container)
  return {
    setState,
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export function resize() {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const calls: number[] = []
  const dispose = render(
    () => (
      <ResizeHandle
        direction="horizontal"
        size={200}
        min={100}
        max={300}
        onResize={(size) => calls.push(size)}
        style={{ width: "20px", height: "20px" }}
      />
    ),
    container,
  )
  return {
    calls,
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export async function avatar(kind: "legacy" | "user" | "project" = "legacy") {
  const { Avatar } = await (kind === "legacy"
    ? import("@opencode-ai/ui/avatar")
    : import("@opencode-ai/ui/v2/avatar-v2"))
  const container = document.createElement("div")
  document.body.appendChild(container)
  const [state, setState] = createStore<{ src: string | undefined }>({ src: undefined })
  const dispose = render(
    () => (
      <Dynamic
        component={kind === "project" ? ProjectAvatar : Avatar}
        src={state.src}
        fallback="Alice"
        background="red"
      />
    ),
    container,
  )
  return {
    setState,
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export function typewriter() {
  const container = document.createElement("div")
  container.dataset.fixture = "typewriter"
  document.body.appendChild(container)
  const [state, setState] = createStore({ text: "hello" })
  const dispose = render(() => <Typewriter text={state.text} />, container)
  return {
    setState,
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export function fileIcon(path: string, type: "file" | "directory", expanded: boolean) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(() => <FileIcon node={{ path, type }} expanded={expanded} />, container)
  return () => {
    dispose()
    container.remove()
  }
}

export function list() {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const filters: string[] = []
  const selections: { value: string | undefined; index: number }[] = []
  const dispose = render(
    () => (
      <List
        items={["alpha", "beta"]}
        key={(item) => item}
        search
        onFilter={(value) => filters.push(value)}
        onSelect={(value, index) => selections.push({ value, index })}
      >
        {(item) => item}
      </List>
    ),
    container,
  )
  return {
    filters,
    selections,
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export function fileFind(text: string) {
  const wrapper = document.createElement("div")
  const shadow = wrapper.attachShadow({ mode: "open" })
  const content = document.createElement("div")
  content.dataset.content = ""
  const line = document.createElement("div")
  line.dataset.line = ""
  line.textContent = text
  content.appendChild(line)
  shadow.appendChild(content)
  document.body.appendChild(wrapper)
  const state = createRoot((dispose) => ({
    dispose,
    find: createFileFind({ wrapper: () => wrapper, overlay: () => undefined, getRoot: () => shadow }),
  }))
  state.find.focus()
  return {
    ...state.find,
    dispose() {
      state.find.close()
      state.dispose()
      wrapper.remove()
    },
  }
}

export function markdown(text: string, streaming = true) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const [state, setState] = createStore({ text, streaming })
  const dispose = render(
    () => (
      <MarkedProvider>
        <Markdown text={state.text} streaming={state.streaming} cacheKey="browser-regression" />
      </MarkedProvider>
    ),
    container,
  )
  return {
    setState,
    dispose() {
      dispose()
      container.remove()
    },
  }
}

export function toolError(tool: string) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(() => <ToolErrorCard tool={tool} error="Example failure" defaultOpen />, container)
  return () => {
    dispose()
    container.remove()
  }
}

export function review(firstFile = "file-0.txt", lines = 1) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const diffs = Array.from({ length: 8 }, (_, index) => ({
    file: index === 0 ? firstFile : `file-${index}.txt`,
    additions: lines,
    deletions: 1,
    before: "before\n",
    after: "after\n".repeat(lines),
  }))
  const [state, setState] = createStore({ focusedFile: "" })
  const dispose = render(
    () => (
      <FileComponentProvider component={File}>
        <SessionReview diffs={diffs} open={diffs.map((diff) => diff.file)} focusedFile={state.focusedFile} />
      </FileComponentProvider>
    ),
    container,
  )
  return {
    setState,
    dispose() {
      dispose()
      container.remove()
    },
  }
}
