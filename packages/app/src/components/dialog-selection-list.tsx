import { ScrollView } from "@stodex-ai/ui/scroll-view"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { TextInputV2 } from "@stodex-ai/ui/v2/text-input-v2"
import { createEffect, createMemo, createUniqueId, For, Show, untrack, type Accessor, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import "./dialog-command-palette-v2.css"
import "./dialog-selection-list.css"

export type DialogSelectionListRef = { onKeyDown: (event: KeyboardEvent) => void }

export function DialogSelectionList<T>(props: {
  items: T[] | Accessor<T[]>
  key: (item: T) => string | number | undefined
  children: (item: T) => JSX.Element
  onSelect: (item: T, index: number) => void
  current?: T
  search?: { placeholder: string; autofocus?: boolean }
  filterKeys?: (keyof T)[]
  emptyMessage?: JSX.Element
  loadingMessage?: JSX.Element
  loading?: boolean
  groupBy?: (item: T) => string
  sortBy?: (a: T, b: T) => number
  sortGroupsBy?: (a: { category: string }, b: { category: string }) => number
  itemWrapper?: (item: T, node: JSX.Element) => JSX.Element
  class?: string
  ref?: (ref: DialogSelectionListRef) => void
}) {
  const id = createUniqueId()
  const [state, setState] = createStore({ query: "", active: 0 })
  const items = createMemo(() => {
    const source = typeof props.items === "function" ? props.items() : props.items
    const query = state.query.trim().toLocaleLowerCase()
    const filtered = source.filter((item) => !query || (props.filterKeys ?? []).some((key) => String(item[key] ?? "").toLocaleLowerCase().includes(query)))
    return props.sortBy ? filtered.slice().sort(props.sortBy) : filtered
  })
  const groups = createMemo(() => {
    const grouped = new Map<string, T[]>()
    items().forEach((item) => {
      const category = props.groupBy?.(item) ?? ""
      grouped.set(category, [...(grouped.get(category) ?? []), item])
    })
    const result = Array.from(grouped, ([category, items]) => ({ category, items }))
    return props.sortGroupsBy ? result.sort(props.sortGroupsBy) : result
  })
  const visible = createMemo(() => groups().flatMap((group) => group.items))
  const active = () => visible()[state.active]
  let viewport: HTMLDivElement | undefined
  createEffect(() => {
    const entries = visible()
    const selected = props.current === undefined ? -1 : entries.findIndex((item) => props.key(item) === props.key(props.current!))
    setState("active", selected >= 0 ? selected : Math.min(untrack(() => state.active), Math.max(entries.length - 1, 0)))
  })
  const select = (item: T) => {
    const source = typeof props.items === "function" ? props.items() : props.items
    const index = source.indexOf(item)
    props.onSelect(item, index >= 0 ? index : source.findIndex((entry) => props.key(entry) === props.key(item)))
  }
  const setQuery = (query: string) => {
    setState({ query, active: 0 })
    if (viewport) viewport.scrollTop = 0
  }
  const onKeyDown = (event: KeyboardEvent, focused = state.active) => {
    if (event.defaultPrevented || event.isComposing || !visible().length) return
    if (event.target instanceof HTMLElement && event.target.closest("button, textarea, [role=switch]")) return
    if (event.key === "Enter") {
      event.preventDefault()
      select(visible()[focused])
      return
    }
    const index = event.key === "ArrowDown" ? (focused + 1) % visible().length
      : event.key === "ArrowUp" ? (focused - 1 + visible().length) % visible().length
      : event.key === "Home" ? 0 : event.key === "End" ? visible().length - 1 : undefined
    if (index === undefined) return
    // Home/End remain normal caret controls inside a search field.
    if (event.target instanceof HTMLInputElement && ["Home", "End"].includes(event.key)) return
    event.preventDefault()
    setState("active", index)
    const row = viewport?.querySelector<HTMLElement>("[data-active]")
    if (!props.search && event.target instanceof HTMLElement && event.target.closest('[role="option"]')) row?.focus({ preventScroll: true })
    row?.scrollIntoView?.({ block: "nearest" })
  }
  props.ref?.({ onKeyDown })

  return (
    <div class={`dialog-selection-list ${props.class ?? ""}`} data-component="dialog-selection-list" onKeyDown={onKeyDown}>
      <Show when={props.search}>
        {(search) => <div class="command-palette-v2-search">
          <TextInputV2 value={state.query} autofocus={search().autofocus} autocomplete="off" spellcheck={false}
            role="combobox" aria-expanded="true" aria-controls={`${id}-list`} aria-activedescendant={active() ? `${id}-item-${state.active}` : undefined}
            aria-label={search().placeholder} placeholder={search().placeholder} appearance="large"
            leadingIcon={<Icon name="magnifying-glass" />} showClearButton={!!state.query}
            onClearClick={() => setQuery("")}
            onInput={(event) => setQuery(event.currentTarget.value)} />
        </div>}
      </Show>
      <ScrollView class="command-palette-v2-scroll" viewportRef={(element) => (viewport = element)}>
        <div id={`${id}-list`} class="command-palette-v2-results" role="listbox">
          <Show when={visible().length} fallback={<div class="command-palette-v2-state">{props.loading ? props.loadingMessage : props.emptyMessage}</div>}>
            <For each={groups()}>{(group) => <div class="command-palette-v2-group" role="group" aria-label={group.category || undefined}>
              <Show when={group.category}><div class="command-palette-v2-group-title">{group.category}</div></Show>
              <For each={group.items}>{(item) => {
                const index = () => visible().indexOf(item)
                const row = <div id={`${id}-item-${index()}`} role="option"
                  tabindex={!props.search && state.active === index() ? 0 : -1}
                  class="command-palette-v2-row" data-active={state.active === index() ? "" : undefined}
                  aria-selected={props.current !== undefined ? props.key(props.current) === props.key(item) : state.active === index()}
                  onFocus={() => setState("active", index())}
                  onKeyDown={(event) => {
                    // Pointer hover can change the highlight without moving keyboard focus.
                    onKeyDown(event, index())
                    // The scroll container must not consume list-navigation keys first.
                    if (event.defaultPrevented) event.stopPropagation()
                  }}
                  onMouseMove={(event) => { if (event.movementX || event.movementY) setState("active", index()) }}
                  onClick={() => select(item)}>
                  {props.children(item)}
                </div>
                return props.itemWrapper ? props.itemWrapper(item, row) : row
              }}</For>
            </div>}</For>
          </Show>
        </div>
      </ScrollView>
    </div>
  )
}
