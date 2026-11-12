import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import type { UserMessage } from "@stodex-ai/sdk/v2"
import { useLanguage } from "@/context/language"
import { Lexer, Parser } from "marked"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { Persist, persisted } from "@/utils/persist"
import "./web-prompt-rail.css"

export function WebPromptRail(props: {
  session: string
  messages: UserMessage[]
  current?: string
  active: string[]
  label: (id: string) => string
  excerpt: (id: string) => string
  more: boolean
  loadEarlier: () => Promise<void>
  select: (message: UserMessage) => void
}) {
  const language = useLanguage()
  const sdk = useSDK()
  const server = useServerSDK()
  const [marks, setMarks] = persisted(
    Persist.serverSession(server().scope, sdk().directory, props.session, "prompt-bookmarks"),
    createStore({ ids: [] as string[] }),
  )
  const [top, setTop] = createSignal(0)
  const [height, setHeight] = createSignal(640)
  const [preview, setPreview] = createSignal<UserMessage>()
  const [cardTop, setCardTop] = createSignal(0)
  const excerpt = createMemo(() => {
    const message = preview()
    if (!message) return ""
    const template = document.createElement("template")
    template.innerHTML = Parser.parse(Lexer.lex(props.excerpt(message.id)))
    // Extract text in an inert fragment. Reply widgets and their SVG controls
    // belong to the transcript and have no place in a three-line excerpt.
    template.content.querySelectorAll("svg, script, style, button, iframe, video, audio, canvas, img, object").forEach(node => node.remove())
    template.content.querySelectorAll("p, div, br, li, pre, td, th, h1, h2, h3, h4, h5, h6").forEach(node => node.append(" "))
    return template.content.textContent?.replace(/\s+/g, " ").trim()
  })
  const previewId = createUniqueId()
  const active = createMemo(() => new Set(props.active))
  const marked = createMemo(() => new Set(marks.ids))
  const start = createMemo(() => Math.max(0, Math.floor(top() / 10) - 4))
  const end = createMemo(() => Math.ceil((top() + height()) / 10) + 4)
  const visible = createMemo(() => props.messages.slice(start(), end()))
  const positions = createMemo(() => new Map(props.messages.map((message, i) => [message.id, i])))
  let list!: HTMLDivElement
  let host!: HTMLDivElement
  let card: HTMLDivElement | undefined
  let leave: ReturnType<typeof setTimeout> | undefined
  let drag: number | undefined
  let lastDrag: string | undefined
  let moved = false
  let loading = false
  const earlier = async () => {
    if (loading || !props.more) return
    const first = props.messages[0]?.id
    loading = true
    try {
      await props.loadEarlier()
      if (!first || !list.isConnected) return
      const added = positions().get(first)
      if (added) {
        list.scrollTop += added * 10
        setTop(list.scrollTop)
      }
    } finally {
      loading = false
    }
  }
  const hold = () => clearTimeout(leave)
  const close = () => {
    hold()
    leave = setTimeout(() => setPreview(undefined), 120)
  }
  const inspect = (button: HTMLElement, message: UserMessage) => {
    hold()
    setCardTop(button.getBoundingClientRect().top + 5 - host.getBoundingClientRect().top)
    setPreview(message)
  }
  const reveal = (index: number) => {
    const offset = untrack(top)
    const size = untrack(height)
    if (!size) return
    const next = index * 10 < offset ? index * 10 : Math.max(offset, (index + 1) * 10 - size)
    if (next === offset) return
    list.scrollTop = next
    setTop(next)
  }
  createEffect(() => {
    const index = positions().get(props.current ?? "")
    height()
    if (list && index !== undefined && !untrack(preview) && drag === undefined) reveal(index)
  })
  createEffect(() => {
    const observer = new ResizeObserver(() => setHeight(list.clientHeight))
    observer.observe(list)
    onCleanup(() => observer.disconnect())
  })
  onCleanup(hold)
  return (
    <div ref={host} class="web-prompt-rail-host">
      <nav
        class="web-prompt-rail"
        aria-label={language.t("session.promptRail.label")}
        onPointerEnter={hold}
        onPointerLeave={close}
      >
        <div
          class="web-prompt-ticks"
          ref={list}
          data-fade-start={top() > 1 || undefined}
          data-fade-end={top() + height() < props.messages.length * 10 - 1 || undefined}
          onWheel={(e) => {
            if (e.deltaY < 0 && list.scrollTop <= 1) void earlier()
          }}
          onScroll={() => {
            setTop(list.scrollTop)
            if (drag === undefined) setPreview(undefined)
          }}
          onPointerDown={(e) => {
            if (e.button !== 0) return
            drag = e.clientY
            moved = false
            lastDrag = undefined
          }}
          onPointerMove={(e) => {
            if (drag === undefined || !(e.buttons & 1) || (Math.abs(e.clientY - drag) < 3 && !moved)) return
            moved = true
            list.setPointerCapture(e.pointerId)
            const index = Math.floor((e.clientY - list.getBoundingClientRect().top + list.scrollTop) / 10)
            const message = props.messages[Math.max(0, Math.min(props.messages.length - 1, index))]
            if (!message || lastDrag === message.id) return
            lastDrag = message.id
            reveal(positions().get(message.id)!)
            const button = list.querySelector<HTMLElement>(`[data-prompt-id="${CSS.escape(message.id)}"]`)
            if (button) inspect(button, message)
            props.select(message)
          }}
          onPointerUp={() => {
            drag = undefined
          }}
          onPointerCancel={() => {
            drag = undefined
            close()
          }}
        >
          <div style={{ height: `${props.messages.length * 10}px`, position: "relative" }}>
            <div style={{ transform: `translateY(${start() * 10}px)` }}>
              <For each={visible()}>
                {(message) => (
                  <button
                    type="button"
                    data-prompt-id={message.id}
                    aria-label={language.t("session.promptRail.jump", {
                      number: (positions().get(message.id) ?? 0) + 1,
                    })}
                    aria-current={active().has(message.id) ? "true" : undefined}
                    aria-describedby={preview()?.id === message.id ? previewId : undefined}
                    data-preview={preview()?.id === message.id || undefined}
                    data-bookmark={marked().has(message.id) || undefined}
                    onPointerEnter={(e) => {
                      if (drag === undefined) inspect(e.currentTarget, message)
                    }}
                    onFocus={(e) => inspect(e.currentTarget, message)}
                    onBlur={(e) => {
                      if (!card?.contains(e.relatedTarget as Node)) close()
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setPreview(undefined)
                        return
                      }
                      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return
                      e.preventDefault()
                      if (e.key === "ArrowUp" && message === props.messages[0] && props.more) {
                        void earlier().then(() => {
                          const previous = props.messages[(positions().get(message.id) ?? 0) - 1]
                          if (!previous || !list.isConnected) return
                          reveal(positions().get(previous.id)!)
                          list.querySelector<HTMLElement>(`[data-prompt-id="${CSS.escape(previous.id)}"]`)?.focus()
                        })
                        return
                      }
                      const index = Math.max(
                        0,
                        Math.min(
                          props.messages.length - 1,
                          (positions().get(message.id) ?? 0) + (e.key === "ArrowUp" ? -1 : 1),
                        ),
                      )
                      reveal(index)
                      list
                        .querySelector<HTMLElement>(`[data-prompt-id="${CSS.escape(props.messages[index].id)}"]`)
                        ?.focus()
                    }}
                    onClick={() => {
                      if (!moved) props.select(message)
                      moved = false
                    }}
                  >
                    <span aria-hidden="true">
                      <i />
                    </span>
                  </button>
                )}
              </For>
            </div>
          </div>
        </div>
      </nav>
      <Show when={preview()}>
        {(message) => (
          <div
            ref={card}
            id={previewId}
            class="web-prompt-preview"
            role="group"
            style={{ top: `clamp(58px, ${cardTop()}px, calc(100% - 58px))` }}
            onPointerEnter={hold}
            onPointerLeave={close}
            onFocusIn={hold}
            onFocusOut={close}
            onKeyDown={(e) => {
              if (e.key === "Escape") setPreview(undefined)
            }}
          >
            <div class="web-prompt-preview-heading">
              <strong>{props.label(message().id)}</strong>
              <button
                type="button"
                aria-label={language.t(
                  marked().has(message().id) ? "session.promptRail.unmark" : "session.promptRail.mark",
                )}
                aria-pressed={marked().has(message().id)}
                onClick={() =>
                  setMarks("ids", (ids) =>
                    ids.includes(message().id) ? ids.filter((id) => id !== message().id) : [...ids, message().id],
                  )
                }
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4.5 2.5h7a1 1 0 0 1 1 1v10l-4.5-3-4.5 3v-10a1 1 0 0 1 1-1Z" />
                </svg>
              </button>
            </div>
            <Show when={excerpt()}>{(text) => <div class="web-prompt-excerpt">{text()}</div>}</Show>
          </div>
        )}
      </Show>
    </div>
  )
}
