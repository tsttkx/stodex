import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { Popover } from "@kobalte/core/popover"
import { useDialogContext } from "@kobalte/core/dialog"
import { createEffect, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useQuery } from "@tanstack/solid-query"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@stodex-ai/ui/v2/dialog-v2"
import { TextInputV2 } from "@stodex-ai/ui/v2/text-input-v2"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import type { ServerCtx } from "@/context/global"
import { useLanguage } from "@/context/language"
import type { LocalProject } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { ServerConnection } from "@/context/server"
import { formatServerError } from "@/utils/server-errors"
import { fileManagerApp } from "@/utils/file-manager"
import { showToast } from "@/utils/toast"
import { WebLoading } from "./web-loading"
import "./management-dialog.css"

export function WebProjectActions(props: {
  anchor: () => HTMLButtonElement
  context: ServerCtx
  project: LocalProject
  name: string
  pinned: boolean
  onPin: () => void
  section?: string
  sections: string[]
  onSection: (section: string | undefined) => void
  onRemove: () => void
  onArchive: () => Promise<void>
  onNew: () => void
  newPending: boolean
  details: boolean
  onDetails: (open: boolean) => void
  count?: number
  more: boolean
  countFailed: boolean
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const dialog = useDialog()
  const [state, setState] = createStore({ menu: false })
  const canReveal = () => !!platform.openPath && ServerConnection.local(props.context.sdk.server)
  const edit = async () => {
    const project = props.project
    const server = props.context.sdk.server
    props.onDetails(false)
    const { DialogEditProject } = await import("./dialog-edit-project")
    dialog.show(() => <DialogEditProject server={server} project={project} />)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const hide = () => {
    clearTimeout(timer)
    props.onDetails(false)
  }
  const reveal = () => {
    if (state.menu) return
    clearTimeout(timer)
    timer = setTimeout(() => props.onDetails(true), 400)
  }
  const dismiss = () => {
    clearTimeout(timer)
    timer = setTimeout(hide, 170)
  }
  createEffect(() => {
    const anchor = props.anchor()
    const row = anchor.parentElement
    const enter = (event: PointerEvent) => {
      if (event.pointerType === "mouse") reveal()
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "F2") return
      event.preventDefault()
      clearTimeout(timer)
      props.onDetails(true)
      requestAnimationFrame(() => detailsContent?.querySelector<HTMLElement>("button")?.focus())
    }
    anchor.addEventListener("pointerenter", enter)
    row?.addEventListener("pointerleave", dismiss)
    anchor.addEventListener("click", hide)
    anchor.addEventListener("keydown", keydown)
    onCleanup(() => {
      anchor.removeEventListener("pointerenter", enter)
      row?.removeEventListener("pointerleave", dismiss)
      anchor.removeEventListener("click", hide)
      anchor.removeEventListener("keydown", keydown)
      clearTimeout(timer)
    })
  })
  let detailsContent: HTMLDivElement | undefined
  const pinLabel = () => language.t(props.pinned ? "web.project.unpin" : "web.project.pin")
  const repository = useQuery(() => ({
    queryKey: ["web-project-origin", props.context.sdk.scope, props.project.worktree],
    enabled: props.details && props.project.vcs === "git",
    staleTime: 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const result = await props.context.sdk.client.file.read({
        path: ".git/config",
        directory: props.project.worktree,
      }, { signal, throwOnError: true })
      return gitOriginLabel(result.data?.content ?? "") ?? null
    },
  }))
  return (
    <div class="web-project-actions" data-menu-open={state.menu || props.details || undefined}>
      <MenuV2
        modal={false}
        placement="bottom-start"
        gutter={5}
        open={state.menu}
        onOpenChange={(open) => {
          if (open) hide()
          setState("menu", open)
        }}
      >
        <MenuV2.Trigger
          class="web-project-action"
          data-action="history-directory-menu"
          aria-label={language.t("web.project.actions", { name: props.name })}
          type="button"
        >
          <InterfaceIcon name="ellipsis" />
        </MenuV2.Trigger>
        <MenuV2.Portal>
          <MenuV2.Content class="web-project-menu">
            <MenuV2.Item onSelect={props.onPin}><PinIcon pinned={props.pinned} />{pinLabel()}</MenuV2.Item>
            <MenuV2.Item onSelect={() => void edit()}><Icon name="settings-gear" />{language.t("common.edit")}</MenuV2.Item>
            <MenuV2.Separator />
            <MenuV2.Sub>
              <MenuV2.SubTrigger><Icon name="menu" />{language.t("web.project.section")}</MenuV2.SubTrigger>
              <MenuV2.Portal>
                <MenuV2.SubContent class="web-project-menu">
                  <MenuV2.RadioGroup value={props.section ?? ""} onChange={(value) => props.onSection(value || undefined)}>
                    <MenuV2.RadioItem value="">{language.t("web.project.noSection")}</MenuV2.RadioItem>
                    <For each={props.sections}>{(name) => <MenuV2.RadioItem value={name}>{name}</MenuV2.RadioItem>}</For>
                  </MenuV2.RadioGroup>
                  <MenuV2.Separator />
                  <MenuV2.Item onSelect={() => dialog.show(() => <NewSection onSave={props.onSection} />)}>
                    <Icon name="plus" />{language.t("web.project.newSection")}
                  </MenuV2.Item>
                </MenuV2.SubContent>
              </MenuV2.Portal>
            </MenuV2.Sub>
            <Show when={canReveal()}>
              <MenuV2.Item onSelect={() => {
                void platform.openPath?.(props.project.worktree).catch((error: unknown) => showToast({
                  title: language.t("common.requestFailed"),
                  description: formatServerError(error, language.t),
                }))
              }}>
                <Icon name="folder" />{language.t(fileManagerApp(platform.os ?? "unknown").actionLabel)}
              </MenuV2.Item>
            </Show>
            <MenuV2.Separator />
            <MenuV2.Item onSelect={() => dialog.show(() => <ArchiveProject name={props.name} onArchive={props.onArchive} />)}>
              <Icon name="archive" />{language.t("web.project.archiveChats")}
            </MenuV2.Item>
            <MenuV2.Item onSelect={props.onRemove}><Icon name="close" />{language.t("web.project.remove")}</MenuV2.Item>
          </MenuV2.Content>
        </MenuV2.Portal>
      </MenuV2>
      <button
        type="button"
        class="web-project-action"
        data-action="history-directory-new"
        aria-label={language.t("web.project.newSession")}
        title={language.t("web.project.newSession")}
        disabled={props.newPending}
        onClick={() => { hide(); props.onNew() }}
      >
        <Icon name="edit" />
      </button>
      <Show when={props.details}>
        <Popover
          open={true}
          modal={false}
          placement="right-start"
          gutter={8}
          getAnchorRect={() => {
            const anchor = props.anchor()
            const row = anchor.parentElement?.getBoundingClientRect()
            if (!row) return
            const right = anchor.closest(".web-navigation")?.getBoundingClientRect().right ?? row.right
            return { x: row.x, y: row.y, width: right - row.x, height: row.height }
          }}
          onOpenChange={(open) => { if (!open) hide() }}
        >
          <Popover.Portal>
            <Popover.Content
              class="web-project-details"
              ref={detailsContent}
              onOpenAutoFocus={(event) => event.preventDefault()}
              onCloseAutoFocus={(event) => event.preventDefault()}
              onPointerEnter={() => clearTimeout(timer)}
              onPointerLeave={dismiss}
              onEscapeKeyDown={(event) => {
                if (detailsContent?.contains(document.activeElement)) props.anchor().focus()
                event.preventDefault()
                hide()
              }}
            >
              <header>
                <Icon name="folder" />
                <Popover.Title title={props.name}>{props.name}</Popover.Title>
                <button type="button" aria-label={pinLabel()} aria-pressed={props.pinned} onClick={() => { hide(); props.onPin() }}>
                  <PinIcon pinned={props.pinned} />
                </button>
              </header>
              <p class="web-project-detail-line">
                <Icon name="menu" />
                <span>
                  {props.count !== undefined
                    ? language.t("web.project.chatCount", { count: String(props.count) + (props.more ? "+" : "") })
                    : language.t(props.countFailed ? "common.requestFailed" : "common.loading")}
                </span>
              </p>
              <div class="web-project-detail-location">
                <Show when={repository.data || props.project.vcs === "git"}>
                  <p class="web-project-detail-line"><Icon name="branch" /><span>{repository.data || language.t("web.project.git")}</span></p>
                </Show>
                <p class="web-project-detail-line"><Icon name="folder" /><span title={props.project.worktree}>{props.project.worktree}</span></p>
              </div>
              <button type="button" class="web-project-edit" onClick={() => void edit()}>
                <Icon name="settings-gear" />{language.t("dialog.project.edit.title")}
              </button>
            </Popover.Content>
          </Popover.Portal>
        </Popover>
      </Show>
    </div>
  )
}

