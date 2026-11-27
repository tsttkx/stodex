import {
  createContext,
  createEffect,
  createRoot,
  createSignal,
  getOwner,
  onCleanup,
  type Owner,
  type ParentProps,
  runWithOwner,
  useContext,
  type JSX,
  startTransition,
  For,
} from "solid-js"
import { Dialog as Kobalte, useDialogContext } from "@kobalte/core/dialog"
import { makeEventListener } from "@solid-primitives/event-listener"

type DialogElement = () => JSX.Element

type Active = {
  id: string
  node: JSX.Element
  dispose: () => void
  owner: Owner
  trigger?: HTMLElement
  onClose?: () => void
  setClosing: (closing: boolean) => void
}

const Context = createContext<ReturnType<typeof init>>()

function DialogOrigin(props: ParentProps<{ trigger?: HTMLElement }>) {
  // Programmatically opened dialogs have no Kobalte.Trigger to restore focus to.
  const context = useDialogContext()
  context.setTriggerRef(props.trigger)
  return props.children
}

function init() {
  const [stack, setStack] = createSignal<Active[]>([])
  const timer = { current: undefined as ReturnType<typeof setTimeout> | undefined }
  const closing = { current: undefined as Active | undefined }

  onCleanup(() => {
    if (timer.current !== undefined) clearTimeout(timer.current)
    timer.current = undefined
    closing.current = undefined
    for (const item of stack()) item.dispose()
  })

  const finishClose = () => {
    if (timer.current !== undefined) clearTimeout(timer.current)
    timer.current = undefined
    const current = closing.current
    if (!current) return
    closing.current = undefined
    current.dispose()
    setStack((items) => items.filter((item) => item.id !== current.id))
  }

  const close = (id?: string) => {
    if (id && !stack().some((item) => item.id === id)) return
    if (closing.current) {
      if (!id || id === closing.current.id) return
      finishClose()
    }
    const items = stack()
    const current = id ? items.find((item) => item.id === id) : items.at(-1)
    if (!current) return
    closing.current = current
    current.onClose?.()
    current.setClosing(true)

    timer.current = setTimeout(finishClose, 100)
  }

  createEffect(() => {
    if (stack().length === 0) return

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      if (event.isComposing) {
        // Keep Escape with the IME without allowing the dialog's dismissal listeners to consume it.
        event.stopPropagation()
        return
      }
      // Portalled controls must dismiss their own layer before the containing dialog.
      if (event.target instanceof Element && event.target.closest("[data-kb-top-layer]")) return
      // A new keypress targets the visible layer, even while its child is finishing an exit animation.
      close(stack().findLast((item) => item !== closing.current)?.id)
      event.preventDefault()
      event.stopPropagation()
    }

    makeEventListener(window, "keydown", onKeyDown, { capture: true })
  })

  const mount = (
    element: DialogElement,
    owner: Owner,
    onClose: (() => void) | undefined,
    layer: number,
    trigger = document.activeElement instanceof HTMLElement ? document.activeElement : undefined,
  ) => {
    const id = Math.random().toString(36).slice(2)
    const zIndex = 50 + layer * 10
    let dispose: (() => void) | undefined
    let setClosing: ((closing: boolean) => void) | undefined

    const node = runWithOwner(owner, () =>
      createRoot((d: () => void) => {
        dispose = d
        const [closing, setClosingSignal] = createSignal(false)
        setClosing = setClosingSignal
        return (
          <Kobalte
            modal
            open={!closing()}
            onOpenChange={(open: boolean) => {
              if (open) return
              close(id)
            }}
          >
            <Kobalte.Portal>
              <Kobalte.Overlay
                data-component="dialog-overlay"
                style={{ "z-index": String(zIndex) }}
                onClick={() => close(id)}
              />
              <div
                data-dialog-layer={layer}
                style={{
                  position: "fixed",
                  inset: "0",
                  "z-index": String(zIndex),
                  display: "flex",
                  "align-items": "center",
                  "justify-content": "center",
                  "pointer-events": "none",
                }}
              >
                <DialogOrigin trigger={trigger}>{element()}</DialogOrigin>
              </div>
            </Kobalte.Portal>
          </Kobalte>
        )
      }),
    )

    if (!dispose || !setClosing) return

    const active: Active = { id, node, dispose, owner, trigger, onClose, setClosing }
    setStack((items) => [...items, active])
  }

  const push = (element: DialogElement, owner: Owner, onClose?: () => void) => {
    finishClose()
    mount(element, owner, onClose, stack().length)
  }

  const show = (element: DialogElement, owner: Owner, onClose?: () => void) => {
    const trigger = stack()[0]?.trigger
    finishClose()
    for (const item of stack()) item.dispose()
    setStack([])
    mount(element, owner, onClose, 0, trigger)
  }

  return {
    stack,
    close,
    show,
    push,
  }
}

export function DialogProvider(props: ParentProps) {
  const ctx = init()
  return (
    <Context.Provider value={ctx}>
      {props.children}
      <div data-component="dialog-stack">
        <For each={ctx.stack()}>{(item) => item.node}</For>
      </div>
    </Context.Provider>
  )
}

export function useDialog() {
  const dialog = useOptionalDialog()
  if (!dialog) throw new Error("useDialog must be used within a DialogProvider")
  return dialog
}

export function useOptionalDialog() {
  const ctx = useContext(Context)
  const owner = getOwner()
  if (!owner || !ctx) return
  return {
    get active() {
      return ctx.stack().at(-1)
    },
    show(element: DialogElement, onClose?: () => void) {
      const base = ctx.stack().at(-1)?.owner ?? owner
      return startTransition(() => ctx.show(element, base, onClose))
    },
    push(element: DialogElement, onClose?: () => void) {
      const base = ctx.stack().at(-1)?.owner ?? owner
      return startTransition(() => ctx.push(element, base, onClose))
    },
    close() {
      ctx.close()
    },
  }
}
