import { createSignal, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { Icon } from "@stodex-ai/ui/icon"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useServerSDK } from "@/context/server-sdk"
import { isLibraryTableAnchor, libraryTableDeepLink } from "@/pages/layout/deep-links"
import { showToast } from "@/utils/toast"
import { writeWebClipboard } from "@/utils/web-copy"
import { useWorkbenchText } from "./copy"
import { WorkbenchIcon } from "./icon"
import { libraryTableOption, libraryTableSettings, setLibraryTableOption } from "./library-table"
import { WorkbenchSheet } from "./sheet"

export default function LibraryTableMenu(props: {
  table: HTMLTableElement
  x: number
  y: number
  open: boolean
  updatedAt?: number
  onOpenChange: (open: boolean) => void
  onChange: () => void
  onSave: () => Promise<Workbench.Item | undefined>
  onInsertBelow: () => void
  onDelete: () => void
  asMarkdown: () => string
}) {
  const t = useWorkbenchText()
  const platform = usePlatform()
  const serverSDK = useServerSDK()
  const canLink = () => {
    if (platform.platform !== "desktop") return true
    const server = serverSDK().server
    return server.type === "sidecar" && server.variant === "base"
  }
  const [state, set] = createStore({ commentOpen: false, comment: "", revision: 0, copyText: "" })
  const [openSetting, setOpenSetting] = createSignal<string>()
  const [keyboardSetting, setKeyboardSetting] = createSignal<string>()
  const copied = async (text: string) => {
    await (platform.writeClipboardText ? platform.writeClipboardText(text) : writeWebClipboard(text)).then(
      () => showToast({ title: t("libraryTableCopied") }),
      () => set("copyText", text),
    )
  }
  const copyLink = async () => {
    if (!canLink()) return
    const table = props.table
    const current = table.dataset.pageTableId
    const unique = current && isLibraryTableAnchor(current) &&
      table.closest(".wb-page-content")?.querySelectorAll(`table[data-page-table-id="${current}"]`).length === 1
    const anchor = unique && current ? current : crypto.randomUUID()
    const url = new URL(window.location.href)
    table.dataset.pageTableId = anchor
    props.onChange()
    const saved = await props.onSave()
    if (!saved) return
    if (platform.platform === "desktop") {
      await copied(libraryTableDeepLink({ item: saved.id, table: anchor }))
      return
    }
    url.searchParams.set("workbenchItem", saved.id)
    url.searchParams.set("workbenchTable", anchor)
    await copied(url.href)
  }
  return (
    <>
      <div class="wb-page-table-control" data-table-control="table" style={{ left: `${props.x}px`, top: `${props.y}px` }}>
        <MenuV2 modal={false} placement="left-start" gutter={5} open={props.open} onOpenChange={(open) => {
          if (!open) { setKeyboardSetting(undefined); setOpenSetting(undefined) }
          props.onOpenChange(open)
        }}>
          <MenuV2.Trigger aria-label={t("libraryTableActions")} title={t("libraryTableActions")} />
          <MenuV2.Portal>
            <MenuV2.Content ref={preserveInitialItemFocus} class="web-file-actions-menu wb-library-menu wb-table-block-menu" onPointerMove={(event) => {
              const item = event.target instanceof Element && event.target.closest<HTMLElement>('[role="menuitem"]')
              if (item && item.closest('[role="menu"]') === event.currentTarget && item.dataset.tableSetting !== keyboardSetting()) {
                setKeyboardSetting(undefined)
              }
            }}>
              <MenuV2.Item onSelect={() => set({ commentOpen: true, comment: props.table.dataset.pageTableComment ?? "" })}>
                <Icon name="comment" size="small" />{t("libraryTableCommentAction")}
              </MenuV2.Item>
              <MenuV2.Item onSelect={props.onInsertBelow}>
                <Icon name="plus-small" size="small" />{t("libraryTableInsertBelow")}
              </MenuV2.Item>
              <MenuV2.Item disabled={!canLink()} title={canLink() ? undefined : t("libraryTableLocalLink")}
                onSelect={() => void copyLink()}>
                <Icon name="link" size="small" />{t("libraryTableCopyLink")}
              </MenuV2.Item>
              <MenuV2.Item onSelect={() => void copied(props.asMarkdown())}>
                <Icon name="copy" size="small" />{t("libraryTableCopyMarkdown")}
              </MenuV2.Item>
              <MenuV2.Separator />
              <For each={libraryTableSettings}>{(setting) => {
                let options: HTMLElement | undefined
                const option = () => {
                  state.revision
                  return libraryTableOption(props.table, setting)
                }
                return (
                  <MenuV2.Sub open={props.open && openSetting() === setting.key} onOpenChange={(open) => {
                    if (open) setOpenSetting(setting.key)
                    if (!open && openSetting() === setting.key && keyboardSetting() !== setting.key) setOpenSetting(undefined)
                  }}>
                    <MenuV2.SubTrigger data-table-setting={setting.key} badge={t(option().label)} onKeyDown={(event) => {
                      if (["ArrowRight", "Enter", " "].includes(event.key)) setKeyboardSetting(setting.key)
                    }}>{t(setting.label)}</MenuV2.SubTrigger>
                    <MenuV2.Portal>
                      <MenuV2.SubContent ref={options} class="web-file-actions-menu wb-library-menu" onFocusOutside={(event) => {
                        // The root may finish focusing after ArrowRight opened the submenu.
                        // Keep keyboard navigation on the options the user just opened.
                        const target = event.target
                        if (!(target instanceof Element) || !target.closest(".wb-table-block-menu") || keyboardSetting() !== setting.key) return
                        queueMicrotask(() => {
                          if (document.activeElement === target && keyboardSetting() === setting.key && options?.isConnected) {
                            options.querySelector<HTMLElement>('[role="menuitemradio"]')?.focus({ preventScroll: true })
                          }
                        })
                      }} onKeyDown={(event) => {
                        if (event.key === "ArrowLeft" || event.key === "Escape") setKeyboardSetting(undefined)
                      }} onEscapeKeyDown={() => setKeyboardSetting(undefined)}>
                        <MenuV2.RadioGroup value={option().value}>
                          <For each={setting.options}>{(item) => <MenuV2.RadioItem value={item.value} closeOnSelect onSelect={() => {
                            setLibraryTableOption(props.table, setting, item.value)
                            set("revision", (revision) => revision + 1)
                            props.onChange()
                          }}>{t(item.label)}</MenuV2.RadioItem>}</For>
                        </MenuV2.RadioGroup>
                      </MenuV2.SubContent>
                    </MenuV2.Portal>
                  </MenuV2.Sub>
                )
              }}</For>
              <MenuV2.Separator />
              <MenuV2.Item class="wb-table-delete" onSelect={props.onDelete}>
                <WorkbenchIcon name="trash" size={15} />{t("libraryTableDelete")}
              </MenuV2.Item>
              <LibraryTableMenuFooter updatedAt={props.updatedAt} />
            </MenuV2.Content>
          </MenuV2.Portal>
        </MenuV2>
      </div>
      <Show when={state.copyText}>
        <WorkbenchSheet title={t("libraryTableCopyText")} onClose={() => set("copyText", "")}>
          <div class="wb-use-form">
            <p class="wb-help">{t("libraryTableCopyManually")}</p>
            <textarea readonly rows={6} aria-label={t("libraryTableCopyText")} value={state.copyText}
              onFocus={(event) => event.currentTarget.select()} />
          </div>
        </WorkbenchSheet>
      </Show>
      <Show when={state.commentOpen}>
        <WorkbenchSheet title={t("libraryTableComment")} onClose={() => set("commentOpen", false)}>
          <form class="wb-use-form" onSubmit={(event) => {
            event.preventDefault()
            const comment = state.comment.trim()
            if (comment) props.table.dataset.pageTableComment = comment
            if (!comment) delete props.table.dataset.pageTableComment
            props.onChange()
            set("commentOpen", false)
            void props.onSave()
          }}>
            <label>{t("libraryTableComment")}<textarea maxlength={2000} value={state.comment} onInput={(event) => set("comment", event.currentTarget.value)} /></label>
            <button class="wb-primary" type="submit">{t("save")}</button>
          </form>
        </WorkbenchSheet>
      </Show>
    </>
  )
}

