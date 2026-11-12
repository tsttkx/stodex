import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"
import source from "../../src/mcp/computer-control.jxa" with { type: "text" }

// Exercise the shipped JXA command on every CI platform. Native AX and screen
// capture are tested separately on an interactive Mac in computer-control.test.
test("macOS resolves only the requested AX window and rejects ambiguous or stale controls", () => {
  const value = { value: "" }
  let pressed = false
  const field = {
    role: () => "AXTextField",
    subrole: () => "",
    description: () => "",
    name: () => "Entry",
    enabled: () => true,
    uiElements: () => [],
    attributes: { byName: () => value },
  }
  const button = {
    ...field,
    role: () => "AXButton",
    name: () => "Apply",
    actions: {
      byName: () => ({
        perform: () => {
          pressed = true
        },
      }),
    },
  }
  const secret = { ...field, subrole: () => "AXSecureTextField", name: () => "Secret" }
  const window = {
    ...field,
    name: () => "Fixture",
    role: () => "AXWindow",
    position: () => [3, 4],
    size: () => [120, 200],
    uiElements: () => [secret, field, button],
  }
  const elements = [window]
  const grants = { accessibility: true, capture: false }
  const surface = {
    kCGWindowLayer: 0,
    kCGWindowNumber: 11,
    kCGWindowOwnerPID: 7,
    kCGWindowName: "Fixture",
    kCGWindowBounds: { X: 3, Y: 4, Width: 120, Height: 200 },
  }
  function call(operation: string, args: Record<string, string> = {}) {
    const json = JSON.stringify({ window: "7:11", operation, ...args })
    return JSON.parse(
      runInNewContext(source + "\nrun()", {
        ObjC: { import() {}, unwrap: String, deepUnwrap: (v: unknown) => v },
        $: {
          NSFileHandle: { fileHandleWithStandardInput: {} },
          NSString: { alloc: { initWithDataEncoding: () => json } },
          CGWindowListCopyWindowInfo: () => [surface, { ...surface, kCGWindowLayer: 2 }],
          CGPreflightScreenCaptureAccess: () => grants.capture,
          CGRequestScreenCaptureAccess: () => grants.capture,
        },
        Application: () => ({
          uiElementsEnabled: () => grants.accessibility,
          applicationProcesses: {
            whose: (query: { unixId: number }) => (query.unixId === 7 ? [{ windows: () => elements }] : []),
          },
        }),
      }),
    )
  }
  expect(call("list_windows")).toEqual([{ window: "7:11", title: "Fixture" }])
  const inspected: { name: string; control: string }[] = call("inspect_window").controls
  expect(inspected.map((item) => item.name)).toEqual(["Fixture", "Entry", "Apply"])
  call("set_text", { control: inspected[1]!.control, text: "网页 → Mac" })
  expect(value.value).toBe("网页 → Mac")
  call("click_control", { control: inspected[2]!.control })
  expect(pressed).toBe(true)
  field.name = () => "Replaced"
  expect(() => call("set_text", { control: inspected[1]!.control, text: "stale" })).toThrow("Control changed")
  expect(value.value).toBe("网页 → Mac")
  expect(() => call("capture_window")).toThrow("Screen Recording")
  grants.capture = true
  expect(call("capture_window")).toBe(11)
  grants.accessibility = false
  expect(() => call("inspect_window")).toThrow("Accessibility")
  grants.accessibility = true
  elements.push(window)
  expect(() => call("inspect_window")).toThrow("uniquely")
  expect(() => call("capture_window", { window: "8:11" })).toThrow("no longer visible")
})
