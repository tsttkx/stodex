import { For, Show, onCleanup, onMount, type ComponentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@stodex-ai/ui/icon"
import { useLanguage } from "@/context/language"
import { WorkbenchIcon } from "./icon"
import { useWorkbenchText } from "./copy"
import { libraryInlineMenuStyle, type LibraryInlineMenuPosition } from "./library-inline-menu"
import "./library-slash-menu.css"

type CommandLabel = Parameters<ReturnType<typeof useWorkbenchText>>[0] | readonly [english: string, chinese: string]

const groups = [
  {
    label: ["Generate", "生成"],
    commands: [
      { id: "generate", label: "libraryGenerate", icon: "prompt", hint: ["Describe what you want to write", "描述你想写的内容"] },
      { id: "visualization", label: ["Create visualization", "创建可视化"], icon: "dot-grid", hint: ["Describe the visualization you want", "描述你想创建的可视化"] },
    ],
  },
  {
    label: ["Create", "创建"],
    commands: [
      { id: "page", label: ["Page", "页面"], icon: "plus-small", hint: ["Create a subpage here", "在当前页面下新建子页面"] },
    ],
  },
  {
    label: ["Media", "媒体"],
    commands: [
      { id: "image", label: ["Image", "图像"], icon: "photo", hint: ["Upload an image", "上传图像"] },
      { id: "video", label: ["Video", "视频"], glyph: "video", hint: ["Upload a video", "上传视频"] },
      { id: "audio", label: ["Audio", "音频"], icon: "status", hint: ["Upload audio", "上传音频"] },
      { id: "file", label: ["File", "文件"], icon: "open-file", hint: ["Attach a file", "上传文件"] },
    ],
  },
  {
    label: ["Basic", "基础"],
    commands: [
      { id: "instructions", label: ["Assistant instructions", "助手说明"], icon: "brain" },
      { id: "h1", label: ["Heading 1", "标题 1"], glyph: "H1", notation: "#" },
      { id: "h2", label: "libraryBlockHeading2", glyph: "H2", notation: "##" },
      { id: "h3", label: "libraryBlockHeading3", glyph: "H3", notation: "###" },
      { id: "bulletList", label: ["Bulleted list", "无序列表"], icon: "bullet-list", notation: "-" },
      { id: "orderedList", label: ["Numbered list", "有序列表"], glyph: "1.", notation: "1." },
      { id: "taskList", label: ["Task list", "任务清单"], icon: "checklist", notation: "[ ]" },
      { id: "quote", label: "libraryQuote", icon: "speech-bubble", notation: ">" },
      { id: "code", label: "libraryCode", icon: "code" },
      { id: "divider", label: "libraryDivider", icon: "dash" },
      { id: "highlight", label: "libraryHighlight", icon: "edit" },
      { id: "reusablePrompt", label: "libraryReusablePrompt", icon: "prompt" },
      { id: "task", label: "libraryTaskBlock", icon: "task" },
      { id: "linkPage", label: "libraryLinkPage", icon: "link" },
      { id: "linkFile", label: "libraryLinkFile", icon: "link" },
      { id: "linkChat", label: "libraryLinkChat", icon: "link" },
    ],
  },
] as const satisfies readonly {
  label: CommandLabel
  commands: readonly ({
    id: string
    label: CommandLabel
    hint?: CommandLabel
    notation?: string
  } & ({ icon: ComponentProps<typeof Icon>["name"] } | { glyph: string }))[]
}[]

type Command = (typeof groups)[number]["commands"][number]
export type LibrarySlashCommand = Command["id"]
const commands = groups.flatMap<Command>((group) => group.commands)

export function LibrarySlashMenu(props: {
  position?: LibraryInlineMenuPosition
  onSelect: (command: LibrarySlashCommand) => void
  onClose: () => void
  bind: (navigate: ((key: string) => boolean) | undefined) => void
}) {
  const language = useLanguage()
  const t = useWorkbenchText()
  const [state, set] = createStore<{ active: LibrarySlashCommand }>({ active: commands[0].id })
  const label = (value: CommandLabel) => typeof value === "string" ? t(value) : value[language.locale().startsWith("zh") ? 1 : 0]
  const rows = new Map<LibrarySlashCommand, HTMLButtonElement>()
  let scroll: HTMLDivElement | undefined

  const navigate = (key: string) => {
    if (key === "Escape") {
      props.onClose()
      return true
    }
    if (key === "Enter") {
      props.onSelect(state.active)
      return true
    }
    if (key !== "ArrowDown" && key !== "ArrowUp") return false
    const index = commands.findIndex((item) => item.id === state.active)
    const next = commands[(index + (key === "ArrowDown" ? 1 : -1) + commands.length) % commands.length].id
    set("active", next)
    const row = rows.get(next)
    if (row && scroll) {
      const boundary = scroll.getBoundingClientRect()
      const rect = row.getBoundingClientRect()
      if (rect.top < boundary.top) scroll.scrollTop += rect.top - boundary.top
      if (rect.bottom > boundary.bottom) scroll.scrollTop += rect.bottom - boundary.bottom
    }
    return true
  }

  onMount(() => props.bind(navigate))
  onCleanup(() => props.bind(undefined))

  return (
    <div class="wb-page-slash-menu" role="menu" aria-label={t("libraryInsert")}
      data-side={props.position?.above ? "above" : "below"} style={libraryInlineMenuStyle(props.position)}
      onPointerDown={(event) => { if (event.target instanceof Element && event.target.closest("button")) event.preventDefault() }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || !navigate(event.key)) return
        event.preventDefault()
        event.stopPropagation()
      }}>
      <div class="wb-page-slash-scroll" ref={(element) => { scroll = element }}>
        <For each={groups}>{(group) => (
          <div class="wb-page-slash-group" role="group" aria-label={label(group.label)}>
            <div class="wb-page-slash-label" aria-hidden="true">{label(group.label)}</div>
            <For each={group.commands as readonly Command[]}>{(command) => (
              <button type="button" role="menuitem" tabIndex={-1} class="wb-page-slash-option"
                ref={(element) => rows.set(command.id, element)}
                aria-label={label(command.label)}
                data-active={state.active === command.id ? "" : undefined}
                aria-current={state.active === command.id ? "true" : undefined}
                onPointerMove={() => set("active", command.id)}
                onClick={() => props.onSelect(command.id)}>
                <span class="wb-page-slash-icon" aria-hidden="true">
                  <Show when={"icon" in command ? command.icon : undefined} fallback={command.id === "video" ? <WorkbenchIcon name="video" size={16} /> : "glyph" in command ? command.glyph : ""}>
                    {(icon) => <Icon name={icon()} size="small" />}
                  </Show>
                </span>
                <span class="wb-page-slash-text">
                  <span>{label(command.label)}</span>
                  <Show when={"hint" in command ? command.hint : undefined}>{(hint) => (
                    <span class="wb-page-slash-hint">{label(hint())}</span>
                  )}</Show>
                </span>
                <Show when={"notation" in command ? command.notation : undefined}>{(notation) => (
                  <kbd class="wb-page-slash-notation" aria-hidden="true">{notation()}</kbd>
                )}</Show>
              </button>
            )}</For>
          </div>
        )}</For>
      </div>
    </div>
  )
}