function preserveInitialItemFocus(menu: HTMLElement) {
  // The menu's deferred opening autofocus can land between focusing a row and pressing ArrowRight.
  const restore = (event: FocusEvent) => {
    const item = event.relatedTarget
    if (event.target !== menu || !(item instanceof HTMLElement) || item.closest('[role="menu"]') !== menu ||
      !item.matches('[role^="menuitem"]')) return
    queueMicrotask(() => {
      if (item.isConnected && document.activeElement === menu) item.focus({ preventScroll: true })
    })
  }
  menu.addEventListener("focusin", restore)
  queueMicrotask(() => setTimeout(() => menu.removeEventListener("focusin", restore), 0))
}

export function LibraryTableMenuFooter(props: { updatedAt?: number }) {
  const t = useWorkbenchText()
  const language = useLanguage()
  return <>
    <MenuV2.Separator />
    <MenuV2.Group>
      <MenuV2.GroupLabel class="wb-table-last-saved">
        <Show when={props.updatedAt} fallback={<span>{t("libraryTableNoEditDetails")}</span>}>{(time) => <>
          <span>{t("libraryTableLastSaved")}</span>
          <time datetime={new Date(time()).toISOString()}>
            {new Intl.DateTimeFormat(language.locale(), { dateStyle: "medium", timeStyle: "short" }).format(time())}
          </time>
        </>}</Show>
      </MenuV2.GroupLabel>
    </MenuV2.Group>
  </>
}
