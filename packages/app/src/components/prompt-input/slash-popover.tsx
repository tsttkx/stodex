import { Component, createEffect, For, Match, onCleanup, Show, Switch } from "solid-js"
import { FileIcon } from "@stodex-ai/ui/file-icon"
import { Icon } from "@stodex-ai/ui/icon"
import { Tag } from "@stodex-ai/ui/v2/badge-v2"
import { KeybindV2 } from "@stodex-ai/ui/v2/keybind-v2"
import { getDirectory, getFilename } from "@stodex-ai/core/util/path"
import "./mention-popover.css"
import "../web-loading-ring.css"

export type AtOption = { type: "file"; path: string; display: string; recent?: boolean }

export interface SlashCommand {
  id: string
  trigger: string
  aliases?: string
  title: string
  description?: string
  keybind?: string
  type: "builtin" | "custom"
  source?: "command" | "mcp" | "skill" | "workflow"
}

type PromptPopoverProps = {
  popover: "at" | "slash" | null
  setSlashPopoverRef: (el: HTMLDivElement) => void
  atLoading: boolean
  atError?: string
  atFlat: AtOption[]
  atActive?: string
  atKey: (item: AtOption) => string
  setAtActive: (id: string) => void
  onAtSelect: (item: AtOption) => void
  slashFlat: SlashCommand[]
  slashActive?: string
  setSlashActive: (id: string) => void
  onSlashSelect: (item: SlashCommand) => void
  slashMenu: boolean
  slashMenuQuery: string
  onSlashMenuInput: (value: string) => void
  onSlashMenuKeyDown: (event: KeyboardEvent) => void
  commandKeybind: (id: string) => string | undefined
  commandKeybindParts: (id: string) => string[]
  newLayoutDesigns: boolean
  t: (key: string) => string
}

