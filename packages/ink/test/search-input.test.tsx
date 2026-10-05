import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, Text, useInput } from "../src/index"
import { useSearchInput } from "../src/hooks/useSearchInput"

function harness(options: Partial<Parameters<typeof useSearchInput>[0]> = {}) {
  const state = { value: undefined as ReturnType<typeof useSearchInput> | undefined, keys: 0, exits: 0, cancels: 0 }
  function Probe() {
    state.value = useSearchInput({
      isActive: true,
      onExit: () => state.exits++,
      onCancel: () => state.cancels++,
      ...options,
    })
    useInput(() => state.keys++)
    return <Text>{state.value.query}</Text>
  }
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const instance = renderSync(<Probe />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    exitOnCtrlC: false,
  })
  return {
    state,
    async key(value: string) {
      const before = state.keys
      stdin.write(value)
      for (let attempt = 0; state.keys === before && attempt < 100; attempt++) await Bun.sleep(5)
      expect(state.keys).toBeGreaterThan(before)
      await Bun.sleep(10)
    },
    close() {
      instance.unmount()
      instance.cleanup()
    },
  }
}

test.each(["😀", "👨‍👩‍👧‍👦", "e\u0301", "🇨🇳"])("arrows and deletion preserve the whole %s grapheme", async (text) => {
  const view = harness({ initialQuery: `a${text}b` })
  try {
    await view.key("\x1b[D")
    expect(view.state.value?.cursorOffset).toBe(1 + text.length)
    await view.key("\x1b[D")
    expect(view.state.value?.cursorOffset).toBe(1)
    await view.key("\x1b[C")
    expect(view.state.value?.cursorOffset).toBe(1 + text.length)
    await view.key("\x7f")
    expect(view.state.value?.query).toBe("ab")
    expect(view.state.value?.cursorOffset).toBe(1)
  } finally {
    view.close()
  }
})

test.each(["\x1b[3~", "\x04"])("forward delete %j removes a complete grapheme", async (key) => {
  const view = harness({ initialQuery: "😀x" })
  try {
    await view.key("\x01")
    await view.key(key)
    expect(view.state.value?.query).toBe("x")
    expect(view.state.value?.cursorOffset).toBe(0)
  } finally {
    view.close()
  }
})

test("Ctrl-B/F/H and bracketed paste retain the correct cursor position", async () => {
  const view = harness({ initialQuery: "xy" })
  try {
    await view.key("\x02")
    await view.key("\x1b[200~你好😀\x1b[201~")
    expect(view.state.value?.query).toBe("x你好😀y")
    expect(view.state.value?.cursorOffset).toBe(5)
    await view.key("\x02")
    expect(view.state.value?.cursorOffset).toBe(3)
    await view.key("\x06")
    expect(view.state.value?.cursorOffset).toBe(5)
    await view.key("\x08")
    expect(view.state.value?.query).toBe("x你好y")
    expect(view.state.value?.cursorOffset).toBe(3)
  } finally {
    view.close()
  }
})

test("configured Ctrl shortcuts pass through without editing or canceling", async () => {
  const view = harness({ initialQuery: "keep", passthroughCtrlKeys: ["u", "c", "d"] })
  try {
    await view.key("\x15")
    await view.key("\x03")
    await view.key("\x04")
    expect(view.state.value?.query).toBe("keep")
    expect(view.state.value?.cursorOffset).toBe(4)
    expect(view.state.cancels).toBe(0)
  } finally {
    view.close()
  }
})

test("ASCII editing, empty backspace and exit callbacks retain their behavior", async () => {
  const view = harness({ backspaceExitsOnEmpty: false })
  try {
    await view.key("\x7f")
    expect(view.state.cancels).toBe(0)
    await view.key("abc")
    expect(view.state.value?.query).toBe("abc")
    expect(view.state.value?.cursorOffset).toBe(3)
    await view.key("\x01")
    await view.key("\x1b[3~")
    expect(view.state.value?.query).toBe("bc")
    await view.key("\x05")
    await view.key("\x7f")
    expect(view.state.value?.query).toBe("b")
    await view.key("\r")
    expect(view.state.exits).toBe(1)
    await view.key("\x03")
    expect(view.state.cancels).toBe(1)
  } finally {
    view.close()
  }
})

test("pasting a joiner keeps the cursor outside the resulting combined emoji", async () => {
  const view = harness({ initialQuery: "👨👩" })
  try {
    await view.key("\x1b[D")
    await view.key("\x1b[200~\u200d\x1b[201~")
    expect(view.state.value?.query).toBe("👨‍👩")
    expect(view.state.value?.cursorOffset).toBe(5)
    await view.key("\x7f")
    expect(view.state.value?.query).toBe("")
    expect(view.state.value?.cursorOffset).toBe(0)
  } finally {
    view.close()
  }
})

test.each(["\x1b[5~", "\x1b[25~", "\x1bx"])("non-text key %j does not leak into the query", async (key) => {
  const view = harness({ initialQuery: "keep" })
  try {
    await view.key(key)
    expect(view.state.value?.query).toBe("keep")
    expect(view.state.value?.cursorOffset).toBe(4)
  } finally {
    view.close()
  }
})
