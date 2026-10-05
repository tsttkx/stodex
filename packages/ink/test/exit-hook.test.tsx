import { expect, test } from "bun:test"
import React, { useEffect, useRef, type ComponentProps } from "react"
import { PassThrough } from "node:stream"
import { renderSync, Text, KeybindingProvider, useInput, useKeybindings } from "../src/index"
import { useExitOnCtrlCDWithKeybindings, type ExitState } from "../src/hooks/useExitOnCtrlCD"

const bindings = ["c", "d"].map((key) => ({
  chord: [{ key, ctrl: true, alt: false, shift: false, meta: false, super: false }],
  action: key === "c" ? "app:interrupt" : "app:exit",
  context: "Global",
}))
function Keys(props: { children: React.ReactNode; bindings?: typeof bindings }) {
  const pendingChordRef = useRef(null)
  const handlerRegistryRef: ComponentProps<typeof KeybindingProvider>["handlerRegistryRef"] = useRef(new Map())
  return (
    <KeybindingProvider
      bindings={props.bindings ?? bindings}
      pendingChordRef={pendingChordRef}
      pendingChord={null}
      setPendingChord={() => {}}
      activeContexts={new Set(["Global"])}
      registerActiveContext={() => {}}
      unregisterActiveContext={() => {}}
      handlerRegistryRef={handlerRegistryRef}
    >
      {props.children}
    </KeybindingProvider>
  )
}
function harness(options: { onExit?: () => void; onInterrupt?: () => boolean; isActive?: boolean } = {}) {
  const current = { state: { pending: false, keyName: null } as ExitState, unmounted: false }
  function Probe(props: typeof options) {
    current.state = useExitOnCtrlCDWithKeybindings(props.onExit, props.onInterrupt, props.isActive)
    // Keep an input surface active while the exit handler is disabled, as an
    // embedded editor does, so ignored keys are consumed rather than buffered.
    useInput(() => {})
    useEffect(
      () => () => {
        current.unmounted = true
      },
      [],
    )
    return <Text>{current.state.pending ? current.state.keyName : "Ready"}</Text>
  }
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const instance = renderSync(
    <Keys>
      <Probe {...options} />
    </Keys>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
    },
  )
  return {
    current,
    stdin,
    instance,
    rerender(next: typeof options) {
      instance.rerender(
        <Keys>
          <Probe {...next} />
        </Keys>,
      )
    },
    close() {
      instance.unmount()
      instance.cleanup()
    },
  }
}
async function waitFor(check: () => boolean) {
  for (let index = 0; index < 120; index++) {
    if (check()) return
    await Bun.sleep(10)
  }
  expect(check()).toBe(true)
}
test.each(["\x03", "\x04"])("two real %j keypresses call the provided exit after rerender", async (key) => {
  let exits = 0
  const view = harness({
    onExit: () => {
      exits++
    },
  })
  try {
    view.stdin.write(key)
    await waitFor(() => view.current.state.pending)
    expect(exits).toBe(0)
    view.stdin.write(key)
    await waitFor(() => exits === 1)
    expect(view.current.state.pending).toBe(false)
  } finally {
    view.close()
  }
})
test("interrupt callback handles Ctrl-C without starting exit confirmation", async () => {
  let interrupts = 0
  const view = harness({
    onInterrupt: () => {
      interrupts++
      return true
    },
  })
  try {
    view.stdin.write("\x03")
    await waitFor(() => interrupts === 1)
    expect(view.current.state.pending).toBe(false)
  } finally {
    view.close()
  }
})
test("inactive handlers leave keys alone and become usable when activated", async () => {
  let exits = 0
  const onExit = () => {
    exits++
  }
  const view = harness({ isActive: false, onExit })
  try {
    view.stdin.write("\x04")
    await Bun.sleep(30)
    expect(view.current.state.pending).toBe(false)
    view.rerender({ isActive: true, onExit })
    view.stdin.write("\x04")
    await waitFor(() => view.current.state.pending)
    view.stdin.write("\x04")
    await waitFor(() => exits === 1)
  } finally {
    view.close()
  }
})
test("expired confirmation starts a new pair and uses the latest exit callback", async () => {
  let old = 0
  let latest = 0
  const view = harness({
    onExit: () => {
      old++
    },
  })
  try {
    view.stdin.write("\x04")
    await waitFor(() => view.current.state.pending)
    await waitFor(() => !view.current.state.pending)
    view.rerender({
      onExit: () => {
        latest++
      },
    })
    view.stdin.write("\x04")
    await waitFor(() => view.current.state.pending)
    expect(old + latest).toBe(0)
    view.stdin.write("\x04")
    await waitFor(() => latest === 1)
    expect(old).toBe(0)
  } finally {
    view.close()
  }
})
test("default exit unmounts Ink so normal terminal cleanup runs", async () => {
  const view = harness()
  try {
    view.stdin.write("\x04")
    await waitFor(() => view.current.state.pending)
    view.stdin.write("\x04")
    await waitFor(() => view.current.unmounted)
  } finally {
    view.close()
  }
})

test.each(["constructor", "toString", "__proto__"])(
  "unknown inherited action %s does not consume input",
  async (action) => {
    const seen: string[] = []
    function Probe() {
      useKeybindings({ "app:exit": () => {} })
      useInput((input) => seen.push(input))
      return <Text>Ready</Text>
    }
    const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    })
    const instance = renderSync(
      <Keys bindings={[{ ...bindings[0], chord: [{ ...bindings[0].chord[0], key: "x" }], action }]}>
        <Probe />
      </Keys>,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
        exitOnCtrlC: false,
      },
    )
    try {
      stdin.write("\x18")
      await waitFor(() => seen.length > 0)
      expect(seen).toEqual(["x"])
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  },
)