function PinIcon(props: { pinned: boolean }) {
  return (
    <InterfaceIcon name="pin" fill={props.pinned ? "currentColor" : "none"} />
  )
}

function NewSection(props: { onSave: (name: string) => void }) {
  const language = useLanguage()
  const modal = useDialogContext()
  const [state, setState] = createStore({ name: "" })
  return (
    <Dialog fit class="management-dialog-v2">
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitle>{language.t("web.project.newSection")}</DialogTitle>
      </DialogHeader>
      <form class="management-dialog-form" onSubmit={(event) => {
        event.preventDefault()
        const name = state.name.trim()
        if (!name) return
        props.onSave(name)
        modal.close()
      }}>
        <DialogBody class="management-dialog-content">
        <label class="management-dialog-field">
          {language.t("web.project.sectionName")}
          <TextInputV2
            autofocus
            appearance="large"
            value={state.name}
            maxLength={48}
            onInput={(event) => setState("name", event.currentTarget.value)}
          />
        </label>
        </DialogBody>
        <DialogFooter>
          <ButtonV2 type="button" variant="neutral" onClick={() => modal.close()}>{language.t("common.cancel")}</ButtonV2>
          <ButtonV2 type="submit" variant="contrast" disabled={!state.name.trim()}>{language.t("common.save")}</ButtonV2>
        </DialogFooter>
      </form>
    </Dialog>
  )
}