export const PromptPopover: Component<PromptPopoverProps> = (props) => {
  let results: HTMLDivElement | undefined
  createEffect(() => {
    props.atActive
    if (props.popover !== "at" || props.atLoading) return
    const frame = requestAnimationFrame(() => {
      const option = results?.querySelector<HTMLElement>("[data-active]")
      if (!option || !results) return
      const bounds = results.getBoundingClientRect()
      const row = option.getBoundingClientRect()
      if (row.top < bounds.top) results.scrollTop -= bounds.top - row.top
      if (row.bottom > bounds.bottom) results.scrollTop += row.bottom - bounds.bottom
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })
  return (
    <Show when={props.popover}>
      <div
        ref={(el) => {
          if (props.popover === "slash") props.setSlashPopoverRef(el)
        }}
        class="absolute inset-x-0 -top-2 -translate-y-full origin-bottom-left max-h-80 min-h-10
                 overflow-auto no-scrollbar flex flex-col p-2"
        classList={{
          "prompt-mention-popover": props.popover === "at",
          "z-[70] rounded-[10px] bg-v2-background-bg-base shadow-[var(--v2-elevation-raised)]": props.newLayoutDesigns,
          "rounded-[12px] bg-surface-raised-stronger-non-alpha shadow-[var(--shadow-lg-border-base)]":
            !props.newLayoutDesigns,
        }}
        onMouseDown={(e) => e.preventDefault()}
      >
        <Switch>
          <Match when={props.popover === "at"}>
            <div class="prompt-mention-heading">
              <span>{props.t("prompt.mention.title")}</span>
              <kbd>Esc</kbd>
            </div>
            <div ref={results} class="prompt-mention-results" aria-busy={props.atLoading}>
              <Show when={!props.atLoading} fallback={
                <div class="prompt-mention-state" role="status">
                  <span class="web-loading-ring" aria-hidden="true" />
                  {props.t("common.loading")}
                </div>
              }>
                <Show when={!props.atError} fallback={<div class="prompt-mention-state" role="alert">{props.atError}</div>}>
                  <Show when={props.atFlat.length} fallback={
                    <div class="prompt-mention-state">{props.t("prompt.popover.emptyResults")}</div>
                  }>
                    <For each={props.atFlat}>
                      {item => {
                        const isDirectory = item.path.endsWith("/")
                        const name = getFilename(isDirectory ? item.path.slice(0, -1) : item.path)
                        const parent = getDirectory(isDirectory ? item.path.slice(0, -1) : item.path)
                        return (
                          <button type="button" class="prompt-mention-option"
                            data-at-path={item.path} data-active={props.atActive === props.atKey(item) || undefined}
                            aria-label={isDirectory ? item.path : `${getDirectory(item.path)} ${name}`}
                            onClick={() => props.onAtSelect(item)}
                            onPointerMove={() => props.setAtActive(props.atKey(item))}>
                            <span class="prompt-mention-icon">
                              <FileIcon node={{ path: item.path, type: isDirectory ? "directory" : "file" }} />
                            </span>
                            <span class="prompt-mention-copy">
                              <span class="prompt-mention-name">{name}{isDirectory ? "/" : ""}</span>
                              <Show when={parent && parent !== "/" && parent !== "."}>
                                <span class="prompt-mention-parent">{parent}</span>
                              </Show>
                            </span>
                            <span class="prompt-mention-type">{props.t(isDirectory ? "prompt.mention.folder" : "prompt.mention.file")}</span>
                            <svg class="prompt-mention-enter" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">
                              <path d="M12 3v5a1 1 0 0 1-1 1H3m3-3L3 9l3 3" />
                            </svg>
                          </button>
                        )
                      }}
                    </For>
                  </Show>
                </Show>
              </Show>
            </div>
            <div class="prompt-mention-footer">
              <span><kbd>↑</kbd><kbd>↓</kbd> {props.t("prompt.mention.navigate")}</span>
              <span><kbd>↵</kbd> {props.t("prompt.mention.insert")}</span>
            </div>
          </Match>
          <Match when={props.popover === "slash"}>
            <Show when={props.slashMenu}>
              <div class="px-2 py-1">
                <input
                  ref={(el) => requestAnimationFrame(() => el.focus())}
                  value={props.slashMenuQuery}
                  onInput={(event) => props.onSlashMenuInput(event.currentTarget.value)}
                  onKeyDown={props.onSlashMenuKeyDown}
                  onMouseDown={(event) => event.stopPropagation()}
                  aria-label={props.t("prompt.menu.commands")}
                  placeholder="/"
                  class="w-full bg-transparent outline-none text-[13px] leading-5 text-v2-text-text-base placeholder:text-v2-text-text-faint"
                />
              </div>
            </Show>
            <Show
              when={props.slashFlat.length > 0}
              fallback={
                <div
                  class="px-2 py-1"
                  classList={{
                    "text-v2-text-text-muted": props.newLayoutDesigns,
                    "text-text-weak": !props.newLayoutDesigns,
                  }}
                >
                  {props.t("prompt.popover.emptyCommands")}
                </div>
              }
            >
              <For each={props.slashFlat}>
                {(cmd) => {
                  const keybind = () => props.commandKeybind(cmd.id)
                  const keybindParts = () => props.commandKeybindParts(cmd.id)
                  return (
                    <button
                      data-slash-id={cmd.id}
                      classList={{
                        "w-full flex items-center justify-between gap-4 px-2 py-1": true,
                        "rounded-[4px] scroll-my-2": props.newLayoutDesigns,
                        "rounded-md": !props.newLayoutDesigns,
                        "bg-v2-overlay-simple-overlay-hover": props.newLayoutDesigns && props.slashActive === cmd.id,
                        "bg-surface-raised-base-hover": !props.newLayoutDesigns && props.slashActive === cmd.id,
                      }}
                      onClick={() => props.onSlashSelect(cmd)}
                      onPointerMove={() => props.setSlashActive(cmd.id)}
                    >
                      <div class="flex items-center gap-2 min-w-0">
                        <span
                          class="whitespace-nowrap"
                          classList={{
                            "text-[13px] leading-[calc(var(--font-size-base)*1.8)] tracking-[-0.04px] [font-weight:440]":
                              props.newLayoutDesigns,
                            "text-v2-text-text-base": props.newLayoutDesigns,
                            "text-14-regular": !props.newLayoutDesigns,
                            "text-text-strong": !props.newLayoutDesigns,
                          }}
                        >
                          /{cmd.trigger}
                        </span>
                        <Show when={cmd.description}>
                          <span
                            class="truncate"
                            classList={{
                              "text-[13px] leading-[calc(var(--font-size-base)*1.8)] tracking-[-0.04px] [font-weight:440]":
                                props.newLayoutDesigns,
                              "text-v2-text-text-muted": props.newLayoutDesigns,
                              "text-14-regular": !props.newLayoutDesigns,
                              "text-text-weak": !props.newLayoutDesigns,
                            }}
                          >
                            {cmd.description}
                          </span>
                        </Show>
                      </div>
                      <div class="flex items-center gap-2 shrink-0">
                        <Show when={cmd.type === "custom" && cmd.source !== "command"}>
                          <Show
                            when={props.newLayoutDesigns}
                            fallback={
                              <span class="text-11-regular px-1.5 py-0.5 rounded bg-surface-base text-text-subtle">
                                {cmd.source === "skill"
                                  ? props.t("prompt.slash.badge.skill")
                                  : cmd.source === "mcp"
                                    ? props.t("prompt.slash.badge.mcp")
                                    : props.t("prompt.slash.badge.custom")}
                              </span>
                            }
                          >
                            <Tag>
                              {cmd.source === "skill"
                                ? props.t("prompt.slash.badge.skill")
                                : cmd.source === "mcp"
                                  ? props.t("prompt.slash.badge.mcp")
                                  : props.t("prompt.slash.badge.custom")}
                            </Tag>
                          </Show>
                        </Show>
                        <Show when={props.newLayoutDesigns ? keybindParts().length > 0 : keybind()}>
                          <Show
                            when={props.newLayoutDesigns}
                            fallback={<span class="text-12-regular text-text-subtle">{keybind()}</span>}
                          >
                            <KeybindV2 keys={keybindParts()} variant="neutral" />
                          </Show>
                        </Show>
                      </div>
                    </button>
                  )
                }}
              </For>
            </Show>
          </Match>
        </Switch>
      </div>
    </Show>
  )
}
