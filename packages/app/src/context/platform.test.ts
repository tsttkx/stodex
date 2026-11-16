import { expect, test } from "bun:test"
import { isWebInterface } from "./platform"

test("the desktop reuses Web rendering without giving up its native host identity", () => {
  const desktop = { platform: "desktop", interface: "web", os: "macos" } as const
  expect(isWebInterface(desktop)).toBe(true)
  expect(desktop.platform).toBe("desktop")
  expect(desktop.os).toBe("macos")
  expect(isWebInterface({ platform: "web" })).toBe(true)
  expect(isWebInterface({ platform: "desktop" })).toBe(false)
})
