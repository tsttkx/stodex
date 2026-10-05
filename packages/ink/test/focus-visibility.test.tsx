import { expect, test } from "bun:test"
import { createRef, Suspense, type ReactNode } from "react"
import { PassThrough } from "node:stream"
import { Box, Text, renderSync, useInput } from "../src/index"
import type { DOMElement } from "../src/core/dom"
import { getFocusManager } from "../src/core/focus"

function harness(initial: ReactNode) {
  const stdout = Object.assign(new PassThrough(), { columns: 60, rows: 20, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  function Input({ children }: { children: ReactNode }) {
    useInput(() => {})
    return children
  }
  const instance = renderSync(<Input>{initial}</Input>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  return {
    async key(sequence: string) {
      stdin.write(sequence)
      await Bun.sleep(30)
    },
    async render(children: ReactNode) {
      instance.rerender(<Input>{children}</Input>)
      await Bun.sleep(30)
    },
    close() {
      instance.unmount()
      instance.cleanup()
    },
  }
}

test("Tab and Shift+Tab skip hidden controls and hidden ancestor subtrees", async () => {
  const first = createRef<DOMElement>()
  const last = createRef<DOMElement>()
  const view = harness(
    <Box>
      <Box ref={first} tabIndex={0} autoFocus>
        <Text>first</Text>
      </Box>
      <Box display="none" tabIndex={0}>
        <Text>hidden</Text>
      </Box>
      <Box display="none">
        <Box tabIndex={0}>
          <Text>hidden child</Text>
        </Box>
      </Box>
      <Box ref={last} tabIndex={0}>
        <Text>last</Text>
      </Box>
    </Box>,
  )
  try {
    const focus = getFocusManager(first.current!)
    expect(focus.activeElement).toBe(first.current)
    await view.key("\t")
    expect(focus.activeElement).toBe(last.current)
    await view.key("\x1b[Z")
    expect(focus.activeElement).toBe(first.current)
  } finally {
    view.close()
  }
})

test("hiding a focused subtree restores a visible control and does not deliver keys to it", async () => {
  const first = createRef<DOMElement>()
  const second = createRef<DOMElement>()
  const keys: string[] = []
  const content = (hidden: boolean, remove = false) => (
    <Box>
      <Box ref={first} tabIndex={0}>
        <Text>first</Text>
      </Box>
      {!remove && (
        <Box display={hidden ? "none" : "flex"}>
          <Box ref={second} tabIndex={0} onKeyDown={(event) => keys.push(event.key)}>
            <Text>second</Text>
          </Box>
        </Box>
      )}
    </Box>
  )
  const view = harness(content(false))
  try {
    const focus = getFocusManager(first.current!)
    focus.focus(first.current!)
    focus.focus(second.current!)
    await view.render(content(true))
    expect(focus.activeElement).toBe(first.current)
    await view.key("x")
    expect(keys).toEqual([])
    await view.render(content(false))
    await view.key("\t")
    expect(focus.activeElement).toBe(second.current)
    await view.render(content(false, true))
    expect(focus.activeElement).toBe(first.current)
  } finally {
    view.close()
  }
})

test("hidden auto-focus targets cannot steal focus, including during restoration", async () => {
  const visible = createRef<DOMElement>()
  const hidden = createRef<DOMElement>()
  const modal = createRef<DOMElement>()
  const content = (hide: boolean, open: boolean) => (
    <Box>
      <Box ref={visible} tabIndex={0} autoFocus>
        <Text>visible</Text>
      </Box>
      <Box display={hide ? "none" : "flex"}>
        <Box ref={hidden} tabIndex={0} autoFocus>
          <Text>sometimes hidden</Text>
        </Box>
      </Box>
      {open && (
        <Box ref={modal} tabIndex={0} autoFocus>
          <Text>modal</Text>
        </Box>
      )}
    </Box>
  )
  const view = harness(content(true, false))
  try {
    const focus = getFocusManager(visible.current!)
    expect(focus.activeElement).toBe(visible.current)
    focus.focus(hidden.current!)
    expect(focus.activeElement).toBe(visible.current)
    await view.render(content(false, false))
    focus.focus(hidden.current!)
    await view.render(content(false, true))
    expect(focus.activeElement).toBe(modal.current)
    await view.render(content(true, true))
    await view.render(content(true, false))
    expect(focus.activeElement).toBe(visible.current)
  } finally {
    view.close()
  }
})

test("Suspense-hidden controls leave the focus cycle until their content returns", async () => {
  const first = createRef<DOMElement>()
  const content = createRef<DOMElement>()
  const fallback = createRef<DOMElement>()
  const pending = Promise.withResolvers<void>()
  function Panel({ suspended }: { suspended: boolean }) {
    if (suspended) throw pending.promise
    return (
      <Box ref={content} tabIndex={0} autoFocus>
        <Text>content</Text>
      </Box>
    )
  }
  const tree = (suspended: boolean) => (
    <Box>
      <Box ref={first} tabIndex={0} autoFocus>
        <Text>first</Text>
      </Box>
      <Suspense
        fallback={
          <Box ref={fallback} tabIndex={0} autoFocus>
            <Text>loading</Text>
          </Box>
        }
      >
        <Panel suspended={suspended} />
      </Suspense>
    </Box>
  )
  const view = harness(tree(false))
  try {
    const focus = getFocusManager(first.current!)
    expect(focus.activeElement).toBe(content.current)
    await view.render(tree(true))
    await Bun.sleep(350)
    expect(fallback.current).not.toBeNull()
    expect(focus.activeElement).toBe(fallback.current)
    await view.key("\t")
    expect(focus.activeElement).toBe(first.current)
    await view.key("\t")
    expect(focus.activeElement).toBe(fallback.current)
    await view.render(tree(false))
    expect(fallback.current).toBeNull()
    focus.focus(first.current!)
    await view.key("\t")
    expect(focus.activeElement).toBe(content.current)
  } finally {
    view.close()
    pending.resolve()
  }
})

test("hiding the only focused control clears focus without sending hidden keys", async () => {
  const control = createRef<DOMElement>()
  const keys: string[] = []
  const content = (hidden: boolean) => (
    <Box
      display={hidden ? "none" : "flex"}
      ref={control}
      autoFocus
      tabIndex={0}
      onKeyDown={(event) => keys.push(event.key)}
    >
      <Text>control</Text>
    </Box>
  )
  const view = harness(content(false))
  try {
    const focus = getFocusManager(control.current!)
    await view.render(content(true))
    expect(focus.activeElement).toBeNull()
    await view.key("x\t")
    expect(focus.activeElement).toBeNull()
    expect(keys).toEqual([])
  } finally {
    view.close()
  }
})

test("resuming Suspense preserves an explicit display:none on its content", async () => {
  const hidden = createRef<DOMElement>()
  const pending = Promise.withResolvers<void>()
  function Panel({ suspended }: { suspended: boolean }) {
    if (suspended) throw pending.promise
    return (
      <Box ref={hidden} display="none">
        <Text>must stay hidden</Text>
      </Box>
    )
  }
  const tree = (suspended: boolean) => (
    <Suspense fallback={<Text>loading</Text>}>
      <Panel suspended={suspended} />
    </Suspense>
  )
  const view = harness(tree(false))
  try {
    expect(hidden.current?.yogaNode?.getDisplay()).toBe("none")
    await view.render(tree(true))
    await Bun.sleep(350)
    await view.render(tree(false))
    expect(hidden.current?.yogaNode?.getDisplay()).toBe("none")
  } finally {
    view.close()
    pending.resolve()
  }
})
