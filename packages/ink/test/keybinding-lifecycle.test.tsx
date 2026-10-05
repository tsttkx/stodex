import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { KeybindingSetup, Text, renderSync, useKeybindingContext, useRegisterKeybindingContext } from "../src/index"
import { parseBindings } from "../src/keybindings/parser"
import { resolveKeyWithChordState } from "../src/keybindings/resolver"
import { InputEvent } from "../src/core/events/input-event"
import { INITIAL_STATE, parseMultipleKeypresses } from "../src/core/parse-keypress"

test("unmounting one subscriber preserves another subscriber's active context", () => {
  let current: ReturnType<typeof useKeybindingContext> | undefined
  function Probe() {
    useRegisterKeybindingContext("Select")
    current = useKeybindingContext()
    return <Text>active</Text>
  }
  const loadBindings = () => ({ bindings: [], warnings: [] })
  const subscribe = () => () => {}
  const view = (first: boolean, second: boolean) => (
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribe}>
      {first && <Probe key="first" />}
      {second && <Probe key="second" />}
    </KeybindingSetup>
  )
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const instance = renderSync(view(true, true), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  try {
    expect(current!.activeContexts.has("Select")).toBe(true)
    instance.rerender(view(false, true))
    expect(current!.activeContexts.has("Select")).toBe(true)
    instance.rerender(view(false, false))
    expect(current!.activeContexts.has("Select")).toBe(false)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test.each(["meta", "alt", "option"])("equivalent %s chord unbinding releases its prefix", (alias) => {
  const bindings = parseBindings([
    {
      context: "Global",
      bindings: {
        "alt+k x": "test:chord",
        [`${alias}+k x`]: null,
        "alt+k": "test:single",
      },
    },
  ])
  const parsed = parseMultipleKeypresses(INITIAL_STATE, "\x1bk")[0][0]
  if (!parsed || parsed.kind !== "key") throw new Error("Missing parsed key")
  const event = new InputEvent(parsed)
  expect(resolveKeyWithChordState(event.input, event.key, ["Global"], bindings, null)).toEqual({
    type: "match",
    action: "test:single",
  })
})