function ArchiveProject(props: { name: string; onArchive: () => Promise<void> }) {
  const language = useLanguage()
  const modal = useDialogContext()
  const [state, setState] = createStore({ busy: false, error: "" })
  return (
    <Dialog fit class="management-dialog-v2">
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitle>{language.t("web.project.archiveChats")}</DialogTitle>
      </DialogHeader>
      <DialogBody class="management-dialog-content">
        <p>{language.t("web.project.archiveConfirm", { name: props.name })}</p>
        <Show when={state.error}><p role="alert">{state.error}</p></Show>
      </DialogBody>
        <DialogFooter>
          <ButtonV2 type="button" variant="neutral" disabled={state.busy} onClick={() => modal.close()}>
            {language.t("common.cancel")}
          </ButtonV2>
          <ButtonV2 type="button" variant="contrast" disabled={state.busy} onClick={() => {
            setState({ busy: true, error: "" })
            void props.onArchive().then(() => modal.close()).catch((error: unknown) => {
              setState("error", formatServerError(error, language.t))
            }).finally(() => setState("busy", false))
          }}>
            {state.busy ? <WebLoading /> : language.t("common.archive")}
          </ButtonV2>
        </DialogFooter>
    </Dialog>
  )
}

function gitOriginLabel(config: string) {
  const origin = /(?:^|\n)\s*\[remote\s+"origin"\]([^\[]*)/.exec(config)?.[1]
  const remote = origin && /^\s*url\s*=\s*"?([^"\r\n]+)"?/m.exec(origin)?.[1]?.trim()
  if (!remote) return
  const url = URL.canParse(remote) ? new URL(remote) : undefined
  const path = url && ["http:", "https:", "ssh:", "git:"].includes(url.protocol)
    ? url.pathname
    : /^[^@\s]+@[^:\s]+:(.+)$/.exec(remote)?.[1]
  return path?.replace(/^\/+/, "").replace(/\.git\/?$/, "").replace(/\/$/, "") || undefined
}
